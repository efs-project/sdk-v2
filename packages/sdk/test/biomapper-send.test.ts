// SPDX-License-Identifier: MIT
// sendVote and sendTestAllow (PM follow-up from #49), pinned result by result before they share one send: the wallet
// asked its chain and account, the call sent, the receipt read on the plan's chain until `waitMs` runs out. No chain
// here: a fake endpoint answers the receipt reads, a fake wallet the rest. The same calls run on the fixture chain in
// test/integration/biomapper-*.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createEfs } from "../src/client.ts";
import type { Address, Hex } from "../src/core/hex.ts";
import { sendTestAllow, type TestAllowPlan } from "../src/integrations/biomapper/testing/allow.ts";
import { sendVote, type VotePlan } from "../src/integrations/biomapper/vote.ts";

const VOTER = "0x1111111111111111111111111111111111111111" as Address;
const OTHER = "0x2222222222222222222222222222222222222222" as Address;
const TO = "0x00000000000000000000000000000000000c0de0" as Address;
const TX = `0x${"d".repeat(64)}` as Hex;
const MINED = { status: "0x1", blockNumber: "0x11", gasUsed: "0xa000" };
const FAILED = { status: "0x0", blockNumber: "0x12", gasUsed: "0xb000" };

type Answer = object | null | "error";

/** An Efs on chain 31337 whose one endpoint answers receipt reads from `receipts` in turn (the last one repeats). */
function endpoint(receipts: Answer[] = [MINED]) {
  const deployment = {
    ...JSON.parse(
      readFileSync(join(import.meta.dirname, "../fixtures/rpc/deployment.json"), "utf8"),
    ),
    chainId: 31337,
  };
  const reads: unknown[][] = [];
  const answer = (m: { id: number; method: string; params: unknown[] }) => {
    const ok = (result: unknown) => ({ jsonrpc: "2.0", id: m.id, result });
    const no = { jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "unavailable" } };
    if (m.method === "eth_chainId") return ok("0x7a69");
    if (m.method === "eth_getTransactionReceipt") {
      reads.push(m.params);
      const a = receipts[Math.min(reads.length - 1, receipts.length - 1)];
      return a === "error" ? no : ok(a);
    }
    return no;
  };
  const fetch = async (_url: string, init: { body?: string }) => {
    const body = JSON.parse(init.body ?? "null");
    const out = Array.isArray(body) ? body.map(answer) : answer(body);
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      text: async () => JSON.stringify(out),
      json: async () => out,
      arrayBuffer: async () => new TextEncoder().encode(JSON.stringify(out)).buffer,
    };
  };
  return {
    efs: createEfs({ rpcs: ["http://127.0.0.1:9/"], deployment, fetch: fetch as never }),
    reads,
  };
}

/** An EIP-1193 wallet on `chainId` for `account`. `send` answers eth_sendTransaction: a value, or an error thrown. */
function wallet(
  o: { account?: Address; chainId?: number; send?: () => unknown; accounts?: () => unknown } = {},
) {
  const asked: string[] = [];
  const sent: unknown[] = [];
  return {
    asked,
    sent,
    request: async ({ method, params }: { method: string; params?: unknown }) => {
      asked.push(method);
      if (method === "eth_chainId") return `0x${(o.chainId ?? 31337).toString(16)}`;
      if (method === "eth_accounts") return o.accounts ? o.accounts() : [o.account ?? VOTER];
      if (method === "eth_sendTransaction") {
        sent.push(params);
        return o.send ? o.send() : TX.toUpperCase().replace("0X", "0x");
      }
      throw new Error(method);
    },
  };
}

const fields = {
  chainId: 31337,
  account: VOTER,
  to: TO,
  data: "0xabcdef01" as Hex,
  gas: 0xd200n,
  maxFeePerGas: 3_000_000_000n,
  maxPriorityFeePerGas: 1_000_000_000n,
};
const votePlan: VotePlan = {
  kind: "biomapper.vote",
  action: "vote",
  ...fields,
  pollId: `0x${"a".repeat(64)}` as Hex,
  choice: 1,
};
const allowPlan: TestAllowPlan = {
  kind: "biomapper.testAllow",
  ...fields,
  allows: VOTER,
  scope: `0x${"e".repeat(64)}` as Hex,
};
const rejected = () => {
  throw Object.assign(new Error("User rejected the request."), { code: 4001 });
};
const hungUp = () => {
  throw new Error("socket hang up");
};

// The two public sends, pinned result by result: the same outcomes under their own kind, nothing added or dropped.
const callers = [
  {
    name: "sendVote",
    kind: "biomapper.voteSend",
    send: (efs: ReturnType<typeof endpoint>["efs"], w: ReturnType<typeof wallet>, o = {}) =>
      sendVote(efs, w, votePlan, o),
    misuse: (efs: ReturnType<typeof endpoint>["efs"]) =>
      sendVote(efs, wallet(), allowPlan as never),
    words: "plan must be a planned vote (planVote or planRetract)",
    other: (efs: ReturnType<typeof endpoint>["efs"]) =>
      sendVote(efs, wallet(), { ...votePlan, chainId: 5 }),
  },
  {
    name: "sendTestAllow",
    kind: "biomapper.testAllowSend",
    send: (efs: ReturnType<typeof endpoint>["efs"], w: ReturnType<typeof wallet>, o = {}) =>
      sendTestAllow(efs, w, allowPlan, o),
    misuse: (efs: ReturnType<typeof endpoint>["efs"]) =>
      sendTestAllow(efs, wallet(), votePlan as never),
    words: "sendTestAllow: plan must be a planned allow (planTestAllow)",
    other: (efs: ReturnType<typeof endpoint>["efs"]) =>
      sendTestAllow(efs, wallet(), { ...allowPlan, chainId: 5 }),
  },
] as const;

describe.each(callers)("$name: the shared send under its own kind", (c) => {
  it("COMMITTED, REVERTED and SUBMITTED, exactly", async () => {
    expect(await c.send(endpoint([MINED]).efs, wallet(), { pollMs: 1 })).toEqual({
      kind: c.kind,
      status: "COMMITTED",
      txHash: TX,
      blockNumber: 0x11n,
      gasUsed: 0xa000n,
    });
    expect(await c.send(endpoint([FAILED]).efs, wallet(), { pollMs: 1 })).toEqual({
      kind: c.kind,
      status: "REVERTED",
      txHash: TX,
      blockNumber: 0x12n,
    });
    expect(await c.send(endpoint([null]).efs, wallet(), { pollMs: 1, waitMs: 5 })).toEqual({
      kind: c.kind,
      status: "SUBMITTED",
      txHash: TX,
    });
  });

  it("AMBIGUOUS and NOT_SENT, exactly", async () => {
    const { efs } = endpoint();
    expect(await c.send(efs, wallet({ send: hungUp }))).toEqual({
      kind: c.kind,
      status: "AMBIGUOUS",
      reason: expect.objectContaining({ code: "RESPONSE_LOST" }),
    });
    expect(await c.send(efs, wallet({ send: () => "0x12" }))).toEqual({
      kind: c.kind,
      status: "AMBIGUOUS",
      reason: expect.objectContaining({ code: "RPC_ERROR" }),
    });
    expect(await c.send(efs, wallet({ send: rejected }))).toEqual({
      kind: c.kind,
      status: "NOT_SENT",
      reason: expect.objectContaining({ code: "USER_REJECTED" }),
    });
    expect(await c.send(efs, wallet({ account: OTHER }))).toEqual({
      kind: c.kind,
      status: "NOT_SENT",
      reason: expect.objectContaining({ code: "WALLET_MISMATCH" }),
    });
  });

  it("MISUSE for another plan, and for another chain without a reader, in its own words", async () => {
    const { efs } = endpoint();
    await expect(c.misuse(efs)).rejects.toMatchObject({ code: "MISUSE", message: c.words });
    await expect(c.other(efs)).rejects.toMatchObject({
      code: "MISUSE",
      message: expect.stringContaining(`${c.name}: the poll is counted on chain 5`),
    });
  });
});
