// SPDX-License-Identifier: MIT
// Synonyms (the tag model spec §3.5; FilesFinalValidator's reading rule): gather what a Lens says is "the same" as a
// topic, at both levels, without merging any id.
//   - Places: every SAME edge joins two places: path ↔ path joins those two paths, word page ↔ path joins that root
//     place and that path, word page ↔ word page joins the two root places (and is also word level).
//   - Words: for each word of the topic, the word pages joined to its page by word page ↔ word page edges only; they
//     apply to every path using the word (the merged read that applies them is not built: see tags-0.1).
// An edge is found from either side: from each Lens author's own SAME statements about a topic (their scope list), and
// from the SAME statements that name it (Keys.backlinkList(SAME, topic)). Whether it holds is the Lens law at its
// position: the first Lens author with a stance there decides (BOUND: the same, MASKED: not), whoever filed the entry.
// By default 4 hops, cycle-safe, 16 topics, the 16 newest entries per list, each raisable; a view that hit a bound says so.
// Joins never come from strangers, by rule (PM 2026-12-11): a SAME or BROADER statement is read only from the Lens's
// listed authors, so the everyone token is skipped. (The chain keeps no all-authors list of them either, but that is
// not the reason: a stranger never joins your topics.)
import { type Basis, limitsRefused, onEndpoint, type Session, type Step } from "../chain/pool.js";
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
import { type Hex, hexToBytes, lower, type PrincipalId } from "../core/hex.js";
import type { Ctx, Evidence } from "../files/bytes.js";
import {
  bitmapStoreAbi,
  indexAbi,
  ledgerAbi,
  ledgerReadsAbi,
  ledgerViewsAbi,
} from "../generated/abis.js";
import { PURPOSES } from "../generated/constants.js";
import { foldLoaded, foldReady, foldWord } from "../names/fold.js";
import type { FoldStep } from "../names/links.js";
import { decodeScalars } from "../names/name.js";
import { positionKey, scopeKey } from "../protocol/keys.js";
import { chainStatus, headState, headsAtServed, strictlyIncreasing } from "../protocol/status.js";
import { callsIn, scanOf } from "./filenames.js";
import { pinOf } from "./paging.js";
import { badReply, callOf, decoded } from "./plan.js";
import { topicPath } from "./read.js";
import { checkWord, pathIds, type TopicId, topicTypesOf, wordPageId } from "./topics.js";

// Raisable defaults (PM 2026-12-08 limits pass), no upper bound: the walk is cycle-safe and stops at `maxTopics`, so
// these bound only the reads the caller asks for, and a view that hit one says so (`limited`).
/** Hops from the topic by default (synonyms spec default). */
const HOPS_DEFAULT = 4;
/** Topics gathered per closure by default, the topic itself included. */
const TOPICS_DEFAULT = 16;
/** @internal A whole number of at least `min`, else MISUSE naming it. */
export const atLeast = (name: string, v: number, min: number): number => {
  if (!Number.isSafeInteger(v) || v < min)
    throw misuse(`${name} is a whole number of at least ${min}`);
  return v;
};

export interface SynonymOpts extends CallOpts {
  lens?: LensInput;
  fold?: FoldStep;
  /** Hops from the topic, at least 1 (default 4): raisable, the walk is cycle-safe. */
  maxHops?: number;
  /** Topics gathered per closure, the topic itself included, at least 2 (default 16): raisable. */
  maxTopics?: number;
  /** Newest entries read per list, 1 to 65,535 (the index's uint16; default 16). */
  scan?: number;
}
/** One topic joined to the asked one: how many hops away, and which Lens author's statement joined it. */
export interface Joined {
  id: TopicId;
  /** word: a word page (a root place); path: a path record. */
  kind: "word" | "path";
  hops: number;
  /** The Lens author whose "same" decided the last edge in. */
  author: PrincipalId;
  /**
   * That deciding statement's own direction, "subject is the same as other" (an edge is found from either side): the
   * two topics to name for its author's release, planSame({ topic: words of subject, other: words of other, remove }).
   */
  said: { subject: TopicId; other: TopicId };
}
export interface WordSynonyms {
  word: string;
  page: TopicId;
  /** Word pages the same as this word's page (word level), each with its word. */
  synonyms: readonly (Joined & { word: string })[];
}
export type SynonymsResult =
  | {
      kind: "efs.synonyms";
      status: "PRESENT";
      topic: { words: readonly string[]; id: TopicId };
      /** Places the same as the topic (the topic itself left out), nearest first. */
      places: readonly Joined[];
      /** Per word of the topic, root first: its word-level synonyms. */
      words: readonly WordSynonyms[];
      /** A hop, topic or scan bound stopped the gathering: there may be more. */
      limited: boolean;
      /**
       * Every list was read to its start, the index vouches for it, and no bound stopped the walk (never with
       * `limited`): a missing synonym is proven absent.
       */
      complete: boolean;
      /**
       * Set when the Lens is the everyone token alone (NO_LISTED_AUTHORS): no statement was read, nothing is joined.
       * `basis` is then the words' read, or absent when the words were given (nothing was read).
       */
      reason?: Reason;
      basis?: Basis;
      evidence: Evidence;
    }
  | {
      kind: "efs.synonyms";
      status: "ABSENT_PROVEN" | "INVALID" | "UNKNOWN";
      reason?: Reason;
      basis?: Basis;
      evidence: Evidence;
    };

/** One Lens-decided statement at a topic: the other end, its author, and the statement's own ends. */
type Edge = {
  from: Hex;
  to: Hex;
  author: PrincipalId;
  /** The statement's subject and role: "subject is the same as (or narrower than) other". */
  subject: Hex;
  other: Hex;
  /** out: the topic asked about is the statement's subject; in: it is the statement's role. */
  side: "out" | "in";
};

/**
 * @internal Each id's topic kind (word page or path record), from LedgerViews.records in calls of at most
 * limits.maxReadIds ids, all in one batch at the basis. The validator admits a first SAME or BROADER only between
 * topics, so a record that is not one is the endpoint's fault (fail over). The calls are within the document's limits,
 * so one the reader refuses for its size is limitsRefused: this endpoint's fault, or, from every endpoint, a document
 * that doesn't match the chain (LIMITS_MISMATCH).
 */
async function topicKinds(
  ctx: Ctx,
  s: Session,
  basis: Basis,
  ids: readonly Hex[],
  what: "SAME" | "BROADER",
): Promise<Step<Map<Hex, "word" | "path">>> {
  const d = ctx.efs.deployment;
  const t = topicTypesOf(d);
  const kinds = new Map<Hex, "word" | "path">();
  if (!ids.length) return { ok: true, value: kinds };
  const bound = d.limits.maxReadIds;
  const parts: (readonly Hex[])[] = [];
  for (let k = 0; k < ids.length; k += bound) parts.push(ids.slice(k, k + bound));
  ctx.requests += parts.length;
  const outs = await callsIn(
    s,
    basis.blockHash,
    parts.map((part) => callOf(d.readers.ledgerViews, ledgerViewsAbi, "records", [d.ledger, part])),
  );
  for (const [k, part] of parts.entries()) {
    const rec = decoded<[readonly number[], readonly { typeId: Hex }[]]>(
      ledgerViewsAbi,
      "records",
      outs[k],
    );
    if (!rec.ok) return rec;
    if (rec.value[0].some((x) => chainStatus(x) === "LIMIT_EXCEEDED"))
      return limitsRefused(
        `records refused ${part.length} ids in one call, within the deployment document's limits.maxReadIds (${bound})`,
      );
    if (rec.value[0].length !== part.length || rec.value[1].length !== part.length)
      return badReply("records (one per id)");
    for (const [i, x] of part.entries()) {
      const type = lower((rec.value[1][i] as { typeId: Hex }).typeId);
      if (
        chainStatus(rec.value[0][i] as number) !== "PRESENT" ||
        (type !== t.word && type !== t.path)
      )
        return badReply(`records (a ${what} end that is not a topic)`);
      kinds.set(x, type === t.word ? "word" : "path");
    }
  }
  return { ok: true, value: kinds };
}

/**
 * @internal Every SAME (or BROADER) edge the Lens keeps at these topics, on one endpoint at the basis, from both
 * sides. `complete` is false when the index does not vouch for a list; `truncated` when one held more than `scan`.
 */
async function topicEdges(
  ctx: Ctx,
  s: Session,
  basis: Basis,
  principals: readonly PrincipalId[],
  topics: readonly Hex[],
  scan: number,
  statement: Hex = PURPOSES.same,
): Promise<Step<{ edges: Edge[]; complete: boolean; truncated: boolean }>> {
  const d = ctx.efs.deployment;
  const { address: index, scopeFamily, bitmapStore, backlinkFamily } = d.index;
  if (!index || !scopeFamily || !bitmapStore || !backlinkFamily)
    return {
      ok: false,
      retryElsewhere: false,
      reason: reason("UNSUPPORTED_PROFILE", "never", "the deployment names no index lists to read"),
    };
  const at = basis.blockHash;
  const scopes = topics.flatMap((x) =>
    principals.map((p) => ({ x, scope: lower(scopeKey(p, statement, x)) })),
  );
  // 1. Heads and coverage: each author's own statements about each topic, and each topic's "what names it" list.
  const calls1 = [
    ...scopes.flatMap((c) => [
      callOf(bitmapStore, bitmapStoreAbi, "scopeHead", [c.scope]),
      callOf(index, indexAbi, "coverage", [scopeFamily, c.scope]),
    ]),
    ...topics.map((x) =>
      callOf(index, indexAbi, "postingHeadOf", [backlinkFamily, statement, 0, x]),
    ),
  ];
  ctx.requests += calls1.length;
  const out1 = await callsIn(s, at, calls1);
  let complete = true;
  let truncated = false; // a list held more than `scan` entries: older ones were not read
  const scopeCounts: bigint[] = [];
  for (let i = 0; i < scopes.length; i++) {
    const h = decoded<[bigint, bigint, bigint, number, number, bigint]>(
      bitmapStoreAbi,
      "scopeHead",
      out1[2 * i],
    );
    if (!h.ok) return h;
    const c = decoded<[number, bigint, bigint, number]>(indexAbi, "coverage", out1[2 * i + 1]);
    if (!c.ok) return c;
    const count = BigInt(h.value[0]);
    if (Number(c.value[0]) !== 3) complete = false; // Coverage.COMPLETE
    if (count > BigInt(scan)) truncated = true;
    scopeCounts.push(count);
  }
  const backCounts: bigint[] = [];
  for (let i = 0; i < topics.length; i++) {
    const h = decoded<[number, bigint, bigint, bigint, boolean]>(
      indexAbi,
      "postingHeadOf",
      out1[2 * scopes.length + i],
    );
    if (!h.ok) return h;
    const count = BigInt(h.value[1]);
    if (Number(h.value[0]) !== 3) complete = false;
    if (count > BigInt(scan)) truncated = true;
    backCounts.push(count);
  }
  // 2. The newest `scan` entries of each.
  const window = (count: bigint) => {
    const n = count < BigInt(scan) ? count : BigInt(scan);
    return { from: count - n, n: Number(n) };
  };
  const scopeWant = scopes
    .map((c, i) => ({ ...c, ...window(scopeCounts[i] as bigint) }))
    .filter((c) => c.n > 0);
  const backWant = topics
    .map((x, i) => ({ x, ...window(backCounts[i] as bigint) }))
    .filter((c) => c.n > 0);
  const calls2 = [
    ...scopeWant.map((c) =>
      callOf(bitmapStore, bitmapStoreAbi, "scopeSlice", [c.scope, c.from, c.n]),
    ),
    ...backWant.map((c) =>
      callOf(index, indexAbi, "postingSliceOf", [backlinkFamily, statement, 0, c.x, c.from, c.n]),
    ),
  ];
  ctx.requests += calls2.length;
  const out2 = await callsIn(s, at, calls2);
  const bindings: { x: Hex; ordinal: bigint; side: "out" }[] = [];
  for (const [k, c] of scopeWant.entries()) {
    const sl = decoded<readonly bigint[]>(bitmapStoreAbi, "scopeSlice", out2[k]);
    if (!sl.ok) return sl;
    if (sl.value.length !== c.n) return badReply("scopeSlice (length)");
    if (!strictlyIncreasing(sl.value)) return badReply("scopeSlice (entries out of order)");
    for (const ord of sl.value) bindings.push({ x: c.x, ordinal: BigInt(ord), side: "out" });
  }
  const admissions: { x: Hex; ordinal: bigint }[] = [];
  for (const [k, c] of backWant.entries()) {
    const sl = decoded<[number, readonly bigint[], boolean]>(
      indexAbi,
      "postingSliceOf",
      out2[scopeWant.length + k],
    );
    if (!sl.ok) return sl;
    if (sl.value[1].length !== c.n) return badReply("postingSliceOf (length)");
    if (!strictlyIncreasing(sl.value[1])) return badReply("postingSliceOf (entries out of order)");
    if (Number(sl.value[0]) !== 3) complete = false;
    for (const ord of sl.value[1]) admissions.push({ x: c.x, ordinal: BigInt(ord) });
  }
  // 3. A "what names it" entry is an admission: its binding.
  const out3 = await callsIn(
    s,
    at,
    admissions.map((a) =>
      callOf(d.readers.ledgerReads, ledgerReadsAbi, "admission", [d.ledger, a.ordinal]),
    ),
  );
  ctx.requests += admissions.length;
  const all: { x: Hex; ordinal: bigint; side: "out" | "in" }[] = [...bindings];
  for (const [k, a] of admissions.entries()) {
    const r = decoded<[number, { bindingOrdinal: bigint }]>(ledgerReadsAbi, "admission", out3[k]);
    if (!r.ok) return r;
    if (chainStatus(r.value[0]) !== "PRESENT")
      return badReply("admission (a listed entry has no row)");
    all.push({ x: a.x, ordinal: BigInt(r.value[1].bindingOrdinal), side: "in" });
  }
  // 4. Each binding's position and that position's cell.
  const out4 = await callsIn(
    s,
    at,
    all.map((b) =>
      callOf(d.readers.ledgerReads, ledgerReadsAbi, "bindingPosition", [d.ledger, b.ordinal]),
    ),
  );
  ctx.requests += all.length;
  const positions = new Map<Hex, { x: Hex; side: "out" | "in" }>();
  for (const [k, b] of all.entries()) {
    const p = decoded<[number, Hex]>(ledgerReadsAbi, "bindingPosition", out4[k]);
    if (!p.ok) return p;
    if (chainStatus(p.value[0]) !== "PRESENT") return badReply("bindingPosition (a listed entry)");
    positions.set(lower(p.value[1]), { x: b.x, side: b.side });
  }
  const list = [...positions.entries()];
  const out5 = await callsIn(
    s,
    at,
    list.flatMap(([pos]) => [
      callOf(d.readers.ledgerReads, ledgerReadsAbi, "positionCell", [d.ledger, pos]),
      callOf(d.readers.ledgerViews, ledgerViewsAbi, "headsAt", [
        d.ledger,
        principals as Hex[],
        pos,
      ]),
    ]),
  );
  ctx.requests += 2 * list.length;
  const edges: Edge[] = [];
  for (const [k, [pos, { x, side }]] of list.entries()) {
    const cell = decoded<[number, Hex, Hex, Hex]>(ledgerReadsAbi, "positionCell", out5[2 * k]);
    if (!cell.ok) return cell;
    const [cst, purpose, subject, role] = cell.value;
    const sub = lower(subject);
    const rol = lower(role);
    // The list said this position is about x (as its subject, or named by it as its role): it must be.
    if (
      chainStatus(cst) !== "PRESENT" ||
      lower(purpose) !== lower(statement) ||
      (side === "out" ? sub !== x : rol !== x) ||
      lower(positionKey(statement, sub, rol)) !== pos
    )
      return badReply("positionCell (a SAME list entry that is not about its topic)");
    const h = decoded<[number, unknown, number, readonly { state: number; target: Hex }[]]>(
      ledgerViewsAbi,
      "headsAt",
      out5[2 * k + 1],
    );
    if (!h.ok) return h;
    if (!headsAtServed(h.value[0])) return badReply(`headsAt (status ${h.value[0]})`);
    const heads = h.value[3];
    if (heads.length !== principals.length) return badReply("headsAt (one head per Lens author)");
    // The Lens law at this position: the first author with a stance decides.
    for (const [i, head] of heads.entries()) {
      const st = headState(Number(head.state));
      if (st === "MASKED") break;
      if (st === "BOUND") {
        if (lower(head.target) !== rol)
          return badReply("headsAt (a SAME whose target is not its role)");
        edges.push({
          from: x,
          to: side === "out" ? rol : sub,
          author: principals[i] as PrincipalId,
          subject: sub,
          other: rol,
          side,
        });
        break;
      }
    }
  }
  return { ok: true, value: { edges, complete, truncated } };
}

/**
 * The topics a Lens says are the same as `topic`, at both levels (see the file's header), at one block: the places
 * joined to it, and each of its words' word-level synonyms. Ids are never merged; a merged read of their items is a
 * later step. A topic named by id reads its words first. Joins never come from strangers, by rule: the Lens's EVERYONE
 * token is skipped, and a Lens that is the token alone is PRESENT with nothing joined (reason NO_LISTED_AUTHORS).
 */
export async function topicSynonyms(
  efs: Efs,
  topic: readonly string[] | { kind: "topic"; id: Hex },
  o: SynonymOpts = {},
): Promise<SynonymsResult> {
  const d = efs.deployment;
  const t = topicTypesOf(d);
  const split = splitLens(lensArg(efs, o.lens));
  checkLensSize(efs, split.authors.length);
  // Joins never come from strangers, by rule: the token is skipped (PM ruling 1, 2026-12-11).
  const principals = split.authors;
  if (principals.length === 0 && !split.everyone) throw misuse(NO_AUTHORS);
  const maxHops = atLeast("maxHops", o.maxHops ?? HOPS_DEFAULT, 1);
  const maxTopics = atLeast("maxTopics", o.maxTopics ?? TOPICS_DEFAULT, 2);
  const scan = scanOf(o.scan);
  const named = await wordsOf(efs, topic, o);
  if (!named.ok) return { kind: "efs.synonyms", ...named.failed };
  const { words, extra } = named;
  const id = lower(pathIds(t, words)[words.length - 1] as Hex) as TopicId;
  const pages = words.map((w) => lower(wordPageId(t, w)) as TopicId);
  // The token alone: no listed author, so nothing is joined (only the words were read, if named by id).
  if (principals.length === 0)
    return {
      kind: "efs.synonyms",
      status: "PRESENT",
      topic: { words, id },
      places: [],
      words: words.map((word, i) => ({ word, page: pages[i] as TopicId, synonyms: [] })),
      limited: false,
      complete: true,
      reason: noListedAuthors("topicSynonyms"),
      ...(named.basis ? { basis: named.basis } : {}),
      evidence: extra,
    };
  const pin = await pinOf(efs, o);
  if (pin.status !== "VERIFIED")
    return {
      kind: "efs.synonyms",
      status: "UNKNOWN",
      reason: pin.status === "UNKNOWN" ? pin.reason : reason("NOT_VERIFIED_DEPLOYMENT", "never"),
      evidence: pin.evidence,
    };
  const basis = pin.basis;
  const ctx: Ctx = { efs, requests: 0 };
  const r = await onEndpoint(
    efs._internal.pool,
    async (s: Session) => {
      // Only the generation the deployment names (its family ids are that generation's).
      ctx.requests += 1;
      const [ix] = await callsIn(s, basis.blockHash, [callOf(d.ledger, ledgerAbi, "index", [])]);
      const live = decoded<Hex>(ledgerAbi, "index", ix);
      if (!live.ok) return live;
      if (lower(live.value) !== d.index.address)
        return {
          ok: false as const,
          retryElsewhere: false,
          reason: reason(
            "UNSUPPORTED_PROFILE",
            "never",
            "the live index is not the one the deployment names",
          ),
        };
      let limited = false;
      let complete = true;
      const kinds = new Map<Hex, "word" | "path">();
      const kindOf = async (ids: readonly Hex[]): Promise<Step<null>> => {
        const want = [...new Set(ids)].filter((x) => !kinds.has(x));
        const got = await topicKinds(ctx, s, basis, want, "SAME");
        if (!got.ok) return got;
        for (const [x, kind] of got.value) kinds.set(x, kind);
        return { ok: true, value: null };
      };
      /** Breadth first from `start`, `wordsOnly` keeping word page ↔ word page edges. */
      const closure = async (start: Hex, wordsOnly: boolean): Promise<Step<Joined[]>> => {
        const seen = new Map<Hex, Joined | null>([[start, null]]);
        let frontier: Hex[] = [start];
        for (let hop = 1; hop <= maxHops && frontier.length; hop++) {
          const e = await topicEdges(ctx, s, basis, principals, frontier, scan);
          if (!e.ok) return e;
          if (!e.value.complete) complete = false;
          if (e.value.truncated) limited = true;
          const k = await kindOf(e.value.edges.map((x) => x.to));
          if (!k.ok) return k;
          const next: Hex[] = [];
          for (const edge of e.value.edges) {
            if (seen.has(edge.to)) continue;
            const kind = kinds.get(edge.to) as "word" | "path";
            if (wordsOnly && kind !== "word") continue;
            if (seen.size >= maxTopics) {
              limited = true;
              break;
            }
            seen.set(edge.to, {
              id: edge.to as TopicId,
              kind,
              hops: hop,
              author: edge.author,
              said: { subject: edge.subject as TopicId, other: edge.other as TopicId },
            });
            next.push(edge.to);
          }
          frontier = next;
          if (hop === maxHops && frontier.length) limited = true; // more may lie beyond the last hop
        }
        return { ok: true, value: [...seen.values()].filter((x): x is Joined => x !== null) };
      };
      const places = await closure(id, false);
      if (!places.ok) return places;
      const perWord: WordSynonyms[] = [];
      const wordPages: Hex[] = [];
      for (const [i, w] of words.entries()) {
        const c = await closure(pages[i] as Hex, true);
        if (!c.ok) return c;
        perWord.push({
          word: w,
          page: pages[i] as TopicId,
          synonyms: c.value as (Joined & { word: string })[],
        });
        wordPages.push(...c.value.map((x) => x.id));
      }
      // The synonyms' words: each word page's body, checked against the chain's grammar.
      const distinct = [...new Set(wordPages)];
      const outs = await callsIn(
        s,
        basis.blockHash,
        distinct.map((p) =>
          callOf(d.readers.ledgerReads, ledgerReadsAbi, "bodySlice", [d.ledger, p, 0, 256]),
        ),
      );
      ctx.requests += distinct.length;
      const wordOf = new Map<Hex, string>();
      for (const [k, p] of distinct.entries()) {
        const b = decoded<[number, Hex]>(ledgerReadsAbi, "bodySlice", outs[k]);
        if (!b.ok) return b;
        const bytes = hexToBytes(b.value[1]);
        const c = checkWord(bytes);
        if (chainStatus(b.value[0]) !== "PRESENT" || !c.ok || lower(wordPageId(t, bytes)) !== p)
          return badReply("a word page (body)");
        wordOf.set(p, decodeScalars(bytes)?.text ?? "");
      }
      for (const w of perWord)
        w.synonyms = w.synonyms.map((x) => ({ ...x, word: wordOf.get(x.id) as string }));
      return {
        ok: true as const,
        // A bound that stopped the walk (hops, topics, entries) leaves absences unproven too.
        value: { places: places.value, words: perWord, limited, complete: complete && !limited },
      };
    },
    o,
  );
  const evidence: Evidence = {
    attempts: [...extra.attempts, ...pin.evidence.attempts, ...r.attempts],
    requests: extra.requests + ctx.requests,
  };
  if (!r.ok) return { kind: "efs.synonyms", status: "UNKNOWN", reason: r.reason, basis, evidence };
  return {
    kind: "efs.synonyms",
    status: "PRESENT",
    topic: { words, id },
    places: r.value.places,
    words: r.value.words,
    limited: r.value.limited,
    complete: r.value.complete,
    basis,
    evidence,
  };
}

/** @internal A topic's words: given words (folded, then checked), or an id's (read back by topicPath). */
async function wordsOf(
  efs: Efs,
  topic: readonly string[] | { kind: "topic"; id: Hex },
  o: CallOpts & { fold?: FoldStep },
): Promise<
  | { ok: true; words: string[]; extra: Evidence; basis?: Basis }
  | {
      ok: false;
      failed: {
        status: "ABSENT_PROVEN" | "INVALID" | "UNKNOWN";
        reason?: Reason;
        basis?: Basis;
        evidence: Evidence;
      };
    }
> {
  {
    const ready = foldReady(o.fold, topic);
    const why = ready ? await foldLoaded(ready) : null;
    if (why)
      return {
        ok: false,
        failed: { status: "UNKNOWN", reason: why, evidence: { attempts: [], requests: 0 } },
      };
  }
  const extra: Evidence = { attempts: [], requests: 0 };
  if (Array.isArray(topic)) {
    if (topic.length === 0) throw misuse("a topic is at least one word");
    const words = (topic as readonly string[]).map((typed, i) => {
      const f = (o.fold ?? foldWord)(typed);
      if (!f.ok) throw misuse(`word ${i} does not fold (${f.rule})`);
      const w = f.word;
      const c = checkWord(w);
      if (!c.ok)
        throw misuse(`word ${i} is not a word the chain admits (code ${c.code}: ${c.rule})`);
      return w;
    });
    return { ok: true, words, extra };
  }
  const p = await topicPath(efs, (topic as { id: Hex }).id, o);
  extra.attempts = [...p.evidence.attempts];
  extra.requests = p.evidence.requests;
  if (p.status !== "PRESENT")
    return {
      ok: false,
      failed: {
        status: p.status,
        ...(p.reason ? { reason: p.reason } : {}),
        ...(p.basis ? { basis: p.basis } : {}),
        evidence: extra,
      },
    };
  return { ok: true, words: [...p.words], extra, ...(p.basis ? { basis: p.basis } : {}) };
}

/** One topic a Lens says the asked one is under (broader), or that is under it (narrower). */
export interface Related {
  id: TopicId;
  kind: "word" | "path";
  /** The Lens author whose statement decided it. */
  author: PrincipalId;
  /** The statement's own direction: "subject is narrower than other". */
  said: { subject: TopicId; other: TopicId };
}
export type BroaderResult =
  | {
      kind: "efs.broader";
      status: "PRESENT";
      topic: { words: readonly string[]; id: TopicId };
      /** The topics this one is under: statements (this topic, BROADER, X). */
      broader: readonly Related[];
      /** The topics under this one: statements (Y, BROADER, this topic). */
      narrower: readonly Related[];
      /** A list held more than `scan` entries: there may be more. */
      limited: boolean;
      /** Every list was read to its start, the index vouches for it, and none was cut: an absence is proven. */
      complete: boolean;
      /** As SynonymsResult's: the everyone token alone (NO_LISTED_AUTHORS), nothing read but the words. */
      reason?: Reason;
      basis?: Basis;
      evidence: Evidence;
    }
  | {
      kind: "efs.broader";
      status: "ABSENT_PROVEN" | "INVALID" | "UNKNOWN";
      reason?: Reason;
      basis?: Basis;
      evidence: Evidence;
    };

/**
 * "Under…" and "Over…" for a topic, one hop each way, under a Lens: the topics it is narrower than, and the topics
 * narrower than it. Found from both sides (each Lens author's own statements, and the list of statements naming the
 * topic), each decided by the Lens law at its position (an earlier "not this" decides it). No closure: a broader
 * topic's own broader topics are its own read. Joins never come from strangers, by rule: the token is skipped, as in
 * topicSynonyms.
 */
export async function topicBroader(
  efs: Efs,
  topic: readonly string[] | { kind: "topic"; id: Hex },
  o: CallOpts & { lens?: LensInput; fold?: FoldStep; scan?: number } = {},
): Promise<BroaderResult> {
  const d = efs.deployment;
  const t = topicTypesOf(d);
  const split = splitLens(lensArg(efs, o.lens));
  checkLensSize(efs, split.authors.length);
  // Joins never come from strangers, by rule: the token is skipped (PM ruling 1, 2026-12-11).
  const principals = split.authors;
  if (principals.length === 0 && !split.everyone) throw misuse(NO_AUTHORS);
  const scan = scanOf(o.scan);
  const named = await wordsOf(efs, topic, o);
  if (!named.ok) return { kind: "efs.broader", ...named.failed };
  const { words, extra } = named;
  const id = lower(pathIds(t, words)[words.length - 1] as Hex) as TopicId;
  // The token alone: no listed author, so nothing is under or over it (only the words were read, if named by id).
  if (principals.length === 0)
    return {
      kind: "efs.broader",
      status: "PRESENT",
      topic: { words, id },
      broader: [],
      narrower: [],
      limited: false,
      complete: true,
      reason: noListedAuthors("topicBroader"),
      ...(named.basis ? { basis: named.basis } : {}),
      evidence: extra,
    };
  const pin = await pinOf(efs, o);
  if (pin.status !== "VERIFIED")
    return {
      kind: "efs.broader",
      status: "UNKNOWN",
      reason: pin.status === "UNKNOWN" ? pin.reason : reason("NOT_VERIFIED_DEPLOYMENT", "never"),
      evidence: pin.evidence,
    };
  const basis = pin.basis;
  const ctx: Ctx = { efs, requests: 0 };
  const r = await onEndpoint(
    efs._internal.pool,
    async (s: Session) => {
      ctx.requests += 1;
      const [ix] = await callsIn(s, basis.blockHash, [callOf(d.ledger, ledgerAbi, "index", [])]);
      const live = decoded<Hex>(ledgerAbi, "index", ix);
      if (!live.ok) return live;
      if (lower(live.value) !== d.index.address)
        return {
          ok: false as const,
          retryElsewhere: false,
          reason: reason(
            "UNSUPPORTED_PROFILE",
            "never",
            "the live index is not the one the deployment names",
          ),
        };
      const e = await topicEdges(ctx, s, basis, principals, [id], scan, PURPOSES.broader);
      if (!e.ok) return e;
      // Each other end's kind (word page or path record): the validator admits a first BROADER only between topics.
      const others = [...new Set(e.value.edges.map((x) => x.to))];
      const got = await topicKinds(ctx, s, basis, others, "BROADER");
      if (!got.ok) return got;
      const kinds = got.value;
      const row = (x: Edge): Related => ({
        id: x.to as TopicId,
        kind: kinds.get(x.to) as "word" | "path",
        author: x.author,
        said: { subject: x.subject as TopicId, other: x.other as TopicId },
      });
      const limited = e.value.truncated;
      return {
        ok: true as const,
        value: {
          broader: e.value.edges.filter((x) => x.side === "out").map(row),
          narrower: e.value.edges.filter((x) => x.side === "in").map(row),
          limited,
          complete: e.value.complete && !limited,
        },
      };
    },
    o,
  );
  const evidence: Evidence = {
    attempts: [...extra.attempts, ...pin.evidence.attempts, ...r.attempts],
    requests: extra.requests + ctx.requests,
  };
  if (!r.ok) return { kind: "efs.broader", status: "UNKNOWN", reason: r.reason, basis, evidence };
  return {
    kind: "efs.broader",
    status: "PRESENT",
    topic: { words, id },
    ...r.value,
    basis,
    evidence,
  };
}
