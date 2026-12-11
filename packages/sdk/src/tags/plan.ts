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
import type { GuardMode } from "../actions/guard.js";
import type { PartUnit } from "../actions/journal.js";
import type { SequencePartInput } from "../actions/sequence.js";
import {
  atomicApprovals,
  batchGasOf,
  type PlannedAction,
  priceAsNew,
  type SplitOptions,
} from "../actions/split.js";
import { type PartStage, partStage } from "../actions/stage.js";
import type { ActionData, EffectView } from "../actions/types.js";
import { type CallRequest, callsAt } from "../chain/basis.js";
import { type Basis, onEndpoint, type Session, type Step } from "../chain/pool.js";
import type { Efs } from "../client.js";
import { type CallOpts, EfsFault, misuse, type Reason, reason } from "../core/errors.js";
import { type Address, type Hex, lower, type PrincipalId } from "../core/hex.js";
import { type Ctx, EMPTY_BASIS, type FileRef, type RevisionRef } from "../files/bytes.js";
import { decodeCreator, type FolderRef, subjectInfoCall } from "../files/folders.js";
import {
  consistentSnapshot,
  decodeHeadSnapshots,
  guardHead,
  guardingOf,
  headSnapshotsCall,
  partGuardOf,
  partReadsOf,
  type Snapshot,
  snapshotChunk,
  writtenTerm,
} from "../files/guardheads.js";
import { checkedGasSetup, type GasOpts } from "../files/plan.js";
import { ledgerViewsAbi, topicLookupReaderAbi } from "../generated/abis.js";
import { PURPOSES } from "../generated/constants.js";
import { checkStableWord, foldWord } from "../names/fold.js";
import type { FoldStep } from "../names/links.js";
import { positionKey } from "../protocol/keys.js";
import {
  chainStatus,
  headConsistent,
  headState,
  headsAtServed,
  neverBoundHead,
} from "../protocol/status.js";
import {
  type CascadePlan,
  type CascadeRead,
  type CascadeReview,
  cascadePlan,
  cascadeRoom,
  publicationOwn,
  readCascade,
  withCascade,
  yesFrom,
} from "./cascade.js";
import { SUBFOLDER, TAGS_ARE_DATA_INSIDE } from "./subfolders.js";
import {
  checkWord,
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
import {
  capDecisions,
  carryDecisions,
  isWalkMark,
  NO_WALK,
  readSetRoom,
  splitWalkFirst,
  unguardedAt,
  type Walk,
  type WalkLevelRef,
  type WalkReview,
  type WalkState,
  walkAt,
  walkLevelAt,
  walkLinks,
  walkMarkEffect,
  walkRegisterEffect,
  walkReview,
  wordsByChild,
} from "./walk.js";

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
  /** Folds each typed word before the chain's grammar checks it. Default: foldWord (interim until the rule is ruled). */
  fold?: FoldStep;
  /** Refuse (TOO_LARGE) rather than plan more parts than this. Default 64. */
  maxParts?: number;
  /** Each part's deadline, in seconds from the block it is planned at (default 15 minutes). */
  deadlineSeconds?: number;
  /**
   * The walk on save (folder-marks.md §7.2; default true): a yes at a shared path also marks every level of the
   * path's chain the author does not show yet, in the same save. false: no level is read or marked (a bulk seeder
   * that marks its folders itself); the review says `walk: "OFF"`. planNewFolder walks the levels above the folder.
   */
  walk?: boolean;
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

export interface TagReview extends WalkReview {
  kind: "efs.tagReview";
  /**
   * planUntag and planDeny at a topic, when a yes of yours stops standing (a tag is data inside: TAGS_ARE_DATA_INSIDE):
   * the cascade this publication carries (folder-marks.md §7.5), your walk marks of folders it leaves empty.
   */
  cascade?: CascadeReview;
  author: PrincipalId;
  /** The place: a topic (its words and id) or a home (its address and id). */
  place:
    | { kind: "topic"; words: readonly string[]; id: TopicId }
    | { kind: "home"; address: Address; id: Hex };
  /** The topics this save registers (each missing prefix, root first), with their ids. */
  newTopics: readonly { words: readonly string[]; id: TopicId }[];
  /** Records the save publishes (word pages and path records). */
  records: number;
  statements: readonly TagStatementReview[];
  parts: number;
  /** What each part does, for its progress line (partStage): the walk's own parts first ("folders"). */
  stages: readonly (PartStage | null)[];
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
    }
  | {
      kind: "efs.tagPlan";
      status: "REFUSED";
      refused: readonly TagRefusal[];
      /**
       * A tag that walks (tags-0.1 §5.10): the levels above the topic the author hides ("not this"), so the caller can
       * say why the topic doesn't show for them. Absent when the save does not walk.
       */
      hiddenAbove?: readonly WalkLevelRef[];
      basis: Basis;
    }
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
  publish?: readonly { id: Hex; action: ActionData; body: Hex; shape: string }[];
  once?: boolean;
}

/** Plan "each target is in this topic (or home), with number n ≥ 0" (default 0). */
export const planTag = (
  efs: Efs,
  writer: { readonly principal: PrincipalId; readonly guard?: GuardMode },
  input: TagInput,
  o: TagPlanOpts = {},
): Promise<TagPlanResult> => plan(efs, writer, input, "tag", o);
/** Plan "not this" for each target at this topic (or home), with number n < 0 (default −1). */
export const planDeny = (
  efs: Efs,
  writer: { readonly principal: PrincipalId; readonly guard?: GuardMode },
  input: TagInput,
  o: TagPlanOpts = {},
): Promise<TagPlanResult> => plan(efs, writer, input, "deny", o);
/** Plan taking your statements back (RELEASE): you say nothing about these targets there any more. */
export const planUntag = (
  efs: Efs,
  writer: { readonly principal: PrincipalId; readonly guard?: GuardMode },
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

/** The place's id, its words (topics), every prefix's id root first, and the proper ancestors. */
/** @internal A place from words (checked after the fold, with every prefix's id) or a home. */
export function placeOf(
  t: TopicTypes,
  p: TagPlace,
  fold: FoldStep | undefined,
  /** A write that adds a statement: refuse a word that isn't stable until the fold rule is ruled (checkStableWord). */
  adds = false,
): { place: TagReview["place"]; words: string[]; ids: TopicId[] } {
  if (!Array.isArray(p)) {
    const home = p as { kind: "home"; address: Address };
    if (home?.kind !== "home")
      throw misuse("a place is a list of words or { kind: 'home', address }");
    return {
      place: { kind: "home", address: home.address, id: homeId(home.address) },
      words: [],
      ids: [],
    };
  }
  if (p.length === 0) throw misuse("a topic is at least one word");
  const step = fold ?? foldWord;
  const words = (p as readonly string[]).map((typed, i) => {
    const f = step(typed);
    if (!f.ok) throw misuse(`word ${i} does not fold (${f.rule})`, { index: i, rule: f.rule });
    const w = f.word;
    const c = checkWord(w);
    if (!c.ok)
      throw misuse(`word ${i} is not a word the chain admits (code ${c.code}: ${c.rule})`, {
        index: i,
        code: c.code,
        rule: c.rule,
      });
    if (adds) {
      const st = checkStableWord(w);
      if (!st.ok)
        throw misuse(
          `word ${i} can't be used until the tag text rule is chosen (${st.check}): "${w}"`,
          { index: i, code: "UNSTABLE", rule: "unstable-until-ruled", check: st.check },
        );
    }
    return w;
  });
  const ids = pathIds(t, words);
  return { place: { kind: "topic", words, id: ids[ids.length - 1] as TopicId }, words, ids };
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
  writer: { readonly principal: PrincipalId; readonly guard?: GuardMode },
  input: TagInput,
  extra: TagExtra,
  o: TagPlanOpts = {},
): Promise<TagPlanResult> => plan(efs, writer, input, "tag", o, extra);

async function plan(
  efs: Efs,
  writer: { readonly principal: PrincipalId; readonly guard?: GuardMode },
  input: TagInput,
  mode: Mode,
  o: TagPlanOpts,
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
  const { place, words, ids } = placeOf(t, input.topic, o.fold, mode !== "untag");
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
  // A yes at a shared path is data in it (a tag counts: TAGS_ARE_DATA_INSIDE), so the save walks the path's chain.
  const walkState: WalkState =
    mode !== "tag" || place.kind !== "topic" || !TAGS_ARE_DATA_INSIDE
      ? "NONE"
      : o.walk === false
        ? "OFF"
        : "WALKED";

  const guard = guardingOf(efs, writer);
  if (!guard.ok) return { kind: "efs.tagPlan", status: "UNKNOWN", reason: guard.reason };
  const pin = await efs.at("latest", o);
  if (pin.status !== "VERIFIED")
    return {
      kind: "efs.tagPlan",
      status: "UNKNOWN",
      reason: pin.status === "UNKNOWN" ? pin.reason : reason("NOT_VERIFIED_DEPLOYMENT", "never"),
    };
  const basis = pin.basis;
  const ctx: Ctx = { efs, requests: 0 };
  type Seen = {
    present: Set<string>;
    created: Map<number, boolean>;
    heads: RawHead[];
    /** With a guard: each statement's expected snapshot of your head (guardheads.ts), by statement. */
    snapshots: Snapshot[];
    /** untag and deny at a topic: the cascade's reads at the same basis (folder-marks.md §7.5). */
    cascade: CascadeRead | null;
    statements: bigint[];
    mineBelow: bigint[];
    sharedBelow: bigint[];
    walk: Walk;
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
      if (guard.on)
        for (let k = 0, n = snapshotChunk(d, 1); k < positions.length; k += n) {
          const chunk = positions.slice(k, k + n);
          snapIdx.push({
            at: calls.push(headSnapshotsCall(d, [me], chunk)) - 1,
            from: k,
            count: chunk.length,
          });
        }
      ctx.requests += calls.length;
      const outs = await callsAt(s, basis.blockHash, calls);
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
      // Each expected snapshot computed from the head just read (a removed TAG head stores its role, the thing), and
      // checked against the endpoint's own: never taken from it.
      const snapshots: Snapshot[] = [];
      for (const c of snapIdx) {
        const sn = decodeHeadSnapshots(outs[c.at], c.count);
        if (!sn.ok) return sn;
        for (let j = 0; j < c.count; j++) {
          const i = c.from + j;
          const v = consistentSnapshot(
            heads[i] as RawHead,
            PURPOSES.tag,
            things[i]?.thing as Hex,
            sn.value.snapshots[j] as Hex,
            sn.value.targets[j] as Hex,
          );
          if (!v.ok) return v;
          snapshots.push(v.value);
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
      // The walk (§7.2): the author's raw heads at every level of the place's chain, the root's included.
      let walk = NO_WALK;
      if (walkState === "WALKED") {
        const w = await walkAt(efs, s, basis, me, t, [words], { guard: guard.on, ctx });
        if (!w.ok) return w;
        walk = w.value;
      }
      // untag and deny take a yes back: the cascade's heads and counts, on this endpoint at this basis.
      let cascade: CascadeRead | null = null;
      if (mode !== "tag" && place.kind === "topic" && TAGS_ARE_DATA_INSIDE) {
        const c = await readCascade(ctx, s, basis, me, guard.on, [words]);
        if (!c.ok) return c;
        cascade = c.value;
      }
      return {
        ok: true,
        value: {
          walk,
          present,
          created,
          heads,
          snapshots,
          cascade,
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
  const levels = (
    shared: boolean,
  ): Partial<Record<"mineNew" | "mineExisting" | "sharedNew" | "sharedExisting", number>> => {
    const out: Record<string, number> = {};
    ancestors.forEach((_, a) => {
      const m = priceAsNew(mineFiled[a] ?? 0) ? "mineNew" : "mineExisting";
      out[m] = (out[m] ?? 0) + 1;
      mineFiled[a] = (mineFiled[a] ?? 0) + 1;
      if (shared) {
        const sh = priceAsNew(sharedFiled[a] ?? 0) ? "sharedNew" : "sharedExisting";
        out[sh] = (out[sh] ?? 0) + 1;
        sharedFiled[a] = (sharedFiled[a] ?? 0) + 1;
      }
    });
    return out;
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
        ...(first && ancestors.length ? { levels: levels(true) } : {}),
      };
    } else {
      first = state === "UNSET";
      a = {
        action: denyAction(placeId, x.thing, head.revision, n as number),
        body: "0x",
        bindRow: first ? "unbindTagLone" : "unbindTag",
        firstStatement: first,
        // a first "not this" files the author's roll-up, and the shared one only at a fresh pair
        ...(first && ancestors.length ? { levels: levels(freshPair) } : {}),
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
  // The walk was read before any refusal: a refused tag still says which levels above the author hides.
  if (refused.length)
    return {
      kind: "efs.tagPlan",
      status: "REFUSED",
      refused,
      ...(walkState === "WALKED" ? { hiddenAbove: seen.walk.hiddenAbove } : {}),
      basis,
    };

  // ---- the cascade (§7.5): each yes of yours this plan takes back is one fewer live tag at the topic. It rides in the
  // same group as the last statement, so a split never sends it apart from it.
  const yesTaken = things.filter(
    (_, i) => headState((seen.heads[i] as RawHead).state) === "BOUND",
  ).length;
  const g = await checkedGasSetup(efs, o);
  if (!g.ok) return { kind: "efs.tagPlan", status: "UNKNOWN", reason: g.reason, basis };
  const gas = g.gas;
  // Each published record (TagExtra) sits just before its statement, in the statement's group (one unit); the
  // registration runs first, as ever. A group the cascade joins keeps the record first.
  const withRecords = (list: readonly PlannedAction[]): PlannedAction[] => {
    const placed = new Set<number>();
    return list.flatMap((a) => {
      if (a.group === undefined || placed.has(a.group)) return [a];
      placed.add(a.group);
      const p = published.find((r) => r.group === a.group);
      return p ? [p, a] : [a];
    });
  };
  const splitOpts: SplitOptions = {
    model: gas.model,
    limits: d.limits,
    txGasCap: gas.txGasCap,
    headroom: gas.headroom,
    ...(gas.blockGasLimit !== undefined ? { blockGasLimit: gas.blockGasLimit } : {}),
    typeNames: gas.typeNames,
    firstWrite: true,
  };
  // ---- parts: registration, then the walk's marks top down, then the statements (§7.7); the marks first in their own
  // parts when the save does not fit one publication (§7.2 step 6). The levels the walk relied on ride on the first
  // statement.
  const walk = seen.walk;
  // The levels relied on ride on the first statement, as many as its read set has room for beside the statement's own
  // head (never a refusal for depth): the nearest the topic first; the rest are named unguarded.
  const capped = capDecisions(
    walk.decisions,
    (g) => walkLevelAt(walk, g.position)?.words.length ?? 0,
    readSetRoom(d.limits) -
      new Set((statements[0]?.guard ?? []).map((g) => lower(g.position))).size,
  );
  const data = carryDecisions(statements, 0, { decisions: capped.kept, reads: capped.dropped });
  // The cascade comes after the walk's decision heads join the statements, so the room it measures is the room left
  // beside what the group will really carry (its written heads' guards are already on).
  let cascade: CascadePlan | null = null;
  // The statements without the cascade, and its review with every release left to continue: a plan that needs more
  // than one publication carries no release (planRepair takes them from a fresh read once it lands).
  const plain = [...data];
  let bare: CascadeReview | null = null;
  if (seen.cascade && yesTaken > 0) {
    cascade = cascadePlan(
      seen.cascade,
      {
        starts: [placeId],
        // What this publication adds and takes away (the contracts' count): its statements and the walk's marks.
        ...publicationOwn(
          [...walk.actions, ...withRecords(data)].map((a) => a.action),
          yesFrom([
            ...things.map(
              (_, i) => [positions[i] as Hex, (seen.heads[i] as RawHead).state] as const,
            ),
            ...walk.levels.map((l, i) => [l.position, walk.heads[i]?.state ?? 0] as const),
          ]),
        ),
      },
      me,
    );
    if (cascade.actions.length) bare = cascade.fewer?.(0).review ?? null;
    if (cascade.actions.length || cascade.decisions.length) {
      const last = data.pop() as PlannedAction;
      // What has no room is the review's `continues` (planRepair finishes it from a fresh read).
      // The group is the last statement's own (its published record's) when it has one, else one no record uses.
      const c = withCascade(
        [last],
        cascade,
        last.group ?? publishing.size + 1,
        cascadeRoom(splitOpts),
      );
      data.push(...c.actions);
      cascade = c.plan;
    }
  }
  const walking = walk.actions.length > 0;
  const links = walkLinks(walk);
  const splitOf = (list: readonly PlannedAction[]) =>
    splitWalkFirst(
      walking ? [...registration, ...walk.actions] : [],
      walking ? withRecords(list) : [...registration, ...withRecords(list)],
      splitOpts,
      links,
    );
  let split = splitOf(data);
  if (bare && split.ok && split.parts.length > 1) {
    // A release only from the read it was planned from, beside the statement it counts, in one publication.
    data.splice(0, data.length, ...plain);
    cascade = { ...(cascade as CascadePlan), actions: [], decisions: [], review: bare };
    split = splitOf(data);
  }
  const fromCascade = new Set(data.filter((a) => a.action.purpose === SUBFOLDER));
  if (!split.ok) return { kind: "efs.tagPlan", status: "TOO_LARGE", reason: split.reason };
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
  const childWords = wordsByChild(walk);
  const parts = split.parts.map((part, k): SequencePartInput => {
    const marks = part.actions.filter(isWalkMark);
    const released = part.actions.filter((a) => fromCascade.has(a));
    const pubSet = new Set(published);
    const pubGroups = new Set(part.actions.filter((a) => pubSet.has(a)).map((a) => a.group));
    const stmts = part.actions.filter(
      (a) => !regSet.has(a) && !pubSet.has(a) && !isWalkMark(a) && !fromCascade.has(a),
    );
    const markEffects = marks.map((a) => walkMarkEffect(a, childWords, k + 1, total));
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
    // The cascade's releases (untag, deny): each named, so the save's effect lists the marks it releases.
    const releasedEffects: EffectView[] = released.map((a) => ({
      code: "folders.mark",
      args: {
        parent: a.action.subject,
        child: a.action.role,
        kind: String(a.action.kind),
        part: String(k + 1),
        parts: String(total),
      },
      text: `Stop showing an empty folder above /${words.join("/")}`,
    }));
    // A registration-only part: the walk's own (stage "folders") when the save walks, else the tag's.
    const regEffect: EffectView = walking
      ? walkRegisterEffect(placeId, words, k + 1, total)
      : {
          code: "tags.register",
          args: { topic: placeId, part: String(k + 1), parts: String(total), stage: "register" },
          text: `Register /${words.join("/")}`,
        };
    const effects: EffectView[] =
      markEffects.length + stmtEffects.length + releasedEffects.length
        ? [...markEffects, ...stmtEffects, ...releasedEffects]
        : [regEffect];
    // Units: the registration this part carries is one run, and each mark and each statement is one; the cascade's
    // releases in the last statement's group join its unit. A re-split never
    // cuts a statement from the registration before it, and keeps the order.
    const units: PartUnit[] = [];
    const regCount = part.actions.filter((a) => regSet.has(a)).length;
    if (regCount) units.push({ actions: regCount, effect: regEffect });
    for (const e of markEffects) units.push({ actions: 1, effect: e });
    // A record published here rides in its statement's unit (the record, then the statement).
    for (const [j, e] of stmtEffects.entries())
      units.push({
        actions: stmts[j]?.group !== undefined && pubGroups.has(stmts[j]?.group) ? 2 : 1,
        effect: e,
      });
    const lastUnit = units[units.length - 1];
    if (released.length && lastUnit) lastUnit.actions += released.length;
    const heads = partGuardOf(part.actions);
    const reads = partReadsOf(part.actions);
    return {
      actions: part.actions.map((a) => a.action),
      bodies: part.actions.map((a) => a.body),
      effects,
      ...(o.deadlineSeconds !== undefined ? { deadlineSeconds: o.deadlineSeconds } : {}),
      ...(heads.length ? { guard: heads } : {}),
      ...(reads.length ? { reads } : {}),
      // The planner's own pricing (rows and per-level terms) is what an atomic batch is packed by.
      ...batchGasOf(part),
      ...(k === 0 && links.length ? { levels: links } : {}),
      // Registration first, then the statements: the order the actions already have.
      ...(regCount === 0 || part.actions.slice(0, regCount).every((a) => regSet.has(a))
        ? { units }
        : {}),
    };
  });
  const review: TagReview = {
    kind: "efs.tagReview",
    author: me,
    place,
    newTopics,
    records: registration.length,
    statements: reviews,
    ...walkReview(walkState, {
      ...walk,
      unguarded: [
        ...walk.unguarded,
        ...unguardedAt(walk, new Set(capped.dropped.map((g) => lower(g.position)))),
      ],
    }),
    ...(cascade ? { cascade: cascade.review } : {}),
    parts: total,
    stages: parts.map(partStage),
    prompts: { sequential: total, atomicBatch: atomicApprovals(d, parts, gas) },
    gas: { perPart: split.parts.map((p) => p.gas), schedule: gas.model.schedule },
  };
  return { kind: "efs.tagPlan", status: "PLANNED", parts, review, basis };
}
