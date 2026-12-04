// SPDX-License-Identifier: MIT
/** A lowercase-or-mixed 0x-prefixed hex string. Ids in results are always lowercase. */
export type Hex = `0x${string}`;
export type Address = Hex;
/** Compile-time brands only: plain strings at runtime, so results stay structured-clone-safe. */
export type PrincipalId = Hex & { readonly __efs?: "principal" };
export type RecordId = Hex & { readonly __efs?: "record" };
export type SubjectId = Hex & { readonly __efs?: "subject" };
export type TypeId = Hex & { readonly __efs?: "type" };

const HEX = /^0x[0-9a-fA-F]*$/;
const WORD = /^0x[0-9a-fA-F]{64}$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

export function isHex(value: unknown): value is Hex {
  return typeof value === "string" && HEX.test(value) && value.length % 2 === 0;
}
export function isWord(value: unknown): value is Hex {
  return typeof value === "string" && WORD.test(value);
}
export function isAddress(value: unknown): value is Address {
  return typeof value === "string" && ADDRESS.test(value);
}
/**
 * A JSON-RPC quantity as a bigint: "0x" and one to 64 hex digits, else undefined. Never a throw and never a guess:
 * "" is not 0, "12" is not twelve, and nothing wider than an EVM word (2^256 and up) is a quantity. A number a send
 * or a plan signs is read only through here, and a reply that isn't one is the endpoint's fault.
 */
export function quantityOf(value: unknown): bigint | undefined {
  return typeof value === "string" && /^0x[0-9a-fA-F]{1,64}$/.test(value)
    ? BigInt(value)
    : undefined;
}
/** Lowercase canonical form of a hex string (ids are compared and stored lowercase). */
export function lower<T extends Hex>(value: T): T {
  return value.toLowerCase() as T;
}
/**
 * A Lens's principals as the readers take them: lowercased, each once, at its first place. A hand-built Lens may
 * repeat a principal (or differ only in case); the topic readers take "each principal once" as a precondition, and a
 * decider index means something only in a Lens without repeats.
 */
export function uniquePrincipals(ps: readonly PrincipalId[]): PrincipalId[] {
  const seen = new Set<string>();
  const out: PrincipalId[] = [];
  for (const p of ps) {
    const q = p.toLowerCase() as PrincipalId;
    if (seen.has(q)) continue;
    seen.add(q);
    out.push(q);
  }
  return out;
}
export function bytesToHex(bytes: Uint8Array): Hex {
  let out = "0x";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out as Hex;
}
export function hexToBytes(hex: Hex): Uint8Array {
  if (!isHex(hex))
    throw new TypeError(`not an even-length hex string: ${String(hex).slice(0, 20)}`);
  const out = new Uint8Array((hex.length - 2) / 2);
  for (let i = 0; i < out.length; i++)
    out[i] = Number.parseInt(hex.slice(2 + i * 2, 4 + i * 2), 16);
  return out;
}
export const ZERO_WORD: Hex = `0x${"0".repeat(64)}`;
