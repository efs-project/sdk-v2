// SPDX-License-Identifier: MIT
import { readFileSync } from "node:fs";
import { expect, inject, it } from "vitest";
import { createEfs } from "../../src/client.ts";
import { indexAbi } from "../../src/generated/abis.ts";
import { recordsOfType } from "../../src/records/index.ts";
import { topicBroader, topicSynonyms } from "../../src/tags/synonyms.ts";
import { lyingEfs } from "./lying.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const doc = JSON.parse(readFileSync(fixture.deployment, "utf8"));
const rpcs = [fixture.rpcUrl];

it("swapping two valid family IDs cannot prove absence for an admitted directory", async () => {
  const honest = createEfs({ rpcs, deployment: doc });
  const type = doc.typeIds["files-directory/1"];
  const page = await recordsOfType(honest, type);
  if (page.status !== "PRESENT") throw new Error(page.status);
  expect(page.rows.length).toBeGreaterThan(0);
  const swapped = structuredClone(doc);
  const families = swapped.index.families as { kind: number; familyId: string }[];
  const unique = families.find((f) => f.kind === 13);
  const reference = families.find((f) => f.kind === 11);
  if (!unique || !reference) throw new Error("missing fixture families");
  [unique.familyId, reference.familyId] = [reference.familyId, unique.familyId];
  const wrong = createEfs({ rpcs, deployment: swapped });
  expect(await wrong.at()).toMatchObject({ status: "VERIFIED", basis: page.basis });
  const result = await recordsOfType(wrong, type);
  expect(result.status).toBe("UNKNOWN");
  expect(result).toMatchObject({ reason: { code: "UNSUPPORTED_PROFILE" }, basis: page.basis });
});

it.each([
  ["SAME", topicSynonyms],
  ["BROADER", topicBroader],
] as const)("%s cannot report a complete list from a different bitmap store", async (_, read) => {
  const honest = createEfs({ rpcs, deployment: doc });
  const wrong = lyingEfs(fixture.rpcUrl, doc, indexAbi, "bitmapStore", () => [doc.ledger]);
  const topic = ["storecheck"];
  expect(await read(honest, topic)).toMatchObject({ status: "PRESENT", complete: true });
  expect(await read(wrong, topic)).toMatchObject({
    status: "UNKNOWN",
    reason: { code: "UNSUPPORTED_PROFILE" },
  });
});
