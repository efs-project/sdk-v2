// SPDX-License-Identifier: MIT
/**
 * `@efs/sdk/integrations/biomapper`: one person, one vote with Humanode's Biomapper (PM 2026-12-08; contracts-v2
 * docs/BIOMAPPER-VOTE.md). The core shares decision types only; it never imports the integration at runtime.
 *
 * - The check: `currentGeneration(efs)` and `isUniqueHuman(efs, account, generation)`, two BiomapperLog reads at one
 *   basis on the client's own endpoints. A failed read is UNKNOWN, never "not unique".
 * - Labels: `openPoll` decides each poll's gate label from reads at one block (PM rules R1 to R4): VERIFIED_HUMANS
 *   only for a pinned chain, counter, gate and real BiomapperLog proxy, on a node that is not anvil or Hardhat, for a
 *   real generation; the test gate is TEST; anything else is CUSTOM; a failed read is UNKNOWN. Pages show the label,
 *   and never compute one: no function here labels a gate from outside facts.
 * - Another chain (PM 2026-12-08): a poll's file lives on the EFS chain, and its count on the chain it names. For a
 *   count chain that is not the client's, `createCountReader({ chainId, rpcs })` gives the app a reader with its own
 *   endpoints (each checked for that chain id). `openPoll(efs, file, { counts: [reader] })` reads the label there, at
 *   one block of that chain, and returns both bases; `pollResult`, `planVote`, `planRetract` and `sendVote` take it as
 *   `count`. With no reader for the poll's chain, openPoll says OTHER_CHAIN.
 * - Writing a poll (PM 2026-12-11): `pollScopeFor(efs, gate)` gives the scope a new poll behind a gate takes (a
 *   Biomapper gate's current generation; the test gate's default; a custom gate needs the caller's), and
 *   `checkPollContracts(efs, count)` reads the codes at the gate and counter and the label the poll would get, at one
 *   block, before it is published. `localTestPoll()` names where a local rehearsal chain's test gate and counter sit.
 * - A setting decided by a poll (PM 2026-12-12): `createPollReader({ counts })` is what the core's effectiveProperty
 *   and nameToShow take as `polls` to open and count a pointer's poll; `planDecidedBy` binds the pointer D(K) to an
 *   efs-poll/2 poll's revision after checking the poll states this subject and key. The default reader requires
 *   VERIFIED_HUMANS at the tally block. Only an explicit allowTest: true also accepts TEST for rehearsals.
 */

export { eligibilityAbi, gatedPollAbi } from "./abi.js";
export type { BiomapperChain, GateKind, KnownCounter, KnownGate } from "./chains.js";
export { BIOMAPPER_CHAINS, biomapperChain, KNOWN_COUNTERS, KNOWN_GATES } from "./chains.js";
export type { BiomapperOpts, GenerationResult, UniqueHumanResult } from "./check.js";
export { biomapperLogAbi, currentGeneration, isUniqueHuman } from "./check.js";
export type { ContractCode, PollContractsOpts, PollContractsResult } from "./contracts.js";
export { checkPollContracts } from "./contracts.js";
export type { CountChain, CountReader, CountReaderConfig } from "./count.js";
export { createCountReader } from "./count.js";
export type {
  DecidedByPlanInput,
  DecidedByPlanOpts,
  DecidedByPlanResult,
  PollReaderConfig,
} from "./decide.js";
export { createPollReader, planDecidedBy } from "./decide.js";
export type { GateLabel } from "./label.js";
export type { LocalTestPoll } from "./local.js";
export { localTestPoll } from "./local.js";
export type { OpenedPoll, OpenPollOpts, PollOpenResult } from "./open.js";
export { openPoll } from "./open.js";
export type {
  ParsedPoll,
  PollChoice,
  PollChoice2,
  PollCount,
  PollEffect,
  PollFile,
  PollFile2,
  PollFileCheck,
  PollKeyFields,
  PollRefusal,
  PollValue,
  PollValueKind,
  PollWords,
} from "./poll.js";
export {
  checkPollFile,
  effectMatches,
  encodePoll,
  generationOfScope,
  MAX_CHOICES,
  MAX_POLL_BYTES,
  newPollRound,
  POLL_DOMAIN,
  POLL_FORMAT,
  POLL_FORMAT_2,
  POLL_TEXT_TYPE,
  POLL2_COMMIT_OFFSET,
  POLL2_HEAD_LENGTH,
  POLL2_PREFIX,
  parsePoll,
  pollCommit,
  pollIdOf,
  pollWords,
  scopeOfGeneration,
  valueWords,
} from "./poll.js";
export type { Eligibility, PollResult, PollResultOpts } from "./result.js";
export { pollResult } from "./result.js";
export type { PollGateKind, PollScopeOpts, PollScopeResult } from "./scope.js";
export { pollScopeFor } from "./scope.js";
export type { VoteOpts, VotePlan, VotePlanResult, VoteReview, VoteSendResult } from "./vote.js";
export { planRetract, planVote, sendVote } from "./vote.js";
