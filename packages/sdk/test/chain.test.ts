// SPDX-License-Identifier: MIT
import { describe, expect, it, vi } from "vitest";
import { createPool, limitsRefused, onEndpoint, type Session } from "../src/chain/pool.ts";
import {
  endpointOrigin,
  type FetchLike,
  httpPort,
  type RpcOutcome,
  type RpcPort,
} from "../src/chain/rpc.ts";
import { callsIn } from "../src/tags/filenames.ts";
import { held } from "./held.ts";

/** A fake port: `chain` is its chain id; `fail` makes every non-chainId call a transport failure. */
function fakePort(label: string, chain: number, fail = false): RpcPort & { calls: string[] } {
  const calls: string[] = [];
  return {
    label,
    calls,
    async send(requests) {
      return requests.map((r) => {
        calls.push(r.method);
        if (r.method === "eth_chainId") return { ok: true, result: `0x${chain.toString(16)}` };
        if (fail)
          return {
            ok: false,
            kind: "transport",
            reason: { code: "RPC_UNAVAILABLE", retry: "transient" },
          };
        return { ok: true, result: "0x01" };
      });
    },
  };
}

describe("endpoint pool", () => {
  it("fails over in order and records every attempt", async () => {
    const a = fakePort("a", 1, true);
    const b = fakePort("b", 1);
    const pool = createPool(1, [a, b]);
    const r = await onEndpoint(pool, async (s) => {
      const out = await s.request("eth_blockNumber", []);
      return out.ok
        ? { ok: true, value: out.result }
        : { ok: false, retryElsewhere: true, reason: out.reason };
    });
    expect(r.ok && r.value).toBe("0x01");
    expect(r.ok && r.endpoint).toBe("b");
    expect(r.attempts.map((x) => [x.endpoint, x.outcome])).toEqual([
      ["a", "FAILED"],
      ["b", "OK"],
    ]);
  });
  it("never reads from an endpoint on another chain", async () => {
    const wrong = fakePort("wrong", 5);
    const right = fakePort("right", 1);
    const pool = createPool(1, [wrong, right]);
    const r = await onEndpoint(pool, async () => ({ ok: true, value: 1 }));
    expect(r.ok && r.endpoint).toBe("right");
    expect(r.attempts[0]?.reason?.code).toBe("CHAIN_MISMATCH");
    expect(wrong.calls).toEqual(["eth_chainId"]);
  });
  it("stops on a non-retryable failure", async () => {
    const pool = createPool(1, [fakePort("a", 1), fakePort("b", 1)]);
    const r = await onEndpoint(pool, async () => ({
      ok: false,
      retryElsewhere: false,
      reason: { code: "X", retry: "never" },
    }));
    expect(r.ok).toBe(false);
    expect(r.attempts).toHaveLength(1);
  });
  // A size refusal of a call within the document's limits (PM ruling, 2026-12-04): one endpoint's is its fault and
  // the read moves on; LIMITS_MISMATCH (the document doesn't match the chain) only when every endpoint says so.
  const refuses = (who: readonly string[]) => async (s: { port: { label: string } }) =>
    who.includes(s.port.label)
      ? limitsRefused("refused within the document's limits")
      : { ok: true as const, value: s.port.label };
  it("a size refusal within the document's limits fails over", async () => {
    const pool = createPool(1, [fakePort("a", 1), fakePort("b", 1)]);
    const r = await onEndpoint(pool, refuses(["a"]));
    expect(r.ok && r.value).toBe("b");
    expect(r.attempts[0]?.reason?.code).toBe("LIMITS_MISMATCH");
  });
  it("ends LIMITS_MISMATCH, never retried, only when every endpoint refuses", async () => {
    const pool = createPool(1, [fakePort("a", 1), fakePort("b", 1)]);
    const r = await onEndpoint(pool, refuses(["a", "b"]));
    expect(r).toMatchObject({ ok: false, reason: { code: "LIMITS_MISMATCH", retry: "never" } });
    expect(r.attempts).toHaveLength(2);
  });
  // Only an endpoint that answered the read can contradict a refusal (v1 SDK dev review of 584cfc8, F1): one on the
  // wrong chain, unreachable or down never reached it, so it never turns a real mismatch into a transient fault.
  const read = (refusing: readonly string[]) => async (s: Session) => {
    if (refusing.includes(s.port.label))
      return limitsRefused("refused within the document's limits");
    const out = await s.request("eth_blockNumber", []);
    return out.ok
      ? { ok: true as const, value: "x" }
      : { ok: false as const, retryElsewhere: true, reason: out.reason };
  };
  it("an endpoint that never reached the read does not hide a mismatch", async () => {
    for (const ports of [
      [fakePort("w", 5), fakePort("b", 1), fakePort("c", 1)], // the wrong chain first
      [fakePort("a", 1, true), fakePort("b", 1), fakePort("c", 1)], // one dead, two honest that agree
      [fakePort("a", 1, true), fakePort("b", 1)], // down first
      [fakePort("b", 1), fakePort("a", 1, true)], // down last
    ]) {
      const r = await onEndpoint(createPool(1, ports), read(["b", "c"]));
      expect(r, ports.map((p) => p.label).join()).toMatchObject({
        ok: false,
        reason: { code: "LIMITS_MISMATCH", retry: "never" },
      });
    }
  });
  it("an endpoint that answered the read otherwise makes the refusal one endpoint's fault", async () => {
    const bad = (label: string): RpcPort => ({
      label,
      async send(requests) {
        return requests.map((r) =>
          r.method === "eth_chainId"
            ? { ok: true, result: "0x1" }
            : {
                ok: false,
                kind: "rpc",
                code: -32000,
                message: "bad",
                reason: { code: "RPC_ERROR", retry: "transient" },
              },
        ) as never;
      },
    });
    for (const ports of [
      [bad("x"), fakePort("b", 1)],
      [fakePort("b", 1), bad("x")],
    ]) {
      const r = await onEndpoint(createPool(1, ports), read(["b"]));
      expect(r.ok).toBe(false);
      expect(!r.ok && r.reason.code, ports.map((p) => p.label).join()).not.toBe("LIMITS_MISMATCH");
    }
  });
  it("no endpoint reached the read: the transport's reason, not LIMITS_MISMATCH", async () => {
    const r = await onEndpoint(createPool(1, [fakePort("w", 5), fakePort("a", 1, true)]), read([]));
    expect(r).toMatchObject({ ok: false, reason: { code: "RPC_UNAVAILABLE", retry: "transient" } });
  });
});

describe("http port", () => {
  it("labels endpoints by origin only, dropping credentials, paths and queries", () => {
    expect(endpointOrigin("https://user:secret@Eth.Example.org/v2/KEY123?apikey=x")).toBe(
      "https://eth.example.org",
    );
    expect(endpointOrigin("http://127.0.0.1:8545")).toBe("http://127.0.0.1:8545");
  });
  it("batches requests into one envelope and maps results by id", async () => {
    const bodies: unknown[] = [];
    const fetch: FetchLike = async (_url, init) => {
      const reqs = JSON.parse(init.body ?? "[]") as { id: number; method: string }[];
      bodies.push(reqs);
      const out = reqs
        .reverse()
        .map((r) =>
          r.method === "bad"
            ? { id: r.id, error: { code: -32601, message: "nope" } }
            : { id: r.id, result: r.method },
        );
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () => JSON.stringify(out),
        arrayBuffer: async () => new ArrayBuffer(0),
      };
    };
    const events: string[][] = [];
    const port = httpPort("https://node.example/key", {
      fetch,
      onRequest: (e) => events.push([...e.methods]),
    });
    const [x, y] = await port.send(
      [
        { method: "m1", params: [] },
        { method: "bad", params: [] },
      ],
      { timeoutMs: 1000 },
    );
    expect(x).toEqual({ ok: true, result: "m1" });
    expect(y?.ok === false && y.kind).toBe("rpc");
    expect(bodies).toHaveLength(1);
    expect(events).toEqual([["m1", "bad"]]);
    expect(port.label).toBe("https://node.example");
  });
  it("splits a read larger than the endpoint's batch into consecutive batches, results in the order asked", async () => {
    const sizes: number[] = [];
    const fetch: FetchLike = async (_url, init) => {
      const sent = JSON.parse(init.body ?? "[]");
      const list = Array.isArray(sent) ? sent : [sent];
      sizes.push(list.length);
      const out = list.map((r: { id: number; method: string }) => ({
        jsonrpc: "2.0",
        id: r.id,
        result: r.method,
      }));
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () => JSON.stringify(Array.isArray(sent) ? out : out[0]),
        arrayBuffer: async () => new ArrayBuffer(0),
      };
    };
    const requests = Array.from({ length: 95 }, (_, i) => ({ method: `m${i}`, params: [] }));
    const byDefault = await httpPort("https://node.example", { fetch }).send(requests, {
      timeoutMs: 1000,
    });
    expect(sizes).toEqual([40, 40, 15]); // DEFAULT_MAX_BATCH
    expect(byDefault.map((r) => r.ok && r.result)).toEqual(requests.map((r) => r.method));
    sizes.length = 0;
    await httpPort("https://node.example", { fetch, maxBatch: 50 }).send(requests, {
      timeoutMs: 1000,
    });
    expect(sizes).toEqual([50, 45]);
    expect(() => httpPort("https://node.example", { fetch, maxBatch: 0 })).toThrow(/maxBatch/);
  });
  /** A JSON-RPC batch reply echoing each request's method as its result. */
  const echo = (body: string | undefined) => {
    const sent = JSON.parse(body ?? "[]");
    const list: { id: number; method: string }[] = Array.isArray(sent) ? sent : [sent];
    const out = list.map((r) => ({ jsonrpc: "2.0", id: r.id, result: r.method }));
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      text: async () => JSON.stringify(Array.isArray(sent) ? out : out[0]),
      arrayBuffer: async () => new ArrayBuffer(0),
    };
  };
  const six = Array.from({ length: 6 }, (_, i) => ({ method: `m${i}`, params: [] }));
  it("gives a split read one deadline: a batch gets only what the earlier ones left", async () => {
    vi.useFakeTimers();
    try {
      const sizes: number[] = [];
      const fetch: FetchLike = (_url, init) => {
        sizes.push(JSON.parse(init.body ?? "[]").length);
        if (sizes.length === 2) return new Promise(() => {}); // batch 2 never answers
        return new Promise((resolve) => setTimeout(() => resolve(echo(init.body)), 150));
      };
      let done: RpcOutcome[] | undefined;
      void httpPort("https://node.example", { fetch, maxBatch: 2 })
        .send(six, { timeoutMs: 300 })
        .then((r) => {
          done = r;
        });
      await vi.advanceTimersByTimeAsync(299);
      expect(done).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      // One timeout in all (300 ms), never 150 + 300 for batch 2 on its own clock.
      expect(done).toBeDefined();
      expect(sizes).toEqual([2, 2]); // batch 3 is never sent
      const out = done as RpcOutcome[];
      expect(out.slice(0, 2)).toEqual([
        { ok: true, result: "m0" },
        { ok: true, result: "m1" },
      ]);
      for (const r of out.slice(2)) {
        expect(r.ok === false && r.kind).toBe("transport");
        expect(r.ok === false && r.reason.detail).toBe("timeout after 300 ms");
      }
    } finally {
      vi.useRealTimers();
    }
  });
  it("sends nothing after a batch that was not answered (transport, 429); an answered error carries on", async () => {
    const sizes: number[] = [];
    const down: FetchLike = async (_url, init) => {
      sizes.push(JSON.parse(init.body ?? "[]").length);
      if (sizes.length === 2)
        return {
          ok: false,
          status: 502,
          headers: { get: () => null },
          text: async () => "",
          arrayBuffer: async () => new ArrayBuffer(0),
        };
      return echo(init.body);
    };
    const out = await httpPort("https://node.example", { fetch: down, maxBatch: 2 }).send(six, {
      timeoutMs: 1000,
    });
    expect(sizes).toEqual([2, 2]);
    expect(out.map((r) => r.ok)).toEqual([true, true, false, false, false, false]);
    for (const r of out.slice(2)) expect(r).toEqual(out[2]);
    expect(out[2]?.ok === false && out[2].kind).toBe("transport");
    expect(out[2]?.ok === false && out[2].reason.detail).toBe("HTTP 502");

    // The endpoint's rate limit on a batch is the same: the next batch would only meet it again.
    sizes.length = 0;
    const limited: FetchLike = async (_url, init) => {
      sizes.push(JSON.parse(init.body ?? "[]").length);
      if (sizes.length === 2)
        return {
          ok: false,
          status: 429,
          headers: { get: () => null },
          text: async () => "",
          arrayBuffer: async () => new ArrayBuffer(0),
        };
      return echo(init.body);
    };
    const slow = await httpPort("https://node.example", { fetch: limited, maxBatch: 2 }).send(six, {
      timeoutMs: 1000,
    });
    expect(sizes).toEqual([2, 2]);
    for (const r of slow.slice(2)) expect(r.ok === false && r.kind === "rpc" && r.code).toBe(429);

    // A node's answer to one call (an error item) is that call's outcome: the next batch is still sent.
    sizes.length = 0;
    const answered: FetchLike = async (_url, init) => {
      const list: { id: number; method: string }[] = JSON.parse(init.body ?? "[]");
      sizes.push(list.length);
      const items = list.map((r) =>
        r.method === "m2"
          ? { jsonrpc: "2.0", id: r.id, error: { code: 3, message: "execution reverted" } }
          : { jsonrpc: "2.0", id: r.id, result: r.method },
      );
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () => JSON.stringify(items),
        arrayBuffer: async () => new ArrayBuffer(0),
      };
    };
    const mixed = await httpPort("https://node.example", { fetch: answered, maxBatch: 2 }).send(
      six,
      {
        timeoutMs: 1000,
      },
    );
    expect(sizes).toEqual([2, 2, 2]);
    expect(mixed.map((r) => r.ok)).toEqual([true, true, false, true, true, true]);
  });
  it("turns a timeout into a transport failure", async () => {
    const fetch: FetchLike = () => new Promise(() => {});
    const port = httpPort("https://slow.example", { fetch });
    const [r] = await port.send([{ method: "m", params: [] }], { timeoutMs: 20 });
    expect(r?.ok === false && r.kind).toBe("transport");
  });
});

describe("names reads take their batch size from the transport (PM 2026-12-08)", () => {
  const session = (maxBatch: number | undefined, sizes: number[]): Session => {
    const port = {
      label: "test",
      ...(maxBatch !== undefined ? { maxBatch } : {}),
      send: async () => [],
    };
    return {
      port,
      chainId: 1,
      send: async (rs: readonly { method: string; params: unknown[] }[]) => {
        sizes.push(rs.length);
        return rs.map((r) => ({
          ok: true as const,
          result: r.method === "eth_getBlockByHash" ? held(r.params, 0) : "0x",
        }));
      },
      request: async () => ({ ok: true as const, result: "0x" }),
    } as unknown as Session;
  };
  const calls = (n: number) =>
    Array.from({ length: n }, () => ({ to: `0x${"11".repeat(20)}`, data: "0x" }) as never);
  const HASH = `0x${"22".repeat(32)}` as const;

  it("httpPort says its batch size: the default, or the one configured", () => {
    expect(httpPort("https://node.example", {}).maxBatch).toBe(40);
    expect(httpPort("https://node.example", { maxBatch: 7 }).maxBatch).toBe(7);
  });

  it("callsIn sends one request per transport batch (its calls and the pin guard's entry), each with its own timeout", async () => {
    const sizes: number[] = [];
    const out = await callsIn(session(3, sizes), HASH, calls(7));
    expect(sizes).toEqual([3, 3, 3, 2]); // 2 calls + the guard, …, 1 call + the guard
    expect(out).toHaveLength(7);
  });

  it("a port with no batch (an EIP-1193 provider) goes 40 calls at a time, the HTTP default, each with the guard", async () => {
    const sizes: number[] = [];
    await callsIn(session(undefined, sizes), HASH, calls(95));
    expect(sizes).toEqual([41, 41, 16]);
  });
});
