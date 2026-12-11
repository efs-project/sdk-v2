// SPDX-License-Identifier: MIT
// positionsAt: a Lens's listing of one (purpose, subject), over LensReader.list (contracts design §11, §5.13).
//   Every author in the Lens keeps a list of the positions they ever stated at (purpose, subject) (their scope list).
//   The reader walks those lists in Lens order, oldest entry first within each, and returns a position once, under
//   the author whose head decides it: with the "mask" policy the first author with a yes or a "not this" there (an
//   earlier author's "not this" hides it), with "silence" the first author with a yes. Purpose-generic: any purpose
//   word, known to this SDK or not.
// The page laws are the topic readers': a page reads at most `entries` list entries and returns at most `rows` rows;
// positions that another author decides (or hides) return nothing, so a page may be short or empty while entries
// remain. Only the chain's EXHAUSTED ends a listing; every other page carries a cursor. COMPLETE only on the page that
// ends a listing, and only when the index vouches for every author's list: for a listing read in one call, the
// chain's own completeFromOrigin; for one that ended over several calls or pages, the index's coverage of every
// author's list, read at the last page's block (the chain's per-list rule: COMPLETE from admission 1 through the high
// water). That is honest because the lists did not change since the listing started (the chain refuses a continuation
// past any list's mark, and the total below refuses a changed length): lists complete now and unchanged since the
// start were complete then. A fresh listing that ends with no rows and is not COMPLETE is UNKNOWN, never "nothing
// here". (No cross-check of the total against the store's list heads: the same endpoint would answer both.)
// The cursor law (LensReader._admit): a first page sends the all-zero cursor; a continuation carries the chain's own
// cursor, bound to the query and to its origin basis. The chain answers BASIS_STALE when an author's list changed
// after the origin: the listing is then read again from the start. Every reply is checked against what the SDK
// asked and against itself before it is used; a reply that breaks a law is the endpoint's fault (fail over).
// The end is counted, not taken on the reply's word: the lists' total length (`rawTotal`) is the same on every call
// and page of one listing, the entries read since the start travel in the cursor, and a listing ends exactly when
// they reach that total (the chain steps past every list it has read to the end, so a scan that read the last entry
// always ends).
// What one endpoint's word still decides: a reply consistent with itself and with the chain's law can still omit a
// statement the chain holds (count its entry as skipped, or a shorter total on a listing's first call). COMPLETE
// therefore rests on one endpoint's word, as every single-endpoint read does. Each page checks that no position is
// listed twice on it; a caller joining pages must treat a position repeated on a later page as the endpoint's fault.
import { decodeAbiParameters, encodeAbiParameters, encodeFunctionData, keccak256 } from "viem";
import { type CallRequest, callsAt } from "../chain/basis.js";
import { type Basis, onEndpoint, type Session, type Step } from "../chain/pool.js";
import { throttled } from "../chain/rpc.js";
import {
  checkLensSize,
  type Efs,
  type LensInput,
  lensArg,
  lensKey,
  NO_AUTHORS,
  splitLens,
} from "../client.js";
import { type CallOpts, misuse, type Reason, reason } from "../core/errors.js";
import { type Hex, lower, type PrincipalId, ZERO_WORD } from "../core/hex.js";
import { utf8Encode } from "../core/platform.js";
import { type Ctx, EMPTY_BASIS, type Evidence } from "../files/bytes.js";
import { indexAbi, lensReaderAbi } from "../generated/abis.js";
import { FILES } from "../generated/constants.js";
import { GAS_READS } from "../generated/gas.js";
import { positionKey, scopeKey } from "../protocol/keys.js";
import { chainStatus } from "../protocol/status.js";
import { callsIn } from "./filenames.js";
import { pinOf } from "./paging.js";
import { callOf, decoded } from "./plan.js";
import { endpointFault, MAX_BACKOFFS } from "./read.js";

/** Which author decides a position: "mask" (an earlier author's "not this" hides it) or "silence" (only a yes). */
export type PositionsPolicy = "mask" | "silence";

/** What a row's target is (FILES.targetKind): a record id, a created subject, or a padded address. */
export type PositionTargetKind = "record" | "subject" | "address";

export interface PositionRow {
  /** positionKey(purpose, subject, role), checked. */
  position: Hex;
  role: Hex;
  target: Hex;
  targetKind: PositionTargetKind;
  /** The deciding author and their place in the Lens (0 = first). */
  author: PrincipalId;
  lensIndex: number;
  /** The author's number at the position (a yes: 0 or more). */
  number: number;
  /** The binding's revision and the admission of its latest statement. */
  revision: bigint;
  admission: bigint;
}

/**
 * Continues a listing. Plain data; valid only for the same chain, deployment, (purpose, subject), Lens and policy.
 * Every field is checked: an edited cursor is MISUSE before any request, or a refusal (never other rows).
 */
export interface PositionsCursor {
  v: 1;
  query: Hex;
  /** The chain's cursor (LensReader `Cursor`), ABI-encoded. */
  next: Hex;
  /** List entries read since the listing's start (a decimal string). */
  read: string;
  /** Every Lens author's list length together at the start (a decimal string): the listing ends when `read` is this. */
  total: string;
}

export interface PositionsAtOpts extends CallOpts {
  /** The Lens (default: the client's default Lens). At least one principal. */
  lens?: LensInput;
  /** Default "mask". */
  policy?: PositionsPolicy;
  /** Rows wanted on this page (default 50, at least 1). */
  rows?: number;
  /** List entries this page may read at most (default: 4 × the per-call bound for this Lens size). */
  entries?: number;
  cursor?: PositionsCursor;
}

export type PositionsCoverage =
  | { state: "COMPLETE" }
  /**
   * COMPLETE (on the page that ends a listing): the whole listing, every page from its start, holds every statement.
   * MORE_PAGES: `next` continues the listing. RESUMED: the listing ended over more than one call (a continued page,
   * or a page of several calls), and the index, asked at the last page's block, cannot vouch for every author's list:
   * the rows are every entry the lists hold, but whether the index holds every statement is not known.
   * INDEX_PARTIAL: one call read the whole listing from its start, and the chain said the index cannot vouch.
   */
  | { state: "PARTIAL"; why: "MORE_PAGES" | "RESUMED" | "INDEX_PARTIAL" };

export type PositionsPage =
  | {
      kind: "efs.positionsPage";
      status: "PRESENT";
      purpose: Hex;
      subject: Hex;
      rows: readonly PositionRow[];
      /** True only when the chain said the listing ended (EXHAUSTED). A short or empty page is not the end. */
      finished: boolean;
      next?: PositionsCursor;
      coverage: PositionsCoverage;
      /**
       * The listing's origin: the admission high water it started at (every page of one listing carries the same).
       * Rows are the statements admitted by then; a reader that pairs this listing with another read can ask that
       * read "as of" this admission (LensReader.resolveManyAt's asOf).
       */
      origin: bigint;
      counts: {
        /** List entries read on this page. */
        scanned: number;
        /**
         * Entries that returned no row: the position is decided (or hidden) by an earlier author, or the author's own
         * statement there is not a yes ("not this", or released).
         */
        skipped: number;
        /** Every Lens author's list length together (entries ever listed, not rows). */
        rawTotal: bigint;
        calls: number;
        /** Calls tried again with a smaller budget after the node refused them. */
        backoffs: number;
      };
      basis: Basis;
      evidence: Evidence;
    }
  | {
      kind: "efs.positionsPage";
      /** Nothing decided: never an empty listing. BASIS_STALE (after-replan): read the listing again from the start. */
      status: "UNKNOWN";
      purpose: Hex;
      subject: Hex;
      reason: Reason;
      basis?: Basis;
      evidence: Evidence;
    };

// ---- the reader's law (LensReader/1 at contracts e51cfe9; its public constants are checked against the chain in
// test/integration/positions.test.ts)

/** LensReader.MAX_BUDGET: entries one call scans at most (a larger budget is clamped). */
export const LIST_MAX_BUDGET = 256;
const POLICY: Readonly<Record<PositionsPolicy, number>> = { mask: 1, silence: 2 };
/** LensReader.QUERY_DOMAIN. */
const QUERY_DOMAIN = keccak256(utf8Encode("efs/lens/list-query/1"));
const SCAN_EXHAUSTED = 1;
const SCAN_LIMIT = 2;
const COVERAGE_PARTIAL = 2;
const COVERAGE_COMPLETE = 3;
/** The most reader calls one page makes (each bounded), so a list of hidden positions returns a page, never loops. */
const MAX_CALLS = 8;
const PRESENT = 2;

const TARGET_KINDS: Readonly<Record<number, PositionTargetKind>> = {
  [FILES.targetKind.RECORD]: "record",
  [FILES.targetKind.SUBJECT]: "subject",
  [FILES.targetKind.ADDRESS]: "address",
};

// ---- the per-call bound

/**
 * Gas one `list` call costs, as measured (2026-12-10, prague fixture, contracts e51cfe9, the deciding author last in
 * the Lens so every entry reads every author's head): a call ≈ CALL_BASE + CALL_PER_AUTHOR × L, and each entry it
 * scans ≈ ENTRY_BASE + ENTRY_PER_AUTHOR × L + ENTRY_PER_AUTHOR2 × L² (an entry reads all L heads at its position).
 * The constants sit above every measured point (L = 1, 2, 8, 32, 64). The gas model has no `list` row yet (owed by the
 * contracts' read bounds); until it has, these give the per-call budget, and test/integration/positions.test.ts holds
 * that budget under the call cap on the fixture at every Lens size it measured. A node that still refuses a call
 * halves the budget (MAX_BACKOFFS times).
 */
const CALL_BASE = 450_000;
const CALL_PER_AUTHOR = 16_000;
const ENTRY_BASE = 80_000;
const ENTRY_PER_AUTHOR = 12_000;
const ENTRY_PER_AUTHOR2 = 150;

/** @internal Entries one `list` call may scan for a Lens of `authors`, under the gas model's call cap and margin. */
export function listCallEntries(authors: number): number {
  const cap = Math.floor((GAS_READS.callGasCap * (100 - GAS_READS.marginPercent)) / 100);
  const L = Math.max(1, authors);
  const perEntry = ENTRY_BASE + ENTRY_PER_AUTHOR * L + ENTRY_PER_AUTHOR2 * L * L;
  const room = cap - (CALL_BASE + CALL_PER_AUTHOR * L);
  return Math.max(1, Math.min(LIST_MAX_BUDGET, Math.floor(room / perEntry)));
}

// ---- the chain cursor

type ChainBasis = {
  executionSet: Hex;
  revision: number;
  indexGeneration: number;
  registryMutations: bigint;
  admissionHighWater: bigint;
  phase: number;
};
type ChainCursor = {
  basis: ChainBasis;
  scope: Hex;
  lensHash: Hex;
  lensIndex: bigint;
  rawIndex: bigint;
  selectedSoFar: bigint;
  queryHash: Hex;
};
type ChainSelection = {
  status: number;
  target: Hex;
  targetKind: number;
  revision: bigint;
  principalId: Hex;
  admission: bigint;
  selectedIndex: number;
  strength: number;
};
type ChainPage = {
  q: { status: number; observed: ChainBasis };
  rows: readonly { position: Hex; role: Hex; selection: ChainSelection }[];
  next: ChainCursor;
  scanned: bigint;
  rawTotal: bigint;
  observedCurrent: bigint;
  selectedSoFar: bigint;
  inventoryPin: Hex;
  scanStatus: number;
  startsAtOrigin: boolean;
  completeFromOrigin: boolean;
  listingCoverage: number;
};

const CURSOR_ABI = [
  {
    type: "tuple",
    components: [
      {
        name: "basis",
        type: "tuple",
        components: [
          { name: "executionSet", type: "bytes32" },
          { name: "revision", type: "uint32" },
          { name: "indexGeneration", type: "uint32" },
          { name: "registryMutations", type: "uint64" },
          { name: "admissionHighWater", type: "uint64" },
          { name: "phase", type: "uint8" },
        ],
      },
      { name: "scope", type: "bytes32" },
      { name: "lensHash", type: "bytes32" },
      { name: "lensIndex", type: "uint64" },
      { name: "rawIndex", type: "uint64" },
      { name: "selectedSoFar", type: "uint64" },
      { name: "queryHash", type: "bytes32" },
    ],
  },
] as const;

const ZERO_CURSOR: ChainCursor = {
  basis: EMPTY_BASIS,
  scope: ZERO_WORD,
  lensHash: ZERO_WORD,
  lensIndex: 0n,
  rawIndex: 0n,
  selectedSoFar: 0n,
  queryHash: ZERO_WORD,
};

const encodeCursor = (c: ChainCursor): Hex => encodeAbiParameters(CURSOR_ABI, [c]) as Hex;
function decodeCursor(h: Hex): ChainCursor | null {
  try {
    const [c] = decodeAbiParameters(CURSOR_ABI, h);
    // Canonical only: a cursor that does not encode back to itself was edited.
    return encodeCursor(c as ChainCursor).toLowerCase() === h.toLowerCase()
      ? (c as ChainCursor)
      : null;
  } catch {
    return null;
  }
}

/** keccak256(abi.encode(principals)): the Lens a chain cursor is bound to. */
const lensHashOf = (principals: readonly Hex[]): Hex =>
  keccak256(encodeAbiParameters([{ type: "bytes32[]" }], [principals as Hex[]]));

/** @internal LensReader.queryHash, computed here (the chain's own is compared in the integration tests). */
export function listQueryHash(
  ledger: Hex,
  principals: readonly Hex[],
  purpose: Hex,
  subject: Hex,
  policy: PositionsPolicy,
): Hex {
  return keccak256(
    encodeAbiParameters(
      [
        { type: "bytes32" },
        { type: "address" },
        { type: "bytes32" },
        { type: "bytes32" },
        { type: "bytes32" },
        { type: "uint8" },
      ],
      [QUERY_DOMAIN, ledger, lensHashOf(principals), purpose, subject, POLICY[policy]],
    ),
  );
}

const sameBasis = (a: ChainBasis, b: ChainBasis): boolean =>
  lower(a.executionSet) === lower(b.executionSet) &&
  Number(a.revision) === Number(b.revision) &&
  Number(a.indexGeneration) === Number(b.indexGeneration) &&
  BigInt(a.registryMutations) === BigInt(b.registryMutations) &&
  BigInt(a.admissionHighWater) === BigInt(b.admissionHighWater) &&
  Number(a.phase) === Number(b.phase);

const isWord = (h: unknown): h is Hex => typeof h === "string" && /^0x[0-9a-fA-F]{64}$/.test(h);

/** What one call was asked: the Lens, its scope keys, the query, the cursor sent and the budget sent. */
type Asked = {
  purpose: Hex;
  subject: Hex;
  principals: readonly Hex[];
  scopes: readonly Hex[];
  lensHash: Hex;
  queryHash: Hex;
  sent: ChainCursor;
  budget: number;
  /** The basis the page's first call observed (null for the first call of a page). */
  observed: ChainBasis | null;
  /** Entries read since the listing's start, before this call. */
  readBefore: bigint;
  /** The lists' total length the listing started with (null on the listing's first call). */
  total: bigint | null;
};

/**
 * @internal Why a served `list` page breaks the reader's law, or null. Every field the SDK relies on is checked
 * against what was asked and against the page itself: the scan's bounds and end, the cursor it hands back (bound to
 * this query, Lens and origin, at a position the scan could have reached), the coverage claims, and each row (its
 * position its own, decided by the Lens author it names, in Lens order, at most once, a yes, a known target, an
 * admission no later than the origin).
 */
export function listPageFault(p: ChainPage, a: Asked): string | null {
  const n = a.principals.length;
  const origin = a.sent.basis.executionSet === ZERO_WORD;
  const obs = p.q.observed;
  if (!isWord(obs.executionSet) || obs.executionSet === ZERO_WORD) return "no basis was observed";
  if (a.observed && !sameBasis(obs, a.observed))
    return "two calls at one block observed different bases";
  if (BigInt(p.observedCurrent) !== BigInt(obs.admissionHighWater))
    return "observedCurrent is not the observed high water";
  if (p.inventoryPin !== ZERO_WORD) return "an inventory pin this reader never gives";
  const scanned = BigInt(p.scanned);
  const clamp = BigInt(Math.min(a.budget, LIST_MAX_BUDGET));
  if (scanned > clamp) return "the page read more entries than its budget";
  if (BigInt(p.rows.length) > scanned) return "more rows than entries read";
  if (p.scanStatus !== SCAN_EXHAUSTED && p.scanStatus !== SCAN_LIMIT)
    return "an unknown scan status";
  const exhausted = p.scanStatus === SCAN_EXHAUSTED;
  if (!exhausted && scanned !== clamp) return "a scan stopped before its budget without ending";
  // The cursor handed back: this query and Lens, the origin's basis, and a position the scan reached.
  const nx = p.next;
  if (lower(nx.lensHash) !== lower(a.lensHash) || lower(nx.queryHash) !== lower(a.queryHash))
    return "the next cursor belongs to another query";
  if (!sameBasis(nx.basis, origin ? obs : a.sent.basis))
    return "the next cursor is not bound to the listing's origin";
  const k = BigInt(nx.lensIndex);
  const j = BigInt(nx.rawIndex);
  if (exhausted) {
    if (k !== BigInt(n) || j !== 0n || nx.scope !== ZERO_WORD)
      return "an ended scan gave a resume point";
  } else {
    if (k >= BigInt(n)) return "an unended scan gave no resume point";
    if (lower(nx.scope) !== lower(a.scopes[Number(k)] as Hex))
      return "the resume point names another author's list";
  }
  const k0 = BigInt(a.sent.lensIndex);
  const j0 = BigInt(a.sent.rawIndex);
  if (k < k0) return "the scan went back";
  if (k === k0 && j !== j0 + scanned) return "the resume point is not where the scan stopped";
  if (k > k0 && j > scanned) return "the resume point is past the entries read";
  // The end, counted: the lists' total is the listing's own, and the listing ends exactly when every entry is read.
  const rawTotal = BigInt(p.rawTotal);
  if (a.total !== null && rawTotal !== a.total)
    return "the lists' total changed within one listing";
  const readAfter = a.readBefore + scanned;
  if (readAfter > rawTotal) return "more entries read than the lists hold";
  if (exhausted && readAfter !== rawTotal) return "a scan ended before reading every entry";
  if (!exhausted && readAfter === rawTotal) return "a scan read every entry without ending";
  const selected = BigInt(a.sent.selectedSoFar) + BigInt(p.rows.length);
  if (BigInt(p.selectedSoFar) !== selected || BigInt(nx.selectedSoFar) !== selected)
    return "the selected count does not add up";
  // Coverage: the chain's own law.
  if (p.startsAtOrigin !== origin) return "startsAtOrigin contradicts the cursor sent";
  if (p.completeFromOrigin && !(origin && exhausted))
    return "complete from origin without an origin-started, ended scan";
  if (Number(p.listingCoverage) !== (p.completeFromOrigin ? COVERAGE_COMPLETE : COVERAGE_PARTIAL))
    return "listing coverage contradicts completeFromOrigin";
  // Rows.
  const highWater = origin
    ? BigInt(obs.admissionHighWater)
    : BigInt(a.sent.basis.admissionHighWater);
  // A resume point at the start of an author's list (raw index 0): nothing of that author was read.
  const last = exhausted ? BigInt(n) - 1n : j === 0n ? k - 1n : k;
  let prev = k0;
  const seen = new Set<string>();
  for (const r of p.rows) {
    const s = r.selection;
    if (lower(r.position) !== lower(positionKey(a.purpose, a.subject, r.role)))
      return "a row's position is not its own";
    if (seen.has(lower(r.position))) return "a position listed twice";
    seen.add(lower(r.position));
    if (Number(s.status) !== PRESENT) return "a row that is not a present selection";
    const i = BigInt(s.selectedIndex);
    if (i < prev || i > last) return "rows out of Lens order";
    prev = i;
    if (lower(s.principalId) !== lower(a.principals[Number(i)] as Hex))
      return "a row names another author than its Lens index";
    const kind = TARGET_KINDS[Number(s.targetKind)];
    if (!kind || s.target === ZERO_WORD) return "a row without a known target";
    if (kind === "address" && !/^0x0{24}/i.test(s.target))
      return "an address target is not a padded address";
    if (BigInt(s.revision) < 1n) return "a row with no statement";
    if (BigInt(s.admission) < 1n || BigInt(s.admission) > highWater)
      return "a row admitted after the listing's origin";
  }
  return null;
}

/**
 * A page of the positions at (purpose, subject) under a Lens. See the page laws above: a short or empty page with
 * `finished: false` means "read on with `next`", never "nothing more".
 */
export async function positionsAt(
  efs: Efs,
  at: { purpose: Hex; subject: Hex },
  o: PositionsAtOpts = {},
): Promise<PositionsPage> {
  if (!isWord(at?.purpose) || !isWord(at?.subject))
    throw misuse("positionsAt takes { purpose, subject }, each 32 bytes of hex");
  const purpose = lower(at.purpose);
  const subject = lower(at.subject);
  const policy = o.policy ?? "mask";
  if (POLICY[policy] === undefined) throw misuse('a policy is "mask" or "silence"');
  const split = splitLens(lensArg(efs, o.lens));
  checkLensSize(efs, split.authors.length, "positionsAt");
  // positionsAt is LensReader.list, which takes authors only (an empty list is INVALID there): the everyone lists are
  // TopicEveryoneReader's, read by topicItems (S2) and listFolder (S3a).
  if (split.everyone)
    return {
      kind: "efs.positionsPage",
      status: "UNKNOWN",
      purpose,
      subject,
      reason: reason(
        "UNSUPPORTED_PROFILE",
        "never",
        "positionsAt reads LensReader.list, which takes a Lens's authors only: everyone is read by the place's own read",
      ),
      evidence: { attempts: [], requests: 0 },
    };
  const principals = split.authors;
  if (principals.length === 0) throw misuse(NO_AUTHORS);
  const whole = (v: number | undefined, what: string, def: number) => {
    const x = v ?? def;
    if (!Number.isSafeInteger(x) || x < 1) throw misuse(`${what} is a whole number of at least 1`);
    return x;
  };
  const callCap = listCallEntries(principals.length);
  const rowsWanted = whole(o.rows, "rows", 50);
  const entriesWanted = whole(o.entries, "entries", 4 * callCap);
  const d = efs.deployment;
  const reader = d.readers.lens as Hex;
  const ledger = d.ledger as Hex;
  const lensHash = lensHashOf(principals);
  const queryHash = listQueryHash(ledger, principals, purpose, subject, policy);
  const scopes = principals.map((p) => lower(scopeKey(p as PrincipalId, purpose, subject)));
  const query = keccak256(
    utf8Encode(
      JSON.stringify([
        "efs-sdk/positions-cursor/1",
        // The chain and Realm: one ledger address serves every chain (CREATE3), so the chain's query hash alone is
        // not enough.
        d.chainId,
        d.realmId,
        purpose,
        subject,
        lensKey(split),
        policy,
      ]),
    ),
  );
  let start = ZERO_CURSOR;
  let startRead = 0n;
  let startTotal: bigint | null = null;
  if (o.cursor) {
    if (o.cursor.v !== 1 || o.cursor.query !== query)
      throw misuse(
        "this cursor belongs to another listing (deployment, purpose, subject, Lens or policy)",
      );
    const c = decodeCursor(o.cursor.next);
    // The chain's own checks, made here first, so an edited cursor is MISUSE before any request, never an
    // endpoint's fault: bound to this query and Lens, from a real origin, at a resume point inside the Lens.
    const k = c ? Number(c.lensIndex) : -1;
    const num = (x: unknown) =>
      typeof x === "string" && /^(0|[1-9][0-9]{0,30})$/.test(x) ? BigInt(x) : -1n;
    const read = num(o.cursor.read);
    const total = num(o.cursor.total);
    if (
      !c ||
      // The count read and the total: an unfinished listing (read < total), at least the entries of the author it
      // stopped in, exactly those when it stopped in the first author's list, and no fewer than the rows selected.
      // (A malformed count is -1, below any raw index.)
      read >= total ||
      read < c.rawIndex ||
      (k === 0 && read !== c.rawIndex) ||
      c.selectedSoFar > read ||
      c.basis.executionSet === ZERO_WORD ||
      lower(c.lensHash) !== lensHash ||
      lower(c.queryHash) !== queryHash ||
      // A resume point outside the Lens has no scope here, so it fails this too.
      lower(c.scope) !== scopes[k]
    )
      throw misuse("this cursor was altered: continue a listing only with the `next` it gave");
    start = c;
    startRead = read;
    startTotal = total;
  }
  const none: Evidence = { attempts: [], requests: 0 };
  // A paged read's inner listing (subFolders through the token) reads at its caller's block: tags/paging.ts withPin.
  const pin = await pinOf(efs, o);
  if (pin.status !== "VERIFIED")
    return {
      kind: "efs.positionsPage",
      status: "UNKNOWN",
      purpose,
      subject,
      reason: pin.status === "UNKNOWN" ? pin.reason : reason("NOT_VERIFIED_DEPLOYMENT", "never"),
      evidence: pin.evidence ?? none,
    };
  const basis = pin.basis;
  const ctx: Ctx = { efs, requests: 0 };
  type Out =
    | {
        kind: "page";
        rows: PositionRow[];
        exhausted: boolean;
        next: ChainCursor;
        oneOriginCall: boolean;
        origin: bigint;
        chainComplete: boolean;
        indexVouches: boolean;
        readSoFar: bigint;
        counts: { scanned: number; rawTotal: bigint; calls: number; backoffs: number };
      }
    | { kind: "refused"; reason: Reason };
  const r = await onEndpoint<Out>(
    efs._internal.pool,
    async (s: Session): Promise<Step<Out>> => {
      const fault = (why: string): Step<never> => ({
        ok: false,
        retryElsewhere: true,
        reason: reason("RPC_ERROR", "transient", why),
      });
      const rows: PositionRow[] = [];
      let cursor = start;
      let observed: ChainBasis | null = null;
      let cap = callCap;
      let calls = 0;
      let backoffs = 0;
      let read = 0;
      let rawTotal = 0n;
      let readSoFar = startRead;
      let firstHigh = 0n;
      let total = startTotal;
      let exhausted = false;
      let chainComplete = false;
      const seen = new Set<string>();
      while (calls < MAX_CALLS) {
        const budget = Math.min(cap, entriesWanted - read, rowsWanted - rows.length);
        if (budget <= 0) break;
        const call: CallRequest = {
          to: reader as `0x${string}`,
          data: encodeFunctionData({
            abi: lensReaderAbi,
            functionName: "list",
            args: [principals, purpose, subject, cursor, budget, POLICY[policy], EMPTY_BASIS],
          } as never),
        };
        ctx.requests += 1;
        const [out] = await callsAt(s, basis.blockHash, [call]);
        if (
          out &&
          !out.ok &&
          out.kind === "rpc" &&
          !throttled(out) &&
          backoffs < MAX_BACKOFFS &&
          budget > 1
        ) {
          // The node refused the call (out of gas, most likely): the same call with half the budget.
          backoffs++;
          cap = Math.max(1, Math.floor(budget / 2));
          continue;
        }
        const dec = decoded<ChainPage>(lensReaderAbi, "list", out);
        if (!dec.ok) return dec;
        const p = dec.value;
        const st = chainStatus(Number(p.q.status));
        if (st === "BASIS_STALE") {
          // Only a caller's cursor, on this page's first call, can be stale: a first page sends no cursor and no
          // expected basis, and a later call carries a cursor minted at this same block.
          if (calls > 0 || !o.cursor)
            return fault("the reader answered BASIS_STALE to a cursor it can't refuse");
          return {
            ok: true,
            value: {
              kind: "refused",
              reason: reason(
                "BASIS_STALE",
                "after-replan",
                "the listing changed after it started: read it again from the start",
              ),
            },
          };
        }
        if (st === "UNKNOWN")
          return {
            ok: true,
            value: {
              kind: "refused",
              reason: reason(
                "NOT_YET_DECIDABLE",
                "transient",
                "the index can't vouch for these lists yet",
              ),
            },
          };
        const bad = endpointFault(Number(p.q.status));
        if (bad) return { ok: false, retryElsewhere: true, reason: bad };
        if (calls === 0 && total !== null && BigInt(p.rawTotal) !== total)
          // The lists are not the ones the listing started on (or the cursor's total was edited): start again.
          return {
            ok: true,
            value: {
              kind: "refused",
              reason: reason(
                "BASIS_STALE",
                "after-replan",
                "the lists changed after the listing started: read it again from the start",
              ),
            },
          };
        const law = listPageFault(p, {
          purpose,
          subject,
          principals,
          scopes,
          lensHash,
          queryHash,
          sent: cursor,
          budget,
          observed,
          readBefore: readSoFar,
          total,
        });
        if (law) return fault(law);
        if (calls === 0) firstHigh = BigInt(p.q.observed.admissionHighWater);
        for (const x of p.rows) {
          const key = lower(x.position);
          if (seen.has(key)) return fault("a position listed twice");
          seen.add(key);
          const sel = x.selection;
          rows.push({
            position: key,
            role: lower(x.role),
            target: lower(sel.target),
            targetKind: TARGET_KINDS[Number(sel.targetKind)] as PositionTargetKind,
            author: lower(sel.principalId) as PrincipalId,
            lensIndex: Number(sel.selectedIndex),
            number: Number(sel.strength),
            revision: BigInt(sel.revision),
            admission: BigInt(sel.admission),
          });
        }
        // listPageFault holds completeFromOrigin to an origin-started (first) call.
        if (p.completeFromOrigin) chainComplete = true;
        calls++;
        observed = p.q.observed;
        read += Number(p.scanned);
        readSoFar += BigInt(p.scanned);
        rawTotal = BigInt(p.rawTotal);
        total = rawTotal;
        cursor = p.next;
        if (p.scanStatus === SCAN_EXHAUSTED) {
          exhausted = true;
          break;
        }
      }
      const oneOriginCall = calls === 1 && !o.cursor;
      // A listing that ended over several calls or pages: the chain vouches for the index only on one call, so ask
      // the index itself, at this page's block, whether every author's list is complete. A one-call listing keeps the
      // chain's own word (completeFromOrigin, from the same coverage in the same call) and never takes this read.
      let indexVouches = false;
      const { address: index, scopeFamily } = d.index;
      if (exhausted && !oneOriginCall && observed && index && scopeFamily) {
        const high = BigInt(observed.admissionHighWater);
        const reads = scopes.map((sc) => callOf(index, indexAbi, "coverage", [scopeFamily, sc]));
        ctx.requests += reads.length;
        const out = await callsIn(s, basis.blockHash, reads);
        indexVouches = true;
        for (const x of out) {
          const c = decoded<readonly [number, bigint, bigint, number]>(indexAbi, "coverage", x);
          if (!c.ok) return c;
          const [state, from, through] = c.value;
          // The list reads at this block found every author's coverage PARTIAL or COMPLETE (an UNKNOWN one makes the
          // reader answer UNKNOWN, with no rows), so any other answer here contradicts them.
          if (Number(state) !== COVERAGE_PARTIAL && Number(state) !== COVERAGE_COMPLETE)
            return fault("a coverage that the list reads at the same block contradict");
          // The chain's own per-list rule (LensReader._inventory): COMPLETE from admission 1 through the high water.
          if (
            Number(state) !== COVERAGE_COMPLETE ||
            BigInt(from) !== 1n ||
            BigInt(through) !== high
          )
            indexVouches = false;
        }
      }
      return {
        ok: true,
        value: {
          kind: "page",
          rows,
          exhausted,
          next: cursor,
          oneOriginCall,
          origin: BigInt(start === ZERO_CURSOR ? firstHigh : start.basis.admissionHighWater),
          chainComplete,
          indexVouches,
          readSoFar,
          counts: { scanned: read, rawTotal, calls, backoffs },
        },
      };
    },
    o,
  );
  const evidence: Evidence = {
    attempts: [...pin.evidence.attempts, ...r.attempts],
    requests: ctx.requests,
  };
  const refused = (why: Reason): PositionsPage => ({
    kind: "efs.positionsPage",
    status: "UNKNOWN",
    purpose,
    subject,
    reason: why,
    basis,
    evidence,
  });
  if (!r.ok) return refused(r.reason);
  const v = r.value;
  if (v.kind === "refused") return refused(v.reason);
  const coverage: PositionsCoverage = !v.exhausted
    ? { state: "PARTIAL", why: "MORE_PAGES" }
    : v.oneOriginCall
      ? v.chainComplete
        ? { state: "COMPLETE" }
        : { state: "PARTIAL", why: "INDEX_PARTIAL" }
      : v.indexVouches
        ? { state: "COMPLETE" }
        : { state: "PARTIAL", why: "RESUMED" };
  // A whole listing read on this page (from its start) that ended with nothing, which the index can't vouch for:
  // never "nothing here" (the folders.ts rule).
  if (!o.cursor && v.exhausted && v.rows.length === 0 && coverage.state !== "COMPLETE")
    return refused(
      reason(
        "NOT_YET_DECIDABLE",
        "transient",
        "the listing ended empty, but the index can't vouch it holds every entry",
      ),
    );
  return {
    kind: "efs.positionsPage",
    status: "PRESENT",
    purpose,
    subject,
    rows: v.rows,
    finished: v.exhausted,
    ...(v.exhausted
      ? {}
      : {
          next: {
            v: 1,
            query,
            next: encodeCursor(v.next),
            read: v.readSoFar.toString(),
            total: v.counts.rawTotal.toString(),
          },
        }),
    coverage,
    origin: v.origin,
    counts: {
      scanned: v.counts.scanned,
      skipped: v.counts.scanned - v.rows.length,
      rawTotal: v.counts.rawTotal,
      calls: v.counts.calls,
      backoffs: v.counts.backoffs,
    },
    basis,
    evidence,
  };
}
