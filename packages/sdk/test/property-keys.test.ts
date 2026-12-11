// SPDX-License-Identifier: MIT
// The property key's form against its vectors (test/vectors/property-keys.json), both modes: the shipped free text and
// the folded segments built for the ruling. Every planner and reader takes a key through propertyKeyForm, so the
// mode is that one function's: the label and settings keys agree with it in both modes.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { COMMUNITY_KEY, LENS_LIST_KEY, MAINTAINER_KEY, VIEW_KEY } from "../src/tags/config.ts";
import { PROPERTY_KEY_MODE, type PropertyKeyMode, propertyKeyForm } from "../src/tags/keyform.ts";
import { checkPropertyKey } from "../src/tags/properties.ts";
import { labelKey, propertyKey } from "../src/tags/topics.ts";

const vectors = JSON.parse(
  readFileSync(join(import.meta.dirname, "vectors/property-keys.json"), "utf8"),
) as {
  schema: string;
  cases: {
    label: string;
    mode: PropertyKeyMode;
    input: string;
    expect:
      | { status: "OK"; key: string; id: string; reserved?: true }
      | { status: "REFUSED"; code: string; chainCode?: number; segment?: number };
  }[];
};
const MODES: PropertyKeyMode[] = ["free-text", "folded-segments"];

describe("propertyKeyForm", () => {
  it("ships in free-text mode", () => {
    expect(PROPERTY_KEY_MODE).toBe("free-text");
    expect(propertyKeyForm("Color")).toEqual(propertyKeyForm("Color", "free-text"));
  });

  it("matches every vector, in both modes", () => {
    expect(vectors.schema).toBe("efs-sdk/vectors/property-keys/1");
    for (const m of MODES) expect(vectors.cases.some((c) => c.mode === m)).toBe(true);
    for (const c of vectors.cases) {
      const got = propertyKeyForm(c.input, c.mode);
      const e = c.expect;
      if (e.status === "OK")
        expect(got, `${c.mode}: ${c.label}`).toEqual({
          ok: true,
          key: e.key,
          id: e.id.toLowerCase(),
          reserved: e.reserved === true,
        });
      else {
        expect(got, `${c.mode}: ${c.label}`).toMatchObject({
          ok: false,
          code: e.code,
          ...(e.chainCode !== undefined ? { chainCode: e.chainCode } : {}),
          ...(e.segment !== undefined ? { segment: e.segment } : {}),
        });
        expect(typeof (got as { rule: string }).rule).toBe("string");
      }
    }
  });

  it("refuses what is not a string, in both modes", () => {
    for (const m of MODES)
      for (const bad of [7, null, undefined, ["a"]])
        expect(propertyKeyForm(bad as unknown as string, m)).toMatchObject({
          ok: false,
          code: "NOT_A_STRING",
        });
  });

  it("agrees with the label key (EfsTopics.labelKey) and the settings keys, in both modes", () => {
    for (const m of MODES) {
      for (const lang of ["en", "EN", "pt-BR", "zh-Hant-TW", "x-private"])
        expect(propertyKeyForm(`label:${lang}`, m)).toMatchObject({ ok: true, id: labelKey(lang) });
      for (const k of [VIEW_KEY, LENS_LIST_KEY, COMMUNITY_KEY, MAINTAINER_KEY])
        expect(propertyKeyForm(k, m)).toEqual({
          ok: true,
          key: k,
          id: propertyKey(k),
          reserved: true,
        });
    }
  });

  it("is what checkPropertyKey applies: a refusal is MISUSE, a form is its id", () => {
    expect(checkPropertyKey("label:EN")).toBe(labelKey("en"));
    expect(checkPropertyKey("Color")).toBe(propertyKey("Color"));
    expect(() => checkPropertyKey("é")).toThrow(/NFC/);
    expect(() => checkPropertyKey("")).toThrow(/text the chain admits/);
  });
});
