// SPDX-License-Identifier: MIT
// A planner's TOO_LARGE for its part limit carries numbers, not only words (PM, 2026-12-04, from the v1→v2 migration
// prototype): `reason.parts` is the limit (`maxParts`) and the publications needed, exact (`partsNeeded`: the save
// was split, and planning with that limit plans exactly that many) or a floor (`partsNeededAtLeast`: refused from
// the content's size before splitting, never above the real count). Checked on the default limit and a raised one,
// for creating and editing a file, a tag and a topic statement. Account 600 of anvil's public development mnemonic
// (used by no other test file), funded here.
import { readFileSync } from "node:fs";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { createWriter, memoryJournal } from "../../src/actions/index.ts";
import { createEfs } from "../../src/client.ts";
import type { Address, RecordId, SubjectId } from "../../src/core/hex.ts";
import { planEditFile } from "../../src/files/edit.ts";
import { planCreateFile } from "../../src/files/entries.ts";
import type { ParentRef } from "../../src/files/folders.ts";
import { planTag } from "../../src/tags/plan.ts";
import { planLabel } from "../../src/tags/statements.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8"));
const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
const me = mnemonicToAccount("test test test test test test test test test test test junk", {
  addressIndex: 600,
});
const home: ParentRef = { kind: "home", address: me.address.toLowerCase() as Address };
const MAX_BODY = efs.deployment.limits.maxBodyBytesPerPublication;
/** Bytes with no repeated chunk (a repeated one is published once). */
const varied = (n: number) => new Uint8Array(n).map((_, i) => (i * 7 + (i >> 8) * 13 + 3) & 0xff);
const stamp = Date.now().toString(36);

let writer: Awaited<ReturnType<typeof createWriter>>;
let file: SubjectId;
let base: RecordId;
beforeAll(async () => {
  await fetch(fixture.rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "anvil_setBalance",
      params: [me.address, "0x56bc75e2d63100000"],
    }),
  });
  writer = await createWriter(efs, {
    authorizer: { kind: "local", profile: "direct", account: me },
    journal: memoryJournal(),
  });
  const made = await planCreateFile(efs, writer, {
    folder: home,
    name: "small.txt",
    content: new TextEncoder().encode("small\n"),
  });
  if (made.status !== "PLANNED") throw new Error(made.status);
  expect((await writer.runSequence(made.parts)).state).toBe("COMPLETE");
  file = made.review.file.subject;
  base = made.review.revision;
}, 60_000);

const create = (content: Uint8Array, maxParts?: number) =>
  planCreateFile(
    efs,
    writer,
    { folder: home, name: `big-${content.length}-${maxParts}.bin`, content },
    maxParts === undefined ? {} : { maxParts },
  );
const edit = (content: Uint8Array, maxParts?: number) =>
  planEditFile(
    efs,
    writer,
    {
      file: { kind: "file", subject: file },
      base: { kind: "revision", recordId: base },
      content,
      lens: efs.lens.from([me.address]), // the Lens that shows this writer's file
    },
    maxParts === undefined ? {} : { maxParts },
  );

describe("TOO_LARGE says how many parts", () => {
  it("over the default limit's bytes: a floor, refused before splitting, never above the real count", async () => {
    const content = varied(64 * MAX_BODY + 1);
    for (const r of [await create(content), await edit(content)]) {
      expect(r).toMatchObject({
        status: "TOO_LARGE",
        reason: { code: "LIMIT_EXCEEDED", parts: { maxParts: 64, partsNeededAtLeast: 65 } },
      });
      if (r.status === "TOO_LARGE") expect(r.reason.parts).not.toHaveProperty("partsNeeded");
    }
    // The floor is a floor: with room enough, the same file plans at least that many parts.
    const roomy = await create(content, 10_000);
    if (roomy.status !== "PLANNED") throw new Error(roomy.status);
    expect(roomy.parts.length).toBeGreaterThanOrEqual(65);
  }, 120_000);

  it("a raised limit still too low: the exact count, and with that limit it plans exactly that many", async () => {
    const content = varied(2 * MAX_BODY); // passes the byte check for 2; headers, spans and the finish need more
    for (const plan of [create, edit]) {
      const r = await plan(content, 2);
      expect(r).toMatchObject({ status: "TOO_LARGE", reason: { code: "LIMIT_EXCEEDED" } });
      if (r.status !== "TOO_LARGE") return;
      const parts = r.reason.parts;
      if (!parts || !("partsNeeded" in parts)) throw new Error(JSON.stringify(r.reason));
      expect(parts.maxParts).toBe(2);
      expect(parts).not.toHaveProperty("partsNeededAtLeast");
      expect(parts.partsNeeded).toBeGreaterThan(2);
      const fits = await plan(content, parts.partsNeeded);
      if (fits.status !== "PLANNED") throw new Error(fits.status);
      expect(fits.parts).toHaveLength(parts.partsNeeded);
    }
  });

  it("a tag over the limit: the exact count", async () => {
    const targets = Array.from({ length: 24 }, (_, i) => ({
      kind: "address" as const,
      address: `0x${(0x7001a00 + i).toString(16).padStart(40, "0")}` as Address,
    }));
    const input = { topic: [`tl${stamp}`], targets };
    const r = await planTag(efs, writer, input, { txGasCap: 4_500_000n, maxParts: 1 });
    expect(r).toMatchObject({ status: "TOO_LARGE", reason: { parts: { maxParts: 1 } } });
    if (r.status !== "TOO_LARGE" || !r.reason.parts || !("partsNeeded" in r.reason.parts))
      throw new Error(JSON.stringify(r));
    const n = r.reason.parts.partsNeeded;
    expect(n).toBeGreaterThan(1);
    const fits = await planTag(efs, writer, input, { txGasCap: 4_500_000n, maxParts: n });
    if (fits.status !== "PLANNED") throw new Error(fits.status);
    expect(fits.parts).toHaveLength(n);
  });

  it("a topic statement over the limit: the exact count", async () => {
    // A new topic many words deep: each new word is registered, so the label's save takes several parts.
    const topic = Array.from({ length: 24 }, (_, i) => `ts${stamp}w${i}`);
    const input = { topic, lang: "en", text: "deep" };
    const r = await planLabel(efs, writer, input, { txGasCap: 2_000_000n, maxParts: 1 });
    expect(r).toMatchObject({ status: "TOO_LARGE", reason: { parts: { maxParts: 1 } } });
    if (r.status !== "TOO_LARGE" || !r.reason.parts || !("partsNeeded" in r.reason.parts))
      throw new Error(JSON.stringify(r));
    const n = r.reason.parts.partsNeeded;
    const fits = await planLabel(efs, writer, input, { txGasCap: 2_000_000n, maxParts: n });
    if (fits.status !== "PLANNED") throw new Error(fits.status);
    expect(fits.parts).toHaveLength(n);
  });
});
