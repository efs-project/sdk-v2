// SPDX-License-Identifier: MIT
// The cascade's step logic (folder-marks.md §7.5), pure: which walk marks a publication takes back, and where it stops.
import { describe, expect, it } from "vitest";
import type { PlannedAction } from "../src/actions/split.ts";
import type { Hex } from "../src/core/hex.ts";
import { positionKey } from "../src/protocol/keys.ts";
import {
  type CascadeLevel,
  type CascadePlan,
  cascadeSteps,
  markStop,
  withCascade,
} from "../src/tags/cascade.ts";
import { ROOT_PLACE } from "../src/tags/subfolders.ts";

const id = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hex;
const A = id(1);
const B = id(2);
const C = id(3);
const D = id(4);
type L = Partial<CascadeLevel> & { id: Hex; parent: Hex; words: string[] };
const yes0 = (child: Hex) => ({ state: 1, strength: 0, target: child, targetKind: 1 });
const level = (x: L): CascadeLevel => ({
  live: { entries: 0n, tags: 0n, marks: 0n },
  head: yes0(x.id),
  ...x,
});
// /a/b/c, every level a walk mark (0); /a/b also holds /a/b/d's mark.
const a = level({
  id: A,
  parent: ROOT_PLACE,
  words: ["a"],
  live: { entries: 0n, tags: 0n, marks: 1n },
});
const b = level({
  id: B,
  parent: A,
  words: ["a", "b"],
  live: { entries: 0n, tags: 0n, marks: 1n },
});
const c = level({
  id: C,
  parent: B,
  words: ["a", "b", "c"],
  live: { entries: 1n, tags: 0n, marks: 0n },
});

describe("cascadeSteps", () => {
  it("removing the last entry releases every empty walk-marked level up to the root", () => {
    const r = cascadeSteps([a, b, c], { starts: [C], removed: new Map([[C, { entries: 1 }]]) });
    expect(r.releases).toEqual([C, B, A]);
    expect(r.stops).toEqual([{ id: ROOT_PLACE, why: "ROOT" }]);
  });

  it("stops at the first level with data, counting this publication's own removals", () => {
    const b2 = { ...b, live: { entries: 1n, tags: 0n, marks: 1n } };
    expect(
      cascadeSteps([a, b2, c], { starts: [C], removed: new Map([[C, { entries: 1 }]]) }),
    ).toEqual({
      releases: [C],
      stops: [{ id: B, why: "DATA" }],
    });
    // The same entry at /a/b removed too: /a/b is empty after the publication.
    expect(
      cascadeSteps([a, b2, c], {
        starts: [C, B],
        removed: new Map([
          [C, { entries: 1 }],
          [B, { entries: 1 }],
        ]),
      }).releases,
    ).toEqual([C, B, A]);
  });

  it("nothing removed at a place with data: no release", () => {
    expect(cascadeSteps([a, b, c], { starts: [C] })).toEqual({
      releases: [],
      stops: [{ id: C, why: "DATA" }],
    });
  });

  it("a tag is data (the switch); off, it is not", () => {
    const t = { ...c, live: { entries: 0n, tags: 1n, marks: 0n } };
    expect(cascadeSteps([a, b, t], { starts: [C] }).stops).toEqual([{ id: C, why: "DATA" }]);
    expect(cascadeSteps([a, b, t], { starts: [C] }, false).releases).toEqual([C, B, A]);
  });

  it("an unknown count stops it: never release on unknown", () => {
    const u = { ...b, live: { entries: 0n, tags: null, marks: 1n } };
    expect(
      cascadeSteps([a, u, c], { starts: [C], removed: new Map([[C, { entries: 1 }]]) }),
    ).toEqual({ releases: [C], stops: [{ id: B, why: "COUNT_UNKNOWN" }] });
    // Fewer live marks than this plan releases (an unpin under a count that says none): unknown, never released.
    const a0 = { ...a, live: { entries: 0n, tags: 0n, marks: 0n } };
    expect(cascadeSteps([a0], { starts: [A], removed: new Map([[A, { marks: 1 }]]) })).toEqual({
      releases: [],
      stops: [{ id: A, why: "COUNT_UNKNOWN" }],
    });
    expect(cascadeSteps([a0], { starts: [A], removed: new Map([[A, { tags: 1 }]]) }).stops).toEqual(
      [{ id: A, why: "COUNT_UNKNOWN" }],
    );
    // Fewer live entries than this plan removes contradicts its own reads: treated as unknown.
    const lie = { ...c, live: { entries: 0n, tags: 0n, marks: 0n } };
    expect(
      cascadeSteps([a, b, lie], { starts: [C], removed: new Map([[C, { entries: 1 }]]) }).stops,
    ).toEqual([{ id: C, why: "COUNT_UNKNOWN" }]);
  });

  it("stops at a pin, another number, a hide, a release, a never-set head, a yes for another target", () => {
    const at = (head: CascadeLevel["head"]) =>
      cascadeSteps([a, { ...b, head }, c], {
        starts: [C],
        removed: new Map([[C, { entries: 1 }]]),
      });
    expect(at({ ...yes0(B), strength: 1 }).stops).toEqual([{ id: B, why: "PINNED" }]);
    expect(at({ ...yes0(B), strength: 3 }).stops).toEqual([{ id: B, why: "PINNED" }]);
    expect(at({ ...yes0(B), strength: 2 }).stops).toEqual([{ id: B, why: "OTHER_NUMBER" }]);
    expect(at({ ...yes0(B), state: 2 }).stops).toEqual([{ id: B, why: "HIDDEN" }]);
    expect(at({ ...yes0(B), state: 3 }).stops).toEqual([{ id: B, why: "RELEASED" }]);
    expect(at({ ...yes0(B), state: 0 }).stops).toEqual([{ id: B, why: "NEVER_MARKED" }]);
    expect(at({ ...yes0(B), state: 4 }).stops).toEqual([{ id: B, why: "UNKNOWN_STATE" }]);
    expect(at(yes0(D)).stops).toEqual([{ id: B, why: "NOT_A_MARK" }]);
    expect(at({ ...yes0(B), targetKind: 2 }).stops).toEqual([{ id: B, why: "NOT_A_MARK" }]);
    // Each released the level below it first.
    expect(at({ ...yes0(B), strength: 1 }).releases).toEqual([C]);
  });

  it("a place this publication puts data at (or below) stops it", () => {
    expect(
      cascadeSteps([a, b, c], {
        starts: [C],
        removed: new Map([[C, { entries: 1 }]]),
        placed: new Set([A]),
      }),
    ).toEqual({ releases: [C, B], stops: [{ id: A, why: "DATA_PLACED" }] });
  });

  it("sibling chains are decided once at a shared parent, whatever the input order", () => {
    // /a/b/c and /a/b/d both emptied: /a/b holds both marks.
    const b2 = { ...b, live: { entries: 0n, tags: 0n, marks: 2n } };
    const d = level({
      id: D,
      parent: B,
      words: ["a", "b", "d"],
      live: { entries: 1n, tags: 0n, marks: 0n },
    });
    const own = {
      starts: [C, D],
      removed: new Map([
        [C, { entries: 1 }],
        [D, { entries: 1 }],
      ]),
    };
    expect(cascadeSteps([a, b2, c, d], own).releases).toEqual([C, D, B, A]);
    expect(cascadeSteps([d, c, b2, a], { ...own, starts: [D, C] }).releases).toEqual([D, C, B, A]);
    // Only one emptied: /a/b keeps the other mark.
    expect(
      cascadeSteps([a, b2, c, d], { starts: [C], removed: new Map([[C, { entries: 1 }]]) }),
    ).toEqual({ releases: [C], stops: [{ id: B, why: "DATA" }] });
  });

  it("a level not reached is not decided (a stale mark above an untouched place stays)", () => {
    // Start at /a/b/c with data left: nothing above is visited, even an empty walk-marked /a.
    const a0 = { ...a, live: { entries: 0n, tags: 0n, marks: 0n } };
    expect(cascadeSteps([a0, b, c], { starts: [C] }).stops).toEqual([{ id: C, why: "DATA" }]);
  });

  it("a start at the root, or a removed mark at the root's own level, stops at the root", () => {
    expect(cascadeSteps([], { starts: [ROOT_PLACE] })).toEqual({
      releases: [],
      stops: [{ id: ROOT_PLACE, why: "ROOT" }],
    });
    // Unpin of /a/b with /a otherwise empty: the start is /a, the removed mark is /a/b's.
    expect(
      cascadeSteps([a], { starts: [A], removed: new Map([[A, { marks: 1 }]]) }).releases,
    ).toEqual([A]);
  });

  it("markStop: only a yes of number 0 for the place itself is the walk's to release", () => {
    expect(markStop({ id: C, head: yes0(C) })).toBeNull();
    expect(
      markStop({ id: C, head: { ...yes0(C), target: C.toUpperCase().replace("0X", "0x") as Hex } }),
    ).toBeNull();
  });
});

describe("withCascade: the decision heads share the publication's read-set room", () => {
  const W = (b: string) => `0x${b.repeat(32)}` as Hex;
  const head = (position: Hex) => ({
    principal: W("01"),
    position,
    expected: W("02"),
    term: "twoWords" as never,
  });
  // A release; `guarded`: it carries its own written head's guard already (else a planner adds it later).
  const at = (role: Hex) => positionKey(W("aa"), W("bb"), role).toLowerCase() as Hex;
  const act = (role: Hex, guarded = true): PlannedAction =>
    ({
      action: { kind: 3, purpose: W("aa"), subject: W("bb"), role, expectedRevision: 1n },
      body: "0x",
      ...(guarded ? { guard: [head(at(role))] } : {}),
    }) as never;
  // Two stops: a shallow one (1 word) and a deep one (3 words).
  const plan: CascadePlan = {
    actions: [act(W("c1"))],
    decisions: [head(W("e1")), head(W("e3"))],
    decided: [
      { words: ["a"], id: W("f1"), position: W("e1") },
      { words: ["a", "b", "c"], id: W("f3"), position: W("e3") },
    ],
    review: { releases: [], stops: [], unguarded: [] },
    snapshots: new Map(),
  };

  it("all fit: every decision head rides on the group's final action, none unguarded", () => {
    const r = withCascade([act(W("c0"))], plan, 1, { positions: 128 });
    expect(r.actions.at(-1)?.guard?.map((g) => g.position)).toEqual([
      at(W("c1")),
      W("e1"),
      W("e3"),
    ]);
    expect(r.review.unguarded).toEqual([]);
  });

  it("no room for both: the deepest (nearest the data) is kept, the other named unguarded; never a refusal", () => {
    // room 3: the group writes two heads (c0's, c1's), so one decision head fits. A head written but not yet guarded
    // (the planner guards it later) counts the same.
    const r = withCascade([act(W("c0"), false)], plan, 1, { positions: 3 });
    expect(r.actions.at(-1)?.guard?.map((g) => g.position)).toEqual([at(W("c1")), W("e3")]);
    expect(r.review.unguarded).toEqual([{ words: ["a"], id: W("f1"), position: W("e1") }]);
    // No room at all: both unguarded, the actions unchanged.
    const none = withCascade([act(W("c0"))], plan, 1, { positions: 2 });
    expect(none.actions.at(-1)?.guard?.map((g) => g.position)).toEqual([at(W("c1"))]);
    expect(none.review.unguarded.map((u) => u.position)).toEqual([W("e1"), W("e3")]);
  });
});

describe("the cascade's releases in one publication: the deepest ride, never a refusal for depth", () => {
  // /a/b/c/d, every level a walk mark (0) and nothing else: removing d's last entry releases d, c, b, a.
  const chain = [
    level({ id: A, parent: ROOT_PLACE, words: ["a"], live: { entries: 0n, tags: 0n, marks: 1n } }),
    level({ id: B, parent: A, words: ["a", "b"], live: { entries: 0n, tags: 0n, marks: 1n } }),
    level({ id: C, parent: B, words: ["a", "b", "c"], live: { entries: 0n, tags: 0n, marks: 1n } }),
    level({
      id: D,
      parent: C,
      words: ["a", "b", "c", "d"],
      live: { entries: 1n, tags: 0n, marks: 0n },
    }),
  ];
  const own = { starts: [D], removed: new Map([[D, { entries: 1 }]]) };
  const live1 = { ...own, removed: new Map() };

  it("cascadeSteps with maxReleases: the first n releases, the next level TRUNCATED, nothing above it visited", () => {
    expect(cascadeSteps(chain, own).releases).toEqual([D, C, B, A]);
    expect(cascadeSteps(chain, own, true, 2)).toEqual({
      releases: [D, C],
      stops: [{ id: B, why: "TRUNCATED" }],
    });
    expect(cascadeSteps(chain, own, true, 0)).toEqual({
      releases: [],
      stops: [{ id: D, why: "TRUNCATED" }],
    });
    // A stop before the cut is still its own stop, never TRUNCATED.
    expect(cascadeSteps(chain, live1, true, 0).stops).toEqual([{ id: D, why: "DATA" }]);
  });

  it("two chains under one parent, cut between them: the parent still counts the kept-back mark (DATA), never released over it", () => {
    // /a/b and /a/c, both emptied: deepest first is b then c (input order within a depth).
    const a2 = level({
      id: A,
      parent: ROOT_PLACE,
      words: ["a"],
      live: { entries: 0n, tags: 0n, marks: 2n },
    });
    const b2 = level({ id: B, parent: A, words: ["a", "b"] });
    const c2 = level({ id: C, parent: A, words: ["a", "c"] });
    const both = {
      starts: [B, C],
      removed: new Map([
        [B, { entries: 1 }],
        [C, { entries: 1 }],
      ]),
    };
    const lv = [
      a2,
      { ...b2, live: { entries: 1n, tags: 0n, marks: 0n } },
      { ...c2, live: { entries: 1n, tags: 0n, marks: 0n } },
    ];
    expect(cascadeSteps(lv, both).releases).toEqual([B, C, A]);
    expect(cascadeSteps(lv, both, true, 1)).toEqual({
      releases: [B],
      stops: [
        { id: C, why: "TRUNCATED" },
        { id: A, why: "DATA" },
      ],
    });
  });

  it("withCascade: cuts the releases to what the group fits (fewer), the cut plan's review and written heads with them", () => {
    const W = (b: string) => `0x${b.repeat(32)}` as Hex;
    const rel = (role: Hex): PlannedAction =>
      ({
        action: { kind: 3, purpose: W("aa"), subject: W("bb"), role, expectedRevision: 1n },
        body: "0x",
      }) as never;
    const planOf = (n: number): CascadePlan => {
      const s = cascadeSteps(chain, own, true, n);
      return {
        actions: s.releases.map(rel),
        decisions: [],
        decided: [],
        review: {
          releases: s.releases.map((x) => ({ child: { words: [], id: x } }) as never),
          stops: s.stops.map((x) => ({ words: [], ...x })),
          unguarded: [],
        },
        snapshots: new Map(),
        fewer: planOf,
      };
    };
    // A group of at most 3 actions: the removal and the two deepest releases.
    const fits = (g: readonly PlannedAction[]) => g.length <= 3;
    const r = withCascade([rel(W("c0"))], planOf(Number.POSITIVE_INFINITY), 1, {
      positions: 128,
      fits,
    });
    expect(r.actions).toHaveLength(3);
    expect(r.actions.map((a) => a.action.role)).toEqual([W("c0"), D, C]);
    expect(r.actions.every((a) => a.group === 1)).toBe(true);
    expect(r.review.stops).toEqual([{ words: [], id: B, why: "TRUNCATED" }]);
    expect(r.plan.actions).toHaveLength(2);
    expect(r.plan.review).toBe(r.review);
    // The read set's positions cut the same way (each release writes one head): room 2 = the removal and one release.
    const p = withCascade([rel(W("c0"))], planOf(Number.POSITIVE_INFINITY), 1, { positions: 2 });
    expect(p.actions.map((a) => a.action.role)).toEqual([W("c0"), D]);
    // Nothing fits beside the removal: no release, the start TRUNCATED; the removal itself is never dropped.
    const none = withCascade([rel(W("c0"))], planOf(Number.POSITIVE_INFINITY), 1, {
      positions: 128,
      fits: (g) => g.length <= 1,
    });
    expect(none.actions.map((a) => a.action.role)).toEqual([W("c0")]);
    expect(none.review.stops).toEqual([{ words: [], id: D, why: "TRUNCATED" }]);
  });
});
