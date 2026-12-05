// SPDX-License-Identifier: MIT
// A journal record's stored notices (tip-ceiling review, 2026-12-05): an entry is a notice only with a string code,
// and a tip only with all three figures bigints; a record without the field, or damaged, has none.
import { describe, expect, it } from "vitest";
import { storedNotices } from "../src/actions/journal.ts";

describe("storedNotices", () => {
  const tip = { suggested: 200_000_000_000n, ceiling: 100_000_000_000n, used: 1_000_000_000n };
  it("keeps whole notices", () => {
    const n = [
      { code: "TIP_OVER_CEILING", retry: "never", tip },
      { code: "FIXED_FEE_CHANGED", retry: "never" },
    ];
    expect(storedNotices(n)).toEqual(n);
  });
  it("none for a record before the field, or a field that is not a list", () => {
    for (const x of [undefined, null, "x", 1, {}]) expect(storedNotices(x)).toEqual([]);
  });
  it("drops an entry with no string code, and one whose tip figures are not bigints", () => {
    expect(
      storedNotices([
        null,
        { retry: "never" },
        { code: 7 },
        { code: "TIP_OVER_CEILING", tip: "x" },
        { code: "TIP_OVER_CEILING", tip: { suggested: "1", ceiling: 2n, used: 3n } },
        { code: "TIP_OVER_CEILING", tip: { suggested: 1n, ceiling: 2n } },
        { code: "TIP_OVER_CEILING", retry: "never", tip },
      ]),
    ).toEqual([{ code: "TIP_OVER_CEILING", retry: "never", tip }]);
  });
});
