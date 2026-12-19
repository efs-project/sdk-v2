// SPDX-License-Identifier: MIT
// planPublishRecords: publish records of any Type (layer 1, the DATA layer), typed and checked before anything is
// signed. A record is (Type, body); its typed references are the body's leading words, as many as its Type declares,
// each an existing record of the declared Type (LedgerIngress._resolveRefs). The planner reads, at one block, whether
// each Type is registered and what its references must be, whether each reference and each record already exists, and
// refuses what the chain would refuse, by record. What only the Type's own rule can say (its acceptor) is asked by
// simulating each part from the writer's account (eth_estimateGas): a body the rule refuses is a typed refusal
// (RULE_REFUSED, with the decoded revert), never a send that reverts. Parts by the planning rule, in order, so a record
// may reference one published earlier in the same save.

import { decodeFunctionResult, encodeFunctionData, keccak256 } from "viem";
import type { AdvisoryWriter, DiscardAdvisory } from "../actions/advisory.js";
import { planGasLimit } from "../actions/gaslimit.js";
import type { GuardMode } from "../actions/guard.js";
import { planPublication } from "../actions/plan.js";
import { estimate } from "../actions/send.js";
import type { SequencePartInput } from "../actions/sequence.js";
import {
  atomicApprovals,
  batchGasOf,
  type PlannedAction,
  splitPublications,
  txGasCapOf,
} from "../actions/split.js";
import type { ActionData, EffectView } from "../actions/types.js";
import type { CallRequest } from "../chain/basis.js";
import { type Basis, onEndpoint, type Step } from "../chain/pool.js";
import type { Efs } from "../client.js";
import { type CallOpts, misuse, type Reason, type RevertInfo, reason } from "../core/errors.js";
import {
  type Address,
  bytesToHex,
  type Hex,
  hexToBytes,
  lower,
  type PrincipalId,
  type RecordId,
  type TypeId,
} from "../core/hex.js";
import { guardingOf } from "../files/guardheads.js";
import { checkedGasSetup, type GasOpts } from "../files/plan.js";
import { ledgerViewsAbi } from "../generated/abis.js";
import { ACTION } from "../generated/constants.js";
import { recordId } from "../protocol/keys.js";
import { chainStatus } from "../protocol/status.js";
import { batched, typeFactsAt } from "./read.js";
import { ANY, decodeRegistry, isSentinel, registryCall, SELF, type TypeFacts } from "./registry.js";

/** One record to publish: its Type, its typed references (the body's leading words) and the rest of its body. */
export interface RecordInput {
  /** Any registered Type. */
  typeId: Hex;
  /**
   * The typed references, as many as the Type declares (refTypes), in order: each an existing record of the declared
   * Type, or one published earlier in this save. They are the body's first words. Default: none.
   */
  refs?: readonly Hex[];
  /** The body after the references (bytes, or hex). Default: empty. */
  data?: Uint8Array | Hex;
}

export interface PublishRecordsInput {
  /** Published in this order (a record may reference one before it). */
  records: readonly RecordInput[];
}

export interface PublishRecordsOpts extends CallOpts, GasOpts {
  /** Refuse (TOO_LARGE) rather than plan more parts than this. Default 64. */
  maxParts?: number;
  /** Each part's deadline, in seconds from the block it is planned at (default 15 minutes). */
  deadlineSeconds?: number;
  /**
   * Ask each Type's own rule before anything is signed: each part is simulated from the writer's account (one
   * eth_estimateGas, after reading its next nonce). Default true. A part that references a record an earlier part of
   * this save publishes can't be simulated before that part lands, and is not (`review.gas.simulated` says null).
   */
  simulate?: boolean;
}

export type RecordRefusalCode =
  /** No Type is registered with this id: no record of it can be published. */
  | "TYPE_UNKNOWN"
  /** The number of references is not the number the Type declares (`refCount`). */
  | "REF_COUNT"
  /** Reference `ref` names no record, here or earlier in this save. */
  | "REF_ABSENT"
  /** Reference `ref` is a record of another Type than the Type declares (`wantType`, `haveType`). */
  | "REF_TYPE"
  /** Reference `ref` is a word the chain never takes as a reference (below 2^16), or the Type declares a reserved one. */
  | "REF_REFUSED"
  /** The body is over the Realm's limit for one record (`limit`). */
  | "BODY_TOO_LARGE"
  /** The Type's own rule (its acceptor, or the Realm's policy for it) refused the body: `revert` says with what. */
  | "RULE_REFUSED"
  /** The kernel refused the body itself (E_BODY: `revert` has its code). */
  | "BODY_REFUSED";

export interface RecordRefusal {
  index: number;
  code: RecordRefusalCode;
  /** The record as it would be: its Type and id. */
  record: { typeId: TypeId; id: RecordId };
  /** REF_ABSENT, REF_TYPE, REF_REFUSED: which reference (0-based). */
  ref?: number;
  /** REF_COUNT: how many references the Type declares. */
  refCount?: number;
  /** REF_TYPE: the Type the reference must have, and the Type it has. */
  wantType?: Hex;
  haveType?: Hex;
  /** BODY_TOO_LARGE: the Realm's per-record limit, in bytes. */
  limit?: number;
  /** Set when the simulation found it: the decoded revert (E_REJECTED, E_POLICY_REJECTED, E_REF, E_BODY …). */
  revert?: RevertInfo;
}

export interface PublishRecordReview {
  index: number;
  typeId: TypeId;
  /** The record's id: recordId(typeId, body). The same bytes of the same Type are one record, whoever publishes them. */
  id: RecordId;
  /** The body's length in bytes, references included. */
  bytes: number;
  refs: readonly RecordId[];
  /**
   * The record already exists (someone published these bytes of this Type before): publishing it again adds this
   * writer's admission and stores nothing (priced as an existing record).
   */
  exists: boolean;
}

export interface PublishRecordsReview {
  kind: "efs.publishRecordsReview";
  author: PrincipalId;
  records: readonly PublishRecordReview[];
  parts: number;
  prompts: { sequential: number; atomicBatch: number };
  gas: {
    /** The gas model's figure per part (the planning rule's). */
    perPart: readonly number[];
    schedule: string;
    /**
     * Whether the model knows every Type here. False for another app's Type: its records are priced at the model's
     * dearest record shape and references, and its rule's own gas is in no model; `simulated` is then the figure.
     */
    modelled: boolean;
    /** Each part's eth_estimateGas from the simulation (null: not simulated). The send estimates again. */
    simulated: readonly (bigint | null)[];
  };
}

export type PublishRecordsResult =
  | {
      kind: "efs.publishRecordsPlan";
      status: "PLANNED";
      parts: SequencePartInput[];
      review: PublishRecordsReview;
      basis: Basis;
      /**
       * This journal's discarded-attempt advisory for the writer's account, read last (writer.discardAdvisory): outside
       * the parts, which no advisory changes. Show its line above the save while `active` is not empty, and hand it to
       * runSequence as `reviewedAdvisory`.
       */
      advisory: DiscardAdvisory;
    }
  | {
      kind: "efs.publishRecordsPlan";
      status: "REFUSED";
      refused: readonly RecordRefusal[];
      basis: Basis;
    }
  /**
   * Too large to plan: more parts than `maxParts` (LIMIT_EXCEEDED, `reason.parts`), or a part whose simulation needs
   * more gas than one transaction may ask for (OVER_TX_GAS_CAP, `reason.gas`; `part` is its 0-based index).
   */
  | { kind: "efs.publishRecordsPlan"; status: "TOO_LARGE"; reason: Reason; part?: number }
  /** The chain could not be read (or answered something this SDK does not accept): nothing was decided. */
  | { kind: "efs.publishRecordsPlan"; status: "UNKNOWN"; reason: Reason; basis?: Basis };

const ZERO = `0x${"0".repeat(64)}` as Hex;
const isWord = (x: unknown): x is Hex => typeof x === "string" && /^0x[0-9a-fA-F]{64}$/.test(x);
/** The most ids one records() call takes (Limits.maxReadIds; the SDK requires at least 64). */
const READ_IDS = 64;

/** @internal The PUBLISH of one record (EfsNative.publishAction). */
export const publishRecordAction = (typeId: Hex, body: Hex): ActionData => ({
  kind: ACTION.PUBLISH,
  typeId: lower(typeId),
  bodyHashOrRecordId: keccak256(body),
  purpose: ZERO,
  subject: ZERO,
  role: ZERO,
  target: ZERO,
  expectedRevision: 0n,
  saltOrStrength: ZERO,
});

/**
 * @internal The refusal a simulated revert names, for the record at `index`, or null when it is not one of a record's
 * own (then the plan is UNKNOWN with the revert in its reason).
 */
export function refusalOfRevert(
  rev: RevertInfo,
  index: number,
  record: RecordRefusal["record"],
): RecordRefusal | null {
  const base = { index, record, revert: rev };
  const arg = (i: number): number | undefined => {
    const v = rev.args?.[i];
    return typeof v === "number" || typeof v === "bigint" ? Number(v) : undefined;
  };
  switch (rev.error) {
    case "E_REJECTED":
    case "E_POLICY_REJECTED":
      return { ...base, code: "RULE_REFUSED" };
    case "E_UNKNOWN_TYPE":
      return { ...base, code: "TYPE_UNKNOWN" };
    case "E_BODY":
      return arg(1) === 1 ? { ...base, code: "BODY_TOO_LARGE" } : { ...base, code: "BODY_REFUSED" };
    case "E_REF": {
      const ref = arg(1);
      const code = arg(2);
      const at = ref !== undefined ? { ref } : {};
      if (code === 1) return { ...base, ...at, code: "REF_ABSENT" };
      if (code === 2) return { ...base, ...at, code: "REF_TYPE" };
      return { ...base, ...at, code: "REF_REFUSED" };
    }
    default:
      return null;
  }
}

/**
 * @internal What the kernel would refuse of each record (LedgerIngress: E_UNKNOWN_TYPE, E_BODY 1, E_REF), from the
 * facts read at one block: `present` maps each existing record to its Type; a record earlier in the list counts as
 * present for those after it. Only the first refusal of each record is named.
 */
export function refusalsOf(
  recs: readonly { typeId: TypeId; id: RecordId; refs: readonly RecordId[]; length: number }[],
  present: ReadonlyMap<string, Hex>,
  facts: ReadonlyMap<string, TypeFacts>,
  maxBody: number,
): RecordRefusal[] {
  const refused: RecordRefusal[] = [];
  const earlier = new Map<string, Hex>(); // records this save publishes before the one checked, by id → Type
  for (const [i, x] of recs.entries()) {
    const record = { typeId: x.typeId, id: x.id };
    const f = facts.get(x.typeId);
    const at = refused.length;
    if (!f?.registered) refused.push({ index: i, code: "TYPE_UNKNOWN", record });
    else if (x.length > maxBody)
      refused.push({ index: i, code: "BODY_TOO_LARGE", record, limit: maxBody });
    else if (x.refs.length !== f.refTypes.length)
      refused.push({ index: i, code: "REF_COUNT", record, refCount: f.refTypes.length });
    else
      for (const [k, ref] of x.refs.entries()) {
        let want = (f.refTypes[k] ?? ANY) as Hex;
        if (want === SELF) want = x.typeId;
        if (isSentinel(ref) || (want !== ANY && isSentinel(want))) {
          refused.push({ index: i, code: "REF_REFUSED", record, ref: k });
          break;
        }
        const have = present.get(ref) ?? earlier.get(ref);
        if (have === undefined) {
          refused.push({ index: i, code: "REF_ABSENT", record, ref: k });
          break;
        }
        if (want !== ANY && have !== want) {
          refused.push({
            index: i,
            code: "REF_TYPE",
            record,
            ref: k,
            wantType: want,
            haveType: have,
          });
          break;
        }
      }
    if (refused.length === at) earlier.set(x.id, x.typeId);
  }
  return refused;
}

/** The leaf a per-leaf revert names (its first argument), when it names one. */
const leafOf = (rev: RevertInfo): number | null => {
  const v = rev.args?.[0];
  if (
    rev.error !== undefined &&
    ["E_REJECTED", "E_POLICY_REJECTED", "E_UNKNOWN_TYPE", "E_BODY", "E_REF"].includes(rev.error) &&
    (typeof v === "number" || typeof v === "bigint")
  )
    return Number(v);
  return null;
};

/**
 * Plan publishing records of any Type: each record's Type registered, its references as many as the Type declares and
 * each an existing record of the declared Type (or one earlier in this save), its body within the Realm's limit, and
 * (by default) its body accepted by the Type's own rule, asked by simulating each part. PLANNED with the parts for
 * writer.runSequence and a review (each record's id, whether it already exists, the gas per part, the simulated
 * figure); REFUSED with every refusal the block's reads find, by record index, or else with the first refusal the
 * simulation finds (the first refused record of the first part that fails: later parts are not simulated); TOO_LARGE
 * past `maxParts`, or when a simulated part needs more gas than one transaction may ask for; UNKNOWN when the chain
 * could not be read or a simulation failed for a reason that is no record's. A record names no author: an existing one is published
 * again as this writer's admission (`exists`), never claimed.
 *
 * MISUSE (thrown): no records, a Type or reference that is not 32 bytes of hex, data that is neither bytes nor hex, or
 * the same record twice.
 */
export async function planPublishRecords(
  efs: Efs,
  writer: {
    readonly account: Address;
    readonly principal: PrincipalId;
    readonly guard?: GuardMode;
  } & AdvisoryWriter,
  input: PublishRecordsInput,
  o: PublishRecordsOpts = {},
): Promise<PublishRecordsResult> {
  const d = efs.deployment;
  const given: unknown = input?.records;
  if (!Array.isArray(given) || given.length === 0)
    throw misuse("planPublishRecords needs at least one record");
  const list = given as readonly RecordInput[];
  const recs = list.map((r, i) => {
    if (!isWord(r?.typeId)) throw misuse(`record ${i}: a Type id is 32 bytes of hex`, { index: i });
    if (r.refs !== undefined && !Array.isArray(r.refs))
      throw misuse(`record ${i}: refs is a list of record ids`, { index: i });
    const refs = (r.refs ?? []).map((x, k) => {
      if (!isWord(x))
        throw misuse(`record ${i}: reference ${k} is 32 bytes of hex`, { index: i, ref: k });
      return lower(x) as RecordId;
    });
    let data: Uint8Array;
    if (r.data === undefined) data = new Uint8Array();
    else if (r.data instanceof Uint8Array) data = r.data;
    else if (typeof r.data === "string" && /^0x([0-9a-fA-F]{2})*$/.test(r.data))
      data = hexToBytes(r.data as Hex);
    else throw misuse(`record ${i}: data is bytes or hex`, { index: i });
    const bytes = new Uint8Array(refs.length * 32 + data.length);
    for (const [k, x] of refs.entries()) bytes.set(hexToBytes(x), k * 32);
    bytes.set(data, refs.length * 32);
    const typeId = lower(r.typeId) as TypeId;
    const body = bytesToHex(bytes);
    return {
      typeId,
      refs,
      body,
      length: bytes.length,
      id: lower(recordId(typeId, body)) as RecordId,
    };
  });
  if (new Set(recs.map((r) => r.id)).size !== recs.length)
    throw misuse("the same record is listed twice");
  const me = lower(writer.principal) as PrincipalId;
  const pin = await efs.at("latest", o);
  if (pin.status !== "VERIFIED")
    return {
      kind: "efs.publishRecordsPlan",
      status: "UNKNOWN",
      reason: pin.status === "UNKNOWN" ? pin.reason : reason("NOT_VERIFIED_DEPLOYMENT", "never"),
    };
  const basis = pin.basis;
  // Whether this writer guards: the Realm's capabilities as the chain gave them at this pin (never the document's).
  const guard = guardingOf(writer, pin.live);
  if (!guard.ok) return { kind: "efs.publishRecordsPlan", status: "UNKNOWN", reason: guard.reason };

  // ---- one block: the registry, every record and reference (exists? which Type?), then each Type's facts
  type Seen = {
    present: Map<string, Hex>;
    facts: Map<string, { registered: boolean; refTypes: readonly Hex[] }>;
  };
  const r = await onEndpoint<Seen>(
    efs._internal.pool,
    async (s): Promise<Step<Seen>> => {
      const ids = [
        ...new Set([
          ...recs.map((x) => x.id as string),
          ...recs.flatMap((x) => x.refs.filter((y) => !isSentinel(y)) as string[]),
        ]),
      ] as Hex[];
      const calls: CallRequest[] = [registryCall(d)];
      const chunks: { at: number; ids: Hex[] }[] = [];
      for (let k = 0; k < ids.length; k += READ_IDS) {
        const chunk = ids.slice(k, k + READ_IDS);
        const at = calls.push({
          to: d.readers.ledgerViews,
          data: encodeFunctionData({
            abi: ledgerViewsAbi,
            functionName: "records",
            args: [d.ledger, chunk],
          }),
        });
        chunks.push({ at: at - 1, ids: chunk });
      }
      const outs = await batched(s, basis, calls);
      const reg = decodeRegistry(outs[0]);
      if (!reg.ok) return reg;
      const present = new Map<string, Hex>();
      for (const c of chunks) {
        const out = outs[c.at];
        if (!out?.ok)
          return {
            ok: false,
            retryElsewhere: true,
            reason: out && !out.ok ? out.reason : reason("RPC_UNAVAILABLE", "transient"),
          };
        let statuses: readonly number[];
        let headers: readonly { typeId: Hex }[];
        try {
          [statuses, headers] = decodeFunctionResult({
            abi: ledgerViewsAbi,
            functionName: "records",
            data: out.result as Hex,
          }) as unknown as [number[], { typeId: Hex }[]];
        } catch {
          return {
            ok: false,
            retryElsewhere: true,
            reason: reason("RPC_ERROR", "transient", "records did not decode"),
          };
        }
        if (statuses.length !== c.ids.length || headers.length !== c.ids.length)
          return {
            ok: false,
            retryElsewhere: true,
            reason: reason("RPC_ERROR", "transient", "records (one per id) did not decode"),
          };
        for (const [i, st] of statuses.entries()) {
          const cs = chainStatus(st);
          const t = lower((headers[i] as { typeId: Hex }).typeId);
          if (cs === "PRESENT") {
            // a present record has a Type, and for one of ours it is the Type its id commits to
            if (/^0x0{64}$/.test(t))
              return {
                ok: false,
                retryElsewhere: true,
                reason: reason("RPC_ERROR", "transient", "records (a present record with no Type)"),
              };
            present.set(c.ids[i] as string, t);
          }
          // Anything but a proven absence is not "absent": never a false REF_ABSENT.
          else if (cs !== "ABSENT_PROVEN")
            return {
              ok: false,
              retryElsewhere: true,
              reason: reason("NOT_YET_DECIDABLE", "transient", `records answered ${cs}`),
            };
        }
      }
      for (const x of recs) {
        const t = present.get(x.id);
        if (t !== undefined && t !== x.typeId)
          return {
            ok: false,
            retryElsewhere: true,
            reason: reason(
              "RPC_ERROR",
              "transient",
              "records (a record of another Type than its id)",
            ),
          };
      }
      const facts = await typeFactsAt(
        s,
        basis.blockHash,
        efs,
        [...new Set(recs.map((x) => x.typeId as string))] as Hex[],
        reg.value,
      );
      if (!facts.ok) return facts;
      return { ok: true, value: { present, facts: facts.value } };
    },
    o,
  );
  if (!r.ok) return { kind: "efs.publishRecordsPlan", status: "UNKNOWN", reason: r.reason, basis };
  const seen = r.value;

  // ---- what the chain would refuse, by record
  const refused = refusalsOf(recs, seen.present, seen.facts, d.limits.maxBodyBytes);
  if (refused.length) return { kind: "efs.publishRecordsPlan", status: "REFUSED", refused, basis };

  // ---- parts
  const g = await checkedGasSetup(efs, o);
  if (!g.ok) return { kind: "efs.publishRecordsPlan", status: "UNKNOWN", reason: g.reason, basis };
  const gas = g.gas;
  const shapeOf = (t: Hex): string | undefined => {
    const name = gas.typeNames[t];
    return name !== undefined && gas.model.publishNew[name] !== undefined ? name : undefined;
  };
  const modelled = recs.every((x) => shapeOf(x.typeId) !== undefined);
  const planned: PlannedAction[] = recs.map((x) => {
    const shape = shapeOf(x.typeId);
    return {
      action: publishRecordAction(x.typeId, x.body),
      body: x.body,
      ...(shape !== undefined ? { shape } : {}),
      ...(seen.present.has(x.id) ? { exists: true } : {}),
    };
  });
  const split = splitPublications(planned, {
    model: gas.model,
    limits: d.limits,
    txGasCap: gas.txGasCap,
    headroom: gas.headroom,
    ...(gas.blockGasLimit !== undefined ? { blockGasLimit: gas.blockGasLimit } : {}),
    typeNames: gas.typeNames,
    firstWrite: true,
  });
  if (!split.ok)
    return { kind: "efs.publishRecordsPlan", status: "TOO_LARGE", reason: split.reason };
  const maxParts = o.maxParts ?? 64;
  if (split.parts.length > maxParts)
    return {
      kind: "efs.publishRecordsPlan",
      status: "TOO_LARGE",
      reason: {
        ...reason(
          "LIMIT_EXCEEDED",
          "never",
          `${split.parts.length} publications; the limit is ${maxParts}`,
        ),
        parts: { maxParts, partsNeeded: split.parts.length },
      },
    };
  const total = split.parts.length;
  const indexOf = new Map(planned.map((a, i) => [a, i]));
  const parts = split.parts.map((part, k): SequencePartInput => {
    const effects: EffectView[] = part.actions.map((a) => {
      const i = indexOf.get(a) as number;
      const x = recs[i] as (typeof recs)[number];
      return {
        code: "records.publish",
        args: { typeId: x.typeId, record: x.id, part: String(k + 1), parts: String(total) },
        text: `Publish a record of Type ${x.typeId}`,
      };
    });
    return {
      actions: part.actions.map((a) => a.action),
      bodies: part.actions.map((a) => a.body),
      effects,
      ...(o.deadlineSeconds !== undefined ? { deadlineSeconds: o.deadlineSeconds } : {}),
      ...batchGasOf(part),
      units: effects.map((effect) => ({ actions: 1, effect })),
    };
  });

  // ---- ask each Type's rule: simulate each part that doesn't need an earlier part landed first
  const simulated: (bigint | null)[] = parts.map(() => null);
  if (o.simulate !== false) {
    const newIds = new Set(recs.filter((x) => !seen.present.has(x.id)).map((x) => x.id as string));
    let before = new Set<string>(); // new records published by earlier parts
    for (const [k, part] of split.parts.entries()) {
      const idx = part.actions.map((a) => indexOf.get(a) as number);
      const needsEarlier = idx.some((i) =>
        (recs[i] as (typeof recs)[number]).refs.some((ref) => before.has(ref)),
      );
      before = new Set([
        ...before,
        ...idx
          .map((i) => (recs[i] as (typeof recs)[number]).id as string)
          .filter((id) => newIds.has(id)),
      ]);
      if (needsEarlier) continue;
      const p = parts[k] as SequencePartInput;
      const one = await planPublication(
        efs,
        { account: writer.account, actions: p.actions, bodies: p.bodies, effects: p.effects },
        o,
      );
      if (one.status !== "PLANNED")
        return { kind: "efs.publishRecordsPlan", status: "UNKNOWN", reason: one.reason, basis };
      const est = await estimate(efs, one.plan, o);
      if ("gas" in est) {
        // The send asks for a limit from this estimate (planGasLimit); a part it can't fit is refused here, before
        // any part is sent, never after earlier parts landed (a Type the model doesn't know can cost more than priced).
        const limit = planGasLimit(d, one.plan, est.gas);
        if (!limit.ok)
          return {
            kind: "efs.publishRecordsPlan",
            status: "TOO_LARGE",
            part: k,
            reason: {
              ...reason(
                "OVER_TX_GAS_CAP",
                "after-replan",
                `part ${k + 1} of ${total}: ${limit.detail}; publish fewer records at once`,
              ),
              gas: { estimate: est.gas, cap: txGasCapOf(d), suggestedParts: limit.suggestedParts },
            },
          };
        simulated[k] = est.gas;
        continue;
      }
      if ("unknown" in est)
        return {
          kind: "efs.publishRecordsPlan",
          status: "UNKNOWN",
          reason: reason("RPC_ERROR", "transient", `the simulation failed: ${est.unknown}`),
          basis,
        };
      const rev = est.revert;
      const leaf = leafOf(rev);
      const i = leaf !== null ? idx[leaf] : undefined;
      const x = i !== undefined ? recs[i] : undefined;
      const refusal =
        i !== undefined && x ? refusalOfRevert(rev, i, { typeId: x.typeId, id: x.id }) : null;
      if (refusal)
        return { kind: "efs.publishRecordsPlan", status: "REFUSED", refused: [refusal], basis };
      return {
        kind: "efs.publishRecordsPlan",
        status: "UNKNOWN",
        reason: {
          ...reason(
            "NOT_YET_DECIDABLE",
            "transient",
            `the simulation reverts with ${rev.error ?? `unknown error ${rev.selector}`}`,
          ),
          revert: rev,
        },
        basis,
      };
    }
  }

  const review: PublishRecordsReview = {
    kind: "efs.publishRecordsReview",
    author: me,
    records: recs.map((x, i) => ({
      index: i,
      typeId: x.typeId,
      id: x.id,
      bytes: x.length,
      refs: x.refs,
      exists: seen.present.has(x.id),
    })),
    parts: total,
    prompts: { sequential: total, atomicBatch: atomicApprovals(d, parts, gas) },
    gas: {
      perPart: split.parts.map((p) => p.gas),
      schedule: gas.model.schedule,
      modelled,
      simulated,
    },
  };
  return {
    kind: "efs.publishRecordsPlan",
    status: "PLANNED",
    parts,
    review,
    basis,
    advisory: await writer.discardAdvisory(),
  };
}
