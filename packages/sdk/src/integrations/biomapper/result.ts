// SPDX-License-Identifier: MIT
// A poll's result (PM 2026-12-08): the counts, the winner, and the voter's own vote, with where the count comes from
// behind this one function. `counter`: the GatedPoll contract named in the poll, one call whatever the turnout,
// checked against the key recomputed here. `tags` (the fallback): not built yet; it answers UNKNOWN and says so.
//
// The winner is the choice with the most votes; a tie goes to the earliest of the tied choices (the curator's order),
// and with no votes at all the first choice shows. `decidedBy` says which, so a page can say "tied" or "no votes yet".
// The poll's effect is its winner's target: a winner with no target (a text-only choice) has none.
import { decodeFunctionResult, encodeFunctionData } from "viem";
import { type CallRequest, callsAt } from "../../chain/basis.js";
import { type Basis, onEndpoint, type Step } from "../../chain/pool.js";
import type { RpcOutcome } from "../../chain/rpc.js";
import type { Efs } from "../../client.js";
import { type CallOpts, misuse, type Reason, reason } from "../../core/errors.js";
import { type Address, type Hex, isAddress, lower } from "../../core/hex.js";
import type { Evidence } from "../../deployment/pin.js";
import { eligibilityAbi, gatedPollAbi } from "./abi.js";
import { biomappingCall, uintOf } from "./check.js";
import { basisAt, type CountChain, type CountReader, countChainOf, sideOf } from "./count.js";
import type { OpenedPoll } from "./open.js";
import { generationOfScope } from "./poll.js";

/** @internal A poll's key fields as the counter takes them. */
export const pollTuple = (
  p: OpenedPoll,
): { author: Hex; gate: Address; scope: Hex; choices: number; subject: Hex } => ({
  author: p.author,
  gate: p.poll.count.gate,
  scope: p.poll.count.scope,
  choices: p.poll.choices.length,
  subject: p.subject,
});

/** May this account vote in the poll, at the read's block, by its gate. A read that fails is UNKNOWN, never "no". */
export type Eligibility = "ELIGIBLE" | "NOT_ELIGIBLE" | "UNKNOWN";

export interface PollResultOpts extends CallOpts {
  /** Also read this account's own vote and whether the gate lets it vote. */
  voter?: Address;
  /** Read at this basis (another read's, on the chain the poll is counted on), not a fresh "latest" one. */
  basis?: Basis;
  /**
   * A reader for the chain the poll is counted on, when that is not the client's chain (the one openPoll was given):
   * the tally, the vote and eligibility are read there, at one block of that chain. MISUSE without one for such a
   * poll, or with one for another chain.
   */
  count?: CountReader;
}

export type PollResult =
  | {
      kind: "biomapper.pollResult";
      status: "PRESENT";
      source: "counter";
      pollId: Hex;
      /** The chain the votes were counted on, with its name where this SDK lists it ("Counted on Humanode"). */
      countChain: CountChain;
      /** Votes per choice, in the poll's order. */
      counts: readonly bigint[];
      total: bigint;
      /**
       * The winning choice. Its `target` is the poll's effect: a consumer acts only when it is there. A winner with no
       * target (a text-only choice) has no effect, so what the poll decides shows as it would with no poll.
       */
      winner: {
        index: number;
        label: string;
        /** The winning choice's revision, when it names one. */
        target?: Hex;
        /** votes: the most votes; tie: the earliest of the tied; no-votes: nobody has voted, the first choice. */
        decidedBy: "votes" | "tie" | "no-votes";
      };
      /** With `voter`: their vote, and whether the gate lets them vote now. */
      voter?: {
        account: Address;
        vote: { voted: false } | { voted: true; choice: number; label: string };
        eligibility: Eligibility;
      };
      /** The count chain's block the tally was read at (the client's own chain when the poll is counted there). */
      basis: Basis;
      evidence: Evidence;
    }
  | {
      kind: "biomapper.pollResult";
      status: "UNKNOWN";
      reason: Reason;
      basis?: Basis;
      evidence: Evidence;
    };

/** @internal The winner by the rule above. */
export function winnerOf(counts: readonly bigint[]): {
  index: number;
  decidedBy: "votes" | "tie" | "no-votes";
} {
  let best = 0;
  for (let i = 1; i < counts.length; i++)
    if ((counts[i] as bigint) > (counts[best] as bigint)) best = i;
  const top = counts[best] ?? 0n;
  if (top === 0n) return { index: 0, decidedBy: "no-votes" };
  return { index: best, decidedBy: counts.filter((c) => c === top).length > 1 ? "tie" : "votes" };
}

const bad = (what: string): Step<never> => ({
  ok: false,
  retryElsewhere: true,
  reason: reason("RPC_ERROR", "transient", what),
});
function decodedAs<T>(name: "tally" | "choiceOf", out: RpcOutcome | undefined): Step<T> {
  if (!out?.ok)
    return {
      ok: false,
      retryElsewhere: true,
      reason: out ? out.reason : reason("RPC_UNAVAILABLE", "transient"),
    };
  try {
    return {
      ok: true,
      value: decodeFunctionResult({
        abi: gatedPollAbi,
        functionName: name,
        data: out.result as Hex,
      }) as T,
    };
  } catch {
    return bad(
      out.result === "0x"
        ? `${name}: no contract answered at the counter's address`
        : `${name} did not decode`,
    );
  }
}

/** @internal The eligibility read for `account`: the gate's eligible(), or a BiomapperLog's own read. */
export function eligibilityCall(p: OpenedPoll, account: Address): CallRequest {
  const g = p.gate;
  if ("kind" in g && g.kind === "biomapper-log")
    return biomappingCall(g.address, account, generationOfScope(p.poll.count.scope));
  return {
    to: g.address,
    data: encodeFunctionData({
      abi: eligibilityAbi,
      functionName: "eligible",
      args: [account, p.poll.count.scope],
    }),
  };
}
/** @internal That read's answer. Anything but a clear yes or no is UNKNOWN. */
export function eligibilityOf(p: OpenedPoll, out: RpcOutcome | undefined): Eligibility {
  const g = p.gate;
  if ("kind" in g && g.kind === "biomapper-log") {
    const v = uintOf("generationBiomapping", out);
    return v.ok ? (v.value === 0n ? "NOT_ELIGIBLE" : "ELIGIBLE") : "UNKNOWN";
  }
  if (!out?.ok) return "UNKNOWN";
  try {
    const yes = decodeFunctionResult({
      abi: eligibilityAbi,
      functionName: "eligible",
      data: out.result as Hex,
    }) as boolean;
    return yes ? "ELIGIBLE" : "NOT_ELIGIBLE";
  } catch {
    return "UNKNOWN";
  }
}

/** The poll's counts, its winner, and (with `voter`) their vote and eligibility, at one basis. */
export async function pollResult(
  efs: Efs,
  poll: OpenedPoll,
  o: PollResultOpts = {},
): Promise<PollResult> {
  const kind = "biomapper.pollResult" as const;
  if (o.voter !== undefined && !isAddress(o.voter)) throw misuse("voter must be an address");
  const voter = o.voter === undefined ? undefined : lower(o.voter);
  const count = poll.poll.count;
  const side = sideOf(efs, count.chainId, o.count, "pollResult");
  const b = await basisAt(side, o, "pollResult");
  if (!b.ok) return { kind, status: "UNKNOWN", reason: b.reason, evidence: b.evidence };
  const basis = b.basis;
  if (count.kind !== "counter")
    return {
      kind,
      status: "UNKNOWN",
      reason: reason(
        "UNSUPPORTED_PROFILE",
        "never",
        "counting a tags poll (the fallback) is not built yet in this SDK",
      ),
      basis,
      evidence: b.evidence,
    };
  const counter = count.counter;
  let requests = 0;
  type Tally = {
    counts: readonly bigint[];
    total: bigint;
    mine?: { voted: boolean; choice: number; eligibility: Eligibility };
  };
  const r = await onEndpoint(
    side.pool,
    async (s): Promise<Step<Tally>> => {
      requests++;
      const calls: CallRequest[] = [
        {
          to: counter,
          data: encodeFunctionData({
            abi: gatedPollAbi,
            functionName: "tally",
            args: [pollTuple(poll)],
          }),
        },
      ];
      if (voter)
        calls.push(
          {
            to: counter,
            data: encodeFunctionData({
              abi: gatedPollAbi,
              functionName: "choiceOf",
              args: [poll.pollId, voter],
            }),
          },
          eligibilityCall(poll, voter),
        );
      const outs = await callsAt(s, basis.blockHash, calls);
      const t = decodedAs<readonly [Hex, readonly bigint[], bigint]>("tally", outs[0]);
      if (!t.ok) return t;
      const [id, counts, total] = t.value;
      // The counter must agree on the key and count every choice: otherwise it is not the counter this poll names.
      if (lower(id) !== lower(poll.pollId))
        return bad("tally: the counter computes another poll id than the one recomputed here");
      if (counts.length !== poll.poll.choices.length)
        return bad("tally: a count per choice was not returned");
      if (counts.reduce((a, c) => a + c, 0n) !== total)
        return bad("tally: the counts do not add up to the total");
      if (!voter) return { ok: true, value: { counts, total } };
      const c = decodedAs<readonly [boolean, number]>("choiceOf", outs[1]);
      if (!c.ok) return c;
      const [voted, choice] = c.value;
      if (voted && choice >= poll.poll.choices.length)
        return bad("choiceOf: a choice the poll does not have");
      return {
        ok: true,
        value: {
          counts,
          total,
          mine: { voted, choice, eligibility: eligibilityOf(poll, outs[2]) },
        },
      };
    },
    o,
  );
  const evidence: Evidence = {
    attempts: [...b.evidence.attempts, ...r.attempts],
    requests: b.evidence.requests + requests,
  };
  if (!r.ok) return { kind, status: "UNKNOWN", reason: r.reason, basis, evidence };
  const v = r.value;
  const mine = v.mine;
  const w = winnerOf(v.counts);
  // A /1 choice's target is its effect; a /2 choice has none here (its value is applied through a setting).
  const wc = poll.poll.choices[w.index] as { label: string; target?: Hex };
  return {
    kind,
    status: "PRESENT",
    source: "counter",
    pollId: poll.pollId,
    countChain: countChainOf(side.chainId),
    counts: v.counts,
    total: v.total,
    winner: {
      index: w.index,
      label: wc.label,
      ...(wc.target !== undefined ? { target: wc.target } : {}),
      decidedBy: w.decidedBy,
    },
    ...(voter && mine
      ? {
          voter: {
            account: voter,
            vote: mine.voted
              ? {
                  voted: true as const,
                  choice: mine.choice,
                  label: (poll.poll.choices[mine.choice] as { label: string }).label,
                }
              : { voted: false as const },
            eligibility: mine.eligibility,
          },
        }
      : {}),
    basis,
    evidence,
  };
}
