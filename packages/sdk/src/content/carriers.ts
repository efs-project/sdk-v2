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
 * - `"mutable-name"`: an ENS or other name, which can be pointed elsewhere later. UNSUPPORTED_LOCATOR: name the
 *   root instead.
 * - `"bad-id"`: not an id of this carrier (wrong length, or characters it never uses).
 * - `"bad-path"`: the path after the id is not a plain encoded path (".", "..", "?", "#", "\\", bad escapes).
 * - `"not-publishable"`: readable, but a spelling a writer never publishes (a fragment, a web3:// with no chain id,
 *   longer than 2,048 bytes in its one spelling). MALFORMED for a writer.
 */
export type LocatorRule =
  | "encrypted-reference"
  | "mutable-name"
  | "bad-id"
  | "bad-path"
  | "not-publishable";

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
const BASE36 = "0123456789abcdefghijklmnopqrstuvwxyz";
const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

/** A big-number base decode (base58btc, base36), leading zero digits kept as zero bytes; null on a foreign digit. */
function baseN(s: string, alphabet: string): Uint8Array | null {
  const radix = BigInt(alphabet.length);
  let n = 0n;
  for (const c of s) {
    const v = alphabet.indexOf(c);
    if (v < 0) return null;
    n = n * radix + BigInt(v);
  }
  const out: number[] = [];
  while (n > 0n) {
    out.unshift(Number(n & 0xffn));
    n >>= 8n;
  }
  for (const c of s) {
    if (c !== alphabet[0]) break;
    out.unshift(0);
  }
  return Uint8Array.from(out);
}

/** RFC 4648 base32 (lowercase alphabet), no padding; null on a foreign digit or nonzero trailing bits. */
function unbase32(s: string): Uint8Array | null {
  const out: number[] = [];
  let acc = 0;
  let bits = 0;
  for (const c of s) {
    const v = BASE32.indexOf(c);
    if (v < 0) return null;
    acc = ((acc << 5) | v) & 0xfff;
    bits += 5;
    if (bits >= 8) {
      out.push((acc >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return bits >= 5 || (acc & ((1 << bits) - 1)) !== 0 ? null : Uint8Array.from(out);
}

/** RFC 4648 base32, lowercase, no padding. */
function base32(bytes: Uint8Array): string {
  let out = "";
  let acc = 0;
  let bits = 0;
  for (const b of bytes) {
    acc = ((acc << 8) | b) & 0xfff;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(acc >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(acc << (5 - bits)) & 31];
  return out;
}

/** An unsigned LEB128 varint at `at` (at most 9 bytes, minimal), or null. */
function varint(b: Uint8Array, at: number): { value: number; next: number } | null {
  let value = 0;
  for (let i = 0; i < 9 && at + i < b.length; i++) {
    const byte = b[at + i] as number;
    value += (byte & 0x7f) * 2 ** (7 * i);
    if ((byte & 0x80) === 0) return byte === 0 && i > 0 ? null : { value, next: at + i + 1 };
  }
  return null;
}

/** The codec of whole CIDv1 bytes (version 1, a codec, then one multihash and nothing after), or null. */
function cidV1Codec(b: Uint8Array): number | null {
  const version = varint(b, 0);
  if (version?.value !== 1) return null;
  const codec = varint(b, version.next);
  const code = codec && varint(b, codec.next);
  const len = code && varint(b, code.next);
  return codec && len && len.next + len.value === b.length ? codec.value : null;
}

/** The libp2p-key codec: a CID naming an IPNS key, a record its owner can move (not content). */
const LIBP2P_KEY = 0x72;

/**
 * A CIDv0 ("Qm…", base58btc of a sha2-256 multihash, implicitly dag-pb) as the CIDv1 that names the same content:
 * "b" + base32(0x01 0x70 ‖ multihash). Null when it is not a sha2-256 multihash.
 */
export function cidV0ToV1(cid: string): string | null {
  if (!/^Qm[1-9A-HJ-NP-Za-km-z]{44}$/.test(cid)) return null;
  const mh = baseN(cid, BASE58);
  if (mh?.length !== 34 || mh[0] !== 0x12 || mh[1] !== 0x20) return null;
  const v1 = new Uint8Array(36);
  v1[0] = 0x01; // CIDv1
  v1[1] = 0x70; // dag-pb
  v1.set(mh, 2);
  return `b${base32(v1)}`;
}

/**
 * A CID in any multibase this SDK reads, as its canonical CIDv1 in lowercase base32 ("b…": "bafy…", "bafk…"):
 * base32 ("b", "B"), base58btc ("z"), base36 ("k", "K"), base16 ("f", "F"), or a CIDv0 ("Qm…"). The multihash is
 * kept. Null when it is not a well-formed CID.
 */
export function canonicalCid(cid: string): string | null {
  return parseCid(cid)?.v1 ?? null;
}

/** A CID's canonical CIDv1 (lowercase base32) and its codec, or null when it is not a well-formed CID. */
function parseCid(cid: string): { v1: string; codec: number } | null {
  if (cid.startsWith("Qm")) {
    const v1 = cidV0ToV1(cid);
    return v1 ? { v1, codec: 0x70 } : null; // a CIDv0 is dag-pb
  }
  const base = cid[0];
  const digits = cid.slice(1);
  const bytes =
    base === "b" || base === "B"
      ? unbase32(base === "B" ? digits.toLowerCase() : digits)
      : base === "z"
        ? baseN(digits, BASE58)
        : base === "k" || base === "K"
          ? baseN(base === "K" ? digits.toLowerCase() : digits, BASE36)
          : (base === "f" || base === "F") && /^([0-9a-fA-F]{2})+$/.test(digits)
            ? Uint8Array.from(digits.match(/../g) as string[], (h) => Number.parseInt(h, 16))
            : null;
  // A base's case is the prefix's: "B" digits are uppercase, "b" digits lowercase.
  if ((base === "b" || base === "k" || base === "f") && digits !== digits.toLowerCase())
    return null;
  if ((base === "B" || base === "K" || base === "F") && digits !== digits.toUpperCase())
    return null;
  const codec = bytes && digits.length > 0 ? cidV1Codec(bytes) : null;
  return bytes && codec !== null ? { v1: `b${base32(bytes)}`, codec } : null;
}

const AR_ID = /^[A-Za-z0-9_-]{43}$/;
const BASE64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
/**
 * An Arweave id is 32 bytes in 43 base64url characters: 258 bits, so the last character's two low bits are free, and
 * four spellings decode to one id (…U, …V, …W and …X). The one spelling has them 0, as the encoder writes it.
 */
const canonicalArId = (id: string): string =>
  `${id.slice(0, 42)}${BASE64URL[BASE64URL.indexOf(id[42] as string) & ~3]}`;
const HEX = /^[0-9a-fA-F]+$/;
const DNS_NAME = /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;

/** A bare "/" after an id names the id itself, so a canonical ipfs:// or ar:// locator drops it. */
const tail = (path: string): string => (path === "/" ? "" : path);

export const IPFS: Carrier = {
  scheme: "ipfs",
  gateways: "ipfs",
  // A CIDv0 is asked for as given (every gateway serves it); any CIDv1 base is asked for in lowercase base32.
  idOf: (id) => {
    const cid = parseCid(id);
    if (cid === null)
      return { ok: false, why: "MALFORMED", rule: "bad-id", detail: "not a well-formed CID" };
    // An IPNS key in CID form (`k51…`, libp2p-key) names a record its owner moves: a pointer, not content.
    if (cid.codec === LIBP2P_KEY)
      return {
        ok: false,
        why: "UNSUPPORTED_LOCATOR",
        rule: "mutable-name",
        detail:
          "an IPNS key names a record its owner can point elsewhere later: name the content's CID",
      };
    return { ok: true, id: id.startsWith("Qm") ? id : cid.v1, path: "" };
  },
  canonical: (id, path) => `ipfs://${canonicalCid(id) ?? id}${tail(path)}`,
  url: (origin, id, path) => `${origin}/ipfs/${id}${path}`,
  redirects: "within-gateway",
  immutable: true,
};

export const ARWEAVE: Carrier = {
  scheme: "ar",
  gateways: "arweave",
  // Any of an id's four spellings is asked for, and written, as its one spelling.
  idOf: (id) =>
    AR_ID.test(id)
      ? { ok: true, id: canonicalArId(id), path: "" }
      : { ok: false, why: "MALFORMED", rule: "bad-id", detail: "not a 43-character Arweave id" },
  canonical: (id, path) => `ar://${AR_ID.test(id) ? canonicalArId(id) : id}${tail(path)}`,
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
        rule: "mutable-name",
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
