// SPDX-License-Identifier: MIT
// readRecords: records of any Type by id, at one block, as the ledger serves them (layer 1, the DATA layer: no Files,
// tag or folder meaning). Each record's body is checked against its id (recordId(type, body)), so neither its Type nor
// its bytes can be forged; its typed references are the body's leading words, as many as its Type declares (the
// registry's refTypes, read at the same block). A record has no author: two authors who publish the same bytes of the
// same Type publish one record, so the read names none (who stated it is a statement read, not a record read).
import { decodeFunctionResult } from "viem";
import { type CallRequest, callsAt, callsPerBatch, type PinRef } from "../chain/basis.js";
import { type Basis, onEndpoint, type Session, type Step } from "../chain/pool.js";
import type { RpcOutcome } from "../chain/rpc.js";
import type { Efs } from "../client.js";
import { recordCall } from "../content/records.js";
import { type CallOpts, misuse, type Reason, reason } from "../core/errors.js";
import {
  type Address,
  bytesToHex,
  type Hex,
  hexToBytes,
  lower,
  type RecordId,
  type TypeId,
} from "../core/hex.js";
import type { Evidence } from "../files/bytes.js";
import { ledgerReadsAbi } from "../generated/abis.js";
import { recordId } from "../protocol/keys.js";
import { chainStatus } from "../protocol/status.js";
import {
  decodeRegistry,
  decodeTypeFacts,
  registryCall,
  type TypeFacts,
  typeCalls,
} from "./registry.js";

/** One record as readRecords read it: present, with its Type, bytes and references, or proven absent at the block. */
export type RecordRow =
  | {
      id: RecordId;
      status: "PRESENT";
      typeId: TypeId;
      /** The whole body, checked against the id. */
      body: Uint8Array;
      /**
       * The typed references: the body's first words, as many as the Type declares (refTypes), each a record id the
       * chain checked to exist, with its declared Type, when the record was admitted. Empty for a Type with none.
       */
      refs: readonly RecordId[];
      /** The body after the references (the whole body for a Type with none). */
      data: Uint8Array;
      /** The ledger's header (RecordHeader) as it serves it: the first admission that published the record, the body's
       * length, how many PUBLISH or REUSE admissions named it, and how its body is stored. */
      firstAdmission: bigint;
      length: number;
      occurrences: bigint;
      carrierKind: number;
    }
  /** No record has this id at the block read (it may be published later): never "unknown". */
  | { id: RecordId; status: "ABSENT_PROVEN" };

export type RecordsRead =
  | {
      kind: "efs.records";
      status: "PRESENT";
      /** One row per id asked for, in that order (a repeated id is read once and answered at each place). */
      records: readonly RecordRow[];
      basis: Basis;
      evidence: Evidence;
    }
  | {
      kind: "efs.records";
      /** Nothing was decided: no endpoint gave replies this SDK accepts, or the deployment isn't verified. */
      status: "UNKNOWN";
      reason: Reason;
      basis?: Basis;
      evidence: Evidence;
    };

type RawRecord = {
  status: number;
  typeId: Hex;
  firstAdmission: bigint;
  length: number;
  occurrences: bigint;
  carrierKind: number;
  body: Hex;
};
const fault = (detail: string): Step<never> => ({
  ok: false,
  retryElsewhere: true,
  reason: reason("RPC_ERROR", "transient", detail),
});
const failed = (out: RpcOutcome | undefined): Step<never> => ({
  ok: false,
  retryElsewhere: true,
  reason: out && !out.ok ? out.reason : reason("RPC_UNAVAILABLE", "transient"),
});

/** @internal eth_call `calls` at one block, in the endpoint's batches. */
export async function batched(
  s: Session,
  blockHash: PinRef,
  calls: readonly CallRequest[],
): Promise<RpcOutcome[]> {
  const size = callsPerBatch(s); // one guarded batch each (chain/basis.ts)
  const outs: RpcOutcome[] = [];
  for (let i = 0; i < calls.length; i += size)
    outs.push(...(await callsAt(s, blockHash, calls.slice(i, i + size))));
  return outs;
}

/** @internal One record() reply, decoded and checked: a present body hashes, with its Type, to the id. */
export function decodeRecordRow(id: Hex, out: RpcOutcome | undefined): Step<RawRecord | null> {
  if (!out?.ok) return failed(out);
  let st: number;
  let h: Omit<RawRecord, "status" | "body">;
  let body: Hex;
  try {
    [st, h, body] = decodeFunctionResult({
      abi: ledgerReadsAbi,
      functionName: "record",
      data: out.result as Hex,
    }) as unknown as [number, Omit<RawRecord, "status" | "body">, Hex];
  } catch {
    return fault("record() did not decode");
  }
  const cs = chainStatus(st);
  if (cs === "ABSENT_PROVEN") return { ok: true, value: null };
  if (cs !== "PRESENT")
    return {
      ok: false,
      retryElsewhere: true,
      reason: reason("NOT_YET_DECIDABLE", "transient", `record() answered ${cs}`),
    };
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
  if (Number(h.length) !== bytes.length) return fault("record() (a length its body contradicts)");
  return {
    ok: true,
    value: {
      status: st,
      typeId: lower(h.typeId),
      firstAdmission: BigInt(h.firstAdmission),
      length: Number(h.length),
      occurrences: BigInt(h.occurrences),
      carrierKind: Number(h.carrierKind),
      body,
    },
  };
}

/** @internal Read the facts of each Type at the block: the ledger's registry, then typeInfo and refTypes. */
export async function typeFactsAt(
  s: Session,
  blockHash: Hex,
  efs: Efs,
  types: readonly Hex[],
  registry?: Address,
): Promise<Step<Map<string, TypeFacts>>> {
  const out = new Map<string, TypeFacts>();
  if (types.length === 0) return { ok: true, value: out };
  let reg = registry;
  if (!reg) {
    const [r] = await callsAt(s, blockHash, [registryCall(efs.deployment)]);
    const got = decodeRegistry(r);
    if (!got.ok) return got;
    reg = got.value;
  }
  const calls = types.flatMap((t) => typeCalls(reg as Address, t));
  const outs = await batched(s, blockHash, calls);
  for (const [i, t] of types.entries()) {
    const f = decodeTypeFacts(outs[2 * i], outs[2 * i + 1], t);
    if (!f.ok) return f;
    out.set(lower(t), f.value);
  }
  return { ok: true, value: out };
}

const isWord = (x: unknown): x is Hex => typeof x === "string" && /^0x[0-9a-fA-F]{64}$/.test(x);

/**
 * Read records of any Type by id, at one block: each one PRESENT (its Type, body, typed references and the ledger's
 * header) or ABSENT_PROVEN, in the order asked. Every body is checked against its id, so an endpoint can't change a
 * record's Type or bytes; a reply that is neither present nor absent, or that contradicts itself, fails over, and the
 * read is UNKNOWN when no endpoint gives one this SDK accepts. Absent is never a failed read. The reads go in the
 * endpoint's batches: one record() call per distinct id, then the registry's facts for each distinct Type found (one
 * more round trip). A record names no author: the same bytes of the same Type are one record whoever published them.
 *
 * MISUSE (thrown): no ids, or an id that is not 32 bytes of hex.
 */
export async function readRecords(
  efs: Efs,
  ids: readonly Hex[],
  o: CallOpts = {},
): Promise<RecordsRead> {
  if (!Array.isArray(ids) || ids.length === 0) throw misuse("readRecords needs at least one id");
  ids.forEach((id, i) => {
    if (!isWord(id)) throw misuse(`id ${i} is not 32 bytes of hex`, { index: i });
  });
  const unique = [...new Set(ids.map((x) => lower(x)))];
  const pin = await efs.at("latest", o);
  if (pin.status !== "VERIFIED")
    return {
      kind: "efs.records",
      status: "UNKNOWN",
      reason: pin.status === "UNKNOWN" ? pin.reason : reason("NOT_VERIFIED_DEPLOYMENT", "never"),
      evidence: pin.evidence,
    };
  const basis = pin.basis;
  const d = efs.deployment;
  let requests = 0;
  const r = await onEndpoint<Map<string, RecordRow>>(
    efs._internal.pool,
    async (s) => {
      // the registry's address rides with the first record reads
      const calls: CallRequest[] = [registryCall(d), ...unique.map((id) => recordCall(d, id))];
      requests += calls.length;
      const outs = await batched(s, basis, calls);
      const reg = decodeRegistry(outs[0]);
      if (!reg.ok) return reg;
      const raw = new Map<string, RawRecord | null>();
      for (const [i, id] of unique.entries()) {
        const got = decodeRecordRow(id, outs[i + 1]);
        if (!got.ok) return got;
        raw.set(id, got.value);
      }
      const types = [
        ...new Set([...raw.values()].flatMap((x) => (x ? [x.typeId as string] : []))),
      ] as Hex[];
      requests += types.length * 2;
      const facts = await typeFactsAt(s, basis.blockHash, efs, types, reg.value);
      if (!facts.ok) return facts;
      const rows = new Map<string, RecordRow>();
      for (const id of unique) {
        const x = raw.get(id);
        if (!x) {
          rows.set(id, { id: id as RecordId, status: "ABSENT_PROVEN" });
          continue;
        }
        const f = facts.value.get(x.typeId);
        // A present record's Type is registered, and its body holds its references (the chain admitted it so).
        if (!f?.registered) return fault("a present record's Type is not registered");
        const bytes = hexToBytes(x.body);
        const n = f.refTypes.length;
        if (bytes.length < n * 32) return fault("a record shorter than its Type's references");
        const refs: RecordId[] = [];
        for (let k = 0; k < n; k++)
          refs.push(lower(bytesToHex(bytes.subarray(k * 32, (k + 1) * 32))) as RecordId);
        rows.set(id, {
          id: id as RecordId,
          status: "PRESENT",
          typeId: x.typeId as TypeId,
          body: bytes,
          refs,
          data: bytes.slice(n * 32),
          firstAdmission: x.firstAdmission,
          length: x.length,
          occurrences: x.occurrences,
          carrierKind: x.carrierKind,
        });
      }
      return { ok: true, value: rows };
    },
    o,
  );
  const evidence: Evidence = {
    attempts: [...pin.evidence.attempts, ...r.attempts],
    requests: pin.evidence.requests + requests,
  };
  if (!r.ok) return { kind: "efs.records", status: "UNKNOWN", reason: r.reason, basis, evidence };
  return {
    kind: "efs.records",
    status: "PRESENT",
    records: ids.map((id) => r.value.get(lower(id)) as RecordRow),
    basis,
    evidence,
  };
}
