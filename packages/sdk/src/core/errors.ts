// SPDX-License-Identifier: MIT
import type { DiscardAdvisory } from "../actions/advisory.js";
import type { Address, Hex } from "./hex.js";

/**
 * Why something is unknown, unsupported or failed. Plain data. Branch on `code`, `retry` and the structured fields,
 * never on `detail` (free text for logs and support, not a contract).
 *
 * `retry` says what can move it forward: "transient" (try the same thing again, e.g. Continue), "after-reconcile"
 * (settle from the ledger first, then try again), "after-replan" (this plan cannot proceed as it stands: plan
 * again from fresh state), "after-review" (the person must see what changed and choose to go on: RESPLIT's new
 * number of approvals, then resume), "never". For BUSY, "transient" means later, not at once: another call holds the
 * lock and may still be sending, and BUSY never means that call's work was cancelled.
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
   * - "unchecked": its receipt could not be read or its stored hash is unusable (fail closed). With `unanswered`, no
   *   transaction hash was recorded (retry "after-review"); the wallet may already have broadcast. Check wallet
   *   activity, reconcile the earlier save and reject any still-open request. SendOpts.passHold can name this planId
   *   to override the hashless hold, at the risk of competing with the earlier transaction and paying for a revert.
   * A receipt of either status ends the hold (a reverted transaction left the nonce unspent and can't land), and so
   * does a deadline behind the chain's latest block (the ledger refuses it in any later block).
   * - `damaged`: the holder's record is damaged ("unchecked"). Recovered from its calldata, it holds the nonce the
   *   calldata names (`nonce`) until settled or the current head passes its verified deadline; its outcome can still
   *   be unknown, and its recorded hash and receipt are not trusted (retry "after-reconcile"). Past recovery, it holds every nonce of the
   *   account (`nonce` is the refused plan's) until it is discarded (writer.discardDamagedAttempt; retry
   *   "after-review"). passHold never passes a damaged holder.
   */
  nonceHolder?: {
    planId: Hex;
    stage: "SUBMISSION_POSSIBLE" | "SUBMITTED";
    sequenceId?: Hex;
    nonce: bigint;
    why: "pending" | "unchecked";
    unanswered?: true;
    damaged?: true;
  };
  /**
   * Set on ADVISORY_CHANGED: this journal's discarded-attempt advisory for the send's lock, as read under the lock.
   * Show the review again with it, and hand it back (SendOpts.reviewedAdvisory) on the person's press.
   */
  advisory?: DiscardAdvisory;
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
   * No endpoint holds the block this read is pinned at: each one's eth_getBlockByHash, asked in the same batch as the
   * read's calls, answered null or another block (it may be unmapped, pruned or off the canonical chain), so nothing it
   * answered was used. Transient: read again (a fresh read takes a fresh block). A node a moment behind its own newest
   * block is waited for briefly first (chain/basis.ts PIN_WAITS_MS). A paged read at a cursor's block answers
   * BASIS_STALE instead, "read again from the start".
   */
  | "PIN_NOT_HELD"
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
  /**
   * Retry "never" (here): this journal's lock can't exclude every context that shares its store (indexedDbJournal
   * without Web Locks: a non-secure context), so two tabs could both send one save. Every paid step (runSequence,
   * resume, send, run, a batch) is refused before any plan is assigned or the wallet is asked: nothing was planned,
   * written or sent. Reads (reconcile, reconcileSequence, pending) still work. Save from a secure context (https, or
   * localhost).
   */
  | "JOURNAL_NOT_EXCLUSIVE"
  /**
   * The ruled word fold's data (its own chunk) could not be loaded, so a word with a non-ASCII character could not be
   * folded: nothing was read or planned. Transient (a chunk that didn't arrive): ask again; the load is retried.
   */
  | "FOLD_UNAVAILABLE"
  | "OVER_TX_GAS_CAP"
  /**
   * A part turned out too large for one transaction and the save cut it into smaller ones, which needs more wallet
   * approvals than the review said (`prompts`). Nothing more was sent: say "This save now needs N approvals (it was
   * M). Continue?" and resume on Continue. Earlier parts that committed stay saved (PARTIAL, "k of N saved").
   */
  | "RESPLIT"
  /** The ledger refuses the plan as it stands (see `revert`); plan again from fresh state. */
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
  /**
   * Transient: another call holds what this one needs. On a save (runSequence, resume, reconcileSequence, abandon, and
   * openJournal's reconcileSequence), another call owns it right now: this call asked no wallet and changed nothing, and
   * the progress is the save as last recorded (a background check: show nothing, check later). On a send or a reconcile's
   * write, another call held the account's lock: nothing was sent or written.
   */
  | "BUSY"
  /**
   * Retry "after-review": this save may hold a part already saved on chain that this device can't account for, so
   * the SDK never plans or sends it on its own. Either a part links a plan with no attempt record that its owner did
   * not assign, or the save was started by an SDK before the ownership marker (`ownership` absent) and has work left
   * that no record proves safe: a part with no plan (its link may have been lost: issue 81), or one to send again.
   * Its proven parts are still reconciled. `detail` names the possible second fee. The person's exits: check the
   * wallet's activity, then abandon (allowed) and start a separate save; resume never does that.
   */
  | "UNRESOLVED"
  | "NOT_YET_DECIDABLE"
  /**
   * Every endpoint offered a block older than one this client has already read (or than the read's `atLeast`), and
   * none caught up within the short wait: UNKNOWN rather than an older read. Retry; see `floor` and `served`. Also a
   * gas estimate refused by the estimate gate: the endpoint's head, read in the estimate's own batch, was below the
   * plan's basis or the read floor (`floor`: the block it needed; `served`: the head it had).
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
  /**
   * NOT_SENT, retry "after-review": an attempt this journal discarded (writer.discardDamagedAttempt) may still land, and
   * the review this send was handed (SendOpts.reviewedAdvisory) did not show it: a discard since the review (another
   * tab), a warning hidden when it was reviewed and turned back on since, or no advisory handed back at all. If it
   * lands first, this send could revert and still cost a fee. Nothing
   * was sent for this step and no wallet was asked; a save keeps the parts already paid for (NOT_STARTED or PARTIAL).
   * Show the review again with `advisory` and, on the person's press, send again with it (a save: resume, never a new
   * runSequence). An advisory that only shrank (an attempt since cleared, or a warning since hidden) never answers this.
   */
  | "ADVISORY_CHANGED"
  /**
   * NOT_SENT, retry "after-replan": this journal's record under the plan's id is another journal scope's (another
   * deployment, or the same one seeded again: a plan id names no chain, and the store keys records by plan id alone).
   * A local journal key is taken; the ledger refused nothing. Nothing was sent for this step, no wallet was asked, and
   * the other scope's record is left as it was (never read for an answer, never reconciled). Prepare a different plan
   * and review it. A plan made again at the same head, or with a fixed deadline, can have the same id: there is no
   * automatic retry.
   */
  | "PLAN_ID_TAKEN"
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
   * reconcile, UNKNOWN, retry "never": the attempt's record is damaged past recovery, so nothing was read and nothing
   * is decided: it may have gone out. A record whose principal, nonce or deadline is damaged is still read when its
   * calldata proves them (its lock, an exact re-encoding, and a digest equal to its plan id); only one where that chain
   * does not hold is RECORD_DAMAGED. The person's exit is writer.discardDamagedAttempt (DISCARDED). Sending that plan
   * is RECORD_DAMAGED too.
   */
  | "RECORD_DAMAGED"
  /**
   * Retry "never": the person discarded this attempt (writer.discardDamagedAttempt): its record was damaged past
   * recovery, and this device no longer tracks it. A local disposition, never a ledger verdict and never a transient
   * UNKNOWN: the transaction may still land. On reconcile (UNKNOWN), on discardDamagedAttempt itself, and on a save
   * holding such a part, which is then abandon-only. `detail` is what to tell the person.
   */
  | "DISCARDED"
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
  /**
   * Retry "never", on a poll-decided read (effectiveProperty, loadView, nameToShow; stage "poll"): an author's pointer
   * D(K) names something that does not decide this key here: not a poll's revision, a poll with no effect
   * (efs-poll/1), or one whose stated realm, subject, key or rule is not this read's. Never read as absence.
   */
  | "POLL_DOES_NOT_DECIDE_THIS"
  /**
   * UNAVAILABLE, retry "after-review" (acquireFile, issue 97 draft): the call's transfer budget (decoded bytes across
   * every attempt) is what stopped eligible work: a source not started because what was left could not cover the
   * file, or a body cut when a chunk passed it. Never a verdict on the file (see `transfer.untried`): a fresh read
   * with a new or larger budget is the host's call; the SDK never widens one itself.
   */
  | "TRANSFER_BUDGET_EXHAUSTED"
  /** UNAVAILABLE, retry "after-review" (acquireFile): the call's one total deadline passed, slow writes included. */
  | "DEADLINE_EXCEEDED"
  /**
   * STORAGE_FAILED, retry "after-review" (acquireFile): the host's staging failed (a short write, a failed begin,
   * finalize or cleanup, a staged copy that reads back other bytes). No other download was started after it.
   */
  | "STORAGE_FAILED"
  /**
   * QUOTA_EXCEEDED, retry "after-review" (acquireFile): the staging's estimate was under the file's size before any
   * request, or a write or finalize failed for quota. An estimate is not a reservation.
   */
  | "QUOTA_EXCEEDED"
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
  /**
   * The ruled word fold's data (its own chunk) could not be loaded (`cause`: the loader's error; details.retry
   * "transient"). Thrown by loadWordFold, and by a read whose result names the id of a place given as words, which
   * can't be known without the fold (topicItems, topicItemsMerged, subFolders, propertyOf, propertiesAt,
   * propertyAuthors). Every other read and planner returns it as UNKNOWN with reason FOLD_UNAVAILABLE. Ask again: the
   * load is retried.
   */
  | "FOLD_UNAVAILABLE"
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
