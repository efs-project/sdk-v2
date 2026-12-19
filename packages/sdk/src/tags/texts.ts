// SPDX-License-Identifier: MIT
// Texts tagged at a topic (the tag release): a short text/1 record, stated in a topic with a TAG, as one save. A client
// may call it a comment, a note or a reply; here it is only "a text tagged at a topic".
//   planTextTag  the write: register the topic's missing words and paths (planTag's registration), publish the text/1
//                record unless the chain already has it (read in the plan's own records() batch), then TAG it there.
//                Refused before signing, in the chain's own grammar (TopicProfile.textRefusal, codes 20 to 23).
//   textsAt      the read: topicItems' listing (Lens and tier, cursor, coverage, bounds, page laws), with each listed
//                thing's record and its authors read in one more batched round trip. A Lens of authors reads their
//                yeses alone; a Lens ending with EVERYONE reads them, then everyone's texts no listed author decides. A record has no author: two
//                authors who post the same text publish one record and tag it twice, so a row is one author's yes to
//                one text, and both authors show.
//   textAuthorsAt  a text's authors who say yes at a topic, a page at a time: reads on from a row's `authorsNext`.

import { decodeFunctionResult, encodeFunctionData, hexToBytes } from "viem";
import type { DiscardAdvisory, PlannerWriter } from "../actions/advisory.js";
import type { SequencePartInput } from "../actions/sequence.js";
import type { CallRequest } from "../chain/basis.js";
import type { Basis, Session, Step } from "../chain/pool.js";
import type { RpcOutcome } from "../chain/rpc.js";
import {
  type Efs,
  type EveryoneUnfinished,
  type LensInput,
  lensArg,
  splitLens,
} from "../client.js";
import { recordCall } from "../content/records.js";
import { type CallOpts, EfsFault, misuse, type Reason, reason } from "../core/errors.js";
import { type Hex, lower, type PrincipalId } from "../core/hex.js";
import { utf8Encode } from "../core/platform.js";
import { type Ctx, EMPTY_BASIS, type Evidence } from "../files/bytes.js";
import { ledgerReadsAbi, ledgerViewsAbi, topicLookupReaderAbi } from "../generated/abis.js";
import { ACTION, PURPOSES, TOPICS } from "../generated/constants.js";
import { foldLoaded, foldReady } from "../names/fold.js";
import { decodeScalars } from "../names/name.js";
import { positionKey, recordId } from "../protocol/keys.js";
import { chainStatus, headConsistent, headState, headsAtServed } from "../protocol/status.js";
import { callsIn } from "./filenames.js";
import type { PlacementReview } from "./mark-walk.js";
import { canRead, type Meter, withPin } from "./paging.js";
import {
  type PositiveTagPlanOpts,
  planTagWith,
  type TagExtra,
  type TagPlace,
  type TagReview,
} from "./plan.js";
import {
  type BareRow,
  bounds,
  endpointFault,
  isAddressWord,
  type LookupCursor,
  type LookupPage,
  listing,
  lookupQuery,
  lookupUnknown,
  paged,
  placeId,
  type RawInfo,
  rawView,
  refusal,
  SCAN,
  type TopicCursor,
  type TopicPlace,
  type TopicTier,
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

/** What fitText kept: the prefix, its UTF-8 size, and whether anything was removed. */
export interface FittedText {
  text: string;
  bytes: number;
  cut: boolean;
}

type GraphemeSegmenter = new (
  locales: undefined,
  o: { granularity: "grapheme" },
) => { segment(text: string): Iterable<{ segment: string }> };

/**
 * The longest prefix of `text` whose UTF-8 size is at most `maxBytes`, cut only between extended grapheme clusters
 * (Intl.Segmenter, granularity "grapheme"), so an emoji sequence, a flag, a keycap or a letter with its combining marks
 * is kept whole or dropped whole. For display and for fitting a field, e.g. a comment to TEXT_MAX_BYTES. It decides no
 * identity: where it cuts follows the runtime's Unicode version (Intl.Segmenter's data), so two runtimes may cut one
 * text differently. It does not check text/1's grammar: a cut text can still be refused by planTextTag (a line
 * separator, say). Sizes are counted as textBytes counts them. MISUSE when `maxBytes` is not a non-negative integer,
 * and when the runtime has no Intl.Segmenter (never a cut by code point instead).
 *
 * The cut does not balance direction controls: it can keep an isolate or embedding opener (U+2066..U+2068,
 * U+202A..U+202E) and drop its closer, so the kept prefix can carry an unclosed RLI or RLO. That is the stored text's
 * own state as much as the cut's: a reader shows ANY text/1 (cut or not) in its own isolating element (`<bdi>`, or
 * `dir="auto"` with `unicode-bidi: isolate`) AND from a display-only copy whose unclosed openers are closed (a PDI per
 * open isolate, a PDF per open embedding or override); the stored text is never changed. See "Showing a stored text"
 * in docs/design/tags-0.1.md.
 */
export function fitText(text: string, maxBytes: number): FittedText {
  if (typeof text !== "string") throw misuse("fitText's text is a string");
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw misuse("maxBytes is a non-negative integer", { maxBytes });
  }
  const Segmenter = (globalThis as { Intl?: { Segmenter?: GraphemeSegmenter } }).Intl?.Segmenter;
  if (typeof Segmenter !== "function") {
    throw misuse("fitText needs Intl.Segmenter (grapheme segmentation); this runtime has none");
  }
  const whole = textBytes(text);
  if (whole <= maxBytes) return { text, bytes: whole, cut: false };
  let bytes = 0;
  let end = 0;
  for (const { segment } of new Segmenter(undefined, { granularity: "grapheme" }).segment(text)) {
    const size = textBytes(segment);
    if (bytes + size > maxBytes) break;
    bytes += size;
    end += segment.length;
  }
  return { text: text.slice(0, end), bytes, cut: true };
}

/** Why a text can't be posted. The text codes are the chain's own (TopicProfile.textRefusal), mapped one to one. */
export type TextRefusalCode =
  /** Chain code 20, with no bytes. */
  | "TEXT_EMPTY"
  /** Chain code 20, past TEXT_MAX_BYTES. */
  | "TEXT_TOO_LONG"
  /**
   * Chain codes 21 (bytes that aren't strict UTF-8), 22 (a control other than tab: C0 with LF and CR, DEL, C1) and 23
   * (U+2028, U+2029 or a noncharacter): `chainCode` says which. Since the raw-text release (contracts 06c8d97) a
   * direction control, an invisible or format character, a tag character, U+FFFD and private use are admitted.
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

export interface TextTagReview extends PlacementReview {
  kind: "efs.textTagReview";
  author: PrincipalId;
  place: TagReview["place"];
  /** The text as the record holds it, and its record id (textRecordId). */
  text: string;
  record: Hex;
  bytes: number;
  /** The save publishes this exact post (false: the chain already has it, from anyone). */
  publishes: boolean;
  /** Typed forms kept on word pages. Empty when the topic was given by ID or as a home. */
  typedLabels: TagReview["typedLabels"];
  /** The topics this save registers (each missing prefix, root first). */
  newTopics: TagReview["newTopics"];
  /** Records published: registration, typed forms and the post. Count shared bytes only once. */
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
      /**
       * This journal's discarded-attempt advisory for the writer's account, read last (writer.discardAdvisory): outside
       * the parts, which no advisory changes. Show its line above the save while `active` is not empty, and hand it to
       * runSequence as `reviewedAdvisory`.
       */
      advisory: DiscardAdvisory;
    }
  /** Refused before signing; the text's own refusals need no read (no basis). */
  | ({ kind: "efs.textTagPlan"; status: "REFUSED"; basis?: Basis } & TextRefusal)
  | { kind: "efs.textTagPlan"; status: "TOO_LARGE"; reason: Reason }
  /** The chain could not be read (or answered something this SDK does not accept): nothing was decided. */
  | { kind: "efs.textTagPlan"; status: "UNKNOWN"; reason: Reason; basis?: Basis };

/** Words read back from the chain are used as they are: never folded again. */
const asRead = (w: string) => ({ ok: true as const, word: w });

/**
 * Plan "this text is in this topic": register and mark the path as for planTag, then publish the text/1 record
 * if missing in the same publication as its TAG. Its effect is "tags.tag" naming the topic and the record. Refused before signing:
 * TEXT_EMPTY, TEXT_TOO_LONG and TEXT_NOT_ALLOWED (the chain's codes 20 to 23, never a rule of the SDK's own);
 * ALREADY_TAGGED when you already say yes to this text there; TOPIC_ABSENT for an unregistered topic given by id.
 * Another author's same text is the same record: the save won't republish it. Contract twin: EfsTopics' text record and tag
 * builders (a contract publishes the record and binds the TAG in one call).
 */
export async function planTextTag(
  efs: Efs,
  writer: PlannerWriter,
  input: TextTagInput,
  o: PositiveTagPlanOpts = {},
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
    {
      publish: [{ id: record, action: rec.action, body: rec.body, shape: "text/1" }],
      once: true,
      ...(place.pin ? { pin: place.pin } : {}),
    },
    // Recovered words are not typed input, even if the caller opts in to keeping typed forms.
    place.pin ? { ...o, fold: asRead, keepTyped: false } : o,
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
    p.actions.some(
      (a, i) => a.kind === ACTION.PUBLISH && lower(a.typeId) === t.text && p.bodies[i] === rec.body,
    ),
  );
  const review: TextTagReview = {
    kind: "efs.textTagReview",
    author: r.review.author,
    place: r.review.place,
    text: (decodeScalars(c.bytes) as { text: string }).text,
    record,
    bytes,
    publishes,
    typedLabels: r.review.typedLabels,
    marks: r.review.marks,
    hiddenAbove: r.review.hiddenAbove,
    unguarded: r.review.unguarded,
    newTopics: r.review.newTopics,
    records: r.review.records + (publishes ? 1 : 0),
    parts: r.review.parts,
    prompts: r.review.prompts,
    gas: r.review.gas,
  };
  return {
    kind: "efs.textTagPlan",
    status: "PLANNED",
    parts: r.parts,
    review,
    basis: r.basis,
    advisory: r.advisory,
  };
}

/** The place as planTag takes it: words or a home as given; a topic by id read back to its words (topicPath). */
async function tagPlaceOf(
  efs: Efs,
  p: TopicPlace,
  o: CallOpts,
): Promise<
  | { ok: true; topic: TagPlace; pin?: TagExtra["pin"] }
  | { ok: false; absent: boolean; reason: Reason; basis?: Basis }
> {
  if (Array.isArray(p)) return { ok: true, topic: p };
  const q = p as { kind?: string; id?: unknown };
  if (q?.kind === "home") return { ok: true, topic: p as TagPlace };
  if (q?.kind !== "topic")
    throw misuse("a place is a list of words, { kind: 'topic', id } or { kind: 'home', address }");
  if (typeof q.id !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(q.id))
    throw misuse("a topic id is 32 bytes of hex");
  const pin = await efs.at("latest", o);
  if (pin.status !== "VERIFIED")
    return {
      ok: false,
      absent: false,
      reason: pin.status === "UNKNOWN" ? pin.reason : reason("NOT_VERIFIED_DEPLOYMENT", "never"),
    };
  const got = await topicPath(efs, q.id as Hex, withPin(o, pin.basis, pin.live));
  if (got.status === "PRESENT") return { ok: true, topic: got.words, pin };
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
  /**
   * The Lens: whose yeses show (its listed authors'), and, ending with EVERYONE, then everyone's texts no listed author
   * decides (a listed author's "not this" hides a text from everyone's tier too). `view` is gone (S2): the Lens decides.
   */
  lens: LensInput;
  cursor?: TopicCursor;
  /** List entries this page may read at most (topicItems' `entries`). */
  entries?: number;
  /**
   * A Lens ending with EVERYONE: the most reads (eth_calls) this call makes (topicItems' `budget`: default
   * DEFAULT_TAG_BUDGET; at least one step a call). Ignored without the token.
   */
  budget?: number;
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
  /**
   * By an author who is not one of the Lens's listed authors: in the everyone tier (a Lens ending with EVERYONE), an
   * author outside the Lens (or, with no author read, a text no listed author decided).
   */
  fromEveryone?: true;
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
  /** The everyone tier: the text's authors were not all read (past byName's pages), so it may have more rows. */
  authors?: "PARTIAL";
  /** With `authors: "PARTIAL"`: where the authors read stopped. textAuthorsAt reads on from it (its `cursor`). */
  authorsNext?: LookupCursor;
}

export type TextsPage =
  | {
      kind: "efs.textsPage";
      status: "PRESENT";
      /** The tier this page read: "lens" the listed authors' texts, "everyone" everyone's (topicItems' tiers). */
      tier: TopicTier;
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
       * COMPLETE only on the page that ends the listing, when every reader call of it from its origin (both tiers)
       * was vouched for (topicItems' rule) and every text's authors on every page were read to the end. Never
       * COMPLETE for a page that may be missing rows.
       */
      coverage: "COMPLETE" | "PARTIAL";
      /** Things listed here that are not text/1 records (files, folders, addresses, other records): skipped. */
      other: number;
      basis: Basis;
      evidence: Evidence;
    }
  | {
      kind: "efs.textsPage";
      /**
       * UNKNOWN: nothing decided (never an empty page). INVALID: the reader refused the query. An everyone-tier page
       * that stopped before its list's end and found no text is UNKNOWN UNFINISHED with `next`, as topicItems'.
       */
      status: "UNKNOWN" | "INVALID";
      tier: TopicTier;
      place: Hex;
      reason: Reason | EveryoneUnfinished<TopicCursor>;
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
 * @internal A texts page's coverage: COMPLETE only when its listing is (topicItems' rule, which already counts every
 * earlier page's authors) and every text's authors on this page were read to the end; a page that may be missing rows
 * is never COMPLETE.
 */
export const textsCoverage = (
  listed: "COMPLETE" | "PARTIAL",
  authorsPartial: boolean,
): "COMPLETE" | "PARTIAL" => (listed === "COMPLETE" && !authorsPartial ? "COMPLETE" : "PARTIAL");

/**
 * A page of texts tagged at a place, newest first, under a Lens. The listing is topicItems' (its Lens and tiers,
 * cursor, coverage and bounds); each listed thing's record and its authors are then read in one batched round trip. A
 * thing that isn't a text/1 record is skipped and counted in `other`. A text whose body can't be read, or doesn't match
 * its id, is a row with `unreadable`, never dropped. A row is one author's yes: in the Lens tier only the listed
 * authors who say yes; in the everyone tier (a Lens ending with EVERYONE, after the listed authors' texts) every author
 * outside them who says yes, each `fromEveryone`: to a text no listed author decides, and to one a listed author
 * showed (a row of its own: the Lens tier gave the listed authors' rows only). A listed author's "not this" hides a
 * text from both tiers.
 */
export async function textsAt(efs: Efs, place: TopicPlace, o: TextsOpts): Promise<TextsPage> {
  if (!o || o.lens === undefined) throw misuse("textsAt needs a Lens");
  rawView((o as { view?: unknown }).view, "textsAt", false);
  const limit = o.limit ?? DEFAULT_LIMIT;
  if (!Number.isSafeInteger(limit) || limit < 1)
    throw misuse("limit is a whole number of at least 1");
  const rows = Math.min(limit, bounds(efs).maxRows);
  const t = topicTypesOf(efs.deployment);
  const d = efs.deployment;
  const lookup = d.readers.topicLookup;
  if (!lookup)
    throw misuse("this deployment names no topic lookup reader (it predates the tag release)");
  // The listing resolves the same Lens (and refuses a bad one as MISUSE before any read) and takes its token (the
  // tiers); the tail reads the authors.
  const lens = splitLens(lensArg(efs, o.lens)).authors;
  // Set by the tail on each attempt (a failed-over attempt's values never survive: the tail runs once per attempt).
  let state = { other: 0, partial: false };
  const page = await listing<TextRow>(
    efs,
    place,
    {
      ...o,
      rows,
      ...(o.cursor ? { cursor: o.cursor } : {}),
    },
    {
      perCall: false,
      query: [{ read: "texts" }],
      what: "textsAt",
      // A record and its authors a row; the reads on to a first yes are optional, each checked against the budget.
      rowCost: 2,
      // A stranger's yes to a text a listed author shows is a row of its own, in the everyone tier.
      everyoneKeepsDecided: true,
      run: async (s, basis, ctx, bare, mode, meter) => {
        const got = await textRowsAt(
          s,
          basis,
          ctx,
          t,
          lookup,
          bare,
          mode === "mine" ? "mine" : "everyone",
          lens,
          meter,
        );
        if (!got.ok) return got;
        state = { other: got.value.other, partial: got.value.partial };
        // A text whose authors weren't read whole may be missing rows: the listing is then never COMPLETE, on this
        // page or any later one (carried in the sealed cursor).
        return {
          ok: true,
          value: { rows: got.value.rows, filtered: 0, partial: got.value.partial },
        };
      },
    },
  );
  if (page.status !== "PRESENT") return { ...page, kind: "efs.textsPage" };
  return {
    kind: "efs.textsPage",
    status: "PRESENT",
    tier: page.tier,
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

type RawAuthor = { principalId: Hex; status: number; number: number };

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
  /** The read's budget (a Lens ending with EVERYONE): the reads on to a first yes stop where it runs out. */
  meter: Meter | null = null,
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
  const outs = calls.length ? await callsIn(s, basis, calls) : [];
  const bodies: TextBody[] = [];
  const authors: AuthorsRead[] = [];
  for (const [i, r] of asked.entries()) {
    const b = decodeTextBody(t, r.thing, outs[2 * i]);
    if (!b.ok) return b;
    bodies.push(b.value);
    if (b.value.kind === "other") {
      authors.push({ yes: [], complete: true, next: "0x" });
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
    // Past the budget, a row keeps where its authors stopped (PARTIAL, authorsNext): never a read past it.
    if (!canRead(meter, ctx, more.length)) break;
    const mc = more.map(({ a, i }) =>
      byNameCall(lookup, (asked[i] as BareRow).position, a.next ?? "0x"),
    );
    ctx.requests += mc.length;
    const mo = await callsIn(s, basis, mc);
    for (const [k, { a, i }] of more.entries()) {
      const got = decodeAuthors(mo[k]);
      if (!got.ok) return got;
      authors[i] = {
        yes: [...a.yes, ...got.value.yes],
        complete: got.value.complete,
        ...(got.value.next !== undefined ? { next: got.value.next } : {}),
      };
    }
  }
  return textRows(bare, asked, bodies, authors, view, lens, (position, next) => ({
    v: 1,
    query: lookupQuery(d, "byName", position),
    next,
  }));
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
export type AuthorsRead = { yes: PrincipalId[]; complete: boolean; next?: Hex };

const byNameCall = (lookup: Hex, position: Hex, next: Hex): CallRequest => ({
  to: lookup as `0x${string}`,
  data: encodeFunctionData({
    abi: topicLookupReaderAbi,
    functionName: "byName",
    args: [position, EMPTY_BASIS, next, AUTHORS_PAGE],
  }),
});

type RawHead = { state: number; revision: bigint };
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
  for (const [i, h] of all.entries()) {
    if (!headConsistent(h.state, h.revision))
      return bad("headsAt (a state its revision contradicts)");
    if (headState(h.state) === "BOUND") yes.push(lens[i] as PrincipalId);
  }
  return { ok: true, value: { yes, complete: true, next: "0x" } };
}

/** byName's authors who say yes now (BOUND, with a number of 0 or more), in its order; a bound negative fails over. */
function yesOf(raw: readonly RawAuthor[]): Step<PrincipalId[]> {
  const yes: PrincipalId[] = [];
  for (const a of raw) {
    const st = chainStatus(a.status);
    if (st === "PRESENT" && Number(a.number) < 0)
      return {
        ok: false,
        retryElsewhere: true,
        reason: reason("RPC_ERROR", "transient", "byName: a bound author with a negative number"),
      };
    if (st === "PRESENT") yes.push(lower(a.principalId) as PrincipalId);
  }
  return { ok: true, value: yes };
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
  const ready = foldReady(undefined, place);
  if (ready)
    return foldLoaded(ready).then((why) =>
      why ? lookupUnknown<PrincipalId>(why) : textAuthorsAt(efs, place, id, o),
    );
  if (!/^0x[0-9a-fA-F]{64}$/.test(id)) throw misuse("a text id is 32 bytes of hex");
  const position = lower(positionKey(PURPOSES.tag, placeId(efs, place).id, lower(id)));
  return paged<PrincipalId, RawAuthor>(
    efs,
    "byName",
    position,
    { ...o, limit: o.limit ?? AUTHORS_PAGE },
    async (_s, _b, _c, raw) => {
      const yes = yesOf(raw);
      return yes.ok ? { ok: true, value: { rows: yes.value, notOwnFold: 0 } } : yes;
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
  const yes = got.value;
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
  return { ok: true, value: { yes, complete: scan === "EXHAUSTED", next: info.next } };
}

/**
 * @internal A page's rows from its listing and the reads of each asked thing (`asked`: the listed things that are not
 * addresses, in order). A thing that isn't a text counts in `other`. The Lens tier ("mine"): one row per listed author
 * who says yes, the row's own deciding Lens author always among them. The everyone tier ("everyone"): one row per
 * author outside the listed authors who says yes (the listed authors' rows were the Lens tier's), each `fromEveryone`;
 * a text no one outside them says yes to is no row there, and a text whose authors weren't read to a yes is one row,
 * its author unknown. With every author read, the everyone list must hold exactly the row's `yes` count and the deciding
 * author: else the endpoint lies (fail over).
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
  const listed = new Set(lens.map((p) => lower(p)));
  // The everyone tier keeps the things a listed author decides (for strangers' yeses): one that isn't a text was
  // counted in `other` by the Lens tier already.
  const counted = (r: BareRow) => view === "mine" || r.decider.kind !== "lens";
  let other = bare.filter((r) => isAddressWord(r.thing) && counted(r)).length;
  let partial = false;
  const lie = (detail: string): Step<never> => ({
    ok: false,
    retryElsewhere: true,
    reason: reason("RPC_ERROR", "transient", detail),
  });
  for (const [i, r] of asked.entries()) {
    const b = bodies[i] as TextBody;
    if (b.kind === "other") {
      if (counted(r)) other++;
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
    const who: (PrincipalId | undefined)[] = [];
    if (view === "mine") {
      const inWho = new Set<string>();
      for (const p of a.yes)
        if (listed.has(lower(p)) && !inWho.has(lower(p))) {
          inWho.add(lower(p));
          who.push(p);
        }
      if (decider !== undefined && !inWho.has(lower(decider))) who.push(decider);
      // A text shows: with no yes among the authors read (past the pages read), once, its author unknown.
      if (who.length === 0) who.push(undefined);
    } else {
      for (const p of a.yes) if (!listed.has(lower(p))) who.push(p);
      // No stranger's yes among the authors read: a text no listed author decides shows once, its author unknown;
      // one a listed author decides is no row here (the Lens tier showed it) unless its authors were cut short.
      if (who.length === 0 && (decider === undefined || !a.complete)) who.push(undefined);
    }
    for (const author of who)
      rows.push({
        ...(view === "everyone" ? { fromEveryone: true as const } : {}),
        id: r.thing,
        author,
        entry: r.entry,
        text: b.kind === "text" ? b.text : undefined,
        ...(b.kind === "unreadable" ? { unreadable: b.unreadable } : {}),
        ...(a.complete
          ? {}
          : { authors: "PARTIAL" as const, authorsNext: cursorOf(r.position, a.next as Hex) }),
      });
  }
  return { ok: true, value: { rows, other, partial } };
}
