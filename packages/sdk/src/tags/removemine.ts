// SPDX-License-Identifier: MIT
// "Remove what is mine in it" (contracts docs/design/folder-marks.md §7.6, cb35766): release the author's own named
// entries, tags and marks inside a folder at a shared path, deepest first, found through the author's own lists; the
// author's mark of the folder itself goes LAST, whatever its number (the person's own act); then the cascade from its
// parent (§7.5) rides in the same publication. Another author's statements are never touched. "Hide it" (an UNBIND of
// the folder's mark, nothing inside touched) is planFolderMark's "notThis".
//
// Found: from the folder down through the author's own yes marks (subFolders with the author alone as the Lens, so
// every row passed the child check), and at each place the author's own yes named entries and tags (positionsAt, the
// author alone). Released: what the author's raw heads, read at one basis immediately before the plan is built, still
// show as yes.
// A place is emptied when, after this plan, its counts (TopicLookupReader.entryCount, live, PRESENT and COMPLETE) are
// zero: only then is its own mark released (by its parent's step). A place whose counts are unknown, or that still
// holds something the listings did not reach (a yes mark of a non-child, an entry added since), keeps its mark, and
// so does every level up to the folder: the plan never leaves data inside a folder that no longer shows. Such places
// are listed in `review.kept`.
// Order and resume: post-order, so a place's mark follows everything inside it. A run cut anywhere (a part refused, a
// wallet that stopped) leaves every folder that holds data still shown; planning again reads what is left and goes on.
// A tree too large for `maxParts` publications is planned in its first `maxParts` (review.more: plan again after).
import type { GuardMode } from "../actions/guard.js";
import type { PartUnit } from "../actions/journal.js";
import type { SequencePartInput } from "../actions/sequence.js";
import {
  atomicApprovals,
  type BindRow,
  batchGasOf,
  type PlannedAction,
  type SplitOptions,
  splitPublications,
} from "../actions/split.js";
import type { EffectView } from "../actions/types.js";
import { type CallRequest, callsAt } from "../chain/basis.js";
import { type Basis, onEndpoint, type Session, type Step } from "../chain/pool.js";
import type { Efs } from "../client.js";
import { misuse, type Reason, reason } from "../core/errors.js";
import { type Hex, lower, type PrincipalId } from "../core/hex.js";
import { type Ctx, EMPTY_BASIS } from "../files/bytes.js";
import {
  consistentSnapshot,
  decodeHeadSnapshots,
  type GuardedHeadOf,
  guardHead,
  guardingOf,
  headSnapshotsCall,
  partGuardOf,
  partReadsOf,
  snapshotChunk,
  writtenTerm,
} from "../files/guardheads.js";
import { checkedGasSetup } from "../files/plan.js";
import { ledgerViewsAbi, topicLookupReaderAbi } from "../generated/abis.js";
import { ACTION, PURPOSES } from "../generated/constants.js";
import { bindingKey, positionKey } from "../protocol/keys.js";
import { chainStatus, headConsistent, headState } from "../protocol/status.js";
import {
  type CascadeHead,
  type CascadeRead,
  type CascadeReview,
  type CascadeRoom,
  cascadePlan,
  cascadeRoom,
  namedPositions,
  publicationOwn,
  readCascade,
  withCascade,
} from "./cascade.js";
import type { FolderMarkReview } from "./marks.js";
import { badReply, callOf, decoded, placeOf, type TagPlanOpts } from "./plan.js";
import { type PositionsCursor, positionsAt } from "./positions.js";
import {
  ROOT_PLACE,
  SUBFOLDER,
  type SubfoldersCursor,
  subFolders,
  TAGS_ARE_DATA_INSIDE,
} from "./subfolders.js";
import { releaseAction, type TopicId, topicTypesOf } from "./topics.js";
import { readSetRoom } from "./walk.js";

export interface RemoveMineInput {
  /** The folder: a shared path, one word or more. */
  path: readonly string[];
}
/** One place inside the folder (the folder itself included), with what this plan releases of yours there. */
export interface RemoveMinePlace {
  words: readonly string[];
  id: TopicId;
  /** Your named entries, tags and marks (of the folders inside it) released here. */
  entries: number;
  tags: number;
  marks: number;
}
/**
 * Why a place keeps your mark (and so does every level up to the folder, whose own mark then stays too).
 * COUNT_UNKNOWN: a count was not PRESENT and COMPLETE, or below what the listings found there (a contradiction). NOT_ALL_FOUND: your counts there are above what the listings
 * found (a mark naming no child of it, or something added since the listing): plan again, or remove it by hand.
 * INSIDE_KEPT: a folder inside it keeps its mark. TRUNCATED: the plan stops before this place's mark (review.more).
 * PLAN_AGAIN: the folder's own mark (and the cascade above it) is not in these parts, because they are more than one
 * publication and a release never rides in a stored part (it would rely on a read from before the removals inside
 * landed): once they land, planRemoveMine again releases it from a fresh read, in one publication. For a folder
 * inside: its mark is not in these parts because the split put it apart from some of what is inside it (or a mark
 * below it was), and a mark goes only in the publication that removes all of that.
 */
export type RemoveMineKept =
  | "COUNT_UNKNOWN"
  | "NOT_ALL_FOUND"
  | "INSIDE_KEPT"
  | "TRUNCATED"
  | "PLAN_AGAIN";
export interface RemoveMineReview {
  kind: "efs.removeMineReview";
  author: PrincipalId;
  folder: { words: readonly string[]; id: TopicId };
  parent: { words: readonly string[]; id: Hex };
  /**
   * Every place where the removal releases something of yours, deepest first; the folder itself last. With `more`,
   * the parts carry the first of it, in this order.
   */
  places: readonly RemoveMinePlace[];
  totals: { entries: number; tags: number; marks: number };
  /**
   * Your mark of the folder in its parent, released last whatever its number (null: no yes of yours there, or it
   * stays: see `kept`).
   */
  ownMark: FolderMarkReview | null;
  /** Places that keep their mark, deepest first, and why. Empty when everything of yours inside goes. */
  kept: readonly { words: readonly string[]; id: TopicId; why: RemoveMineKept }[];
  /** The cascade from the folder's parent, in the last publication with the folder's own mark (null: not in this plan). */
  cascade: CascadeReview | null;
  /** true: more remains than `maxParts` publications hold; run these parts, then plan again to go on. */
  more: boolean;
  parts: number;
  prompts: { sequential: number; atomicBatch: number };
  gas: { perPart: readonly number[]; schedule: string };
}
export type RemoveMinePlanResult =
  | {
      kind: "efs.removeMinePlan";
      status: "PLANNED";
      parts: SequencePartInput[];
      review: RemoveMineReview;
      basis: Basis;
    }
  /** NOT_STATED: nothing of yours stands inside the folder, and you have no yes mark of it. */
  | { kind: "efs.removeMinePlan"; status: "REFUSED"; code: "NOT_STATED"; basis: Basis }
  | { kind: "efs.removeMinePlan"; status: "TOO_LARGE"; reason: Reason }
  | { kind: "efs.removeMinePlan"; status: "UNKNOWN"; reason: Reason; basis?: Basis };

type Writer = { readonly principal: PrincipalId; readonly guard?: GuardMode };
type Found = { purpose: Hex; subject: Hex; role: Hex; position: Hex };
type Place = {
  words: string[];
  id: Hex;
  parent: Hex;
  entries: Found[];
  tags: Found[];
  marks: Found[];
  children: Place[];
};
type Head = CascadeHead;

const unknown = (r: Reason, basis?: Basis): RemoveMinePlanResult => ({
  kind: "efs.removeMinePlan",
  status: "UNKNOWN",
  reason: r,
  ...(basis ? { basis } : {}),
});

/** Every yes of `me` at (purpose, subject): all pages of positionsAt with the author alone as the Lens. */
async function mine(
  efs: Efs,
  me: PrincipalId,
  purpose: Hex,
  subject: Hex,
  o: TagPlanOpts,
): Promise<{ ok: true; rows: Found[] } | { ok: false; reason: Reason }> {
  const rows: Found[] = [];
  let cursor: PositionsCursor | undefined;
  for (;;) {
    const p = await positionsAt(
      efs,
      { purpose, subject },
      { ...o, lens: { principals: [me] }, rows: 256, ...(cursor ? { cursor } : {}) },
    );
    if (p.status !== "PRESENT") return { ok: false, reason: p.reason };
    for (const r of p.rows)
      rows.push({ purpose, subject, role: lower(r.role), position: lower(r.position) });
    if (p.finished || !p.next) return { ok: true, rows };
    cursor = p.next;
  }
}

/** The folder's tree through your own yes marks, each place with your yes entries and tags (depth first). */
async function discover(
  efs: Efs,
  me: PrincipalId,
  words: string[],
  id: Hex,
  parent: Hex,
  o: TagPlanOpts,
): Promise<{ ok: true; place: Place } | { ok: false; reason: Reason }> {
  const place: Place = { words, id, parent, entries: [], tags: [], marks: [], children: [] };
  const e = await mine(efs, me, PURPOSES.folder, id, o);
  if (!e.ok) return e;
  place.entries = e.rows;
  const t = await mine(efs, me, PURPOSES.tag, id, o);
  if (!t.ok) return t;
  place.tags = t.rows;
  let cursor: SubfoldersCursor | undefined;
  for (;;) {
    const p = await subFolders(efs, [...words], {
      ...o,
      lens: { principals: [me] },
      groups: ["marked"],
      counts: false,
      rows: 256,
      // The words are the chain's own (folded once, at the input; children read from their records): never fold again.
      fold: (w: string) => ({ ok: true, word: w }),
      ...(cursor ? { cursor } : {}),
    });
    if (p.status !== "PRESENT")
      return {
        ok: false,
        reason: p.status === "UNKNOWN" ? p.reason : reason("NOT_YET_DECIDABLE", "never"),
      };
    for (const r of p.rows) {
      const child = lower(r.place);
      place.marks.push({
        purpose: SUBFOLDER,
        subject: id,
        role: child,
        position: lower(positionKey(SUBFOLDER, id, child)),
      });
      const c = await discover(efs, me, [...words, r.word], child, id, o);
      if (!c.ok) return c;
      place.children.push(c.place);
    }
    if (p.finished || !p.next) break;
    cursor = p.next;
  }
  return { ok: true, place };
}

const all = (p: Place): Place[] => [p, ...p.children.flatMap(all)];

/** Plan releasing everything of yours inside a folder, the folder's own mark last, then the cascade (§7.6). */
export async function planRemoveMine(
  efs: Efs,
  writer: Writer,
  input: RemoveMineInput,
  o: TagPlanOpts = {},
): Promise<RemoveMinePlanResult> {
  const d = efs.deployment;
  const tt = topicTypesOf(d);
  const lookup = d.readers.topicLookup;
  if (!lookup)
    throw misuse("this deployment names no topic lookup reader (it predates the tag release)");
  if (!Array.isArray(input?.path)) throw misuse("a folder's path is a list of words");
  const me = lower(writer.principal) as PrincipalId;
  const { words, ids } = placeOf(tt, input.path, o.fold, false);
  const X = ids.length - 1;
  const xId = lower(ids[X] as Hex);
  const xParent = X === 0 ? lower(ROOT_PLACE) : lower(ids[X - 1] as Hex);
  const guard = guardingOf(efs, writer);
  if (!guard.ok) return unknown(guard.reason);

  // ---- found through your own lists (each listing at its own block)
  const tree = await discover(efs, me, words, xId, xParent, o);
  if (!tree.ok) return unknown(tree.reason);
  const places = all(tree.place);

  // ---- the heads and counts every decision rests on, at one basis pinned now
  const pin = await efs.at("latest", o);
  if (pin.status !== "VERIFIED")
    return unknown(
      pin.status === "UNKNOWN" ? pin.reason : reason("NOT_VERIFIED_DEPLOYMENT", "never"),
    );
  const basis = pin.basis;
  const ctx: Ctx = { efs, requests: 0 };
  const found = places.flatMap((p) => [...p.entries, ...p.tags, ...p.marks]);
  type Seen = {
    heads: Map<Hex, Head>;
    snapshots: Map<Hex, GuardedHeadOf<Head>>;
    live: Map<Hex, { entries: bigint | null; tags: bigint | null; marks: bigint | null }>;
    chain: CascadeRead;
  };
  const r = await onEndpoint<Seen>(
    efs._internal.pool,
    async (s: Session): Promise<Step<Seen>> => {
      const calls: CallRequest[] = [];
      const per = Math.max(1, d.limits.maxReadIds);
      const keyChunks: Found[][] = [];
      for (let k = 0; k < found.length; k += per) keyChunks.push(found.slice(k, k + per));
      const headAt = keyChunks.map(
        (c) =>
          calls.push(
            callOf(d.readers.ledgerViews, ledgerViewsAbi, "heads", [
              d.ledger,
              c.map((f) => bindingKey(me, f.position)),
            ]),
          ) - 1,
      );
      const countAt = places.map((p) =>
        [PURPOSES.folder, PURPOSES.tag, SUBFOLDER].map(
          (purpose) =>
            calls.push(
              callOf(lookup, topicLookupReaderAbi, "entryCount", [
                me,
                purpose,
                p.id,
                false,
                EMPTY_BASIS,
              ]),
            ) - 1,
        ),
      );
      const snapChunks: Found[][] = [];
      if (guard.on)
        for (let k = 0, n = snapshotChunk(d, 1); k < found.length; k += n)
          snapChunks.push(found.slice(k, k + n));
      const snapAt = snapChunks.map(
        (c) =>
          calls.push(
            headSnapshotsCall(
              d,
              [me],
              c.map((f) => f.position),
            ),
          ) - 1,
      );
      ctx.requests += calls.length;
      const outs = calls.length ? await callsAt(s, basis.blockHash, calls) : [];
      const heads = new Map<Hex, Head>();
      for (const [i, c] of keyChunks.entries()) {
        const h = decoded<[readonly Head[], unknown]>(
          ledgerViewsAbi,
          "heads",
          outs[headAt[i] as number],
        );
        if (!h.ok) return h;
        if (h.value[0].length !== c.length) return badReply("heads (one per key)");
        for (const [j, x] of h.value[0].entries()) {
          if (!headConsistent(x.state, x.revision))
            return badReply("heads (a state its revision contradicts)");
          heads.set((c[j] as Found).position, {
            state: Number(x.state),
            revision: BigInt(x.revision),
            admission: BigInt(x.admission),
            strength: Number(x.strength),
            target: lower(x.target),
            targetKind: Number(x.targetKind),
            prevAdmission: BigInt(x.prevAdmission),
            bindingOrdinal: BigInt(x.bindingOrdinal),
          });
        }
      }
      const live = new Map<
        Hex,
        { entries: bigint | null; tags: bigint | null; marks: bigint | null }
      >();
      for (const [i, p] of places.entries()) {
        const v: (bigint | null)[] = [];
        for (const k of countAt[i] as number[]) {
          const c = decoded<[{ status: number }, number, bigint, bigint]>(
            topicLookupReaderAbi,
            "entryCount",
            outs[k],
          );
          if (!c.ok) return c;
          const [q, cov, n, l] = c.value;
          const st = chainStatus(Number(q.status));
          if (st === "PRESENT" && BigInt(l) > BigInt(n))
            return badReply("entryCount (more live entries than entries)");
          v.push(st === "PRESENT" && Number(cov) === 3 ? BigInt(l) : null);
        }
        live.set(p.id, { entries: v[0] ?? null, tags: v[1] ?? null, marks: v[2] ?? null });
      }
      const snapshots = new Map<Hex, GuardedHeadOf<Head>>();
      for (const [i, c] of snapChunks.entries()) {
        const sn = decodeHeadSnapshots(outs[snapAt[i] as number], c.length);
        if (!sn.ok) return sn;
        for (const [j, f] of c.entries()) {
          const h = heads.get(f.position) as Head;
          if (headState(h.state) !== "BOUND") continue; // not written: nothing to guard
          const v = consistentSnapshot(
            h,
            f.purpose,
            f.role,
            sn.value.snapshots[j] as Hex,
            sn.value.targets[j] as Hex,
          );
          if (!v.ok) return v;
          snapshots.set(f.position, { ...v.value, head: h });
        }
      }
      // The folder's own mark and every level above it: the cascade's reads (heads, counts, guard), same basis.
      const chain = await readCascade(ctx, s, basis, me, guard.on, [words]);
      if (!chain.ok) return chain;
      return { ok: true, value: { heads, snapshots, live, chain: chain.value } };
    },
    o,
  );
  if (!r.ok) return unknown(r.reason, basis);
  const seen = r.value;
  const isYes = (f: Found) => headState((seen.heads.get(f.position) as Head).state) === "BOUND";

  // ---- the releases, post-order: inside a place, every child's subtree and then its mark; then the place's entries
  // and tags. A child's mark only when the child is emptied (its counts zero after this plan).
  const actions: PlannedAction[] = [];
  const reviewPlaces: RemoveMinePlace[] = [];
  const kept: RemoveMineReview["kept"][number][] = [];
  const release = (f: Found, row: BindRow): PlannedAction => {
    const h = seen.heads.get(f.position) as Head;
    const snap = seen.snapshots.get(f.position);
    if (guard.on && !snap)
      throw new Error("remove-mine: a head this plan writes was not read for its guard");
    return {
      action: releaseAction(f.purpose, f.subject, f.role, h.revision),
      body: "0x",
      bindRow: row,
      firstStatement: false,
      ...(snap ? { guard: [guardHead(me, f.position, snap, writtenTerm(ACTION.RELEASE, h))] } : {}),
    };
  };
  const emptied = new Map<Hex, boolean>();
  // Each child's mark release with the releases of everything inside that child (its subtree, in post-order): the
  // mark may ride only in the publication that holds all of them (below).
  const childMarks: { a: PlannedAction; child: Place; place: Hex; inside: PlannedAction[] }[] = [];
  const visit = (p: Place): void => {
    let marks = 0;
    for (const c of p.children) {
      const from = actions.length;
      visit(c);
      const f = p.marks.find((m) => m.role === c.id) as Found;
      if (emptied.get(c.id) && isYes(f)) {
        const a = release(f, "releaseProperty");
        childMarks.push({ a, child: c, place: p.id, inside: actions.slice(from) });
        actions.push(a);
        marks++;
      }
    }
    const entries = p.entries.filter(isYes);
    const tags = p.tags.filter(isYes);
    for (const f of entries) actions.push(release(f, "releaseFolder"));
    for (const f of tags) actions.push(release(f, "releaseTag"));
    if (entries.length + tags.length + marks)
      reviewPlaces.push({
        words: p.words,
        id: p.id as TopicId,
        entries: entries.length,
        tags: tags.length,
        marks,
      });
    const l = seen.live.get(p.id) as {
      entries: bigint | null;
      tags: bigint | null;
      marks: bigint | null;
    };
    if (l.entries === null || l.tags === null || l.marks === null) {
      emptied.set(p.id, false);
      kept.push({ words: p.words, id: p.id as TopicId, why: "COUNT_UNKNOWN" });
      return;
    }
    const diff = [
      l.entries - BigInt(entries.length),
      l.marks - BigInt(marks),
      ...(TAGS_ARE_DATA_INSIDE ? [l.tags - BigInt(tags.length)] : []),
    ];
    // A count below what this plan releases there contradicts the listing: unknown, as cascadeSteps reads it. Never
    // release on unknown.
    if (diff.some((x) => x < 0n)) {
      emptied.set(p.id, false);
      kept.push({ words: p.words, id: p.id as TopicId, why: "COUNT_UNKNOWN" });
      return;
    }
    const left = diff.some((x) => x > 0n);
    emptied.set(p.id, !left);
    if (left)
      kept.push({
        words: p.words,
        id: p.id as TopicId,
        why: p.children.some((c) => !emptied.get(c.id)) ? "INSIDE_KEPT" : "NOT_ALL_FOUND",
      });
  };
  visit(tree.place);
  const inside = actions.length;

  // ---- the folder's own mark last (whatever its number, when it is a yes and the folder is emptied), then the
  // cascade from its parent, in one group.
  const chain = seen.chain;
  const own = chain.levels.find((l) => lower(l.id) === xId);
  if (!own) throw new Error("remove-mine: the folder's own level was not read");
  const ownYes = headState(own.head.state) === "BOUND";
  const g = await checkedGasSetup(efs, o);
  if (!g.ok) return unknown(g.reason, basis);
  const gas = g.gas;
  const splitOpts: SplitOptions = {
    model: gas.model,
    limits: d.limits,
    txGasCap: gas.txGasCap,
    headroom: gas.headroom,
    ...(gas.blockGasLimit !== undefined ? { blockGasLimit: gas.blockGasLimit } : {}),
    typeNames: gas.typeNames,
    firstWrite: true,
  };
  let ownMark: FolderMarkReview | null = null;
  let cascadeReview: CascadeReview | null = null;
  let tail: PlannedAction[] = [];
  if (ownYes && emptied.get(xId)) {
    const snap = chain.snapshots.get(own.position);
    if (guard.on && !snap)
      throw new Error("remove-mine: the folder's mark was not read for its guard");
    const ownRelease: PlannedAction = {
      action: releaseAction(SUBFOLDER, xParent, xId, own.head.revision),
      body: "0x",
      bindRow: "releaseProperty",
      firstStatement: false,
      ...(snap
        ? { guard: [guardHead(me, own.position, snap, writtenTerm(ACTION.RELEASE, own.head))] }
        : {}),
    };
    ownMark = {
      parent: { words: words.slice(0, X), id: xParent },
      child: { words, id: xId as TopicId },
      before: own.head.strength,
      after: null,
      first: false,
    };
    const c = cascadePlan(
      { ...chain, levels: chain.levels.filter((l) => lower(l.id) !== xId) },
      {
        starts: [xParent],
        // What this publication adds and takes away (the contracts' count): every release here is of a yes.
        ...publicationOwn(
          [...actions, ownRelease].map((a) => a.action),
          () => true,
        ),
      },
      me,
    );
    // What has no room is the review's `continues` (planRepair finishes it from a fresh read). The tail rides only in
    // a plan of one publication, so its room is what that publication has beside the removals inside.
    const inner = splitPublications(actions, splitOpts);
    const room: CascadeRoom =
      inner.ok && inner.parts.length <= 1
        ? {
            positions: readSetRoom(d.limits) - namedPositions(actions).size,
            fits: (g) => {
              const one = splitPublications([...actions, ...g], splitOpts);
              return one.ok && one.parts.length === 1;
            },
          }
        : cascadeRoom(splitOpts);
    const withC = withCascade([ownRelease], c, 1, room);
    cascadeReview = withC.review;
    tail = withC.actions;
  }
  if (inside === 0 && tail.length === 0)
    return { kind: "efs.removeMinePlan", status: "REFUSED", code: "NOT_STATED", basis };

  // ---- parts
  let split = splitPublications([...actions, ...tail], splitOpts);
  const kept2 = [...kept];
  // The folder's own release and its cascade ride only in a plan of one publication, beside every removal inside that
  // they rely on: never in a stored part.
  if (split.ok && split.parts.length > 1 && tail.length && inside > 0) {
    tail = [];
    split = splitPublications(actions, splitOpts);
  }
  // A child's mark goes only in the publication that removes everything of the author's inside it: a mark released
  // in a later part than some of its contents would hide whatever the author saved into the child between the two
  // (the save's walk sees the mark standing and writes none, so no guard notices). Such a mark is left out, kept
  // PLAN_AGAIN: planned again from a fresh read once these land. Every mark above it that relied on it is apart too
  // (its inside holds the same contents, in more than one part), so it is left out in the same pass.
  const left = new Set<PlannedAction>();
  const leaveOut = (m: (typeof childMarks)[number]): void => {
    if (left.has(m.a)) return;
    left.add(m.a);
    kept2.push({ words: m.child.words, id: m.child.id as TopicId, why: "PLAN_AGAIN" });
    const at = reviewPlaces.findIndex((x) => lower(x.id) === lower(m.place));
    const rp = reviewPlaces[at];
    if (rp) {
      if (rp.entries + rp.tags + rp.marks <= 1) reviewPlaces.splice(at, 1);
      else reviewPlaces[at] = { ...rp, marks: rp.marks - 1 };
    }
  };
  while (split.ok && split.parts.length > 1) {
    const partOf = new Map<PlannedAction, number>();
    for (const [k, pt] of split.parts.entries()) for (const a of pt.actions) partOf.set(a, k);
    const apart = childMarks.filter(
      (m) =>
        !left.has(m.a) && m.inside.some((x) => !left.has(x) && partOf.get(x) !== partOf.get(m.a)),
    );
    if (apart.length === 0) break;
    for (const m of apart) leaveOut(m);
    split = splitPublications(
      actions.filter((a) => !left.has(a)),
      splitOpts,
    );
  }
  if (!split.ok) return { kind: "efs.removeMinePlan", status: "TOO_LARGE", reason: split.reason };
  const maxParts = o.maxParts ?? 64;
  const more = split.parts.length > maxParts;
  // Cut at a part boundary: post-order makes any prefix safe (a mark never goes before what is inside it). The review
  // describes the parts returned: the own mark and its cascade only when their group is among them (a group is never
  // split, so it is all there or none of it is).
  const used = split.parts.slice(0, maxParts);
  const sentTail =
    tail.length > 0 && used.some((p) => p.actions.includes(tail[0] as PlannedAction));
  if (!sentTail) {
    ownMark = null;
    cascadeReview = null;
  }
  if (more) kept2.push({ words, id: xId as TopicId, why: "TRUNCATED" });
  else if (ownYes && emptied.get(xId) && !sentTail)
    kept2.push({ words, id: xId as TopicId, why: "PLAN_AGAIN" });
  const total = used.length;
  const tailSet = new Set(tail);
  const parts = used.map((part, k): SequencePartInput => {
    // One effect per statement released, naming it by its place (what a save hold keys on).
    const effectOf = (a: PlannedAction): EffectView => {
      const purpose = lower(a.action.purpose);
      return {
        code: "folders.removeMine",
        args: {
          folder: xId,
          what:
            purpose === lower(PURPOSES.folder)
              ? "entry"
              : purpose === lower(PURPOSES.tag)
                ? "tag"
                : "mark",
          place: lower(a.action.subject),
          role: lower(a.action.role),
          part: String(k + 1),
          parts: String(total),
        },
        text: `Remove what is yours in /${words.join("/")}`,
      };
    };
    const effects = part.actions.map(effectOf);
    // Each release is a unit; the folder's own mark and the cascade are one (a re-split never parts them).
    const units: PartUnit[] = [];
    let tailAt = -1;
    for (const [i, a] of part.actions.entries()) {
      if (!tailSet.has(a)) units.push({ actions: 1, effect: effects[i] as EffectView });
      else if (tailAt < 0) {
        tailAt = units.length;
        units.push({ actions: 1, effect: effects[i] as EffectView });
      } else (units[tailAt] as PartUnit).actions++;
    }
    const heads = partGuardOf(part.actions);
    const reads = partReadsOf(part.actions);
    return {
      actions: part.actions.map((a) => a.action),
      bodies: part.actions.map((a) => a.body),
      effects,
      units,
      ...(o.deadlineSeconds !== undefined ? { deadlineSeconds: o.deadlineSeconds } : {}),
      ...(heads.length ? { guard: heads } : {}),
      ...(reads.length ? { reads } : {}),
      ...batchGasOf(part),
    };
  });
  const totals = reviewPlaces.reduce(
    (t, p) => ({ entries: t.entries + p.entries, tags: t.tags + p.tags, marks: t.marks + p.marks }),
    { entries: 0, tags: 0, marks: 0 },
  );
  const review: RemoveMineReview = {
    kind: "efs.removeMineReview",
    author: me,
    folder: { words, id: xId as TopicId },
    parent: { words: words.slice(0, X), id: xParent },
    places: reviewPlaces,
    totals,
    ownMark,
    kept: kept2,
    cascade: cascadeReview,
    more,
    parts: total,
    prompts: { sequential: total, atomicBatch: atomicApprovals(d, parts, gas) },
    gas: { perPart: used.map((p) => p.gas), schedule: gas.model.schedule },
  };
  return { kind: "efs.removeMinePlan", status: "PLANNED", parts, review, basis };
}
