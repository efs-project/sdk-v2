// SPDX-License-Identifier: MIT
// eth_estimateGas has its own, longer timeout (PM 2026-12-05): a 16 KiB part executes ~60M gas, and a busy public
// endpoint may take longer than the read timeout to estimate it. On the Sepolia rehearsal fork the first touch of a
// part's fresh slots took 23-31 s (the fork fetching each slot from its upstream), and the 10 s read timeout left a
// 20-part save NOT_STARTED, then PARTIAL. Reads keep the client's timeout; only the estimate waits longer.
import { describe, expect, it } from "vitest";
import { ESTIMATE_TIMEOUT_MS, estimate } from "../src/actions/send.ts";
import { createPool, onEndpoint, type Step } from "../src/chain/pool.ts";
import { type FetchLike, httpPort } from "../src/chain/rpc.ts";
import { BASIS, methodsOf, replies } from "./estimate-head.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** An endpoint on chain 1 that answers everything but eth_chainId after `slowMs`. */
function slow(slowMs: number): FetchLike {
  return async (_url, init) => {
    if (!methodsOf(init.body as string).includes("eth_chainId")) await sleep(slowMs);
    const text = replies(init.body as string, (req) => ({
      result:
        req.method === "eth_chainId" ? "0x1" : req.method === "eth_estimateGas" ? "0x5208" : "0x2a",
    }));
    return {
      ok: true,
      status: 200,
      headers: { get: () => "application/json" },
      text: async () => text,
      arrayBuffer: async () => new ArrayBuffer(0),
    };
  };
}
const plan = {
  account: "0x00000000000000000000000000000000000000a1",
  ledger: "0x00000000000000000000000000000000000000b2",
  calldata: "0x",
  basis: BASIS,
} as unknown as Parameters<typeof estimate>[1];

describe("eth_estimateGas waits longer than a read", () => {
  it("is at least 30 s", () => {
    expect(ESTIMATE_TIMEOUT_MS).toBeGreaterThanOrEqual(30_000);
  });

  it("an estimate slower than the read timeout still answers; a read as slow times out", async () => {
    const pool = createPool(1, [httpPort("https://rpc.example.org", { fetch: slow(150) })], 50);
    const efs = { _internal: { pool } } as unknown as Parameters<typeof estimate>[0];
    expect(await estimate(efs, plan)).toMatchObject({ gas: 21_000n });
    const read = await onEndpoint(pool, async (s): Promise<Step<unknown>> => {
      const out = await s.request("eth_blockNumber", []);
      return out.ok
        ? { ok: true, value: out.result }
        : { ok: false, retryElsewhere: true, reason: out.reason };
    });
    expect(read).toMatchObject({
      ok: false,
      reason: { detail: expect.stringContaining("timeout after 50 ms") },
    });
  });
});
