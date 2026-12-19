// SPDX-License-Identifier: MIT
// The discarded-attempt advisory (issue 90, docs/design/discarded-attempt-advisory.md). A discarded attempt may still
// land, and a later send at its ledger nonce then reverts and pays its fee. This journal's discarded attempts of one
// lock (chain and genesis, realm, ledger, account) are what a review shows, and what a send checks again under the
// lock before the wallet is asked: the send goes only when every attempt still at risk is one the person reviewed.
// Journal facts only: another device's journal is never known. Nothing here reads a chain.
import { keccak256 } from "viem";
import { EfsFault, type Reason, reason } from "../core/errors.js";
import { type Hex, isTransactionHash, isWord, lower, type PrincipalId } from "../core/hex.js";
import { toJson } from "../core/json.js";
import { utf8Encode } from "../core/platform.js";
import type { GuardMode } from "./guard.js";
import {
  type AttemptRecord,
  type BlockRef,
  isDiscarded,
  type Journal,
  type SequenceRecord,
} from "./journal.js";
import { lookupOf } from "./lookup.js";

/** How a discarded attempt was proven unable to land: the ledger evidence, at a finalized block. */
export type DiscardClearedBy = "ADMITTED" | "NONCE_TAKEN" | "DEADLINE_PASSED";

/** One discarded attempt, as this journal records it. Plain data. */
export interface DiscardedAttempt {
  planId: Hex;
  /** When this device stopped tracking it (`discarded.at`, milliseconds since the epoch). */
  discardedAt: number;
  /** Its stage as recorded: the discard freezes it. */
  stage: "SUBMISSION_POSSIBLE" | "SUBMITTED";
  /** The transaction hash its record holds, when well formed. Never read to decide anything: the record is damaged. */
  untrustedTxHash?: Hex;
  /** The open save it is a part of, when this journal knows it. */
  sequenceId?: Hex;
  /** What its own calldata proves (lookupOf, without a save's part): its ledger nonce and deadline, or nothing. */
  proves: { nonce: bigint; deadline: bigint } | null;
  /** The future: can a new send still collide with it? Cleared only by finalized ledger evidence. */
  collision: { state: "UNKNOWN" } | { state: "CLEARED"; by: DiscardClearedBy; at: BlockRef };
  /** The past: what happened to it, from finalized ledger evidence only. */
  outcome: "UNKNOWN" | "COMMITTED" | "NOT_COMMITTED_PROVEN";
  /** Set while the person hides its warning. Changes no evidence: `collision` and `outcome` stay as they are. */
  hidden?: { at: number };
}

/**
 * What this journal knows of discarded attempts that may still land, for one lock (writer.discardAdvisory, and the
 * `advisory` of every planner's PLANNED answer, a review and an open save's progress). Plain data, outside the plan:
 * no plan's id, digest or calldata depends on it. Show the line above a paying press while `active` is not empty;
 * hand the object the person saw back as SendOpts.reviewedAdvisory.
 */
export interface DiscardAdvisory {
  kind: "efs.discardAdvisory";
  /** The lock it covers (lockKey): efs:<chain>[@<genesis>]:<realm>:<ledger>:<account>. */
  lock: string;
  /**
   * "UNKNOWN": at least one attempt may still land. "NONE": none can. "UNREAD": the journal could not be read, so
   * nothing is known; an UNREAD advisory acknowledges no attempt when handed back.
   */
  risk: "NONE" | "UNKNOWN" | "UNREAD";
  /** The planIds whose collision is UNKNOWN and that are not hidden: what the line shows. */
  active: readonly Hex[];
  /** keccak256 of the lock, the risk and the sorted UNKNOWN planIds: a memo key for a UI. The SDK never compares it. */
  id: Hex;
  /** Every discarded attempt of this lock in this journal, oldest discard first. */
  attempts: readonly DiscardedAttempt[];
}

/** What a planner needs of a writer to attach the advisory to its PLANNED answer: an EfsWriter has it. */
export interface AdvisoryWriter {
  /** This journal's advisory for the writer's account on this deployment (EfsWriter.discardAdvisory). */
  discardAdvisory(): Promise<DiscardAdvisory>;
}

/**
 * The writer a planner takes: an EfsWriter, or any object with these members. `discardAdvisory` is required, so every
 * PLANNED answer carries the advisory (an app passing its own object must add it: EfsWriter.discardAdvisory).
 */
export interface PlannerWriter extends AdvisoryWriter {
  readonly principal: PrincipalId;
  readonly guard?: GuardMode;
}

/** @internal The discarded records among `records` (a lock's unresolved attempts). */
export const discardedOf = (records: readonly AttemptRecord[]): AttemptRecord[] =>
  records.filter((r) => isDiscarded(r));

const clearedOf = (r: AttemptRecord): { by: DiscardClearedBy; at: BlockRef } | undefined => {
  const c = (r.discarded as { cleared?: unknown } | undefined)?.cleared as
    | { by?: unknown; at?: { blockNumber?: unknown; blockHash?: unknown } }
    | undefined;
  if (!c || (c.by !== "ADMITTED" && c.by !== "NONCE_TAKEN" && c.by !== "DEADLINE_PASSED"))
    return undefined;
  const at = c.at;
  if (typeof at?.blockNumber !== "bigint" || !isWord(at.blockHash)) return undefined;
  return { by: c.by, at: { blockNumber: at.blockNumber, blockHash: lower(at.blockHash) } };
};

const hiddenOf = (r: AttemptRecord): { at: number } | undefined => {
  const h = (r.discarded as { hidden?: { at?: unknown } } | undefined)?.hidden;
  return typeof h?.at === "number" ? { at: h.at } : undefined;
};

/**
 * @internal The planIds (lower case) whose collision is UNKNOWN: a discarded record of the lock with no well-formed
 * clearing evidence. What the send compares under the lock; a hidden attempt still counts.
 */
export const unknownIds = (records: readonly AttemptRecord[]): Set<string> =>
  new Set(
    discardedOf(records)
      .filter((r) => clearedOf(r) === undefined)
      .map((r) => lower(r.planId)),
  );

const idOf = (lock: string, risk: DiscardAdvisory["risk"], ids: readonly string[]): Hex =>
  keccak256(utf8Encode(toJson([lock, risk, [...ids].sort()])));

/** @internal The advisory of `lock` from its unresolved records and its open saves (no read here). */
export function advisoryFrom(
  lock: string,
  records: readonly AttemptRecord[],
  open: readonly SequenceRecord[],
): DiscardAdvisory {
  const attempts = discardedOf(records)
    .map((r): DiscardedAttempt => {
      const look = lookupOf(r, lock, r.planId);
      const cleared = clearedOf(r);
      const hidden = hiddenOf(r);
      const id = lower(r.planId);
      const seq = open.find((q) => q.parts.some((p) => isWord(p.planId) && lower(p.planId) === id));
      return {
        planId: id,
        discardedAt: (r.discarded as { at: number }).at,
        stage: r.stage as DiscardedAttempt["stage"],
        ...(isTransactionHash(r.txHash) ? { untrustedTxHash: lower(r.txHash) } : {}),
        ...(seq ? { sequenceId: seq.sequenceId } : {}),
        proves:
          look.status === "unrecoverable" ? null : { nonce: look.nonce, deadline: look.deadline },
        collision: cleared ? { state: "CLEARED", ...cleared } : { state: "UNKNOWN" },
        outcome: !cleared
          ? "UNKNOWN"
          : cleared.by === "ADMITTED"
            ? "COMMITTED"
            : "NOT_COMMITTED_PROVEN",
        ...(hidden ? { hidden } : {}),
      };
    })
    .sort((a, b) => a.discardedAt - b.discardedAt || (a.planId < b.planId ? -1 : 1));
  const unknown = attempts.filter((a) => a.collision.state === "UNKNOWN").map((a) => a.planId);
  const risk = unknown.length > 0 ? "UNKNOWN" : "NONE";
  return {
    kind: "efs.discardAdvisory",
    lock,
    risk,
    active: attempts
      .filter((a) => a.collision.state === "UNKNOWN" && !a.hidden)
      .map((a) => a.planId),
    id: idOf(lock, risk, unknown),
    attempts,
  };
}

/** @internal The UNREAD advisory: the journal could not be read, so nothing is known (never NONE). */
export const unreadAdvisory = (lock: string): DiscardAdvisory => ({
  kind: "efs.discardAdvisory",
  lock,
  risk: "UNREAD",
  active: [],
  id: idOf(lock, "UNREAD", []),
  attempts: [],
});

/** @internal Read the advisory of `lock`: never throws; a journal that can't be read answers UNREAD. */
export async function readAdvisory(journal: Journal, lock: string): Promise<DiscardAdvisory> {
  try {
    const records = await journal.unresolved(lock);
    const open = discardedOf(records).length > 0 ? await journal.openSequences(lock) : [];
    return advisoryFrom(lock, records, open);
  } catch {
    return unreadAdvisory(lock);
  }
}

/**
 * @internal The planIds a reviewed advisory acknowledges: its attempts whose collision was UNKNOWN when the person saw
 * them, lower case. None for an UNREAD advisory, or none handed back.
 */
export function reviewedIds(reviewed: DiscardAdvisory | undefined): Set<string> {
  if (!reviewed || reviewed.risk === "UNREAD") return new Set();
  return new Set(
    reviewed.attempts.filter((a) => a.collision?.state === "UNKNOWN").map((a) => lower(a.planId)),
  );
}

/** @internal Throws MISUSE when SendOpts.reviewedAdvisory is not an advisory, or names another lock than `lock`. */
export function checkReviewed(reviewed: unknown, lock?: string): void {
  if (reviewed === undefined) return;
  const a = reviewed as Partial<DiscardAdvisory> | null;
  if (
    a?.kind !== "efs.discardAdvisory" ||
    typeof a.lock !== "string" ||
    (a.risk !== "NONE" && a.risk !== "UNKNOWN" && a.risk !== "UNREAD") ||
    !Array.isArray(a.attempts) ||
    a.attempts.some((x) => !isWord((x as { planId?: unknown } | null)?.planId))
  )
    throw new EfsFault(
      "MISUSE",
      "reviewedAdvisory is the DiscardAdvisory a review showed (kind efs.discardAdvisory)",
    );
  if (lock !== undefined && a.lock.toLowerCase() !== lock.toLowerCase())
    throw new EfsFault(
      "MISUSE",
      "reviewedAdvisory belongs to another account or deployment than this send",
    );
}

/**
 * @internal The recheck under the lock, from the records the send already read: undefined when every attempt still at
 * risk was reviewed (a shrink included), else the ids that were not.
 */
export function unreviewed(
  records: readonly AttemptRecord[],
  reviewed: DiscardAdvisory | undefined,
): string[] {
  const ok = reviewedIds(reviewed);
  return [...unknownIds(records)].filter((id) => !ok.has(id));
}

/** @internal ADVISORY_CHANGED's reason: the person must see the current advisory before this step is sent. */
export const advisoryChanged = (advisory: DiscardAdvisory, fresh: readonly string[]): Reason => ({
  ...reason(
    "ADVISORY_CHANGED",
    "after-review",
    `${fresh.length === 1 ? "an earlier transaction from this account was" : `${fresh.length} earlier transactions from this account were`} discarded since this was reviewed, and could still go through: nothing was sent for this step. Show the review again with the current advisory, and send it (reviewedAdvisory) on the person's press`,
  ),
  advisory,
});
