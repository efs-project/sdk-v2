// SPDX-License-Identifier: MIT
// Is this account a unique human, by Humanode's Biomapper (PM 2026-12-08; contracts-v2 docs/BIOMAPPER-VOTE.md)?
// Two reads of BiomapperLog: generationsHead() (the block the current generation began in), and
// generationBiomapping(account, generation): 0 means not biomapped in that generation, otherwise the block it happened
// in. Both are made at one basis block, pinned by hash (EIP-1898), on the client's own endpoints: no server of ours or
// Humanode's is asked.
//
// A check always names its generation. Humanode's library warns that "unique in the latest generation" alone lets one
// person count twice across a generation change, from a second address. A read that fails, does not decode, or finds
// no contract at the log is UNKNOWN, never "not unique".
import { decodeFunctionResult, encodeFunctionData } from "viem";
import { type CallRequest, callsAt } from "../../chain/basis.js";
import { type Basis, onEndpoint, type Session, type Step } from "../../chain/pool.js";
import type { RpcOutcome } from "../../chain/rpc.js";
import type { Efs } from "../../client.js";
import { type CallOpts, misuse, type Reason, reason } from "../../core/errors.js";
import { type Address, type Hex, isAddress, lower } from "../../core/hex.js";
import type { Evidence } from "../../deployment/pin.js";
import { biomapperChain } from "./chains.js";

/** The two BiomapperLog reads (IBiomapperLogRead, @biomapper-sdk/core). */
export const biomapperLogAbi = [
  {
    type: "function",
    name: "generationsHead",
    inputs: [],
    outputs: [{ name: "", type: "uint256" }],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "generationBiomapping",
    inputs: [
      { name: "account", type: "address" },
      { name: "generationPtr", type: "uint256" },
    ],
    outputs: [{ name: "", type: "uint256" }],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "generationsListItem",
    inputs: [{ name: "ptr", type: "uint256" }],
    outputs: [
      {
        name: "",
        type: "tuple",
        components: [
          { name: "generation", type: "bytes32" },
          { name: "prevPtr", type: "uint256" },
          { name: "nextPtr", type: "uint256" },
        ],
      },
    ],
    stateMutability: "view",
  },
] as const;

export interface BiomapperOpts extends CallOpts {
  /** The BiomapperLog to ask. Default: the one this SDK lists for the client's chain (BIOMAPPER_CHAINS). */
  log?: Address;
  /** Read at this basis (another read's, so the answers agree), not a fresh "latest" one. Same chain only. */
  basis?: Basis;
}

export type GenerationResult =
  | {
      kind: "biomapper.generation";
      status: "PRESENT";
      /** The block the current generation began in: the number a check names. */
      generation: bigint;
      log: Address;
      basis: Basis;
      evidence: Evidence;
    }
  | {
      /** The log has no generation yet: nobody can be biomapped in it. */
      kind: "biomapper.generation";
      status: "ABSENT_PROVEN";
      log: Address;
      basis: Basis;
      evidence: Evidence;
    }
  | {
      kind: "biomapper.generation";
      status: "UNKNOWN";
      reason: Reason;
      log: Address;
      basis?: Basis;
      evidence: Evidence;
    };

export type UniqueHumanResult =
  | {
      kind: "biomapper.uniqueHuman";
      status: "UNIQUE";
      account: Address;
      generation: bigint;
      /** The block the account was biomapped in, in this generation. */
      biomappedAt: bigint;
      log: Address;
      basis: Basis;
      evidence: Evidence;
    }
  | {
      /** The log answered 0: this account is not biomapped in this generation (it may be in another). */
      kind: "biomapper.uniqueHuman";
      status: "NOT_UNIQUE";
      account: Address;
      generation: bigint;
      log: Address;
      basis: Basis;
      evidence: Evidence;
    }
  | {
      kind: "biomapper.uniqueHuman";
      status: "UNKNOWN";
      reason: Reason;
      account: Address;
      generation: bigint;
      log: Address;
      basis?: Basis;
      evidence: Evidence;
    };

/** @internal The log to ask: the caller's, else the one listed for the client's chain. */
export function logOf(efs: Efs, log: Address | undefined): Address {
  if (log !== undefined) {
    if (!isAddress(log)) throw misuse("log must be a BiomapperLog address");
    return lower(log);
  }
  const listed = biomapperChain(efs.deployment.chainId);
  if (!listed)
    throw misuse(
      `no BiomapperLog is listed for chain ${efs.deployment.chainId}: pass { log } (BIOMAPPER_CHAINS lists the known ones)`,
    );
  return listed.biomapperLog;
}

/** @internal A basis for one check: the caller's, or a fresh "latest" one (which pins the deployment first). */
export async function basisFor(
  efs: Efs,
  o: { basis?: Basis | undefined } & CallOpts,
): Promise<
  { ok: true; basis: Basis; evidence: Evidence } | { ok: false; reason: Reason; evidence: Evidence }
> {
  if (o.basis) {
    if (o.basis.chainId !== efs.deployment.chainId)
      throw misuse(
        `basis is on chain ${o.basis.chainId}, this client reads chain ${efs.deployment.chainId}`,
      );
    return { ok: true, basis: o.basis, evidence: { attempts: [], requests: 0 } };
  }
  const pin = await efs.at("latest", o);
  if (pin.status !== "VERIFIED")
    return {
      ok: false,
      reason: pin.status === "UNKNOWN" ? pin.reason : reason("NOT_VERIFIED_DEPLOYMENT", "never"),
      evidence: pin.evidence,
    };
  return { ok: true, basis: pin.basis, evidence: pin.evidence };
}

/** @internal One uint256 reply, or the step that moves the read to the next endpoint ("0x" is no contract there). */
export function uintOf(
  name: "generationsHead" | "generationBiomapping",
  out: RpcOutcome | undefined,
): Step<bigint> {
  if (!out?.ok)
    return {
      ok: false,
      retryElsewhere: true,
      reason: out ? out.reason : reason("RPC_UNAVAILABLE", "transient"),
    };
  try {
    return {
      ok: true,
      value: decodeFunctionResult({
        abi: biomapperLogAbi,
        functionName: name,
        data: out.result as Hex,
      }) as bigint,
    };
  } catch {
    return {
      ok: false,
      retryElsewhere: true,
      reason: reason(
        "RPC_ERROR",
        "transient",
        out.result === "0x"
          ? `${name}: no contract answered at the BiomapperLog address`
          : `${name} did not decode`,
      ),
    };
  }
}

const headCall = (log: Address): CallRequest => ({
  to: log,
  data: encodeFunctionData({ abi: biomapperLogAbi, functionName: "generationsHead" }),
});
/** @internal generationBiomapping(account, generation) as one call. */
export const biomappingCall = (
  log: Address,
  account: Address,
  generation: bigint,
): CallRequest => ({
  to: log,
  data: encodeFunctionData({
    abi: biomapperLogAbi,
    functionName: "generationBiomapping",
    args: [account, generation],
  }),
});

/**
 * @internal generationBiomapping for each account at `basis`, in one batch: the block each was biomapped in, 0 for
 * none. All of them or a failed step, never a partial answer.
 */
export async function biomappedAt(
  s: Session,
  basis: Basis,
  log: Address,
  accounts: readonly Address[],
  generation: bigint,
): Promise<Step<bigint[]>> {
  if (accounts.length === 0) return { ok: true, value: [] };
  const outs = await callsAt(
    s,
    basis.blockHash,
    accounts.map((a) => biomappingCall(log, a, generation)),
  );
  const at: bigint[] = [];
  for (let i = 0; i < accounts.length; i++) {
    const v = uintOf("generationBiomapping", outs[i]);
    if (!v.ok) return v;
    at.push(v.value);
  }
  return { ok: true, value: at };
}

function checkGeneration(generation: unknown): bigint {
  if (typeof generation !== "bigint" || generation <= 0n || generation >= 1n << 256n)
    throw misuse("generation must be a positive bigint: the block a generation began in");
  return generation;
}

/** The generation Biomapper counts in now: generationsHead() at one basis. */
export async function currentGeneration(
  efs: Efs,
  o: BiomapperOpts = {},
): Promise<GenerationResult> {
  const log = logOf(efs, o.log);
  const b = await basisFor(efs, o);
  if (!b.ok)
    return {
      kind: "biomapper.generation",
      status: "UNKNOWN",
      reason: b.reason,
      log,
      evidence: b.evidence,
    };
  const basis = b.basis;
  let requests = 0;
  const r = await onEndpoint(
    efs._internal.pool,
    async (s) => {
      requests++;
      const [out] = await callsAt(s, basis.blockHash, [headCall(log)]);
      return uintOf("generationsHead", out);
    },
    o,
  );
  const evidence: Evidence = {
    attempts: [...b.evidence.attempts, ...r.attempts],
    requests: b.evidence.requests + requests,
  };
  if (!r.ok)
    return {
      kind: "biomapper.generation",
      status: "UNKNOWN",
      reason: r.reason,
      log,
      basis,
      evidence,
    };
  return r.value === 0n
    ? { kind: "biomapper.generation", status: "ABSENT_PROVEN", log, basis, evidence }
    : {
        kind: "biomapper.generation",
        status: "PRESENT",
        generation: r.value,
        log,
        basis,
        evidence,
      };
}

/** Is `account` a unique human in `generation`, by Biomapper, at one basis? */
export async function isUniqueHuman(
  efs: Efs,
  account: Address,
  generation: bigint,
  o: BiomapperOpts = {},
): Promise<UniqueHumanResult> {
  if (!isAddress(account)) throw misuse("account must be an address");
  const who = lower(account);
  const gen = checkGeneration(generation);
  const log = logOf(efs, o.log);
  const b = await basisFor(efs, o);
  const head = { kind: "biomapper.uniqueHuman" as const, account: who, generation: gen, log };
  if (!b.ok) return { ...head, status: "UNKNOWN", reason: b.reason, evidence: b.evidence };
  const basis = b.basis;
  let requests = 0;
  const r = await onEndpoint(
    efs._internal.pool,
    (s) => {
      requests++;
      return biomappedAt(s, basis, log, [who], gen);
    },
    o,
  );
  const evidence: Evidence = {
    attempts: [...b.evidence.attempts, ...r.attempts],
    requests: b.evidence.requests + requests,
  };
  if (!r.ok) return { ...head, status: "UNKNOWN", reason: r.reason, basis, evidence };
  const at = r.value[0] as bigint;
  return at === 0n
    ? { ...head, status: "NOT_UNIQUE", basis, evidence }
    : { ...head, status: "UNIQUE", biomappedAt: at, basis, evidence };
}
