// SPDX-License-Identifier: MIT
// The SDK's word fold: what a typed word becomes before the chain's word grammar checks it.
//
// RULED 2026-11-26 (Q53), IN FORCE since the re-vendor of contracts 06c8d97: NFKC_Casefold plus the white-space step
// (`efs/fold/1`), built in word-fold.ts from pinned data only (Unicode 18.0.0; its NFC is names/nfc.ts, the SDK's one
// NFC engine). THE SWITCH (below, docs/design/tags-0.1.md §2) follows the vendored bundle: it carries the contracts'
// fold data (test/vectors/fold.json, a release document under the digest), so codegen adds WORD_FOLD_DATA to
// src/generated/inputs.ts and this module is switched: FOLD_RULE is "efs/fold/1", foldWord is the ruled fold, and
// checkStableWord is "the word is its own fold" (no engine Unicode). A bundle without the data (contracts cb35766 and
// older) would get the switch's off position, the INTERIM fold (PM default D15, 2026-11-26), unchanged:
//   - a word made only of ASCII: the fold evaluation's white-space step (docs/design/fold-evaluation/analyze.py
//     `pre`), then A–Z to a–z ("model _ y" and "model y" are model_y; "model__y", "__init__" and "_tesla" keep
//     their underscores). The ruled fold is exactly this on every all-ASCII word;
//   - any other word: exactly as typed, with a write guard (interimCheckStableWord) that uses the engine's Unicode.
//
// The ruled fold's engine and data (3.4 KB and 42 KB gzipped at cc2411b; the NFC tables stay in the startup graph,
// generated/nfc.js) are their own chunk, reached by a dynamic import on first use, never from the main entry's static
// graph. An all-ASCII word never needs them, and neither does a word the chain's grammar admits as it is (checkWord, in
// the startup graph: the fold is the identity on every admitted word, "école", a woman technologist emoji, a flag, a
// Persian word with U+200C), so an app that only reads stored words and links the SDK wrote never loads them (PM
// 2026-12-11, the cold fold of admitted words). foldWord stays synchronous: before the data is loaded, any other word
// with a non-ASCII character ("École", "Straße", a heart with U+FE0F, a joiner out of context) is MISUSE
// `FOLD_NOT_LOADED` (never the interim fold). The SDK's async reads and planners load it themselves when they meet such
// a word (foldReady); a
// sync caller (parseLink, placeId, namedKeyForm, …) awaits loadWordFold() first.
import { EfsFault, misuse, type Reason, reason } from "../core/errors.js";
// A namespace, read through a plain object (vendoredSource): WORD_FOLD_DATA exists only when the fold data is
// vendored, so a named import would not compile (or would bundle with a missing-export warning) today.
import * as generatedInputs from "../generated/inputs.js";
import type { FoldStep } from "./links.js";
import { isNfc } from "./nfc.js";
import { checkWord } from "./word.js";
import type { WordFold } from "./word-fold.js";

const INTERIM_RULE = "efs-sdk/fold/interim-ascii-1";
/** The ruled fold's name: word-fold.ts WORD_FOLD_RULE (a copy, so this module never imports the engine). */
const RULED_RULE = "efs/fold/1";
/** The fold's name: the ruled fold (the vendored bundle carries its data), or the interim ASCII fold without it. */
export type FoldRule = typeof INTERIM_RULE | typeof RULED_RULE;

/** Every UTF-16 code unit below 0x80: the word is ASCII only. */
const asciiOnly = (w: string): boolean => {
  for (let i = 0; i < w.length; i++) if (w.charCodeAt(i) >= 0x80) return false;
  return true;
};

/** The evaluation's white space among ASCII: tab, LF, VT, FF, CR and space. */
const isSpace = (c: number): boolean => (c >= 0x09 && c <= 0x0d) || c === 0x20;
const UNDERSCORE = 0x5f;

/** The interim fold of one typed word (see the header). Never fails: the chain's grammar judges the result. */
const interimFold: FoldStep = (typed) => {
  if (!asciiOnly(typed)) return { ok: true, word: typed };
  const cps = [...typed].map((ch) => ch.charCodeAt(0));
  let from = 0;
  let to = cps.length;
  while (from < to && isSpace(cps[from] as number)) from++;
  while (to > from && isSpace(cps[to - 1] as number)) to--;
  const out: number[] = [];
  for (let i = from; i < to; ) {
    const c = cps[i] as number;
    if (isSpace(c) || (c === UNDERSCORE && i + 1 < to && isSpace(cps[i + 1] as number))) {
      // A run of white space and underscores: one underscore if it holds any white space (an underscore just before
      // it joins the run too).
      let j = i;
      let saw = false;
      while (j < to && (isSpace(cps[j] as number) || cps[j] === UNDERSCORE)) {
        saw = saw || isSpace(cps[j] as number);
        j++;
      }
      if (saw) {
        while (out.length > 0 && out[out.length - 1] === UNDERSCORE) out.pop();
        out.push(UNDERSCORE);
        i = j;
        continue;
      }
    }
    out.push(c >= 0x41 && c <= 0x5a ? c + 0x20 : c);
    i++;
  }
  return { ok: true, word: String.fromCharCode(...out) };
};

/**
 * Why a word is not stable (checkStableWord). Under the ruled fold, the one check `not-folded` (the word is not its own
 * fold); under the interim fold, the other five.
 */
export type UnstableCheck =
  | "not-folded"
  | "nfc"
  | "lowercase"
  | "nfkc-casefold"
  | "unassigned-or-private"
  | "leading-mark";
export type StableWordCheck = { ok: true } | { ok: false; check: UnstableCheck };

const CHANGES_UNDER_NFKC_CASEFOLD = /\p{Changes_When_NFKC_Casefolded}/u;
const PRIVATE_OR_UNASSIGNED = /[\p{Co}\p{Cn}]/u;
const LEADING_MARK = /^\p{M}/u;

// ---- INTERIM: the write guard of the switch's off position. Unreachable while the bundle carries the fold data (it
// does since 06c8d97); the only use of the engine's Unicode in this module.

/**
 * Interim (tag PM, 2026-11-26): whether a word reads the same under both candidate fold rules, so writing it now can
 * never leave text a ruling would fold differently. An all-ASCII word is always
 * stable (foldWord made it so). A word with any other character is stable only when all of these hold:
 *   - it is NFC already;
 *   - lowercasing leaves it unchanged (rule A's fixed point, the final sigma included);
 *   - no character of it changes under NFKC_Casefold (rule B's fixed point: ß, ς, both Cherokee cases, full-width
 *     forms, ligatures and default-ignorable characters);
 *   - it holds no private-use or unassigned character, and doesn't start with a combining mark (both rules refuse
 *     those).
 * The NFC check is the SDK's own at the chain's pin, Unicode 18.0.0 (src/names/nfc.ts). The other four still use the
 * engine's Unicode data (Node 24: Unicode 17.0), so two engines can disagree on characters newer than one of them;
 * the check is interim and goes when the ruled fold switches on (checkStableWord becomes "its own fold"). The planners apply
 * it to writes that add a statement; reads and links still pass such a word through, and taking a statement back is
 * never refused, so anything written before can be found and cleaned up.
 */
function interimCheckStableWord(word: string): StableWordCheck {
  if (asciiOnly(word)) return { ok: true };
  if (!isNfc(word)) return { ok: false, check: "nfc" };
  if (word.toLowerCase() !== word) return { ok: false, check: "lowercase" };
  if (CHANGES_UNDER_NFKC_CASEFOLD.test(word)) return { ok: false, check: "nfkc-casefold" };
  if (PRIVATE_OR_UNASSIGNED.test(word)) return { ok: false, check: "unassigned-or-private" };
  if (LEADING_MARK.test(word)) return { ok: false, check: "leading-mark" };
  return { ok: true };
}

// ---- THE SWITCH

/** @internal Loads the ruled fold: its engine and its data, their own chunk. */
export type WordFoldSource = () => Promise<WordFold>;

/** @internal The fold in force: its rule, its steps, and how its data is loaded. */
export interface FoldSwitch {
  readonly rule: FoldRule;
  readonly foldWord: FoldStep;
  checkStableWord(word: string): StableWordCheck;
  /** Load the ruled fold's data (once; a failed load can be retried). Resolves at once under the interim fold. */
  load(): Promise<void>;
  /** Whether a word with a non-ASCII character can be folded now (always, under the interim fold). */
  loaded(): boolean;
  /**
   * What a caller must await before folding these texts with the default fold, or undefined when nothing: the interim
   * fold, a caller's own fold, no text that needs the data (every non-ASCII text a word the chain's grammar admits as it
   * is, which the fold leaves as it is), or the data already loaded. Each text is a string or a list (its strings are
   * read; anything else is skipped).
   */
  ready(fold: FoldStep | null | undefined, ...texts: unknown[]): Promise<void> | undefined;
}

/** A text the ruled fold needs its data for: a non-ASCII word the chain's grammar does not admit as it is. */
const needsWord = (w: string): boolean => !asciiOnly(w) && !checkWord(w).ok;
const needsData = (v: unknown): boolean =>
  typeof v === "string"
    ? needsWord(v)
    : Array.isArray(v) && v.some((x) => typeof x === "string" && needsWord(x));

/** @internal The switch over a source of the ruled fold; `null`: the interim fold (no fold data vendored). */
export function createFoldSwitch(source: WordFoldSource | null): FoldSwitch {
  if (source === null)
    return {
      rule: INTERIM_RULE,
      foldWord: interimFold,
      checkStableWord: interimCheckStableWord,
      load: () => Promise.resolve(),
      loaded: () => true,
      ready: () => undefined,
    };
  let ruled: WordFold | null = null;
  let loading: Promise<void> | null = null;
  const load = (): Promise<void> => {
    if (ruled !== null) return Promise.resolve();
    loading ??= source().then(
      (f) => {
        if (f.rule !== RULED_RULE)
          throw new EfsFault(
            "INVARIANT",
            `the vendored word fold is ${String(f.rule)}, not ${RULED_RULE}`,
          );
        ruled = f;
      },
      (e: unknown) => {
        loading = null; // a failed load (a chunk that didn't arrive) can be retried
        // A fault of the data itself (INVARIANT) as it is; anything else (the import's own error) as the SDK's fault.
        if (e instanceof EfsFault) throw e;
        throw new EfsFault(
          "FOLD_UNAVAILABLE",
          "the word fold's data could not be loaded (a chunk that didn't arrive?): try again",
          { cause: e, details: { retry: "transient" } },
        );
      },
    );
    return loading;
  };
  // An all-ASCII word: the ruled fold is the interim fold there (word-fold.ts header; tested on every vector and on
  // random strings), so it never needs the data. A word the chain's grammar admits (checkWord, startup graph): the
  // ruled fold is the identity there (word-identity.test.ts, fold-cold.test.ts), so it needs no data either.
  const foldWord: FoldStep = (typed) => {
    if (asciiOnly(typed)) return interimFold(typed);
    if (ruled === null) {
      if (checkWord(typed).ok) return { ok: true, word: typed };
      throw misuse(
        "the word fold (efs/fold/1) is not loaded yet: await loadWordFold() before folding a word with a non-ASCII character",
        { code: "FOLD_NOT_LOADED" },
      );
    }
    return ruled.foldWord(typed);
  };
  return {
    rule: RULED_RULE,
    foldWord,
    checkStableWord: (word) => {
      const f = foldWord(word);
      return f.ok && f.word === word ? { ok: true } : { ok: false, check: "not-folded" };
    },
    load,
    loaded: () => ruled !== null,
    ready: (fold, ...texts) =>
      (fold === undefined || fold === null || fold === foldWord) &&
      ruled === null &&
      texts.some(needsData)
        ? load()
        : undefined,
  };
}

/** WORD_FOLD_DATA's loader, when the vendored bundle carries the fold data (codegen); otherwise null. */
function vendoredSource(ns: object): WordFoldSource | null {
  const d = (ns as { WORD_FOLD_DATA?: { load?: unknown } }).WORD_FOLD_DATA;
  return typeof d?.load === "function" ? (d.load as WordFoldSource) : null;
}

const ACTIVE: FoldSwitch = /* @__PURE__ */ createFoldSwitch(vendoredSource(generatedInputs));

/** The fold's name, for an app that says which fold it applied ("Saved as notes"): see FoldRule. */
export const FOLD_RULE: FoldRule = ACTIVE.rule;

/**
 * Fold one typed word (see the header): the ruled fold, efs/fold/1 ("École" → "école", "Straße" → "strasse"). A word
 * the chain's grammar admits as it is ("école", a joined emoji, any word read from the chain) folds to itself at any time; any
 * other word with a non-ASCII character needs the data loaded (loadWordFold): before that it is MISUSE
 * `FOLD_NOT_LOADED`. Its
 * refusals are the FoldStep rules (a bidi control, invisible or tag character). (Without the fold data in the bundle:
 * the interim fold, which never fails.)
 */
export const foldWord: FoldStep = ACTIVE.foldWord;

/**
 * Whether a word may be written now. Under the ruled fold: exactly when it is its own fold (check `not-folded`
 * otherwise). Under the interim fold, whether it reads the same under both candidate rules: an all-ASCII word always
 * is (foldWord made it so); any other word only when it is NFC, unchanged by lowercasing and by NFKC_Casefold, holds no
 * private-use or unassigned character, and doesn't start with a combining mark (checks `nfc`, `lowercase`,
 * `nfkc-casefold`, `unassigned-or-private`, `leading-mark`), using the engine's Unicode data. The planners apply it to
 * writes that add a statement; reads and links still pass such a word through, and taking a statement back is never
 * refused, so anything written before can be found and cleaned up.
 */
export function checkStableWord(word: string): StableWordCheck {
  return ACTIVE.checkStableWord(word);
}

/**
 * Load the ruled word fold's data (its own chunk, about 46 KB gzipped with its engine), once. Resolves at once under the interim fold
 * and when it is loaded. The SDK's reads and planners call it themselves when a word needs it; a caller of a
 * synchronous fold (foldWord, parseLink, placeId, namedKeyForm, …) awaits it first. A failed load can be retried.
 */
export function loadWordFold(): Promise<void> {
  return ACTIVE.load();
}

/** @internal Whether foldWord can fold a word with a non-ASCII character now (always, under the interim fold). */
export function wordFoldLoaded(): boolean {
  return ACTIVE.loaded();
}

/**
 * @internal Await a load foldReady asked for: null once loaded, or, when the data could not be loaded
 * (FOLD_UNAVAILABLE), the transient reason a read or planner returns as UNKNOWN. Any other fault is thrown.
 */
export async function foldLoaded(ready: Promise<void>): Promise<Reason | null> {
  try {
    await ready;
    return null;
  } catch (e) {
    if (e instanceof EfsFault && e.code === "FOLD_UNAVAILABLE")
      return reason("FOLD_UNAVAILABLE", "transient", e.message);
    throw e;
  }
}

/** @internal What an SDK entry point awaits before it folds `texts` with `fold` (default foldWord): FoldSwitch.ready. */
export function foldReady(
  fold: FoldStep | null | undefined,
  ...texts: unknown[]
): Promise<void> | undefined {
  return ACTIVE.ready(fold, ...texts);
}
