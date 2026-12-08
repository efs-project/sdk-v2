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

/** Biomapper on each chain this SDK knows, by chain id (Humanode's published addresses). */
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
  /**
   * A gate that asks another contract (a Biomapper gate asks its BiomapperLog) is verified only while that contract's
   * code hash is this one too. Its address is in the gate's own code (an immutable), so the gate's code hash pins
   * which log it asks; this pins what answers there. A chain that puts other code at the log's address (a local chain
   * with the stand-in, using the real chain's id) gets TEST or CUSTOM, never verified humans.
   */
  log?: { address: Address; codehash: Hex };
}

/** The gates this SDK vouches for (VERIFIED_HUMANS) or marks as tests (TEST); see gateLabel. */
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
    // contracts-v2 integrations/poll BiomapperGate for Testnet 5's log, at its CREATE2 address (Arachnid's factory,
    // salt keccak256("efs.integrations.poll/1")). Listed before it is deployed: until then there is no code there, and
    // a gate with no code is CUSTOM.
    chainId: 14853,
    address: "0x4741486a36483d4de6f42cd57f5fd9e712ea90e6",
    codehash: "0xf97cb0177c5ed7c14b236eab632f27f0389d01f138ea6aef00fe8e58f5997b0c",
    label: "VERIFIED_HUMANS",
    kind: "eligibility",
    name: "Humanode Biomapper (Testnet 5)",
    log: {
      address: "0x3f2b3e471b207475519989369d5e4f2cabd0a39f",
      codehash: "0x0ab983579708e4fad917e40fe39d1bbb2d46f655090182bf2eff604aeba9642b",
    },
  },
  {
    chainId: 5234,
    address: "0xa3e17ef924120e5d21882838bc616172bc2839f5",
    codehash: "0x33e4ce92e5f1c5bcb5b5c3529ebefaa1d1309e98acb9111305a42bab06e9734b",
    label: "VERIFIED_HUMANS",
    kind: "eligibility",
    name: "Humanode Biomapper",
    log: {
      address: "0x877bb6c2d22918563c4688e68b62c2f678cc0bfd",
      codehash: "0x705b7ef234767bd6917de9215955288b677c1ea7110e81e3d422d2b8f29589ad",
    },
  },
  {
    // contracts-v2 integrations/poll TestGate: anyone can make any account eligible. For rehearsals only.
    chainId: null,
    address: null,
    codehash: "0x1c475f5b5cc4f29425cfc9b9a9d32ea9641abde1e5f3f9dc60df002b2e56395f",
    label: "TEST",
    kind: "eligibility",
    name: "Test gate (anyone can allow anyone)",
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

/**
 * A counter this SDK vouches for. A poll file names its own counter, and code that is not this one could echo the poll
 * id and report any counts, so a gate keeps its label only in a poll whose counter has this code hash. Matched by code
 * hash alone, at any address: GatedPoll has no owner, no upgrade, no immutables and no SELFDESTRUCT, so its code is
 * the whole promise. `address` is its CREATE2 address (Arachnid's factory), for reference.
 */
export interface KnownCounter {
  address: Address;
  codehash: Hex;
  name: string;
}

/** The counters this SDK vouches for (see KnownCounter). */
export const KNOWN_COUNTERS: readonly KnownCounter[] = Object.freeze([
  {
    address: "0x9011b7c70d4e433251d37be9bde23ae90e4c20e8",
    codehash: "0x762ca740fd15bd78ebc75ef66de3c3f440cd33ef61f8e33242c5c5c8246571c9",
    name: "GatedPoll (contracts-v2 integrations/poll)",
  },
]);

/** Is this code hash (null: no code) a counter this SDK vouches for. */
export function counterKnown(
  codehash: Hex | null,
  known: readonly KnownCounter[] = KNOWN_COUNTERS,
): boolean {
  const h = codehash?.toLowerCase();
  return h !== undefined && known.some((c) => c.codehash === h);
}

/** What a poll's gate is, as far as this SDK can vouch. */
export type GateLabel =
  | { label: "VERIFIED_HUMANS" | "TEST"; kind: GateKind; name: string }
  | { label: "CUSTOM" };

/** The contract a listed gate asks, whose code a label also needs (null: none, or the gate is not listed). */
export function logOfGate(
  chainId: number,
  address: Address,
  known: readonly KnownGate[] = KNOWN_GATES,
): Address | null {
  const a = address.toLowerCase();
  return known.find((g) => g.chainId === chainId && g.address === a && g.log)?.log?.address ?? null;
}

/**
 * The label for a gate whose code hash a read returned (null: no code at the address). For a listed gate that asks a
 * log, `logCodehash` is that log's code hash at the same block (null: no code; undefined: not read, so not verified).
 */
export function gateLabel(
  chainId: number,
  address: Address,
  codehash: Hex | null,
  o: { logCodehash?: Hex | null; known?: readonly KnownGate[] } = {},
): GateLabel {
  if (!codehash) return { label: "CUSTOM" };
  const known = o.known ?? KNOWN_GATES;
  const a = address.toLowerCase();
  const h = codehash.toLowerCase();
  const exact = known.find(
    (g) => g.chainId === chainId && g.address === a && g.codehash === h && g.label !== "TEST",
  );
  if (exact) {
    if (!exact.log || o.logCodehash?.toLowerCase() === exact.log.codehash)
      return { label: exact.label, kind: exact.kind, name: exact.name };
    // the listed gate, asking other code: Humanode's mock is a test; anything else is no one's promise
    const mock = o.logCodehash
      ? known.find(
          (g) =>
            g.label === "TEST" &&
            g.kind === "biomapper-log" &&
            g.codehash === o.logCodehash?.toLowerCase(),
        )
      : undefined;
    return mock
      ? { label: "TEST", kind: exact.kind, name: `${exact.name}, asking ${mock.name}` }
      : { label: "CUSTOM" };
  }
  const test = known.find(
    (g) =>
      g.label === "TEST" &&
      g.codehash === h &&
      (g.chainId === null || g.chainId === chainId) &&
      (g.address === null || g.address === a),
  );
  return test ? { label: "TEST", kind: test.kind, name: test.name } : { label: "CUSTOM" };
}
