// SPDX-License-Identifier: MIT
// A file at a path through everyone (S4; James 2026-12-03, PM working rulings 2026-12-11, agreed with the contracts
// dev). When a Lens ends with the everyone token, a name the Lens's authors are silent at is answered from anyone:
//
//   1. Listed authors first, as today (the existing chain readers, unchanged); everyone only where they are silent.
//   2. A listed author's MASK at the name stops the read ("hidden", with that author); everyone is never consulted.
//   3. Where they are silent, the candidates are the files anyone's BOUND name entry at the path names, once each. The
//      winner has the NEWEST SAVE: the highest head admission among the file's BOUND heads from anyone (rankOf). An
//      admission moves on every bind (a re-bind and a restore included), so a re-save bumps a file; a masked or
//      released head is skipped; a file with no BOUND head is no candidate. Admissions never tie.
//
// The law these rows keep is the FILES VALIDATOR's (FilesFinalValidator, the index's final-phase validator, on every
// Realm this SDK supports for everyone reads; LIMITATIONS): a HEAD binds only a files-root/1 or files-child/1 record
// naming its own file (it reverts code 7 for an address, 8 for anything else), and a FOLDER entry only a created
// subject or a directory record, with a files-name/3 record (codes 1, 4, 5, 6). So a save is a BOUND HEAD with a
// RECORD target, a file entry one with a SUBJECT target and a folder entry one with a RECORD target, read from the
// row's own target kind with no extra read; a row the validator would have refused is the endpoint's fault.
//   4. The version shown: listed authors' heads first (a MASK hides), then the newest BOUND head from anyone.
//   5. Case 8: only when no candidate has a save does the BOUND name entry with the highest admission answer, and it
//      may be a folder. Case 9: a file whose saves were all taken back answers only there, as a file with no content.
//   8a. A folder step (a walk's non-final step, or a final step the caller marks as a folder) picks among folder
//      entries only (placement): a file never takes it.
//
// The chain keeps the lists this reads (contracts: `position-authors`, family 20, per name; `head-authors`, family 22,
// per file), append-only in FIRST-statement order, so "newest save" is not their order: a level is read until the
// BOUND authors found equal the list's `live` count (live 0: the level is empty, no page read). A winner from a partial
// scan is never returned: past the caller's budget the read is UNKNOWN UNFINISHED with `next`, and the next call reads
// on at the same block.
//
// The seams (PM 2026-12-11): the rank is ONE function (rankOf: James may switch "newest save" to "newest revision"),
// and the whole picker is ONE function (pickAt) every read calls through runPick, so a future contracts reader "winner
// at a position" replaces it with no change in answers. Its cases are the vector table test/vectors/everyone-winner.json.
//
// On chain today: a contract can read the same lists (TopicLookupReader.byName and authorCount for a name;
// IndexReads.postingHeadOf/postingSliceOf with LedgerViews.authorHeads for a file's head-authors) and apply the same
// rule, but no deployed reader picks the winner: the pick is TypeScript only until a "winner at a position" reader.
import { decodeFunctionResult, encodeFunctionData, keccak256 } from "viem";
import { type CallRequest, callsAt } from "../chain/basis.js";
import {
  type Attempt,
  type Basis,
  limitsRefused,
  onEndpoint,
  type Session,
  type Step,
} from "../chain/pool.js";
import type { RpcOutcome } from "../chain/rpc.js";
import {
  type Efs,
  type EveryonePageOpts,
  type EveryoneUnfinished,
  type LensSplit,
  lensKey,
  pageBudget,
} from "../client.js";
import { type CallOpts, misuse, type Reason, reason } from "../core/errors.js";
import { type Address, type Hex, lower, type PrincipalId, ZERO_WORD } from "../core/hex.js";
import { utf8Encode } from "../core/platform.js";
import {
  indexAbi,
  ledgerAbi,
  ledgerReadsAbi,
  ledgerViewsAbi,
  topicLookupReaderAbi,
} from "../generated/abis.js";
import { FILES, PURPOSES } from "../generated/constants.js";
import { positionKey } from "../protocol/keys.js";
import {
  chainStatus,
  headConsistent,
  headState,
  headsAtServed,
  strictlyIncreasing,
} from "../protocol/status.js";
import { cursorRefused, seal, sealed, snapshotCursor } from "./cursor-seal.js";

/** A head's state, as the ledger keeps it (protocol/status.ts HEAD_STATES). */
export type HeadState = "UNSET" | "BOUND" | "MASKED" | "RELEASED";

/** One author's head at one position: a name's FOLDER position, or a file's HEAD position. */
export interface PickHead {
  author: PrincipalId;
  state: HeadState;
  /** FILES.targetKind: SUBJECT (2) a file, RECORD (1) a folder at a name or a revision at a HEAD. */
  targetKind: number;
  target: Hex;
  /** The admission of the head's latest statement (ledger order: every bind takes a new one). */
  admission: bigint;
  /** The binding's own revision (its statements counted). */
  revision: bigint;
}

/** Which list a read needs: the name's authors, or a file's HEAD authors. */
export type ListKey = { level: "name" } | { level: "file"; file: Hex };

/** What the picker reads from (the chain, or a vector table's lists). */
export interface PickSource {
  /** A list's head: its `live` count (authors BOUND there now), and where a read from its newest end starts. */
  open(list: ListKey): Promise<Step<{ live: number; start: string }>>;
  /**
   * Up to `n` entries before `at`, newest first-stated first: `read` the entries this read took (1 to `n`), `rows`
   * their heads (a reader may leave out an entry that is not BOUND; never a BOUND one). `next` is where the next read
   * starts, null at the list's start.
   */
  page(
    list: ListKey,
    at: string,
    n: number,
  ): Promise<Step<{ rows: PickHead[]; read: number; next: string | null }>>;
  /** The listed authors' own heads at a file's HEAD position, in Lens order (none for a Lens of the token alone). */
  fileLens(file: Hex): Promise<Step<PickHead[]>>;
}

/** One list's progress: its live count, where to read on, whether it is done, and the BOUND rows found. */
export interface ListProgress {
  live: number;
  at: string | null;
  done: boolean;
  rows: PickHead[];
}
/** What a pick has read so far: plain data (pickStateToWire for a cursor). */
export interface PickState {
  name?: ListProgress;
  files: Record<string, ListProgress>;
  fileLens: Record<string, PickHead[]>;
}
export const newPickState = (): PickState => ({ files: {}, fileLens: {} });

/** Where a pick is: at a name (an entry, then its version), or at a file (its version only: openFile, fileVersions). */
export type PickBase =
  | {
      at: "name";
      folderStep: boolean;
      everyone: boolean;
      /** The listed authors' heads at the name, in Lens order (as the Lens readers decided them). */
      nameLens: readonly PickHead[];
      /** How many authors the Lens lists: with none, a file's version needs no read of their heads. */
      listed: number;
    }
  | { at: "file"; file: Hex; everyone: boolean; listed: number };

/** The name entry a pick chose. */
export interface Chosen {
  head: PickHead;
  by: "lens" | "save" | "placement";
  fromEveryone: boolean;
}
/** A file's version as a pick chose it. */
export type VersionPick =
  | { status: "PRESENT"; head: PickHead; by: "lens" | "save"; fromEveryone: boolean }
  /** A listed author's mask on the file's HEAD: hidden by them. */
  | { status: "MASKED"; by: PrincipalId }
  /** Nobody's BOUND (a file with no content). */
  | { status: "ABSENT_PROVEN" };

export type Picked =
  /** The entry, and its version (null for a folder or a target that is no file). */
  | { status: "PRESENT"; entry: Chosen; version: VersionPick | null }
  /** At a file: its version. */
  | { status: "VERSION"; version: VersionPick }
  /** A listed author's mask at the name: hidden by them, and everyone never consulted. */
  | { status: "MASKED"; by: PrincipalId }
  /** A folder step whose answer is a file (a listed author's, or everyone's only entries). */
  | { status: "NOT_A_FOLDER"; entry: Chosen }
  | { status: "ABSENT_PROVEN" };

export type PickStep =
  | Picked
  /** The read a decision needs next: never a winner from a list not read to its end. */
  | { status: "NEED"; list: ListKey | { level: "fileLens"; file: Hex } }
  /** Admissions that tie: the reads' fault (the chain gives every statement its own). */
  | { status: "FAULT"; detail: string };

const FILE_KIND = FILES.targetKind.SUBJECT;
const FOLDER_KIND = FILES.targetKind.RECORD;
/** A save: a HEAD bound to a revision record (the files validator admits no other HEAD target). */
const SAVE_KIND = FILES.targetKind.RECORD;
const key = (x: Hex): string => x.toLowerCase();

/**
 * THE RANK (one function; James may switch "newest save" to "newest revision"): a file's newest save, the BOUND head
 * with the highest admission, or null when none is BOUND. Masked and released heads never rank.
 */
export function rankOf(heads: readonly PickHead[]): PickHead | null {
  let best: PickHead | null = null;
  for (const h of heads)
    if (
      h.state === "BOUND" &&
      h.targetKind === SAVE_KIND &&
      (!best || h.admission > best.admission)
    )
      best = h;
  return best;
}

/** The first listed author with a stance (BOUND or MASKED), as the Lens readers decide (MASK_BEATS_FALLTHROUGH). */
const firstStance = (heads: readonly PickHead[]) =>
  heads.find((h) => h.state === "BOUND" || h.state === "MASKED");

/** The highest admission among `hs`, or a FAULT when two tie. */
function newest(hs: readonly PickHead[]): PickHead | { fault: string } | null {
  let best: PickHead | null = null;
  for (const h of hs) {
    if (best && h.admission === best.admission && h !== best)
      return { fault: `two heads share admission ${h.admission}` };
    if (!best || h.admission > best.admission) best = h;
  }
  return best;
}

/** A file's version: listed authors first (a mask hides), then the newest BOUND head from anyone. */
function versionAt(
  file: Hex,
  everyone: boolean,
  listed: number,
  st: PickState,
): VersionPick | PickStep {
  const lens = listed === 0 ? [] : st.fileLens[key(file)];
  if (!lens) return { status: "NEED", list: { level: "fileLens", file } };
  const l = firstStance(lens);
  if (l?.state === "BOUND") return { status: "PRESENT", head: l, by: "lens", fromEveryone: false };
  if (l?.state === "MASKED") return { status: "MASKED", by: l.author };
  if (!everyone) return { status: "ABSENT_PROVEN" };
  const list = st.files[key(file)];
  if (!list?.done) return { status: "NEED", list: { level: "file", file } };
  const r = rankOf(list.rows);
  return r
    ? { status: "PRESENT", head: r, by: "save", fromEveryone: true }
    : { status: "ABSENT_PROVEN" };
}
const isPick = (v: VersionPick | PickStep): v is PickStep =>
  v.status === "NEED" || v.status === "FAULT";

/** An entry, with its version when it names a file. */
function withVersion(entry: Chosen, everyone: boolean, listed: number, st: PickState): PickStep {
  if (entry.head.targetKind !== FILE_KIND) return { status: "PRESENT", entry, version: null };
  const v = versionAt(entry.head.target, everyone, listed, st);
  return isPick(v) ? v : { status: "PRESENT", entry, version: v };
}

/**
 * THE PICKER (one function every everyone read calls, through runPick): the answer from what has been read, or the
 * read it needs next. Pure: the same reads give the same answer, so a contracts reader can be built to its table.
 */
export function pickAt(base: PickBase, st: PickState): PickStep {
  if (base.at === "file") {
    const v = versionAt(base.file, base.everyone, base.listed, st);
    return isPick(v) ? v : { status: "VERSION", version: v };
  }
  // 1, 2: listed authors first, as the Lens readers decide; a mask stops the read.
  const listed = firstStance(base.nameLens);
  if (listed?.state === "MASKED") return { status: "MASKED", by: listed.author };
  if (listed) {
    const entry: Chosen = { head: listed, by: "lens", fromEveryone: false };
    if (base.folderStep)
      return listed.targetKind === FOLDER_KIND
        ? { status: "PRESENT", entry, version: null }
        : { status: "NOT_A_FOLDER", entry };
    return withVersion(entry, base.everyone, base.listed, st);
  }
  if (!base.everyone) return { status: "ABSENT_PROVEN" };
  if (!st.name?.done) return { status: "NEED", list: { level: "name" } };
  // Only BOUND entries naming a file or a folder take part; a stranger's mask hides nothing.
  const bound = st.name.rows.filter(
    (h) => h.state === "BOUND" && (h.targetKind === FILE_KIND || h.targetKind === FOLDER_KIND),
  );
  const placed = (hs: readonly PickHead[], by: Chosen["by"]): Chosen | { fault: string } | null => {
    const n = newest(hs);
    return n && "fault" in n ? n : n ? { head: n, by, fromEveryone: true } : null;
  };
  // 8a: a folder step picks among folder entries only, by placement.
  if (base.folderStep) {
    const dir = placed(
      bound.filter((h) => h.targetKind === FOLDER_KIND),
      "placement",
    );
    if (dir && "fault" in dir) return { status: "FAULT", detail: dir.fault };
    if (dir) return { status: "PRESENT", entry: dir, version: null };
    const any = placed(bound, "placement");
    if (any && "fault" in any) return { status: "FAULT", detail: any.fault };
    return any ? { status: "NOT_A_FOLDER", entry: any } : { status: "ABSENT_PROVEN" };
  }
  // 3: the candidates, once each, in list order; each file's list read to its end before any winner.
  const files: Hex[] = [];
  const once = new Set<string>();
  for (const h of bound)
    if (h.targetKind === FILE_KIND && !once.has(key(h.target))) {
      once.add(key(h.target));
      files.push(h.target);
    }
  for (const f of files)
    if (!st.files[key(f)]?.done) return { status: "NEED", list: { level: "file", file: f } };
  const ranked: { file: Hex; save: PickHead }[] = [];
  for (const f of files) {
    const save = rankOf((st.files[key(f)] as ListProgress).rows);
    if (save) ranked.push({ file: f, save });
  }
  if (ranked.length > 0) {
    const top = newest(ranked.map((r) => r.save));
    if (top && "fault" in top) return { status: "FAULT", detail: top.fault };
    const win = ranked.find((r) => r.save === top) as { file: Hex; save: PickHead };
    // The file's entry: the newest placement among the entries that name it.
    const entry = placed(
      bound.filter((h) => h.targetKind === FILE_KIND && key(h.target) === key(win.file)),
      "save",
    );
    if (!entry || "fault" in entry) return { status: "FAULT", detail: entry?.fault ?? "no entry" };
    return withVersion(entry, base.everyone, base.listed, st);
  }
  // 5, 6: no candidate has a save: the newest BOUND entry answers, a folder or a file with no content.
  const last = placed(bound, "placement");
  if (last && "fault" in last) return { status: "FAULT", detail: last.fault };
  return last ? withVersion(last, base.everyone, base.listed, st) : { status: "ABSENT_PROVEN" };
}

/** The most entries one list read returns: TopicLookupReader's BY_NAME_MAX (the chain's own page). */
export const LIST_PAGE = 64;
/**
 * The default budget of an everyone read: the most READS one call makes when the caller leaves `budget` out (a link,
 * which can't choose). A read is one list entry, or one other read (a list's head, the listed authors' heads, a name's
 * read-back in a listing). Not a cap on the answer: pass a larger budget, or read on from `next`.
 *
 * Why 1,024: it bounds what one call costs an endpoint, whoever wrote at the name. A name's list is read 64 entries an
 * eth_call (byName, about 1.6M gas: 140,579 + 22,752 a row on the gas model's figures), so 1,024 is 16 such calls; a
 * file's head-authors entry costs about two requests (its share of an authorHeads call, and its admission row), so a
 * call never makes more than about 3 x budget requests. 1,024 still answers a name with hundreds of authors in one
 * call, and a name a crowd uses (thousands of entries) in a few, each with `next`.
 */
export const DEFAULT_EVERYONE_BUDGET = 1024;

const fault = (detail: string): Step<never> => ({
  ok: false,
  retryElsewhere: true,
  reason: reason("RPC_ERROR", "transient", detail),
});

/**
 * The reads' driver: pickAt, then the read it needs, until an answer or the budget runs out. The budget counts READS:
 * each list entry read is one, and each other read (a list's head, the listed authors' heads at a file) is one; every
 * read is charged and none starts once the budget is spent, so a call makes at most `budget` of them (callers give at
 * least 1, so every call moves). A list is read from its newest end until the BOUND authors found equal its live count, or its
 * start; live 0 reads no page. A list that ends short of its live count, an author BOUND twice in one list, or a tie
 * is the endpoint's fault (fail over). `state` is the progress so far (a cursor's), and is not changed. `read`: the
 * entries this call read.
 */
export async function runPick(
  base: PickBase,
  src: PickSource,
  o: { budget: number; page?: number },
  state: PickState,
): Promise<
  Step<
    { done: true; picked: Picked; read: number } | { done: false; state: PickState; read: number }
  >
> {
  const st: PickState = pickStateFromWire(pickStateToWire(state));
  let left = o.budget;
  const page = Math.max(1, Math.min(o.page ?? LIST_PAGE, LIST_PAGE));
  // Each list's BOUND authors so far, for the "BOUND twice" check (a Set: a busy name has thousands).
  const authorsOf = new Map<ListProgress, Set<string>>();
  const seenIn = (l: ListProgress) => {
    const had = authorsOf.get(l);
    if (had) return had;
    const x = new Set(l.rows.map((r) => key(r.author)));
    authorsOf.set(l, x);
    return x;
  };
  const stop = () => ({
    ok: true as const,
    value: { done: false as const, state: st, read: o.budget - left },
  });
  for (;;) {
    const p = pickAt(base, st);
    if (p.status === "FAULT") return fault(`everyone: ${p.detail}`);
    if (p.status !== "NEED")
      return { ok: true, value: { done: true, picked: p, read: o.budget - left } };
    // Every read is charged, and none starts past the budget: a call reads at most `budget`.
    if (left <= 0) return stop();
    const need = p.list;
    if (need.level === "fileLens") {
      left -= 1;
      const got = await src.fileLens(need.file);
      if (!got.ok) return got;
      st.fileLens[key(need.file)] = got.value;
      continue;
    }
    const slot = (): ListProgress | undefined =>
      need.level === "name" ? st.name : st.files[key(need.file)];
    let l = slot();
    if (!l) {
      left -= 1;
      const head = await src.open(need);
      if (!head.ok) return head;
      l = { live: head.value.live, at: head.value.start, done: head.value.live === 0, rows: [] };
      if (need.level === "name") st.name = l;
      else st.files[key(need.file)] = l;
      continue;
    }
    const n = Math.min(page, left);
    const got = await src.page(need, l.at as string, n);
    if (!got.ok) return got;
    const { rows, read } = got.value;
    if (!Number.isInteger(read) || read < 1 || read > n || rows.length > read)
      return fault("everyone: a list page of another size than asked");
    left -= read;
    const once = seenIn(l);
    for (const r of rows) {
      if (r.state !== "BOUND") continue;
      if (once.has(key(r.author))) return fault("everyone: one author BOUND twice in one list");
      once.add(key(r.author));
      l.rows.push(r);
    }
    l.at = got.value.next;
    if (l.rows.length > l.live)
      return fault("everyone: more BOUND authors than the list's live count");
    if (l.rows.length === l.live) l.done = true;
    else if (l.at === null) return fault("everyone: a list ended short of its live count");
  }
}

/** A PickHead as plain JSON (bigints as decimal strings). */
type WireHead = Omit<PickHead, "admission" | "revision"> & { admission: string; revision: string };
/** @internal */
export interface WirePickState {
  name?: Omit<ListProgress, "rows"> & { rows: WireHead[] };
  files: Record<string, Omit<ListProgress, "rows"> & { rows: WireHead[] }>;
  fileLens: Record<string, WireHead[]>;
}
const toWire = (h: PickHead): WireHead => ({
  ...h,
  admission: String(h.admission),
  revision: String(h.revision),
});
const fromWire = (h: WireHead): PickHead => ({
  author: h.author,
  state: h.state,
  targetKind: Number(h.targetKind),
  target: h.target,
  admission: BigInt(h.admission),
  revision: BigInt(h.revision),
});
const listToWire = (l: ListProgress) => ({ ...l, rows: l.rows.map(toWire) });
const listFromWire = (l: WirePickState["files"][string]): ListProgress => ({
  live: Number(l.live),
  at: l.at,
  done: l.done === true,
  rows: l.rows.map(fromWire),
});
/** A pick's progress as plain JSON, for a cursor. */
export const pickStateToWire = (s: PickState): WirePickState => ({
  ...(s.name ? { name: listToWire(s.name) } : {}),
  files: Object.fromEntries(Object.entries(s.files).map(([k, v]) => [k, listToWire(v)])),
  fileLens: Object.fromEntries(Object.entries(s.fileLens).map(([k, v]) => [k, v.map(toWire)])),
});
/** A cursor's progress back as a PickState. */
export const pickStateFromWire = (w: WirePickState): PickState => ({
  ...(w.name ? { name: listFromWire(w.name) } : {}),
  files: Object.fromEntries(Object.entries(w.files).map(([k, v]) => [k, listFromWire(v)])),
  fileLens: Object.fromEntries(Object.entries(w.fileLens).map(([k, v]) => [k, v.map(fromWire)])),
});

// ---- the chain's lists

/** An unpinned BasisCommit: the reads are pinned by block hash instead (bytes.ts EMPTY_BASIS, kept here off its graph). */
const UNPINNED = {
  executionSet: ZERO_WORD,
  revision: 0,
  indexGeneration: 0,
  registryMutations: 0n,
  admissionHighWater: 0n,
  phase: 0,
};
const COMPLETE = 3; // Coverage.COMPLETE
const EXHAUSTED = 1; // TopicPageInfo.scanStatus
const callOf = (
  to: Hex,
  abi: readonly unknown[],
  fn: string,
  args: readonly unknown[],
): CallRequest => ({
  to: to as Address,
  data: encodeFunctionData({ abi: abi as never, functionName: fn, args } as never),
});
function decoded<T>(abi: readonly unknown[], fn: string, out: RpcOutcome | undefined): Step<T> {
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
        functionName: fn,
        data: out.result as Hex,
      } as never) as T,
    };
  } catch {
    return fault(`${fn} did not decode`);
  }
}
/** Not answered by this deployment or index (no reader, no list, a list the index can't vouch for): UNKNOWN, no failover. */
const cannot = (code: string, retry: "never" | "transient", detail: string): Step<never> => ({
  ok: false,
  retryElsewhere: false,
  reason: reason(code, retry, detail),
});
/** A topic reader's status: null when served (PRESENT); else the Step that answers it. */
function served(status: number, what: string): Step<never> | null {
  const st = chainStatus(status);
  if (st === "PRESENT") return null;
  if (st === "UNKNOWN")
    return cannot(
      "NOT_YET_DECIDABLE",
      "transient",
      `${what}: the index can't vouch for this list yet`,
    );
  // The SDK's query is well-formed and unpinned: any other status is this endpoint's.
  return fault(`${what} answered ${st}`);
}
const STATES: Readonly<Record<string, HeadState>> = {
  PRESENT: "BOUND",
  MASKED: "MASKED",
  RELEASED: "RELEASED",
};

type RawAuthorRow = {
  principalId: Hex;
  status: number;
  target: Hex;
  targetKind: number;
  revision: bigint;
  admission: bigint;
};
type RawInfo = { q: { status: number }; scanStatus: number; scanned: bigint; next: Hex };
type RawHead = {
  state: number;
  revision: bigint;
  admission: bigint;
  targetKind: number;
  target: Hex;
};

/**
 * @internal The chain as a PickSource, on one endpoint session at one block: a name's authors from
 * TopicLookupReader (authorCount's `yes` is the live count; byName pages of at most 64, newest first-stated first),
 * a file's HEAD authors from the index's head-authors list (postingHeadOf, postingSliceOf, LedgerViews.authorHeads,
 * each entry checked as its author's first HEAD statement), and the listed authors' own heads from headsAt.
 * `name` is the name's FOLDER position (absent for a pick at a file).
 */
export function chainSource(
  ctx: { efs: Efs; requests: number },
  s: Session,
  basis: Basis,
  authors: readonly PrincipalId[],
  name?: Hex,
): PickSource {
  const d = ctx.efs.deployment;
  const at = basis.blockHash;
  const calls = async (cs: CallRequest[]) => {
    ctx.requests += cs.length;
    return callsAt(s, at, cs);
  };
  const headPosition = (file: Hex) => positionKey(PURPOSES.head, file, ZERO_WORD);
  const lookup = d.readers.topicLookup;
  const family = d.index.headAuthorsFamily;
  const index = d.index.address;
  return {
    async open(list) {
      if (list.level === "name") {
        if (!lookup || !name)
          return cannot(
            "UNSUPPORTED_PROFILE",
            "never",
            "this deployment names no topic lookup reader: no list of a name's authors",
          );
        const [out] = await calls([
          callOf(lookup, topicLookupReaderAbi, "authorCount", [name, UNPINNED]),
        ]);
        const c = decoded<[{ status: number }, number, bigint, bigint]>(
          topicLookupReaderAbi,
          "authorCount",
          out,
        );
        if (!c.ok) return c;
        const [q, coverage, statements, yes] = c.value;
        const bad = served(Number(q.status), "authorCount");
        if (bad) return bad;
        if (Number(coverage) !== COMPLETE)
          return fault(`authorCount served PRESENT with coverage ${coverage}`);
        if (yes > statements) return fault("authorCount: more yes than authors");
        return { ok: true, value: { live: Number(yes), start: "0x" } };
      }
      if (!family || !index)
        return cannot("UNSUPPORTED_PROFILE", "never", "the deployment keeps no head-authors list");
      const [ix, head] = await calls([
        callOf(d.ledger, ledgerAbi, "index", []),
        callOf(index, indexAbi, "postingHeadOf", [family, ZERO_WORD, 0, headPosition(list.file)]),
      ]);
      const i = decoded<Hex>(ledgerAbi, "index", ix);
      if (!i.ok) return i;
      if (lower(i.value) !== lower(index))
        return cannot(
          "UNSUPPORTED_PROFILE",
          "never",
          "the live index is not the one the deployment names",
        );
      const h = decoded<[number, bigint, bigint, bigint, boolean]>(indexAbi, "postingHeadOf", head);
      if (!h.ok) return h;
      const [coverage, count, live] = h.value;
      if (Number(coverage) !== COMPLETE)
        return cannot(
          "NOT_YET_DECIDABLE",
          "transient",
          `the index does not vouch for this file's head-authors list (coverage ${coverage})`,
        );
      if (live > count) return fault("postingHeadOf: more live authors than authors");
      return { ok: true, value: { live: Number(live), start: String(count) } };
    },

    async page(list, from, n) {
      if (list.level === "name") {
        const [out] = await calls([
          callOf(lookup as Hex, topicLookupReaderAbi, "byName", [name, UNPINNED, from, n]),
        ]);
        const r = decoded<[RawInfo, readonly RawAuthorRow[]]>(topicLookupReaderAbi, "byName", out);
        if (!r.ok) return r;
        const [info, raw] = r.value;
        const bad = served(Number(info.q.status), "byName");
        if (bad) return bad;
        const read = Number(info.scanned);
        if (raw.length > read) return fault("byName: more rows than entries scanned");
        const end = Number(info.scanStatus) === EXHAUSTED;
        if (!end && info.next.length <= 2)
          return fault("byName: a page that is not the end gave no resume point");
        const rows: PickHead[] = [];
        for (const x of raw) {
          const state = STATES[chainStatus(x.status)];
          if (!state) return fault(`byName: an author row reads ${chainStatus(x.status)}`);
          rows.push({
            author: lower(x.principalId) as PrincipalId,
            state,
            targetKind: Number(x.targetKind),
            target: lower(x.target),
            admission: BigInt(x.admission),
            revision: BigInt(x.revision),
          });
        }
        return { ok: true, value: { rows, read, next: end ? null : info.next } };
      }
      const before = Number(from);
      const start = Math.max(0, before - n);
      const m = before - start;
      if (m <= 0) return fault("head-authors: a read past the list's start");
      const position = headPosition(list.file);
      const [sl] = await calls([
        callOf(index as Hex, indexAbi, "postingSliceOf", [
          family,
          ZERO_WORD,
          0,
          position,
          start,
          m,
        ]),
      ]);
      const slice = decoded<[number, readonly bigint[], boolean]>(indexAbi, "postingSliceOf", sl);
      if (!slice.ok) return slice;
      if (Number(slice.value[0]) !== COMPLETE)
        return cannot(
          "NOT_YET_DECIDABLE",
          "transient",
          "the head-authors list's slice is not COMPLETE",
        );
      const admissions = slice.value[1];
      if (admissions.length !== m) return fault("postingSliceOf (length)");
      if (!strictlyIncreasing(admissions)) return fault("postingSliceOf (entries out of order)");
      // authorHeads takes at most limits.maxReadIds entries a call; each entry's admission row in the same batch: an
      // entry is its author's FIRST HEAD statement (no previous admission), so no author is two entries.
      const bound = d.limits.maxReadIds;
      const chunks: (readonly bigint[])[] = [];
      for (let k = 0; k < m; k += bound) chunks.push(admissions.slice(k, k + bound));
      const outs = await calls([
        ...chunks.map((part) =>
          callOf(d.readers.ledgerViews, ledgerViewsAbi, "authorHeads", [d.ledger, position, part]),
        ),
        ...admissions.map((a) =>
          callOf(d.readers.ledgerReads, ledgerReadsAbi, "admission", [d.ledger, a]),
        ),
      ]);
      const sts: number[] = [];
      const who: Hex[] = [];
      const hs: RawHead[] = [];
      for (const [k, part] of chunks.entries()) {
        const got = decoded<[readonly number[], readonly Hex[], readonly RawHead[]]>(
          ledgerViewsAbi,
          "authorHeads",
          outs[k],
        );
        if (!got.ok) return got;
        if (got.value[0].some((x) => chainStatus(x) === "LIMIT_EXCEEDED"))
          return limitsRefused(
            `authorHeads refused ${part.length} entries in one call, within the deployment document's limits.maxReadIds (${bound})`,
          );
        sts.push(...got.value[0]);
        who.push(...got.value[1]);
        hs.push(...got.value[2]);
      }
      if (sts.length !== m || who.length !== m || hs.length !== m)
        return fault("authorHeads (one row per entry)");
      for (const out of outs.slice(chunks.length)) {
        const row = decoded<[number, { prevAdmission: bigint }]>(ledgerReadsAbi, "admission", out);
        if (!row.ok) return row;
        if (chainStatus(row.value[0]) !== "PRESENT" || BigInt(row.value[1].prevAdmission) !== 0n)
          return fault("admission (a list entry that is not its author's first HEAD statement)");
      }
      const rows: PickHead[] = [];
      for (let k = m - 1; k >= 0; k--) {
        const h = hs[k] as RawHead;
        const state = headState(h.state);
        if (!headConsistent(h.state, h.revision))
          return fault("authorHeads (a state its revision contradicts)");
        if (state !== "BOUND" && state !== "MASKED" && state !== "RELEASED")
          return fault(`authorHeads (a listed entry's head is ${state})`);
        rows.push({
          author: lower(who[k] as Hex) as PrincipalId,
          state,
          targetKind: Number(h.targetKind),
          target: lower(h.target),
          admission: BigInt(h.admission),
          revision: BigInt(h.revision),
        });
      }
      return { ok: true, value: { rows, read: m, next: start > 0 ? String(start) : null } };
    },

    async fileLens(file) {
      if (authors.length === 0) return { ok: true, value: [] };
      const [out] = await calls([
        callOf(d.readers.ledgerViews, ledgerViewsAbi, "headsAt", [
          d.ledger,
          authors,
          headPosition(file),
        ]),
      ]);
      const r = decoded<[number, unknown, number, readonly RawHead[]]>(
        ledgerViewsAbi,
        "headsAt",
        out,
      );
      if (!r.ok) return r;
      if (!headsAtServed(r.value[0])) return fault(`headsAt (status ${r.value[0]})`);
      const all = r.value[3];
      if (all.length !== authors.length) return fault("headsAt (one head per Lens author)");
      const heads: PickHead[] = [];
      for (const [i, h] of all.entries()) {
        if (!headConsistent(h.state, h.revision))
          return fault("headsAt (a state its revision contradicts)");
        const state = headState(h.state);
        if (state === "UNRECOGNIZED") return fault("headsAt (a reserved state)");
        heads.push({
          author: authors[i] as PrincipalId,
          state,
          targetKind: Number(h.targetKind),
          target: lower(h.target),
          admission: BigInt(h.admission),
          revision: BigInt(h.revision),
        });
      }
      // The Lens law over the heads must be what headsAt itself selected.
      const states = heads.map((h) => h.state);
      if (!selectionAgreesLocal(chainStatus(r.value[0]), Number(r.value[2]), states))
        return fault("headsAt's selection is not the first touch in Lens order");
      return { ok: true, value: heads };
    },
  };
}

/** folders.ts selectionAgrees, kept here off its import graph: the first BOUND or MASKED head is selected. */
function selectionAgreesLocal(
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

// ---- the cursor

/** The block every call of one everyone read is read at, as a cursor carries it. */
export interface CursorBasis {
  chainId: number;
  blockNumber: string;
  blockHash: Hex;
  timestamp?: string;
  executionSet: Hex;
  admissions?: string;
  endpoint: string;
}

/**
 * Where an everyone read reads on (an UNFINISHED answer's `next`): data, valid only for the same read (the same place,
 * name or file, Lens and folder mark; MISUSE otherwise) in the client that made it. Every page of one read is read at
 * ONE block, the first call's: the cursor carries it, so a winner never mixes two states of the chain. Sealed
 * (`seal`, files/cursor-seal.ts): a cursor changed in any byte, or made by another client, is UNKNOWN CURSOR_REFUSED;
 * a block that is no longer canonical, or that no endpoint still serves, is UNKNOWN BASIS_STALE. Both: read again
 * from the start.
 */
export interface EveryoneCursor {
  kind: "efs.everyoneCursor";
  v: 1;
  /** The read it continues. */
  query: Hex;
  /** The block every call of this read is read at. */
  basis: CursorBasis;
  /** A path's walk: the segment being picked, the folder it is in, and the steps before it. */
  walk?: { segment: number; folder: unknown; chain: unknown[] };
  /** What the pick has read so far. */
  state: WirePickState;
  /** HMAC-SHA256 of the rest under this client's own key: the read trusts nothing else in it. */
  seal: Hex;
}
/** The options an everyone read takes (EveryonePageOpts with this SDK's cursor). */
export type EveryoneOpts = EveryonePageOpts<EveryoneCursor>;

/** @internal The query a cursor continues: this read, on this chain and Realm, under this Lens (token included). */
export const everyoneQuery = (
  d: { chainId: number; realmId: Hex },
  what: string,
  parts: readonly unknown[],
  split: LensSplit,
): Hex =>
  keccak256(
    utf8Encode(
      JSON.stringify(
        // lensKey keeps the token: [A] and [A, everyone] never share a cursor.
        ["efs-sdk/everyone-cursor/1", d.chainId, d.realmId, what, parts, lensKey(split)],
        (_k, v) => (typeof v === "bigint" ? String(v) : v),
      ),
    ),
  );

/** @internal Private cursor checked against its read (MISUSE for another read; null is refused by everyoneBasis). */
export function checkCursor(
  c: unknown,
  query: Hex,
  what: string,
): EveryoneCursor | null | undefined {
  if (c === undefined) return undefined;
  const invalid = () =>
    misuse(`${what}: cursor is not an everyone cursor (an UNFINISHED answer's next)`);
  if (c === null || typeof c !== "object") throw invalid();
  const x = snapshotCursor(c as EveryoneCursor);
  if (x === null) return null;
  if (
    x.kind !== "efs.everyoneCursor" ||
    x.v !== 1 ||
    typeof x.basis?.blockHash !== "string" ||
    !/^\d+$/.test(String(x.basis?.blockNumber)) ||
    typeof x.state !== "object"
  )
    throw invalid();
  if (x.query !== query)
    throw misuse(`${what}: this cursor continues another read (another place, name, file or Lens)`);
  return x;
}

/** @internal A cursor's block as a Basis (trusted only once the cursor's seal checks). */
export const cursorBasis = (b: CursorBasis): Basis => ({
  chainId: b.chainId,
  blockNumber: BigInt(b.blockNumber),
  blockHash: b.blockHash,
  ...(b.timestamp !== undefined ? { timestamp: BigInt(b.timestamp) } : {}),
  executionSet: b.executionSet,
  ...(b.admissions !== undefined ? { admissions: BigInt(b.admissions) } : {}),
  endpoint: b.endpoint,
});
/** @internal A Basis as a cursor carries it. */
export const basisOfCursor = (basis: Basis): CursorBasis => ({
  chainId: basis.chainId,
  blockNumber: String(basis.blockNumber),
  blockHash: basis.blockHash,
  ...(basis.timestamp !== undefined ? { timestamp: String(basis.timestamp) } : {}),
  executionSet: basis.executionSet,
  ...(basis.admissions !== undefined ? { admissions: String(basis.admissions) } : {}),
  endpoint: basis.endpoint,
});

/** @internal An UNFINISHED reason, its `next` the cursor that reads on at the same block. */
export function unfinished(
  efs: Pick<Efs, "_internal">,
  query: Hex,
  basis: Basis,
  state: PickState,
  walk?: EveryoneCursor["walk"],
): EveryoneUnfinished<EveryoneCursor> {
  return {
    ...reason(
      "UNFINISHED",
      "transient",
      "an all-authors list was not read to its end within the budget: read on from next",
    ),
    code: "UNFINISHED",
    retry: "transient",
    next: seal(efs, {
      kind: "efs.everyoneCursor" as const,
      v: 1 as const,
      query,
      basis: basisOfCursor(basis),
      ...(walk ? { walk } : {}),
      state: pickStateToWire(state),
    }),
  };
}

/**
 * @internal The block a read reads at, and nothing else (issue 96). A cursor's block A was never verified as a pin:
 * the deployment was verified at the head, so no deployment metadata travels with A's basis. A read that needs a
 * verified deployment (a writer's guard) pins its own block with `efs.at`.
 */
export type Pinned =
  | {
      ok: true;
      basis: Basis;
      evidence: { attempts: readonly Attempt[]; requests: number };
    }
  | { ok: false; reason: Reason; evidence: { attempts: readonly Attempt[]; requests: number } };

/**
 * @internal The block an everyone read reads at: the pin's, or a cursor's. A cursor must carry this client's seal
 * (else CURSOR_REFUSED, with no request); its block must still be canonical (checked through the pin's `atLeast`) and
 * still served (else BASIS_STALE). Both: read again from the start.
 */
export async function everyoneBasis(
  efs: Efs,
  cursor: EveryoneCursor | null | undefined,
  o: CallOpts,
): Promise<Pinned & { cursor?: EveryoneCursor }> {
  if (cursor === null || (cursor && !sealed(efs, cursor)))
    return { ok: false, reason: cursorRefused(), evidence: { attempts: [], requests: 0 } };
  const pin = await pinAt(efs, cursor?.basis, o);
  return pin.ok && cursor ? { ...pin, cursor } : pin;
}

const stale = (detail: string): Reason =>
  reason("BASIS_STALE", "after-replan", `${detail}: read again from the start`);

/**
 * @internal The pin, or a sealed cursor's block `at`: still canonical (the pin's `atLeast`), on this chain, and still
 * served. "Served" is one probe at the block: when every endpoint answers it with an error (a pruned block: "missing
 * trie node", "header not found") rather than failing to answer, the block is gone, BASIS_STALE.
 */
export async function pinAt(efs: Efs, at: CursorBasis | undefined, o: CallOpts): Promise<Pinned> {
  const pin = await efs.at(
    "latest",
    at ? { ...o, atLeast: { blockNumber: BigInt(at.blockNumber), blockHash: at.blockHash } } : o,
  );
  if (pin.status !== "VERIFIED")
    return {
      ok: false,
      reason: pin.status === "UNKNOWN" ? pin.reason : reason("NOT_VERIFIED_DEPLOYMENT", "never"),
      evidence: pin.evidence,
    };
  if (!at) return { ok: true, basis: pin.basis, evidence: pin.evidence };
  if (pin.basis.reorgedSince || at.chainId !== pin.basis.chainId)
    return {
      ok: false,
      reason: stale("the block this read began at is no longer canonical"),
      evidence: pin.evidence,
    };
  const d = efs.deployment;
  let requests = pin.evidence.requests;
  const probe = await onEndpoint<null>(
    efs._internal.pool,
    async (s) => {
      requests += 1;
      const [out] = await callsAt(s, at.blockHash, [callOf(d.ledger, ledgerAbi, "index", [])]);
      if (out?.ok) return { ok: true, value: null };
      return {
        ok: false,
        retryElsewhere: true,
        reason: out ? out.reason : reason("RPC_UNAVAILABLE", "transient"),
      };
    },
    o,
  );
  const evidence = { attempts: [...pin.evidence.attempts, ...probe.attempts], requests };
  // A's basis alone: the head's `live` (its admission count, its revision) describes B, not A.
  if (probe.ok) return { ok: true, basis: cursorBasis(at), evidence };
  const answered = probe.attempts.filter((x) => x.outcome === "FAILED");
  // Gone: every endpoint refused the probe (a pruned block's error), or held no such block (PIN_NOT_HELD, the pin guard).
  const gone =
    answered.length > 0 &&
    answered.every(
      (x) =>
        (x.reason?.code === "RPC_ERROR" && x.reason.retry === "never") ||
        x.reason?.code === "PIN_NOT_HELD",
    );
  return {
    ok: false,
    reason: gone ? stale("no endpoint still serves the block this read began at") : probe.reason,
    evidence,
  };
}

/** @internal A read's budget: the caller's (a whole number of at least 1) or DEFAULT_EVERYONE_BUDGET. */
export const everyoneBudget = (budget: number | undefined, what: string): number =>
  pageBudget(budget, DEFAULT_EVERYONE_BUDGET, what);
