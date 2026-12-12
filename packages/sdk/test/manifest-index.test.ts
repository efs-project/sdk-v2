// SPDX-License-Identifier: MIT
// The deployment's index families: the backlink family (kind 5 over the TARGET universe) is read from the document,
// and a document that names none gives null, so a count that can't be read is never reported as zero.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createEfs } from "../src/client.ts";

const raw = JSON.parse(
  readFileSync(join(import.meta.dirname, "../fixtures/rpc/deployment.json"), "utf8"),
) as {
  index: { families: { kind: number; universe: number; familyId: string; store?: string }[] };
};

describe("deployment index families", () => {
  const indexOf = (deployment: unknown) =>
    createEfs({ rpcs: ["http://127.0.0.1:9/"], deployment }).deployment.index;
  describe.each([
    [5, "backlinkFamily"],
    [10, "scopeFamily"],
    [11, "referenceFamily"],
    [13, "uniqueByTypeFamily"],
    [15, "digestFamily"],
    [22, "headAuthorsFamily"],
  ] as const)("kind %i: %s", (kind, key) => {
    it.each(["missing", "custom", "wrong universe", "duplicate", "conflict", "reused ID"])(
      "withholds only this list for a %s mapping",
      (problem) => {
        const d = structuredClone(raw);
        const rows = d.index.families;
        const row = rows.find((f) => f.kind === kind);
        if (!row) throw new Error("missing fixture family");
        const honest = indexOf(raw);
        expect(honest[key]).toBe(row.familyId.toLowerCase());
        const custom = `0x${"ab".repeat(32)}`;
        if (problem === "missing") d.index.families = rows.filter((f) => f !== row);
        if (problem === "custom") row.familyId = custom;
        if (problem === "wrong universe") row.universe = 99;
        if (problem === "duplicate") rows.push({ ...row });
        if (problem === "conflict") rows.push({ ...row, familyId: custom });
        if (problem === "reused ID")
          rows.push({ ...row, kind: 99, familyId: `0x${row.familyId.slice(2).toUpperCase()}` });
        expect(indexOf(d)).toEqual({ ...honest, [key]: null });
      },
    );
  });

  it.each([undefined, "0x1234", `0x${"ab".repeat(20)}`])(
    "withholds scope when the family has no matching bitmap store (%s)",
    (store) => {
      const d = structuredClone(raw);
      const row = d.index.families.find((f) => f.kind === 10);
      if (!row) throw new Error("missing scope family");
      if (store === undefined) delete row.store;
      else row.store = store;
      expect(indexOf(d).scopeFamily).toBeNull();
    },
  );

  it("checks all families against one snapshot even when the array is supplied by a getter", () => {
    const d = structuredClone(raw);
    const initial = d.index.families.filter((f) => f.kind !== 13);
    let first = true;
    Object.defineProperty(d.index, "families", {
      get() {
        if (!first) return raw.index.families;
        first = false;
        return initial;
      },
    });
    expect(indexOf(d).uniqueByTypeFamily).toBeNull();
  });

  it("names the backlink family from the document", () => {
    const efs = createEfs({ rpcs: ["http://127.0.0.1:9/"], deployment: raw });
    const want = raw.index.families
      .find((f) => f.kind === 5 && f.universe === 4)
      ?.familyId.toLowerCase();
    expect(want).toMatch(/^0x[0-9a-f]{64}$/);
    expect(efs.deployment.index.backlinkFamily).toBe(want);
  });

  it("is null when the document names no backlink family", () => {
    const doc = structuredClone(raw);
    doc.index.families = doc.index.families.filter((f) => f.kind !== 5);
    expect(
      createEfs({ rpcs: ["http://127.0.0.1:9/"], deployment: doc }).deployment.index.backlinkFamily,
    ).toBeNull();
  });
});

describe("deployment kernel floor", () => {
  const doc = raw as unknown as {
    index: { workModel?: Record<string, number> };
    limits: Record<string, number>;
    typeIds: Record<string, string>;
  };
  it("reads the work model and the floor limits, every field, to check against the gas model", () => {
    const f = createEfs({ rpcs: ["http://127.0.0.1:9/"], deployment: raw }).deployment.kernelFloor;
    expect(f?.workModel).toEqual(doc.index.workModel);
    expect(f).toMatchObject({
      floorFreshGas: doc.limits["floorFreshGas"],
      floorRewriteGas: doc.limits["floorRewriteGas"],
      kernelTail: doc.limits["kernelTail"],
    });
  });

  it("is null when the document records no work model, and a malformed one is refused", () => {
    const none = structuredClone(doc);
    delete none.index.workModel;
    expect(
      createEfs({ rpcs: ["http://127.0.0.1:9/"], deployment: none }).deployment.kernelFloor,
    ).toBeNull();
    const bad = structuredClone(doc);
    (bad.index.workModel as Record<string, unknown>)["computeBase"] = "lots";
    expect(() => createEfs({ rpcs: ["http://127.0.0.1:9/"], deployment: bad })).toThrow(
      /index.workModel.computeBase/,
    );
  });
});

describe("deployment pins", () => {
  it("refuses a contract it would read through when the document gives no code hash for it", () => {
    const doc = raw as unknown as {
      readers: Record<string, Record<string, unknown>>;
      index: { reads?: Record<string, unknown>; runtimeCodehash?: string };
    };
    const noLookupHash = structuredClone(doc);
    delete noLookupHash.readers["topicLookupReader"]?.["runtimeCodehash"];
    expect(() => createEfs({ rpcs: ["http://127.0.0.1:9/"], deployment: noLookupHash })).toThrow(
      /topicLookupReader names an address without its runtimeCodehash/,
    );
    const noReadsHash = structuredClone(doc);
    delete noReadsHash.index.reads?.["runtimeCodehash"];
    expect(() => createEfs({ rpcs: ["http://127.0.0.1:9/"], deployment: noReadsHash })).toThrow(
      /index.reads names an address without its runtimeCodehash/,
    );
    const noIndexHash = structuredClone(doc);
    delete noIndexHash.index.runtimeCodehash;
    expect(() => createEfs({ rpcs: ["http://127.0.0.1:9/"], deployment: noIndexHash })).toThrow(
      /index names an address without its runtimeCodehash/,
    );
  });
});
