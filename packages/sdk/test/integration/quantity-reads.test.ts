// SPDX-License-Identifier: MIT
// A number a send or a plan signs is read only from a JSON-RPC quantity (quantityOf, src/core/hex.ts; review
// follow-up, 2026-12-04): "0x" and one to 64 hex digits. The account's pending nonce (a local account's send), the
// node's gas estimate, and the basis block's timestamp (the planner's deadline) used to go through BigInt as given:
// "" became 0 (a local account signed nonce 0, the node answered "nonce too low", and the send was filed AMBIGUOUS as
// if a node had seen it; a deadline in 1970), a decimal "12" became 12, and "0x" or null threw out of the endpoint
// pool, so the call threw instead of answering. Each is now an endpoint fault (RPC_ERROR, transient), tried on the
// next endpoint. Each endpoint here is the fixture behind an EIP-1193 provider that rewrites one method's answer.
// Account 115 of anvil's public development mnemonic; nothing here is sent.
import { readFileSync } from "node:fs";
import { keccak256, toHex } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { createWriter, memoryJournal } from "../../src/actions/index.ts";
import type { LocalAccountLike } from "../../src/actions/send.ts";
import { createEfs, type Efs } from "../../src/client.ts";
import { encode } from "../../src/content/codec.ts";
import { type Hex, ZERO_WORD } from "../../src/core/hex.ts";
import { ACTION } from "../../src/generated/constants.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8"));
const MNEMONIC = "test test test test test test test test test test test junk";
const ME = mnemonicToAccount(MNEMONIC, { addressIndex: 115 }).address.toLowerCase() as Hex;
const NONCE = 5n; // set on the fixture, so a misread 0 is never right by chance

/** Answers that aren't JSON-RPC quantities: empty, no digits, null, not hex, decimal, wider than a word (2^256). */
const MALFORMED: unknown[] = ["", "0x", null, "0xzz", "12", `0x1${"0".repeat(64)}`];

async function rpc(method: string, params: unknown[] = []): Promise<unknown> {
  const res = await fetch(fixture.rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const j = (await res.json()) as {
    result?: unknown;
    error?: { code: number; message: string; data?: unknown };
  };
  if (j.error)
    throw Object.assign(new Error(j.error.message), { code: j.error.code, data: j.error.data });
  return j.result;
}

beforeAll(async () => {
  await rpc("anvil_setBalance", [ME, toHex(10n ** 24n)]);
  await rpc("anvil_setNonce", [ME, toHex(NONCE)]);
});

/** The fixture behind an EIP-1193 provider whose answers to `method` pass through `edit`. */
function liar(method: string, edit: (result: unknown) => unknown) {
  return {
    label: `liar-${method}`,
    provider: {
      async request({ method: m, params }: { method: string; params?: unknown }): Promise<unknown> {
        const out = await rpc(m, (params as unknown[] | undefined) ?? []);
        return m === method ? edit(out) : out;
      },
    },
  };
}

/** A client on `liar` alone, or with the honest fixture after it. */
const on = (l: ReturnType<typeof liar>, honestNext = false) =>
  createEfs({ rpcs: honestNext ? [l, fixture.rpcUrl] : [l], deployment });

let seed = 0;
function chunkPart(e: Efs) {
  const b = encode.chunk(new Uint8Array(72).fill(++seed).map((x, i) => x ^ (i * 11)));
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
    effects: [{ code: "test.quantity-reads", args: {} }],
  };
}

/** A local account that records what it is asked to sign, and signs nothing. */
function recorder() {
  const asked: { nonce: number; gas: bigint }[] = [];
  const account: LocalAccountLike = {
    address: ME,
    async signTransaction(tx) {
      asked.push({ nonce: tx.nonce, gas: tx.gas });
      throw new Error("recorded, not signed");
    },
  };
  return { asked, account };
}

/** Plan one publication on the honest fixture, then send it through `efs` as a recording local account. */
async function sendLocal(efs: Efs) {
  const r = recorder();
  const journal = memoryJournal();
  const planner = await createWriter(createEfs({ rpcs: [fixture.rpcUrl], deployment }), {
    authorizer: { kind: "local", profile: "direct", account: r.account },
    journal,
  });
  const planned = await planner.planActions(chunkPart(efs));
  if (planned.status !== "PLANNED") throw new Error(planned.status);
  const writer = await createWriter(efs, {
    authorizer: { kind: "local", profile: "direct", account: r.account },
    journal,
  });
  const sent = await writer.send(planned.plan).catch((e: Error) => e.message);
  return { sent, asked: r.asked, attempt: await journal.get(planned.plan.id) };
}

describe("the account's pending nonce (a local account's send)", () => {
  it("not a quantity: NOT_SENT, an endpoint fault; nothing signed, the journal untouched", async () => {
    for (const raw of [...MALFORMED, toHex(2n ** 53n)]) {
      const { sent, asked, attempt } = await sendLocal(
        on(liar("eth_getTransactionCount", () => raw)),
      );
      expect(sent, JSON.stringify(raw)).toMatchObject({
        status: "NOT_SENT",
        reason: {
          code: "RPC_ERROR",
          retry: "transient",
          detail: "the account's pending nonce is not a quantity",
        },
      });
      expect(asked, JSON.stringify(raw)).toEqual([]);
      expect(attempt, JSON.stringify(raw)).toBeUndefined();
    }
  });

  it("the next endpoint's nonce is the one signed", async () => {
    const { sent, asked } = await sendLocal(
      on(
        liar("eth_getTransactionCount", () => ""),
        true,
      ),
    );
    expect(sent).toBe("recorded, not signed");
    expect(asked.map((a) => a.nonce)).toEqual([Number(NONCE)]);
  });
});

describe("the node's gas estimate", () => {
  it("not a quantity: no estimate (a local account's send is NOT_SENT, naming why); never a throw", async () => {
    for (const raw of MALFORMED) {
      const { sent, asked, attempt } = await sendLocal(on(liar("eth_estimateGas", () => raw)));
      expect(sent, JSON.stringify(raw)).toMatchObject({
        status: "NOT_SENT",
        // the endpoint's own refusal rides in the detail: a bare "no gas estimate" hid what the node said
        reason: {
          code: "RPC_ERROR",
          retry: "transient",
          detail: "no gas estimate: eth_estimateGas answered no quantity",
        },
      });
      expect(asked, JSON.stringify(raw)).toEqual([]);
      expect(attempt, JSON.stringify(raw)).toBeUndefined();
    }
  });

  // publicnode's refusal shape, probed read-only on live Sepolia (2026-12-05): its own --rpc.gascap, no revert data.
  // Sepolia's is 50M under a 199M block; the fixture's block gas limit is 30M, so its endpoint cap here is 25M (a
  // number at or over the block gas limit is the chain's own ceiling, never an endpoint's).
  const gasCap = () => {
    throw Object.assign(new Error("out of gas: gas required exceeds: 25000000"), { code: -32003 });
  };

  it("an endpoint's own gas cap fails over: the next endpoint's estimate sets the limit", async () => {
    const { sent, asked } = await sendLocal(on(liar("eth_estimateGas", gasCap), true));
    expect(sent).toBe("recorded, not signed");
    expect(asked[0]?.gas).toBeGreaterThan(21_000n);
  });

  it("every endpoint capped: NOT_SENT with rpcGasCap, the capped endpoint named; nothing signed", async () => {
    const { sent, asked, attempt } = await sendLocal(on(liar("eth_estimateGas", gasCap)));
    expect(sent).toMatchObject({
      status: "NOT_SENT",
      reason: {
        code: "RPC_ERROR",
        retry: "transient",
        rpcGasCap: 25_000_000n,
        detail: "no gas estimate: liar-eth_estimateGas caps eth_estimateGas at 25000000 gas",
      },
    });
    expect(asked).toEqual([]);
    expect(attempt).toBeUndefined();
  });

  it("no estimate: the review shows no gas limit (null), never a guess", async () => {
    const r = recorder();
    const journal = memoryJournal();
    const planner = await createWriter(createEfs({ rpcs: [fixture.rpcUrl], deployment }), {
      authorizer: { kind: "local", profile: "direct", account: r.account },
      journal,
    });
    const lying = on(liar("eth_estimateGas", () => ""));
    const planned = await planner.planActions(chunkPart(lying));
    if (planned.status !== "PLANNED") throw new Error(planned.status);
    const writer = await createWriter(lying, {
      authorizer: { kind: "local", profile: "direct", account: r.account },
      journal,
    });
    const review = await writer.review(planned.plan);
    expect(review.gas).toMatchObject({ estimate: null, limit: null });
  });

  it("the next endpoint's estimate sets the limit", async () => {
    const { sent, asked } = await sendLocal(
      on(
        liar("eth_estimateGas", () => ""),
        true,
      ),
    );
    expect(sent).toBe("recorded, not signed");
    expect(asked).toHaveLength(1);
    expect(asked[0]?.gas).toBeGreaterThan(21_000n);
  });
});

describe("the basis block's timestamp (the plan's deadline)", () => {
  const withTimestamp = (raw: unknown) =>
    liar("eth_getBlockByHash", (b) =>
      b !== null && typeof b === "object" ? { ...b, timestamp: raw } : b,
    );
  const plan = async (efs: Efs) => {
    const w = await createWriter(efs, {
      authorizer: { kind: "local", profile: "direct", account: recorder().account },
      journal: memoryJournal(),
    });
    return w.planActions(chunkPart(efs)).catch((e: Error) => e.message);
  };

  it("not a quantity: UNKNOWN, an endpoint fault; never a deadline from 1970", async () => {
    for (const raw of MALFORMED) {
      const r = await plan(on(withTimestamp(raw)));
      expect(r, JSON.stringify(raw)).toMatchObject({
        status: "UNKNOWN",
        reason: {
          code: "RPC_ERROR",
          retry: "transient",
          detail: "the basis block carries no timestamp",
        },
      });
    }
  });

  it("the next endpoint's timestamp sets the deadline", async () => {
    const r = await plan(on(withTimestamp(""), true));
    expect(r).toMatchObject({ status: "PLANNED" });
    const now = BigInt(Math.floor(Date.now() / 1000));
    const deadline = typeof r === "object" && r.status === "PLANNED" ? r.plan.deadline : 0n;
    expect(deadline).toBeGreaterThan(now);
  });
});
