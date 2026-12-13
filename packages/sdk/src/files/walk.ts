// SPDX-License-Identifier: MIT
// Walking a folder (v1 parity gap #2): every page of a listing, each its own listFolder read at a block no older than
// the page before it. walkFolder yields the pages; listFolderAll gathers their rows up to maxRows.
import type { Basis } from "../chain/pool.js";
import type { Efs } from "../client.js";
import { misuse, type Reason, reason } from "../core/errors.js";
import { clone } from "../core/platform.js";
import type { Evidence } from "./bytes.js";
import { snapshotCursor } from "./cursor-seal.js";
import {
  type FolderCoverage,
  type FolderCursor,
  type FolderPage,
  type FolderRow,
  type ListFolderOpts,
  listFolderPage,
  MAX_LIST_LIMIT,
  type ParentRef,
} from "./folders.js";

/**
 * The largest `maxRows` one listFolderAll call takes (more is MISUSE; the default is 1,000): a bound per call, not on
 * the listing; pass `next` to continue.
 */
export const MAX_FOLDER_ALL_ROWS = 10_000;
/** The most pages one listFolderAll reads, whatever they hold (an endpoint can serve empty pages without end). */
const MAX_PAGES = 1_000;

/** A PRESENT page whose `next` is the cursor it was read from: read on from it, the walk would never move. */
const repeatsCursor = (page: FolderPage, cursor: FolderCursor | undefined | null): boolean =>
  page.status === "PRESENT" &&
  page.next !== undefined &&
  cursor !== undefined &&
  cursor !== null &&
  // Only listFolder's own next selects sealed comparison. It checked the incoming Everyone seal;
  // the queue can advance while the listed-authors continuation stays "0x".
  (page.next.seal !== undefined
    ? page.next.seal === cursor.seal
    : page.next.continuation.toLowerCase() === cursor.continuation.toLowerCase());
const stuck = (): Reason =>
  reason(
    "RPC_ERROR",
    "transient",
    "a page's next is the cursor it was read from: the listing did not move on",
  );

/** listFolderAll's options: listFolder's, plus `maxRows`. */
export interface ListFolderAllOpts extends ListFolderOpts {
  /**
   * Stop once this many rows are gathered (default 1,000, at most MAX_FOLDER_ALL_ROWS; never more rows than this): a
   * bound per call, not on the listing; pass `next` to continue.
   */
  maxRows?: number;
}

/** What listFolderAll read: PRESENT with every page's rows, or the first page's own status when it wasn't PRESENT. */
export type FolderAll =
  | {
      kind: "efs.folderAll";
      status: "PRESENT";
      /** The listed folder or home, with its owner, as the first page read it. */
      folder: ParentRef;
      /** Every page's rows, in listing order. */
      rows: readonly FolderRow[];
      /** Summed over the pages. */
      skipped: { hidden: number; filtered: number };
      /**
       * COMPLETE only when the whole listing fit on one page scanned from its start (INDEX_PARTIAL when that page said
       * so). Read to the end over several pages (or from a `cursor`), it is PARTIAL "RESUMED" with no `next`: a page
       * reached from a cursor never proves the whole listing (the chain's law), so a multi-page listing is never
       * COMPLETE; UNKNOWN when a page said so. Stopped early (maxRows, the page bound, or a page that failed):
       * PARTIAL "MORE_PAGES" with `next`, even if a page read before said UNKNOWN. A later page whose cursor went
       * stale: UNKNOWN with that reason and no `next` (list again from the start). "Every page was read" is exactly
       * "no `next` and no `reason`".
       */
      coverage: FolderCoverage;
      /** Where to carry on (pass it as `cursor`): present exactly when pages are left unread. */
      next?: FolderCursor;
      /** How many PRESENT pages were gathered (a page that failed, or was dropped, is not counted). */
      pages: number;
      /**
       * Why a later page could not be read, when that is what stopped it: retry from `next`, or, with retry
       * "after-replan" (its cursor went stale) and no `next`, list again from the start.
       */
      reason?: Reason;
      /** The last page's basis: every page was read at this block or an earlier one, none older than the one before. */
      basis: Basis;
      /** Every page's evidence. */
      evidence: Evidence;
    }
  | {
      kind: "efs.folderAll";
      /**
       * The first page was not PRESENT: its own status and reason (ABSENT_PROVEN is never "an empty folder"). Or it
       * came back with the caller's own `cursor` as its `next`: UNKNOWN, RPC_ERROR transient (retry from that cursor).
       */
      status: "ABSENT_PROVEN" | "UNKNOWN" | "INVALID";
      folder: ParentRef;
      reason: Reason;
      basis?: Basis;
      evidence: Evidence;
    };

/**
 * Every page of a folder's listing under a Lens, in order: the first from `o.cursor` (or the start), then each page's
 * `next`. Each page is its own listFolder read, at a block no older than the page before (`atLeast`). It stops after
 * a page with no `next`, or after yielding a page that is not PRESENT. A page whose `next` is the cursor it was read
 * from is yielded as UNKNOWN in its place (RPC_ERROR, transient: retry from that cursor), never read again without
 * end. Unbounded otherwise: stop iterating to stop reading.
 *
 * A multi-page listing is never COMPLETE: pages after the first are reached from a cursor, which never proves the
 * whole listing. The last page has no `next`: that, not COMPLETE, is "every page was read".
 */
export async function* walkFolder(
  efs: Efs,
  folder: ParentRef,
  o: ListFolderOpts = {},
): AsyncGenerator<FolderPage, void, undefined> {
  const { cursor: supplied, ...read } = o;
  let cursor = snapshotCursor(supplied);
  for (;;) {
    const page = await listFolderPage(efs, folder, read, cursor);
    if (page.status === "PRESENT" && repeatsCursor(page, cursor)) {
      yield {
        kind: "efs.folderPage",
        status: "UNKNOWN",
        folder: page.folder,
        reason: stuck(),
        basis: page.basis,
        evidence: page.evidence,
      };
      return;
    }
    if (page.status !== "PRESENT" || !page.next) {
      yield page;
      return;
    }
    // Yielding gives the caller the whole page, including its nested progress and basis.
    cursor = clone(page.next);
    read.atLeast = { blockNumber: page.basis.blockNumber };
    yield page;
  }
}

/**
 * A folder's listing gathered over as many pages as it takes, up to `maxRows` rows (default 1,000; the last page is
 * asked for no more rows than are left, so never more than maxRows) and 1,000 pages. The pages are walkFolder's. A
 * `limit` outside 1 to 64 or a `maxRows` outside 1 to MAX_FOLDER_ALL_ROWS is MISUSE, before anything is read.
 *
 * COMPLETE only when the listing fit on one page scanned from its start. Read to the end over several pages, it is
 * PARTIAL "RESUMED" with no `next` (a multi-page listing is never COMPLETE: the chain's law that a resumed page never
 * proves the whole listing). Stopped at maxRows, at the page bound, or by a later page that failed: PARTIAL
 * "MORE_PAGES" with `next`, and `reason` when a page failed; pass `next` as `cursor` to carry on. A page whose `next`
 * is the cursor it was read from is dropped and stops the walk the same way (RPC_ERROR, transient). A later page whose
 * cursor went stale (BASIS_STALE, after-replan) is UNKNOWN with that reason and no `next`: no cursor would ever read
 * on, so list again from the start. So "every page was read" is "no `next` and no `reason`". A first page that is not
 * PRESENT is the answer, with its own status; a first page that repeats the caller's `cursor` is UNKNOWN.
 */
export async function listFolderAll(
  efs: Efs,
  folder: ParentRef,
  o: ListFolderAllOpts = {},
): Promise<FolderAll> {
  const { maxRows: max = 1_000, cursor: supplied, ...list } = o;
  if (!Number.isInteger(max) || max < 1 || max > MAX_FOLDER_ALL_ROWS)
    throw misuse(`maxRows is a whole number from 1 to ${MAX_FOLDER_ALL_ROWS}`);
  const perPage = list.limit ?? 50;
  if (!Number.isInteger(perPage) || perPage < 1 || perPage > MAX_LIST_LIMIT)
    throw misuse(`limit is a whole number from 1 to ${MAX_LIST_LIMIT}`);
  const rows: FolderRow[] = [];
  const skipped = { hidden: 0, filtered: 0 };
  const attempts: Evidence["attempts"][number][] = [];
  let requests = 0;
  const coverages: FolderCoverage[] = [];
  let cursor = snapshotCursor(supplied);
  let first: Extract<FolderPage, { status: "PRESENT" }> | undefined;
  let last: Extract<FolderPage, { status: "PRESENT" }> | undefined;
  let failed: Reason | undefined;
  for (let pages = 0; pages < MAX_PAGES && rows.length < max; pages++) {
    list.limit = Math.min(perPage, max - rows.length);
    const page = await listFolderPage(efs, folder, list, cursor);
    attempts.push(...page.evidence.attempts);
    requests += page.evidence.requests;
    if (page.status !== "PRESENT") {
      if (!first)
        return {
          kind: "efs.folderAll",
          status: page.status,
          folder: page.folder,
          reason: page.reason,
          ...(page.basis ? { basis: page.basis } : {}),
          evidence: { attempts, requests },
        };
      failed = page.reason;
      break;
    }
    // Its rows are read again from `cursor` once an endpoint moves on: keeping them now would repeat them.
    if (repeatsCursor(page, cursor)) {
      // On the first page (the caller's own cursor) nothing was gathered: UNKNOWN, retry from that cursor.
      if (!first)
        return {
          kind: "efs.folderAll",
          status: "UNKNOWN",
          folder: page.folder,
          reason: stuck(),
          basis: page.basis,
          evidence: { attempts, requests },
        };
      failed = stuck();
      break;
    }
    first ??= page;
    last = page;
    rows.push(...page.rows);
    skipped.hidden += page.skipped.hidden;
    skipped.filtered += page.skipped.filtered;
    coverages.push(page.coverage);
    cursor = page.next;
    if (!cursor) break;
    list.atLeast = { blockNumber: page.basis.blockNumber };
  }
  // The loop ran at least once and its first page was PRESENT.
  const one = first as NonNullable<typeof first>;
  const end = last as NonNullable<typeof last>;
  // A cursor gone stale reads nothing, however often it is tried: no `next`, list again from the start.
  const dead = failed?.retry === "after-replan";
  if (dead) cursor = undefined;
  // INDEX_PARTIAL only ends a scan from the start with no `next` (folders.ts): a page of a longer listing never says it.
  const coverage: FolderCoverage =
    dead && failed
      ? { state: "UNKNOWN", reason: failed }
      : cursor
        ? { state: "PARTIAL", why: "MORE_PAGES" }
        : coverages.length === 1
          ? (coverages[0] as FolderCoverage)
          : (coverages.find((c) => c.state === "UNKNOWN") ?? { state: "PARTIAL", why: "RESUMED" });
  return {
    kind: "efs.folderAll",
    status: "PRESENT",
    folder: one.folder,
    rows,
    skipped,
    coverage,
    ...(cursor ? { next: cursor } : {}),
    pages: coverages.length,
    ...(failed ? { reason: failed } : {}),
    basis: end.basis,
    evidence: { attempts, requests },
  };
}
