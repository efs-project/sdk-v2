// SPDX-License-Identifier: MIT
// One plain call sent through the app's own EIP-1193 wallet, never a key here (PM follow-up from #49): the send that
// sendVote (vote.ts) and sendTestAllow (testing/allow.ts) share. Outside the EFS gas model and its journal: nothing is
// journaled and nothing is retried on its own.
//
// It asks the wallet its chain and account first (on another, NOT_SENT WALLET_MISMATCH, nothing sent), sends the
// plan's call as planned, then reads the receipt through the endpoints of the plan's chain until `waitMs` runs out:
// COMMITTED or REVERTED from the receipt, SUBMITTED with none in the wait. A send that failed without the wallet
// saying it was refused, or answered no hash, is AMBIGUOUS: never send again without checking first. So is a mined
// receipt that cannot be tied to this call or lacks a valid outcome: never read as REVERTED. A receipt without
// a block number is not mined yet on some nodes: the wait goes on, and is never read as block 0.
//
// Once the wallet has answered a hash, every outcome carries it (PM 2026-12-11): the call may be in a block, and the
// hash is how to find out. A read that fails is waited out; one that throws, and an abort (before a read, during one
// or in the pause between reads, which ends at once), return SUBMITTED with the hash, never an exception. The
// caller's signal never reaches the wallet: an abort before the wallet answers changes nothing there, and a wallet
// that refuses is NOT_SENT as ever.
import { classifyWalletError, walletMismatch } from "../../actions/send.js";
import { onEndpoint, type PoolResult } from "../../chain/pool.js";
import type { Eip1193Like } from "../../chain/rpc.js";
import type { Efs } from "../../client.js";
import { type AbortSignalLike, type CallOpts, type Reason, reason } from "../../core/errors.js";
import {
  type Address,
  type Hex,
  isAddress,
  isTransactionHash,
  isWord,
  lower,
  quantityOf,
} from "../../core/hex.js";
import { clearTimer, setTimer } from "../../core/platform.js";
import { type CountReader, sideOf } from "./count.js";

/** @internal The fields of a planned plain call the send uses (a VotePlan or a TestAllowPlan). */
export interface PlainCall {
  chainId: number;
  account: Address;
  to: Address;
  data: Hex;
  gas: bigint;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
}

/** @internal The options both sends take. */
export interface PlainSendOpts extends CallOpts {
  /** How long to wait for the receipt (default 120 s). */
  waitMs?: number;
  /** Between receipt reads (default 1 s). */
  pollMs?: number;
  /** A reader for the plan's chain, when it is not the client's. */
  count?: CountReader;
}

/** @internal A send's outcome; each caller adds its own `kind`. */
export type PlainSendOutcome =
  | { status: "COMMITTED"; txHash: Hex; blockNumber: bigint; blockHash: Hex; gasUsed: bigint }
  | { status: "REVERTED"; txHash: Hex; blockNumber: bigint; blockHash: Hex }
  | { status: "SUBMITTED"; txHash: Hex }
  | { status: "NOT_SENT"; reason: Reason }
  | { status: "AMBIGUOUS"; reason: Reason; txHash?: Hex };

/** Wait `ms`, or until `signal` aborts, whichever is first. */
function pause(ms: number, signal: AbortSignalLike | undefined): Promise<void> {
  return new Promise<void>((res) => {
    if (signal?.aborted) return res();
    const done = () => {
      clearTimer(timer);
      signal?.removeEventListener("abort", done);
      res();
    };
    const timer = setTimer(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

/** The receipt fields read, as the node gave them (checked before use). */
type Receipt = {
  transactionHash?: unknown;
  from?: unknown;
  to?: unknown;
  blockHash?: unknown;
  blockNumber?: unknown;
  status?: unknown;
  gasUsed?: unknown;
};

function matchesAddress(value: unknown, planned: Address): boolean {
  return isAddress(value) && isAddress(planned) && lower(value) === lower(planned);
}

/**
 * Wait only on a missing height. A contradictory receipt ends the wait without resolving this attempt.
 * The block hash identifies the node's reported block, not proof of inclusion or finality.
 */
function outcomeOf(txHash: Hex, plan: PlainCall, receipt: Receipt): PlainSendOutcome | null {
  if (receipt.blockNumber === null || receipt.blockNumber === undefined) return null;
  const ambiguous = (why: string): PlainSendOutcome => ({
    status: "AMBIGUOUS",
    txHash,
    reason: reason(
      "RPC_ERROR",
      "after-reconcile",
      `the receipt for ${txHash} ${why}: check before sending again`,
    ),
  });
  const { transactionHash, from, to, blockHash } = receipt;
  if (
    !isTransactionHash(transactionHash) ||
    lower(transactionHash) !== txHash ||
    !matchesAddress(from, plan.account) ||
    !matchesAddress(to, plan.to)
  )
    return ambiguous("does not match the submitted call");
  const blockNumber = quantityOf(receipt.blockNumber);
  if (blockNumber === undefined || !isWord(blockHash)) return ambiguous("has no valid block");
  const mined = { txHash, blockNumber, blockHash: lower(blockHash) };
  const status = quantityOf(receipt.status);
  if (status === 0n) return { status: "REVERTED", ...mined };
  if (status !== 1n) return ambiguous("has no status");
  const gasUsed = quantityOf(receipt.gasUsed);
  if (gasUsed === undefined) return ambiguous("has no valid gas usage");
  return { status: "COMMITTED", ...mined, gasUsed };
}

/**
 * @internal Send `plan` through `wallet` and wait for its receipt on the plan's chain: the client's own endpoints, or
 * `o.count`'s for another chain (MISUSE without one, its message led by `entry`, before the wallet is asked anything).
 */
export async function sendPlainCall(
  efs: Efs,
  wallet: Eip1193Like,
  input: PlainCall,
  entry: string,
  o: PlainSendOpts = {},
  onSubmitted?: (txHash: Hex) => void,
): Promise<PlainSendOutcome> {
  // All fields are primitives. Keep this call unchanged across the wallet's asynchronous checks.
  const plan = { ...input };
  const side = sideOf(efs, plan.chainId, o.count, entry);
  let chainId: number;
  let accounts: string[];
  try {
    chainId = Number(BigInt(String(await wallet.request({ method: "eth_chainId" }))));
    accounts = ((await wallet.request({ method: "eth_accounts" })) as unknown[]).map((a) =>
      String(a).toLowerCase(),
    );
  } catch (e) {
    return {
      status: "NOT_SENT",
      reason: reason(
        "RPC_UNAVAILABLE",
        "transient",
        `the wallet did not say its chain and account: ${String((e as Error)?.message ?? e)}`,
      ),
    };
  }
  const mismatch = walletMismatch(plan, chainId, accounts);
  if (mismatch) return { status: "NOT_SENT", reason: mismatch };
  let reply: unknown;
  try {
    reply = await wallet.request({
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
    });
  } catch (e) {
    const how = classifyWalletError(e, "eth_sendTransaction", plan.gas);
    return "notSent" in how
      ? { status: "NOT_SENT", reason: how.notSent }
      : { status: "AMBIGUOUS", reason: how.ambiguous };
  }
  if (!isTransactionHash(reply))
    return {
      status: "AMBIGUOUS",
      reason: reason("RPC_ERROR", "after-reconcile", "the wallet answered no transaction hash"),
    };
  const txHash = lower(reply);
  // A vote observer can return a promise despite its void signature. Neither wait for it nor lose the hash on error.
  if (onSubmitted) {
    try {
      void Promise.resolve(onSubmitted(txHash)).catch(() => {});
    } catch {
      // A synchronous throw cannot undo submission either.
    }
  }
  const deadline = Date.now() + (o.waitMs ?? 120_000);
  for (;;) {
    if (o.signal?.aborted) return { status: "SUBMITTED", txHash };
    let got: PoolResult<Receipt | null>;
    try {
      got = await onEndpoint(
        side.pool,
        async (s) => {
          const out = await s.request("eth_getTransactionReceipt", [txHash]);
          return out.ok
            ? {
                ok: true as const,
                value: out.result as Receipt | null,
              }
            : { ok: false as const, retryElsewhere: true, reason: out.reason };
        },
        o,
      );
    } catch {
      // An abort, or a read that threw: the hash is the answer, never an exception.
      return { status: "SUBMITTED", txHash };
    }
    const outcome = got.ok && got.value ? outcomeOf(txHash, plan, got.value) : null;
    if (outcome) return outcome;
    if (Date.now() >= deadline) return { status: "SUBMITTED", txHash };
    await pause(o.pollMs ?? 1_000, o.signal);
  }
}
