// SPDX-License-Identifier: MIT
// The cascade's step logic (folder-marks.md §7.5), pure: which walk marks a publication takes back, and where it stops.
import { describe, expect, it } from "vitest";
import type { PlannedAction } from "../src/actions/split.ts";
import type { Hex } from "../src/core/hex.ts";
import { ACTION, PURPOSES } from "../src/generated/constants.ts";
import { positionKey } from "../src/protocol/keys.ts";
import {
  type CascadeLevel,
  type CascadePlan,
  cascadeSteps,
  markStop,
  publicationDelta,
  publicationOwn,
  withCascade,
} from "../src/tags/cascade.ts";
import { ROOT_PLACE, SUBFOLDER } from "../src/tags/subfolders.ts";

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
    const r = cascadeSteps([a, b, c], { starts: [C], delta: new Map([[C, { entries: -1 }]]) });
    expect(r.releases).toEqual([C, B, A]);
    expect(r.stops).toEqual([{ id: ROOT_PLACE, why: "ROOT" }]);
  });

  it("stops at the first level with data, counting this publication's own removals", () => {
    const b2 = { ...b, live: { entries: 1n, tags: 0n, marks: 1n } };
    expect(
      cascadeSteps([a, b2, c], { starts: [C], delta: new Map([[C, { entries: -1 }]]) }),
    ).toEqual({
      releases: [C],
      stops: [{ id: B, why: "DATA" }],
      continues: [],
    });
    // The same entry at /a/b removed too: /a/b is empty after the publication.
    expect(
      cascadeSteps([a, b2, c], {
        starts: [C, B],
        delta: new Map([
          [C, { entries: -1 }],
          [B, { entries: -1 }],
        ]),
      }).releases,
    ).toEqual([C, B, A]);
  });

  it("nothing removed at a place with data: no release", () => {
    expect(cascadeSteps([a, b, c], { starts: [C] })).toEqual({
      releases: [],
      stops: [{ id: C, why: "DATA" }],
      continues: [],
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
      cascadeSteps([a, u, c], { starts: [C], delta: new Map([[C, { entries: -1 }]]) }),
    ).toEqual({ releases: [C], stops: [{ id: B, why: "COUNT_UNKNOWN" }], continues: [] });
    // Fewer live marks than this plan releases (an unpin under a count that says none): unknown, never released.
    const a0 = { ...a, live: { entries: 0n, tags: 0n, marks: 0n } };
    expect(cascadeSteps([a0], { starts: [A], delta: new Map([[A, { marks: -1 }]]) })).toEqual({
      releases: [],
      stops: [{ id: A, why: "COUNT_UNKNOWN" }],
      continues: [],
    });
    expect(cascadeSteps([a0], { starts: [A], delta: new Map([[A, { tags: -1 }]]) }).stops).toEqual([
      { id: A, why: "COUNT_UNKNOWN" },
    ]);
    // Fewer live entries than this plan removes contradicts its own reads: treated as unknown.
    const lie = { ...c, live: { entries: 0n, tags: 0n, marks: 0n } };
    expect(
      cascadeSteps([a, b, lie], { starts: [C], delta: new Map([[C, { entries: -1 }]]) }).stops,
    ).toEqual([{ id: C, why: "COUNT_UNKNOWN" }]);
  });

  it("stops at a pin, another number, a hide, a release, a never-set head, a yes for another target", () => {
    const at = (head: CascadeLevel["head"]) =>
      cascadeSteps([a, { ...b, head }, c], {
        starts: [C],
        delta: new Map([[C, { entries: -1 }]]),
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

  it("what the publication adds counts as data: an entry placed at a level stops it there (DATA)", () => {
    // The only file moves from /a/b/c to /a: -1 at c, +1 at a.
    expect(
      cascadeSteps([a, b, c], {
        starts: [C],
        delta: new Map([
          [C, { entries: -1 }],
          [A, { entries: 1 }],
        ]),
      }),
    ).toEqual({ releases: [C, B], stops: [{ id: A, why: "DATA" }], continues: [] });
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
      delta: new Map([
        [C, { entries: -1 }],
        [D, { entries: -1 }],
      ]),
    };
    expect(cascadeSteps([a, b2, c, d], own).releases).toEqual([C, D, B, A]);
    expect(cascadeSteps([d, c, b2, a], { ...own, starts: [D, C] }).releases).toEqual([D, C, B, A]);
    // Only one emptied: /a/b keeps the other mark.
    expect(
      cascadeSteps([a, b2, c, d], { starts: [C], delta: new Map([[C, { entries: -1 }]]) }),
    ).toEqual({ releases: [C], stops: [{ id: B, why: "DATA" }], continues: [] });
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
      continues: [],
    });
    // Unpin of /a/b with /a otherwise empty: the start is /a, the removed mark is /a/b's.
    expect(
      cascadeSteps([a], { starts: [A], delta: new Map([[A, { marks: -1 }]]) }).releases,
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
    review: {
      releases: [],
      stops: [],
      continues: [],
      remaining: { releases: 0, steps: 0 },
      unguarded: [],
    },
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

describe("the cascade's releases in one publication: the deepest that fit in the group, the rest continue later", () => {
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
  const own = { starts: [D], delta: new Map([[D, { entries: -1 }]]) };
  const W = (b: string) => `0x${b.repeat(32)}` as Hex;
  const rel = (role: Hex): PlannedAction =>
    ({
      action: { kind: 3, purpose: W("aa"), subject: W("bb"), role, expectedRevision: 1n },
      body: "0x",
    }) as never;
  const headAt = (position: Hex) => ({
    principal: W("01"),
    position,
    expected: W("02"),
    term: "twoWords" as never,
  });
  /** The cascade as a plan (at most `max` releases); a stop's decision head at position `<id>`. */
  const planOf = (levels: CascadeLevel[], max = Number.POSITIVE_INFINITY): CascadePlan => {
    const s = cascadeSteps(levels, own, true, max);
    const byId = new Map(levels.map((l) => [l.id, l]));
    const heads = s.stops.filter((x) => x.why === "PINNED");
    return {
      actions: s.releases.map(rel),
      decisions: heads.map((x) => headAt(x.id)),
      decided: heads.map((x) => ({ words: byId.get(x.id)?.words ?? [], id: x.id, position: x.id })),
      review: {
        releases: [],
        stops: [],
        continues: s.continues.map((id) => ({ words: byId.get(id)?.words ?? [], id })),
        remaining: { releases: 0, steps: 0 },
        unguarded: [],
      },
      snapshots: new Map(),
      fewer: (m) => planOf(levels, m),
    };
  };
  const continuing = (r: { review: { continues: readonly { id: Hex }[] } }) =>
    r.review.continues.map((x) => x.id);

  it("cascadeSteps past maxReleases: the next level is left to continue, its parent never reached", () => {
    expect(cascadeSteps(chain, own, true, 2)).toEqual({
      releases: [D, C],
      stops: [],
      continues: [B],
    });
    expect(cascadeSteps(chain, own, true, 0)).toEqual({ releases: [], stops: [], continues: [D] });
    expect(cascadeSteps(chain, own).continues).toEqual([]);
  });

  it("what fits rides in the group (deepest first); the rest is named to continue, never stored", () => {
    const fits = (g: readonly PlannedAction[]) => g.length <= 3;
    const r = withCascade([rel(W("c0"))], planOf(chain), 1, { positions: 128, fits });
    expect(r.actions.map((a) => [a.action.role, a.group])).toEqual([
      [W("c0"), 1],
      [D, 1],
      [C, 1],
    ]);
    expect(continuing(r)).toEqual([B]);
    expect(r.plan.review.continues).toEqual(r.review.continues);
    // Everything fits: nothing continues.
    expect(continuing(withCascade([rel(W("c0"))], planOf(chain), 1, { positions: 128 }))).toEqual(
      [],
    );
    // The read set's positions cut the same way (each release writes one head): room 2 = the removal and one.
    const p = withCascade([rel(W("c0"))], planOf(chain), 1, { positions: 2 });
    expect(p.actions.map((a) => a.action.role)).toEqual([W("c0"), D]);
    expect(continuing(p)).toEqual([C]);
    // Nothing fits beside the removal: the removal alone, the cascade continues from d; never dropped.
    const none = withCascade([rel(W("c0"))], planOf(chain), 1, {
      positions: 128,
      fits: (g) => g.length <= 1,
    });
    expect(none.actions.map((a) => a.action.role)).toEqual([W("c0")]);
    expect(continuing(none)).toEqual([D]);
  });

  it("a stop the cut never reaches carries no decision head; one it reaches rides on the group's final action", () => {
    // a pinned: the whole cascade releases d, c, b and stops at a.
    const pinned = chain.map((l) => (l.id === A ? { ...l, head: { ...l.head, strength: 1 } } : l));
    const cut = withCascade([rel(W("c0"))], planOf(pinned), 1, {
      positions: 128,
      fits: (g) => g.length <= 2,
    });
    expect(cut.actions.map((a) => a.action.role)).toEqual([W("c0"), D]);
    expect(continuing(cut)).toEqual([C]);
    expect(cut.actions.flatMap((a) => a.guard ?? [])).toEqual([]);
    expect(cut.review.unguarded).toEqual([]);
    // All in the group: the head rides on its final action.
    const all = withCascade([rel(W("c0"))], planOf(pinned), 1, { positions: 128 });
    expect(continuing(all)).toEqual([]);
    expect(all.actions.at(-1)?.guard?.map((g) => g.position)).toEqual([A]);
  });

  it("the decision heads never push a release out: they are cut first (named unguarded), the releases kept", () => {
    const pinned = chain.map((l) => (l.id === A ? { ...l, head: { ...l.head, strength: 1 } } : l));
    // Room for the removal and three releases, not a fourth position for a's head.
    const r = withCascade([rel(W("c0"))], planOf(pinned), 1, { positions: 4 });
    expect(r.actions.map((a) => a.action.role)).toEqual([W("c0"), D, C, B]);
    expect(continuing(r)).toEqual([]);
    expect(r.review.unguarded.map((u) => u.id)).toEqual([A]);
  });
});

describe("publicationDelta: what a publication adds and takes away, by place (the contracts' count)", () => {
  const X = `0x${"aa".repeat(32)}` as Hex;
  const Y = `0x${"bb".repeat(32)}` as Hex;
  const r1 = `0x${"01".repeat(32)}` as Hex;
  const r2 = `0x${"02".repeat(32)}` as Hex;
  const act = (kind: number, purpose: Hex, subject: Hex, role: Hex) => ({
    kind,
    purpose,
    subject,
    role,
  });
  const yesAt = (...ps: Hex[]) => {
    const yes = new Set(ps.map((p) => p.toLowerCase()));
    return (p: Hex) => yes.has(p.toLowerCase());
  };
  const pos = (purpose: Hex, subject: Hex, role: Hex) => positionKey(purpose, subject, role);

  it("+1 for a BIND where the head is not a yes, -1 for a RELEASE or UNBIND of a yes, 0 otherwise", () => {
    const d = publicationDelta(
      [
        act(ACTION.BIND, PURPOSES.folder, X, r1), // a new entry: +1
        act(ACTION.BIND, PURPOSES.folder, X, r2), // a re-bind of a yes (a new target or number): 0
        act(ACTION.RELEASE, PURPOSES.tag, X, r1), // a tag taken back: -1
        act(ACTION.UNBIND, PURPOSES.tag, X, r2), // a "not this" where there was no yes: 0
        act(ACTION.BIND, SUBFOLDER, Y, X), // a walk mark of X in Y: +1 at Y
        act(ACTION.BIND, `0x${"cc".repeat(32)}` as Hex, X, r1), // another purpose: not counted
      ],
      yesAt(pos(PURPOSES.folder, X, r2), pos(PURPOSES.tag, X, r1)),
    );
    expect(d.get(X.toLowerCase() as Hex)).toEqual({ entries: 1, tags: -1 });
    expect(d.get(Y.toLowerCase() as Hex)).toEqual({ marks: 1 });
  });

  it("'before it' is what an earlier action of the same publication left at the position", () => {
    // At X: released then bound again in one publication, -1 then +1. At Y: bound twice, +1 then 0.
    const d = publicationDelta(
      [
        act(ACTION.RELEASE, PURPOSES.folder, X, r1),
        act(ACTION.BIND, PURPOSES.folder, X, r1),
        act(ACTION.BIND, PURPOSES.folder, Y, r2),
        act(ACTION.BIND, PURPOSES.folder, Y, r2),
      ],
      yesAt(pos(PURPOSES.folder, X, r1)),
    );
    expect(d.get(X.toLowerCase() as Hex)).toEqual({ entries: 0 });
    expect(d.get(Y.toLowerCase() as Hex)).toEqual({ entries: 1 });
  });

  it("a mark the publication itself states stops the cascade there (STATED): the same publication pins /e/g", () => {
    // /e/g emptied (its last file removed) while the same publication pins it: g is not released.
    const lg = level({
      id: B,
      parent: A,
      words: ["e", "g"],
      live: { entries: 1n, tags: 0n, marks: 0n },
    });
    const le = level({
      id: A,
      parent: ROOT_PLACE,
      words: ["e"],
      live: { entries: 0n, tags: 0n, marks: 1n },
    });
    const pin = { ...act(ACTION.BIND, SUBFOLDER, A, B) };
    const own = publicationOwn([act(ACTION.RELEASE, PURPOSES.folder, B, r1), pin], (p) =>
      [pos(PURPOSES.folder, B, r1), pos(SUBFOLDER, A, B)].some(
        (q) => q.toLowerCase() === p.toLowerCase(),
      ),
    );
    expect(own.stated).toEqual(new Set([pos(SUBFOLDER, A, B).toLowerCase()]));
    expect(cascadeSteps([le, lg], { starts: [B], ...own })).toEqual({
      releases: [],
      stops: [{ id: B, why: "STATED" }],
      continues: [],
    });
    // Without the pin in the publication: released, then /e too.
    expect(
      cascadeSteps([le, lg], { starts: [B], delta: new Map([[B, { entries: -1 }]]) }).releases,
    ).toEqual([B, A]);
  });

  it("the contracts' failing case: the only file moves /a/b to /a/x; /a stays (the new mark (a, x) counts)", () => {
    const [a0, b0, x0] = [A, B, C];
    const d = publicationDelta(
      [
        act(ACTION.BIND, SUBFOLDER, a0, x0), // the walk marks /a/x
        act(ACTION.RELEASE, PURPOSES.folder, b0, r1),
        act(ACTION.BIND, PURPOSES.folder, x0, r1),
      ],
      yesAt(pos(PURPOSES.folder, b0, r1)),
    );
    const la = level({
      id: a0,
      parent: ROOT_PLACE,
      words: ["a"],
      live: { entries: 0n, tags: 0n, marks: 1n },
    });
    const lb = level({
      id: b0,
      parent: a0,
      words: ["a", "b"],
      live: { entries: 1n, tags: 0n, marks: 0n },
    });
    expect(cascadeSteps([la, lb], { starts: [b0], delta: d })).toEqual({
      releases: [b0],
      stops: [{ id: a0, why: "DATA" }],
      continues: [],
    });
  });

  it("a tag at X in the same publication that removes X's last file: X stays (TAG +1)", () => {
    const d = publicationDelta(
      [act(ACTION.RELEASE, PURPOSES.folder, B, r1), act(ACTION.BIND, PURPOSES.tag, B, r2)],
      yesAt(pos(PURPOSES.folder, B, r1)),
    );
    const la = level({
      id: A,
      parent: ROOT_PLACE,
      words: ["a"],
      live: { entries: 0n, tags: 0n, marks: 1n },
    });
    const lb = level({
      id: B,
      parent: A,
      words: ["a", "b"],
      live: { entries: 1n, tags: 0n, marks: 0n },
    });
    expect(cascadeSteps([la, lb], { starts: [B], delta: d })).toEqual({
      releases: [],
      stops: [{ id: B, why: "DATA" }],
      continues: [],
    });
  });

  it("past the bound, the next level reached is not examined: it is where the next step starts", () => {
    // /a holds data, but the bound is reached at /a/b: /a is `continues`, not a stop.
    const la = level({
      id: A,
      parent: ROOT_PLACE,
      words: ["a"],
      live: { entries: 1n, tags: 0n, marks: 1n },
    });
    const lb = level({
      id: B,
      parent: A,
      words: ["a", "b"],
      live: { entries: 1n, tags: 0n, marks: 0n },
    });
    expect(
      cascadeSteps([la, lb], { starts: [B], delta: new Map([[B, { entries: -1 }]]) }, true, 1),
    ).toEqual({ releases: [B], stops: [], continues: [A] });
  });
});
