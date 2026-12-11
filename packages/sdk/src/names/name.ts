// SPDX-License-Identifier: MIT
// files-name/3: the exact on-chain grammar (contracts src/profiles/rules/FilesNameRule.sol; the raw-text release,
// contracts 06c8d97 item 101: a name refuses only what has a written technical reason). Byte-exact and case-sensitive;
// the contract never normalizes, and neither does the SDK when it writes: a name is stored as given. checkName reports
// whether a name is its own NFC (`nfc`), for a caller that wants to warn about look-alike names; nothing refuses one
// that is not. Vectors: test/vectors/names.json.
import { utf8Encode } from "../core/platform.js";
import { FILE_NAMES, TEXT_REFUSED } from "../generated/constants.js";
import { isNfcScalars, toNfc } from "./nfc.js";
import { inRanges } from "./word.js";

/** The name profile folder and file names are checked against: files-name/3 (UTF-8, byte-exact, case-sensitive). */
export const NAME_PROFILE: typeof FILE_NAMES.profile = FILE_NAMES.profile;
/** The longest name files-name/3 admits, in UTF-8 bytes. */
export const MAX_NAME_BYTES = 255;

export type NameInput = string | Uint8Array;

export type NameCheck =
  | { status: "VALID"; bytes: Uint8Array; text: string; nfc: boolean }
  | { status: "INVALID"; rule: NameRule; at?: number }
  | { status: "UNSUPPORTED_BY_PROFILE"; profile: string };

/**
 * Why a name is refused, the chain's checks in its own order (FilesName.valid; names.json `reason` in brackets): the
 * length (`empty`, `too-long` [length]), `reserved-prefix` (starts with `~efs` [reserved-prefix]), `dot-segment` (the
 * whole name is `.` or `..` [dot-segment]), then scanning from the first byte the first of `reserved-character` (one
 * of `/ \ # ? % < > " | : *` and `;`: links and EFS URL syntax keep them [ascii]), `excluded-character` (a C0
 * control, tab, LF and CR included, or DEL [ascii]; a C1 control, U+2028, U+2029 or a noncharacter [excluded]) or
 * `malformed-utf8` [utf8]. Since the raw-text release a name may end in `.` or in white space, start with white space,
 * and hold direction controls and invisible format characters: the chain admits them, so the SDK does.
 */
export type NameRule =
  | "empty"
  | "too-long"
  | "reserved-prefix"
  | "dot-segment"
  | "reserved-character"
  | "excluded-character"
  | "malformed-utf8";

/** The printable ASCII a name may not hold (FILE_NAMES.asciiRefused), as a 128-entry table. */
const ASCII_RESERVED: readonly boolean[] = (() => {
  const t = new Array<boolean>(128).fill(false);
  for (const ch of FILE_NAMES.asciiRefused) t[ch.charCodeAt(0)] = true;
  return t;
})();

/** Printable ASCII the rule refuses anywhere in a name (FILE_NAMES.asciiRefused). */
const isRefusedAscii = (cp: number): boolean => cp < 0x80 && ASCII_RESERVED[cp] === true;

/**
 * Every scalar files-name/3 refuses anywhere in a name: the reserved ASCII, every C0 control (tab, LF and CR
 * included), DEL, and from U+0080 the same scalars a text refuses (TEXT_REFUSED: C1, U+2028, U+2029, the
 * noncharacters).
 */
export function isExcluded(cp: number): boolean {
  if (cp < 0x80) return cp <= 0x1f || cp === 0x7f || isRefusedAscii(cp);
  return inRanges(TEXT_REFUSED, cp);
}

/** Encode a name as UTF-8 exactly as given (no normalization). */
export function nameBytes(input: NameInput): Uint8Array {
  return typeof input === "string" ? utf8Encode(input) : input;
}

/** Strict UTF-8 decode into scalars: no overlong forms, no surrogates, nothing above U+10FFFF. Null if malformed. */
export function decodeScalars(bytes: Uint8Array): { scalars: number[]; text: string } | null {
  const scalars: number[] = [];
  for (let i = 0; i < bytes.length; ) {
    const s = scalarAt(bytes, i);
    if (!s) return null;
    scalars.push(s.cp);
    i += s.w;
  }
  return { scalars, text: String.fromCodePoint(...scalars) };
}

/** One scalar from a strict UTF-8 decode at `i`, or null (overlong, surrogate, above U+10FFFF, truncated). */
function scalarAt(bytes: Uint8Array, i: number): { cp: number; w: number } | null {
  const b0 = bytes[i] as number;
  let cp: number;
  let w: number;
  if (b0 < 0x80) return { cp: b0, w: 1 };
  if (b0 >= 0xc2 && b0 <= 0xdf) {
    w = 2;
    cp = b0 & 0x1f;
  } else if (b0 >= 0xe0 && b0 <= 0xef) {
    w = 3;
    cp = b0 & 0x0f;
  } else if (b0 >= 0xf0 && b0 <= 0xf4) {
    w = 4;
    cp = b0 & 0x07;
  } else return null;
  if (i + w > bytes.length) return null;
  for (let j = 1; j < w; j++) {
    const c = bytes[i + j] as number;
    if ((c & 0xc0) !== 0x80) return null;
    cp = (cp << 6) | (c & 0x3f);
  }
  if (w === 3 && (cp < 0x800 || (cp >= 0xd800 && cp <= 0xdfff))) return null;
  if (w === 4 && (cp < 0x10000 || cp > 0x10ffff)) return null;
  return { cp, w };
}

/**
 * Check a name against files-name/3. Strings are encoded as given: the SDK never re-normalizes a caller's text
 * here, so the result is exactly what the contract would decide, and `rule` is the chain's first failed check
 * (NameRule). `nfc` on a valid name says whether it is its own NFC at the pinned Unicode (18.0.0): informative only,
 * never a refusal.
 */
export function checkName(input: NameInput, profile: string = NAME_PROFILE): NameCheck {
  if (profile !== NAME_PROFILE) return { status: "UNSUPPORTED_BY_PROFILE", profile };
  const bytes = nameBytes(input);
  const n = bytes.length;
  if (n === 0) return { status: "INVALID", rule: "empty" };
  if (n > MAX_NAME_BYTES) return { status: "INVALID", rule: "too-long" };
  if (n >= 4 && bytes[0] === 0x7e && bytes[1] === 0x65 && bytes[2] === 0x66 && bytes[3] === 0x73) {
    return { status: "INVALID", rule: "reserved-prefix" };
  }
  if ((n === 1 || n === 2) && bytes.every((b) => b === 0x2e))
    return { status: "INVALID", rule: "dot-segment" };
  // the scan, in byte order: the first refused byte or scalar decides (`at` counts scalars)
  const scalars: number[] = [];
  for (let i = 0; i < n; ) {
    const s = scalarAt(bytes, i);
    if (!s) return { status: "INVALID", rule: "malformed-utf8" };
    if (isRefusedAscii(s.cp))
      return { status: "INVALID", rule: "reserved-character", at: scalars.length };
    if (isExcluded(s.cp))
      return { status: "INVALID", rule: "excluded-character", at: scalars.length };
    scalars.push(s.cp);
    i += s.w;
  }
  const text = String.fromCodePoint(...scalars);
  return { status: "VALID", bytes, text, nfc: isNfcScalars(scalars) };
}

/**
 * The NFC form of a name, at the chain's pinned Unicode (18.0.0; never the engine's normalize(), so every engine gives
 * the same name, and the same key). Nothing in the SDK calls it: a name is written exactly as the caller gives it,
 * and two names that differ only in normalization are two different names on chain. For an app that chooses to
 * offer the NFC form (when checkName says `nfc: false`).
 */
export function normalizeName(text: string): string {
  return toNfc(text);
}
