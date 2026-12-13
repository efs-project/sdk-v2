// SPDX-License-Identifier: MIT
// What a `never` group does is the data's: `neverAction`, a sibling of `never` (the contracts pin, its shape as
// the contracts dev sent it on 2026-12-11): { <group>: "refuse" | "remove" } for all six groups. Absent (contracts
// cc2411b): every group refuses. The fold reads it in one place (word-fold.ts NEVER GROUPS, neverActionOf), so that pin
// costs a lock bump and vectors. The step order is the pin's: flags are found in the word as typed; a never character
// outside a flag takes its group's action; then the mapping and NFC, and the joiners. What the chain refuses and the
// fold can't cure (nothing left, a scalar of the word table, a refusing group's character the mapping keeps) is left
// for checkWord, which gives the chain's own code.
import { describe, expect, it } from "vitest";
import { checkWord } from "../src/names/word.ts";
import { createWordFold, type FoldData, loadFoldData } from "../src/names/word-fold.ts";
import { foldData } from "./fold-data.ts";

const ACTIONS = {
  controls: "refuse",
  privateUse: "refuse",
  surrogates: "refuse",
  bidiControls: "remove",
  invisibles: "remove",
  tagCharacters: "remove",
};
const withAction = (a: unknown): FoldData => ({ ...foldData(), neverAction: a }) as FoldData;
const legacy = () => {
  const data = foldData();
  delete data.neverAction;
  return data;
};
const fold = (d: FoldData) => createWordFold(loadFoldData(d)).foldWord;
const code = (w: string) => {
  const c = checkWord(w);
  return c.ok ? 0 : c.code;
};
const ENGLAND_TAGS = "\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}";

describe("the never groups' action is read from the data", () => {
  it("absent (legacy contracts cc2411b): every group refuses", () => {
    const f = fold(legacy());
    expect(f("a\u00ADb")).toMatchObject({ ok: false, rule: "invisible" });
    expect(f("a\u200Bb")).toMatchObject({ ok: false, rule: "invisible" });
    expect(f("a\u202Eb")).toMatchObject({ ok: false, rule: "bidi-control" });
    expect(f("a\u{E0067}b")).toMatchObject({ ok: false, rule: "tag-character" });
    expect(f(`\u{1F3F4}\u200B${ENGLAND_TAGS}`)).toMatchObject({ ok: false, rule: "invisible" });
    // a refusing group's character the mapping keeps is left for the chain's grammar
    expect(f("a\u0080b")).toEqual({ ok: true, word: "a\u0080b" });
    expect(code("a\u0080b")).toBe(7);
  });

  it('every group "refuse" is the same as absent', () => {
    const all = Object.fromEntries(Object.keys(ACTIONS).map((g) => [g, "refuse"]));
    const f = fold(withAction(all));
    const g = fold(legacy());
    for (const w of [
      "a\u00ADb",
      "a\u202Eb",
      "a\u{E0067}b",
      "a\u0080b",
      `\u{1F3F4}\u200B${ENGLAND_TAGS}`,
    ])
      expect(f(w)).toEqual(g(w));
  });

  it("the pinned actions: bidi controls, invisibles and stray tag characters are dropped", () => {
    expect(foldData().neverAction).toEqual(ACTIONS);
    const f = fold(foldData());
    expect(f("a\u00ADb")).toEqual({ ok: true, word: "ab" });
    expect(f("a\u200Bb\uFEFF")).toEqual({ ok: true, word: "ab" });
    expect(f("ab\u202Ec")).toEqual({ ok: true, word: "abc" });
    expect(f("a\u{E0067}b")).toEqual({ ok: true, word: "ab" });
    expect(f("a\u0080b")).toEqual({ ok: true, word: "a\u0080b" }); // refusing, kept by the mapping: checkWord's
    // a flag stays whole; a character typed inside it takes it apart (flags are found in the word as typed)
    expect(f(`\u{1F3F4}${ENGLAND_TAGS}`)).toEqual({ ok: true, word: `\u{1F3F4}${ENGLAND_TAGS}` });
    expect(f(`\u{1F3F4}\u200B${ENGLAND_TAGS}`)).toEqual({ ok: true, word: "\u{1F3F4}" });
    // a dropped character is judged with the rest: the joiner beside it is still between two pictographs
    expect(f("\u{1F469}\u00AD\u200D\u{1F4BB}")).toEqual({
      ok: true,
      word: "\u{1F469}\u200D\u{1F4BB}",
    });
    // nothing left: the empty word, which checkWord refuses (code 1)
    expect(f("\u200B\u200B")).toEqual({ ok: true, word: "" });
    expect(code("")).toBe(1);
  });

  it("another shape is INVARIANT", () => {
    for (const a of [
      { ...ACTIONS, controls: "drop" },
      { ...ACTIONS, emoji: "refuse" },
      { bidiControls: "remove" }, // every group must be named
      ["remove"],
      "remove",
      null,
    ])
      expect(() => loadFoldData(withAction(a)), JSON.stringify(a)).toThrow(
        expect.objectContaining({ code: "INVARIANT" }),
      );
  });

  it("a never group is ranges only", () => {
    const d = foldData();
    const bad = {
      ...d,
      never: { ...d.never, invisibles: { action: "remove", ranges: d.never.invisibles } },
    };
    expect(() => loadFoldData(bad)).toThrow(expect.objectContaining({ code: "INVARIANT" }));
  });

  it("emojiPresentation is admitted, as ranges", () => {
    const d = foldData();
    expect(() => loadFoldData({ ...d, emojiPresentation: [[0x231a, 0x231b]] })).not.toThrow();
    expect(() => loadFoldData({ ...d, emojiPresentation: [[0x231b, 0x231a]] })).toThrow(
      expect.objectContaining({ code: "INVARIANT" }),
    );
  });
});

describe("what the fold can't cure is left for checkWord (the chain's code)", () => {
  const f = fold(foldData());
  it("a scalar of the word table left after the mapping: code 7", () => {
    expect(f("a\u20ACb")).toEqual({ ok: true, word: "a\u20ACb" }); // a euro sign
    expect(code("a\u20ACb")).toBe(7);
    expect(f("a\uE000b")).toEqual({ ok: true, word: "a\uE000b" }); // private use
    expect(code("a\uE000b")).toBe(7);
  });
  it("nothing left: code 1", () => {
    expect(f("\u3000")).toEqual({ ok: true, word: "" }); // white space only
    expect(f("\u2065")).toEqual({ ok: true, word: "" }); // an unassigned Default_Ignorable
    expect(code("")).toBe(1);
  });
});
