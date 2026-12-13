// SPDX-License-Identifier: MIT
// Split an ordered list of actions into publications that each fit one transaction, by the contracts' planning rule
// (gas/model.json `planning`; the reference is the contracts' tools/gas-plan.mjs, and the SDK reproduces its verdicts
// on test/vectors/floor-plan.json). Order is kept, because a record must be published no later than the publication
// that references it, and `group`s never split (a file's finish appears atomically or not at all).
//
// A publication is planned when it is inside the Realm's limits (actions, bind-kind actions, summed PUBLISH body
// bytes) and max(E, V) ≤ ⌊txGasCap × (100 − headroomPercent) / 100⌋, on the chain's fee schedule:
//   E  the model's execution estimate: fixed + Σ actions + firstUse (+ the first-write surcharge on a principal's first
//      write); firstUse (since efs-gas-model/2; every pair of the vendored efs-gas-model/3 carries it) is what the
//      FIRST action of each kind costs beyond the later ones, once per distinct constants key, plus the shared
//      anyIndexed / anyPublish / anyBind terms. The later-probe term (laterProbe × ⌊log2 entries⌋) applies only in the short tier, with
//      a known entry count, which this SDK never claims, so it is always zero here;
//   V  the visible gas the kernel's floor checks need: max(K + prefixNeed(P), E) + ⌈F·64/63⌉ + kernelTail, where K is
//      the kernel's own share of E (floor.kernel, the same model with the index's callbacks removed), and P and F the
//      kernel's own quote (prefix floor, final reserve) from the work model (formula 3).
// A later statement (a mask, release, restore or re-bind) is priced by the list tiers (gas/model.json laterLists): this
// SDK never passes the author's entry count, so every later statement whose row has long tiers takes the long tier
// (<row>LongNewPlace for the first later statement at its place in the publication, <row>LongSamePlace after it), which
// is safe and moves no largest batch (those batches are bound by V; contracts tools/RELEASE.md items 43 and 47). A
// count read at the pin goes stale as soon as an earlier part of the same save, or another tab, lands at that place.
// The headroom covers the 21,000 intrinsic gas, the calldata and the model's error. eth_estimateGas on the exact call
// stays the authority before anything is sent, and the gas limit comes from the estimate, never from V.
//
// Lists (efs-gas-model/4, the raw-text release): every row is measured with its lists in use and the append inside a
// word. An append to an empty list, or one that opens a word, adds a list term (constants.lists; gas-plan.mjs
// listState, appendsOf). The SDK adds them where the reference planner does: the record lists of every PUBLISH and
// REUSE (the author's, the Type's and, for a new record, the Type's distinct records; reckoned per publication, every
// count unread, gas-plan.mjs withRecordLists), the two reference lists of a new topic/1 record, and the author's own
// and the shared list of a first TAG, FOLDER or folder-mark statement (PlannedAction.lists; unread when a planner
// gives none). A topic-word/1 word's bytes add the word rule's terms (constants.wordRule; gas-plan.mjs wordRuleCost).
//
// A guarded publication (the read-set guard, contracts 19891fe: each guarded head rides on the action it belongs to,
// PlannedAction.guard) adds the guard's terms once to E and once to K (gas/model.json profiles.<schedule>.guard;
// gas-plan.mjs guardCost), and must stay within the Realm's read-set grid: n principals × m positions, n ≤
// maxReadSetPrincipals, m ≤ maxReadSetPositions, n·m ≤ maxReadCount. A publication is cut by whichever binds first,
// the grid or gas, and never so that its guarded heads stop forming one grid (every principal at every position).
import { EfsFault, misuse, type Reason, reason } from "../core/errors.js";
import { type Hex, hexToBytes, ZERO_WORD } from "../core/hex.js";
import { utf8DecodeStrict } from "../core/platform.js";
import type { DeploymentInfo } from "../deployment/manifest.js";
import { ACTION, PURPOSES, TOPICS } from "../generated/constants.js";
import { GAS_LATER_ROWS, GAS_LISTS, GAS_PLANNING, GAS_SCHEDULES } from "../generated/gas.js";
import { positionKey } from "../protocol/keys.js";
import {
  type GuardHead,
  type GuardLimits,
  type GuardShape,
  type GuardTerms,
  guardBytes,
  guardCost,
  guardGrid,
  guardOver,
  type PartGuardHead,
  usesFolderMarks,
} from "./guard.js";
import type { ActionData } from "./types.js";

/** The per-level terms a first TAG statement pays at each proper ancestor of its topic (gas/model.json lists.rollUps). */
export type TagLevel = "mineNew" | "mineExisting" | "sharedNew" | "sharedExisting";

/**
 * A list term (efs-gas-model/4 constants.lists): an append to an empty list (`…New`) or one that opens a storage word
 * (`…Open`), in a posting list (a place's shared list, a roll-up, a record list) or an author's own list at a place.
 */
export type ListTerm = "ownNew" | "ownOpen" | "postingNew" | "postingOpen";
/** Counts of list terms (gas-plan.mjs `lists`): each adds constants.lists[term] once per count. */
export type ListTerms = Readonly<Partial<Record<ListTerm, number>>>;
/** A topic word's byte terms (efs-gas-model/4 constants.wordRule; gas-plan.mjs wordRuleCost). */
export interface WordRuleTerms {
  perByte: number;
  wideFixed: number;
  wideScalar: number;
  wideAscii: number;
  wideByteBound: number;
}

/** Rows with a new-place tier: a later statement first at its place in a publication pays `<row>NewPlace`. */
export type NewPlaceRow =
  | "unbindTag"
  | "releaseTag"
  | "restoreTag"
  | "bindTagNumberChange"
  | "bindTagAfterNo"
  | "unbindFolder"
  | "releaseFolder"
  | "restoreFolder"
  | "bindFolderRebind"
  | "bindFolderAfterNo"
  | "unbindMark"
  | "releaseMark"
  | "restoreMark"
  | "bindMarkNumberChange"
  | "bindMarkAfterNo";
/** Rows with long tiers: a later statement in a long or unknown-length list pays `<row>LongNewPlace` or `<row>LongSamePlace`. */
export type LongRow =
  | "unbindTag"
  | "releaseTag"
  | "restoreTag"
  | "bindTagAfterNo"
  | "unbindFolder"
  | "releaseFolder"
  | "restoreFolder"
  | "bindFolderAfterNo"
  | "unbindProperty"
  | "releaseProperty"
  | "restoreProperty"
  | "bindPropertyAfterNo"
  | "unbindSame"
  | "releaseSame"
  | "restoreSame"
  | "bindSameAfterNo"
  | "unbindBroader"
  | "releaseBroader"
  | "restoreBroader"
  | "bindBroaderAfterNo"
  | "unbindMark"
  | "releaseMark"
  | "restoreMark"
  | "bindMarkAfterNo";
/** The list tiers' constants (gas/model.json laterLists; contracts 6d11858 item 47, 04526b1 item 57). */
export type TierConstant =
  | `${NewPlaceRow}NewPlace`
  | `${LongRow}LongNewPlace`
  | `${LongRow}LongSamePlace`;

/** One fee schedule's fitted constants (release.json gasModel.schedules[name]; generated as GAS_SCHEDULES). */
export interface GasConstants extends Readonly<Record<TierConstant, number>> {
  fixed: number;
  perWord: number;
  perByte: number;
  /**
   * PUBLISH of a new record, by shape ("files-bytes/1", "files-child/1 form 0", "files-content/1 carrier 2", …),
   * before the per-word and per-byte terms. An unknown shape is priced at the most expensive one.
   */
  publishNew: Readonly<Record<string, number>>;
  /** PUBLISH of a record that already exists (no body storage). */
  publishExisting: number;
  reuse: number;
  create: number;
  bindHeadFresh: number;
  bindHeadRebind: number;
  /** HEAD's later rows (contracts 04526b1): a mask, a release, a restore to a new revision, a yes after a lone no. */
  unbindHead: number;
  releaseHead: number;
  restoreHead: number;
  bindHeadAfterNo: number;
  bindFolderFreshFile: number;
  bindFolderFreshDirectory: number;
  bindFolderRebind: number;
  unbindFolder: number;
  releaseFolder: number;
  /** A folder entry placed again at a removed name, measured restoring to a NEW target (the dearest; contracts 04526b1). */
  restoreFolder: number;
  bindFolderAfterNo: number;
  bindTagFresh: number;
  bindTagSecondAuthor: number;
  bindTagNumberChange: number;
  unbindTagLone: number;
  unbindTag: number;
  releaseTag: number;
  restoreTag: number;
  bindTagAfterNo: number;
  /** Statements about topics: a label (PROPERTY), "same as" and "broader", first and later (contracts 0fb4804). */
  bindPropertyFresh: number;
  bindPropertyRebind: number;
  unbindProperty: number;
  releaseProperty: number;
  restoreProperty: number;
  bindPropertyAfterNo: number;
  bindSameFreshWord: number;
  bindSameFreshPath: number;
  unbindSame: number;
  releaseSame: number;
  restoreSame: number;
  bindSameAfterNo: number;
  bindBroaderFresh: number;
  unbindBroader: number;
  releaseBroader: number;
  restoreBroader: number;
  bindBroaderAfterNo: number;
  /** Folder marks (efs-gas-model/4): first statements by place and author, and the later rows (BindRow). */
  bindMarkFreshRoot: number;
  bindMarkFreshTopic: number;
  bindMarkSecondAuthorRoot: number;
  bindMarkSecondAuthorTopic: number;
  unbindMarkLoneRoot: number;
  unbindMarkLoneTopic: number;
  unbindMarkLoneSecondAuthorRoot: number;
  unbindMarkLoneSecondAuthorTopic: number;
  unbindMark: number;
  releaseMark: number;
  restoreMark: number;
  bindMarkNumberChange: number;
  bindMarkAfterNo: number;
  withdraw: number;
  /** Added once to a principal's first publication ever. */
  firstWriteSurcharge: number;
  /**
   * The binding's history word (gas/model.json laterRows, contracts 04526b1 item 57): added to a later statement whose
   * position opens one when its row's measured position did not, subtracted in the opposite case (historyWordAdds).
   * Its kernel share is zero (the index writes it in a callback).
   */
  historyWordOpen: number;
  tagLevel: Readonly<Record<TagLevel, number>>;
  /** The list terms (efs-gas-model/4 constants.lists); zero on the kernel's table. */
  lists: Readonly<Record<ListTerm, number>>;
  /** A topic-word/1 word's byte terms (efs-gas-model/4 constants.wordRule). */
  wordRule: WordRuleTerms;
  /**
   * The read-set guard's terms on this table (gas/model.json profiles.<schedule>.guard: `constants` for all gas,
   * `split.executionGas` for amsterdam's E, `kernel` for K): added once per guarded publication. A table without them
   * can't price a guarded publication (MISUSE).
   */
  guard?: GuardTerms;
  /** The first-use terms (every pair of efs-gas-model/3); absent only on a hand-made table (tests). */
  first?: FirstUse;
  /** The short tier's list-probe term (since efs-gas-model/2); never charged here (the SDK never claims an entry count). */
  laterProbe?: number;
}

/**
 * The first-use terms of one table (gas/model.json method.firstUse; gas-plan.mjs `firstUse`): `keys[k]` for the
 * constants key `k` an action is priced by, `publishNew[shape]` for a new PUBLISH, each added once per distinct key;
 * then `anyIndexed` once when any action but CREATE is present, `anyPublish` once with any PUBLISH or REUSE, `anyBind`
 * once with any BIND, UNBIND or RELEASE. A term may be negative.
 */
export interface FirstUse {
  anyIndexed: number;
  anyPublish: number;
  anyBind: number;
  publishNew: Readonly<Record<string, number>>;
  keys: Readonly<Record<string, number>>;
}

/**
 * The work model the kernel quotes its floor with (formula 3; efs-deployment index.workModel, 32 words). Each BIND,
 * UNBIND or RELEASE adds the row of its class (fresh slots ×10, rewrites ×10, compute): a first statement (the
 * author's head UNSET), a re-bind (a BIND on a BOUND head) or another later statement (a mask, release or restore),
 * plus the surcharge's row of the same class when its purpose is `surchargePurpose`. Every WITHDRAW after the first of
 * a publication adds the later row.
 */
export interface WorkModel {
  formulaVersion: number;
  freshPerPublication: number;
  rwPerPublication: number;
  freshPerPublishFresh: number;
  freshPerPublishExisting: number;
  rwPerPublish: number;
  freshPerRef: number;
  freshPerDigestSpec: number;
  computeBase: number;
  computePerAction: number;
  finalComputeBase: number;
  finalComputePerBind: number;
  finalComputePerPublish: number;
  freshPerBindFirst: number;
  rwPerBindFirst: number;
  computePerBindFirst: number;
  freshPerRebind: number;
  rwPerRebind: number;
  computePerRebind: number;
  freshPerBindLater: number;
  rwPerBindLater: number;
  computePerBindLater: number;
  /** The purpose word whose statements pay the surcharge rows too (a bytes32 word; generation 1 has no surcharge). */
  surchargePurpose: Hex;
  surchargeFreshFirst: number;
  surchargeRwFirst: number;
  surchargeComputeFirst: number;
  surchargeFreshRebind: number;
  surchargeRwRebind: number;
  surchargeComputeRebind: number;
  surchargeFreshLater: number;
  surchargeRwLater: number;
  surchargeComputeLater: number;
}

/** The kernel's floor, per schedule (gas/model.json profiles.<schedule>.floor). */
export interface FloorModel {
  workModel: WorkModel;
  limits: { floorFreshGas: number; floorRewriteGas: number; kernelTail: number };
  /** The 63/64 rule: what a call keeps of the gas it forwards. */
  callGasRetained: { numerator: number; denominator: number };
  /** The most the ingress spends between the kernel's forward and the index's. */
  dispatchOverhead: number;
  /** References and digest specs per Type name: what the quote charges per record. */
  types: Readonly<Record<string, { refs: number; specs: number }>>;
  /** The kernel's own execution gas: the same model fitted with the index's callbacks removed (K). */
  kernel: GasConstants;
}

/** The model the planner splits with: what the per-transaction cap counts, for one fee schedule. */
export interface GasModel extends GasConstants {
  /** Fee schedule name, e.g. "prague". A model is never applied to a chain priced by another schedule. */
  schedule: string;
  /**
   * The (target, schedule) pair the figures were measured on, "<target>/<schedule>" (efs-gas-model/3). Absent on a
   * model a caller passes; set on every model gasPlanFor resolves.
   */
  pair?: string;
  /** Set when the cap counts only execution gas (amsterdam): all gas, which must also fit the block. */
  total?: GasConstants;
  /** The kernel's floor on this schedule. Without one, a publication is planned by E alone. */
  floor?: FloorModel;
}

/** The gas-model row a BIND, UNBIND or RELEASE is priced at. Without one, the most expensive row of its kind. */
export type BindRow =
  | "bindHeadFresh"
  | "bindHeadRebind"
  | "unbindHead"
  | "releaseHead"
  | "restoreHead"
  | "bindHeadAfterNo"
  | "bindFolderFreshFile"
  | "bindFolderFreshDirectory"
  | "bindFolderRebind"
  | "unbindFolder"
  | "releaseFolder"
  | "restoreFolder"
  | "bindFolderAfterNo"
  | "bindTagFresh"
  | "bindTagSecondAuthor"
  | "bindTagNumberChange"
  | "unbindTagLone"
  | "unbindTag"
  | "releaseTag"
  | "restoreTag"
  | "bindTagAfterNo"
  | "bindPropertyFresh"
  | "bindPropertyRebind"
  | "unbindProperty"
  | "releaseProperty"
  | "restoreProperty"
  | "bindPropertyAfterNo"
  | "bindSameFreshWord"
  | "bindSameFreshPath"
  | "unbindSame"
  | "releaseSame"
  | "restoreSame"
  | "bindSameAfterNo"
  | "bindBroaderFresh"
  | "unbindBroader"
  | "releaseBroader"
  | "restoreBroader"
  | "bindBroaderAfterNo"
  /**
   * Folder marks (efs-gas-model/4): BIND(CHILD_MARK, parent, child → child). A first statement's row says whether the
   * parent is the root (`…Root`) or a topic (`…Topic`) and whether another author marked at that position first
   * (`…SecondAuthor…`): see markRow in src/tags/mark-walk.ts.
   */
  | "bindMarkFreshRoot"
  | "bindMarkFreshTopic"
  | "bindMarkSecondAuthorRoot"
  | "bindMarkSecondAuthorTopic"
  | "unbindMarkLoneRoot"
  | "unbindMarkLoneTopic"
  | "unbindMarkLoneSecondAuthorRoot"
  | "unbindMarkLoneSecondAuthorTopic"
  | "unbindMark"
  | "releaseMark"
  | "restoreMark"
  | "bindMarkNumberChange"
  | "bindMarkAfterNo";
const BIND_ROWS: readonly BindRow[] = [
  "bindHeadFresh",
  "bindHeadRebind",
  "restoreHead",
  "bindHeadAfterNo",
  "bindFolderFreshFile",
  "bindFolderFreshDirectory",
  "bindFolderRebind",
  "restoreFolder",
  "bindFolderAfterNo",
  "bindTagFresh",
  "bindTagSecondAuthor",
  "bindTagNumberChange",
  "restoreTag",
  "bindTagAfterNo",
  "bindPropertyFresh",
  "bindPropertyRebind",
  "restoreProperty",
  "bindPropertyAfterNo",
  "bindSameFreshWord",
  "bindSameFreshPath",
  "restoreSame",
  "bindSameAfterNo",
  "bindBroaderFresh",
  "restoreBroader",
  "bindBroaderAfterNo",
  "bindMarkFreshRoot",
  "bindMarkFreshTopic",
  "bindMarkSecondAuthorRoot",
  "bindMarkSecondAuthorTopic",
  "restoreMark",
  "bindMarkNumberChange",
  "bindMarkAfterNo",
];
const UNBIND_ROWS: readonly BindRow[] = [
  "unbindHead",
  "unbindFolder",
  "unbindTagLone",
  "unbindTag",
  "unbindProperty",
  "unbindSame",
  "unbindBroader",
  "unbindMarkLoneRoot",
  "unbindMarkLoneTopic",
  "unbindMarkLoneSecondAuthorRoot",
  "unbindMarkLoneSecondAuthorTopic",
  "unbindMark",
];
const RELEASE_ROWS: readonly BindRow[] = [
  "releaseHead",
  "releaseFolder",
  "releaseTag",
  "releaseProperty",
  "releaseSame",
  "releaseBroader",
  "releaseMark",
];
/** Rows that are never a first statement: the author's head at the position already exists. */
const LATER_ROWS: ReadonlySet<BindRow> = new Set<BindRow>([
  "bindHeadRebind",
  "unbindHead",
  "restoreHead",
  "bindHeadAfterNo",
  "bindFolderRebind",
  "unbindFolder",
  "restoreFolder",
  "bindFolderAfterNo",
  "bindTagNumberChange",
  "unbindTag",
  "restoreTag",
  "bindTagAfterNo",
  "bindPropertyRebind",
  "restoreProperty",
  "bindPropertyAfterNo",
  "restoreSame",
  "bindSameAfterNo",
  "restoreBroader",
  "bindBroaderAfterNo",
  "unbindMark",
  "restoreMark",
  "bindMarkNumberChange",
  "bindMarkAfterNo",
]);
/** Later statements that are re-binds (a BIND on a BOUND head): the work model's re-bind row, and no long tier. */
const REBIND_ROWS: ReadonlySet<BindRow> = new Set<BindRow>([
  "bindHeadRebind",
  "bindFolderRebind",
  "bindTagNumberChange",
  "bindPropertyRebind",
  "bindMarkNumberChange",
]);
const NEW_PLACE_ROWS: ReadonlySet<BindRow> = new Set<NewPlaceRow>([
  "unbindTag",
  "releaseTag",
  "restoreTag",
  "bindTagNumberChange",
  "bindTagAfterNo",
  "unbindFolder",
  "releaseFolder",
  "restoreFolder",
  "bindFolderRebind",
  "bindFolderAfterNo",
  "unbindMark",
  "releaseMark",
  "restoreMark",
  "bindMarkNumberChange",
  "bindMarkAfterNo",
]);
const LONG_ROWS: ReadonlySet<BindRow> = new Set<LongRow>([
  "unbindTag",
  "releaseTag",
  "restoreTag",
  "bindTagAfterNo",
  "unbindFolder",
  "releaseFolder",
  "restoreFolder",
  "bindFolderAfterNo",
  "unbindProperty",
  "releaseProperty",
  "restoreProperty",
  "bindPropertyAfterNo",
  "unbindSame",
  "releaseSame",
  "restoreSame",
  "bindSameAfterNo",
  "unbindBroader",
  "releaseBroader",
  "restoreBroader",
  "bindBroaderAfterNo",
  "unbindMark",
  "releaseMark",
  "restoreMark",
  "bindMarkAfterNo",
]);

export interface PlannedAction {
  action: ActionData;
  /** The body, for PUBLISH; "0x" otherwise. */
  body: Hex;
  /**
   * The record's shape key in the gas model ("files-bytes/1", "files-content/1 carrier 2"); its first word names the
   * Type. Unknown shapes are priced at the model's most expensive one.
   */
  shape?: string;
  /** True when the record is known to exist already (priced as publishExisting). */
  exists?: boolean;
  /**
   * For a BIND, UNBIND or RELEASE: the row it is priced at, when the planner knows, chosen from the head it read
   * (gas/model.json laterRows.rule): an UNBIND or RELEASE of a head that exists is `unbind<P>` / `release<P>`; a BIND
   * on a BOUND head is a re-bind; a BIND on a MASKED or RELEASED head is `bind<P>AfterNo` when it never bound
   * (`neverBoundHead`), else `restore<P>`. A later statement's own position (the history word) is read from its
   * `expectedRevision`, which the kernel checks exactly.
   */
  bindRow?: BindRow;
  /** For a first TAG statement: the per-level terms it pays at its topic's proper ancestors (lists.rollUps). */
  levels?: Readonly<Partial<Record<TagLevel, number>>>;
  /**
   * The list terms this action adds beyond its row (efs-gas-model/4; gas-plan.mjs `lists`). For a first TAG, FOLDER or
   * folder-mark statement: its own and shared lists at its place (firstListsOf) plus, for a tag, the roll-ups that open
   * a word; absent on such a statement, its place's lists are taken as unread (firstListsOf(), the dearest start). For
   * a new topic/1 PUBLISH: its two reference lists; absent, unread. Never the record lists, which the split reckons
   * per publication.
   */
  lists?: ListTerms;
  /** Consecutive actions with the same group id are kept in one publication. */
  group?: number;
  /**
   * For a BIND or UNBIND: whether the writer's head at the position is UNSET (a first statement of either sign),
   * which the kernel's floor charges fresh slots for. Absent: a BIND is a first statement unless its `bindRow` is a
   * later statement's row; an UNBIND is not (a lone negative says so). A RELEASE never is.
   */
  firstStatement?: boolean;
  /**
   * The read-set guard's heads this action carries: the head it writes and any head it was decided from, each with the
   * expected snapshot computed from the head the planner read. A split keeps them with the action, so each publication
   * guards exactly its own actions' heads.
   */
  guard?: readonly GuardHead[];
  /** Planner only: skipped marks shared by TAGs. One identical read per position per candidate part. */
  markReads?: readonly GuardHead[];
}

export interface BatchLimits {
  maxActionsPerPublication: number;
  maxBodyBytesPerPublication: number;
  maxBindsPerPublication: number;
  /** One record body (Limits.maxBody). */
  maxBodyBytes: number;
  /** The read-set limits a guarded publication is held to. Absent: the vendored release's (GAS_PLANNING.limits). */
  maxReadSetPrincipals?: number;
  maxReadSetPositions?: number;
  maxReadCount?: number;
}

export interface SplitOptions {
  model: GasModel;
  limits: BatchLimits;
  /** The per-transaction gas cap (EIP-7825; 2^24 unless the chain says otherwise). */
  txGasCap: bigint;
  /** Plan to txGasCap × (1 − headroom), the contracts' budget rule. Default 0.15. */
  headroom?: number;
  /** With `model.total`: every publication's whole gas must also fit this block gas limit (with the headroom). */
  blockGasLimit?: bigint;
  /** The principal has never published: the first part pays the model's firstWriteSurcharge. */
  firstWrite?: boolean;
  /** Type names by Type id (lowercase), for records without a shape (DeploymentInfo.typeIds, inverted). */
  typeNames?: Readonly<Record<string, string>>;
}

/** What the planning rule compares to the budget: E, K, V and the kernel's quote. */
export interface RuleGas {
  /** The model's execution estimate. */
  E: number;
  /** The kernel's own share of it (E when the model has no floor). */
  K: number;
  /** The visible gas the kernel's floor needs (E when the model has no floor). */
  V: number;
  quote: KernelQuote | null;
}

export interface SplitPart {
  actions: PlannedAction[];
  /** The planning estimate shown to people: the model plus intrinsic and calldata gas, never the authority. */
  gas: number;
  /** What the rule judged: the part fits when max(E, V) is within the budget. */
  rule: RuleGas;
  /** With `model.total` (amsterdam): the whole gas shown the same way, which the block must also hold. */
  total?: number;
}

/**
 * What a part weighs in an atomic batch, from the planner's own pricing (rows, per-level terms, the kernel's floor):
 * the shown gas plus whatever V adds above E, and the whole gas where the block must hold it too. Carried on each
 * sequence part (`SequencePartInput.gas`) so packBatches never re-prices a part from its bare actions. The floor's
 * extra is added to both, so `total − gas` is exactly the part's state gas (the send's gas limit relies on it).
 */
export function batchGasOf(p: SplitPart): { gas: number; total?: number } {
  const extra = Math.max(p.rule.E, p.rule.V) - p.rule.E;
  return {
    gas: p.gas + extra,
    ...(p.total !== undefined ? { total: p.total + extra } : {}),
  };
}

export type SplitResult =
  | { ok: true; parts: SplitPart[]; budget: number }
  /** `at`: the index of the first action that cannot fit even alone (or in its group). */
  | { ok: false; reason: Reason; at: number };

const INTRINSIC = 21_000;
/** One encoded Action tuple (9 words) plus its body's offset and length words. */
const ACTION_BYTES = 11 * 32;
/** execute(...) selector, the native context and the two array headers, rounded up. */
const CALL_OVERHEAD_BYTES = 1024;
const NONZERO_BYTE = 16;

const bodyLen = (b: Hex): number => (b.length - 2) / 2;
const isBindLike = (k: number): boolean =>
  k === ACTION.BIND || k === ACTION.UNBIND || k === ACTION.RELEASE;
const ceilDiv = (a: number, b: number): number => Math.floor((a + b - 1) / b);

/**
 * The constant a bind-kind row is priced at (gas-plan.mjs `laterKey`, with the author's entry count unknown): a first
 * statement pays its row; a later statement whose row has long tiers pays `<row>LongNewPlace` when it is the first later
 * statement at its place in the publication, else `<row>LongSamePlace`; a later statement with only a new-place tier (a
 * re-bind, which never searches the list) pays `<row>NewPlace` when first at its place, else its row.
 */
function tierKey(row: BindRow, later: boolean, firstAtPlace: boolean): BindRow | TierConstant {
  if (!later) return row;
  if (LONG_ROWS.has(row))
    return `${row as LongRow}${firstAtPlace ? "LongNewPlace" : "LongSamePlace"}` as const;
  if (firstAtPlace && NEW_PLACE_ROWS.has(row)) return `${row as NewPlaceRow}NewPlace` as const;
  return row;
}

/** The word Type's shape (gas/model.json wordRule.shape): its bytes add the word rule's terms. */
const WORD_SHAPE = "topic-word/1";
/** The Type whose new records append to their reference lists (gas/model.json lists.records.referenceLists). */
const REFERENCE_LIST_TYPE = "topic/1";
/** Purposes whose first statements append to the author's own list and the shared list at the place. */
const FIRST_LIST_PURPOSES: ReadonlySet<string> = new Set([
  PURPOSES.tag,
  PURPOSES.folder,
  PURPOSES.childMark,
]);
/**
 * A scalar that may make the word rule take a segment apart (gas-plan.mjs NOT_PLAIN; gas/model.json wordRule.plain):
 * a combining mark, a conjoining jamo vowel or trailing consonant, U+16D67 or U+16D68, or a scalar this engine does not
 * assign (Cn), so an engine older than the chain's Unicode never classes a mark it does not know as plain. And the two
 * joiners, U+200C and U+200D (the emoji release, contracts cc2411b item 112): the rule judges each by its neighbours (a
 * table read, and for U+200C a walk over the marks beside it). A flag's tag characters stay plain. Planning only: a
 * word it misjudges is priced by its bytes' upper bound, never below it.
 */
const NOT_PLAIN = /[\p{M}\p{Cn}\u1160-\u11FF\uD7B0-\uD7FF\u{16D67}\u{16D68}\u200C\u200D]/u;

/** The sum of list-term counts at a table's prices. */
function listGas(m: GasConstants, t: ListTerms | undefined): number {
  let g = 0;
  for (const [k, n] of Object.entries(t ?? {})) g += m.lists[k as ListTerm] * (n ?? 0);
  return g;
}

/**
 * What a topic-word/1 body's bytes cost in the word rule (gas-plan.mjs wordRuleCost with wordOf): perByte × bytes; for
 * a word with a byte outside ASCII also wideFixed, plus wideScalar × its scalars outside ASCII + wideAscii × its ASCII
 * bytes when the word is plain, else wideByteBound × all its bytes.
 */
export function wordRuleGas(m: GasConstants, body: Hex): number {
  const b = hexToBytes(body);
  const w = m.wordRule;
  let ascii = 0;
  let scalars = 0;
  for (const x of b) {
    if (x < 0x80) ascii++;
    else if (x >= 0xc0) scalars++;
  }
  let g = w.perByte * b.length;
  if (scalars === 0) return g;
  const text = utf8DecodeStrict(b);
  const plain = text !== undefined && !NOT_PLAIN.test(text);
  g +=
    w.wideFixed +
    (plain ? w.wideScalar * scalars + w.wideAscii * ascii : w.wideByteBound * b.length);
  return g;
}

/** The gas of a new record of `shape` with `body`, its word and reference-list terms included. */
function publishNewGas(a: PlannedAction, m: GasConstants, shape: string, base: number): number {
  const n = bodyLen(a.body);
  let g = base + m.perWord * Math.ceil(n / 32) + m.perByte * n;
  if (shape === WORD_SHAPE) g += wordRuleGas(m, a.body);
  if (shape.split(" ")[0] === REFERENCE_LIST_TYPE)
    g += listGas(
      m,
      a.lists ?? addLists(appendsOf("posting", undefined), appendsOf("posting", undefined)),
    );
  else g += listGas(m, a.lists);
  return g;
}

/**
 * The model's gas for one action (without the per-publication terms and the record lists, which publicationGas and
 * modelGas add). `firstAtPlace` (for a later statement): no earlier later statement of the same publication is at its
 * place (purpose, subject); omitted, true, the dearer reading. modelGas and publicationGas work it out for each action
 * of the list they price. A later statement is corrected for its own position in its binding (historyWordAdds). A
 * first TAG, FOLDER or folder-mark statement adds its `lists`, or, without them, its place's lists unread.
 */
export function actionGas(a: PlannedAction, m: GasConstants, firstAtPlace = true): number {
  const k = a.action.kind;
  if (k === ACTION.PUBLISH) {
    if (a.exists) return m.publishExisting + listGas(m, a.lists);
    const known = a.shape !== undefined ? m.publishNew[a.shape] : undefined;
    if (a.shape !== undefined && known !== undefined) return publishNewGas(a, m, a.shape, known);
    // an unknown shape: the dearest any shape could cost with this body (a word only while the body could be one)
    const n = bodyLen(a.body);
    return Math.max(
      0,
      ...Object.entries(m.publishNew)
        .filter(([shape]) => shape !== WORD_SHAPE || n <= TOPICS.wordMax)
        .map(([shape, base]) => publishNewGas(a, m, shape, base)),
    );
  }
  if (k === ACTION.REUSE) return m.reuse + listGas(m, a.lists);
  if (k === ACTION.CREATE) return m.create;
  if (k === ACTION.WITHDRAW) return m.withdraw;
  if (isBindLike(k)) {
    const later = !firstStatement(a);
    const rev = later ? a.action.expectedRevision : 0n;
    const priced = (r: BindRow): number => {
      const key = tierKey(r, later, firstAtPlace);
      return m[key] + (later ? historyWordAdds(key, rev) * m.historyWordOpen : 0);
    };
    // Without a row, the dearest of its kind, its tiers and its position included.
    let g =
      a.bindRow !== undefined
        ? priced(a.bindRow)
        : Math.max(
            ...rows(k).flatMap((r) => [
              m[r],
              m[tierKey(r, later, firstAtPlace)],
              ...(later ? [priced(r)] : []),
            ]),
          );
    for (const [level, n] of Object.entries(a.levels ?? {}))
      g += m.tagLevel[level as TagLevel] * (n ?? 0);
    const unreadPlace =
      !later && k !== ACTION.RELEASE && FIRST_LIST_PURPOSES.has(a.action.purpose.toLowerCase());
    return g + listGas(m, a.lists ?? (unreadPlace ? firstListsOf() : undefined));
  }
  // an unknown kind: priced high, never zero
  return Math.max(m.create, ...BIND_ROWS.map((r) => m[r]), ...UNBIND_ROWS.map((r) => m[r]));
}

/**
 * The record lists of a publication (gas/model.json lists.records; gas-plan.mjs withRecordLists, every count unread):
 * every PUBLISH and REUSE appends to the author's record list and its Type's, and a new record also to its Type's list
 * of distinct records. The terms of each list are charged on the first action that appends to it: the result is each
 * action's extra gas. A record's Type is its `typeId`, else its shape's first word; without either, its own list.
 */
function recordListGases(actions: readonly PlannedAction[], m: GasConstants): number[] {
  const lists = new Map<string, { first: number; n: number }>();
  const note = (name: string, i: number) => {
    const l = lists.get(name) ?? { first: i, n: 0 };
    l.n++;
    lists.set(name, l);
  };
  actions.forEach((a, i) => {
    const k = a.action.kind;
    if (k !== ACTION.PUBLISH && k !== ACTION.REUSE) return;
    const id = a.action.typeId.toLowerCase();
    const type = /^0x0+$/.test(id) ? (a.shape?.split(" ")[0] ?? `#${i}`) : id;
    note("byAuthor", i);
    note(`byType ${type}`, i);
    if (k === ACTION.PUBLISH && !a.exists) note(`distinct ${type}`, i);
  });
  const out = actions.map(() => 0);
  for (const l of lists.values())
    out[l.first] = (out[l.first] as number) + listGas(m, appendsOf("posting", undefined, l.n));
  return out;
}

const rows = (k: number): readonly BindRow[] =>
  k === ACTION.BIND ? BIND_ROWS : k === ACTION.UNBIND ? UNBIND_ROWS : RELEASE_ROWS;

/**
 * Whether a statement after `revision` statements opens the binding's next history word in the index. The history
 * list takes one append per statement of every kind (RealmIndex._foldBind), so its length before a statement is the
 * head's revision, and a list's append writes a fresh word when its count before is 1 (word 0) or a positive multiple
 * of 5 (PostingStore._append): the 2nd, 6th, 11th, 16th, 21st … statements, every fifth forever.
 */
export const opensHistoryWord = (revision: bigint): boolean =>
  revision === 1n || (revision > 0n && revision % 5n === 0n);

/**
 * How many `historyWordOpen` a later statement priced at `key` adds at head revision `revision` before it
 * (gas/model.json laterRows.rule; gas-plan.mjs `historyWordAdds`, symmetric): +1 when its position opens a word and the
 * row's measured position did not, −1 when the row's did and its position opens none, else 0. A revision of 0 (a later
 * statement can't have one) uses the row as it is. Safe both ways because the kernel refuses a BIND, UNBIND or RELEASE
 * whose expected revision is not the head's (E_CAS, nothing written): a statement priced from a stale revision is
 * refused, never admitted at a price it did not plan. A key the model doesn't place (never, in this release: the unit
 * tests check every later key) never subtracts.
 */
function historyWordAdds(key: string, revision: bigint): number {
  if (revision === 0n) return 0;
  const opens = opensHistoryWord(revision);
  const measured = (GAS_LATER_ROWS as Readonly<Record<string, boolean>>)[key];
  if (measured === undefined) return opens ? 1 : 0;
  return opens === measured ? 0 : opens ? 1 : -1;
}

/** A later statement's place: (purpose, subject), the author's scope list it changes (gas/model.json laterLists). */
const placeOf = (a: PlannedAction): string =>
  `${a.action.purpose.toLowerCase()}:${a.action.subject.toLowerCase()}`;

/** Each action's model gas in order, each later statement priced first at its place or not, within this list. */
function actionGases(actions: readonly PlannedAction[], m: GasConstants): number[] {
  const at = firstAtPlaces(actions);
  const records = recordListGases(actions, m);
  return actions.map((a, i) => actionGas(a, m, at[i]) + (records[i] as number));
}

/** For each action, whether it is the first later statement at its place in the list (true for every other action). */
function firstAtPlaces(actions: readonly PlannedAction[]): boolean[] {
  const places = new Set<string>();
  return actions.map((a) => {
    if (!isBindLike(a.action.kind) || firstStatement(a)) return true;
    const place = placeOf(a);
    const first = !places.has(place);
    places.add(place);
    return first;
  });
}

type FirstClass = "publish" | "indexed" | "bind";
/**
 * The publication's first-use gas under table `m` (gas-plan.mjs `firstUse`), 0 on a table without first-use terms.
 * Each action's key is the one actionGas prices it by. An action whose key the plan doesn't know (a PUBLISH of an
 * unknown shape, a bind-kind action without its row, an unknown kind) takes the dearest term it could have, counted
 * on its own: never less than the real key's.
 */
export function firstUseGas(actions: readonly PlannedAction[], m: GasConstants): number {
  const f = m.first;
  if (!f) return 0;
  const term = (k: string): number => {
    const v = k.startsWith("publishNew ") ? f.publishNew[k.slice(11)] : f.keys[k];
    if (typeof v !== "number")
      throw new EfsFault("INVARIANT", `the gas model has no first-use term for ${k}`);
    return v;
  };
  const keys = new Set<string>();
  const any = { indexed: false, publish: false, bind: false };
  let unknown = 0;
  const add = (cls: FirstClass, k: string | readonly string[]) => {
    any.indexed = true;
    if (cls !== "indexed") any[cls] = true;
    if (typeof k === "string") keys.add(k);
    else unknown += Math.max(...k.map(term));
  };
  const at = firstAtPlaces(actions);
  /** The action's class and key (or its candidate keys when the plan doesn't know which), null for CREATE. */
  const keyOf = (a: PlannedAction, i: number): [FirstClass, string | readonly string[]] | null => {
    const k = a.action.kind;
    if (k === ACTION.CREATE) return null;
    if (k === ACTION.PUBLISH) {
      if (a.exists) return ["publish", "publishExisting"];
      if (a.shape !== undefined && a.shape in f.publishNew)
        return ["publish", `publishNew ${a.shape}`];
      return ["publish", Object.keys(f.publishNew).map((x) => `publishNew ${x}`)];
    }
    if (k === ACTION.REUSE) return ["publish", "reuse"];
    if (k === ACTION.WITHDRAW) return ["indexed", "withdraw"];
    if (isBindLike(k)) {
      const later = !firstStatement(a);
      const first = at[i] as boolean;
      if (a.bindRow !== undefined) return ["bind", tierKey(a.bindRow, later, first)];
      return ["bind", rows(k).flatMap((r) => [r, tierKey(r, later, first)])];
    }
    return ["bind", Object.keys(f.keys)]; // an unknown kind: the dearest term of any
  };
  for (const [i, a] of actions.entries()) {
    const ck = keyOf(a, i);
    if (ck) add(ck[0], ck[1]);
  }
  let g = unknown;
  for (const k of keys) g += term(k);
  return (
    g +
    (any.indexed ? f.anyIndexed : 0) +
    (any.publish ? f.anyPublish : 0) +
    (any.bind ? f.anyBind : 0)
  );
}

/** One grid for pricing, cut decisions and the journal. Within a publication the
 * mark's original CAS and guard protect the placement. After a cut, read that
 * mark's new head once, even if two placements depend on the same ancestor. */
export function guardHeadsOf(actions: readonly PlannedAction[]): PartGuardHead[] {
  const heads: PartGuardHead[] = [];
  const prior = new Map<string, PartGuardHead>();
  const skipped = new Map<string, PartGuardHead>();
  for (const [action, a] of actions.entries()) {
    for (const h of a.guard ?? []) {
      const key = `${h.principal.toLowerCase()}:${h.position.toLowerCase()}`;
      if (h.afterMark) {
        if (h.term !== "twoWords" || h.expected !== ZERO_WORD || !usesFolderMarks(a.action))
          throw new EfsFault("INVARIANT", "unexpected folder mark dependency");
        const prev = prior.get(key);
        if (prev) {
          if (prev.afterMark) continue;
          const mark = actions[prev.action]?.action;
          if (
            mark?.kind !== ACTION.BIND ||
            mark.purpose !== PURPOSES.childMark ||
            mark.role !== mark.target ||
            positionKey(mark.purpose, mark.subject, mark.role) !== h.position ||
            (prev.term !== "written" && prev.term !== "writtenUnread")
          )
            throw new EfsFault("INVARIANT", "expected an earlier guarded mark of this child");
          continue;
        }
      }
      // Ordinary duplicates remain in the output for the grid's invariant check.
      const head = { ...h, action };
      heads.push(head);
      prior.set(key, head);
    }
    for (const h of a.markReads ?? []) {
      if (
        !usesFolderMarks(a.action) ||
        a.action.purpose !== PURPOSES.tag ||
        h.afterMark ||
        (h.term !== "oneWord" && h.term !== "twoWords")
      )
        throw new EfsFault("INVARIANT", "unexpected skipped mark read");
      const key = `${h.principal.toLowerCase()}:${h.position.toLowerCase()}`;
      const prev = skipped.get(key);
      if (prev) {
        if (prev.action === action || prev.term !== h.term || prev.expected !== h.expected)
          throw new EfsFault("INVARIANT", "inconsistent skipped mark read");
        // Keep the first owner in the returned grid, but detect repeat reads by any later action.
        skipped.set(key, { ...h, action });
        continue;
      }
      const head = { ...h, action };
      skipped.set(key, head);
      heads.push(head);
    }
  }
  return heads;
}

/**
 * The shape of the read set `actions` carry, or null when they carry none. Heads that form no grid are a planner's
 * error (each planner ties a whole grid to each unit), never priced as if they did.
 */
function guardShapeOf(actions: readonly PlannedAction[]): GuardShape | null {
  const heads = guardHeadsOf(actions);
  if (heads.length === 0) return null;
  const g = guardGrid(heads);
  if (!g.ok)
    throw new EfsFault(
      "INVARIANT",
      `the guarded heads of a publication form no read set (${g.why === "duplicate" ? "a head is named twice" : "a principal and a position with no head between them"})`,
    );
  return g.grid.shape;
}

/** The guard's gas under table `m` (unrounded), 0 without one. */
function guardGasOf(shape: GuardShape | null, m: GasConstants): number {
  if (shape === null) return 0;
  if (!m.guard)
    throw misuse("this gas model has no guard terms: it can't price a guarded publication");
  return guardCost(m.guard, shape);
}

/**
 * The model's execution estimate of one publication (gas-plan.mjs `estimate`, plus `guardCost` for a guarded one, added
 * before rounding as the reference adds it), without intrinsic or calldata gas.
 */
export function modelGas(
  actions: readonly PlannedAction[],
  m: GasConstants,
  firstWrite = false,
): number {
  let gas = m.fixed + (firstWrite ? m.firstWriteSurcharge : 0) + firstUseGas(actions, m);
  for (const g of actionGases(actions, m)) gas += g;
  gas += guardGasOf(guardShapeOf(actions), m);
  return Math.round(gas);
}

/**
 * The planning estimate shown to people: the model plus intrinsic gas and the calldata of the encoded call (every
 * byte priced as non-zero), plus the first-write surcharge when `firstWrite`.
 */
export function publicationGas(
  actions: readonly PlannedAction[],
  m: GasConstants,
  firstWrite = false,
): number {
  let gas = m.fixed + firstUseGas(actions, m) + INTRINSIC + CALL_OVERHEAD_BYTES * NONZERO_BYTE;
  if (firstWrite) gas += Math.max(0, m.firstWriteSurcharge);
  const each = actionGases(actions, m);
  actions.forEach((a, i) => {
    const n = bodyLen(a.body);
    gas += (each[i] as number) + (ACTION_BYTES + Math.ceil(n / 32) * 32) * NONZERO_BYTE;
  });
  // the guard's terms, and its encoded bytes on top (the terms carry the measured guards' calldata; this is the real
  // one's, every byte priced as non-zero, as for the actions)
  const shape = guardShapeOf(actions);
  if (shape !== null) gas += guardGasOf(shape, m) + guardBytes(shape) * NONZERO_BYTE;
  return Math.ceil(gas);
}

/** The kernel's own quote of a publication's floor (LedgerIngress.indexFloor's four numbers). */
export interface KernelQuote {
  prefixFloor: number;
  finalReserve: number;
  freshSlots: number;
  rewrites: number;
}

/** Whether a bind-kind action is a first statement (the author's head at the position is UNSET). */
function firstStatement(a: PlannedAction): boolean {
  const k = a.action.kind;
  if (k === ACTION.RELEASE) return false; // a release always follows a statement
  if (a.firstStatement !== undefined) return a.firstStatement;
  return k === ACTION.BIND && !(a.bindRow !== undefined && LATER_ROWS.has(a.bindRow));
}

type RowClass = "First" | "Rebind" | "Later";
/**
 * The work model's row class of a bind-kind action (LedgerIngress._foldOne): a first statement; a re-bind (a BIND on a
 * BOUND head); or another later statement (a mask, release or restore; a RELEASE always). A later BIND whose row is
 * not known may be either, so it takes both (the larger of each field).
 */
function classesOf(a: PlannedAction): readonly RowClass[] {
  if (firstStatement(a)) return ["First"];
  if (a.action.kind !== ACTION.BIND) return ["Later"];
  if (a.bindRow === undefined) return ["Rebind", "Later"];
  return REBIND_ROWS.has(a.bindRow) ? ["Rebind"] : ["Later"];
}

/** One row of the work model (fresh ×10, rewrites ×10, compute), and its surcharge's row of the same class. */
function rowOf(w: WorkModel, cls: RowClass, surcharged: boolean): [number, number, number] {
  const k = cls === "Rebind" ? "Rebind" : (`Bind${cls}` as const);
  const f = w[`freshPer${k}`];
  const r = w[`rwPer${k}`];
  const c = w[`computePer${k}`];
  return surcharged
    ? [f + w[`surchargeFresh${cls}`], r + w[`surchargeRw${cls}`], c + w[`surchargeCompute${cls}`]]
    : [f, r, c];
}

/** The refs and specs the quote charges a record of this action's Type (the dearest when the Type is unknown). */
function typeTerms(
  a: PlannedAction,
  f: FloorModel,
  typeNames?: Readonly<Record<string, string>>,
): { refs: number; specs: number } {
  const name = a.shape?.split(" ")[0] ?? typeNames?.[a.action.typeId.toLowerCase()];
  const known = name !== undefined ? f.types[name] : undefined;
  if (known) return known;
  const all = Object.values(f.types);
  return {
    refs: Math.max(0, ...all.map((t) => t.refs)),
    specs: Math.max(0, ...all.map((t) => t.specs)),
  };
}

/**
 * The kernel's quote (LedgerIngress._foldAndQuote, formula 3), exactly as gas-plan.mjs `quote()` computes it: fresh
 * slots for each new record (with its references and digest specs) and each publish's rewrites; for each BIND, UNBIND or
 * RELEASE the work model's row of its class (classesOf), with the surcharge's row when its purpose is the work model's
 * `surchargePurpose` (the kernel's own test: the words are equal, zero included); every WITHDRAW after the first adds
 * the later row; and the prefix floor and final reserve they price. `noPrincipal` prices as the kernel does with no
 * principal (its `indexFloor` helper): every bind adds the largest of the three rows, field by field, surcharge
 * included. An upper bound: never plan from it.
 */
export function kernelQuote(
  actions: readonly (ActionData | PlannedAction)[],
  f: FloorModel,
  o: { noPrincipal?: boolean; typeNames?: Readonly<Record<string, string>> } = {},
): KernelQuote {
  const w = f.workModel;
  let fresh10 = w.freshPerPublication;
  let rw10 = w.rwPerPublication;
  let compute = w.computeBase + w.computePerAction * actions.length;
  let binds = 0;
  let publishes = 0;
  let withdraws = 0;
  const add = (classes: readonly RowClass[], surcharged: boolean) => {
    let [fr, rw, c] = [0, 0, 0];
    for (const cls of classes) {
      const [f2, r2, c2] = rowOf(w, cls, surcharged);
      fr = Math.max(fr, f2);
      rw = Math.max(rw, r2);
      c = Math.max(c, c2);
    }
    fresh10 += fr;
    rw10 += rw;
    compute += c;
  };
  const surchargePurpose = w.surchargePurpose.toLowerCase();
  for (const x of actions) {
    const a: PlannedAction = "action" in x ? x : { action: x, body: "0x" };
    const k = a.action.kind;
    if (k === ACTION.PUBLISH || k === ACTION.REUSE) {
      const t = typeTerms(a, f, o.typeNames);
      // a REUSE always names an existing record
      if (k === ACTION.PUBLISH && a.exists !== true)
        fresh10 += w.freshPerPublishFresh + w.freshPerDigestSpec * t.specs;
      else fresh10 += w.freshPerPublishExisting;
      rw10 += w.rwPerPublish;
      fresh10 += w.freshPerRef * t.refs;
      publishes++;
    } else if (isBindLike(k)) {
      binds++;
      const surcharged = a.action.purpose.toLowerCase() === surchargePurpose;
      add(o.noPrincipal === true ? ["First", "Rebind", "Later"] : classesOf(a), surcharged);
    } else if (k === ACTION.WITHDRAW) {
      // the first WITHDRAW of a publication is covered by the per-publication terms
      if (withdraws++ !== 0) add(["Later"], false);
    }
  }
  const freshSlots = ceilDiv(fresh10, 10);
  const rewrites = ceilDiv(rw10, 10);
  return {
    prefixFloor:
      compute + freshSlots * f.limits.floorFreshGas + rewrites * f.limits.floorRewriteGas,
    finalReserve:
      w.finalComputeBase + w.finalComputePerBind * binds + w.finalComputePerPublish * publishes,
    freshSlots,
    rewrites,
  };
}

/** Visible gas needed at a callback so that `remaining` prefix floor passes both 63/64 steps. */
export function prefixNeed(remaining: number, f: FloorModel): number {
  const { numerator: num, denominator: den } = f.callGasRetained;
  return ceilDiv((ceilDiv(remaining * den, num) + f.dispatchOverhead) * den, num);
}

/** V from E, K and the kernel's quote (gas-plan.mjs `visible`). */
export function visibleGas(E: number, K: number, q: KernelQuote, f: FloorModel): number {
  const { numerator: num, denominator: den } = f.callGasRetained;
  return (
    Math.max(K + prefixNeed(q.prefixFloor, f), E) +
    ceilDiv(q.finalReserve * den, num) +
    f.limits.kernelTail
  );
}

/** E, K, V and the quote of one publication under `m` (no floor: K = V = E). */
export function ruleGas(
  actions: readonly PlannedAction[],
  m: GasModel,
  firstWrite = false,
  typeNames?: Readonly<Record<string, string>>,
): RuleGas {
  const E = modelGas(actions, m, firstWrite);
  if (!m.floor) return { E, K: E, V: E, quote: null };
  const K = modelGas(actions, m.floor.kernel, firstWrite);
  const quote = kernelQuote(actions, m.floor, typeNames ? { typeNames } : {});
  return { E, K, V: visibleGas(E, K, quote, m.floor), quote };
}

interface Tally {
  actions: number;
  binds: number;
  bodyBytes: number;
}
const tally = (list: readonly PlannedAction[]): Tally => ({
  actions: list.length,
  binds: list.filter((a) => isBindLike(a.action.kind)).length,
  bodyBytes: list.reduce((n, a) => n + bodyLen(a.body), 0),
});

/** Consecutive actions sharing a group id form one unit; every other action is a unit of its own. */
function units(actions: readonly PlannedAction[]): { start: number; list: PlannedAction[] }[] {
  const out: { start: number; list: PlannedAction[] }[] = [];
  for (let i = 0; i < actions.length; i++) {
    const a = actions[i] as PlannedAction;
    const last = out[out.length - 1];
    if (a.group !== undefined && last && last.list[0]?.group === a.group) last.list.push(a);
    else out.push({ start: i, list: [a] });
  }
  return out;
}

/** Greedy, order-keeping split: each publication takes as many whole units as fit. */
export function splitPublications(actions: readonly PlannedAction[], o: SplitOptions): SplitResult {
  const { model: m, limits: L } = o;
  const keep = 1 - (o.headroom ?? 0.15);
  const budget = budgetOf(o.txGasCap, o.headroom);
  const blockBudget =
    m.total && o.blockGasLimit !== undefined
      ? Math.floor(Number(o.blockGasLimit) * keep)
      : undefined;
  const gl: GuardLimits = {
    maxReadSetPrincipals: L.maxReadSetPrincipals ?? GAS_PLANNING.limits.maxReadSetPrincipals,
    maxReadSetPositions: L.maxReadSetPositions ?? GAS_PLANNING.limits.maxReadSetPositions,
    maxReadCount: L.maxReadCount ?? GAS_PLANNING.limits.maxReadCount,
  };
  // Every unit carries whole grids (guardShapeOf throws INVARIANT otherwise), and no head is guarded twice in one
  // save: a planner's error, never split around.
  for (const u of units(actions)) guardShapeOf(u.list);
  const guarded = new Set<string>();
  for (const h of guardHeadsOf(actions)) {
    const k = `${h.principal.toLowerCase()}:${h.position.toLowerCase()}`;
    if (guarded.has(k)) throw new EfsFault("INVARIANT", "a head is guarded twice in one save");
    guarded.add(k);
  }
  for (let i = 0; i < actions.length; i++) {
    const n = bodyLen((actions[i] as PlannedAction).body);
    if (n > L.maxBodyBytes)
      return {
        ok: false,
        at: i,
        reason: reason(
          "LIMIT_EXCEEDED",
          "after-replan",
          `a ${n}-byte body is over the ${L.maxBodyBytes}-byte record limit: chunk it`,
        ),
      };
  }
  const fits = (list: readonly PlannedAction[], first: boolean): true | Reason => {
    const t = tally(list);
    if (t.actions > L.maxActionsPerPublication)
      return reason(
        "LIMIT_EXCEEDED",
        "after-replan",
        `${t.actions} actions; the limit is ${L.maxActionsPerPublication}`,
      );
    if (t.binds > L.maxBindsPerPublication)
      return reason(
        "LIMIT_EXCEEDED",
        "after-replan",
        `${t.binds} binds; the limit is ${L.maxBindsPerPublication}`,
      );
    if (t.bodyBytes > L.maxBodyBytesPerPublication)
      return reason(
        "LIMIT_EXCEEDED",
        "after-replan",
        `${t.bodyBytes} body bytes; the limit is ${L.maxBodyBytesPerPublication}`,
      );
    // The read set's grid, before gas (the reference's order). Units that would leave a principal and a position with
    // no head between them don't share a publication.
    const heads = guardHeadsOf(list);
    if (heads.length) {
      const g = guardGrid(heads);
      if (!g.ok)
        return reason(
          "LIMIT_EXCEEDED",
          "after-replan",
          "these guarded heads form no one read set (every principal at every position)",
        );
      const over = guardOver(g.grid.shape, gl);
      if (over !== null)
        return reason(
          "LIMIT_EXCEEDED",
          "after-replan",
          `a read set of ${g.grid.shape.principals} principals × ${g.grid.shape.positions} positions; ${over} is ${gl[over]}`,
        );
    }
    const r = ruleGas(list, m, first && o.firstWrite === true, o.typeNames);
    if (Math.max(r.E, r.V) > budget)
      return reason(
        "OVER_TX_GAS_CAP",
        "after-replan",
        `~${Math.max(r.E, r.V)} gas (E ${r.E}, V ${r.V}); the budget is ${budget} (cap ${o.txGasCap})`,
      );
    if (m.total && blockBudget !== undefined) {
      const all = publicationGas(list, m.total, first && o.firstWrite === true);
      if (all > blockBudget)
        return reason(
          "OVER_TX_GAS_CAP",
          "after-replan",
          `~${all} gas in all; the block budget is ${blockBudget} (block gas limit ${o.blockGasLimit})`,
        );
    }
    return true;
  };
  const parts: SplitPart[] = [];
  let current: PlannedAction[] = [];
  const partOf = (list: PlannedAction[], first: boolean): SplitPart => ({
    actions: list,
    gas: publicationGas(list, m, first && o.firstWrite === true),
    rule: ruleGas(list, m, first && o.firstWrite === true, o.typeNames),
    ...(m.total ? { total: publicationGas(list, m.total, first && o.firstWrite === true) } : {}),
  });
  for (const u of units(actions)) {
    const alone = fits(u.list, parts.length === 0 && current.length === 0);
    if (alone !== true) return { ok: false, reason: alone, at: u.start };
    if (current.length && fits([...current, ...u.list], parts.length === 0) !== true) {
      parts.push(partOf(current, parts.length === 0));
      current = [];
    }
    current.push(...u.list);
  }
  if (current.length) parts.push(partOf(current, parts.length === 0));
  return { ok: true, parts, budget };
}

/** A part as a sequence keeps it: its actions and their bodies, and the planner's own batching estimate. */
export interface PartBody {
  actions: readonly ActionData[];
  bodies: readonly Hex[];
  /** The planner's estimate of the part in a batch (batchGasOf), when a planner made it. */
  gas?: number;
  /** With an amsterdam model: the planner's whole-gas estimate. */
  total?: number;
  /** The part's read-set guard (SequencePart.guard), priced with it when the part carries no estimate. */
  guard?: readonly PartGuardHead[];
}

/** The planning rule's budget: ⌊txGasCap × (100 − headroomPercent) / 100⌋ (headroom as a fraction). */
export function budgetOf(txGasCap: bigint, headroom = 0.15): number {
  const percent = Math.round(headroom * 100);
  return Number((txGasCap * BigInt(100 - percent)) / 100n);
}

/** A list's kind (gas/model.json lists): a posting list, or an author's own list at a place (the bitmap store). */
export type ListKind = "posting" | "own";

/**
 * The state of a list's next append from its count before (gas-plan.mjs listState): "new" (the list is empty), "open"
 * (the append opens a storage word) or "inside".
 */
export function listState(kind: ListKind, entries: number): "new" | "open" | "inside" {
  if (!Number.isInteger(entries) || entries < 0)
    throw new EfsFault("INVARIANT", `a list count is a non-negative integer, not ${entries}`);
  const r = GAS_LISTS[kind];
  if ((r.new as readonly number[]).includes(entries)) return "new";
  const o = r.open;
  if ((o.entries as readonly number[]).includes(entries)) return "open";
  if (o.entriesMultipleOf > 0 && entries % o.entriesMultipleOf === 0) return "open";
  if (
    o.entriesModulo > 0 &&
    (o.remainders as readonly number[]).includes(entries % o.entriesModulo)
  )
    return "open";
  return "inside";
}

/**
 * The list terms of `n` appends, one after another, to one list holding `start` entries before the first
 * (gas-plan.mjs appendsOf, without a constants table: the reference's rule for its shared verdicts). A count not read
 * (`start` undefined) is priced at the dearest start: from one entry (the first append opens a word) when the count `n`
 * itself opens a word, else from an empty list (gas/model.json lists.unread).
 */
export function appendsOf(kind: ListKind, start: number | undefined, n = 1): ListTerms {
  if (n === 0) return {};
  const from = (s0: number): ListTerms => {
    const t: Partial<Record<ListTerm, number>> = {};
    for (let j = 0; j < n; j++) {
      const st = listState(kind, s0 + j);
      if (st === "inside") continue;
      const k: ListTerm = `${kind}${st === "new" ? "New" : "Open"}`;
      t[k] = (t[k] ?? 0) + 1;
    }
    return t;
  };
  if (start !== undefined) return from(start);
  return listState(kind, n) === "open" ? from(1) : from(0);
}

/** Sums list-term counts (gas-plan.mjs addLists). */
export function addLists(...terms: (ListTerms | undefined)[]): ListTerms {
  const out: Partial<Record<ListTerm, number>> = {};
  for (const t of terms)
    for (const [k, n] of Object.entries(t ?? {}))
      if (n) out[k as ListTerm] = (out[k as ListTerm] ?? 0) + n;
  return out;
}

/**
 * The list terms of one first TAG, FOLDER or folder-mark statement (either sign; gas-plan.mjs firstListsOf): `own` =
 * the author's own list at the place before it (TopicLookupReader.entryCount(author, purpose, place, below = false)),
 * `shared` = the place's shared count (placeCount(purpose, place, below = false).filings), null when the statement files
 * nothing there (a first "not this" at a position another author stated). Both counts include the publication's own
 * earlier first statements at that place. A count left out is unread: the dearest start.
 */
export function firstListsOf(own?: number, shared?: number | null): ListTerms {
  return addLists(appendsOf("own", own), shared === null ? {} : appendsOf("posting", shared));
}

/**
 * One roll-up level of a first TAG statement (gas/model.json lists.rollUps; gas-plan.mjs rollUpsOf): a roll-up list
 * holding `count` entries is priced `…New` when empty, else `…Existing`, plus one lists.postingOpen when its append
 * opens a word.
 */
export function rollUpOf(count: number): { level: "New" | "Existing"; opens: number } {
  const st = listState("posting", count);
  return { level: st === "new" ? "New" : "Existing", opens: st === "open" ? 1 : 0 };
}

/**
 * A conservative planning estimate of one part from its actions and bodies alone: new records at the dearest shape,
 * binds at the dearest row of their kind and taken as first statements, and the first-write surcharge always
 * included. With a floor, max(E, V) of that; plus intrinsic and calldata gas, as a batch of parts carries them.
 */
export function partGas(
  part: PartBody,
  m: GasModel | GasConstants,
  typeNames?: Readonly<Record<string, string>>,
): number {
  // A planner's own estimate is the authority for batching: it priced rows and per-level terms bare actions lack.
  const total = (m as GasModel).schedule === undefined;
  if (!total && part.gas !== undefined) return part.gas;
  if (total && part.total !== undefined) return part.total;
  // Without one, a TAG statement's per-level terms (its topic's depth) can't be known: it is never batched.
  if (part.actions.some((a) => a.purpose.toLowerCase() === PURPOSES.tag && isBindLike(a.kind)))
    return Number.POSITIVE_INFINITY;
  const heads = part.guard ?? [];
  const list: PlannedAction[] = part.actions.map((action, i) => {
    const mine = heads.filter((h) => h.action === i);
    return {
      action,
      body: part.bodies[i] ?? "0x",
      ...(action.kind === ACTION.UNBIND ? { firstStatement: true } : {}),
      ...(mine.length ? { guard: mine } : {}),
    };
  });
  const shown = publicationGas(list, m, true);
  const floor = (m as GasModel).floor;
  if (!floor) return shown;
  const r = ruleGas(list, m as GasModel, true, typeNames);
  return shown + Math.max(r.E, r.V) - r.E;
}

/**
 * Consecutive parts packed into atomic EIP-5792 batches, as lists of part indexes in order. An atomic batch may run
 * as ONE transaction (EIP-7702 and ERC-4337 accounts run it that way), so it is under the same per-transaction cap
 * as one part, and each call in it must still find its own floor. Each batch's summed `partGas` fits the budget.
 * Where the cap counts only execution gas (`model.total`), the summed whole gas must also fit the block budget, and
 * with no block gas limit known nothing is batched. At most `maxParts` per batch. A part that fits with no neighbour
 * goes alone.
 */
export function packBatches(
  parts: readonly PartBody[],
  g: {
    model: GasModel;
    txGasCap: bigint;
    headroom?: number;
    blockGasLimit?: bigint;
    typeNames?: Readonly<Record<string, string>>;
  },
  maxParts: number = Number.POSITIVE_INFINITY,
): number[][] {
  const keep = 1 - (g.headroom ?? 0.15);
  const budget = budgetOf(g.txGasCap, g.headroom);
  const total = g.model.total;
  const blockBudget =
    total && g.blockGasLimit !== undefined ? Math.floor(Number(g.blockGasLimit) * keep) : undefined;
  const alone = total !== undefined && blockBudget === undefined;
  const out: number[][] = [];
  let batch: number[] = [];
  let gas = 0;
  let all = 0;
  parts.forEach((p, i) => {
    // A later placement needs the actual admission ordinal before it can be signed.
    if (p.guard?.some((h) => h.afterMark)) {
      if (batch.length) out.push(batch);
      out.push([i]);
      batch = [];
      gas = 0;
      all = 0;
      return;
    }
    const pg = partGas(p, g.model, g.typeNames);
    const pa = total ? partGas(p, total) : 0;
    const fits =
      batch.length > 0 &&
      !alone &&
      batch.length < maxParts &&
      gas + pg <= budget &&
      (blockBudget === undefined || all + pa <= blockBudget);
    if (!fits && batch.length) {
      out.push(batch);
      batch = [];
      gas = 0;
      all = 0;
    }
    batch.push(i);
    gas += pg;
    all += pa;
  });
  if (batch.length) out.push(batch);
  return out;
}

/**
 * @internal Whether this deployment's chain takes atomic EIP-5792 batches at all: not where the document states a
 * fixed base fee. wallet_sendCalls carries no fee fields, so the wallet prices each call itself, from eth_feeHistory,
 * which underprices a fixed-fee chain. There every part goes alone (batch.ts mayBatch and sendPlansAsBatch).
 */
export const batchesOn = (d: DeploymentInfo): boolean => d.chain?.fixedBaseFee === undefined;

/**
 * @internal The wallet approvals a save's parts take with a wallet that runs calls atomically, as a review counts them
 * (`prompts.atomicBatch`): the batches the parts pack into (packBatches), or one per part where the chain takes no
 * batch (batchesOn).
 */
export function atomicApprovals(
  d: DeploymentInfo,
  parts: readonly PartBody[],
  g: Parameters<typeof packBatches>[1],
): number {
  return batchesOn(d) ? packBatches(parts, g).length : parts.length;
}

/** EIP-7825's per-transaction gas cap (2^24): the default when the deployment document states none. */
export const TX_GAS_CAP: bigint = BigInt(GAS_PLANNING.txGasCap);
/** The cap of this deployment's chain (efs-deployment.chain.txGasCap). Always enforced. */
export const txGasCapOf = (d: DeploymentInfo): bigint => d.chain?.txGasCap ?? TX_GAS_CAP;

export type GasPlan =
  | {
      ok: true;
      model: GasModel;
      txGasCap: bigint;
      /** The contracts' planning headroom (planning.headroomPercent / 100). */
      headroom: number;
      blockGasLimit?: bigint;
      /** Type names by Type id (lowercase), from the deployment. */
      typeNames: Readonly<Record<string, string>>;
    }
  | { ok: false; reason: Reason };

/** The work-model formula the planner implements (gas/model.json floor, formula 3). */
export const FLOOR_FORMULA = 3;

/** Type names by Type id (lowercase), from a deployment's typeIds. */
export const typeNamesOf = (d: DeploymentInfo): Record<string, string> =>
  Object.fromEntries(Object.entries(d.typeIds ?? {}).map(([name, id]) => [id.toLowerCase(), name]));

/**
 * A refusal when the chain's kernel prices its floor differently from the model this SDK plans with, else null: the
 * formula must be the one implemented here, and the deployment's work model and floor limits must equal the model's
 * field by field (the fixture's `verify` checks the same on chain).
 */
export function floorMismatch(d: DeploymentInfo, m: GasModel): Reason | null {
  const f = m.floor;
  if (f && f.workModel.formulaVersion !== FLOOR_FORMULA)
    return reason(
      "UNSUPPORTED_PROFILE",
      "never",
      `the gas model's work model is formula ${f.workModel.formulaVersion}; this SDK plans with formula ${FLOOR_FORMULA}`,
    );
  const k = d.kernelFloor;
  if (!k) return null;
  if (!f)
    return reason(
      "UNSUPPORTED_PROFILE",
      "never",
      "the deployment's kernel reserves an index floor, and this gas model has none: pass a model with `floor`",
    );
  const differs = [
    ...Object.entries(k.workModel)
      .filter(([key, v]) => {
        const mine = (f.workModel as unknown as Record<string, number | string>)[key];
        return typeof v === "string" && typeof mine === "string"
          ? v.toLowerCase() !== mine.toLowerCase()
          : mine !== v;
      })
      .map(([key]) => `workModel.${key}`),
    ...(["floorFreshGas", "floorRewriteGas", "kernelTail"] as const)
      .filter((key) => k[key] !== f.limits[key])
      .map((key) => `limits.${key}`),
  ];
  if (differs.length)
    return reason(
      "UNSUPPORTED_PROFILE",
      "never",
      `the deployment's kernel floor is not this gas model's (${differs.join(", ")})`,
    );
  return null;
}

type Schedule = {
  target: string;
  schedule: string;
  hardforks: readonly string[];
  /** The pair's per-transaction cap; null where it is the chain's own limit, stated by the document (shanghai). */
  txGasCap: number | null;
  constants: GasConstants;
  executionGas?: GasConstants;
  floor?: FloorModel;
};

const PAIRS = GAS_SCHEDULES as unknown as Readonly<Record<string, Schedule>>;

/**
 * The vendored gas figures of this deployment's chain, by (target, schedule) pair (efs-gas-model/3): `name` is the
 * fee schedule, `pair` the key. An efs-deployment/2 document names its pair (chain.pair), which must be one this SDK
 * carries; a pair recorded as null (unmeasured) has none. A /1 document names a schedule (chain.feeSchedule, else the
 * one whose hardforks include chain.hardfork) and maps to the one pair that prices it, codegen having checked each
 * schedule is priced on one pair. Undefined when the document has no `chain` block or nothing matches.
 */
export function feeScheduleOf(
  d: DeploymentInfo,
): { name: string; pair: string; schedule: Schedule } | undefined {
  const chain = d.chain;
  if (!chain) return undefined;
  if (typeof chain.target === "string") {
    // efs-deployment/2: the document's pair or nothing, and only a pair that is its own target and schedule
    const sch = typeof chain.pair === "string" ? PAIRS[chain.pair] : undefined;
    if (!sch || sch.target !== chain.target || sch.schedule !== chain.feeSchedule) return undefined;
    return { name: sch.schedule, pair: chain.pair as string, schedule: sch };
  }
  const named =
    chain.feeSchedule ??
    Object.values(PAIRS).find((p) => p.hardforks.includes(chain.hardfork))?.schedule;
  const pairs = Object.entries(PAIRS).filter(([, p]) => p.schedule === named);
  if (pairs.length !== 1) return undefined;
  const [pair, sch] = pairs[0] as [string, Schedule];
  return { name: sch.schedule, pair, schedule: sch };
}

/**
 * The gas model and cap to split with on this deployment's chain: its (target, schedule) pair (feeScheduleOf).
 * Refused, never guessed, when the document has no `chain` block, names a pair this SDK was not generated with or
 * records it as unmeasured, is an efs-deployment/1 document off the prague target (shanghai: redeploy from the
 * current release), or records a kernel floor the model does not price.
 */
export function gasPlanFor(d: DeploymentInfo): GasPlan {
  const chain = d.chain;
  if (!chain)
    return {
      ok: false,
      reason: reason(
        "UNSUPPORTED_PROFILE",
        "never",
        "the deployment document has no `chain` block naming its fee schedule: pass a gas model",
      ),
    };
  const found = feeScheduleOf(d);
  if (!found) {
    const asked =
      typeof chain.target === "string"
        ? typeof chain.pair === "string"
          ? `pair ${chain.pair} (target ${chain.target}, fee schedule ${chain.feeSchedule ?? "none"})`
          : `target ${chain.target} on fee schedule ${chain.feeSchedule ?? "none"} (the document records the pair as unmeasured)`
        : chain.feeSchedule
          ? `fee schedule ${chain.feeSchedule}`
          : `hardfork ${chain.hardfork}`;
    return {
      ok: false,
      reason: reason(
        "UNSUPPORTED_PROFILE",
        "never",
        `no gas model for ${asked} in this SDK (it has ${Object.keys(PAIRS).join(", ")})`,
      ),
    };
  }
  const { name, pair, schedule: sch } = found;
  // An efs-deployment/1 document predates build targets: its bytes are known only on the prague target. On shanghai
  // they came from the retired edition, not the shanghai target these figures were measured on (PM 2026-12-09), so
  // planning there is refused; reads (feeScheduleOf's bounds) are unaffected.
  if (typeof chain.target !== "string" && sch.target !== "prague")
    return {
      ok: false,
      reason: reason(
        "UNSUPPORTED_PROFILE",
        "never",
        `this efs-deployment/1 document is on the ${name} fee schedule, whose bytes came from before build targets ` +
          `(the retired ${name} edition), not the ${sch.target} target this SDK's ${pair} figures were measured on: ` +
          "redeploy from the current release (an efs-deployment/2 document names its target); reading is unaffected",
      ),
    };
  const base = sch.executionGas
    ? { ...sch.executionGas, schedule: name, pair, total: sch.constants }
    : { ...sch.constants, schedule: name, pair };
  const model: GasModel = sch.floor ? { ...base, floor: sch.floor } : base;
  const mismatch = floorMismatch(d, model);
  if (mismatch) return { ok: false, reason: mismatch };
  return {
    ok: true,
    model,
    txGasCap: chain.txGasCap,
    headroom: GAS_PLANNING.headroomPercent / 100,
    ...(chain.blockGasLimit !== null ? { blockGasLimit: chain.blockGasLimit } : {}),
    typeNames: typeNamesOf(d),
  };
}
