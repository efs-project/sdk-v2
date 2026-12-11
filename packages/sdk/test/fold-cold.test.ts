// SPDX-License-Identifier: MIT
// The fold of an admitted word, cold (PM 2026-12-11): before the fold data loads, foldWord answers a word the chain's
// word grammar admits (checkWord ok) with the word itself, so reading and linking a stored word (a listing's child, a
// link the SDK wrote) never needs the lazy chunk. That is exactly the warm answer: the fold is the identity on every
// admitted word (word-identity.test.ts warm, and here cold on the same words, in a fresh module graph whose loader is
// spied on and never called). Any other non-ASCII text cold is still MISUSE FOLD_NOT_LOADED. TS-only: the chain never
// folds.
import { beforeAll, describe, expect, it, vi } from "vitest";
import { admittedVectorWords, randomAdmitted } from "./admitted-words.ts";

type Fold = typeof import("../src/names/fold.ts");
type Links = typeof import("../src/names/links.ts");
let fold: Fold;
let links: Links;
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
  fold = await import("../src/names/fold.ts");
  links = await import("../src/names/links.ts");
});

const cold = () => {
  expect(fold.wordFoldLoaded()).toBe(false);
  expect(loads).not.toHaveBeenCalled();
};
const LEDGER = "0x984bf266ea4f907afe58b5c25e31d3e0ba503373";
const SCOTLAND = "\u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}";

describe("cold (the fold data not loaded): an admitted word folds to itself", () => {
  it.each(admittedVectorWords())("$source", ({ words }) => {
    expect(words.length).toBeGreaterThan(0);
    const off = words.filter((w) => {
      const f = fold.foldWord(w);
      return !(f.ok && f.word === w);
    });
    expect(off).toEqual([]);
    cold();
  });

  it("on 5,000 seeded random admitted words", () => {
    const off = randomAdmitted(0x434f4c44, 5000).filter((w) => {
      const f = fold.foldWord(w);
      return !(f.ok && f.word === w);
    });
    expect(off).toEqual([]);
    cold();
  });

  it("checkStableWord on an admitted non-ASCII word is ok", () => {
    for (const w of [
      "\u00E9cole",
      "\u{1F469}\u200D\u{1F4BB}",
      SCOTLAND,
      "\u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645",
    ])
      expect(fold.checkStableWord(w)).toEqual({ ok: true });
    cold();
  });

  it("parseLink: a topic link in an app route with a real realm form gives the word", () => {
    const url = new URL(`https://app.example/#/r/eip155:11155111/${LEDGER}/\u00E9cole/`);
    const r = links.splitRealm(url.hash.slice("#/r/".length));
    expect(r.status).toBe("FULL");
    if (r.status !== "FULL") return;
    const p = links.parseLink(r.rest);
    expect(p).toMatchObject({ status: "OK", target: { kind: "topic", words: ["\u00E9cole"] } });
    cold();
  });

  it("parseLink: a topic link the SDK wrote for an emoji flag and a joined emoji", () => {
    const words = [SCOTLAND, "\u{1F469}\u200D\u{1F4BB}"];
    const written = links.link({ kind: "topic", segments: words, words });
    const p = links.parseLink(written);
    expect(p).toMatchObject({
      status: "OK",
      target: { kind: "topic", words: [SCOTLAND, "\u{1F469}\u200D\u{1F4BB}"] },
    });
    cold();
  });

  it("a word that is not admitted still needs the data: FOLD_NOT_LOADED", () => {
    for (const w of [
      "\u00C9cole",
      "Stra\u00DFe",
      "\u2764\uFE0F",
      "te\u200Dsla",
      "\u{1F3F4}\u{E0067}",
    ]) {
      expect(() => fold.foldWord(w)).toThrow(/await loadWordFold\(\)/);
      try {
        fold.foldWord(w);
      } catch (e) {
        expect(e).toMatchObject({ code: "MISUSE", details: { code: "FOLD_NOT_LOADED" } });
      }
    }
    expect(() => links.parseLink("/\u00C9cole")).toThrow(/await loadWordFold\(\)/);
    expect(() => fold.checkStableWord("\u00C9cole")).toThrow(/await loadWordFold\(\)/);
    cold();
  });

  it("warm: the same answers after the load", async () => {
    await fold.loadWordFold();
    expect(loads).toHaveBeenCalledTimes(1);
    expect(fold.foldWord("\u00C9cole")).toEqual({ ok: true, word: "\u00E9cole" });
    for (const { words } of admittedVectorWords())
      for (const w of words) expect(fold.foldWord(w)).toEqual({ ok: true, word: w });
  });
});
