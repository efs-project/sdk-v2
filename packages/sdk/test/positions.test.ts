// SPDX-License-Identifier: MIT
// positionsAt without a chain: the per-call budget by Lens size, the query hash's inputs, and every misuse refused
// before any request (the client points at a port nothing listens on).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { keccak256, toHex } from "viem";
import { describe, expect, it } from "vitest";
import { createEfs } from "../src/client.ts";
import { EfsFault } from "../src/core/errors.ts";
import type { Hex } from "../src/core/hex.ts";
import {
  LIST_MAX_BUDGET,
  listCallEntries,
  listQueryHash,
  positionsAt,
} from "../src/tags/positions.ts";

const deployment = JSON.parse(
  readFileSync(join(import.meta.dirname, "../fixtures/rpc/deployment.json"), "utf8"),
);
const word = (s: string) => keccak256(toHex(s)) as Hex;
const P = word("unit.purpose");
const S = word("unit.subject");
const A = word("unit.author.a");
const B = word("unit.author.b");
const LEDGER = "0x00000000000000000000000000000000000000e1" as Hex;

describe("positionsAt: the per-call budget", () => {
  it("falls with the Lens size, from the measured costs (limits register)", () => {
    expect([1, 2, 8, 32, 64].map(listCallEntries)).toEqual([92, 81, 45, 13, 5]);
  });

  it("is always 1 to the reader's MAX_BUDGET", () => {
    let last = LIST_MAX_BUDGET;
    for (let L = 0; L <= 256; L++) {
      const n = listCallEntries(L);
      expect(n).toBeGreaterThanOrEqual(1);
      expect(n).toBeLessThanOrEqual(last);
      last = n;
    }
    expect(listCallEntries(10_000)).toBe(1);
  });
});

describe("positionsAt: the query hash", () => {
  it("changes with the ledger, the Lens (order too), the purpose, the subject and the policy", () => {
    const base = listQueryHash(LEDGER, [A, B], P, S, "mask");
    const others = [
      listQueryHash("0x00000000000000000000000000000000000000e2" as Hex, [A, B], P, S, "mask"),
      listQueryHash(LEDGER, [B, A], P, S, "mask"),
      listQueryHash(LEDGER, [A], P, S, "mask"),
      listQueryHash(LEDGER, [A, B], S, S, "mask"),
      listQueryHash(LEDGER, [A, B], P, P, "mask"),
      listQueryHash(LEDGER, [A, B], P, S, "silence"),
    ];
    expect(new Set([base, ...others]).size).toBe(7);
  });
});

describe("positionsAt: misuse is refused before any request", () => {
  const efs = createEfs({ rpcs: ["http://127.0.0.1:9/"], deployment });
  const refuses = async (at: unknown, o: unknown, m: RegExp) => {
    const e = await positionsAt(efs, at as never, o as never).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(EfsFault);
    expect((e as EfsFault).code).toBe("MISUSE");
    expect((e as Error).message).toMatch(m);
  };
  const lens = [A];

  it("a purpose or subject that is not 32 bytes", async () => {
    await refuses({ purpose: "0x12", subject: S }, { lens }, /32 bytes/);
    await refuses({ purpose: P }, { lens }, /32 bytes/);
    await refuses(undefined, { lens }, /32 bytes/);
  });

  it("an unknown policy, and rows or entries below 1 or not whole", async () => {
    await refuses({ purpose: P, subject: S }, { lens, policy: "loud" }, /policy/);
    await refuses({ purpose: P, subject: S }, { lens, rows: 0 }, /rows/);
    await refuses({ purpose: P, subject: S }, { lens, entries: 1.5 }, /entries/);
  });

  it("a Lens past the deployment's size", async () => {
    const big = Array.from({ length: 65 }, (_, i) => word(`unit.author.${i}`));
    await refuses({ purpose: P, subject: S }, { lens: big }, /at most/);
  });

  it("a cursor of another version or another listing", async () => {
    const cursor = { v: 1, query: word("another"), next: "0x" };
    await refuses({ purpose: P, subject: S }, { lens, cursor }, /another listing/);
    await refuses(
      { purpose: P, subject: S },
      { lens, cursor: { ...cursor, v: 2 } },
      /another listing/,
    );
  });
});
