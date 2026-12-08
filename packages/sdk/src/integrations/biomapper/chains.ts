// SPDX-License-Identifier: MIT
// Where Humanode's Biomapper lives, and which gates this SDK vouches for (PM 2026-12-08; contracts-v2
// docs/BIOMAPPER-VOTE.md, Part 1). Addresses are Humanode's published ones
// (https://docs.biomapper.hmnd.app/contract-addresses/); code hashes were read from the chain on 2026-12-08
// (contracts-v2 integrations/biomapper/research/probe-2026-12-08.log).
//
// A gate is labelled "verified humans" only when its chain, address AND code hash are on this list. Any other gate is
// "custom": the poll still counts, but nothing here says who may vote in it. A TEST entry may match by code hash
// alone (any address): its label only ever lowers trust, so a match anywhere is safe.
//
// Known limit: Humanode's contracts are proxies (2,148 and 2,206 bytes), so a code hash pins the proxy, not the
// implementation behind it. Humanode can upgrade what a verified address answers; this list cannot see that.
import type { Address, Hex } from "../../core/hex.js";

/** Biomapper's contracts on one chain. */
export interface BiomapperChain {
  chainId: number;
  name: string;
  /** Where people get biomapped (Humanode's app). A link for "verify with Biomapper"; never read by the SDK. */
  app: string;
  biomapper: Address;
  biomapperLog: Address;
  /** Multicall3, where the chain has it. */
  multicall3?: Address;
}

export const BIOMAPPER_CHAINS: Readonly<Record<number, BiomapperChain>> = Object.freeze({
  14853: {
    chainId: 14853,
    name: "Humanode Testnet 5",
    app: "https://testnet5.biomapper.hmnd.app/",
    biomapper: "0x82309c161ed219a0f36c5915a4a3e710b1141c7c",
    biomapperLog: "0x3f2b3e471b207475519989369d5e4f2cabd0a39f",
    multicall3: "0xca11bde05977b3631167028862be2a173976ca11",
  },
  5234: {
    chainId: 5234,
    name: "Humanode",
    app: "https://mainnet.biomapper.hmnd.app/",
    biomapper: "0x45e7f628efd31774de8299eabc80d73be3e751b3",
    biomapperLog: "0x877bb6c2d22918563c4688e68b62c2f678cc0bfd",
  },
});

/** Biomapper's contracts on `chainId`, or undefined where this SDK lists none. */
export function biomapperChain(chainId: number): BiomapperChain | undefined {
  return BIOMAPPER_CHAINS[chainId];
}

/**
 * How a gate asks its question.
 * - `biomapper-log`: the gate is a BiomapperLog itself. A reader asks it `generationBiomapping(account, scope) != 0`.
 * - `eligibility`: the gate answers `eligible(account, scope)` (the counter's gate seam).
 */
export type GateKind = "biomapper-log" | "eligibility";

/** One gate this SDK knows. `address` null: a TEST entry matched by code hash alone. */
export interface KnownGate {
  chainId: number | null;
  address: Address | null;
  codehash: Hex;
  label: "VERIFIED_HUMANS" | "TEST";
  kind: GateKind;
  name: string;
}

export const KNOWN_GATES: readonly KnownGate[] = Object.freeze([
  {
    chainId: 14853,
    address: "0x3f2b3e471b207475519989369d5e4f2cabd0a39f",
    codehash: "0x0ab983579708e4fad917e40fe39d1bbb2d46f655090182bf2eff604aeba9642b",
    label: "VERIFIED_HUMANS",
    kind: "biomapper-log",
    name: "Humanode Biomapper (Testnet 5)",
  },
  {
    chainId: 5234,
    address: "0x877bb6c2d22918563c4688e68b62c2f678cc0bfd",
    codehash: "0x705b7ef234767bd6917de9215955288b677c1ea7110e81e3d422d2b8f29589ad",
    label: "VERIFIED_HUMANS",
    kind: "biomapper-log",
    name: "Humanode Biomapper",
  },
  {
    // Humanode's MockBiomapperLog (@biomapper-sdk/mock 0.5.0, compiled for Shanghai): the local stand-in, or the mock
    // deployed as an ordinary contract for a rehearsal. Anyone can "biomap" anyone in it.
    chainId: null,
    address: null,
    codehash: "0x2926b8902d4143d1510fce2805610506d599d8004f80bda7a7256bf79b64fbf6",
    label: "TEST",
    kind: "biomapper-log",
    name: "Biomapper mock (test)",
  },
]);

/** What a poll's gate is, as far as this SDK can vouch. */
export type GateLabel =
  | { label: "VERIFIED_HUMANS" | "TEST"; kind: GateKind; name: string }
  | { label: "CUSTOM" };

/** The label for a gate whose code hash a read returned (codehash null: no code at the address). */
export function gateLabel(
  chainId: number,
  address: Address,
  codehash: Hex | null,
  known: readonly KnownGate[] = KNOWN_GATES,
): GateLabel {
  if (!codehash) return { label: "CUSTOM" };
  const a = address.toLowerCase();
  const h = codehash.toLowerCase();
  const exact = known.find(
    (g) => g.chainId === chainId && g.address === a && g.codehash === h && g.label !== "TEST",
  );
  if (exact) return { label: exact.label, kind: exact.kind, name: exact.name };
  const test = known.find(
    (g) =>
      g.label === "TEST" &&
      g.codehash === h &&
      (g.chainId === null || g.chainId === chainId) &&
      (g.address === null || g.address === a),
  );
  return test ? { label: "TEST", kind: test.kind, name: test.name } : { label: "CUSTOM" };
}
