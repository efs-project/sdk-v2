// SPDX-License-Identifier: MIT
// The emoji release's own vectors (contracts cc2411b, test/vectors/emoji.json, vendored; docs/design/emoji-ids.md):
// every row. checkWord is held to the chain's verdict on every stored word (admitted, refused15, refused7, mixed15,
// mixed7, the keycaps of # and *), and the ruled fold to the reference fold on every typed word (folds, foldRefuses,
// the keycaps' typed forms). The contract holds itself to the same file (test/profiles/EmojiIdVectors.t.sol), so
// checkWord and TopicWordRule answer alike on all of it. The fold's white-space step is not in the reference: no
// vector holds white space.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { checkWord } from "../src/names/word.ts";
import { createWordFold, loadFoldData, type WordFold } from "../src/names/word-fold.ts";
import { foldData } from "./fold-data.ts";

const V = JSON.parse(
  readFileSync(
    join(import.meta.dirname, "../../../protocol-inputs/contracts/test/vectors/emoji.json"),
    "utf8",
  ),
) as {
  unicode: string;
  admitted: string[];
  refused15: string[];
  refused7: string[];
  mixed15: string[];
  mixed7: string[];
  folds: [string, string][];
  foldRefuses: string[];
  keycapsRefused: { code: number; words: string[]; typed: [string, string][] };
};
const bytes = (h: string) => Uint8Array.from(Buffer.from(h.slice(2), "hex"));
/** A typed word as a string (the vectors' typed forms are well-formed UTF-8). */
const text = (h: string) => Buffer.from(h.slice(2), "hex").toString("utf8");
const utf8Hex = (s: string) => `0x${Buffer.from(s, "utf8").toString("hex")}`;
const code = (h: string) => {
  const c = checkWord(bytes(h));
  return c.ok ? 0 : c.code;
};

describe("the release's emoji vectors (contracts cc2411b)", () => {
  it("are the release's counts, at Unicode 18.0.0", () => {
    expect(V.unicode).toBe("18.0.0");
    expect({
      admitted: V.admitted.length,
      refused15: V.refused15.length,
      refused7: V.refused7.length,
      mixed15: V.mixed15.length,
      mixed7: V.mixed7.length,
      folds: V.folds.length,
      foldRefuses: V.foldRefuses.length,
      keycapsWords: V.keycapsRefused.words.length,
      keycapsTyped: V.keycapsRefused.typed.length,
    }).toEqual({
      admitted: 4539,
      refused15: 285,
      refused7: 257,
      mixed15: 123,
      mixed7: 121,
      folds: 5571,
      foldRefuses: 107,
      keycapsWords: 2,
      keycapsTyped: 4,
    });
  });

  describe("checkWord answers the chain's code on every stored word", () => {
    it.each([
      ["admitted", V.admitted, 0],
      ["refused15", V.refused15, 15],
      ["refused7", V.refused7, 7],
      ["mixed15", V.mixed15, 15],
      ["mixed7", V.mixed7, 7],
      ["keycapsRefused.words", V.keycapsRefused.words, V.keycapsRefused.code],
    ] as const)("%s: every one is code %i", (_g, words, want) => {
      const wrong = words.filter((h) => code(h) !== want).map((h) => [h, code(h)]);
      expect(wrong).toEqual([]);
    });
  });

  describe("the ruled fold is the reference fold on every typed word", () => {
    let fold: WordFold;
    beforeAll(() => {
      fold = createWordFold(loadFoldData(foldData()));
    });

    it("folds: each typed form to its word, which is admitted and its own fold", () => {
      const wrong: [string, string, string][] = [];
      for (const [typed, folded] of V.folds) {
        const f = fold.foldWord(text(typed));
        const got = f.ok ? utf8Hex(f.word) : `refused ${f.rule}`;
        if (got !== folded) wrong.push([typed, folded, got]);
        else if (code(folded) !== 0 || !fold.isFolded(text(folded)))
          wrong.push([typed, folded, "not admitted, or not its own fold"]);
      }
      expect(wrong).toEqual([]);
    });

    // foldRefuses means "the fold gives no word", whatever the rule (the contracts dev, 2026-12-11): the SDK's fold
    // refuses it, or what it gives is a word checkWord refuses (the SDK leaves what it can't cure to the chain's
    // grammar: word-fold.ts header). At cc2411b every row is a fold refusal, by a never group's rule.
    it("foldRefuses: the fold gives no word (foldWord refuses, or checkWord refuses what it gives)", () => {
      const how = { fold: 0, chain: 0 };
      const rules = new Set<string>();
      const wrong: [string, string][] = [];
      for (const typed of V.foldRefuses) {
        const f = fold.foldWord(text(typed));
        if (!f.ok) {
          how.fold++;
          rules.add(f.rule);
        } else if (!checkWord(f.word).ok) how.chain++;
        else wrong.push([typed, utf8Hex(f.word)]);
      }
      expect(wrong).toEqual([]);
      expect(how).toEqual({ fold: 107, chain: 0 });
      for (const r of rules) expect(["bidi-control", "invisible", "tag-character"]).toContain(r);
    });

    it("keycapsRefused: the keycaps of # and * fold as the reference says, to words that are code 3", () => {
      for (const [typed, folded] of V.keycapsRefused.typed) {
        const f = fold.foldWord(text(typed));
        expect(f.ok && utf8Hex(f.word)).toBe(folded);
        expect(code(folded)).toBe(3);
      }
    });

    it("is idempotent on every fold and every admitted word", () => {
      const again = [...V.folds.map(([, w]) => w), ...V.admitted].filter((h) => {
        const f = fold.foldWord(text(h));
        return !f.ok || utf8Hex(f.word) !== h;
      });
      expect(again).toEqual([]);
    });
  });
});
