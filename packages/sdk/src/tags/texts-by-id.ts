// SPDX-License-Identifier: MIT
// Texts read by their record ids (textsOf): no topic, no listing, no Lens. A thread that keeps its comments' ids, a
// link to one comment, or a notification naming a text reads them here, each checked against its id and the ledger.
//   textsOf  per id at one block: TEXT (the text, its first publisher, its first admission and that admission's block),
//            NOT_TEXT (a record of another Type, or text/1 bytes the chain's text grammar refuses: why, by its code),
//            ABSENT_PROVEN, or UNKNOWN (a record whose body the ledger does not serve: never a guess).
import { decodeFunctionResult } from "viem";
import { observed, readsIn } from "../chain/basis.js";
import { type Basis, onEndpoint, type Step } from "../chain/pool.js";
import type { RpcOutcome } from "../chain/rpc.js";
import type { Efs } from "../client.js";
import { recordCall } from "../content/records.js";
import { type CallOpts, misuse, type Reason, reason } from "../core/errors.js";
import { type Hex, hexToBytes, lower, type PrincipalId, type TypeId } from "../core/hex.js";
import type { Evidence } from "../files/bytes.js";
import { evidenceRowsAt } from "../files/publisher.js";
import { ledgerReadsAbi } from "../generated/abis.js";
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
 * Read texts by their record ids, not filtered by any Lens: a caller can show an author's text that the reader's view
 * would not have listed (a stranger's comment, one a Lens author said "not this" to), so a UI that reads ids from
 * somewhere other than a Lens-filtered listing decides itself whether to show them.
 *
 * Per id, at one block: TEXT (the text, `author` = its first publisher, `typeId`, `admission` = its first admission,
 * and that admission's `block`), NOT_TEXT (a record of another Type, or text/1 bytes the chain's grammar refuses, with
 * the chain's code), ABSENT_PROVEN, or UNKNOWN (a record whose body the ledger does not serve whole). Answers come in
 * input order; a repeated id is read once. Up to four rounds at the block, paged in bounded batches: record() per
 * distinct id; LedgerViews.records() alongside admission() for the texts; evidence() then publicationAt() per
 * distinct publication. Check the first admission independently, the exact PUBLISH leaf and the publisher's nonce
 * and intent. Inconsistent replies fail over (UNKNOWN if no endpoint passes); a consistent history is not proof.
 *
 * Contract twin: LedgerReads and LedgerViews serve these reads; TopicProfile.textRefusal gives the grammar.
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
    async (raw) => {
      // Count the reads on every attempted endpoint, excluding pin guards, even on early failure.
      const s = observed(raw, (rq) => {
        requests += readsIn(rq);
      });
      const c1 = unique.map((id) => recordCall(d, id));
      const o1 = await batched(s, basis, c1);
      const answers = new Map<string, TextOf>();
      const texts: { id: Hex; text: string; firstAdmission: bigint }[] = [];
      for (const [i, id] of unique.entries()) {
        const got = decodeTextRecord(text, id, o1[i]);
        if (!got.ok) return got;
        if (got.value.kind === "done") answers.set(id, got.value.answer);
        else texts.push({ id, ...got.value });
      }
      const rows = await evidenceRowsAt(efs, s, basis, texts);
      if (!rows.ok) return rows;
      for (const [i, { row }] of rows.value.entries()) {
        const t = texts[i] as (typeof texts)[number];
        answers.set(t.id, {
          id: t.id,
          status: "TEXT",
          text: t.text,
          author: lower(row.principalId) as PrincipalId,
          typeId: text as TypeId,
          admission: t.firstAdmission,
          block: row.basisBlock,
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
