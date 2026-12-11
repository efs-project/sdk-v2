// SPDX-License-Identifier: MIT
/**
 * `@efs/sdk/integrations/biomapper/testing`: rehearsal helpers for Biomapper polls on a local chain (PM 2026-12-11).
 * Never imported by `@efs/sdk` or `@efs/sdk/integrations/biomapper` (test/biomapper-testing.test.ts walks both import
 * graphs), so no app pays for it unless it imports this entry.
 *
 * - `localTestPollCode()`: the TestGate's and GatedPoll's runtime code, to install at `localTestPoll()`'s addresses.
 * - `planTestAllow(efs, { gate, scope, account, from? })` and `sendTestAllow(efs, wallet, plan)`: TestGate.allow, planned,
 *   reviewed and sent like a vote. Refused, unsent, unless the gate's code is the TestGate's. Anyone can allow anyone
 *   at a test gate, and the review says so.
 *
 * The client keeps its own dev config and its "local RPC only" rule: this entry supplies facts and a plan, not policy.
 */
import type { Hex } from "../../../core/hex.js";
import { GATED_POLL_RUNTIME, TEST_GATE_RUNTIME } from "./code.js";

export type {
  TestAllowOpts,
  TestAllowPlan,
  TestAllowPlanResult,
  TestAllowReview,
  TestAllowSendResult,
} from "./allow.js";
export { planTestAllow, sendTestAllow, testGateAbi } from "./allow.js";

/** The runtime code a local rehearsal chain installs at localTestPoll()'s addresses. */
export interface LocalTestPollCode {
  /** TestGate's runtime code: its keccak256 is localTestPoll().gateCodehash. */
  gateRuntime: Hex;
  /** GatedPoll's runtime code: its keccak256 is localTestPoll().counterCodehash. */
  counterRuntime: Hex;
}

/**
 * TestGate's and GatedPoll's runtime code, from the vendored poll artifact. Pure; a fresh frozen object each call.
 * For local rehearsal chains only (anvil_setCode at localTestPoll()'s addresses).
 */
export function localTestPollCode(): LocalTestPollCode {
  return Object.freeze({ gateRuntime: TEST_GATE_RUNTIME, counterRuntime: GATED_POLL_RUNTIME });
}
