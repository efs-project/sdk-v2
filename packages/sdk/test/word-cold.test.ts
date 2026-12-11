// SPDX-License-Identifier: MIT
// checkWord is complete cold (PM 2026-12-11: the context tables are in the startup graph): it judges a joiner by the
// chain's own tables with the word fold never loaded, so a read that decodes stored chain bytes (a listing's child
// words, synonyms, a link's words) never needs the lazy fold chunk and never throws FOLD_NOT_LOADED. A fresh module
// graph, and the fold's loader spied on: it is never called.
import { beforeAll, describe, expect, it, vi } from "vitest";

let checkWord: typeof import("../src/names/word.ts").checkWord;
let loaded: () => boolean;
const loads = vi.fn();

beforeAll(async () => {
  vi.resetModules();
  vi.doMock("../src/generated/inputs.ts", async (importOriginal) => {
    const real = await importOriginal<typeof import("../src/generated/inputs.ts")>();
    return {
      ...real,
      WORD_FOLD_DATA: {
        ...real.WORD_FOLD_DATA,
        load: () => {
          loads();
          return real.WORD_FOLD_DATA.load();
        },
      },
    };
  });
  ({ checkWord } = await import("../src/names/word.ts"));
  ({ wordFoldLoaded: loaded } = await import("../src/names/fold.ts"));
});

const code = (w: string) => {
  const c = checkWord(w);
  return c.ok ? 0 : c.code;
};

describe("checkWord cold: the chain's code for a joiner word, with the fold never loaded", () => {
  it.each([
    ["a woman technologist child (U+1F469 U+200D U+1F4BB)", "\u{1F469}\u200D\u{1F4BB}", 0],
    ["a Persian word with U+200C", "\u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645", 0],
    ["ka, virama, U+200D, ssa", "\u0915\u094D\u200D\u0937", 0],
    ["the flag of Scotland", "\u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}", 0],
    ["a joiner between two Latin letters", "a\u200Db", 15],
    ["U+200C between two Latin letters", "a\u200Cb", 15],
    ["a joiner after an emoji, at the end", "\u{1F469}\u200D", 15],
    ["a flag that does not end", "\u{1F3F4}\u{E0067}\u{E0062}\u{E0073}", 15],
    ["U+FE0F after a heart", "\u2764\uFE0F", 7],
  ])("%s: code %i", (_name, word, want) => {
    expect(code(word)).toBe(want);
    expect(loaded()).toBe(false);
    expect(loads).not.toHaveBeenCalled();
  });
});
