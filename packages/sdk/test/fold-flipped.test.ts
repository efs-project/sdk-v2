// SPDX-License-Identifier: MIT
// The SDK with the word fold switched on (efs/fold/1), as it will be once the fold data is vendored: this file injects
// generated WORD_FOLD_DATA (test/fold-data.ts: the next release's test/vectors/fold.json, no network, no contracts
// checkout), so names/fold.ts switches exactly as it will from a vendored bundle. It checks the sync callers (foldWord,
// parseLink, namedKeyForm) refuse before the data is loaded and fold after, and that every async read and planner
// that folds a word with the default fold loads the data itself.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PrincipalId } from "../src/core/hex.ts";

vi.mock("../src/generated/inputs.ts", async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>();
  const { FOLD_DATA_SHA256, ruledSource } = await import("./fold-data.ts");
  return {
    ...original,
    WORD_FOLD_DATA: {
      path: "test/vectors/fold.json",
      sha256: FOLD_DATA_SHA256,
      load: ruledSource(),
    },
  };
});

const deployment = JSON.parse(
  readFileSync(join(import.meta.dirname, "../fixtures/rpc/deployment.json"), "utf8"),
) as unknown;
const ME = `0x${"11".repeat(32)}` as PrincipalId;
const THING = `0x${"aa".repeat(32)}` as const;

/** Fresh modules (a fresh switch, nothing loaded) for each test. */
beforeEach(() => {
  vi.resetModules();
});
const fresh = async () => {
  const fold = await import("../src/names/fold.ts");
  const { createEfs } = await import("../src/client.ts");
  const efs = createEfs({ rpcs: ["http://127.0.0.1:9/"], deployment });
  return { fold, efs };
};
const code = (e: unknown) =>
  (e as { details?: { code?: unknown } } | null)?.details?.code ?? (e as Error)?.message;

// Each case imports a fresh module graph and loads the data (about 0.3 s alone, more when the suite runs in parallel).
const SLOW = { timeout: 60_000 };

describe("switched on: the sync callers", SLOW, () => {
  it("FOLD_RULE is efs/fold/1; an ASCII word folds with nothing loaded; a non-ASCII word is FOLD_NOT_LOADED until loadWordFold", async () => {
    const { fold } = await fresh();
    expect(fold.FOLD_RULE).toBe("efs/fold/1");
    expect(fold.foldWord("My Notes")).toEqual({ ok: true, word: "my_notes" });
    expect(fold.wordFoldLoaded()).toBe(false);
    expect(() => fold.foldWord("École")).toThrow(/loadWordFold/);
    await fold.loadWordFold();
    expect(fold.foldWord("École")).toEqual({ ok: true, word: "école" });
    expect(fold.foldWord("Straße")).toEqual({ ok: true, word: "strasse" });
    expect(fold.checkStableWord("école")).toEqual({ ok: true });
    expect(fold.checkStableWord("École")).toEqual({ ok: false, check: "not-folded" });
  });

  it("parseLink folds a non-ASCII segment once loaded (MISUSE before)", async () => {
    const { fold } = await fresh();
    const { parseLink } = await import("../src/names/links.ts");
    expect(() => parseLink("/Caf%C3%A9/Notes")).toThrow(/loadWordFold/);
    await fold.loadWordFold();
    expect(parseLink("/Caf%C3%A9/Notes")).toMatchObject({
      status: "OK",
      target: { kind: "topic", words: ["café", "notes"] },
    });
  });

  it("namedKeyForm: FOLD_NOT_LOADED before (never throws), then the international profile", async () => {
    const { fold } = await fresh();
    const { namedKeyForm, resolvePropertyKey } = await import("../src/tags/keyform.ts");
    expect(namedKeyForm("École")).toMatchObject({ ok: false, code: "FOLD_NOT_LOADED" });
    expect(() => resolvePropertyKey("École")).toThrow(/loadWordFold/);
    expect(namedKeyForm("Shop:Opening Hours")).toMatchObject({
      ok: true,
      name: "shop:opening_hours",
    });
    await fold.loadWordFold();
    expect(namedKeyForm("École:Ｎａｍｅ")).toMatchObject({ ok: true, name: "école:name" });
  });

  // property-keys.test.ts's skipped case, run here with the data injected: a full-width colon (U+FF1A) folds to ':'
  // under NFKC_Casefold, and must not become a separator.
  it("separator injection: a segment whose fold holds ':' is refused", async () => {
    const { fold } = await fresh();
    const { namedKeyForm } = await import("../src/tags/keyform.ts");
    await fold.loadWordFold();
    expect(namedKeyForm("a：b")).toMatchObject({
      ok: false,
      code: "SEPARATOR_IN_SEGMENT",
      segment: 0,
    });
  });
});

describe("switched on: every async read and planner loads the data itself", SLOW, () => {
  const W = ["École", "Notes"];
  const lens = { principals: [ME] };
  const writer = { principal: ME };
  const cases: [string, (efs: never) => Promise<unknown>][] = [
    ["tagAt", async (efs) => (await import("../src/tags/at.ts")).tagAt(efs, W, THING, { lens })],
    [
      "subFolders",
      async (efs) => (await import("../src/tags/subfolders.ts")).subFolders(efs, W, { lens }),
    ],
    [
      "propertyOf (a non-ASCII key)",
      async (efs) =>
        (await import("../src/tags/properties.ts")).propertyOf(efs, ["notes"], "Clé", { lens }),
    ],
    [
      "propertiesAt",
      async (efs) => (await import("../src/tags/properties.ts")).propertiesAt(efs, W, { lens }),
    ],
    [
      "propertyAuthors",
      async (efs) =>
        (await import("../src/tags/properties.ts")).propertyAuthors(efs, ["notes"], "Clé"),
    ],
    [
      "topicItems (listing)",
      async (efs) => (await import("../src/tags/read.ts")).topicItems(efs, W, { lens }),
    ],
    ["topicChildren", async (efs) => (await import("../src/tags/read.ts")).topicChildren(efs, W)],
    ["wordPage", async (efs) => (await import("../src/tags/read.ts")).wordPage(efs, "École")],
    ["placeCount", async (efs) => (await import("../src/tags/read.ts")).placeCount(efs, W)],
    [
      "authorCount",
      async (efs) => (await import("../src/tags/read.ts")).authorCount(efs, W, THING),
    ],
    [
      "textAuthorsAt",
      async (efs) => (await import("../src/tags/texts.ts")).textAuthorsAt(efs, W, THING),
    ],
    [
      "labelOf",
      async (efs) =>
        (await import("../src/tags/names.ts")).labelOf(efs, W, { lens, langs: ["en"] }),
    ],
    [
      "topicName",
      async (efs) =>
        (await import("../src/tags/names.ts")).topicName(efs, W, { lens, langs: ["en"] }),
    ],
    [
      "topicItemsMerged",
      async (efs) => (await import("../src/tags/merged.ts")).topicItemsMerged(efs, W, { lens }),
    ],
    [
      "topicSynonyms",
      async (efs) => (await import("../src/tags/synonyms.ts")).topicSynonyms(efs, W, { lens }),
    ],
    [
      "topicBroader",
      async (efs) => (await import("../src/tags/synonyms.ts")).topicBroader(efs, W, { lens }),
    ],
    [
      "planTag",
      async (efs) =>
        (await import("../src/tags/plan.ts")).planTag(efs, writer, {
          topic: W,
          targets: [{ kind: "file", subject: THING }],
        } as never),
    ],
    [
      "planNewFolder",
      async (efs) => (await import("../src/tags/marks.ts")).planNewFolder(efs, writer, { path: W }),
    ],
    [
      "planSame",
      async (efs) =>
        (await import("../src/tags/statements.ts")).planSame(efs, writer, {
          topic: ["notes"],
          other: ["École"],
        } as never),
    ],
    [
      "planProperty (a non-ASCII key)",
      async (efs) =>
        (await import("../src/tags/statements.ts")).planProperty(efs, writer, {
          subject: ["notes"],
          key: "Clé",
          value: { kind: "text", text: "x" },
        } as never),
    ],
    [
      "planSetting (a folded non-ASCII place)",
      async (efs) =>
        (await import("../src/tags/statements.ts")).planSetting(efs, writer, {
          place: { kind: "path", words: ["école"] },
          key: "efs/community",
          value: { kind: "address", address: `0x${"22".repeat(20)}` },
        } as never),
    ],
  ];

  it.each(cases)("%s", async (_name, call) => {
    const { fold, efs } = await fresh();
    let thrown: unknown;
    try {
      await call(efs as never);
    } catch (e) {
      thrown = e; // a dead endpoint, or a refusal unrelated to the fold, is fine here
    }
    expect(code(thrown)).not.toBe("FOLD_NOT_LOADED");
    expect(fold.wordFoldLoaded()).toBe(true);
  });

  it("an all-ASCII call loads nothing", async () => {
    const { fold, efs } = await fresh();
    const { placeCount } = await import("../src/tags/read.ts");
    await placeCount(efs, ["notes", "My Cars"]).catch(() => undefined);
    expect(fold.wordFoldLoaded()).toBe(false);
  });
});
