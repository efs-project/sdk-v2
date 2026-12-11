// SPDX-License-Identifier: MIT
// The two TypeRegistry reads the record surface needs (contracts src/interfaces/ITypeRegistry.sol): typeInfo (is the
// Type registered, and how many typed references its records lead with) and refTypes (the Type each reference must
// have). Written here as a fragment until the generated ABIs carry TypeRegistry (tools/codegen.mjs ABIS); a unit test
// checks this fragment against the vendored artifact, so it cannot drift from it. The registry's address is the
// ledger's own `registry()`, read at the same block.
import { decodeFunctionResult, encodeFunctionData } from "viem";
import type { CallRequest } from "../chain/basis.js";
import type { Step } from "../chain/pool.js";
import type { RpcOutcome } from "../chain/rpc.js";
import { reason } from "../core/errors.js";
import { type Address, type Hex, lower } from "../core/hex.js";
import type { DeploymentInfo } from "../deployment/manifest.js";
import { ledgerAbi } from "../generated/abis.js";
import { typeId as typeIdOf } from "../protocol/keys.js";

/** @internal ITypeRegistry's typeInfo and refTypes, exactly as the vendored TypeRegistry artifact declares them. */
export const typeRegistryReadsAbi = [
  {
    type: "function",
    name: "refTypes",
    inputs: [{ name: "typeId", type: "bytes32", internalType: "bytes32" }],
    outputs: [{ name: "out", type: "bytes32[]", internalType: "bytes32[]" }],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "typeInfo",
    inputs: [{ name: "typeId", type: "bytes32", internalType: "bytes32" }],
    outputs: [
      {
        name: "info",
        type: "tuple",
        internalType: "struct TypeInfo",
        components: [
          { name: "grade", type: "uint8", internalType: "uint8" },
          { name: "refCount", type: "uint8", internalType: "uint8" },
          { name: "wrapperVersion", type: "uint8", internalType: "uint8" },
          { name: "ruleMode", type: "uint8", internalType: "uint8" },
          { name: "dependencyClass", type: "uint8", internalType: "uint8" },
          { name: "refHeaderWords", type: "uint8", internalType: "uint8" },
          { name: "validationGas", type: "uint32", internalType: "uint32" },
          { name: "policyRows", type: "uint16", internalType: "uint16" },
          { name: "mandatory", type: "address", internalType: "address" },
          { name: "ruleId", type: "bytes32", internalType: "bytes32" },
          { name: "shape", type: "bytes32", internalType: "bytes32" },
          { name: "descriptorBlob", type: "address", internalType: "address" },
          { name: "policy", type: "address", internalType: "address" },
          { name: "policyCodehash", type: "bytes32", internalType: "bytes32" },
          { name: "policyRow", type: "uint16", internalType: "uint16" },
          { name: "custom", type: "address", internalType: "address" },
          { name: "bindingId", type: "bytes32", internalType: "bytes32" },
          { name: "flags", type: "uint8", internalType: "uint8" },
        ],
      },
    ],
    stateMutability: "view",
  },
] as const;

/** What the record surface needs of a Type: whether it is registered, and its references' declared Types. */
export interface TypeFacts {
  /** False when the registry has no row for the Type (grade 0): no record of it can be published. */
  registered: boolean;
  /**
   * The Type each leading reference must have, one per reference (refCount of them), as the registry stores them:
   * 0 is any record; 1 (SELF) is a record of this same Type; any other value below 2^16 is reserved (refused).
   */
  refTypes: readonly Hex[];
}

const transient = (detail: string): Step<never> => ({
  ok: false,
  retryElsewhere: true,
  reason: reason("RPC_ERROR", "transient", detail),
});

/** @internal The ledger's registry() call. */
export const registryCall = (d: DeploymentInfo): CallRequest => ({
  to: d.ledger,
  data: encodeFunctionData({ abi: ledgerAbi, functionName: "registry" }),
});

/** @internal Decode registry(): a nonzero address, else the endpoint's fault. */
export function decodeRegistry(out: RpcOutcome | undefined): Step<Address> {
  if (!out?.ok)
    return {
      ok: false,
      retryElsewhere: true,
      reason: out ? out.reason : reason("RPC_UNAVAILABLE", "transient"),
    };
  try {
    const a = decodeFunctionResult({
      abi: ledgerAbi,
      functionName: "registry",
      data: out.result as Hex,
    }) as Address;
    if (/^0x0{40}$/i.test(a)) return transient("registry() named no registry");
    return { ok: true, value: lower(a) as Address };
  } catch {
    return transient("registry() did not decode");
  }
}

/** @internal typeInfo and refTypes for one Type, to batch at one block. */
export const typeCalls = (registry: Address, typeId: Hex): [CallRequest, CallRequest] => [
  {
    to: registry,
    data: encodeFunctionData({
      abi: typeRegistryReadsAbi,
      functionName: "typeInfo",
      args: [typeId],
    }),
  },
  {
    to: registry,
    data: encodeFunctionData({
      abi: typeRegistryReadsAbi,
      functionName: "refTypes",
      args: [typeId],
    }),
  },
];

/**
 * @internal A Type's facts from its typeInfo and refTypes replies. refTypes must hold exactly refCount words (the
 * registry returns refCount of them), and an unregistered Type has none. A registered Type's id commits to its
 * shape, its references' Types and its rule (TypeRegistry.registerDescribed: typeId = Keys.typeId(shape, refs,
 * ruleId)), so the reply must derive the very id asked about: an endpoint can't add, drop or retype a reference.
 * Anything else is the endpoint's fault.
 */
export function decodeTypeFacts(
  info: RpcOutcome | undefined,
  refs: RpcOutcome | undefined,
  typeId: Hex,
): Step<TypeFacts> {
  for (const out of [info, refs])
    if (!out?.ok)
      return {
        ok: false,
        retryElsewhere: true,
        reason: out ? out.reason : reason("RPC_UNAVAILABLE", "transient"),
      };
  let grade: number;
  let refCount: number;
  let shape: Hex;
  let ruleId: Hex;
  let types: readonly Hex[];
  try {
    const i = decodeFunctionResult({
      abi: typeRegistryReadsAbi,
      functionName: "typeInfo",
      data: (info as { result: Hex }).result,
    }) as { grade: number; refCount: number; shape: Hex; ruleId: Hex };
    grade = Number(i.grade);
    shape = i.shape;
    ruleId = i.ruleId;
    refCount = Number(i.refCount);
    types = decodeFunctionResult({
      abi: typeRegistryReadsAbi,
      functionName: "refTypes",
      data: (refs as { result: Hex }).result,
    }) as readonly Hex[];
  } catch {
    return transient("typeInfo or refTypes did not decode");
  }
  if (types.length !== refCount) return transient("refTypes is not refCount words long");
  if (grade === 0 && refCount !== 0) return transient("an unregistered Type with references");
  if (grade !== 0 && typeIdOf(shape, types, ruleId) !== lower(typeId))
    return transient("typeInfo and refTypes do not derive the Type's id");
  return { ok: true, value: { registered: grade !== 0, refTypes: types.map((t) => lower(t)) } };
}

/** @internal A word below 2^16: a sentinel, never a record id (LedgerIngress._resolveRefs). */
export const isSentinel = (w: Hex): boolean => /^0x0{60}[0-9a-f]{4}$/i.test(w);
/** @internal The SELF sentinel in refTypes: a record of the referring record's own Type. */
export const SELF = `0x${"0".repeat(63)}1` as Hex;
/** @internal The zero word in refTypes: a record of any Type. */
export const ANY = `0x${"0".repeat(64)}` as Hex;
