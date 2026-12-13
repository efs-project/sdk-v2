// SPDX-License-Identifier: MIT
// listFolder's everyone tiers (S3a). Tier 1 is the Lens's listed authors' entries (listFolder's own pages, read at the
// listing's one block); a listed file entry with no listed version takes its version from anyone, as lookupEntry's
// does (fillFromEveryone). Tier 2 is the names where they are silent, each answered by the everyone picker
// (files/everyone.ts), case 8 per name (everyoneTier).
//
// Tier 2's names come from the folder's `place` list (FOLDER, exact) through TopicEveryoneReader.everyone with the
// listed authors as its lens: a row a listed author decides (its `decider` is their Lens index) was listed in tier 1, a
// name a listed author hid is left out by the reader, and a public row (decider 255: someone says yes, the listed
// authors are silent) is picked here. The list files a position more than once (a later author's first yes), so the
// tier keeps the positions it has taken in its cursor (LIMITATIONS: the cursor grows with the folder's public names).
// A picked entry's name is read back with FilesPageReader.lookupName under the entry's author, checked against the
// position.
//
// Every call of a listing reads at ONE block, the first call's (the sealed cursor carries it). Within `budget` reads
// a call (the place list's entries, each pick's reads, each row's read-back); a name is listed only once its pick is
// final: past the budget the page so far comes back with `next`, or, when no row was finished, UNKNOWN UNFINISHED
// with `next`. On chain today: the lists and readers named here; the picks and the tiers' order are TypeScript only.
import { decodeFunctionResult, encodeFunctionData, keccak256 } from "viem";
import { type CallRequest, callsAt } from "../chain/basis.js";
import type { Basis, Session, Step } from "../chain/pool.js";
import type { LensSplit } from "../client.js";
import { reason } from "../core/errors.js";
import { type Hex, lower, type PrincipalId, ZERO_WORD } from "../core/hex.js";
import { filesPageReaderAbi, topicEveryoneReaderAbi } from "../generated/abis.js";
import { PURPOSES } from "../generated/constants.js";
import { decodeScalars } from "../names/name.js";
import { positionKey } from "../protocol/keys.js";
import { chainStatus } from "../protocol/status.js";
import type { Ctx } from "./bytes.js";
import {
  chainSource,
  newPickState,
  type PickHead,
  type PickState,
  pickStateFromWire,
  pickStateToWire,
  runPick,
  type VersionPick,
  type WirePickState,
} from "./everyone.js";
import {
  decodeFolderRecord,
  type FolderRow,
  pageDetails,
  recordCallOf,
  targetRef,
  versionRow,
} from "./folders.js";

/** One tier's raw inventory and progress at the sealed block. Decimal uint64s survive a JSON round trip. */
export interface ScanTally {
  rawTotal: string;
  scanned: string;
  selected: string;
  inventoryPin?: Hex; // listDirectory only
}

/** Count before SDK filters, whiteouts, deduplication or picking. Only a pinned listing can join these counts. */
export function advanceScan(
  before: ScanTally | undefined,
  page: { rawTotal: bigint; scanned: bigint; selectedSoFar: bigint; inventoryPin?: Hex },
  rows: number,
  end: boolean,
): ScanTally | undefined {
  const scanned = BigInt(before?.scanned ?? 0) + page.scanned;
  const selected = BigInt(before?.selected ?? 0) + BigInt(rows);
  if (
    (before &&
      (BigInt(before.rawTotal) !== page.rawTotal || before.inventoryPin !== page.inventoryPin)) ||
    BigInt(rows) > page.scanned ||
    selected !== page.selectedSoFar ||
    (end ? scanned !== page.rawTotal : scanned >= page.rawTotal)
  )
    return undefined;
  return {
    rawTotal: String(page.rawTotal),
    scanned: String(scanned),
    selected: String(selected),
    ...(page.inventoryPin ? { inventoryPin: page.inventoryPin } : {}),
  };
}

/** Where tier 2 reads on: data in a sealed FolderCursor (`everyone`). */
export interface EveryoneListState {
  /** The place list's continuation ("0x": its newest end). */
  next: Hex;
  /** The place list was read to its end. */
  done: boolean;
  scan?: ScanTally;
  /** Public names read from the list and not yet listed, oldest read first; the first one's pick so far. */
  queue: { position: Hex; role: Hex }[];
  state?: WirePickState;
  /** Positions already taken from the list (it files a position once per author's first yes). */
  seen: Hex[];
}
export const freshEveryoneList = (): EveryoneListState => ({
  next: "0x",
  done: false,
  queue: [],
  seen: [],
});

/** Where tier 1's version fill reads on (a sealed FolderCursor's `fill`): versions found, and the pick in progress. */
export interface FillState {
  /** By file subject: the version from anyone (as a wire head), or null when none shows (no save, or a listed mask). */
  found: Record<string, { author: Hex; target: Hex; admission: string; revision: string } | null>;
  state?: WirePickState;
}

/** A call's reads left (`n`), and whether it has read anything yet: a call always moves. */
export interface Budget {
  n: number;
  moved: boolean;
}

const NO_DECIDER = 255;
const PAGE = 64; // TopicEveryoneReader's page, as the lookup reader's
const GAS_RESERVE = 1_000_000n;
const fault = (detail: string): Step<never> => ({
  ok: false,
  retryElsewhere: true,
  reason: reason("RPC_ERROR", "transient", detail),
});
type RawPlace = { position: Hex; topic: Hex; thing: Hex; decider: number; yes: bigint };
export type PlaceInfo = {
  q: { status: number };
  scanStatus: number;
  scanned: bigint;
  rawTotal: bigint;
  selectedSoFar: bigint;
  next: Hex;
};

/** Both the names and child marks tiers use TopicEveryoneReader with equal entry and row limits. */
export function advancePlace(
  st: EveryoneListState,
  info: PlaceInfo,
  rows: number,
  limit: number,
): Step<number> {
  const scanned = Number(info.scanned);
  // TopicReaderBase: LIMIT counts entries, ROWS counts output rows; either bound here is limit.
  const end = info.scanStatus === 1;
  const scan = advanceScan(st.scan, info, rows, end);
  if (
    !scan ||
    end !== (info.next === "0x") ||
    (!end && info.scanStatus !== 2 && info.scanStatus !== 3 && info.scanStatus !== 4) ||
    (info.scanStatus === 2 && scanned !== limit) ||
    (info.scanStatus === 4 && rows !== limit) ||
    (scanned === 0 && (!end || st.next !== "0x")) ||
    scanned > limit
  )
    return fault("everyone: inconsistent scan metadata");
  if (!end && lower(info.next) === lower(st.next))
    return fault("everyone: the place list repeated its resume point");
  st.scan = scan;
  st.next = info.next;
  st.done = end;
  return { ok: true, value: Math.max(scanned, 1) };
}

/**
 * Tier 1's fill: each listed file row with no listed version (kind "other") takes the newest BOUND head from anyone,
 * unless a listed author masked the file's HEAD. `done` false: the budget ran out mid-pick; `fill` reads on.
 */
export async function fillFromEveryone(
  ctx: Ctx,
  s: Session,
  basis: Basis,
  split: LensSplit,
  listed: readonly FolderRow[],
  from: FillState | undefined,
  left: Budget,
  withSize: boolean,
): Promise<Step<{ done: false; fill: FillState } | { done: true; rows: FolderRow[] }>> {
  // versionRow and pageDetails mutate the rows. A failed endpoint must not change the next attempt.
  const rows = listed.map((row) => ({ ...row }));
  const fill: FillState = {
    found: { ...(from?.found ?? {}) },
    ...(from?.state ? { state: from.state } : {}),
  };
  const filled: FolderRow[] = [];
  for (const row of rows) {
    if (row.kind !== "other" || row.target?.kind !== "file" || row.head) continue;
    const file = lower(row.target.subject);
    if (!(file in fill.found)) {
      if (left.n <= 0 && left.moved) return { ok: true, value: { done: false, fill } };
      const got = await runPick(
        { at: "file", file, everyone: true, listed: split.authors.length },
        chainSource(ctx, s, basis, split.authors),
        { budget: Math.max(left.n, left.moved ? 0 : 1) },
        fill.state ? pickStateFromWire(fill.state) : newPickState(),
      );
      if (!got.ok) return got;
      left.n -= got.value.read;
      if (got.value.read > 0) left.moved = true;
      if (!got.value.done) {
        fill.state = pickStateToWire(got.value.state as PickState);
        return { ok: true, value: { done: false, fill } };
      }
      delete fill.state;
      const p = got.value.picked;
      if (p.status !== "VERSION") return fault(`everyone picked ${p.status} at a file`);
      const v = p.version;
      fill.found[file] =
        v.status === "PRESENT" && v.fromEveryone
          ? {
              author: v.head.author,
              target: v.head.target,
              admission: String(v.head.admission),
              revision: String(v.head.revision),
            }
          : null;
    }
    const f = fill.found[file];
    if (!f) continue;
    const head: PickHead = {
      author: f.author as PrincipalId,
      state: "BOUND",
      targetKind: 1,
      target: f.target,
      admission: BigInt(f.admission),
      revision: BigInt(f.revision),
    };
    const v = await versionRow(ctx, s, basis, row, head, true);
    if (!v.ok) return v;
    filled.push(row);
  }
  const details = await pageDetails(ctx, s, basis, filled, withSize);
  if (!details.ok) return details;
  return { ok: true, value: { done: true, rows } };
}

/**
 * One call of tier 2: rows for the public names, in the place list's order (newest first-filed first), at most
 * `limit` rows and `left.n` reads. `end`: the list was read to its end and every name it gave was listed.
 */
export async function everyoneTier(
  ctx: Ctx,
  s: Session,
  basis: Basis,
  subject: Hex,
  split: LensSplit,
  o: { kinds: readonly string[]; limit: number; withSize: boolean },
  from: EveryoneListState,
  left: Budget,
): Promise<
  Step<{
    rows: FolderRow[];
    filtered: number;
    state: EveryoneListState;
    end: boolean;
    stopped: boolean;
  }>
> {
  const reader = ctx.efs.deployment.readers.topicEveryone as Hex;
  const authors = split.authors;
  const want = new Set<string>(o.kinds);
  const st: EveryoneListState = { ...from, queue: [...from.queue], seen: [...from.seen] };
  const seen = new Set(st.seen.map(lower));
  const rows: FolderRow[] = [];
  let filtered = 0;
  let stopped = false;
  // A read may start while reads are left, or as the call's first (a call always moves).
  const may = () => left.n > 0 || !left.moved;
  while (rows.length < o.limit) {
    const head = st.queue[0];
    if (head) {
      // The name's pick, read on from where it stopped; one read is kept back for the row's read-back.
      if (!may()) {
        stopped = true;
        break;
      }
      const got = await runPick(
        { at: "name", folderStep: false, everyone: true, nameLens: [], listed: authors.length },
        chainSource(ctx, s, basis, authors, head.position),
        { budget: Math.max(left.n - 1, left.moved ? 0 : 1) },
        st.state ? pickStateFromWire(st.state) : newPickState(),
      );
      if (!got.ok) return got;
      left.n -= got.value.read;
      if (got.value.read > 0) left.moved = true;
      if (!got.value.done) {
        st.state = pickStateToWire(got.value.state as PickState);
        stopped = true;
        break;
      }
      st.queue.shift();
      delete st.state;
      const p = got.value.picked;
      // A public row has someone's yes: a pick of nothing (or a mask) there is the endpoint's fault.
      if (p.status !== "PRESENT")
        return fault(`everyone picked ${p.status} at a name someone says yes to`);
      left.n -= 1;
      left.moved = true;
      const row = await rowOf(ctx, s, basis, subject, head, p.entry, p.version);
      if (!row.ok) return row;
      if (want.size > 0 && !want.has(row.value.kind)) filtered++;
      else rows.push(row.value);
      continue;
    }
    if (st.done) break;
    if (!may()) {
      stopped = true;
      break;
    }
    // The next page of the place list: names, with who decides each.
    const limit = Math.max(1, Math.min(PAGE, left.n));
    ctx.requests += 1;
    const [out] = await callsAt(s, basis, [
      {
        to: reader,
        data: encodeFunctionData({
          abi: topicEveryoneReaderAbi,
          functionName: "everyone",
          args: [
            { purpose: PURPOSES.folder, place: subject, below: false, raw: false, sample: 0 },
            authors,
            EMPTY,
            st.next,
            limit,
            limit,
            GAS_RESERVE,
          ],
        }),
      } as CallRequest,
    ]);
    if (!out?.ok)
      return {
        ok: false,
        retryElsewhere: true,
        reason: out ? out.reason : reason("RPC_UNAVAILABLE", "transient"),
      };
    let info: PlaceInfo;
    let raw: readonly RawPlace[];
    try {
      [info, raw] = decodeFunctionResult({
        abi: topicEveryoneReaderAbi,
        functionName: "everyone",
        data: out.result as Hex,
      }) as unknown as [PlaceInfo, RawPlace[]];
    } catch {
      return fault("everyone did not decode");
    }
    const q = chainStatus(Number(info.q.status));
    if (q === "UNKNOWN")
      return {
        ok: false,
        retryElsewhere: false,
        reason: reason(
          "NOT_YET_DECIDABLE",
          "transient",
          "the index can't vouch for this folder's names yet",
        ),
      };
    if (q !== "PRESENT") return fault(`everyone answered ${q}`);
    const step = advancePlace(st, info, raw.length, limit);
    if (!step.ok) return step;
    left.n -= step.value;
    left.moved = true;
    for (const x of raw) {
      const position = lower(x.position);
      if (
        lower(x.topic) !== lower(subject) ||
        positionKey(PURPOSES.folder, subject, lower(x.thing)) !== position ||
        (Number(x.decider) !== NO_DECIDER && Number(x.decider) >= authors.length)
      )
        return fault("everyone: a row that is not a name of this folder");
      // A listed author decides it: tier 1 listed it.
      if (Number(x.decider) !== NO_DECIDER) continue;
      if (seen.has(position)) continue;
      seen.add(position);
      st.seen.push(position);
      st.queue.push({ position, role: lower(x.thing) });
    }
  }
  const details = await pageDetails(ctx, s, basis, rows, o.withSize);
  if (!details.ok) return details;
  return {
    ok: true,
    value: { rows, filtered, state: st, end: st.done && st.queue.length === 0, stopped },
  };
}

const EMPTY = {
  executionSet: ZERO_WORD,
  revision: 0,
  indexGeneration: 0,
  registryMutations: 0n,
  admissionHighWater: 0n,
  phase: 0,
};

/** A picked name as a listing row: its name read back under the entry's author, its target and its version. */
async function rowOf(
  ctx: Ctx,
  s: Session,
  basis: Basis,
  subject: Hex,
  at: { position: Hex; role: Hex },
  e: {
    head: { author: PrincipalId; targetKind: number; target: Hex; admission: bigint };
    by: string;
  },
  version: VersionPick | null,
): Promise<Step<FolderRow>> {
  const d = ctx.efs.deployment;
  const h = e.head;
  const target = targetRef(h.targetKind, h.target);
  const calls: CallRequest[] = [
    {
      to: d.readers.filesPage,
      data: encodeFunctionData({
        abi: filesPageReaderAbi,
        functionName: "lookupName",
        args: [subject, at.role, [h.author], EMPTY],
      }),
    },
    ...(target?.kind === "folder" ? [recordCallOf(ctx.efs, target.directory)] : []),
  ];
  ctx.requests += calls.length;
  const outs = await callsAt(s, basis, calls);
  const nameOut = outs[0];
  if (!nameOut?.ok)
    return {
      ok: false,
      retryElsewhere: true,
      reason: nameOut ? nameOut.reason : reason("RPC_UNAVAILABLE", "transient"),
    };
  let q: { status: number };
  let row: { position: Hex; name: Hex; target: Hex };
  try {
    [q, row] = decodeFunctionResult({
      abi: filesPageReaderAbi,
      functionName: "lookupName",
      data: nameOut.result as Hex,
    }) as unknown as [typeof q, typeof row];
  } catch {
    return fault("lookupName did not decode");
  }
  if (chainStatus(Number(q.status)) !== "PRESENT" || lower(row.position) !== at.position)
    return fault("lookupName (the picked author's entry at this name)");
  // The name is the row's own: its hash is the position's role.
  if (
    row.name === "0x" ||
    lower(keccak256(row.name)) !== at.role ||
    lower(row.target) !== lower(h.target)
  )
    return fault("lookupName (a name that is not this position's)");
  const text = decodeScalars(hexBytes(row.name))?.text;
  if (text === undefined) return fault("lookupName (a name that is not text)");
  const out: FolderRow = {
    fromEveryone: true,
    by: e.by as "save" | "placement",
    name: text,
    position: at.position,
    kind: target?.kind === "folder" ? "folder" : target ? "other" : "invalid",
    target,
    author: h.author,
    admission: h.admission,
  };
  if (target?.kind === "folder") {
    const fr = decodeFolderRecord(ctx.efs, target.directory, outs[1]);
    if (!fr.ok) return fr;
    if (fr.value.status === "PRESENT" && fr.value.directory)
      out.target = { ...target, owner: fr.value.owner };
    else out.kind = "invalid";
  }
  if (version?.status === "PRESENT") {
    const v = await versionRow(ctx, s, basis, out, version.head, version.fromEveryone);
    if (!v.ok) return v;
  }
  return { ok: true, value: out };
}

const hexBytes = (h: Hex): Uint8Array => {
  const x = h.slice(2);
  const b = new Uint8Array(x.length / 2);
  for (let i = 0; i < b.length; i++) b[i] = Number.parseInt(x.slice(2 * i, 2 * i + 2), 16);
  return b;
};
