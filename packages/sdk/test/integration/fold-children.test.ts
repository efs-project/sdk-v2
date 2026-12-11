// SPDX-License-Identifier: MIT
// The ruled word fold, switched on (the next release's fold data injected as generated WORD_FOLD_DATA, as in
// test/fold-flipped.test.ts), reading words FROM THE CHAIN: topicChildren's `fold` filter folds every child word it
// reads. Under an all-ASCII place nothing is readied for the place itself. A child word the chain holds is one its word
// grammar admits, and such a word is its own fold before the data loads (the cold fold, PM 2026-12-11): so the read
// never needs the data, never fails with FOLD_NOT_LOADED (review D1), and a chunk that would not load can't make it
// UNKNOWN. (The mid-read load itself is still held by fold-flipped.test.ts, for typed words that need it.)
// One account of anvil's public development mnemonic (index 870, used by no other test file), funded here.
import { readFileSync } from "node:fs";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, inject, it, vi } from "vitest";
import { createWriter, memoryJournal } from "../../src/actions/index.ts";
import { createEfs } from "../../src/client.ts";
import type { Hex, RecordId } from "../../src/core/hex.ts";
import { planCreateFile, planCreateFolder } from "../../src/files/entries.ts";
import type { FolderRef } from "../../src/files/folders.ts";
import { planTag } from "../../src/tags/plan.ts";

const failing = vi.hoisted(() => ({ loads: 0 }));
vi.mock("../../src/generated/inputs.ts", async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>();
  const { FOLD_DATA_SHA256, ruledSource } = await import("../fold-data.ts");
  const source = ruledSource();
  return {
    ...original,
    WORD_FOLD_DATA: {
      path: "test/vectors/fold.json",
      sha256: FOLD_DATA_SHA256,
      load: async () => {
        if (failing.loads > 0) {
          failing.loads--;
          throw new TypeError("Failed to fetch dynamically imported module");
        }
        return source();
      },
    },
  };
});

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8")) as {
  root: { directoryRecordId: RecordId };
};
const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
const root: FolderRef = { kind: "folder", directory: deployment.root.directoryRecordId };
const account = mnemonicToAccount("test test test test test test test test test test test junk", {
  addressIndex: 870,
});
const PLACE = ["foldkids"]; // all ASCII: nothing to ready for the place itself
const CHILD = "école";

const rpc = (method: string, params: unknown[]) =>
  fetch(fixture.rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });

beforeAll(async () => {
  await rpc("anvil_setBalance", [account.address, "0x56bc75e2d63100000"]);
  const w = await createWriter(efs, {
    authorizer: { kind: "local", profile: "direct", account },
    journal: memoryJournal(),
  });
  const run = async (planned: Promise<unknown>) => {
    const p = (await planned) as {
      status: string;
      parts?: unknown[];
      review?: Record<string, unknown>;
    };
    if (p.status !== "PLANNED") throw new Error(`not planned: ${p.status}`);
    expect((await w.runSequence(p.parts as never)).state).toBe("COMPLETE");
    return p.review as Record<string, unknown>;
  };
  const folder = (await run(planCreateFolder(efs, w, { folder: root, name: "fold-children" })))[
    "created"
  ] as FolderRef;
  const file = (
    await run(
      planCreateFile(efs, w, { folder, name: "a.txt", content: new TextEncoder().encode("a") }),
    )
  )["file"] as { kind: "file"; subject: Hex };
  // This module graph's fold loads here (planTag readies it for the typed word).
  await run(planTag(efs, w, { topic: [...PLACE, CHILD], targets: [file] }));
});

/** A fresh module graph: a fresh fold switch with nothing loaded. */
async function fresh() {
  vi.resetModules();
  const fold = await import("../../src/names/fold.ts");
  const { topicChildren } = await import("../../src/tags/read.ts");
  const client = await import("../../src/client.ts");
  return { fold, topicChildren, efs: client.createEfs({ rpcs: [fixture.rpcUrl], deployment }) };
}

describe("topicChildren folds the words it reads (switched on)", () => {
  it("a non-ASCII child under an all-ASCII place is its own fold, cold: nothing loads", async () => {
    const { fold, topicChildren, efs: e } = await fresh();
    expect(fold.wordFoldLoaded()).toBe(false);
    const page = await topicChildren(e, PLACE, { fold: fold.foldWord });
    expect(page).toMatchObject({ status: "PRESENT" });
    expect((page as { notOwnFold?: number }).notOwnFold ?? 0).toBe(0);
    expect(page.status === "PRESENT" && page.rows.map((r) => r.word)).toEqual([CHILD]);
    expect(fold.wordFoldLoaded()).toBe(false);
  });

  it("without the filter nothing is folded, so nothing loads", async () => {
    const { fold, topicChildren, efs: e } = await fresh();
    const page = await topicChildren(e, PLACE);
    expect(page.status === "PRESENT" && page.rows.map((r) => r.word)).toEqual([CHILD]);
    expect(fold.wordFoldLoaded()).toBe(false);
  });

  it("a chunk that would not load can't make the read UNKNOWN: it is never asked for", async () => {
    const { fold, topicChildren, efs: e } = await fresh();
    failing.loads = 1;
    try {
      const page = await topicChildren(e, PLACE, { fold: fold.foldWord });
      expect(page.status === "PRESENT" && page.rows.map((r) => r.word)).toEqual([CHILD]);
      expect(failing.loads).toBe(1); // the loader was never called
      expect(fold.wordFoldLoaded()).toBe(false);
    } finally {
      failing.loads = 0;
    }
  });
});
