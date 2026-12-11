// SPDX-License-Identifier: MIT
// openPlaceLink's order (PM ruling 2026-12-11, folder links (c)), with the reads it makes stubbed: a shared-path link
// with no slash reads the listed authors' name, then the sub-path if it has anything under them, then everyone's name,
// then the sub-path as it is. The integration file (everyone-paths) runs the same order on a chain.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createEfs, EVERYONE } from "../src/client.ts";
import type { PrincipalId } from "../src/core/hex.ts";

const calls: string[] = [];
let answers: { listedName: string; listedRows: number; everyoneName: string };
vi.mock("../src/files/folders.ts", async (orig) => {
  const real = (await orig()) as Record<string, unknown>;
  return {
    ...real,
    lookupEntry: async (
      _efs: unknown,
      _e: unknown,
      o: { lens: { principals: string[] } | string[] },
    ) => {
      const principals = Array.isArray(o.lens) ? o.lens : o.lens.principals;
      const everyone = principals.includes("everyone");
      calls.push(everyone ? "everyone-name" : "listed-name");
      const status = everyone ? answers.everyoneName : answers.listedName;
      return {
        kind: "efs.entry",
        status,
        ...(status === "PRESENT" && everyone ? { fromEveryone: true } : {}),
        ...(status === "UNKNOWN"
          ? { reason: { code: "UNFINISHED", retry: "transient", next: {} } }
          : {}),
        evidence: { attempts: [], requests: 0 },
      };
    },
    listFolder: async (_efs: unknown, _p: unknown, o: { lens: { principals: string[] } }) => {
      if (o.lens.principals.includes("everyone"))
        throw new Error("the sub-path check reads the listed authors only");
      calls.push("listed-sub-path");
      return {
        kind: "efs.folderPage",
        status: "PRESENT",
        rows: Array.from({ length: answers.listedRows }, () => ({})),
        evidence: { attempts: [], requests: 0 },
      };
    },
  };
});
const { openPlaceLink } = await import("../src/files/places.ts");

const deployment = JSON.parse(
  readFileSync(join(import.meta.dirname, "../fixtures/rpc/deployment.json"), "utf8"),
) as unknown;
const efs = createEfs({ rpcs: ["http://127.0.0.1:9/"], deployment, timeoutMs: 50 });
const A = `0x${"07".padStart(64, "0")}` as PrincipalId;
const both = {
  kind: "place" as const,
  place: { kind: "path" as const, words: ["photos"] },
  name: { parent: null, name: "photos" },
};

beforeEach(() => {
  calls.length = 0;
});

describe("openPlaceLink: listed name, listed sub-path, everyone's name, then the sub-path", () => {
  it("1. the listed authors' entry at the name answers first", async () => {
    answers = { listedName: "PRESENT", listedRows: 3, everyoneName: "PRESENT" };
    const r = await openPlaceLink(efs, both, { lens: [A, EVERYONE] });
    expect(r).toMatchObject({ status: "ENTRY", by: "name" });
    expect(r).not.toHaveProperty("fromEveryone");
    expect(calls).toEqual(["listed-name"]);
  });

  it("1. a listed author's mask at the name answers (hidden), before the sub-path", async () => {
    answers = { listedName: "MASKED", listedRows: 3, everyoneName: "PRESENT" };
    const r = await openPlaceLink(efs, both, { lens: [A, EVERYONE] });
    expect(r).toMatchObject({ status: "ENTRY", by: "name", entry: { status: "MASKED" } });
    expect(calls).toEqual(["listed-name"]);
  });

  it("2. the sub-path with anything under the listed authors beats everyone's name", async () => {
    answers = { listedName: "ABSENT_PROVEN", listedRows: 1, everyoneName: "PRESENT" };
    const r = await openPlaceLink(efs, both, { lens: [A, EVERYONE] });
    expect(r).toMatchObject({
      status: "PLACE",
      by: "sub-path",
      place: { kind: "path", words: ["photos"] },
    });
    expect(calls).toEqual(["listed-name", "listed-sub-path"]);
  });

  it("3. only then everyone's entry at the name", async () => {
    answers = { listedName: "ABSENT_PROVEN", listedRows: 0, everyoneName: "PRESENT" };
    const r = await openPlaceLink(efs, both, { lens: [A, EVERYONE] });
    expect(r).toMatchObject({ status: "ENTRY", by: "name", fromEveryone: true });
    expect(calls).toEqual(["listed-name", "listed-sub-path", "everyone-name"]);
  });

  it("4. else the sub-path as it is", async () => {
    answers = { listedName: "ABSENT_PROVEN", listedRows: 0, everyoneName: "ABSENT_PROVEN" };
    const r = await openPlaceLink(efs, both, { lens: [A, EVERYONE] });
    expect(r).toMatchObject({ status: "PLACE", by: "sub-path" });
    expect(calls).toEqual(["listed-name", "listed-sub-path", "everyone-name"]);
  });

  it("an UNFINISHED everyone name is UNKNOWN with the lookup (its next goes back as cursor), never the sub-path", async () => {
    answers = { listedName: "ABSENT_PROVEN", listedRows: 0, everyoneName: "UNKNOWN" };
    const r = await openPlaceLink(efs, both, { lens: [A, EVERYONE] });
    expect(r).toMatchObject({ status: "UNKNOWN", reason: { code: "UNFINISHED" } });
  });

  it("without the token: the listed name, the listed sub-path, then the sub-path", async () => {
    answers = { listedName: "ABSENT_PROVEN", listedRows: 0, everyoneName: "PRESENT" };
    const r = await openPlaceLink(efs, both, { lens: [A] });
    expect(r).toMatchObject({ status: "PLACE", by: "sub-path" });
    expect(calls).toEqual(["listed-name", "listed-sub-path"]);
  });

  it("[everyone] alone: everyone's name, then the sub-path", async () => {
    answers = { listedName: "PRESENT", listedRows: 3, everyoneName: "ABSENT_PROVEN" };
    const r = await openPlaceLink(efs, both, { lens: [EVERYONE] });
    expect(r).toMatchObject({ status: "PLACE", by: "sub-path" });
    expect(calls).toEqual(["everyone-name"]);
  });

  it("a link with a trailing slash names the sub-path only: no read", async () => {
    const r = await openPlaceLink(
      efs,
      { kind: "place", place: both.place },
      { lens: [A, EVERYONE] },
    );
    expect(r).toMatchObject({ status: "PLACE", by: "sub-path" });
    expect(calls).toEqual([]);
  });

  it("a name-only link nobody answers is ABSENT_PROVEN by name", async () => {
    answers = { listedName: "ABSENT_PROVEN", listedRows: 0, everyoneName: "ABSENT_PROVEN" };
    const r = await openPlaceLink(efs, { kind: "place", name: both.name }, { lens: [A, EVERYONE] });
    expect(r).toMatchObject({ status: "ABSENT_PROVEN", by: "name" });
    expect(calls).toEqual(["listed-name", "everyone-name"]);
  });
});
