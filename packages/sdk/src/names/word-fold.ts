// SPDX-License-Identifier: MIT
// The RULED word fold (James, 2026-11-26, Q53): NFKC_Casefold plus the white-space step, with the emoji release's three
// exceptions (contracts cc2411b item 109; docs/design/emoji-ids.md §3). IN FORCE since contracts 06c8d97 vendors its
// data: foldWord in fold.ts is this fold (see "The data" below). Nothing here reads the JS engine's Unicode tables (no
// normalize(), no \p{…}, no toLowerCase()): every Unicode fact comes from the pinned data file, Unicode 18.0.0, in the
// shape agreed with the contracts dev (contracts-v2 tools/unicode/README.md "fold.json"; its `notes` state each key):
//   { unicode: "18.0.0", notes?: string, sources: [{ file, sha256 }],
//     nfkcCasefold: rows ascending by lo, no code point in two rows; a code point in no row maps to itself:
//       [lo, hi, [mapped scalars]]   every code point lo..hi maps to the list (an empty list: removed)
//       [lo, hi, [first], step]      a run: lo, lo+step, … up to hi; code point c maps to first + (c − lo)
//     decomposition, ccc, composition: the NFC tables. Not read here: ONE NFC engine, names/nfc.ts, from the same
//       file's tables packed into generated/nfc.ts (codegen checks them); the fold's lazy chunk leaves them out
//     extendedPictographic, joiningType: the word rule's context tables. Not read here either: names/word-context.ts
//       has them (generated/word-context.ts, in the startup graph for checkWord; the lazy chunk leaves them out). When
//       present (a test feeding the release's file) they must equal those tables
//     emojiKept: [scalars]: the emoji the fold maps to themselves although NFKC_Casefold would change them (31 at 18.0.0)
//     whiteSpace, refusedWord, refusedText, unassigned: [[lo, hi] …],  leftToSdk: [scalars],
//     never: { controls, privateUse, surrogates, bidiControls, invisibles, tagCharacters }: rule 3's groups, ranges,
//     neverAction?: { <group>: "refuse" | "remove" } for every group (the next contracts pin; absent: every group
//       refuses, contracts cc2411b): see NEVER GROUPS below,
//     emojiPresentation?: [[lo, hi] …] (the next contracts pin; the same shape as extendedPictographic) }
//
// The rule, for a typed word (docs/design/fold-evaluation, `pre` and `full` in analyze.py; tags-0.1 §2; emoji-ids §3;
// the reference is contracts tools/unicode/word-fold.mjs, without the white-space step):
//   1. the white-space step: White_Space trimmed at both ends; a maximal run of White_Space and underscores that holds
//      at least one White_Space character becomes one underscore (`model _ y` and `model y` give model_y; `model__y`,
//      `__init__` and `_tesla` keep their underscores);
//   2. a flag in the word is kept whole: U+1F3F4, 3 to 7 tag digits or small tag letters, U+E007F (looked for in the
//      word as typed, before anything is mapped);
//   3. `never` (rule 3): a character of a `never` group outside a kept flag takes its group's action, which is the
//      data's (`neverAction`, NEVER GROUPS): in a group that is removed it is dropped; in a group that refuses, it
//      refuses the word (its group's rule) when NFKC_Casefold would change it, and is otherwise left in place for the
//      chain's grammar (a control, private use: checkWord refuses it with the chain's own code). At contracts cc2411b
//      every group refuses. A character typed inside a flag takes the flag apart: the flag was looked for in the word
//      as typed, so its tag characters are then outside a flag too;
//   4. toNFKC_Casefold with the exceptions: each scalar is mapped through NFKC_CF, except an emoji of `emojiKept`, a
//      joiner (U+200D, U+200C) and a kept flag's tag characters, which map to themselves; then NFC (names/nfc.ts: full
//      canonical decomposition, Hangul algorithmic; canonical ordering by ccc; canonical composition). This is the UCD's
//      definition ("apply NFC after mapping each character", DerivedNormalizationProps.txt) and ICU's: the mapping is
//      applied to the string as typed, not to its NFD;
//   5. the joiners: each is judged where it then stands by the chain's context rule (names/word-context.ts
//      joinerInContext: U+200D between pictographs, either joiner after a virama, U+200C between joining letters); the
//      ones that fail are removed together, then NFC again, and the judging repeats until none fails;
//   6. step 1 again, on the folded text: a compatibility mapping can make white space (U+3000 → space) or an
//      underscore (U+FF3F → _). Step 3 again finds nothing: no mapping makes a character of `never` (loadFoldData
//      checks it).
// Steps 2 to 5 are the contracts' reference fold's (tools/unicode/word-fold.mjs), in its order. RULED (coordinator,
// 2026-12-11): the reference's `empty`/`refused-character` steps are checkWord's codes 1/7 here; the same words are
// refused. The SDK's fold leaves what it can't cure (nothing left, a scalar of the word table left) for checkWord
// (tags-0.1 §2), so a link or a plan reports the chain's own code for it. Held so on the vectors
// (emoji-vectors.test.ts: a foldRefuses row is "foldWord refuses, or checkWord refuses what it gives").
// Unassigned code points are admitted (James, 2026-12-10): the fold maps them as the data says (to themselves, except
// the unassigned Default_Ignorables, which NFKC_CF removes). `unassigned` is loaded and checked, never used to refuse.
// For an all-ASCII word this is exactly the interim fold (A–Z to a–z, the same white-space step). On a word checkWord
// admits it is the identity (test/word-identity.test.ts holds it to every admitted vector and a random sample).
//
// TS-only: the chain never folds (it checks that a stored word is its own fold, through checkWord's rules). The fold
// decides which word a typed text becomes, so it decides meaning: it is held to the contracts' reference fold by the
// vendored vectors (test/vectors/emoji.json folds, foldRefuses; fold.json).
//
// TODO (next contracts pin): `emojiPresentation` (Emoji_Presentation, the same shape as extendedPictographic) is read
// and checked when present, and used by nothing yet. The display helper that puts U+FE0F back after an emoji without
// Emoji_Presentation (emoji-ids.md §2.4; display only, TS-only, never an id) waits for that data and emoji.json `shown`.
//
// The data: tools/codegen.mjs writes it from protocol-inputs into src/generated/fold-data.ts, fold.ts builds this fold
// from it (lazily, on loadWordFold or an async entry's first non-ASCII word), and foldWord, FOLD_RULE and
// checkStableWord are switched to it (docs/design/tags-0.1.md §2).
import { EfsFault } from "../core/errors.js";
import type { FoldStep } from "./links.js";
import { nfcScalars } from "./nfc.js";
import { contextRows, flagFrom, joinerInContext, ZWJ, ZWNJ } from "./word-context.js";

/** The ruled fold's name (the evaluation's `efs/fold/1`): NFKC_Casefold plus the white-space step, Unicode 18.0.0. */
export const WORD_FOLD_RULE = "efs/fold/1";
/** The Unicode version the fold data must carry. */
export const WORD_FOLD_UNICODE = "18.0.0";

/** Rule 3's groups, as `never` names them, and the refusal each gives where its group refuses (NEVER GROUPS). */
const NEVER = {
  controls: "control",
  privateUse: "private-use",
  surrogates: "surrogate",
  bidiControls: "bidi-control",
  invisibles: "invisible",
  tagCharacters: "tag-character",
} as const;
export type NeverGroup = keyof typeof NEVER;
/** Why the ruled fold refuses a word: a character of a refusing `never` group that the mapping would change (step 3). */
export type WordFoldRefusal = (typeof NEVER)[NeverGroup];

type Ranges = [number, number][];
/**
 * NEVER GROUPS: what a `never` group does with its characters is the data's, `neverAction` beside `never` (the next
 * contracts pin, its shape as the contracts dev sent it on 2026-12-11): "refuse" (the word is refused with the group's
 * rule) or "remove" (the character is dropped), for every group. Absent (contracts cc2411b): every group refuses.
 * neverActionOf() is the ONE place that reads it, so that pin costs a lock bump and vectors, never the fold.
 */
export type NeverActionName = "refuse" | "remove";

/** The fold data file, in the shape agreed with the contracts dev (header). */
export interface FoldData {
  unicode: string;
  notes?: string;
  sources: { file: string; sha256: string }[];
  nfkcCasefold: ([number, number, number[]] | [number, number, [number], number])[];
  /** The NFC tables: accepted, never read (names/nfc.ts has them, from generated/nfc.ts). */
  decomposition?: unknown;
  ccc?: unknown;
  composition?: unknown;
  /** The word rule's context tables: accepted when equal to names/word-context.ts's (the fold judges joiners there). */
  extendedPictographic?: Ranges;
  joiningType?: [number, number, "D" | "L" | "R" | "T"][];
  /** The emoji NFKC_Casefold would change that the fold maps to themselves (emoji-ids.md §3.1). */
  emojiKept: number[];
  /** Emoji_Presentation (the next contracts pin): read and checked when present, used by nothing yet (header TODO). */
  emojiPresentation?: Ranges;
  whiteSpace: Ranges;
  refusedWord: Ranges;
  refusedText: Ranges;
  leftToSdk: number[];
  unassigned: Ranges;
  never: Record<NeverGroup, Ranges>;
  /** What each group does (NEVER GROUPS); absent: every group refuses. */
  neverAction?: Record<NeverGroup, NeverActionName>;
}

/** Sorted, disjoint inclusive ranges, each with a value: a binary search finds a code point's row. */
interface RangeTable<V> {
  lo: Uint32Array;
  hi: Uint32Array;
  values: V[];
}

/** What the fold does with a character of a `never` group (step 3 of the header): refuse with the rule, or drop it. */
export interface NeverAction {
  readonly remove: boolean;
  readonly rule: WordFoldRefusal;
}

/** The validated data, indexed for the fold. Built once by loadFoldData. */
export interface FoldTables {
  readonly unicode: string;
  readonly sources: readonly { file: string; sha256: string }[];
  /** Every code point the mapping changes, expanded from both row forms; absent = itself. */
  readonly nfkcCasefold: ReadonlyMap<number, readonly number[]>;
  readonly whiteSpace: RangeTable<true>;
  readonly refusedWord: RangeTable<true>;
  readonly refusedText: RangeTable<true>;
  readonly leftToSdk: ReadonlySet<number>;
  readonly unassigned: RangeTable<true>;
  readonly never: Readonly<Record<NeverGroup, RangeTable<true>>>;
  /** The emoji the fold maps to themselves (emojiKept). */
  readonly emojiKept: ReadonlySet<number>;
  /** Emoji_Presentation, when the data has it (the next contracts pin); null before. Used by nothing yet. */
  readonly emojiPresentation: RangeTable<true> | null;
  /** Every `never` character, with what the fold does with it (step 3): from the data alone (NEVER GROUPS). */
  readonly neverActions: RangeTable<NeverAction>;
  /** The characters of `never` that NFKC_Casefold changes and the fold refuses, each with its refusal. */
  readonly refusedBeforeFold: ReadonlyMap<number, WordFoldRefusal>;
}

const MAX = 0x10ffff;
const isSurrogate = (c: number) => c >= 0xd800 && c <= 0xdfff;
const isScalar = (c: unknown): c is number =>
  Number.isInteger(c) && (c as number) >= 0 && (c as number) <= MAX && !isSurrogate(c as number);
const isCodePoint = (c: unknown): c is number =>
  Number.isInteger(c) && (c as number) >= 0 && (c as number) <= MAX;

const bad = (what: string, details?: Record<string, unknown>): EfsFault =>
  new EfsFault("INVARIANT", `fold data: ${what}`, details ? { details } : undefined);
const hex = (c: number) => c.toString(16).toUpperCase().padStart(4, "0");

function rangeTable<V>(
  name: string,
  rows: unknown,
  value: (row: unknown[], i: number) => V,
  width: number,
): RangeTable<V> {
  if (!Array.isArray(rows)) throw bad(`${name} is not a list`);
  const lo = new Uint32Array(rows.length);
  const hi = new Uint32Array(rows.length);
  const values: V[] = [];
  let last = -1;
  rows.forEach((row, i) => {
    if (!Array.isArray(row) || row.length !== width)
      throw bad(`${name}[${i}] is not a row of ${width}`);
    const [l, h] = row as [unknown, unknown];
    // Surrogates may sit inside a range (a removal range can span them); its ends must be code points.
    if (!isCodePoint(l) || !isCodePoint(h))
      throw bad(`${name}[${i}] has an end outside U+0000..U+10FFFF`);
    if (l > h) throw bad(`${name}[${i}] has lo > hi`);
    if (l <= last) throw bad(`${name}[${i}] is not sorted after the row before, or overlaps it`);
    last = h;
    lo[i] = l;
    hi[i] = h;
    values.push(value(row, i));
  });
  return { lo, hi, values };
}

function find<V>(t: RangeTable<V>, c: number): V | undefined {
  let a = 0;
  let b = t.lo.length - 1;
  while (a <= b) {
    const m = (a + b) >>> 1;
    if (c < (t.lo[m] as number)) b = m - 1;
    else if (c > (t.hi[m] as number)) a = m + 1;
    else return t.values[m];
  }
  return undefined;
}

/** Whether two range tables share a code point (a merge walk). */
function overlap(a: RangeTable<unknown>, b: RangeTable<unknown>): number | undefined {
  let i = 0;
  let j = 0;
  while (i < a.lo.length && j < b.lo.length) {
    const lo = Math.max(a.lo[i] as number, b.lo[j] as number);
    if (lo <= Math.min(a.hi[i] as number, b.hi[j] as number)) return lo;
    if ((a.hi[i] as number) < (b.hi[j] as number)) i++;
    else j++;
  }
  return undefined;
}

function scalars(name: string, v: unknown, allowEmpty: boolean): number[] {
  if (!Array.isArray(v) || (!allowEmpty && v.length === 0) || !v.every(isScalar))
    throw bad(`${name} is not a list of scalars`);
  return v as number[];
}

/** nfkcCasefold's rows (both forms), expanded to one entry per code point, each code point at most once. */
function mapping(rows: unknown): Map<number, readonly number[]> {
  if (!Array.isArray(rows)) throw bad("nfkcCasefold is not a list");
  const out = new Map<number, readonly number[]>();
  let lastLo = -1;
  rows.forEach((row, i) => {
    const name = `nfkcCasefold[${i}]`;
    if (!Array.isArray(row) || (row.length !== 3 && row.length !== 4))
      throw bad(`${name} is not [lo, hi, [scalars]] or [lo, hi, [first], step]`);
    const [lo, hi] = row as [unknown, unknown];
    if (!isCodePoint(lo) || !isCodePoint(hi))
      throw bad(`${name} has an end outside U+0000..U+10FFFF`);
    if (lo > hi) throw bad(`${name} has lo > hi`);
    if (lo <= lastLo) throw bad(`${name} does not ascend by lo`);
    lastLo = lo;
    const set = (c: number, to: readonly number[]) => {
      if (out.has(c)) throw bad(`${name} covers U+${hex(c)}, which a row before covers`);
      out.set(c, to);
    };
    if (row.length === 3) {
      const to = Object.freeze(scalars(`${name} mapping`, row[2], true));
      for (let c = lo; c <= hi; c++) set(c, to);
      return;
    }
    const step = row[3] as unknown;
    if (!Number.isInteger(step) || (step as number) < 1) throw bad(`${name} has a step below 1`);
    if ((hi - lo) % (step as number) !== 0)
      throw bad(`${name}: hi is not lo plus a whole number of steps`);
    const [first] = scalars(`${name} run start`, row[2], false);
    if ((row[2] as unknown[]).length !== 1)
      throw bad(`${name} is a run with more than one start scalar`);
    for (let c = lo; c <= hi; c += step as number) {
      const to = (first as number) + (c - lo);
      if (!isScalar(to)) throw bad(`${name} maps U+${hex(c)} outside the scalars`);
      set(c, Object.freeze([to]));
    }
  });
  return out;
}

/**
 * NEVER GROUPS (see NeverActionName): each group's action, read from `neverAction`. The ONE place that reads it. Absent
 * (contracts cc2411b): every group refuses. Present: an object naming every group, each "refuse" or "remove".
 */
function neverActionOf(raw: unknown): Record<NeverGroup, NeverActionName> {
  const out = {} as Record<NeverGroup, NeverActionName>;
  const names = Object.keys(NEVER) as NeverGroup[];
  if (raw === undefined) {
    for (const g of names) out[g] = "refuse";
    return out;
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    throw bad("neverAction is not an object");
  const o = raw as Record<string, unknown>;
  for (const k of Object.keys(o))
    if (!(k in NEVER)) throw bad(`neverAction has an unknown group ${k}`);
  for (const g of names) {
    const a = o[g];
    if (a !== "refuse" && a !== "remove") throw bad(`neverAction.${g} is not "refuse" or "remove"`);
    out[g] = a;
  }
  return out;
}

/** That a context table of the data equals the startup graph's copy (word-context.ts), row for row. */
function checkContextTable(name: string, rows: unknown, want: Uint32Array, width: 2 | 3): void {
  const CLASS = ["", "D", "L", "R", "T"];
  if (!Array.isArray(rows) || rows.length * width !== want.length)
    throw bad(`${name} is not the word rule's table (its rows differ in number)`);
  rows.forEach((row, i) => {
    const ok =
      Array.isArray(row) &&
      row.length === width &&
      row[0] === want[i * width] &&
      row[1] === want[i * width + 1] &&
      (width === 2 || row[2] === CLASS[want[i * 3 + 2] as number]);
    if (!ok) throw bad(`${name}[${i}] is not the word rule's table's row`);
  });
}

/**
 * Validate the fold data file and index it. Throws EfsFault INVARIANT, naming the first fault, on anything but the
 * agreed shape: a version other than 18.0.0, a source without a sha-256, rows out of order or covering a code point
 * twice, a mapping that is not its own fixed point or that makes a character of `never`, `never` groups that overlap or
 * name an unassigned code point, an emojiKept scalar the word table refuses, or context tables other than the word
 * rule's.
 */
export function loadFoldData(raw: unknown): FoldTables {
  if (typeof raw !== "object" || raw === null) throw bad("not an object");
  const d = raw as { [K in keyof FoldData]?: unknown };
  const keys: readonly string[] = [
    "unicode",
    "sources",
    "nfkcCasefold",
    "emojiKept",
    "whiteSpace",
    "refusedWord",
    "refusedText",
    "leftToSdk",
    "unassigned",
    "never",
  ];
  for (const k of keys) if (!(k in d)) throw bad(`no ${k}`);
  // The NFC tables and the context tables may ride along (a release's fold.json has them): the NFC tables are not
  // read (names/nfc.ts has them); the context tables must equal names/word-context.ts's. emojiPresentation is the
  // next pin's (header TODO).
  const optional = [
    "notes",
    "decomposition",
    "ccc",
    "composition",
    "extendedPictographic",
    "joiningType",
    "emojiPresentation",
    "neverAction",
  ];
  for (const k of Object.keys(d))
    if (!keys.includes(k) && !optional.includes(k)) throw bad(`unknown field ${k}`);
  if ("notes" in d && typeof d.notes !== "string") throw bad("notes is not a string");
  if (d.unicode !== WORD_FOLD_UNICODE)
    throw bad(`Unicode ${String(d.unicode)}, not ${WORD_FOLD_UNICODE}`, { unicode: d.unicode });
  if (!Array.isArray(d.sources) || d.sources.length === 0) throw bad("no sources");
  const sources = d.sources.map((s, i) => {
    const o = s as { file?: unknown; sha256?: unknown } | null;
    if (typeof o?.file !== "string" || o.file === "") throw bad(`sources[${i}] has no file`);
    if (typeof o.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(o.sha256))
      throw bad(`sources[${i}] has no sha256 (64 lowercase hex)`);
    return { file: o.file, sha256: o.sha256 };
  });

  const nfkcCasefold = mapping(d.nfkcCasefold);
  const ranges = (name: string, rows: unknown) => rangeTable<true>(name, rows, () => true, 2);
  const whiteSpace = ranges("whiteSpace", d.whiteSpace);
  const refusedWord = ranges("refusedWord", d.refusedWord);
  const refusedText = ranges("refusedText", d.refusedText);
  const unassigned = ranges("unassigned", d.unassigned);
  const left = scalars("leftToSdk", d.leftToSdk, true);
  left.forEach((c, i) => {
    if (i > 0 && c <= (left[i - 1] as number))
      throw bad(`leftToSdk[${i}] is not sorted, or repeats`);
  });
  const kept = scalars("emojiKept", d.emojiKept, true);
  kept.forEach((c, i) => {
    if (i > 0 && c <= (kept[i - 1] as number))
      throw bad(`emojiKept[${i}] is not sorted, or repeats`);
    if (c < 0x80 || find(refusedWord, c) !== undefined)
      throw bad(`emojiKept holds U+${hex(c)}, which a word does not admit`);
  });
  if ("extendedPictographic" in d)
    checkContextTable("extendedPictographic", d.extendedPictographic, contextRows().pict, 2);
  if ("joiningType" in d) checkContextTable("joiningType", d.joiningType, contextRows().join, 3);
  const emojiPresentation =
    "emojiPresentation" in d ? ranges("emojiPresentation", d.emojiPresentation) : null;
  if (typeof d.never !== "object" || d.never === null || Array.isArray(d.never))
    throw bad("never is not an object");
  const groups = d.never as Record<string, unknown>;
  for (const g of Object.keys(groups))
    if (!(g in NEVER)) throw bad(`never has an unknown group ${g}`);
  const never = {} as Record<NeverGroup, RangeTable<true>>;
  const action = neverActionOf(d.neverAction);
  for (const g of Object.keys(NEVER) as NeverGroup[]) {
    if (!(g in groups)) throw bad(`never has no ${g}`);
    never[g] = ranges(`never.${g}`, groups[g]);
    const u = overlap(never[g], unassigned);
    if (u !== undefined) throw bad(`never.${g} holds U+${hex(u)}, which is unassigned`);
  }
  const names = Object.keys(NEVER) as NeverGroup[];
  names.forEach((g, i) => {
    for (const h of names.slice(i + 1)) {
      const c = overlap(never[g], never[h]);
      if (c !== undefined) throw bad(`never.${g} and never.${h} both hold U+${hex(c)}`);
    }
  });
  const inNever = (c: number) => names.find((g) => find(never[g], c) !== undefined);

  // Every never character with its group's action, one table (the groups are disjoint: checked above).
  const rows: [number, number, NeverAction][] = [];
  for (const g of names)
    for (let i = 0; i < never[g].lo.length; i++)
      rows.push([
        never[g].lo[i] as number,
        never[g].hi[i] as number,
        { remove: action[g] === "remove", rule: NEVER[g] },
      ]);
  rows.sort((a, b) => a[0] - b[0]);
  const neverActions = rangeTable<NeverAction>("never", rows, (r) => r[2] as NeverAction, 3);

  // NFKC_CF is closed: every scalar a mapping produces maps to itself, so folding twice is folding once. And no
  // mapping makes a character of `never`, so step 3 need not run again after it.
  const refusedBeforeFold = new Map<number, WordFoldRefusal>();
  for (const [c, to] of nfkcCasefold) {
    for (const x of to) {
      if (nfkcCasefold.has(x)) throw bad(`U+${hex(c)} maps to U+${hex(x)}, which maps again`);
      const g = inNever(x);
      if (g !== undefined) throw bad(`U+${hex(c)} maps to U+${hex(x)}, which is in never.${g}`);
    }
    const g = inNever(c);
    if (g !== undefined && action[g] === "refuse") refusedBeforeFold.set(c, NEVER[g]);
  }

  return {
    unicode: WORD_FOLD_UNICODE,
    sources,
    nfkcCasefold,
    whiteSpace,
    refusedWord,
    refusedText,
    leftToSdk: new Set(left),
    unassigned,
    never,
    emojiKept: new Set(kept),
    emojiPresentation,
    neverActions,
    refusedBeforeFold,
  };
}

const UNDERSCORE = 0x5f;

/** The code points of a string. A lone surrogate stays one code point (the chain's grammar refuses it later). */
function codePoints(s: string): number[] {
  const out: number[] = [];
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      const d = s.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) {
        out.push(((c - 0xd800) << 10) + (d - 0xdc00) + 0x10000);
        i++;
        continue;
      }
    }
    out.push(c);
  }
  return out;
}

function fromCodePoints(cps: readonly number[]): string {
  let s = "";
  for (let i = 0; i < cps.length; i += 4096) s += String.fromCodePoint(...cps.slice(i, i + 4096));
  return s;
}

/** The ruled fold, built from validated data. */
export interface WordFold {
  /** The fold step (FoldStep): a typed word to its word, or the refusal (WordFoldRefusal). Pure and synchronous. */
  foldWord: FoldStep;
  /** toNFKC_Casefold alone (no white-space step, no refusals): NFC of the per-code-point NFKC_CF mapping. */
  toNfkcCasefold(text: string): string;
  /** NFC alone, from the data (tested against Unicode's NormalizationTest). */
  toNfc(text: string): string;
  /** Whether a word is its own fold: what checkStableWord becomes once this fold is the active one. */
  isFolded(word: string): boolean;
  readonly rule: typeof WORD_FOLD_RULE;
  readonly unicode: string;
}

/** Build the ruled fold from loadFoldData's tables. */
export function createWordFold(t: FoldTables): WordFold {
  const isSpace = (c: number) => find(t.whiteSpace, c) !== undefined;

  /**
   * The white-space step (header step 1), on code points: the interim fold's algorithm, except that a run starts only
   * at white space (an underscore just before it is popped when the run is written, the same result).
   */
  function whiteSpaceStep(cps: readonly number[]): number[] {
    let from = 0;
    let to = cps.length;
    while (from < to && isSpace(cps[from] as number)) from++;
    while (to > from && isSpace(cps[to - 1] as number)) to--;
    const out: number[] = [];
    for (let i = from; i < to; ) {
      const c = cps[i] as number;
      if (isSpace(c)) {
        // A run starts at white space, takes the white space and underscores after it, and replaces the underscores
        // just before it: one underscore in all.
        let j = i;
        while (j < to && (isSpace(cps[j] as number) || cps[j] === UNDERSCORE)) j++;
        while (out.length > 0 && out[out.length - 1] === UNDERSCORE) out.pop();
        out.push(UNDERSCORE);
        i = j;
        continue;
      }
      out.push(c);
      i++;
    }
    return out;
  }

  /** NFC: names/nfc.ts, the SDK's one NFC engine at the pin (Unicode 18.0.0). */
  const nfc = nfcScalars;

  /** toNFKC_Casefold alone: NFC of the per-code-point NFKC_CF mapping (no exception, no white-space step). */
  function nfkcCf(cps: readonly number[]): number[] {
    const mapped: number[] = [];
    for (const c of cps) {
      const m = t.nfkcCasefold.get(c);
      if (m === undefined) mapped.push(c);
      else mapped.push(...m);
    }
    return nfc(mapped);
  }

  /** The indices of the tag characters (end tag included) of the whole flags in `s` (header step 2). */
  function flagTags(s: readonly number[]): Set<number> {
    const out = new Set<number>();
    for (let i = 1; i < s.length; i++) {
      const end = flagFrom(s, i);
      if (end < 0) continue;
      for (let k = i; k <= end; k++) out.add(k);
      i = end;
    }
    return out;
  }

  /** Header step 5: remove the joiners out of context, all of one pass together, then NFC; until none fails. */
  function judgeJoiners(start: number[]): number[] {
    let s = start;
    for (;;) {
      const failing = new Set<number>();
      for (let i = 0; i < s.length; i++) {
        const c = s[i] as number;
        if ((c === ZWJ || c === ZWNJ) && !joinerInContext(s, i)) failing.add(i);
      }
      if (failing.size === 0) return s;
      s = nfc(s.filter((_, i) => !failing.has(i)));
    }
  }

  const foldWord: FoldStep = (typed) => {
    const cps = codePoints(typed);
    const first = whiteSpaceStep(cps);
    const inFlag = flagTags(first);
    const mapped: number[] = [];
    for (let i = 0; i < first.length; i++) {
      const c = first[i] as number;
      if (inFlag.has(i)) {
        mapped.push(c); // a flag is kept whole (step 2)
        continue;
      }
      const n = find(t.neverActions, c); // step 3: dropped, or refused, as the data says (NEVER GROUPS)
      if (n?.remove) continue;
      if (n !== undefined && t.nfkcCasefold.has(c)) {
        // The character, where it stands in what was typed: the white-space step keeps every character of `never`
        // in order (none is white space), so it is the same occurrence of c there.
        let k = 0;
        for (let p = 0; p < i; p++) if (first[p] === c) k++;
        let index = -1;
        for (let p = 0; p < cps.length; p++)
          if (cps[p] === c && k-- === 0) {
            index = p;
            break;
          }
        return { ok: false, rule: n.rule, index, codePoint: c };
      }
      if (c === ZWJ || c === ZWNJ || t.emojiKept.has(c)) mapped.push(c);
      else {
        const m = t.nfkcCasefold.get(c);
        if (m === undefined) mapped.push(c);
        else mapped.push(...m);
      }
    }
    // Step 3 again is not needed: no mapping makes a character of `never` (loadFoldData checks it).
    return { ok: true, word: fromCodePoints(whiteSpaceStep(judgeJoiners(nfc(mapped)))) };
  };

  return {
    foldWord,
    toNfkcCasefold: (text) => fromCodePoints(nfkcCf(codePoints(text))),
    toNfc: (text) => fromCodePoints(nfc(codePoints(text))),
    isFolded: (word) => {
      const f = foldWord(word);
      return f.ok && f.word === word;
    },
    rule: WORD_FOLD_RULE,
    unicode: t.unicode,
  };
}
