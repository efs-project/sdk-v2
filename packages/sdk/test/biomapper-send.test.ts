// SPDX-License-Identifier: MIT
// One plain call sent through the app's wallet (PM follow-up from #49): sendVote and sendTestAllow share
// integrations/biomapper/send.ts, which asks the wallet its chain and account, sends, and reads the receipt on the
// plan's chain until `waitMs` runs out. COMMITTED and REVERTED from a receipt, SUBMITTED with none in the wait,
// AMBIGUOUS when the wallet may have sent it, NOT_SENT when it surely did not. No chain here: a fake endpoint answers
// the receipt reads, a fake wallet the rest. The same calls run on the fixture chain in test/integration/biomapper-*.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createEfs } from "../src/client.ts";
import { type Address, type Hex, ZERO_WORD } from "../src/core/hex.ts";
import { sendPlainCall } from "../src/integrations/biomapper/send.ts";
import { sendTestAllow, type TestAllowPlan } from "../src/integrations/biomapper/testing/allow.ts";
import { sendVote, type VotePlan } from "../src/integrations/biomapper/vote.ts";

const VOTER = "0x11111111111111111111111111111111111111aa" as Address;
const OTHER = "0x2222222222222222222222222222222222222222" as Address;
const TO = "0x00000000000000000000000000000000000c0de0" as Address;
const TX = `0x${"d".repeat(64)}` as Hex;
const BLOCK = `0x${"b".repeat(64)}`;
const NEXT = `0x${"c".repeat(64)}`;
const MINED = {
  transactionHash: `0x${"D".repeat(64)}`,
  from: VOTER.replace("aa", "AA"),
  to: TO.replace("c0de", "C0DE"),
  blockHash: `0x${"B".repeat(64)}`,
  status: "0x1",
  blockNumber: "0x11",
  gasUsed: "0xa000",
};
const FAILED = { ...MINED, blockHash: NEXT, status: "0x0", blockNumber: "0x12", gasUsed: "0xb000" };

/** A receipt read's answer: a result, a JSON-RPC error, a fetch that throws (network), or one that never answers. */
type Answer = object | null | "error" | "network" | "hang";

/**
 * An Efs on chain 31337 whose one endpoint answers receipt reads from `receipts` in turn (the last one repeats).
 * `onRead` runs at each receipt read, before it is answered (the read's number, from 1). `client` is passed on to
 * createEfs (an onRequest observer, a read timeout).
 */
function endpoint(
  receipts: Answer[] = [MINED],
  onRead?: (n: number) => void,
  client: { onRequest?: (e: { methods: string[] }) => void; timeoutMs?: number } = {},
) {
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
      onRead?.(reads.length);
      const a = receipts[Math.min(reads.length - 1, receipts.length - 1)];
      return a === "error" ? no : a === "network" || a === "hang" ? a : ok(a);
    }
    return no;
  };
  const fetch = async (_url: string, init: { body?: string }) => {
    const body = JSON.parse(init.body ?? "null");
    const out = Array.isArray(body) ? body.map(answer) : answer(body);
    if (out === "network") throw new TypeError("fetch failed");
    if (out === "hang") return new Promise<never>(() => {});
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
    efs: createEfs({
      rpcs: ["http://127.0.0.1:9/"],
      deployment,
      fetch: fetch as never,
      ...(client as object),
    }),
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

describe("sendVote: the per-attempt submission notice", () => {
  it("gives the original observer the normalized hash once, before the first receipt read", async () => {
    const events: string[] = [];
    const { efs } = endpoint([null, FAILED], () => events.push("read"));
    const opts = { pollMs: 1, onSubmitted: (hash: Hex) => events.push(hash) };
    const sending = sendVote(efs, wallet(), votePlan, opts);
    opts.onSubmitted = () => events.push("replacement");
    expect(await sending).toMatchObject({ status: "REVERTED", txHash: TX });
    expect(events).toEqual([TX, "read", "read"]);
  });

  it("reports the hash even if the caller aborts while the wallet is sending", async () => {
    const { efs, reads } = endpoint();
    const ac = new AbortController();
    const w = wallet({
      send: () => {
        ac.abort();
        return TX;
      },
    });
    const seen: Hex[] = [];
    const result = await sendVote(efs, w, votePlan, {
      signal: ac.signal,
      onSubmitted: (hash) => seen.push(hash),
    });
    expect(seen).toEqual([TX]);
    expect(reads).toEqual([]);
    expect(result).toEqual({ kind: "biomapper.voteSend", status: "SUBMITTED", txHash: TX });
  });

  it.each([
    ["throws", hungUp],
    ["rejects", async () => hungUp()],
    ["never settles", () => new Promise<never>(() => {})],
  ] as const)("still settles without retrying when the observer %s", async (_, fail) => {
    const { efs } = endpoint();
    const w = wallet();
    const seen: Hex[] = [];
    const result = await sendVote(efs, w, votePlan, {
      onSubmitted: (hash) => {
        seen.push(hash);
        return fail();
      },
    });
    expect(seen).toEqual([TX]);
    expect(w.sent).toHaveLength(1);
    expect(result).toMatchObject({ status: "COMMITTED", txHash: TX });
  });

  it("does not report a missing or invalid hash, a failed send, or a test allow", async () => {
    const { efs } = endpoint();
    const seen: Hex[] = [];
    const opts = { pollMs: 1, onSubmitted: (hash: Hex) => seen.push(hash) };
    for (const send of [() => undefined, () => "0x1234", hungUp, rejected]) {
      await sendVote(efs, wallet({ send }), votePlan, opts);
    }
    await sendTestAllow(efs, wallet(), allowPlan, opts);
    expect(seen).toEqual([]);
  });

  it.each([
    ["an array", [TX]],
    ["an object", { toString: () => TX }],
  ] as const)("never converts %s into a transaction hash", async (_, reply) => {
    const { efs, reads } = endpoint();
    const seen: Hex[] = [];
    const result = await sendVote(efs, wallet({ send: () => reply }), votePlan, {
      onSubmitted: (hash) => seen.push(hash),
    });
    expect(result).toEqual({
      kind: "biomapper.voteSend",
      status: "AMBIGUOUS",
      reason: expect.objectContaining({ code: "RPC_ERROR" }),
    });
    expect(seen).toEqual([]);
    expect(reads).toEqual([]);
  });

  it.each([undefined, "0x1234", [TX], ZERO_WORD])(
    "vote and TEST allow both require reconciliation for unusable wallet reply %j",
    async (reply) => {
      const { efs, reads } = endpoint();
      const seen: Hex[] = [];
      const w = wallet({ send: () => reply });
      const opts = { waitMs: 0, onSubmitted: (hash: Hex) => seen.push(hash) };
      for (const result of [
        await sendVote(efs, w, votePlan, opts),
        await sendTestAllow(efs, w, allowPlan, opts),
      ]) {
        expect(result).toMatchObject({
          status: "AMBIGUOUS",
          reason: { code: "RPC_ERROR", retry: "after-reconcile" },
        });
        expect(result).not.toHaveProperty("txHash");
      }
      expect(seen).toEqual([]);
      expect(reads).toEqual([]);
      expect(w.sent).toHaveLength(2); // one wallet request per explicit action, no implicit resend
    },
  );
});

describe("sendPlainCall: the one send both biomapper calls share", () => {
  it("keeps the hash if an untyped caller omitted the destination and the wallet still sent", async () => {
    const { efs } = endpoint();
    const plan = { ...votePlan, to: undefined } as unknown as VotePlan;
    expect(await sendVote(efs, wallet(), plan)).toMatchObject({
      status: "AMBIGUOUS",
      txHash: TX,
      reason: { code: "RPC_ERROR", retry: "after-reconcile" },
    });
  });

  it("sendVote keeps the reviewed destination, data and fees across wallet checks", async () => {
    const { efs } = endpoint();
    const w = wallet();
    const plan = { ...votePlan };
    const sending = sendVote(efs, w, plan);
    plan.account = OTHER;
    plan.to = VOTER;
    plan.data = "0x";
    plan.gas = 1n;
    plan.maxFeePerGas = 2n;
    plan.maxPriorityFeePerGas = 1n;
    expect(await sending).toMatchObject({ status: "COMMITTED" });
    expect(w.sent).toMatchObject([
      [
        {
          from: VOTER,
          to: TO,
          data: "0xabcdef01",
          gas: "0xd200",
          maxFeePerGas: "0xb2d05e00",
          maxPriorityFeePerGas: "0x3b9aca00",
        },
      ],
    ]);
  });

  it("COMMITTED: the receipt's block and gas, the hash lowercased; the wallet asked for exactly the plan's call", async () => {
    const { efs, reads } = endpoint([MINED]);
    const w = wallet();
    expect(await sendPlainCall(efs, w, fields, "sendX", { pollMs: 1 })).toEqual({
      status: "COMMITTED",
      txHash: TX,
      blockNumber: 0x11n,
      blockHash: BLOCK,
      gasUsed: 0xa000n,
    });
    expect(w.asked).toEqual(["eth_chainId", "eth_accounts", "eth_sendTransaction"]);
    expect(w.sent).toEqual([
      [
        {
          from: VOTER,
          to: TO,
          data: "0xabcdef01",
          value: "0x0",
          gas: "0xd200",
          maxFeePerGas: "0xb2d05e00",
          maxPriorityFeePerGas: "0x3b9aca00",
        },
      ],
    ]);
    expect(reads).toEqual([[TX]]);
  });

  it("REVERTED: a receipt whose status is 0x0, with its block and no gas", async () => {
    const { efs } = endpoint([FAILED]);
    expect(await sendPlainCall(efs, wallet(), fields, "sendX", { pollMs: 1 })).toEqual({
      status: "REVERTED",
      txHash: TX,
      blockNumber: 0x12n,
      blockHash: NEXT,
    });
  });

  it("waits through reads with no receipt and failed reads, then takes the receipt that comes", async () => {
    const { efs, reads } = endpoint([null, "error", null, FAILED]);
    expect(
      await sendPlainCall(efs, wallet(), fields, "sendX", { pollMs: 1, waitMs: 10_000 }),
    ).toEqual({ status: "REVERTED", txHash: TX, blockNumber: 0x12n, blockHash: NEXT });
    expect(reads).toHaveLength(4);
  });

  it("SUBMITTED: no receipt within waitMs, whether the reads answer none or fail", async () => {
    for (const none of [null, "error"] as const) {
      const { efs, reads } = endpoint([none]);
      expect(
        await sendPlainCall(efs, wallet(), fields, "sendX", { pollMs: 5, waitMs: 30 }),
      ).toEqual({ status: "SUBMITTED", txHash: TX });
      expect(reads.length).toBeGreaterThan(1);
    }
    const { efs, reads } = endpoint([null]);
    expect(await sendPlainCall(efs, wallet(), fields, "sendX", { waitMs: 0 })).toEqual({
      status: "SUBMITTED",
      txHash: TX,
    });
    expect(reads).toHaveLength(1);
  });

  it("AMBIGUOUS: the wallet's send failed without saying it was refused, or answered no hash; no receipt is read", async () => {
    const lost = endpoint();
    expect(
      await sendPlainCall(lost.efs, wallet({ send: hungUp }), fields, "sendX", { pollMs: 1 }),
    ).toEqual({
      status: "AMBIGUOUS",
      reason: expect.objectContaining({ code: "RESPONSE_LOST", detail: "socket hang up" }),
    });
    expect(lost.reads).toEqual([]);
    for (const answer of ["0x1234", undefined, `0x${"g".repeat(64)}`]) {
      const odd = endpoint();
      expect(await sendPlainCall(odd.efs, wallet({ send: () => answer }), fields, "sendX")).toEqual(
        {
          status: "AMBIGUOUS",
          reason: expect.objectContaining({
            code: "RPC_ERROR",
            detail: "the wallet answered no transaction hash",
          }),
        },
      );
      expect(odd.reads).toEqual([]);
    }
  });

  it("NOT_SENT: refused by the user, a wallet on another chain or account (asked nothing), or one that can't say", async () => {
    const { efs, reads } = endpoint();
    expect(await sendPlainCall(efs, wallet({ send: rejected }), fields, "sendX")).toEqual({
      status: "NOT_SENT",
      reason: expect.objectContaining({ code: "USER_REJECTED" }),
    });
    for (const w of [wallet({ account: OTHER }), wallet({ chainId: 5 })]) {
      expect(await sendPlainCall(efs, w, fields, "sendX")).toEqual({
        status: "NOT_SENT",
        reason: expect.objectContaining({ code: "WALLET_MISMATCH" }),
      });
      expect(w.sent).toEqual([]);
    }
    const mute = wallet({ accounts: hungUp });
    expect(await sendPlainCall(efs, mute, fields, "sendX")).toEqual({
      status: "NOT_SENT",
      reason: expect.objectContaining({
        code: "RPC_UNAVAILABLE",
        detail: "the wallet did not say its chain and account: socket hang up",
      }),
    });
    expect(mute.sent).toEqual([]);
    expect(reads).toEqual([]);
  });

  it("a plan for another chain without a reader for it: MISUSE naming the entry, the wallet asked nothing", async () => {
    const { efs } = endpoint();
    const w = wallet({ chainId: 5 });
    await expect(
      sendPlainCall(efs, w, { ...fields, chainId: 5 }, "sendX", {}),
    ).rejects.toMatchObject({ code: "MISUSE", message: expect.stringContaining("sendX:") });
    expect(w.asked).toEqual([]);
  });
});

describe("sendPlainCall: an abort once the wallet has answered a hash is SUBMITTED with that hash", () => {
  it("aborted while the wallet sends: SUBMITTED with the hash, no exception, no receipt read", async () => {
    const { efs, reads } = endpoint([MINED]);
    const ac = new AbortController();
    const w = wallet({
      send: () => {
        ac.abort();
        return TX;
      },
    });
    expect(await sendPlainCall(efs, w, fields, "sendX", { signal: ac.signal, pollMs: 1 })).toEqual({
      status: "SUBMITTED",
      txHash: TX,
    });
    expect(w.sent).toHaveLength(1);
    expect(reads).toEqual([]);
  });

  it("aborted during a receipt read: SUBMITTED with the hash, no exception", async () => {
    const ac = new AbortController();
    const { efs, reads } = endpoint([null], () => ac.abort());
    expect(
      await sendPlainCall(efs, wallet(), fields, "sendX", { signal: ac.signal, pollMs: 1 }),
    ).toEqual({ status: "SUBMITTED", txHash: TX });
    expect(reads).toHaveLength(1);
  });

  it("aborted during the wait between reads: ends the wait at once, SUBMITTED with the hash", async () => {
    const ac = new AbortController();
    const { efs, reads } = endpoint([null], () => setTimeout(() => ac.abort(), 20));
    const started = Date.now();
    expect(
      await sendPlainCall(efs, wallet(), fields, "sendX", {
        signal: ac.signal,
        pollMs: 60_000,
        waitMs: 120_000,
      }),
    ).toEqual({ status: "SUBMITTED", txHash: TX });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(reads).toHaveLength(1);
  });

  it("aborted before the wallet is asked: the wallet is still asked and sends (as before), then SUBMITTED with the hash", async () => {
    const { efs, reads } = endpoint([MINED]);
    const ac = new AbortController();
    ac.abort();
    const w = wallet();
    expect(await sendPlainCall(efs, w, fields, "sendX", { signal: ac.signal, pollMs: 1 })).toEqual({
      status: "SUBMITTED",
      txHash: TX,
    });
    expect(w.asked).toEqual(["eth_chainId", "eth_accounts", "eth_sendTransaction"]);
    expect(reads).toEqual([]);
  });

  it("aborted, then the wallet refuses: NOT_SENT as before", async () => {
    const ac = new AbortController();
    ac.abort();
    expect(
      await sendPlainCall(endpoint().efs, wallet({ send: rejected }), fields, "sendX", {
        signal: ac.signal,
      }),
    ).toEqual({ status: "NOT_SENT", reason: expect.objectContaining({ code: "USER_REJECTED" }) });
  });
});

describe("sendPlainCall: a mined receipt without a valid status is AMBIGUOUS with the hash, never REVERTED", () => {
  it.each([
    ["no status", { ...MINED, status: undefined }],
    ["a null status", { ...MINED, status: null }],
    ["a status neither 0x0 nor 0x1", { ...MINED, status: "0x2" }],
  ])("%s", async (_name, receipt) => {
    const { efs, reads } = endpoint([receipt]);
    expect(await sendPlainCall(efs, wallet(), fields, "sendX", { pollMs: 1 })).toEqual({
      status: "AMBIGUOUS",
      txHash: TX,
      reason: {
        code: "RPC_ERROR",
        retry: "after-reconcile",
        detail: `the receipt for ${TX} has no status: check before sending again`,
      },
    });
    expect(reads).toHaveLength(1);
  });
});

describe("sendPlainCall: a receipt without a block number is not mined yet: the wait goes on, never block 0", () => {
  it.each([
    ["a null block number", { status: "0x1", blockNumber: null, gasUsed: "0xa000" }],
    ["no block number", { status: "0x0" }],
    ["a null block number and no status", { blockNumber: null }],
  ])("%s, then the mined receipt: its outcome", async (_name, pending) => {
    const { efs, reads } = endpoint([pending, pending, MINED]);
    expect(
      await sendPlainCall(efs, wallet(), fields, "sendX", { pollMs: 1, waitMs: 10_000 }),
    ).toEqual({
      status: "COMMITTED",
      txHash: TX,
      blockNumber: 0x11n,
      blockHash: BLOCK,
      gasUsed: 0xa000n,
    });
    expect(reads).toHaveLength(3);
  });

  it("and never mined in the wait: SUBMITTED with the hash", async () => {
    const { efs, reads } = endpoint([{ status: "0x0", blockNumber: null }]);
    expect(await sendPlainCall(efs, wallet(), fields, "sendX", { pollMs: 5, waitMs: 30 })).toEqual({
      status: "SUBMITTED",
      txHash: TX,
    });
    expect(reads.length).toBeGreaterThan(1);
  });
});

describe("sendPlainCall: once the wallet has answered a hash, any failure of the receipt reads keeps it", () => {
  it("a network error on every read: the wait runs out, SUBMITTED with the hash", async () => {
    const { efs, reads } = endpoint(["network"]);
    expect(await sendPlainCall(efs, wallet(), fields, "sendX", { pollMs: 5, waitMs: 30 })).toEqual({
      status: "SUBMITTED",
      txHash: TX,
    });
    expect(reads.length).toBeGreaterThan(1);
  });

  it("a read that times out: SUBMITTED with the hash", async () => {
    const { efs, reads } = endpoint(["hang"], undefined, { timeoutMs: 20 });
    expect(await sendPlainCall(efs, wallet(), fields, "sendX", { pollMs: 1, waitMs: 30 })).toEqual({
      status: "SUBMITTED",
      txHash: TX,
    });
    expect(reads.length).toBeGreaterThan(0);
  });

  it("a read that throws (here the app's request observer): SUBMITTED with the hash at once, no exception", async () => {
    const onRequest = (e: { methods: string[] }) => {
      if (e.methods.includes("eth_getTransactionReceipt")) throw new Error("observer broke");
    };
    const { efs, reads } = endpoint([MINED], undefined, { onRequest });
    const started = Date.now();
    expect(
      await sendPlainCall(efs, wallet(), fields, "sendX", { pollMs: 60_000, waitMs: 120_000 }),
    ).toEqual({ status: "SUBMITTED", txHash: TX });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(reads).toEqual([]);
  });
});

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
  it.each([
    ["another reverted transaction", { ...FAILED, transactionHash: `0x${"e".repeat(64)}` }],
    ["another successful transaction", { ...MINED, transactionHash: `0x${"e".repeat(64)}` }],
    ["no transaction hash", { ...MINED, transactionHash: undefined }],
    ["non-string transaction hash", { ...FAILED, transactionHash: [TX] }],
    ["another sender", { ...FAILED, from: OTHER }],
    ["missing sender", { ...MINED, from: undefined }],
    ["another destination", { ...MINED, to: OTHER }],
    ["null destination", { ...FAILED, to: null }],
    ["missing block hash", { ...FAILED, blockHash: undefined }],
    ["short block hash", { ...MINED, blockHash: "0x1" }],
    ["malformed block number", { ...FAILED, blockNumber: "17" }],
    ["missing gas used", { ...MINED, gasUsed: undefined }],
    ["malformed gas used", { ...MINED, gasUsed: "0x" }],
  ] as const)("stops at %s with the submitted hash for reconciliation", async (_, receipt) => {
    const events: string[] = [];
    const { efs, reads } = endpoint([receipt, MINED], () => events.push("read"));
    const w = wallet();
    const result = await c.send(efs, w, {
      pollMs: 1,
      onSubmitted: (hash: Hex) => events.push(hash),
    });
    expect(result).toMatchObject({
      kind: c.kind,
      status: "AMBIGUOUS",
      txHash: TX,
      reason: { code: "RPC_ERROR", retry: "after-reconcile" },
    });
    expect(w.sent).toHaveLength(1);
    expect(reads).toEqual([[TX]]);
    expect(events).toEqual(c.name === "sendVote" ? [TX, "read"] : ["read"]);
  });

  it("COMMITTED, REVERTED and SUBMITTED, exactly", async () => {
    expect(await c.send(endpoint([MINED]).efs, wallet(), { pollMs: 1 })).toEqual({
      kind: c.kind,
      status: "COMMITTED",
      txHash: TX,
      blockNumber: 0x11n,
      blockHash: BLOCK,
      gasUsed: 0xa000n,
    });
    expect(await c.send(endpoint([FAILED]).efs, wallet(), { pollMs: 1 })).toEqual({
      kind: c.kind,
      status: "REVERTED",
      txHash: TX,
      blockNumber: 0x12n,
      blockHash: NEXT,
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

  it("an abort once the wallet answered: SUBMITTED with the hash, no exception, after the send or in the wait", async () => {
    const ac = new AbortController();
    expect(
      await c.send(
        endpoint().efs,
        wallet({
          send: () => {
            ac.abort();
            return TX;
          },
        }),
        { signal: ac.signal },
      ),
    ).toEqual({ kind: c.kind, status: "SUBMITTED", txHash: TX });
    const later = new AbortController();
    const started = Date.now();
    expect(
      await c.send(endpoint([null], () => setTimeout(() => later.abort(), 20)).efs, wallet(), {
        signal: later.signal,
        pollMs: 60_000,
        waitMs: 120_000,
      }),
    ).toEqual({ kind: c.kind, status: "SUBMITTED", txHash: TX });
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("a mined receipt with no status: AMBIGUOUS with the hash; one with no block number: the wait goes on", async () => {
    expect(await c.send(endpoint([{ blockNumber: "0x11" }]).efs, wallet(), { pollMs: 1 })).toEqual({
      kind: c.kind,
      status: "AMBIGUOUS",
      txHash: TX,
      reason: expect.objectContaining({ code: "RPC_ERROR", retry: "after-reconcile" }),
    });
    expect(
      await c.send(endpoint([{ status: "0x0", blockNumber: null }]).efs, wallet(), {
        pollMs: 1,
        waitMs: 5,
      }),
    ).toEqual({ kind: c.kind, status: "SUBMITTED", txHash: TX });
  });

  it("a receipt read that throws: SUBMITTED with the hash, no exception", async () => {
    const onRequest = (e: { methods: string[] }) => {
      if (e.methods.includes("eth_getTransactionReceipt")) throw new Error("observer broke");
    };
    expect(await c.send(endpoint([MINED], undefined, { onRequest }).efs, wallet())).toEqual({
      kind: c.kind,
      status: "SUBMITTED",
      txHash: TX,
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
