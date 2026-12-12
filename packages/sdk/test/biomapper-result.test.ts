// SPDX-License-Identifier: MIT
// pollResult's own checks, with no chain: the winner rule, and a counter whose answer does not fit the poll recomputed
// here (another id, a count missing, counts that do not add up) is UNKNOWN, never shown as the poll's result. The
// counts themselves are tested end to end in test/integration/biomapper-vote.test.ts.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { encodeFunctionResult } from "viem";
import { describe, expect, it } from "vitest";
import type { Basis } from "../src/chain/pool.ts";
import { createEfs } from "../src/client.ts";
import type { Hex } from "../src/core/hex.ts";
import { gatedPollAbi, type OpenedPoll, pollResult } from "../src/integrations/biomapper/index.ts";
import { winnerOf } from "../src/integrations/biomapper/result.ts";
import { held } from "./held.ts";

const deployment = JSON.parse(
  readFileSync(join(import.meta.dirname, "../fixtures/rpc/deployment.json"), "utf8"),
) as { chainId: number };
const w = (c: string) => `0x${c.repeat(64)}` as Hex;
const BASIS: Basis = {
  chainId: deployment.chainId,
  blockNumber: 10n,
  blockHash: w("b"),
  executionSet: "0x",
  endpoint: "fake",
};
const POLL = {
  poll: {
    format: "efs-poll/1",
    question: "q?",
    choices: [
      { label: "A", target: w("1") },
      { label: "B", target: w("2") },
    ],
    count: {
      kind: "counter",
      chainId: deployment.chainId,
      counter: "0x00000000000000000000000000000000c0ffee00",
      gate: "0x1cd163bebb14fa3bde75a290a32e15e8b1ff6270",
      scope: w("5"),
    },
  },
  author: w("a"),
  subject: w("c"),
  pollId: w("d"),
  gate: {
    address: "0x1cd163bebb14fa3bde75a290a32e15e8b1ff6270",
    codehash: w("e"),
    label: "CUSTOM",
  },
  file: {},
} as unknown as OpenedPoll;

/** A fake endpoint whose counter answers tally with `id`, `counts` and `total`. */
function clientAnswering(id: Hex, counts: bigint[], total: bigint) {
  const tally = encodeFunctionResult({
    abi: gatedPollAbi,
    functionName: "tally",
    result: [id, counts, total],
  });
  const one = (m: { id: number; method: string; params: unknown[] }) => ({
    jsonrpc: "2.0",
    id: m.id,
    result:
      m.method === "eth_chainId"
        ? `0x${deployment.chainId.toString(16)}`
        : m.method === "eth_getBlockByHash"
          ? held(m.params, BASIS.blockNumber)
          : tally,
  });
  return createEfs({
    rpcs: ["http://127.0.0.1:9/"],
    deployment: deployment as never,
    fetch: (async (_u: string, init: { body?: string }) => {
      const body = JSON.parse(init.body ?? "null");
      const out = Array.isArray(body) ? body.map(one) : one(body);
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () => JSON.stringify(out),
      };
    }) as never,
  });
}

describe("pollResult checks the counter's answer against the poll", () => {
  it("the poll's own id, a count per choice, adding up: PRESENT", async () => {
    const r = await pollResult(clientAnswering(w("d"), [2n, 3n], 5n), POLL, { basis: BASIS });
    expect(r).toMatchObject({
      status: "PRESENT",
      counts: [2n, 3n],
      winner: { index: 1, label: "B" },
    });
  });

  it("another id, a missing count, or counts that do not add up: UNKNOWN", async () => {
    for (const [why, efs] of [
      ["another id", clientAnswering(w("f"), [2n, 3n], 5n)],
      ["a missing count", clientAnswering(w("d"), [5n], 5n)],
      ["not adding up", clientAnswering(w("d"), [2n, 3n], 6n)],
    ] as const) {
      const r = await pollResult(efs, POLL, { basis: BASIS });
      expect(r.status, why).toBe("UNKNOWN");
    }
  });
});

describe("the winner's target is the poll's effect", () => {
  const MIXED = {
    ...POLL,
    poll: { ...POLL.poll, choices: [{ label: "A", target: w("1") }, { label: "Leave it" }] },
  } as unknown as OpenedPoll;
  it("a text-only winner has no target: the result names the choice, and no effect", async () => {
    const r = await pollResult(clientAnswering(w("d"), [1n, 3n], 4n), MIXED, { basis: BASIS });
    if (r.status !== "PRESENT") throw new Error(r.status);
    expect(r.winner).toEqual({ index: 1, label: "Leave it", decidedBy: "votes" });
    expect("target" in r.winner).toBe(false);
  });
  it("a winner with a target carries it", async () => {
    const r = await pollResult(clientAnswering(w("d"), [3n, 1n], 4n), MIXED, { basis: BASIS });
    expect(r).toMatchObject({ winner: { index: 0, label: "A", target: w("1") } });
  });
});

describe("the winner", () => {
  it("most votes; a tie to the earliest tied choice; no votes, the first choice", () => {
    expect(winnerOf([1n, 4n, 2n])).toEqual({ index: 1, decidedBy: "votes" });
    expect(winnerOf([1n, 4n, 4n])).toEqual({ index: 1, decidedBy: "tie" });
    expect(winnerOf([3n, 1n, 3n])).toEqual({ index: 0, decidedBy: "tie" });
    expect(winnerOf([0n, 0n])).toEqual({ index: 0, decidedBy: "no-votes" });
  });
});
