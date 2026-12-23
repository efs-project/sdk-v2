// SPDX-License-Identifier: MIT
// Evidence 10 of issue 97's draft: the JS memory curve of acquireFile (real OPFS) against readBytes with maxBytes
// raised, same generator, 64, 128 and 256 MiB; the read-back pass's time on its own; and the Web Lock's cost in
// opfsStaging's begin. Slow, so out of the default browser run:
//
//   EFS_MEMORY=1 pnpm exec vitest run --project browser test/acquire.memory.browser.test.ts
//
// Measured through the test page's CDP session (vitest.config.ts commands): Runtime.getHeapUsage, as
// usedSize + backingStorageSize (ArrayBuffer backing stores and external strings), sampled at every 8 MiB the
// synthetic body delivers and once after the call returns (result still held). Each sample is read twice: "raw" as
// it stands, then "live" after HeapProfiler.collectGarbage. Figures are MiB above a GC'd baseline taken just before
// the read. Not counted: the browser and storage processes (where OPFS and Blob data live), and the renderer's
// allocations outside V8's heap and backing stores.

import { describe, expect, it } from "vitest";
import { commands } from "vitest/browser";
import deployment from "../fixtures/rpc/deployment.json" with { type: "json" };
import { createEfs } from "../src/client.ts";
import { acquireFile } from "../src/files/acquire.ts";
import { readBytes } from "../src/files/bytes.ts";
import { opfsStaging } from "../src/web/opfs-staging.ts";
import {
  bodyStream,
  digestOf,
  externalFile,
  logged,
  MiB,
  ok,
  removeDir,
  routedFetch,
  uniqueDir,
} from "./acquire-fixture.ts";

interface Heap {
  usedSize: number;
  totalSize: number;
  embedderHeapUsedSize: number;
  backingStorageSize: number;
}
declare module "vitest/browser" {
  interface BrowserCommands {
    heapUsage(): Promise<Heap>;
    collectGarbage(): Promise<void>;
  }
}

const URL1 = "https://g1.example/big.bin";
const SIZES = [64, 128, 256].map((m) => m * MiB);
const REPS = 5;
const STEP = 8 * MiB;
const m = (h: Heap): number => h.usedSize + h.backingStorageSize;
const mib = (n: number): string => (n / MiB).toFixed(1);
const efsFor = (
  size: number,
  seed: number,
  onProgress?: (at: number, done: boolean) => Promise<void>,
) => {
  const { fetch, calls } = routedFetch({
    [URL1]: () => ok(bodyStream({ seed, size, ...(onProgress ? { onProgress } : {}) })),
  });
  return {
    efs: createEfs({
      rpcs: ["https://rpc.example.net/"],
      deployment,
      fetch,
      gateways: { allowSchemes: ["https"], timeoutMs: 30_000 },
    }),
    calls,
  };
};

interface Sampled {
  baseline: number;
  peakRaw: number;
  peakLive: number;
  afterLive: number;
  samples: number;
  /** Where the raw peak was: "after" (the call returned) or the MiB delivered. */
  peakRawAt: string;
}

/** Sample at every 8 MiB the body delivers (and at EOF), then once after the call; baseline after a GC. */
async function sampled(
  size: number,
  seed: number,
  run: (efs: ReturnType<typeof createEfs>) => Promise<() => void>,
): Promise<Sampled> {
  const raw: number[] = [];
  const live: number[] = [];
  const labels: string[] = [];
  let at = 0;
  const take = async (label = `${(at / MiB).toFixed(0)} MiB`): Promise<void> => {
    labels.push(label);
    raw.push(m(await commands.heapUsage()));
    await commands.collectGarbage();
    live.push(m(await commands.heapUsage()));
  };
  let next = 0;
  const onProgress = async (delivered: number, done: boolean): Promise<void> => {
    at = delivered;
    if (done || delivered >= next) {
      await take(done ? "EOF" : undefined);
      next = delivered + STEP;
    }
  };
  const { efs } = efsFor(size, seed, onProgress);
  await commands.collectGarbage();
  const baseline = m(await commands.heapUsage());
  const done = await run(efs);
  await take("after"); // after the call, result still held
  const afterLive = live[live.length - 1] ?? 0;
  done();
  return {
    baseline,
    peakRaw: Math.max(...raw) - baseline,
    peakLive: Math.max(...live) - baseline,
    afterLive: afterLive - baseline,
    samples: raw.length,
    peakRawAt: labels[raw.indexOf(Math.max(...raw))] ?? "?",
  };
}

const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const i = s.length >> 1;
  return s.length % 2 ? (s[i] as number) : ((s[i - 1] as number) + (s[i] as number)) / 2;
};
const range = (xs: number[]): string => `${mib(Math.min(...xs))}..${mib(Math.max(...xs))}`;
const rangeMs = (xs: number[]): string =>
  `${Math.min(...xs).toFixed(0)}..${Math.max(...xs).toFixed(0)}`;

describe("evidence 10: memory curve, acquireFile (OPFS) against readBytes (maxBytes raised)", () => {
  it("calibration: a 64 MiB Uint8Array shows in usedSize + backingStorageSize", async () => {
    await commands.collectGarbage();
    const before = m(await commands.heapUsage());
    const big = new Uint8Array(64 * MiB).fill(1);
    const during = m(await commands.heapUsage());
    expect(big[big.length - 1]).toBe(1);
    console.log(`[calibration] +64 MiB array: counter rose ${mib(during - before)} MiB`);
    expect(during - before).toBeGreaterThan(60 * MiB);
  });

  it("memory: 5 runs per side and size, alternating", async () => {
    const rows: Record<string, Sampled[]> = {};
    const shas = new Map(SIZES.map((s, i) => [s, digestOf(100 + i, s)]));
    for (let rep = 0; rep < REPS; rep++) {
      for (const [i, size] of SIZES.entries()) {
        const seed = 100 + i;
        const sha = shas.get(size) as `0x${string}`;
        const file = externalFile(size, sha, [URL1]);
        const sides =
          rep % 2 ? (["readBytes", "acquire"] as const) : (["acquire", "readBytes"] as const);
        for (const side of sides) {
          const dir = uniqueDir();
          const out = await sampled(size, seed, async (efs) => {
            if (side === "acquire") {
              const r = await acquireFile(efs, file, {
                budget: {
                  maxFileBytes: BigInt(size),
                  transferBudget: BigInt(size),
                  deadlineMs: 600_000,
                },
                staging: opfsStaging({ dir }),
              });
              if (r.grade !== "VERIFIED") throw new Error(`acquire ${r.grade}`);
              return () => {
                void r.file.release().then(() => removeDir(dir));
              };
            }
            const r = await readBytes(efs, file, { maxBytes: BigInt(size), otherLocations: false });
            if (r.grade !== "VERIFIED" || r.bytes?.length !== size)
              throw new Error(`readBytes ${r.grade}`);
            const held = r.bytes;
            return () => {
              void held.length;
            };
          });
          const key = `${side} ${size / MiB}`;
          rows[key] = [...(rows[key] ?? []), out];
          await removeDir(dir);
        }
      }
    }
    for (const [k, xs] of Object.entries(rows)) {
      console.log(
        `[memory] ${k} MiB: peak raw median ${mib(median(xs.map((x) => x.peakRaw)))} (${range(xs.map((x) => x.peakRaw))}); ` +
          `peak live median ${mib(median(xs.map((x) => x.peakLive)))} (${range(xs.map((x) => x.peakLive))}); ` +
          `after live median ${mib(median(xs.map((x) => x.afterLive)))} (${range(xs.map((x) => x.afterLive))}); ` +
          `baseline median ${mib(median(xs.map((x) => x.baseline)))}; samples ${xs[0]?.samples}; ` +
          `raw peak at ${[...new Set(xs.map((x) => x.peakRawAt))].join("/")}; runs ${xs.length}`,
      );
    }
  });

  it("limiter probe: the generator alone, and the generator plus sha256 (noble), 256 MiB", async () => {
    const size = 256 * MiB;
    for (let rep = 0; rep < 3; rep++) {
      let t0 = performance.now();
      const reader = bodyStream({ seed: 7, size }).getReader();
      for (;;) if ((await reader.read()).done) break;
      const gen = performance.now() - t0;
      t0 = performance.now();
      digestOf(7, size);
      const hashed = performance.now() - t0;
      console.log(
        `[limiter] 256 MiB: generator through a stream ${gen.toFixed(0)} ms; generator + sha256 ${hashed.toFixed(0)} ms`,
      );
    }
  });

  it("time: whole call and the read-back pass, no sampling, 5 runs per side and size, alternating", async () => {
    const t: Record<string, { total: number[]; back: number[] }> = {};
    for (let rep = 0; rep < REPS; rep++) {
      for (const [i, size] of SIZES.entries()) {
        const seed = 100 + i;
        const sha = digestOf(seed, size);
        const file = externalFile(size, sha, [URL1]);
        const sides =
          rep % 2 ? (["readBytes", "acquire"] as const) : (["acquire", "readBytes"] as const);
        for (const side of sides) {
          const { efs, calls } = efsFor(size, seed);
          const key = `${side} ${size / MiB}`;
          const row = t[key] ?? { total: [], back: [] };
          t[key] = row;
          if (side === "acquire") {
            const dir = uniqueDir();
            const staging = logged(opfsStaging({ dir }), []);
            const t0 = performance.now();
            const r = await acquireFile(efs, file, {
              budget: {
                maxFileBytes: BigInt(size),
                transferBudget: BigInt(size),
                deadlineMs: 600_000,
              },
              staging,
            });
            const t1 = performance.now();
            if (r.grade !== "VERIFIED") throw new Error(`acquire ${r.grade}`);
            expect(calls).toEqual([URL1]);
            row.total.push(t1 - t0);
            row.back.push(t1 - (staging.finalizedAt[0] ?? t1));
            await r.file.release();
            await removeDir(dir);
          } else {
            const t0 = performance.now();
            const r = await readBytes(efs, file, { maxBytes: BigInt(size), otherLocations: false });
            const t1 = performance.now();
            if (r.grade !== "VERIFIED" || r.bytes?.length !== size)
              throw new Error(`readBytes ${r.grade}`);
            expect(calls).toEqual([URL1]);
            row.total.push(t1 - t0);
          }
          await commands.collectGarbage();
        }
      }
    }
    for (const [k, x] of Object.entries(t))
      console.log(
        `[time] ${k} MiB: total median ${median(x.total).toFixed(0)} ms (${rangeMs(x.total)})` +
          (x.back.length
            ? `; read-back median ${median(x.back).toFixed(0)} ms (${rangeMs(x.back)})`
            : "") +
          `; runs ${x.total.length}`,
      );
  });

  it("the Web Lock in opfsStaging's begin: begin with it, the same OPFS steps without it, and the grant alone", async () => {
    const N = 40;
    const dir = uniqueDir();
    const withLock: number[] = [];
    const without: number[] = [];
    const grant: number[] = [];
    const staging = opfsStaging({ dir });
    const root = await navigator.storage.getDirectory();
    for (let i = 0; i < N; i++) {
      // with: opfsStaging.begin (lock, then directory, file, writable)
      let t0 = performance.now();
      const a = await staging.begin({ size: 1n, sha256: `0x${"00".repeat(32)}` });
      withLock.push(performance.now() - t0);
      await a.discard();
      // without: the same OPFS steps, no lock
      t0 = performance.now();
      const d = await (await navigator.storage.getDirectory()).getDirectoryHandle(dir, {
        create: true,
      });
      const name = `nolock-${i}`;
      const h = await d.getFileHandle(name, { create: true });
      const w = await h.createWritable({ keepExistingData: false });
      without.push(performance.now() - t0);
      await w.abort();
      await d.removeEntry(name);
      // the grant alone
      t0 = performance.now();
      let release: () => void = () => {};
      const held = new Promise<void>((r) => {
        release = r;
      });
      await new Promise<void>((granted) => {
        void navigator.locks.request(`efs-staging-probe-${i}`, { ifAvailable: true }, async () => {
          granted();
          await held;
        });
      });
      grant.push(performance.now() - t0);
      release();
    }
    void root;
    await removeDir(dir);
    const f = (xs: number[]) =>
      `median ${median(xs).toFixed(2)} ms (${Math.min(...xs).toFixed(2)}..${Math.max(...xs).toFixed(2)})`;
    console.log(
      `[lock] begin with the Web Lock ${f(withLock)}; same OPFS steps without ${f(without)}; lock grant alone ${f(grant)}; ${N} runs each, interleaved`,
    );
  });
});
