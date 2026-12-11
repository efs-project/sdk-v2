// SPDX-License-Identifier: MIT
// listFolder's everyone tier (S3a): after the Lens's listed authors' entries (listFolder's first pages, unchanged),
// the names where they are silent, each answered by the everyone picker (files/everyone.ts), case 8 per name.
//
// The names come from the folder's `place` list (FOLDER, exact) through TopicEveryoneReader.everyone with the listed
// authors as its lens: a row a listed author decides (its `decider` is their Lens index) was listed already, a name a
// listed author hid is left out by the reader, and a public row (decider 255: someone says yes, the listed authors are
// silent) is picked here. The list files a position more than once (a later author's first yes), so the tier keeps
// the positions it has seen in its cursor. A picked entry's name is read back with FilesPageReader.lookupName under
// the entry's author, and checked against the position.
//
// The tier reads at ONE block (its cursor carries it). Within `budget` list entries a call (the place list's and the
// picks'); a name is listed only once its pick is final: past the budget the page so far comes back with `next`, or,
// when no row was finished, UNKNOWN UNFINISHED with `next`. On chain today: the lists and readers named here; the pick
// and this tier's order are TypeScript only.
import { decodeFunctionResult, encodeFunctionData, keccak256 } from "viem";
import { type CallRequest, callsAt } from "../chain/basis.js";
import { type Basis, onEndpoint, type Session, type Step } from "../chain/pool.js";
import type { Efs, LensSplit } from "../client.js";
import { type CallOpts, type Reason, reason } from "../core/errors.js";
import { type Hex, lower, type PrincipalId, ZERO_WORD } from "../core/hex.js";
import { filesPageReaderAbi, topicEveryoneReaderAbi } from "../generated/abis.js";
import { PURPOSES } from "../generated/constants.js";
import { decodeScalars } from "../names/name.js";
import { positionKey } from "../protocol/keys.js";
import { chainStatus } from "../protocol/status.js";
import type { Ctx, Evidence } from "./bytes.js";
import {
  chainSource,
  type EveryoneCursor,
  everyoneBasis,
  newPickState,
  type PickState,
  pickStateFromWire,
  pickStateToWire,
  runPick,
  type VersionPick,
  type WirePickState,
} from "./everyone.js";
import {
  decodeFolderRecord,
  decodeParent,
  type FolderCoverage,
  type FolderPage,
  type FolderRow,
  type ParentRef,
  pageDetails,
  parentCall,
  parentSubject,
  recordCallOf,
  targetRef,
  versionRow,
} from "./folders.js";

/** Where the everyone tier reads on: plain data in a FolderCursor (`everyone`). */
export interface EveryoneListState {
  /** The block the tier reads at (absent before its first call). */
  basis?: EveryoneCursor["basis"];
  /** The place list's continuation ("0x": its newest end). */
  next: Hex;
  /** The place list was read to its end. */
  done: boolean;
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

const NO_DECIDER = 255;
const PAGE = 64; // TopicEveryoneReader's page, as the lookup reader's
const GAS_RESERVE = 1_000_000n;
const fault = (detail: string): Step<never> => ({
  ok: false,
  retryElsewhere: true,
  reason: reason("RPC_ERROR", "transient", detail),
});
type RawPlace = { position: Hex; topic: Hex; thing: Hex; decider: number; yes: bigint };
type RawInfo = { q: { status: number }; scanStatus: number; scanned: bigint; next: Hex };

/**
 * One call of the tier: rows for the public names, in the place list's order (newest first-filed first), at most
 * `limit` rows and `budget` list entries. `next` the state to read on from, absent at the end.
 */
export async function everyoneListPage(
  efs: Efs,
  dir: ParentRef,
  split: LensSplit,
  o: CallOpts & { kinds: readonly string[]; limit: number; budget: number; withSize: boolean },
  from: EveryoneListState,
  unfinished: (st: EveryoneListState) => Reason,
): Promise<FolderPage> {
  const d = efs.deployment;
  const reader = d.readers.topicEveryone;
  const none: Evidence = { attempts: [], requests: 0 };
  if (!reader)
    return {
      kind: "efs.folderPage",
      status: "UNKNOWN",
      folder: dir,
      reason: reason(
        "UNSUPPORTED_PROFILE",
        "never",
        "this deployment names no everyone reader: no list of a folder's names from anyone",
      ),
      evidence: none,
    };
  const cursor = from.basis ? ({ basis: from.basis } as unknown as EveryoneCursor) : undefined;
  const pin = await everyoneBasis(efs, cursor, o);
  const ctx: Ctx = { efs, requests: pin.evidence.requests };
  if (!pin.ok)
    return {
      kind: "efs.folderPage",
      status: "UNKNOWN",
      folder: dir,
      reason: pin.reason,
      evidence: pin.evidence,
    };
  const basis = pin.basis;
  const subject = parentSubject(efs, dir);
  const authors = split.authors;
  const want = new Set<string>(o.kinds);
  type Out = {
    folder: ParentRef;
    rows: FolderRow[];
    filtered: number;
    state: EveryoneListState;
    end: boolean;
    stopped: boolean;
  };
  const r = await onEndpoint<Out | { refused: Reason; status: "ABSENT_PROVEN" | "INVALID" }>(
    efs._internal.pool,
    async (s: Session) => {
      const st: EveryoneListState = {
        ...from,
        queue: [...from.queue],
        seen: [...from.seen],
      };
      let left = o.budget;
      const rows: FolderRow[] = [];
      let filtered = 0;
      // The folder itself, as listFolder checks it.
      ctx.requests += 1;
      const [rec] = await callsAt(s, basis.blockHash, [parentCall(efs, dir)]);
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
      let stopped = false;
      while (rows.length < o.limit) {
        const head = st.queue[0];
        if (head) {
          // The name's pick, read on from where it stopped.
          const got = await runPick(
            { at: "name", folderStep: false, everyone: true, nameLens: [] },
            chainSource(ctx, s, basis, authors, head.position),
            { budget: left },
            st.state ? pickStateFromWire(st.state) : newPickState(),
          );
          if (!got.ok) return got;
          left -= got.value.read;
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
          const row = await rowOf(ctx, s, basis, subject, head, p.entry, p.version);
          if (!row.ok) return row;
          if (want.size > 0 && !want.has(row.value.kind)) filtered++;
          else rows.push(row.value);
          continue;
        }
        if (st.done) break;
        if (left <= 0) {
          stopped = true;
          break;
        }
        // The next page of the place list: names, with who decides each.
        const limit = Math.min(PAGE, left);
        ctx.requests += 1;
        const [out] = await callsAt(s, basis.blockHash, [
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
        let info: RawInfo;
        let raw: readonly RawPlace[];
        try {
          [info, raw] = decodeFunctionResult({
            abi: topicEveryoneReaderAbi,
            functionName: "everyone",
            data: out.result as Hex,
          }) as unknown as [RawInfo, RawPlace[]];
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
        const scanned = Number(info.scanned);
        const end = Number(info.scanStatus) === 1;
        if (scanned < 1 && !end) return fault("everyone: a page read nothing and did not end");
        if (!end && info.next.length <= 2)
          return fault("everyone: a page that is not the end gave no resume point");
        left -= Math.max(scanned, 1);
        for (const x of raw) {
          const position = lower(x.position);
          if (
            lower(x.topic) !== lower(subject) ||
            positionKey(PURPOSES.folder, subject, lower(x.thing)) !== position ||
            (Number(x.decider) !== NO_DECIDER && Number(x.decider) >= authors.length)
          )
            return fault("everyone: a row that is not a name of this folder");
          // A listed author decides it: listFolder's first pages listed it.
          if (Number(x.decider) !== NO_DECIDER) continue;
          if (st.seen.includes(position)) continue;
          st.seen.push(position);
          st.queue.push({ position, role: lower(x.thing) });
        }
        st.next = end ? "0x" : info.next;
        st.done = end;
      }
      const details = await pageDetails(ctx, s, basis, rows, o.withSize);
      if (!details.ok) return details;
      const end = st.done && st.queue.length === 0;
      return {
        ok: true,
        value: { folder: owner ? { ...dir, owner } : dir, rows, filtered, state: st, end, stopped },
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
  if ("refused" in v)
    return {
      kind: "efs.folderPage",
      status: v.status,
      folder: dir,
      reason: v.refused,
      basis,
      evidence,
    };
  const state: EveryoneListState = {
    ...v.state,
    basis: {
      chainId: basis.chainId,
      blockNumber: String(basis.blockNumber),
      blockHash: basis.blockHash,
      ...(basis.timestamp !== undefined ? { timestamp: String(basis.timestamp) } : {}),
      executionSet: basis.executionSet,
      ...(basis.admissions !== undefined ? { admissions: String(basis.admissions) } : {}),
      endpoint: basis.endpoint,
    },
  };
  // The budget ran out before any name was final: nothing to show yet, never "nothing here".
  if (v.stopped && v.rows.length === 0 && v.filtered === 0)
    return {
      kind: "efs.folderPage",
      status: "UNKNOWN",
      folder: v.folder,
      reason: unfinished(state),
      basis,
      evidence,
    };
  const coverage: FolderCoverage = v.end
    ? { state: "PARTIAL", why: "RESUMED" }
    : { state: "PARTIAL", why: "MORE_PAGES" };
  return {
    kind: "efs.folderPage",
    status: "PRESENT",
    folder: v.folder,
    rows: v.rows,
    skipped: { hidden: 0, filtered: v.filtered },
    coverage,
    ...(v.end ? {} : { next: state as never }),
    basis,
    evidence,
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
  const outs = await callsAt(s, basis.blockHash, calls);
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
