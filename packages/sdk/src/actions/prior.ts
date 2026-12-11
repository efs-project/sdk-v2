// SPDX-License-Identifier: MIT
// The guard on what an earlier part of the same save wrote (tags-0.1 §5.11, the split-save window; PM 2026-12-10).
//
// A save whose walk takes parts of its own sends the folder marks first; a later part relies on them without writing
// them, and their heads have no snapshot until they land, so the planner can name no guard for them. Between the
// parts, a tidy-up by the same author from another device sees empty walk-marked folders and releases them; the later
// part would then land in a folder that does not show. So at each part's send the sequence reads, at the latest block,
// the heads earlier parts wrote that this part relies on: a head that is not what its part wrote refuses the part
// unsent (PRIOR_PART_MOVED); one that is joins the part's read-set guard with the snapshot just read, so the kernel
// also refuses a move between that read and admission.
//
// One head per chain is enough (the PM's proof, checked against the cascade's rules): a tidy-up releases a mark only
// where the author has no data, and a mark below counts as data at the level above (the cascade, remove-mine, Unpin's
// data rule, and the repair all count it), so no tidy-up releases a mark while the mark below it stands. Guarding the
// DEEPEST mark of each chain earlier parts wrote covers every mark above it: depth never adds a guard.
import { keccak256 } from "viem";
import type { Hex, PrincipalId } from "../core/hex.js";
import { lower } from "../core/hex.js";
import { utf8Encode } from "../core/platform.js";
import { positionKey } from "../protocol/keys.js";
import {
  type GuardTerms,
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

/**
 * The marks the part at `index` relies on (none when it writes folder marks alone): every folder mark the save's committed earlier parts wrote (the last write
 * at each position, and none the save itself took back since), never one this part writes itself, latest part first
 * (`all`: each is read at the send); and of them the deepest of each chain (`deepest`: a mark no other of them sits
 * under), the ones the kernel guard carries. Both empty when no earlier part wrote a mark: no read is made then.
 */
export function priorMarks(
  parts: readonly { actions: readonly ActionData[]; committed?: boolean }[],
  index: number,
): { all: PriorMark[]; deepest: PriorMark[] } {
  // A part of folder marks alone (the walk's own parts) relies on none: it writes them, whatever stands above.
  const mine = parts[index]?.actions ?? [];
  if (mine.every((a) => lower(a.purpose) === lower(MARK_PURPOSE))) return { all: [], deepest: [] };
  const marks = new Map<string, PriorMark>();
  for (let j = 0; j < index; j++) {
    const p = parts[j];
    if (!p?.committed) continue;
    for (const a of p.actions) {
      if (lower(a.purpose) !== lower(MARK_PURPOSE)) continue;
      const position = lower(positionKey(a.purpose, a.subject, a.role)) as Hex;
      if (a.kind !== ACTION.BIND) {
        marks.delete(position);
        continue;
      }
      marks.delete(position);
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
  const own = new Set(mine.map((a) => lower(positionKey(a.purpose, a.subject, a.role))));
  const all = [...marks.values()].filter((m) => !own.has(m.position)).reverse();
  const parents = new Set(all.map((m) => m.parent));
  return { all, deepest: all.filter((m) => !parents.has(m.child)) };
}

/** Whether a head read at send time is still the one its earlier part wrote. */
export const priorStands = (m: PriorMark, h: PriorHeadRead): boolean =>
  h.state === BOUND &&
  h.revision === m.revision &&
  lower(h.target) === m.target &&
  h.strength === m.strength;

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

/**
 * What the heads added for earlier parts' marks add to a part's model gas (split.ts prices a part's guard when it is
 * cut, before they exist): the guard's cost with them less its cost without. 0 with no terms (the planner priced no
 * guard, and the estimate decides the send).
 */
export function priorGas(
  terms: GuardTerms | undefined,
  own: readonly PartGuardHead[],
  prior: readonly PartGuardHead[],
): number {
  if (!terms || prior.length === 0) return 0;
  const cost = (heads: readonly PartGuardHead[]): number => {
    if (heads.length === 0) return 0;
    const g = guardGrid(heads);
    return g.ok ? guardCost(terms, g.grid.shape) : 0;
  };
  return cost([...own, ...prior]) - cost(own);
}
