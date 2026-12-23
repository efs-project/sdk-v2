// SPDX-License-Identifier: MIT
// The shown names of many places in one read: a row for each place, the one topicName gives for its last segment, all at
// one block. The order of labels, typed form and word is nameOf's (names.ts); what is here is the reading:
//   - every (subject, language) cell and every record once, however many places share it, in requests the endpoint takes;
//   - a reply that can't be used concerns the rows whose name rests on it, no other: a label after the one that names a
//     place, or a later author's, is not missed;
//   - one reply too big or too slow for an endpoint fails its whole request. If the endpoint still answers, the request
//     is made again in smaller pieces, down to single calls; if it doesn't, nothing more is sent to it;
//   - the next endpoint is asked only for what is missing. Every call names the block, so the pieces are one state.
import { type CallRequest, callsAt, callsPerBatch } from "../chain/basis.js";
import { type Basis, onEndpoint, type Session } from "../chain/pool.js";
import type { RpcOutcome } from "../chain/rpc.js";
import { type Efs, noListedAuthors } from "../client.js";
import { readRecordsApart } from "../content/records.js";
import { EfsFault, misuse, type Reason, reason } from "../core/errors.js";
import { type Hex, lower } from "../core/hex.js";
import type { Evidence } from "../files/bytes.js";
import { FILES } from "../generated/constants.js";
import { foldLoaded, foldReady } from "../names/fold.js";
import {
  cellKey,
  langListOf,
  lensOf,
  maxBytesOf,
  type NameAnswer,
  type NameItem,
  type NameOpts,
  nameCells,
  nameOf,
  type SegmentName,
  type TooLongName,
  tooLarge,
} from "./names.js";
import {
  type AuthorHead,
  headsCall,
  headsFrom,
  type PropertyValueRead,
  plainValue,
  recordValue,
  type Spoken,
} from "./properties.js";
import { pathId, type TopicId, topicTypesOf, wordPageId } from "./topics.js";
import { foldTyped } from "./typed.js";

/** A place `topicNames` names: a path by its words (typed; folded as every read), or as a shared path's ref. */
export type NamedPlace = readonly string[] | { kind: "path"; words: readonly string[] };
/** One place's name, as topicName's last segment, or why there is none to show. */
export type TopicNamesRow =
  /** The name. A place nobody named is its word (`source: "word"`). */
  | ({ status: "PRESENT" } & SegmentName)
  /** The name chosen is longer than `maxBytes` (reason TOO_LARGE). */
  | { status: "TOO_LONG"; word: string; id: TopicId; tooLong: TooLongName; reason: Reason }
  /** What this name rests on couldn't be read: not "no name". The other rows are what they are. */
  | { status: "UNKNOWN"; word: string; id: TopicId; reason: Reason };
/** topicNames' answer: a row for each place, or UNKNOWN when no name could be read at all. */
export type TopicNamesResult =
  | {
      kind: "efs.topicNames";
      status: "PRESENT";
      /** One for each place asked for, in that order. */
      names: readonly TopicNamesRow[];
      /** NO_LISTED_AUTHORS: the Lens is the everyone token alone; every name is the word and nothing was read. */
      reason?: Reason;
      /** The one block of every read; absent when nothing had to be read. */
      basis?: Basis;
      evidence: Evidence;
    }
  /** No name could be read at all. */
  | {
      kind: "efs.topicNames";
      status: "UNKNOWN";
      reason: Reason;
      basis?: Basis;
      evidence: Evidence;
    };

/** Thrown inside nameOf at the first thing a name rests on that wasn't read; never leaves this file. */
class Unread {
  readonly why: Reason;
  constructor(why: Reason) {
    this.why = why;
  }
}

/** The one outcome that every call of a request shares when the request itself failed, not a call in it. */
const wholeFailure = (outs: readonly RpcOutcome[]) => {
  const [x] = outs;
  return x?.ok === false && x.kind === "transport" && outs.every((y) => y === x) ? x : undefined;
};

/** How many pieces a failed request is made again in. */
const PIECES = 6;

/** Makes calls at one block, an outcome for each in order; after the endpoint stops answering it sends nothing more. */
function caller(s: Session, basis: Basis, ctx: { requests: number }) {
  let gone: RpcOutcome | undefined;
  const send = async (calls: readonly CallRequest[]): Promise<RpcOutcome[]> => {
    if (gone) return calls.map(() => gone as RpcOutcome);
    ctx.requests += calls.length;
    const outs = await callsAt(s, basis, calls);
    const failed = wholeFailure(outs);
    if (!failed) return outs;
    // Not answered: too much for one request, or an endpoint that is down? Anything else said to the whole request (a
    // rate limit, a block it doesn't hold) goes for smaller ones too.
    if (failed.reason.code !== "RPC_UNAVAILABLE" || !(await s.request("eth_chainId", [])).ok)
      gone = failed;
    return gone || calls.length === 1 ? outs : inPieces(calls, Math.ceil(calls.length / PIECES));
  };
  const inPieces = async (calls: readonly CallRequest[], size: number): Promise<RpcOutcome[]> => {
    const out: RpcOutcome[] = [];
    for (let i = 0; i < calls.length; i += size)
      out.push(...(await send(calls.slice(i, i + size))));
    return out;
  };
  return (calls: readonly CallRequest[]) => inPieces(calls, callsPerBatch(s));
}

/**
 * The names to show for many places under a Lens, in one read: each row is what topicName gives for that place's last
 * segment (displayName's order: a label in the reader's languages, the typed form, the word), in the order asked for,
 * at one block. No most: a long list goes in as many requests as the endpoint takes. A row that can't be read is
 * UNKNOWN by itself; the whole answer is UNKNOWN only when no name could be read. The Lens's listed authors only.
 */
export async function topicNames(
  efs: Efs,
  places: readonly NamedPlace[],
  o: NameOpts,
): Promise<TopicNamesResult> {
  const t = topicTypesOf(efs.deployment);
  const principals = lensOf(efs, o.lens);
  const langs = langListOf(o.langs);
  const maxBytes = maxBytesOf(o.maxBytes);
  if (!Array.isArray(places)) throw misuse("topicNames takes a list of places");
  const given = places.map((p, i) => wordsOf(p, i));
  const nothing: Evidence = { attempts: [], requests: 0 };
  {
    const ready = foldReady(o.fold, ...given);
    const why = ready ? await foldLoaded(ready) : null;
    if (why) return { kind: "efs.topicNames", status: "UNKNOWN", reason: why, evidence: nothing };
  }
  // Each place once, by its id, however often and in whatever case of letters it stands in the list.
  const items = new Map<Hex, NameItem>();
  const asked = given.map((typed) => {
    const words = typed.map((w, i) => foldTyped(w, i, o.fold).word);
    const word = words.at(-1) as string;
    const id = lower(pathId(t, words)) as TopicId;
    if (!items.has(id)) items.set(id, { subject: id, page: lower(wordPageId(t, word)), word });
    return { id, word };
  });
  const answers = new Map<Hex, NameAnswer>();
  const unread = new Map<Hex, Reason>();
  const row = ({ id, word }: { id: TopicId; word: string }): TopicNamesRow => {
    const a = answers.get(id);
    if (!a)
      return {
        status: "UNKNOWN",
        word,
        id,
        reason: unread.get(id) ?? reason("RPC_UNAVAILABLE", "transient"),
      };
    return a.ok
      ? { status: "PRESENT", ...a.name, word, id, name: a.name.text, passedOver: a.passedOver }
      : { status: "TOO_LONG", word, id, tooLong: a.tooLong, reason: tooLarge(a.tooLong) };
  };
  if (items.size === 0 || principals.length === 0) {
    for (const [id, item] of items)
      answers.set(
        id,
        nameOf(item, langs, () => [], maxBytes),
      );
    return {
      kind: "efs.topicNames",
      status: "PRESENT",
      names: asked.map(row),
      ...(principals.length === 0 ? { reason: noListedAuthors("topicNames") } : {}),
      evidence: nothing,
    };
  }
  const pin = await efs.at("latest", o);
  if (pin.status !== "VERIFIED")
    return {
      kind: "efs.topicNames",
      status: "UNKNOWN",
      reason: pin.status === "UNKNOWN" ? pin.reason : reason("NOT_VERIFIED_DEPLOYMENT", "never"),
      evidence: pin.evidence,
    };
  const basis = pin.basis;
  const ctx = { requests: 0 };
  const cells = nameCells([...items.values()], langs);
  // What was read, kept from one endpoint to the next, and why the rest wasn't.
  const heads = new Map<string, AuthorHead[]>();
  const values = new Map<Hex, PropertyValueRead>();
  const why = new Map<string, Reason>();
  const spoken = (subject: Hex, key: Hex): Spoken[] => {
    const k = cellKey(subject, key);
    const all = heads.get(k);
    if (!all) throw new Unread(why.get(k) as Reason);
    return all.flatMap((x): Spoken[] => {
      if (x.state === "NONE") return [];
      const { author } = x;
      if (x.state === "MASKED") return [{ author, said: "no" }];
      const { target } = x;
      return [
        {
          author,
          said: "yes",
          // Looked at only when no earlier author names the place.
          get stated() {
            const value = plainValue(x) ?? values.get(target);
            if (!value) throw new Unread(why.get(target) as Reason);
            return { author, target, value };
          },
        },
      ];
    });
  };
  const textType = lower(t.text);
  const r = await onEndpoint(
    efs._internal.pool,
    async (s) => {
      const send = caller(s, basis, ctx);
      const open = cells.filter((c) => !heads.has(cellKey(c.subject, c.key)));
      const outs = await send(open.map((c) => headsCall(efs, principals, c)));
      for (const [i, c] of open.entries()) {
        const h = headsFrom(principals, outs[i]);
        if (h.ok) heads.set(cellKey(c.subject, c.key), h.value);
        else why.set(cellKey(c.subject, c.key), h.reason);
      }
      const want = new Set<Hex>();
      for (const all of heads.values())
        for (const x of all)
          if (x.state === "BOUND" && x.kind === FILES.targetKind.RECORD && !values.has(x.target))
            want.add(x.target);
      const ids = [...want];
      const got = await readRecordsApart(s, efs.deployment, ids, efs._internal.cache.records, send);
      for (const [i, id] of ids.entries()) {
        const rec = got[i];
        if (rec?.ok && rec.value.status === "PRESENT" && rec.value.body)
          values.set(id, recordValue(textType, id, rec.value.typeId, rec.value.body));
        // The ledger takes a yes only for a record that exists: anything else is this endpoint's fault.
        else
          why.set(
            id,
            rec && !rec.ok
              ? rec.reason
              : reason("RPC_ERROR", "transient", "a property names no record"),
          );
      }
      unread.clear();
      for (const [id, item] of items)
        if (!answers.has(id))
          try {
            answers.set(id, nameOf(item, langs, spoken, maxBytes));
          } catch (e) {
            if (!(e instanceof Unread)) throw e;
            unread.set(id, e.why);
          }
      const [first] = unread.values();
      return first ? { ok: false, retryElsewhere: true, reason: first } : { ok: true, value: null };
    },
    o,
  );
  const evidence: Evidence = {
    attempts: [...pin.evidence.attempts, ...r.attempts],
    requests: ctx.requests,
  };
  if (!r.ok && answers.size === 0)
    return { kind: "efs.topicNames", status: "UNKNOWN", reason: r.reason, basis, evidence };
  return { kind: "efs.topicNames", status: "PRESENT", names: asked.map(row), basis, evidence };
}

/** A place's words as given, or the mistake in it, named by its index in the list. */
function wordsOf(p: NamedPlace, index: number): readonly string[] {
  const ref = p as { kind?: unknown; words?: unknown; at?: unknown } | null;
  if (!Array.isArray(p) && ref?.kind === "path" && ref.at !== undefined)
    throw new EfsFault(
      "UNSUPPORTED_PROFILE",
      `topicNames: place ${index} is a path below an address, which has no place id in this SDK yet`,
      { details: { index } },
    );
  const words = Array.isArray(p) ? p : ref?.kind === "path" ? ref.words : undefined;
  if (!Array.isArray(words) || words.length === 0)
    throw misuse(
      `topicNames: place ${index} is a list of one or more words, or a path { kind: 'path', words }`,
      { index },
    );
  return words as readonly string[];
}
