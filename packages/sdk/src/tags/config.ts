// SPDX-License-Identifier: MIT
// Settings that cascade (James 2026-12-08, planning 7351a02 "settings load through two cascades"; behind the
// shared-path model until it is confirmed). A setting is one author's PROPERTY statement (place, propertyKey(key)) →
// the config: a file, or a record. The client looks on this device first; the chain part is here:
//   - by place: the place itself, then each place above it, deepest first (`/foo/bar/` reads bar, then foo);
//   - at each place, each Lens author in order;
//   - the first BOUND statement wins, and the answer says which place and which author it came from.
// A MASKED "no setting" hides the Lens authors after it at that place only; the walk goes on up (a mask is a statement
// about its position, not about what the place inherits). Each mask that hid something is listed.
//
// Nobody owns a place, so nobody's setting counts by right: a community's setting is stated by the community's own
// address and counts where that address sits in the reader's Lens (James 2026-12-08). The root has no id yet (an open
// question), so a walk ends at a path's first word, or at the address for an address place.
//
// One headsAt per place, all at one block in one batch. The answer names the config and never opens it: what a config
// names (a theme, images, a poll) must be read pinned to its author, or anyone attaching a file at a shared path could
// swap it. A failed read is UNKNOWN, never "not set".
import { type Basis, onEndpoint, type Session, type Step } from "../chain/pool.js";
import { type Efs, type LensInput, lensArg } from "../client.js";
import { type CallOpts, misuse, type Reason, reason } from "../core/errors.js";
import { type Hex, lower, type PrincipalId, uniquePrincipals } from "../core/hex.js";
import type { Ctx, Evidence } from "../files/bytes.js";
import { ledgerViewsAbi } from "../generated/abis.js";
import { PURPOSES } from "../generated/constants.js";
import type { PlaceRef } from "../names/links.js";
import { positionKey } from "../protocol/keys.js";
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

export interface ConfigOpts extends CallOpts {
  /** Whose settings count, in order: the reader, then whom they follow (a community's address too). Default: the client's. */
  lens?: LensInput;
}
/** Where a setting was found: the place and its id, the author who stated it, and what it points at. */
export interface ConfigSource {
  place: PlaceRef;
  placeId: Hex;
  author: PrincipalId;
  target: Hex;
}
/** A mask that hid the Lens authors after it at one place on the walk. */
export interface ConfigMask {
  place: PlaceRef;
  author: PrincipalId;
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
      const hs = headState(Number(head.state));
      if (hs === "MASKED") {
        // Hides only what follows it here; a mask by the last Lens author hides nothing.
        if (i < heads.length - 1) masked.push({ place, author });
        break;
      }
      if (hs === "BOUND")
        return {
          ok: true,
          value: { found: { place, placeId: id, author, target: lower(head.target) }, masked },
        };
    }
  }
  return { ok: true, value: { found: null, masked } };
}

/**
 * One setting under a Lens, cascading (James 2026-12-08): the place, then each place above it, and at each place
 * each Lens author in order; the first statement found wins, with where it came from. ABSENT_PROVEN: the app's
 * default. One read per place, at one block. The device layer is the client's: look there first.
 */
export async function loadConfig(
  efs: Efs,
  place: PlaceRef,
  key: string,
  o: ConfigOpts = {},
): Promise<ConfigResult> {
  if (typeof key !== "string" || key === "")
    throw misuse("loadConfig: a key is a non-empty string");
  const principals = uniquePrincipals(lensArg(efs, o.lens).principals);
  if (principals.length === 0) throw misuse("a Lens names at least one principal");
  if (principals.length > 64) throw misuse("a Lens names at most 64 principals");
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
    (s) => walkAt(ctx, s, basis, principals, places, propertyKey(key)),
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
