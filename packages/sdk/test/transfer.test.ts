// SPDX-License-Identifier: MIT
// The transfer meter (issue 99's design, built only for acquireFile in issue 97's draft): one counter per operation,
// `canStart(cost)` before an attempt and `charge(n)` for every decoded chunk observed.
import { describe, expect, it } from "vitest";
import { EfsFault } from "../src/core/errors.ts";
import { transferMeter } from "../src/files/transfer.ts";

describe("transferMeter", () => {
  it("starts an attempt only when what is left covers its whole known cost", () => {
    const m = transferMeter(100n);
    expect(m.canStart(100n)).toBe(true);
    expect(m.canStart(101n)).toBe(false);
    expect(m.charge(60n)).toBe(true);
    expect(m.spent).toBe(60n);
    expect(m.canStart(40n)).toBe(true);
    expect(m.canStart(41n)).toBe(false);
  });

  it("charges the chunk that crosses the budget, and says it is over", () => {
    const m = transferMeter(100n);
    expect(m.charge(90n)).toBe(true);
    expect(m.charge(20n)).toBe(false);
    expect(m.spent).toBe(110n);
    expect(m.canStart(1n)).toBe(false);
    expect(m.budget).toBe(100n);
  });

  it("a zero charge costs nothing (an HTTP error's body is cancelled unread)", () => {
    const m = transferMeter(10n);
    expect(m.charge(0n)).toBe(true);
    expect(m.spent).toBe(0n);
  });

  it("accepts a zero budget: only a zero cost can start (Codex's meter review)", () => {
    const m = transferMeter(0n);
    expect(m.canStart(0n)).toBe(true);
    expect(m.canStart(1n)).toBe(false);
    expect(m.charge(1n)).toBe(false);
    expect(m.spent).toBe(1n);
  });

  it("refuses a budget that is not a non-negative bigint, and a negative charge or cost", () => {
    for (const bad of [-1n, 1, 0, Number.NaN, undefined] as unknown[])
      expect(() => transferMeter(bad as bigint)).toThrow(EfsFault);
    const m = transferMeter(10n);
    expect(() => m.charge(-1n)).toThrow(EfsFault);
    expect(() => m.canStart(-1n)).toThrow(EfsFault);
  });
});
