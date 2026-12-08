// SPDX-License-Identifier: MIT
// Open a poll: the file's revision and who published it, its bytes (verified), the poll they hold, the key recomputed
// from both, and the gate's label from its code (and a counter poll's counter's code) at the same block. A poll whose choices are not revisions at that
// block, or whose bytes are not a poll, is INVALID with the reason: it is never counted.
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
import { counterKnown, type GateLabel, gateLabel, logOfGate } from "./chains.js";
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
   * The gate, its code hash at the basis (null: no code there), and what this SDK can say about it. In a counter poll
   * whose counter is not one this SDK vouches for, the label is CUSTOM whatever the gate: the counts come from there.
   */
  gate: { address: Address; codehash: Hex | null } & GateLabel;
  /** A counter poll's counter, its code hash at the basis (null: no code there), and whether this SDK vouches for it. */
  counter?: { address: Address; codehash: Hex | null; known: boolean };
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

  // At the open's block: the gate's code (and the log a listed gate asks), and every choice a revision.
  const chainId = efs.deployment.chainId;
  const log = logOfGate(chainId, poll.count.gate);
  const counter = poll.count.kind === "counter" ? lower(poll.count.counter) : null;
  const ctx: Ctx = { efs, requests: 0 };
  const r = await onEndpoint(
    efs._internal.pool,
    async (
      s,
    ): Promise<
      Step<{
        codehash: Hex | null;
        logCodehash: Hex | null | undefined;
        counterCodehash: Hex | null | undefined;
        bad: number | null;
        why?: string;
      }>
    > => {
      ctx.requests++;
      const at = { blockHash: basis.blockHash, requireCanonical: true };
      const codes = await s.send([
        { method: "eth_getCode", params: [poll.count.gate, at] },
        ...(log ? [{ method: "eth_getCode", params: [log, at] }] : []),
        ...(counter ? [{ method: "eth_getCode", params: [counter, at] }] : []),
      ]);
      const hashes: (Hex | null)[] = [];
      for (const code of codes) {
        if (!code?.ok)
          return {
            ok: false,
            retryElsewhere: true,
            reason: code ? code.reason : reason("RPC_UNAVAILABLE", "transient"),
          };
        if (typeof code.result !== "string" || !/^0x([0-9a-fA-F]{2})*$/.test(code.result))
          return {
            ok: false,
            retryElsewhere: true,
            reason: reason("RPC_ERROR", "transient", "eth_getCode did not decode"),
          };
        hashes.push(code.result === "0x" ? null : keccak256(code.result as Hex));
      }
      const codehash = hashes[0] ?? null;
      const logCodehash = log ? (hashes[1] ?? null) : undefined;
      const counterCodehash = counter ? (hashes[log ? 2 : 1] ?? null) : undefined;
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
          return {
            ok: true,
            value: { codehash, logCodehash, counterCodehash, bad: i, why: rv.value.status },
          };
      }
      return { ok: true, value: { codehash, logCodehash, counterCodehash, bad: null } };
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
  const label = gateLabel(chainId, poll.count.gate, r.value.codehash, {
    ...(r.value.logCodehash !== undefined ? { logCodehash: r.value.logCodehash } : {}),
  });
  // The counter calls eligible(account, scope): a BiomapperLog has no such function, so every vote would revert.
  if (poll.count.kind === "counter" && label.label !== "CUSTOM" && label.kind === "biomapper-log")
    return {
      kind,
      status: "INVALID",
      why: "a counter poll's gate must answer eligible(account, scope); this one is a BiomapperLog (use its gate)",
      file,
      basis,
      evidence,
    };
  const counted =
    counter === null
      ? undefined
      : {
          address: counter,
          codehash: r.value.counterCodehash ?? null,
          known: counterKnown(r.value.counterCodehash ?? null),
        };
  const gate = {
    address: poll.count.gate,
    codehash: r.value.codehash,
    ...(counted && !counted.known ? { label: "CUSTOM" as const } : label),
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
      gate,
      ...(counted ? { counter: counted } : {}),
    },
    basis,
    evidence,
  };
}
