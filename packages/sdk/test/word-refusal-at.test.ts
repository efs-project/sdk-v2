// SPDX-License-Identifier: MIT
// wordRefusalAt names the scalar checkWord's own scan judged (merge of typed names #57 with the emoji release): an
// in-context joiner or a flag's tags before a refused scalar are not it; a joiner or tag character out of context is
// code 15's character.
import { describe, expect, it } from "vitest";
import { checkWord, wordRefusalAt } from "../src/names/word.ts";

const at = (w: string) => [(checkWord(w) as { code?: number }).code, wordRefusalAt(w)];

describe("wordRefusalAt after the emoji release", () => {
  it("code 7 past an in-context joiner and a whole flag names the refused scalar", () => {
    expect(at("\u{1F469}‍\u{1F4BB}€")).toEqual([7, { index: 3, codePoint: 0x20ac }]);
    expect(at("\u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}€")).toEqual([
      7,
      { index: 7, codePoint: 0x20ac },
    ]);
  });
  it("code 15 names the joiner or tag character out of context", () => {
    expect(at("a‍b")).toEqual([15, { index: 1, codePoint: 0x200d }]);
    expect(at("\u{1F469}‍\u{1F4BB}x‌y")).toEqual([15, { index: 4, codePoint: 0x200c }]);
    expect(at("\u{1F3F4}\u{E0067}\u{E0062}")).toEqual([15, { index: 1, codePoint: 0xe0067 }]);
  });
  it("an admitted word names nothing", () => {
    expect(wordRefusalAt("\u{1F469}‍\u{1F4BB}")).toBeNull();
  });
});
