// SPDX-License-Identifier: MIT
// The integration's hand-written ABIs, key rule and gate list against contracts-v2's own artifact (integrations/poll,
// vendored at test/integration/biomapper/poll-artifacts.json): every function and error this SDK calls or decodes is
// the contract's, entry by entry; pollIdOf gives the contract's own vectors; the gates the SDK lists are the
// artifact's addresses and code hashes. A rebuilt contract that moves any of them fails here first.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { toFunctionSelector } from "viem";
import { describe, expect, it } from "vitest";
import type { Hex } from "../src/core/hex.ts";
import {
  eligibilityAbi,
  gatedPollAbi,
  KNOWN_COUNTERS,
  KNOWN_GATES,
  POLL_DOMAIN,
  pollIdOf,
} from "../src/integrations/biomapper/index.ts";

const art = JSON.parse(
  readFileSync(join(import.meta.dirname, "integration/biomapper/poll-artifacts.json"), "utf8"),
) as {
  pollDomain: Hex;
  pins: {
    counters: { chainId: number; address: Hex; runtimeCodeHash: Hex }[];
    gates: {
      chainId: number | "any";
      address: Hex;
      runtimeCodeHash: Hex;
      badge: "verified-humans" | "test";
      biomapperLog?: Hex;
      biomapperLogRuntimeCodeHash?: Hex;
    }[];
  };
  contracts: Record<
    string,
    {
      abi: AbiEntry[];
      selectors: Record<string, Hex>;
      errors: Record<string, Hex>;
      runtimeCodeHash?: Hex;
      address?: Hex;
      byChain?: Record<string, { address: Hex; runtimeCodeHash: Hex }>;
    }
  >;
  vectors: {
    name: string;
    poll: { author: Hex; gate: Hex; scope: Hex; choices: number; subject: Hex };
    pollId: Hex;
  }[];
};
type AbiParam = { type: string; components?: readonly AbiParam[] };
type AbiEntry = { type: string; name?: string; inputs?: readonly AbiParam[] };
const canonical = (p: AbiParam): string =>
  p.type.startsWith("tuple")
    ? `(${(p.components ?? []).map(canonical).join(",")})${p.type.slice(5)}`
    : p.type;
const signature = (e: AbiEntry): string =>
  `${e.name}(${(e.inputs ?? []).map(canonical).join(",")})`;
const strip = (e: unknown): unknown =>
  JSON.parse(JSON.stringify(e, (k, v) => (k === "internalType" ? undefined : v)));

describe("the integration matches contracts-v2's GatedPoll artifact", () => {
  it("every ABI entry the SDK uses is the contract's own", () => {
    const counter = art.contracts["GatedPoll"]?.abi ?? [];
    for (const mine of gatedPollAbi) {
      const theirs = counter.find((e) => e.type === mine.type && e.name === mine.name);
      expect(theirs, `${mine.type} ${mine.name}`).toBeDefined();
      expect(strip(theirs)).toMatchObject(strip(mine) as object);
    }
    for (const g of ["TestGate", "BiomapperGate"]) {
      const eligible = art.contracts[g]?.abi.find((e) => e.name === "eligible");
      expect(strip(eligible)).toMatchObject(strip(eligibilityAbi[0]) as object);
      expect(toFunctionSelector(eligibilityAbi[0])).toBe("0x10f5e014");
    }
  });

  it("pollIdOf gives every one of the contract's vectors", () => {
    expect(POLL_DOMAIN).toBe(art.pollDomain);
    expect(art.vectors.length).toBeGreaterThan(0);
    for (const v of art.vectors) expect(pollIdOf(v.poll), v.name).toBe(v.pollId);
  });

  it("every selector the SDK sends or decodes is the compiler's (keyed by full signature)", () => {
    const counter = art.contracts["GatedPoll"];
    if (!counter) throw new Error("the artifact lacks GatedPoll");
    for (const mine of gatedPollAbi) {
      const sig = signature(mine as AbiEntry);
      const table = mine.type === "error" ? counter.errors : counter.selectors;
      expect(table[sig], sig).toBeDefined();
      expect(toFunctionSelector(sig), sig).toBe(table[sig]);
    }
    for (const g of ["TestGate", "BiomapperGate"])
      expect(art.contracts[g]?.selectors["eligible(address,bytes32)"]).toBe(
        toFunctionSelector(signature(eligibilityAbi[0] as AbiEntry)),
      );
  });

  it("the gates the SDK lists are the artifact's pins, and no more", () => {
    expect(art.pins.gates.length).toBeGreaterThan(0);
    for (const pin of art.pins.gates) {
      const codehash = pin.runtimeCodeHash.toLowerCase();
      if (pin.badge === "verified-humans") {
        const listed = KNOWN_GATES.find(
          (k) => k.chainId === pin.chainId && k.address === pin.address.toLowerCase(),
        );
        // PM ruling 2026-12-08 (after this artifact): Testnet 5's Biomapper is not a real check, so the SDK lowers its
        // gate to TEST. Lowering a label is the safe side; the pin itself (address, code, log) is unchanged.
        expect(listed, `gate ${pin.address}`).toMatchObject({
          codehash,
          label: pin.chainId === 14853 ? "TEST" : "VERIFIED_HUMANS",
          kind: "eligibility",
          log: {
            address: pin.biomapperLog?.toLowerCase(),
            codehash: pin.biomapperLogRuntimeCodeHash?.toLowerCase(),
          },
        });
      } else {
        // a TEST pin is matched by code hash alone here: a TEST label only ever lowers trust
        const listed = KNOWN_GATES.find((k) => k.codehash === codehash);
        expect(listed, `gate ${pin.address}`).toMatchObject({ label: "TEST", kind: "eligibility" });
      }
    }
    const eligibilityGates = KNOWN_GATES.filter((k) => k.kind === "eligibility");
    for (const k of eligibilityGates)
      expect(
        art.pins.gates.some((p) => p.runtimeCodeHash.toLowerCase() === k.codehash),
        `${k.name} is pinned by the artifact`,
      ).toBe(true);
  });

  it("the counter the SDK lists is the artifact's GatedPoll code", () => {
    const codehash = art.contracts["GatedPoll"]?.runtimeCodeHash;
    const testGate = art.contracts["TestGate"]?.runtimeCodeHash;
    if (!codehash || !testGate) throw new Error("the artifact lacks GatedPoll or TestGate");
    // Every pinned counter (Testnet 5's, mainnet's) is GatedPoll's code, and there is at least one.
    expect(art.pins.counters.length).toBeGreaterThan(0);
    expect(art.pins.counters.map((c) => c.runtimeCodeHash.toLowerCase())).toEqual(
      art.pins.counters.map(() => codehash.toLowerCase()),
    );
    expect(KNOWN_COUNTERS).toEqual(
      art.pins.counters.map((c) =>
        expect.objectContaining({
          chainId: c.chainId,
          address: c.address.toLowerCase(),
          codehash: c.runtimeCodeHash.toLowerCase(),
        }),
      ),
    );
    expect(testGate.toLowerCase()).not.toBe(codehash.toLowerCase());
  });
});
