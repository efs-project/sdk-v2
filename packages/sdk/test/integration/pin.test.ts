// SPDX-License-Identifier: MIT
// The cold pin against a real fixture chain: VERIFIED for the true document, MISMATCH for a doctored one.
import { readFileSync } from "node:fs";
import { describe, expect, inject, it } from "vitest";
import type { FetchLike } from "../../src/chain/rpc.ts";
import { createEfs } from "../../src/client.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8")) as Record<string, unknown>;

describe("cold pin (fixture)", () => {
  it("verifies the deployment in two RPC envelopes", async () => {
    const methods: string[][] = [];
    const efs = createEfs({
      rpcs: [fixture.rpcUrl],
      deployment,
      onRequest: (e) => methods.push([...e.methods]),
    });
    const pin = await efs.pin();
    expect(pin.status).toBe("VERIFIED");
    if (pin.status === "VERIFIED") {
      expect(pin.basis.endpoint).toBe(new URL(fixture.rpcUrl).origin);
      expect(pin.live.revision).toBeGreaterThanOrEqual(1);
    }
    // chain check + block + one batch: the pin guard (chain/basis.ts), describe(), the ERC-1967 slot, and the code
    // hash probe
    expect(methods.flat()).toEqual([
      "eth_chainId",
      "eth_getBlockByNumber",
      "eth_getBlockByHash",
      "eth_call",
      "eth_getStorageAt",
      "eth_call",
    ]);
    expect(await efs.pin()).toBe(pin); // cached
  });
  it("reports MISMATCH, naming the field, when the document lies", async () => {
    const forged = structuredClone(deployment) as {
      readers: { lensReader: { runtimeCodehash: string } };
    };
    forged.readers.lensReader.runtimeCodehash = `0x${"ab".repeat(32)}`;
    const pin = await createEfs({ rpcs: [fixture.rpcUrl], deployment: forged }).pin();
    expect(pin.status).toBe("MISMATCH");
    if (pin.status === "MISMATCH")
      expect(pin.mismatches.map((m) => m.what)).toEqual(["code: LensReader"]);
  });
  it("a document whose contracts have no code here is MISMATCH at a block, never an unreachable network", async () => {
    // As for a wrong network, or a document for a deployment not made yet (client dev, 2026-12-05): every address the
    // document names is moved to one with no code on this chain. describe() answers 0x; the code probe says absent.
    let text = JSON.stringify(deployment);
    const addresses = [...new Set(text.match(/0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/g) ?? [])];
    addresses.forEach((a, i) => {
      text = text.split(a).join(`0x${(0xe5f000 + i).toString(16).padStart(40, "0")}`);
    });
    const pin = await createEfs({ rpcs: [fixture.rpcUrl], deployment: JSON.parse(text) }).pin();
    expect(
      pin.status,
      JSON.stringify(pin, (_k, v) => (typeof v === "bigint" ? `${v}` : v)),
    ).toBe("MISMATCH");
    if (pin.status !== "MISMATCH") return;
    expect(pin.basis.blockNumber).toBeGreaterThan(0n);
    expect(pin.mismatches).toContainEqual(
      expect.objectContaining({ what: "code: LedgerReads", actual: "absent" }),
    );
    expect(
      pin.mismatches.filter((m) => m.what.startsWith("code: ")).every((m) => m.actual === "absent"),
    ).toBe(true);
  });
  // Guards on that MISMATCH (PM, 2026-12-05): never from an endpoint behind the deploy, nor from one alone.
  it("an endpoint behind the document's genesis block is BEHIND, never a no-code MISMATCH", async () => {
    // The chain is at block > 44; a document deployed "later" than this head reads as an endpoint that hasn't caught up.
    const head = (await (
      await fetch(fixture.rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] }),
      })
    ).json()) as { result: string };
    const later = structuredClone(deployment) as { genesis: { blockNumber: number } };
    later.genesis.blockNumber = Number(BigInt(head.result)) + 1_000;
    const efs = createEfs({
      rpcs: [fixture.rpcUrl],
      deployment: later,
      reads: { behindWaitMs: 0 },
    });
    const pin = await efs.pin();
    expect(pin).toMatchObject({
      status: "UNKNOWN",
      reason: { code: "BEHIND", retry: "transient" },
    });
  });
  it("one endpoint saying no code fails over: an honest endpoint with the code verifies", async () => {
    // The first endpoint answers the code probe and describe() as if nothing were deployed.
    const lying: FetchLike = async (url, init) => {
      const res = await globalThis.fetch(url, init as RequestInit);
      let text = await res.text();
      if (url.includes("127.0.0.1")) {
        const asked = [JSON.parse(init.body ?? "null")].flat() as {
          id: number;
          method: string;
          params?: { to?: string }[];
        }[];
        const out = [JSON.parse(text)].flat().map((a: { id: number; result?: string }) => {
          const q = asked.find((x) => x.id === a.id);
          if (q?.method !== "eth_call" || typeof a.result !== "string") return a;
          // describe(): no code answers 0x; the probe: a zero word, then every code hash zero.
          return {
            ...a,
            result: q.params?.[0]?.to ? "0x" : `0x${"0".repeat(a.result.length - 2)}`,
          };
        });
        text = JSON.stringify(Array.isArray(JSON.parse(init.body ?? "null")) ? out : out[0]);
      }
      return {
        ok: res.ok,
        status: res.status,
        headers: res.headers,
        text: async () => text,
        arrayBuffer: async () => new ArrayBuffer(0),
      };
    };
    const other = fixture.rpcUrl.replace("127.0.0.1", "localhost");
    const pin = await createEfs({ rpcs: [fixture.rpcUrl, other], deployment, fetch: lying }).pin();
    expect(pin.status).toBe("VERIFIED");
    expect(pin.evidence.attempts.map((a) => [new URL(a.endpoint).hostname, a.outcome])).toEqual([
      ["127.0.0.1", "FAILED"],
      ["localhost", "OK"],
    ]);
  });
  it("fails over from a dead endpoint and from one on the wrong chain", async () => {
    const pin = await createEfs({
      rpcs: ["http://127.0.0.1:1", fixture.rpcUrl],
      deployment,
      timeoutMs: 2000,
    }).pin();
    expect(pin.status).toBe("VERIFIED");
    expect(pin.evidence.attempts.map((a) => a.outcome)).toEqual(["FAILED", "OK"]);
  });

  it("every pin checks every code hash in one small call, and catches a changed implementation or code", async () => {
    let lie: "slot" | "code" | null = null;
    const methods: string[] = [];
    type Req = { id: number; method: string; params: [{ to?: string }] };
    const wrapped: FetchLike = async (url, init) => {
      const body = JSON.parse(init.body ?? "null") as Req[] | Req;
      const reqs = Array.isArray(body) ? body : [body];
      methods.push(...reqs.map((r) => r.method));
      const res = await fetch(url, init as RequestInit);
      let text = await res.text();
      if (lie) {
        const ids = new Set(
          reqs
            .filter((r) =>
              lie === "slot"
                ? r.method === "eth_getStorageAt"
                : r.method === "eth_call" && r.params[0]?.to === undefined,
            )
            .map((r) => r.id),
        );
        const parsed = JSON.parse(text) as
          | { id: number; result?: string }[]
          | { id: number; result?: string };
        for (const item of Array.isArray(parsed) ? parsed : [parsed]) {
          if (!ids.has(item.id) || !item.result) continue;
          item.result =
            lie === "slot"
              ? `0x${"00".repeat(12)}${"11".repeat(20)}` // an upgrade: the slot names another implementation
              : `${item.result.slice(0, 2 + 4 * 64)}${"ee".repeat(32)}${item.result.slice(2 + 5 * 64)}`; // LensReader (after the zero word)
        }
        text = JSON.stringify(parsed);
      }
      return {
        ok: res.ok,
        status: res.status,
        headers: res.headers,
        text: async () => text,
        arrayBuffer: async () => new TextEncoder().encode(text).buffer,
      };
    };
    // A fresh client per check: verified pins are remembered per client (cache.test.ts covers that path), and
    // this test is about what each full verification checks.
    const fresh = () => createEfs({ rpcs: [fixture.rpcUrl], deployment, fetch: wrapped });
    for (let i = 0; i < 2; i++) {
      methods.length = 0;
      expect((await fresh().at("latest")).status).toBe("VERIFIED");
      expect(methods.filter((m) => m !== "eth_chainId").sort()).toEqual([
        "eth_call",
        "eth_call",
        "eth_getBlockByHash", // the pin guard (chain/basis.ts)
        "eth_getBlockByNumber",
        "eth_getStorageAt",
      ]);
    }
    lie = "slot";
    const upgraded = await fresh().at("latest");
    expect(upgraded.status === "MISMATCH" && upgraded.mismatches.map((m) => m.what)).toContain(
      "implementation (ERC-1967 slot)",
    );
    lie = "code";
    const swapped = await fresh().at("latest");
    expect(swapped.status === "MISMATCH" && swapped.mismatches.map((m) => m.what)).toEqual([
      "code: LensReader",
    ]);
    lie = null;
    expect((await fresh().at("latest")).status).toBe("VERIFIED");
  });
});
