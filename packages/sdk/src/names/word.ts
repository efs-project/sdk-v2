// SPDX-License-Identifier: MIT
// The chain's word grammar (topic-word/1, TopicProfile.wordRefusal), with no dependencies beyond the generated
// constants, the NFC tables and the word rule's context tables (names/word-context.ts): shared by the tag planners and reads (src/tags/topics.ts re-exports checkWord) and by the link grammar
// (src/names/links.ts, part of the startup router's import graph), so a link names only words the chain can hold.
import { utf8Encode } from "../core/platform.js";
import { TOPICS, WORD_REFUSED } from "../generated/constants.js";
import { isNfcScalars } from "./nfc.js";
import { type ContextScan, inContext, needsContext } from "./word-context.js";

export type GrammarCheck =
  | { ok: true; bytes: Uint8Array }
  /** `code`: the chain's own refusal code (TopicProfile); `rule`: what it means. */
  | { ok: false; code: number; rule: string };

// Code 5 (once "starts with '~'") is unused since the list release: a '~' is code 3 wherever it stands. Never reused.
const WORD_RULES: Readonly<Record<number, string>> = {
  1: "empty or longer than 255 bytes",
  2: "malformed UTF-8",
  3: "an ASCII character other than a-z, 0-9, '-', '_' and '.'",
  4: "ends with '.'",
  6: "'0x' and 40 lowercase hex characters (an address)",
  7: "a refused character (one the fold changes, white space, a control, a format, invisible, private-use or noncharacter code point, or a symbol or punctuation mark outside the admitted ones)",
  9: "starts with '-'",
  14: "not its own NFC: marks out of canonical order, or a sequence that has a composed form",
  15: "a joiner (U+200C, U+200D) or a flag's tag character out of context: U+200D between two pictographs, a joiner after a virama, U+200C between joining letters, tag characters only inside a flag",
};

/** The ASCII bytes a word may hold (TOPICS.wordAscii: a-z 0-9 - _ .), as a 128-entry table. */
const WORD_ASCII: readonly boolean[] = (() => {
  const t = new Array<boolean>(128).fill(false);
  for (const ch of TOPICS.wordAscii) t[ch.charCodeAt(0)] = true;
  return t;
})();

/**
 * @internal Whether `cp` is in a flat table of sorted, disjoint inclusive ranges [lo, hi, lo, hi, …] (the generated
 * WORD_REFUSED and TEXT_REFUSED).
 */
export function inRanges(table: readonly number[], cp: number): boolean {
  let lo = 0;
  let hi = table.length / 2 - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (cp < (table[2 * mid] as number)) hi = mid - 1;
    else if (cp > (table[2 * mid + 1] as number)) lo = mid + 1;
    else return true;
  }
  return false;
}

/** @internal Whether a word refuses the scalar `cp` from U+0080 (code 7: topics.json refused.word, Unicode 18.0.0). */
export const wordRefuses = (cp: number): boolean => inRanges(WORD_REFUSED, cp);

/** @internal Strict UTF-8: the scalar at `i` and its length, or null (overlong, surrogate, above U+10FFFF, truncated). */
export function scalarAt(b: Uint8Array, i: number): { cp: number; n: number } | null {
  const c = b[i] as number;
  const cont = (k: number, lo = 0x80, hi = 0xbf) => {
    const x = b[i + k];
    return x !== undefined && x >= lo && x <= hi ? x & 0x3f : -1;
  };
  if (c >= 0xc2 && c <= 0xdf) {
    const c1 = cont(1);
    return c1 < 0 ? null : { cp: ((c & 0x1f) << 6) | c1, n: 2 };
  }
  if (c >= 0xe0 && c <= 0xef) {
    const lo = c === 0xe0 ? 0xa0 : 0x80;
    const hi = c === 0xed ? 0x9f : 0xbf;
    const c1 = cont(1, lo, hi);
    const c2 = cont(2);
    return c1 < 0 || c2 < 0 ? null : { cp: ((c & 0x0f) << 12) | (c1 << 6) | c2, n: 3 };
  }
  if (c >= 0xf0 && c <= 0xf4) {
    const lo = c === 0xf0 ? 0x90 : 0x80;
    const hi = c === 0xf4 ? 0x8f : 0xbf;
    const c1 = cont(1, lo, hi);
    const c2 = cont(2);
    const c3 = cont(3);
    return c1 < 0 || c2 < 0 || c3 < 0
      ? null
      : { cp: ((c & 0x07) << 18) | (c1 << 12) | (c2 << 6) | c3, n: 4 };
  }
  return null;
}

const fail = (code: number): GrammarCheck => ({
  ok: false,
  code,
  rule: WORD_RULES[code] ?? `code ${code}`,
});

/**
 * checkWord's one scan, front to back over well-formed scalars: the first that fails, and its code (3 an ASCII byte
 * outside the 39, 15 a joiner or a flag's tag character out of context, 7 any other refused scalar), or null.
 */
function scanScalars(cps: readonly number[]): { code: 3 | 7 | 15; index: number } | null {
  const st: ContextScan = { flagEnd: -1 };
  for (let i = 0; i < cps.length; i++) {
    const c = cps[i] as number;
    if (c < 0x80) {
      if (!WORD_ASCII[c]) return { code: 3, index: i };
      continue;
    }
    if (needsContext(c)) {
      if (!inContext(cps, i, st)) return { code: 15, index: i };
    } else if (wordRefuses(c)) return { code: 7, index: i };
  }
  return null;
}

/**
 * The chain's word grammar (topic-word/1, TopicProfile.wordRefusal; the emoji release, contracts cc2411b): 1–255 bytes
 * of strict UTF-8; of ASCII only a–z, 0–9, '-', '_' and '.'; no scalar of the refused table, except a joiner or a flag's
 * tag character in context; its own NFC; not ending with '.'; not starting with '-'; not '0x' and 40 lowercase hex
 * digits. It returns the chain's FIRST refusal: the length (1); then ONE scan from the first scalar, the first that
 * fails deciding: an ASCII byte outside the 39 (3), U+200C, U+200D or a flag's tag character out of context (15), any
 * other refused scalar (7); a malformed byte is 2 after the codes of the scalars before it; then a word that is not its
 * own NFC (14); then a trailing '.' (4), a leading '-' (9), an address (6).
 *
 * The context rule (contracts docs/design/emoji-ids.md §2; names/word-context.ts): U+200D between two pictographs (a
 * skin tone or a flag's end tag may stand before it); U+200C or U+200D directly after a virama; U+200C between joining
 * letters; a flag's tag characters only as U+1F3F4, 3 to 7 tag digits or small tag letters, U+E007F. Its look-ahead
 * reads nothing at or past a malformed byte. U+FE0F and U+FE0E stay code 7.
 *
 * Code 14 is judged by the SDK's own NFC at the chain's pinned Unicode, 18.0.0 (src/names/nfc.ts, from the vendored
 * fold.json tables), never the engine's String.prototype.normalize: an engine at another Unicode would admit words the
 * chain refuses (Node 24, Unicode 17.0, admitted 15 of nfc.json's). A code point the pin doesn't assign is a starter
 * with no mapping, whatever the engine's Unicode.
 *
 * Contract-capable: this is TopicWordRule's twin (the same tables, the same order), synchronous and complete; it never
 * needs the lazy fold data.
 */
export function checkWord(word: string | Uint8Array): GrammarCheck {
  const b = typeof word === "string" ? utf8Encode(word) : word;
  if (b.length === 0 || b.length > TOPICS.wordMax) return fail(1);
  // The scalars up to the first malformed byte (the context rule's look-ahead reads nothing at or past it).
  const cps: number[] = [];
  let malformed = false;
  for (let i = 0; i < b.length; ) {
    const c = b[i] as number;
    if (c < 0x80) {
      cps.push(c);
      i++;
      continue;
    }
    const s = scalarAt(b, i);
    if (!s) {
      malformed = true;
      break;
    }
    cps.push(s.cp);
    i += s.n;
  }
  const first = scanScalars(cps);
  if (first !== null) return fail(first.code);
  if (malformed) return fail(2);
  // NFC at the chain's pinned Unicode (18.0.0), from the vendored tables: never the engine's normalize()
  if (cps.some((c) => c >= 0x80) && !isNfcScalars(cps)) return fail(14);
  if (b[b.length - 1] === 0x2e) return fail(4);
  if (b[0] === 0x2d) return fail(9);
  if (
    b.length === 42 &&
    b[0] === 0x30 &&
    b[1] === 0x78 &&
    b.subarray(2).every((c) => (c >= 0x30 && c <= 0x39) || (c >= 0x61 && c <= 0x66))
  )
    return fail(6);
  return { ok: true, bytes: b };
}

/**
 * The character a word refusal names, where it stands: its place among the word's code points and the code point,
 * for the refusals that are about one character (2 malformed UTF-8: the first unpaired surrogate; 3 an ASCII
 * character; 7 a refused character; 15 a joiner or a flag's tag character out of context: the scalar checkWord's scan
 * judged; 4 the trailing '.'; 9 the leading '-'). Null for the others (1 the length, 6 the
 * address shape, 14 NFC: about the word as a whole) and for a word checkWord admits.
 */
export function wordRefusalAt(word: string): { index: number; codePoint: number } | null {
  const c = checkWord(word);
  if (c.ok) return null;
  const cps = [...word].map((ch) => ch.codePointAt(0) as number);
  const at = (index: number) =>
    index >= 0 && index < cps.length ? { index, codePoint: cps[index] as number } : null;
  switch (c.code) {
    case 2:
      return at(cps.findIndex((cp) => cp >= 0xd800 && cp <= 0xdfff));
    case 3:
    case 7:
    case 15: {
      // the scalar checkWord's own scan judged (a malformed scalar is code 2, so none is before it)
      const first = scanScalars(cps);
      return first === null ? null : at(first.index);
    }
    case 4:
      return at(cps.length - 1);
    case 9:
      return at(0);
    default:
      return null;
  }
}
