// SPDX-License-Identifier: MIT
// The fees a wallet (EIP-1193) is asked for (src/actions/send.ts, the wallet path; PM, 2026-12-04). Only where the
// deployment document says the base fee is fixed (chain.baseFee.fixed): the eth_sendTransaction request carries
// maxFeePerGas = the latest block's baseFeePerGas + the tip and maxPriorityFeePerGas = the tip, the tip from the
// node's eth_maxPriorityFeePerGas, read right before the wallet request. A wallet that prices from eth_feeHistory
// underprices there: Humanode's predicts 625,000 gwei while the fixed fee is 715,000. The block's figure is the one
// asked for, never the document's; when they differ the send still goes and says FIXED_FEE_CHANGED, as a local
// account's does. A block without a base fee is an endpoint fault: nothing is asked. Every other chain's request
// carries no fee fields. The wallet here records the request and answers a made-up hash (nothing is signed or sent);
// the endpoint's latest block and tip are rewritten to known figures (rewrittenReplies). Only hex quantities count: a
// base fee that isn't one is no base fee (an endpoint fault, tried on the next endpoint), and a tip that isn't one is
// no answer (the 1 gwei default), on the wallet path and a local account's alike. Account 112 of anvil's public
// development mnemonic.
import { readFileSync } from "node:fs";
import { keccak256, toHex } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { createWriter, memoryJournal } from "../../src/actions/index.ts";
import { fixedFeeChanged, type LocalAccountLike } from "../../src/actions/send.ts";
import { createEfs, type Efs } from "../../src/client.ts";
import { encode } from "../../src/content/codec.ts";
import { type Hex, ZERO_WORD } from "../../src/core/hex.ts";
import { ACTION } from "../../src/generated/constants.ts";
import { rewrittenReplies } from "./tamper.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8")) as {
  chain: Record<string, unknown>;
};
const MNEMONIC = "test test test test test test test test test test test junk";
const ME = mnemonicToAccount(MNEMONIC, { addressIndex: 112 }).address.toLowerCase() as Hex;
const HUMANODE = 715_000_000_000_000n; // 715,000 gwei
const ONE_GWEI = 1_000_000_000n;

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

/** A figure an endpoint reports as given, not as a hex quantity (a malformed answer). */
type Raw = { raw: unknown };
const isRaw = (x: unknown): x is Raw => typeof x === "object" && x !== null && "raw" in x;

/** A deployment document stating `fixed` as its fixed base fee, or none. */
const documentWith = (fixed?: bigint) =>
  fixed === undefined
    ? deployment
    : { ...deployment, chain: { ...deployment.chain, baseFee: { fixed: String(fixed) } } };

/**
 * A client whose document states `fixed` (or no fixed fee), and whose endpoint reports `base` as the latest block's
 * base fee ("none": a block without one) and `tip` as eth_maxPriorityFeePerGas ("error": it doesn't answer), either
 * as hex quantities or `{ raw }` as given. `failFeeRead`: a request that asks for the tip fails in transport (the fee
 * read of a wallet send). `first`: an endpoint tried before this one. The methods the client asked its endpoint for
 * are in `methods`.
 */
function client(o: {
  fixed?: bigint;
  base?: bigint | "none" | Raw;
  tip?: bigint | "error" | Raw;
  failFeeRead?: boolean;
  /** "capped": every eth_estimateGas refused as publicnode refuses one over its --rpc.gascap (no revert data); 25M, under the fixture's 30M block. */
  estimate?: "capped";
  first?: {
    provider: { request(a: { method: string; params?: unknown }): Promise<unknown> };
    label: string;
  };
}) {
  const methods: string[] = [];
  const rewrite = rewrittenReplies((method, params, result) => {
    methods.push(method);
    if (
      method === "eth_getBlockByNumber" &&
      params[0] === "latest" &&
      o.base !== undefined &&
      result !== null &&
      typeof result === "object"
    ) {
      const { baseFeePerGas: _real, ...rest } = result as { baseFeePerGas?: Hex };
      void _real;
      return {
        result:
          o.base === "none"
            ? rest
            : { ...rest, baseFeePerGas: isRaw(o.base) ? o.base.raw : toHex(o.base) },
      };
    }
    if (method === "eth_estimateGas" && o.estimate === "capped")
      return { error: { code: -32003, message: "out of gas: gas required exceeds: 25000000" } };
    if (method === "eth_maxPriorityFeePerGas" && o.tip !== undefined)
      return o.tip === "error"
        ? {
            error: {
              code: -32601,
              message: "the method eth_maxPriorityFeePerGas does not exist",
            },
          }
        : { result: isRaw(o.tip) ? o.tip.raw : toHex(o.tip) };
    return undefined;
  });
  const efs = createEfs({
    rpcs: o.first ? [o.first, fixture.rpcUrl] : [fixture.rpcUrl],
    deployment: documentWith(o.fixed),
    fetch: async (url, init) => {
      if (o.failFeeRead && String(init.body ?? "").includes("eth_maxPriorityFeePerGas"))
        throw new TypeError("fetch failed: connection reset");
      return rewrite(url, init);
    },
  });
  return { efs, methods };
}

/** A wallet that records each eth_sendTransaction request and answers a made-up hash: nothing is signed or sent. */
function recordingWallet() {
  const asked: Record<string, string>[] = [];
  return {
    asked,
    provider: {
      async request({ method, params }: { method: string; params?: unknown[] }): Promise<unknown> {
        if (method === "eth_accounts" || method === "eth_requestAccounts") return [ME];
        if (method === "eth_sendTransaction") {
          asked.push((params as [Record<string, string>])[0]);
          return keccak256(toHex(`wallet-fees-${asked.length}-${Date.now()}`));
        }
        return rpc(method, params ?? []);
      },
    },
  };
}

let seed = 0;
function chunkPart(e: Efs) {
  const b = encode.chunk(new Uint8Array(56).fill(++seed).map((x, i) => x ^ (i * 3)));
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
    effects: [{ code: "test.wallet-fees", args: {} }],
  };
}

/** Plan one publication and send it through a recording wallet: the result, the requests, the journal. */
async function sendThroughWallet(efs: Efs) {
  const wallet = recordingWallet();
  const journal = memoryJournal();
  const writer = await createWriter(efs, {
    authorizer: { kind: "eip1193", profile: "direct", provider: wallet.provider, account: ME },
    journal,
  });
  const planned = await writer.planActions(chunkPart(efs));
  if (planned.status !== "PLANNED") throw new Error(planned.status);
  const sent = await writer.send(planned.plan);
  return { sent, asked: wallet.asked, journal, planId: planned.plan.id };
}

describe("a fixed-fee chain: the wallet is asked for the block's base fee plus the node's tip", () => {
  it("both fee fields, hex quantities: maxFeePerGas = base fee + tip, maxPriorityFeePerGas = tip", async () => {
    const { efs, methods } = client({ fixed: HUMANODE, base: HUMANODE, tip: 7n });
    const { sent, asked } = await sendThroughWallet(efs);
    expect(sent).toMatchObject({ status: "SUBMITTED" });
    expect(sent.status === "SUBMITTED" && sent.notice).toBeUndefined(); // the block's fee is the document's
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({
      maxFeePerGas: toHex(HUMANODE + 7n),
      maxPriorityFeePerGas: "0x7",
    });
    expect(Object.keys(asked[0] ?? {}).sort()).toEqual([
      "data",
      "from",
      "gas",
      "maxFeePerGas",
      "maxPriorityFeePerGas",
      "to",
    ]);
    expect(methods).toContain("eth_maxPriorityFeePerGas");
    expect(methods).not.toContain("eth_feeHistory");
  });

  it("the node's tip of 0 is asked for as 0, never defaulted", async () => {
    const { efs } = client({ fixed: HUMANODE, base: HUMANODE, tip: 0n });
    const { asked } = await sendThroughWallet(efs);
    expect(asked[0]).toMatchObject({ maxFeePerGas: toHex(HUMANODE), maxPriorityFeePerGas: "0x0" });
  });

  it("a node that doesn't answer the tip: 1 gwei, as a local account signs", async () => {
    const { efs } = client({ fixed: HUMANODE, base: HUMANODE, tip: "error" });
    const { sent, asked } = await sendThroughWallet(efs);
    expect(sent).toMatchObject({ status: "SUBMITTED" });
    expect(asked[0]).toMatchObject({
      maxFeePerGas: toHex(HUMANODE + ONE_GWEI),
      maxPriorityFeePerGas: toHex(ONE_GWEI),
    });
  });

  it("the document's figure differs from the block's: the block's is asked for, and the result says FIXED_FEE_CHANGED", async () => {
    // Above the block's (an upgrade lowered the fee) and below it (an upgrade raised it).
    for (const stated of [4_300_000_000_000_000n, 10_000_000_000_000n]) {
      const { efs } = client({ fixed: stated, base: HUMANODE, tip: 5n });
      const { sent, asked } = await sendThroughWallet(efs);
      expect(asked[0], String(stated)).toMatchObject({
        maxFeePerGas: toHex(HUMANODE + 5n),
        maxPriorityFeePerGas: "0x5",
      });
      expect(sent, String(stated)).toMatchObject({
        status: "SUBMITTED",
        notice: fixedFeeChanged(HUMANODE, stated),
      });
      expect(sent.status === "SUBMITTED" && sent.notice?.detail).toContain(
        stated > HUMANODE ? "below" : "above",
      );
    }
  });

  it("a latest block without a base fee: NOT_SENT, the wallet never asked, the journal untouched", async () => {
    const { efs } = client({ fixed: HUMANODE, base: "none", tip: 7n });
    const { sent, asked, journal, planId } = await sendThroughWallet(efs);
    expect(sent).toMatchObject({ status: "NOT_SENT", reason: { retry: "transient" } });
    expect(sent.status === "NOT_SENT" && sent.reason.detail).toContain("no base fee");
    expect(asked).toHaveLength(0);
    expect(await journal.get(planId)).toBeUndefined();
  });
});

/** 2^256: 65 hex digits, wider than any EVM word. */
const OVER_A_WORD = `0x1${"0".repeat(64)}`;

describe("the fee answers' shapes: only hex quantities count", () => {
  it("a base fee that isn't a hex quantity is no base fee: NOT_SENT, the wallet never asked", async () => {
    for (const raw of ["", "0x", "0xzz", null, 715, OVER_A_WORD]) {
      const { efs } = client({ fixed: HUMANODE, base: { raw }, tip: 7n });
      const { sent, asked, journal, planId } = await sendThroughWallet(efs);
      expect(sent, JSON.stringify(raw)).toMatchObject({
        status: "NOT_SENT",
        reason: { code: "RPC_ERROR", retry: "transient" },
      });
      expect(sent.status === "NOT_SENT" && sent.reason.detail).toContain("no base fee");
      expect(asked).toHaveLength(0);
      expect(await journal.get(planId)).toBeUndefined();
    }
  });

  it("a tip that isn't a hex quantity is no answer: the 1 gwei default", async () => {
    for (const raw of ["0x", null, "", "7", OVER_A_WORD]) {
      const { efs } = client({ fixed: HUMANODE, base: HUMANODE, tip: { raw } });
      const { sent, asked } = await sendThroughWallet(efs);
      expect(sent, JSON.stringify(raw)).toMatchObject({ status: "SUBMITTED" });
      expect(asked[0], JSON.stringify(raw)).toMatchObject({
        maxFeePerGas: toHex(HUMANODE + ONE_GWEI),
        maxPriorityFeePerGas: toHex(ONE_GWEI),
      });
    }
  });

  it("a quantity is at most 64 hex digits, leading zeros included", async () => {
    const { efs } = client({
      fixed: HUMANODE,
      base: HUMANODE,
      tip: { raw: `0x${"0".repeat(63)}7` },
    });
    const { asked } = await sendThroughWallet(efs);
    expect(asked[0]).toMatchObject({
      maxFeePerGas: toHex(HUMANODE + 7n),
      maxPriorityFeePerGas: "0x7",
    });
  });

  it("the fee read fails in transport: NOT_SENT, the wallet never asked, the journal untouched", async () => {
    const { efs } = client({ fixed: HUMANODE, base: HUMANODE, tip: 7n, failFeeRead: true });
    const { sent, asked, journal, planId } = await sendThroughWallet(efs);
    expect(sent).toMatchObject({ status: "NOT_SENT", reason: { retry: "transient" } });
    expect(asked).toHaveLength(0);
    expect(await journal.get(planId)).toBeUndefined();
  });

  it("a malformed base fee on one endpoint: the next endpoint's block is used", async () => {
    // The first endpoint answers honestly but for its latest block's base fee ("").
    const first = {
      label: "empty-base-fee",
      provider: {
        async request({ method, params }: { method: string; params?: unknown }): Promise<unknown> {
          const out = await rpc(method, (params as unknown[] | undefined) ?? []);
          if (
            method === "eth_getBlockByNumber" &&
            (params as unknown[])[0] === "latest" &&
            out !== null &&
            typeof out === "object"
          )
            return { ...out, baseFeePerGas: "" };
          return out;
        },
      },
    };
    const { efs } = client({ fixed: HUMANODE, base: HUMANODE, tip: 7n, first });
    const { sent, asked } = await sendThroughWallet(efs);
    expect(sent).toMatchObject({ status: "SUBMITTED" });
    expect(asked[0]).toMatchObject({
      maxFeePerGas: toHex(HUMANODE + 7n),
      maxPriorityFeePerGas: "0x7",
    });
  });

  it("a local account reads them the same way", async () => {
    const signed: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }[] = [];
    const local: LocalAccountLike = {
      address: ME,
      async signTransaction(tx) {
        signed.push({
          maxFeePerGas: tx.maxFeePerGas,
          maxPriorityFeePerGas: tx.maxPriorityFeePerGas,
        });
        throw new Error("recorded, not signed");
      },
    };
    const sendLocal = async (efs: Efs) => {
      const writer = await createWriter(efs, {
        authorizer: { kind: "local", profile: "direct", account: local },
        journal: memoryJournal(),
      });
      const planned = await writer.planActions(chunkPart(efs));
      if (planned.status !== "PLANNED") throw new Error(planned.status);
      return writer.send(planned.plan);
    };
    // A malformed tip: the default, never a throw.
    await expect(
      sendLocal(client({ fixed: HUMANODE, base: HUMANODE, tip: { raw: "0x" } }).efs),
    ).rejects.toThrow("recorded, not signed");
    expect(signed.at(-1)).toEqual({
      maxFeePerGas: HUMANODE + ONE_GWEI,
      maxPriorityFeePerGas: ONE_GWEI,
    });
    // A malformed base fee on a fixed-fee chain: nothing is signed. The detail is the base fee's, so a NOT_SENT for
    // another reason (no gas estimate is RPC_ERROR too) can't pass for it.
    const noBaseFee = {
      status: "NOT_SENT",
      reason: {
        code: "RPC_ERROR",
        retry: "transient",
        detail: "the latest block carries no base fee",
      },
    };
    const count = signed.length;
    expect(
      await sendLocal(client({ fixed: HUMANODE, base: { raw: "" }, tip: 7n }).efs),
    ).toMatchObject(noBaseFee);
    expect(signed).toHaveLength(count);
    // On a moving-fee chain too: an unreadable base fee is a fault, never 0 (that would sign the tip alone).
    expect(await sendLocal(client({ base: { raw: "" }, tip: 7n }).efs)).toMatchObject(noBaseFee);
    expect(signed).toHaveLength(count);
  });
});

describe("no gas estimate: the wallet is never asked to guess (PM 2026-12-05)", () => {
  it("every endpoint capped: NOT_SENT with rpcGasCap; no wallet request, the journal untouched", async () => {
    const { efs } = client({ estimate: "capped" });
    const { sent, asked, journal, planId } = await sendThroughWallet(efs);
    expect(sent).toMatchObject({
      status: "NOT_SENT",
      reason: { code: "RPC_ERROR", retry: "transient", rpcGasCap: 25_000_000n },
    });
    expect(asked).toEqual([]);
    expect(await journal.get(planId)).toBeUndefined();
  });
});

describe("any other chain: the wallet picks its own fees", () => {
  it("the request carries no fee fields, whatever the endpoint reports", async () => {
    const { efs } = client({ base: HUMANODE, tip: 7n });
    expect(efs.deployment.chain?.fixedBaseFee).toBeUndefined();
    const { sent, asked } = await sendThroughWallet(efs);
    expect(sent).toMatchObject({ status: "SUBMITTED" });
    expect(sent.status === "SUBMITTED" && sent.notice).toBeUndefined();
    expect(Object.keys(asked[0] ?? {}).sort()).toEqual(["data", "from", "gas", "to"]);
  });
});
