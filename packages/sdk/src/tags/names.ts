// SPDX-License-Identifier: MIT
// Names (the tag model spec §3.5, §3.7; contracts docs/design/display-name.md at 06c8d97): what a subject is called,
// read under a Lens. A label is one author's PROPERTY statement (subject, labelKey(lang)) → a text/1 record. Two reads,
// each the twin of one chain read:
//   - labelOf is EfsProperties.label, per language: the chain's Lens law picks the winner (LensReader.resolve's), the
//     first Lens author who has spoken there. A yes that is an admitted text/1 record is the label; a yes of another
//     kind is "no usable label here" (`unusable`, the chain's E_EFS_NOT_TEXT), and a "not this" hides the language
//     (`hidden`, the chain's E_EFS_PROPERTY_HIDDEN): no later author's label takes its place (PM 2026-12-10). Only that
//     language ends: the next one in the reader's order is tried.
//   - displayName (and topicName, one displayName per segment) is EfsProperties.displayName: a label in the reader's
//     languages, else the typed form (the "und" label) of the subject, else for a path the typed form on its last
//     word's page, else the word itself. Within one key every listed author is asked in order and the first whose
//     value is a text/1 record names it: an author who said "not this", or whose value is not a text, is passed over
//     (reported in `passedOver`), never stops the read. A text or a word longer than `maxBytes` is TOO_LONG, never
//     passed over. The rows of display-name.md are this module's tests (test/display-name.test.ts).
// A failed read is UNKNOWN, never "no name".
import { type Basis, onEndpoint, type Session, type Step } from "../chain/pool.js";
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
import { bytesToHex, type Hex, lower, type PrincipalId } from "../core/hex.js";
import { utf8Encode } from "../core/platform.js";
import type { Ctx, Evidence } from "../files/bytes.js";
import { foldLoaded, foldReady } from "../names/fold.js";
import type { FoldStep } from "../names/links.js";
import { decodeScalars } from "../names/name.js";
import { checkWord } from "../names/word.js";
import { showWord } from "../names/word-context.js";
import {
  type PropertySubject,
  type PropertyValueRead,
  type Spoken,
  type Stated,
  spokenAt,
  subjectIdOf,
  valuesAt,
} from "./properties.js";
import { placeId, type TopicPlace, topicPath } from "./read.js";
import { langTag } from "./statements.js";
import { labelKey, pathIds, type TopicId, topicTypesOf, wordPageId } from "./topics.js";
import { foldTyped } from "./typed.js";

export interface NameOpts extends CallOpts {
  /** Whose labels count, in order (default: the client's default Lens). */
  lens?: LensInput;
  /**
   * The reader's languages, most preferred first (BCP 47; lowercased). labelOf needs at least one; topicName takes
   * none too (then a segment is named by its typed form or its word). No fixed most: each language is one headsAt per
   * subject, sent in batches the endpoint takes (its maxBatch), so the list is the work asked for.
   */
  langs: readonly string[];
  /**
   * topicName: the most bytes a segment's name may have (displayName's `maxBytes`). Longer is TOO_LONG, never passed
   * over. Default: no limit (a text and a word are at most 255 bytes).
   */
  maxBytes?: number;
  fold?: FoldStep;
}
/** A label the Lens chose: its text, its language, who said it, and the text record. */
export interface Label {
  text: string;
  lang: string;
  author: PrincipalId;
  record: Hex;
}
/**
 * "No usable label here": the Lens's winner for `lang` (the first author whose label is a yes) states a value that is
 * not an admitted text/1 record. Nothing is shown in its place: the name falls back to the word or the id.
 */
export interface UnusableLabel {
  lang: string;
  author: PrincipalId;
  reason: "NOT_TEXT";
  /** What the winner states instead (an address, a file, another record). */
  value: PropertyValueRead;
}
/**
 * "This language is hidden": the first Lens author who has spoken at `lang` said "not this" (a MASKED head). The
 * chain's `label` reverts E_EFS_PROPERTY_HIDDEN there; no later author's label is shown in its place.
 */
export interface HiddenLabel {
  lang: string;
  author: PrincipalId;
}
/** @internal One subject's label read: its label (or none), and every unusable or hidden winner met before it. */
export type LabelPick = { label: Label | null; unusable: UnusableLabel[]; hidden: HiddenLabel[] };

export type LabelResult =
  | {
      kind: "efs.label";
      status: "PRESENT";
      label: Label;
      /** The unusable winners of the languages before this label's, in the reader's order (often none). */
      unusable: UnusableLabel[];
      /** The languages before this label's that a Lens author's "not this" hides, in the reader's order. */
      hidden: HiddenLabel[];
      basis: Basis;
      evidence: Evidence;
    }
  /**
   * No usable label (proven at the basis) in any of these languages: none at all, or (`unusable`, `hidden`, in the
   * reader's order) winners that state something that is not a text, or say "not this". A Lens that is the everyone
   * token alone lists no author: nothing is read (no `basis`), and `reason` (NO_LISTED_AUTHORS) says why.
   */
  | {
      kind: "efs.label";
      status: "ABSENT_PROVEN";
      unusable: UnusableLabel[];
      hidden: HiddenLabel[];
      reason?: Reason;
      basis?: Basis;
      evidence: Evidence;
    }
  | { kind: "efs.label"; status: "UNKNOWN"; reason: Reason; basis?: Basis; evidence: Evidence };

// ---- displayName's answer

/** displayName's `source`, as the chain numbers it (EfsProperties.NAME_NONE … NAME_WORD). */
export const NAME_SOURCE = { none: 0, label: 1, typed: 2, word: 3 } as const;
export type NameSource = keyof typeof NAME_SOURCE;

/**
 * Optional display text for a resolved name. Restore emoji presentation only for a fallback
 * word; labels, typed forms and winning poll text are already explicit. Never use this for IDs.
 */
export function displayNameText(name: { source: NameSource | "poll"; text: string }): string {
  return name.source === "word" ? showWord(name.text) : name.text;
}

/**
 * The name to show, and which step gave it: EfsProperties.displayName's (text, source, language, author), with the
 * record it was read from.
 */
export interface ShownName {
  /** The text (a text/1 record's, or the word's). Empty for source "none". Escape and isolate it to show it. */
  text: string;
  /** label: a label in `langs[language]`; typed: the "und" label (the typed form); word: the word; none: no name. */
  source: NameSource;
  /** The chain's number for `source` (NAME_SOURCE): 0 none, 1 label, 2 typed, 3 word. */
  code: 0 | 1 | 2 | 3;
  /** label: the index in the caller's `langs` (as given, duplicates counted); typed: `langs.length`; else 0. */
  language: number;
  /** label: the language at that index (lowercased); typed: "und". */
  lang?: string;
  /** Whose label it is (label, typed); null for word and none. */
  author: PrincipalId | null;
  /** label, typed: the text/1 record; word: the word's page (its topic-word/1 record). */
  record?: Hex;
  /** label, typed: the subject the label was read on (the subject, or a path's last word's page). */
  on?: Hex;
}
/** An author displayName passed over in a key it read before its answer: "not this", or a value that is no text. */
export interface PassedOver {
  /** The subject and language of the key. */
  on: Hex;
  lang: string;
  author: PrincipalId;
  why: "NOT_THIS" | "NOT_TEXT";
  /** NOT_TEXT: what the author states instead. */
  value?: PropertyValueRead;
}
/** A name longer than the caller's `maxBytes` (the chain's E_EFS_TOO_LONG(record, length, maxBytes)). */
export interface TooLongName {
  /** The text/1 record chosen, or the word's page. */
  record: Hex;
  length: number;
  maxBytes: number;
  /** The step that chose it. */
  source: NameSource;
}

export interface DisplayNameOpts extends CallOpts {
  /** Whose labels count, in order (default: the client's default Lens). Names are never read from everyone. */
  lens?: LensInput;
  /** The reader's languages, most preferred first (BCP 47; lowercased). May be empty. Default: none. */
  langs?: readonly string[];
  /** The most bytes the name may have. Longer is TOO_LONG, never passed over. Default: no limit. */
  maxBytes?: number;
  /** Folds a subject given as typed words (default foldWord). */
  fold?: FoldStep;
}
export type DisplayNameResult =
  /** A name: a label, the typed form or the word (`name.source`), at the basis. */
  | {
      kind: "efs.displayName";
      status: "PRESENT";
      subject: Hex;
      name: ShownName;
      passedOver: readonly PassedOver[];
      /** NO_LISTED_AUTHORS: the Lens is the everyone token alone; no label was read, the name is the word. */
      reason?: Reason;
      basis: Basis;
      evidence: Evidence;
    }
  /**
   * No name: no label or typed form, and the subject is no topic (a file, a home, a folder, the root, an id nothing
   * was published under). `name` is source "none", empty text (the chain's NAME_NONE).
   */
  | {
      kind: "efs.displayName";
      status: "ABSENT_PROVEN";
      subject: Hex;
      name: ShownName;
      passedOver: readonly PassedOver[];
      reason?: Reason;
      basis: Basis;
      evidence: Evidence;
    }
  /** The name chosen is longer than `maxBytes` (reason TOO_LARGE). No later author, language or step is read. */
  | {
      kind: "efs.displayName";
      status: "TOO_LONG";
      subject: Hex;
      tooLong: TooLongName;
      reason: Reason;
      basis: Basis;
      evidence: Evidence;
    }
  | {
      kind: "efs.displayName";
      status: "UNKNOWN";
      subject?: Hex;
      reason: Reason;
      basis?: Basis;
      evidence: Evidence;
    };

/** One segment's name: displayName of the place of the first k + 1 words. `name` is `text`. */
export interface SegmentName extends ShownName {
  word: string;
  id: TopicId;
  /** What to show: the label's text, the typed form, or the word itself. */
  name: string;
  /** Authors passed over for this segment ("not this", a value that is no text), in the order read. */
  passedOver: readonly PassedOver[];
}
export type TopicNameResult =
  | {
      kind: "efs.topicName";
      status: "PRESENT";
      /** One per word, root first. */
      segments: readonly SegmentName[];
      /**
       * Set when the Lens is the everyone token alone (NO_LISTED_AUTHORS): no label was read, every segment is its
       * word. `basis` is then the words' read, or absent when the words were given (nothing was read).
       */
      reason?: Reason;
      basis?: Basis;
      evidence: Evidence;
    }
  /** A segment's name is longer than `maxBytes` (reason TOO_LARGE): `segment`, its index, root first. */
  | {
      kind: "efs.topicName";
      status: "TOO_LONG";
      segment: number;
      tooLong: TooLongName;
      reason: Reason;
      basis?: Basis;
      evidence: Evidence;
    }
  | {
      kind: "efs.topicName";
      /** The id names no topic (topicPath's ABSENT_PROVEN), or its words could not be read back (INVALID). */
      status: "ABSENT_PROVEN" | "INVALID" | "UNKNOWN";
      reason?: Reason;
      basis?: Basis;
      evidence: Evidence;
    };

/**
 * @internal The Lens's listed authors: names and labels are never read from everyone (James 2026-12-03: a stranger never names a
 * thing for you), so the token is skipped (PM ruling 1, 2026-12-11). An empty array: the token alone, nothing to read.
 * An empty Lens is MISUSE (displayName's E_EFS_READ(WHAT_STATEMENT, INVALID) for an empty author list).
 */
export const lensOf = (efs: Efs, lens: LensInput | undefined): PrincipalId[] => {
  const s = splitLens(lensArg(efs, lens));
  if (s.authors.length === 0 && !s.everyone) throw misuse(NO_AUTHORS);
  checkLensSize(efs, s.authors.length);
  return s.authors;
};
const langsOf = (langs: readonly string[] | undefined): string[] => {
  if (!Array.isArray(langs) || langs.length === 0)
    throw misuse("`langs` names at least one language (BCP 47), most preferred first");
  return [...new Set(langs.map(langTag))];
};
/** @internal displayName's languages: lowercased, as given (a repeat keeps its place, so `language` is the chain's index). */
export const langListOf = (langs: readonly string[] | undefined): string[] => {
  if (langs === undefined) return [];
  if (!Array.isArray(langs)) throw misuse("`langs` is a list of BCP 47 tags, most preferred first");
  return langs.map(langTag);
};
/** @internal The shared name limit, including poll winners. */
export const maxBytesOf = (n: number | undefined): number => {
  if (n === undefined) return Number.POSITIVE_INFINITY;
  if (!Number.isSafeInteger(n) || n < 0 || n > 0xffffffff)
    throw misuse("`maxBytes` is a whole number of bytes, 0 to 4,294,967,295");
  return n;
};
/** @internal */
export const tooLarge = (t: TooLongName): Reason =>
  reason(
    "TOO_LARGE",
    "never",
    `the name (${t.source}) is ${t.length} bytes; maxBytes is ${t.maxBytes}`,
  );

/**
 * @internal One subject's label from its Lens winner per language (`winners[i]` for `langs[i]`; null or undefined:
 * no winner), the label rule with no chain. In the reader's order, a winner decides its own language only: an
 * admitted text/1 record is the label and ends the pick; anything else is an unusable winner, reported in order, and
 * the next language is tried, as is a language with no winner, or one an author's "not this" hides (`blocked[i]`,
 * reported in `hidden`). A later author's label for the same language is never asked: the winner is the chain's
 * (LensReader.resolve's).
 */
export function pickLabel(
  langs: readonly string[],
  winners: readonly (Stated | null | undefined)[],
  blocked: readonly (PrincipalId | null | undefined)[] = [],
): LabelPick {
  const unusable: UnusableLabel[] = [];
  const hidden: HiddenLabel[] = [];
  for (let li = 0; li < langs.length; li++) {
    const f = winners[li];
    const lang = langs[li] as string;
    if (!f) {
      const b = blocked[li];
      if (b) hidden.push({ lang, author: b });
      continue;
    }
    if (f.value.kind === "text")
      return {
        label: { text: f.value.text, lang, author: f.author, record: f.value.record },
        unusable,
        hidden,
      };
    unusable.push({ lang, author: f.author, reason: "NOT_TEXT", value: f.value });
  }
  return { label: null, unusable, hidden };
}

/**
 * @internal Each subject's label under the Lens on one endpoint at the basis: the property read (valuesAt) at
 * (subject, label:<lang>) for every pair, then pickLabel per subject (each language's winner decides that language
 * only; an unusable or hidden one is reported and the next language tried).
 */
export async function labelsAt(
  ctx: Ctx,
  s: Session,
  basis: Basis,
  principals: readonly PrincipalId[],
  subjects: readonly Hex[],
  langs: readonly string[],
): Promise<Step<{ labels: LabelPick[] }>> {
  const keys = langs.map((l) => labelKey(l));
  const cells = subjects.flatMap((subject) => keys.map((key) => ({ subject, key })));
  const r = await valuesAt(ctx, s, basis, principals, cells);
  if (!r.ok) return r;
  const n = langs.length;
  const labels = subjects.map((_, si) =>
    pickLabel(
      langs,
      r.value.found.slice(si * n, si * n + n),
      r.value.blocked.slice(si * n, si * n + n),
    ),
  );
  return { ok: true, value: { labels } };
}

/**
 * What a topic or home is called under a Lens, by the label law (EfsProperties.label, per language): its label in the
 * reader's first language whose first speaker gave a text. A "not this" or a value that is no text ends that language
 * (`hidden`, `unusable`); no later author is read in its place. The name to show, with the typed form and the word
 * as fallbacks and every author asked, is displayName's.
 */
export async function labelOf(efs: Efs, subject: TopicPlace, o: NameOpts): Promise<LabelResult> {
  const principals = lensOf(efs, o.lens);
  {
    const ready = foldReady(o.fold, subject);
    const why = ready ? await foldLoaded(ready) : null;
    if (why)
      return {
        kind: "efs.label",
        status: "UNKNOWN",
        reason: why,
        evidence: { attempts: [], requests: 0 },
      };
  }
  const langs = langsOf(o.langs);
  const { id } = placeId(efs, subject, o.fold);
  if (principals.length === 0)
    return {
      kind: "efs.label",
      status: "ABSENT_PROVEN",
      unusable: [],
      hidden: [],
      reason: noListedAuthors("labelOf"),
      evidence: { attempts: [], requests: 0 },
    };
  const pin = await efs.at("latest", o);
  if (pin.status !== "VERIFIED")
    return {
      kind: "efs.label",
      status: "UNKNOWN",
      reason: pin.status === "UNKNOWN" ? pin.reason : reason("NOT_VERIFIED_DEPLOYMENT", "never"),
      evidence: pin.evidence,
    };
  const basis = pin.basis;
  const ctx: Ctx = { efs, requests: 0 };
  const r = await onEndpoint(
    efs._internal.pool,
    (s) => labelsAt(ctx, s, basis, principals, [id], langs),
    o,
  );
  const evidence: Evidence = {
    attempts: [...pin.evidence.attempts, ...r.attempts],
    requests: ctx.requests,
  };
  if (!r.ok) return { kind: "efs.label", status: "UNKNOWN", reason: r.reason, basis, evidence };
  const pick = r.value.labels[0] ?? { label: null, unusable: [], hidden: [] };
  return pick.label
    ? {
        kind: "efs.label",
        status: "PRESENT",
        label: pick.label,
        unusable: pick.unusable,
        hidden: pick.hidden,
        basis,
        evidence,
      }
    : {
        kind: "efs.label",
        status: "ABSENT_PROVEN",
        unusable: pick.unusable,
        hidden: pick.hidden,
        basis,
        evidence,
      };
}

// ---- displayName, the chain's order

/**
 * @internal A subject displayName names: its id, and when it is a topic its word's page (itself for a word page, the
 * last word's page for a path) and that word. `page: null`: no topic (steps 1 and 2 only, then NONE).
 */
export type NameItem = { subject: Hex; page: Hex | null; word: string | null };
/** @internal One subject's answer: a name, or a name longer than maxBytes; with the authors passed over before it. */
export type NameAnswer =
  | { ok: true; name: ShownName; passedOver: PassedOver[] }
  | { ok: false; tooLong: TooLongName; passedOver: PassedOver[] };

const UND = "und";
/** @internal */
export const cellKey = (subject: Hex, key: Hex) => `${lower(subject)}:${lower(key)}`;

/** @internal The (subject, key) cells displayName reads for these items: each language and "und", and a path's page's "und". */
export function nameCells(
  items: readonly NameItem[],
  langs: readonly string[],
): { subject: Hex; key: Hex }[] {
  const keys = [...new Set([...langs, UND].map((l) => lower(labelKey(l))))] as Hex[];
  const und = lower(labelKey(UND)) as Hex;
  const seen = new Set<string>();
  const cells: { subject: Hex; key: Hex }[] = [];
  const add = (subject: Hex, key: Hex) => {
    const k = cellKey(subject, key);
    if (seen.has(k)) return;
    seen.add(k);
    cells.push({ subject: lower(subject), key });
  };
  for (const it of items) {
    for (const k of keys) add(it.subject, k);
    if (it.page !== null && lower(it.page) !== lower(it.subject)) add(it.page, und);
  }
  return cells;
}

/**
 * @internal displayName's order over what each listed author said (`spoken`, by nameCells' cells), with no chain:
 * 1. a label of the subject in each language, in the caller's order (source label, `language` its index); 2. the "und"
 * label of the subject, unless the caller listed "und" (source typed, `language` = langs.length); 3. for a path, the
 * "und" label of its last word's page (typed), never a label in a language there; 4. the word (source word); 5. none.
 * Within one key the first author whose value is a text/1 record names it; "not this" and a value that is no text are
 * passed over. A text, or the word, longer than maxBytes is the answer TOO_LONG, never passed over.
 */
export function nameOf(
  item: NameItem,
  langs: readonly string[],
  spoken: (subject: Hex, key: Hex) => readonly Spoken[],
  maxBytes: number,
): NameAnswer {
  const passedOver: PassedOver[] = [];
  const pick = (on: Hex, lang: string): { stated: Stated; text: string } | null => {
    for (const x of spoken(on, labelKey(lang))) {
      if (x.said === "no") {
        passedOver.push({ on: lower(on), lang, author: x.author, why: "NOT_THIS" });
        continue;
      }
      const v = x.stated.value;
      if (v.kind === "text") return { stated: x.stated, text: v.text };
      passedOver.push({ on: lower(on), lang, author: x.author, why: "NOT_TEXT", value: v });
    }
    return null;
  };
  const answer = (
    f: { stated: Stated; text: string },
    source: "label" | "typed",
    language: number,
    lang: string,
    on: Hex,
  ): NameAnswer => {
    const record = (f.stated.value as { record: Hex }).record;
    const length = utf8Encode(f.text).length;
    if (length > maxBytes)
      return { ok: false, tooLong: { record, length, maxBytes, source }, passedOver };
    return {
      ok: true,
      name: {
        text: f.text,
        source,
        code: NAME_SOURCE[source],
        language,
        lang,
        author: f.stated.author,
        record,
        on: lower(on),
      },
      passedOver,
    };
  };
  let undTried = false;
  for (const [li, lang] of langs.entries()) {
    const f = pick(item.subject, lang);
    if (f) return answer(f, "label", li, lang, item.subject);
    if (lang === UND) undTried = true;
  }
  if (!undTried) {
    const f = pick(item.subject, UND);
    if (f) return answer(f, "typed", langs.length, UND, item.subject);
  }
  if (item.page === null || item.word === null)
    return {
      ok: true,
      name: { text: "", source: "none", code: 0, language: 0, author: null },
      passedOver,
    };
  if (lower(item.page) !== lower(item.subject)) {
    const f = pick(item.page, UND);
    if (f) return answer(f, "typed", langs.length, UND, item.page);
  }
  const length = utf8Encode(item.word).length;
  if (length > maxBytes)
    return {
      ok: false,
      tooLong: { record: lower(item.page), length, maxBytes, source: "word" },
      passedOver,
    };
  return {
    ok: true,
    name: {
      text: item.word,
      source: "word",
      code: 3,
      language: 0,
      author: null,
      record: lower(item.page),
    },
    passedOver,
  };
}

/** @internal Each item's displayName on one endpoint at the basis: one batch of key reads, then nameOf per item. */
export async function namesAt(
  ctx: Ctx,
  s: Session,
  basis: Basis,
  principals: readonly PrincipalId[],
  items: readonly NameItem[],
  langs: readonly string[],
  maxBytes: number,
  masked?: { subject: Hex; key: Hex },
): Promise<Step<NameAnswer[]>> {
  const all = principals.length === 0 ? [] : nameCells(items, langs);
  // Skip the cell, not just the language: und can serve as both label and typed form.
  const cells = masked
    ? all.filter((c) => c.subject !== masked.subject || c.key !== masked.key)
    : all;
  const r = cells.length ? await spokenAt(ctx, s, basis, principals, cells) : null;
  if (r && !r.ok) return r;
  const byCell = new Map<string, readonly Spoken[]>();
  for (const [i, c] of cells.entries()) byCell.set(cellKey(c.subject, c.key), r?.value[i] ?? []);
  const spoken = (subject: Hex, key: Hex) => byCell.get(cellKey(subject, key)) ?? [];
  return { ok: true, value: items.map((it) => nameOf(it, langs, spoken, maxBytes)) };
}

const wordOf = (b: Uint8Array): string | null =>
  checkWord(b).ok ? (decodeScalars(b)?.text ?? null) : null;

/**
 * @internal What a subject id is, read at the basis (displayName's step 3 read): a word page (itself and its word), a
 * path (its last word's page, from its body, and that word), or neither (`page: null`: a file, a home, a folder, the
 * root, a record of another Type, an id with no record). A path over anything but a word page is the endpoint's fault.
 */
export async function nameItemOf(
  ctx: Ctx,
  s: Session,
  basis: Basis,
  id: Hex,
): Promise<Step<NameItem>> {
  const d = ctx.efs.deployment;
  const t = topicTypesOf(d);
  const fault = (what: string): Step<never> => ({
    ok: false,
    retryElsewhere: true,
    reason: reason("RPC_ERROR", "transient", what),
  });
  ctx.requests += 1;
  const got = await readRecords(s, d, basis.blockHash, [id], ctx.efs._internal.cache.records);
  if (!got.ok) return got;
  const rec = got.value[0];
  if (rec?.status === "ABSENT_PROVEN")
    return { ok: true, value: { subject: id, page: null, word: null } };
  if (rec?.status !== "PRESENT" || !rec.body) return fault(`record (${rec?.status ?? "no reply"})`);
  const typeId = lower(rec.typeId);
  if (typeId === t.word) {
    const w = wordOf(rec.body);
    if (w === null) return fault("a word page breaks the grammar");
    return { ok: true, value: { subject: id, page: id, word: w } };
  }
  if (typeId !== t.path) return { ok: true, value: { subject: id, page: null, word: null } };
  if (rec.body.length !== 64) return fault("a path record is not (parent, word page)");
  const page = lower(bytesToHex(rec.body.subarray(32, 64)));
  ctx.requests += 1;
  const p = await readRecords(s, d, basis.blockHash, [page], ctx.efs._internal.cache.records);
  if (!p.ok) return p;
  const pr = p.value[0];
  if (pr?.status !== "PRESENT" || !pr.body || lower(pr.typeId) !== t.word)
    return fault("a path's last word is not a word page");
  const w = wordOf(pr.body);
  if (w === null || lower(wordPageId(t, w)) !== page)
    return fault("a word page breaks the grammar");
  return { ok: true, value: { subject: id, page, word: w } };
}

/**
 * The name to show for a subject under a Lens, the twin of EfsProperties.displayName (contracts 06c8d97,
 * docs/design/display-name.md): a label in the reader's languages, else the typed form ("und") of the subject, else
 * for a path the typed form of its last word, else the word; a subject that is no topic and has neither label has no
 * name (ABSENT_PROVEN, source "none"). `subject` is any node: typed words (folded, as every read), a topic, a home, a
 * file, a revision, a folder, a record or an address. `name.code`, `name.language` and `name.author` are the chain's
 * own outputs. A name longer than `maxBytes` is TOO_LONG. The Lens's listed authors only: the everyone token alone
 * reads no label (NO_LISTED_AUTHORS) and answers the word.
 */
export async function displayName(
  efs: Efs,
  subject: PropertySubject,
  o: DisplayNameOpts = {},
): Promise<DisplayNameResult> {
  const t = topicTypesOf(efs.deployment);
  const principals = lensOf(efs, o.lens);
  const langs = langListOf(o.langs);
  const maxBytes = maxBytesOf(o.maxBytes);
  const none: Evidence = { attempts: [], requests: 0 };
  {
    const ready = foldReady(o.fold, subject);
    const why = ready ? await foldLoaded(ready) : null;
    if (why) return { kind: "efs.displayName", status: "UNKNOWN", reason: why, evidence: none };
  }
  let words: string[] | null = null;
  if (Array.isArray(subject)) {
    if (subject.length === 0) throw misuse("a topic is at least one word");
    words = (subject as readonly unknown[]).map((w, i) => foldTyped(w, i, o.fold).word);
  }
  const id = lower(
    words ? (pathIds(t, words).at(-1) as Hex) : subjectIdOf(efs, subject, o.fold),
  ) as Hex;
  // A home is an address word, never a record: no read tells it from "no topic".
  const kind = (subject as { kind?: unknown }).kind;
  const home = !words && (kind === "home" || kind === "address");
  return displayNameAt(efs, id, home, principals, langs, maxBytes, o);
}

/** @internal A resolved subject and Lens. A governed name keeps the pointer check's block and any mask. */
export async function displayNameAt(
  efs: Efs,
  id: Hex,
  home: boolean,
  principals: readonly PrincipalId[],
  langs: readonly string[],
  maxBytes: number,
  o: CallOpts,
  checked?: { basis: Basis; evidence: Evidence; maskedKey?: Hex },
): Promise<DisplayNameResult> {
  const pin = checked ?? (await efs.at("latest", o));
  if ("status" in pin && pin.status !== "VERIFIED")
    return {
      kind: "efs.displayName",
      status: "UNKNOWN",
      subject: id,
      reason: pin.status === "UNKNOWN" ? pin.reason : reason("NOT_VERIFIED_DEPLOYMENT", "never"),
      evidence: pin.evidence,
    };
  const basis = pin.basis;
  const ctx: Ctx = { efs, requests: 0 };
  const r = await onEndpoint(
    efs._internal.pool,
    async (s): Promise<Step<NameAnswer>> => {
      let item: NameItem = { subject: id, page: null, word: null };
      if (!home) {
        const it = await nameItemOf(ctx, s, basis, id);
        if (!it.ok) return it;
        item = it.value;
      }
      const masked = checked?.maskedKey ? { subject: id, key: checked.maskedKey } : undefined;
      const a = await namesAt(ctx, s, basis, principals, [item], langs, maxBytes, masked);
      if (!a.ok) return a;
      return { ok: true, value: a.value[0] as NameAnswer };
    },
    o,
  );
  const evidence: Evidence = {
    attempts: [...pin.evidence.attempts, ...r.attempts],
    requests: (checked?.evidence.requests ?? 0) + ctx.requests,
  };
  if (!r.ok)
    return {
      kind: "efs.displayName",
      status: "UNKNOWN",
      subject: id,
      reason: r.reason,
      basis,
      evidence,
    };
  const a = r.value;
  if (!a.ok)
    return {
      kind: "efs.displayName",
      status: "TOO_LONG",
      subject: id,
      tooLong: a.tooLong,
      reason: tooLarge(a.tooLong),
      basis,
      evidence,
    };
  return {
    kind: "efs.displayName",
    status: a.name.source === "none" ? "ABSENT_PROVEN" : "PRESENT",
    subject: id,
    name: a.name,
    passedOver: a.passedOver,
    ...(principals.length === 0 ? { reason: noListedAuthors("displayName") } : {}),
    basis,
    evidence,
  };
}

/**
 * Every segment's display name for a topic under a Lens: segment k is displayName of the place of the first k + 1
 * words (the root segment is its word's page; any other is a path, whose fallback is the typed form on its own last
 * word's page, then the word). One batch of label reads; a topic named by id reads its words first. Given words, the
 * words are named as they are: no read proves the path registered (displayName does).
 */
export async function topicName(
  efs: Efs,
  topic: readonly string[] | { kind: "topic"; id: Hex },
  o: NameOpts,
): Promise<TopicNameResult> {
  const t = topicTypesOf(efs.deployment);
  const principals = lensOf(efs, o.lens);
  const langs = langListOf(o.langs);
  const maxBytes = maxBytesOf(o.maxBytes);
  let words: string[];
  {
    const ready = foldReady(o.fold, topic);
    const why = ready ? await foldLoaded(ready) : null;
    if (why)
      return {
        kind: "efs.topicName",
        status: "UNKNOWN",
        reason: why,
        evidence: { attempts: [], requests: 0 },
      };
  }
  let extraBasis: Basis | undefined;
  const extra: Evidence = { attempts: [], requests: 0 };
  if (Array.isArray(topic)) {
    if (topic.length === 0) throw misuse("a topic is at least one word");
    words = (topic as readonly unknown[]).map((typed, i) => foldTyped(typed, i, o.fold).word);
  } else {
    const p = await topicPath(efs, (topic as { id: Hex }).id, o);
    extra.attempts = [...p.evidence.attempts];
    extra.requests = p.evidence.requests;
    if (p.status !== "PRESENT")
      return {
        kind: "efs.topicName",
        status: p.status,
        ...(p.reason ? { reason: p.reason } : {}),
        ...(p.basis ? { basis: p.basis } : {}),
        evidence: extra,
      };
    words = [...p.words];
    extraBasis = p.basis;
  }
  // No depth cap: a topic is as deep as the chain holds, and the transport batches the reads.
  const ids = pathIds(t, words).map((x) => lower(x) as TopicId);
  const items: NameItem[] = words.map((word, i) => ({
    subject: ids[i] as Hex,
    page: lower(wordPageId(t, word)) as Hex,
    word,
  }));
  const shape = (
    answers: readonly NameAnswer[],
    basis: Basis | undefined,
    evidence: Evidence,
    why?: Reason,
  ): TopicNameResult => {
    const segments: SegmentName[] = [];
    for (const [i, a] of answers.entries()) {
      if (!a.ok)
        return {
          kind: "efs.topicName",
          status: "TOO_LONG",
          segment: i,
          tooLong: a.tooLong,
          reason: tooLarge(a.tooLong),
          ...(basis ? { basis } : {}),
          evidence,
        };
      segments.push({
        ...a.name,
        word: words[i] as string,
        id: ids[i] as TopicId,
        name: a.name.text,
        passedOver: a.passedOver,
      });
    }
    return {
      kind: "efs.topicName",
      status: "PRESENT",
      segments,
      ...(why ? { reason: why } : {}),
      ...(basis ? { basis } : {}),
      evidence,
    };
  };
  // The token alone: no label is read, every segment is its word (the words' own read, if any, is the only one).
  if (principals.length === 0)
    return shape(
      items.map((it) => nameOf(it, langs, () => [], maxBytes)),
      extraBasis,
      extra,
      noListedAuthors("topicName"),
    );
  const pin = await efs.at("latest", o);
  if (pin.status !== "VERIFIED")
    return {
      kind: "efs.topicName",
      status: "UNKNOWN",
      reason: pin.status === "UNKNOWN" ? pin.reason : reason("NOT_VERIFIED_DEPLOYMENT", "never"),
      evidence: pin.evidence,
    };
  const basis = pin.basis;
  const ctx: Ctx = { efs, requests: 0 };
  const r = await onEndpoint(
    efs._internal.pool,
    (s) => namesAt(ctx, s, basis, principals, items, langs, maxBytes),
    o,
  );
  const evidence: Evidence = {
    attempts: [...extra.attempts, ...pin.evidence.attempts, ...r.attempts],
    requests: extra.requests + ctx.requests,
  };
  if (!r.ok) return { kind: "efs.topicName", status: "UNKNOWN", reason: r.reason, basis, evidence };
  return shape(r.value, basis, evidence);
}
