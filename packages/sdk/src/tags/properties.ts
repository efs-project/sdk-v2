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
// The key rule (the SDK's, shared by the planner and every reader, so a key written is a key read): the key's bytes
// as given (no case fold), 1–255 bytes of UTF-8 in the chain's text grammar (text/1: no control, bidi or invisible
// character), in Unicode NFC. The text grammar keeps the door open to publishing a key's text as a text/1 record, so a
// later index can name a listed hash.
import { type Basis, onEndpoint, type Session, type Step } from "../chain/pool.js";
import { checkLensSize, type Efs, type LensInput, lensArg } from "../client.js";
import { readRecords } from "../content/records.js";
import { type CallOpts, misuse, type Reason, reason } from "../core/errors.js";
import { type Address, type Hex, lower, type PrincipalId, uniquePrincipals } from "../core/hex.js";
import type { Ctx, Evidence } from "../files/bytes.js";
import { selectionAgrees } from "../files/folders.js";
import { ledgerViewsAbi } from "../generated/abis.js";
import { FILES, PURPOSES } from "../generated/constants.js";
import type { FoldStep } from "../names/links.js";
import { decodeScalars } from "../names/name.js";
import { positionKey } from "../protocol/keys.js";
import { chainStatus, headState } from "../protocol/status.js";
import { callsIn } from "./filenames.js";
import { COMMUNITY_KEY, LENS_LIST_KEY, MAINTAINER_KEY, VIEW_KEY, writtenKey } from "./keyform.js";
import { badReply, callOf, decoded, type TagPlace, type TagTarget, thingOf } from "./plan.js";
import { type PositionsCoverage, type PositionsCursor, positionsAt } from "./positions.js";
import { placeId } from "./read.js";
import { checkText, topicTypesOf } from "./topics.js";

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
 * A property key's id in the form it is written (propertyKeyForm, keyform.ts: the shipped mode is free text: 1–255
 * bytes of the text grammar, NFC, no case fold, a `label:` key's language folded A–Z). MISUSE when it has none.
 */
export function checkPropertyKey(key: string, what = "a property key"): Hex {
  return writtenKey(key, what).id;
}

/**
 * @internal planProperty's own key rule on the written form: labels and settings have their own planners. Returns
 * the form (the text the review and the effect name) and its id.
 */
export function checkPlannedKey(key: string): { key: string; id: Hex } {
  const f = writtenKey(key, "planProperty: the key");
  if (f.key.startsWith("label:"))
    throw misuse("planProperty: a label: key is a label; write it with planLabel");
  if (f.reserved) throw misuse(`planProperty: ${f.key} is a setting; write it with planSetting`);
  return { key: f.key, id: f.id };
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
  if (k === "file" || k === "revision" || k === "folder" || k === "topic") {
    const t = thingOf(s as TagTarget, "the subject");
    return {
      kind: "thing",
      ref: s as ThingSubject["ref"],
      thing: t.thing,
      proof: t.proof as "subject" | "record",
    };
  }
  throw misuse(
    "a property's subject is a list of words, a home, or a file, revision, folder, topic or address",
  );
}
/** @internal The subject's id as a read takes it (words folded by `fold`, as labelOf reads a place). */
export function subjectIdOf(efs: Efs, s: PropertySubject, fold?: FoldStep): Hex {
  const k = Array.isArray(s) ? "words" : (s as { kind?: unknown } | null)?.kind;
  if (k === "words" || k === "home" || k === "topic")
    return lower(placeId(efs, s as Parameters<typeof placeId>[1], fold).id);
  return lower(thingOf(s as TagTarget, "the subject").thing);
}

const lensOf = (efs: Efs, lens: LensInput | undefined, what: string): PrincipalId[] => {
  const ps = uniquePrincipals(lensArg(efs, lens).principals).map((p) => lower(p) as PrincipalId);
  if (ps.length === 0) throw misuse(`${what}: a Lens names at least one principal`);
  checkLensSize(efs, ps.length, what);
  return ps;
};

// ---- the shared read (labelsAt reads through it)

/** @internal One value a Lens author states: who, the stated word, and the value it reads as. */
export type Stated = { author: PrincipalId; target: Hex; value: PropertyValueRead };
type Candidate = { author: PrincipalId; target: Hex; kind: number };
/** @internal An address word (a left-padded address), or null. */
const addressWord = (w: Hex): Address | null =>
  /^0x0{24}[0-9a-f]{40}$/.test(w) && !/^0x0{64}$/.test(w) ? (`0x${w.slice(26)}` as Address) : null;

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
  const d = ctx.efs.deployment;
  const textType = lower(topicTypesOf(d).text);
  ctx.requests += cells.length;
  const outs = await callsIn(
    s,
    basis.blockHash,
    cells.map((c) =>
      callOf(d.readers.ledgerViews, ledgerViewsAbi, "headsAt", [
        d.ledger,
        principals as Hex[],
        lower(positionKey(PURPOSES.property, c.subject, c.key)),
      ]),
    ),
  );
  type RawHead = { state: number; target: Hex; targetKind: number };
  const winners: (Candidate | null)[] = [];
  const masker: (PrincipalId | null)[] = [];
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
    const all = h.value[3];
    if (all.length !== principals.length) return badReply("headsAt (one head per Lens author)");
    // The reply's own status and selection must be what the Lens law gives for its heads.
    const states = all.map((x) => headState(Number(x.state)));
    if (!selectionAgrees(st, Number(h.value[2]), states))
      return badReply("headsAt (its selection)");
    let winner: Candidate | null = null;
    let masked: PrincipalId | null = null;
    for (const [i, head] of all.entries()) {
      const hs = states[i];
      if (hs === "UNRECOGNIZED") return badReply("headsAt (a head state outside the law)");
      if (hs === "MASKED") {
        masked = principals[i] as PrincipalId;
        break;
      }
      if (hs !== "BOUND") continue;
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
      // Every BOUND head is checked (a lie anywhere is refused); the first one is the winner.
      winner ??= { author: principals[i] as PrincipalId, target, kind };
    }
    winners.push(winner);
    masker.push(masked);
  }
  const records = new Map<Hex, PropertyValueRead>(); // record id → its value, checked against the id
  const want = [
    ...new Set(
      winners
        .filter((c): c is Candidate => !!c && c.kind === FILES.targetKind.RECORD)
        .map((c) => c.target),
    ),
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
      const text =
        lower(rec.typeId) === textType && checkText(rec.body).ok
          ? (decodeScalars(rec.body)?.text ?? null)
          : null;
      records.set(
        id,
        text !== null
          ? { kind: "text", text, record: id }
          : { kind: "record", record: id, typeId: lower(rec.typeId) },
      );
    }
  }
  const found: (Stated | null)[] = [];
  for (const c of winners) {
    if (!c) {
      found.push(null);
      continue;
    }
    const value: PropertyValueRead | undefined =
      c.kind === FILES.targetKind.SUBJECT
        ? { kind: "file", subject: c.target }
        : c.kind === FILES.targetKind.ADDRESS
          ? { kind: "address", address: addressWord(c.target) as Address }
          : records.get(c.target);
    if (!value) return badReply("property records (a value not read)");
    found.push({ author: c.author, target: c.target, value });
  }
  const blocked = cells.map((_, i) => (found[i] ? null : (masker[i] ?? null)));
  return { ok: true, value: { found, blocked } };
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
  /** The key in its written form (propertyKeyForm): `label:EN` asked is `label:en` read. */
  key: string;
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
   * decided it, ahead of any author's value.
   */
  | {
      kind: "efs.property";
      status: "ABSENT_PROVEN";
      subject: Hex;
      keyId: Hex;
      blockedBy?: PrincipalId;
      basis: Basis;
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
  key: string,
  o: PropertyOpts = {},
): Promise<PropertyResult> {
  const form = writtenKey(key, "propertyOf: the key");
  const keyId = form.id;
  const principals = lensOf(efs, o.lens, "propertyOf");
  const id = subjectIdOf(efs, subject, o.fold);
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
      property: { key: form.key, keyId, author: f.author, target: f.target, value: f.value },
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
   * Key texts to name rows by, each put in its written form first (propertyKeyForm; MISUSE when it has none). The
   * chain stores a key's hash only: a row whose hash none of these (nor `langs`, nor the settings keys) gives is
   * reported raw (`keyId`, `raw: true`, no `key`).
   */
  keys?: readonly string[];
  /** Label languages to name rows by (each `label:<lang>`, lowercased as labelKey folds it). */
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
  /** The key's text in its written form, when `keys`, `langs` or the settings keys give its hash. */
  key?: string;
  /**
   * The chain holds a hash no named key gives: a key this SDK did not write in this form (another writer's bytes, a
   * key the caller did not name). The row is kept, by `keyId` alone; never dropped.
   */
  raw?: true;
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
      basis: Basis;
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
  const id = subjectIdOf(efs, subject, o.fold);
  const principals = lensOf(efs, o.lens, "propertiesAt");
  const names = new Map<Hex, { key: string; lang?: string }>();
  for (const k of [VIEW_KEY, LENS_LIST_KEY, COMMUNITY_KEY, MAINTAINER_KEY])
    names.set(lower(writtenKey(k).id), { key: k });
  if (o.keys !== undefined && !Array.isArray(o.keys))
    throw misuse("propertiesAt: keys is a list of key texts");
  for (const k of o.keys ?? []) {
    const f = writtenKey(k, "propertiesAt: a key");
    names.set(lower(f.id), { key: f.key });
  }
  if (o.langs !== undefined && !Array.isArray(o.langs))
    throw misuse("propertiesAt: langs is a list of BCP 47 tags");
  for (const l of o.langs ?? []) {
    const f = writtenKey(`label:${String(l)}`, "propertiesAt: a language");
    names.set(lower(f.id), { key: f.key, lang: f.key.slice("label:".length) });
  }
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
        ? { key: name.key, ...(name.lang ? { lang: name.lang } : {}) }
        : { raw: true as const }),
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
  key: string,
  o: Pick<PropertyOpts, "fold"> = {},
): Promise<PropertyAuthorsResult> {
  writtenKey(key, "propertyAuthors: the key");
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
