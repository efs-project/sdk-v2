// SPDX-License-Identifier: MIT
// Settings that cascade, and a place's view (James 2026-12-08, planning 7351a02 and 366e175; the PM's working
// defaults in Reviews/2026-12-08-shared-paths-options.md; behind the shared-path model until it is confirmed). A
// setting is one author's PROPERTY statement (place, propertyKey(key)) → its value: a file, a record or an address.
// The user's device values come in as an option (`device`) and are asked first at each place (FOLDER_ORDER). One walker, two kinds of author list that can't be
// mixed up:
//   - config (loadConfig): a fixed authority list, `{ user, osMaintainer, efsDefaults }`, checked in that order. Never
//     the Lens and never everyone: "config is sensitive … data and config are different". Keys: efs/lenslist,
//     efs/community (an address that belongs to a place: lensAt splices it into the Lens).
//   - data (loadView, efs/view): a Lens, in Lens order; normally the effective Lens at the place (lensAt).
// The walk (James's three rules, planning Ideas.md "Settings inherit down a path", 2026-11-25): the place itself and
// each place above it, deepest first (`/foo/bar/` reads bar, then foo), and each author in order, in the caller's
// order ("nearest": places outer, the default, James 2026-12-08; "author": authors outer). The first statement found decides (PM ruling
// A, 2026-12-08, after the rule's own text: T-4's lone negative is the primitive): a value sets the setting, and the
// answer says which place, which author (and for config, which role); a mask (a lone negative, or an unbind of one's
// own value) is a block, "none here, and don't use my parent's", which ends the read with no value and says who
// blocked it, and the app's default applies. A release says nothing, so the walk goes on. In the author order a
// block by an earlier author ends the whole read, never falling through to a less trusted author's value. A place
// that can't be read stops the walk (UNKNOWN), never falling through to a higher place. The nearest order is
// LensReader.resolveManyAt's over the same places and list (a differential test holds the two together).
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
import {
  checkLensSize,
  type Efs,
  EVERYONE,
  isViewLens,
  type Lens,
  type LensEntry,
  type LensInput,
  lensArg,
  NO_AUTHORS,
  noListedAuthors,
  refuseViewLens,
  resolveLens,
  splitLens,
  type ViewLens,
  type ViewSource,
} from "../client.js";
import { type CallOpts, misuse, type Reason, reason } from "../core/errors.js";
import { type Address, type Hex, lower, type PrincipalId } from "../core/hex.js";
import type { Ctx, Evidence } from "../files/bytes.js";
import { decodePrincipal, principalProbe } from "../files/folders.js";
import { ledgerViewsAbi } from "../generated/abis.js";
import { PURPOSES } from "../generated/constants.js";
import { type FoldStep, isAcceptedSuggestion, type PlaceRef } from "../names/links.js";
import { positionKey } from "../protocol/keys.js";
import { chainStatus, headState } from "../protocol/status.js";
import { callsIn } from "./filenames.js";
import { COMMUNITY_KEY, MAINTAINER_KEY, settingKeyId, VIEW_KEY } from "./keyform.js";
import { badReply, callOf, decoded } from "./plan.js";
import { homeId, pathIds, topicTypesOf } from "./topics.js";
import { foldTyped } from "./typed.js";

// The settings keys live with the key form (keyform.ts), which takes them verbatim in every mode.
export { COMMUNITY_KEY, LENS_LIST_KEY, MAINTAINER_KEY, VIEW_KEY } from "./keyform.js";

/**
 * Which comes first in a walk. James 2026-12-08 (owner-rulings.md, planning 9649b9f): "nearest" for every setting,
 * trust settings included, and the default. "author" is kept because it costs nothing; nothing uses it.
 *   - "nearest": the place outer, the authors inner: the nearest place with any author's statement wins;
 *   - "author": the authors outer, the places inner: the first author (in order) with a statement anywhere on the walk
 *     wins, at their nearest place.
 */
export type ReadOrder = "nearest" | "author";

/** @internal A place checked: a path's folded words, or an address with no words below it. MISUSE otherwise. */
/** A PlaceRef's words are folded already: taken as given, then checked. */
const asGiven: FoldStep = (w) => ({ ok: true, word: w });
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
  // Folded words, as given (a PlaceRef's words are its stored words): a word the chain refuses is MISUSE naming the
  // rule and the character (foldTyped's details), before any request.
  for (const [i, w] of place.words.entries()) foldTyped(w, i, asGiven);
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

/** The roles a config read checks on chain. */
export type AuthorityRole = "user" | "osMaintainer" | "efsDefaults";
/** Who a config read asks at one place: the user's device, then the authorities on chain. */
export type ConfigLayer = "device" | AuthorityRole;
/**
 * The order a config read asks at ONE place: the user's device value, then the user's published value, then the OS
 * maintainer's, then EFS defaults'. The PM's reading of James's ruling (2026-12-08), not his words: this constant is
 * the only place it lives, so a change is one line.
 */
export const FOLDER_ORDER: readonly ConfigLayer[] = [
  "device",
  "user",
  "osMaintainer",
  "efsDefaults",
];
/** Every AuthorityRole, in the order a config read checks them at one place (FOLDER_ORDER without the device). */
export const AUTHORITY_ROLES: readonly AuthorityRole[] = FOLDER_ORDER.filter(
  (l): l is AuthorityRole => l !== "device",
);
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
/**
 * One of the user's values on this device, for the key read: a value at a place, or a block there ("none here, and
 * don't use my parent's"). The SDK never stores it and never reads it from anywhere but this option. A place not on
 * the walk is ignored; two for one place are MISUSE.
 */
export type DeviceSetting = { place: PlaceRef; value: unknown } | { place: PlaceRef; block: true };
export interface ConfigOpts extends CallOpts {
  /** Which comes first, the nearer place or the more trusted author. Default "nearest" (James 2026-12-08). */
  order?: ReadOrder;
  /** Whose settings count: the fixed authority list. Never a Lens. */
  authorities: ConfigAuthorities;
  /** The user's values for this key on this device: asked first at each place (FOLDER_ORDER). */
  device?: readonly DeviceSetting[];
  /**
   * Apply the user's own published statements (`authorities.user`'s, on chain). Default false: a published value or
   * block is passed over and reported as `offered`, so the app asks once (James 2026-12-08: a saved value is never
   * applied on its own); after the reader's yes, pass true for this key. Per call: the client keeps its yes per key.
   */
  acceptPublished?: boolean;
}
/**
 * Where a setting was found: the place and its id, the author who stated it, and what it points at. `role` is the
 * author's role when the read was by authorities (absent for a view read through a Lens).
 */
export interface ConfigSource {
  from: "chain";
  place: PlaceRef;
  placeId: Hex;
  author: PrincipalId;
  role?: AuthorityRole;
  target: Hex;
}
/** A setting found on this device (the caller's `device` option): the place and the value as given. */
export interface DeviceSource {
  from: "device";
  place: PlaceRef;
  placeId: Hex;
  value: unknown;
}
/**
 * A block: an author's "none here, and don't use my parent's", a mask at the setting's position (a lone negative, or an
 * unbind of their own value), that ended the read. A release takes it back.
 */
export type ConfigBlock =
  | { from: "chain"; place: PlaceRef; placeId: Hex; author: PrincipalId; role?: AuthorityRole }
  | { from: "device"; place: PlaceRef; placeId: Hex };
/** The user's own published statement a read passed over (no `acceptPublished`): a value or a block. */
export type ConfigOffer = ConfigSource | Extract<ConfigBlock, { from: "chain" }>;
export type ConfigResult =
  | {
      kind: "efs.config";
      status: "PRESENT";
      key: string;
      found: ConfigSource | DeviceSource;
      /** The user's own published value or block the read passed over, nearest first in the walk (ask once). */
      offered?: ConfigOffer;
      basis: Basis;
      evidence: Evidence;
    }
  /**
   * Nothing to use (proven at the basis): no author states this setting at the place or above it, or `blocked`: one
   * said "none here, and don't use my parent's" before any value. The app's default applies. loadView with a Lens that
   * is the everyone token alone lists no author: nothing is read (no `basis`), and `reason` (NO_LISTED_AUTHORS) says
   * why.
   */
  | {
      kind: "efs.config";
      status: "ABSENT_PROVEN";
      key: string;
      blocked?: ConfigBlock;
      offered?: ConfigOffer;
      reason?: Reason;
      basis?: Basis;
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
type Walk = {
  found: ConfigSource | DeviceSource | null;
  blocked?: ConfigBlock;
  offered?: ConfigOffer;
};
/** @internal How a walk reads: its order, and for config the device values (by place id) and the published rule. */
type WalkOpts = {
  order: ReadOrder;
  device?: ReadonlyMap<Hex, DeviceSetting>;
  acceptPublished?: boolean;
};

/** @internal The walk on one endpoint at the basis: one headsAt per place, in one batch, then the cascade. */
async function walkAt(
  ctx: Ctx,
  s: Session,
  basis: Basis,
  authors: Authors,
  places: readonly { place: PlaceRef; id: Hex }[],
  key: Hex,
  wo: WalkOpts,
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
    if (h.value[3].some((x) => headState(Number(x.state)) === "UNRECOGNIZED"))
      return badReply("headsAt (a head state)");
    all.push(h.value[3]);
  }
  // The cascade over the grid all[place][column] (PM ruling A, 2026-12-08; Ideas.md "Settings inherit down a path",
  // rule 2: T-4's lone negative is the primitive). A config read's columns are FOLDER_ORDER (the device, then each
  // authority by role); a data read's are its Lens authors. The first cell that says something, in the read's order,
  // decides: a value sets the setting; a block ends the read with no value. UNSET and RELEASED say nothing. The user's
  // own published statement says nothing without `acceptPublished`: it is passed over and offered.
  type Col = { device: true } | { author: number };
  const cols: Col[] =
    roles === null
      ? principals.map((_, i) => ({ author: i }))
      : FOLDER_ORDER.flatMap((layer): Col[] => {
          if (layer === "device") return wo.device ? [{ device: true }] : [];
          const i = roles.indexOf(layer);
          return i < 0 ? [] : [{ author: i }];
        });
  const where = (k: number) => ({
    place: (places[k] as { place: PlaceRef }).place,
    placeId: (places[k] as { id: Hex }).id,
  });
  const who = (k: number, i: number) => ({
    from: "chain" as const,
    ...where(k),
    author: principals[i] as PrincipalId,
    ...(roles ? { role: roles[i] as AuthorityRole } : {}),
  });
  const head = (k: number, i: number) => (all[k] as readonly RawHead[])[i] as RawHead;
  const state = (k: number, i: number) => headState(Number(head(k, i).state));
  let offered: ConfigOffer | undefined;
  const withOffer = (w: Walk): Step<Walk> => ({ ok: true, value: offered ? { ...w, offered } : w });
  /** The cell's decision, or null when it says nothing (or is the user's published statement, not accepted). */
  const cell = (k: number, c: Col): Walk | null => {
    if ("device" in c) {
      const d = wo.device?.get((places[k] as { id: Hex }).id);
      if (!d) return null;
      return "block" in d
        ? { found: null, blocked: { from: "device", ...where(k) } }
        : { found: { from: "device", ...where(k), value: d.value } };
    }
    const i = c.author;
    const st = state(k, i);
    if (st !== "BOUND" && st !== "MASKED") return null;
    const w: Walk =
      st === "MASKED"
        ? { found: null, blocked: who(k, i) }
        : { found: { ...who(k, i), target: lower(head(k, i).target) } };
    if (roles?.[i] === "user" && !wo.acceptPublished) {
      offered ??= (w.found ?? w.blocked) as ConfigOffer;
      return null;
    }
    return w;
  };
  if (wo.order === "nearest") {
    for (let k = 0; k < all.length; k++)
      for (const c of cols) {
        const w = cell(k, c);
        if (w) return withOffer(w);
      }
  } else {
    for (const c of cols)
      for (let k = 0; k < all.length; k++) {
        const w = cell(k, c);
        if (w) return withOffer(w);
      }
  }
  return withOffer({ found: null });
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
  const { found, offered } = r.value;
  return found
    ? {
        kind: "efs.config",
        status: "PRESENT",
        key,
        found,
        ...(offered ? { offered } : {}),
        basis: r.basis,
        evidence: r.evidence,
      }
    : {
        kind: "efs.config",
        status: "ABSENT_PROVEN",
        key,
        ...(r.value.blocked ? { blocked: r.value.blocked } : {}),
        ...(offered ? { offered } : {}),
        basis: r.basis,
        evidence: r.evidence,
      };
}

const checkOrder = (o: unknown, what: string): ReadOrder => {
  const v = ((o ?? {}) as Record<string, unknown>)["order"];
  if (v === undefined) return "nearest"; // James 2026-12-08: nearest for every setting
  if (v !== "nearest" && v !== "author")
    throw misuse(
      `${what}: order is "nearest" (the nearer place first, the default) or "author" (the more trusted author first)`,
    );
  return v;
};
/** @internal The device values on the walk, by place id. MISUSE for a malformed one or two for one place. */
function deviceMap(
  efs: Efs,
  device: unknown,
  places: readonly { id: Hex }[],
  what: string,
): Map<Hex, DeviceSetting> | undefined {
  if (device === undefined) return undefined;
  if (!Array.isArray(device))
    throw misuse(`${what}: device is a list of { place, value } or { place, block: true }`);
  const on = new Set(places.map((p) => p.id));
  const out = new Map<Hex, DeviceSetting>();
  const seen = new Set<Hex>();
  for (const [i, d] of device.entries()) {
    const ok =
      d !== null &&
      typeof d === "object" &&
      "place" in d &&
      ("block" in d ? d.block === true && !("value" in d) : "value" in d && d.value !== undefined);
    if (!ok)
      throw misuse(`${what}: device[${i}] is { place, value } or { place, block: true }`, {
        index: i,
      });
    const id = placeRefId(efs, (d as DeviceSetting).place);
    if (seen.has(id)) throw misuse(`${what}: device names one place twice`, { index: i });
    seen.add(id);
    if (on.has(id)) out.set(id, d as DeviceSetting);
  }
  return out;
}
const checkAccept = (o: unknown, what: string): boolean => {
  const v = ((o ?? {}) as Record<string, unknown>)["acceptPublished"];
  if (v !== undefined && typeof v !== "boolean")
    throw misuse(`${what}: acceptPublished is a boolean`);
  return v === true;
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
 * One setting, cascading (James 2026-12-08, "config is local first"): at the place, the user's device value, then the
 * user's published value, then the OS maintainer's, then EFS defaults' (FOLDER_ORDER); then one place up, to the root
 * ("nearest", the default; `order: "author"` swaps the loops). The first statement found wins, with where it came from
 * (`found.from`, the place, the author and role), or a block ("none here, and don't use my parent's") ends the read.
 * The user's own published statement applies only with `acceptPublished`; without it, it is passed over and named in
 * `offered`. Never a Lens, never everyone. ABSENT_PROVEN: the app's default. A place that can't be read stops the
 * walk: UNKNOWN, never a higher place's value. At one block: the address probes, then one read per place.
 * MAINTAINER_KEY is read with `authorities.user` only (MISUSE otherwise).
 */
export async function loadConfig(
  efs: Efs,
  place: PlaceRef,
  key: string,
  o: ConfigOpts,
): Promise<ConfigResult> {
  checkKey(key, "loadConfig");
  refuseLens(o, "loadConfig");
  // A view's sources never reach settings: a ViewLens anywhere in the options is MISUSE, whatever it stands in for.
  for (const [name, v] of Object.entries((o ?? {}) as object))
    refuseViewLens(v, `loadConfig ${name}`);
  const checked = checkAuthorities((o as { authorities?: unknown } | undefined)?.authorities);
  if (key === MAINTAINER_KEY && checked.some((c) => c.role !== "user"))
    throw misuse(
      `loadConfig: ${MAINTAINER_KEY} is read from the device and the user only, never from the maintainer or EFS defaults`,
    );
  const order = checkOrder(o, "loadConfig");
  const acceptPublished = checkAccept(o, "loadConfig");
  const places = walkPlaces(efs, place);
  const device = deviceMap(efs, (o as { device?: unknown }).device, places, "loadConfig");
  const k = settingKeyId(key);
  const r = await atLatest(efs, o, async (ctx, s, basis) => {
    const authors = await authoritiesAt(ctx, s, basis, checked);
    return authors.ok
      ? walkAt(ctx, s, basis, authors.value, places, k, {
          order,
          ...(device ? { device } : {}),
          acceptPublished,
        })
      : authors;
  });
  return configResult(key, r);
}

/** loadView's options: the Lens to read the view through (normally lensAt's). Never authorities. */
export interface ViewOpts extends CallOpts {
  /** Which comes first, the nearer place or the more trusted author. Default "nearest" (James 2026-12-08). */
  order?: ReadOrder;
  lens: LensInput;
}

/**
 * @internal A Lens as walk authors: its listed authors, each once, at most 64. A view is config-like (a stranger's view
 * never applies), so the everyone token is skipped (PM ruling 1, 2026-12-11); null for a Lens that is the token alone
 * (no one to read). An empty list is MISUSE: no one, never everyone.
 */
function lensAuthors(efs: Efs, lens: LensInput, what: string): Authors | null {
  const s = splitLens(lensArg(efs, lens));
  if (s.authors.length === 0) {
    if (s.everyone) return null;
    throw misuse(`${what}: ${NO_AUTHORS}`);
  }
  checkLensSize(efs, s.authors.length, what);
  return { kind: "lens", principals: s.authors };
}

/**
 * A place's view (efs/view): data, so read through a Lens (normally `lensAt`'s), by the same walk as loadConfig
 * (the place and each place above it, each Lens author in order, in the caller's `order`). No roles. Everyone's views
 * are never read: the Lens's EVERYONE token is skipped, and a Lens that is the token alone is ABSENT_PROVEN with
 * reason NO_LISTED_AUTHORS, no request (the chain lists no PROPERTY authors either).
 */
export async function loadView(efs: Efs, place: PlaceRef, o: ViewOpts): Promise<ConfigResult> {
  const opts = (o ?? {}) as unknown as Record<string, unknown>;
  if (opts["authorities"] !== undefined)
    throw misuse(
      "loadView reads a view as data, through a Lens, never authorities (use loadConfig for config)",
    );
  if (opts["lens"] === undefined) throw misuse("loadView: pass { lens } (normally lensAt's)");
  refuseViewLens(opts["lens"], "loadView lens");
  const order = checkOrder(o, "loadView");
  const authors = lensAuthors(efs, o.lens, "loadView");
  const places = walkPlaces(efs, place);
  const k = settingKeyId(VIEW_KEY);
  if (authors === null) {
    // The token alone: no listed author has a view here, and nothing is read from everyone.
    const none: ConfigResult = {
      kind: "efs.config",
      status: "ABSENT_PROVEN",
      key: VIEW_KEY,
      reason: noListedAuthors("loadView"),
      evidence: { attempts: [], requests: 0 },
    };
    viewsRead.set(none, null);
    return none;
  }
  const r = configResult(
    VIEW_KEY,
    await atLatest(efs, o, (ctx, s, basis) => walkAt(ctx, s, basis, authors, places, k, { order })),
  );
  // The view's author and place as read, kept beside the result: applyViewSources takes them from here, never from
  // the object's fields, so a copy or an edit can't change who added the sources.
  viewsRead.set(
    r,
    r.status === "PRESENT" && r.found.from === "chain"
      ? { author: lower(r.found.author) as PrincipalId, place: copyPlace(r.found.place) }
      : null,
  );
  return r;
}

/** @internal Every result loadView returned: the view's author and place as read, or null when none was found. */
const viewsRead = new WeakMap<object, { author: PrincipalId; place: PlaceRef } | null>();
const copyPlace = (p: PlaceRef): PlaceRef =>
  p.kind === "address"
    ? { kind: "address", address: lower(p.address) as Address, words: [...p.words] }
    : { kind: "path", words: [...p.words] };

/**
 * Apply a view's sources to the explicit Lens (James 2026-12-08, PM D2): an explicit call, never inside a read. The
 * view is the object loadView returned (PRESENT): who added the sources and where come from it, not from the caller.
 * The sources are what the client read in the view (the client owns the view format until one is designed): addresses
 * or principal ids. MISUSE unless the view's author is in the explicit Lens; a ViewLens is not an explicit Lens (a
 * source never adds sources). The sources go after every explicit author, each once, none already explicit, and
 * before the explicit Lens's EVERYONE token when it names one; those the Lens has no room for (the deployment's
 * maxLensPrincipals, authors only) are named in `notAdded`. A view whose sources name the token is refused, not thrown
 * (`refused`, VIEW_NAMES_EVERYONE): a view names authors, and a stored view is data, so the page shows why and reads
 * under the explicit Lens. The ViewLens reads only at the view's place and below; Plain view uses `explicit`. Nothing here is stored.
 */
export function applyViewSources(
  efs: Efs,
  lens: LensInput,
  view: ConfigResult,
  sources: readonly (Address | PrincipalId)[],
): ViewLens {
  if (isViewLens(lens))
    throw misuse(
      "applyViewSources: pass the explicit Lens, not a ViewLens: a source never adds sources",
    );
  // PM 2026-12-08, the PM's reading of James's "the reader's EXPLICIT lens" (may be loosened later): a suggestion the
  // reader accepted is the sender's view, so its authors' views add no sources. The mark is on the SDK's own object: a
  // caller that copies its principals into a Lens of its own gets past this, and keeping it out is the caller's duty.
  if (isAcceptedSuggestion(lens))
    throw misuse(
      "applyViewSources: a suggested Lens (acceptSuggestedLens) is the sender's view, never the reader's explicit Lens: pass the reader's own Lens",
    );
  const read = view !== null && typeof view === "object" ? viewsRead.get(view) : undefined;
  if (read === undefined)
    throw misuse(
      "applyViewSources: pass the object loadView returned: who added the sources and where come from it",
    );
  if (read === null)
    throw misuse("applyViewSources: sources come from a view loadView found (status PRESENT)");
  const given = splitLens(lensArg(efs, lens));
  const explicit: LensEntry[] = given.everyone ? [...given.authors, EVERYONE] : given.authors;
  if (!given.authors.includes(read.author))
    throw misuse(
      "applyViewSources: the view's author is not in the explicit Lens; only an explicit author's view names sources",
    );
  if (!Array.isArray(sources))
    throw misuse("applyViewSources: sources is a list of addresses or principal ids");
  // A stored view naming everyone is refused as a view, never thrown: the page shows the reason and reads on under the
  // explicit Lens (PM 2026-12-11).
  if (sources.includes(EVERYONE as never))
    return {
      kind: "efs.viewLens",
      principals: explicit,
      explicit,
      added: [],
      refused: reason(
        "VIEW_NAMES_EVERYONE",
        "never",
        "this view names everyone as a source: a view names authors, and everyone is the reader's own choice, last in their Lens; the view is not applied",
      ),
      place: copyPlace(read.place),
    };
  const max = efs.deployment.limits.maxLensPrincipals;
  const principals: PrincipalId[] = [...given.authors];
  const added: ViewSource[] = [];
  const notAdded: PrincipalId[] = [];
  for (const p of resolveLens(sources, { principals: [] }, "sources").principals) {
    const q = lower(p as PrincipalId) as PrincipalId;
    if (principals.includes(q)) continue;
    if (principals.length >= max) {
      notAdded.push(q);
      continue;
    }
    principals.push(q);
    added.push({ principal: q, addedBy: read.author, place: copyPlace(read.place) });
  }
  return {
    kind: "efs.viewLens",
    // The sources before the token: everyone stays the last entry.
    principals: given.everyone ? [...principals, EVERYONE] : principals,
    explicit,
    added,
    ...(notAdded.length ? { notAdded } : {}),
    place: copyPlace(read.place),
  };
}

export interface LensAtOpts extends CallOpts {
  /** Who is reading: first in the Lens. Leave it out for a reader with no account. */
  reader?: Address | PrincipalId;
  /**
   * What follows the reader and the place's own entry (default: the client's default Lens). It may end with EVERYONE
   * ("ours first, then everyone"), kept last. An empty array is no base authors (no one, never everyone).
   */
  base?: LensInput;
  /** Whose efs/community setting counts (config: a fixed authority list, never a Lens). */
  authorities: ConfigAuthorities;
  /** The order of the community read. Default "nearest" (James 2026-12-08). */
  order?: ReadOrder;
  /** The user's efs/community values on this device (an address each), asked first at each place. */
  device?: readonly DeviceSetting[];
  /** Apply the user's own published community (default false: offered, as loadConfig does). */
  acceptPublished?: boolean;
}
/** What lensAt put after the reader: the place's community (with where it was set), or an address place's address. */
export type Spliced =
  | {
      from: "community";
      address: Address;
      principal: PrincipalId;
      source: ConfigSource | DeviceSource;
    }
  | { from: "address"; address: Address; principal: PrincipalId };
export type LensAtResult =
  | {
      kind: "efs.lensAt";
      status: "PRESENT";
      /** The effective Lens: the reader, then `spliced`, then the base, each principal once in its first place. */
      lens: Lens;
      spliced: Spliced | null;
      /** A community setting found first whose value is not an address: not used (a stranger never joins). */
      ignored?: ConfigSource | DeviceSource;
      /** A block ("none here, and don't use my parent's") that ended the community read: no community is spliced. */
      blocked?: ConfigBlock;
      /** The user's own published community the read passed over (no `acceptPublished`): ask once. */
      offered?: ConfigOffer;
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
  const acceptPublished = checkAccept(o, "lensAt");
  refuseViewLens(o.base, "lensAt base");
  const reader = o.reader === undefined ? undefined : whoOf(o.reader, "reader");
  const baseSplit = splitLens(lensArg(efs, o.base ?? "default"));
  const base = baseSplit.authors;
  if (base.length + (reader ? 1 : 0) + 1 > 64)
    throw misuse(
      "lensAt: the base leaves no room for the reader and the place's entry within 64 principals",
    );
  const places = walkPlaces(efs, place);
  const device = deviceMap(efs, (o as { device?: unknown }).device, places, "lensAt");
  const k = settingKeyId(COMMUNITY_KEY);
  const r = await atLatest(efs, o, async (ctx, s, basis) => {
    const rd = reader
      ? await resolveWho(ctx, s, basis, [reader])
      : { ok: true as const, value: [] };
    if (!rd.ok) return rd;
    let spliced: Spliced | null = null;
    let ignored: ConfigSource | DeviceSource | undefined;
    let blocked: ConfigBlock | undefined;
    let offered: ConfigOffer | undefined;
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
      const w = await walkAt(ctx, s, basis, authors.value, places, k, {
        order,
        ...(device ? { device } : {}),
        acceptPublished,
      });
      if (!w.ok) return w;
      const found = w.value.found;
      const address = !found
        ? null
        : found.from === "chain"
          ? addressWord(found.target)
          : typeof found.value === "string" && /^0x[0-9a-fA-F]{40}$/.test(found.value)
            ? (lower(found.value as Hex) as Address)
            : null;
      if (w.value.blocked) blocked = w.value.blocked;
      if (w.value.offered) offered = w.value.offered;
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
    const authors = [
      ...new Set([...rd.value, ...(spliced ? [spliced.principal] : []), ...base]),
    ] as PrincipalId[];
    const principals: LensEntry[] = baseSplit.everyone ? [...authors, EVERYONE] : authors;
    return {
      ok: true as const,
      value: { lens: { principals }, spliced, ignored, blocked, offered },
    };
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
    ...(r.value.offered ? { offered: r.value.offered } : {}),
    basis: r.basis,
    evidence: r.evidence,
  };
}
