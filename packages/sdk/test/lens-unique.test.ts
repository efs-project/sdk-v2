// SPDX-License-Identifier: MIT
// A Lens names each principal once: the reads lowercase and de-duplicate a hand-built Lens before any reader sees it
// (the topic readers' `mine` takes "each principal once" as a precondition), keeping the first place of each. The one
// place that happens is splitLens (uniquePrincipals, its older twin, had no callers left and is gone).
import { describe, expect, it } from "vitest";
import { splitLens } from "../src/client.ts";
import type { PrincipalId } from "../src/core/hex.ts";
import * as hex from "../src/core/hex.ts";

const p = (b: string) => `0x${"0".repeat(24)}${b.repeat(20)}` as PrincipalId;

describe("splitLens de-duplicates", () => {
  it("keeps each principal once, at its first place, lowercased", () => {
    const a = p("ab");
    const b = p("cd");
    const A = a.replace(/ab/g, "AB") as PrincipalId;
    expect(splitLens({ principals: [a, b, A, b, a] }).authors).toEqual([a, b]);
    expect(splitLens({ principals: [A] }).authors).toEqual([a]);
    expect(splitLens({ principals: [] }).authors).toEqual([]);
  });

  it("uniquePrincipals is gone (d)", () => {
    expect("uniquePrincipals" in hex).toBe(false);
  });
});
