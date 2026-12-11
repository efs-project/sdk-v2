// SPDX-License-Identifier: MIT
// A tag listing's coverage across pages on a real chain (client lead's finding, PM 2026-12-11). The last page of a
// listing read whole is COMPLETE however many pages and tiers it took: an empty comment thread under [A, EVERYONE]
// (the Lens tier's page, then the everyone tier's), a lens-only listing a row a page, both tiers a row a page, texts
// a row a page, and the merged view. One call an endpoint doesn't vouch for, on a middle page, leaves the end PARTIAL;
// a cursor changed to claim it was vouched is CURSOR_REFUSED. Every page but the last is PARTIAL.
// Accounts 940 and 941 of anvil's public development mnemonic (used by no other test file), funded here. Every word
// and thing carries this run's nonce: CI runs every integration file on one shared chain.
import { readFileSync } from "node:fs";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { createWriter, memoryJournal } from "../../src/actions/index.ts";
import { createEfs, EVERYONE } from "../../src/client.ts";
import type { Address, PrincipalId } from "../../src/core/hex.ts";
import { topicLookupReaderAbi, topicMineReaderAbi } from "../../src/generated/abis.ts";
import { PURPOSES } from "../../src/generated/constants.ts";
import { positionKey } from "../../src/protocol/keys.ts";
import {
  pathId,
  planTag,
  planTextTag,
  textRecordId,
  textsAt,
  topicItems,
  topicItemsMerged,
  topicTypesOf,
} from "../../src/tags/index.ts";
import { lyingEfs } from "./lying.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8")) as unknown;
const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
const MNEMONIC = "test test test test test test test test test test test junk";
const ann = mnemonicToAccount(MNEMONIC, { addressIndex: 940 });
const bob = mnemonicToAccount(MNEMONIC, { addressIndex: 941 });
const journal = memoryJournal();
const writerFor = (account: typeof ann) =>
  createWriter(efs, { authorizer: { kind: "local", profile: "direct", account }, journal });
type W = Awaited<ReturnType<typeof writerFor>>;
let wa: W;
let wb: W;
let A: PrincipalId;

const RUN = Date.now().toString(16).padStart(12, "0").slice(-12);
const addr = (n: number) =>
  `0x${"c0".repeat(12)}${RUN}${n.toString(16).padStart(4, "0")}` as Address;
const ITEMS = [`cov${RUN}`, "items"];
const EMPTY = [`cov${RUN}`, "empty"];
const THREAD = [`cov${RUN}`, "thread"];

const rpc = async (method: string, params: unknown[]) => {
  await fetch(fixture.rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
};
const run = async (w: W, planned: Promise<unknown>) => {
  const p = (await planned) as { status: string; parts?: unknown[] };
  if (p.status !== "PLANNED") throw new Error(`not planned: ${p.status}`);
  expect((await w.runSequence(p.parts as never)).state).toBe("COMPLETE");
};
const tag = (w: W, topic: string[], n: number) =>
  run(w, planTag(efs, w, { topic, targets: [{ kind: "address", address: addr(n) }] }));

type Page = {
  status: string;
  tier?: string;
  finished?: boolean;
  coverage?: string;
  rows?: readonly unknown[];
  next?: unknown;
  reason?: { code: string; next?: unknown; detail?: string };
};
/** Every page of a listing: PRESENT pages read on from `next`, UNKNOWN UNFINISHED from its reason's `next`. */
async function walk(read: (cursor?: never) => Promise<unknown>): Promise<Page[]> {
  const pages: Page[] = [(await read()) as Page];
  for (let i = 0; i < 100; i++) {
    const p = pages[pages.length - 1] as Page;
    if (p.status === "PRESENT") {
      if (p.finished) return pages;
      pages.push((await read(p.next as never)) as Page);
      continue;
    }
    if (p.reason?.code !== "UNFINISHED")
      throw new Error(`${p.status}: ${p.reason?.code} ${p.reason?.detail}`);
    pages.push((await read(p.reason.next as never)) as Page);
  }
  throw new Error("a listing that never ended");
}
const present = (pages: Page[]) => pages.filter((p) => p.status === "PRESENT");
/** The end COMPLETE, every PRESENT page before it PARTIAL. */
const endsComplete = (pages: Page[]) => {
  const shown = present(pages);
  expect(shown[shown.length - 1]).toMatchObject({ finished: true, coverage: "COMPLETE" });
  expect(shown.slice(0, -1).map((p) => p.coverage)).toEqual(
    shown.slice(0, -1).map(() => "PARTIAL"),
  );
};

beforeAll(async () => {
  for (const a of [ann, bob]) await rpc("anvil_setBalance", [a.address, "0x56bc75e2d63100000"]);
  wa = await writerFor(ann);
  wb = await writerFor(bob);
  A = wa.principal;
  // ITEMS: A tags 1, 2, 3; B (outside the Lens) tags 4 and 5.
  for (const n of [1, 2, 3]) await tag(wa, ITEMS, n);
  for (const n of [4, 5]) await tag(wb, ITEMS, n);
  // THREAD: A's two texts, B's one.
  for (const [w, text] of [
    [wa, `one ${RUN}`],
    [wa, `two ${RUN}`],
    [wb, `three ${RUN}`],
  ] as const)
    await run(w, planTextTag(efs, w, { topic: THREAD, text }));
});

describe("the last page of a listing read whole is COMPLETE, however many pages and tiers", () => {
  it("an empty thread under [A, EVERYONE]: the Lens tier's page, then the everyone tier's, COMPLETE", async () => {
    const pages = await walk((cursor) =>
      textsAt(efs, EMPTY, { lens: [A, EVERYONE], ...(cursor ? { cursor } : {}) }),
    );
    expect(pages.map((p) => [p.status, p.tier, p.finished, p.coverage, p.rows?.length])).toEqual([
      ["PRESENT", "lens", false, "PARTIAL", 0],
      ["PRESENT", "everyone", true, "COMPLETE", 0],
    ]);
  });

  it("topicItems lens-only, a row a page: COMPLETE at the end", async () => {
    const pages = await walk((cursor) =>
      topicItems(efs, ITEMS, { lens: [A], rows: 1, ...(cursor ? { cursor } : {}) }),
    );
    expect(present(pages).length).toBeGreaterThanOrEqual(3);
    endsComplete(pages);
  });

  it("topicItems [A, EVERYONE], a row and an entry a page, both tiers: COMPLETE at the end", async () => {
    const pages = await walk((cursor) =>
      topicItems(efs, ITEMS, {
        lens: [A, EVERYONE],
        rows: 1,
        entries: 1,
        ...(cursor ? { cursor } : {}),
      }),
    );
    expect(new Set(present(pages).map((p) => p.tier))).toEqual(new Set(["lens", "everyone"]));
    expect(present(pages).flatMap((p) => p.rows ?? [])).toHaveLength(5);
    endsComplete(pages);
  });

  it("textsAt [A, EVERYONE], a text a page: COMPLETE at the end", async () => {
    const pages = await walk((cursor) =>
      textsAt(efs, THREAD, { lens: [A, EVERYONE], limit: 1, ...(cursor ? { cursor } : {}) }),
    );
    expect(present(pages).flatMap((p) => p.rows ?? [])).toHaveLength(3);
    endsComplete(pages);
  });

  it("topicItemsMerged [A, EVERYONE], a row a page: COMPLETE at the end", async () => {
    const pages = await walk((cursor) =>
      topicItemsMerged(efs, ITEMS, {
        lens: [A, EVERYONE],
        rows: 1,
        ...(cursor ? { cursor } : {}),
      }),
    );
    expect(present(pages).flatMap((p) => p.rows ?? [])).toHaveLength(5);
    endsComplete(pages);
  });
});

describe("one unvouched call anywhere leaves the end PARTIAL; the flag is the seal's", () => {
  /** An endpoint whose second `mine` reply says coverage UNKNOWN on a served page (the rows are the chain's). */
  const liar = () => {
    let n = 0;
    return lyingEfs(fixture.rpcUrl, deployment, topicMineReaderAbi, "mine", (o) => {
      const [info, rows] = o as [Record<string, unknown>, unknown[]];
      return [n++ === 1 ? { ...info, listingCoverage: 1 } : info, rows];
    });
  };

  it("a middle Lens-tier page not vouched: the everyone tier's end is PARTIAL", async () => {
    const e = liar();
    const pages = await walk((cursor) =>
      topicItems(e, ITEMS, {
        lens: [A, EVERYONE],
        rows: 1,
        entries: 1,
        ...(cursor ? { cursor } : {}),
      }),
    );
    expect(present(pages).length).toBeGreaterThanOrEqual(4);
    expect(present(pages).flatMap((p) => p.rows ?? [])).toHaveLength(5);
    expect(pages[pages.length - 1]).toMatchObject({
      tier: "everyone",
      finished: true,
      coverage: "PARTIAL",
    });
  });

  it("textsAt: a first page whose text's authors were cut short leaves the end PARTIAL (the tail's word, carried)", async () => {
    // The newest text (B's "three") is the first page's; its author list, cut short there, is the endpoint's lie.
    const T = topicTypesOf(efs.deployment);
    const position = positionKey(
      PURPOSES.tag,
      pathId(T, THREAD),
      textRecordId(T, `three ${RUN}`),
    ).slice(2);
    const e = lyingEfs(
      fixture.rpcUrl,
      deployment,
      topicLookupReaderAbi,
      "byName",
      (o) => {
        const [info, rows] = o as [Record<string, unknown>, unknown[]];
        return [{ ...info, scanStatus: 2, next: "0x01" }, rows];
      },
      (calldata) => calldata.toLowerCase().includes(position.toLowerCase()),
    );
    const pages = await walk((cursor) =>
      textsAt(e, THREAD, { lens: [EVERYONE], limit: 1, ...(cursor ? { cursor } : {}) }),
    );
    const shown = present(pages);
    expect(shown.length).toBeGreaterThanOrEqual(3);
    expect((shown[0]?.rows?.[0] as { authors?: string }).authors).toBe("PARTIAL");
    expect(shown[shown.length - 1]).toMatchObject({ finished: true, coverage: "PARTIAL" });
    // Every row after the first page was read whole: only the carried flag keeps the end PARTIAL.
    expect(
      shown
        .slice(1)
        .flatMap((p) => (p.rows ?? []) as { authors?: string }[])
        .map((r) => r.authors),
    ).not.toContain("PARTIAL");
  });

  it("a cursor changed to claim it was vouched: CURSOR_REFUSED", async () => {
    const e = liar();
    const one = (await topicItems(e, ITEMS, { lens: [A], rows: 1, entries: 1 })) as Page;
    const two = (await topicItems(e, ITEMS, {
      lens: [A],
      rows: 1,
      entries: 1,
      cursor: one.next as never,
    })) as Page;
    expect((two.next as { vouched?: boolean }).vouched).toBe(false);
    const forged = { ...(two.next as object), vouched: true };
    expect(
      await topicItems(e, ITEMS, { lens: [A], rows: 1, entries: 1, cursor: forged as never }),
    ).toMatchObject({ status: "UNKNOWN", reason: { code: "CURSOR_REFUSED" } });
  });
});
