// SPDX-License-Identifier: MIT
// Where a local rehearsal chain's test poll contracts sit (PM 2026-12-11): contracts-v2 integrations/poll's TestGate
// and GatedPoll, at their CREATE2 addresses through Arachnid's factory (salt keccak256("efs.integrations.poll/1"),
// the vendored poll artifact). Facts only: no reads, no keys, no RPC rule. The client keeps its own dev config and its
// "local RPC only" rule; this says which addresses and code hashes that config names.
//
// On-chain twin: a contract can hold the same four constants (a CREATE2 address is fixed by the factory, the salt and
// the code). Nothing here decides meaning: the label still comes from openPoll's reads.
//
// The runtimes (815 and 2,852 bytes) are not here: they would add about 2.2 kB gzipped to every app that imports
// this integration, for a rehearsal-only fact. A rehearsal that installs the code reads it from the artifact.
import type { Address, Hex } from "../../core/hex.js";
import { KNOWN_COUNTERS, KNOWN_GATES } from "./chains.js";

/** The test gate and counter a local rehearsal chain uses, and the code hashes they must have. */
export interface LocalTestPoll {
  /** contracts-v2 TestGate: anyone can make any account eligible. Labelled TEST by its code hash, anywhere. */
  gate: Address;
  /** contracts-v2 GatedPoll. */
  counter: Address;
  gateCodehash: Hex;
  counterCodehash: Hex;
  /** The TestGate's runtime code, where the entry that returned this carries it (never this one). */
  gateRuntime?: Hex;
  /** GatedPoll's runtime code, where the entry that returned this carries it (never this one). */
  counterRuntime?: Hex;
}

/** TestGate's CREATE2 address (contracts-v2 integrations/poll, Arachnid's factory). */
const TEST_GATE: Address = "0x1cd163bebb14fa3bde75a290a32e15e8b1ff6270";
/** GatedPoll's CREATE2 address (the same factory and salt: the address KNOWN_COUNTERS lists on Testnet 5). */
const GATED_POLL: Address = "0x9011b7c70d4e433251d37be9bde23ae90e4c20e8";

/**
 * Where a local rehearsal chain's TestGate and GatedPoll sit, and their code hashes. For local rehearsal chains only
 * (anvil, Hardhat): put the code there (anvil_setCode, or a CREATE2 deploy), then publish a poll naming these. The code
 * hashes are the ones the SDK lists (KNOWN_GATES' test gate, KNOWN_COUNTERS), so a poll on them opens as TEST. Pure:
 * no reads. A fresh frozen object on every call.
 */
export function localTestPoll(): LocalTestPoll {
  const gate = KNOWN_GATES.find((g) => g.label === "TEST" && g.address === null && !g.log);
  const counter = KNOWN_COUNTERS[0];
  // both are in the shipped lists; test/biomapper-pollkit.test.ts checks them against the artifact
  return Object.freeze({
    gate: TEST_GATE,
    counter: GATED_POLL,
    gateCodehash: gate?.codehash as Hex,
    counterCodehash: counter?.codehash as Hex,
  });
}
