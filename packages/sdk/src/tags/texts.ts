// SPDX-License-Identifier: MIT
// Texts tagged at a topic (the tag release): a short text/1 record, stated in a topic with a TAG, as one save. A client
// may call it a comment, a note or a reply; here it is only "a text tagged at a topic".
//   planTextTag  the write: register the topic's missing words and paths (planTag's registration), publish the text/1
//                record unless the chain already has it (read in the plan's own records() batch), then TAG it there.
//                Refused before signing, in the chain's own grammar (TopicProfile.textRefusal, codes 20 to 23).
//   textsAt      the read: topicItems' listing (view, Lens, cursor, coverage, bounds, page laws), with each listed
//                thing's record and its authors read in one more batched round trip. A record has no author: two
//                authors who post the same text publish one record and tag it twice, so a row is one author's yes to
//                one text, and both authors show.
//   textAuthorsAt  a text's authors who say yes at a topic, a page at a time: reads on from a row's `authorsNext`.
import { decodeFunctionResult, encodeFunctionData, hexToBytes, toHex } from "viem";
import type { GuardMode } from "../actions/guard.js";
import type { SequencePartInput } from "../actions/sequence.js";
import type { CallRequest } from "../chain/basis.js";
import type { Basis, Session, Step } from "../chain/pool.js";
import type { RpcOutcome } from "../chain/rpc.js";
import { type Efs, type LensInput, lensArg } from "../client.js";
import { recordCall } from "../content/records.js";
import { type CallOpts, EfsFault, misuse, type Reason, reason } from "../core/errors.js";
import { type Hex, lower, type PrincipalId, uniquePrincipals } from "../core/hex.js";
import { utf8Encode } from "../core/platform.js";
import { type Ctx, EMPTY_BASIS, type Evidence } from "../files/bytes.js";
import { ledgerReadsAbi, ledgerViewsAbi, topicLookupReaderAbi } from "../generated/abis.js";
import { ACTION, PURPOSES, TOPICS } from "../generated/constants.js";
import { decodeScalars } from "../names/name.js";
import { positionKey, recordId } from "../protocol/keys.js";
import { chainStatus, headConsistent, headState, headsAtServed } from "../protocol/status.js";
import { callsIn } from "./filenames.js";
import { planTagWith, type TagPlace, type TagPlanOpts, type TagReview } from "./plan.js";
import {
  type BareRow,
  bounds,
  endpointFault,
  isAddressWord,
  type LookupCursor,
  type LookupPage,
  listing,
  lookupQuery,
  paged,
  placeId,
  type RawInfo,
  refusal,
  SCAN,
  type TopicCursor,
  type TopicPlace,
  topicPath,
} from "./read.js";
import {
  checkText,
  type TopicTypes,
  textRecordAction,
  textRecordId,
  topicTypesOf,
} from "./topics.js";

// ---- the text's size and grammar

/**
 * The most bytes a text holds: the text/1 Type's own limit on chain (TopicProfile.textRefusal refuses a longer one
 * with code 20), so a longer text is refused before signing, never reverted.
 */
export const TEXT_MAX_BYTES: number = TOPICS.textMax;

/** A text's size as the chain counts it: its UTF-8 bytes (a string is encoded; bytes are counted as given). */
export function textBytes(text: string | Uint8Array): number {
  if (typeof text === "string") return utf8Encode(text).length;
  if (text instanceof Uint8Array) return text.length;
  throw misuse("a text is a string or bytes");
}

/** Why a text can't be posted. The text codes are the chain's own (TopicProfile.textRefusal), mapped one to one. */
export type TextRefusalCode =
  /** Chain code 20, with no bytes. */
  | "TEXT_EMPTY"
  /** Chain code 20, past TEXT_MAX_BYTES. */
  | "TEXT_TOO_LONG"
  /**
   * Chain codes 21 (bytes that aren't strict UTF-8), 22 (a C0 or C1 control, or DEL) and 23 (a bidi control, an
   * invisible character or a noncharacter): `chainCode` says which.
   */
  | "TEXT_NOT_ALLOWED"
  /** You already tag this text here with a yes: posting it again would change nothing. */
  | "ALREADY_TAGGED"
  /** A topic given by id that the chain has no record of: there is nothing to tag it at (and no words to register). */
  | "TOPIC_ABSENT";

/** A refusal, with the text's size and the limit. */
export interface TextRefusal {
  code: TextRefusalCode;
  bytes: number;
  max: number;
  /** For TEXT_EMPTY, TEXT_TOO_LONG and TEXT_NOT_ALLOWED: the chain's code (20 to 23) and its rule. */
  chainCode?: number;
  rule?: string;
}

/** @internal The chain's text grammar as a refusal (null: the chain admits the text). */
export function textRefusal(text: string | Uint8Array): TextRefusal | null {
  const bytes = textBytes(text);
  const c = checkText(text);
  if (c.ok) return null;
  const code: TextRefusalCode =
    c.code === 20 ? (bytes === 0 ? "TEXT_EMPTY" : "TEXT_TOO_LONG") : "TEXT_NOT_ALLOWED";
  return { code, bytes, max: TEXT_MAX_BYTES, chainCode: c.code, rule: c.rule };
}

// ---- the write

export interface TextTagInput {
  /** Words (registered as needed), a registered topic by id, or a home. */
  topic: TopicPlace;
  text: string | Uint8Array;
}

export interface TextTagReview {
  kind: "efs.textTagReview";
  author: PrincipalId;
  place: TagReview["place"];
  /** The text as the record holds it, and its record id (textRecordId). */
  text: string;
  record: Hex;
  bytes: number;
  /** The save publishes the record (false: the chain already has it, from anyone, so the save only tags it). */
  publishes: boolean;
  /** The topics this save registers (each missing prefix, root first). */
  newTopics: TagReview["newTopics"];
  /** Records the save publishes: word pages, path records and the text. */
  records: number;
  parts: number;
  prompts: TagReview["prompts"];
  gas: TagReview["gas"];
}

export type TextTagPlanResult =
  | {
      kind: "efs.textTagPlan";
      status: "PLANNED";
      parts: SequencePartInput[];
      review: TextTagReview;
      basis: Basis;
    }
  /** Refused before signing; the text's own refusals need no read (no basis). */
  | ({ kind: "efs.textTagPlan"; status: "REFUSED"; basis?: Basis } & TextRefusal)
  | { kind: "efs.textTagPlan"; status: "TOO_LARGE"; reason: Reason }
  /** The chain could not be read (or answered something this SDK does not accept): nothing was decided. */
  | { kind: "efs.textTagPlan"; status: "UNKNOWN"; reason: Reason; basis?: Basis };

/** Words read back from the chain are used as they are: never folded again. */
const asRead = (w: string) => ({ ok: true as const, word: w });

/**
 * Plan "this text is in this topic": one reviewed save (planTag's, one publication for a topic whose words exist or a
 * short new path) that registers the topic's missing words and path records, publishes the text/1 record when the
 * chain lacks it, and tags it there. Its effect is "tags.tag" naming the topic and the record. Refused before signing:
 * TEXT_EMPTY, TEXT_TOO_LONG and TEXT_NOT_ALLOWED (the chain's codes 20 to 23, never a rule of the SDK's own);
 * ALREADY_TAGGED when you already say yes to this text there; TOPIC_ABSENT for an unregistered topic given by id.
 * Another author's same text is the same record: the save only tags it. Contract twin: EfsTopics' text record and tag
 * builders (a contract publishes the record and binds the TAG in one call).
 */
export async function planTextTag(
  efs: Efs,
  writer: { readonly principal: PrincipalId; readonly guard?: GuardMode },
  input: TextTagInput,
  o: TagPlanOpts = {},
): Promise<TextTagPlanResult> {
  const text = input?.text;
  const bytes = textBytes(text);
  const refused = textRefusal(text);
  if (refused) return { kind: "efs.textTagPlan", status: "REFUSED", ...refused };
  const t = topicTypesOf(efs.deployment);
  const c = checkText(text);
  if (!c.ok) throw new EfsFault("INVARIANT", "a text the chain admits was refused");
  const record = textRecordId(t, c.bytes);
  const rec = textRecordAction(t, c.bytes);
  const place = await tagPlaceOf(efs, input.topic, o);
  if (!place.ok) {
    if (place.absent)
      return {
        kind: "efs.textTagPlan",
        status: "REFUSED",
        code: "TOPIC_ABSENT",
        bytes,
        max: TEXT_MAX_BYTES,
        ...(place.basis ? { basis: place.basis } : {}),
      };
    return {
      kind: "efs.textTagPlan",
      status: "UNKNOWN",
      reason: place.reason,
      ...(place.basis ? { basis: place.basis } : {}),
    };
  }
  const r = await planTagWith(
    efs,
    writer,
    { topic: place.topic, targets: [{ kind: "record", id: record }] },
    { publish: [{ id: record, action: rec.action, body: rec.body, shape: "text/1" }], once: true },
    place.byId ? { ...o, fold: asRead } : o,
  );
  if (r.status === "REFUSED") {
    // The record is published by this save when absent, so TARGET_ABSENT can't be; `once` makes a yes UNCHANGED.
    if (r.refused.length !== 1 || r.refused[0]?.code !== "UNCHANGED")
      throw new EfsFault("INVARIANT", "a text tag was refused for a reason it can't have");
    return {
      kind: "efs.textTagPlan",
      status: "REFUSED",
      code: "ALREADY_TAGGED",
      bytes,
      max: TEXT_MAX_BYTES,
      basis: r.basis,
    };
  }
  if (r.status !== "PLANNED") return { ...r, kind: "efs.textTagPlan" };
  const publishes = r.parts.some((p) =>
    p.actions.some((a) => a.kind === ACTION.PUBLISH && lower(a.typeId) === t.text),
  );
  const review: TextTagReview = {
    kind: "efs.textTagReview",
    author: r.review.author,
    place: r.review.place,
    text: (decodeScalars(c.bytes) as { text: string }).text,
    record,
    bytes,
    publishes,
    newTopics: r.review.newTopics,
    records: r.review.records + (publishes ? 1 : 0),
    parts: r.review.parts,
    prompts: r.review.prompts,
    gas: r.review.gas,
  };
  return { kind: "efs.textTagPlan", status: "PLANNED", parts: r.parts, review, basis: r.basis };
}

/** The place as planTag takes it: words or a home as given; a topic by id read back to its words (topicPath). */
async function tagPlaceOf(
  efs: Efs,
  p: TopicPlace,
  o: CallOpts,
): Promise<
  | { ok: true; topic: TagPlace; byId: boolean }
  | { ok: false; absent: boolean; reason: Reason; basis?: Basis }
> {
  if (Array.isArray(p)) return { ok: true, topic: p, byId: false };
  const q = p as { kind?: string; id?: unknown };
  if (q?.kind === "home") return { ok: true, topic: p as TagPlace, byId: false };
  if (q?.kind !== "topic")
    throw misuse("a place is a list of words, { kind: 'topic', id } or { kind: 'home', address }");
  if (typeof q.id !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(q.id))
    throw misuse("a topic id is 32 bytes of hex");
  const got = await topicPath(efs, q.id as Hex, o);
  if (got.status === "PRESENT") return { ok: true, topic: got.words, byId: true };
  return {
    ok: false,
    absent: got.status === "ABSENT_PROVEN",
    reason:
      got.reason ?? reason("NOT_YET_DECIDABLE", "transient", `topicPath answered ${got.status}`),
    ...(got.basis ? { basis: got.basis } : {}),
  };
}

// ---- the read

export interface TextsOpts extends CallOpts {
  /** The Lens: whose yeses decide (Mine), or who may hide a text from Everyone ("not this"). */
  lens: LensInput;
  /** "everyone" (default): the Lens's yeses plus the public tier (shown wherever no Lens author has a stance). */
  view?: "everyone" | "mine";
  cursor?: TopicCursor;
  /**
   * The things the cursor remembers to remove repeats across pages (topicItems' `dedupMemory`: default 256, at least
   * 1, raisable). Past it a text listed again from an older filing shows again, and `dedup.state` says BOUNDED.
   */
  dedupMemory?: number;
  /**
   * Things listed on this page (default 20, so the page's second read is one batch at the default batch size: two
   * calls a thing). Capped at topicItems' per-call row bound (the gas model's `reads.maxRows` for the deployment), so
   * one list call can fill the page.
   */
  limit?: number;
  /**
   * Give each row `block`, the block that admitted its yes: three batched rounds after the page's batch, one call per
   * distinct admission (admission → its publication), then per distinct publication (its evidence: author and nonce;
   * then its view: the admission block). Default false: no read at all.
   */
  withBlock?: boolean;
  /**
   * Give each row `timestamp` too (implies withBlock): one eth_getBlockByNumber per distinct block, batched. The node's
   * header, for display: it decides nothing.
   */
  withTime?: boolean;
}

/** Why a listed text could not be shown. */
export type UnreadableText =
  /** The body served does not hash to the row's id, under text/1 or the Type the endpoint named. */
  | { code: "DIGEST_MISMATCH" }
  /** The ledger served no body for a record it names as text/1 (its status says why). */
  | { code: "BODY_UNREADABLE"; status: string }
  /** The record is text/1 and its body hashes to the id, but the chain's text grammar refuses it (its code). */
  | { code: "NOT_A_TEXT"; chainCode: number };

export interface TextRow {
  /** The text/1 record id. */
  id: Hex;
  /**
   * Who says yes to this text here: one row per author (the same text by two authors is two rows). Undefined only
   * with `authors: "PARTIAL"`, when no yes was found among the authors read (the text still shows).
   */
  author: PrincipalId | undefined;
  /** The listing entry (a binding ordinal) the text was listed at, newest first; an author's rows of one text share it. */
  entry: bigint;
  /** The text, from the record's body (checked against the id); undefined when `unreadable`. */
  text: string | undefined;
  unreadable?: UnreadableText;
  /** Everyone: the text's authors were not all read (past byName's pages), so it may have more rows than shown. */
  authors?: "PARTIAL";
  /** With `authors: "PARTIAL"`: where the authors read stopped. textAuthorsAt reads on from it (its `cursor`). */
  authorsNext?: LookupCursor;
  /**
   * The admission ordinal of this author's current yes for this text here (a repost after "not this" is the repost's).
   * Admission ordinals are global and increasing, so rows sort by post with no read. Read with the authors (byName's
   * row, or the Lens head), never an extra read. Undefined only when `author` is, or the row's deciding Lens author
   * was not among the authors read (with `authors: "PARTIAL"`).
   */
  admission: bigint | undefined;
  /** Everyone: the admission of this author's first statement at this text here (byName's), whatever came after. */
  firstAdmission?: bigint;
  /** With `withBlock`: the block that admitted `admission` (a contract can read it). Absent with no admission. */
  block?: bigint;
  /** With `withTime`: that block's timestamp (unix seconds), from the node's header: for display, decides nothing. */
  timestamp?: number;
}

export type TextsPage =
  | {
      kind: "efs.textsPage";
      status: "PRESENT";
      view: "everyone" | "mine";
      place: Hex;
      rows: readonly TextRow[];
      /** True only when the chain said the listing ended. A short or empty page is not the end. */
      finished: boolean;
      /** Absent only when the listing ended (the chain said so): a short or empty page with `next` reads on. */
      next?: TopicCursor;
      /**
       * topicItems' de-duplication by thing across pages. COMPLETE: no text repeats one already returned. BOUNDED:
       * past the cursor's memory (`dedupMemory`), a text may show again (all its rows).
       */
      dedup: { state: "COMPLETE" | "BOUNDED"; dropped: number };
      /**
       * COMPLETE only when the listing is whole from its origin in one call (topicItems' rule) and every text's
       * authors were read to the end. Never COMPLETE for a page that may be missing rows.
       */
      coverage: "COMPLETE" | "PARTIAL";
      /** Things listed here that are not text/1 records (files, folders, addresses, other records): skipped. */
      other: number;
      basis: Basis;
      evidence: Evidence;
    }
  | {
      kind: "efs.textsPage";
      /** UNKNOWN: nothing decided (never an empty page). INVALID: the reader refused the query. */
      status: "UNKNOWN" | "INVALID";
      view: "everyone" | "mine";
      place: Hex;
      reason: Reason;
      basis?: Basis;
      evidence: Evidence;
    };

/** The most authors one byName call returns (TopicLookupReader BY_NAME_MAX); past it a text's authors are PARTIAL. */
const AUTHORS_PAGE = 64;
const DEFAULT_LIMIT = 20;
/**
 * @internal Everyone: more byName pages read for a text whose authors so far include no yes (its newest 64 authors
 * all said "not this" or took theirs back). Each is one more round trip for the whole page, and only such a text needs
 * one; three more read 256 authors in all. Past them the text is still a row, its author unknown (`authors: "PARTIAL"`),
 * never dropped, and the row carries where the read stopped (`authorsNext`): textAuthorsAt reads on from it, a page at
 * a time, to the end of the text's authors. The bound is a page's cost, never a limit on what can be read.
 */
export const AUTHOR_PAGES_MORE = 3;

/**
 * @internal A texts page's coverage: COMPLETE only when its listing is (topicItems' rule) and every text's authors
 * were read to the end; a page that may be missing rows is never COMPLETE.
 */
export const textsCoverage = (
  listed: "COMPLETE" | "PARTIAL",
  authorsPartial: boolean,
): "COMPLETE" | "PARTIAL" => (listed === "COMPLETE" && !authorsPartial ? "COMPLETE" : "PARTIAL");

/**
 * A page of texts tagged at a place, newest first, under a Lens. The listing is topicItems' (its view, Lens, cursor,
 * coverage and bounds); each listed thing's record and its authors are then read in one batched round trip. A thing
 * that isn't a text/1 record is skipped and counted in `other`. A text whose body can't be read, or doesn't match its
 * id, is a row with `unreadable`, never dropped. A row is one author's yes: in Everyone every author who says yes
 * (strangers included), in Mine only the Lens's authors who do.
 */
export async function textsAt(efs: Efs, place: TopicPlace, o: TextsOpts): Promise<TextsPage> {
  if (!o || o.lens === undefined) throw misuse("textsAt needs a Lens");
  const view = o.view ?? "everyone";
  if (view !== "everyone" && view !== "mine") throw misuse('a texts view is "everyone" or "mine"');
  const limit = o.limit ?? DEFAULT_LIMIT;
  if (!Number.isSafeInteger(limit) || limit < 1)
    throw misuse("limit is a whole number of at least 1");
  const rows = Math.min(limit, bounds(efs).maxRows);
  const t = topicTypesOf(efs.deployment);
  const d = efs.deployment;
  const lookup = d.readers.topicLookup;
  if (!lookup)
    throw misuse("this deployment names no topic lookup reader (it predates the tag release)");
  // The listing resolves the same Lens (and refuses a bad one as MISUSE before any read).
  const lens = uniquePrincipals(lensArg(efs, o.lens).principals);
  // Set by the tail on each attempt (a failed-over attempt's values never survive: the tail runs once per attempt).
  let state = { other: 0, partial: false };
  const when: TimesOpts = {
    block: o.withBlock === true || o.withTime === true,
    time: o.withTime === true,
    cache: timesCache(),
  };
  const page = await listing<TextRow>(
    efs,
    place,
    {
      ...o,
      view,
      rows,
      ...(o.cursor ? { cursor: o.cursor } : {}),
    },
    {
      perCall: false,
      query: [{ read: "texts" }],
      run: async (s, basis, ctx, bare) => {
        const got = await textRowsAt(s, basis, ctx, t, lookup, bare, view, lens, when);
        if (!got.ok) return got;
        state = { other: got.value.other, partial: got.value.partial };
        return { ok: true, value: { rows: got.value.rows, filtered: 0 } };
      },
    },
  );
  if (page.status !== "PRESENT") return { ...page, kind: "efs.textsPage", view };
  return {
    kind: "efs.textsPage",
    status: "PRESENT",
    view,
    place: page.place,
    rows: page.rows,
    finished: page.finished,
    ...(page.next ? { next: page.next } : {}),
    dedup: page.dedup,
    coverage: textsCoverage(page.coverage, state.partial),
    other: state.other,
    basis: page.basis,
    evidence: page.evidence,
  };
}

type RawAuthor = {
  principalId: Hex;
  status: number;
  number: number;
  admission: bigint;
  firstAdmission: bigint;
};

/** @internal A yes's admission, and (Everyone) the author's first statement's there. */
export type Posted = { admission: bigint; firstAdmission?: bigint };

/** @internal What withBlock and withTime ask of the tail, and the reads they keep (by admission, by block). */
export interface TimesOpts {
  block?: boolean;
  time?: boolean;
  cache?: TimesCache;
}
/** @internal Blocks by admission and timestamps by block, kept across a page's tail calls (never across calls). */
export type TimesCache = { block: Map<bigint, bigint>; time: Map<bigint, number> };
/** @internal An empty TimesCache. */
export const timesCache = (): TimesCache => ({ block: new Map(), time: new Map() });

/** @internal The tail: each thing's record and its authors at the basis, in one batched round trip. */
export async function textRowsAt(
  s: Session,
  basis: Basis,
  ctx: Ctx,
  t: TopicTypes,
  lookup: Hex,
  bare: readonly BareRow[],
  view: "everyone" | "mine",
  lens: readonly PrincipalId[],
  when: TimesOpts = {},
): Promise<Step<{ rows: TextRow[]; other: number; partial: boolean }>> {
  const d = ctx.efs.deployment;
  // An address is never a record: no read.
  const asked = bare.filter((r) => !isAddressWord(r.thing));
  // Each thing's record and its authors: in Mine the Lens's own heads there (exact, every Lens author), in Everyone the
  // position's author list (byName, newest first).
  const authorsCall = (r: BareRow, next: Hex): CallRequest =>
    view === "mine"
      ? {
          to: d.readers.ledgerViews as `0x${string}`,
          data: encodeFunctionData({
            abi: ledgerViewsAbi,
            functionName: "headsAt",
            args: [d.ledger, lens as Hex[], r.position],
          }),
        }
      : byNameCall(lookup, r.position, next);
  const calls: CallRequest[] = asked.flatMap((r) => [recordCall(d, r.thing), authorsCall(r, "0x")]);
  ctx.requests += calls.length;
  const outs = calls.length ? await callsIn(s, basis.blockHash, calls) : [];
  const bodies: TextBody[] = [];
  const authors: AuthorsRead[] = [];
  for (const [i, r] of asked.entries()) {
    const b = decodeTextBody(t, r.thing, outs[2 * i]);
    if (!b.ok) return b;
    bodies.push(b.value);
    if (b.value.kind === "other") {
      authors.push({ yes: [], complete: true, next: "0x", at: new Map() });
      continue;
    }
    const a =
      view === "mine" ? decodeLensHeads(outs[2 * i + 1], lens) : decodeAuthors(outs[2 * i + 1]);
    if (!a.ok) return a;
    authors.push(a.value);
  }
  // Everyone: a text with no yes among the authors read so far reads on, a page at a time, to its first yes.
  for (let round = 0; round < AUTHOR_PAGES_MORE; round++) {
    const more = authors
      .map((a, i) => ({ a, i }))
      .filter(({ a, i }) => bodies[i]?.kind !== "other" && a.yes.length === 0 && !a.complete);
    if (more.length === 0) break;
    const mc = more.map(({ a, i }) =>
      byNameCall(lookup, (asked[i] as BareRow).position, a.next ?? "0x"),
    );
    ctx.requests += mc.length;
    const mo = await callsIn(s, basis.blockHash, mc);
    for (const [k, { a, i }] of more.entries()) {
      const got = decodeAuthors(mo[k]);
      if (!got.ok) return got;
      authors[i] = {
        yes: [...a.yes, ...got.value.yes],
        complete: got.value.complete,
        ...(got.value.next !== undefined ? { next: got.value.next } : {}),
        at: new Map([...a.at, ...got.value.at]),
      };
    }
  }
  const shaped = textRows(bare, asked, bodies, authors, view, lens, (position, next) => ({
    v: 1,
    query: lookupQuery(d, "byName", position),
    next,
  }));
  if (!shaped.ok || !(when.block || when.time)) return shaped;
  const timed = await rowTimes(s, basis, ctx, shaped.value.rows, when);
  return timed.ok ? { ok: true, value: { ...shaped.value, rows: timed.value } } : timed;
}

const fault = (detail: string): Step<never> => ({
  ok: false,
  retryElsewhere: true,
  reason: reason("RPC_ERROR", "transient", detail),
});
const unreached = (out: RpcOutcome | undefined): Step<never> => ({
  ok: false,
  retryElsewhere: true,
  reason: out && !out.ok ? out.reason : reason("RPC_UNAVAILABLE", "transient"),
});
const distinct = (xs: readonly bigint[]): bigint[] => [...new Set(xs)];

/**
 * @internal withBlock and withTime: each row's admission block (and its timestamp), at the page's basis. The hop is
 * three reads, each batched over what is distinct and not cached: LedgerReads.admission(ordinal) gives its publication;
 * LedgerReads.evidence(publication) its author and nonce (the author must be the row's); LedgerViews.publication
 * (author, nonce) its admissionBlock (no later than the basis). Then eth_getBlockByNumber per distinct block for the
 * timestamp. A reply that doesn't decode, isn't PRESENT or contradicts the row fails over.
 */
async function rowTimes(
  s: Session,
  basis: Basis,
  ctx: Ctx,
  rows: readonly TextRow[],
  when: TimesOpts,
): Promise<Step<TextRow[]>> {
  const d = ctx.efs.deployment;
  const cache = when.cache ?? timesCache();
  const owner = new Map<bigint, PrincipalId>();
  for (const r of rows)
    if (r.admission !== undefined && r.author !== undefined) owner.set(r.admission, r.author);
  const want = distinct([...owner.keys()].filter((a) => !cache.block.has(a)));
  if (want.length) {
    // 1. each admission's publication
    const c1 = want.map(
      (a): CallRequest => ({
        to: d.readers.ledgerReads as `0x${string}`,
        data: encodeFunctionData({
          abi: ledgerReadsAbi,
          functionName: "admission",
          args: [d.ledger, a],
        }),
      }),
    );
    ctx.requests += c1.length;
    const o1 = await callsIn(s, basis.blockHash, c1);
    const pubOf = new Map<bigint, bigint>();
    for (const [i, a] of want.entries()) {
      const out = o1[i];
      if (!out?.ok) return unreached(out);
      try {
        const [st, r] = decodeFunctionResult({
          abi: ledgerReadsAbi,
          functionName: "admission",
          data: out.result as Hex,
        }) as unknown as [number, { publication: bigint }];
        if (chainStatus(st) !== "PRESENT" || r.publication === 0n)
          return fault(`admission(${a}) answered no publication`);
        pubOf.set(a, r.publication);
      } catch {
        return fault("admission() did not decode");
      }
    }
    // 2. each publication's evidence: its author and nonce
    const pubs = distinct([...pubOf.values()]);
    const c2 = pubs.map(
      (p): CallRequest => ({
        to: d.readers.ledgerReads as `0x${string}`,
        data: encodeFunctionData({
          abi: ledgerReadsAbi,
          functionName: "evidence",
          args: [d.ledger, p],
        }),
      }),
    );
    ctx.requests += c2.length;
    const o2 = await callsIn(s, basis.blockHash, c2);
    const ev = new Map<bigint, { principalId: Hex; nonce: bigint }>();
    for (const [i, p] of pubs.entries()) {
      const out = o2[i];
      if (!out?.ok) return unreached(out);
      try {
        const [st, e] = decodeFunctionResult({
          abi: ledgerReadsAbi,
          functionName: "evidence",
          data: out.result as Hex,
        }) as unknown as [number, { principalId: Hex; nonce: bigint }];
        if (chainStatus(st) !== "PRESENT") return fault(`evidence(${p}) answered no publication`);
        ev.set(p, { principalId: lower(e.principalId), nonce: e.nonce });
      } catch {
        return fault("evidence() did not decode");
      }
    }
    for (const [a, p] of pubOf)
      if ((ev.get(p) as { principalId: Hex }).principalId !== lower(owner.get(a) as Hex))
        return fault("a row's admission is in another author's publication");
    // 3. each publication's admission block
    const c3 = pubs.map((p): CallRequest => {
      const e = ev.get(p) as { principalId: Hex; nonce: bigint };
      return {
        to: d.readers.ledgerViews as `0x${string}`,
        data: encodeFunctionData({
          abi: ledgerViewsAbi,
          functionName: "publication",
          args: [d.ledger, e.principalId, e.nonce],
        }),
      };
    });
    ctx.requests += c3.length;
    const o3 = await callsIn(s, basis.blockHash, c3);
    const blockOf = new Map<bigint, bigint>();
    for (const [i, p] of pubs.entries()) {
      const out = o3[i];
      if (!out?.ok) return unreached(out);
      try {
        const [st, v] = decodeFunctionResult({
          abi: ledgerViewsAbi,
          functionName: "publication",
          data: out.result as Hex,
        }) as unknown as [number, { ordinal: bigint; admissionBlock: bigint }];
        if (chainStatus(st) !== "PRESENT" || v.ordinal !== p)
          return fault(`publication view for ${p} answered another publication`);
        if (v.admissionBlock === 0n || v.admissionBlock > basis.blockNumber)
          return fault("a publication admitted after the page's block");
        blockOf.set(p, v.admissionBlock);
      } catch {
        return fault("publication() did not decode");
      }
    }
    for (const [a, p] of pubOf) cache.block.set(a, blockOf.get(p) as bigint);
  }
  if (when.time) {
    const blocks = distinct(
      [...owner.keys()].map((a) => cache.block.get(a) as bigint).filter((b) => !cache.time.has(b)),
    );
    const size = s.port.maxBatch ?? 40;
    for (let i = 0; i < blocks.length; i += size) {
      const slice = blocks.slice(i, i + size);
      ctx.requests += slice.length;
      const outs = await s.send(
        slice.map((b) => ({ method: "eth_getBlockByNumber", params: [toHex(b), false] })),
      );
      for (const [k, b] of slice.entries()) {
        const out = outs[k];
        if (!out?.ok) return unreached(out);
        const h = out.result as { number?: unknown; timestamp?: unknown } | null;
        if (typeof h?.number !== "string" || typeof h.timestamp !== "string")
          return fault("eth_getBlockByNumber: no header");
        if (BigInt(h.number) !== b)
          return fault("eth_getBlockByNumber: a header for another block");
        cache.time.set(b, Number(BigInt(h.timestamp)));
      }
    }
  }
  return {
    ok: true,
    value: rows.map((r) => {
      if (r.admission === undefined || r.author === undefined) return r;
      const block = cache.block.get(r.admission) as bigint;
      return {
        ...r,
        block,
        ...(when.time ? { timestamp: cache.time.get(block) as number } : {}),
      };
    }),
  };
}

/** @internal What a listed thing's record() reply says it is. */
export type TextBody =
  | { kind: "text"; text: string }
  | { kind: "other" }
  | { kind: "unreadable"; unreadable: UnreadableText };

/**
 * @internal One record() reply for a listed thing: a text when its body is a text/1 record of exactly this id (the id
 * checked as textRecordId of the body, whatever Type the endpoint names); "other" when the ledger proves no record
 * has the id (a file, a folder subject) or the body is a record of another Type with this id; "unreadable" for a body
 * that hashes to the id under neither, or no body for a record the ledger names as text/1. A reply that doesn't decode,
 * or a ledger that can't decide, fails over.
 */
export function decodeTextBody(
  t: TopicTypes,
  id: Hex,
  out: RpcOutcome | undefined,
): Step<TextBody> {
  if (!out?.ok)
    return {
      ok: false,
      retryElsewhere: true,
      reason: out && !out.ok ? out.reason : reason("RPC_UNAVAILABLE", "transient"),
    };
  let st: number;
  let typeId: Hex;
  let body: Hex;
  try {
    const got = decodeFunctionResult({
      abi: ledgerReadsAbi,
      functionName: "record",
      data: out.result as Hex,
    }) as unknown as [number, { typeId: Hex }, Hex];
    st = Number(got[0]);
    typeId = lower(got[1].typeId);
    body = got[2];
  } catch {
    return {
      ok: false,
      retryElsewhere: true,
      reason: reason("RPC_ERROR", "transient", "record() did not decode"),
    };
  }
  const cs = chainStatus(st);
  if (cs === "ABSENT_PROVEN") return { ok: true, value: { kind: "other" } };
  if (cs === "UNKNOWN" || cs === "BASIS_STALE")
    return {
      ok: false,
      retryElsewhere: true,
      reason: reason("NOT_YET_DECIDABLE", "transient", `record() answered ${cs}`),
    };
  const textType = typeId === lower(t.text);
  if (cs !== "PRESENT")
    return {
      ok: true,
      value: textType
        ? { kind: "unreadable", unreadable: { code: "BODY_UNREADABLE", status: cs } }
        : { kind: "other" },
    };
  const bytes = hexToBytes(body);
  if (lower(recordId(t.text, bytes)) === lower(id)) {
    const c = checkText(bytes);
    if (!c.ok)
      return {
        ok: true,
        value: { kind: "unreadable", unreadable: { code: "NOT_A_TEXT", chainCode: c.code } },
      };
    return {
      ok: true,
      value: { kind: "text", text: (decodeScalars(bytes) as { text: string }).text },
    };
  }
  // (a body that hashes under text/1 was taken above, so this is a record of another Type)
  if (lower(recordId(typeId, bytes)) === lower(id)) return { ok: true, value: { kind: "other" } };
  return { ok: true, value: { kind: "unreadable", unreadable: { code: "DIGEST_MISMATCH" } } };
}

/**
 * @internal A text's authors as read: those who say yes now (byName: newest first; Mine: in Lens order), whether that
 * is all of them, and byName's continuation when it is not.
 */
export type AuthorsRead = {
  yes: PrincipalId[];
  complete: boolean;
  next?: Hex;
  /** Each yes's admission (and, from byName, the author's first statement's there). */
  at: ReadonlyMap<PrincipalId, Posted>;
};

const byNameCall = (lookup: Hex, position: Hex, next: Hex): CallRequest => ({
  to: lookup as `0x${string}`,
  data: encodeFunctionData({
    abi: topicLookupReaderAbi,
    functionName: "byName",
    args: [position, EMPTY_BASIS, next, AUTHORS_PAGE],
  }),
});

type RawHead = { state: number; revision: bigint; admission: bigint };
/**
 * @internal One headsAt reply over the Lens (Mine): each Lens author's own head at the position, so the yeses are
 * exact and whole (every Lens author is asked, none can be left out). A status it doesn't serve, a head per author
 * missing, or a state its revision contradicts fails over.
 */
export function decodeLensHeads(
  out: RpcOutcome | undefined,
  lens: readonly PrincipalId[],
): Step<AuthorsRead> {
  if (!out?.ok)
    return {
      ok: false,
      retryElsewhere: true,
      reason: out && !out.ok ? out.reason : reason("RPC_UNAVAILABLE", "transient"),
    };
  let st: number;
  let all: readonly RawHead[];
  try {
    const got = decodeFunctionResult({
      abi: ledgerViewsAbi,
      functionName: "headsAt",
      data: out.result as Hex,
    }) as unknown as [number, unknown, number, readonly RawHead[]];
    st = Number(got[0]);
    all = got[3];
  } catch {
    return {
      ok: false,
      retryElsewhere: true,
      reason: reason("RPC_ERROR", "transient", "headsAt did not decode"),
    };
  }
  const bad = (detail: string): Step<never> => ({
    ok: false,
    retryElsewhere: true,
    reason: reason("RPC_ERROR", "transient", detail),
  });
  if (!headsAtServed(st)) return bad(`headsAt (status ${st})`);
  if (all.length !== lens.length) return bad("headsAt (one head per Lens author)");
  const yes: PrincipalId[] = [];
  const at = new Map<PrincipalId, Posted>();
  for (const [i, h] of all.entries()) {
    if (!headConsistent(h.state, h.revision))
      return bad("headsAt (a state its revision contradicts)");
    if (headState(h.state) === "BOUND") {
      if (BigInt(h.admission) === 0n) return bad("headsAt (a bound head with no admission)");
      yes.push(lens[i] as PrincipalId);
      at.set(lens[i] as PrincipalId, { admission: BigInt(h.admission) });
    }
  }
  return { ok: true, value: { yes, complete: true, next: "0x", at } };
}

/**
 * byName's authors who say yes now (BOUND, with a number of 0 or more), in its order, each with its admission and
 * first admission; a bound negative, or a bound author with no admission, fails over.
 */
function yesOf(
  raw: readonly RawAuthor[],
): Step<{ yes: PrincipalId[]; at: Map<PrincipalId, Posted> }> {
  const yes: PrincipalId[] = [];
  const at = new Map<PrincipalId, Posted>();
  for (const a of raw) {
    const st = chainStatus(a.status);
    if (st !== "PRESENT") continue;
    if (Number(a.number) < 0) return fault("byName: a bound author with a negative number");
    if (BigInt(a.admission) === 0n) return fault("byName: a bound author with no admission");
    const p = lower(a.principalId) as PrincipalId;
    yes.push(p);
    at.set(p, { admission: BigInt(a.admission), firstAdmission: BigInt(a.firstAdmission) });
  }
  return { ok: true, value: { yes, at } };
}

export interface TextAuthorsOpts extends CallOpts {
  /** Authors read per call (default 64, at most 64: the lookup reader's own page; more by `cursor`). Else MISUSE. */
  limit?: number;
  /** A page's `next`, or a texts row's `authorsNext`: reads on from where it stopped. */
  cursor?: LookupCursor;
}

/**
 * A text's authors who say yes at a place, newest first, a page at a time (the lookup reader's byName list at the
 * text's TAG position). An author who said "not this" or took theirs back is read past, not shown, so a page may hold
 * fewer than it read, or none, and still not be the end: only `finished` ends it. No Lens: every author is listed
 * (Everyone's rows). Reads on from a texts row's `authorsNext` (AUTHOR_PAGES_MORE) or a page's `next`.
 */
export function textAuthorsAt(
  efs: Efs,
  place: TopicPlace,
  id: Hex,
  o: TextAuthorsOpts = {},
): Promise<LookupPage<PrincipalId>> {
  if (!/^0x[0-9a-fA-F]{64}$/.test(id)) throw misuse("a text id is 32 bytes of hex");
  const position = lower(positionKey(PURPOSES.tag, placeId(efs, place).id, lower(id)));
  return paged<PrincipalId, RawAuthor>(
    efs,
    "byName",
    position,
    { ...o, limit: o.limit ?? AUTHORS_PAGE },
    async (_s, _b, _c, raw) => {
      const yes = yesOf(raw);
      return yes.ok ? { ok: true, value: { rows: yes.value.yes, notOwnFold: 0 } } : yes;
    },
  );
}

/** @internal One byName reply: its refusals fail over; each author's yes is BOUND with a number of 0 or more. */
export function decodeAuthors(out: RpcOutcome | undefined): Step<AuthorsRead> {
  if (!out?.ok)
    return {
      ok: false,
      retryElsewhere: true,
      reason: out && !out.ok ? out.reason : reason("RPC_UNAVAILABLE", "transient"),
    };
  let info: RawInfo;
  let raw: readonly RawAuthor[];
  try {
    [info, raw] = decodeFunctionResult({
      abi: topicLookupReaderAbi,
      functionName: "byName",
      data: out.result as Hex,
    }) as unknown as [RawInfo, readonly RawAuthor[]];
  } catch {
    return {
      ok: false,
      retryElsewhere: true,
      reason: reason("RPC_ERROR", "transient", "byName did not decode"),
    };
  }
  const fault = endpointFault(Number(info.q.status)) ?? refusal(Number(info.q.status))?.reason;
  if (fault) return { ok: false, retryElsewhere: true, reason: fault };
  const scan = SCAN[Number(info.scanStatus)];
  if (!scan)
    return {
      ok: false,
      retryElsewhere: true,
      reason: reason("RPC_ERROR", "transient", "byName: an unknown scan status"),
    };
  const got = yesOf(raw);
  if (!got.ok) return got;
  const { yes, at } = got.value;
  if (scan !== "EXHAUSTED" && (info.next === "0x" || info.next.length <= 2))
    return {
      ok: false,
      retryElsewhere: true,
      reason: reason(
        "RPC_ERROR",
        "transient",
        "byName: a page that is not the end gave no resume point",
      ),
    };
  return { ok: true, value: { yes, complete: scan === "EXHAUSTED", next: info.next, at } };
}

/**
 * @internal A page's rows from its listing and the reads of each asked thing (`asked`: the listed things that are not
 * addresses, in order). Each text is one row per author who says yes (Mine: only the Lens's authors), the row's own
 * deciding Lens author always among them; a thing that isn't a text counts in `other`. With every author read, Everyone
 * must list exactly the row's `yes` count and Mine its deciding author: else the endpoint lies (fail over).
 */
export function textRows(
  bare: readonly BareRow[],
  asked: readonly BareRow[],
  bodies: readonly TextBody[],
  authors: readonly AuthorsRead[],
  view: "everyone" | "mine",
  lens: readonly PrincipalId[],
  /** The cursor textAuthorsAt reads on from, at a position from where its authors stopped. */
  cursorOf: (position: Hex, next: Hex) => LookupCursor,
): Step<{ rows: TextRow[]; other: number; partial: boolean }> {
  const rows: TextRow[] = [];
  let other = bare.length - asked.length;
  let partial = false;
  const lie = (detail: string): Step<never> => ({
    ok: false,
    retryElsewhere: true,
    reason: reason("RPC_ERROR", "transient", detail),
  });
  for (const [i, r] of asked.entries()) {
    const b = bodies[i] as TextBody;
    if (b.kind === "other") {
      other++;
      continue;
    }
    const a = authors[i] as AuthorsRead;
    const decider = r.decider.kind === "lens" ? r.decider.author : undefined;
    if (a.complete) {
      if (view === "everyone" && r.yes !== undefined && BigInt(a.yes.length) !== r.yes)
        return lie("byName lists a different number of yeses than the listing");
      if (decider !== undefined && !a.yes.includes(decider))
        return lie("byName does not list the row's deciding author as a yes");
    } else if (a.next === undefined || a.next.length <= 2)
      return lie("an author list that is not whole gave no resume point");
    else partial = true;
    const who: (PrincipalId | undefined)[] =
      view === "mine" ? a.yes.filter((p) => lens.includes(p)) : [...a.yes];
    if (decider !== undefined && !who.includes(decider)) who.push(decider);
    // A text shows: with no yes among the authors read (past the pages read), once, its author unknown.
    if (who.length === 0) who.push(undefined);
    for (const author of who) {
      const posted = author === undefined ? undefined : a.at.get(author);
      rows.push({
        id: r.thing,
        author,
        entry: r.entry,
        text: b.kind === "text" ? b.text : undefined,
        ...(b.kind === "unreadable" ? { unreadable: b.unreadable } : {}),
        ...(a.complete
          ? {}
          : { authors: "PARTIAL" as const, authorsNext: cursorOf(r.position, a.next as Hex) }),
        admission: posted?.admission,
        ...(posted?.firstAdmission !== undefined ? { firstAdmission: posted.firstAdmission } : {}),
      });
    }
  }
  return { ok: true, value: { rows, other, partial } };
}
