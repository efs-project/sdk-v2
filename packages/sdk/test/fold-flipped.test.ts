// SPDX-License-Identifier: MIT
// The SDK with the word fold switched on (efs/fold/1), as it will be once the fold data is vendored: this file injects
// generated WORD_FOLD_DATA (test/fold-data.ts: the next release's test/vectors/fold.json, no network, no contracts
// checkout), so names/fold.ts switches exactly as it will from a vendored bundle. It checks the sync callers (foldWord,
// parseLink, namedKeyForm) refuse before the data is loaded and fold after, and that every async read and planner
// that folds a word with the default fold loads the data itself: typed words, words a caller's own fold makes for a
// write's stability check, and words read from the chain. A load that fails (a chunk that didn't arrive) is UNKNOWN
// with reason FOLD_UNAVAILABLE where the result can say so, else EfsFault FOLD_UNAVAILABLE, and the next call retries.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PrincipalId, RecordId } from "../src/core/hex.ts";
import { planner } from "./planner-writer.ts";

/** Set to make the next loads fail as a chunk that didn't arrive (a TypeError, as a dynamic import gives). */
const failing = vi.hoisted(() => ({ loads: 0 }));
vi.mock("../src/generated/inputs.ts", async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>();
  const { FOLD_DATA_SHA256, ruledSource } = await import("./fold-data.ts");
  const source = ruledSource();
  return {
    ...original,
    WORD_FOLD_DATA: {
      path: "test/vectors/fold.json",
      sha256: FOLD_DATA_SHA256,
      load: async () => {
        if (failing.loads > 0) {
          failing.loads--;
          throw new TypeError("Failed to fetch dynamically imported module");
        }
        return source();
      },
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
  failing.loads = 0;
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
  // client.ts EVERYONE, spelled out: a static import would load the module graph each case imports fresh
  const tokenLens = { principals: [ME, "everyone" as const] };
  const writer = planner({ principal: ME });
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
    // S2's paths: a Lens ending with the everyone token, and texts read through the listing
    [
      "topicItems (a Lens ending with everyone)",
      async (efs) => (await import("../src/tags/read.ts")).topicItems(efs, W, { lens: tokenLens }),
    ],
    [
      "topicItemsMerged (a Lens ending with everyone)",
      async (efs) =>
        (await import("../src/tags/merged.ts")).topicItemsMerged(efs, W, { lens: tokenLens }),
    ],
    ["textsAt", async (efs) => (await import("../src/tags/texts.ts")).textsAt(efs, W, { lens })],
    [
      "textsAt (a Lens ending with everyone)",
      async (efs) => (await import("../src/tags/texts.ts")).textsAt(efs, W, { lens: tokenLens }),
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
      "planDeny",
      async (efs) =>
        (await import("../src/tags/plan.ts")).planDeny(efs, writer, {
          topic: W,
          targets: [{ kind: "file", subject: THING }],
          number: -1,
        } as never),
    ],
    [
      "planUntag",
      async (efs) =>
        (await import("../src/tags/plan.ts")).planUntag(efs, writer, {
          topic: W,
          targets: [{ kind: "file", subject: THING }],
        } as never),
    ],
    [
      "planTagWith",
      async (efs) =>
        (await import("../src/tags/plan.ts")).planTagWith(
          efs,
          writer,
          { topic: W, targets: [{ kind: "file", subject: THING }] } as never,
          {},
        ),
    ],
    [
      "planFolderMark",
      async (efs) =>
        (await import("../src/tags/marks.ts")).planFolderMark(efs, writer, {
          path: W,
          act: "notThis",
        }),
    ],
    [
      "planLabel",
      async (efs) =>
        (await import("../src/tags/statements.ts")).planLabel(efs, writer, {
          topic: W,
          lang: "fr",
          text: "École",
        } as never),
    ],
    [
      "planBroader",
      async (efs) =>
        (await import("../src/tags/statements.ts")).planBroader(efs, writer, {
          topic: ["notes"],
          broader: ["École"],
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
      "planSetting (a typed path word: folded, PM ruling A)",
      async (efs) =>
        (await import("../src/tags/statements.ts")).planSetting(efs, writer, {
          place: { kind: "path", words: ["École"] },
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

  // A caller's own fold: the planner doesn't need the default fold to fold, but a write that adds a statement checks
  // every folded word with the default checkStableWord, which does (review D2).
  const lower: (w: string) => { ok: true; word: string } = (w) => ({
    ok: true,
    word: w.toLowerCase(),
  });
  // "cafÉ": a word the chain's grammar refuses as it is, so its stability check needs the data ("café" would not: an
  // admitted word is its own fold cold, fold-cold.test.ts).
  const accent: typeof lower = (w) => ({ ok: true, word: w === "cafe" ? "caf\u00C9" : w });
  const own: [string, (efs: never) => Promise<unknown>][] = [
    [
      "planTag, typed non-ASCII",
      async (efs) =>
        (await import("../src/tags/plan.ts")).planTag(
          efs,
          writer,
          { topic: W, targets: [{ kind: "file", subject: THING }] } as never,
          { fold: lower },
        ),
    ],
    [
      "planTag, an ASCII word the fold makes non-ASCII",
      async (efs) =>
        (await import("../src/tags/plan.ts")).planTag(
          efs,
          writer,
          { topic: ["cafe"], targets: [{ kind: "file", subject: THING }] } as never,
          { fold: accent },
        ),
    ],
    [
      "planNewFolder",
      async (efs) =>
        (await import("../src/tags/marks.ts")).planNewFolder(
          efs,
          writer,
          { path: W },
          { fold: lower },
        ),
    ],
    [
      "planSame",
      async (efs) =>
        (await import("../src/tags/statements.ts")).planSame(
          efs,
          writer,
          { topic: ["notes"], other: ["École"] } as never,
          { fold: lower },
        ),
    ],
    [
      "planBroader",
      async (efs) =>
        (await import("../src/tags/statements.ts")).planBroader(
          efs,
          writer,
          { topic: ["notes"], broader: ["cafe"] } as never,
          { fold: accent },
        ),
    ],
    [
      "planProperty",
      async (efs) =>
        (await import("../src/tags/statements.ts")).planProperty(
          efs,
          writer,
          { subject: W, key: "k", value: { kind: "text", text: "x" } } as never,
          { fold: lower },
        ),
    ],
    [
      "planLabel",
      async (efs) =>
        (await import("../src/tags/statements.ts")).planLabel(
          efs,
          writer,
          { topic: W, lang: "fr", text: "x" } as never,
          { fold: lower },
        ),
    ],
  ];
  it.each(own)("with a caller's own fold: %s", async (_name, call) => {
    const { fold, efs } = await fresh();
    let thrown: unknown;
    try {
      await call(efs as never);
    } catch (e) {
      thrown = e;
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

  // An admitted place word (école) is its own fold cold, so planSetting needs no data for it; a typed one that is not
  // ("École") loads it (the cases above).
  it("a call whose non-ASCII words the chain's grammar admits as they are loads nothing (the cold fold)", async () => {
    const { fold, efs } = await fresh();
    const { placeCount } = await import("../src/tags/read.ts");
    const { planSetting } = await import("../src/tags/statements.ts");
    const { planTag } = await import("../src/tags/plan.ts");
    let thrown: unknown;
    for (const call of [
      () => placeCount(efs as never, ["\u00E9cole", "\u{1F469}\u200D\u{1F4BB}"]),
      () =>
        planSetting(efs as never, writer, {
          place: { kind: "path", words: ["\u00E9cole"] },
          key: "efs/community",
          value: { kind: "address", address: `0x${"22".repeat(20)}` },
        } as never),
      () =>
        planTag(
          efs as never,
          writer,
          { topic: ["cafe"], targets: [{ kind: "file", subject: THING }] } as never,
          { fold: (w: string) => ({ ok: true, word: w === "cafe" ? "caf\u00E9" : w }) },
        ),
    ])
      await call().catch((e: unknown) => {
        thrown = e;
      });
    expect(code(thrown)).not.toBe("FOLD_NOT_LOADED");
    expect(fold.wordFoldLoaded()).toBe(false);
  });
});

describe("poll decisions: fold before deriving either position", SLOW, () => {
  const writer = planner({ principal: ME });
  const poll = { kind: "revision" as const, recordId: THING as RecordId };
  const variants = [
    { subject: ["notes"], key: "Clé" },
    { subject: ["notes"], key: "école" },
    { subject: ["École"], key: "label:fr" },
  ];
  for (const input of variants) {
    it.each(["adopt", "release", "read"])(
      `%s: cold Unicode ${input.key} loads and a failed load is retriable`,
      async (mode) => {
        const { fold, efs } = await fresh();
        const { planDecidedBy } = await import("../src/integrations/biomapper/decide.ts");
        const { planReleaseDecidedBy } = await import("../src/tags/statements.ts");
        const { effectiveProperty } = await import("../src/tags/decided.ts");
        const call = () =>
          mode === "read"
            ? effectiveProperty(efs, input.subject, input.key, { lens: { principals: [ME] } })
            : mode === "adopt"
              ? planDecidedBy(efs, writer, { ...input, poll })
              : planReleaseDecidedBy(efs, writer, input);
        failing.loads = 1;
        const result = await call();
        expect(result).toMatchObject({
          ...(mode === "read"
            ? { status: "unknown", stage: "pointer", evidence: { requests: 0 } }
            : { status: "UNKNOWN" }),
          reason: { code: "FOLD_UNAVAILABLE", retry: "transient" },
        });
        expect(result).not.toHaveProperty("keyId");
        expect(fold.wordFoldLoaded()).toBe(false);
        const retried = await call();
        expect(retried).not.toMatchObject({ reason: { code: "FOLD_UNAVAILABLE" } });
        expect(fold.wordFoldLoaded()).toBe(true);
      },
    );
  }

  it("an admitted topic word and exact key lanes still work without loading", async () => {
    const { fold, efs } = await fresh();
    const { propertyAuthors } = await import("../src/tags/properties.ts");
    const { effectiveProperty } = await import("../src/tags/decided.ts");
    const { namedKeyForm } = await import("../src/tags/keyform.ts");
    expect(namedKeyForm("école")).toMatchObject({ ok: false, code: "FOLD_NOT_LOADED" });
    const subject = ["école"];
    expect(
      await effectiveProperty(efs, subject, "label:fr", { lens: { principals: ["everyone"] } }),
    ).toMatchObject({ status: "unset" });
    for (const key of [{ bytes: new TextEncoder().encode("école") }, { roleId: THING }]) {
      expect(await propertyAuthors(efs, subject, key)).toMatchObject({ status: "UNSUPPORTED" });
    }
    expect(fold.wordFoldLoaded()).toBe(false);
  });
});

describe("switched on: a load that fails", SLOW, () => {
  // Reads and planners whose result can say "nothing decided" return UNKNOWN, reason FOLD_UNAVAILABLE (transient).
  const W = ["École"];
  const lens = { principals: [ME] };
  const writer = planner({ principal: ME });
  const unknown: [string, (efs: never) => Promise<unknown>][] = [
    [
      "planProperty (lowercase named key)",
      async (efs) =>
        (await import("../src/tags/statements.ts")).planProperty(efs, writer, {
          subject: ["notes"],
          key: "école",
          value: { kind: "text", text: "x" },
        }),
    ],
    ["tagAt", async (efs) => (await import("../src/tags/at.ts")).tagAt(efs, W, THING, { lens })],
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
          other: W,
        } as never),
    ],
    [
      "planProperty",
      async (efs) =>
        (await import("../src/tags/statements.ts")).planProperty(efs, writer, {
          subject: ["notes"],
          key: "Clé",
          value: { kind: "text", text: "x" },
        } as never),
    ],
    [
      "planSetting",
      async (efs) =>
        (await import("../src/tags/statements.ts")).planSetting(efs, writer, {
          place: { kind: "path", words: ["École"] },
          key: "efs/community",
          value: { kind: "address", address: `0x${"22".repeat(20)}` },
        } as never),
    ],
  ];
  it.each(unknown)(
    "%s: UNKNOWN FOLD_UNAVAILABLE, then the next call loads",
    async (_name, call) => {
      const { fold, efs } = await fresh();
      failing.loads = 1;
      expect(await call(efs as never)).toMatchObject({
        status: "UNKNOWN",
        reason: { code: "FOLD_UNAVAILABLE", retry: "transient" },
      });
      expect(fold.wordFoldLoaded()).toBe(false);
      await call(efs as never).catch(() => undefined);
      expect(fold.wordFoldLoaded()).toBe(true);
    },
  );

  // A read whose result names the place's id can't answer without the fold: it throws the SDK's own fault.
  const thrown: [string, (efs: never) => Promise<unknown>][] = [
    [
      "propertyOf (lowercase named key)",
      async (efs) =>
        (await import("../src/tags/properties.ts")).propertyOf(efs, ["notes"], "école", { lens }),
    ],
    [
      "propertiesAt (lowercase named key)",
      async (efs) =>
        (await import("../src/tags/properties.ts")).propertiesAt(efs, ["notes"], {
          lens,
          keys: [{ roleId: THING }, "ascii", "école"],
        }),
    ],
    [
      "propertyAuthors (lowercase named key)",
      async (efs) =>
        (await import("../src/tags/properties.ts")).propertyAuthors(efs, ["notes"], "école"),
    ],
    [
      "topicItems",
      async (efs) => (await import("../src/tags/read.ts")).topicItems(efs, W, { lens }),
    ],
    [
      "topicItemsMerged",
      async (efs) => (await import("../src/tags/merged.ts")).topicItemsMerged(efs, W, { lens }),
    ],
    [
      "subFolders",
      async (efs) => (await import("../src/tags/subfolders.ts")).subFolders(efs, W, { lens }),
    ],
    [
      "propertyOf",
      async (efs) => (await import("../src/tags/properties.ts")).propertyOf(efs, W, "k", { lens }),
    ],
    [
      "propertiesAt",
      async (efs) => (await import("../src/tags/properties.ts")).propertiesAt(efs, W, { lens }),
    ],
    [
      "propertyAuthors",
      async (efs) => (await import("../src/tags/properties.ts")).propertyAuthors(efs, W, "k"),
    ],
  ];
  it.each(thrown)(
    "%s: EfsFault FOLD_UNAVAILABLE (cause kept), then the next call loads",
    async (_name, call) => {
      const { fold, efs } = await fresh();
      const { EfsFault } = await import("../src/core/errors.ts");
      failing.loads = 1;
      const e = await call(efs as never).then(
        () => "resolved",
        (x: unknown) => x,
      );
      expect(e).toBeInstanceOf(EfsFault);
      expect(e).toMatchObject({ code: "FOLD_UNAVAILABLE", details: { retry: "transient" } });
      expect((e as Error).cause).toBeInstanceOf(TypeError);
      await call(efs as never).catch(() => undefined);
      expect(fold.wordFoldLoaded()).toBe(true);
    },
  );

  it("loadWordFold rejects with the SDK's fault, and a second call loads", async () => {
    const { fold } = await fresh();
    failing.loads = 1;
    await expect(fold.loadWordFold()).rejects.toMatchObject({ code: "FOLD_UNAVAILABLE" });
    await fold.loadWordFold();
    expect(fold.foldWord("École")).toEqual({ ok: true, word: "école" });
  });
});
