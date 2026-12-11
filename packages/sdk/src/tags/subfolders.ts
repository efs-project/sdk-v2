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
import { type Basis, onEndpoint, type Session, type Step } from "../chain/pool.js";
import {
  type Efs,
  type EveryoneUnfinished,
  type LensInput,
  type LensSplit,
  lensArg,
  lensKey,
  noListedAuthors,
  splitLens,
} from "../client.js";
import { type CallOpts, misuse, type Reason, reason } from "../core/errors.js";
import {
  type Address,
  type Hex,
  hexToBytes,
  isAddress,
  lower,
  type PrincipalId,
  ZERO_WORD,
} from "../core/hex.js";
import { utf8Encode } from "../core/platform.js";
import type { LiveDeployment } from "../deployment/pin.js";
import { type Ctx, EMPTY_BASIS, type Evidence } from "../files/bytes.js";
import { cursorRefused, seal, sealed } from "../files/cursor-seal.js";
import { basisOfCursor, type CursorBasis, everyoneBudget, pinAt } from "../files/everyone.js";
import type { Budget, EveryoneListState } from "../files/everyone-list.js";
import {
  ledgerReadsAbi,
  ledgerViewsAbi,
  lensReaderAbi,
  topicLookupReaderAbi,
} from "../generated/abis.js";
import { FILES, PURPOSES } from "../generated/constants.js";
import { foldReady } from "../names/fold.js";
import type { FoldStep } from "../names/links.js";
import { decodeScalars } from "../names/name.js";
import { positionKey, recordId } from "../protocol/keys.js";
import { chainStatus, headConsistent, headState, headsAtServed } from "../protocol/status.js";
import { callsIn } from "./filenames.js";
import { staleIfPruned, withPin } from "./paging.js";
import { callOf, decoded } from "./plan.js";
import {
  type PositionsCoverage,
  type PositionsCursor,
  type PositionTargetKind,
  positionsAt,
} from "./positions.js";
import { placeId, type TopicPlace, topicChildren } from "./read.js";
import { marksTier } from "./subfolders-everyone.js";
import { checkWord, childId, type TopicId, topicTypesOf, wordPageId } from "./topics.js";

// ---- the statement (folder-marks.md §1–§3; test/vectors/folder-marks.json). Named here once.

/** The folder-mark purpose's word (Actions.sol CHILD_MARK; ruled 2026-12-10). Its id is keccak256 of the word. */
export const SUBFOLDER_WORD = "efs/purpose/child-mark/1";
/** The purpose of a folder mark: `BIND(CHILD_MARK, parent place, role = child place → child place)` (PURPOSES.childMark). */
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
  /**
   * A marked row the everyone token answered (S3b): no listed author decides the child, and someone outside them marks
   * it. `author` is the newest mark's author (the highest admission among the BOUND heads at the mark's position),
   * `lensIndex` the token's own (after every listed author), `number`, `pinned`, the counts and `empty` that author's.
   */
  fromEveryone?: true;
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
   * not PRESENT and COMPLETE, or the deployment has no topic lookup reader: unknown, never zero.
   */
  inside?: { entries: bigint; tags: bigint; folders: bigint } | null;
  /**
   * marked, with counts: true when the deciding author has no data inside (tags count). null: unknown, which a
   * caller treats as "has data" (folder-marks.md §7.1), never as empty.
   */
  empty?: boolean | null;
  /** With `me`: the reader's own raw head at this row's mark position, read at the page's block. */
  mine?: SubfolderMine;
}

/**
 * The reader's own mark of a child, read raw (LedgerViews.headsAt, never through a Lens: folder-marks.md §7.1), so a
 * client can offer Pin, Unpin, Hide or Show again beside what the Lens decides.
 */
export interface SubfolderMine {
  /**
   * none: nothing stated (UNSET). pinned / walk: a yes for this child, bit 0 set or clear. notThis: a "not this".
   * released: taken back (the same as none for what shows). other: a yes whose target is not this child, so no
   * sub-folder mark. unknown: a head state this SDK does not know: offer nothing (writers refuse it too).
   */
  state: "none" | "pinned" | "walk" | "notThis" | "released" | "other" | "unknown";
  /** The head's number as rows give it: a yes's number, or -1 - n for a "not this" of number n; 0 when none. */
  number: number;
  /** The head's revision (0 only for none): a planner reads it again before it writes. */
  revision: bigint;
}

/** An order-free tally of child ids: how many, and the sum of their hashes mod 2^256 (two decimal/hex strings). */
export interface SubfoldersTally {
  count: string;
  digest: Hex;
}

/** Continues a listing. Plain data; valid only for the same chain, deployment, parent, Lens and groups. */
export interface SubfoldersCursor {
  v: 1;
  query: Hex;
  /** Part 1 (the marked listing) carries its own cursor; part 2 carries the origin and the children cursor. */
  part: 1 | 2;
  marked?: PositionsCursor;
  /** The children part 1 showed so far (part 1), or in all (part 2). Part 2's marked children must match it. */
  shown: SubfoldersTally;
  /** The marked listing's origin admission (part 2), a decimal string. */
  origin?: string;
  /** Part 1's coverage (part 2): every part-2 page reports it. */
  coverage?: PositionsCoverage;
  /** The children part 2 found marked yes so far (part 2): at the end, the same tally as `shown`. */
  found?: SubfoldersTally;
  children?: { v: 1; query: Hex; next: Hex };
  /**
   * Under a Lens ending with the everyone token: the block every page of the listing reads at (the first call's), the
   * everyone tier's place in the parent's mark list (absent while the Lens tier is read), and the seal over the whole
   * cursor (files/cursor-seal.ts): a cursor changed in any byte, or made by another client, is CURSOR_REFUSED.
   */
  at?: CursorBasis;
  everyone?: EveryoneListState;
  seal?: Hex;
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
  /** The reader: every row returned carries their own raw head (`mine`), one more read a row. */
  me?: Address;
  /**
   * Under a Lens ending with the everyone token: the most reads the everyone tier makes this call (its mark list's
   * entries, each child's pick and each row's checks), a whole number of at least 1; default DEFAULT_EVERYONE_BUDGET.
   * Ignored without the token.
   */
  budget?: number;
}

export type SubfoldersPage =
  | {
      kind: "efs.subfoldersPage";
      status: "PRESENT";
      parent: Hex;
      rows: readonly SubfolderRow[];
      /** True only when every part asked for and listable has ended. A short or empty page is not the end. */
      finished: boolean;
      next?: SubfoldersCursor;
      /** Which part this page read: 1 the marked listing, 2 the place's other children. */
      part: 1 | 2;
      /**
       * Part 1's coverage (positionsAt's): PARTIAL MORE_PAGES before part 1 ends, then on the page that ends it and on
       * every part-2 page, COMPLETE when the index vouches for every Lens author's list, else PARTIAL.
       */
      coverage: PositionsCoverage;
      /**
       * Groups asked for that this listing cannot list, and why, on every page; null when it lists them all. At the
       * root there is no list of its children (every word ever used is a page): "hidden" and "unmarked" are not read.
       */
      notListed: { groups: readonly SubfolderGroup[]; why: "NO_CHILD_LIST_AT_ROOT" } | null;
      /** Marks that are not a sub-folder (not a child of this parent by id, or a target that is not the child). */
      skipped: { notAChild: number };
      /**
       * Set for a hidden-only listing under a Lens that is the everyone token alone (NO_LISTED_AUTHORS): no listed
       * author hides anything, nothing was read, no `basis`.
       */
      reason?: Reason;
      basis?: Basis;
      evidence: Evidence;
    }
  | {
      /** Nothing asked for can be listed (at the root, only "hidden" or "unmarked"): no read was made. */
      kind: "efs.subfoldersPage";
      status: "NOT_LISTED";
      parent: Hex;
      groups: readonly SubfolderGroup[];
      why: "NO_CHILD_LIST_AT_ROOT";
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
const MAX_U64 = (1n << 64n) - 1n;
const TWO_256 = 1n << 256n;

type Tally = { count: bigint; digest: bigint };
const EMPTY_TALLY: Tally = { count: 0n, digest: 0n };
const tallyAdd = (t: Tally, ids: readonly Hex[]): Tally =>
  ids.reduce(
    (a, id) => ({
      count: a.count + 1n,
      digest: (a.digest + BigInt(keccak256(lower(id)))) % TWO_256,
    }),
    t,
  );
const tallyOut = (t: Tally): SubfoldersTally => ({
  count: t.count.toString(),
  digest: `0x${t.digest.toString(16).padStart(64, "0")}` as Hex,
});
const tallyIn = (x: unknown): Tally => {
  const t = x as SubfoldersTally;
  if (
    !t ||
    typeof t.count !== "string" ||
    !/^(0|[1-9][0-9]{0,19})$/.test(t.count) ||
    BigInt(t.count) > MAX_U64 ||
    !isWordHex(t.digest)
  )
    throw misuse("this cursor was altered");
  return { count: BigInt(t.count), digest: BigInt(t.digest) };
};
const coverageIn = (x: unknown): PositionsCoverage => {
  const c = x as { state?: unknown; why?: unknown };
  if (c?.state === "COMPLETE" && Object.keys(c).length === 1) return { state: "COMPLETE" };
  if (
    c?.state === "PARTIAL" &&
    (c.why === "RESUMED" || c.why === "INDEX_PARTIAL") &&
    Object.keys(c).length === 2
  )
    return { state: "PARTIAL", why: c.why };
  throw misuse("this cursor was altered");
};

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

/** @internal The listing's identity: its chain and Realm, parent, Lens (lensKey: with its token) and groups. */
export const subfoldersQuery = (
  efs: Efs,
  parent: Hex,
  principals: readonly string[],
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
  targetKind: PositionTargetKind;
  author: PrincipalId;
  lensIndex: number;
  number: number;
};

/**
 * @internal Records by id at the block `at`: each one's Type and its body when the body is at most 255 bytes (null
 * when longer), or null for a proven absence. The id recomputed from the Type and body proves both, and the length:
 * a body that does not hash to its id, or any other answer, is the endpoint's fault, so a real child is never turned
 * into "not a child". (The child check then needs no Type test: the role recomputed from the word is the proof.)
 */
async function recordsAt(
  ctx: Ctx,
  s: Session,
  at: Hex,
  ids: readonly Hex[],
): Promise<Step<({ type: Hex; body: Uint8Array | null } | null)[]>> {
  if (ids.length === 0) return { ok: true, value: [] };
  const d = ctx.efs.deployment;
  const calls = ids.flatMap((id) => [
    callOf(d.readers.ledgerReads, ledgerReadsAbi, "record", [d.ledger, id]),
    callOf(d.readers.ledgerReads, ledgerReadsAbi, "bodySlice", [d.ledger, id, 0, 255]),
  ]);
  ctx.requests += calls.length;
  const out = await callsIn(s, at, calls);
  const value: ({ type: Hex; body: Uint8Array | null } | null)[] = [];
  for (const [i, id] of ids.entries()) {
    const h = decoded<[number, { typeId: Hex; length: number }]>(
      ledgerReadsAbi,
      "record",
      out[2 * i],
    );
    if (!h.ok) return h;
    const b = decoded<[number, Hex]>(ledgerReadsAbi, "bodySlice", out[2 * i + 1]);
    if (!b.ok) return b;
    const hs = chainStatus(h.value[0]);
    const bs = chainStatus(b.value[0]);
    if (hs === "ABSENT_PROVEN" && bs === "ABSENT_PROVEN") {
      value.push(null);
      continue;
    }
    const type = lower(h.value[1].typeId);
    const length = Number(h.value[1].length);
    const body = hexToBytes(b.value[1]);
    if (length > 255) {
      if (body.length !== 255) return fault("a record's body slice is not the length asked for");
      value.push({ type, body: null });
      continue;
    }
    if (lower(recordId(type, body)) !== lower(id))
      return fault("a record whose body does not hash to its id");
    value.push({ type, body });
  }
  return { ok: true, value };
}

/**
 * @internal The reader's own raw head at (parent, SUBFOLDER, child) for each child, at the block `at` (LedgerViews,
 * never a Lens reader: folder-marks.md §7.1). One head for the one principal asked, its state agreeing with its
 * revision and with the reply's status; anything else is the endpoint's fault.
 */
const minesAt = (
  ctx: Ctx,
  s: Session,
  at: Hex,
  parent: Hex,
  me: Hex,
  places: readonly Hex[],
): Promise<Step<Map<Hex, SubfolderMine>>> =>
  rawMarks(
    ctx,
    s,
    at,
    parent,
    places.map((place) => ({ place, who: me })),
  );

/** @internal Each (child, author)'s own raw head at (parent, SUBFOLDER, child), at `at`, keyed by child (minesAt). */
async function rawMarks(
  ctx: Ctx,
  s: Session,
  at: Hex,
  parent: Hex,
  pairs: readonly { place: Hex; who: Hex }[],
): Promise<Step<Map<Hex, SubfolderMine>>> {
  const d = ctx.efs.deployment;
  const calls = pairs.map((x) =>
    callOf(d.readers.ledgerViews, ledgerViewsAbi, "headsAt", [
      d.ledger,
      [x.who],
      positionKey(SUBFOLDER, parent, x.place),
    ]),
  );
  ctx.requests += calls.length;
  const out = await callsIn(s, at, calls);
  const mines = new Map<Hex, SubfolderMine>();
  for (const [i, { place: p }] of pairs.entries()) {
    const h = decoded<
      [
        number,
        unknown,
        number,
        readonly {
          state: number;
          revision: bigint;
          strength: number;
          target: Hex;
          targetKind: number;
        }[],
      ]
    >(ledgerViewsAbi, "headsAt", out[i]);
    if (!h.ok) return h;
    const [status, , , heads] = h.value;
    const head = heads[0];
    if (!headsAtServed(status) || !head || heads.length !== 1)
      return fault("a head read that is not one head for the reader");
    if (!headConsistent(head.state, head.revision))
      return fault("a head whose state its revision contradicts");
    const hs = headState(Number(head.state));
    const cs = chainStatus(Number(status));
    // The reply's status is the one head's decision: a yes PRESENT, a "not this" MASKED, nothing ABSENT_PROVEN.
    const agrees =
      hs === "UNRECOGNIZED" ||
      (hs === "BOUND"
        ? cs === "PRESENT"
        : hs === "MASKED"
          ? cs === "MASKED"
          : cs === "ABSENT_PROVEN");
    if (!agrees) return fault("a head read whose status contradicts its head");
    const n = Number(head.strength);
    const yesHere =
      lower(head.target) === lower(p) && Number(head.targetKind) === FILES.targetKind.RECORD;
    mines.set(lower(p), {
      state:
        hs === "UNSET"
          ? "none"
          : hs === "MASKED"
            ? "notThis"
            : hs === "RELEASED"
              ? "released"
              : hs === "BOUND"
                ? yesHere
                  ? (n & PINNED_BIT) === PINNED_BIT
                    ? "pinned"
                    : "walk"
                  : "other"
                : "unknown",
      number: hs === "MASKED" ? -1 - n : hs === "BOUND" ? n : 0,
      revision: BigInt(head.revision),
    });
  }
  return { ok: true, value: mines };
}

/**
 * @internal Each marked row checked as a child of `parent` by id and named, with its counts when `counts`: at the
 * block `at`, on one endpoint. A row is a sub-folder when its target is a record, the role itself, and the role is
 * the parent's child: at the root a word page, below it a path record (this parent, a word page). Any other row is
 * not a child (counted); any answer that does not hold together is the endpoint's fault.
 */
async function decorate(
  ctx: Ctx,
  s: Session,
  at: Hex,
  parent: Hex,
  root: boolean,
  rows: readonly Marked[],
  counts: boolean,
  me: Hex | null,
): Promise<Step<{ rows: SubfolderRow[]; notAChild: number }>> {
  const d = ctx.efs.deployment;
  const t = topicTypesOf(d);
  // A mark whose target is not a record, or not its role, is not a sub-folder (folder-marks.md §5.2).
  const candidates = rows.filter(
    (r) => r.targetKind === "record" && lower(r.target) === lower(r.role),
  );
  let notAChild = rows.length - candidates.length;
  // 1. The role's own record: at the root its word page (the word), elsewhere its path record (parent, page).
  const first = await recordsAt(
    ctx,
    s,
    at,
    candidates.map((r) => r.role),
  );
  if (!first.ok) return first;
  const words = new Map<Hex, string>();
  const pages: { r: Marked; page: Hex }[] = [];
  for (const [i, r] of candidates.entries()) {
    const rec = first.value[i];
    // A Lens yes whose target is a record is admitted only while that record exists (E_TARGET_MISSING), and records
    // are permanent: an absent one is the endpoint's fault, never "not a child". (With only "marked" asked, and always
    // at the root, nothing later would catch it.)
    if (!rec) return fault("a marked record reads as absent");
    // Longer than 255 bytes: no word page or path record is, so not a child. Proving the length would cost a read of
    // the whole body, and a lying endpoint gains nothing it can't already get by leaving a row out of the list.
    if (!rec.body) continue;
    if (root) {
      const w = decodeWord(rec.body);
      if (w !== null && wordPageId(t, w) === lower(r.role)) words.set(lower(r.role), w);
    } else if (
      // A path record's page is a checked reference; another Type's 64 bytes name nothing that must exist.
      rec.type === lower(t.path) &&
      rec.body.length === 64 &&
      lower(bytesToHex(rec.body.subarray(0, 32))) === parent
    )
      pages.push({ r, page: lower(bytesToHex(rec.body.subarray(32, 64))) });
  }
  // 2. Below the root: each page's word, and the role recomputed from (parent, word).
  const second = await recordsAt(
    ctx,
    s,
    at,
    pages.map((x) => x.page),
  );
  if (!second.ok) return second;
  for (const [i, x] of pages.entries()) {
    const rec = second.value[i];
    // The chain admitted the path record only with its page: an absent page is the endpoint's fault.
    if (!rec) return fault("a path record's word page reads as absent");
    if (!rec.body) continue;
    const w = decodeWord(rec.body);
    if (w !== null && childId(t, parent, w) === lower(x.r.role)) words.set(lower(x.r.role), w);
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
  const mine = me
    ? await minesAt(
        ctx,
        s,
        at,
        parent,
        me,
        children.map((r) => lower(r.role)),
      )
    : null;
  if (mine && !mine.ok) return mine;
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
        if (counts) {
          // No topic lookup reader: the counts are unknown, never absent.
          const c = inside.get(lower(r.role)) ?? null;
          row.inside = c;
          row.empty =
            c === null ? null : c.entries + c.folders + (TAGS_ARE_DATA_INSIDE ? c.tags : 0n) === 0n;
        }
        if (mine) row.mine = mine.value.get(lower(r.role)) as SubfolderMine;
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
  {
    const ready = foldReady(o.fold, parent);
    if (ready) await ready;
  }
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
  if (o.me !== undefined && !isAddress(o.me)) throw misuse("me is an address");
  const me = o.me === undefined ? null : lower(efs.lens.principalOf(o.me as Address));
  const split = splitLens(lensArg(efs, o.lens));
  // Hides are only ever a listed author's: for the hidden group alone the token is skipped (PM ruling 1, 2026-12-11),
  // so a hidden-only listing reads the Lens's listed authors. With marked or unmarked asked, everyone is read (S3b).
  const tokenRead = split.everyone && groups.some((g) => g !== "hidden");
  const principals: Hex[] = split.authors;
  const query = subfoldersQuery(efs, id, lensKey(split), groups);
  const c = o.cursor;
  if (c && (c.v !== 1 || c.query !== query))
    throw misuse("this cursor belongs to another listing (chain, parent, Lens or groups)");
  const others = groups.filter((g) => g !== "marked");
  // At the root there is no list of children (every word ever used is a page): part 2 is not read there.
  if (root && !groups.includes("marked"))
    return {
      kind: "efs.subfoldersPage",
      status: "NOT_LISTED",
      parent: id,
      groups: others,
      why: "NO_CHILD_LIST_AT_ROOT",
    };
  // A cursor of a listing through the token is sealed: changed, or another client's, it is refused before any read.
  if (tokenRead && c && (!sealed(efs, c) || !c.at))
    return {
      kind: "efs.subfoldersPage",
      status: "UNKNOWN",
      parent: id,
      reason: cursorRefused(),
      evidence: { attempts: [], requests: 0 },
    };
  if (c && c.part !== 1 && c.part !== 2) throw misuse("this cursor was altered");
  // The token alone, hidden only: no listed author hides anything, so the group is empty and nothing is read.
  if (split.everyone && !tokenRead && split.authors.length === 0)
    return {
      kind: "efs.subfoldersPage",
      status: "PRESENT",
      parent: id,
      rows: [],
      finished: true,
      part: 2,
      coverage: { state: "COMPLETE" },
      notListed: null,
      skipped: { notAChild: 0 },
      reason: noListedAuthors("subFolders (the hidden group)"),
      evidence: { attempts: [], requests: 0 },
    };
  const part2 = !root && others.length > 0;
  const notListed =
    root && others.length > 0 ? { groups: others, why: "NO_CHILD_LIST_AT_ROOT" as const } : null;
  const {
    lens: _l,
    groups: _g,
    rows: _r,
    counts: _c,
    cursor: _x,
    fold: _f,
    me: _m,
    budget: _b,
    ...call
  } = o;
  const common = { id, groups, rows, principals, query, call, me };
  if (tokenRead)
    return subFoldersTiers(efs, {
      ...common,
      root,
      counts,
      part2,
      notListed,
      c,
      split,
      budget: everyoneBudget(o.budget, "subFolders"),
    });
  return (c?.part ?? 1) === 1
    ? markedPage(efs, { ...common, root, counts, part2, notListed, c })
    : otherPage(efs, { ...common, c: c as SubfoldersCursor });
}

/**
 * subFolders under a Lens ending with the everyone token (S3b), groups `marked` or `unmarked` asked: one listing in
 * three steps, every page at the first call's block (the sealed cursor's `at`):
 *   1. the Lens tier: the listed authors' marked rows, exactly as a Lens of them alone lists them (a listed "not this"
 *      hides; none for the token alone);
 *   2. the everyone tier: the children someone marks where the listed authors are silent (subfolders-everyone.ts),
 *      rows `fromEveryone` under the newest mark's author; together with 1, part 1, the snapshot part 2 is read against;
 *   3. part 2, below a place: the registered children no one shows, `hidden` (a listed author's "not this") or
 *      `unmarked` (no listed author decides and nobody says yes: TopicLookupReader.authorCount).
 * The budget counts the everyone tier's reads. Coverage is MORE_PAGES until part 1 ends, then the Lens tier's own
 * (COMPLETE for the token alone: the everyone reader serves a page only when its lists are COMPLETE).
 */
async function subFoldersTiers(
  efs: Efs,
  a: Common & {
    root: boolean;
    counts: boolean;
    part2: boolean;
    notListed: { groups: readonly SubfolderGroup[]; why: "NO_CHILD_LIST_AT_ROOT" } | null;
    c: SubfoldersCursor | undefined;
    split: LensSplit;
    budget: number;
  },
): Promise<SubfoldersPage> {
  const c = a.c;
  const unknown = (r: Reason, evidence: Evidence, basis?: Basis): SubfoldersPage => ({
    kind: "efs.subfoldersPage",
    status: "UNKNOWN",
    parent: a.id,
    // A call at a cursor's block that the node answers as pruned: read again from the start (tags/paging.ts).
    reason: c ? staleIfPruned(r) : r,
    ...(basis ? { basis } : {}),
    evidence,
  });
  if (!efs.deployment.readers.topicEveryone)
    return unknown(
      reason(
        "UNSUPPORTED_PROFILE",
        "never",
        "this deployment names no everyone reader: no list of a place's marks from anyone",
      ),
      { attempts: [], requests: 0 },
    );
  const pin = await pinAt(efs, c?.at, a.call);
  if (!pin.ok) return unknown(pin.reason, pin.evidence);
  const basis = pin.basis;
  const at = basisOfCursor(basis);
  const tok = { basis, live: pin.live };
  const authors = a.split.authors;
  /** A page read by an inner part: the pin's evidence added, its `next` sealed at this listing's block. */
  const finish = (page: SubfoldersPage): SubfoldersPage => {
    if (page.status === "NOT_LISTED") return page;
    const evidence: Evidence = {
      attempts: [...pin.evidence.attempts, ...page.evidence.attempts],
      requests: pin.evidence.requests + page.evidence.requests,
    };
    if (page.status === "UNKNOWN") return unknown(page.reason, evidence, page.basis);
    return {
      ...page,
      ...(page.next ? { next: seal(efs, { ...page.next, at }) as SubfoldersCursor } : {}),
      evidence,
    };
  };
  // 1. The Lens tier, while it lasts. Its last page starts the everyone tier: part 1 is not over.
  if (authors.length > 0 && (!c || (c.part === 1 && c.everyone === undefined)))
    return finish(
      await markedPage(efs, {
        ...a,
        principals: authors,
        tok: {
          ...tok,
          handOn: (shown, origin, coverage) => ({
            v: 1,
            query: a.query,
            part: 1,
            shown,
            origin: origin.toString(),
            coverage,
            everyone: { next: "0x", done: false, queue: [], seen: [] },
          }),
        },
      }),
    );
  // 3. Part 2.
  if (c?.part === 2) return finish(await otherPage(efs, { ...a, c, principals: authors, tok }));
  // 2. The everyone tier.
  const st0: EveryoneListState = c?.everyone ?? { next: "0x", done: false, queue: [], seen: [] };
  const shown0 = c ? tallyIn(c.shown) : EMPTY_TALLY;
  // The token alone: no Lens tier, so nothing for the index to vouch for but the everyone reader's own lists.
  const coverage0: PositionsCoverage = c?.coverage ? coverageIn(c.coverage) : { state: "COMPLETE" };
  const origin = c?.origin ?? "0";
  if (!/^(0|[1-9][0-9]{0,19})$/.test(origin) || BigInt(origin) > MAX_U64)
    throw misuse("this cursor was altered");
  const want = a.groups.includes("marked");
  const me = want ? a.me : null;
  const counts = want && a.counts;
  // A row's checks: the author's head, the role's record (and its word page below the root), counts, the reader's.
  const rowCost = 1 + (a.root ? 2 : 4) + (counts ? 3 : 0) + (me ? 1 : 0);
  const ctx: Ctx = { efs, requests: 0 };
  const left: Budget = { n: a.budget, moved: false };
  const r = await onEndpoint(
    efs._internal.pool,
    (s) =>
      marksTier<SubfolderRow>(
        ctx,
        s,
        basis,
        a.id,
        SUBFOLDER,
        a.split,
        { limit: a.rows, rowCost },
        st0,
        // A fresh budget each endpoint attempt: a failed one's reads were not this call's answer.
        { ...left },
        async (m) => {
          // The author's own head, raw: a yes for this child (the target is the child, a record), and its number.
          const h = await rawMarks(ctx, s, basis.blockHash, a.id, [
            { place: m.role, who: m.author },
          ]);
          if (!h.ok) return h;
          const mk = h.value.get(lower(m.role));
          if (mk?.state !== "pinned" && mk?.state !== "walk")
            return fault("the picked mark's own head is not a yes for its child");
          const d = await decorate(
            ctx,
            s,
            basis.blockHash,
            a.id,
            a.root,
            [
              {
                role: m.role,
                target: m.role,
                targetKind: "record",
                author: m.author,
                lensIndex: authors.length,
                number: mk.number,
              },
            ],
            counts,
            me,
          );
          if (!d.ok) return d;
          const row = d.value.rows[0];
          if (!row) return { ok: true, value: { child: false } };
          return {
            ok: true,
            value: { child: true, ...(want ? { row: { fromEveryone: true, ...row } } : {}) },
          };
        },
      ),
    a.call,
  );
  const evidence: Evidence = {
    attempts: [...pin.evidence.attempts, ...r.attempts],
    requests: pin.evidence.requests + ctx.requests,
  };
  if (!r.ok) return unknown(r.reason, evidence, basis);
  const t = r.value;
  const shown = tallyOut(tallyAdd(shown0, t.children));
  const base = { v: 1 as const, query: a.query, shown, origin, coverage: coverage0 };
  if (!t.end) {
    const next = seal(efs, {
      ...base,
      part: 1 as const,
      everyone: t.state,
      at,
    }) as SubfoldersCursor;
    // The budget ran out before any child was decided: nothing to show yet, never "nothing here".
    if (t.stopped && t.children.length === 0 && t.notAChild === 0) {
      const why: EveryoneUnfinished<SubfoldersCursor> = {
        ...reason(
          "UNFINISHED",
          "transient",
          "a child's pick was not read to its end within the budget: read on from next",
        ),
        code: "UNFINISHED",
        retry: "transient",
        next,
      };
      return {
        kind: "efs.subfoldersPage",
        status: "UNKNOWN",
        parent: a.id,
        reason: why,
        basis,
        evidence,
      };
    }
    return {
      kind: "efs.subfoldersPage",
      status: "PRESENT",
      parent: a.id,
      rows: t.rows,
      finished: false,
      next,
      part: 1,
      coverage: { state: "PARTIAL", why: "MORE_PAGES" },
      notListed: a.notListed,
      skipped: { notAChild: t.notAChild },
      basis,
      evidence,
    };
  }
  const next = a.part2
    ? (seal(efs, {
        ...base,
        part: 2 as const,
        found: tallyOut(EMPTY_TALLY),
        at,
      }) as SubfoldersCursor)
    : undefined;
  return {
    kind: "efs.subfoldersPage",
    status: "PRESENT",
    parent: a.id,
    rows: t.rows,
    finished: next === undefined,
    ...(next ? { next } : {}),
    part: 1,
    coverage: coverage0,
    notListed: a.notListed,
    skipped: { notAChild: t.notAChild },
    basis,
    evidence,
  };
}

/** A listing through the token reads every part at its one block: the pin an inner read is given (tags/paging.ts). */
type Pinned = { basis: Basis; live: LiveDeployment };
const pinnedAt = <O extends object>(o: O, tok: Pinned | undefined): O =>
  tok ? withPin(o, tok.basis, tok.live) : o;

type Common = {
  id: Hex;
  groups: readonly SubfolderGroup[];
  rows: number;
  principals: Hex[];
  query: Hex;
  /** The reader's principal, when rows carry their own head. */
  me: Hex | null;
  /** The call options alone (endpoint and abort), never the listing's own. */
  call: CallOpts;
};

async function markedPage(
  efs: Efs,
  a: Common & {
    root: boolean;
    counts: boolean;
    part2: boolean;
    notListed: { groups: readonly SubfolderGroup[]; why: "NO_CHILD_LIST_AT_ROOT" } | null;
    c: SubfoldersCursor | undefined;
    /**
     * The Lens tier of a listing through the token: read at the listing's block, and its last page hands on to the
     * everyone tier (`handOn`'s cursor), so it never ends the listing.
     */
    tok?: Pinned & {
      handOn: (
        shown: SubfoldersTally,
        origin: bigint,
        coverage: PositionsCoverage,
      ) => SubfoldersCursor;
    };
  },
): Promise<SubfoldersPage> {
  if (a.c && (a.c.marked === undefined || a.c.origin !== undefined || a.c.found !== undefined))
    throw misuse("this cursor was altered");
  const before = a.c ? tallyIn(a.c.shown) : EMPTY_TALLY;
  const page = await positionsAt(
    efs,
    { purpose: SUBFOLDER, subject: a.id },
    pinnedAt(
      {
        ...a.call,
        lens: { principals: a.principals as PrincipalId[] },
        policy: "mask" as const,
        rows: a.rows,
        ...(a.c?.marked ? { cursor: a.c.marked } : {}),
      },
      a.tok,
    ),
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
    targetKind: r.targetKind,
    author: r.author,
    lensIndex: r.lensIndex,
    number: r.number,
  }));
  // Every row is child-checked (part 2 is checked against what part 1 showed); counts only for rows returned.
  const want = a.groups.includes("marked");
  const d = await onEndpoint(
    efs._internal.pool,
    (s) =>
      decorate(
        ctx,
        s,
        page.basis.blockHash,
        a.id,
        a.root,
        marked,
        want && a.counts,
        want ? a.me : null,
      ),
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
  const shown = tallyOut(
    tallyAdd(
      before,
      d.value.rows.map((r) => r.place),
    ),
  );
  const next: SubfoldersCursor | undefined = !page.finished
    ? { v: 1, query: a.query, part: 1, marked: page.next as PositionsCursor, shown }
    : a.tok
      ? a.tok.handOn(shown, page.origin, page.coverage)
      : a.part2
        ? {
            v: 1,
            query: a.query,
            part: 2,
            shown,
            origin: page.origin.toString(),
            coverage: page.coverage,
            found: tallyOut(EMPTY_TALLY),
          }
        : undefined;
  return {
    kind: "efs.subfoldersPage",
    status: "PRESENT",
    parent: a.id,
    rows: want ? d.value.rows : [],
    finished: next === undefined,
    ...(next ? { next } : {}),
    part: 1,
    // Through the token, the everyone tier follows the Lens tier's last page: part 1 is not over.
    coverage: a.tok ? { state: "PARTIAL", why: "MORE_PAGES" } : page.coverage,
    notListed: a.notListed,
    skipped: { notAChild: d.value.notAChild },
    basis: page.basis,
    evidence,
  };
}

async function otherPage(
  efs: Efs,
  a: Common & {
    c: SubfoldersCursor;
    /**
     * Through the token: read at the listing's block, and a child no listed author decides is `unmarked` only when
     * nobody says yes to it (the everyone tier showed it otherwise). The Lens may list no author (the token alone).
     */
    tok?: Pinned;
  },
): Promise<SubfoldersPage> {
  const text = a.c.origin ?? "";
  const origin = /^(0|[1-9][0-9]{0,19})$/.test(text) ? BigInt(text) : -1n;
  if (origin < 0n || origin > MAX_U64 || a.c.marked !== undefined)
    throw misuse("this cursor was altered");
  const shown = tallyIn(a.c.shown);
  const before = tallyIn(a.c.found);
  const coverage = coverageIn(a.c.coverage);
  // The children by id alone: never folded, so a child whose word is not its own fold is still listed.
  const page = await topicChildren(
    efs,
    { kind: "topic", id: a.id },
    pinnedAt(
      {
        ...a.call,
        limit: Math.min(a.rows, 64),
        ...(a.c.children ? { cursor: a.c.children } : {}),
      },
      a.tok,
    ),
  );
  const unknown = (why: Reason, basis?: Basis, evidence?: Evidence): SubfoldersPage => ({
    kind: "efs.subfoldersPage",
    status: "UNKNOWN",
    parent: a.id,
    reason: why,
    ...(basis ? { basis } : {}),
    evidence: evidence ?? page.evidence,
  });
  const contradicts = (why: string) => reason("RPC_ERROR", "transient", why);
  if (page.status === "ABSENT_PROVEN") {
    // No registered place: nothing is below it. On a continuation page, or after part 1 showed children of it, that
    // contradicts what was read before.
    if (a.c.children)
      return unknown(contradicts("a place whose children were listed now has none"));
    if (shown.count > 0n)
      return unknown(contradicts("part 1 showed children of a place that has none"));
    return {
      kind: "efs.subfoldersPage",
      status: "PRESENT",
      parent: a.id,
      rows: [],
      finished: true,
      part: 2,
      coverage,
      notListed: null,
      skipped: { notAChild: 0 },
      basis: page.basis,
      evidence: page.evidence,
    };
  }
  if (page.status !== "PRESENT") return unknown(page.reason, page.basis);
  const ctx: Ctx = { efs, requests: 0 };
  const children = page.rows.map((r) => ({ place: lower(r.topic), word: r.word as string }));
  type Sel = {
    status: number;
    target: Hex;
    targetKind: number;
    principalId: Hex;
    selectedIndex: number;
    strength: number;
  };
  // Each child's mark position under the Lens, as of the marked listing's origin: the same snapshot. A Lens of the
  // token alone lists no author: no child is decided by one.
  const lensDecides = async (s: Session): Promise<Step<readonly Sel[]>> => {
    if (a.principals.length === 0)
      return {
        ok: true,
        value: children.map(() => ({
          status: 3, // ABSENT_PROVEN
          target: ZERO_WORD,
          targetKind: 0,
          principalId: ZERO_WORD,
          selectedIndex: 0,
          strength: 0,
        })),
      };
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
    // The origin came from an endpoint that had reached it: this one is behind. Another may not be.
    if (qs === "BASIS_STALE")
      return {
        ok: false,
        retryElsewhere: true,
        reason: reason("BASIS_STALE", "transient", "this endpoint is behind the listing's origin"),
      };
    if (qs === "UNKNOWN")
      return {
        ok: false,
        retryElsewhere: false,
        reason: reason("NOT_YET_DECIDABLE", "transient", "the Lens can't decide a child yet"),
      };
    if (qs !== "PRESENT" || sels.length !== children.length)
      return fault(`resolveManyAt answered ${qs}`);
    return { ok: true, value: sels };
  };
  const d = await onEndpoint<{ rows: SubfolderRow[]; yes: Hex[] }>(
    efs._internal.pool,
    async (s): Promise<Step<{ rows: SubfolderRow[]; yes: Hex[] }>> => {
      if (children.length === 0) return { ok: true, value: { rows: [], yes: [] } };
      const sel = await lensDecides(s);
      if (!sel.ok) return sel;
      const sels = sel.value;
      // Through the token, a child no listed author decides shows in the everyone tier when anyone says yes to it.
      const silent = children.filter(
        (_, i) =>
          chainStatus(Number((sels[i] as (typeof sels)[number]).status)) === "ABSENT_PROVEN",
      );
      const marked = new Set<string>();
      if (a.tok && silent.length > 0) {
        const lookup = efs.deployment.readers.topicLookup;
        if (!lookup)
          return {
            ok: false,
            retryElsewhere: false,
            reason: reason(
              "UNSUPPORTED_PROFILE",
              "never",
              "this deployment names no topic lookup reader: no count of who marks a child",
            ),
          };
        const calls = silent.map((x) =>
          callOf(lookup, topicLookupReaderAbi, "authorCount", [
            positionKey(SUBFOLDER, a.id, x.place),
            EMPTY_BASIS,
          ]),
        );
        ctx.requests += calls.length;
        const outs = await callsIn(s, page.basis.blockHash, calls);
        for (const [i, x] of silent.entries()) {
          const n = decoded<[{ status: number }, number, bigint, bigint]>(
            topicLookupReaderAbi,
            "authorCount",
            outs[i],
          );
          if (!n.ok) return n;
          const [q, cov, statements, yes] = n.value;
          const st = chainStatus(Number(q.status));
          if (st === "UNKNOWN")
            return {
              ok: false,
              retryElsewhere: false,
              reason: reason(
                "NOT_YET_DECIDABLE",
                "transient",
                "the index can't vouch for who marks a child yet",
              ),
            };
          if (st !== "PRESENT" || Number(cov) !== 3 || BigInt(yes) > BigInt(statements))
            return fault(`authorCount answered ${st} for a child's mark`);
          if (BigInt(yes) > 0n) marked.add(x.place);
        }
      }
      const rows: SubfolderRow[] = [];
      const yes: Hex[] = [];
      for (const [i, x] of children.entries()) {
        const sel = sels[i] as (typeof sels)[number];
        const st = chainStatus(Number(sel.status));
        if (st === "ABSENT_PROVEN") {
          if (marked.has(x.place)) yes.push(x.place as Hex);
          else rows.push({ group: "unmarked", place: x.place as TopicId, word: x.word });
          continue;
        }
        if (st !== "PRESENT" && st !== "MASKED") return fault(`a child's mark answered ${st}`);

        const k = Number(sel.selectedIndex);
        if (lower(a.principals[k] ?? "0x") !== lower(sel.principalId))
          return fault("a selection names another author than its Lens index");
        if (st === "MASKED") {
          rows.push({
            group: "hidden",
            place: x.place as TopicId,
            word: x.word,
            author: lower(sel.principalId) as PrincipalId,
            lensIndex: k,
            number: -1 - Number(sel.strength),
          });
          continue;
        }
        // A yes marking the child itself: part 1 showed it (checked against part 1's tally at the end). A yes whose
        // target is not the child, or not a record, is no sub-folder.
        if (lower(sel.target) === x.place && Number(sel.targetKind) === FILES.targetKind.RECORD)
          yes.push(x.place as Hex);
        else rows.push({ group: "unmarked", place: x.place as TopicId, word: x.word });
      }
      const shownRows = rows.filter((r) => a.groups.includes(r.group));
      if (a.me && shownRows.length > 0) {
        const mine = await minesAt(
          ctx,
          s,
          page.basis.blockHash,
          a.id,
          a.me,
          shownRows.map((r) => r.place as Hex),
        );
        if (!mine.ok) return mine;
        for (const r of shownRows) r.mine = mine.value.get(r.place as Hex) as SubfolderMine;
      }
      return { ok: true, value: { rows: shownRows, yes } };
    },
    a.call,
  );
  const evidence: Evidence = {
    attempts: [...page.evidence.attempts, ...d.attempts],
    requests: page.evidence.requests + ctx.requests,
  };
  if (!d.ok) return unknown(d.reason, page.basis, evidence);
  const found = tallyAdd(before, d.value.yes);
  // At the end, the children marked yes here are exactly those part 1 showed: else a child would be lost (shown by
  // neither part) or told twice, and the listing is not one snapshot. A record that lands between the two parts does
  // this with no lie at all: the listing is read again from the start.
  if (page.finished && (found.count !== shown.count || found.digest !== shown.digest))
    return unknown(
      reason(
        "NOT_YET_DECIDABLE",
        "after-replan",
        "the children marked in part 2 are not the ones part 1 showed (a child registered between the parts, or an endpoint lied): read the listing again from the start",
      ),
      page.basis,
      evidence,
    );
  const next: SubfoldersCursor | undefined = page.finished
    ? undefined
    : {
        v: 1,
        query: a.query,
        part: 2,
        shown: tallyOut(shown),
        origin: origin.toString(),
        coverage,
        found: tallyOut(found),
        children: page.next as NonNullable<typeof page.next>,
      };
  return {
    kind: "efs.subfoldersPage",
    status: "PRESENT",
    parent: a.id,
    rows: d.value.rows,
    finished: next === undefined,
    ...(next ? { next } : {}),
    part: 2,
    coverage,
    notListed: null,
    skipped: { notAChild: 0 },
    basis: page.basis,
    evidence,
  };
}
