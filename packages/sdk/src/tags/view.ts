// SPDX-License-Identifier: MIT
// A place's view config, read through the Lens (PM 2026-12-08; behind the shared-path model until James confirms it).
// Tag view, folder view and community view are one thing, decided by a config (efs-view/1, the client's format). A
// view is one author's PROPERTY statement (place, viewKey()) → the config: a file, or a record. Nobody owns a place,
// so nobody's view counts by right: the Lens decides, by the Lens law (as for labels): the first Lens author with a
// BOUND view there, unless an earlier one's MASKED "no view" stops the search. A community's vote is config data
// attested to the path by the community's own address (James 2026-12-08), so it counts where that address sits in
// the reader's Lens; nothing here names a poll or an owner. With no view in the Lens, the app's default applies.
//
// The answer names the config, never opens it: open the target as any file or record (openObject, openRevision); one
// that can't be read is the app's to show plainly. A failed read is UNKNOWN, never "no view".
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
import { checkWord, homeId, pathId, propertyKey, topicTypesOf } from "./topics.js";

/**
 * The property key text a place's view is stated under (`propertyKey(VIEW_KEY)`). The SDK's proposal, to line up with
 * the contracts note; until then it is not a protocol constant.
 */
export const VIEW_KEY = "efs/view";
/** The view's property key: `propertyKey(VIEW_KEY)`. */
export const viewKey = (): Hex => propertyKey(VIEW_KEY);

/**
 * A place's id: a root path's is its topic id (the word page, then topic/1 records), an address's is its home id.
 * The words must already be folded words the chain admits (MISUSE otherwise). An address path with words below it
 * has no id yet (whether a topic can sit under an address is the chain's question): MISUSE.
 */
export function placeRefId(efs: Efs, place: PlaceRef): Hex {
  if (place === null || typeof place !== "object" || !Array.isArray(place.words))
    throw misuse("a place is { kind: 'path', words } or { kind: 'address', address, words }");
  if (place.kind === "address") {
    if (place.words.length > 0)
      throw misuse(
        "an address path with words below it has no id yet: only the address itself (words: [])",
      );
    return homeId(place.address);
  }
  if (place.kind !== "path") throw misuse("a place is a path or an address path");
  if (place.words.length === 0) throw misuse("a path has at least one word");
  for (const [i, w] of place.words.entries()) {
    const c = checkWord(w);
    if (!c.ok) throw misuse(`word ${i} is not a folded word the chain admits (code ${c.code})`);
  }
  return pathId(topicTypesOf(efs.deployment), place.words);
}

export interface ViewOpts extends CallOpts {
  /** Whose views count, in order: the reader, then whom they follow (a community's address too). Default: the client's. */
  lens?: LensInput;
}
/** The view the Lens chose: who stated it and what it points at (a file subject or a record). */
export interface PlaceView {
  author: PrincipalId;
  target: Hex;
}
export type ViewResult =
  | { kind: "efs.view"; status: "PRESENT"; view: PlaceView; basis: Basis; evidence: Evidence }
  /**
   * No Lens author states a view here (proven at the basis): the app's default applies. `maskedBy` is set when a Lens
   * author's "no view" stopped the search before any view.
   */
  | {
      kind: "efs.view";
      status: "ABSENT_PROVEN";
      maskedBy?: PrincipalId;
      basis: Basis;
      evidence: Evidence;
    }
  | { kind: "efs.view"; status: "UNKNOWN"; reason: Reason; basis?: Basis; evidence: Evidence };

type RawHead = { state: number; target: Hex };

/** @internal The Lens law at one PROPERTY position, on one endpoint at the basis: one headsAt. */
async function viewAt(
  ctx: Ctx,
  s: Session,
  basis: Basis,
  principals: readonly PrincipalId[],
  place: Hex,
): Promise<Step<{ view: PlaceView } | { view: null; maskedBy?: PrincipalId }>> {
  const d = ctx.efs.deployment;
  const position = lower(positionKey(PURPOSES.property, place, viewKey()));
  ctx.requests += 1;
  const [out] = await callsIn(s, basis.blockHash, [
    callOf(d.readers.ledgerViews, ledgerViewsAbi, "headsAt", [
      d.ledger,
      principals as Hex[],
      position,
    ]),
  ]);
  const h = decoded<[number, unknown, number, readonly RawHead[]]>(ledgerViewsAbi, "headsAt", out);
  if (!h.ok) return h;
  const st = chainStatus(h.value[0]);
  if (st !== "PRESENT" && st !== "MASKED" && st !== "ABSENT_PROVEN")
    return {
      ok: false,
      retryElsewhere: true,
      reason: reason("RPC_ERROR", "transient", `headsAt reads ${st}`),
    };
  const heads = h.value[3];
  if (heads.length !== principals.length) return badReply("headsAt (one head per Lens author)");
  for (const [i, head] of heads.entries()) {
    const author = principals[i] as PrincipalId;
    const hs = headState(Number(head.state));
    if (hs === "MASKED") return { ok: true, value: { view: null, maskedBy: author } };
    if (hs === "BOUND")
      return { ok: true, value: { view: { author, target: lower(head.target) } } };
  }
  return { ok: true, value: { view: null } };
}

/**
 * A place's view config under a Lens: the first Lens author with a view at the place, unless an earlier one's "no
 * view" stops the search. ABSENT_PROVEN: the app's default. One read at one block.
 */
export async function readView(efs: Efs, place: PlaceRef, o: ViewOpts = {}): Promise<ViewResult> {
  const principals = uniquePrincipals(lensArg(efs, o.lens).principals);
  if (principals.length === 0) throw misuse("a Lens names at least one principal");
  if (principals.length > 64) throw misuse("a Lens names at most 64 principals");
  const id = placeRefId(efs, place);
  const pin = await efs.at("latest", o);
  if (pin.status !== "VERIFIED")
    return {
      kind: "efs.view",
      status: "UNKNOWN",
      reason: pin.status === "UNKNOWN" ? pin.reason : reason("NOT_VERIFIED_DEPLOYMENT", "never"),
      evidence: pin.evidence,
    };
  const basis = pin.basis;
  const ctx: Ctx = { efs, requests: 0 };
  const r = await onEndpoint(efs._internal.pool, (s) => viewAt(ctx, s, basis, principals, id), o);
  const evidence: Evidence = {
    attempts: [...pin.evidence.attempts, ...r.attempts],
    requests: ctx.requests,
  };
  if (!r.ok) return { kind: "efs.view", status: "UNKNOWN", reason: r.reason, basis, evidence };
  const v = r.value;
  if (v.view) return { kind: "efs.view", status: "PRESENT", view: v.view, basis, evidence };
  return {
    kind: "efs.view",
    status: "ABSENT_PROVEN",
    ...(v.maskedBy ? { maskedBy: v.maskedBy } : {}),
    basis,
    evidence,
  };
}
