// SPDX-License-Identifier: MIT
// Shared-path links (PM 2026-12-08, behind `paths: true` until James confirms the model): one place kind for root
// paths and address paths. A trailing "/" means a sub-path; otherwise the last segment is read as a name at its
// parent first and, where it can be one, as a sub-path too (the reader decides, name first). Path words are folded;
// names keep their case. With the flag off, nothing changes.
import { describe, expect, it } from "vitest";
import type { Address, PrincipalId, RecordId } from "../src/core/hex.ts";
import { link, type PlaceLink, parseLink } from "../src/names/links.ts";

const A = "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc" as Address;
const KEY = `0x${"0".repeat(24)}${A.slice(2)}` as PrincipalId;
const F = `0x${"0f".repeat(32)}` as RecordId;
const P = { paths: true } as const;

describe("shared-path links (paths: true)", () => {
  it("a trailing / is a sub-path: every segment a folded word, canonical with the /", () => {
    expect(parseLink("Humanode/Projects/", P)).toEqual({
      status: "OK",
      target: { kind: "place", place: { kind: "path", words: ["humanode", "projects"] } },
      canonical: "humanode/projects/",
    });
  });

  it("no trailing /: a name at the parent (case kept) and the sub-path reading, name first", () => {
    expect(parseLink("/Humanode/Projects/README.md", P)).toEqual({
      status: "OK",
      target: {
        kind: "place",
        name: { parent: { kind: "path", words: ["humanode", "projects"] }, name: "README.md" },
        place: { kind: "path", words: ["humanode", "projects", "readme.md"] },
      },
      canonical: "humanode/projects/README.md",
    });
  });

  it("one segment with no /: a name at the root (parent null) or the one-word path", () => {
    expect(parseLink("humanode", P)).toEqual({
      status: "OK",
      target: {
        kind: "place",
        name: { parent: null, name: "humanode" },
        place: { kind: "path", words: ["humanode"] },
      },
      canonical: "humanode",
    });
  });

  it("a last segment that can only be a name has no sub-path reading", () => {
    const r = parseLink("humanode/My File (1).txt", P);
    expect(r).toMatchObject({
      status: "OK",
      target: {
        kind: "place",
        name: { parent: { kind: "path", words: ["humanode"] }, name: "My File (1).txt" },
      },
    });
    expect(r.status === "OK" && "place" in r.target && r.target.place).toBe(false);
    expect(r.status === "OK" && parseLink(r.canonical, P)).toEqual(r);
  });

  it("a name may start or end with a space (contracts 06c8d97): the segment reads as that name first, then as the folded word", () => {
    expect(parseLink("humanode/%20todo", P)).toEqual({
      status: "OK",
      target: {
        kind: "place",
        name: { parent: { kind: "path", words: ["humanode"] }, name: " todo" },
        place: { kind: "path", words: ["humanode", "todo"] },
      },
      canonical: "humanode/%20todo",
    });
    expect(parseLink("humanode/a%20", P)).toMatchObject({
      status: "OK",
      target: { name: { name: "a " }, place: { words: ["humanode", "a"] } },
      canonical: "humanode/a%20",
    });
  });

  it("an address path: the address, then words, then the last segment as a name first", () => {
    expect(parseLink(`0X${A.slice(2).toUpperCase()}/Notes/todo.md`, P)).toEqual({
      status: "OK",
      target: {
        kind: "place",
        name: { parent: { kind: "address", address: A, words: ["notes"] }, name: "todo.md" },
        place: { kind: "address", address: A, words: ["notes", "todo.md"] },
      },
      canonical: `${A}/notes/todo.md`,
    });
    // The address alone is a place, never a name; its canonical form ends with / like every place-only link.
    for (const input of [A, `${A}/`])
      expect(parseLink(input, P)).toEqual({
        status: "OK",
        target: { kind: "place", place: { kind: "address", address: A, words: [] } },
        canonical: `${A}/`,
      });
  });

  it("carries the Lens (?lenses=, ?lens= read too) on a place link", () => {
    expect(parseLink(`humanode/?lens=${A}`, P)).toEqual({
      status: "OK",
      target: {
        kind: "place",
        place: { kind: "path", words: ["humanode"] },
        suggested: { from: "link", lens: { sender: [KEY] } },
      },
      canonical: `@${A}/humanode/`,
    });
    expect(parseLink("humanode/?Lens=1", P)).toEqual({
      status: "INVALID",
      rule: "unsupported-parameter",
    });
  });

  it("refuses: a path word that breaks a word rule, a sub-path that isn't a word, a last segment that is neither", () => {
    expect(parseLink("a(b)/x", P)).toMatchObject({
      status: "INVALID",
      rule: "bad-word",
      segment: 0,
      detail: "forbidden-ascii",
    });
    expect(parseLink("humanode/a(b)/", P)).toMatchObject({
      status: "INVALID",
      rule: "bad-word",
      segment: 1,
    });
    // A final dot breaks the word rules but not the name rules (contracts 06c8d97): a name reading only, and the
    // canonical link writes the dot %2E, so a chat app that trims a full stop after a link changes nothing.
    for (const input of ["humanode/notes.", "humanode/notes%2E", "humanode/notes%2e"])
      expect(parseLink(input, P)).toEqual({
        status: "OK",
        target: {
          kind: "place",
          name: { parent: { kind: "path", words: ["humanode"] }, name: "notes." },
        },
        canonical: "humanode/notes%2E",
      });
    expect(parseLink("humanode/..", P)).toEqual({
      status: "INVALID",
      rule: "bad-name",
      segment: 1,
      detail: "dot-segment",
    });
    expect(parseLink("humanode//x", P)).toEqual({ status: "INVALID", rule: "empty-segment" });
  });

  it("system links are unchanged under the flag: objects, revisions and folder path links still parse", () => {
    expect(parseLink(`~efs/o/${F}`, P)).toMatchObject({ status: "OK", target: { kind: "object" } });
    expect(parseLink(`~efs/o/${F}/Notes`, P)).toMatchObject({
      status: "OK",
      target: { kind: "path", folder: F, names: ["Notes"] },
    });
    expect(parseLink(`~efs/v/${F}`, P)).toMatchObject({
      status: "OK",
      target: { kind: "revision" },
    });
    expect(parseLink("~efs/app/x", P)).toMatchObject({ status: "INVALID", rule: "reserved-kind" });
  });

  it("needs a fold: the place words are folded words", () => {
    expect(() => parseLink("humanode/", { paths: true, fold: null })).toThrow(/fold/);
  });

  it("with the flag off, a bare word is still a topic and an address a home", () => {
    expect(parseLink("humanode/")).toMatchObject({ status: "OK", target: { kind: "topic" } });
    expect(parseLink(`${A}/notes`)).toMatchObject({ status: "OK", target: { kind: "home" } });
  });
});

describe("link() for a place", () => {
  const build = (t: Omit<PlaceLink, "kind">) => link({ kind: "place", ...t });

  it("writes a sub-path with its trailing / and a name at its parent without one", () => {
    expect(build({ place: { kind: "path", words: ["humanode", "projects"] } })).toBe(
      "humanode/projects/",
    );
    expect(
      build({ name: { parent: { kind: "path", words: ["humanode"] }, name: "My File (1).txt" } }),
    ).toBe("humanode/My%20File%20%281%29.txt");
    expect(build({ name: { parent: null, name: "README.md" } })).toBe("README.md");
    expect(build({ place: { kind: "address", address: A, words: [] } })).toBe(`${A}/`);
    expect(
      build({
        name: { parent: { kind: "address", address: A, words: ["notes"] }, name: "todo.md" },
        suggested: { from: "link", lens: { sender: [KEY] } },
      }),
    ).toBe(`@${A}/${A}/notes/todo.md`);
  });

  it("the name goes first when both readings are given (the reader looks it up first)", () => {
    expect(
      build({
        name: { parent: { kind: "path", words: ["humanode"] }, name: "README.md" },
        place: { kind: "path", words: ["humanode", "readme.md"] },
      }),
    ).toBe("humanode/README.md");
  });

  it("round-trips every canonical form", () => {
    for (const s of [
      "humanode/",
      "humanode/projects/README.md",
      "README.md",
      `${A}/`,
      `${A}/notes/todo.md`,
      `@${A}/humanode/`,
    ]) {
      const r = parseLink(s, P);
      expect(r.status === "OK" && r.canonical).toBe(s);
      expect(r.status === "OK" && link(r.target)).toBe(s);
    }
  });

  it("refuses: unfolded or bad words, a bad name, a path with no words, neither reading", () => {
    expect(() => build({ place: { kind: "path", words: ["Humanode"] } })).toThrow(/word 0/);
    expect(() => build({ place: { kind: "path", words: [] } })).toThrow(/at least one word/);
    expect(() =>
      build({ name: { parent: { kind: "path", words: ["humanode"] }, name: "a/b" } }),
    ).toThrow(/name/);
    expect(() =>
      build({ place: { kind: "address", address: "0x12" as Address, words: [] } }),
    ).toThrow(/address/);
    expect(() => build({})).toThrow(/place or a name/);
  });
});
