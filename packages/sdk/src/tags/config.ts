// SPDX-License-Identifier: MIT
// Settings that cascade, and a place's view (James 2026-12-08, planning 7351a02 and 366e175; the PM's working
// defaults in Reviews/2026-12-08-shared-paths-options.md; behind the shared-path model until it is confirmed). A
// setting is one author's PROPERTY statement (place, propertyKey(key)) → its value: a file, a record or an address.
// The client looks on this device first; the chain part is here. One walker, two kinds of author list that can't be
// mixed up:
//   - config (loadConfig): a fixed authority list, `{ user, osMaintainer, efsDefaults }`, checked in that order. Never
//     the Lens and never everyone: "config is sensitive … data and config are different". Keys: efs/lenslist,
//     efs/community (an address that belongs to a place: lensAt splices it into the Lens).
//   - data (loadView, efs/view): a Lens, in Lens order; normally the effective Lens at the place (lensAt).
// The walk (James's three rules, planning Ideas.md "Settings inherit down a path", 2026-11-25): the place itself and
// each place above it, deepest first (`/foo/bar/` reads bar, then foo), and each author in order, in the caller's
// order ("nearest": places outer; "author": authors outer; no default). The first BOUND statement wins, and the
// answer says which place, which author (and for config, which role). A MASKED "no setting" hides the authors after
// it at that place only, and the walk goes on up (a mask is a statement about its position). Each mask that hid a
// later statement is listed once. A block (a statement to settingNoneId: "none here, and don't use my parent's") ends
// the read: the app's default applies, so it also serves as "reset to default here". A place that can't be read
// stops the walk (UNKNOWN), never falling through to a higher place.
//
// An address given (an authority, a community, an address place) is the address's author identity at the read's
// block (the gateway's Keys.principalFor: a key account's key principal, a contract's Realm principal), so a Safe or
// a DAO counts as itself. A principal id is used as it is.
//
// The root has no id yet, so a walk ends at a path's first word, or at the address for an address place. Every read
// is at one block: the probes in one batch, then one headsAt per place in one batch. The answer names the value and
// never opens it: what a config names (a theme, images, a poll) must be read pinned to its author, or anyone attaching
// a file at a shared path could swap it. A failed read is UNKNOWN, never "not set".
import { type Basis, onEndpoint, type Session, type Step } from "../chain/pool.js";
import { type Efs, type Lens, type LensInput, lensArg } from "../client.js";
import { type CallOpts, misuse, type Reason, reason } from "../core/errors.js";
import { type Address, type Hex, lower, type PrincipalId } from "../core/hex.js";
import type { Ctx, Evidence } from "../files/bytes.js";
import { decodePrincipal, principalProbe } from "../files/folders.js";
import { ledgerViewsAbi } from "../generated/abis.js";
import { PURPOSES } from "../generated/constants.js";
import type { PlaceRef } from "../names/links.js";
import { positionKey } from "../protocol/keys.js";
import { chainStatus, headState } from "../protocol/status.js";
import { callsIn } from "./filenames.js";
import { badReply, callOf, decoded } from "./plan.js";
import { checkWord, homeId, pathIds, propertyKey, textRecordId, topicTypesOf } from "./topics.js";

/** A place's view (efs-view/1): data, read through a Lens by loadView. Keys confirmed by the contracts dev. */
export const VIEW_KEY = "efs/view";
/** A reader's lens list, saved to the chain to fill new devices (a config key, read by loadConfig). */
export const LENS_LIST_KEY = "efs/lenslist";
/** The address that belongs to a place (a config key: lensAt splices it into the Lens after the reader). */
export const COMMUNITY_KEY = "efs/community";

/**
 * The text whose text/1 record, as a setting's value, says "none here, and don't use my parent's" (James 2026-11-25,
 * "a child can block inheritance"): a PROPERTY (place, propertyKey(key)) → settingNoneId. Anyone may publish the
 * record once; every key uses the same one. The SDK's proposal, for the contracts dev to confirm.
 */
export const SETTING_NONE_TEXT = "efs/setting/none/1";
/** The record a block statement points at: the text/1 record of SETTING_NONE_TEXT in this deployment. */
export const settingNoneId = (efs: Efs): Hex =>
  textRecordId(topicTypesOf(efs.deployment), SETTING_NONE_TEXT);
/**
 * Which comes first in a walk (James 2026-11-25: chosen per kind of setting; open with James, so there is no default):
 *   - "nearest": the place outer, the authors inner: the nearest place with any author's statement wins;
 *   - "author": the authors outer, the places inner: the first author (in order) with a statement anywhere on the walk
 *     wins, at their nearest place.
 */
export type ReadOrder = "nearest" | "author";

/** The deepest walk a config read takes: a path of at most this many words. */
const MAX_DEPTH = 32;

/** @internal A place checked: a path's folded words, or an address with no words below it. MISUSE otherwise. */
function checkPlace(place: PlaceRef): void {
  if (place === null || typeof place !== "object" || !Array.isArray(place.words))
    throw misuse("a place is { kind: 'path', words } or { kind: 'address', address, words }");
  if (place.kind === "address") {
    if (place.words.length > 0)
      throw misuse(
        "an address path with words below it has no id yet: only the address itself (words: [])",
      );
    if (!/^0x[0-9a-fA-F]{40}$/.test(place.address)) throw misuse("a place's address is 20 bytes");
    return;
  }
  if (place.kind !== "path") throw misuse("a place is a path or an address path");
  if (place.words.length === 0) throw misuse("a path has at least one word");
  if (place.words.length > MAX_DEPTH) throw misuse(`a path has at most ${MAX_DEPTH} words`);
  for (const [i, w] of place.words.entries()) {
    const c = checkWord(w);
    if (!c.ok) throw misuse(`word ${i} is not a folded word the chain admits (code ${c.code})`);
  }
}

/**
 * The places a config walk reads, deepest first: the place, then each path above it up to its first word. An
 * address place is only itself. MISUSE for a place `placeRefId` refuses.
 */
export function placesUp(place: PlaceRef): PlaceRef[] {
  checkPlace(place);
  if (place.kind === "address") return [place];
  return place.words.map((_, i, ws) => ({ kind: "path", words: ws.slice(0, ws.length - i) }));
}

/**
 * A place's id: a root path's is its topic id (the word page, then topic/1 records), an address's is its home id.
 * The words must already be folded words the chain admits (MISUSE otherwise). An address path with words below it
 * has no id yet (whether a topic can sit under an address is the chain's question): MISUSE.
 */
export function placeRefId(efs: Efs, place: PlaceRef): Hex {
  checkPlace(place);
  if (place.kind === "address") return homeId(place.address);
  return pathIds(topicTypesOf(efs.deployment), place.words).at(-1) as Hex;
}

/** The roles a config read checks, in this order at every place. */
export type AuthorityRole = "user" | "osMaintainer" | "efsDefaults";
/** Every AuthorityRole, in the order a config read checks them. */
export const AUTHORITY_ROLES: readonly AuthorityRole[] = ["user", "osMaintainer", "efsDefaults"];
/**
 * Whose settings a config read trusts, by role (James 2026-12-08): the user, the OS maintainer, EFS defaults, checked
 * in that order whatever the object's key order. Any may be absent, at least one is given. A named object, never a
 * Lens or a list, so a Lens can't be passed by mistake. One principal in two roles counts once, in its first. An
 * address is its author identity at the read's block (a key account's key
 * principal, a contract's Realm principal: a Safe counts as itself); a principal id is used as it is.
 */
export interface ConfigAuthorities {
  user?: Address | PrincipalId;
  osMaintainer?: Address | PrincipalId;
  efsDefaults?: Address | PrincipalId;
}
export interface ConfigOpts extends CallOpts {
  /** Which comes first, the nearer place or the more trusted author. Required: no default until James rules. */
  order: ReadOrder;
  /** Whose settings count: the fixed authority list. Never a Lens. */
  authorities: ConfigAuthorities;
}
/**
 * Where a setting was found: the place and its id, the author who stated it, and what it points at. `role` is the
 * author's role when the read was by authorities (absent for a view read through a Lens).
 */
export interface ConfigSource {
  place: PlaceRef;
  placeId: Hex;
  author: PrincipalId;
  role?: AuthorityRole;
  target: Hex;
}
/** A mask that hid a later author's statement at its place (deepest first, then in author order). */
export interface ConfigMask {
  place: PlaceRef;
  author: PrincipalId;
  role?: AuthorityRole;
}
/** A block: an author's "none here, and don't use my parent's" (a statement to settingNoneId) that ended the read. */
export interface ConfigBlock {
  place: PlaceRef;
  placeId: Hex;
  author: PrincipalId;
  role?: AuthorityRole;
}
export type ConfigResult =
  | {
      kind: "efs.config";
      status: "PRESENT";
      key: string;
      found: ConfigSource;
      /** Masks that hid a later author's statement on the way. */
      masked: ConfigMask[];
      basis: Basis;
      evidence: Evidence;
    }
  /**
   * Nothing to use (proven at the basis): no author states this setting at the place or above it, or `blocked`: one
   * said "none here, and don't use my parent's" before any value. The app's default applies.
   */
  | {
      kind: "efs.config";
      status: "ABSENT_PROVEN";
      key: string;
      blocked?: ConfigBlock;
      masked: ConfigMask[];
      basis: Basis;
      evidence: Evidence;
    }
  | {
      kind: "efs.config";
      status: "UNKNOWN";
      key: string;
      reason: Reason;
      basis?: Basis;
      evidence: Evidence;
    };

type RawHead = { state: number; target: Hex };
/**
 * @internal Who a walk reads, already resolved to principals: a config read's authorities (each with its role) or a
 * data read's Lens. A tagged union, so the two never pass for each other.
 */
type Authors =
  | { kind: "authorities"; principals: readonly PrincipalId[]; roles: readonly AuthorityRole[] }
  | { kind: "lens"; principals: readonly PrincipalId[] };
type Walk = { found: ConfigSource | null; blocked?: ConfigBlock; masked: ConfigMask[] };

/** @internal The walk on one endpoint at the basis: one headsAt per place, in one batch, then the cascade. */
async function walkAt(
  ctx: Ctx,
  s: Session,
  basis: Basis,
  authors: Authors,
  places: readonly { place: PlaceRef; id: Hex }[],
  key: Hex,
  order: ReadOrder,
): Promise<Step<Walk>> {
  const d = ctx.efs.deployment;
  const { principals } = authors;
  const roles = authors.kind === "authorities" ? authors.roles : null;
  ctx.requests += places.length;
  const outs = await callsIn(
    s,
    basis.blockHash,
    places.map((p) =>
      callOf(d.readers.ledgerViews, ledgerViewsAbi, "headsAt", [
        d.ledger,
        principals as Hex[],
        lower(positionKey(PURPOSES.property, p.id, key)),
      ]),
    ),
  );
  // Every reply is checked before any is used: a bad reply at a place the cascade would not reach is still the
  // endpoint's fault.
  const all: (readonly RawHead[])[] = [];
  for (const out of outs) {
    const h = decoded<[number, unknown, number, readonly RawHead[]]>(
      ledgerViewsAbi,
      "headsAt",
      out,
    );
    if (!h.ok) return h;
    const st = chainStatus(h.value[0]);
    if (st !== "PRESENT" && st !== "MASKED" && st !== "ABSENT_PROVEN")
      return {
        ok: false,
        retryElsewhere: true,
        reason: reason("RPC_ERROR", "transient", `headsAt reads ${st}`),
      };
    if (h.value[3].length !== principals.length) return badReply("headsAt (one head per author)");
    all.push(h.value[3]);
  }
  // The cascade over the grid all[place][author]. A MASKED head hides the later authors' statements at its own place
  // (listed once when it hid one); a BOUND head is a value, or a block when it names the setting-none record.
  const none = settingNoneId(ctx.efs);
  const masked: ConfigMask[] = [];
  const who = (k: number, i: number) => ({
    place: (places[k] as { place: PlaceRef }).place,
    author: principals[i] as PrincipalId,
    ...(roles ? { role: roles[i] as AuthorityRole } : {}),
  });
  const state = (k: number, i: number) =>
    headState(Number(((all[k] as readonly RawHead[])[i] as RawHead).state));
  /** The earliest author before `i` with a mask at place k, or -1. */
  const maskBefore = (k: number, i: number) => {
    for (let j = 0; j < i; j++) if (state(k, j) === "MASKED") return j;
    return -1;
  };
  const noteMask = (k: number, j: number) => {
    const m = who(k, j);
    if (!masked.some((x) => x.place === m.place && x.author === m.author)) masked.push(m);
  };
  const decide = (k: number, i: number): Step<Walk> => {
    const target = lower(((all[k] as readonly RawHead[])[i] as RawHead).target);
    const { place, author, ...role } = who(k, i);
    const placeId = (places[k] as { id: Hex }).id;
    if (target === none)
      return {
        ok: true,
        value: { found: null, blocked: { place, placeId, author, ...role }, masked },
      };
    return { ok: true, value: { found: { place, placeId, author, ...role, target }, masked } };
  };
  const n = principals.length;
  if (order === "nearest") {
    for (let k = 0; k < all.length; k++)
      for (let i = 0; i < n; i++) {
        const hs = state(k, i);
        if (hs === "MASKED") {
          for (let j = i + 1; j < n; j++) if (state(k, j) === "BOUND") noteMask(k, i);
          break;
        }
        if (hs === "BOUND") return decide(k, i);
      }
  } else {
    for (let i = 0; i < n; i++)
      for (let k = 0; k < all.length; k++) {
        if (state(k, i) !== "BOUND") continue;
        const j = maskBefore(k, i);
        if (j >= 0) {
          noteMask(k, j);
          continue;
        }
        return decide(k, i);
      }
  }
  return { ok: true, value: { found: null, masked } };
}

/** @internal An address to probe at the read's block, or a principal id as it is. MISUSE for anything else. */
type Who = { address: Address } | { principal: PrincipalId };
function whoOf(x: unknown, what: string): Who {
  if (typeof x === "string" && /^0x[0-9a-fA-F]{40}$/.test(x))
    return { address: lower(x as Hex) as Address };
  if (typeof x === "string" && /^0x[0-9a-fA-F]{64}$/.test(x))
    return { principal: lower(x as Hex) as PrincipalId };
  throw misuse(`${what} is an account address or a principal id`);
}

/** @internal The authorities checked, in the fixed role order: each role's address or principal id. */
function checkAuthorities(a: unknown): { role: AuthorityRole; who: Who }[] {
  if (a === undefined)
    throw misuse(
      "pass { authorities: { user, osMaintainer, efsDefaults } } (config, never a Lens)",
    );
  if (a === null || typeof a !== "object" || Array.isArray(a) || "principals" in a)
    throw misuse(
      "config reads a fixed authority list ({ user, osMaintainer, efsDefaults }), never a Lens or a list",
    );
  for (const k of Object.keys(a))
    if (!(AUTHORITY_ROLES as readonly string[]).includes(k))
      throw misuse(
        `authorities.${k} is not a role: config is read from the user, the OS maintainer and EFS defaults only, never everyone`,
      );
  const out: { role: AuthorityRole; who: Who }[] = [];
  for (const role of AUTHORITY_ROLES) {
    const v = (a as Record<string, unknown>)[role];
    if (v !== undefined) out.push({ role, who: whoOf(v, `authorities.${role}`) });
  }
  if (out.length === 0)
    throw misuse("authorities: at least one of user, osMaintainer, efsDefaults");
  return out;
}

/** @internal Each address's author identity at the basis, in one batch; principal ids as they are. */
async function resolveWho(
  ctx: Ctx,
  s: Session,
  basis: Basis,
  whos: readonly Who[],
): Promise<Step<PrincipalId[]>> {
  const probes = whos.flatMap((w) => ("address" in w ? [w.address] : []));
  ctx.requests += probes.length;
  const outs = probes.length ? await callsIn(s, basis.blockHash, probes.map(principalProbe)) : [];
  const got = new Map<string, PrincipalId>();
  for (const [k, a] of probes.entries()) {
    const p = decodePrincipal(ctx.efs, a, outs[k]);
    if (!p.ok) return p;
    got.set(a, p.value);
  }
  return {
    ok: true,
    value: whos.map((w) => ("address" in w ? (got.get(w.address) as PrincipalId) : w.principal)),
  };
}

/** @internal The authorities as walk authors: resolved at the basis, each principal once, in its first role. */
async function authoritiesAt(
  ctx: Ctx,
  s: Session,
  basis: Basis,
  checked: readonly { role: AuthorityRole; who: Who }[],
): Promise<Step<Authors>> {
  const r = await resolveWho(
    ctx,
    s,
    basis,
    checked.map((c) => c.who),
  );
  if (!r.ok) return r;
  const principals: PrincipalId[] = [];
  const roles: AuthorityRole[] = [];
  for (const [i, p] of r.value.entries()) {
    if (principals.includes(p)) continue;
    principals.push(p);
    roles.push((checked[i] as { role: AuthorityRole }).role);
  }
  return { ok: true, value: { kind: "authorities", principals, roles } };
}

/** @internal The places a walk reads, with their ids. */
const walkPlaces = (efs: Efs, place: PlaceRef) =>
  placesUp(place).map((p) => ({ place: p, id: placeRefId(efs, p) }));

/** @internal A read at the latest verified block on one endpoint: UNKNOWN (with evidence) when it can't be read. */
async function atLatest<T>(
  efs: Efs,
  o: CallOpts,
  f: (ctx: Ctx, s: Session, basis: Basis) => Promise<Step<T>>,
): Promise<
  | { ok: true; value: T; basis: Basis; evidence: Evidence }
  | { ok: false; reason: Reason; basis?: Basis; evidence: Evidence }
> {
  const pin = await efs.at("latest", o);
  if (pin.status !== "VERIFIED")
    return {
      ok: false,
      reason: pin.status === "UNKNOWN" ? pin.reason : reason("NOT_VERIFIED_DEPLOYMENT", "never"),
      evidence: pin.evidence,
    };
  const basis = pin.basis;
  const ctx: Ctx = { efs, requests: 0 };
  const r = await onEndpoint(efs._internal.pool, (s) => f(ctx, s, basis), o);
  const evidence: Evidence = {
    attempts: [...pin.evidence.attempts, ...r.attempts],
    requests: ctx.requests,
  };
  return r.ok
    ? { ok: true, value: r.value, basis, evidence }
    : { ok: false, reason: r.reason, basis, evidence };
}

/** @internal A walk's answer as a ConfigResult. */
function configResult(key: string, r: Awaited<ReturnType<typeof atLatest<Walk>>>): ConfigResult {
  if (!r.ok)
    return {
      kind: "efs.config",
      status: "UNKNOWN",
      key,
      reason: r.reason,
      ...(r.basis ? { basis: r.basis } : {}),
      evidence: r.evidence,
    };
  const { found, masked } = r.value;
  return found
    ? {
        kind: "efs.config",
        status: "PRESENT",
        key,
        found,
        masked,
        basis: r.basis,
        evidence: r.evidence,
      }
    : {
        kind: "efs.config",
        status: "ABSENT_PROVEN",
        key,
        ...(r.value.blocked ? { blocked: r.value.blocked } : {}),
        masked,
        basis: r.basis,
        evidence: r.evidence,
      };
}

const checkOrder = (o: unknown, what: string): ReadOrder => {
  const v = ((o ?? {}) as Record<string, unknown>)["order"];
  if (v !== "nearest" && v !== "author")
    throw misuse(
      `${what}: pass order: "nearest" (the nearer place first) or "author" (the more trusted author first); there is no default`,
    );
  return v;
};
const checkKey = (key: unknown, what: string) => {
  if (typeof key !== "string" || key === "") throw misuse(`${what}: a key is a non-empty string`);
};
const refuseLens = (o: unknown, what: string) => {
  const opts = (o ?? {}) as Record<string, unknown>;
  if (opts["lens"] !== undefined)
    throw misuse(`${what} reads a fixed authority list, never a Lens: config is not data`);
};

/**
 * One setting, cascading (James 2026-12-08): the place and each place above it, and the authorities in order (the
 * user, the OS maintainer, EFS defaults), walked in the caller's `order` (no default); the first statement found
 * wins, with where it came from and whose role, or a block ("none here, and don't use my parent's") ends the read.
 * Never a Lens, never everyone. ABSENT_PROVEN: the app's default. A place that can't be read stops the walk: UNKNOWN,
 * never a higher place's value. At one block: the address probes, then one read per place. The device layer is the
 * client's: look there first.
 */
export async function loadConfig(
  efs: Efs,
  place: PlaceRef,
  key: string,
  o: ConfigOpts,
): Promise<ConfigResult> {
  checkKey(key, "loadConfig");
  refuseLens(o, "loadConfig");
  const checked = checkAuthorities((o as { authorities?: unknown } | undefined)?.authorities);
  const order = checkOrder(o, "loadConfig");
  const places = walkPlaces(efs, place);
  const k = propertyKey(key);
  const r = await atLatest(efs, o, async (ctx, s, basis) => {
    const authors = await authoritiesAt(ctx, s, basis, checked);
    return authors.ok ? walkAt(ctx, s, basis, authors.value, places, k, order) : authors;
  });
  return configResult(key, r);
}

/** loadView's options: the Lens to read the view through (normally lensAt's). Never authorities. */
export interface ViewOpts extends CallOpts {
  /** Which comes first, the nearer place or the more trusted author. Required: no default until James rules. */
  order: ReadOrder;
  lens: LensInput;
}

/** @internal A Lens as walk authors: 1 to 64 principals, each once. */
function lensAuthors(efs: Efs, lens: LensInput, what: string): Authors {
  const principals = [
    ...new Set(lensArg(efs, lens).principals.map((p) => lower(p))),
  ] as PrincipalId[];
  if (principals.length === 0) throw misuse(`${what}: a Lens names at least one principal`);
  if (principals.length > 64) throw misuse(`${what}: a Lens names at most 64 principals`);
  return { kind: "lens", principals };
}

/**
 * A place's view (efs/view): data, so read through a Lens (normally `lensAt`'s), by the same walk as loadConfig
 * (the place and each place above it, each Lens author in order, in the caller's `order`). No roles. Everyone's views are not
 * read (the chain lists no PROPERTY authors yet; when it does, only on the caller's explicit ask).
 */
export async function loadView(efs: Efs, place: PlaceRef, o: ViewOpts): Promise<ConfigResult> {
  const opts = (o ?? {}) as unknown as Record<string, unknown>;
  if (opts["authorities"] !== undefined)
    throw misuse(
      "loadView reads a view as data, through a Lens, never authorities (use loadConfig for config)",
    );
  if (opts["lens"] === undefined) throw misuse("loadView: pass { lens } (normally lensAt's)");
  const order = checkOrder(o, "loadView");
  const authors = lensAuthors(efs, o.lens, "loadView");
  const places = walkPlaces(efs, place);
  const k = propertyKey(VIEW_KEY);
  return configResult(
    VIEW_KEY,
    await atLatest(efs, o, (ctx, s, basis) => walkAt(ctx, s, basis, authors, places, k, order)),
  );
}

export interface LensAtOpts extends CallOpts {
  /** Who is reading: first in the Lens. Leave it out for a reader with no account. */
  reader?: Address | PrincipalId;
  /** What follows the reader and the place's own entry (default: the client's default Lens). */
  base?: LensInput;
  /** Whose efs/community setting counts (config: a fixed authority list, never a Lens). */
  authorities: ConfigAuthorities;
  /** The order of the community read. Required: no default until James rules. */
  order: ReadOrder;
}
/** What lensAt put after the reader: the place's community (with where it was set), or an address place's address. */
export type Spliced =
  | { from: "community"; address: Address; principal: PrincipalId; source: ConfigSource }
  | { from: "address"; address: Address; principal: PrincipalId };
export type LensAtResult =
  | {
      kind: "efs.lensAt";
      status: "PRESENT";
      /** The effective Lens: the reader, then `spliced`, then the base, each principal once in its first place. */
      lens: Lens;
      spliced: Spliced | null;
      /** A community setting found first whose value is not an address: not used (a stranger never joins). */
      ignored?: ConfigSource;
      /** A block ("none here, and don't use my parent's") that ended the community read: no community is spliced. */
      blocked?: ConfigBlock;
      basis: Basis;
      evidence: Evidence;
    }
  | { kind: "efs.lensAt"; status: "UNKNOWN"; reason: Reason; basis?: Basis; evidence: Evidence };

/** @internal An address word (a left-padded address, as a PROPERTY value names one), or null. */
const addressWord = (w: Hex): Address | null =>
  /^0x0{24}[0-9a-f]{40}$/.test(w) && !/^0x0{64}$/.test(w) ? (`0x${w.slice(26)}` as Address) : null;

/**
 * The effective Lens at a place (the PM's working default, 2026-12-08): the base, with the place's own entry spliced
 * in right after the reader, the same splice an address page gets. For a path, that entry is its community: the
 * efs/community setting found by loadConfig's walk under `authorities`, an address taken as its author identity at
 * the block. For an address place, it is the address itself. A community value that is not an address is ignored and
 * named. MISUSE when the base leaves no room for the reader and the entry within 64 principals.
 */
export async function lensAt(efs: Efs, place: PlaceRef, o: LensAtOpts): Promise<LensAtResult> {
  refuseLens({ lens: (o as unknown as Record<string, unknown> | undefined)?.["lens"] }, "lensAt");
  const checked = checkAuthorities((o as { authorities?: unknown } | undefined)?.authorities);
  const order = checkOrder(o, "lensAt");
  const reader = o.reader === undefined ? undefined : whoOf(o.reader, "reader");
  const base = lensArg(efs, o.base ?? "default").principals.map((p) => lower(p) as PrincipalId);
  if (base.length + (reader ? 1 : 0) + 1 > 64)
    throw misuse(
      "lensAt: the base leaves no room for the reader and the place's entry within 64 principals",
    );
  const places = walkPlaces(efs, place);
  const k = propertyKey(COMMUNITY_KEY);
  const r = await atLatest(efs, o, async (ctx, s, basis) => {
    const rd = reader
      ? await resolveWho(ctx, s, basis, [reader])
      : { ok: true as const, value: [] };
    if (!rd.ok) return rd;
    let spliced: Spliced | null = null;
    let ignored: ConfigSource | undefined;
    let blocked: ConfigBlock | undefined;
    if (place.kind === "address") {
      const p = await resolveWho(ctx, s, basis, [{ address: lower(place.address) as Address }]);
      if (!p.ok) return p;
      spliced = {
        from: "address",
        address: lower(place.address) as Address,
        principal: p.value[0] as PrincipalId,
      };
    } else {
      const authors = await authoritiesAt(ctx, s, basis, checked);
      if (!authors.ok) return authors;
      const w = await walkAt(ctx, s, basis, authors.value, places, k, order);
      if (!w.ok) return w;
      const found = w.value.found;
      const address = found ? addressWord(found.target) : null;
      if (w.value.blocked) blocked = w.value.blocked;
      if (found && !address) ignored = found;
      if (found && address) {
        const p = await resolveWho(ctx, s, basis, [{ address }]);
        if (!p.ok) return p;
        spliced = {
          from: "community",
          address,
          principal: p.value[0] as PrincipalId,
          source: found,
        };
      }
    }
    const principals = [
      ...new Set([...rd.value, ...(spliced ? [spliced.principal] : []), ...base]),
    ] as PrincipalId[];
    return { ok: true as const, value: { lens: { principals }, spliced, ignored, blocked } };
  });
  if (!r.ok)
    return {
      kind: "efs.lensAt",
      status: "UNKNOWN",
      reason: r.reason,
      ...(r.basis ? { basis: r.basis } : {}),
      evidence: r.evidence,
    };
  return {
    kind: "efs.lensAt",
    status: "PRESENT",
    lens: r.value.lens,
    spliced: r.value.spliced,
    ...(r.value.ignored ? { ignored: r.value.ignored } : {}),
    ...(r.value.blocked ? { blocked: r.value.blocked } : {}),
    basis: r.basis,
    evidence: r.evidence,
  };
}
