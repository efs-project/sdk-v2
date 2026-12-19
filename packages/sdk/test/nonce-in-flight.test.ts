// SPDX-License-Identifier: MIT
// nonceInFlight: an unmined attempt of this journal that a new plan would reuse the ledger nonce of. A plan is planned
// with the principal's nonce at the latest block, so a second save started while the first one's transaction waits to
// be mined gets the same nonce: at most one of the two can land, and the other reverts with its fee spent. The journal
// lists such attempts (SUBMISSION_POSSIBLE or SUBMITTED, the same principal on the same account and deployment, another
// plan id), and nonceHoldOf decides from each one's receipt as read at the send: no receipt holds ("pending"), an
// unreadable one holds ("unchecked", fail closed), a receipt of either status lets the plan go.
import { readFileSync } from "node:fs";
import { encodeFunctionData, keccak256 } from "viem";
import { describe, expect, it } from "vitest";
import { EMPTY_GUARD } from "../src/actions/guard.ts";
import {
  type AttemptRecord,
  type AttemptStage,
  lockKey,
  memoryJournal,
  type SequenceRecord,
} from "../src/actions/journal.ts";
import { actionsHash } from "../src/actions/plan.ts";
import {
  noteReceipt,
  readReceipts,
  readReceiptsAt,
  receiptOf,
  waitForReceipt,
} from "../src/actions/receipt.ts";
import { nonceHoldOf, nonceInFlight, nonceReason } from "../src/actions/send.ts";
import type { Plan } from "../src/actions/types.ts";
import { createEfs } from "../src/client.ts";
import { type Hex, ZERO_WORD } from "../src/core/hex.ts";
import { ledgerAbi } from "../src/generated/abis.ts";
import { nativeIntentDigest } from "../src/protocol/keys.ts";
import { textRecordAction } from "../src/tags/topics.ts";

const T = {
  word: `0x${"11".repeat(32)}`,
  path: `0x${"22".repeat(32)}`,
  text: `0x${"33".repeat(32)}`,
} as never;
const account = `0x${"cc".repeat(20)}` as Hex;
const principal = `0x${"00".repeat(12)}${"cc".repeat(20)}` as Hex;
/**
 * A self-consistent plan: its calldata and id are derived from its fields, as planPublication makes them, so the nonce
 * rule can validate it (issue 77: a record whose calldata doesn't prove its lookup holds every nonce). `id` only names
 * the case.
 */
const planOf = (
  _id: string,
  text: string,
  nonce: bigint,
  more: { account?: Hex; principal?: Hex; deadline?: bigint } = {},
): Plan => {
  const { action, body } = textRecordAction(T, text);
  const realmId = `0x${"aa".repeat(32)}` as Hex;
  const executionSet = `0x${"e5".repeat(32)}` as Hex;
  const acceptanceProfile = `0x${"a9".repeat(32)}` as Hex;
  const deadline = more.deadline ?? 1_000n;
  const p = more.principal ?? principal;
  const ctx = {
    nonce,
    deadline,
    expectedExecutionSet: executionSet,
    expectedAcceptanceProfile: acceptanceProfile,
  };
  const digest = nativeIntentDigest({
    realmId,
    principal: p as never,
    nonce,
    deadline,
    expectedExecutionSet: executionSet,
    expectedAcceptanceProfile: acceptanceProfile,
    guardHash: keccak256(EMPTY_GUARD),
    actionsHash: actionsHash([action]),
  });
  return {
    chainId: 31337,
    realmId,
    ledger: `0x${"bb".repeat(20)}`,
    account: more.account ?? account,
    principal: p,
    nonce,
    deadline,
    executionSet,
    acceptanceProfile,
    id: digest,
    digest,
    calldata: encodeFunctionData({
      abi: ledgerAbi,
      functionName: "execute",
      args: [[action] as never, [body], ctx, EMPTY_GUARD],
    }),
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
    // No hash to read a receipt by: don't assume a prompt is still open or the wallet hasn't broadcast.
    const unanswered = nonceReason({
      record: attempt(first, "SUBMISSION_POSSIBLE"),
      why: "unchecked",
      unanswered: true,
    });
    expect(unanswered).toMatchObject({
      retry: "after-review",
      nonceHolder: { planId: first.id, why: "unchecked", unanswered: true },
    });
    expect(unanswered.detail).toMatch(/check.*wallet activity.*reconcile/i);
    expect(unanswered.detail).toMatch(/reject any still-open request/i);
    expect(unanswered.detail).toMatch(/compete.*already.*broadcast/i);
    expect(unanswered.detail).toMatch(/passHold/);
    expect(pending.nonceHolder).not.toHaveProperty("unanswered");
  });
});

describe("nonceHoldOf: the receipt read at the send decides", () => {
  const candidate = { record: attempt(planOf("1", "the first save", 7n), "SUBMITTED") };
  const other = { record: attempt(planOf("3", "a third save", 7n), "SUBMITTED") };
  const at = { blockNumber: 9n, blockHash: `0x${"ab".repeat(32)}` as Hex };
  it("no receipt yet: held, pending", () => {
    expect(nonceHoldOf([{ candidate, seen: { status: "none", readAt: 1 } }]).hold).toMatchObject({
      record: { planId: candidate.record.planId },
      why: "pending",
    });
  });
  it("mined, success or reverted: not held", () => {
    expect(nonceHoldOf([{ candidate, seen: { status: "success", at } }])).toEqual({});
    expect(nonceHoldOf([{ candidate, seen: { status: "reverted", at } }])).toEqual({});
  });
  it("a receipt that could not be read: held, unchecked, saying why", () => {
    expect(
      nonceHoldOf([{ candidate, seen: { unread: "no endpoint answered" } }]).hold,
    ).toMatchObject({ why: "unchecked", detail: "no endpoint answered" });
  });
  it("every candidate counts: one reverted and one still pending holds, naming the pending one", () => {
    expect(
      nonceHoldOf([
        { candidate, seen: { status: "reverted", at } },
        { candidate: other, seen: { status: "none", readAt: 1 } },
      ]).hold?.record.planId,
    ).toBe(other.record.planId);
    expect(
      nonceHoldOf([
        { candidate, seen: { unread: "x" } },
        { candidate: other, seen: { status: "none", readAt: 1 } },
      ]).hold?.why,
    ).toBe("pending");
  });
});

// A candidate with no recorded transaction hash. Held by default (unchecked, unanswered); the caller may send
// anyway by naming that exact attempt (passHold), never a holder whose recorded hash cannot be checked.
describe("nonceHoldOf: passing a hold by naming the attempt", () => {
  const noHash = { record: attempt(planOf("1", "the first save", 7n), "SUBMISSION_POSSIBLE") };
  const hashed = { record: attempt(planOf("3", "a third save", 7n), "SUBMITTED") };
  const id = noHash.record.planId;
  it("no hash and no override: held, unchecked and unanswered", () => {
    expect(nonceHoldOf([{ candidate: noHash, seen: { noHash: true } }])).toMatchObject({
      hold: { record: { planId: id }, why: "unchecked", unanswered: true },
    });
  });
  it("an override naming that attempt: not held, and the pass is reported", () => {
    expect(nonceHoldOf([{ candidate: noHash, seen: { noHash: true } }], { passHold: id })).toEqual({
      passed: id,
    });
    // Case does not matter: a plan id is a word.
    expect(
      nonceHoldOf([{ candidate: noHash, seen: { noHash: true } }], {
        passHold: id.toUpperCase().replace("0X", "0x") as Hex,
      }),
    ).toEqual({ passed: id });
  });
  it("an override naming another attempt: still held", () => {
    expect(
      nonceHoldOf([{ candidate: noHash, seen: { noHash: true } }], {
        passHold: `0x${"9".repeat(64)}` as Hex,
      }).hold?.record.planId,
    ).toBe(id);
  });
  it("an override naming a holder with a hash: still held (pending, or a failed read)", () => {
    const named = { passHold: hashed.record.planId };
    expect(
      nonceHoldOf([{ candidate: hashed, seen: { status: "none", readAt: 1 } }], named).hold?.why,
    ).toBe("pending");
    expect(nonceHoldOf([{ candidate: hashed, seen: { unread: "x" } }], named).hold?.why).toBe(
      "unchecked",
    );
  });
  it("a pass covers only the attempt it names: another holder still holds", () => {
    expect(
      nonceHoldOf(
        [
          { candidate: noHash, seen: { noHash: true } },
          { candidate: hashed, seen: { status: "none", readAt: 1 } },
        ],
        { passHold: id },
      ).hold?.record.planId,
    ).toBe(hashed.record.planId);
  });
});

// A candidate whose deadline is behind the chain's latest block can never be admitted (the ledger refuses it in any
// later block), mined or not: no holder, whatever its receipt or hash. Judged by the chain's clock, read at the send.
describe("nonceHoldOf: a candidate past its deadline on the chain's clock", () => {
  const late = {
    record: attempt(planOf("1", "the first save", 7n, { deadline: 100n }), "SUBMITTED"),
  };
  const noHash = {
    record: attempt(planOf("3", "a third save", 7n, { deadline: 100n }), "SUBMISSION_POSSIBLE"),
  };
  it("behind the head's timestamp: no holder (no receipt, or no hash)", () => {
    expect(
      nonceHoldOf([{ candidate: late, seen: { status: "none", readAt: 1 } }], {
        headTimestamp: 101n,
      }),
    ).toEqual({});
    expect(
      nonceHoldOf([{ candidate: noHash, seen: { noHash: true } }], { headTimestamp: 101n }),
    ).toEqual({});
  });
  it("at or before the head's timestamp, or with no head read: still held", () => {
    for (const headTimestamp of [100n, 50n, undefined])
      expect(
        nonceHoldOf(
          [{ candidate: late, seen: { status: "none", readAt: 1 } }],
          headTimestamp === undefined ? {} : { headTimestamp },
        ).hold?.why,
      ).toBe("pending");
  });
  it("a zero deadline never expires (the ledger's direct path reads 0 as no deadline)", () => {
    const open = {
      record: attempt(planOf("4", "a fourth save", 7n, { deadline: 0n }), "SUBMITTED"),
    };
    expect(
      nonceHoldOf([{ candidate: open, seen: { status: "none", readAt: 1 } }], {
        headTimestamp: 101n,
      }).hold?.why,
    ).toBe("pending");
  });
});

describe("receiptOf and noteReceipt (current.receipt's report)", () => {
  const hash: Hex = `0x${"ab".repeat(32)}`;
  it("null is none; a status, a block number and a block hash make success or reverted; else unreadable", () => {
    const r = { transactionHash: hash, status: "0x1", blockNumber: "0x10", blockHash: hash };
    expect(receiptOf(null, hash, 5)).toEqual({ status: "none", readAt: 5 });
    expect(receiptOf(r, hash)).toEqual({
      status: "success",
      at: { blockNumber: 16n, blockHash: hash },
    });
    expect(receiptOf({ ...r, status: "0x0" }, hash)?.status).toBe("reverted");
    expect(receiptOf({ ...r, status: "0x2" }, hash)).toBeUndefined();
    expect(receiptOf({ ...r, blockNumber: undefined }, hash)).toBeUndefined();
    expect(receiptOf({ ...r, blockHash: undefined }, hash)).toBeUndefined();
    expect(receiptOf("0x", hash)).toBeUndefined();
  });
  it("kept only on the attempt it was read for, while it is on its way; nothing else changes", async () => {
    const tx = `0x${"77".repeat(32)}` as Hex;
    const j = memoryJournal();
    const plan = planOf("1", "the first save", 7n);
    const r = { ...attempt(plan, "SUBMITTED"), txHash: tx };
    await j.put(r);
    const held = { lock: lockKey(plan), wait: false } as const;
    const seen = { status: "reverted" as const, at: { blockNumber: 3n, blockHash: hash as Hex } };
    await noteReceipt(j, plan.id, `0x${"66".repeat(32)}`, seen, held); // another hash: not this attempt's
    expect(await j.get(plan.id)).toEqual(r);
    await noteReceipt(j, plan.id, tx, undefined, held); // nothing read: nothing written
    expect(await j.get(plan.id)).toEqual(r);
    await noteReceipt(j, plan.id, tx, seen, held);
    expect(await j.get(plan.id)).toEqual({ ...r, receipt: { ...seen, txHash: tx } });
    const done = { ...attempt(plan, "COMMITTED", false), txHash: tx };
    await j.put(done);
    await noteReceipt(j, plan.id, tx, seen, held); // decided: left as it is
    expect(await j.get(plan.id)).toEqual(done);
  });
});

describe("receipt reads are transaction evidence only for the requested hash", () => {
  const first: Hex = `0x${"ab".repeat(32)}`;
  const second: Hex = `0x${"cd".repeat(32)}`;
  const blockHash: Hex = `0x${"ef".repeat(32)}`;
  const reverted = { transactionHash: first, status: "0x0", blockNumber: "0x10", blockHash };
  const matching = { ...reverted, transactionHash: `0x${"Ab".repeat(32)}` };
  const seen = { status: "reverted", at: { blockNumber: 16n, blockHash } };
  const efsFor = (...nodes: ((hash: unknown) => unknown)[]) =>
    createEfs({
      deployment: {
        ...JSON.parse(
          readFileSync(new URL("../fixtures/rpc/deployment.json", import.meta.url), "utf8"),
        ),
        chainId: 31337,
      },
      rpcs: nodes.map((getReceipt) => ({
        provider: {
          async request({ method, params }: { method: string; params?: readonly unknown[] }) {
            if (method === "eth_chainId") return "0x7a69";
            if (method === "eth_getBlockByNumber") return { timestamp: "0x123" };
            if (method === "eth_getTransactionReceipt") return getReceipt(params?.[0]);
            throw new Error(`unexpected method: ${method}`);
          },
        },
      })),
    });

  it.each([
    ["a different transaction's revert", { ...reverted, transactionHash: second }],
    ["a missing transactionHash", { ...reverted, transactionHash: undefined }],
    ["a malformed transactionHash", { ...reverted, transactionHash: [first] }],
    ["an unavailable transactionHash", { ...reverted, transactionHash: ZERO_WORD }],
    ["false", false],
  ])("does not turn %s into a receipt or pending null", async (_, reply) => {
    const efs = efsFor(() => reply);
    expect(await waitForReceipt(efs, first, {}, 100)).toBeUndefined();
    expect(await readReceipts(efs, [first])).toMatchObject({ ok: false });
    expect(await readReceiptsAt(efs, [first])).toMatchObject({ ok: false });
  });

  it("treats actual null as pending and a matching mixed-case hash as mined", async () => {
    expect(
      await waitForReceipt(
        efsFor(() => null),
        first,
        {},
        100,
      ),
    ).toMatchObject({ status: "none" });
    expect(
      await waitForReceipt(
        efsFor(() => matching),
        first,
        {},
        100,
      ),
    ).toEqual(seen);
  });

  it("doesn't request a receipt for the zero word", async () => {
    const reads: unknown[] = [];
    const efs = efsFor((hash) => {
      reads.push(hash);
      return null;
    });
    expect(await waitForReceipt(efs, ZERO_WORD, {}, 100)).toBeUndefined();
    expect(await readReceipts(efs, [ZERO_WORD])).toMatchObject({ ok: false });
    expect(await readReceiptsAt(efs, [ZERO_WORD])).toMatchObject({ ok: false });
    expect(reads).toEqual([]);
    expect(await readReceiptsAt(efs, [])).toMatchObject({
      ok: true,
      value: { receipts: [], headTimestamp: 291n },
    });
  });

  it("binds each position in a receipt batch and fails over on a swapped pair", async () => {
    const bad = (hash: unknown) =>
      hash === first ? { ...reverted, transactionHash: second } : reverted;
    const efs = efsFor(bad, (hash) => (hash === first ? matching : null));
    expect(await readReceipts(efs, [first, second])).toMatchObject({
      ok: true,
      value: [seen, { status: "none" }],
      attempts: [{ outcome: "FAILED" }, { outcome: "OK" }],
    });
    expect(await readReceiptsAt(efs, [first, second])).toMatchObject({
      ok: true,
      value: { receipts: [seen, { status: "none" }], headTimestamp: 291n },
      attempts: [{ outcome: "FAILED" }, { outcome: "OK" }],
    });
  });
});
