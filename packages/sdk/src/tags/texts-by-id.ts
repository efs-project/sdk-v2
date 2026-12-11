// SPDX-License-Identifier: MIT
// Texts read by their record ids (textsOf): no topic, no listing, no Lens. A thread that keeps its comments' ids, a
// link to one comment, or a notification naming a text reads them here, each checked against its id and the ledger.
//   textsOf  per id at one block: TEXT (the text, its first publisher, its first admission and that admission's block),
//            NOT_TEXT (a record of another Type, or text/1 bytes the chain's text grammar refuses: why, by its code),
//            ABSENT_PROVEN, or UNKNOWN (a record whose body the ledger does not serve: never a guess).
import { decodeFunctionResult, encodeFunctionData } from "viem";
import type { CallRequest } from "../chain/basis.js";
import { type Basis, onEndpoint, type Step } from "../chain/pool.js";
import type { RpcOutcome } from "../chain/rpc.js";
import type { Efs } from "../client.js";
import { recordCall } from "../content/records.js";
import { type CallOpts, misuse, type Reason, reason } from "../core/errors.js";
import { type Hex, hexToBytes, lower, type PrincipalId, type TypeId } from "../core/hex.js";
import type { Evidence } from "../files/bytes.js";
import { ledgerReadsAbi } from "../generated/abis.js";
import { ACTION } from "../generated/constants.js";
import { decodeScalars } from "../names/name.js";
import { chainStatus } from "../protocol/status.js";
import { batched, decodeRecordRow } from "../records/read.js";
import { type TextRefusal, textRefusal } from "./texts.js";
import { checkText, topicTypesOf } from "./topics.js";

/** Why text/1 bytes are not a text: the chain's text grammar (TopicProfile.textRefusal, codes 20 to 23) refuses them. */
export interface TextGrammarRefusal {
  /** TEXT_EMPTY and TEXT_TOO_LONG are chain code 20; TEXT_NOT_ALLOWED is 21, 22 or 23 (`chainCode` says which). */
  code: Extract<TextRefusal["code"], "TEXT_EMPTY" | "TEXT_TOO_LONG" | "TEXT_NOT_ALLOWED">;
  chainCode: number;
  rule: string;
  /** The body's size in bytes. */
  bytes: number;
}

/** One id as textsOf read it, at the read's block. `id` is the id asked for, lower-cased. */
export type TextOf =
  /**
   * A text/1 record whose body hashes to the id and passes text/1's grammar. `author` is the principal of the
   * record's first publication: who first published these bytes. Another author who posts the same text later tags
   * the same record (one record, many yeses), and is not named here: textAuthorsAt lists who says yes at a topic.
   * `admission` is the record's first admission (the ledger's RecordHeader.firstAdmission), checked against the ledger
   * on every read: its row is a PUBLISH of this record, in a publication whose leaves hold it. `block` is the block
   * that admitted that publication (LedgerReads.evidence `basisBlock`, the word LedgerViews.publication returns as
   * `admissionBlock`), read in the same step, so it costs no extra round trip.
   */
  | {
      id: Hex;
      status: "TEXT";
      text: string;
      author: PrincipalId;
      typeId: TypeId;
      admission: bigint;
      block: bigint;
    }
  /**
   * A record, its body checked against the id under `typeId`, that is not a text: a record of another Type (no
   * `reason`: the Type says it), or a text/1 record whose bytes the chain's text grammar refuses (`reason`, by code).
   */
  | { id: Hex; status: "NOT_TEXT"; typeId: TypeId; reason?: TextGrammarRefusal }
  /** No record has this id at the block read (it may be published later). */
  | { id: Hex; status: "ABSENT_PROVEN" }
  /**
   * The record exists but the ledger does not serve its body whole (not stored inline: UNSUPPORTED_PROFILE; longer
   * than the read's body limit: LIMIT_EXCEEDED), so its Type can't be checked against the id. Retry won't change it.
   */
  | { id: Hex; status: "UNKNOWN"; reason: Reason };

/** What textsOf read: one answer per id at one block, or UNKNOWN when nothing was decided. */
export type TextsOfResult =
  | {
      kind: "efs.textsOf";
      status: "PRESENT";
      /** One answer per id asked for, in that order (a repeated id is read once and answered at each place). */
      texts: readonly TextOf[];
      basis: Basis;
      evidence: Evidence;
    }
  | {
      kind: "efs.textsOf";
      /** Nothing was decided: no endpoint gave replies this SDK accepts, or the deployment isn't verified. */
      status: "UNKNOWN";
      reason: Reason;
      basis?: Basis;
      evidence: Evidence;
    };

const fault = (detail: string): Step<never> => ({
  ok: false,
  retryElsewhere: true,
  reason: reason("RPC_ERROR", "transient", detail),
});
const unreached = (out: RpcOutcome | undefined): Step<never> => ({
  ok: false,
  retryElsewhere: true,
  reason: out && !out.ok ? out.reason : reason("RPC_UNAVAILABLE", "transient"),
});
const isWord = (x: unknown): x is Hex => typeof x === "string" && /^0x[0-9a-fA-F]{64}$/.test(x);
const callOf = (
  to: Hex,
  functionName: "admission" | "evidence",
  args: readonly unknown[],
): CallRequest => ({
  to: to as `0x${string}`,
  data: encodeFunctionData({ abi: ledgerReadsAbi, functionName, args: args as never }),
});

/** @internal What one record() reply makes of an id, before its author is read. */
export type TextRecord =
  | { kind: "text"; text: string; firstAdmission: bigint }
  | { kind: "done"; answer: TextOf };

/**
 * @internal One record() reply for an id: a present body is checked against the id under the Type the endpoint names
 * (readRecords' check, so neither Type nor bytes can be forged), then a text/1 body against text/1's grammar. A record
 * whose body is not served (UNSUPPORTED, LIMIT_EXCEEDED) is that id's UNKNOWN; a reply that can't decide (UNKNOWN,
 * BASIS_STALE) or that no honest ledger gives fails over.
 */
export function decodeTextRecord(
  text: Hex,
  id: Hex,
  out: RpcOutcome | undefined,
): Step<TextRecord> {
  if (!out?.ok) return unreached(out);
  let st: number;
  let typeId: Hex;
  try {
    const got = decodeFunctionResult({
      abi: ledgerReadsAbi,
      functionName: "record",
      data: out.result as Hex,
    }) as unknown as [number, { typeId: Hex }, Hex];
    st = Number(got[0]);
    typeId = lower(got[1].typeId);
  } catch {
    return fault("record() did not decode");
  }
  const cs = chainStatus(st);
  if (cs === "ABSENT_PROVEN")
    return { ok: true, value: { kind: "done", answer: { id, status: "ABSENT_PROVEN" } } };
  if (cs === "UNSUPPORTED" || cs === "LIMIT_EXCEEDED")
    return {
      ok: true,
      value: {
        kind: "done",
        answer: {
          id,
          status: "UNKNOWN",
          reason:
            cs === "UNSUPPORTED"
              ? reason(
                  "UNSUPPORTED_PROFILE",
                  "never",
                  `record() answered UNSUPPORTED: the body is not stored inline (the header names Type ${typeId}, unchecked)`,
                )
              : reason(
                  "LIMIT_EXCEEDED",
                  "never",
                  `record() answered LIMIT_EXCEEDED: the body is longer than the read serves (the header names Type ${typeId}, unchecked)`,
                ),
        },
      },
    };
  if (cs === "UNKNOWN" || cs === "BASIS_STALE")
    return {
      ok: false,
      retryElsewhere: true,
      reason: reason("NOT_YET_DECIDABLE", "transient", `record() answered ${cs}`),
    };
  if (cs !== "PRESENT") return fault(`record() answered ${cs}`);
  // PRESENT: the body against the id (and the header's length), as readRecords checks it.
  const row = decodeRecordRow(id, out);
  if (!row.ok) return row;
  const r = row.value;
  if (!r) return fault("record() answered PRESENT with no record");
  if (r.firstAdmission === 0n) return fault("record(): a present record with no first admission");
  if (lower(r.typeId) !== lower(text))
    return {
      ok: true,
      value: { kind: "done", answer: { id, status: "NOT_TEXT", typeId: r.typeId as TypeId } },
    };
  const bytes = hexToBytes(r.body);
  const refused = textRefusal(bytes);
  if (refused) {
    const code = refused.code as TextGrammarRefusal["code"];
    return {
      ok: true,
      value: {
        kind: "done",
        answer: {
          id,
          status: "NOT_TEXT",
          typeId: r.typeId as TypeId,
          reason: {
            code,
            chainCode: refused.chainCode as number,
            rule: refused.rule as string,
            bytes: refused.bytes,
          },
        },
      },
    };
  }
  const c = checkText(bytes);
  if (!c.ok) return fault("a text the grammar both admits and refuses");
  return {
    ok: true,
    value: {
      kind: "text",
      text: (decodeScalars(c.bytes) as { text: string }).text,
      firstAdmission: r.firstAdmission,
    },
  };
}

/**
 * @internal One admission() reply for a text's first admission: present, a PUBLISH naming this record, with its
 * publication. Anything else is the endpoint's fault.
 */
export function decodeFirstPublish(
  id: Hex,
  admission: bigint,
  out: RpcOutcome | undefined,
): Step<bigint> {
  if (!out?.ok) return unreached(out);
  let st: number;
  let r: { kind: number; publication: bigint; a: Hex };
  try {
    [st, r] = decodeFunctionResult({
      abi: ledgerReadsAbi,
      functionName: "admission",
      data: out.result as Hex,
    }) as unknown as [number, { kind: number; publication: bigint; a: Hex }];
  } catch {
    return fault("admission() did not decode");
  }
  if (chainStatus(st) !== "PRESENT" || BigInt(r.publication) === 0n)
    return fault(`admission(${admission}) answered no publication`);
  if (Number(r.kind) !== ACTION.PUBLISH || lower(r.a) !== lower(id))
    return fault(`admission(${admission}) is not the PUBLISH of record ${lower(id)}`);
  return { ok: true, value: BigInt(r.publication) };
}

/** @internal What a text's first publication says: its principal and the block that admitted it. */
export type FirstPublication = {
  principalId: PrincipalId;
  firstAdmission: bigint;
  leafCount: number;
  basisBlock: bigint;
};

/**
 * @internal One evidence() reply for a publication, at a read whose block is `basisBlock`: present, with a principal
 * and an admitting block at or below the block read. Its leaves are checked against each admission by the caller.
 */
export function decodePublication(
  publication: bigint,
  basisBlock: bigint,
  out: RpcOutcome | undefined,
): Step<FirstPublication> {
  if (!out?.ok) return unreached(out);
  let st: number;
  let e: FirstPublication;
  try {
    [st, e] = decodeFunctionResult({
      abi: ledgerReadsAbi,
      functionName: "evidence",
      data: out.result as Hex,
    }) as unknown as [number, FirstPublication];
  } catch {
    return fault("evidence() did not decode");
  }
  if (chainStatus(st) !== "PRESENT")
    return fault(`evidence(${publication}) answered no publication`);
  if (BigInt(e.principalId) === 0n) return fault(`evidence(${publication}) names no principal`);
  const block = BigInt(e.basisBlock);
  if (block === 0n || block > basisBlock)
    return fault("a publication with no block, or admitted after the block read");
  return {
    ok: true,
    value: {
      principalId: lower(e.principalId) as PrincipalId,
      firstAdmission: BigInt(e.firstAdmission),
      leafCount: Number(e.leafCount),
      basisBlock: block,
    },
  };
}

/**
 * Read texts by their record ids, not filtered by any Lens: a caller can show an author's text that the reader's view
 * would not have listed (a stranger's comment, one a Lens author said "not this" to), so a UI that reads ids from
 * somewhere other than a Lens-filtered listing decides itself whether to show them.
 *
 * Per id, at one block: TEXT (the text, `author` = its first publisher, `typeId`, `admission` = its first admission,
 * and that admission's `block`), NOT_TEXT (a record of another Type, or text/1 bytes the chain's grammar refuses, with
 * the chain's code), ABSENT_PROVEN, or UNKNOWN (a record whose body the ledger does not serve whole). Answers come in
 * input order; a repeated id is read once. Three batched rounds at the block, in the endpoint's batches (any number
 * of ids: no cap, the batches page the reads): record() per distinct id, then admission() per distinct text's first
 * admission, then evidence() per distinct publication. Every body is checked against its id, every first admission
 * against its PUBLISH row and its publication's leaves, so a lie in any reply fails over (UNKNOWN when no endpoint
 * gives replies this SDK accepts), never a wrong text, author, admission or block.
 *
 * Contract twin: all of it. LedgerReads.record gives the body bytes (and the header's first admission), the Solidity
 * library's text check (TopicProfile.textRefusal) gives the grammar, and LedgerReads.admission and evidence give the
 * first publisher and its block, so a contract can do the whole read. Nothing here is TypeScript-only meaning.
 *
 * MISUSE (thrown, before any request): ids that are not an array, an empty array, or an id that is not 32 bytes of hex.
 */
export async function textsOf(
  efs: Efs,
  ids: readonly Hex[],
  o: CallOpts = {},
): Promise<TextsOfResult> {
  if (!Array.isArray(ids) || ids.length === 0) throw misuse("textsOf needs at least one id");
  ids.forEach((id, i) => {
    if (!isWord(id)) throw misuse(`id ${i} is not 32 bytes of hex`, { index: i });
  });
  const text = topicTypesOf(efs.deployment).text;
  const unique = [...new Set(ids.map((x) => lower(x)))];
  const pin = await efs.at("latest", o);
  if (pin.status !== "VERIFIED")
    return {
      kind: "efs.textsOf",
      status: "UNKNOWN",
      reason: pin.status === "UNKNOWN" ? pin.reason : reason("NOT_VERIFIED_DEPLOYMENT", "never"),
      evidence: pin.evidence,
    };
  const basis = pin.basis;
  const d = efs.deployment;
  let requests = 0;
  const r = await onEndpoint<Map<string, TextOf>>(
    efs._internal.pool,
    async (s) => {
      // 1. each record: its body checked against its id, and a text/1 body against text/1's grammar
      const c1 = unique.map((id) => recordCall(d, id));
      requests += c1.length;
      const o1 = await batched(s, basis.blockHash, c1);
      const answers = new Map<string, TextOf>();
      const texts = new Map<string, { text: string; firstAdmission: bigint }>();
      for (const [i, id] of unique.entries()) {
        const got = decodeTextRecord(text, id, o1[i]);
        if (!got.ok) return got;
        if (got.value.kind === "done") answers.set(id, got.value.answer);
        else texts.set(id, got.value);
      }
      if (texts.size === 0) return { ok: true, value: answers };
      // 2. each text's first admission: the PUBLISH of this record, and its publication
      const firsts = [...texts.entries()].map(([id, t]) => ({
        id: id as Hex,
        admission: t.firstAdmission,
      }));
      const c2 = firsts.map((f) =>
        callOf(d.readers.ledgerReads, "admission", [d.ledger, f.admission]),
      );
      requests += c2.length;
      const o2 = await batched(s, basis.blockHash, c2);
      const pubOf = new Map<string, bigint>();
      for (const [i, f] of firsts.entries()) {
        const got = decodeFirstPublish(f.id, f.admission, o2[i]);
        if (!got.ok) return got;
        pubOf.set(f.id, got.value);
      }
      // 3. each publication: its principal, its leaves (holding the admission) and the block that admitted it
      const pubs = [...new Set(pubOf.values())];
      const c3 = pubs.map((p) => callOf(d.readers.ledgerReads, "evidence", [d.ledger, p]));
      requests += c3.length;
      const o3 = await batched(s, basis.blockHash, c3);
      const ev = new Map<bigint, FirstPublication>();
      for (const [i, p] of pubs.entries()) {
        const got = decodePublication(p, basis.blockNumber, o3[i]);
        if (!got.ok) return got;
        ev.set(p, got.value);
      }
      for (const f of firsts) {
        const e = ev.get(pubOf.get(f.id) as bigint) as FirstPublication;
        if (f.admission < e.firstAdmission || f.admission >= e.firstAdmission + BigInt(e.leafCount))
          return fault("a first admission outside its publication's leaves");
        const t = texts.get(f.id) as { text: string };
        answers.set(f.id, {
          id: f.id,
          status: "TEXT",
          text: t.text,
          author: e.principalId,
          typeId: text as TypeId,
          admission: f.admission,
          block: e.basisBlock,
        });
      }
      return { ok: true, value: answers };
    },
    o,
  );
  const evidence: Evidence = {
    attempts: [...pin.evidence.attempts, ...r.attempts],
    requests: pin.evidence.requests + requests,
  };
  if (!r.ok) return { kind: "efs.textsOf", status: "UNKNOWN", reason: r.reason, basis, evidence };
  return {
    kind: "efs.textsOf",
    status: "PRESENT",
    texts: ids.map((id) => r.value.get(lower(id)) as TextOf),
    basis,
    evidence,
  };
}
