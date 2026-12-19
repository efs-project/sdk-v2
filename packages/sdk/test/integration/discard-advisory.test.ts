// SPDX-License-Identifier: MIT
// The discarded-attempt advisory on a chain (issue 90; docs/design/discarded-attempt-advisory.md §5): the cases where a
// send goes, a save runs, a batch is asked, a resume resends, and a planner plans. The offline cases (the shape, the
// compare's set rules, BUSY, the listings) are in test/discard-advisory.test.ts.
//
// A damaged record is written to the journal directly (the only way a record is ever damaged) and discarded through
// writer.discardDamagedAttempt. The wallet signs locally and broadcasts at once; "wallet calls" counts
// eth_sendTransaction and wallet_sendCalls. Accounts 1600 to 1639 of anvil's public development mnemonic (used by no
// other test file), on a chain of this file's own (step 3's clears mine blocks and move finality).
import { readFileSync } from "node:fs";
import { encodeFunctionData, keccak256, type TransactionSerializable, toHex } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, it } from "vitest";
import { type DiscardAdvisory, HIDE_WARNING_WORDS } from "../../src/actions/advisory.ts";
import { sendPlansAsBatch } from "../../src/actions/batch.ts";
import { EMPTY_GUARD } from "../../src/actions/guard.ts";
import {
  createWriter,
  type Journal,
  memoryJournal,
  type SequenceProgress,
} from "../../src/actions/index.ts";
import {
  type AttemptRecord,
  encodeJournalRecord,
  lockKey,
  type SequencePart,
  type SequenceRecord,
} from "../../src/actions/journal.ts";
import { actionsHash } from "../../src/actions/plan.ts";
import { partsHashOf } from "../../src/actions/sequence.ts";
import type { Plan } from "../../src/actions/types.ts";
import { createEfs, type Efs } from "../../src/client.ts";
import type { Hex } from "../../src/core/hex.ts";
import { toJson } from "../../src/core/json.ts";
import { ledgerAbi } from "../../src/generated/abis.ts";
import { nativeIntentDigest } from "../../src/protocol/keys.ts";
import { planTag } from "../../src/tags/index.ts";
import { ownChain } from "./own-chain.ts";

const fixture = ownChain("discard-advisory");
let efs: Efs;
beforeAll(() => {
  efs = createEfs({
    rpcs: [fixture.rpcUrl],
    deployment: JSON.parse(readFileSync(fixture.deployment, "utf8")),
  });
});
const MNEMONIC = "test test test test test test test test test test test junk";
const RUN = Date.now().toString(36);
const fast = { settleMs: 300, pollMs: 50 };

async function rpc(method: string, params: unknown[] = []): Promise<unknown> {
  const res = await fetch(fixture.rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const j = (await res.json()) as { result?: unknown; error?: { code: number; message: string } };
  if (j.error) throw Object.assign(new Error(j.error.message), { code: j.error.code });
  return j.result;
}
const account = (i: number) => mnemonicToAccount(MNEMONIC, { addressIndex: i });
beforeAll(async () => {
  for (let i = 1600; i <= 1639; i++)
    await rpc("anvil_setBalance", [account(i).address, "0x56bc75e2d63100000"]);
});

/**
 * A wallet for account `i` that signs locally and broadcasts at once. `atomic`: it says it runs calls atomically (a
 * batch would be asked as one wallet_sendCalls; the cases here never reach it). `refuseFunds`: the next send is
 * refused for funds, as a node answers. `onSend` runs inside the next eth_sendTransaction, before it signs.
 */
function wallet(i: number, o: { atomic?: boolean } = {}) {
  const a = account(i);
  const me = a.address.toLowerCase() as Hex;
  const w = {
    me,
    methods: [] as string[],
    sends: () =>
      w.methods.filter((m) => m === "eth_sendTransaction" || m === "wallet_sendCalls").length,
    refuseFunds: false,
    onSend: undefined as undefined | (() => void | Promise<void>),
    provider: {
      async request({ method, params }: { method: string; params?: unknown[] }): Promise<unknown> {
        w.methods.push(method);
        if (method === "eth_accounts" || method === "eth_requestAccounts") return [me];
        if (method === "wallet_getCapabilities") {
          if (!o.atomic) throw Object.assign(new Error("method not found"), { code: -32601 });
          const id = (params as [string, string[]])[1][0] as string;
          return { [id]: { atomic: { status: "supported" } } };
        }
        if (method === "wallet_sendCalls")
          throw Object.assign(new Error("not in this test"), { code: 4200 });
        if (method !== "eth_sendTransaction") return rpc(method, params ?? []);
        const hook = w.onSend;
        w.onSend = undefined;
        await hook?.();
        if (w.refuseFunds) {
          w.refuseFunds = false;
          throw Object.assign(new Error("insufficient funds for gas * price + value"), {
            code: -32000,
          });
        }
        const tx = (params as [{ to: Hex; data: Hex; gas?: Hex }])[0];
        const nonce = Number(await rpc("eth_getTransactionCount", [me, "pending"]));
        const fee = BigInt((await rpc("eth_gasPrice", [])) as string);
        const raw = await a.signTransaction({
          type: "eip1559",
          chainId: 31337,
          nonce,
          to: tx.to,
          data: tx.data,
          gas: tx.gas ? BigInt(tx.gas) : 3_000_000n,
          maxFeePerGas: fee * 4n + 10_000_000_000n,
          maxPriorityFeePerGas: 1_000_000_000n,
        } satisfies TransactionSerializable);
        await rpc("eth_sendRawTransaction", [raw]);
        return keccak256(raw);
      },
    },
  };
  return w;
}
type Wallet = ReturnType<typeof wallet>;
const writerOf = (w: Wallet, journal: Journal) =>
  createWriter(efs, {
    authorizer: { kind: "eip1193", profile: "direct", provider: w.provider, account: w.me },
    journal,
  });
type W = Awaited<ReturnType<typeof writerOf>>;

let tags = 0;
/** A tag save's parts and its PLANNED answer (one part: a new topic word each time). */
async function tagPlan(w: W) {
  const p = await planTag(efs, w, {
    topic: [`${RUN}-adv-${++tags}`],
    targets: [{ kind: "address", address: "0x00000000000000000000000000000000000000d3" }],
  });
  if (p.status !== "PLANNED") throw new Error(p.status);
  return p;
}
/** One plan of a tag part, as writer.planActions plans it. */
async function onePlan(w: W) {
  const part = (await tagPlan(w)).parts[0] as Awaited<ReturnType<typeof tagPlan>>["parts"][number];
  const planned = await w.planActions({
    actions: part.actions,
    bodies: part.bodies,
    effects: part.effects,
    ...(part.guard ? { guard: part.guard } : {}),
  });
  if (planned.status !== "PLANNED") throw new Error(planned.status);
  if (!planned.advisory) throw new Error("planActions gave no advisory");
  return { plan: planned.plan, advisory: planned.advisory };
}

let damagedN = 0;
/** A damaged attempt of `w`'s account (its calldata gone: past recovery), written to `journal` and discarded. */
async function discardOne(w: W, journal: Journal): Promise<AttemptRecord> {
  const { plan } = await onePlan(w);
  const id = keccak256(
    `0x${(++damagedN).toString(16).padStart(8, "0")}${RUN.padStart(16, "0")}` as Hex,
  );
  const rec: AttemptRecord = {
    schema: "efs-sdk-attempt/1",
    planId: id,
    plan: { ...plan, id, calldata: "0x" },
    stage: "SUBMITTED",
    txHash: keccak256(id),
    history: [{ stage: "SUBMITTED", at: Date.now() }],
  };
  await journal.put(rec);
  expect(await w.discardDamagedAttempt(id)).toMatchObject({ status: "DISCARDED" });
  return rec;
}
const unknownOf = (a: DiscardAdvisory | undefined) =>
  (a?.attempts ?? []).filter((x) => x.collision.state === "UNKNOWN").map((x) => x.planId);
const noSubmission = async (journal: Journal, w: W) =>
  (await journal.unresolved(await lockOf(w))).filter((r) => !r.discarded);
const lockOf = async (w: W) => (await w.discardAdvisory()).lock;
/** Waits for the transaction's receipt (the chain mines each one at once). */
async function receipt(hash: Hex): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (await rpc("eth_getTransactionReceipt", [hash])) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`no receipt for ${hash}`);
}

describe("a save or a send after a discard in another tab (issue 90)", () => {
  it("runSequence with the review from before the discard: NOT_STARTED ADVISORY_CHANGED, no wallet, nothing written (1)", async () => {
    const journal = memoryJournal();
    const w1 = wallet(1600);
    const tab1 = await writerOf(w1, journal);
    const tab2 = await writerOf(wallet(1600), journal);
    const planned = await tagPlan(tab1);
    expect(planned.advisory.risk).toBe("NONE");
    const d1 = await discardOne(tab2, journal);
    const r = await tab1.runSequence(planned.parts, {
      ...fast,
      reviewedAdvisory: planned.advisory,
    });
    expect(r).toMatchObject({
      state: "NOT_STARTED",
      committed: 0,
      reason: { code: "ADVISORY_CHANGED", retry: "after-review" },
    });
    expect(unknownOf(r.reason?.advisory)).toEqual([d1.planId]);
    expect(r.advisory?.active).toEqual([d1.planId]);
    expect(w1.sends()).toBe(0);
    expect(await noSubmission(journal, tab1)).toEqual([]);
  });

  it("{A} reviewed, B discarded: ADVISORY_CHANGED; with {A, B} the send goes; an unchanged set never returns (2a, 2b, 2c)", async () => {
    const journal = memoryJournal();
    const w = wallet(1601);
    const tab = await writerOf(w, journal);
    const a = await discardOne(tab, journal);
    const first = await onePlan(tab);
    expect(unknownOf(first.advisory)).toEqual([a.planId]);
    // Unchanged: the send goes (2c, the first press).
    const sent = await tab.send(first.plan, { reviewedAdvisory: first.advisory });
    expect(sent).toMatchObject({ status: "SUBMITTED" });
    if (sent.status === "SUBMITTED") await receipt(sent.txHash);
    expect(w.sends()).toBe(1);
    const second = await onePlan(tab);
    expect(second.plan.nonce).toBe(first.plan.nonce + 1n);
    const b = await discardOne(tab, journal);
    const changed = await tab.send(second.plan, { reviewedAdvisory: first.advisory });
    expect(changed).toMatchObject({ status: "NOT_SENT", reason: { code: "ADVISORY_CHANGED" } });
    if (changed.status !== "NOT_SENT") throw new Error(changed.status);
    expect(unknownOf(changed.reason.advisory)).toEqual([a.planId, b.planId]);
    expect(w.sends()).toBe(1);
    // With the set shown again (2b): it goes, one wallet call.
    const goes = await tab.send(second.plan, {
      reviewedAdvisory: changed.reason.advisory as DiscardAdvisory,
    });
    expect(goes).toMatchObject({ status: "SUBMITTED" });
    if (goes.status === "SUBMITTED") await receipt(goes.txHash);
    expect(w.sends()).toBe(2);
    // The same set again, a third plan (2c, the second press): no return.
    const third = await onePlan(tab);
    expect(
      await tab.send(third.plan, { reviewedAdvisory: changed.reason.advisory as DiscardAdvisory }),
    ).toMatchObject({ status: "SUBMITTED" });
    expect(w.sends()).toBe(3);
  });

  it("a planner's PLANNED answer carries the advisory, and the plan is the one an empty journal plans (3)", async () => {
    const journal = memoryJournal();
    const w = wallet(1602);
    const tab = await writerOf(w, journal);
    const d1 = await discardOne(tab, journal);
    const clean = await writerOf(wallet(1602), memoryJournal());
    const [withD, without] = [await onePlan(tab), await onePlan(clean)];
    expect(withD.advisory).toMatchObject({ risk: "UNKNOWN", active: [d1.planId] });
    expect(without.advisory).toMatchObject({ risk: "NONE" });
    // Different words (two topics), so compare what the advisory could touch: the nonce, the deadline basis, the shape.
    expect(withD.plan.nonce).toBe(without.plan.nonce);
    const same = await tab.planActions({
      actions: without.plan.actions,
      bodies: without.plan.bodies,
      effects: without.plan.effects,
    });
    if (same.status !== "PLANNED") throw new Error(same.status);
    const again = await clean.planActions({
      actions: without.plan.actions,
      bodies: without.plan.bodies,
      effects: without.plan.effects,
    });
    if (again.status !== "PLANNED") throw new Error(again.status);
    expect(same.plan.id).toBe(again.plan.id);
    expect(same.plan.calldata).toBe(again.plan.calldata);
    const review = await tab.review(same.plan);
    expect(review.advisory).toEqual(same.advisory);
    // Pressed with no reviewedAdvisory: ADVISORY_CHANGED, no wallet.
    expect(await tab.send(same.plan)).toMatchObject({
      status: "NOT_SENT",
      reason: { code: "ADVISORY_CHANGED" },
    });
    expect(w.sends()).toBe(0);
  });

  it("an onProgress snapshot carries no advisory; the progress the call returns does (6)", async () => {
    const journal = memoryJournal();
    const w = wallet(1603);
    const tab = await writerOf(w, journal);
    const d1 = await discardOne(tab, journal);
    const planned = await tagPlan(tab);
    const seen: SequenceProgress[] = [];
    const r = await tab.runSequence(planned.parts, {
      ...fast,
      reviewedAdvisory: planned.advisory,
      onProgress: (p) => seen.push(p),
    });
    expect(["IN_FLIGHT", "COMPLETE"]).toContain(r.state);
    expect(w.sends()).toBe(1);
    expect(seen.length).toBeGreaterThan(0);
    for (const p of seen) expect(p).not.toHaveProperty("advisory");
    if (r.state === "IN_FLIGHT") expect(r.advisory?.active).toEqual([d1.planId]);
  });

  it("a discard that waits for the lock lands after the send's wallet call; the next press returns (7)", async () => {
    const journal = memoryJournal();
    const w = wallet(1604);
    const tab1 = await writerOf(w, journal);
    const tab2 = await writerOf(wallet(1604), journal);
    const first = await onePlan(tab1);
    const template = (await onePlan(tab2)).plan;
    const id = keccak256(`0x${"77".repeat(16)}${RUN.padStart(16, "0")}` as Hex);
    let discarding: Promise<{ status: string }> | undefined;
    let walletAt = 0;
    // Inside the wallet call (the send is past every check and holds the account's lock): a damaged record appears,
    // and the other tab discards it, waiting for the lock.
    w.onSend = async () => {
      walletAt = Date.now();
      await journal.put({
        schema: "efs-sdk-attempt/1",
        planId: id,
        plan: { ...template, id, calldata: "0x" },
        stage: "SUBMITTED",
        txHash: keccak256(id),
        history: [{ stage: "SUBMITTED", at: walletAt }],
      });
      discarding = tab2.discardDamagedAttempt(id, { waitForLock: true });
      await new Promise((r) => setTimeout(r, 30));
      expect((await journal.get(id))?.discarded).toBeUndefined();
    };
    expect(await tab1.send(first.plan, { reviewedAdvisory: first.advisory })).toMatchObject({
      status: "SUBMITTED",
    });
    expect(await discarding).toMatchObject({ status: "DISCARDED" });
    expect((await journal.get(id))?.discarded?.at).toBeGreaterThanOrEqual(walletAt);
    const next = await onePlan(tab1);
    expect(await tab1.send(next.plan, { reviewedAdvisory: first.advisory })).toMatchObject({
      status: "NOT_SENT",
      reason: { code: "ADVISORY_CHANGED" },
    });
    expect(w.sends()).toBe(1);
  });

  it("a batch save: ADVISORY_CHANGED in batch mode, no wallet_sendCalls and no part-by-part fallback (8)", async () => {
    const journal = memoryJournal();
    const w = wallet(1605, { atomic: true });
    const tab = await writerOf(w, journal);
    const one = await tagPlan(tab);
    const two = await tagPlan(tab);
    const parts = [...one.parts, ...two.parts];
    await discardOne(tab, journal);
    const r = await tab.runSequence(parts, { ...fast, reviewedAdvisory: one.advisory });
    expect(r).toMatchObject({
      state: "NOT_STARTED",
      committed: 0,
      mode: "batch",
      reason: { code: "ADVISORY_CHANGED" },
    });
    expect(w.methods.filter((m) => m === "wallet_sendCalls")).toEqual([]);
    expect(w.methods.filter((m) => m === "eth_sendTransaction")).toEqual([]);
    expect((await journal.getSequence(r.sequenceId))?.batchMax).toBeUndefined();
    expect(await noSubmission(journal, tab)).toEqual([]);
  });

  it("part by part: part 1 commits, a discard before part 2: PARTIAL ADVISORY_CHANGED; resume with it sends parts 2 and 3 only (8b)", async () => {
    const journal = memoryJournal();
    const w = wallet(1606);
    const tab = await writerOf(w, journal);
    const tab2 = await writerOf(wallet(1606), journal);
    const plans = [await tagPlan(tab), await tagPlan(tab), await tagPlan(tab)];
    const parts = plans.flatMap((p) => p.parts);
    const template = (await onePlan(tab2)).plan;
    const id = keccak256(`0x${"79".repeat(16)}${RUN.padStart(16, "0")}` as Hex);
    let discarding: Promise<{ status: string }> | undefined;
    // During part 1's wallet call, the other tab discards a damaged record; it lands once part 1's send lets go.
    w.onSend = async () => {
      await journal.put({
        schema: "efs-sdk-attempt/1",
        planId: id,
        plan: { ...template, id, calldata: "0x" },
        stage: "SUBMITTED",
        txHash: keccak256(id),
        history: [{ stage: "SUBMITTED", at: Date.now() }],
      });
      discarding = tab2.discardDamagedAttempt(id, { waitForLock: true });
    };
    const r = await tab.runSequence(parts, {
      ...fast,
      batch: "never",
      reviewedAdvisory: (plans[0] as Awaited<ReturnType<typeof tagPlan>>).advisory,
    });
    expect(await discarding).toMatchObject({ status: "DISCARDED" });
    expect(r).toMatchObject({
      state: "PARTIAL",
      committed: 1,
      reason: { code: "ADVISORY_CHANGED" },
    });
    expect(w.sends()).toBe(1);
    const stored = await journal.getSequence(r.sequenceId);
    expect(stored?.parts[1]?.planId).toBeUndefined();
    const again = await tab.resume(r.sequenceId, {
      ...fast,
      batch: "never",
      reviewedAdvisory: r.reason?.advisory as DiscardAdvisory,
    });
    expect(["IN_FLIGHT", "COMPLETE"]).toContain(again.state);
    expect(w.sends()).toBe(3);
    expect((await journal.getSequence(r.sequenceId))?.parts.every((p) => p.planId)).toBe(true);
  });

  it("resume after a funds refusal, with another discard since the review: ADVISORY_CHANGED, no wallet, the part's record unchanged (9)", async () => {
    const journal = memoryJournal();
    const w = wallet(1607);
    const tab = await writerOf(w, journal);
    const planned = await tagPlan(tab);
    w.refuseFunds = true;
    const refused = await tab.runSequence(planned.parts, {
      ...fast,
      reviewedAdvisory: planned.advisory,
    });
    expect(refused.reason?.code).toBe("INSUFFICIENT_FUNDS");
    expect(w.sends()).toBe(1);
    const planId = refused.current?.planId as Hex;
    const before = toJson(await journal.get(planId));
    await discardOne(tab, journal);
    const r = await tab.resume(refused.sequenceId, { ...fast, reviewedAdvisory: planned.advisory });
    expect(r.reason).toMatchObject({ code: "ADVISORY_CHANGED" });
    expect(w.sends()).toBe(1);
    expect(toJson(await journal.get(planId))).toBe(before);
  });
});

const RESET = `0x${"5e".repeat(32)}` as Hex;
/** Another journal scope's record under `plan`'s id: the same plan, journaled on this deployment seeded again. */
const foreignOf = (plan: Plan): AttemptRecord => ({
  schema: "efs-sdk-attempt/1",
  planId: plan.id,
  plan: { ...plan, genesisBlockHash: RESET },
  stage: "SUBMITTED",
  txHash: `0x${"7a".repeat(32)}` as Hex,
  history: [{ stage: "SUBMITTED", at: 1 }],
});
const TAKEN =
  "Another deployment has a saved transaction record with this plan ID. Nothing was sent for this step. Prepare a different plan and review it.";
const stored = async (journal: Journal, id: Hex) => {
  const r = await journal.get(id);
  return r ? encodeJournalRecord(r) : undefined;
};
type TagPart = Awaited<ReturnType<typeof tagPlan>>["parts"][number];
const inputOf = (p: TagPart) => ({
  actions: p.actions,
  bodies: p.bodies,
  effects: p.effects,
  ...(p.guard ? { guard: p.guard } : {}),
});

describe("a plan id another scope's record holds (issue 90, PLAN_ID_TAKEN)", () => {
  it("resume of a save whose part's id is taken: NOT_STARTED PLAN_ID_TAKEN, no wallet, the other record byte-identical; again at the same head, the same answer (12d, 12f)", async () => {
    const journal = memoryJournal();
    const w = wallet(1608);
    const tab = await writerOf(w, journal);
    const planned = await tagPlan(tab);
    // A save that stops before its part is sent (a discard since the review), so resume plans the part.
    await discardOne(tab, journal);
    const first = await tab.runSequence(planned.parts, {
      ...fast,
      reviewedAdvisory: planned.advisory,
    });
    expect(first.reason?.code).toBe("ADVISORY_CHANGED");
    // The part as the save plans it at this head, journaled by another scope first.
    const predicted = await tab.planActions(inputOf(planned.parts[0] as TagPart));
    if (predicted.status !== "PLANNED") throw new Error(predicted.status);
    await journal.put(foreignOf(predicted.plan));
    const theirs = await stored(journal, predicted.plan.id);
    for (let i = 0; i < 2; i++) {
      const r = await tab.resume(first.sequenceId, {
        ...fast,
        reviewedAdvisory: first.reason?.advisory as DiscardAdvisory,
      });
      expect(r).toMatchObject({
        state: "NOT_STARTED",
        committed: 0,
        reason: { code: "PLAN_ID_TAKEN", retry: "after-replan", detail: TAKEN },
      });
      expect(await stored(journal, predicted.plan.id)).toBe(theirs);
    }
    expect(w.sends()).toBe(0);
    // A direct send of a plan made again at the same head: the same id, the same answer.
    const again = await tab.planActions(inputOf(planned.parts[0] as TagPart));
    if (again.status !== "PLANNED") throw new Error(again.status);
    expect(again.plan.id).toBe(predicted.plan.id);
    expect(
      await tab.send(again.plan, { reviewedAdvisory: again.advisory as DiscardAdvisory }),
    ).toMatchObject({ status: "NOT_SENT", reason: { code: "PLAN_ID_TAKEN" } });
    expect(w.sends()).toBe(0);
  });

  it("a batch whose second member's id is taken, after part 1 committed: PARTIAL PLAN_ID_TAKEN, no wallet_sendCalls, no record for the first member, part 1 intact (12d)", async () => {
    const journal = memoryJournal();
    const w = wallet(1609, { atomic: true });
    const tab = await writerOf(w, journal);
    const tab2 = await writerOf(wallet(1609), journal);
    const plans = [await tagPlan(tab), await tagPlan(tab), await tagPlan(tab)];
    const parts = plans.flatMap((p) => p.parts);
    // Part 1 alone; a discard during its wallet call stops the save before part 2.
    const template = (await onePlan(tab2)).plan;
    const id = keccak256(`0x${"7b".repeat(16)}${RUN.padStart(16, "0")}` as Hex);
    let discarding: Promise<{ status: string }> | undefined;
    w.onSend = async () => {
      await journal.put({
        schema: "efs-sdk-attempt/1",
        planId: id,
        plan: { ...template, id, calldata: "0x" },
        stage: "SUBMITTED",
        txHash: keccak256(id),
        history: [{ stage: "SUBMITTED", at: Date.now() }],
      });
      discarding = tab2.discardDamagedAttempt(id, { waitForLock: true });
    };
    const r = await tab.runSequence(parts, {
      ...fast,
      batch: "never",
      reviewedAdvisory: (plans[0] as Awaited<ReturnType<typeof tagPlan>>).advisory,
    });
    await discarding;
    expect(r).toMatchObject({
      state: "PARTIAL",
      committed: 1,
      reason: { code: "ADVISORY_CHANGED" },
    });
    const part1 = toJson(await journal.getSequence(r.sequenceId).then((s) => s?.parts[0]));
    // Parts 2 and 3 as the save plans them, as one batch: the second member's id journaled by another scope.
    const ahead = await tab.planSequence([parts[1] as TagPart, parts[2] as TagPart].map(inputOf));
    if (ahead.status !== "PLANNED") throw new Error(ahead.status);
    const [p2, p3] = ahead.plans as [Plan, Plan];
    await journal.put(foreignOf(p3));
    const theirs = await stored(journal, p3.id);
    const sends = w.sends();
    const resumed = await tab.resume(r.sequenceId, {
      ...fast,
      reviewedAdvisory: r.reason?.advisory as DiscardAdvisory,
    });
    expect(resumed).toMatchObject({
      state: "PARTIAL",
      committed: 1,
      mode: "batch",
      reason: { code: "PLAN_ID_TAKEN", detail: TAKEN },
    });
    expect(w.methods.filter((m) => m === "wallet_sendCalls")).toEqual([]);
    expect(w.sends()).toBe(sends);
    expect(await journal.get(p2.id)).toBeUndefined();
    expect(await stored(journal, p3.id)).toBe(theirs);
    expect(toJson((await journal.getSequence(r.sequenceId))?.parts[0])).toBe(part1);
  });

  it("another scope writes the id between the check and the write-ahead: the guarded write refuses, PLAN_ID_TAKEN, no wallet send (12e, a send)", async () => {
    const inner = memoryJournal();
    const w = wallet(1610);
    const planned = await onePlan(await writerOf(wallet(1610), inner));
    const theirs = foreignOf(planned.plan);
    let armed = true;
    // The check's read of the row returns what it read; the other scope's record lands right after it.
    const racing = Object.assign(Object.create(inner) as Journal, {
      get: async (planId: Hex) => {
        const r = await inner.get(planId);
        if (armed && planId === planned.plan.id) {
          armed = false;
          await inner.put(theirs);
        }
        return r;
      },
    });
    const tab = await writerOf(w, racing);
    expect(await tab.send(planned.plan, { reviewedAdvisory: planned.advisory })).toMatchObject({
      status: "NOT_SENT",
      reason: { code: "PLAN_ID_TAKEN" },
    });
    expect(armed).toBe(false);
    expect(w.sends()).toBe(0);
    expect(await stored(inner, planned.plan.id)).toBe(encodeJournalRecord(theirs));
  });

  it("the same race on a batch's second member: the first member written ends NOT_SENT, PLAN_ID_TAKEN, no wallet_sendCalls (12e, a batch)", async () => {
    const inner = memoryJournal();
    const w = wallet(1611, { atomic: true });
    const planner = await writerOf(wallet(1611), inner);
    const ahead = await planner.planSequence(
      [...(await tagPlan(planner)).parts, ...(await tagPlan(planner)).parts].map(inputOf),
    );
    if (ahead.status !== "PLANNED") throw new Error(ahead.status);
    const [p1, p2] = ahead.plans as [Plan, Plan];
    const theirs = foreignOf(p2);
    let armed = true;
    const racing = Object.assign(Object.create(inner) as Journal, {
      get: async (planId: Hex) => {
        const r = await inner.get(planId);
        if (armed && planId === p2.id) {
          armed = false;
          await inner.put(theirs);
        }
        return r;
      },
    });
    const sent = await sendPlansAsBatch(efs, racing, w.provider, [p1, p2], {
      reviewedAdvisory: ahead.advisory as DiscardAdvisory,
    });
    expect(sent).toMatchObject({ status: "NOT_SENT", reason: { code: "PLAN_ID_TAKEN" } });
    expect(armed).toBe(false);
    expect((await inner.get(p1.id))?.stage).toBe("NOT_SENT");
    expect(await stored(inner, p2.id)).toBe(encodeJournalRecord(theirs));
    expect(w.methods.filter((m) => m === "wallet_sendCalls")).toEqual([]);
  });
});

const HIDE_WORDS_ =
  "The earlier transaction could still go through and cost you a fee. Hiding this warning does not cancel it. You can turn the warning back on in save history.";

describe("hide this warning (issue 90, §4; ruling 4)", () => {
  it("hidden in tab 2 while tab 1 shows [D1]: tab 1's press sends; D1's evidence unchanged, out of `active`; a later D2 is in it; restored, D1 is back, its history has both lines (14)", async () => {
    const journal = memoryJournal();
    const w1 = wallet(1618);
    const tab1 = await writerOf(w1, journal);
    const tab2 = await writerOf(wallet(1618), journal);
    const D1 = await discardOne(tab2, journal);
    const shown = await onePlan(tab1);
    expect(shown.advisory.active).toEqual([D1.planId]);
    expect(await tab2.hideDiscardWarning(D1.planId, { hidden: true })).toEqual({
      kind: "efs.hideDiscardWarning",
      planId: D1.planId,
      status: "HIDDEN",
    });
    const hiddenNow = await tab2.discardAdvisory();
    expect(hiddenNow).toMatchObject({ risk: "UNKNOWN", active: [] });
    expect(hiddenNow.attempts[0]).toMatchObject({
      collision: { state: "UNKNOWN" },
      outcome: "UNKNOWN",
      hidden: { at: expect.any(Number) },
    });
    // The id is a display memo: it follows what the line shows, which the hide changed.
    expect(hiddenNow.id).not.toBe(shown.advisory.id);
    // Another tab's hide removes nothing tab 1 reviewed: it sends.
    const sent = await tab1.send(shown.plan, { reviewedAdvisory: shown.advisory });
    expect(sent.status).toBe("SUBMITTED");
    if (sent.status === "SUBMITTED") await receipt(sent.txHash);
    // Idempotent: hiding again writes nothing.
    const once = encodeJournalRecord((await journal.get(D1.planId)) as AttemptRecord);
    expect((await tab2.hideDiscardWarning(D1.planId, { hidden: true })).status).toBe("HIDDEN");
    expect(encodeJournalRecord((await journal.get(D1.planId)) as AttemptRecord)).toBe(once);
    // A later discard is not muted, and the hidden one still counts for the press.
    const D2 = await discardOne(tab2, journal);
    expect((await tab1.discardAdvisory()).active).toEqual([D2.planId]);
    const next = await onePlan(tab1);
    expect(
      await tab1.send(next.plan, {
        // Only D2 acknowledged: the hidden D1 is still in the set the press compares.
        reviewedAdvisory: {
          ...next.advisory,
          attempts: next.advisory.attempts.filter((a) => a.planId === D2.planId),
        },
      }),
    ).toMatchObject({ status: "NOT_SENT", reason: { code: "ADVISORY_CHANGED" } });
    expect(await tab2.hideDiscardWarning(D1.planId, { hidden: false })).toMatchObject({
      status: "SHOWN",
    });
    const back = await tab1.discardAdvisory();
    expect([...back.active].sort()).toEqual([D1.planId, D2.planId].sort());
    expect(back.attempts.find((a) => a.planId === D1.planId)).not.toHaveProperty("hidden");
    const lines = ((await journal.get(D1.planId)) as AttemptRecord).history.map((h) => h.detail);
    expect(lines.filter((l) => l?.includes("warning hidden"))).toHaveLength(1);
    expect(lines.filter((l) => l?.includes("warning shown again"))).toHaveLength(1);
    expect(HIDE_WARNING_WORDS).toBe(HIDE_WORDS_);
  });

  it("hidden when reviewed, then restored in another tab: the press answers ADVISORY_CHANGED, no wallet; visible when reviewed, then hidden: it sends; an unchanged retry after each goes (issue 90, Codex hold 1)", async () => {
    const journal = memoryJournal();
    const w1 = wallet(1620);
    const tab1 = await writerOf(w1, journal);
    const tab2 = await writerOf(wallet(1620), journal);
    const D1 = await discardOne(tab2, journal);
    expect((await tab2.hideDiscardWarning(D1.planId, { hidden: true })).status).toBe("HIDDEN");
    // Tab 1 reviews with the warning hidden: no line shown.
    const quiet = await onePlan(tab1);
    expect(quiet.advisory).toMatchObject({ risk: "UNKNOWN", active: [] });
    // Tab 2 turns it back on.
    expect((await tab2.hideDiscardWarning(D1.planId, { hidden: false })).status).toBe("SHOWN");
    const refused = await tab1.send(quiet.plan, { reviewedAdvisory: quiet.advisory });
    expect(refused).toMatchObject({
      status: "NOT_SENT",
      reason: { code: "ADVISORY_CHANGED", retry: "after-review" },
    });
    expect(w1.sends()).toBe(0);
    if (refused.status !== "NOT_SENT") throw new Error(refused.status);
    // The words allow a restored warning: not "discarded since this was reviewed" alone.
    expect(refused.reason.detail).not.toMatch(/discarded since this was reviewed/);
    expect(refused.reason.detail).toMatch(/warning turned back on/);
    expect(refused.reason.advisory?.active).toEqual([D1.planId]);
    // The unchanged retry, with the advisory the answer carried: it goes, once.
    const again = await tab1.send(quiet.plan, {
      reviewedAdvisory: refused.reason.advisory as DiscardAdvisory,
    });
    expect(again.status).toBe("SUBMITTED");
    expect(w1.sends()).toBe(1);
    if (again.status === "SUBMITTED") await receipt(again.txHash);
    // The other way: reviewed with the line shown, then hidden in tab 2 (a shrink): the press sends.
    const shown = await onePlan(tab1);
    expect(shown.advisory.active).toEqual([D1.planId]);
    expect((await tab2.hideDiscardWarning(D1.planId, { hidden: true })).status).toBe("HIDDEN");
    const sent = await tab1.send(shown.plan, { reviewedAdvisory: shown.advisory });
    expect(sent.status).toBe("SUBMITTED");
    expect(w1.sends()).toBe(2);
    if (sent.status === "SUBMITTED") await receipt(sent.txHash);
    // And the unchanged retry of that review on the next plan goes too.
    const next = await onePlan(tab1);
    const sent2 = await tab1.send(next.plan, { reviewedAdvisory: shown.advisory });
    expect(sent2.status).toBe("SUBMITTED");
    expect(w1.sends()).toBe(3);
    if (sent2.status === "SUBMITTED") await receipt(sent2.txHash);
  });

  it("hidden when reviewed and still hidden at the press: it sends, and so does the unchanged retry (issue 90, Codex hold 1)", async () => {
    const journal = memoryJournal();
    const w1 = wallet(1624);
    const tab = await writerOf(w1, journal);
    const D1 = await discardOne(tab, journal);
    expect((await tab.hideDiscardWarning(D1.planId, { hidden: true })).status).toBe("HIDDEN");
    const quiet = await onePlan(tab);
    expect(quiet.advisory).toMatchObject({ risk: "UNKNOWN", active: [] });
    const sent = await tab.send(quiet.plan, { reviewedAdvisory: quiet.advisory });
    expect(sent.status).toBe("SUBMITTED");
    if (sent.status === "SUBMITTED") await receipt(sent.txHash);
    const next = await onePlan(tab);
    const again = await tab.send(next.plan, { reviewedAdvisory: quiet.advisory });
    expect(again.status).toBe("SUBMITTED");
    expect(w1.sends()).toBe(2);
    if (again.status === "SUBMITTED") await receipt(again.txHash);
  });

  it("only for a discarded attempt that proves nothing (kind a): a proven one, an undiscarded one, another account's: REFUSED, nothing written", async () => {
    const journal = memoryJournal();
    const wl = wallet(1619);
    const tab = await writerOf(wl, journal);
    const part = (await tagPlan(tab)).parts[0] as TagPart;
    const planned = await tab.planActions(inputOf(part));
    if (planned.status !== "PLANNED") throw new Error(planned.status);
    await discardProven(tab, wl, journal, part, planned.plan);
    const before = encodeJournalRecord((await journal.get(planned.plan.id)) as AttemptRecord);
    expect(await tab.hideDiscardWarning(planned.plan.id, { hidden: true })).toMatchObject({
      status: "REFUSED",
      reason: { code: "INVALID" },
    });
    expect(encodeJournalRecord((await journal.get(planned.plan.id)) as AttemptRecord)).toBe(before);
    const other = await onePlan(tab);
    await journal.put({
      schema: "efs-sdk-attempt/1",
      planId: other.plan.id,
      plan: other.plan,
      stage: "SUBMITTED",
      history: [{ stage: "SUBMITTED", at: 1 }],
    });
    expect(await tab.hideDiscardWarning(other.plan.id, { hidden: true })).toMatchObject({
      status: "REFUSED",
      reason: { code: "INVALID" },
    });
    const D = await discardOne(await writerOf(wallet(1617), journal), journal);
    expect(await tab.hideDiscardWarning(D.planId, { hidden: true })).toMatchObject({
      status: "REFUSED",
      reason: { code: "NOT_IN_JOURNAL" },
    });
    expect((await journal.get(D.planId))?.discarded).not.toHaveProperty("hidden");
    await expect(tab.hideDiscardWarning(D.planId, {} as never)).rejects.toThrow(/hidden/);
  });
});

/**
 * A legacy discard (written before the owner lock: `discarded: { at }`) of a part whose plan lock fields are damaged,
 * in an open save of `w`'s account: only that save names it (issue 90, 12c).
 */
async function legacyDiscard(w: W, wl: Wallet, journal: Journal) {
  const { plan } = await onePlan(w);
  const id = keccak256(toHex(`${RUN}-legacy-${++saves}`));
  const { chainId: _c, ...bad } = { ...plan, id, calldata: "0x" as Hex };
  void _c;
  const parts: SequencePart[] = [
    { actions: [], bodies: [], effects: [{ code: "t", args: {} }], planId: id, discarded: true },
  ];
  const seq: SequenceRecord = {
    schema: "efs-sdk-sequence/1",
    sequenceId: keccak256(toHex(`${RUN}-legacy-save-${saves}`)),
    lock: lockKey({ ...efs.deployment, account: wl.me }),
    chainId: efs.deployment.chainId,
    realmId: efs.deployment.realmId,
    ledger: efs.deployment.ledger,
    account: wl.me,
    parts,
    partsHash: partsHashOf(parts),
    state: "IN_FLIGHT",
    history: [{ state: "IN_FLIGHT", at: 1 }],
  };
  await journal.putSequence(seq);
  await journal.put({
    schema: "efs-sdk-attempt/1",
    planId: id,
    plan: bad as unknown as Plan,
    stage: "SUBMITTED",
    txHash: keccak256(id),
    history: [{ stage: "SUBMITTED", at: 1 }],
    discarded: { at: 5 },
  });
  return { id, seq };
}

describe("a legacy discard is found under the lock, as the review finds it (issue 90, Codex hold 2)", () => {
  it("a first direct send with no review: ADVISORY_CHANGED naming it, no wallet; it gains its owner lock under the held lock; the retry goes", async () => {
    const journal = memoryJournal();
    const wl = wallet(1621);
    const tab = await writerOf(wl, journal);
    // Planned first: nothing reads the advisory (or writes its backfill) between the legacy row and the press.
    const { plan } = await onePlan(tab);
    const { id, seq } = await legacyDiscard(tab, wl, journal);
    const r = await tab.send(plan);
    expect(r).toMatchObject({ status: "NOT_SENT", reason: { code: "ADVISORY_CHANGED" } });
    expect(wl.sends()).toBe(0);
    if (r.status !== "NOT_SENT") throw new Error(r.status);
    expect(r.reason.advisory).toMatchObject({ active: [id] });
    expect(r.reason.advisory?.attempts[0]?.sequenceId).toBe(seq.sequenceId);
    expect((await journal.get(id))?.discarded).toEqual({ at: 5, lock: seq.lock });
    const again = await tab.send(plan, { reviewedAdvisory: r.reason.advisory as DiscardAdvisory });
    expect(again.status).toBe("SUBMITTED");
    expect(wl.sends()).toBe(1);
    if (again.status === "SUBMITTED") await receipt(again.txHash);
  });

  it("the review's backfill skipped (the account's lock held): a press with no review still answers ADVISORY_CHANGED, no wallet; with that review it goes", async () => {
    const journal = memoryJournal();
    const wl = wallet(1622);
    const tab = await writerOf(wl, journal);
    // Planned, and the lock named, before the legacy row: no read writes its backfill first.
    const { plan } = await onePlan(tab);
    const lock = lockKey({ ...efs.deployment, account: wl.me });
    const { id } = await legacyDiscard(tab, wl, journal);
    // Read while another call holds the account's lock: found, but not written.
    const review = (await journal.withLock(lock, true, () =>
      tab.discardAdvisory(),
    )) as DiscardAdvisory;
    expect(review.active).toEqual([id]);
    expect((await journal.get(id))?.discarded).toEqual({ at: 5 });
    expect(await tab.send(plan)).toMatchObject({
      status: "NOT_SENT",
      reason: { code: "ADVISORY_CHANGED" },
    });
    expect(wl.sends()).toBe(0);
    const sent = await tab.send(plan, { reviewedAdvisory: review });
    expect(sent.status).toBe("SUBMITTED");
    if (sent.status === "SUBMITTED") await receipt(sent.txHash);
  });

  it("a batch with no review: NOT_SENT ADVISORY_CHANGED naming it, no wallet_sendCalls", async () => {
    const journal = memoryJournal();
    const wl = wallet(1623, { atomic: true });
    const tab = await writerOf(wl, journal);
    const ahead = await tab.planSequence(
      [...(await tagPlan(tab)).parts, ...(await tagPlan(tab)).parts].map(inputOf),
    );
    if (ahead.status !== "PLANNED") throw new Error(ahead.status);
    // Written after the planning: nothing reads the advisory before the press.
    const { id } = await legacyDiscard(tab, wl, journal);
    const sent = await sendPlansAsBatch(efs, journal, wl.provider, ahead.plans as Plan[]);
    expect(sent).toMatchObject({ status: "NOT_SENT", reason: { code: "ADVISORY_CHANGED" } });
    if (sent.status !== "NOT_SENT") throw new Error(sent.status);
    expect(sent.reason.advisory?.active).toEqual([id]);
    expect(
      wl.methods.filter((m) => m === "wallet_sendCalls" || m === "eth_sendTransaction"),
    ).toEqual([]);
  });
});

/** The journal calls of a clean press (fb8327d's shape), in order. */
const CLEAN_SEND = ["withLock", "get", "unresolved", "replaceIf"];
const CLEAN_BATCH = ["withLock", "get", "get", "unresolved", "replaceIf", "replaceIf"];

/** `inner`, with each journal call's name recorded in order while `on()` holds. */
function counted(inner: Journal) {
  const calls: string[] = [];
  let counting = false;
  const journal = new Proxy(inner, {
    get(t, key) {
      const v = (t as unknown as Record<string | symbol, unknown>)[key];
      if (typeof v !== "function") return v;
      return (...args: unknown[]) => {
        if (counting) calls.push(String(key));
        return (v as (...x: unknown[]) => unknown).apply(t, args);
      };
    },
  }) as Journal;
  return {
    journal,
    calls,
    on: () => {
      calls.length = 0;
      counting = true;
    },
    off: () => {
      counting = false;
    },
  };
}

describe("a clean press reads no saves (issue 90, call-count guard)", () => {
  // The journal calls from the press to the wallet request, with no discard, no twin and no nonce holder: the shape
  // of the press before issue 90's review hold. An open-save read here would cost every press (it grows with the
  // account's stored saves).
  it("a direct send: withLock, get, unresolved, replaceIf; no openSequences", async () => {
    const c = counted(memoryJournal());
    const wl = wallet(1625);
    const tab = await writerOf(wl, c.journal);
    const { plan, advisory } = await onePlan(tab);
    c.on();
    const sent = await tab.send(plan, { reviewedAdvisory: advisory, onWalletRequest: c.off });
    c.off();
    expect(sent.status).toBe("SUBMITTED");
    expect(c.calls).toEqual(CLEAN_SEND);
    if (sent.status === "SUBMITTED") await receipt(sent.txHash);
  });

  it("a batch: the same reads once, a guarded write per part; no openSequences", async () => {
    const c = counted(memoryJournal());
    const wl = wallet(1626, { atomic: true });
    const tab = await writerOf(wl, c.journal);
    const ahead = await tab.planSequence(
      [...(await tagPlan(tab)).parts, ...(await tagPlan(tab)).parts].map(inputOf),
    );
    if (ahead.status !== "PLANNED") throw new Error(ahead.status);
    c.on();
    await sendPlansAsBatch(efs, c.journal, wl.provider, ahead.plans as Plan[], {
      reviewedAdvisory: ahead.advisory as DiscardAdvisory,
      onWalletRequest: c.off,
    });
    c.off();
    expect(wl.methods).toContain("wallet_sendCalls");
    expect(c.calls).toEqual(CLEAN_BATCH);
  });
});

// Step 3: what clears a discarded attempt (§4). Kind (b): its own calldata proves its lookup (the save's part is what
// is damaged), so reconcile reads it at the finalized block; kind (a) proves nothing and is never cleared. These warp
// the chain's clock, so they run last, and each plans before it warps (the planner refuses a block more than
// CLOCK_SKEW_SECONDS ahead of this machine's clock).
const finalize = () => rpc("anvil_mine", ["0x50"]); // anvil finalizes 64 blocks behind the head
const warp = async (seconds: number) => {
  await rpc("evm_increaseTime", [seconds]);
  await rpc("evm_mine");
};
/** The same publication signed with another deadline: calldata, digest and id derived again. */
function withDeadline(plan: Plan, deadline: bigint): Plan {
  const ctx = {
    nonce: plan.nonce,
    deadline,
    expectedExecutionSet: plan.executionSet,
    expectedAcceptanceProfile: plan.acceptanceProfile,
  };
  const guard = plan.guard ?? EMPTY_GUARD;
  const digest = nativeIntentDigest({
    realmId: plan.realmId,
    principal: plan.principal,
    nonce: plan.nonce,
    deadline,
    expectedExecutionSet: plan.executionSet,
    expectedAcceptanceProfile: plan.acceptanceProfile,
    guardHash: keccak256(guard),
    actionsHash: actionsHash(plan.actions),
  });
  return {
    ...plan,
    deadline,
    id: digest,
    digest,
    calldata: encodeFunctionData({
      abi: ledgerAbi,
      functionName: "execute",
      args: [plan.actions as never, plan.bodies, ctx, guard],
    }),
  };
}
let saves = 0;
/**
 * Kind (b): `plan`'s own attempt, intact, as a part of a save whose part is damaged (its bodies are not the plan's),
 * so the part's lookup fails and the person discards it; the record's own calldata still proves its lookup.
 */
async function discardProven(w: W, wl: Wallet, journal: Journal, part: TagPart, plan: Plan) {
  const parts: SequencePart[] = [
    {
      ...inputOf(part),
      bodies: part.bodies.map(() => "0x00" as Hex),
      planId: plan.id,
      deadline: plan.deadline,
    },
  ];
  const seq: SequenceRecord = {
    schema: "efs-sdk-sequence/1",
    sequenceId: keccak256(toHex(`${RUN}-proven-${++saves}`)),
    lock: lockKey({ ...efs.deployment, account: wl.me }),
    chainId: efs.deployment.chainId,
    realmId: efs.deployment.realmId,
    ledger: efs.deployment.ledger,
    account: wl.me,
    parts,
    partsHash: partsHashOf(parts),
    state: "IN_FLIGHT",
    history: [{ state: "IN_FLIGHT", at: 1 }],
  };
  await journal.putSequence(seq);
  await journal.put({
    schema: "efs-sdk-attempt/1",
    planId: plan.id,
    plan,
    stage: "SUBMISSION_POSSIBLE",
    history: [{ stage: "SUBMISSION_POSSIBLE", at: Date.now() }],
  });
  expect(await w.discardDamagedAttempt(plan.id)).toMatchObject({
    status: "DISCARDED",
    sequenceId: seq.sequenceId,
  });
  const a = (await w.discardAdvisory()).attempts.find((x) => x.planId === plan.id);
  expect(a?.proves).toEqual({ nonce: plan.nonce, deadline: plan.deadline });
  return seq.sequenceId;
}
/** `plan`'s own transaction, through the account's key: it lands. */
async function broadcast(wl: Wallet, plan: Plan): Promise<Hex> {
  const hash = (await wl.provider.request({
    method: "eth_sendTransaction",
    params: [{ to: efs.deployment.ledger, data: plan.calldata, gas: "0x2dc6c0" }],
  })) as Hex;
  await receipt(hash);
  const r = (await rpc("eth_getTransactionReceipt", [hash])) as { status: Hex };
  expect(r.status).toBe("0x1");
  return hash;
}
const attemptOf = async (w: W, id: Hex) =>
  (await w.discardAdvisory()).attempts.find((x) => x.planId === id);
const DISCARD_WORDS_ =
  "This may already have been saved or could still go through. Discarding stops local tracking, not the transaction. Saving again could duplicate it or cost another fee.";

describe("what clears a discarded attempt (issue 90, §4)", () => {
  it("(b) ADMITTED: UNKNOWN while its admission is only at latest; CLEARED once finalized, COMMITTED final, reason DISCARDED kept; once; the save stays abandon-only (10)", async () => {
    const journal = memoryJournal();
    const wl = wallet(1612);
    const tab = await writerOf(wl, journal);
    const part = (await tagPlan(tab)).parts[0] as TagPart;
    const planned = await tab.planActions(inputOf(part));
    if (planned.status !== "PLANNED") throw new Error(planned.status);
    const plan = planned.plan;
    const save = await discardProven(tab, wl, journal, part, plan);
    await broadcast(wl, plan);
    expect(await tab.reconcile(plan.id)).toMatchObject({
      outcome: "UNKNOWN",
      reason: { code: "DISCARDED", retry: "after-reconcile" },
    });
    expect((await attemptOf(tab, plan.id))?.collision).toEqual({ state: "UNKNOWN" });
    await finalize();
    const before = toJson((await journal.get(plan.id))?.plan);
    const r = await tab.reconcile(plan.id);
    expect(r).toMatchObject({
      outcome: "COMMITTED",
      final: true,
      reason: { code: "DISCARDED", retry: "never", detail: DISCARD_WORDS_ },
    });
    const a = await attemptOf(tab, plan.id);
    expect(a).toMatchObject({
      collision: { state: "CLEARED", by: "ADMITTED" },
      outcome: "COMMITTED",
    });
    expect(a?.collision.state === "CLEARED" && typeof a.collision.at.blockNumber).toBe("bigint");
    const adv = await tab.discardAdvisory();
    expect(adv).toMatchObject({ risk: "NONE", active: [] });
    const rec = (await journal.get(plan.id)) as AttemptRecord;
    expect(rec.stage).toBe("SUBMISSION_POSSIBLE");
    expect(toJson(rec.plan)).toBe(before);
    expect(rec.history.at(-1)?.detail).toContain("cleared: ADMITTED");
    // Once: a second reconcile reads the clear and writes nothing.
    const stored = encodeJournalRecord(rec);
    expect(await tab.reconcile(plan.id)).toMatchObject({ outcome: "COMMITTED", final: true });
    expect(encodeJournalRecord((await journal.get(plan.id)) as AttemptRecord)).toBe(stored);
    // Clearing never revives the save.
    expect(await tab.resume(save, fast)).toMatchObject({ reason: { code: "DISCARDED" } });
    expect(await tab.abandon(save)).toMatchObject({ state: "ABANDONED" });
    expect((await attemptOf(tab, plan.id))?.collision.state).toBe("CLEARED");
  });

  it("(b) NONCE_TAKEN: another plan admitted at its nonce, finalized: CLEARED NONCE_TAKEN, NOT_COMMITTED_PROVEN (10)", async () => {
    const journal = memoryJournal();
    const wl = wallet(1613);
    const tab = await writerOf(wl, journal);
    const part = (await tagPlan(tab)).parts[0] as TagPart;
    const planned = await tab.planActions(inputOf(part));
    if (planned.status !== "PLANNED") throw new Error(planned.status);
    const a = planned.plan;
    const save = await discardProven(tab, wl, journal, part, a);
    const other = await onePlan(tab);
    expect(other.plan.nonce).toBe(a.nonce);
    const sent = await tab.send(other.plan, { reviewedAdvisory: await tab.discardAdvisory() });
    expect(sent.status).toBe("SUBMITTED");
    if (sent.status === "SUBMITTED") await receipt(sent.txHash);
    expect((await tab.reconcile(a.id)).outcome).toBe("UNKNOWN");
    await finalize();
    expect(await tab.reconcile(a.id)).toMatchObject({
      outcome: "NOT_COMMITTED_PROVEN",
      final: true,
      reason: { code: "DISCARDED" },
    });
    expect(await attemptOf(tab, a.id)).toMatchObject({
      collision: { state: "CLEARED", by: "NONCE_TAKEN" },
      outcome: "NOT_COMMITTED_PROVEN",
    });
    expect(await tab.resume(save, fast)).toMatchObject({ reason: { code: "DISCARDED" } });
  });

  it("{A, B} reviewed, A cleared, then the press: it sends with no return; {A} reviewed and the set now {B}: ADVISORY_CHANGED (2d)", async () => {
    const journal = memoryJournal();
    const wl = wallet(1617);
    const tab = await writerOf(wl, journal);
    const part = (await tagPlan(tab)).parts[0] as TagPart;
    const planned = await tab.planActions(inputOf(part));
    if (planned.status !== "PLANNED") throw new Error(planned.status);
    const A = planned.plan;
    await discardProven(tab, wl, journal, part, A);
    const onlyA = await tab.discardAdvisory();
    const B = await discardOne(tab, journal);
    const both = await tab.discardAdvisory();
    expect(unknownOf(both).sort()).toEqual([A.id, B.planId].sort());
    await broadcast(wl, A);
    await finalize();
    expect((await tab.reconcile(A.id)).outcome).toBe("COMMITTED");
    expect(unknownOf(await tab.discardAdvisory())).toEqual([B.planId]);
    // A shrink needs no renewed review.
    const next = await onePlan(tab);
    const sends = wl.sends();
    const sent = await tab.send(next.plan, { reviewedAdvisory: both });
    expect(sent.status).toBe("SUBMITTED");
    expect(wl.sends()).toBe(sends + 1);
    if (sent.status === "SUBMITTED") await receipt(sent.txHash);
    // The advisory as it is now ({B}): a cleared A is no longer in the risk set, so it needs no review.
    const now = await onePlan(tab);
    expect(unknownOf(now.advisory)).toEqual([B.planId]);
    const sent2 = await tab.send(now.plan, { reviewedAdvisory: now.advisory });
    expect(sent2.status).toBe("SUBMITTED");
    expect(wl.sends()).toBe(sends + 2);
    if (sent2.status === "SUBMITTED") await receipt(sent2.txHash);
    // {A} reviewed, and B is new to it.
    const last = await onePlan(tab);
    expect(await tab.send(last.plan, { reviewedAdvisory: onlyA })).toMatchObject({
      status: "NOT_SENT",
      reason: { code: "ADVISORY_CHANGED" },
    });
    expect(wl.sends()).toBe(sends + 2);
  });

  it("(b) DEADLINE_PASSED: a finalized block past its nonzero deadline with no admission; a zero deadline never clears by time (10)", async () => {
    const journal = memoryJournal();
    const wl = wallet(1614);
    const tab = await writerOf(wl, journal);
    const part = (await tagPlan(tab)).parts[0] as TagPart;
    const planned = await tab.planActions({ ...inputOf(part), deadlineSeconds: 120 });
    if (planned.status !== "PLANNED") throw new Error(planned.status);
    const plan = planned.plan;
    const save = await discardProven(tab, wl, journal, part, plan);
    // A zero-deadline twin of another part, on another account's save.
    const wz = wallet(1615);
    const tz = await writerOf(wz, journal);
    const zpart = (await tagPlan(tz)).parts[0] as TagPart;
    const zp = await tz.planActions(inputOf(zpart));
    if (zp.status !== "PLANNED") throw new Error(zp.status);
    const zero = withDeadline(zp.plan, 0n);
    await discardProven(tz, wz, journal, zpart, zero);
    await warp(600);
    // Past the deadline at the latest block, but not at the finalized one: nothing clears.
    expect((await tab.reconcile(plan.id)).outcome).toBe("UNKNOWN");
    expect((await attemptOf(tab, plan.id))?.collision.state).toBe("UNKNOWN");
    await finalize();
    expect(await tab.reconcile(plan.id)).toMatchObject({
      outcome: "NOT_COMMITTED_PROVEN",
      final: true,
      reason: { code: "DISCARDED" },
    });
    expect(await attemptOf(tab, plan.id)).toMatchObject({
      collision: { state: "CLEARED", by: "DEADLINE_PASSED" },
    });
    expect(await tab.resume(save, fast)).toMatchObject({ reason: { code: "DISCARDED" } });
    // The same finalized block is past any deadline the zero-deadline plan could have had: it still never clears.
    expect(await tz.reconcile(zero.id)).toMatchObject({
      outcome: "UNKNOWN",
      reason: { code: "DISCARDED", retry: "after-reconcile" },
    });
    expect((await attemptOf(tz, zero.id))?.collision).toEqual({ state: "UNKNOWN" });
  });
  it("(a) never clears: past any deadline, the account's nonce advanced, a receipt for its hash, a later send, its save abandoned: UNKNOWN each time, and no nonce hold (11)", async () => {
    const journal = memoryJournal();
    const wl = wallet(1616);
    const tab = await writerOf(wl, journal);
    // A real successful transaction of this account, whose hash the damaged record holds.
    const transfer = (await wl.provider.request({
      method: "eth_sendTransaction",
      params: [{ to: wl.me, data: "0x" }],
    })) as Hex;
    await receipt(transfer);
    const { plan } = await onePlan(tab);
    const id = keccak256(toHex(`${RUN}-kind-a`));
    const S: SequenceRecord = {
      schema: "efs-sdk-sequence/1",
      sequenceId: keccak256(toHex(`${RUN}-kind-a-save`)),
      lock: lockKey({ ...efs.deployment, account: wl.me }),
      chainId: efs.deployment.chainId,
      realmId: efs.deployment.realmId,
      ledger: efs.deployment.ledger,
      account: wl.me,
      parts: [{ actions: [], bodies: [], effects: [{ code: "t", args: {} }], planId: id }],
      state: "IN_FLIGHT",
      history: [{ state: "IN_FLIGHT", at: 1 }],
    };
    S.partsHash = partsHashOf(S.parts);
    await journal.putSequence(S);
    await journal.put({
      schema: "efs-sdk-attempt/1",
      planId: id,
      plan: { ...plan, id, calldata: "0x" },
      stage: "SUBMITTED",
      txHash: transfer,
      history: [{ stage: "SUBMITTED", at: Date.now() }],
    });
    expect(await tab.discardDamagedAttempt(id)).toMatchObject({ status: "DISCARDED" });
    const still = async (step: string) => {
      expect(await tab.reconcile(id), step).toMatchObject({
        outcome: "UNKNOWN",
        reason: { code: "DISCARDED", retry: "never" },
      });
      expect((await attemptOf(tab, id))?.collision, step).toEqual({ state: "UNKNOWN" });
      expect((await journal.get(id))?.discarded, step).not.toHaveProperty("cleared");
    };
    await still("discarded");
    // A later send: no hold (it is discarded), so it goes, and the account's nonce advances.
    const fresh = await onePlan(tab);
    const sent = await tab.send(fresh.plan, { reviewedAdvisory: fresh.advisory });
    expect(sent.status).toBe("SUBMITTED");
    if (sent.status === "SUBMITTED") await receipt(sent.txHash);
    await finalize();
    await still("a later send, the account's nonce advanced");
    await warp(3600);
    await finalize();
    await still("past any deadline, finalized");
    expect(await tab.abandon(S.sequenceId)).toMatchObject({ state: "ABANDONED" });
    await still("its save abandoned");
  });
});
