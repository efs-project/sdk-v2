// SPDX-License-Identifier: MIT
// Paging tag listings at their origin block, whether or not a Lens ends in EVERYONE. Reuse S4's pinAt (a sealed
// cursor's block must still be canonical and served, else BASIS_STALE), CursorBasis and cursor seal. What stays
// here is the tags' own:
//   - the budget: the most reads (eth_calls) one call of a tag read makes, checked before each step, at least one step
//     a call, only under the token (ignored without it); S4's budget counts list entries, a tag read's reads;
//   - a pruned block met by a list call (the endpoint answers e.g. "missing trie node"): BASIS_STALE; S4 probes
//     once at the start, but a later attempt may reach another node. Some row enrichment reports its own errors;
//   - an inner read (synonyms, registration, a topic's path) read at its paged read's block, never a fresh pin.

import { atLeastOf } from "../chain/floor.js";
import type { Basis, Step } from "../chain/pool.js";
import type { RpcOutcome } from "../chain/rpc.js";
import type { Efs } from "../client.js";
import { type LensSplit, pageBudget } from "../client.js";
import { type CallOpts, misuse, type Reason, reason } from "../core/errors.js";
import { clone } from "../core/platform.js";
import type { Ctx } from "../files/bytes.js";
import { sealed } from "../files/cursor-seal.js";
import { type CursorBasis, type Pinned, pinAt } from "../files/everyone.js";

/** @internal Verify and return the same private copy: no later read uses the caller's cursor object. */
export function snapshotListingCursor<C extends object>(
  efs: Efs,
  c: unknown,
  matches: (x: C) => boolean,
  wrongListing: string,
): C | null {
  if (c === null || typeof c !== "object") throw misuse(wrongListing);
  let cursor: C;
  try {
    cursor = clone(c as C);
  } catch {
    return null;
  }
  if (!matches(cursor)) throw misuse(wrongListing);
  return sealed(efs, cursor) ? cursor : null;
}

/** @internal The first page's block, or the block in an already seal-checked tag cursor. Never rebase a cursor. */
export async function pinListing(
  efs: Efs,
  cursor: { basis?: CursorBasis } | undefined,
  o: CallOpts,
): ReturnType<typeof pinAt> {
  if (!cursor) return pinAt(efs, undefined, o);

  const refuse = (detail: string) => ({
    ok: false as const,
    reason: reason("CURSOR_REFUSED", "after-replan", `${detail}: read again from the start`),
    evidence: { attempts: [], requests: 0 },
  });
  const at = cursor.basis;
  if (at === undefined) return refuse("this cursor has no origin block");
  const floor = atLeastOf(o);
  if (floor) {
    const origin = BigInt(at.blockNumber);
    // pinAt checks the origin hash, not an earlier caller-supplied hash. Don't silently drop that check.
    if (
      floor.blockNumber > origin ||
      (floor.blockHash !== undefined &&
        (floor.blockNumber !== origin || floor.blockHash !== at.blockHash.toLowerCase()))
    )
      return refuse("this cursor's origin cannot satisfy the requested atLeast bound");
  }
  return pinAt(efs, at, o);
}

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

/** The options a paged read hands an inner read so that it reads at the paged read's block, not a fresh pin. */
const atBlock = new WeakMap<object, Basis>();
/**
 * @internal `o` for an inner read (synonyms, registration) that must read at `basis` (the paged read's, which may be
 * a cursor's, as files/everyone.ts pinAt checked it): the same block as its caller. The block only: nothing verified
 * at another block travels with it (issue 96).
 */
export function withPin<O extends object>(o: O, basis: Basis): O {
  const out = { ...o };
  atBlock.set(out, basis);
  return out;
}
/**
 * @internal A read's block: the one withPin gave its options (an inner read of a paged read), else a fresh verified
 * pin's. The map is this module's own, so a caller can't hand a read a block through its options. Never a
 * PinResult: an inner read's block was not verified as one.
 */
export async function pinOf(efs: Efs, o: CallOpts): Promise<Pinned> {
  const basis = atBlock.get(o);
  if (basis !== undefined) return { ok: true, basis, evidence: { attempts: [], requests: 0 } };
  const pin = await efs.at("latest", o);
  if (pin.status === "VERIFIED") return { ok: true, basis: pin.basis, evidence: pin.evidence };
  return {
    ok: false,
    reason: pin.status === "UNKNOWN" ? pin.reason : reason("NOT_VERIFIED_DEPLOYMENT", "never"),
    evidence: pin.evidence,
  };
}
