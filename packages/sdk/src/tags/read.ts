// SPDX-License-Identifier: MIT
// Topic reads (the tag release's readers: TopicMineReader, TopicEveryoneReader, TopicLookupReader), at one block:
//   topicItems   a page of things at a place (a topic or a home), exact or with everything below it (roll-up):
//                Mine (the Lens's own statements), Everyone (rows someone says yes to, minus what the Lens hides) or
//                Raw (every row). Each row says who decided it: a Lens author, or the public tier.
//   tagsOf       every place a thing is filed at, either sign, with its yes-count.
//   topicChildren, wordPage, topicPath   the directory: a topic's children, a word's places, a topic's words.
//   placeCount, authorCount              the counts, one read each ("about" figures, never row counts).
// The page laws (tag spec 3.3): a page reads at most `entries` list entries and returns at most `rows` rows,
// whichever comes first. Skipped rows (nobody says yes, hidden, repeats) return nothing, so a page may be short or
// empty while entries remain: only the chain's EXHAUSTED ends a listing, and every other page carries a cursor. The
// chain removes repeats within one call; the SDK removes them by thing across calls and pages (the cursor carries the
// things already returned, up to a bound, past which `dedup` says BOUNDED). Per-call bounds come from the gas model's
// `reads` section (page × Lens per view, rows and entries per call), so no call is too big for an endpoint.
import { decodeFunctionResult, encodeFunctionData, hexToBytes, keccak256 } from "viem";
import { feeScheduleOf } from "../actions/split.js";
import { type CallRequest, callsAt } from "../chain/basis.js";
import { type Basis, onEndpoint, type Session, type Step } from "../chain/pool.js";
import { type RpcOutcome, throttled } from "../chain/rpc.js";
import {
  checkLensSize,
  checkViewLensAt,
  type Efs,
  type EveryoneUnfinished,
  type LensInput,
  type LensSplit,
  lensArg,
  lensKey,
  NO_AUTHORS,
  splitLens,
} from "../client.js";
import { type CallOpts, misuse, type Reason, reason } from "../core/errors.js";
import { type Address, bytesToHex, type Hex, lower, type PrincipalId } from "../core/hex.js";
import { checkKinds, type ViewKind } from "../core/kinds.js";
import { utf8Encode } from "../core/platform.js";
import { type Ctx, decodeHead, EMPTY_BASIS, type Evidence, headCall } from "../files/bytes.js";
import { cursorRefused, seal, sealed } from "../files/cursor-seal.js";
import { basisOfCursor, type CursorBasis, pinAt } from "../files/everyone.js";
import { decodeCreator, subjectInfoCall } from "../files/folders.js";
import {
  ledgerReadsAbi,
  ledgerViewsAbi,
  topicEveryoneReaderAbi,
  topicLookupReaderAbi,
  topicMineReaderAbi,
} from "../generated/abis.js";
import { PURPOSES } from "../generated/constants.js";
import { GAS_READS } from "../generated/gas.js";
import { foldLoaded, foldReady } from "../names/fold.js";
import type { FoldStep } from "../names/links.js";
import { decodeScalars } from "../names/name.js";
import { positionKey, recordId } from "../protocol/keys.js";
import { chainStatus } from "../protocol/status.js";
import { callsIn } from "./filenames.js";
import {
  budgetOf,
  canRead,
  leftOf,
  type Meter,
  meterOf,
  pinOf,
  prunedState,
  staleStep,
} from "./paging.js";
import { badReply, READ_IDS } from "./plan.js";
import {
  checkWord,
  childId,
  homeId,
  pathId,
  type TopicId,
  topicTypesOf,
  wordPageId,
} from "./topics.js";
import { foldTyped } from "./typed.js";

/** A place: a topic by its words or its id, or a home (an address). */
export type TopicPlace =
  | readonly string[]
  | { kind: "topic"; id: Hex }
  | { kind: "home"; address: Address };
/**
 * The one view left (S2, PM 2026-12-11): "raw", every row, no Lens, no rule. Mine and Everyone are gone: the Lens
 * decides (a Lens of authors reads them alone; a Lens ending with EVERYONE reads them, then everyone).
 */
export type TopicView = "raw";
/**
 * Which tier a page read: "lens" the listed authors' rows (the Mine readers), "everyone" the rows no listed author
 * decides (a Lens ending with EVERYONE, after the listed authors' tier), "raw" the raw view.
 */
export type TopicTier = "lens" | "everyone" | "raw";
/** @internal The reader a tier calls: TopicMineReader.mine for the Lens tier, TopicEveryoneReader.everyone else. */
export type ReaderMode = "mine" | "everyone" | "raw";
/** Why a page stopped: the list ended (the only end), or a bound was reached (entries, gas, rows). */
export type ScanStatus = "EXHAUSTED" | "LIMIT" | "GAS" | "ROWS";

/** Who decided a row: a Lens author (with their index and number), or the public tier (someone says yes). */
export type Decider =
  | { kind: "lens"; index: number; author: PrincipalId; number: number }
  | { kind: "public" }
  /** Raw rows apply no rule. */
  | { kind: "none" };

/**
 * What a row's thing is, at the page's block. A record is a "folder" (files-directory/1), a "revision" (files-root/1 or
 * files-child/1), a "topic" (topic/1 or topic-word/1) or a "record" (a record of any other Type, named in `typeId`:
 * another app's record). A padded address is an "address". A created subject is a "subject": a file, or another app's
 * subject. The exact tier (`kindsExact`) tells those apart: "file" when its creator's HEAD names a Files revision, else
 * "other". Anything else (no record and no subject has the id) is "other".
 */
export type ThingKind =
  | "file"
  | "subject"
  | "folder"
  | "revision"
  | "topic"
  | "record"
  | "address"
  | "other";
/** @internal */
export const THING_KINDS: readonly ThingKind[] = [
  "file",
  "subject",
  "folder",
  "revision",
  "topic",
  "record",
  "address",
  "other",
];

export interface TopicRow {
  /**
   * By an author who is not one of the Lens's listed authors, token or no token: the public tier of the Everyone view
   * (decider "public").
   */
  fromEveryone?: true;
  /** The thing (the position's role): a file's subject, a record id, or a padded address. */
  thing: Hex;
  /** What the thing is (ThingKind). Without the exact tier a created subject is "subject", never "file". */
  kind: ThingKind;
  /** The thing's record Type, when it is a record (a folder, a revision, a topic or a "record" of another Type). */
  typeId?: Hex;
  /** The topic it was filed under (the place itself, or a topic below it in a roll-up). */
  topic: Hex;
  position: Hex;
  /** The deciding statement's number (Mine: the Lens author's; Everyone: the Lens author's or 0 for the public tier). */
  number: number;
  decider: Decider;
  /** Everyone and Raw: authors who ever stated anything at the position, and how many say yes now (exact). */
  statements?: bigint;
  yes?: bigint;
  /** A sample of the newest authors (`sample` > 0): how many say yes and no, and whether it covered them all. */
  sample?: { sampled: number; yes: number; no: number; incomplete: boolean };
  /** The list entry the row came from (a binding ordinal). */
  entry: bigint;
}

/** Continues a listing: the chain's resume point, and the things already returned (for de-duplication). */
export interface TopicCursor {
  v: 1;
  query: Hex;
  next: Hex;
  seen: readonly Hex[];
  /** More things were returned than `seen` holds: de-duplication past it is bounded. */
  bounded: boolean;
  /** The everyone tier (a Lens ending with EVERYONE, past its listed authors' rows); absent: the listing's first tier. */
  tier?: "everyone";
  /**
   * A Lens ending with EVERYONE: the block every page of this listing reads at (its first page's, both tiers), so
   * the two tiers never mix two states of the chain. Absent without the token (each page reads its own block).
   */
  basis?: CursorBasis;
  /**
   * topicItems and textsAt: every reader call of this listing so far, from its origin and in both tiers, was one the
   * index vouched for (listingVouched), and every page's tail read its rows whole. The last page is COMPLETE only
   * when it still holds there. Trusted only under the seal; absent: not vouched.
   */
  vouched?: boolean;
  /**
   * HMAC-SHA256 of the rest under this client's own key (files/cursor-seal.ts): the read trusts nothing else in the
   * cursor. Changed in any byte, or made by another client, it is UNKNOWN CURSOR_REFUSED: read again from the start.
   */
  seal: Hex;
}

export interface TopicItemsOpts extends CallOpts {
  /**
   * "raw" (every row, no Lens, no rule), or left out: the Lens decides. Mine and Everyone are gone (S2): a Lens of
   * authors reads their rows alone; a Lens ending with EVERYONE reads them first, then everyone's rows no listed author
   * decides (`fromEveryone`); `[EVERYONE]` alone reads everyone with no Lens.
   */
  view?: TopicView;
  /** The Lens (default: the client's default Lens). Raw reads none. */
  lens?: LensInput;
  /** Everything below the place too (topics only). */
  below?: boolean;
  /** Rows wanted on this page (default 50). */
  rows?: number;
  /** List entries this page may read at most (default: 4 × the per-call entry bound). */
  entries?: number;
  /**
   * A Lens ending with EVERYONE: the most reads (eth_calls, each call of a batch counted) this call makes, a whole
   * number of at least 1, no cap (default DEFAULT_TAG_BUDGET). Checked before each read; a call always makes at least
   * one step (one list call and its rows' reads), so a read always moves on. Ignored without the token.
   */
  budget?: number;
  cursor?: TopicCursor;
  /**
   * The things the cursor remembers to remove repeats across pages (default 256, at least 1): raisable, and the cursor
   * grows with it. Past it, `dedup.state` is "BOUNDED" (repeats may show again), never silent.
   */
  dedupMemory?: number;
  /** Everyone and Raw: the newest authors to sample per row (default 0). */
  sample?: number;
  /** Folds each typed word of a place given by words. */
  fold?: FoldStep;
  /**
   * Only rows of these kinds. The SDK filters (the chain lists every kind), so a page may read further to fill
   * `rows`; what it leaves out is counted in `counts.filtered` and still remembered for de-duplication. With "file",
   * the exact tier is on, and "subject" can't be asked for with it. The filter is part of the listing (its cursor).
   */
  kinds?: readonly ViewKind[];
  /** The exact tier: a created subject is "file" (its creator's HEAD names a Files revision) or "other". Two more
   *  round trips a page, for the subjects only. */
  kindsExact?: boolean;
}

export type TopicPage =
  | {
      kind: "efs.topicPage";
      status: "PRESENT";
      /** The tier this page read (a Lens ending with EVERYONE reads "lens", then "everyone"). */
      tier: TopicTier;
      place: Hex;
      rows: readonly TopicRow[];
      /** True only when the chain said the list ended (EXHAUSTED). A short or empty page is not the end. */
      finished: boolean;
      scan: ScanStatus;
      next?: TopicCursor;
      /**
       * COMPLETE only on the page that ends the listing (`finished`), and only when every reader call of the listing,
       * from its origin, on every page and in both tiers of a Lens ending with EVERYONE, was one the index vouched for
       * (the chain's page laws; listingVouched). PARTIAL on every other page. The verdict across pages travels in the
       * sealed cursor and is the SDK's; each call's vouching is the chain's.
       */
      coverage: "COMPLETE" | "PARTIAL";
      /** COMPLETE: no row repeats a thing already returned. BOUNDED: past the cursor's memory, repeats may slip. */
      dedup: { state: "COMPLETE" | "BOUNDED"; dropped: number };
      counts: {
        scanned: number;
        rawTotal: bigint;
        positionsEver: bigint;
        repeatsSkipped: number;
        calls: number;
        /** Rows left out of a roll-up because a Lens author hid the child topic they were filed under. */
        hiddenByChild: number;
        /** Calls tried again with smaller bounds after the node refused them. */
        backoffs: number;
        /** Things the `kinds` filter left out (each once: a left-out thing is remembered like a returned one). */
        filtered: number;
        /** The everyone tier: rows a listed author decides, left out (the Lens tier gave them). */
        givenByLens: number;
      };
      basis: Basis;
      evidence: Evidence;
    }
  | {
      kind: "efs.topicPage";
      /**
       * UNKNOWN: nothing decided (never an empty page). INVALID: the reader refused the query. An everyone-tier page
       * that stopped before its list's end and found no row is UNKNOWN with reason UNFINISHED and `next` (read on).
       */
      status: "UNKNOWN" | "INVALID";
      tier: TopicTier;
      place: Hex;
      reason: Reason | EveryoneUnfinished<TopicCursor>;
      basis?: Basis;
      evidence: Evidence;
    };

/** @internal */
export const SCAN: Readonly<Record<number, ScanStatus>> = {
  1: "EXHAUSTED",
  2: "LIMIT",
  3: "GAS",
  4: "ROWS",
};
/** Gas the reader keeps for its return encoding and one more batch of rows. */
export const GAS_RESERVE = 1_000_000n;
/** The most reader calls one page makes (each bounded), so a heavily padded list returns a page, never loops. */
const MAX_CALLS = 8;
/** How many times one page halves a call's bounds after the node refuses it (out of gas). */
export const MAX_BACKOFFS = 4;
/** The lookup reader's own page (TopicLookupReader BY_NAME_MAX): the chain's bound, continued by cursor. */
const LOOKUP_PAGE_MAX = 64;
/** The things a cursor remembers for de-duplication by default (`dedupMemory`, raisable: the cursor grows with it). */
export const SEEN_MAX = 256;
/** @internal The cursor's memory: `dedupMemory`, a whole number of at least 1 (default SEEN_MAX). */
export const dedupMemoryOf = (n: number | undefined): number => {
  const m = n ?? SEEN_MAX;
  if (!Number.isSafeInteger(m) || m < 1)
    throw misuse("dedupMemory is a whole number of at least 1");
  return m;
};
/** @internal */
export const NO_DECIDER = 255;

const callOf = (
  to: Hex,
  abi: readonly unknown[],
  functionName: string,
  args: readonly unknown[],
): CallRequest => ({
  to: to as `0x${string}`,
  data: encodeFunctionData({ abi: abi as never, functionName, args } as never),
});
const failed = (out: { ok: false; reason: Reason } | undefined): Step<never> => ({
  ok: false,
  retryElsewhere: true,
  reason: out ? out.reason : reason("RPC_UNAVAILABLE", "transient"),
});
function decoded<T>(
  abi: readonly unknown[],
  fn: string,
  out: { ok: boolean; result?: unknown } | undefined,
): Step<T> {
  if (!out?.ok) return failed(out as { ok: false; reason: Reason } | undefined);
  try {
    return {
      ok: true,
      value: decodeFunctionResult({
        abi: abi as never,
        functionName: fn,
        data: out.result as Hex,
      } as never) as T,
    };
  } catch {
    return {
      ok: false,
      retryElsewhere: true,
      reason: reason("RPC_ERROR", "transient", `${fn} did not decode`),
    };
  }
}

/**
 * @internal The `kinds` options, checked: the sorted filter (null for none) and whether the exact tier is on. Kinds
 * come from the one vocabulary of every view (core/kinds.ts): a folder-only kind ("invalid") is accepted and matches
 * nothing here; a string outside it is MISUSE.
 */
export function kindsQuery(o: { kinds?: readonly ViewKind[]; kindsExact?: boolean }): {
  filter: ViewKind[] | null;
  exact: boolean;
} {
  const filter = o.kinds === undefined ? null : checkKinds(o.kinds);
  // "file" can only be decided by the exact tier, so asking for it turns the tier on.
  const exact = o.kindsExact === true || (filter?.includes("file") ?? false);
  if (exact && filter?.includes("subject"))
    throw misuse(
      'with the exact tier on (kindsExact, or "file" in kinds) a subject is "file" or "other": "subject" never shows',
    );
  return { filter, exact };
}

/** A place's id (and whether it is a topic). MISUSE for refused words. */
export function placeId(
  efs: Efs,
  p: TopicPlace,
  fold?: FoldStep,
): { id: Hex; topic: boolean; at?: { words: readonly string[] } | { address: string } } {
  if (Array.isArray(p)) {
    const t = topicTypesOf(efs.deployment);
    // Text that cannot be a word after the fold is refused here, naming the rule and the character (PM ruling C):
    // never an id no write can make, read as an empty page.
    const words = (p as readonly unknown[]).map((typed, i) => foldTyped(typed, i, fold).word);
    return { id: pathId(t, words), topic: true, at: { words } };
  }
  const q = p as { kind: string; id?: Hex; address?: Address };
  if (q.kind === "topic") {
    if (!/^0x[0-9a-fA-F]{64}$/.test(q.id ?? "")) throw misuse("a topic id is 32 bytes of hex");
    return { id: lower(q.id as Hex), topic: true };
  }
  if (q.kind === "home")
    return {
      id: homeId(q.address as Address),
      topic: false,
      at: { address: q.address as Address },
    };
  throw misuse("a place is a list of words, { kind: 'topic', id } or { kind: 'home', address }");
}

/**
 * @internal A topic reader's status that a sound reader can't give the SDK's well-formed query (a Lens of 1 to 64
 * principals, calls sized by the read bounds, the pinned deployment's own readers, continuations it built): LIMIT_EXCEEDED,
 * INVALID, UNSUPPORTED or a status outside the vocabulary. The endpoint's fault: fail over, never "this can never work".
 * Null for a status refusal() answers (BASIS_STALE, UNKNOWN) or a served one.
 */
export function endpointFault(code: number): Reason | null {
  const st = chainStatus(code);
  if (st === "PRESENT" || st === "BASIS_STALE" || st === "UNKNOWN") return null;
  return reason("RPC_ERROR", "transient", `the reader answered ${st}`);
}

/**
 * @internal Status of a reader reply, as a refusal for anything but PRESENT. Callers ask endpointFault() first, so
 * only BASIS_STALE and UNKNOWN reach it (LIMIT_EXCEEDED and UNSUPPORTED are endpoint faults that fail over).
 */
export function refusal(code: number): { status: "UNKNOWN" | "INVALID"; reason: Reason } | null {
  const st = chainStatus(code);
  if (st === "PRESENT") return null;
  if (st === "BASIS_STALE")
    return {
      status: "UNKNOWN",
      reason: reason("BASIS_STALE", "after-replan", "the listing moved on: start again"),
    };
  if (st === "UNKNOWN")
    return {
      status: "UNKNOWN",
      reason: reason("NOT_YET_DECIDABLE", "transient", "the index can't vouch for this list yet"),
    };
  // Anything else is endpointFault's, which every caller asks first: a guard, never reached.
  return {
    status: "INVALID",
    reason: reason("UNSUPPORTED_PROFILE", "never", `the reader answered ${st}`),
  };
}

type ReadBounds = {
  pageTimesLens: {
    mineExact: number;
    mineBelow: number;
    everyoneExact: number;
    everyoneBelow: number;
  };
  maxRows: number;
  limitEntries: number;
};
const RECOMMENDED = GAS_READS.recommended as unknown as Record<string, ReadBounds>;
/**
 * With no pair: each field the smallest any pair recommends (PM 2026-12-09), so a document whose pair is unmeasured
 * or unknown (a Shanghai one with `pair: null`) never starts above its own chain's bounds.
 */
const LEAST: ReadBounds = (() => {
  const all = Object.values(RECOMMENDED);
  const min = (f: (r: ReadBounds) => number) => Math.min(...all.map(f));
  return {
    pageTimesLens: {
      mineExact: min((r) => r.pageTimesLens.mineExact),
      mineBelow: min((r) => r.pageTimesLens.mineBelow),
      everyoneExact: min((r) => r.pageTimesLens.everyoneExact),
      everyoneBelow: min((r) => r.pageTimesLens.everyoneBelow),
    },
    maxRows: min((r) => r.maxRows),
    limitEntries: min((r) => r.limitEntries),
  };
})();

/** The gas model's read bounds for this deployment's (target, schedule) pair; the least of every pair's without one. */
/** @internal */
export function bounds(efs: Efs): ReadBounds {
  const pair = feeScheduleOf(efs.deployment)?.pair;
  return (pair !== undefined ? RECOMMENDED[pair] : undefined) ?? LEAST;
}

/** @internal */
export type RawInfo = {
  q: { status: number };
  listingCoverage: number;
  scanStatus: number;
  startsAtOrigin: boolean;
  completeFromOrigin: boolean;
  scanned: bigint;
  /** The entry the next page reads first (the newest not yet processed); 0 exactly at EXHAUSTED on a served page. */
  frontier: bigint;
  rawTotal: bigint;
  positionsEver: bigint;
  repeatsSkipped: bigint;
  next: Hex;
};
/** @internal */
export type RawMine = {
  position: Hex;
  topic: Hex;
  thing: Hex;
  decider: number;
  principalId: Hex;
  number: number;
  bindingOrdinal: bigint;
};
/** @internal */
export type RawPlace = {
  position: Hex;
  topic: Hex;
  thing: Hex;
  bindingOrdinal: bigint;
  decider: number;
  number: number;
  statements: bigint;
  yes: bigint;
  sampled: number;
  sampleYes: number;
  sampleNo: number;
  incomplete: boolean;
};

/**
 * A page of things at a place. See the page laws above: a short or empty page with `finished: false` means "read on
 * with `next`", never "nothing more".
 */
export async function topicItems(
  efs: Efs,
  place: TopicPlace,
  o: TopicItemsOpts = {},
): Promise<TopicPage> {
  const { filter, exact } = kindsQuery(o);
  return (await listing<TopicRow>(efs, place, o, {
    // A filter is applied per call, so only kept rows count toward `rows`; without one, every row's kind is read
    // once, at the end of the page.
    perCall: filter !== null,
    // A filter changes which rows a listing holds (and the things its cursor remembers), so it is part of it.
    query: filter ? [{ kinds: filter, exact }] : [],
    run: async (s, basis, ctx, fresh) => {
      const k = await kindsOf(
        s,
        basis,
        ctx,
        fresh.map((x) => x.thing),
        exact,
      );
      if (!k.ok) return k;
      const rows: TopicRow[] = [];
      let filtered = 0;
      for (const x of fresh) {
        const got = k.value.get(x.thing) as Kinded;
        if (!filter || filter.includes(got.kind)) rows.push({ ...x, ...got });
        else filtered++;
      }
      return { ok: true, value: { rows, filtered } };
    },
  })) as TopicPage;
}

/** @internal A listing's row before its tail reads anything about the thing. */
export type BareRow = Omit<TopicRow, "kind" | "typeId">;
/**
 * @internal What a listing does with the rows it lists, on the same endpoint at the same block: once at the end of
 * the page (one more round trip a page), or after each call (a filter: only kept rows count toward `rows`, and the
 * ones it leaves out are counted in `counts.filtered`). `query` is added to the cursor's query, so a cursor of one
 * read is never taken by another.
 */
export type ListingTail<R> = {
  perCall: boolean;
  query: readonly unknown[];
  /** The read's name, for its refusals (default "topicItems"). */
  what?: string;
  /**
   * The most reads (eth_calls) `run` makes for one row: the budget holds them back before the list call that lists
   * the row (default 0). A tail with optional reads past these checks `meter` before each (canRead).
   */
  rowCost?: number;
  /**
   * The everyone tier keeps the rows a listed author decides too (textsAt: strangers' yeses to a text the Lens tier
   * showed are rows of their own), seen apart from the Lens tier's, instead of counting them in `givenByLens`.
   */
  everyoneKeepsDecided?: boolean;
  /** `mode`: the reader the page's tier called (the Lens tier's rows are the listed authors' alone). */
  run: (
    s: Session,
    basis: Basis,
    ctx: Ctx,
    rows: BareRow[],
    mode: ReaderMode,
    meter: Meter | null,
  ) => Promise<Step<{ rows: R[]; filtered: number; partial?: boolean }>>;
  // `partial`: the tail could not read a row whole (textsAt: a text's authors), so the listing is never COMPLETE.
};
/** @internal A topic page whose rows are a tail's. */
export type ListingPage<R> =
  | (Omit<Extract<TopicPage, { status: "PRESENT" }>, "rows"> & { rows: readonly R[] })
  | Exclude<TopicPage, { status: "PRESENT" }>;

/**
 * @internal The `view` option of the tag reads, checked (S2, PM 2026-12-11): true for "raw", false when left out. Mine
 * and Everyone are gone (the Lens decides), so either is MISUSE saying what replaces it, never read as something else.
 */
export function rawView(view: unknown, what: string, raw = true): boolean {
  if (view === undefined) return false;
  if (raw && view === "raw") return true;
  throw misuse(
    `${what}: view is ${raw ? '"raw" or ' : ""}left out: the Lens decides (Mine and Everyone are gone: a Lens of authors reads their rows alone; end it with EVERYONE to read everyone's after them)`,
  );
}

/**
 * @internal Which tier a Lens read is on (S2): its listed authors' ("lens", the Mine readers, unchanged) first, then,
 * for a Lens ending with EVERYONE, everyone's ("everyone": the rows no listed author decides). A Lens that is the
 * token alone has only the everyone tier. A cursor names the everyone tier once the Lens tier ended.
 */
export function tierAt(split: LensSplit, cursorTier: unknown): "lens" | "everyone" {
  if (cursorTier !== undefined && cursorTier !== "everyone")
    throw misuse("this cursor's tier is not one a listing has");
  if (cursorTier === "everyone" && !split.everyone)
    throw misuse(
      "this cursor belongs to another listing (its everyone tier is a Lens ending with EVERYONE's)",
    );
  return split.authors.length === 0 || cursorTier === "everyone" ? "everyone" : "lens";
}

/**
 * @internal Reads a roll-up (`below`) promises a row before its list call: its topic's path walk and the hidden-child
 * stance there, one each at most for a topic not yet walked this call (a deeper walk is read whole once begun: path
 * depth has no cap, and a walk is never cut in two).
 */
export const ROLLUP_ROW_COST = 2;

/** @internal A listing cursor, its seal checked: everything in it is this client's own. */
export interface CheckedCursor {
  next: Hex;
  seen: readonly Hex[];
  bounded: boolean;
  tier?: "everyone";
  basis?: CursorBasis;
  /** Every call of the listing so far was vouched for (TopicCursor.vouched; absent there: false). */
  vouched: boolean;
}

/**
 * @internal One served topic-reader call against the page laws (contracts TopicPageInfo; TopicReaderBase._finish): a
 * served page's lists are all COMPLETE in the index (the list-coverage rule: otherwise the page is refused), so its
 * `listingCoverage` is about paging alone: COMPLETE exactly when the call started at the listing's origin (`sent` is
 * "0x") and ended it (EXHAUSTED), which is `completeFromOrigin`; PARTIAL on every other served call, a continuation's
 * last included. A call that says exactly that is vouched: its rows are the listing's, from where it resumed to where
 * it stopped, all lists covered. So calls chained from the origin to an EXHAUSTED end, every one vouched, are the
 * whole listing (as of its origin: entries appended later are not part of it). Anything else is not vouched (the
 * listing ends PARTIAL), and a claim of a whole listing the call cannot be is the endpoint's fault (fail over).
 */
export function listingVouched(
  sent: Hex,
  st: ScanStatus,
  info: { listingCoverage: number; startsAtOrigin: boolean; completeFromOrigin: boolean },
): { ok: true; vouched: boolean } | { ok: false; fault: string } {
  const origin = sent === "0x" || sent.length <= 2;
  const whole = origin && st === "EXHAUSTED";
  const cov = Number(info.listingCoverage);
  if ((info.completeFromOrigin || cov === 3) && !whole)
    return { ok: false, fault: "the reader claimed a whole listing it cannot be" };
  return {
    ok: true,
    vouched:
      info.startsAtOrigin === origin &&
      info.completeFromOrigin === whole &&
      cov === (whole ? 3 : 2),
  };
}

/**
 * @internal The one place a tag listing's cursor (topicItems, textsAt, lensTagsOf) is read. Not a cursor of this
 * read (its version, or its query: the read, place, Lens with its token, options) is MISUSE; then its seal
 * (files/cursor-seal.ts): a cursor changed in any byte (a row it says was given, where it resumes, its tier, its
 * block) or made by another client is null, which the read answers UNKNOWN CURSOR_REFUSED with no request.
 */
export function checkTopicCursor(
  efs: Efs,
  c: unknown,
  query: Hex,
  what: string,
): CheckedCursor | null {
  const x = c as TopicCursor | null;
  if (x === null || typeof x !== "object" || x.v !== 1 || x.query !== query)
    throw misuse(
      `${what}: this cursor belongs to another listing (view, place, below, Lens, sample or kinds)`,
    );
  if (!sealed(efs, x)) return null;
  return {
    next: x.next,
    seen: x.seen,
    bounded: x.bounded,
    ...(x.tier ? { tier: x.tier } : {}),
    ...(x.basis !== undefined ? { basis: x.basis } : {}),
    // Read only here, after the seal checked: an unsealed or changed cursor never reaches this line.
    vouched: x.vouched === true,
  };
}

/**
 * @internal An everyone-tier page that stopped before its list's end (its entries, rows or budget) and found no row (PM
 * 2026-12-11 paging): UNKNOWN, reason
 * UNFINISHED with `next`, never an empty answer. The everyone lists are append-only and anyone can pad them, so such a
 * page is ordinary: read on from `next`.
 */
export const unfinished = <C>(what: string, next: C): EveryoneUnfinished<C> => ({
  ...reason(
    "UNFINISHED",
    "transient",
    `${what}: this page stopped before the end of everyone's rows and found none to show: read on from next`,
  ),
  code: "UNFINISHED",
  retry: "transient",
  next,
});

/**
 * @internal topicItems' listing (Lens and tier, cursor, coverage, bounds, page laws), with a tail of the caller's.
 * A Lens of authors is one tier (the Mine reader). A Lens ending with EVERYONE is two (S2, PM 2026-12-11): the listed
 * authors' rows first (the Mine reader, unchanged), then the everyone reader with the listed authors as its lens, which
 * walks them first at every row (so a listed author's "not this" hides the row from everyone's tier too, policy 1)
 * and keeps only rows no listed author decides (the public tier); rows a listed author decides were given by the first
 * tier and are counted in `givenByLens`. A page never spans tiers: the Lens tier's last page carries `next` into the
 * everyone tier. The de-duplication set runs across both. Raw reads no Lens.
 */
export async function listing<R>(
  efs: Efs,
  place: TopicPlace,
  o: Omit<TopicItemsOpts, "kinds" | "kindsExact">,
  tail: ListingTail<R>,
): Promise<ListingPage<R>> {
  {
    const ready = foldReady(o.fold, place);
    if (ready) await ready;
  }
  const what = tail.what ?? "topicItems";
  const isRaw = rawView(o.view, what);
  const { id, topic, at } = placeId(efs, place, o.fold);
  checkViewLensAt(o.lens, at, what);
  if (o.below && !topic) throw misuse("a home has nothing below it: `below` is for topics");
  const d = efs.deployment;
  // Resolved in every view, so a wrong shape is MISUSE in Raw too; Raw reads no Lens.
  const split = splitLens(lensArg(efs, o.lens));
  if (!isRaw) checkLensSize(efs, split.authors.length);
  if (!isRaw && split.authors.length === 0 && !split.everyone) throw misuse(NO_AUTHORS);
  const lensList = isRaw ? [] : split.authors;
  const memory = dedupMemoryOf(o.dedupMemory);
  const query = keccak256(
    utf8Encode(
      JSON.stringify([
        "efs-sdk/topic-cursor/2",
        // The chain and Realm: one ledger address serves every chain (CREATE3), so a place id alone is not enough.
        d.chainId,
        d.realmId,
        isRaw ? "raw" : "lens",
        id,
        o.below === true,
        // The Lens with its token (lensKey): [A] and [A, everyone] never share a cursor. Raw reads no Lens.
        isRaw ? [] : lensKey(split),
        o.sample ?? 0,
        ...tail.query,
      ]),
    ),
  );
  // Under the token, one block for every page (the cursor carries the first page's). A cursor is sealed.
  const pinned = !isRaw && split.everyone;
  const cursor = o.cursor === undefined ? undefined : checkTopicCursor(efs, o.cursor, query, what);
  if (cursor === null)
    return {
      kind: "efs.topicPage",
      status: "UNKNOWN",
      tier: isRaw ? "raw" : tierAt(split, undefined),
      place: id,
      reason: cursorRefused(),
      evidence: { attempts: [], requests: 0 },
    };
  // The tier comes from the cursor only once its seal checks: nothing in a cursor is read before that.
  const tier: TopicTier = isRaw ? "raw" : tierAt(split, cursor?.tier);
  const mode: ReaderMode = isRaw ? "raw" : tier === "lens" ? "mine" : "everyone";
  // The listing's last tier: its end is the listing's end.
  const last = tier !== "lens" || !split.everyone;
  const reader = mode === "mine" ? d.readers.topicMine : d.readers.topicEveryone;
  if (!reader) throw misuse("this deployment names no topic readers (it predates the tag release)");
  const budget = isRaw ? null : budgetOf(split, o.budget, what);
  const b = bounds(efs);
  const ptl = b.pageTimesLens;
  const perLens =
    mode === "mine"
      ? o.below
        ? ptl.mineBelow
        : ptl.mineExact
      : o.below
        ? ptl.everyoneBelow
        : ptl.everyoneExact;
  const L = Math.max(1, lensList.length);
  const callEntries = Math.max(1, Math.min(b.limitEntries, Math.floor(perLens / L)));
  const rowsWanted = Math.max(1, o.rows ?? 50);
  const entriesWanted = Math.max(1, o.entries ?? 4 * callEntries);
  const none: Evidence = { attempts: [], requests: 0 };
  const pin = await pinAt(efs, pinned ? cursor?.basis : undefined, o);
  if (!pin.ok)
    return {
      kind: "efs.topicPage",
      status: "UNKNOWN",
      tier,
      place: id,
      reason: pin.reason,
      evidence: pin.evidence ?? none,
    };
  const basis = pin.basis;
  // Reads a tail makes for each row it is given, at most (reserved before the list call that lists the row).
  const rowCost = (tail.rowCost ?? 0) + (o.below === true ? ROLLUP_ROW_COST : 0);
  const ctx: Ctx = { efs, requests: 0 };
  type Out =
    | {
        kind: "page";
        rows: R[];
        scan: ScanStatus;
        next: Hex;
        vouched: boolean;
        dropped: number;
        seen: Hex[];
        bounded: boolean;
        metered: boolean;
        counts: {
          scanned: number;
          rawTotal: bigint;
          positionsEver: bigint;
          repeatsSkipped: number;
          calls: number;
          hiddenByChild: number;
          backoffs: number;
          filtered: number;
          givenByLens: number;
        };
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
      // The budget stopped the page before its list ended (its next step's reads didn't fit).
      let metered = false;
      const rows: R[] = [];
      // Without a per-call tail, the rows go to the tail once, at the end of the page.
      const unkinded: BareRow[] = [];
      let read = 0;
      let calls = 0;
      let dropped = 0;
      let scan: ScanStatus = "LIMIT";
      // A fresh listing starts at its origin, vouched until a call isn't; a cursor carries it (sealed, checked).
      let vouched = cursor ? cursor.vouched : true;
      const parents = new Map<string, Hex>();
      const decided = new Map<string, boolean>();
      const counts = {
        scanned: 0,
        rawTotal: 0n,
        positionsEver: 0n,
        repeatsSkipped: 0,
        calls: 0,
        hiddenByChild: 0,
        backoffs: 0,
        filtered: 0,
        givenByLens: 0,
      };
      // A call the node refuses (out of gas, most likely) is tried again with half the bounds, a few times, before the
      // page is UNKNOWN: a big Lens never turns into UNKNOWN just because one call was too large.
      let entryCap: number = callEntries;
      let rowCap: number = b.maxRows;
      let backoffs = 0;
      let lastFrontier: bigint | null = null;
      while (calls < MAX_CALLS) {
        const limit = Math.min(entryCap, entriesWanted - read);
        let maxRows = Math.min(rowCap, rowsWanted - rows.length - unkinded.length);
        if (limit <= 0 || maxRows <= 0) break;
        // The budget, before each list call: the call and its rows' reads must fit what is left (at least one step a
        // call: an attempt's first call always goes, with one row).
        if (!canRead(meter, ctx, 1 + rowCost)) {
          metered = true;
          break;
        }
        if (meter && rowCost > 0)
          maxRows = Math.max(1, Math.min(maxRows, Math.floor((leftOf(meter, ctx) - 1) / rowCost)));
        const call =
          mode === "mine"
            ? callOf(reader, topicMineReaderAbi, "mine", [
                lensList,
                id,
                o.below === true,
                EMPTY_BASIS,
                next,
                limit,
                maxRows,
                GAS_RESERVE,
              ])
            : callOf(reader, topicEveryoneReaderAbi, "everyone", [
                {
                  purpose: PURPOSES.tag,
                  place: id,
                  below: o.below === true,
                  raw: isRaw,
                  sample: o.sample ?? 0,
                },
                lensList,
                EMPTY_BASIS,
                next,
                limit,
                maxRows,
                GAS_RESERVE,
              ]);
        ctx.requests += 1;
        const sent = next;
        const [out] = await callsAt(s, basis.blockHash, [call]);
        if (cursor?.basis && out && !out.ok && out.kind === "rpc" && prunedState(out.message))
          return staleStep();
        if (
          out &&
          !out.ok &&
          out.kind === "rpc" &&
          !throttled(out) &&
          backoffs < MAX_BACKOFFS &&
          (limit > 1 || maxRows > 1)
        ) {
          // The node refused the call (out of gas, most likely): the same call with half the bounds. A throttle
          // (429, -32005) is the endpoint's "not now": it fails over below.
          backoffs++;
          entryCap = Math.max(1, Math.floor(limit / 2));
          rowCap = Math.max(1, Math.floor(maxRows / 2));
          continue;
        }
        const fn = mode === "mine" ? "mine" : "everyone";
        const abi = mode === "mine" ? topicMineReaderAbi : topicEveryoneReaderAbi;
        const dec = decoded<[RawInfo, readonly (RawMine | RawPlace)[]]>(abi, fn, out);
        if (!dec.ok) return dec;
        const [info, raw] = dec.value;
        const fault = endpointFault(Number(info.q.status));
        if (fault) return { ok: false, retryElsewhere: true, reason: fault };
        const refused = refusal(Number(info.q.status));
        if (refused) return { ok: true, value: { kind: "refused", ...refused } };
        calls++;
        const st = SCAN[Number(info.scanStatus)];
        if (!st)
          return {
            ok: false,
            retryElsewhere: true,
            reason: reason("RPC_ERROR", "transient", "an unknown scan status"),
          };
        if (st !== "EXHAUSTED" && (info.next === "0x" || info.next.length <= 2))
          return {
            ok: false,
            retryElsewhere: true,
            reason: reason(
              "RPC_ERROR",
              "transient",
              "a page that is not the end gave no resume point",
            ),
          };
        if (Number(info.scanned) === 0 && st !== "EXHAUSTED")
          return {
            ok: false,
            retryElsewhere: true,
            reason: reason("RPC_ERROR", "transient", "a page read nothing and did not end"),
          };
        const late = frontierFault(st, info, raw, lastFrontier);
        if (late)
          return {
            ok: false,
            retryElsewhere: true,
            reason: reason("RPC_ERROR", "transient", late),
          };
        lastFrontier = BigInt(info.frontier);
        const vouch = listingVouched(sent, st, info);
        if (!vouch.ok)
          return {
            ok: false,
            retryElsewhere: true,
            reason: reason("RPC_ERROR", "transient", vouch.fault),
          };
        vouched = vouched && vouch.vouched;
        read += Number(info.scanned);
        counts.scanned += Number(info.scanned);
        counts.rawTotal = BigInt(info.rawTotal);
        counts.positionsEver = BigInt(info.positionsEver);
        counts.repeatsSkipped += Number(info.repeatsSkipped);
        for (const x of raw) {
          // Every row is checked before it is used: its position must be its own (topic, thing); an exact read's
          // topic must be the place; a decider must be a Lens index naming that author, with a number of 0 or more.
          const bad = rowFault(mode, x, id, o.below === true, lensList);
          if (bad)
            return {
              ok: false,
              retryElsewhere: true,
              reason: reason("RPC_ERROR", "transient", bad),
            };
        }
        // A roll-up: each row's topic must lie below the place (walked up through its path records), and, through a
        // Lens, a child topic a Lens author hid there hides everything filed at or below it (tag spec 3.6). Hidden
        // rows are decided before their thing is marked as seen.
        let hidden = new Set<string>();
        if (o.below === true) {
          const topics = [...new Set(raw.map((x) => lower(x.topic)).filter((t) => t !== id))];
          const below = await chainsBelow(s, basis, ctx, id, topics, parents);
          if (!below.ok) return below;
          // Hidden child topics are a Lens's: none for Raw, or for everyone with no listed author.
          if (!isRaw && lensList.length > 0) {
            const h = await hiddenBelow(s, basis, ctx, id, below.value, lensList, decided);
            if (!h.ok) return h;
            hidden = h.value;
          }
        }
        const fresh: BareRow[] = [];
        for (const x of raw) {
          // The everyone tier: a row a listed author decides was given by the Lens tier (never marked seen here),
          // unless the tail keeps it (seen apart: "+thing", so the Lens tier's sighting doesn't drop it).
          const decidedByLens =
            tier === "everyone" && Number((x as RawPlace).decider) !== NO_DECIDER;
          if (decidedByLens && !tail.everyoneKeepsDecided) {
            counts.givenByLens++;
            continue;
          }
          if (hidden.has(lower(x.topic))) {
            counts.hiddenByChild++;
            continue;
          }
          const thing = (decidedByLens ? `+${lower(x.thing)}` : lower(x.thing)) as Hex;
          if (seen.has(thing)) {
            dropped++;
            continue;
          }
          seen.add(thing);
          seenList.push(thing);
          fresh.push(rowOf(mode, x, lensList));
        }
        // A per-call tail: only kept rows count toward `rows`. A left-out thing stays in `seen`.
        if (tail.perCall) {
          const k = await tail.run(s, basis, ctx, fresh, mode, meter);
          if (!k.ok) return k;
          rows.push(...k.value.rows);
          counts.filtered += k.value.filtered;
          if (k.value.partial) vouched = false;
        } else {
          unkinded.push(...fresh);
          // Their reads are made at the end of the page: promised now, so no later call spends them.
          if (meter) meter.reserved += fresh.length * (tail.rowCost ?? 0);
        }
        scan = st;
        next = st === "EXHAUSTED" ? "0x" : info.next;
        if (st === "EXHAUSTED") break;
      }
      // Run on every attempt, rows or none, so a tail's own state is never left from a failed-over attempt.
      if (!tail.perCall) {
        if (meter) meter.reserved = 0;
        const k = await tail.run(s, basis, ctx, unkinded, mode, meter);
        if (!k.ok) return k;
        rows.push(...k.value.rows);
        counts.filtered += k.value.filtered;
        if (k.value.partial) vouched = false;
      }
      if (seenList.length > memory) {
        bounded = true;
        seenList.splice(0, seenList.length - memory);
      }
      counts.calls = calls;
      counts.backoffs = backoffs;
      return {
        ok: true,
        value: {
          kind: "page",
          rows,
          scan,
          next,
          vouched,
          dropped,
          seen: seenList,
          bounded,
          counts,
          metered,
        },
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
      kind: "efs.topicPage",
      status: "UNKNOWN",
      tier,
      place: id,
      reason: r.reason,
      basis,
      evidence,
    };
  const v = r.value;
  if (v.kind === "refused")
    return {
      kind: "efs.topicPage",
      status: v.status,
      tier,
      place: id,
      reason: v.reason,
      basis,
      evidence,
    };
  const ended = v.scan === "EXHAUSTED";
  // The listing ends only at its last tier's end: the Lens tier's end leads into everyone's.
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
        // Every call so far vouched for, carried to the next page (the Lens tier's into everyone's) under the seal.
        vouched: v.vouched,
      });
  if (tier === "everyone" && onward && v.rows.length === 0)
    return {
      kind: "efs.topicPage",
      status: "UNKNOWN",
      tier,
      place: id,
      reason: unfinished(what, onward),
      basis,
      evidence,
    };
  return {
    kind: "efs.topicPage",
    status: "PRESENT",
    tier,
    place: id,
    rows: v.rows,
    finished,
    scan: v.scan,
    ...(onward ? { next: onward } : {}),
    // COMPLETE only on the listing's last page (never a Lens tier that everyone's follows), every call vouched for.
    coverage: finished && v.vouched ? "COMPLETE" : "PARTIAL",
    dedup: { state: v.bounded ? "BOUNDED" : "COMPLETE", dropped: v.dropped },
    counts: v.counts,
    basis,
    evidence,
  };
}

export function frontierFault(
  scan: ScanStatus,
  info: { frontier: bigint },
  raw: readonly { bindingOrdinal: bigint }[],
  last: bigint | null,
): string | null {
  const f = BigInt(info.frontier);
  if ((scan === "EXHAUSTED") !== (f === 0n))
    return "a page's frontier is not 0 exactly at the end of its listing";
  for (const r of raw) {
    const e = BigInt(r.bindingOrdinal);
    if (e <= f) return "a row at or below its page's frontier";
    if (last !== null && e > last) return "a row above the frontier of the call before it";
  }
  if (last !== null && f >= last) return "a listing's frontier did not fall";
  return null;
}

/** Why a reader's row can't be what it says, or null when it holds together. */
/** @internal */
export function rowFault(
  view: ReaderMode,
  x: RawMine | RawPlace,
  place: Hex,
  below: boolean,
  lens: readonly PrincipalId[],
): string | null {
  if (lower(positionKey(PURPOSES.tag, lower(x.topic), lower(x.thing))) !== lower(x.position))
    return "a row's position does not match its (topic, thing)";
  if (!below && lower(x.topic) !== place)
    return "an exact read returned a row filed at another place";
  const d = Number(x.decider);
  if (view === "mine") {
    const m = x as RawMine;
    if (lens[d] === undefined || lower(m.principalId) !== lens[d])
      return "a row names a deciding author who is not at that Lens index";
    if (Number(m.number) < 0) return "a shown row has a negative number";
  } else if (view === "everyone") {
    const p = x as RawPlace;
    if (d !== NO_DECIDER && lens[d] === undefined)
      return "a row names a deciding Lens index past the Lens";
    if (d !== NO_DECIDER && Number(p.number) < 0) return "a shown row has a negative number";
    if (BigInt(p.yes) === 0n) return "Everyone returned a row nobody says yes to";
  }
  return null;
}

/**
 * For each topic, the topics from just below `place` down to it, read up through its path records (each record's id
 * recomputed from its body, so an endpoint can't invent a parent). No depth cap: the walk is hash-linked, so it ends by
 * itself, at `place` or at a word page (a topic that is not below `place`: the endpoint's fault). `parents` caches
 * what was read.
 */
/** @internal */
export async function chainsBelow(
  s: Session,
  basis: Basis,
  ctx: Ctx,
  place: Hex,
  topics: readonly Hex[],
  parents: Map<string, Hex>,
): Promise<Step<Map<string, Hex[]>>> {
  const t = topicTypesOf(ctx.efs.deployment);
  const chains = new Map<string, Hex[]>(topics.map((x) => [x, [x]]));
  let open = [...topics];
  while (open.length) {
    const need = [
      ...new Set(
        open.map((x) => (chains.get(x) as Hex[])[0] as Hex).filter((x) => !parents.has(x)),
      ),
    ];
    const recs = await bodies(s, basis, ctx, need, 64);
    if (!recs.ok) return recs;
    for (const [i, node] of need.entries()) {
      const body = recs.value[i] as Uint8Array;
      // A topic/1 record is exactly [parent, word page], its parent a topic/1 or topic-word/1 record (TopicRule,
      // E_TOPIC_REFUSED codes 11 and 12), and a tag's place a registered topic (FilesFinalValidator code 9): a walk
      // that breaks off contradicts the chain, whoever tagged, so it stays the endpoint's fault.
      if (body.length !== 64 || lower(recordId(t.path, body)) !== node)
        return {
          ok: false,
          retryElsewhere: true,
          reason: reason(
            "RPC_ERROR",
            "transient",
            "a roll-up row's topic does not lie below the place",
          ),
        };
      parents.set(node, lower(bytesToHex(body.subarray(0, 32))));
    }
    const still: Hex[] = [];
    for (const x of open) {
      const chain = chains.get(x) as Hex[];
      const parent = parents.get(chain[0] as Hex) as Hex;
      if (parent === place) continue;
      chain.unshift(parent);
      still.push(x);
    }
    open = still;
  }
  if (open.length)
    return {
      ok: false,
      retryElsewhere: true,
      reason: reason(
        "RPC_ERROR",
        "transient",
        "a roll-up row's topic does not lie below the place",
      ),
    };
  return { ok: true, value: chains };
}

/**
 * The topics hidden from this Lens's roll-up of `place`: those at or below a child topic that the Lens hides where it
 * hangs (the first Lens author with a stance at (TAG, parent, child) says "not this": headsAt's MASKED).
 */
/** @internal */
export async function hiddenBelow(
  s: Session,
  basis: Basis,
  ctx: Ctx,
  place: Hex,
  chains: Map<string, Hex[]>,
  lens: readonly PrincipalId[],
  decided: Map<string, boolean>,
): Promise<Step<Set<string>>> {
  const d = ctx.efs.deployment;
  const edges = new Map<string, Hex>();
  for (const chain of chains.values())
    chain.forEach((child, i) => {
      const parent = i === 0 ? place : (chain[i - 1] as Hex);
      const position = lower(positionKey(PURPOSES.tag, parent, child));
      if (!decided.has(position)) edges.set(position, position);
    });
  const asks = [...edges.keys()] as Hex[];
  if (asks.length) {
    ctx.requests += asks.length;
    const outs = await callsAt(
      s,
      basis.blockHash,
      asks.map((p) =>
        callOf(d.readers.ledgerViews, ledgerViewsAbi, "headsAt", [d.ledger, lens, p]),
      ),
    );
    for (const [i, out] of outs.entries()) {
      const h = decoded<[number]>(ledgerViewsAbi, "headsAt", out);
      if (!h.ok) return h;
      const st = chainStatus(h.value[0]);
      if (st !== "PRESENT" && st !== "MASKED" && st !== "ABSENT_PROVEN")
        return {
          ok: false,
          retryElsewhere: true,
          reason: reason("NOT_YET_DECIDABLE", "transient", `a child topic's stance reads ${st}`),
        };
      decided.set(asks[i] as string, st === "MASKED");
    }
  }
  const hidden = new Set<string>();
  for (const [topic, chain] of chains)
    if (
      chain.some((child, i) =>
        decided.get(
          lower(positionKey(PURPOSES.tag, i === 0 ? place : (chain[i - 1] as Hex), child)),
        ),
      )
    )
      hidden.add(topic);
  return { ok: true, value: hidden };
}

/** @internal */
export type Kinded = { kind: ThingKind; typeId?: Hex };
/** A padded address: 12 zero bytes, then a nonzero address. */
/** @internal */
export const isAddressWord = (word: Hex): boolean =>
  /^0x0{24}/.test(word) && !/^0x0{64}$/.test(word);
const unsure = (detail: string): Step<never> => ({
  ok: false,
  retryElsewhere: true,
  reason: reason("NOT_YET_DECIDABLE", "transient", detail),
});

/**
 * What each thing is, at the basis (ThingKind). An address costs nothing. Every other thing is read in one batched
 * round trip: records (READ_IDS ids a call) and subjectInfo. With `exact`, a created subject's creator's HEAD
 * (LensReader.resolve under the creator alone) and the record it names follow, one round trip each. Anything the
 * chain can't answer fails the step (the page is UNKNOWN), never a guessed kind.
 */
/** @internal */
export async function kindsOf(
  s: Session,
  basis: Basis,
  ctx: Ctx,
  things: readonly Hex[],
  exact: boolean,
): Promise<Step<Map<string, Kinded>>> {
  const d = ctx.efs.deployment;
  const types = d.typeIds as Record<string, Hex | undefined>;
  const type = (k: string): string | null => (types[k] ? lower(types[k] as Hex) : null);
  const folder = type("files-directory/1");
  const revision = new Set([type("files-root/1"), type("files-child/1")].filter((t) => t !== null));
  const topic = new Set([type("topic/1"), type("topic-word/1")].filter((t) => t !== null));
  const out = new Map<string, Kinded>();
  const ids = [...new Set(things.filter((t) => !isAddressWord(t)))];
  for (const t of things) if (isAddressWord(t)) out.set(t, { kind: "address" });
  if (ids.length === 0) return { ok: true, value: out };
  const calls: CallRequest[] = [];
  const chunks: { at: number; ids: Hex[] }[] = [];
  for (let k = 0; k < ids.length; k += READ_IDS) {
    const chunk = ids.slice(k, k + READ_IDS);
    const at = calls.push(
      callOf(d.readers.ledgerViews, ledgerViewsAbi, "records", [d.ledger, chunk]),
    );
    chunks.push({ at: at - 1, ids: chunk });
  }
  const subjAt = calls.length;
  for (const id of ids) calls.push(subjectInfoCall(ctx.efs, id));
  ctx.requests += calls.length;
  const outs = await callsIn(s, basis.blockHash, calls);
  const records = recordKinds(outs, chunks);
  if (!records.ok) return records;
  const subjects: { id: Hex; creator: PrincipalId }[] = [];
  for (const [i, id] of ids.entries()) {
    const rec = records.value.get(id);
    if (rec) {
      const t = rec.typeId;
      const kind: ThingKind =
        t === folder && rec.length === 64
          ? "folder"
          : revision.has(t)
            ? "revision"
            : topic.has(t)
              ? "topic"
              : "record";
      out.set(id, { kind, typeId: t as Hex });
      continue;
    }
    const c = decodeCreator(outs[subjAt + i]);
    if (!c.ok) return c;
    if (c.value === null) out.set(id, { kind: "other" });
    else {
      out.set(id, { kind: "subject" });
      subjects.push({ id, creator: c.value });
    }
  }
  if (!exact || subjects.length === 0) return { ok: true, value: out };
  // The exact tier: a file is a subject whose creator's HEAD is bound to a Files revision.
  const heads = subjects.map((x) => headCall(ctx.efs, { principals: [x.creator] }, x.id));
  ctx.requests += heads.length;
  const headOuts = await callsIn(s, basis.blockHash, heads);
  const bound: { id: Hex; target: Hex }[] = [];
  for (const [i, x] of subjects.entries()) {
    const h = decodeHead(headOuts[i], {
      principals: [(subjects[i] as { creator: PrincipalId }).creator],
    });
    if (!h.ok) return h;
    const sel = h.value;
    if (sel.status === "PRESENT") bound.push({ id: x.id, target: sel.target });
    else if (sel.status === "ABSENT_PROVEN" || sel.status === "MASKED")
      out.set(x.id, { kind: "other" });
    else return unsure("a subject's HEAD can't be decided yet");
  }
  if (bound.length === 0) return { ok: true, value: out };
  const targets = [...new Set(bound.map((b) => b.target))];
  const tCalls: CallRequest[] = [];
  const tChunks: { at: number; ids: Hex[] }[] = [];
  for (let k = 0; k < targets.length; k += READ_IDS) {
    const chunk = targets.slice(k, k + READ_IDS);
    const at = tCalls.push(
      callOf(d.readers.ledgerViews, ledgerViewsAbi, "records", [d.ledger, chunk]),
    );
    tChunks.push({ at: at - 1, ids: chunk });
  }
  ctx.requests += tCalls.length;
  const tRecords = recordKinds(await callsIn(s, basis.blockHash, tCalls), tChunks);
  if (!tRecords.ok) return tRecords;
  for (const b of bound) {
    const rec = tRecords.value.get(b.target);
    if (!rec) return badReply("records (a bound HEAD names no record)");
    out.set(b.id, { kind: revision.has(rec.typeId) ? "file" : "other" });
  }
  return { ok: true, value: out };
}

/** The records among `chunks`' ids (absent ones left out), or a failed step for any answer but PRESENT or absent. */
function recordKinds(
  outs: readonly (RpcOutcome | undefined)[],
  chunks: readonly { at: number; ids: readonly Hex[] }[],
): Step<Map<string, { typeId: string; length: number }>> {
  const found = new Map<string, { typeId: string; length: number }>();
  for (const c of chunks) {
    const rec = decoded<[readonly number[], readonly { typeId: Hex; length: number }[]]>(
      ledgerViewsAbi,
      "records",
      outs[c.at],
    );
    if (!rec.ok) return rec;
    const [statuses, headers] = rec.value;
    if (statuses.length !== c.ids.length || headers.length !== c.ids.length)
      return badReply("records (one per id)");
    for (const [i, st] of statuses.entries()) {
      const cs = chainStatus(st);
      const h = headers[i] as { typeId: Hex; length: number };
      if (cs === "PRESENT")
        found.set(c.ids[i] as string, { typeId: lower(h.typeId), length: Number(h.length) });
      else if (cs !== "ABSENT_PROVEN") return unsure(`records answered ${cs}`);
    }
  }
  return { ok: true, value: found };
}

/** @internal */
export function rowOf(
  view: ReaderMode,
  x: RawMine | RawPlace,
  lens: readonly PrincipalId[],
): Omit<TopicRow, "kind" | "typeId"> {
  const base = {
    thing: lower(x.thing),
    topic: lower(x.topic),
    position: lower(x.position),
    entry: BigInt(x.bindingOrdinal),
  };
  if (view === "mine") {
    const m = x as RawMine;
    return {
      ...base,
      number: Number(m.number),
      // The author comes from the Lens, by index (rowFault checked the reply names the same one).
      decider: {
        kind: "lens",
        index: Number(m.decider),
        author: lens[Number(m.decider)] as PrincipalId,
        number: Number(m.number),
      },
    };
  }
  const p = x as RawPlace;
  const decider: Decider =
    view === "raw"
      ? { kind: "none" }
      : Number(p.decider) === NO_DECIDER
        ? { kind: "public" }
        : {
            kind: "lens",
            index: Number(p.decider),
            author: (lens[Number(p.decider)] ?? "0x") as PrincipalId,
            number: Number(p.number),
          };
  return {
    ...base,
    ...(decider.kind === "public" ? { fromEveryone: true as const } : {}),
    number: Number(p.number),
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
  };
}

// ---- the lookups

/** A lookup's continuation (a page's `next`): it reads on only the lookup that gave it. */
export type LookupCursor = { v: 1; query: Hex; next: Hex };

/** @internal The query a lookup's cursor carries: the lookup, its key and sample, on this chain and Realm. */
export const lookupQuery = (
  d: Efs["deployment"],
  fn: "about" | "children" | "wordPage" | "byName",
  key: Hex,
  sample = 0,
): Hex =>
  keccak256(
    // The chain and Realm: one ledger address serves every chain (CREATE3), so a key alone is not enough.
    utf8Encode(JSON.stringify(["efs-sdk/topic-lookup/1", d.chainId, d.realmId, fn, key, sample])),
  );

export interface PlacesOpts extends CallOpts {
  /** Rows per call (default 32, at most 64: the lookup reader's own page; more rows by `cursor`). Else MISUSE. */
  limit?: number;
  cursor?: LookupCursor;
  /** tagsOf: the newest authors sampled per row (default 0). */
  sample?: number;
  /** topicChildren: folds each listed word, skipping (and counting) one that is not its own fold. */
  fold?: FoldStep;
}

/** One place a thing is filed at (tagsOf): the row of `everyone` with no Lens, rows nobody says yes to included. */
export interface FiledRow {
  topic: Hex;
  position: Hex;
  statements: bigint;
  yes: bigint;
  /** Someone says yes there now: the row Everyone would show unless a Lens author hides it. */
  shown: boolean;
  sample?: { sampled: number; yes: number; no: number; incomplete: boolean };
}
/** A place of a directory (children, word page): its counts are "about" figures, never row counts. */
export interface PlaceCountRow {
  topic: Hex;
  /** The place's own word (children; the word page's word), when it was read. */
  word?: string;
  /** The admission of its first registration. */
  registeredAt: bigint;
  positionsEver: bigint;
  positionsEverBelow: bigint;
  filings: bigint;
  filingsBelow: bigint;
}

export type LookupPage<R> =
  | {
      kind: "efs.lookupPage";
      status: "PRESENT";
      rows: readonly R[];
      finished: boolean;
      next?: LookupCursor;
      /** Rows left out, and why (topicChildren with a fold: a word that is not its own fold). */
      skipped: { notOwnFold: number };
      basis: Basis;
      evidence: Evidence;
    }
  | {
      kind: "efs.lookupPage";
      /**
       * The reader proved the directory's own record absent at the basis: wordPage, no topic-word/1 record for the
       * word (nobody has used it); topicChildren, no registered topic at the place (nothing can be below it). Never a
       * refusal, and never "couldn't be read": an empty answer that is proven. tagsOf never answers it.
       */
      status: "ABSENT_PROVEN";
      basis: Basis;
      evidence: Evidence;
    }
  | {
      kind: "efs.lookupPage";
      status: "UNKNOWN" | "INVALID";
      reason: Reason;
      basis?: Basis;
      evidence: Evidence;
    };

type RawCount = {
  place: Hex;
  admission: bigint;
  positionsEver: bigint;
  positionsEverBelow: bigint;
  filings: bigint;
  filingsBelow: bigint;
};

/** @internal One page of a lookup reader's list (about, children, wordPage, byName), its rows shaped by the caller. */
export async function paged<R, X>(
  efs: Efs,
  fn: "about" | "children" | "wordPage" | "byName",
  key: Hex,
  o: PlacesOpts,
  shape: (
    s: Session,
    basis: Basis,
    ctx: Ctx,
    rows: readonly X[],
  ) => Promise<Step<{ rows: R[]; notOwnFold: number }>>,
): Promise<LookupPage<R>> {
  const d = efs.deployment;
  const lookup = d.readers.topicLookup;
  if (!lookup)
    throw misuse("this deployment names no topic lookup reader (it predates the tag release)");
  const query = lookupQuery(d, fn, key, o.sample ?? 0);
  if (o.cursor && (o.cursor.v !== 1 || o.cursor.query !== query))
    throw misuse("this cursor belongs to another lookup");
  // The lookup reader's own page (TopicLookupReader BY_NAME_MAX, 64): it clamps a larger limit itself, so a larger one
  // is MISUSE here rather than a page silently shorter than asked (PM 2026-12-08). More rows come by `cursor`.
  const limit = o.limit ?? 32;
  if (!Number.isInteger(limit) || limit < 1 || limit > LOOKUP_PAGE_MAX)
    throw misuse(
      `limit is 1 to ${LOOKUP_PAGE_MAX}, the lookup reader's own page (more rows by cursor)`,
    );
  const none: Evidence = { attempts: [], requests: 0 };
  // An inner read of a paged read (subFolders' children through the token) reads at its block: paging.ts withPin.
  const pin = await pinOf(efs, o);
  if (pin.status !== "VERIFIED")
    return {
      kind: "efs.lookupPage",
      status: "UNKNOWN",
      reason: pin.status === "UNKNOWN" ? pin.reason : reason("NOT_VERIFIED_DEPLOYMENT", "never"),
      evidence: pin.evidence ?? none,
    };
  const basis = pin.basis;
  const ctx: Ctx = { efs, requests: 0 };
  type Out =
    | { kind: "page"; rows: R[]; finished: boolean; next: Hex; notOwnFold: number }
    | { kind: "absent" }
    | { kind: "refused"; status: "UNKNOWN" | "INVALID"; reason: Reason };
  const r = await onEndpoint<Out>(
    efs._internal.pool,
    async (s) => {
      const cont = o.cursor?.next ?? "0x";
      const args =
        fn === "about"
          ? [key, o.sample ?? 0, EMPTY_BASIS, cont, limit]
          : [key, EMPTY_BASIS, cont, limit];
      ctx.requests += 1;
      const [out] = await callsAt(s, basis.blockHash, [
        callOf(lookup, topicLookupReaderAbi, fn, args),
      ]);
      const dec = decoded<[RawInfo, readonly X[]]>(topicLookupReaderAbi, fn, out);
      if (!dec.ok) return dec;
      const [info, raw] = dec.value;
      // A word page's or a directory's own record proven absent (TopicLookupReader._place): nothing is there.
      if (
        (fn === "children" || fn === "wordPage") &&
        chainStatus(Number(info.q.status)) === "ABSENT_PROVEN"
      ) {
        if (raw.length > 0)
          return {
            ok: false,
            retryElsewhere: true,
            reason: reason("RPC_ERROR", "transient", "an absent directory came with rows"),
          };
        return { ok: true, value: { kind: "absent" } };
      }
      const fault = endpointFault(Number(info.q.status));
      if (fault) return { ok: false, retryElsewhere: true, reason: fault };
      const refused = refusal(Number(info.q.status));
      if (refused) return { ok: true, value: { kind: "refused", ...refused } };
      const st = SCAN[Number(info.scanStatus)];
      if (!st)
        return {
          ok: false,
          retryElsewhere: true,
          reason: reason("RPC_ERROR", "transient", "an unknown scan status"),
        };
      if (st !== "EXHAUSTED" && (info.next === "0x" || info.next.length <= 2))
        return {
          ok: false,
          retryElsewhere: true,
          reason: reason(
            "RPC_ERROR",
            "transient",
            "a page that is not the end gave no resume point",
          ),
        };
      // The first page of a word page carries the root topic /<word> without reading an entry: with limit 1 it is
      // honest that it read nothing. Every other page that is not the end must have read something.
      const rootOnly = fn === "wordPage" && !o.cursor && raw.length > 0;
      if (Number(info.scanned) === 0 && st !== "EXHAUSTED" && !rootOnly)
        return {
          ok: false,
          retryElsewhere: true,
          reason: reason("RPC_ERROR", "transient", "a page read nothing and did not end"),
        };
      const shaped = await shape(s, basis, ctx, raw);
      if (!shaped.ok) return shaped;
      return {
        ok: true,
        value: {
          kind: "page",
          rows: shaped.value.rows,
          finished: st === "EXHAUSTED",
          next: info.next,
          notOwnFold: shaped.value.notOwnFold,
        },
      };
    },
    o,
  );
  const evidence: Evidence = {
    attempts: [...pin.evidence.attempts, ...r.attempts],
    requests: ctx.requests,
  };
  if (!r.ok)
    return { kind: "efs.lookupPage", status: "UNKNOWN", reason: r.reason, basis, evidence };
  const v = r.value;
  if (v.kind === "absent")
    return { kind: "efs.lookupPage", status: "ABSENT_PROVEN", basis, evidence };
  if (v.kind === "refused")
    return { kind: "efs.lookupPage", status: v.status, reason: v.reason, basis, evidence };
  return {
    kind: "efs.lookupPage",
    status: "PRESENT",
    rows: v.rows,
    finished: v.finished,
    ...(v.finished ? {} : { next: { v: 1, query, next: v.next } }),
    skipped: { notOwnFold: v.notOwnFold },
    basis,
    evidence,
  };
}

/** Every place a thing is filed at (TAG), either sign, newest first, each with its exact yes-count; no Lens. */
export function tagsOf(efs: Efs, thing: Hex, o: PlacesOpts = {}): Promise<LookupPage<FiledRow>> {
  if (!/^0x[0-9a-fA-F]{64}$/.test(thing))
    throw misuse("a thing is 32 bytes of hex (an id, or a padded address)");
  const asked = lower(thing);
  return paged<FiledRow, RawPlace>(efs, "about", asked, o, async (_s, _b, _c, rows) => {
    // Each place must name the thing asked about, and its position must be (topic, that thing).
    for (const p of rows)
      if (
        lower(p.thing) !== asked ||
        lower(positionKey(PURPOSES.tag, lower(p.topic), asked)) !== lower(p.position)
      )
        return {
          ok: false,
          retryElsewhere: true,
          reason: reason("RPC_ERROR", "transient", "a listed place does not name this thing"),
        };
    return {
      ok: true,
      value: {
        rows: rows.map((p) => ({
          topic: lower(p.topic),
          position: lower(p.position),
          statements: BigInt(p.statements),
          yes: BigInt(p.yes),
          shown: BigInt(p.yes) > 0n,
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
        })),
        notOwnFold: 0,
      },
    };
  });
}

const countRow = (c: RawCount, word?: string): PlaceCountRow => ({
  topic: lower(c.place),
  ...(word !== undefined ? { word } : {}),
  registeredAt: BigInt(c.admission),
  positionsEver: BigInt(c.positionsEver),
  positionsEverBelow: BigInt(c.positionsEverBelow),
  filings: BigInt(c.filings),
  filingsBelow: BigInt(c.filingsBelow),
});

/** Bodies of records, at the basis: a path record's (parent, word page) or a word page's word. */
async function bodies(
  s: Session,
  basis: Basis,
  ctx: Ctx,
  ids: readonly Hex[],
  length: number,
): Promise<Step<Uint8Array[]>> {
  if (ids.length === 0) return { ok: true, value: [] };
  const d = ctx.efs.deployment;
  ctx.requests += ids.length;
  const outs = await callsAt(
    s,
    basis.blockHash,
    ids.map((id) =>
      callOf(d.readers.ledgerReads, ledgerReadsAbi, "bodySlice", [d.ledger, id, 0, length]),
    ),
  );
  const res: Uint8Array[] = [];
  for (const out of outs) {
    const b = decoded<[number, Hex]>(ledgerReadsAbi, "bodySlice", out);
    if (!b.ok) return b;
    if (chainStatus(b.value[0]) !== "PRESENT")
      return {
        ok: false,
        retryElsewhere: true,
        reason: reason("RPC_ERROR", "transient", "a listed topic has no record"),
      };
    res.push(hexToBytes(b.value[1]));
  }
  return { ok: true, value: res };
}
const decodeWord = (b: Uint8Array): string | null => {
  const c = checkWord(b);
  return c.ok ? (decodeScalars(b)?.text ?? null) : null;
};

/**
 * A topic's child topics, newest first, each with its own word (read from its path record and word page and checked
 * against the parent) and its counts. With `fold`, a child whose word is not its own fold is left out and counted.
 */
export function topicChildren(
  efs: Efs,
  place: TopicPlace,
  o: PlacesOpts = {},
): Promise<LookupPage<PlaceCountRow>> {
  const ready = foldReady(o.fold, place);
  if (ready)
    return foldLoaded(ready).then((why) =>
      why ? lookupUnknown<PlaceCountRow>(why) : topicChildren(efs, place, o),
    );
  const { id, topic } = placeId(efs, place, o.fold);
  if (!topic) throw misuse("a home has no child topics");
  const t = topicTypesOf(efs.deployment);
  return paged<PlaceCountRow, RawCount>(efs, "children", id, o, async (s, basis, ctx, rows) => {
    const recs = await bodies(
      s,
      basis,
      ctx,
      rows.map((c) => c.place),
      64,
    );
    if (!recs.ok) return recs;
    const pages = recs.value.map((b) => (b.length === 64 ? bytesToHex(b.subarray(32, 64)) : null));
    for (const [i, b] of recs.value.entries()) {
      const parent = b.length === 64 ? lower(bytesToHex(b.subarray(0, 32))) : null;
      if (parent !== id || pages[i] === null)
        return {
          ok: false,
          retryElsewhere: true,
          reason: reason(
            "RPC_ERROR",
            "transient",
            "a listed child's record does not name this parent",
          ),
        };
    }
    const words = await bodies(s, basis, ctx, pages as Hex[], 255);
    if (!words.ok) return words;
    const childWords: string[] = [];
    for (const [i, c] of rows.entries()) {
      const w = decodeWord(words.value[i] as Uint8Array);
      if (w === null)
        return {
          ok: false,
          retryElsewhere: true,
          reason: reason("RPC_ERROR", "transient", "a listed word breaks the grammar"),
        };
      if (childId(t, id, w) !== lower(c.place))
        return {
          ok: false,
          retryElsewhere: true,
          reason: reason(
            "RPC_ERROR",
            "transient",
            "a listed child's id is not (this topic, its word)",
          ),
        };
      childWords.push(w);
    }
    // The filter folds words read from the chain: with the default fold, a non-ASCII child needs its data, even under
    // an all-ASCII place (which readied nothing).
    if (o.fold) {
      const ready = foldReady(o.fold, childWords);
      const why = ready ? await foldLoaded(ready) : null;
      if (why) return { ok: false, retryElsewhere: false, reason: why };
    }
    const out: PlaceCountRow[] = [];
    let notOwnFold = 0;
    for (const [i, c] of rows.entries()) {
      const w = childWords[i] as string;
      if (o.fold) {
        const f = o.fold(w);
        if (!f.ok || f.word !== w) {
          notOwnFold++;
          continue;
        }
      }
      out.push(countRow(c, w));
    }
    return { ok: true, value: { rows: out, notOwnFold } };
  });
}

/** @internal A lookup page that decided nothing: the fold's data could not be loaded (foldLoaded). */
export const lookupUnknown = <R>(why: Reason): LookupPage<R> => ({
  kind: "efs.lookupPage",
  status: "UNKNOWN",
  reason: why,
  evidence: { attempts: [], requests: 0 },
});
/** A count that decided nothing: the fold's data could not be loaded (foldLoaded). */
const countUnknown = <C>(why: Reason): CountResult<C> => ({
  kind: "efs.topicCount",
  status: "UNKNOWN",
  reason: why,
  evidence: { attempts: [], requests: 0 },
});

/** Every place whose own word is `word`: its root topic /<word> first, then each registered path ending in it. */
export function wordPage(
  efs: Efs,
  word: string,
  o: PlacesOpts = {},
): Promise<LookupPage<PlaceCountRow>> {
  const ready = foldReady(o.fold, word);
  if (ready)
    return foldLoaded(ready).then((why) =>
      why ? lookupUnknown<PlaceCountRow>(why) : wordPage(efs, word, o),
    );
  let w: string;
  try {
    w = foldTyped(word, 0, o.fold).word;
  } catch (e) {
    return Promise.reject(e); // a promise, as every read: a word that cannot be one rejects (MISUSE), never throws
  }
  const t = topicTypesOf(efs.deployment);
  const page = wordPageId(t, w);
  return paged<PlaceCountRow, RawCount>(efs, "wordPage", page, o, async (s, basis, ctx, rows) => {
    // Each place must be the root topic /<word> itself, or a path record whose id is (its parent, this word's page):
    // its parent comes from its record, and its id is recomputed from both.
    const deeper = rows.filter((c) => lower(c.place) !== page);
    const recs = await bodies(
      s,
      basis,
      ctx,
      deeper.map((c) => c.place),
      64,
    );
    if (!recs.ok) return recs;
    for (const [i, c] of deeper.entries()) {
      const b = recs.value[i] as Uint8Array;
      if (b.length !== 64 || childId(t, lower(bytesToHex(b.subarray(0, 32))), w) !== lower(c.place))
        return {
          ok: false,
          retryElsewhere: true,
          reason: reason("RPC_ERROR", "transient", "a listed place is not a topic of this word"),
        };
    }
    return { ok: true, value: { rows: rows.map((c) => countRow(c, w)), notOwnFold: 0 } };
  });
}

export type TopicPathResult =
  | {
      kind: "efs.topicPath";
      status: "PRESENT";
      words: readonly string[];
      ids: readonly TopicId[];
      basis: Basis;
      evidence: Evidence;
    }
  | {
      kind: "efs.topicPath";
      status: "ABSENT_PROVEN" | "UNKNOWN" | "INVALID";
      reason?: Reason;
      basis?: Basis;
      evidence: Evidence;
    };

/**
 * A topic's words, root first, read from its path records, at any depth (the chain has no cap). Each path record's
 * body is checked against its id as it is read, so the walk is hash-linked and ends at a word page by itself.
 */
export async function topicPath(efs: Efs, id: Hex, o: CallOpts = {}): Promise<TopicPathResult> {
  const t = topicTypesOf(efs.deployment);
  const none: Evidence = { attempts: [], requests: 0 };
  const pin = await pinOf(efs, o);
  if (pin.status !== "VERIFIED")
    return {
      kind: "efs.topicPath",
      status: "UNKNOWN",
      reason: pin.status === "UNKNOWN" ? pin.reason : reason("NOT_VERIFIED_DEPLOYMENT", "never"),
      evidence: pin.evidence ?? none,
    };
  const basis = pin.basis;
  const ctx: Ctx = { efs, requests: 0 };
  const d = efs.deployment;
  const r = await onEndpoint<{ words: string[]; ids: TopicId[] } | null>(
    efs._internal.pool,
    async (s) => {
      const words: string[] = [];
      const ids: TopicId[] = [];
      let at = lower(id);
      for (let depth = 0; ; depth++) {
        ctx.requests += 1;
        const [rec] = await callsAt(s, basis.blockHash, [
          callOf(d.readers.ledgerReads, ledgerReadsAbi, "record", [d.ledger, at]),
        ]);
        const h = decoded<[number, { typeId: Hex }]>(ledgerReadsAbi, "record", rec);
        if (!h.ok) return h;
        const st = chainStatus(h.value[0]);
        // Only the topic asked about can be absent: a parent a path record names was admitted before it.
        if (st === "ABSENT_PROVEN" && depth === 0) return { ok: true, value: null };
        if (st !== "PRESENT")
          return {
            ok: false,
            retryElsewhere: true,
            reason: reason(
              "RPC_ERROR",
              "transient",
              `record (${st}${depth > 0 ? ", a parent" : ""})`,
            ),
          };
        const typeId = lower(h.value[1].typeId);
        ids.unshift(at as TopicId);
        if (typeId === t.word) {
          const b = await bodies(s, basis, ctx, [at], 255);
          if (!b.ok) return b;
          const w = decodeWord(b.value[0] as Uint8Array);
          if (w === null)
            return {
              ok: false,
              retryElsewhere: true,
              reason: reason("RPC_ERROR", "transient", "a word page breaks the grammar"),
            };
          words.unshift(w);
          // The words must give back the id (each id commits to its parent and word): checked here, so an endpoint
          // that answers another path is failed over, never believed.
          if (pathId(t, words) !== lower(id))
            return {
              ok: false,
              retryElsewhere: true,
              reason: reason(
                "RPC_ERROR",
                "transient",
                "the words do not give back this topic's id",
              ),
            };
          return { ok: true, value: { words, ids } };
        }
        // A record that isn't a topic: the answer for the id asked about, the endpoint's fault for a parent.
        if (typeId !== t.path) {
          if (depth === 0) return { ok: true, value: { words: [], ids: [] } };
          return {
            ok: false,
            retryElsewhere: true,
            reason: reason("RPC_ERROR", "transient", "a topic's parent is not a topic"),
          };
        }
        const b = await bodies(s, basis, ctx, [at], 64);
        if (!b.ok) return b;
        const body = b.value[0] as Uint8Array;
        // Hash-linked: the body must give back this record's id, so a parent is never invented (and never a loop).
        if (body.length !== 64 || lower(recordId(t.path, body)) !== at)
          return {
            ok: false,
            retryElsewhere: true,
            reason: reason(
              "RPC_ERROR",
              "transient",
              "a path record's body does not give back its id",
            ),
          };
        const parent = lower(bytesToHex(body.subarray(0, 32)));
        const page = lower(bytesToHex(body.subarray(32, 64)));
        const wb = await bodies(s, basis, ctx, [page], 255);
        if (!wb.ok) return wb;
        const w = decodeWord(wb.value[0] as Uint8Array);
        if (w === null)
          return {
            ok: false,
            retryElsewhere: true,
            reason: reason("RPC_ERROR", "transient", "a word page breaks the grammar"),
          };
        words.unshift(w);
        at = parent;
      }
    },
    o,
  );
  const evidence: Evidence = {
    attempts: [...pin.evidence.attempts, ...r.attempts],
    requests: ctx.requests,
  };
  if (!r.ok) return { kind: "efs.topicPath", status: "UNKNOWN", reason: r.reason, basis, evidence };
  if (r.value === null) return { kind: "efs.topicPath", status: "ABSENT_PROVEN", basis, evidence };
  if (r.value.words.length === 0)
    return {
      kind: "efs.topicPath",
      status: "INVALID",
      reason: reason("UNSUPPORTED_PROFILE", "never", "not a topic record"),
      basis,
      evidence,
    };
  return {
    kind: "efs.topicPath",
    status: "PRESENT",
    words: r.value.words,
    ids: r.value.ids,
    basis,
    evidence,
  };
}

export type CountResult<C> =
  | ({
      kind: "efs.topicCount";
      status: "PRESENT";
      /** Always COMPLETE: a count the index can't vouch for is UNKNOWN (contracts' list-coverage rule). */
      coverage: "COMPLETE";
      basis: Basis;
      evidence: Evidence;
    } & C)
  | {
      kind: "efs.topicCount";
      status: "UNKNOWN" | "INVALID";
      reason: Reason;
      basis?: Basis;
      evidence: Evidence;
    };

async function counted<C>(
  efs: Efs,
  fn: "placeCount" | "authorCount",
  args: readonly unknown[],
  shape: (a: bigint, b: bigint) => C,
  o: CallOpts,
): Promise<CountResult<C>> {
  const lookup = efs.deployment.readers.topicLookup;
  if (!lookup)
    throw misuse("this deployment names no topic lookup reader (it predates the tag release)");
  const none: Evidence = { attempts: [], requests: 0 };
  const pin = await efs.at("latest", o);
  if (pin.status !== "VERIFIED")
    return {
      kind: "efs.topicCount",
      status: "UNKNOWN",
      reason: pin.status === "UNKNOWN" ? pin.reason : reason("NOT_VERIFIED_DEPLOYMENT", "never"),
      evidence: pin.evidence ?? none,
    };
  const basis = pin.basis;
  const ctx: Ctx = { efs, requests: 0 };
  // The count views (Readers.sol, the list-coverage rule): PRESENT only with coverage COMPLETE; a list the index can't
  // vouch for is status UNKNOWN. Anything else is the endpoint's fault, so it fails over.
  type Counted = { known: true; a: bigint; b: bigint } | { known: false; refused: Refusal };
  type Refusal = { status: "UNKNOWN" | "INVALID"; reason: Reason };
  const r = await onEndpoint<Counted>(
    efs._internal.pool,
    async (s) => {
      ctx.requests += 1;
      const [out] = await callsAt(s, basis.blockHash, [
        callOf(lookup, topicLookupReaderAbi, fn, args),
      ]);
      const d = decoded<[{ status: number }, number, bigint, bigint]>(
        topicLookupReaderAbi,
        fn,
        out,
      );
      if (!d.ok) return d;
      const [q, coverage, a, b] = d.value;
      const fault = endpointFault(Number(q.status));
      if (fault) return { ok: false, retryElsewhere: true, reason: fault };
      const refused = refusal(Number(q.status));
      if (refused) return { ok: true, value: { known: false, refused } };
      if (Number(coverage) !== 3)
        return {
          ok: false,
          retryElsewhere: true,
          reason: reason(
            "RPC_ERROR",
            "transient",
            `a count served PRESENT with coverage ${coverage}`,
          ),
        };
      return { ok: true, value: { known: true, a: BigInt(a), b: BigInt(b) } };
    },
    o,
  );
  const evidence: Evidence = {
    attempts: [...pin.evidence.attempts, ...r.attempts],
    requests: ctx.requests,
  };
  if (!r.ok)
    return { kind: "efs.topicCount", status: "UNKNOWN", reason: r.reason, basis, evidence };
  if (!r.value.known) return { kind: "efs.topicCount", ...r.value.refused, basis, evidence };
  return {
    kind: "efs.topicCount",
    status: "PRESENT",
    coverage: "COMPLETE",
    basis,
    evidence,
    ...shape(r.value.a, r.value.b),
  };
}

/**
 * A place's two counts, for one of two lists, never both: exactly at the place, or with `below: true` strictly below
 * it (statements at its proper descendants; the place itself is left out). `positionsEver` is the distinct things
 * ever filed in that list, shown as "about N" (it includes things nobody says yes to now, so it is never the number of
 * rows Everyone returns), and `filings` its statements. There is no "here and below" count: a thing filed at both
 * levels is in both lists, so exact + below is an upper bound on it and the larger of the two a lower bound.
 */
export function placeCount(
  efs: Efs,
  place: TopicPlace,
  o: CallOpts & { below?: boolean; fold?: FoldStep } = {},
): Promise<CountResult<{ positionsEver: bigint; filings: bigint }>> {
  const ready = foldReady(o.fold, place);
  if (ready)
    return foldLoaded(ready).then((why) =>
      why
        ? countUnknown<{ positionsEver: bigint; filings: bigint }>(why)
        : placeCount(efs, place, o),
    );
  const { id, topic } = placeId(efs, place, o.fold);
  if (o.below && !topic) throw misuse("a home has nothing below it");
  return counted(
    efs,
    "placeCount",
    [PURPOSES.tag, id, o.below === true, EMPTY_BASIS],
    (a, b) => ({ positionsEver: a, filings: b }),
    o,
  );
}

/**
 * A (place, thing) pair's two counts: the authors who ever stated anything there, and how many say yes now. MISUSE: a
 * thing that is not 32 bytes of hex (an id, or a padded address).
 */
export function authorCount(
  efs: Efs,
  place: TopicPlace,
  thing: Hex,
  o: CallOpts & { fold?: FoldStep } = {},
): Promise<CountResult<{ statements: bigint; yes: bigint }>> {
  const ready = foldReady(o.fold, place);
  if (ready)
    return foldLoaded(ready).then((why) =>
      why
        ? countUnknown<{ statements: bigint; yes: bigint }>(why)
        : authorCount(efs, place, thing, o),
    );
  if (!/^0x[0-9a-fA-F]{64}$/.test(thing ?? ""))
    throw misuse("a thing is 32 bytes of hex (an id, or a padded address)");
  const { id } = placeId(efs, place, o.fold);
  const position = positionKey(PURPOSES.tag, id, lower(thing));
  return counted(
    efs,
    "authorCount",
    [position, EMPTY_BASIS],
    (a, b) => ({ statements: a, yes: b }),
    o,
  );
}
