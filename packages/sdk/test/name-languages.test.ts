// SPDX-License-Identifier: MIT
// nameLanguages: the reader's locale as the list of languages a name is looked for in, English last.
import { describe, expect, it } from "vitest";
import { nameLanguage, nameLanguages } from "../src/tags/index.ts";
import { langTag } from "../src/tags/statements.ts";

describe("nameLanguages", () => {
  it.each([
    ["fr-CA", ["fr-ca", "fr", "en"]],
    ["en-US", ["en-us", "en"]],
    ["en", ["en"]],
    ["zh-Hant-TW", ["zh-hant-tw", "zh-hant", "zh", "en"]],
    ["de-DE-u-co-phonebk", ["de-de-u-co-phonebk", "de-de-u-co", "de-de", "de", "en"]],
    ["pt-x-a-b", ["pt-x-a-b", "pt", "en"]],
    [
      ["fr-CA", "fr", "en-US", "de"],
      ["fr-ca", "fr", "en-us", "en", "de"],
    ],
    [
      ["de-AT", "de-DE"],
      ["de-at", "de", "de-de", "en"],
    ],
    [
      ["EN-us", "en-US"],
      ["en-us", "en"],
    ],
  ] as [string | string[], string[]][])("%j", (locale, languages) => {
    expect(nameLanguages(locale)).toEqual(languages);
  });
  it.each([
    undefined,
    null,
    "",
    [],
    "C",
    "POSIX.1",
    "en_US",
    "en-",
    "i-klingon",
    "x-mine",
    "toolonglang",
    7,
    [null, {}, "a b"],
    "und",
    "und-Latn",
    "\u212Ao", // the KELVIN SIGN is no letter k
  ])(
    "what a browser or a person may give that is no language: %j is English, never thrown",
    (locale) => {
      expect(nameLanguages(locale as never)).toEqual(["en"]);
    },
  );
  it("leaves out what is none and keeps the rest", () => {
    expect(nameLanguages(["en_US", "fr", "und", "", "de"] as never)).toEqual(["fr", "de", "en"]);
  });
  it("gives only tags a name read takes, none twice, and never the typed form's", () => {
    for (const x of ["sr-Latn-RS", "sl-rozaj-biske-1994", "de-CH-1996", "hy-Latn-IT-arevela"]) {
      const got = nameLanguages([x, x.toUpperCase()]);
      expect(got.map(langTag)).toEqual(got);
      expect(new Set(got).size).toBe(got.length);
      expect(got).not.toContain("und");
    }
  });
});

describe("nameLanguage", () => {
  it.each([
    ["en-US", "en"],
    ["fr-CA", "fr"],
    ["fr", "fr"],
    ["zh-Hant-TW", "zh-hant"],
    ["zh-TW", "zh"],
    ["zh-cmn-Hans-CN", "zh-cmn-hans"],
    ["zh-cmn-CN", "zh"],
    ["de-CH-1996", "de"],
    ["en-u-ca-buddhist", "en"],
    [["en_US", "und", "pt-BR", "de"], "pt"],
    [undefined, "en"],
    [null, "en"],
    [[], "en"],
    ["C", "en"],
    ["und-Latn", "en"],
  ] as [string | string[], string][])("%j is written as %j", (locale, language) => {
    expect(nameLanguage(locale)).toBe(language);
    // whoever writes under it finds it again
    expect(nameLanguages(locale)).toContain(language);
    expect(langTag(language)).toBe(language);
  });
});
