// SPDX-License-Identifier: MIT
// The word rule's context rule (topic-word/1, the emoji release, contracts cc2411b items 107 and 108;
// docs/design/emoji-ids.md §2.1 to §2.3 and §2.7): where a joiner (U+200D, U+200C) and a flag's tag characters stand
// in context. Ported from contracts tools/unicode/word-chain.mjs (MIT), the chain's JS twin, and read against it line
// by line. Its tables are the chain's: PICTOGRAPH (Extended_Pictographic) and JOINING (Joining_Type D, L, R, T) from
// generated/word-context.ts, decoded once on first use, and a virama is a scalar of canonical combining class 9 from
// the one NFC engine's tables (names/nfc.ts).
//
// In the startup graph on purpose (PM, 2026-12-11): checkWord judges stored chain bytes in reads (a listing's words,
// a link's words), so it must be a complete twin of TopicWordRule that never needs the lazy fold chunk. 4,024 bytes
// raw, 1,391 gzip. The fold (word-fold.ts) judges its joiners with the same function.
import { WORD_JOINING, WORD_PICTOGRAPH, WORD_TEXT_EMOJI } from "../generated/word-context.js";
import { cccOf } from "./nfc.js";

export const ZWNJ = 0x200c;
export const ZWJ = 0x200d;
export const BLACK_FLAG = 0x1f3f4;
export const TAG_END = 0xe007f;
/** A flag holds 3 to 7 tag digits or small tag letters between the black flag and the end tag (§2.3). */
export const FLAG_TAGS_MIN = 3;
export const FLAG_TAGS_MAX = 7;
/** The canonical combining class of a virama (RFC 5892 appendix A.1 and A.2). */
const VIRAMA = 9;
const D = 1;
const L = 2;
const R = 3;
const T = 4;

export const isSkinTone = (c: number): boolean => c >= 0x1f3fb && c <= 0x1f3ff;
/** A tag digit or a small tag letter: U+E0030..U+E0039, U+E0061..U+E007A. */
export const isFlagTag = (c: number): boolean =>
  (c >= 0xe0030 && c <= 0xe0039) || (c >= 0xe0061 && c <= 0xe007a);
/** The scalars the context rule judges (code 15 when out of context): the two joiners and a flag's tag characters. */
export const needsContext = (c: number): boolean =>
  c === ZWJ || c === ZWNJ || isFlagTag(c) || c === TAG_END;

interface Tables {
  /** Flat [lo, hi, …]. */
  pict: Uint32Array;
  /** Flat [lo, hi, class, …]. */
  join: Uint32Array;
}
let tables: Tables | undefined;

/** Decode the packed tables (the encoding tools/codegen.mjs writes and checks). */
function decode(t: string, width: 2 | 3): Uint32Array {
  const rows = t.split(";");
  const out = new Uint32Array(rows.length * width);
  let hi = 0;
  rows.forEach((r, i) => {
    const f = r.split(",").map((x) => Number.parseInt(x, 36));
    const lo = hi + (f[0] as number);
    hi = lo + (f[1] as number);
    out[i * width] = lo;
    out[i * width + 1] = hi;
    if (width === 3) out[i * 3 + 2] = f[2] as number;
  });
  return out;
}
const t = (): Tables => {
  tables ??= { pict: decode(WORD_PICTOGRAPH, 2), join: decode(WORD_JOINING, 3) };
  return tables;
};

/** @internal The decoded tables, flat (PICTOGRAPH [lo, hi, …], JOINING [lo, hi, class, …]): the fold data's check. */
export const contextRows = (): { readonly pict: Uint32Array; readonly join: Uint32Array } => t();

/** The index of the row of `rows` (flat, `width` a row) holding `c`, or -1. */
function rowOf(rows: Uint32Array, width: number, c: number): number {
  let lo = 0;
  let hi = rows.length / width;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((rows[mid * width] as number) > c) hi = mid;
    else lo = mid + 1;
  }
  return lo > 0 && c <= (rows[(lo - 1) * width + 1] as number) ? lo - 1 : -1;
}

/** Whether `c` is Extended_Pictographic in the pinned table. */
export const isPictograph = (c: number): boolean => rowOf(t().pict, 2, c) >= 0;

let textEmoji: Uint32Array | undefined;
/** @internal Pinned fallback for a stored word, never a label or an ID (emoji-ids §2.4). */
export function showWord(word: string): string {
  textEmoji ??= decode(WORD_TEXT_EMOJI, 2);
  let shown = "";
  let i = 0;
  for (const ch of word) {
    const c = ch.codePointAt(0) as number;
    i += ch.length;
    const next = word.codePointAt(i) ?? -1;
    shown += ch;
    if (
      (c >= 0x30 && c <= 0x39 && next === 0x20e3) ||
      (rowOf(textEmoji, 2, c) >= 0 && !isSkinTone(next))
    )
      shown += "\ufe0f";
  }
  return shown;
}
/** `c`'s joining class in the pinned table: 1 D, 2 L, 3 R, 4 T, or 0 for none of them. */
export function joiningOf(c: number): number {
  const { join } = t();
  const k = rowOf(join, 3, c);
  return k < 0 ? 0 : (join[k * 3 + 2] as number);
}

/**
 * Whether the joiner at s[i] (U+200D or U+200C) stands in context (§2.1, §2.2). Reads its neighbours whether or not
 * the word admits them. Before U+200D an end tag counts only as the last scalar of a whole flag of §2.3.
 */
export function joinerInContext(s: readonly number[], i: number): boolean {
  const n = s.length;
  const c = s[i] as number;
  if (i === 0) return false; // nothing before it
  const p = s[i - 1] as number;
  // R2, the virama rule: either joiner directly after a scalar of class 9. What follows is not asked.
  if (cccOf(p) === VIRAMA) return true;
  if (c === ZWJ) {
    // R1: directly after it a pictograph; before it a pictograph, a skin tone directly after a pictograph, or the end
    // tag of a flag
    if (i + 1 >= n || !isPictograph(s[i + 1] as number)) return false;
    if (isPictograph(p)) return true;
    if (isSkinTone(p)) return i >= 2 && isPictograph(s[i - 2] as number);
    return p === TAG_END && flagEndingAt(s, i - 1);
  }
  // R2, the joining rule, U+200C only: (L or D) T* U+200C T* (R or D). The walks pass Transparent scalars only.
  let j = i - 1;
  while (j >= 0 && joiningOf(s[j] as number) === T) j--;
  if (j < 0) return false;
  const back = joiningOf(s[j] as number);
  if (back !== L && back !== D) return false;
  let k = i + 1;
  while (k < n && joiningOf(s[k] as number) === T) k++;
  if (k >= n) return false;
  const ahead = joiningOf(s[k] as number);
  return ahead === R || ahead === D;
}

/** The index of the end tag of the flag whose first tag character is s[i] (§2.3), or -1 when s[i] starts none. */
export function flagFrom(s: readonly number[], i: number): number {
  if (i === 0 || s[i - 1] !== BLACK_FLAG) return -1;
  let j = i;
  while (j < s.length && isFlagTag(s[j] as number)) j++;
  const count = j - i;
  return count >= FLAG_TAGS_MIN && count <= FLAG_TAGS_MAX && s[j] === TAG_END ? j : -1;
}

/** Whether s[e] is the end tag of a whole flag (U+1F3F4, 3 to 7 tag digits or small tag letters, U+E007F). */
function flagEndingAt(s: readonly number[], e: number): boolean {
  let j = e - 1;
  while (j >= 0 && isFlagTag(s[j] as number)) j--;
  const count = e - 1 - j;
  return j >= 0 && s[j] === BLACK_FLAG && count >= FLAG_TAGS_MIN && count <= FLAG_TAGS_MAX;
}

/**
 * The context scan's state: the end tag of the flag the scan last admitted (-1: none). The scan asks `inContext` of
 * every scalar needsContext names, in order, and stops at the first that fails (code 15).
 */
export interface ContextScan {
  flagEnd: number;
}

/** Whether s[i], a scalar needsContext names, stands in context (word-chain.mjs contextAt). */
export function inContext(s: readonly number[], i: number, st: ContextScan): boolean {
  const c = s[i] as number;
  if (c === ZWJ || c === ZWNJ) return joinerInContext(s, i);
  // R3: a tag digit, a small tag letter or the end tag
  if (i <= st.flagEnd) return true; // inside the flag admitted at its first tag character
  if (c === TAG_END) return false;
  const end = flagFrom(s, i);
  if (end < 0) return false;
  st.flagEnd = end;
  return true;
}
