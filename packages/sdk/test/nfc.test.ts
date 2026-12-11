// SPDX-License-Identifier: MIT
// The SDK's NFC at the chain's pinned Unicode (src/names/nfc.ts): every word of the contracts' nfc.json (Unicode
// 18.0.0), the Hangul arithmetic, blocking and ordering, code points the pin doesn't assign, and agreement with the
// ruled fold's own NFC (word-fold.ts) over the same vendored fold.json.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hexToString } from "viem";
import { describe, expect, it } from "vitest";
import type { Hex } from "../src/core/hex.ts";
import { checkName } from "../src/names/name.ts";
import { isNfc, NFC_UNICODE, nfcScalars, nfdScalars, toNfc } from "../src/names/nfc.ts";
import { createWordFold, type FoldData, loadFoldData } from "../src/names/word-fold.ts";
import { checkWord } from "../src/tags/topics.ts";

const IN = join(import.meta.dirname, "../../../protocol-inputs/contracts");
const json = (p: string) => JSON.parse(readFileSync(join(IN, p), "utf8"));
const vectors = json("test/vectors/nfc.json") as { unicode: string; nfc: Hex[]; notNfc: Hex[] };
const fold = json("test/vectors/fold.json") as FoldData;
const words = (hs: readonly Hex[]) => hs.map((h) => hexToString(h));
const cps = (s: string) => [...s].map((c) => c.codePointAt(0) as number);

describe("NFC at the pin (nfc.json, Unicode 18.0.0)", () => {
  it("pins the chain's version", () => {
    expect(NFC_UNICODE).toBe("18.0.0");
    expect(vectors.unicode).toBe(NFC_UNICODE);
    expect(fold.unicode).toBe(NFC_UNICODE);
    expect(json("release/release.json").constants.topics.nfc.unicode).toBe(NFC_UNICODE);
  });

  it("every word of nfc is its own NFC; no word of notNfc is", () => {
    expect(words(vectors.nfc).filter((w) => !isNfc(w) || toNfc(w) !== w)).toEqual([]);
    expect(words(vectors.notNfc).filter((w) => isNfc(w))).toEqual([]);
  });

  it("the NFC of a notNfc word is NFC, and NFC is idempotent", () => {
    for (const w of words(vectors.notNfc)) {
      const n = toNfc(w);
      expect(n, w).not.toBe(w);
      expect(isNfc(n), w).toBe(true);
      expect(toNfc(n), w).toBe(n);
    }
  });

  it("agrees with the ruled fold's own NFC (word-fold.ts) over the vendored fold.json, on every vector word", () => {
    const ruled = createWordFold(loadFoldData(structuredClone(fold)));
    for (const w of words([...vectors.nfc, ...vectors.notNfc]))
      expect(toNfc(w), w).toBe(ruled.toNfc(w));
  });

  it("Hangul is the §3.12 arithmetic: LV, LVT, and a syllable decomposed and recomposed", () => {
    expect(toNfc("가")).toBe("가");
    expect(toNfc("각")).toBe("각");
    expect(toNfc("각")).toBe("각");
    expect(nfdScalars([0xd7a3])).toEqual([0x1112, 0x1175, 0x11c2]);
    expect(isNfc("힣")).toBe(true);
    expect(isNfc("가")).toBe(false);
  });

  it("orders marks canonically and composes only what nothing blocks", () => {
    // e + acute (230) + dot below (220): ordered to dot below first, then ẹ composes, then acute blocks nothing more
    expect(cps(toNfc("ẹ́"))).toEqual([0x1eb9, 0x0301]);
    // a starter between them blocks: e, x, acute stays decomposed against e
    expect(toNfc("ex́")).toBe("ex́");
    expect(toNfc("é")).toBe("é");
    // a singleton decomposition never recomposes (Ω OHM SIGN → Ω)
    expect(toNfc("Ω")).toBe("Ω");
    // a composition exclusion stays decomposed (U+0958 → U+0915 U+093C)
    expect(cps(toNfc("क़"))).toEqual([0x0915, 0x093c]);
  });
});

describe("a code point the pin doesn't assign: a starter with no mapping, whatever the engine's Unicode", () => {
  // every range of fold.json `unassigned` (lo, hi and the middle), noncharacters included
  const unassigned = fold.unassigned.flatMap(([lo, hi]) => [lo, hi, lo + ((hi - lo) >> 1)]);

  it("next to a combining mark it is left untouched, never composed, and it blocks reordering", () => {
    expect(unassigned.length).toBeGreaterThan(700);
    for (const u of unassigned) {
      const s = String.fromCodePoint(u);
      // a then U then acute: the acute can't reach a past the starter U, and U composes with nothing
      expect(cps(toNfc(`a${s}́`)), u.toString(16)).toEqual([0x61, u, 0x0301]);
      // acute (230), U, dot below (220): U is a starter (class 0), so the two marks are never swapped across it
      expect(nfcScalars([0x0301, u, 0x0323]), u.toString(16)).toEqual([0x0301, u, 0x0323]);
      expect(isNfc(`${s}́`), u.toString(16)).toBe(true);
    }
  });

  it("the word grammar admits such a word (not code 14) when the chain does", () => {
    // U+0378 is unassigned at 18.0.0 and not in the refused table: the chain admits it
    expect(checkWord("a͸́")).toMatchObject({ ok: true });
    expect(checkWord("͸́")).toMatchObject({ ok: true });
  });
});

describe("the name grammar's nfc flag is the pinned NFC too", () => {
  it("for the 15 words the engine's Unicode 17 can't judge, and a plain pair", () => {
    for (const w of words(vectors.notNfc).slice(0, 2000)) {
      const c = checkName(w);
      if (c.status === "VALID") expect(c.nfc, w).toBe(false);
    }
    expect(checkName("é")).toMatchObject({ status: "VALID", nfc: false });
    expect(checkName("é")).toMatchObject({ status: "VALID", nfc: true });
  });
});

describe("where the engine's normalize() and the pinned NFC disagree (a Node upgrade shows up here)", () => {
  // Every word and name vector the SDK has: nfc.json (both lists), topics.json words (and flat), names.json names
  // (and flat), the SDK's conformance names, the link vectors' target words and names, and the fold's ICU strings.
  const strict = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const fromHex = (h: string): string | null => {
    try {
      return strict.decode(Buffer.from(h.slice(2), "hex"));
    } catch {
      return null;
    }
  };
  const read = (p: string) => JSON.parse(readFileSync(join(import.meta.dirname, p), "utf8"));
  const topics = json("test/vectors/topics.json");
  const names = json("test/vectors/names.json");
  const hexes: string[] = [
    ...vectors.nfc,
    ...vectors.notNfc,
    ...topics.words.map((w: { hex: string }) => w.hex),
    ...topics.flat.words.hex,
    ...names.names.map((n: { hex: string }) => n.hex),
    ...names.flat.hex,
    ...read("../../../conformance/vectors/names.json").vectors.map((v: { hex: string }) => v.hex),
  ];
  const strings: string[] = [
    ...read("vectors/links.json").cases.flatMap(
      (c: { expect?: { target?: { names?: string[]; words?: string[] } } }) => [
        ...(c.expect?.target?.names ?? []),
        ...(c.expect?.target?.words ?? []),
      ],
    ),
    ...read("vectors/fold-icu-strings.json").vectors.flatMap((v: string[]) =>
      v.map((h) =>
        h === "" ? "" : String.fromCodePoint(...h.split(" ").map((x) => Number.parseInt(x, 16))),
      ),
    ),
  ];
  const all = [
    ...new Set([...hexes.map(fromHex).filter((s): s is string => s !== null), ...strings]),
  ];
  const hex = (s: string) => `0x${Buffer.from(s, "utf8").toString("hex")}`;
  const disagree = all
    .filter((s) => toNfc(s) !== s.normalize("NFC"))
    .map(hex)
    .sort();
  // of those, the words the two call NFC or not differently (code 14's question)
  const verdicts = all
    .filter((s) => isNfc(s) !== (s.normalize("NFC") === s))
    .map(hex)
    .sort();

  it(`on this engine (Unicode ${process.versions["unicode"]}): exactly the listed words`, () => {
    expect(all.length).toBeGreaterThan(33_000);
    if (process.env["EFS_WRITE_NFC_ENGINE"] === "1")
      writeFileSync(
        join(import.meta.dirname, "vectors/nfc-engine-disagrees.json"),
        `${JSON.stringify({ ...ENGINE_DISAGREES, unicode: process.versions["unicode"], count: disagree.length, disagree }, null, 2)}\n`,
      );
    const want = read("vectors/nfc-engine-disagrees.json");
    // Node 24 (Unicode 17.0): 87 words whose NFC differs; 18 of them judged NFC or not differently: nfc.json's 15
    // Unicode-18 words, and 3 of the fold's ICU 79.1 strings (not words: capitals, a symbol)
    expect(want.count).toBe(87);
    expect(verdicts.every((v) => want.disagree.includes(v))).toBe(true);
    expect(verdicts.filter((v) => vectors.notNfc.includes(v as Hex))).toHaveLength(15);
    expect(verdicts.filter((v) => !vectors.notNfc.includes(v as Hex))).toEqual([
      "0x6ee2878df09684a9f090bb8bf09d899046",
      "0xe0a397f09d899cf090b5ab",
      "0xe1b39ef09d8a80e28985",
    ]);
    expect({ unicode: process.versions["unicode"], count: disagree.length, disagree }).toEqual({
      unicode: want.unicode,
      count: want.count,
      disagree: want.disagree,
    });
  });
});

/** The fixture's header (regenerate with EFS_WRITE_NFC_ENGINE=1 after an engine upgrade, and say why it moved). */
const ENGINE_DISAGREES = {
  schema: "efs-sdk/nfc-engine-disagrees/1",
  note: "Words and names (0x + UTF-8 hex) from every word and name vector the SDK has (test/nfc.test.ts lists them) whose NFC by the engine's String.prototype.normalize differs from the SDK's NFC at the chain's pin (Unicode 18.0.0, src/names/nfc.ts). The SDK never uses the engine's answer for anything the chain decides; this list only makes an engine upgrade visible. Regenerate with EFS_WRITE_NFC_ENGINE=1.",
};
