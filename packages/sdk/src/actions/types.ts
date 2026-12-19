// SPDX-License-Identifier: MIT

import type { Basis } from "../chain/pool.js";
import type { Reason, RevertInfo } from "../core/errors.js";
import type { Address, Hex, PrincipalId } from "../core/hex.js";
import type { DiscardAdvisory } from "./advisory.js";
import type { GasLimit } from "./gaslimit.js";

/** One ledger action (contracts src/interfaces/Actions.sol), as plain data. */
export interface ActionData {
  kind: number;
  typeId: Hex;
  bodyHashOrRecordId: Hex;
  purpose: Hex;
  subject: Hex;
  role: Hex;
  target: Hex;
  expectedRevision: bigint;
  /**
   * CREATE: the creator's salt (nonzero). BIND: the binding's unsigned strength (0..65,535); UNBIND: its strength,
   * the number being −1 − strength. Every other kind, RELEASE included: zero. (`Action.saltOrStrength`.)
   */
  saltOrStrength: Hex;
}
export { ACTION } from "../generated/constants.js";

/** Stable codes for the client's message catalog. `text` is English, for logs only. */
export interface EffectView {
  code: string;
  args: Readonly<Record<string, string>>;
  text?: string;
}

/** Plain, journal-safe data. `digest` is the native intent digest: the ledger's retry key for this exact plan. */
export interface Plan {
  kind: "efs.plan";
  v: 1;
  id: Hex;
  digest: Hex;
  chainId: number;
  realmId: Hex;
  ledger: Address;
  /**
   * The deployment's genesis.blockHash (DeploymentInfo.genesisBlockHash), when its document names one: part of the
   * lock key, so a plan made on a dev chain since seeded again is never listed or signed on the new one (checkPlan
   * refuses it). Not part of the digest.
   */
  genesisBlockHash?: Hex;
  principal: PrincipalId;
  account: Address;
  nonce: bigint;
  deadline: bigint;
  executionSet: Hex;
  acceptanceProfile: Hex;
  actions: readonly ActionData[];
  bodies: readonly Hex[];
  calldata: Hex;
  /**
   * The read-set guard signed with it (ILedger.execute's `guard`, in the calldata and, as keccak256, in the digest).
   * Absent: none ("0x"), as for every plan made before the guard.
   */
  guard?: Hex;
  effects: readonly EffectView[];
  basis: Basis;
  /**
   * The planner's gas figures for this publication, when a planner made it (PlanInput.gas and .total): `execution`
   * includes intrinsic and calldata gas, `total` adds the state gas (amsterdam only; total − execution is the state
   * gas). Not part of the digest. On a reservoir profile the send's gas limit is never below them (gasLimitOf).
   */
  plannedGas?: { execution: number; total: number };
}

export type PlanSequenceResult =
  | {
      kind: "efs.planSequence";
      status: "PLANNED";
      plans: readonly Plan[];
      /** This journal's discarded-attempt advisory for the account (writer.planSequence sets it; see Review). */
      advisory?: DiscardAdvisory;
    }
  /** `at`: the part that could not be planned. Nothing is sent by planning. */
  | { kind: "efs.planSequence"; status: "REFUSED" | "UNKNOWN"; reason: Reason; at: number };

export type PlanResult =
  | {
      kind: "efs.planResult";
      status: "PLANNED";
      plan: Plan;
      /**
       * This journal's discarded-attempt advisory for the account (see Review): set by writer.planActions, outside the
       * plan (no id or calldata depends on it). planPublication alone reads no journal and leaves it absent, which
       * never means NONE.
       */
      advisory?: DiscardAdvisory;
    }
  | { kind: "efs.planResult"; status: "REFUSED" | "UNKNOWN"; reason: Reason };

export interface Review {
  kind: "efs.review";
  effects: readonly EffectView[];
  prompts: number;
  /**
   * `estimate`: eth_estimateGas on the exact call (null when it failed). `floor`: the visible gas the kernel's floor
   * needs (V of the planning rule), priced from the actions alone with every bind taken as a first statement (an upper
   * bound); null when the deployment's gas model has no floor. `limit`: the gas limit the send will ask the wallet
   * for (or sign), from this estimate by the deployment's rule (planGasLimit): `{ ok: true, gas }`, or `ok: false`
   * with `suggestedParts` when the publication can't fit one transaction; null when there is no estimate. The send
   * estimates again, so the limit it signs can differ slightly: show it as "about". Over txGasCapOf(deployment), a
   * wallet that caps the limit at the cap would cut it.
   */
  gas: { estimate: bigint | null; floor: bigint | null; limit: GasLimit | null };
  /** The simulated call reverted: the plan would fail as it stands (e.g. E_CAS, a stale precondition), else null. */
  wouldRevert: RevertInfo | null;
  stale: boolean;
  atomic: boolean;
  /**
   * This journal's discarded-attempt advisory for the plan's account and deployment, read for this review
   * (docs/design/discarded-attempt-advisory.md): an attempt the person discarded may still land, and this send could
   * then revert and still cost a fee. Show its line above the press while `active` is not empty, and hand this object
   * to the send (SendOpts.reviewedAdvisory).
   */
  advisory: DiscardAdvisory;
}

export type SendResult =
  | {
      kind: "efs.send";
      status: "SUBMITTED";
      planId: Hex;
      txHash: Hex;
      /**
       * Something the app should fix that did not stop the send: the first of `notices`. FIXED_FEE_CHANGED: the
       * chain's base fee is not the one its document states (chain.baseFee.fixed), and the send used the block's.
       * Say "This network's fee changed. Writes still work; the app's network settings need updating."; the figures
       * are in `detail`. TIP_OVER_CEILING: the node's tip was over the ceiling, and the send offered the ceiling
       * instead; show `detail`, the figures are in `tip`.
       */
      notice?: Reason;
      /**
       * Every notice this send met, in that order (FIXED_FEE_CHANGED first). Set whenever `notice` is. Sending an
       * attempt that is already SUBMITTED again returns the ones journaled with it (none for a record written before
       * notices were journaled).
       */
      notices?: readonly Reason[];
    }
  | {
      kind: "efs.send";
      status: "NOT_SENT";
      planId: Hex;
      reason: Reason;
      /**
       * Set when reason.code is OVER_TX_GAS_CAP: the publication is too big for one transaction (not out of date).
       * Split it into about `suggestedParts` publications and send each.
       */
      gas?: { estimate: bigint; cap: bigint; suggestedParts: number };
    }
  | {
      kind: "efs.send";
      status: "AMBIGUOUS";
      planId: Hex;
      reason: Reason;
      /**
       * The notices of the fees this send was signed or asked with, as on SUBMITTED (FIXED_FEE_CHANGED,
       * TIP_OVER_CEILING): the transaction may still land at those fees. Absent when there are none.
       */
      notices?: readonly Reason[];
    }
  /**
   * The ledger refuses this plan as it stands (its simulation reverts; `revert` says with what, e.g. E_CAS when the
   * file's HEAD moved): plan again from fresh state. A wallet on another chain or account is NOT_SENT
   * WALLET_MISMATCH instead, since the same plan can go once the wallet is switched back.
   */
  | {
      kind: "efs.send";
      status: "STALE";
      planId: Hex;
      reasons: readonly string[];
      revert?: RevertInfo;
    }
  | { kind: "efs.send"; status: "BUSY"; planId: Hex };

export interface ReconcileResult {
  kind: "efs.reconcile";
  planId: Hex;
  outcome: "COMMITTED" | "NOT_COMMITTED_PROVEN" | "UNKNOWN";
  /** COMMITTED: also visible at the finalized block. NOT_COMMITTED_PROVEN is always reorg-safe (final). */
  final?: boolean;
  publication?: bigint;
  reason?: Reason;
  /**
   * The block this call's ledger read was at, when the outcome is that read's own. Absent when another call's write
   * won the record first: the outcome is then the record's (its `committedAt` is the winner's evidence).
   */
  basis?: Basis;
}

/**
 * writer.discardDamagedAttempt's answer. DISCARDED: this device no longer tracks the attempt (now, or already): its
 * record keeps everything it had, plus `discarded`; `sequenceId` names the save it is a part of, which is now
 * abandon-only. `reason` is DISCARDED, retry "never", and its `detail` is what to tell the person: "This may already have
 * been saved or could still go through. Discarding stops local tracking, not the transaction. Saving again could
 * duplicate it or cost another fee." It is not a ledger verdict and not a transient UNKNOWN. REFUSED: nothing changed
 * (NOT_IN_JOURNAL, or INVALID: reconcile can read the attempt, or it is settled). BUSY: another submission for this
 * account holds the lock (waitForLock).
 */
export type DiscardResult =
  | {
      kind: "efs.discard";
      planId: Hex;
      status: "DISCARDED" | "REFUSED";
      reason: Reason;
      sequenceId?: Hex;
    }
  | { kind: "efs.discard"; planId: Hex; status: "BUSY"; reason?: undefined };
