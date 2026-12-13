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
const basis = {
  chainId: 1,
  blockHash: "0x01",
  blockNumber: 1n,
  executionSet: "0x00",
  admissions: 2n,
  endpoint: "test",
};
let answers: {
  listedName: string;
  listedRows: number;
  everyoneName: string;
  /** Step 2 pages that show nothing but go on (hidden rows only), forever. */
  endless?: boolean;
  mark?: boolean | "UNKNOWN";
};
const listCursors: unknown[] = [];
vi.mock("../src/files/everyone.ts", async (orig) => ({
  ...((await orig()) as object),
  pinAt: async () => ({ ok: true, basis }),
}));
vi.mock("../src/files/folders.ts", async (orig) => {
  const real = (await orig()) as Record<string, unknown>;
  const lookupEntry = async (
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
      basis,
      status,
      ...(status === "PRESENT" && everyone ? { fromEveryone: true } : {}),
      ...(status === "UNKNOWN"
        ? { reason: { code: "UNFINISHED", retry: "transient", next: {} } }
        : {}),
      evidence: { attempts: [], requests: 0 },
    };
  };
  return {
    ...real,
    lookupEntry,
    lookupEntryPinned: lookupEntry,
    listedChildMark: async () => {
      calls.push("listed-mark");
      return answers.mark === "UNKNOWN"
        ? { ok: false, reason: { code: "RPC_ERROR" }, attempts: [] }
        : { ok: true, value: answers.mark };
    },
    listFolderOnce: async (
      _efs: unknown,
      _p: unknown,
      o: { lens: { principals: string[] }; cursor?: unknown; limit: number },
      at: { out: { vouched: boolean; scan?: unknown } },
    ) => {
      if (o.lens.principals.includes("everyone"))
        throw new Error("the sub-path check reads the listed authors only");
      calls.push("listed-sub-path");
      listCursors.push(o.cursor);
      at.out.vouched = true;
      at.out.scan = { scanned: String(listCursors.length), selected: "0", rawTotal: "100" };
      if (answers.endless)
        return {
          kind: "efs.folderPage",
          status: "PRESENT",
          rows: [],
          next: {
            v: 1,
            query: "0x",
            continuation: `0x${listCursors.length.toString(16).padStart(2, "0")}`,
          },
          evidence: { attempts: [], requests: 0 },
        };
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
  listCursors.length = 0;
});

describe("openPlaceLink: listed name, listed sub-path, everyone's name, then the sub-path", () => {
  it("1. the listed authors' entry at the name answers first", async () => {
    answers = { listedName: "PRESENT", listedRows: 3, everyoneName: "PRESENT" };
    const r = await openPlaceLink(efs, both, { lens: [A, EVERYONE] });
    expect(r).toMatchObject({ status: "ENTRY", by: "name" });
    expect(r).not.toHaveProperty("fromEveryone");
    expect(calls).toEqual(["listed-name"]);
  });

  it("ruling b: a listed author's mask hides the name's entry, not the place: the sub-path with listed rows opens", async () => {
    answers = { listedName: "MASKED", listedRows: 3, everyoneName: "PRESENT" };
    const r = await openPlaceLink(efs, both, { lens: [A, EVERYONE] });
    expect(r).toMatchObject({ status: "PLACE", by: "sub-path" });
    expect(calls).toEqual(["listed-name", "listed-mark", "listed-sub-path"]);
  });

  it("ruling b: a listed mask with nothing under the sub-path answers the mask, never everyone's name or step 4", async () => {
    answers = { listedName: "MASKED", listedRows: 0, everyoneName: "PRESENT" };
    const r = await openPlaceLink(efs, both, { lens: [A, EVERYONE] });
    expect(r).toMatchObject({ status: "ENTRY", by: "name", entry: { status: "MASKED" } });
    expect(calls).toEqual(["listed-name", "listed-mark", "listed-sub-path"]);
    // A name-only link: the mask, with no sub-path to try.
    calls.length = 0;
    const nameOnly = { kind: "place" as const, name: both.name };
    const m = await openPlaceLink(efs, nameOnly, { lens: [A, EVERYONE] });
    expect(m).toMatchObject({ status: "ENTRY", entry: { status: "MASKED" } });
    expect(calls).toEqual(["listed-name"]);
  });

  it("step 2 reads at most the budget's rows a call: past it, UNFINISHED with a sealed cursor that reads on", async () => {
    answers = {
      listedName: "ABSENT_PROVEN",
      listedRows: 0,
      everyoneName: "PRESENT",
      endless: true,
    };
    const r = (await openPlaceLink(efs, both, { lens: [A, EVERYONE], budget: 128 })) as unknown as {
      status: string;
      reason: { code: string; next: { kind: string; list: unknown } };
    };
    expect(r).toMatchObject({ status: "UNKNOWN", reason: { code: "UNFINISHED" } });
    expect(calls).toEqual(["listed-name", "listed-mark", "listed-sub-path", "listed-sub-path"]);
    expect(r.reason.next.kind).toBe("efs.placeCursor");
    calls.length = 0;
    listCursors.length = 0;
    await openPlaceLink(efs, both, {
      lens: [A, EVERYONE],
      budget: 64,
      cursor: r.reason.next as never,
    });
    expect(listCursors[0]).toEqual(r.reason.next.list); // step 2 reads on from where it stopped
    // Changed, it is refused before any read.
    calls.length = 0;
    const forged = { ...r.reason.next, list: { v: 1, query: "0x", continuation: "0xff" } };
    const f = await openPlaceLink(efs, both, { lens: [A, EVERYONE], cursor: forged as never });
    expect(f).toMatchObject({ status: "UNKNOWN", reason: { code: "CURSOR_REFUSED" } });
    expect(calls).toEqual([]);
  });

  it("without the token a budget is ignored: step 2 keeps the default bound (16 pages)", async () => {
    answers = {
      listedName: "ABSENT_PROVEN",
      listedRows: 0,
      everyoneName: "PRESENT",
      endless: true,
    };
    const r = await openPlaceLink(efs, both, { lens: [A], budget: 64 });
    expect(r).toMatchObject({ status: "UNKNOWN", reason: { code: "UNFINISHED" } });
    expect(calls.filter((c) => c === "listed-sub-path")).toHaveLength(16);
  });

  it("2. the sub-path with anything under the listed authors beats everyone's name", async () => {
    answers = { listedName: "ABSENT_PROVEN", listedRows: 1, everyoneName: "PRESENT" };
    const r = await openPlaceLink(efs, both, { lens: [A, EVERYONE] });
    expect(r).toMatchObject({
      status: "PLACE",
      by: "sub-path",
      place: { kind: "path", words: ["photos"] },
    });
    expect(calls).toEqual(["listed-name", "listed-mark", "listed-sub-path"]);
  });

  it("3. only then everyone's entry at the name", async () => {
    answers = { listedName: "ABSENT_PROVEN", listedRows: 0, everyoneName: "PRESENT" };
    const r = await openPlaceLink(efs, both, { lens: [A, EVERYONE] });
    expect(r).toMatchObject({ status: "ENTRY", by: "name", fromEveryone: true });
    expect(calls).toEqual(["listed-name", "listed-mark", "listed-sub-path", "everyone-name"]);
  });

  it("4. else the sub-path as it is", async () => {
    answers = { listedName: "ABSENT_PROVEN", listedRows: 0, everyoneName: "ABSENT_PROVEN" };
    const r = await openPlaceLink(efs, both, { lens: [A, EVERYONE] });
    expect(r).toMatchObject({ status: "PLACE", by: "sub-path" });
    expect(calls).toEqual(["listed-name", "listed-mark", "listed-sub-path", "everyone-name"]);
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
    expect(calls).toEqual(["listed-name", "listed-mark", "listed-sub-path"]);
  });

  it("a name mask does not override a positive child mark", async () => {
    answers = { listedName: "MASKED", listedRows: 0, everyoneName: "PRESENT", mark: true };
    expect(await openPlaceLink(efs, both, { lens: [A, EVERYONE] })).toMatchObject({
      status: "PLACE",
    });
    expect(calls).toEqual(["listed-name", "listed-mark"]);
  });

  it("an unavailable mark check never promotes an outsider", async () => {
    answers = {
      listedName: "ABSENT_PROVEN",
      listedRows: 0,
      everyoneName: "PRESENT",
      mark: "UNKNOWN",
    };
    expect(await openPlaceLink(efs, both, { lens: [A, EVERYONE] })).toMatchObject({
      status: "UNKNOWN",
      reason: { code: "RPC_ERROR" },
    });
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
