// SPDX-License-Identifier: MIT
// The walk on save (contracts docs/design/folder-marks.md §7.1, §7.2, §7.7; cb35766): when a publication puts the
// author's data at a shared path P (a named entry in P, or a tag at P), each level of P's chain, from the root's
// (ROOT, the top-level place) down to (parent(P), P), must be shown for the author by their own folder mark. One helper
// for every planner that places data (planCreateFile and the other entry writers, planTag), planNewFolder's levels
// above the folder, and the repair (§7.2, "the walk also repairs").
//
//   1. Read the author's own head at every level, raw: LedgerViews.heads(ledger, keys) with key = Keys.binding(author,
//      position), batched by the deployment's limits.maxReadIds (never through a Lens reader: it gives no revision for
//      a released head, and a BIND from it fails E_CAS). A state above 3 stops the plan (UNKNOWN), writing nothing.
//   2. Never set or released: a BIND of strength 0 expecting the head's revision.
//   3. A yes for the child (target kind record, target the child): nothing, whatever its number. A yes for anything
//      else is no mark of the child: re-bound with strength 0 at its own revision.
//   4. The author's own "not this": nothing, reported in `hiddenAbove`. Only the person may unhide.
//   5. Every level the plan relied on without writing (a yes, a "not this") is guarded as a decision head (read term),
//      as files/edit.ts guards the heads it decided from; unguarded, the review lists those levels (`unguarded`).
// The marks go after the path's registration (§7.7). When the marks and the save do not fit one publication, the
// marks go first in their own parts, top level down, and the data last (§7.2 step 6): splitWalkFirst.
//
// The walk is TypeScript only: nothing on chain judges a mark or requires one (folder-marks.md §5). An on-chain twin
// is a library that, given (author, path ids), reads the same heads with LedgerViews.heads and returns the same marks.

import { decodeFunctionResult, encodeFunctionData } from "viem";
import type { GuardHead } from "../actions/guard.js";
import type { PlaceLink } from "../actions/prior.js";
import { mergeReads } from "../actions/reads.js";
import {
  type PlannedAction,
  reservePriorHeads,
  type SplitOptions,
  type SplitPart,
  splitPublications,
} from "../actions/split.js";
import { ACTION, type EffectView } from "../actions/types.js";
import { type CallRequest, callsAt } from "../chain/basis.js";
import type { Basis, Session, Step } from "../chain/pool.js";
import type { Efs } from "../client.js";
import { EfsFault, type Reason, reason } from "../core/errors.js";
import { type Hex, lower, type PrincipalId } from "../core/hex.js";
import {
  consistentSnapshot,
  decodeHeadSnapshots,
  type GuardedHeadOf,
  guardHead,
  headSnapshotsCall,
  readTerm,
  snapshotChunk,
  writtenTerm,
} from "../files/guardheads.js";
import { ledgerViewsAbi } from "../generated/abis.js";
import { GAS_PLANNING } from "../generated/gas.js";
import { bindingKey, positionKey } from "../protocol/keys.js";
import { headConsistent, headState } from "../protocol/status.js";
import { isMarkOf } from "./markOf.js";
import { type FolderMarkReview, markAction, markRow } from "./marks.js";
import { ROOT_PLACE, SUBFOLDER } from "./subfolders.js";
import { pathIds, type TopicId, type TopicTypes } from "./topics.js";

/** One level of a path's chain: the folder `child` (the first `words.length` words) shown in `parent`. */
export interface WalkLevel {
  /** The parent place: ROOT_PLACE for a top-level place, else the path one word shorter. */
  parent: Hex;
  child: TopicId;
  /** The child's words, root first (one word: a top-level place). */
  words: readonly string[];
  /** The mark's position: Keys.position(mark purpose, parent, child). */
  position: Hex;
}

/** The author's own raw head at a level (LedgerViews.heads). */
export interface FolderMarkHead {
  state: number;
  revision: bigint;
  admission: bigint;
  strength: number;
  target: Hex;
  targetKind: number;
}

/** A level the walk names to the caller: the child's words and id. */
export interface WalkLevelRef {
  words: readonly string[];
  id: TopicId;
}

/** What the walk does at one level (pure: walkVerdict). */
export type WalkVerdict =
  /** Never set, released, or a yes for something other than the child: a mark of strength 0 is added. */
  | "MARK"
  /** A yes for the child: nothing to write (relied on: a decision head). */
  | "YES"
  /** The author's own "not this": nothing written, reported (relied on: a decision head). */
  | "HIDDEN";

/** The walk planned for one or more paths (walkAt, or planWalk from heads already read). */
export interface Walk {
  /** Every level of every path's chain, the root's included, each once, top level down. */
  levels: readonly WalkLevel[];
  /** The author's own head at each level, as read. */
  heads: readonly FolderMarkHead[];
  verdicts: readonly WalkVerdict[];
  /**
   * The marks to add, top level down: BIND strength 0 expecting each head's revision, priced by markRow (the same rows
   * planNewFolder prices with), each carrying the guard of the head it writes when the plan is guarded.
   */
  actions: readonly PlannedAction[];
  /** The review rows of `actions`, in the same order. */
  marks: readonly FolderMarkReview[];
  /** Levels left alone because the author says "not this" there: only they may unhide. */
  hiddenAbove: readonly WalkLevelRef[];
  /**
   * Guarded: the decision heads, one per level relied on without a statement (a yes, a "not this"), with the read term.
   * A planner puts them on the action that places the data (carryDecisions). Empty when unguarded.
   */
  decisions: readonly GuardHead[];
  /** Unguarded: the levels relied on without a statement, which nothing on chain checks. Empty when guarded. */
  unguarded: readonly WalkLevelRef[];
  /** Guarded: each level's head with its expected snapshot, by position (for planners that guard by position). */
  guarded: ReadonlyMap<Hex, GuardedHeadOf<FolderMarkHead>>;
}

/**
 * What a write planner's walk did, in its review. WALKED: the walk ran (its marks may be none: every level already
 * shown). OFF: the caller opted out (`walk: false`), so no level was read or marked. NONE: the save puts no data at a
 * shared path (a folder or home parent, a home tag, a "not this" or a release), so there is nothing to walk.
 */
export type WalkState = "WALKED" | "OFF" | "NONE";

/** The walk's part of a write planner's review (the same shape as planNewFolder's `marks` and `hiddenAbove`). */
export interface WalkReview {
  walk: WalkState;
  /** Every mark the save adds, in publication order (top level down). */
  marks: readonly FolderMarkReview[];
  /** Levels the walk left alone because the author says "not this" there. */
  hiddenAbove: readonly WalkLevelRef[];
  /** Levels relied on without a statement that no guard checks (an unguarded plan); empty when guarded. */
  unguarded: readonly WalkLevelRef[];
}

const refOf = (l: WalkLevel): WalkLevelRef => ({ words: l.words, id: l.child });

/**
 * Every level of each path's chain (§7.1), the root's included, each position once, ordered top level down (by depth,
 * then by first appearance). Words must already be folded and checked (planners check them before any read).
 */
export function walkLevels(t: TopicTypes, paths: readonly (readonly string[])[]): WalkLevel[] {
  const seen = new Map<Hex, WalkLevel>();
  for (const words of paths) {
    if (words.length === 0) continue;
    const ids = pathIds(t, words);
    ids.forEach((id, k) => {
      const parent = k === 0 ? lower(ROOT_PLACE) : (lower(ids[k - 1] as Hex) as Hex);
      const child = lower(id) as TopicId;
      const position = lower(positionKey(SUBFOLDER, parent, child));
      if (!seen.has(position))
        seen.set(position, { parent, child, words: words.slice(0, k + 1), position });
    });
  }
  // A stable sort by depth: the root's level first, each level before any level below it.
  return [...seen.values()]
    .map((l, i) => ({ l, i }))
    .sort((a, b) => a.l.words.length - b.l.words.length || a.i - b.i)
    .map((x) => x.l);
}

/** What the walk does at a level, from the author's own head (§7.2 steps 2–4). INVARIANT on a state above 3. */
export function walkVerdict(level: Pick<WalkLevel, "child">, h: FolderMarkHead): WalkVerdict {
  const st = headState(h.state);
  if (st === "UNRECOGNIZED") throw new EfsFault("INVARIANT", "a walk on a head of unknown state");
  if (st === "MASKED") return "HIDDEN";
  // One rule for a folder mark (markOf.ts): a yes that points at the child's record. Any other yes is re-bound.
  return isMarkOf(h, level.child) ? "YES" : "MARK";
}

const numberOf = (h: FolderMarkHead): number | null => {
  const s = headState(h.state);
  return s === "BOUND" ? h.strength : s === "MASKED" ? -1 - h.strength : null;
};

/**
 * The walk from heads already read (pure). `snapshots` (guarded plans): each level's expected snapshot, by position;
 * null for an unguarded plan.
 */
export function planWalk(
  me: PrincipalId,
  levels: readonly WalkLevel[],
  heads: readonly FolderMarkHead[],
  snapshots: ReadonlyMap<Hex, GuardedHeadOf<FolderMarkHead>> | null,
): Walk {
  if (heads.length !== levels.length)
    throw new EfsFault("INVARIANT", "a walk needs one head per level");
  const verdicts = levels.map((l, i) => walkVerdict(l, heads[i] as FolderMarkHead));
  const actions: PlannedAction[] = [];
  const marks: FolderMarkReview[] = [];
  const hiddenAbove: WalkLevelRef[] = [];
  const decisions: GuardHead[] = [];
  const unguarded: WalkLevelRef[] = [];
  const snap = (l: WalkLevel) => {
    if (!snapshots) return undefined;
    const g = snapshots.get(l.position);
    if (!g) throw new EfsFault("INVARIANT", "a walk level was not read for its guard");
    return g;
  };
  levels.forEach((l, i) => {
    const h = heads[i] as FolderMarkHead;
    const v = verdicts[i] as WalkVerdict;
    const g = snap(l);
    if (v === "MARK") {
      const action = markAction(l.parent, l.child, h.revision, 0);
      const { row, first } = markRow(action.kind, h);
      actions.push({
        action,
        body: "0x",
        bindRow: row,
        firstStatement: first,
        ...(g ? { guard: [guardHead(me, l.position, g, writtenTerm(action.kind, h))] } : {}),
      });
      marks.push({
        parent: { words: l.words.slice(0, -1), id: l.parent },
        child: { words: l.words, id: l.child },
        before: numberOf(h),
        after: 0,
        first,
      });
      return;
    }
    if (v === "HIDDEN") hiddenAbove.push(refOf(l));
    if (g) decisions.push(guardHead(me, l.position, g, readTerm(h)));
    else unguarded.push(refOf(l));
  });
  return {
    levels,
    heads,
    verdicts,
    actions,
    marks,
    hiddenAbove,
    decisions,
    unguarded,
    guarded: snapshots ?? new Map(),
  };
}

/** No walk (an opt-out, or nothing at a shared path). */
export const NO_WALK: Walk = {
  levels: [],
  heads: [],
  verdicts: [],
  actions: [],
  marks: [],
  hiddenAbove: [],
  decisions: [],
  unguarded: [],
  guarded: new Map(),
};

/** The review fields of a walk. */
export const walkReview = (walk: WalkState, w: Walk): WalkReview => ({
  walk,
  marks: w.marks,
  hiddenAbove: w.hiddenAbove,
  unguarded: w.unguarded,
});

const fail = (out: { ok: false; reason: Reason } | undefined, what?: string): Step<never> => ({
  ok: false,
  retryElsewhere: true,
  reason: what
    ? reason("RPC_ERROR", "transient", what)
    : out
      ? out.reason
      : reason("RPC_UNAVAILABLE", "transient"),
});

/**
 * The author's own raw heads at `levels` at the basis (LedgerViews.heads, `limits.maxReadIds` keys a call), and with
 * `guard`, each one's expected snapshot checked against the endpoint's own (LedgerViews.headSnapshots). A state above 3
 * stops the plan: NOT_YET_DECIDABLE, never retried elsewhere (§7.1: write nothing).
 */
export async function readWalk(
  efs: Efs,
  s: Session,
  basis: Basis,
  me: PrincipalId,
  levels: readonly WalkLevel[],
  o: { guard: boolean; ctx?: { requests: number } },
): Promise<
  Step<{ heads: FolderMarkHead[]; snapshots: Map<Hex, GuardedHeadOf<FolderMarkHead>> | null }>
> {
  const d = efs.deployment;
  if (levels.length === 0)
    return { ok: true, value: { heads: [], snapshots: o.guard ? new Map() : null } };
  const per = d.limits.maxReadIds;
  const calls: CallRequest[] = [];
  const keyChunks: WalkLevel[][] = [];
  for (let i = 0; i < levels.length; i += per) keyChunks.push(levels.slice(i, i + per));
  for (const c of keyChunks)
    calls.push({
      to: d.readers.ledgerViews,
      data: encodeFunctionData({
        abi: ledgerViewsAbi,
        functionName: "heads",
        args: [d.ledger, c.map((l) => bindingKey(me, l.position))],
      }),
    });
  const snapChunks: WalkLevel[][] = [];
  if (o.guard)
    for (let i = 0, n = snapshotChunk(d, 1); i < levels.length; i += n)
      snapChunks.push(levels.slice(i, i + n));
  for (const c of snapChunks)
    calls.push(
      headSnapshotsCall(
        d,
        [me],
        c.map((l) => l.position),
      ),
    );
  if (o.ctx) o.ctx.requests += calls.length;
  const outs = await callsAt(s, basis.blockHash, calls);
  let k = 0;
  const heads: FolderMarkHead[] = [];
  for (const c of keyChunks) {
    const out = outs[k++];
    if (!out?.ok) return fail(out);
    let hs: readonly FolderMarkHead[];
    try {
      [hs] = decodeFunctionResult({
        abi: ledgerViewsAbi,
        functionName: "heads",
        data: out.result as Hex,
      }) as unknown as [FolderMarkHead[]];
    } catch {
      return fail(undefined, "heads did not decode");
    }
    if (hs.length !== c.length) return fail(undefined, "heads (one per key)");
    for (const h of hs) {
      if (!headConsistent(h.state, h.revision))
        return fail(undefined, "heads (a state its revision contradicts)");
      // A state above 3 is unknown to the spec (§7.1): write nothing.
      if (headState(Number(h.state)) === "UNRECOGNIZED")
        return {
          ok: false,
          retryElsewhere: false,
          reason: reason(
            "NOT_YET_DECIDABLE",
            "never",
            `a mark head in a state this SDK does not know (${h.state})`,
          ),
        };
      heads.push({
        state: Number(h.state),
        revision: BigInt(h.revision),
        admission: BigInt(h.admission),
        strength: Number(h.strength),
        target: lower(h.target),
        targetKind: Number(h.targetKind),
      });
    }
  }
  if (!o.guard) return { ok: true, value: { heads, snapshots: null } };
  const snapshots = new Map<Hex, GuardedHeadOf<FolderMarkHead>>();
  let at = 0;
  for (const c of snapChunks) {
    const sn = decodeHeadSnapshots(outs[k++], c.length);
    if (!sn.ok) return sn;
    for (const [j, l] of c.entries()) {
      const h = heads[at++] as FolderMarkHead;
      const v = consistentSnapshot(
        h,
        SUBFOLDER,
        l.child,
        sn.value.snapshots[j] as Hex,
        sn.value.targets[j] as Hex,
      );
      if (!v.ok) return v;
      snapshots.set(l.position, { ...v.value, head: h });
    }
  }
  return { ok: true, value: { heads, snapshots } };
}

/** Read and plan the walk for `paths` at the basis: readWalk, then planWalk. */
export async function walkAt(
  efs: Efs,
  s: Session,
  basis: Basis,
  me: PrincipalId,
  t: TopicTypes,
  paths: readonly (readonly string[])[],
  o: { guard: boolean; ctx?: { requests: number } },
): Promise<Step<Walk>> {
  const levels = walkLevels(t, paths);
  const r = await readWalk(efs, s, basis, me, levels, o);
  if (!r.ok) return r;
  return { ok: true, value: planWalk(me, levels, r.value.heads, r.value.snapshots) };
}

/**
 * `actions` with the walk's decision heads added to the guard of the one at `carrier` (the action that places the
 * data), after any guard it already has, and the ones with no room (`reads`: capDecisions' dropped) to the heads it
 * reads at the send (PlannedAction.reads). Each decision head is guarded or read once in a save. Unchanged when there
 * are none.
 */
export function carryDecisions(
  actions: readonly PlannedAction[],
  carrier: number,
  w: Pick<Walk, "decisions"> & { reads?: readonly GuardHead[] },
): PlannedAction[] {
  const reads = w.reads ?? [];
  if (w.decisions.length === 0 && reads.length === 0) return [...actions];
  const a = actions[carrier];
  if (!a) throw new EfsFault("INVARIANT", "the walk's decision heads have no action to ride on");
  const out = [...actions];
  out[carrier] = {
    ...a,
    ...(w.decisions.length ? { guard: [...(a.guard ?? []), ...w.decisions] } : {}),
    ...(reads.length ? { reads: mergeReads(a.reads, reads) } : {}),
  };
  return out;
}

/**
 * How many positions one publication's read set may name for one principal (every walk guard is the author's): the
 * deployment's maxReadSetPositions, and maxReadCount over one principal, else the vendored release's.
 */
export function readSetRoom(l: { maxReadSetPositions?: number; maxReadCount?: number }): number {
  return Math.min(
    l.maxReadSetPositions ?? GAS_PLANNING.limits.maxReadSetPositions,
    l.maxReadCount ?? GAS_PLANNING.limits.maxReadCount,
  );
}

/**
 * The decision heads one publication can carry beside the positions it already guards (`room`): never a refusal for
 * depth (no artificial limits). The levels nearest the data (the deepest) are kept; the rest are dropped, for the
 * review's `unguarded`. Order is kept within each list.
 */
export function capDecisions<T extends { position: Hex }>(
  heads: readonly T[],
  depthOf: (h: T) => number,
  room: number,
): { kept: T[]; dropped: T[] } {
  if (heads.length <= room) return { kept: [...heads], dropped: [] };
  const keep = new Set(
    [...heads].sort((a, b) => depthOf(b) - depthOf(a)).slice(0, Math.max(0, room)),
  );
  return { kept: heads.filter((h) => keep.has(h)), dropped: heads.filter((h) => !keep.has(h)) };
}

/** A walk level by its mark position (a decision head's), for depth and the review. */
export const walkLevelAt = (w: Pick<Walk, "levels">, position: Hex): WalkLevel | undefined =>
  w.levels.find((l) => lower(l.position) === lower(position));

/** The walk's levels whose decision heads at `positions` went unguarded, top level down, each once. */
export const unguardedAt = (
  w: Pick<Walk, "levels">,
  positions: ReadonlySet<string>,
): WalkLevelRef[] => w.levels.filter((l) => positions.has(lower(l.position))).map(refOf);

/**
 * §7.2 step 6: the walk's actions (the path's registration, then the marks) and the data's, in publications. All in
 * one when they fit one; else the walk alone in its own parts first, then the data's. `walkParts` counts the parts
 * that hold the walk only (0 when everything fits one publication, or when there is no walk).
 */
export function splitWalkFirst(
  walkActions: readonly PlannedAction[],
  dataActions: readonly PlannedAction[],
  o: SplitOptions,
  levels: readonly PlaceLink[] = [],
): { ok: true; parts: SplitPart[]; walkParts: number } | { ok: false; reason: Reason } {
  const all = splitPublications([...walkActions, ...dataActions], o);
  if (!all.ok) return { ok: false, reason: all.reason };
  if (walkActions.length === 0 || dataActions.length === 0 || all.parts.length <= 1)
    return { ok: true, parts: all.parts, walkParts: 0 };
  const w = splitPublications(walkActions, o);
  if (!w.ok) return { ok: false, reason: w.reason };
  // the data's parts are later publications: the first-write surcharge is the walk's
  const rest = splitPublications(dataActions, { ...o, firstWrite: false });
  if (!rest.ok) return { ok: false, reason: rest.reason };
  // the data's parts rely on the walk's marks: price the heads they add at their send over the whole save
  return {
    ok: true,
    parts: reservePriorHeads([...w.parts, ...rest.parts], o, levels),
    walkParts: w.parts.length,
  };
}

/**
 * The links of a walk's levels (a place and the place above it): carried on a save's first part (SequencePart.levels),
 * so a part's send climbs past a level that stood before the save to the marks earlier parts wrote above it.
 */
export const walkLinks = (w: { levels: readonly { parent: Hex; child: Hex }[] }): PlaceLink[] =>
  w.levels.map((l) => ({ parent: lower(l.parent) as Hex, child: lower(l.child) as Hex }));

/** A walk mark's effect: the folder shown, for the part that carries it (stage "folders"). */
export const walkMarkEffect = (
  a: PlannedAction,
  words: ReadonlyMap<Hex, readonly string[]>,
  part: number,
  parts: number,
): EffectView => ({
  code: "folders.mark",
  args: {
    parent: a.action.subject,
    child: a.action.role,
    kind: String(a.action.kind),
    part: String(part),
    parts: String(parts),
    stage: "folders",
  },
  text: `Show /${(words.get(lower(a.action.role)) ?? []).join("/")}`,
});

/** A part of the walk that carries only the path's registration (stage "folders"). */
export const walkRegisterEffect = (
  folder: Hex,
  words: readonly string[],
  part: number,
  parts: number,
): EffectView => ({
  code: "folders.register",
  // stage "register": a re-split drops it from a piece that says more (sequence.ts resplit); partStage still reads a
  // part of folders.* effects alone as "folders".
  args: { folder: lower(folder), part: String(part), parts: String(parts), stage: "register" },
  text: `Register /${words.join("/")}`,
});

/** Whether an action is one of the walk's marks (a BIND at the mark purpose). */
export const isWalkMark = (a: PlannedAction): boolean =>
  a.action.kind === ACTION.BIND && lower(a.action.purpose) === lower(SUBFOLDER);

/** The words of each level's child, by child id (for effect text). */
export const wordsByChild = (w: Pick<Walk, "levels">): Map<Hex, readonly string[]> =>
  new Map(w.levels.map((l) => [lower(l.child) as Hex, l.words]));
