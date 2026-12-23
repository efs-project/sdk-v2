// SPDX-License-Identifier: MIT
// The direct profile: one wallet interaction authorizes AND broadcasts (eth_sendTransaction), or a local account
// signs and the SDK broadcasts. Either way the journal records SUBMISSION_POSSIBLE before the call that might
// broadcast; a lost response is AMBIGUOUS and is settled by reconcile, never by sending again.
import { decodeErrorResult, keccak256 } from "viem";
import {
  blockAt,
  highestOf,
  keepHead,
  type NamedHead,
  replaced,
  sendAtHead,
} from "../chain/basis.js";
import {
  type Attempt,
  NOT_REACHED,
  onEndpoint,
  type PoolResult,
  type Step,
} from "../chain/pool.js";
import { type Eip1193Like, type RpcOutcome, throttled } from "../chain/rpc.js";
import type { Efs } from "../client.js";
import { type CallOpts, EfsFault, type Reason, type RevertInfo, reason } from "../core/errors.js";
import {
  type Address,
  type Hex,
  isTransactionHash,
  isWord,
  lower,
  quantityOf,
} from "../core/hex.js";
import { errorAbi } from "../generated/abis.js";
import { ERROR_CATALOG } from "../generated/errors.js";
import {
  advisoryChanged,
  advisoryFrom,
  checkReviewed,
  type DiscardAdvisory,
  unreviewed,
} from "./advisory.js";
import { ownWrite } from "./attempt-write.js";
import { planGasLimit } from "./gaslimit.js";
import {
  type AttemptRecord,
  type AttemptStage,
  isDiscarded,
  isOtherScopes,
  type Journal,
  journalScope,
  lockKey,
  notExclusive,
  notExclusiveReason,
  planIdTaken,
  type ReceiptSeen,
  rawJournal,
  storedNotices,
} from "./journal.js";
import { lookupOf } from "./lookup.js";
import { actionsHash, checkPlan } from "./plan.js";
import { noteReceipt, readReceiptsAt } from "./receipt.js";
import { scheduleCheck } from "./schedule.js";
import { txGasCapOf } from "./split.js";
import { ACTION, type Plan, type SendResult } from "./types.js";

/** A viem LocalAccount satisfies this structurally; the SDK holds no private-key code. */
export interface LocalAccountLike {
  readonly address: Address;
  signTransaction(tx: {
    type: "eip1559";
    chainId: number;
    nonce: number;
    to: Address;
    data: Hex;
    gas: bigint;
    maxFeePerGas: bigint;
    maxPriorityFeePerGas: bigint;
    value: bigint;
  }): Promise<Hex>;
}

export type Authorizer =
  | { kind: "eip1193"; profile: "direct"; provider: Eip1193Like; account?: Address }
  | { kind: "local"; profile: "direct"; account: LocalAccountLike };

export interface SendOpts extends CallOpts {
  waitForLock?: boolean | number;
  /**
   * Called just before the wallet is asked to approve (eth_sendTransaction or wallet_sendCalls), after the
   * write-ahead record: the moment to show "Approve in your wallet". Never for a local account, nor when nothing
   * is sent. Not awaited; anything it throws is ignored.
   */
  onWalletRequest?: () => void;
  /**
   * The highest tip, in wei, the SDK takes from a node's eth_maxPriorityFeePerGas (default TIP_CEILING, 100 gwei). A
   * positive bigint, else MISUSE. Only where the SDK reads the tip: a local account's send, and a wallet's on a chain
   * whose document states a fixed base fee (elsewhere the wallet picks its own fees).
   */
  tipCeiling?: bigint;
  /**
   * Send even though an earlier attempt of this journal holds this plan's ledger nonce, when that attempt is the one
   * named here (its planId) and has no transaction hash recorded (NONCE_IN_FLIGHT, `nonceHolder.unanswered`). The
   * wallet may already have broadcast. Check wallet activity, reconcile the earlier save and reject any still-open
   * request before choosing to send anyway; the two attempts can compete for the nonce and one can revert at a fee.
   * Never passes a holder with a recorded hash. The new attempt records it (`passedHold`). A 32-byte hex word,
   * else MISUSE. runSequence, resume and the batch pass it to every send.
   */
  passHold?: Hex;
  /**
   * The discarded-attempt advisory the person saw for this action (the `advisory` of the review they pressed from: a
   * planner's PLANNED answer, writer.review, a save's progress, or an ADVISORY_CHANGED reason), never a newer
   * background read. Under the account's lock the send goes only when every discarded attempt still at risk was at
   * risk in this advisory, and every one whose warning shows now was in its `active` (a warning hidden then and turned
   * back on since is new to it); otherwise it answers NOT_SENT ADVISORY_CHANGED before any wallet request. Absent:
   * none shown. An UNREAD advisory acknowledges none. Its lock must be the send's, else MISUSE. runSequence, resume and
   * the batch pass it to every send.
   */
  reviewedAdvisory?: DiscardAdvisory;
}

/**
 * The highest tip the SDK takes from a node, unless SendOpts.tipCeiling says otherwise: 100 gwei, in wei. When a node
 * asks more, the send offers the ceiling (never less: a chain with a minimum tip still takes it), and says so with a
 * TIP_OVER_CEILING notice.
 */
export const TIP_CEILING = 100_000_000_000n;

/**
 * @internal Throws MISUSE when SendOpts.tipCeiling is not a positive bigint, passHold is not a plan id, or
 * reviewedAdvisory is not an advisory.
 */
export function checkSendOpts(o: SendOpts): void {
  checkReviewed(o.reviewedAdvisory);
  if (o.passHold !== undefined && !isWord(o.passHold))
    throw new EfsFault(
      "MISUSE",
      `passHold is a plan id (a 32-byte hex word); got ${String(o.passHold)}`,
    );
  const c = o.tipCeiling as unknown;
  if (c !== undefined && (typeof c !== "bigint" || c <= 0n))
    throw new EfsFault(
      "MISUSE",
      `tipCeiling is a positive bigint of wei; got ${typeof c === "bigint" ? `${c}n` : String(c)}`,
    );
}

/**
 * Run a caller's UI callback: never awaited, and never allowed to break a save. A synchronous throw is caught, and
 * an async callback's rejection is handled here (an unhandled rejection can end a Node process mid-save).
 */
export function notify(fn: (() => unknown) | undefined): void {
  if (!fn) return;
  try {
    const r = fn();
    if (r !== null && typeof r === "object" && typeof (r as { then?: unknown }).then === "function")
      (r as PromiseLike<unknown>).then(undefined, () => {});
  } catch {
    // a UI callback's failure is the UI's; the save goes on
  }
}

const stamp = (r: AttemptRecord, stage: AttemptStage, detail?: string): AttemptRecord => ({
  ...r,
  stage,
  history: [...r.history, { stage, at: Date.now(), ...(detail ? { detail } : {}) }],
});

/**
 * @internal The attempt with a funds refusal recorded: still SUBMISSION_POSSIBLE (it may have gone out), its latest
 * history entry marked INSUFFICIENT_FUNDS, so the same plan may be sent again (fundsResendable).
 */
export function fundsRefusal(r: AttemptRecord, detail: string): AttemptRecord {
  return {
    ...r,
    stage: "SUBMISSION_POSSIBLE",
    history: [
      ...r.history,
      { stage: "SUBMISSION_POSSIBLE", at: Date.now(), detail, refusal: "INSUFFICIENT_FUNDS" },
    ],
  };
}

/**
 * @internal Whether the same plan may be sent again: its attempt is SUBMISSION_POSSIBLE, its latest entry is a funds
 * refusal, and it never reached SUBMITTED (no wallet ever returned a hash for it). The resend is the same plan, with
 * the same ledger nonce and digest, so if a wallet had queued the original and it lands, the resend's estimate fails on
 * the used nonce and nothing is sent; at most one of them is ever admitted. Every other attempt that may have gone
 * out (a lost response, a disconnect) keeps the rule that a plan id is never sent twice.
 */
export function fundsResendable(r: AttemptRecord): boolean {
  return (
    !isDiscarded(r) && // discarded by the person: never sent again
    r.stage === "SUBMISSION_POSSIBLE" &&
    r.history.at(-1)?.refusal === "INSUFFICIENT_FUNDS" &&
    !r.history.some((h) => h.stage === "SUBMITTED")
  );
}

/** How far ahead of the chain's clock a plan's deadline must be for the same plan to be sent again, in seconds. */
export const RESEND_MARGIN_SECONDS = 60;

/**
 * Whether the plan's deadline is at least RESEND_MARGIN_SECONDS past the latest block's timestamp, so a resend can
 * still be admitted. Unreadable: false (the attempt waits for reconcile, as any other).
 */
async function resendWindow(efs: Efs, plan: Plan, o: CallOpts): Promise<boolean> {
  const r = await onEndpoint<bigint>(
    efs._internal.pool,
    async (s) => {
      const out = await s.request("eth_getBlockByNumber", ["latest", false]);
      const ts = out.ok ? (out.result as { timestamp?: unknown } | null)?.timestamp : undefined;
      return typeof ts === "string" && /^0x[0-9a-fA-F]+$/.test(ts)
        ? { ok: true, value: BigInt(ts) }
        : {
            ok: false,
            retryElsewhere: true,
            reason: reason("RPC_ERROR", "transient", "no latest block"),
          };
    },
    o,
  );
  return r.ok && plan.deadline - r.value >= BigInt(RESEND_MARGIN_SECONDS);
}

/**
 * Why a plan is certain to expire if sent now, or null. The ledger refuses a block stamped after the plan's deadline
 * (E_EXPIRED), and no block can be stamped before real time, so once this device's clock is at the deadline the send
 * would only spend its fee. The clock only ever refuses: it never moves or extends a signed deadline (that stays the
 * basis block's timestamp + its window). A device clock far ahead of real time refuses early; one behind can still send
 * a part that expires (as before). With the clock at the deadline, the head says which case it is: no block since
 * before the deadline is a stalled chain (CHAIN_STALLED, wait), a newer head means the plan is just old (BASIS_STALE,
 * plan again). Unread, the send is still refused, never sent on a guess.
 */
export function expiryCheck(
  nowSeconds: bigint,
  deadline: bigint,
  head: { number: bigint; timestamp: bigint } | null,
): Reason | null {
  if (nowSeconds < deadline) return null;
  if (head && head.timestamp <= deadline) {
    const since = Number(nowSeconds - head.timestamp);
    return {
      ...reason(
        "CHAIN_STALLED",
        "transient",
        `no block for ${since} s (the latest is ${head.number}): any block that included this part would be past its deadline, so it is not sent`,
      ),
      stall: { headBlock: head.number, headTimestamp: head.timestamp, secondsSinceHead: since },
    };
  }
  return reason(
    "BASIS_STALE",
    "after-replan",
    head
      ? "the plan's deadline has passed while the chain moved on: plan it again"
      : "the plan's deadline has passed by this device's clock (the latest block could not be read): plan it again",
  );
}

/** expiryCheck at this device's clock; the latest block is read only once the clock is at the deadline. */
export async function expiryRefusal(
  efs: Efs,
  deadline: bigint,
  o: CallOpts,
): Promise<Reason | null> {
  const now = BigInt(Math.floor(Date.now() / 1000));
  if (now < deadline) return null;
  const r = await onEndpoint<{ number: bigint; timestamp: bigint }>(
    efs._internal.pool,
    async (s) => {
      const out = await s.request("eth_getBlockByNumber", ["latest", false]);
      const b = out.ok ? (out.result as { number?: unknown; timestamp?: unknown } | null) : null;
      const q = (x: unknown) =>
        typeof x === "string" && /^0x[0-9a-fA-F]+$/.test(x) ? BigInt(x) : undefined;
      const number = q(b?.number);
      const timestamp = q(b?.timestamp);
      return number !== undefined && timestamp !== undefined
        ? { ok: true, value: { number, timestamp } }
        : {
            ok: false,
            retryElsewhere: true,
            reason: reason("RPC_ERROR", "transient", "no latest block"),
          };
    },
    o,
  );
  return expiryCheck(now, deadline, r.ok ? r.value : null);
}

/**
 * Decode revert data as far as the vendored contracts tables allow: the selector always, the error's name only when
 * the vendored errors table has it, its arguments only when they decode cleanly as that error. Never guesses.
 */
export function decodeRevert(data: unknown): RevertInfo | null {
  if (typeof data !== "string" || !/^0x[0-9a-fA-F]*$/.test(data) || data.length < 10) return null;
  const selector = data.slice(0, 10).toLowerCase() as Hex;
  const error = ERROR_CATALOG[selector]?.name;
  if (error === undefined) return { selector };
  try {
    const d = decodeErrorResult({ abi: errorAbi, data: data as Hex });
    if (d.errorName === error) return { selector, error, args: [...(d.args ?? [])] };
  } catch {
    // the name is known but the arguments do not decode: report the name alone
  }
  return { selector, error };
}

const revertName = (r: RevertInfo): string => r.error ?? `unknown error ${r.selector}`;

/**
 * The wallet codes classifyWalletError names on their own; their words never make them INSUFFICIENT_FUNDS. A node's
 * words that it saw the transaction (NODE_SAW_WORDS) still make any of them AMBIGUOUS.
 */
const NAMED_WALLET_CODES: ReadonlySet<unknown> = new Set([
  4001, 4100, 4200, -32602, 5700, 5710, 5740, 5750, 5760, 4900, 4901,
]);
const FUNDS_WORDS = /insufficient funds/i;
/**
 * A node's words that it has seen this transaction, or one from the same account at its nonce (geth, reth, anvil and
 * Besu answer eth_sendRawTransaction so): a node can't see an unsigned request, so whatever wraps them, the request
 * was never refused before signing. Whole words: "unknown transaction" is not "known transaction".
 */
const NODE_SAW_WORDS =
  /\b(?:already known|known transaction|nonce too low|replacement transaction underpriced)\b/i;
/** Where wallets and nodes put the reason (EIP-1193 data, MetaMask's data.originalError, viem's cause and details). */
const NESTED_KEYS = [
  "message",
  "details",
  "shortMessage",
  "data",
  "originalError",
  "cause",
  "error",
];
const NESTED_SEARCH_DEPTH = 6;

/**
 * The first match of `words` in an error, or in one nested in it within a few levels (NESTED_KEYS), or undefined.
 * Cycles end.
 */
function saysNested(e: unknown, words: RegExp): string | undefined {
  const seen = new Set<unknown>();
  const look = (x: unknown, depth: number): string | undefined => {
    if (typeof x === "string") return words.exec(x)?.[0];
    if (x === null || typeof x !== "object" || depth > NESTED_SEARCH_DEPTH || seen.has(x))
      return undefined;
    seen.add(x);
    const o = x as Record<string, unknown>;
    for (const k of NESTED_KEYS) {
      const found = look(o[k], depth + 1);
      if (found !== undefined) return found;
    }
    return undefined;
  };
  return look(e, 0);
}

/** Whether an error, or one nested in it within a few levels, says "insufficient funds". */
const saysInsufficientFunds = (e: unknown): boolean => saysNested(e, FUNDS_WORDS) !== undefined;

/** A node said it saw the transaction (NODE_SAW_WORDS): AMBIGUOUS, after-reconcile, naming the node's words. */
const nodeSawIt = (words: string): Reason =>
  reason(
    "RESPONSE_LOST",
    "after-reconcile",
    `a node answered "${words.toLowerCase()}": the transaction may already be out; checking whether the save went out`,
  );

/**
 * INSUFFICIENT_FUNDS: the account can't cover the gas limit at the wallet's fees. AMBIGUOUS, after-reconcile: the
 * refusal comes after signing, and a wallet that queued the signed transaction could still send it, so the attempt
 * stays in flight until reconcile proves it never went out. `gasLimit` is the limit the send asked for, when it asked.
 */
export function insufficientFunds(gasLimit?: bigint): Reason {
  const detail =
    gasLimit === undefined
      ? "the wallet needs enough to cover this transaction's gas limit; a save is charged only the gas it uses"
      : `the wallet needs enough to cover the gas limit of ${gasLimit}; a save is charged only the gas it uses`;
  return {
    ...reason("INSUFFICIENT_FUNDS", "after-reconcile", detail),
    ...(gasLimit === undefined ? {} : { funds: { gasLimit } }),
  };
}

/**
 * How a wallet error leaves a request. NOT_SENT only for errors that mean the request was refused before signing
 * (EIP-1193 4001 / 4100 / 4200, JSON-RPC -32602, EIP-5792 5700 / 5710 / 5740 / 5750 / 5760): the attempt is stamped
 * NOT_SENT. A disconnect (4900 / 4901) can be raised after the wallet relayed, so it is AMBIGUOUS with a named reason,
 * as is every other error: the request may have gone out, and reconcile decides. A node's words that it saw the
 * transaction ("already known", "known transaction", "nonce too low", "replacement transaction underpriced"), in the
 * error or anything nested in it, make it AMBIGUOUS RESPONSE_LOST whatever the code: a node can't see an unsigned
 * request (a v1 SDK called MetaMask's -32603 around "already known" a revert, which risks sending one save twice).
 * Otherwise insufficient funds (outside those codes) is AMBIGUOUS INSUFFICIENT_FUNDS.
 */
export function classifyWalletError(
  e: unknown,
  method: string,
  gasLimit?: bigint,
): { notSent: Reason } | { ambiguous: Reason } {
  const code = (e as { code?: unknown } | null)?.code;
  // A node saw it, under any code (a NOT_SENT one included): it may have gone out, so never "safe to send again".
  // First, before insufficient funds: an error that says both (a wallet reporting two endpoints' answers) is never a
  // funds refusal the same plan may be sent again for.
  const saw = saysNested(e, NODE_SAW_WORDS);
  if (saw !== undefined) return { ambiguous: nodeSawIt(saw) };
  // Refused for insufficient funds, whatever the code: still after signing (see insufficientFunds), so AMBIGUOUS.
  if (!NAMED_WALLET_CODES.has(code) && saysInsufficientFunds(e))
    return { ambiguous: insufficientFunds(gasLimit) };
  switch (code) {
    case 4001:
      return { notSent: reason("USER_REJECTED", "transient", "the wallet refused the request") };
    case 4100:
      return {
        notSent: reason(
          "WALLET_UNAUTHORIZED",
          "transient",
          `the wallet has not authorized this account or ${method} (4100): connect it, then try again`,
        ),
      };
    case 4200:
      return {
        notSent: reason(
          "WALLET_UNSUPPORTED",
          "never",
          method === "wallet_sendCalls"
            ? "the wallet does not support wallet_sendCalls (4200): the save goes on part by part"
            : `the wallet does not support ${method} (4200)`,
        ),
      };
    case -32602:
      return {
        notSent: reason(
          "WALLET_INVALID_PARAMS",
          "never",
          `the wallet rejected the ${method} parameters (-32602)`,
        ),
      };
    // EIP-5792's own refusals of a wallet_sendCalls request: nothing was sent. 5720 (duplicate bundle id) and 5730
    // (unknown bundle id) are deliberately absent. 5720 means a bundle with that id may already exist, so an earlier
    // attempt may have gone out: it must stay AMBIGUOUS (the default) and wait for reconcile. 5730 answers
    // wallet_getCallsStatus, never a send.
    case 5740:
      return {
        notSent: reason(
          "LIMIT_EXCEEDED",
          "after-replan",
          "the wallet refused a batch this large (5740): the save goes on in smaller batches",
        ),
      };
    case 5700:
    case 5710:
    case 5760:
      return {
        notSent: reason(
          "WALLET_UNSUPPORTED",
          "transient",
          `the wallet can't run this batch (${code}): the save goes on part by part`,
        ),
      };
    case 5750:
      return {
        notSent: reason(
          "USER_REJECTED",
          "transient",
          "the account upgrade for batching was declined (5750): the save goes on part by part",
        ),
      };
    case 4900:
      return {
        ambiguous: reason(
          "WALLET_DISCONNECTED",
          "after-reconcile",
          "the wallet lost its connection (4900): checking whether the save went out",
        ),
      };
    case 4901:
      return {
        ambiguous: reason(
          "WALLET_CHAIN_DISCONNECTED",
          "after-reconcile",
          "the wallet lost its connection to this chain (4901): checking whether the save went out",
        ),
      };
    default:
      return {
        ambiguous: reason(
          "RESPONSE_LOST",
          "after-reconcile",
          e instanceof Error ? e.message : "no response",
        ),
      };
  }
}

/** The wallet is not on the plan's chain or account: nothing is sent, and switching back lets the same save go on. */
export function walletMismatch(
  plan: { chainId: number; account: Address },
  chainId: number,
  accounts: readonly string[],
): Reason | null {
  if (chainId === plan.chainId && accounts.includes(plan.account)) return null;
  const why: string[] = [];
  if (chainId !== plan.chainId)
    why.push(`wallet is on chain ${chainId}, plan is for ${plan.chainId}`);
  if (!accounts.includes(plan.account)) why.push(`wallet account is not ${plan.account}`);
  return {
    ...reason("WALLET_MISMATCH", "transient", why.join("; ")),
    wallet: {
      expected: { chainId: plan.chainId, account: plan.account },
      actual: {
        chainId,
        account: accounts.includes(plan.account)
          ? plan.account
          : ((accounts[0] as Address | undefined) ?? null),
      },
    },
  };
}

/** Find revert data inside a JSON-RPC error (nodes nest it differently). */
function revertData(e: { data?: unknown }): unknown {
  const d = e.data as { data?: unknown } | string | undefined;
  return typeof d === "string" ? d : d?.data;
}

type Estimate = { gas: bigint } | { revert: RevertInfo };
/**
 * No estimate: why, in words. `rpcGasCap`: the lowest cap, when no endpoint that answered said anything but its own cap.
 * `onlyCaps`: at least one refused for its own cap, and so did every one that named a head: no other answer is to be had.
 * `reorged`: another block took the place of a head an endpoint had named.
 */
type NoEstimate = { unknown: string; rpcGasCap?: bigint; onlyCaps?: true; reorged?: Reason };

/**
 * A send with no estimate: RPC_ERROR, the estimate's own answer in the detail (a timeout, a node's refusal), and
 * rpcGasCap when every endpoint that answered caps eth_estimateGas below what this part needs (the lowest cap).
 * REORGED when that is why.
 */
export function noEstimate(est: NoEstimate): Reason {
  if (est.reorged) return est.reorged;
  return {
    ...reason("RPC_ERROR", "transient", `no gas estimate: ${est.unknown}`),
    ...(est.rpcGasCap !== undefined ? { rpcGasCap: est.rpcGasCap } : {}),
  };
}

/** The message of a JSON-RPC error a wallet wraps in `data` (MetaMask: -32603 "Internal JSON-RPC error."). */
const wrappedMessage = (d: unknown): string | undefined =>
  d !== null && typeof d === "object" && typeof (d as { message?: unknown }).message === "string"
    ? (d as { message: string }).message
    : undefined;

/**
 * An endpoint's own eth_estimateGas cap (Geth and reth's --rpc.gascap, default 50M), read from its refusal: "gas
 * required exceeds: 50000000" (Geth 1.17) or "gas required exceeds allowance (50000000)" (older Geth). Else undefined.
 */
export function rpcGasCapOf(message: string | undefined): bigint | undefined {
  const m = /gas required exceeds(?: allowance)?\s*[:(]?\s*(\d+)/i.exec(message ?? "");
  return m?.[1] ? BigInt(m[1]) : undefined;
}

/**
 * eth_estimateGas waits at least this long, whatever the client's read timeout (PM 2026-12-05): a 16 KiB part executes
 * ~60M gas, and a busy endpoint may take longer than a read to estimate it. Measured on the Sepolia rehearsal fork:
 * 0.25-1.4 s warm; 23-31 s on the first touch of a part's fresh slots (the fork fetching each from its upstream).
 */
export const ESTIMATE_TIMEOUT_MS = 30_000;

/**
 * eth_estimateGas for this plan, from the first endpoint that has an answer. `heads`: every head an endpoint named and that
 * the plan could be judged at, those included whose gas answer failed. What comes after them, an estimate of the next
 * endpoint or a read before the ask, is from no earlier block, and from a chain that holds each.
 */
export async function estimate(
  efs: Efs,
  plan: Plan,
  o: CallOpts = {},
): Promise<
  (Estimate | NoEstimate) & { attempts: readonly Attempt[]; heads: readonly NamedHead[] }
> {
  const heads: NamedHead[] = [];
  /** Endpoints that named a head, and those that refused for their own gas cap. */
  let named = 0;
  let capped = 0;
  const r = await onEndpoint<Estimate>(
    efs._internal.pool,
    async (s) => {
      // The estimate gate (chain/basis.ts sendAtHead): the endpoint's head, read in the same batch before the estimate
      // (one backend behind a balancer answers both), must be at the plan's basis or later and not below the read
      // floor; behind, the batch is sent again after the pin step's waits, then this estimate is not used (the next
      // endpoint, or no estimate and nothing sent). No block tag on the estimate: it judges at that head.
      const pool = efs._internal.pool;
      const before = [...heads];
      const at = await sendAtHead(
        s,
        plan.basis,
        () => highestOf(before, pool.floor.need("latest")),
        [
          {
            method: "eth_estimateGas",
            params: [{ from: plan.account, to: plan.ledger, data: plan.calldata }],
          },
          // Only where another endpoint named a head before this one: is it this one's block too?
          ...before.map((h) => ({
            method: "eth_getBlockByNumber",
            params: [`0x${h.blockNumber.toString(16)}`, false],
          })),
        ],
        { timeoutMs: Math.max(pool.timeoutMs, ESTIMATE_TIMEOUT_MS) },
      );
      if ("refused" in at ? at.named : true) named++;
      if ("refused" in at) {
        // Another block at the plan's own height, where an endpoint before this one named the plan's.
        const other =
          at.refused.code === "BASIS_STALE" &&
          before.some((h) => h.blockNumber === plan.basis.blockNumber);
        return other
          ? { ok: false, retryElsewhere: false, reason: replaced() }
          : { ok: false, retryElsewhere: true, reason: at.refused };
      }
      keepHead(heads, at.at);
      const [est, ...held] = at.outs;
      for (const [i, h] of before.entries()) {
        const same = h.blockNumber === at.at.blockNumber ? at.at : blockAt(held[i], h.blockNumber);
        if (!same)
          return {
            ok: false,
            retryElsewhere: true,
            reason: reason("RPC_ERROR", "transient", `no answer for block ${h.blockNumber}`),
          };
        if (same.blockHash !== h.blockHash)
          return { ok: false, retryElsewhere: false, reason: replaced() };
      }
      const out: RpcOutcome = est ?? {
        ok: false,
        kind: "transport",
        reason: reason("RPC_UNAVAILABLE", "transient", "no answer to eth_estimateGas"),
      };
      if (out.ok) {
        // Only a quantity: "" is not 0 gas, and "0x" never throws out of the pool. Else the next endpoint.
        const gas = quantityOf(out.result);
        return gas === undefined
          ? {
              ok: false,
              retryElsewhere: true,
              reason: reason("RPC_ERROR", "transient", "eth_estimateGas answered no quantity"),
            }
          : { ok: true, value: { gas } };
      }
      if (out.kind === "rpc") {
        const rev = decodeRevert(revertData(out));
        if (rev) return { ok: true, value: { revert: rev } };
        // The endpoint's own cap, not the call's fault (PM 2026-12-05): the next endpoint may have none. Read from the
        // node's error, or from the one a wallet wraps in `data` (-32603 "Internal JSON-RPC error."). Geth names its
        // search ceiling, the lowest of the block gas limit, --rpc.gascap and the per-transaction cap: only a number
        // between the chain's two limits is an endpoint's own; at either, every endpoint would refuse the same.
        const cap = rpcGasCapOf(out.message) ?? rpcGasCapOf(wrappedMessage(out.data));
        const chain = efs.deployment.chain;
        if (
          cap !== undefined &&
          cap > txGasCapOf(efs.deployment) &&
          (chain?.blockGasLimit == null || cap < chain.blockGasLimit)
        ) {
          capped++;
          return {
            ok: false,
            retryElsewhere: true,
            reason: {
              ...reason(
                "RPC_ERROR",
                "transient",
                `${s.port.label} caps eth_estimateGas at ${cap} gas`,
              ),
              rpcGasCap: cap,
            },
          };
        }
      }
      // a rate or quota limit is the endpoint's "not now": the next endpoint, as a read does
      return {
        ok: false,
        retryElsewhere: out.kind === "transport" || throttled(out),
        reason: out.reason,
      };
    },
    o,
  );
  const { attempts } = r;
  if (r.ok) return { ...r.value, attempts, heads };
  if (r.reason.code === "REORGED")
    return { unknown: r.reason.detail as string, reorged: r.reason, attempts, heads };
  const more = {
    ...(capped > 0 && capped === named ? { onlyCaps: true as const } : {}),
    attempts,
    heads,
  };
  // rpcGasCap only when every endpoint that answered refused for its cap (an unreached one counts neither way): the
  // lowest cap seen, and each capped endpoint named.
  const answered = attempts.filter((a) => a.reason && !NOT_REACHED.has(a.reason.code));
  const caps = answered.flatMap((a) => (a.reason?.rpcGasCap !== undefined ? [a.reason] : []));
  if (caps.length > 0 && caps.length === answered.length)
    return {
      unknown: caps.map((c) => c.detail).join("; "),
      rpcGasCap: caps.reduce(
        (m, c) => ((c.rpcGasCap as bigint) < m ? (c.rpcGasCap as bigint) : m),
        caps[0]?.rpcGasCap as bigint,
      ),
      ...more,
    };
  return { unknown: r.reason.detail ?? r.reason.code, ...more };
}

export { TX_GAS_CAP, txGasCapOf } from "./split.js";

/**
 * The fees a local account signs with, and a wallet on a fixed-fee chain is asked for. A moving (EIP-1559) base fee:
 * twice the latest plus the tip, room for it to rise for a few blocks. A fixed one (the deployment states
 * chain.baseFee.fixed): the latest block's base fee plus the tip, never doubled. An account must hold gas ×
 * maxFeePerGas to be admitted, and on a fixed-fee chain the doubled half is never charged, so it would only make a
 * funded account look unfunded. The document's figure only marks the fee as fixed: the block's is exact there, and a
 * runtime upgrade can move it either way (Humanode's went 10,000 → 4,300,000 → 715,000 gwei in autumn 2026), so a
 * stale figure is never signed, as a floor or otherwise.
 */
export function feesOf(f: { baseFee: bigint; priority: bigint; fixed?: boolean | undefined }): {
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
} {
  const maxFeePerGas = (f.fixed ? f.baseFee : f.baseFee * 2n) + f.priority;
  return { maxFeePerGas, maxPriorityFeePerGas: f.priority };
}

/** The FIXED_FEE_CHANGED notice: the block's base fee is not the document's chain.baseFee.fixed (either way). */
export function fixedFeeChanged(block: bigint, stated: bigint): Reason {
  return reason(
    "FIXED_FEE_CHANGED",
    "never",
    `this chain's base fee is ${block} wei, ${block > stated ? "above" : "below"} the ${stated} wei its deployment document states (chain.baseFee.fixed); the send used the chain's. Update the document.`,
  );
}

/**
 * The tip when the node doesn't answer eth_maxPriorityFeePerGas: 1 gwei (or the ceiling when that is lower), for a
 * local account and for a wallet on a fixed-fee chain alike. A node's own answer up to the ceiling is used as given, 0
 * included; one over it, the ceiling.
 */
const DEFAULT_TIP = 1_000_000_000n;
const GWEI = 1_000_000_000n;
/** The largest maxFeePerGas a transaction can carry (one EVM word). */
const MAX_FEE = 2n ** 256n - 1n;

/**
 * @internal A wei figure in gwei, as a person reads it: "250 gwei", "0.5 gwei", "1,234,567.5 gwei"; from 10^12 gwei,
 * in round figures ("about 5.79e+67 gwei").
 */
export function gweiText(wei: bigint): string {
  const whole = wei / GWEI;
  if (whole >= 10n ** 12n) {
    const s = whole.toString();
    let m = (BigInt(s.slice(0, 3)) + (Number(s[3]) >= 5 ? 1n : 0n)).toString();
    let e = s.length - 1;
    if (m.length > 3) {
      m = m.slice(0, 3);
      e += 1;
    }
    return `about ${`${m[0]}.${m.slice(1)}`.replace(/\.?0+$/, "")}e+${e} gwei`;
  }
  const frac = (wei % GWEI).toString().padStart(9, "0").replace(/0+$/, "");
  return `${whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",")}${frac ? `.${frac}` : ""} gwei`;
}

/** The TIP_OVER_CEILING notice: the node asked `suggested`, over the ceiling, and the send offered the ceiling. */
export function tipOverCeiling(suggested: bigint, ceiling: bigint): Reason {
  return {
    ...reason(
      "TIP_OVER_CEILING",
      "never",
      `the node asked ${gweiText(suggested)}; offered the ${gweiText(ceiling)} ceiling`,
    ),
    tip: { suggested, ceiling, used: ceiling },
  };
}

/**
 * The fees a send uses (feesOf), with its notices in order: FIXED_FEE_CHANGED when the block's fixed fee is not the
 * document's, TIP_OVER_CEILING when the node's tip was over the ceiling.
 */
type Fees = { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint; notices: Reason[] };

/** A SUBMITTED result's notice fields: the first, and all of them, or neither when there are none. */
const noticesOf = (n: readonly Reason[]): { notice?: Reason; notices?: readonly Reason[] } =>
  n[0] ? { notice: n[0], notices: n } : {};

/**
 * The attempt with the notices of the fees it is signed or asked with, replacing any it held (a send again after a
 * funds refusal reads the fees anew); none: no field.
 */
const withNotices = (r: AttemptRecord, n: readonly Reason[]): AttemptRecord => {
  const next: AttemptRecord = { ...r };
  if (n.length) next.notices = n;
  else delete next.notices;
  return next;
};

/** An AMBIGUOUS result's notices: the transaction may land at the fees they describe. None: no field. */
const noticesField = (n: readonly Reason[]): { notices?: readonly Reason[] } =>
  n.length ? { notices: n } : {};

/**
 * The fees from one endpoint's answers to eth_getBlockByNumber("latest") and eth_maxPriorityFeePerGas. Never
 * eth_feeHistory: on a fixed-fee chain it can predict below the fee (Humanode's predicts 625,000 gwei against a fixed
 * 715,000). There the block's base fee is the one used: a block without one is an endpoint fault, never a fee of 0
 * (that would sign the tip alone, and call the document stale). Only hex quantities count: a base fee that isn't one
 * is none, and a fault on any chain (an EIP-1559 block that names none, null or absent, counts as 0); a tip that
 * isn't one is no answer (DEFAULT_TIP). A tip over the ceiling (SendOpts.tipCeiling, else TIP_CEILING) is offered the
 * ceiling instead, never less, and says so (TIP_OVER_CEILING); a tip up to it is used as asked. Fees whose
 * maxFeePerGas would not fit one word (over 2^256 - 1) are a fault, whatever the ceiling. A fault tries the next
 * endpoint.
 *
 * @internal Exported only for tools/send-check.mjs, which signs with these exact fees; no entry point re-exports it.
 */
export function feesFrom(
  efs: Efs,
  block: RpcOutcome | undefined,
  tip: RpcOutcome | undefined,
  o: SendOpts,
): Step<Fees> {
  if (!block?.ok)
    return { ok: false, retryElsewhere: true, reason: reason("RPC_UNAVAILABLE", "transient") };
  const stated = efs.deployment.chain?.fixedBaseFee;
  const reported = (block.result as { baseFeePerGas?: unknown } | null)?.baseFeePerGas;
  const read = quantityOf(reported);
  if (read === undefined && (stated !== undefined || reported != null))
    return {
      ok: false,
      retryElsewhere: true,
      reason: reason("RPC_ERROR", "transient", "the latest block carries no base fee"),
    };
  const base = read ?? 0n;
  const ceiling = o.tipCeiling ?? TIP_CEILING;
  const fallback = DEFAULT_TIP < ceiling ? DEFAULT_TIP : ceiling;
  const suggested = tip?.ok ? quantityOf(tip.result) : undefined;
  const over = suggested !== undefined && suggested > ceiling;
  // Over the ceiling: the ceiling, never the no-answer fallback (a chain with a minimum tip refuses less than it asks).
  const priority = suggested === undefined ? fallback : over ? ceiling : suggested;
  const fees = feesOf({ baseFee: base, priority, fixed: stated !== undefined });
  if (fees.maxFeePerGas > MAX_FEE)
    return {
      ok: false,
      retryElsewhere: true,
      reason: reason(
        "RPC_ERROR",
        "transient",
        "the base fee and tip these answers give put maxFeePerGas over 2^256 - 1 wei",
      ),
    };
  const notices: Reason[] = [];
  if (stated !== undefined && base !== stated) notices.push(fixedFeeChanged(base, stated));
  if (over) notices.push(tipOverCeiling(suggested, ceiling));
  return { ok: true, value: { ...fees, notices } };
}

const LATEST_BLOCK = { method: "eth_getBlockByNumber", params: ["latest", false] } as const;
const TIP = { method: "eth_maxPriorityFeePerGas", params: [] } as const;

/**
 * The fees a wallet is asked for: on a fixed-fee chain (the document states chain.baseFee.fixed), the latest block's
 * base fee plus the node's tip, read just before the request; elsewhere undefined, and the wallet picks its own.
 */
async function walletFees(efs: Efs, o: SendOpts): Promise<PoolResult<Fees> | undefined> {
  if (efs.deployment.chain?.fixedBaseFee === undefined) return undefined;
  return onEndpoint(
    efs._internal.pool,
    async (s) => {
      const [block, tip] = await s.send([LATEST_BLOCK, TIP]);
      return feesFrom(efs, block, tip, o);
    },
    o,
  );
}

const quantity = (n: bigint): Hex => `0x${n.toString(16)}`;

/**
 * @internal This deployment's content Types (files-bytes/1 and files-span/1), lowercase, or undefined when its
 * document lacks either. inFlightTwin lets a content part go past a COMMITTED twin.
 */
export function contentTypesOf(d: {
  readonly typeIds: Readonly<Record<string, Hex>>;
}): ContentTypes | undefined {
  const bytes = d.typeIds["files-bytes/1"];
  const span = d.typeIds["files-span/1"];
  return bytes && span ? { bytes: lower(bytes), span: lower(span) } : undefined;
}

/** @internal The two content Types of a deployment (contentTypesOf). */
export interface ContentTypes {
  bytes: Hex;
  span: Hex;
}

/**
 * @internal A content part: at least one action, and every action a PUBLISH of this deployment's files-bytes/1 or
 * files-span/1. Published again, such a part only adds an occurrence, an admission row and postings to records that
 * are already there: the bytes, the record ids and every file read stay as they were.
 */
export function contentOnly(plan: Pick<Plan, "actions">, t: ContentTypes | undefined): boolean {
  if (!t || plan.actions.length === 0) return false;
  return plan.actions.every((a) => {
    const type = lower(a.typeId);
    return a.kind === ACTION.PUBLISH && (type === t.bytes || type === t.span);
  });
}

/** A plan's publication, its actions and bodies, as one key. */
const publicationOf = (plan: Pick<Plan, "actions" | "bodies">): string =>
  `${actionsHash(plan.actions)}:${plan.bodies.map((b) => b.toLowerCase()).join(",")}`;

/**
 * A stored plan's publication (its actions and bodies) as one key, or undefined when they are not well formed: another
 * record's damage is never a throw on this send.
 */
function storedPublication(plan: Pick<Plan, "actions" | "bodies">): string | undefined {
  try {
    return publicationOf(plan);
  } catch {
    return undefined;
  }
}

/** A save's whole publication: every part's actions and bodies, in order, part boundaries left out. */
const publicationKey = (parts: readonly Pick<Plan, "actions" | "bodies">[]): string =>
  `${actionsHash(parts.flatMap((p) => p.actions))}:${parts
    .flatMap((p) => p.bodies)
    .map((b) => b.toLowerCase())
    .join(",")}`;

/**
 * @internal The open attempt of another plan for the same publication (the same actions and bodies) from this
 * account, with its save when the journal knows it, or undefined. Open: on its way (SUBMISSION_POSSIBLE, SUBMITTED)
 * or COMMITTED and not yet final. A second plan of one publication (a double submit, or the same parts saved again)
 * has a new id, so the plan id alone can't stop it. While the first is unconfirmed the second's simulation passes,
 * and a PUBLISH repeats without any revert (the record only gains an occurrence), so a committed attempt is held too
 * until it is final. Read under the account's lock, so two sends can't both miss each other.
 *
 * One exception, a content part (contentOnly, with `content` this deployment's content Types): a COMMITTED twin does
 * not hold it. The twin's ledger nonce is spent, and the repeat only adds an occurrence, an admission row and postings
 * (bytes, ids and every file read unchanged), as it already did once the twin was final. A twin still
 * SUBMISSION_POSSIBLE or SUBMITTED holds it as before: the two may share the ledger nonce. Without `content`, every
 * part keeps the rule above.
 *
 * `relation`: "same-save" when the two saves are one publication (publicationKey of every part of each, in order:
 * the same thing saved again), else "shared-part" (another save that publishes this part too, e.g. the same bytes at
 * another path). A save is the open journal sequence that holds the plan's id; a plan sent outside one is its own
 * one-part save.
 *
 * Damage (issue 77): a record whose stored actions or bodies are not well formed is no twin; another record's damage
 * never makes this send throw. Past recovery, such a record is the nonce rule's: it holds every nonce, with the reason
 * that names discardDamagedAttempt.
 */
export async function inFlightTwin(
  journal: Journal,
  lock: string,
  plan: Plan,
  content?: ContentTypes,
  records?: readonly AttemptRecord[],
): Promise<
  { record: AttemptRecord; sequenceId?: Hex; relation: "same-save" | "shared-part" } | undefined
> {
  const mine = publicationOf(plan); // checked by checkPlan: a throw here is this plan's own damage
  const holding: ReadonlySet<AttemptStage> = contentOnly(plan, content)
    ? new Set(["SUBMISSION_POSSIBLE", "SUBMITTED"])
    : new Set(["SUBMISSION_POSSIBLE", "SUBMITTED", "COMMITTED"]);
  const record = (records ?? (await journal.unresolved(lock))).find(
    (r) =>
      r.planId !== plan.id &&
      holding.has(r.stage) &&
      !isDiscarded(r) && // no longer tracked: saving again is the person's choice, said when they discarded it
      storedPublication(r.plan) === mine, // a record's damaged actions or bodies make it no twin, never a throw
  );
  if (!record) return undefined;
  const open = await journal.openSequences(lock);
  const saveOf = (id: Hex) => open.find((q) => q.parts.some((p) => p.planId === id));
  const seq = saveOf(record.planId);
  const own = saveOf(plan.id);
  const relation =
    publicationKey(seq ? seq.parts : [record.plan]) === publicationKey(own ? own.parts : [plan])
      ? "same-save"
      : "shared-part";
  return { record, ...(seq ? { sequenceId: seq.sequenceId } : {}), relation };
}

/** @internal NOT_SENT's reason when the same publication is already open: the earlier attempt, structured. */
export const twinReason = (twin: {
  record: AttemptRecord;
  sequenceId?: Hex;
  relation: "same-save" | "shared-part";
}): Reason => ({
  ...reason(
    "ALREADY_ATTEMPTED",
    "after-reconcile",
    `${twin.relation === "same-save" ? "the same save" : "a part this save shares with another save"} is already ${twin.record.stage === "COMMITTED" ? "committed, not yet final" : "on its way"} (attempt ${twin.record.planId}): settle it from the ledger; this call sent nothing`,
  ),
  twin: {
    planId: twin.record.planId,
    stage: twin.record.stage as "SUBMISSION_POSSIBLE" | "SUBMITTED" | "COMMITTED",
    ...(twin.sequenceId ? { sequenceId: twin.sequenceId } : {}),
    relation: twin.relation,
  },
});

/** @internal An attempt of this journal that may still take a plan's ledger nonce (nonceInFlight). */
export interface NonceCandidate {
  record: AttemptRecord;
  sequenceId?: Hex;
  /**
   * Set when the record's lookup fields are damaged (lookup.ts). `recovered`: its calldata proves them, and it holds
   * `nonce` by `deadline`, both from the calldata. Otherwise it holds every nonce of the lock, and `nonce` is the
   * plan's that it holds back. Either way its recorded hash and receipt are not trusted.
   */
  damaged?:
    | { recovered: true; nonce: bigint; deadline: bigint }
    | { recovered: false; nonce: bigint };
}

/** @internal What holds a plan back under the nonce rule: the attempt, and whether it is "pending" or "unchecked". */
export interface NonceHold extends NonceCandidate {
  why: "pending" | "unchecked";
  /** Unchecked because no transaction hash was recorded (passable by name); broadcast is unknown. */
  unanswered?: true;
  detail?: string;
}

/**
 * @internal Every attempt of this journal that is on its way (SUBMISSION_POSSIBLE or SUBMITTED) with the ledger nonce
 * `plan` would use: the same lock key (chain, realm, ledger, account), the same principal and nonce, another plan id;
 * each with its save when the journal knows it. A part is planned just before it is sent, with the principal's nonce at
 * the latest block, so a second save started while the first one's transaction waits to be mined takes that
 * transaction's nonce: at most one of the two can be admitted, and the other reverts with its fee spent (PM ruling
 * 2026-12-11). Journal facts only: whether one still holds the nonce is decided by its receipt, read at the send
 * (nonceHold). A COMMITTED attempt has spent its nonce, so a plan of the same nonce is the ledger's to refuse (STALE).
 * Another journal's attempts (another app or device, a memoryJournal per tab) are not seen.
 *
 * Each record is validated, or its lookup recovered, before the nonces are compared (lookupOf, in this lock; issue
 * 77): the principal and nonce compared are the ones its calldata proves, never a stored field alone. Proven but stored
 * otherwise, it holds the proven nonce (`damaged.recovered`). Proving nothing, it holds every nonce of the lock until
 * it is settled or discarded, whatever its other fields say: which nonce it may take is unknown. A discarded one holds
 * nothing.
 */
export async function nonceInFlight(
  journal: Journal,
  lock: string,
  plan: Plan,
  unresolved?: readonly AttemptRecord[],
): Promise<NonceCandidate[]> {
  const principal = lower(plan.principal);
  const records: Omit<NonceCandidate, "sequenceId">[] = [];
  for (const r of unresolved ?? (await journal.unresolved(lock))) {
    if (r.planId === plan.id || (r.stage !== "SUBMISSION_POSSIBLE" && r.stage !== "SUBMITTED"))
      continue;
    if (isDiscarded(r)) continue;
    const look = lookupOf(r, lock, r.planId);
    if (look.status === "unrecoverable") {
      records.push({ record: r, damaged: { recovered: false, nonce: plan.nonce } });
      continue;
    }
    if (look.nonce !== plan.nonce || look.principal !== principal) continue;
    records.push(
      look.status === "intact"
        ? { record: r }
        : {
            record: r,
            damaged: { recovered: true, nonce: look.nonce, deadline: look.deadline },
          },
    );
  }
  if (records.length === 0) return [];
  const open = await journal.openSequences(lock);
  return records.map((c) => {
    const seq = open.find((q) => q.parts.some((p) => p.planId === c.record.planId));
    return { ...c, ...(seq ? { sequenceId: seq.sequenceId } : {}) };
  });
}

/**
 * @internal The nonce rule's decision, from what was read at the send. A candidate whose deadline is behind the chain's
 * latest block (`headTimestamp`, its timestamp) holds nothing: the ledger refuses it in any later block, mined or
 * not. Otherwise a candidate holds the plan while it can still take the nonce: no receipt yet ("pending"), a receipt
 * that could not be read or an invalid stored transaction hash ("unchecked"), or no recorded transaction hash
 * ("unchecked", `unanswered`). A matching receipt of either status ends its hold:
 * "success" moved the nonce (the plan is then the ledger's to refuse), "reverted" left it unspent, and that
 * transaction is dead short of a reorg. A holder with no recorded hash is passed only when `passHold` names it
 * (`passed`); nothing else is ever passed. A pending holder is named before an unchecked one. No head read: no
 * deadline is applied (fail closed). A zero deadline never expires:
 * the ledger's direct path reads 0 as no deadline.
 *
 * A damaged candidate (`damaged`, seen `{ damaged: true }`: its receipt is not read) holds "unchecked", after a pending
 * or unreadable one and before a hashless one, and passHold never passes it. Recovered, its deadline is the one its
 * calldata proves; past recovery, no deadline applies: it holds until it is settled or discarded.
 */
export function nonceHoldOf(
  read: readonly {
    candidate: NonceCandidate;
    seen: ReceiptSeen | { unread: string } | { noHash: true } | { damaged: true };
  }[],
  at: { headTimestamp?: bigint; passHold?: Hex } = {},
): { hold?: NonceHold; passed?: Hex } {
  const live = read.filter((x) => {
    const d = x.candidate.damaged;
    if (d && !d.recovered) return true; // which deadline it was signed with is unknown: never expired by one
    const deadline = d ? d.deadline : x.candidate.record.plan.deadline;
    return (
      at.headTimestamp === undefined ||
      typeof deadline !== "bigint" ||
      deadline === 0n || // the ledger reads 0 as no deadline (LedgerIngress)
      deadline >= at.headTimestamp
    );
  });
  const pending = live.find((x) => "status" in x.seen && x.seen.status === "none");
  if (pending) return { hold: { ...pending.candidate, why: "pending" } };
  const unread = live.find((x) => "unread" in x.seen);
  if (unread)
    return {
      hold: {
        ...unread.candidate,
        why: "unchecked",
        detail: (unread.seen as { unread: string }).unread,
      },
    };
  const damaged = live.find((x) => "damaged" in x.seen);
  if (damaged)
    return {
      hold: {
        ...damaged.candidate,
        why: "unchecked",
        detail: "its record is damaged",
      },
    };
  const named = at.passHold?.toLowerCase();
  const unanswered = live.filter((x) => "noHash" in x.seen);
  const held = unanswered.find((x) => x.candidate.record.planId.toLowerCase() !== named);
  if (held)
    return {
      hold: {
        ...held.candidate,
        why: "unchecked",
        unanswered: true,
        detail: "no transaction hash was recorded",
      },
    };
  const passed = unanswered[0]?.candidate.record.planId;
  return passed ? { passed } : {};
}

/**
 * @internal The nonce rule at the send (under the account's lock), for one plan or every part of a batch: each plan's
 * candidates (nonceInFlight), then one batched read for all of them, when there are any (no read otherwise): every
 * hashed candidate's receipt and the latest block (the chain's clock, for the deadlines). Each receipt is kept on its
 * attempt as a report (noteReceipt). Then the decision per plan (nonceHoldOf), in the plans' order.
 */
export async function nonceHolds(
  efs: Efs,
  journal: Journal,
  lock: string,
  plans: readonly Plan[],
  o: SendOpts = {},
  unresolved?: readonly AttemptRecord[],
): Promise<{ hold?: NonceHold; passed?: Hex }[]> {
  const each = await Promise.all(plans.map((p) => nonceInFlight(journal, lock, p, unresolved)));
  if (each.every((c) => c.length === 0)) return plans.map(() => ({}));
  // A damaged candidate's hash is not trusted: never read, never written back.
  const hashes = [
    ...new Set(
      each.flatMap((cs) =>
        cs.flatMap((c) =>
          !c.damaged && isTransactionHash(c.record.txHash) ? [lower(c.record.txHash)] : [],
        ),
      ),
    ),
  ];
  const got = await readReceiptsAt(efs, hashes, o);
  if (got.ok)
    for (const [k, h] of hashes.entries()) {
      const c = each
        .flat()
        .find(
          (x) => !x.damaged && isTransactionHash(x.record.txHash) && lower(x.record.txHash) === h,
        );
      if (c)
        await bestEffort(
          // Inside the send's own section: the lock is held (never taken again here).
          noteReceipt(journal, c.record.planId, h, got.value.receipts[k] as ReceiptSeen, {
            held: true,
          }).then(() => {}),
        );
    }
  const unread = got.ok
    ? ""
    : `its receipt could not be read (${got.reason.detail ?? got.reason.code})`;
  return each.map((candidates) =>
    nonceHoldOf(
      candidates.map((candidate) => {
        const { txHash } = candidate.record;
        if (candidate.damaged) return { candidate, seen: { damaged: true as const } };
        if (txHash === undefined) return { candidate, seen: { noHash: true as const } };
        // An unusable stored reply is unchecked, not pending or eligible for the hashless hold override.
        if (!isTransactionHash(txHash))
          return { candidate, seen: { unread: "its journaled transaction hash is unusable" } };
        if (!got.ok) return { candidate, seen: { unread } };
        const k = hashes.indexOf(lower(txHash));
        return { candidate, seen: got.value.receipts[k] as ReceiptSeen };
      }),
      {
        ...(got.ok ? { headTimestamp: got.value.headTimestamp } : {}),
        ...(o.passHold ? { passHold: o.passHold } : {}),
      },
    ),
  );
}

/** @internal NOT_SENT's reason when the nonce rule holds a plan (nonceHolds). */
export const nonceReason = (held: NonceHold): Reason =>
  held.damaged ? damagedNonceReason(held, held.damaged) : intactNonceReason(held);

const damagedNonceReason = (
  held: NonceHold,
  d: NonNullable<NonceCandidate["damaged"]>,
): Reason => ({
  ...reason(
    "NONCE_IN_FLIGHT",
    d.recovered ? "after-reconcile" : "after-review",
    d.recovered
      ? `an earlier save from this account (attempt ${held.record.planId}) has a damaged record; its ledger nonce ${d.nonce} was recovered from its calldata, and it holds that nonce until settled or the current head passes its verified deadline; its outcome can still be unknown (its recorded transaction hash and receipt are not trusted). This call sent nothing`
      : `an earlier save from this account (attempt ${held.record.planId}) has a record damaged past recovery: which ledger nonce it may take is unknown, so it holds every nonce of this account until it is settled or the person discards it (discardDamagedAttempt). It may already have been saved or could still go through. This call sent nothing`,
  ),
  nonceHolder: {
    planId: held.record.planId,
    stage: held.record.stage as "SUBMISSION_POSSIBLE" | "SUBMITTED",
    ...(held.sequenceId ? { sequenceId: held.sequenceId } : {}),
    nonce: d.nonce,
    why: "unchecked",
    damaged: true,
  },
});

const intactNonceReason = (held: NonceHold): Reason => ({
  ...reason(
    "NONCE_IN_FLIGHT",
    held.unanswered ? "after-review" : "transient",
    held.why === "pending"
      ? `an earlier save from this account is still on its way with the same ledger nonce ${held.record.plan.nonce} (attempt ${held.record.planId}, no receipt yet): only one of the two could land, so this call sent nothing; send again once it is mined`
      : held.unanswered
        ? `an earlier save from this account with the same ledger nonce ${held.record.plan.nonce} (attempt ${held.record.planId}) could not be checked: no transaction hash was recorded. Check your wallet activity and reconcile the earlier save. Reject any still-open request in your wallet. To send anyway, name the hold (passHold: ${held.record.planId}). Sending anyway can compete with a transaction the wallet may already have broadcast and cost a fee if one reverts. This call sent nothing`
        : `an earlier save from this account with the same ledger nonce ${held.record.plan.nonce} (attempt ${held.record.planId}) could not be checked: ${held.detail ?? "no receipt read"}; this call sent nothing`,
  ),
  nonceHolder: {
    planId: held.record.planId,
    stage: held.record.stage as "SUBMISSION_POSSIBLE" | "SUBMITTED",
    ...(held.sequenceId ? { sequenceId: held.sequenceId } : {}),
    nonce: held.record.plan.nonce,
    why: held.why,
    ...(held.unanswered ? { unanswered: true as const } : {}),
  },
});

export async function sendPlan(
  efs: Efs,
  journal: Journal,
  authorizer: Authorizer,
  plan: Plan,
  o: SendOpts = {},
): Promise<SendResult> {
  // First of all: a store this journal's lock can't guard takes no paid step (nothing journaled, no wallet).
  if (notExclusive(journal))
    return { kind: "efs.send", status: "NOT_SENT", planId: plan.id, reason: notExclusiveReason() };
  checkSendOpts(o);
  // The calldata a wallet is asked to sign is re-derived from the plan's own fields first (a stored plan included).
  checkPlan(efs, plan);
  const lock = lockKey(plan);
  const scope = journalScope(plan);
  checkReviewed(o.reviewedAdvisory, lock);
  // Set just before the first call that might broadcast. A journal fault before it means nothing was sent; after it
  // the outcome is AMBIGUOUS (the durable SUBMISSION_POSSIBLE record makes a re-send safe and reconcile decides).
  let mayHaveBroadcast = false;
  // The notices of the fees this send read (feesFrom): an AMBIGUOUS answer carries them too, since the transaction
  // may land at those fees (a swapped tip included).
  let feeNotices: readonly Reason[] = [];
  let got: SendResult | "BUSY";
  try {
    got = await journal.withLock(lock, o.waitForLock ?? false, async (): Promise<SendResult> => {
      // Re-read the journal under the lock: an attempt for this exact plan is never sent twice, except the same plan
      // after a funds refusal, while its deadline is far enough ahead (fundsResendable, resendWindow). The store's own
      // row (rawJournal: a save's scoped journal hides another scope's): a plan id names no chain, and another
      // journal scope's record under it is never replaced (PLAN_ID_TAKEN), nor read for an answer.
      const raw = rawJournal(journal);
      const row = await raw.get(plan.id);
      if (row && isOtherScopes(row, scope))
        return { kind: "efs.send", status: "NOT_SENT", planId: plan.id, reason: planIdTaken() };
      const prior = row;
      /**
       * The write-ahead, only over the row read above (Journal.replaceIf): two scopes' locks don't exclude each other,
       * so a record another scope wrote since is never overwritten. Undefined when written; else the answer.
       */
      const writeAhead = async (next: AttemptRecord): Promise<SendResult | undefined> => {
        if (journal.replaceIf) {
          if (await journal.replaceIf(row, next)) return undefined;
        } else {
          const now = await raw.get(plan.id);
          if (!(now && isOtherScopes(now, scope))) {
            await journal.put(next);
            return undefined;
          }
        }
        const now = await raw.get(plan.id);
        return now && isOtherScopes(now, scope)
          ? { kind: "efs.send", status: "NOT_SENT", planId: plan.id, reason: planIdTaken() }
          : { kind: "efs.send", status: "BUSY", planId: plan.id };
      };
      const resending =
        prior !== undefined && fundsResendable(prior) && (await resendWindow(efs, prior.plan, o));
      if (prior && prior.stage !== "PLANNED" && prior.stage !== "NOT_SENT" && !resending) {
        // Already SUBMITTED with a usable hash: the same answer, with the notices its fees were journaled with.
        return prior.stage === "SUBMITTED" && isTransactionHash(prior.txHash)
          ? {
              kind: "efs.send",
              status: "SUBMITTED",
              planId: plan.id,
              txHash: prior.txHash,
              ...noticesOf(storedNotices(prior.notices)),
            }
          : {
              kind: "efs.send",
              status: "AMBIGUOUS",
              planId: plan.id,
              reason: reason(
                "ALREADY_ATTEMPTED",
                "after-reconcile",
                fundsResendable(prior)
                  ? `refused for funds, with under ${RESEND_MARGIN_SECONDS} s left before its deadline: it is not sent again as the same plan; once reconcile proves it never went out (EXPIRED), Send again plans it anew`
                  : `journal stage ${prior.stage}`,
              ),
              // It may still land with the fees it was sent with: their notices stay with it (tip-ceiling review).
              ...(prior.stage === "SUBMISSION_POSSIBLE" || prior.stage === "SUBMITTED"
                ? noticesField(storedNotices(prior.notices))
                : {}),
            };
      }
      // This account's unsettled attempts, read once under the lock for the twin rule, the advisory and the nonce rule.
      const open = await journal.unresolved(lock);
      // The same publication under another plan, still in flight: nothing is sent, and the wallet is never asked.
      const twin = await inFlightTwin(journal, lock, plan, contentTypesOf(efs.deployment), open);
      if (twin)
        return { kind: "efs.send", status: "NOT_SENT", planId: plan.id, reason: twinReason(twin) };
      // A discarded attempt that may still land and that the person's review did not show: review again first.
      const fresh = unreviewed(open, o.reviewedAdvisory);
      if (fresh.length > 0)
        return {
          kind: "efs.send",
          status: "NOT_SENT",
          planId: plan.id,
          reason: advisoryChanged(
            advisoryFrom(lock, open, await journal.openSequences(lock)),
            fresh,
          ),
        };
      // Another publication of this account still unmined with this plan's ledger nonce: only one could land.
      const [nonce] = await nonceHolds(efs, journal, lock, [plan], o, open);
      if (nonce?.hold)
        return {
          kind: "efs.send",
          status: "NOT_SENT",
          planId: plan.id,
          reason: nonceReason(nonce.hold),
        };
      const passedHold = nonce?.passed;
      // The document's fee schedule must be the chain's: the gas limit is set by it.
      const fee = await scheduleCheck(efs, o);
      if (!fee.ok)
        return { kind: "efs.send", status: "NOT_SENT", planId: plan.id, reason: fee.reason };
      // A send certain to expire is never signed (a stalled chain, or a plan past its deadline): the estimate can't
      // tell, since it simulates at the old head's time.
      const expired = await expiryRefusal(efs, plan.deadline, o);
      if (expired)
        return { kind: "efs.send", status: "NOT_SENT", planId: plan.id, reason: expired };
      const est = await estimate(efs, plan, o);
      if ("revert" in est) {
        guardBuiltWrong(plan, est.revert);
        return {
          kind: "efs.send",
          status: "STALE",
          planId: plan.id,
          reasons: [`simulation reverts with ${revertName(est.revert)}`],
          revert: est.revert,
        };
      }
      // The limit per fee profile (gasLimitOf): on prague and osaka 25% over the estimate and never above the
      // per-transaction cap (EIP-7825: a node refuses a transaction by its gas LIMIT, not the gas it would use); on
      // amsterdam the cap bounds execution only and the state gas rides in the reservoir above it (EIP-8037).
      const cap = txGasCapOf(efs.deployment);
      const limit = "gas" in est ? planGasLimit(efs.deployment, plan, est.gas) : undefined;
      if (limit && !limit.ok && "gas" in est) {
        // Too big for one atomic transaction: not a stale plan. Nothing is sent; split, then send each part.
        const suggestedParts = limit.suggestedParts;
        return {
          kind: "efs.send",
          status: "NOT_SENT",
          planId: plan.id,
          reason: {
            ...reason(
              "OVER_TX_GAS_CAP",
              "after-replan",
              `${limit.detail}: split it into about ${suggestedParts} publications`,
            ),
            gas: { estimate: est.gas, cap, suggestedParts },
          },
          gas: { estimate: est.gas, cap, suggestedParts },
        };
      }
      const gas = limit?.ok ? limit.gas : undefined;
      // No estimate: nothing is sent, the journal untouched, and a wallet is never handed a send without a gas limit
      // to estimate through its own RPC, which has neither the failover nor the cap handling (PM 2026-12-05).
      if (gas === undefined && "unknown" in est)
        return { kind: "efs.send", status: "NOT_SENT", planId: plan.id, reason: noEstimate(est) };
      let record: AttemptRecord = {
        ...(resending && prior
          ? stamp(
              withoutSubmissionEvidence(prior),
              "SUBMISSION_POSSIBLE",
              "sent again after a funds refusal",
            )
          : {
              schema: "efs-sdk-attempt/1",
              planId: plan.id,
              plan,
              stage: "PLANNED",
              history: [],
            }),
        ...(passedHold ? { passedHold: { planId: passedHold, at: Date.now() } } : {}),
      };

      if (authorizer.kind === "eip1193") {
        const p = authorizer.provider;
        // Events are hints; this re-read is the check. A changed chain or account makes the plan stale.
        let chainId: number;
        let accounts: string[];
        try {
          chainId = Number.parseInt(String(await p.request({ method: "eth_chainId" })), 16);
          accounts = ((await p.request({ method: "eth_accounts" })) as string[]).map((a) =>
            a.toLowerCase(),
          );
        } catch (e) {
          return {
            kind: "efs.send",
            status: "NOT_SENT",
            planId: plan.id,
            reason: reason(
              "RPC_UNAVAILABLE",
              "transient",
              e instanceof Error ? e.message : "wallet unavailable",
            ),
          };
        }
        // Checked before the write-ahead record: a wallet that moved sends nothing and leaves the journal as it was.
        const moved = walletMismatch(plan, chainId, accounts);
        if (moved) return { kind: "efs.send", status: "NOT_SENT", planId: plan.id, reason: moved };
        // On a fixed-fee chain the request names its fees (walletFees), read last before the write-ahead record, so
        // an endpoint fault sends nothing and leaves the journal as it was. Elsewhere the wallet picks its own.
        const fees = await walletFees(efs, o);
        if (fees && !fees.ok)
          return { kind: "efs.send", status: "NOT_SENT", planId: plan.id, reason: fees.reason };
        feeNotices = fees?.value.notices ?? [];
        record = withNotices(stamp(record, "SUBMISSION_POSSIBLE"), feeNotices);
        const refused = await writeAhead(record); // write-ahead: from here on, a crash or lost response is AMBIGUOUS
        if (refused) return refused;
        mayHaveBroadcast = true;
        notify(o.onWalletRequest);
        try {
          const tx = {
            from: plan.account,
            to: plan.ledger,
            data: plan.calldata,
            ...(gas ? { gas: quantity(gas) } : {}),
            ...(fees
              ? {
                  maxFeePerGas: quantity(fees.value.maxFeePerGas),
                  maxPriorityFeePerGas: quantity(fees.value.maxPriorityFeePerGas),
                }
              : {}),
          };
          const reply = await p.request({ method: "eth_sendTransaction", params: [tx] });
          if (!isTransactionHash(reply))
            return {
              kind: "efs.send",
              status: "AMBIGUOUS",
              planId: plan.id,
              reason: reason(
                "RPC_ERROR",
                "after-reconcile",
                "the wallet answered no transaction hash",
              ),
              ...noticesField(feeNotices),
            };
          const hash = lower(reply);
          await bestEffort(
            ownWrite(journal, record, { ...stamp(record, "SUBMITTED"), txHash: hash }),
          );
          return {
            kind: "efs.send",
            status: "SUBMITTED",
            planId: plan.id,
            txHash: hash,
            ...noticesOf(feeNotices),
          };
        } catch (e) {
          const how = classifyWalletError(e, "eth_sendTransaction", gas);
          if ("notSent" in how) {
            const code = (e as { code?: unknown }).code;
            await bestEffort(
              ownWrite(
                journal,
                record,
                stamp(record, "NOT_SENT", `the wallet refused it before signing (${code})`),
              ),
            );
            return { kind: "efs.send", status: "NOT_SENT", planId: plan.id, reason: how.notSent };
          }
          if (how.ambiguous.code === "INSUFFICIENT_FUNDS")
            await bestEffort(
              ownWrite(
                journal,
                record,
                fundsRefusal(record, how.ambiguous.detail ?? "insufficient funds"),
              ),
            );
          return {
            kind: "efs.send",
            status: "AMBIGUOUS",
            planId: plan.id,
            reason: how.ambiguous,
            ...noticesField(feeNotices),
          };
        }
      }

      // Local account: sign here, broadcast through the endpoint pool. The tx hash is known before broadcast.
      const account = authorizer.account;
      if (lower(account.address) !== plan.account)
        return {
          kind: "efs.send",
          status: "STALE",
          planId: plan.id,
          reasons: [`account is ${account.address}, plan is for ${plan.account}`],
        };
      const fees = await onEndpoint(
        efs._internal.pool,
        async (s) => {
          const [n, block, tip] = await s.send([
            { method: "eth_getTransactionCount", params: [plan.account, "pending"] },
            LATEST_BLOCK,
            TIP,
          ]);
          if (!n?.ok)
            return {
              ok: false,
              retryElsewhere: true,
              reason: reason("RPC_UNAVAILABLE", "transient"),
            };
          // The nonce signed, so only a quantity a number holds exactly: "" is never nonce 0 (the node would answer
          // "nonce too low", and the send would read as one a node saw). Else the next endpoint.
          const nonce = quantityOf(n.result);
          if (nonce === undefined || nonce > BigInt(Number.MAX_SAFE_INTEGER))
            return {
              ok: false,
              retryElsewhere: true,
              reason: reason(
                "RPC_ERROR",
                "transient",
                "the account's pending nonce is not a quantity",
              ),
            };
          const f = feesFrom(efs, block, tip, o);
          return f.ok ? { ok: true, value: { nonce: Number(nonce), ...f.value } } : f;
        },
        o,
      );
      if (!fees.ok || !gas)
        return {
          kind: "efs.send",
          status: "NOT_SENT",
          planId: plan.id,
          reason: fees.ok ? reason("RPC_ERROR", "transient", "no gas estimate") : fees.reason,
        };
      feeNotices = fees.value.notices;
      const signed = await account.signTransaction({
        type: "eip1559",
        chainId: plan.chainId,
        nonce: fees.value.nonce,
        to: plan.ledger,
        data: plan.calldata,
        gas,
        maxFeePerGas: fees.value.maxFeePerGas,
        maxPriorityFeePerGas: fees.value.maxPriorityFeePerGas,
        value: 0n,
      });
      const txHash = keccak256(signed);
      record = { ...withNotices(stamp(record, "SUBMISSION_POSSIBLE"), feeNotices), txHash };
      const refused = await writeAhead(record);
      if (refused) return refused;
      mayHaveBroadcast = true;
      // Set when an endpoint failed in transport: it may have received and broadcast the signed transaction before
      // its response was lost, so a later endpoint's refusal proves nothing about the original.
      let lostAnEndpoint = false;
      const sent = await onEndpoint(
        efs._internal.pool,
        async (s) => {
          const out = await s.request("eth_sendRawTransaction", [signed]);
          if (!out.ok && out.kind === "transport") lostAnEndpoint = true;
          return out.ok
            ? { ok: true, value: out.result }
            : { ok: false, retryElsewhere: out.kind === "transport", reason: out.reason };
        },
        o,
      );
      if (!sent.ok) {
        // The node refused it for funds (the limit at these fees is more than the balance): named, still AMBIGUOUS,
        // and recorded so the same plan may go again, but only when that answer came from the first endpoint that
        // took the send. After a transport failure the original may be out: a lost response, waiting for reconcile.
        // So is an answer that also says a node saw it (NODE_SAW_WORDS): never a funds refusal to send again for.
        const said = sent.reason.detail ?? "";
        if (FUNDS_WORDS.test(said) && !NODE_SAW_WORDS.test(said) && !lostAnEndpoint) {
          const why = insufficientFunds(gas);
          await bestEffort(
            ownWrite(journal, record, fundsRefusal(record, why.detail ?? "insufficient funds")),
          );
          return {
            kind: "efs.send",
            status: "AMBIGUOUS",
            planId: plan.id,
            reason: why,
            ...noticesField(feeNotices),
          };
        }
        return {
          kind: "efs.send",
          status: "AMBIGUOUS",
          planId: plan.id,
          reason: reason(
            "RESPONSE_LOST",
            "after-reconcile",
            sent.reason.detail ?? sent.reason.code,
          ),
          ...noticesField(feeNotices),
        };
      }
      await bestEffort(ownWrite(journal, record, stamp(record, "SUBMITTED")));
      return {
        kind: "efs.send",
        status: "SUBMITTED",
        planId: plan.id,
        txHash,
        ...noticesOf(feeNotices),
      };
    });
  } catch (e) {
    if (!(e instanceof EfsFault) || e.code !== "JOURNAL_UNAVAILABLE") throw e;
    return mayHaveBroadcast
      ? {
          kind: "efs.send",
          status: "AMBIGUOUS",
          planId: plan.id,
          reason: reason("JOURNAL_UNAVAILABLE", "after-reconcile", e.message),
          ...noticesField(feeNotices),
        }
      : { kind: "efs.send", status: "NOT_SENT", planId: plan.id, reason: journalDown(e) };
  }
  return got === "BUSY" ? { kind: "efs.send", status: "BUSY", planId: plan.id } : got;
}

/** A record sent again is a new attempt: a prior signature's hash and receipt are not its evidence. */
const withoutSubmissionEvidence = (r: AttemptRecord): AttemptRecord => {
  const { receipt, txHash, ...rest } = r;
  void receipt;
  void txHash;
  return rest;
};

const journalDown = (e: EfsFault): Reason => reason("JOURNAL_UNAVAILABLE", "transient", e.message);

/** A journal write after broadcast: the durable SUBMISSION_POSSIBLE record already covers a failure here. */
async function bestEffort(write: Promise<void>): Promise<void> {
  try {
    await write;
  } catch {
    // The record stays SUBMISSION_POSSIBLE: a re-send answers AMBIGUOUS and reconcile settles it from the ledger.
  }
}

/**
 * A guard the ledger refuses for its shape (E_READSET_SHAPE) or because the Realm has no guard (E_UNSUPPORTED_GUARD)
 * is the SDK's own error, or a deployment document that lied about its capabilities past the execution-set check:
 * never a stale plan, so never planned again as one. INVARIANT, before any wallet request (nothing was sent).
 * E_READSET_STALE stays STALE: a guarded head moved since the plan (reprepare, like E_CAS).
 */
export function guardBuiltWrong(plan: Plan, revert: RevertInfo): void {
  if (revert.error !== "E_READSET_SHAPE" && revert.error !== "E_UNSUPPORTED_GUARD") return;
  throw new EfsFault(
    "INVARIANT",
    `the ledger refuses this plan's read-set guard (${revert.error}): the SDK built a guard it should not have; nothing was sent`,
    { details: { planId: plan.id, revert } },
  );
}
