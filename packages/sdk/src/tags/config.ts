// SPDX-License-Identifier: MIT
// Settings that cascade (James 2026-12-08, planning 7351a02 and 366e175; behind the shared-path model until it is
// confirmed). A setting is one author's PROPERTY statement (place, propertyKey(key)) → the config: a file, or a
// record. The client looks on this device first; the chain part is here:
//   - by place: the place itself, then each place above it, deepest first (`/foo/bar/` reads bar, then foo);
//   - at each place, the authorities in their fixed order: the user, the OS maintainer, EFS defaults (any may be
//     absent). Never the Lens and never "everyone": "config is sensitive … data and config are different" (366e175);
//   - the first BOUND statement wins, and the answer says which place, which author and which role it came from.
// A MASKED "no setting" hides the authorities after it at that place only; the walk goes on up (a mask is a statement
// about its position, not about what the place inherits; "reset to default here" is an explicit value). Each mask
// that hid something is listed.
//
// readView is the one exception, held for James: whether a place's look is config (these authorities) or
// presentation data (through the Lens). It reads efs/view either way, by the same walk.
//
// The root has no id yet, so a walk ends at a path's first word, or at the address for an address place. One headsAt
// per place, all at one block in one batch. The answer names the config and never opens it: what a config names (a
// theme, images, a poll) must be read pinned to its author, or anyone attaching a file at a shared path could swap it.
// A failed read is UNKNOWN, never "not set".
import { type Basis, onEndpoint, type Session, type Step } from "../chain/pool.js";
import { type Efs, type LensInput, lensArg } from "../client.js";
import { type CallOpts, misuse, type Reason, reason } from "../core/errors.js";
import { type Address, type Hex, lower, type PrincipalId } from "../core/hex.js";
import type { Ctx, Evidence } from "../files/bytes.js";
import { ledgerViewsAbi } from "../generated/abis.js";
import { PURPOSES } from "../generated/constants.js";
import type { PlaceRef } from "../names/links.js";
import { keyPrincipal, positionKey } from "../protocol/keys.js";
import { chainStatus, headState } from "../protocol/status.js";
import { callsIn } from "./filenames.js";
import { badReply, callOf, decoded } from "./plan.js";
import { checkWord, homeId, pathIds, propertyKey, topicTypesOf } from "./topics.js";

/** A place's view config (efs-view/1): the SDK's proposed key text, until the contracts note lines up. */
export const VIEW_KEY = "efs/view";
/** A reader's lens list, saved to the chain to fill new devices: the SDK's proposed key text, as for VIEW_KEY. */
export const LENS_LIST_KEY = "efs/lenslist";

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
 * Lens or a list, so a Lens can't be passed by mistake. Each is an account address or a principal id; one principal
 * in two roles counts once, in its first.
 */
export interface ConfigAuthorities {
  user?: Address | PrincipalId;
  osMaintainer?: Address | PrincipalId;
  efsDefaults?: Address | PrincipalId;
}
export interface ConfigOpts extends CallOpts {
  /** Whose settings count: the fixed authority list. Never a Lens. */
  authorities: ConfigAuthorities;
}
/**
 * readView's options: exactly one of the two (held for James: is a place's view config or presentation data?).
 * `authorities` reads it as config; `lens` as data, in Lens order.
 */
export type ViewOpts = CallOpts &
  (
    | { authorities: ConfigAuthorities; lens?: undefined }
    | { lens: LensInput; authorities?: undefined }
  );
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
/** A mask that hid the authorities (or Lens authors) after it at one place on the walk. */
export interface ConfigMask {
  place: PlaceRef;
  author: PrincipalId;
  role?: AuthorityRole;
}
export type ConfigResult =
  | {
      kind: "efs.config";
      status: "PRESENT";
      key: string;
      found: ConfigSource;
      /** Masks met on the way, deepest first (each hid later Lens authors at its place). */
      masked: ConfigMask[];
      basis: Basis;
      evidence: Evidence;
    }
  /** No Lens author states this setting at the place or above it (proven at the basis): the app's default applies. */
  | {
      kind: "efs.config";
      status: "ABSENT_PROVEN";
      key: string;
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
type Walk = { found: ConfigSource | null; masked: ConfigMask[] };

/** @internal The walk on one endpoint at the basis: one headsAt per place, in one batch, then the cascade. */
async function walkAt(
  ctx: Ctx,
  s: Session,
  basis: Basis,
  principals: readonly PrincipalId[],
  roles: readonly AuthorityRole[] | null,
  places: readonly { place: PlaceRef; id: Hex }[],
  key: Hex,
): Promise<Step<Walk>> {
  const d = ctx.efs.deployment;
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
    if (h.value[3].length !== principals.length)
      return badReply("headsAt (one head per Lens author)");
    all.push(h.value[3]);
  }
  const masked: ConfigMask[] = [];
  for (const [k, heads] of all.entries()) {
    const { place, id } = places[k] as { place: PlaceRef; id: Hex };
    for (const [i, head] of heads.entries()) {
      const author = principals[i] as PrincipalId;
      const role = roles ? { role: roles[i] as AuthorityRole } : {};
      const hs = headState(Number(head.state));
      if (hs === "MASKED") {
        // Hides only what follows it here; a mask by the last authority hides nothing.
        if (i < heads.length - 1) masked.push({ place, author, ...role });
        break;
      }
      if (hs === "BOUND")
        return {
          ok: true,
          value: {
            found: { place, placeId: id, author, ...role, target: lower(head.target) },
            masked,
          },
        };
    }
  }
  return { ok: true, value: { found: null, masked } };
}

/** @internal An authority as a principal: an account address is its key principal; a principal id as it is. */
function principalOf(x: unknown, role: string): PrincipalId {
  if (typeof x === "string" && /^0x[0-9a-fA-F]{40}$/.test(x)) return keyPrincipal(x as Address);
  if (typeof x === "string" && /^0x[0-9a-fA-F]{64}$/.test(x)) return lower(x as Hex) as PrincipalId;
  throw misuse(`authorities.${role} is an account address or a principal id`);
}

/** @internal The authorities checked: principals and their roles in the fixed order, each principal once. */
function checkAuthorities(o: unknown): { principals: PrincipalId[]; roles: AuthorityRole[] } {
  const opts = (o ?? {}) as Record<string, unknown>;
  if ("lens" in opts && opts["lens"] !== undefined)
    throw misuse("loadConfig reads a fixed authority list, never a Lens: config is not data");
  const a = opts["authorities"];
  if (a === undefined)
    throw misuse("loadConfig: pass { authorities: { user, osMaintainer, efsDefaults } }");
  if (a === null || typeof a !== "object" || Array.isArray(a) || "principals" in a)
    throw misuse(
      "loadConfig reads a fixed authority list ({ user, osMaintainer, efsDefaults }), never a Lens or a list",
    );
  for (const k of Object.keys(a))
    if (!(AUTHORITY_ROLES as readonly string[]).includes(k))
      throw misuse(
        `authorities.${k} is not a role: config is read from the user, the OS maintainer and EFS defaults only, never everyone`,
      );
  const principals: PrincipalId[] = [];
  const roles: AuthorityRole[] = [];
  for (const role of AUTHORITY_ROLES) {
    const v = (a as Record<string, unknown>)[role];
    if (v === undefined) continue;
    const p = principalOf(v, role);
    if (principals.includes(p)) continue;
    principals.push(p);
    roles.push(role);
  }
  if (principals.length === 0)
    throw misuse("authorities: at least one of user, osMaintainer, efsDefaults");
  return { principals, roles };
}

/** @internal The walk, read at one block: the place up to its top, each given author in order at each place. */
async function readSetting(
  efs: Efs,
  place: PlaceRef,
  key: string,
  principals: readonly PrincipalId[],
  roles: readonly AuthorityRole[] | null,
  o: CallOpts,
): Promise<ConfigResult> {
  const places = placesUp(place).map((p) => ({ place: p, id: placeRefId(efs, p) }));
  const pin = await efs.at("latest", o);
  if (pin.status !== "VERIFIED")
    return {
      kind: "efs.config",
      status: "UNKNOWN",
      key,
      reason: pin.status === "UNKNOWN" ? pin.reason : reason("NOT_VERIFIED_DEPLOYMENT", "never"),
      evidence: pin.evidence,
    };
  const basis = pin.basis;
  const ctx: Ctx = { efs, requests: 0 };
  const r = await onEndpoint(
    efs._internal.pool,
    (s) => walkAt(ctx, s, basis, principals, roles, places, propertyKey(key)),
    o,
  );
  const evidence: Evidence = {
    attempts: [...pin.evidence.attempts, ...r.attempts],
    requests: ctx.requests,
  };
  if (!r.ok)
    return { kind: "efs.config", status: "UNKNOWN", key, reason: r.reason, basis, evidence };
  const { found, masked } = r.value;
  return found
    ? { kind: "efs.config", status: "PRESENT", key, found, masked, basis, evidence }
    : { kind: "efs.config", status: "ABSENT_PROVEN", key, masked, basis, evidence };
}

/**
 * One setting, cascading (James 2026-12-08): the place, then each place above it, and at each place the authorities
 * in order (the user, the OS maintainer, EFS defaults); the first statement found wins, with where it came from and
 * whose role. Never a Lens, never everyone. ABSENT_PROVEN: the app's default. One read per place, at one block. The
 * device layer is the client's: look there first.
 */
export async function loadConfig(
  efs: Efs,
  place: PlaceRef,
  key: string,
  o: ConfigOpts,
): Promise<ConfigResult> {
  if (typeof key !== "string" || key === "")
    throw misuse("loadConfig: a key is a non-empty string");
  const { principals, roles } = checkAuthorities(o);
  return readSetting(efs, place, key, principals, roles, o);
}

/**
 * A place's view (efs/view), cascading like loadConfig, read either way until James rules whether a view is config
 * or presentation data: `{ authorities }` is loadConfig's read (with roles), `{ lens }` the same walk with the Lens's
 * authors in Lens order (no roles). Exactly one of the two.
 */
export async function readView(efs: Efs, place: PlaceRef, o: ViewOpts): Promise<ConfigResult> {
  const opts = (o ?? {}) as unknown as Record<string, unknown>;
  const byLens = opts["lens"] !== undefined;
  if (byLens === (opts["authorities"] !== undefined))
    throw misuse("readView: pass exactly one of lens or authorities");
  if (!byLens) return loadConfig(efs, place, VIEW_KEY, o as ConfigOpts);
  const principals = [
    ...new Set(lensArg(efs, o.lens).principals.map((p) => lower(p))),
  ] as PrincipalId[];
  if (principals.length === 0) throw misuse("a Lens names at least one principal");
  if (principals.length > 64) throw misuse("a Lens names at most 64 principals");
  return readSetting(efs, place, VIEW_KEY, principals, null, o);
}
