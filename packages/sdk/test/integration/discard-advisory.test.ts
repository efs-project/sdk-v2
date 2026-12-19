// SPDX-License-Identifier: MIT
// The discarded-attempt advisory on a chain (issue 90; docs/design/discarded-attempt-advisory.md §5): the cases where a
// send goes, a save runs, a batch is asked, a resume resends, and a planner plans. The offline cases (the shape, the
// compare's set rules, BUSY, the listings) are in test/discard-advisory.test.ts.
//
// A damaged record is written to the journal directly (the only way a record is ever damaged) and discarded through
// writer.discardDamagedAttempt. The wallet signs locally and broadcasts at once; "wallet calls" counts
// eth_sendTransaction and wallet_sendCalls. Accounts 1600 to 1619 of anvil's public development mnemonic (used by no
// other test file), on a chain of this file's own (step 3's clears mine blocks and move finality).
import { readFileSync } from "node:fs";
import { keccak256, type TransactionSerializable } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, it } from "vitest";
import type { DiscardAdvisory } from "../../src/actions/advisory.ts";
import { sendPlansAsBatch } from "../../src/actions/batch.ts";
import {
  createWriter,
  type Journal,
  memoryJournal,
  type SequenceProgress,
} from "../../src/actions/index.ts";
import { type AttemptRecord, encodeJournalRecord } from "../../src/actions/journal.ts";
import type { Plan } from "../../src/actions/types.ts";
import { createEfs, type Efs } from "../../src/client.ts";
import type { Hex } from "../../src/core/hex.ts";
import { toJson } from "../../src/core/json.ts";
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
  for (let i = 1600; i <= 1619; i++)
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
