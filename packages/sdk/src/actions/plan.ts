// SPDX-License-Identifier: MIT
// Plan one publication: read the account's next nonce and the acceptance profile at one basis, bind both
// expectations (execution set and acceptance profile), and compute the native intent digest. The digest is what
// the ledger uses to recognize an exact retry (AlreadyAdmitted), so a plan is safe to re-send only unchanged.
import { decodeFunctionResult, encodeAbiParameters, encodeFunctionData, keccak256 } from "viem";
import { callsAndBlockAt } from "../chain/basis.js";
import { onEndpoint } from "../chain/pool.js";
import type { Efs } from "../client.js";
import { type CallOpts, EfsFault, reason } from "../core/errors.js";
import {
  type Address,
  type Hex,
  isAddress,
  lower,
  type PrincipalId,
  quantityOf,
} from "../core/hex.js";
import { ingressAbi, ledgerAbi } from "../generated/abis.js";
import { ACTION, PURPOSES } from "../generated/constants.js";
import { keyPrincipal, nativeIntentDigest } from "../protocol/keys.js";
import {
  EMPTY_GUARD,
  encodeGuard,
  guardGrid,
  guardOver,
  hasNativeGuard,
  type PartGuardHead,
} from "./guard.js";
import { journalScope } from "./journal.js";
import { scheduleCheck } from "./schedule.js";
import type { ActionData, EffectView, Plan, PlanResult } from "./types.js";

/** The ABI type of Action[] exactly as `execute` declares it (taken from the generated ABI, not hand-written). */
const executeAbi = ledgerAbi.find(
  (x) => x.type === "function" && x.name === "execute",
) as unknown as {
  inputs: readonly [{ type: string; components: readonly unknown[] }, ...unknown[]];
};
const ACTIONS_PARAM = [executeAbi.inputs[0]] as const;
const ZERO = /^0x0{64}$/;

/**
 * How far a basis block's timestamp may run ahead of this device's clock (seconds) before planning fails over. A plan's
 * deadline is the basis block's timestamp + its window, so an endpoint can never stretch a signed deadline more than
 * this past the device's clock + the window. A basis behind the clock (an idle chain) is accepted as it is.
 */
export const CLOCK_SKEW_SECONDS = 900;

/** The hash of a publication's actions as the ledger checks them (keccak256 of their ABI encoding), part of its digest. */
export function actionsHash(actions: readonly ActionData[]): Hex {
  return keccak256(encodeAbiParameters(ACTIONS_PARAM as never, [actions] as never));
}

export interface PlanInput {
  account: Address;
  actions: readonly ActionData[];
  bodies: readonly Hex[];
  effects: readonly EffectView[];
  /** Seconds from the basis block's timestamp (default 15 minutes). The ledger refuses the plan after this. */
  deadlineSeconds?: number;
  /**
   * An explicit native nonce, for the later parts of a sequence (planSequence): part i of a split save uses the
   * first part's nonce + i. Default: the principal's next nonce at the basis.
   */
  nonce?: bigint;
  /** An empty-folder Unpin may release only at the deployment, principal and nonce that supplied its counts. */
  unpinAt?: { scope: string; principal: PrincipalId; nonce: bigint };
  /**
   * The planner's estimate of this publication (batchGasOf: intrinsic and calldata included), and with an amsterdam
   * model its whole gas (state gas included). With both, the plan carries them as `plannedGas`.
   */
  gas?: number;
  total?: number;
  /**
   * The read-set guard: the heads this publication writes and was decided from, each with the expected snapshot the
   * planner computed from the head it read (never copied from a read of the hashes), and the index of its action. They
   * must form one grid within the Realm's read-set limits, on a Realm whose live execution set has the guard (b0). An
   * app passing its own owns the expected values: the SDK checks only the grid and the limits. Absent or empty: none.
   */
  guard?: readonly PartGuardHead[];
}

/** @internal Older explicit releases did not distinguish Unpin from Unhide. Never infer it from display text. */
export function missingUnpinReview(
  input: Pick<PlanInput, "actions" | "effects" | "unpinAt">,
  stage: "input" | "planned" = "input",
): boolean {
  return (
    // A current Plan already binds the checked principal and nonce; only inputs carry unpinAt.
    input.effects.some(
      (e) =>
        e.code === "folders.mark" &&
        e.args["act"] !== "unhide" &&
        (e.args["act"] !== "unmark" || (stage === "input" && !input.unpinAt)),
    ) &&
    input.actions.some(
      (a) =>
        a.kind === ACTION.RELEASE &&
        typeof a.purpose === "string" &&
        lower(a.purpose) === PURPOSES.childMark,
    )
  );
}

/** A field's text lower-cased, or undefined when it is not text: a damaged field never matches. */
const text = (v: unknown): string | undefined =>
  typeof v === "string" ? v.toLowerCase() : undefined;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

/**
 * @internal Re-derive a plan's calldata and digest from its own fields and this deployment, before any wallet is
 * asked: a plan read back from the journal (resume, a resend after a funds refusal) or handed in by an app is signed
 * only if its calldata is exactly the publication it names, for this deployment and account, with both expectations
 * bound. RECORD_DAMAGED otherwise (altered, corrupted or another deployment's), and nothing is sent.
 */
export function checkPlan(efs: Efs, plan: Plan): void {
  const d = efs.deployment;
  const wrong: string[] = [];
  // Each field is read as untrusted data: one missing or of the wrong type (a damaged record, an app's invalid plan) is
  // RECORD_DAMAGED like any other, never a TypeError from normalizing it first (issue 67).
  const lists =
    Array.isArray(plan.actions) &&
    plan.actions.every(isObject) &&
    Array.isArray(plan.bodies) &&
    Array.isArray(plan.effects) &&
    plan.effects.every((e) => isObject(e) && typeof e["code"] === "string" && isObject(e["args"]));
  if (!lists) wrong.push("actions, bodies or effects");
  else if (missingUnpinReview(plan, "planned")) wrong.push("legacy folder release; review again");
  if (plan.chainId !== d.chainId) wrong.push("chain id");
  if (text(plan.ledger) !== lower(d.ledger)) wrong.push("ledger");
  if (text(plan.realmId) !== lower(d.realmId)) wrong.push("realm");
  // The same chain id, realm and ledger on a dev chain seeded again: the deploy block tells the two chains apart.
  const gh = plan.genesisBlockHash;
  if ((typeof gh === "string" ? lower(gh) : gh) !== d.genesisBlockHash) wrong.push("genesis block");
  // A damaged account is RECORD_DAMAGED like any other field, never keyPrincipal's MISUSE.
  // A new key profile changes this check and lookupOf's principal (lookup.ts) together: what one accepts, both read.
  if (!isAddress(plan.account) || text(plan.principal) !== keyPrincipal(plan.account))
    wrong.push("principal");
  if (ZERO.test(plan.executionSet) || ZERO.test(plan.acceptanceProfile))
    wrong.push("an unbound expectation (0)");
  if (lists && plan.actions.length !== plan.bodies.length) wrong.push("bodies");
  try {
    const ctx = {
      nonce: plan.nonce,
      deadline: plan.deadline,
      expectedExecutionSet: plan.executionSet,
      expectedAcceptanceProfile: plan.acceptanceProfile,
    };
    const guard = plan.guard ?? EMPTY_GUARD;
    const calldata = encodeFunctionData({
      abi: ledgerAbi,
      functionName: "execute",
      args: [plan.actions as never, plan.bodies, ctx, guard],
    });
    if (calldata !== lower(plan.calldata)) wrong.push("calldata");
    const digest = nativeIntentDigest({
      realmId: plan.realmId,
      principal: plan.principal,
      nonce: plan.nonce,
      deadline: plan.deadline,
      expectedExecutionSet: plan.executionSet,
      expectedAcceptanceProfile: plan.acceptanceProfile,
      guardHash: keccak256(plan.guard ?? EMPTY_GUARD),
      actionsHash: actionsHash(plan.actions),
    });
    if (lower(digest) !== lower(plan.digest) || lower(plan.id) !== lower(plan.digest))
      wrong.push("digest");
  } catch {
    wrong.push("fields that don't encode");
  }
  if (wrong.length)
    throw new EfsFault(
      "RECORD_DAMAGED",
      `this plan is not the publication it names (${wrong.join(", ")}): it was altered, corrupted or made for another deployment; nothing was sent`,
      { details: { planId: plan.id, wrong } },
    );
}

/**
 * Plan one publication from its actions and bodies, without a wallet (what `writer.planActions` runs): limits
 * checked, the nonce and acceptance profile read at a pinned basis, the calldata encoded. PLANNED, REFUSED or UNKNOWN.
 */
export async function planPublication(
  efs: Efs,
  input: PlanInput,
  o: CallOpts = {},
): Promise<PlanResult> {
  const d = efs.deployment;
  const unpinAt = input.unpinAt && { ...input.unpinAt };
  if (missingUnpinReview(input))
    return {
      kind: "efs.planResult",
      status: "REFUSED",
      reason: reason("STALE", "after-replan", "review this folder release again before signing"),
    };
  if (
    unpinAt &&
    (input.actions.length !== 1 ||
      input.actions[0]?.kind !== ACTION.RELEASE ||
      lower(input.actions[0].purpose) !== PURPOSES.childMark)
  )
    return {
      kind: "efs.planResult",
      status: "REFUSED",
      reason: reason("INVALID", "never", "an unpin needs exactly one folder mark release"),
    };
  if (input.actions.length === 0)
    return {
      kind: "efs.planResult",
      status: "REFUSED",
      reason: reason("LIMIT_EXCEEDED", "never", "a publication needs at least one action"),
    };
  if (input.actions.length !== input.bodies.length)
    return {
      kind: "efs.planResult",
      status: "REFUSED",
      reason: reason("INVALID", "never", "actions and bodies differ in length"),
    };
  if (input.actions.length > d.limits.maxActionsPerPublication) {
    return {
      kind: "efs.planResult",
      status: "REFUSED",
      reason: reason(
        "LIMIT_EXCEEDED",
        "never",
        `${input.actions.length} actions; the limit is ${d.limits.maxActionsPerPublication}`,
      ),
    };
  }
  const bodyBytes = input.bodies.reduce((n, b) => n + (b.length - 2) / 2, 0);
  if (bodyBytes > d.limits.maxBodyBytesPerPublication) {
    return {
      kind: "efs.planResult",
      status: "REFUSED",
      reason: reason(
        "LIMIT_EXCEEDED",
        "never",
        `${bodyBytes} body bytes; the limit is ${d.limits.maxBodyBytesPerPublication}`,
      ),
    };
  }
  // The guard: one grid within the read-set limits, each head on one of this publication's actions, on a Realm that
  // has the guard (b0 in its live capabilities, as the chain gives them at the pin below: checked there, never taken
  // from the document).
  const heads = input.guard ?? [];
  let guard: Hex = EMPTY_GUARD;
  if (heads.length) {
    const refused = (
      code: "INVALID" | "LIMIT_EXCEEDED" | "NOT_VERIFIED_DEPLOYMENT",
      detail: string,
    ) =>
      ({
        kind: "efs.planResult",
        status: "REFUSED",
        reason: reason(code, "never", detail),
      }) as const;
    if (
      heads.some(
        (h) => !Number.isInteger(h.action) || h.action < 0 || h.action >= input.actions.length,
      )
    )
      return refused("INVALID", "a guarded head names an action this publication doesn't have");
    if (heads.some((h) => h.afterMark))
      return refused(
        "INVALID",
        "this part needs its earlier folder marks: use runSequence or resume",
      );
    const grid = guardGrid(heads);
    if (!grid.ok)
      return refused(
        "INVALID",
        grid.why === "duplicate"
          ? "a head is guarded twice"
          : "the guarded heads form no read set: every principal needs a head at every position",
      );
    const over = guardOver(grid.grid.shape, d.limits);
    if (over !== null)
      return refused(
        "LIMIT_EXCEEDED",
        `a read set of ${grid.grid.shape.principals} principals × ${grid.grid.shape.positions} positions; ${over} is ${d.limits[over]}`,
      );
    guard = encodeGuard(heads);
  }
  // The document's fee schedule must be the chain's (one measurement per client, kept 10 minutes).
  const fee = await scheduleCheck(efs, o);
  if (!fee.ok)
    return {
      kind: "efs.planResult",
      status: fee.failed ? "UNKNOWN" : "REFUSED",
      reason: fee.reason,
    };
  const pin = await efs.at("latest", o);
  if (pin.status !== "VERIFIED")
    return {
      kind: "efs.planResult",
      status: "UNKNOWN",
      reason: pin.status === "UNKNOWN" ? pin.reason : reason("NOT_VERIFIED_DEPLOYMENT", "never"),
    };
  // Check the bytes we will sign, not the caller's array, which may have changed during the awaits.
  if (guard !== EMPTY_GUARD && !hasNativeGuard(pin.live.capabilities))
    return {
      kind: "efs.planResult",
      status: "REFUSED",
      reason: reason(
        "NOT_VERIFIED_DEPLOYMENT",
        "never",
        "this Realm's live execution set has no read-set guard (capability b0): a guarded publication can't be sent",
      ),
    };
  const basis = pin.basis;
  // The signed expectation is the deployment document's execution set, and only while the chain's is the same one:
  // a zero expectation would waive the ledger's check, so it is never signed.
  const executionSet = lower(d.executionSet);
  if (ZERO.test(executionSet))
    return {
      kind: "efs.planResult",
      status: "REFUSED",
      reason: reason(
        "NOT_VERIFIED_DEPLOYMENT",
        "never",
        "the deployment document names no execution set",
      ),
    };
  const account = lower(input.account);
  const principal = keyPrincipal(account);
  const ingress = d.ingress;
  const r = await onEndpoint(
    efs._internal.pool,
    async (s) => {
      // One guarded batch (chain/basis.ts): the pin guard's eth_getBlockByHash(basis) vouches for the three reads it
      // rides with, and its block's timestamp is the one the deadline is signed from.
      const { outs, block } = await callsAndBlockAt(s, basis, [
        {
          to: d.ledger,
          data: encodeFunctionData({ abi: ledgerAbi, functionName: "nonceOf", args: [principal] }),
        },
        {
          to: d.ledger,
          data: encodeFunctionData({ abi: ledgerAbi, functionName: "executionSet" }),
        },
        {
          to: ingress,
          data: encodeFunctionData({
            abi: ingressAbi,
            functionName: "acceptanceProfileOf",
            args: [d.ledger, input.actions as never],
          }),
        },
      ]);
      const bad = outs.find((x) => !x.ok);
      if (bad && !bad.ok)
        return { ok: false, retryElsewhere: bad.kind === "transport", reason: bad.reason };
      // The deadline is signed from the basis block's timestamp: only a quantity ("" is never 1970). Else the next
      // endpoint.
      const timestamp = quantityOf(
        (block as { timestamp?: unknown } | null | undefined)?.timestamp,
      );
      if (timestamp === undefined)
        return {
          ok: false,
          retryElsewhere: true,
          reason: reason("RPC_ERROR", "transient", "the basis block carries no timestamp"),
        };
      // One block hash has one timestamp. The basis carries the one its own read saw (the pin step, perhaps another
      // request and another backend): a guard entry that names the same block with another is no answer about this
      // block, so nothing in its batch is signed from (PM review of #63, C5). A basis recorded before 0.1 carried a
      // timestamp has none to compare; the clock-skew bound below still limits how far ahead it can sign.
      if (basis.timestamp !== undefined && timestamp !== basis.timestamp)
        return {
          ok: false,
          retryElsewhere: true,
          reason: reason(
            "RPC_ERROR",
            "transient",
            `this endpoint's eth_getBlockByHash gives the basis block timestamp ${timestamp}, not ${basis.timestamp} as the basis read it`,
          ),
        };
      let nonce: bigint;
      let profile: Hex;
      let live: Hex;
      try {
        [nonce] = decodeFunctionResult({
          abi: ledgerAbi,
          functionName: "nonceOf",
          data: (outs[0] as { result: Hex }).result,
        }) as unknown as [bigint, bigint];
        live = decodeFunctionResult({
          abi: ledgerAbi,
          functionName: "executionSet",
          data: (outs[1] as { result: Hex }).result,
        }) as unknown as Hex;
        profile = decodeFunctionResult({
          abi: ingressAbi,
          functionName: "acceptanceProfileOf",
          data: (outs[2] as { result: Hex }).result,
        }) as unknown as Hex;
      } catch {
        // a reply that doesn't decode is this endpoint's fault, never a thrown error
        return {
          ok: false,
          retryElsewhere: true,
          reason: reason(
            "RPC_ERROR",
            "transient",
            "nonceOf / executionSet / acceptanceProfileOf did not decode",
          ),
        };
      }
      // Each signed value this endpoint supplies is checked before it is signed: a reply that would waive a ledger
      // check, or stretch the deadline, fails over (with one endpoint the plan is UNKNOWN).
      if (lower(live) !== executionSet)
        return {
          ok: false,
          retryElsewhere: true,
          reason: reason(
            "NOT_VERIFIED_DEPLOYMENT",
            "transient",
            `the chain's execution set ${lower(live)} is not the deployment document's ${executionSet} (if every endpoint says so, the deployment moved on: update its document)`,
          ),
        };
      if (ZERO.test(profile))
        return {
          ok: false,
          retryElsewhere: true,
          reason: reason(
            "RPC_ERROR",
            "transient",
            "acceptanceProfileOf answered 0, which would waive the ledger's check",
          ),
        };
      const clock = BigInt(Math.floor(Date.now() / 1000));
      if (timestamp > clock + BigInt(CLOCK_SKEW_SECONDS))
        return {
          ok: false,
          retryElsewhere: true,
          reason: reason(
            "RPC_ERROR",
            "transient",
            `the basis block's timestamp is ${timestamp - clock} s ahead of this device's clock (at most ${CLOCK_SKEW_SECONDS} s)`,
          ),
        };
      return {
        ok: true,
        value: { nonce, profile: lower(profile), start: timestamp },
      };
    },
    o,
  );
  if (!r.ok) return { kind: "efs.planResult", status: "UNKNOWN", reason: r.reason };
  // Don't rebase an emptiness decision, even onto a later nonce allocated by an atomic batch.
  const nonce = input.nonce ?? r.value.nonce;
  if (
    unpinAt &&
    (unpinAt.scope !== journalScope(d) ||
      unpinAt.principal !== principal ||
      unpinAt.nonce !== r.value.nonce ||
      unpinAt.nonce !== nonce)
  )
    return {
      kind: "efs.planResult",
      status: "REFUSED",
      reason: reason(
        "STALE",
        "after-replan",
        "the deployment, author or nonce changed; review the folder again",
      ),
    };
  const deadline = r.value.start + BigInt(input.deadlineSeconds ?? 900);
  const hash = actionsHash(input.actions);
  const digest = nativeIntentDigest({
    realmId: d.realmId,
    principal,
    nonce,
    deadline,
    expectedExecutionSet: executionSet,
    expectedAcceptanceProfile: r.value.profile,
    guardHash: keccak256(guard),
    actionsHash: hash,
  });
  const ctx = {
    nonce,
    deadline,
    expectedExecutionSet: executionSet,
    expectedAcceptanceProfile: r.value.profile,
  };
  const calldata = encodeFunctionData({
    abi: ledgerAbi,
    functionName: "execute",
    args: [input.actions as never, input.bodies, ctx, guard],
  });
  const plan: Plan = {
    kind: "efs.plan",
    v: 1,
    id: digest,
    digest,
    chainId: d.chainId,
    realmId: d.realmId,
    ledger: d.ledger,
    ...(d.genesisBlockHash ? { genesisBlockHash: d.genesisBlockHash } : {}),
    principal,
    account,
    nonce,
    deadline,
    executionSet,
    acceptanceProfile: r.value.profile,
    actions: input.actions,
    bodies: input.bodies,
    calldata,
    ...(guard !== EMPTY_GUARD ? { guard } : {}),
    effects: input.effects,
    basis,
    ...(input.gas !== undefined && input.total !== undefined
      ? { plannedGas: { execution: input.gas, total: input.total } }
      : {}),
  };
  return { kind: "efs.planResult", status: "PLANNED", plan };
}
