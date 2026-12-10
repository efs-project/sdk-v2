// SPDX-License-Identifier: MIT
// The recorded byte fixtures (fixtures/bytes-*.json, written by test/integration/record.test.ts) hold what their case
// names say. The client's chain-free tests pick a fixture by name, so a re-recording that turns "no-contract" into a
// verified read (the seed's bytes became readable elsewhere: efs-fixture-seed/6, contracts e51cfe9) must fail here,
// not pass there for the wrong reason (PM 2026-12-09). Every bytes-* file is listed: a new one needs its line.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const DIR = join(import.meta.dirname, "../fixtures");
type Attempt = { location: string; outcome: string; detail?: string };
type Recorded = { case: string; result: { grade: string; attempts?: Attempt[] } };
const read = (name: string): Recorded =>
  JSON.parse(readFileSync(join(DIR, `${name}.json`), "utf8")) as Recorded;

/** Each case's grade, and (where the case is about one location) the one attempt it must have made. */
const CASES: Record<string, { grade: string; only?: { outcome: string; detail?: RegExp } }> = {
  "bytes-inline-verified": { grade: "VERIFIED" },
  "bytes-span-range-verified": { grade: "VERIFIED" },
  "bytes-web3-verified": { grade: "VERIFIED", only: { outcome: "VERIFIED" } },
  "bytes-web3-own-locator": { grade: "VERIFIED", only: { outcome: "VERIFIED" } },
  "bytes-web3-no-contract": {
    grade: "UNAVAILABLE",
    only: { outcome: "FAILED", detail: /^no contract at 0x0{40}$/ },
  },
  "bytes-external-unsupported": {
    grade: "UNSUPPORTED_LOCATOR",
    only: { outcome: "FAILED", detail: /^UNSUPPORTED_LOCATOR: web3:\/\/ on chain 1\b/ },
  },
  "bytes-external-verified": { grade: "VERIFIED" },
  "bytes-external-allowed-once": { grade: "VERIFIED" },
  "bytes-external-unavailable": { grade: "UNAVAILABLE" },
  "bytes-external-mismatch": { grade: "MISMATCH" },
  "bytes-external-blocked": { grade: "POLICY_BLOCKED" },
  "bytes-policy-blocked": { grade: "POLICY_BLOCKED" },
};

describe("recorded byte fixtures hold what their names say", () => {
  it("every bytes-* fixture is listed here", () => {
    const files = readdirSync(DIR)
      .filter((f) => f.startsWith("bytes-") && f.endsWith(".json"))
      .map((f) => f.slice(0, -".json".length))
      .sort();
    expect(files).toEqual(Object.keys(CASES).sort());
  });

  for (const [name, want] of Object.entries(CASES)) {
    it(`${name}: ${want.grade}`, () => {
      const r = read(name);
      expect(r.case).toBe(name);
      expect(r.result.grade).toBe(want.grade);
      if (want.only) {
        // one attempt, at the case's own location: never a cached read, never another location of the same bytes
        const attempts = r.result.attempts ?? [];
        expect(attempts).toHaveLength(1);
        expect(attempts[0]?.location).not.toBe("cache");
        expect(attempts[0]?.outcome).toBe(want.only.outcome);
        if (want.only.detail) expect(attempts[0]?.detail).toMatch(want.only.detail);
      }
    });
  }
});
