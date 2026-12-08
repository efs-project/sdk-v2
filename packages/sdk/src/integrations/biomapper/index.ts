// SPDX-License-Identifier: MIT
/**
 * `@efs/sdk/integrations/biomapper`: one person, one vote with Humanode's Biomapper (PM 2026-12-08; contracts-v2
 * docs/BIOMAPPER-VOTE.md). An integration beside the SDK, never part of it: the core entry points do not import it and
 * know nothing of Humanode, and an app that never imports this pays nothing for it.
 *
 * - The check: `currentGeneration(efs)` and `isUniqueHuman(efs, account, generation)`, two BiomapperLog reads at one
 *   basis on the client's own endpoints. A failed read is UNKNOWN, never "not unique".
 * - Gates: `gateLabel(chainId, address, codehash)` says "verified humans" only for a gate on the list this SDK ships
 *   (KNOWN_GATES: chain, address and code hash together); Humanode's mock is TEST; anything else is CUSTOM. In a
 *   counter poll the counter must be one this SDK vouches for too (KNOWN_COUNTERS, by code hash), or the gate shows
 *   CUSTOM: the counts come from the counter.
 */

export { eligibilityAbi, gatedPollAbi } from "./abi.js";
export type { BiomapperChain, GateKind, GateLabel, KnownCounter, KnownGate } from "./chains.js";
export {
  BIOMAPPER_CHAINS,
  biomapperChain,
  counterKnown,
  gateLabel,
  KNOWN_COUNTERS,
  KNOWN_GATES,
  logOfGate,
} from "./chains.js";
export type { BiomapperOpts, GenerationResult, UniqueHumanResult } from "./check.js";
export { biomapperLogAbi, currentGeneration, isUniqueHuman } from "./check.js";
export type { OpenedPoll, PollOpenResult } from "./open.js";
export { openPoll } from "./open.js";
export type { ParsedPoll, PollChoice, PollCount, PollFile, PollKeyFields } from "./poll.js";
export {
  encodePoll,
  generationOfScope,
  MAX_CHOICES,
  MAX_POLL_BYTES,
  POLL_DOMAIN,
  POLL_FORMAT,
  parsePoll,
  pollIdOf,
  scopeOfGeneration,
} from "./poll.js";
export type { Eligibility, PollResult, PollResultOpts } from "./result.js";
export { pollResult } from "./result.js";
export type { VoteOpts, VotePlan, VotePlanResult, VoteReview, VoteSendResult } from "./vote.js";
export { planRetract, planVote, sendVote } from "./vote.js";
