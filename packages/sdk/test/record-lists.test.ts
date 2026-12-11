// SPDX-License-Identifier: MIT
// Record lists without a chain: the page ranges (newest and oldest first), the slices a long page is cut into, the
// listing's id, the cursor checks, MISUSE before any request, and the two families read from the deployment document.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { FetchLike } from "../src/chain/rpc.ts";
import { createEfs } from "../src/client.ts";
import { EfsFault } from "../src/core/errors.ts";
import type { Hex } from "../src/core/hex.ts";
import { FAMILIES } from "../src/generated/domains.ts";
import {
  checkRecordListCursor,
  RECORD_LIST_PAGE_MAX,
  type RecordListCursor,
  recordListQuery,
  recordListRange,
  recordsOfType,
  recordsReferencing,
  sliceCalls,
} from "../src/records/lists.ts";

const raw = JSON.parse(
  readFileSync(join(import.meta.dirname, "../fixtures/rpc/deployment.json"), "utf8"),
) as { index: { families: { kind: number; universe: number; familyId: string }[] } };
let requests = 0;
const fetch: FetchLike = async () => {
  requests += 1;
  throw new Error("no request expected");
};
const efs = createEfs({ rpcs: ["http://127.0.0.1:9/"], deployment: raw, fetch });
const T = `0x${"ab".repeat(32)}` as Hex;
const X = `0x${"cd".repeat(32)}` as Hex;
const REALM = `0x${"11".repeat(32)}` as Hex;

describe("recordListRange", () => {
  it("newest first: the entries below `at`, ending at position 0", () => {
    expect(recordListRange("newest", 5, 5, 2)).toEqual({
      from: 3,
      n: 2,
      nextAt: 3,
      finished: false,
    });
    expect(recordListRange("newest", 5, 3, 2)).toEqual({
      from: 1,
      n: 2,
      nextAt: 1,
      finished: false,
    });
    expect(recordListRange("newest", 5, 1, 2)).toEqual({
      from: 0,
      n: 1,
      nextAt: 0,
      finished: true,
    });
    expect(recordListRange("newest", 4, 2, 2)).toEqual({
      from: 0,
      n: 2,
      nextAt: 0,
      finished: true,
    });
  });
  it("oldest first: the entries from `at`, ending at the origin's length (never a later append)", () => {
    expect(recordListRange("oldest", 5, 0, 2)).toEqual({
      from: 0,
      n: 2,
      nextAt: 2,
      finished: false,
    });
    expect(recordListRange("oldest", 5, 4, 2)).toEqual({
      from: 4,
      n: 1,
      nextAt: 5,
      finished: true,
    });
    expect(recordListRange("oldest", 4, 2, 2)).toEqual({
      from: 2,
      n: 2,
      nextAt: 4,
      finished: true,
    });
  });
  it("a page larger than the list reads it all, in one page", () => {
    expect(recordListRange("newest", 3, 3, 50)).toEqual({
      from: 0,
      n: 3,
      nextAt: 0,
      finished: true,
    });
    expect(recordListRange("oldest", 3, 0, 50)).toEqual({
      from: 0,
      n: 3,
      nextAt: 3,
      finished: true,
    });
  });
});

describe("sliceCalls", () => {
  it("cuts a range into slices of at most `max`, covering it exactly", () => {
    expect(sliceCalls(10, 5, 2)).toEqual([
      [10, 2],
      [12, 2],
      [14, 1],
    ]);
    expect(sliceCalls(0, 4, 2)).toEqual([
      [0, 2],
      [2, 2],
    ]);
    expect(sliceCalls(7, 0, 2)).toEqual([]);
    expect(sliceCalls(0, 65_535)).toHaveLength(32);
  });
});

describe("recordListQuery", () => {
  const ref = { kind: "reference" as const, type: T, slot: 0, target: X };
  it("names one list on one chain and Realm, whatever the hex case", () => {
    const q = recordListQuery(1, REALM, ref);
    expect(
      recordListQuery(1, REALM, { ...ref, type: T.toUpperCase().replace("0X", "0x") as Hex }),
    ).toBe(q);
    for (const other of [
      recordListQuery(2, REALM, ref),
      recordListQuery(1, `0x${"22".repeat(32)}`, ref),
      recordListQuery(1, REALM, { ...ref, slot: 1 }),
      recordListQuery(1, REALM, { ...ref, target: T }),
      recordListQuery(1, REALM, { ...ref, type: X }),
      recordListQuery(1, REALM, { kind: "type", type: T }),
    ])
      expect(other).not.toBe(q);
  });
});

describe("checkRecordListCursor", () => {
  const query = recordListQuery(1, REALM, { kind: "type", type: T });
  const good: RecordListCursor = {
    kind: "efs.recordListCursor",
    v: 1,
    query,
    order: "newest",
    at: 3,
    count: 5,
    last: "42",
    coverage: "complete",
  };
  it("accepts its own cursor and gives back the last entry", () => {
    expect(checkRecordListCursor(good, query, "newest")).toEqual({ last: 42n });
  });
  it("refuses a cursor of another listing, order or version", () => {
    expect(() => checkRecordListCursor(good, X, "newest")).toThrow(/another listing/);
    expect(() => checkRecordListCursor(good, query, "oldest")).toThrow(/its own order/);
    expect(() => checkRecordListCursor({ ...good, v: 2 as 1 }, query, "newest")).toThrow(
      /another listing/,
    );
    expect(() =>
      checkRecordListCursor({ ...good, kind: "x" } as unknown as RecordListCursor, query, "newest"),
    ).toThrow(/another listing/);
  });
  it("refuses an altered cursor", () => {
    for (const bad of [
      { at: 6 },
      { at: -1 },
      { at: 1.5 },
      { count: -1 },
      { last: "-1" },
      { last: "01" },
      { last: "x" },
      { last: (1n << 64n).toString() },
      { coverage: "COMPLETE" },
    ])
      expect(() =>
        checkRecordListCursor({ ...good, ...bad } as RecordListCursor, query, "newest"),
      ).toThrow(EfsFault);
  });
});

describe("MISUSE before any request", () => {
  it("refuses a bad type, target, slot, limit, order or cursor", async () => {
    requests = 0;
    const cases: (() => Promise<unknown>)[] = [
      () => recordsOfType(efs, "0x12" as Hex),
      () => recordsReferencing(efs, { type: T, slot: 0, target: "0x12" as Hex }),
      () => recordsReferencing(efs, { type: "nope" as Hex, slot: 0, target: X }),
      () => recordsReferencing(efs, { type: T, slot: 256, target: X }),
      () => recordsReferencing(efs, { type: T, slot: -1, target: X }),
      () => recordsReferencing(efs, { type: T, slot: 0.5, target: X }),
      () => recordsOfType(efs, T, { limit: 0 }),
      () => recordsOfType(efs, T, { limit: RECORD_LIST_PAGE_MAX + 1 }),
      () => recordsOfType(efs, T, { limit: 2.5 }),
      () => recordsOfType(efs, T, { order: "sideways" as "newest" }),
      () =>
        recordsOfType(efs, T, {
          cursor: {
            kind: "efs.recordListCursor",
            v: 1,
            query: recordListQuery(efs.deployment.chainId, efs.deployment.realmId, {
              kind: "type",
              type: X,
            }),
            order: "newest",
            at: 1,
            count: 2,
            last: "9",
            coverage: "complete",
          },
        }),
    ];
    for (const run of cases) {
      let thrown: unknown;
      try {
        await run();
      } catch (e) {
        thrown = e;
      }
      expect(thrown, run.toString()).toBeInstanceOf(EfsFault);
      expect((thrown as EfsFault).code).toBe("MISUSE");
    }
    expect(requests).toBe(0);
  });
});

describe("the record-list families from the deployment document", () => {
  it("names the reference (kind 11) and unique-by-type (kind 13) families, as Keys.familyId", () => {
    expect(efs.deployment.index.referenceFamily).toBe(FAMILIES["reference-position"]);
    expect(efs.deployment.index.uniqueByTypeFamily).toBe(FAMILIES["unique-by-type"]);
  });
  it("is null when the document names neither", () => {
    const doc = structuredClone(raw);
    doc.index.families = doc.index.families.filter((f) => f.kind !== 11 && f.kind !== 13);
    const blind = createEfs({ rpcs: ["http://127.0.0.1:9/"], deployment: doc });
    expect(blind.deployment.index.referenceFamily).toBeNull();
    expect(blind.deployment.index.uniqueByTypeFamily).toBeNull();
  });
});
