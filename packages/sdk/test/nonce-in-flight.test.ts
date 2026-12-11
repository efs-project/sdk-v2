// SPDX-License-Identifier: MIT
// nonceInFlight: an unmined attempt of this journal that a new plan would reuse the ledger nonce of. A plan is planned
// with the principal's nonce at the latest block, so a second save started while the first one's transaction waits to
// be mined gets the same nonce: at most one of the two can land, and the other reverts with its fee spent. The journal
// lists such attempts (SUBMISSION_POSSIBLE or SUBMITTED, the same principal on the same account and deployment, another
// plan id), and nonceHoldOf decides from each one's receipt as read at the send: no receipt holds ("pending"), an
// unreadable one holds ("unchecked", fail closed), a receipt of either status lets the plan go.
import { describe, expect, it } from "vitest";
import {
  type AttemptRecord,
  type AttemptStage,
  lockKey,
  memoryJournal,
  type SequenceRecord,
} from "../src/actions/journal.ts";
import { noteReceipt, receiptOf } from "../src/actions/receipt.ts";
import { nonceHoldOf, nonceInFlight, nonceReason } from "../src/actions/send.ts";
import type { Plan } from "../src/actions/types.ts";
import type { Hex } from "../src/core/hex.ts";
import { textRecordAction } from "../src/tags/topics.ts";

const T = {
  word: `0x${"11".repeat(32)}`,
  path: `0x${"22".repeat(32)}`,
  text: `0x${"33".repeat(32)}`,
} as never;
const account = `0x${"cc".repeat(20)}` as Hex;
const principal = `0x${"00".repeat(12)}${"cc".repeat(20)}` as Hex;
const planOf = (
  id: string,
  text: string,
  nonce: bigint,
  more: { account?: Hex; principal?: Hex } = {},
): Plan => {
  const { action, body } = textRecordAction(T, text);
  return {
    chainId: 31337,
    realmId: `0x${"aa".repeat(32)}`,
    ledger: `0x${"bb".repeat(20)}`,
    account: more.account ?? account,
    principal: more.principal ?? principal,
    nonce,
    id: `0x${id.repeat(64)}`,
    actions: [action],
    bodies: [body],
  } as unknown as Plan;
};
const attempt = (plan: Plan, stage: AttemptStage, final?: boolean): AttemptRecord => ({
  schema: "efs-sdk-attempt/1",
  planId: plan.id,
  plan,
  stage,
  history: [],
  ...(final !== undefined ? { final } : {}),
});

describe("nonceInFlight", () => {
  const first = planOf("1", "the first save", 7n);
  const second = planOf("2", "another save", 7n);
  const cases: [AttemptStage, boolean | undefined, boolean][] = [
    ["PLANNED", undefined, false],
    ["SUBMISSION_POSSIBLE", undefined, true],
    ["SUBMITTED", undefined, true],
    ["COMMITTED", false, false],
    ["COMMITTED", true, false],
    ["NOT_SENT", undefined, false],
    ["NOT_COMMITTED_PROVEN", undefined, false],
  ];
  for (const [stage, final, holds] of cases)
    it(`${stage}${final === undefined ? "" : final ? " (final)" : " (not final)"} ${holds ? "holds a plan of its nonce" : "lets it go"}`, async () => {
      const j = memoryJournal();
      await j.put(attempt(first, stage, final));
      const held = await nonceInFlight(j, lockKey(second), second);
      expect(held.map((c) => c.record.planId)).toEqual(holds ? [first.id] : []);
    });

  it("only the same nonce, principal and account, under another plan id", async () => {
    const j = memoryJournal();
    await j.put(attempt(first, "SUBMITTED"));
    // The same plan (its own attempt: sendPlan's re-read answers for it).
    expect(await nonceInFlight(j, lockKey(first), first)).toEqual([]);
    // The next nonce: planned after the first was mined, or a later part of the same save.
    const next = planOf("3", "another save", 8n);
    expect(await nonceInFlight(j, lockKey(next), next)).toEqual([]);
    // Another account (another lock key), the same nonce.
    const elsewhere = planOf("4", "another save", 7n, {
      account: `0x${"dd".repeat(20)}` as Hex,
      principal: `0x${"00".repeat(12)}${"dd".repeat(20)}` as Hex,
    });
    expect(await nonceInFlight(j, lockKey(elsewhere), elsewhere)).toEqual([]);
    // Another principal on the same account: its own nonce sequence.
    const delegated = planOf("5", "another save", 7n, {
      principal: `0x${"ee".repeat(32)}` as Hex,
    });
    expect(await nonceInFlight(j, lockKey(delegated), delegated)).toEqual([]);
  });

  it("the principal is compared without case", async () => {
    const j = memoryJournal();
    await j.put(attempt(first, "SUBMITTED"));
    const upper = planOf("6", "another save", 7n, {
      principal: principal.toUpperCase().replace("0X", "0x") as Hex,
    });
    expect((await nonceInFlight(j, lockKey(upper), upper))[0]?.record.planId).toBe(first.id);
  });

  it("names the holder's save when the journal holds it", async () => {
    const j = memoryJournal();
    await j.put(attempt(first, "SUBMITTED"));
    const seq = {
      schema: "efs-sdk-sequence/1",
      sequenceId: `0x${"5".repeat(64)}`,
      lock: lockKey(first),
      state: "IN_FLIGHT",
      parts: [{ actions: first.actions, bodies: first.bodies, effects: [], planId: first.id }],
      history: [],
    } as unknown as SequenceRecord;
    await j.putSequence(seq);
    expect(await nonceInFlight(j, lockKey(second), second)).toMatchObject([
      { record: { planId: first.id }, sequenceId: seq.sequenceId },
    ]);
  });

  it("the reason: NONCE_IN_FLIGHT naming the attempt, its stage, its save, the nonce and why", async () => {
    const tx = `0x${"77".repeat(32)}` as Hex;
    const sent = { ...attempt(first, "SUBMITTED"), txHash: tx };
    const pending = nonceReason({ record: sent, why: "pending" });
    expect(pending).toMatchObject({
      code: "NONCE_IN_FLIGHT",
      retry: "transient",
      nonceHolder: { planId: first.id, stage: "SUBMITTED", nonce: 7n, why: "pending" },
    });
    expect(pending.nonceHolder).not.toHaveProperty("sequenceId");
    expect(pending.detail).toMatch(/still on its way/);
    const unchecked = nonceReason({
      record: sent,
      sequenceId: `0x${"5".repeat(64)}`,
      why: "unchecked",
      detail: "its receipt could not be read (RPC_UNAVAILABLE)",
    });
    expect(unchecked).toMatchObject({ retry: "transient" });
    expect(unchecked.nonceHolder).toEqual({
      planId: first.id,
      stage: "SUBMITTED",
      sequenceId: `0x${"5".repeat(64)}`,
      nonce: 7n,
      why: "unchecked",
    });
    expect(unchecked.detail).toMatch(/could not be checked/);
    // No hash to read a receipt by (a wallet answer that was lost): settle it first.
    expect(
      nonceReason({ record: attempt(first, "SUBMISSION_POSSIBLE"), why: "unchecked" }).retry,
    ).toBe("after-reconcile");
  });
});

describe("nonceHoldOf: the receipt read at the send decides", () => {
  const candidate = { record: attempt(planOf("1", "the first save", 7n), "SUBMITTED") };
  const other = { record: attempt(planOf("3", "a third save", 7n), "SUBMITTED") };
  const at = { blockNumber: 9n, blockHash: `0x${"ab".repeat(32)}` as Hex };
  it("no receipt yet: held, pending", () => {
    expect(nonceHoldOf([{ candidate, seen: { status: "none", readAt: 1 } }])).toMatchObject({
      record: { planId: candidate.record.planId },
      why: "pending",
    });
  });
  it("mined, success or reverted: not held", () => {
    expect(nonceHoldOf([{ candidate, seen: { status: "success", at } }])).toBeUndefined();
    expect(nonceHoldOf([{ candidate, seen: { status: "reverted", at } }])).toBeUndefined();
  });
  it("a receipt that could not be read: held, unchecked, saying why", () => {
    expect(nonceHoldOf([{ candidate, seen: { unread: "no endpoint answered" } }])).toMatchObject({
      why: "unchecked",
      detail: "no endpoint answered",
    });
  });
  it("every candidate counts: one reverted and one still pending holds, naming the pending one", () => {
    expect(
      nonceHoldOf([
        { candidate, seen: { status: "reverted", at } },
        { candidate: other, seen: { status: "none", readAt: 1 } },
      ])?.record.planId,
    ).toBe(other.record.planId);
    expect(
      nonceHoldOf([
        { candidate, seen: { unread: "x" } },
        { candidate: other, seen: { status: "none", readAt: 1 } },
      ])?.why,
    ).toBe("pending");
  });
});

describe("receiptOf and noteReceipt (current.receipt's report)", () => {
  const hash = `0x${"ab".repeat(32)}`;
  it("null is none; a status, a block number and a block hash make success or reverted; else unreadable", () => {
    expect(receiptOf(null, 5)).toEqual({ status: "none", readAt: 5 });
    expect(receiptOf({ status: "0x1", blockNumber: "0x10", blockHash: hash })).toEqual({
      status: "success",
      at: { blockNumber: 16n, blockHash: hash },
    });
    expect(receiptOf({ status: "0x0", blockNumber: "0x10", blockHash: hash })?.status).toBe(
      "reverted",
    );
    expect(receiptOf({ status: "0x2", blockNumber: "0x10", blockHash: hash })).toBeUndefined();
    expect(receiptOf({ status: "0x1", blockHash: hash })).toBeUndefined();
    expect(receiptOf({ status: "0x1", blockNumber: "0x10" })).toBeUndefined();
    expect(receiptOf("0x")).toBeUndefined();
  });
  it("kept only on the attempt it was read for, while it is on its way; nothing else changes", async () => {
    const tx = `0x${"77".repeat(32)}` as Hex;
    const j = memoryJournal();
    const plan = planOf("1", "the first save", 7n);
    const r = { ...attempt(plan, "SUBMITTED"), txHash: tx };
    await j.put(r);
    const seen = { status: "reverted" as const, at: { blockNumber: 3n, blockHash: hash as Hex } };
    await noteReceipt(j, plan.id, `0x${"66".repeat(32)}`, seen); // another hash: not this attempt's
    expect(await j.get(plan.id)).toEqual(r);
    await noteReceipt(j, plan.id, tx, undefined); // nothing read: nothing written
    expect(await j.get(plan.id)).toEqual(r);
    await noteReceipt(j, plan.id, tx, seen);
    expect(await j.get(plan.id)).toEqual({ ...r, receipt: { ...seen, txHash: tx } });
    const done = { ...attempt(plan, "COMMITTED", false), txHash: tx };
    await j.put(done);
    await noteReceipt(j, plan.id, tx, seen); // decided: left as it is
    expect(await j.get(plan.id)).toEqual(done);
  });
});
