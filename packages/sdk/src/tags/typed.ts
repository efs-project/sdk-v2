// SPDX-License-Identifier: MIT
// Typed words (PM rulings A and C, 2026-12-11): what a person typed becomes the word the chain stores by the active
// fold, and every planner and read says so rather than refusing. Text is refused only when it cannot be a word at
// all, after the fold: the fold itself refuses it (a bidi control, an invisible or a tag character), or what it folds
// to breaks the chain's word grammar. The refusal is MISUSE, before any request (a read never answers an empty page
// for an id no write can make), and its `details` name the rule and the character: where it stands and its code
// point. One function, so a planner, a read and a dialog's as-you-type line say the same thing.
import { misuse } from "../core/errors.js";
import { checkStableWord, FOLD_RULE, foldWord } from "../names/fold.js";
import type { FoldStep } from "../names/links.js";
import { checkWord, wordRefusalAt } from "../names/word.js";

/**
 * What a typed-word refusal carries in `details` (MISUSE): `index`, the word's place in the path; `rule`, the fold's
 * refusal (`bidi-control`, `invisible`, `tag-character`, …), the chain's word rule (`code` 1–14, as checkWord), or
 * `not-own-fold` (`code` "NOT_OWN_FOLD": a caller's own fold made a word the active fold changes); `char`, the
 * character the rule is about when it is about one (its place among the code points of `typed` for a fold refusal,
 * of `word` for a grammar refusal, and the code point). `word` is what the fold made, when it made one.
 */
export interface TypedWordRefusal {
  index: number;
  rule: string;
  code?: number | "NOT_OWN_FOLD";
  typed: string;
  word?: string;
  char?: { in: "typed" | "word"; index: number; codePoint: number };
  /** not-own-fold: the check that failed (checkStableWord), and what the active fold makes of the word. */
  check?: string;
  folded?: string;
}

const u = (cp: number) => `U+${cp.toString(16).toUpperCase().padStart(4, "0")}`;
const charText = (c: TypedWordRefusal["char"]) =>
  c
    ? ` (${u(c.codePoint)}, character ${c.index} of the ${c.in === "typed" ? "typed text" : "folded word"})`
    : "";

/**
 * @internal Fold one typed word with `fold` (default foldWord), refusing only text that cannot be a word: MISUSE with
 * TypedWordRefusal `details`. `stable`: also refuse a word the active fold would change (a caller's own fold can make
 * one; the default fold never does), so a write never makes a word no read by typed text finds.
 */
export function foldTyped(
  typed: unknown,
  index: number,
  fold: FoldStep | undefined,
  stable = false,
): { typed: string; word: string } {
  if (typeof typed !== "string") throw misuse(`word ${index} is not a string`, { index });
  const f = (fold ?? foldWord)(typed);
  if (!f.ok) {
    const details: TypedWordRefusal = {
      index,
      rule: f.rule,
      typed,
      ...(f.index !== undefined && f.codePoint !== undefined
        ? { char: { in: "typed" as const, index: f.index, codePoint: f.codePoint } }
        : {}),
    };
    throw misuse(
      `word ${index} cannot be a word: the fold refuses it (${f.rule})${charText(details.char)}`,
      {
        ...details,
      },
    );
  }
  const word = f.word;
  const c = checkWord(word);
  if (!c.ok) {
    const at = wordRefusalAt(word);
    const details: TypedWordRefusal = {
      index,
      rule: c.rule,
      code: c.code,
      typed,
      word,
      ...(at ? { char: { in: "word" as const, ...at } } : {}),
    };
    throw misuse(
      `word ${index} is not a word the chain admits (code ${c.code}: ${c.rule})${charText(details.char)}`,
      { ...details },
    );
  }
  if (stable) {
    const st = checkStableWord(word);
    if (!st.ok) {
      const g = foldWord(word);
      const details: TypedWordRefusal = {
        index,
        rule: "not-own-fold",
        code: "NOT_OWN_FOLD",
        typed,
        word,
        check: st.check,
        ...(g.ok ? { folded: g.word } : {}),
      };
      throw misuse(
        `word ${index} is not its own fold (${FOLD_RULE}): the fold given made a word the active fold changes`,
        { ...details },
      );
    }
  }
  return { typed, word };
}
