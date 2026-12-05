// SPDX-License-Identifier: MIT
// An endpoint's own eth_estimateGas cap (--rpc.gascap) is that endpoint's limit, not the call's fault (PM
// 2026-12-05). Probed read-only on live Sepolia: publicnode (Geth 1.17.9, mixed backends) refuses estimates over 50M
// with -32003 "out of gas: gas required exceeds: 50000000" and no revert data; Alchemy (reth) and Tenderly have no cap
// to 78M. A 16 KiB part needs ~59M on amsterdam pricing. So the estimate fails over, the attempt names the capped
// endpoint, and only when every endpoint that answered refused for its cap does the reason carry rpcGasCap (the
// lowest seen).
import { describe, expect, it } from "vitest";
import { estimate, rpcGasCapOf } from "../src/actions/send.ts";
import { createPool } from "../src/chain/pool.ts";
import { type FetchLike, httpPort } from "../src/chain/rpc.ts";

type Answer =
  | { result: unknown }
  | { error: { code: number; message: string; data?: unknown } }
  | "down";
/** An endpoint on chain 1 whose eth_estimateGas answer is `est`. */
function endpoint(url: string, est: Answer) {
  const fetch: FetchLike = async (_url, init) => {
    const req = JSON.parse(init.body as string) as { id: number; method: string };
    if (req.method === "eth_estimateGas" && est === "down") throw new TypeError("fetch failed");
    const body = req.method === "eth_chainId" ? { result: "0x1" } : (est as object);
    const text = JSON.stringify({ jsonrpc: "2.0", id: req.id, ...body });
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
const capped = (message: string): Answer => ({ error: { code: -32003, message } });
const plan = {
  account: "0x00000000000000000000000000000000000000a1",
  ledger: "0x00000000000000000000000000000000000000b2",
  calldata: "0x",
} as unknown as Parameters<typeof estimate>[1];
const run = (...ports: ReturnType<typeof endpoint>[]) =>
  estimate(
    { _internal: { pool: createPool(1, ports, 200) } } as unknown as Parameters<typeof estimate>[0],
    plan,
  );

describe("an endpoint's eth_estimateGas cap", () => {
  it("reads the cap from Geth's wordings, and nothing else", () => {
    expect(rpcGasCapOf("out of gas: gas required exceeds: 50000000")).toBe(50_000_000n);
    expect(rpcGasCapOf("gas required exceeds allowance (40000000)")).toBe(40_000_000n);
    expect(rpcGasCapOf("execution reverted")).toBeUndefined();
    expect(rpcGasCapOf("out of gas")).toBeUndefined();
    expect(rpcGasCapOf(undefined)).toBeUndefined();
  });

  it("capped, then honest: the next endpoint estimates; the attempt names the capped one", async () => {
    const r = await run(
      endpoint("https://capped.test", capped("out of gas: gas required exceeds: 50000000")),
      endpoint("https://honest.test", { result: "0x3830e2a" }),
    );
    expect(r).toMatchObject({ gas: 58_920_490n });
    expect(r.attempts).toMatchObject([
      {
        endpoint: "https://capped.test",
        outcome: "FAILED",
        reason: { code: "RPC_ERROR", rpcGasCap: 50_000_000n },
      },
      { endpoint: "https://honest.test", outcome: "OK" },
    ]);
  });

  it("every endpoint capped: no estimate; the reason carries the lowest cap and names each endpoint", async () => {
    const r = await run(
      endpoint("https://a.test", capped("out of gas: gas required exceeds: 50000000")),
      endpoint("https://b.test", capped("gas required exceeds allowance (40000000)")),
    );
    expect(r).toMatchObject({ rpcGasCap: 40_000_000n });
    expect("unknown" in r && r.unknown).toMatch(
      /https:\/\/a\.test.*50000000.*https:\/\/b\.test.*40000000/,
    );
    expect(r.attempts.map((a) => a.outcome)).toEqual(["FAILED", "FAILED"]);
  });

  it("an endpoint that never answered doesn't hide the cap of the ones that did", async () => {
    const r = await run(
      endpoint("https://a.test", capped("out of gas: gas required exceeds: 50000000")),
      endpoint("https://down.test", "down"),
    );
    expect(r).toMatchObject({ rpcGasCap: 50_000_000n });
  });

  it("an endpoint that answered otherwise: no rpcGasCap (the cap is not why it failed everywhere)", async () => {
    const r = await run(
      endpoint("https://a.test", capped("out of gas: gas required exceeds: 50000000")),
      endpoint("https://b.test", { error: { code: -32000, message: "header not found" } }),
    );
    expect("unknown" in r).toBe(true);
    expect(r).not.toHaveProperty("rpcGasCap");
  });

  it("a revert with data is still the call's answer, never failed over", async () => {
    const r = await run(
      endpoint("https://a.test", {
        error: {
          code: 3,
          message: "execution reverted",
          data:
            "0x08c379a0" + "0".repeat(56) + "20" + "0".repeat(62) + "01" + "41" + "0".repeat(62),
        },
      }),
      endpoint("https://b.test", { result: "0x5208" }),
    );
    expect(r).toHaveProperty("revert");
    expect(r.attempts).toHaveLength(1);
  });
});
