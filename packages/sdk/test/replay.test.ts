// SPDX-License-Identifier: MIT
// The shipped RPC transcripts replay the real SDK with no chain: every call is answered, every outcome reproduces.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createWriter,
  memoryJournal,
  type SequenceEvent,
  type SequenceProgress,
} from "../src/actions/index.ts";
import type { Journal } from "../src/actions/journal.ts";
import type { Eip1193Like } from "../src/chain/rpc.ts";
import { createEfs } from "../src/client.ts";
import type { RecordId, SubjectId } from "../src/core/hex.ts";
import { openFile, readBytes, readRange } from "../src/files/bytes.ts";
import { planEditFile } from "../src/files/edit.ts";
import { listFolder, openObject } from "../src/files/folders.ts";
import {
  createRpcReplay,
  type RpcTranscript,
  replayFetch,
  replayProvider,
} from "../src/testing/index.ts";

const DIR = join(import.meta.dirname, "../fixtures/rpc");
const load = (n: string) =>
  JSON.parse(readFileSync(join(DIR, `${n}.json`), "utf8")) as RpcTranscript;
const deployment = JSON.parse(readFileSync(join(DIR, "deployment.json"), "utf8")) as unknown;
const RPC = "https://rpc.example.net/";

const client = (t: RpcTranscript) => {
  const f = replayFetch(t);
  return { efs: createEfs({ rpcs: [RPC], deployment, fetch: f }), replay: f.replay };
};

describe("RPC transcript replay", () => {
  it("ships the read and edit-flow cases and the deployment document", () => {
    expect(readdirSync(DIR).sort()).toEqual(
      [
        "deployment",
        "edit-confirming-final",
        "edit-one-approval",
        "edit-reload-resume",
        "open-absent",
        "open-external-https",
        "open-folder",
        "open-inline",
        "open-span",
        "pin-verified",
      ].map((n) => `${n}.json`),
    );
  });

  it("pin-verified", async () => {
    const { efs, replay } = client(load("pin-verified"));
    expect((await efs.pin()).status).toBe("VERIFIED");
    expect(replay.misses).toEqual([]);
  });

  // Object links route by openObject first: the FILE result's `open` is the file's own open, reused for its bytes.
  const opened = async (efs: ReturnType<typeof createEfs>, id: string) => {
    const o = await openObject(efs, id as SubjectId);
    if (o.status !== "FILE") throw new Error(o.status);
    if (o.open.status !== "PRESENT") throw new Error(o.open.status);
    return o.open.file;
  };

  it("open-inline: openObject → FILE → readBytes", async () => {
    const t = load("open-inline");
    const { efs, replay } = client(t);
    const f = await opened(efs, t.ids["file"] as string);
    const b = await readBytes(efs, f);
    expect(b.grade).toBe("VERIFIED");
    expect(b.bytes?.length).toBe(Number(f.size));
    // back to the same link in the same client (client dev 2026-12-06): the warm open's header read is recorded
    const again = await opened(efs, t.ids["file"] as string);
    expect([again.revision, again.revisionPublisher]).toEqual([f.revision, f.revisionPublisher]);
    expect(replay.misses).toEqual([]);
  });

  it("open-absent: openObject → ABSENT_PROVEN", async () => {
    const t = load("open-absent");
    const { efs, replay } = client(t);
    expect((await openObject(efs, t.ids["file"] as SubjectId)).status).toBe("ABSENT_PROVEN");
    expect((await openObject(efs, t.ids["file"] as SubjectId)).status).toBe("ABSENT_PROVEN"); // the same link again
    expect(replay.misses).toEqual([]);
  });

  it("open-folder: openObject → FOLDER with its owner → listFolder", async () => {
    const t = load("open-folder");
    const { efs, replay } = client(t);
    const id = t.ids["folder"] as RecordId;
    const o = await openObject(efs, id);
    if (o.status !== "FOLDER") throw new Error(o.status);
    expect(o.folder.directory).toBe(id.toLowerCase());
    expect(o.folder.owner).toMatch(/^0x[0-9a-f]{64}$/);
    const page = await listFolder(efs, o.folder);
    if (page.status !== "PRESENT") throw new Error(page.status);
    expect(page.rows.length).toBeGreaterThan(0);
    expect(replay.misses).toEqual([]);
  });

  it("open-span: openObject → FILE → readRange across a chunk edge → readBytes", async () => {
    const t = load("open-span");
    const { efs, replay } = client(t);
    const f = await opened(efs, t.ids["file"] as string);
    expect(f.size).toBe(20_000n);
    const r = await readRange(efs, f, { offset: 8150n, length: 20n });
    expect(r.grade).toBe("VERIFIED");
    expect(r.bytes?.length).toBe(20);
    expect((await readBytes(efs, f)).grade).toBe("VERIFIED");
    const again = await opened(efs, t.ids["file"] as string); // the same link again: the warm open
    expect([again.revision, again.revisionPublisher]).toEqual([f.revision, f.revisionPublisher]);
    expect(replay.misses).toEqual([]);
  });

  it("open-external-https: openObject → FILE, blocked by default, then allowed for one origin (the https half routed)", async () => {
    const t = load("open-external-https");
    const text = new TextEncoder().encode(t.ids["httpsText"] as string);
    const rpc = replayFetch(t);
    const fetch = (async (url: string, init: { method: string; body?: string }) =>
      url === t.ids["httpsUrl"]
        ? {
            ok: true,
            status: 200,
            headers: { get: (n: string) => (n === "content-length" ? String(text.length) : null) },
            text: async () => "",
            arrayBuffer: async () => text.slice().buffer,
          }
        : rpc(url, init as never)) as never;
    const efs = createEfs({ rpcs: [RPC], deployment, fetch });
    const f = await opened(efs, t.ids["file"] as string);
    const blocked = await readBytes(efs, f);
    expect(blocked.grade).toBe("POLICY_BLOCKED");
    expect(blocked.blockedOrigins).toEqual(["https://files.example"]);
    expect((await readBytes(efs, f, { allowOrigins: ["https://files.example"] })).grade).toBe(
      "VERIFIED",
    );
    // opened again in the same client (a "Load from", or back to the link): the body from the record cache, its
    // header read for the publisher (client dev 2026-12-06: this call was missing from the transcript)
    const again = await opened(efs, t.ids["file"] as string);
    expect([again.revision, again.revisionPublisher]).toEqual([f.revision, f.revisionPublisher]);
    expect(rpc.replay.misses).toEqual([]);
  });

  it("a call outside the transcript is a visible miss, answered with a JSON-RPC error and the caller's id", () => {
    const r = createRpcReplay(load("pin-verified"));
    const out = r.answer([
      { jsonrpc: "2.0", id: 41, method: "eth_chainId", params: [] },
      { jsonrpc: "2.0", id: 42, method: "eth_unrecorded", params: [] },
    ]) as { id: number; result?: string; error?: { code: number } }[];
    expect(out.map((x) => x.id)).toEqual([41, 42]);
    expect(out[0]?.result).toMatch(/^0x/);
    expect(out[1]?.error?.code).toBe(-32601);
    expect(r.misses).toEqual(["eth_unrecorded []"]);
  });
});

/**
 * The edit flows, replayed exactly as their `steps` say: both halves chain-free (replayFetch for the RPC half,
 * replayProvider as the wallet), with a journal that outlives the "page reload". This is the client's e2e in small.
 */
describe("edit-flow transcript replay (RPC and wallet halves)", () => {
  // A recorded send replays at the time it was recorded: a part's deadline is its basis block's timestamp + 15 minutes,
  // and a send whose deadline this device's clock has passed is never signed (CHAIN_STALLED / BASIS_STALE). Date.now is
  // shifted back to just after the transcript's latest block, and keeps running from there.
  const realNow = Date.now;
  const loadAt = (n: string) => {
    const t = load(n);
    const stamps = [...JSON.stringify(t).matchAll(/"timestamp":"(0x[0-9a-f]+)"/g)].map((m) =>
      Number(BigInt(m[1] as string)),
    );
    if (stamps.length === 0) throw new Error(`${n}: no block timestamps`);
    const offset = realNow() - (Math.max(...stamps) + 5) * 1000;
    vi.spyOn(Date, "now").mockImplementation(() => realNow() - offset);
    return t;
  };
  afterEach(() => {
    vi.restoreAllMocks();
  });
  const session = (fetch: ReturnType<typeof replayFetch>) =>
    createEfs({ rpcs: [RPC], deployment, fetch });
  const edit = async (
    t: RpcTranscript,
    efs: ReturnType<typeof createEfs>,
    writer: Parameters<typeof planEditFile>[1],
  ) => {
    const file = { kind: "file" as const, subject: t.ids["file"] as SubjectId };
    const opened = await openFile(efs, file);
    if (opened.status !== "PRESENT") throw new Error(opened.status);
    expect(opened.file.revision).toBe(t.ids["base"]);
    const r = await planEditFile(efs, writer, {
      file,
      base: { kind: "revision", recordId: opened.file.revision as RecordId },
      content: new TextEncoder().encode(t.ids["text"]),
    });
    if (r.status !== "PLANNED") throw new Error(r.status);
    expect(r.review.revision).toBe(t.ids["revision"]);
    return r;
  };

  it("edit-one-approval: one approval, COMPLETE (confirming), and the new HEAD reads back", async () => {
    const t = loadAt("edit-one-approval");
    const fetch = replayFetch(t);
    const wallet = replayProvider(t, { strict: true }); // each wallet answer at most once
    const efs = session(fetch);
    const writer = await createWriter(efs, {
      authorizer: { kind: "eip1193", profile: "direct", provider: wallet },
      journal: memoryJournal(),
    });
    const r = await edit(t, efs, writer);
    expect(await writer.runSequence(r.parts)).toMatchObject({
      state: "COMPLETE",
      final: false,
      // what the banner names and holds per file
      effect: { kind: "files.edit", file: t.ids["file"], revision: t.ids["revision"] },
    });
    const after = await openFile(efs, { kind: "file", subject: t.ids["file"] as SubjectId });
    if (after.status !== "PRESENT") throw new Error(after.status);
    expect(after.file.revision).toBe(t.ids["revision"]);
    const bytes = await readBytes(efs, after.file);
    expect(new TextDecoder().decode(bytes.bytes)).toBe(t.ids["text"]);
    expect([fetch.replay.misses, wallet.misses]).toEqual([[], []]);
  });

  it("edit-reload-resume: a lost response and a reload settle from the ledger, never sent twice", async () => {
    const t = loadAt("edit-reload-resume");
    const fetch = replayFetch(t);
    const wallet = replayProvider(t, { strict: true }); // each wallet answer at most once
    const journal = memoryJournal(); // survives the reload, like the client's IndexedDB journal
    const efs1 = session(fetch); // page load 1
    const w1 = await createWriter(efs1, {
      authorizer: { kind: "eip1193", profile: "direct", provider: wallet },
      journal,
    });
    const r = await edit(t, efs1, w1);
    expect(await w1.runSequence(r.parts, { settleMs: 0 })).toMatchObject({
      state: "IN_FLIGHT",
      committed: 0,
    });
    // page load 2: a new client and writer over the same journal
    const w2 = await createWriter(session(fetch), {
      authorizer: { kind: "eip1193", profile: "direct", provider: wallet },
      journal,
    });
    const [open] = await w2.pendingSequences();
    expect(open).toMatchObject({
      state: "IN_FLIGHT",
      committed: 0,
      total: 1,
      effect: { kind: "files.edit", file: t.ids["file"], revision: t.ids["revision"] }, // named after the reload
    });
    if (!open) return;
    expect(await w2.resume(open.sequenceId)).toMatchObject({ state: "COMPLETE", final: false });
    // The replay itself made exactly one send (strict: a second one would be a miss), and the recording has one.
    expect(t.wallet?.filter((c) => c.method === "eth_sendTransaction")).toHaveLength(1);
    expect([fetch.replay.misses, wallet.misses]).toEqual([[], []]);
  });

  it("edit-confirming-final: COMPLETE turns final once its block is finalized", async () => {
    const t = loadAt("edit-confirming-final");
    const fetch = replayFetch(t);
    const wallet = replayProvider(t, { strict: true }); // each wallet answer at most once
    const efs = session(fetch);
    const writer = await createWriter(efs, {
      authorizer: { kind: "eip1193", profile: "direct", provider: wallet },
      journal: memoryJournal(),
    });
    const r = await edit(t, efs, writer);
    const saved = await writer.runSequence(r.parts);
    expect(saved).toMatchObject({ state: "COMPLETE", final: false });
    expect(await writer.reconcileSequence(saved.sequenceId)).toMatchObject({
      state: "COMPLETE",
      final: true,
    });
    expect(await writer.pendingSequences()).toEqual([]);
    expect([fetch.replay.misses, wallet.misses]).toEqual([[], []]);
  });

  it("onProgress changes nothing: the same journal, RPC and wallet calls and outcome, even when it rejects", async () => {
    /** One replayed edit save; every journal, RPC and wallet call is logged by method, in order. */
    const run = async (onProgress?: (p: SequenceProgress, e: SequenceEvent) => void) => {
      const t = loadAt("edit-one-approval");
      const calls: string[] = [];
      const f = replayFetch(t);
      const fetch = Object.assign(
        (url: string, init?: { body?: unknown }) => {
          const body = JSON.parse(String(init?.body)) as { method: string } | { method: string }[];
          for (const m of Array.isArray(body) ? body : [body]) calls.push(`rpc ${m.method}`);
          return f(url, init as never);
        },
        { replay: f.replay },
      ) as unknown as typeof f;
      const inner = replayProvider(t, { strict: true });
      const wallet: Eip1193Like = {
        request: (a) => {
          calls.push(`wallet ${a.method}`);
          return inner.request(a);
        },
      };
      const j = memoryJournal();
      const logged =
        <A extends unknown[], R>(name: string, fn: (...a: A) => R) =>
        (...a: A): R => {
          calls.push(`journal ${name}`);
          return fn(...a);
        };
      const journal: Journal = {
        durable: j.durable,
        put: logged("put", j.put),
        get: logged("get", j.get),
        unresolved: logged("unresolved", j.unresolved),
        putSequence: logged("putSequence", j.putSequence),
        getSequence: logged("getSequence", j.getSequence),
        openSequences: logged("openSequences", j.openSequences),
        withLock: (l, w, fn) => {
          calls.push("journal withLock");
          return j.withLock(l, w, fn);
        },
      };
      const efs = session(fetch);
      const writer = await createWriter(efs, {
        authorizer: { kind: "eip1193", profile: "direct", provider: wallet },
        journal,
      });
      const r = await edit(t, efs, writer);
      const { sequenceId: _id, ...outcome } = await writer.runSequence(
        r.parts,
        onProgress ? { onProgress } : {},
      );
      expect([f.replay.misses, inner.misses]).toEqual([[], []]);
      return { calls, outcome };
    };
    const plain = await run();
    const events: SequenceEvent[] = [];
    // An async callback that rejects every time: handled inside the SDK, never an unhandled rejection.
    const watched = await run(async (_p, e) => {
      events.push(e);
      throw new Error("rejected");
    });
    expect(events).toEqual([
      { kind: "wallet-request", parts: [0] },
      { kind: "committed", index: 0 },
    ]);
    expect(watched.outcome).toEqual(plain.outcome);
    expect(watched.outcome).toMatchObject({ state: "COMPLETE" });
    expect(watched.calls).toEqual(plain.calls); // no extra journal read, RPC or wallet request from the events
  });

  it("a strict wallet replay refuses a request made more often than recorded (a second send is a miss)", async () => {
    const t = loadAt("edit-one-approval");
    const send = t.wallet?.find((c) => c.method === "eth_sendTransaction");
    if (!send) throw new Error("no recorded send");
    const strict = replayProvider(t, { strict: true });
    const args = { method: send.method, params: send.params as readonly unknown[] };
    expect(await strict.request(args)).toBe(send.result);
    await expect(strict.request(args)).rejects.toMatchObject({ code: 4200 });
    expect(strict.misses).toHaveLength(1);
    const lenient = replayProvider(t);
    await lenient.request(args);
    expect(await lenient.request(args)).toBe(send.result); // the default repeats the last answer
    expect(lenient.misses).toEqual([]);
  });
});
