// SPDX-License-Identifier: MIT
// The label rule with no chain (PM 2026-12-10): per language, in the reader's order, the Lens winner decides that
// language only. A text is the label; anything else is an unusable winner, reported in order, and the next language
// is tried; a language with no winner moves on. labelOf maps a label to PRESENT, none to ABSENT_PROVEN.
import { describe, expect, it } from "vitest";
import type { Address, Hex, PrincipalId } from "../src/core/hex.ts";
import { pickLabel } from "../src/tags/names.ts";
import type { Stated } from "../src/tags/properties.ts";

const A = `0x${"0a".repeat(32)}` as PrincipalId;
const B = `0x${"0b".repeat(32)}` as PrincipalId;
const REC = `0x${"cc".repeat(32)}` as Hex;
const OTHER = `0x${"ee".repeat(20)}` as Address;
const text = (author: PrincipalId, t: string): Stated => ({
  author,
  target: REC,
  value: { kind: "text", text: t, record: REC },
});
const address = (author: PrincipalId): Stated => ({
  author,
  target: `0x${"0".repeat(24)}${OTHER.slice(2)}` as Hex,
  value: { kind: "address", address: OTHER },
});
const file = (author: PrincipalId): Stated => ({
  author,
  target: REC,
  value: { kind: "file", subject: REC },
});

describe("pickLabel: one subject's label from its winner per language", () => {
  it("unusable then good: the good label (PRESENT), with the one unusable winner before it", () => {
    expect(pickLabel(["en", "de"], [address(B), text(A, "Autos")])).toEqual({
      label: { text: "Autos", lang: "de", author: A, record: REC },
      unusable: [{ lang: "en", author: B, reason: "NOT_TEXT", value: address(B).value }],
      hidden: [],
    });
  });

  it("unusable everywhere: no label (ABSENT_PROVEN), with every unusable winner in the reader's order", () => {
    expect(pickLabel(["en", "de", "fr"], [address(B), file(A), address(A)])).toEqual({
      label: null,
      unusable: [
        { lang: "en", author: B, reason: "NOT_TEXT", value: address(B).value },
        { lang: "de", author: A, reason: "NOT_TEXT", value: file(A).value },
        { lang: "fr", author: A, reason: "NOT_TEXT", value: address(A).value },
      ],
      hidden: [],
    });
  });

  it("a language with no winner moves on, and reports nothing", () => {
    expect(pickLabel(["en", "de"], [null, text(A, "Autos")])).toEqual({
      label: { text: "Autos", lang: "de", author: A, record: REC },
      unusable: [],
      hidden: [],
    });
    expect(
      pickLabel(["en", "de", "fr", "it"], [null, file(B), undefined, text(A, "Auto")]),
    ).toEqual({
      label: { text: "Auto", lang: "it", author: A, record: REC },
      unusable: [{ lang: "de", author: B, reason: "NOT_TEXT", value: file(B).value }],
      hidden: [],
    });
    expect(pickLabel(["en"], [null])).toEqual({ label: null, unusable: [], hidden: [] });
  });

  it("the first language with a text decides: a later language's label is never read", () => {
    expect(pickLabel(["en", "de"], [text(B, "Cars"), address(A)])).toEqual({
      label: { text: "Cars", lang: "en", author: B, record: REC },
      unusable: [],
      hidden: [],
    });
  });

  it('a language its first speaker hides ("not this") is reported in `hidden` and ends that language only', () => {
    expect(pickLabel(["en", "de"], [null, text(A, "Autos")], [B, null])).toEqual({
      label: { text: "Autos", lang: "de", author: A, record: REC },
      unusable: [],
      hidden: [{ lang: "en", author: B }],
    });
    expect(pickLabel(["en"], [null], [B])).toEqual({
      label: null,
      unusable: [],
      hidden: [{ lang: "en", author: B }],
    });
  });
});
