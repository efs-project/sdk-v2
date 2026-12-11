// SPDX-License-Identifier: MIT
// The word fold's switch (names/fold.ts, THE SWITCH; docs/design/tags-0.1.md §2): with no fold data vendored, the
// interim fold exactly as before; with it, the ruled fold (efs/fold/1), its data loaded on first non-ASCII use and
// never replaced by the interim fold. The ruled side runs on the next release's fold data (test/fold-data.ts: contracts
// af45da8 test/vectors/fold.json, injected; no network, no contracts checkout).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { EfsFault } from "../src/core/errors.ts";
import { TEXT_REFUSED } from "../src/generated/constants.ts";
import {
  checkStableWord,
  createFoldSwitch,
  FOLD_RULE,
  foldLoaded,
  foldReady,
  foldWord,
  loadWordFold,
} from "../src/names/fold.ts";
import { createWordFold, type FoldData, loadFoldData } from "../src/names/word-fold.ts";
import { checkWord } from "../src/tags/topics.ts";
import { foldData, nfcVectors, ruledSource } from "./fold-data.ts";

const here = import.meta.dirname;
const lock = JSON.parse(readFileSync(join(here, "../../../protocol-inputs/lock.json"), "utf8")) as {
  contracts: { files: Record<string, string> };
};
const VENDORED = "test/vectors/fold.json" in lock.contracts.files;
const evaluation = JSON.parse(
  readFileSync(join(here, "../../../docs/design/fold-evaluation/vectors.json"), "utf8"),
) as { vectors: { label: string; input: string }[] };

/** A fresh ruled switch on the release's data, loaded. */
async function ruled() {
  const source = ruledSource();
  const sw = createFoldSwitch(source);
  await sw.load();
  return { sw, source };
}
const fromHex = (h: string): string => Buffer.from(h.slice(2), "hex").toString("utf8");
const misuseCode = (f: () => unknown): unknown => {
  try {
    f();
  } catch (e) {
    return e instanceof EfsFault ? { code: e.code, details: e.details } : e;
  }
  return "no throw";
};

describe("the build's switch follows the vendored bundle", () => {
  it(`FOLD_RULE is efs/fold/1 exactly when lock.json lists test/vectors/fold.json (here: ${VENDORED ? "vendored" : "absent"})`, () => {
    expect(FOLD_RULE).toBe(VENDORED ? "efs/fold/1" : "efs-sdk/fold/interim-ascii-1");
  });

  it.skipIf(VENDORED)(
    "absent: the module's exports are the interim fold, loading nothing",
    async () => {
      const interim = createFoldSwitch(null);
      expect(interim.rule).toBe(FOLD_RULE);
      for (const w of ["École", "Straße", "ﬁle", "Ⅻ", "a‮b", "My Notes", "日本語"]) {
        expect(foldWord(w)).toEqual(interim.foldWord(w));
        expect(checkStableWord(w)).toEqual(interim.checkStableWord(w));
      }
      expect(foldWord("École")).toEqual({ ok: true, word: "École" }); // as typed
      expect(foldReady(undefined, ["École"])).toBeUndefined();
      await expect(loadWordFold()).resolves.toBeUndefined();
    },
  );

  it.skipIf(!VENDORED)("vendored: the generated data loads and folds", async () => {
    await loadWordFold();
    expect(foldWord("École")).toEqual({ ok: true, word: "école" });
  });
});

describe("the ruled switch (efs/fold/1) on the release's fold data", () => {
  it("is named efs/fold/1, and folds an all-ASCII word without loading the data", () => {
    const source = ruledSource();
    const sw = createFoldSwitch(source);
    expect(sw.rule).toBe("efs/fold/1");
    expect(sw.foldWord("My Notes")).toEqual({ ok: true, word: "my_notes" });
    expect(sw.checkStableWord("notes")).toEqual({ ok: true });
    expect(sw.ready(undefined, ["My Notes", "tesla"])).toBeUndefined();
    expect(sw.loaded()).toBe(false);
    expect(source.calls).toBe(0);
  });

  it("before the data is loaded, a non-ASCII word the grammar refuses is MISUSE FOLD_NOT_LOADED: never the interim fold", () => {
    const sw = createFoldSwitch(ruledSource());
    for (const f of [() => sw.foldWord("École"), () => sw.checkStableWord("École")])
      expect(misuseCode(f)).toEqual({ code: "MISUSE", details: { code: "FOLD_NOT_LOADED" } });
    // A word the grammar admits as it is folds to itself cold (the fold is the identity there: fold-cold.test.ts).
    expect(sw.foldWord("école")).toEqual({ ok: true, word: "école" });
    expect(sw.checkStableWord("école")).toEqual({ ok: true });
    expect(sw.ready(undefined, "école", ["caf\u00E9"])).toBeUndefined();
    expect(sw.loaded()).toBe(false);
  });

  it("ready: loads once for a non-ASCII text under the default fold, and nothing otherwise", async () => {
    const source = ruledSource();
    const sw = createFoldSwitch(source);
    const own = (w: string) => ({ ok: true as const, word: w });
    expect(sw.ready(own, ["École"])).toBeUndefined(); // a caller's own fold
    expect(sw.ready(undefined, { kind: "topic" }, 5, null)).toBeUndefined(); // no text
    const a = sw.ready(undefined, "a", ["b", "École"]);
    const b = sw.ready(sw.foldWord, "Straße");
    expect(a).toBeInstanceOf(Promise);
    await Promise.all([a, b]);
    expect(source.calls).toBe(1);
    expect(sw.loaded()).toBe(true);
    expect(sw.ready(undefined, "École")).toBeUndefined();
    await sw.load();
    expect(source.calls).toBe(1);
  });

  it("a failed load is EfsFault FOLD_UNAVAILABLE (transient, the loader's error as cause), and is retried", async () => {
    let fails = 1;
    const chunkError = new TypeError("Failed to fetch dynamically imported module");
    const sw = createFoldSwitch(async () => {
      if (fails-- > 0) throw chunkError;
      return createWordFold(loadFoldData(foldData()));
    });
    const first = await sw.load().then(
      () => "loaded",
      (e: unknown) => e,
    );
    expect(first).toBeInstanceOf(EfsFault);
    expect(first).toMatchObject({ code: "FOLD_UNAVAILABLE", details: { retry: "transient" } });
    expect((first as Error).cause).toBe(chunkError);
    expect(sw.loaded()).toBe(false);
    // What a read returns instead of throwing: the transient reason, then nothing once a retry loads.
    const ready = sw.ready(undefined, "École") as Promise<void>;
    expect(await foldLoaded(ready)).toBeNull();
    expect(sw.foldWord("École")).toEqual({ ok: true, word: "école" });
  });

  it("foldLoaded: the transient reason for FOLD_UNAVAILABLE; any other fault is thrown", async () => {
    const sw = createFoldSwitch(async () => {
      throw new Error("no chunk");
    });
    expect(await foldLoaded(sw.load())).toMatchObject({
      code: "FOLD_UNAVAILABLE",
      retry: "transient",
    });
    const wrong = createFoldSwitch(async () => ({
      ...createWordFold(loadFoldData(foldData())),
      rule: "efs/fold/2" as never,
    }));
    await expect(wrong.load()).rejects.toMatchObject({ code: "INVARIANT" });
    await expect(foldLoaded(wrong.load())).rejects.toMatchObject({ code: "INVARIANT" });
    // Bad data is the data's fault, never "unavailable".
    const bad = createFoldSwitch(async () => createWordFold(loadFoldData({ unicode: "17.0.0" })));
    await expect(bad.load()).rejects.toMatchObject({ code: "INVARIANT" });
  });

  it.each([
    ["École", "école"],
    ["Straße", "strasse"],
    ["ﬁle", "file"],
    ["Ⅻ", "xii"],
    ["Ｔｅｓｌａ", "tesla"],
    ["東京　都", "東京_都"],
  ])("%j folds to %j", async (typed, word) => {
    const { sw } = await ruled();
    expect(sw.foldWord(typed)).toEqual({ ok: true, word });
  });

  // What the data's `never` holds (bidi controls, invisibles, tag characters at af45da8; under review for joiners and
  // emoji sequences) is read from the data, never written here: a character of a group the fold would change is
  // refused with the group's rule, between letters, never stripped.
  it("a character of the data's never that the fold would change is refused, never stripped", async () => {
    const { sw } = await ruled();
    const data = foldData() as {
      never: Record<string, [number, number][]>;
      nfkcCasefold: [number, number, number[], number?][];
    };
    const changes = (cp: number) =>
      data.nfkcCasefold.some(
        ([lo, hi, to, step]) =>
          cp >= lo &&
          cp <= hi &&
          (step === undefined ? !(to.length === 1 && to[0] === cp) : (cp - lo) % step === 0),
      );
    const rules: Record<string, string> = {
      bidiControls: "bidi-control",
      invisibles: "invisible",
      tagCharacters: "tag-character",
    };
    let checked = 0;
    for (const [group, rule] of Object.entries(rules))
      for (const [lo, hi] of data.never[group] ?? [])
        for (const cp of new Set([lo, hi]))
          if (changes(cp)) {
            expect(sw.foldWord(`a${String.fromCodePoint(cp)}b`), `U+${cp.toString(16)}`).toEqual({
              ok: false,
              rule,
              index: 1,
              codePoint: cp,
            });
            checked++;
          }
    expect(checked).toBeGreaterThan(0); // the data refuses something (a bidi control, at least)
  });

  it("an all-ASCII word folds exactly as the interim fold (and as the engine), on the vectors and 5,000 random strings", async () => {
    const { sw } = await ruled();
    const interim = createFoldSwitch(null);
    const engine = createWordFold(loadFoldData(foldData()));
    let seed = 0x5eed;
    const rand = () => {
      seed = (seed * 1103515245 + 12345) >>> 0;
      return seed;
    };
    const alphabet = "aZ09 _-.\t\n\r\u000b\u000c:~/";
    const words = evaluation.vectors
      .map((v) => v.input)
      .filter((w) => [...w].every((c) => c.charCodeAt(0) < 0x80));
    for (let i = 0; i < 5000; i++) {
      let w = "";
      for (let n = rand() % 12; n > 0; n--) w += alphabet[rand() % alphabet.length];
      words.push(w);
    }
    for (const w of words) {
      expect(sw.foldWord(w)).toEqual(interim.foldWord(w));
      expect(sw.foldWord(w)).toEqual(engine.foldWord(w));
    }
  });

  it("checkStableWord is true exactly when the word is its own fold (check not-folded otherwise)", async () => {
    const { sw } = await ruled();
    const words = [
      ...evaluation.vectors.map((v) => v.input),
      ...["école", "École", "strasse", "straße", "日本語", "a‮b", "notes", "Notes", "café", "café"],
    ];
    let stable = 0;
    for (const w of words) {
      const f = sw.foldWord(w);
      const own = f.ok && f.word === w;
      expect(sw.checkStableWord(w)).toEqual(
        own ? { ok: true } : { ok: false, check: "not-folded" },
      );
      if (own) stable++;
    }
    expect(stable).toBeGreaterThan(5);
    expect(stable).toBeLessThan(words.length);
  });
});

describe("the release's fold data", () => {
  it("is the SDK's earlier copy (6adebf5) on every table but the text and word tables, plus the emoji release's three keys", () => {
    const old = JSON.parse(
      readFileSync(join(here, "vectors/fold-data-contracts-6adebf5.json"), "utf8"),
    ) as FoldData;
    const now = foldData();
    // The emoji release (contracts cc2411b item 109): extendedPictographic, joiningType and emojiKept are new.
    const NEW = ["emojiKept", "extendedPictographic", "joiningType"];
    expect(Object.keys(now).sort()).toEqual([...Object.keys(old), ...NEW].sort());
    for (const k of Object.keys(old) as (keyof FoldData)[])
      if (k !== "notes" && k !== "refusedText" && k !== "refusedWord" && k !== "sources")
        expect(JSON.stringify(now[k]), k).toBe(JSON.stringify(old[k]));
    // The sources: the earlier ones, with the same hashes, and the files the emoji release reads besides
    for (const src of old.sources) expect(now.sources).toContainEqual(src);
    expect(
      now.sources.map((x) => x.file).filter((f) => !old.sources.some((o) => o.file === f)),
    ).toEqual([
      "18.0.0/extracted/DerivedJoiningType.txt",
      "18.0.0/emoji/emoji-sequences.txt",
      "18.0.0/emoji/emoji-zwj-sequences.txt",
      "18.0.0/emoji/emoji-test.txt",
    ]);
    expect(now.notes).not.toBe(old.notes);
    // C1, U+2028/9 and the noncharacters only (contracts 06c8d97 item 102): the generated TEXT_REFUSED
    expect(now.refusedText.flat()).toEqual(TEXT_REFUSED);
    // The word table admits the 31 kept emoji (emoji-ids.md §4: "changes by the 31 kept emoji and by nothing else")
    const expand = (r: [number, number][]) =>
      r.flatMap(([lo, hi]) => Array.from({ length: hi - lo + 1 }, (_, i) => lo + i));
    const before = new Set(expand(old.refusedWord));
    const after = new Set(expand(now.refusedWord));
    expect(now.emojiKept).toHaveLength(31);
    expect([...before].filter((c) => !after.has(c))).toEqual(now.emojiKept);
    expect([...after].filter((c) => !before.has(c))).toEqual([]);
  });

  it("NFC agrees with Unicode on the release's 33,813 words (test/vectors/nfc.json)", () => {
    const engine = createWordFold(loadFoldData(foldData()));
    const { nfc, notNfc } = nfcVectors();
    expect(nfc.length + notNfc.length).toBe(33813);
    const wrongNfc = nfc.map(fromHex).filter((w) => engine.toNfc(w) !== w);
    const wrongNot = notNfc.map(fromHex).filter((w) => engine.toNfc(w) === w);
    expect(wrongNfc).toEqual([]);
    expect(wrongNot).toEqual([]);
    // Every word passes the chain's word rule but for NFC (the file's premise): a notNfc word is code 14, the others
    // pass. NFC is idempotent on all of them.
    const notNfcWords = new Set(notNfc.map(fromHex));
    for (const w of [...nfc, ...notNfc].map(fromHex)) {
      const c = checkWord(w);
      if (notNfcWords.has(w) ? c.ok || c.code !== 14 : !c.ok)
        throw new Error(`not a word but for NFC: ${w}`);
      const once = engine.toNfc(w);
      if (engine.toNfc(once) !== once) throw new Error(`NFC not idempotent: ${w}`);
    }
  });
});
