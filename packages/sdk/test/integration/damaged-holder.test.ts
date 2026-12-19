// SPDX-License-Identifier: MIT
// NONCE_IN_FLIGHT with a damaged holder, and what Continue does after the holder is discarded (pins the last section
// of the overwrite-races client answers). Two shapes:
//   A. the holder is a part of the save that asks: a batch of two parts refused for funds (the wallet's one answer is
//      all-or-nothing, so both parts are recorded as funds refusals), then one part's record damaged past recovery. The
//      other part's funds resend is held by it (nonceHolder.sequenceId: this save). After the discard the save is
//      abandon-only and sends nothing.
//   B. another save holds: save X's part went out (the wallet signed it and returned its hash) and its record is
//      damaged; save Y's part is held by it. After the discard, resume(Y) sends Y's part, its first broadcast.
// B's variants are measured on the chain, not reasoned: the wallet holds X's signed transaction back and it is sent
// with eth_sendRawTransaction at a chosen moment (anvil's automine off where the order needs it). Each variant asserts
// what this chain did, with the numbers in a comment; EFS_HOLDER_LOG=<file> writes the measured rows.
// Damage is written to the journal directly, the only way a record is ever damaged (another version, or corruption).
// Accounts 1500–1507 of anvil's public development mnemonic (used by no other test file). Every transaction here is
// signed locally with that mnemonic's keys, except shape A's, which the node refuses for funds from an impersonated
// account.
import { appendFileSync, readFileSync } from "node:fs";
import { decodeFunctionData, keccak256, type Hex as ViemHex } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, it } from "vitest";
import {
  createWriter,
  decodeRevert,
  type Journal,
  lockKey,
  memoryJournal,
  type SequenceProgress,
} from "../../src/actions/index.ts";
import type { AttemptRecord, SequenceRecord } from "../../src/actions/journal.ts";
import { lookupOf } from "../../src/actions/lookup.ts";
import type { Plan } from "../../src/actions/types.ts";
import { createEfs, type Efs } from "../../src/client.ts";
import { encode } from "../../src/content/codec.ts";
import { type Hex, ZERO_WORD } from "../../src/core/hex.ts";
import { ledgerAbi } from "../../src/generated/abis.ts";
import { ACTION } from "../../src/generated/constants.ts";
import { ownChain } from "./own-chain.ts";

// A chain of this file's own: B's variants turn automine off, which no other file may see.
const fixture = ownChain("damaged-holder");
let efs: Efs;
beforeAll(() => {
  efs = createEfs({
    rpcs: [fixture.rpcUrl],
    deployment: JSON.parse(readFileSync(fixture.deployment, "utf8")),
  });
});
const MNEMONIC = "test test test test test test test test test test test junk";
const keyOf = (i: number) => mnemonicToAccount(MNEMONIC, { addressIndex: i });
const OPTS = { pollMs: 50 };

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
const num = (h: unknown) => BigInt(h as string);
const pendingCount = async (me: Hex) =>
  Number(num(await rpc("eth_getTransactionCount", [me, "pending"])));

/**
 * A wallet for account `i` that signs locally and counts what it is asked. `holdNext`: the next transaction is
 * signed and its hash returned, but it is not broadcast (kept in `held`). `ownNonce`: the account nonce is the
 * wallet's own count (one past the last it signed, held ones included), as a wallet that tracks what it signed;
 * otherwise the node's pending count. `beforeSign` runs once, just before the next transaction is signed (after the
 * SDK's estimate); `afterBroadcast` runs once, right after the next broadcast is accepted.
 * `heldFeeTimes`: the held transaction's fees, times this. `impersonate`: transactions go to the node as eth_sendTransaction (the node's own refusals come back), for shape A.
 */
function wallet(
  i: number,
  o: { atomic?: boolean; ownNonce?: boolean; impersonate?: boolean; heldFeeTimes?: bigint } = {},
) {
  const key = keyOf(i);
  const me = key.address.toLowerCase() as Hex;
  let next = -1;
  const w = {
    me,
    requests: [] as string[],
    prompts: 0,
    broadcasts: [] as Hex[],
    signed: [] as { hash: Hex; nonce: number; raw: Hex }[],
    held: [] as { hash: Hex; nonce: number; raw: Hex }[],
    holdNext: false,
    beforeSign: undefined as undefined | (() => Promise<void>),
    afterBroadcast: undefined as undefined | ((hash: Hex) => Promise<void>),
    provider: {
      async request({ method, params }: { method: string; params?: unknown[] }): Promise<unknown> {
        w.requests.push(method);
        if (method === "eth_accounts" || method === "eth_requestAccounts") return [me];
        if (method === "wallet_getCapabilities") {
          if (!o.atomic) throw Object.assign(new Error("method not found"), { code: -32601 });
          const id = (params as [string, string[]])[1][0] as string;
          return { [id]: { atomic: { status: "supported" } } };
        }
        if (method === "wallet_sendCalls") {
          w.prompts++;
          const req = (params as [{ from: string; calls: { to: string; data: string }[] }])[0];
          for (const c of req.calls)
            await rpc("eth_sendTransaction", [{ from: req.from, to: c.to, data: c.data }]);
          return { id: `batch-${w.prompts}` };
        }
        if (method === "eth_sendTransaction") {
          w.prompts++;
          const tx = (params as [{ to: Hex; data: Hex; gas?: Hex }])[0];
          if (o.impersonate) return rpc(method, params ?? []);
          const gas = tx.gas
            ? num(tx.gas)
            : num(await rpc("eth_estimateGas", [{ from: me, to: tx.to, data: tx.data }]));
          const block = (await rpc("eth_getBlockByNumber", ["latest", false])) as {
            baseFeePerGas: Hex;
          };
          // A held transaction may be signed at a higher fee (heldFeeTimes), as one signed when fees were higher.
          const times = w.holdNext ? (o.heldFeeTimes ?? 1n) : 1n;
          const tip = 1_000_000_000n * times;
          const before = w.beforeSign;
          w.beforeSign = undefined;
          if (before) await before();
          const nonce = Math.max(await pendingCount(me), o.ownNonce ? next : -1);
          const raw = (await key.signTransaction({
            type: "eip1559",
            chainId: Number(efs.deployment.chainId),
            nonce,
            to: tx.to,
            data: tx.data,
            gas,
            maxFeePerGas: 2n * num(block.baseFeePerGas) * times + tip,
            maxPriorityFeePerGas: tip,
          })) as Hex;
          const hash = keccak256(raw) as Hex;
          next = nonce + 1;
          w.signed.push({ hash, nonce, raw });
          if (w.holdNext) {
            w.holdNext = false;
            w.held.push({ hash, nonce, raw });
            return hash;
          }
          await rpc("eth_sendRawTransaction", [raw]);
          w.broadcasts.push(hash);
          const after = w.afterBroadcast;
          w.afterBroadcast = undefined;
          if (after) await after(hash);
          return hash;
        }
        return rpc(method, params ?? []);
      },
    },
  };
  return w;
}
const writerFor = (w: ReturnType<typeof wallet>, journal: Journal) =>
  createWriter(efs, {
    authorizer: { kind: "eip1193", profile: "direct", provider: w.provider, account: w.me },
    journal,
  });

let seed = 0;
/** One chunk record: a publication any account may make. */
function chunkPart() {
  const b = encode.chunk(new Uint8Array(48).fill(++seed).map((x, i) => x ^ (i === 0 ? 0x5d : 0)));
  return {
    actions: [
      {
        kind: ACTION.PUBLISH,
        typeId: (efs.deployment.typeIds as Record<string, Hex>)["files-bytes/1"] as Hex,
        bodyHashOrRecordId: keccak256(b),
        purpose: ZERO_WORD,
        subject: ZERO_WORD,
        role: ZERO_WORD,
        target: ZERO_WORD,
        expectedRevision: 0n,
        saltOrStrength: ZERO_WORD,
      },
    ],
    bodies: [`0x${Buffer.from(b).toString("hex")}` as Hex],
    effects: [{ code: "test.damaged-holder", args: { seed: String(seed) } }],
  };
}

/** The record damaged past recovery, in place: no principal, no nonce, no calldata (stage and history kept). */
async function damage(journal: Journal, planId: Hex, lock: string): Promise<void> {
  const r = (await journal.get(planId)) as AttemptRecord;
  const plan = { ...r.plan } as Record<string, unknown>;
  delete plan["principal"];
  delete plan["nonce"];
  plan["calldata"] = "0x";
  const damaged = { ...r, plan: plan as unknown as Plan };
  await journal.put(damaged);
  expect(lookupOf(damaged, lock, planId).status).toBe("unrecoverable");
}
const partIds = async (journal: Journal, id: Hex) =>
  ((await journal.getSequence(id)) as SequenceRecord).parts.map((p) => p.planId as Hex);

/** What the chain did with one transaction (absent fields: not known to the node, or not mined). */
interface Seen {
  mined: boolean;
  /** False: the node does not know the transaction (never accepted, or dropped). */
  known?: false;
  /** False: there was no transaction to look at (nothing was broadcast). */
  sent?: false;
  status?: number;
  block?: number;
  gasUsed?: bigint;
  effectiveGasPrice?: bigint;
  /** gasUsed × effectiveGasPrice: what the account paid. */
  fee?: bigint;
  accountNonce?: number;
  /** The ledger nonce its calldata names. */
  ledgerNonce?: bigint;
  /** The decoded revert error, for a status-0 receipt. */
  revert?: string;
}
async function onChain(hash: Hex | undefined): Promise<Seen> {
  if (!hash) return { mined: false, known: false, sent: false };
  const tx = (await rpc("eth_getTransactionByHash", [hash])) as {
    nonce: Hex;
    input: Hex;
  } | null;
  const receipt = (await rpc("eth_getTransactionReceipt", [hash])) as {
    status: Hex;
    gasUsed: Hex;
    effectiveGasPrice: Hex;
    blockNumber: Hex;
  } | null;
  if (!tx) return { mined: false, known: false };
  const call = decodeFunctionData({ abi: ledgerAbi, data: tx.input as ViemHex });
  const ledgerNonce = ((call.args ?? [])[2] as { nonce: bigint }).nonce;
  let revert: string | undefined;
  if (receipt?.status === "0x0") {
    const trace = (await rpc("debug_traceTransaction", [hash, { tracer: "callTracer" }])) as {
      output?: Hex;
    };
    const d = decodeRevert(trace.output);
    revert = d?.error ?? d?.selector ?? "(none)";
  }
  const mined = receipt
    ? {
        status: Number(num(receipt.status)),
        block: Number(num(receipt.blockNumber)),
        gasUsed: num(receipt.gasUsed),
        effectiveGasPrice: num(receipt.effectiveGasPrice),
        fee: num(receipt.gasUsed) * num(receipt.effectiveGasPrice),
      }
    : {};
  return {
    mined: receipt !== null,
    ...mined,
    accountNonce: Number(num(tx.nonce)),
    ledgerNonce,
    ...(revert ? { revert } : {}),
  };
}
const answer = (p: SequenceProgress) =>
  `${p.state} ${p.reason?.code ?? "-"}${p.reason ? ` ${p.reason.retry}` : ""}`;

beforeAll(async () => {
  for (let i = 1500; i <= 1507; i++)
    await rpc("anvil_setBalance", [keyOf(i).address, "0x56bc75e2d63100000"]);
});

describe("shape A: the holder is a part of the save that asks", () => {
  it("a batch refused for funds, one part's record damaged: the funds resend is held by this save's own part (NONCE_IN_FLIGHT damaged, sequenceId this save); after the discard, DISCARDED and nothing sent", async () => {
    const w = wallet(1500, { atomic: true, impersonate: true });
    const me = w.me;
    await rpc("anvil_impersonateAccount", [me]);
    await rpc("anvil_setBalance", [me, "0x1"]); // 1 wei: the node refuses the batch's transactions for funds
    const journal = memoryJournal();
    const writer = await writerFor(w, journal);
    const lock = lockKey({ ...efs.deployment, account: me });

    const save = await writer.runSequence([chunkPart(), chunkPart()], { ...OPTS, settleMs: 300 });
    expect(w.prompts).toBe(1); // one wallet_sendCalls for both parts
    expect(save).toMatchObject({ state: "IN_FLIGHT", reason: { code: "INSUFFICIENT_FUNDS" } });
    const [p0, p1] = await partIds(journal, save.sequenceId);
    // The wallet's one answer is all-or-nothing: both parts are funds refusals, so each may go again as its plan.
    for (const id of [p0, p1])
      expect((await journal.get(id as Hex))?.history.at(-1)?.refusal).toBe("INSUFFICIENT_FUNDS");
    // The second part's record is damaged past recovery; the account is funded again.
    await damage(journal, p1 as Hex, lock);
    await rpc("anvil_setBalance", [me, "0x56bc75e2d63100000"]);
    const nonceBefore = await pendingCount(me);

    w.requests.length = 0;
    const first = await writer.resume(save.sequenceId, { ...OPTS, settleMs: 300 });
    expect(first.reason).toMatchObject({
      code: "NONCE_IN_FLIGHT",
      nonceHolder: { planId: p1, damaged: true, sequenceId: save.sequenceId },
    });
    expect(first.reason?.nonceHolder?.sequenceId).toBe(first.sequenceId);
    expect(w.prompts).toBe(1); // the funds resend asked no wallet
    expect((await journal.get(p0 as Hex))?.stage).toBe("SUBMISSION_POSSIBLE");

    expect(await writer.discardDamagedAttempt(p1 as Hex)).toMatchObject({
      status: "DISCARDED",
      sequenceId: save.sequenceId,
    });
    w.requests.length = 0;
    const second = await writer.resume(save.sequenceId, { ...OPTS, settleMs: 300 });
    expect(second.reason).toMatchObject({ code: "DISCARDED", retry: "never" });
    expect(w.requests).toEqual([]); // no wallet request of any kind
    expect(w.prompts).toBe(1);
    expect(await pendingCount(me)).toBe(nonceBefore); // no broadcast
    const after = (await journal.getSequence(save.sequenceId)) as SequenceRecord;
    expect(after.parts[1]).toMatchObject({ planId: p1, discarded: true }); // the discarded part included
    expect(after.parts.every((p) => !p.committed)).toBe(true);
  });
});

/**
 * Save X's part goes out (the wallet signs it and returns its hash, but holds the transaction back), its record is
 * damaged past recovery; save Y's part is then held by it, and X's attempt is discarded.
 */
async function heldHolder(i: number, o: { ownNonce?: boolean; heldFeeTimes?: bigint } = {}) {
  const w = wallet(i, o);
  const journal = memoryJournal();
  const writer = await writerFor(w, journal);
  const lock = lockKey({ ...efs.deployment, account: w.me });
  w.holdNext = true;
  const x = await writer.runSequence([chunkPart()], { ...OPTS, settleMs: 300 });
  expect(x.state).toBe("IN_FLIGHT");
  const [xPlan] = await partIds(journal, x.sequenceId);
  const xTx = w.held[0] as { hash: Hex; nonce: number; raw: Hex };
  expect((await journal.get(xPlan as Hex))?.txHash).toBe(xTx.hash);
  await damage(journal, xPlan as Hex, lock);

  const promptsBefore = w.prompts;
  const y = await writer.runSequence([chunkPart()], { ...OPTS, settleMs: 300 });
  expect(y.reason).toMatchObject({
    code: "NONCE_IN_FLIGHT",
    nonceHolder: { planId: xPlan, damaged: true, sequenceId: x.sequenceId },
  });
  expect(w.prompts).toBe(promptsBefore); // Y asked no wallet
  const [yHeldPlan] = await partIds(journal, y.sequenceId);
  expect(await writer.discardDamagedAttempt(xPlan as Hex)).toMatchObject({
    status: "DISCARDED",
    sequenceId: x.sequenceId,
  });
  return { w, journal, writer, x, y, xTx, yHeldPlan };
}

/** resume(Y) once, counting the wallet's prompts and broadcasts in that call. */
async function resumeY(h: Awaited<ReturnType<typeof heldHolder>>, settleMs = 3000) {
  const prompts = h.w.prompts;
  const broadcasts = h.w.broadcasts.length;
  // The person presses Continue from a review that showed the discard (issue 90's advisory).
  const reviewedAdvisory = await h.writer.discardAdvisory();
  const out = await h.writer.resume(h.y.sequenceId, { ...OPTS, settleMs, reviewedAdvisory });
  return { out, prompts: h.w.prompts - prompts, broadcasts: h.w.broadcasts.slice(broadcasts) };
}
const receiptOf = async (hash: Hex) => {
  for (let k = 0; k < 200; k++) {
    if (await rpc("eth_getTransactionReceipt", [hash])) return;
    await new Promise((ok) => setTimeout(ok, 25));
  }
  throw new Error(`not mined: ${hash}`);
};
/** Automine off for `fn`, and back on whatever happens. */
async function manual<T>(fn: () => Promise<T>): Promise<T> {
  await rpc("evm_setAutomine", [false]);
  try {
    return await fn();
  } finally {
    await rpc("evm_setAutomine", [true]);
  }
}
/** A measured row, to $EFS_HOLDER_LOG when set (the numbers in the comments come from it). */
const logRow = (row: Record<string, unknown>) => {
  const out = process.env["EFS_HOLDER_LOG"];
  if (out)
    appendFileSync(
      out,
      `${JSON.stringify(row, (_k, v) => (typeof v === "bigint" ? String(v) : v))}\n`,
    );
};
const sendRaw = async (raw: Hex): Promise<string> => {
  try {
    await rpc("eth_sendRawTransaction", [raw]);
    return "accepted";
  } catch (e) {
    return `refused: ${(e as Error).message}`;
  }
};

/** Then: 80 blocks (anvil finalizes 64 behind the head) and resume(Y) once more, with what it sent. */
async function finalized(h: Awaited<ReturnType<typeof heldHolder>>) {
  await rpc("anvil_mine", ["0x50"]);
  const r = await resumeY(h);
  return { answer: answer(r.out), prompts: r.prompts, sent: await onChain(r.broadcasts[0]) };
}

describe("shape B: another save holds", () => {
  it("after discarding X's attempt, resume(Y) sends Y's part (its first broadcast) and reaches COMPLETE; X never broadcast", async () => {
    const h = await heldHolder(1501);
    // Y's part had never gone out: its first attempt was refused before any wallet request.
    expect(h.w.broadcasts).toEqual([]);
    const r = await resumeY(h);
    expect([r.prompts, r.broadcasts.length, answer(r.out)]).toEqual([1, 1, "COMPLETE -"]);
    expect(await onChain(r.broadcasts[0] as Hex)).toMatchObject({ mined: true, status: 1 });
    expect(await onChain(h.xTx.hash)).toEqual({ mined: false, known: false });
    logRow({ variant: "B", y: await onChain(r.broadcasts[0] as Hex), answer: answer(r.out) });
  });

  it("B1: the discarded holder is mined BEFORE Y's send: both confirm, Y on the next ledger nonce", async () => {
    const h = await heldHolder(1502);
    expect(await sendRaw(h.xTx.raw)).toBe("accepted");
    await receiptOf(h.xTx.hash);
    const r = await resumeY(h);
    const x = await onChain(h.xTx.hash);
    const y = await onChain(r.broadcasts[0] as Hex);
    logRow({ variant: "B1", x, y, prompts: r.prompts, answer: answer(r.out) });
    // Measured: X status 1 (account nonce 0, ledger nonce 0); Y status 1 (account nonce 1, ledger nonce 1); resume
    // COMPLETE with 1 prompt and 1 broadcast. No fee lost.
    expect(x).toMatchObject({ mined: true, status: 1, accountNonce: 0, ledgerNonce: 0n });
    expect(y).toMatchObject({ mined: true, status: 1, accountNonce: 1, ledgerNonce: 1n });
    expect([r.prompts, r.broadcasts.length, answer(r.out)]).toEqual([1, 1, "COMPLETE -"]);
  });

  it("B1p: the holder is in the pool, not mined, at Y's send: anvil's estimate already sees it, so Y is not sent (STALE E_NONCE); once X is mined, resume(Y) sends Y on the next nonce", async () => {
    const h = await heldHolder(1506);
    const r = await manual(async () => {
      expect(await sendRaw(h.xTx.raw)).toBe("accepted");
      return resumeY(h);
    });
    await receiptOf(h.xTx.hash);
    const after = await resumeY(h);
    const x = await onChain(h.xTx.hash);
    const y = await onChain(after.broadcasts[0] as Hex);
    logRow({
      variant: "B1p",
      first: { answer: answer(r.out), revert: r.out.reason?.revert, prompts: r.prompts },
      x,
      y,
      after: { answer: answer(after.out), prompts: after.prompts },
    });
    expect([r.prompts, r.broadcasts.length, answer(r.out)]).toEqual([
      0,
      0,
      "NOT_STARTED STALE after-replan",
    ]);
    expect(r.out.reason?.revert?.error).toBe("E_NONCE");
    expect(x).toMatchObject({ mined: true, status: 1, accountNonce: 0, ledgerNonce: 0n });
    expect(y).toMatchObject({ mined: true, status: 1, accountNonce: 1, ledgerNonce: 1n });
    expect([after.prompts, answer(after.out)]).toEqual([1, "COMPLETE -"]);
  });

  it("B2: the holder is sent AFTER Y's send is broadcast, before Y is mined (the wallet takes the node's account nonce)", async () => {
    const h = await heldHolder(1503);
    let xSend = "";
    const r = await manual(async () => {
      h.w.afterBroadcast = async () => {
        xSend = await sendRaw(h.xTx.raw);
        await rpc("evm_mine");
      };
      return resumeY(h);
    });
    const x = await onChain(h.xTx.hash);
    const y = await onChain(r.broadcasts[0] as Hex);
    const later = await resumeY(h, 300);
    const final = await finalized(h);
    logRow({
      variant: "B2",
      xSend,
      x,
      y,
      prompts: r.prompts,
      answer: answer(r.out),
      later: answer(later.out),
      laterPrompts: later.prompts,
      final,
    });
    // Measured: the wallet gave Y the node's pending account nonce 0, the one X was signed with. X, at the same fees,
    // is refused by the node ("replacement transaction underpriced"): dropped unmined, never known, no fee. Y status 1
    // (account nonce 0, ledger nonce 0; 583405 gas). resume COMPLETE; again and after finality COMPLETE, no prompt.
    expect(xSend).toMatch(/^refused: replacement transaction underpriced/);
    expect(x).toEqual({ mined: false, known: false });
    expect(y).toMatchObject({ mined: true, status: 1, accountNonce: 0, ledgerNonce: 0n });
    expect([r.prompts, answer(r.out), answer(later.out), later.prompts]).toEqual([
      1,
      "COMPLETE -",
      "COMPLETE -",
      0,
    ]);
    expect([final.answer, final.prompts]).toEqual(["COMPLETE -", 0]);
  });

  it("B2r: as B2, with the holder signed at a higher fee (twice the base and tip): it replaces Y in the pool", async () => {
    const h = await heldHolder(1507, { heldFeeTimes: 2n });
    let xSend = "";
    const r = await manual(async () => {
      h.w.afterBroadcast = async () => {
        xSend = await sendRaw(h.xTx.raw);
        await rpc("evm_mine");
      };
      return resumeY(h);
    });
    const x = await onChain(h.xTx.hash);
    const y = await onChain(r.broadcasts[0] as Hex);
    const later = await resumeY(h, 300);
    const final = await finalized(h);
    logRow({
      variant: "B2r",
      xSend,
      x,
      y,
      prompts: r.prompts,
      answer: answer(r.out),
      later: answer(later.out),
      laterPrompts: later.prompts,
      final,
    });
    // Measured: X, at twice the fees, replaces Y in the pool (same account nonce 0). X status 1 (account nonce 0,
    // ledger nonce 0; 617605 gas at 2.0 gwei). Y dropped unmined, never known again, no fee. resume IN_FLIGHT
    // NOT_YET_DECIDABLE, then IN_FLIGHT; after finality resume sends Y again as a new plan (1 prompt): status 1 at
    // account nonce 1, ledger nonce 1, COMPLETE.
    expect(xSend).toBe("accepted");
    expect(x).toMatchObject({ mined: true, status: 1, accountNonce: 0, ledgerNonce: 0n });
    expect(y).toEqual({ mined: false, known: false });
    expect([r.prompts, answer(r.out), answer(later.out), later.prompts]).toEqual([
      1,
      "IN_FLIGHT NOT_YET_DECIDABLE after-reconcile",
      "IN_FLIGHT -",
      0,
    ]);
    expect(final).toMatchObject({
      answer: "COMPLETE -",
      prompts: 1,
      sent: { mined: true, status: 1, accountNonce: 1, ledgerNonce: 1n },
    });
  });

  it("B2w: as B2, with a wallet that counts the account nonces it signed (Y one past X's, so Y waits for X)", async () => {
    const h = await heldHolder(1505, { ownNonce: true });
    let xSend = "";
    h.w.afterBroadcast = async () => {
      xSend = await sendRaw(h.xTx.raw);
    };
    const r = await resumeY(h);
    const x = await onChain(h.xTx.hash);
    const y = await onChain(r.broadcasts[0] as Hex);
    const later = await resumeY(h, 300);
    const final = await finalized(h);
    logRow({
      variant: "B2w",
      xSend,
      x,
      y,
      prompts: r.prompts,
      answer: answer(r.out),
      later: answer(later.out),
      laterPrompts: later.prompts,
      final,
    });
    // Measured: Y signed at account nonce 1 waits in the pool for nonce 0; X is accepted and both are mined in one
    // block, X first. X status 1 (account nonce 0, ledger nonce 0). Y status 0 (account nonce 1, ledger nonce 0):
    // E_NONCE, 49508 gas at 1.000000007 gwei, 49508000346556 wei spent. The account nonces differ, the ledger nonce is
    // the same, so the later one reverts on the ledger's nonce check. resume IN_FLIGHT NOT_YET_DECIDABLE, then
    // IN_FLIGHT; after finality resume sends Y again as a new plan (1 prompt): status 1 at account nonce 2, ledger 1.
    expect(xSend).toBe("accepted");
    expect(x).toMatchObject({ mined: true, status: 1, accountNonce: 0, ledgerNonce: 0n });
    expect(y).toMatchObject({
      mined: true,
      status: 0,
      block: x.block,
      accountNonce: 1,
      ledgerNonce: 0n,
      revert: "E_NONCE",
    });
    // Y's fee is spent: the reverted transaction's gas times its price.
    expect(y.fee).toBe((y.gasUsed as bigint) * (y.effectiveGasPrice as bigint));
    expect(y.fee).toBeGreaterThan(0n);
    expect([r.prompts, answer(r.out), answer(later.out), later.prompts]).toEqual([
      1,
      "IN_FLIGHT NOT_YET_DECIDABLE after-reconcile",
      "IN_FLIGHT -",
      0,
    ]);
    expect(final).toMatchObject({
      answer: "COMPLETE -",
      prompts: 1,
      sent: { mined: true, status: 1, accountNonce: 2, ledgerNonce: 1n },
    });
  });

  it("B3: both in the same block (the holder reaches the pool after Y's estimate, just before Y is signed)", async () => {
    const h = await heldHolder(1504);
    let xSend = "";
    const r = await manual(async () => {
      h.w.beforeSign = async () => {
        xSend = await sendRaw(h.xTx.raw);
      };
      h.w.afterBroadcast = async () => {
        await rpc("evm_mine"); // one block for both
      };
      return resumeY(h);
    });
    const x = await onChain(h.xTx.hash);
    const y = await onChain(r.broadcasts[0] as Hex);
    const later = await resumeY(h, 300);
    const final = await finalized(h);
    logRow({
      variant: "B3",
      xSend,
      x,
      y,
      prompts: r.prompts,
      answer: answer(r.out),
      later: answer(later.out),
      laterPrompts: later.prompts,
      final,
    });
    // Measured: Y's estimate passed (X not yet in the pool); X then entered the pool, so the wallet signed Y at the
    // node's next account nonce, 1. One block holds both, X first. X status 1 (account nonce 0, ledger nonce 0). Y
    // status 0 (account nonce 1, ledger nonce 0): E_NONCE, 49508 gas at 1.000000007 gwei, 49508000346556 wei spent.
    // resume IN_FLIGHT NOT_YET_DECIDABLE, then IN_FLIGHT; after finality resume sends Y again (1 prompt): status 1 at
    // account nonce 2, ledger nonce 1, COMPLETE.
    expect(xSend).toBe("accepted");
    expect(x).toMatchObject({ mined: true, status: 1, accountNonce: 0, ledgerNonce: 0n });
    expect(y).toMatchObject({
      mined: true,
      status: 0,
      block: x.block,
      accountNonce: 1,
      ledgerNonce: 0n,
      revert: "E_NONCE",
    });
    // Y's fee is spent: the reverted transaction's gas times its price.
    expect(y.fee).toBe((y.gasUsed as bigint) * (y.effectiveGasPrice as bigint));
    expect(y.fee).toBeGreaterThan(0n);
    expect([r.prompts, answer(r.out), answer(later.out), later.prompts]).toEqual([
      1,
      "IN_FLIGHT NOT_YET_DECIDABLE after-reconcile",
      "IN_FLIGHT -",
      0,
    ]);
    expect(final).toMatchObject({
      answer: "COMPLETE -",
      prompts: 1,
      sent: { mined: true, status: 1, accountNonce: 2, ledgerNonce: 1n },
    });
  });
});
