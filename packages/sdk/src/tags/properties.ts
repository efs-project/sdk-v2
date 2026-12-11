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
import { COMMUNITY_KEY, LENS_LIST_KEY, MAINTAINER_KEY, VIEW_KEY } from "./config.js";
import { callsIn } from "./filenames.js";
import { badReply, callOf, decoded, type TagPlace, type TagTarget, thingOf } from "./plan.js";
import { type PositionsCoverage, type PositionsCursor, positionsAt } from "./positions.js";
import { placeId } from "./read.js";
import { checkText, labelKey, propertyKey, topicTypesOf } from "./topics.js";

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

/** The settings keys: written by planSetting (which checks the value's kind and can block), never by planProperty. */
const SETTING_KEYS: ReadonlySet<string> = new Set([
  VIEW_KEY,
  LENS_LIST_KEY,
  COMMUNITY_KEY,
  MAINTAINER_KEY,
]);

/**
 * A property key, checked by the rule every planner and reader shares: a string of 1–255 bytes in the chain's text
 * grammar (text/1), in Unicode NFC, taken as its bytes (no case fold: `Color` and `color` are two keys). Returns its
 * id, propertyKey(key). MISUSE otherwise.
 */
export function checkPropertyKey(key: string, what = "a property key"): Hex {
  if (typeof key !== "string") throw misuse(`${what} is a string`);
  const c = checkText(key);
  if (!c.ok) throw misuse(`${what} is not a text the chain admits (code ${c.code}: ${c.rule})`);
  if (key.normalize("NFC") !== key)
    throw misuse(`${what} is not in Unicode NFC: pass key.normalize("NFC")`);
  return propertyKey(key);
}

/**
 * @internal The readers' key rule on top of checkPropertyKey: a `label:` key with an ASCII capital names no key a
 * label writer writes (planLabel and EfsTopics.labelKey fold A–Z), so reading it would quietly answer nothing.
 */
export function checkReadKey(key: string, what: string, via: string): Hex {
  const id = checkPropertyKey(key, what);
  if (key.startsWith("label:") && /[A-Z]/.test(key))
    throw misuse(
      `${what}: ${key} is a label key with capitals, which no label writer writes (labels fold A-Z: ` +
        `label:${key.slice(6).replace(/[A-Z]/g, (c) => c.toLowerCase())}); read labels with ${via}`,
    );
  return id;
}

/** @internal planProperty's own key rule on top of checkPropertyKey: labels and settings have their own planners. */
export function checkPlannedKey(key: string): Hex {
  const id = checkPropertyKey(key, "planProperty: the key");
  if (key.startsWith("label:"))
    throw misuse("planProperty: a label: key is a label; write it with planLabel");
  if (SETTING_KEYS.has(key))
    throw misuse(`planProperty: ${key} is a setting; write it with planSetting`);
  return id;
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
 * candidates' records, round by round. A cell's candidates are its BOUND Lens authors up to the first MASKED one, in
 * Lens order; the first whose value `accept` takes is the answer (default: the first), each one passed over counts
 * in `skipped`. `blocked` names the MASKED author that ended a cell with no answer. A record value is read with its
 * Type and body checked against its id; a reply that contradicts the chain's law is the endpoint's fault.
 */
export async function valuesAt(
  ctx: Ctx,
  s: Session,
  basis: Basis,
  principals: readonly PrincipalId[],
  cells: readonly { subject: Hex; key: Hex }[],
  accept: (v: PropertyValueRead) => boolean = () => true,
): Promise<Step<{ found: (Stated | null)[]; blocked: (PrincipalId | null)[]; skipped: number }>> {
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
  const candidates: Candidate[][] = [];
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
    const list: Candidate[] = [];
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
      list.push({ author: principals[i] as PrincipalId, target, kind });
    }
    candidates.push(list);
    masker.push(masked);
  }
  const at = cells.map(() => 0);
  const found: (Stated | null)[] = cells.map(() => null);
  const done = cells.map((_, i) => (candidates[i] as Candidate[]).length === 0);
  let skipped = 0;
  const records = new Map<Hex, PropertyValueRead>(); // record id → its value, checked against the id
  const readValue = (c: Candidate): PropertyValueRead | undefined =>
    c.kind === FILES.targetKind.SUBJECT
      ? { kind: "file", subject: c.target }
      : c.kind === FILES.targetKind.ADDRESS
        ? { kind: "address", address: addressWord(c.target) as Address }
        : records.get(c.target);
  for (let round = 0; done.some((x) => !x); round++) {
    if (round > principals.length) return badReply("property candidates (rounds)");
    const want = [
      ...new Set(
        cells
          .map((_, i) => (done[i] ? null : (candidates[i] as Candidate[])[at[i] as number]))
          .filter(
            (c): c is Candidate =>
              !!c && c.kind === FILES.targetKind.RECORD && !records.has(c.target),
          )
          .map((c) => c.target),
      ),
    ];
    if (want.length) {
      ctx.requests += want.length;
      // Each record's Type and body, hash-checked against its id (readRecords fails over on a body that doesn't
      // hash): only a verified record that isn't an admitted text reads as a record, never a forged one.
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
    for (const [i] of cells.entries()) {
      if (done[i]) continue;
      const c = (candidates[i] as Candidate[])[at[i] as number];
      if (!c) {
        done[i] = true;
        continue;
      }
      const value = readValue(c);
      if (!value) return badReply("property records (a value not read)");
      if (accept(value)) {
        found[i] = { author: c.author, target: c.target, value };
        done[i] = true;
      } else {
        skipped++;
        at[i] = (at[i] as number) + 1;
      }
    }
  }
  const blocked = cells.map((_, i) => (found[i] ? null : (masker[i] ?? null)));
  return { ok: true, value: { found, blocked, skipped } };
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
  const keyId = checkReadKey(key, "propertyOf: the key", "labelsAt or labelOf");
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
      property: { key, keyId, author: f.author, target: f.target, value: f.value },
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
   * Key texts to name rows by. The chain stores a key's hash only: a row whose hash none of these (nor `langs`, nor
   * the settings keys) gives has no `key`. Each is checked by the key rule (MISUSE otherwise).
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
  /** The key's text, when `keys`, `langs` or the settings keys give its hash. */
  key?: string;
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
  for (const k of SETTING_KEYS) names.set(lower(propertyKey(k)), { key: k });
  if (o.keys !== undefined && !Array.isArray(o.keys))
    throw misuse("propertiesAt: keys is a list of key texts");
  for (const k of o.keys ?? [])
    names.set(lower(checkReadKey(k, "propertiesAt: a key", "langs")), { key: k });
  if (o.langs !== undefined && !Array.isArray(o.langs))
    throw misuse("propertiesAt: langs is a list of BCP 47 tags");
  for (const l of o.langs ?? []) {
    const lang = String(l).replace(/[A-Z]/g, (c) => c.toLowerCase());
    names.set(lower(labelKey(lang)), { key: `label:${lang}`, lang });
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
      ...(name ? { key: name.key, ...(name.lang ? { lang: name.lang } : {}) } : {}),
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
  checkReadKey(key, "propertyAuthors: the key", "labelsAt");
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
