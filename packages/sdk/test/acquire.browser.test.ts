// SPDX-License-Identifier: MIT
// acquireFile in real Chromium, with real OPFS (opfsStaging) or the trusted test sink, and a synthetic streaming fetch
// (no chain, no network): issue 97's bounded draft. Evidence items 1 to 9 of the brief, by number.
import { afterEach, describe, expect, it, vi } from "vitest";
import deployment from "../fixtures/rpc/deployment.json" with { type: "json" };
import { createEfs } from "../src/client.ts";
import { EfsFault } from "../src/core/errors.ts";
import { type AcquireOpts, acquireFile, type Staging } from "../src/files/acquire.ts";
import { readBytes } from "../src/files/bytes.ts";
import { opfsStaging } from "../src/web/opfs-staging.ts";
import {
  bodyStream,
  CHUNK,
  digestBytes,
  digestOf,
  externalFile,
  heldLocks,
  instantFetch,
  KiB,
  listDir,
  logged,
  MiB,
  ok,
  overwrite,
  readBack,
  removeDir,
  routedFetch,
  testSink,
  uniqueDir,
} from "./acquire-fixture.ts";

const G1 = "https://g1.example/file.bin";
const G2 = "https://g2.example/file.bin";

const efsWith = (fetch: never, timeoutMs = 5_000) =>
  createEfs({
    rpcs: ["https://rpc.example.net/"],
    deployment,
    fetch,
    gateways: { allowSchemes: ["https", "ipfs", "ar", "data"], timeoutMs },
  });

const budget = (size: number, o: Partial<AcquireOpts["budget"]> = {}) => ({
  maxFileBytes: BigInt(size) * 2n,
  transferBudget: BigInt(size) * 4n,
  deadlineMs: 120_000,
  ...o,
});

const dirs: string[] = [];
const dir = (): string => {
  const d = uniqueDir();
  dirs.push(d);
  return d;
};
afterEach(async () => {
  for (const d of dirs.splice(0)) await removeDir(d);
});

const lockedFor = async (d: string): Promise<string[]> =>
  (await heldLocks()).filter((n) => n.includes(d));

describe("acquireFile, evidence 1: success over 50 MiB on real OPFS", () => {
  it("64 MiB: verified into one staged file; nothing exposed before finalize; the snapshot reads back right", async () => {
    const size = 64 * MiB;
    const seed = 1;
    const sha = digestOf(seed, size);
    const { fetch, calls } = routedFetch({ [G1]: () => ok(bodyStream({ seed, size })) });
    const d = dir();
    const log: string[] = [];
    const staging = logged(opfsStaging({ dir: d }), log);
    const t0 = performance.now();
    const r = await acquireFile(efsWith(fetch), externalFile(size, sha, [G1]), {
      budget: budget(size),
      staging,
    });
    const t1 = performance.now();
    expect(r.grade).toBe("VERIFIED");
    if (r.grade !== "VERIFIED") return;
    expect(calls).toEqual([G1]);
    // Nothing of the snapshot is touched before finalize resolved; the SDK's read-back is the first read.
    const fin = log.indexOf("finalize#1");
    expect(fin).toBeGreaterThan(0);
    expect(log.slice(0, 2)).toEqual(["estimate", "begin#1"]);
    expect(log.slice(2, fin).every((e) => e === "write#1")).toBe(true);
    expect(log.filter((e) => e === "write#1").length).toBe(size / CHUNK);
    expect(log.slice(fin + 1)).toEqual(["snapshot#1.stream"]);
    // The same snapshot object finalize captured, never reopened by path.
    expect(r.file.snapshot).toBe(staging.finalized[0]?.snapshot);
    expect(r.file.size).toBe(BigInt(size));
    expect(r.file.sha256).toBe(sha);
    expect(r.transfer.spent).toBe(BigInt(size));
    expect(await listDir(d)).toHaveLength(1);
    expect(await readBack(r.file.snapshot)).toEqual({ size, sha256: sha });
    const readBackMs = t1 - (staging.finalizedAt[0] ?? t1);
    console.log(
      `[evidence 1] 64 MiB acquire ${(t1 - t0).toFixed(0)} ms, of which the read-back pass ${readBackMs.toFixed(0)} ms`,
    );
    await r.file.release();
    expect(await listDir(d)).toEqual([]);
    expect(await lockedFor(d)).toEqual([]);
  }, 300_000);
});

describe("acquireFile, evidence 2: a wrong body leaves nothing", () => {
  const size = 1 * MiB;
  const seed = 2;
  const sha = digestOf(seed, size);
  for (const [name, body] of [
    ["last-byte mismatch", { flipLast: true }],
    ["one byte too many", { extra: 1 }],
    ["short EOF", { cut: size - 1000 }],
  ] as const) {
    it(`${name}: MISMATCH, no handle, staging empty`, async () => {
      const { fetch } = routedFetch({ [G1]: () => ok(bodyStream({ seed, size, ...body })) });
      const d = dir();
      const r = await acquireFile(efsWith(fetch), externalFile(size, sha, [G1]), {
        budget: budget(size),
        staging: opfsStaging({ dir: d }),
      });
      expect(r.grade).toBe("MISMATCH");
      expect("file" in r).toBe(false);
      expect(r.attempts[0]?.outcome).toBe("MISMATCH");
      expect(r.attempts.at(-1)).toEqual({
        location: "digest-list",
        outcome: "SKIPPED",
        detail: "other locations are not read by acquireFile yet",
      });
      expect(await listDir(d)).toEqual([]);
      expect(await lockedFor(d)).toEqual([]);
    });
  }
});

describe("acquireFile, evidence 3: mismatch on gateway 1, success on gateway 2", () => {
  it("never holds two files: gateway 1's attempt is discarded before gateway 2's begins", async () => {
    const size = 1 * MiB;
    const seed = 3;
    const sha = digestOf(seed, size);
    const { fetch, calls } = routedFetch({
      [G1]: () => ok(bodyStream({ seed, size, flipLast: true })),
      [G2]: () => ok(bodyStream({ seed, size })),
    });
    const d = dir();
    const log: string[] = [];
    let atSecond: string[] | undefined;
    const staging = logged(opfsStaging({ dir: d }), log, {
      beforeWrite: async (attempt, write) => {
        if (attempt === 2 && write === 1) atSecond = await listDir(d);
      },
    });
    const r = await acquireFile(efsWith(fetch), externalFile(size, sha, [G1, G2]), {
      budget: budget(size),
      staging,
    });
    expect(r.grade).toBe("VERIFIED");
    expect(calls).toEqual([G1, G2]);
    // Chromium keeps an open writable's bytes in a visible `<name>.crswap` beside the file until close(): both
    // names belong to gateway 2's one acquisition; gateway 1's file and its swap are already gone.
    const owners = new Set((atSecond ?? []).map((n) => n.replace(/\.crswap$/, "")));
    expect(owners.size, JSON.stringify(atSecond)).toBe(1);
    expect(atSecond?.length).toBeLessThanOrEqual(2);
    expect(log.indexOf("discard#1")).toBeLessThan(log.indexOf("begin#2"));
    expect(r.attempts.map((a) => a.outcome)).toEqual(["MISMATCH", "VERIFIED"]);
    expect(r.attempts[0]?.charged).toBe(BigInt(size));
    expect(r.transfer.spent).toBe(BigInt(size) * 2n);
    if (r.grade === "VERIFIED") await r.file.release();
    expect(await listDir(d)).toEqual([]);
  });
});

describe("acquireFile, evidence 4: stops with no further fetch", () => {
  const size = 1 * MiB;
  const seed = 4;
  const sha = digestOf(seed, size);

  it("cancel mid-body: ABORTED, staging empty, gateway 2 never asked", async () => {
    const ctl = new AbortController();
    const { fetch, calls } = routedFetch({
      [G1]: () =>
        ok(
          bodyStream({
            seed,
            size,
            onProgress: (at) => {
              if (at >= 256 * KiB) ctl.abort(new Error("superseded"));
            },
          }),
        ),
      [G2]: () => ok(bodyStream({ seed, size })),
    });
    const d = dir();
    const p = acquireFile(efsWith(fetch), externalFile(size, sha, [G1, G2]), {
      budget: budget(size),
      staging: opfsStaging({ dir: d }),
      signal: ctl.signal,
    });
    await expect(p).rejects.toMatchObject({ code: "ABORTED" });
    expect(calls).toEqual([G1]);
    expect(await listDir(d)).toEqual([]);
    expect(await lockedFor(d)).toEqual([]);
  });

  it("a quota failure (test sink at 300 KiB): QUOTA_EXCEEDED, discarded, gateway 2 never asked", async () => {
    const { fetch, calls } = routedFetch({
      [G1]: () => ok(bodyStream({ seed, size })),
      [G2]: () => ok(bodyStream({ seed, size })),
    });
    const sink = testSink({ quotaAt: 300 * KiB });
    const r = await acquireFile(efsWith(fetch), externalFile(size, sha, [G1, G2]), {
      budget: budget(size),
      staging: sink,
    });
    expect(r.grade).toBe("QUOTA_EXCEEDED");
    expect(calls).toEqual([G1]);
    expect(sink.log.at(-1)).toBe("discard#1");
    expect(sink.live()).toBe(0);
  });

  it("a failed discard: STORAGE_FAILED, gateway 2 never asked", async () => {
    const { fetch, calls } = routedFetch({
      [G1]: () => ok(bodyStream({ seed, size, flipLast: true })),
      [G2]: () => ok(bodyStream({ seed, size })),
    });
    const sink = testSink({ failDiscard: true });
    const r = await acquireFile(efsWith(fetch), externalFile(size, sha, [G1, G2]), {
      budget: budget(size),
      staging: sink,
    });
    expect(r.grade).toBe("STORAGE_FAILED");
    expect(r.grade !== "VERIFIED" && r.reason.detail).toMatch(/clean/);
    expect(calls).toEqual([G1]);
    expect(sink.log.filter((e) => e.startsWith("begin"))).toHaveLength(1);
  });
});

describe("acquireFile, evidence 5: abort racing finalize", () => {
  it("an abort that lands as finalize resolves: no handle, the staged file released", async () => {
    const size = 512 * KiB;
    const seed = 5;
    const sha = digestOf(seed, size);
    const ctl = new AbortController();
    const { fetch } = routedFetch({ [G1]: () => ok(bodyStream({ seed, size })) });
    const d = dir();
    const log: string[] = [];
    const staging = logged(opfsStaging({ dir: d }), log, {
      afterFinalize: () => ctl.abort(new Error("superseded")),
    });
    await expect(
      acquireFile(efsWith(fetch), externalFile(size, sha, [G1]), {
        budget: budget(size),
        staging,
        signal: ctl.signal,
      }),
    ).rejects.toMatchObject({ code: "ABORTED" });
    expect(log).toContain("release#1");
    expect(await listDir(d)).toEqual([]);
    expect(await lockedFor(d)).toEqual([]);
  });
});

describe("acquireFile, evidence 6: local storage that changes or short-writes", () => {
  const size = 512 * KiB;
  const seed = 6;
  const sha = digestOf(seed, size);

  it("a short write (test sink): STORAGE_FAILED 'short write', no further fetch", async () => {
    const { fetch, calls } = routedFetch({
      [G1]: () => ok(bodyStream({ seed, size })),
      [G2]: () => ok(bodyStream({ seed, size })),
    });
    const sink = testSink({ shortWriteAt: 100_000 });
    const r = await acquireFile(efsWith(fetch), externalFile(size, sha, [G1, G2]), {
      budget: budget(size),
      staging: sink,
    });
    expect(r.grade).toBe("STORAGE_FAILED");
    expect(r.grade !== "VERIFIED" && r.reason.detail).toMatch(/short write/);
    expect(calls).toEqual([G1]);
    expect(sink.live()).toBe(0);
  });

  it("a same-length change before the snapshot is captured (test sink): STORAGE_FAILED, released", async () => {
    const { fetch, calls } = routedFetch({
      [G1]: () => ok(bodyStream({ seed, size })),
      [G2]: () => ok(bodyStream({ seed, size })),
    });
    const sink = testSink({ mutateBeforeFinalize: true });
    const r = await acquireFile(efsWith(fetch), externalFile(size, sha, [G1, G2]), {
      budget: budget(size),
      staging: sink,
    });
    expect(r.grade).toBe("STORAGE_FAILED");
    expect(calls).toEqual([G1]);
    expect(sink.log.at(-1)).toBe("release#1");
    expect(sink.live()).toBe(0);
  });

  it("a same-length change between finalize and first use (real OPFS): the snapshot refuses, never the new bytes", async () => {
    const { fetch } = routedFetch({ [G1]: () => ok(bodyStream({ seed, size })) });
    const d = dir();
    const r = await acquireFile(efsWith(fetch), externalFile(size, sha, [G1]), {
      budget: budget(size),
      staging: opfsStaging({ dir: d }),
    });
    expect(r.grade).toBe("VERIFIED");
    if (r.grade !== "VERIFIED") return;
    const [name] = await listDir(d);
    expect(name).toMatch(/^acq-[0-9a-f]{32}$/);
    await overwrite(d, name as string, new Uint8Array(size).fill(0x5a));
    let got: unknown;
    try {
      got = await readBack(r.file.snapshot);
    } catch (e) {
      got = e;
    }
    // Chromium errors the stream (TypeError "network error"), never yielding the new bytes.
    expect(got).toBeInstanceOf(Error);
    console.log(
      `[evidence 6] stream() after the change: ${(got as Error).name}: ${(got as Error).message}`,
    );
    let sliced: unknown;
    try {
      sliced = await (r.file.snapshot.slice(0, 16) as unknown as Blob).arrayBuffer();
    } catch (e) {
      sliced = e;
    }
    expect(sliced).toBeInstanceOf(Error);
    console.log(
      `[evidence 6] slice().arrayBuffer() after the change: ${(sliced as Error).name}: ${(sliced as Error).message}`,
    );
    await r.file.release();
    expect(await listDir(d)).toEqual([]);
  });
});

describe("acquireFile, evidence 7: two independent owners of the same bytes", () => {
  it("separate files; one released twice; a third starts; the other still reads in full", async () => {
    const size = 1 * MiB;
    const seed = 7;
    const sha = digestOf(seed, size);
    const { fetch } = routedFetch({ [G1]: () => ok(bodyStream({ seed, size })) });
    const efs = efsWith(fetch);
    const file = externalFile(size, sha, [G1]);
    const d = dir();
    const [a, b] = await Promise.all([
      acquireFile(efs, file, { budget: budget(size), staging: opfsStaging({ dir: d }) }),
      acquireFile(efs, file, { budget: budget(size), staging: opfsStaging({ dir: d }) }),
    ]);
    if (a.grade !== "VERIFIED" || b.grade !== "VERIFIED") throw new Error("not verified");
    expect(a.file.snapshot).not.toBe(b.file.snapshot);
    const two = await listDir(d);
    expect(two).toHaveLength(2);
    await a.file.release();
    await a.file.release(); // idempotent
    const c = await acquireFile(efs, file, {
      budget: budget(size),
      staging: opfsStaging({ dir: d }),
    });
    if (c.grade !== "VERIFIED") throw new Error("not verified");
    const now = await listDir(d);
    expect(now).toHaveLength(2);
    expect(await readBack(b.file.snapshot)).toEqual({ size, sha256: sha });
    await b.file.release();
    await c.file.release();
    expect(await listDir(d)).toEqual([]);
    expect(await lockedFor(d)).toEqual([]);
  });
});

describe("acquireFile, evidence 8: budgets", () => {
  const size = 256 * KiB;
  const seed = 8;
  const sha = digestOf(seed, size);

  it("a missing or non-finite budget field is MISUSE before any fetch", async () => {
    const { fetch, calls } = routedFetch({ [G1]: () => ok(bodyStream({ seed, size })) });
    const efs = efsWith(fetch);
    const file = externalFile(size, sha, [G1]);
    const staging = testSink();
    const good = budget(size);
    const bad: unknown[] = [
      undefined,
      {},
      { ...good, maxFileBytes: undefined },
      { ...good, transferBudget: undefined },
      { ...good, deadlineMs: undefined },
      { ...good, deadlineMs: Number.POSITIVE_INFINITY },
      { ...good, deadlineMs: Number.NaN },
      { ...good, deadlineMs: 0 },
      { ...good, deadlineMs: -5 },
      { ...good, maxFileBytes: 0n },
      { ...good, maxFileBytes: 1_000_000 },
      { ...good, transferBudget: -1n },
      { ...good, transferBudget: Number.POSITIVE_INFINITY },
    ];
    for (const b of bad) {
      await expect(
        acquireFile(efs, file, { budget: b as never, staging }),
        JSON.stringify(b, (_, v) => (typeof v === "bigint" ? `${v}n` : v)),
      ).rejects.toMatchObject({ code: "MISUSE" });
    }
    await expect(
      acquireFile(efs, file, { budget: good, staging: undefined as unknown as Staging }),
    ).rejects.toBeInstanceOf(EfsFault);
    expect(calls).toEqual([]);
    expect(staging.log).toEqual([]);
  });

  it("a file over maxFileBytes is TOO_LARGE before any fetch", async () => {
    const { fetch, calls } = routedFetch({ [G1]: () => ok(bodyStream({ seed, size })) });
    const r = await acquireFile(efsWith(fetch), externalFile(size, sha, [G1]), {
      budget: budget(size, { maxFileBytes: BigInt(size) - 1n }),
      staging: testSink(),
    });
    expect(r.grade).toBe("TOO_LARGE");
    expect(calls).toEqual([]);
  });

  it("an estimate under the file's size is QUOTA_EXCEEDED before any fetch", async () => {
    const { fetch, calls } = routedFetch({ [G1]: () => ok(bodyStream({ seed, size })) });
    const sink = testSink({ free: BigInt(size) - 1n });
    const r = await acquireFile(efsWith(fetch), externalFile(size, sha, [G1]), {
      budget: budget(size),
      staging: sink,
    });
    expect(r.grade).toBe("QUOTA_EXCEEDED");
    expect(calls).toEqual([]);
    expect(sink.log).toEqual(["estimate"]);
  });

  it("the transfer budget stops a second attempt that would pass it: UNAVAILABLE, never MISMATCH", async () => {
    const { fetch, calls } = routedFetch({
      [G1]: () => ok(bodyStream({ seed, size, flipLast: true })),
      [G2]: () => ok(bodyStream({ seed, size })),
    });
    const r = await acquireFile(efsWith(fetch), externalFile(size, sha, [G1, G2]), {
      budget: budget(size, { transferBudget: (BigInt(size) * 3n) / 2n }),
      staging: opfsStaging({ dir: dir() }),
    });
    expect(r.grade).toBe("UNAVAILABLE");
    if (r.grade === "VERIFIED") return;
    expect(r.reason).toMatchObject({ code: "TRANSFER_BUDGET_EXHAUSTED", retry: "after-review" });
    expect(r.transfer).toEqual({
      budget: (BigInt(size) * 3n) / 2n,
      spent: BigInt(size),
      untried: 1,
    });
    expect(calls).toEqual([G1]);
    expect(r.attempts[0]?.outcome).toBe("MISMATCH"); // still shown as evidence
  });

  it("no duplicate-URL rule in this draft (Codex's review): a URL listed twice is requested and charged twice", async () => {
    const { fetch, calls } = routedFetch({
      [G1]: () => ok(bodyStream({ seed, size, flipLast: true })),
    });
    const r = await acquireFile(efsWith(fetch), externalFile(size, sha, [G1, G1]), {
      budget: budget(size),
      staging: testSink(),
    });
    expect(calls).toEqual([G1, G1]);
    expect(r.attempts.map((a) => a.outcome)).toEqual(["MISMATCH", "MISMATCH", "SKIPPED"]);
    expect(r.transfer.spent).toBe(BigInt(size) * 2n);
    expect(r.grade).toBe("MISMATCH");
  });

  it("an HTTP error's body costs nothing", async () => {
    const { fetch } = routedFetch({
      [G1]: () => new Response(bodyStream({ seed, size }), { status: 503 }),
      [G2]: () => ok(bodyStream({ seed, size })),
    });
    const r = await acquireFile(efsWith(fetch), externalFile(size, sha, [G1, G2]), {
      budget: budget(size, { transferBudget: BigInt(size) }),
      staging: testSink(),
    });
    expect(r.grade).toBe("VERIFIED");
    expect(r.attempts[0]).toMatchObject({ outcome: "FAILED", detail: "HTTP 503", charged: 0n });
    expect(r.transfer.spent).toBe(BigInt(size));
    if (r.grade === "VERIFIED") await r.file.release();
  });

  it("the total deadline stops a slow trickle that never trips the idle timer", async () => {
    const { fetch, calls } = routedFetch({
      [G1]: () => ok(bodyStream({ seed, size: 1 * MiB, delayMs: 40 })),
      [G2]: () => ok(bodyStream({ seed, size: 1 * MiB })),
    });
    const d = dir();
    const t0 = performance.now();
    const r = await acquireFile(
      efsWith(fetch, 2_000),
      externalFile(1 * MiB, digestOf(seed, 1 * MiB), [G1, G2]),
      { budget: budget(1 * MiB, { deadlineMs: 300 }), staging: opfsStaging({ dir: d }) },
    );
    const took = performance.now() - t0;
    expect(r.grade).toBe("UNAVAILABLE");
    if (r.grade === "VERIFIED") return;
    expect(r.reason.code).toBe("DEADLINE_EXCEEDED");
    expect(took).toBeLessThan(1_500); // 16 chunks x 40 ms = 640 ms at the least, had it run on
    expect(calls).toEqual([G1]);
    expect(await listDir(d)).toEqual([]);
  });
});

describe("acquireFile, evidence 9: no bypass of the staging route", () => {
  const size = 100 * KiB;
  const seed = 9;
  const sha = digestOf(seed, size);

  it("a warm byte cache is never read or written, and the file is still fetched", async () => {
    const { fetch, calls } = routedFetch({ [G1]: () => ok(bodyStream({ seed, size })) });
    const efs = efsWith(fetch);
    const file = externalFile(size, sha, [G1]);
    const warm = await readBytes(efs, file);
    expect(warm.grade).toBe("VERIFIED");
    expect(calls).toHaveLength(1);
    const get = vi.spyOn(efs._internal.cache.bytes, "get");
    const put = vi.spyOn(efs._internal.cache.bytes, "put");
    const r = await acquireFile(efs, file, { budget: budget(size), staging: testSink() });
    expect(r.grade).toBe("VERIFIED");
    expect(calls).toHaveLength(2);
    expect(get).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
    if (r.grade === "VERIFIED") await r.file.release();
  });

  it("a response with no body reader is FAILED 'no streaming body', never buffered", async () => {
    const arrayBuffer = vi.fn(async () => new ArrayBuffer(size));
    const { fetch } = routedFetch({
      [G1]: () => ({
        ok: true,
        status: 200,
        headers: new Headers(),
        text: async () => "",
        arrayBuffer,
      }),
    });
    const sink = testSink();
    const r = await acquireFile(efsWith(fetch), externalFile(size, sha, [G1]), {
      budget: budget(size),
      staging: sink,
    });
    expect(r.attempts[0]).toMatchObject({ outcome: "FAILED", detail: "no streaming body" });
    expect(r.grade).toBe("UNAVAILABLE");
    expect(arrayBuffer).not.toHaveBeenCalled();
    expect(sink.log).toEqual([]);
  });

  it("own https fails and a data: location follows: SKIPPED 'buffered source', never read", async () => {
    const bytes = new Uint8Array(await new Response(bodyStream({ seed, size })).arrayBuffer());
    let b64 = "";
    for (let i = 0; i < bytes.length; i += 0x8000)
      b64 += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    const data = `data:application/octet-stream;base64,${btoa(b64)}`;
    const { fetch } = routedFetch({ [G1]: () => new Response("busy", { status: 500 }) });
    const sink = testSink();
    const r = await acquireFile(efsWith(fetch), externalFile(size, sha, [G1, data]), {
      budget: budget(size),
      staging: sink,
    });
    expect(r.grade).toBe("UNAVAILABLE");
    expect(r.attempts.map((a) => [a.location, a.outcome, a.detail])).toEqual([
      ["https://g1.example", "FAILED", "HTTP 500"],
      ["data", "SKIPPED", "buffered source"],
      ["digest-list", "SKIPPED", "other locations are not read by acquireFile yet"],
    ]);
    expect(sink.log).toEqual([]);
  });

  it("an allowed web3:// location is SKIPPED 'not metered under a transfer budget yet', never read", async () => {
    const { fetch, calls } = routedFetch({});
    const efs = createEfs({
      rpcs: ["https://rpc.example.net/"],
      deployment,
      fetch,
      gateways: { allowSchemes: ["https", "web3"], timeoutMs: 5_000 },
    });
    const web3 = `web3://0x${"ab".repeat(20)}:${efs.deployment.chainId}/file.bin`;
    const r = await acquireFile(efs, externalFile(size, sha, [web3]), {
      budget: budget(size),
      staging: testSink(),
    });
    expect(r.attempts[0]).toMatchObject({
      outcome: "SKIPPED",
      detail: "not metered under a transfer budget yet",
    });
    expect(r.grade).toBe("UNSUPPORTED_LOCATOR");
    expect(calls).toEqual([]);
  });
});

describe("acquireFile under Codex's meter review (issue 99 review, binding for the draft)", () => {
  const size = 256 * KiB;
  const seed = 11;
  const sha = digestOf(seed, size);

  it("(a) exact fit, wrong full body: a second eligible gateway barred by budget is EXHAUSTED; with none it stays MISMATCH", async () => {
    const two = routedFetch({
      [G1]: () => ok(bodyStream({ seed, size, flipLast: true })),
      [G2]: () => ok(bodyStream({ seed, size })),
    });
    const r = await acquireFile(efsWith(two.fetch), externalFile(size, sha, [G1, G2]), {
      budget: budget(size, { transferBudget: BigInt(size) }),
      staging: testSink(),
    });
    expect(r.grade).toBe("UNAVAILABLE");
    if (r.grade === "VERIFIED") return;
    expect(r.reason.code).toBe("TRANSFER_BUDGET_EXHAUSTED");
    expect(r.transfer.untried).toBeGreaterThanOrEqual(1);
    expect(two.calls).toEqual([G1]);
    expect(r.attempts[0]?.outcome).toBe("MISMATCH");
    expect(r.attempts[1]).toMatchObject({
      location: "https://g2.example",
      outcome: "SKIPPED",
      detail: "transfer budget",
    });

    const one = routedFetch({ [G1]: () => ok(bodyStream({ seed, size, flipLast: true })) });
    const s = await acquireFile(efsWith(one.fetch), externalFile(size, sha, [G1]), {
      budget: budget(size, { transferBudget: BigInt(size) }),
      staging: testSink(),
    });
    expect(s.grade).toBe("MISMATCH");
    expect(s.transfer).toEqual({ budget: BigInt(size), spent: BigInt(size) });
  });

  it("(b) the crossing chunk is charged in full, never written to staging, and the reader is cancelled", async () => {
    let cancelled = false;
    const { fetch } = routedFetch({
      [G1]: () =>
        ok(
          bodyStream({
            seed,
            size,
            extra: CHUNK,
            onCancel: () => {
              cancelled = true;
            },
          }),
        ),
    });
    const sink = testSink();
    const r = await acquireFile(efsWith(fetch), externalFile(size, sha, [G1]), {
      budget: budget(size, { transferBudget: BigInt(size) }),
      staging: sink,
    });
    expect(r.transfer.spent).toBe(BigInt(size + CHUNK));
    expect(r.transfer.spent > r.transfer.budget).toBe(true);
    expect(sink.log.filter((e) => e.startsWith("write")).length).toBe(size / CHUNK);
    expect(cancelled).toBe(true);
    expect(r.attempts[0]).toMatchObject({ outcome: "MISMATCH", detail: "longer than the file" });
    expect(sink.live()).toBe(0);
  });

  it("(c) a zero budget: no request, EXHAUSTED when an eligible source exists; a blocked one is never the budget's", async () => {
    const { fetch, calls } = routedFetch({ [G1]: () => ok(bodyStream({ seed, size })) });
    const r = await acquireFile(efsWith(fetch), externalFile(size, sha, [G1]), {
      budget: budget(size, { transferBudget: 0n }),
      staging: testSink(),
    });
    expect(calls).toEqual([]);
    expect(r.grade).toBe("UNAVAILABLE");
    if (r.grade !== "VERIFIED") expect(r.reason.code).toBe("TRANSFER_BUDGET_EXHAUSTED");
    expect(r.transfer).toEqual({ budget: 0n, spent: 0n, untried: 1 });

    const blocked = await acquireFile(
      efsWith(fetch),
      externalFile(size, sha, ["ar://abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG"]),
      { budget: budget(size, { transferBudget: 0n }), staging: testSink() },
    );
    expect(blocked.grade).not.toBe("UNAVAILABLE");
    if (blocked.grade !== "VERIFIED")
      expect(blocked.reason.code).not.toBe("TRANSFER_BUDGET_EXHAUSTED");
    expect(calls).toEqual([]);
  });

  it("(d) two simultaneous calls on one options object keep separate meters", async () => {
    const { fetch, calls } = routedFetch({ [G1]: () => ok(bodyStream({ seed, size })) });
    const efs = efsWith(fetch);
    const file = externalFile(size, sha, [G1]);
    const opts = { budget: budget(size, { transferBudget: BigInt(size) }), staging: testSink() };
    const [a, b] = await Promise.all([acquireFile(efs, file, opts), acquireFile(efs, file, opts)]);
    expect(a.grade).toBe("VERIFIED");
    expect(b.grade).toBe("VERIFIED");
    expect(a.transfer.spent).toBe(BigInt(size));
    expect(b.transfer.spent).toBe(BigInt(size));
    expect(calls).toEqual([G1, G1]);
    for (const x of [a, b]) if (x.grade === "VERIFIED") await x.file.release();
  });

  it("(e) a VERIFIED result carries transfer { budget, spent }", async () => {
    const { fetch } = routedFetch({ [G1]: () => ok(bodyStream({ seed, size })) });
    const r = await acquireFile(efsWith(fetch), externalFile(size, sha, [G1]), {
      budget: budget(size, { transferBudget: BigInt(size) }),
      staging: testSink(),
    });
    expect(r.grade).toBe("VERIFIED");
    expect(r.transfer).toEqual({ budget: BigInt(size), spent: BigInt(size) });
    if (r.grade === "VERIFIED") await r.file.release();
  });
});

describe("acquireFile under Codex's pull 101 review (stops, settlement, synchronous throws)", () => {
  // Codex's reproductions: the file is one byte [1]; every gateway answers [2]; transfer budget 3 bytes.
  const want = new Uint8Array([1]);
  const sha1 = digestBytes(want);
  const CID = "ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";
  const tiny = (o: { deadlineMs?: number } = {}) => ({
    maxFileBytes: 10n,
    transferBudget: 3n,
    deadlineMs: o.deadlineMs ?? 5_000,
  });
  const wrongEverywhere = () => {
    const calls: string[] = [];
    const fetch = (async (url: string) => {
      calls.push(url);
      return new Response(new Uint8Array([2]));
    }) as never;
    return { fetch, calls };
  };
  const rightEverywhere = () => (async () => new Response(new Uint8Array([1]))) as never;
  const efsOf = (fetch: never) =>
    createEfs({
      rpcs: ["https://rpc.example.net/"],
      deployment,
      fetch,
      gateways: {
        allowSchemes: ["https", "ipfs"],
        ipfs: ["https://gw1.example", "https://gw2.example"],
        timeoutMs: 5_000,
      },
    });
  const cleanupOf = (e: unknown) =>
    (e as { details?: { cleanup?: { state: string; settled: Promise<string> } } }).details?.cleanup;
  const settleWithin = <T>(p: Promise<T>, ms: number): Promise<T | "STILL PENDING"> =>
    Promise.race([
      p,
      new Promise<"STILL PENDING">((r) => setTimeout(() => r("STILL PENDING"), ms)),
    ]);

  it("4a. a stop before any staging: ABORTED and the deadline result carry no cleanup", async () => {
    const hang = (async (_url: string, init?: { signal?: AbortSignal }) =>
      new Promise((_, reject) =>
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))),
      )) as never;
    const ctl = new AbortController();
    setTimeout(() => ctl.abort(new Error("superseded")), 10);
    const e = await acquireFile(efsOf(hang), externalFile(1, sha1, [G1]), {
      budget: tiny(),
      staging: testSink(),
      signal: ctl.signal,
    }).catch((x: unknown) => x);
    expect(e).toMatchObject({ code: "ABORTED" });
    expect((e as EfsFault).details?.["cleanup"]).toBeUndefined();
    const r = await acquireFile(efsOf(hang), externalFile(1, sha1, [G1]), {
      budget: tiny({ deadlineMs: 20 }),
      staging: testSink(),
    });
    expect(r.grade === "VERIFIED" ? r.grade : r.reason.code).toBe("DEADLINE_EXCEEDED");
    expect("cleanup" in r).toBe(false);
  });

  it("4b. ABORTED and the deadline result carry the same cleanup object", async () => {
    const { fetch } = wrongEverywhere();
    const ctl = new AbortController();
    const e = await acquireFile(efsOf(fetch), externalFile(1, sha1, [G1]), {
      budget: tiny(),
      staging: testSink({ hangDiscard: true, beforeDiscard: () => ctl.abort(new Error("x")) }),
      signal: ctl.signal,
    }).catch((x: unknown) => x);
    const r = await acquireFile(efsOf(wrongEverywhere().fetch), externalFile(1, sha1, [G1]), {
      budget: tiny({ deadlineMs: 20 }),
      staging: testSink({ hangDiscard: true }),
    });
    const a = cleanupOf(e);
    const d = r.grade === "VERIFIED" ? undefined : r.cleanup;
    expect(Object.keys(a ?? {}).sort()).toEqual(["settled", "state"]);
    expect(Object.keys(d ?? {}).sort()).toEqual(["settled", "state"]);
    expect(a?.state).toBe("pending");
    expect(a?.settled).toBeInstanceOf(Promise);
    expect((e as EfsFault).details?.["cleanupSettled"]).toBeUndefined();
  });

  it("4c. a begin that resolves after the deadline: pending, then its owner discards it once", async () => {
    let open: () => void = () => {};
    const gate = new Promise<void>((r) => {
      open = r;
    });
    const sink = testSink({ beginGate: gate });
    const r = await acquireFile(efsOf(rightEverywhere()), externalFile(1, sha1, [G1]), {
      budget: tiny({ deadlineMs: 20 }),
      staging: sink,
    });
    expect(r.grade === "VERIFIED" ? r.grade : r.reason.code).toBe("DEADLINE_EXCEEDED");
    if (r.grade === "VERIFIED") return;
    expect(r.cleanup?.state).toBe("pending");
    open();
    expect(await r.cleanup?.settled).toBe("done");
    expect(sink.log.filter((x) => x.startsWith("discard#1 called"))).toHaveLength(1);
    expect(sink.live()).toBe(0);
  });

  it("1a. an abort during the last cleanup of gateway 1 (IPFS, two gateways): ABORTED, no second fetch", async () => {
    const { fetch, calls } = wrongEverywhere();
    const ctl = new AbortController();
    const sink = testSink({ beforeDiscard: () => ctl.abort(new Error("superseded")) });
    const e = await acquireFile(efsOf(fetch), externalFile(1, sha1, [CID]), {
      budget: tiny(),
      staging: sink,
      signal: ctl.signal,
    }).catch((x: unknown) => x);
    // The stop landed while that discard ran: the call settles at once and says so; the one owner finishes it.
    expect(e).toMatchObject({ code: "ABORTED", details: { cleanup: { state: "pending" } } });
    expect(await cleanupOf(e)?.settled).toBe("done");
    expect(calls).toHaveLength(1);
    expect(sink.live()).toBe(0);
    expect(sink.log.filter((x) => x.startsWith("discard#1 called"))).toHaveLength(1);
  });

  it("1b. the same with one HTTPS URL: ABORTED, never a source verdict", async () => {
    const { fetch, calls } = wrongEverywhere();
    const ctl = new AbortController();
    const sink = testSink({ beforeDiscard: () => ctl.abort(new Error("superseded")) });
    await expect(
      acquireFile(efsOf(fetch), externalFile(1, sha1, [G1]), {
        budget: tiny(),
        staging: sink,
        signal: ctl.signal,
      }),
    ).rejects.toMatchObject({ code: "ABORTED" });
    expect(calls).toEqual([G1]);
  });

  it("1c. a 50 ms discard against a 20 ms deadline: DEADLINE_EXCEEDED, never MISMATCH", async () => {
    const { fetch, calls } = wrongEverywhere();
    const sink = testSink({ beforeDiscard: () => new Promise((r) => setTimeout(r, 50)) });
    const r = await acquireFile(efsOf(fetch), externalFile(1, sha1, [CID]), {
      budget: tiny({ deadlineMs: 20 }),
      staging: sink,
    });
    expect(r.grade).toBe("UNAVAILABLE");
    if (r.grade === "VERIFIED") return;
    expect(r.reason.code).toBe("DEADLINE_EXCEEDED");
    expect(calls).toHaveLength(1);
    expect(await r.cleanup?.settled).toBe("done");
    expect(sink.live()).toBe(0);
  });

  it("1d. a synchronous 45 ms discard after the last source against a 20 ms deadline: DEADLINE_EXCEEDED, never MISMATCH", async () => {
    const { fetch, calls } = instantFetch(new Uint8Array([2]));
    const sink = testSink({ syncDiscardMs: 45 });
    const r = await acquireFile(efsOf(fetch), externalFile(1, sha1, [G1]), {
      budget: tiny({ deadlineMs: 20 }),
      staging: sink,
    });
    expect(r.grade).toBe("UNAVAILABLE");
    if (r.grade === "VERIFIED") return;
    expect(r.reason.code).toBe("DEADLINE_EXCEEDED");
    expect(calls).toEqual([G1]);
    expect(sink.live()).toBe(0);
  });

  it("1e. the same synchronous discard with two IPFS gateways: the second gateway never starts", async () => {
    const { fetch, calls } = instantFetch(new Uint8Array([2]));
    const sink = testSink({ syncDiscardMs: 45 });
    const r = await acquireFile(efsOf(fetch), externalFile(1, sha1, [CID]), {
      budget: tiny({ deadlineMs: 20 }),
      staging: sink,
    });
    expect(r.grade === "VERIFIED" ? r.grade : r.reason.code).toBe("DEADLINE_EXCEEDED");
    expect(calls).toHaveLength(1);
  });

  it("2a. a discard that never settles: the 20 ms call still settles, DEADLINE_EXCEEDED with cleanup pending", async () => {
    const { fetch } = wrongEverywhere();
    const sink = testSink({ hangDiscard: true });
    const r = await settleWithin(
      acquireFile(efsOf(fetch), externalFile(1, sha1, [G1]), {
        budget: tiny({ deadlineMs: 20 }),
        staging: sink,
      }),
      150,
    );
    expect(r).not.toBe("STILL PENDING");
    if (r === "STILL PENDING" || r.grade === "VERIFIED") return;
    expect(r.reason.code).toBe("DEADLINE_EXCEEDED");
    expect(r.cleanup?.state).toBe("pending");
  });

  it("2b. a synchronous 45 ms write and instant snapshot reads: never VERIFIED past a 20 ms deadline", async () => {
    const sink = testSink({ syncWriteMs: 45, instantSnapshot: true });
    const r = await acquireFile(efsOf(instantFetch(want).fetch), externalFile(1, sha1, [G1]), {
      budget: tiny({ deadlineMs: 20 }),
      staging: sink,
    });
    expect(r.grade).toBe("UNAVAILABLE");
    if (r.grade === "VERIFIED") return;
    expect(r.reason.code).toBe("DEADLINE_EXCEEDED");
    expect(await r.cleanup?.settled).toBe("done");
    expect(sink.live()).toBe(0);
  });

  it("2c. a deadline past the timer's 32-bit range does not fire at once (split, not overflowed)", async () => {
    const r = await acquireFile(efsOf(rightEverywhere()), externalFile(1, sha1, [G1]), {
      budget: tiny({ deadlineMs: 2 ** 31 + 5_000 }),
      staging: testSink(),
    });
    expect(r.grade).toBe("VERIFIED");
    if (r.grade === "VERIFIED") await r.file.release();
  });

  it("2d. a release failure is never swallowed: STORAGE_FAILED says the staged file could not be released", async () => {
    const sink = testSink({ mutateBeforeFinalize: true, failRelease: true });
    const r = await acquireFile(efsOf(rightEverywhere()), externalFile(1, sha1, [G1]), {
      budget: tiny(),
      staging: sink,
    });
    expect(r.grade).toBe("STORAGE_FAILED");
    if (r.grade !== "VERIFIED") expect(r.reason.detail).toMatch(/could not be released/);
  });

  it("2e. an abort during a cleanup that then fails: ABORTED, never done, settled as failed", async () => {
    const { fetch } = wrongEverywhere();
    const ctl = new AbortController();
    const sink = testSink({
      failDiscard: true,
      beforeDiscard: () => ctl.abort(new Error("superseded")),
    });
    const e = await acquireFile(efsOf(fetch), externalFile(1, sha1, [G1]), {
      budget: tiny(),
      staging: sink,
      signal: ctl.signal,
    }).catch((x: unknown) => x);
    expect(e).toMatchObject({ code: "ABORTED" });
    // The discard fails within microtasks of the abort: the owner may already know by the return (one-way moves).
    expect(["pending", "failed"]).toContain(cleanupOf(e)?.state);
    expect(await cleanupOf(e)?.settled).toBe("failed");
  });

  it("3a. begin throwing synchronously: STORAGE_FAILED, nothing to clean", async () => {
    const sink = testSink({ syncThrowBegin: true });
    const r = await acquireFile(efsOf(rightEverywhere()), externalFile(1, sha1, [G1]), {
      budget: tiny(),
      staging: sink,
    });
    expect(r.grade).toBe("STORAGE_FAILED");
    expect(sink.log).toEqual(["begin threw"]);
  });

  it("3b. finalize throwing synchronously: STORAGE_FAILED and exactly one cleanup", async () => {
    const sink = testSink({ syncThrowFinalize: true });
    const r = await acquireFile(efsOf(rightEverywhere()), externalFile(1, sha1, [G1]), {
      budget: tiny(),
      staging: sink,
    });
    expect(r.grade).toBe("STORAGE_FAILED");
    expect(sink.log.filter((e) => e.startsWith("discard#1 called"))).toHaveLength(1);
    expect(sink.live()).toBe(0);
  });
});
