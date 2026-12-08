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
  counterKnown,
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
  contracts: Record<
    string,
    {
      abi: { type: string; name?: string }[];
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

  it("the gates the SDK lists are the artifact's addresses and code hashes", () => {
    const bio = art.contracts["BiomapperGate"]?.byChain ?? {};
    for (const [chain, g] of Object.entries(bio)) {
      const listed = KNOWN_GATES.find(
        (k) => k.chainId === Number(chain) && k.address === g.address.toLowerCase(),
      );
      expect(listed, `BiomapperGate on ${chain}`).toMatchObject({
        codehash: g.runtimeCodeHash.toLowerCase(),
        label: "VERIFIED_HUMANS",
        kind: "eligibility",
      });
    }
    const test = KNOWN_GATES.find(
      (k) => k.codehash === art.contracts["TestGate"]?.runtimeCodeHash?.toLowerCase(),
    );
    expect(test).toMatchObject({ label: "TEST", address: null, chainId: null });
  });

  it("the counter the SDK lists is the artifact's GatedPoll code", () => {
    const address = art.contracts["GatedPoll"]?.address;
    const codehash = art.contracts["GatedPoll"]?.runtimeCodeHash;
    const testGate = art.contracts["TestGate"]?.runtimeCodeHash;
    if (!address || !codehash || !testGate)
      throw new Error("the artifact lacks GatedPoll or TestGate");
    expect(KNOWN_COUNTERS).toEqual([
      expect.objectContaining({ address: address.toLowerCase(), codehash: codehash.toLowerCase() }),
    ]);
    expect(counterKnown(codehash)).toBe(true);
    expect(counterKnown(testGate)).toBe(false);
    expect(counterKnown(null)).toBe(false);
  });
});
