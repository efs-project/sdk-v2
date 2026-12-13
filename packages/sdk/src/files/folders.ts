// SPDX-License-Identifier: MIT
// Folders (files-directory/1): list a folder's entries, look up one name, and resolve a path of names, all under a
// Lens and always from a parent the caller names: a Directory, home, shared path or shared root.
//
// A folder is a files-directory/1 record; its entries are FOLDER bindings `(FOLDER, directory, keccak(name)) →
// target`, one per author, where the target is a file subject or another directory record. A home is an address in
// the same place: `(FOLDER, left-padded address, keccak(name))` (FilesFinalValidator admits an address-shaped parent),
// so anyone can attach files and folders to any address, and every read and write here takes either. The Lens decides which
// author's entry a name shows: the first author in Lens order with a bound entry, unless an earlier author's
// removal-with-hide (a mask) stops the search (contracts FilesPageReader/1, LensReader/1; ledger headsAt).
//
// Same-named entries: a listing has one row per name (the reader's rule). A lookup returns the Lens's choice AND
// every author in the Lens with an entry at that name (in Lens order, each with when it was first placed), so an app
// can show them as a list instead and order them as it likes.
import { decodeFunctionResult, encodeFunctionData, keccak256 } from "viem";
import { type CallRequest, callsAt, observed } from "../chain/basis.js";
import { type Basis, onEndpoint, type PoolResult, type Session, type Step } from "../chain/pool.js";
import {
  checkLensSize,
  checkViewLensAt,
  type Efs,
  type Lens,
  type LensInput,
  type LensSplit,
  lensArg,
  lensKey,
  NO_AUTHORS,
  refuseViewLens,
  splitLens,
} from "../client.js";
import { decodeRecord, recordCall } from "../content/records.js";
import { type CallOpts, misuse, type Reason, reason } from "../core/errors.js";
import {
  type Address,
  bytesToHex,
  type Hex,
  hexToBytes,
  lower,
  type PrincipalId,
  type RecordId,
  type SubjectId,
  type TypeId,
} from "../core/hex.js";
import { checkKinds, type ViewKind } from "../core/kinds.js";
import { utf8Encode } from "../core/platform.js";
import {
  filesPageReaderAbi,
  ledgerReadsAbi,
  ledgerViewsAbi,
  lensReaderAbi,
} from "../generated/abis.js";
import { FILES, PURPOSES } from "../generated/constants.js";
import type { HomeLink, PathLink } from "../names/links.js";
import { checkName, decodeScalars, NAME_PROFILE, type NameRule } from "../names/name.js";
import { checkWord } from "../names/word.js";
import { contractPrincipal, keyPrincipal, positionKey } from "../protocol/keys.js";
import { chainStatus, headConsistent, headState } from "../protocol/status.js";
import { markKindConsistent, walkLevel } from "../tags/mark-walk.js";
import { staleIfPruned } from "../tags/paging.js";
import { pathId, ROOT_PLACE, topicTypesOf } from "../tags/topics.js";
import {
  type Ctx,
  decodeHead,
  EMPTY_BASIS,
  type Evidence,
  everyoneResult,
  type FileRef,
  fileThroughEveryone,
  headCall,
  type OpenResult,
  openSelected,
  type ReadOpts,
  type RevisionOpen,
} from "./bytes.js";
import { cursorRefused, seal, sealed } from "./cursor-seal.js";
import {
  basisOfCursor,
  type CursorBasis,
  chainSource,
  checkCursor,
  type EveryoneOpts,
  everyoneBasis,
  everyoneBudget,
  everyoneQuery,
  newPickState,
  type PickHead,
  type PickState,
  pickStateFromWire,
  pinAt,
  runPick,
  unfinished,
} from "./everyone.js";
import {
  advanceScan,
  type Budget,
  type EveryoneListState,
  everyoneTier,
  type FillState,
  fillFromEveryone,
  freshEveryoneList,
  type ScanTally,
} from "./everyone-list.js";

/**
 * A folder: its files-directory/1 record id, which is also its permanent link (`~efs/o/<directory>`) and the subject
 * of its entries' FOLDER bindings. The record's body is (creator, salt) and only its creator may publish it, so the
 * id names one folder of one owner forever. `openObject` tells a folder's id from a file's.
 */
export interface FolderRef {
  kind: "folder";
  directory: RecordId;
  /** The principal that created it (the record's word 0), where a read saw it: the `owner` efs.lens.place takes. */
  owner?: PrincipalId;
}
/**
 * A home: an address as a folder parent (design §12.5). Its entries are FOLDER bindings at the left-padded address,
 * the word the gateway's `/0x<address>/…` serves. A home always exists (any address but zero), so it has no record and
 * no creator: anyone may attach entries to anyone's address, and the Lens decides whose show.
 */
export interface HomeRef {
  kind: "home";
  /** The address, lowercase. */
  address: Address;
  /**
   * The address's own author identity at the read's block (the gateway's `Keys.principalFor`): the key principal of
   * a key account (an EIP-7702 account included), the Realm's contract principal of a contract (so a Safe's home
   * shows the Safe's own entries). Set where a read saw it: the `owner` efs.lens.place takes.
   *
   * It is true only as of that read's basis, and it can change: a counterfactual Safe's address is a key-principal
   * home until code is deployed there, then the contract's; an EOA that sets or clears an EIP-7702 delegation to
   * anything but the exact designator changes too. Never cache it across bases: read it again with the home.
   */
  owner?: PrincipalId;
}
/**
 * A shared path (contracts 382ca33, the shared-paths release): a registered topic as a place for named entries.
 * `/humanode/projects/` is `{ kind: "path", words: ["humanode", "projects"] }`, the folded words (a PlaceRef path).
 * Nobody owns it: its id is its words' topic id (pathId), anyone may enter a name there, and the Lens decides whose
 * entries show. It exists once its word pages and path records are registered; the write planners register what is
 * missing, parents first, in the same publication and before the entry. Its sub-paths are not rows of its listing
 * (topicChildren lists them), and its tags are another list.
 */
export interface PathRef {
  kind: "path";
  /** The folded words, root first: one or more words of the topic grammar, any depth (the chain has no cap). */
  words: readonly string[];
}
/** The shared root (`/`): the fixed, ownerless parent of top-level names and child marks, not a Directory record. */
export interface RootRef {
  kind: "root";
}
/** Where entries live: a folder (a files-directory/1 record), a home (an address), a shared path (a topic) or the shared root. */
export type ParentRef = FolderRef | HomeRef | PathRef | RootRef;
/** One name at one parent. */
export interface EntryRef {
  folder: ParentRef;
  name: string;
}
/** What a folder entry points at: a file (subject) or a folder (directory record). */
export type EntryTarget = FileRef | FolderRef;
/**
 * What a row is. In this generation the chain admits only files and folders as entries, so the kind is the Type:
 * - folder: a files-directory/1 record;
 * - file: a subject whose HEAD under this Lens is a Files revision;
 * - other: a subject with no Files HEAD under this Lens (an app's object, or a file no author in the Lens has a
 *   HEAD for);
 * - invalid: a row that breaks a Files rule (returned, never dropped).
 * A filter by Type id arrives with tag and topic views, where items of any Type appear.
 */
export type EntryKind = "folder" | "file" | "other" | "invalid";

export interface FolderRow {
  /** By an author who is not one of the Lens's listed authors, token or no token (S4: a lookup or a walk; S3a: a listing). */
  fromEveryone?: true;
  /**
   * How everyone's entry was chosen, where the token answered (`fromEveryone`): "save", the file with the newest save
   * (the highest admission among its BOUND heads from anyone); "placement", no candidate had a save, so the newest
   * BOUND entry at the name (a folder, a folder step's pick, or a file with no content).
   */
  by?: "save" | "placement";
  name: string;
  /** The entry's FOLDER position: (FOLDER, folder, keccak(name)). */
  position: Hex;
  kind: EntryKind;
  /**
   * The Type id of what the row shows: files-directory/1 for a folder, the HEAD revision's Type (files-root/1 or
   * files-child/1) for a file. Absent for other and invalid rows, and on lookupEntry's `selected` and resolvePath's
   * `entry` (a lookup reads no record header: openFile or openObject does).
   */
  typeId?: Hex;
  /** With `withSize`: a file's content length in bytes, from its HEAD revision (inline) or its descriptor. */
  size?: bigint;
  /** Null only for an invalid row whose target kind is not a file or a folder. */
  target: EntryTarget | null;
  /** The author whose entry this Lens shows at this name. */
  author: PrincipalId;
  /** The admission (ledger order) of the entry's latest change. */
  admission: bigint;
  /**
   * For file rows: the HEAD revision this Lens shows. Under a Lens with the token, the version is the listed authors'
   * first, then the newest BOUND head from anyone: `fromEveryone` and `author` then say whose.
   */
  head?: { record: RecordId; revision: bigint; author?: PrincipalId; fromEveryone?: true };
}

/**
 * The entry a Lens selects at a name (lookupEntry's `selected`, resolvePath's `entry.selected`): its row, plus which
 * binding it is. `revision` and `lensIndex` tell "following latest" (look the name up again) from "citing this entry"
 * (keep the author, the revision and the target): a later change by the same author has a higher revision, and a change
 * by an author earlier in the Lens a lower index.
 */
export interface SelectedEntry extends FolderRow {
  /**
   * The entry's binding revision (the author's statements at this name, counted; at least 1), as on its candidate. A
   * file's version is `head.revision`, another binding.
   */
  revision: bigint;
  /**
   * The selected author's position in the Lens the read used (0 = first; each principal once, at its first place), as
   * the chain's own selection names it. An entry the everyone token answered (`fromEveryone`) has the token's own
   * index: after every author.
   */
  lensIndex: number;
}

/** One author's live entry at a name. */
export interface EntryCandidate {
  author: PrincipalId;
  target: EntryTarget | null;
  /** When this author first placed something at this name (the binding's ordinal): lower is older. */
  firstBound: bigint;
  /** The admission of the entry's latest change. */
  admission: bigint;
  /** The entry's binding revision. */
  revision: bigint;
}

export type FolderCoverage =
  | { state: "COMPLETE" }
  /**
   * MORE_PAGES: `next` continues the listing. RESUMED: a page reached from a cursor is never proof of the whole
   * listing (the chain's law); with no `next`, the listing ended. LIMIT/GAS are folded into MORE_PAGES.
   */
  /**
   * INDEX_PARTIAL: a scan from the start ended, but the index cannot vouch that it saw every entry; the rows are
   * real, and there may be more.
   */
  | { state: "PARTIAL"; why: "MORE_PAGES" | "RESUMED" | "INDEX_PARTIAL" }
  /** The index could not vouch for the listing's coverage: the rows are real, but "that's all" is not known. */
  | { state: "UNKNOWN"; reason: Reason };

/** Continues a listing. Plain data; valid only for the same folder, Lens and kinds (MISUSE otherwise). */
export interface FolderCursor {
  v: 1;
  query: Hex;
  continuation: Hex;
  /**
   * Under a Lens ending with the everyone token, the listing's second tier: the names where the listed authors are
   * silent, read on from here (files/everyone-list.ts). Absent while the listed authors' pages are still being read.
   */
  everyone?: EveryoneListState;
  /** Under the token: the block every page of the listing is read at (the first call's). */
  at?: CursorBasis;
  /** Under the token: every listed-authors page so far was one the index vouched for (COMPLETE coverage). */
  vouched?: boolean;
  /** Under the token: raw inventory and counts before the listed-authors page at `continuation`. */
  listed?: ScanTally;
  /** Under the token: a listed-authors page's version fill, read on from here. */
  fill?: FillState;
  /**
   * Under the token: HMAC-SHA256 of the rest under this client's own key (files/cursor-seal.ts). A cursor changed in
   * any byte, or made by another client, is UNKNOWN CURSOR_REFUSED: list again from the start.
   */
  seal?: Hex;
}

export interface ListFolderOpts extends CallOpts {
  lens?: LensInput;
  /**
   * Only these kinds, from the one vocabulary of every view (core/kinds.ts): a kind a folder never holds (revision,
   * topic, record, address, subject) matches nothing; a string outside it is MISUSE. Rows of other kinds are counted in
   * `skipped.filtered`, never silently dropped.
   */
  kinds?: readonly ViewKind[];
  /** Rows the chain returns per page, before filtering (default 50, at most 64). */
  limit?: number;
  /**
   * Also read each file's size: one more read per file row (its revision's head words), and one more round trip for
   * files stored under a descriptor (its length word). Off by default; a size can also come from openFile later.
   */
  withSize?: boolean;
  cursor?: FolderCursor;
  /**
   * Under a Lens ending with the everyone token: the most reads one page makes for everyone (the place list's
   * entries, each name's pick, each row's read-back, listed files' versions from anyone), default
   * DEFAULT_EVERYONE_BUDGET. Not a cap: read on from `next`. Ignored under a Lens without the token.
   */
  budget?: number;
}

export type FolderPage =
  | {
      kind: "efs.folderPage";
      status: "PRESENT";
      /** The listed parent. A Directory or home carries its owner; the shared root and paths have none. */
      folder: ParentRef;
      rows: readonly FolderRow[];
      /**
       * hidden: names an earlier author in the Lens removed with hide (a mask), so nothing shows there. filtered: rows
       * the `kinds` filter left out. Neither is ever "absent".
       */
      skipped: { hidden: number; filtered: number };
      /** COMPLETE only for a listing scanned from its start to its end on one page. An empty PARTIAL page means "keep reading". */
      coverage: FolderCoverage;
      next?: FolderCursor;
      /**
       * How many times this page was read again because its readers disagreed about the chain's state at one block
       * (BASIS_STALE between calls). Absent when none. Every attempt is in `evidence.attempts`. On a real chain this
       * should stay absent: a count here means the endpoint answered one block hash from two states.
       */
      rereads?: number;
      basis: Basis;
      evidence: Evidence;
    }
  | {
      kind: "efs.folderPage";
      /**
       * ABSENT_PROVEN: no such folder (no files-directory/1 record): never "an empty folder". INVALID: the record is
       * not a folder, or the reader refused. UNKNOWN: nothing decided (a cursor gone stale is BASIS_STALE, retry
       * after-replan: list from the start).
       */
      status: "ABSENT_PROVEN" | "UNKNOWN" | "INVALID";
      folder: ParentRef;
      reason: Reason;
      /**
       * How many times this page was read again because its readers disagreed about the chain's state at one block
       * (BASIS_STALE between calls). Absent when none. Every attempt is in `evidence.attempts`. On a real chain this
       * should stay absent: a count here means the endpoint answered one block hash from two states.
       */
      rereads?: number;
      basis?: Basis;
      evidence: Evidence;
    };

export type EntryLookup =
  | {
      kind: "efs.entry";
      status: "PRESENT";
      /** The selected entry is by an author who is not one of the Lens's listed authors, token or no token. */
      fromEveryone?: true;
      /** With `fromEveryone`: how it was chosen (FolderRow.by). */
      by?: "save" | "placement";
      entry: EntryRef;
      /** The Lens's choice: the first author in Lens order with a bound entry, with its revision and Lens index. */
      selected: SelectedEntry;
      /**
       * Every author in the Lens with a bound entry at this name, in Lens order. Each carries `firstBound`, so an app
       * that shows same-named entries as a list can order them by when each was first placed. The Lens's authors only:
       * everyone's entries are not listed here (none when the token answered: the authors were silent).
       */
      candidates: readonly EntryCandidate[];
      /** More than one author in the Lens has an entry here. */
      conflict: boolean;
      basis: Basis;
      evidence: Evidence;
    }
  | {
      kind: "efs.entry";
      /** An author in the Lens removed this name with hide, before any bound entry: nothing shows here. */
      status: "MASKED";
      entry: EntryRef;
      by: PrincipalId;
      /** Entries behind the mask, in Lens order: present, but this Lens does not show them. */
      candidates: readonly EntryCandidate[];
      conflict: boolean;
      basis: Basis;
      evidence: Evidence;
    }
  | {
      kind: "efs.entry";
      status: "ABSENT_PROVEN";
      entry: EntryRef;
      basis: Basis;
      evidence: Evidence;
    }
  | {
      kind: "efs.entry";
      status: "UNKNOWN" | "INVALID";
      entry: EntryRef;
      reason: Reason;
      basis?: Basis;
      evidence: Evidence;
    };

export interface PathStep {
  folder: ParentRef;
  name: string;
  author: PrincipalId;
  target: EntryTarget;
  /** The step came through the everyone token (FolderRow.fromEveryone), chosen `by` save or placement. */
  fromEveryone?: true;
  by?: "save" | "placement";
}

export type PathResolution =
  | {
      kind: "efs.path";
      status: "PRESENT";
      target: EntryTarget;
      /** The last segment's lookup: the Lens's choice, and every candidate at that name. */
      entry: Extract<EntryLookup, { status: "PRESENT" }>;
      /** Each segment as this Lens resolved it, with its author (so "whose /photos" is answerable). */
      chain: readonly PathStep[];
      basis: Basis;
      evidence: Evidence;
    }
  | {
      kind: "efs.path";
      /** Segment `segment` (0-based) has no entry under this Lens, or an author in the Lens removed it with hide. */
      status: "ABSENT_PROVEN" | "MASKED";
      segment: number;
      chain: readonly PathStep[];
      basis: Basis;
      evidence: Evidence;
    }
  | {
      kind: "efs.path";
      /** Segment `segment` is a file (or another non-folder), so the path cannot continue below it. */
      status: "NOT_A_FOLDER";
      segment: number;
      chain: readonly PathStep[];
      basis: Basis;
      evidence: Evidence;
    }
  | {
      kind: "efs.path";
      status: "INVALID";
      /** The segment that is not a files-name/3 name (`rule`), or the reader refused. */
      segment?: number;
      rule?: NameRule;
      reason: Reason;
      basis?: Basis;
      evidence: Evidence;
    }
  | {
      kind: "efs.path";
      status: "UNKNOWN";
      segment?: number;
      reason: Reason;
      basis?: Basis;
      evidence: Evidence;
    };

/** @internal The largest `limit` (rows per page): one page's rows fit one Lens resolution (64 coordinates) and one header read (maxReadIds). */
export const MAX_LIST_LIMIT = 64;
// The last candidate may need to check every earlier author before encoding the page. On wide
// Lenses 1M can run out mid-row; keep the smaller reserve on narrow ones for low-cap endpoints.
const pageGasReserve = (authors: number) => (authors > 32 ? 2_000_000n : 1_000_000n);
const SCAN_EXHAUSTED = 1;
const SCAN_LIMIT = 2;
const SCAN_GAS = 3;
// FilesPageReader Query fields and row kinds (src/readers/FilesPageReader.sol).
const F_NAME = 1;
const F_HEADER = 2;
const F_KIND = 4;
const ROW_WHITEOUT = 3;
const ROW_INVALID = 4;
const TARGET_RECORD = FILES.targetKind.RECORD;
const TARGET_SUBJECT = FILES.targetKind.SUBJECT;
const ZERO = `0x${"0".repeat(64)}` as Hex;

/**
 * @internal The word a parent's entries are keyed by: a folder's record id, a home's left-padded address, a shared
 * path's topic id or the fixed shared root.
 */
export const parentSubject = (efs: Pick<Efs, "deployment">, p: ParentRef): Hex =>
  p.kind === "root"
    ? ROOT_PLACE
    : p.kind === "home"
      ? (keyPrincipal(p.address) as Hex)
      : p.kind === "path"
        ? lower(pathId(topicTypesOf(efs.deployment), p.words))
        : lower(p.directory);

/** @internal The FOLDER position of `name` in `folder`. */
export const entryPosition = (
  efs: Pick<Efs, "deployment">,
  folder: ParentRef,
  nameBytes: Uint8Array,
): Hex => positionKey(PURPOSES.folder, parentSubject(efs, folder), keccak256(nameBytes));

/** @internal A binding target as a typed ref. */
/** @internal A record read for an id, by this client's deployment. */
export const recordCallOf = (efs: Pick<Efs, "deployment">, id: Hex): CallRequest =>
  recordCall(efs.deployment, lower(id));
export const targetRef = (targetKind: number, target: Hex): EntryTarget | null =>
  targetKind === TARGET_RECORD
    ? { kind: "folder", directory: lower(target) as RecordId }
    : targetKind === TARGET_SUBJECT
      ? { kind: "file", subject: lower(target) as SubjectId }
      : null;

/**
 * @internal A parent as the reads key it (lowercase, no owner), or MISUSE: a folder is `{ kind: "folder", directory }`,
 * a home `{ kind: "home", address }` with a nonzero 20-byte address (the kernel never admits a zero subject), and a
 * shared path `{ kind: "path", words }`: one or more words (any depth, as the chain), each already folded and in the
 * topic grammar.
 */
export const checkParent = (p: ParentRef): ParentRef => {
  // A parsed link looks like a parent (a HomeLink is a home with names): reading it as one would drop its names and
  // its suggested view without a word (PM 2026-12-08). Open a link with openPath, which asks about the suggestion.
  const q = p as unknown as { suggested?: unknown; names?: unknown } | null;
  if (
    q !== null &&
    typeof q === "object" &&
    (q.suggested !== undefined || (Array.isArray(q.names) && q.names.length > 0))
  )
    throw misuse(
      "a link is not a parent: open a path or home link with openPath (its names and suggested view would be dropped here)",
    );
  if (p?.kind === "root") {
    if (Object.keys(p).some((k) => k !== "kind"))
      throw misuse("the shared root is { kind: 'root' } with no other fields");
    return { kind: "root" };
  }
  if (p?.kind === "path") {
    const words = (p as { words?: unknown }).words;
    // No depth cap: the chain registers a path of any depth, so a read never refuses one it accepts.
    if (!Array.isArray(words) || words.length === 0)
      throw misuse(
        "a shared path is { kind: 'path', words }: at least one folded word, root first",
      );
    words.forEach((w: unknown, i) => {
      const c = typeof w === "string" ? checkWord(w) : null;
      if (!c?.ok)
        throw misuse(
          `shared path word ${i} is not a topic word${c && !c.ok ? ` (${c.rule})` : ""}`,
          { segment: i },
        );
    });
    return { kind: "path", words: [...(words as string[])] };
  }
  if (p?.kind === "home") {
    if (!/^0x[0-9a-fA-F]{40}$/.test(p.address ?? "") || /^0x0{40}$/.test(p.address))
      throw misuse("a home is { kind: 'home', address: <a nonzero 20-byte address> }");
    return { kind: "home", address: lower(p.address) as Address };
  }
  if (p?.kind !== "folder" || !/^0x[0-9a-fA-F]{64}$/.test(p.directory ?? ""))
    throw misuse(
      "a folder is { kind: 'folder', directory: <files-directory/1 record id> }, a home { kind: 'home', address }, a shared path { kind: 'path', words } or the shared root { kind: 'root' }",
    );
  // A record id is a keccak-256 output: one with 12 leading zero bytes is an address (a home), never a folder.
  if (/^0x0{24}/.test(p.directory))
    throw misuse("that id is an address-shaped word: a home is { kind: 'home', address }");
  if (lower(p.directory) === ROOT_PLACE)
    throw misuse("the shared root is { kind: 'root' }, not a Directory");
  return { kind: "folder", directory: lower(p.directory) as RecordId };
};

/** @internal Only root and home have a recognizable subject. All others need a checked record. */
export const fixedParent = (word: Hex): RootRef | HomeRef | null =>
  word === ROOT_PLACE
    ? { kind: "root" }
    : /^0x0{24}/.test(word) && !/^0x0{64}$/.test(word)
      ? { kind: "home", address: `0x${word.slice(26)}` as Address }
      : null;
/** @internal Where a read at a parent is, for a ViewLens's place check: a created folder can't be checked cheaply. */
const parentAt = (p: ParentRef) =>
  p.kind === "path" ? { words: p.words } : p.kind === "home" ? { address: p.address } : undefined;
/**
 * @internal A read's Lens, split (splitLens): MISUSE for a wrong shape, a Lens of no authors and no token, or one past
 * the Lens size (authors only). The caller answers the token (`everyone`) before it reads.
 */
const lensOf = (efs: Efs, lens: LensInput | undefined, at: ParentRef, what: string): LensSplit => {
  if (at.kind === "root") refuseViewLens(lens, what);
  else checkViewLensAt(lens, parentAt(at), what);
  const split = splitLens(lensArg(efs, lens));
  if (!split.everyone && split.authors.length === 0) throw misuse(NO_AUTHORS);
  checkLensSize(efs, split.authors.length);
  return split;
};
const failed = (out: { ok: false; reason: Reason } | undefined): Step<never> => ({
  ok: false,
  retryElsewhere: true,
  reason: out ? out.reason : reason("RPC_UNAVAILABLE", "transient"),
});
const badReply = (what: string): Step<never> => ({
  ok: false,
  retryElsewhere: true,
  reason: reason("RPC_ERROR", "transient", `${what} did not decode`),
});

/** @internal */
export type FolderRecord =
  | { status: "PRESENT"; directory: boolean; owner: PrincipalId }
  | { status: "ABSENT_PROVEN" };

/**
 * Verified folder owners by directory record id, per client. A files-directory/1 id commits to its Type and its body
 * (creator, salt), so an owner read from a hash-checked body is never stale.
 */
const OWNERS = new WeakMap<Efs, Map<string, PrincipalId>>();
const ownersOf = (efs: Efs): Map<string, PrincipalId> => {
  let m = OWNERS.get(efs);
  if (!m) {
    m = new Map();
    OWNERS.set(efs, m);
  }
  return m;
};
/**
 * A folder id read with LedgerReads.record, its body hash-checked with its own Type (decodeRecord): whether it is a
 * files-directory/1 record and, when it is, its owner (the body's first word), never taken from an unchecked header.
 */
/** @internal (also the folder planners' parent check, src/files/entries.ts) */
export function decodeFolderRecord(efs: Efs, id: Hex, out: Outcome): Step<FolderRecord> {
  const r = decodeRecord(id, out);
  if (!r.ok) return r;
  const rec = r.value;
  if (rec.status === "ABSENT_PROVEN") return { ok: true, value: { status: "ABSENT_PROVEN" } };
  if (rec.status !== "PRESENT" || !rec.body) return badReply(`record (${rec.status})`);
  const dirType = lower(efs.deployment.typeIds["files-directory/1"] as Hex);
  const directory = rec.typeId === dirType && rec.body.length === 64;
  const owner = lower(bytesToHex(rec.body.subarray(0, 32))) as PrincipalId;
  if (directory) ownersOf(efs).set(lower(id), owner);
  return { ok: true, value: { status: "PRESENT", directory, owner } };
}

/** @internal The ledger's records call for folder ids: whether each is a files-directory/1 record, and its subject. */
const recordsCall = (efs: Efs, ids: readonly Hex[]) => ({
  to: efs.deployment.readers.ledgerViews,
  data: encodeFunctionData({
    abi: ledgerViewsAbi,
    functionName: "records",
    args: [efs.deployment.ledger, ids as Hex[]],
  }),
});

/**
 * @internal A deployless eth_call that answers `Keys.principalFor`'s inputs for `address` at the call's block: a zero
 * word first (EIP-3541 refuses returned code that starts with 0xEF), the code size, then the code's first 3 bytes.
 * `PUSH20 a; EXTCODESIZE; PUSH1 0x20; MSTORE; PUSH1 3; PUSH1 0; PUSH1 0x40; PUSH20 a; EXTCODECOPY; PUSH1 0x60;
 * PUSH1 0; RETURN`.
 */
export const principalProbe = (address: Address): CallRequest => {
  const a = address.slice(2).toLowerCase();
  return { data: `0x73${a}3b602052600360006040${`73${a}3c`}60606000f3` as Hex };
};
/** @internal The author identity `principalProbe` describes (the gateway's Keys.principalFor). */
export const decodePrincipal = (efs: Efs, address: Address, out: Outcome): Step<PrincipalId> => {
  if (!out?.ok) return failed(out);
  const r = String(out.result);
  if (!/^0x[0-9a-fA-F]{192}$/.test(r) || !/^0x0{64}/.test(r)) return badReply("the code probe");
  const size = BigInt(`0x${r.slice(66, 130)}`);
  const prefix = r.slice(130, 136).toLowerCase();
  // No code, or exactly the 23-byte EIP-7702 designator `ef0100 ‖ address`: the signing key's own namespace.
  if (size === 0n || (size === 23n && prefix === "ef0100"))
    return { ok: true, value: keyPrincipal(address) };
  return { ok: true, value: contractPrincipal(efs.deployment.realmOrigin, address) };
};
/**
 * @internal The call that proves a parent and names its owner: a folder's record, a home's code probe, a shared
 * path's own record (its word page, or its last path record).
 */
export const parentCall = (efs: Efs, p: Exclude<ParentRef, RootRef>): CallRequest =>
  p.kind === "home" ? principalProbe(p.address) : recordCall(efs.deployment, parentSubject(efs, p));
// The shared root always exists, with neither record nor owner to look up.
const parentCalls = (efs: Efs, p: ParentRef): CallRequest[] =>
  p.kind === "root" ? [] : [parentCall(efs, p)];
/**
 * @internal `parentCall`'s answer: PRESENT with the owner (a folder's creator, a home's author identity; a shared path
 * has none), ABSENT_PROVEN (no record has a folder's id; a shared path not registered) or NOT_A_FOLDER (a record of
 * another Type). A home is always PRESENT.
 */
export const decodeParent = (
  efs: Efs,
  p: ParentRef,
  out: Outcome,
): Step<
  | { status: "PRESENT"; owner?: PrincipalId }
  | { status: "ABSENT_PROVEN" }
  | { status: "NOT_A_FOLDER" }
> => {
  if (p.kind === "root") return { ok: true, value: { status: "PRESENT" } };
  if (p.kind === "home") {
    const o = decodePrincipal(efs, p.address, out);
    return o.ok ? { ok: true, value: { status: "PRESENT", owner: o.value } } : o;
  }
  if (p.kind === "path") {
    const r = decodeRecord(parentSubject(efs, p), out);
    if (!r.ok) return r;
    if (r.value.status === "ABSENT_PROVEN") return { ok: true, value: { status: "ABSENT_PROVEN" } };
    if (r.value.status !== "PRESENT") return badReply(`record (${r.value.status})`);
    const t = topicTypesOf(efs.deployment);
    const want = p.words.length === 1 ? t.word : t.path;
    // A topic id commits to its Type, so another Type here is a reply a sound node can't give.
    if (lower(r.value.typeId as Hex) !== want) return badReply("the shared path's record");
    return { ok: true, value: { status: "PRESENT" } };
  }
  const r = decodeFolderRecord(efs, p.directory, out);
  if (!r.ok) return r;
  const x = r.value;
  if (x.status === "ABSENT_PROVEN") return { ok: true, value: { status: "ABSENT_PROVEN" } };
  if (!x.directory) return { ok: true, value: { status: "NOT_A_FOLDER" } };
  return { ok: true, value: { status: "PRESENT", owner: x.owner } };
};

/** @internal INVALID, retry "transient": no record has a folder's id at this read's block. */
const noRecord = (basis: Basis): Reason =>
  reason("NO_RECORD", "transient", `no record has this id at block ${basis.blockNumber}`);

/**
 * A reader's refusal status (null when the status is a served one). BASIS_STALE is the chain moving between reads: an
 * UNKNOWN to read again. Every other refusal is one the SDK's well-formed query can't earn from a sound reader (it
 * sends at most 64 principals, a page of at most 64 rows, the pinned layout, no tag query), so it is this endpoint's
 * fault: fail over, never "this can never work".
 */
type Refusal =
  | { failOver: true; reason: Reason }
  | { failOver: false; status: "UNKNOWN"; reason: Reason };
function refusal(code: number, what: string): Refusal | null {
  const st = chainStatus(code);
  if (st === "PRESENT" || st === "ABSENT_PROVEN" || st === "MASKED") return null;
  if (st === "BASIS_STALE")
    return {
      failOver: false,
      status: "UNKNOWN",
      reason: reason(
        "BASIS_STALE",
        "after-replan",
        `${what}: the basis moved; read again from the start`,
      ),
    };
  return { failOver: true, reason: reason("RPC_ERROR", "transient", `${what} answered ${st}`) };
}
const failOver = (r: Reason): Step<never> => ({ ok: false, retryElsewhere: true, reason: r });

/** Strict UTF-8 (the name rule admits only well-formed UTF-8); null when malformed. */
const decodeName = (hex: Hex): string | null => decodeScalars(hexToBytes(hex))?.text ?? null;

type RawRow = {
  position: Hex;
  name: Hex;
  targetKind: number;
  target: Hex;
  headRecord: Hex;
  headRevision: bigint;
  admission: bigint;
  headerWord0: Hex;
  rowKind: number;
};

/** A reader row's kind: folder, file (a Files HEAD under the Lens), other (no HEAD), or invalid. */
const rowKind = (r: RawRow): EntryKind => {
  if (r.rowKind === ROW_INVALID) return "invalid";
  if (r.targetKind === TARGET_RECORD) return "folder";
  if (r.targetKind === TARGET_SUBJECT) return r.headRecord === ZERO ? "other" : "file";
  return "invalid";
};

const toRow = (r: RawRow, author: PrincipalId): FolderRow | null => {
  const name = decodeName(r.name);
  const kind = name === null ? "invalid" : rowKind(r);
  const target = targetRef(r.targetKind, r.target);
  return {
    name: name ?? "",
    position: lower(r.position),
    kind: target === null ? "invalid" : kind,
    target,
    author,
    admission: BigInt(r.admission),
    ...(kind === "file"
      ? { head: { record: lower(r.headRecord) as RecordId, revision: BigInt(r.headRevision) } }
      : {}),
  };
};

/** @internal A listing's cursor query: the folder, the Lens with its token (lensKey) and the kinds. */
export const listingQuery = (
  efs: Efs,
  folder: ParentRef,
  principals: readonly string[],
  kinds: readonly string[],
): Hex => queryOf(efs, folder, principals, kinds);
const queryOf = (
  efs: Efs,
  folder: ParentRef,
  /** lensKey: the Lens with its token, so [A] and [A, everyone] never share a cursor. */
  principals: readonly string[],
  kinds: readonly string[],
): Hex =>
  keccak256(
    utf8Encode(
      JSON.stringify([
        "efs-sdk/folder-cursor/1",
        // The chain and Realm: one ledger address serves every chain (CREATE3), so a folder id alone is not enough.
        efs.deployment.chainId,
        efs.deployment.realmId,
        parentSubject(efs, folder),
        principals,
        [...kinds].sort(),
      ]),
    ),
  );

/** @internal */
export const subjectInfoCall = (efs: Efs, subject: Hex): CallRequest => ({
  to: efs.deployment.readers.ledgerReads,
  data: encodeFunctionData({
    abi: ledgerReadsAbi,
    functionName: "subjectInfo",
    args: [efs.deployment.ledger, subject],
  }),
});
const bodySliceCall = (efs: Efs, id: Hex, offset: number, length: number): CallRequest => ({
  to: efs.deployment.readers.ledgerReads,
  data: encodeFunctionData({
    abi: ledgerReadsAbi,
    functionName: "bodySlice",
    args: [efs.deployment.ledger, id, offset, length],
  }),
});
/** @internal */
export type Outcome = Awaited<ReturnType<typeof callsAt>>[number] | undefined;
/** @internal The subject's creator, or null when the subject was never created. */
export const decodeCreator = (out: Outcome): Step<PrincipalId | null> => {
  if (!out?.ok) return failed(out);
  try {
    const [st, , creator] = decodeFunctionResult({
      abi: ledgerReadsAbi,
      functionName: "subjectInfo",
      data: out.result as Hex,
    }) as unknown as [number, bigint, Hex];
    const cs = chainStatus(st);
    if (cs === "ABSENT_PROVEN") return { ok: true, value: null };
    if (cs !== "PRESENT") return badReply(`subjectInfo (${cs})`);
    return { ok: true, value: lower(creator) as PrincipalId };
  } catch {
    return badReply("subjectInfo");
  }
};
const decodeSlice = (out: Outcome): Step<Uint8Array> => {
  if (!out?.ok) return failed(out);
  try {
    const [st, body] = decodeFunctionResult({
      abi: ledgerReadsAbi,
      functionName: "bodySlice",
      data: out.result as Hex,
    }) as unknown as [number, Hex];
    if (chainStatus(st) !== "PRESENT") return badReply("bodySlice (status)");
    return { ok: true, value: hexToBytes(body) };
  } catch {
    return badReply("bodySlice");
  }
};
const wordAt = (b: Uint8Array, i: number): Hex | undefined =>
  b.length >= (i + 1) * 32 ? (bytesToHex(b.subarray(i * 32, (i + 1) * 32)) as Hex) : undefined;

/**
 * The details a page's rows carry beyond the reader's: each file's HEAD revision Type and, with `withSize`, each
 * file's size (folders' owners come with their records). Mutates `rows`.
 */
export async function pageDetails(
  ctx: Ctx,
  s: Session,
  basis: Basis,
  rows: FolderRow[],
  withSize: boolean,
): Promise<Step<null>> {
  const efs = ctx.efs;
  const t = efs.deployment.typeIds as Record<string, Hex>;
  const rootType = lower(t["files-root/1"] as Hex);
  const childType = lower(t["files-child/1"] as Hex);
  const dirType = lower(t["files-directory/1"] as Hex);
  const files = rows.filter((r) => r.kind === "file" && r.head);
  for (const r of rows) if (r.kind === "folder") r.typeId = dirType;
  const calls: CallRequest[] = [];
  const headIds = files.map((r) => (r.head as { record: Hex }).record);
  const ri = headIds.length > 0 ? calls.push(recordsCall(efs, headIds)) - 1 : -1;
  const si = calls.length;
  if (withSize) for (const id of headIds) calls.push(bodySliceCall(efs, id, 0, 128));
  if (calls.length === 0) return { ok: true, value: null };
  ctx.requests += calls.length;
  const outs = await callsAt(s, basis, calls);
  const lengths: (number | undefined)[] = [];
  if (ri >= 0) {
    const out = outs[ri];
    if (!out?.ok) return failed(out);
    let statuses: readonly number[];
    let headers: readonly { typeId: Hex; length: number }[];
    try {
      [statuses, headers] = decodeFunctionResult({
        abi: ledgerViewsAbi,
        functionName: "records",
        data: out.result as Hex,
      }) as unknown as [number[], { typeId: Hex; length: number }[]];
    } catch {
      return badReply("records");
    }
    if (statuses.length !== files.length || headers.length !== files.length)
      return badReply("records (one per id)");
    for (const [i, r] of files.entries()) {
      const h = headers[i] as { typeId: Hex; length: number };
      if (chainStatus(statuses[i] as number) !== "PRESENT")
        return badReply("records (a HEAD revision)");
      r.typeId = lower(h.typeId);
      lengths.push(Number(h.length));
    }
  }
  if (!withSize || files.length === 0) return { ok: true, value: null };
  // Inline revisions: the size is the body after the revision's header. Descriptors: their length word (word 4).
  const later: { row: FolderRow; descriptor: Hex }[] = [];
  for (const [i, r] of files.entries()) {
    const slice = decodeSlice(outs[si + i]);
    if (!slice.ok) return slice;
    const child = r.typeId === childType;
    if (!child && r.typeId !== rootType) continue;
    const form = wordAt(slice.value, child ? 2 : 1);
    const length = lengths[i] as number;
    const header = child ? 96 : 64;
    if (form !== undefined && BigInt(form) === 0n) r.size = BigInt(Math.max(0, length - header));
    else if (form !== undefined && BigInt(form) === 1n) {
      const descriptor = wordAt(slice.value, child ? 3 : 2);
      if (descriptor) later.push({ row: r, descriptor });
    }
  }
  if (later.length > 0) {
    ctx.requests += later.length;
    const outs2 = await callsAt(
      s,
      basis,
      later.map((x) => bodySliceCall(efs, x.descriptor, 128, 32)),
    );
    for (const [i, x] of later.entries()) {
      const slice = decodeSlice(outs2[i]);
      if (!slice.ok) return slice;
      const w = wordAt(slice.value, 0);
      if (w !== undefined) x.row.size = BigInt(w);
    }
  }
  return { ok: true, value: null };
}

/**
 * One page of a folder's entries under a Lens, read at one block. Names an earlier author removed with hide are
 * counted (`skipped.hidden`), and rows the `kinds` filter leaves out are counted (`skipped.filtered`): neither ever
 * reads as "nothing here". COMPLETE only when the whole listing was scanned from its start on this page.
 */
export async function listFolder(
  efs: Efs,
  folder: ParentRef,
  o: ListFolderOpts = {},
): Promise<FolderPage> {
  // BASIS_STALE means the readers saw the chain move between calls: read the page again at a fresh basis, a bounded
  // number of times. A cursor the page reader itself refuses as stale is the caller's to restart; one refused only
  // by a follow-up read is still good, so that page is read again too.
  const attempts: Evidence["attempts"][number][] = [];
  let requests = 0;
  for (let attempt = 1; ; attempt++) {
    const page = await listFolderTiers(efs, folder, o);
    attempts.push(...page.evidence.attempts);
    requests += page.evidence.requests;
    const stale = page.status === "UNKNOWN" && page.reason.code === "BASIS_STALE";
    if (!stale || attempt >= 3 || (o.cursor && !rereadable.has(page.reason)))
      return attempt === 1
        ? page
        : { ...page, rereads: attempt - 1, evidence: { attempts, requests } };
  }
}

/**
 * listFolder's tiers. A Lens without the token: listFolderOnce (a `budget` is ignored). With it (S3a): every page at
 * the first call's block (the sealed cursor's `at`): the listed authors' pages first (as a Lens of them alone lists
 * them; a listed file with no listed version takes its version from anyone), then the names where they are silent,
 * each picked as lookupEntry picks it (files/everyone-list.ts). The last page (no `next`) is COMPLETE when every
 * listed-authors page was one the index vouched for: the pages from the first are then the whole listing at `at`.
 */
async function listFolderTiers(
  efs: Efs,
  folder: ParentRef,
  o: ListFolderOpts,
): Promise<FolderPage> {
  const dir = checkParent(folder);
  const split = lensOf(efs, o.lens, dir, "listFolder");
  if (!split.everyone) {
    const { budget: _ignored, ...rest } = o;
    return listFolderOnce(efs, dir, rest);
  }
  const kinds: ViewKind[] = o.kinds === undefined ? [] : checkKinds(o.kinds);
  const limit = o.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIST_LIMIT)
    throw misuse(`limit is a whole number from 1 to ${MAX_LIST_LIMIT}`);
  const budget = everyoneBudget(o.budget, "listFolder");
  const query = queryOf(efs, dir, lensKey(split), kinds);
  const c = o.cursor;
  if (c && (c.v !== 1 || c.query !== query))
    throw misuse("this cursor continues another listing (another folder, Lens or kinds)");
  const refused = (r: Reason, evidence: Evidence): FolderPage => ({
    kind: "efs.folderPage",
    status: "UNKNOWN",
    folder: dir,
    // A call at a cursor's block that the node answers as pruned (the probe found it served): read again from the start.
    reason: c ? staleIfPruned(r) : r,
    evidence,
  });
  if (c && (!sealed(efs, c) || !c.at)) return refused(cursorRefused(), NONE);
  const pin = await pinAt(efs, c?.at, o);
  if (!pin.ok) return refused(pin.reason, pin.evidence);
  const basis = pin.basis;
  const ctx: Ctx = { efs, requests: pin.evidence.requests };
  const left: Budget = { n: budget, moved: false };
  let vouched = c ? c.vouched === true : true;
  const cursorOf = (
    rest: Pick<FolderCursor, "everyone" | "fill" | "listed"> & { continuation?: Hex },
  ) =>
    seal(efs, {
      v: 1 as const,
      query,
      continuation: rest.continuation ?? ("0x" as Hex),
      at: basisOfCursor(basis),
      vouched,
      ...(rest.listed ? { listed: rest.listed } : {}),
      ...(rest.everyone ? { everyone: rest.everyone } : {}),
      ...(rest.fill ? { fill: rest.fill } : {}),
    }) as FolderCursor;
  const unfinishedAt = (next: FolderCursor) => ({
    ...reason(
      "UNFINISHED",
      "transient",
      "a pick was not read to its end within the budget: read on from next",
    ),
    code: "UNFINISHED" as const,
    retry: "transient" as const,
    next,
  });
  const attempts: Evidence["attempts"][number][] = [...pin.evidence.attempts];
  const evidence = (): Evidence => ({ attempts, requests: ctx.requests });
  if (split.authors.length > 0 && !c?.everyone) {
    // Tier 1: the listed authors' entries, under their own query, at the listing's block.
    const inner = queryOf(efs, dir, lensKey({ authors: split.authors, everyone: false }), kinds);
    const { budget: _b, cursor: _c, ...rest } = o;
    const out: { vouched: boolean; scan?: ScanTally } = { vouched: false };
    const page = await listFolderOnce(
      efs,
      dir,
      {
        ...rest,
        lens: { principals: split.authors },
        ...(c ? { cursor: { v: 1, query: inner, continuation: c.continuation } } : {}),
      },
      { basis, before: c?.listed, out },
    );
    attempts.push(...page.evidence.attempts);
    ctx.requests += page.evidence.requests;
    if (page.status !== "PRESENT") return { ...page, evidence: evidence() };
    const scan = out.scan as ScanTally;
    vouched = vouched && out.vouched;
    const r = await onEndpoint(
      efs._internal.pool,
      (s) =>
        fillFromEveryone(
          ctx,
          s,
          basis,
          split,
          page.rows,
          c?.fill,
          { ...left },
          o.withSize === true,
        ),
      o,
    );
    attempts.push(...r.attempts);
    if (!r.ok) return { ...refused(r.reason, evidence()), basis };
    if (!r.value.done)
      return {
        ...refused(
          unfinishedAt(
            cursorOf({
              continuation: c?.continuation ?? ("0x" as Hex),
              fill: r.value.fill,
              // Reread this page at the same inventory, counting it only once the fill finishes.
              listed: c?.listed ?? { ...scan, scanned: "0", selected: "0" },
            }),
          ),
          evidence(),
        ),
        basis,
      };
    const next = page.next
      ? cursorOf({ continuation: page.next.continuation, listed: scan })
      : cursorOf({ everyone: freshEveryoneList() });
    // Tier 2 follows: this page is never the end.
    const coverage: FolderCoverage =
      page.coverage.state === "UNKNOWN" ? page.coverage : { state: "PARTIAL", why: "MORE_PAGES" };
    const filled = r.value.rows;
    const rows = kinds.length ? filled.filter((row) => kinds.includes(row.kind)) : filled;
    const skipped = {
      hidden: page.skipped.hidden,
      filtered: page.skipped.filtered + page.rows.length - rows.length,
    };
    return { ...page, rows, skipped, coverage, next, evidence: evidence() };
  }
  // Tier 2: everyone's names where the listed authors are silent.
  const subject = parentSubject(efs, dir);
  if (!efs.deployment.readers.topicEveryone)
    return refused(
      reason(
        "UNSUPPORTED_PROFILE",
        "never",
        "this deployment names no everyone reader: no list of a folder's names from anyone",
      ),
      evidence(),
    );
  type Tier = {
    rows: FolderRow[];
    filtered: number;
    state: EveryoneListState;
    end: boolean;
    stopped: boolean;
  };
  const r = await onEndpoint<
    { tier: Tier; folder: ParentRef } | { refused: Reason; status: "ABSENT_PROVEN" | "INVALID" }
  >(
    efs._internal.pool,
    async (s) => {
      // The folder itself, as listFolder checks it.
      const checks = parentCalls(efs, dir);
      ctx.requests += checks.length;
      const [rec] = checks.length ? await callsAt(s, basis, checks) : [];
      const self = decodeParent(efs, dir, rec);
      if (!self.ok) return self;
      if (self.value.status === "ABSENT_PROVEN")
        return {
          ok: true,
          value: {
            status: "ABSENT_PROVEN",
            refused: reason("NOT_YET_DECIDABLE", "never", "no folder has this id"),
          },
        };
      if (self.value.status !== "PRESENT")
        return {
          ok: true,
          value: {
            status: "INVALID",
            refused: reason(
              "UNSUPPORTED_PROFILE",
              "never",
              "this record is not a files-directory/1 folder",
            ),
          },
        };
      const owner = self.value.owner;
      const t = await everyoneTier(
        ctx,
        s,
        basis,
        subject,
        split,
        { kinds, limit, withSize: o.withSize === true },
        c?.everyone ?? freshEveryoneList(),
        // A fresh budget each endpoint attempt: a failed one's reads were not this call's answer.
        { ...left },
      );
      if (!t.ok) return t;
      return { ok: true, value: { tier: t.value, folder: owner ? { ...dir, owner } : dir } };
    },
    o,
  );
  attempts.push(...r.attempts);
  if (!r.ok) return { ...refused(r.reason, evidence()), basis };
  const v = r.value;
  if ("refused" in v)
    return {
      kind: "efs.folderPage",
      status: v.status,
      folder: dir,
      reason: v.refused,
      basis,
      evidence: evidence(),
    };
  const t = v.tier;
  const next = cursorOf({ everyone: t.state });
  // The budget ran out before any name was final: nothing to show yet, never "nothing here".
  if (t.stopped && t.rows.length === 0 && t.filtered === 0)
    return { ...refused(unfinishedAt(next), evidence()), folder: v.folder, basis };
  const coverage: FolderCoverage = !t.end
    ? { state: "PARTIAL", why: "MORE_PAGES" }
    : vouched
      ? { state: "COMPLETE" }
      : { state: "PARTIAL", why: "INDEX_PARTIAL" };
  return {
    kind: "efs.folderPage",
    status: "PRESENT",
    folder: v.folder,
    rows: t.rows,
    skipped: { hidden: 0, filtered: t.filtered },
    coverage,
    ...(t.end ? {} : { next }),
    basis,
    evidence: evidence(),
  };
}

const NONE: Evidence = { attempts: [], requests: 0 };

/** BASIS_STALE reasons raised after a page was served (the page can simply be read again). */
const rereadable = new WeakSet<Reason>();

export async function listFolderOnce(
  efs: Efs,
  folder: ParentRef,
  o: ListFolderOpts,
  /** A token listing or place-link scan: read at its block and report coverage before filtering. */
  at?: { basis: Basis; before: ScanTally | undefined; out: { vouched: boolean; scan?: ScanTally } },
): Promise<FolderPage> {
  const dir = checkParent(folder);
  const subject = parentSubject(efs, dir);
  const split = lensOf(efs, o.lens, dir, "listFolder");
  const kinds: ViewKind[] = o.kinds === undefined ? [] : checkKinds(o.kinds);
  const limit = o.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIST_LIMIT)
    throw misuse(`limit is a whole number from 1 to ${MAX_LIST_LIMIT}`);
  const principals = split.authors;
  const query = queryOf(efs, dir, lensKey(split), kinds);
  const continuation = o.cursor?.continuation ?? "0x";
  if (o.cursor && (o.cursor.v !== 1 || o.cursor.query !== query))
    throw misuse("this cursor continues another listing (another folder, Lens or kinds)");
  const pin = at
    ? ({ status: "VERIFIED", basis: at.basis, evidence: NONE } as const)
    : await efs.at("latest", o);
  const ctx: Ctx = { efs, requests: pin.evidence.requests };
  if (pin.status !== "VERIFIED")
    return {
      kind: "efs.folderPage",
      status: "UNKNOWN",
      folder: dir,
      reason: pin.status === "UNKNOWN" ? pin.reason : reason("NOT_VERIFIED_DEPLOYMENT", "never"),
      evidence: pin.evidence,
    };
  const basis = pin.basis;
  const d = efs.deployment;
  type Out =
    | {
        kind: "page";
        folder: ParentRef;
        rows: FolderRow[];
        hidden: number;
        filtered: number;
        coverage: FolderCoverage;
        next?: Hex;
      }
    | { kind: "refused"; status: "ABSENT_PROVEN" | "UNKNOWN" | "INVALID"; reason: Reason };
  const r = await onEndpoint<Out>(
    efs._internal.pool,
    async (s) => {
      const checks = parentCalls(efs, dir);
      ctx.requests += checks.length + 1;
      const outs = await callsAt(s, basis, [
        ...checks,
        {
          to: d.readers.filesPage,
          data: encodeFunctionData({
            abi: filesPageReaderAbi,
            functionName: "listDirectory",
            args: [
              subject,
              principals,
              { fields: F_NAME | F_HEADER | F_KIND, tagConcept: ZERO, kinds: 0 },
              EMPTY_BASIS,
              continuation,
              limit,
              pageGasReserve(principals.length),
            ],
          }),
        },
      ]);
      const out = outs[checks.length];
      if (!out?.ok) return failed(out);
      // The folder itself: a listing of something that is not a folder is never "an empty folder". A home always
      // exists; its probe names its owner.
      const self = decodeParent(efs, dir, checks.length ? outs[0] : undefined);
      if (!self.ok) return self;
      const me = self.value;
      if (me.status === "NOT_A_FOLDER")
        return {
          ok: true,
          value: {
            kind: "refused",
            status: "INVALID",
            reason: reason(
              "UNSUPPORTED_PROFILE",
              "never",
              "this record is not a files-directory/1 folder",
            ),
          },
        };
      let page: {
        q: { status: number; observed: typeof EMPTY_BASIS };
        rows: readonly RawRow[];
        listingCoverage: number;
        frontier: bigint;
        next: Hex;
        scanStatus: number;
        scanned: bigint;
        rawTotal: bigint;
        inventoryPin: Hex;
        selectedSoFar: bigint;
        observedCurrent: bigint;
        scopesComplete: boolean;
        completeFromOrigin: boolean;
        startsAtOrigin: boolean;
      };
      try {
        page = decodeFunctionResult({
          abi: filesPageReaderAbi,
          functionName: "listDirectory",
          data: out.result as Hex,
        }) as unknown as typeof page;
      } catch {
        return badReply("listDirectory");
      }
      const refused = refusal(page.q.status, "listDirectory");
      if (refused) {
        if (refused.failOver) return failOver(refused.reason);
        if (!o.cursor) return failOver(refused.reason); // a fresh listing: another endpoint may agree
        return {
          ok: true,
          value: { kind: "refused", status: refused.status, reason: refused.reason },
        };
      }
      // A served page is PRESENT, never ABSENT_PROVEN or MASKED (FilesPageReader's page laws).
      if (chainStatus(page.q.status) !== "PRESENT")
        return failOver(
          reason(
            "RPC_ERROR",
            "transient",
            `listDirectory served a page as ${chainStatus(page.q.status)}`,
          ),
        );
      // Check the scan before paying for attribution. Progress is in raw entries, not visible rows:
      // a page consisting only of masks, shadowed entries or filtered rows is legitimate.
      const fault = (detail: string) => failOver(reason("RPC_ERROR", "transient", detail));
      const more = page.next !== "0x";
      const exhausted = page.scanStatus === SCAN_EXHAUSTED;
      const origin = continuation === "0x";
      const count = BigInt(page.rows.length);
      // A continuation points to an unexamined live candidate, even if this page will exhaust.
      if (
        ((!origin || more) && page.scanned === 0n) ||
        (more && lower(page.next) === lower(continuation))
      )
        return fault("listDirectory made no progress");
      // Each earlier selection consumed at least one entry; a new cursor needs one still unread.
      const selectedBefore = page.selectedSoFar - count;
      if (
        page.startsAtOrigin !== origin ||
        exhausted === more ||
        (!exhausted && page.scanStatus !== SCAN_LIMIT && page.scanStatus !== SCAN_GAS) ||
        page.rows.length > limit ||
        (more && (page.scanStatus === SCAN_LIMIT) !== (page.rows.length === limit)) ||
        count > page.scanned ||
        selectedBefore < 0n ||
        selectedBefore + page.scanned + (more ? 1n : 0n) > page.rawTotal ||
        (origin && exhausted && page.scanned !== page.rawTotal) ||
        (origin && selectedBefore !== 0n)
      )
        return fault("listDirectory returned inconsistent scan metadata");
      if (at) {
        const scan = advanceScan(at.before, page, page.rows.length, exhausted);
        if (!scan) return fault("listDirectory disagrees with the sealed inventory or counts");
        at.out.scan = scan;
      }
      const obs = page.q.observed;
      if (
        (basis.executionSet !== "0x" && lower(obs.executionSet) !== lower(basis.executionSet)) ||
        (basis.admissions !== undefined && obs.admissionHighWater !== basis.admissions) ||
        page.observedCurrent !== obs.admissionHighWater
      )
        return fault("listDirectory disagrees with the pinned basis");
      const cov = page.listingCoverage;
      const complete = origin && exhausted && page.scopesComplete;
      // A sealed Everyone fill may reread the first page (empty continuation) at its original
      // block. An ordinary cursor is never proof of a complete listing.
      if (
        (origin && o.cursor && !at) ||
        page.frontier > obs.admissionHighWater ||
        (page.scopesComplete && (page.frontier !== obs.admissionHighWater || cov === 1)) ||
        (cov !== 1 && cov !== 2 && cov !== 3) ||
        (cov === 3) !== complete ||
        page.completeFromOrigin !== complete
      )
        return fault("listDirectory returned inconsistent coverage");
      if (me.status === "ABSENT_PROVEN") {
        if (dir.kind === "path" && page.rawTotal !== 0n)
          return fault("an unregistered shared path has a nonempty inventory");
        return {
          ok: true,
          value: {
            kind: "refused",
            status: "ABSENT_PROVEN",
            reason: reason(
              "NOT_YET_DECIDABLE",
              "never",
              dir.kind === "path"
                ? "this shared path is not registered"
                : "no folder has this record id",
            ),
          },
        };
      }
      const owner = me.owner;
      // A whiteout hides a lower author's live entry. A previous binding
      // leaves its kind behind on the mask, never its target or file head.
      if (
        page.rows.some(
          (r) =>
            r.rowKind === ROW_WHITEOUT &&
            (principals.length < 2 ||
              r.target !== ZERO ||
              (r.targetKind !== 0 &&
                r.targetKind !== TARGET_RECORD &&
                r.targetKind !== TARGET_SUBJECT) ||
              r.headRecord !== ZERO ||
              r.headRevision !== 0n ||
              r.headerWord0 !== ZERO),
        )
      )
        return fault("listDirectory returned an impossible whiteout");
      // Authors: the reader's rows do not carry them. Named rows resolve under the Lens in one call; a row with no
      // name (an INVALID row: no files-name/3 record for its role) is resolved by its position, so one bad row never
      // costs the rest of the page.
      const shown = page.rows.filter((x) => x.rowKind !== ROW_WHITEOUT);
      const named = shown.filter((x) => x.name !== "0x");
      const unnamed = shown.filter((x) => x.name === "0x");
      const folderIds = shown
        .filter((x) => x.targetKind === TARGET_RECORD)
        .map((x) => lower(x.target));
      const authorOf = new Map<Hex, PrincipalId>();
      const owners = new Map<Hex, PrincipalId>();
      if (shown.length > 0) {
        const calls: CallRequest[] = [];
        const si =
          named.length > 0
            ? calls.push({
                to: d.readers.lens,
                data: encodeFunctionData({
                  abi: lensReaderAbi,
                  functionName: "resolveManyAt",
                  args: [
                    principals,
                    named.map((x) => ({
                      purpose: PURPOSES.folder,
                      subject,
                      role: keccak256(x.name), // checked below: the position must be the row's
                    })),
                    page.q.observed.admissionHighWater,
                    EMPTY_BASIS,
                  ],
                }),
              }) - 1
            : -1;
        // Folder rows' owners: hash-checked records, in this same batch, for the ids this client hasn't verified yet.
        const known = ownersOf(efs);
        const fresh = folderIds.filter((id) => !known.has(lower(id)));
        const fi = calls.length;
        for (const id of fresh) calls.push(recordCall(d, lower(id)));
        const hi = calls.length;
        for (const x of unnamed)
          calls.push({
            to: d.readers.ledgerViews,
            data: encodeFunctionData({
              abi: ledgerViewsAbi,
              functionName: "headsAt",
              args: [d.ledger, principals as Hex[], lower(x.position)],
            }),
          });
        // An unnamed row's position can't be recomputed from its name: its cell, in the same call, ties it to this
        // folder.
        const ci = calls.length;
        for (const x of unnamed)
          calls.push({
            to: d.readers.ledgerReads,
            data: encodeFunctionData({
              abi: ledgerReadsAbi,
              functionName: "positionCell",
              args: [d.ledger, lower(x.position)],
            }),
          });
        ctx.requests += calls.length;
        const outs = await callsAt(s, basis, calls);
        if (fi >= 0) {
          for (const [k, id] of fresh.entries()) {
            const fr = decodeFolderRecord(efs, id, outs[fi + k]);
            if (!fr.ok) return fr;
          }
          // The chain admits only files-directory/1 records as folder entries; anything else is not given a subject.
          for (const id of folderIds) {
            const owner = known.get(lower(id));
            if (owner) owners.set(id, owner);
          }
        }
        if (si >= 0) {
          const sel = outs[si];
          if (!sel?.ok) return failed(sel);
          let q: typeof page.q;
          let sels: readonly {
            status: number;
            target: Hex;
            targetKind: number;
            admission: bigint;
            principalId: Hex;
            selectedIndex: number;
          }[];
          try {
            [q, sels] = decodeFunctionResult({
              abi: lensReaderAbi,
              functionName: "resolveManyAt",
              data: sel.result as Hex,
            }) as unknown as [typeof q, typeof sels];
          } catch {
            return badReply("resolveManyAt");
          }
          const refusedSel = refusal(q.status, "resolveManyAt");
          if (refusedSel) {
            // The page itself was served; only the follow-up read saw another basis. The cursor (if any) is still
            // good, so this page can be read again as it is.
            if (refusedSel.reason.code === "BASIS_STALE") rereadable.add(refusedSel.reason);
            return failOver(refusedSel.reason);
          }
          // resolveManyAt serves PRESENT: each selection's own status says the rest.
          if (chainStatus(q.status) !== "PRESENT")
            return failOver(
              reason("RPC_ERROR", "transient", `resolveManyAt answered ${chainStatus(q.status)}`),
            );
          const other = q.observed;
          if (
            lower(other.executionSet) !== lower(obs.executionSet) ||
            other.revision !== obs.revision ||
            other.indexGeneration !== obs.indexGeneration ||
            other.registryMutations !== obs.registryMutations ||
            other.admissionHighWater !== obs.admissionHighWater ||
            other.phase !== obs.phase
          )
            return fault("resolveManyAt and listDirectory observed different bases");
          if (sels.length !== named.length) return fault("resolveManyAt (one selection per name)");
          for (let i = 0; i < named.length; i++) {
            const row = named[i] as RawRow;
            const x = sels[i];
            // The same block, the same Lens: the selection must be the row the page reader returned.
            if (
              !x ||
              chainStatus(x.status) !== "PRESENT" ||
              lower(x.target) !== lower(row.target) ||
              x.targetKind !== row.targetKind ||
              x.admission !== row.admission ||
              positionKey(PURPOSES.folder, subject, keccak256(row.name)) !== lower(row.position) ||
              // the decider is the Lens's principal at the reply's own index, never anyone else
              (principals[Number(x.selectedIndex)] ?? "").toLowerCase() !== lower(x.principalId)
            )
              return {
                ok: false,
                retryElsewhere: true,
                reason: reason(
                  "RPC_ERROR",
                  "transient",
                  "the Lens and page readers disagree on a row",
                ),
              };
            authorOf.set(lower(row.position), lower(x.principalId) as PrincipalId);
          }
        }
        for (const [i, row] of unnamed.entries()) {
          const out = outs[hi + i];
          if (!out?.ok) return failed(out);
          let status: number;
          let selectedIndex: number;
          let all: readonly RawHead[];
          try {
            [status, , selectedIndex, all] = decodeFunctionResult({
              abi: ledgerViewsAbi,
              functionName: "headsAt",
              data: out.result as Hex,
            }) as unknown as [number, RawHead, number, RawHead[]];
          } catch {
            return badReply("headsAt");
          }
          if (all.length !== principals.length)
            return badReply("headsAt (one head per Lens author)");
          const cellOut = outs[ci + i];
          if (!cellOut?.ok) return failed(cellOut);
          let cell: [number, Hex, Hex, Hex];
          try {
            cell = decodeFunctionResult({
              abi: ledgerReadsAbi,
              functionName: "positionCell",
              data: cellOut.result as Hex,
            }) as unknown as [number, Hex, Hex, Hex];
          } catch {
            return badReply("positionCell");
          }
          const [cst, purpose, cellSubject, role] = cell;
          if (
            chainStatus(cst) !== "PRESENT" ||
            lower(purpose) !== lower(PURPOSES.folder) ||
            lower(cellSubject) !== lower(subject) ||
            lower(positionKey(PURPOSES.folder, cellSubject, role)) !== lower(row.position)
          )
            return badReply("positionCell (an unnamed row that is not an entry of this folder)");
          const st = chainStatus(status);
          const selected = all[Number(selectedIndex)];
          if (
            st !== "PRESENT" ||
            !selectionAgrees(
              st,
              Number(selectedIndex),
              all.map((x) => headState(x.state)),
            ) ||
            !selected ||
            lower(selected.target) !== lower(row.target) ||
            selected.targetKind !== row.targetKind ||
            selected.admission !== row.admission
          )
            return {
              ok: false,
              retryElsewhere: true,
              reason: reason(
                "RPC_ERROR",
                "transient",
                "the ledger and page reader disagree on a row",
              ),
            };
          authorOf.set(lower(row.position), principals[Number(selectedIndex)] as PrincipalId);
        }
      }
      const want = new Set<string>(kinds);
      const rows: FolderRow[] = [];
      let hidden = 0;
      let filtered = 0;
      for (const raw of page.rows) {
        if (raw.rowKind === ROW_WHITEOUT) {
          hidden++;
          continue;
        }
        const row = toRow(raw, authorOf.get(lower(raw.position)) as PrincipalId);
        if (!row) continue;
        if (row.target?.kind === "folder") {
          const owner = owners.get(row.target.directory);
          if (owner) row.target = { ...row.target, owner };
          else row.kind = "invalid"; // a folder entry whose record is not a folder
        }
        // In tier 1 a listed placement without a version can still become a file (or invalid).
        // Only discard a row now if no fill could make it match; filter the final kinds after fill.
        const mayFill = at && row.kind === "other" && (want.has("file") || want.has("invalid"));
        if (want.size > 0 && !want.has(row.kind) && !mayFill) {
          filtered++;
          continue;
        }
        rows.push(row);
      }
      // Types, owners and (withSize) sizes: one more batch, and one for sizes held in descriptors.
      const details = await pageDetails(ctx, s, basis, rows, o.withSize === true);
      if (!details.ok) return details;
      // A continuation is at most PARTIAL even when the index vouches for every scope.
      if (at) at.out.vouched = page.scopesComplete;
      const coverage: FolderCoverage = complete
        ? { state: "COMPLETE" }
        : cov === 1 // Coverage.UNKNOWN
          ? {
              state: "UNKNOWN",
              reason: reason(
                "NOT_YET_DECIDABLE",
                "transient",
                "the index does not vouch for this listing yet",
              ),
            }
          : { state: "PARTIAL", why: more ? "MORE_PAGES" : o.cursor ? "RESUMED" : "INDEX_PARTIAL" };
      // A page with no rows is "empty" only when COMPLETE. A fresh scan that ended without COMPLETE and found
      // nothing to show cannot say "nothing here", so it is UNKNOWN rather than an empty page with nowhere to go.
      if (rows.length === 0 && coverage.state !== "COMPLETE" && !more && !o.cursor)
        return {
          ok: true,
          value: {
            kind: "refused",
            status: "UNKNOWN",
            reason: reason(
              "NOT_YET_DECIDABLE",
              "transient",
              "the index cannot vouch for an empty listing of this folder yet",
            ),
          },
        };
      return {
        ok: true,
        value: {
          kind: "page",
          folder: owner ? { ...dir, owner } : dir,
          rows,
          hidden,
          filtered,
          coverage,
          ...(more ? { next: page.next } : {}),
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
      kind: "efs.folderPage",
      status: "UNKNOWN",
      folder: dir,
      reason: r.reason,
      basis,
      evidence,
    };
  const v = r.value;
  if (v.kind === "refused")
    return {
      kind: "efs.folderPage",
      status: v.status,
      folder: dir,
      reason: v.reason,
      basis,
      evidence,
    };
  return {
    kind: "efs.folderPage",
    status: "PRESENT",
    folder: v.folder,
    rows: v.rows,
    skipped: { hidden: v.hidden, filtered: v.filtered },
    coverage: v.coverage,
    ...(v.next ? { next: { v: 1, query, continuation: v.next } } : {}),
    basis,
    evidence,
  };
}

// ---- one name

type RawHead = {
  state: number;
  revision: bigint;
  admission: bigint;
  targetKind: number;
  bindingOrdinal: bigint;
  target: Hex;
  prevAdmission: bigint;
  notAfter: number;
  strength: number;
};

// LedgerViews.headsAt returns the complete selected head, or index 255
// and a zero tuple. An unset candidate is that same canonical tuple.
const matches = (h: RawHead, expected?: RawHead) =>
  h.state === (expected?.state ?? 0) &&
  h.revision === (expected?.revision ?? 0n) &&
  h.admission === (expected?.admission ?? 0n) &&
  h.targetKind === (expected?.targetKind ?? 0) &&
  h.prevAdmission === (expected?.prevAdmission ?? 0n) &&
  h.bindingOrdinal === (expected?.bindingOrdinal ?? 0n) &&
  h.notAfter === (expected?.notAfter ?? 0) &&
  h.target === (expected?.target ?? ZERO) &&
  h.strength === (expected?.strength ?? 0);

const agreesWithBasis = (b: Basis, obs: { executionSet: Hex; admissionHighWater: bigint }) =>
  (b.executionSet === "0x" || lower(obs.executionSet) === lower(b.executionSet)) &&
  (b.admissions === undefined || obs.admissionHighWater === b.admissions);
/** @internal */
export type Looked =
  | { status: "NOT_A_FOLDER" }
  /** No record has the folder's id at this block (a record of another Type is NOT_A_FOLDER). */
  | { status: "NO_RECORD" }
  | {
      status: "PRESENT";
      selected: SelectedEntry;
      candidates: EntryCandidate[];
      conflict: boolean;
      fromEveryone?: true;
      by?: "save" | "placement";
    }
  | { status: "MASKED"; by: PrincipalId; candidates: EntryCandidate[]; conflict: boolean }
  | { status: "ABSENT_PROVEN" }
  | { status: "UNKNOWN" | "INVALID"; reason: Reason };

/**
 * @internal Whether a headsAt reply's own status and selected index are what the Lens law gives for the heads it
 * returned: the first BOUND or MASKED head in Lens order is selected (PRESENT for BOUND, MASKED for MASKED), and none
 * at all is ABSENT_PROVEN. Anything else is a reply this SDK refuses.
 */
export function selectionAgrees(
  status: string,
  selectedIndex: number,
  states: readonly string[],
): boolean {
  const first = states.findIndex((x) => x === "BOUND" || x === "MASKED");
  if (status === "ABSENT_PROVEN") return first < 0;
  if (first < 0 || first !== selectedIndex) return false;
  return (
    (status === "PRESENT" && states[first] === "BOUND") ||
    (status === "MASKED" && states[first] === "MASKED")
  );
}

/** @internal A single listed-author decision at the link's child-mark position. The folded
 * path proves the parent/child relationship by construction; the root isn't a Directory. */
export async function listedChildMark(
  efs: Efs,
  basis: Basis,
  path: PathRef,
  principals: readonly PrincipalId[],
  o: CallOpts,
): Promise<PoolResult<boolean>> {
  const child = parentSubject(efs, checkParent(path));
  const parent =
    path.words.length === 1
      ? ROOT_PLACE
      : parentSubject(efs, { kind: "path", words: path.words.slice(0, -1) });
  const d = efs.deployment;
  return onEndpoint<boolean>(
    efs._internal.pool,
    async (s) => {
      const [out] = await callsAt(s, basis, [
        {
          to: d.readers.ledgerViews,
          data: encodeFunctionData({
            abi: ledgerViewsAbi,
            functionName: "headsAt",
            args: [d.ledger, principals, positionKey(PURPOSES.childMark, parent, child)],
          }),
        },
      ]);
      if (!out?.ok) return failed(out);
      try {
        const [status, selected, index, heads, observed] = decodeFunctionResult({
          abi: ledgerViewsAbi,
          functionName: "headsAt",
          data: out.result as Hex,
        });
        const states = heads.map((h) => headState(h.state));
        const valid = (h: typeof selected) => {
          const state = headState(h.state);
          if (state === "UNSET") return matches(h);
          if (
            !headConsistent(h.state, h.revision) ||
            h.notAfter !== 0 ||
            h.bindingOrdinal === 0n ||
            h.prevAdmission >= h.admission ||
            (h.revision === 1n) !== (h.prevAdmission === 0n) ||
            h.admission > observed.admissionHighWater ||
            h.targetKind > FILES.targetKind.ADDRESS
          )
            return false;
          // A historical mark may point elsewhere. On a mask/release, only
          // the target *kind* is retained (zero if there was never a bind).
          if (state === "BOUND")
            return h.targetKind !== 0 && h.target !== ZERO && markKindConsistent(h, child);
          if (h.target !== ZERO) return false;
          if (state === "MASKED") return h.revision > 1n || h.targetKind === 0;
          return state === "RELEASED" && h.revision > 1n && h.strength === 0;
        };
        if (
          heads.length !== principals.length ||
          !selectionAgrees(chainStatus(status), index, states) ||
          !agreesWithBasis(basis, observed) ||
          !heads.every(valid)
        )
          return badReply("headsAt (inconsistent child mark)");
        if (chainStatus(status) === "ABSENT_PROVEN") {
          if (index !== 255 || !matches(selected))
            return badReply("headsAt (unexpected child mark)");
          return { ok: true, value: false };
        }
        const head = heads[index];
        if (!head || !matches(selected, head)) return badReply("headsAt (selected child mark)");
        return { ok: true, value: walkLevel(head, child) === "shown" };
      } catch {
        return badReply("headsAt (child mark)");
      }
    },
    o,
  );
}

/**
 * @internal Look up `name` in `folder` under the Lens, on one endpoint at the basis: the ledger's heads for every
 * Lens author (headsAt: the selection and every candidate) and, when something is selected, the page reader's row
 * (its kind and HEAD), checked against each other. `full: false` skips the row (a path's middle segments).
 */
export async function lookupAt(
  ctx: Ctx,
  s: Session,
  basis: Basis,
  principals: readonly PrincipalId[],
  folder: ParentRef,
  nameBytes: Uint8Array,
  full: boolean,
  verifyFolder = false,
  /** With `verifyFolder`: set to the folder's creator, from the record that proves it is a folder. */
  folderSeen?: { owner?: PrincipalId },
): Promise<Step<Looked>> {
  const d = ctx.efs.deployment;
  const position = entryPosition(ctx.efs, folder, nameBytes);
  const role = keccak256(nameBytes);
  const calls: CallRequest[] = [
    {
      to: d.readers.ledgerViews,
      data: encodeFunctionData({
        abi: ledgerViewsAbi,
        functionName: "headsAt",
        args: [d.ledger, principals as Hex[], position],
      }),
    },
  ];
  const li = full
    ? calls.push({
        to: d.readers.filesPage,
        data: encodeFunctionData({
          abi: filesPageReaderAbi,
          functionName: "lookupName",
          args: [parentSubject(ctx.efs, folder), role, principals as Hex[], EMPTY_BASIS],
        }),
      }) - 1
    : -1;
  const fi = calls.length;
  if (verifyFolder) calls.push(...parentCalls(ctx.efs, folder));
  ctx.requests += calls.length;
  const outs = await callsAt(s, basis, calls);
  const h = outs[0];
  const l = li >= 0 ? outs[li] : undefined;
  if (!h?.ok) return failed(h);
  if (verifyFolder) {
    // The folder a path descends into must be a files-directory/1 record (or a home), checked in the same batch.
    const fr = decodeParent(ctx.efs, folder, outs[fi]);
    if (!fr.ok) return fr;
    const x = fr.value;
    if (x.status === "ABSENT_PROVEN") return { ok: true, value: { status: "NO_RECORD" } };
    if (x.status !== "PRESENT") return { ok: true, value: { status: "NOT_A_FOLDER" } };
    if (folderSeen && x.owner) folderSeen.owner = x.owner;
  }
  let status: number;
  let selectedIndex: number;
  let all: readonly RawHead[];
  let chosen: RawHead;
  let served: { executionSet: Hex; admissionHighWater: bigint };
  try {
    [status, chosen, selectedIndex, all, served] = decodeFunctionResult({
      abi: ledgerViewsAbi,
      functionName: "headsAt",
      data: h.result as Hex,
    });
  } catch {
    return badReply("headsAt");
  }
  if (all.length !== principals.length) return badReply("headsAt (one head per Lens author)");
  const refused = refusal(status, "headsAt");
  if (refused)
    return refused.failOver
      ? failOver(refused.reason)
      : { ok: true, value: { status: refused.status, reason: refused.reason } };
  // A head whose state and revision disagree (stated at revision 0, or UNSET above it) is the endpoint's: each
  // candidate's revision, and the selected entry's, is served as the chain's.
  if (all.some((x) => !headConsistent(x.state, x.revision)))
    return badReply("headsAt (a state its revision contradicts)");
  const candidates: EntryCandidate[] = [];
  for (let i = 0; i < all.length; i++) {
    const x = all[i] as RawHead;
    if (headState(x.state) !== "BOUND") continue;
    candidates.push({
      author: principals[i] as PrincipalId,
      target: targetRef(x.targetKind, x.target),
      firstBound: BigInt(x.bindingOrdinal),
      admission: BigInt(x.admission),
      revision: BigInt(x.revision),
    });
  }
  const conflict = candidates.length > 1;
  const st = chainStatus(status);
  // Recompute the Lens law from the heads themselves (first BOUND or MASKED in Lens order) and refuse a reply whose
  // own selection disagrees: an endpoint cannot pick a different author than the heads it returned.
  const agrees = selectionAgrees(
    st,
    Number(selectedIndex),
    all.map((x) => headState(x.state)),
  );
  if (!agrees)
    return {
      ok: false,
      retryElsewhere: true,
      reason: reason(
        "RPC_ERROR",
        "transient",
        "headsAt's selection is not the first touch in Lens order",
      ),
    };
  if (st === "ABSENT_PROVEN") {
    if (
      selectedIndex !== 255 ||
      !matches(chosen) ||
      !agreesWithBasis(basis, served) ||
      all.some((x) =>
        headState(x.state) === "UNSET"
          ? !matches(x)
          : headState(x.state) !== "RELEASED" ||
            x.admission > served.admissionHighWater ||
            x.target !== ZERO,
      )
    )
      return badReply("headsAt (absent name)");
    // A mask alone always blocks fallback, even when no name record exists.
    // Only absence must be corroborated by the row read in this batch.
    if (full) {
      if (!l?.ok) return failed(l);
      try {
        const [q] = decodeFunctionResult({
          abi: filesPageReaderAbi,
          functionName: "lookupName",
          data: l.result as Hex,
        });
        if (chainStatus(q.status) !== "ABSENT_PROVEN" || !agreesWithBasis(basis, q.observed))
          return badReply("lookupName (absent name)");
      } catch {
        return badReply("lookupName");
      }
    }
    return { ok: true, value: { status: "ABSENT_PROVEN" } };
  }
  const by = principals[selectedIndex] as PrincipalId | undefined;
  if (!by) return badReply("headsAt (selected index)");
  if (st === "MASKED") return { ok: true, value: { status: "MASKED", by, candidates, conflict } };
  const sel = all[selectedIndex] as RawHead;
  if (st !== "PRESENT" || headState(sel.state) !== "BOUND") return badReply("headsAt (selection)");
  const which = { revision: BigInt(sel.revision), lensIndex: Number(selectedIndex) };
  let selected: SelectedEntry;
  if (full) {
    if (!l?.ok) return failed(l);
    let q: { status: number };
    let row: RawRow;
    try {
      [q, row] = decodeFunctionResult({
        abi: filesPageReaderAbi,
        functionName: "lookupName",
        data: l.result as Hex,
      }) as unknown as [typeof q, RawRow];
    } catch {
      return badReply("lookupName");
    }
    const qs = chainStatus(q.status);
    if (qs !== "PRESENT" && qs !== "INVALID") {
      const ref = refusal(q.status, "lookupName");
      return ref
        ? ref.failOver
          ? failOver(ref.reason)
          : { ok: true, value: { status: ref.status, reason: ref.reason } }
        : {
            ok: false,
            retryElsewhere: true,
            reason: reason(
              "RPC_ERROR",
              "transient",
              `lookupName reads ${qs} where the heads read PRESENT`,
            ),
          };
    }
    if (lower(row.target) !== lower(sel.target) || lower(row.position) !== position)
      return {
        ok: false,
        retryElsewhere: true,
        reason: reason(
          "RPC_ERROR",
          "transient",
          "the ledger and the page reader disagree on this name",
        ),
      };
    const r = toRow(row, by);
    if (!r) return badReply("lookupName (row)");
    if (qs === "INVALID") {
      // The reader judged the row against the Files rules and refused it: never a usable file or folder.
      r.kind = "invalid";
      delete r.head;
    }
    if (r.target?.kind === "folder") {
      ctx.requests += 1;
      const [rec] = await callsAt(s, basis, [
        recordCall(ctx.efs.deployment, lower(r.target.directory)),
      ]);
      const fr = decodeFolderRecord(ctx.efs, r.target.directory, rec);
      if (!fr.ok) return fr;
      const x = fr.value;
      if (x.status === "PRESENT" && x.directory) r.target = { ...r.target, owner: x.owner };
      else r.kind = "invalid";
    }
    selected = { ...r, ...which };
  } else {
    const target = targetRef(sel.targetKind, sel.target);
    selected = {
      name: decodeScalars(nameBytes)?.text ?? "",
      position,
      kind: target?.kind === "folder" ? "folder" : target ? "other" : "invalid",
      target,
      author: by,
      admission: BigInt(sel.admission),
      ...which,
    };
  }
  return { ok: true, value: { status: "PRESENT", selected, candidates, conflict } };
}

/** @internal A name's answer under a Lens that may end with the token, or a pick stopped at the budget. */
export type Stepped = Looked | { status: "UNFINISHED"; state: PickState };

/** A listed author's selected entry as the picker's head: the Lens readers' decision, BOUND. */
const listedHead = (x: SelectedEntry): PickHead => ({
  author: x.author,
  state: "BOUND",
  targetKind:
    x.target?.kind === "folder" ? TARGET_RECORD : x.target?.kind === "file" ? TARGET_SUBJECT : 0,
  target: x.target ? (x.target.kind === "folder" ? x.target.directory : x.target.subject) : ZERO,
  admission: x.admission,
  revision: x.revision,
});

/**
 * @internal One name under a Lens that may end with the everyone token (S4), on one endpoint at the basis. The
 * listed authors first, exactly as lookupAt reads them (with no token, this IS lookupAt); a mask of theirs answers.
 * Where they are silent, everyone: the picker (files/everyone.ts) over the name's all-authors list and each
 * candidate's head-authors list, within `run.left` entries (spent as read). A listed author's file entry with no
 * listed version takes its version from anyone too. `folderStep`: pick among folder entries only (8a).
 */
export async function stepAt(
  ctx: Ctx,
  s: Session,
  basis: Basis,
  split: LensSplit,
  folder: ParentRef,
  nameBytes: Uint8Array,
  full: boolean,
  folderStep: boolean,
  seen: { owner?: PrincipalId },
  run: { left: number },
  state: PickState | undefined,
): Promise<Step<Stepped>> {
  const authors = split.authors;
  let nameLens: PickHead[] = [];
  let listed: Extract<Looked, { status: "PRESENT" }> | undefined;
  if (authors.length > 0) {
    const r = await lookupAt(ctx, s, basis, authors, folder, nameBytes, full, true, seen);
    if (!r.ok || !split.everyone) return r;
    const v = r.value;
    if (v.status === "PRESENT") {
      // Everyone's part here is only a file's version: a listed file entry with no listed version (kind "other").
      if (!full || folderStep || v.selected.kind !== "other" || v.selected.target?.kind !== "file")
        return r;
      listed = v;
      nameLens = [listedHead(v.selected)];
    } else if (v.status !== "ABSENT_PROVEN") return r;
  } else if (folder.kind !== "root") {
    // The folder itself, as lookupAt checks it in its batch: a name in something that is not a folder is never absent.
    ctx.requests += 1;
    const [rec] = await callsAt(s, basis, [parentCall(ctx.efs, folder)]);
    const fr = decodeParent(ctx.efs, folder, rec);
    if (!fr.ok) return fr;
    if (fr.value.status === "ABSENT_PROVEN") return { ok: true, value: { status: "NO_RECORD" } };
    if (fr.value.status !== "PRESENT") return { ok: true, value: { status: "NOT_A_FOLDER" } };
    if (fr.value.owner) seen.owner = fr.value.owner;
  }
  const position = entryPosition(ctx.efs, folder, nameBytes);
  const got = await runPick(
    { at: "name", folderStep, everyone: true, nameLens, listed: authors.length },
    chainSource(ctx, s, basis, authors, position),
    { budget: run.left },
    state ?? newPickState(),
  );
  if (!got.ok) return got;
  run.left -= got.value.read;
  if (!got.value.done) return { ok: true, value: { status: "UNFINISHED", state: got.value.state } };
  const p = got.value.picked;
  if (p.status === "ABSENT_PROVEN") return { ok: true, value: { status: "ABSENT_PROVEN" } };
  if (p.status !== "PRESENT" && p.status !== "NOT_A_FOLDER")
    return {
      ok: false,
      retryElsewhere: true,
      reason: reason(
        "RPC_ERROR",
        "transient",
        `everyone picked ${p.status} where the Lens's authors are silent`,
      ),
    };
  const version = p.status === "PRESENT" ? p.version : null;
  if (listed) {
    // The listed authors' entry, its version from anyone (or none: still "other").
    if (version?.status !== "PRESENT" || !version.fromEveryone) return { ok: true, value: listed };
    const sel = { ...listed.selected };
    const v = await versionRow(ctx, s, basis, sel, version.head, true);
    if (!v.ok) return v;
    return { ok: true, value: { ...listed, selected: sel } };
  }
  const e = p.entry;
  const target = targetRef(e.head.targetKind, e.head.target);
  const selected: SelectedEntry = {
    fromEveryone: true,
    by: e.by as "save" | "placement",
    name: decodeScalars(nameBytes)?.text ?? "",
    position,
    kind: target?.kind === "folder" ? "folder" : target ? "other" : "invalid",
    target,
    author: e.head.author,
    admission: e.head.admission,
    revision: e.head.revision,
    lensIndex: authors.length,
  };
  if (full && target?.kind === "folder") {
    ctx.requests += 1;
    const [rec] = await callsAt(s, basis, [recordCall(ctx.efs.deployment, target.directory)]);
    const fr = decodeFolderRecord(ctx.efs, target.directory, rec);
    if (!fr.ok) return fr;
    if (fr.value.status === "PRESENT" && fr.value.directory)
      selected.target = { ...target, owner: fr.value.owner };
    else selected.kind = "invalid";
  }
  if (full && version?.status === "PRESENT") {
    const v = await versionRow(ctx, s, basis, selected, version.head, version.fromEveryone);
    if (!v.ok) return v;
  }
  return {
    ok: true,
    value: {
      status: "PRESENT",
      selected,
      candidates: [],
      conflict: false,
      fromEveryone: true,
      by: e.by as "save" | "placement",
    },
  };
}

/**
 * A file entry's version as a pick chose it, on its row: kind "file" with its HEAD when the revision is a Files
 * revision (its record's Type, read at the basis), else "invalid" (a HEAD naming a record of another Type). Mutates.
 */
export async function versionRow(
  ctx: Ctx,
  s: Session,
  basis: Basis,
  row: FolderRow,
  v: PickHead,
  fromEveryone: boolean,
): Promise<Step<null>> {
  const t = ctx.efs.deployment.typeIds as Record<string, Hex>;
  ctx.requests += 1;
  const [out] = await callsAt(s, basis, [recordsCall(ctx.efs, [v.target])]);
  if (!out?.ok) return failed(out);
  let statuses: readonly number[];
  let headers: readonly { typeId: Hex }[];
  try {
    [statuses, headers] = decodeFunctionResult({
      abi: ledgerViewsAbi,
      functionName: "records",
      data: out.result as Hex,
    }) as unknown as [number[], { typeId: Hex }[]];
  } catch {
    return badReply("records");
  }
  // A BOUND HEAD names a revision record: the files validator (FilesFinalValidator) reverts a HEAD to an address (code
  // 7) or to anything but a files-root/1 or files-child/1 record naming the bind's own file (code 8). Absent is this
  // endpoint's fault.
  if (statuses.length !== 1 || chainStatus(statuses[0] as number) !== "PRESENT" || !headers[0])
    return badReply("records (a HEAD revision)");
  const typeId = lower(headers[0].typeId);
  const files = [lower(t["files-root/1"] as Hex), lower(t["files-child/1"] as Hex)];
  if (!files.includes(typeId)) {
    row.kind = "invalid";
    delete row.head;
    return { ok: true, value: null };
  }
  row.kind = "file";
  row.head = {
    record: lower(v.target) as RecordId,
    revision: v.revision,
    author: v.author,
    ...(fromEveryone ? { fromEveryone: true as const } : {}),
  };
  return { ok: true, value: null };
}

const validName = (name: string): Uint8Array => {
  const c = checkName(name);
  if (c.status !== "VALID")
    throw misuse(`not a ${NAME_PROFILE} name: ${c.status === "INVALID" ? c.rule : c.status}`, {
      name,
      ...(c.status === "INVALID"
        ? { rule: c.rule, ...(c.at !== undefined ? { at: c.at } : {}) }
        : {}),
    });
  return c.bytes;
};

/**
 * Look up one name in a folder under a Lens: the Lens's choice (`selected`), and every author in the Lens with an
 * entry at that name, in Lens order with when each was first placed (`candidates`), so an app can show same-named
 * entries as a list. An invalid name throws MISUSE (checkName's rule in `details`). A folder id that is not a
 * files-directory/1 record is INVALID: UNSUPPORTED_PROFILE ("never") for a record of another Type, NO_RECORD
 * ("transient") when no record has it at the block read.
 *
 * A Lens ending with the everyone token (S4): the Lens's authors first, as above; a mask of theirs answers MASKED.
 * Where they are silent, the file with the newest save from anyone (or, with no save anywhere, the newest entry),
 * `fromEveryone` with `by`; its version the authors' first, then the newest from anyone (files/everyone.ts). The
 * lists are read within `budget` entries (default DEFAULT_EVERYONE_BUDGET); past it the answer is UNKNOWN UNFINISHED
 * with `next` (pass it back as `cursor`; every call of one read is at the first call's block). TypeScript only: no
 * contract reader picks this winner yet.
 */
export async function lookupEntry(
  efs: Efs,
  entry: EntryRef,
  o: ReadOpts & EveryoneOpts = {},
): Promise<EntryLookup> {
  return lookupEntryPinned(efs, entry, o);
}

/** @internal Start the Everyone pick at a place link's verified listed basis. A
 * continuation always validates and uses its own block, never the newer guard's. */
export async function lookupEntryPinned(
  efs: Efs,
  entry: EntryRef,
  o: ReadOpts & EveryoneOpts,
  at?: Basis,
): Promise<EntryLookup> {
  const parent = checkParent(entry?.folder);
  const bytes = validName(entry.name);
  const split = lensOf(efs, o.lens, parent, "lookupEntry");
  const e: EntryRef = { folder: parent, name: entry.name };
  const principals = split.authors;
  const query = everyoneQuery(
    efs.deployment,
    "entry",
    [parentSubject(efs, parent), entry.name],
    split,
  );
  const budget = split.everyone ? everyoneBudget(o.budget, "lookupEntry") : 0;
  const cursor =
    split.everyone && o.cursor !== undefined
      ? checkCursor(o.cursor, query, "lookupEntry")
      : undefined;
  if (!split.everyone && o.cursor !== undefined)
    throw misuse("lookupEntry: a cursor continues an everyone read (a Lens ending with everyone)");
  const pin =
    at && !cursor
      ? { ok: true as const, basis: at, evidence: NONE }
      : await everyoneBasis(efs, cursor, o);
  const ctx: Ctx = { efs, requests: pin.evidence.requests };
  if (!pin.ok)
    return {
      kind: "efs.entry",
      status: "UNKNOWN",
      entry: e,
      reason: pin.reason,
      evidence: pin.evidence,
    };
  const basis = pin.basis;
  const r = await onEndpoint<Looked>(
    efs._internal.pool,
    async (s) => {
      if (!split.everyone) return lookupAt(ctx, s, basis, principals, e.folder, bytes, true, true);
      const from = cursor ? pickStateFromWire(cursor.state) : undefined;
      const st = await stepAt(
        ctx,
        s,
        basis,
        split,
        e.folder,
        bytes,
        true,
        false,
        {},
        { left: budget },
        from,
      );
      if (!st.ok || st.value.status !== "UNFINISHED") return st as Step<Looked>;
      return {
        ok: true,
        value: { status: "UNKNOWN", reason: unfinished(efs, query, basis, st.value.state) },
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
      kind: "efs.entry",
      status: "UNKNOWN",
      entry: e,
      // A call at a cursor's block that the node answers as pruned: read again from the start.
      reason: cursor ? staleIfPruned(r.reason) : r.reason,
      basis,
      evidence,
    };
  // The folder itself is checked in the same batch: a name in something that is not a folder is never "absent".
  // No record with the folder's id at this block may only mean the folder is newer than it: read again.
  if (r.value.status === "NO_RECORD")
    return {
      kind: "efs.entry",
      status: "INVALID",
      entry: e,
      reason: noRecord(basis),
      basis,
      evidence,
    };
  if (r.value.status === "NOT_A_FOLDER")
    return {
      kind: "efs.entry",
      status: "INVALID",
      entry: e,
      reason: reason(
        "UNSUPPORTED_PROFILE",
        "never",
        "the folder is not a files-directory/1 record",
      ),
      basis,
      evidence,
    };
  return { kind: "efs.entry", entry: e, ...r.value, basis, evidence } as EntryLookup;
}

export interface ResolvePathOpts extends ReadOpts, EveryoneOpts {
  /**
   * Your own guard on the walk: refuse (INVALID, LIMIT_EXCEEDED) a path longer than this. There is no default limit:
   * a path has exactly as many segments as it was given, one read each.
   */
  maxSegments?: number;
  /**
   * The last segment names a folder (a link with a trailing slash): it is a folder step like every segment before it,
   * so a file there answers NOT_A_FOLDER, and under the everyone token only folder entries compete for it.
   */
  folder?: true;
}

/**
 * Resolve a path of names from a folder the caller names, under a Lens, at one block. Each segment follows the
 * Lens's choice; the last returns its full lookup (every candidate). Rename-proof sharing uses object links: a path
 * is a lookup, and a rename or move can break it.
 *
 * A Lens ending with the everyone token (S4): each segment as lookupEntry answers it, with one difference: a folder
 * step (every segment but the last, and the last with `folder`) is answered among FOLDER entries only, so a stranger's
 * file named like a folder never takes a walk through it. Steps the token answered carry `fromEveryone` and `by`. The
 * walk shares one `budget` of list entries; past it, UNKNOWN UNFINISHED with `next` (the walk resumes at that
 * segment, at the same block).
 */
export async function resolvePath(
  efs: Efs,
  path: { from: ParentRef; segments: readonly string[] },
  o: ResolvePathOpts = {},
): Promise<PathResolution> {
  const from = checkParent(path.from);
  const split = lensOf(efs, o.lens, from, "resolvePath");
  const segments = path.segments;
  const none: Evidence = { attempts: [], requests: 0 };
  if (segments.length === 0) throw misuse("a path has at least one segment");
  const query = everyoneQuery(
    efs.deployment,
    "path",
    [parentSubject(efs, from), segments, o.folder === true],
    split,
  );
  if (!split.everyone && o.cursor !== undefined)
    throw misuse("resolvePath: a cursor continues an everyone read (a Lens ending with everyone)");
  const budget = split.everyone ? everyoneBudget(o.budget, "resolvePath") : 0;
  const cursor =
    split.everyone && o.cursor !== undefined
      ? checkCursor(o.cursor, query, "resolvePath")
      : undefined;
  const principals = split.authors;
  if (o.maxSegments !== undefined && segments.length > o.maxSegments)
    return {
      kind: "efs.path",
      status: "INVALID",
      reason: reason("LIMIT_EXCEEDED", "never", `the path has more than ${o.maxSegments} segments`),
      evidence: none,
    };
  const names: Uint8Array[] = [];
  for (let i = 0; i < segments.length; i++) {
    const c = checkName(segments[i] as string);
    if (c.status !== "VALID")
      return {
        kind: "efs.path",
        status: "INVALID",
        segment: i,
        ...(c.status === "INVALID" ? { rule: c.rule } : {}),
        reason: reason(
          "UNSUPPORTED_PROFILE",
          "never",
          `segment ${i} is not a ${NAME_PROFILE} name`,
        ),
        evidence: none,
      };
    names.push(c.bytes);
  }
  const pin = await everyoneBasis(efs, cursor, o);
  const ctx: Ctx = { efs, requests: pin.evidence.requests };
  if (!pin.ok)
    return { kind: "efs.path", status: "UNKNOWN", reason: pin.reason, evidence: pin.evidence };
  const basis = pin.basis;
  const resume = cursor?.walk as
    | { segment: number; folder: ParentRef; chain: PathStep[] }
    | undefined;
  if (
    cursor &&
    (!resume ||
      !Number.isInteger(resume.segment) ||
      resume.segment < 0 ||
      resume.segment >= names.length)
  )
    throw misuse("resolvePath: the cursor's walk is not one of this path's segments");
  type Walk =
    | { status: "PRESENT"; last: Extract<Looked, { status: "PRESENT" }>; chain: PathStep[] }
    | { status: "ABSENT_PROVEN" | "MASKED" | "NOT_A_FOLDER"; segment: number; chain: PathStep[] }
    | { status: "UNKNOWN" | "INVALID"; segment: number; reason: Reason };
  const r = await onEndpoint<Walk>(
    efs._internal.pool,
    async (s) => {
      const chain: PathStep[] = resume ? [...resume.chain] : [];
      let folder: ParentRef = resume ? resume.folder : from;
      const run = { left: budget };
      for (let i = resume ? resume.segment : 0; i < names.length; i++) {
        const last = i === names.length - 1;
        const folderStep = !last || o.folder === true;
        const seen: { owner?: PrincipalId } = {};
        const stepped = split.everyone
          ? await stepAt(
              ctx,
              s,
              basis,
              split,
              folder,
              names[i] as Uint8Array,
              last,
              folderStep,
              seen,
              run,
              resume && i === resume.segment && cursor
                ? pickStateFromWire(cursor.state)
                : undefined,
            )
          : await lookupAt(
              ctx,
              s,
              basis,
              principals,
              folder,
              names[i] as Uint8Array,
              last,
              true,
              seen,
            );
        if (!stepped.ok) return stepped;
        if (stepped.value.status === "UNFINISHED")
          return {
            ok: true,
            value: {
              status: "UNKNOWN",
              segment: i,
              reason: unfinished(efs, query, basis, stepped.value.state, {
                segment: i,
                folder,
                chain,
              }),
            },
          };
        const step = stepped as { ok: true; value: Looked };
        // The folder's creator came with the record that proves it is a folder: put it on this step's folder and
        // on the step that pointed here, so every folder on the way carries its owner.
        if (seen.owner !== undefined && (folder.kind === "folder" || folder.kind === "home")) {
          folder = { ...folder, owner: seen.owner };
          const prev = chain[i - 1];
          if (prev?.target.kind === "folder")
            chain[i - 1] = { ...prev, target: { ...prev.target, owner: seen.owner } };
        }
        const v = step.value;
        // `from` has no record at this block: it may be newer than the block, so read again.
        if (v.status === "NO_RECORD" && i === 0)
          return {
            ok: true,
            value: { status: "INVALID", segment: 0, reason: noRecord(basis) },
          };
        // The folder segment i-1 pointed at is not a files-directory/1 record (nor any record at this block, though an
        // entry read at the same block names it): the path cannot continue there. `from` itself is not a folder: the
        // path never started.
        if (v.status === "NOT_A_FOLDER" && i === 0)
          return {
            ok: true,
            value: {
              status: "INVALID",
              segment: 0,
              reason: reason(
                "UNSUPPORTED_PROFILE",
                "never",
                "`from` is not a files-directory/1 folder",
              ),
            },
          };
        if (v.status === "NOT_A_FOLDER" || v.status === "NO_RECORD")
          return {
            ok: true,
            value: { status: "NOT_A_FOLDER", segment: i - 1, chain: chain.slice(0, i) },
          };
        if (v.status === "ABSENT_PROVEN" || v.status === "MASKED")
          return { ok: true, value: { status: v.status, segment: i, chain } };
        if (v.status !== "PRESENT")
          return { ok: true, value: { status: v.status, segment: i, reason: v.reason } };
        const target = v.selected.target;
        if (!target)
          return {
            ok: true,
            value: {
              status: "INVALID",
              segment: i,
              reason: reason(
                "UNSUPPORTED_PROFILE",
                "never",
                `segment ${i} has an entry of an unknown kind`,
              ),
            },
          };
        chain.push({
          folder,
          name: segments[i] as string,
          author: v.selected.author,
          target,
          ...(v.fromEveryone ? { fromEveryone: true as const, by: v.by } : {}),
        });
        if (last && !(o.folder && target.kind !== "folder"))
          return { ok: true, value: { status: "PRESENT", last: v, chain } };
        if (target.kind !== "folder")
          return { ok: true, value: { status: "NOT_A_FOLDER", segment: i, chain } };
        folder = target;
      }
      throw new Error("unreachable: a path has at least one segment");
    },
    o,
  );
  const evidence: Evidence = {
    attempts: [...pin.evidence.attempts, ...r.attempts],
    requests: ctx.requests,
  };
  // A call at a cursor's block that the node answers as pruned (the probe found it served): read again from the start.
  if (!r.ok)
    return {
      kind: "efs.path",
      status: "UNKNOWN",
      reason: cursor ? staleIfPruned(r.reason) : r.reason,
      basis,
      evidence,
    };
  const v = r.value;
  if (v.status === "PRESENT") {
    const lastStep = v.chain[v.chain.length - 1] as PathStep;
    return {
      kind: "efs.path",
      status: "PRESENT",
      target: lastStep.target,
      entry: {
        kind: "efs.entry",
        entry: { folder: lastStep.folder, name: lastStep.name },
        ...v.last,
        basis,
        evidence,
      },
      chain: v.chain,
      basis,
      evidence,
    };
  }
  if ("chain" in v)
    return {
      kind: "efs.path",
      status: v.status,
      segment: v.segment,
      chain: v.chain,
      basis,
      evidence,
    };
  return {
    kind: "efs.path",
    status: v.status,
    segment: v.segment,
    reason: v.reason,
    basis,
    evidence,
  };
}

// ---- what an id is

export type ObjectOpen =
  /** A files-directory/1 record: a folder, with the principal that created it (the record's word 0). */
  | {
      kind: "efs.object";
      status: "FOLDER";
      folder: FolderRef & { owner: PrincipalId };
      basis: Basis;
      evidence: Evidence;
    }
  /**
   * A created subject: a file, with the principal that created it, and the file opened under the Lens (`open`: its
   * HEAD may still be ABSENT_PROVEN under this Lens, which is "no author in your Lens has a HEAD", not "no file").
   * `open` is read at this answer's basis, its HEAD in the same batch as the kind, with every openFile check. When
   * that read fails on every endpoint after a consistent endpoint read the kind (its own failure unreachable, a
   * JSON-RPC error or BASIS_STALE, never a reply that failed validation), the answer is still FILE, `open` UNKNOWN.
   */
  | {
      kind: "efs.object";
      status: "FILE";
      file: FileRef;
      creator: PrincipalId;
      open: OpenResult;
      basis: Basis;
      evidence: Evidence;
    }
  /**
   * A record of a Type other than a folder's (a revision, a text, a topic, any record): a valid id with nothing to open
   * here, answered with its Type (`typeId`, the body checked against the id under it) so a caller can route it (a
   * text/1 id to textsOf, a revision id to openFile by revision, any record to readRecords).
   */
  | { kind: "efs.object"; status: "RECORD"; typeId: TypeId; basis: Basis; evidence: Evidence }
  /** Neither a record nor a created subject: nothing has this id. */
  | { kind: "efs.object"; status: "ABSENT_PROVEN"; basis: Basis; evidence: Evidence }
  /**
   * INVALID: not a 32-byte id (no read). UNKNOWN: the kind itself could not be read (or endpoints disagreed on it):
   * nothing decided.
   */
  | {
      kind: "efs.object";
      status: "UNKNOWN" | "INVALID";
      reason: Reason;
      basis?: Basis;
      evidence: Evidence;
    };

/**
 * A session that notes whether any call it carried failed at the transport (unreachable or a JSON-RPC error): only
 * outcomes a read was given (chain/basis.ts observed), never those of a try the pin guard discarded and sent again
 * (PM review of #63, C4: that try's failures would make a later validation failure look like a transport one).
 */
function watchCalls(s: Session): { session: Session; callFailed: () => boolean } {
  let failedCall = false;
  return {
    session: observed(s, (_rq, outs) => {
      if (outs.some((o) => !o.ok)) failedCall = true;
    }),
    callFailed: () => failedCall,
  };
}

/**
 * What an object link's id is, from one batched read: a files-directory/1 record is a FOLDER; a record of any other
 * Type is a RECORD with its Type; else a created subject is a FILE (then opened under the Lens); else ABSENT_PROVEN.
 * The kind is fixed by the id itself (a folder's id is its record, which only its creator may publish), so the answer
 * never changes after the fact. INVALID only for input that is not a 32-byte id.
 */
export async function openObject(
  efs: Efs,
  id: Hex,
  o: ReadOpts & EveryoneOpts = {},
): Promise<ObjectOpen> {
  const none: Evidence = { attempts: [], requests: 0 };
  if (!/^0x[0-9a-fA-F]{64}$/.test(id ?? ""))
    return {
      kind: "efs.object",
      status: "INVALID",
      reason: reason("UNSUPPORTED_PROFILE", "never", "an object id is 32 bytes of hex"),
      evidence: none,
    };
  const target = lower(id);
  const split = splitLens(lensArg(efs, o.lens));
  checkLensSize(efs, split.authors.length);
  // A file under everyone continues as openFile's read of the same file does: one cursor serves both.
  const query = everyoneQuery(efs.deployment, "file", [target], split);
  if (!split.everyone && o.cursor !== undefined)
    throw misuse("openObject: a cursor continues an everyone read (a Lens ending with everyone)");
  const budget = split.everyone ? everyoneBudget(o.budget, "openObject") : 0;
  const cursor =
    split.everyone && o.cursor !== undefined
      ? checkCursor(o.cursor, query, "openObject")
      : undefined;
  const pin = await everyoneBasis(efs, cursor, o);
  const ctx: Ctx = { efs, requests: pin.evidence.requests };
  if (!pin.ok)
    return { kind: "efs.object", status: "UNKNOWN", reason: pin.reason, evidence: pin.evidence };
  const basis = pin.basis;
  const lens = lensArg(efs, o.lens);
  type Kind =
    | { kind: "folder"; owner: PrincipalId }
    | { kind: "file"; creator: PrincipalId; open: RevisionOpen; fromEveryone?: boolean }
    | { kind: "absent" }
    | { kind: "other"; typeId: Hex };
  // The file kind as a consistent endpoint read it, kept across failover: when every endpoint then fails the HEAD or
  // revision read, the answer is still FILE (routing needs the kind) with its open UNKNOWN. Endpoints that disagree on
  // the creator leave nothing kept, and the whole answer is UNKNOWN.
  let fileKind: { creator: PrincipalId } | "conflict" | null = null;
  const keepFile = (creator: PrincipalId) => {
    if (fileKind === null) fileKind = { creator };
    else if (fileKind !== "conflict" && fileKind.creator !== creator) fileKind = "conflict";
  };
  const r = await onEndpoint<Kind>(
    efs._internal.pool,
    async (s) => {
      // One round trip for the kind and, speculatively, the file's HEAD under the Lens: a file link then costs what
      // openFile does. The HEAD answer is read only when the kind is FILE, and discarded otherwise.
      // Under everyone the HEAD is the picker's (fileThroughEveryone), read once the kind is FILE.
      ctx.requests += split.everyone ? 2 : 3;
      const [rec, sub, head] = await callsAt(s, basis, [
        recordCall(efs.deployment, lower(target)),
        subjectInfoCall(efs, target),
        ...(split.everyone ? [] : [headCall(efs, lens, target)]),
      ]);
      // The record, hash-checked with its own Type: a folder (and its owner) or another record, never from a header.
      const fr = decodeFolderRecord(efs, target, rec);
      if (!fr.ok) return fr;
      if (fr.value.status === "PRESENT") {
        if (fr.value.directory)
          return { ok: true, value: { kind: "folder", owner: fr.value.owner } };
        const typed = decodeRecord(target, rec);
        if (!typed.ok) return typed;
        return { ok: true, value: { kind: "other", typeId: typed.value.typeId } };
      }
      const c = decodeCreator(sub);
      if (!c.ok) return c;
      if (!c.value) return { ok: true, value: { kind: "absent" } };
      const creator = c.value;
      // The kind is kept for the fallback only when this endpoint's open failed the way a healthy endpoint can
      // (unreachable, a JSON-RPC error, a different basis). An endpoint whose reply failed validation in this step is
      // not consistent, and its kind is dropped.
      const fail = (
        f: { ok: false; retryElsewhere: boolean; reason: Reason },
        transport: boolean,
      ) => {
        if (transport || f.reason.code === "BASIS_STALE") keepFile(creator);
        return f;
      };
      if (split.everyone) {
        const watched = watchCalls(s);
        const got = await fileThroughEveryone(
          ctx,
          watched.session,
          basis,
          target,
          split,
          budget,
          query,
          cursor,
        );
        if (!got.ok) return fail(got, watched.callFailed());
        return { ok: true, value: { kind: "file", creator, ...got.value } };
      }
      // A created subject: its file, opened from the batched HEAD at this basis on this endpoint (every openFile check,
      // the HEAD law included, runs in openSelected).
      const sel = decodeHead(head, lens);
      if (!sel.ok) return fail(sel, !head?.ok);
      const watched = watchCalls(s);
      const open = await openSelected(ctx, watched.session, basis, target, sel.value);
      if (!open.ok) return fail(open, watched.callFailed());
      return { ok: true, value: { kind: "file", creator, open: open.value } };
    },
    o,
  );
  const evidence: Evidence = {
    attempts: [...pin.evidence.attempts, ...r.attempts],
    requests: ctx.requests,
  };
  if (!r.ok) {
    const kept = fileKind as { creator: PrincipalId } | "conflict" | null;
    if (kept !== null && kept !== "conflict")
      return {
        kind: "efs.object",
        status: "FILE",
        file: { kind: "file", subject: target as SubjectId },
        creator: kept.creator,
        open: { kind: "efs.open", status: "UNKNOWN", reason: r.reason, basis, evidence },
        basis,
        evidence,
      };
    return {
      kind: "efs.object",
      status: "UNKNOWN",
      reason: cursor ? staleIfPruned(r.reason) : r.reason,
      basis,
      evidence,
    };
  }
  const v = r.value;
  if (v.kind === "folder")
    return {
      kind: "efs.object",
      status: "FOLDER",
      folder: { kind: "folder", directory: target as RecordId, owner: v.owner },
      basis,
      evidence,
    };
  if (v.kind === "absent") return { kind: "efs.object", status: "ABSENT_PROVEN", basis, evidence };
  if (v.kind === "other")
    return { kind: "efs.object", status: "RECORD", typeId: v.typeId as TypeId, basis, evidence };
  const file: FileRef = { kind: "file", subject: target as SubjectId };
  const open = everyoneResult(
    { open: v.open, fromEveryone: v.fromEveryone === true },
    basis,
    evidence,
  );
  return { kind: "efs.object", status: "FILE", file, creator: v.creator, open, basis, evidence };
}

// ---- a path link: names below a folder named by its id

export interface OpenPathOpts extends Omit<ResolvePathOpts, "lens"> {
  /** Who is reading: first in the default Lens. Leave it out for a reader with no account. */
  reader?: Address | PrincipalId;
  /** What follows the reader and the folder's creator in the default Lens (default: the client's default Lens). */
  base?: LensInput;
  /**
   * Read under this Lens in place of the default one (no owner read for a home), for example
   * `acceptSuggestedLens(link.suggested)` once the reader chooses the sender's view. A link's suggestion is never used
   * on its own. With `reader` or `base` it is MISUSE (to put the reader first, pass `efs.lens.mineFirst(reader, lens)`).
   */
  lens?: LensInput;
  /**
   * The reader declines the link's suggested view: read under the default Lens (the reader, the owner, `base`). A
   * link that carries `suggested` with neither `lens` nor this is MISUSE (PM 2026-12-08): a suggestion is accepted or
   * declined, never dropped without a word. Ignored when the link carries none.
   */
  declineSuggested?: true;
}

export type PathOpen =
  /** resolvePath's answer for the names, with the Lens they were resolved under. */
  | (PathResolution & { lens: Lens })
  /** The id could not be read, or is not a folder (a file included): no name was resolved, so no Lens. */
  | {
      kind: "efs.path";
      status: "INVALID" | "UNKNOWN";
      reason: Reason;
      basis?: Basis;
      evidence: Evidence;
    }
  /** Nothing has the link's id, neither a folder nor a file: openObject's own answer, at its basis. */
  | Extract<ObjectOpen, { status: "ABSENT_PROVEN" }>;

// ---- a home: an address as a folder parent

export type HomeOpen =
  | {
      kind: "efs.home";
      /** A home always exists (any address but zero): PRESENT with its owner, read at `basis`. */
      status: "PRESENT";
      home: HomeRef & { owner: PrincipalId };
      /** The default Lens to show it under: the reader, then the home's owner, then `base` (efs.lens.place). */
      lens: Lens;
      basis: Basis;
      evidence: Evidence;
    }
  | { kind: "efs.home"; status: "UNKNOWN"; reason: Reason; basis?: Basis; evidence: Evidence };

/**
 * Open a home (`/0x<address>`, a HomeLink with no names): the address's author identity at one block (the gateway's
 * Keys.principalFor: a key account's key principal, a contract's Realm contract principal), and the Lens to list it
 * under, the reader first, then that owner, then `base`. List it with listFolder(efs, home, { lens }).
 */
export async function openHome(
  efs: Efs,
  address: Address,
  o: CallOpts & { reader?: Address | PrincipalId; base?: LensInput } = {},
): Promise<HomeOpen> {
  const home = checkParent({ kind: "home", address }) as HomeRef;
  const { reader, base: baseInput, ...read } = o;
  refuseViewLens(baseInput, "openHome base");
  // Checked before any request: a wrong base is MISUSE naming `base`.
  const base = baseInput === undefined ? undefined : lensArg(efs, baseInput, "base");
  const pin = await efs.at("latest", read);
  if (pin.status !== "VERIFIED")
    return {
      kind: "efs.home",
      status: "UNKNOWN",
      reason: pin.status === "UNKNOWN" ? pin.reason : reason("NOT_VERIFIED_DEPLOYMENT", "never"),
      evidence: pin.evidence,
    };
  const basis = pin.basis;
  let requests = pin.evidence.requests;
  const r = await onEndpoint<PrincipalId>(
    efs._internal.pool,
    async (s) => {
      requests += 1;
      const [out] = await callsAt(s, basis, [principalProbe(home.address)]);
      return decodePrincipal(efs, home.address, out);
    },
    read,
  );
  const evidence: Evidence = { attempts: [...pin.evidence.attempts, ...r.attempts], requests };
  if (!r.ok) return { kind: "efs.home", status: "UNKNOWN", reason: r.reason, basis, evidence };
  const lens = efs.lens.place({
    ...(reader !== undefined ? { reader } : {}),
    owner: r.value,
    ...(base ? { base } : {}),
  });
  return {
    kind: "efs.home",
    status: "PRESENT",
    home: { ...home, owner: r.value },
    lens,
    basis,
    evidence,
  };
}

/**
 * Open a path link: names below a folder named by its id (`~efs/o/<folder>/<name>/…`, a PathLink) or below a home
 * (`/0x<address>/<name>/…`, a HomeLink with names). For a folder, the id's kind first (openObject), then its names
 * (resolvePath); for a home, its owner (openHome), then its names. The Lens is `lens` when the caller passes one;
 * else the reader, then the folder's creator or the home's owner, then `base` (efs.lens.place). A link's suggested
 * view is never used on its own: the reader accepts it (acceptSuggestedLens) and the caller passes it. Any id
 * that is not a folder, a file included, is INVALID: a file has no names below it, so the file itself is never what
 * the link opens. An id nothing has is openObject's ABSENT_PROVEN (`kind: "efs.object"`), never a missing name.
 * `evidence` covers both reads. Every answer for the names carries `lens`, the Lens they were resolved under, so the
 * entry opens the same way. ABSENT_PROVEN for a name is "not there under that Lens": an entry by an author outside it
 * is not shown. A writer sharing a path into a folder it doesn't own suggests a Lens naming itself in the link
 * (`suggestLens`).
 */
export async function openPath(
  efs: Efs,
  link: PathLink | HomeLink,
  o: OpenPathOpts = {},
): Promise<PathOpen> {
  if ((link?.kind !== "path" && link?.kind !== "home") || !Array.isArray(link.names))
    throw misuse(
      "openPath: link is a PathLink or a HomeLink with its names (a parseLink result's `target` when status is 'OK')",
    );
  if (link.names.length === 0)
    throw misuse(
      link.kind === "home"
        ? "openPath: a home link with no names is the home itself: open it with openHome"
        : "openPath: a path link has at least one name (with none, open it with openObject)",
    );
  if ((link as unknown as Record<string, unknown>)["lens"] !== undefined)
    throw misuse(
      "openPath: a link carries a suggested view, never a Lens: pass { lens: acceptSuggestedLens(link.suggested) } once the reader accepts it",
    );
  const { reader, base: baseInput, lens: lensInput, declineSuggested, ...read } = o;
  if (declineSuggested !== undefined && declineSuggested !== true)
    throw misuse("openPath: declineSuggested is true or left out");
  if (link.suggested !== undefined && lensInput === undefined && declineSuggested !== true)
    throw misuse(
      "openPath: this link suggests a view (link.suggested): pass { lens: acceptSuggestedLens(link.suggested) } if the reader accepts it, or { declineSuggested: true } to read under the default Lens",
    );
  if (lensInput !== undefined && (reader !== undefined || baseInput !== undefined))
    throw misuse(
      "openPath: lens replaces the default Lens, so reader and base don't apply (efs.lens.mineFirst(reader, lens) puts the reader first)",
    );
  refuseViewLens(baseInput, "openPath base");
  const given = lensInput === undefined ? undefined : lensArg(efs, lensInput, "lens");
  const base = baseInput === undefined ? undefined : lensArg(efs, baseInput, "base");
  // A link with a trailing slash names a folder (8b): its last name is a folder step too.
  if (link.trailingSlash !== undefined && link.trailingSlash !== true)
    throw misuse("openPath: link.trailingSlash is true or left out");
  if (link.trailingSlash) read.folder = true;
  // The home or folder the link starts from is read with the call's own options; the walk's budget and cursor are
  // resolvePath's.
  const { budget: _b, cursor: _c, folder: _f, maxSegments: _m, ...call } = read;
  if (link.kind === "home" && given) {
    // The caller's Lens: no owner to read. resolvePath checks the home itself at its first name.
    const lens = given;
    const r = await resolvePath(
      efs,
      { from: { kind: "home", address: link.address }, segments: link.names },
      { ...read, lens },
    );
    return { ...r, lens };
  }
  if (link.kind === "home") {
    const h = await openHome(efs, link.address, {
      ...call,
      ...(reader !== undefined ? { reader } : {}),
      ...(baseInput !== undefined ? { base: baseInput } : {}),
    });
    if (h.status !== "PRESENT")
      return {
        kind: "efs.path",
        status: "UNKNOWN",
        reason: h.reason,
        ...(h.basis ? { basis: h.basis } : {}),
        evidence: h.evidence,
      };
    const lens = h.lens;
    const r = await resolvePath(efs, { from: h.home, segments: link.names }, { ...read, lens });
    const evidence: Evidence = {
      attempts: [...h.evidence.attempts, ...r.evidence.attempts],
      requests: h.evidence.requests + r.evidence.requests,
    };
    return { ...r, lens, evidence };
  }
  const obj = await openObject(efs, link.folder, call);
  if (obj.status === "ABSENT_PROVEN") return obj;
  const at = obj.basis ? { basis: obj.basis } : {};
  if (obj.status === "UNKNOWN")
    return {
      kind: "efs.path",
      status: "UNKNOWN",
      reason: obj.reason,
      ...at,
      evidence: obj.evidence,
    };
  if (obj.status !== "FOLDER")
    return {
      kind: "efs.path",
      status: "INVALID",
      reason:
        obj.status === "FILE"
          ? reason(
              "UNSUPPORTED_PROFILE",
              "never",
              "the link's id is a file, and a file has no names below it",
            )
          : obj.status === "RECORD"
            ? reason(
                "UNSUPPORTED_PROFILE",
                "never",
                `the link's id is a record of Type ${obj.typeId}, not a folder`,
              )
            : obj.reason,
      ...at,
      evidence: obj.evidence,
    };
  const lens =
    given ??
    efs.lens.place({
      ...(reader !== undefined ? { reader } : {}),
      owner: obj.folder.owner,
      ...(base ? { base } : {}),
    });
  const r = await resolvePath(efs, { from: obj.folder, segments: link.names }, { ...read, lens });
  const evidence: Evidence = {
    attempts: [...obj.evidence.attempts, ...r.evidence.attempts],
    requests: obj.evidence.requests + r.evidence.requests,
  };
  return { ...r, lens, evidence };
}
