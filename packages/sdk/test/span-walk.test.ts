// SPDX-License-Identifier: MIT
// The span walk (spanRange) has no depth cap (PM 2026-12-08: a bound that refuses data the chain holds, with no way
// past it, is not acceptable). Its one bound is the node budget, a default the caller raises (spanReadsPerChunk): it
// keeps a read's RPC calls in proportion to the bytes asked for. Records come from a stub here (content/records.ts),
// so a tree of any shape can be built without a chain.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sha256 } from "viem";
import { describe, expect, it, vi } from "vitest";
import type { Hex } from "../src/core/hex.ts";

const store = new Map<string, { typeId: Hex; body: Uint8Array }>();
vi.mock("../src/content/records.ts", async (original) => {
  const real = await original<typeof import("../src/content/records.ts")>();
  return {
    ...real,
    readRecords: async (_s: unknown, _d: unknown, _b: unknown, ids: readonly Hex[]) => ({
      ok: true,
      value: ids.map((id) => {
        const r = store.get(id);
        return r
          ? { id, status: "PRESENT", typeId: r.typeId, length: r.body.length, body: r.body }
          : { id, status: "ABSENT_PROVEN", typeId: `0x${"0".repeat(64)}`, length: 0 };
      }),
    }),
  };
});
const { createEfs } = await import("../src/client.ts");
const { SPAN_READS_PER_CHUNK, spanRange, spanReadsOf } = await import("../src/files/bytes.ts");

const deployment = JSON.parse(
  readFileSync(join(import.meta.dirname, "../fixtures/rpc/deployment.json"), "utf8"),
) as { typeIds: Record<string, Hex> };
const efs = createEfs({ rpcs: ["http://127.0.0.1:1"], deployment: deployment as never });
const BYTES = deployment.typeIds["files-bytes/1"] as Hex;
const SPAN = deployment.typeIds["files-span/1"] as Hex;

let n = 0;
/** A stored record under a fresh id (ids only need to be distinct here: the stub serves them). */
const put = (typeId: Hex, body: Uint8Array): Hex => {
  const id = `0x${(++n).toString(16).padStart(64, "0")}` as Hex;
  store.set(id, { typeId, body });
  return id;
};
const chunk = (payload: Uint8Array) => {
  const body = new Uint8Array(32 + payload.length);
  body.set(Buffer.from(sha256(payload).slice(2), "hex"), 0);
  body.set(payload, 32);
  return put(BYTES, body);
};
const word = (x: bigint) => Buffer.from(x.toString(16).padStart(64, "0"), "hex");
const span = (left: Hex, right: Hex, length: bigint) =>
  put(
    SPAN,
    new Uint8Array([
      ...Buffer.from(left.slice(2), "hex"),
      ...Buffer.from(right.slice(2), "hex"),
      ...word(length),
    ]),
  );
/** A chain `levels` spans deep: each span's left child is a one-byte chunk, the last right child too. */
const chain = (levels: number) => {
  let right = chunk(new Uint8Array([levels % 256]));
  let length = 1n;
  for (let i = levels - 1; i >= 0; i--) {
    right = span(chunk(new Uint8Array([i % 256])), right, length + 1n);
    length += 1n;
  }
  return { root: right, length };
};
const walk = (root: Hex, offset: bigint, length: bigint, reads?: number) =>
  spanRange(
    { efs, requests: 0 },
    {} as never,
    { blockHash: `0x${"0".repeat(64)}` } as never,
    root,
    offset,
    length,
    reads,
  );

describe("the span walk: no depth cap, one raisable node budget", () => {
  it("a tree deeper than 64 levels reads (the depth cap is gone)", async () => {
    const t = chain(70);
    const r = await walk(t.root, t.length - 1n, 1n);
    expect(r).toEqual({ ok: true, value: new Uint8Array([70]) });
  });

  it("past the default budget the read is refused, naming the option; raised, it reads", async () => {
    const t = chain(120); // the last byte costs two reads a level: past 3 × 65
    const short = await walk(t.root, t.length - 1n, 1n);
    expect(short).toMatchObject({ ok: false, reason: { code: "LIMIT_EXCEEDED" } });
    expect(short.ok ? "" : short.reason.detail).toMatch(/spanReadsPerChunk/);
    expect(await walk(t.root, t.length - 1n, 1n, 100)).toEqual({
      ok: true,
      value: new Uint8Array([120]),
    });
  });

  it("the budget is a default with its reason: 65 reads per 8,160-byte chunk asked for", () => {
    expect(SPAN_READS_PER_CHUNK).toBe(65);
    expect(spanReadsOf({})).toBe(65);
    expect(spanReadsOf({ spanReadsPerChunk: 1000 })).toBe(1000);
    for (const bad of [0, -1, 2.5, Number.NaN])
      expect(() => spanReadsOf({ spanReadsPerChunk: bad })).toThrow(/spanReadsPerChunk/);
  });
});
