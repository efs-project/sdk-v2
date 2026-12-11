// SPDX-License-Identifier: MIT
// Emoji through checkText, checkName, checkWord and foldWord (test/vectors/emoji.json: the PM's list, which the client
// and the contracts dev run too, keyed on `name`), with the word fold off (this build's interim fold) and on (the
// next release's fold data injected as generated WORD_FOLD_DATA, as in fold-flipped.test.ts). A ruled result marked
// "per the data at af45da8" (a joiner, variation selector or tag character: under review) is derived here from the
// data's own nfkcCasefold and never, so a new fold.json moves it with no edit. Then, scalar by scalar, the SDK's
// character refusals against the release's own tables (refusedText, refusedWord of the fold data, test copy), so the
// SDK and the chain agree on every scalar of the list.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { foldData } from "./fold-data.ts";

interface Input {
  prefixA?: number;
  cps: string[];
}
type Grammar = { ok: true } | { ok: false; code: number };
type Folded = ({ ok: true } & Input) | { ok: false; rule: string };
interface Case {
  name: string;
  input: Input;
  bytes: number;
  checkText: Grammar;
  checkName: { status: string; rule?: string };
  checkWord: Grammar;
  foldWord: { interim: Folded; ruled: Folded | typeof PER_DATA };
  ruledFoldThenCheckWord: Grammar | null | typeof PER_DATA;
}
const PER_DATA = "per the data at af45da8";
const vectors = JSON.parse(
  readFileSync(join(import.meta.dirname, "vectors/emoji.json"), "utf8"),
) as { unicodeData: string; cases: Case[] };
const str = (i: Input) =>
  "a".repeat(i.prefixA ?? 0) + String.fromCodePoint(...i.cps.map((c) => Number.parseInt(c, 16)));
const hex = (cp: number) => cp.toString(16).toUpperCase().padStart(4, "0");
const grammar = (r: { ok: boolean; code?: number }): Grammar =>
  r.ok ? { ok: true } : { ok: false, code: r.code as number };

/**
 * A fresh module graph with the fold off (generated WORD_FOLD_DATA removed: the interim fold, as before the data is
 * vendored) or on (the release's data injected, and loaded).
 */
async function sdk(on: boolean) {
  vi.resetModules();
  vi.doMock("../src/generated/inputs.ts", async (importOriginal) => {
    const { WORD_FOLD_DATA: _vendored, ...rest } = await importOriginal<Record<string, unknown>>();
    if (!on) return { ...rest, WORD_FOLD_DATA: undefined }; // (a mock throws on a missing export)
    const { FOLD_DATA_SHA256, ruledSource } = await import("./fold-data.ts");
    return {
      ...rest,
      WORD_FOLD_DATA: {
        path: "test/vectors/fold.json",
        sha256: FOLD_DATA_SHA256,
        load: ruledSource(),
      },
    };
  });
  const fold = await import("../src/names/fold.ts");
  if (on) await fold.loadWordFold();
  const { checkText } = await import("../src/tags/topics.ts");
  const { checkWord } = await import("../src/names/word.ts");
  const { checkName } = await import("../src/names/name.ts");
  return { fold, checkText, checkWord, checkName };
}

const inRanges = (ranges: readonly (readonly [number, number])[], cp: number) =>
  ranges.some(([lo, hi]) => cp >= lo && cp <= hi);
const release = foldData() as {
  unicode: string;
  nfkcCasefold: ([number, number, number[]] | [number, number, [number], number])[];
  never: Record<string, [number, number][]>;
  refusedText: [number, number][];
  refusedWord: [number, number][];
};
/** The refusal each group of `never` gives (word-fold.ts; the group names are the data format's, no code point). */
const NEVER_RULE: Record<string, string> = {
  controls: "control",
  privateUse: "private-use",
  surrogates: "surrogate",
  bidiControls: "bidi-control",
  invisibles: "invisible",
  tagCharacters: "tag-character",
};
/** A scalar's NFKC_Casefold, read from the data's rows (both forms). */
function mapped(cp: number): number[] {
  for (const row of release.nfkcCasefold) {
    const [lo, hi, to, step] = row;
    if (cp < lo || cp > hi) continue;
    if (step === undefined) return to;
    return (cp - lo) % step === 0 ? [(to[0] as number) + (cp - lo)] : [cp];
  }
  return [cp];
}
/**
 * The ruled fold of a vector input, read from the data: a character of `never` the mapping would change refuses (its
 * group's rule), else each scalar becomes its mapping. Enough for the list, whose inputs have no white space and no
 * combining-class reordering or composition (checked: the engine must agree, or this test fails).
 */
function ruledPerData(i: Input): Folded {
  const cps = [...str(i)].map((ch) => ch.codePointAt(0) as number);
  for (const cp of cps) {
    const m = mapped(cp);
    if (m.length === 1 && m[0] === cp) continue;
    for (const [g, ranges] of Object.entries(release.never))
      if (inRanges(ranges, cp)) return { ok: false, rule: NEVER_RULE[g] ?? g };
  }
  const out = String.fromCodePoint(...cps.flatMap(mapped));
  const prefixA = (out.match(/^a*/) as RegExpMatchArray)[0].length;
  return {
    ok: true,
    ...(prefixA > 0 ? { prefixA } : {}),
    cps: [...out.slice(prefixA)].map((ch) => hex(ch.codePointAt(0) as number)),
  };
}
/** The chain's word grammar on a ruled output, read from the release's table: 1–255 bytes, no refused scalar. */
function wordPerData(f: Folded): Grammar | null {
  if (!f.ok) return null;
  const w = str(f);
  const n = new TextEncoder().encode(w).length;
  if (n === 0 || n > 255) return { ok: false, code: 1 };
  return [...w].some((ch) => inRanges(release.refusedWord, ch.codePointAt(0) as number))
    ? { ok: false, code: 7 }
    : { ok: true };
}

describe("emoji vectors", { timeout: 60_000 }, () => {
  it("are the PM's list on the release's Unicode data", () => {
    expect(vectors.cases.map((c) => c.name)).toEqual([
      "heart+FE0F",
      "thumbs up + tone",
      "woman technologist",
      "family of four",
      "rainbow flag",
      "pirate flag",
      "flag Japan",
      "keycap one",
      "flag Scotland",
      "U+1FAE9 (Unicode 16)",
      "U+1FA7D (unassigned @18.0)",
      "255 B ending in family",
      "256 B ending in family",
    ]);
    expect(vectors.unicodeData).toBe(release.unicode);
    for (const c of vectors.cases)
      expect(new TextEncoder().encode(str(c.input)).length).toBe(c.bytes);
  });

  for (const on of [false, true])
    it(`through checkText, checkName, checkWord and foldWord, the fold ${on ? "on (efs/fold/1)" : "off (interim)"}`, async () => {
      const s = await sdk(on);
      expect(s.fold.FOLD_RULE).toBe(on ? "efs/fold/1" : "efs-sdk/fold/interim-ascii-1");
      const got = vectors.cases.map((c) => {
        const input = str(c.input);
        const name = s.checkName(input);
        let folded: Folded;
        try {
          const f = s.fold.foldWord(input);
          folded = f.ok
            ? {
                ok: true,
                ...(f.word.startsWith("a")
                  ? { prefixA: (f.word.match(/^a*/) as RegExpMatchArray)[0].length }
                  : {}),
                cps: [...f.word.replace(/^a*/, "")].map((ch) => hex(ch.codePointAt(0) as number)),
              }
            : { ok: false, rule: f.rule };
        } catch (e) {
          folded = { ok: false, rule: `threw ${(e as Error).message}` };
        }
        return {
          name: c.name,
          checkText: grammar(s.checkText(input)),
          checkName:
            name.status === "INVALID"
              ? { status: name.status, rule: name.rule }
              : { status: name.status },
          checkWord: grammar(s.checkWord(input)),
          foldWord: folded,
          thenCheckWord: folded.ok ? grammar(s.checkWord(str(folded))) : null,
        };
      });
      expect(got).toEqual(
        vectors.cases.map((c) => {
          const ruled = c.foldWord.ruled === PER_DATA ? ruledPerData(c.input) : c.foldWord.ruled;
          const want = on ? ruled : c.foldWord.interim;
          const ruledThen =
            c.ruledFoldThenCheckWord === PER_DATA ? wordPerData(ruled) : c.ruledFoldThenCheckWord;
          return {
            name: c.name,
            checkText: c.checkText,
            checkName: c.checkName,
            checkWord: c.checkWord,
            foldWord: want,
            // The interim fold changes no emoji, so its output's checkWord is the input's.
            thenCheckWord: on ? ruledThen : want.ok ? c.checkWord : null,
          };
        }),
      );
    });

  it("a row whose ruled result is written down doesn't depend on the data (nothing in it is mapped)", () => {
    for (const c of vectors.cases)
      if (c.foldWord.ruled !== PER_DATA)
        expect(ruledPerData(c.input), `${c.name}: mark it "${PER_DATA}"`).toEqual(c.foldWord.ruled);
  });

  it("scalar by scalar, the SDK refuses a character exactly when the release's tables do", async () => {
    const { checkText, checkWord } = await sdk(false);
    const scalars = new Set(
      vectors.cases.flatMap((c) => [...str(c.input)].map((ch) => ch.codePointAt(0) as number)),
    );
    expect(scalars.size).toBeGreaterThan(20);
    for (const cp of scalars) {
      const one = String.fromCodePoint(cp);
      const t = checkText(one);
      const w = checkWord(one);
      // text/1: a refused character is code 22 (a control) or 23 (U+2028, U+2029, a noncharacter); since the raw-text
      // release (contracts 06c8d97) bidi controls, invisibles and tag characters are admitted (flag Scotland's tags).
      expect(!t.ok && (t.code === 22 || t.code === 23), `text U+${hex(cp)}`).toBe(
        inRanges(release.refusedText, cp),
      );
      // topic-word: a refused character is code 7 (the ASCII outside the 39 is code 3, and none is in the list).
      expect(!w.ok && w.code === 7, `word U+${hex(cp)}`).toBe(inRanges(release.refusedWord, cp));
    }
  });
});
