// SPDX-License-Identifier: MIT
// The attempt journal: durable before its promise resolves. Every write records SUBMISSION_POSSIBLE before the wallet
// call that might broadcast, so a crash or a lost response can never leave an attempt that looks safe to re-send.
import { misuse, type Reason, reason } from "../core/errors.js";
import { type Address, type Hex, isWord, lower } from "../core/hex.js";
import { fromJson, toJson } from "../core/json.js";
import { clearTimer, clone, setTimer } from "../core/platform.js";
import type { PartGuardHead } from "./guard.js";
import type { PlanInput } from "./plan.js";
import type { ActionData, EffectView, Plan } from "./types.js";

export type AttemptStage =
  | "PLANNED"
  | "SUBMISSION_POSSIBLE"
  | "SUBMITTED"
  | "NOT_SENT"
  | "COMMITTED"
  | "NOT_COMMITTED_PROVEN";

/** A block by height and hash: where something was seen, so a read at or after it (on the same chain) sees it too. */
export interface BlockRef {
  blockNumber: bigint;
  blockHash: Hex;
}

/**
 * A transaction receipt as one endpoint reported it: a REPORT, never a stage. "success" or "reverted": the receipt's
 * status, and `at`, the block the transaction is in (a reorg can move it out, so it is not final and proves nothing the
 * ledger hasn't). "none": no receipt yet when read, at `readAt` (milliseconds since the epoch, this device's clock; a
 * missing receipt names no block). Only the nonce rule acts on it, and only on a receipt it reads itself at the send.
 */
export type ReceiptSeen =
  | { status: "success" | "reverted"; at: BlockRef }
  | { status: "none"; readAt: number };

/**
 * @internal A stored block that can be a read floor: a 32-byte hash and a block number from 0 to 2^53 - 1. Anything
 * else is damage (a hand-edited or foreign record), never passed to a read as `atLeast`.
 */
export const plausibleBlock = (b: unknown): b is BlockRef => {
  const x = b as { blockNumber?: unknown; blockHash?: unknown } | null | undefined;
  return (
    typeof x?.blockNumber === "bigint" &&
    x.blockNumber >= 0n &&
    x.blockNumber <= BigInt(Number.MAX_SAFE_INTEGER) &&
    isWord(x.blockHash)
  );
};

export interface AttemptRecord {
  schema: "efs-sdk-attempt/1";
  planId: Hex;
  plan: Plan;
  stage: AttemptStage;
  txHash?: Hex;
  publication?: bigint;
  /**
   * On COMMITTED: false while the admission is not yet at a finalized block (it could still be reorged out);
   * true once it is. Absent on records from older SDKs, which are treated as final.
   */
  final?: boolean;
  /**
   * On COMMITTED: the block reconcile first saw the admission at (at or after its inclusion). Reconcile reads at or
   * after it, so an endpoint behind it is UNKNOWN BEHIND, never "reorged out"; a canonical block at that height with
   * another hash is a reorg. Replaced when a reorg moves the admission, dropped when it undoes it. Absent on records
   * from SDKs before it: only the finalized read moves those (never an absence at the latest block). The same shape
   * as a sequence part's.
   */
  committedAt?: BlockRef;
  /**
   * The notices of the fees this attempt was signed or asked with (TIP_OVER_CEILING, FIXED_FEE_CHANGED), written with
   * its write-ahead record and replaced when it is sent again: sending a SUBMITTED attempt again returns them. Absent
   * when there were none, and on records from SDKs before it (no notices).
   */
  notices?: readonly Reason[];
  /**
   * The last receipt read for `txHash` (ReceiptSeen), with the hash it was read for: a report only, never read to decide
   * anything. Written by a receipt wait, the nonce rule's read and a sequence's reconcile; absent when none was read
   * (a failed read writes nothing), and on records from SDKs before it.
   */
  receipt?: ReceiptSeen & { txHash: Hex };
  /**
   * Set when the caller named an earlier attempt with no recorded transaction hash (SendOpts.passHold) and sent past
   * its nonce hold: that attempt's planId, and when. This does not establish whether it broadcast.
   */
  passedHold?: { planId: Hex; at: number };
  /**
   * Set by writer.discardDamagedAttempt on an attempt whose record is damaged past recovery (reconcile answers
   * RECORD_DAMAGED): when this device stopped tracking it. A local disposition, not a ledger verdict: the stage, plan,
   * hash and history stay as they were, and the transaction may still land. A discarded attempt is no longer pending,
   * holds no ledger nonce, is never sent again, and its save is abandon-only. Absent otherwise.
   *
   * `lock`: the lock the discard ran under (the save's own lock for a part; the attempt's for a standalone one), so a
   * record whose plan lock fields are damaged is still found under its owner (attemptLock). Absent on a discard
   * written before 0.1 had it: that record is found by its plan's lock, and a discard written before the owner lock
   * whose plan scope is unusable is not reliably discoverable (issue 90).
   */
  discarded?: {
    at: number;
    lock?: string;
    /**
     * Set once, by writer.reconcile, when the attempt's own calldata proves its lookup (lookupOf without its save's
     * part) and a finalized block shows it can never land again: ADMITTED (its admission is there), NONCE_TAKEN
     * (another plan's is), DEADLINE_PASSED (past its nonzero deadline, with none). Never removed (issue 90).
     */
    cleared?: DiscardClear;
    /** Set while the person hides its warning (writer.hideDiscardWarning; kind (a) only). Changes no evidence. */
    hidden?: { at: number };
  };
  /**
   * Each stage change, in order. `refusal`: set on a SUBMISSION_POSSIBLE entry when the wallet or node refused the
   * send for a reason that may let the same plan go again (INSUFFICIENT_FUNDS; see send.ts fundsResendable).
   */
  history: readonly { stage: AttemptStage; at: number; detail?: string; refusal?: string }[];
  /** Unknown fields from newer SDKs are preserved here on rewrite. */
  extensions?: Record<string, unknown>;
}

/**
 * The journal scope of a deployment: `efs:<chain id>@<genesis block hash>:<realm>:<ledger>`, or without `@…` when its
 * document names no genesis.blockHash. A dev chain seeded again keeps the chain id, realm and ledger, never that hash,
 * so its scope is new and an earlier chain's records stay inert. Records written before the hash joined the key
 * (`efs:<chain id>:…`) share no scope that names one.
 */
export function journalScope(
  d: Pick<Plan, "chainId" | "realmId" | "ledger" | "genesisBlockHash">,
): string {
  const chain = d.genesisBlockHash ? `${d.chainId}@${d.genesisBlockHash}` : `${d.chainId}`;
  return `efs:${chain}:${d.realmId}:${d.ledger}`.toLowerCase();
}

/**
 * The attempt journaled under `planId` in this journal scope, or undefined (none, or another scope's). A plan id is
 * the ledger's intent digest and names no chain id, ledger or genesis: on a dev chain seeded again the same
 * publication at the same nonce and deadline has the same id, and the earlier chain's record must never answer for it.
 */
export async function attemptIn(
  journal: Pick<Journal, "get">,
  planId: Hex,
  scope: string,
): Promise<AttemptRecord | undefined> {
  const r = await journal.get(planId);
  return r && !isOtherScopes(r, scope) ? r : undefined;
}

/**
 * True only when a stored plan names a scope, well formed, that is not `scope`. A record whose plan can't be read
 * (absent, damaged, from a custom journal) is never taken as another chain's: it may have gone out, so it still
 * answers (fail closed: no second send, no re-split of a part a wallet may hold).
 */
const inOtherScope = (plan: unknown, scope: string): boolean => {
  const p = plan as Partial<Plan> | null | undefined;
  if (!p) return false;
  const { chainId, realmId, ledger, genesisBlockHash: g } = p;
  if (typeof chainId !== "number" || typeof realmId !== "string" || typeof ledger !== "string")
    return false;
  if (g !== undefined && typeof g !== "string") return false;
  return (
    journalScope({ chainId, realmId, ledger, ...(g ? { genesisBlockHash: g } : {}) }) !== scope
  );
};

/** `journal`, with `get` answering only for attempts in this journal scope (attemptIn). */
export function scopedJournal(journal: Journal, scope: string): Journal {
  return wrapping(journal, {
    ...bound(journal),
    get: (planId) => attemptIn(journal, planId, scope),
  });
}

/** The store under the SDK's own wrappers (scopedJournal, a save's write-ahead watch): see rawJournal. */
const wrapped = new WeakMap<Journal, Journal>();
/** @internal Record that `outer` is the SDK's wrapper of `inner`; returns `outer`. */
export const wrapping = (inner: Journal, outer: Journal): Journal => {
  wrapped.set(outer, inner);
  return outer;
};
/**
 * @internal The journal under the SDK's own wrappers: its `get` sees every scope's row. For the plan-id check only
 * (PLAN_ID_TAKEN); never for an answer, a reconcile or any public read.
 */
export const rawJournal = (j: Journal): Journal => {
  let at = j;
  for (let next = wrapped.get(at); next; next = wrapped.get(at)) at = next;
  return at;
};

/**
 * @internal PLAN_ID_TAKEN's reason: the store's record under this plan id is another journal scope's (another
 * deployment, or the same one seeded again). A local journal key is taken, not an on-chain refusal. Codex's words.
 */
export const planIdTaken = (): Reason =>
  reason(
    "PLAN_ID_TAKEN",
    "after-replan",
    "Another deployment has a saved transaction record with this plan ID. Nothing was sent for this step. Prepare a different plan and review it.",
  );

/**
 * @internal The journal's lock is not exclusive across contexts, so the SDK's conditional writes go through replaceIf
 * and replaceSequenceIf (one atomic step in the store). Otherwise they are a read and a put under the lock, as every
 * write was before 0.1: a journal wrapped to observe `put` or `putSequence` still sees every write.
 */
export const atomicWrites = (j: Journal): boolean => j.crossContext === false;

/**
 * @internal The journal's lock can't exclude every context sharing its store (crossContext false: indexedDbJournal
 * without Web Locks). Every paid step is refused on it before any plan is assigned or the wallet is asked (PR 83,
 * Codex): a conditional write protects a record, but not a send between a plan's assignment and its write-ahead.
 */
export const notExclusive = (j: Journal): boolean => j.crossContext === false;

/** @internal JOURNAL_NOT_EXCLUSIVE's reason: nothing was planned, written or sent; reads still work. */
export const notExclusiveReason = (): Reason =>
  reason(
    "JOURNAL_NOT_EXCLUSIVE",
    "never",
    "this page has no lock shared by its tabs (no Web Locks: a non-secure context), so a save here could be sent twice: nothing was planned or sent. Save from a secure page (https, or localhost); checking saves still works here",
  );

/** @internal `j`'s methods bound to it, its optional conditional writes included when it has them. */
export const bound = (j: Journal): Journal => {
  const ifAttempt = j.replaceIf?.bind(j);
  const ifSequence = j.replaceSequenceIf?.bind(j);
  return {
    durable: j.durable,
    ...(j.crossContext !== undefined ? { crossContext: j.crossContext } : {}),
    put: (r) => j.put(r),
    get: (id) => j.get(id),
    unresolved: (lock) => j.unresolved(lock),
    putSequence: (r) => j.putSequence(r),
    getSequence: (id) => j.getSequence(id),
    openSequences: (lock) => j.openSequences(lock),
    withLock: (lock, wait, fn) => j.withLock(lock, wait, fn),
    ...(ifAttempt ? { replaceIf: ifAttempt } : {}),
    ...(ifSequence ? { replaceSequenceIf: ifSequence } : {}),
  };
};

/** A well-formed lock key (lockKey's form): efs:<chain id>[@<genesis>]:<realm>:<ledger>:<account>, lower case. */
const LOCK_KEY = /^efs:\d+(@0x[0-9a-f]{64})?:0x[0-9a-f]{64}:0x[0-9a-f]{40}:0x[0-9a-f]{40}$/;
/** @internal True for a string in lockKey's form. */
export const isLockKey = (s: unknown): s is string => typeof s === "string" && LOCK_KEY.test(s);

/**
 * The lock an attempt is listed under (Journal.unresolved): its discard's owner lock (`discarded.lock`) when it is a
 * well-formed lock key, else the lock its plan names (lockKey(record.plan)). A custom Journal keys `unresolved` on
 * this; one that keys on lockKey(record.plan) finds what it found before 0.1, so a discarded part whose plan lock
 * fields are damaged is found only through its open save (issue 90).
 */
export const attemptLock = (r: Pick<AttemptRecord, "plan" | "discarded">): string => {
  const owner = (r.discarded as { lock?: unknown } | null | undefined)?.lock;
  return isLockKey(owner) ? owner : lockKey(r.plan);
};

/**
 * @internal A discard from before the owner lock (`discarded` with no lock) gaining its owner when the person discards
 * it again from its open save: that save's lock (issue 90). Only the lock is added: the plan, stage, hash and history
 * stay as they are.
 */
export const withOwnerLock = (r: AttemptRecord, lock: string): AttemptRecord => ({
  ...r,
  discarded: { ...(r.discarded as { at: number }), lock },
});

/** A discarded attempt's clear (AttemptRecord.discarded.cleared): what a finalized block proved, and which block. */
export type DiscardClear = { by: "ADMITTED" | "NONCE_TAKEN" | "DEADLINE_PASSED"; at: BlockRef };

/** @internal The record's well-formed clear (`discarded.cleared`), or undefined: a malformed one clears nothing. */
export function clearOf(r: Pick<AttemptRecord, "discarded">): DiscardClear | undefined {
  const c = (r.discarded as { cleared?: unknown } | null | undefined)?.cleared as
    | { by?: unknown; at?: unknown }
    | undefined;
  if (!c || (c.by !== "ADMITTED" && c.by !== "NONCE_TAKEN" && c.by !== "DEADLINE_PASSED"))
    return undefined;
  const at = c.at as BlockRef | undefined;
  if (!plausibleBlock(at)) return undefined;
  return { by: c.by, at: { blockNumber: at.blockNumber, blockHash: lower(at.blockHash) } };
}

/** @internal The journal scope a lock key names (the key without its account). */
export const scopeOfLock = (lock: string): string => lock.slice(0, lock.lastIndexOf(":"));

/**
 * @internal True when a stored record is another journal scope's: its discard's owner lock names another scope, or
 * else its plan does (inOtherScope). A plan id names no chain, so two scopes can share one (a dev chain seeded again),
 * and the store keys records by plan id alone. A record whose owner can't be read is never another's (fail closed).
 */
export const isOtherScopes = (
  r: Pick<AttemptRecord, "plan" | "discarded">,
  scope: string,
): boolean => {
  const owner = (r.discarded as { lock?: unknown } | null | undefined)?.lock;
  return isLockKey(owner) ? scopeOfLock(owner) !== scope : inOtherScope(r.plan, scope);
};

/** The lock key: one submission at a time per (chain, realm, deployment, account), in the journal scope. */
export function lockKey(
  plan: Pick<Plan, "chainId" | "realmId" | "ledger" | "genesisBlockHash" | "account">,
): string {
  return `${journalScope(plan)}:${plan.account}`.toLowerCase();
}

/**
 * A save's own lock (docs/adr/0006): one owner per save, keyed by its deployment and account (the save's `lock`,
 * lockKey) and its sequence id, lower-cased. Every call that changes the save holds it for the whole call, and takes
 * the account's lock only inside it, never the other way round.
 */
export function sequenceLockKey(lock: string, sequenceId: Hex): string {
  return `${lock}:sequence:${sequenceId}`.toLowerCase();
}

/**
 * A save split into several publications (writer.runSequence). The only success is COMPLETE (every part
 * committed). PARTIAL: some parts committed, then it stopped; continue with writer.resume. ABANDONED: the caller
 * gave up; parts already committed stay on chain (they cannot be undone).
 */
export type SequenceState = "NOT_STARTED" | "IN_FLIGHT" | "PARTIAL" | "COMPLETE" | "ABANDONED";

/**
 * A run of a part's actions that must stay in one publication (a folder entry's actions, a topic's registration, one
 * tag statement), with the effect that describes it. The parts of a save may be re-split only between units.
 */
export interface PartUnit {
  /** How many consecutive actions the unit holds. */
  actions: number;
  /** What the unit does, as the part's effects say it (`args.part` / `args.parts` are renumbered on a re-split). */
  effect: EffectView;
}

export interface SequencePart {
  actions: readonly ActionData[];
  bodies: readonly Hex[];
  effects: readonly EffectView[];
  /**
   * Where the part may be cut (its actions, in order, as indivisible runs), set by the folder and tag planners. A part
   * without units (a file's content, a record written before units existed) is never re-split.
   */
  units?: readonly PartUnit[];
  /** How many times the part this one came from was re-split (0 or absent for a planned part). Bounded. */
  splitDepth?: number;
  /** The part's own deadline window (PlanInput.deadlineSeconds), applied each time it is planned. */
  deadlineSeconds?: number;
  /**
   * The part's read-set guard (PlanInput.guard): each head its actions write or were decided from, with the expected
   * snapshot computed when the save was planned and the index of its action. An afterMark template is resolved
   * from the earlier publication before signing. A re-split piece carries its own actions' heads only.
   */
  guard?: readonly PartGuardHead[];
  /** The deployment, principal and nonce reviewed with the empty-folder counts, never refreshed on resume. */
  unpinAt?: NonNullable<PlanInput["unpinAt"]>;
  /** The planner's estimate of the part in an atomic batch (batchGasOf), and its whole gas on amsterdam. */
  gas?: number;
  total?: number;
  /** The plan sent (or about to be sent) for this part; a part is planned just before it is sent. */
  planId?: Hex;
  /**
   * The plan id this part was given by the save's one owner (docs/adr/0006), written with `planId` before any wallet
   * request. While it equals `planId`, an attempt record missing for that plan proves the owner stopped before the
   * send (a refusal or a crash before its write-ahead), so the part may be planned again. Absent on records from SDKs
   * before it, or different (another writer replaced `planId`): a missing attempt then proves nothing, and the part
   * stays UNRESOLVED, never planned again on its own.
   */
  ownedPlanId?: Hex;
  /** That plan's deadline (unix seconds): the ledger refuses it in any block later than this. */
  deadline?: bigint;
  /** The latest block the last reconcile of that plan read. */
  checkedAt?: { blockNumber: bigint; timestamp: bigint };
  /** True once the ledger admitted this part's plan. */
  committed?: boolean;
  /**
   * The block reconcile first saw this part committed at (its basis: at or after the inclusion block). Cleared when a
   * reorg undoes the admission. A read at or after it sees this part.
   */
  committedAt?: BlockRef;
  /** True once that admission is at a finalized block. */
  final?: boolean;
  publication?: bigint;
  /**
   * True while this part is uncommitted because a reorg undid its admission: in flight again while `planId` is
   * set (REORGED), proven dropped once it is not (REORGED_DROPPED). Cleared when it commits or is planned again.
   */
  reorged?: true;
  /**
   * True once a part that was sent (past its write-ahead) and never committed is proven not committed past its
   * deadline, without a reorg (EXPIRED). Cleared when it is planned again.
   */
  expired?: true;
  /**
   * True once the person discarded this part's attempt (writer.discardDamagedAttempt: its record is damaged past
   * recovery). `planId` stays: the part is never reconciled, planned or sent again, and the save is abandon-only
   * (DISCARDED). Other parts are untouched.
   */
  discarded?: true;
  /**
   * The notices of the fees its current attempt was signed or asked with: that attempt record's `notices`, copied each
   * time the save reads the attempt, so a save with no onProgress, or resumed in another process, still has them.
   * Cleared when the part is planned again or its attempt never went out (NOT_SENT). Absent when there are none, and
   * on records from SDKs before it.
   */
  notices?: readonly Reason[];
}

/**
 * What a save is for, so a UI can name it and hold new saves per file. Display and blocking data only: it never
 * changes what is planned or sent. Set when runSequence starts; records written before it have none.
 */
export type SequenceEffect =
  | {
      kind: "files.edit";
      /** The file (subject) being edited. */
      file: Hex;
      /** The revision the edit creates. */
      revision: Hex;
    }
  /**
   * Your HEAD on `file` moved to an existing `revision` (planAdoptRevision: nothing published). It holds new saves of
   * that file as an edit does.
   */
  | { kind: "files.adopt"; file: Hex; revision: Hex }
  /** A new file `name` in `folder` (a files-directory/1 record id): the file's subject and first revision. */
  | { kind: "files.create"; folder: Hex; name: string; file: Hex; revision: Hex }
  /** A new folder `name` in `folder`: its directory record id (its permanent link). */
  | { kind: "files.createFolder"; folder: Hex; name: string; directory: Hex }
  /** Entries moved or renamed: each from (folder, name) to (toFolder, toName), and what it points at. */
  | {
      kind: "files.move";
      moves: readonly { folder: Hex; name: string; toFolder: Hex; toName: string; target: Hex }[];
    }
  /** Entries removed (hide: masked rather than released). */
  | {
      kind: "files.remove";
      hide: boolean;
      entries: readonly { folder: Hex; name: string; target: Hex }[];
    }
  /** Entries restored to the target each had before it was removed. */
  | { kind: "files.restore"; entries: readonly { folder: Hex; name: string; target: Hex }[] }
  /** Hardlinks: one more entry for each existing file (target), at (folder, name); nothing is released. */
  | { kind: "files.link"; entries: readonly { folder: Hex; name: string; target: Hex }[] }
  /** Your hides removed (Unhide): each name falls through to the next author's entry again. */
  | { kind: "files.unhide"; entries: readonly { folder: Hex; name: string }[] }
  /** Names hidden (planHideEntries), each with the author whose entry the hide covers when the planner knew it. */
  | { kind: "files.hide"; entries: readonly { folder: Hex; name: string; author?: Hex }[] }
  /** Things filed in a topic or home (tags.tag, n ≥ 0) or said not to be (tags.deny, n < 0), with the number. */
  | { kind: "tags.tag" | "tags.deny"; topic: Hex; number: number; targets: readonly Hex[] }
  /** Statements taken back (back to "said nothing"). */
  | { kind: "tags.untag"; topic: Hex; targets: readonly Hex[] }
  /** Only registration parts (a save whose statements never came): the topics it registers. */
  | { kind: "tags.register"; topics: readonly Hex[] }
  /** A label of a topic or home in one language, or (remove) its RELEASE. */
  | { kind: "tags.label"; subject: Hex; lang: string; remove: boolean }
  /**
   * A property of any subject (planProperty): the subject's id, the key (its propertyKey id and its text), and what was
   * stated (`target`), or (remove) its RELEASE.
   */
  | { kind: "tags.property"; subject: Hex; key: Hex; name: string; remove: boolean; target?: Hex }
  /** "Same as" or "broader than" between two topics, or (remove) its RELEASE. */
  | { kind: "tags.same" | "tags.broader"; subject: Hex; other: Hex; remove: boolean }
  /**
   * A setting at a place (planSetting): the place's id, the key (its propertyKey id and its name), and what was
   * published: a value (`target`), a release of yours, or a block.
   */
  | {
      kind: "settings.setting";
      place: Hex;
      key: Hex;
      name: string;
      action: "publish" | "release" | "block";
      target?: Hex;
    }
  /**
   * Another location published for bytes (planAddLocation): its files-external/1 record, the locator as published,
   * and the bytes' sha256 and size (a decimal string). Any file whose revision has that sha256 and size can be read
   * from it.
   */
  | { kind: "files.addLocation"; descriptor: Hex; locator: string; sha256: Hex; size: string }
  /**
   * A location withdrawn (planWithdrawLocation): its files-external/1 record, the admission withdrawn (your first
   * publication of it, a decimal string), the bytes' sha256 and size, and the locator as published (absent when it may
   * never be shown: an encrypted Swarm reference carries its key).
   */
  | {
      kind: "files.withdrawLocation";
      descriptor: Hex;
      admission: string;
      sha256: Hex;
      size: string;
      locator?: string;
    };

export interface SequenceRecord {
  schema: "efs-sdk-sequence/1";
  sequenceId: Hex;
  /** What the save is for (see SequenceEffect); absent on records written before it, or when no single file. */
  effect?: SequenceEffect;
  /** The submission lock key of the account (lockKey). */
  lock: string;
  chainId: number;
  realmId: Hex;
  ledger: Address;
  account: Address;
  /**
   * The chain's genesis block hash, recorded with the first `committedAt`: a part's block is a read floor only on the
   * chain it was recorded on (a reset dev chain keeps its chain id and addresses, never its genesis).
   */
  genesisHash?: Hex;
  parts: readonly SequencePart[];
  /**
   * keccak256 of the parts' content (actions, bodies, effects, units, split depth, deadline window) as this SDK last
   * set them (at runSequence, and at a re-split): resume refuses parts that don't hash to it (RECORD_DAMAGED), so a save
   * never sends parts other than the ones it recorded. Absent on records written before 0.1 had it; those resume as
   * before.
   */
  partsHash?: Hex;
  state: SequenceState;
  /**
   * The ownership generation the save was created under, written in its first record, before anyone can see it: 1
   * (0.1's one-owner rule, ADR 0006). Kept by every rewrite and split; never added to an older save. Absent: a save
   * started by an older SDK, whose unassigned or unproven work is never continued on its own (UNRESOLVED).
   */
  ownership?: 1;
  /** COMPLETE and every part's admission at a finalized block ("Saved" rather than "Saved · confirming"). */
  final?: boolean;
  /**
   * The most parts one wallet request may carry for this save, lowered when an atomic EIP-5792 batch failed in a
   * way its size may explain (1: part by part). Absent: only the gas budget limits a batch.
   */
  batchMax?: number;
  history: readonly { state: SequenceState; at: number; detail?: string }[];
  /** Unknown fields from newer SDKs are preserved here on rewrite. */
  extensions?: Record<string, unknown>;
}

/** Open: not abandoned, and not COMPLETE-and-final (a COMPLETE save stays open until it is final). */
export const isOpenSequence = (s: SequenceRecord): boolean =>
  s.state !== "ABANDONED" && !(s.state === "COMPLETE" && s.final !== false);

export interface Journal {
  /** Durable before it resolves. Replaces the record for `planId`. */
  put(record: AttemptRecord): Promise<void>;
  get(planId: Hex): Promise<AttemptRecord | undefined>;
  /**
   * Attempts not yet settled (see isSettled: a COMMITTED attempt not yet final counts) listed under the lock key:
   * attemptLock(record) === lock, so a discarded record is found under its owner lock.
   */
  unresolved(lock: string): Promise<AttemptRecord[]>;
  /** Durable before it resolves. Replaces the sequence record for `sequenceId`. */
  putSequence(record: SequenceRecord): Promise<void>;
  getSequence(sequenceId: Hex): Promise<SequenceRecord | undefined>;
  /** Open sequences (isOpenSequence) for the given lock key, or for every lock when it is omitted. */
  openSequences(lock?: string): Promise<SequenceRecord[]>;
  /**
   * Run `fn` holding the lock named `lock`, or return "BUSY" if `wait` is false and it is held. The SDK takes two kinds
   * of lock (docs/adr/0006): an account's submission lock (lockKey) for every attempt write, and a save's own lock
   * (sequenceLockKey), always before the account's, for the whole of a call that changes that save. Any string may be
   * a lock name, and the lock must exclude every caller that shares the store (every tab, worker and process).
   */
  withLock<T>(lock: string, wait: boolean | number, fn: () => Promise<T>): Promise<T | "BUSY">;
  /** True when the store survives a crash. memoryJournal is false: tests only. */
  readonly durable: boolean;
  /**
   * Optional. False when `withLock` can't exclude every context sharing the store (indexedDbJournal without Web
   * Locks): the SDK then makes its conditional writes with replaceIf and replaceSequenceIf. Absent or true: the lock
   * is exclusive, and the SDK writes with `put` and `putSequence` from a record read under the lock.
   */
  readonly crossContext?: boolean;
  /**
   * Optional: replace the attempt `expected` (undefined: none stored for `next.planId`) with `next` in one atomic step,
   * and resolve false, changing nothing, when the stored record is no longer `expected` (encodeJournalRecord-equal).
   * Used, holding the account's lock, for every conditional write when `crossContext` is false, and for a send's
   * write-ahead on every journal: a plan id is not unique across journal scopes, and two scopes' locks don't exclude
   * each other, so the write-ahead must never land over another scope's record (PLAN_ID_TAKEN). The memory, file and
   * IndexedDB journals have it; without it the write-ahead is a read and a put.
   */
  replaceIf?(expected: AttemptRecord | undefined, next: AttemptRecord): Promise<boolean>;
  /** Optional: as replaceIf, for a sequence record (encodeSequenceRecord-equal). */
  replaceSequenceIf?(expected: SequenceRecord | undefined, next: SequenceRecord): Promise<boolean>;
}

const RESOLVED: ReadonlySet<AttemptStage> = new Set([
  "COMMITTED",
  "NOT_COMMITTED_PROVEN",
  "NOT_SENT",
]);

export type WithLock = <T>(
  lock: string,
  wait: boolean | number,
  fn: () => Promise<T>,
) => Promise<T | "BUSY">;

/**
 * Locks for this JavaScript context only: callers queue in order, and `wait` is false (BUSY at once if held), true
 * (queue until free) or a number of milliseconds (BUSY if not acquired in time). The building block of every journal.
 */
export function localLocks(): WithLock {
  const tails = new Map<string, Promise<void>>();
  // Each caller's place in a lock's queue: the place before it while it waits (none once it holds, when every place
  // before it has settled), and whether it is done (it gave up, or held and released).
  const places = new WeakMap<Promise<void>, { prev: Promise<void> | undefined; done: boolean }>();
  // The lock's entry is its last live place: a done one is passed over, never deleted while a live one is before it.
  // A waiter that gave up while last thus leaves the lock exactly as held as it found it (issue 85).
  const settle = (lock: string): void => {
    let t = tails.get(lock);
    while (t && places.get(t)?.done) t = places.get(t)?.prev;
    if (t) tails.set(lock, t);
    else tails.delete(lock);
  };
  return async (lock, wait, fn) => {
    const prev = tails.get(lock);
    if (prev && wait === false) return "BUSY";
    let release = (): void => {};
    const mine = new Promise<void>((r) => {
      release = r;
    });
    const tail = (prev ?? Promise.resolve()).then(() => mine);
    const place = { prev, done: false };
    places.set(tail, place);
    tails.set(lock, tail);
    try {
      if (prev && wait !== true) {
        let timer: unknown;
        const acquired = await Promise.race([
          prev.then(() => true),
          new Promise<boolean>((r) => {
            timer = setTimer(() => r(false), wait === false ? 0 : wait);
          }),
        ]);
        clearTimer(timer);
        if (!acquired) return "BUSY"; // `finally` releases our place, so later waiters only wait on `prev`
      } else if (prev) await prev;
      place.prev = undefined; // holding: every place before this one has settled
      return await fn();
    } finally {
      release();
      place.done = true;
      settle(lock);
    }
  };
}

/** In-memory journal with an in-process lock. NOT durable: for tests and scripts that accept losing attempts. */
export function memoryJournal(): Journal {
  const records = new Map<string, AttemptRecord>();
  const sequences = new Map<string, SequenceRecord>();
  return {
    durable: false,
    async putSequence(record) {
      sequences.set(record.sequenceId.toLowerCase(), clone(record));
    },
    async getSequence(id) {
      const r = sequences.get(id.toLowerCase());
      return r ? clone(r) : undefined;
    },
    async openSequences(lock) {
      return [...sequences.values()]
        .filter((r) => (lock === undefined || r.lock === lock) && isOpenSequence(r))
        .map((r) => clone(r));
    },
    async put(record) {
      records.set(record.planId.toLowerCase(), clone(record));
    },
    async get(planId) {
      const r = records.get(planId.toLowerCase());
      return r ? clone(r) : undefined;
    },
    async unresolved(lock) {
      return [...records.values()]
        .filter((r) => !isSettled(r) && attemptLock(r) === lock)
        .map((r) => clone(r));
    },
    async replaceIf(expected, next) {
      const id = next.planId.toLowerCase();
      const now = records.get(id);
      if (
        (now ? encodeJournalRecord(now) : undefined) !==
        (expected ? encodeJournalRecord(expected) : undefined)
      )
        return false;
      records.set(id, clone(next));
      return true;
    },
    withLock: localLocks(),
  };
}

/**
 * @internal A stored record's notices: its entries that are notices (a string `code`, and a `tip`, when present, with
 * all three figures bigints); none when the field is absent (a record from an SDK before it) or damaged.
 */
export const storedNotices = (x: unknown): readonly Reason[] =>
  Array.isArray(x) ? x.filter(isStoredNotice) : [];

const isStoredNotice = (n: unknown): n is Reason => {
  if (typeof (n as { code?: unknown } | null)?.code !== "string") return false;
  const tip = (n as { tip?: unknown }).tip;
  if (tip === undefined) return true;
  const t = tip as { suggested?: unknown; ceiling?: unknown; used?: unknown } | null;
  return (
    typeof t?.suggested === "bigint" && typeof t.ceiling === "bigint" && typeof t.used === "bigint"
  );
};

/**
 * What the person is told when an attempt is discarded, and what to show before the Discard press: the `detail` of
 * every DISCARDED answer (writer.discardDamagedAttempt, a discarded attempt's reconcile, and a save with a discarded
 * part). Codex's words for issue 77, verbatim.
 */
export const DISCARD_WORDS =
  "This may already have been saved or could still go through. Discarding stops local tracking, not the transaction. Saving again could duplicate it or cost another fee.";

/** @internal True when the record carries a well-formed discard (AttemptRecord.discarded). */
export const isDiscarded = (r: Pick<AttemptRecord, "discarded">): boolean =>
  typeof (r.discarded as { at?: unknown } | null | undefined)?.at === "number";

/** True for a stage that ends an attempt (COMMITTED, NOT_COMMITTED_PROVEN, NOT_SENT); see isSettled for finality. */
export const isResolved = (stage: AttemptStage): boolean => RESOLVED.has(stage);

/**
 * Nothing left to check for this attempt: NOT_SENT, NOT_COMMITTED_PROVEN, or COMMITTED at a finalized block. A
 * COMMITTED attempt that is not final yet stays unresolved, so reconcile keeps re-checking it until finality and
 * catches a reorg that drops it.
 */
export const isSettled = (r: Pick<AttemptRecord, "stage" | "final">): boolean =>
  RESOLVED.has(r.stage) && !(r.stage === "COMMITTED" && r.final === false);

/** The storage form of a record (see docs/design/journal-storage.md): JSON, bigints as tagged decimal strings. */
export function encodeJournalRecord(record: AttemptRecord): string {
  return toJson(record);
}

/** Parse a stored record. Throws MISUSE for text that is not an `efs-sdk-attempt/1` record. */
export function decodeJournalRecord(text: string): AttemptRecord {
  let r: unknown;
  try {
    r = fromJson(text);
  } catch (e) {
    throw misuse("not a journal record: invalid JSON", { cause: String(e) });
  }
  const o = r as Partial<AttemptRecord> | null;
  if (
    o?.schema !== "efs-sdk-attempt/1" ||
    typeof o.planId !== "string" ||
    typeof o.stage !== "string" ||
    !o.plan ||
    !Array.isArray(o.history)
  )
    throw misuse("not an efs-sdk-attempt/1 journal record");
  return o as AttemptRecord;
}

/** The storage form of a sequence record (the same tagged JSON as encodeJournalRecord). */
export function encodeSequenceRecord(record: SequenceRecord): string {
  return toJson(record);
}

/** Parse a stored sequence. Throws MISUSE for text that is not an `efs-sdk-sequence/1` record. */
export function decodeSequenceRecord(text: string): SequenceRecord {
  let r: unknown;
  try {
    r = fromJson(text);
  } catch (e) {
    throw misuse("not a sequence record: invalid JSON", { cause: String(e) });
  }
  const o = r as Partial<SequenceRecord> | null;
  if (
    o?.schema !== "efs-sdk-sequence/1" ||
    typeof o.sequenceId !== "string" ||
    typeof o.lock !== "string" ||
    !Array.isArray(o.parts) ||
    typeof o.state !== "string"
  )
    throw misuse("not an efs-sdk-sequence/1 record");
  return o as SequenceRecord;
}
