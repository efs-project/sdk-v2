// SPDX-License-Identifier: MIT
// The walk on save, its pure parts (tags/walk.ts; contracts folder-marks.md §7.1, §7.2): the chain's levels (the
// root's included, each once, top level down), the verdict per head, the marks and their prices, the decision heads a
// plan relied on (guarded, or listed unguarded), the walk-first split (§7.2 step 6) and the parts' stages.
import { describe, expect, it } from "vitest";
import { headSnapshotHash } from "../src/actions/guard.ts";
import { type GasModel, type PlannedAction, splitPublications } from "../src/actions/split.ts";
import { partStage } from "../src/actions/stage.ts";
import { ACTION, type ActionData } from "../src/actions/types.ts";
import { type Hex, type PrincipalId, ZERO_WORD } from "../src/core/hex.ts";
import type { GuardedHeadOf } from "../src/files/guardheads.ts";
import { GAS_SCHEDULES } from "../src/generated/gas.ts";
import { positionKey } from "../src/protocol/keys.ts";
import { markRow } from "../src/tags/marks.ts";
import { ROOT_PLACE, SUBFOLDER } from "../src/tags/subfolders.ts";
import { pathId, type TopicTypes } from "../src/tags/topics.ts";
import {
  carryDecisions,
  type FolderMarkHead,
  planWalk,
  splitWalkFirst,
  walkLevels,
  walkVerdict,
} from "../src/tags/walk.ts";

const t: TopicTypes = {
  word: `0x${"11".repeat(32)}` as Hex,
  path: `0x${"22".repeat(32)}` as Hex,
  text: "0x" as Hex,
};
const id = (w: readonly string[]) => (w.length ? pathId(t, w) : ROOT_PLACE).toLowerCase() as Hex;
const me = `0x${"0".repeat(24)}${"ab".repeat(20)}` as PrincipalId;
const RECORD = 1;
const head = (state: number, extra: Partial<FolderMarkHead> = {}): FolderMarkHead => ({
  state,
  revision: state === 0 ? 0n : 4n,
  admission: state === 0 ? 0n : 9n,
  strength: 0,
  target: ZERO_WORD,
  targetKind: state === 0 ? 0 : RECORD,
  ...extra,
});
const yes = (child: Hex, strength = 0) => head(1, { target: child, targetKind: RECORD, strength });

describe("walkLevels", () => {
  it("one path: every level of its chain, the root's first, ending at (parent(P), P)", () => {
    const ls = walkLevels(t, [["a", "b", "c"]]);
    expect(ls.map((l) => [l.parent, l.child, l.words.join("/")])).toEqual([
      [ROOT_PLACE.toLowerCase(), id(["a"]), "a"],
      [id(["a"]), id(["a", "b"]), "a/b"],
      [id(["a", "b"]), id(["a", "b", "c"]), "a/b/c"],
    ]);
    for (const l of ls)
      expect(l.position).toBe(positionKey(SUBFOLDER, l.parent, l.child).toLowerCase());
  });

  it("several paths: each level once, top level down (by depth, then first seen); an empty path adds none", () => {
    const ls = walkLevels(t, [["a", "b", "c"], [], ["a", "d"], ["x"], ["a", "b"]]);
    expect(ls.map((l) => l.words.join("/"))).toEqual(["a", "x", "a/b", "a/d", "a/b/c"]);
  });
});

describe("walkVerdict (§7.2 steps 2–4)", () => {
  const child = id(["a"]);
  it("never set or released: MARK; a yes for the child: YES, whatever its number; the author's not this: HIDDEN", () => {
    expect(walkVerdict({ child }, head(0))).toBe("MARK");
    expect(walkVerdict({ child }, head(3))).toBe("MARK");
    expect(walkVerdict({ child }, yes(child))).toBe("YES");
    expect(walkVerdict({ child }, yes(child, 3))).toBe("YES");
    expect(walkVerdict({ child }, head(2, { targetKind: 0 }))).toBe("HIDDEN");
  });

  it("a yes whose target is not the child, or not a record, is no mark of it: MARK", () => {
    expect(walkVerdict({ child }, yes(id(["b"])))).toBe("MARK");
    expect(walkVerdict({ child }, head(1, { target: child, targetKind: 2 }))).toBe("MARK");
  });

  it("a state above 3 is the planner's error here (readWalk stops the plan before)", () => {
    expect(() => walkVerdict({ child }, head(4))).toThrow(/unknown state/);
  });
});

describe("planWalk", () => {
  const ls = walkLevels(t, [["a", "b", "c", "d", "e"]]);
  // a: never set; a/b: yes; a/b/c: released (a yes before: restore); a/b/c/d: not this; a/b/c/d/e: a yes of another.
  const heads: FolderMarkHead[] = [
    head(0),
    yes(id(["a", "b"]), 1),
    head(3, { revision: 2n, targetKind: RECORD }),
    head(2, { revision: 1n, targetKind: 0 }),
    yes(id(["zz"]), 2),
  ];

  it("unguarded: marks of 0 at each head's revision, priced by markRow; relied-on levels listed", () => {
    const w = planWalk(me, ls, heads, null);
    expect(w.verdicts).toEqual(["MARK", "YES", "MARK", "HIDDEN", "MARK"]);
    expect(
      w.actions.map((a) => [a.action.kind, a.action.subject, a.action.role, a.action.target]),
    ).toEqual(
      [0, 2, 4].map((k) => [
        ACTION.BIND,
        (ls[k] as (typeof ls)[number]).parent,
        (ls[k] as (typeof ls)[number]).child,
        (ls[k] as (typeof ls)[number]).child,
      ]),
    );
    expect(
      w.actions.map((a) => [a.action.expectedRevision, BigInt(a.action.saltOrStrength)]),
    ).toEqual([
      [0n, 0n],
      [2n, 0n],
      [4n, 0n],
    ]);
    // The same rows planNewFolder prices with (folder-marks.json `pricing`).
    for (const [j, k] of [0, 2, 4].entries()) {
      const a = w.actions[j] as PlannedAction;
      const r = markRow(ACTION.BIND, heads[k] as FolderMarkHead);
      expect([a.bindRow, a.firstStatement]).toEqual([r.row, r.first]);
    }
    expect(w.actions.map((a) => a.bindRow)).toEqual([
      "bindPropertyFresh",
      "restoreProperty",
      "bindPropertyRebind",
    ]);
    expect(w.actions.every((a) => a.guard === undefined)).toBe(true);
    expect(
      w.marks.map((m) => [
        m.child.words.join("/"),
        m.parent.words.join("/"),
        m.before,
        m.after,
        m.first,
      ]),
    ).toEqual([
      ["a", "", null, 0, true],
      ["a/b/c", "a/b", null, 0, false],
      ["a/b/c/d/e", "a/b/c/d", 2, 0, false],
    ]);
    expect(w.hiddenAbove).toEqual([{ words: ["a", "b", "c", "d"], id: id(["a", "b", "c", "d"]) }]);
    expect(w.unguarded.map((x) => x.words.join("/"))).toEqual(["a/b", "a/b/c/d"]);
    expect(w.decisions).toEqual([]);
  });

  it("guarded: each mark guards the head it writes; each relied-on level is a decision head (read term)", () => {
    const snaps = new Map<Hex, GuardedHeadOf<FolderMarkHead>>(
      ls.map((l, k) => {
        const h = heads[k] as FolderMarkHead;
        const target = h.state === 1 ? h.target : ZERO_WORD;
        return [
          l.position,
          { expected: headSnapshotHash(h.state, h.revision, h.admission, target), target, head: h },
        ];
      }),
    );
    const w = planWalk(me, ls, heads, snaps);
    expect(w.unguarded).toEqual([]);
    expect(w.actions.map((a) => a.guard?.map((g) => [g.position, g.term]))).toEqual([
      [[(ls[0] as (typeof ls)[number]).position, "written"]],
      [[(ls[2] as (typeof ls)[number]).position, "written"]],
      [[(ls[4] as (typeof ls)[number]).position, "written"]],
    ]);
    expect(w.decisions.map((g) => [g.position, g.term, g.expected])).toEqual([
      [
        (ls[1] as (typeof ls)[number]).position,
        "twoWords",
        snaps.get((ls[1] as (typeof ls)[number]).position)?.expected,
      ],
      [
        (ls[3] as (typeof ls)[number]).position,
        "oneWord",
        snaps.get((ls[3] as (typeof ls)[number]).position)?.expected,
      ],
    ]);
    // a level not read for its guard is the planner's error
    expect(() => planWalk(me, ls, heads, new Map())).toThrow(/guard/);
  });

  it("every level already shown: nothing to write, nothing hidden", () => {
    const w = planWalk(
      me,
      ls.slice(0, 2),
      ls.slice(0, 2).map((l) => yes(l.child)),
      null,
    );
    expect([w.actions, w.marks, w.hiddenAbove]).toEqual([[], [], []]);
  });

  it("one head per level, or the planner's error", () => {
    expect(() => planWalk(me, ls, heads.slice(1), null)).toThrow(/one head per level/);
  });
});

describe("carryDecisions", () => {
  const a = (n: number): PlannedAction => ({
    action: { kind: ACTION.BIND, saltOrStrength: ZERO_WORD } as unknown as ActionData,
    body: "0x",
    guard: [
      {
        principal: me,
        position: `0x${String(n).repeat(64)}` as Hex,
        expected: ZERO_WORD,
        term: "written",
      },
    ],
  });
  const d = {
    principal: me,
    position: `0x${"9".repeat(64)}` as Hex,
    expected: ZERO_WORD,
    term: "oneWord" as const,
  };
  it("adds the decision heads after the carrier's own guard, and leaves the rest alone", () => {
    const xs = [a(1), a(2)];
    const out = carryDecisions(xs, 1, { decisions: [d] });
    expect(out[0]).toBe(xs[0]);
    expect(out[1]?.guard?.map((g) => g.position)).toEqual([
      xs[1]?.guard?.[0]?.position,
      d.position,
    ]);
    expect(carryDecisions(xs, 0, { decisions: [] })).toEqual(xs);
    expect(() => carryDecisions(xs, 5, { decisions: [d] })).toThrow(/ride on/);
  });
});

describe("splitWalkFirst (§7.2 step 6)", () => {
  const MODEL: GasModel = { ...GAS_SCHEDULES["prague/prague"].constants, schedule: "prague" };
  const o = {
    model: MODEL,
    limits: {
      maxActionsPerPublication: 64,
      maxBodyBytesPerPublication: 1 << 20,
      maxBindsPerPublication: 32,
      maxBodyBytes: 8192,
    },
    txGasCap: 16_777_216n,
    firstWrite: true,
  };
  const mark = (k: number): PlannedAction => ({
    action: {
      kind: ACTION.BIND,
      typeId: ZERO_WORD,
      bodyHashOrRecordId: ZERO_WORD,
      purpose: SUBFOLDER,
      subject: id([`p${k}`]),
      role: id([`p${k}`, "c"]),
      target: id([`p${k}`, "c"]),
      expectedRevision: 0n,
      saltOrStrength: ZERO_WORD,
    },
    body: "0x",
    bindRow: "bindPropertyFresh",
    firstStatement: true,
  });
  const chunk = (k: number): PlannedAction => ({
    action: {
      kind: ACTION.PUBLISH,
      typeId: `0x${"33".repeat(32)}` as Hex,
      bodyHashOrRecordId: `0x${k.toString(16).padStart(64, "0")}` as Hex,
      purpose: ZERO_WORD,
      subject: ZERO_WORD,
      role: ZERO_WORD,
      target: ZERO_WORD,
      expectedRevision: 0n,
      saltOrStrength: ZERO_WORD,
    },
    body: `0x${"ab".repeat(8000)}` as Hex,
    shape: "files-bytes/1",
  });

  it("all in one publication when it fits", () => {
    const r = splitWalkFirst([mark(1), mark(2)], [chunk(1)], o);
    if (!r.ok) throw new Error("split");
    expect([r.parts.length, r.walkParts]).toEqual([1, 0]);
  });

  it("else the walk alone first, then the data: no part mixes them", () => {
    const walk = [mark(1), mark(2), mark(3)];
    const data = [chunk(1), chunk(2), chunk(3), chunk(4)];
    // together they need more than one publication
    const together = splitPublications([...walk, ...data], o);
    if (!together.ok) throw new Error("split");
    expect(together.parts.length).toBeGreaterThan(1);
    const r = splitWalkFirst(walk, data, o);
    if (!r.ok) throw new Error("split");
    expect(r.walkParts).toBeGreaterThanOrEqual(1);
    const walkSet = new Set(walk);
    r.parts.forEach((p, i) => {
      const inWalk = p.actions.map((a) => walkSet.has(a));
      expect(inWalk.every((x) => x === i < r.walkParts)).toBe(true);
    });
    expect(r.parts.flatMap((p) => p.actions)).toEqual([...walk, ...data]);
  });

  it("no walk: the data's own split", () => {
    const r = splitWalkFirst([], [chunk(1)], o);
    if (!r.ok) throw new Error("split");
    expect([r.parts.length, r.walkParts]).toEqual([1, 0]);
  });
});

describe("partStage", () => {
  const e = (code: string, stage?: string) => ({
    code,
    args: stage === undefined ? {} : { stage },
  });
  it("finish over content over the walk's folders over a registration; null when no effect says", () => {
    expect(
      partStage({ effects: [e("folders.mark", "folders"), e("files.create", "finish")] }),
    ).toBe("finish");
    expect(partStage({ effects: [e("files.create", "content")] })).toBe("content");
    expect(
      partStage({ effects: [e("folders.mark", "folders"), e("folders.register", "folders")] }),
    ).toBe("folders");
    // planNewFolder's own effects carry no stage: still the folders
    expect(partStage({ effects: [e("folders.mark")] })).toBe("folders");
    expect(partStage({ effects: [e("tags.register", "register")] })).toBe("register");
    expect(partStage({ effects: [] })).toBeNull();
    expect(partStage({ effects: [e("app.thing")] })).toBeNull();
  });
});
