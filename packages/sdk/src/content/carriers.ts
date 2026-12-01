// SPDX-License-Identifier: MIT
// Content-addressed carriers: one adapter per scheme (ipfs://, ar://, bzz://). An adapter owns its grammar, the
// canonical spelling a writer emits, the gateway URL for one origin, and its redirect rule; locator.ts applies the
// policy (allowed schemes, named gateways) the same way to every adapter. A new carrier is one adapter here, one
// `GatewayConfig` list, and a row in the conformance suite (test/carriers.test.ts).
//
// A carrier's id is never the file's identity: the record's length and sha256 are. A gateway's bytes are verified
// against those before anything is returned, so an adapter only decides where to ask, never what to trust.

/** Which `GatewayConfig` list names this carrier's gateways. */
export type GatewayList = "ipfs" | "arweave" | "swarm";

/**
 * Why checkLocator refused an ipfs://, ar:// or bzz:// locator, for an app to word (its `rule`). The rules:
 * - `"encrypted-reference"`: a 128-hex Swarm reference, which carries its decryption key. MALFORMED, and never echoed.
 * - `"name"`: an ENS or other name, which can be pointed elsewhere later. UNSUPPORTED_LOCATOR: name the root instead.
 * - `"bad-id"`: not an id of this carrier (wrong length, or characters it never uses).
 * - `"bad-path"`: the path after the id is not a plain encoded path (".", "..", "?", "#", "\\", bad escapes).
 */
export type LocatorRule = "encrypted-reference" | "name" | "bad-id" | "bad-path";

export type CarrierParse =
  | { ok: true; id: string; path: string }
  | { ok: false; why: "MALFORMED" | "UNSUPPORTED_LOCATOR"; rule: LocatorRule; detail?: string };

export interface Carrier {
  /** The locator scheme, lowercase ("bzz"). */
  readonly scheme: string;
  /** The `GatewayConfig` list this carrier reads. */
  readonly gateways: GatewayList;
  /** Pure grammar over the id (normalized) and its already encoded path. Never echoes a refused id. */
  idOf(id: string): CarrierParse;
  /** The canonical spelling of a locator for an id and encoded path (what planners publish). */
  canonical(id: string, path: string): string;
  /** The URL to GET at one gateway (`origin` already validated, no trailing slash). */
  url(origin: string, id: string, path: string): string;
  /**
   * `"within-gateway"`: a hop may stay on the configured gateway (its scheme, port, host or a subdomain); any other
   * target is checked as an untrusted location. `"none"`: a 3xx is a failed attempt, and the next gateway is tried.
   */
  readonly redirects: "within-gateway" | "none";
  /**
   * False when one id can serve different bytes over time (a Swarm feed manifest is 64 hex, like an immutable
   * root). Such a carrier is never streamed unverified: only whole-file reads, checked against the sha256, use it.
   */
  readonly immutable: boolean;
}

const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

/** Base58btc decode (Bitcoin alphabet), or null. */
function base58(s: string): Uint8Array | null {
  let n = 0n;
  for (const c of s) {
    const v = BASE58.indexOf(c);
    if (v < 0) return null;
    n = n * 58n + BigInt(v);
  }
  const out: number[] = [];
  while (n > 0n) {
    out.unshift(Number(n & 0xffn));
    n >>= 8n;
  }
  for (const c of s) {
    if (c !== "1") break;
    out.unshift(0);
  }
  return Uint8Array.from(out);
}

/** RFC 4648 base32, lowercase, no padding. */
function base32(bytes: Uint8Array): string {
  let out = "";
  let acc = 0;
  let bits = 0;
  for (const b of bytes) {
    acc = (acc << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(acc >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(acc << (5 - bits)) & 31];
  return out;
}

/**
 * A CIDv0 ("Qm…", base58btc of a sha2-256 multihash, implicitly dag-pb) as the CIDv1 that names the same content:
 * "b" + base32(0x01 0x70 ‖ multihash). Null when it is not a sha2-256 multihash.
 */
export function cidV0ToV1(cid: string): string | null {
  const mh = base58(cid);
  if (mh?.length !== 34 || mh[0] !== 0x12 || mh[1] !== 0x20) return null;
  const v1 = new Uint8Array(36);
  v1[0] = 0x01; // CIDv1
  v1[1] = 0x70; // dag-pb
  v1.set(mh, 2);
  return `b${base32(v1)}`;
}

/** CIDv0 (base58btc "Qm…", 46 chars) or CIDv1 in base32 lowercase ("b…"). */
const CID = /^(Qm[1-9A-HJ-NP-Za-km-z]{44}|b[a-z2-7]{20,})$/;
const AR_ID = /^[A-Za-z0-9_-]{43}$/;
const HEX = /^[0-9a-fA-F]+$/;
const DNS_NAME = /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;

/** A bare "/" after an id names the id itself, so a canonical ipfs:// or ar:// locator drops it. */
const tail = (path: string): string => (path === "/" ? "" : path);

export const IPFS: Carrier = {
  scheme: "ipfs",
  gateways: "ipfs",
  idOf: (id) =>
    CID.test(id)
      ? { ok: true, id, path: "" }
      : { ok: false, why: "MALFORMED", rule: "bad-id", detail: "not a CIDv0 or base32 CIDv1" },
  canonical: (id, path) =>
    `ipfs://${id.startsWith("Qm") ? (cidV0ToV1(id) ?? id) : id}${tail(path)}`,
  url: (origin, id, path) => `${origin}/ipfs/${id}${path}`,
  redirects: "within-gateway",
  immutable: true,
};

export const ARWEAVE: Carrier = {
  scheme: "ar",
  gateways: "arweave",
  idOf: (id) =>
    AR_ID.test(id)
      ? { ok: true, id, path: "" }
      : { ok: false, why: "MALFORMED", rule: "bad-id", detail: "not a 43-character Arweave id" },
  canonical: (id, path) => `ar://${id}${tail(path)}`,
  url: (origin, id, path) => `${origin}/${id}${path}`,
  redirects: "within-gateway",
  immutable: true,
};

/**
 * Swarm: a 64-hex root reference (a manifest), read as `GET <bee>/bzz/<ref>/<path>`. The canonical spelling ends the
 * root in "/" (the manifest root a Bee resolves), so `bzz://<ref>` and `bzz://<ref>/` are one record, not two.
 */
export const SWARM: Carrier = {
  scheme: "bzz",
  gateways: "swarm",
  idOf: (id) => {
    if (HEX.test(id) && id.length === 64) return { ok: true, id: id.toLowerCase(), path: "" };
    if (HEX.test(id) && id.length === 128)
      return {
        ok: false,
        why: "MALFORMED",
        rule: "encrypted-reference",
        detail:
          "an encrypted Swarm reference carries its decryption key, so it is never published or read",
      };
    if (!HEX.test(id) && DNS_NAME.test(id))
      return {
        ok: false,
        why: "UNSUPPORTED_LOCATOR",
        rule: "name",
        detail: "a name can be pointed at other content later: name the 64-hex root reference",
      };
    return { ok: false, why: "MALFORMED", rule: "bad-id", detail: "not a 64-hex Swarm reference" };
  },
  canonical: (id, path) => `bzz://${id}/${path.replace(/^\//, "")}`,
  url: (origin, id, path) => `${origin}/bzz/${id}/${path.replace(/^\//, "")}`,
  redirects: "none",
  immutable: false,
};

/** Every carrier, by scheme. */
export const CARRIERS: Readonly<Record<string, Carrier>> = {
  ipfs: IPFS,
  ar: ARWEAVE,
  bzz: SWARM,
};

/** The carrier for a lowercase scheme, if there is one. */
export const carrierFor = (scheme: string): Carrier | undefined =>
  Object.hasOwn(CARRIERS, scheme) ? CARRIERS[scheme] : undefined;
