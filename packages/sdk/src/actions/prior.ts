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
// snapshot just read, so the kernel also refuses a move between that read and admission.
//
// Which ones the kernel guard needs: the deepest mark EACH earlier part wrote on each chain (one head per earlier part
// that marked, never one per level). A tidy-up releases a folder's mark only where the author has no data, and a mark
// below counts as data at the level above (the cascade, remove-mine, Unpin and the repair all count it; the contracts
// refuse E_FOLDERS_HAS_DATA), so it releases bottom-up from the deepest mark it saw. A repair planned after part k
// landed saw part k's deepest mark as the bottom of what it releases: any release it makes moves that head first,
// whatever later parts wrote below it (its count is stale, but its first release is part k's deepest). So a guard on
// each earlier part's deepest mark catches every such release; the deepest of the last part alone does not (a repair
// planned between two walk parts releases the first part's marks while the second's stand).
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
 * (one per earlier part that marked), the ones the kernel guard carries, latest part first. Both empty when the part
 * relies on none: no read is made then.
 */
export function priorMarks(
  parts: readonly { actions: readonly ActionData[]; committed?: boolean }[],
  index: number,
  o: { assumeCommitted?: boolean } = {},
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
  // Up the chain from every place this part writes at, through the marks earlier parts wrote.
  const relied = new Set<PriorMark>();
  for (const a of mine) {
    let m = byChild.get(lower(a.subject));
    while (m && !relied.has(m)) {
      relied.add(m);
      m = byChild.get(m.parent);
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

export type PriorDecision =
  | { ok: false; moved: PriorMark; head: PriorHeadRead }
  | {
      ok: true;
      /** The guard the part is sent with: its own heads (less any dropped), then the earlier parts' marks. */
      guard: PartGuardHead[];
      /** The heads added for earlier parts' marks. */
      prior: PartGuardHead[];
      /** Positions of the part's own decision heads left out for room (the earlier parts' marks come first). */
      dropped: Hex[];
      /** Positions of earlier parts' marks the kernel guard does not carry (read at the send only). */
      unguarded: Hex[];
    };

/**
 * What the part is sent with, from the read of `all` (`heads`, in that order): refused when one no longer shows its
 * folder; else the `guarded` marks join the part's guard when this writer guards (`on`) and the part's guard is the
 * author's alone (a grid of another principal would need its heads at these positions too). Room, by priority: the
 * heads the part writes, then the earlier parts' marks (they cover every level the save marked), then the part's own
 * decision heads (levels that stood before the save), within `room` positions. What goes unguarded is named.
 */
export function priorDecision(x: {
  me: PrincipalId;
  all: readonly PriorMark[];
  guarded: readonly PriorMark[];
  heads: readonly PriorHeadRead[];
  own: readonly PartGuardHead[];
  room: number;
  on: boolean;
}): PriorDecision {
  const moved = x.all.findIndex((m, k) => !priorStands(m, x.heads[k] as PriorHeadRead));
  if (moved >= 0)
    return {
      ok: false,
      moved: x.all[moved] as PriorMark,
      head: x.heads[moved] as PriorHeadRead,
    };
  const own = [...x.own];
  const none = { ok: true as const, guard: own, prior: [], dropped: [] };
  if (!x.on) return { ...none, unguarded: [] };
  const mine = own.every((h) => lower(h.principal) === lower(x.me));
  if (!mine || x.guarded.length === 0)
    return { ...none, unguarded: x.guarded.map((m) => m.position) };
  const pos = (h: PartGuardHead) => lower(h.position);
  const writes = new Set(own.filter(written).map(pos));
  const decisions = [...new Set(own.filter((h) => !written(h)).map(pos))].filter(
    (p) => !writes.has(p),
  );
  // a position the part already guards is not named twice
  const named = new Set(own.map(pos));
  const extra = x.guarded.filter((m) => !named.has(lower(m.position)));
  const kept = extra.slice(0, Math.max(0, x.room - writes.size));
  const left = Math.max(0, x.room - writes.size - kept.length);
  // the decision heads nearest the data are last in a planner's list (top down): keep those
  const dropped = new Set(decisions.slice(0, Math.max(0, decisions.length - left)));
  const prior = priorGuard(
    x.me,
    kept,
    kept.map((m) => x.heads[x.all.indexOf(m)] as PriorHeadRead),
  );
  return {
    ok: true,
    guard: [...own.filter((h) => !dropped.has(pos(h))), ...prior],
    prior,
    dropped: [...dropped] as Hex[],
    unguarded: extra.slice(kept.length).map((m) => m.position),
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
