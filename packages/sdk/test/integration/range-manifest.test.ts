// SPDX-License-Identifier: MIT
// The range-manifest EXPERIMENT end to end (sdk-v2 issue 73; docs/design/range-manifest-experiment.md), on the fixture
// chain with two local stub carriers on 127.0.0.1 (one honours Range, one ignores it) and nothing else on any
// network. A seeded 21-chunk file (the Stage A fixture's shape: twenty 256 KiB chunks and a 47,070-byte final chunk) is
// published as files-external/1 revisions; manifests are ordinary files; the binding is a PROPERTY on the revision by
// its publisher. Checked here:
//   - two independent readers (the SDK's, and READER 2 in range-helpers.ts, written from the note with node:crypto and
//     fetch only) agree on first, middle, unaligned and final ranges from both carriers, for both shapes, and on the
//     init and first-fragment ranges of a fragmented MP4 when ffmpeg is installed;
//   - the bound: a carrier that ignores Range is read only near the body's start, and cut off;
//   - verify before yield: a corrupt chunk is never handed on, and the read fails over to another carrier;
//   - the refusals by name: no manifest, missing proofs, stale, reordered hashes and proof nodes, corrupt chunk and
//     proof, a binding by someone other than the publisher (and the curator path, chosen explicitly);
//   - the dishonest pair: ranges pass against the manifest, only checkWhole catches it, then the manifest is refused;
//   - pinning: a loaded manifest stays M after a rebinding; partial cache entries are keyed by M and never become a
//     whole-file claim.
// Accounts 980 and 981 of anvil's public development mnemonic (used by no other test file).
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256 } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { createWriter, memoryJournal } from "../../src/actions/index.ts";
import { createEfs } from "../../src/client.ts";
import type { Address, PrincipalId, RecordId } from "../../src/core/hex.ts";
import { planAdoptRevision } from "../../src/files/adopt.ts";
import { type OpenedFile, openFile } from "../../src/files/bytes.ts";
import { planCreateFile } from "../../src/files/entries.ts";
import {
  buildManifest,
  createRangeReader,
  encodeManifest,
  type LoadedRangeManifest,
  loadRangeManifest,
  planBindRangeManifest,
  proofDepth,
  proofOf,
  treeLevels,
} from "../../src/files/experimental/range-manifest.ts";
import { planAddLocation } from "../../src/files/location.ts";
import {
  type Carrier,
  fragmentedMp4,
  hasFfmpeg,
  independentRead,
  mp4Boxes,
  seeded,
  serveCarrier,
} from "./range-helpers.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8"));
const MN = "test test test test test test test test test test test junk"; // anvil's public dev mnemonic
const alice = mnemonicToAccount(MN, { addressIndex: 980 });
const bob = mnemonicToAccount(MN, { addressIndex: 981 });
const C = 262_144;
const L = 20 * C + 47_070;
const BYTES = seeded(L, 0x2026_1217);
const run = Date.now().toString(36);

const efs = createEfs({
  rpcs: [fixture.rpcUrl],
  deployment,
  gateways: { allowSchemes: ["http"], allowInsecureHttp: true, allowPrivateHosts: true },
});
const rpc = async (method: string, params: unknown[]) =>
  fetch(fixture.rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });

type W = Awaited<ReturnType<typeof createWriter>>;
let wa: W;
let wb: W;
let A: PrincipalId;
let honour: Carrier;
let ignore: Carrier;

/** Create an external file of `bytes` at `locator` in `w`'s home and open its revision. */
async function externalFile(
  w: W,
  name: string,
  bytes: Uint8Array,
  locator: string,
): Promise<OpenedFile> {
  const made = await planCreateFile(efs, w, {
    folder: { kind: "home", address: w.account.toLowerCase() as Address },
    name: `${name}-${run}.bin`,
    content: {
      kind: "external",
      length: BigInt(bytes.length),
      sha256: sha256(bytes),
      locator,
      verify: false,
    },
    lens: [w.principal],
  });
  if (made.status !== "PLANNED") throw new Error(`${name}: ${made.status}`);
  expect((await w.runSequence(made.parts)).state).toBe("COMPLETE");
  const opened = await openFile(efs, made.review.file, { lens: [w.principal] });
  if (opened.status !== "PRESENT") throw new Error(`${name}: open ${opened.status}`);
  return opened.file;
}
/** Publish manifest bytes as an ordinary on-chain file; its revision record. */
async function manifestFile(w: W, name: string, bytes: Uint8Array): Promise<RecordId> {
  const made = await planCreateFile(efs, w, {
    folder: { kind: "home", address: w.account.toLowerCase() as Address },
    name: `${name}-${run}.range-manifest`,
    content: bytes,
    lens: [w.principal],
  });
  if (made.status !== "PLANNED") throw new Error(`${name}: ${made.status}`);
  expect((await w.runSequence(made.parts)).state).toBe("COMPLETE");
  return made.review.revision;
}
async function bind(w: W, revision: RecordId, manifest: RecordId): Promise<void> {
  const p = await planBindRangeManifest(efs, w, { revision, manifest });
  if (p.status !== "PLANNED") throw new Error(`bind: ${p.status}`);
  expect((await w.runSequence(p.parts)).state).toBe("COMPLETE");
}
const descriptorOf = (f: OpenedFile) => f.locations[0]?.descriptor as RecordId;
async function loaded(
  f: OpenedFile,
  o: Parameters<typeof loadRangeManifest>[2] = {},
): Promise<LoadedRangeManifest> {
  const r = await loadRangeManifest(efs, f, o);
  if (r.status !== "LOADED")
    throw new Error(
      `load: ${JSON.stringify(r, (_, v) => (typeof v === "bigint" ? String(v) : v))}`,
    );
  return r.manifest;
}

// The files: each a revision of the same bytes (so the same sha256, carriers and descriptor).
let flatV: OpenedFile; // (A), bound by Alice
let treeV: OpenedFile; // (B), bound by Alice
let flatM: Uint8Array;
let treeM: Uint8Array;
let proofs: Uint8Array;
let flatMRev: RecordId;

const path = "/v.bin";
const RANGES: [string, number, number][] = [
  ["first", 0, 1_000],
  ["middle", 10 * C + 5, 4_096],
  ["unaligned, crossing a chunk boundary", 3 * C - 100, 200],
  ["a whole chunk", 7 * C, C],
  ["final", L - 500, 500],
  ["the short final chunk whole", 20 * C, 47_070],
];

beforeAll(async () => {
  for (const a of [alice, bob]) await rpc("anvil_setBalance", [a.address, "0x56bc75e2d63100000"]);
  wa = await createWriter(efs, {
    authorizer: { kind: "local", profile: "direct", account: alice },
    journal: memoryJournal(),
  });
  wb = await createWriter(efs, {
    authorizer: { kind: "local", profile: "direct", account: bob },
    journal: memoryJournal(),
  });
  A = wa.principal;
  honour = await serveCarrier({ honourRange: true });
  ignore = await serveCarrier({ honourRange: false });
  for (const c of [honour, ignore]) c.files.set(path, BYTES);

  flatV = await externalFile(wa, "flat", BYTES, `${honour.url}${path}`);
  treeV = await externalFile(wa, "tree", BYTES, `${honour.url}${path}`);
  flatM = buildManifest(BYTES, {
    revision: flatV.revision,
    descriptor: descriptorOf(flatV),
    shape: "flat",
  }).manifest;
  const t = buildManifest(BYTES, {
    revision: treeV.revision,
    descriptor: descriptorOf(treeV),
    shape: "tree",
  });
  treeM = t.manifest;
  proofs = t.proofs as Uint8Array;
  for (const c of [honour, ignore]) c.files.set("/v.proofs", proofs);
  flatMRev = await manifestFile(wa, "flat", flatM);
  await bind(wa, flatV.revision, flatMRev);
  await bind(wa, treeV.revision, await manifestFile(wa, "tree", treeM));
}, 180_000);
afterAll(async () => {
  await honour?.close();
  await ignore?.close();
});

describe("two independent readers agree", () => {
  for (const shape of ["flat", "tree"] as const)
    for (const [label, offset, length] of RANGES)
      it(`${shape}: ${label} [${offset}, +${length}), from both carriers`, async () => {
        const V = shape === "flat" ? flatV : treeV;
        const m = await loaded(V);
        expect(m).toMatchObject({ authority: "publisher", author: A, revision: V.revision });
        const want = BYTES.slice(offset, offset + length);
        for (const c of [honour, ignore]) {
          // The ignoring carrier only within an explicit budget: the whole body up to the range's end.
          const margin = c === ignore ? L : undefined;
          const reader = createRangeReader(efs, V, {
            carriers: [`${c.url}${path}`],
            proofCarriers: [`${c.url}/v.proofs`],
            ...(margin ? { ignoredRangeMargin: margin } : {}),
          });
          const one = await reader.readRange(m, { offset: BigInt(offset), length: BigInt(length) });
          expect(one.status).toBe("MATCHES_MANIFEST");
          if (one.status !== "MATCHES_MANIFEST") return;
          expect(one).toMatchObject({
            claim: "RANGE_MATCHES_MANIFEST",
            manifestRevision: m.manifestRevision,
            author: A,
            authority: "publisher",
          });
          const two = await independentRead(
            shape === "flat" ? flatM : treeM,
            `${c.url}${path}`,
            offset,
            length,
            {
              proofs: `${c.url}/v.proofs`,
              ...(margin ? { margin } : {}),
            },
          );
          expect(Buffer.from(one.bytes).equals(Buffer.from(want))).toBe(true);
          expect(Buffer.from(two).equals(Buffer.from(want))).toBe(true);
        }
      });

  it("the manifest READER 2 parsed is the one the chain holds (its sha256 is M's)", async () => {
    const m = await loaded(flatV);
    const opened = await openFile(efs, { kind: "revision", recordId: m.manifestRevision });
    expect(opened.status === "PRESENT" && opened.file.sha256).toBe(sha256(flatM));
  });
});

describe("the bound when a carrier ignores Range", () => {
  it("a middle range is cut off before any body byte is taken, and fails over to the next carrier", async () => {
    const m = await loaded(flatV);
    const alone = createRangeReader(efs, flatV, { carriers: [`${ignore.url}${path}`] });
    const before = ignore.log.length;
    const r = await alone.readRange(m, { offset: BigInt(10 * C), length: 100n });
    expect(r).toMatchObject({ status: "REFUSED", refusal: "RANGE_IGNORED", next: "WHOLE_READ" });
    expect(r.evidence.bytesRead).toBe(0);
    await new Promise((res) => setTimeout(res, 50));
    const served = ignore.log.slice(before);
    expect(served).toHaveLength(1);
    expect(served[0]?.aborted).toBe(true);
    expect(served[0]?.written).toBeLessThan(L);
    // Reader 2 refuses the same way.
    await expect(
      independentRead(flatM, `${ignore.url}${path}`, 10 * C, 100, { margin: C }),
    ).rejects.toThrow("RANGE_IGNORED");
    const both = createRangeReader(efs, flatV, {
      carriers: [`${ignore.url}${path}`, `${honour.url}${path}`],
    });
    const ok = await both.readRange(m, { offset: BigInt(10 * C), length: 100n });
    expect(ok.status).toBe("MATCHES_MANIFEST");
    expect(ok.evidence.attempts.map((a) => a.outcome)).toEqual(["RANGE_IGNORED", "CHECKED"]);
  });
  it("the first range is read from the whole body only to the end of its covering chunks", async () => {
    const m = await loaded(flatV);
    const before = ignore.log.length;
    const reader = createRangeReader(efs, flatV, { carriers: [`${ignore.url}${path}`] });
    const r = await reader.readRange(m, { offset: 0n, length: 1_000n });
    expect(r.status).toBe("MATCHES_MANIFEST");
    expect(r.evidence.bytesRead).toBeGreaterThanOrEqual(C);
    expect(r.evidence.bytesRead).toBeLessThan(C + 128 * 1024); // the covering chunk, plus at most one network read
    await new Promise((res) => setTimeout(res, 50));
    expect(ignore.log[before]?.aborted).toBe(true);
    expect(ignore.log[before]?.written).toBeLessThan(L);
  });
});

describe("verify before yield", () => {
  it("a corrupt chunk is never handed on; the next carrier serves the rest", async () => {
    const m = await loaded(flatV);
    const bad = BYTES.slice();
    bad[2 * C + 77] = (bad[2 * C + 77] ?? 0) ^ 0xff;
    honour.files.set("/corrupt.bin", bad);
    const got: { offset: bigint; bytes: Uint8Array }[] = [];
    const sink = (offset: bigint, bytes: Uint8Array) => {
      got.push({ offset, bytes: bytes.slice() });
    };
    const alone = createRangeReader(efs, flatV, { carriers: [`${honour.url}/corrupt.bin`] });
    const r = await alone.streamRange(m, { offset: 100n, length: BigInt(4 * C) }, sink);
    expect(r).toMatchObject({ status: "REFUSED", refusal: "CHUNK_MISMATCH", next: "WHOLE_READ" });
    expect(got.map((g) => g.offset)).toEqual([100n, BigInt(C)]); // chunks 0 and 1, then nothing
    for (const g of got)
      expect(
        Buffer.from(g.bytes).equals(
          Buffer.from(BYTES.subarray(Number(g.offset), Number(g.offset) + g.bytes.length)),
        ),
      ).toBe(true);
    const all: Uint8Array[] = [];
    const both = createRangeReader(efs, flatV, {
      carriers: [`${honour.url}/corrupt.bin`, `${honour.url}${path}`],
    });
    const ok = await both.streamRange(m, { offset: 100n, length: BigInt(4 * C) }, (_, b) => {
      all.push(b.slice());
    });
    expect(ok.status).toBe("MATCHES_MANIFEST");
    expect(Buffer.concat(all).equals(Buffer.from(BYTES.subarray(100, 100 + 4 * C)))).toBe(true);
    expect(ok.evidence.attempts.map((a) => [a.outcome, a.from])).toEqual([
      ["CHUNK_MISMATCH", 0],
      ["CHECKED", 2],
    ]);
  });
});

describe("refusals, each by name", () => {
  it("no manifest: the publisher states none", async () => {
    const none = await externalFile(wa, "none", BYTES, `${honour.url}${path}`);
    expect(await loadRangeManifest(efs, none)).toMatchObject({
      status: "REFUSED",
      refusal: "NO_MANIFEST",
    });
  });
  it("missing proofs: no proof carrier, or none that answers", async () => {
    const m = await loaded(treeV);
    for (const proofCarriers of [[], [`${honour.url}/missing.proofs`]]) {
      const r = await createRangeReader(efs, treeV, {
        carriers: [`${honour.url}${path}`],
        proofCarriers,
      }).readRange(m, {
        offset: 0n,
        length: 10n,
      });
      expect(r).toMatchObject({ status: "REFUSED", refusal: "PROOF_UNAVAILABLE" });
    }
    await expect(independentRead(treeM, `${honour.url}${path}`, 0, 10)).rejects.toThrow(
      "PROOF_UNAVAILABLE",
    );
  });
  it("a stale manifest: it names another revision", async () => {
    const stale = await externalFile(wa, "stale", BYTES, `${honour.url}${path}`);
    await bind(wa, stale.revision, flatMRev); // flatM names flatV, not this revision
    expect(await loadRangeManifest(efs, stale)).toMatchObject({
      status: "REFUSED",
      refusal: "STALE",
    });
  });
  it("a stale manifest: it names another descriptor", async () => {
    const other = await externalFile(wa, "other-desc", BYTES, `${honour.url}/elsewhere.bin`);
    const wrong = buildManifest(BYTES, {
      revision: other.revision,
      descriptor: descriptorOf(flatV),
      shape: "flat",
    });
    await bind(wa, other.revision, await manifestFile(wa, "other-desc", wrong.manifest));
    expect(await loadRangeManifest(efs, other)).toMatchObject({
      status: "REFUSED",
      refusal: "STALE",
    });
  });
  it("reordered chunk hashes: CHUNK_OUT_OF_ORDER (and READER 2 refuses)", async () => {
    const V = await externalFile(wa, "reordered", BYTES, `${honour.url}${path}`);
    const { hashes } = buildManifest(BYTES, {
      revision: V.revision,
      descriptor: descriptorOf(V),
      shape: "flat",
    });
    const swapped = [...hashes];
    [swapped[1], swapped[2]] = [swapped[2] as Uint8Array, swapped[1] as Uint8Array];
    const bytes = encodeManifest({
      revision: V.revision,
      descriptor: descriptorOf(V),
      length: BigInt(L),
      sha256: sha256(BYTES),
      chunkSize: C,
      shape: "flat",
      chunkHashes: swapped,
    });
    await bind(wa, V.revision, await manifestFile(wa, "reordered", bytes));
    const m = await loaded(V);
    const r = await createRangeReader(efs, V, { carriers: [`${honour.url}${path}`] }).readRange(m, {
      offset: BigInt(C),
      length: 10n,
    });
    expect(r).toMatchObject({ status: "REFUSED", refusal: "CHUNK_OUT_OF_ORDER" });
    await expect(independentRead(bytes, `${honour.url}${path}`, C, 10)).rejects.toThrow(
      "CHUNK_MISMATCH",
    );
  });
  it("reordered proof nodes, a corrupt proof node, non-zero padding: PROOF_MISMATCH, PROOF_MISMATCH, PROOF_MALFORMED", async () => {
    const m = await loaded(treeV);
    const D = proofDepth(21);
    const S = 32 * (D + 1);
    const i = 6;
    const levels = treeLevels(
      buildManifest(BYTES, {
        revision: treeV.revision,
        descriptor: descriptorOf(treeV),
        shape: "tree",
      }).hashes,
    );
    const k = proofOf(levels, i).length;
    const reordered = proofs.slice();
    reordered.set(proofs.subarray(i * S + 64, i * S + 96), i * S + 32);
    reordered.set(proofs.subarray(i * S + 32, i * S + 64), i * S + 64);
    const corrupt = proofs.slice();
    corrupt[i * S + 32 + 5] = (corrupt[i * S + 32 + 5] ?? 0) ^ 1;
    const padded = proofs.slice();
    const last = 20; // promoted at some levels, so its slot has padding
    expect(proofOf(levels, last).length).toBeLessThan(D);
    padded[(last + 1) * S - 1] = 1;
    expect(k).toBeGreaterThan(1);
    for (const [name, file, index, code] of [
      ["/reordered.proofs", reordered, i, "PROOF_MISMATCH"],
      ["/corrupt.proofs", corrupt, i, "PROOF_MISMATCH"],
      ["/padded.proofs", padded, last, "PROOF_MALFORMED"],
    ] as const) {
      honour.files.set(name, file);
      const r = await createRangeReader(efs, treeV, {
        carriers: [`${honour.url}${path}`],
        proofCarriers: [`${honour.url}${name}`],
      }).readRange(m, { offset: BigInt(index * C), length: 10n });
      expect(r).toMatchObject({ status: "REFUSED", refusal: code });
      await expect(
        independentRead(treeM, `${honour.url}${path}`, index * C, 10, {
          proofs: `${honour.url}${name}`,
        }),
      ).rejects.toThrow(code);
    }
  });
  it("a proof carrier whose proof does not fold is skipped for the next one", async () => {
    const m = await loaded(treeV);
    const S = 32 * (proofDepth(21) + 1);
    const corrupt = proofs.slice();
    corrupt[6 * S + 40] = (corrupt[6 * S + 40] ?? 0) ^ 1;
    honour.files.set("/corrupt-first.proofs", corrupt);
    const r = await createRangeReader(efs, treeV, {
      carriers: [`${honour.url}${path}`],
      proofCarriers: [`${honour.url}/corrupt-first.proofs`, `${honour.url}/v.proofs`],
    }).readRange(m, { offset: BigInt(6 * C), length: 10n });
    expect(r.status).toBe("MATCHES_MANIFEST");
    expect(r.evidence.attempts.map((a) => [a.what, a.outcome])).toEqual([
      ["proofs", "PROOF_MISMATCH"],
      ["proofs", "CHECKED"],
      ["chunks", "CHECKED"],
    ]);
  });
  it("a binding by someone other than V's publisher is not the publisher's; a curator is chosen explicitly", async () => {
    const V = await externalFile(wa, "curated", BYTES, `${honour.url}${path}`);
    const bm = buildManifest(BYTES, {
      revision: V.revision,
      descriptor: descriptorOf(V),
      shape: "flat",
    }).manifest;
    const Mb = await manifestFile(wb, "curated", bm);
    await bind(wb, V.revision, Mb); // Bob states it, not Alice
    expect(V.revisionPublisher.toLowerCase()).toBe(A.toLowerCase());
    expect(await loadRangeManifest(efs, V)).toMatchObject({
      status: "REFUSED",
      refusal: "NO_MANIFEST",
    });
    expect(await loadRangeManifest(efs, V, { expect: Mb })).toMatchObject({
      status: "REFUSED",
      refusal: "NO_MANIFEST",
    });
    // The curator path: named, and every result says so.
    const m = await loaded(V, { authority: { kind: "curator", principal: wb.principal } });
    expect(m).toMatchObject({
      authority: "curator",
      author: wb.principal.toLowerCase(),
      manifestRevision: Mb.toLowerCase(),
    });
    const r = await createRangeReader(efs, V, { carriers: [`${honour.url}${path}`] }).readRange(m, {
      offset: 0n,
      length: 10n,
    });
    expect(r).toMatchObject({
      status: "MATCHES_MANIFEST",
      authority: "curator",
      author: wb.principal.toLowerCase(),
    });
    // Alice now binds her own: a manifest handed over as Bob's is not hers.
    await bind(wa, V.revision, await manifestFile(wa, "curated-own", bm));
    expect(await loadRangeManifest(efs, V, { expect: Mb })).toMatchObject({
      status: "REFUSED",
      refusal: "NOT_BOUND_BY_AUTHORITY",
    });
  });
});

describe("the publisher is V's first publisher, not whose HEAD shows it", () => {
  it("opened through Bob's adoption (author Bob), Bob's statement is still not the publisher's", async () => {
    const V = await externalFile(wa, "adopted", BYTES, `${honour.url}${path}`);
    const adopt = await planAdoptRevision(efs, wb, {
      file: { kind: "file", subject: V.file },
      revision: V.revision,
    });
    if (adopt.status !== "PLANNED") throw new Error(adopt.status);
    expect((await wb.runSequence(adopt.parts)).state).toBe("COMPLETE");
    const viaBob = await openFile(efs, { kind: "file", subject: V.file }, { lens: [wb.principal] });
    if (viaBob.status !== "PRESENT") throw new Error(viaBob.status);
    expect(viaBob.file.author?.toLowerCase()).toBe(wb.principal.toLowerCase());
    expect(viaBob.file.revisionPublisher.toLowerCase()).toBe(A.toLowerCase());
    const bm = buildManifest(BYTES, {
      revision: V.revision,
      descriptor: descriptorOf(V),
      shape: "flat",
    }).manifest;
    await bind(wb, V.revision, await manifestFile(wb, "adopted", bm));
    expect(await loadRangeManifest(efs, viaBob.file)).toMatchObject({
      status: "REFUSED",
      refusal: "NO_MANIFEST",
    });
  });
});

describe("the dishonest pair", () => {
  it("ranges pass against the manifest; only the whole check catches it; then the manifest is refused", async () => {
    // B' differs from B in chunk 5. The manifest describes B' but states B's sha256; a carrier serves B'.
    const other = BYTES.slice();
    other[5 * C + 9] = (other[5 * C + 9] ?? 0) ^ 0x55;
    honour.files.set("/other.bin", other);
    const V = await externalFile(wa, "dishonest", BYTES, `${honour.url}/other.bin`);
    const lie = encodeManifest({
      revision: V.revision,
      descriptor: descriptorOf(V),
      length: BigInt(L),
      sha256: sha256(BYTES),
      chunkSize: C,
      shape: "flat",
      chunkHashes: buildManifest(other, {
        revision: V.revision,
        descriptor: descriptorOf(V),
        shape: "flat",
      }).hashes,
    });
    await bind(wa, V.revision, await manifestFile(wa, "dishonest", lie));
    const m = await loaded(V);
    const reader = createRangeReader(efs, V, {
      carriers: [`${honour.url}/other.bin`, `${honour.url}${path}`],
    });
    // Every chunk, range by range: all match the manifest (including chunk 5, which is not the file's).
    for (let i = 0; i < 21; i++) {
      const r = await reader.readRange(m, { offset: BigInt(i * C), length: BigInt(C) });
      expect(r.status).toBe("MATCHES_MANIFEST");
    }
    expect(reader.cachedChunks()).toBe(21);
    expect(await efs._internal.cache.bytes.get(V.sha256)).toBeUndefined(); // never a whole-file entry
    const whole = await reader.checkWhole(m);
    // The first carrier's bytes match the manifest, not the sha256; the second's match the sha256, not the manifest.
    expect(whole).toMatchObject({
      claim: "WHOLE_FILE_MATCHES_SHA256",
      manifest: { agreement: "CONFLICT" },
    });
    expect(reader.conflicts().map((c) => c.kind)).toEqual(["OTHER_BYTES", "COMMITMENT_DIFFERS"]);
    const after = await reader.readRange(m, { offset: 0n, length: 10n });
    expect(after).toMatchObject({ status: "REFUSED", refusal: "MANIFEST_CONFLICT" });
    // From the lying carrier alone: no whole-file claim, the conflict kept, the manifest refused from then on.
    const alone = createRangeReader(efs, V, { carriers: [`${honour.url}/other.bin`] });
    expect((await alone.readRange(m, { offset: 0n, length: 10n })).status).toBe("MATCHES_MANIFEST");
    expect(await alone.checkWhole(m)).toMatchObject({
      claim: "WHOLE_FILE_MISMATCH",
      manifest: { agreement: "CONFLICT" },
    });
    expect(alone.conflicts().map((c) => c.kind)).toEqual(["OTHER_BYTES"]);
    expect(await alone.readRange(m, { offset: 0n, length: 10n })).toMatchObject({
      status: "REFUSED",
      refusal: "MANIFEST_CONFLICT",
    });
    // An honest manifest on honest bytes AGREES.
    const honest = createRangeReader(efs, flatV, { carriers: [`${honour.url}${path}`] });
    expect(await honest.checkWhole(await loaded(flatV))).toMatchObject({
      claim: "WHOLE_FILE_MATCHES_SHA256",
      manifest: { agreement: "AGREES" },
    });
  });
});

describe("pinning and the partial cache", () => {
  it("a loaded manifest stays M after the publisher rebinds; cache entries are M's alone", async () => {
    const m1 = await loaded(flatV);
    const reader = createRangeReader(efs, flatV, { carriers: [`${honour.url}${path}`] });
    const r1 = await reader.readRange(m1, { offset: 0n, length: 10n });
    expect(r1).toMatchObject({
      status: "MATCHES_MANIFEST",
      manifestRevision: flatMRev.toLowerCase(),
    });
    // Same bytes in another file: another revision record M2. Alice rebinds flatV to it.
    const M2 = await manifestFile(wa, "flat-again", flatM);
    await bind(wa, flatV.revision, M2);
    const again = await reader.readRange(m1, { offset: 0n, length: 10n });
    expect(again).toMatchObject({
      manifestRevision: flatMRev.toLowerCase(),
      chunks: { fromCache: 1 },
    });
    const m2 = await loaded(flatV);
    expect(m2.manifestRevision).toBe(M2.toLowerCase());
    const r2 = await reader.readRange(m2, { offset: 0n, length: 10n });
    expect(r2).toMatchObject({ manifestRevision: M2.toLowerCase(), chunks: { fromCache: 0 } });
  });
  it("default carriers: the revision's own location, then the digest list's other locations", async () => {
    const V = await externalFile(wa, "moved", BYTES, `${honour.url}/gone.bin`);
    await bind(
      wa,
      V.revision,
      await manifestFile(
        wa,
        "moved",
        buildManifest(BYTES, { revision: V.revision, descriptor: descriptorOf(V), shape: "flat" })
          .manifest,
      ),
    );
    const m = await loaded(V);
    const r = await createRangeReader(efs, V).readRange(m, { offset: BigInt(4 * C), length: 10n });
    expect(r.status).toBe("MATCHES_MANIFEST");
    expect(r.evidence.attempts.map((a) => a.outcome)).toEqual(["FAILED", "CHECKED"]);
  });
});

describe("one deadline for the digest list's other locations", () => {
  it("eight slow-drip siblings cannot hold a read past the pass deadline (6 × timeoutMs); it ends OUT_OF_TIME", async () => {
    const TIMEOUT = 300;
    const drip = await serveCarrier({ honourRange: true, dripMs: TIMEOUT - 50 });
    try {
      const bytes = seeded(2 * C + 10, 0x5eed);
      const sha = sha256(bytes);
      for (let i = 0; i < 8; i++) drip.files.set(`/d${i}.bin`, bytes);
      const V = await externalFile(wa, "drip", bytes, `${honour.url}/nowhere.bin`); // its own location: 404
      for (let i = 0; i < 8; i++) {
        const p = await planAddLocation(efs, wa, {
          content: {
            kind: "external",
            length: BigInt(bytes.length),
            sha256: sha,
            locator: `${drip.url}/d${i}.bin`,
            verify: false,
          },
        });
        if (p.status !== "PLANNED") throw new Error(p.status);
        expect((await wa.runSequence(p.parts)).state).toBe("COMPLETE");
      }
      await bind(
        wa,
        V.revision,
        await manifestFile(
          wa,
          "drip",
          buildManifest(bytes, { revision: V.revision, descriptor: descriptorOf(V), shape: "flat" })
            .manifest,
        ),
      );
      const quick = createEfs({
        rpcs: [fixture.rpcUrl],
        deployment,
        gateways: {
          allowSchemes: ["http"],
          allowInsecureHttp: true,
          allowPrivateHosts: true,
          timeoutMs: TIMEOUT,
        },
      });
      const r0 = await loadRangeManifest(quick, V);
      if (r0.status !== "LOADED") throw new Error(r0.status);
      const t = performance.now();
      const r = await createRangeReader(quick, V).readRange(r0.manifest, {
        offset: 0n,
        length: 10n,
      });
      const took = performance.now() - t;
      expect(r).toMatchObject({ status: "REFUSED", refusal: "OUT_OF_TIME" });
      expect("bytes" in r).toBe(false);
      expect(r.evidence.attempts.filter((a) => a.carrier === drip.url).length).toBeGreaterThan(0);
      expect(took).toBeLessThan(6 * TIMEOUT + 1_200); // the deadline, plus the own location and the digest-list read
      const whole = await createRangeReader(quick, V).checkWhole(r0.manifest);
      expect(whole.claim).toBe("UNAVAILABLE");
      // A carrier of the caller's own (no pass deadline) is bounded by its attempt's ceiling: one timeout per 256 KiB
      // asked for, plus one.
      const t2 = performance.now();
      const own = await createRangeReader(quick, V, { carriers: [`${drip.url}/d0.bin`] }).readRange(
        r0.manifest,
        {
          offset: 0n,
          length: 10n,
        },
      );
      expect(own).toMatchObject({ status: "REFUSED", refusal: "OUT_OF_TIME" });
      expect(performance.now() - t2).toBeLessThan(2 * TIMEOUT + 500);
    } finally {
      await drip.close();
    }
  }, 60_000);
});

describe("review fixes (PR 74)", () => {
  it("1. a sink cannot change the checked bytes: fresh and cached deliveries are owned copies", async () => {
    const m = await loaded(flatV);
    const reader = createRangeReader(efs, flatV, { carriers: [`${honour.url}${path}`] });
    const spoil = (_: bigint, s: Uint8Array) => {
      s[0] = 8;
      structuredClone(s.buffer, { transfer: [s.buffer] }); // detach it, too
    };
    await reader.streamRange(m, { offset: 0n, length: 100n }, spoil); // fresh
    await reader.streamRange(m, { offset: 0n, length: 100n }, spoil); // cached
    const r = await reader.readRange(m, { offset: 0n, length: 100n });
    expect(r).toMatchObject({ status: "MATCHES_MANIFEST", chunks: { fromCache: 1 } });
    expect("bytes" in r && r.bytes).toEqual(BYTES.subarray(0, 100));
    if (r.status === "MATCHES_MANIFEST") r.bytes[0] = 8; // the caller's copy too
    const again = await reader.readRange(m, { offset: 0n, length: 100n });
    expect("bytes" in again && again.bytes).toEqual(BYTES.subarray(0, 100));
  });

  it("2. a conflict found while a range read is in flight refuses that read (MANIFEST_CONFLICT)", async () => {
    const other = BYTES.slice();
    other[5 * C + 9] = (other[5 * C + 9] ?? 0) ^ 0x55;
    let release = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const held = await serveCarrier({ honourRange: true, hold: () => gate });
    try {
      held.files.set("/o.bin", other);
      const V = await externalFile(wa, "inflight", BYTES, `${honour.url}${path}`);
      const lie = encodeManifest({
        revision: V.revision,
        descriptor: descriptorOf(V),
        length: BigInt(L),
        sha256: sha256(BYTES),
        chunkSize: C,
        shape: "flat",
        chunkHashes: buildManifest(other, {
          revision: V.revision,
          descriptor: descriptorOf(V),
          shape: "flat",
        }).hashes,
      });
      await bind(wa, V.revision, await manifestFile(wa, "inflight", lie));
      const m = await loaded(V);
      const reader = createRangeReader(efs, V, {
        carriers: [`${held.url}/o.bin`, `${honour.url}${path}`],
      });
      const pending = reader.readRange(m, { offset: 0n, length: 10n });
      for (let i = 0; i < 200 && !held.log.some((e) => e.range); i++)
        await new Promise((r) => setTimeout(r, 10));
      expect(held.log.some((e) => e.range)).toBe(true);
      expect(await reader.checkWhole(m)).toMatchObject({
        claim: "WHOLE_FILE_MATCHES_SHA256",
        manifest: { agreement: "CONFLICT" },
      });
      release();
      expect(await pending).toMatchObject({ status: "REFUSED", refusal: "MANIFEST_CONFLICT" });
      expect(reader.cachedChunks()).toBe(0);
      expect(reader.conflicts().length).toBeGreaterThan(0); // kept
    } finally {
      release();
      await held.close();
    }
  });

  it("3. a whole check needs EOF after the length: one trailing byte is a MISMATCH however it is framed", async () => {
    const bytes = seeded(4_096, 0x4096);
    const longer = new Uint8Array(4_097);
    longer.set(bytes);
    longer[4_096] = 1;
    const one = await serveCarrier({ honourRange: true });
    const split = await serveCarrier({ honourRange: true, splitAt: 4_096 });
    const hang = await serveCarrier({ honourRange: true, hang: true });
    try {
      for (const c of [one, split]) c.files.set("/x.bin", longer);
      hang.files.set("/x.bin", bytes);
      const V = await externalFile(wa, "eof", bytes, `${one.url}/x.bin`);
      await bind(
        wa,
        V.revision,
        await manifestFile(
          wa,
          "eof",
          buildManifest(bytes, { revision: V.revision, descriptor: descriptorOf(V), shape: "flat" })
            .manifest,
        ),
      );
      const m = await loaded(V);
      for (const c of [one, split]) {
        const w = await createRangeReader(efs, V, { carriers: [`${c.url}/x.bin`] }).checkWhole(m);
        expect(w.claim, c === one ? "one body chunk" : "split before the extra byte").toBe(
          "WHOLE_FILE_MISMATCH",
        );
      }
      // A range read never waits for EOF: a carrier that never ends its body still answers it.
      const t = performance.now();
      const r = await createRangeReader(efs, V, { carriers: [`${hang.url}/x.bin`] }).readRange(m, {
        offset: 0n,
        length: 100n,
      });
      expect(r.status).toBe("MATCHES_MANIFEST");
      expect(performance.now() - t).toBeLessThan(2_000);
    } finally {
      for (const c of [one, split, hang]) await c.close();
    }
  });

  it("4. an async sink is awaited: each chunk's delivery starts after the last one finished", async () => {
    const m = await loaded(flatV);
    const reader = createRangeReader(efs, flatV, { carriers: [`${honour.url}${path}`] });
    const order: string[] = [];
    const r = await reader.streamRange(m, { offset: 0n, length: BigInt(3 * C) }, async (at) => {
      order.push(`start ${at}`);
      if (at === 0n) await new Promise((x) => setTimeout(x, 150));
      order.push(`finish ${at}`);
    });
    expect(r.status).toBe("MATCHES_MANIFEST");
    expect(order).toEqual([
      "start 0",
      "finish 0",
      `start ${C}`,
      `finish ${C}`,
      `start ${2 * C}`,
      `finish ${2 * C}`,
    ]);
  });

  it("A6 (not feasible with today's planners): a binding planned before V is admitted is refused SUBJECT_ABSENT", async () => {
    // Co-admitting V, M and the binding in one publication needs the binding planned before V exists. planProperty
    // reads the subject at its basis and refuses a statement about a record the chain does not have yet
    // (src/tags/statements.ts, "refused before the value"). Recorded here, not worked around.
    const bytes = seeded(3 * C + 11, 0xa6);
    const vPlan = await planCreateFile(efs, wa, {
      folder: { kind: "home", address: wa.account.toLowerCase() as Address },
      name: `a6-${run}.bin`,
      content: {
        kind: "external",
        length: BigInt(bytes.length),
        sha256: sha256(bytes),
        locator: `${honour.url}/a6.bin`,
        verify: false,
      },
      lens: [wa.principal],
    });
    if (vPlan.status !== "PLANNED") throw new Error(vPlan.status);
    const bPlan = await planBindRangeManifest(efs, wa, {
      revision: vPlan.review.revision,
      manifest: flatMRev,
    });
    expect(bPlan).toMatchObject({ status: "REFUSED", code: "SUBJECT_ABSENT" });
  });
});

describe.skipIf(!hasFfmpeg())(
  "a fragmented MP4 (ffmpeg at /opt/homebrew/bin/ffmpeg; skipped without it)",
  () => {
    let dir: string;
    let mp4: Uint8Array;
    let V: OpenedFile;
    let M: Uint8Array;
    let Vt: OpenedFile;
    let Mt: Uint8Array;
    let P: Uint8Array;
    beforeAll(async () => {
      dir = mkdtempSync(join(tmpdir(), "efs-range-mp4-"));
      fragmentedMp4(join(dir, "talk.mp4"), 20, { size: "640x360", gop: 30 });
      mp4 = new Uint8Array(readFileSync(join(dir, "talk.mp4")));
      honour.files.set("/talk.mp4", mp4);
      ignore.files.set("/talk.mp4", mp4);
      V = await externalFile(wa, "talk", mp4, `${honour.url}/talk.mp4`);
      M = buildManifest(mp4, {
        revision: V.revision,
        descriptor: descriptorOf(V),
        shape: "flat",
      }).manifest;
      await bind(wa, V.revision, await manifestFile(wa, "talk", M));
      Vt = await externalFile(wa, "talk-tree", mp4, `${honour.url}/talk.mp4`);
      const t = buildManifest(mp4, {
        revision: Vt.revision,
        descriptor: descriptorOf(Vt),
        shape: "tree",
      });
      Mt = t.manifest;
      P = t.proofs as Uint8Array;
      honour.files.set("/talk.proofs", P);
      ignore.files.set("/talk.proofs", P);
      await bind(wa, Vt.revision, await manifestFile(wa, "talk-tree", Mt));
    }, 180_000);
    afterAll(() => {
      if (dir) rmSync(dir, { recursive: true, force: true });
    });
    it("the init segment (ftyp + moov), the first moof, the first fragment and a middle fragment, both readers, both shapes, both carriers", async () => {
      const boxes = mp4Boxes(mp4);
      expect(boxes.map((b) => b.type).slice(0, 3)).toEqual(["ftyp", "moov", "moof"]);
      const moov = boxes[1] as { start: number; size: number };
      const moofs = boxes.filter((b) => b.type === "moof");
      const firstMoof = moofs[0] as { start: number; size: number };
      const mdat = boxes[3] as { start: number; size: number };
      const mid = moofs[Math.floor(moofs.length / 2)] as { start: number; size: number };
      const ranges: [string, number, number][] = [
        ["init (ftyp + moov)", 0, moov.start + moov.size],
        ["first moof (the fragment's index)", firstMoof.start, firstMoof.size],
        ["first fragment (moof + mdat)", firstMoof.start, mdat.start + mdat.size - firstMoof.start],
        ["a middle moof", mid.start, mid.size],
      ];
      for (const [file, man, proofsPath] of [
        [V, M, undefined],
        [Vt, Mt, "/talk.proofs"],
      ] as const) {
        const m = await loaded(file);
        for (const c of [honour, ignore])
          for (const [label, offset, length] of ranges) {
            const margin = c === ignore ? mp4.length : undefined;
            const r = await createRangeReader(efs, file, {
              carriers: [`${c.url}/talk.mp4`],
              ...(proofsPath ? { proofCarriers: [`${c.url}${proofsPath}`] } : {}),
              ...(margin ? { ignoredRangeMargin: margin } : {}),
            }).readRange(m, { offset: BigInt(offset), length: BigInt(length) });
            expect(r.status, label).toBe("MATCHES_MANIFEST");
            const two = await independentRead(man, `${c.url}/talk.mp4`, offset, length, {
              ...(proofsPath ? { proofs: `${c.url}${proofsPath}` } : {}),
              ...(margin ? { margin } : {}),
            });
            const want = Buffer.from(mp4.subarray(offset, offset + length));
            expect(
              r.status === "MATCHES_MANIFEST" && Buffer.from(r.bytes).equals(want),
              label,
            ).toBe(true);
            expect(Buffer.from(two).equals(want), label).toBe(true);
          }
      }
    });
  },
);
