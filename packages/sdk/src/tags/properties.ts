// SPDX-License-Identifier: MIT
// Properties (James 2026-12-10: "properties are core in v2; a node's display name is a property"). A property is one
// author's PROPERTY statement (subject, propertyKey(key)) → a value: a record (a text/1 record for a short text), a
// file subject or an address (contracts EfsTopics.property; FilesFinalValidator does not judge PROPERTY: any subject,
// any value that exists or an address). The subject is any node: a place (a topic, by its words or id), a home (an
// address), a file (its subject), a folder (its directory record) or a revision (its record).
//
// Reads, under a Lens, the law labels and settings read by (LensReader's MASK_BEATS_FALLTHROUGH): the first Lens
// author who has spoken at the position decides. A yes (BOUND) is the value; a "no value here" (MASKED: a lone
// negative, or an unbind of one's own value) ends the read with no value and names who said it; a release says
// nothing and the next author is asked. A record value is read back and checked against its id (Type and body); a
// text/1 record of an admitted text reads as its text. A failed read is UNKNOWN, never "no value".
//   - propertyOf: one key on one subject (one headsAt, then the value's record).
//   - propertiesAt: a subject's keys and values, a page at a time: positionsAt over (PROPERTY, subject), which walks
//     each Lens author's own list of the positions they stated at (the index's scope lists, kept for every purpose).
//     The chain stores a key's hash, never its text: a row names its key only when the caller's `keys` (or `langs`,
//     for labels, or the settings keys) hash to it.
//   - propertyAuthors ("who else set this key", every author): no chain list exists for PROPERTY (the index keeps
//     position-authors for TAG and FOLDER only), so it answers UNSUPPORTED on every deployment of this release.
// The key (keyform.ts, PM ruling 2026-12-10): three lanes, a named key (the authoring profile, then hashed), exact key
// bytes (hashed as given) and an exact role id (used as given); every function here takes all three, so a binding
// written under any spelling can be read, released, replaced and checked.
import type { CallRequest } from "../chain/basis.js";
import { type Basis, onEndpoint, type Session, type Step } from "../chain/pool.js";
import type { RpcOutcome } from "../chain/rpc.js";
import {
  checkLensSize,
  type Efs,
  type LensInput,
  lensArg,
  NO_AUTHORS,
  noListedAuthors,
  splitLens,
} from "../client.js";
import { readRecords } from "../content/records.js";
import { type CallOpts, misuse, type Reason, reason } from "../core/errors.js";
import { type Address, bytesToHex, type Hex, lower, type PrincipalId } from "../core/hex.js";
import { utf8Encode } from "../core/platform.js";
import type { Ctx, Evidence } from "../files/bytes.js";
import { selectionAgrees } from "../files/folders.js";
import { ledgerViewsAbi } from "../generated/abis.js";
import { FILES, PURPOSES } from "../generated/constants.js";
import { foldReady } from "../names/fold.js";
import type { FoldStep } from "../names/links.js";
import { decodeScalars } from "../names/name.js";
import { positionKey } from "../protocol/keys.js";
import { chainStatus, headState } from "../protocol/status.js";
import { callsIn } from "./filenames.js";
import {
  COMMUNITY_KEY,
  keyText,
  LENS_LIST_KEY,
  MAINTAINER_KEY,
  type PropertyKeyInput,
  propertyKeyReady,
  type ResolvedPropertyKey,
  resolvePropertyKey,
  VIEW_KEY,
} from "./keyform.js";
import { badReply, callOf, decoded, type TagPlace, type TagTarget, thingOf } from "./plan.js";
import { type PositionsCoverage, type PositionsCursor, positionsAt } from "./positions.js";
import { placeId } from "./read.js";
import { checkText, labelKey, labelLang, topicTypesOf } from "./topics.js";

/**
 * What a property is about: a topic by its words (registered as needed by a write) or a home, or any existing record
 * or created subject: a file, a revision, a folder or a topic by id. An address target is its home.
 */
export type PropertySubject = TagPlace | TagTarget;
/** A value to state: a short text (published as a text/1 record in the same save), or any record, file or address. */
export type PropertyValue = { kind: "text"; text: string } | TagTarget;
/** A value as read: the target's kind decides it; a record is read back and checked against its id. */
export type PropertyValueRead =
  /** A text/1 record of an admitted text. */
  | { kind: "text"; text: string; record: Hex }
  /** Any other record (its Type as read back). */
  | { kind: "record"; record: Hex; typeId: Hex }
  /** A created subject (a file). */
  | { kind: "file"; subject: Hex }
  | { kind: "address"; address: Address };

/**
 * @internal planProperty's own key rule: the key resolved in its lane. It refuses (MISUSE) a settings key (its role
 * id, in any lane), pointing to planSetting, and a named `label:` key, pointing to planLabel (which checks its value
 * is a text; the exact lanes may write a label's role on purpose: a label reader judges the value, never the
 * spelling).
 */
export function checkPlannedKey(key: PropertyKeyInput): ResolvedPropertyKey {
  const k = resolvePropertyKey(key, "planProperty: the key");
  if (k.reserved)
    throw misuse(`planProperty: ${keyText(k)} is a settings key; write it with planSetting`);
  if (k.lane === "named" && k.name.startsWith("label:"))
    throw misuse("planProperty: a label: key is a label; write it with planLabel");
  return k;
}

/** @internal A subject that is not a place: a record or created subject, with what proves it exists. */
export type ThingSubject = {
  kind: "thing";
  ref: Exclude<TagTarget, { kind: "address" }>;
  thing: Hex;
  proof: "subject" | "record";
};
/**
 * @internal A PropertySubject as a write takes it: a place (words or a home; an address target is its home), or a
 * thing (a record or created subject, proven to exist by the write's own read).
 */
export function subjectOf(s: PropertySubject): TagPlace | ThingSubject {
  if (Array.isArray(s)) return s as readonly string[];
  const k = (s as { kind?: unknown } | null)?.kind;
  if (k === "home") return s as TagPlace;
  if (k === "address") return { kind: "home", address: (s as { address: Address }).address };
  if (k === "file" || k === "revision" || k === "record" || k === "folder" || k === "topic") {
    const t = thingOf(s as TagTarget, "the subject");
    return {
      kind: "thing",
      ref: s as ThingSubject["ref"],
      thing: t.thing,
      proof: t.proof as "subject" | "record",
    };
  }
  throw misuse(
    "a property's subject is a list of words, a home, or a file, revision, record, folder, topic or address",
  );
}
/** @internal The subject's id as a read takes it (words folded by `fold`, as labelOf reads a place). */
export function subjectIdOf(efs: Efs, s: PropertySubject, fold?: FoldStep): Hex {
  const k = Array.isArray(s) ? "words" : (s as { kind?: unknown } | null)?.kind;
  if (k === "words" || k === "home" || k === "topic")
    return lower(placeId(efs, s as Parameters<typeof placeId>[1], fold).id);
  return lower(thingOf(s as TagTarget, "the subject").thing);
}

/**
 * The Lens's listed authors: properties are never read from everyone (PM 2026-12-11; the chain keeps no all-authors
 * list of them either), so the token is skipped (PM ruling 1). An empty array: the token alone, nothing to read.
 */
const lensOf = (efs: Efs, lens: LensInput | undefined, what: string): PrincipalId[] => {
  const s = splitLens(lensArg(efs, lens));
  if (s.authors.length === 0 && !s.everyone) throw misuse(`${what}: ${NO_AUTHORS}`);
  checkLensSize(efs, s.authors.length, what);
  return s.authors;
};

// ---- the shared read (labelsAt reads through it)

/** @internal One value a Lens author states: who, the stated word, and the value it reads as. */
export type Stated = { author: PrincipalId; target: Hex; value: PropertyValueRead };
/** @internal A stated word to read back: its author, the word and its target kind. */
export type Candidate = { author: PrincipalId; target: Hex; kind: number };
/** @internal An address word (a left-padded address), or null. */
const addressWord = (w: Hex): Address | null =>
  /^0x0{24}[0-9a-f]{40}$/.test(w) && !/^0x0{64}$/.test(w) ? (`0x${w.slice(26)}` as Address) : null;

/** @internal One Lens author's head at a cell, as headsAt reads it: a yes (its target), a "no value here", or nothing. */
export type AuthorHead =
  | { state: "BOUND"; author: PrincipalId; target: Hex; kind: number }
  | { state: "MASKED"; author: PrincipalId }
  | { state: "NONE" };

/**
 * @internal Every Lens author's head at each cell, on one endpoint at the basis: one headsAt per (subject, key), its
 * status and selection checked against the Lens law, every BOUND head checked to name a target the chain admits.
 */
export async function headsOf(
  ctx: Ctx,
  s: Session,
  basis: Basis,
  principals: readonly PrincipalId[],
  cells: readonly { subject: Hex; key: Hex }[],
): Promise<Step<AuthorHead[][]>> {
  ctx.requests += cells.length;
  const outs = await callsIn(
    s,
    basis,
    cells.map((c) => headsCall(ctx.efs, principals, c)),
  );
  const out: AuthorHead[][] = [];
  for (const o of outs) {
    const heads = headsFrom(principals, o);
    if (!heads.ok) return heads;
    out.push(heads.value);
  }
  return { ok: true, value: out };
}
/** @internal The headsAt call for one cell. */
export const headsCall = (
  efs: Efs,
  principals: readonly PrincipalId[],
  c: { subject: Hex; key: Hex },
): CallRequest =>
  callOf(efs.deployment.readers.ledgerViews, ledgerViewsAbi, "headsAt", [
    efs.deployment.ledger,
    principals as Hex[],
    lower(positionKey(PURPOSES.property, c.subject, c.key)),
  ]);
/** @internal One cell's headsAt reply, checked: each Lens author's head. */
export function headsFrom(
  principals: readonly PrincipalId[],
  o: RpcOutcome | undefined,
): Step<AuthorHead[]> {
  type RawHead = { state: number; target: Hex; targetKind: number };
  const h = decoded<[number, unknown, number, readonly RawHead[]]>(ledgerViewsAbi, "headsAt", o);
  if (!h.ok) return h;
  const st = chainStatus(h.value[0]);
  if (st !== "PRESENT" && st !== "MASKED" && st !== "ABSENT_PROVEN")
    return {
      ok: false,
      retryElsewhere: true,
      reason: reason("RPC_ERROR", "transient", `headsAt reads ${st}`),
    };
  const all = h.value[3];
  if (all.length !== principals.length) return badReply("headsAt (one head per Lens author)");
  // The reply's own status and selection must be what the Lens law gives for its heads.
  const states = all.map((x) => headState(Number(x.state)));
  if (!selectionAgrees(st, Number(h.value[2]), states)) return badReply("headsAt (its selection)");
  const heads: AuthorHead[] = [];
  for (const [i, head] of all.entries()) {
    const hs = states[i];
    const author = principals[i] as PrincipalId;
    if (hs === "UNRECOGNIZED") return badReply("headsAt (a head state outside the law)");
    if (hs === "MASKED") {
      heads.push({ state: "MASKED", author });
      continue;
    }
    if (hs !== "BOUND") {
      heads.push({ state: "NONE" });
      continue;
    }
    const target = lower(head.target);
    const kind = Number(head.targetKind);
    // The kernel binds only to something that exists: a nonzero word of a known kind, an address that is one.
    if (
      /^0x0{64}$/.test(target) ||
      (kind !== FILES.targetKind.RECORD &&
        kind !== FILES.targetKind.SUBJECT &&
        kind !== FILES.targetKind.ADDRESS) ||
      (kind === FILES.targetKind.ADDRESS && !addressWord(target))
    )
      return badReply("headsAt (a yes with no target the chain admits)");
    heads.push({ state: "BOUND", author, target, kind });
  }
  return { ok: true, value: heads };
}

/** @internal What a verified record reads as: a text when it is a text/1 record of an admitted text. */
export function recordValue(
  textType: Hex,
  id: Hex,
  typeId: Hex,
  body: Uint8Array,
): PropertyValueRead {
  const text =
    lower(typeId) === textType && checkText(body).ok ? (decodeScalars(body)?.text ?? null) : null;
  return text !== null
    ? { kind: "text", text, record: id }
    : { kind: "record", record: id, typeId: lower(typeId) };
}
/** @internal What a stated word reads as with no read of its own: a file or an address; undefined for a record. */
export const plainValue = (c: { target: Hex; kind: number }): PropertyValueRead | undefined =>
  c.kind === FILES.targetKind.SUBJECT
    ? { kind: "file", subject: c.target }
    : c.kind === FILES.targetKind.ADDRESS
      ? { kind: "address", address: addressWord(c.target) as Address }
      : undefined;

/**
 * @internal What each stated word reads as: a record read back (Type and body checked against its id), a file, an
 * address. A record that is a text/1 record of an admitted text reads as its text.
 */
export async function readValues(
  ctx: Ctx,
  s: Session,
  basis: Basis,
  stated: readonly Candidate[],
): Promise<Step<Stated[]>> {
  const d = ctx.efs.deployment;
  const textType = lower(topicTypesOf(d).text);
  const records = new Map<Hex, PropertyValueRead>(); // record id → its value, checked against the id
  const want = [
    ...new Set(stated.filter((c) => c.kind === FILES.targetKind.RECORD).map((c) => c.target)),
  ];
  if (want.length) {
    ctx.requests += want.length;
    // Each record's Type and body, hash-checked against its id (readRecords fails over on a body that doesn't hash):
    // only a verified record that isn't an admitted text reads as a record, never a forged one.
    const got = await readRecords(s, d, basis.blockHash, want, ctx.efs._internal.cache.records);
    if (!got.ok) return got;
    for (const [k, id] of want.entries()) {
      const rec = got.value[k];
      // The kernel admits a BIND only to an existing record: anything but PRESENT is a reply to refuse.
      if (rec?.status !== "PRESENT" || !rec.body)
        return {
          ok: false,
          retryElsewhere: true,
          reason: reason("RPC_ERROR", "transient", "a property names no record"),
        };
      records.set(id, recordValue(textType, id, rec.typeId, rec.body));
    }
  }
  const found: Stated[] = [];
  for (const c of stated) {
    const value = plainValue(c) ?? records.get(c.target);
    if (!value) return badReply("property records (a value not read)");
    found.push({ author: c.author, target: c.target, value });
  }
  return { ok: true, value: found };
}

/**
 * @internal Each cell's value under the Lens, on one endpoint at the basis: one headsAt per (subject, key), then the
 * winners' records. A cell's winner is the chain's (LensReader.resolve's): its first Lens author whose head is a yes
 * (BOUND), unless an earlier one's "no value here" (MASKED) comes first, which `blocked` names. The winner's value is
 * whatever it is (a caller that wants a kind judges it, never skips to a later author). A record value is read with
 * its Type and body checked against its id; a reply that contradicts the chain's law is the endpoint's fault.
 */
export async function valuesAt(
  ctx: Ctx,
  s: Session,
  basis: Basis,
  principals: readonly PrincipalId[],
  cells: readonly { subject: Hex; key: Hex }[],
): Promise<Step<{ found: (Stated | null)[]; blocked: (PrincipalId | null)[] }>> {
  const h = await headsOf(ctx, s, basis, principals, cells);
  if (!h.ok) return h;
  const winners: (Candidate | null)[] = [];
  const blocked: (PrincipalId | null)[] = [];
  for (const heads of h.value) {
    let winner: Candidate | null = null;
    let masked: PrincipalId | null = null;
    for (const x of heads) {
      if (x.state === "MASKED") {
        masked = x.author;
        break;
      }
      if (x.state === "BOUND") {
        winner = { author: x.author, target: x.target, kind: x.kind };
        break;
      }
    }
    winners.push(winner);
    blocked.push(winner ? null : masked);
  }
  const v = await readValues(
    ctx,
    s,
    basis,
    winners.filter((c): c is Candidate => !!c),
  );
  if (!v.ok) return v;
  let k = 0;
  const found = winners.map((c) => (c ? (v.value[k++] as Stated) : null));
  return { ok: true, value: { found, blocked } };
}

/** @internal One Lens author who has spoken at a cell: a yes (its value read back) or a "no value here". */
export type Spoken =
  | { author: PrincipalId; said: "yes"; stated: Stated }
  | { author: PrincipalId; said: "no" };

/**
 * @internal Every Lens author who has spoken at each cell, in Lens order, on one endpoint at the basis: each yes with
 * its value read back, each "no value here" as said. No author decides for another here: the chain's
 * EfsProperties.anyOf (LensReader.resolveNoTiebreak), which displayName reads; a reader that passes an author over
 * (displayName's "not this", a value of another kind) sees every later one.
 */
export async function spokenAt(
  ctx: Ctx,
  s: Session,
  basis: Basis,
  principals: readonly PrincipalId[],
  cells: readonly { subject: Hex; key: Hex }[],
): Promise<Step<Spoken[][]>> {
  const h = await headsOf(ctx, s, basis, principals, cells);
  if (!h.ok) return h;
  const yes: Candidate[] = [];
  for (const heads of h.value)
    for (const x of heads)
      if (x.state === "BOUND") yes.push({ author: x.author, target: x.target, kind: x.kind });
  const v = await readValues(ctx, s, basis, yes);
  if (!v.ok) return v;
  let k = 0;
  return {
    ok: true,
    value: h.value.map((heads) =>
      heads.flatMap((x): Spoken[] =>
        x.state === "BOUND"
          ? [{ author: x.author, said: "yes", stated: v.value[k++] as Stated }]
          : x.state === "MASKED"
            ? [{ author: x.author, said: "no" }]
            : [],
      ),
    ),
  };
}

// ---- propertyOf

export interface PropertyOpts extends CallOpts {
  /** Whose statements count, in order (default: the client's default Lens). */
  lens?: LensInput;
  /** Folds a subject's typed words (default foldWord, as labelOf reads a place). */
  fold?: FoldStep;
}
/** A property the Lens decided: the key, who stated it, the stated word and the value it reads as. */
export interface PropertyFound {
  /** The key as asked, resolved in its lane (a named key in its canonical form: `Color` asked is `color` read). */
  key: ResolvedPropertyKey;
  keyId: Hex;
  author: PrincipalId;
  target: Hex;
  value: PropertyValueRead;
}
export type PropertyResult =
  | {
      kind: "efs.property";
      status: "PRESENT";
      subject: Hex;
      property: PropertyFound;
      basis: Basis;
      evidence: Evidence;
    }
  /**
   * No Lens author states a value (proven at the basis). `blockedBy`: the Lens author whose "no value here" (MASKED)
   * decided it, ahead of any author's value. A Lens that is the everyone token alone lists no author: nothing is read
   * (no `basis`), and `reason` (NO_LISTED_AUTHORS) says why.
   */
  | {
      kind: "efs.property";
      status: "ABSENT_PROVEN";
      subject: Hex;
      keyId: Hex;
      blockedBy?: PrincipalId;
      reason?: Reason;
      basis?: Basis;
      evidence: Evidence;
    }
  | {
      kind: "efs.property";
      status: "UNKNOWN";
      subject: Hex;
      reason: Reason;
      basis?: Basis;
      evidence: Evidence;
    };

/**
 * One property of a subject under a Lens: the first Lens author who has spoken at (subject, key) decides; a yes is
 * the value, a "no value here" (MASKED) is ABSENT_PROVEN with `blockedBy`. Contract twin: LensReader.resolve at
 * positionKey(PROPERTY, subject, propertyKey(key)) (and resolveRecord for a text).
 */
export async function propertyOf(
  efs: Efs,
  subject: PropertySubject,
  key: PropertyKeyInput,
  o: PropertyOpts = {},
): Promise<PropertyResult> {
  {
    const ready = propertyKeyReady(key);
    if (ready) await ready;
  }
  {
    const ready = foldReady(o.fold, subject);
    if (ready) await ready;
  }
  const form = resolvePropertyKey(key, "propertyOf: the key");
  const keyId = form.id;
  const principals = lensOf(efs, o.lens, "propertyOf");
  const id = subjectIdOf(efs, subject, o.fold);
  if (principals.length === 0)
    return {
      kind: "efs.property",
      status: "ABSENT_PROVEN",
      subject: id,
      keyId,
      reason: noListedAuthors("propertyOf"),
      evidence: { attempts: [], requests: 0 },
    };
  const pin = await efs.at("latest", o);
  if (pin.status !== "VERIFIED")
    return {
      kind: "efs.property",
      status: "UNKNOWN",
      subject: id,
      reason: pin.status === "UNKNOWN" ? pin.reason : reason("NOT_VERIFIED_DEPLOYMENT", "never"),
      evidence: pin.evidence,
    };
  const basis = pin.basis;
  const ctx: Ctx = { efs, requests: 0 };
  const r = await onEndpoint(
    efs._internal.pool,
    (s) => valuesAt(ctx, s, basis, principals, [{ subject: id, key: keyId }]),
    o,
  );
  const evidence: Evidence = {
    attempts: [...pin.evidence.attempts, ...r.attempts],
    requests: ctx.requests,
  };
  if (!r.ok)
    return {
      kind: "efs.property",
      status: "UNKNOWN",
      subject: id,
      reason: r.reason,
      basis,
      evidence,
    };
  const f = r.value.found[0];
  if (f)
    return {
      kind: "efs.property",
      status: "PRESENT",
      subject: id,
      property: { key: form, keyId, author: f.author, target: f.target, value: f.value },
      basis,
      evidence,
    };
  const blockedBy = r.value.blocked[0];
  return {
    kind: "efs.property",
    status: "ABSENT_PROVEN",
    subject: id,
    keyId,
    ...(blockedBy ? { blockedBy } : {}),
    basis,
    evidence,
  };
}

// ---- propertiesAt

export interface PropertiesAtOpts extends CallOpts {
  /** Whose statements count, in order (default: the client's default Lens). */
  lens?: LensInput;
  fold?: FoldStep;
  /**
   * Keys to name rows by, in any lane (MISUSE for one that resolves to nothing). The chain stores a role id only: a
   * row whose id none of these (nor `langs`, nor the settings keys) gives, or that only a role id names, is an
   * unknown key (`keyId`, `unknown: true`): never dropped and never guessed.
   */
  keys?: readonly PropertyKeyInput[];
  /** Label languages to name rows by (labelKey: the tag's ASCII A–Z lowercased, as EfsTopics.labelKey). */
  langs?: readonly string[];
  /** Rows wanted on this page (default 50). */
  rows?: number;
  /** List entries this page may read at most (positionsAt's default). */
  entries?: number;
  cursor?: PositionsCursor;
}
/** One key of the subject and its value, decided by the Lens author `author`. */
export interface PropertyRow {
  keyId: Hex;
  /** The key's canonical name, when `keys` (a named key), `langs` or the settings keys give its role id. */
  key?: string;
  /** The key's exact bytes, when known (a named key's, a settings key's, a label's, or `keys`' exact bytes). */
  keyBytes?: Hex;
  /**
   * The SDK can't name this role (no named key or exact bytes it was given hash to it): another writer's spelling,
   * a key the caller did not name. The row is kept, by `keyId` alone; never dropped, never guessed.
   */
  unknown?: true;
  /** For a label key named by `langs`: its language. */
  lang?: string;
  author: PrincipalId;
  /** The author's place in the Lens (0 = first). */
  lensIndex: number;
  target: Hex;
  value: PropertyValueRead;
  revision: bigint;
  admission: bigint;
}
export type PropertiesPage =
  | {
      kind: "efs.propertiesPage";
      status: "PRESENT";
      subject: Hex;
      rows: readonly PropertyRow[];
      /** True only when the listing ended. A short or empty page with `finished: false` means "read on with `next`". */
      finished: boolean;
      next?: PositionsCursor;
      coverage: PositionsCoverage;
      /** Set when the Lens is the everyone token alone (NO_LISTED_AUTHORS): nothing was read, no `basis`. */
      reason?: Reason;
      basis?: Basis;
      evidence: Evidence;
    }
  | {
      kind: "efs.propertiesPage";
      /** Nothing decided: never "no properties". BASIS_STALE (after-replan): read again from the start. */
      status: "UNKNOWN";
      subject: Hex;
      reason: Reason;
      basis?: Basis;
      evidence: Evidence;
    };

/**
 * A page of a subject's properties under a Lens: every key a Lens author states a value for, once, under the author
 * who decides it (an earlier author's "no value here" hides it), with the value read back. The page laws are
 * positionsAt's. Contract twin: LensReader.list(principals, PROPERTY, subject, …), then one record read per value.
 */
export async function propertiesAt(
  efs: Efs,
  subject: PropertySubject,
  o: PropertiesAtOpts = {},
): Promise<PropertiesPage> {
  {
    const ready = foldReady(o.fold, subject);
    if (ready) await ready;
  }
  {
    const ready = propertyKeyReady(o.keys);
    if (ready) await ready;
  }
  const id = subjectIdOf(efs, subject, o.fold);
  const principals = lensOf(efs, o.lens, "propertiesAt");
  // What the SDK can name: a canonical name and its bytes, or exact bytes alone. A role id names nothing.
  const names = new Map<Hex, { key?: string; keyBytes: Hex; lang?: string }>();
  for (const k of [VIEW_KEY, LENS_LIST_KEY, COMMUNITY_KEY, MAINTAINER_KEY]) {
    const f = resolvePropertyKey(k);
    if (f.lane === "named") names.set(f.id, { key: f.name, keyBytes: f.bytes });
  }
  if (o.keys !== undefined && !Array.isArray(o.keys))
    throw misuse("propertiesAt: keys is a list of keys");
  for (const k of o.keys ?? []) {
    const f = resolvePropertyKey(k, "propertiesAt: a key");
    if (f.lane === "named") names.set(f.id, { key: f.name, keyBytes: f.bytes });
    else if (f.lane === "bytes" && !names.has(f.id)) names.set(f.id, { keyBytes: f.bytes });
  }
  if (o.langs !== undefined && !Array.isArray(o.langs))
    throw misuse("propertiesAt: langs is a list of BCP 47 tags");
  for (const l of o.langs ?? []) {
    const lang = labelLang(String(l));
    const key = `label:${lang}`;
    names.set(labelKey(lang), { key, keyBytes: bytesToHex(utf8Encode(key)), lang });
  }
  // The token alone: no listed author, so no property; the listing is whole and nothing was read.
  if (principals.length === 0)
    return {
      kind: "efs.propertiesPage",
      status: "PRESENT",
      subject: id,
      rows: [],
      finished: true,
      coverage: { state: "COMPLETE" },
      reason: noListedAuthors("propertiesAt"),
      evidence: { attempts: [], requests: 0 },
    };
  const page = await positionsAt(
    efs,
    { purpose: PURPOSES.property, subject: id },
    {
      lens: { principals },
      policy: "mask",
      ...(o.rows !== undefined ? { rows: o.rows } : {}),
      ...(o.entries !== undefined ? { entries: o.entries } : {}),
      ...(o.cursor !== undefined ? { cursor: o.cursor } : {}),
      ...(o.signal ? { signal: o.signal } : {}),
      ...(o.atLeast ? { atLeast: o.atLeast } : {}),
    },
  );
  if (page.status !== "PRESENT")
    return {
      kind: "efs.propertiesPage",
      status: "UNKNOWN",
      subject: id,
      reason: page.reason,
      ...(page.basis ? { basis: page.basis } : {}),
      evidence: page.evidence,
    };
  const basis = page.basis;
  // The record values, read at the page's own block and checked against their ids.
  const recordIds = [
    ...new Set(page.rows.filter((r) => r.targetKind === "record").map((r) => lower(r.target))),
  ];
  const ctx: Ctx = { efs, requests: 0 };
  const values = new Map<Hex, PropertyValueRead>();
  let attempts = page.evidence.attempts;
  if (recordIds.length) {
    const d = efs.deployment;
    const textType = lower(topicTypesOf(d).text);
    const r = await onEndpoint(
      efs._internal.pool,
      async (s) => {
        ctx.requests += recordIds.length;
        const got = await readRecords(
          s,
          d,
          basis.blockHash,
          recordIds,
          efs._internal.cache.records,
        );
        if (!got.ok) return got;
        const out = new Map<Hex, PropertyValueRead>();
        for (const [k, rid] of recordIds.entries()) {
          const rec = got.value[k];
          if (rec?.status !== "PRESENT" || !rec.body)
            return {
              ok: false as const,
              retryElsewhere: true,
              reason: reason("RPC_ERROR", "transient", "a property names no record"),
            };
          const text =
            lower(rec.typeId) === textType && checkText(rec.body).ok
              ? (decodeScalars(rec.body)?.text ?? null)
              : null;
          out.set(
            rid,
            text !== null
              ? { kind: "text", text, record: rid }
              : { kind: "record", record: rid, typeId: lower(rec.typeId) },
          );
        }
        return { ok: true as const, value: out };
      },
      o,
    );
    attempts = [...attempts, ...r.attempts];
    if (!r.ok)
      return {
        kind: "efs.propertiesPage",
        status: "UNKNOWN",
        subject: id,
        reason: r.reason,
        basis,
        evidence: { attempts, requests: page.evidence.requests + ctx.requests },
      };
    for (const [k, v] of r.value) values.set(k, v);
  }
  const rows: PropertyRow[] = [];
  for (const row of page.rows) {
    const target = lower(row.target);
    let value: PropertyValueRead | undefined;
    if (row.targetKind === "record") value = values.get(target);
    else if (row.targetKind === "subject") value = { kind: "file", subject: target };
    else {
      const a = addressWord(target);
      if (a) value = { kind: "address", address: a };
    }
    if (!value)
      return {
        kind: "efs.propertiesPage",
        status: "UNKNOWN",
        subject: id,
        reason: reason("RPC_ERROR", "transient", "a listed value the chain could not hold"),
        basis,
        evidence: { attempts, requests: page.evidence.requests + ctx.requests },
      };
    const name = names.get(lower(row.role));
    rows.push({
      keyId: lower(row.role),
      ...(name
        ? {
            ...(name.key !== undefined ? { key: name.key } : {}),
            keyBytes: name.keyBytes,
            ...(name.lang ? { lang: name.lang } : {}),
          }
        : { unknown: true as const }),
      author: row.author,
      lensIndex: row.lensIndex,
      target,
      value,
      revision: row.revision,
      admission: row.admission,
    });
  }
  return {
    kind: "efs.propertiesPage",
    status: "PRESENT",
    subject: id,
    rows,
    finished: page.finished,
    ...(page.next ? { next: page.next } : {}),
    coverage: page.coverage,
    basis,
    evidence: { attempts, requests: page.evidence.requests + ctx.requests },
  };
}

// ---- propertyAuthors

export type PropertyAuthorsResult = {
  kind: "efs.propertyAuthors";
  status: "UNSUPPORTED";
  reason: Reason;
};

/**
 * Everyone who set one key on a subject (every author, not a Lens): UNSUPPORTED on every deployment of this release.
 * The index keeps a position's author list (`position-authors`, read by TopicLookupReader.byName and authorCount) for
 * TAG and FOLDER only, so byName at a PROPERTY position answers an empty list it never kept: never read it as "no
 * authors". What the contracts would need: RealmIndex's `_authorsList` to keep `position-authors` for PROPERTY too, in
 * a new index generation declared later (its coverage then starting at the declaration), after which byName and
 * authorCount answer for PROPERTY positions. Under a Lens, propertyOf and propertiesAt answer today. No request.
 */
export async function propertyAuthors(
  efs: Efs,
  subject: PropertySubject,
  key: PropertyKeyInput,
  o: Pick<PropertyOpts, "fold"> = {},
): Promise<PropertyAuthorsResult> {
  {
    const ready = propertyKeyReady(key);
    if (ready) await ready;
  }
  {
    const ready = foldReady(o.fold, subject);
    if (ready) await ready;
  }
  resolvePropertyKey(key, "propertyAuthors: the key");
  subjectIdOf(efs, subject, o.fold);
  return {
    kind: "efs.propertyAuthors",
    status: "UNSUPPORTED",
    reason: reason(
      "UNSUPPORTED_PROFILE",
      "never",
      "the index keeps no list of a PROPERTY position's authors (position-authors is kept for TAG and FOLDER only)",
    ),
  };
}
