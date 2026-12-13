// SPDX-License-Identifier: MIT
// The seal on an everyone read's cursor (PM review of #53, must-fix 4). A cursor carries what a read has found so far
// (a pick's rows, a walk's folder and steps, a listing's positions taken) and the block it reads at, and the read
// trusts all of it on the next call. So it is sealed: HMAC-SHA256 over the cursor's canonical bytes, with a random
// key each client makes for itself the first time it seals or checks a cursor, kept in this module and never
// exported. A cursor changed in any byte, or made by another client (another tab, a reload, another app), fails the
// check, and the read answers UNKNOWN CURSOR_REFUSED: read again from the start. Stateless: nothing is kept per
// cursor. On chain: nothing; a client-side check.
import { hmac } from "@noble/hashes/hmac";
import { sha256 } from "@noble/hashes/sha2";
import { randomBytes } from "@noble/hashes/utils";
import { bytesToHex } from "viem";
import type { Efs } from "../client.js";
import { type Reason, reason } from "../core/errors.js";
import type { Hex } from "../core/hex.js";
import { clone, utf8Encode } from "../core/platform.js";

// Keyed by the client's internals, which every copy of one client shares.
const keys = new WeakMap<object, Uint8Array>();
const keyOf = (efs: Pick<Efs, "_internal">): Uint8Array => {
  const had = keys.get(efs._internal);
  if (had) return had;
  const k = randomBytes(32);
  keys.set(efs._internal, k);
  return k;
};

/**
 * A value's canonical text: object keys sorted, undefined members left out, bigints as `#<decimal>` (no JSON token
 * starts with `#`, so a bigint never reads as a string or a number). Anything else (a function, a symbol, a number
 * that isn't finite) makes the value unsealable.
 */
function canonical(v: unknown): string {
  if (v === null) return "null";
  switch (typeof v) {
    case "boolean":
      return v ? "true" : "false";
    case "number":
      if (!Number.isFinite(v)) throw new TypeError("a cursor holds a number that is not finite");
      return JSON.stringify(v);
    case "string":
      return JSON.stringify(v);
    case "bigint":
      return `#${v.toString()}`;
    case "object": {
      if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
      const o = v as Record<string, unknown>;
      return `{${Object.keys(o)
        .filter((k) => o[k] !== undefined)
        .sort()
        .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
        .join(",")}}`;
    }
    default:
      throw new TypeError(`a cursor holds a ${typeof v}`);
  }
}

const tagOf = (efs: Pick<Efs, "_internal">, body: object): Hex =>
  bytesToHex(hmac(sha256, keyOf(efs), utf8Encode(`efs-sdk/cursor-seal/1\n${canonical(body)}`)));

/** @internal `c` with its seal (any `seal` it had is replaced). */
export function seal<T extends object>(efs: Pick<Efs, "_internal">, c: T): T & { seal: Hex } {
  const { seal: _old, ...body } = c as T & { seal?: unknown };
  return { ...(body as T), seal: tagOf(efs, body) };
}

/** The reason a cursor that fails its seal is refused with. */
export const cursorRefused = (): Reason =>
  reason(
    "CURSOR_REFUSED",
    "after-replan",
    "this cursor was changed, or made by another client: read again from the start",
  );

/**
 * @internal Capture just the plain continuation data before the first await. Check the seal on this copy and
 * keep using it: the caller can reuse the original while the block is being checked. A failed copy is refused
 * (null), never confused with a fresh read (undefined). Copying alone does not authenticate an unsealed cursor.
 */
export function snapshotCursor<C>(cursor: C): C | null {
  try {
    return cursor === undefined ? cursor : clone(cursor);
  } catch {
    return null;
  }
}

/** @internal Whether `c` is a cursor this client sealed, unchanged. */
export function sealed(efs: Pick<Efs, "_internal">, c: unknown): boolean {
  if (c === null || typeof c !== "object") return false;
  const { seal: tag, ...body } = c as { seal?: unknown };
  if (typeof tag !== "string") return false;
  let want: Hex;
  try {
    want = tagOf(efs, body);
  } catch {
    return false;
  }
  // Compared whole: the tag is not a secret to time, only to forge.
  return tag === want;
}
