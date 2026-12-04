// SPDX-License-Identifier: MIT
// Which notices a writer has reported, per save (noticeLedger, src/actions/sequence.ts; review follow-up, 2026-12-04).
// A save reports a notice once per code and figures. The ledger is bounded by saves, and the save that went longest
// without reporting is dropped first, so a save that is still reporting never forgets what it has reported (the old
// bound cleared every save at once, so a long-lived writer could repeat a notice in the middle of a save).
import { describe, expect, it } from "vitest";
import { noticeLedger } from "../src/actions/sequence.ts";
import type { Hex } from "../src/core/hex.ts";

const A = "0xa" as Hex;
const B = "0xb" as Hex;
const C = "0xc" as Hex;

describe("noticeLedger", () => {
  it("a key is new once per save", () => {
    const first = noticeLedger(8);
    expect([first(A, "k"), first(A, "k"), first(B, "k"), first(A, "j")]).toEqual([
      true,
      false,
      true,
      true,
    ]);
  });

  it("past the bound it drops the save that reported least recently, never a save still reporting", () => {
    const first = noticeLedger(2);
    first(A, "k");
    first(B, "k");
    first(A, "j"); // A reports again: B is now the oldest
    first(C, "k"); // a third save: B goes
    expect(first(A, "k")).toBe(false);
    expect(first(A, "j")).toBe(false);
    expect(first(C, "k")).toBe(false);
    expect(first(B, "k")).toBe(true); // dropped, so new again
  });
});
