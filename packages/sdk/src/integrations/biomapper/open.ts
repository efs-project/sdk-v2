// SPDX-License-Identifier: MIT
// Open a poll: the file's revision and who published it, its bytes (verified), the poll they hold, the key recomputed
// from both, and the gate's label (label.ts: R1 to R4) from reads at the same block. A poll whose choices are not
// revisions at that block, or whose bytes are not a poll, is INVALID with the reason: it is never counted.
import { keccak256 } from "viem";
import type { Basis } from "../../chain/pool.js";
import { onEndpoint, type Step } from "../../chain/pool.js";
import type { Efs } from "../../client.js";
import type { Reason } from "../../core/errors.js";
import { reason } from "../../core/errors.js";
import { type Address, type Hex, lower, type PrincipalId } from "../../core/hex.js";
import type { Evidence } from "../../deployment/pin.js";
import {
  type Ctx,
  type FileRef,
  type OpenedFile,
  openFile,
  type ReadOpts,
  type RevisionRef,
  readBytes,
  resolveRevision,
} from "../../files/bytes.js";
import { type GateLabel, readLabel } from "./label.js";
import { MAX_POLL_BYTES, type PollFile, parsePoll, pollIdOf } from "./poll.js";

/** A poll as one read saw it. */
export interface OpenedPoll {
  /** The poll file's revision as opened (its `revisionPublisher` is the poll's author). */
  file: OpenedFile;
  poll: PollFile;
  /** The principal that published the poll's revision: the key's author. */
  author: PrincipalId;
  /** keccak256 of the file's exact bytes: the key's subject. */
  subject: Hex;
  /** The tally's id in the counter, recomputed here: never read from anywhere. */
  pollId: Hex;
  /**
   * The gate, its code hash at the basis (null: no code there; absent: the read failed, so the label is UNKNOWN), and
   * what this SDK can say about it. Decided by the SDK only (label.ts); a page shows it, never recomputes it.
   */
  gate: { address: Address; codehash?: Hex | null } & GateLabel;
  /** A counter poll's counter and its code hash at the basis (null: no code there; absent: the read failed). */
  counter?: { address: Address; codehash?: Hex | null };
}

export type PollOpenResult =
  | {
      kind: "biomapper.poll";
      status: "PRESENT";
      poll: OpenedPoll;
      basis: Basis;
      evidence: Evidence;
    }
  | {
      /** The file is there but is not a poll this SDK counts (`why`). */
      kind: "biomapper.poll";
      status: "INVALID";
      why: string;
      file?: OpenedFile;
      basis?: Basis;
      evidence: Evidence;
    }
  | {
      /** A poll counted on another chain: this client can't read its tally. */
      kind: "biomapper.poll";
      status: "OTHER_CHAIN";
      chainId: number;
      file: OpenedFile;
      basis: Basis;
      evidence: Evidence;
    }
  | {
      kind: "biomapper.poll";
      status: "ABSENT_PROVEN" | "MASKED" | "CONFLICT" | "UNKNOWN";
      reason?: Reason;
      basis?: Basis;
      evidence: Evidence;
    };

const sum = (a: Evidence, b: Evidence): Evidence => ({
  attempts: [...a.attempts, ...b.attempts],
  requests: a.requests + b.requests,
});

/** Open a poll file: a FileRef (its HEAD under the Lens) or a RevisionRef (that poll exactly). */
export async function openPoll(
  efs: Efs,
  target: FileRef | RevisionRef,
  o: ReadOpts = {},
): Promise<PollOpenResult> {
  const kind = "biomapper.poll" as const;
  const opened = await openFile(efs, target, o);
  let evidence = opened.evidence;
  if (opened.status === "INVALID")
    return {
      kind,
      status: "INVALID",
      why: opened.reason?.detail ?? "not a file this SDK opens",
      evidence,
    };
  if (opened.status !== "PRESENT")
    return {
      kind,
      status: opened.status,
      ...(opened.reason ? { reason: opened.reason } : {}),
      ...(opened.basis ? { basis: opened.basis } : {}),
      evidence,
    };
  const file = opened.file;
  const basis = opened.basis;
  if (file.size > BigInt(MAX_POLL_BYTES))
    return {
      kind,
      status: "INVALID",
      why: `larger than ${MAX_POLL_BYTES} bytes`,
      file,
      basis,
      evidence,
    };
  const bytes = await readBytes(efs, file, {
    maxBytes: BigInt(MAX_POLL_BYTES),
    ...(o.signal ? { signal: o.signal } : {}),
  });
  evidence = sum(evidence, bytes.evidence);
  if (bytes.grade !== "VERIFIED" || !bytes.bytes)
    return {
      kind,
      status: "UNKNOWN",
      reason:
        bytes.reason ??
        reason("GATEWAY_UNAVAILABLE", "transient", `the poll's bytes read ${bytes.grade}`),
      basis,
      evidence,
    };
  const parsed = parsePoll(bytes.bytes);
  if (!parsed.ok) return { kind, status: "INVALID", why: parsed.why, file, basis, evidence };
  const poll = parsed.poll;
  if (poll.count.chainId !== efs.deployment.chainId)
    return { kind, status: "OTHER_CHAIN", chainId: poll.count.chainId, file, basis, evidence };
  if (keccak256(bytes.bytes) !== parsed.subject)
    throw new Error("unreachable: subject is the bytes' hash");

  // At the open's block: every choice a revision.
  const ctx: Ctx = { efs, requests: 0 };
  const r = await onEndpoint(
    efs._internal.pool,
    async (s): Promise<Step<{ bad: number | null; why?: string }>> => {
      ctx.requests++;
      const revs = await Promise.all(
        poll.choices.map((c) => resolveRevision(ctx, s, basis, c.target, undefined, null, false)),
      );
      for (const [i, rv] of revs.entries()) {
        if (!rv.ok) return rv;
        if (rv.value.status === "UNKNOWN")
          return {
            ok: false,
            retryElsewhere: true,
            reason: rv.value.reason ?? reason("RPC_ERROR", "transient"),
          };
        if (rv.value.status !== "PRESENT")
          return { ok: true, value: { bad: i, why: rv.value.status } };
      }
      return { ok: true, value: { bad: null } };
    },
    o,
  );
  evidence = sum(evidence, { attempts: r.attempts, requests: ctx.requests });
  if (!r.ok) return { kind, status: "UNKNOWN", reason: r.reason, basis, evidence };
  if (r.value.bad !== null)
    return {
      kind,
      status: "INVALID",
      why: `choice ${r.value.bad}'s target is not a revision at this block (${r.value.why})`,
      file,
      basis,
      evidence,
    };
  const author = lower(file.revisionPublisher) as PrincipalId;
  const pollId = pollIdOf({
    author,
    gate: poll.count.gate,
    scope: poll.count.scope,
    choices: poll.choices.length,
    subject: parsed.subject,
  });
  // The label's reads at the same block (a failure there is a label of UNKNOWN, not a failed open: R4).
  const seen = await readLabel(
    efs,
    {
      gate: poll.count.gate,
      scope: poll.count.scope,
      counter: poll.count.kind === "counter" ? poll.count.counter : undefined,
    },
    basis,
    o,
  );
  evidence = sum(evidence, seen.evidence);
  const label = seen.label;
  // The counter calls eligible(account, scope): a BiomapperLog has no such function, so every vote would revert.
  if (poll.count.kind === "counter" && "kind" in label && label.kind === "biomapper-log")
    return {
      kind,
      status: "INVALID",
      why: "a counter poll's gate must answer eligible(account, scope); this one is a BiomapperLog (use its gate)",
      file,
      basis,
      evidence,
    };
  return {
    kind,
    status: "PRESENT",
    poll: {
      file,
      poll,
      author,
      subject: parsed.subject,
      pollId,
      gate: { ...seen.gate, ...label },
      ...(seen.counter ? { counter: seen.counter } : {}),
    },
    basis,
    evidence,
  };
}
