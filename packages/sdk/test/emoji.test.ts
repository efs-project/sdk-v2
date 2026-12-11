// SPDX-License-Identifier: MIT
// Emoji through checkText, checkName, checkWord and foldWord (test/vectors/emoji.json: the PM's list, which the client
// and the contracts dev run too, keyed on `name`), with the word fold off (this build's interim fold) and on (the
// next release's fold data injected as generated WORD_FOLD_DATA, as in fold-flipped.test.ts). Then, scalar by scalar,
// the SDK's character refusals against the release's own tables (refusedText, refusedWord of contracts af45da8's
// fold.json, test copy), so the SDK and the chain agree on every scalar of the list.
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
  chainRefuses: { text: string[]; word: string[] };
  foldWord: { interim: Folded; ruled: Folded };
  ruledFoldThenCheckWord: Grammar | null;
}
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
  refusedText: [number, number][];
  refusedWord: [number, number][];
};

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
          const want = on ? c.foldWord.ruled : c.foldWord.interim;
          return {
            name: c.name,
            checkText: c.checkText,
            checkName: c.checkName,
            checkWord: c.checkWord,
            foldWord: want,
            // The interim fold changes no emoji, so its output's checkWord is the input's.
            thenCheckWord: on ? c.ruledFoldThenCheckWord : want.ok ? c.checkWord : null,
          };
        }),
      );
    });

  it("chainRefuses is the release's tables on each input", () => {
    for (const c of vectors.cases) {
      const cps = [...str(c.input)].map((ch) => ch.codePointAt(0) as number);
      expect(
        {
          text: cps.filter((cp) => inRanges(release.refusedText, cp)).map(hex),
          word: cps.filter((cp) => inRanges(release.refusedWord, cp)).map(hex),
        },
        c.name,
      ).toEqual(c.chainRefuses);
    }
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
      // text/1: a refused character is code 22 (a control) or 23 (bidi, invisible, noncharacter).
      expect(!t.ok && (t.code === 22 || t.code === 23), `text U+${hex(cp)}`).toBe(
        inRanges(release.refusedText, cp),
      );
      // topic-word: a refused character is code 7 (the ASCII outside the 39 is code 3, and none is in the list).
      expect(!w.ok && w.code === 7, `word U+${hex(cp)}`).toBe(inRanges(release.refusedWord, cp));
    }
  });
});
