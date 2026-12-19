// SPDX-License-Identifier: MIT
// A setting decided by a poll, the integration's half (PM working ruling 2026-12-12). The core's effectiveProperty
// reads K and its pointer D(K) and checks a poll's stated effect on both sides; it never opens or counts a poll
// itself. createPollReader is what it asks: openPoll on that exact revision (which recomputes the tally key from the
// revision's publisher), then pollResult at one block of the chain the poll is counted on. planDecidedBy binds D(K)
// to a poll's revision after the same check the read makes, and publishes the poll's text choices' text/1 records
// when the ledger does not have them yet (a contract applying the result needs each to exist: E_TARGET_MISSING).
import type { PlannerWriter } from "../../actions/advisory.js";
import type { Basis } from "../../chain/pool.js";
import type { Efs } from "../../client.js";
import { type CallOpts, misuse, type Reason, reason } from "../../core/errors.js";
import { lower } from "../../core/hex.js";
import type { Evidence } from "../../deployment/pin.js";
import { openFile, type RevisionRef, readBytes } from "../../files/bytes.js";
import {
  decisionFold,
  decisionPlaces,
  decisionSubject,
  type PollReader,
  type PollReading,
  type PollSelection,
} from "../../tags/decided.js";
import { decidedByKey, type PropertyKeyInput, resolvePropertyKey } from "../../tags/keyform.js";
import type { TagPlanOpts } from "../../tags/plan.js";
import type { PropertySubject } from "../../tags/properties.js";
import {
  type PropertyPlanResult,
  pointerPlan,
  type TextNotPublished,
} from "../../tags/statements.js";
import type { CountReader } from "./count.js";
import { checkDecision } from "./decision-check.js";
import { openDecision } from "./open.js";
import { MAX_POLL_BYTES, POLL_FORMAT_2, parsePoll, pollTypesOf } from "./poll.js";
import { pollResult } from "./result.js";

const sum = (a: Evidence, b: Evidence): Evidence => ({
  attempts: [...a.attempts, ...b.attempts],
  requests: a.requests + b.requests,
});

export interface PollReaderConfig {
  /** Readers for the chains a poll may be counted on (createCountReader), as openPoll takes them. */
  counts?: readonly CountReader[];
  /** Explicit rehearsal policy: also apply a positively labelled TEST poll. Never a CUSTOM or UNKNOWN gate. */
  allowTest?: boolean;
}

/**
 * The poll reader a poll-decided read needs (effectiveProperty's `polls`): it opens the pointer's exact revision with
 * openPoll (the tally key recomputed from the revision's publisher) and reads its tally with pollResult, at one block
 * of the chain the poll is counted on (through `counts` for another chain). Only VERIFIED_HUMANS can decide by
 * default; `allowTest: true` also accepts TEST for rehearsal, visibly labelled. A poll counted by tags is "unknown" at
 * the count stage: counting one is not built.
 */
export function createPollReader(config: PollReaderConfig = {}): PollReader {
  const counts = config.counts ?? [];
  const allowTest = config.allowTest === true;
  if (!Array.isArray(counts)) throw misuse("createPollReader: counts is a list of count readers");
  return Object.freeze({
    kind: "efs.pollReader" as const,
    async read(
      efs: Efs,
      poll: RevisionRef,
      o: CallOpts,
      selection?: PollSelection,
    ): Promise<PollReading> {
      const opened = await openDecision(efs, poll, { ...callOf(o), counts }, selection);
      const fail = (stage: "poll" | "count", r: Reason, evidence: Evidence): PollReading => ({
        ok: false,
        stage,
        reason: r,
        evidence,
      });
      if (opened.status === "OTHER_CHAIN")
        return fail(
          "count",
          reason(
            "UNSUPPORTED_PROFILE",
            "never",
            `the poll is counted on chain ${opened.chainId}, and no count reader for it was given`,
          ),
          opened.evidence,
        );
      if (opened.status === "INVALID")
        return fail("poll", reason("INVALID", "never", opened.why), opened.evidence);
      if (opened.status !== "PRESENT")
        return fail(
          "poll",
          opened.reason ??
            reason(
              opened.status === "UNKNOWN" ? "RPC_ERROR" : "NO_RECORD",
              opened.status === "UNKNOWN" ? "transient" : "never",
              `the poll's revision reads ${opened.status}`,
            ),
          opened.evidence,
        );
      const file = opened.poll.poll;
      if (file.format !== POLL_FORMAT_2)
        return fail(
          "poll",
          reason(
            "POLL_DOES_NOT_DECIDE_THIS",
            "never",
            `${file.format} is a question with no effect`,
          ),
          opened.evidence,
        );
      if (file.count.kind !== "counter")
        return fail(
          "count",
          reason("UNSUPPORTED_PROFILE", "never", "counting a tags poll is not built yet"),
          opened.evidence,
        );
      const gate = opened.poll.gate;
      if (gate.label === "UNKNOWN") return fail("count", gate.reason, opened.evidence);
      if (gate.label !== "VERIFIED_HUMANS" && !(allowTest && gate.label === "TEST"))
        return fail(
          "count",
          reason(
            "UNSUPPORTED_PROFILE",
            "never",
            `the poll gate is ${gate.label}, not verified for this decision`,
          ),
          opened.evidence,
        );
      const chainId = file.count.chainId;
      const basis = chainId === efs.deployment.chainId ? opened.basis : opened.countBasis;
      if (!basis || basis.chainId !== chainId)
        return fail(
          "count",
          reason("RPC_ERROR", "transient", "no gate basis for this count chain"),
          opened.evidence,
        );
      const count =
        chainId === efs.deployment.chainId ? undefined : counts.find((c) => c.chainId === chainId);
      const tally = await pollResult(efs, opened.poll, {
        ...(o.signal ? { signal: o.signal } : {}),
        basis,
        ...(count ? { count } : {}),
      });
      const evidence = sum(opened.evidence, tally.evidence);
      if (tally.status !== "PRESENT") return fail("count", tally.reason, evidence);
      return {
        ok: true,
        format: file.format,
        effect: file.effect,
        choices: file.choices,
        gate,
        counter: file.count.counter,
        publisher: opened.poll.author,
        pollId: tally.pollId,
        counts: tally.counts,
        total: tally.total,
        countBasis: tally.basis,
        evidence,
      };
    },
  });
}

const callOf = (o: CallOpts): CallOpts => ({
  ...(o.signal ? { signal: o.signal } : {}),
  ...(o.atLeast ? { atLeast: o.atLeast } : {}),
});

export interface DecidedByPlanInput {
  /** The subject whose key the poll decides (the poll's effect must state exactly this subject). */
  subject: PropertySubject;
  /** K, in any lane. The four settings keys are MISUSE. */
  key: PropertyKeyInput;
  /** The poll file's exact revision: the pointer binds to it, never to the file's moving HEAD. */
  poll: RevisionRef;
}
export interface DecidedByPlanOpts extends TagPlanOpts {
  /**
   * Publish the text/1 record of each text choice the ledger does not have yet, in the same save (default true, PM
   * 2026-12-12). False: refuse instead (REFUSED TEXT_NOT_PUBLISHED, naming them).
   */
  publishTexts?: boolean;
}
export type DecidedByPlanResult =
  | PropertyPlanResult
  | TextNotPublished
  /** The revision is not an efs-poll/2 poll that decides this key on this subject (`why`): nothing was planned. */
  | {
      kind: "efs.propertyPlan";
      status: "REFUSED";
      code: "POLL_DOES_NOT_DECIDE_THIS" | "INVALID";
      why: string;
    }
  /** The poll file could not be read (its revision, or its bytes verified): nothing was planned. */
  | { kind: "efs.propertyPlan"; status: "UNKNOWN"; reason: Reason; basis?: Basis };

/**
 * Plan your pointer D(key) on `subject` to the poll's exact revision (PM working ruling 2026-12-12): the poll file is
 * read and checked first, as effectiveProperty checks it (efs-poll/2, this realm, this subject, this key, the rule
 * most-votes/1), and the poll's text choices' text/1 records are published in the same save when missing. A pointer
 * decides only while you have no mask on the key; a literal set later takes it back (planProperty, planSetting,
 * planLabel); planReleaseDecidedBy takes it back alone.
 */
export async function planDecidedBy(
  efs: Efs,
  writer: PlannerWriter,
  input: DecidedByPlanInput,
  o: DecidedByPlanOpts = {},
): Promise<DecidedByPlanResult> {
  if (input === null || typeof input !== "object")
    throw misuse("planDecidedBy takes { subject, key, poll }");
  // The caller may reuse the form while loading fold data or opening the file. Only primitives
  // (including an exact key's role id) and our own copies cross that boundary.
  const owner: PlannerWriter = {
    principal: writer.principal,
    guard: writer.guard ?? "auto",
    discardAdvisory: () => writer.discardAdvisory(),
  };
  const subject = decisionSubject(input.subject);
  const poll = { ...input.poll };
  if (poll.kind !== "revision")
    throw misuse(
      "planDecidedBy: poll is the poll file's revision ({ kind: 'revision', recordId })",
    );
  const { publishTexts, ...plan } = o;
  if (plan.atLeast) plan.atLeast = { ...plan.atLeast };
  const raw = input.key;
  const what = "planDecidedBy: the key";
  const key = typeof raw === "string" ? raw : { roleId: resolvePropertyKey(raw, what).id };
  const ready = decisionFold(key, subject, plan.fold);
  const why = ready && (await ready);
  if (why) return { kind: "efs.propertyPlan", status: "UNKNOWN", reason: why };
  const roleId = typeof key === "string" ? resolvePropertyKey(key, what).id : key.roleId;
  const pointer = decidedByKey({ roleId }); // MISUSE for a settings key
  // Keep the typed input for its labels, but use one folding of each segment for the check,
  // topic registration, labels and pointer, even if a supplied fold changes its answer.
  const fold = plan.fold;
  if (fold) {
    const words = new Map<string, string>();
    plan.fold = (typed) => {
      const known = words.get(typed);
      if (known !== undefined) return { ok: true, word: known };
      const result = fold(typed);
      if (!result.ok) return result;
      const word = result.word;
      words.set(typed, word);
      return { ok: true, word };
    };
  }
  const at = decisionPlaces(efs, subject, roleId, plan.fold)[0];
  const kind = "efs.propertyPlan" as const;
  const opened = await openFile(efs, poll, callOf(plan));
  if (opened.status !== "PRESENT")
    return {
      kind,
      status: "UNKNOWN",
      reason:
        opened.reason ??
        reason("NO_RECORD", "transient", `the poll's revision reads ${opened.status}`),
      ...(opened.basis ? { basis: opened.basis } : {}),
    };
  if (opened.file.size > BigInt(MAX_POLL_BYTES))
    return {
      kind,
      status: "REFUSED",
      code: "INVALID",
      why: "not a poll: too large",
    };
  const bytes = await readBytes(efs, opened.file, {
    ...callOf(plan),
    maxBytes: BigInt(MAX_POLL_BYTES),
  });
  if (bytes.grade !== "VERIFIED" || !bytes.bytes)
    return {
      kind,
      status: "UNKNOWN",
      reason:
        bytes.reason ??
        reason("GATEWAY_UNAVAILABLE", "transient", `the poll's bytes read ${bytes.grade}`),
      basis: opened.basis,
    };
  const parsed = parsePoll(bytes.bytes, pollTypesOf(efs.deployment));
  if (!parsed.ok)
    return {
      kind,
      status: "REFUSED",
      code: "INVALID",
      why: `not a poll: ${parsed.why}`,
    };
  const file = parsed.poll;
  if (file.format !== POLL_FORMAT_2 || !at)
    return {
      kind,
      status: "REFUSED",
      code: "POLL_DOES_NOT_DECIDE_THIS",
      why: `${file.format} is a question with no effect`,
    };
  const { problem } = await checkDecision(
    efs,
    file,
    opened.basis,
    { subject: at.expect, key: roleId, up: 0 },
    "adopt",
    plan,
  );
  if (problem) {
    if (problem.code === "INVALID" || problem.code === "POLL_DOES_NOT_DECIDE_THIS")
      return {
        kind,
        status: "REFUSED",
        code: problem.code === "INVALID" ? "INVALID" : "POLL_DOES_NOT_DECIDE_THIS",
        why: problem.detail ?? "invalid decision",
      };
    return { kind, status: "UNKNOWN", reason: problem, basis: opened.basis };
  }
  const texts = file.choices.flatMap((c) => (c.value.kind === "text" ? [c.value.text] : []));
  const planned = await pointerPlan(
    efs,
    owner,
    { subject, key: { roleId }, revision: opened.file.revision },
    { texts, publish: publishTexts !== false },
    plan,
  );
  if (
    planned.status === "PLANNED" &&
    (planned.review.author !== lower(owner.principal) ||
      planned.review.subject.id !== at.id ||
      planned.review.keyId !== pointer.id ||
      planned.review.target !== lower(poll.recordId))
  )
    return {
      kind,
      status: "REFUSED",
      code: "POLL_DOES_NOT_DECIDE_THIS",
      why: "the plan does not match the checked poll and position",
    };
  return planned;
}
