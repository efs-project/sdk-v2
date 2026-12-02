// SPDX-License-Identifier: MIT
// The contracts' shared locator vectors (test/vectors/locators.json, efs/locators/1): what this SDK writes for each
// locator and why it refuses one, case by case, and the media-type spellings. The file is generated against this SDK's
// writer, so any difference here is a real one: the convention and the writer must agree.
import { describe, expect, it } from "vitest";
import vectors from "../../../protocol-inputs/contracts/test/vectors/locators.json" with {
  type: "json",
};
import {
  canonicalLocator,
  carriesEncryptedReference,
  checkLocator,
} from "../src/content/locator.ts";
import { normalizeMediaType } from "../src/files/media.ts";

interface LocatorCase {
  label: string;
  locator?: string;
  locatorHex: string;
  class: "accepted" | "never-publish" | "refused";
  canonical: string | null;
  reason: string | null;
  keyShaped: boolean;
  sdkSupported: boolean;
}
interface MediaCase {
  label: string;
  media?: string;
  mediaHex: string;
  canonical: string | null;
}

/** A case's input: the string, or its bytes read as UTF-8 (cases with control or non-ASCII bytes are hex only). */
const text = (hex: string): string => {
  const bytes = Uint8Array.from(
    (hex.slice(2).match(/../g) ?? []).map((b) => Number.parseInt(b, 16)),
  );
  return new TextDecoder().decode(bytes);
};
const RULES = new Set([
  "encrypted-reference",
  "mutable-name",
  "bad-id",
  "bad-path",
  "not-publishable",
]);

const cases = (vectors as unknown as { locators: LocatorCase[] }).locators;
const media = (vectors as unknown as { media: MediaCase[] }).media;

describe("locators.json (contracts efs/locators/1)", () => {
  it("holds every class", () => {
    expect(new Set(cases.map((c) => c.class))).toEqual(
      new Set(["accepted", "never-publish", "refused"]),
    );
  });

  it.each(cases.map((c) => [c.label, c] as const))("%s", (_, c) => {
    const input = c.locator ?? text(c.locatorHex);
    expect(carriesEncryptedReference(input), "keyShaped").toBe(c.keyShaped);
    const check = checkLocator(input);
    if (c.class === "accepted" && c.sdkSupported) {
      expect(check, "a writer takes it").toMatchObject({ ok: true });
      expect(canonicalLocator(input), "and writes its one spelling").toBe(c.canonical);
      return;
    }
    if (c.class === "accepted") {
      // The convention spells it; this SDK has no reader for its scheme, so it never writes it.
      expect(check).toMatchObject({ ok: false, why: "UNSUPPORTED_LOCATOR" });
      return;
    }
    expect(check, "a writer refuses it").toMatchObject({ ok: false });
    expect(canonicalLocator(input)).toBeNull();
    // Where this SDK names a rule, it is the file's reason; where it names none, the file has its own token
    // (credential, bad-web3, bad-url, or the reason of a scheme this SDK has no reader for). One documented
    // difference, kept by both: an Arweave name or wrong-length id is `bad-id` here, `mutable-name` there.
    const rule = check.ok === false ? check.rule : undefined;
    if (rule && c.reason && RULES.has(c.reason) && !(rule === "bad-id" && input.startsWith("ar:")))
      expect(rule, "for the same rule").toBe(c.reason);
  });

  it.each(media.map((m) => [m.label, m] as const))("media: %s", (_, m) => {
    const got = normalizeMediaType(m.media ?? text(m.mediaHex));
    if (m.canonical === null) expect(got.ok).toBe(false);
    else expect(got).toEqual({ ok: true, mediaType: m.canonical });
  });
});
