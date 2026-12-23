// SPDX-License-Identifier: MIT
// Read ledger records at one basis and check each body against its content-addressed id. An endpoint that returns
// a body whose recordId(type, body) differs from the id asked for is lying or broken: the read fails over.
import { decodeFunctionResult, encodeAbiParameters, encodeFunctionData, keccak256 } from "viem";
import { type ByteStore, cacheGet, cachePut } from "../cache/stores.js";
import { callsAt, getBlock } from "../chain/basis.js";
import type { Session, Step } from "../chain/pool.js";
import type { RpcOutcome } from "../chain/rpc.js";
import { reason } from "../core/errors.js";
import { bytesToHex, type Hex, hexToBytes, lower, ZERO_WORD } from "../core/hex.js";
import type { DeploymentInfo } from "../deployment/manifest.js";
import { ledgerReadsAbi } from "../generated/abis.js";
import { recordId } from "../protocol/keys.js";
import { type ChainStatus, chainStatus } from "../protocol/status.js";

export interface LedgerRecord {
  id: Hex;
  status: ChainStatus | "TRANSPORT_FAULT" | "UNRECOGNIZED";
  typeId: Hex;
  length: number;
  /** Absent when the record came from the verified record cache (only its type and body are content-addressed). */
  firstAdmission?: bigint;
  /** Present when status is PRESENT; already checked against the id. */
  body?: Uint8Array;
}

type RecordOut = readonly [
  number,
  {
    typeId: Hex;
    firstAdmission: bigint;
    length: number;
    occurrences: bigint;
    carrierKind: number;
    word0: Hex;
  },
  Hex,
  unknown,
];

const BATCH = 16;

/**
 * Where verified record bodies are kept, and how they are keyed. `scope` gives the words mixed into the key:
 * - none (`[]`): the client's own in-memory store, keyed by (chain id, ledger, id).
 * - the hash of the block at the deployment's genesis.blockNumber: a store the app supplied (it may persist across a
 *   reset of a dev chain, which keeps its chain id and deterministic ledger address), so another chain's records never
 *   answer here (an incomplete upload must stay visible).
 * - undefined: no store for this read (that hash could not be read yet).
 * `reset` (from efs.resetReadFloor) starts a new epoch on this client: a word drawn at random joins the key, so no
 * entry from before the reset is read on this client again, and the genesis-block hash is read again.
 */
export interface RecordCache {
  store: ByteStore;
  scope(s: Session): Promise<readonly Hex[] | undefined>;
  reset(): void;
}

/** A fresh word for this client's epoch after a reset: it need only differ from every earlier one, never be secret. */
let epochs = 0;
const epochWord = (): Hex => {
  const c = (globalThis as { crypto?: { getRandomValues(a: Uint8Array): Uint8Array } }).crypto;
  const b = new Uint8Array(32);
  if (c) c.getRandomValues(b);
  else for (let i = 0; i < b.length; i++) b[i] = Math.floor(Math.random() * 256);
  epochs += 1;
  return keccak256(
    encodeAbiParameters(
      [{ type: "bytes32" }, { type: "uint256" }],
      [bytesToHex(b), BigInt(epochs)],
    ),
  );
};

/** The client's own in-memory record cache. */
export function ownRecordCache(store: ByteStore): RecordCache {
  let epoch: Hex | undefined;
  return {
    store,
    scope: async () => (epoch ? [epoch] : []),
    reset: () => {
      epoch = epochWord();
    },
  };
}

/**
 * A record cache in a store the app supplied, keyed by the hash of the block at `genesisBlock`. The hash is read once
 * per client, and again after a reset (a failed read is tried again on the next read; meanwhile that read uses no
 * store).
 */
export function chainScopedRecordCache(store: ByteStore, genesisBlock: bigint): RecordCache {
  let hash: Promise<Hex | undefined> | undefined;
  let epoch: Hex | undefined;
  return {
    store,
    scope: async (s) => {
      if (!hash) {
        const read = getBlock(s, genesisBlock).then(
          (b) => (b.ok ? lower(b.value.hash) : undefined),
          () => undefined,
        );
        hash = read;
        void read.then((h) => {
          if (h === undefined && hash === read) hash = undefined;
        });
      }
      const h = await hash;
      return h === undefined ? undefined : epoch ? [h, epoch] : [h];
    },
    reset: () => {
      hash = undefined;
      epoch = epochWord();
    },
  };
}

/**
 * The cache key of a record on one ledger. Scoped to the chain and ledger (and to the `scope` words: the chain's
 * genesis-block hash in a store the app supplied, this client's epoch after a reset), so an entry is only ever a
 * record this ledger itself returned as PRESENT (and records are never removed): a body cached from another
 * deployment can never make a file read here when this ledger lacks its records.
 */
const recordKey = (d: DeploymentInfo, id: Hex, scope: readonly Hex[]): Hex =>
  keccak256(
    encodeAbiParameters(
      [
        { type: "uint256" },
        { type: "address" },
        ...scope.map(() => ({ type: "bytes32" as const })),
        { type: "bytes32" },
      ],
      [BigInt(d.chainId), d.ledger, ...scope, id],
    ),
  );

/**
 * A present record's cache entry: typeId (32 bytes) ‖ body. The record id commits to both, so an entry is checked
 * with one hash when it is read and a tampered entry is a miss.
 */
async function fromCache(
  cache: ByteStore | undefined,
  d: DeploymentInfo,
  id: Hex,
  scope: readonly Hex[],
): Promise<LedgerRecord | undefined> {
  if (!cache) return undefined;
  const raw = await cacheGet(() => cache.get(recordKey(d, id, scope)));
  if (!raw || raw.length < 32) return undefined;
  const typeId = bytesToHex(raw.subarray(0, 32));
  const body = raw.slice(32);
  if (recordId(typeId, body) !== lower(id)) return undefined;
  return { id: lower(id), status: "PRESENT", typeId, length: body.length, body };
}

/** Keep a present record (fromCache's entry); a store that can't is no failure. */
async function toCache(
  cache: ByteStore | undefined,
  d: DeploymentInfo,
  rec: LedgerRecord,
  scope: readonly Hex[],
): Promise<void> {
  const { body } = rec;
  if (!cache || !body) return;
  const entry = new Uint8Array(32 + body.length);
  entry.set(hexToBytes(rec.typeId), 0);
  entry.set(body, 32);
  await cachePut(() => cache.put(recordKey(d, rec.id, scope), entry));
}

/**
 * @internal Records each on its own: one that can't be read says why, and takes no other with it. `send` makes the
 * calls (an outcome for each, in order); what the cache holds isn't asked for.
 */
export async function readRecordsApart(
  s: Session,
  d: DeploymentInfo,
  ids: readonly Hex[],
  records: RecordCache | undefined,
  send: (calls: readonly { to: Hex; data: Hex }[]) => Promise<RpcOutcome[]>,
): Promise<Step<LedgerRecord>[]> {
  const scope = records ? await records.scope(s) : undefined;
  const cache = scope === undefined ? undefined : records?.store;
  const key: readonly Hex[] = scope ?? [];
  const out = await Promise.all(ids.map((id) => fromCache(cache, d, id, key)));
  const misses = ids.filter((_, i) => !out[i]);
  const got = misses.length ? await send(misses.map((id) => recordCall(d, id))) : [];
  const read: Step<LedgerRecord>[] = [];
  for (const [i, id] of misses.entries()) {
    const r = decodeRecord(lower(id), got[i]);
    if (r.ok) await toCache(cache, d, r.value, key);
    read.push(r);
  }
  let k = 0;
  return out.map((hit) => (hit ? { ok: true, value: hit } : (read[k++] as Step<LedgerRecord>)));
}

export async function readRecords(
  s: Session,
  d: DeploymentInfo,
  blockHash: Hex,
  ids: readonly Hex[],
  records?: RecordCache,
): Promise<Step<LedgerRecord[]>> {
  const scope = records ? await records.scope(s) : undefined;
  const cache = scope === undefined ? undefined : records?.store;
  const key: readonly Hex[] = scope ?? [];
  const found = new Map<string, LedgerRecord>();
  for (const id of ids) {
    const hit = await fromCache(cache, d, id, key);
    if (hit) found.set(hit.id, hit);
  }
  const misses = ids.filter((id) => !found.has(lower(id)));
  const out: LedgerRecord[] = [];
  for (let i = 0; i < misses.length; i += BATCH) {
    const slice = misses.slice(i, i + BATCH);
    const results = await callsAt(
      s,
      blockHash,
      slice.map((id) => recordCall(d, id)),
    );
    for (let j = 0; j < slice.length; j++) {
      const id = lower(slice[j] as Hex);
      const got = decodeRecord(id, results[j]);
      if (!got.ok) return got;
      const rec = got.value;
      await toCache(cache, d, rec, key);
      found.set(id, rec);
    }
  }
  // Answer in the order asked for, cache hits and fresh reads alike.
  for (const id of ids) out.push(found.get(lower(id)) as LedgerRecord);
  return { ok: true, value: out };
}

/** @internal The LedgerReads.record call for one id, to batch with other reads at one basis. */
export const recordCall = (d: DeploymentInfo, id: Hex): { to: Hex; data: Hex } => ({
  to: d.readers.ledgerReads as Hex,
  data: encodeFunctionData({ abi: ledgerReadsAbi, functionName: "record", args: [d.ledger, id] }),
});

/**
 * @internal Decode one record() reply for `id`: a PRESENT record's body must hash, with its own typeId, to the id
 * (the type and body are then both verified), else the read fails over. Never a value from an unchecked reply.
 */
export function decodeRecord(id: Hex, res: RpcOutcome | undefined): Step<LedgerRecord> {
  if (!res?.ok)
    return {
      ok: false,
      retryElsewhere: true,
      reason: res ? res.reason : reason("RPC_UNAVAILABLE", "transient"),
    };
  let decoded: RecordOut;
  try {
    decoded = decodeFunctionResult({
      abi: ledgerReadsAbi,
      functionName: "record",
      data: res.result as Hex,
    }) as unknown as RecordOut;
  } catch {
    return {
      ok: false,
      retryElsewhere: true,
      reason: reason("RPC_ERROR", "transient", "record() did not decode"),
    };
  }
  const [st, h, body] = decoded;
  const status = chainStatus(st);
  // LedgerReads._header returns a zero header and record() never reads a body for an absent id.
  if (
    status === "ABSENT_PROVEN" &&
    (body !== "0x" ||
      h.typeId !== ZERO_WORD ||
      h.firstAdmission !== 0n ||
      h.length !== 0 ||
      h.occurrences !== 0n ||
      h.carrierKind !== 0 ||
      h.word0 !== ZERO_WORD)
  )
    return {
      ok: false,
      retryElsewhere: true,
      reason: reason("RPC_ERROR", "transient", "an absent record has a header or body"),
    };
  const rec: LedgerRecord = {
    id: lower(id),
    status,
    typeId: lower(h.typeId),
    length: Number(h.length),
    firstAdmission: BigInt(h.firstAdmission),
  };
  if (status === "PRESENT") {
    const bytes = hexToBytes(body);
    if (recordId(h.typeId, bytes) !== lower(id))
      return {
        ok: false,
        retryElsewhere: true,
        reason: reason(
          "DIGEST_MISMATCH",
          "transient",
          `endpoint returned a body that does not hash to record ${lower(id)}`,
        ),
      };
    rec.body = bytes;
  }
  return { ok: true, value: rec };
}
