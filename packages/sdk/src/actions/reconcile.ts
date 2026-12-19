// SPDX-License-Identifier: MIT
// Reconcile an attempt from the ledger alone: no wallet, no rebroadcast.
//   COMMITTED             publicationAt(principal, nonce) names this plan's digest at the latest block. `final`
//                         says whether that is also true at the finalized block.
//   NOT_COMMITTED_PROVEN  reorg-safe only: either a FINALIZED block is past the plan's deadline (the ledger can
//                         never admit it afterwards), or another plan's admission of the nonce is finalized.
//   UNKNOWN               anything else: wait, then reconcile again.
// The lookup (principal, nonce, deadline, digest) is the one the record proves (lookup.ts), never its stored fields
// alone: a record whose fields are damaged but whose calldata proves them is read the ordinary way, on a temporary
// candidate (the stored plan is never repaired); one that proves nothing is UNKNOWN RECORD_DAMAGED. A zero deadline
// never expires. A receipt is never read here: it is no proof of admission.
import { decodeFunctionResult, encodeFunctionData } from "viem";
import { callsAt, getBlock } from "../chain/basis.js";
import { onEndpoint, type Session, type Step } from "../chain/pool.js";
import type { Efs } from "../client.js";
import { type CallOpts, reason } from "../core/errors.js";
import { type Hex, lower, ZERO_WORD } from "../core/hex.js";
import type { DeploymentInfo } from "../deployment/manifest.js";
import { ledgerReadsAbi } from "../generated/abis.js";
import { chainStatus } from "../protocol/status.js";
import {
  attemptIn,
  type BlockRef,
  DISCARD_WORDS,
  isDiscarded,
  type Journal,
  journalScope,
  plausibleBlock,
  type SequencePart,
} from "./journal.js";
import { lookupOf, recordLock } from "./lookup.js";
import type { ReconcileResult } from "./types.js";

export type ReconcileOpts = CallOpts;

type Admitted = { present: true; publication: bigint; digest: Hex } | { present: false };

/**
 * publicationAt at one block, by its Status:
 *   PRESENT        the nonce is used: by `publication`, for `digest`;
 *   ABSENT_PROVEN  a live ledger at this block, and the nonce is unused (publication 0);
 *   UNKNOWN        no ledger code at this block (before the deployment, or a wrong address, chain or fork), and
 *                  empty return data (no reader code at this block) are both `present: false`: never evidence of
 *                  absence.
 * Anything else (UNSUPPORTED: not this layout, or not a ledger) is refused, never guessed at. The reader is pinned by
 * its code hash, so it is this layout: an endpoint that answers otherwise is that endpoint's fault, and the next one is
 * tried. When every endpoint answers so, the result is as before (UNSUPPORTED_PROFILE, "never").
 *
 * Trying the next endpoint trusts it no more than reconcile already does for every other unusable reply (a transport
 * failure, a reply that doesn't decode, no ledger at the pinned block): endpoints are trusted for chain state. And a
 * later endpoint that falsely says "not committed" can't make this plan land twice: a resend of the same plan carries
 * the same nonce and digest, so the ledger answers AlreadyAdmitted (or E_NONCE, for other bytes at that nonce). A save
 * planned anew after NOT_COMMITTED_PROVEN takes a fresh nonce and rests on fresh reads, its binds on their CAS
 * revisions and, guarded, on its read set, like any new save.
 */
async function admittedAt(
  s: Session,
  d: DeploymentInfo,
  read: Hex,
  blockHash: Hex,
): Promise<Step<Admitted>> {
  const [out] = await callsAt(s, blockHash, [{ to: d.readers.ledgerReads, data: read }]);
  if (!out?.ok)
    return {
      ok: false,
      retryElsewhere: true,
      reason: out ? out.reason : reason("RPC_UNAVAILABLE", "transient"),
    };
  if (out.result === "0x") return { ok: true, value: { present: false } };
  let status: ReturnType<typeof chainStatus>;
  let publication: bigint;
  let digest: Hex;
  try {
    const [st, pub, dig] = decodeFunctionResult({
      abi: ledgerReadsAbi,
      functionName: "publicationAt",
      data: out.result as Hex,
    }) as unknown as [number, bigint, Hex];
    status = chainStatus(st);
    publication = BigInt(pub);
    digest = lower(dig);
  } catch {
    return {
      ok: false,
      retryElsewhere: true,
      reason: reason("RPC_ERROR", "transient", "publicationAt() did not decode"),
    };
  }
  if (status === "PRESENT") return { ok: true, value: { present: true, publication, digest } };
  if (status === "ABSENT_PROVEN")
    return { ok: true, value: { present: true, publication: 0n, digest: ZERO_WORD } };
  if (status === "UNKNOWN") return { ok: true, value: { present: false } };
  return {
    ok: false,
    retryElsewhere: true,
    reason: reason("UNSUPPORTED_PROFILE", "never", `publicationAt() answered ${status}`),
  };
}

/**
 * @internal Where an attempt is looked up from: the scoped lock (the writer's, or the save's) its record must be in,
 * and the sequence part it must match. Without a lock, the record's own (lockKey of its plan) in this deployment's
 * scope: the digest still binds the principal.
 */
export interface LookupScope {
  lock?: string;
  part?: SequencePart;
}

/**
 * Settle one journaled attempt from the ledger, by plan id, without a wallet (what `writer.reconcile` runs):
 * COMMITTED, NOT_COMMITTED_PROVEN or UNKNOWN, with `final`. It never sends.
 */
export async function reconcileAttempt(
  efs: Efs,
  journal: Journal,
  planId: Hex,
  o: ReconcileOpts = {},
  scope: LookupScope = {},
): Promise<ReconcileResult> {
  const record = await attemptIn(journal, planId, journalScope(efs.deployment));
  if (!record)
    return {
      kind: "efs.reconcile",
      planId,
      outcome: "UNKNOWN",
      reason: reason("NOT_IN_JOURNAL", "never", "no attempt with this plan id"),
    };
  // Discarded by the person (writer.discardDamagedAttempt): a local disposition, never read again here.
  if (isDiscarded(record))
    return {
      kind: "efs.reconcile",
      planId,
      outcome: "UNKNOWN",
      reason: reason("DISCARDED", "never", DISCARD_WORDS),
    };
  // The admission read names the principal and nonce the record proves (lookup.ts), and the verdict uses the deadline
  // and digest it proves: a stored field that is damaged, or well typed and wrong (another plan's nonce, an earlier
  // deadline), is never read from. Proven but stored otherwise, they make a temporary candidate for this read only.
  // A record that proves nothing (no lock in this scope, calldata that doesn't re-encode, a digest that is not its plan
  // id) is damaged past recovery: never read and never decided, UNKNOWN (it may have gone out).
  const prefix = `${journalScope(efs.deployment)}:`;
  const lock = scope.lock ?? recordLock(record.plan);
  const look =
    lock?.startsWith(prefix) === true
      ? lookupOf(record, lock, planId, scope.part)
      : ({ status: "unrecoverable" } as const);
  if (look.status === "unrecoverable")
    return {
      kind: "efs.reconcile",
      planId,
      outcome: "UNKNOWN",
      reason: reason(
        "RECORD_DAMAGED",
        "never",
        "this attempt's record is damaged: its calldata doesn't prove the principal, nonce and deadline its plan id was signed with, so nothing was read. It may have gone out; discardDamagedAttempt stops tracking it",
      ),
    };
  const { deadline, digest } = look;
  const admission = encodeFunctionData({
    abi: ledgerReadsAbi,
    functionName: "publicationAt",
    args: [efs.deployment.ledger, look.principal, look.nonce],
  });
  // A COMMITTED record is read at or after the block it was seen committed at: an endpoint behind it is UNKNOWN
  // BEHIND (the record untouched), never a reorg; one at or past it whose block at that height has another hash says
  // so in basis.reorgedSince. Only while COMMITTED: an older SDK that moved the record back may have kept the field.
  // A damaged one (a hand-edited or foreign record) is ignored, as if absent: never a read's floor.
  const seenAt =
    record.stage === "COMMITTED" && plausibleBlock(record.committedAt)
      ? record.committedAt
      : undefined;
  const pin = await efs.at("latest", seenAt ? { ...o, atLeast: seenAt } : o);
  if (pin.status !== "VERIFIED")
    return {
      kind: "efs.reconcile",
      planId,
      outcome: "UNKNOWN",
      reason: pin.status === "UNKNOWN" ? pin.reason : reason("NOT_VERIFIED_DEPLOYMENT", "never"),
    };
  const basis = pin.basis;
  const d = efs.deployment;
  type Seen = {
    latest: { publication: bigint; digest: Hex };
    final: Admitted;
    finalTimestamp: bigint;
    /** The finalized block read, when it was. */
    finalBlock?: BlockRef;
  };
  const r = await onEndpoint<Seen>(
    efs._internal.pool,
    async (s) => {
      const latest = await admittedAt(s, d, admission, basis.blockHash);
      if (!latest.ok) return latest;
      // The pin verified the ledger at this block, so "no ledger here" (UNKNOWN or empty) is an endpoint fault: try
      // another.
      if (!latest.value.present)
        return {
          ok: false,
          retryElsewhere: true,
          reason: reason(
            "NOT_VERIFIED_DEPLOYMENT",
            "transient",
            "no ledger reader answered at the pinned block",
          ),
        };
      // The finalized read only decides `final` and the reorg-safe NOT_COMMITTED_PROVEN. When it cannot be made (an
      // endpoint without the "finalized" tag, or a finalized block inside the deployment window where the reader
      // reverts), COMMITTED at the latest block is still decidable: the finalized side is then simply unknown.
      const fin = await getBlock(s, "finalized");
      const atFinal = fin.ok ? await admittedAt(s, d, admission, fin.value.hash) : undefined;
      if (!fin.ok || !atFinal?.ok) {
        return {
          ok: true,
          value: { latest: latest.value, final: { present: false }, finalTimestamp: -1n },
        };
      }
      // No reader at a finalized block that is already past the deadline is impossible for a real deployment
      // (the deadline was set against a live ledger): surface it, never conclude from it. A zero deadline is never
      // past (the ledger reads 0 as no deadline).
      if (!atFinal.value.present && deadline !== 0n && fin.value.timestamp > deadline) {
        return {
          ok: false,
          retryElsewhere: true,
          reason: reason(
            "NOT_VERIFIED_DEPLOYMENT",
            "transient",
            "no ledger reader at a finalized block past the deadline",
          ),
        };
      }
      return {
        ok: true,
        value: {
          latest: latest.value,
          final: atFinal.value,
          finalTimestamp: fin.value.timestamp,
          finalBlock: { blockNumber: fin.value.number, blockHash: fin.value.hash },
        },
      };
    },
    o,
  );
  if (!r.ok) return { kind: "efs.reconcile", planId, outcome: "UNKNOWN", reason: r.reason, basis };
  const { latest, final, finalTimestamp, finalBlock } = r.value;
  let outcome: ReconcileResult["outcome"] = "UNKNOWN";
  let why = "not admitted, and no finalized block is past the deadline yet";
  // The pin's block can be older than the finalized one (a pin taken on a lagging endpoint, then a read that failed
  // over to a healthy one), so "not admitted at the pin" never proves anything on its own: the finalized read decides.
  const finalHasThis = final.present && final.publication !== 0n && final.digest === digest;
  const atLatest = latest.publication !== 0n && latest.digest === digest;
  if (atLatest) outcome = "COMMITTED";
  else if (finalHasThis)
    outcome = "COMMITTED"; // admitted at a finalized block newer than the pin
  else if (final.present && final.publication !== 0n)
    outcome = "NOT_COMMITTED_PROVEN"; // nonce finalized for another plan
  else if (
    final.present &&
    final.publication === 0n &&
    deadline !== 0n && // zero is no deadline (LedgerIngress): never expired, however late the block
    finalTimestamp > deadline
  )
    outcome = "NOT_COMMITTED_PROVEN"; // a finalized block past the deadline holds no admission
  else if (latest.publication !== 0n)
    why = "the nonce was admitted for a different plan, but that is not final yet";
  const publication = atLatest ? latest.publication : final.present ? final.publication : 0n;
  // Where the admission is seen: kept while its block is still canonical (no reorgedSince), else this read's block.
  const committedAt: BlockRef | undefined =
    seenAt && !basis.reorgedSince
      ? seenAt
      : atLatest
        ? { blockNumber: basis.blockNumber, blockHash: basis.blockHash }
        : finalBlock;
  const isFinal = outcome === "COMMITTED" ? finalHasThis : outcome === "NOT_COMMITTED_PROVEN";
  // Reorged out: this attempt was COMMITTED (not final), the latest block no longer shows its admission, and the block
  // it was seen at is no longer canonical. It goes back to SUBMISSION_POSSIBLE, never left as a stale COMMITTED. Sending it again is the user's choice (the same
  // plan is safe to send: AlreadyAdmitted if the original is re-included); reconcile keeps watching meanwhile.
  // Only a proven reorg moves it back: a block at the committedAt height with another hash (basis.reorgedSince). An
  // absence at the latest block proves nothing (the endpoint may lag), so a record without committedAt (from an SDK
  // before it) is never moved back here: it stays COMMITTED until the finalized read decides, COMMITTED final once a
  // finalized block shows it, or NOT_COMMITTED_PROVEN once one past the deadline lacks it. Never moved back either: a
  // final admission (a finalized block is not reorged out; a record without `final` is from an SDK before it, and is
  // final by the journal's rule).
  if (
    record.stage === "COMMITTED" &&
    record.final === false &&
    outcome === "UNKNOWN" &&
    basis.reorgedSince !== undefined
  ) {
    const { committedAt: _gone, ...was } = record;
    void _gone;
    await journal.put({
      ...was,
      stage: "SUBMISSION_POSSIBLE",
      final: false,
      history: [
        ...record.history,
        {
          stage: "SUBMISSION_POSSIBLE",
          at: Date.now(),
          detail: `reorged out (basis ${basis.blockNumber})`,
        },
      ],
    });
    return {
      kind: "efs.reconcile",
      planId,
      outcome: "UNKNOWN",
      final: false,
      reason: reason(
        "REORGED",
        "after-reconcile",
        "the admission is no longer at the latest block",
      ),
      basis,
    };
  }
  if (outcome !== "UNKNOWN") {
    const { final: _drop, committedAt: _at, ...rest } = record;
    void _drop;
    void _at;
    await journal.put({
      ...rest,
      stage: outcome,
      ...(outcome === "COMMITTED"
        ? { publication, final: isFinal, ...(committedAt ? { committedAt } : {}) }
        : {}),
      history: [
        ...record.history,
        {
          stage: outcome,
          at: Date.now(),
          detail: `basis ${basis.blockNumber}${isFinal ? " (final)" : ""}`,
        },
      ],
    });
  }
  return {
    kind: "efs.reconcile",
    planId,
    outcome,
    final: isFinal,
    ...(outcome === "COMMITTED" ? { publication } : {}),
    ...(outcome === "UNKNOWN"
      ? { reason: reason("NOT_YET_DECIDABLE", "after-reconcile", why) }
      : {}),
    basis,
  };
}
