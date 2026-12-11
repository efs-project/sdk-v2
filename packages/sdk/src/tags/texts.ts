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
import { decodeFunctionResult, encodeFunctionData, hexToBytes } from "viem";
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
import { ledgerReadsAbi, topicLookupReaderAbi } from "../generated/abis.js";
import { ACTION, TOPICS } from "../generated/constants.js";
import { decodeScalars } from "../names/name.js";
import { recordId } from "../protocol/keys.js";
import { chainStatus } from "../protocol/status.js";
import { callsIn } from "./filenames.js";
import { planTagWith, type TagPlace, type TagPlanOpts, type TagReview } from "./plan.js";
import {
  type BareRow,
  bounds,
  endpointFault,
  isAddressWord,
  listing,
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
  /** The text/1 record id. */
  id: Hex;
  /** Who says yes to this text here: one row per author (the same text by two authors is two rows). */
  author: PrincipalId;
  /** The listing entry (a binding ordinal) the text was listed at, newest first; an author's rows of one text share it. */
  entry: bigint;
  /** The text, from the record's body (checked against the id); undefined when `unreadable`. */
  text: string | undefined;
  unreadable?: UnreadableText;
}

export type TextsPage =
  | {
      kind: "efs.textsPage";
      status: "PRESENT";
      view: "everyone" | "mine";
      place: Hex;
      rows: readonly TextRow[];
      /** Absent only when the listing ended (the chain said so): a short or empty page with `next` reads on. */
      next?: TopicCursor;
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
        const got = await textRowsAt(s, basis, ctx, t, lookup, bare, view, lens);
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
    ...(page.next ? { next: page.next } : {}),
    coverage: page.coverage === "COMPLETE" && !state.partial ? "COMPLETE" : "PARTIAL",
    other: state.other,
    basis: page.basis,
    evidence: page.evidence,
  };
}

type RawAuthor = { principalId: Hex; status: number; number: number };

/** @internal The tail: each thing's record and its authors at the basis, in one batched round trip. */
async function textRowsAt(
  s: Session,
  basis: Basis,
  ctx: Ctx,
  t: TopicTypes,
  lookup: Hex,
  bare: readonly BareRow[],
  view: "everyone" | "mine",
  lens: readonly PrincipalId[],
): Promise<Step<{ rows: TextRow[]; other: number; partial: boolean }>> {
  const d = ctx.efs.deployment;
  // An address is never a record: no read.
  const asked = bare.filter((r) => !isAddressWord(r.thing));
  const calls: CallRequest[] = asked.flatMap((r) => [
    recordCall(d, r.thing),
    {
      to: lookup as `0x${string}`,
      data: encodeFunctionData({
        abi: topicLookupReaderAbi,
        functionName: "byName",
        args: [r.position, EMPTY_BASIS, "0x", AUTHORS_PAGE],
      }),
    },
  ]);
  ctx.requests += calls.length;
  const outs = calls.length ? await callsIn(s, basis.blockHash, calls) : [];
  const bodies: TextBody[] = [];
  const authors: AuthorsRead[] = [];
  for (const [i, r] of asked.entries()) {
    const b = decodeTextBody(t, r.thing, outs[2 * i]);
    if (!b.ok) return b;
    bodies.push(b.value);
    if (b.value.kind === "other") {
      authors.push({ yes: [], complete: true });
      continue;
    }
    const a = decodeAuthors(outs[2 * i + 1]);
    if (!a.ok) return a;
    authors.push(a.value);
  }
  return textRows(bare, asked, bodies, authors, view, lens);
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

/** @internal A text's authors as byName read them: those who say yes now, newest first, and whether that is all. */
export type AuthorsRead = { yes: PrincipalId[]; complete: boolean };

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
  return { ok: true, value: { yes, complete: scan === "EXHAUSTED" } };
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
    } else partial = true;
    const who = view === "mine" ? a.yes.filter((p) => lens.includes(p)) : [...a.yes];
    if (decider !== undefined && !who.includes(decider)) who.push(decider);
    for (const author of who)
      rows.push({
        id: r.thing,
        author,
        entry: r.entry,
        text: b.kind === "text" ? b.text : undefined,
        ...(b.kind === "unreadable" ? { unreadable: b.unreadable } : {}),
      });
  }
  return { ok: true, value: { rows, other, partial } };
}
