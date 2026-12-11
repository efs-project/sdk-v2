// SPDX-License-Identifier: MIT
// One plain call sent through the app's own EIP-1193 wallet, never a key here (PM follow-up from #49): the send that
// sendVote (vote.ts) and sendTestAllow (testing/allow.ts) share. Outside the EFS gas model and its journal: nothing is
// journaled and nothing is retried on its own.
//
// It asks the wallet its chain and account first (on another, NOT_SENT WALLET_MISMATCH, nothing sent), sends the
// plan's call as planned, then reads the receipt through the endpoints of the plan's chain until `waitMs` runs out:
// COMMITTED or REVERTED from the receipt, SUBMITTED with none in the wait. A send that failed without the wallet
// saying it was refused, or answered no hash, is AMBIGUOUS: never send again without checking first. So is a receipt
// without a status or a block number: never read as REVERTED, never as block 0.
//
// The caller's signal (PM 2026-12-11) never reaches the wallet: an abort before the wallet answers changes nothing
// there, and a wallet that refuses is NOT_SENT as ever. Once the wallet has answered a hash, an abort ends the
// receipt wait, a read or the pause between reads, at once and returns SUBMITTED with that hash, never an exception:
// the call may be in a block, and the hash is how to find out.
import { classifyWalletError, walletMismatch } from "../../actions/send.js";
import { onEndpoint, type PoolResult } from "../../chain/pool.js";
import type { Eip1193Like } from "../../chain/rpc.js";
import type { Efs } from "../../client.js";
import { type AbortSignalLike, type CallOpts, type Reason, reason } from "../../core/errors.js";
import { type Address, type Hex, quantityOf } from "../../core/hex.js";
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
  | { status: "COMMITTED"; txHash: Hex; blockNumber: bigint; gasUsed: bigint }
  | { status: "REVERTED"; txHash: Hex; blockNumber: bigint }
  | { status: "SUBMITTED"; txHash: Hex }
  | { status: "NOT_SENT"; reason: Reason }
  | { status: "AMBIGUOUS"; reason: Reason };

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
type Receipt = { status?: unknown; blockNumber?: unknown; gasUsed?: unknown };

/** The receipt's outcome, or AMBIGUOUS for one without a status (0x0 or 0x1) or a block number. */
function outcomeOf(txHash: Hex, receipt: Receipt): PlainSendOutcome {
  const status = quantityOf(receipt.status);
  const blockNumber = quantityOf(receipt.blockNumber);
  const known = status === 0n || status === 1n;
  if (!known || blockNumber === undefined) {
    const missing = [known ? "" : "status", blockNumber === undefined ? "block number" : ""]
      .filter(Boolean)
      .join(" or ");
    return {
      status: "AMBIGUOUS",
      reason: reason(
        "RPC_ERROR",
        "after-reconcile",
        `the receipt for ${txHash} has no ${missing}: check before sending again`,
      ),
    };
  }
  return status === 1n
    ? { status: "COMMITTED", txHash, blockNumber, gasUsed: quantityOf(receipt.gasUsed) ?? 0n }
    : { status: "REVERTED", txHash, blockNumber };
}

/**
 * @internal Send `plan` through `wallet` and wait for its receipt on the plan's chain: the client's own endpoints, or
 * `o.count`'s for another chain (MISUSE without one, its message led by `entry`, before the wallet is asked anything).
 */
export async function sendPlainCall(
  efs: Efs,
  wallet: Eip1193Like,
  plan: PlainCall,
  entry: string,
  o: PlainSendOpts = {},
): Promise<PlainSendOutcome> {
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
      ? { status: "NOT_SENT", reason: how.notSent }
      : { status: "AMBIGUOUS", reason: how.ambiguous };
  }
  if (!/^0x[0-9a-f]{64}$/.test(txHash))
    return {
      status: "AMBIGUOUS",
      reason: reason("RPC_ERROR", "transient", "the wallet answered no transaction hash"),
    };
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
    } catch (e) {
      if (o.signal?.aborted) return { status: "SUBMITTED", txHash };
      throw e;
    }
    if (got.ok && got.value) return outcomeOf(txHash, got.value);
    if (Date.now() >= deadline) return { status: "SUBMITTED", txHash };
    await pause(o.pollMs ?? 1_000, o.signal);
  }
}
