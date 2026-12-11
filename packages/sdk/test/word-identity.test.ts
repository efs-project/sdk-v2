// SPDX-License-Identifier: MIT
// The ruled fold is the identity on every word checkWord admits: an admitted word holds no scalar the fold maps (the
// word table refuses every scalar NFKC_Casefold changes but the 31 kept emoji, which the fold keeps; a joiner or a
// flag the word holds is in context, so the fold keeps it), no white space, and is its own NFC. Held on the pinned
// vectors (every admitted word of topics.json, emoji.json and nfc.json, every folded form of emoji.json, and fold.json's own images and kept emoji; test/admitted-words.ts) and on a
// seeded random sample of admitted strings drawn from the scalars that matter (letters, marks, viramas, joining
// letters, joiners, pictographs, skin tones, flags, kept emoji).
import { describe, expect, it } from "vitest";
import { createWordFold, loadFoldData } from "../src/names/word-fold.ts";
import { admittedVectorWords, randomAdmitted } from "./admitted-words.ts";
import { foldData } from "./fold-data.ts";

const SEED = 0x57_4f_52_44; // "WORD"

describe("the ruled fold is the identity on every admitted word", () => {
  const fold = createWordFold(loadFoldData(foldData()));
  const notIdentity = (words: string[]) =>
    words.filter((w) => {
      const f = fold.foldWord(w);
      return !f.ok || f.word !== w;
    });

  it.each(admittedVectorWords())("$source", ({ words }) => {
    expect(words.length).toBeGreaterThan(0);
    expect(notIdentity(words)).toEqual([]);
  });

  it("on 5,000 seeded random admitted words (joiners, flags, kept emoji, marks)", () => {
    const words = randomAdmitted(SEED, 5000);
    expect(words).toHaveLength(5000);
    // the sample reaches the context rule: joiners and flags kept in admitted words
    expect(words.filter((w) => w.includes("\u200D")).length).toBeGreaterThan(50);
    expect(words.filter((w) => w.includes("\u200C")).length).toBeGreaterThan(50);
    expect(words.filter((w) => w.includes("\u{E007F}")).length).toBeGreaterThan(50);
    expect(notIdentity(words)).toEqual([]);
  });
});
