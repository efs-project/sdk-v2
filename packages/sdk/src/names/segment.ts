// SPDX-License-Identifier: MIT
// Path segment codecs (naming reconciliation §URLs; RFC 3986 and RFC 3987).
//   - Wire form (link(), wireSegment): pure ASCII. RFC 3986 percent-encoding of the UTF-8 bytes (section 2.1, uppercase
//     %HH), the unreserved characters (section 2.3: A-Z a-z 0-9 - . _ ~) literal, except a FINAL full stop, which is
//     written %2E: a name may end in "." since the raw-text release (contracts 06c8d97), and auto-linkers and chat apps
//     drop a full stop after a pasted link. A space is %20 wherever it stands.
//   - Display form (displaySegment): an IRI path segment (RFC 3987 section 2.2). A scalar is written as itself only when
//     it is an RFC 3987 `ucschar` and not Default_Ignorable_Code_Point, or printable ASCII outside a small escape set;
//     everything else is percent-encoded: controls, C1, private use (RFC 3987 admits `iprivate` only in a query),
//     noncharacters, surrogates, every default-ignorable scalar (direction controls, zero-width and other invisible
//     characters, variation selectors, tag characters), every White_Space scalar (auto-linkers end a link at one), and
//     the escape set's own characters. A final full stop is encoded too, for the same reason as the wire form's. The
//     tables are FIXED here (Unicode 17.0's Default_Ignorable_Code_Point and White_Space, which Unicode 18.0 leaves as
//     they are), never read from the engine's Unicode, so every engine writes the same link.
// Parsing decodes exactly once and is strict UTF-8: a display form, a wire form and encodeURIComponent's form of one
// name all parse to its bytes.
import { utf8Encode } from "../core/platform.js";
import { decodeScalars } from "./name.js";

const UNRESERVED = /^[A-Za-z0-9\-._~]$/;
const DISPLAY_ESCAPE = new Set([
  "%",
  "/",
  "?",
  "#",
  "[",
  "]",
  "\\",
  " ",
  '"',
  "<",
  ">",
  "^",
  "`",
  "{",
  "}",
  "|",
]);

/** RFC 3987 section 2.2 `ucschar`, inclusive ranges: the scalars from U+00A0 an IRI may hold as themselves. */
const UCSCHAR: readonly number[] = [
  0xa0, 0xd7ff, 0xf900, 0xfdcf, 0xfdf0, 0xffef, 0x10000, 0x1fffd, 0x20000, 0x2fffd, 0x30000,
  0x3fffd, 0x40000, 0x4fffd, 0x50000, 0x5fffd, 0x60000, 0x6fffd, 0x70000, 0x7fffd, 0x80000, 0x8fffd,
  0x90000, 0x9fffd, 0xa0000, 0xafffd, 0xb0000, 0xbfffd, 0xc0000, 0xcfffd, 0xd0000, 0xdfffd, 0xe1000,
  0xefffd,
];
/** Default_Ignorable_Code_Point (Unicode 17.0 DerivedCoreProperties.txt; unchanged in 18.0), inclusive ranges. */
const DEFAULT_IGNORABLE: readonly number[] = [
  0xad, 0xad, 0x34f, 0x34f, 0x61c, 0x61c, 0x115f, 0x1160, 0x17b4, 0x17b5, 0x180b, 0x180f, 0x200b,
  0x200f, 0x202a, 0x202e, 0x2060, 0x206f, 0x3164, 0x3164, 0xfe00, 0xfe0f, 0xfeff, 0xfeff, 0xffa0,
  0xffa0, 0xfff0, 0xfff8, 0x1bca0, 0x1bca3, 0x1d173, 0x1d17a, 0xe0000, 0xe0fff,
];
/** White_Space (Unicode PropList.txt; test/vectors/fold.json whiteSpace), inclusive ranges. */
const WHITE_SPACE: readonly number[] = [
  0x9, 0xd, 0x20, 0x20, 0x85, 0x85, 0xa0, 0xa0, 0x1680, 0x1680, 0x2000, 0x200a, 0x2028, 0x2029,
  0x202f, 0x202f, 0x205f, 0x205f, 0x3000, 0x3000,
];
const within = (t: readonly number[], cp: number): boolean => {
  for (let i = 0; i < t.length; i += 2)
    if (cp >= (t[i] as number) && cp <= (t[i + 1] as number)) return true;
  return false;
};

/** Whether `cp` is White_Space by the fold's own table (fold.json whiteSpace): fixed here, never the engine's. */
export const isFoldWhiteSpace = (cp: number): boolean => within(WHITE_SPACE, cp);

/**
 * `text` with the White_Space at its ends removed, by the fold's own table (the fold's white-space step trims the
 * same): a fixed table, so the bytes a caller stores never depend on the engine's Unicode.
 */
export function trimFoldWhiteSpace(text: string): string {
  const cps = [...text];
  let lo = 0;
  let hi = cps.length;
  while (lo < hi && isFoldWhiteSpace(cps[lo]?.codePointAt(0) as number)) lo++;
  while (hi > lo && isFoldWhiteSpace(cps[hi - 1]?.codePointAt(0) as number)) hi--;
  return cps.slice(lo, hi).join("");
}

const pct = (b: number): string => `%${b.toString(16).toUpperCase().padStart(2, "0")}`;
const FULL_STOP = 0x2e;

/**
 * Canonical wire segment for exact name bytes: pure ASCII, RFC 3986 percent-encoding with the unreserved characters
 * literal, except a final "." (%2E).
 */
export function wireSegment(bytes: Uint8Array): string {
  let out = "";
  bytes.forEach((b, i) => {
    const c = String.fromCharCode(b);
    const last = i === bytes.length - 1;
    out += b < 0x80 && UNRESERVED.test(c) && !(last && b === FULL_STOP) ? c : pct(b);
  });
  return out;
}

/**
 * Human-friendly display segment for name text (an RFC 3987 IRI segment). Parses back to the same bytes as the wire
 * form. Written as itself: printable ASCII outside the escape set, and every RFC 3987 `ucschar` that is neither
 * default-ignorable nor white space; everything else percent-encoded (see the file's header), and so a final ".".
 */
export function displaySegment(text: string): string {
  const chars = [...text];
  let out = "";
  chars.forEach((ch, i) => {
    const cp = ch.codePointAt(0) as number;
    const shown =
      cp < 0x80
        ? !DISPLAY_ESCAPE.has(ch) && cp >= 0x21 && cp !== 0x7f
        : within(UCSCHAR, cp) && !within(DEFAULT_IGNORABLE, cp) && !within(WHITE_SPACE, cp);
    const finalStop = i === chars.length - 1 && cp === FULL_STOP;
    out += shown && !finalStop ? ch : wireSegment(utf8Encode(ch));
  });
  return out;
}

export type SegmentParse =
  | { ok: true; bytes: Uint8Array }
  | { ok: false; error: "slash" | "malformed-escape" | "malformed-utf8" };

/** Decode one segment (wire, display or encodeURIComponent form) to exact bytes. Decodes exactly once. */
export function parseSegment(segment: string): SegmentParse {
  if (segment.includes("/")) return { ok: false, error: "slash" };
  const bytes: number[] = [];
  for (let i = 0; i < segment.length; ) {
    if (segment[i] === "%") {
      const m = /^%([0-9A-Fa-f]{2})/.exec(segment.slice(i, i + 3));
      if (!m) return { ok: false, error: "malformed-escape" };
      bytes.push(Number.parseInt(m[1] as string, 16));
      i += 3;
    } else {
      const cp = segment.codePointAt(i) as number;
      for (const b of utf8Encode(String.fromCodePoint(cp))) bytes.push(b);
      i += cp > 0xffff ? 2 : 1;
    }
  }
  const out = new Uint8Array(bytes);
  return decodeScalars(out) ? { ok: true, bytes: out } : { ok: false, error: "malformed-utf8" };
}
