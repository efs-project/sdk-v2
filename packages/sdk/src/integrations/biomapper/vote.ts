// SPDX-License-Identifier: MIT
// A vote in a counter poll (PM 2026-12-08): one plain contract call, GatedPoll.vote(poll, choice), outside the EFS gas
// model and its journal. Planned like the other plans, with a review that shows the cost before anything is signed:
// the estimate, the gas limit the wallet is asked for, and what it costs in the chain's own coin (HMND on Humanode),
// expected and at most. The counter refuses a second vote for the same choice and a voter the gate does not let in;
// the plan finds both before signing (UNCHANGED, NOT_ELIGIBLE), and the review names the account's earlier vote.
//
// The send goes through the app's own EIP-1193 wallet, never a key here, after checking the wallet is on the plan's
// chain and account. A vote is not journaled: a page should not send twice while one is in flight (a second vote for
// the same choice reverts, its fee spent). Nothing is retried on its own.
import { decodeErrorResult, decodeFunctionResult, encodeFunctionData } from "viem";
import { classifyWalletError, feesOf, TIP_CEILING, walletMismatch } from "../../actions/send.js";
import { callsAt } from "../../chain/basis.js";
import { type Basis, onEndpoint } from "../../chain/pool.js";
import type { Eip1193Like } from "../../chain/rpc.js";
import type { Efs } from "../../client.js";
import { type CallOpts, misuse, type Reason, reason } from "../../core/errors.js";
import { type Address, type Hex, isAddress, lower, quantityOf } from "../../core/hex.js";
import { setTimer } from "../../core/platform.js";
import type { Evidence } from "../../deployment/pin.js";
import { gatedPollAbi } from "./abi.js";
import { KNOWN_COUNTERS } from "./chains.js";
import { type CountChain, type CountReader, countChainOf, sideOf } from "./count.js";
import type { OpenedPoll } from "./open.js";
import type { PollChoice } from "./poll.js";
import { pollTuple } from "./result.js";

/** The gas limit asked for: the estimate and a fifth more (a vote's cost moves a little with the counts it rewrites). */
const HEADROOM_NUM = 6n;
const HEADROOM_DEN = 5n;
const DEFAULT_TIP = 1_000_000_000n;

/** A signed-ready plain call. Send it with sendVote. */
export interface VotePlan {
  kind: "biomapper.vote";
  action: "vote" | "retract";
  chainId: number;
  account: Address;
  /** The counter. */
  to: Address;
  data: Hex;
  gas: bigint;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
  pollId: Hex;
  /** For a vote: the choice. */
  choice?: number;
}

export interface VoteReview {
  kind: "biomapper.voteReview";
  /** What the wallet is asked to do, in a sentence. */
  text: string;
  pollId: Hex;
  /** The chain the vote is sent on (the poll's count chain), with its name where this SDK lists it. */
  countChain: CountChain;
  question: string;
  /** For a vote: the choice, its label and the revision it stands for (absent for a text-only choice). */
  choice?: { index: number; label: string; target?: Hex };
  /** The account's vote before this one (null: none). */
  previous: { index: number; label: string } | null;
  account: Address;
  counter: Address;
  gate: OpenedPoll["gate"];
  /** One wallet approval. */
  prompts: 1;
  /** eth_estimateGas on the exact call, and the limit the wallet is asked for. */
  gas: { estimate: bigint; limit: bigint };
  /**
   * The cost in the chain's own coin, in wei: `expected` (the estimate at this block's base fee and the tip) and `max`
   * (the limit at maxFeePerGas, what the account must hold). `fixedFee`: the chain's base fee is fixed (Humanode), so
   * the base fee is never doubled for headroom.
   */
  fee: {
    maxFeePerGas: bigint;
    maxPriorityFeePerGas: bigint;
    baseFee: bigint;
    fixedFee: boolean;
    expected: bigint;
    max: bigint;
  };
}

export type VotePlanResult =
  | {
      kind: "biomapper.votePlan";
      status: "PLANNED";
      plan: VotePlan;
      review: VoteReview;
      basis: Basis;
      evidence: Evidence;
    }
  | {
      /** A vote: already the account's vote for this choice. A retract: the account has no vote to take back. */
      kind: "biomapper.votePlan";
      status: "UNCHANGED";
      basis: Basis;
      evidence: Evidence;
    }
  | {
      /**
       * The call reverts, and its words can't be trusted: the counter, or for a vote the gate, is not code this SDK
       * pins. A gate's revert data passes straight through the counter, so any gate can answer a vote with the
       * counter's own errors (SameChoice, NotEligible) and made-up arguments. `said` is the error's name as decoded: show it as the gate's word, never as
       * a fact ("the gate refused this vote").
       */
      kind: "biomapper.votePlan";
      status: "REFUSED";
      gate: OpenedPoll["gate"];
      said: string;
      basis: Basis;
      evidence: Evidence;
    }
  | {
      /** The gate does not let this account vote in this poll's scope (for Biomapper: not biomapped in its generation). */
      kind: "biomapper.votePlan";
      status: "NOT_ELIGIBLE";
      gate: OpenedPoll["gate"];
      basis: Basis;
      evidence: Evidence;
    }
  | {
      kind: "biomapper.votePlan";
      status: "UNKNOWN";
      reason: Reason;
      basis?: Basis;
      evidence: Evidence;
    };

export type VoteSendResult =
  | {
      /** In a block, and the call succeeded. */
      kind: "biomapper.voteSend";
      status: "COMMITTED";
      txHash: Hex;
      blockNumber: bigint;
      gasUsed: bigint;
    }
  | {
      /** In a block, and the call reverted (the fee was spent; nothing changed). */
      kind: "biomapper.voteSend";
      status: "REVERTED";
      txHash: Hex;
      blockNumber: bigint;
    }
  | {
      /** Sent, and no receipt within the wait: check again with the hash. */
      kind: "biomapper.voteSend";
      status: "SUBMITTED";
      txHash: Hex;
    }
  | {
      /** Not sent: the wallet refused, or is on another chain or account (WALLET_MISMATCH). Safe to try again. */
      kind: "biomapper.voteSend";
      status: "NOT_SENT";
      reason: Reason;
    }
  | {
      /** The wallet may have sent it: never send again without checking the account's vote first. */
      kind: "biomapper.voteSend";
      status: "AMBIGUOUS";
      reason: Reason;
    };

export interface VoteOpts extends CallOpts {
  /** The most tip per gas offered (default TIP_CEILING). */
  tipCeiling?: bigint;
  /**
   * A reader for the chain the poll is counted on, when that is not the client's chain: the vote is estimated and
   * priced there (that chain's base fee and tip, its fixed fee from the reader, never the EFS deployment's chain
   * profile), and the plan is for that chain, so a wallet on any other chain is refused (WALLET_MISMATCH).
   */
  count?: CountReader;
}

/**
 * A refusal's words are the counter's own only when the code that could have said them is code this SDK pins (PM
 * 2026-12-08, from the vote contracts review). A vote calls the gate, whose revert data passes straight through the
 * counter, and a gate may call further (BiomapperGate calls the log its code names, whatever code that address holds
 * on this chain): so a vote's words are trusted only for a gate the open labelled TEST or VERIFIED_HUMANS, the
 * decision that checked its chain, address, log and counter. Never re-matched here on a code hash alone. A retract
 * never calls the gate (GatedPoll retract reads only the account's vote): the counter's code alone, which makes no
 * call.
 */
function wordsTrusted(poll: OpenedPoll, action: "vote" | "retract"): boolean {
  const counter = poll.counter?.codehash?.toLowerCase();
  if (!counter || !KNOWN_COUNTERS.some((c) => c.codehash === counter)) return false;
  if (action === "retract") return true;
  return poll.gate.label === "TEST" || poll.gate.label === "VERIFIED_HUMANS";
}

const revertData = (d: unknown): Hex | undefined => {
  const v = typeof d === "string" ? d : (d as { data?: unknown } | null)?.data;
  return typeof v === "string" && /^0x[0-9a-fA-F]{8}/.test(v) ? (v as Hex) : undefined;
};

/** Plan a vote for `choice` (an index into the poll's choices) in a counter poll. */
export function planVote(
  efs: Efs,
  input: { account: Address; poll: OpenedPoll; choice: number },
  o: VoteOpts = {},
): Promise<VotePlanResult> {
  const n = input.poll.poll.choices.length;
  if (!Number.isInteger(input.choice) || input.choice < 0 || input.choice >= n)
    throw misuse(`choice must be an index from 0 to ${n - 1}`);
  return planCall(efs, "vote", input.account, input.poll, input.choice, o);
}

/** Plan taking back the account's vote in a counter poll. */
export function planRetract(
  efs: Efs,
  input: { account: Address; poll: OpenedPoll },
  o: VoteOpts = {},
): Promise<VotePlanResult> {
  return planCall(efs, "retract", input.account, input.poll, undefined, o);
}

async function planCall(
  efs: Efs,
  action: "vote" | "retract",
  account: Address,
  poll: OpenedPoll,
  choice: number | undefined,
  o: VoteOpts,
): Promise<VotePlanResult> {
  const kind = "biomapper.votePlan" as const;
  if (!isAddress(account)) throw misuse("account must be an address");
  const from = lower(account);
  const count = poll.poll.count;
  if (count.kind !== "counter")
    throw misuse("a tags poll is voted with a tag (planTag), not a counter call");
  const side = sideOf(efs, count.chainId, o.count, action === "vote" ? "planVote" : "planRetract");
  const data =
    action === "vote"
      ? encodeFunctionData({
          abi: gatedPollAbi,
          functionName: "vote",
          args: [pollTuple(poll), choice as number],
        })
      : encodeFunctionData({ abi: gatedPollAbi, functionName: "retract", args: [pollTuple(poll)] });
  const pin = await side.latest(o);
  if (!pin.ok) return { kind, status: "UNKNOWN", reason: pin.reason, evidence: pin.evidence };
  const basis = pin.basis;
  const ceiling = o.tipCeiling ?? TIP_CEILING;
  let requests = 0;
  type Got =
    | { outcome: "revert"; name: string }
    | {
        outcome: "ok";
        estimate: bigint;
        baseFee: bigint;
        priority: bigint;
        previous: number | null;
      };
  const r = await onEndpoint(
    side.pool,
    async (s) => {
      requests++;
      const [prior] = await callsAt(s, basis.blockHash, [
        {
          to: count.counter,
          data: encodeFunctionData({
            abi: gatedPollAbi,
            functionName: "choiceOf",
            args: [poll.pollId, from],
          }),
        },
      ]);
      const [est, block, tip] = await s.send([
        { method: "eth_estimateGas", params: [{ from, to: count.counter, data }] },
        { method: "eth_getBlockByNumber", params: ["latest", false] },
        { method: "eth_maxPriorityFeePerGas", params: [] },
      ]);
      if (!prior?.ok)
        return {
          ok: false as const,
          retryElsewhere: true,
          reason: prior ? prior.reason : reason("RPC_UNAVAILABLE", "transient"),
        };
      let previous: number | null = null;
      try {
        const [voted, c] = decodeFunctionResult({
          abi: gatedPollAbi,
          functionName: "choiceOf",
          data: prior.result as Hex,
        }) as readonly [boolean, number];
        previous = voted ? c : null;
      } catch {
        return {
          ok: false as const,
          retryElsewhere: true,
          reason: reason(
            "RPC_ERROR",
            "transient",
            "choiceOf did not decode (no counter at that address?)",
          ),
        };
      }
      if (!est?.ok) {
        const d = est && est.kind === "rpc" ? revertData(est.data) : undefined;
        if (d) {
          try {
            const e = decodeErrorResult({ abi: gatedPollAbi, data: d });
            return { ok: true as const, value: { outcome: "revert", name: e.errorName } as Got };
          } catch {
            // not one of the counter's errors: the estimate's own answer below
          }
        }
        return {
          ok: false as const,
          retryElsewhere: !est || est.kind === "transport",
          reason: est ? est.reason : reason("RPC_UNAVAILABLE", "transient"),
        };
      }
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
      return {
        ok: true as const,
        value: { outcome: "ok", estimate, baseFee, priority, previous } as Got,
      };
    },
    o,
  );
  const evidence: Evidence = {
    attempts: [...pin.evidence.attempts, ...r.attempts],
    requests: pin.evidence.requests + requests,
  };
  if (!r.ok) return { kind, status: "UNKNOWN", reason: r.reason, basis, evidence };
  const got = r.value;
  if (got.outcome === "revert") {
    if (!wordsTrusted(poll, action))
      return { kind, status: "REFUSED", gate: poll.gate, said: got.name, basis, evidence };
    if (got.name === "NotEligible")
      return { kind, status: "NOT_ELIGIBLE", gate: poll.gate, basis, evidence };
    if (got.name === "SameChoice" || got.name === "NoVote")
      return { kind, status: "UNCHANGED", basis, evidence };
    return {
      kind,
      status: "UNKNOWN",
      reason: reason("STALE", "never", `the counter refuses this ${action}: ${got.name}`),
      basis,
      evidence,
    };
  }
  const limit = (got.estimate * HEADROOM_NUM + HEADROOM_DEN - 1n) / HEADROOM_DEN;
  const fixedFee = side.fixedFeeAt(got.baseFee);
  const fees = feesOf({ baseFee: got.baseFee, priority: got.priority, fixed: fixedFee });
  const choices = poll.poll.choices;
  const c = choice === undefined ? undefined : (choices[choice] as PollChoice);
  const picked =
    choice === undefined || c === undefined
      ? undefined
      : {
          index: choice,
          label: c.label,
          ...(c.target !== undefined ? { target: c.target } : {}),
        };
  const previous =
    got.previous === null
      ? null
      : {
          index: got.previous,
          label:
            (choices[got.previous] as { label: string } | undefined)?.label ?? `#${got.previous}`,
        };
  const plan: VotePlan = {
    kind: "biomapper.vote",
    action,
    chainId: side.chainId,
    account: from,
    to: count.counter,
    data,
    gas: limit,
    maxFeePerGas: fees.maxFeePerGas,
    maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
    pollId: poll.pollId,
    ...(choice !== undefined ? { choice } : {}),
  };
  const review: VoteReview = {
    kind: "biomapper.voteReview",
    text: picked
      ? previous
        ? `Change your vote from "${previous.label}" to "${picked.label}"`
        : `Vote "${picked.label}"`
      : `Take back your vote${previous ? ` for "${previous.label}"` : ""}`,
    pollId: poll.pollId,
    countChain: countChainOf(side.chainId),
    question: poll.poll.question,
    ...(picked ? { choice: picked } : {}),
    previous,
    account: from,
    counter: count.counter,
    gate: poll.gate,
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
 * Send a planned vote through the app's wallet, then wait up to `waitMs` (default 120 s) for its receipt through the
 * endpoints of the plan's chain: the client's own, or `count`'s for a poll counted on another chain (MISUSE without
 * one). Checks the wallet's chain and account first: on another, NOT_SENT WALLET_MISMATCH.
 */
export async function sendVote(
  efs: Efs,
  wallet: Eip1193Like,
  plan: VotePlan,
  o: CallOpts & { waitMs?: number; pollMs?: number; count?: CountReader } = {},
): Promise<VoteSendResult> {
  const kind = "biomapper.voteSend" as const;
  if (plan?.kind !== "biomapper.vote")
    throw misuse("plan must be a planned vote (planVote or planRetract)");
  const side = sideOf(efs, plan.chainId, o.count, "sendVote");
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
