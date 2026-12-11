// SPDX-License-Identifier: MIT
// The estimate gate (PM 2026-12-11, the seed's lying-node audit row 12): eth_estimateGas judges at its endpoint's head,
// so a backend behind the plan simulates it on older state and can pass a plan the head refuses; the send then burns
// gas (an early revert, up to about 250 eHMND on Humanode). estimate() reads the head in the SAME batch, before the
// estimate, and uses the estimate only when that head is at or above the plan's basis and the read floor, and is the
// basis itself at the basis height. A refused estimate fails over; with none left there is no estimate, and nothing is
// sent (the send path's integration test, test/integration/frontier-pin.test.ts (f)).
import { describe, expect, it } from "vitest";
import { ESTIMATE_TIMEOUT_MS, estimate } from "../src/actions/send.ts";
import { createPool } from "../src/chain/pool.ts";
import { type FetchLike, httpPort } from "../src/chain/rpc.ts";
import { BASIS, HEAD, HEAD_HASH, methodsOf, replies } from "./estimate-head.ts";

type Sent = { methods: string[]; params: unknown[][] };
/** An endpoint whose estimate batch sees `head` (and whose lone eth_getBlockByNumber, if any, sees `lone`). */
function endpoint(url: string, head: object | null, sent: Sent[] = [], lone: object = HEAD) {
  const fetch: FetchLike = async (_url, init) => {
    const body = init.body as string;
    const parsed = JSON.parse(body);
    sent.push({
      methods: methodsOf(body),
      params: (Array.isArray(parsed) ? parsed : [parsed]).map(
        (r: { params: unknown[] }) => r.params,
      ),
    });
    const batch = Array.isArray(parsed);
    const text = replies(
      body,
      (req) => ({ result: req.method === "eth_chainId" ? "0x1" : "0x5208" }),
      batch ? head : lone,
    );
    return {
      ok: true,
      status: 200,
      headers: { get: () => "application/json" },
      text: async () => text,
      arrayBuffer: async () => new ArrayBuffer(0),
    };
  };
  return httpPort(url, { fetch });
}
const plan = {
  account: "0x00000000000000000000000000000000000000a1",
  ledger: "0x00000000000000000000000000000000000000b2",
  calldata: "0x",
  basis: BASIS,
} as unknown as Parameters<typeof estimate>[1];
const efsOf = (...ports: ReturnType<typeof endpoint>[]) => {
  const pool = createPool(1, ports, 200);
  return { pool, efs: { _internal: { pool } } as unknown as Parameters<typeof estimate>[0] };
};
const block = (n: bigint, hash = `0x${n.toString(16).padStart(64, "c")}`) => ({
  number: `0x${n.toString(16)}`,
  hash,
});

describe("the estimate gate", () => {
  it("one batch: eth_getBlockByNumber(latest) first, then eth_estimateGas with no block tag; the estimate's timeout", async () => {
    const sent: Sent[] = [];
    const { efs } = efsOf(endpoint("https://a.test", HEAD, sent));
    expect(await estimate(efs, plan)).toMatchObject({ gas: 21_000n });
    const batch = sent.find((s) => s.methods.includes("eth_estimateGas"));
    expect(batch?.methods).toEqual(["eth_getBlockByNumber", "eth_estimateGas"]);
    expect(batch?.params[0]).toEqual(["latest", false]);
    expect(batch?.params[1]).toHaveLength(1); // { from, to, data }, no block tag
    expect(ESTIMATE_TIMEOUT_MS).toBeGreaterThanOrEqual(30_000);
  });

  it("a head at the basis or above estimates as before", async () => {
    for (const head of [HEAD, block(17n), block(1000n)]) {
      const { efs } = efsOf(endpoint("https://a.test", head));
      expect(await estimate(efs, plan), JSON.stringify(head)).toMatchObject({ gas: 21_000n });
    }
  });

  it("a lagging backend (estimate succeeds, head below the basis): refused, no estimate", async () => {
    const { efs } = efsOf(endpoint("https://behind.test", block(15n)));
    const r = await estimate(efs, plan);
    expect(r).not.toHaveProperty("gas");
    expect("unknown" in r && r.unknown).toMatch(
      /head is behind the plan: block 15, below the plan's basis 16/,
    );
    expect(r.attempts).toMatchObject([
      {
        endpoint: "https://behind.test",
        outcome: "FAILED",
        reason: { code: "RPC_ERROR", retry: "transient" },
      },
    ]);
  });

  it("a balancer (a lone head read sees a high head; the estimate's batch is behind): refused", async () => {
    const sent: Sent[] = [];
    const { efs } = efsOf(endpoint("https://lb.test", block(15n), sent, block(40n)));
    const r = await estimate(efs, plan);
    expect(r).not.toHaveProperty("gas");
    expect("unknown" in r && r.unknown).toMatch(/behind the plan/);
  });

  it("behind on one endpoint, current on the next: the next one's estimate", async () => {
    const { efs } = efsOf(
      endpoint("https://behind.test", block(15n)),
      endpoint("https://ok.test", HEAD),
    );
    const r = await estimate(efs, plan);
    expect(r).toMatchObject({ gas: 21_000n });
    expect(r.attempts.map((a) => [a.endpoint, a.outcome])).toEqual([
      ["https://behind.test", "FAILED"],
      ["https://ok.test", "OK"],
    ]);
  });

  it("below the read floor (above the basis): refused", async () => {
    const { efs, pool } = efsOf(endpoint("https://a.test", block(20n)));
    pool.floor.raise("latest", { blockNumber: 30n, blockHash: `0x${"ab".repeat(32)}` });
    const r = await estimate(efs, plan);
    expect("unknown" in r && r.unknown).toMatch(/below the read floor 30/);
  });

  it("another block at the basis height (a fork): refused", async () => {
    const { efs } = efsOf(endpoint("https://fork.test", block(16n, `0x${"f0".repeat(32)}`)));
    const r = await estimate(efs, plan);
    expect("unknown" in r && r.unknown).toMatch(
      /at the plan's basis height 16 .* not the basis .*another fork/,
    );
    expect(HEAD_HASH).not.toBe(`0x${"f0".repeat(32)}`);
  });

  it("a head that is no block (null, or no number): refused", async () => {
    for (const head of [null, { hash: HEAD_HASH }, { number: "0x10" }]) {
      const { efs } = efsOf(endpoint("https://a.test", head));
      const r = await estimate(efs, plan);
      expect("unknown" in r && r.unknown, JSON.stringify(head)).toMatch(/no block/);
    }
  });
});
