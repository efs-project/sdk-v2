// SPDX-License-Identifier: MIT
// Typed words without a chain (PM rulings A, B and C, 2026-12-11). A: every planner folds what was typed and says so
// (review.place.typed beside the words), refusing only text that cannot be a word, with the rule and the character
// in `details`; a caller's own fold that makes a word the active fold changes is `not-own-fold`. B: which typed forms
// a save keeps as the word page's `und` label (typedLabelsOf: different, a text, trimmed, one per word page, the last
// form). C: a read given text that cannot be a word answers with that reason (MISUSE, rule and character), before
// any request, never an empty page. The writes and reads on a chain: test/integration/typed-names.test.ts.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createEfs } from "../src/client.ts";
import type { Hex, PrincipalId } from "../src/core/hex.ts";
import { lower } from "../src/core/hex.ts";
import { PURPOSES } from "../src/generated/constants.ts";
import { loadWordFold } from "../src/names/fold.ts";
import { isFoldWhiteSpace, trimFoldWhiteSpace } from "../src/names/segment.ts";
import { createWordFold, loadFoldData } from "../src/names/word-fold.ts";
import { positionKey } from "../src/protocol/keys.ts";
import { namedKeyForm, resolvePropertyKey } from "../src/tags/keyform.ts";
import { placeOf, planDeny, planTag, type TagPlanOpts } from "../src/tags/plan.ts";
import { topicItems, wordPage } from "../src/tags/read.ts";
import { planLabel, planSetting } from "../src/tags/statements.ts";
import { topicSynonyms } from "../src/tags/synonyms.ts";
import { labelKey, textRecordId, topicTypesOf, wordPageId } from "../src/tags/topics.ts";
import { foldTyped } from "../src/tags/typed.ts";
import { TYPED_LANG, typedLabelActions, typedLabelsOf } from "../src/tags/typedlabels.ts";
import { foldData } from "./fold-data.ts";
import { planner } from "./planner-writer.ts";

const deployment = JSON.parse(
  readFileSync(join(import.meta.dirname, "../fixtures/rpc/deployment.json"), "utf8"),
) as unknown;
const efs = createEfs({ rpcs: ["http://127.0.0.1:9/"], deployment });
const T = topicTypesOf(efs.deployment);
const ME = planner({ principal: `0x${"11".repeat(32)}` as PrincipalId });
const FILE = { kind: "file", subject: `0x${"aa".repeat(32)}` } as never;
const ZERO = `0x${"00".repeat(32)}` as Hex;
const misuse = (details: Record<string, unknown>) => ({ code: "MISUSE", details });
/** The error `f` throws (it must throw). */
const thrown = (f: () => unknown): unknown => {
  try {
    f();
  } catch (e) {
    return e;
  }
  throw new Error("did not throw");
};

describe("foldTyped: fold, and refuse only text that cannot be a word (rule and character)", () => {
  it("folds what was typed and keeps it", async () => {
    await loadWordFold();
    expect(foldTyped("My Notes", 0, undefined)).toEqual({ typed: "My Notes", word: "my_notes" });
    expect(foldTyped("École", 1, undefined)).toEqual({ typed: "École", word: "école" });
    expect(foldTyped("notes", 0, undefined)).toEqual({ typed: "notes", word: "notes" });
  });
  it("a fold refusal names the rule and the character in what was typed", async () => {
    await loadWordFold();
    expect(
      thrown(() =>
        foldTyped("a\u202eb", 2, () => ({
          ok: false,
          rule: "bidi-control",
          index: 1,
          codePoint: 0x202e,
        })),
      ),
    ).toMatchObject(
      misuse({
        index: 2,
        rule: "bidi-control",
        typed: "a\u202eb",
        char: { in: "typed", index: 1, codePoint: 0x202e },
      }),
    );
  });
  it("a grammar refusal names the chain's code and the character in the folded word", () => {
    expect(thrown(() => foldTyped("c++", 0, undefined))).toMatchObject(
      misuse({
        index: 0,
        code: 3,
        typed: "c++",
        word: "c++",
        char: { in: "word", index: 1, codePoint: 0x2b },
      }),
    );
    expect(thrown(() => foldTyped("notes.", 0, undefined))).toMatchObject(
      misuse({ code: 4, char: { in: "word", index: 5, codePoint: 0x2e } }),
    );
    expect(() => foldTyped(7, 0, undefined)).toThrow(/not a string/);
  });
  it("a caller's own fold is checked by the chain's grammar too: straße is refused (code 7), naming ß", async () => {
    await loadWordFold();
    const own = (w: string) => ({ ok: true as const, word: w });
    // The chain refuses every character the fold changes, so a word it admits is its own fold: the write-only
    // not-own-fold refusal (the rule once named unstable-until-ruled) is a guard no ruled-fold word reaches.
    expect(thrown(() => foldTyped("stra\u00dfe", 0, own, true))).toMatchObject(
      misuse({
        index: 0,
        code: 7,
        word: "stra\u00dfe",
        char: { in: "word", index: 4, codePoint: 0xdf },
      }),
    );
  });
});

describe("planners fold and say so (ruling A)", () => {
  it("refuses a split surrogate pair before ZWSP removal can form a topic word", async () => {
    await loadWordFold();
    const typed = "\uD83D\u200B\uDE00";
    expect(thrown(() => placeOf(T, [typed], undefined, true))).toMatchObject(
      misuse({ rule: "surrogate", typed, char: { in: "typed", index: 0, codePoint: 0xd83d } }),
    );
  });
  it("refuses a split surrogate pair before ZWSP removal can form a named key", async () => {
    await loadWordFold();
    expect(namedKeyForm("\uD83D\u200B\uDE00")).toEqual({
      ok: false,
      code: "NOT_A_WORD",
      rule: "surrogate",
      segment: 0,
    });
  });
  it("keeps a valid surrogate pair in both a topic and a named key", async () => {
    await loadWordFold();
    const typed = "\uD83D\uDE00";
    expect(placeOf(T, [typed], undefined, true).words).toEqual(["😀"]);
    expect(namedKeyForm(typed)).toMatchObject({ ok: true, name: "😀" });
  });
  it.each([
    ["\u200b a", "a"],
    ["a \u200b b", "a_b"],
    ["👩\u200d\u200b💻", "👩‍💻"],
  ])("removes ignored characters before whitespace and joiner checks: %s", async (typed, word) => {
    await loadWordFold();
    expect(placeOf(T, [typed], undefined, true).words).toEqual([word]);
    expect(namedKeyForm(typed)).toMatchObject({ ok: true, name: word });
    const literal = resolvePropertyKey({ bytes: new TextEncoder().encode(typed) });
    expect(literal.id).not.toBe(resolvePropertyKey(typed).id);
  });
  it("placeOf: the stored words, and what was typed only when a word differs", async () => {
    await loadWordFold();
    const typed = placeOf(T, ["My Notes", "École", "x"], undefined, true);
    expect(typed.words).toEqual(["my_notes", "école", "x"]);
    expect(typed.place).toMatchObject({
      kind: "topic",
      words: ["my_notes", "école", "x"],
      typed: ["My Notes", "École", "x"],
    });
    const plain = placeOf(T, ["notes", "x"], undefined, true);
    expect(plain.place).not.toHaveProperty("typed");
  });
  it("planTag, planDeny, planLabel and planSetting refuse a non-word with its rule and character, before any request", async () => {
    const privateUse = misuse({
      code: 7,
      char: { in: "word", index: 1, codePoint: 0xe000 },
    });
    await expect(
      planTag(efs, ME, { topic: ["ok", "a\ue000b"], targets: [FILE] }),
    ).rejects.toMatchObject({
      ...privateUse,
      details: { ...privateUse.details, index: 1 },
    });
    await expect(planDeny(efs, ME, { topic: ["a\ue000b"], targets: [FILE] })).rejects.toMatchObject(
      privateUse,
    );
    await expect(
      planLabel(efs, ME, { topic: ["c++"], lang: "en", text: "C++" }),
    ).rejects.toMatchObject(misuse({ code: 3, char: { in: "word", index: 1, codePoint: 0x2b } }));
    await expect(
      planSetting(efs, ME, {
        place: { kind: "path", words: ["a\ue000b"] },
        key: "efs/view",
        value: FILE,
      } as never),
    ).rejects.toMatchObject(privateUse);
  });
  it("planSetting folds a typed path (it refused one before): the plan goes on to read (a dead endpoint here)", async () => {
    const r = await planSetting(efs, ME, {
      place: { kind: "path", words: ["My Notes"] },
      key: "efs/view",
      value: FILE,
    } as never);
    expect(r.status).toBe("UNKNOWN");
  });
});

describe("reads refuse text that cannot be a word (ruling C)", () => {
  it("topicItems, wordPage and topicSynonyms: MISUSE with the rule and the character, never an empty page", async () => {
    const privateUse = misuse({
      code: 7,
      char: { in: "word", index: 1, codePoint: 0xe000 },
    });
    await expect(topicItems(efs, ["a\ue000b"])).rejects.toMatchObject(privateUse);
    await expect(wordPage(efs, "a\ue000b")).rejects.toMatchObject(privateUse);
    await expect(topicSynonyms(efs, ["a\ue000b"])).rejects.toMatchObject(privateUse);
    const grammar = misuse({ code: 3, char: { in: "word", index: 1, codePoint: 0x2b } });
    await expect(topicItems(efs, ["c++"])).rejects.toMatchObject(grammar);
    await expect(wordPage(efs, "c++")).rejects.toMatchObject(grammar);
  });
});

describe("typedLabelsOf: which typed forms a save keeps (ruling B)", () => {
  const und = (word: string) =>
    lower(positionKey(PURPOSES.property, wordPageId(T, word), labelKey(TYPED_LANG)));
  it("one per word typed other than it is stored, on the word's own page, as a text record", () => {
    expect(typedLabelsOf(T, ["my_notes", "todo"], ["My Notes", "todo"])).toEqual([
      {
        word: "my_notes",
        typed: "My Notes",
        page: lower(wordPageId(T, "my_notes")),
        record: lower(textRecordId(T, "My Notes")),
        position: und("my_notes"),
      },
    ]);
    expect(typedLabelsOf(T, ["notes"], ["notes"])).toEqual([]);
  });
  it("the typed form's ends are trimmed of white space, as the fold trims; trimmed to the word, nothing", () => {
    expect(typedLabelsOf(T, ["todo"], ["  Todo "]).map((l) => l.typed)).toEqual(["Todo"]);
    expect(typedLabelsOf(T, ["todo"], [" todo\u3000"])).toEqual([]);
  });
  it("a word typed twice in one path keeps its last form, once", () => {
    const l = typedLabelsOf(T, ["cars", "x", "cars"], ["Cars", "x", "CARS"]);
    expect(l.map((x) => [x.word, x.typed])).toEqual([["cars", "CARS"]]);
  });
  it("the last occurrence decides: typed as stored last, the page keeps no typed form (Art/Music/art)", () => {
    const l = typedLabelsOf(T, ["art", "music", "art"], ["Art", "Music", "art"]);
    expect(l.map((x) => [x.word, x.typed])).toEqual([["music", "Music"]]);
    // and a last form that is no text the chain admits keeps none either
    expect(typedLabelsOf(T, ["art", "art"], ["Art", "ART\u0000"])).toEqual([]);
  });
  it("trims with the fold's own white-space table (fold.json whiteSpace), never the engine's Unicode", () => {
    // The fixed table names/segment.ts holds is the fold's: the same ranges as the vendored fold.json.
    const fold = JSON.parse(
      readFileSync(
        join(import.meta.dirname, "../../../protocol-inputs/contracts/test/vectors/fold.json"),
        "utf8",
      ),
    ) as { whiteSpace: [number, number][] };
    const table = fold.whiteSpace.flatMap(([lo, hi]) =>
      Array.from({ length: hi - lo + 1 }, (_, k) => lo + k),
    );
    for (let cp = 0; cp <= 0x3000; cp++)
      expect(isFoldWhiteSpace(cp), `U+${cp.toString(16)}`).toBe(table.includes(cp));
    // Every one of them is trimmed at both ends, and nothing else is.
    const pad = String.fromCodePoint(...table);
    expect(trimFoldWhiteSpace(`${pad}Todo${pad}`)).toBe("Todo");
    expect(trimFoldWhiteSpace("\u200bTodo\ufeff")).toBe("\u200bTodo\ufeff");
    expect(typedLabelsOf(T, ["todo"], [`${pad}Todo${pad}`]).map((l) => l.typed)).toEqual(["Todo"]);
  });
  it("compares after NFC (Unicode C6): a decomposed café is the stored café; a kept form is written as typed", () => {
    // A pasted decomposed name (macOS file names are NFD) is the same text as the word: nothing is kept.
    expect(typedLabelsOf(T, ["caf\u00e9"], ["cafe\u0301"])).toEqual([]);
    // A form that differs is kept exactly as typed, its decomposed é included: never normalized.
    const kept = typedLabelsOf(T, ["\u00e9cole"], ["E\u0301cole"]);
    expect(kept.map((l) => l.typed)).toEqual(["E\u0301cole"]);
    expect(kept[0]?.record).toBe(lower(textRecordId(T, "E\u0301cole")));
  });
});

describe("typedLabelsOf compares NFC with the word's display, not the stored bytes", () => {
  it.each([
    ["❤", "❤️", false, false],
    ["❤", "❤", true, true],
    ["❤", "❤\ufe0e", true, true],
    ["a", "a\ufe0f", true, true],
    ["a", "a\u200b", true, true],
    ["1\u20e3", "1\ufe0f\u20e3", false, false],
    ["1\u20e3", "1\u20e3", false, true],
    ["❤‍🔥", "❤‍🔥", false, true],
    ["❤‍🔥", "❤\ufe0e‍🔥", true, true],
    ["❤‍🔥❤", "❤‍🔥❤", true, true],
    ["❤‍🔥❤", "❤‍🔥❤️", false, true],
  ] as const)("word %s, typed %s", (word, typed, byDefault, explicit) => {
    expect(typedLabelsOf(T, [word], [typed]).map((l) => l.typed)).toEqual(byDefault ? [typed] : []);
    expect(typedLabelsOf(T, [word], [typed], true).map((l) => l.typed)).toEqual(
      explicit ? [typed] : [],
    );
  });
  it("a form kept for another reason is written exactly as typed, its selectors included", () => {
    const kept = typedLabelsOf(T, ["love\u2764"], ["Love\u2764\ufe0f"]);
    expect(kept.map((l) => l.typed)).toEqual(["Love\u2764\ufe0f"]);
    expect(kept[0]?.record).toBe(lower(textRecordId(T, "Love\u2764\ufe0f")));
    expect([...new TextEncoder().encode(kept[0]?.typed)]).toEqual([
      ...new TextEncoder().encode("Love\u2764\ufe0f"),
    ]);
  });
});

describe("typedLabelsOf at the emoji release (contracts cc2411b): a word the fold keeps whole keeps nothing", () => {
  const fold = createWordFold(loadFoldData(foldData())).foldWord;
  it.each([
    ["a family (U+200D)", "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}"],
    ["a woman technologist with a skin tone", "\u{1F469}\u{1F3FD}\u200D\u{1F4BB}"],
    ["the flag of England", "\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}"],
    ["a Persian word with U+200C", "\u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645"],
    [
      "a heart typed with U+FE0F (the word drops it; a selector alone keeps nothing)",
      "\u2764\uFE0F",
    ],
  ])("%s", (_name, typed) => {
    const f = fold(typed);
    expect(f.ok).toBe(true);
    const word = (f as { word: string }).word;
    expect(typedLabelsOf(T, [word], [typed])).toEqual([]);
  });
});

describe("typedLabelActions: what a save writes for each typed form", () => {
  const ME_P = `0x${"11".repeat(32)}` as PrincipalId;
  const [label] = typedLabelsOf(T, ["cars"], ["Cars"]);
  const head = (state: number, target: Hex) => ({
    state,
    revision: state === 0 ? 0n : 3n,
    admission: state === 0 ? 0n : 7n,
    targetKind: state === 1 ? 1 : 0,
    target,
  });
  const seenWith = (h: ReturnType<typeof head>) => ({
    heads: [h],
    present: new Set<string>(),
    snapshots: [undefined],
  });
  it("a rewrite says what it replaces: the text the writer's und label is bound to now (the head read, no other)", () => {
    const other = lower(textRecordId(T, "CARS"));
    const r = typedLabelActions(T, ME_P, [label as never], seenWith(head(1, other)), {
      firstGroup: 1,
      guarded: false,
    });
    expect(r.review).toEqual([
      {
        word: "cars",
        typed: "Cars",
        page: label?.page,
        record: label?.record,
        write: true,
        replaces: other,
      },
    ]);
    // A first one replaces nothing, and the same text is not written.
    const fresh = typedLabelActions(T, ME_P, [label as never], seenWith(head(0, ZERO)), {
      firstGroup: 1,
      guarded: false,
    });
    expect(fresh.review[0]).not.toHaveProperty("replaces");
    const same = typedLabelActions(
      T,
      ME_P,
      [label as never],
      seenWith(head(1, label?.record as Hex)),
      {
        firstGroup: 1,
        guarded: false,
      },
    );
    expect(same.review[0]).toMatchObject({ write: false });
    expect(same.review[0]).not.toHaveProperty("replaces");
    expect(same.actions).toEqual([]);
  });
});

describe("keepTyped: false (a caller's opt-out)", () => {
  it("is an option of every planner that keeps a typed form (typed: TagPlanOpts)", () => {
    const o: TagPlanOpts = { keepTyped: false };
    expect(o.keepTyped).toBe(false);
  });
});
