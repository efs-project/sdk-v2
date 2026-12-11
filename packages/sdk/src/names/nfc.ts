// SPDX-License-Identifier: MIT
// NFC at the chain's pinned Unicode (18.0.0, release.json constants.topics.nfc.unicode): the textbook algorithm of
// UAX #15 (full canonical decomposition, canonical ordering, canonical composition) with the Hangul arithmetic of
// Unicode §3.12, over fold.json's decomposition, ccc and composition tables (src/generated/nfc.ts). Ported from
// contracts-v2 tools/unicode/nfc-reference.mjs (MIT) at 06c8d97, the generator of test/vectors/nfc.json.
//
// Never String.prototype.normalize for anything the chain decides: the engine's Unicode is not the pin (Node 24 is
// 17.0, and its NFC can't see the marks 18.0 adds). And the other direction: a code point the pin doesn't assign is a
// starter with no mapping here, for good, whatever Unicode the engine has; the chain admits such words.
//
// The tables are decoded once, on the first call (about 3,400 rows; the packed strings are ~32 kB, ~11.6 kB gzipped).
import { NFC_CCC, NFC_COMPOSITION, NFC_DECOMPOSITION, NFC_UNICODE } from "../generated/nfc.js";

export { NFC_UNICODE };

const S_BASE = 0xac00;
const L_BASE = 0x1100;
const V_BASE = 0x1161;
const T_BASE = 0x11a7;
const L_COUNT = 19;
const V_COUNT = 21;
const T_COUNT = 28;
const N_COUNT = V_COUNT * T_COUNT;
const S_COUNT = L_COUNT * N_COUNT;
const isSyllable = (c: number) => c >= S_BASE && c < S_BASE + S_COUNT;

interface Tables {
  dec: Map<number, readonly number[]>;
  /** Flat [lo, hi, class, …], sorted and disjoint. */
  ccc: Int32Array;
  /** first * 0x200000 + second → primary composite. */
  comp: Map<number, number>;
}
let tables: Tables | undefined;

const rows = (t: string) =>
  t.split(";").map((r) => r.split(",").map((x) => Number.parseInt(x, 36)));

/** Decode the packed tables (the encoding tools/codegen.mjs writes and checks). */
function load(): Tables {
  const dec = new Map<number, readonly number[]>();
  let k = 0;
  for (const [d, ...to] of rows(NFC_DECOMPOSITION)) {
    k += d as number;
    const key = k;
    dec.set(key, Object.freeze(to.map((x) => x + key)));
  }
  const r = rows(NFC_CCC);
  const ccc = new Int32Array(r.length * 3);
  let hi = 0;
  r.forEach(([d, span, c], i) => {
    const lo = hi + (d as number);
    hi = lo + (span as number);
    ccc[3 * i] = lo;
    ccc[3 * i + 1] = hi;
    ccc[3 * i + 2] = c as number;
  });
  const comp = new Map<number, number>();
  let a = 0;
  for (const [d, b, x] of rows(NFC_COMPOSITION)) {
    a += d as number;
    comp.set(a * 0x200000 + (b as number), a + (x as number));
  }
  return { dec, ccc, comp };
}
const t = (): Tables => {
  tables ??= load();
  return tables;
};

/** The canonical combining class at the pin; 0 for a starter and for every code point the pin doesn't assign. */
export function cccOf(c: number): number {
  const { ccc } = t();
  let lo = 0;
  let hi = ccc.length / 3;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((ccc[3 * mid] as number) > c) hi = mid;
    else lo = mid + 1;
  }
  return lo > 0 && c <= (ccc[3 * (lo - 1) + 1] as number) ? (ccc[3 * (lo - 1) + 2] as number) : 0;
}

function decomposeOne(c: number, out: number[]): void {
  if (!isSyllable(c)) {
    const d = t().dec.get(c);
    if (d === undefined) out.push(c);
    else out.push(...d);
    return;
  }
  const s = c - S_BASE;
  out.push(L_BASE + Math.floor(s / N_COUNT), V_BASE + Math.floor((s % N_COUNT) / T_COUNT));
  if (s % T_COUNT) out.push(T_BASE + (s % T_COUNT));
}

function compose2(a: number, b: number): number | undefined {
  if (a >= L_BASE && a < L_BASE + L_COUNT && b >= V_BASE && b < V_BASE + V_COUNT)
    return S_BASE + ((a - L_BASE) * V_COUNT + (b - V_BASE)) * T_COUNT;
  if (isSyllable(a) && (a - S_BASE) % T_COUNT === 0 && b > T_BASE && b < T_BASE + T_COUNT)
    return a + (b - T_BASE);
  return t().comp.get(a * 0x200000 + b);
}

/** NFD: decompose, then move each non-starter left past non-starters of a greater class (a stable sort). */
export function nfdScalars(cps: readonly number[]): number[] {
  const out: number[] = [];
  for (const c of cps) decomposeOne(c, out);
  for (let i = 1; i < out.length; i++) {
    const cc = cccOf(out[i] as number);
    if (cc === 0) continue;
    let j = i;
    while (j > 0 && cccOf(out[j - 1] as number) > cc) {
      const x = out[j - 1] as number;
      out[j - 1] = out[j] as number;
      out[j] = x;
      j--;
    }
  }
  return out;
}

/** NFC: NFD, then compose each scalar with the last starter when nothing between them blocks it. */
export function nfcScalars(cps: readonly number[]): number[] {
  const out: number[] = [];
  let starter = -1;
  let lastClass = 0;
  for (const c of nfdScalars(cps)) {
    const cc = cccOf(c);
    if (starter >= 0 && (out.length - 1 === starter || (lastClass !== 0 && lastClass < cc))) {
      const x = compose2(out[starter] as number, c);
      if (x !== undefined) {
        out[starter] = x;
        continue;
      }
    }
    if (cc === 0) starter = out.length;
    lastClass = cc;
    out.push(c);
  }
  return out;
}

/** The code points of a string; a lone surrogate stays one code point (no table maps it). */
function codePoints(s: string): number[] {
  const out: number[] = [];
  for (const ch of s) out.push(ch.codePointAt(0) as number);
  return out;
}

/** Whether a list of scalars is its own NFC at the pin (the chain's word code 14 refuses one that is not). */
export function isNfcScalars(cps: readonly number[]): boolean {
  const n = nfcScalars(cps);
  return n.length === cps.length && n.every((x, i) => x === cps[i]);
}

/** A string's NFC at the chain's pinned Unicode (18.0.0); never the engine's normalize(). */
export function toNfc(text: string): string {
  const n = nfcScalars(codePoints(text));
  let s = "";
  for (let i = 0; i < n.length; i += 4096) s += String.fromCodePoint(...n.slice(i, i + 4096));
  return s;
}

/** Whether a string is its own NFC at the chain's pinned Unicode (18.0.0). */
export function isNfc(text: string): boolean {
  return isNfcScalars(codePoints(text));
}
