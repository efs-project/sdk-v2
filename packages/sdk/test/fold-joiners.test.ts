// SPDX-License-Identifier: MIT
// The fold never refuses typed text for a joiner (emoji-ids.md §3, exception 3; PM correction 2026-12-11): it judges
// each U+200D and U+200C where it stands, removes all the failing ones of a pass together, runs NFC, and judges again
// until nothing changes. Code 15 is checkWord's answer for a STORED word only. Warm (the data loaded); cold, a word
// that is not admitted as typed is FOLD_NOT_LOADED (fold-cold.test.ts), never a joiner refusal.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { foldWord, loadWordFold } from "../src/names/fold.ts";
import { parseLink } from "../src/names/links.ts";
import { checkWord } from "../src/names/word.ts";
import { createWordFold, loadFoldData } from "../src/names/word-fold.ts";
import { foldTyped } from "../src/tags/typed.ts";
import { mulberry32 } from "./admitted-words.ts";
import { foldData } from "./fold-data.ts";

const EMOJI = JSON.parse(
  readFileSync(
    join(import.meta.dirname, "../../../protocol-inputs/contracts/test/vectors/emoji.json"),
    "utf8",
  ),
) as { folds: [string, string][] };
const text = (h: string) => Buffer.from(h.slice(2), "hex").toString("utf8");
const engine = createWordFold(loadFoldData(foldData())).foldWord;

beforeAll(async () => {
  await loadWordFold();
});

describe("(a) the fold never refuses typed text for a joiner", () => {
  it('"a U+200D b" folds to "ab", as the release\'s emoji.json says', () => {
    expect(EMOJI.folds.map(([t, w]) => [text(t), text(w)])).toContainEqual(["a\u200Db", "ab"]);
    expect(foldWord("a\u200Db")).toEqual({ ok: true, word: "ab" });
    expect(foldTyped("a\u200Db", 0, undefined)).toMatchObject({ typed: "a\u200Db", word: "ab" });
    expect(checkWord("a\u200Db")).toMatchObject({ ok: false, code: 15 }); // stored, it is code 15
  });

  it("a Persian word with a trailing U+200C folds to the word without it", () => {
    const word = "\u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645"; // its inner U+200C is in context
    expect(foldWord(`${word}\u200C`)).toEqual({ ok: true, word });
    expect(foldTyped(`${word}\u200C`, 0, undefined)).toMatchObject({ word });
    expect(checkWord(word).ok).toBe(true);
  });

  it("every typed form of emoji.json's folds that holds a joiner folds (none refused)", () => {
    const joined = EMOJI.folds.filter(([t]) => /\u200C|\u200D/.test(text(t)));
    expect(joined.length).toBeGreaterThan(100);
    for (const [t, w] of joined) expect(engine(text(t))).toEqual({ ok: true, word: text(w) });
  });

  it("on 3,000 seeded strings of letters, marks, viramas, pictographs and joiners: never refused", () => {
    const pool = [
      ..."ab",
      "\u0301",
      "\u0915",
      "\u094D",
      "\u0645",
      "\u0627",
      "\u{1F469}",
      "\u{1F3FD}",
      "\u200C",
      "\u200D",
    ];
    const rnd = mulberry32(0x4a4f494e);
    for (let n = 0; n < 3000; n++) {
      let s = "";
      for (let k = 1 + Math.floor(rnd() * 10); k > 0; k--)
        s += pool[Math.floor(rnd() * pool.length)];
      const f = engine(s);
      expect(f.ok, s).toBe(true);
      // and what it gives holds only joiners in context
      if (f.ok && /\u200C|\u200D/.test(f.word)) expect(checkWord(f.word).ok, s).toBe(true);
    }
  });
});

describe("(b) the joiners are judged in passes until nothing changes", () => {
  it("U+0915 U+0301 U+200D U+094D U+200D folds to U+0915 U+094D U+0301 (two passes)", () => {
    // Pass 1: the first U+200D follows an acute, not a virama: removed; the second follows the virama: kept. NFC then
    // puts the virama (ccc 9) before the acute (ccc 230), so in pass 2 the second U+200D follows the acute: removed.
    expect(foldWord("\u0915\u0301\u200D\u094D\u200D")).toEqual({
      ok: true,
      word: "\u0915\u094D\u0301",
    });
  });
});

describe("parseLink with the default fold, warm (docs/design/api-0.1.md: a link names only words the chain can hold)", () => {
  const p = (seg: string) => {
    const r = parseLink(`/${encodeURIComponent(seg)}`);
    return r.status === "OK"
      ? { words: (r.target as { words?: readonly string[] }).words }
      : { invalid: (r as { detail?: string }).detail, code: (r as { code?: number }).code };
  };
  it("a joiner out of context and a variation selector are removed; a joiner in context is kept", () => {
    expect(p("a\u200Db")).toEqual({ words: ["ab"] });
    expect(p("\u2764\uFE0F")).toEqual({ words: ["\u2764"] });
    expect(p("\u{1F469}\u200D\u{1F4BB}")).toEqual({ words: ["\u{1F469}\u200D\u{1F4BB}"] });
  });
  it("a no-break space becomes _; a bidi override or soft hyphen is fold-refused; a C1 control, a noncharacter or a backslash is the chain's code", () => {
    expect(p("a\u00A0b")).toEqual({ words: ["a_b"] });
    expect(p("a\u202Eb")).toEqual({ invalid: "fold-refused", code: undefined });
    expect(p("a\u00ADb")).toEqual({ invalid: "fold-refused", code: undefined });
    expect(p("a\u0080b")).toEqual({ invalid: "refused-character", code: 7 });
    expect(p("a\uFDD0b")).toEqual({ invalid: "refused-character", code: 7 });
    expect(p("a\\b")).toEqual({ invalid: "forbidden-ascii", code: 3 });
  });
});
