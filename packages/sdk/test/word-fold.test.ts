// SPDX-License-Identifier: MIT
// The ruled word fold (NFKC_Casefold plus the white-space step; James 2026-11-26, Q53), built from pinned data only.
// NOT the active fold yet (foldWord stays interim until the contracts' data file is vendored). Until then these tests
// run the engine on two derivations of the data, each against ICU's own string fold (test/vectors/fold-icu-strings.json,
// docs/design/word-fold/strings.py) and the fold evaluation's vectors, and check that the two agree table for table:
//   - test/vectors/fold-data-contracts-6adebf5.json: the contracts' generator (contracts-v2 builder/unicode 6adebf5,
//     tools/unicode/out/fold.json, revision 2, from the pinned UCD 18.0.0 files), copied as is; not yet vendored;
//   - test/vectors/fold-data-icu-18.0.0.json: a second derivation from ICU 79.1 (docs/design/word-fold/fold-data.cpp
//     and fold-data.mjs).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { EfsFault } from "../src/core/errors.ts";
import { foldWord as interimFold } from "../src/names/fold.ts";
import {
  createWordFold,
  type FoldData,
  loadFoldData,
  WORD_FOLD_RULE,
} from "../src/names/word-fold.ts";
import { checkWord } from "../src/tags/topics.ts";

const read = (p: string) => readFileSync(join(import.meta.dirname, p), "utf8");
// Both derivations predate the emoji release (contracts cc2411b), which added emojiKept (the 31 emoji the fold maps to
// themselves; their word table refuses them): none here, so each derivation is tested as it was derived. The release's
// own file is tested in emoji-vectors.test.ts and fold-switch.test.ts.
const KEPT = { emojiKept: [] };
const ICU = { ...JSON.parse(read("vectors/fold-data-icu-18.0.0.json")), ...KEPT } as FoldData;
const CONTRACTS = {
  ...JSON.parse(read("vectors/fold-data-contracts-6adebf5.json")),
  ...KEPT,
} as FoldData;
const DERIVATIONS: [string, FoldData][] = [
  ["the contracts' file (6adebf5)", CONTRACTS],
  ["the ICU 79.1 derivation", ICU],
];
const fromHex = (h: string) =>
  h === "" ? "" : String.fromCodePoint(...h.split(" ").map((x) => Number.parseInt(x, 16)));
const hex = (s: string) =>
  [...s]
    .map((c) => (c.codePointAt(0) as number).toString(16).toUpperCase().padStart(4, "0"))
    .join(" ");

describe.each(DERIVATIONS)("with %s", (_name, DATA) => {
  const tables = loadFoldData(structuredClone(DATA));
  const ruled = createWordFold(tables);
  const fold = (w: string) => {
    const f = ruled.foldWord(w);
    if (!f.ok) throw new Error(f.rule);
    return f.word;
  };

  describe("toNFKC_Casefold from the pinned data agrees with ICU 79.1", () => {
    it("on every code point: NFC leaves each code point's mapping as the data has it", () => {
      const mapped = tables.nfkcCasefold;
      let checked = 0;
      for (let c = 0; c <= 0x10ffff; c++) {
        if (c >= 0xd800 && c <= 0xdfff) continue;
        const want = mapped.get(c) ?? [c];
        const got = ruled.toNfkcCasefold(String.fromCodePoint(c));
        if (got !== String.fromCodePoint(...want))
          expect(hex(got)).toBe(want.map((x) => x.toString(16)).join(" "));
        checked++;
      }
      expect(checked).toBe(0x110000 - 0x800);
    });

    it("on ICU's 2,000 string vectors (ordering, composition, blocking, Hangul)", () => {
      const { vectors } = JSON.parse(read("vectors/fold-icu-strings.json")) as {
        vectors: [string, string][];
      };
      expect(vectors.length).toBe(2000);
      const wrong = vectors.filter(([i, o]) => hex(ruled.toNfkcCasefold(fromHex(i))) !== o);
      expect(wrong).toEqual([]);
    });

    it.each([
      ["a multi-scalar mapping", "Straße", "strasse"],
      ["a ligature", "ﬁle", "file"],
      ["full width", "Ｔｅｓｌａ", "tesla"],
      ["a removal (ZWJ, VS16)", "❤\uFE0F", "❤"],
      ["final sigma (case fold, not lowercase)", "ΟΔΟΣ", "οδοσ"],
      ["decomposed to precomposed", "cafe\u0301", "caf\u00E9"],
      // a + U+0302 (230) + U+0323 (220): reordered to a U+0323 U+0302, then composed twice to U+1EAD.
      ["reordering then composition", "a\u0302\u0323", "\u1EAD"],
      // U+0958 is a composition exclusion: it decomposes and never recomposes.
      ["a composition exclusion", "\u0958", "\u0915\u093C"],
      ["Hangul LV", "\u1100\u1161", "\uAC00"],
      ["Hangul LVT", "\u1100\u1161\u11A8", "\uAC01"],
      ["Hangul LV + T", "\uAC00\u11A8", "\uAC01"],
      ["Hangul LV + T, the last T", "\uAC00\u11C2", "\uAC1B"],
      // U+11A7 is a vowel just below the first trailing consonant: it never composes.
      ["Hangul LV + U+11A7 stays", "\uAC00\u11A7", "\uAC00\u11A7"],
      ["Hangul LVT + T stays", "\uAC01\u11A8", "\uAC01\u11A8"],
      // U+11C3 is just past the last modern trailing consonant: it never composes.
      ["Hangul LV + U+11C3 stays", "\uAC00\u11C3", "\uAC00\u11C3"],
      ["a Hangul syllable stays", "\uAC01", "\uAC01"],
      ["Kelvin and Angstrom signs", "\u212A\u212B", "k\u00E5"],
      // The mapping applies to the text as typed, then NFC (DerivedNormalizationProps.txt: "apply NFC after mapping
      // each character"; ICU 79.1 gives this). U+1FB3 maps to alpha + iota, and U+0301 then composes with the iota.
      // Mapping NFD(X) instead (the contracts' test reference, tools/test/unicode-nfc-ref.mjs) gives U+03AC U+03B9.
      ["mapped as typed, not after NFD", "\u1FB3\u0301", "\u03B1\u03AF"],
      // Unassigned code points are admitted (James, 2026-12-10) and map to themselves, except the unassigned
      // Default_Ignorables, which NFKC_CF removes.
      ["an unassigned code point stays", "a\u0378b", "a\u0378b"],
      ["an unassigned default-ignorable is removed", "a\u2065b", "ab"],
    ])("%s", (_label, input, want) => {
      expect(ruled.toNfkcCasefold(input)).toBe(want);
    });
  });

  describe("foldWord (ruled): the white-space step, refusals, NFKC_Casefold, then both again", () => {
    it("is named", () => {
      expect(ruled.rule).toBe(WORD_FOLD_RULE);
      expect(WORD_FOLD_RULE).toBe("efs/fold/1");
      expect(ruled.unicode).toBe("18.0.0");
    });

    it.each([
      ["東京\u3000都", "東京_都"], // U+3000 inside: one underscore
      ["\u3000tesla\u00A0", "tesla"], // trimmed at both ends
      ["model\u2003_ y", "model_y"],
      ["Ｍｙ Ｎｏｔｅｓ", "my_notes"],
      ["ﷺ", "صلى_الله_عليه_وسلم"], // the fold makes spaces; the second white-space step joins them
      ["model＿y", "model_y"], // a full-width low line folds to an underscore and stays
      // The white-space step runs before the fold: U+FF3F is not yet an underscore there, so it doesn't join the run.
      ["a＿ b", "a__b"],
      // The emoji release (contracts cc2411b, emoji-ids.md §2.2): a joiner after a virama, and U+200C between two
      // joining letters, are kept; elsewhere a joiner is removed (never refused).
      ["क\u094D\u200Dष", "क\u094D\u200Dष"],
      ["می\u200Cخواهم", "می\u200Cخواهم"],
      ["te\u200Dsla", "tesla"],
      ["te\u200Csla", "tesla"],
    ])("%j folds to %j", (typed, word) => {
      expect(fold(typed)).toBe(word);
    });

    it("a run of white space and the underscores touching it is one underscore; other underscores stay", () => {
      for (const typed of [
        "a_ b",
        "a _b",
        "a__ b",
        "a b",
        "a \t_ _\u3000b",
        "a_\u3000b",
        "a\u00A0_b",
        "a\u2028b",
      ])
        expect(fold(typed)).toBe("a_b");
      for (const [typed, word] of [
        ["a__b", "a__b"],
        ["__init__", "__init__"],
        ["_tesla", "_tesla"],
        ["\u3000_tesla", "_tesla"],
        ["tesla_ ", "tesla_"],
        ["a_b_ c", "a_b_c"],
      ])
        expect(fold(typed as string)).toBe(word);
    });

    it.each([
      ["abc\u202Edef", "bidi-control"],
      ["abc\u200F", "bidi-control"],
      ["\u061Cx", "bidi-control"],
      ["te\u200Bsla", "invisible"],
      ["te\u00ADsla", "invisible"],
      ["te\u2060sla", "invisible"],
      ["\uFEFFtesla", "invisible"],
      // A tag character outside a flag (emoji-ids.md §3.2): a flag of six tag characters and no end tag, and a capital.
      ["🏴\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}", "tag-character"],
      ["🏴\u{E0067}\u{E0042}\u{E0073}\u{E007F}", "tag-character"],
    ])("%j is refused (%s), never stripped, naming the character", (typed, rule) => {
      // The character, where it stands among the typed code points (PM ruling A, 2026-12-11).
      const cps = [...typed].map((ch) => ch.codePointAt(0) as number);
      const index = cps.findIndex(
        (c) =>
          c === 0x202e ||
          c === 0x200f ||
          c === 0x061c ||
          c === 0x200b ||
          c === 0x00ad ||
          c === 0x2060 ||
          c === 0xfeff ||
          (c >= 0xe0000 && c <= 0xe007f),
      );
      expect(ruled.foldWord(typed)).toEqual({ ok: false, rule, index, codePoint: cps[index] });
    });

    it("refuses exactly the rule 3 lists, and not their neighbours", () => {
      const lists: [string, number[]][] = [
        [
          "bidi-control",
          [
            0x061c, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068,
            0x2069,
          ],
        ],
        ["invisible", [0x200b, 0x2060, 0x2061, 0x2062, 0x2063, 0x2064, 0xfeff, 0x00ad, 0x180e]],
        ["tag-character", [0xe0001, 0xe0020, 0xe0050, 0xe007f]],
      ];
      for (const [rule, cps] of lists)
        for (const c of cps)
          expect(ruled.foldWord(`a${String.fromCodePoint(c)}b`)).toEqual({
            ok: false,
            rule,
            index: 1,
            codePoint: c,
          });
      for (const c of [
        0x061b, 0x061d, 0x200a, 0x200c, 0x200d, 0x2029, 0x202f, 0x2065, 0x206a, 0x00ac, 0x180d,
        0x180f,
      ])
        expect(ruled.foldWord(`a${String.fromCodePoint(c)}b`).ok).toBe(true);
      for (const c of [0xe0000, 0xe0002, 0xe001f, 0xe0080])
        expect(ruled.foldWord(`a${String.fromCodePoint(c)}b`)).toEqual({ ok: true, word: "ab" }); // removed
    });

    it("leaves what the chain refuses in place: controls, private use, noncharacters", () => {
      expect(fold("a\u0001b")).toBe("a\u0001b");
      expect(checkWord("a\u0001b")).toMatchObject({ ok: false, code: 3 });
      expect(fold("a\uFDD0b")).toBe("a\uFDD0b");
      expect(checkWord("a\uFDD0b")).toMatchObject({ ok: false, code: 7 });
      // Private use: today's chain table admits it; the new table (refusedWord, rule 3) refuses it.
      expect(fold("a\uE000b")).toBe("a\uE000b");
      expect(DATA.refusedWord.some(([lo, hi]) => lo <= 0xe000 && 0xe000 <= hi)).toBe(true);
      // U+0085 is White_Space: the white-space step makes it an underscore.
      expect(fold("a\u0085b")).toBe("a_b");
    });

    it("loads the unassigned table and never refuses with it (James, 2026-12-10: admit)", () => {
      for (const c of [0x0378, 0x2065, 0xe0000, 0x10fffe, 0x50000]) {
        expect(DATA.unassigned.some(([lo, hi]) => lo <= c && c <= hi)).toBe(true);
        expect(ruled.foldWord(`a${String.fromCodePoint(c)}b`).ok).toBe(true);
      }
      expect(fold("a\u{50000}b")).toBe("a\u{50000}b");
    });

    it("refuses before the fold exactly the characters of never that the fold would change", () => {
      const refused = [...tables.refusedBeforeFold].sort(([a], [b]) => a - b);
      const want: [number, string][] = [];
      for (const [g, rule] of [
        ["bidiControls", "bidi-control"],
        ["invisibles", "invisible"],
        ["tagCharacters", "tag-character"],
      ] as const)
        for (const [lo, hi] of DATA.never[g] as [number, number][])
          for (let c = lo; c <= hi; c++) want.push([c, rule]);
      expect(refused).toEqual(want.sort(([a], [b]) => a - b));
      expect(refused.length).toBe(118);
    });

    it.each([0xd800, 0xdfff])("refuses lone surrogate %i at its typed code point index", (cp) => {
      expect(ruled.foldWord(`😀${String.fromCharCode(cp)}`)).toEqual({
        ok: false,
        rule: "surrogate",
        index: 1,
        codePoint: cp,
      });
    });

    it("isFolded: a word is its own fold", () => {
      expect(ruled.isFolded("tesla")).toBe(true);
      expect(ruled.isFolded("straße")).toBe(false);
      expect(ruled.isFolded("Tesla")).toBe(false);
      expect(ruled.isFolded("a\u202Eb")).toBe(false);
      expect(ruled.isFolded("日本語")).toBe(true);
    });
  });

  describe("the ruled fold extends the interim one: every all-ASCII word folds the same", () => {
    it("on the interim's vectors and 5,000 random ASCII strings", () => {
      const words = [
        "Notes",
        "My Notes",
        "  notes  ",
        "\tTabbed\t",
        "a  \t  b",
        "model _ y",
        "a_ b",
        "a _b",
        "_ tesla",
        "model__y",
        "__init__",
        "a\nb",
        "   ",
        "",
      ];
      let seed = 20261210;
      const next = () => {
        seed = (seed * 1103515245 + 12345) & 0x7fffffff;
        return seed;
      };
      const alphabet = "Aa Zz_\t\n\r\x0b\x0c09-.~/()\x00\x7f";
      for (let i = 0; i < 5000; i++) {
        let w = "";
        for (let n = next() % 10; n >= 0; n--) w += alphabet[next() % alphabet.length];
        words.push(w);
      }
      for (const w of words) expect(ruled.foldWord(w)).toEqual(interimFold(w));
    });
  });

  describe("the fold evaluation's vectors (rule B, docs/design/fold-evaluation/vectors.json)", () => {
    const { vectors } = JSON.parse(read("../../../docs/design/fold-evaluation/vectors.json")) as {
      vectors: { label: string; input: string; B: { word?: string; refused?: string } }[];
    };
    // The evaluation refused these before the fold; the ruled fold refuses the same characters.
    const FOLD_REFUSES: Record<string, string> = {
      "bidi-override": "bidi-control",
      rlm: "bidi-control",
      zwsp: "invisible",
      "soft-hyphen": "invisible",
      "word-joiner": "invisible",
    };
    // Refused by the evaluation's own pre-fold check for unassigned code points. James ruled 2026-12-10: admit. The
    // fold maps it to itself. And the joiners the emoji release keeps (contracts cc2411b, emoji-ids.md §2): the
    // evaluation removed them; the fold now returns each of these as typed.
    const UNASSIGNED = new Set(["unassigned", "persian-zwnj", "devanagari-zwj", "emoji-zwj"]);
    it.each(vectors)("$label", ({ label, input, B }) => {
      const f = ruled.foldWord(input);
      if (label in FOLD_REFUSES) {
        expect(f).toMatchObject({ ok: false, rule: FOLD_REFUSES[label] });
        if (!f.ok) expect([...input][f.index as number]?.codePointAt(0)).toBe(f.codePoint);
        return;
      }
      if (!f.ok) throw new Error(`refused ${f.rule}`);
      if (UNASSIGNED.has(label)) expect(f.word).toBe(input);
      else if (B.word !== undefined) expect(f.word).toBe(B.word);
      // Every other refusal of the evaluation is the word grammar's, after the fold (a slash, `..`, an address, a
      // leading mark, the length, private use, a noncharacter, a control): checkWord, or a rule the SDK's word check
      // adds. The fold itself gives a word, and folding it again changes nothing.
      expect(fold(f.word)).toBe(f.word);
    });
  });

  describe("the word-character vectors' folded words (docs/design/word-characters/vectors.json)", () => {
    const { vectors } = JSON.parse(read("../../../docs/design/word-characters/vectors.json")) as {
      vectors: { typed: string; folded: string; note: string }[];
    };
    // Superseded by the emoji release (contracts cc2411b, emoji-ids.md §2, §3): joiners in context and whole flags are
    // kept, so each of these folds to itself.
    const KEPT_AS_TYPED = new Set([
      "Persian with ZWNJ (the fold removes it)",
      "ZWJ sequence (the fold removes the joiners)",
      "Scotland flag (tag characters: refused)",
      "England flag (tag characters: refused)",
      "Wales flag (tag characters: refused)",
    ]);
    it.each(vectors)("$note", ({ typed, folded, note }) => {
      const f = ruled.foldWord(typed);
      if (KEPT_AS_TYPED.has(note)) {
        expect(f).toEqual({ ok: true, word: typed });
        return;
      }
      if (!f.ok) {
        // A character the fold refuses (never stripped): the evaluation's own pre-fold refusals.
        expect(f.rule).toMatch(/^(bidi-control|invisible|tag-character)$/);
        return;
      }
      expect(f.word).toBe(folded);
    });
  });
});

describe("the two derivations agree table for table", () => {
  const c = loadFoldData(structuredClone(CONTRACTS));
  const i = loadFoldData(structuredClone(ICU));
  type Table = { lo: Uint32Array; hi: Uint32Array; values: unknown[] };
  // Ranges, merged where adjacent ranges carry the same value, so the two files' row splits don't matter.
  const merged = (t: Table) => {
    const out: [number, number, unknown][] = [];
    t.lo.forEach((lo, k) => {
      const hi = t.hi[k] as number;
      const v = t.values[k];
      const last = out[out.length - 1];
      if (last && last[1] === lo - 1 && last[2] === v) last[1] = hi;
      else out.push([lo, hi, v]);
    });
    return out;
  };
  it("nfkcCasefold, per code point (run rows expanded)", () => {
    expect(c.nfkcCasefold.size).toBe(i.nfkcCasefold.size);
    const differ = [...c.nfkcCasefold].filter(
      ([cp, to]) => JSON.stringify(i.nfkcCasefold.get(cp)) !== JSON.stringify(to),
    );
    expect(differ).toEqual([]);
  });
  // The NFC tables (decomposition, ccc, composition) are names/nfc.ts's, not the fold's: compared as data.
  it("decomposition, ccc and composition (as data)", () => {
    expect(CONTRACTS.decomposition).toEqual(ICU.decomposition);
    expect(CONTRACTS.composition).toEqual(ICU.composition);
    const flat = (rows: unknown) => {
      const out: [number, number, number][] = [];
      for (const [lo, hi, v] of rows as [number, number, number][]) {
        const last = out[out.length - 1];
        if (last && last[1] === lo - 1 && last[2] === v) last[1] = hi;
        else out.push([lo, hi, v]);
      }
      return out;
    };
    expect(flat(CONTRACTS.ccc)).toEqual(flat(ICU.ccc));
  });
  it.each(["whiteSpace", "refusedWord", "refusedText", "unassigned"] as const)("%s", (k) => {
    expect(merged(c[k])).toEqual(merged(i[k]));
  });
  it.each(Object.keys(CONTRACTS.never) as (keyof FoldData["never"])[])("never.%s", (g) => {
    expect(merged(c.never[g])).toEqual(merged(i.never[g]));
  });
  it("leftToSdk, and what the fold refuses", () => {
    expect([...c.leftToSdk]).toEqual([...i.leftToSdk]);
    expect([...c.refusedBeforeFold].sort(([a], [b]) => a - b)).toEqual(
      [...i.refusedBeforeFold].sort(([a], [b]) => a - b),
    );
  });
});

describe("loadFoldData refuses anything but the agreed shape, loudly", () => {
  const fault = (
    mutate: (d: FoldData & Record<string, unknown>) => void,
    message: RegExp,
    base: FoldData,
  ) => {
    const d = structuredClone(base) as FoldData & Record<string, unknown>;
    mutate(d);
    let thrown: unknown;
    try {
      loadFoldData(d);
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(EfsFault);
    expect((thrown as EfsFault).code).toBe("INVARIANT");
    expect((thrown as EfsFault).message).toMatch(message);
  };
  it.each(DERIVATIONS)("accepts %s", (_name, data) => {
    const t = loadFoldData(structuredClone(data));
    expect(t.unicode).toBe("18.0.0");
  });
  type Mutate = (d: FoldData & Record<string, unknown>) => void;
  const run = (d: FoldData, step: number) =>
    d.nfkcCasefold.findIndex((r) => r.length === 4 && r[3] === step);
  // On the contracts' file, which has both row forms.
  it.each<[string, Mutate, RegExp]>([
    [
      "a run with step 0",
      (d) => ((d.nfkcCasefold[run(d, 1)] as unknown[])[3] = 0),
      /has a step below 1/,
    ],
    [
      "a run whose hi is off its step",
      (d) => {
        const row = d.nfkcCasefold[run(d, 2)] as [number, number, number[], number];
        row[1] += 1;
      },
      /hi is not lo plus a whole number of steps/,
    ],
    [
      "a run with two start scalars",
      (d) => ((d.nfkcCasefold[run(d, 1)] as unknown[])[2] = [0x61, 0x62]),
      /is a run with more than one start scalar/,
    ],
    [
      "a run past the last scalar",
      (d) => d.nfkcCasefold.push([0x10fff0, 0x10fff1, [0x10ffff], 1]),
      /maps U\+10FFF1 outside the scalars/,
    ],
    [
      "a code point in two rows (a row inside a run's gap moved onto the run)",
      (d) => {
        // [U+02B0, U+02B2, [h], 2] covers U+02B0 and U+02B2; the row for U+02B1 sits in its gap.
        const row = d.nfkcCasefold.find((r) => r[0] === 0x2b1 && r[1] === 0x2b1) as number[];
        row[0] = 0x2b2;
        row[1] = 0x2b2;
      },
      /covers U\+02B2, which a row before covers/,
    ],
    [
      "rows out of order",
      (d) => {
        const [a, b] = [d.nfkcCasefold[0], d.nfkcCasefold[1]];
        d.nfkcCasefold[0] = b as never;
        d.nfkcCasefold[1] = a as never;
      },
      /nfkcCasefold\[1\] does not ascend by lo/,
    ],
    [
      "notes that are not a string",
      (d) => ((d as Record<string, unknown>)["notes"] = 1),
      /notes is not a string/,
    ],
    ["no unassigned", (d) => delete (d as Partial<FoldData>).unassigned, /no unassigned/],
    ["never that is not an object", (d) => (d.never = [] as never), /never is not an object/],
    [
      "an unknown never group",
      (d) => ((d.never as Record<string, unknown>)["emoji"] = []),
      /never has an unknown group emoji/,
    ],
    [
      "a missing never group",
      (d) => delete (d.never as Partial<FoldData["never"]>).invisibles,
      /never has no invisibles/,
    ],
    [
      "never groups that overlap",
      (d) => (d.never.tagCharacters = [[0x200b, 0x200b]]),
      /never\.invisibles and never\.tagCharacters both hold U\+200B/,
    ],
    [
      "a never group holding an unassigned code point",
      (d) => (d.never.tagCharacters = [[0x0378, 0x0378]]),
      /never\.tagCharacters holds U\+0378, which is unassigned/,
    ],
    [
      "a mapping into a never group the fold keeps (private use)",
      (d) => ((d.nfkcCasefold[0] as unknown[])[2] = [0xe000]),
      /maps to U\+E000, which is in never\.privateUse/,
    ],
  ])("%s", (_label, mutate, message) => {
    fault(mutate, message, CONTRACTS);
  });
  // On the ICU derivation (list rows only).
  it.each<[string, Mutate, RegExp]>([
    ["not an object", () => {}, /x/],
    ["another Unicode version", (d) => (d.unicode = "17.0.0"), /Unicode 17\.0\.0, not 18\.0\.0/],
    ["a missing table", (d) => delete (d as Partial<FoldData>).whiteSpace, /no whiteSpace/],
    // the NFC tables are optional here (names/nfc.ts has them; codegen checks them)
    [
      "no NFC tables is fine",
      (d) => {
        delete d.decomposition;
        delete d.ccc;
        delete d.composition;
        d.unicode = "17.0.0";
      },
      /Unicode 17\.0\.0/,
    ],
    ["an unknown field", (d) => (d["extra"] = 1), /unknown field extra/],
    ["no sources", (d) => (d.sources = []), /no sources/],
    ["a source without a sha-256", (d) => (d.sources[0] = { file: "x", sha256: "AB" }), /sha256/],
    [
      "unsorted ranges",
      (d) => d.whiteSpace.reverse(),
      /whiteSpace\[1\] is not sorted after the row before, or overlaps it/,
    ],
    [
      "overlapping ranges",
      (d) => {
        const r = d.refusedWord[1] as [number, number];
        r[0] = (d.refusedWord[0] as [number, number])[1];
      },
      /refusedWord\[1\] is not sorted/,
    ],
    ["lo > hi", (d) => (d.whiteSpace[0] = [0x20, 0x09]), /whiteSpace\[0\] has lo > hi/],
    ["a range end past U+10FFFF", (d) => d.refusedText.push([0x110000, 0x110001]), /outside/],
    [
      "a mapping to a surrogate",
      (d) => ((d.nfkcCasefold[0] as unknown[])[2] = [0xd800]),
      /nfkcCasefold\[0\] mapping is not a list of scalars/,
    ],
    [
      "a mapping that maps again",
      (d) => ((d.nfkcCasefold[0] as unknown[])[2] = [0x41]),
      /maps to U\+0041, which maps again/,
    ],
    [
      "a mapping to a character the fold refuses",
      (d) => {
        // A file that leaves U+202E unmapped (it is Default_Ignorable: NFKC_CF removes it) and maps A to it.
        d.nfkcCasefold = d.nfkcCasefold.filter(([lo, hi]) => !(lo <= 0x202e && 0x202e <= hi));
        (d.nfkcCasefold[0] as unknown[])[2] = [0x202e];
      },
      /maps to U\+202E, which is in never\.bidiControls/,
    ],
    [
      "unsorted leftToSdk",
      (d) => d.leftToSdk.reverse(),
      /leftToSdk\[1\] is not sorted, or repeats/,
    ],
  ])("%s", (label, mutate, message) => {
    if (label === "not an object") {
      expect(() => loadFoldData(null)).toThrow(/fold data: not an object/);
      return;
    }
    fault(mutate, message, ICU);
  });
});
