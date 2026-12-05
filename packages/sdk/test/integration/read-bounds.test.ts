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
// - a size refusal of a call within the document's limits is one endpoint's fault (the read moves on: a lying first
//   endpoint), and LIMITS_MISMATCH (retry never) only when every endpoint refuses (a document that overstates the
//   chain's limits);
// - a hand-built Lens over 64 principals (a call over the bound the SDK would send) is MISUSE in fileVersions,
//   topicSynonyms, topicBroader, openObject, openFile, planEditFile, folderNames and fileNames, as everywhere else.
// Accounts 602 to 605 of anvil's public development mnemonic (used by no other test file), funded here.
import { readFileSync } from "node:fs";
import {
  type AbiFunction,
  decodeFunctionResult,
  encodeErrorResult,
  encodeFunctionResult,
  getAbiItem,
  toFunctionSelector,
} from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { createWriter, memoryJournal } from "../../src/actions/index.ts";
import type { FetchLike } from "../../src/chain/rpc.ts";
import { createEfs } from "../../src/client.ts";
import type { Address, Hex, PrincipalId, RecordId, SubjectId } from "../../src/core/hex.ts";
import { openFile } from "../../src/files/bytes.ts";
import { planEditFile } from "../../src/files/edit.ts";
import { planHideEntries, planMoveEntries } from "../../src/files/entries.ts";
import { folderNames } from "../../src/files/foldernames.ts";
import type { ParentRef } from "../../src/files/folders.ts";
import { openObject } from "../../src/files/folders.ts";
import { fileVersions } from "../../src/files/versions.ts";
import { ledgerViewsAbi } from "../../src/generated/abis.ts";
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
/**
 * A fetch whose first endpoint (127.0.0.1) lies about one LedgerViews read, as a wrong node could: headSnapshots
 * reverts E_READSET_SHAPE(2), and records answers LIMIT_EXCEEDED (status 12) on every row. Other calls pass through.
 */
const lying = (what: "headSnapshots" | "records") => {
  let lies = 0;
  let honest = 0; // the same read, answered by another endpoint
  const sel = toFunctionSelector(getAbiItem({ abi: ledgerViewsAbi, name: what }) as AbiFunction);
  const fetch: FetchLike = async (url, init) => {
    const res = await globalThis.fetch(url, init as RequestInit);
    let text = await res.text();
    if (!url.includes("127.0.0.1") && init.body?.includes(sel.slice(2))) honest++;
    if (url.includes("127.0.0.1") && init.body) {
      const asked = JSON.parse(init.body) as unknown;
      const reqs = [asked].flat() as { id: number; method: string; params?: { data?: string }[] }[];
      const answers = [JSON.parse(text)].flat() as { id: number; result?: Hex; error?: unknown }[];
      const out = answers.map((a) => {
        const q = reqs.find((x) => x.id === a.id);
        if (q?.method !== "eth_call" || !q.params?.[0]?.data?.startsWith(sel) || !a.result)
          return a;
        lies++;
        if (what === "headSnapshots")
          return {
            jsonrpc: "2.0",
            id: a.id,
            error: {
              code: 3,
              message: "execution reverted",
              data: encodeErrorResult({
                abi: ledgerViewsAbi,
                errorName: "E_READSET_SHAPE",
                args: [2],
              }),
            },
          };
        const [st, ...rest] = decodeFunctionResult({
          abi: ledgerViewsAbi,
          functionName: "records",
          data: a.result,
        }) as unknown as [readonly number[], ...unknown[]];
        return {
          ...a,
          result: encodeFunctionResult({
            abi: ledgerViewsAbi,
            functionName: "records",
            result: [st.map(() => 12), ...rest] as never,
          }),
        };
      });
      text = JSON.stringify(Array.isArray(asked) ? out : out[0]);
    }
    return {
      ok: res.ok,
      status: res.status,
      headers: res.headers,
      text: async () => text,
      arrayBuffer: async () => new ArrayBuffer(0),
    };
  };
  return { fetch, lies: () => lies, honest: () => honest };
};
const failed = (r: { evidence?: { attempts: readonly { outcome: string; endpoint: string }[] } }) =>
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

describe("a size refusal of a call within the document's limits (PM ruling, 2026-12-04)", () => {
  const LOCAL = fixture.rpcUrl.replace("127.0.0.1", "localhost");
  const targets = (from: number) =>
    Array.from({ length: 129 }, (_, i) => ({
      kind: "address" as const,
      address: `0x${(from + i).toString(16).padStart(40, "0")}` as Address,
    }));

  it("one endpoint that refuses is its fault: the read moves on (head snapshots)", async () => {
    const liar = lying("headSnapshots");
    const o = createEfs({ rpcs: [fixture.rpcUrl, LOCAL], deployment, fetch: liar.fetch });
    const r = await planTag(o, writers[0] as Writer, {
      topic: [`rl${stamp}`],
      targets: targets(0x5eaf00),
    });
    expect(r.status, JSON.stringify(r, big)).toBe("PLANNED");
    // The plan keeps its basis (the block the first endpoint served); the snapshots were read at it elsewhere.
    expect(liar.lies()).toBeGreaterThan(0);
    expect(liar.honest()).toBeGreaterThan(0);
  });

  it("one endpoint that refuses is its fault: the read moves on (records)", async () => {
    const liar = lying("records");
    const o = createEfs({ rpcs: [fixture.rpcUrl, LOCAL], deployment, fetch: liar.fetch });
    const r = await topicBroader(o, BROAD, { lens: o.lens.from(AUTHORS.map((a) => a.address)) });
    if (r.status !== "PRESENT") throw new Error(JSON.stringify(r, big));
    expect(r.broader).toHaveLength(64);
    expect(liar.lies()).toBeGreaterThan(0);
    expect(failed(r).map((a) => a.endpoint)).toEqual([new URL(fixture.rpcUrl).origin]);
  });

  // A document that states larger bounds than the chain has: every endpoint refuses, so the document is wrong.
  const overstated = (limits: Record<string, number>, fetch?: FetchLike) =>
    createEfs({
      rpcs: [fixture.rpcUrl, LOCAL],
      deployment: { ...deployment, limits: { ...deployment.limits, ...limits } },
      ...(fetch ? { fetch } : {}),
    });

  it("every endpoint refusing is LIMITS_MISMATCH, never retried (head snapshots)", async () => {
    // Which endpoint each headSnapshots call went to: the plan carries no attempts, so count them on the wire.
    const sel = toFunctionSelector(
      getAbiItem({ abi: ledgerViewsAbi, name: "headSnapshots" }) as AbiFunction,
    ).slice(2);
    const sent: string[] = [];
    const o = overstated({ maxReadSetPositions: 256 }, async (url, init) => {
      if (init.body?.includes(sel)) sent.push(new URL(url).hostname);
      const res = await globalThis.fetch(url, init as RequestInit);
      const text = await res.text();
      return {
        ok: res.ok,
        status: res.status,
        headers: res.headers,
        text: async () => text,
        arrayBuffer: async () => new ArrayBuffer(0),
      };
    });
    const r = await planTag(o, writers[0] as Writer, {
      topic: [`ru${stamp}`],
      targets: targets(0x5eae00),
    });
    expect(r, JSON.stringify(r, big)).toMatchObject({
      status: "UNKNOWN",
      reason: { code: "LIMITS_MISMATCH", retry: "never", revert: { error: "E_READSET_SHAPE" } },
    });
    expect(sent.sort()).toEqual(["127.0.0.1", "localhost"]); // once each, then it stops
  });

  it("every endpoint refusing is LIMITS_MISMATCH, each endpoint tried once (records)", async () => {
    const o = overstated({ maxReadIds: 150 });
    const r = await topicBroader(o, BROAD, { lens: o.lens.from(AUTHORS.map((a) => a.address)) });
    expect(r, JSON.stringify(r, big)).toMatchObject({
      status: "UNKNOWN",
      reason: { code: "LIMITS_MISMATCH", retry: "never" },
    });
    expect(failed(r)).toMatchObject([
      { reason: { code: "LIMITS_MISMATCH" } },
      { reason: { code: "LIMITS_MISMATCH" } },
    ]);
    expect(new Set(failed(r).map((a) => a.endpoint)).size).toBe(2);
  });
});

describe("a rate limit is never a limits refusal (v1 SDK dev, PM 2026-12-05)", () => {
  // Four endpoints (all the fixture node underneath); each answers the records read with a rate limit. The read is a
  // real limits-bound one (topicBroader's records), so the decode path runs: RPC_ERROR transient, one attempt each.
  const RL = ["http://rl1.test", "http://rl2.test", "http://rl3.test", "http://rl4.test"];
  const sel = toFunctionSelector(
    getAbiItem({ abi: ledgerViewsAbi, name: "records" }) as AbiFunction,
  ).slice(2);
  const limited =
    (how: "http-429" | "rpc-32005"): FetchLike =>
    async (url, init) => {
      const res = await globalThis.fetch(fixture.rpcUrl, init as RequestInit);
      let text = await res.text();
      let status = res.status;
      if (url.startsWith("http://rl") && init.body?.includes(sel)) {
        if (how === "http-429") {
          status = 429;
          text = "rate limited";
        } else {
          const asked = JSON.parse(init.body) as unknown;
          const reqs = [asked].flat() as { id: number; params?: { data?: string }[] }[];
          const out = ([JSON.parse(text)].flat() as { id: number }[]).map((a) =>
            reqs.find((q) => q.id === a.id)?.params?.[0]?.data?.slice(2, 10) === sel
              ? { jsonrpc: "2.0", id: a.id, error: { code: -32005, message: "limit exceeded" } }
              : a,
          );
          text = JSON.stringify(Array.isArray(asked) ? out : out[0]);
        }
      }
      return {
        ok: status >= 200 && status < 300,
        status,
        headers: res.headers,
        text: async () => text,
        arrayBuffer: async () => new ArrayBuffer(0),
      };
    };
  for (const how of ["http-429", "rpc-32005"] as const)
    it(`every endpoint rate-limited (${how}): RPC_ERROR transient, one attempt each, never LIMITS_MISMATCH`, async () => {
      const o = createEfs({ rpcs: RL, deployment, fetch: limited(how) });
      const r = await topicBroader(o, BROAD, { lens: o.lens.from(AUTHORS.map((a) => a.address)) });
      expect(r, JSON.stringify(r, big)).toMatchObject({
        status: "UNKNOWN",
        reason: { code: "RPC_ERROR", retry: "transient" },
      });
      expect(failed(r)).toHaveLength(4);
      expect(new Set(failed(r).map((a) => a.endpoint))).toEqual(new Set(RL));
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

  it("is MISUSE in openObject", async () => {
    await expect(openObject(efs, `0x${"ab".repeat(32)}`, { lens: many })).rejects.toThrow(
      /at most 64/,
    );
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
