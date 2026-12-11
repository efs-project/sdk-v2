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
import type { PrincipalId } from "../src/core/hex.ts";
import { lower } from "../src/core/hex.ts";
import { PURPOSES } from "../src/generated/constants.ts";
import { loadWordFold } from "../src/names/fold.ts";
import { positionKey } from "../src/protocol/keys.ts";
import { placeOf, planDeny, planTag } from "../src/tags/plan.ts";
import { topicItems, wordPage } from "../src/tags/read.ts";
import { planLabel, planSetting } from "../src/tags/statements.ts";
import { topicSynonyms } from "../src/tags/synonyms.ts";
import { labelKey, textRecordId, topicTypesOf, wordPageId } from "../src/tags/topics.ts";
import { foldTyped } from "../src/tags/typed.ts";
import { TYPED_LANG, typedLabelsOf } from "../src/tags/typedlabels.ts";

const deployment = JSON.parse(
  readFileSync(join(import.meta.dirname, "../fixtures/rpc/deployment.json"), "utf8"),
) as unknown;
const efs = createEfs({ rpcs: ["http://127.0.0.1:9/"], deployment });
const T = topicTypesOf(efs.deployment);
const ME = { principal: `0x${"11".repeat(32)}` as PrincipalId };
const FILE = { kind: "file", subject: `0x${"aa".repeat(32)}` } as never;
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
    expect(thrown(() => foldTyped("a‮b", 2, undefined))).toMatchObject(
      misuse({
        index: 2,
        rule: "bidi-control",
        typed: "a‮b",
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
    const bidi = misuse({
      rule: "bidi-control",
      char: { in: "typed", index: 1, codePoint: 0x202e },
    });
    await expect(planTag(efs, ME, { topic: ["ok", "a‮b"], targets: [FILE] })).rejects.toMatchObject({
      ...bidi,
      details: { ...bidi.details, index: 1 },
    });
    await expect(planDeny(efs, ME, { topic: ["a‮b"], targets: [FILE] })).rejects.toMatchObject(bidi);
    await expect(
      planLabel(efs, ME, { topic: ["c++"], lang: "en", text: "C++" }),
    ).rejects.toMatchObject(misuse({ code: 3, char: { in: "word", index: 1, codePoint: 0x2b } }));
    await expect(
      planSetting(efs, ME, {
        place: { kind: "path", words: ["a‮b"] },
        key: "efs/view",
        value: FILE,
      } as never),
    ).rejects.toMatchObject(bidi);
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
    const bidi = misuse({
      rule: "bidi-control",
      char: { in: "typed", index: 1, codePoint: 0x202e },
    });
    await expect(topicItems(efs, ["a‮b"])).rejects.toMatchObject(bidi);
    await expect(wordPage(efs, "a‮b")).rejects.toMatchObject(bidi);
    await expect(topicSynonyms(efs, ["a‮b"])).rejects.toMatchObject(bidi);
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
    expect(typedLabelsOf(T, ["todo"], [" todo　"])).toEqual([]);
  });
  it("a word typed twice in one path keeps its last form, once", () => {
    const l = typedLabelsOf(T, ["cars", "x", "cars"], ["Cars", "x", "CARS"]);
    expect(l.map((x) => [x.word, x.typed])).toEqual([["cars", "CARS"]]);
  });
});
