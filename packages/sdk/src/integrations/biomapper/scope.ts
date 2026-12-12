// SPDX-License-Identifier: MIT
// The scope a new poll behind a gate takes (PM 2026-12-11), for a page that writes a poll. The gate's kind is decided
// from its code hash at one block, as the label recognises code (knownGateOf, KNOWN_GATES):
// - a Biomapper gate (a BiomapperLog, or a BiomapperGate in front of one): the log's current generation;
// - the test gate: the caller's scope, else scopeOfGeneration(1n);
// - anything else (no code, or code this SDK does not recognise): the caller's scope, else MISUSE.
// A read that fails is UNKNOWN, never a guessed scope.
//
// On-chain twin: a contract can do all of it (EXTCODEHASH against the same hashes, then generationsHead() on the log;
// BiomapperGate also answers currentScope()). TypeScript only: the default scope for the test gate, a convention.
import { sendAt } from "../../chain/basis.js";
import type { Basis } from "../../chain/pool.js";
import { onEndpoint } from "../../chain/pool.js";
import type { Efs } from "../../client.js";
import { type CallOpts, misuse, type Reason } from "../../core/errors.js";
import { type Address, type Hex, isAddress, isWord, lower } from "../../core/hex.js";
import type { Evidence } from "../../deployment/pin.js";
import { currentGeneration } from "./check.js";
import { basisAt, type CountReader, countSide } from "./count.js";
import { codeHash, knownGateOf } from "./label.js";
import { scopeOfGeneration } from "./poll.js";

/** What a gate is, for its scope: a Biomapper gate, the test gate, or anything else. */
export type PollGateKind = "biomapper" | "test" | "custom";

export interface PollScopeOpts extends CallOpts {
  /**
   * The scope for a gate that takes any scope: the test gate, or a custom gate (where it is needed). A Biomapper
   * gate's scope is always its log's current generation, and this is not used there (`from` says which applied).
   */
  scope?: Hex;
  /** Read at this basis (another read's), on the chain read. */
  basis?: Basis;
  /** Read the gate on another chain (the poll's count chain), through a reader createCountReader made. */
  count?: CountReader;
}

export type PollScopeResult =
  | {
      kind: "biomapper.pollScope";
      status: "PRESENT";
      /** The chain read: the client's, or the count reader's. */
      chainId: number;
      gate: Address;
      /** The gate's code hash at the basis (null: no code there). */
      codehash: Hex | null;
      gateKind: PollGateKind;
      scope: Hex;
      /** Where the scope came from: the log's current generation, the caller, or the test gate's default (1). */
      from: "current-generation" | "given" | "test-default";
      /** For a Biomapper gate: the generation, and the log it was read from. */
      generation?: bigint;
      log?: Address;
      basis: Basis;
      evidence: Evidence;
    }
  | {
      /** A Biomapper gate whose log has no generation yet: nobody can be biomapped, so there is no scope to give. */
      kind: "biomapper.pollScope";
      status: "ABSENT_PROVEN";
      chainId: number;
      gate: Address;
      codehash: Hex;
      gateKind: "biomapper";
      log: Address;
      basis: Basis;
      evidence: Evidence;
    }
  | {
      kind: "biomapper.pollScope";
      status: "UNKNOWN";
      reason: Reason;
      chainId: number;
      gate: Address;
      basis?: Basis;
      evidence: Evidence;
    };

const joined = (...e: Evidence[]): Evidence => ({
  attempts: e.flatMap((x) => x.attempts),
  requests: e.reduce((n, x) => n + x.requests, 0),
});

/**
 * The scope a new poll behind `gate` takes, decided from the gate's code at one block. A Biomapper gate: its log's
 * current generation; the test gate: `scope`, else scopeOfGeneration(1n); any other: `scope`. On the client's chain,
 * or with `count` the reader's. MISUSE for bad input before anything is read; MISUSE after the read
 * for a gate that is not a Biomapper gate or the test gate, when no `scope` is given.
 */
export async function pollScopeFor(
  efs: Efs,
  gate: Address,
  o: PollScopeOpts = {},
): Promise<PollScopeResult> {
  const what = "pollScopeFor";
  if (!isAddress(gate)) throw misuse(`${what}: gate must be an address`);
  if (o.scope !== undefined && !isWord(o.scope))
    throw misuse(`${what}: scope must be a 32-byte word`);
  const at = lower(gate);
  const given = o.scope === undefined ? undefined : lower(o.scope);
  const chainId =
    o.count === undefined
      ? efs.deployment.chainId
      : ((o.count as { chainId?: unknown } | null)?.chainId as number);
  const side = countSide(efs, chainId, o.count, what);
  if (!side) throw misuse(`${what}: count is a reader createCountReader made`);
  const kind = "biomapper.pollScope" as const;
  const b = await basisAt(side, o, what);
  if (!b.ok)
    return {
      kind,
      status: "UNKNOWN",
      reason: b.reason,
      chainId,
      gate: at,
      evidence: b.evidence,
    };
  const basis = b.basis;
  let requests = 0;
  const r = await onEndpoint(
    side.pool,
    async (s) => {
      requests++;
      // Guarded (chain/basis.ts sendAt): Frontier answers eth_getCode "0x" at a block it does not hold, which would
      // read as "no code there".
      const [out] = await sendAt(s, basis, [
        {
          method: "eth_getCode",
          params: [at, { blockHash: basis.blockHash, requireCanonical: true }],
        },
      ]);
      return codeHash(out);
    },
    o,
  );
  const read = joined(b.evidence, { attempts: r.attempts, requests });
  if (!r.ok)
    return { kind, status: "UNKNOWN", reason: r.reason, chainId, gate: at, basis, evidence: read };
  const codehash = r.value;
  const known = knownGateOf(chainId, at, codehash);
  const head = { kind, chainId, gate: at, codehash, basis };
  if (known && (known.kind === "biomapper-log" || known.log)) {
    const log = known.log?.address ?? at;
    const g = await currentGeneration(efs, {
      log,
      basis,
      ...(o.count ? { count: o.count } : {}),
      ...(o.signal ? { signal: o.signal } : {}),
    });
    const evidence = joined(read, g.evidence);
    if (g.status === "UNKNOWN")
      return { kind, status: "UNKNOWN", reason: g.reason, chainId, gate: at, basis, evidence };
    if (g.status === "ABSENT_PROVEN")
      return {
        ...head,
        status: "ABSENT_PROVEN",
        codehash: codehash as Hex,
        gateKind: "biomapper",
        log,
        evidence,
      };
    return {
      ...head,
      status: "PRESENT",
      gateKind: "biomapper",
      scope: scopeOfGeneration(g.generation),
      from: "current-generation",
      generation: g.generation,
      log,
      evidence,
    };
  }
  if (known?.label === "TEST")
    return {
      ...head,
      status: "PRESENT",
      gateKind: "test",
      scope: given ?? scopeOfGeneration(1n),
      from: given === undefined ? "test-default" : "given",
      evidence: read,
    };
  if (given === undefined)
    throw misuse(
      `${what}: the gate at ${at} on chain ${chainId} is ${codehash === null ? "no contract" : "not code this SDK knows how to ask"}: pass { scope }`,
    );
  return {
    ...head,
    status: "PRESENT",
    gateKind: "custom",
    scope: given,
    from: "given",
    evidence: read,
  };
}
