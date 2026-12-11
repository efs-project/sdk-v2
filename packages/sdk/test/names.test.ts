// SPDX-License-Identifier: MIT
// files-name/3 against the contracts' own vectors (test/vectors/names.json, 895 names at the raw-text release, contracts
// 06c8d97: every ASCII byte alone and in a name, the rulings' examples, the naming experiment's 50, and the scalars
// admitted since 2026-12-10), and the segment codecs against the naming experiment's
// vectors (an independent JS oracle whose verdicts the Solidity rule was first measured against).

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { keccak256 } from "viem";
import { describe, expect, it } from "vitest";
import vectors from "../../../conformance/vectors/names.json" with { type: "json" };
import { bytesToHex, type Hex, hexToBytes } from "../src/core/hex.ts";
import {
  checkName,
  NAME_PROFILE,
  type NameCheck,
  type NameRule,
  normalizeName,
} from "../src/names/name.ts";
import { displaySegment, parseSegment, wireSegment } from "../src/names/segment.ts";
import { recordId } from "../src/protocol/keys.ts";

const IN = join(import.meta.dirname, "../../../protocol-inputs/contracts/test/vectors");
const chain = JSON.parse(readFileSync(join(IN, "names.json"), "utf8")) as {
  typeIds: Record<string, Hex>;
  grammar: {
    asciiRefused: string;
    reasons: Record<string, string>;
    refusedScalars: [number, number][];
  };
  names: {
    label: string;
    hex: Hex;
    valid: boolean;
    ruleCode: number;
    reason?: string;
    role: Hex;
    recordId?: Hex;
  }[];
};
/**
 * The chain's first failed check (names.json `reason`) for each of the SDK's rules. A C0 control or DEL is the chain's
 * "ascii" check and every refused scalar from U+0080 its "excluded": reasonOf reads which from the scalar at `at`.
 */
const REASON: Record<NameRule, string> = {
  empty: "length",
  "too-long": "length",
  "reserved-prefix": "reserved-prefix",
  "dot-segment": "dot-segment",
  "reserved-character": "ascii",
  "excluded-character": "ascii or excluded",
  "malformed-utf8": "utf8",
};
const reasonOf = (bytes: Uint8Array, r: Extract<NameCheck, { status: "INVALID" }>): string => {
  if (r.rule !== "excluded-character") return REASON[r.rule];
  const cp = [...new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes)][
    r.at as number
  ]?.codePointAt(0) as number;
  return cp < 0x80 ? "ascii" : "excluded";
};

describe("files-name/3 (the chain's vectors)", () => {
  it("is the profile the vectors name", () => {
    expect(Object.keys(chain.typeIds)).toEqual([NAME_PROFILE]);
  });
  it("the SDK's rules give exactly the chain's reasons", () => {
    const sdk = new Set(Object.values(REASON).flatMap((r) => r.split(" or ")));
    expect([...sdk].sort()).toEqual(Object.keys(chain.grammar.reasons).sort());
  });
  it.each(chain.names)("$label: $valid", ({ hex, valid, ruleCode, reason, role, recordId: id }) => {
    const bytes = hexToBytes(hex);
    const r = checkName(bytes);
    expect(r.status === "VALID").toBe(valid);
    expect(ruleCode).toBe(valid ? 0 : 2);
    expect(keccak256(bytes)).toBe(role);
    if (r.status === "VALID" && id)
      expect(recordId(chain.typeIds[NAME_PROFILE] as Hex, bytes)).toBe(id);
    if (r.status === "INVALID") expect(reasonOf(bytes, r)).toBe(reason);
  });
  it("from U+0080, refuses exactly the chain's refusedScalars (each range's ends and neighbours)", () => {
    const at = (cp: number) => checkName(`a${String.fromCodePoint(cp)}b`);
    for (const [lo, hi] of chain.grammar.refusedScalars) {
      for (const cp of [lo, hi])
        expect(at(cp), `U+${cp.toString(16)}`).toEqual({
          status: "INVALID",
          rule: "excluded-character",
          at: 1,
        });
      for (const cp of [lo - 1, hi + 1])
        if (cp >= 0x80 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff))
          if (!chain.grammar.refusedScalars.some(([a, b]) => cp >= a && cp <= b))
            expect(at(cp).status, `U+${cp.toString(16)}`).toBe("VALID");
    }
  });
  it("every printable ASCII character: refused exactly when the chain reserves it", () => {
    for (let c = 0x20; c < 0x7f; c++) {
      const r = checkName(new Uint8Array([0x61, c, 0x62]));
      const reserved = chain.grammar.asciiRefused.includes(String.fromCharCode(c));
      expect(r.status === "VALID", `0x${c.toString(16)}`).toBe(!reserved);
      if (reserved) expect(r).toEqual({ status: "INVALID", rule: "reserved-character", at: 1 });
    }
  });
});

describe("files-name/3", () => {
  for (const v of vectors.vectors) {
    it(`${v.note}: the oracle's verdict, role and NFC`, () => {
      const bytes = hexToBytes(v.hex as Hex);
      expect(keccak256(bytes)).toBe(v.role);
      const r = checkName(bytes);
      expect(r.status === "VALID").toBe(v.valid);
      if (r.status === "VALID") expect(r.nfc).toBe(v.nfc);
    });
  }
  it("never normalizes: composed and decomposed are different valid names", () => {
    const composed = checkName("caf\u00e9.txt");
    const decomposed = checkName("cafe\u0301.txt");
    expect(composed.status).toBe("VALID");
    expect(decomposed.status).toBe("VALID");
    if (composed.status === "VALID" && decomposed.status === "VALID") {
      expect(bytesToHex(composed.bytes)).not.toBe(bytesToHex(decomposed.bytes));
      expect(decomposed.nfc).toBe(false);
    }
    expect(normalizeName("cafe\u0301.txt")).toBe("caf\u00e9.txt");
  });
  it("reports the rule that failed, in the chain's order", () => {
    expect(checkName("")).toEqual({ status: "INVALID", rule: "empty" });
    expect(checkName(".")).toEqual({ status: "INVALID", rule: "dot-segment" });
    expect(checkName("..")).toEqual({ status: "INVALID", rule: "dot-segment" });
    expect(checkName("~efs-x")).toEqual({ status: "INVALID", rule: "reserved-prefix" });
    expect(checkName("~efs#.")).toEqual({ status: "INVALID", rule: "reserved-prefix" });
    // the reserved prefix is checked before the dot segments, the dot segments before the scan
    expect(checkName("~efs")).toEqual({ status: "INVALID", rule: "reserved-prefix" });
    expect(checkName("a\tb")).toEqual({ status: "INVALID", rule: "excluded-character", at: 1 });
    expect(checkName("a\nb")).toEqual({ status: "INVALID", rule: "excluded-character", at: 1 });
    expect(checkName("a\u2028b")).toEqual({
      status: "INVALID",
      rule: "excluded-character",
      at: 1,
    });
    expect(checkName("Q&A #3.pdf")).toEqual({
      status: "INVALID",
      rule: "reserved-character",
      at: 4,
    });
    expect(checkName("a/b")).toEqual({ status: "INVALID", rule: "reserved-character", at: 1 });
    expect(checkName("a\u0001b")).toEqual({ status: "INVALID", rule: "excluded-character", at: 1 });
    // the scan decides in byte order: a reserved character before malformed UTF-8 is reserved-character
    expect(checkName(new Uint8Array([0x23, 0xc0, 0xaf]))).toEqual({
      status: "INVALID",
      rule: "reserved-character",
      at: 0,
    });
    expect(checkName(new Uint8Array([0xc0, 0xaf]))).toEqual({
      status: "INVALID",
      rule: "malformed-utf8",
    });
    for (const ok of [
      "Q&A 3.pdf",
      "logo@2x.png",
      "~$Budget.xlsx",
      "Sale!.png",
      "-notes.txt",
      "con",
      "nul.txt",
      // admitted since the raw-text release (contracts 06c8d97): no technical reason refuses them
      "inc.",
      "...",
      ".hidden",
      " a",
      "a ",
      "   ",
      " a.",
      "photo\u202Egpj.exe",
      "a\u200Bb",
      "a\u00ADb",
      "a\uFEFFb",
      "a\u2066b\u2069",
      "a\uFFFDb",
      "a\uFFF9b",
      "a\uE000b",
    ])
      expect(checkName(ok).status, ok).toBe("VALID");
    expect(checkName("x", "files-name/2")).toEqual({
      status: "UNSUPPORTED_BY_PROFILE",
      profile: "files-name/2",
    });
  });
});

describe("segment codecs", () => {
  for (const v of vectors.vectors.filter((x) => x.valid)) {
    it(`round-trips ${v.note}`, () => {
      const bytes = hexToBytes(v.hex as Hex);
      expect(wireSegment(bytes)).toBe(v.wire);
      expect(displaySegment(v.name)).toBe(v.display);
      for (const form of [v.wire, v.display, encodeURIComponent(v.name)] as string[]) {
        const p = parseSegment(form);
        expect(p.ok && bytesToHex(p.bytes)).toBe(v.hex);
      }
    });
  }
  it("writes a final full stop and every space as an escape, in both forms", () => {
    const enc = (s: string) => [wireSegment(new TextEncoder().encode(s)), displaySegment(s)];
    expect(enc("a.")).toEqual(["a%2E", "a%2E"]);
    expect(enc("...")).toEqual(["..%2E", "..%2E"]);
    expect(enc(".hidden")).toEqual([".hidden", ".hidden"]);
    expect(enc(" a")).toEqual(["%20a", "%20a"]);
    expect(enc("a ")).toEqual(["a%20", "a%20"]);
    expect(enc("a b")).toEqual(["a%20b", "a%20b"]);
    // a decoded "%2F" is three characters, never a slash: the escape is decoded once
    const e2f = parseSegment(displaySegment("\u00e92F"));
    expect(e2f.ok && new TextDecoder().decode(e2f.bytes)).toBe("\u00e92F");
  });
  it("the display form shows only RFC 3987 ucschar that is neither default-ignorable nor white space", () => {
    for (const [ch, shown] of [
      ["\u00e9", true],
      ["\u{1F600}", true],
      ["\u0378", true], // unassigned, but ucschar
      ["\u00a0", false], // white space
      ["\u3000", false],
      ["\u202e", false], // a direction control
      ["\u2067", false],
      ["\u200b", false], // invisible
      ["\u00ad", false],
      ["\ufe0f", false], // a variation selector
      ["\u{E0041}", false], // a tag character
      ["\ufffd", false], // outside ucschar
      ["\ue000", false], // private use: an IRI holds it only in a query
      ["\u{F0000}", false],
    ] as const) {
      const d = displaySegment(`a${ch}b`);
      expect(d === `a${ch}b`, `U+${(ch.codePointAt(0) as number).toString(16)}`).toBe(shown);
      const p = parseSegment(d);
      expect(p.ok && new TextDecoder().decode(p.bytes)).toBe(`a${ch}b`);
    }
  });
  it("decodes exactly once and refuses malformed input", () => {
    const literal = parseSegment("%252F.txt");
    expect(literal.ok && new TextDecoder().decode(literal.bytes)).toBe("%2F.txt");
    expect(parseSegment("100%")).toEqual({ ok: false, error: "malformed-escape" });
    expect(parseSegment("%C0%AF")).toEqual({ ok: false, error: "malformed-utf8" });
    expect(parseSegment("a/b")).toEqual({ ok: false, error: "slash" });
  });
});
