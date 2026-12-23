// SPDX-License-Identifier: MIT
// folderWord: the word suggested for a folder from its typed name. Every word it gives is one the chain admits and its
// own fold; a name it has no word for says why.
import { beforeAll, describe, expect, it } from "vitest";
import { checkStableWord, foldWord, loadWordFold } from "../src/names/fold.ts";
import { folderWord } from "../src/names/folder-word.ts";
import { checkWord } from "../src/names/word.ts";

beforeAll(() => loadWordFold());

const word = (typed: string) => {
  const r = folderWord(typed);
  return r.ok ? r.word : r.why;
};

describe("folderWord", () => {
  it.each([
    ["My Awesome Folder!!!", "my_awesome_folder"],
    ["Mom's recipes", "moms_recipes"],
    ["Mom\u2019s recipes", "moms_recipes"],
    ["Mom\uff07s recipes", "moms_recipes"],
    ["Q: A", "q_a"],
    ["1,5", "1_5"],
    ["C++", "c"],
    ["🎉 Party", "🎉_party"],
    ["notes", "notes"],
    ["  Notes  ", "notes"],
    ["Rock 'n' Roll", "rock_n_roll"],
    ["Rock\u00b4n\u00b4Roll", "rock_n_roll"],
    ["\u00af\\_(\u30c4)_/\u00af", "\u30c4"],
    ["École d'été (2026)", "école_dété_2026"],
    ["Straße & Weg", "strasse_weg"],
    ["100 % sure", "100_sure"],
    ["5 € / month", "5_month"],
    ["«Война» — мир", "война_мир"],
    ["東京、大阪", "東京_大阪"],
    ["½ price", "1_2_price"],
    ["Wait\u2026", "wait"],
    ["Dr. Who", "dr_who"],
    ["J. R. R. Tolkien", "j_r_r_tolkien"],
    ["St. John's", "st_johns"],
    ["rock -n- roll", "rock_n_roll"],
    ["e.g. this", "e.g_this"],
    ["My.Folder", "my.folder"],
    ["T-Shirts", "t-shirts"],
    ["1.5", "1.5"],
  ])("%j is %j", (typed, want) => {
    expect(word(typed)).toBe(want);
  });

  it("one name, never a path: a slash is a sign, full width too", () => {
    for (const typed of ["a/b", "A\uff0fB", "a\\b", "/a/b/", "a // b"])
      expect(word(typed)).toBe("a_b");
  });

  it("`-` and `.` stay between two letters, and are a sign beside a gap or an end", () => {
    for (const typed of [
      "A - B",
      "A . B",
      "A -- B",
      "A -.- B",
      "A (-) B",
      "a: - b",
      "A _-_ B",
      "A -B",
      "A- B",
      "A.! B",
    ])
      expect(word(typed)).toBe("a_b");
    expect(word("Well-Known v1.5")).toBe("well-known_v1.5");
    for (const typed of ["-A-", "...A...", "_A_", "- A -", "(.A.)", "A!.", "A.!"])
      expect(word(typed)).toBe("a");
  });

  it("a word the chain admits stays as typed", () => {
    for (const w of ["cpp", ".git", "__init__", "a_-_b", "a..b", "école", "👩\u200d💻", "🇫🇷"])
      expect(word(w)).toBe(w);
  });

  it("an emoji stays whole", () => {
    expect(word("1\ufe0f\u20e3 First")).toBe("1\u20e3_first");
    expect(word("👩\u200d💻 Work!")).toBe("👩\u200d💻_work");
    expect(word("👍🏽 Yes")).toBe("👍🏽_yes");
    expect(word("🇫🇷 Trip")).toBe("🇫🇷_trip");
    expect(word("❤\ufe0f\u200d🔥 Hot!")).toBe("❤\u200d🔥_hot");
  });

  it.each([
    ["#\ufe0f\u20e3 tags", "tags"],
    ["Top *\ufe0f\u20e3 picks", "top_picks"],
    ["a #\u20e3 b", "a_b"],
    ["a#\u20e3b", "a_b"],
    ["#\u20e3*\u20e3 both", "both"],
    ["a'\u0301", "a"],
    ["it'\u0301s", "its"],
    ["a -\u20e3 b", "a_b"],
    ["A-\u20e3B", "a_b"],
    ["A.\u0301", "a"],
    ["_\u0301A", "a"],
    ["!\u0301\u0302\u0303 three marks", "three_marks"],
    ["e\u0301cole #\u20e3", "\u00e9cole"],
    ["#\ufe0f\u20e3", "NOTHING_LEFT"],
    ["*\ufe0f\u20e3 -\u20e3", "NOTHING_LEFT"],
  ])("a sign goes together with the marks on it: %j is %j", (typed, want) => {
    expect(word(typed)).toBe(want);
  });

  it("a point some scripts write inside a word stays there, and is a sign beside a gap or an end", () => {
    expect(word("Col·lecció!")).toBe("col·lecció");
    expect(word("\u05d2\u05f3\u05d9!")).toBe("\u05d2\u05f3\u05d9");
    expect(word("ハリー・ポッター!")).toBe("ハリー・ポッター");
    for (const typed of ["A · B", "A ・ B", "· A · B ·", "A· B", "·A·!B"])
      expect(word(typed)).toBe("a_b");
    expect(word("Wow ‼ Yes")).toBe("wow_‼_yes");
  });

  it("asks for another name when there is no word", () => {
    for (const typed of ["", "   ", "!!!", "...", "-", "'", "_ _", "\u200b!"])
      expect(word(typed)).toBe("NOTHING_LEFT");
    expect(word(`0x${"Ab".repeat(20)}`)).toBe("LOOKS_LIKE_ADDRESS");
    expect(word(`(0x${"ab".repeat(20)})`)).toBe("LOOKS_LIKE_ADDRESS");
    expect(word("a".repeat(255))).toBe("a".repeat(255));
    expect(word(`${"a".repeat(255)}!`)).toBe("TOO_LONG"); // the name itself is kept, so it counts
    expect(word("\ufdfa".repeat(60))).toBe("TOO_LONG"); // 180 bytes typed, over 255 folded
    expect(word("a\ue000")).toBe("NOT_A_WORD");
    expect(word("a\ud800")).toBe("NOT_A_WORD");
    expect(() => folderWord(undefined as never)).toThrowError(/string/);
  });

  it("every sign of Unicode, alone, inside and at the ends: a word the chain admits, or a reason", () => {
    let signs = 0;
    for (let c = 0x20; c <= 0x10ffff; c++) {
      if (c >= 0xd800 && c <= 0xdfff) continue;
      const ch = String.fromCodePoint(c);
      if (!/[\p{P}\p{S}]/u.test(ch)) continue;
      signs++;
      for (const typed of [ch, `A${ch}b`, `A ${ch} B`, `${ch}A${ch}`, `A ${ch}\u20e3 B`]) {
        const r = folderWord(typed);
        if (!r.ok) {
          // one sign beside letters always leaves them
          if (typed !== ch) throw new Error(`${JSON.stringify(typed)}: ${r.why}`);
          continue;
        }
        if (!checkWord(r.word).ok || !checkStableWord(r.word).ok || foldWord(r.word).ok !== true)
          throw new Error(`${JSON.stringify(typed)} gives ${JSON.stringify(r.word)}`);
        const back = folderWord(r.word);
        if (!back.ok || back.word !== r.word) throw new Error(`${typed}: not stable`);
      }
    }
    expect(signs).toBeGreaterThan(8000);
  });
});
