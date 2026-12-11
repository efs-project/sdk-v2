// SPDX-License-Identifier: MIT
// fitText: the longest prefix of a text that fits a byte budget, cut only between extended grapheme clusters
// (Intl.Segmenter), so a family emoji, a flag, a keycap or a letter with its combining mark is kept whole or dropped
// whole. No Segmenter is MISUSE, never a code-point cut.
import { afterEach, describe, expect, it, vi } from "vitest";
import { EfsFault } from "../src/core/errors.ts";
import { fitText, TEXT_MAX_BYTES, textBytes } from "../src/tags/index.ts";

const FAMILY = "\u{1F468}‍\u{1F469}‍\u{1F467}‍\u{1F466}"; // 25 bytes, one grapheme
const FLAG = "\u{1F1EF}\u{1F1F5}"; // 8 bytes
const KEYCAP = "1️⃣"; // 1 + 3 + 3 = 7 bytes
const E_ACUTE = "é"; // 1 + 2 = 3 bytes

const misuseOf = (f: () => unknown): EfsFault => {
  try {
    f();
  } catch (e) {
    expect(e).toBeInstanceOf(EfsFault);
    expect((e as EfsFault).code).toBe("MISUSE");
    return e as EfsFault;
  }
  throw new Error("expected MISUSE");
};

describe("fitText", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("keeps ASCII under and at the limit whole", () => {
    expect(fitText("hello", 10)).toEqual({ text: "hello", bytes: 5, cut: false });
    expect(fitText("hello", 5)).toEqual({ text: "hello", bytes: 5, cut: false });
    expect(fitText("", 0)).toEqual({ text: "", bytes: 0, cut: false });
  });

  it("cuts ASCII over the limit to exactly the limit", () => {
    expect(fitText("hello world", 5)).toEqual({ text: "hello", bytes: 5, cut: true });
    const long = "a".repeat(300);
    expect(fitText(long, TEXT_MAX_BYTES)).toEqual({ text: "a".repeat(255), bytes: 255, cut: true });
  });

  it("does not balance direction controls: a cut can keep an RLI and drop its PDI (the reader balances for display)", () => {
    // RLI (3 bytes) "abc" PDI (3 bytes) "!": cut at 6 bytes keeps the opener and drops the closer
    const t = "\u2067abc\u2069!";
    expect(fitText(t, 6)).toEqual({ text: "\u2067abc", bytes: 6, cut: true });
  });

  it("keeps a 255-byte text ending in a family emoji whole, and drops the whole family one byte over", () => {
    expect(textBytes(FAMILY)).toBe(25);
    const exact = "a".repeat(230) + FAMILY;
    expect(textBytes(exact)).toBe(255);
    expect(fitText(exact, 255)).toEqual({ text: exact, bytes: 255, cut: false });
    const over = "a".repeat(231) + FAMILY;
    expect(textBytes(over)).toBe(256);
    expect(fitText(over, 255)).toEqual({ text: "a".repeat(231), bytes: 231, cut: true });
    // Every budget inside the family drops all of it: never one person, never a dangling joiner.
    for (let max = 231; max < 256; max++) {
      expect(fitText(over, max)).toEqual({ text: "a".repeat(231), bytes: 231, cut: true });
    }
    expect(fitText(over, 256)).toEqual({ text: over, bytes: 256, cut: false });
  });

  it("never splits a flag or a keycap at the boundary", () => {
    for (const [g, n] of [
      [FLAG, 8],
      [KEYCAP, 7],
    ] as const) {
      expect(textBytes(g)).toBe(n);
      const text = `ab${g}cd`;
      for (let max = 2; max < 2 + n; max++) {
        expect(fitText(text, max)).toEqual({ text: "ab", bytes: 2, cut: true });
      }
      expect(fitText(text, 2 + n)).toEqual({ text: `ab${g}`, bytes: 2 + n, cut: true });
    }
  });

  it("never splits a combining mark from its base", () => {
    expect(fitText(`caf${E_ACUTE}`, 4)).toEqual({ text: "caf", bytes: 3, cut: true });
    expect(fitText(`caf${E_ACUTE}`, 5)).toEqual({ text: "caf", bytes: 3, cut: true });
    expect(fitText(`caf${E_ACUTE}`, 6)).toEqual({ text: `caf${E_ACUTE}`, bytes: 6, cut: false });
  });

  it("gives an empty string at maxBytes 0", () => {
    expect(fitText("hello", 0)).toEqual({ text: "", bytes: 0, cut: true });
    expect(fitText(FAMILY, 0)).toEqual({ text: "", bytes: 0, cut: true });
  });

  it("refuses a maxBytes that isn't a non-negative integer, and a text that isn't a string", () => {
    for (const bad of [
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      2 ** 53,
      "5",
      undefined,
      null,
    ]) {
      misuseOf(() => fitText("hello", bad as unknown as number));
    }
    misuseOf(() => fitText(new Uint8Array(3) as unknown as string, 5));
  });

  it("is MISUSE without Intl.Segmenter, never a code-point cut", () => {
    vi.stubGlobal("Intl", {});
    expect(misuseOf(() => fitText("hello", 3)).message).toMatch(/needs Intl\.Segmenter/);
    vi.stubGlobal("Intl", undefined);
    expect(misuseOf(() => fitText("hello", 10)).message).toMatch(/needs Intl\.Segmenter/);
  });
});
