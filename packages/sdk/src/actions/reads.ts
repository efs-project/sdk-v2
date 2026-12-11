// SPDX-License-Identifier: MIT
// The heads a publication was decided from that its read-set guard has no room for (Plan.reads): each is read at the
// latest block before the estimate, and the send is refused unsent when one is not the head the plan was decided on.
// The rule: a head a part relies on and does not write is either guarded (the kernel refuses a move up to admission)
// or read here, so a move before the read refuses the send unsent. The window between this read and admission stays
// open, so these heads are named: those its planner left out on the review's `unguarded`, and those an attempt left
// out for room (SequencePart.guardDropped) in the UNGUARDED_HEADS notice once that part is submitted.
import { decodeFunctionResult, encodeFunctionData } from "viem";
import { callsAt } from "../chain/basis.js";
import { onEndpoint } from "../chain/pool.js";
import type { Efs } from "../client.js";
import { type CallOpts, type Reason, reason } from "../core/errors.js";
import { type Hex, lower } from "../core/hex.js";
import { ledgerViewsAbi } from "../generated/abis.js";
import type { GuardHead } from "./guard.js";

/**
 * @internal Read `heads` (Plan.reads) at the latest block: LedgerViews.headSnapshots per principal, in chunks it takes
 * (at most limits.maxReadSetPositions positions, and limits.maxReadCount heads in all). `moved`: the positions whose
 * snapshot is not the `expected` the planner computed (lowercase, in input order); empty when every head stands as
 * planned. The read fails over like any other; not ok only when no endpoint answered it.
 */
export async function readsMoved(
  efs: Efs,
  heads: readonly GuardHead[],
  o: CallOpts = {},
): Promise<{ ok: true; moved: Hex[] } | { ok: false; reason: Reason }> {
  if (heads.length === 0) return { ok: true, moved: [] };
  const d = efs.deployment;
  const pin = await efs.at("latest", o);
  if (pin.status !== "VERIFIED")
    return {
      ok: false,
      reason: pin.status === "UNKNOWN" ? pin.reason : reason("NOT_VERIFIED_DEPLOYMENT", "never"),
    };
  const per = Math.max(1, Math.min(d.limits.maxReadSetPositions, d.limits.maxReadCount));
  const chunks: GuardHead[][] = [];
  const byPrincipal = new Map<string, GuardHead[]>();
  for (const h of heads) {
    const k = lower(h.principal);
    byPrincipal.set(k, [...(byPrincipal.get(k) ?? []), h]);
  }
  for (const list of byPrincipal.values())
    for (let k = 0; k < list.length; k += per) chunks.push(list.slice(k, k + per));
  const read = await onEndpoint(
    efs._internal.pool,
    async (s) => {
      const outs = await callsAt(
        s,
        pin.basis.blockHash,
        chunks.map((c) => ({
          to: d.readers.ledgerViews,
          data: encodeFunctionData({
            abi: ledgerViewsAbi,
            functionName: "headSnapshots",
            args: [d.ledger, [(c[0] as GuardHead).principal], c.map((h) => h.position)],
          }),
        })),
      );
      const bad = outs.find((out) => !out?.ok);
      if (bad || outs.length !== chunks.length)
        return {
          ok: false as const,
          retryElsewhere: true,
          reason:
            bad && !bad.ok
              ? bad.reason
              : reason("RPC_UNAVAILABLE", "transient", "the heads a plan reads at its send"),
        };
      try {
        const moved: Hex[] = [];
        chunks.forEach((c, k) => {
          const [got] = decodeFunctionResult({
            abi: ledgerViewsAbi,
            functionName: "headSnapshots",
            data: (outs[k] as { result: Hex }).result,
          }) as unknown as [readonly Hex[]];
          if (got.length !== c.length) throw new Error("one snapshot per head");
          c.forEach((h, j) => {
            if (lower(got[j] as Hex) !== lower(h.expected)) moved.push(lower(h.position) as Hex);
          });
        });
        return { ok: true as const, value: moved };
      } catch {
        return {
          ok: false as const,
          retryElsewhere: true,
          reason: reason(
            "RPC_ERROR",
            "transient",
            "the heads a plan reads at its send did not decode",
          ),
        };
      }
    },
    o,
  );
  return read.ok ? { ok: true, moved: read.value } : { ok: false, reason: read.reason };
}

/** A read's identity: its principal and position (lowercase). */
const keyOf = (h: GuardHead): string => `${lower(h.principal)}:${lower(h.position)}`;

/**
 * @internal `a` then the heads of `b` not already in it, each (principal, position) once: the first one kept. Two
 * reads of one head with different snapshots can't both stand, so a list never needs both. At the send (sendPlan) `a`
 * is the given plan's reads and `b` the stored plan's: when both name a head with different snapshots, the given
 * plan's read wins, because the caller planned again and got the same plan under the new snapshot, so the new
 * snapshot is the one the plan now relies on.
 */
export function mergeReads(
  a: readonly GuardHead[] | undefined,
  b: readonly GuardHead[] | undefined,
): GuardHead[] {
  const out = [...(a ?? [])];
  const seen = new Set(out.map(keyOf));
  for (const h of b ?? []) {
    if (seen.has(keyOf(h))) continue;
    seen.add(keyOf(h));
    out.push(h);
  }
  return out;
}

/**
 * @internal Every read of `need` is in `have` with the same snapshot (lowercase compare): what a stored plan must
 * still read before it is signed again.
 */
export function holdsReads(
  have: readonly GuardHead[] | undefined,
  need: readonly GuardHead[],
): boolean {
  const by = new Map<string, Set<string>>();
  for (const h of have ?? []) {
    const s = by.get(keyOf(h)) ?? new Set<string>();
    s.add(lower(h.expected));
    by.set(keyOf(h), s);
  }
  return need.every((h) => by.get(keyOf(h))?.has(lower(h.expected)) ?? false);
}

const WORD = /^0x[0-9a-fA-F]{64}$/;
/** @internal A read of the right shape: principal, position and expected snapshot each a 32-byte word. */
export const wellFormedRead = (h: unknown): boolean => {
  const x = h as Partial<GuardHead> | null;
  return (
    typeof x === "object" &&
    x !== null &&
    typeof x.principal === "string" &&
    WORD.test(x.principal) &&
    typeof x.position === "string" &&
    WORD.test(x.position) &&
    typeof x.expected === "string" &&
    WORD.test(x.expected)
  );
};

/** @internal The STALE reasons of a send refused for its reads (readsMoved): the positions, so a caller can name them. */
export const readsReasons = (moved: readonly Hex[]): string[] => [
  `${moved.length} head(s) its planner decided on, left out of its guard for room and read just before the send, changed since it was planned (${moved.join(", ")}): plan it again`,
];
