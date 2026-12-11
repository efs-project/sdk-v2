// SPDX-License-Identifier: MIT
// The attempt journal: durable before its promise resolves. Every write records SUBMISSION_POSSIBLE before the wallet
// call that might broadcast, so a crash or a lost response can never leave an attempt that looks safe to re-send.
import { misuse, type Reason } from "../core/errors.js";
import { type Address, type Hex, isWord } from "../core/hex.js";
import { fromJson, toJson } from "../core/json.js";
import { clearTimer, clone, setTimer } from "../core/platform.js";
import type { GuardHead, PartGuardHead } from "./guard.js";
import type { PlaceLink } from "./prior.js";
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
   * Set when this attempt was sent past the nonce rule's hold of another attempt with no transaction hash (a wallet
   * asked and never answered), because the caller named it (SendOpts.passHold): that attempt's planId, and when.
   */
  passedHold?: { planId: Hex; at: number };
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
  return r && !inOtherScope(r.plan, scope) ? r : undefined;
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
  return { ...bound(journal), get: (planId) => attemptIn(journal, planId, scope) };
}

const bound = (j: Journal): Journal => ({
  durable: j.durable,
  put: (r) => j.put(r),
  get: (id) => j.get(id),
  unresolved: (lock) => j.unresolved(lock),
  putSequence: (r) => j.putSequence(r),
  getSequence: (id) => j.getSequence(id),
  openSequences: (lock) => j.openSequences(lock),
  withLock: (lock, wait, fn) => j.withLock(lock, wait, fn),
});

/** The lock key: one submission at a time per (chain, realm, deployment, account), in the journal scope. */
export function lockKey(
  plan: Pick<Plan, "chainId" | "realmId" | "ledger" | "genesisBlockHash" | "account">,
): string {
  return `${journalScope(plan)}:${plan.account}`.toLowerCase();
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
   * snapshot computed when the save was planned and the index of its action. Each plan of this part signs these heads'
   * guard; a re-split piece carries its own actions' heads only.
   */
  guard?: readonly PartGuardHead[];
  /** The planner's estimate of the part in an atomic batch (batchGasOf), and its whole gas on amsterdam. */
  gas?: number;
  total?: number;
  /** The plan sent (or about to be sent) for this part; a part is planned just before it is sent. */
  planId?: Hex;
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
   * The notices of the fees its current attempt was signed or asked with: that attempt record's `notices`, copied each
   * time the save reads the attempt, so a save with no onProgress, or resumed in another process, still has them.
   * Cleared when the part is planned again or its attempt never went out (NOT_SENT). Absent when there are none, and
   * on records from SDKs before it.
   */
  notices?: readonly Reason[];
  /**
   * The read-set heads this part's current plan added at its send for the marks earlier parts of the save wrote and
   * it relies on (actions/prior.ts), each with the snapshot read just before the send: per attempt, like `planId`, so
   * a funds resend signs the same guard. Absent when it relies on none, and on records from SDKs before it.
   */
  priorGuard?: readonly PartGuardHead[];
  /**
   * Positions of this part's own decision heads its current attempt left out of its guard for room (the earlier parts'
   * marks come first): per attempt, like `priorGuard`. Absent when none.
   */
  guardDropped?: readonly Hex[];
  /**
   * Positions of heads this part relies on that its current attempt's guard does not carry (earlier parts' marks with
   * no room, or with the part over the cap with them; decision heads left out; `off`: this writer adds no heads on this
   * chain): each read just before the send, not refused by the kernel after it. The save's notices name them
   * (UNGUARDED_HEADS). Absent when none.
   */
  unguarded?: { positions: readonly Hex[]; off?: true };
  /**
   * Links of the save's paths (the walk's levels: a place and the place above it), on one part of the save: how a part
   * climbs past a level that stood before the save to the marks earlier parts wrote above it (actions/prior.ts).
   */
  levels?: readonly PlaceLink[];
  /**
   * Heads the part was decided from that its read set had no room to guard, each with its planned snapshot: read
   * just before every send of the part (Plan.reads), and the part refused unsent when one changed. Absent when none.
   */
  reads?: readonly GuardHead[];
  /**
   * The stand-in heads its planner priced into `gas` and `total` for earlier parts' marks (split.ts reservePriorHeads):
   * the send prices what it adds against these. Absent: none.
   */
  priorHeads?: number;
}

/** One folder mark a save writes: the statement at `place` (the parent's path id) about `child` (the folder's). */
export interface FolderMarkTouch {
  place: Hex;
  child: Hex;
}

/**
 * What a save is for, so a UI can name it and hold new saves per file. Display and blocking data only: it never
 * changes what is planned or sent. Set when runSequence starts; records written before it have none.
 *
 * Any kind may carry `marks`: the folder marks the save also writes, each once (a cascade's releases riding a
 * removal, a move, an untag or a "not this"; the walk's marks riding a save). Absent when it writes none.
 */
export type SequenceEffect =
  | (SequenceEffectOf & { marks?: readonly FolderMarkTouch[] })
  /** Folder marks only (planNewFolder, planFolderMark): every mark written, the walk's and the cascade's included. */
  | { kind: "folders.mark"; marks: readonly FolderMarkTouch[] }
  /**
   * Remove what is mine in `folder` (planRemoveMine): every statement it releases, by its place. Entries by their
   * name's role (the chain's key for the name), tags by the thing, marks (the cascade's included) by the child.
   */
  | {
      kind: "folders.removeMine";
      folder: Hex;
      entries: readonly { place: Hex; role: Hex }[];
      tags: readonly { topic: Hex; thing: Hex }[];
      marks: readonly FolderMarkTouch[];
    };

/** The kinds of SequenceEffect other than the folder-mark ones, before any `marks`. */
type SequenceEffectOf =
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
  /** Attempts not yet settled (see isSettled: a COMMITTED attempt not yet final counts), for the lock key. */
  unresolved(lock: string): Promise<AttemptRecord[]>;
  /** Durable before it resolves. Replaces the sequence record for `sequenceId`. */
  putSequence(record: SequenceRecord): Promise<void>;
  getSequence(sequenceId: Hex): Promise<SequenceRecord | undefined>;
  /** Open sequences (isOpenSequence) for the given lock key, or for every lock when it is omitted. */
  openSequences(lock?: string): Promise<SequenceRecord[]>;
  /** Run `fn` holding the submission lock, or return "BUSY" if `wait` is false and it is held. */
  withLock<T>(lock: string, wait: boolean | number, fn: () => Promise<T>): Promise<T | "BUSY">;
  /** True when the store survives a crash. memoryJournal is false: tests only. */
  readonly durable: boolean;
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
  return async (lock, wait, fn) => {
    const prev = tails.get(lock);
    if (prev && wait === false) return "BUSY";
    let release = (): void => {};
    const mine = new Promise<void>((r) => {
      release = r;
    });
    const tail = (prev ?? Promise.resolve()).then(() => mine);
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
      return await fn();
    } finally {
      release();
      if (tails.get(lock) === tail) tails.delete(lock);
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
        .filter((r) => !isSettled(r) && lockKey(r.plan) === lock)
        .map((r) => clone(r));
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
