// SPDX-License-Identifier: MIT
// efs.capabilities says what this client can use on its deployment, from the document, never a hard-coded false for
// a feature that ships (parity gap #4).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createEfs } from "../src/client.ts";

const doc = JSON.parse(
  readFileSync(join(import.meta.dirname, "../fixtures/rpc/deployment.json"), "utf8"),
) as { readers: Record<string, unknown> };
const rpcs = ["http://127.0.0.1:1"];

describe("efs.capabilities", () => {
  it("a document with the topic readers: tags and homes are true; the features the SDK lacks are false", () => {
    expect(createEfs({ rpcs, deployment: doc }).capabilities).toEqual({
      tags: true,
      properties: false,
      lists: false,
      homes: true,
      web3Gateway: false,
    });
  });

  it("a document that names no topic readers has no tags", () => {
    const noTags = structuredClone(doc);
    delete noTags.readers["topicMineReader"];
    delete noTags.readers["topicEveryoneReader"];
    delete noTags.readers["topicLookupReader"];
    const efs = createEfs({ rpcs, deployment: noTags });
    expect(efs.deployment.readers.topicLookup).toBeNull();
    expect(efs.capabilities.tags).toBe(false);
    expect(efs.capabilities.homes).toBe(true);
  });

  it("one topic reader missing is enough: no tags", () => {
    for (const reader of ["topicMineReader", "topicEveryoneReader", "topicLookupReader"]) {
      const partial = structuredClone(doc);
      delete partial.readers[reader];
      expect(createEfs({ rpcs, deployment: partial }).capabilities.tags, reader).toBe(false);
    }
  });
});
