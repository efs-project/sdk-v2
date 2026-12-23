// SPDX-License-Identifier: MIT
// acquireFile with the real opfsStaging over a fake storage and lock host (Node): a begin whose rollback fails must
// never be counted as a clean cleanup (Codex's second pull 101 review, issue 97 draft).
import { afterEach, describe, expect, it, vi } from "vitest";
import deployment from "../fixtures/rpc/deployment.json" with { type: "json" };
import { createEfs } from "../src/client.ts";
import type { EfsFault } from "../src/core/errors.ts";
import { acquireFile } from "../src/files/acquire.ts";
import { opfsStaging } from "../src/web/opfs-staging.ts";
import { digestBytes, externalFile, routedFetch } from "./acquire-fixture.ts";

const G1 = "https://g1.example/file.bin";
const bytes = new Uint8Array([1, 2, 3]);
const sha = digestBytes(bytes);

type Removal = "ok" | "fails" | "absent";

/** A fake OPFS root and Web Locks: getFileHandle creates the entry; createWritable waits for `open()`. */
function fakeHost(o: { removal: Removal; writable?: "late" | "refused" }) {
  const entries = new Set<string>();
  const held = new Set<string>();
  const log: string[] = [];
  let open: () => void = () => {};
  const gate = new Promise<void>((r) => {
    open = r;
  });
  const dir = {
    async getDirectoryHandle() {
      return dir;
    },
    async getFileHandle(name: string) {
      entries.add(name);
      log.push("getFileHandle");
      return {
        async createWritable() {
          log.push("createWritable");
          if (o.writable === "refused") throw new DOMException("no writable", "InvalidStateError");
          await gate;
          return {
            async write() {},
            async close() {},
            async abort() {
              log.push("abort");
            },
          };
        },
        async getFile(): Promise<File> {
          throw new Error("not used");
        },
      };
    },
    async removeEntry(name: string) {
      log.push(`removeEntry ${o.removal}`);
      if (o.removal === "fails")
        throw new DOMException("the entry is in use", "NoModificationAllowedError");
      entries.delete(name);
      if (o.removal === "absent") throw new DOMException("already gone", "NotFoundError");
    },
  };
  const navigator = {
    storage: { getDirectory: async () => dir },
    locks: {
      async request(name: string, _o: unknown, cb: (lock: unknown) => Promise<void>) {
        held.add(name);
        try {
          await cb({ name });
        } finally {
          held.delete(name);
        }
      },
    },
  };
  vi.stubGlobal("navigator", navigator);
  return { entries, held, log, open };
}

const efs = () =>
  createEfs({
    rpcs: ["https://rpc.example.net/"],
    deployment,
    fetch: routedFetch({ [G1]: () => new Response(bytes.slice()) }).fetch,
    gateways: { allowSchemes: ["https"], timeoutMs: 5_000 },
  });
const budget = (deadlineMs = 30) => ({ maxFileBytes: 10n, transferBudget: 100n, deadlineMs });
const tick = () => new Promise((r) => setTimeout(r, 0));

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("acquireFile over opfsStaging: a late begin's rollback", () => {
  it("Codex's trace: createWritable resolves after the deadline, removeEntry rejects: pending, then failed", async () => {
    const host = fakeHost({ removal: "fails", writable: "late" });
    const r = await acquireFile(efs(), externalFile(3, sha, [G1]), {
      budget: budget(),
      staging: opfsStaging(),
    });
    expect(r.grade === "VERIFIED" ? r.grade : r.reason.code).toBe("DEADLINE_EXCEEDED");
    if (r.grade === "VERIFIED") return;
    expect(r.cleanup?.state).toBe("pending");
    host.open();
    expect(await r.cleanup?.settled).toBe("failed");
    expect(host.entries.size).toBe(1); // still there, and reported so
    expect(host.held.size).toBe(0); // the lock is released all the same
    expect(host.log).toEqual(["getFileHandle", "createWritable", "abort", "removeEntry fails"]);
  });

  it("a late clean rejection (the rollback removed the entry): pending, then done", async () => {
    const host = fakeHost({ removal: "ok", writable: "late" });
    const r = await acquireFile(efs(), externalFile(3, sha, [G1]), {
      budget: budget(),
      staging: opfsStaging(),
    });
    if (r.grade === "VERIFIED") throw new Error("verified");
    expect(r.cleanup?.state).toBe("pending");
    host.open();
    expect(await r.cleanup?.settled).toBe("done");
    expect(host.entries.size).toBe(0);
    expect(host.held.size).toBe(0);
  });

  it("an entry already absent at rollback counts as clean", async () => {
    const host = fakeHost({ removal: "absent", writable: "late" });
    const r = await acquireFile(efs(), externalFile(3, sha, [G1]), {
      budget: budget(),
      staging: opfsStaging(),
    });
    if (r.grade === "VERIFIED") throw new Error("verified");
    host.open();
    expect(await r.cleanup?.settled).toBe("done");
    expect(host.held.size).toBe(0);
  });

  it("the caller's abort during that begin: ABORTED with details.cleanup pending, then failed", async () => {
    const host = fakeHost({ removal: "fails", writable: "late" });
    const ctl = new AbortController();
    const p = acquireFile(efs(), externalFile(3, sha, [G1]), {
      budget: budget(5_000),
      staging: opfsStaging(),
      signal: ctl.signal,
    }).catch((x: unknown) => x);
    while (!host.log.includes("createWritable")) await tick();
    ctl.abort(new Error("superseded"));
    const e = (await p) as EfsFault;
    expect(e.code).toBe("ABORTED");
    const c = e.details?.["cleanup"] as { state: string; settled: Promise<string> } | undefined;
    expect(c?.state).toBe("pending");
    host.open();
    expect(await c?.settled).toBe("failed");
    expect(host.held.size).toBe(0);
  });

  it("no stop: a refused begin whose rollback fails is STORAGE_FAILED and says the entry was not removed", async () => {
    const host = fakeHost({ removal: "fails", writable: "refused" });
    const r = await acquireFile(efs(), externalFile(3, sha, [G1]), {
      budget: budget(5_000),
      staging: opfsStaging(),
    });
    expect(r.grade).toBe("STORAGE_FAILED");
    if (r.grade !== "VERIFIED") expect(r.reason.detail).toMatch(/could not be removed/);
    expect(host.held.size).toBe(0);
  });

  it("no stop: a refused begin whose rollback removes the entry is an ordinary STORAGE_FAILED", async () => {
    const host = fakeHost({ removal: "ok", writable: "refused" });
    const r = await acquireFile(efs(), externalFile(3, sha, [G1]), {
      budget: budget(5_000),
      staging: opfsStaging(),
    });
    expect(r.grade).toBe("STORAGE_FAILED");
    if (r.grade !== "VERIFIED") expect(r.reason.detail).not.toMatch(/could not be removed/);
    expect(host.entries.size).toBe(0);
    expect(host.held.size).toBe(0);
  });
});
