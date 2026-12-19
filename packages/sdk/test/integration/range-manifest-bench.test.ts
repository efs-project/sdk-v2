// SPDX-License-Identifier: MIT
// The range-manifest EXPERIMENT's measurements (sdk-v2 issue 73; docs/design/range-manifest-experiment.md,
// "Measurements"). Heavy, so skipped unless EFS_RANGE_BENCH=1; run it once, by hand:
//   EFS_RANGE_BENCH=1 EFS_SDK_FIXTURE_PORT_RANGE=18960-18969 pnpm --filter @efs/sdk exec vitest run \
//     --project integration test/integration/range-manifest-bench.test.ts
// It generates, in a temp directory that it deletes after: a talk-sized fragmented MP4 (ffmpeg testsrc plus a sine tone,
// 4 minutes at 1280x720, a keyframe and fragment every 2 s; skipped with a message when ffmpeg is absent) and a
// 512 MiB pseudo-random file (AES-256-CTR keystream from a fixed key: deterministic). Both are served from disk by
// local stub carriers on 127.0.0.1 (one with 50 ms of injected latency per request). It publishes on the fixture chain
// (anvil, the fixture's default build target) and prints a JSON report; EFS_RANGE_BENCH_OUT names a file to write it to.
// Account 982 of anvil's public development mnemonic (used by no other test file).
import { createCipheriv, createHash } from "node:crypto";
import {
  closeSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mnemonicToAccount } from "viem/accounts";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { createWriter, memoryJournal } from "../../src/actions/index.ts";
import { createEfs, type Efs } from "../../src/client.ts";
import type { Address, Hex, RecordId } from "../../src/core/hex.ts";
import { type OpenedFile, openFile } from "../../src/files/bytes.ts";
import { planCreateFile } from "../../src/files/entries.ts";
import {
  createRangeReader,
  encodeManifest,
  type LoadedRangeManifest,
  loadRangeManifest,
  type ManifestShape,
  planBindRangeManifest,
  proofFile,
  proofSlotBytes,
  treeRoot,
} from "../../src/files/experimental/range-manifest.ts";
import { type Carrier, fragmentedMp4, hasFfmpeg, mp4Boxes, serveCarrier } from "./range-helpers.ts";

const env = process.env as { EFS_RANGE_BENCH?: string; EFS_RANGE_BENCH_OUT?: string };
const BENCH = env.EFS_RANGE_BENCH === "1";
const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8"));
const MN = "test test test test test test test test test test test junk";
const alice = mnemonicToAccount(MN, { addressIndex: 982 });
const run = Date.now().toString(36);
const MiB = 1024 * 1024;
const BIG = 512 * MiB;
const LATENCY_MS = 50;

let requests = 0;
const efs: Efs = createEfs({
  rpcs: [fixture.rpcUrl],
  deployment,
  gateways: {
    allowSchemes: ["http"],
    allowInsecureHttp: true,
    allowPrivateHosts: true,
    maxBytes: 2n ** 40n,
  },
  onRequest: () => {
    requests++;
  },
});
const rpcResult = async (method: string, params: unknown[] = []) =>
  (
    (await (
      await fetch(fixture.rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      })
    ).json()) as { result: unknown }
  ).result;

type W = Awaited<ReturnType<typeof createWriter>>;
let w: W;
let dir: string;
let honour: Carrier;
let slow: Carrier;

/** The gas `w` spent in the blocks `fn` mined (every receipt of its transactions), and how many transactions. */
async function gasOf(fn: () => Promise<void>): Promise<{ gas: number; txs: number }> {
  const before = BigInt(String(await rpcResult("eth_blockNumber")));
  await fn();
  const after = BigInt(String(await rpcResult("eth_blockNumber")));
  let gas = 0;
  let txs = 0;
  for (let b = before + 1n; b <= after; b++) {
    const block = (await rpcResult("eth_getBlockByNumber", [`0x${b.toString(16)}`, true])) as {
      transactions: { hash: Hex; from: string }[];
    };
    for (const tx of block.transactions)
      if (tx.from.toLowerCase() === alice.address.toLowerCase()) {
        const r = (await rpcResult("eth_getTransactionReceipt", [tx.hash])) as { gasUsed: Hex };
        gas += Number(BigInt(r.gasUsed));
        txs++;
      }
  }
  return { gas, txs };
}
const home = () => ({ kind: "home" as const, address: alice.address.toLowerCase() as Address });
async function save(parts: Parameters<W["runSequence"]>[0]) {
  expect((await w.runSequence(parts)).state).toBe("COMPLETE");
}
async function externalFile(
  name: string,
  size: number,
  sha: Hex,
  locator: string,
): Promise<OpenedFile> {
  const made = await planCreateFile(efs, w, {
    folder: home(),
    name: `${name}-${run}`,
    content: { kind: "external", length: BigInt(size), sha256: sha, locator, verify: false },
    lens: [w.principal],
  });
  if (made.status !== "PLANNED") throw new Error(made.status);
  await save(made.parts);
  const o = await openFile(efs, made.review.file, { lens: [w.principal] });
  if (o.status !== "PRESENT") throw new Error(o.status);
  return o.file;
}
/** Publish a manifest (on chain, or as an external file at `external`) and bind it: the gas of each. */
async function publishAndBind(
  V: OpenedFile,
  name: string,
  manifest: Uint8Array,
  external?: string,
): Promise<{ manifestGas: number; manifestTxs: number; bindGas: number; M: RecordId }> {
  let M = "" as RecordId;
  const g1 = await gasOf(async () => {
    const made = await planCreateFile(efs, w, {
      folder: home(),
      name: `${name}-${run}.range-manifest`,
      content: external
        ? {
            kind: "external",
            length: BigInt(manifest.length),
            sha256: `0x${createHash("sha256").update(manifest).digest("hex")}` as Hex,
            locator: external,
            verify: false,
          }
        : manifest,
      lens: [w.principal],
    });
    if (made.status !== "PLANNED") throw new Error(`${name}: ${made.status}`);
    await save(made.parts);
    M = made.review.revision;
  });
  const g2 = await gasOf(async () => {
    const p = await planBindRangeManifest(efs, w, { revision: V.revision, manifest: M });
    if (p.status !== "PLANNED") throw new Error(p.status);
    await save(p.parts);
  });
  return { manifestGas: g1.gas, manifestTxs: g1.txs, bindGas: g2.gas, M };
}

/** Peak of heapUsed + arrayBuffers above the level before `fn`, sampled every 2 ms (an approximation). */
async function peakOf<T>(
  fn: () => Promise<T>,
): Promise<{ value: T; peakBytes: number; ms: number }> {
  const level = () => {
    const m = process.memoryUsage();
    return m.heapUsed + m.arrayBuffers;
  };
  const base = level();
  let peak = base;
  const t = setInterval(() => {
    peak = Math.max(peak, level());
  }, 2);
  const t0 = performance.now();
  try {
    const value = await fn();
    peak = Math.max(peak, level());
    return { value, peakBytes: peak - base, ms: performance.now() - t0 };
  } finally {
    clearInterval(t);
  }
}

/** Write `size` deterministic bytes to `path`, hashing them: whole sha256 and chunk hashes at each chunk size. */
function bigFile(path: string, size: number, chunkSizes: number[]) {
  const cipher = createCipheriv("aes-256-ctr", Buffer.alloc(32, 7), Buffer.alloc(16, 9));
  const whole = createHash("sha256");
  const per = chunkSizes.map((c) => ({
    c,
    hashes: [] as Uint8Array[],
    h: createHash("sha256"),
    fill: 0,
  }));
  const fd = openSync(path, "w");
  const BLOCK = 8 * MiB;
  const zeros = Buffer.alloc(BLOCK);
  for (let at = 0; at < size; at += BLOCK) {
    const n = Math.min(BLOCK, size - at);
    const block = cipher.update(zeros.subarray(0, n));
    writeSync(fd, block);
    whole.update(block);
    for (const p of per)
      for (let off = 0; off < n; ) {
        const k = Math.min(p.c - p.fill, n - off);
        p.h.update(block.subarray(off, off + k));
        p.fill += k;
        off += k;
        if (p.fill === p.c) {
          p.hashes.push(new Uint8Array(p.h.digest()));
          p.h = createHash("sha256");
          p.fill = 0;
        }
      }
  }
  closeSync(fd);
  for (const p of per) if (p.fill > 0) p.hashes.push(new Uint8Array(p.h.digest()));
  return {
    sha256: `0x${whole.digest("hex")}` as Hex,
    hashes: new Map(per.map((p) => [p.c, p.hashes])),
  };
}
function fileHashes(bytes: Uint8Array, c: number) {
  const out: Uint8Array[] = [];
  for (let i = 0; i < bytes.length; i += c)
    out.push(
      new Uint8Array(
        createHash("sha256")
          .update(bytes.subarray(i, Math.min(bytes.length, i + c)))
          .digest(),
      ),
    );
  return out;
}

type Case = {
  file: string;
  shape: ManifestShape;
  chunkSize: number;
  size: number;
  V: OpenedFile;
  manifestBytes: number;
  proofSlotBytes: number;
  publication: { manifestGas: number; manifestTxs: number; bindGas: number };
  path: string;
  proofs?: string;
  m?: LoadedRangeManifest;
};
const cases: Case[] = [];
const report: {
  generate512MiBms?: number;
  generateMp4ms?: number;
  mp4Bytes?: number;
  mp4Fragments?: number;
  firstFrameRange?: [number, number] | null;
  mp4Middle?: { start: number; size: number } | undefined;
  mp4?: string;
  rows?: Record<string, unknown>[];
  wholeCheck512MiB?: Record<string, unknown>[];
} = {};

describe.skipIf(!BENCH)(
  "range-manifest bench (set EFS_RANGE_BENCH=1 to run; generates ~0.5 GiB in a temp dir)",
  () => {
    beforeAll(async () => {
      await rpcResult("anvil_setBalance", [alice.address, "0x3635c9adc5dea00000"]); // 1000 ETH
      w = await createWriter(efs, {
        authorizer: { kind: "local", profile: "direct", account: alice },
        journal: memoryJournal(),
      });
      dir = mkdtempSync(join(tmpdir(), "efs-range-bench-"));
      honour = await serveCarrier({ honourRange: true });
      slow = await serveCarrier({ honourRange: true, latencyMs: LATENCY_MS });
      const serve = (path: string, served: Uint8Array | { path: string; size: number }) => {
        honour.files.set(path, served);
        slow.files.set(path, served);
      };

      // The 512 MiB file, at 256 KiB and 1 MiB chunks.
      const t0 = performance.now();
      const big = bigFile(join(dir, "big.bin"), BIG, [256 * 1024, MiB]);
      report.generate512MiBms = Math.round(performance.now() - t0);
      serve("/big.bin", { path: join(dir, "big.bin"), size: BIG });
      for (const chunkSize of [256 * 1024, MiB])
        for (const shape of ["flat", "tree"] as const) {
          const V = await externalFile(
            `big-${shape}-${chunkSize}`,
            BIG,
            big.sha256,
            `${honour.url}/big.bin`,
          );
          const hashes = big.hashes.get(chunkSize) as Uint8Array[];
          const fields = {
            revision: V.revision,
            descriptor: V.locations[0]?.descriptor as RecordId,
            length: BigInt(BIG),
            sha256: big.sha256,
            chunkSize,
          };
          const manifest =
            shape === "flat"
              ? encodeManifest({ ...fields, shape, chunkHashes: hashes })
              : encodeManifest({ ...fields, shape, root: treeRoot(hashes) });
          let proofs: string | undefined;
          if (shape === "tree") {
            const pf = proofFile(hashes);
            proofs = `/big-${chunkSize}.proofs`;
            writeFileSync(join(dir, proofs.slice(1)), pf);
            serve(proofs, { path: join(dir, proofs.slice(1)), size: pf.length });
          }
          const pub = await publishAndBind(V, `big-${shape}-${chunkSize}`, manifest);
          cases.push({
            file: "512 MiB",
            shape,
            chunkSize,
            size: BIG,
            V,
            manifestBytes: manifest.length,
            proofSlotBytes: shape === "tree" ? proofSlotBytes(hashes.length) : 0,
            publication: pub,
            path: "/big.bin",
            ...(proofs ? { proofs } : {}),
          });
        }
      // (A) at 256 KiB with the manifest itself external (an ordinary external file on the carrier).
      {
        const V = await externalFile("big-flat-ext", BIG, big.sha256, `${honour.url}/big.bin`);
        const manifest = encodeManifest({
          revision: V.revision,
          descriptor: V.locations[0]?.descriptor as RecordId,
          length: BigInt(BIG),
          sha256: big.sha256,
          chunkSize: 256 * 1024,
          shape: "flat",
          chunkHashes: big.hashes.get(256 * 1024) as Uint8Array[],
        });
        serve("/big-flat.manifest", manifest);
        const pub = await publishAndBind(
          V,
          "big-flat-ext",
          manifest,
          `${honour.url}/big-flat.manifest`,
        );
        cases.push({
          file: "512 MiB (manifest external)",
          shape: "flat",
          chunkSize: 256 * 1024,
          size: BIG,
          V,
          manifestBytes: manifest.length,
          proofSlotBytes: 0,
          publication: pub,
          path: "/big.bin",
        });
      }

      // The talk-sized fragmented MP4.
      if (hasFfmpeg()) {
        const t1 = performance.now();
        fragmentedMp4(join(dir, "talk.mp4"), 240, { size: "1280x720", gop: 60 });
        report.generateMp4ms = Math.round(performance.now() - t1);
        const mp4 = new Uint8Array(readFileSync(join(dir, "talk.mp4")));
        report.mp4Bytes = mp4.length;
        const boxes = mp4Boxes(mp4);
        report.mp4Fragments = boxes.filter((b) => b.type === "moof").length;
        serve("/talk.mp4", { path: join(dir, "talk.mp4"), size: mp4.length });
        const sha = `0x${createHash("sha256").update(mp4).digest("hex")}` as Hex;
        const hashes = fileHashes(mp4, 256 * 1024);
        for (const shape of ["flat", "tree"] as const) {
          const V = await externalFile(`talk-${shape}`, mp4.length, sha, `${honour.url}/talk.mp4`);
          const fields = {
            revision: V.revision,
            descriptor: V.locations[0]?.descriptor as RecordId,
            length: BigInt(mp4.length),
            sha256: sha,
            chunkSize: 256 * 1024,
          };
          const manifest =
            shape === "flat"
              ? encodeManifest({ ...fields, shape, chunkHashes: hashes })
              : encodeManifest({ ...fields, shape, root: treeRoot(hashes) });
          let proofs: string | undefined;
          if (shape === "tree") {
            proofs = "/talk.proofs";
            serve(proofs, proofFile(hashes));
          }
          const pub = await publishAndBind(V, `talk-${shape}`, manifest);
          cases.push({
            file: "fMP4 4 min 720p",
            shape,
            chunkSize: 256 * 1024,
            size: mp4.length,
            V,
            manifestBytes: manifest.length,
            proofSlotBytes: shape === "tree" ? proofSlotBytes(hashes.length) : 0,
            publication: pub,
            path: "/talk.mp4",
            ...(proofs ? { proofs } : {}),
          });
        }
        const moof = boxes.find((b) => b.type === "moof");
        const mdat = boxes.find((b) => b.type === "mdat");
        report.firstFrameRange = moof && mdat ? [0, mdat.start + mdat.size] : null;
        report.mp4Middle = boxes.filter((b) => b.type === "moof")[
          Math.floor((report.mp4Fragments as number) / 2)
        ];
      } else {
        report.mp4 = "skipped: ffmpeg not at /opt/homebrew/bin/ffmpeg";
        console.log("range-manifest bench: ffmpeg is absent, the fMP4 rows are skipped");
      }
    }, 1_800_000);

    afterAll(async () => {
      await honour?.close();
      await slow?.close();
      if (dir) rmSync(dir, { recursive: true, force: true });
      const out = { target: deployment.chain?.pair, latencyMs: LATENCY_MS, ...report };
      const text = JSON.stringify(out, (_, v) => (typeof v === "bigint" ? String(v) : v), 2);
      console.log(text);
      if (env.EFS_RANGE_BENCH_OUT) writeFileSync(env.EFS_RANGE_BENCH_OUT, text);
    });

    it("measures each shape: load, first frame, seek, small seeks, memory, publication", async () => {
      const rows: Record<string, unknown>[] = [];
      for (const k of cases) {
        const label = `${k.file} ${k.shape === "flat" ? "(A)" : "(B)"} ${k.chunkSize / 1024} KiB`;
        // Load: authenticate the statement, read M whole.
        requests = 0;
        const load = await peakOf(() => loadRangeManifest(efs, k.V));
        if (load.value.status !== "LOADED") throw new Error(`${label}: ${load.value.status}`);
        const m = load.value.manifest;
        k.m = m;
        const loadRpc = requests;
        const opts = (c: Carrier) => ({
          carriers: [`${c.url}${k.path}`],
          ...(k.proofs ? { proofCarriers: [`${c.url}${k.proofs}`] } : {}),
        });
        // First verified frame (fMP4: init + first fragment) or the first 64 KiB.
        const ff = (report.firstFrameRange as [number, number] | null) ?? null;
        const first =
          k.file.startsWith("fMP4") && ff
            ? { offset: 0n, length: BigInt(ff[1]) }
            : { offset: 0n, length: 65_536n };
        const r1 = await createRangeReader(efs, k.V, opts(honour)).readRange(m, first);
        expect(r1.status).toBe("MATCHES_MANIFEST");
        // Seek to the middle on the latency carrier (median of 3, fresh readers, manifest already loaded).
        const mid = k.file.startsWith("fMP4")
          ? {
              offset: BigInt((report.mp4Middle as { start: number }).start),
              length: BigInt((report.mp4Middle as { size: number }).size),
            }
          : { offset: BigInt(Math.floor(k.size / 2) + 12_345), length: 65_536n };
        const seeks: number[] = [];
        let seekReq = 0;
        let seekBytes = 0;
        let seekProof = 0;
        for (let i = 0; i < 3; i++) {
          const t = performance.now();
          const r = await createRangeReader(efs, k.V, opts(slow)).readRange(m, mid);
          seeks.push(performance.now() - t);
          expect(r.status).toBe("MATCHES_MANIFEST");
          seekReq = r.evidence.requests;
          seekBytes = r.evidence.bytesRead;
          seekProof = r.evidence.proofBytes;
        }
        seeks.sort((a, b) => a - b);
        // Twenty small seeks (4 KiB at seeded positions), one reader.
        const reader = createRangeReader(efs, k.V, opts(honour));
        let x = 12345;
        let small = { requests: 0, bytes: 0, proof: 0 };
        const midMem = await peakOf(async () => {
          for (let i = 0; i < 20; i++) {
            x = (x * 1103515245 + 12345) % 2 ** 31;
            const r = await reader.readRange(m, {
              offset: BigInt(x % (k.size - 4096)),
              length: 4096n,
            });
            expect(r.status).toBe("MATCHES_MANIFEST");
            small = {
              requests: small.requests + r.evidence.requests,
              bytes: small.bytes + r.evidence.bytesRead,
              proof: small.proof + r.evidence.proofBytes,
            };
          }
        });
        rows.push({
          case: label,
          chunks: m.manifest.chunkCount,
          manifestBytes: k.manifestBytes,
          proofSlotBytes: k.proofSlotBytes,
          loadRpcRequests: loadRpc,
          loadMs: Math.round(load.ms),
          loadPeakBytes: load.peakBytes,
          firstRange: { offset: String(first.offset), length: String(first.length) },
          firstRequests: r1.evidence.requests,
          firstCarrierBytes: r1.evidence.bytesRead,
          firstProofBytes: r1.evidence.proofBytes,
          seekMedianMs: Math.round(seeks[1] as number),
          seekRequests: seekReq,
          seekBytes,
          seekProofBytes: seekProof,
          smallSeeks20: small,
          smallSeeksPeakBytes: midMem.peakBytes,
          publication: k.publication,
        });
      }
      report.rows = rows;
    }, 1_800_000);

    it("whole check of 512 MiB: streamed, both commitments, bounded memory", async () => {
      const out: Record<string, unknown>[] = [];
      for (const k of cases.filter((c) => c.file === "512 MiB" && c.chunkSize === 256 * 1024)) {
        const reader = createRangeReader(efs, k.V, {
          carriers: [`${honour.url}${k.path}`],
          maxWholeBytes: 2n ** 40n,
        });
        const r = await peakOf(() => reader.checkWhole(k.m as LoadedRangeManifest));
        expect(r.value).toMatchObject({
          claim: "WHOLE_FILE_MATCHES_SHA256",
          manifest: { agreement: "AGREES" },
        });
        out.push({
          shape: k.shape,
          ms: Math.round(r.ms),
          peakBytes: r.peakBytes,
          bytesRead: r.value.evidence.bytesRead,
        });
      }
      report.wholeCheck512MiB = out;
      expect(statSync(join(dir, "big.bin")).size).toBe(BIG);
    }, 600_000);
  },
);
