// SPDX-License-Identifier: MIT
// Properties without a chain: the key's id is the contracts' propertyKey (vectors, and the label keys through it), the
// key rule shared by the planner and the readers (text grammar, NFC, no case fold), planProperty's input checks
// (labels and settings keys have their own planners), propertyAuthors' honest UNSUPPORTED, and the save's effect.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { encodeAbiParameters, keccak256, toHex } from "viem";
import { describe, expect, it } from "vitest";
import { sequenceEffect } from "../src/actions/sequence.ts";
import type { EffectView } from "../src/actions/types.ts";
import { createEfs } from "../src/client.ts";
import type { Hex, PrincipalId } from "../src/core/hex.ts";
import { COMMUNITY_KEY, LENS_LIST_KEY, MAINTAINER_KEY, VIEW_KEY } from "../src/tags/config.ts";
import {
  checkPropertyKey,
  propertiesAt,
  propertyAuthors,
  propertyOf,
} from "../src/tags/properties.ts";
import { planProperty } from "../src/tags/statements.ts";
import { labelKey, propertyKey } from "../src/tags/topics.ts";

const deployment = JSON.parse(
  readFileSync(join(import.meta.dirname, "../fixtures/rpc/deployment.json"), "utf8"),
) as unknown;
const efs = createEfs({ rpcs: ["http://127.0.0.1:9/"], deployment });
const topics = JSON.parse(
  readFileSync(
    join(import.meta.dirname, "../../../protocol-inputs/contracts/test/vectors/topics.json"),
    "utf8",
  ),
) as { propertyKeys: { key: string; id: string }[] };
const ME = { principal: `0x${"11".repeat(32)}` as PrincipalId };
const FILE = { kind: "file", subject: `0x${"aa".repeat(32)}` as Hex } as const;

describe("the key", () => {
  it("is the contracts' propertyKey: the vendored vectors, and a label key is label:<lang> through it", () => {
    expect(topics.propertyKeys.length).toBeGreaterThan(0);
    for (const v of topics.propertyKeys) expect(checkPropertyKey(v.key)).toBe(v.id.toLowerCase());
    // The formula itself, for keys the vectors don't carry (EfsTopics.propertyKey).
    const dom = keccak256(toHex("efs/property-key/1"));
    for (const k of ["definition", "moved-to", "display name", "École", "efs/view"])
      expect(checkPropertyKey(k)).toBe(
        keccak256(
          encodeAbiParameters(
            [{ type: "bytes32" }, { type: "bytes32" }],
            [dom, keccak256(toHex(k))],
          ),
        ),
      );
    expect(labelKey("pt-BR")).toBe(checkPropertyKey("label:pt-br"));
  });

  it("is taken as its bytes: no case fold, text grammar, NFC, 1 to 255 bytes", () => {
    expect(checkPropertyKey("Color")).not.toBe(checkPropertyKey("color"));
    expect(checkPropertyKey("x".repeat(255))).toBe(propertyKey("x".repeat(255)));
    for (const bad of ["", "x".repeat(256), "a\nb", "tab\there", "a‮b", "​"])
      expect(() => checkPropertyKey(bad)).toThrow(/text the chain admits/);
    // "é" as e + COMBINING ACUTE is not NFC: the same key typed two ways would be two hashes.
    expect(() => checkPropertyKey("é")).toThrow(/NFC/);
    expect(checkPropertyKey("é")).toBe(propertyKey("é"));
    expect(() => checkPropertyKey(7 as unknown as string)).toThrow(/string/);
  });
});

describe("planProperty's input (MISUSE before any request)", () => {
  const plan = (input: unknown) => planProperty(efs, ME, input as never);
  it("labels and settings have their own planners", async () => {
    await expect(
      plan({ subject: ["a"], key: "label:en", value: { kind: "text", text: "A" } }),
    ).rejects.toThrow(/planLabel/);
    for (const key of [VIEW_KEY, LENS_LIST_KEY, COMMUNITY_KEY, MAINTAINER_KEY])
      await expect(plan({ subject: ["a"], key, value: FILE })).rejects.toThrow(/planSetting/);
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
    await expect(plan({ subject: ["a"], key: "é", value: FILE })).rejects.toThrow(/NFC/);
    await expect(plan(null)).rejects.toThrow(/planProperty takes/);
  });
});

describe("the readers' input", () => {
  it("propertyOf and propertiesAt check the key and subject first", async () => {
    await expect(propertyOf(efs, ["a"], "a\nb", { lens: [ME.principal] })).rejects.toThrow(
      /text the chain admits/,
    );
    await expect(propertyOf(efs, { kind: "url" } as never, "k")).rejects.toThrow(/subject/);
    await expect(propertiesAt(efs, FILE, { lens: [ME.principal], keys: ["é"] })).rejects.toThrow(
      /NFC/,
    );
    await expect(
      propertiesAt(efs, FILE, { lens: [ME.principal], keys: "k" as never }),
    ).rejects.toThrow(/keys is a list/);
  });
  it("a label: key with an uppercase letter is refused: it names no key planLabel writes (it folds A-Z)", async () => {
    await expect(propertyOf(efs, ["a"], "label:EN", { lens: [ME.principal] })).rejects.toThrow(
      /label:en.*labelsAt/,
    );
    await expect(
      propertiesAt(efs, FILE, { lens: [ME.principal], keys: ["label:pt-BR"] }),
    ).rejects.toThrow(/label:pt-br.*langs/);
    await expect(propertyAuthors(efs, FILE, "label:EN")).rejects.toThrow(/label:en/);
    // Lowercase label keys, and uppercase anywhere else, are keys like any other.
    expect(await propertyAuthors(efs, FILE, "label:pt-br")).toMatchObject({
      status: "UNSUPPORTED",
    });
    expect(await propertyAuthors(efs, FILE, "Label:EN")).toMatchObject({ status: "UNSUPPORTED" });
  });
  it("propertyAuthors is UNSUPPORTED on this release: no all-authors list for PROPERTY", async () => {
    expect(await propertyAuthors(efs, FILE, "definition")).toMatchObject({
      kind: "efs.propertyAuthors",
      status: "UNSUPPORTED",
      reason: { code: "UNSUPPORTED_PROFILE", retry: "never" },
    });
    await expect(propertyAuthors(efs, FILE, "")).rejects.toThrow(/text the chain admits/);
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
