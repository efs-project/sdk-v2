// SPDX-License-Identifier: MIT
// The RULED word fold (James, 2026-11-26, Q53): NFKC_Casefold plus the white-space step. NOT ACTIVE YET: foldWord in
// fold.ts stays the interim ASCII fold until the contracts' fold data file rides the vendored bundle (see "When the
// data lands" below). Nothing here reads the JS engine's Unicode tables (no normalize(), no \p{…}, no toLowerCase()):
// every Unicode fact comes from the pinned data file, Unicode 18.0.0, in the shape agreed with the contracts dev
// (revision 2, contracts-v2 tools/unicode/README.md "fold.json"):
//   { unicode: "18.0.0", notes?: string, sources: [{ file, sha256 }],
//     nfkcCasefold: rows ascending by lo, no code point in two rows; a code point in no row maps to itself:
//       [lo, hi, [mapped scalars]]   every code point lo..hi maps to the list (an empty list: removed)
//       [lo, hi, [first], step]      a run: lo, lo+step, … up to hi; code point c maps to first + (c − lo)
//     decomposition: [[scalar, [scalars]] …]          canonical only, fully expanded; Hangul is algorithmic (no rows)
//     ccc: [[lo, hi, class] …]                        canonical combining class; absent = 0
//     composition: [[first, second, composite] …]     primary composites, exclusions already removed; no Hangul
//     whiteSpace, refusedWord, refusedText, unassigned: [[lo, hi] …],  leftToSdk: [scalars],
//     never: { controls, privateUse, surrogates, bidiControls, invisibles, tagCharacters }: rule 3's groups, ranges }
//
// The rule, for a typed word (docs/design/fold-evaluation, `pre` and `full` in analyze.py; tags-0.1 §2):
//   1. the white-space step: White_Space trimmed at both ends; a maximal run of White_Space and underscores that holds
//      at least one White_Space character becomes one underscore (`model _ y` and `model y` give model_y; `model__y`,
//      `__init__` and `_tesla` keep their underscores);
//   2. refusals, never stripped: a character of `never` (rule 3) that NFKC_Casefold would change refuses the word, so
//      it is never removed silently. At 18.0.0 that is every bidi control, invisible and tag character (each is
//      Default_Ignorable). A character of `never` the fold keeps (a control, private use) is left in place for the
//      chain's grammar (checkWord), as is every other character the chain refuses;
//   3. toNFKC_Casefold: the per-code-point NFKC_CF mapping, then NFC (full canonical decomposition, Hangul
//      algorithmic; canonical ordering by ccc; canonical composition, Hangul LV and LVT algorithmic). This is the
//      UCD's definition ("apply NFC after mapping each character", DerivedNormalizationProps.txt) and ICU's: the
//      mapping is applied to the string as typed, not to its NFD;
//   4. step 1 again, on the folded text: a compatibility mapping can make white space (U+3000 → space) or an
//      underscore (U+FF3F → _). Step 2 again finds nothing: no mapping makes a character of `never` (loadFoldData
//      checks it).
// Unassigned code points are admitted (James, 2026-12-10): the fold maps them as the data says (to themselves, except
// the unassigned Default_Ignorables, which NFKC_CF removes). `unassigned` is loaded and checked, never used to refuse.
// For an all-ASCII word this is exactly the interim fold (A–Z to a–z, the same white-space step).
//
// When the data lands: tools/codegen.mjs writes it from protocol-inputs into src/generated/, fold.ts builds this fold
// from it (lazily, on first use) and foldWord, FOLD_RULE and checkStableWord switch to it (docs/design/tags-0.1.md §2).
import { EfsFault } from "../core/errors.js";
import type { FoldStep } from "./links.js";

/** The ruled fold's name (the evaluation's `efs/fold/1`): NFKC_Casefold plus the white-space step, Unicode 18.0.0. */
export const WORD_FOLD_RULE = "efs/fold/1";
/** The Unicode version the fold data must carry. */
export const WORD_FOLD_UNICODE = "18.0.0";

/** Rule 3's groups, as `never` names them, and the refusal each gives when the fold would change one of its own. */
const NEVER = {
  controls: "control",
  privateUse: "private-use",
  surrogates: "surrogate",
  bidiControls: "bidi-control",
  invisibles: "invisible",
  tagCharacters: "tag-character",
} as const;
export type NeverGroup = keyof typeof NEVER;
/** Why the ruled fold refuses a word: a character of `never` it would otherwise change (step 2 of the header). */
export type WordFoldRefusal = (typeof NEVER)[NeverGroup];

type Ranges = [number, number][];
/** The fold data file, in the shape agreed with the contracts dev (header). */
export interface FoldData {
  unicode: string;
  notes?: string;
  sources: { file: string; sha256: string }[];
  nfkcCasefold: ([number, number, number[]] | [number, number, [number], number])[];
  decomposition: [number, number[]][];
  ccc: [number, number, number][];
  composition: [number, number, number][];
  whiteSpace: Ranges;
  refusedWord: Ranges;
  refusedText: Ranges;
  leftToSdk: number[];
  unassigned: Ranges;
  never: Record<NeverGroup, Ranges>;
}

/** Sorted, disjoint inclusive ranges, each with a value: a binary search finds a code point's row. */
interface RangeTable<V> {
  lo: Uint32Array;
  hi: Uint32Array;
  values: V[];
}

/** The validated data, indexed for the fold. Built once by loadFoldData. */
export interface FoldTables {
  readonly unicode: string;
  readonly sources: readonly { file: string; sha256: string }[];
  /** Every code point the mapping changes, expanded from both row forms; absent = itself. */
  readonly nfkcCasefold: ReadonlyMap<number, readonly number[]>;
  readonly decomposition: ReadonlyMap<number, readonly number[]>;
  readonly ccc: RangeTable<number>;
  /** first * 0x110000 + second → composite. */
  readonly composition: ReadonlyMap<number, number>;
  readonly whiteSpace: RangeTable<true>;
  readonly refusedWord: RangeTable<true>;
  readonly refusedText: RangeTable<true>;
  readonly leftToSdk: ReadonlySet<number>;
  readonly unassigned: RangeTable<true>;
  readonly never: Readonly<Record<NeverGroup, RangeTable<true>>>;
  /** The characters of `never` the mapping changes, and the refusal each gives (step 2). */
  readonly refusedBeforeFold: ReadonlyMap<number, WordFoldRefusal>;
}

const MAX = 0x10ffff;
const isSurrogate = (c: number) => c >= 0xd800 && c <= 0xdfff;
const isScalar = (c: unknown): c is number =>
  Number.isInteger(c) && (c as number) >= 0 && (c as number) <= MAX && !isSurrogate(c as number);
const isCodePoint = (c: unknown): c is number =>
  Number.isInteger(c) && (c as number) >= 0 && (c as number) <= MAX;
// Hangul (Unicode §3.12): syllables decompose and compose algorithmically, so the data has no rows for them.
const S_BASE = 0xac00;
const L_BASE = 0x1100;
const V_BASE = 0x1161;
const T_BASE = 0x11a7;
const L_COUNT = 19;
const V_COUNT = 21;
const T_COUNT = 28;
const N_COUNT = V_COUNT * T_COUNT;
const S_COUNT = L_COUNT * N_COUNT;
const isHangulSyllable = (c: number) => c >= S_BASE && c < S_BASE + S_COUNT;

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
 * Validate the fold data file and index it. Throws EfsFault INVARIANT, naming the first fault, on anything but the
 * agreed shape: a version other than 18.0.0, a source without a sha-256, rows out of order or covering a code point
 * twice, a Hangul syllable row, a mapping that is not its own fixed point or that makes a character of `never`, a
 * composite whose decomposition disagrees with its pair, or `never` groups that overlap or name an unassigned code
 * point.
 */
export function loadFoldData(raw: unknown): FoldTables {
  if (typeof raw !== "object" || raw === null) throw bad("not an object");
  const d = raw as { [K in keyof FoldData]?: unknown };
  const keys: readonly string[] = [
    "unicode",
    "sources",
    "nfkcCasefold",
    "decomposition",
    "ccc",
    "composition",
    "whiteSpace",
    "refusedWord",
    "refusedText",
    "leftToSdk",
    "unassigned",
    "never",
  ];
  for (const k of keys) if (!(k in d)) throw bad(`no ${k}`);
  for (const k of Object.keys(d))
    if (!keys.includes(k) && k !== "notes") throw bad(`unknown field ${k}`);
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
  const decomposition = new Map<number, readonly number[]>();
  if (!Array.isArray(d.decomposition)) throw bad("decomposition is not a list");
  let last = -1;
  d.decomposition.forEach((row, i) => {
    if (!Array.isArray(row) || row.length !== 2 || !isScalar(row[0]))
      throw bad(`decomposition[${i}] is not [scalar, [scalars]]`);
    const c = row[0] as number;
    if (c <= last) throw bad(`decomposition[${i}] is not sorted after the row before`);
    if (isHangulSyllable(c))
      throw bad(`decomposition[${i}] is a Hangul syllable (algorithmic: no rows)`);
    last = c;
    const to = scalars(`decomposition[${i}]`, row[1], false);
    if (to.length === 1 && to[0] === c) throw bad(`decomposition[${i}] maps a scalar to itself`);
    decomposition.set(c, Object.freeze(to));
  });
  // Fully expanded: no scalar of a decomposition decomposes again.
  for (const [c, to] of decomposition)
    if (to.some((x) => decomposition.has(x) || isHangulSyllable(x)))
      throw bad(`the decomposition of U+${hex(c)} is not fully expanded`);
  const ccc = rangeTable(
    "ccc",
    d.ccc,
    (r, i) => {
      const k = r[2];
      if (!Number.isInteger(k) || (k as number) < 1 || (k as number) > 254)
        throw bad(`ccc[${i}] has a class outside 1..254`);
      return k as number;
    },
    3,
  );
  const composition = new Map<number, number>();
  if (!Array.isArray(d.composition)) throw bad("composition is not a list");
  let lastKey = -1;
  d.composition.forEach((row, i) => {
    if (!Array.isArray(row) || row.length !== 3 || !row.every(isScalar))
      throw bad(`composition[${i}] is not [first, second, composite]`);
    const [a, b, c] = row as [number, number, number];
    const key = a * 0x110000 + b;
    if (key <= lastKey)
      throw bad(`composition[${i}] is not sorted by (first, second), or repeats a pair`);
    lastKey = key;
    if (isHangulSyllable(c)) throw bad(`composition[${i}] is Hangul (algorithmic: no rows)`);
    // A primary composite is canonically equivalent to its pair.
    const full = (x: number) => decomposition.get(x) ?? [x];
    const want = [...full(a), ...full(b)];
    const got = full(c);
    if (want.length !== got.length || want.some((x, j) => x !== got[j]))
      throw bad(`composition[${i}]: U+${hex(c)} does not decompose to its pair`);
    composition.set(key, c);
  });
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
  // An unassigned code point has no decomposition and composes into nothing.
  for (const c of [...decomposition.keys(), ...composition.values()])
    if (find(unassigned, c) !== undefined) throw bad(`U+${hex(c)} decomposes but is unassigned`);

  if (typeof d.never !== "object" || d.never === null || Array.isArray(d.never))
    throw bad("never is not an object");
  const groups = d.never as Record<string, unknown>;
  for (const g of Object.keys(groups))
    if (!(g in NEVER)) throw bad(`never has an unknown group ${g}`);
  const never = {} as Record<NeverGroup, RangeTable<true>>;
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

  // NFKC_CF is closed: every scalar a mapping produces maps to itself, so folding twice is folding once. And no
  // mapping makes a character of `never`, so the refusals need not run again after it.
  const refusedBeforeFold = new Map<number, WordFoldRefusal>();
  for (const [c, to] of nfkcCasefold) {
    for (const x of to) {
      if (nfkcCasefold.has(x)) throw bad(`U+${hex(c)} maps to U+${hex(x)}, which maps again`);
      const g = inNever(x);
      if (g !== undefined) throw bad(`U+${hex(c)} maps to U+${hex(x)}, which is in never.${g}`);
    }
    const g = inNever(c);
    if (g !== undefined) refusedBeforeFold.set(c, NEVER[g]);
  }

  return {
    unicode: WORD_FOLD_UNICODE,
    sources,
    nfkcCasefold,
    decomposition,
    ccc,
    composition,
    whiteSpace,
    refusedWord,
    refusedText,
    leftToSdk: new Set(left),
    unassigned,
    never,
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
  const cccOf = (c: number) => find(t.ccc, c) ?? 0;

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

  function decompose(c: number, out: number[]): void {
    if (isHangulSyllable(c)) {
      const s = c - S_BASE;
      out.push(L_BASE + Math.floor(s / N_COUNT), V_BASE + Math.floor((s % N_COUNT) / T_COUNT));
      if (s % T_COUNT !== 0) out.push(T_BASE + (s % T_COUNT));
      return;
    }
    const d = t.decomposition.get(c);
    if (d === undefined) out.push(c);
    else out.push(...d);
  }

  function compose(a: number, b: number): number | undefined {
    // Hangul LV: a leading consonant and a vowel; LVT: an LV syllable and a trailing consonant.
    if (a >= L_BASE && a < L_BASE + L_COUNT && b >= V_BASE && b < V_BASE + V_COUNT)
      return S_BASE + ((a - L_BASE) * V_COUNT + (b - V_BASE)) * T_COUNT;
    if (isHangulSyllable(a) && (a - S_BASE) % T_COUNT === 0 && b > T_BASE && b < T_BASE + T_COUNT)
      return a + (b - T_BASE);
    return t.composition.get(a * 0x110000 + b);
  }

  /** NFC of a code point sequence (UAX #15): decompose, order the marks, compose. */
  function nfc(cps: readonly number[]): number[] {
    const d: number[] = [];
    for (const c of cps) decompose(c, d);
    return composeAll(reorder(d));
  }

  /** Canonical ordering: a stable sort by class of each run of non-starters (insertion sort: runs are short). */
  function reorder(d: number[]): number[] {
    const k = d.map(cccOf);
    for (let i = 1; i < d.length; i++) {
      const c = d[i] as number;
      const ki = k[i] as number;
      if (ki === 0) continue;
      let j = i;
      while (j > 0 && (k[j - 1] as number) > ki) {
        d[j] = d[j - 1] as number;
        k[j] = k[j - 1] as number;
        j--;
      }
      d[j] = c;
      k[j] = ki;
    }
    return d;
  }

  function composeAll(d: readonly number[]): number[] {
    const out: number[] = [];
    let starter = -1;
    // The class of the last scalar kept since the starter, -1 when none: never 0, since a kept starter becomes the
    // starter. So c is not blocked exactly when lastClass < its class (an adjacent starter: -1 < 0).
    let lastClass = -1;
    for (const c of d) {
      const kc = cccOf(c);
      if (starter >= 0 && lastClass < kc) {
        const composite = compose(out[starter] as number, c);
        if (composite !== undefined) {
          out[starter] = composite;
          continue;
        }
      }
      if (kc === 0) {
        starter = out.length;
        lastClass = -1;
      } else lastClass = kc;
      out.push(c);
    }
    return out;
  }

  function nfkcCf(cps: readonly number[]): number[] {
    const mapped: number[] = [];
    for (const c of cps) {
      const m = t.nfkcCasefold.get(c);
      if (m === undefined) mapped.push(c);
      else mapped.push(...m);
    }
    return nfc(mapped);
  }

  const refused = (cps: readonly number[]): WordFoldRefusal | null => {
    for (const c of cps) {
      const r = t.refusedBeforeFold.get(c);
      if (r !== undefined) return r;
    }
    return null;
  };

  const foldWord: FoldStep = (typed) => {
    const first = whiteSpaceStep(codePoints(typed));
    const r1 = refused(first);
    if (r1 !== null) return { ok: false, rule: r1 };
    // Step 2 again is not needed: no mapping makes a character of `never` (loadFoldData checks it).
    return { ok: true, word: fromCodePoints(whiteSpaceStep(nfkcCf(first))) };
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
