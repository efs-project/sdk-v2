// SPDX-License-Identifier: MIT
// A thing's tags as a Lens sees them ("what tags does this file have, in my view"). The chain's `about` reader lists
// every place anyone filed the thing at (TAG, either sign, newest first, each with its exact yes-count) and applies
// no Lens; this applies it, per (place, thing), by the tag Lens law (tags-0.1 §5.1): the first Lens author with a
// stance decides (BOUND: it applies, with their number; MASKED: "not this", the row is hidden). The Lens decides the
// tiers (S2, PM 2026-12-11; topicItems'): a Lens of authors shows the places they decide; a Lens ending with EVERYONE
// shows those first, then, reading the list again from its start, the places no listed author has a stance at and
// someone says yes to (`fromEveryone`); a listed author's "not this" hides a place from both. The page laws are
// topicItems': two
// limits (rows wanted, entries read), only EXHAUSTED ends a listing, and repeats are removed by place across pages
// through the cursor. Every reply is checked: each place names this thing at its own position, each head reply has
// one head per Lens author and agrees with the Lens law, and a deciding yes names this thing as its target.
import { keccak256 } from "viem";
import { type Basis, onEndpoint, type Session } from "../chain/pool.js";
import { throttled } from "../chain/rpc.js";
import {
  checkLensSize,
  type Efs,
  type EveryoneUnfinished,
  type LensInput,
  lensArg,
  lensKey,
  NO_AUTHORS,
  splitLens,
} from "../client.js";
import { type CallOpts, misuse, type Reason } from "../core/errors.js";
import { type Hex, lower, type PrincipalId } from "../core/hex.js";
import { utf8Encode } from "../core/platform.js";
import { type Ctx, EMPTY_BASIS, type Evidence } from "../files/bytes.js";
import { cursorRefused, seal } from "../files/cursor-seal.js";
import { basisOfCursor, pinAt } from "../files/everyone.js";
import { selectionAgrees } from "../files/folders.js";
import { ledgerViewsAbi, topicLookupReaderAbi } from "../generated/abis.js";
import { PURPOSES } from "../generated/constants.js";
import { positionKey } from "../protocol/keys.js";
import { chainStatus, headState } from "../protocol/status.js";
import { callsIn } from "./filenames.js";
import { budgetOf, canRead, leftOf, meterOf, prunedState, staleStep } from "./paging.js";
import { badReply, callOf, decoded } from "./plan.js";
import {
  checkTopicCursor,
  type Decider,
  dedupMemoryOf,
  endpointFault,
  rawView,
  refusal,
  type ScanStatus,
  type TopicCursor,
  type TopicTier,
  tierAt,
  unfinished,
} from "./read.js";
import { numberOf } from "./topics.js";

const SCAN: Readonly<Record<number, ScanStatus>> = {
  1: "EXHAUSTED",
  2: "LIMIT",
  3: "GAS",
  4: "ROWS",
};
/** The most `about` calls one page makes, each bounded, so a long run of hidden rows returns a page, never loops. */
const MAX_CALLS = 8;
const MAX_BACKOFFS = 4;
/** The most entries one `about` call reads (the reader's batch bound). */
const CALL_ENTRIES = 64;

export interface LensTagsOpts extends CallOpts {
  /**
   * The Lens (default: the client's default Lens). Its listed authors' places first; ending with EVERYONE, then the
   * places where none of them has a stance and someone says yes. `view` is gone (S2): the Lens decides.
   */
  lens?: LensInput;
  /** Rows wanted on this page (default 50). */
  rows?: number;
  /** List entries this page may read at most (default 256). */
  entries?: number;
  /**
   * A Lens ending with EVERYONE: the most reads (eth_calls) this call makes (default DEFAULT_TAG_BUDGET), checked
   * before each `about` call with its places' heads; at least one step a call. Ignored without the token.
   */
  budget?: number;
  cursor?: TopicCursor;
  /**
   * The things the cursor remembers to remove repeats across pages (default 256, at least 1): raisable, and the cursor
   * grows with it. Past it, `dedup.state` is "BOUNDED" (repeats may show again), never silent.
   */
  dedupMemory?: number;
  /** The newest authors sampled per row (default 0). */
  sample?: number;
}
/** One place the thing is in, as the Lens decided it. */
export interface ThingTagRow {
  /** No listed author has a stance there and someone says yes: the everyone tier (decider "public"). */
  fromEveryone?: true;
  topic: Hex;
  position: Hex;
  /** The deciding statement's number: the Lens author's, or 0 for the public tier. */
  number: number;
  decider: Decider;
  /** Authors who ever stated anything there, and how many say yes now (exact). */
  statements: bigint;
  yes: bigint;
  sample?: { sampled: number; yes: number; no: number; incomplete: boolean };
  /** The list entry the row came from (a binding ordinal). */
  entry: bigint;
}
export type ThingTagsPage =
  | {
      kind: "efs.thingTagsPage";
      status: "PRESENT";
      /** The tier this page read: "lens" the listed authors' places, "everyone" the rest (topicItems' tiers). */
      tier: Exclude<TopicTier, "raw">;
      thing: Hex;
      rows: readonly ThingTagRow[];
      /** True only when the chain said the list ended (EXHAUSTED). A short or empty page is not the end. */
      finished: boolean;
      scan: ScanStatus;
      next?: TopicCursor;
      /** COMPLETE: no row repeats a place already returned. BOUNDED: past the cursor's memory, repeats may slip. */
      dedup: { state: "COMPLETE" | "BOUNDED"; dropped: number };
      counts: {
        scanned: number;
        /** Places a Lens author says the thing is not in (MASKED decides). */
        deniedByLens: number;
        /** Places with no Lens stance left out: the Lens tier always; the everyone tier when nobody says yes. */
        noStance: number;
        /** The everyone tier: places a listed author decides, left out (the Lens tier gave them). */
        givenByLens: number;
        repeatsSkipped: number;
        calls: number;
        backoffs: number;
      };
      basis: Basis;
      evidence: Evidence;
    }
  | {
      kind: "efs.thingTagsPage";
      /** An everyone-tier page that stopped before the list's end and found no place is UNKNOWN UNFINISHED with `next`. */
      status: "UNKNOWN" | "INVALID";
      tier: Exclude<TopicTier, "raw">;
      thing: Hex;
      reason: Reason | EveryoneUnfinished<TopicCursor>;
      basis?: Basis;
      evidence: Evidence;
    };

type RawInfo = { q: { status: number }; scanStatus: number; scanned: bigint; next: Hex };
type RawPlace = {
  position: Hex;
  topic: Hex;
  thing: Hex;
  bindingOrdinal: bigint;
  statements: bigint;
  yes: bigint;
  sampled: number;
  sampleYes: number;
  sampleNo: number;
  incomplete: boolean;
};
type RawHead = { state: number; strength: number; target: Hex };

/**
 * A page of the places `thing` is filed at, under a Lens (see the file's header). The thing is any id the chain
 * tags: a file's subject, a record id, or a padded address. The unfiltered list is tagsOf.
 */
export async function lensTagsOf(
  efs: Efs,
  thing: Hex,
  o: LensTagsOpts = {},
): Promise<ThingTagsPage> {
  if (!/^0x[0-9a-fA-F]{64}$/.test(thing ?? ""))
    throw misuse("a thing is 32 bytes of hex (an id, or a padded address)");
  const asked = lower(thing);
  rawView((o as { view?: unknown }).view, "lensTagsOf (the raw list is tagsOf)", false);
  const d = efs.deployment;
  const lookup = d.readers.topicLookup;
  if (!lookup)
    throw misuse("this deployment names no topic lookup reader (it predates the tag release)");
  const split = splitLens(lensArg(efs, o.lens));
  checkLensSize(efs, split.authors.length);
  const lensList = split.authors;
  if (lensList.length === 0 && !split.everyone) throw misuse(NO_AUTHORS);
  const memory = dedupMemoryOf(o.dedupMemory);
  const sample = o.sample ?? 0;
  const query = keccak256(
    utf8Encode(JSON.stringify(["efs-sdk/thing-tags/2", asked, lensKey(split), sample])),
  );
  // Under the token, every page reads at the first page's block (the cursor carries it). A cursor is sealed.
  const pinned = split.everyone;
  const cursor =
    o.cursor === undefined ? undefined : checkTopicCursor(efs, o.cursor, query, "lensTagsOf");
  if (cursor === null)
    return {
      kind: "efs.thingTagsPage",
      status: "UNKNOWN",
      tier: tierAt(split, undefined),
      thing: asked,
      reason: cursorRefused(),
      evidence: { attempts: [], requests: 0 },
    };
  // The tier comes from the cursor only once its seal checks: nothing in a cursor is read before that.
  const tier = tierAt(split, cursor?.tier);
  const budget = budgetOf(split, o.budget, "lensTagsOf");
  // Each place's Lens heads: one read a place listed (none for the token alone).
  const rowCost = lensList.length > 0 ? 1 : 0;
  // The listing's last tier: its end is the listing's end.
  const last = tier === "everyone" || !split.everyone;
  const rowsWanted = Math.max(1, o.rows ?? 50);
  const entriesWanted = Math.max(1, o.entries ?? 4 * CALL_ENTRIES);
  const none: Evidence = { attempts: [], requests: 0 };
  const pin = await pinAt(efs, pinned ? cursor?.basis : undefined, o);
  if (!pin.ok)
    return {
      kind: "efs.thingTagsPage",
      status: "UNKNOWN",
      tier,
      thing: asked,
      reason: pin.reason,
      evidence: pin.evidence ?? none,
    };
  const basis = pin.basis;
  const ctx: Ctx = { efs, requests: 0 };
  type Out =
    | {
        kind: "page";
        rows: ThingTagRow[];
        scan: ScanStatus;
        next: Hex;
        seen: Hex[];
        bounded: boolean;
        dropped: number;
        counts: Extract<ThingTagsPage, { status: "PRESENT" }>["counts"];
      }
    | { kind: "refused"; status: "UNKNOWN" | "INVALID"; reason: Reason };
  const r = await onEndpoint<Out>(
    efs._internal.pool,
    async (s: Session) => {
      const seenList: Hex[] = [...(cursor?.seen ?? [])];
      const seen = new Set<string>(seenList);
      let bounded = cursor?.bounded ?? false;
      let next: Hex = cursor?.next ?? "0x";
      const meter = meterOf(budget, ctx);
      let dropped = 0;
      const rows: ThingTagRow[] = [];
      const counts = {
        scanned: 0,
        deniedByLens: 0,
        noStance: 0,
        givenByLens: 0,
        repeatsSkipped: 0,
        calls: 0,
        backoffs: 0,
      };
      let scan: ScanStatus = "LIMIT";
      let read = 0;
      let entryCap = CALL_ENTRIES;
      while (counts.calls < MAX_CALLS) {
        // Each entry gives at most one row, so a call never reads more entries than rows are still wanted.
        let limit = Math.min(entryCap, entriesWanted - read, rowsWanted - rows.length);
        if (limit <= 0) break;
        // The budget, before each step (an about call and its places' heads); an attempt's first step always goes.
        if (!canRead(meter, ctx, 1 + rowCost)) break;
        if (meter && rowCost > 0)
          limit = Math.max(1, Math.min(limit, Math.floor((leftOf(meter, ctx) - 1) / rowCost)));
        ctx.requests += 1;
        const [out] = await callsIn(s, basis.blockHash, [
          callOf(lookup, topicLookupReaderAbi, "about", [asked, sample, EMPTY_BASIS, next, limit]),
        ]);
        if (cursor?.basis && out && !out.ok && out.kind === "rpc" && prunedState(out.message))
          return staleStep();
        // The node's own refusal (out of gas, most likely): the same call with half the bounds, a few times. A reply
        // that fails a check below, or a throttle (429, -32005), is the endpoint's: it fails over, never retried smaller.
        if (
          out &&
          !out.ok &&
          out.kind === "rpc" &&
          !throttled(out) &&
          counts.backoffs < MAX_BACKOFFS &&
          limit > 1
        ) {
          counts.backoffs++;
          entryCap = Math.max(1, Math.floor(limit / 2));
          continue;
        }
        counts.calls++;
        const dec = decoded<[RawInfo, readonly RawPlace[]]>(topicLookupReaderAbi, "about", out);
        if (!dec.ok) return dec;
        const [info, raw] = dec.value;
        const fault = endpointFault(Number(info.q.status));
        if (fault) return { ok: false, retryElsewhere: true, reason: fault };
        const refused = refusal(Number(info.q.status));
        if (refused) {
          if (refused.reason.code === "BASIS_STALE" && !cursor)
            return { ok: false, retryElsewhere: true, reason: refused.reason };
          return { ok: true, value: { kind: "refused", ...refused } };
        }
        const st = SCAN[Number(info.scanStatus)];
        if (!st) return badReply("about (an unknown scan status)");
        if (st !== "EXHAUSTED" && (info.next === "0x" || info.next.length <= 2))
          return badReply("about (a page that is not the end gave no resume point)");
        if (Number(info.scanned) === 0 && st !== "EXHAUSTED")
          return badReply("about (a page read nothing and did not end)");
        if (raw.length > limit) return badReply("about (more rows than entries asked)");
        for (const p of raw)
          if (
            lower(p.thing) !== asked ||
            lower(positionKey(PURPOSES.tag, lower(p.topic), asked)) !== lower(p.position)
          )
            return badReply("about (a listed place does not name this thing)");
        // The Lens at each place: every Lens author's head at its position, in one batch (≤ 100 calls each). A Lens that
        // is the token alone has no listed author: no heads to read, and no stance anywhere.
        const heads =
          lensList.length > 0
            ? await callsIn(
                s,
                basis.blockHash,
                raw.map((p) =>
                  callOf(d.readers.ledgerViews, ledgerViewsAbi, "headsAt", [
                    d.ledger,
                    lensList,
                    p.position,
                  ]),
                ),
              )
            : [];
        if (lensList.length > 0) ctx.requests += raw.length;
        for (const [k, p] of raw.entries()) {
          let states: ReturnType<typeof headState>[] = [];
          let all: readonly RawHead[] = [];
          if (lensList.length > 0) {
            const h = decoded<[number, unknown, number, readonly RawHead[]]>(
              ledgerViewsAbi,
              "headsAt",
              heads[k],
            );
            if (!h.ok) return h;
            const [status, , selectedIndex, got] = h.value;
            if (got.length !== lensList.length)
              return badReply("headsAt (one head per Lens author)");
            all = got;
            states = all.map((x) => headState(Number(x.state)));
            const cs = chainStatus(Number(status));
            if (!selectionAgrees(cs, Number(selectedIndex), states))
              return badReply("headsAt (its selection)");
          }
          const first = states.findIndex((x) => x === "BOUND" || x === "MASKED");
          let decider: Decider | null = null;
          let number = 0;
          if (first >= 0 && states[first] === "MASKED") {
            counts.deniedByLens++;
            continue;
          }
          if (first >= 0 && tier === "everyone") {
            // A listed author decides: the Lens tier gave it (or hid it, above).
            counts.givenByLens++;
            continue;
          }
          if (first >= 0) {
            const head = all[first] as RawHead;
            // A yes about this thing names it as its target (TAG: target = role = the thing): the Realm's final
            // validator refuses any other TAG bind (FilesFinalValidator, E_FILES_FINAL code 14), so a head that says
            // otherwise contradicts the chain, whoever wrote it: the endpoint's fault.
            if (lower(head.target) !== asked)
              return badReply("headsAt (a deciding yes about another thing)");
            number = numberOf(1, Number(head.strength)) as number;
            decider = {
              kind: "lens",
              index: first,
              author: lensList[first] as PrincipalId,
              number,
            };
          } else if (tier === "everyone" && BigInt(p.yes) > 0n) {
            decider = { kind: "public" };
          } else {
            counts.noStance++;
            continue;
          }
          const topic = lower(p.topic);
          if (seen.has(topic)) {
            counts.repeatsSkipped++;
            continue;
          }
          seen.add(topic);
          if (seenList.length < memory) seenList.push(topic);
          else {
            bounded = true;
            dropped++;
          }
          rows.push({
            ...(decider.kind === "public" ? { fromEveryone: true as const } : {}),
            topic,
            position: lower(p.position),
            number,
            decider,
            statements: BigInt(p.statements),
            yes: BigInt(p.yes),
            ...(Number(p.sampled) > 0
              ? {
                  sample: {
                    sampled: Number(p.sampled),
                    yes: Number(p.sampleYes),
                    no: Number(p.sampleNo),
                    incomplete: p.incomplete,
                  },
                }
              : {}),
            entry: BigInt(p.bindingOrdinal),
          });
        }
        read += Number(info.scanned);
        counts.scanned += Number(info.scanned);
        next = info.next;
        scan = st;
        if (st === "EXHAUSTED" || rows.length >= rowsWanted) break;
      }
      return {
        ok: true,
        value: { kind: "page", rows, scan, next, seen: seenList, bounded, dropped, counts },
      };
    },
    o,
  );
  const evidence: Evidence = {
    attempts: [...pin.evidence.attempts, ...r.attempts],
    requests: ctx.requests,
  };
  if (!r.ok)
    return {
      kind: "efs.thingTagsPage",
      status: "UNKNOWN",
      tier,
      thing: asked,
      reason: r.reason,
      basis,
      evidence,
    };
  const v = r.value;
  if (v.kind === "refused")
    return {
      kind: "efs.thingTagsPage",
      status: v.status,
      tier,
      thing: asked,
      reason: v.reason,
      basis,
      evidence,
    };
  const ended = v.scan === "EXHAUSTED";
  // The listing ends only at its last tier's end: the Lens tier's end leads into everyone's, from the list's start.
  const finished = ended && last;
  const onward: TopicCursor | undefined = finished
    ? undefined
    : seal(efs, {
        v: 1 as const,
        query,
        next: ended ? "0x" : v.next,
        seen: v.seen,
        bounded: v.bounded,
        ...(tier === "everyone" || ended ? { tier: "everyone" as const } : {}),
        ...(pinned ? { basis: basisOfCursor(basis) } : {}),
      });
  if (tier === "everyone" && onward && v.rows.length === 0)
    return {
      kind: "efs.thingTagsPage",
      status: "UNKNOWN",
      tier,
      thing: asked,
      reason: unfinished("lensTagsOf", onward),
      basis,
      evidence,
    };
  return {
    kind: "efs.thingTagsPage",
    status: "PRESENT",
    tier,
    thing: asked,
    rows: v.rows,
    finished,
    scan: v.scan,
    ...(onward ? { next: onward } : {}),
    dedup: { state: v.bounded ? "BOUNDED" : "COMPLETE", dropped: v.dropped },
    counts: v.counts,
    basis,
    evidence,
  };
}
