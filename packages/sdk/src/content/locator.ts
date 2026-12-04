// SPDX-License-Identifier: MIT
// External locations: turn a files-external/1 locator into the HTTP URLs to try, in order. The bytes are verified
// against the descriptor's sha256 afterwards, so a gateway is never trusted for content. Locators are untrusted
// input (anyone can publish one), so the URLs are built strictly: only allowed schemes, strict ids, encoded path
// segments, no credentials, and no private, loopback or link-local hosts unless the caller opts in.
import { utf8Encode } from "../core/platform.js";
import { type Carrier, carrierFor, type LocatorRule } from "./carriers.js";
import { parseWeb3Url, type Web3Url } from "./web3.js";

export interface GatewayPolicy {
  ipfs: readonly string[];
  arweave: readonly string[];
  /** Bee gateways (origins), read as GET <origin>/bzz/<ref>/<path>. */
  swarm: readonly string[];
  /**
   * Schemes that may be fetched at all. The default leaves out https: a publisher's https:// location is a server
   * the file's author chose, and it sees the reader's IP address. Apps opt in with `gateways.allowSchemes`, or per
   * call with `allowOrigins`.
   */
  allowSchemes: readonly string[];
  allowInsecureHttp: boolean;
  /** Allow locators that name private, loopback, link-local or metadata hosts (off by default). */
  allowPrivateHosts: boolean;
  /** Exact origins allowed for one call even when their scheme is not (normalized; see normalizeOrigin). */
  allowOrigins?: readonly string[];
  /** The chain the client has RPC endpoints for: web3:// locations on other chains are unsupported. */
  web3ChainId?: number;
}
/**
 * The SDK names no gateway of its own (PM decision, 2026-11-26): which third party sees a reader's IP address and the
 * content ids it reads is the app's choice, made visibly there (`createEfs({ gateways: { ipfs, arweave, swarm } })`).
 * Until an app names one, an ipfs://, ar:// or bzz:// location is POLICY_BLOCKED (rule "no-gateway").
 */
/** The schemes read by default: content-addressed carriers, data: and web3:// (a publisher's https is left out). */
export const DEFAULT_ALLOW_SCHEMES: readonly string[] = Object.freeze([
  "ipfs",
  "ar",
  "bzz",
  "data",
  "web3",
]);

export const DEFAULT_GATEWAYS: GatewayPolicy = {
  ipfs: [],
  arweave: [],
  swarm: [],
  allowSchemes: DEFAULT_ALLOW_SCHEMES,
  allowInsecureHttp: false,
  allowPrivateHosts: false,
};

export type LocatorPlan =
  /** `originGrant`: allowed only through `allowOrigins`, so redirects must keep this exact origin. */
  | { ok: true; scheme: string; urls: readonly string[]; originGrant?: true }
  | { ok: true; scheme: "data"; inline: Uint8Array }
  /** Read through the client's own RPC endpoints (files/web3read.ts). */
  | { ok: true; scheme: "web3"; web3: Web3Url }
  | {
      ok: false;
      scheme: string;
      why: "UNSUPPORTED_LOCATOR" | "POLICY_BLOCKED" | "MALFORMED";
      /** For a blocked http(s) location: its origin, so the app can name it and offer to allow it. */
      origin?: string;
      /** Why the policy blocked it, which decides the option that would allow it (see blockAdvice). */
      rule?: BlockRule;
      /** Why a location is unsupported or malformed, in words. Never repeats a refused id. */
      detail?: string;
      /** Which grammar rule refused a carrier locator (see LocatorRule). */
      locatorRule?: LocatorRule;
    };

/**
 * Why the gateway policy blocked a location. Only `scheme` can be lifted for one call (allowOrigins, http(s) only);
 * the others are client-wide settings, or (credentials) never.
 */
export type BlockRule = "scheme" | "no-gateway" | "insecure-http" | "private-host" | "credentials";

/** The exact option that would allow a blocked location, in words a developer can act on. */
export function blockAdvice(label: string, scheme: string, rule: BlockRule): string {
  switch (rule) {
    case "scheme":
      return label.includes("://")
        ? `${label}: allow once with { allowOrigins: ["${label}"] }, or always with gateways.allowSchemes including "${scheme}"`
        : `${label}: allow with gateways.allowSchemes including "${scheme}"`;
    case "no-gateway":
      return `${label}: name a gateway with gateways.${carrierFor(scheme)?.gateways ?? scheme} (the SDK has none of its own)`;
    case "insecure-http":
      return `${label}: plain http needs gateways.allowInsecureHttp`;
    case "private-host":
      return `${label}: a private or local host needs gateways.allowPrivateHosts`;
    case "credentials":
      return `${label}: a URL carrying credentials is never fetched`;
  }
}

const trim = (gw: string): string => gw.replace(/\/+$/, "");

/**
 * Encode the path after an id, segment by segment: each segment's UTF-8 bytes with every byte outside
 * `A-Z a-z 0-9 - . _ ~` written %XX in uppercase hex and nothing inside that set encoded (efs/locators/1).
 * ".", "..", an encoded "/" and empty middle segments are refused.
 */
function encodePath(rest: string): string | null {
  if (rest === "") return "";
  if (!rest.startsWith("/") || /[?#\\]/.test(rest)) return null;
  const segs = rest.slice(1).split("/");
  const out: string[] = [];
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i] as string;
    let decoded: string;
    try {
      decoded = decodeURIComponent(seg);
    } catch {
      return null;
    }
    if (
      decoded === "." ||
      decoded === ".." ||
      decoded.includes("/") ||
      (seg === "" && i < segs.length - 1)
    )
      return null;
    out.push(
      encodeURIComponent(decoded).replace(
        /[!'()*]/g,
        (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
      ),
    );
  }
  return `/${out.join("/")}`;
}

type ParsedUrl = {
  protocol: string;
  username: string;
  password: string;
  hostname: string;
  /** hostname plus a non-default port */
  host: string;
  pathname: string;
  href: string;
};
/** The platform's WHATWG URL parser: the same parser fetch() uses, so validation and fetching never disagree. */
function parseUrl(url: string): ParsedUrl | null {
  const U = (globalThis as unknown as { URL?: new (u: string) => ParsedUrl }).URL;
  if (!U) return null;
  try {
    return new U(url);
  } catch {
    return null;
  }
}

/** The exact origin of an http(s) URL (scheme, host, port; default ports elided), or null. */
export function originOfUrl(url: string): string | null {
  const u = parseUrl(url);
  if (!u || (u.protocol !== "https:" && u.protocol !== "http:")) return null;
  return `${u.protocol}//${u.host}`.toLowerCase();
}

/**
 * Normalize an `allowOrigins` entry, or say why it is refused: it must be exactly an origin (no path, query,
 * fragment or credentials), https unless insecure http is allowed, and not a private host unless those are allowed.
 */
export function normalizeOrigin(
  entry: string,
  policy: GatewayPolicy,
): string | { refused: string } {
  if (/[\\\s]/.test(entry)) return { refused: "contains a backslash or whitespace" };
  const u = parseUrl(entry);
  if (!u || (u.protocol !== "https:" && u.protocol !== "http:"))
    return { refused: "not an http(s) origin" };
  if (u.protocol === "http:" && !policy.allowInsecureHttp)
    return { refused: "http origins need gateways.allowInsecureHttp" };
  if (u.username !== "" || u.password !== "") return { refused: "contains credentials" };
  if (!/^[a-z]+:\/\/[^/?#]+\/?$/i.test(entry)) return { refused: "has a path, query or fragment" };
  if (!policy.allowPrivateHosts && isPrivateHost(u.hostname))
    return { refused: "a private host needs gateways.allowPrivateHosts" };
  return `${u.protocol}//${u.host}`.toLowerCase();
}

/**
 * Normalize one entry of a `GatewayConfig` list (ipfs, arweave, swarm), or say why it is refused without repeating
 * it (an entry may carry a token). An entry is an http(s) origin with an optional path prefix, and no credentials,
 * query or fragment. Plain http needs `allowInsecureHttp` unless the host is private or loopback (a node on the app's
 * own machine or network). A gateway is the app's own configuration, so a private host is allowed here without
 * `allowPrivateHosts`: that option governs the locations strangers publish, and naming a local node must not open
 * private hosts to them.
 */
export function normalizeGateway(
  entry: unknown,
  allowInsecureHttp: boolean,
  /** The option that allows plain http, named in the refusal. */
  option = "gateways.allowInsecureHttp",
): string | { refused: string } {
  if (typeof entry !== "string") return { refused: "is not a string" };
  if (/\\/.test(entry)) return { refused: "contains a backslash" };
  if (/\s/.test(entry)) return { refused: "contains whitespace" };
  const u = parseUrl(entry);
  if (!u || (u.protocol !== "https:" && u.protocol !== "http:"))
    return { refused: "is not an http(s) URL" };
  if (u.username !== "" || u.password !== "") return { refused: "contains credentials" };
  if (/[?#]/.test(entry)) return { refused: "has a query or fragment" };
  if (u.protocol === "http:" && !allowInsecureHttp && !isPrivateHost(u.hostname))
    return { refused: `is plain http to a public host, which needs ${option}` };
  return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, "")}`;
}

/**
 * Check one gateway entry (for gateways.ipfs, arweave or swarm) as createEfs will, for a settings screen: the
 * normalized URL, or why it is refused (never repeating the entry). See GatewayConfig for the rule.
 */
export function checkGatewayUrl(
  entry: string,
  o: { allowInsecureHttp?: boolean } = {},
): { ok: true; url: string } | { ok: false; refused: string } {
  const n = normalizeGateway(entry, o.allowInsecureHttp === true);
  return typeof n === "string" ? { ok: true, url: n } : { ok: false, refused: n.refused };
}

/** Hex digits an encrypted Swarm reference carries (a 32-byte address, then the 32-byte decryption key). */
const SWARM_KEY_HEX_DIGITS = 128;

/**
 * Whether a locator may carry a Swarm decryption key: any one token of it, after percent-decoding (a host label, a
 * path segment, a query value, a Swarm reference), holds 128 or more hex digits. Counted per token, not as one run, so
 * `<64 hex>-<64 hex>` and `0x<128 hex>` count too. The same rule as the v1 SDK (ADR-0021, `containsSwarmKey`) and the
 * v1 Explorer, so the ecosystem has one: deliberately broad, since a key leaks through an https gateway link
 * (`https://gw/bzz/<128 hex>/`), a subdomain gateway, a query parameter or `bzz://` alike, and a published key can
 * never be withdrawn, so an unrelated 128-hex token (a SHA-512 file name) is refused too. `data:` is exempt: its
 * payload is the file itself, not a locator. Not detected: a key re-encoded as a base32 CID. Such a locator is never
 * published, fetched, followed or shown.
 * - Tab, LF and CR are deleted first: URL parsers delete them, so `…/bzz/<64 hex>\n<64 hex>/` is fetched as the key.
 * - The parsed form (`new URL(x).href`) is scanned too: host mapping (IDNA) turns full-width digits into hex.
 * - Each run of `%XX` escapes is decoded as UTF-8: text decodes exactly as decodeURIComponent would, and bytes that
 *   are not text stay counted as the two hex digits each escape writes (a key escaped byte by byte is caught). One
 *   malformed escape elsewhere changes nothing.
 */
export function carriesEncryptedReference(locator: string): boolean {
  const trimmed = locator.trim();
  if (/^data:/i.test(trimmed)) return false;
  const joined = trimmed.replace(/[\t\n\r]/g, "");
  const forms = [joined];
  const U = (globalThis as unknown as { URL?: new (u: string) => { href: string } }).URL;
  if (U) {
    try {
      forms.push(new U(joined).href);
    } catch {
      // Not a parseable URL: the raw form alone.
    }
  }
  return forms.some((form) =>
    decodeEscapeRuns(form)
      .split(/[/?#&=.@:;,+\s]+/)
      .some((token) => (token.match(/[0-9a-f]/gi) ?? []).length >= SWARM_KEY_HEX_DIGITS),
  );
}

/**
 * Decode each run of `%XX` escapes as UTF-8 (v1's `decodeEscapeRuns`): valid text as decodeURIComponent would decode
 * it, anything else as the hex digits it was written with. It can't fail.
 */
function decodeEscapeRuns(text: string): string {
  const Decoder = (
    globalThis as unknown as {
      TextDecoder?: new (label: string, o: { fatal: boolean }) => { decode(b: Uint8Array): string };
    }
  ).TextDecoder;
  return text.replace(/(?:%[0-9a-fA-F]{2})+/g, (run) => {
    const bytes = Uint8Array.from(run.slice(1).split("%"), (hex) => Number.parseInt(hex, 16));
    try {
      if (!Decoder) throw new Error("no TextDecoder");
      return new Decoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
    }
  });
}

const ENCRYPTED_DETAIL =
  "an encrypted Swarm reference carries its decryption key, so it is never published or read";

function privateV4(a: number, b: number): boolean {
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

/** Expand a canonical (WHATWG-serialized) IPv6 address to eight 16-bit groups. */
function v6Groups(h: string): number[] | null {
  const halves = h.split("::");
  if (halves.length > 2) return null;
  const part = (x: string): number[] =>
    x === "" ? [] : x.split(":").map((g) => Number.parseInt(g, 16));
  const head = part(halves[0] as string);
  const tail = halves.length === 2 ? part(halves[1] as string) : [];
  const fill = 8 - head.length - tail.length;
  if (fill < 0 || (halves.length === 1 && fill !== 0)) return null;
  const all = [...head, ...new Array(fill).fill(0), ...tail];
  return all.some((g) => !Number.isInteger(g) || g < 0 || g > 0xffff) ? null : all;
}

/**
 * Whether a hostname is one a record's location may not reach unless allowPrivateHosts: pass `new URL(x).hostname`,
 * the canonical form the WHATWG parser (and so fetch) serializes, never raw text (`127.1`, `0x7f.0.0.1` and
 * `[::ffff:7f00:1]` are loopback only once parsed). Covers loopback, private, link-local, CGNAT, benchmarking,
 * multicast/reserved, unique-local IPv6, IPv4-mapped/NAT64 forms of those, and local names. DNS rebinding is out of reach here: servers that fetch
 * untrusted locations should also restrict egress at the network layer.
 */
export function isPrivateHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/\.$/, "");
  if (
    h === "" ||
    h === "localhost" ||
    h.endsWith(".localhost") ||
    h.endsWith(".local") ||
    h.endsWith(".internal") ||
    h.endsWith(".home.arpa")
  )
    return true;
  const v4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(h);
  if (v4) return privateV4(Number(v4[1]), Number(v4[2]));
  if (h.startsWith("[") && h.endsWith("]")) {
    const g = v6Groups(h.slice(1, -1));
    if (!g) return true; // unparseable: refuse
    const [g0, , , , , g5, g6, g7] = g as [
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
    ];
    if (g.every((x) => x === 0) || (g.slice(0, 7).every((x) => x === 0) && g7 === 1)) return true; // :: and ::1
    if ((g0 & 0xfe00) === 0xfc00 || (g0 & 0xffc0) === 0xfe80 || (g0 & 0xff00) === 0xff00)
      return true; // ULA, link-local, multicast
    const embedded =
      (g0 === 0 && g.slice(1, 5).every((x) => x === 0) && (g5 === 0xffff || g5 === 0)) ||
      (g0 === 0x64 && g[1] === 0xff9b);
    if (embedded) return privateV4(g6 >> 8, g6 & 0xff); // IPv4-mapped, IPv4-compatible, NAT64
    return false;
  }
  return false;
}

/** Validate an absolute http(s) URL (a locator or a redirect target) against the policy, as fetch() will parse it. */
export function checkHttpUrl(
  url: string,
  policy: GatewayPolicy,
): "ok" | "POLICY_BLOCKED" | "MALFORMED" {
  if (/[\\\s]/.test(url)) return "MALFORMED"; // backslashes and whitespace parse differently across tools
  const u = parseUrl(url);
  if (!u || (u.protocol !== "https:" && u.protocol !== "http:")) return "MALFORMED";
  if (u.protocol === "http:" && !policy.allowInsecureHttp) return "POLICY_BLOCKED";
  if (u.username !== "" || u.password !== "") return "POLICY_BLOCKED"; // credentials in a URL
  if (!policy.allowPrivateHosts && isPrivateHost(u.hostname)) return "POLICY_BLOCKED";
  return "ok";
}

/** A carrier locator's id and encoded path, after `<scheme>:` (an optional "//", the id, then the path). */
function parseCarrier(carrier: Carrier, rest: string): ReturnType<Carrier["idOf"]> {
  const body = rest.replace(/^\/\//, "");
  const slash = body.indexOf("/");
  const path = encodePath(slash < 0 ? "" : body.slice(slash));
  const id = carrier.idOf(slash < 0 ? body : body.slice(0, slash));
  if (!id.ok) return id;
  if (path === null)
    return { ok: false, why: "MALFORMED", rule: "bad-path", detail: "not a plain encoded path" };
  return { ok: true, id: id.id, path };
}

/** The first checks every locator gets: bounded, printable ASCII, a scheme. */
function schemeOf(locator: string): { scheme: string; rest: string } | null {
  if (locator.length > 2048 || /[^\x21-\x7e]/.test(locator)) return null;
  const m = /^([A-Za-z][A-Za-z0-9+.-]*):(.*)$/s.exec(locator);
  return m ? { scheme: (m[1] as string).toLowerCase(), rest: m[2] as string } : null;
}

/**
 * The one spelling a writer publishes for a locator (efs/locators/1), or null when a writer may not publish it. The
 * same location of the same bytes is then always one record: the scheme in lowercase and no fragment; for ipfs://, ar:// and bzz:// the id normalized (a CID
 * as CIDv1 in lowercase base32, a Swarm root in lowercase hex followed by "/") and the path encoded once; for
 * web3:// the address in lowercase with the chain id written; for https:// and http:// the host in lowercase and the
 * rest as given; data: as given. Null when a writer may not publish it (malformed, a fragment, a web3:// name or
 * a web3:// with no chain id): checkContent refuses those with the reason.
 */
export function canonicalLocator(locator: string): string | null {
  if (!checkLocator(locator).ok) return null;
  const c = canonicalOf(locator);
  return c.ok ? c.locator : null;
}

/** @internal canonicalLocator, or why a writer may not publish the locator (never repeating it). */
export function canonicalOf(
  locator: string,
): { ok: true; locator: string } | { ok: false; detail: string } {
  const c = canonicalSpelling(locator);
  // The key rule judges the spelling that is published and fetched, not only the input: re-encoding a CID (base58 to
  // base32) can raise a token's run of hex digits past a Swarm key's length, and checkLocator refuses that spelling.
  if (c.ok && carriesEncryptedReference(c.locator)) return { ok: false, detail: ENCRYPTED_DETAIL };
  if (c.ok && c.locator.length > MAX_LOCATOR_BYTES)
    return {
      ok: false,
      detail: `in its one spelling the locator is ${c.locator.length} bytes; the limit is ${MAX_LOCATOR_BYTES}`,
    };
  return c;
}

/** The longest locator a files-external/1 record carries (contracts: locatorLength 1..2,048). */
const MAX_LOCATOR_BYTES = 2048;

function canonicalSpelling(
  locator: string,
): { ok: true; locator: string } | { ok: false; detail: string } {
  if (carriesEncryptedReference(locator)) return { ok: false, detail: ENCRYPTED_DETAIL };
  const s = schemeOf(locator);
  if (!s) return { ok: false, detail: "not a locator" };
  const carrier = carrierFor(s.scheme);
  if (carrier) {
    const parsed = parseCarrier(carrier, s.rest);
    return parsed.ok
      ? { ok: true, locator: carrier.canonical(parsed.id, parsed.path) }
      : { ok: false, detail: parsed.detail ?? "malformed" };
  }
  if (s.rest.includes("#")) return { ok: false, detail: "a locator never carries a fragment" };
  if (s.scheme === "https" || s.scheme === "http") {
    // The host as fetch will use it (the WHATWG parser: lowercase, the default port and an empty userinfo dropped,
    // escapes in the host decoded), so one location is one record; the rest exactly as given.
    const m = /^\/\/([^/?#]+)(.*)$/s.exec(s.rest);
    const u = parseUrl(locator);
    return m && u && (u.protocol === "https:" || u.protocol === "http:")
      ? { ok: true, locator: `${s.scheme}://${u.host.toLowerCase()}${m[2] as string}` }
      : { ok: false, detail: "not an http(s) URL" };
  }
  if (s.scheme === "web3") {
    const m = /^\/\/(0x[0-9a-fA-F]{40}):([1-9][0-9]*)(.*)$/s.exec(s.rest);
    return m
      ? {
          ok: true,
          locator: `web3://${(m[1] as string).toLowerCase()}:${m[2] as string}${m[3] as string}`,
        }
      : {
          ok: false,
          detail:
            "write web3://0x<40 hex>:<chainId>/<path>: an address, never a name, and the chain id",
        };
  }
  return { ok: true, locator: `${s.scheme}:${s.rest}` };
}

export function planLocator(locator: string, policy: GatewayPolicy): LocatorPlan {
  const s = schemeOf(locator);
  if (!s) return { ok: false, scheme: "", why: "MALFORMED" };
  const { scheme, rest } = s;
  if (scheme === "https" || scheme === "http") {
    const verdict = checkHttpUrl(locator, policy);
    if (verdict === "MALFORMED") return { ok: false, scheme, why: "MALFORMED" };
    const u = parseUrl(locator) as ParsedUrl;
    const origin = `${u.protocol}//${u.host}`.toLowerCase();
    const granted = (policy.allowOrigins ?? []).includes(origin);
    const schemeAllowed = policy.allowSchemes.includes(scheme);
    const rule: BlockRule | null =
      u.username !== "" || u.password !== ""
        ? "credentials"
        : u.protocol === "http:" && !policy.allowInsecureHttp
          ? "insecure-http"
          : !policy.allowPrivateHosts && isPrivateHost(u.hostname)
            ? "private-host"
            : !schemeAllowed && !granted
              ? "scheme"
              : null;
    if (rule) return { ok: false, scheme, why: "POLICY_BLOCKED", origin, rule };
    return granted && !schemeAllowed
      ? { ok: true, scheme, urls: [locator], originGrant: true }
      : { ok: true, scheme, urls: [locator] };
  }
  if (scheme === "web3") {
    if (!policy.allowSchemes.includes("web3"))
      return { ok: false, scheme, why: "POLICY_BLOCKED", rule: "scheme" };
    const p = parseWeb3Url(locator);
    if (!p.ok)
      return {
        ok: false,
        scheme,
        why: p.why === "MALFORMED" ? "MALFORMED" : "UNSUPPORTED_LOCATOR",
        detail: p.detail,
        ...(p.name ? { locatorRule: "mutable-name" as const } : {}),
      };
    if (policy.web3ChainId !== undefined && p.url.chainId !== policy.web3ChainId)
      return {
        ok: false,
        scheme,
        why: "UNSUPPORTED_LOCATOR",
        detail: `web3:// on chain ${p.url.chainId}; this client has RPC endpoints for chain ${policy.web3ChainId} only`,
      };
    return { ok: true, scheme: "web3", web3: p.url };
  }
  const carrier = carrierFor(scheme);
  if (!policy.allowSchemes.includes(scheme)) {
    const known = carrier !== undefined || scheme === "data";
    return known
      ? { ok: false, scheme, why: "POLICY_BLOCKED", rule: "scheme" }
      : { ok: false, scheme, why: "UNSUPPORTED_LOCATOR" };
  }
  if (carrier) {
    const parsed = parseCarrier(carrier, rest);
    if (!parsed.ok)
      return {
        ok: false,
        scheme,
        why: parsed.why,
        locatorRule: parsed.rule,
        ...(parsed.detail ? { detail: parsed.detail } : {}),
      };
    const gateways = policy[carrier.gateways];
    // No gateway named: a policy choice the app can change, never "unavailable".
    if (gateways.length === 0)
      return { ok: false, scheme, why: "POLICY_BLOCKED", rule: "no-gateway" };
    const urls = gateways.map((g) => carrier.url(trim(g), parsed.id, parsed.path));
    return { ok: true, scheme, urls };
  }
  if (scheme === "data") {
    const d = /^([^,]*),(.*)$/s.exec(rest);
    if (!d) return { ok: false, scheme, why: "MALFORMED" };
    const meta = d[1] as string;
    const payload = d[2] as string;
    if (/;base64$/i.test(meta)) {
      const g = globalThis as unknown as { atob?: (s: string) => string };
      if (!g.atob) return { ok: false, scheme, why: "UNSUPPORTED_LOCATOR" };
      let bin: string;
      try {
        bin = g.atob(payload);
      } catch {
        return { ok: false, scheme, why: "MALFORMED" };
      }
      return { ok: true, scheme: "data", inline: Uint8Array.from(bin, (c) => c.charCodeAt(0)) };
    }
    try {
      return { ok: true, scheme: "data", inline: utf8Encode(decodeURIComponent(payload)) };
    } catch {
      return { ok: false, scheme, why: "MALFORMED" };
    }
  }
  return { ok: false, scheme, why: "UNSUPPORTED_LOCATOR" };
}

/** Whether a location could ever be read (checkLocator). */
export type LocatorCheck =
  | { ok: true; scheme: string }
  | {
      ok: false;
      why: "MALFORMED" | "UNSUPPORTED_LOCATOR";
      scheme: string;
      /** In words; never repeats a refused id (an encrypted reference carries its key). */
      detail?: string;
      /** For ipfs://, ar:// and bzz://: which rule refused it, for an app to word (see LocatorRule). */
      rule?: LocatorRule;
    };

/** Every scheme a reader can enable, every gateway named: what a location's shape alone allows. */
const ANY_READER: GatewayPolicy = {
  ipfs: ["https://gateway.invalid"],
  arweave: ["https://gateway.invalid"],
  swarm: ["https://gateway.invalid"],
  allowSchemes: ["https", "http", "ipfs", "ar", "bzz", "data", "web3"],
  allowInsecureHttp: true,
  allowPrivateHosts: true,
};

/**
 * Whether a writer may publish a files-external/1 locator, by its shape alone: pure, for checking one as it is typed
 * (as checkName is for names), and exactly what the planners refuse. MALFORMED: not a well-formed location of its
 * scheme (a bad id, a path that escapes, a URL carrying credentials), an encrypted Swarm reference in any scheme (it
 * carries its key), or a spelling a writer never publishes (rule "not-publishable": a fragment, a web3:// with no
 * chain id, too long in its one spelling). UNSUPPORTED_LOCATOR: a scheme no reader of this SDK fetches, or a name
 * (bzz://site.eth) that can change. A location a reader's policy blocks (https off, plain http, a private host, a chain
 * it has no RPC for, no gateway) is readable by another reader, so it passes: read policy is each reader's.
 */
export function checkLocator(locator: string): LocatorCheck {
  const scheme = locator.slice(0, Math.max(0, locator.indexOf(":"))).toLowerCase();
  if (carriesEncryptedReference(locator))
    return {
      ok: false,
      why: "MALFORMED",
      scheme,
      rule: "encrypted-reference",
      detail: ENCRYPTED_DETAIL,
    };
  const p = planLocator(locator, ANY_READER);
  if (!p.ok && p.why === "POLICY_BLOCKED" && p.rule === "credentials")
    return {
      ok: false,
      why: "MALFORMED",
      scheme: p.scheme,
      detail: "a URL carrying credentials is never fetched",
    };
  if (!p.ok && p.why !== "POLICY_BLOCKED")
    return {
      ok: false,
      why: p.why,
      scheme: p.scheme,
      ...(p.detail ? { detail: p.detail } : {}),
      // ipns:// names a record its owner moves: a pointer, like a Swarm feed or an ENS name.
      ...(p.locatorRule
        ? { rule: p.locatorRule }
        : p.scheme === "ipns"
          ? { rule: "mutable-name" as const }
          : {}),
    };
  // Readable by some reader; and a spelling a writer publishes? (A fragment, a web3:// with no chain id, too long.)
  const c = canonicalOf(locator);
  return c.ok
    ? { ok: true, scheme: p.scheme }
    : { ok: false, why: "MALFORMED", scheme: p.scheme, rule: "not-publishable", detail: c.detail };
}
