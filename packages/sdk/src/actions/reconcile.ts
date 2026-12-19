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
import { type Basis, onEndpoint, type Session, type Step } from "../chain/pool.js";
import type { Efs } from "../client.js";
import { type CallOpts, reason } from "../core/errors.js";
import { type Hex, lower, ZERO_WORD } from "../core/hex.js";
import { toJson } from "../core/json.js";
import type { DeploymentInfo } from "../deployment/manifest.js";
import { ledgerReadsAbi } from "../generated/abis.js";
import { chainStatus } from "../protocol/status.js";
import { type ChangeResult, changeAttempt, type LockBudget, lockBudget } from "./attempt-write.js";
import {
  type AttemptRecord,
  attemptIn,
  attemptLock,
  type BlockRef,
  clearOf,
  DISCARD_WORDS,
  type DiscardClear,
  isDiscarded,
  type Journal,
  journalScope,
  plausibleBlock,
  type SequencePart,
} from "./journal.js";
import { lookupOf, recordLock } from "./lookup.js";
import type { ReconcileResult } from "./types.js";

export interface ReconcileOpts extends CallOpts {
  /**
   * How long the write of a decided verdict waits for the account's submission lock (`true`: as long as it takes).
   * Default: RECORD_WRITE_WAIT_MS, 300 ms in all for the whole public call (one budget shared by its writes). Past it
   * the answer is UNKNOWN BUSY and nothing is written: reconcile again later.
   */
  waitForLock?: boolean | number;
}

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
  budget: LockBudget = lockBudget(o.waitForLock),
): Promise<ReconcileResult> {
  const record = await attemptIn(journal, planId, journalScope(efs.deployment));
  if (!record)
    return {
      kind: "efs.reconcile",
      planId,
      outcome: "UNKNOWN",
      reason: reason("NOT_IN_JOURNAL", "never", "no attempt with this plan id"),
    };
  // Discarded by the person (writer.discardDamagedAttempt): a local disposition. Read again only to clear it.
  if (isDiscarded(record))
    return reconcileDiscarded(efs, journal, record, planId, o, scope, budget);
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
  // This read's own block for the admission, never the one the record was read with (for a write onto a record that
  // moved on meanwhile).
  const freshAt: BlockRef | undefined = atLatest
    ? { blockNumber: basis.blockNumber, blockHash: basis.blockHash }
    : finalBlock;
  // The evidence is in; the write is made under the account's lock, onto the record as it is then (attempt-write.ts):
  // a change from this read applies only when it is a legal transition from the current record. `hold` names the lock:
  // the record's own (lookup.ts), which is the account's.
  const hold = { lock: lock as string, budget } as const;
  const scopeKey = journalScope(efs.deployment);
  // Reorged out: this attempt was COMMITTED (not final), the latest block no longer shows its admission, and the block
  // it was seen at is no longer canonical. It goes back to SUBMISSION_POSSIBLE, never left as a stale COMMITTED. Sending it again is the user's choice (the same
  // plan is safe to send: AlreadyAdmitted if the original is re-included); reconcile keeps watching meanwhile.
  // Only a proven reorg moves it back: a block at the committedAt height with another hash (basis.reorgedSince). An
  // absence at the latest block proves nothing (the endpoint may lag), so a record without committedAt (from an SDK
  // before it) is never moved back here: it stays COMMITTED until the finalized read decides, COMMITTED final once a
  // finalized block shows it, or NOT_COMMITTED_PROVEN once one past the deadline lacks it. Never moved back either: a
  // final admission (a finalized block is not reorged out; a record without `final` is from an SDK before it, and is
  // final by the journal's rule). And only against the same current committedAt: the reorg was proven against the
  // block this read started from, so a record another reconcile moved meanwhile is never moved back by this one.
  if (
    record.stage === "COMMITTED" &&
    record.final === false &&
    outcome === "UNKNOWN" &&
    basis.reorgedSince !== undefined
  ) {
    const at = Date.now();
    const moved = await changeAttempt(journal, planId, scopeKey, hold, (cur) => {
      if (!reorgApplies(cur, record)) return undefined;
      const { committedAt: _gone, ...was } = cur;
      void _gone;
      return {
        ...was,
        stage: "SUBMISSION_POSSIBLE",
        final: false,
        history: [
          ...cur.history,
          { stage: "SUBMISSION_POSSIBLE", at, detail: `reorged out (basis ${basis.blockNumber})` },
        ],
      };
    });
    if (moved.status === "written")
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
    return unwritten(planId, moved, basis);
  }
  if (outcome !== "UNKNOWN") {
    const at = Date.now();
    const decided = await changeAttempt(journal, planId, scopeKey, hold, (cur) => {
      if (!settleApplies(cur, record, outcome, isFinal)) return undefined;
      const same = sameObservation(cur, record);
      // The block the admission is seen at: this read's (from the record it read) when the record is as it was read;
      // else the current record's own, or this read's own block (never one derived from an older copy).
      const at2 =
        outcome !== "COMMITTED"
          ? undefined
          : same
            ? committedAt
            : cur.stage === "COMMITTED" && plausibleBlock(cur.committedAt)
              ? cur.committedAt
              : freshAt;
      const { final: _drop, committedAt: _at, ...rest } = cur;
      void _drop;
      void _at;
      return {
        ...rest,
        stage: outcome,
        ...(outcome === "COMMITTED"
          ? { publication, final: isFinal, ...(at2 ? { committedAt: at2 } : {}) }
          : {}),
        history: [
          ...cur.history,
          { stage: outcome, at, detail: `basis ${basis.blockNumber}${isFinal ? " (final)" : ""}` },
        ],
      };
    });
    // Not written: a BUSY lock, or a record that moved on to something this read can't change (settled, discarded, or
    // changed meanwhile). The answer is then the current record's, never this read's alone; except a settled record
    // this read agrees with, answered as before.
    if (decided.status !== "written") {
      const cur = decided.status === "kept" ? decided.current : undefined;
      const agrees =
        cur !== undefined &&
        !isDiscarded(cur) &&
        cur.stage === outcome &&
        (outcome === "NOT_COMMITTED_PROVEN" || (cur.final !== false && isFinal));
      if (!agrees) return unwritten(planId, decided, basis);
    }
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

const DISCARDED_ANSWER = (planId: Hex): ReconcileResult => ({
  kind: "efs.reconcile",
  planId,
  outcome: "UNKNOWN",
  reason: reason("DISCARDED", "never", DISCARD_WORDS),
});

/** The answer a recorded clear gives (`discarded.cleared`): the outcome it proves, final, the discard's reason kept. */
function clearedAnswer(planId: Hex, by: ClearedBy, basis?: Basis): ReconcileResult {
  return {
    kind: "efs.reconcile",
    planId,
    outcome: by === "ADMITTED" ? "COMMITTED" : "NOT_COMMITTED_PROVEN",
    final: true,
    reason: reason("DISCARDED", "never", DISCARD_WORDS),
    ...(basis ? { basis } : {}),
  };
}

type ClearedBy = DiscardClear["by"];

/**
 * A discarded attempt (issue 90, §4). Kind (a), whose own calldata proves nothing: never read, UNKNOWN DISCARDED, for
 * good. Kind (b), whose calldata proves its lookup without its save's part (lookupOf, in its owner lock): read at the
 * finalized block only, and cleared (`discarded.cleared`, once, never removed) when that block shows it can never land
 * again: its admission (ADMITTED: COMMITTED), another plan's at its nonce (NONCE_TAKEN), or none past its nonzero
 * deadline (DEADLINE_PASSED); both NOT_COMMITTED_PROVEN. The answer keeps reason DISCARDED: the save stays
 * abandon-only, and the stage, plan, hash and history stay as they were, plus one history line. Nothing at the
 * latest block clears it, nor a receipt, the account's nonce, time or an abandon.
 */
async function reconcileDiscarded(
  efs: Efs,
  journal: Journal,
  record: AttemptRecord,
  planId: Hex,
  o: ReconcileOpts,
  scope: LookupScope,
  budget: LockBudget,
): Promise<ReconcileResult> {
  const was = clearOf(record);
  if (was) return clearedAnswer(planId, was.by);
  const prefix = `${journalScope(efs.deployment)}:`;
  const lock = scope.lock ?? attemptLock(record);
  const look = lock.startsWith(prefix)
    ? lookupOf(record, lock, planId)
    : ({ status: "unrecoverable" } as const);
  if (look.status === "unrecoverable") return DISCARDED_ANSWER(planId);
  const { deadline, digest } = look;
  const admission = encodeFunctionData({
    abi: ledgerReadsAbi,
    functionName: "publicationAt",
    args: [efs.deployment.ledger, look.principal, look.nonce],
  });
  const pin = await efs.at("latest", o);
  if (pin.status !== "VERIFIED")
    return {
      ...DISCARDED_ANSWER(planId),
      reason: pin.status === "UNKNOWN" ? pin.reason : reason("NOT_VERIFIED_DEPLOYMENT", "never"),
    };
  const basis = pin.basis;
  const d = efs.deployment;
  const r = await onEndpoint<{ by: ClearedBy; at: BlockRef } | undefined>(
    efs._internal.pool,
    async (s) => {
      // Only a finalized block clears: an endpoint without the tag, or a finalized block before the ledger (the reader
      // answers UNKNOWN there), clears nothing.
      const fin = await getBlock(s, "finalized");
      if (!fin.ok) return { ok: true, value: undefined };
      const atFinal = await admittedAt(s, d, admission, fin.value.hash);
      if (!atFinal.ok) return atFinal;
      const at = { blockNumber: fin.value.number, blockHash: fin.value.hash };
      const f = atFinal.value;
      if (!f.present) {
        if (deadline !== 0n && fin.value.timestamp > deadline)
          return {
            ok: false,
            retryElsewhere: true,
            reason: reason(
              "NOT_VERIFIED_DEPLOYMENT",
              "transient",
              "no ledger reader at a finalized block past the deadline",
            ),
          };
        return { ok: true, value: undefined };
      }
      if (f.publication !== 0n)
        return { ok: true, value: { by: f.digest === digest ? "ADMITTED" : "NONCE_TAKEN", at } };
      // A zero deadline is no deadline (LedgerIngress): never passed, however late the block.
      if (deadline !== 0n && fin.value.timestamp > deadline)
        return { ok: true, value: { by: "DEADLINE_PASSED", at } };
      return { ok: true, value: undefined };
    },
    o,
  );
  if (!r.ok) return { ...DISCARDED_ANSWER(planId), reason: r.reason, basis };
  if (!r.value)
    return {
      ...DISCARDED_ANSWER(planId),
      reason: reason(
        "DISCARDED",
        "after-reconcile",
        `${DISCARD_WORDS} No finalized block yet shows whether it can still go through.`,
      ),
      basis,
    };
  const clear = r.value;
  const now = Date.now();
  const written = await changeAttempt(
    journal,
    planId,
    journalScope(efs.deployment),
    { lock, budget },
    (cur) =>
      // Once, onto the record as read: a discarded record gains its clear and never loses it.
      isDiscarded(cur) && !clearOf(cur) && toJson(cur.plan) === toJson(record.plan)
        ? withClear(cur, clear, now)
        : undefined,
  );
  if (written.status === "written") return clearedAnswer(planId, clear.by, basis);
  if (written.status === "BUSY") return unwritten(planId, written, basis);
  const cur = written.current;
  const theirs = cur ? clearOf(cur) : undefined;
  return theirs ? clearedAnswer(planId, theirs.by) : unwritten(planId, written, basis);
}

/** @internal A discarded record gaining its clear, and one history line; nothing else changes (issue 90). */
export const withClear = (
  cur: AttemptRecord,
  clear: { by: ClearedBy; at: BlockRef },
  now: number,
): AttemptRecord => ({
  ...cur,
  discarded: { ...(cur.discarded as { at: number }), cleared: clear },
  history: [
    ...cur.history,
    {
      stage: cur.stage,
      at: now,
      detail: `discarded attempt cleared: ${clear.by} at finalized block ${clear.at.blockNumber}`,
    },
  ],
});

/**
 * The current record is as the reconcile read it, for what its verdict was derived from: the stage, finality, block
 * seen at, discard and transaction hash.
 */
const sameObservation = (cur: AttemptRecord, read: AttemptRecord): boolean =>
  samePlan(cur, read) &&
  cur.stage === read.stage &&
  cur.final === read.final &&
  sameBlock(cur.committedAt, read.committedAt) &&
  isDiscarded(cur) === isDiscarded(read);

/** The plan the verdict was looked up from (its principal, nonce, deadline and digest) is the current record's. */
const samePlan = (cur: AttemptRecord, read: AttemptRecord): boolean =>
  toJson(cur.plan) === toJson(read.plan);

const sameBlock = (a: BlockRef | undefined, b: BlockRef | undefined): boolean =>
  a === undefined || b === undefined
    ? a === b
    : a.blockNumber === b.blockNumber && lower(a.blockHash) === lower(b.blockHash);

/**
 * @internal The legal transitions for a decided verdict (issue 82: transitions, never a ranking of stages). Never over a
 * discard; over a settled outcome (NOT_COMMITTED_PROVEN, or COMMITTED at a finalized block, a record without `final`
 * from an SDK before it included) only the same outcome again, onto the record as read. Over a record still on its way (or NOT_SENT) or COMMITTED not yet final: yes when the
 * record is as it was read; when it moved on meanwhile, only a verdict that holds whatever it moved to, a finalized one
 * (COMMITTED final, or NOT_COMMITTED_PROVEN, which only finalized reads decide).
 */
export function settleApplies(
  cur: AttemptRecord,
  read: AttemptRecord,
  outcome: "COMMITTED" | "NOT_COMMITTED_PROVEN",
  final: boolean,
): boolean {
  if (isDiscarded(cur) || !samePlan(cur, read)) return false;
  // A settled outcome takes only itself again, from the record as read (as before 0.1: a check of a settled record
  // records that check), never another verdict.
  if (cur.stage === "NOT_COMMITTED_PROVEN" || (cur.stage === "COMMITTED" && cur.final !== false))
    return (
      sameObservation(cur, read) && outcome === cur.stage && (outcome !== "COMMITTED" || final)
    );
  if (sameObservation(cur, read)) return true;
  return outcome === "NOT_COMMITTED_PROVEN" || final;
}

/**
 * @internal A proven reorg moves a provisional COMMITTED back only from the same current committedAt the reorg was
 * proven against (the record as the reconcile read it), never one another reconcile moved meanwhile, never a final
 * one, never a discarded one.
 */
export function reorgApplies(cur: AttemptRecord, read: AttemptRecord): boolean {
  return (
    !isDiscarded(cur) &&
    samePlan(cur, read) &&
    cur.stage === "COMMITTED" &&
    cur.final === false &&
    plausibleBlock(cur.committedAt) &&
    sameBlock(cur.committedAt, read.committedAt)
  );
}

/**
 * A reconcile whose write did not land: the answer from the record as it is now (re-read under the lock), or, when the
 * lock was BUSY or the record is still undecided, UNKNOWN with nothing written. Never this read's verdict alone, and
 * never with this read's basis (PR 83, Codex): the winner's verdict was not read at it, so it carries no basis and its
 * evidence is the record's own (committedAt). Only BUSY keeps the basis, which nothing records as a check.
 */
function unwritten(planId: Hex, w: ChangeResult, basis: Basis): ReconcileResult {
  if (w.status === "BUSY")
    return {
      kind: "efs.reconcile",
      planId,
      outcome: "UNKNOWN",
      reason: reason(
        "BUSY",
        "transient",
        "another call held this account's journal past the wait (a send, perhaps waiting on the wallet): nothing was written; reconcile again later, not at once",
      ),
      basis,
    };
  const cur = w.status === "kept" ? w.current : w.after;
  if (cur && isDiscarded(cur))
    return {
      kind: "efs.reconcile",
      planId,
      outcome: "UNKNOWN",
      reason: reason("DISCARDED", "never", DISCARD_WORDS),
    };
  if (cur?.stage === "COMMITTED")
    return {
      kind: "efs.reconcile",
      planId,
      outcome: "COMMITTED",
      final: cur.final !== false,
      ...(cur.publication !== undefined ? { publication: cur.publication } : {}),
    };
  if (cur?.stage === "NOT_COMMITTED_PROVEN")
    return { kind: "efs.reconcile", planId, outcome: "NOT_COMMITTED_PROVEN", final: true };
  return {
    kind: "efs.reconcile",
    planId,
    outcome: "UNKNOWN",
    reason: reason(
      "NOT_YET_DECIDABLE",
      "after-reconcile",
      "the attempt changed while it was read: nothing was written; reconcile again",
    ),
  };
}
