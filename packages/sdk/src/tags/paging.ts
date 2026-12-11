// SPDX-License-Identifier: MIT
// Paging the tag reads through the everyone token (S2, PM 2026-12-11 and the coordinator's S4 review points):
//   - a budget: the most reads one call of a read makes (eth_calls, each call in a batch counted), checked before
//     each read, at least one step a call, so a read always moves on; only under the token (ignored without it);
//   - one block for every call of one paged read: the first call's, carried in the cursor (both tiers), and a block
//     that is no longer canonical, or that an endpoint no longer serves, answers BASIS_STALE: read again from the start;
//   - a cursor's contents are never trusted: every field is checked here, in one place (checkWireBasis and each read's
//     cursor check), so the HMAC S4 adds (a random per-client key, over the cursor's canonical bytes) can wrap them.

import type { Attempt, Basis, Session, Step } from "../chain/pool.js";
import { type Efs, type LensSplit, pageBudget } from "../client.js";
import { type CallOpts, misuse, type Reason, reason } from "../core/errors.js";
import type { Hex } from "../core/hex.js";
import type { PinResult } from "../deployment/pin.js";
import type { Ctx } from "../files/bytes.js";

/**
 * The default budget of a tag read under the token: the most reads (eth_calls) one call makes when `budget` is left
 * out. Not a cap: pass a larger budget, or read on from `next`. The reason for 256: a default page (50 rows) of the
 * costliest tail (textsAt: a record and an author list a row, 100 reads) with its list calls and a roll-up's walks
 * fits with room to spare, so a default read stops on its page bounds, not its budget, while one call stays a few
 * batched round trips.
 */
export const DEFAULT_TAG_BUDGET = 256;

/** A block as a cursor carries it: the Basis with its numbers as decimal strings (plain JSON). */
export interface WireBasis {
  chainId: number;
  blockNumber: string;
  blockHash: Hex;
  timestamp?: string;
  executionSet: Hex;
  admissions?: string;
  endpoint: string;
}

const HASH = /^0x[0-9a-f]{64}$/i;
const DEC = /^\d+$/;

/** @internal A Basis as a cursor carries it. */
export const basisToWire = (b: Basis): WireBasis => ({
  chainId: b.chainId,
  blockNumber: String(b.blockNumber),
  blockHash: b.blockHash,
  ...(b.timestamp !== undefined ? { timestamp: String(b.timestamp) } : {}),
  executionSet: b.executionSet,
  ...(b.admissions !== undefined ? { admissions: String(b.admissions) } : {}),
  endpoint: b.endpoint,
});

/** @internal A cursor's block, checked field by field (MISUSE for anything that is not one): never trusted as given. */
export function checkWireBasis(w: unknown, what: string): Basis {
  const x = w as WireBasis | null;
  const bad = (): never => {
    throw misuse(`${what}: this cursor's block is not one a read gave`);
  };
  if (x === null || typeof x !== "object") return bad();
  if (!Number.isSafeInteger(x.chainId) || x.chainId < 1) bad();
  if (typeof x.blockNumber !== "string" || !DEC.test(x.blockNumber)) bad();
  if (typeof x.blockHash !== "string" || !HASH.test(x.blockHash)) bad();
  if (x.timestamp !== undefined && (typeof x.timestamp !== "string" || !DEC.test(x.timestamp)))
    bad();
  if (typeof x.executionSet !== "string" || !/^0x([0-9a-f]{64})?$/i.test(x.executionSet)) bad();
  if (x.admissions !== undefined && (typeof x.admissions !== "string" || !DEC.test(x.admissions)))
    bad();
  if (typeof x.endpoint !== "string") bad();
  return {
    chainId: x.chainId,
    blockNumber: BigInt(x.blockNumber),
    blockHash: x.blockHash.toLowerCase() as Hex,
    ...(x.timestamp !== undefined ? { timestamp: BigInt(x.timestamp) } : {}),
    executionSet: x.executionSet,
    ...(x.admissions !== undefined ? { admissions: BigInt(x.admissions) } : {}),
    endpoint: x.endpoint,
  };
}

const STALE =
  "the block this read began at is no longer canonical or served: read again from the start";

/**
 * @internal The block a paged read reads at: a fresh pin for its first call, or the cursor's block for the next ones
 * (checked canonical through the pin's `atLeast`; one reorged out, or on another chain, is BASIS_STALE).
 */
export async function pagedPin(
  efs: Efs,
  at: Basis | undefined,
  o: CallOpts,
): Promise<
  | {
      ok: true;
      basis: Basis;
      pin: Verified;
      evidence: { attempts: readonly Attempt[]; requests: number };
    }
  | { ok: false; reason: Reason; evidence: { attempts: readonly Attempt[]; requests: number } }
> {
  const pin = await efs.at(
    "latest",
    at ? { ...o, atLeast: { blockNumber: at.blockNumber, blockHash: at.blockHash } } : o,
  );
  if (pin.status !== "VERIFIED")
    return {
      ok: false,
      reason: pin.status === "UNKNOWN" ? pin.reason : reason("NOT_VERIFIED_DEPLOYMENT", "never"),
      evidence: pin.evidence,
    };
  if (!at) return { ok: true, basis: pin.basis, pin, evidence: pin.evidence };
  if (pin.basis.reorgedSince || at.chainId !== pin.basis.chainId)
    return {
      ok: false,
      reason: reason("BASIS_STALE", "after-replan", STALE),
      evidence: pin.evidence,
    };
  return { ok: true, basis: at, pin: { ...pin, basis: at }, evidence: pin.evidence };
}

/**
 * @internal Does this endpoint still serve the block a paged read is pinned to? Asked once an attempt, before its
 * first read at an older block: a block it no longer has is BASIS_STALE there (the next endpoint may serve it), never
 * a refusal of the read. Not charged to the budget (a header, not a read of the lists).
 */
export async function blockServed(s: Session, basis: Basis): Promise<Step<true>> {
  const got = await s.request("eth_getBlockByHash", [basis.blockHash, false]);
  if (!got.ok)
    return got.kind === "rpc" && prunedState(got.message)
      ? staleStep()
      : { ok: false, retryElsewhere: true, reason: got.reason };
  const b = got.result as { hash?: string; number?: string } | null;
  if (
    b === null ||
    typeof b !== "object" ||
    String(b.hash).toLowerCase() !== basis.blockHash.toLowerCase() ||
    BigInt(String(b.number)) !== basis.blockNumber
  )
    return {
      ok: false,
      retryElsewhere: true,
      reason: reason("BASIS_STALE", "after-replan", STALE),
    };
  return { ok: true, value: true };
}

/** @internal A call refused because its block's state is gone from the endpoint (pruned): BASIS_STALE, never RPC_ERROR. */
export const prunedState = (message: string | undefined): boolean =>
  /missing trie node|pruned|state (is )?not available|header not found|unknown block/i.test(
    message ?? "",
  );
/** @internal The BASIS_STALE step for a pruned block. */
export const staleStep = (): Step<never> => ({
  ok: false,
  retryElsewhere: true,
  reason: reason("BASIS_STALE", "after-replan", STALE),
});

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
 * @internal `o` for an inner read (synonyms, registration) that must read at `pin`'s block (the paged read's, which
 * may be a cursor's): the same block as its caller.
 */
export function withPin<O extends object>(o: O, pin: Verified): O {
  const out = { ...o };
  atBlock.set(out, pin);
  return out;
}
/**
 * @internal A read's pin: the one withPin gave its options (an inner read of a paged read), else a fresh one. The map
 * is this module's own, so a caller can't hand a read a block through its options.
 */
export async function pinAt(efs: Efs, o: CallOpts): Promise<PinResult> {
  const p = atBlock.get(o);
  return p === undefined ? efs.at("latest", o) : { ...p, evidence: { attempts: [], requests: 0 } };
}
