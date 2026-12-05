// SPDX-License-Identifier: MIT
// limits.maxReadIds in the deployment document: the most ids one reader call takes (over it, the reader refuses the
// whole call), which readers chunk by (fileVersions' authorHeads). A document without a usable bound is a problem,
// never a silent default: 0 would chunk forever.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { validateDeploymentManifest } from "../src/deployment/manifest.ts";
import { snapshotChunk } from "../src/files/guardheads.ts";

const fixture = JSON.parse(
  readFileSync(join(import.meta.dirname, "../fixtures/rpc/deployment.json"), "utf8"),
) as { limits: Record<string, unknown> };
const withBound = (v: unknown) =>
  validateDeploymentManifest({ ...fixture, limits: { ...fixture.limits, maxReadIds: v } });

describe("limits.maxReadIds", () => {
  it("is read from the document", () => {
    const r = validateDeploymentManifest(fixture);
    expect(r.ok && r.deployment.limits.maxReadIds).toBe(64);
    const other = withBound(128);
    expect(other.ok && other.deployment.limits.maxReadIds).toBe(128);
  });

  it("below 64 is refused, naming the field: SDK 0.1's fixed 64-id chunks need at least that (PM, 2026-12-05)", () => {
    for (const v of [1, 32, 63]) {
      const r = withBound(v);
      expect(r.ok, String(v)).toBe(false);
      expect(!r.ok && r.problems.join("\n"), String(v)).toMatch(/limits\.maxReadIds .*at least 64/);
    }
    expect(withBound(64).ok).toBe(true);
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

describe("snapshotChunk", () => {
  // headSnapshots refuses more than maxReadSetPositions positions (E_READSET_SHAPE 2) and more than maxReadCount heads
  // in all, principals × positions (5): a chunk is the most positions within both.
  const r = validateDeploymentManifest(fixture);
  if (!r.ok) throw new Error(r.problems.join("\n"));
  const d = r.deployment;
  const at = (limits: Partial<typeof d.limits>, principals: number) =>
    snapshotChunk({ ...d, limits: { ...d.limits, ...limits } }, principals);

  it("is the positions bound for one principal, and the count bound's share for more", () => {
    expect(d.limits).toMatchObject({ maxReadSetPositions: 128, maxReadCount: 256 });
    expect(at({}, 1)).toBe(128);
    expect(at({}, 2)).toBe(128);
    expect(at({}, 3)).toBe(85); // 3 × 85 = 255 ≤ 256 < 3 × 86
    expect(at({}, 64)).toBe(4);
    expect(at({ maxReadSetPositions: 16 }, 1)).toBe(16);
  });

  it("is never 0, so a chunked read always moves on (the chain then refuses what can't fit)", () => {
    expect(at({}, 257)).toBe(1);
    expect(at({ maxReadCount: 0 }, 1)).toBe(1);
  });
});
