// SPDX-License-Identifier: MIT
// The legal transitions of an attempt record (efs-project/sdk-v2 issue 82; docs/adr/0006): a change from evidence read
// earlier applies to the record as it is now only when it is legal from there. Transitions, never a ranking of stages.
import { describe, expect, it } from "vitest";
import { changeAttempt, receiptChange } from "../src/actions/attempt-write.ts";
import { type AttemptRecord, lockKey, memoryJournal } from "../src/actions/journal.ts";
import { reorgApplies, settleApplies } from "../src/actions/reconcile.ts";
import type { Hex } from "../src/core/hex.ts";
import { SAMPLE } from "./journal-contract.ts";

const TX = `0x${"77".repeat(32)}` as Hex;
const at = (n: bigint) => ({
  blockNumber: n,
  blockHash: `0x${n.toString(16).padStart(64, "0")}` as Hex,
});
const rec = (over: Partial<AttemptRecord>): AttemptRecord => ({
  ...SAMPLE,
  stage: "SUBMITTED",
  txHash: TX,
  history: [{ stage: "SUBMITTED", at: 1 }],
  ...over,
});
const mined = { status: "success" as const, at: at(5n) };
const none = { status: "none" as const, readAt: 9 };

describe("the receipt report (receiptChange)", () => {
  it("is kept only on the attempt it was read for, on its way, not discarded", () => {
    expect(receiptChange(TX, mined)(rec({}))?.receipt).toEqual({ ...mined, txHash: TX });
    expect(
      receiptChange(TX, mined)(rec({ txHash: `0x${"66".repeat(32)}` as Hex })),
    ).toBeUndefined();
    expect(receiptChange(TX, mined)(rec({ stage: "COMMITTED", final: false }))).toBeUndefined();
    expect(receiptChange(TX, mined)(rec({ stage: "NOT_COMMITTED_PROVEN" }))).toBeUndefined();
    expect(receiptChange(TX, mined)(rec({ discarded: { at: 2 } }))).toBeUndefined();
  });
  it("a late 'none' never erases a mined receipt of the same hash", () => {
    expect(receiptChange(TX, none)(rec({ receipt: { ...mined, txHash: TX } }))).toBeUndefined();
    expect(receiptChange(TX, none)(rec({}))?.receipt).toEqual({ ...none, txHash: TX });
    expect(receiptChange(TX, mined)(rec({ receipt: { ...none, txHash: TX } }))?.receipt).toEqual({
      ...mined,
      txHash: TX,
    });
  });
});

describe("a decided verdict (settleApplies)", () => {
  const read = rec({});
  it("never over a discard or a settled outcome, legacy COMMITTED with final absent included", () => {
    for (const cur of [
      rec({ discarded: { at: 3 } }),
      rec({ stage: "NOT_COMMITTED_PROVEN" }),
      rec({ stage: "COMMITTED", final: true }),
      rec({ stage: "COMMITTED" }), // an older SDK's: final by the journal's rule
    ]) {
      expect(settleApplies(cur, read, "COMMITTED", false)).toBe(false);
      expect(settleApplies(cur, read, "COMMITTED", true)).toBe(false);
      expect(settleApplies(cur, read, "NOT_COMMITTED_PROVEN", true)).toBe(false);
    }
  });
  it("a settled outcome takes only itself again, onto the record as read (a check of a settled record is recorded)", () => {
    const fin = rec({ stage: "COMMITTED", final: true, committedAt: at(7n) });
    expect(settleApplies(fin, fin, "COMMITTED", true)).toBe(true);
    expect(settleApplies(fin, fin, "COMMITTED", false)).toBe(false);
    expect(settleApplies(fin, fin, "NOT_COMMITTED_PROVEN", true)).toBe(false);
    expect(settleApplies(fin, { ...fin, committedAt: at(6n) }, "COMMITTED", true)).toBe(false);
    const ncp = rec({ stage: "NOT_COMMITTED_PROVEN" });
    expect(settleApplies(ncp, ncp, "NOT_COMMITTED_PROVEN", true)).toBe(true);
    expect(settleApplies(ncp, ncp, "COMMITTED", true)).toBe(false);
  });
  it("onto the record as read, any verdict; onto one that moved on, only a finalized one", () => {
    expect(settleApplies(read, read, "COMMITTED", false)).toBe(true);
    const moved = rec({ stage: "COMMITTED", final: false, committedAt: at(7n) });
    expect(settleApplies(moved, read, "COMMITTED", false)).toBe(false);
    expect(settleApplies(moved, read, "COMMITTED", true)).toBe(true);
    expect(settleApplies(moved, read, "NOT_COMMITTED_PROVEN", true)).toBe(true);
    // A new hash on the same plan (a permitted resend) leaves the plan's ledger facts as they were.
    expect(
      settleApplies(rec({ txHash: `0x${"88".repeat(32)}` as Hex }), read, "COMMITTED", false),
    ).toBe(true);
  });
  it("never onto another plan's fields", () => {
    const other = rec({ plan: { ...SAMPLE.plan, deadline: SAMPLE.plan.deadline + 1n } });
    expect(settleApplies(other, read, "COMMITTED", true)).toBe(false);
  });
});

describe("a proven reorg (reorgApplies)", () => {
  const read = rec({ stage: "COMMITTED", final: false, committedAt: at(7n) });
  it("moves a provisional COMMITTED back only against the same current committedAt", () => {
    expect(reorgApplies(read, read)).toBe(true);
    expect(reorgApplies({ ...read, committedAt: at(8n) }, read)).toBe(false);
    expect(reorgApplies({ ...read, final: true }, read)).toBe(false);
    expect(reorgApplies({ ...read, discarded: { at: 4 } }, read)).toBe(false);
    expect(reorgApplies({ ...read, stage: "SUBMISSION_POSSIBLE" }, read)).toBe(false);
    const { committedAt: _c, ...without } = read;
    void _c;
    expect(reorgApplies(without, without)).toBe(false); // an older SDK's record: only finality moves it
  });
});

describe("changeAttempt", () => {
  it("reads the record again under the lock and changes that one; BUSY when the lock is held past the wait", async () => {
    const j = memoryJournal();
    const lock = lockKey(SAMPLE.plan);
    await j.put(rec({}));
    let release = (): void => {};
    const holding = j.withLock(lock, false, () => new Promise<void>((r) => (release = r)));
    await new Promise((r) => setTimeout(r, 5));
    expect(
      await changeAttempt(
        j,
        SAMPLE.planId,
        undefined,
        { lock, wait: 20 },
        receiptChange(TX, mined),
      ),
    ).toEqual({ status: "BUSY" });
    // The holder discards it meanwhile; the change, once it gets the lock, applies to the current record only.
    await j.put(rec({ discarded: { at: 5 } }));
    release();
    await holding;
    const got = await changeAttempt(
      j,
      SAMPLE.planId,
      undefined,
      { lock, wait: true },
      receiptChange(TX, mined),
    );
    expect(got.status).toBe("kept");
    expect((await j.get(SAMPLE.planId))?.receipt).toBeUndefined();
  });
});
