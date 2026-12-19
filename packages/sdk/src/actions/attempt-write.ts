// SPDX-License-Identifier: MIT
// The one place an attempt record is changed after it is first written (issue 82, docs/adr/0006). Evidence (an RPC
// read) is gathered outside; then, holding the account's submission lock, the record is read again and a change is
// applied to that CURRENT record only when it is a legal transition from it. A change is a pure function of the
// current record, so nothing from an older copy is merged back: history, notices, batch fields, passedHold and the
// submission evidence stay as the current record has them.
import { type Hex, isTransactionHash, lower } from "../core/hex.js";
import { toJson } from "../core/json.js";
import {
  type AttemptRecord,
  atomicWrites,
  attemptIn,
  isDiscarded,
  type Journal,
  type ReceiptSeen,
} from "./journal.js";

/**
 * Who holds the account's lock for a write: the caller already does (`held`: sendPlan and the batch send, whose nonce
 * rule notes receipts inside their own section), or the write takes it: waiting as `wait` says, or out of the public
 * call's shared `budget` (issue 86).
 */
export type LockHold =
  | { held: true }
  | { lock: string; wait: boolean | number }
  | { lock: string; budget: LockBudget };

/**
 * The default TOTAL time one public call (a reconcile, resume, abandon, reconcileSequence, runSequence) waits for the
 * account's lock to write what it reads (receipt reports and verdicts), across all its writes (issue 86, Codex's
 * ruling). The write section itself takes milliseconds, so a holder longer than this is a send waiting on a person's
 * wallet, and a ledger read's result must not wait on a person. Only lock waiting counts, never RPC time. Past it the
 * write is BUSY: nothing is written, the call stops its pass there, and a later check reads again.
 */
export const RECORD_WRITE_WAIT_MS = 300;

/**
 * One public call's account-lock waiting for its reconciliation writes: `left` of RECORD_WRITE_WAIT_MS, and `busy` once
 * a write met the lock held past it (the call stops its pass: no further write, wait, sleep or send). `wait`: the
 * caller's own waitForLock, which each write uses as given (it never draws on the budget).
 */
export type LockBudget = { left: number; busy: boolean; wait?: boolean | number };

/** A new call's budget: RECORD_WRITE_WAIT_MS in all, or the caller's own `waitForLock` for each write. */
export const lockBudget = (waitForLock?: boolean | number): LockBudget => ({
  left: RECORD_WRITE_WAIT_MS,
  busy: false,
  ...(waitForLock !== undefined ? { wait: waitForLock } : {}),
});

export type AttemptChange = (current: AttemptRecord) => AttemptRecord | undefined;

export type ChangeResult =
  /** The account's lock was held by another call past the wait: nothing was read or written. */
  | { status: "BUSY" }
  /** `after` replaced `before` (the record as read under the lock). */
  | { status: "written"; before: AttemptRecord; after: AttemptRecord }
  /**
   * Nothing written: no record (`current` absent), the change did not apply to the current record, or (`conflict`) the
   * journal's conditional write refused twice (another context wrote between the read and the write).
   */
  | { status: "kept"; current?: AttemptRecord; conflict?: true };

/**
 * Replace `expected` by `next`: in one atomic step where the journal's lock is not exclusive (atomicWrites,
 * Journal.replaceIf); else as the lock holder, whose read under the lock is the current record.
 */
export async function replaceAttempt(
  journal: Journal,
  expected: AttemptRecord | undefined,
  next: AttemptRecord,
): Promise<boolean> {
  if (atomicWrites(journal) && journal.replaceIf) return journal.replaceIf(expected, next);
  await journal.put(next);
  return true;
}

/**
 * Apply `change` to the current record of `planId` (in `scope`, when given: attemptIn), holding the account's lock (taken here unless `hold`
 * says it is held). At most two tries when a conditional write is refused, then `conflict`: never an unbounded retry.
 */
export async function changeAttempt(
  journal: Journal,
  planId: Hex,
  scope: string | undefined,
  hold: LockHold,
  change: AttemptChange,
): Promise<ChangeResult> {
  const read = () =>
    scope === undefined ? journal.get(planId) : attemptIn(journal, planId, scope);
  const section = async (): Promise<ChangeResult> => {
    for (let tries = 0; tries < 2; tries++) {
      const current = await read();
      if (!current) return { status: "kept" };
      const next = change(current);
      if (!next) return { status: "kept", current };
      if (await replaceAttempt(journal, current, next))
        return { status: "written", before: current, after: next };
    }
    const current = await read();
    return { status: "kept", ...(current ? { current } : {}), conflict: true };
  };
  if ("held" in hold) return section();
  if ("budget" in hold) {
    const b = hold.budget;
    if (b.busy) return { status: "BUSY" }; // this call's pass already met the lock held: it writes nothing more
    const wait = b.wait ?? (b.left > 0 ? b.left : false);
    const asked = Date.now();
    let waited: number | undefined;
    const got = await journal.withLock(hold.lock, wait, () => {
      waited = Date.now() - asked;
      return section();
    });
    if (b.wait === undefined) b.left -= waited ?? Date.now() - asked; // lock waiting only, never the section
    if (got === "BUSY") {
      b.busy = true;
      return { status: "BUSY" };
    }
    return got;
  }
  const got = await journal.withLock(hold.lock, hold.wait, section);
  return got === "BUSY" ? { status: "BUSY" } : got;
}

/**
 * The receipt report's transition: keep `seen` as the record's last receipt only while it is the attempt that hash was
 * read for (the same txHash), still on its way (SUBMISSION_POSSIBLE or SUBMITTED) and not discarded. A "none" never
 * replaces a mined receipt of the same hash (a late read never erases a stronger observation).
 */
export const receiptChange =
  (txHash: Hex, seen: ReceiptSeen): AttemptChange =>
  (r) => {
    if (!isTransactionHash(r.txHash) || lower(r.txHash) !== lower(txHash)) return undefined;
    if (r.stage !== "SUBMISSION_POSSIBLE" && r.stage !== "SUBMITTED") return undefined;
    if (isDiscarded(r)) return undefined;
    const kept = r.receipt;
    if (
      seen.status === "none" &&
      kept &&
      kept.status !== "none" &&
      typeof kept.txHash === "string" &&
      lower(kept.txHash) === lower(txHash)
    )
      return undefined;
    return { ...r, receipt: { ...seen, txHash: r.txHash } };
  };

/** Two records are the same stored record (the journal's own encoding). */
export const sameRecord = (a: AttemptRecord | undefined, b: AttemptRecord | undefined): boolean =>
  (a ? toJson(a) : undefined) === (b ? toJson(b) : undefined);

/**
 * A send's own write after its write-ahead, holding the lock it wrote that record under: `next` replaces `mine` (the
 * record it wrote) only while that is still the stored record. Where a journal's lock can't exclude another context
 * and that context moved the record on (reconcile committed it), the stronger current record stays: a skipped write
 * here leaves what a failed one would (the write-ahead covers it; reconcile decides).
 */
export async function ownWrite(
  journal: Journal,
  mine: AttemptRecord,
  next: AttemptRecord,
): Promise<void> {
  await replaceAttempt(journal, mine, next);
}
