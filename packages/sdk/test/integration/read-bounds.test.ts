// SPDX-License-Identifier: MIT
// Reader calls that pass id arrays stay inside the reader's bounds (an audit after the fileVersions authorHeads bug,
// 2026-12-04). Over a bound the reader refuses the whole call (LIMIT_EXCEEDED on every row, or E_READSET_SHAPE), and
// the SDK used to read that as a bad node, fail over and end UNKNOWN. Checked at real sizes on the fixture:
// - the guard's head snapshots go in calls of at most limits.maxReadSetPositions (128) positions: a tag on 129
//   targets plans, and a hide of 129 entries and 65 moves are answered (refused, the names are not there), never
//   UNKNOWN;
// - topicBroader and topicSynonyms read their other ends' kinds in calls of at most limits.maxReadIds (64): 65
//   statements at one topic (four Lens authors with 16 each, one naming it from below) read PRESENT (synonyms then
//   keep their 16-topic bound);
// - a document that states larger bounds than the reader has gets LIMIT_EXCEEDED (retry never, no failover), never a
//   bad-node verdict;
// - a hand-built Lens over 64 principals is MISUSE in fileVersions, topicSynonyms, topicBroader, openFile, planEditFile,
//   folderNames and fileNames, as everywhere else.
// Accounts 602 to 605 of anvil's public development mnemonic (used by no other test file), funded here.
import { readFileSync } from "node:fs";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { createWriter, memoryJournal } from "../../src/actions/index.ts";
import { createEfs } from "../../src/client.ts";
import type { Address, PrincipalId, RecordId, SubjectId } from "../../src/core/hex.ts";
import { openFile } from "../../src/files/bytes.ts";
import { planEditFile } from "../../src/files/edit.ts";
import { planHideEntries, planMoveEntries } from "../../src/files/entries.ts";
import { folderNames } from "../../src/files/foldernames.ts";
import type { ParentRef } from "../../src/files/folders.ts";
import { fileVersions } from "../../src/files/versions.ts";
import { fileNames } from "../../src/tags/filenames.ts";
import { planTag } from "../../src/tags/plan.ts";
import { planBroader, planSame } from "../../src/tags/statements.ts";
import { topicBroader, topicSynonyms } from "../../src/tags/synonyms.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8"));
// Two endpoints on the one node: a read that fails over shows a failed attempt.
const efs = createEfs({
  rpcs: [fixture.rpcUrl, fixture.rpcUrl.replace("127.0.0.1", "localhost")],
  deployment,
});
const MNEMONIC = "test test test test test test test test test test test junk"; // anvil's public dev mnemonic
const AUTHORS = [602, 603, 604, 605].map((i) => mnemonicToAccount(MNEMONIC, { addressIndex: i }));
const [first] = AUTHORS as [(typeof AUTHORS)[number]];
const stamp = Date.now().toString(36);
const lens = () => efs.lens.from(AUTHORS.map((a) => a.address));
const big = (_k: string, x: unknown) => (typeof x === "bigint" ? `${x}` : x);
const failed = (r: { evidence?: { attempts: readonly { outcome: string }[] } }) =>
  (r.evidence?.attempts ?? []).filter((a) => a.outcome === "FAILED");

type Writer = Awaited<ReturnType<typeof createWriter>>;
const writers: Writer[] = [];
const save = async (w: Writer, planned: Promise<{ status: string }>) => {
  const p = (await planned) as { status: string; parts?: Parameters<Writer["runSequence"]>[0] };
  if (p.status !== "PLANNED" || !p.parts) throw new Error(JSON.stringify(p, big));
  expect((await w.runSequence(p.parts)).state).toBe("COMPLETE");
};

const BROAD = [`rb${stamp}`];
const SAME = [`rs${stamp}`];
beforeAll(async () => {
  for (const a of AUTHORS) {
    await fetch(fixture.rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "anvil_setBalance",
        params: [a.address, "0x56bc75e2d63100000"],
      }),
    });
    writers.push(
      await createWriter(efs, {
        authorizer: { kind: "local", profile: "direct", account: a },
        journal: memoryJournal(),
      }),
    );
  }
  // Each Lens author: 16 BROADER and 16 SAME statements from the topic to topics of their own; the first author also
  // names each topic from below (a 65th other end).
  await Promise.all(
    writers.map(async (w, i) => {
      for (let j = 0; j < 16; j++) {
        await save(w, planBroader(efs, w, { topic: BROAD, broader: [`rb${stamp}a${i}x${j}`] }));
        await save(w, planSame(efs, w, { topic: SAME, other: [`rs${stamp}a${i}x${j}`] }));
      }
      if (i === 0) {
        await save(w, planBroader(efs, w, { topic: [`rb${stamp}below`], broader: BROAD }));
        await save(w, planSame(efs, w, { topic: [`rs${stamp}below`], other: SAME }));
      }
    }),
  );
}, 600_000);

describe("the guard's head snapshots stay inside the read-set's positions", () => {
  it("a tag on 129 targets plans", async () => {
    const targets = Array.from({ length: 129 }, (_, i) => ({
      kind: "address" as const,
      address: `0x${(0x5ead00 + i).toString(16).padStart(40, "0")}` as Address,
    }));
    const r = await planTag(efs, writers[0] as Writer, { topic: [`rt${stamp}`], targets });
    expect(r.status, r.status === "PLANNED" ? "" : JSON.stringify(r, big)).toBe("PLANNED");
  });

  it("a hide of 129 entries and 65 moves are answered, never UNKNOWN", async () => {
    const home: ParentRef = { kind: "home", address: first.address.toLowerCase() as Address };
    const hide = await planHideEntries(efs, writers[0] as Writer, {
      entries: Array.from({ length: 129 }, (_, i) => ({ folder: home, name: `h${i}` })),
    });
    expect(hide.status, JSON.stringify(hide, big)).toBe("REFUSED");
    const move = await planMoveEntries(efs, writers[0] as Writer, {
      moves: Array.from({ length: 65 }, (_, i) => ({
        from: { folder: home, name: `m${i}` },
        to: { name: `m${i}-moved` },
      })),
    });
    expect(move.status, JSON.stringify(move, big)).toBe("REFUSED");
  });
});

describe("topic statements' other ends are read in calls of at most maxReadIds", () => {
  it("topicBroader with 65 other ends", async () => {
    const r = await topicBroader(efs, BROAD, { lens: lens() });
    if (r.status !== "PRESENT") throw new Error(JSON.stringify(r, big));
    expect(r.broader).toHaveLength(64);
    expect(r.narrower).toHaveLength(1);
    expect(failed(r)).toEqual([]);
  });

  it("topicSynonyms with 65 other ends at the first hop", async () => {
    const r = await topicSynonyms(efs, SAME, { lens: lens(), maxHops: 1 });
    if (r.status !== "PRESENT") throw new Error(JSON.stringify(r, big));
    // All 65 ends' kinds are read; the walk then keeps its 16-topic bound (the topic and 15 places), limited.
    expect(r.places).toHaveLength(15);
    expect(r.limited).toBe(true);
    expect(failed(r)).toEqual([]);
  });
});

describe("a document that states larger bounds than the reader has", () => {
  // The SDK then sends a call over the reader's bound: the refusal is a limit, never a bad node.
  const overstated = (limits: Record<string, number>) =>
    createEfs({
      rpcs: [fixture.rpcUrl, fixture.rpcUrl.replace("127.0.0.1", "localhost")],
      deployment: { ...deployment, limits: { ...deployment.limits, ...limits } },
    });

  it("a head-snapshot read over the positions is LIMIT_EXCEEDED, never retried", async () => {
    const o = overstated({ maxReadSetPositions: 256 });
    const targets = Array.from({ length: 129 }, (_, i) => ({
      kind: "address" as const,
      address: `0x${(0x5eae00 + i).toString(16).padStart(40, "0")}` as Address,
    }));
    const r = await planTag(o, writers[0] as Writer, { topic: [`ru${stamp}`], targets });
    expect(r, JSON.stringify(r, big)).toMatchObject({
      status: "UNKNOWN",
      reason: { code: "LIMIT_EXCEEDED", retry: "never", revert: { error: "E_READSET_SHAPE" } },
    });
  });

  it("a records read over maxReadIds is LIMIT_EXCEEDED, on one endpoint", async () => {
    const o = overstated({ maxReadIds: 150 });
    const r = await topicBroader(o, BROAD, { lens: o.lens.from(AUTHORS.map((a) => a.address)) });
    expect(r, JSON.stringify(r, big)).toMatchObject({
      status: "UNKNOWN",
      reason: { code: "LIMIT_EXCEEDED", retry: "never" },
    });
    // The refused read is one failed attempt, and no other endpoint is tried.
    expect(failed(r)).toMatchObject([{ reason: { code: "LIMIT_EXCEEDED" } }]);
    expect(new Set(r.evidence.attempts.map((a) => a.endpoint)).size).toBe(1);
  });
});

describe("a Lens over 64 principals", () => {
  const many = {
    principals: Array.from(
      { length: 65 },
      (_, i) => `0x${(i + 1).toString(16).padStart(64, "0")}` as PrincipalId,
    ),
  };
  it("is MISUSE in fileVersions, topicSynonyms and topicBroader", async () => {
    const file = { kind: "file" as const, subject: `0x${"ab".repeat(32)}` as SubjectId };
    await expect(fileVersions(efs, file, { lens: many })).rejects.toThrow(/at most 64/);
    await expect(topicSynonyms(efs, SAME, { lens: many })).rejects.toThrow(/at most 64/);
    await expect(topicBroader(efs, BROAD, { lens: many })).rejects.toThrow(/at most 64/);
  });

  it("is MISUSE in openFile, planEditFile, folderNames and fileNames", async () => {
    const file = { kind: "file" as const, subject: `0x${"ab".repeat(32)}` as SubjectId };
    const id = `0x${"cd".repeat(32)}` as `0x${string}`;
    await expect(openFile(efs, file, { lens: many })).rejects.toThrow(/at most 64/);
    await expect(
      planEditFile(efs, writers[0] as Writer, {
        file,
        base: { kind: "revision", recordId: id as RecordId },
        content: new Uint8Array([1]),
        lens: many,
      }),
    ).rejects.toThrow(/at most 64/);
    await expect(folderNames(efs, [{ folder: id as RecordId }], { lens: many })).rejects.toThrow(
      /at most 64/,
    );
    await expect(fileNames(efs, [{ file: id }], { lens: many })).rejects.toThrow(/at most 64/);
  });
});
