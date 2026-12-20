// SPDX-License-Identifier: MIT
// acquireFile's cleanup accounting as a generated table (issue 97 draft, Codex's third pull 101 review): the real
// acquireFile and opfsStaging over a fake OPFS and Web Locks host, in Node. Each row holds or fails one await point
// in the staging and cleanup path and lands one event there (a failure, the caller's abort, the deadline, a late
// settle), crossed with how removal behaves and whether the first body is wrong. Every row makes the same checks:
//
//   - a staged entry still on the host when the call returns, or once `settled` resolves, is never reported "done";
//   - an entry gone with no removal failure is never reported "failed";
//   - a stop is the primary outcome, and no fetch starts after it;
//   - no entry is removed twice; every lock is released (unless the adapter refused to run its cleanup); `settled`
//     resolves and never rejects.
import { afterEach, describe, expect, it, vi } from "vitest";
import deployment from "../fixtures/rpc/deployment.json" with { type: "json" };
import { createEfs } from "../src/client.ts";
import type { EfsFault } from "../src/core/errors.ts";
import { type AcquireResult, acquireFile, type Staging } from "../src/files/acquire.ts";
import { opfsStaging } from "../src/web/opfs-staging.ts";
import { digestBytes, externalFile } from "./acquire-fixture.ts";

const G1 = "https://g1.example/file.bin";
const G2 = "https://g2.example/file.bin";
const bytes = new Uint8Array([1, 2, 3]);
const sha = digestBytes(bytes);

/** Await points on the fake host, in the order a staging attempt meets them. */
const POINTS = [
  "lock",
  "getFileHandle",
  "createWritable",
  "bodyRead",
  "write",
  "close",
  "getFile",
  "readBack",
  "writableAbort",
  "removeEntry",
  "cancel",
] as const;
type Point = (typeof POINTS)[number];
/** What lands at the held point. `then-caller`: it settles first, then the caller aborts on the next task. */
const EVENTS = [
  "fails",
  "late-ok",
  "late-fails",
  "caller-ok",
  "caller-fails",
  "deadline-ok",
  "deadline-fails",
  "then-caller-ok",
  "then-caller-fails",
] as const;
type Event = (typeof EVENTS)[number];
type Removal = "ok" | "fails" | "absent";
type Body = "right" | "wrong-first";
/** A Staging method that throws synchronously, every time it is called. */
type SyncPoint = "begin" | "write" | "finalize" | "discard" | "release";

interface Row {
  name: string;
  hold?: { point: Point; event: Event };
  /** This point fails at once, the first time (the response's cancel is met only after a failed begin). */
  trigger?: Point;
  removal: Removal;
  body: Body;
  syncThrow?: SyncPoint;
}

function rows(): Row[] {
  const out: Row[] = [];
  for (const point of POINTS)
    for (const event of EVENTS)
      for (const removal of ["ok", "fails", "absent"] as const)
        for (const body of ["right", "wrong-first"] as const)
          for (const trigger of point === "cancel"
            ? (["createWritable", "lock"] as const)
            : [undefined]) {
            out.push({
              name: `${point} ${event} | removal ${removal} | body ${body}${trigger ? ` | ${trigger} fails first` : ""}`,
              hold: { point, event },
              ...(trigger ? { trigger } : {}),
              removal,
              body,
            });
          }
  for (const syncThrow of ["begin", "write", "finalize", "discard", "release"] as const)
    for (const removal of ["ok", "fails", "absent"] as const)
      for (const body of ["right", "wrong-first"] as const)
        out.push({
          name: `sync throw in ${syncThrow} | removal ${removal} | body ${body}`,
          removal,
          body,
          syncThrow,
        });
  return out;
}

const tick = () => new Promise((r) => setTimeout(r, 0));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function fakeHost(row: Row) {
  const entries = new Map<string, Uint8Array[]>();
  const created: string[] = [];
  const removals = new Map<string, number>();
  const held = new Set<string>();
  const calls: string[] = [];
  let removalFailed = false;
  let reachedFlag = false;
  let reachedNow: () => void = () => {};
  const reached = new Promise<void>((r) => {
    reachedNow = r;
  });
  let open: (o: "ok" | "fails") => void = () => {};
  let opened = false;
  const gate = new Promise<"ok" | "fails">((r) => {
    open = (o) => {
      opened = true;
      r(o);
    };
  });
  let autoRelease: "ok" | "fails" | undefined;
  let holdUsed = false;
  let triggerUsed = false;
  const fault = (p: string) =>
    new DOMException(
      `${p} failed`,
      p === "removeEntry" ? "NoModificationAllowedError" : "InvalidStateError",
    );

  async function at(p: Point): Promise<void> {
    const h = row.hold;
    if (h && h.point === p && !holdUsed) {
      holdUsed = true;
      if (h.event === "fails") throw fault(p);
      reachedFlag = true;
      reachedNow();
      if (autoRelease) setTimeout(() => open(autoRelease ?? "ok"), 5);
      if ((await gate) === "fails") throw fault(p);
      return;
    }
    if (row.trigger === p && !triggerUsed) {
      triggerUsed = true;
      throw fault(p);
    }
  }

  const snapshotOf = (b: Uint8Array) => ({
    size: b.length,
    stream() {
      let given = false;
      return {
        getReader() {
          return {
            async read() {
              if (given) return { done: true, value: undefined };
              await at("readBack");
              given = true;
              return { done: false, value: b };
            },
            async cancel() {},
          };
        },
      };
    },
    slice() {
      return snapshotOf(b);
    },
  });

  const dir = {
    async getDirectoryHandle() {
      return dir;
    },
    async getFileHandle(name: string) {
      entries.set(name, []); // created first: a failure after this leaves the entry
      created.push(name);
      await at("getFileHandle");
      return {
        async createWritable() {
          await at("createWritable");
          return {
            async write(chunk: Uint8Array) {
              await at("write");
              entries.get(name)?.push(chunk.slice());
            },
            async close() {
              await at("close");
            },
            async abort() {
              await at("writableAbort");
            },
          };
        },
        async getFile() {
          await at("getFile");
          const parts = entries.get(name) ?? [];
          const all = new Uint8Array(parts.reduce((n, x) => n + x.length, 0));
          let i = 0;
          for (const x of parts) {
            all.set(x, i);
            i += x.length;
          }
          return snapshotOf(all) as unknown as File;
        },
      };
    },
    async removeEntry(name: string) {
      removals.set(name, (removals.get(name) ?? 0) + 1);
      try {
        await at("removeEntry");
      } catch (e) {
        removalFailed = true;
        throw e;
      }
      if (row.removal === "fails") {
        removalFailed = true;
        throw fault("removeEntry");
      }
      const had = entries.delete(name);
      if (!had || row.removal === "absent")
        throw new DOMException("no such entry", "NotFoundError");
    },
  };
  const navigator = {
    storage: { getDirectory: async () => dir },
    locks: {
      async request(name: string, _o: unknown, cb: (lock: unknown) => Promise<void>) {
        await at("lock");
        held.add(name);
        try {
          await cb({ name });
        } finally {
          held.delete(name);
        }
      },
    },
  };
  const fetch = (async (url: string) => {
    calls.push(url);
    const b = row.body === "wrong-first" && url === G1 ? new Uint8Array([9, 9, 9]) : bytes;
    return new Response(
      new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(b.slice());
        },
        async pull(c) {
          try {
            await at("bodyRead"); // the read that ends the body, while the attempt's staging exists
            c.close();
          } catch (e) {
            c.error(e);
          }
        },
        cancel: () => at("cancel"),
      }),
    );
  }) as never;
  return {
    navigator,
    fetch,
    entries,
    created,
    removals,
    held,
    calls,
    reached,
    get reachedFlag() {
      return reachedFlag;
    },
    get removalFailed() {
      return removalFailed;
    },
    open,
    /** From now on the held point, once met, settles this way on its own (it may be met after the call returned). */
    release(o: "ok" | "fails") {
      autoRelease = o;
      if (reachedFlag && !opened) open(o);
    },
  };
}

/** Make one Staging method throw synchronously, every time, without calling the real one. */
function syncThrowing(inner: Staging<File>, at: SyncPoint | undefined, refused: () => void) {
  if (!at) return inner;
  const boom = (m: string) => {
    refused();
    throw new Error(`${m} threw synchronously`);
  };
  const s: Staging<File> = {
    begin(o) {
      if (at === "begin") boom("begin");
      return inner.begin(o).then((a) => ({
        write(c: Uint8Array) {
          if (at === "write") boom("write");
          return a.write(c);
        },
        finalize() {
          if (at === "finalize") boom("finalize");
          return a.finalize().then((snap) => ({
            snapshot: snap.snapshot,
            release() {
              if (at === "release") boom("release");
              return snap.release();
            },
          }));
        },
        discard() {
          if (at === "discard") boom("discard");
          return a.discard();
        },
      }));
    },
  };
  return s;
}

const CLEANUP_DETAIL = /cleaned up|could not be removed|could not be released/;

async function runRow(row: Row) {
  const h = fakeHost(row);
  vi.stubGlobal("navigator", h.navigator);
  let cleanupRefused = false;
  const ctl = new AbortController();
  const ev = row.hold?.event ?? "";
  const deadlineMs = ev.startsWith("deadline") ? 40 : 10_000;
  const efs = createEfs({
    rpcs: ["https://rpc.example.net/"],
    deployment,
    fetch: h.fetch,
    gateways: { allowSchemes: ["https"], timeoutMs: 10_000 },
  });
  let returned = false;
  let stopped: "caller" | "deadline" | undefined;
  let callsAtStop = 0;
  const markStop = (k: "caller" | "deadline") => {
    if (returned || stopped) return;
    stopped = k;
    callsAtStop = h.calls.length;
  };
  const p = acquireFile(efs, externalFile(3, sha, [G1, G2]), {
    budget: { maxFileBytes: 10n, transferBudget: 100n, deadlineMs },
    staging: syncThrowing(opfsStaging(), row.syncThrow, () => {
      if (row.syncThrow === "discard" || row.syncThrow === "release") cleanupRefused = true;
    }),
    signal: ctl.signal,
  }).then(
    (r) => ({ r, e: undefined }),
    (e: unknown) => ({ r: undefined, e: e as EfsFault }),
  );
  void p.then(() => {
    returned = true;
  });
  const outcome = ev.endsWith("fails") ? "fails" : "ok";
  const first = await Promise.race([
    h.reached.then(() => "reached" as const),
    p.then(() => "returned" as const),
  ]);
  if (first === "reached") {
    if (ev.startsWith("caller")) {
      markStop("caller");
      ctl.abort(new Error("superseded"));
      await tick();
      h.release(outcome);
    } else if (ev.startsWith("deadline")) {
      await sleep(deadlineMs + 25);
      markStop("deadline");
      h.release(outcome);
    } else if (ev.startsWith("then-caller")) {
      h.release(outcome);
      await tick();
      markStop("caller");
      ctl.abort(new Error("superseded"));
    } else {
      await sleep(10);
      h.release(outcome);
    }
  } else h.release(outcome); // met after the call returned (a host release, a cleanup in the background), if at all
  const out = await p;
  const r = out.r as AcquireResult<File> | undefined;
  const verified = r?.grade === "VERIFIED" ? r : undefined;
  const verifiedName = verified ? h.created[h.created.length - 1] : undefined;
  const leftAtReturn = [...h.entries.keys()].filter((n) => n !== verifiedName);
  const cleanup =
    out.e !== undefined
      ? (out.e.details?.["cleanup"] as { state: string; settled: Promise<string> } | undefined)
      : r && r.grade !== "VERIFIED"
        ? r.cleanup
        : undefined;
  const stateAtReturn = cleanup?.state;
  let released: "ok" | "failed" | undefined;
  if (verified)
    released = await verified.file.release().then(
      () => "ok" as const,
      () => "failed" as const,
    );
  const settledTo = cleanup
    ? await Promise.race([
        cleanup.settled.then(
          (x) => x,
          () => "REJECTED",
        ),
        sleep(3_000).then(() => "TIMEOUT"),
      ])
    : undefined;
  await tick();
  const leftAfter = [...h.entries.keys()].filter((n) => n !== verifiedName || released === "ok");
  vi.unstubAllGlobals();
  return {
    h,
    out,
    r,
    stopped,
    callsAtStop,
    leftAtReturn,
    leftAfter,
    stateAtReturn,
    settledTo,
    cleanup,
    released,
    cleanupRefused,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("acquireFile cleanup accounting (generated table)", () => {
  const all = rows();
  it("has the rows it should", () => {
    expect(all.length).toBeGreaterThan(600);
    // Codex's two reproductions (review 3) are rows of the table.
    const names = all.map((r) => r.name);
    expect(names).toContain(
      "cancel caller-ok | removal fails | body right | createWritable fails first",
    );
    expect(names).toContain(
      "cancel deadline-ok | removal fails | body right | createWritable fails first",
    );
  });

  for (const row of all)
    it(row.name, async () => {
      const x = await runRow(row);
      const said = (v: string) => x.stateAtReturn === v || x.settledTo === v;
      const noStopDetail =
        x.r && x.r.grade !== "VERIFIED" && !x.stopped ? (x.r.reason.detail ?? "") : "";

      // A stop is the primary outcome, and nothing starts after it.
      if (x.stopped === "caller") expect(x.out.e?.code).toBe("ABORTED");
      if (x.stopped === "deadline")
        expect(x.r && x.r.grade !== "VERIFIED" ? x.r.reason.code : x.r?.grade).toBe(
          "DEADLINE_EXCEEDED",
        );
      if (x.stopped) expect(x.h.calls.length).toBe(x.callsAtStop);

      // An entry still there is never "done", and is reported.
      if (x.leftAtReturn.length > 0) {
        expect(x.stateAtReturn).not.toBe("done");
        if (!x.cleanup) expect(noStopDetail).toMatch(CLEANUP_DETAIL);
      }
      if (x.leftAfter.length > 0) {
        expect(said("done")).toBe(false);
        if (x.cleanup) expect(x.settledTo).toBe("failed");
        else if (!x.r || x.r.grade !== "VERIFIED") expect(noStopDetail).toMatch(CLEANUP_DETAIL);
      }
      // An entry gone with nothing failed is never "failed".
      if (x.leftAfter.length === 0 && !x.h.removalFailed && !x.cleanupRefused) {
        expect(said("failed")).toBe(false);
        expect(noStopDetail).not.toMatch(CLEANUP_DETAIL);
      }
      // settled resolves, never rejects; no entry is removed twice; every lock is released.
      if (x.cleanup) expect(["done", "failed"]).toContain(x.settledTo);
      for (const n of x.h.removals.values()) expect(n).toBeLessThanOrEqual(1);
      // (An adapter that throws instead of running its own cleanup keeps its own lock: nothing outside it can end it.)
      if (!x.cleanupRefused) expect([...x.h.held]).toEqual([]);
    });
});
