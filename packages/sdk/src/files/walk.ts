// SPDX-License-Identifier: MIT
// Walking a folder (v1 parity gap #2): every page of a listing, each its own listFolder read at a block no older than
// the page before it. walkFolder yields the pages; listFolderAll gathers their rows up to maxRows.
import type { Basis } from "../chain/pool.js";
import type { Efs } from "../client.js";
import { misuse, type Reason } from "../core/errors.js";
import type { Evidence } from "./bytes.js";
import {
  type FolderCoverage,
  type FolderCursor,
  type FolderPage,
  type FolderRow,
  type ListFolderOpts,
  listFolder,
  type ParentRef,
} from "./folders.js";

/**
 * The most rows one listFolderAll call gathers (`maxRows`; default 1,000): a bound per call, not on the listing; pass
 * `next` to continue.
 */
export const MAX_FOLDER_ALL_ROWS = 10_000;
/** The most pages one listFolderAll reads, whatever they hold (an endpoint can serve empty pages without end). */
const MAX_PAGES = 1_000;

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
       * COMPLETE only when the whole listing fit on one page scanned from its start. Read to the end over several
       * pages (or from a `cursor`), it is PARTIAL "RESUMED" with no `next`: a page reached from a cursor never proves
       * the whole listing (the chain's law), so a multi-page listing is never COMPLETE. INDEX_PARTIAL or UNKNOWN when
       * a page said so. Stopped early (maxRows, the page bound, or a page that failed): PARTIAL "MORE_PAGES" with
       * `next`. "Every page was read" is exactly "no `next`".
       */
      coverage: FolderCoverage;
      /** Where to carry on (pass it as `cursor`): present exactly when pages are left unread. */
      next?: FolderCursor;
      /** How many pages were read. */
      pages: number;
      /** Why a later page could not be read, when that is what stopped it (retry from `next`). */
      reason?: Reason;
      /** The last page's basis: every page was read at this block or an earlier one, none older than the one before. */
      basis: Basis;
      /** Every page's evidence. */
      evidence: Evidence;
    }
  | {
      kind: "efs.folderAll";
      /** The first page was not PRESENT: its own status and reason (ABSENT_PROVEN is never "an empty folder"). */
      status: "ABSENT_PROVEN" | "UNKNOWN" | "INVALID";
      folder: ParentRef;
      reason: Reason;
      basis?: Basis;
      evidence: Evidence;
    };

/**
 * Every page of a folder's listing under a Lens, in order: the first from `o.cursor` (or the start), then each page's
 * `next`. Each page is its own listFolder read, at a block no older than the page before (`atLeast`). It stops after
 * a page with no `next`, or after yielding a page that is not PRESENT. Unbounded: stop iterating to stop reading.
 *
 * A multi-page listing is never COMPLETE: pages after the first are reached from a cursor, which never proves the
 * whole listing. The last page has no `next`: that, not COMPLETE, is "every page was read".
 */
export async function* walkFolder(
  efs: Efs,
  folder: ParentRef,
  o: ListFolderOpts = {},
): AsyncGenerator<FolderPage, void, undefined> {
  let cursor = o.cursor;
  let atLeast = o.atLeast;
  for (;;) {
    const page = await listFolder(efs, folder, {
      ...o,
      ...(cursor ? { cursor } : {}),
      ...(atLeast ? { atLeast } : {}),
    });
    yield page;
    if (page.status !== "PRESENT" || !page.next) return;
    cursor = page.next;
    atLeast = { blockNumber: page.basis.blockNumber };
  }
}

/**
 * A folder's listing gathered over as many pages as it takes, up to `maxRows` rows (default 1,000; the last page is
 * asked for no more rows than are left, so never more than maxRows) and 1,000 pages. The pages are walkFolder's.
 *
 * COMPLETE only when the listing fit on one page scanned from its start. Read to the end over several pages, it is
 * PARTIAL "RESUMED" with no `next` (a multi-page listing is never COMPLETE: the chain's law that a resumed page never
 * proves the whole listing). Stopped at maxRows, at the page bound, or by a later page that failed: PARTIAL
 * "MORE_PAGES" with `next`, and `reason` when a page failed; pass `next` as `cursor` to carry on. So "every page was
 * read" is "no `next`". A first page that is not PRESENT is the answer, with its own status.
 */
export async function listFolderAll(
  efs: Efs,
  folder: ParentRef,
  o: ListFolderAllOpts = {},
): Promise<FolderAll> {
  const { maxRows: max = 1_000, ...list } = o;
  if (!Number.isInteger(max) || max < 1 || max > MAX_FOLDER_ALL_ROWS)
    throw misuse(`maxRows is a whole number from 1 to ${MAX_FOLDER_ALL_ROWS}`);
  const perPage = list.limit ?? 50;
  const rows: FolderRow[] = [];
  const skipped = { hidden: 0, filtered: 0 };
  const attempts: Evidence["attempts"][number][] = [];
  let requests = 0;
  const coverages: FolderCoverage[] = [];
  let cursor = list.cursor;
  let atLeast = list.atLeast;
  let first: Extract<FolderPage, { status: "PRESENT" }> | undefined;
  let last: Extract<FolderPage, { status: "PRESENT" }> | undefined;
  let failed: Reason | undefined;
  for (let pages = 0; pages < MAX_PAGES && rows.length < max; pages++) {
    const page = await listFolder(efs, folder, {
      ...list,
      limit: Math.min(perPage, max - rows.length),
      ...(cursor ? { cursor } : {}),
      ...(atLeast ? { atLeast } : {}),
    });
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
    first ??= page;
    last = page;
    rows.push(...page.rows);
    skipped.hidden += page.skipped.hidden;
    skipped.filtered += page.skipped.filtered;
    coverages.push(page.coverage);
    cursor = page.next;
    if (!cursor) break;
    atLeast = { blockNumber: page.basis.blockNumber };
  }
  // The loop ran at least once and its first page was PRESENT.
  const one = first as NonNullable<typeof first>;
  const end = last as NonNullable<typeof last>;
  const coverage: FolderCoverage = cursor
    ? { state: "PARTIAL", why: "MORE_PAGES" }
    : coverages.length === 1
      ? (coverages[0] as FolderCoverage)
      : (coverages.find((c) => c.state === "UNKNOWN") ??
        coverages.find((c) => c.state === "PARTIAL" && c.why === "INDEX_PARTIAL") ?? {
          state: "PARTIAL",
          why: "RESUMED",
        });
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
