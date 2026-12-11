// SPDX-License-Identifier: MIT
// A plain `record` tag target (PM review 2026-12-10, section 3): any record by its id, of any Type, filed under its id
// and checked to exist as the other record targets are (proof "record"); and "record" in the one kind vocabulary, the
// read-back kind of a record of a Type that is not a folder, revision or topic.
import { describe, expect, it } from "vitest";
import { checkKinds, VIEW_KINDS } from "../src/core/kinds.ts";
import { thingOf } from "../src/tags/plan.ts";
import { THING_KINDS } from "../src/tags/read.ts";

const ID = `0x${"Ab".repeat(32)}` as const;

describe("the record tag target", () => {
  it("files under the record's id (lowercase) and is proved by a record read, like a topic or a revision", () => {
    expect(thingOf({ kind: "record", id: ID }, "target 0")).toEqual({
      thing: ID.toLowerCase(),
      proof: "record",
    });
    // the same word a topic or a revision with that id gives: one thing, whichever kind named it
    expect(thingOf({ kind: "topic", id: ID }, "t").thing).toBe(ID.toLowerCase());
    expect(thingOf({ kind: "revision", recordId: ID } as never, "t").thing).toBe(ID.toLowerCase());
  });

  it("an id that is not 32 bytes of hex is MISUSE naming the target", () => {
    expect(() => thingOf({ kind: "record", id: "0x1234" } as never, "target 2")).toThrow(
      /target 2: a record id is 32 bytes of hex/,
    );
    expect(() => thingOf({ kind: "record" } as never, "target 0")).toThrow(/MISUSE|a record id/);
  });

  it("an unknown target kind still names every kind it could be", () => {
    expect(() => thingOf({ kind: "app" } as never, "target 1")).toThrow(
      "target 1 is not a file, revision, folder, topic, record or address",
    );
  });

  it("'record' is a kind of the one vocabulary, and a topic row's kind", () => {
    expect(VIEW_KINDS).toContain("record");
    expect(THING_KINDS).toContain("record");
    expect(checkKinds(["record", "other"])).toEqual(["other", "record"]);
  });
});
