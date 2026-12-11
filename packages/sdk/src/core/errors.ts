// SPDX-License-Identifier: MIT
import type { Address, Hex } from "./hex.js";

/**
 * Why something is unknown, unsupported or failed. Plain data. Branch on `code`, `retry` and the structured fields,
 * never on `detail` (free text for logs and support, not a contract).
 *
 * `retry` says what can move it forward: "transient" (try the same thing again, e.g. Continue), "after-reconcile"
 * (settle from the ledger first, then try again), "after-replan" (this plan cannot proceed as it stands: plan
 * again from fresh state), "after-review" (the person must see what changed and choose to go on: RESPLIT's new
 * number of approvals, then resume), "never".
 */
export interface Reason {
  code: ReasonCode;
  retry: "never" | "transient" | "after-reconcile" | "after-replan" | "after-review";
  detail?: string;
  /** Set when the ledger refused the call (a simulated revert): which error, as far as the vendored tables know it. */
  revert?: RevertInfo;
  /**
   * Set on BEHIND: the lowest block the read may be served at (the highest this client has already read, or the
   * caller's `atLeast`), and the head each endpoint offered instead.
   */
  floor?: { blockNumber: bigint; blockHash?: Hex };
  served?: readonly { endpoint: string; blockNumber: bigint }[];
  /**
   * Set when the deployment document's fee schedule does not match the chain (UNSUPPORTED_PROFILE): the document's
   * schedule, every schedule the chain's storage pricing matches (`schedules`, in the SDK's order, the main
   * snapshot's before an edition's; empty: none this SDK knows), and the measured price of a fresh storage slot.
   * A price can match several (prague and shanghai price a slot alike), so a UI shows the whole list ("prague or
   * shanghai"), never `chain` alone. `chain` is `schedules[0] ?? null`, kept for older callers.
   */
  feeSchedule?: {
    document: string;
    chain: string | null;
    schedules: readonly string[];
    freshSlotGas: bigint;
  };
  /**
   * Set on OVER_TX_GAS_CAP: the estimate, the cap, and how many publications the work needs (so a page can say
   * "split into N"). A save re-splits a part of tag or folder statements itself; this is what it stopped at otherwise.
   */
  gas?: { estimate: bigint; cap: bigint; suggestedParts: number };
  /**
   * Set on PRIOR_PART_MOVED: which part was not sent (`index`, 0-based), the earlier part that wrote the mark
   * (`part`, 0-based), the mark (`parent` shows `child`; `position`), the head that part wrote (`revision`) and the
   * head read now (`found`: its state and revision).
   */
  prior?: {
    index: number;
    part: number;
    parent: Hex;
    child: Hex;
    position: Hex;
    revision: bigint;
    found: { state: number; revision: bigint };
  };
  /**
   * Set on UNGUARDED_HEADS. For a part sent with heads it relies on left out of its guard: which part (`index`,
   * 0-based), its attempt (`planId`) and the heads' positions, each read just before the send. With `off`: once per
   * save, this writer adds no read-set heads on this chain (its guard is off, or the chain has none); the earlier
   * parts' marks are read before each send, and no positions are named.
   */
  unguarded?: { index?: number; planId?: Hex; positions: readonly Hex[]; off?: true };
  /**
   * Set on STALE when heads the part relies on and its guard does not carry were read before the send and changed
   * (Plan.reads, or a funds resend's stored guard): their positions, lowercase.
   */
  moved?: readonly Hex[];
  /**
   * Set on CHAIN_STALLED: the chain's latest block, its timestamp, and how long ago that was by this device's clock
   * (seconds).
   */
  stall?: { headBlock: bigint; headTimestamp: bigint; secondsSinceHead: number };
  /**
   * On RPC_ERROR: every endpoint that answered refused eth_estimateGas for its own gas cap (Geth and reth's
   * --rpc.gascap, 50M by default), and this is the lowest cap seen. The part needs more; an endpoint without that
   * cap can estimate it. Parsed from that refusal only, and only a number between the chain's per-transaction cap and
   * its block gas limit (at either, it is the chain's own ceiling). Retry stays "transient": a load-balanced endpoint
   * can answer from an uncapped backend next time (publicnode's did, 5 times in 8 at 78M).
   */
  rpcGasCap?: bigint;
  /**
   * Set on RESPLIT: the wallet approvals the save needed before the cut and needs now, counted as the review counts
   * them (one per part, or the atomic EIP-5792 batches the parts pack into with a wallet that runs calls atomically).
   */
  prompts?: { before: number; now: number };
  /**
   * Set when a planner refuses more parts than its `maxParts` (status TOO_LARGE, code LIMIT_EXCEEDED): the limit, and
   * the publications the save needs, so a page can say "this file needs 267 parts" or offer to raise the limit.
   * `partsNeeded` is exact: the save was split, and planned with that limit it takes exactly that many.
   * `partsNeededAtLeast` is a floor: a file's bytes alone exceed the limit, so it was refused before splitting (the
   * floor is its bytes over the per-publication body limit; headers, spans and the finish can need more).
   */
  parts?:
    | { maxParts: number; partsNeeded: number }
    | { maxParts: number; partsNeededAtLeast: number };
  /**
   * Set on INSUFFICIENT_FUNDS when the send asked for a gas limit: the limit the wallet must hold enough to cover. A
   * save is charged only the gas it uses, which is usually less. Absent for a batch (the wallet sets each call's gas).
   */
  funds?: { gasLimit: bigint };
  /**
   * Set on TIP_OVER_CEILING: the tip the node asked (eth_maxPriorityFeePerGas), the ceiling it was over
   * (SendOpts.tipCeiling, else TIP_CEILING), and the tip the send offered instead (the ceiling), all in wei.
   */
  tip?: { suggested: bigint; ceiling: bigint; used: bigint };
  /** Set on WALLET_MISMATCH: the chain and account the plan needs, and what the wallet is on now. */
  wallet?: WalletMismatch;
  /**
   * Set on ALREADY_ATTEMPTED for a held-back repeat: the earlier attempt of the same publication that is still open,
   * its stage, and its save when the journal knows it. Settle that one (reconcileSequence(sequenceId), or
   * reconcile(planId)).
   *
   * `relation` says what the two saves are to each other, so a page never has to guess it from a file name:
   * - "same-save": the two saves are one publication. Every part of each (its actions and bodies, in order, wherever
   *   the parts are cut) is identical: the same thing saved again (a double click, another tab). "Already being saved."
   * - "shared-part": the held part is one the earlier save also publishes, and the two saves differ elsewhere: the
   *   same bytes in another file or at another path, or an edit that keeps the earlier one's opening bytes. Say that
   *   another save is publishing the same data, never "this is already being saved".
   * A save is the journal's open save (sequence) that holds the attempt; a plan sent outside a save is its own
   * one-part save.
   *
   * Which parts are held. A part's twin holds it while the twin may still go out (SUBMISSION_POSSIBLE, SUBMITTED: the
   * two may share the ledger nonce), and while it is COMMITTED and not yet final. One exception: a content part (every
   * action a PUBLISH of the deployment's files-bytes/1 or files-span/1) goes past a COMMITTED twin. Published again,
   * it adds one more occurrence, an admission row and postings to records already there; the bytes, the record ids
   * and every file read are unchanged. That already happened after the twin was final, so this only removes a wait:
   * it adds no new kind of state. Every other part (a BIND, a mark, a tag, a text/1 record) keeps the hold.
   */
  twin?: {
    planId: Hex;
    stage: "SUBMISSION_POSSIBLE" | "SUBMITTED" | "COMMITTED";
    sequenceId?: Hex;
    relation: "same-save" | "shared-part";
  };
  /**
   * Set on NONCE_IN_FLIGHT: the attempt of this journal that holds the ledger nonce the refused plan would use, its
   * stage (SUBMISSION_POSSIBLE or SUBMITTED), its save when the journal knows it, the nonce, and `why`, read at the send:
   * - "pending": its transaction has no receipt yet ("still on its way"). Once it is mined, resume: the part is planned
   *   again, at the next nonce if it was admitted.
   * - "unchecked": its receipt could not be read ("could not be checked": held anyway, fail closed; try again), or
   *   `unanswered`: it has no transaction hash, because the wallet was asked and never answered (a hidden prompt, a
   *   reload mid-prompt), so the wallet may still send it (retry "after-review"). Ask the person to reject that
   *   request in the wallet first; to send anyway, send again with SendOpts.passHold set to this planId.
   * A receipt of either status ends the hold (a reverted transaction left the nonce unspent and can't land), and so
   * does a deadline behind the chain's latest block (the ledger refuses it in any later block).
   */
  nonceHolder?: {
    planId: Hex;
    stage: "SUBMISSION_POSSIBLE" | "SUBMITTED";
    sequenceId?: Hex;
    nonce: bigint;
    why: "pending" | "unchecked";
    unanswered?: true;
  };
}

/** A contract revert, decoded only as far as the vendored contracts tables allow. Nothing here is guessed. */
export interface RevertInfo {
  /** The 4-byte error selector. */
  selector: Hex;
  /** The error's name from the vendored errors table (e.g. "E_CAS"); absent when the selector is not in it. */
  error?: string;
  /**
   * The error's arguments, present only when they decode cleanly against the vendored ABI. uints are bigint: plain
   * JSON.stringify throws on them, so serialize reasons with `toJson`.
   */
  args?: readonly unknown[];
}

/** The wallet moved off the plan's chain or account. Nothing was sent; switch back and send again. */
export interface WalletMismatch {
  expected: { chainId: number; account: Address };
  /**
   * `account` is the plan's account when the wallet still offers it (only the chain is wrong), else the wallet's first
   * connected account, or null when it offers none.
   */
  actual: { chainId: number; account: Address | null };
}

export type ReasonCode =
  | "RPC_UNAVAILABLE"
  | "RPC_ERROR"
  | "CHAIN_MISMATCH"
  | "BASIS_STALE"
  /**
   * NOT_SENT: no block since before the plan's deadline (by this device's clock), so any block that could include it
   * would be stamped past it (E_EXPIRED) and the fee spent for nothing. `stall` says how long since the last block:
   * "the network hasn't made a block for N minutes". Wait for the chain (a dev chain: mine a block), then send again.
   */
  | "CHAIN_STALLED"
  /** An admission was undone by a reorg; in a save, the part is in flight again and may be re-included. Wait. */
  | "REORGED"
  | "LIMIT_EXCEEDED"
  /**
   * Every endpoint that answered (at least one) refused, for its size, a read the deployment document's limits allow:
   * the document's limits don't match this chain. Sending less won't help; the document needs fixing. (One endpoint
   * refusing while another answers is that endpoint's fault: the read moves on. Wrong-chain and unreachable endpoints
   * never answered, and count neither way.)
   */
  | "LIMITS_MISMATCH"
  | "NOT_VERIFIED_DEPLOYMENT"
  | "UNSUPPORTED_PROFILE"
  | "GATEWAY_UNAVAILABLE"
  | "DIGEST_MISMATCH"
  | "POLICY_BLOCKED"
  | "INVALID_RESUME_TOKEN"
  | "TOO_LARGE"
  | "JOURNAL_UNAVAILABLE"
  | "OVER_TX_GAS_CAP"
  /**
   * A part turned out too large for one transaction and the save cut it into smaller ones, which needs more wallet
   * approvals than the review said (`prompts`). Nothing more was sent: say "This save now needs N approvals (it was
   * M). Continue?" and resume on Continue. Earlier parts that committed stay saved (PARTIAL, "k of N saved").
   */
  | "RESPLIT"
  /**
   * A folder mark an earlier part of this save wrote, and this part relies on, no longer shows its folder (released or
   * hidden since, e.g. by a tidy-up on another device): this part was not sent (`prior` names the earlier
   * part and the place). The save stops there (PARTIAL; the earlier parts stay saved): plan the save again, and it
   * marks the folders again. Say "A folder this save needs changed since it started. Review it again?".
   */
  | "PRIOR_PART_MOVED"
  /**
   * A notice (not a refusal), told once a part is submitted: it was sent with heads it relies on read just before its
   * send but left out of its guard (`unguarded`: the part, the attempt, the positions), for room in its read set, for
   * another principal's grid, or because it alone was over the cap with them. A change there between that read and
   * admission is not refused. With `unguarded.off`, once per save: this writer adds no read-set heads on this chain.
   */
  | "UNGUARDED_HEADS"
  /**
   * The ledger refuses the plan as it stands (see `revert`); or, before a part of a save is sent, a head its planner
   * decided on that is left out of its guard (read at the send instead) is not the head it was planned on (no
   * `revert`; the detail names the positions). Plan again from fresh state.
   */
  | "STALE"
  /** The wallet is on another chain or account than the plan (see `wallet`). Nothing was sent. */
  | "WALLET_MISMATCH"
  /** A part undone by a reorg is now proven not committed. Sending it again (resume) is the person's choice. */
  | "REORGED_DROPPED"
  | "USER_REJECTED"
  /** NOT_SENT: the wallet refused before signing (EIP-1193 4100, 4200; JSON-RPC -32602). */
  | "WALLET_UNAUTHORIZED"
  | "WALLET_UNSUPPORTED"
  | "WALLET_INVALID_PARAMS"
  /** AMBIGUOUS: the wallet lost its connection (4900, 4901), possibly after relaying. Reconcile decides. */
  | "WALLET_DISCONNECTED"
  | "WALLET_CHAIN_DISCONNECTED"
  /**
   * AMBIGUOUS: the wallet or its node refused the transaction for insufficient funds, after signing (a wallet that
   * queued it could still send it). The account must hold enough for the gas limit (`funds.gasLimit`), though a save is
   * charged only what it uses. Reconcile decides before it can be sent again.
   */
  | "INSUFFICIENT_FUNDS"
  /** A part that was sent was never committed and is proven so past its deadline. Sending again is the person's call. */
  | "EXPIRED"
  | "BUSY"
  | "NOT_YET_DECIDABLE"
  /**
   * Every endpoint offered a block older than one this client has already read (or than the read's `atLeast`), and
   * none caught up within the short wait: UNKNOWN rather than an older read. Retry; see `floor` and `served`.
   */
  | "BEHIND"
  /**
   * The same publication is already on its way, or committed and not yet final (see `twin`: a content part goes past
   * a committed one), or a funds-refused plan is too close to its deadline to send again: settle it from the ledger
   * first; nothing was sent.
   */
  | "ALREADY_ATTEMPTED"
  /**
   * NOT_SENT: another save from this account is still unmined with the same ledger nonce, or its receipt could not be
   * checked (see `nonceHolder`): a part is planned with the nonce at the latest block, and only one of the two could be
   * admitted, the other reverting with its fee spent. Nothing was sent and no wallet was asked; the save is NOT_STARTED
   * (or PARTIAL). Once that one is mined, resume: the part is planned again.
   */
  | "NONCE_IN_FLIGHT"
  /** A part of the save is in flight (sent and not decided): reconcile it before abandoning the save. */
  | "IN_FLIGHT"
  /** The wallet's or the node's answer to a send was lost: it may have gone out (AMBIGUOUS). Reconcile decides. */
  | "RESPONSE_LOST"
  /** The caller's own AbortSignal ended the read (an unverified fetch). */
  | "ABORTED"
  /** The reader cancelled the stream (an unverified fetch). */
  | "CANCELLED"
  /** The caller's input can never work as given (e.g. actions and bodies of different lengths). */
  | "INVALID"
  /** reconcile: this journal holds no attempt with that plan id. */
  | "NOT_IN_JOURNAL"
  /**
   * INVALID, retry "transient": no record has this id at the block read (`detail` names it). It may be newer than that
   * block, or this endpoint may lag, so read again (with `atLeast` once a save names its block). A record of another
   * Type is UNSUPPORTED_PROFILE, retry "never".
   */
  | "NO_RECORD"
  /**
   * A notice, never a failure (SendResult SUBMITTED `notice`, the "notice" SequenceEvent): the chain's base fee is not
   * the one its deployment document states (chain.baseFee.fixed), above or below. The send went at the block's fee;
   * the document needs updating. Wei figures in `detail` only.
   */
  | "FIXED_FEE_CHANGED"
  /**
   * A notice, never a failure (SendResult SUBMITTED `notice`, the "notice" SequenceEvent): the node's tip was over the
   * ceiling (SendOpts.tipCeiling, else TIP_CEILING, 100 gwei), so the send offered the ceiling instead. `detail` says
   * it ("the node asked 250 gwei; offered the 100 gwei ceiling"); the figures are in `tip`.
   */
  | "TIP_OVER_CEILING"
  /**
   * UNKNOWN, retry "never" in this SDK: the Lens names everyone (EVERYONE) and this read does not honour it yet. `detail`
   * names the slice that brings it (S2 tags and texts, S3a files in a folder, S3b sub-folders, S4 a file at a path).
   * Nothing was read: never a Lens-only answer passed off as everyone's. Read with the Lens's authors alone meanwhile.
   */
  | "EVERYONE_NOT_YET"
  /**
   * UNKNOWN, retry "transient": a read of an all-authors list stopped before the list's end, at the caller's budget.
   * The reason carries `next` (EveryoneUnfinished): read on from it. Never "nothing more".
   */
  | "UNFINISHED"
  /**
   * UNKNOWN, retry "after-replan": an everyone read's cursor failed its seal (files/cursor-seal.ts): it was changed, or
   * another client made it. Nothing was read on from it: read again from the start, with no cursor.
   */
  | "CURSOR_REFUSED"
  /**
   * Retry "never": the Lens is the everyone token alone, and this read never reads everyone (settings, names and
   * labels, properties, hides, joins, a poll). It answers as if no listed author said anything, with no request; a
   * client can tell the person to add someone to their view.
   */
  | "NO_LISTED_AUTHORS"
  /**
   * Retry "never", on a refused view (ViewLens.refused): its sources name the everyone token. A view names authors;
   * everyone is the reader's own choice, last in their Lens. The page reads on under the explicit Lens.
   */
  | "VIEW_NAMES_EVERYONE"
  | (string & Record<never, never>);

export function reason(code: ReasonCode, retry: Reason["retry"], detail?: string): Reason {
  return detail === undefined ? { code, retry } : { code, retry, detail };
}

export type FaultCode =
  | "MISUSE"
  | "ABORTED"
  | "LIMIT"
  | "INVARIANT"
  | "JOURNAL_UNAVAILABLE"
  /**
   * A plan or a save in the journal (or a plan an app handed in) is not what it recorded: its calldata or digest
   * doesn't match its own fields, its parts don't hash to the parts it recorded, or the plan stored for a part is not
   * that part's publication. Thrown before any wallet request: nothing was sent. Say "This save's record is
   * damaged. Nothing was sent." with Discard (abandon), never Send again.
   */
  | "RECORD_DAMAGED"
  | "STREAM_FAILED"
  | (string & Record<never, never>);

/**
 * The only thing the SDK throws: caller misuse, the caller's own abort, a bad caller-supplied limit, an attempt
 * journal that cannot be read or written, a byte stream that cannot continue (STREAM_FAILED: a stream has no other
 * way to report), or an internal invariant failure. Expected uncertainty (UNKNOWN, PARTIAL, unavailable bytes, wallet refusals) is
 * always returned as data instead.
 */
export class EfsFault extends Error {
  override readonly name: "EfsFault" = "EfsFault";
  readonly code: FaultCode;
  readonly details: Readonly<Record<string, unknown>> | undefined;
  /**
   * Set on every fault thrown out of runSequence and resume (see SequenceFault): the save's id, whether this call may
   * have broadcast, and whether any part of the save may be on chain. Undefined on every other fault.
   */
  readonly sequenceId: Hex | undefined;
  readonly mayHaveSent: boolean | undefined;
  readonly sequenceMayHaveSent: boolean | undefined;
  constructor(
    code: FaultCode,
    message: string,
    options?: { details?: Record<string, unknown>; cause?: unknown; sequence?: SequenceFault },
  ) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.code = code;
    this.details = options?.details;
    this.sequenceId = options?.sequence?.sequenceId;
    this.mayHaveSent = options?.sequence?.mayHaveSent;
    this.sequenceMayHaveSent = options?.sequence?.sequenceMayHaveSent;
  }
}

/**
 * Where a save stood when runSequence or resume threw, set as plain properties on the EfsFault. A throw is never
 * "nothing was saved" by itself: read these, and when either flag is true, reconcile the save by `sequenceId` once the
 * cause is fixed (e.g. on the next start).
 */
export interface SequenceFault {
  /** The save's id once its record exists (always for resume). */
  sequenceId?: Hex;
  /** This call may have broadcast something: it wrote a part's write-ahead record before the throw. */
  mayHaveSent: boolean;
  /**
   * Some part of this save may be on chain, from this call or an earlier one (a part committed, or sent and not
   * yet decided). True when the save's record could not be read.
   */
  sequenceMayHaveSent: boolean;
}

export function misuse(message: string, details?: Record<string, unknown>): EfsFault {
  return new EfsFault("MISUSE", message, details ? { details } : undefined);
}

/** Minimal structural AbortSignal: the DOM and Node signals both satisfy it. */
export interface AbortSignalLike {
  readonly aborted: boolean;
  readonly reason?: unknown;
  addEventListener(type: "abort", listener: () => void, options?: { once?: boolean }): void;
  removeEventListener(type: "abort", listener: () => void): void;
}
export interface CallOpts {
  signal?: AbortSignalLike;
  /**
   * Read at this block or a later one: for a block this client can't know about (another tab, a worker, a link that
   * carries a basis, a save's `visibleAt`). Below it the read fails over, waits briefly, then is UNKNOWN BEHIND. With
   * `blockHash`, a basis whose canonical block at that height is another says so in `basis.reorgedSince`.
   */
  atLeast?: { blockNumber: bigint; blockHash?: Hex };
}

/**
 * `p`, unless the caller's signal fires first: then the caller's own ABORTED. For a promise shared between callers,
 * which runs on no caller's signal: one caller's abort must never become every later caller's answer.
 */
export function untilAborted<T>(p: Promise<T>, signal: AbortSignalLike | undefined): Promise<T> {
  if (!signal) return p;
  const fault = () => new EfsFault("ABORTED", "aborted by the caller", { cause: signal.reason });
  if (signal.aborted) return Promise.reject(fault());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(fault());
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}

/** Throw the caller's own abort reason (an AbortError) if the signal has fired. */
export function throwIfAborted(signal: AbortSignalLike | undefined): void {
  if (signal?.aborted) {
    throw new EfsFault("ABORTED", "aborted by the caller", { cause: signal.reason });
  }
}
