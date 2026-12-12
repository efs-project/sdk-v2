// SPDX-License-Identifier: MIT
import { readFileSync } from "node:fs";
import { expect, inject, it } from "vitest";
import { createEfs } from "../../src/client.ts";
import { bitmapStoreAbi, indexAbi, ledgerAbi } from "../../src/generated/abis.ts";
import { recordsOfType } from "../../src/records/index.ts";
import { topicBroader, topicSynonyms } from "../../src/tags/synonyms.ts";
import { lyingEfs, lyingFetch } from "./lying.ts";
import { sel } from "./tamper.ts";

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

const topicReads = [
  ["SAME", topicSynonyms],
  ["BROADER", topicBroader],
] as const;

it.each(topicReads)(
  "%s cannot report a complete list from a different bitmap store",
  async (_, read) => {
    const honest = createEfs({ rpcs, deployment: doc });
    const wrong = lyingEfs(fixture.rpcUrl, doc, indexAbi, "bitmapStore", () => [doc.ledger]);
    const topic = ["storecheck"];
    expect(await read(honest, topic)).toMatchObject({ status: "PRESENT", complete: true });
    expect(await read(wrong, topic)).toMatchObject({
      status: "UNKNOWN",
      reason: { code: "UNSUPPORTED_PROFILE" },
    });
  },
);

for (const [label, read] of topicReads) {
  it.each(["index", "bitmapStore"])(
    `${label} retries a contradictory %s without asking the bad endpoint for scopes`,
    async (name) => {
      const bad = lyingFetch(name === "index" ? ledgerAbi : indexAbi, name, () => [doc.ledger]);
      const scopeReads = [sel(bitmapStoreAbi, "scopeHead"), sel(bitmapStoreAbi, "scopeSlice")];
      const sources: string[] = [];
      const efs = createEfs({
        deployment: doc,
        rpcs: [fixture.rpcUrl, `${fixture.rpcUrl}?second=1`],
        fetch: (url, init) => {
          const second = url.includes("second=1");
          for (const req of [JSON.parse(init.body ?? "null")].flat()) {
            if (req.method === "eth_call" && scopeReads.includes(req.params[0].data?.slice(0, 10)))
              sources.push(second ? "second" : "first");
          }
          return second ? fetch(fixture.rpcUrl, init as RequestInit) : bad(fixture.rpcUrl, init);
        },
      });
      const result = await read(efs, ["storecheck"]);
      expect(result).toMatchObject({ status: "PRESENT", complete: true });
      expect(result.evidence.attempts.slice(-2)).toMatchObject([
        { outcome: "FAILED" },
        { outcome: "OK" },
      ]);
      expect(sources).toContain("second");
      expect(sources).not.toContain("first");
    },
  );
}
