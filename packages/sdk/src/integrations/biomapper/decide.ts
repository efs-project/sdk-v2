// SPDX-License-Identifier: MIT
// A setting decided by a poll, the integration's half (PM working ruling 2026-12-12). The core's effectiveProperty
// reads K and its pointer D(K) and checks a poll's stated effect on both sides; it never opens or counts a poll
// itself. createPollReader is what it asks: openPoll on that exact revision (which recomputes the tally key from the
// revision's publisher), then pollResult at one block of the chain the poll is counted on. planDecidedBy binds D(K)
// to a poll's revision after the same check the read makes, and publishes the poll's text choices' text/1 records
// when the ledger does not have them yet (a contract applying the result needs each to exist: E_TARGET_MISSING).
import type { GuardMode } from "../../actions/guard.js";
import type { Basis } from "../../chain/pool.js";
import type { Efs } from "../../client.js";
import { type CallOpts, misuse, type Reason, reason } from "../../core/errors.js";
import type { PrincipalId } from "../../core/hex.js";
import type { Evidence } from "../../deployment/pin.js";
import { openFile, type RevisionRef, readBytes } from "../../files/bytes.js";
import {
  type DecisionEffect,
  type DecisionValue,
  decisionPlaces,
  type PollReader,
  type PollReading,
  readingRefusal,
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
import { openPoll } from "./open.js";
import { MAX_POLL_BYTES, parsePoll } from "./poll.js";
import { pollResult } from "./result.js";

const none: Evidence = { attempts: [], requests: 0 };
const sum = (a: Evidence, b: Evidence): Evidence => ({
  attempts: [...a.attempts, ...b.attempts],
  requests: a.requests + b.requests,
});

/** A parsed poll file as the decision reads it: its format, and for efs-poll/2 its effect and valued choices. */
type Decidable = {
  format: string;
  effect?: DecisionEffect;
  choices: readonly { label: string; value?: DecisionValue }[];
};

export interface PollReaderConfig {
  /** Readers for the chains a poll may be counted on (createCountReader), as openPoll takes them. */
  counts?: readonly CountReader[];
}

/**
 * The poll reader a poll-decided read needs (effectiveProperty's `polls`): it opens the pointer's exact revision with
 * openPoll (the tally key recomputed from the revision's publisher) and reads its tally with pollResult, at one block
 * of the chain the poll is counted on (through `counts` for another chain). A poll counted by tags is "unknown" at
 * the count stage: counting one is not built.
 */
export function createPollReader(config: PollReaderConfig = {}): PollReader {
  const counts = config.counts ?? [];
  if (!Array.isArray(counts)) throw misuse("createPollReader: counts is a list of count readers");
  return Object.freeze({
    kind: "efs.pollReader" as const,
    async read(efs: Efs, poll: RevisionRef, o: CallOpts): Promise<PollReading> {
      const opened = await openPoll(efs, poll, { ...callOf(o), counts });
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
      const file = opened.poll.poll as unknown as Decidable;
      if (!file.effect)
        return fail(
          "poll",
          reason(
            "POLL_DOES_NOT_DECIDE_THIS",
            "never",
            `${file.format} is a question with no effect`,
          ),
          opened.evidence,
        );
      const chainId = opened.poll.poll.count.chainId;
      const count =
        chainId === efs.deployment.chainId ? undefined : counts.find((c) => c.chainId === chainId);
      const tally = await pollResult(efs, opened.poll, {
        ...callOf(o),
        ...(count ? { count } : {}),
      });
      const evidence = sum(opened.evidence, tally.evidence);
      if (tally.status !== "PRESENT") return fail("count", tally.reason, evidence);
      return {
        ok: true,
        format: file.format,
        effect: file.effect,
        choices: file.choices.map((c) => ({ label: c.label, value: c.value as DecisionValue })),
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
  | { kind: "efs.propertyPlan"; status: "REFUSED"; code: "POLL_DOES_NOT_DECIDE_THIS"; why: string }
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
  writer: { readonly principal: PrincipalId; readonly guard?: GuardMode },
  input: DecidedByPlanInput,
  o: DecidedByPlanOpts = {},
): Promise<DecidedByPlanResult> {
  if (input === null || typeof input !== "object")
    throw misuse("planDecidedBy takes { subject, key, poll }");
  const k = resolvePropertyKey(input.key, "planDecidedBy: the key");
  decidedByKey(k.lane === "id" ? { roleId: k.id } : { bytes: k.bytes }); // MISUSE for a settings key
  if (input.poll?.kind !== "revision")
    throw misuse(
      "planDecidedBy: poll is the poll file's revision ({ kind: 'revision', recordId })",
    );
  const at = decisionPlaces(efs, input.subject, k.id, o.fold)[0];
  const { publishTexts, ...plan } = o;
  const kind = "efs.propertyPlan" as const;
  const opened = await openFile(efs, input.poll, callOf(o));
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
      code: "POLL_DOES_NOT_DECIDE_THIS",
      why: "not a poll: too large",
    };
  const bytes = await readBytes(efs, opened.file, {
    ...callOf(o),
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
  const parsed = parsePoll(bytes.bytes);
  if (!parsed.ok)
    return {
      kind,
      status: "REFUSED",
      code: "POLL_DOES_NOT_DECIDE_THIS",
      why: `not a poll: ${parsed.why}`,
    };
  const file = parsed.poll as unknown as Decidable;
  // The read's own both-sides check, at this subject (a pointer decides at its own place: up 0).
  const why = file.effect
    ? readingRefusal(
        {
          ok: true,
          format: file.format,
          effect: file.effect,
          choices: file.choices as { label: string; value: DecisionValue }[],
          counts: file.choices.map(() => 0n),
          total: 0n,
          countBasis: opened.basis,
          evidence: none,
        },
        { realm: efs.deployment.realmId, subject: at?.expect ?? null, key: k.id, up: 0 },
      )
    : `${file.format} is a question with no effect`;
  if (why) return { kind, status: "REFUSED", code: "POLL_DOES_NOT_DECIDE_THIS", why };
  const texts = file.choices.flatMap((c) => (c.value?.kind === "text" ? [c.value.text] : []));
  return pointerPlan(
    efs,
    writer,
    { subject: input.subject, key: input.key, revision: opened.file.revision },
    { texts, publish: publishTexts !== false },
    plan,
  );
}
