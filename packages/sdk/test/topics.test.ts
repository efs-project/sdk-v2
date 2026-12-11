// SPDX-License-Identifier: MIT
// Topics against the contracts' own vectors (test/vectors/topics.json and numbers.json): the word and text grammars
// with the chain's refusal codes (TopicProfile.wordRefusal / textRefusal), word-page, path, text and property ids,
// the binding number's law, and the exact actions every EfsTopics builder writes.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { encodeAbiParameters, hexToBytes, keccak256, toBytes } from "viem";
import { describe, expect, it } from "vitest";
import { actionsHash } from "../src/actions/plan.ts";
import type { ActionData } from "../src/actions/types.ts";
import type { Hex } from "../src/core/hex.ts";
import { ACTION, MAX_STRENGTH, PURPOSES } from "../src/generated/constants.ts";
import {
  broaderAction,
  checkText,
  checkWord,
  childId,
  denyAction,
  labelActions,
  labelKey,
  numberOf,
  pathId,
  propertyAction,
  propertyKey,
  registerPathActions,
  sameAction,
  strengthOf,
  type TopicTypes,
  tagAction,
  textRecordId,
  untagAction,
  wordPageId,
} from "../src/tags/topics.ts";

const IN = join(import.meta.dirname, "../../../protocol-inputs/contracts/test/vectors");
const topics = JSON.parse(readFileSync(join(IN, "topics.json"), "utf8"));
const numbers = JSON.parse(readFileSync(join(IN, "numbers.json"), "utf8"));
const fold = JSON.parse(readFileSync(join(IN, "fold.json"), "utf8")) as {
  refusedWord: [number, number][];
  refusedText: [number, number][];
};
const nfc = JSON.parse(readFileSync(join(IN, "nfc.json"), "utf8")) as {
  nfc: string[];
  notNfc: string[];
};
const isScalar = (c: number) => c >= 0x80 && c <= 0x10ffff && !(c >= 0xd800 && c <= 0xdfff);
const inTable = (t: [number, number][], c: number) => t.some(([lo, hi]) => c >= lo && c <= hi);
const T: TopicTypes = {
  word: topics.typeIds["topic-word/1"],
  path: topics.typeIds["topic/1"],
  text: topics.typeIds["text/1"],
};
const bytes = (h: string) => hexToBytes(h as Hex);
const bodiesHash = (bodies: readonly Hex[]) =>
  keccak256(encodeAbiParameters([{ type: "bytes[]" }], [bodies as Hex[]]));
const norm = (a: ActionData) =>
  Object.fromEntries(
    Object.entries(a).map(([k, v]) => [
      k,
      typeof v === "bigint" ? String(v) : String(v).toLowerCase(),
    ]),
  );

describe("the word grammar (TopicProfile.wordRefusal)", () => {
  it.each(topics.words as { label: string; hex: string; code: number; pageId?: string }[])(
    "$label: code $code",
    ({ hex, code, pageId }) => {
      const c = checkWord(bytes(hex));
      expect(c.ok ? 0 : c.code).toBe(code);
      if (code === 0 && pageId) expect(wordPageId(T, bytes(hex))).toBe(pageId.toLowerCase());
    },
  );

  it("names every code the chain can return, and never an unused one (5 since the list release)", () => {
    const g = topics.grammar as {
      wordAscii: string;
      wordCodes: Record<string, string>;
      wordCodeUnused: Record<string, string>;
    };
    const seen = new Set<number>();
    for (const w of topics.words as { hex: string; code: number }[]) {
      const c = checkWord(bytes(w.hex));
      if (!c.ok) {
        seen.add(c.code);
        expect(c.rule, `code ${c.code}`).not.toMatch(/^code \d+$/);
      }
    }
    const chain = Object.keys(g.wordCodes)
      .map(Number)
      .filter((n) => n !== 0);
    expect([...seen].sort((a, b) => a - b)).toEqual(chain.sort((a, b) => a - b));
    for (const unused of Object.keys(g.wordCodeUnused))
      expect(seen.has(Number(unused))).toBe(false);
    // the ASCII a word may hold, byte by byte: exactly the 39 of wordAscii
    for (let c = 0x21; c < 0x7f; c++) {
      const r = checkWord(new Uint8Array([0x61, c, 0x61]));
      expect(r.ok, `0x${c.toString(16)}`).toBe(g.wordAscii.includes(String.fromCharCode(c)));
    }
  });
});

describe("the refused tables (the raw-text release, contracts 06c8d97)", () => {
  it("a word refuses exactly fold.json's refusedWord from U+0080 (code 7): each range's ends refused, its neighbours not", () => {
    for (const [lo, hi] of fold.refusedWord) {
      for (const c of [lo, hi])
        expect(checkWord(`a${String.fromCodePoint(c)}`), `U+${c.toString(16)}`).toMatchObject({
          ok: false,
          code: 7,
        });
      for (const c of [lo - 1, hi + 1])
        if (isScalar(c) && !inTable(fold.refusedWord, c)) {
          const r = checkWord(`a${String.fromCodePoint(c)}`);
          expect(r.ok ? 0 : r.code, `U+${c.toString(16)}`).not.toBe(7);
        }
    }
  });
  it("a text refuses exactly fold.json's refusedText from U+0080 (C1 code 22, the rest 23), and admits the rest", () => {
    for (const [lo, hi] of fold.refusedText)
      for (const c of [lo, hi, lo + ((hi - lo) >> 1)])
        expect(checkText(`a${String.fromCodePoint(c)}`), `U+${c.toString(16)}`).toMatchObject({
          ok: false,
          code: c <= 0x9f ? 22 : 23,
        });
    // admitted as written since the release: tab, direction controls, invisibles, tag characters, U+FFFD, private use
    for (const t of [
      "a\tb",
      "a\u202eb",
      "\u2067x",
      "a\u200bb",
      "a\ufeffb",
      "a\u{e0041}b",
      "a\ufffdb",
      "a\ue000b",
      "a\u0378b",
    ])
      expect(checkText(t).ok, JSON.stringify(t)).toBe(true);
    for (const [t, code] of [
      ["a\nb", 22],
      ["a\rb", 22],
      ["a\u007fb", 22],
      ["a\u0085b", 22],
      ["a\u2028b", 23],
      ["a\ufdd0b", 23],
      ["a\u{10ffff}b", 23],
    ] as const)
      expect(checkText(t), JSON.stringify(t)).toMatchObject({ ok: false, code });
  });
  it("a word that is not its own NFC is code 14 (nfc.json), but for words with a mark this engine's Unicode lacks", () => {
    const unknownToEngine = /\p{Cn}/u;
    for (const h of nfc.nfc) {
      const r = checkWord(bytes(h));
      expect(r.ok ? 0 : r.code, h).not.toBe(14);
    }
    const gaps: string[] = [];
    for (const h of nfc.notNfc) {
      const r = checkWord(bytes(h));
      if (r.ok || r.code !== 14) {
        // the engine's NFC can't see a mark it doesn't assign: the chain refuses the word, the SDK admits it
        expect(unknownToEngine.test(new TextDecoder().decode(bytes(h))), h).toBe(true);
        gaps.push(h);
      }
    }
    // Node 24 is Unicode 17.0: 15 words; an engine at 18.0 has none
    expect(gaps.length).toBeLessThanOrEqual(15);
  });
});

describe("the text grammar (TopicProfile.textRefusal)", () => {
  it.each(topics.texts as { label: string; hex: string; code: number; recordId?: string }[])(
    "$label: code $code",
    ({ hex, code, recordId }) => {
      const c = checkText(bytes(hex));
      expect(c.ok ? 0 : c.code).toBe(code);
      if (code === 0 && recordId) expect(textRecordId(T, bytes(hex))).toBe(recordId.toLowerCase());
    },
  );
});

describe("topic ids", () => {
  it.each(topics.paths as { words: string[]; pageIds: string[]; id: string }[])(
    "the path /$words",
    ({ words, pageIds, id }) => {
      expect(words.map((w) => wordPageId(T, w))).toEqual(pageIds.map((p) => p.toLowerCase()));
      expect(pathId(T, words)).toBe(id.toLowerCase());
      if (words.length > 1)
        expect(childId(T, pathId(T, words.slice(0, -1)), words[words.length - 1] as string)).toBe(
          id.toLowerCase(),
        );
    },
  );
  it.each(topics.propertyKeys as { key: string; id: string }[])(
    "the property key $key",
    ({ key, id }) => {
      expect(propertyKey(key)).toBe(id.toLowerCase());
    },
  );
  it("a label key is the property key of label:<lang>", () => {
    expect(labelKey("en")).toBe(propertyKey("label:en"));
    // ASCII A–Z folded, as EfsTopics.labelKey does: every vector, and its canonical form, gives the same id.
    expect(topics.labelKeys.length).toBeGreaterThan(0);
    for (const v of topics.labelKeys as { language: string; canonical: string; id: string }[]) {
      expect(labelKey(v.language)).toBe(v.id.toLowerCase());
      expect(labelKey(v.canonical)).toBe(v.id.toLowerCase());
      expect(propertyKey(`label:${v.canonical}`)).toBe(v.id.toLowerCase());
    }
  });
  it("refuses to id a word the chain refuses, with its code", () => {
    expect(() => wordPageId(T, "Tesla")).toThrow(/code 3/);
    expect(() => pathId(T, [])).toThrow(/at least one word/);
  });
});

describe("the binding number (BindingNumber)", () => {
  it.each(numbers.numbers as { state: number; strength: number; has: boolean; number: number }[])(
    "state $state, strength $strength",
    ({ state, strength, has, number }) => {
      expect(numberOf(state, strength)).toBe(has ? number : null);
    },
  );
  it("a number is a BIND's strength (n ≥ 0) or an UNBIND's (−1 − n), and nothing outside the range", () => {
    expect(MAX_STRENGTH).toBe(numbers.maxStrength);
    expect(strengthOf(0)).toEqual({ unbind: false, strength: 0 });
    expect(strengthOf(75)).toEqual({ unbind: false, strength: 75 });
    expect(strengthOf(-1)).toEqual({ unbind: true, strength: 0 });
    expect(strengthOf(-65_536)).toEqual({ unbind: true, strength: 65_535 });
    for (const bad of [65_536, -65_537, 1.5, Number.NaN])
      expect(() => strengthOf(bad)).toThrow(/number/);
  });
});

describe("the EfsTopics builders", () => {
  const home = topics.inputs.home as Hex;
  const thing = topics.inputs.thing as Hex;
  const cars = pathId(T, ["cars"]);
  const tesla = pathId(T, ["cars", "tesla"]);
  const ours: Record<string, { actions: ActionData[]; bodies: Hex[] }> = {
    "register the word tesla": registerPathActions(T, ["tesla"]),
    "register /cars/tesla/model_y": registerPathActions(T, ["cars", "tesla", "model_y"]),
    // Only what is missing: the pages by word index, the path records by prefix length (2..n).
    "one new leaf /cars/tesla/model_3 with its page": registerPathActions(
      T,
      ["cars", "tesla", "model_3"],
      { pages: [2], paths: [3] },
    ),
    "one new leaf on an existing page": registerPathActions(T, ["cars", "tesla"], {
      pages: [],
      paths: [2],
    }),
    "tag a thing in /cars/tesla with +75": one(tagAction(tesla, thing, 0n, 75)),
    "tag a home with 0": one(tagAction(home, thing, 0n, 0)),
    "not this, a lone negative (-1)": one(denyAction(cars, thing, 0n, -1)),
    "a negative change -1 -> -5 at revision 1": one(denyAction(cars, thing, 1n, -5)),
    "a property with an address value": one(
      propertyAction(cars, propertyKey("moved-to"), home, 0n),
    ),
    "label /cars/tesla in English": labelActions(T, tesla, "en", "Tesla, Inc.", 0n),
    "/cars/tesla is the same as /tesla": one(sameAction(tesla, pathId(T, ["tesla"]), 0n)),
    "/cars/tesla is narrower than /cars": one(broaderAction(tesla, cars, 0n)),
    // Contracts 382ca33 (the shared-paths release): a named entry at a registered topic, the FOLDER bind the entry
    // planners publish (src/files/entries.ts) with the topic id as the place.
    "a named entry at /cars/tesla: readme.txt": one({
      kind: ACTION.BIND,
      typeId: `0x${"0".repeat(64)}`,
      bodyHashOrRecordId: `0x${"0".repeat(64)}`,
      purpose: PURPOSES.folder,
      subject: tesla,
      role: keccak256(toBytes("readme.txt")),
      target: thing,
      expectedRevision: 0n,
      saltOrStrength: `0x${"0".repeat(64)}`,
    }),
  };
  function one(a: ActionData) {
    return { actions: [a], bodies: ["0x" as Hex] };
  }
  it.each(
    topics.builders as {
      label: string;
      actions: ActionData[];
      bodies: Hex[];
      actionsHash: Hex;
      bodiesHash: Hex;
    }[],
  )("$label", (b) => {
    const got = ours[b.label];
    if (!got) throw new Error(`no SDK builder for "${b.label}"`);
    expect(got.actions.map(norm)).toEqual(b.actions.map(norm));
    expect(got.bodies.map((x) => x.toLowerCase())).toEqual(b.bodies.map((x) => x.toLowerCase()));
    expect(actionsHash(got.actions)).toBe(b.actionsHash.toLowerCase());
    expect(bodiesHash(got.bodies)).toBe(b.bodiesHash.toLowerCase());
  });
  it("untag is a RELEASE with nothing in it but the position", () => {
    const a = untagAction(tesla, thing, 3n);
    expect(a).toMatchObject({ kind: 7, subject: tesla, role: thing, expectedRevision: 3n });
    expect(BigInt(a.saltOrStrength)).toBe(0n);
  });
});
