// SPDX-License-Identifier: MIT
// The contracts a poll would name, checked before it is published (PM 2026-12-11): is there code at the gate and (for
// a counter poll) the counter on the count chain, and what label would the poll get. One batch at one block, the same
// reads openPoll makes for the label (readLabel), so a form can say "no counter at that address on this chain" and
// show the label a reader will see, before anything is signed.
//
// On-chain twin: a contract can read the codes (EXTCODEHASH: zero for no account, keccak256 of nothing for an account
// without code) and match them against the same lists. TypeScript only: the label, which also needs the node's
// web3_clientVersion (R1), a fact no contract can see.
import type { Basis } from "../../chain/pool.js";
import type { Efs } from "../../client.js";
import { type CallOpts, misuse, type Reason } from "../../core/errors.js";
import { type Address, type Hex, isAddress, isWord, lower } from "../../core/hex.js";
import type { Evidence } from "../../deployment/pin.js";
import { basisAt, type CountChain, type CountReader, countChainOf, sideOf } from "./count.js";
import { type GateLabel, readLabel } from "./label.js";
import type { PollCount } from "./poll.js";

/** The code at one address, at the read's block. */
export type ContractCode =
  | { address: Address; status: "HAS_CODE"; codehash: Hex }
  | { address: Address; status: "NO_CODE" };

export interface PollContractsOpts extends CallOpts {
  /** Read at this basis (another read's), on the count chain. */
  basis?: Basis;
  /** A reader for the count chain, when that is not the client's (MISUSE without one, as on the poll calls). */
  count?: CountReader;
}

export type PollContractsResult =
  | {
      kind: "biomapper.pollContracts";
      status: "PRESENT";
      /** The count chain, read at `basis`. */
      chainId: number;
      countChain: CountChain;
      gate: ContractCode;
      /** A counter poll's counter. Absent for a tags poll. */
      counter?: ContractCode;
      /** The label a poll with this `count` would get (openPoll decides it from the same reads). */
      label: Exclude<GateLabel, { label: "UNKNOWN" }>;
      basis: Basis;
      evidence: Evidence;
    }
  | {
      kind: "biomapper.pollContracts";
      status: "UNKNOWN";
      reason: Reason;
      chainId: number;
      countChain: CountChain;
      basis?: Basis;
      evidence: Evidence;
    };

/** A poll's `count`, checked: MISUSE for anything encodePoll would refuse in it. */
function checked(count: PollCount): PollCount {
  const what = "checkPollContracts";
  const c = count as Partial<Record<string, unknown>> | null;
  if (typeof c !== "object" || c === null) throw misuse(`${what}: count is a poll's count`);
  if (c["kind"] !== "counter" && c["kind"] !== "tags")
    throw misuse(`${what}: count.kind must be counter or tags`);
  const chainId = c["chainId"];
  if (typeof chainId !== "number" || !Number.isSafeInteger(chainId) || chainId <= 0)
    throw misuse(`${what}: count.chainId must be a positive integer`);
  if (!isAddress(c["gate"])) throw misuse(`${what}: count.gate must be an address`);
  if (!isWord(c["scope"])) throw misuse(`${what}: count.scope must be a 32-byte word`);
  const gate = lower(c["gate"]);
  const scope = lower(c["scope"]);
  if (c["kind"] === "tags") return { kind: "tags", chainId, gate, scope };
  if (!isAddress(c["counter"])) throw misuse(`${what}: count.counter must be an address`);
  return { kind: "counter", chainId, counter: lower(c["counter"]), gate, scope };
}

const code = (address: Address, codehash: Hex | null | undefined): ContractCode =>
  codehash ? { address, status: "HAS_CODE", codehash } : { address, status: "NO_CODE" };

/**
 * The codes at a poll's gate and counter on its count chain, and the label the poll would get, read at one block.
 * For a form, before the poll is published (the module note has the on-chain twin). A read that fails is UNKNOWN with its reason, never NO_CODE. Bad input, and a count chain
 * that is not the client's with no reader for it, are MISUSE before anything is read.
 */
export async function checkPollContracts(
  efs: Efs,
  count: PollCount,
  o: PollContractsOpts = {},
): Promise<PollContractsResult> {
  const what = "checkPollContracts";
  const c = checked(count);
  const side = sideOf(efs, c.chainId, o.count, what);
  const kind = "biomapper.pollContracts" as const;
  const countChain = countChainOf(c.chainId);
  const b = await basisAt(side, o, what);
  if (!b.ok)
    return {
      kind,
      status: "UNKNOWN",
      reason: b.reason,
      chainId: c.chainId,
      countChain,
      evidence: b.evidence,
    };
  const basis = b.basis;
  const r = await readLabel(
    side,
    { gate: c.gate, scope: c.scope, counter: c.kind === "counter" ? c.counter : undefined },
    basis,
    o,
  );
  const evidence: Evidence = {
    attempts: [...b.evidence.attempts, ...r.evidence.attempts],
    requests: b.evidence.requests + r.evidence.requests,
  };
  if (r.label.label === "UNKNOWN")
    return {
      kind,
      status: "UNKNOWN",
      reason: r.label.reason,
      chainId: c.chainId,
      countChain,
      basis,
      evidence,
    };
  return {
    kind,
    status: "PRESENT",
    chainId: c.chainId,
    countChain,
    gate: code(r.gate.address, r.gate.codehash),
    ...(r.counter ? { counter: code(r.counter.address, r.counter.codehash) } : {}),
    label: r.label,
    basis,
    evidence,
  };
}
