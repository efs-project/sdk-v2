// SPDX-License-Identifier: MIT
// Properties without a chain: planProperty's input checks (it refuses a settings key in any lane, by its role id,
// pointing to planSetting; and a named label: key, pointing to planLabel), the readers' input in all three key
// lanes, propertyAuthors' honest UNSUPPORTED, and the save's effect. The key lanes: test/property-keys.test.ts.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { toHex } from "viem";
import { describe, expect, it } from "vitest";
import { sequenceEffect } from "../src/actions/sequence.ts";
import type { EffectView } from "../src/actions/types.ts";
import { createEfs } from "../src/client.ts";
import type { Hex, PrincipalId } from "../src/core/hex.ts";
import { FOLD_RULE } from "../src/names/fold.ts";
import { COMMUNITY_KEY, LENS_LIST_KEY, MAINTAINER_KEY, VIEW_KEY } from "../src/tags/config.ts";
import { resolvePropertyKey, settingKeyId } from "../src/tags/keyform.ts";
import { labelOf } from "../src/tags/names.ts";
import { propertiesAt, propertyAuthors, propertyOf } from "../src/tags/properties.ts";
import { langTag, planLabel, planProperty } from "../src/tags/statements.ts";
import { labelKey, propertyKey } from "../src/tags/topics.ts";
import { planner } from "./planner-writer.ts";

/** The ruled fold is in (its data vendored): a non-ASCII named key is folded, not refused. */
const RULED = (FOLD_RULE as string) === "efs/fold/1";
const deployment = JSON.parse(
  readFileSync(join(import.meta.dirname, "../fixtures/rpc/deployment.json"), "utf8"),
) as unknown;
const efs = createEfs({ rpcs: ["http://127.0.0.1:9/"], deployment });
const ME = planner({ principal: `0x${"11".repeat(32)}` as PrincipalId });
const FILE = { kind: "file", subject: `0x${"aa".repeat(32)}` as Hex } as const;

describe("planProperty's input (MISUSE before any request)", () => {
  const plan = (input: unknown) => planProperty(efs, ME, input as never);
  it("refuses a settings key in every lane, by its role id (use planSetting), and a named label: key (use planLabel)", async () => {
    await expect(
      plan({ subject: ["a"], key: "Label:EN", value: { kind: "text", text: "A" } }),
    ).rejects.toThrow(/planLabel/);
    for (const k of [VIEW_KEY, LENS_LIST_KEY, COMMUNITY_KEY, MAINTAINER_KEY])
      for (const key of [k, { bytes: toHex(k) }, { roleId: settingKeyId(k) }])
        await expect(plan({ subject: ["a"], key, value: FILE })).rejects.toThrow(/planSetting/);
    // A label's role through an exact lane is written on purpose (a label reader judges the value): no MISUSE, the
    // plan goes on to read the chain (here a dead endpoint: UNKNOWN).
    for (const key of [{ bytes: toHex("label:en") }, { roleId: labelKey("en") }])
      expect(await plan({ subject: ["a"], key, value: FILE })).toMatchObject({ status: "UNKNOWN" });
  });
  it("exactly one of value or remove; a value is a text or a thing; a subject is a node", async () => {
    await expect(plan({ subject: ["a"], key: "k" })).rejects.toThrow(/exactly one/);
    await expect(plan({ subject: ["a"], key: "k", value: FILE, remove: true })).rejects.toThrow(
      /exactly one/,
    );
    await expect(plan({ subject: ["a"], key: "k", remove: "yes" })).rejects.toThrow(
      /remove is true/,
    );
    await expect(
      plan({ subject: ["a"], key: "k", value: { kind: "text", text: "" } }),
    ).rejects.toThrow(/text the chain admits/);
    await expect(
      plan({ subject: ["a"], key: "k", value: { kind: "text", text: 5 } }),
    ).rejects.toThrow(/text the chain admits/);
    await expect(plan({ subject: ["a"], key: "k", value: { kind: "url" } })).rejects.toThrow(
      /the value/,
    );
    await expect(plan({ subject: { kind: "url" }, key: "k", value: FILE })).rejects.toThrow(
      /subject/,
    );
    await expect(
      plan({ subject: { kind: "file", subject: "0x12" }, key: "k", value: FILE }),
    ).rejects.toThrow(/32 bytes/);
    // Until the fold data is vendored: the international named-key profile is not in this release.
    if (!RULED)
      await expect(plan({ subject: ["a"], key: "École", value: FILE })).rejects.toThrow(
        /not in this release/,
      );
    await expect(plan({ subject: ["a"], key: "a::b", value: FILE })).rejects.toThrow(/segment 1/);
    await expect(plan(null)).rejects.toThrow(/planProperty takes/);
  });
});

describe("a label's language tag: the raw string is checked, never the engine's lowercase of it", () => {
  // U+212A (KELVIN SIGN) lowercases to ASCII "k" and U+0130 (I WITH DOT ABOVE) to "i" plus a combining dot: a tag
  // holding either is not ASCII, so it is MISUSE, never a key (the chain's labelKey would keep those bytes).
  const bad = ["\u212Am", "en-\u212A", "\u0130t", "tr-\u0130"];
  it("langTag refuses them, and lowers only A-Z of a good tag", () => {
    for (const t of bad) expect(() => langTag(t)).toThrow(/BCP 47/);
    expect(langTag("pt-BR")).toBe("pt-br");
    expect(langTag("EN")).toBe("en");
  });
  it('admits "und" (BCP 47 undetermined: the label that names a path, contracts 06c8d97 display-name.md)', async () => {
    expect(langTag("und")).toBe("und");
    expect(langTag("UND")).toBe("und");
    const lang = (e: unknown) => /BCP 47/.test(String((e as Error)?.message));
    expect(
      lang(
        await planLabel(efs, ME, { topic: ["a"], lang: "und", text: "x" } as never).catch((e) => e),
      ),
    ).toBe(false);
    expect(
      lang(await labelOf(efs, ["a"], { lens: [ME.principal], langs: ["und"] }).catch((e) => e)),
    ).toBe(false);
  });
  it("planLabel and labelOf refuse them before any request", async () => {
    for (const lang of bad) {
      await expect(planLabel(efs, ME, { topic: ["a"], lang, text: "x" } as never)).rejects.toThrow(
        /BCP 47/,
      );
      await expect(labelOf(efs, ["a"], { lens: [ME.principal], langs: [lang] })).rejects.toThrow(
        /BCP 47/,
      );
    }
  });
});

describe("the readers' input", () => {
  it("propertyOf and propertiesAt check the key and subject first", async () => {
    await expect(propertyOf(efs, ["a"], "a\u0001b", { lens: [ME.principal] })).rejects.toThrow(
      /segment 0/,
    );
    await expect(
      propertyOf(efs, ["a"], { roleId: "0x12" } as never, { lens: [ME.principal] }),
    ).rejects.toThrow(/32 bytes/);
    await expect(propertyOf(efs, { kind: "url" } as never, "k")).rejects.toThrow(/subject/);
    if (!RULED)
      await expect(propertiesAt(efs, FILE, { lens: [ME.principal], keys: ["é"] })).rejects.toThrow(
        /not in this release/,
      );
    await expect(
      propertiesAt(efs, FILE, { lens: [ME.principal], keys: "k" as never }),
    ).rejects.toThrow(/keys is a list/);
  });
  it("every reader takes all three lanes: a named key, exact bytes and a role id resolve to their role", async () => {
    // A named label key folds by the profile like any key (label:EN is label:en, the label helper's own key).
    expect(resolvePropertyKey("label:EN").id).toBe(labelKey("en"));
    for (const key of ["Color", { bytes: toHex("Color") }, { roleId: propertyKey("Color") }])
      expect(await propertyAuthors(efs, FILE, key)).toMatchObject({ status: "UNSUPPORTED" });
  });
  it("propertyAuthors is UNSUPPORTED on this release: no all-authors list for PROPERTY", async () => {
    expect(await propertyAuthors(efs, FILE, "definition")).toMatchObject({
      kind: "efs.propertyAuthors",
      status: "UNSUPPORTED",
      reason: { code: "UNSUPPORTED_PROFILE", retry: "never" },
    });
    await expect(propertyAuthors(efs, FILE, "")).rejects.toThrow(/empty segment/);
  });
});

describe("a property save's effect", () => {
  const S = `0x${"cc".repeat(32)}` as Hex;
  const K = propertyKey("definition");
  const T = `0x${"dd".repeat(32)}` as Hex;
  const fx = (args: Record<string, string>): EffectView => ({
    code: "tags.property",
    args: {
      subject: S,
      key: K,
      name: "definition",
      part: "1",
      parts: "1",
      stage: "finish",
      ...args,
    },
  });
  const part = (...effects: EffectView[]) => ({ actions: [], bodies: [], effects });
  it("names the subject, the key and what was stated, or a removal", () => {
    expect(sequenceEffect([part(fx({ remove: "false", target: T }))])).toEqual({
      kind: "tags.property",
      subject: S,
      key: K,
      name: "definition",
      remove: false,
      target: T,
    });
    expect(sequenceEffect([part(fx({ remove: "true" }))])).toEqual({
      kind: "tags.property",
      subject: S,
      key: K,
      name: "definition",
      remove: true,
    });
    // Malformed: a statement with no target, a removal with one, no name.
    expect(sequenceEffect([part(fx({ remove: "false" }))])).toBeUndefined();
    expect(sequenceEffect([part(fx({ remove: "true", target: T }))])).toBeUndefined();
    expect(sequenceEffect([part(fx({ remove: "false", target: T, name: "" }))])).toBeUndefined();
  });
});
