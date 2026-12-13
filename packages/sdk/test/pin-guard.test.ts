// SPDX-License-Identifier: MIT
// The pin guard (PM 2026-12-11, Humanode Testnet 5): every batch of calls pinned at a block hash carries
// eth_getBlockByHash(pin, false) in the SAME HTTP batch, and is answered from only when that entry names the pin.
// Frontier (Substrate's EVM) runs eth_call at a hash it cannot map to a canonical block on its BEST block, with no
// error, and answers eth_getBlockByHash null for it; the doubles below answer as it does (source: humanode-network/
// frontier ff7ccb16, client/rpc/src/eth/execute.rs:120 and lib.rs native_block_id/load_hash; live check in the PM's
// shots/2026-12-11-frontier-pruned/note.md). No network: every endpoint is a fetch double.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  type CallRequest,
  callsAt,
  observed,
  PIN_WAITS_MS,
  type PinRef,
  readsIn,
  sendAt,
} from "../src/chain/basis.ts";
import { createPool, onEndpoint, type Session, type Step } from "../src/chain/pool.ts";
import {
  DEFAULT_MAX_BATCH,
  type Eip1193Like,
  eip1193Port,
  type FetchLike,
  httpPort,
  type RpcOutcome,
} from "../src/chain/rpc.ts";
import { createEfs } from "../src/client.ts";
import type { Hex } from "../src/core/hex.ts";
import { publishersAt } from "../src/files/publisher.ts";
import { prunedState } from "../src/tags/paging.ts";

const word = (n: bigint): Hex => `0x${n.toString(16).padStart(64, "0")}` as Hex;
const hashOf = (b: number): Hex => `0x${b.toString(16).padStart(2, "0").repeat(32)}` as Hex;
const HEAD = { number: 17_456_760n, hash: hashOf(0xd6) };
const RANDOM = hashOf(0xf5); // a hash no chain has
const CALL: CallRequest = { to: "0xca11bde05977b3631167028862be2a173976ca11", data: "0x42cbb15c" };

interface Req {
  id: number;
  method: string;
  params: unknown[];
}
type Block = { number: bigint; hash: Hex } | null;
/**
 * A node as Frontier answers it. `byHash(hash, n)` is what eth_getBlockByHash says the n-th time it is asked for
 * `hash` (from 1); `latest` is the best block. Every eth_call, at any block hash, is answered from the best block's
 * state with no error (the number it returns is the best block's), as Frontier does for a hash it cannot map.
 */
function frontier(o: { byHash: (hash: Hex, n: number) => Block; latest?: () => Block }) {
  const asked = new Map<string, number>();
  const bodies: Req[][] = [];
  const latest = o.latest ?? (() => HEAD);
  const answer = (r: Req): unknown => {
    if (r.method === "eth_chainId") return "0x1";
    if (r.method === "eth_getBlockByHash") {
      const h = String(r.params[0]).toLowerCase() as Hex;
      const n = (asked.get(h) ?? 0) + 1;
      asked.set(h, n);
      const b = o.byHash(h, n);
      return b && { number: `0x${b.number.toString(16)}`, hash: b.hash, timestamp: "0x1" };
    }
    if (r.method === "eth_getBlockByNumber") {
      const b = latest();
      return b && { number: `0x${b.number.toString(16)}`, hash: b.hash, timestamp: "0x1" };
    }
    if (r.method === "eth_call" || r.method === "eth_getCode") return word(latest()?.number ?? 0n); // the best block's state, whatever block was named
    throw new Error(`the double does not know ${r.method}`);
  };
  const fetch: FetchLike = async (_url, init) => {
    const sent = JSON.parse(init.body ?? "null") as Req | Req[];
    const list = Array.isArray(sent) ? sent : [sent];
    bodies.push(list);
    const outs = list.map((r) => ({ jsonrpc: "2.0", id: r.id, result: answer(r) }));
    const text = JSON.stringify(Array.isArray(sent) ? outs : outs[0]);
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      text: async () => text,
      arrayBuffer: async () => new ArrayBuffer(0),
    };
  };
  /** The HTTP bodies that carried an eth_call (the reads), in order. */
  const reads = () => bodies.filter((b) => b.some((r) => r.method === "eth_call"));
  return { fetch, bodies, reads };
}

/** A node that holds every block it is asked about: eth_getBlockByHash names the block asked for. */
const honest = () =>
  frontier({ byHash: (h) => ({ number: h === HEAD.hash ? HEAD.number : 5n, hash: h }) });

const read =
  (pin: PinRef, calls: readonly CallRequest[] = [CALL]) =>
  async (s: Session): Promise<Step<RpcOutcome[]>> => {
    const outs = await callsAt(s, pin, calls);
    const bad = outs.find((x) => !x.ok);
    return bad && !bad.ok
      ? { ok: false, retryElsewhere: true, reason: bad.reason }
      : { ok: true, value: outs };
  };
const poolOf = (...fetches: FetchLike[]) =>
  createPool(
    1,
    fetches.map((fetch, i) => httpPort(`https://node${i}.example`, { fetch, label: `node${i}` })),
  );

describe("publisher reads at a pin", () => {
  const deployment = JSON.parse(
    readFileSync(new URL("../fixtures/rpc/deployment.json", import.meta.url), "utf8"),
  );
  const basis = {
    chainId: 31337,
    blockHash: RANDOM,
    blockNumber: 5n,
    executionSet: "0x",
    endpoint: "test",
  } as const;
  const records = Array.from({ length: DEFAULT_MAX_BATCH + 1 }, (_, i) => ({
    id: word(BigInt(i + 1)),
  }));

  it("rejects an oversized first admission even without an admission high water", async () => {
    const node = honest();
    const efs = createEfs({ deployment, rpcs: ["https://node.example"], fetch: node.fetch });
    const result = await onEndpoint(poolOf(node.fetch), (s) =>
      publishersAt(efs, s, basis, [{ id: RANDOM, firstAdmission: 1n << 64n }]),
    );
    expect(result).toMatchObject({ ok: false, reason: { code: "RPC_ERROR" } });
    expect(node.reads()).toHaveLength(0);
  });

  it("stops header batches at the first pin refusal, even after a held batch", async () => {
    const node = frontier({ byHash: (h, n) => (n === 1 ? { hash: h, number: 5n } : null) });
    const efs = createEfs({ deployment, rpcs: ["https://node.example"], fetch: node.fetch });
    const port = httpPort("https://node.example", { fetch: node.fetch, maxBatch: 2 });
    const result = await onEndpoint(createPool(1, [port]), (s) =>
      publishersAt(efs, s, basis, records),
    );
    expect(node.reads()).toHaveLength(2);
    expect(result).toMatchObject({ ok: false, reason: { code: "PIN_NOT_HELD" } });
  });

  it("bounds unbatched provider work and stops after the refused page", async () => {
    let calls = 0;
    const provider: Eip1193Like = {
      request: async ({ method }) => {
        if (method === "eth_chainId") return "0x7a69";
        if (method === "eth_call") {
          calls++;
          return word(0n);
        }
        return { hash: HEAD.hash, number: "0x9" };
      },
    };
    const efs = createEfs({ deployment, rpcs: [{ provider }] });
    const result = await onEndpoint(efs._internal.pool, (s) =>
      publishersAt(efs, s, basis, records),
    );
    expect(result).toMatchObject({ ok: false, reason: { code: "PIN_NOT_HELD" } });
    expect(calls).toBe(DEFAULT_MAX_BATCH);
  });
});

describe("the pin guard: every pinned batch carries eth_getBlockByHash(pin) in the same HTTP batch", () => {
  it("an honest node: the guard goes first in the batch, the calls are answered, the guard is not among them", async () => {
    const node = honest();
    const r = await onEndpoint(poolOf(node.fetch), read(HEAD.hash, [CALL, CALL]));
    expect(r.ok).toBe(true);
    if (r.ok)
      expect(r.value).toEqual([
        { ok: true, result: word(HEAD.number) },
        { ok: true, result: word(HEAD.number) },
      ]);
    const [batch] = node.reads();
    expect(batch?.map((x) => x.method)).toEqual(["eth_getBlockByHash", "eth_call", "eth_call"]);
    expect(batch?.[0]?.params).toEqual([HEAD.hash, false]);
  });

  it("Frontier at an unmapped hash: calls answered from other state, getBlockByHash null → refused, never answered", async () => {
    const node = frontier({ byHash: () => null });
    const r = await onEndpoint(poolOf(node.fetch), read(RANDOM));
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toMatchObject({ code: "PIN_NOT_HELD", retry: "transient" });
      expect(r.reason.detail).toContain(RANDOM);
    }
    // The pin is not the node's newest head, so the batch is not sent again: one read batch, then a head check.
    expect(node.reads()).toHaveLength(1);
  });

  it("…and with a second endpoint that holds the pin, the read is answered there (tried elsewhere)", async () => {
    const bad = frontier({ byHash: () => null });
    const good = honest();
    const r = await onEndpoint(poolOf(bad.fetch, good.fetch), read(RANDOM));
    expect(r.ok && r.endpoint).toBe("node1");
    expect(r.attempts.map((a) => [a.endpoint, a.outcome, a.reason?.code])).toEqual([
      ["node0", "FAILED", "PIN_NOT_HELD"],
      ["node1", "OK", undefined],
    ]);
  });

  it("a balancer: a separate probe sees the block, the batch's own getBlockByHash does not → refused", async () => {
    const holds = honest(); // backend A, which a lone request reaches
    const lacks = frontier({ byHash: () => null }); // backend B, which the batch reaches
    const balancer: FetchLike = (url, init) =>
      (Array.isArray(JSON.parse(init.body ?? "null")) ? lacks : holds).fetch(url, init);
    const r = await onEndpoint(poolOf(balancer), async (s) => {
      const probe = await s.request("eth_getBlockByHash", [HEAD.hash, false]);
      expect(probe).toMatchObject({ ok: true, result: { hash: HEAD.hash } }); // the probe proves nothing
      return read(HEAD.hash)(s);
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason.code).toBe("PIN_NOT_HELD");
  });

  it("a block that is not the pin's (another hash, or the pin's hash at another number) → refused, not retried", async () => {
    const other = frontier({ byHash: () => ({ number: HEAD.number, hash: RANDOM }) });
    const r1 = await onEndpoint(poolOf(other.fetch), read(HEAD.hash));
    expect(!r1.ok && r1.reason.code).toBe("PIN_NOT_HELD");
    expect(other.reads()).toHaveLength(1);
    const renumbered = frontier({ byHash: (h) => ({ number: HEAD.number + 1n, hash: h }) });
    const r2 = await onEndpoint(
      poolOf(renumbered.fetch),
      read({ blockHash: HEAD.hash, blockNumber: HEAD.number }),
    );
    expect(!r2.ok && r2.reason.code).toBe("PIN_NOT_HELD");
    expect(renumbered.reads()).toHaveLength(1);
    // Known by hash only, the number cannot be checked; the hash still is.
    const r3 = await onEndpoint(poolOf(renumbered.fetch), read(HEAD.hash));
    expect(r3.ok).toBe(true);
  });

  it("a malformed block in the guard's answer is refused, never a throw; a field it does not judge is not its to refuse", async () => {
    const withBlock = (
      edit: (b: Record<string, unknown>) => Record<string, unknown>,
    ): FetchLike => {
      const node = honest();
      return async (url, init) => {
        const res = await node.fetch(url, init);
        const sent = JSON.parse(init.body ?? "null") as Req | Req[];
        if (!Array.isArray(sent)) return res; // the chain check
        const got = JSON.parse(await res.text()) as { id: number; result?: unknown }[];
        for (const o of got)
          if (sent.find((r) => r.id === o.id)?.method === "eth_getBlockByHash")
            o.result = edit(o.result as Record<string, unknown>);
        const text = JSON.stringify(got);
        return { ...res, text: async () => text };
      };
    };
    for (const bad of [
      { number: "0x" },
      { number: "" },
      { number: "1e3" },
      { hash: "0x12" },
      { hash: 7 },
    ]) {
      const r = await onEndpoint(poolOf(withBlock((b) => ({ ...b, ...bad }))), read(HEAD.hash));
      expect(!r.ok && r.reason.code, JSON.stringify(bad)).toBe("PIN_NOT_HELD");
    }
    // The timestamp is the block's reader's to check (planPublication signs from it): the guard answers the batch.
    const r = await onEndpoint(
      poolOf(withBlock((b) => ({ ...b, timestamp: "0x" }))),
      read(HEAD.hash),
    );
    expect(r.ok).toBe(true);
  });

  it("a guard entry the node refuses: the whole batch is refused with its reason, never answered", async () => {
    const node = honest();
    const refusing: FetchLike = async (url, init) => {
      const res = await node.fetch(url, init);
      const sent = JSON.parse(init.body ?? "null") as Req | Req[];
      if (!Array.isArray(sent)) return res; // the chain check
      const got = JSON.parse(await res.text()) as {
        id: number;
        result?: unknown;
        error?: unknown;
      }[];
      const g = sent.find((x) => x.method === "eth_getBlockByHash");
      for (const x of got)
        if (g && x.id === g.id) {
          delete x.result;
          x.error = { code: -32601, message: "the method eth_getBlockByHash does not exist" };
        }
      const text = JSON.stringify(got);
      return { ...res, text: async () => text };
    };
    const r = await onEndpoint(poolOf(refusing), read(HEAD.hash));
    expect(!r.ok && r.reason.code).toBe("RPC_ERROR");
  });

  it("a read larger than the endpoint's batch: every HTTP batch carries its own guard, first, within maxBatch", async () => {
    const node = honest();
    const port = httpPort("https://node.example", { fetch: node.fetch, maxBatch: 3 });
    const r = await onEndpoint(
      createPool(1, [port]),
      read(HEAD.hash, [CALL, CALL, CALL, CALL, CALL]),
    );
    expect(r.ok && r.value).toHaveLength(5);
    expect(node.reads().map((b) => b.map((x) => x.method.replace("eth_", "")))).toEqual([
      ["getBlockByHash", "call", "call"],
      ["getBlockByHash", "call", "call"],
      ["getBlockByHash", "call"],
    ]);
  });

  it("one refused piece refuses the whole read: no later piece is sent, no earlier answer is kept", async () => {
    const node = frontier({ byHash: (h, n) => (n === 1 ? { number: 5n, hash: h } : null) });
    const port = httpPort("https://node.example", { fetch: node.fetch, maxBatch: 2 });
    const r = await onEndpoint(createPool(1, [port]), async (s) => {
      const outs = await callsAt(s, RANDOM, [CALL, CALL, CALL]);
      return { ok: true, value: outs };
    });
    expect(r.ok && r.value.map((x) => x.ok)).toEqual([false, false, false]);
    expect(r.ok && r.value.map((x) => !x.ok && x.reason.code)).toEqual([
      "PIN_NOT_HELD",
      "PIN_NOT_HELD",
      "PIN_NOT_HELD",
    ]);
    expect(node.reads()).toHaveLength(2); // the first piece (held), the second (not); the third never sent
  });

  it("an endpoint with maxBatch 1 cannot batch: the guard goes as its own request, just before the call", async () => {
    const node = honest();
    const port = httpPort("https://node.example", { fetch: node.fetch, maxBatch: 1 });
    const r = await onEndpoint(createPool(1, [port]), read(HEAD.hash, [CALL, CALL]));
    expect(r.ok).toBe(true);
    expect(node.bodies.slice(1).map((b) => b.map((x) => x.method))).toEqual([
      ["eth_getBlockByHash"],
      ["eth_call"],
      ["eth_getBlockByHash"],
      ["eth_call"],
    ]);
  });

  it("an EIP-1193 provider (no batch): the guard is asked alongside, and refuses as it does over HTTP", async () => {
    const asked: string[] = [];
    const provider = (held: boolean): Eip1193Like => ({
      request: async ({ method, params }) => {
        asked.push(method);
        const p = params as unknown[];
        if (method === "eth_chainId") return "0x1";
        if (method === "eth_getBlockByHash")
          return held ? { number: "0x5", hash: p[0], timestamp: "0x1" } : null;
        if (method === "eth_getBlockByNumber") return { number: "0x9", hash: HEAD.hash };
        return word(9n);
      },
    });
    const ok = await onEndpoint(createPool(1, [eip1193Port(provider(true), {})]), read(RANDOM));
    expect(ok.ok).toBe(true);
    expect(asked).toEqual(["eth_chainId", "eth_getBlockByHash", "eth_call"]);
    const no = await onEndpoint(createPool(1, [eip1193Port(provider(false), {})]), read(RANDOM));
    expect(!no.ok && no.reason.code).toBe("PIN_NOT_HELD");
  });

  it("the guard is not a read: readsIn counts a batch's calls, never its guard", async () => {
    const node = honest();
    const seen: number[] = [];
    await onEndpoint(poolOf(node.fetch), async (raw) => {
      const s: Session = {
        ...raw,
        send: (rq) => {
          seen.push(readsIn(rq), rq.length);
          return raw.send(rq);
        },
      };
      return read(HEAD.hash, [CALL, CALL])(s);
    });
    expect(seen).toEqual([2, 3]);
    expect(readsIn([{ method: "eth_call", params: [] }])).toBe(1);
  });

  it("sendAt guards a pinned eth_getCode / eth_getStorageAt batch too (Frontier answers them 0x at an unmapped hash)", async () => {
    const node = frontier({ byHash: () => null });
    const r = await onEndpoint(poolOf(node.fetch), async (s) => {
      const [out] = await sendAt(s, RANDOM, [
        { method: "eth_getCode", params: [CALL.to, { blockHash: RANDOM, requireCanonical: true }] },
      ]);
      return out?.ok
        ? { ok: true, value: out }
        : { ok: false, retryElsewhere: true, reason: out?.reason as never };
    });
    expect(!r.ok && r.reason.code).toBe("PIN_NOT_HELD");
  });
});

describe("the pin step: a node a moment behind its own mapping (the pin is its newest head)", () => {
  const lagging = (unmappedTries: number) =>
    frontier({ byHash: (h, n) => (h === HEAD.hash && n > unmappedTries ? HEAD : null) });

  it(`the bound is ${PIN_WAITS_MS.length + 1} sends at the same pin, ${PIN_WAITS_MS.join(" then ")} ms apart`, () => {
    expect(PIN_WAITS_MS).toEqual([500, 1000]);
  });

  it("getBlockByHash null at the head for the first tries, then the block: answered at the same pin", async () => {
    const node = lagging(PIN_WAITS_MS.length); // mapped on the last try
    const started = Date.now();
    const r = await onEndpoint(poolOf(node.fetch, honest().fetch), read(HEAD.hash));
    expect(r.ok && r.endpoint).toBe("node0"); // the same endpoint, never elsewhere
    expect(r.attempts).toHaveLength(1);
    const reads = node.reads();
    expect(reads).toHaveLength(PIN_WAITS_MS.length + 1);
    for (const b of reads) expect(b[0]?.params[0]).toBe(HEAD.hash); // every try at the same pin
    expect(Date.now() - started).toBeGreaterThanOrEqual(
      PIN_WAITS_MS.reduce((a, b) => a + b, 0) - 50,
    );
  });

  it("one unmapped try: answered on the second, after the first wait only", async () => {
    const node = lagging(1);
    const r = await onEndpoint(poolOf(node.fetch, honest().fetch), read(HEAD.hash));
    expect(r.ok && r.endpoint).toBe("node0");
    expect(node.reads()).toHaveLength(2);
  });

  it("never mapped within the bound: PIN_NOT_HELD, after exactly the bound's sends", async () => {
    const node = lagging(Number.POSITIVE_INFINITY);
    const r = await onEndpoint(poolOf(node.fetch), read(HEAD.hash));
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toMatchObject({ code: "PIN_NOT_HELD", retry: "transient" });
      expect(r.reason.detail).toMatch(/newest head/);
    }
    expect(node.reads()).toHaveLength(PIN_WAITS_MS.length + 1);
  });

  it("…then the next endpoint is tried", async () => {
    const node = lagging(Number.POSITIVE_INFINITY);
    const r = await onEndpoint(poolOf(node.fetch, honest().fetch), read(HEAD.hash));
    expect(r.ok && r.endpoint).toBe("node1");
    expect(node.reads()).toHaveLength(PIN_WAITS_MS.length + 1);
  });

  it("an observer (observed) is told what sendAt returned, once: never the discarded try, its resend's twin, or the head read", async () => {
    const node = lagging(1);
    const told: { methods: string[]; ok: boolean[] }[] = [];
    let calls = 0;
    const r = await onEndpoint(poolOf(node.fetch), (s) =>
      read(HEAD.hash, [CALL, CALL])(
        observed(
          observed(s, (rq) => {
            calls += readsIn(rq);
          }),
          (rq, outs) => told.push({ methods: rq.map((x) => x.method), ok: outs.map((o) => o.ok) }),
        ),
      ),
    );
    expect(r.ok).toBe(true);
    expect(node.reads()).toHaveLength(2); // the discarded try and its resend were both sent
    expect(told).toEqual([{ methods: ["eth_call", "eth_call"], ok: [true, true] }]);
    expect(calls).toBe(2); // both observers, nested: the two calls the read used
  });

  it("…and a refused batch is told once, as the refusal sendAt returned", async () => {
    const node = lagging(Number.POSITIVE_INFINITY);
    const told: string[][] = [];
    await onEndpoint(poolOf(node.fetch), (s) =>
      read(HEAD.hash)(
        observed(s, (_rq, outs) =>
          told.push(outs.map((o) => (o.ok ? "ok" : `${o.kind}:${o.reason.code}`))),
        ),
      ),
    );
    expect(node.reads()).toHaveLength(PIN_WAITS_MS.length + 1);
    expect(told).toEqual([["transport:PIN_NOT_HELD"]]);
  });

  it("the caller's abort ends a wait at once", async () => {
    const node = lagging(Number.POSITIVE_INFINITY);
    const ctl = new AbortController();
    setTimeout(() => ctl.abort(), 50);
    const started = Date.now();
    await expect(
      onEndpoint(poolOf(node.fetch), read(HEAD.hash), { signal: ctl.signal }),
    ).rejects.toMatchObject({ code: "ABORTED" });
    expect(Date.now() - started).toBeLessThan(PIN_WAITS_MS[0] as number);
  });
});

describe("prunedState: the pruned-state wordings (PM 2026-12-11)", () => {
  const h = `0x${"ab".repeat(32)}`;
  it.each([
    `missing trie node ${h} (path ) state ${h} is not available`,
    "state at block #5 is pruned",
    "old data not available due to pruning",
    `state not available: ${h}`,
    `state is not available`,
    "header not found",
    "unknown block",
    `UnknownBlock: Header was not found in the database: ${h}`,
    `fetch runtime chain id failed: UnknownBlock("State already discarded for ${h}")`,
    `State already discarded for ${h}`,
    "failed to retrieve Runtime Api version",
    "historical state for block 5 is not available",
    `No state available for block ${h} (5)`,
  ])("matches %s", (m) => expect(prunedState(m)).toBe(true));
  it.each([
    "execution reverted",
    "VM Exception while processing transaction: revert",
    "invalid argument 0: hex string has odd length",
    "runtime error: Application(...)",
    "execution fatal: ...",
    `Expect block number from id: Number(999999)`,
  ])("does not match %s", (m) => expect(prunedState(m)).toBe(false));
});
