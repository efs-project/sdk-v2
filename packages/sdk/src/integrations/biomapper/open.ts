// SPDX-License-Identifier: MIT
// Open a poll: the file's revision and who published it, its bytes (verified), the poll they hold, the key recomputed
// from both, and the gate's label (label.ts: R1 to R4) from reads at one block of the chain the poll is counted on. A
// poll whose choices' targets (for each choice that has one) are not revisions at the open's block, or whose bytes are
// not a poll, is INVALID with the reason: it is never counted. A poll counted on another chain is read there through a
// count reader (count.ts), and carries both bases; with no reader for that chain it is OTHER_CHAIN.
import { keccak256 } from "viem";
import type { Basis } from "../../chain/pool.js";
import { onEndpoint, type Step } from "../../chain/pool.js";
import { type Efs, lensArg, noListedAuthors, splitLens } from "../../client.js";
import type { Reason } from "../../core/errors.js";
import { misuse, reason } from "../../core/errors.js";
import { type Address, type Hex, lower, type PrincipalId } from "../../core/hex.js";
import type { Evidence } from "../../deployment/pin.js";
import {
  type Ctx,
  type FileRef,
  type OpenedFile,
  type OpenResult,
  openFile,
  openResult,
  type ReadOpts,
  type RevisionRef,
  readBytes,
  resolveRevision,
} from "../../files/bytes.js";
import type { PollSelection } from "../../tags/decided.js";
import { deepFreeze } from "./chains.js";
import { type CountChain, type CountReader, countChainOf, countSide } from "./count.js";
import { checkDecision } from "./decision-check.js";
import { type GateLabel, readLabel } from "./label.js";
import {
  MAX_POLL_BYTES,
  POLL_FORMAT,
  POLL_FORMAT_2,
  type PollFile,
  type PollFile2,
  parsePoll,
  pollIdOf,
  pollTypesOf,
} from "./poll.js";

/** A poll as one read saw it. */
export interface OpenedPoll {
  /** The poll file's revision as opened (its `revisionPublisher` is the poll's author). */
  file: OpenedFile;
  /** The poll: efs-poll/1, or efs-poll/2 (a poll deciding a setting); tell them apart by `poll.format`. */
  poll: PollFile | PollFile2;
  /** The principal that published the poll's revision: the key's author. */
  author: PrincipalId;
  /** keccak256 of the file's exact bytes: the key's subject (/1 and /2 alike). */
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
  /** The chain the poll is counted on (`count.chainId`), with its name where this SDK lists it. */
  countChain: CountChain;
}

export type PollOpenResult =
  | {
      kind: "biomapper.poll";
      status: "PRESENT";
      poll: OpenedPoll;
      /** The EFS chain's: the file, its bytes, its author and its choices. */
      basis: Basis;
      /**
       * The count chain's, when the poll is counted on another chain: the gate's label, the counter's code and the
       * generation were read at this block of that chain. Absent when the poll is counted on the client's own chain
       * (then `basis` is both).
       */
      countBasis?: Basis;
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
      /** A poll counted on another chain, and no count reader for it was given: its tally can't be read here. */
      kind: "biomapper.poll";
      status: "OTHER_CHAIN";
      chainId: number;
      /** The same chain, with its name where this SDK lists it ("Counted on Humanode"). */
      countChain: CountChain;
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

const none: Evidence = { attempts: [], requests: 0 };
const sum = (a: Evidence, b: Evidence): Evidence => ({
  attempts: [...a.attempts, ...b.attempts],
  requests: a.requests + b.requests,
});

export interface OpenPollOpts extends ReadOpts {
  /**
   * Readers for the chains a poll may be counted on (createCountReader), at most one a chain and never the client's
   * own. The one for the poll's `count.chainId` is used; with none for it, the poll is OTHER_CHAIN.
   */
  counts?: readonly CountReader[];
}

/** @internal The count readers checked: one a chain, none for the client's own, each made by createCountReader. */
function countReaders(
  efs: Efs,
  counts: readonly CountReader[] | undefined,
): Map<number, CountReader> {
  const by = new Map<number, CountReader>();
  if (counts === undefined) return by;
  if (!Array.isArray(counts)) throw misuse("openPoll: counts is a list of count readers");
  for (const r of counts) {
    if (r?.kind !== "biomapper.countReader")
      throw misuse("openPoll: counts holds count readers only (createCountReader)");
    countSide(efs, r.chainId, r, "openPoll"); // MISUSE for anything not a reader, or one for the client's own chain
    if (by.has(r.chainId)) throw misuse(`openPoll: two count readers for chain ${r.chainId}`);
    by.set(r.chainId, r);
  }
  return by;
}

/** Open a poll file: a FileRef (its HEAD under the Lens) or a RevisionRef (that poll exactly). */
export async function openPoll(
  efs: Efs,
  target: FileRef | RevisionRef,
  o: OpenPollOpts = {},
): Promise<PollOpenResult> {
  return openFor(efs, target, o);
}

/** @internal Open an exact revision as a decision, not just as a question for display. */
export async function openDecision(
  efs: Efs,
  target: RevisionRef,
  o: OpenPollOpts,
  selection?: PollSelection,
): Promise<PollOpenResult> {
  return openFor(efs, target, o, { selection });
}

// Reuse the verified pointer's files-chain basis for the revision, publisher and all value headers.
async function revisionAt(
  efs: Efs,
  target: RevisionRef,
  basis: Basis,
  o: ReadOpts,
): Promise<OpenResult> {
  const ctx: Ctx = { efs, requests: 0 };
  const result = await onEndpoint(
    efs._internal.pool,
    (s) => resolveRevision(ctx, s, basis, target.recordId, target.file, null),
    o,
  );
  const evidence = { attempts: result.attempts, requests: ctx.requests };
  if (!result.ok)
    return { kind: "efs.open", status: "UNKNOWN", reason: result.reason, basis, evidence };
  return openResult(result.value, basis, evidence);
}

async function openFor(
  efs: Efs,
  target: FileRef | RevisionRef,
  o: OpenPollOpts,
  decision?: { selection: PollSelection | undefined },
): Promise<PollOpenResult> {
  const kind = "biomapper.poll" as const;
  const { counts, ...given } = o;
  const readers = countReaders(efs, counts);
  // A poll has effects (a vote, a front page): its version is never picked from everyone. The token is skipped and the
  // listed authors pick it (PM ruling 1, 2026-12-11); a revision is that poll exactly, whatever the Lens.
  const split = given.lens === undefined ? null : splitLens(lensArg(efs, given.lens));
  const isRevision = (target as { kind?: unknown })?.kind === "revision";
  if (split?.everyone && split.authors.length === 0 && !isRevision)
    return {
      kind,
      status: "ABSENT_PROVEN",
      reason: noListedAuthors("openPoll"),
      evidence: none,
    };
  const read = split?.everyone ? { ...given, lens: { principals: split.authors } } : given;
  const opened =
    decision?.selection?.basis && target.kind === "revision"
      ? await revisionAt(efs, target, decision.selection.basis, read)
      : await openFile(efs, target, read);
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
  const parsed = parsePoll(bytes.bytes, pollTypesOf(efs.deployment));
  if (!parsed.ok) return { kind, status: "INVALID", why: parsed.why, file, basis, evidence };
  const poll = parsed.poll;
  if (decision) {
    if (poll.format !== POLL_FORMAT_2)
      return {
        kind,
        status: "UNKNOWN",
        reason: reason(
          "POLL_DOES_NOT_DECIDE_THIS",
          "never",
          `${poll.format} is a question with no effect`,
        ),
        basis,
        evidence,
      };
    const check = await checkDecision(efs, poll, basis, decision.selection, "apply", o);
    evidence = sum(evidence, check.evidence);
    if (check.problem) return { kind, status: "UNKNOWN", reason: check.problem, basis, evidence };
  }
  const side = countSide(efs, poll.count.chainId, readers.get(poll.count.chainId), "openPoll");
  if (!side)
    return {
      kind,
      status: "OTHER_CHAIN",
      chainId: poll.count.chainId,
      countChain: countChainOf(poll.count.chainId),
      file,
      basis,
      evidence,
    };
  if (keccak256(bytes.bytes) !== parsed.subject)
    throw new Error("unreachable: subject is the bytes' hash");

  // At the open's block: every /1 choice's target a revision. A text-only choice has none, and nothing is read for it.
  // A /2 decision checked every value above. A proposal opened for display need not be adopted yet.
  const targeted =
    poll.format === POLL_FORMAT
      ? poll.choices.flatMap((c, i) => (c.target === undefined ? [] : [{ i, target: c.target }]))
      : [];
  const ctx: Ctx = { efs, requests: 0 };
  const r = await onEndpoint(
    efs._internal.pool,
    async (s): Promise<Step<{ bad: number | null; why?: string }>> => {
      ctx.requests++;
      const revs = await Promise.all(
        targeted.map(({ target }) =>
          resolveRevision(ctx, s, basis, target, undefined, null, false),
        ),
      );
      for (const [k, rv] of revs.entries()) {
        const i = (targeted[k] as { i: number }).i;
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
  // The label's reads at one block of the count chain: the open's own on the client's chain, else that chain's latest
  // (a failure there is a label of UNKNOWN, not a failed open: R4). The open's atLeast is on the files chain only.
  let countBasis: Basis | undefined;
  let seen: Awaited<ReturnType<typeof readLabel>>;
  const countRead = o.signal ? { signal: o.signal } : {};
  const at = side.other
    ? await side.latest(countRead)
    : { ok: true as const, basis, evidence: none };
  if (at.ok) {
    countBasis = side.other ? at.basis : undefined;
    seen = await readLabel(
      side,
      {
        gate: poll.count.gate,
        scope: poll.count.scope,
        counter: poll.count.kind === "counter" ? poll.count.counter : undefined,
      },
      at.basis,
      side.other ? countRead : o,
    );
  } else
    seen = {
      label: { label: "UNKNOWN", reason: at.reason },
      gate: { address: lower(poll.count.gate) },
      ...(poll.count.kind === "counter" ? { counter: { address: lower(poll.count.counter) } } : {}),
      evidence: { attempts: [], requests: 0 },
    };
  evidence = sum(evidence, sum(at.evidence, seen.evidence));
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
    // The SDK's parsed ballot is evidence, not a form. In particular a /1 subject
    // hashes the original file, whose JSON spelling cannot be reconstructed.
    poll: Object.freeze({
      file,
      poll: deepFreeze(poll),
      author,
      subject: parsed.subject,
      pollId,
      gate: Object.freeze({ ...seen.gate, ...label }),
      ...(seen.counter ? { counter: Object.freeze({ ...seen.counter }) } : {}),
      countChain: Object.freeze(countChainOf(poll.count.chainId)),
    }),
    basis,
    ...(countBasis ? { countBasis } : {}),
    evidence,
  };
}
