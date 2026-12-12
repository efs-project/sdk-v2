// SPDX-License-Identifier: MIT
// Paging the tag reads through the everyone token (S2, PM 2026-12-11 and the S4 review). What every everyone read
// shares is S4's: the block a paged read reads at (files/everyone.ts pinAt: a sealed cursor's block, still canonical
// and still served, else BASIS_STALE), the cursor's wire block (CursorBasis) and its seal (files/cursor-seal.ts: a
// changed cursor, or another client's, is CURSOR_REFUSED). What stays here is the tags' own:
//   - the budget: the most reads (eth_calls) one call of a tag read makes, checked before each step, at least one step
//     a call, only under the token (ignored without it); S4's budget counts list entries, a tag read's reads;
//   - a pruned block met mid-read (a call at the cursor's block that the endpoint answers "missing trie node"):
//     BASIS_STALE, never RPC_ERROR; S4 probes once at the start, a tag read's later attempts may reach another node;
//   - an inner read (synonyms, registration, a topic's path) read at its paged read's block, never a fresh pin.

import type { Basis, Step } from "../chain/pool.js";
import type { RpcOutcome } from "../chain/rpc.js";
import type { Efs } from "../client.js";
import { type LensSplit, pageBudget } from "../client.js";
import { type CallOpts, type Reason, reason } from "../core/errors.js";
import type { LiveDeployment, PinResult } from "../deployment/pin.js";
import type { Ctx } from "../files/bytes.js";

/**
 * The default budget of a tag read under the token: the most reads (eth_calls) one call makes when `budget` is left
 * out. Not a cap: pass a larger budget, or read on from `next`. The reason for 256: a default page (50 rows) of the
 * costliest tail (textsAt: a record and an author list a row, 100 reads) with its list calls and a roll-up's walks
 * fits with room to spare, so a default read stops on its page bounds, not its budget, while one call stays a few
 * batched round trips.
 */
export const DEFAULT_TAG_BUDGET = 256;

/**
 * @internal A call refused because its block's state is gone from the endpoint (pruned): BASIS_STALE, never RPC_ERROR.
 * Matched only for a call at a cursor's block. The wordings (PM 2026-12-11; LIMITATIONS.md "A pruned block is
 * recognised by the node's wording"): Geth ("missing trie node", "header not found"), Erigon/reth/Nethermind style
 * ("pruned", "pruning", "state not available", "historical state … is not available", "no state available for
 * block"), and Substrate/Frontier ("UnknownBlock", "State already discarded", and eth_call's "failed to retrieve
 * Runtime Api version", which Frontier also gives for a broken runtime).
 */
export const prunedState = (message: string | undefined): boolean =>
  /missing trie node|prun(ed|ing)|state (is )?not available|header not found|unknown ?block|state already discarded|failed to retrieve runtime api version|historical state .*is not available|no state available for block/i.test(
    message ?? "",
  );
/**
 * @internal A failed outcome of a call at a cursor's block that says the block is gone from this endpoint: a pruned
 * state's wording, or the pin guard's refusal (PIN_NOT_HELD: the endpoint does not hold the block at all; on Frontier
 * that is also how a pruned block shows, chain/basis.ts). BASIS_STALE there, as a pruned state is.
 */
export const goneAt = (out: RpcOutcome | undefined): boolean =>
  out !== undefined &&
  !out.ok &&
  ((out.kind === "rpc" && prunedState(out.message)) || out.reason.code === "PIN_NOT_HELD");
/** @internal The BASIS_STALE step for a pruned block (the next endpoint may still serve it). */
export const staleStep = (): Step<never> => ({
  ok: false,
  retryElsewhere: true,
  reason: reason(
    "BASIS_STALE",
    "after-replan",
    "the block this read began at is no longer served: read again from the start",
  ),
});

/**
 * @internal A reason for a read at a cursor's block: an RPC error whose wording is a pruned state's, or PIN_NOT_HELD (no
 * endpoint holds that block), is BASIS_STALE, "read again from the start"; any other reason as it is.
 */
export const staleIfPruned = (r: Reason): Reason =>
  (r.code === "RPC_ERROR" && prunedState(r.detail)) || r.code === "PIN_NOT_HELD"
    ? reason(
        "BASIS_STALE",
        "after-replan",
        "the block this read began at is no longer served: read again from the start",
      )
    : r;

/**
 * @internal A read's meter under the token: `budget` reads (eth_calls) one attempt makes, counted on `ctx.requests`
 * from `start`; `reserved` holds reads promised to rows already listed (their tail's reads, made at the end of the
 * page). Null without the token: the budget is ignored there (never refused, never checked).
 */
export interface Meter {
  budget: number;
  start: number;
  reserved: number;
}

/** @internal The budget of a read under the token (checked), or null without the token (ignored). */
export function budgetOf(split: LensSplit, budget: unknown, what: string): number | null {
  if (!split.everyone) return null;
  return pageBudget(budget as number | undefined, DEFAULT_TAG_BUDGET, what);
}

/** @internal A fresh meter for one attempt (null when the read has no budget). */
export const meterOf = (budget: number | null, ctx: Ctx): Meter | null =>
  budget === null ? null : { budget, start: ctx.requests, reserved: 0 };

/** @internal Reads this attempt has made. */
export const spentOf = (m: Meter, ctx: Ctx): number => ctx.requests - m.start;

/**
 * @internal May this attempt make `n` more reads? Always without a meter, and always for an attempt's first step (at
 * least one step a call, so a read always moves on); else only within the budget, less the reads promised to rows.
 */
export function canRead(m: Meter | null, ctx: Ctx, n: number): boolean {
  if (m === null) return true;
  const spent = spentOf(m, ctx);
  if (spent === 0) return true;
  return spent + m.reserved + n <= m.budget;
}

/** @internal Reads left for this attempt (Infinity without a meter), less the reads promised to rows. */
export const leftOf = (m: Meter | null, ctx: Ctx): number =>
  m === null ? Number.POSITIVE_INFINITY : m.budget - spentOf(m, ctx) - m.reserved;

type Verified = Extract<PinResult, { status: "VERIFIED" }>;
/** The options a paged read hands an inner read so that it reads at the paged read's block, not a fresh pin. */
const atBlock = new WeakMap<object, Verified>();
/**
 * @internal `o` for an inner read (synonyms, registration) that must read at `basis` (the paged read's, which may be
 * a cursor's, as files/everyone.ts pinAt verified it with `live`): the same block as its caller.
 */
export function withPin<O extends object>(o: O, basis: Basis, live: LiveDeployment): O {
  const out = { ...o };
  atBlock.set(out, {
    kind: "efs.pin",
    status: "VERIFIED",
    basis,
    live,
    evidence: { attempts: [], requests: 0 },
  });
  return out;
}
/**
 * @internal A read's pin: the one withPin gave its options (an inner read of a paged read), else a fresh one. The map
 * is this module's own, so a caller can't hand a read a block through its options.
 */
export async function pinOf(efs: Efs, o: CallOpts): Promise<PinResult> {
  const p = atBlock.get(o);
  return p === undefined ? efs.at("latest", o) : p;
}
