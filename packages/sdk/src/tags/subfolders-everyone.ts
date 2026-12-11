// SPDX-License-Identifier: MIT
// subFolders' everyone tier (S3b): the sub-folders anyone marks where the Lens's listed authors are silent. The mirror
// of listFolder's tier 2 (files/everyone-list.ts), on the folder mark's purpose:
//
// The children come from the parent's `place` list at (CHILD_MARK, parent) through TopicEveryoneReader.everyone with
// the listed authors as its lens (an empty lens for the token alone), the root included: a row a listed author decides
// (`decider` their Lens index) was listed by the Lens tier, a child a listed author hid is left out by the reader (policy
// 1: a listed "not this" hides it from both tiers; a stranger's never hides), and a public row (decider 255: someone
// says yes, the listed authors are silent) is answered here. The list files a position once per author's first yes, so
// the tier keeps the positions it has taken in its cursor (LIMITATIONS: the cursor grows with the parent's public
// children).
//
// Each public child's row names one author: the newest mark (by placement: the BOUND head with the highest admission at
// the mark's position, from its `position-authors` list), picked by the S4 picker (files/everyone.ts runPick, a folder
// step: record targets only), so the row's counts and number are that author's, as a Lens row's are its decider's. The
// caller then checks the row as a Lens row is checked (`row`: the author's own head read raw, the child by id, the
// counts): a row is listed only once its pick is final.
//
// Every call of a listing reads at ONE block, the first call's (the sealed cursor carries it). Within `budget` reads a
// call (the place list's entries, each pick's reads, each row's checks): past it the page so far comes back with
// `next`, or, when no child was decided, UNKNOWN UNFINISHED with `next`. On chain today: the lists and readers named
// here; the pick and the tiers' order are TypeScript only.
import { decodeFunctionResult, encodeFunctionData } from "viem";
import { type CallRequest, callsAt } from "../chain/basis.js";
import type { Basis, Session, Step } from "../chain/pool.js";
import type { LensSplit } from "../client.js";
import { reason } from "../core/errors.js";
import { type Hex, lower, type PrincipalId, ZERO_WORD } from "../core/hex.js";
import type { Ctx } from "../files/bytes.js";
import {
  chainSource,
  newPickState,
  type PickState,
  pickStateFromWire,
  pickStateToWire,
  runPick,
} from "../files/everyone.js";
import type { Budget, EveryoneListState } from "../files/everyone-list.js";
import { topicEveryoneReaderAbi } from "../generated/abis.js";
import { FILES } from "../generated/constants.js";
import { positionKey } from "../protocol/keys.js";
import { chainStatus } from "../protocol/status.js";

const NO_DECIDER = 255;
const PAGE = 64; // TopicEveryoneReader's page, as listFolder's tier 2 reads it
const GAS_RESERVE = 1_000_000n;
const EMPTY = {
  executionSet: ZERO_WORD,
  revision: 0,
  indexGeneration: 0,
  registryMutations: 0n,
  admissionHighWater: 0n,
  phase: 0,
};
const fault = (detail: string): Step<never> => ({
  ok: false,
  retryElsewhere: true,
  reason: reason("RPC_ERROR", "transient", detail),
});
type RawPlace = { position: Hex; topic: Hex; thing: Hex; decider: number; yes: bigint };
type RawInfo = { q: { status: number }; scanStatus: number; scanned: bigint; next: Hex };

/** The newest mark at one public child, as the picker chose it: its author and that author's head. */
export interface PickedMark {
  /** The child place (the position's role). */
  role: Hex;
  author: PrincipalId;
  admission: bigint;
}

/**
 * What the caller makes of a picked mark: `row` the row to list (absent when the groups asked for leave marked rows
 * out), `child` whether it is a sub-folder of this parent (false: not a child, skipped and counted). Its reads are
 * counted on `ctx.requests`.
 */
export type MarkRow<R> = (m: PickedMark) => Promise<Step<{ row?: R; child: boolean }>>;

/**
 * One call of the everyone tier: rows for the public children, in the place list's order (newest first-filed first),
 * at most `limit` rows and `left.n` reads. `end`: the list was read to its end and every child it gave was decided.
 * `children`: the children decided on this call (listed or not), for the listing's tally; `notAChild` the rows that
 * are no sub-folder. `rowCost`: the reads a row's checks take, kept back before each pick.
 */
export async function marksTier<R>(
  ctx: Ctx,
  s: Session,
  basis: Basis,
  parent: Hex,
  purpose: Hex,
  split: LensSplit,
  o: { limit: number; rowCost: number },
  from: EveryoneListState,
  left: Budget,
  row: MarkRow<R>,
): Promise<
  Step<{
    rows: R[];
    children: Hex[];
    notAChild: number;
    state: EveryoneListState;
    end: boolean;
    stopped: boolean;
  }>
> {
  const reader = ctx.efs.deployment.readers.topicEveryone as Hex;
  const authors = split.authors;
  const st: EveryoneListState = { ...from, queue: [...from.queue], seen: [...from.seen] };
  const seen = new Set(st.seen.map(lower));
  const rows: R[] = [];
  const children: Hex[] = [];
  let notAChild = 0;
  let stopped = false;
  // A read may start while reads are left, or as the call's first (a call always moves).
  const may = () => left.n > 0 || !left.moved;
  while (rows.length < o.limit) {
    const head = st.queue[0];
    if (head) {
      // The child's pick, read on from where it stopped; the row's checks are kept back.
      if (!may()) {
        stopped = true;
        break;
      }
      const got = await runPick(
        { at: "name", folderStep: true, everyone: true, nameLens: [], listed: authors.length },
        chainSource(ctx, s, basis, authors, head.position),
        { budget: Math.max(left.n - o.rowCost, left.moved ? 0 : 1) },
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
      // A public row has someone's yes, and a mark's target is its child, a record (FilesFinalValidator law 19): a
      // pick of nothing, of a mask, or of a yes to anything but a record contradicts the chain (the endpoint's fault).
      if (p.status !== "PRESENT" || p.entry.head.targetKind !== FILES.targetKind.RECORD)
        return fault(`everyone picked ${p.status} at a child someone marks`);
      if (lower(p.entry.head.target) !== head.role)
        return fault("everyone: a mark whose target is not its child (law 19)");
      const before = ctx.requests;
      const r = await row({
        role: head.role,
        author: p.entry.head.author,
        admission: p.entry.head.admission,
      });
      if (!r.ok) return r;
      left.n -= ctx.requests - before;
      left.moved = true;
      if (!r.value.child) {
        notAChild++;
        continue;
      }
      children.push(head.role);
      if (r.value.row !== undefined) rows.push(r.value.row);
      continue;
    }
    if (st.done) break;
    if (!may()) {
      stopped = true;
      break;
    }
    // The next page of the place list: children, with who decides each.
    const limit = Math.max(1, Math.min(PAGE, left.n));
    ctx.requests += 1;
    const [out] = await callsAt(s, basis.blockHash, [
      {
        to: reader,
        data: encodeFunctionData({
          abi: topicEveryoneReaderAbi,
          functionName: "everyone",
          args: [
            { purpose, place: parent, below: false, raw: false, sample: 0 },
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
          "the index can't vouch for this place's marks yet",
        ),
      };
    if (q === "UNSUPPORTED")
      return {
        ok: false,
        retryElsewhere: false,
        reason: reason(
          "UNSUPPORTED_PROFILE",
          "never",
          "this Realm's index keeps no list of everyone's folder marks",
        ),
      };
    if (q !== "PRESENT") return fault(`everyone answered ${q}`);
    const scanned = Number(info.scanned);
    const end = Number(info.scanStatus) === 1;
    if (scanned < 1 && !end) return fault("everyone: a page read nothing and did not end");
    if (scanned > limit) return fault("everyone: a page read more than asked");
    if (!end && info.next.length <= 2)
      return fault("everyone: a page that is not the end gave no resume point");
    left.n -= Math.max(scanned, 1);
    left.moved = true;
    for (const x of raw) {
      const position = lower(x.position);
      if (
        lower(x.topic) !== lower(parent) ||
        positionKey(purpose, parent, lower(x.thing)) !== position ||
        (Number(x.decider) !== NO_DECIDER && Number(x.decider) >= authors.length)
      )
        return fault("everyone: a row that is not a mark at this place");
      // A listed author decides it: the Lens tier listed it.
      if (Number(x.decider) !== NO_DECIDER) continue;
      if (seen.has(position)) continue;
      seen.add(position);
      st.seen.push(position);
      st.queue.push({ position, role: lower(x.thing) });
    }
    st.next = end ? "0x" : info.next;
    st.done = end;
  }
  return {
    ok: true,
    value: {
      rows,
      children,
      notAChild,
      state: st,
      end: st.done && st.queue.length === 0,
      stopped,
    },
  };
}
