// SPDX-License-Identifier: MIT
// Letting an account vote behind the test gate (PM 2026-12-11): one plain call, TestGate.allow(scope, account), planned
// and sent like a vote (vote.ts): read at one block, estimated, reviewed with its cost, then sent through the app's own
// EIP-1193 wallet after checking its chain and account. For rehearsal chains only.
//
// The plan refuses, unsent and unestimated, unless the code at the gate is the TestGate's at the plan's block (its
// code hash, from the vendored artifact through localTestPoll): a name or an address is no proof. Anyone can call
// allow for anyone, which is the whole point of the gate and why it proves nothing about who voted: the review says so.
//
// On-chain twin: a contract can do all of it (EXTCODEHASH against the same hash, allowed(scope, account), then
// allow(scope, account)). TypeScript only: the review's words, and the fee arithmetic shown before signing.
import { decodeFunctionResult, encodeFunctionData } from "viem";
import { classifyWalletError, feesOf, TIP_CEILING, walletMismatch } from "../../../actions/send.js";
import { callsAt } from "../../../chain/basis.js";
import { type Basis, onEndpoint } from "../../../chain/pool.js";
import type { Eip1193Like } from "../../../chain/rpc.js";
import type { Efs } from "../../../client.js";
import { type CallOpts, misuse, type Reason, reason } from "../../../core/errors.js";
import { type Address, type Hex, isAddress, isWord, lower, quantityOf } from "../../../core/hex.js";
import { setTimer } from "../../../core/platform.js";
import type { Evidence } from "../../../deployment/pin.js";
import {
  basisAt,
  type CountChain,
  type CountReader,
  countChainOf,
  countSide,
  sideOf,
} from "../count.js";
import { codeHash } from "../label.js";
import { localTestPoll } from "../local.js";

/** The TestGate functions this entry calls (contracts-v2 integrations/poll). */
export const testGateAbi = [
  {
    type: "function",
    name: "allow",
    inputs: [
      { name: "scope", type: "bytes32" },
      { name: "account", type: "address" },
    ],
    outputs: [],
    stateMutability: "nonpayable",
  },
  {
    type: "function",
    name: "allowed",
    inputs: [
      { name: "", type: "bytes32" },
      { name: "", type: "address" },
    ],
    outputs: [{ name: "", type: "bool" }],
    stateMutability: "view",
  },
] as const;

/** The gas limit asked for: the estimate and a fifth more, as for a vote. */
const HEADROOM_NUM = 6n;
const HEADROOM_DEN = 5n;
const DEFAULT_TIP = 1_000_000_000n;

/** The words every review of this call carries. */
const WARNING =
  "This is a test gate (contracts-v2 TestGate): anyone can allow anyone. A poll behind it is a rehearsal and says nothing about who voted.";

/** A signed-ready call of TestGate.allow. Send it with sendTestAllow. */
export interface TestAllowPlan {
  kind: "biomapper.testAllow";
  chainId: number;
  /** The account that sends it (the wallet's). */
  account: Address;
  /** The test gate. */
  to: Address;
  data: Hex;
  gas: bigint;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
  /** The account let in, and the scope it is let in to. */
  allows: Address;
  scope: Hex;
}

export interface TestAllowReview {
  kind: "biomapper.testAllowReview";
  /** What the wallet is asked to do, in a sentence, with the warning in it. */
  text: string;
  /** That this is a test gate where anyone can allow anyone: show it beside the button. */
  warning: string;
  /** The chain it is sent on, named where this SDK lists it. */
  countChain: CountChain;
  gate: Address;
  /** The account that sends it. */
  account: Address;
  allows: Address;
  scope: Hex;
  /** One wallet approval. */
  prompts: 1;
  /** eth_estimateGas on the exact call, and the limit the wallet is asked for. */
  gas: { estimate: bigint; limit: bigint };
  /** The cost in the chain's own coin, in wei, as a vote's review shows it. */
  fee: {
    maxFeePerGas: bigint;
    maxPriorityFeePerGas: bigint;
    baseFee: bigint;
    fixedFee: boolean;
    expected: bigint;
    max: bigint;
  };
}

export type TestAllowPlanResult =
  | {
      kind: "biomapper.testAllowPlan";
      status: "PLANNED";
      plan: TestAllowPlan;
      review: TestAllowReview;
      basis: Basis;
      evidence: Evidence;
    }
  | {
      /** The account is already allowed in that scope: nothing to send. */
      kind: "biomapper.testAllowPlan";
      status: "UNCHANGED";
      basis: Basis;
      evidence: Evidence;
    }
  | {
      /**
       * The code at the gate is not the TestGate's (`codehash` null: no code there), so nothing was estimated or
       * planned. `expected` is the TestGate's code hash.
       */
      kind: "biomapper.testAllowPlan";
      status: "REFUSED";
      gate: Address;
      codehash: Hex | null;
      expected: Hex;
      basis: Basis;
      evidence: Evidence;
    }
  | {
      kind: "biomapper.testAllowPlan";
      status: "UNKNOWN";
      reason: Reason;
      basis?: Basis;
      evidence: Evidence;
    };

export type TestAllowSendResult =
  | {
      kind: "biomapper.testAllowSend";
      status: "COMMITTED";
      txHash: Hex;
      blockNumber: bigint;
      gasUsed: bigint;
    }
  | { kind: "biomapper.testAllowSend"; status: "REVERTED"; txHash: Hex; blockNumber: bigint }
  | { kind: "biomapper.testAllowSend"; status: "SUBMITTED"; txHash: Hex }
  | { kind: "biomapper.testAllowSend"; status: "NOT_SENT"; reason: Reason }
  | { kind: "biomapper.testAllowSend"; status: "AMBIGUOUS"; reason: Reason };

export interface TestAllowOpts extends CallOpts {
  /** The most tip per gas offered (default TIP_CEILING). */
  tipCeiling?: bigint;
  /** Read at this basis (another read's), on the chain read; the estimate is at the chain's latest block. */
  basis?: Basis;
  /** Plan on another chain (the poll's count chain), through a reader createCountReader made. */
  count?: CountReader;
}

/**
 * Plan TestGate.allow(scope, account) at `gate`, sent by `from` (default: `account` itself). REFUSED, unsent and
 * unestimated, unless the gate's code at the plan's block is the TestGate's; UNCHANGED if the account is already
 * allowed in that scope. For local rehearsal chains: anyone can allow anyone at a test gate.
 */
export async function planTestAllow(
  efs: Efs,
  input: { gate: Address; scope: Hex; account: Address; from?: Address },
  o: TestAllowOpts = {},
): Promise<TestAllowPlanResult> {
  const what = "planTestAllow";
  const kind = "biomapper.testAllowPlan" as const;
  if (!isAddress(input?.gate)) throw misuse(`${what}: gate must be an address`);
  if (!isWord(input.scope)) throw misuse(`${what}: scope must be a 32-byte word`);
  if (!isAddress(input.account)) throw misuse(`${what}: account must be an address`);
  if (input.from !== undefined && !isAddress(input.from))
    throw misuse(`${what}: from must be an address`);
  const gate = lower(input.gate);
  const scope = lower(input.scope);
  const allows = lower(input.account);
  const from = input.from === undefined ? allows : lower(input.from);
  const chainId =
    o.count === undefined
      ? efs.deployment.chainId
      : ((o.count as { chainId?: unknown } | null)?.chainId as number);
  const side = countSide(efs, chainId, o.count, what);
  if (!side) throw misuse(`${what}: count is a reader createCountReader made`);
  const expected = localTestPoll().gateCodehash;
  const data = encodeFunctionData({
    abi: testGateAbi,
    functionName: "allow",
    args: [scope, allows],
  });
  const pin = await basisAt(side, o, what);
  if (!pin.ok) return { kind, status: "UNKNOWN", reason: pin.reason, evidence: pin.evidence };
  const basis = pin.basis;
  const ceiling = o.tipCeiling ?? TIP_CEILING;
  let requests = 0;
  type Got =
    | { outcome: "refused"; codehash: Hex | null }
    | { outcome: "unchanged" }
    | { outcome: "ok"; estimate: bigint; baseFee: bigint; priority: bigint };
  const r = await onEndpoint(
    side.pool,
    async (s) => {
      requests++;
      const at = { blockHash: basis.blockHash, requireCanonical: true };
      const [code] = await s.send([{ method: "eth_getCode", params: [gate, at] }]);
      const ch = codeHash(code);
      if (!ch.ok) return ch;
      if (ch.value !== expected)
        return { ok: true as const, value: { outcome: "refused", codehash: ch.value } as Got };
      const [was] = await callsAt(s, basis.blockHash, [
        {
          to: gate,
          data: encodeFunctionData({
            abi: testGateAbi,
            functionName: "allowed",
            args: [scope, allows],
          }),
        },
      ]);
      if (!was?.ok)
        return {
          ok: false as const,
          retryElsewhere: true,
          reason: was ? was.reason : reason("RPC_UNAVAILABLE", "transient"),
        };
      let already: boolean;
      try {
        already = decodeFunctionResult({
          abi: testGateAbi,
          functionName: "allowed",
          data: was.result as Hex,
        }) as boolean;
      } catch {
        return {
          ok: false as const,
          retryElsewhere: true,
          reason: reason("RPC_ERROR", "transient", "allowed did not decode"),
        };
      }
      if (already) return { ok: true as const, value: { outcome: "unchanged" } as Got };
      const [est, block, tip] = await s.send([
        { method: "eth_estimateGas", params: [{ from, to: gate, data }] },
        { method: "eth_getBlockByNumber", params: ["latest", false] },
        { method: "eth_maxPriorityFeePerGas", params: [] },
      ]);
      if (!est?.ok)
        return {
          ok: false as const,
          retryElsewhere: !est || est.kind === "transport",
          reason: est ? est.reason : reason("RPC_UNAVAILABLE", "transient"),
        };
      const estimate = quantityOf(est.result);
      const head = block?.ok ? (block.result as { baseFeePerGas?: unknown } | null) : null;
      const baseFee = quantityOf(head?.baseFeePerGas);
      if (estimate === undefined || baseFee === undefined)
        return {
          ok: false as const,
          retryElsewhere: true,
          reason: reason("RPC_ERROR", "transient", "no gas estimate or base fee"),
        };
      const suggested = tip?.ok ? quantityOf(tip.result) : undefined;
      const priority =
        suggested === undefined
          ? DEFAULT_TIP < ceiling
            ? DEFAULT_TIP
            : ceiling
          : suggested > ceiling
            ? ceiling
            : suggested;
      return { ok: true as const, value: { outcome: "ok", estimate, baseFee, priority } as Got };
    },
    o,
  );
  const evidence: Evidence = {
    attempts: [...pin.evidence.attempts, ...r.attempts],
    requests: pin.evidence.requests + requests,
  };
  if (!r.ok) return { kind, status: "UNKNOWN", reason: r.reason, basis, evidence };
  const got = r.value;
  if (got.outcome === "refused")
    return {
      kind,
      status: "REFUSED",
      gate,
      codehash: got.codehash,
      expected,
      basis,
      evidence,
    };
  if (got.outcome === "unchanged") return { kind, status: "UNCHANGED", basis, evidence };
  const limit = (got.estimate * HEADROOM_NUM + HEADROOM_DEN - 1n) / HEADROOM_DEN;
  const fixedFee = side.fixedFeeAt(got.baseFee);
  const fees = feesOf({ baseFee: got.baseFee, priority: got.priority, fixed: fixedFee });
  const plan: TestAllowPlan = {
    kind: "biomapper.testAllow",
    chainId,
    account: from,
    to: gate,
    data,
    gas: limit,
    maxFeePerGas: fees.maxFeePerGas,
    maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
    allows,
    scope,
  };
  const review: TestAllowReview = {
    kind: "biomapper.testAllowReview",
    text: `Let ${allows === from ? "your account" : allows} vote in polls behind the test gate ${gate}, scope ${scope}. This is a test gate where anyone can allow anyone: for rehearsals only.`,
    warning: WARNING,
    countChain: countChainOf(chainId),
    gate,
    account: from,
    allows,
    scope,
    prompts: 1,
    gas: { estimate: got.estimate, limit },
    fee: {
      ...fees,
      baseFee: got.baseFee,
      fixedFee,
      expected: got.estimate * (got.baseFee + got.priority),
      max: limit * fees.maxFeePerGas,
    },
  };
  return { kind, status: "PLANNED", plan, review, basis, evidence };
}

const wait = (ms: number) => new Promise<void>((res) => setTimer(res, ms));

/**
 * Send a planned allow through the app's wallet, then wait up to `waitMs` (default 120 s) for its receipt on the
 * plan's chain: the client's own, or `count`'s. Checks the wallet's chain and account first: on another, NOT_SENT
 * WALLET_MISMATCH, nothing asked. Never retried.
 */
export async function sendTestAllow(
  efs: Efs,
  wallet: Eip1193Like,
  plan: TestAllowPlan,
  o: CallOpts & { waitMs?: number; pollMs?: number; count?: CountReader } = {},
): Promise<TestAllowSendResult> {
  const kind = "biomapper.testAllowSend" as const;
  if (plan?.kind !== "biomapper.testAllow")
    throw misuse("sendTestAllow: plan must be a planned allow (planTestAllow)");
  const side = sideOf(efs, plan.chainId, o.count, "sendTestAllow");
  let chainId: number;
  let accounts: string[];
  try {
    chainId = Number(BigInt(String(await wallet.request({ method: "eth_chainId" }))));
    accounts = ((await wallet.request({ method: "eth_accounts" })) as unknown[]).map((a) =>
      String(a).toLowerCase(),
    );
  } catch (e) {
    return {
      kind,
      status: "NOT_SENT",
      reason: reason(
        "RPC_UNAVAILABLE",
        "transient",
        `the wallet did not say its chain and account: ${String((e as Error)?.message ?? e)}`,
      ),
    };
  }
  const mismatch = walletMismatch(plan, chainId, accounts);
  if (mismatch) return { kind, status: "NOT_SENT", reason: mismatch };
  let txHash: Hex;
  try {
    txHash = String(
      await wallet.request({
        method: "eth_sendTransaction",
        params: [
          {
            from: plan.account,
            to: plan.to,
            data: plan.data,
            value: "0x0",
            gas: `0x${plan.gas.toString(16)}`,
            maxFeePerGas: `0x${plan.maxFeePerGas.toString(16)}`,
            maxPriorityFeePerGas: `0x${plan.maxPriorityFeePerGas.toString(16)}`,
          },
        ],
      }),
    ).toLowerCase() as Hex;
  } catch (e) {
    const how = classifyWalletError(e, "eth_sendTransaction", plan.gas);
    return "notSent" in how
      ? { kind, status: "NOT_SENT", reason: how.notSent }
      : { kind, status: "AMBIGUOUS", reason: how.ambiguous };
  }
  if (!/^0x[0-9a-f]{64}$/.test(txHash))
    return {
      kind,
      status: "AMBIGUOUS",
      reason: reason("RPC_ERROR", "transient", "the wallet answered no transaction hash"),
    };
  const deadline = Date.now() + (o.waitMs ?? 120_000);
  for (;;) {
    const got = await onEndpoint(
      side.pool,
      async (s) => {
        const out = await s.request("eth_getTransactionReceipt", [txHash]);
        return out.ok
          ? {
              ok: true as const,
              value: out.result as {
                status?: string;
                blockNumber?: string;
                gasUsed?: string;
              } | null,
            }
          : { ok: false as const, retryElsewhere: true, reason: out.reason };
      },
      o,
    );
    if (got.ok && got.value) {
      const blockNumber = quantityOf(got.value.blockNumber) ?? 0n;
      return got.value.status === "0x1"
        ? {
            kind,
            status: "COMMITTED",
            txHash,
            blockNumber,
            gasUsed: quantityOf(got.value.gasUsed) ?? 0n,
          }
        : { kind, status: "REVERTED", txHash, blockNumber };
    }
    if (Date.now() >= deadline) return { kind, status: "SUBMITTED", txHash };
    await wait(o.pollMs ?? 1_000);
  }
}
