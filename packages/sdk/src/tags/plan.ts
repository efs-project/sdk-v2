// SPDX-License-Identifier: MIT
// Tag planners (the tag release): planTag ("thing is in topic, with number n ≥ 0"), planDeny ("not this", n < 0) and
// planUntag (back to "said nothing"). Each reads, at one block, which word pages and path records already exist, the
// writer's own head at each (topic, thing), how many authors ever stated there, and the roll-up lists' sizes at each
// proper ancestor; then it plans:
//   - registration first, in the chain's order (word pages, then path records from two words on, parent first), so
//     every topic is registered strictly before its first statement (FilesFinalValidator code 9). A deep new path may
//     take earlier parts of its own; they are harmless if the save is abandoned;
//   - one statement per target, priced by its gas row (a fresh pair, a later author's first yes, a number change, a
//     lone negative, a mask, a release, a restore) and, for a first statement, the per-level terms at each ancestor;
//   - parts by the planning rule (splitPublications), never a shortened path.
// A batch plans every statement or none, listing each refusal by index. Words are checked against the chain's own
// grammar after the caller's fold (efs/fold/1 is not ruled yet): a refused word is MISUSE, never a revert.

import { decodeFunctionResult, encodeFunctionData } from "viem";
import type { DiscardAdvisory, PlannerWriter } from "../actions/advisory.js";
import type { GuardHead } from "../actions/guard.js";
import type { PartUnit } from "../actions/journal.js";
import type { SequencePartInput } from "../actions/sequence.js";
import {
  addLists,
  atomicApprovals,
  batchGasOf,
  firstListsOf,
  type ListTerms,
  type PlannedAction,
  rollUpOf,
  splitPublications,
} from "../actions/split.js";
import type { ActionData, EffectView } from "../actions/types.js";
import { type CallRequest, callsAt } from "../chain/basis.js";
import { type Basis, onEndpoint, type Session, type Step } from "../chain/pool.js";
import type { Efs } from "../client.js";
import { type CallOpts, EfsFault, misuse, type Reason, reason } from "../core/errors.js";
import { type Address, type Hex, lower, type PrincipalId, ZERO_WORD } from "../core/hex.js";
import type { PinResult } from "../deployment/pin.js";
import { type Ctx, EMPTY_BASIS, type FileRef, type RevisionRef } from "../files/bytes.js";
import { decodeCreator, type FolderRef, subjectInfoCall } from "../files/folders.js";
import {
  consistentSnapshot,
  decodeHeadSnapshots,
  type GuardedHeadOf,
  guardHead,
  guardingOf,
  headSnapshotsCall,
  partGuardOf,
  readTerm,
  type Snapshot,
  snapshotChunk,
  withGuard,
  writtenTerm,
} from "../files/guardheads.js";
import { checkedGasSetup, type GasOpts } from "../files/plan.js";
import { ledgerViewsAbi, topicLookupReaderAbi } from "../generated/abis.js";
import { PURPOSES } from "../generated/constants.js";
import { foldLoaded, foldReady } from "../names/fold.js";
import type { FoldStep } from "../names/links.js";
import { bindingKey, positionKey } from "../protocol/keys.js";
import {
  chainStatus,
  headConsistent,
  headState,
  headsAtServed,
  neverBoundHead,
} from "../protocol/status.js";
import {
  automaticMarks,
  markKindConsistent,
  markLevels,
  type PlacementReview,
} from "./mark-walk.js";
import {
  denyAction,
  homeId,
  numberOf,
  pathIds,
  pathRecordAction,
  strengthOf,
  type TopicId,
  type TopicTypes,
  tagAction,
  topicTypesOf,
  untagAction,
  wordPageAction,
  wordPageId,
} from "./topics.js";
import { foldTyped } from "./typed.js";
import {
  readTypedLabels,
  type TypedLabelReview,
  type TypedLabelSeen,
  typedLabelActions,
  typedLabelsOf,
  typedPartUnits,
} from "./typedlabels.js";

/** Where a statement is made: a topic by its words (registered as needed), or a home (an address; no record). */
export type TagPlace = readonly string[] | { kind: "home"; address: Address };
/**
 * What a statement is about: any existing record or subject, or an address. `record` is any record by its id, of any
 * Type (another app's record, say), checked to exist like a revision, folder or topic; it reads back as kind "record"
 * with its Type id (or as "folder", "revision" or "topic" when it is one of those).
 */
export type TagTarget =
  | FileRef
  | RevisionRef
  | FolderRef
  | { kind: "topic"; id: Hex }
  | { kind: "record"; id: Hex }
  | { kind: "address"; address: Address };

export interface TagInput {
  topic: TagPlace;
  targets: readonly TagTarget[];
  /** planTag: 0..65,535 (default 0). planDeny: −1..−65,536 (default −1). Ignored by planUntag. */
  number?: number;
}

export interface TagPlanOpts extends CallOpts, GasOpts {
  /** Folds each typed word before the chain's grammar checks it. Default: foldWord (efs/fold/1). */
  fold?: FoldStep;
  /** Refuse (TOO_LARGE) rather than plan more parts than this. Default 64. */
  maxParts?: number;
  /** Each part's deadline, in seconds from the block it is planned at (default 15 minutes). */
  deadlineSeconds?: number;
  /**
   * Keep a typed form differing from the word's display as the word page's und label. By default, missing
   * emoji selectors next to a joiner or in a digit keycap are ignored; true keeps those differences too.
   * False: no typed form, no read for it, and the review's typedLabels is empty. It costs: on prague a
   * first tag bind is 393,105 gas by the vendored model, and a first typed form (its text record and its bind) adds
   * about 607,000 (contracts display-name.md, row a2). planUntag never keeps one. planNewFolder keeps the last
   * word's typed form as the folder's own label instead, by the same comparison.
   */
  keepTyped?: boolean;
}

/** Options specific to a positive TAG, including a text post. */
export interface PositiveTagPlanOpts extends TagPlanOpts {
  /** Advanced: register and tag without walking or showing the topic in its parents. */
  unlisted?: boolean;
}

export interface TagRefusal {
  index: number;
  code: /** The target names no record or created subject (and is not an address). */
    | "TARGET_ABSENT"
    /** Your statement there already has this number. */
    | "UNCHANGED"
    /** planUntag: you have said nothing there to take back. */
    | "NOT_STATED";
  target: TagTarget;
}

export interface TagStatementReview {
  target: TagTarget;
  /** The thing's word: the target's id, or the padded address. */
  thing: Hex;
  position: Hex;
  /** The number this statement sets (null: untag, back to "said nothing"). */
  number: number | null;
  /** Your number there before (null when you said nothing). */
  before: number | null;
  /** Your first statement on this (topic, thing): it files the first-statement lists. */
  first: boolean;
}

export interface TagReview extends PlacementReview {
  kind: "efs.tagReview";
  author: PrincipalId;
  /**
   * The place: a topic (its words and id) or a home (its address and id). `typed`: what was typed, one per word,
   * present only when a word differs from its stored (folded) form ("École" for école).
   */
  place:
    | { kind: "topic"; words: readonly string[]; id: TopicId; typed?: readonly string[] }
    | { kind: "home"; address: Address; id: Hex };
  /** The topics this save registers (each missing prefix, root first), with their ids. */
  newTopics: readonly { words: readonly string[]; id: TopicId }[];
  /** Records the save publishes: word pages and path records, and the typed forms' new text records (typedLabels). */
  records: number;
  statements: readonly TagStatementReview[];
  /**
   * The typed forms this save keeps (PM ruling B): each retained difference from the word's display, with `write: true` when
   * the save writes it as the word page's `und` label (a text/1 record when new, and the label), `false` when your
   * `und` label there is that text already. Empty when no form needs keeping.
   */
  typedLabels: readonly TypedLabelReview[];
  parts: number;
  prompts: { sequential: number; atomicBatch: number };
  gas: { perPart: readonly number[]; schedule: string };
}

export type TagPlanResult =
  | {
      kind: "efs.tagPlan";
      status: "PLANNED";
      parts: SequencePartInput[];
      review: TagReview;
      basis: Basis;
      /**
       * This journal's discarded-attempt advisory for the writer's account, read last (writer.discardAdvisory): outside
       * the parts, which no advisory changes. Show its line above the save while `active` is not empty, and hand it to
       * runSequence as `reviewedAdvisory`.
       */
      advisory: DiscardAdvisory;
    }
  | { kind: "efs.tagPlan"; status: "REFUSED"; refused: readonly TagRefusal[]; basis: Basis }
  | { kind: "efs.tagPlan"; status: "TOO_LARGE"; reason: Reason }
  /** The chain could not be read (or answered something this SDK does not accept): nothing was decided. */
  | { kind: "efs.tagPlan"; status: "UNKNOWN"; reason: Reason; basis?: Basis };

type Mode = "tag" | "deny" | "untag";

/**
 * @internal What planTextTag adds to a tag plan: records the save publishes when the chain lacks them (read in the
 * plan's own records() batch, never guessed), each kept in one publication with the statement about it; and `once`:
 * a yes you already state there, whatever its number, is UNCHANGED (never a number change).
 */
export interface TagExtra {
  /** The verified basis at which a topic supplied by id was reconstructed. */
  pin?: Extract<PinResult, { status: "VERIFIED" }>;
  publish?: readonly { id: Hex; action: ActionData; body: Hex; shape: string }[];
  once?: boolean;
}

/** Plan "each target is in this topic (or home), with number n ≥ 0" (default 0). */
export const planTag = (
  efs: Efs,
  writer: PlannerWriter,
  input: TagInput,
  o: PositiveTagPlanOpts = {},
): Promise<TagPlanResult> => plan(efs, writer, input, "tag", o);
/** Plan "not this" for each target at this topic (or home), with number n < 0 (default −1). */
export const planDeny = (
  efs: Efs,
  writer: PlannerWriter,
  input: TagInput,
  o: TagPlanOpts = {},
): Promise<TagPlanResult> => plan(efs, writer, input, "deny", o);
/** Plan taking your statements back (RELEASE): you say nothing about these targets there any more. */
export const planUntag = (
  efs: Efs,
  writer: PlannerWriter,
  input: Omit<TagInput, "number">,
  o: TagPlanOpts = {},
): Promise<TagPlanResult> => plan(efs, writer, input, "untag", o);

/**
 * @internal The thing's word for a target, and what proves it exists (tagAt takes the same mapping). `at` names the
 * target in a MISUSE ("target 2", "the thing"), with `details` attached.
 */
export function thingOf(
  t: TagTarget,
  at: string,
  details?: Record<string, unknown>,
): { thing: Hex; proof: "subject" | "record" | "address" } {
  const word = (h: unknown, what: string): Hex => {
    if (typeof h !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(h))
      throw misuse(`${at}: ${what} is 32 bytes of hex`, details);
    return lower(h as Hex);
  };
  switch (t?.kind) {
    case "file":
      return { thing: word(t.subject, "a file's subject"), proof: "subject" };
    case "revision":
      return { thing: word(t.recordId, "a revision's record id"), proof: "record" };
    case "folder":
      return { thing: word(t.directory, "a folder's record id"), proof: "record" };
    case "topic":
      return { thing: word(t.id, "a topic id"), proof: "record" };
    case "record":
      return { thing: word(t.id, "a record id"), proof: "record" };
    case "address":
      return { thing: homeId(t.address), proof: "address" };
    default:
      throw misuse(`${at} is not a file, revision, folder, topic, record or address`, details);
  }
}

/**
 * @internal The fold a planner readies (foldReady) before placeOf. A write that adds a statement runs the default
 * checkStableWord on every folded word, whatever fold made it, so it readies the default fold's data (undefined) even
 * with a caller's own fold; other writes ready the fold they fold with.
 */
export const placeFold = (fold: FoldStep | undefined, adds: boolean): FoldStep | undefined =>
  adds ? undefined : fold;

/**
 * @internal The words a caller's own fold makes of a place, for a write that adds a statement (their stability check
 * needs the default fold's data when one is non-ASCII); nothing otherwise. A fold that refuses or throws gives nothing:
 * placeOf then refuses the word itself.
 */
export function foldedBy(fold: FoldStep | undefined, adds: boolean, place: unknown): string[] {
  if (!adds || fold === undefined || !Array.isArray(place)) return [];
  const out: string[] = [];
  for (const typed of place)
    if (typeof typed === "string")
      try {
        const f = fold(typed);
        if (f.ok) out.push(f.word);
      } catch {
        // placeOf calls the fold again and lets its error through
      }
  return out;
}

/**
 * @internal A place from words or a home. Each typed word is folded by `fold` (default foldWord) and checked against
 * the chain's grammar (foldTyped: MISUSE naming the rule and the character only for text that cannot be a word); the
 * place carries the words stored and, when any differs, what was typed (`typed`, one per word). A write that adds a
 * statement also refuses a word the active fold would change (only a caller's own fold makes one: `not-own-fold`).
 */
export function placeOf(
  t: TopicTypes,
  p: TagPlace,
  fold: FoldStep | undefined,
  adds = false,
): { place: TagReview["place"]; words: string[]; typed: string[]; ids: TopicId[] } {
  if (!Array.isArray(p)) {
    const home = p as { kind: "home"; address: Address };
    if (home?.kind !== "home")
      throw misuse("a place is a list of words or { kind: 'home', address }");
    return {
      place: { kind: "home", address: home.address, id: homeId(home.address) },
      words: [],
      typed: [],
      ids: [],
    };
  }
  if (p.length === 0) throw misuse("a topic is at least one word");
  const folded = (p as readonly unknown[]).map((typed, i) => foldTyped(typed, i, fold, adds));
  const words = folded.map((f) => f.word);
  const typed = folded.map((f) => f.typed);
  const ids = pathIds(t, words);
  return {
    place: {
      kind: "topic",
      words,
      id: ids[ids.length - 1] as TopicId,
      ...(typed.some((x, i) => x !== words[i]) ? { typed } : {}),
    },
    words,
    typed,
    ids,
  };
}

/** @internal */
export const failed = (out: { ok: false; reason: Reason } | undefined): Step<never> => ({
  ok: false,
  retryElsewhere: true,
  reason: out ? out.reason : reason("RPC_UNAVAILABLE", "transient"),
});
/** @internal */
export const badReply = (what: string): Step<never> => ({
  ok: false,
  retryElsewhere: true,
  reason: reason("RPC_ERROR", "transient", `${what} did not decode`),
});
/** @internal */
export const callOf = (
  to: Hex,
  abi: readonly unknown[],
  functionName: string,
  args: readonly unknown[],
): CallRequest => ({
  to: to as `0x${string}`,
  data: encodeFunctionData({ abi: abi as never, functionName, args } as never),
});
/** @internal */
export function decoded<T>(
  abi: readonly unknown[],
  functionName: string,
  out: { ok: boolean; result?: unknown } | undefined,
): Step<T> {
  if (!out?.ok) return failed(out as { ok: false; reason: Reason } | undefined);
  try {
    return {
      ok: true,
      value: decodeFunctionResult({
        abi: abi as never,
        functionName,
        data: out.result as Hex,
      } as never) as T,
    };
  } catch {
    return badReply(functionName);
  }
}

type RawHead = {
  state: number;
  revision: bigint;
  admission: bigint;
  strength: number;
  targetKind: number;
  target: Hex;
};
/** The most ids one records() call takes (Limits.maxReadIds). */
export const READ_IDS = 64;

/** @internal planTag with planTextTag's additions (TagExtra). */
export const planTagWith = (
  efs: Efs,
  writer: PlannerWriter,
  input: TagInput,
  extra: TagExtra,
  o: PositiveTagPlanOpts = {},
): Promise<TagPlanResult> => plan(efs, writer, input, "tag", o, extra);

async function plan(
  efs: Efs,
  writer: PlannerWriter,
  input: TagInput,
  mode: Mode,
  o: PositiveTagPlanOpts,
  extra: TagExtra = {},
): Promise<TagPlanResult> {
  const d = efs.deployment;
  const t = topicTypesOf(d);
  const lookup = d.readers.topicLookup;
  if (!lookup)
    throw misuse("this deployment names no topic lookup reader (it predates the tag release)");
  if (!input.targets?.length) throw misuse("a tag plan needs at least one target");
  const me = lower(writer.principal) as PrincipalId;
  const n = mode === "untag" ? null : (input.number ?? (mode === "tag" ? 0 : -1));
  if (n !== null) {
    const s = strengthOf(n);
    if (mode === "tag" && s.unbind)
      throw misuse("planTag's number is 0 or more: use planDeny for a negative one");
    if (mode === "deny" && !s.unbind)
      throw misuse("planDeny's number is below 0: use planTag for 0 or more");
  }
  {
    const ready = foldReady(
      placeFold(o.fold, mode !== "untag"),
      input.topic,
      foldedBy(o.fold, mode !== "untag", input.topic),
    );
    const why = ready ? await foldLoaded(ready) : null;
    if (why) return { kind: "efs.tagPlan", status: "UNKNOWN", reason: why };
  }
  const { place, words, typed, ids } = placeOf(t, input.topic, o.fold, mode !== "untag");
  // The typed forms this save keeps (PM ruling B): compare with the word's display.
  const typedLabels =
    mode === "untag" || o.keepTyped === false ? [] : typedLabelsOf(t, words, typed, o.keepTyped);
  const placeId = place.id;
  // Every word's page, so a tag on an existing topic republishes nothing.
  const pageIds = words.map((w) => lower(wordPageId(t, w)) as Hex);
  const ancestors = ids.slice(0, -1);
  const things = input.targets.map((x, i) => ({
    target: x,
    ...thingOf(x, `target ${i}`, { index: i }),
  }));
  if (new Set(things.map((x) => x.thing)).size !== things.length)
    throw misuse("the same target is listed twice");
  const positions = things.map((x) => lower(positionKey(PURPOSES.tag, placeId, x.thing)));

  const path = mode === "tag" && o.unlisted !== true ? markLevels(words, ids) : [];
  const pin = extra.pin ?? (await efs.at("latest", o));
  if (pin.status !== "VERIFIED")
    return {
      kind: "efs.tagPlan",
      status: "UNKNOWN",
      reason: pin.status === "UNKNOWN" ? pin.reason : reason("NOT_VERIFIED_DEPLOYMENT", "never"),
    };
  const basis = pin.basis;
  // Whether this writer guards: the Realm's capabilities as the chain gave them at this pin (never the document's).
  const guard = guardingOf(writer, pin.live);
  if (!guard.ok) return { kind: "efs.tagPlan", status: "UNKNOWN", reason: guard.reason };
  const ctx: Ctx = { efs, requests: 0 };
  type Seen = {
    present: Set<string>;
    created: Map<number, boolean>;
    heads: RawHead[];
    marks: Map<Hex, RawHead>;
    markGuards: Map<Hex, GuardedHeadOf<RawHead>>;
    /** With a guard: each statement's expected snapshot of your head (guardheads.ts), by statement. */
    snapshots: Snapshot[];
    statements: bigint[];
    typedSeen: TypedLabelSeen;
    mineBelow: bigint[];
    sharedBelow: bigint[];
  };
  const r = await onEndpoint<Seen>(
    efs._internal.pool,
    async (s: Session) => {
      // One batch: records (every word page, every path record, record targets), created subjects, heads, author
      // counts, roll-up sizes. records() takes at most READ_IDS ids a call, so the ids go in chunks.
      const recordIds = [
        ...new Set([
          ...pageIds,
          ...ids,
          ...things.filter((x) => x.proof === "record").map((x) => x.thing),
        ]),
      ];
      const calls: CallRequest[] = [];
      const chunks: { at: number; ids: Hex[] }[] = [];
      for (let k = 0; k < recordIds.length; k += READ_IDS) {
        const chunk = recordIds.slice(k, k + READ_IDS) as Hex[];
        chunks.push({
          at:
            calls.push(
              callOf(d.readers.ledgerViews, ledgerViewsAbi, "records", [d.ledger, chunk]),
            ) - 1,
          ids: chunk,
        });
      }
      const subjIdx = things.map((x) =>
        x.proof === "subject" ? calls.push(subjectInfoCall(efs, x.thing)) - 1 : -1,
      );
      const headIdx = positions.map(
        (p) =>
          calls.push(
            callOf(d.readers.ledgerViews, ledgerViewsAbi, "headsAt", [d.ledger, [me], p]),
          ) - 1,
      );
      // This writer's raw heads, including revision after release; never a Lens resolution.
      const markIdx: { at: number; count: number }[] = [];
      for (let k = 0, n = d.limits.maxReadIds; k < path.length; k += n) {
        const keys = path.slice(k, k + n).map((l) => bindingKey(me, l.position));
        markIdx.push({
          at:
            calls.push(callOf(d.readers.ledgerViews, ledgerViewsAbi, "heads", [d.ledger, keys])) -
            1,
          count: keys.length,
        });
      }
      const authorIdx = positions.map(
        (p) =>
          calls.push(callOf(lookup, topicLookupReaderAbi, "authorCount", [p, EMPTY_BASIS])) - 1,
      );
      const mineIdx = ancestors.map(
        (a) =>
          calls.push(
            callOf(lookup, topicLookupReaderAbi, "entryCount", [
              me,
              PURPOSES.tag,
              a,
              true,
              EMPTY_BASIS,
            ]),
          ) - 1,
      );
      const sharedIdx = ancestors.map(
        (a) =>
          calls.push(
            callOf(lookup, topicLookupReaderAbi, "placeCount", [
              PURPOSES.tag,
              a,
              true,
              EMPTY_BASIS,
            ]),
          ) - 1,
      );
      // The guard's consistency check, in the same batch: the endpoint's own snapshots of your heads here.
      const snapIdx: { at: number; from: number; count: number }[] = [];
      const allPositions = [...positions, ...path.map((l) => l.position)];
      if (guard.on)
        for (let k = 0, n = snapshotChunk(d, 1); k < allPositions.length; k += n) {
          const chunk = allPositions.slice(k, k + n);
          snapIdx.push({
            at: calls.push(headSnapshotsCall(d, [me], chunk)) - 1,
            from: k,
            count: chunk.length,
          });
        }
      ctx.requests += calls.length;
      const outs = await callsAt(s, basis, calls);
      const present = new Set<string>();
      for (const c of chunks) {
        const rec = decoded<[readonly number[], readonly unknown[]]>(
          ledgerViewsAbi,
          "records",
          outs[c.at],
        );
        if (!rec.ok) return rec;
        const [statuses] = rec.value;
        if (statuses.length !== c.ids.length) return badReply("records (one per id)");
        for (const [i, st] of statuses.entries()) {
          const cs = chainStatus(st);
          if (cs === "PRESENT") present.add(c.ids[i] as string);
          // Anything but a proven absence is not "absent": the plan is UNKNOWN, never a false TARGET_ABSENT.
          else if (cs !== "ABSENT_PROVEN")
            return {
              ok: false,
              retryElsewhere: true,
              reason: reason("NOT_YET_DECIDABLE", "transient", `records answered ${cs}`),
            };
        }
      }
      if (extra.pin && [...ids, ...pageIds].some((id) => !present.has(id)))
        return badReply("registered topic disagrees with its path at this block");
      const created = new Map<number, boolean>();
      for (const [i, k] of subjIdx.entries()) {
        if (k < 0) continue;
        const c = decodeCreator(outs[k]);
        if (!c.ok) return c;
        created.set(i, c.value !== null);
      }
      const heads: RawHead[] = [];
      for (const k of headIdx) {
        const h = decoded<[number, unknown, number, readonly RawHead[]]>(
          ledgerViewsAbi,
          "headsAt",
          outs[k],
        );
        if (!h.ok) return h;
        if (!headsAtServed(h.value[0])) return badReply(`headsAt (status ${h.value[0]})`);
        const mine = h.value[3][0];
        if (!mine || h.value[3].length !== 1) return badReply("headsAt (your head)");
        if (!headConsistent(mine.state, mine.revision))
          return badReply("headsAt (a state its revision contradicts)");
        heads.push({
          state: Number(mine.state),
          revision: BigInt(mine.revision),
          admission: BigInt(mine.admission),
          strength: Number(mine.strength),
          targetKind: Number(mine.targetKind),
          target: lower(mine.target),
        });
      }
      const marks = new Map<Hex, RawHead>();
      for (const c of markIdx) {
        const out = decoded<[readonly RawHead[]]>(ledgerViewsAbi, "heads", outs[c.at]);
        if (!out.ok) return out;
        const [mine] = out.value;
        if (mine.length !== c.count) return badReply("heads (one per mark)");
        for (const h of mine) {
          if (!headConsistent(h.state, h.revision) || headState(h.state) === "UNRECOGNIZED")
            return badReply("heads (unknown or inconsistent mark state)");
          const level = path[marks.size];
          if (!level || !markKindConsistent(h, level.child))
            return badReply("heads (mark child is not a record)");
          marks.set(level.position, h);
        }
      }
      // Each expected snapshot computed from the head just read (a removed TAG head stores its role, the thing), and
      // checked against the endpoint's own: never taken from it.
      const snapshots: Snapshot[] = [];
      const markGuards = new Map<Hex, GuardedHeadOf<RawHead>>();
      for (const c of snapIdx) {
        const sn = decodeHeadSnapshots(outs[c.at], c.count);
        if (!sn.ok) return sn;
        for (let j = 0; j < c.count; j++) {
          const i = c.from + j;
          const level = path[i - positions.length];
          const head = (level ? marks.get(level.position) : heads[i]) as RawHead;
          const v = consistentSnapshot(
            head,
            level ? PURPOSES.childMark : PURPOSES.tag,
            level ? level.child : (things[i]?.thing as Hex),
            sn.value.snapshots[j] as Hex,
            sn.value.targets[j] as Hex,
          );
          if (!v.ok) return v;
          if (level) markGuards.set(level.position, { ...v.value, head });
          else snapshots.push(v.value);
        }
      }
      // Counts only price the plan: an unreadable one is priced as the dearer (new) case, never refused.
      const counted = (k: number, fn: "authorCount" | "entryCount" | "placeCount"): bigint => {
        const c = decoded<[{ status: number }, number, bigint, bigint]>(
          topicLookupReaderAbi,
          fn,
          outs[k],
        );
        if (!c.ok || chainStatus(c.value[0].status) !== "PRESENT") return 0n;
        return fn === "placeCount" ? BigInt(c.value[3]) : BigInt(c.value[2]);
      };
      // The writer's own und label at each typed word's page, at the same block.
      const typedSeen = await readTypedLabels(s, basis, ctx, me, typedLabels, guard.on);
      if (!typedSeen.ok) return typedSeen;
      return {
        ok: true,
        value: {
          present,
          created,
          heads,
          marks,
          markGuards,
          snapshots,
          typedSeen: typedSeen.value,
          statements: authorIdx.map((k) => counted(k, "authorCount")),
          mineBelow: mineIdx.map((k) => counted(k, "entryCount")),
          sharedBelow: sharedIdx.map((k) => counted(k, "placeCount")),
        },
      };
    },
    o,
  );
  if (!r.ok) return { kind: "efs.tagPlan", status: "UNKNOWN", reason: r.reason, basis };
  const seen = r.value;

  // ---- registration: each missing word page, then each missing path record, root first
  const pages = words.map((_, i) => i).filter((i) => !seen.present.has(pageIds[i] as string));
  const paths = ids
    .map((id, i) => ({ id, len: i + 1 }))
    .filter((x) => x.len >= 2 && !seen.present.has(x.id));
  const registration: PlannedAction[] = [
    ...pages.map((i) => {
      const a = wordPageAction(t, words[i] as string);
      return { action: a.action, body: a.body, shape: "topic-word/1" };
    }),
    ...paths.map((x) => {
      const a = pathRecordAction(t, ids[x.len - 2] as Hex, words[x.len - 1] as string);
      return { action: a.action, body: a.body, shape: "topic/1" };
    }),
  ];
  const newTopics = ids
    .map((id, i) => ({ words: words.slice(0, i + 1), id }))
    .filter((x) => !seen.present.has(x.id));

  // ---- records this save publishes (TagExtra): only those the chain lacks at the basis, each grouped with the
  // statement about it, so no split ever sends one without the other
  const publishing = new Map(
    (extra.publish ?? []).map((p, k) => [lower(p.id), { ...p, group: k + 1 }]),
  );
  const published: PlannedAction[] = [];
  const groupOf = new Map<string, number>();
  for (const [id, p] of publishing)
    if (!seen.present.has(id)) {
      published.push({ action: p.action, body: p.body, shape: p.shape, group: p.group });
      groupOf.set(id, p.group);
    }

  // ---- the statements
  const refused: TagRefusal[] = [];
  const statements: PlannedAction[] = [];
  const reviews: TagStatementReview[] = [];
  const mineFiled = seen.mineBelow.map(Number);
  const sharedFiled = seen.sharedBelow.map(Number);
  /**
   * A first statement's roll-up levels and list terms (gas/model.json lists.rollUps and lists.firstStatements): each
   * proper ancestor's roll-up (the author's, and the shared one when it files) is new when empty, else existing plus a
   * postingOpen when its append opens a word, counted as this plan's earlier statements leave it; the place's own and
   * shared lists are unread (firstListsOf), the shared one left out when the statement files nothing there.
   */
  const levels = (
    shared: boolean,
  ): {
    levels: Partial<Record<"mineNew" | "mineExisting" | "sharedNew" | "sharedExisting", number>>;
    lists: ListTerms;
  } => {
    const out: Record<string, number> = {};
    let opens = 0;
    const one = (filed: number[], a: number, which: "mine" | "shared") => {
      const r = rollUpOf(filed[a] ?? 0);
      out[`${which}${r.level}`] = (out[`${which}${r.level}`] ?? 0) + 1;
      opens += r.opens;
      filed[a] = (filed[a] ?? 0) + 1;
    };
    ancestors.forEach((_, a) => {
      one(mineFiled, a, "mine");
      if (shared) one(sharedFiled, a, "shared");
    });
    return {
      levels: out,
      lists: addLists(firstListsOf(undefined, shared ? undefined : null), { postingOpen: opens }),
    };
  };
  for (const [i, x] of things.entries()) {
    const head = seen.heads[i] as RawHead;
    const state = headState(head.state);
    const before = numberOf(head.state, head.strength);
    const exists =
      x.proof === "address" ||
      (x.proof === "record"
        ? seen.present.has(x.thing) || publishing.has(x.thing)
        : seen.created.get(i) === true);
    if (!exists) {
      refused.push({ index: i, code: "TARGET_ABSENT", target: x.target });
      continue;
    }
    const freshPair = (seen.statements[i] ?? 0n) === 0n;
    let a: PlannedAction;
    let first = false;
    if (mode === "untag") {
      if (state !== "BOUND" && state !== "MASKED") {
        refused.push({ index: i, code: "NOT_STATED", target: x.target });
        continue;
      }
      a = {
        action: untagAction(placeId, x.thing, head.revision),
        body: "0x",
        bindRow: "releaseTag",
        firstStatement: false,
      };
    } else if ((before !== null && before === n) || (extra.once && state === "BOUND")) {
      refused.push({ index: i, code: "UNCHANGED", target: x.target });
      continue;
    } else if (mode === "tag") {
      first = state === "UNSET";
      a = {
        action: tagAction(placeId, x.thing, head.revision, n as number),
        body: "0x",
        bindRow: first
          ? freshPair
            ? "bindTagFresh"
            : "bindTagSecondAuthor"
          : state === "BOUND"
            ? "bindTagNumberChange"
            : // a yes where you only ever said no (perhaps released): the kernel writes the target fresh
              neverBoundHead(head)
              ? "bindTagAfterNo"
              : "restoreTag",
        firstStatement: first,
        // a first yes files every roll-up: the author's own and the shared one at each ancestor
        ...(first ? levels(true) : {}),
      };
    } else {
      first = state === "UNSET";
      a = {
        action: denyAction(placeId, x.thing, head.revision, n as number),
        body: "0x",
        bindRow: first ? "unbindTagLone" : "unbindTag",
        firstStatement: first,
        // a first "not this" files the author's roll-up, and the shared one only at a fresh pair
        ...(first ? levels(freshPair) : {}),
      };
    }
    // A guarded plan guards the head this statement writes.
    const snap = seen.snapshots[i];
    if (guard.on) {
      if (!snap)
        throw new EfsFault("INVARIANT", "a head this plan writes was not read for its guard");
      a = {
        ...a,
        guard: [guardHead(me, positions[i] as Hex, snap, writtenTerm(a.action.kind, head))],
      };
    }
    const group = groupOf.get(x.thing);
    statements.push(group === undefined ? a : { ...a, group });
    reviews.push({
      target: x.target,
      thing: x.thing,
      position: positions[i] as Hex,
      number: n,
      before,
      first,
    });
  }
  if (refused.length) return { kind: "efs.tagPlan", status: "REFUSED", refused, basis };

  // The walk is shared by all TAGs at this place. Every dependent statement carries
  // the full path: the splitter coalesces identical dependencies only within a part.
  const walk = automaticMarks(guard.on);
  const { writes, reads, afterMarks } = walk.take(path, seen.marks);
  const marks = new Map(
    writes.map(({ statement, effect }) => [
      guard.on ? withGuard(statement, me, seen.markGuards) : statement,
      effect,
    ]),
  );
  if (path.length && guard.on) {
    const markReads = reads.map((pos) => {
      const g = seen.markGuards.get(pos);
      if (!g) throw new EfsFault("INVARIANT", "missing snapshot of a skipped mark");
      return guardHead(me, pos, g, readTerm(g.head));
    });
    const deferred = afterMarks.map(
      (position): GuardHead => ({
        principal: me,
        position,
        expected: ZERO_WORD,
        term: "twoWords",
        afterMark: true,
      }),
    );
    for (const a of statements) {
      if (!a.guard) throw new EfsFault("INVARIANT", "missing guarded TAG bind");
      a.guard = [...a.guard, ...deferred];
      a.markReads = markReads;
    }
  }

  // ---- parts
  const g = await checkedGasSetup(efs, o);
  if (!g.ok) return { kind: "efs.tagPlan", status: "UNKNOWN", reason: g.reason, basis };
  const gas = g.gas;
  // The typed forms, after the statements: each its text record (when new) and its bind, in one publication.
  const kept = typedLabelActions(t, me, typedLabels, seen.typedSeen, {
    firstGroup: (extra.publish?.length ?? 0) + 1,
    published: new Set([...publishing.keys()].filter((id) => !seen.present.has(id))),
    guarded: guard.on,
  });
  const typedSet = new Set(kept.actions);
  const typedByPage = new Map(kept.review.map((r) => [r.page, r]));
  // Each published record sits just before its statement (one unit); the registration runs first, as ever.
  const all = [
    ...registration,
    ...marks.keys(),
    ...statements.flatMap((a) => {
      const p = a.group === undefined ? undefined : published.find((r) => r.group === a.group);
      return p ? [p, a] : [a];
    }),
    ...kept.actions,
  ];
  const split = splitPublications(all, {
    model: gas.model,
    limits: d.limits,
    txGasCap: gas.txGasCap,
    headroom: gas.headroom,
    ...(gas.blockGasLimit !== undefined ? { blockGasLimit: gas.blockGasLimit } : {}),
    typeNames: gas.typeNames,
    firstWrite: true,
  });
  if (!split.ok) return { kind: "efs.tagPlan", status: "TOO_LARGE", reason: split.reason };
  const tags = new Set(statements);
  if (
    !guard.on &&
    marks.size &&
    !split.parts.some(
      (part) =>
        part.actions.filter((a) => marks.has(a) || tags.has(a)).length === marks.size + tags.size,
    )
  )
    return {
      kind: "efs.tagPlan",
      status: "TOO_LARGE",
      reason: reason(
        "LIMIT_EXCEEDED",
        "after-replan",
        "mark the folder first or enable read guards before splitting this tag save",
      ),
    };
  const maxParts = o.maxParts ?? 64;
  if (split.parts.length > maxParts)
    return {
      kind: "efs.tagPlan",
      status: "TOO_LARGE",
      reason: {
        ...reason(
          "LIMIT_EXCEEDED",
          "never",
          `${split.parts.length} publications; the limit is ${maxParts}`,
        ),
        parts: { maxParts, partsNeeded: split.parts.length },
      },
    };
  const regSet = new Set(registration);
  const code = mode === "tag" ? "tags.tag" : mode === "deny" ? "tags.deny" : "tags.untag";
  const total = split.parts.length;
  const parts = split.parts.map((part, k): SequencePartInput => {
    const stmts = part.actions.filter((a) => tags.has(a));
    const markEffects = part.actions.flatMap((a) => {
      const effect = marks.get(a);
      return effect ? [effect(k + 1, total)] : [];
    });
    const typedUnits = typedPartUnits(part.actions, typedSet, typedByPage, k + 1, total);
    const stmtEffects: EffectView[] = stmts.map((a) => ({
      code,
      args: {
        topic: placeId,
        thing: a.action.role,
        ...(n !== null ? { number: String(n) } : {}),
        part: String(k + 1),
        parts: String(total),
        stage: "finish",
      },
      text: `${mode === "untag" ? "Untag" : mode === "deny" ? "Not this" : "Tag"} in ${place.kind === "topic" ? `/${words.join("/")}` : place.address}`,
    }));
    const effects: EffectView[] =
      markEffects.length || stmtEffects.length || typedUnits.effects.length
        ? [...markEffects, ...stmtEffects, ...typedUnits.effects]
        : [
            {
              code: "tags.register",
              args: {
                topic: placeId,
                part: String(k + 1),
                parts: String(total),
                stage: "register",
              },
              text: `Register /${words.join("/")}`,
            },
          ];
    // Units: the registration this part carries is one run, and each statement is one. A re-split never cuts a
    // statement from the registration before it, and keeps the order.
    const units: PartUnit[] = [];
    const regCount = part.actions.filter((a) => regSet.has(a)).length;
    if (regCount)
      units.push({
        actions: regCount,
        effect: {
          code: "tags.register",
          args: { topic: placeId, part: String(k + 1), parts: String(total), stage: "register" },
          text: `Register /${words.join("/")}`,
        },
      });
    for (const effect of markEffects) units.push({ actions: 1, effect });
    // A record published here rides in its statement's unit (the record, then the statement).
    for (let j = 0; j < stmts.length; j++)
      units.push({
        actions: stmts[j]?.group !== undefined ? 2 : 1,
        effect: stmtEffects[j] as EffectView,
      });
    units.push(...typedUnits.units);
    const heads = partGuardOf(part.actions);
    return {
      actions: part.actions.map((a) => a.action),
      bodies: part.actions.map((a) => a.body),
      effects,
      ...(o.deadlineSeconds !== undefined ? { deadlineSeconds: o.deadlineSeconds } : {}),
      ...(heads.length ? { guard: heads } : {}),
      // The planner's own pricing (rows and per-level terms) is what an atomic batch is packed by.
      ...batchGasOf(part),
      // A journal cut must not orphan a TAG from its producer or a shared read.
      ...(stmts.length && (marks.size || reads.length) ? {} : { units }),
    };
  });
  const review: TagReview = {
    kind: "efs.tagReview",
    author: me,
    place,
    newTopics,
    // Every record the save publishes: the registration, and the typed forms' new text records.
    records: registration.length + kept.records,
    ...walk.review,
    statements: reviews,
    typedLabels: kept.review,
    parts: total,
    prompts: { sequential: total, atomicBatch: atomicApprovals(d, parts, gas) },
    gas: { perPart: split.parts.map((p) => p.gas), schedule: gas.model.schedule },
  };
  return {
    kind: "efs.tagPlan",
    status: "PLANNED",
    parts,
    review,
    basis,
    advisory: await writer.discardAdvisory(),
  };
}
