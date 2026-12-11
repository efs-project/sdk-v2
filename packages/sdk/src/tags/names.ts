// SPDX-License-Identifier: MIT
// Names (the tag model spec §3.5, §3.7): what a topic, a path segment or a home is called, read under a Lens. A label is
// one author's PROPERTY statement (subject, labelKey(lang)) → a text/1 record. For each language in the reader's order,
// the chain's Lens law picks the winner (LensReader.resolve's): the first Lens author with a BOUND label there, unless
// an earlier one's MASKED "no label" stops that language. The winner is used only when its target really is a text/1
// record of an admitted text (its id is recomputed from the Type and the body read back); one that isn't is "no usable
// label here", reported in `unusable` (why, and whose), and no later author's label takes its place: what a contract
// resolving that key sees (PM 2026-12-10). Either way only that language ends: the next one in the reader's order is
// tried, since the order is the reader's own preference. A failed read is UNKNOWN, never "no name".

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
import { type CallOpts, misuse, type Reason, reason } from "../core/errors.js";
import { type Hex, lower, type PrincipalId } from "../core/hex.js";
import type { Ctx, Evidence } from "../files/bytes.js";
import { foldLoaded, foldReady, foldWord } from "../names/fold.js";
import type { FoldStep } from "../names/links.js";
import { type PropertyValueRead, type Stated, valuesAt } from "./properties.js";
import { placeId, type TopicPlace, topicPath } from "./read.js";
import { langTag } from "./statements.js";
import { checkWord, labelKey, pathIds, type TopicId, topicTypesOf, wordPageId } from "./topics.js";

export interface NameOpts extends CallOpts {
  /** Whose labels count, in order (default: the client's default Lens). */
  lens?: LensInput;
  /**
   * The reader's languages, most preferred first (BCP 47; lowercased). At least one, and no fixed most: each language
   * is one headsAt per subject, sent in batches the endpoint takes (its maxBatch), so the list is the work asked for.
   */
  langs: readonly string[];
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
/** @internal One subject's label read: its label (or none), and every unusable winner met before it, in order. */
export type LabelPick = { label: Label | null; unusable: UnusableLabel[] };

export type LabelResult =
  | {
      kind: "efs.label";
      status: "PRESENT";
      label: Label;
      /** The unusable winners of the languages before this label's, in the reader's order (often none). */
      unusable: UnusableLabel[];
      basis: Basis;
      evidence: Evidence;
    }
  /**
   * No usable label (proven at the basis) in any of these languages: none at all, or (`unusable`, in the reader's
   * order) winners that state something that is not a text. A Lens that is the everyone token alone lists no author:
   * nothing is read (no `basis`), and `reason` (NO_LISTED_AUTHORS) says why.
   */
  | {
      kind: "efs.label";
      status: "ABSENT_PROVEN";
      unusable: UnusableLabel[];
      reason?: Reason;
      basis?: Basis;
      evidence: Evidence;
    }
  | { kind: "efs.label"; status: "UNKNOWN"; reason: Reason; basis?: Basis; evidence: Evidence };

export interface SegmentName {
  word: string;
  id: TopicId;
  /** What to show: the label's text, or the word itself when nothing in the Lens labels it. */
  name: string;
  /** path: a label of this place itself; word: a label of the word (its page); none: no label, the word is shown. */
  source: "path" | "word" | "none";
  label?: Label;
  /** Unusable winners met for this segment (the place's own, then its word's), in order: reported, never shown. */
  unusable: UnusableLabel[];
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
  | {
      kind: "efs.topicName";
      /** The id names no topic (topicPath's ABSENT_PROVEN), or its words could not be read back (INVALID). */
      status: "ABSENT_PROVEN" | "INVALID" | "UNKNOWN";
      reason?: Reason;
      basis?: Basis;
      evidence: Evidence;
    };

/**
 * The Lens's listed authors: names and labels are never read from everyone (James 2026-12-03: a stranger never names a
 * thing for you), so the token is skipped (PM ruling 1, 2026-12-11). An empty array: the token alone, nothing to read.
 */
const lensOf = (efs: Efs, lens: LensInput | undefined): PrincipalId[] => {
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

/**
 * @internal One subject's label from its Lens winner per language (`winners[i]` for `langs[i]`; null or undefined:
 * no winner), the label rule with no chain. In the reader's order, a winner decides its own language only: an
 * admitted text/1 record is the label and ends the pick; anything else is an unusable winner, reported in order, and
 * the next language is tried, as is a language with no winner (none, or an earlier author's MASKED "no label"). A
 * later author's label for the same language is never asked: the winner is the chain's (LensReader.resolve's).
 */
export function pickLabel(
  langs: readonly string[],
  winners: readonly (Stated | null | undefined)[],
): LabelPick {
  const unusable: UnusableLabel[] = [];
  for (let li = 0; li < langs.length; li++) {
    const f = winners[li];
    if (!f) continue;
    const lang = langs[li] as string;
    if (f.value.kind === "text")
      return {
        label: { text: f.value.text, lang, author: f.author, record: f.value.record },
        unusable,
      };
    unusable.push({ lang, author: f.author, reason: "NOT_TEXT", value: f.value });
  }
  return { label: null, unusable };
}

/**
 * @internal Each subject's label under the Lens on one endpoint at the basis: the property read (valuesAt) at
 * (subject, label:<lang>) for every pair, then pickLabel per subject (each language's winner decides that language
 * only; an unusable one is reported and the next language tried).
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
  const labels = subjects.map((_, si) => pickLabel(langs, r.value.found.slice(si * n, si * n + n)));
  return { ok: true, value: { labels } };
}

/** What a topic or home is called under a Lens: its label in the reader's first language that has one. */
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
  const pick = r.value.labels[0] ?? { label: null, unusable: [] };
  return pick.label
    ? {
        kind: "efs.label",
        status: "PRESENT",
        label: pick.label,
        unusable: pick.unusable,
        basis,
        evidence,
      }
    : { kind: "efs.label", status: "ABSENT_PROVEN", unusable: pick.unusable, basis, evidence };
}

/**
 * Every segment's display name for a topic under a Lens (spec §3.5): a path-level label of that place, else the
 * word-level label (the word's page) in the reader's languages, else the word itself. The root segment's place is its
 * word's page, so its label is word-level. One batch of label reads; a topic named by id reads its words first.
 */
export async function topicName(
  efs: Efs,
  topic: readonly string[] | { kind: "topic"; id: Hex },
  o: NameOpts,
): Promise<TopicNameResult> {
  const t = topicTypesOf(efs.deployment);
  const principals = lensOf(efs, o.lens);
  const langs = langsOf(o.langs);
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
    words = (topic as readonly string[]).map((typed, i) => {
      const f = (o.fold ?? foldWord)(typed);
      if (!f.ok) throw misuse(`word ${i} does not fold (${f.rule})`, { index: i });
      const w = f.word;
      const c = checkWord(w);
      if (!c.ok)
        throw misuse(`word ${i} is not a word the chain admits (code ${c.code}: ${c.rule})`);
      return w;
    });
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
  // No depth cap: a topic is as deep as the chain holds, and the transport batches the reads (two subjects a word).
  const ids = pathIds(t, words).map((x) => lower(x) as TopicId);
  const pages = words.map((w) => lower(wordPageId(t, w)));
  // Subjects: every place below the root (path level), then every word's page (word level; the root is one).
  const placeSubjects = ids.slice(1);
  const subjects = [...placeSubjects, ...pages];
  // The token alone: no label is read, every segment is its word (the words' own read, if any, is the only one).
  if (principals.length === 0)
    return {
      kind: "efs.topicName",
      status: "PRESENT",
      segments: words.map((word, i) => ({
        word,
        id: ids[i] as TopicId,
        name: word,
        source: "none" as const,
        unusable: [],
      })),
      reason: noListedAuthors("topicName"),
      ...(extraBasis ? { basis: extraBasis } : {}),
      evidence: extra,
    };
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
    (s) => labelsAt(ctx, s, basis, principals, subjects, langs),
    o,
  );
  const evidence: Evidence = {
    attempts: [...extra.attempts, ...pin.evidence.attempts, ...r.attempts],
    requests: extra.requests + ctx.requests,
  };
  if (!r.ok) return { kind: "efs.topicName", status: "UNKNOWN", reason: r.reason, basis, evidence };
  const { labels } = r.value;
  const segments: SegmentName[] = words.map((word, i) => {
    const id = ids[i] as TopicId;
    // The place's own label first, else its word's (two subjects, so an unusable one at the place does not hide the
    // word's label; on one key, no later author's label is ever shown). Every unusable winner met is reported.
    const none: LabelPick = { label: null, unusable: [] };
    const pathPick = i === 0 ? none : (labels[i - 1] ?? none);
    const wordPick = labels[placeSubjects.length + i] ?? none;
    if (pathPick.label)
      return {
        word,
        id,
        name: pathPick.label.text,
        source: "path",
        label: pathPick.label,
        unusable: pathPick.unusable,
      };
    const unusable = [...pathPick.unusable, ...wordPick.unusable];
    if (wordPick.label)
      return {
        word,
        id,
        name: wordPick.label.text,
        source: "word",
        label: wordPick.label,
        unusable,
      };
    return { word, id, name: word, source: "none", unusable };
  });
  return { kind: "efs.topicName", status: "PRESENT", segments, basis, evidence };
}
