// SPDX-License-Identifier: MIT
// The guard on what an earlier part of a save wrote (actions/prior.ts), without a chain: which marks a part relies on
// (all are read; the deepest of each chain is guarded), when a head read at the send still stands, the read-set heads
// it adds (each snapshot computed from the head just read) and the gas they add. The chain's own checks (the split-save
// window closed, a node that lies about the head refused by the kernel) are in test/integration/cascade.test.ts.
import { describe, expect, it } from "vitest";
import { type GuardTerms, guardCost, headSnapshotHash } from "../src/actions/guard.ts";
import {
  type PriorHeadRead,
  type PriorMark,
  priorGas,
  priorGuard,
  priorMarks,
  priorStands,
} from "../src/actions/prior.ts";
import type { ActionData } from "../src/actions/types.ts";
import type { Hex, PrincipalId } from "../src/core/hex.ts";
import { positionKey } from "../src/protocol/keys.ts";
import { markAction, notThisAction, unmarkAction } from "../src/tags/marks.ts";
import { SUBFOLDER } from "../src/tags/subfolders.ts";

const w = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hex;
const me = w(0xa1) as PrincipalId;
const data: ActionData = {
  kind: 1,
  typeId: w(0x77),
  bodyHashOrRecordId: w(0x78),
  purpose: w(0x79),
  subject: w(0x7a),
  role: w(0x7b),
  target: w(0x7c),
  expectedRevision: 0n,
  saltOrStrength: w(0),
};
const pos = (parent: number, child: number) =>
  positionKey(SUBFOLDER, w(parent), w(child)).toLowerCase();
const part = (actions: ActionData[], committed = true) => ({ actions, committed });
/** Marks root(1) → 2 → 3 → 4: one chain, written in two parts. */
const head0 = [markAction(w(1), w(2), 0n, 0), markAction(w(2), w(3), 0n, 0)];
const chain = [part(head0), part([markAction(w(3), w(4), 4n, 0)])];

describe("priorMarks: what a part relies on", () => {
  it("every mark earlier committed parts wrote is read, latest part first; the deepest of the chain is guarded", () => {
    const { all, deepest } = priorMarks([...chain, part([data], false)], 2);
    expect(all.map((m) => m.position)).toEqual([pos(3, 4), pos(2, 3), pos(1, 2)]);
    expect(deepest).toEqual([
      {
        part: 1,
        position: pos(3, 4),
        parent: w(3),
        child: w(4),
        revision: 5n, // the revision after the earlier part's action
        target: w(4),
        strength: 0,
      },
    ]);
  });

  it("one guarded mark per chain at any depth: 120 levels guard one head, two chains guard two", () => {
    const deep = Array.from({ length: 120 }, (_, k) => markAction(w(100 + k), w(101 + k), 0n, 0));
    const one = priorMarks([part(deep.slice(0, 60)), part(deep.slice(60)), part([data], false)], 2);
    expect(one.all).toHaveLength(120);
    expect(one.deepest.map((m) => m.child)).toEqual([w(220)]);
    const two = priorMarks(
      [part([...head0, markAction(w(1), w(9), 0n, 1)]), part([data], false)],
      1,
    );
    expect(two.deepest.map((m) => m.child).sort()).toEqual([w(3), w(9)].sort());
  });

  it("none for the walk's own parts, for uncommitted earlier parts, or for marks taken back or written here", () => {
    // a part of marks alone relies on none (no read for the walk's parts)
    expect(priorMarks([...chain, part([markAction(w(4), w(5), 0n, 0)], false)], 2).all).toEqual([]);
    // an earlier part not committed is not relied on
    expect(priorMarks([part(head0, false), part([data], false)], 1).all).toEqual([]);
    // released or "not this" later in the save: not relied on
    const taken = priorMarks(
      [
        ...chain,
        part([unmarkAction(w(3), w(4), 5n), notThisAction(w(2), w(3), 1n), data]),
        part([data], false),
      ],
      3,
    );
    expect(taken.all.map((m) => m.position)).toEqual([pos(1, 2)]);
    // a mark this part writes itself is its own head, guarded by its planner
    const own = priorMarks([...chain, part([markAction(w(3), w(4), 5n, 1), data], false)], 2);
    expect(own.all.map((m) => m.position)).toEqual([pos(2, 3), pos(1, 2)]);
    expect(own.deepest.map((m) => m.position)).toEqual([pos(2, 3)]);
    // a later write at the same position is the one relied on
    const again = priorMarks(
      [...chain, part([markAction(w(3), w(4), 5n, 1), data]), part([data], false)],
      3,
    );
    expect(again.deepest).toMatchObject([{ part: 2, revision: 6n, strength: 1 }]);
  });
});

const mark: PriorMark = {
  part: 0,
  position: pos(3, 4) as Hex,
  parent: w(3),
  child: w(4),
  revision: 5n,
  target: w(4),
  strength: 0,
};
const stands: PriorHeadRead = { state: 1, revision: 5n, admission: 42n, strength: 0, target: w(4) };

describe("priorStands: the head read at the send is the one the earlier part wrote", () => {
  it("only BOUND at that revision, target and number", () => {
    expect(priorStands(mark, stands)).toBe(true);
    expect(priorStands(mark, { ...stands, state: 3, revision: 6n })).toBe(false); // released by a tidy-up
    expect(priorStands(mark, { ...stands, state: 2, revision: 6n })).toBe(false); // "not this"
    expect(priorStands(mark, { ...stands, revision: 7n })).toBe(false); // released and marked again
    expect(priorStands(mark, { ...stands, target: w(5) })).toBe(false);
    expect(priorStands(mark, { ...stands, strength: 1 })).toBe(false); // pinned since
  });
});

describe("priorGuard: the heads added to the part's read set", () => {
  it("each expected snapshot is computed from the head just read, priced as a head read, on the part's first action", () => {
    expect(priorGuard(me, [mark], [stands])).toEqual([
      {
        principal: me,
        position: mark.position,
        expected: headSnapshotHash(1, 5n, 42n, w(4)),
        term: "twoWords",
        action: 0,
      },
    ]);
    // another admission is another snapshot: the kernel compares the whole head
    expect(priorGuard(me, [mark], [{ ...stands, admission: 43n }])[0]?.expected).not.toBe(
      headSnapshotHash(1, 5n, 42n, w(4)),
    );
  });
});

describe("priorGas: what the added heads add to the part's model gas", () => {
  const terms: GuardTerms = {
    guardFixed: 10_000,
    guardPrincipal: 3_000,
    guardPosition: 2_000,
    guardHeadWritten: 500,
    guardHeadWrittenUnread: 2_600,
    guardHeadTwoWords: 4_300,
    guardHeadOneWord: 2_200,
    guardMemoryQuadratic: 1,
  };
  const prior = priorGuard(me, [mark], [stands]);
  const own = [
    { principal: me, position: w(0x55), expected: w(1), term: "written" as const, action: 0 },
  ];
  it("the guard's cost with them less its cost without", () => {
    const shape = (written: number, twoWords: number, positions: number) => ({
      principals: 1,
      positions,
      written,
      writtenUnread: 0,
      twoWords,
      oneWord: 0,
    });
    expect(priorGas(terms, own, prior)).toBe(
      guardCost(terms, shape(1, 1, 2)) - guardCost(terms, shape(1, 0, 1)),
    );
    // a part with no guard of its own pays the whole guard
    expect(priorGas(terms, [], prior)).toBe(guardCost(terms, shape(0, 1, 1)));
    expect(priorGas(terms, own, [])).toBe(0);
    expect(priorGas(undefined, own, prior)).toBe(0);
  });
});
