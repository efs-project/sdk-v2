// SPDX-License-Identifier: MIT
// The link shape against its own vectors (test/vectors/link-shape.json): `[~app/][@lens/]<link>[;view][?params]`,
// James's working form (2026-12-08), kept in one module (src/names/shape.ts) so a change to it is one change.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { PrincipalId } from "../src/core/hex.ts";
import { link, parseLink, suggestLens } from "../src/names/links.ts";

const vectors = JSON.parse(
  readFileSync(join(import.meta.dirname, "vectors/link-shape.json"), "utf8"),
) as { cases: { label: string; input: string; expect: Record<string, unknown> }[] };
const P1 = `0x${"00".repeat(12)}${"11".repeat(20)}` as PrincipalId;
const A1 = `0x${"11".repeat(20)}`;

describe("link shape vectors", () => {
  it.each(vectors.cases)("$label", ({ input, expect: want }) => {
    const got = parseLink(input, { fold: null });
    expect(got).toEqual(want);
    if (got.status === "OK") expect(parseLink(got.canonical, { fold: null })).toEqual({ ...got });
  });
});

describe("link writes the shape", () => {
  const cars = { kind: "topic" as const, segments: ["cars"], words: ["cars"] };
  it("writes the Lens as the leading @ segment, after the app, and the view and params last", () => {
    expect(
      link(
        { ...cars, suggested: suggestLens({ principals: [P1] }) },
        {
          app: "browser",
          view: "media",
          params: [{ key: "sort", value: "new" }, { key: "compact" }],
        },
      ),
    ).toBe(`~browser/@${A1}/cars;media?sort=new&compact`);
  });
  it("refuses an app or view that is not an id, efs/root/home as an app, and the Lens as a param", () => {
    expect(() => link(cars, { app: "Browser" })).toThrow(/app/);
    for (const app of ["efs", "root", "home"]) expect(() => link(cars, { app })).toThrow(/app/);
    expect(() => link(cars, { view: "a=b" })).toThrow(/view/);
    expect(() => link(cars, { params: [{ key: "lenses", value: A1 }] })).toThrow(/suggested view/);
    expect(() => link(cars, { params: [{ key: "" }] })).toThrow(/key/);
  });
  it("a revision link takes an app only", () => {
    const rev = { kind: "revision" as const, recordId: `0x${"cd".repeat(32)}` as never };
    expect(link(rev, { app: "viewer" })).toBe(`~viewer/~efs/v/0x${"cd".repeat(32)}`);
    expect(() => link(rev, { view: "media" })).toThrow(/revision/);
    expect(() => link(rev, { params: [{ key: "x" }] })).toThrow(/revision/);
  });
  it("the parse never depends on what the caller will do with the suggestion (a pure function of the string)", () => {
    const a = parseLink(`@${A1}/cars`, { fold: null });
    const b = parseLink(`@${A1}/cars`, { fold: null });
    expect(a).toEqual(b);
    // The suggestion is not a Lens: it carries no `principals`, so no read takes it as one by accident.
    expect(a.status === "OK" && "principals" in (a.target as object)).toBe(false);
  });
});
