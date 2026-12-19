// SPDX-License-Identifier: MIT
// The tip ceiling (src/actions/send.ts feesFrom; PM ruling, 2026-12-04). Wherever the SDK reads the node's tip
// (eth_maxPriorityFeePerGas: a local account's send on any chain, a wallet's on a fixed-fee chain), a tip over
// TIP_CEILING (100 gwei, or the caller's SendOpts.tipCeiling) is offered the ceiling, never less (PM ruling R1(a),
// 2026-12-05: a chain with a minimum tip still takes it). The swap is never silent: the SUBMITTED result carries a
// TIP_OVER_CEILING notice ("the node asked X; offered the 100 gwei ceiling", with the three figures in `tip`, `used`
// the ceiling), and so does an AMBIGUOUS one (the transaction may land with the swapped tip); a save
// reports it as a "notice" progress event, once per save and figures. The notices are journaled with the attempt
// and copied to the save's part, so a save with no listener, a save resumed in a new process, and a send again of a
// SUBMITTED attempt still have them; a record from before has none. A fixed-fee chain's node answers 0
// (Humanode does), which stays 0. Whatever the ceiling, fees that would put maxFeePerGas over 2^256 − 1 are refused
// before anything is signed or asked (NOT_SENT, RPC_ERROR, tried on the next endpoint first). The endpoint's latest
// block and tip are rewritten to known figures (rewrittenReplies); a recording wallet answers a made-up hash, and a
// local account sends for real on the fixture. Account 116 of anvil's public development mnemonic.
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keccak256, parseTransaction, toHex } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, it } from "vitest";
import {
  createWriter,
  type Journal,
  memoryJournal,
  type SendOpts,
  type SequenceEvent,
  TIP_CEILING,
} from "../../src/actions/index.ts";
import { fixedFeeChanged } from "../../src/actions/send.ts";
import { createEfs, type Efs } from "../../src/client.ts";
import { encode } from "../../src/content/codec.ts";
import { EfsFault } from "../../src/core/errors.ts";
import { type Hex, ZERO_WORD } from "../../src/core/hex.ts";
import { ACTION } from "../../src/generated/constants.ts";
import { fileJournal } from "../../src/node/journal.ts";
import { ownChain } from "./own-chain.ts";
import { rewrittenReplies } from "./tamper.ts";

// A chain of this file's own: it mines a block at a timestamp of its choosing (evm_mine with a timestamp), which moves
// the chain's clock for good, so the shared fixture chain never sees it.
const fixture = ownChain("tip-ceiling");
type Deployment = { chain: Record<string, unknown> };
let deployment: Deployment;
beforeAll(() => {
  deployment = JSON.parse(readFileSync(fixture.deployment, "utf8")) as Deployment;
});
const MNEMONIC = "test test test test test test test test test test test junk";
const LOCAL = mnemonicToAccount(MNEMONIC, { addressIndex: 116 });
const ME = LOCAL.address.toLowerCase() as Hex;
const GWEI = 1_000_000_000n;
const HUMANODE = 715_000n * GWEI;
const MAX_WORD = 2n ** 256n - 1n;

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

beforeAll(async () => {
  await rpc("anvil_setBalance", [ME, toHex(10n ** 24n)]);
});

/** The TIP_OVER_CEILING notice for these figures, as the send says it: the ceiling is the tip used. */
const overCeiling = (detail: string, suggested: bigint, ceiling: bigint) => ({
  code: "TIP_OVER_CEILING",
  retry: "never",
  detail,
  tip: { suggested, ceiling, used: ceiling },
});

/**
 * A client whose document states `fixed` as its fixed base fee (or none), and whose endpoint reports `base` as the
 * latest block's base fee and `tip` as eth_maxPriorityFeePerGas (each as given when set, else the fixture's own; the
 * tip "error": it doesn't answer). `tips`: the tip answered at each read in turn, the last one after that. `loseRaw`:
 * eth_sendRawTransaction fails in transport (its response lost). `refuseRaw`: the node answers it with this error, the
 * transaction never passed on. `minTip`: the node refuses a raw transaction whose tip is under it ("transaction
 * underpriced"), as a chain with a minimum tip does. `first`: an endpoint tried before this one.
 */
function client(o: {
  fixed?: bigint;
  base?: bigint;
  tip?: bigint | "error";
  tips?: readonly bigint[];
  loseRaw?: boolean;
  refuseRaw?: string;
  minTip?: bigint;
  first?: {
    provider: { request(a: { method: string; params?: unknown }): Promise<unknown> };
    label: string;
  };
}): Efs {
  let tipReads = 0;
  const rewrite = rewrittenReplies((method, params, result) => {
    if (
      method === "eth_getBlockByNumber" &&
      params[0] === "latest" &&
      o.base !== undefined &&
      result !== null &&
      typeof result === "object"
    )
      return { result: { ...result, baseFeePerGas: toHex(o.base) } };
    if (method === "eth_maxPriorityFeePerGas" && o.tips?.length)
      return { result: toHex(o.tips[Math.min(tipReads++, o.tips.length - 1)] as bigint) };
    if (method === "eth_maxPriorityFeePerGas" && o.tip !== undefined)
      return o.tip === "error"
        ? { error: { code: -32601, message: "the method eth_maxPriorityFeePerGas does not exist" } }
        : { result: toHex(o.tip) };
    return undefined;
  });
  return createEfs({
    rpcs: o.first ? [o.first, fixture.rpcUrl] : [fixture.rpcUrl],
    deployment:
      o.fixed === undefined
        ? deployment
        : { ...deployment, chain: { ...deployment.chain, baseFee: { fixed: String(o.fixed) } } },
    fetch: async (url, init) => {
      if (o.loseRaw && String(init.body ?? "").includes("eth_sendRawTransaction"))
        throw new TypeError("fetch failed: connection reset");
      const parsed = JSON.parse(String(init.body ?? "null")) as unknown;
      const req = (Array.isArray(parsed) ? null : parsed) as {
        id?: unknown;
        method?: string;
        params?: unknown[];
      } | null;
      const raw =
        req?.method === "eth_sendRawTransaction" ? (req.params?.[0] as Hex | undefined) : undefined;
      const underpriced =
        o.minTip !== undefined &&
        raw !== undefined &&
        (parseTransaction(raw).maxPriorityFeePerGas ?? 0n) < o.minTip;
      if (underpriced || (o.refuseRaw && raw !== undefined)) {
        const body = JSON.stringify({
          jsonrpc: "2.0",
          id: req?.id,
          error: { code: -32000, message: underpriced ? "transaction underpriced" : o.refuseRaw },
        });
        return {
          ok: true,
          status: 200,
          headers: new Headers({ "content-type": "application/json" }),
          text: async () => body,
          arrayBuffer: async () => new TextEncoder().encode(body).buffer as ArrayBuffer,
        };
      }
      return rewrite(url, init);
    },
  });
}

/**
 * A wallet that records each eth_sendTransaction request and answers a made-up hash: nothing is signed or sent. `lose`:
 * it throws after recording instead, as a wallet whose answer was lost after it may have sent.
 */
function recordingWallet(lose = false) {
  const asked: Record<string, string>[] = [];
  return {
    asked,
    provider: {
      async request({ method, params }: { method: string; params?: unknown[] }): Promise<unknown> {
        if (method === "eth_accounts" || method === "eth_requestAccounts") return [ME];
        if (method === "eth_sendTransaction") {
          asked.push((params as [Record<string, string>])[0]);
          if (lose) throw new Error("the wallet's answer was lost");
          return keccak256(toHex(`tip-ceiling-${asked.length}-${Date.now()}-${Math.random()}`));
        }
        return rpc(method, params ?? []);
      },
    },
  };
}

let seed = 0;
function chunkPart(e: Efs) {
  const b = encode.chunk(new Uint8Array(48).fill(++seed).map((x, i) => x ^ (i * 13)));
  return {
    actions: [
      {
        kind: ACTION.PUBLISH,
        typeId: (e.deployment.typeIds as Record<string, Hex>)["files-bytes/1"] as Hex,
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
    effects: [{ code: "test.tip-ceiling", args: {} }],
  };
}

/** Plan one publication and send it through a recording wallet: the result, the requests, the journal, the writer. */
async function viaWallet(
  efs: Efs,
  o?: SendOpts,
  w: { lose?: boolean; journal?: ReturnType<typeof memoryJournal> } = {},
) {
  const wallet = recordingWallet(w.lose);
  const journal = w.journal ?? memoryJournal();
  const writer = await createWriter(efs, {
    authorizer: { kind: "eip1193", profile: "direct", provider: wallet.provider, account: ME },
    journal,
  });
  const planned = await writer.planActions(chunkPart(efs));
  if (planned.status !== "PLANNED") throw new Error(planned.status);
  const sent = await writer.send(planned.plan, o);
  return {
    sent,
    asked: wallet.asked,
    journal,
    planId: planned.plan.id,
    writer,
    plan: planned.plan,
  };
}

async function mined(hash: Hex): Promise<void> {
  for (let t = 0; t < 200; t++) {
    if (await rpc("eth_getTransactionReceipt", [hash])) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`not mined: ${hash}`);
}

/** Plan one publication and send it as the local account, for real on the fixture: the result and what was signed. */
async function viaLocal(efs: Efs, o?: SendOpts) {
  const journal = memoryJournal();
  const writer = await createWriter(efs, {
    authorizer: { kind: "local", profile: "direct", account: LOCAL },
    journal,
  });
  const planned = await writer.planActions(chunkPart(efs));
  if (planned.status !== "PLANNED") throw new Error(planned.status);
  const nonce = await rpc("eth_getTransactionCount", [ME, "pending"]);
  const sent = await writer.send(planned.plan, o);
  if (sent.status === "SUBMITTED") await mined(sent.txHash); // the next test plans on the chain this one left
  const tx =
    sent.status === "SUBMITTED"
      ? ((await rpc("eth_getTransactionByHash", [sent.txHash])) as {
          maxFeePerGas: Hex;
          maxPriorityFeePerGas: Hex;
        })
      : undefined;
  return {
    sent,
    tx,
    journal,
    again: () => writer.send(planned.plan, o),
    planId: planned.plan.id,
    nonceMoved: (await rpc("eth_getTransactionCount", [ME, "pending"])) !== nonce,
  };
}

describe("TIP_CEILING", () => {
  it("is 100 gwei", () => {
    expect(TIP_CEILING).toBe(100n * GWEI);
  });
});

describe("a node tip over the ceiling is offered the ceiling, and the send says so", () => {
  it("a wallet on a fixed-fee chain is asked for the ceiling; the result carries the notice", async () => {
    const { sent, asked } = await viaWallet(
      client({ fixed: HUMANODE, base: HUMANODE, tip: 250n * GWEI }),
    );
    expect(asked[0]).toMatchObject({
      maxFeePerGas: toHex(HUMANODE + TIP_CEILING),
      maxPriorityFeePerGas: toHex(TIP_CEILING),
    });
    const notice = overCeiling(
      "the node asked 250 gwei; offered the 100 gwei ceiling",
      250n * GWEI,
      100n * GWEI,
    );
    expect(sent).toMatchObject({ status: "SUBMITTED", notice, notices: [notice] });
  });

  it("a tip at the ceiling is used as given, with no notice", async () => {
    const { sent, asked } = await viaWallet(
      client({ fixed: HUMANODE, base: HUMANODE, tip: TIP_CEILING }),
    );
    expect(asked[0]).toMatchObject({ maxPriorityFeePerGas: toHex(TIP_CEILING) });
    expect(sent).toMatchObject({ status: "SUBMITTED" });
    expect(sent.status === "SUBMITTED" && [sent.notice, sent.notices]).toEqual([
      undefined,
      undefined,
    ]);
  });

  it("a local account signs the ceiling (sent for real); the figures read as a person reads them", async () => {
    const suggested = 1_234_567_500_000_000n; // 1,234,567.5 gwei
    const { sent, tx } = await viaLocal(client({ tip: suggested }));
    expect(sent).toMatchObject({
      status: "SUBMITTED",
      notice: overCeiling(
        "the node asked 1,234,567.5 gwei; offered the 100 gwei ceiling",
        suggested,
        TIP_CEILING,
      ),
    });
    expect(BigInt(tx?.maxPriorityFeePerGas ?? 0)).toBe(TIP_CEILING);
  });

  it("a tip wider than any real fee is named in round figures", async () => {
    const { sent } = await viaWallet(client({ fixed: HUMANODE, base: HUMANODE, tip: 2n ** 255n }));
    expect(sent.status === "SUBMITTED" && sent.notice?.detail).toBe(
      "the node asked about 5.79e+67 gwei; offered the 100 gwei ceiling",
    );
    expect(sent.status === "SUBMITTED" && sent.notice?.tip?.suggested).toBe(2n ** 255n);
  });

  it("with the fee's own notice too: both are carried, the fee's first", async () => {
    const stated = 10_000n * GWEI;
    const { sent } = await viaWallet(client({ fixed: stated, base: HUMANODE, tip: 250n * GWEI }));
    expect(sent).toMatchObject({
      status: "SUBMITTED",
      notice: fixedFeeChanged(HUMANODE, stated),
      notices: [
        fixedFeeChanged(HUMANODE, stated),
        { code: "TIP_OVER_CEILING", tip: { suggested: 250n * GWEI } },
      ],
    });
  });

  it("a save reports it as a notice event, once per save, with the fee's notice beside it", async () => {
    const efs = client({ fixed: 10_000n * GWEI, base: HUMANODE, tip: 250n * GWEI });
    const wallet = recordingWallet();
    const writer = await createWriter(efs, {
      authorizer: { kind: "eip1193", profile: "direct", provider: wallet.provider, account: ME },
      journal: memoryJournal(),
    });
    const events: SequenceEvent[] = [];
    await writer.runSequence([chunkPart(efs), chunkPart(efs)], {
      settleMs: 0,
      onProgress: (_p, e) => events.push(e),
    });
    expect(wallet.asked.length).toBeGreaterThanOrEqual(1);
    const notices = events.filter((e) => e.kind === "notice");
    expect(notices).toEqual([
      { kind: "notice", parts: [0], reason: fixedFeeChanged(HUMANODE, 10_000n * GWEI) },
      {
        kind: "notice",
        parts: [0],
        reason: overCeiling(
          "the node asked 250 gwei; offered the 100 gwei ceiling",
          250n * GWEI,
          TIP_CEILING,
        ),
      },
    ]);
  });
});

// A chain with a minimum tip (PM ruling R1(a), 2026-12-05): its node asks 150 gwei, over the ceiling, and refuses any
// tip under 30 gwei. Offering 1 gwei there would never go through; the ceiling, 100 gwei, does. Sent for real.
describe("a chain with a minimum tip still takes the ceiling", () => {
  const minimum = { tip: 150n * GWEI, minTip: 30n * GWEI };

  it("a local account's send: signed at 100 gwei, committed, with the notice", async () => {
    const { sent, tx } = await viaLocal(client(minimum));
    expect(sent).toMatchObject({
      status: "SUBMITTED",
      notice: overCeiling(
        "the node asked 150 gwei; offered the 100 gwei ceiling",
        150n * GWEI,
        TIP_CEILING,
      ),
    });
    expect(BigInt(tx?.maxPriorityFeePerGas ?? 0)).toBe(TIP_CEILING);
  });

  it("a save is not stuck: every part goes at 100 gwei and the save completes", async () => {
    const efs = client(minimum);
    const journal = memoryJournal();
    const writer = await createWriter(efs, {
      authorizer: { kind: "local", profile: "direct", account: LOCAL },
      journal,
    });
    const r = await writer.runSequence([chunkPart(efs), chunkPart(efs)], { pollMs: 50 });
    expect(r).toMatchObject({ state: "COMPLETE", committed: 2 });
    const parts = (await journal.getSequence(r.sequenceId))?.parts ?? [];
    for (const part of parts) {
      const attempt = part.planId ? await journal.get(part.planId) : undefined;
      const tx = (await rpc("eth_getTransactionByHash", [attempt?.txHash])) as {
        maxPriorityFeePerGas: Hex;
      };
      expect(BigInt(tx.maxPriorityFeePerGas)).toBe(TIP_CEILING);
    }
  });

  it("a node asking under the ceiling is never offered less than it asked", async () => {
    const { sent, tx } = await viaLocal(client({ tip: 40n * GWEI, minTip: 40n * GWEI }));
    expect(sent).toMatchObject({ status: "SUBMITTED" });
    expect(sent.status === "SUBMITTED" && sent.notice).toBeUndefined();
    expect(BigInt(tx?.maxPriorityFeePerGas ?? 0)).toBe(40n * GWEI);
  });
});

describe("SendOpts.tipCeiling", () => {
  it("raises the ceiling: a wallet is asked for the node's tip, with no notice", async () => {
    const { sent, asked } = await viaWallet(
      client({ fixed: HUMANODE, base: HUMANODE, tip: 250n * GWEI }),
      { tipCeiling: 300n * GWEI },
    );
    expect(asked[0]).toMatchObject({
      maxFeePerGas: toHex(HUMANODE + 250n * GWEI),
      maxPriorityFeePerGas: toHex(250n * GWEI),
    });
    expect(sent.status === "SUBMITTED" && [sent.notice, sent.notices]).toEqual([
      undefined,
      undefined,
    ]);
  });

  it("raises it for a local account too (sent for real)", async () => {
    const { sent, tx } = await viaLocal(client({ tip: 250n * GWEI }), { tipCeiling: 250n * GWEI });
    expect(sent).toMatchObject({ status: "SUBMITTED" });
    expect(sent.status === "SUBMITTED" && sent.notice).toBeUndefined();
    expect(BigInt(tx?.maxPriorityFeePerGas ?? 0)).toBe(250n * GWEI);
  });

  it("raises it for a save", async () => {
    const efs = client({ fixed: HUMANODE, base: HUMANODE, tip: 250n * GWEI });
    const wallet = recordingWallet();
    const writer = await createWriter(efs, {
      authorizer: { kind: "eip1193", profile: "direct", provider: wallet.provider, account: ME },
      journal: memoryJournal(),
    });
    const events: SequenceEvent[] = [];
    await writer.runSequence([chunkPart(efs)], {
      settleMs: 0,
      tipCeiling: 300n * GWEI,
      onProgress: (_p, e) => events.push(e),
    });
    expect(wallet.asked[0]).toMatchObject({ maxPriorityFeePerGas: toHex(250n * GWEI) });
    expect(events.filter((e) => e.kind === "notice")).toEqual([]);
  });

  it("below 1 gwei, the tip used never exceeds it: an over-ceiling or missing tip is the ceiling", async () => {
    const half = GWEI / 2n;
    const over = await viaWallet(client({ fixed: HUMANODE, base: HUMANODE, tip: GWEI }), {
      tipCeiling: half,
    });
    expect(over.asked[0]).toMatchObject({ maxPriorityFeePerGas: toHex(half) });
    expect(over.sent).toMatchObject({
      notice: overCeiling("the node asked 1 gwei; offered the 0.5 gwei ceiling", GWEI, half),
    });
    const none = await viaWallet(client({ fixed: HUMANODE, base: HUMANODE, tip: "error" }), {
      tipCeiling: half,
    });
    expect(none.asked[0]).toMatchObject({ maxPriorityFeePerGas: toHex(half) });
    expect(none.sent.status === "SUBMITTED" && none.sent.notice).toBeUndefined();
  });

  it("not a positive bigint: MISUSE, thrown before anything is asked; a save's too", async () => {
    for (const bad of [0n, -1n, 100, "100", null]) {
      const efs = client({ fixed: HUMANODE, base: HUMANODE, tip: 7n });
      const wallet = recordingWallet();
      const journal = memoryJournal();
      const writer = await createWriter(efs, {
        authorizer: { kind: "eip1193", profile: "direct", provider: wallet.provider, account: ME },
        journal,
      });
      const planned = await writer.planActions(chunkPart(efs));
      if (planned.status !== "PLANNED") throw new Error(planned.status);
      const o = { tipCeiling: bad } as unknown as SendOpts;
      await expect(writer.send(planned.plan, o), String(bad)).rejects.toMatchObject({
        code: "MISUSE",
      });
      await expect(writer.runSequence([chunkPart(efs)], o), String(bad)).rejects.toMatchObject({
        code: "MISUSE",
        mayHaveSent: false,
        sequenceMayHaveSent: false,
      });
      expect(wallet.asked, String(bad)).toHaveLength(0);
      expect(await journal.get(planned.plan.id), String(bad)).toBeUndefined();
      expect(await writer.pendingSequences(), String(bad)).toEqual([]);
    }
  });

  it("resume checks it before reading the ledger: MISUSE, even with nothing left to send yet", async () => {
    const efs = client({ fixed: HUMANODE, base: HUMANODE, tip: 7n });
    const wallet = recordingWallet();
    const writer = await createWriter(efs, {
      authorizer: { kind: "eip1193", profile: "direct", provider: wallet.provider, account: ME },
      journal: memoryJournal(),
    });
    // The first part is SUBMITTED under a made-up hash: a resume settles it before anything else, and stops there.
    const started = await writer.runSequence([chunkPart(efs), chunkPart(efs)], { settleMs: 0 });
    expect(started.state).toBe("IN_FLIGHT");
    expect(await writer.resume(started.sequenceId, { settleMs: 0 })).toMatchObject({
      state: "IN_FLIGHT",
    });
    const asked = wallet.asked.length;
    await expect(
      writer.resume(started.sequenceId, { tipCeiling: 0n, settleMs: 0 }),
    ).rejects.toMatchObject({ code: "MISUSE", mayHaveSent: false });
    expect(wallet.asked).toHaveLength(asked);
  });
});

describe("a fixed-fee chain's tip is unchanged", () => {
  it("the node's 0 stays 0: maxFeePerGas is the block's base fee, no notice", async () => {
    const { sent, asked } = await viaWallet(client({ fixed: HUMANODE, base: HUMANODE, tip: 0n }));
    expect(asked[0]).toMatchObject({ maxFeePerGas: toHex(HUMANODE), maxPriorityFeePerGas: "0x0" });
    expect(sent.status === "SUBMITTED" && [sent.notice, sent.notices]).toEqual([
      undefined,
      undefined,
    ]);
  });

  it("no answer: still 1 gwei, no notice", async () => {
    const { sent, asked } = await viaWallet(
      client({ fixed: HUMANODE, base: HUMANODE, tip: "error" }),
    );
    expect(asked[0]).toMatchObject({ maxPriorityFeePerGas: toHex(GWEI) });
    expect(sent.status === "SUBMITTED" && sent.notice).toBeUndefined();
  });
});

describe("maxFeePerGas over 2^256 − 1 is refused unsent, whatever the ceiling", () => {
  const overflow = {
    status: "NOT_SENT",
    reason: {
      code: "RPC_ERROR",
      retry: "transient",
      detail: "the base fee and tip these answers give put maxFeePerGas over 2^256 - 1 wei",
    },
  };

  it("exactly 2^256 − 1 is asked for", async () => {
    const { sent, asked } = await viaWallet(client({ fixed: HUMANODE, base: MAX_WORD, tip: 0n }));
    expect(sent).toMatchObject({ status: "SUBMITTED" });
    expect(asked[0]).toMatchObject({ maxFeePerGas: toHex(MAX_WORD) });
  });

  it("one wei over: NOT_SENT, the wallet never asked, the journal untouched", async () => {
    const { sent, asked, journal, planId } = await viaWallet(
      client({ fixed: HUMANODE, base: MAX_WORD, tip: 1n }),
    );
    expect(sent).toMatchObject(overflow);
    expect(asked).toHaveLength(0);
    expect(await journal.get(planId)).toBeUndefined();
  });

  it("a moving fee doubled past it: a local account signs nothing, its nonce unmoved", async () => {
    const { sent, journal, planId, nonceMoved } = await viaLocal(
      client({ base: 2n ** 255n, tip: 0n }),
    );
    expect(sent).toMatchObject(overflow);
    expect(nonceMoved).toBe(false);
    expect(await journal.get(planId)).toBeUndefined();
  });

  it("a ceiling raised past any tip does not lift it; the default ceiling's offer stays within it", async () => {
    const tip = MAX_WORD - HUMANODE + 1n; // base + tip = 2^256
    const raised = await viaWallet(client({ fixed: HUMANODE, base: HUMANODE, tip }), {
      tipCeiling: 2n ** 256n,
    });
    expect(raised.sent).toMatchObject(overflow);
    expect(raised.asked).toHaveLength(0);
    const capped = await viaWallet(client({ fixed: HUMANODE, base: HUMANODE, tip }));
    expect(capped.sent).toMatchObject({
      status: "SUBMITTED",
      notice: { code: "TIP_OVER_CEILING" },
    });
    expect(capped.asked[0]).toMatchObject({ maxFeePerGas: toHex(HUMANODE + TIP_CEILING) });
  });

  it("an endpoint whose answers overflow: the next endpoint's are used", async () => {
    const first = {
      label: "huge-base-fee",
      provider: {
        async request({ method, params }: { method: string; params?: unknown }): Promise<unknown> {
          const out = await rpc(method, (params as unknown[] | undefined) ?? []);
          if (
            method === "eth_getBlockByNumber" &&
            (params as unknown[])[0] === "latest" &&
            out !== null &&
            typeof out === "object"
          )
            return { ...out, baseFeePerGas: toHex(MAX_WORD) };
          if (method === "eth_maxPriorityFeePerGas") return toHex(7n);
          return out;
        },
      },
    };
    const { sent, asked } = await viaWallet(
      client({ fixed: HUMANODE, base: HUMANODE, tip: 7n, first }),
    );
    expect(sent).toMatchObject({ status: "SUBMITTED" });
    expect(asked[0]).toMatchObject({ maxFeePerGas: toHex(HUMANODE + 7n) });
  });
});

// The transaction may land with the swapped tip whenever the send may have gone out, so an AMBIGUOUS result says so
// too, and a save reports it before it checks the ledger.
describe("an AMBIGUOUS send carries the notice", () => {
  const notice250 = overCeiling(
    "the node asked 250 gwei; offered the 100 gwei ceiling",
    250n * GWEI,
    TIP_CEILING,
  );

  it("a local account's lost eth_sendRawTransaction: AMBIGUOUS RESPONSE_LOST, with the notice", async () => {
    const { sent, again } = await viaLocal(client({ tip: 250n * GWEI, loseRaw: true }));
    expect(sent).toMatchObject({
      status: "AMBIGUOUS",
      reason: { code: "RESPONSE_LOST" },
      notices: [notice250],
    });
    // Sent again while it may still land: the same answer's notices, from the journal (tip-ceiling review).
    expect(await again()).toMatchObject({
      status: "AMBIGUOUS",
      reason: { code: "ALREADY_ATTEMPTED" },
      notices: [notice250],
    });
  });

  it("a local account's send the node refuses for funds: AMBIGUOUS INSUFFICIENT_FUNDS, with the notice", async () => {
    const { sent, nonceMoved } = await viaLocal(
      client({ tip: 250n * GWEI, refuseRaw: "insufficient funds for gas * price + value" }),
    );
    expect(nonceMoved).toBe(false);
    expect(sent).toMatchObject({
      status: "AMBIGUOUS",
      reason: { code: "INSUFFICIENT_FUNDS" },
      notices: [notice250],
    });
  });

  it("a wallet's lost answer after the fee read: AMBIGUOUS, with the notice", async () => {
    const { sent, asked } = await viaWallet(
      client({ fixed: HUMANODE, base: HUMANODE, tip: 250n * GWEI }),
      undefined,
      { lose: true },
    );
    expect(asked).toHaveLength(1);
    expect(sent).toMatchObject({
      status: "AMBIGUOUS",
      reason: { code: "RESPONSE_LOST" },
      notices: [notice250],
    });
  });

  it("a journal that fails after the wallet was asked: AMBIGUOUS JOURNAL_UNAVAILABLE, with the notice", async () => {
    const inner = memoryJournal();
    const journal = {
      ...inner,
      async withLock<T>(lock: string, wait: boolean | number, fn: () => Promise<T>) {
        await inner.withLock(lock, wait, fn);
        throw new EfsFault("JOURNAL_UNAVAILABLE", "the lock could not be released");
      },
    };
    const { sent, asked } = await viaWallet(
      client({ fixed: HUMANODE, base: HUMANODE, tip: 250n * GWEI }),
      undefined,
      { journal },
    );
    expect(asked).toHaveLength(1);
    expect(sent).toMatchObject({
      status: "AMBIGUOUS",
      reason: { code: "JOURNAL_UNAVAILABLE" },
      notices: [notice250],
    });
  });

  it("a wallet's refusal sends nothing: NOT_SENT carries no notice", async () => {
    const efs = client({ fixed: HUMANODE, base: HUMANODE, tip: 250n * GWEI });
    const writer = await createWriter(efs, {
      authorizer: {
        kind: "eip1193",
        profile: "direct",
        account: ME,
        provider: {
          async request({ method, params }: { method: string; params?: unknown[] }) {
            if (method === "eth_accounts") return [ME];
            if (method === "eth_sendTransaction")
              throw Object.assign(new Error("User rejected the request."), { code: 4001 });
            return rpc(method, params ?? []);
          },
        },
      },
      journal: memoryJournal(),
    });
    const planned = await writer.planActions(chunkPart(efs));
    if (planned.status !== "PLANNED") throw new Error(planned.status);
    const sent = await writer.send(planned.plan);
    expect(sent).toMatchObject({ status: "NOT_SENT", reason: { code: "USER_REJECTED" } });
    expect("notices" in sent).toBe(false);
  });

  it("a save reports it as a notice event beside the wallet-answer", async () => {
    const efs = client({ tip: 250n * GWEI, loseRaw: true });
    const writer = await createWriter(efs, {
      authorizer: { kind: "local", profile: "direct", account: LOCAL },
      journal: memoryJournal(),
    });
    const events: SequenceEvent[] = [];
    const r = await writer.runSequence([chunkPart(efs)], {
      settleMs: 0,
      onProgress: (_p, e) => events.push(e),
    });
    expect(r.state).not.toBe("COMPLETE");
    expect(events.filter((e) => e.kind === "notice" || e.kind === "wallet-answer")).toMatchObject([
      { kind: "notice", parts: [0], reason: notice250 },
      { kind: "wallet-answer", parts: [0], reason: { code: "RESPONSE_LOST" } },
    ]);
  });
});

// A save reports a notice once for the same figures, and again for different ones: part 2 seeing 5,000 gwei after part
// 1 saw 250 is news. Sent for real, part by part.
describe("a save's notice events, by figures", () => {
  const save = async (tips: readonly bigint[]) => {
    const efs = client({ tips });
    const writer = await createWriter(efs, {
      authorizer: { kind: "local", profile: "direct", account: LOCAL },
      journal: memoryJournal(),
    });
    const events: SequenceEvent[] = [];
    const r = await writer.runSequence([chunkPart(efs), chunkPart(efs), chunkPart(efs)], {
      pollMs: 50,
      onProgress: (_p, e) => events.push(e),
    });
    expect(r).toMatchObject({ state: "COMPLETE", committed: 3 });
    return events.flatMap((e) =>
      e.kind === "notice" ? [{ parts: e.parts, suggested: e.reason.tip?.suggested }] : [],
    );
  };

  it("different suggestions: one event each", async () => {
    expect(await save([250n * GWEI, 250n * GWEI, 5_000n * GWEI])).toEqual([
      { parts: [0], suggested: 250n * GWEI },
      { parts: [2], suggested: 5_000n * GWEI },
    ]);
  });

  it("the same suggestion on every part: one event", async () => {
    expect(await save([250n * GWEI])).toEqual([{ parts: [0], suggested: 250n * GWEI }]);
  });
});

// The notices are journaled (PM ruling, 2026-12-04): with the attempt's write-ahead record (replaced when it is sent
// again) and on the save's part, so they outlive the onProgress event. The new-process cases use a file journal: a
// new client and writer over the same directory, the records read back from disk.
describe("the notices are journaled", () => {
  const notice = (gwei: bigint) =>
    overCeiling(
      `the node asked ${gwei.toLocaleString("en-US")} gwei; offered the 100 gwei ceiling`,
      gwei * GWEI,
      TIP_CEILING,
    );
  const local = { kind: "local", profile: "direct", account: LOCAL } as const;
  const directory = () => mkdtempSync(join(tmpdir(), "efs-tip-ceiling-"));

  /**
   * A two-part save whose process stops right after part 1 is SUBMITTED: its attempt is on disk, the save's record
   * still as it was before the send (no notices on the part). Its directory and id.
   */
  async function stoppedAfterPartOne(): Promise<{ dir: string; id: Hex }> {
    const dir = directory();
    const disk = fileJournal(dir);
    let stopped = false;
    const journal: Journal = {
      ...disk,
      async put(record) {
        await disk.put(record);
        if (record.stage === "SUBMITTED") stopped = true;
      },
      async putSequence(record) {
        if (stopped) throw new EfsFault("JOURNAL_UNAVAILABLE", "the process stopped");
        await disk.putSequence(record);
      },
    };
    const efs = client({ tip: 250n * GWEI });
    const writer = await createWriter(efs, { authorizer: local, journal });
    await expect(
      writer.runSequence([chunkPart(efs), chunkPart(efs)], { pollMs: 50 }),
    ).rejects.toThrow();
    const [open] = await fileJournal(dir).openSequences();
    if (!open) throw new Error("no open save");
    const part = open.parts[0];
    if (!part?.planId) throw new Error("part 1 was not sent");
    expect(part.notices).toBeUndefined();
    expect((await fileJournal(dir).get(part.planId))?.notices).toEqual([notice(250n)]);
    return { dir, id: open.sequenceId };
  }

  /** Every stored record as an SDK before journaled notices wrote it: no `notices` field anywhere. */
  async function withoutNotices(dir: string, planIds: readonly Hex[], id?: Hex): Promise<void> {
    const j = fileJournal(dir);
    for (const planId of planIds) {
      const a = await j.get(planId);
      if (!a) continue;
      delete a.notices;
      await j.put(a);
    }
    const r = id ? await j.getSequence(id) : undefined;
    if (r) await j.putSequence({ ...r, parts: r.parts.map(({ notices: _, ...part }) => part) });
  }

  it("a save with no onProgress: its record's parts carry what each send met, and so does its result", async () => {
    const efs = client({ tips: [250n * GWEI, 5n * GWEI, 250n * GWEI, 5_000n * GWEI] });
    const journal = memoryJournal();
    const writer = await createWriter(efs, { authorizer: local, journal });
    const r = await writer.runSequence(
      [chunkPart(efs), chunkPart(efs), chunkPart(efs), chunkPart(efs)],
      { pollMs: 50 },
    );
    expect(r).toMatchObject({ state: "COMPLETE", committed: 4 });
    const parts = (await journal.getSequence(r.sequenceId))?.parts ?? [];
    expect(parts.map((p) => p.notices)).toEqual([
      [notice(250n)],
      undefined,
      [notice(250n)],
      [notice(5_000n)],
    ]);
    // The result reads the same record: each code and figures once, in part order.
    expect(r.notices).toEqual([notice(250n), notice(5_000n)]);
  });

  it("a save resumed in a new process: a part sent before the stop has its notice, from its attempt", async () => {
    const { dir, id } = await stoppedAfterPartOne();
    const efs = client({ tip: 5_000n * GWEI });
    const writer = await createWriter(efs, { authorizer: local, journal: fileJournal(dir) });
    const resumed = await writer.resume(id, { pollMs: 50 });
    expect(resumed).toMatchObject({ state: "COMPLETE", committed: 2 });
    const parts = (await fileJournal(dir).getSequence(id))?.parts ?? [];
    expect(parts.map((p) => p.notices)).toEqual([[notice(250n)], [notice(5_000n)]]);
    // The new process's result names the stopped process's notice too: one record, one answer.
    expect(resumed.notices).toEqual([notice(250n), notice(5_000n)]);
  });

  it("sending a SUBMITTED attempt again, from a new process: SUBMITTED with the notices journaled with it", async () => {
    const dir = directory();
    const efs = client({ tip: 250n * GWEI });
    const first = await createWriter(efs, { authorizer: local, journal: fileJournal(dir) });
    const planned = await first.planActions(chunkPart(efs));
    if (planned.status !== "PLANNED") throw new Error(planned.status);
    const sent = await first.send(planned.plan);
    if (sent.status !== "SUBMITTED") throw new Error(sent.status);
    await mined(sent.txHash);
    // The new process's node suggests another tip: the answer is the journaled one, nothing read or sent again.
    const again = await (
      await createWriter(client({ tip: 5_000n * GWEI }), {
        authorizer: local,
        journal: fileJournal(dir),
      })
    ).send(planned.plan);
    expect(again).toEqual({
      kind: "efs.send",
      status: "SUBMITTED",
      planId: planned.plan.id,
      txHash: sent.txHash,
      notice: notice(250n),
      notices: [notice(250n)],
    });
  });

  it("a wallet's SUBMITTED attempt sent again: the wallet is not asked, the notices are the journaled ones", async () => {
    const { sent, asked, writer, plan } = await viaWallet(
      client({ fixed: HUMANODE, base: HUMANODE, tip: 250n * GWEI }),
    );
    expect(sent).toMatchObject({ status: "SUBMITTED", notices: [notice(250n)] });
    const again = await writer.send(plan);
    expect(asked).toHaveLength(1);
    expect(again).toEqual(sent);
  });

  it("an attempt sent again after a funds refusal is journaled with the new send's notices, none included", async () => {
    const journal = memoryJournal();
    const efs = client({
      tip: 250n * GWEI,
      refuseRaw: "insufficient funds for gas * price + value",
    });
    const first = await createWriter(efs, { authorizer: local, journal });
    const planned = await first.planActions(chunkPart(efs));
    if (planned.status !== "PLANNED") throw new Error(planned.status);
    expect(await first.send(planned.plan)).toMatchObject({
      status: "AMBIGUOUS",
      reason: { code: "INSUFFICIENT_FUNDS" },
      notices: [notice(250n)],
    });
    // Funded, and the node's tip is under the ceiling now: the send again meets no notice, so none is kept.
    const second = await createWriter(client({ tip: 5n * GWEI }), { authorizer: local, journal });
    const sent = await second.send(planned.plan);
    if (sent.status !== "SUBMITTED") throw new Error(sent.status);
    expect("notices" in sent).toBe(false);
    await mined(sent.txHash);
    expect((await journal.get(planned.plan.id))?.notices).toBeUndefined();
    expect(await second.send(planned.plan)).toEqual({
      kind: "efs.send",
      status: "SUBMITTED",
      planId: planned.plan.id,
      txHash: sent.txHash,
    });
  });

  it("a part whose attempt never went out has none: a send again the wallet refuses clears them", async () => {
    const journal = memoryJournal();
    const efs = client({ fixed: HUMANODE, base: HUMANODE, tip: 250n * GWEI });
    const refusing = (refusal: Error) =>
      ({
        kind: "eip1193",
        profile: "direct",
        account: ME,
        provider: {
          async request({ method, params }: { method: string; params?: unknown[] }) {
            if (method === "eth_accounts") return [ME];
            if (method === "eth_sendTransaction") throw refusal;
            return rpc(method, params ?? []);
          },
        },
      }) as const;
    const poor = await createWriter(efs, {
      authorizer: refusing(
        Object.assign(new Error("insufficient funds for gas * price + value"), { code: -32000 }),
      ),
      journal,
    });
    const r = await poor.runSequence([chunkPart(efs)], { settleMs: 0 });
    expect(r).toMatchObject({ state: "IN_FLIGHT", reason: { code: "INSUFFICIENT_FUNDS" } });
    expect((await journal.getSequence(r.sequenceId))?.parts[0]?.notices).toEqual([notice(250n)]);
    // Sent again (the same plan, after a funds refusal), and refused before signing: nothing of it can land.
    const declining = await createWriter(efs, {
      authorizer: refusing(Object.assign(new Error("User rejected the request."), { code: 4001 })),
      journal,
    });
    expect(await declining.resume(r.sequenceId)).toMatchObject({
      state: "NOT_STARTED",
      reason: { code: "USER_REJECTED" },
    });
    const part = (await journal.getSequence(r.sequenceId))?.parts[0];
    expect(part?.planId).toBeUndefined();
    expect(part?.notices).toBeUndefined();
  });

  it("a part planned again drops its earlier attempt's notices before it is sent", async () => {
    const inner = memoryJournal();
    const stored: { planId: Hex | undefined; expired: true | undefined; notices: unknown }[] = [];
    const journal: Journal = {
      ...inner,
      async putSequence(record) {
        const p = record.parts[0];
        stored.push({ planId: p?.planId, expired: p?.expired, notices: p?.notices });
        await inner.putSequence(record);
      },
    };
    // Part 1's raw transaction never reaches the node: AMBIGUOUS, with the notice.
    const efs = client({ tip: 250n * GWEI, loseRaw: true });
    const writer = await createWriter(efs, { authorizer: local, journal });
    const r = await writer.runSequence([chunkPart(efs)], { settleMs: 0 });
    expect(r).toMatchObject({ state: "IN_FLIGHT", reason: { code: "RESPONSE_LOST" } });
    const sent = (await inner.getSequence(r.sequenceId))?.parts[0];
    const first = sent?.planId;
    if (!first) throw new Error("part 1 was not sent");
    expect(sent?.notices).toEqual([notice(250n)]);
    // Proven not committed past its deadline, as reconcile records it (not warped: the clock stays near the device's).
    const attempt = await inner.get(first);
    if (!attempt) throw new Error("no attempt");
    await inner.put({
      ...attempt,
      stage: "NOT_COMMITTED_PROVEN",
      history: [...attempt.history, { stage: "NOT_COMMITTED_PROVEN", at: Date.now() }],
    });
    stored.length = 0;
    // A block one second later, as past a deadline: the new plan's deadline (its basis block's timestamp + the window),
    // so its id, differs from the proven one's. anvil may mine a block at its parent's timestamp.
    const latest = (await rpc("eth_getBlockByNumber", ["latest", false])) as { timestamp: Hex };
    await rpc("evm_mine", [Number(BigInt(latest.timestamp) + 1n)]);
    // Send again (the person's click): a new plan, under the ceiling this time.
    const again = await createWriter(client({ tip: 5n * GWEI }), { authorizer: local, journal });
    expect(await again.resume(r.sequenceId, { pollMs: 50 })).toMatchObject({
      state: "COMPLETE",
      committed: 1,
    });
    // EXPIRED keeps what its attempt met (why it may not have landed); the new plan never carries it.
    expect(stored).toContainEqual({ planId: undefined, expired: true, notices: [notice(250n)] });
    const replanned = stored.filter((x) => x.planId !== undefined);
    expect(replanned.length).toBeGreaterThan(0);
    for (const x of replanned) {
      expect(x.planId).not.toBe(first);
      expect(x.notices).toBeUndefined();
    }
  });

  it("records written before notices were journaled: a SUBMITTED attempt and a save resume cleanly, with none", async () => {
    // A SUBMITTED attempt from before: sent again, SUBMITTED with no notice.
    const dir = directory();
    const efs = client({ tip: 250n * GWEI });
    const first = await createWriter(efs, { authorizer: local, journal: fileJournal(dir) });
    const planned = await first.planActions(chunkPart(efs));
    if (planned.status !== "PLANNED") throw new Error(planned.status);
    const sent = await first.send(planned.plan);
    if (sent.status !== "SUBMITTED") throw new Error(sent.status);
    await mined(sent.txHash);
    await withoutNotices(dir, [planned.plan.id]);
    const later = await createWriter(client({ tip: 5n * GWEI }), {
      authorizer: local,
      journal: fileJournal(dir),
    });
    expect(await later.send(planned.plan)).toEqual({
      kind: "efs.send",
      status: "SUBMITTED",
      planId: planned.plan.id,
      txHash: sent.txHash,
    });

    // A save from before, stopped after part 1: resumed by a new process, it completes with no notices.
    const stopped = await stoppedAfterPartOne();
    const open = await fileJournal(stopped.dir).getSequence(stopped.id);
    await withoutNotices(
      stopped.dir,
      (open?.parts ?? []).flatMap((p) => (p.planId ? [p.planId] : [])),
      stopped.id,
    );
    const resumed = await createWriter(client({ tip: 5n * GWEI }), {
      authorizer: local,
      journal: fileJournal(stopped.dir),
    });
    const done = await resumed.resume(stopped.id, { pollMs: 50 });
    expect(done).toMatchObject({ state: "COMPLETE", committed: 2 });
    expect("notices" in done).toBe(false);
    const parts = (await fileJournal(stopped.dir).getSequence(stopped.id))?.parts ?? [];
    expect(parts.map((p) => p.notices)).toEqual([undefined, undefined]);
  });
});
