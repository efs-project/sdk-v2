// SPDX-License-Identifier: MIT
// A topic word's planned gas in the word rule (gas/model.json constants.wordRule, the emoji release, contracts cc2411b
// item 112) against the vendored reference (tools/gas-plan.mjs wordOf and wordRuleCost): a word holding U+200C or
// U+200D is not plain (the rule judges each joiner by its neighbours: a table read), so it is priced by wideByteBound;
// a flag's tag characters stay plain. On every pair's constants.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error: a plain ES module from the contracts (no types), vendored with the vectors it wrote.
import * as gasPlan from "../../../protocol-inputs/contracts/tools/gas-plan.mjs";
import { type GasConstants, wordRuleGas } from "../src/actions/split.ts";
import { GAS_SCHEDULES } from "../src/generated/gas.ts";

const IN = join(import.meta.dirname, "../../../protocol-inputs/contracts");
const model = JSON.parse(readFileSync(join(IN, "gas/model.json"), "utf8")) as {
  wordRule: { plain: string };
  profiles: Record<string, { constants: { wordRule: Record<string, number> } }>;
};
const hexOf = (s: string) => `0x${Buffer.from(s, "utf8").toString("hex")}` as const;

const WORDS: [string, string, boolean | null][] = [
  ["an ASCII word", "tesla", null],
  ["a kanji word", "\u65E5\u672C\u8A9E", true],
  ["a combining mark", "cafe\u0301", false],
  ["woman technologist (U+200D)", "\u{1F469}\u200D\u{1F4BB}", false],
  ["a family of four", "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466}", false],
  ["a Persian word with U+200C", "\u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645", false],
  ["ka, virama, U+200D, ssa", "\u0915\u094D\u200D\u0937", false],
  [
    "the flag of Scotland (tag characters stay plain)",
    "\u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}",
    true,
  ],
  ["the flag of the US (regional indicators)", "\u{1F1FA}\u{1F1F8}", true],
  ["a thumbs up with a skin tone", "\u{1F44D}\u{1F3FD}", true],
  ["a trade mark (a kept emoji)", "\u2122", true],
];

describe("a word's gas in the word rule is the reference's (gas-plan.mjs wordOf, wordRuleCost)", () => {
  it("the model says a joiner is not plain, and the constants are the emoji release's", () => {
    expect(model.wordRule.plain).toContain("U+200C, U+200D");
    expect(gasPlan.NOT_PLAIN.test("\u200C")).toBe(true);
    expect(gasPlan.NOT_PLAIN.test("\u200D")).toBe(true);
    const w = GAS_SCHEDULES["prague/prague"].constants.wordRule;
    expect([w.wideByteBound, w.wideFixed, w.wideScalar]).toEqual([10_275, 10_025, 5_067]);
  });

  for (const pair of Object.keys(GAS_SCHEDULES) as (keyof typeof GAS_SCHEDULES)[])
    it.each(WORDS)(`${pair}: %s`, (_name, word, plain) => {
      const c = GAS_SCHEDULES[pair].constants as unknown as GasConstants;
      const ref = gasPlan.wordOf(word) as { bytes: number; wide?: { plain: boolean } };
      expect(ref.wide?.plain ?? null).toBe(plain);
      const refC = model.profiles[pair]?.constants as unknown as GasConstants;
      expect(wordRuleGas(c, hexOf(word))).toBe(gasPlan.wordRuleCost(refC, ref.bytes, ref.wide));
    });

  it("a joiner moves a word from the plain price to the byte bound", () => {
    const c = GAS_SCHEDULES["prague/prague"].constants as unknown as GasConstants;
    const w = c.wordRule;
    const joined = "\u{1F469}\u200D\u{1F4BB}"; // 11 bytes, 3 scalars outside ASCII
    expect(wordRuleGas(c, hexOf(joined))).toBe(w.perByte * 11 + w.wideFixed + w.wideByteBound * 11);
    const flag = "\u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}"; // 28 bytes, 7 scalars
    expect(wordRuleGas(c, hexOf(flag))).toBe(w.perByte * 28 + w.wideFixed + w.wideScalar * 7);
  });
});
