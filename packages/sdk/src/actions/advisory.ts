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
import { changeAttempt, sameRecord } from "./attempt-write.js";
import type { GuardMode } from "./guard.js";
import {
  type AttemptRecord,
  attemptIn,
  attemptLock,
  type BlockRef,
  clearOf,
  type DiscardClear,
  isDiscarded,
  isLockKey,
  isSettled,
  type Journal,
  type SequenceRecord,
  scopeOfLock,
  withOwnerLock,
} from "./journal.js";
import { lookupOf } from "./lookup.js";

/** How a discarded attempt was proven unable to land: the ledger evidence, at a finalized block. */
export type DiscardClearedBy = DiscardClear["by"];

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
  /**
   * keccak256 of the lock, the risk, the sorted UNKNOWN planIds and the sorted `active` ones: a memo key for a UI, so
   * it changes whenever what the line shows changes (a hide or a restore too). The SDK never compares it.
   */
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

const clearedOf = clearOf;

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

/**
 * A display memo: the lock, the risk, the UNKNOWN planIds and the active ones (each sorted), so it changes whenever what
 * the line shows changes, a hide or a restore included. The SDK never compares it.
 */
const idOf = (
  lock: string,
  risk: DiscardAdvisory["risk"],
  ids: readonly string[],
  active: readonly string[],
): Hex => keccak256(utf8Encode(toJson([lock, risk, [...ids].sort(), [...active].sort()])));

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
  const active = attempts
    .filter((a) => a.collision.state === "UNKNOWN" && !a.hidden)
    .map((a) => a.planId);
  return {
    kind: "efs.discardAdvisory",
    lock,
    risk,
    active,
    id: idOf(lock, risk, unknown, active),
    attempts,
  };
}

/** @internal The UNREAD advisory: the journal could not be read, so nothing is known (never NONE). */
export const unreadAdvisory = (lock: string): DiscardAdvisory => ({
  kind: "efs.discardAdvisory",
  lock,
  risk: "UNREAD",
  active: [],
  id: idOf(lock, "UNREAD", [], []),
  attempts: [],
});

/**
 * @internal Read the advisory of `lock`: the lock's unresolved attempts, and its open saves (which name each discarded
 * part, and find a legacy discard whose plan lock fields are damaged). Never throws: a journal that can't be read
 * answers UNREAD. A legacy discard found through its open save gains that save's lock (backfillOwners).
 */
export async function readAdvisory(journal: Journal, lock: string): Promise<DiscardAdvisory> {
  try {
    const records = await journal.unresolved(lock);
    const open = await journal.openSequences(lock);
    const legacy = await legacyParts(journal, records, open);
    if (legacy.length > 0) await backfillOwners(journal, lock, legacy);
    return advisoryFrom(lock, [...records, ...legacy.map((l) => l.record)], open);
  } catch {
    return unreadAdvisory(lock);
  }
}

/**
 * @internal The press's view, holding the account's lock (sendPlan, the batch send): `records` (the lock's unresolved
 * attempts) and the legacy discards its open saves `open` name (legacyParts), the same discovery as readAdvisory, so a
 * press never sees less than a review did. Each legacy discard gains its owner lock here, under the held lock, on the
 * record as read; a press never depends on an earlier review's write. A get per discarded part `records` missed, and
 * none when no open save has one.
 */
export async function pressRecords(
  journal: Journal,
  records: readonly AttemptRecord[],
  open: readonly SequenceRecord[],
): Promise<readonly AttemptRecord[]> {
  const legacy = await legacyParts(journal, records, open);
  if (legacy.length === 0) return records;
  await writeOwners(journal, legacy);
  return [...records, ...legacy.map((l) => l.record)];
}

/**
 * The discarded parts of `open` saves that `records` (the lock's unresolved attempts) missed: a discard from before the
 * owner lock (issue 90) whose plan lock fields are damaged, so its plan names no lock. Read by plan id; never another
 * journal scope's row (a save's part is this scope's by its save).
 */
async function legacyParts(
  journal: Journal,
  records: readonly AttemptRecord[],
  open: readonly SequenceRecord[],
): Promise<{ record: AttemptRecord; owner: string }[]> {
  const seen = new Set(records.map((r) => lower(r.planId)));
  const out: { record: AttemptRecord; owner: string }[] = [];
  for (const q of open)
    for (const p of q.parts) {
      if (p.discarded !== true || !isWord(p.planId) || seen.has(lower(p.planId))) continue;
      seen.add(lower(p.planId));
      const r = await journal.get(p.planId);
      if (r && isDiscarded(r) && !isSettled(r) && !isLockKey(r.discarded?.lock))
        out.push({ record: r, owner: q.lock });
    }
  return out;
}

/**
 * Write each legacy discard's owner lock (the lock of the open save that holds it), under the account's lock, only on
 * the record as read and only while it still has none: then it is found by its owner lock after its save closes.
 * Best effort: when the lock is held (a send in progress, or this call's own) nothing is written now; that send, which
 * finds it the same way (pressRecords), or a later read writes it. The advisory includes the record either way.
 */
async function backfillOwners(
  journal: Journal,
  lock: string,
  legacy: readonly { record: AttemptRecord; owner: string }[],
): Promise<void> {
  await journal.withLock(lock, false, () => writeOwners(journal, legacy));
}

/** Each legacy discard's owner lock, written with the account's lock already held: on the record as read, once. */
async function writeOwners(
  journal: Journal,
  legacy: readonly { record: AttemptRecord; owner: string }[],
): Promise<void> {
  for (const { record, owner } of legacy)
    await changeAttempt(journal, record.planId, undefined, { held: true }, (cur) =>
      sameRecord(cur, record) && !isLockKey(cur.discarded?.lock)
        ? withOwnerLock(cur, owner)
        : undefined,
    );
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
  // Every attempt at risk now was at risk in the review (a shrink is fine) ...
  const ok = reviewedIds(reviewed);
  const out = new Set([...unknownIds(records)].filter((id) => !ok.has(id)));
  // ... and every one whose warning shows now was shown by it: a warning hidden when reviewed and restored since (in
  // any tab) is reviewed again. Shown then and hidden since is a shrink.
  const shown = shownIds(reviewed);
  for (const id of activeIds(records)) if (!shown.has(id)) out.add(id);
  return [...out];
}

/** The planIds (lower case) whose warning shows: collision UNKNOWN and not hidden (DiscardAdvisory.active). */
const activeIds = (records: readonly AttemptRecord[]): string[] =>
  discardedOf(records)
    .filter((r) => clearedOf(r) === undefined && hiddenOf(r) === undefined)
    .map((r) => lower(r.planId));

/** The planIds a reviewed advisory showed (its `active`), lower case; none for UNREAD or none handed back. */
const shownIds = (reviewed: DiscardAdvisory | undefined): Set<string> => {
  if (!reviewed || reviewed.risk === "UNREAD" || !Array.isArray(reviewed.active)) return new Set();
  return new Set(reviewed.active.filter((id) => isWord(id)).map((id) => lower(id)));
};

/** @internal ADVISORY_CHANGED's reason: the person must see the current advisory before this step is sent. */
export const advisoryChanged = (advisory: DiscardAdvisory, fresh: readonly string[]): Reason => ({
  ...reason(
    "ADVISORY_CHANGED",
    "after-review",
    `${fresh.length === 1 ? "an earlier discarded transaction from this account that could still go through was" : `${fresh.length} earlier discarded transactions from this account that could still go through were`} not shown in the review (discarded since, or its warning turned back on): nothing was sent for this step. Show the review again with the current advisory, and send it (reviewedAdvisory) on the person's press`,
  ),
  advisory,
});

/**
 * What to tell the person before the hide press (Codex's words, issue 90). Show the last sentence only where the app
 * has a save history that can turn the warning back on.
 */
export const HIDE_WARNING_WORDS =
  "The earlier transaction could still go through and cost you a fee. Hiding this warning does not cancel it. You can turn the warning back on in save history.";

/**
 * writer.hideDiscardWarning's answer. HIDDEN or SHOWN: the attempt's warning is now hidden or shown (now, or already).
 * REFUSED: nothing changed (NOT_IN_JOURNAL: no discarded attempt of this account with this plan id; INVALID: not
 * discarded, or its calldata proves its lookup, so reconcile can clear it instead). BUSY: another call held this
 * account's lock past the wait.
 */
export type HideResult =
  | { kind: "efs.hideDiscardWarning"; planId: Hex; status: "HIDDEN" | "SHOWN" }
  | { kind: "efs.hideDiscardWarning"; planId: Hex; status: "REFUSED"; reason: Reason }
  | { kind: "efs.hideDiscardWarning"; planId: Hex; status: "BUSY" };

/** A discarded record with its warning hidden (`hidden`) or shown again, and one history line; nothing else changes. */
const withHidden = (cur: AttemptRecord, hidden: boolean, at: number): AttemptRecord => {
  const { hidden: _was, ...rest } = cur.discarded as { at: number; hidden?: unknown };
  void _was;
  return {
    ...cur,
    discarded: hidden ? { ...rest, hidden: { at } } : rest,
    history: [
      ...cur.history,
      {
        stage: cur.stage,
        at,
        detail: hidden
          ? "discarded attempt's warning hidden by the person: it may still land, and nothing was cancelled"
          : "discarded attempt's warning shown again by the person",
      },
    ],
  };
};

/**
 * @internal writer.hideDiscardWarning: hide (or show again) the warning of one discarded attempt of kind (a), whose
 * calldata proves nothing, so no ledger read can ever clear it. Under the account's lock. It changes no evidence: the
 * collision and outcome stay UNKNOWN, and the press still counts it (a hide in another tab returns no review). It
 * never mutes another attempt.
 */
export async function hideDiscardWarning(
  journal: Journal,
  lock: string,
  planId: Hex,
  o: { hidden: boolean; waitForLock?: boolean | number },
): Promise<HideResult> {
  if (!isWord(planId))
    throw new EfsFault(
      "MISUSE",
      `hideDiscardWarning takes a plan id (a 32-byte hex word); got ${String(planId)}`,
    );
  if (typeof o?.hidden !== "boolean")
    throw new EfsFault("MISUSE", "hideDiscardWarning takes { hidden: true } or { hidden: false }");
  const kind = "efs.hideDiscardWarning" as const;
  const refused = (code: "INVALID" | "NOT_IN_JOURNAL", detail: string): HideResult => ({
    kind,
    planId,
    status: "REFUSED",
    reason: reason(code, "never", `${detail}; nothing was changed`),
  });
  const got = await journal.withLock(
    lock,
    o.waitForLock ?? false,
    async (): Promise<HideResult> => {
      const record = await attemptIn(journal, planId, scopeOfLock(lock));
      if (!record || attemptLock(record) !== lock)
        return refused(
          "NOT_IN_JOURNAL",
          "this account's journal holds no attempt with this plan id",
        );
      if (!isDiscarded(record)) return refused("INVALID", "this attempt is not discarded");
      if (lookupOf(record, lock, planId).status !== "unrecoverable")
        return refused(
          "INVALID",
          "this attempt's calldata proves its lookup: reconcile clears it from the ledger",
        );
      const status = o.hidden ? "HIDDEN" : "SHOWN";
      if ((hiddenOf(record) !== undefined) === o.hidden) return { kind, planId, status };
      const at = Date.now();
      const w = await changeAttempt(journal, planId, scopeOfLock(lock), { held: true }, (cur) =>
        sameRecord(cur, record) ? withHidden(cur, o.hidden, at) : undefined,
      );
      return w.status === "written" ? { kind, planId, status } : { kind, planId, status: "BUSY" };
    },
  );
  return got === "BUSY" ? { kind, planId, status: "BUSY" } : got;
}
