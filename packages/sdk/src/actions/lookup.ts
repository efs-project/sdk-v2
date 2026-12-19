// SPDX-License-Identifier: MIT
// The ledger lookup of a journaled attempt, from what the record can prove rather than what it says (issue 77). An
// attempt is looked up by (principal, nonce) and judged against its deadline and digest. The stored fields can be
// damaged (missing, of the wrong type, or well-typed and wrong), so they are trusted only through the identity chain:
//   - the record is in the scoped lock (chain, genesis, realm, ledger and account: lockKey);
//   - its calldata decodes as ledger.execute(actions, bodies, ctx, guard) and re-encodes to exactly the same bytes;
//   - the native intent digest of what it decodes to, with the principal of the scoped account (the direct key profile:
//     keyPrincipal), is the requested journal key, the record's planId, the plan's id and its digest;
//   - for a sequence part, the part's plan id, actions, bodies and deadline are those.
// The nonce and deadline then come from the calldata, which is what the wallet was asked to send. This detects
// inconsistent fields; it is no defence against a party who rewrites a whole record consistently. The effects (what
// the person was shown) are not part of it: a lookup never depends on them.
import { decodeFunctionData, encodeFunctionData, keccak256 } from "viem";
import { type Hex, isAddress, isWord, lower, type PrincipalId } from "../core/hex.js";
import { ledgerAbi } from "../generated/abis.js";
import { keyPrincipal, nativeIntentDigest } from "../protocol/keys.js";
import { type AttemptRecord, lockKey, type SequencePart } from "./journal.js";
import { actionsHash } from "./plan.js";
import type { ActionData } from "./types.js";

/**
 * @internal What a record's lookup can rest on:
 *   - "intact": the identity chain holds, and the stored principal, nonce and deadline are the ones it proves;
 *   - "recovered": the chain holds, but a stored lookup field is missing, of the wrong type or wrong: the proven values
 *     are used, on a temporary candidate (the stored plan is never repaired);
 *   - "unrecoverable": the chain does not hold; nothing can be read for it.
 */
export type Lookup =
  | {
      status: "intact" | "recovered";
      principal: PrincipalId;
      nonce: bigint;
      deadline: bigint;
      digest: Hex;
    }
  | { status: "unrecoverable" };

const UNRECOVERABLE: Lookup = { status: "unrecoverable" };

/** @internal The lock key a stored plan names, or undefined when its scope or account fields are not well formed. */
export function recordLock(plan: unknown): string | undefined {
  const p = plan as Record<string, unknown> | null | undefined;
  if (!p || typeof p !== "object") return undefined;
  const g = p["genesisBlockHash"];
  if (
    typeof p["chainId"] !== "number" ||
    !isWord(p["realmId"]) ||
    !isAddress(p["ledger"]) ||
    !isAddress(p["account"]) ||
    (g !== undefined && !isWord(g))
  )
    return undefined;
  return lockKey(p as never);
}

/**
 * @internal The lookup of `record`, journaled under `requested`, in the scoped `lock` (the writer's, or the save's),
 * for sequence part `part` when it is one. Never throws: anything that does not hold is "unrecoverable".
 */
export function lookupOf(
  record: AttemptRecord,
  lock: string,
  requested: Hex,
  part?: SequencePart,
): Lookup {
  try {
    const plan = record.plan as unknown as Record<string, unknown>;
    if (recordLock(plan) !== lock.toLowerCase()) return UNRECOVERABLE;
    const calldata = plan["calldata"];
    if (typeof calldata !== "string") return UNRECOVERABLE;
    const call = decodeFunctionData({ abi: ledgerAbi, data: calldata as Hex });
    if (call.functionName !== "execute" || call.args?.length !== 4) return UNRECOVERABLE;
    const [actions, bodies, ctx, guard] = call.args as unknown as [
      readonly ActionData[],
      readonly Hex[],
      {
        nonce: bigint;
        deadline: bigint;
        expectedExecutionSet: Hex;
        expectedAcceptanceProfile: Hex;
      },
      Hex,
    ];
    const again = encodeFunctionData({
      abi: ledgerAbi,
      functionName: "execute",
      args: [actions as never, bodies, ctx, guard],
    });
    if (again !== lower(calldata as Hex)) return UNRECOVERABLE;
    // A new key profile changes this and checkPlan's principal check (plan.ts) together: checkPlan's plans are intact.
    const principal = keyPrincipal(plan["account"] as Hex);
    const digest = lower(
      nativeIntentDigest({
        realmId: lower(plan["realmId"] as Hex),
        principal,
        nonce: ctx.nonce,
        deadline: ctx.deadline,
        expectedExecutionSet: ctx.expectedExecutionSet,
        expectedAcceptanceProfile: ctx.expectedAcceptanceProfile,
        guardHash: keccak256(guard),
        actionsHash: actionsHash(actions),
      }),
    );
    const ids = [requested, record.planId, plan["id"], plan["digest"]];
    if (!ids.every((id) => isWord(id) && lower(id) === digest)) return UNRECOVERABLE;
    if (part) {
      if (!isWord(part.planId) || lower(part.planId) !== digest) return UNRECOVERABLE;
      if (actionsHash(part.actions) !== actionsHash(actions)) return UNRECOVERABLE;
      if (
        part.bodies.length !== bodies.length ||
        part.bodies.some((b, i) => lower(b) !== lower(bodies[i] as Hex))
      )
        return UNRECOVERABLE;
      if (part.deadline !== undefined && part.deadline !== ctx.deadline) return UNRECOVERABLE;
    }
    const stored = plan["principal"];
    const intact =
      typeof stored === "string" &&
      lower(stored as Hex) === principal &&
      plan["nonce"] === ctx.nonce &&
      plan["deadline"] === ctx.deadline;
    return {
      status: intact ? "intact" : "recovered",
      principal,
      nonce: ctx.nonce,
      deadline: ctx.deadline,
      digest,
    };
  } catch {
    return UNRECOVERABLE;
  }
}
