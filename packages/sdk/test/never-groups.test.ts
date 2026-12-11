// SPDX-License-Identifier: MIT
// What a `never` group does is the data's (coordinator, 2026-12-11: the next contracts pin adds a per-group action,
// "remove" or "refuse", and members that stay refused inside a removed group). The fold reads it in one place
// (word-fold.ts NEVER GROUPS, neverRule): a group given as plain ranges refuses (contracts cc2411b, every group); a
// group given as { action, ranges, refuse? } removes or refuses as it says. So that pin costs a lock bump and vectors.
import { describe, expect, it } from "vitest";
import { createWordFold, type FoldData, loadFoldData } from "../src/names/word-fold.ts";
import { foldData } from "./fold-data.ts";

const INVISIBLES: [number, number][] = [
  [0xad, 0xad],
  [0x180e, 0x180e],
  [0x200b, 0x200b],
  [0x2060, 0x2064],
  [0xfeff, 0xfeff],
];
const withInvisibles = (g: unknown): FoldData => {
  const d = foldData();
  expect(d.never.invisibles).toEqual(INVISIBLES); // the pinned data, as this test assumes it
  return { ...d, never: { ...d.never, invisibles: g } } as FoldData;
};
const fold = (d: FoldData) => createWordFold(loadFoldData(d)).foldWord;

describe("the never groups' action is read from the data", () => {
  it("plain ranges (the pinned data): the group refuses", () => {
    const f = fold(foldData());
    expect(f("a\u00ADb")).toEqual({ ok: false, rule: "invisible" });
    expect(f("a\u200Bb")).toEqual({ ok: false, rule: "invisible" });
    expect(f("a\u202Eb")).toEqual({ ok: false, rule: "bidi-control" });
  });

  it('{ action: "refuse" } is the same as plain ranges', () => {
    const f = fold(withInvisibles({ action: "refuse", ranges: INVISIBLES }));
    expect(f("a\u00ADb")).toEqual({ ok: false, rule: "invisible" });
    expect(f("a\u2060b")).toEqual({ ok: false, rule: "invisible" });
  });

  it('{ action: "remove" }: the group\'s characters are removed; the members of refuse stay refused', () => {
    const f = fold(
      withInvisibles({ action: "remove", ranges: INVISIBLES, refuse: [[0x200b, 0x200b]] }),
    );
    expect(f("a\u00ADb")).toEqual({ ok: true, word: "ab" });
    expect(f("a\u2060\u2064b\uFEFF")).toEqual({ ok: true, word: "ab" });
    expect(f("a\u200Bb")).toEqual({ ok: false, rule: "invisible" });
    // the other groups keep refusing
    expect(f("a\u202Eb")).toEqual({ ok: false, rule: "bidi-control" });
    // a removed character's removal is judged with the rest: a joiner it leaves out of context goes too
    expect(f("\u{1F469}\u00AD\u200D\u{1F4BB}")).toEqual({
      ok: true,
      word: "\u{1F469}\u200D\u{1F4BB}",
    });
  });

  it("a group of another shape is INVARIANT", () => {
    for (const g of [
      { action: "drop", ranges: INVISIBLES },
      { action: "remove" },
      { action: "remove", ranges: INVISIBLES, refuse: [[0x41, 0x41]] }, // a refused member outside the group
      { action: "remove", ranges: INVISIBLES, why: "x" },
      "remove",
      null,
    ])
      expect(() => loadFoldData(withInvisibles(g)), JSON.stringify(g)).toThrow(
        expect.objectContaining({ code: "INVARIANT" }),
      );
  });
});
