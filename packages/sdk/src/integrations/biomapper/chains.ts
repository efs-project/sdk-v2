// SPDX-License-Identifier: MIT
// Where Humanode's Biomapper lives, and which gates this SDK vouches for (PM 2026-12-08; contracts-v2
// docs/BIOMAPPER-VOTE.md, Part 1). Addresses are Humanode's published ones
// (https://docs.biomapper.hmnd.app/contract-addresses/); code hashes were read from the chain on 2026-12-08
// (contracts-v2 integrations/biomapper/research/probe-2026-12-08.log).
//
// The label itself is decided in label.ts from reads at one block (PM 2026-12-08, rules R1 to R4): these lists are
// what it matches against. VERIFIED_HUMANS entries match chain, address AND code hash; the TEST entry (the test gate)
// matches its code hash anywhere, because a TEST label only ever lowers trust. A CUSTOM entry is code this SDK
// recognises (Humanode's mock) and earns no label: it only says how to ask it.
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
  /** The chain's fixed base fee per gas, in wei, where it has one (read 2026-12-08: 715,000 gwei on both). */
  fixedBaseFee?: bigint;
}

/**
 * @internal Frozen all the way down: the labels rest on these lists (VERIFIED_HUMANS only for a listed entry, Testnet 5's TEST by
 * ruling), so no code sharing this module can relabel an entry or move a pin after load.
 */
export function deepFreeze<T>(o: T): T {
  if (o !== null && typeof o === "object" && !Object.isFrozen(o)) {
    for (const v of Object.values(o)) deepFreeze(v);
    Object.freeze(o);
  }
  return o;
}

/** 715,000 gwei: Humanode's fixed base fee per gas (Testnet 5 and mainnet, read 2026-12-08). */
const HUMANODE_FEE = 715_000n * 1_000_000_000n;

/** Biomapper on each chain this SDK knows, by chain id (Humanode's published addresses). */
export const BIOMAPPER_CHAINS: Readonly<Record<number, BiomapperChain>> = deepFreeze({
  14853: {
    chainId: 14853,
    name: "Humanode Testnet 5",
    app: "https://testnet5.biomapper.hmnd.app/",
    biomapper: "0x82309c161ed219a0f36c5915a4a3e710b1141c7c",
    biomapperLog: "0x3f2b3e471b207475519989369d5e4f2cabd0a39f",
    multicall3: "0xca11bde05977b3631167028862be2a173976ca11",
    fixedBaseFee: HUMANODE_FEE,
  },
  5234: {
    chainId: 5234,
    name: "Humanode",
    app: "https://mainnet.biomapper.hmnd.app/",
    biomapper: "0x45e7f628efd31774de8299eabc80d73be3e751b3",
    biomapperLog: "0x877bb6c2d22918563c4688e68b62c2f678cc0bfd",
    multicall3: "0xca11bde05977b3631167028862be2a173976ca11",
    fixedBaseFee: HUMANODE_FEE,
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
  /** CUSTOM: code this SDK recognises (so it knows how to ask it) that earns no label. */
  label: "VERIFIED_HUMANS" | "TEST" | "CUSTOM";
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

/** Testnet 5's Biomapper, named as what it is (PM 2026-12-08, from Humanode: not a real check on purpose). */
const TESTNET5_NAME =
  "Humanode Testnet 5 Biomapper (a test network's: not a real uniqueness check)";

/**
 * The gates this SDK vouches for (VERIFIED_HUMANS) or marks as tests (TEST); see gateLabel.
 *
 * PM ruling 2026-12-08: Humanode says Testnet 5's Biomapper is not a real check, on purpose (there is no mock: the real
 * one is on mainnet, 5234). Both Testnet 5 entries are TEST: they never earn VERIFIED_HUMANS.
 *
 * Mainnet's BiomapperGate (5234) is listed from the contracts poll artifact (contracts-v2 main e51cfe9,
 * pins.gates and safeFactory.byChain["5234"]): its address is predicted through the Safe singleton factory and is
 * "predicted" until James's deploy is recorded. Until its code is there, a gate with no code is CUSTOM, never
 * VERIFIED_HUMANS. Each entry is address AND code hash (R1): a code hash alone is no pin, as init code can pre-write
 * storage under the same runtime code (fake counts).
 */
export const KNOWN_GATES: readonly KnownGate[] = deepFreeze([
  {
    chainId: 14853,
    address: "0x3f2b3e471b207475519989369d5e4f2cabd0a39f",
    codehash: "0x0ab983579708e4fad917e40fe39d1bbb2d46f655090182bf2eff604aeba9642b",
    label: "TEST",
    kind: "biomapper-log",
    name: TESTNET5_NAME,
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
    label: "TEST",
    kind: "eligibility",
    name: TESTNET5_NAME,
    log: {
      address: "0x3f2b3e471b207475519989369d5e4f2cabd0a39f",
      codehash: "0x0ab983579708e4fad917e40fe39d1bbb2d46f655090182bf2eff604aeba9642b",
    },
  },
  {
    // contracts-v2 integrations/poll BiomapperGate for mainnet's log, at its address through the Safe singleton factory
    // (same salt; artifact pins.gates, predicted until James's deploy). No code there yet: CUSTOM until there is.
    chainId: 5234,
    address: "0xb16a3a4a25b9e120239648f54633b7dbdb452154",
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
    // deployed as an ordinary contract for a rehearsal. Anyone can "biomap" anyone in it. No label (R3): listed only
    // so a reader knows it is a log (how to ask it, and that a counter poll cannot use it as its gate).
    chainId: null,
    address: null,
    codehash: "0x2926b8902d4143d1510fce2805610506d599d8004f80bda7a7256bf79b64fbf6",
    label: "CUSTOM",
    kind: "biomapper-log",
    name: "Biomapper mock",
  },
]);

/**
 * A counter this SDK vouches for. A poll file names its own counter, and code that is not this one could echo the poll
 * id and report any counts. VERIFIED_HUMANS needs the counter's chain, address and code hash all to match (R1); TEST
 * needs its code hash to (GatedPoll has no owner, no upgrade, no immutables and no SELFDESTRUCT, so its code is the
 * whole promise wherever it runs).
 */
export interface KnownCounter {
  chainId: number;
  address: Address;
  codehash: Hex;
  name: string;
}

/**
 * The counters this SDK vouches for (see KnownCounter): contracts-v2 GatedPoll at its CREATE2 address. Mainnet's (5234)
 * is at its address through the Safe singleton factory, from the contracts poll artifact (contracts-v2 main e51cfe9,
 * predicted until James's deploy), beside its BiomapperGate in KNOWN_GATES; with both deployed, a poll counted on
 * mainnet earns VERIFIED_HUMANS (James 2026-12-08). No code at the address is never VERIFIED_HUMANS.
 */
export const KNOWN_COUNTERS: readonly KnownCounter[] = deepFreeze([
  {
    chainId: 14853,
    address: "0x9011b7c70d4e433251d37be9bde23ae90e4c20e8",
    codehash: "0x762ca740fd15bd78ebc75ef66de3c3f440cd33ef61f8e33242c5c5c8246571c9",
    name: "GatedPoll (contracts-v2 integrations/poll)",
  },
  {
    chainId: 5234,
    address: "0xa2e2791f822607072ee58ca8f4b1acb88dac9de8",
    codehash: "0x762ca740fd15bd78ebc75ef66de3c3f440cd33ef61f8e33242c5c5c8246571c9",
    name: "GatedPoll (contracts-v2 integrations/poll)",
  },
]);
