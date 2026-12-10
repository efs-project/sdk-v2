// SPDX-License-Identifier: MIT
// subFolders: the sub-folders of a place under a Lens (contracts docs/design/folder-marks.md, cb35766).
//   A sub-folder shows in its parent when a Lens author marks it there: a statement of its own purpose (SUBFOLDER),
//   subject the parent place, role and target the child place. The first Lens author with a yes or a "not this"
//   decides (an earlier author's "not this" hides it), as for tags.
// One reader, one paging law, a `group` per row:
//   1. "marked": the positions the Lens decides yes (positionsAt over the author lists), each checked as a child of
//      the parent by id (nothing on the chain judges a mark: a row that is not a child is skipped and counted, never
//      an error) and named by its own word;
//   2. then, below a place (never at the root, whose only list of children is every word ever used), the place's
//      registered children the Lens does not show: "hidden" (an earlier Lens author says "not this") or "unmarked".
//      They are classified as of the marked listing's origin, so the two parts are one snapshot: a child shown in
//      part 1 is never repeated in part 2, and a mark made after the origin shows on the next read.
// Counts (`inside`, marked rows): the deciding author's own live entries in the child, read per row in the same
// batch: named entries, tags and sub-folder marks (TopicLookupReader.entryCount, `live`). A count that is not PRESENT
// and COMPLETE is unknown, never zero. `empty` says whether that author has data inside (tags count; one switch).
import { bytesToHex, keccak256 } from "viem";
import type { CallRequest } from "../chain/basis.js";
import { type Basis, onEndpoint, type Session, type Step } from "../chain/pool.js";
import { type Efs, type LensInput, lensArg } from "../client.js";
import { type CallOpts, misuse, type Reason, reason } from "../core/errors.js";
import { type Hex, hexToBytes, lower, type PrincipalId, uniquePrincipals } from "../core/hex.js";
import { utf8Encode } from "../core/platform.js";
import { type Ctx, EMPTY_BASIS, type Evidence } from "../files/bytes.js";
import { ledgerReadsAbi, lensReaderAbi, topicLookupReaderAbi } from "../generated/abis.js";
import { FILES, PURPOSES } from "../generated/constants.js";
import type { FoldStep } from "../names/links.js";
import { decodeScalars } from "../names/name.js";
import { chainStatus } from "../protocol/status.js";
import { callsIn } from "./filenames.js";
import { callOf, decoded } from "./plan.js";
import { type PositionsCoverage, type PositionsCursor, positionsAt } from "./positions.js";
import { placeId, type TopicPlace, topicChildren } from "./read.js";
import { checkWord, childId, type TopicId, topicTypesOf, wordPageId } from "./topics.js";

// ---- the statement (folder-marks.md §1–§3; test/vectors/folder-marks.json). Named here once.

/** The sub-folder purpose's word: the working word, which James confirms. Its id is keccak256 of the word. */
export const SUBFOLDER_WORD = "efs/purpose/subfolder/1";
/** The purpose of a sub-folder mark: `BIND(SUBFOLDER, parent place, role = child place → child place)`. */
export const SUBFOLDER: Hex = keccak256(utf8Encode(SUBFOLDER_WORD));
/** The root's name: `/`, the place above every one-word path. Its id is keccak256 of the name: no record leads to it. */
export const ROOT_PLACE_WORD = "efs/place/root/1";
/** The root's id: a constant, the same on every chain, never registered; the parent of every top-level place. */
export const ROOT_PLACE: Hex = keccak256(utf8Encode(ROOT_PLACE_WORD));
/** Bit 0 of a mark's number: made on purpose (New folder); clear, added by the walk on save. Other bits reserved. */
export const PINNED_BIT = 1;
/**
 * Whether a tag at a place counts as data inside it (PM ruling 2026-12-10, reversible by James: it does). The one
 * switch: `empty` here and, later, the walk and the cascade read it.
 */
export const TAGS_ARE_DATA_INSIDE = true;

/** A parent: the root, or a place by its words or id. A home has no sub-folders. */
export type SubfolderParent = { kind: "root" } | TopicPlace;
export type SubfolderGroup = "marked" | "hidden" | "unmarked";
const GROUPS: readonly SubfolderGroup[] = ["marked", "hidden", "unmarked"];

export interface SubfolderRow {
  group: SubfolderGroup;
  /** The child place, checked as the parent's child by id. */
  place: TopicId;
  /** The child's own word (read from its records and checked against its id). */
  word: string;
  /**
   * marked: the Lens author who shows it, with their index and number (`pinned`: bit 0, made on purpose). hidden: the
   * Lens author whose "not this" hides it (number below 0). unmarked: none.
   */
  author?: PrincipalId;
  lensIndex?: number;
  number?: number;
  pinned?: boolean;
  /**
   * marked, with `counts` (the default): the deciding author's own live entries in the child. null when any count is
   * not PRESENT and COMPLETE (unknown, never zero).
   */
  inside?: { entries: bigint; tags: bigint; folders: bigint } | null;
  /** marked, with counts: true when the deciding author has no data inside (tags count); null when unknown. */
  empty?: boolean | null;
}

/** Continues a listing. Plain data; valid only for the same chain, deployment, parent, Lens and groups. */
export interface SubfoldersCursor {
  v: 1;
  query: Hex;
  /** Part 1 (the marked listing) carries its own cursor; part 2 carries the origin and the children cursor. */
  part: 1 | 2;
  marked?: PositionsCursor;
  /** The marked listing's origin admission (part 2), a decimal string. */
  origin?: string;
  children?: { v: 1; query: Hex; next: Hex };
}

export interface SubfoldersOpts extends CallOpts {
  lens?: LensInput;
  /** Which groups to return (default all three). Part 1 always runs: it is the snapshot part 2 is read against. */
  groups?: readonly SubfolderGroup[];
  /** Rows wanted on this page (default 50; part 2 reads at most 64 children a page). */
  rows?: number;
  /** Read `inside` and `empty` for marked rows (default true; three counts a row, in the row's own batch). */
  counts?: boolean;
  cursor?: SubfoldersCursor;
  /** Folds each word of a parent given by words (default the SDK's word fold). */
  fold?: FoldStep;
}

export type SubfoldersPage =
  | {
      kind: "efs.subfoldersPage";
      status: "PRESENT";
      parent: Hex;
      rows: readonly SubfolderRow[];
      /** True only when every part asked for has ended. A short or empty page is not the end. */
      finished: boolean;
      next?: SubfoldersCursor;
      /** Which part this page read: 1 the marked listing, 2 the place's other children. */
      part: 1 | 2;
      /**
       * Part 1's coverage on the page that ended it (positionsAt's: COMPLETE when the index vouches for every Lens
       * author's list); PARTIAL MORE_PAGES before; on part 2 pages, none.
       */
      coverage?: PositionsCoverage;
      /** Groups not listed here, and why: at the root there is no list of its children (every word ever used). */
      notListed?: { groups: readonly SubfolderGroup[]; why: "NO_CHILD_LIST_AT_ROOT" };
      /** Marks that are not a sub-folder (not a child of this parent by id, or a target that is not the child). */
      skipped: { notAChild: number };
      basis: Basis;
      evidence: Evidence;
    }
  | {
      kind: "efs.subfoldersPage";
      status: "UNKNOWN";
      parent: Hex;
      reason: Reason;
      basis?: Basis;
      evidence: Evidence;
    };

const isWordHex = (h: unknown): h is Hex => typeof h === "string" && /^0x[0-9a-fA-F]{64}$/.test(h);
const decodeWord = (b: Uint8Array): string | null =>
  checkWord(b).ok ? (decodeScalars(b)?.text ?? null) : null;
const fault = (why: string): Step<never> => ({
  ok: false,
  retryElsewhere: true,
  reason: reason("RPC_ERROR", "transient", why),
});

/** The parent's id, and whether it is the root. */
function parentOf(efs: Efs, p: SubfolderParent, fold?: FoldStep): { id: Hex; root: boolean } {
  if (!p)
    throw misuse('subFolders takes a parent: { kind: "root" }, words or { kind: "topic", id }');
  if (!Array.isArray(p) && (p as { kind?: string }).kind === "root")
    return { id: lower(ROOT_PLACE), root: true };
  if (Array.isArray(p) && p.length === 0) return { id: lower(ROOT_PLACE), root: true };
  if (!Array.isArray(p) && (p as { kind?: string }).kind === "topic") {
    const id = (p as { id: Hex }).id;
    if (!isWordHex(id)) throw misuse("a topic id is 32 bytes of hex");
    if (lower(id) === lower(ROOT_PLACE)) return { id: lower(ROOT_PLACE), root: true };
  }
  const { id, topic } = placeId(efs, p as TopicPlace, fold);
  if (!topic) throw misuse("a home has no sub-folders");
  return { id: lower(id), root: false };
}

/** @internal The listing's identity: its chain and Realm, parent, Lens and groups. */
export const subfoldersQuery = (
  efs: Efs,
  parent: Hex,
  principals: readonly Hex[],
  groups: readonly SubfolderGroup[],
): Hex =>
  keccak256(
    utf8Encode(
      JSON.stringify([
        "efs-sdk/subfolders-cursor/1",
        efs.deployment.chainId,
        efs.deployment.realmId,
        lower(parent),
        principals,
        [...groups].sort(),
      ]),
    ),
  );

type Marked = {
  role: Hex;
  target: Hex;
  author: PrincipalId;
  lensIndex: number;
  number: number;
};

/**
 * @internal Each marked row checked as a child of `parent` by id and named, with its counts: at the block `at`, on
 * one endpoint. A row whose role is no record, or whose records do not make it (parent, its word), is not a child.
 */
async function decorate(
  ctx: Ctx,
  s: Session,
  at: Hex,
  parent: Hex,
  root: boolean,
  rows: readonly Marked[],
  counts: boolean,
): Promise<Step<{ rows: SubfolderRow[]; notAChild: number }>> {
  const d = ctx.efs.deployment;
  const t = topicTypesOf(d);
  const slice = (id: Hex, n: number): CallRequest =>
    callOf(d.readers.ledgerReads, ledgerReadsAbi, "bodySlice", [d.ledger, id, 0, n]);
  const body = (x: Parameters<typeof decoded>[2]): Step<Uint8Array | null> => {
    const b = decoded<[number, Hex]>(ledgerReadsAbi, "bodySlice", x);
    if (!b.ok) return b;
    const st = chainStatus(b.value[0]);
    if (st === "ABSENT_PROVEN") return { ok: true, value: null };
    if (st !== "PRESENT") return fault(`a record read answered ${st}`);
    return { ok: true, value: hexToBytes(b.value[1]) };
  };
  // A mark whose target is not its role is not a sub-folder (folder-marks.md §5.2). (A target that is not a record
  // is a role that is not one either, and the child check below refuses it.)
  const candidates = rows.filter((r) => lower(r.target) === lower(r.role));
  let notAChild = rows.length - candidates.length;
  // 1. The role's own record: at the root its word page (the word), elsewhere its path record (parent, page).
  ctx.requests += candidates.length;
  const first = await callsIn(
    s,
    at,
    candidates.map((r) => slice(r.role, root ? 255 : 64)),
  );
  const words = new Map<Hex, string>();
  const pages: { r: Marked; page: Hex }[] = [];
  for (const [i, r] of candidates.entries()) {
    const b = body(first[i]);
    if (!b.ok) return b;
    if (b.value === null) continue;
    if (root) {
      const w = decodeWord(b.value);
      if (w !== null && wordPageId(t, w) === lower(r.role)) words.set(lower(r.role), w);
    } else if (b.value.length === 64)
      // A path record's body is (parent, page): the role recomputed from (this parent, the page's word) below proves
      // the Type, the parent and the word at once.
      pages.push({ r, page: lower(bytesToHex(b.value.subarray(32, 64))) });
  }
  // 2. Below the root: each page's word, and the role recomputed from (parent, word).
  if (pages.length > 0) {
    ctx.requests += pages.length;
    const second = await callsIn(
      s,
      at,
      pages.map((x) => slice(x.page, 255)),
    );
    for (const [i, x] of pages.entries()) {
      const b = body(second[i]);
      if (!b.ok) return b;
      const w = b.value === null ? null : decodeWord(b.value);
      if (w !== null && childId(t, parent, w) === lower(x.r.role)) words.set(lower(x.r.role), w);
    }
  }
  const children = candidates.filter((r) => words.has(lower(r.role)));
  notAChild += candidates.length - children.length;
  // 3. Counts: the deciding author's live named entries, tags and marks in the child.
  const lookup = d.readers.topicLookup;
  const inside = new Map<Hex, SubfolderRow["inside"]>();
  if (counts && lookup && children.length > 0) {
    const purposes = [PURPOSES.folder, PURPOSES.tag, SUBFOLDER] as const;
    const calls = children.flatMap((r) =>
      purposes.map((p) =>
        callOf(lookup, topicLookupReaderAbi, "entryCount", [
          r.author,
          p,
          r.role,
          false,
          EMPTY_BASIS,
        ]),
      ),
    );
    ctx.requests += calls.length;
    const out = await callsIn(s, at, calls);
    for (const [i, r] of children.entries()) {
      const live: bigint[] = [];
      for (let k = 0; k < 3; k++) {
        const c = decoded<[{ status: number }, number, bigint, bigint]>(
          topicLookupReaderAbi,
          "entryCount",
          out[3 * i + k],
        );
        if (!c.ok) return c;
        const [q, cov, count, n] = c.value;
        const st = chainStatus(Number(q.status));
        if (st === "PRESENT" && BigInt(n) > BigInt(count))
          return fault("a count with more live entries than entries");
        // Only a PRESENT, COMPLETE count is a number (folder-marks.md §7.1); anything else is unknown.
        live.push(st === "PRESENT" && Number(cov) === 3 ? BigInt(n) : -1n);
      }
      inside.set(
        lower(r.role),
        live.some((x) => x < 0n)
          ? null
          : { entries: live[0] as bigint, tags: live[1] as bigint, folders: live[2] as bigint },
      );
    }
  }
  return {
    ok: true,
    value: {
      notAChild,
      rows: children.map((r) => {
        const row: SubfolderRow = {
          group: "marked",
          place: lower(r.role) as TopicId,
          word: words.get(lower(r.role)) as string,
          author: r.author,
          lensIndex: r.lensIndex,
          number: r.number,
          pinned: (r.number & PINNED_BIT) === PINNED_BIT,
        };
        if (counts && lookup) {
          const c = inside.get(lower(r.role)) ?? null;
          row.inside = c;
          row.empty =
            c === null ? null : c.entries + c.folders + (TAGS_ARE_DATA_INSIDE ? c.tags : 0n) === 0n;
        }
        return row;
      }),
    },
  };
}

/**
 * A page of the sub-folders of `parent` under a Lens: marked rows first (part 1), then, below a place, the other
 * registered children (part 2: hidden or unmarked). A short or empty page with `finished: false` means "read on".
 */
export async function subFolders(
  efs: Efs,
  parent: SubfolderParent,
  o: SubfoldersOpts = {},
): Promise<SubfoldersPage> {
  const { id, root } = parentOf(efs, parent, o.fold);
  const groups = o.groups ?? GROUPS;
  if (
    !Array.isArray(groups) ||
    groups.length === 0 ||
    groups.some((g) => !GROUPS.includes(g)) ||
    new Set(groups).size !== groups.length
  )
    throw misuse('groups are some of "marked", "hidden" and "unmarked", each once');
  const rows = o.rows ?? 50;
  if (!Number.isSafeInteger(rows) || rows < 1) throw misuse("rows is a whole number of at least 1");
  const counts = o.counts ?? true;
  const principals = uniquePrincipals(lensArg(efs, o.lens).principals).map(lower);
  const query = subfoldersQuery(efs, id, principals, groups);
  const c = o.cursor;
  if (c && (c.v !== 1 || c.query !== query))
    throw misuse("this cursor belongs to another listing (chain, parent, Lens or groups)");
  if (c && c.part !== 1 && c.part !== 2) throw misuse("this cursor was altered");
  const others = groups.filter((g) => g !== "marked");
  // At the root there is no list of children (every word ever used is a page): part 2 is not read there.
  const part2 = !root && others.length > 0;
  const notListed =
    root && others.length > 0 ? { groups: others, why: "NO_CHILD_LIST_AT_ROOT" as const } : {};
  const part = c?.part ?? 1;
  const { lens: _l, groups: _g, rows: _r, counts: _c, cursor: _x, fold: _f, ...call } = o;
  return part === 1
    ? markedPage(efs, {
        id,
        root,
        groups,
        rows,
        counts,
        principals,
        query,
        part2,
        notListed,
        o,
        call,
      })
    : otherPage(efs, { id, groups, rows, principals, query, o, call, c: c as SubfoldersCursor });
}

type Common = {
  id: Hex;
  groups: readonly SubfolderGroup[];
  rows: number;
  principals: Hex[];
  query: Hex;
  o: SubfoldersOpts;
  /** The call options alone (endpoint and abort), never the listing's own. */
  call: CallOpts;
};

async function markedPage(
  efs: Efs,
  a: Common & {
    root: boolean;
    counts: boolean;
    part2: boolean;
    notListed: { groups?: readonly SubfolderGroup[]; why?: "NO_CHILD_LIST_AT_ROOT" };
  },
): Promise<SubfoldersPage> {
  const page = await positionsAt(
    efs,
    { purpose: SUBFOLDER, subject: a.id },
    {
      ...a.call,
      lens: { principals: a.principals as PrincipalId[] },
      policy: "mask",
      rows: a.rows,
      ...(a.o.cursor?.marked ? { cursor: a.o.cursor.marked } : {}),
    },
  );
  if (page.status !== "PRESENT")
    return {
      kind: "efs.subfoldersPage",
      status: "UNKNOWN",
      parent: a.id,
      reason: page.reason,
      ...(page.basis ? { basis: page.basis } : {}),
      evidence: page.evidence,
    };
  const ctx: Ctx = { efs, requests: 0 };
  const marked: Marked[] = page.rows.map((r) => ({
    role: r.role,
    target: r.target,
    author: r.author,
    lensIndex: r.lensIndex,
    number: r.number,
  }));
  // Rows of part 1 are decorated only when they are returned.
  const want = a.groups.includes("marked");
  const d = await onEndpoint(
    efs._internal.pool,
    (s) =>
      decorate(ctx, s, page.basis.blockHash, a.id, a.root, want ? marked : [], want && a.counts),
    a.call,
  );
  const evidence: Evidence = {
    attempts: [...page.evidence.attempts, ...d.attempts],
    requests: page.evidence.requests + ctx.requests,
  };
  if (!d.ok)
    return {
      kind: "efs.subfoldersPage",
      status: "UNKNOWN",
      parent: a.id,
      reason: d.reason,
      basis: page.basis,
      evidence,
    };
  const next: SubfoldersCursor | undefined = !page.finished
    ? { v: 1, query: a.query, part: 1, marked: page.next as PositionsCursor }
    : a.part2
      ? { v: 1, query: a.query, part: 2, origin: page.origin.toString() }
      : undefined;
  return {
    kind: "efs.subfoldersPage",
    status: "PRESENT",
    parent: a.id,
    rows: want ? d.value.rows : [],
    finished: next === undefined,
    ...(next ? { next } : {}),
    part: 1,
    coverage: page.coverage,
    ...(a.notListed.groups ? { notListed: a.notListed as never } : {}),
    skipped: { notAChild: d.value.notAChild },
    basis: page.basis,
    evidence,
  };
}

async function otherPage(efs: Efs, a: Common & { c: SubfoldersCursor }): Promise<SubfoldersPage> {
  const origin = /^(0|[1-9][0-9]{0,19})$/.test(a.c.origin ?? "")
    ? BigInt(a.c.origin as string)
    : -1n;
  if (origin < 0n || a.c.marked !== undefined) throw misuse("this cursor was altered");
  const page = await topicChildren(
    efs,
    { kind: "topic", id: a.id },
    {
      ...a.call,
      ...(a.o.fold ? { fold: a.o.fold } : {}),
      limit: Math.min(a.rows, 64),
      ...(a.c.children ? { cursor: a.c.children } : {}),
    },
  );
  const unknown = (why: Reason, basis?: Basis, evidence?: Evidence): SubfoldersPage => ({
    kind: "efs.subfoldersPage",
    status: "UNKNOWN",
    parent: a.id,
    reason: why,
    ...(basis ? { basis } : {}),
    evidence: evidence ?? page.evidence,
  });
  if (page.status === "ABSENT_PROVEN")
    // No registered topic at the place: nothing can be below it, so part 2 is empty and ended.
    return {
      kind: "efs.subfoldersPage",
      status: "PRESENT",
      parent: a.id,
      rows: [],
      finished: true,
      part: 2,
      skipped: { notAChild: 0 },
      basis: page.basis,
      evidence: page.evidence,
    };
  if (page.status !== "PRESENT") return unknown(page.reason, page.basis);
  const ctx: Ctx = { efs, requests: 0 };
  const children = page.rows.map((r) => ({ place: lower(r.topic), word: r.word as string }));
  const d = await onEndpoint<SubfolderRow[]>(
    efs._internal.pool,
    async (s): Promise<Step<SubfolderRow[]>> => {
      if (children.length === 0) return { ok: true, value: [] };
      // Each child's mark position under the Lens, as of the marked listing's origin: the same snapshot.
      ctx.requests += 1;
      const [out] = await callsIn(s, page.basis.blockHash, [
        callOf(efs.deployment.readers.lens as Hex, lensReaderAbi, "resolveManyAt", [
          a.principals,
          children.map((x) => ({ purpose: SUBFOLDER, subject: a.id, role: x.place })),
          origin,
          EMPTY_BASIS,
        ]),
      ]);
      const r = decoded<
        [
          { status: number },
          readonly {
            status: number;
            target: Hex;
            targetKind: number;
            principalId: Hex;
            selectedIndex: number;
            strength: number;
          }[],
        ]
      >(lensReaderAbi, "resolveManyAt", out);
      if (!r.ok) return r;
      const [q, sels] = r.value;
      const qs = chainStatus(Number(q.status));
      if (qs === "BASIS_STALE")
        return {
          ok: false,
          retryElsewhere: false,
          reason: reason(
            "BASIS_STALE",
            "after-replan",
            "the listing's origin is past this block: read it again from the start",
          ),
        };
      if (qs === "UNKNOWN")
        return {
          ok: false,
          retryElsewhere: false,
          reason: reason("NOT_YET_DECIDABLE", "transient", "the Lens can't decide a child yet"),
        };
      if (qs !== "PRESENT" || sels.length !== children.length)
        return fault(`resolveManyAt answered ${qs}`);
      const out2: SubfolderRow[] = [];
      for (const [i, x] of children.entries()) {
        const sel = sels[i] as (typeof sels)[number];
        const st = chainStatus(Number(sel.status));
        if (st === "ABSENT_PROVEN") {
          out2.push({ group: "unmarked", place: x.place as TopicId, word: x.word });
          continue;
        }
        if (st !== "PRESENT" && st !== "MASKED") return fault(`a child's mark answered ${st}`);
        const k = Number(sel.selectedIndex);
        if (lower(a.principals[k] ?? "0x") !== lower(sel.principalId))
          return fault("a selection names another author than its Lens index");
        if (st === "MASKED") {
          out2.push({
            group: "hidden",
            place: x.place as TopicId,
            word: x.word,
            author: lower(sel.principalId) as PrincipalId,
            lensIndex: k,
            number: -1 - Number(sel.strength),
          });
          continue;
        }
        // A yes: a mark of the child itself is part 1's row; one whose target is not the child is no sub-folder.
        if (lower(sel.target) !== x.place || Number(sel.targetKind) !== FILES.targetKind.RECORD)
          out2.push({ group: "unmarked", place: x.place as TopicId, word: x.word });
      }
      return { ok: true, value: out2 };
    },
    a.call,
  );
  const evidence: Evidence = {
    attempts: [...page.evidence.attempts, ...d.attempts],
    requests: page.evidence.requests + ctx.requests,
  };
  if (!d.ok) return unknown(d.reason, page.basis, evidence);
  const next: SubfoldersCursor | undefined = page.finished
    ? undefined
    : {
        v: 1,
        query: a.query,
        part: 2,
        origin: origin.toString(),
        children: page.next as NonNullable<typeof page.next>,
      };
  return {
    kind: "efs.subfoldersPage",
    status: "PRESENT",
    parent: a.id,
    rows: d.value.filter((r) => a.groups.includes(r.group)),
    finished: next === undefined,
    ...(next ? { next } : {}),
    part: 2,
    skipped: { notAChild: 0 },
    basis: page.basis,
    evidence,
  };
}
