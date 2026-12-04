// SPDX-License-Identifier: MIT
// limits.maxReadIds in the deployment document: the most ids one reader call takes (over it, the reader refuses the
// whole call), which readers chunk by (fileVersions' authorHeads). A document without a usable bound is a problem,
// never a silent default: 0 would chunk forever.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { validateDeploymentManifest } from "../src/deployment/manifest.ts";

const fixture = JSON.parse(
  readFileSync(join(import.meta.dirname, "../fixtures/rpc/deployment.json"), "utf8"),
) as { limits: Record<string, unknown> };
const withBound = (v: unknown) =>
  validateDeploymentManifest({ ...fixture, limits: { ...fixture.limits, maxReadIds: v } });

describe("limits.maxReadIds", () => {
  it("is read from the document", () => {
    const r = validateDeploymentManifest(fixture);
    expect(r.ok && r.deployment.limits.maxReadIds).toBe(64);
    const other = withBound(32);
    expect(other.ok && other.deployment.limits.maxReadIds).toBe(32);
  });

  it("absent, zero or not a positive integer is a problem", () => {
    const { maxReadIds: _, ...rest } = fixture.limits;
    const absent = validateDeploymentManifest({ ...fixture, limits: rest });
    expect(!absent.ok && absent.problems.join("\n")).toContain("limits.maxReadIds");
    for (const v of [0, -1, 1.5, "64", null, 2 ** 60]) {
      const r = withBound(v);
      expect(r.ok, JSON.stringify(v)).toBe(false);
      expect(!r.ok && r.problems.join("\n"), JSON.stringify(v)).toContain("limits.maxReadIds");
    }
  });
});
