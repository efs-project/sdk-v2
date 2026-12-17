// SPDX-License-Identifier: MIT
// EXPERIMENT (sdk-v2 issue 73): checked range reads of an external file against a range manifest its publisher bound
// to the revision. Internal: no entry point of @efs/sdk exports this module, and nothing in it is frozen (profile word,
// digest, chunk size, tree encoding, property key, proof layout). The specification is
// docs/design/range-manifest-experiment.md; this file follows it word for word, and the tests check it against an
// independent reader written from that note.
//
// Two claims, never mixed: a range result says RANGE_MATCHES_MANIFEST (which manifest, whose statement) and never
// enters the byte cache; only checkWhole, from the complete ordered bytes, says WHOLE_FILE_MATCHES_SHA256, and only
// it can report that the manifest AGREES with them.
import { sha256 as sha256Hasher } from "@noble/hashes/sha2";
import type { GuardMode } from "../../actions/index.js";
import type { Basis } from "../../chain/pool.js";
import type { FetchLike } from "../../chain/rpc.js";
import type { Efs } from "../../client.js";
import { planLocator } from "../../content/locator.js";
import { type CallOpts, EfsFault, type Reason, reason } from "../../core/errors.js";
import {
  bytesToHex,
  type Hex,
  hexToBytes,
  lower,
  type PrincipalId,
  type RecordId,
  type SubjectId,
} from "../../core/hex.js";
import { clearTimer, setTimer, utf8Encode } from "../../core/platform.js";
import type { TagPlanOpts } from "../../tags/plan.js";
import { propertyOf } from "../../tags/properties.js";
import { type PropertyPlanResult, planProperty } from "../../tags/statements.js";
import { gatewayPolicyOf, type OpenedFile, openFile, originLabel, readBytes } from "../bytes.js";
import { openedOf } from "../refs.js";
import { digestSiblings } from "../siblings.js";

// ---- constants (experiment values)

/** The profile word: ASCII, zero-padded to 32 bytes. */
export const RANGE_MANIFEST_PROFILE = "efs-range-manifest-exp/0";
/** The default chunk size (256 KiB): a parameter, not a constant of any format. */
export const DEFAULT_CHUNK_SIZE = 262_144;
export const CHUNK_SIZE_MIN = 4_096;
export const CHUNK_SIZE_MAX = 8_388_608;
export const CHUNK_SIZE_ALIGN = 4_096;
/** At most 2^24 chunks, so a tree proof has at most 24 nodes (768 bytes). */
export const MAX_CHUNK_COUNT = 16_777_216;
/** The binding statement's key: exact key bytes (hashed as given, no named-key fold). */
export const RANGE_MANIFEST_KEY: { bytes: Hex } = {
  bytes: bytesToHex(utf8Encode("efs/experimental/range-manifest/0")),
};

const SHAPE_WORD = { flat: 1, tree: 2 } as const;
/** What a body consumer says after each piece: read on, stop (all taken), or refuse the attempt. */
type Take = "MORE" | "DONE" | { refuse: RangeRefusalCode; detail: string };
/** Other locations (the digest list's) get this many timeouts in all, as readBytes gives them: one pass deadline. */
const OTHER_LOCATIONS_TIMEOUTS = 6;
const HEAD_BYTES = 256;
const U64_MAX = (1n << 64n) - 1n;

export type ManifestShape = "flat" | "tree";
export interface Geometry {
  length: bigint;
  chunkSize: number;
  chunkCount: number;
}

// ---- geometry

const checkChunkSize = (c: number): void => {
  if (
    !Number.isSafeInteger(c) ||
    c < CHUNK_SIZE_MIN ||
    c > CHUNK_SIZE_MAX ||
    c % CHUNK_SIZE_ALIGN !== 0
  )
    throw new EfsFault(
      "MISUSE",
      `the chunk size is a multiple of ${CHUNK_SIZE_ALIGN} from ${CHUNK_SIZE_MIN} to ${CHUNK_SIZE_MAX}`,
    );
};

/** n = ceil(L / C). MISUSE for an empty file, a chunk size outside the note's bounds, or more than 2^24 chunks. */
export function chunkCountOf(length: bigint, chunkSize: number): number {
  checkChunkSize(chunkSize);
  if (length < 1n || length > U64_MAX)
    throw new EfsFault("MISUSE", "the length is 1 to 2^64 − 1 bytes");
  const n = (length + BigInt(chunkSize) - 1n) / BigInt(chunkSize);
  if (n > BigInt(MAX_CHUNK_COUNT))
    throw new EfsFault("MISUSE", `more than ${MAX_CHUNK_COUNT} chunks: raise the chunk size`);
  return Number(n);
}

/** Chunk i's bytes: [i·C, min((i+1)·C, L)). */
export function chunkBounds(g: Geometry, i: number): { start: bigint; end: bigint } {
  const start = BigInt(i) * BigInt(g.chunkSize);
  const end = start + BigInt(g.chunkSize);
  return { start, end: end < g.length ? end : g.length };
}

/** The chunks covering [offset, offset + length) (length ≥ 1, within the file). */
export function coveringChunks(
  g: Geometry,
  offset: bigint,
  length: bigint,
): { first: number; last: number } {
  const c = BigInt(g.chunkSize);
  return { first: Number(offset / c), last: Number((offset + length - 1n) / c) };
}

// ---- hashing

const sha = (...parts: Uint8Array[]): Uint8Array => {
  const h = sha256Hasher.create();
  for (const p of parts) h.update(p);
  return h.digest();
};
const LEAF_TAG = Uint8Array.of(0x00);
const NODE_TAG = Uint8Array.of(0x01);
const leafOf = (h: Uint8Array): Uint8Array => sha(LEAF_TAG, h);
const nodeOf = (l: Uint8Array, r: Uint8Array): Uint8Array => sha(NODE_TAG, l, r);
const equal = (a: Uint8Array, b: Uint8Array): boolean => {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= (a[i] as number) ^ (b[i] as number);
  return d === 0;
};

/** h_i = SHA-256(chunk_i) for every chunk of `bytes`, in order. */
export function chunkHashes(
  bytes: Uint8Array,
  chunkSize: number = DEFAULT_CHUNK_SIZE,
): Uint8Array[] {
  const n = chunkCountOf(BigInt(bytes.length), chunkSize);
  const out: Uint8Array[] = [];
  for (let i = 0; i < n; i++)
    out.push(sha(bytes.subarray(i * chunkSize, Math.min((i + 1) * chunkSize, bytes.length))));
  return out;
}

/** The tree's levels, leaves first: leaf_i = SHA-256(0x00 ‖ h_i), node = SHA-256(0x01 ‖ l ‖ r), odd node promoted. */
export function treeLevels(hashes: readonly Uint8Array[]): Uint8Array[][] {
  if (hashes.length === 0) throw new EfsFault("MISUSE", "a tree has at least one chunk");
  const levels: Uint8Array[][] = [hashes.map(leafOf)];
  for (let cur = levels[0] as Uint8Array[]; cur.length > 1; ) {
    const next: Uint8Array[] = [];
    for (let j = 0; 2 * j < cur.length; j++)
      next.push(
        2 * j + 1 < cur.length
          ? nodeOf(cur[2 * j] as Uint8Array, cur[2 * j + 1] as Uint8Array)
          : (cur[2 * j] as Uint8Array),
      );
    levels.push(next);
    cur = next;
  }
  return levels;
}

/** The tree's root (n = 1: the one leaf). */
export function treeRoot(hashes: readonly Uint8Array[]): Uint8Array {
  const levels = treeLevels(hashes);
  return (levels[levels.length - 1] as Uint8Array[])[0] as Uint8Array;
}

/** D = ceil(log2 n), the number of levels above the leaves (0 for one chunk). */
export function proofDepth(n: number): number {
  let d = 0;
  for (let len = n; len > 1; len = Math.ceil(len / 2)) d++;
  return d;
}

/** Chunk i's proof: its siblings bottom-up; a level where its node is promoted gives none. */
export function proofOf(levels: readonly (readonly Uint8Array[])[], i: number): Uint8Array[] {
  const out: Uint8Array[] = [];
  let idx = i;
  for (let k = 0; k < levels.length - 1; k++) {
    const level = levels[k] as readonly Uint8Array[];
    if (!(idx === level.length - 1 && level.length % 2 === 1))
      out.push(level[idx % 2 === 0 ? idx + 1 : idx - 1] as Uint8Array);
    idx >>= 1;
  }
  return out;
}

/** Fold h_i with its proof to the root (the note's `verify`): false for any other index, count, node or length. */
export function verifyTreeChunk(
  root: Uint8Array,
  n: number,
  i: number,
  h: Uint8Array,
  proof: readonly Uint8Array[],
): boolean {
  if (!Number.isSafeInteger(i) || i < 0 || i >= n) return false;
  let x = leafOf(h);
  let idx = i;
  let p = 0;
  for (let len = n; len > 1; len = (len + 1) >> 1) {
    if (idx === len - 1 && len % 2 === 1) {
      idx >>= 1;
      continue;
    }
    const s = proof[p];
    if (s?.length !== 32) return false;
    p++;
    x = idx % 2 === 0 ? nodeOf(x, s) : nodeOf(s, x);
    idx >>= 1;
  }
  return p === proof.length && equal(x, root);
}

/** How many nodes chunk i's proof has in a tree of n (k_i ≤ D). */
const proofLength = (n: number, i: number): number => {
  let k = 0;
  let idx = i;
  for (let len = n; len > 1; len = (len + 1) >> 1) {
    if (!(idx === len - 1 && len % 2 === 1)) k++;
    idx >>= 1;
  }
  return k;
};

/** The size of one proof slot: 32·(D + 1) bytes (h_i, then D node words). */
export const proofSlotBytes = (n: number): number => 32 * (proofDepth(n) + 1);

/** (B)'s proof file: n slots of 32·(D + 1) bytes, slot i = h_i ‖ proof_i ‖ zero words. */
export function proofFile(hashes: readonly Uint8Array[]): Uint8Array {
  const n = hashes.length;
  const levels = treeLevels(hashes);
  const S = proofSlotBytes(n);
  const out = new Uint8Array(n * S);
  for (let i = 0; i < n; i++) {
    out.set(hashes[i] as Uint8Array, i * S);
    for (const [k, node] of proofOf(levels, i).entries()) out.set(node, i * S + 32 + 32 * k);
  }
  return out;
}

/** A proof as a slot carries it: the chunk's hash and its nodes. */
export interface TreeProof {
  hash: Uint8Array;
  nodes: Uint8Array[];
}
/** Parse slot i of a proof file: PROOF_MALFORMED for a slot of the wrong size or non-zero padding. Not folded here. */
export function checkProofSlot(
  slot: Uint8Array,
  n: number,
  i: number,
): { ok: true; proof: TreeProof } | { ok: false; code: "PROOF_MALFORMED"; detail: string } {
  if (slot.length !== proofSlotBytes(n))
    return { ok: false, code: "PROOF_MALFORMED", detail: `slot ${i} is ${slot.length} bytes` };
  const k = proofLength(n, i);
  for (let b = 32 + 32 * k; b < slot.length; b++)
    if (slot[b] !== 0)
      return { ok: false, code: "PROOF_MALFORMED", detail: `slot ${i} has non-zero padding` };
  const nodes: Uint8Array[] = [];
  for (let j = 0; j < k; j++) nodes.push(slot.slice(32 + 32 * j, 64 + 32 * j));
  return { ok: true, proof: { hash: slot.slice(0, 32), nodes } };
}

// ---- the manifest

export interface ManifestFields {
  revision: RecordId;
  descriptor: RecordId;
  length: bigint;
  sha256: Hex;
  chunkSize: number;
}
export type ManifestInput = ManifestFields &
  ({ shape: "flat"; chunkHashes: readonly Uint8Array[] } | { shape: "tree"; root: Uint8Array });

/** A manifest as decoded: the fields, and (A)'s hashes as one buffer (32 bytes each) or (B)'s root. */
export type DecodedManifest = ManifestFields &
  Geometry &
  ({ shape: "flat"; hashes: Uint8Array } | { shape: "tree"; root: Uint8Array });

const wordOf = (v: bigint): Uint8Array => {
  const out = new Uint8Array(32);
  let x = v;
  for (let i = 31; i >= 0 && x > 0n; i--) {
    out[i] = Number(x & 0xffn);
    x >>= 8n;
  }
  return out;
};
const uintAt = (b: Uint8Array, w: number): bigint => {
  let x = 0n;
  for (let i = w * 32; i < w * 32 + 32; i++) x = (x << 8n) | BigInt(b[i] as number);
  return x;
};
const word32 = (h: Hex, what: string): Uint8Array => {
  const b = hexToBytes(h);
  if (b.length !== 32) throw new EfsFault("MISUSE", `${what} is 32 bytes`);
  return b;
};

/** Encode a manifest (the note's word layout). MISUSE for inconsistent fields. */
export function encodeManifest(m: ManifestInput): Uint8Array {
  const n = chunkCountOf(m.length, m.chunkSize);
  if (m.shape === "flat" && m.chunkHashes.length !== n)
    throw new EfsFault("MISUSE", `${m.chunkHashes.length} chunk hashes for ${n} chunks`);
  const out = new Uint8Array(HEAD_BYTES + 32 * (m.shape === "flat" ? n : 1));
  out.set(utf8Encode(RANGE_MANIFEST_PROFILE), 0);
  out.set(wordOf(BigInt(SHAPE_WORD[m.shape])), 32);
  out.set(word32(m.revision, "revision"), 64);
  out.set(word32(m.descriptor, "descriptor"), 96);
  out.set(wordOf(m.length), 128);
  out.set(word32(m.sha256, "sha256"), 160);
  out.set(wordOf(BigInt(m.chunkSize)), 192);
  out.set(wordOf(BigInt(n)), 224);
  if (m.shape === "flat")
    for (const [i, h] of m.chunkHashes.entries()) {
      if (h.length !== 32) throw new EfsFault("MISUSE", `chunk hash ${i} is not 32 bytes`);
      out.set(h, HEAD_BYTES + 32 * i);
    }
  else {
    if (m.root.length !== 32) throw new EfsFault("MISUSE", "the root is 32 bytes");
    out.set(m.root, HEAD_BYTES);
  }
  return out;
}

/** Decode a manifest strictly: any departure from the note's layout or geometry is refused. */
export function decodeManifest(
  b: Uint8Array,
): { ok: true; manifest: DecodedManifest } | { ok: false; detail: string } {
  const no = (detail: string) => ({ ok: false as const, detail });
  if (b.length < HEAD_BYTES + 32) return no("shorter than a manifest");
  const profile = new Uint8Array(32);
  profile.set(utf8Encode(RANGE_MANIFEST_PROFILE));
  if (!equal(b.subarray(0, 32), profile)) return no("another profile");
  const shapeWord = uintAt(b, 1);
  const shape = shapeWord === 1n ? "flat" : shapeWord === 2n ? "tree" : null;
  if (!shape) return no(`shape ${shapeWord}`);
  const length = uintAt(b, 4);
  const chunkSize = uintAt(b, 6);
  const count = uintAt(b, 7);
  if (length < 1n || length > U64_MAX) return no("length out of range");
  if (
    chunkSize < BigInt(CHUNK_SIZE_MIN) ||
    chunkSize > BigInt(CHUNK_SIZE_MAX) ||
    chunkSize % BigInt(CHUNK_SIZE_ALIGN) !== 0n
  )
    return no(`chunk size ${chunkSize}`);
  const n = (length + chunkSize - 1n) / chunkSize;
  if (count !== n || n > BigInt(MAX_CHUNK_COUNT)) return no(`chunk count ${count} for ${n} chunks`);
  const expect = HEAD_BYTES + 32 * (shape === "flat" ? Number(n) : 1);
  if (b.length !== expect) return no(`${b.length} bytes, expected ${expect}`);
  const fields = {
    revision: bytesToHex(b.subarray(64, 96)) as RecordId,
    descriptor: bytesToHex(b.subarray(96, 128)) as RecordId,
    length,
    sha256: bytesToHex(b.subarray(160, 192)),
    chunkSize: Number(chunkSize),
    chunkCount: Number(n),
  };
  if (shape === "flat")
    return { ok: true, manifest: { ...fields, shape, hashes: b.slice(HEAD_BYTES) } };
  const root = b.slice(HEAD_BYTES, HEAD_BYTES + 32);
  if (root.every((x) => x === 0)) return no("zero root");
  return { ok: true, manifest: { ...fields, shape, root } };
}

/** Build a manifest (and, for the tree, its proof file) from the file's bytes. */
export function buildManifest(
  bytes: Uint8Array,
  m: Omit<ManifestFields, "length" | "sha256" | "chunkSize"> & {
    shape: ManifestShape;
    chunkSize?: number;
  },
): { manifest: Uint8Array; proofs?: Uint8Array; hashes: Uint8Array[] } {
  const chunkSize = m.chunkSize ?? DEFAULT_CHUNK_SIZE;
  const hashes = chunkHashes(bytes, chunkSize);
  const fields = {
    revision: m.revision,
    descriptor: m.descriptor,
    length: BigInt(bytes.length),
    sha256: bytesToHex(sha(bytes)),
    chunkSize,
  };
  if (m.shape === "flat")
    return { manifest: encodeManifest({ ...fields, shape: "flat", chunkHashes: hashes }), hashes };
  return {
    manifest: encodeManifest({ ...fields, shape: "tree", root: treeRoot(hashes) }),
    proofs: proofFile(hashes),
    hashes,
  };
}

/** Why one chunk was refused. */
export type ChunkRefusal =
  | "CHUNK_MISMATCH"
  | "CHUNK_OUT_OF_ORDER"
  | "PROOF_UNAVAILABLE"
  | "PROOF_MISMATCH";

/**
 * Check chunk i against the manifest: (A) its SHA-256 is h_i (CHUNK_OUT_OF_ORDER when it is another index's hash);
 * (B) the proof folds its own h_i to the root (else PROOF_MISMATCH), then the chunk's SHA-256 is that h_i. Every
 * chunk's length is checked first, the final short one included.
 */
export function checkChunk(
  m: DecodedManifest,
  i: number,
  chunk: Uint8Array,
  proof?: TreeProof,
): { ok: true } | { ok: false; code: ChunkRefusal; detail: string } {
  if (!Number.isSafeInteger(i) || i < 0 || i >= m.chunkCount)
    return { ok: false, code: "CHUNK_MISMATCH", detail: `no chunk ${i}` };
  const { start, end } = chunkBounds(m, i);
  if (BigInt(chunk.length) !== end - start)
    return {
      ok: false,
      code: "CHUNK_MISMATCH",
      detail: `chunk ${i} is ${chunk.length} bytes, expected ${end - start}`,
    };
  if (m.shape === "tree") {
    if (!proof) return { ok: false, code: "PROOF_UNAVAILABLE", detail: `no proof for chunk ${i}` };
    if (!verifyTreeChunk(m.root, m.chunkCount, i, proof.hash, proof.nodes))
      return {
        ok: false,
        code: "PROOF_MISMATCH",
        detail: `chunk ${i}'s proof does not fold to the root`,
      };
    return equal(sha(chunk), proof.hash)
      ? { ok: true }
      : { ok: false, code: "CHUNK_MISMATCH", detail: `chunk ${i} does not match its proven hash` };
  }
  const h = sha(chunk);
  if (equal(h, m.hashes.subarray(32 * i, 32 * i + 32))) return { ok: true };
  for (let j = 0; j < m.chunkCount; j++)
    if (j !== i && equal(h, m.hashes.subarray(32 * j, 32 * j + 32)))
      return {
        ok: false,
        code: "CHUNK_OUT_OF_ORDER",
        detail: `chunk ${i}'s bytes are listed at index ${j}`,
      };
  return { ok: false, code: "CHUNK_MISMATCH", detail: `chunk ${i} does not match its hash` };
}

/** Recompute a manifest's commitment from per-chunk hashes (the whole check's second half). */
const commitmentAgrees = (m: DecodedManifest, hashes: readonly Uint8Array[]): boolean => {
  if (hashes.length !== m.chunkCount) return false;
  if (m.shape === "tree") return equal(treeRoot(hashes), m.root);
  for (const [i, h] of hashes.entries())
    if (!equal(h, m.hashes.subarray(32 * i, 32 * i + 32))) return false;
  return true;
};

// ---- the binding statement

/** Who must have stated the manifest: V's publisher (the default), or a curator the caller names. */
export type ManifestAuthority = { kind: "publisher" } | { kind: "curator"; principal: PrincipalId };

/**
 * Plan the binding statement: a PROPERTY on V's revision record, key RANGE_MANIFEST_KEY, value M's revision record.
 * The writer must be V's publisher for a reader to take it as the publisher's (anyone else's is a curator's). MISUSE
 * when M is V (an id never names itself).
 */
export async function planBindRangeManifest(
  efs: Efs,
  writer: { readonly principal: PrincipalId; readonly guard?: GuardMode },
  input: { revision: RecordId; manifest: RecordId },
  o: TagPlanOpts = {},
): Promise<PropertyPlanResult> {
  if (lower(input.revision) === lower(input.manifest))
    throw new EfsFault("MISUSE", "a manifest revision is never the revision it describes");
  return planProperty(
    efs,
    writer,
    {
      subject: { kind: "revision", recordId: input.revision },
      key: RANGE_MANIFEST_KEY,
      value: { kind: "revision", recordId: input.manifest },
    },
    o,
  );
}

// ---- loading a manifest

/** Experiment-local refusal codes (docs/design/range-manifest-experiment.md, "Refusals"). */
export type RangeRefusalCode =
  | "NO_MANIFEST"
  | "NOT_BOUND_BY_AUTHORITY"
  | "NOT_A_REVISION"
  | "MANIFEST_UNREADABLE"
  | "MALFORMED"
  | "STALE"
  | ChunkRefusal
  | "PROOF_MALFORMED"
  | "RANGE_IGNORED"
  | "UNAVAILABLE"
  | "OUT_OF_TIME"
  | "MANIFEST_CONFLICT";

/** A manifest a reader holds for a whole read: pinned to M, named with the statement's author and authority. */
export interface LoadedRangeManifest {
  kind: "efs.experimental.rangeManifest";
  /** V, and its file and descriptor. */
  file: SubjectId;
  revision: RecordId;
  descriptor: RecordId;
  /** M: the manifest's revision record, never its file's HEAD. */
  manifestRevision: RecordId;
  /** Who stated the binding (the ledger's author of the statement). */
  author: PrincipalId;
  /** "publisher": the author is V's first publisher. "curator": a principal the caller named. */
  authority: "publisher" | "curator";
  manifest: DecodedManifest;
  basis: Basis;
}

export type LoadRangeManifestResult =
  | { kind: "efs.experimental.rangeManifestLoad"; status: "LOADED"; manifest: LoadedRangeManifest }
  | {
      kind: "efs.experimental.rangeManifestLoad";
      status: "REFUSED";
      refusal: RangeRefusalCode;
      reason: Reason;
      /** The statement's author and value when one was read. */
      statement?: { author: PrincipalId; target: Hex };
    }
  | { kind: "efs.experimental.rangeManifestLoad"; status: "UNKNOWN"; reason: Reason };

export interface LoadRangeManifestOpts extends CallOpts {
  authority?: ManifestAuthority;
  /** A manifest revision the caller was handed: refused unless the authority's statement names exactly it. */
  expect?: RecordId;
  /** The largest manifest read (default 8 MiB: 262,136 chunk hashes, 64 GiB at 256 KiB). Raise it for more. */
  maxManifestBytes?: bigint;
}

const descriptorOf = (file: OpenedFile): RecordId => {
  const d = file.layout === "external" ? file.locations[0]?.descriptor : undefined;
  if (!d)
    throw new EfsFault("MISUSE", "a range manifest describes an external file (files-external/1)");
  return d;
};

/**
 * Load V's range manifest: authenticate the authority's statement on V (author = V's revisionPublisher, or the named
 * curator), open M as a revision, read it whole (checked), decode it and check it names V, V's descriptor, length and
 * sha256. MISUSE for a file that is not an opened external file.
 */
export async function loadRangeManifest(
  efs: Efs,
  file: OpenedFile,
  o: LoadRangeManifestOpts = {},
): Promise<LoadRangeManifestResult> {
  openedOf(file, "file");
  const descriptor = descriptorOf(file);
  const kind = "efs.experimental.rangeManifestLoad" as const;
  const authority = o.authority ?? { kind: "publisher" };
  const principal = lower(
    authority.kind === "publisher" ? file.revisionPublisher : authority.principal,
  ) as PrincipalId;
  const refuse = (
    refusal: RangeRefusalCode,
    r: Reason,
    statement?: { author: PrincipalId; target: Hex },
  ): LoadRangeManifestResult => ({
    kind,
    status: "REFUSED",
    refusal,
    reason: r,
    ...(statement ? { statement } : {}),
  });
  // Only this one principal's head counts: nobody else's statement can stand in for it.
  const stated = await propertyOf(
    efs,
    { kind: "revision", recordId: file.revision },
    RANGE_MANIFEST_KEY,
    { ...o, lens: [principal] },
  );
  if (stated.status === "UNKNOWN") return { kind, status: "UNKNOWN", reason: stated.reason };
  if (stated.status !== "PRESENT")
    return refuse(
      "NO_MANIFEST",
      reason("NO_RECORD", "never", `${principal} states no range manifest on ${file.revision}`),
    );
  const p = stated.property;
  const statement = { author: lower(p.author) as PrincipalId, target: lower(p.target) };
  if (statement.author !== principal)
    return refuse(
      "NOT_BOUND_BY_AUTHORITY",
      reason("DIGEST_MISMATCH", "never", "the statement read is not the authority's"),
      statement,
    );
  if (o.expect !== undefined && lower(o.expect) !== statement.target)
    return refuse(
      "NOT_BOUND_BY_AUTHORITY",
      reason(
        "DIGEST_MISMATCH",
        "never",
        `the ${authority.kind}'s statement names ${statement.target}, not ${lower(o.expect)}`,
      ),
      statement,
    );
  const revisionTypes = [
    efs.deployment.typeIds["files-root/1"],
    efs.deployment.typeIds["files-child/1"],
  ].map((t) => (t ? lower(t) : t));
  if (p.value.kind !== "record" || !revisionTypes.includes(lower(p.value.typeId)))
    return refuse(
      "NOT_A_REVISION",
      reason("UNSUPPORTED_PROFILE", "never", "the statement's value is not a file revision"),
      statement,
    );
  const M = statement.target as RecordId;
  if (M === lower(file.revision))
    return refuse(
      "MALFORMED",
      reason("UNSUPPORTED_PROFILE", "never", "a circular manifest"),
      statement,
    );
  const opened = await openFile(efs, { kind: "revision", recordId: M }, o);
  if (opened.status !== "PRESENT")
    return opened.status === "UNKNOWN"
      ? { kind, status: "UNKNOWN", reason: opened.reason ?? reason("RPC_ERROR", "transient") }
      : refuse(
          "MANIFEST_UNREADABLE",
          opened.reason ?? reason("NO_RECORD", "never", `manifest ${M} reads ${opened.status}`),
          statement,
        );
  const max = o.maxManifestBytes ?? 8n * 1024n * 1024n;
  if (opened.file.size > max)
    return refuse(
      "MANIFEST_UNREADABLE",
      reason(
        "TOO_LARGE",
        "never",
        `the manifest is ${opened.file.size} bytes; maxManifestBytes ${max}`,
      ),
      statement,
    );
  const got = await readBytes(efs, opened.file, { ...o, maxBytes: max });
  if (got.grade !== "VERIFIED" || !got.bytes)
    return refuse(
      "MANIFEST_UNREADABLE",
      got.reason ?? reason("GATEWAY_UNAVAILABLE", "transient", `manifest bytes ${got.grade}`),
      statement,
    );
  const d = decodeManifest(got.bytes);
  if (!d.ok)
    return refuse("MALFORMED", reason("UNSUPPORTED_PROFILE", "never", d.detail), statement);
  const m = d.manifest;
  const stale = [
    lower(m.revision) !== lower(file.revision) && `names revision ${m.revision}`,
    lower(m.descriptor) !== lower(descriptor) && `names descriptor ${m.descriptor}`,
    m.length !== file.size && `states length ${m.length}`,
    lower(m.sha256) !== lower(file.sha256) && `states sha256 ${m.sha256}`,
  ].filter((x): x is string => typeof x === "string");
  if (stale.length)
    return refuse(
      "STALE",
      reason("DIGEST_MISMATCH", "never", `the manifest ${stale.join(", ")}`),
      statement,
    );
  return {
    kind,
    status: "LOADED",
    manifest: {
      kind: "efs.experimental.rangeManifest",
      file: file.file,
      revision: file.revision,
      descriptor,
      manifestRevision: M,
      author: statement.author,
      authority: authority.kind,
      manifest: m,
      basis: stated.basis,
    },
  };
}

// ---- the reader

/** One request to a carrier, as the read saw it. */
export interface CarrierAttempt {
  /** The carrier's origin (never the path). */
  carrier: string;
  what: "chunks" | "proofs" | "whole";
  /** The first chunk the request asked for. */
  from: number;
  status?: number;
  outcome: "CHECKED" | RangeRefusalCode | "FAILED";
  /** Body bytes the reader took from this response before it stopped. */
  bytesRead: number;
  detail?: string;
}
export interface RangeEvidence {
  requests: number;
  /** Body bytes taken from carriers, chunks and proofs together. */
  bytesRead: number;
  proofBytes: number;
  attempts: readonly CarrierAttempt[];
}

/** What a range check claims: only that it matches the named manifest. Never VERIFIED, never a whole-file claim. */
export interface RangeClaim {
  claim: "RANGE_MATCHES_MANIFEST";
  manifestRevision: RecordId;
  author: PrincipalId;
  authority: "publisher" | "curator";
}

export type RangeCheckResult =
  | ({
      kind: "efs.experimental.rangeCheck";
      status: "MATCHES_MANIFEST";
      offset: bigint;
      length: bigint;
      bytes: Uint8Array;
      chunks: { first: number; last: number; fromCache: number };
      evidence: RangeEvidence;
    } & RangeClaim)
  | {
      kind: "efs.experimental.rangeCheck";
      status: "REFUSED";
      offset: bigint;
      length: bigint;
      refusal: RangeRefusalCode;
      reason: Reason;
      /** What the caller may do next: WHOLE_READ (checkWhole fits maxWholeBytes) or STOP. Never an unchecked read. */
      next: "WHOLE_READ" | "STOP";
      manifestRevision: RecordId;
      evidence: RangeEvidence;
    };

/** A discrepancy a whole check found between a manifest and the bytes. */
export interface ManifestConflict {
  manifestRevision: RecordId;
  author: PrincipalId;
  /**
   * COMMITMENT_DIFFERS: bytes with V's sha256 do not match the manifest's commitment. OTHER_BYTES: a carrier's bytes
   * match the manifest's commitment and not V's sha256 (the manifest describes other bytes).
   */
  kind: "COMMITMENT_DIFFERS" | "OTHER_BYTES";
  carrier: string;
  sha256: Hex;
}

export interface WholeCheckResult {
  kind: "efs.experimental.wholeCheck";
  /** The whole-file claim, decided by V's length and sha256 alone. */
  claim: "WHOLE_FILE_MATCHES_SHA256" | "WHOLE_FILE_MISMATCH" | "UNAVAILABLE" | "TOO_LARGE";
  /** Agreement of the manifest, from the same complete bytes: only ever AGREES next to WHOLE_FILE_MATCHES_SHA256. */
  manifest: {
    manifestRevision: RecordId;
    author: PrincipalId;
    agreement: "AGREES" | "CONFLICT" | "NOT_CHECKED";
  };
  carrier?: string;
  evidence: RangeEvidence;
}

export interface RangeReaderOpts {
  /**
   * Carrier locators to try, in order (any host can deliver the bytes: each chunk is checked against the manifest).
   * Default: the revision's own location, then the digest list's other locations of the same sha256.
   */
  carriers?: readonly string[];
  /** (B) proof-file locators, in order. None: every tree read is PROOF_UNAVAILABLE. */
  proofCarriers?: readonly string[];
  /** A carrier that ignores Range (200): used only when the request starts within this many bytes (default C). */
  ignoredRangeMargin?: number;
  /** checkWhole's budget, and whether a refusal offers it (default the client's maxBytes, 50 MiB). */
  maxWholeBytes?: bigint;
  /** Checked chunks kept per reader, keyed by (manifest revision, index) (default 64). */
  cacheChunks?: number;
}

export interface RangeReader {
  /** Check [offset, offset + length) against `m`; all bytes or none. */
  readRange(
    m: LoadedRangeManifest,
    range: { offset: bigint; length: bigint },
    o?: CallOpts,
  ): Promise<RangeCheckResult>;
  /**
   * The same check, handing on each covering chunk's slice of the range to `sink` the moment that chunk is checked
   * (never before). The result carries no bytes; a refusal after a slice was handed on leaves that slice checked.
   */
  streamRange(
    m: LoadedRangeManifest,
    range: { offset: bigint; length: bigint },
    sink: (offset: bigint, bytes: Uint8Array) => void | Promise<void>,
    o?: CallOpts,
  ): Promise<RangeCheckResult>;
  /** Read the complete bytes once (budgeted), check V's sha256, then recompute the manifest's commitment. */
  checkWhole(m: LoadedRangeManifest, o?: CallOpts): Promise<WholeCheckResult>;
  /** Every conflict this reader found, kept as found. */
  conflicts(): readonly ManifestConflict[];
  /** How many checked chunks the reader holds (partial entries, never whole-file claims). */
  cachedChunks(): number;
}

interface ControllerLike {
  signal: unknown;
  abort(reason?: unknown): void;
}
type BodyReader = {
  read(): Promise<{ done: boolean; value?: Uint8Array }>;
  cancel(): Promise<void>;
};

/** A reader of checked ranges of one opened external file. */
export function createRangeReader(
  efs: Efs,
  file: OpenedFile,
  ro: RangeReaderOpts = {},
): RangeReader {
  openedOf(file, "file");
  descriptorOf(file);
  const policy = gatewayPolicyOf(efs);
  const fetchImpl = efs._internal.fetch ?? (globalThis as { fetch?: FetchLike }).fetch;
  const timeoutMs = efs.gateways.timeoutMs ?? 10_000;
  const maxWhole = ro.maxWholeBytes ?? efs.gateways.maxBytes ?? 50n * 1024n * 1024n;
  const cacheMax = ro.cacheChunks ?? 64;
  if (!Number.isSafeInteger(cacheMax) || cacheMax < 0)
    throw new EfsFault("MISUSE", "cacheChunks is a whole number");
  const partial = new Map<string, Uint8Array>(); // `${M}:${i}` → a checked chunk, never a whole-file claim
  const conflicted = new Set<string>();
  const found: ManifestConflict[] = [];
  const Ctl = (globalThis as { AbortController?: new () => ControllerLike }).AbortController;

  let carriers: string[] | undefined = ro.carriers ? [...ro.carriers] : undefined;
  let siblingsRead = ro.carriers !== undefined;
  /** How many carriers are the caller's or the revision's own; the rest came from the digest list. */
  let ownCount = carriers ? carriers.length : -1;
  const ownCarriers = (): string[] => {
    if (!carriers) carriers = file.locations.flatMap((l) => (l.uri ? [l.uri] : []));
    if (ownCount < 0) ownCount = carriers.length;
    return carriers;
  };
  /** The digest list's other locations, read once, when the own ones are spent. */
  const moreCarriers = async (o: CallOpts): Promise<boolean> => {
    if (siblingsRead) return false;
    siblingsRead = true;
    const sib = await digestSiblings(efs, file, o);
    if (!sib.ok) return false;
    const list = ownCarriers();
    const before = list.length;
    for (const s of sib.siblings) if (s.loc.uri && !list.includes(s.loc.uri)) list.push(s.loc.uri);
    return list.length > before;
  };

  const checkFor = (m: LoadedRangeManifest): void => {
    if (lower(m.revision) !== lower(file.revision))
      throw new EfsFault("MISUSE", "the manifest was loaded for another revision");
  };

  /**
   * One GET of [start, end) from a locator, through the gateway policy, no redirect followed, no cookies. The body is
   * handed to `take` as it arrives, at most `end − start` bytes of the range (a 200 has its leading bytes discarded,
   * when the bound allows it at all), and cancelled the moment `take` has what it needs or refuses.
   */
  const rangeGet = async (
    uri: string,
    start: bigint,
    end: bigint | null,
    what: CarrierAttempt["what"],
    from: number,
    take: (bytes: Uint8Array) => Take | Promise<Take>,
    margin: bigint,
    ev: { requests: number; bytesRead: number; proofBytes: number; attempts: CarrierAttempt[] },
    o: CallOpts,
    /** The pass's deadline (Date.now() ms) for another location of the same bytes; none for the own ones. */
    deadline: number = Number.POSITIVE_INFINITY,
  ): Promise<CarrierAttempt> => {
    const plan = planLocator(uri, policy);
    const label = originLabel(uri, uri.slice(0, Math.max(0, uri.indexOf(":"))));
    const att = (
      a: Omit<CarrierAttempt, "carrier" | "what" | "from" | "bytesRead"> & { bytesRead?: number },
    ): CarrierAttempt => {
      const x: CarrierAttempt = { carrier: label, what, from, bytesRead: 0, ...a };
      ev.attempts.push(x);
      ev.bytesRead += x.bytesRead;
      if (what === "proofs") ev.proofBytes += x.bytesRead;
      return x;
    };
    if (!plan.ok || !("urls" in plan) || !plan.urls[0])
      return att({ outcome: "FAILED", detail: plan.ok ? "not an http(s) carrier" : plan.why });
    if (!fetchImpl) return att({ outcome: "FAILED", detail: "no fetch implementation" });
    const url = plan.urls[0];
    const ctl = Ctl ? new Ctl() : undefined;
    const forward = (): void => ctl?.abort((o.signal as { reason?: unknown } | undefined)?.reason);
    o.signal?.addEventListener("abort", forward, { once: true });
    let timer: unknown;
    let bytesRead = 0;
    // Each wait gets timeoutMs at most, and never past the attempt's own ceiling (one timeout per 256 KiB asked for,
    // plus one: a carrier that drips a byte just inside every timeout still ends) or the pass's deadline.
    const span = end === null ? file.size : end - start;
    const until = Math.min(
      deadline,
      Date.now() + timeoutMs * (1 + Math.ceil(Number(span) / DEFAULT_CHUNK_SIZE)),
    );
    const withTimeout = <T>(p: Promise<T>): Promise<T> => {
      const left = until + paused - Date.now(); // the caller's sink time is not the carrier's
      if (left <= 0) {
        ctl?.abort(new Error("deadline"));
        return Promise.reject(new Error("deadline"));
      }
      const why = left < timeoutMs ? "deadline" : "timeout";
      return Promise.race([
        p,
        new Promise<never>((_, reject) => {
          timer = setTimer(
            () => {
              ctl?.abort(new Error(why));
              reject(new Error(why));
            },
            Math.min(timeoutMs, left),
          );
        }),
      ]).finally(() => clearTimer(timer));
    };
    let reader: BodyReader | undefined;
    let paused = 0;
    try {
      ev.requests += 1;
      const headers: Record<string, string> =
        end === null ? {} : { range: `bytes=${start}-${end - 1n}` };
      const inBrowser = typeof (globalThis as { document?: unknown }).document !== "undefined";
      const res = await withTimeout(
        fetchImpl(url, {
          method: "GET",
          headers,
          redirect: inBrowser ? "error" : "manual",
          credentials: "omit",
          ...(ctl ? { signal: ctl.signal } : {}),
        }),
      );
      let skip = 0n;
      if (end !== null && res.status === 200) {
        // The carrier ignored Range and sends the whole body: transport says nothing, and the bound decides.
        if (start > margin)
          return att({
            status: 200,
            outcome: "RANGE_IGNORED",
            detail: `a whole body for a range at ${start}; the bound allows ${margin}`,
          });
        skip = start;
      } else if (end !== null && res.status !== 206) {
        return att({ status: res.status, outcome: "FAILED", detail: `HTTP ${res.status}` });
      } else if (end === null && res.status !== 200) {
        return att({ status: res.status, outcome: "FAILED", detail: `HTTP ${res.status}` });
      }
      if (res.status === 206) {
        const cr = res.headers.get("content-range");
        const m = cr ? /^bytes (\d+)-(\d+)\//.exec(cr) : null;
        if (cr && (!m || BigInt(m[1] as string) !== start))
          return att({ status: 206, outcome: "FAILED", detail: `Content-Range ${cr}` });
      }
      reader = (res.body as { getReader?: () => BodyReader } | undefined)?.getReader?.();
      if (!reader)
        return att({ status: res.status, outcome: "FAILED", detail: "no streaming body" });
      for (;;) {
        const next = await withTimeout(reader.read());
        if (next.done) {
          return att({
            status: res.status,
            outcome: "FAILED",
            bytesRead,
            detail: "the body ended early",
          });
        }
        let v = next.value;
        if (!v || v.length === 0) continue;
        bytesRead += v.length;
        if (skip > 0n) {
          if (BigInt(v.length) <= skip) {
            skip -= BigInt(v.length);
            continue;
          }
          v = v.subarray(Number(skip));
          skip = 0n;
        }
        const t0 = Date.now();
        const r = await take(v); // a slow sink holds the body: delivery is serialized, in order
        paused += Date.now() - t0;
        if (r === "MORE") continue;
        if (r === "DONE" && end === null) {
          // A whole read ends at the file's length only if the body ends there: one more read must say EOF, whatever
          // the framing. Bytes after the length are another file (a MISMATCH); no EOF in time is a failed attempt.
          for (let k = 0; k < 4; k++) {
            const more = await withTimeout(reader.read());
            if (more.done) return att({ status: res.status, outcome: "CHECKED", bytesRead });
            if (more.value && more.value.length > 0) {
              bytesRead += more.value.length;
              return att({
                status: res.status,
                outcome: "CHUNK_MISMATCH",
                bytesRead,
                detail: "the body goes on past the file's length",
              });
            }
          }
          return att({
            status: res.status,
            outcome: "FAILED",
            bytesRead,
            detail: "no end of body after the length",
          });
        }
        if (r === "DONE") return att({ status: res.status, outcome: "CHECKED", bytesRead });
        return att({ status: res.status, outcome: r.refuse, bytesRead, detail: r.detail });
      }
    } catch (e) {
      if (o.signal?.aborted) throw new EfsFault("ABORTED", "aborted by the caller");
      if (e instanceof Error && e.message === "deadline")
        return att({
          outcome: "OUT_OF_TIME",
          bytesRead,
          detail: "past the attempt's or the pass's deadline",
        });
      return att({
        outcome: "FAILED",
        bytesRead,
        detail: e instanceof Error ? e.message : "fetch failed",
      });
    } finally {
      clearTimer(timer);
      o.signal?.removeEventListener("abort", forward);
      await reader?.cancel().catch(() => {});
      ctl?.abort(new Error("attempt over")); // nothing more is read from this response
    }
  };

  const keep = (key: string, chunk: Uint8Array): void => {
    if (cacheMax === 0) return;
    partial.delete(key);
    partial.set(key, chunk);
    while (partial.size > cacheMax) partial.delete(partial.keys().next().value as string);
  };

  /** The proofs of chunks first..last, from the proof carriers, each folded before use. */
  const proofsFor = async (
    m: LoadedRangeManifest,
    first: number,
    last: number,
    ev: { requests: number; bytesRead: number; proofBytes: number; attempts: CarrierAttempt[] },
    o: CallOpts,
  ): Promise<
    { ok: true; proofs: TreeProof[] } | { ok: false; code: RangeRefusalCode; detail: string }
  > => {
    const mm = m.manifest;
    if (mm.shape !== "tree") return { ok: true, proofs: [] };
    const S = BigInt(proofSlotBytes(mm.chunkCount));
    let worst: { code: RangeRefusalCode; detail: string } = {
      code: "PROOF_UNAVAILABLE",
      detail: "no proof carrier answered",
    };
    for (const uri of ro.proofCarriers ?? []) {
      const proofs: TreeProof[] = [];
      let buf = new Uint8Array(0);
      const a = await rangeGet(
        uri,
        BigInt(first) * S,
        BigInt(last + 1) * S,
        "proofs",
        first,
        (v) => {
          const joined = new Uint8Array(buf.length + v.length);
          joined.set(buf);
          joined.set(v, buf.length);
          buf = joined;
          while (buf.length >= Number(S) && proofs.length < last - first + 1) {
            const i = first + proofs.length;
            const slot = checkProofSlot(buf.subarray(0, Number(S)), mm.chunkCount, i);
            if (!slot.ok) return { refuse: slot.code, detail: slot.detail };
            if (!verifyTreeChunk(mm.root, mm.chunkCount, i, slot.proof.hash, slot.proof.nodes))
              return { refuse: "PROOF_MISMATCH", detail: `proof ${i} does not fold to the root` };
            proofs.push(slot.proof);
            buf = buf.slice(Number(S));
          }
          return proofs.length === last - first + 1 ? "DONE" : "MORE";
        },
        BigInt(ro.ignoredRangeMargin ?? mm.chunkSize),
        ev,
        o,
      );
      if (a.outcome === "CHECKED") return { ok: true, proofs };
      if (a.outcome === "PROOF_MISMATCH" || a.outcome === "PROOF_MALFORMED")
        worst = { code: a.outcome, detail: a.detail ?? a.outcome };
    }
    return { ok: false, ...worst };
  };

  const rank: Record<string, number> = {
    CHUNK_OUT_OF_ORDER: 5,
    CHUNK_MISMATCH: 4,
    PROOF_MISMATCH: 4,
    OUT_OF_TIME: 3,
    RANGE_IGNORED: 2,
    FAILED: 1,
  };

  const streamRange: RangeReader["streamRange"] = async (m, range, sink, o = {}) => {
    checkFor(m);
    const mm = m.manifest;
    const ev = { requests: 0, bytesRead: 0, proofBytes: 0, attempts: [] as CarrierAttempt[] };
    const { offset } = range;
    if (offset < 0n || range.length < 0n)
      throw new EfsFault("MISUSE", "offset and length must be non-negative");
    const length =
      offset >= mm.length
        ? 0n
        : range.length > mm.length - offset
          ? mm.length - offset
          : range.length;
    const end = offset + length;
    const M = lower(m.manifestRevision) as RecordId;
    const base = { kind: "efs.experimental.rangeCheck" as const, offset, length };
    const refused = (refusal: RangeRefusalCode, r: Reason): RangeCheckResult => ({
      ...base,
      status: "REFUSED",
      refusal,
      reason: r,
      next: file.size <= maxWhole ? "WHOLE_READ" : "STOP",
      manifestRevision: M,
      evidence: ev,
    });
    const claim: RangeClaim = {
      claim: "RANGE_MATCHES_MANIFEST",
      manifestRevision: M,
      author: m.author,
      authority: m.authority,
    };
    if (conflicted.has(M))
      return refused(
        "MANIFEST_CONFLICT",
        reason("DIGEST_MISMATCH", "never", "this manifest conflicts with the file's bytes"),
      );
    if (length === 0n)
      return {
        ...base,
        status: "MATCHES_MANIFEST",
        bytes: new Uint8Array(),
        chunks: { first: 0, last: -1, fromCache: 0 },
        evidence: ev,
        ...claim,
      };
    const { first, last } = coveringChunks(mm, offset, length);
    let fromCache = 0;
    const emit = async (i: number, chunk: Uint8Array): Promise<void> => {
      const { start: cs } = chunkBounds(mm, i);
      const lo = offset > cs ? Number(offset - cs) : 0;
      const hi = Math.min(chunk.length, Number(end - cs));
      // An owned copy: the checked bytes stay private to the cache, whatever the sink does with its slice.
      await sink(cs + BigInt(lo), chunk.slice(lo, hi));
    };
    let idx = first;
    const conflictNow = (): RangeCheckResult =>
      refused(
        "MANIFEST_CONFLICT",
        reason("DIGEST_MISMATCH", "never", "this manifest conflicts with the file's bytes"),
      );
    while (idx <= last && partial.has(`${M}:${idx}`)) {
      if (conflicted.has(M)) return conflictNow();
      await emit(idx, partial.get(`${M}:${idx}`) as Uint8Array);
      fromCache++;
      idx++;
    }
    if (idx > last) {
      if (conflicted.has(M)) return conflictNow();
      return {
        ...base,
        status: "MATCHES_MANIFEST",
        bytes: new Uint8Array(),
        chunks: { first, last, fromCache },
        evidence: ev,
        ...claim,
      };
    }
    let proofs: TreeProof[] = [];
    const proofFrom = idx;
    if (mm.shape === "tree") {
      const p = await proofsFor(m, idx, last, ev, o);
      if (!p.ok)
        return refused(
          p.code,
          reason(
            p.code === "PROOF_UNAVAILABLE" ? "GATEWAY_UNAVAILABLE" : "DIGEST_MISMATCH",
            p.code === "PROOF_UNAVAILABLE" ? "transient" : "never",
            p.detail,
          ),
        );
      proofs = p.proofs;
    }
    let worst: { code: RangeRefusalCode | "FAILED"; detail: string } = {
      code: "UNAVAILABLE",
      detail: "no carrier answered",
    };
    const tried = new Set<string>(); // carriers that failed at the current chunk
    let ci = 0;
    let passUntil = Number.POSITIVE_INFINITY;
    while (idx <= last) {
      const list = ownCarriers();
      let pick = -1;
      for (let k = 0; k < list.length; k++) {
        const j = (ci + k) % list.length;
        if (!tried.has(list[j] as string)) {
          pick = j;
          break;
        }
      }
      if (pick < 0) {
        if (await moreCarriers(o)) continue;
        break;
      }
      ci = pick;
      // Another location of the same bytes: one deadline for all of them in this call, never a fresh timeout each.
      if (ci >= ownCount) {
        if (passUntil === Number.POSITIVE_INFINITY)
          passUntil = Date.now() + OTHER_LOCATIONS_TIMEOUTS * timeoutMs;
        if (Date.now() >= passUntil) {
          worst = {
            code: "OUT_OF_TIME",
            detail: `other locations stopped after ${(OTHER_LOCATIONS_TIMEOUTS * timeoutMs) / 1000} s`,
          };
          break;
        }
      }
      const uri = list[ci] as string;
      const at = idx;
      let buf = new Uint8Array(Number(chunkBounds(mm, idx).end - chunkBounds(mm, idx).start));
      let fill = 0;
      const a = await rangeGet(
        uri,
        chunkBounds(mm, idx).start,
        chunkBounds(mm, last).end,
        "chunks",
        at,
        async (v) => {
          let off = 0;
          while (off < v.length) {
            const n = Math.min(buf.length - fill, v.length - off);
            buf.set(v.subarray(off, off + n), fill);
            fill += n;
            off += n;
            if (fill < buf.length) break;
            // A whole chunk: checked before anything of it is kept or handed on.
            const check = checkChunk(
              mm,
              idx,
              buf,
              mm.shape === "tree" ? proofs[idx - proofFrom] : undefined,
            );
            if (!check.ok) return { refuse: check.code, detail: check.detail };
            // A conflict found meanwhile (checkWhole) ends this read: nothing more is kept or handed on.
            if (conflicted.has(M))
              return {
                refuse: "MANIFEST_CONFLICT",
                detail: "the manifest conflicts with the file's bytes",
              };
            const done = buf;
            keep(`${M}:${idx}`, done);
            await emit(idx, done); // the sink is awaited before the next chunk
            idx++;
            if (idx > last) return "DONE";
            const b = chunkBounds(mm, idx);
            buf = new Uint8Array(Number(b.end - b.start));
            fill = 0;
          }
          return "MORE";
        },
        BigInt(ro.ignoredRangeMargin ?? mm.chunkSize),
        ev,
        o,
        ci >= ownCount ? passUntil : Number.POSITIVE_INFINITY,
      );
      if (conflicted.has(M)) return conflictNow();
      if (a.outcome === "CHECKED") break;
      if (idx > at) tried.clear(); // progress: the next chunk starts with a clean slate
      tried.add(uri);
      if ((rank[a.outcome] ?? 0) >= (rank[worst.code] ?? 0))
        worst = { code: a.outcome, detail: `${a.carrier}: ${a.detail ?? a.outcome}` };
      ci++;
    }
    if (idx <= last) {
      const code: RangeRefusalCode = worst.code === "FAILED" ? "UNAVAILABLE" : worst.code;
      const rc =
        code === "CHUNK_MISMATCH" || code === "CHUNK_OUT_OF_ORDER" || code === "PROOF_MISMATCH"
          ? reason("DIGEST_MISMATCH", "never", worst.detail)
          : reason("GATEWAY_UNAVAILABLE", "transient", worst.detail);
      return refused(code, rc);
    }
    if (conflicted.has(M)) return conflictNow();
    return {
      ...base,
      status: "MATCHES_MANIFEST",
      bytes: new Uint8Array(),
      chunks: { first, last, fromCache },
      evidence: ev,
      ...claim,
    };
  };

  const readRange: RangeReader["readRange"] = async (m, range, o = {}) => {
    const parts: Uint8Array[] = [];
    const r = await streamRange(
      m,
      range,
      (_, b) => {
        parts.push(b);
      },
      o,
    );
    if (r.status !== "MATCHES_MANIFEST") return r;
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) {
      out.set(p, at);
      at += p.length;
    }
    return { ...r, bytes: out };
  };

  const checkWhole: RangeReader["checkWhole"] = async (m, o = {}) => {
    checkFor(m);
    const mm = m.manifest;
    const M = lower(m.manifestRevision) as RecordId;
    const ev = { requests: 0, bytesRead: 0, proofBytes: 0, attempts: [] as CarrierAttempt[] };
    const out = (
      claim: WholeCheckResult["claim"],
      agreement: WholeCheckResult["manifest"]["agreement"],
      carrier?: string,
    ): WholeCheckResult => ({
      kind: "efs.experimental.wholeCheck",
      claim,
      manifest: { manifestRevision: M, author: m.author, agreement },
      ...(carrier ? { carrier } : {}),
      evidence: ev,
    });
    if (file.size > maxWhole) return out("TOO_LARGE", "NOT_CHECKED");
    let sawMismatch = false;
    let sawConflict = false;
    let passUntil = Number.POSITIVE_INFINITY;
    for (let ci = 0; ; ci++) {
      const list = ownCarriers();
      if (ci >= list.length && !(await moreCarriers(o))) break;
      const uri = list[ci];
      if (uri === undefined) break;
      if (ci >= ownCount) {
        if (passUntil === Number.POSITIVE_INFINITY)
          passUntil = Date.now() + OTHER_LOCATIONS_TIMEOUTS * timeoutMs;
        if (Date.now() >= passUntil) break; // UNAVAILABLE; the attempts say OUT_OF_TIME
      }
      const whole = sha256Hasher.create();
      const hashes: Uint8Array[] = [];
      let chunk = sha256Hasher.create();
      let inChunk = 0;
      let total = 0n;
      const a = await rangeGet(
        uri,
        0n,
        null,
        "whole",
        0,
        (v) => {
          if (total + BigInt(v.length) > file.size)
            return { refuse: "CHUNK_MISMATCH", detail: "longer than the file" };
          total += BigInt(v.length);
          whole.update(v);
          for (let off = 0; off < v.length; ) {
            const n = Math.min(mm.chunkSize - inChunk, v.length - off);
            chunk.update(v.subarray(off, off + n));
            inChunk += n;
            off += n;
            if (inChunk === mm.chunkSize) {
              hashes.push(chunk.digest());
              chunk = sha256Hasher.create();
              inChunk = 0;
            }
          }
          if (total === file.size) {
            if (inChunk > 0) hashes.push(chunk.digest());
            return "DONE";
          }
          return "MORE";
        },
        0n,
        ev,
        o,
        ci >= ownCount ? passUntil : Number.POSITIVE_INFINITY,
      );
      if (a.outcome !== "CHECKED") {
        if (a.outcome === "CHUNK_MISMATCH") sawMismatch = true;
        continue;
      }
      // Both commitments from the same complete ordered bytes.
      const digest = bytesToHex(whole.digest());
      const shaOk = digest === lower(file.sha256);
      const agrees = commitmentAgrees(mm, hashes);
      if (shaOk) {
        if (agrees) return out("WHOLE_FILE_MATCHES_SHA256", "AGREES", a.carrier);
        conflicted.add(M);
        found.push({
          manifestRevision: M,
          author: m.author,
          kind: "COMMITMENT_DIFFERS",
          carrier: a.carrier,
          sha256: digest,
        });
        return out("WHOLE_FILE_MATCHES_SHA256", "CONFLICT", a.carrier);
      }
      sawMismatch = true;
      if (agrees) {
        sawConflict = true;
        conflicted.add(M);
        found.push({
          manifestRevision: M,
          author: m.author,
          kind: "OTHER_BYTES",
          carrier: a.carrier,
          sha256: digest,
        });
      }
    }
    return out(
      sawMismatch ? "WHOLE_FILE_MISMATCH" : "UNAVAILABLE",
      sawConflict ? "CONFLICT" : "NOT_CHECKED",
    );
  };

  return {
    readRange,
    streamRange,
    checkWhole,
    conflicts: () => [...found],
    cachedChunks: () => partial.size,
  };
}
