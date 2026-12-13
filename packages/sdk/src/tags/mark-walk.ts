// SPDX-License-Identifier: MIT
// Pure folder-mark builders and the §7.2 walk shared by explicit paths and positive tags.
// No pin or reads: the planner supplies the writer's own heads at its basis.
import type { BindRow, PlannedAction } from "../actions/split.js";
import { ACTION, type ActionData, type EffectView } from "../actions/types.js";
import { EfsFault, misuse } from "../core/errors.js";
import { type Hex, lower, ZERO_WORD } from "../core/hex.js";
import { FILES, PURPOSES } from "../generated/constants.js";
import { positionKey } from "../protocol/keys.js";
import { headState, neverBoundHead } from "../protocol/status.js";
import { ROOT_PLACE, releaseAction, type TopicId } from "./topics.js";

const word32 = (n: number): Hex => `0x${n.toString(16).padStart(64, "0")}` as Hex;
const mark = (
  kind: number,
  parent: Hex,
  child: Hex,
  rev: bigint,
  strength: number,
): ActionData => ({
  kind,
  typeId: ZERO_WORD,
  bodyHashOrRecordId: ZERO_WORD,
  purpose: PURPOSES.childMark,
  subject: lower(parent),
  role: lower(child),
  target: kind === ACTION.BIND ? lower(child) : ZERO_WORD,
  expectedRevision: rev,
  saltOrStrength: word32(strength),
});
/** A mark: `child` shows in `parent`, with this strength (bit 0: made on purpose). */
export const markAction = (parent: Hex, child: Hex, rev: bigint, strength: number): ActionData => {
  if (!Number.isSafeInteger(strength) || strength < 0 || strength > 0xffff)
    throw misuse("a mark's strength is 0..65,535");
  return mark(ACTION.BIND, parent, child, rev, strength);
};
/** "Not this": the author hides `child` in `parent` for their readers (UNBIND strength 0, number −1). */
export const notThisAction = (parent: Hex, child: Hex, rev: bigint): ActionData =>
  mark(ACTION.UNBIND, parent, child, rev, 0);
/** The author says nothing about `child` in `parent` any more (RELEASE). */
export const unmarkAction = (parent: Hex, child: Hex, rev: bigint): ActionData =>
  releaseAction(PURPOSES.childMark, parent, child, rev);

export interface FolderMarkReview {
  /** The level: the folder `child` in `parent` (the root's words are []). */
  parent: { words: readonly string[]; id: Hex };
  child: { words: readonly string[]; id: TopicId };
  /** The author's number there before (null: never set or released) and after (null: released). */
  before: number | null;
  after: number | null;
  /** A first statement at this level: it files the author's first-statement lists. */
  first: boolean;
}

type Head = {
  state: number;
  revision: bigint;
  admission: bigint;
  strength: number;
  target: Hex;
  targetKind: number;
};

/** A real child id names a record. The snapshot covers the target, not its
 * kind or strength: a false kind must never turn an existing pin into a repair.
 * A different target can be historical (before validator law 19). */
export function markKindConsistent(h: Head, child: Hex): boolean {
  return (
    headState(h.state) !== "BOUND" ||
    lower(h.target) !== child ||
    h.targetKind === FILES.targetKind.RECORD
  );
}

/** @internal The automatic walk (§7.2): a yes counts only for this child's record.
 * Repair any other yes at its own revision, and never promote or unhide a level. */
export function walkLevel(h: Head, child: Hex): "hidden" | "shown" | "mark" {
  const state = headState(h.state);
  if (state === "UNRECOGNIZED") throw new EfsFault("INVARIANT", "a walk on an unknown head");
  if (state === "MASKED") return "hidden";
  return state === "BOUND" && h.targetKind === FILES.targetKind.RECORD && lower(h.target) === child
    ? "shown"
    : "mark";
}

/**
 * The row that prices a mark statement, from the head it writes (folder-marks.json `pricing`; efs-gas-model/4, a mark's
 * own rows). A first statement's row also depends on where it is: `atRoot` (the parent is the root) and `secondAuthor`
 * (another author has stated the position: TopicLookupReader.authorCount(position) > 0). Left out, each takes the
 * dearer reading: a topic parent, and no other author. Its list terms (the author's own and the shared list at the
 * parent) are left to the split, which takes them as unread when the plan gives none.
 */
export function markRow(
  kind: number,
  h: Pick<Head, "state" | "targetKind">,
  where: { atRoot?: boolean; secondAuthor?: boolean } = {},
): {
  row: BindRow;
  first: boolean;
} {
  const st = headState(h.state);
  if (st === "UNRECOGNIZED") throw new EfsFault("INVARIANT", "a mark priced on an unknown head");
  if (kind === ACTION.RELEASE) return { row: "releaseMark", first: false };
  if (st === "UNSET") {
    const at = where.atRoot ? "Root" : "Topic";
    const second = where.secondAuthor ? "SecondAuthor" : "";
    return {
      row:
        kind === ACTION.UNBIND
          ? (`unbindMarkLone${second}${at}` as BindRow)
          : (`bindMark${second || "Fresh"}${at}` as BindRow),
      first: true,
    };
  }
  if (kind === ACTION.UNBIND) return { row: "unbindMark", first: false };
  if (st === "BOUND") return { row: "bindMarkNumberChange", first: false };
  return { row: neverBoundHead(h) ? "bindMarkAfterNo" : "restoreMark", first: false };
}

export type MarkLevel = { position: Hex; parent: Hex; child: Hex; words: readonly string[] };
export interface PlacementReview {
  /** Automatic statements, including the immediate place, in publication order. */
  marks: readonly FolderMarkReview[];
  /** Levels left hidden by the writer, including a hidden immediate place. */
  hiddenAbove: readonly FolderMarkReview["child"][];
  /** Existing marks and hides relied on without read-set protection. */
  unguarded: readonly FolderMarkReview["child"][];
}

export function markLevels(words: readonly string[], ids: readonly TopicId[]): MarkLevel[] {
  return ids.map((id, k) => {
    const parent = k === 0 ? ROOT_PLACE : lower(ids[k - 1] as Hex);
    const child = lower(id);
    return {
      parent,
      child,
      position: lower(positionKey(PURPOSES.childMark, parent, child)),
      words: words.slice(0, k + 1),
    };
  });
}

interface MarkWrite {
  statement: PlannedAction;
  effect: (part: number, parts: number) => EffectView;
}

/** Write a shared prefix once, but return its dependencies to every placement using it. */
export function automaticMarks(guarded: boolean): {
  take(
    levels: readonly MarkLevel[],
    heads: ReadonlyMap<Hex, Head>,
  ): {
    writes: MarkWrite[];
    reads: Hex[];
    afterMarks: Hex[];
  };
  review: PlacementReview;
} {
  const done = new Set<Hex>();
  const marks: FolderMarkReview[] = [];
  const hiddenAbove: FolderMarkReview["child"][] = [];
  const unguarded: FolderMarkReview["child"][] = [];
  const take = (levels: readonly MarkLevel[], heads: ReadonlyMap<Hex, Head>) => {
    const writes: MarkWrite[] = [];
    const reads: Hex[] = [];
    const afterMarks: Hex[] = [];
    for (const l of levels) {
      const h = heads.get(l.position) as Head;
      const step = walkLevel(h, l.child);
      if (step === "mark") afterMarks.push(l.position);
      else if (guarded) reads.push(l.position);
      if (done.has(l.position)) continue;
      done.add(l.position);
      const child = { words: l.words, id: l.child };
      if (step !== "mark") {
        if (step === "hidden") hiddenAbove.push(child);
        if (!guarded) unguarded.push(child);
        continue;
      }
      // A mismatched yes is not a mark of this child. Repair only the target,
      // preserving every bit; never set a pin on a fresh or released position.
      const before = headState(h.state) === "BOUND" ? h.strength : null;
      const after = before ?? 0;
      const action = markAction(l.parent, l.child, h.revision, after);
      const { row, first } = markRow(action.kind, h, { atRoot: l.parent === ROOT_PLACE });
      marks.push({
        parent: { words: l.words.slice(0, -1), id: l.parent },
        child,
        before,
        after,
        first,
      });
      writes.push({
        statement: { action, body: "0x", bindRow: row, firstStatement: first },
        effect: (part, parts) => ({
          code: "folders.mark",
          args: {
            walk: "1",
            parent: l.parent,
            child: l.child,
            kind: String(action.kind),
            part: String(part),
            parts: String(parts),
          },
          text: `${before === null ? "Show" : "Repair mark for"} /${l.words.join("/")}`,
        }),
      });
    }
    return { writes, reads, afterMarks };
  };
  return { take, review: { marks, hiddenAbove, unguarded } };
}
