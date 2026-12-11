// SPDX-License-Identifier: MIT
// The cascade (contracts docs/design/folder-marks.md §7.5, cb35766): when a publication makes one of the author's
// statements at a place stop standing (a named entry or tag removed, hidden or moved away, a mark released), the same
// publication takes back the author's walk marks that now show empty folders, level by level:
//   1. X = the place.
//   2. X is the root, or the author has data at X (§7.1, counting this publication's own actions): stop.
//   3. The author's mark (parent(X), X) is a yes of number exactly 0 for X itself: RELEASE it (expecting its revision),
//      X = parent(X), go to 2.
//   4. Anything else (another number, pinned, hidden, released, never set, a yes whose target is not X, a state this
//      SDK does not know): stop.
// "Data at X" is one count a list (TopicLookupReader.entryCount(author, purpose, X, false), `live`): named entries,
// tags (TAGS_ARE_DATA_INSIDE) and marks. A count that is not PRESENT and COMPLETE is unknown, and unknown stops the
// cascade: it never releases on unknown. Counts and heads are read at the plan's own basis, the latest block pinned
// immediately before the plan is built, and the releases ride in the same publication as the removal: a cascade is
// never sent on its own later.
// Several places at once (a batch of removals, remove-mine): their chains are one tree, decided bottom-up, deepest
// level first, so every level is decided once with every release below it already counted, whatever the input order.
// The guard (PM 2026-12-10): every head the cascade writes is guarded with the head it read, and so is every head it
// decided on without writing (a stop at a pin, another number, a hide, a release, a never-set head, a yes for another
// target). The counts are index reads, not heads: no guard covers them (the race in §7.5; the review says so).

import type { GuardHead } from "../actions/guard.js";
import { mergeReads } from "../actions/reads.js";
import { type PlannedAction, type SplitOptions, splitPublications } from "../actions/split.js";
import { type CallRequest, callsAt } from "../chain/basis.js";
import { type Basis, onEndpoint, type Session, type Step } from "../chain/pool.js";
import type { Efs } from "../client.js";
import { type CallOpts, EfsFault, type Reason } from "../core/errors.js";
import { type Hex, lower, type PrincipalId } from "../core/hex.js";
import { type Ctx, EMPTY_BASIS } from "../files/bytes.js";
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
import { ledgerViewsAbi, topicLookupReaderAbi } from "../generated/abis.js";
import { ACTION, PURPOSES } from "../generated/constants.js";
import { GAS_PLANNING } from "../generated/gas.js";
import { positionKey } from "../protocol/keys.js";
import { chainStatus, headConsistent, headState, headsAtServed } from "../protocol/status.js";
import { isMarkOf } from "./markOf.js";
import type { FolderMarkReview } from "./marks.js";
import { badReply, callOf, decoded } from "./plan.js";
import { PINNED_BIT, ROOT_PLACE, SUBFOLDER, TAGS_ARE_DATA_INSIDE } from "./subfolders.js";
import { pathIds, releaseAction, type TopicId, topicTypesOf } from "./topics.js";

/**
 * Why the cascade stopped at a level it reached and did not release.
 * - ROOT: it reached the root (nothing above).
 * - DATA: the author still has data at the place (named entries, tags or marks), counting what this publication adds
 *   and takes away there (`publicationDelta`): a move's destination, a tag or a walk mark in the same publication.
 * - COUNT_UNKNOWN: a count was not PRESENT and COMPLETE (or below what this publication takes away there): treated as
 *   data.
 * - STATED: this publication itself states the author's mark of the place (a BIND, UNBIND or RELEASE at
 *   (CHILD_MARK, parent, place) among its own actions): the head on the chain is not the one a release would meet.
 * - PINNED: the author's mark there has bit 0 set (made on purpose): only their own act removes it.
 * - OTHER_NUMBER: a yes with a number other than 0 and bit 0 clear (a client that knows another bit).
 * - HIDDEN: the author says "not this" there. RELEASED / NEVER_MARKED: the author has no mark there to release.
 * - NOT_A_MARK: a yes there whose target is not the place itself: no mark of this folder (readers ignore it).
 * - UNKNOWN_STATE: a head state this SDK does not know.
 */
export type CascadeStopWhy =
  | "ROOT"
  | "DATA"
  | "COUNT_UNKNOWN"
  | "STATED"
  | "PINNED"
  | "OTHER_NUMBER"
  | "HIDDEN"
  | "RELEASED"
  | "NEVER_MARKED"
  | "NOT_A_MARK"
  | "UNKNOWN_STATE";

/** One level the cascade may visit: the place X, its parent, the author's counts at X, their head at (parent, X). */
export interface CascadeLevel {
  id: Hex;
  parent: Hex;
  words: readonly string[];
  /** The author's live entries at X before this publication (null: unknown). */
  live: { entries: bigint | null; tags: bigint | null; marks: bigint | null };
  /** The author's raw head at the mark position (parent(X), X). */
  head: { state: number; strength: number; target: Hex; targetKind: number };
}
/** The change a publication makes to the author's live counts at a place: signed, per list (publicationDelta). */
export interface CountDelta {
  entries?: number;
  tags?: number;
  marks?: number;
}
/** What this publication itself does, which the counts read before it do not yet show. */
export interface CascadeOwn {
  /** The places whose chains the cascade starts from (a removal's place, or the parent of a released mark). */
  starts: readonly Hex[];
  /** What the publication's own actions change at each place (publicationDelta), not the cascade's own releases. */
  delta?: ReadonlyMap<Hex, CountDelta>;
  /** The mark positions (CHILD_MARK, parent, place) the publication's own actions state (statedMarks): a stop. */
  stated?: ReadonlySet<Hex>;
}
/** The mark positions a publication's own actions state: every BIND, UNBIND or RELEASE at the mark purpose. */
export function statedMarks(
  actions: readonly { kind: number; purpose: Hex; subject: Hex; role: Hex }[],
): Set<Hex> {
  const out = new Set<Hex>();
  for (const a of actions)
    if (
      lower(a.purpose) === lower(SUBFOLDER) &&
      (a.kind === ACTION.BIND || a.kind === ACTION.UNBIND || a.kind === ACTION.RELEASE)
    )
      out.add(lower(positionKey(a.purpose, a.subject, a.role)) as Hex);
  return out;
}

/** The list a purpose counts in (a function, not a module constant: this module is reached through an import cycle). */
const listOf = (purpose: Hex): keyof CountDelta | undefined =>
  ({
    [lower(PURPOSES.folder)]: "entries" as const,
    [lower(PURPOSES.tag)]: "tags" as const,
    [lower(SUBFOLDER)]: "marks" as const,
  })[lower(purpose)];
/**
 * The change one publication makes to the author's live counts, by place (the contracts' EfsFolders rule, the same
 * arithmetic on both sides): over the publication's actions in order, at a named entry, a tag or a mark (FOLDER,
 * TAG, CHILD_MARK) whose subject is the place: +1 for a BIND where the author's head is not a yes before it, -1 for
 * an UNBIND or RELEASE where it is a yes, 0 for anything else (a re-bind of a yes, a change of number). "Before it" is
 * the chain's head (`yesBefore`, from the heads the planner read), or what an earlier action of the same publication
 * left there. data(X) = live(X) + delta(X) > 0. The cascade's own releases count as cascadeSteps adds them.
 */
export function publicationDelta(
  actions: readonly { kind: number; purpose: Hex; subject: Hex; role: Hex }[],
  yesBefore: (position: Hex) => boolean,
): Map<Hex, CountDelta> {
  const out = new Map<Hex, CountDelta>();
  const now = new Map<Hex, boolean>();
  for (const a of actions) {
    const list = listOf(a.purpose);
    if (!list) continue;
    if (a.kind !== ACTION.BIND && a.kind !== ACTION.UNBIND && a.kind !== ACTION.RELEASE) continue;
    const position = lower(positionKey(a.purpose, a.subject, a.role)) as Hex;
    const yes = now.get(position) ?? yesBefore(position);
    let d = 0;
    if (a.kind === ACTION.BIND) {
      if (!yes) d = 1;
      now.set(position, true);
    } else if (a.kind === ACTION.UNBIND || a.kind === ACTION.RELEASE) {
      if (yes) d = -1;
      now.set(position, false);
    }
    if (d === 0) continue;
    const at = lower(a.subject) as Hex;
    const x = out.get(at) ?? {};
    out.set(at, { ...x, [list]: (x[list] ?? 0) + d });
  }
  return out;
}
/** The cascade's view of one publication's own actions: what they change at each place, and the marks they state. */
export function publicationOwn(
  actions: readonly { kind: number; purpose: Hex; subject: Hex; role: Hex }[],
  yesBefore: (position: Hex) => boolean,
): Pick<CascadeOwn, "delta" | "stated"> {
  return { delta: publicationDelta(actions, yesBefore), stated: statedMarks(actions) };
}
/** @internal `yesBefore` over the heads a planner read: position to raw state (BOUND is a yes). Unread: INVARIANT. */
export function yesFrom(heads: Iterable<readonly [Hex, number]>): (position: Hex) => boolean {
  const m = new Map<string, boolean>();
  for (const [p, st] of heads) m.set(lower(p), headState(st) === "BOUND");
  return (position) => {
    const y = m.get(lower(position));
    if (y === undefined)
      throw new EfsFault("INVARIANT", "a head this publication writes was not read for its count", {
        details: { position },
      });
    return y;
  };
}
/**
 * The pure result: the levels whose marks are released (deepest first), every stop, and the places a later step
 * starts from (`continues`: reached past `maxReleases`, not examined; empty when the cascade ended by its own rule).
 */
export interface CascadeSteps {
  releases: readonly Hex[];
  stops: readonly { id: Hex; why: CascadeStopWhy }[];
  continues: readonly Hex[];
}

/** The stop a head gives when it is not a yes of number 0 for its own place, or null when it is one. */
export function markStop(level: Pick<CascadeLevel, "id" | "head">): CascadeStopWhy | null {
  const h = level.head;
  const st = headState(h.state);
  if (st === "UNSET") return "NEVER_MARKED";
  if (st === "RELEASED") return "RELEASED";
  if (st === "MASKED") return "HIDDEN";
  if (st !== "BOUND") return "UNKNOWN_STATE";
  if (!isMarkOf(h, level.id)) return "NOT_A_MARK";
  if (h.strength === 0) return null;
  return (h.strength & PINNED_BIT) === PINNED_BIT ? "PINNED" : "OTHER_NUMBER";
}

/**
 * The cascade's decisions over the levels of every start's chain (pure; the root is not a level). A level is visited
 * when it is a start or a level below it was released; it is decided once, after every level below it, so the
 * releases of sibling chains are all counted at a shared parent.
 * `maxReleases` (the contracts' EfsFolders `maxLevels`): past that many releases, a level reached is not examined:
 * it is where a later step starts (`continues`, the contracts' `next`), the same function from there with a fresh
 * read and no other actions. The releases are then the first `maxReleases` of the uncapped run, deepest first, so
 * the state after them is one the readers accept: every mark released is deeper than every mark left (at worst an
 * empty folder shows, never one with data hidden).
 */
export function cascadeSteps(
  levels: readonly CascadeLevel[],
  own: CascadeOwn,
  tagsAreData: boolean = TAGS_ARE_DATA_INSIDE,
  maxReleases: number = Number.POSITIVE_INFINITY,
): CascadeSteps {
  const root = lower(ROOT_PLACE);
  const byId = new Map<string, CascadeLevel>();
  for (const l of levels) byId.set(lower(l.id), l);
  const starts = new Set(own.starts.map((x) => lower(x)));
  const delta = new Map([...(own.delta ?? new Map())].map(([k, v]) => [lower(k), v]));
  const stated = new Set([...(own.stated ?? [])].map((x) => lower(x)));
  for (const s of starts)
    if (s !== root && !byId.has(s)) throw new Error(`cascade: no level for start ${s}`);
  const releasedBelow = new Map<string, number>();
  const releases: Hex[] = [];
  const stops: { id: Hex; why: CascadeStopWhy }[] = [];
  const continues: Hex[] = [];
  if (starts.has(root)) stops.push({ id: ROOT_PLACE, why: "ROOT" });
  // Deepest first; within a depth, the input order (stable sort).
  const order = [...byId.values()].sort((a, b) => b.words.length - a.words.length);
  let rootReached = false;
  for (const l of order) {
    const id = lower(l.id);
    const below = releasedBelow.get(id) ?? 0;
    if (!starts.has(id) && below === 0) continue;
    // Past the bound, the next level reached is not examined: a later step starts there, from a fresh read.
    if (releases.length >= maxReleases) {
      continues.push(l.id);
      continue;
    }
    const stop = (why: CascadeStopWhy) => stops.push({ id: l.id, why });
    const { entries, tags, marks } = l.live;
    if (entries === null || tags === null || marks === null) {
      stop("COUNT_UNKNOWN");
      continue;
    }
    const r = delta.get(id) ?? {};
    const e = entries + BigInt(r.entries ?? 0);
    const t = tags + BigInt(r.tags ?? 0);
    const m = marks + BigInt(r.marks ?? 0) - BigInt(below);
    // Fewer live entries than this publication takes away contradicts the heads it read: never release on it.
    if (e < 0n || t < 0n || m < 0n) {
      stop("COUNT_UNKNOWN");
      continue;
    }
    if (e > 0n || m > 0n || (tagsAreData && t > 0n)) {
      stop("DATA");
      continue;
    }
    if (stated.has(lower(positionKey(SUBFOLDER, l.parent, l.id)))) {
      stop("STATED");
      continue;
    }
    const why = markStop(l);
    if (why) {
      stop(why);
      continue;
    }
    releases.push(l.id);
    const p = lower(l.parent);
    if (p === root) rootReached = true;
    else releasedBelow.set(p, (releasedBelow.get(p) ?? 0) + 1);
  }
  if (rootReached && !starts.has(root)) stops.push({ id: ROOT_PLACE, why: "ROOT" });
  return { releases, stops, continues };
}

// ---- reading at one basis

/** The author's head at a mark position as read raw (LedgerViews.headsAt), every field a guard and a row need. */
export interface CascadeHead {
  state: number;
  revision: bigint;
  admission: bigint;
  strength: number;
  target: Hex;
  targetKind: number;
  prevAdmission: bigint;
  bindingOrdinal: bigint;
}
/** @internal What readCascade read: every level of every start's chain, and the guard's snapshots by position. */
export interface CascadeRead {
  levels: readonly (CascadeLevel & { position: Hex; head: CascadeHead })[];
  /** With the guard on: each level's head with its expected snapshot, by mark position. */
  snapshots: ReadonlyMap<Hex, GuardedHeadOf<CascadeHead>>;
  guarded: boolean;
}

/** Every level of these paths' chains (each prefix, root first), once. */
export function chainLevels(
  efs: Pick<Efs, "deployment">,
  paths: readonly (readonly string[])[],
): { id: Hex; parent: Hex; words: readonly string[]; position: Hex }[] {
  const t = topicTypesOf(efs.deployment);
  const out = new Map<string, { id: Hex; parent: Hex; words: readonly string[]; position: Hex }>();
  for (const words of paths) {
    if (words.length === 0) continue;
    const ids = pathIds(t, words);
    ids.forEach((raw, k) => {
      const id = lower(raw);
      if (out.has(id)) return;
      const parent = k === 0 ? lower(ROOT_PLACE) : lower(ids[k - 1] as Hex);
      out.set(id, {
        id,
        parent,
        words: words.slice(0, k + 1),
        position: lower(positionKey(SUBFOLDER, parent, id)),
      });
    });
  }
  return [...out.values()];
}

/**
 * @internal The cascade's reads, on one endpoint at the plan's basis: for every level of these paths' chains, the
 * author's raw head at its mark position (never through a Lens), the three counts at the place, and with the guard on
 * the endpoint's own snapshots (checked against the heads, never taken from them). A head state above 3 is kept and
 * stops the cascade there (UNKNOWN_STATE): it never makes the removal itself unplannable.
 */
export async function readCascade(
  ctx: Ctx,
  s: Session,
  basis: Basis,
  me: PrincipalId,
  guardOn: boolean,
  paths: readonly (readonly string[])[],
): Promise<Step<CascadeRead>> {
  const d = ctx.efs.deployment;
  const lookup = d.readers.topicLookup;
  const levels = chainLevels(ctx.efs, paths);
  if (levels.length === 0)
    return { ok: true, value: { levels: [], snapshots: new Map(), guarded: guardOn } };
  const calls: CallRequest[] = [];
  const headIdx = levels.map(
    (l) =>
      calls.push(
        callOf(d.readers.ledgerViews, ledgerViewsAbi, "headsAt", [d.ledger, [me], l.position]),
      ) - 1,
  );
  const purposes = [PURPOSES.folder, PURPOSES.tag, SUBFOLDER] as const;
  const countIdx = lookup
    ? levels.map((l) =>
        purposes.map(
          (p) =>
            calls.push(
              callOf(lookup, topicLookupReaderAbi, "entryCount", [me, p, l.id, false, EMPTY_BASIS]),
            ) - 1,
        ),
      )
    : null;
  const snapIdx: { at: number; from: number; count: number }[] = [];
  if (guardOn)
    for (let k = 0, n = snapshotChunk(d, 1); k < levels.length; k += n) {
      const chunk = levels.slice(k, k + n);
      snapIdx.push({
        at:
          calls.push(
            headSnapshotsCall(
              d,
              [me],
              chunk.map((l) => l.position),
            ),
          ) - 1,
        from: k,
        count: chunk.length,
      });
    }
  ctx.requests += calls.length;
  const outs = await callsAt(s, basis.blockHash, calls);
  const heads: CascadeHead[] = [];
  for (const k of headIdx) {
    const h = decoded<[number, unknown, number, readonly CascadeHead[]]>(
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
      target: lower(mine.target),
      targetKind: Number(mine.targetKind),
      prevAdmission: BigInt(mine.prevAdmission),
      bindingOrdinal: BigInt(mine.bindingOrdinal),
    });
  }
  // A count that is not PRESENT and COMPLETE is unknown (null), never zero.
  const count = (k: number): Step<bigint | null> => {
    const c = decoded<[{ status: number }, number, bigint, bigint]>(
      topicLookupReaderAbi,
      "entryCount",
      outs[k],
    );
    if (!c.ok) return c;
    const [q, cov, all, live] = c.value;
    const st = chainStatus(Number(q.status));
    if (st === "PRESENT" && BigInt(live) > BigInt(all))
      return badReply("entryCount (more live entries than entries)");
    return { ok: true, value: st === "PRESENT" && Number(cov) === 3 ? BigInt(live) : null };
  };
  const out: (CascadeLevel & { position: Hex; head: CascadeHead })[] = [];
  for (const [i, l] of levels.entries()) {
    const live: CascadeLevel["live"] = { entries: null, tags: null, marks: null };
    if (countIdx) {
      const [a, b, c] = (countIdx[i] as number[]).map(count);
      if (!a?.ok) return a as Step<never>;
      if (!b?.ok) return b as Step<never>;
      if (!c?.ok) return c as Step<never>;
      live.entries = a.value;
      live.tags = b.value;
      live.marks = c.value;
    }
    out.push({ ...l, live, head: heads[i] as CascadeHead });
  }
  const snapshots = new Map<Hex, GuardedHeadOf<CascadeHead>>();
  for (const c of snapIdx) {
    const sn = decodeHeadSnapshots(outs[c.at], c.count);
    if (!sn.ok) return sn;
    for (let j = 0; j < c.count; j++) {
      const l = out[c.from + j] as (typeof out)[number];
      // A head this SDK does not know can't be hashed for a guard: the cascade stops there and writes nothing on it,
      // so it is left out (the publication's other heads are still guarded).
      if (headState(l.head.state) === "UNRECOGNIZED") continue;
      const v = consistentSnapshot(
        l.head,
        SUBFOLDER,
        l.id,
        sn.value.snapshots[j] as Hex,
        sn.value.targets[j] as Hex,
      );
      if (!v.ok) return v;
      snapshots.set(l.position, { ...v.value, head: l.head });
    }
  }
  return { ok: true, value: { levels: out, snapshots, guarded: guardOn } };
}

// ---- what the cascade adds to a publication

/** A level where the cascade stopped, for the review. `number`: the author's number there when it is a yes. */
export interface CascadeStop {
  words: readonly string[];
  id: Hex;
  why: CascadeStopWhy;
}
/**
 * What the cascade does in a publication (folder-marks.md §7.5), for the review.
 * - `releases`: the author's walk marks taken back, deepest first, each `before: 0`, `after: null` (shown in the
 *   parent no more for this author, unless another Lens author marks it).
 * - `stops`: every level the cascade reached and did not release, and why. An empty `releases` with a stop at the
 *   start is the common case: the folder still holds data, or is pinned.
 * - `continues`: where a later step starts (the contracts' `next`): the first level reached and not examined, because
 *   this publication has no room for more (its binds, actions, read set or gas). Each is a path to pass to planRepair,
 *   which runs the same step from there with a fresh read (it stops at data that arrived meanwhile). Empty when the
 *   cascade ended by its own rule.
 * - `remaining`: how much of the cascade this read sees left after this publication: `releases` (exact, from this
 *   read's counts and heads; 0 when it is done) and `steps`, the publications that takes at this one's room
 *   (null when this one has no room for any). Every step is one more approval for the person: say so before the first.
 * - `unguarded`: heads the cascade decided on without writing, when the plan is not guarded (with the guard on, each
 *   rides in the publication as a read head, and this is empty). The counts are never guarded: they are index reads,
 *   not heads. A save into one of these folders by another client between this plan's reads and its publication is
 *   not seen (§7.5's race): the folder may then stop showing for its author with data inside, until a save there or
 *   a repair (folderChain) marks it again.
 */
export interface CascadeReview {
  releases: readonly FolderMarkReview[];
  stops: readonly CascadeStop[];
  continues: readonly { words: readonly string[]; id: Hex }[];
  remaining: { releases: number; steps: number | null };
  unguarded: readonly { words: readonly string[]; id: Hex; position: Hex }[];
}

/** @internal The cascade as actions: releases (guarded), the read heads it decided on, and its review. */
export interface CascadePlan {
  /** RELEASEs, deepest first, priced releaseProperty, each guarded with its own head when the plan is guarded. */
  actions: PlannedAction[];
  /** With the guard on: the heads the cascade stopped on (decision heads); the caller attaches them to the last action of the publication's cascade group. */
  decisions: GuardHead[];
  /** Each decision head's level (same order): its words for the review, should it go unguarded for room. */
  decided: readonly { words: readonly string[]; id: Hex; position: Hex }[];
  review: CascadeReview;
  /** The written heads' snapshots, by position (a planner whose own guard pass recomputes every written head). */
  snapshots: ReadonlyMap<Hex, GuardedHeadOf<CascadeHead>>;
  /** The same cascade with at most `max` releases (the rest `continues`): withCascade's cut when the group is full. */
  fewer?: (max: number) => CascadePlan;
}

const HEAD_STOPS: ReadonlySet<CascadeStopWhy> = new Set([
  "PINNED",
  "OTHER_NUMBER",
  "HIDDEN",
  "RELEASED",
  "NEVER_MARKED",
  "NOT_A_MARK",
]);

/** @internal The cascade's actions and review from what readCascade read and what the publication does. */
export function cascadePlan(
  read: CascadeRead,
  own: CascadeOwn,
  me: PrincipalId,
  tagsAreData: boolean = TAGS_ARE_DATA_INSIDE,
  maxReleases: number = Number.POSITIVE_INFINITY,
): CascadePlan {
  const steps = cascadeSteps(read.levels, own, tagsAreData, maxReleases);
  const left =
    steps.continues.length === 0
      ? 0
      : cascadeSteps(read.levels, own, tagsAreData).releases.length - steps.releases.length;
  const byId = new Map(read.levels.map((l) => [lower(l.id), l]));
  const wordsOf = (id: Hex): readonly string[] =>
    lower(id) === lower(ROOT_PLACE) ? [] : (byId.get(lower(id))?.words ?? []);
  const actions: PlannedAction[] = [];
  const written = new Map<Hex, GuardedHeadOf<CascadeHead>>();
  const releases: FolderMarkReview[] = [];
  for (const id of steps.releases) {
    const l = byId.get(lower(id)) as (typeof read.levels)[number];
    const snap = read.snapshots.get(l.position);
    if (read.guarded && !snap)
      throw new Error("cascade: a head this plan writes was not read for its guard");
    actions.push({
      action: releaseAction(SUBFOLDER, l.parent, l.id, l.head.revision),
      body: "0x",
      bindRow: "releaseProperty",
      firstStatement: false,
      ...(snap
        ? { guard: [guardHead(me, l.position, snap, writtenTerm(ACTION.RELEASE, l.head))] }
        : {}),
    });
    if (snap) written.set(l.position, snap);
    releases.push({
      parent: { words: l.words.slice(0, -1), id: l.parent },
      child: { words: l.words, id: l.id as TopicId },
      before: 0,
      after: null,
      first: false,
    });
  }
  const decisions: GuardHead[] = [];
  const decided: CascadePlan["decided"][number][] = [];
  const unguarded: CascadeReview["unguarded"][number][] = [];
  const stops: CascadeStop[] = steps.stops.map((s) => ({
    words: wordsOf(s.id),
    id: s.id,
    why: s.why,
  }));
  for (const s of steps.stops) {
    if (!HEAD_STOPS.has(s.why)) continue;
    const l = byId.get(lower(s.id)) as (typeof read.levels)[number];
    const snap = read.snapshots.get(l.position);
    if (read.guarded && snap) {
      decisions.push(guardHead(me, l.position, snap, readTerm(l.head)));
      decided.push({ words: l.words, id: l.id, position: l.position });
    } else unguarded.push({ words: l.words, id: l.id, position: l.position });
  }
  return {
    actions,
    decisions,
    decided,
    review: {
      releases,
      stops,
      continues: steps.continues.map((id) => ({ words: wordsOf(id), id })),
      remaining: {
        releases: left,
        steps:
          left === 0 ? 0 : steps.releases.length ? Math.ceil(left / steps.releases.length) : null,
      },
      unguarded,
    },
    snapshots: written,
    fewer: (max) => cascadePlan(read, own, me, tagsAreData, max),
  };
}

/**
 * @internal The cascade read and planned on its own endpoint call at `basis` (the plan's own basis: the same block, so
 * the same state as the plan's other reads), for a planner whose reads are already done.
 */
export async function cascadeAt(
  efs: Efs,
  basis: Basis,
  me: PrincipalId,
  guardOn: boolean,
  paths: readonly (readonly string[])[],
  own: Omit<CascadeOwn, "starts"> & { starts: readonly Hex[] },
  o: CallOpts = {},
): Promise<{ ok: true; value: CascadePlan } | { ok: false; reason: Reason }> {
  const ctx: Ctx = { efs, requests: 0 };
  const r = await onEndpoint(
    efs._internal.pool,
    (s) => readCascade(ctx, s, basis, me, guardOn, paths),
    o,
  );
  if (!r.ok) return { ok: false, reason: r.reason };
  return { ok: true, value: cascadePlan(r.value, own, me) };
}

/** The action kinds that write the author's head at their position (each named in the publication's read set). */
const WRITES_HEAD: ReadonlySet<number> = new Set([
  ACTION.BIND,
  ACTION.UNBIND,
  ACTION.RELEASE,
  ACTION.WITHDRAW,
]);

/**
 * @internal The room one publication has for a cascade's group: the read set's positions (readSetRoom of the
 * deployment's limits), and whether a group fits one publication by the planning rule (its binds, actions, read set
 * and gas: splitPublications with the plan's own options).
 */
export interface CascadeRoom {
  positions: number;
  fits?: (group: readonly PlannedAction[]) => boolean;
}
/** @internal The cascade's room under these split options (the options the plan splits its parts with). */
export function cascadeRoom(o: SplitOptions): CascadeRoom {
  return {
    positions: Math.min(
      o.limits.maxReadSetPositions ?? GAS_PLANNING.limits.maxReadSetPositions,
      o.limits.maxReadCount ?? GAS_PLANNING.limits.maxReadCount,
    ),
    fits: (group) => {
      const r = splitPublications(group, o);
      return r.ok && r.parts.length === 1;
    },
  };
}

/**
 * @internal The read-set positions a list of actions names: each head it writes (guarded now or by the planner
 * later), each guard.
 */
export function namedPositions(list: readonly PlannedAction[]): Set<string> {
  const named = new Set<string>();
  for (const a of list) {
    if (WRITES_HEAD.has(a.action.kind))
      named.add(lower(positionKey(a.action.purpose, a.action.subject, a.action.role)));
    for (const g of a.guard ?? []) named.add(lower(g.position));
  }
  return named;
}

/**
 * @internal Attach the cascade to a publication's last unit: its releases follow `last` in the same group (never split
 * from it), and the decision heads ride on the group's final action. `last` must already carry every guard it will
 * be sent with (its written heads', and any decision heads of the planner's own), so the room is measured with what
 * will really be there. Depth never refuses (PM 2026-12-10), and nothing is stored for later:
 * - the releases: the deepest that fit (`room`: the read set's positions beside the heads the group writes or already
 *   guards, and `room.fits`, the planning rule's binds, actions and gas). The rest are the review's `continues`, the
 *   levels planRepair takes back from a fresh read, one publication at a time (CascadePlan.fewer: the cascade run
 *   again with fewer releases, a prefix of them, deepest first);
 * - then the decision heads of the stops this publication reaches, as many as are left room for, deepest kept
 *   (walk.ts capDecisions' rule); the rest go unguarded and are named in the review's `unguarded`.
 * Returns the unit's new action list, the review, and the plan as cut.
 */
export function withCascade(
  last: readonly PlannedAction[],
  c: CascadePlan,
  group: number,
  room: CascadeRoom,
): { actions: PlannedAction[]; review: CascadeReview; plan: CascadePlan } {
  // The group starts at the unit's first action already in it (a move's registrations before it stay free to take
  // earlier parts), or covers the whole unit when none is.
  const from = Math.max(
    0,
    last.findIndex((a) => a.group === group),
  );
  const grouped = (actions: readonly PlannedAction[]): PlannedAction[] =>
    [...last.slice(from), ...actions].map((a) => ({ ...a, group }));
  const namedIn = namedPositions;
  const fits = (list: readonly PlannedAction[]): boolean =>
    namedIn(list).size <= room.positions && (room.fits?.(list) ?? true);
  // The releases first: the deepest that fit (each cut is the cascade run again with one release fewer).
  let p = c;
  if (c.fewer)
    for (let n = c.actions.length; n > 0 && !fits(grouped(p.actions)); ) p = c.fewer(--n);
  const body = grouped(p.actions);
  const named = namedIn(body);
  const depth = new Map(p.decided.map((x) => [lower(x.position), x.words.length]));
  // Then the decision heads, deepest kept (walk.ts capDecisions' rule, not imported: walk.ts reaches this file
  // through marks.ts), in the positions left and while the group still fits.
  const want = p.decisions.filter((g) => !named.has(lower(g.position)));
  const kept = [...want]
    .sort((a, b) => (depth.get(lower(b.position)) ?? 0) - (depth.get(lower(a.position)) ?? 0))
    .slice(0, Math.max(0, room.positions - named.size));
  const withHeads = (
    heads: readonly GuardHead[],
    reads: readonly GuardHead[] = [],
  ): PlannedAction[] => {
    if (heads.length === 0 && reads.length === 0) return body;
    const out = [...body];
    const end = out[out.length - 1] as PlannedAction;
    out[out.length - 1] = {
      ...end,
      ...(heads.length ? { guard: [...(end.guard ?? []), ...heads] } : {}),
      ...(reads.length ? { reads: mergeReads(end.reads, reads) } : {}),
    };
    return out;
  };
  while (kept.length && !fits(withHeads(kept))) kept.pop();
  const keep = new Set(kept);
  // what has no room is read at the send instead (PlannedAction.reads), never left unchecked
  const dropped = want.filter((g) => !keep.has(g));
  const off = new Set(dropped.map((g) => lower(g.position)));
  const review: CascadeReview = {
    ...p.review,
    unguarded: [...p.review.unguarded, ...p.decided.filter((x) => off.has(lower(x.position)))],
  };
  return {
    actions: [
      ...last.slice(0, from),
      ...withHeads(
        want.filter((g) => keep.has(g)),
        dropped,
      ),
    ],
    review,
    plan: { ...p, review },
  };
}
