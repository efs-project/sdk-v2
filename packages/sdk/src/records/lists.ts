// SPDX-License-Identifier: MIT
// Record lists: the index's generic, all-authors lists of records, for any Type (the data layer, below files and
// tags). The index files every fresh record, at its first admission, whoever published it (RealmIndex._foldRecord):
//   - in the reference list of each of its typed references: (its Type, the reference's slot, the referenced record),
//     family `reference-position` (kind 11). "Every review of Type R whose slot 0 is the Topic /games/doom."
//   - in its Type's unique-by-type list, family `unique-by-type` (kind 13): every record of the Type, once.
// Both families are kept from genesis for Types registered at any later time; both are read with the index's own
// posting reads (IndexReads.postingHeadOf / postingSliceOf), each entry an admission ordinal, in admission order.
// (`by-type`, kind 1, is not read here: it holds every PUBLISH or REUSE admission, so the same record shows once per
// publication, and a withdrawn publication is released from its count.)
//
// What these lists are not (contracts review 2026-12-10, section 7 point 2):
//   - The caller must know the Type: there is no list across Types at a record (a tag at a place is that).
//   - A reference points at a RECORD (a Topic is one; a file's subject is not, nor an address).
//   - The list holds records, and a record is shared: two authors who publish the same bytes of the same Type publish
//     one record, listed once at its first admission. Who stands behind it is a second read this reader does not do.
//
// A page is read at one block. The listing is fixed at its first page (its origin): the list's length then, and the
// index's coverage then. Later appends are never mixed into a listing (`changed` says the list grew; read again from
// the start for them). Coverage: "complete" when, at the origin, the index vouched that the list holds every record
// admitted through that block; "partial" when it said it was behind (the rows are real records; others may be
// missing). An index that keeps no such list answers UNKNOWN. An empty list is ABSENT_PROVEN only when complete:
// "no record of this Type refers to that record there" (or "no record of this Type") is then proven at the block.
//
// Every entry is checked before it is a row, and a failed check is the endpoint's fault (the read fails over, never a
// shorter list): the live index is the deployment's, the slice is as long as asked and strictly increasing (and beyond
// every entry an earlier page returned), its coverage is the head's, the list never shrinks, its newest entry is the
// head's `last`, each entry is a PUBLISH admission whose record has this Type and this first admission, and, for a
// reference list, the record's reference in that slot (its body word `slot`) is the referenced record.
import { decodeFunctionResult, encodeFunctionData, keccak256 } from "viem";
import { type CallRequest, callsAt, callsPerBatch, type PinRef, readsIn } from "../chain/basis.js";
import { type Basis, onEndpoint, type Session, type Step } from "../chain/pool.js";
import type { RpcOutcome } from "../chain/rpc.js";
import type { Efs } from "../client.js";
import { type CallOpts, misuse, type Reason, reason } from "../core/errors.js";
import { type Hex, lower, type RecordId } from "../core/hex.js";
import { utf8Encode } from "../core/platform.js";
import type { Evidence } from "../files/bytes.js";
import { indexAbi, ledgerAbi, ledgerReadsAbi, ledgerViewsAbi } from "../generated/abis.js";
import { chainStatus, strictlyIncreasing } from "../protocol/status.js";

/** Which way a listing goes: newest first (the default, as topicChildren and fileVersions) or oldest first. */
export type RecordListOrder = "newest" | "oldest";
/** Whether the index vouched, at the listing's origin, that the list holds every record admitted by then. */
export type RecordListCoverage = "complete" | "partial";

/** "Records of `type` whose typed reference in slot `slot` is `target`." */
export interface ReferenceQuery {
  /** The Type of the records listed (a 32-byte Type id). */
  type: Hex;
  /** The reference's slot: 0 for the Type's first typed reference (0 to 255, the index key's uint8). */
  slot: number;
  /** The referenced record (a 32-byte record id: a Topic, a word page, any record). */
  target: Hex;
}

export interface RecordListOpts extends CallOpts {
  /**
   * Rows on this page: 1 to 65,535 (the index's uint16 slice count), default 50. Each row costs two reads (its
   * admission row and, for a reference list, its reference), so a large page is many requests.
   */
  limit?: number;
  /** Default "newest". A cursor continues in its own order (another order is MISUSE). */
  order?: RecordListOrder;
  /** Continue a listing from an earlier page's `next` (the same list and order). */
  cursor?: RecordListCursor;
}

/** One record of the list. */
export interface RecordListRow {
  record: RecordId;
  /** The record's first admission: the list entry (lists are in admission order). */
  admission: bigint;
  /**
   * The record's admissions not withdrawn (every publication of the same bytes counts). 0: every publication was
   * withdrawn; the record stays listed (the list never drops an entry), so an app may hide it.
   */
  occurrences: bigint;
}

/**
 * Continues a listing. Plain data; valid only for the same chain, deployment, list and order. Every field is checked:
 * an edited cursor is MISUSE before any request, or the endpoint's fault (never other rows).
 */
export interface RecordListCursor {
  kind: "efs.recordListCursor";
  v: 1;
  query: Hex;
  order: RecordListOrder;
  /** The next list position: newest first, the entries below it; oldest first, the entries from it. */
  at: number;
  /** The list's length at the listing's origin: the listing reads positions 0 to this, never later appends. */
  count: number;
  /** The last entry returned (an admission, in decimal): the next page's entries lie beyond it. */
  last: string;
  coverage: RecordListCoverage;
}

/** Which list a page is from: a reference list (Type, slot, record) or a Type's unique-by-type list. */
export type RecordListOf =
  | ({ kind: "reference" } & ReferenceQuery)
  | {
      kind: "type";
      type: Hex;
    };

export type RecordListPage =
  | {
      kind: "efs.recordList";
      status: "PRESENT";
      list: RecordListOf;
      /** Newest first or oldest first, as asked. */
      rows: readonly RecordListRow[];
      /** True when this page read the listing's last entry. A short page is never the end; `next` is. */
      finished: boolean;
      next?: RecordListCursor;
      coverage: RecordListCoverage;
      /** The list's length at the origin (entries, one per record). */
      count: number;
      /** The list grew since the origin: those records are not in this listing (read it again from the start). */
      changed: boolean;
      basis: Basis;
      evidence: Evidence;
    }
  | {
      kind: "efs.recordList";
      /** The list is empty and the index vouches for it (coverage complete): no such record, at the basis. */
      status: "ABSENT_PROVEN";
      list: RecordListOf;
      basis: Basis;
      evidence: Evidence;
    }
  | {
      kind: "efs.recordList";
      /** Nothing decided, never "none": an index that keeps no such list, an empty list it can't vouch for, a fault. */
      status: "UNKNOWN";
      list: RecordListOf;
      reason: Reason;
      basis?: Basis;
      evidence: Evidence;
    };

// ---- bounds (each with its reason)

/** Rows per page by default. */
const DEFAULT_LIMIT = 50;
/** The most rows a page takes: the index's slice count is a uint16. More rows come by `next`. */
export const RECORD_LIST_PAGE_MAX = 65_535;
/**
 * Entries one postingSliceOf call reads at most. A slice entry costs the store about one storage word per 5 entries
 * plus its loop (about 1,000 gas each, measured shape: PostingStore.postingAt), so 2,048 entries stay a few million
 * gas, well under the gas model's per-call cap (GAS_READS.callGasCap less its margin). A longer page reads more slices.
 */
const SLICE_CALL_MAX = 2_048;
const PUBLISH = 1;
const COVERAGE: Readonly<Record<number, "UNKNOWN" | "PARTIAL" | "COMPLETE">> = {
  1: "UNKNOWN",
  2: "PARTIAL",
  3: "COMPLETE",
};
const HEX32 = /^0x[0-9a-fA-F]{64}$/;
const DECIMAL = /^(0|[1-9][0-9]{0,19})$/;
const MAX_U64 = (1n << 64n) - 1n;

// ---- pure parts (exported for the unit tests)

/** @internal The listing's id: chain, Realm, list and key. A cursor from another listing is MISUSE. */
export function recordListQuery(chainId: number, realmId: Hex, list: RecordListOf): Hex {
  const key =
    list.kind === "reference"
      ? [list.kind, lower(list.type), list.slot, lower(list.target)]
      : [list.kind, lower(list.type)];
  return keccak256(
    utf8Encode(JSON.stringify(["efs-sdk/record-list/1", chainId, lower(realmId), ...key])),
  );
}

/**
 * @internal One page's list positions: `from` and `n` entries, where the next page starts, and whether this page
 * reads the listing's last entry. Newest first reads the `n` entries below `at`; oldest first the `n` from `at`.
 */
export function recordListRange(
  order: RecordListOrder,
  count: number,
  at: number,
  limit: number,
): { from: number; n: number; nextAt: number; finished: boolean } {
  if (order === "newest") {
    const n = Math.min(limit, at);
    return { from: at - n, n, nextAt: at - n, finished: at - n === 0 };
  }
  const n = Math.min(limit, count - at);
  return { from: at, n, nextAt: at + n, finished: at + n === count };
}

/** @internal A range cut into slices of at most `max` entries, as [from, n]. */
export function sliceCalls(
  from: number,
  n: number,
  max: number = SLICE_CALL_MAX,
): [number, number][] {
  const out: [number, number][] = [];
  for (let k = 0; k < n; k += max) out.push([from + k, Math.min(max, n - k)]);
  return out;
}

/** @internal A cursor checked against the listing it is passed to: MISUSE for anything another listing or edit made. */
export function checkRecordListCursor(
  c: RecordListCursor,
  query: Hex,
  order: RecordListOrder,
): { last: bigint } {
  const n = (x: unknown) => typeof x === "number" && Number.isSafeInteger(x) && x >= 0;
  if (
    c === null ||
    typeof c !== "object" ||
    c.kind !== "efs.recordListCursor" ||
    c.v !== 1 ||
    c.query !== query
  )
    throw misuse("this cursor belongs to another listing");
  if (c.order !== order) throw misuse("this cursor continues a listing in its own order");
  if (
    !n(c.at) ||
    !n(c.count) ||
    c.at > c.count ||
    typeof c.last !== "string" ||
    !DECIMAL.test(c.last) ||
    BigInt(c.last) > MAX_U64 ||
    (c.coverage !== "complete" && c.coverage !== "partial")
  )
    throw misuse("this cursor was altered");
  return { last: BigInt(c.last) };
}

function checkLimit(limit: number | undefined): number {
  const l = limit ?? DEFAULT_LIMIT;
  if (!Number.isInteger(l) || l < 1 || l > RECORD_LIST_PAGE_MAX)
    throw misuse(`limit is 1 to ${RECORD_LIST_PAGE_MAX} (more rows by cursor)`);
  return l;
}
const checkWord = (x: unknown, what: string): Hex => {
  if (typeof x !== "string" || !HEX32.test(x)) throw misuse(`${what} is 32 bytes of hex`);
  return lower(x as Hex);
};

// ---- the readers

/**
 * Records of a Type whose typed reference in one slot is one record, by every author: "every record of Type R whose
 * slot 0 is the Topic T". A page of the index's reference list, newest first by default, each record checked against
 * the list's key (its Type, its first admission, its reference). ABSENT_PROVEN when the list is empty and the index
 * vouches for it; UNKNOWN when it can't (never "none"). Who published a record is not read here.
 *
 * MISUSE: `type` or `target` not 32 bytes of hex, `slot` outside 0 to 255, `limit` outside 1 to 65,535, or a cursor
 * from another listing or order.
 */
export function recordsReferencing(
  efs: Efs,
  q: ReferenceQuery,
  o: RecordListOpts = {},
): Promise<RecordListPage> {
  if (!q || typeof q !== "object") throw misuse("recordsReferencing takes { type, slot, target }");
  const type = checkWord(q.type, "type");
  const target = checkWord(q.target, "target");
  if (!Number.isInteger(q.slot) || q.slot < 0 || q.slot > 255)
    throw misuse("slot is 0 to 255 (the index key's uint8)");
  return readList(efs, { kind: "reference", type, slot: q.slot, target }, o);
}

/**
 * Every record of a Type, once each, by every author: a page of the index's unique-by-type list, newest first by
 * default, each record checked to be of the Type and first admitted at its entry. ABSENT_PROVEN when no record of the
 * Type exists and the index vouches for it; UNKNOWN when it can't. Who published a record is not read here.
 *
 * MISUSE: `type` not 32 bytes of hex, `limit` outside 1 to 65,535, or a cursor from another listing or order.
 */
export function recordsOfType(
  efs: Efs,
  type: Hex,
  o: RecordListOpts = {},
): Promise<RecordListPage> {
  return readList(efs, { kind: "type", type: checkWord(type, "type") }, o);
}

type Read =
  | {
      kind: "page";
      rows: RecordListRow[];
      finished: boolean;
      next?: RecordListCursor;
      coverage: RecordListCoverage;
      count: number;
      changed: boolean;
    }
  | { kind: "absent" }
  | { kind: "unknown"; reason: Reason };

async function readList(efs: Efs, list: RecordListOf, o: RecordListOpts): Promise<RecordListPage> {
  const d = efs.deployment;
  const limit = checkLimit(o.limit);
  const order = o.order ?? o.cursor?.order ?? "newest";
  if (order !== "newest" && order !== "oldest") throw misuse('order is "newest" or "oldest"');
  const query = recordListQuery(d.chainId, d.realmId, list);
  const c = o.cursor;
  const prior = c ? checkRecordListCursor(c, query, order) : undefined;
  const family = list.kind === "reference" ? d.index.referenceFamily : d.index.uniqueByTypeFamily;
  const indexAddr = d.index.address;
  const none: Evidence = { attempts: [], requests: 0 };
  const pin = await efs.at("latest", o);
  if (pin.status !== "VERIFIED")
    return {
      kind: "efs.recordList",
      status: "UNKNOWN",
      list,
      reason: pin.status === "UNKNOWN" ? pin.reason : reason("NOT_VERIFIED_DEPLOYMENT", "never"),
      evidence: pin.evidence ?? none,
    };
  const basis = pin.basis;
  if (!family || !indexAddr)
    return {
      kind: "efs.recordList",
      status: "UNKNOWN",
      list,
      reason: reason("UNSUPPORTED_PROFILE", "never", "the deployment keeps no such list"),
      basis,
      evidence: pin.evidence,
    };
  const ordinal = list.kind === "reference" ? list.slot : 0;
  const value = list.kind === "reference" ? list.target : (`0x${"0".repeat(64)}` as Hex);
  let requests = 0;
  const r = await onEndpoint<Read>(
    efs._internal.pool,
    async (raw: Session) => {
      const s: Session = {
        ...raw,
        // The pin guard's entry is not a read (chain/basis.ts readsIn): never counted.
        send: (rq) => {
          requests += readsIn(rq);
          return raw.send(rq);
        },
        request: (method, params) => {
          requests += 1;
          return raw.request(method, params);
        },
      };
      const at = basis.blockHash;
      // 1. The live index and the list's head (its coverage, length and newest entry).
      const [ixOut, headOut] = await callsAt(s, at, [
        callOf(d.ledger, ledgerAbi, "index", []),
        callOf(indexAddr, indexAbi, "postingHeadOf", [family, list.type, ordinal, value]),
      ]);
      const ix = decoded<Hex>(ledgerAbi, "index", ixOut);
      if (!ix.ok) return ix;
      if (lower(ix.value) !== lower(indexAddr))
        return {
          ok: false,
          retryElsewhere: true,
          reason: reason(
            "UNSUPPORTED_PROFILE",
            "never",
            "the live index is not the one the deployment names",
          ),
        };
      const head = decoded<[number, bigint, bigint, bigint, boolean]>(
        indexAbi,
        "postingHeadOf",
        headOut,
      );
      if (!head.ok) return head;
      const [covRaw, countRaw, , lastRaw, synthesized] = head.value;
      const cov = COVERAGE[Number(covRaw)];
      if (!cov || synthesized)
        return fault("postingHeadOf: a coverage or head this list can't have");
      if (cov === "UNKNOWN")
        return {
          ok: true,
          value: {
            kind: "unknown",
            reason: reason("UNSUPPORTED_PROFILE", "never", "the index does not keep this list"),
          },
        };
      const listed = Number(countRaw);
      if (!Number.isSafeInteger(listed)) return fault("postingHeadOf: a length past 2^53");
      if (c && listed < c.count)
        return fault("postingHeadOf: the list is shorter than at its origin");
      if (!c && listed === 0)
        return {
          ok: true,
          value:
            cov === "COMPLETE"
              ? { kind: "absent" }
              : {
                  kind: "unknown",
                  reason: reason(
                    "NOT_YET_DECIDABLE",
                    "transient",
                    "the list is empty but the index does not vouch for it (it is behind)",
                  ),
                },
        };
      const count = c ? c.count : listed;
      const coverage: RecordListCoverage = c
        ? c.coverage
        : cov === "COMPLETE"
          ? "complete"
          : "partial";
      const range = recordListRange(order, count, c ? c.at : order === "newest" ? count : 0, limit);
      const changed = listed !== count;
      if (range.n === 0)
        return {
          ok: true,
          value: { kind: "page", rows: [], finished: true, coverage, count, changed },
        };

      // 2. The entries (admission ordinals, oldest first), each slice at the same coverage as the head.
      const calls = sliceCalls(range.from, range.n);
      const slicesOut = await callsIn(
        s,
        at,
        calls.map(([from, n]) =>
          callOf(indexAddr, indexAbi, "postingSliceOf", [
            family,
            list.type,
            ordinal,
            value,
            from,
            n,
          ]),
        ),
      );
      const entries: bigint[] = [];
      for (const [i, out] of slicesOut.entries()) {
        const sl = decoded<[number, readonly bigint[], boolean]>(indexAbi, "postingSliceOf", out);
        if (!sl.ok) return sl;
        if (Number(sl.value[0]) !== Number(covRaw) || sl.value[2])
          return fault("postingSliceOf: a coverage other than the head's");
        if (sl.value[1].length !== (calls[i] as [number, number])[1])
          return fault("postingSliceOf (length)");
        entries.push(...sl.value[1].map((x) => BigInt(x)));
      }
      if (!strictlyIncreasing(entries)) return fault("postingSliceOf (entries out of order)");
      if (range.from + range.n === listed && entries[entries.length - 1] !== BigInt(lastRaw))
        return fault("postingSliceOf: the newest entry is not the head's");
      if (prior) {
        const beyond =
          order === "newest"
            ? (entries[entries.length - 1] as bigint) < prior.last
            : (entries[0] as bigint) > prior.last;
        if (!beyond) return fault("postingSliceOf: an entry an earlier page already returned");
      }

      // 3. Each entry's admission row: a PUBLISH, naming its record.
      const rowsOut = await callsIn(
        s,
        at,
        entries.map((a) =>
          callOf(d.readers.ledgerReads, ledgerReadsAbi, "admission", [d.ledger, a]),
        ),
      );
      const ids: Hex[] = [];
      for (const out of rowsOut) {
        const row = decoded<[number, { kind: number; a: Hex }]>(ledgerReadsAbi, "admission", out);
        if (!row.ok) return row;
        const [st, rr] = row.value;
        if (chainStatus(st) !== "PRESENT" || Number(rr.kind) !== PUBLISH || BigInt(rr.a) === 0n)
          return fault("admission: a list entry that is not a record's first publication");
        ids.push(lower(rr.a));
      }

      // 4. Each record's header (its Type and first admission), and, for a reference list, its reference word.
      const bound = d.limits.maxReadIds;
      const chunks: Hex[][] = [];
      for (let k = 0; k < ids.length; k += bound) chunks.push(ids.slice(k, k + bound));
      const outs = await callsIn(s, at, [
        ...chunks.map((part) =>
          callOf(d.readers.ledgerViews, ledgerViewsAbi, "records", [d.ledger, part]),
        ),
        ...(list.kind === "reference"
          ? ids.map((id) =>
              callOf(d.readers.ledgerReads, ledgerReadsAbi, "bodyWords", [
                d.ledger,
                id,
                list.slot,
                1,
              ]),
            )
          : []),
      ]);
      const occurrences: bigint[] = [];
      for (const [k, part] of chunks.entries()) {
        const h = decoded<
          [
            readonly number[],
            readonly { typeId: Hex; firstAdmission: bigint; occurrences: bigint }[],
          ]
        >(ledgerViewsAbi, "records", outs[k]);
        if (!h.ok) return h;
        const [sts, hs] = h.value;
        if (sts.length !== part.length || hs.length !== part.length)
          return fault("records (one header per id)");
        for (const [j, st] of sts.entries()) {
          const at_ = k * bound + j;
          const hd = hs[j] as { typeId: Hex; firstAdmission: bigint; occurrences: bigint };
          if (chainStatus(st) !== "PRESENT")
            return fault("records: a listed record the endpoint calls absent");
          if (lower(hd.typeId) !== lower(list.type))
            return fault("records: a listed record of another Type");
          if (BigInt(hd.firstAdmission) !== entries[at_])
            return fault("records: a listed record first admitted elsewhere");
          occurrences.push(BigInt(hd.occurrences));
        }
      }
      if (list.kind === "reference")
        for (const out of outs.slice(chunks.length)) {
          const w = decoded<[number, readonly Hex[]]>(ledgerReadsAbi, "bodyWords", out);
          if (!w.ok) return w;
          if (
            chainStatus(w.value[0]) !== "PRESENT" ||
            w.value[1].length !== 1 ||
            lower(w.value[1][0] as Hex) !== list.target
          )
            return fault("bodyWords: a listed record whose reference is another record");
        }

      const rows: RecordListRow[] = ids.map((id, k) => ({
        record: id as RecordId,
        admission: entries[k] as bigint,
        occurrences: occurrences[k] as bigint,
      }));
      if (order === "newest") rows.reverse();
      const lastRow = rows[rows.length - 1] as RecordListRow;
      return {
        ok: true,
        value: {
          kind: "page",
          rows,
          finished: range.finished,
          ...(range.finished
            ? {}
            : {
                next: {
                  kind: "efs.recordListCursor",
                  v: 1,
                  query,
                  order,
                  at: range.nextAt,
                  count,
                  last: String(lastRow.admission),
                  coverage,
                },
              }),
          coverage,
          count,
          changed,
        },
      };
    },
    o,
  );
  const evidence: Evidence = {
    attempts: [...pin.evidence.attempts, ...r.attempts],
    requests: pin.evidence.requests + requests,
  };
  if (!r.ok)
    return { kind: "efs.recordList", status: "UNKNOWN", list, reason: r.reason, basis, evidence };
  const v = r.value;
  if (v.kind === "absent")
    return { kind: "efs.recordList", status: "ABSENT_PROVEN", list, basis, evidence };
  if (v.kind === "unknown")
    return { kind: "efs.recordList", status: "UNKNOWN", list, reason: v.reason, basis, evidence };
  return {
    kind: "efs.recordList",
    status: "PRESENT",
    list,
    rows: v.rows,
    finished: v.finished,
    ...(v.next ? { next: v.next } : {}),
    coverage: v.coverage,
    count: v.count,
    changed: v.changed,
    basis,
    evidence,
  };
}

// ---- call helpers

const callOf = (
  to: Hex,
  abi: readonly unknown[],
  functionName: string,
  args: readonly unknown[],
): CallRequest => ({
  to: to as `0x${string}`,
  data: encodeFunctionData({ abi: abi as never, functionName, args } as never),
});
/** A reply that breaks the list's law: this endpoint's fault, so the read moves to the next one. */
const fault = (what: string): Step<never> => ({
  ok: false,
  retryElsewhere: true,
  reason: reason("RPC_ERROR", "transient", what),
});
function decoded<T>(
  abi: readonly unknown[],
  functionName: string,
  out: RpcOutcome | undefined,
): Step<T> {
  if (!out?.ok)
    return {
      ok: false,
      retryElsewhere: true,
      reason: out ? out.reason : reason("RPC_UNAVAILABLE", "transient"),
    };
  try {
    return {
      ok: true,
      value: decodeFunctionResult({
        abi: abi as never,
        functionName,
        data: out.result as Hex,
      } as never) as T,
    };
  } catch {
    return fault(`${functionName} did not decode`);
  }
}
/** callsAt in pieces of the endpoint's own batch size (as tags' callsIn), so a long page is never one request. */
async function callsIn(
  s: Session,
  blockHash: PinRef,
  calls: readonly CallRequest[],
): Promise<RpcOutcome[]> {
  const size = callsPerBatch(s); // one guarded batch each (chain/basis.ts)
  const out: RpcOutcome[] = [];
  for (let i = 0; i < calls.length; i += size)
    out.push(...(await callsAt(s, blockHash, calls.slice(i, i + size))));
  return out;
}
