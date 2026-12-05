// SPDX-License-Identifier: MIT
// limitMayExceedCap (PM, 2026-12-05, from the client dev's ask): a pure, no-I/O check of whether a publication's
// signed gas limit could go over txGasCapOf(deployment), so a client calls writer.review (an eth_estimateGas) only
// for the parts it flags. On prague / osaka the limit is clamped at the cap and can never show. On amsterdam the
// limit is max(estimate × 1.25, model total × 1.15) (gasLimitOf); with the estimate bounded at the model's total ×
// 1.15 (its error is under 8%), the limit can pass the cap only when ⌊⌈total × 1.15⌉ × 5 / 4⌋ > cap. At 2^24 that
// is a total of 11,671,107 gas or more.
import { describe, expect, it } from "vitest";
import { gasLimitOf, limitMayExceedCap } from "../src/actions/gaslimit.ts";
import type { DeploymentInfo } from "../src/deployment/manifest.ts";

const CAP = 16_777_216n; // 2^24
const chainOf = (hardfork: string, feeSchedule: string, blockGasLimit = 100_000_000n) =>
  ({
    chain: { hardfork, feeSchedule, txGasCap: CAP, blockGasLimit },
  }) as unknown as DeploymentInfo;
const PRAGUE = chainOf("prague", "prague");
const OSAKA = chainOf("osaka", "prague");
const AMSTERDAM = chainOf("amsterdam", "amsterdam");
const planned = (execution: number, total: number) => ({ plannedGas: { execution, total } });

/** The largest total that keeps the limit at or under 2^24, for any estimate up to total × 1.15. */
const LAST_UNDER = 11_671_106;

describe("limitMayExceedCap", () => {
  it("is false on prague and osaka, where the limit is clamped at the cap, whatever the part's size", () => {
    // The fixture's largest content parts plan at about 14M; a 59M figure can't happen there but is still false.
    for (const d of [PRAGUE, OSAKA]) {
      expect(limitMayExceedCap(d, planned(14_000_000, 14_000_000))).toBe(false);
      expect(limitMayExceedCap(d, planned(7_500_000, 59_000_000))).toBe(false);
      expect(limitMayExceedCap(d, {})).toBe(false);
    }
  });

  it("is true for a 16 KiB content part on amsterdam (~59M in all, ~7.5M execution)", () => {
    expect(limitMayExceedCap(AMSTERDAM, planned(7_500_000, 59_000_000))).toBe(true);
  });

  it("is false for a 3M part on amsterdam", () => {
    expect(limitMayExceedCap(AMSTERDAM, planned(2_000_000, 3_000_000))).toBe(false);
  });

  it("turns true exactly where the limit rule could first pass the cap", () => {
    expect(limitMayExceedCap(AMSTERDAM, planned(1_000_000, LAST_UNDER))).toBe(false);
    expect(limitMayExceedCap(AMSTERDAM, planned(1_000_000, LAST_UNDER + 1))).toBe(true);
  });

  it("agrees with gasLimitOf at the boundary: no estimate up to total × 1.15 signs over the cap below it", () => {
    const total = BigInt(LAST_UNDER);
    const highest = (total * 115n + 99n) / 100n;
    const model = { execution: 1_000_000, total: LAST_UNDER };
    for (const estimate of [1n, total, highest]) {
      const g = gasLimitOf({
        reservoir: true,
        cap: CAP,
        estimate,
        model,
        blockGasLimit: 100_000_000n,
      });
      expect(g.ok && g.gas <= CAP).toBe(true);
    }
    const next = BigInt(LAST_UNDER + 1);
    const over = gasLimitOf({
      reservoir: true,
      cap: CAP,
      estimate: (next * 115n + 99n) / 100n,
      model: { execution: 1_000_000, total: LAST_UNDER + 1 },
      blockGasLimit: 100_000_000n,
    });
    expect(over.ok && over.gas > CAP).toBe(true);
  });

  it("takes a sequence part's own figures (gas, total) as well as a plan's plannedGas", () => {
    expect(limitMayExceedCap(AMSTERDAM, { gas: 7_500_000, total: 59_000_000 })).toBe(true);
    expect(limitMayExceedCap(AMSTERDAM, { gas: 2_000_000, total: 3_000_000 })).toBe(false);
  });

  it("is true on amsterdam when the part carries no figures: nothing rules it out", () => {
    expect(limitMayExceedCap(AMSTERDAM, {})).toBe(true);
    expect(limitMayExceedCap(AMSTERDAM, { gas: 7_500_000 })).toBe(true);
  });

  it("counts the execution figure when a record's total is below it", () => {
    expect(limitMayExceedCap(AMSTERDAM, planned(12_000_000, 0))).toBe(true);
  });

  it("is false when the block gas limit is at or under the cap: the limit never goes above it", () => {
    expect(
      limitMayExceedCap(chainOf("amsterdam", "amsterdam", CAP), planned(7_500_000, 59_000_000)),
    ).toBe(false);
  });
});
