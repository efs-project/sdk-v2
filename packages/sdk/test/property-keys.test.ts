// SPDX-License-Identifier: MIT
// The property key's three lanes (PM ruling 2026-12-10, handoff §8.1), against their vectors
// (test/vectors/property-keys.json) and the vendored Solidity: a named key (the authoring profile, then hashed), exact
// key bytes (hashed as given) and an exact role id (used as given). One test for each acceptance point.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { encodeAbiParameters, keccak256, toHex } from "viem";
import { describe, expect, it } from "vitest";
import type { Hex } from "../src/core/hex.ts";
import { FOLD_RULE, loadWordFold } from "../src/names/fold.ts";
import {
  COMMUNITY_KEY,
  LENS_LIST_KEY,
  MAINTAINER_KEY,
  namedKeyForm,
  resolvePropertyKey,
  settingKeyId,
  VIEW_KEY,
} from "../src/tags/keyform.ts";
import { labelKey } from "../src/tags/topics.ts";

const here = import.meta.dirname;
const vectors = JSON.parse(readFileSync(join(here, "vectors/property-keys.json"), "utf8")) as {
  schema: string;
  named: {
    label: string;
    input: string;
    expect:
      | { status: "OK"; key: string; bytes: Hex; id: Hex; reserved: boolean }
      | { status: "REFUSED"; code: string; chainCode?: number; segment?: number };
  }[];
  bytes: { label: string; input: Hex; id: Hex }[];
};
const topics = JSON.parse(
  readFileSync(join(here, "../../../protocol-inputs/contracts/test/vectors/topics.json"), "utf8"),
) as {
  propertyKeys: { key: string; id: Hex }[];
  labelKeys: { language: string; canonical: string; id: Hex }[];
};
const solidity = readFileSync(
  join(here, "../../../protocol-inputs/contracts/src/lib/EfsTopics.sol"),
  "utf8",
);
/** EfsTopics.propertyKey, from its definition, with viem. */
const DOM = keccak256(toHex("efs/property-key/1"));
const solidityId = (bytes: Hex): Hex =>
  keccak256(
    encodeAbiParameters([{ type: "bytes32" }, { type: "bytes32" }], [DOM, keccak256(bytes)]),
  );
/** The ruled word fold is in (its tables vendored): the named lane's ASCII-only gate lifts on the same switch. */
const RULED_FOLD = (FOLD_RULE as string) === "efs/fold/1";

describe("the named lane: the authoring profile", () => {
  it("its canonical bytes hash to EfsTopics.propertyKey's role id (the vendored Solidity and its vectors)", () => {
    // The definition the SDK twins, as the vendored contract source states it.
    expect(solidity).toContain('DOM_PROPERTY_KEY = keccak256("efs/property-key/1")');
    expect(solidity).toContain("return keccak256(abi.encode(DOM_PROPERTY_KEY, keccak256(key)));");
    // The contracts' own vectors: each key is already canonical, so the named lane keeps it and hashes it the same.
    expect(topics.propertyKeys.length).toBeGreaterThan(0);
    for (const v of topics.propertyKeys)
      expect(resolvePropertyKey(v.key)).toEqual({
        lane: "named",
        name: v.key,
        bytes: toHex(v.key),
        id: v.id.toLowerCase(),
        reserved: false,
      });
    // Every vector: the canonical form, its bytes, and the id computed from them with viem.
    expect(vectors.schema).toBe("efs-sdk/vectors/property-keys/2");
    for (const v of vectors.named) {
      const got = namedKeyForm(v.input);
      const e = v.expect;
      if (e.status === "OK") {
        expect(e.id).toBe(solidityId(e.bytes));
        expect(got, v.label).toEqual({
          ok: true,
          name: e.key,
          bytes: e.bytes,
          id: e.id,
          reserved: e.reserved,
        });
      } else if (!RULED_FOLD || e.code !== "INTERNATIONAL_PROFILE_NOT_IN_RELEASE")
        expect(got, v.label).toMatchObject({
          ok: false,
          code: e.code,
          ...(e.chainCode !== undefined ? { chainCode: e.chainCode } : {}),
          ...(e.segment !== undefined ? { segment: e.segment } : {}),
        });
    }
  });

  it("ASCII folds: A-Z to a-z and white space to one underscore, segment by segment", () => {
    expect(namedKeyForm("Color")).toMatchObject({ ok: true, name: "color" });
    expect(namedKeyForm("Shop:Opening  Hours")).toMatchObject({
      ok: true,
      name: "shop:opening_hours",
    });
    // Converging spellings are one key, on purpose (shown before signing); nothing else is probed.
    expect(resolvePropertyKey("COLOR").id).toBe(resolvePropertyKey("color").id);
  });

  // Until the pinned fold tables are vendored, folding anything but ASCII would mean the runtime's Unicode deciding
  // identity, which the ruling forbids: such a key is refused, and its bytes can go through the exact lane on purpose.
  it.skipIf(RULED_FOLD)(
    "a non-ASCII named key is refused in this release: the international profile is not in it (exact bytes are the door)",
    () => {
      for (const k of ["École", "straße", "名前", "a b"])
        expect(namedKeyForm(k)).toMatchObject({
          ok: false,
          code: "INTERNATIONAL_PROFILE_NOT_IN_RELEASE",
        });
      expect(() => resolvePropertyKey("École")).toThrow(/not in this release/);
      expect(resolvePropertyKey({ bytes: toHex("École") })).toMatchObject({ lane: "bytes" });
    },
  );

  it("an empty segment is refused, before any fold", () => {
    for (const [k, segment] of [
      ["", 0],
      [":", 0],
      [":a", 0],
      ["a::b", 1],
      ["a:", 1],
    ] as const)
      expect(namedKeyForm(k)).toMatchObject({ ok: false, code: "EMPTY_SEGMENT", segment });
  });

  // A full-width colon (U+FF1A) folds to ':' under NFKC_Casefold; it must not become a separator. Only the pinned
  // tables fold it (today it is refused earlier, as any non-ASCII byte is), so this runs once they are vendored.
  // fold-flipped.test.ts runs it now, with the release's fold data injected.
  it.skipIf(!RULED_FOLD)(
    "separator injection: a segment whose fold holds ':' is refused (needs the vendored fold tables)",
    async () => {
      await loadWordFold();
      expect(namedKeyForm("a：b")).toMatchObject({
        ok: false,
        code: "SEPARATOR_IN_SEGMENT",
        segment: 0,
      });
    },
  );

  it("is never a runtime-Unicode decision: no file on the key and label path asks the engine's Unicode", () => {
    // The engine's case mapping, normalization and Unicode data are not the chain's: U+212A (Kelvin) lowercases to
    // ASCII "k", so an engine call would decide a key's identity. Allowed by name: labelLang's A-Z replace (each
    // match is an ASCII capital, so its lowercase is fixed), EfsTopics.labelKey's twin.
    const FORBIDDEN = /\.normalize\(|\\p\{|toLowerCase|toUpperCase|localeCompare/;
    const ALLOWED = [
      "export const labelLang = (lang: string): string => lang.replace(/[A-Z]/g, (c) => c.toLowerCase());",
    ];
    const offending: string[] = [];
    for (const f of ["keyform", "topics", "statements", "names", "properties"]) {
      const lines = readFileSync(join(here, `../src/tags/${f}.ts`), "utf8").split("\n");
      lines.forEach((line, i) => {
        if (FORBIDDEN.test(line) && !ALLOWED.includes(line.trim()))
          offending.push(`${f}.ts:${i + 1}: ${line.trim()}`);
      });
    }
    expect(offending).toEqual([]);
  });
});

describe("kept byte for byte", () => {
  it("the four settings keys (verbatim and reserved in every lane) and a label key", () => {
    for (const k of [VIEW_KEY, LENS_LIST_KEY, COMMUNITY_KEY, MAINTAINER_KEY]) {
      const id = solidityId(toHex(k));
      expect(settingKeyId(k)).toBe(id);
      expect(resolvePropertyKey(k)).toEqual({
        lane: "named",
        name: k,
        bytes: toHex(k),
        id,
        reserved: true,
      });
      expect(resolvePropertyKey({ bytes: toHex(k) })).toEqual({
        lane: "bytes",
        bytes: toHex(k),
        id,
        reserved: true,
      });
      expect(resolvePropertyKey({ roleId: id })).toEqual({ lane: "id", id, reserved: true });
    }
    expect([VIEW_KEY, LENS_LIST_KEY, COMMUNITY_KEY, MAINTAINER_KEY]).toEqual([
      "efs/view",
      "efs/lenslist",
      "efs/community",
      "efs/osmaintainer",
    ]);
    // The label helper (EfsTopics.labelKey's twin) lowercases ASCII A-Z of the tag and nothing else: label:EN is
    // label:en. Stated here, in the helper; the contracts' own label vectors agree.
    expect(labelKey("EN")).toBe(solidityId(toHex("label:en")));
    expect(labelKey("pt-BR")).toBe(solidityId(toHex("label:pt-br")));
    for (const v of topics.labelKeys) expect(labelKey(v.language)).toBe(v.id.toLowerCase());
  });
});

describe("the exact lanes", () => {
  it("exact key bytes: hashed as given, binary included, no fold, no repair, no cap", () => {
    for (const v of vectors.bytes) {
      expect(resolvePropertyKey({ bytes: v.input }), v.label).toMatchObject({
        lane: "bytes",
        bytes: v.input,
        id: v.id.toLowerCase(),
      });
      expect(v.id).toBe(solidityId(v.input));
    }
    expect(resolvePropertyKey({ bytes: new Uint8Array([0, 255, 128, 254]) }).id).toBe(
      solidityId("0x00ff80fe"),
    );
    // Upper-case hex digits are the same bytes.
    expect(resolvePropertyKey({ bytes: "0x00FF80FE" }).id).toBe(solidityId("0x00ff80fe"));
    const long = `0x${"ab".repeat(10_000)}` as Hex;
    expect(resolvePropertyKey({ bytes: long }).id).toBe(solidityId(long));
    for (const bad of ["0x0", "abc", "0xzz", 5])
      expect(() => resolvePropertyKey({ bytes: bad as never })).toThrow(/bytes/);
  });

  it("an exact role id is used as given, never hashed again", () => {
    const id = solidityId(toHex("anything"));
    expect(resolvePropertyKey({ roleId: id })).toEqual({ lane: "id", id, reserved: false });
    expect(resolvePropertyKey({ roleId: id.toUpperCase().replace("0X", "0x") as Hex }).id).toBe(id);
    for (const bad of ["0x12", `0x${"g".repeat(64)}`, 7])
      expect(() => resolvePropertyKey({ roleId: bad as never })).toThrow(/32 bytes/);
    // One lane at a time.
    expect(() => resolvePropertyKey({ roleId: id, bytes: "0x" } as never)).toThrow(/one of/);
    expect(() => resolvePropertyKey(null as never)).toThrow(/a named key/);
  });
});
