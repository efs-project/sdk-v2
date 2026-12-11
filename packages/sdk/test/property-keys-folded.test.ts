// SPDX-License-Identifier: MIT
// The mode switch is propertyKeyForm's and nothing else: with only the mode const (keymode.ts) set to
// "folded-segments", every other module untouched, the key rule of the planners and the readers is the folded one.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createEfs } from "../src/client.ts";
import type { Hex, PrincipalId } from "../src/core/hex.ts";
import { checkPropertyKey, propertyAuthors, propertyOf } from "../src/tags/properties.ts";
import { planProperty } from "../src/tags/statements.ts";
import { propertyKey } from "../src/tags/topics.ts";

vi.mock("../src/tags/keymode.ts", () => ({ PROPERTY_KEY_MODE: "folded-segments" }));

const deployment = JSON.parse(
  readFileSync(join(import.meta.dirname, "../fixtures/rpc/deployment.json"), "utf8"),
) as unknown;
const efs = createEfs({ rpcs: ["http://127.0.0.1:9/"], deployment });
const ME = { principal: `0x${"11".repeat(32)}` as PrincipalId };
const FILE = { kind: "file", subject: `0x${"aa".repeat(32)}` as Hex } as const;

describe("folded segments, switched in propertyKeyForm alone", () => {
  it("the shared key rule folds", () => {
    expect(checkPropertyKey("Opening Hours")).toBe(propertyKey("opening_hours"));
    expect(() => checkPropertyKey("efs/other")).toThrow(/segment 0/);
  });
  it("planProperty writes the folded form: refusals and the label rule are on the form", async () => {
    const plan = (key: string) =>
      planProperty(efs, ME, { subject: ["a"], key, value: { kind: "text", text: "A" } } as never);
    await expect(plan("a::b")).rejects.toThrow(/segment 1/);
    await expect(plan("Label:EN")).rejects.toThrow(/planLabel/);
  });
  it("the readers convert the asked key the same way", async () => {
    await expect(propertyOf(efs, FILE, "a::b", { lens: [ME.principal] })).rejects.toThrow(
      /segment 1/,
    );
    await expect(propertyAuthors(efs, FILE, "-x")).rejects.toThrow(/segment 0/);
  });
});
