// SPDX-License-Identifier: MIT
// One cancelled read must never poison the client (bug hunt, 2026-12-04). Each endpoint's chain check, and the cold
// pin, is one promise shared by every caller, so it runs on no caller's signal: a caller who gives up gets its own
// ABORTED, and every other caller (waiting now, or later) gets the check's real answer. A check that fails or throws is
// forgotten, so the next read checks again. Endpoints are checked one by one, never by label: two endpoints on one
// origin (paths naming different chains) are each asked their chain id.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createPool, onEndpoint, type Step } from "../src/chain/pool.ts";
import { type FetchLike, httpPort, type RpcPort } from "../src/chain/rpc.ts";
import { createEfs } from "../src/client.ts";

type Answer = { status: number; body: unknown };
/** A fake HTTP endpoint per URL: `answer` decides each request; `seen` records "url method". */
function server(answer: (url: string, method: string) => Promise<Answer>) {
  const seen: string[] = [];
  const fetch: FetchLike = async (url, init) => {
    const req = JSON.parse(init.body as string) as { id: number; method: string };
    seen.push(`${url} ${req.method}`);
    const a = await answer(url, req.method);
    const text = JSON.stringify({ jsonrpc: "2.0", id: req.id, ...(a.body as object) });
    return {
      ok: a.status === 200,
      status: a.status,
      headers: { get: () => "application/json" },
      text: async () => text,
      arrayBuffer: async () => new ArrayBuffer(0),
    };
  };
  return { fetch, seen };
}
const blockNumber = async (pool: ReturnType<typeof createPool>, o: { signal?: AbortSignal } = {}) =>
  onEndpoint(
    pool,
    async (s): Promise<Step<unknown>> => {
      const out = await s.request("eth_blockNumber", []);
      return out.ok
        ? { ok: true, value: out.result }
        : { ok: false, retryElsewhere: true, reason: out.reason };
    },
    o,
  );
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("a cancelled read never poisons the endpoint", () => {
  it("the caller who gave up gets ABORTED; one waiting with it, and one after, get the chain's answer", async () => {
    const { fetch, seen } = server(async (_url, method) => {
      if (method === "eth_chainId") await sleep(40); // a slow chain check
      return { status: 200, body: { result: method === "eth_chainId" ? "0x1" : "0x2a" } };
    });
    const pool = createPool(1, [httpPort("https://rpc.example.org", { fetch })]);
    const ctl = new AbortController();
    const first = blockNumber(pool, { signal: ctl.signal });
    const waiting = blockNumber(pool); // joins the same check, with no signal
    await sleep(10);
    ctl.abort();
    await expect(first).rejects.toMatchObject({ code: "ABORTED" });
    expect(await waiting).toMatchObject({ ok: true, value: "0x2a" });
    expect(await blockNumber(pool)).toMatchObject({ ok: true, value: "0x2a" });
    expect(seen.filter((x) => x.endsWith("eth_chainId"))).toHaveLength(1); // checked once, shared
  });

  it("an already-aborted signal is refused at once, and the pool stays usable", async () => {
    const { fetch } = server(async (_url, method) => ({
      status: 200,
      body: { result: method === "eth_chainId" ? "0x1" : "0x2a" },
    }));
    const pool = createPool(1, [httpPort("https://rpc.example.org", { fetch })]);
    const ctl = new AbortController();
    ctl.abort();
    await expect(blockNumber(pool, { signal: ctl.signal })).rejects.toMatchObject({
      code: "ABORTED",
    });
    expect(await blockNumber(pool)).toMatchObject({ ok: true, value: "0x2a" });
  });

  it("a chain check that throws is forgotten: the next read checks again", async () => {
    let calls = 0;
    const port: RpcPort = {
      label: "flaky",
      async send(requests) {
        if (requests[0]?.method === "eth_chainId" && ++calls === 1) throw new Error("socket reset");
        return requests.map((r) => ({
          ok: true as const,
          result: r.method === "eth_chainId" ? "0x1" : "0x2a",
        }));
      },
    } as RpcPort;
    const pool = createPool(1, [port]);
    await expect(blockNumber(pool)).rejects.toThrow("socket reset");
    expect(await blockNumber(pool)).toMatchObject({ ok: true, value: "0x2a" });
    expect(calls).toBe(2);
  });
});

describe("every endpoint is checked, not every label", () => {
  it("two endpoints on one origin (paths name the chain) are each asked their chain id", async () => {
    const SEPOLIA = "https://rpc.example.org/sepolia";
    const MAINNET = "https://rpc.example.org/mainnet";
    const { fetch, seen } = server(async (url, method) => {
      if (method === "eth_chainId")
        return { status: 200, body: { result: url === SEPOLIA ? "0xaa36a7" : "0x1" } };
      if (url === SEPOLIA) return { status: 503, body: {} }; // the right chain is down
      return { status: 200, body: { result: url } };
    });
    const pool = createPool(11155111, [httpPort(SEPOLIA, { fetch }), httpPort(MAINNET, { fetch })]);
    const r = await blockNumber(pool);
    expect(seen).toContain(`${MAINNET} eth_chainId`);
    expect(r.ok).toBe(false); // mainnet is refused (CHAIN_MISMATCH), never serves the read
    expect(seen).not.toContain(`${MAINNET} eth_blockNumber`);
  });
});

describe("a cancelled pin never poisons the client", () => {
  it("efs.pin with an aborted signal is ABORTED; the next pin gets the chain's own answer", async () => {
    const deployment = JSON.parse(
      readFileSync(join(import.meta.dirname, "../fixtures/rpc/deployment.json"), "utf8"),
    ) as unknown;
    const efs = createEfs({ rpcs: ["http://127.0.0.1:1"], deployment, timeoutMs: 200 });
    const ctl = new AbortController();
    ctl.abort();
    await expect(efs.pin({ signal: ctl.signal })).rejects.toMatchObject({ code: "ABORTED" });
    // Nothing answers on port 1: UNKNOWN, never the first caller's ABORTED.
    expect(await efs.pin()).toMatchObject({ kind: "efs.pin", status: "UNKNOWN" });
  });
});
