// SPDX-License-Identifier: MIT
// The ruled fold is the identity on every word checkWord admits: an admitted word holds no scalar the fold maps (the
// word table refuses every scalar NFKC_Casefold changes but the 31 kept emoji, which the fold keeps; a joiner or a
// flag the word holds is in context, so the fold keeps it), no white space, and is its own NFC. Held on the pinned
// vectors (every admitted word of topics.json, emoji.json and nfc.json, and every folded form of emoji.json) and on a
// seeded random sample of admitted strings drawn from the scalars that matter (letters, marks, viramas, joining
// letters, joiners, pictographs, skin tones, flags, kept emoji).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkWord } from "../src/names/word.ts";
import { createWordFold, loadFoldData } from "../src/names/word-fold.ts";
import { foldData, nfcVectors } from "./fold-data.ts";

const IN = join(import.meta.dirname, "../../../protocol-inputs/contracts/test/vectors");
const json = (f: string) => JSON.parse(readFileSync(join(IN, f), "utf8"));
const text = (h: string) => Buffer.from(h.slice(2), "hex").toString("utf8");

/** Every admitted word of the pinned vectors, as strings (well-formed UTF-8 by being admitted). */
export function admittedVectorWords(): { source: string; words: string[] }[] {
  const topics = json("topics.json") as { words: { hex: string; code: number }[] };
  const emoji = json("emoji.json") as { admitted: string[]; folds: [string, string][] };
  const { nfc } = nfcVectors();
  const admitted = (hs: string[]) =>
    hs.filter((h) => checkWord(Uint8Array.from(Buffer.from(h.slice(2), "hex"))).ok).map(text);
  return [
    {
      source: "topics.json words (code 0)",
      words: admitted(topics.words.filter((w) => w.code === 0).map((w) => w.hex)),
    },
    { source: "emoji.json admitted", words: admitted(emoji.admitted) },
    {
      source: "emoji.json folds (the folded forms)",
      words: admitted(emoji.folds.map(([, w]) => w)),
    },
    { source: "nfc.json nfc (those a word admits)", words: admitted(nfc) },
  ];
}

/** mulberry32: a seeded generator, so a failure names a reproducible string. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The pool: scalars that exercise every rule the fold could change an admitted word by. */
const POOL = [
  ..."abcz09-_.",
  ..."éßσ日本語",
  "\u0301", // a combining acute
  "\u0915", // ka
  "\u094D", // the Devanagari virama
  "\u0937", // ssa
  "\u0645", // meem (D)
  "\u06CC", // Farsi yeh (D)
  "\u0627", // alef (R)
  "\u064B", // fathatan (T)
  "\u200C",
  "\u200D",
  "\u{1F469}", // woman
  "\u{1F4BB}", // laptop
  "\u{1F3FD}", // a skin tone
  "\u2764", // heart (no Emoji_Presentation)
  "\u{1F3F4}", // the black flag
  "\u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}", // the flag of Scotland, whole
  "\u{1F1FA}", // regional indicators
  "\u{1F1F8}",
  "\u2122", // trade mark: a kept emoji
  "\u{1F22F}", // a squared ideograph: a kept emoji
  "\u3030", // wavy dash: a kept emoji
  "\u20E3", // the keycap mark
  "1",
  "\u06CC\u200C", // a joining letter then U+200C: in context when an R or D letter follows
  "\u0915\u094D\u200C", // U+200C after a virama
  "\u{1F469}\u200D", // a pictograph then U+200D: in context when a pictograph follows
];

/** `n` admitted words drawn from POOL with a seed (1 to 8 pieces each). */
export function randomAdmitted(seed: number, n: number): string[] {
  const rnd = mulberry32(seed);
  const out: string[] = [];
  for (let tries = 0; out.length < n && tries < n * 200; tries++) {
    const k = 1 + Math.floor(rnd() * 8);
    let w = "";
    for (let i = 0; i < k; i++) w += POOL[Math.floor(rnd() * POOL.length)];
    if (checkWord(w).ok) out.push(w);
  }
  return out;
}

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
