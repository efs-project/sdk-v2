// SPDX-License-Identifier: MIT
// createWriter: the write side of a client, bound to one account and one journal.
import type { Efs } from "../client.js";
import { type CallOpts, EfsFault } from "../core/errors.js";
import { type Address, type Hex, lower, type PrincipalId } from "../core/hex.js";
import { keyPrincipal } from "../protocol/keys.js";
import {
  type DiscardAdvisory,
  type HideResult,
  hideDiscardWarning,
  readAdvisory,
} from "./advisory.js";
import { planGasLimit } from "./gaslimit.js";
import { type GuardMode, headsOfGuardBytes } from "./guard.js";
import { type AttemptRecord, isDiscarded, type Journal, lockKey } from "./journal.js";
import { type PlanInput, planPublication } from "./plan.js";
import { waitForReceipt } from "./receipt.js";
import { type ReconcileOpts, reconcileAttempt } from "./reconcile.js";
import { type Authorizer, estimate, type SendOpts, sendPlan } from "./send.js";
import {
  type SequenceOpts,
  type SequencePartInput,
  type SequenceProgress,
  sequenceOps,
} from "./sequence.js";
import { gasPlanFor, type PlannedAction, ruleGas } from "./split.js";
import type {
  DiscardResult,
  Plan,
  PlanResult,
  PlanSequenceResult,
  ReconcileResult,
  Review,
  SendResult,
} from "./types.js";

export interface WriterConfig {
  authorizer: Authorizer;
  journal: Journal;
  /**
   * Whether the planners guard this writer's publications with the read-set guard (default "auto": whenever the
   * deployment's live execution set has it). "always" refuses to plan on a Realm without it (NOT_VERIFIED_DEPLOYMENT);
   * "never" sends no guard, for an app that trusts its own node. A guard binds each written head's state, revision,
   * admission and target, not only its revision, so an endpoint's false head report reverts instead of landing.
   */
  guard?: GuardMode;
}

export interface RunResult {
  kind: "efs.run";
  send: SendResult;
  reconcile?: ReconcileResult;
}

export interface EfsWriter {
  readonly account: Address;
  readonly principal: PrincipalId;
  /** The writer's guard mode (WriterConfig.guard), which the planners read. */
  readonly guard: GuardMode;
  /** Plan a publication from raw actions (the Files planner builds these for you). */
  planActions(input: Omit<PlanInput, "account">, o?: CallOpts): Promise<PlanResult>;
  /**
   * Plan the parts of one save (for example the output of splitPublications) as consecutive native nonces: part 0
   * takes the next nonce, part i that nonce + i. Send them in order; each part is its own plan, journal record and
   * ledger nonce, admitted at most once, so a failure anywhere is reconciled part by part.
   */
  planSequence(
    parts: readonly Omit<PlanInput, "account" | "nonce">[],
    o?: CallOpts,
  ): Promise<PlanSequenceResult>;
  review(plan: Plan, o?: CallOpts): Promise<Review>;
  send(plan: Plan, o?: SendOpts): Promise<SendResult>;
  reconcile(planId: Hex, o?: ReconcileOpts): Promise<ReconcileResult>;
  /** send, then reconcile once it is SUBMITTED or AMBIGUOUS. Never retries on its own. */
  run(plan: Plan, o?: SendOpts & ReconcileOpts): Promise<RunResult>;
  pending(): Promise<AttemptRecord[]>;
  /**
   * A save split into several publications (for example the parts of splitPublications), made resumable. Atomic
   * EIP-5792 wallets get one request for all parts; otherwise parts go one at a time, each planned just before it
   * is sent. COMPLETE is the only success; PARTIAL means "k of N saved, continue with resume".
   */
  runSequence(parts: readonly SequencePartInput[], o?: SequenceOpts): Promise<SequenceProgress>;
  /** Continue a sequence. The only sequence call that may prompt. */
  resume(sequenceId: Hex, o?: SequenceOpts): Promise<SequenceProgress>;
  /** Settle a sequence from the ledger alone: never prompts (safe on every app start). */
  reconcileSequence(sequenceId: Hex, o?: SequenceOpts): Promise<SequenceProgress>;
  /** Open sequences of this account (neither COMPLETE nor ABANDONED). */
  pendingSequences(): Promise<SequenceProgress[]>;
  /**
   * Stop offering to continue; committed parts stay on chain. Refused while a part is in flight (a discarded part
   * does not count).
   */
  abandon(sequenceId: Hex, o?: SequenceOpts): Promise<SequenceProgress>;
  /**
   * Stop tracking an attempt whose record is damaged past recovery (reconcile answers UNKNOWN RECORD_DAMAGED): a
   * standalone attempt or a part of a save, under this account's submission lock (waitForLock as for send). Evidence
   * kept, a local disposition recorded, never a ledger verdict; idempotent across a restart. A discarded attempt is no
   * longer pending, holds no ledger nonce and is never sent again; its save is abandon-only. Tell the person
   * `reason.detail`. Never prompts or sends.
   */
  discardDamagedAttempt(
    planId: Hex,
    o?: { waitForLock?: boolean | number },
  ): Promise<DiscardResult>;
  /**
   * This journal's discarded-attempt advisory for this account on this deployment: the attempts the person discarded
   * that may still land (docs/design/discarded-attempt-advisory.md). One local journal read; never prompts, never
   * reads a chain, never throws (UNREAD when the journal can't be read). Every planner that takes this writer calls
   * it for its PLANNED answer; a writer-shaped object passed to a planner must have it too.
   */
  discardAdvisory(): Promise<DiscardAdvisory>;
  /**
   * Hide (`hidden: true`) or show again the warning of one discarded attempt that proves nothing (`proves: null`: no
   * ledger read can ever clear it), under this account's lock (waitForLock as for send; default false). Changes no
   * evidence: its `collision` and `outcome` stay UNKNOWN, `hidden` is set, and it leaves `active`, but a press still
   * counts it, and it never mutes another discard. Say HIDE_WARNING_WORDS before the press. Never prompts or sends.
   */
  hideDiscardWarning(
    planId: Hex,
    o: { hidden: boolean; waitForLock?: boolean | number },
  ): Promise<HideResult>;
}

/** V for a plan's actions alone (no shapes or rows known): every bind a first statement, so an upper bound. */
function floorOf(
  efs: Efs,
  plan: { actions: readonly PlannedAction["action"][]; bodies: readonly Hex[]; guard?: Hex },
): bigint | null {
  const g = gasPlanFor(efs.deployment);
  if (!g.ok || !g.model.floor) return null;
  // the guard's heads, if it carries one, all at the dearest term, on its first action
  const heads = headsOfGuardBytes(plan.guard);
  const list: PlannedAction[] = plan.actions.map((action, i) => ({
    action,
    body: plan.bodies[i] ?? "0x",
    firstStatement: true,
    ...(i === 0 && heads ? { guard: heads } : {}),
  }));
  return BigInt(ruleGas(list, g.model, false, g.typeNames).V);
}

/**
 * A writer for one account: plan, review, send and reconcile publications, and run split saves (runSequence,
 * resume), each plan journaled before it can broadcast and admitted by the ledger at most once. A lost response is
 * AMBIGUOUS until reconcile settles it from the ledger (api-0.1, "What a save guarantees"). The authorizer is a
 * wallet (EIP-1193) or a local account.
 */
export async function createWriter(
  efs: Efs,
  config: WriterConfig,
  o: CallOpts = {},
): Promise<EfsWriter> {
  const a = config.authorizer;
  let account: Address;
  if (a.kind === "local") account = lower(a.account.address);
  else if (a.account) account = lower(a.account);
  else {
    // eth_accounts never prompts; connecting (eth_requestAccounts) is the app's job.
    const accounts = (await a.provider.request({ method: "eth_accounts" })) as string[];
    if (!accounts?.[0])
      throw new EfsFault(
        "MISUSE",
        "the wallet has no connected account: connect it first (eth_requestAccounts)",
      );
    account = lower(accounts[0] as Address);
  }
  void o;
  const principal = keyPrincipal(account);
  const lock = lockKey({ ...efs.deployment, account });
  const planParts = async (
    parts: readonly Omit<PlanInput, "account" | "nonce">[],
    opts?: CallOpts,
  ): Promise<PlanSequenceResult> => {
    if (parts.length === 0) throw new EfsFault("MISUSE", "planSequence needs at least one part");
    const plans: Plan[] = [];
    for (let i = 0; i < parts.length; i++) {
      const first = plans[0];
      const r = await planPublication(
        efs,
        {
          ...(parts[i] as Omit<PlanInput, "account">),
          account,
          ...(first ? { nonce: first.nonce + BigInt(i) } : {}),
        },
        opts,
      );
      if (r.status !== "PLANNED")
        return { kind: "efs.planSequence", status: r.status, reason: r.reason, at: i };
      plans.push(r.plan);
    }
    return { kind: "efs.planSequence", status: "PLANNED", plans };
  };
  const writer: EfsWriter = {
    account,
    principal,
    guard: config.guard ?? "auto",
    async planActions(input, opts) {
      const r = await planPublication(efs, { ...input, account }, opts);
      return r.status === "PLANNED" ? { ...r, advisory: await writer.discardAdvisory() } : r;
    },
    discardAdvisory: () => readAdvisory(config.journal, lock),
    hideDiscardWarning: (planId, o) => hideDiscardWarning(config.journal, lock, planId, o),
    async planSequence(parts, opts) {
      const r = await planParts(parts, opts);
      return r.status === "PLANNED" ? { ...r, advisory: await writer.discardAdvisory() } : r;
    },
    async review(plan, opts) {
      const est = await estimate(efs, plan, opts);
      const pin = await efs.at("latest", opts);
      const stale = pin.status !== "VERIFIED" || pin.basis.executionSet !== plan.executionSet;
      return {
        kind: "efs.review",
        effects: plan.effects,
        prompts: 1,
        gas: {
          estimate: "gas" in est ? est.gas : null,
          floor: floorOf(efs, plan),
          limit: "gas" in est ? planGasLimit(efs.deployment, plan, est.gas) : null,
        },
        wouldRevert: "revert" in est ? est.revert : null,
        stale,
        atomic: true,
        // The plan's own lock (its account and deployment), read last: the freshest part of the review.
        advisory: await readAdvisory(config.journal, lockKey(plan)),
      };
    },
    send: (plan, opts) => sendPlan(efs, config.journal, a, plan, opts),
    reconcile: (planId, opts) => reconcileAttempt(efs, config.journal, planId, opts),
    async run(plan, opts) {
      const send = await sendPlan(efs, config.journal, a, plan, opts);
      if (send.status !== "SUBMITTED" && send.status !== "AMBIGUOUS")
        return { kind: "efs.run", send };
      if (send.status === "SUBMITTED") await waitForReceipt(efs, send.txHash, opts);
      return {
        kind: "efs.run",
        send,
        reconcile: await reconcileAttempt(efs, config.journal, plan.id, opts),
      };
    },
    // A discarded attempt is no longer tracked.
    pending: async () => (await config.journal.unresolved(lock)).filter((r) => !isDiscarded(r)),
    ...sequenceOps({
      efs,
      journal: config.journal,
      authorizer: a,
      account,
      lock,
      plan: (input, opts) => planPublication(efs, { ...input, account }, opts),
      // A save's own planning reads no advisory: its send checks the reviewed one under the lock.
      planSequence: planParts,
    }),
  };
  return writer;
}

export { waitForReceipt } from "./receipt.js";
