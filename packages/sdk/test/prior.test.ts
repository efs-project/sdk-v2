// SPDX-License-Identifier: MIT
// The guard on what an earlier part of a save wrote (actions/prior.ts), without a chain: which marks a part relies on
// (the chains above the places it writes at; all are read, the deepest of each earlier part is guarded), when a head
// read at the send still shows its folder, what the part is sent with (priorDecision: room, the author's own grid,
// what goes unguarded), the gas the heads add (withPrior: execution and, on amsterdam, the whole gas's own terms) and
// the planner's stand-ins (reservePriorHeads). The chain's own checks are in test/integration/cascade.test.ts.
import { describe, expect, it } from "vitest";
import {
  type GuardShape,
  type GuardTerms,
  guardBytes,
  guardCost,
  headSnapshotHash,
  type PartGuardHead,
} from "../src/actions/guard.ts";
import type { SequencePart } from "../src/actions/journal.ts";
import {
  type PriorHeadRead,
  type PriorMark,
  priorDecision,
  priorGas,
  priorGuard,
  priorMarks,
  priorStands,
  reservedHeads,
} from "../src/actions/prior.ts";
import { withPrior } from "../src/actions/sequence.ts";
import { gasPlanFor, type PlannedAction, reservePriorHeads } from "../src/actions/split.ts";
import type { ActionData } from "../src/actions/types.ts";
import type { Hex, PrincipalId } from "../src/core/hex.ts";
import type { ChainFacts, DeploymentInfo } from "../src/deployment/manifest.ts";
import { GAS_PLANNING } from "../src/generated/gas.ts";
import { positionKey } from "../src/protocol/keys.ts";
import { markAction, notThisAction, unmarkAction } from "../src/tags/marks.ts";
import { SUBFOLDER } from "../src/tags/subfolders.ts";

const w = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hex;
const me = w(0xa1) as PrincipalId;
/** An entry in folder `at` (its subject is the folder). */
const entry = (at: number): ActionData => ({
  kind: 1,
  typeId: w(0x77),
  bodyHashOrRecordId: w(0x78),
  purpose: w(0x79),
  subject: w(at),
  role: w(0x7b),
  target: w(0x7c),
  expectedRevision: 0n,
  saltOrStrength: w(0),
});
const pos = (parent: number, child: number) =>
  positionKey(SUBFOLDER, w(parent), w(child)).toLowerCase();
const part = (actions: ActionData[], committed = true) => ({ actions, committed });
/** Marks root(1) → 2 → 3 → 4: one chain, written in two parts. */
const head0 = [markAction(w(1), w(2), 0n, 0), markAction(w(2), w(3), 0n, 0)];
const chain = [part(head0), part([markAction(w(3), w(4), 4n, 0)])];

describe("priorMarks: what a part relies on", () => {
  it("the chain above the part's places is read, latest part first; the deepest of each earlier part is guarded", () => {
    const { all, guarded } = priorMarks([...chain, part([entry(4)], false)], 2);
    expect(all.map((m) => m.position)).toEqual([pos(3, 4), pos(2, 3), pos(1, 2)]);
    // one per earlier part that marked: part 2's 3→4 and part 1's 2→3 (a repair planned between them releases 2→3)
    expect(guarded).toEqual([
      {
        part: 1,
        position: pos(3, 4),
        parent: w(3),
        child: w(4),
        revision: 5n, // the revision after the earlier part's action
        target: w(4),
        strength: 0,
      },
      {
        part: 0,
        position: pos(2, 3),
        parent: w(2),
        child: w(3),
        revision: 1n,
        target: w(3),
        strength: 0,
      },
    ]);
  });

  it("one guarded mark per earlier part at any depth: 120 levels in two parts guard two heads", () => {
    const deep = Array.from({ length: 120 }, (_, k) => markAction(w(100 + k), w(101 + k), 0n, 0));
    const one = priorMarks(
      [part(deep.slice(0, 60)), part(deep.slice(60)), part([entry(220)], false)],
      2,
    );
    expect(one.all).toHaveLength(120);
    expect(one.guarded.map((m) => m.child)).toEqual([w(220), w(160)]);
    // the whole walk in one part: one head
    expect(
      priorMarks([part(deep), part([entry(220)], false)], 1).guarded.map((m) => m.child),
    ).toEqual([w(220)]);
  });

  it("a part of marks alone is checked too: a New folder's last part relies on the walk above it", () => {
    const last = part([markAction(w(4), w(5), 0n, 0)], false);
    const { all, guarded } = priorMarks([...chain, last], 2);
    expect(all.map((m) => m.position)).toEqual([pos(3, 4), pos(2, 3), pos(1, 2)]);
    expect(guarded.map((m) => m.position)).toEqual([pos(3, 4), pos(2, 3)]);
  });

  it("only the chains above the part's own places: another folder's walk is neither read nor guarded", () => {
    // root(1) → 2 → 3 → 4 and root(1) → 9 → 10, written together; the part writes in 10 only
    const both = [part([...head0, markAction(w(1), w(9), 0n, 0), markAction(w(9), w(10), 0n, 0)])];
    const y = priorMarks([...both, part([entry(10)], false)], 1);
    expect(y.all.map((m) => m.position)).toEqual([pos(9, 10), pos(1, 9)]);
    expect(y.guarded.map((m) => m.position)).toEqual([pos(9, 10)]);
    // a place no earlier mark shows: none (no read)
    expect(priorMarks([...both, part([entry(0x55)], false)], 1).all).toEqual([]);
    // two places in two chains: both chains, one guarded head each
    const two = priorMarks([...both, part([entry(10), entry(3)], false)], 1);
    expect(two.guarded.map((m) => m.position).sort()).toEqual([pos(2, 3), pos(9, 10)].sort());
  });

  it("none for uncommitted earlier parts, or for marks taken back or written here", () => {
    // an earlier part not committed is not relied on (unless a planner prices them all as landed)
    expect(priorMarks([part(head0, false), part([entry(3)], false)], 1).all).toEqual([]);
    expect(
      priorMarks([part(head0, false), part([entry(3)], false)], 1, { assumeCommitted: true }).all,
    ).toHaveLength(2);
    // released or "not this" later in the save: not relied on (and the chain stops there)
    const taken = priorMarks(
      [
        ...chain,
        part([unmarkAction(w(3), w(4), 5n), notThisAction(w(2), w(3), 1n), entry(1)]),
        part([entry(4), entry(2)], false),
      ],
      3,
    );
    expect(taken.all.map((m) => m.position)).toEqual([pos(1, 2)]);
    // a mark this part writes itself is its own head, guarded by its planner
    const own = priorMarks([...chain, part([markAction(w(3), w(4), 5n, 1), entry(4)], false)], 2);
    expect(own.all.map((m) => m.position)).toEqual([pos(2, 3), pos(1, 2)]);
    expect(own.guarded.map((m) => m.position)).toEqual([pos(2, 3)]);
    // a later write at the same position is the one relied on
    const again = priorMarks(
      [...chain, part([markAction(w(3), w(4), 5n, 1), entry(4)]), part([entry(4)], false)],
      3,
    );
    expect(again.guarded).toMatchObject([
      { part: 2, revision: 6n, strength: 1 },
      { part: 0, position: pos(2, 3) },
    ]);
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

describe("priorStands: the mark still shows its folder", () => {
  it("BOUND and naming that child; a pin or another revision that still shows it is not a move", () => {
    expect(priorStands(mark, stands)).toBe(true);
    expect(priorStands(mark, { ...stands, strength: 1, revision: 6n })).toBe(true); // pinned elsewhere since
    expect(priorStands(mark, { ...stands, revision: 7n })).toBe(true); // released and marked again: it shows
    expect(priorStands(mark, { ...stands, state: 3, revision: 6n })).toBe(false); // released by a tidy-up
    expect(priorStands(mark, { ...stands, state: 2, revision: 6n })).toBe(false); // "not this"
    expect(priorStands(mark, { ...stands, state: 0, revision: 0n })).toBe(false);
    expect(priorStands(mark, { ...stands, target: w(5) })).toBe(false);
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
    // another admission, or a pin since, is another snapshot: the kernel compares the whole head as read
    expect(priorGuard(me, [mark], [{ ...stands, admission: 43n }])[0]?.expected).not.toBe(
      headSnapshotHash(1, 5n, 42n, w(4)),
    );
  });
});

const mk = (k: number, p = 0): PriorMark => ({
  ...mark,
  part: p,
  position: w(0x900 + k),
  child: w(k),
});
const at = (k: number): PriorHeadRead => ({ ...stands, target: w(k) });
const head = (k: number, term: PartGuardHead["term"], principal: Hex = me): PartGuardHead => ({
  principal: principal as PrincipalId,
  position: w(0x500 + k),
  expected: w(1),
  term,
  action: 0,
});

describe("priorDecision: what the part is sent with", () => {
  const two = [mk(1, 1), mk(2, 0)];
  const read = [at(1), at(2)];
  it("refused, naming the mark, when one no longer shows its folder", () => {
    const x = priorDecision({
      me,
      all: two,
      guarded: two,
      heads: [at(1), { ...at(2), state: 3 }],
      own: [],
      room: 128,
      on: true,
    });
    expect(x).toEqual({ ok: false, moved: two[1], head: { ...at(2), state: 3 } });
  });

  it("guarded: the earlier parts' marks after the part's own heads, as read", () => {
    const own = [head(1, "written"), head(2, "oneWord")];
    const x = priorDecision({ me, all: two, guarded: two, heads: read, own, room: 128, on: true });
    expect(x).toEqual({
      ok: true,
      guard: [...own, ...priorGuard(me, two, read)],
      prior: priorGuard(me, two, read),
      dropped: [],
      unguarded: [],
    });
  });

  it("not guarding, or another principal's grid: the read is the check, and what it could not guard is named", () => {
    const off = priorDecision({
      me,
      all: two,
      guarded: two,
      heads: read,
      own: [],
      room: 128,
      on: false,
    });
    expect(off).toMatchObject({
      ok: true,
      guard: [],
      prior: [],
      unguarded: two.map((m) => m.position),
    });
    const other = [head(1, "written", w(0xb2))];
    const theirs = priorDecision({
      me,
      all: two,
      guarded: two,
      heads: read,
      own: other,
      room: 128,
      on: true,
    });
    expect(theirs).toMatchObject({
      ok: true,
      guard: other,
      prior: [],
      unguarded: two.map((m) => m.position),
    });
  });

  it("room: the earlier parts' marks before the part's decision heads; with none left, named unguarded", () => {
    const own = [head(1, "written"), head(2, "oneWord"), head(3, "twoWords")];
    // room 4: the write, both marks, and the decision head nearest the data (last)
    const some = priorDecision({ me, all: two, guarded: two, heads: read, own, room: 4, on: true });
    expect(some).toMatchObject({ ok: true, dropped: [w(0x502)], unguarded: [] });
    if (!some.ok) throw new Error("refused");
    expect(some.guard.map((h) => h.position)).toEqual([w(0x501), w(0x503), w(0x901), w(0x902)]);
    // room 2: the write and one mark; every decision head and the other mark left out
    const none = priorDecision({ me, all: two, guarded: two, heads: read, own, room: 2, on: true });
    expect(none).toMatchObject({
      ok: true,
      prior: priorGuard(me, [mk(1, 1)], [at(1)]),
      dropped: [w(0x502), w(0x503)],
      unguarded: [w(0x902)],
    });
    // a position the part already guards is not named twice
    const dup = priorDecision({
      me,
      all: two,
      guarded: two,
      heads: read,
      own: [{ ...head(9, "twoWords"), position: w(0x901) }],
      room: 128,
      on: true,
    });
    expect(dup).toMatchObject({ prior: priorGuard(me, [mk(2, 0)], [at(2)]), unguarded: [] });
  });
});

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
const shape = (written: number, twoWords: number, positions: number): GuardShape => ({
  principals: 1,
  positions,
  written,
  writtenUnread: 0,
  twoWords,
  oneWord: 0,
});
const cost = (t: GuardTerms, s: GuardShape) => guardCost(t, s) + 16 * guardBytes(s);

describe("priorGas: what the heads sent change the part's model gas by", () => {
  const prior = priorGuard(me, [mark], [stands]);
  const own = [head(1, "written")];
  it("the guard sent less the guard priced (its own heads and the stand-ins), calldata included", () => {
    expect(priorGas(terms, own, 0, [...own, ...prior])).toBe(
      cost(terms, shape(1, 1, 2)) - cost(terms, shape(1, 0, 1)),
    );
    // a part with no guard of its own pays the whole guard
    expect(priorGas(terms, [], 0, prior)).toBe(cost(terms, shape(0, 1, 1)));
    // priced with one stand-in, sent with one: nothing moves; sent with none: the stand-in is taken off
    expect(priorGas(terms, own, 1, [...own, ...prior])).toBe(0);
    expect(priorGas(terms, own, 1, own)).toBe(
      cost(terms, shape(1, 0, 1)) - cost(terms, shape(1, 1, 2)),
    );
    expect(priorGas(terms, own, 0, own)).toBe(0);
    expect(priorGas(undefined, own, 0, [...own, ...prior])).toBe(0);
    expect(reservedHeads(own, 2).map((h) => h.term)).toEqual(["twoWords", "twoWords"]);
  });
});

const chainFacts = (hardfork: string, feeSchedule: string): ChainFacts => ({
  target: null,
  pair: null,
  hardfork,
  feeSchedule,
  txGasCap: 16_777_216n,
  blockGasLimit: 60_000_000n,
});
const dep = (c: ChainFacts) => ({ chain: c }) as unknown as DeploymentInfo;
const seqPart = (o: Partial<SequencePart>): SequencePart =>
  ({
    actions: [entry(4)],
    bodies: [],
    effects: [],
    gas: 100_000,
    total: 200_000,
    ...o,
  }) as SequencePart;

describe("withPrior: the part's input as sent", () => {
  const prior = priorGuard(me, [mark], [stands]);
  const own = [head(1, "written")];
  it("gas moves by the execution terms, total by the whole gas's terms (amsterdam: the fixed term is ~88k more)", () => {
    const d = dep(chainFacts("amsterdam", "amsterdam"));
    const plan = gasPlanFor(d);
    if (!plan.ok || !plan.model.total?.guard || !plan.model.guard)
      throw new Error("no amsterdam model");
    const x = plan.model.guard;
    const t = plan.model.total.guard;
    expect(t.guardFixed - x.guardFixed).toBeGreaterThan(80_000);
    // a part with no guard of its own: the added heads bring the fixed term
    const sent = withPrior(d, seqPart({}), prior);
    expect(sent.guard).toEqual(prior);
    expect(sent.gas).toBe(Math.round(100_000 + priorGas(x, [], 0, prior)));
    expect(sent.total).toBe(Math.round(200_000 + priorGas(t, [], 0, prior)));
    expect((sent.total as number) - 200_000 - ((sent.gas as number) - 100_000)).toBe(
      t.guardFixed - x.guardFixed,
    );
    // beside its own heads: each figure by its own terms
    const beside = withPrior(d, seqPart({ guard: own }), [...own, ...prior]);
    expect(beside.guard).toEqual([...own, ...prior]);
    expect(beside.total).toBe(Math.round(200_000 + priorGas(t, own, 0, [...own, ...prior])));
  });

  it("priced with stand-ins: sent with as many, the gas stands; with fewer, it comes down", () => {
    const d = dep(chainFacts("osaka", "prague"));
    const p = seqPart({ guard: own, priorHeads: 1 });
    expect(withPrior(d, p, [...own, ...prior])).toMatchObject({ gas: 100_000, total: 200_000 });
    expect(withPrior(d, p, own).gas).toBeLessThan(100_000);
    // nothing priced and nothing added: the input unchanged
    expect(withPrior(d, seqPart({ guard: own }), own)).toEqual({
      actions: [entry(4)],
      bodies: [],
      effects: [],
      gas: 100_000,
      total: 200_000,
      guard: own,
    });
  });
});

describe("reservePriorHeads: a planner prices the heads its later parts add", () => {
  const plan = gasPlanFor(dep(chainFacts("osaka", "prague")));
  if (!plan.ok) throw new Error("no model");
  const o = { model: plan.model, budget: 16_000_000, limits: GAS_PLANNING.limits };
  const planned = (a: ActionData): PlannedAction => ({ action: a }) as PlannedAction;
  it("the walk's parts carry none; a data part carries one per earlier part that marked; a second pass replaces", () => {
    const base = [
      { actions: head0.map(planned), gas: 1_000, rule: { E: 1_000, V: 1_000 } },
      {
        actions: [planned(markAction(w(3), w(4), 0n, 0))],
        gas: 1_000,
        rule: { E: 1_000, V: 1_000 },
      },
      { actions: [planned(entry(4))], gas: 1_000, rule: { E: 1_000, V: 1_000 } },
    ] as unknown as Parameters<typeof reservePriorHeads>[0];
    const once = reservePriorHeads(base, o as never);
    expect(once.map((p) => p.priorHeads ?? 0)).toEqual([0, 1, 2]);
    const added = priorGas(plan.model.guard, [], 0, reservedHeads([], 2));
    expect(once[2]?.gas).toBe(1_000 + Math.ceil(added));
    expect(reservePriorHeads(once, o as never)).toEqual(once);
  });
});
