// SPDX-License-Identifier: MIT
// The tip ceiling (src/actions/send.ts feesFrom; PM ruling, 2026-12-04). Wherever the SDK reads the node's tip
// (eth_maxPriorityFeePerGas: a local account's send on any chain, a wallet's on a fixed-fee chain), a tip over
// TIP_CEILING (100 gwei, or the caller's SendOpts.tipCeiling) counts as no answer: 1 gwei. The swap is never silent:
// the SUBMITTED result carries a TIP_OVER_CEILING notice ("the node suggested X; over the ceiling, using 1 gwei", with
// the three figures in `tip`), and so does an AMBIGUOUS one (the transaction may land with the swapped tip); a save
// reports it as a "notice" progress event, once per save and figures. A fixed-fee chain's node answers 0
// (Humanode does), which stays 0. Whatever the ceiling, fees that would put maxFeePerGas over 2^256 − 1 are refused
// before anything is signed or asked (NOT_SENT, RPC_ERROR, tried on the next endpoint first). The endpoint's latest
// block and tip are rewritten to known figures (rewrittenReplies); a recording wallet answers a made-up hash, and a
// local account sends for real on the fixture. Account 116 of anvil's public development mnemonic.
import { readFileSync } from "node:fs";
import { keccak256, toHex } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, inject, it } from "vitest";
import {
  createWriter,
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
import { rewrittenReplies } from "./tamper.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8")) as {
  chain: Record<string, unknown>;
};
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

/** The TIP_OVER_CEILING notice for these figures, as the send says it. */
const overCeiling = (detail: string, suggested: bigint, ceiling: bigint, used: bigint) => ({
  code: "TIP_OVER_CEILING",
  retry: "never",
  detail,
  tip: { suggested, ceiling, used },
});

/**
 * A client whose document states `fixed` as its fixed base fee (or none), and whose endpoint reports `base` as the
 * latest block's base fee and `tip` as eth_maxPriorityFeePerGas (each as given when set, else the fixture's own; the
 * tip "error": it doesn't answer). `tips`: the tip answered at each read in turn, the last one after that. `loseRaw`:
 * eth_sendRawTransaction fails in transport (its response lost). `refuseRaw`: the node answers it with this error, the
 * transaction never passed on. `first`: an endpoint tried before this one.
 */
function client(o: {
  fixed?: bigint;
  base?: bigint;
  tip?: bigint | "error";
  tips?: readonly bigint[];
  loseRaw?: boolean;
  refuseRaw?: string;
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
      const req = JSON.parse(String(init.body ?? "null")) as
        | { id?: unknown; method?: string }
        | unknown[];
      if (o.refuseRaw && !Array.isArray(req) && req?.method === "eth_sendRawTransaction") {
        const body = JSON.stringify({
          jsonrpc: "2.0",
          id: req.id,
          error: { code: -32000, message: o.refuseRaw },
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

/** Plan one publication and send it through a recording wallet: the result, the requests, the journal. */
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
  return { sent, asked: wallet.asked, journal, planId: planned.plan.id };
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
    planId: planned.plan.id,
    nonceMoved: (await rpc("eth_getTransactionCount", [ME, "pending"])) !== nonce,
  };
}

describe("TIP_CEILING", () => {
  it("is 100 gwei", () => {
    expect(TIP_CEILING).toBe(100n * GWEI);
  });
});

describe("a node tip over the ceiling counts as no answer: 1 gwei, and the send says so", () => {
  it("a wallet on a fixed-fee chain is asked for 1 gwei; the result carries the notice", async () => {
    const { sent, asked } = await viaWallet(
      client({ fixed: HUMANODE, base: HUMANODE, tip: 250n * GWEI }),
    );
    expect(asked[0]).toMatchObject({
      maxFeePerGas: toHex(HUMANODE + GWEI),
      maxPriorityFeePerGas: toHex(GWEI),
    });
    const notice = overCeiling(
      "the node suggested 250 gwei; over the 100 gwei ceiling, using 1 gwei",
      250n * GWEI,
      100n * GWEI,
      GWEI,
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

  it("a local account signs 1 gwei (sent for real); the figures read as a person reads them", async () => {
    const suggested = 1_234_567_500_000_000n; // 1,234,567.5 gwei
    const { sent, tx } = await viaLocal(client({ tip: suggested }));
    expect(sent).toMatchObject({
      status: "SUBMITTED",
      notice: overCeiling(
        "the node suggested 1,234,567.5 gwei; over the 100 gwei ceiling, using 1 gwei",
        suggested,
        TIP_CEILING,
        GWEI,
      ),
    });
    expect(BigInt(tx?.maxPriorityFeePerGas ?? 0)).toBe(GWEI);
  });

  it("a tip wider than any real fee is named in round figures", async () => {
    const { sent } = await viaWallet(client({ fixed: HUMANODE, base: HUMANODE, tip: 2n ** 255n }));
    expect(sent.status === "SUBMITTED" && sent.notice?.detail).toBe(
      "the node suggested about 5.79e+67 gwei; over the 100 gwei ceiling, using 1 gwei",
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
          "the node suggested 250 gwei; over the 100 gwei ceiling, using 1 gwei",
          250n * GWEI,
          TIP_CEILING,
          GWEI,
        ),
      },
    ]);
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
      notice: overCeiling(
        "the node suggested 1 gwei; over the 0.5 gwei ceiling, using 0.5 gwei",
        GWEI,
        half,
        half,
      ),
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

  it("a ceiling raised past any tip does not lift it; the default ceiling's swap stays within it", async () => {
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
    expect(capped.asked[0]).toMatchObject({ maxFeePerGas: toHex(HUMANODE + GWEI) });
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
    "the node suggested 250 gwei; over the 100 gwei ceiling, using 1 gwei",
    250n * GWEI,
    TIP_CEILING,
    GWEI,
  );

  it("a local account's lost eth_sendRawTransaction: AMBIGUOUS RESPONSE_LOST, with the notice", async () => {
    const { sent } = await viaLocal(client({ tip: 250n * GWEI, loseRaw: true }));
    expect(sent).toMatchObject({
      status: "AMBIGUOUS",
      reason: { code: "RESPONSE_LOST" },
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
