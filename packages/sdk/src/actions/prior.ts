// SPDX-License-Identifier: MIT
// The guard on what an earlier part of the same save wrote (tags-0.1 §5.11, the split-save window; PM 2026-12-10).
//
// A save whose marks take parts of their own sends them first; a later part relies on them without writing them, and
// their heads have no snapshot until they land, so the planner can name no guard for them. Between the parts, a tidy-up
// by the same author from another device sees empty walk-marked folders and releases them; the later part would then
// land in a folder that does not show. So at each part's send the sequence reads, at the latest block, the marks
// earlier parts wrote that this part relies on: the ones on the chain above a place the part writes at (its entries'
// folders, its tags' topics, its own marks' parents). One that no longer shows its folder (not BOUND, or naming another
// child) refuses the part unsent (PRIOR_PART_MOVED); the rest stand, and some join the part's read-set guard with the
// snapshot just read, so the kernel also refuses a move between that read and admission. The climb goes by the save's
// path links (SequencePart.levels), past levels that stood before the save. With the writer's guard off, only these
// marks are read before each send: levels that stood before the save are then neither guarded nor read.
//
// The rule every head a part relies on and does not write follows: guarded, or read just before the send (Plan.reads,
// sendPlan) with the part refused unsent if it moved. Heads left out of the guard for room, at the plan or at the
// send, are those reads.
//
// Which ones the kernel guard needs: the deepest mark EACH earlier part wrote on each chain (one head per earlier part
// that marked, never one per level, on one chain; a chain broken by a level that stood before the save counts as two
// chains below and above it, so with such a gap an earlier part may give a head for each: safe, and it costs room). A
// tidy-up releases a folder's mark only where the author has no data, and a mark below counts as data at the level
// above (the cascade, remove-mine, Unpin and the repair all count it; the contracts' folder library refuses
// E_FOLDERS_HAS_DATA), so it releases bottom-up from the deepest mark it saw. A repair planned after part k landed saw
// part k's deepest mark as the bottom of what it releases: any release it makes moves that head first, whatever later
// parts wrote below it (its count is stale, but its first release is part k's deepest). So a guard on each earlier
// part's deepest mark catches every such release; the deepest of the last part alone does not (a repair planned between
// two walk parts releases the first part's marks while the second's stand).
import { keccak256 } from "viem";
import type { Hex, PrincipalId } from "../core/hex.js";
import { lower, ZERO_WORD } from "../core/hex.js";
import { utf8Encode } from "../core/platform.js";
import { positionKey } from "../protocol/keys.js";
import {
  type GuardTerms,
  guardBytes,
  guardCost,
  guardGrid,
  headSnapshotHash,
  type PartGuardHead,
} from "./guard.js";
import { ACTION, type ActionData } from "./types.js";

/** The sub-folder mark purpose (tags/subfolders.ts SUBFOLDER; not imported: that module reaches this one). */
const MARK_PURPOSE: Hex = keccak256(utf8Encode("efs/purpose/subfolder/1"));
const BOUND = 1;

/**
 * A link of a save's path, a place and the place above it (the walk's levels, WalkLevel parent and child): how a part
 * climbs past a level that stood before the save, which no earlier part marked (SequencePart.levels).
 */
export interface PlaceLink {
  parent: Hex;
  child: Hex;
}

/** A folder mark an earlier part of the save wrote, as that part's action wrote it. */
export interface PriorMark {
  /** The earlier part's index in the save (0-based). */
  part: number;
  position: Hex;
  /** The place the mark is in, and the folder it shows. */
  parent: Hex;
  child: Hex;
  /** The head as that part wrote it: BOUND, the revision after its action, its target and number. */
  revision: bigint;
  target: Hex;
  strength: number;
}

/** A head as the send-time read gives it. */
export interface PriorHeadRead {
  state: number;
  revision: bigint;
  admission: bigint;
  strength: number;
  target: Hex;
}

const isMark = (a: ActionData): boolean => lower(a.purpose) === lower(MARK_PURPOSE);

/**
 * The marks the part at `index` relies on: of the folder marks the save's earlier parts wrote (committed ones; every
 * earlier one with `assumeCommitted`, as a planner prices the parts before any is sent), the last write at each
 * position and none the save itself took back since, those on the chain above a place this part writes at (its
 * actions' subjects: an entry's folder, a tag's topic, its own marks' parents), never one at a position it writes
 * itself. `all`: each is read at the send, latest part first. `guarded`: the deepest of each earlier part on each chain
 * (one per earlier part that marked; more where a level that stood before the save splits its marks, one each side),
 * the ones the kernel guard carries, latest part first. Both empty when the part
 * relies on none: no read is made then.
 */
export function priorMarks(
  parts: readonly {
    actions: readonly ActionData[];
    committed?: boolean;
    levels?: readonly PlaceLink[];
  }[],
  index: number,
  o: { assumeCommitted?: boolean; levels?: readonly PlaceLink[] } = {},
): { all: PriorMark[]; guarded: PriorMark[] } {
  const mine = parts[index]?.actions ?? [];
  const marks = new Map<string, PriorMark>();
  for (let j = 0; j < index; j++) {
    const p = parts[j];
    if (!p || !(p.committed || o.assumeCommitted)) continue;
    for (const a of p.actions) {
      if (!isMark(a)) continue;
      const position = lower(positionKey(a.purpose, a.subject, a.role)) as Hex;
      marks.delete(position);
      if (a.kind !== ACTION.BIND) continue;
      marks.set(position, {
        part: j,
        position,
        parent: lower(a.subject) as Hex,
        child: lower(a.role) as Hex,
        revision: a.expectedRevision + 1n,
        target: lower(a.target) as Hex,
        strength: Number(BigInt(a.saltOrStrength)),
      });
    }
  }
  if (marks.size === 0) return { all: [], guarded: [] };
  const own = new Set(mine.map((a) => lower(positionKey(a.purpose, a.subject, a.role))));
  const byChild = new Map<string, PriorMark>();
  for (const m of marks.values()) if (!own.has(m.position)) byChild.set(m.child, m);
  // Up the chain from every place this part writes at, by the save's path links (the walk's levels: a level that stood
  // before the save is a link with no earlier part's mark) and the marks earlier parts wrote.
  const up = new Map<string, string>();
  for (const l of [...(o.levels ?? []), ...parts.flatMap((p) => p.levels ?? [])])
    up.set(lower(l.child), lower(l.parent));
  const relied = new Set<PriorMark>();
  const seen = new Set<string>();
  for (const a of mine) {
    let x: string | undefined = lower(a.subject);
    while (x !== undefined && !seen.has(x)) {
      seen.add(x);
      const m = byChild.get(x);
      if (m) relied.add(m);
      x = m ? m.parent : up.get(x);
    }
  }
  const all = [...marks.values()].filter((m) => relied.has(m)).reverse();
  const below = new Set(all.map((m) => `${m.part}:${m.parent}`));
  return { all, guarded: all.filter((m) => !below.has(`${m.part}:${m.child}`)) };
}

/**
 * Whether a mark an earlier part wrote still shows its folder: BOUND and naming that child. A change of number or
 * revision that still shows it (a pin, from another device) is not a move; the guard is built from the head as read.
 */
export const priorStands = (m: PriorMark, h: PriorHeadRead): boolean =>
  h.state === BOUND && lower(h.target) === m.child;

/**
 * The read-set heads for marks that stand: each one's snapshot as just read (headSnapshotHash over the BOUND head's
 * target), priced as a head the part only reads (two words: a bound head has a target), on the part's first action.
 */
export const priorGuard = (
  me: PrincipalId,
  marks: readonly PriorMark[],
  heads: readonly PriorHeadRead[],
): PartGuardHead[] =>
  marks.map((m, i) => {
    const h = heads[i] as PriorHeadRead;
    return {
      principal: me,
      position: m.position,
      expected: headSnapshotHash(h.state, h.revision, h.admission, lower(h.target) as Hex),
      term: "twoWords",
      action: 0,
    };
  });

/** A guarded head the part writes (its own write: never left out). */
const written = (h: PartGuardHead): boolean => h.term === "written" || h.term === "writtenUnread";

/** How a part's read set is shared out at its send, before anything is read (it depends on no head's value). */
export interface PriorRoom {
  /** The earlier parts' marks the kernel guard carries. */
  kept: PriorMark[];
  /** The part's own decision heads left out for room (the earlier parts' marks come first): read at the send. */
  dropped: PartGuardHead[];
  /** Positions of earlier parts' marks the kernel guard does not carry (read at the send only). */
  unguarded: Hex[];
  /** This writer adds no read-set heads on this chain (its guard is off, or the chain has none). */
  off: boolean;
}

/**
 * Room, by priority, within `room` positions: the heads the part writes, then the earlier parts' marks (`guarded`: they
 * cover every level the save marked), then the part's own decision heads (levels that stood before the save; those
 * nearest the data, last in a planner's list, kept). Nothing is added when this writer doesn't guard (`on`) or the
 * part's guard is not the author's alone (a grid of another principal would need its heads at these positions too).
 */
export function priorRoom(x: {
  me: PrincipalId;
  guarded: readonly PriorMark[];
  own: readonly PartGuardHead[];
  room: number;
  on: boolean;
}): PriorRoom {
  const mine = x.own.every((h) => lower(h.principal) === lower(x.me));
  if (!x.on || !mine)
    return { kept: [], dropped: [], unguarded: x.guarded.map((m) => m.position), off: !x.on };
  const pos = (h: PartGuardHead) => lower(h.position);
  const writes = new Set(x.own.filter(written).map(pos));
  const decisions = [...new Set(x.own.filter((h) => !written(h)).map(pos))].filter(
    (p) => !writes.has(p),
  );
  // a position the part already guards is not named twice
  const named = new Set(x.own.map(pos));
  const extra = x.guarded.filter((m) => !named.has(lower(m.position)));
  const kept = extra.slice(0, Math.max(0, x.room - writes.size));
  const left = Math.max(0, x.room - writes.size - kept.length);
  const off = new Set(decisions.slice(0, Math.max(0, decisions.length - left)));
  return {
    kept,
    dropped: x.own.filter((h) => off.has(pos(h))),
    unguarded: extra.slice(kept.length).map((m) => m.position),
    off: false,
  };
}

export type PriorDecision =
  /** An earlier part's mark no longer shows its folder. */
  | { ok: false; moved: PriorMark; head: PriorHeadRead }
  | {
      ok: true;
      /** The guard the part is sent with: its own heads (less any dropped), then the earlier parts' marks. */
      guard: PartGuardHead[];
      /** The heads added for earlier parts' marks. */
      prior: PartGuardHead[];
      /** Positions of the part's own decision heads left out for room (read by the send: Plan.reads). */
      dropped: Hex[];
      /** Positions of earlier parts' marks the kernel guard does not carry (read at the send). */
      unguarded: Hex[];
      /** This writer adds no read-set heads on this chain (its guard is off, or the chain has none). */
      off: boolean;
    };

/**
 * What the part is sent with, from the read at its send: `heads`, the heads of `all` in that order. Refused when an
 * earlier part's mark no longer shows its folder; else the kept marks join the guard with the snapshot just read. The
 * part's own decision heads left out for room (`room.dropped`) are not read here: the send reads them, with every head
 * its planner left out (Plan.reads), just before anything is signed, so nothing it relies on goes unchecked.
 */
export function priorDecision(x: {
  me: PrincipalId;
  all: readonly PriorMark[];
  heads: readonly PriorHeadRead[];
  own: readonly PartGuardHead[];
  room: PriorRoom;
}): PriorDecision {
  const moved = x.all.findIndex((m, k) => !priorStands(m, x.heads[k] as PriorHeadRead));
  if (moved >= 0)
    return { ok: false, moved: x.all[moved] as PriorMark, head: x.heads[moved] as PriorHeadRead };
  const prior = priorGuard(
    x.me,
    x.room.kept,
    x.room.kept.map((m) => x.heads[x.all.indexOf(m)] as PriorHeadRead),
  );
  const off = new Set(x.room.dropped.map((h) => lower(h.position)));
  return {
    ok: true,
    guard: [...x.own.filter((h) => !off.has(lower(h.position))), ...prior],
    prior,
    dropped: [...off] as Hex[],
    unguarded: x.room.unguarded,
    off: x.room.off,
  };
}

/**
 * The gas of a guard of these heads under `terms` with its encoded bytes at 16 each, as a part's shown gas counts it
 * (split.ts publicationGas); 0 for none (or heads that form no grid).
 */
const costOf = (terms: GuardTerms, heads: readonly PartGuardHead[]): number => {
  if (heads.length === 0) return 0;
  const g = guardGrid(heads);
  return g.ok ? guardCost(terms, g.grid.shape) + 16 * guardBytes(g.grid.shape) : 0;
};

/**
 * `n` stand-in heads for earlier parts' marks, beside `own`: what a planner prices before any part is sent (the
 * positions and snapshots are known only at the send; a head's price is its shape's).
 */
export const reservedHeads = (own: readonly PartGuardHead[], n: number): PartGuardHead[] =>
  Array.from({ length: n }, (_, k) => ({
    principal: own[0]?.principal ?? (ZERO_WORD as PrincipalId),
    position: `0x${(k + 1).toString(16).padStart(64, "f")}` as Hex,
    expected: ZERO_WORD,
    term: "twoWords" as const,
    action: 0,
  }));

/**
 * What a part's model gas changes by when it is sent with `send` instead of the guard it was priced with: its own heads
 * and `reserved` stand-in heads for earlier parts' marks (SequencePartInput.priorHeads). 0 with no terms.
 */
export function priorGas(
  terms: GuardTerms | undefined,
  own: readonly PartGuardHead[],
  reserved: number,
  send: readonly PartGuardHead[],
): number {
  if (!terms) return 0;
  return costOf(terms, send) - costOf(terms, [...own, ...reservedHeads(own, reserved)]);
}
