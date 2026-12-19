// SPDX-License-Identifier: MIT
// The range-manifest EXPERIMENT (sdk-v2 issue 73; docs/design/range-manifest-experiment.md): its pure parts, checked
// against the design note with node:crypto, not against the module's own helpers. Geometry (chunk count, the short
// final chunk, covering chunks), the manifest encoding and its refusals, the tree (domain-separated leaves and nodes,
// odd-node promotion), the proof file's slots, and the chunk check's named refusals.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  checkChunk,
  checkProofSlot,
  chunkBounds,
  chunkCountOf,
  chunkHashes,
  coveringChunks,
  DEFAULT_CHUNK_SIZE,
  decodeManifest,
  encodeManifest,
  MAX_CHUNK_COUNT,
  proofDepth,
  proofFile,
  proofOf,
  RANGE_MANIFEST_PROFILE,
  treeLevels,
  treeRoot,
  verifyTreeChunk,
} from "../src/files/experimental/range-manifest.ts";

const C = DEFAULT_CHUNK_SIZE;
const sha = (...parts: Uint8Array[]) => {
  const h = createHash("sha256");
  for (const p of parts) h.update(p);
  return new Uint8Array(h.digest());
};
const hex = (b: Uint8Array) => `0x${Buffer.from(b).toString("hex")}` as `0x${string}`;
const seeded = (n: number, seed = 7) => {
  const out = new Uint8Array(n);
  let x = seed >>> 0 || 1;
  for (let i = 0; i < n; i++) {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    out[i] = x & 0xff;
  }
  return out;
};
/** The element at i, which the test knows is there. */
function at<T>(list: readonly T[], i: number): T {
  const x = list[i];
  if (x === undefined) throw new Error(`no element ${i}`);
  return x;
}
/** XOR one byte in place. */
const flip = (b: Uint8Array, i: number, mask = 1): void => {
  b[i] = (b[i] ?? 0) ^ mask;
};
/** Set one byte of a copy. */
const poke = (b: Uint8Array, i: number, v: number): Uint8Array => {
  const c = b.slice();
  c[i] = v;
  return c;
};
const leaf = (h: Uint8Array) => sha(Uint8Array.of(0), h);
const node = (l: Uint8Array, r: Uint8Array) => sha(Uint8Array.of(1), l, r);
const V = `0x${"11".repeat(32)}` as const;
const DESC = `0x${"22".repeat(32)}` as const;

describe("geometry", () => {
  it("21 chunks with a 47,070-byte final chunk at 256 KiB (the Stage A fixture's shape)", () => {
    const L = BigInt(20 * C + 47_070);
    expect(chunkCountOf(L, C)).toBe(21);
    const g = { length: L, chunkSize: C, chunkCount: 21 };
    expect(chunkBounds(g, 0)).toEqual({ start: 0n, end: BigInt(C) });
    expect(chunkBounds(g, 20)).toEqual({ start: BigInt(20 * C), end: L });
    expect(coveringChunks(g, BigInt(C - 10), 20n)).toEqual({ first: 0, last: 1 });
    expect(coveringChunks(g, L - 1n, 1n)).toEqual({ first: 20, last: 20 });
    expect(chunkCountOf(BigInt(C), C)).toBe(1);
    expect(chunkCountOf(BigInt(C) + 1n, C)).toBe(2);
  });
  it("refuses an empty file, an unaligned or out-of-range chunk size, and too many chunks (MISUSE)", () => {
    expect(() => chunkCountOf(0n, C)).toThrow(/MISUSE|length/);
    expect(() => chunkCountOf(10n, 4_097)).toThrow(/chunk size/);
    expect(() => chunkCountOf(10n, 2_048)).toThrow(/chunk size/);
    expect(() => chunkCountOf(10n, 16 * 1024 * 1024)).toThrow(/chunk size/);
    expect(() => chunkCountOf(BigInt(MAX_CHUNK_COUNT) * 4096n + 1n, 4096)).toThrow(/chunks/);
  });
});

describe("the manifest encoding", () => {
  const bytes = seeded(3 * 4096 + 5);
  const hashes = chunkHashes(bytes, 4096);
  const base = {
    revision: V,
    descriptor: DESC,
    length: BigInt(bytes.length),
    sha256: hex(sha(bytes)),
    chunkSize: 4096,
  };
  it("lays out the words the note gives, and decodes back", () => {
    const flat = encodeManifest({ ...base, shape: "flat", chunkHashes: hashes });
    expect(flat.length).toBe(256 + 32 * 4);
    expect(Buffer.from(flat.subarray(0, 24)).toString("ascii")).toBe(RANGE_MANIFEST_PROFILE);
    expect(flat.subarray(24, 32).every((b) => b === 0)).toBe(true);
    expect(flat[63]).toBe(1);
    expect(hex(flat.subarray(64, 96))).toBe(V);
    expect(hex(flat.subarray(256, 288))).toBe(hex(sha(bytes.subarray(0, 4096))));
    const d = decodeManifest(flat);
    expect(d.ok && d.manifest.shape).toBe("flat");
    expect(d.ok && d.manifest.chunkCount).toBe(4);
    const tree = encodeManifest({ ...base, shape: "tree", root: treeRoot(hashes) });
    expect(tree.length).toBe(288);
    const t = decodeManifest(tree);
    expect(t.ok && t.manifest.shape === "tree" && hex(t.manifest.root)).toBe(hex(treeRoot(hashes)));
  });
  it("refuses another profile, shape, length, count, a zero root or an overlong length word", () => {
    const flat = encodeManifest({ ...base, shape: "flat", chunkHashes: hashes });
    const ok = (b: Uint8Array) => decodeManifest(b).ok;
    expect(ok(flat)).toBe(true);
    expect(ok(poke(flat, 0, 0x45))).toBe(false); // profile
    expect(ok(poke(flat, 63, 3))).toBe(false); // shape
    expect(ok(flat.subarray(0, flat.length - 32))).toBe(false); // one hash short
    expect(ok(Uint8Array.from([...flat, ...new Uint8Array(32)]))).toBe(false); // one word long
    expect(ok(poke(flat, 255, 9))).toBe(false); // chunkCount ≠ ceil(L / C)
    expect(ok(poke(flat, 128 + 23, 1))).toBe(false); // length above 2^64 − 1
    expect(ok(poke(flat, 223, 1))).toBe(false); // chunk size 4097
    const tree = encodeManifest({ ...base, shape: "tree", root: treeRoot(hashes) });
    tree.fill(0, 256, 288);
    expect(decodeManifest(tree).ok).toBe(false);
  });
});

describe("the tree", () => {
  it("n = 1 is the leaf; n = 3 promotes the odd node; n = 5 promotes twice", () => {
    const h = [0, 1, 2, 3, 4].map((i) => sha(Uint8Array.of(i)));
    expect(hex(treeRoot(h.slice(0, 1)))).toBe(hex(leaf(at(h, 0))));
    const l = h.map(leaf);
    expect(hex(treeRoot(h.slice(0, 3)))).toBe(hex(node(node(at(l, 0), at(l, 1)), at(l, 2))));
    expect(hex(treeRoot(h))).toBe(
      hex(node(node(node(at(l, 0), at(l, 1)), node(at(l, 2), at(l, 3))), at(l, 4))),
    );
    expect(proofDepth(1)).toBe(0);
    expect(proofDepth(2)).toBe(1);
    expect(proofDepth(5)).toBe(3);
    expect(proofDepth(2048)).toBe(11);
  });
  it("every proof folds for n in 1, 2, 3, 5, 21; promoted levels take no node", () => {
    for (const n of [1, 2, 3, 5, 21]) {
      const h = Array.from({ length: n }, (_, i) => sha(Uint8Array.of(i, n)));
      const levels = treeLevels(h);
      const root = treeRoot(h);
      for (let i = 0; i < n; i++)
        expect(verifyTreeChunk(root, n, i, at(h, i), proofOf(levels, i))).toBe(true);
    }
    const h5 = Array.from({ length: 5 }, (_, i) => sha(Uint8Array.of(i)));
    expect(proofOf(treeLevels(h5), 4)).toHaveLength(1); // promoted twice, then one sibling
  });
  it("refuses reordered nodes, a flipped bit, another index, a padded or a short proof", () => {
    const n = 21;
    const h = Array.from({ length: n }, (_, i) => sha(Uint8Array.of(i)));
    const levels = treeLevels(h);
    const root = treeRoot(h);
    const p = proofOf(levels, 6);
    expect(verifyTreeChunk(root, n, 6, at(h, 6), [at(p, 1), at(p, 0), ...p.slice(2)])).toBe(false);
    const flipped = p.map((x) => x.slice());
    flip(at(flipped, 2), 0);
    expect(verifyTreeChunk(root, n, 6, at(h, 6), flipped)).toBe(false);
    expect(verifyTreeChunk(root, n, 7, at(h, 6), p)).toBe(false);
    expect(verifyTreeChunk(root, n, 6, at(h, 6), [...p, new Uint8Array(32)])).toBe(false);
    expect(verifyTreeChunk(root, n, 6, at(h, 6), p.slice(0, -1))).toBe(false);
    expect(verifyTreeChunk(root, n, 21, at(h, 6), p)).toBe(false);
  });
  it("the proof file: n slots of 32·(D + 1) bytes (h_i, then the nodes, zero-padded); bad padding or a short slot is PROOF_MALFORMED", () => {
    const n = 21;
    const h = Array.from({ length: n }, (_, i) => sha(Uint8Array.of(i)));
    const file = proofFile(h);
    const D = proofDepth(n);
    const S = 32 * (D + 1);
    expect(file.length).toBe(n * S);
    const levels = treeLevels(h);
    for (const i of [0, 6, 20]) {
      const slot = file.subarray(i * S, (i + 1) * S);
      expect(hex(slot.subarray(0, 32))).toBe(hex(at(h, i)));
      const got = checkProofSlot(slot, n, i);
      expect(got.ok).toBe(true);
      if (got.ok) {
        expect(hex(got.proof.hash)).toBe(hex(at(h, i)));
        expect(got.proof.nodes.map(hex)).toEqual(proofOf(levels, i).map(hex));
      }
    }
    const last = file.slice(20 * S, 21 * S); // index 20 is promoted at some levels: padded
    expect(last.subarray(32 + proofOf(levels, 20).length * 32).every((b) => b === 0)).toBe(true);
    flip(last, last.length - 1);
    expect(checkProofSlot(last, n, 20)).toMatchObject({ ok: false, code: "PROOF_MALFORMED" });
    expect(checkProofSlot(last.subarray(0, 32), n, 20)).toMatchObject({
      ok: false,
      code: "PROOF_MALFORMED",
    });
  });
});

describe("checking one chunk", () => {
  const bytes = seeded(4 * 4096 + 100, 3);
  const hashes = chunkHashes(bytes, 4096);
  const meta = {
    revision: V,
    descriptor: DESC,
    length: BigInt(bytes.length),
    sha256: hex(sha(bytes)),
    chunkSize: 4096,
  };
  const flat = decodeManifest(encodeManifest({ ...meta, shape: "flat", chunkHashes: hashes }));
  const tree = decodeManifest(encodeManifest({ ...meta, shape: "tree", root: treeRoot(hashes) }));
  if (!flat.ok || !tree.ok) throw new Error("fixture manifests");
  const chunk = (i: number) => bytes.subarray(i * 4096, Math.min((i + 1) * 4096, bytes.length));
  const levels = treeLevels(hashes);

  it("(A): right chunk passes; a flipped byte is CHUNK_MISMATCH; a final chunk of the wrong length too", () => {
    expect(checkChunk(flat.manifest, 4, chunk(4))).toEqual({ ok: true });
    const bad = chunk(2).slice();
    flip(bad, 100, 0xff);
    expect(checkChunk(flat.manifest, 2, bad)).toMatchObject({ ok: false, code: "CHUNK_MISMATCH" });
    expect(checkChunk(flat.manifest, 4, chunk(4).subarray(0, 99))).toMatchObject({
      ok: false,
      code: "CHUNK_MISMATCH",
    });
  });
  it("(A): reordered hashes name CHUNK_OUT_OF_ORDER", () => {
    const swapped = [at(hashes, 0), at(hashes, 2), at(hashes, 1), at(hashes, 3), at(hashes, 4)];
    const m = decodeManifest(encodeManifest({ ...meta, shape: "flat", chunkHashes: swapped }));
    if (!m.ok) throw new Error("manifest");
    expect(checkChunk(m.manifest, 1, chunk(1))).toMatchObject({
      ok: false,
      code: "CHUNK_OUT_OF_ORDER",
    });
  });
  it("(B): needs a proof; folds with one; a corrupt chunk or proof is refused by name", () => {
    const proof = (i: number) => ({ hash: at(hashes, i), nodes: proofOf(levels, i) });
    expect(checkChunk(tree.manifest, 1, chunk(1))).toMatchObject({
      ok: false,
      code: "PROOF_UNAVAILABLE",
    });
    expect(checkChunk(tree.manifest, 1, chunk(1), proof(1))).toEqual({ ok: true });
    const bad = chunk(1).slice();
    flip(bad, 0, 1);
    expect(checkChunk(tree.manifest, 1, bad, proof(1))).toMatchObject({
      ok: false,
      code: "CHUNK_MISMATCH",
    });
    // Chunk 2's proof (its hash and path) presented for index 1: it does not fold at index 1.
    expect(checkChunk(tree.manifest, 1, chunk(1), proof(2))).toMatchObject({
      ok: false,
      code: "PROOF_MISMATCH",
    });
    const reordered = { hash: at(hashes, 1), nodes: [...proof(1).nodes].reverse() };
    expect(checkChunk(tree.manifest, 1, chunk(1), reordered)).toMatchObject({
      ok: false,
      code: "PROOF_MISMATCH",
    });
  });
});
