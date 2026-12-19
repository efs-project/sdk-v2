// SPDX-License-Identifier: MIT
// POSTING_KIND is held to the release (contracts issue 44): one entry for each index family of
// test/vectors/ids.json, nothing else, and each with the kind number every vendored sample deployment gives that
// family's id. Before this test the SDK named fifteen of the nineteen and nothing said so.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { keccak256, stringToHex } from "viem";
import { describe, expect, it } from "vitest";
import { POSTING_KIND } from "../src/protocol/keys.ts";

const root = join(import.meta.dirname, "../../..");
const vendored = (p: string) =>
  JSON.parse(readFileSync(join(root, "protocol-inputs/contracts", p), "utf8"));
const ids = vendored("test/vectors/ids.json") as { families: Record<string, string> };
const camel = (name: string) => name.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());

describe("POSTING_KIND against the release", () => {
  it("names exactly the families of ids.json", () => {
    expect(Object.keys(POSTING_KIND).sort()).toEqual(Object.keys(ids.families).map(camel).sort());
    expect(Object.keys(ids.families)).toHaveLength(19);
  });

  it("each family id is keccak256('efs/family/<name>/1')", () => {
    for (const [name, id] of Object.entries(ids.families))
      expect(keccak256(stringToHex(`efs/family/${name}/1`))).toBe(id);
  });

  for (const target of ["prague", "shanghai"] as const)
    it(`gives each family the kind ${target}'s sample deployment gives it`, () => {
      const dep = vendored(`release/${target}/efs-deployment.json`) as {
        index: { families: { familyId: string; kind: number }[] };
      };
      const byId = new Map(dep.index.families.map((f) => [f.familyId.toLowerCase(), f.kind]));
      expect(byId.size).toBe(Object.keys(ids.families).length);
      for (const [name, id] of Object.entries(ids.families))
        expect([name, POSTING_KIND[camel(name) as keyof typeof POSTING_KIND]]).toEqual([
          name,
          byId.get(id.toLowerCase()),
        ]);
    });

  it("mints no reserved kind (2, 3, 9) and no kind twice", () => {
    const kinds = Object.values(POSTING_KIND);
    expect(new Set(kinds).size).toBe(kinds.length);
    for (const reserved of [2, 3, 9]) expect(kinds).not.toContain(reserved);
  });
});
