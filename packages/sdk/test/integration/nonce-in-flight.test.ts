// SPDX-License-Identifier: MIT
// A second save from one account while the first one's transaction waits to be mined (PM ruling 2026-12-11). Each part
// is planned just before it is sent, with the ledger nonce at the latest block, so the second save's plan takes the
// nonce of the first one's unmined transaction: at most one of them can land, and the other would revert with its fee
// spent. The journal holds it back before any wallet is asked, decided by the first one's receipt read at the send:
// NOT_SENT NONCE_IN_FLIGHT naming the attempt that holds the nonce (plan id, stage, save, nonce, and why: "pending",
// no receipt yet, or "unchecked", the read failed), and the save NOT_STARTED, resumable. A receipt of either status
// ends the hold: mined, the next plan takes the next nonce; reverted, the nonce is unspent and the second goes at it,
// without waiting for the first one's deadline. Another account is never held. Last, the receipt a save reports on
// current (a report only), across a reload and a failed read.
//
// Accounts: indexes 930 to 939 of anvil's public development mnemonic, used by no other test file. Topic words carry a
// run stamp: the integration suite shares one chain.
import { readFileSync } from "node:fs";
import { type Hex, keccak256, type TransactionSerializable } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, it } from "vitest";
import { sendPlansAsBatch } from "../../src/actions/batch.ts";
import { createWriter, type Journal, memoryJournal, type Plan } from "../../src/actions/index.ts";
import { createEfs, type Efs } from "../../src/client.ts";
import { ZERO_WORD } from "../../src/core/hex.ts";
import { planTag } from "../../src/tags/index.ts";
import { recordingFetch } from "../../src/testing/index.ts";
import { ownChain } from "./own-chain.ts";
import { rewrittenReplies } from "./tamper.ts";

// A chain of this file's own: it warps time (evm_increaseTime), which the shared fixture chain never sees.
const fixture = ownChain("nonce-in-flight");
let deployment: ReturnType<typeof JSON.parse>; // what JSON.parse gives, as before
let efs: Efs;
beforeAll(() => {
  deployment = JSON.parse(readFileSync(fixture.deployment, "utf8"));
  efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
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
  const j = (await res.json()) as { result?: unknown; error?: { message: string } };
  if (j.error) throw new Error(j.error.message);
  return j.result;
}
const account = (i: number) => mnemonicToAccount(MNEMONIC, { addressIndex: i });
const balance = async (i: number) =>
  BigInt((await rpc("eth_getBalance", [account(i).address, "latest"])) as string);
const mined = async (i: number) =>
  Number(await rpc("eth_getTransactionCount", [account(i).address, "latest"]));
const pending = async (i: number) =>
  Number(await rpc("eth_getTransactionCount", [account(i).address, "pending"]));

/**
 * A wallet that signs each eth_sendTransaction with the account's key and holds it: the hash comes back at once, and
 * the transaction reaches the chain only when the test calls `land()`.
 */
function holdingWallet(index: number, o: { disconnectFirst?: boolean } = {}) {
  const a = account(index);
  const held: Hex[] = [];
  let sends = 0;
  let nonce: number | undefined;
  let drop = o.disconnectFirst === true;
  return {
    address: a.address,
    sends: () => sends,
    async land() {
      for (const raw of held.splice(0)) await rpc("eth_sendRawTransaction", [raw]);
      await rpc("evm_mine", []);
    },
    provider: {
      async request({ method, params }: { method: string; params?: unknown[] }) {
        if (method === "eth_accounts" || method === "eth_requestAccounts") return [a.address];
        if (method !== "eth_sendTransaction") return rpc(method, params ?? []);
        sends++;
        if (drop) {
          // The wallet was asked and its answer never came back (a hidden prompt, a reload mid-prompt): no hash.
          drop = false;
          throw Object.assign(new Error("disconnected"), { code: 4900 });
        }
        const tx = params?.[0] as { to: Hex; data: Hex; gas?: Hex };
        nonce ??= Number(await rpc("eth_getTransactionCount", [a.address, "pending"]));
        const fee = BigInt((await rpc("eth_gasPrice", [])) as string);
        const signed = await a.signTransaction({
          type: "eip1559",
          chainId: 31337,
          nonce: nonce++,
          to: tx.to,
          data: tx.data,
          gas: tx.gas ? BigInt(tx.gas) : 3_000_000n,
          maxFeePerGas: fee * 4n + 10_000_000_000n,
          maxPriorityFeePerGas: 1_000_000_000n,
        } satisfies TransactionSerializable);
        held.push(signed);
        return keccak256(signed);
      },
    },
  };
}
const walletWriter = (w: ReturnType<typeof holdingWallet>, journal: Journal, on: Efs = efs) =>
  createWriter(on, {
    authorizer: { kind: "eip1193", profile: "direct", provider: w.provider, account: w.address },
    journal,
  });
type W = Awaited<ReturnType<typeof walletWriter>>;
const tagParts = async (w: W, word: string) => {
  const p = await planTag(efs, w, {
    topic: [`${RUN}-${word}`],
    targets: [{ kind: "address", address: "0x00000000000000000000000000000000000000d3" }],
  });
  if (p.status !== "PLANNED") throw new Error(p.status);
  return p.parts;
};

beforeAll(async () => {
  for (let i = 930; i <= 939; i++)
    await rpc("anvil_setBalance", [account(i).address, "0x56bc75e2d63100000"]);
});

describe("a second save while the first one's transaction waits to be mined (fixture)", () => {
  it("is NOT_SENT NONCE_IN_FLIGHT naming the first attempt: no wallet request, nothing broadcast, no fee; once the first is mined it goes", async () => {
    const wallet = holdingWallet(930);
    const journal = memoryJournal();
    const w = await walletWriter(wallet, journal);
    const one = await w.runSequence(await tagParts(w, "nonce-one"), fast);
    expect(one.state).toBe("IN_FLIGHT");
    expect(wallet.sends()).toBe(1);
    const held = await journal.get(one.current?.planId as Hex);
    expect(held?.stage).toBe("SUBMITTED");
    const before = {
      balance: await balance(930),
      mined: await mined(930),
      pending: await pending(930),
    };
    // Another save (another publication: the twin guard has nothing to say), planned at the same nonce.
    const twoParts = await tagParts(w, "nonce-two");
    const two = await w.runSequence(twoParts, fast);
    expect(two).toMatchObject({
      state: "NOT_STARTED",
      committed: 0,
      reason: {
        code: "NONCE_IN_FLIGHT",
        retry: "transient",
        nonceHolder: {
          planId: one.current?.planId,
          stage: "SUBMITTED",
          sequenceId: one.sequenceId,
          nonce: held?.plan.nonce,
          why: "pending",
        },
      },
    });
    expect(two.reason?.detail).toMatch(/still on its way/);
    // The same through writer.send: a plan of the same nonce is NOT_SENT before the wallet is asked.
    const part = twoParts[0] as (typeof twoParts)[number];
    const planned = await w.planActions({
      actions: part.actions,
      bodies: part.bodies,
      effects: part.effects,
      ...(part.guard ? { guard: part.guard } : {}),
    });
    if (planned.status !== "PLANNED") throw new Error(planned.status);
    expect(planned.plan.nonce).toBe(held?.plan.nonce);
    const sent = await w.send(planned.plan);
    expect(sent).toMatchObject({
      status: "NOT_SENT",
      reason: { code: "NONCE_IN_FLIGHT", nonceHolder: { planId: one.current?.planId } },
    });
    expect(await journal.get(planned.plan.id)).toBeUndefined(); // no write-ahead: nothing could have gone out
    // Naming the holder doesn't pass it: it has a hash and no receipt (pending), never passable.
    expect(await w.send(planned.plan, { passHold: one.current?.planId as Hex })).toMatchObject({
      status: "NOT_SENT",
      reason: { code: "NONCE_IN_FLIGHT", nonceHolder: { why: "pending" } },
    });
    // Nothing was asked of the wallet, broadcast or paid.
    expect(wallet.sends()).toBe(1);
    expect({
      balance: await balance(930),
      mined: await mined(930),
      pending: await pending(930),
    }).toEqual(before);
    // The first is mined. Without reconciling it (the journal still says SUBMITTED), the second is planned at the next
    // nonce and goes.
    await wallet.land();
    expect((await journal.get(one.current?.planId as Hex))?.stage).toBe("SUBMITTED");
    // The plan made at the first one's nonce is no longer held (its receipt says mined): the ledger refuses it in
    // simulation, the nonce being spent, and still nothing reaches the wallet.
    expect(await w.send(planned.plan)).toMatchObject({ status: "STALE" });
    expect(wallet.sends()).toBe(1);
    const again = await w.resume(two.sequenceId, fast);
    expect(again.state).toBe("IN_FLIGHT");
    expect(wallet.sends()).toBe(2);
    const next = await journal.get(again.current?.planId as Hex);
    expect(next?.plan.nonce).toBe((held?.plan.nonce as bigint) + 1n);
    await wallet.land();
    expect((await w.reconcileSequence(one.sequenceId, fast)).state).toBe("COMPLETE");
    expect((await w.reconcileSequence(two.sequenceId, fast)).state).toBe("COMPLETE");
    // Both landed, and neither reverted: two transactions, both admitted.
    expect((await mined(930)) - before.mined).toBe(2);
    const receipt = (await rpc("eth_getTransactionReceipt", [next?.txHash])) as { status: Hex };
    expect(receipt.status).toBe("0x1");
  });

  it("a fresh runSequence after the first is mined goes too", async () => {
    const wallet = holdingWallet(931);
    const w = await walletWriter(wallet, memoryJournal());
    const one = await w.runSequence(await tagParts(w, "fresh-one"), fast);
    expect(one.state).toBe("IN_FLIGHT");
    const parts = await tagParts(w, "fresh-two");
    expect((await w.runSequence(parts, fast)).reason?.code).toBe("NONCE_IN_FLIGHT");
    expect(wallet.sends()).toBe(1);
    await wallet.land();
    const two = await w.runSequence(parts, fast);
    expect(two.state).toBe("IN_FLIGHT");
    expect(wallet.sends()).toBe(2);
    await wallet.land();
    expect((await w.reconcileSequence(two.sequenceId, fast)).state).toBe("COMPLETE");
  });

  it("a plan of another account, at the same ledger nonce and in the same journal, is not held", async () => {
    const journal = memoryJournal();
    const a = holdingWallet(932);
    const b = holdingWallet(933);
    const wa = await walletWriter(a, journal);
    const wb = await walletWriter(b, journal);
    const one = await wa.runSequence(await tagParts(wa, "other-a"), fast);
    expect(one.state).toBe("IN_FLIGHT");
    const two = await wb.runSequence(await tagParts(wb, "other-b"), fast);
    expect(two.state).toBe("IN_FLIGHT");
    expect([a.sends(), b.sends()]).toEqual([1, 1]);
    // Two fresh accounts: the same ledger nonce, each its own.
    const n = async (planId: Hex) => (await journal.get(planId))?.plan.nonce;
    expect(await n(two.current?.planId as Hex)).toBe(await n(one.current?.planId as Hex));
    await a.land();
    await b.land();
    expect((await wa.reconcileSequence(one.sequenceId, fast)).state).toBe("COMPLETE");
    expect((await wb.reconcileSequence(two.sequenceId, fast)).state).toBe("COMPLETE");
  });

  it("a local account: the second plan is never signed or broadcast while the first waits in the mempool", async () => {
    const w = await createWriter(efs, {
      authorizer: { kind: "local", profile: "direct", account: account(934) },
      journal: memoryJournal(),
    });
    await rpc("evm_setAutomine", [false]);
    try {
      const first = w.runSequence(await tagParts(w as never, "local-one"), fast);
      // Wait until the first transaction is in the mempool.
      for (let k = 0; k < 100 && (await pending(934)) === (await mined(934)); k++)
        await new Promise((r) => setTimeout(r, 20));
      expect((await pending(934)) - (await mined(934))).toBe(1);
      const two = await w.runSequence(await tagParts(w as never, "local-two"), fast);
      expect(two).toMatchObject({
        state: "NOT_STARTED",
        reason: { code: "NONCE_IN_FLIGHT", nonceHolder: { why: "pending" } },
      });
      expect((await pending(934)) - (await mined(934))).toBe(1); // still only the first
      await rpc("evm_mine", []);
      expect((await w.reconcileSequence((await first).sequenceId, fast)).state).toBe("COMPLETE");
      await rpc("evm_setAutomine", [true]);
      expect((await w.resume(two.sequenceId, fast)).state).toBe("COMPLETE");
    } finally {
      await rpc("evm_setAutomine", [true]);
    }
  });

  it("a batch (EIP-5792) holding a part of the unmined nonce is NOT_SENT before the wallet is asked, whichever part it is", async () => {
    const asked: string[] = [];
    const provider = {
      async request({ method, params }: { method: string; params?: unknown[] }) {
        asked.push(method);
        if (method.startsWith("wallet_") || method === "eth_sendTransaction")
          throw new Error(`the wallet was asked: ${method}`);
        return rpc(method, params ?? []);
      },
    };
    const address = account(935).address;
    const journal = memoryJournal();
    const w = await createWriter(efs, {
      authorizer: { kind: "eip1193", profile: "direct", provider, account: address },
      journal,
    });
    const asInput = (p: Awaited<ReturnType<typeof tagParts>>[number]) => ({
      actions: p.actions,
      bodies: p.bodies,
      effects: p.effects,
    });
    const [a] = await tagParts(w, "batch-a");
    const [b] = await tagParts(w, "batch-b");
    const [c] = await tagParts(w, "batch-c");
    const batch = await w.planSequence([asInput(a as never), asInput(b as never)]);
    if (batch.status !== "PLANNED") throw new Error(batch.status);
    const [p0, p1] = batch.plans as [never, never] as unknown as [
      { nonce: bigint },
      { nonce: bigint },
    ];
    for (const nonce of [p0.nonce, p1.nonce]) {
      // An attempt of another publication, SUBMITTED in this journal at that nonce (planned at it, so its calldata
      // and id name it: a record whose nonce its calldata doesn't prove is damaged, issue 77).
      const other = await w.planActions({ ...asInput(c as never), nonce });
      if (other.status !== "PLANNED") throw new Error(other.status);
      const plan = other.plan;
      await journal.put({
        schema: "efs-sdk-attempt/1",
        planId: plan.id,
        plan,
        stage: "SUBMITTED",
        history: [],
      });
      const sent = await sendPlansAsBatch(efs, journal, provider, batch.plans);
      expect(sent).toMatchObject({
        status: "NOT_SENT",
        reason: {
          code: "NONCE_IN_FLIGHT",
          retry: "after-review",
          nonceHolder: { planId: plan.id, nonce, why: "unchecked", unanswered: true },
        },
      });
      await journal.put({
        schema: "efs-sdk-attempt/1",
        planId: plan.id,
        plan,
        stage: "NOT_SENT",
        history: [],
      });
    }
    expect(asked.filter((m) => m.startsWith("wallet_") || m === "eth_sendTransaction")).toEqual([]);
  });
});

describe("the earlier transaction's receipt decides the hold, and a save reports it (fixture)", () => {
  it.each(["another transaction's revert", "a receipt without a transaction hash"])(
    "keeps the nonce and makes no second wallet request on %s",
    async (answer) => {
      const wallet = holdingWallet(938);
      const journal = memoryJournal();
      const on = createEfs({
        rpcs: [fixture.rpcUrl],
        deployment,
        fetch: rewrittenReplies((method) => {
          if (method !== "eth_getTransactionReceipt") return undefined;
          return {
            result: {
              status: "0x0",
              blockNumber: "0x1",
              blockHash: `0x${"3a".repeat(32)}`,
              ...(answer.startsWith("another") ? { transactionHash: `0x${"5e".repeat(32)}` } : {}),
            },
          };
        }),
      });
      const w = await walletWriter(wallet, journal, on);
      const one = await w.runSequence(await tagParts(w, `unbound-one-${answer.length}`), fast);
      expect(one.state).toBe("IN_FLIGHT");
      expect(wallet.sends()).toBe(1);
      const two = await w.runSequence(await tagParts(w, `unbound-two-${answer.length}`), fast);
      expect(wallet.sends()).toBe(1);
      expect(two).toMatchObject({
        state: "NOT_STARTED",
        reason: {
          code: "NONCE_IN_FLIGHT",
          nonceHolder: { planId: one.current?.planId, why: "unchecked" },
        },
      });
      expect(one.current).not.toHaveProperty("receipt");
      expect((await journal.get(one.current?.planId as Hex))?.receipt).toBeUndefined();
    },
  );

  it("mined and REVERTED: the second goes at the same nonce at once, not after the first one's deadline; current.receipt says reverted, across a reload", async () => {
    const wallet = holdingWallet(936);
    const journal = memoryJournal();
    const w = await walletWriter(wallet, journal);
    // A short deadline, so the first reverts (E_EXPIRED) when it is mined after the clock moves past it.
    const [a] = await tagParts(w, "reverted-one");
    if (!a) throw new Error("no part");
    const one = await w.runSequence([{ ...a, deadlineSeconds: 20 }], fast);
    expect(one.state).toBe("IN_FLIGHT");
    expect(one.current).toMatchObject({ stage: "SUBMITTED", receipt: { status: "none" } });
    expect(one.current?.txHash).toMatch(/^0x[0-9a-f]{64}$/);
    const n1 = (await journal.get(one.current?.planId as Hex))?.plan.nonce;
    const two = await w.runSequence(await tagParts(w, "reverted-two"), fast);
    expect(two.reason).toMatchObject({
      code: "NONCE_IN_FLIGHT",
      nonceHolder: { planId: one.current?.planId, why: "pending" },
    });
    // Small: later saves plan on this chain, and planning refuses a chain clock 900 s ahead of the device's (CLOCK_SKEW_SECONDS).
    await rpc("evm_increaseTime", [30]);
    await wallet.land();
    const mined = (await rpc("eth_getTransactionReceipt", [one.current?.txHash])) as {
      status: Hex;
      blockNumber: Hex;
      blockHash: Hex;
    };
    expect(mined.status).toBe("0x0");
    // A reload: a new client and writer on the same journal. The first is still SUBMITTED (not proven out until
    // finality), its receipt reported as reverted, at its block.
    const w2 = await walletWriter(
      wallet,
      journal,
      createEfs({ rpcs: [fixture.rpcUrl], deployment }),
    );
    const after = await w2.reconcileSequence(one.sequenceId, fast);
    expect(after).toMatchObject({
      state: "IN_FLIGHT",
      current: {
        stage: "SUBMITTED",
        txHash: one.current?.txHash,
        receipt: {
          status: "reverted",
          at: { blockNumber: BigInt(mined.blockNumber), blockHash: mined.blockHash },
        },
      },
    });
    // The nonce is unspent, and the first can't land: the second goes now, at that same nonce.
    const again = await w2.resume(two.sequenceId, fast);
    expect(again.state).toBe("IN_FLIGHT");
    expect(wallet.sends()).toBe(2);
    const second = await journal.get(again.current?.planId as Hex);
    expect(second?.plan.nonce).toBe(n1);
    await wallet.land();
    expect((await w2.reconcileSequence(two.sequenceId, fast)).state).toBe("COMPLETE");
    // Its receipt, read by that reconcile before the ledger decided it, is kept as a report: success.
    expect((await journal.get(second?.planId as Hex))?.receipt).toMatchObject({
      status: "success",
      txHash: second?.txHash,
    });
  });

  it("a receipt read that fails: the second is held as unchecked; the field stays absent and nothing else changes; after a reload it is read", async () => {
    let failReceipts = true;
    const flaky = createEfs({
      rpcs: [fixture.rpcUrl],
      deployment,
      fetch: (async (url: string, init?: { body?: unknown }) => {
        if (failReceipts && String(init?.body ?? "").includes("eth_getTransactionReceipt"))
          return new Response("unavailable", { status: 503 });
        return fetch(url, init as never);
      }) as never,
    });
    const wallet = holdingWallet(938);
    const journal = memoryJournal();
    const w = await walletWriter(wallet, journal, flaky);
    const one = await w.runSequence(await tagParts(w, "unchecked-one"), fast);
    expect(one.state).toBe("IN_FLIGHT");
    expect(one.current?.txHash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(one.current).not.toHaveProperty("receipt");
    const settled = await w.reconcileSequence(one.sequenceId, fast);
    expect([settled.state, settled.current?.stage, settled.current?.planId]).toEqual([
      "IN_FLIGHT",
      "SUBMITTED",
      one.current?.planId,
    ]);
    expect(settled.current).not.toHaveProperty("receipt");
    expect((await journal.get(one.current?.planId as Hex))?.receipt).toBeUndefined();
    const two = await w.runSequence(await tagParts(w, "unchecked-two"), fast);
    expect(two).toMatchObject({
      state: "NOT_STARTED",
      reason: {
        code: "NONCE_IN_FLIGHT",
        retry: "transient",
        nonceHolder: { planId: one.current?.planId, why: "unchecked" },
      },
    });
    expect(two.reason?.detail).toMatch(/could not be checked/);
    // A failed read is never passed, even naming the holder.
    expect(
      (await w.resume(two.sequenceId, { ...fast, passHold: one.current?.planId as Hex })).reason,
    ).toMatchObject({ code: "NONCE_IN_FLIGHT", nonceHolder: { why: "unchecked" } });
    expect(wallet.sends()).toBe(1);
    // A reload on a working endpoint: the attempt has a hash and no receipt kept, so reconcile reads it (none yet).
    failReceipts = false;
    const w2 = await walletWriter(
      wallet,
      journal,
      createEfs({ rpcs: [fixture.rpcUrl], deployment }),
    );
    expect((await w2.reconcileSequence(one.sequenceId, fast)).current).toMatchObject({
      stage: "SUBMITTED",
      receipt: { status: "none" },
    });
    await wallet.land();
    expect((await w2.reconcileSequence(one.sequenceId, fast)).state).toBe("COMPLETE");
    const again = await w2.resume(two.sequenceId, fast);
    expect(again.state).toBe("IN_FLIGHT");
    expect(wallet.sends()).toBe(2);
    await wallet.land();
    expect((await w2.reconcileSequence(two.sequenceId, fast)).state).toBe("COMPLETE");
  });

  it("a plain save reads no receipt after one was found: the report adds no read to the send path", async () => {
    const rec = recordingFetch(fetch as never);
    const on = createEfs({ rpcs: [fixture.rpcUrl], deployment, fetch: rec.fetch });
    const w = await createWriter(on, {
      authorizer: { kind: "local", profile: "direct", account: account(939) },
      journal: memoryJournal(),
    });
    // Each receipt read with whether it found one (the wait polls until it does; a slow mine reads null first).
    const receiptReads = () =>
      rec.calls.flatMap((c) => {
        const reqs = (Array.isArray(c.request) ? c.request : [c.request]) as { method?: string }[];
        const res = (Array.isArray(c.response) ? c.response : [c.response]) as {
          result?: unknown;
        }[];
        return reqs.flatMap((r, k) =>
          r.method === "eth_getTransactionReceipt" ? [res[k]?.result != null] : [],
        );
      });
    const parts = await tagParts(w as never, "plain-one");
    const from = receiptReads().length;
    expect((await w.runSequence(parts, fast)).state).toBe("COMPLETE");
    const found = receiptReads().slice(from);
    // Reads until the first that finds it (the wait), and none after: the reconcile sees the receipt kept.
    expect(found.indexOf(true)).toBe(found.length - 1);
  });
});

describe("only usable wallet claims become save submission evidence (fixture)", () => {
  const mixed = `0x${"aB".repeat(32)}` as Hex;
  it.each([undefined, "0x1234", [mixed], ZERO_WORD])(
    "retains the write-ahead hold without waiting on unusable wallet reply %j",
    async (reply) => {
      const receipts: unknown[] = [];
      const on = createEfs({
        rpcs: [fixture.rpcUrl],
        deployment: {
          ...deployment,
          chain: { ...deployment.chain, baseFee: { fixed: "715000000000000" } },
        },
        fetch: rewrittenReplies((method, params) => {
          if (method === "eth_getTransactionReceipt") receipts.push(params[0]);
          return undefined;
        }),
      });
      const address = account(939).address;
      let sends = 0;
      const provider = {
        async request({ method }: { method: string }) {
          if (method === "eth_sendTransaction") {
            sends++;
            return reply;
          }
          if (method === "eth_accounts") return [address];
          if (method === "eth_chainId") return "0x7a69";
          throw new Error(`unexpected wallet request: ${method}`);
        },
      };
      const journal = memoryJournal();
      const w = await createWriter(on, {
        authorizer: { kind: "eip1193", profile: "direct", provider, account: address },
        journal,
      });

      const save = await w.runSequence(await tagParts(w, "invalid-wallet-claim"), fast);
      expect(save).toMatchObject({
        state: "IN_FLIGHT",
        current: { stage: "SUBMISSION_POSSIBLE" },
        reason: { retry: "after-reconcile" },
        notices: [{ code: "FIXED_FEE_CHANGED" }],
      });
      expect(save.current).not.toHaveProperty("txHash");
      const prior = await journal.get(save.current?.planId as Hex);
      if (!prior) throw new Error("no write-ahead attempt");
      expect(prior).toMatchObject({
        stage: "SUBMISSION_POSSIBLE",
        notices: [{ code: "FIXED_FEE_CHANGED" }],
      });
      expect(prior).not.toHaveProperty("txHash");
      expect(prior.history.some((h) => h.stage === "SUBMITTED")).toBe(false);
      expect(await w.send(prior.plan)).toMatchObject({
        status: "AMBIGUOUS",
        reason: { code: "ALREADY_ATTEMPTED", retry: "after-reconcile" },
        notices: [{ code: "FIXED_FEE_CHANGED" }],
      });
      expect(await w.resume(save.sequenceId, fast)).toMatchObject({ state: "IN_FLIGHT" });
      const next = await w.runSequence(await tagParts(w, "invalid-wallet-claim-next"), fast);
      expect(receipts).toEqual([]);
      expect(sends).toBe(1);
      expect(next).toMatchObject({
        state: "NOT_STARTED",
        reason: {
          code: "NONCE_IN_FLIGHT",
          retry: "after-review",
          nonceHolder: {
            planId: prior.planId,
            sequenceId: save.sequenceId,
            why: "unchecked",
            unanswered: true,
          },
        },
      });
      expect(next.reason?.detail).toMatch(/no transaction hash.*recorded/i);
      expect(next.reason?.detail).toMatch(/check.*wallet activity.*reconcile/i);
      expect(next.reason?.detail).toMatch(/reject any still-open request/i);
      expect(next.reason?.detail).toMatch(/compete.*already.*broadcast/i);
      expect(next.reason?.detail).not.toMatch(/never answered/i);
    },
  );

  it("normalizes a valid mixed-case hash and doesn't prompt again for the same plan", async () => {
    const wallet = holdingWallet(939);
    const journal = memoryJournal();
    const mixedWallet = {
      ...wallet,
      provider: {
        async request(args: Parameters<typeof wallet.provider.request>[0]) {
          const result = await wallet.provider.request(args);
          return args.method === "eth_sendTransaction" ? mixed : result;
        },
      },
    };
    const w = await walletWriter(mixedWallet, journal);
    const saved = await w.runSequence(await tagParts(w, "mixed-wallet-claim"), fast);
    expect(saved.current).toMatchObject({ stage: "SUBMITTED", txHash: `0x${"ab".repeat(32)}` });
    const prior = await journal.get(saved.current?.planId as Hex);
    if (!prior) throw new Error("no write-ahead attempt");
    expect(await w.send(prior.plan)).toMatchObject({
      status: "SUBMITTED",
      txHash: saved.current?.txHash,
    });
    expect(wallet.sends()).toBe(1);
  });

  it.each([ZERO_WORD, "0x1234", ""] as const)(
    "ignores a legacy stored hash %j without bypassing the hold",
    async (legacyHash) => {
      const wallet = holdingWallet(939);
      const journal = memoryJournal();
      const receipts: unknown[] = [];
      const on = createEfs({
        rpcs: [fixture.rpcUrl],
        deployment,
        fetch: rewrittenReplies((method, params) => {
          if (method === "eth_getTransactionReceipt") receipts.push(params[0]);
          return undefined;
        }),
      });
      const w = await walletWriter(wallet, journal, on);
      const save = await w.runSequence(await tagParts(w, `legacy-${legacyHash.length}`), fast);
      const prior = await journal.get(save.current?.planId as Hex);
      if (!prior) throw new Error("no write-ahead attempt");
      await journal.put({ ...prior, txHash: legacyHash as Hex });
      receipts.length = 0;
      expect.soft(await w.send(prior.plan)).toMatchObject({
        status: "AMBIGUOUS",
        reason: { code: "ALREADY_ATTEMPTED", retry: "after-reconcile" },
      });
      const recovered = await w.reconcileSequence(save.sequenceId, fast);
      expect.soft(recovered.current).not.toHaveProperty("txHash");
      expect.soft(recovered.current).not.toHaveProperty("receipt");
      // Naming the legacy holder cannot convert its known ambiguous reply into an explicit no-answer bypass.
      const next = await w.runSequence(await tagParts(w, `legacy-next-${legacyHash.length}`), {
        ...fast,
        passHold: prior.planId,
      });
      expect(wallet.sends()).toBe(1);
      expect(next).toMatchObject({
        state: "NOT_STARTED",
        reason: { code: "NONCE_IN_FLIGHT", nonceHolder: { why: "unchecked" } },
      });
      expect(next.reason?.nonceHolder).not.toHaveProperty("unanswered");
      expect(receipts).toEqual([]);
    },
  );
});

describe("a holder that can't take the nonce, and one the person may pass (fixture)", () => {
  it("a wallet asked and never answered (no hash): held by default; passed only by naming that attempt, which the new attempt records", async () => {
    const wallet = holdingWallet(937, { disconnectFirst: true });
    const journal = memoryJournal();
    const w = await walletWriter(wallet, journal);
    const one = await w.runSequence(await tagParts(w, "pass-one"), fast);
    expect(one.state).toBe("IN_FLIGHT"); // AMBIGUOUS: the request may be open in the wallet
    const holder = one.current?.planId as Hex;
    expect(await journal.get(holder)).toMatchObject({ stage: "SUBMISSION_POSSIBLE" });
    expect((await journal.get(holder))?.txHash).toBeUndefined();
    const two = await w.runSequence(await tagParts(w, "pass-two"), fast);
    expect(two).toMatchObject({
      state: "NOT_STARTED",
      reason: {
        code: "NONCE_IN_FLIGHT",
        retry: "after-review",
        nonceHolder: { planId: holder, why: "unchecked", unanswered: true },
      },
    });
    expect(two.reason?.detail).toMatch(/reject/i);
    expect(wallet.sends()).toBe(1);
    // Naming another attempt passes nothing.
    const wrong = await w.resume(two.sequenceId, { ...fast, passHold: `0x${"9".repeat(64)}` });
    expect(wrong).toMatchObject({ state: "NOT_STARTED", reason: { code: "NONCE_IN_FLIGHT" } });
    expect(wallet.sends()).toBe(1);
    // Naming that attempt: it goes, and its attempt says which hold it passed.
    const passed = await w.resume(two.sequenceId, { ...fast, passHold: holder });
    expect(passed.state).toBe("IN_FLIGHT");
    expect(wallet.sends()).toBe(2);
    expect((await journal.get(passed.current?.planId as Hex))?.passedHold).toMatchObject({
      planId: holder,
    });
    await wallet.land();
    expect((await w.reconcileSequence(two.sequenceId, fast)).state).toBe("COMPLETE");
  });

  it("a holder past its deadline on the chain's clock, never mined and never reconciled, holds nothing: the second goes", async () => {
    const wallet = holdingWallet(931);
    const journal = memoryJournal();
    const w = await walletWriter(wallet, journal);
    const [a] = await tagParts(w, "late-one");
    if (!a) throw new Error("no part");
    const one = await w.runSequence([{ ...a, deadlineSeconds: 20 }], fast);
    expect(one.state).toBe("IN_FLIGHT");
    // The chain moves past its deadline (the device's clock doesn't: the chain is ahead of it); nothing reconciles it.
    // Small: later saves plan on this chain, and planning refuses a chain clock 900 s ahead of the device's (CLOCK_SKEW_SECONDS).
    await rpc("evm_increaseTime", [30]);
    await rpc("evm_mine", []);
    expect((await journal.get(one.current?.planId as Hex))?.stage).toBe("SUBMITTED");
    const two = await w.runSequence(await tagParts(w, "late-two"), fast);
    expect(two.state).toBe("IN_FLIGHT");
    expect(wallet.sends()).toBe(2);
    const second = await journal.get(two.current?.planId as Hex);
    expect(second?.plan.nonce).toBe((await journal.get(one.current?.planId as Hex))?.plan.nonce);
    await wallet.land(); // the first reverts (past its deadline), the second is admitted at that nonce
    expect((await w.reconcileSequence(two.sequenceId, fast)).state).toBe("COMPLETE");
  });

  it("a batch reads its candidates' receipts once, in one request, whatever the number of parts", async () => {
    const rec = recordingFetch(fetch as never);
    const on = createEfs({ rpcs: [fixture.rpcUrl], deployment, fetch: rec.fetch });
    const provider = {
      async request({ method, params }: { method: string; params?: unknown[] }) {
        if (method.startsWith("wallet_") || method === "eth_sendTransaction")
          throw new Error(`the wallet was asked: ${method}`);
        return rpc(method, params ?? []);
      },
    };
    const journal = memoryJournal();
    const w = await createWriter(on, {
      authorizer: { kind: "eip1193", profile: "direct", provider, account: account(935).address },
      journal,
    });
    const input = (p: Awaited<ReturnType<typeof tagParts>>[number] | undefined) => {
      if (!p) throw new Error("no part");
      return { actions: p.actions, bodies: p.bodies, effects: p.effects };
    };
    const [a] = await tagParts(w, "count-a");
    const [b] = await tagParts(w, "count-b");
    const [c] = await tagParts(w, "count-c");
    const batch = await w.planSequence([input(a), input(b)]);
    if (batch.status !== "PLANNED") throw new Error(batch.status);
    // A mined transaction on the chain, for the first part's candidate: its receipt ends that hold, so the second
    // part's candidate (a hash with no receipt) is read too.
    let mined: Hex | undefined;
    for (let n = Number(await rpc("eth_blockNumber")); n > 0 && !mined; n--) {
      const block = (await rpc("eth_getBlockByNumber", [`0x${n.toString(16)}`, false])) as {
        transactions: Hex[];
      };
      mined = block.transactions[0];
    }
    // Each holder planned at its part's nonce, so its calldata and id name it (issue 77: a record whose calldata
    // doesn't prove its nonce is damaged, and holds every nonce unread).
    const holders: Plan[] = [];
    for (const p of batch.plans) {
      const other = await w.planActions({ ...input(c), nonce: p.nonce });
      if (other.status !== "PLANNED") throw new Error(other.status);
      holders.push(other.plan);
    }
    const hashes = [mined as Hex, `0x${"5e".repeat(32)}` as Hex];
    for (const [k, plan] of holders.entries())
      await journal.put({
        schema: "efs-sdk-attempt/1",
        planId: plan.id,
        plan,
        stage: "SUBMITTED",
        txHash: hashes[k] as Hex,
        history: [],
      });
    const receiptRequests = () =>
      rec.calls.filter((c) =>
        (Array.isArray(c.request) ? c.request : [c.request]).some(
          (r: { method?: string }) => r.method === "eth_getTransactionReceipt",
        ),
      ).length;
    const before = receiptRequests();
    const sent = await sendPlansAsBatch(on, journal, provider, batch.plans);
    expect(sent).toMatchObject({
      status: "NOT_SENT",
      reason: { code: "NONCE_IN_FLIGHT", nonceHolder: { planId: holders[1]?.id, why: "pending" } },
    });
    expect(receiptRequests() - before).toBe(1);
  });
});
