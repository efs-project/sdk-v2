// SPDX-License-Identifier: MIT
// createCountReader (PM 2026-12-08): a reader for the chain a poll is counted on, with its own endpoints. Its fee facts
// come from its own config or that chain's BIOMAPPER_CHAINS entry, never from the EFS deployment's chain profile.
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { createEfs } from "../src/client.ts";
import { EfsFault } from "../src/core/errors.ts";
import type { Hex } from "../src/core/hex.ts";
import {
  BIOMAPPER_CHAINS,
  KNOWN_COUNTERS,
  KNOWN_GATES,
  type KnownGate,
} from "../src/integrations/biomapper/chains.ts";
import { countSide, createCountReader } from "../src/integrations/biomapper/count.ts";

const misuse = (f: () => unknown) => {
  try {
    f();
  } catch (e) {
    return e instanceof EfsFault && e.code === "MISUSE";
  }
  return false;
};

describe("createCountReader", () => {
  it("refuses a chain id that is not a positive whole number, no endpoints, and a fee that is not wei", () => {
    for (const chainId of [0, -1, 1.5, Number.NaN, "5234" as unknown as number])
      expect(misuse(() => createCountReader({ chainId, rpcs: ["http://127.0.0.1:9/"] }))).toBe(
        true,
      );
    expect(misuse(() => createCountReader({ chainId: 5234, rpcs: [] }))).toBe(true);
    expect(
      misuse(() =>
        createCountReader({
          chainId: 5234,
          rpcs: ["http://127.0.0.1:9/"],
          fixedBaseFee: 1 as never,
        }),
      ),
    ).toBe(true);
    expect(
      misuse(() =>
        createCountReader({ chainId: 5234, rpcs: ["http://127.0.0.1:9/"], fixedBaseFee: -1n }),
      ),
    ).toBe(true);
  });

  it("Humanode's fixed fee comes from the chain's own entry, both networks: 715,000 gwei", () => {
    const fee = 715_000n * 10n ** 9n;
    expect(BIOMAPPER_CHAINS[5234]?.fixedBaseFee).toBe(fee);
    expect(BIOMAPPER_CHAINS[14853]?.fixedBaseFee).toBe(fee);
    expect(createCountReader({ chainId: 5234, rpcs: ["http://127.0.0.1:9/"] }).fixedBaseFee).toBe(
      fee,
    );
    // a chain this SDK does not list has no fixed fee unless the app says so
    expect(
      createCountReader({ chainId: 777, rpcs: ["http://127.0.0.1:9/"] }).fixedBaseFee,
    ).toBeUndefined();
    expect(
      createCountReader({ chainId: 777, rpcs: ["http://127.0.0.1:9/"], fixedBaseFee: 7n })
        .fixedBaseFee,
    ).toBe(7n);
  });

  it("mainnet has Multicall3 listed, as the PM read it", () => {
    expect(BIOMAPPER_CHAINS[5234]?.multicall3).toBe("0xca11bde05977b3631167028862be2a173976ca11");
  });

  it("a reader takes URLs only: a wallet could switch chains under it", () => {
    const provider = { request: async () => "0x1452" };
    expect(misuse(() => createCountReader({ chainId: 5234, rpcs: [{ provider }] }))).toBe(true);
  });

  it("the pinned lists are frozen all the way down: no entry can be relabelled after load", () => {
    const t5 = KNOWN_GATES.find((g) => g.chainId === 14853) as KnownGate;
    expect(Object.isFrozen(t5)).toBe(true);
    expect(() => {
      (t5 as { label: string }).label = "VERIFIED_HUMANS";
    }).toThrow(TypeError);
    expect(t5.label).toBe("TEST");
    expect(Object.isFrozen(KNOWN_GATES.find((g) => g.log)?.log)).toBe(true);
    expect(Object.isFrozen(KNOWN_COUNTERS[0])).toBe(true);
    expect(Object.isFrozen(BIOMAPPER_CHAINS[5234])).toBe(true);
  });

  it("a reader is frozen: its chain can't be changed after it was made", () => {
    const r = createCountReader({ chainId: 5234, rpcs: ["http://127.0.0.1:9/"] });
    expect(Object.isFrozen(r)).toBe(true);
  });
});

const COUNT_CHAIN = 14853;
const older = { number: "0x9", hash: `0x${"9".repeat(64)}` as Hex, timestamp: "0x10" };
const head = { number: "0xa", hash: `0x${"a".repeat(64)}` as Hex, timestamp: "0x11" };
const sibling = { ...head, hash: `0x${"b".repeat(64)}` as Hex };

function deferred<T>() {
  let resolve = (_value: T) => {};
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function withHeads(
  reply: (tag: string) => typeof head | Promise<typeof head>,
  second?: (tag: string) => typeof head,
) {
  const urls = ["http://127.0.0.1:9/", "http://127.0.0.1:10/"] as const;
  const efs = createEfs({
    deployment: JSON.parse(
      readFileSync(new URL("../fixtures/rpc/deployment.json", import.meta.url), "utf8"),
    ),
    rpcs: [urls[0]],
  });
  const fetch = vi.fn(async (url: string, init: { body?: string }) => {
    const { id, method, params } = JSON.parse(init.body ?? "null");
    if (method !== "eth_chainId" && method !== "eth_getBlockByNumber")
      throw new Error(`unexpected ${method}`);
    const result =
      method === "eth_chainId"
        ? `0x${COUNT_CHAIN.toString(16)}`
        : await (url === urls[1] && second ? second : reply)(params[0]);
    return new Response(JSON.stringify({ jsonrpc: "2.0", id, result }));
  });
  const reader = createCountReader({
    chainId: COUNT_CHAIN,
    rpcs: second ? urls : [urls[0]],
    fetch,
  });
  const side = countSide(efs, COUNT_CHAIN, reader, "count test");
  if (!side) throw new Error("missing count side");
  return { latest: side.latest, fetch };
}

describe("an external count reader's latest floor", () => {
  it.each([
    null,
    1,
    {},
    { blockNumber: 1 },
    { blockNumber: -1n },
    { blockNumber: 1n, blockHash: "0x0" },
  ])("rejects malformed atLeast (%s) without I/O", async (atLeast) => {
    const { latest, fetch } = withHeads(() => head);
    await expect(latest({ atLeast: atLeast as never })).rejects.toMatchObject({ code: "MISUSE" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("copies atLeast before awaiting RPC and tells apart a reorg from a wrong response height", async () => {
    const requested = { blockNumber: 9n, blockHash: sibling.hash };
    const { latest } = withHeads(
      () => head, // serves the wrong height when asked for block 9
      (tag) => (tag === "latest" ? head : older),
    );
    const result = latest({ atLeast: requested });
    requested.blockNumber = 100n;
    requested.blockHash = head.hash;
    expect(await result).toMatchObject({
      ok: true,
      basis: {
        endpoint: "http://127.0.0.1:10",
        blockNumber: 10n,
        reorgedSince: { blockNumber: 9n, blockHash: sibling.hash },
      },
      evidence: {
        attempts: [{ outcome: "FAILED", reason: { code: "RPC_ERROR" } }, { outcome: "OK" }],
        requests: 4,
      },
    });
  });

  it("checks the requested hash at equal height without another lookup and adopts a sibling", async () => {
    let next = head;
    const { latest } = withHeads(() => next);
    await latest({});
    next = sibling;
    expect(await latest({ atLeast: { blockNumber: 10n, blockHash: head.hash } })).toMatchObject({
      ok: true,
      basis: { blockHash: sibling.hash, reorgedSince: { blockNumber: 10n, blockHash: head.hash } },
      evidence: { requests: 1 },
    });
    next = older;
    vi.useFakeTimers();
    try {
      const pending = latest({});
      await vi.advanceTimersByTimeAsync(4000);
      expect(await pending).toMatchObject({
        ok: false,
        reason: { code: "BEHIND", floor: { blockNumber: 10n, blockHash: sibling.hash } },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not let a delayed historical hash check admit a head below a concurrent observation", async () => {
    let next = older;
    const started = deferred<void>();
    const history = deferred<typeof older>();
    const { latest } = withHeads(
      (tag) => {
        if (tag === "latest") return next;
        started.resolve();
        return history.promise;
      },
      (tag) => (tag === "latest" ? head : { ...older, number: "0x8" }),
    );
    const delayed = latest({ atLeast: { blockNumber: 8n, blockHash: older.hash } });
    const phase = await Promise.race([
      started.promise.then(() => "checking hash"),
      delayed.then(() => "finished"),
    ]);
    expect(phase).toBe("checking hash");
    next = head;
    expect(await latest({})).toMatchObject({ ok: true, basis: { blockNumber: 10n } });
    next = older;
    history.resolve({ ...older, number: "0x8" });
    expect(await delayed).toMatchObject({ ok: true, basis: { blockNumber: 10n } });
  });

  it("aborts while waiting for a behind endpoint rather than retrying to the deadline", async () => {
    const { latest } = withHeads(() => older);
    const abort = new AbortController();
    vi.useFakeTimers();
    try {
      const pending = latest({ atLeast: { blockNumber: 10n }, signal: abort.signal });
      await Promise.all([
        expect(pending).rejects.toMatchObject({ code: "ABORTED" }),
        vi.advanceTimersByTimeAsync(100).then(() => abort.abort()),
      ]);
    } finally {
      vi.useRealTimers();
    }
  });
});
