// SPDX-License-Identifier: MIT
// A tag listing's coverage across pages, without a chain (client lead's finding, PM 2026-12-11). The topic readers
// serve a page only when every list it reads is COMPLETE in the index (the list-coverage rule), and a served page's
// `listingCoverage` is about paging alone: COMPLETE on a call that starts at the origin and ends the list
// (`completeFromOrigin`), PARTIAL on every other served call, a continuation's last included. So a listing read over
// many calls is whole when every call was served by that law from its origin to an EXHAUSTED end: each page ANDs its
// calls into `vouched`, which travels to the next page only inside the sealed cursor, across both tiers of a Lens
// ending with EVERYONE. The last page says COMPLETE only then. Pinned here: an empty thread under [A, EVERYONE] ends
// COMPLETE; a lens-only listing over many pages (and many calls on one page) ends COMPLETE; one call that the
// endpoint doesn't vouch for, on any page of either tier, leaves the end PARTIAL; a cursor changed to claim it was
// vouched is CURSOR_REFUSED (the seal), never COMPLETE. topicItemsMerged's lists the same.
// The pin replays the shipped open-absent transcript; the topic readers' replies come from a script here.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { decodeFunctionData, encodeFunctionResult } from "viem";
import { describe, expect, it } from "vitest";
import type { FetchLike } from "../src/chain/rpc.ts";
import { createEfs, EVERYONE } from "../src/client.ts";
import { type Hex, lower, type PrincipalId } from "../src/core/hex.ts";
import { utf8Encode } from "../src/core/platform.ts";
import { seal } from "../src/files/cursor-seal.ts";
import { ledgerAbi, topicEveryoneReaderAbi, topicMineReaderAbi } from "../src/generated/abis.ts";
import { type MergedCursor, topicItemsMerged } from "../src/tags/merged.ts";
import { type TopicCursor, topicItems } from "../src/tags/read.ts";
import { textsAt } from "../src/tags/texts.ts";
import { createRpcReplay, type RpcTranscript } from "../src/testing/index.ts";

const DIR = join(import.meta.dirname, "../fixtures/rpc");
const deployment = JSON.parse(readFileSync(join(DIR, "deployment.json"), "utf8")) as {
  ledger: Hex;
  readers: { topicMineReader: { address: Hex }; topicEveryoneReader: { address: Hex } };
};
const transcript = JSON.parse(readFileSync(join(DIR, "open-absent.json"), "utf8")) as RpcTranscript;
const W0 = `0x${"0".repeat(64)}` as Hex;
const A = `0x${"0".repeat(63)}7` as PrincipalId;
const PLACE = ["cov", "thread"];

/**
 * One reader call's reply, by the chain's law unless a field is given: `listingCoverage` COMPLETE exactly when the
 * call started at the origin and ended the list, else PARTIAL.
 */
type Call = { cov?: number; complete?: boolean; origin?: boolean };
/** A reader's list: `calls.length` calls, one entry each, the last EXHAUSTED; the continuation names the next call. */
type Script = { mine?: Call[]; everyone?: Call[] };

const cont = (i: number): Hex => `0x${i.toString(16).padStart(2, "0")}`;

function infoOf(calls: Call[], next: Hex) {
  const i = next === "0x" ? 0 : Number.parseInt(next.slice(2), 16);
  const c = calls[i] ?? {};
  const end = i === calls.length - 1;
  const origin = next === "0x";
  const complete = origin && end;
  return {
    q: {
      status: 2,
      observed: {
        executionSet: W0,
        revision: 0,
        indexGeneration: 0,
        registryMutations: 0n,
        admissionHighWater: 0n,
        phase: 0,
      },
    },
    listingCoverage: c.cov ?? (complete ? 3 : 2),
    scanStatus: end ? 1 : 2,
    startsAtOrigin: c.origin ?? origin,
    completeFromOrigin: c.complete ?? complete,
    dedupWithinPageOnly: true,
    scanned: 1n,
    // Strictly falling, 0 exactly at the end.
    frontier: BigInt(calls.length - 1 - i),
    rawTotal: BigInt(calls.length),
    positionsEver: 0n,
    selectedSoFar: 0n,
    repeatsSkipped: 0n,
    next: end ? "0x" : cont(i + 1),
  };
}

/** A client whose pin replays the transcript and whose topic readers answer from `script`; it counts reader calls. */
function chain(script: Script) {
  const replay = createRpcReplay(transcript);
  const n = { mine: 0, everyone: 0 };
  const mine = lower(deployment.readers.topicMineReader.address);
  const every = lower(deployment.readers.topicEveryoneReader.address);
  const ledger = lower(deployment.ledger);
  const answer = (req: { method: string; params?: [{ to?: string; data?: Hex }] }): unknown => {
    const p = req.params?.[0];
    if (req.method !== "eth_call" || !p?.to) return undefined;
    const to = lower(p.to as Hex);
    if (to === mine) {
      n.mine++;
      const call = decodeFunctionData({ abi: topicMineReaderAbi, data: p.data as Hex });
      const next = (call.args as readonly unknown[])[4] as Hex;
      return encodeFunctionResult({
        abi: topicMineReaderAbi,
        functionName: "mine",
        result: [infoOf(script.mine ?? [{}], next), []] as never,
      });
    }
    if (to === every) {
      n.everyone++;
      const call = decodeFunctionData({ abi: topicEveryoneReaderAbi, data: p.data as Hex });
      const next = (call.args as readonly unknown[])[3] as Hex;
      return encodeFunctionResult({
        abi: topicEveryoneReaderAbi,
        functionName: "everyone",
        result: [infoOf(script.everyone ?? [{}], next), []] as never,
      });
    }
    // The pin's probe of a cursor's block (the ledger's index there): served.
    if (
      to === ledger &&
      decodeFunctionData({ abi: ledgerAbi, data: p.data as Hex }).functionName === "index"
    )
      return encodeFunctionResult({
        abi: ledgerAbi,
        functionName: "index",
        result: "0x00000000000000000000000000000000000000aa",
      });
    return undefined;
  };
  const fetch: FetchLike = async (_url, init) => {
    const body = JSON.parse(init.body ?? "null");
    const items = (Array.isArray(body) ? body : [body]) as {
      id: unknown;
      method: string;
      params?: [{ to?: string; data?: Hex }];
    }[];
    const out = items.map((req) => {
      const result = answer(req);
      if (result === undefined) return (replay.answer([req]) as unknown[])[0];
      return { jsonrpc: "2.0", id: req.id, result };
    });
    const text = JSON.stringify(Array.isArray(body) ? out : out[0]);
    return {
      ok: true,
      status: 200,
      headers: {
        get: (k: string) => (k.toLowerCase() === "content-type" ? "application/json" : null),
      },
      text: async () => text,
      arrayBuffer: async () => utf8Encode(text).slice().buffer,
    };
  };
  return {
    efs: createEfs({ rpcs: ["https://rpc.example.net/"], deployment, fetch }),
    n,
    misses: replay.misses,
  };
}

type Page = {
  status: string;
  tier?: string;
  finished?: boolean;
  coverage?: string;
  next?: unknown;
  reason?: { code: string; next?: unknown; detail?: string };
};
/** Every page of a listing: PRESENT pages read on from `next`, UNKNOWN UNFINISHED from its reason's `next`. */
async function walk(read: (cursor?: never) => Promise<unknown>): Promise<Page[]> {
  const pages: Page[] = [(await read()) as Page];
  for (let i = 0; i < 50; i++) {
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
const end = (pages: Page[]) => pages[pages.length - 1] as Page;
const many = (k: number, at?: { i: number; c: Call }): Call[] =>
  Array.from({ length: k }, (_, i) => (at && at.i === i ? at.c : {}));

describe("textsAt: an empty thread", () => {
  it("under [A, EVERYONE] ends COMPLETE: the Lens tier's page, then the everyone tier's, both from their origins", async () => {
    const { efs, n, misses } = chain({});
    const pages = await walk((cursor) =>
      textsAt(efs, PLACE, { lens: [A, EVERYONE], ...(cursor ? { cursor } : {}) }),
    );
    expect(pages.map((p) => [p.tier, p.finished, p.coverage])).toEqual([
      ["lens", false, "PARTIAL"],
      ["everyone", true, "COMPLETE"],
    ]);
    expect([n.mine, n.everyone]).toEqual([1, 1]);
    expect(misses).toEqual([]);
  });
  it("under [A] alone, one page: COMPLETE (as before)", async () => {
    const { efs } = chain({});
    const p = (await textsAt(efs, PLACE, { lens: [A] })) as Page;
    expect([p.status, p.finished, p.coverage]).toEqual(["PRESENT", true, "COMPLETE"]);
  });
});

describe("topicItems: a listing read over many calls and pages", () => {
  it("lens-only, one call a page: every page PARTIAL but the last, COMPLETE", async () => {
    const { efs, n } = chain({ mine: many(4) });
    const pages = await walk((cursor) =>
      topicItems(efs, PLACE, { lens: [A], entries: 1, ...(cursor ? { cursor } : {}) }),
    );
    expect(pages.map((p) => p.coverage)).toEqual(["PARTIAL", "PARTIAL", "PARTIAL", "COMPLETE"]);
    expect(n.mine).toBe(4);
  });
  it("lens-only, many calls on one page: COMPLETE", async () => {
    const { efs, n } = chain({ mine: many(3) });
    const p = (await topicItems(efs, PLACE, { lens: [A], entries: 8 })) as Page;
    expect([p.status, p.finished, p.coverage]).toEqual(["PRESENT", true, "COMPLETE"]);
    expect(n.mine).toBe(3);
  });
  it("[A, EVERYONE] over pages of both tiers: COMPLETE at the end", async () => {
    const { efs } = chain({ mine: many(3), everyone: many(3) });
    const pages = await walk((cursor) =>
      topicItems(efs, PLACE, { lens: [A, EVERYONE], entries: 1, ...(cursor ? { cursor } : {}) }),
    );
    expect(end(pages)).toMatchObject({ tier: "everyone", finished: true, coverage: "COMPLETE" });
    expect(pages.slice(0, -1).every((p) => p.coverage !== "COMPLETE")).toBe(true);
  });
  const unvouched: [string, Call][] = [
    ["coverage UNKNOWN on a served call", { cov: 1 }],
    ["a continuation that says it started at the origin", { origin: true }],
  ];
  for (const [name, c] of unvouched) {
    it(`one MIDDLE page not vouched (${name}): the end is PARTIAL`, async () => {
      const { efs } = chain({ mine: many(4, { i: 2, c }) });
      const pages = await walk((cursor) =>
        topicItems(efs, PLACE, { lens: [A], entries: 1, ...(cursor ? { cursor } : {}) }),
      );
      expect(pages).toHaveLength(4);
      expect(end(pages)).toMatchObject({ finished: true, coverage: "PARTIAL" });
    });
  }
  it("one Lens-tier page not vouched: the everyone tier's end is PARTIAL", async () => {
    const { efs } = chain({ mine: many(3, { i: 1, c: { cov: 1 } }), everyone: many(2) });
    const pages = await walk((cursor) =>
      topicItems(efs, PLACE, { lens: [A, EVERYONE], entries: 1, ...(cursor ? { cursor } : {}) }),
    );
    expect(end(pages)).toMatchObject({ tier: "everyone", finished: true, coverage: "PARTIAL" });
  });
  it("one everyone-tier middle page not vouched: PARTIAL", async () => {
    const { efs } = chain({ mine: many(2), everyone: many(3, { i: 1, c: { cov: 1 } }) });
    const pages = await walk((cursor) =>
      topicItems(efs, PLACE, { lens: [A, EVERYONE], entries: 1, ...(cursor ? { cursor } : {}) }),
    );
    expect(end(pages)).toMatchObject({ tier: "everyone", finished: true, coverage: "PARTIAL" });
  });
  it("a reply that claims a whole listing it cannot be (completeFromOrigin on a continuation) is the endpoint's fault", async () => {
    const { efs } = chain({ mine: many(3, { i: 2, c: { complete: true, cov: 3 } }) });
    const pages: Page[] = [];
    let cursor: unknown;
    for (let i = 0; i < 3; i++) {
      const p = (await topicItems(efs, PLACE, {
        lens: [A],
        entries: 1,
        ...(cursor ? { cursor: cursor as never } : {}),
      })) as Page;
      pages.push(p);
      cursor = p.next;
    }
    expect(end(pages)).toMatchObject({ status: "UNKNOWN", reason: { code: "RPC_ERROR" } });
  });
});

describe("the flag travels only inside the seal", () => {
  /** The first page of a listing whose second call isn't vouched, read to its second page. */
  async function unvouchedSecond() {
    const c = chain({ mine: many(3, { i: 1, c: { cov: 1 } }) });
    const one = (await topicItems(c.efs, PLACE, { lens: [A], entries: 1 })) as Page;
    const two = (await topicItems(c.efs, PLACE, {
      lens: [A],
      entries: 1,
      cursor: one.next as never,
    })) as Page;
    return { ...c, two: two.next as TopicCursor & { vouched?: boolean } };
  }
  it("a cursor changed to say vouched: CURSOR_REFUSED, no reader call", async () => {
    const { efs, n, two } = await unvouchedSecond();
    expect(two.vouched).toBe(false);
    const before = n.mine;
    const p = (await topicItems(efs, PLACE, {
      lens: [A],
      entries: 1,
      cursor: { ...two, vouched: true } as never,
    })) as Page;
    expect(p).toMatchObject({ status: "UNKNOWN", reason: { code: "CURSOR_REFUSED" } });
    expect(n.mine).toBe(before);
  });
  it("the same cursor with no seal, or sealed by another client: CURSOR_REFUSED", async () => {
    const { efs, two } = await unvouchedSecond();
    const { seal: _s, ...bare } = { ...two, vouched: true };
    const other = chain({}).efs;
    for (const cursor of [bare, seal(other, { ...two, vouched: true })]) {
      const p = (await topicItems(efs, PLACE, {
        lens: [A],
        entries: 1,
        cursor: cursor as never,
      })) as Page;
      expect(p).toMatchObject({ status: "UNKNOWN", reason: { code: "CURSOR_REFUSED" } });
    }
  });
  it("a cursor this client sealed with no flag at all is not vouched: the end is PARTIAL", async () => {
    const { efs, two } = await unvouchedSecond();
    const { vouched: _v, seal: _s, ...rest } = two;
    const p = (await topicItems(efs, PLACE, {
      lens: [A],
      entries: 1,
      cursor: seal(efs, rest) as never,
    })) as Page;
    expect(p).toMatchObject({ status: "PRESENT", finished: true, coverage: "PARTIAL" });
  });
  it("read on honestly, the end is PARTIAL", async () => {
    const { efs, two } = await unvouchedSecond();
    const p = (await topicItems(efs, PLACE, { lens: [A], entries: 1, cursor: two })) as Page;
    expect(p).toMatchObject({ status: "PRESENT", finished: true, coverage: "PARTIAL" });
  });
});

describe("topicItemsMerged: every list, every page", () => {
  // The token alone: the topic's own list, no synonym set to gather; every page but the last is UNFINISHED (no rows).
  it("[EVERYONE] over many pages: COMPLETE at the end", async () => {
    const { efs, n } = chain({ everyone: many(3) });
    const pages = await walk((cursor) =>
      topicItemsMerged(efs, PLACE, { lens: [EVERYONE], entries: 1, ...(cursor ? { cursor } : {}) }),
    );
    expect(end(pages)).toMatchObject({ status: "PRESENT", finished: true, coverage: "COMPLETE" });
    expect(n.everyone).toBe(3);
  });
  it("one middle page not vouched: PARTIAL", async () => {
    const { efs } = chain({ everyone: many(3, { i: 1, c: { cov: 1 } }) });
    const pages = await walk((cursor) =>
      topicItemsMerged(efs, PLACE, { lens: [EVERYONE], entries: 1, ...(cursor ? { cursor } : {}) }),
    );
    expect(end(pages)).toMatchObject({ status: "PRESENT", finished: true, coverage: "PARTIAL" });
  });
  it("a merged cursor changed to say vouched: CURSOR_REFUSED", async () => {
    const { efs } = chain({ everyone: many(3, { i: 0, c: { cov: 1 } }) });
    const one = (await topicItemsMerged(efs, PLACE, { lens: [EVERYONE], entries: 1 })) as Page;
    const next = (one.next ?? one.reason?.next) as MergedCursor & { vouched?: boolean };
    expect(next.vouched).toBe(false);
    const p = (await topicItemsMerged(efs, PLACE, {
      lens: [EVERYONE],
      entries: 1,
      cursor: { ...next, vouched: true } as never,
    })) as Page;
    expect(p).toMatchObject({ status: "UNKNOWN", reason: { code: "CURSOR_REFUSED" } });
  });
});
