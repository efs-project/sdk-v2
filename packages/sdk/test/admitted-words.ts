// SPDX-License-Identifier: MIT
// The admitted words the fold's identity property runs on (word-identity.test.ts warm, fold-cold.test.ts cold): every
// admitted word of the pinned vectors, and a seeded random sample of admitted strings drawn from the scalars that
// matter (letters, marks, viramas, joining letters, joiners, pictographs, skin tones, flags, kept emoji).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { checkWord } from "../src/names/word.ts";
import { nfcVectors } from "./fold-data.ts";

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
    {
      source: "fold.json: each nfkcCasefold image and emojiKept scalar a word admits",
      words: foldJsonWords().filter((w) => checkWord(w).ok),
    },
  ];
}

/** fold.json's own words: the image of every nfkcCasefold row (each code point of a run), and each kept emoji. */
function foldJsonWords(): string[] {
  const d = json("fold.json") as {
    nfkcCasefold: [number, number, number[], number?][];
    emojiKept: number[];
  };
  const out = new Set<string>();
  for (const [lo, hi, to, step] of d.nfkcCasefold) {
    if (to.length === 0) continue;
    if (step === undefined) out.add(String.fromCodePoint(...to));
    else
      for (let c = lo; c <= hi; c += step)
        out.add(String.fromCodePoint((to[0] as number) + (c - lo)));
  }
  for (const c of d.emojiKept) out.add(String.fromCodePoint(c));
  return [...out];
}

/** mulberry32: a seeded generator, so a failure names a reproducible string. */
export function mulberry32(seed: number): () => number {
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
