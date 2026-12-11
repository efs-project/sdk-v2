// SPDX-License-Identifier: MIT
// The repair's read (contracts docs/design/folder-marks.md §7.2 "the walk also repairs", cb35766): whether the author
// has live data at a place whose chain has a level they do not mark (never set, or released), and which levels. A
// client offers "Show this folder in your view" from it; the write is the walk for that place (the walk helper, which
// the save planners share, plans it). It is also the one recovery from the race in §7.5 (a cascade that released a
// mark while another client saved into the folder).
// Everything is the author's own and read raw at one basis (LedgerViews.headsAt, never through a Lens): the mark head
// at every level of the chain, the top-level place's in the root included, and the three counts at the place.
import type { GuardMode } from "../actions/guard.js";
import type { PartUnit } from "../actions/journal.js";
import type { SequencePartInput } from "../actions/sequence.js";
import {
  atomicApprovals,
  batchGasOf,
  type SplitOptions,
  splitPublications,
} from "../actions/split.js";
import type { EffectView } from "../actions/types.js";
import { type CallRequest, callsAt } from "../chain/basis.js";
import { type Basis, onEndpoint } from "../chain/pool.js";
import type { Efs } from "../client.js";
import { type CallOpts, misuse, type Reason, reason } from "../core/errors.js";
import { type Address, type Hex, isAddress, lower, type PrincipalId } from "../core/hex.js";
import { type Ctx, EMPTY_BASIS } from "../files/bytes.js";
import { guardingOf, partGuardOf } from "../files/guardheads.js";
import { checkedGasSetup } from "../files/plan.js";
import { ledgerViewsAbi, topicLookupReaderAbi } from "../generated/abis.js";
import { PURPOSES } from "../generated/constants.js";
import type { FoldStep } from "../names/links.js";
import { chainStatus, headState } from "../protocol/status.js";
import {
  type CascadePlan,
  type CascadeReview,
  cascadePlan,
  cascadeRoom,
  markStop,
  readCascade,
  withCascade,
} from "./cascade.js";
import { isMarkOf } from "./markOf.js";
import { badReply, callOf, decoded, placeOf, READ_IDS, type TagPlanOpts } from "./plan.js";
import { PINNED_BIT, SUBFOLDER, TAGS_ARE_DATA_INSIDE } from "./subfolders.js";
import { type TopicId, topicTypesOf } from "./topics.js";
import {
  capDecisions,
  carryDecisions,
  NO_WALK,
  readSetRoom,
  type Walk,
  type WalkReview,
  walkAt,
  walkLevelAt,
  walkMarkEffect,
  walkReview,
  wordsByChild,
} from "./walk.js";

/** The author's own mark of one level of the chain, as subFolders' `mine` names it. */
export interface FolderChainLevel {
  /** The level: the place of these words in its parent (the root for one word). */
  words: readonly string[];
  id: TopicId;
  parent: Hex;
  /**
   * none: never set. pinned / walk: a yes for this place, bit 0 set or clear. notThis: the author hides it (only they
   * may unhide). released: taken back. other: a yes whose target is not this place (no mark of it). unknown: a head
   * state this SDK does not know.
   */
  mine: "none" | "pinned" | "walk" | "notThis" | "released" | "other" | "unknown";
  /** A yes's number, or -1 - n for a "not this" of number n; 0 otherwise. */
  number: number;
  revision: bigint;
}
export interface FolderChainOpts extends CallOpts {
  /** The author whose marks and data are read. */
  me: Address;
  fold?: FoldStep;
}
export type FolderChainResult =
  | {
      kind: "efs.folderChain";
      status: "PRESENT";
      place: { words: readonly string[]; id: TopicId };
      /**
       * The author has live data at the place (named entries, tags while TAGS_ARE_DATA_INSIDE, marks of folders inside
       * it): true, false, or null when a count was not PRESENT and COMPLETE (unknown: never offer a repair on it).
       */
      dataAt: boolean | null;
      /** Every level, the top-level place first and the place itself last. */
      levels: readonly FolderChainLevel[];
      /**
       * The levels the author does not mark (none, released, or a yes naming another target: "other"), top first:
       * what the walk would mark, by the same rule (isMarkOf).
       */
      unmarked: readonly { words: readonly string[]; id: TopicId }[];
      /** The levels the author hides ("not this"): the walk leaves them, and only the author may unhide. */
      hidden: readonly { words: readonly string[]; id: TopicId }[];
      /** dataAt is true and a level is unmarked: offer "Show this folder in your view" (the walk for this place). */
      repair: boolean;
      basis: Basis;
    }
  | { kind: "efs.folderChain"; status: "UNKNOWN"; reason: Reason; basis?: Basis };

/** The author's marks along a place's chain and whether they have data there: the read behind the repair (§7.2). */
export async function folderChain(
  efs: Efs,
  path: readonly string[],
  o: FolderChainOpts,
): Promise<FolderChainResult> {
  if (!Array.isArray(path)) throw misuse("a folder's path is a list of words");
  if (typeof o?.me !== "string" || !isAddress(o.me))
    throw misuse("folderChain needs `me`: the author's address");
  const me = lower(efs.lens.principalOf(o.me)) as PrincipalId;
  const { words, ids } = placeOf(topicTypesOf(efs.deployment), path, o.fold, false);
  const pin = await efs.at("latest", o);
  if (pin.status !== "VERIFIED")
    return {
      kind: "efs.folderChain",
      status: "UNKNOWN",
      reason: pin.status === "UNKNOWN" ? pin.reason : reason("NOT_VERIFIED_DEPLOYMENT", "never"),
    };
  const basis = pin.basis;
  const ctx: Ctx = { efs, requests: 0 };
  const r = await onEndpoint(
    efs._internal.pool,
    (s) => readCascade(ctx, s, basis, me, false, [words]),
    o,
  );
  if (!r.ok) return { kind: "efs.folderChain", status: "UNKNOWN", reason: r.reason, basis };
  const byId = new Map(r.value.levels.map((l) => [lower(l.id), l]));
  const levels: FolderChainLevel[] = ids.map((raw) => {
    const l = byId.get(lower(raw));
    if (!l) throw new Error("folderChain: a level of the chain was not read");
    const h = l.head;
    const st = headState(h.state);
    const mine: FolderChainLevel["mine"] =
      st === "UNSET"
        ? "none"
        : st === "RELEASED"
          ? "released"
          : st === "MASKED"
            ? "notThis"
            : st === "BOUND"
              ? !isMarkOf(h, l.id)
                ? "other"
                : (h.strength & PINNED_BIT) === PINNED_BIT
                  ? "pinned"
                  : "walk"
              : "unknown";
    return {
      words: l.words,
      id: l.id as TopicId,
      parent: l.parent,
      mine,
      number: st === "BOUND" ? h.strength : st === "MASKED" ? -1 - h.strength : 0,
      revision: h.revision,
    };
  });
  const at = byId.get(lower(ids[ids.length - 1] as Hex));
  const live = at?.live;
  const dataAt =
    !live || live.entries === null || live.tags === null || live.marks === null
      ? null
      : live.entries + live.marks + (TAGS_ARE_DATA_INSIDE ? live.tags : 0n) > 0n;
  const pick = (states: readonly FolderChainLevel["mine"][]) =>
    levels.filter((l) => states.includes(l.mine)).map((l) => ({ words: l.words, id: l.id }));
  // What the walk marks (marks.ts): every level that is not a mark of its own place (isMarkOf) and not hidden by the
  // author; a head state this SDK does not know stops the walk, so it is not listed.
  const unmarked = levels
    .filter((_, k) => {
      const l = byId.get(lower(ids[k] as Hex)) as (typeof r.value.levels)[number];
      const st = headState(l.head.state);
      return st !== "MASKED" && st !== "UNRECOGNIZED" && !isMarkOf(l.head, l.id);
    })
    .map((l) => ({ words: l.words, id: l.id }));
  return {
    kind: "efs.folderChain",
    status: "PRESENT",
    place: { words, id: lower(ids[ids.length - 1] as Hex) as TopicId },
    dataAt,
    levels,
    unmarked,
    hidden: pick(["notThis"]),
    repair: dataAt === true && unmarked.length > 0,
    basis,
  };
}

/** The repair's write: the place's path. */
export interface RepairInput {
  path: readonly string[];
}
/**
 * What planRepair would write: the walk's review (its marks, the levels hidden and unguarded) and the parts; or, where
 * you have no data at the place, the cascade that takes back your walk marks of the empty levels above it (`cascade`,
 * `walk: "NONE"`, no `marks`).
 */
export interface FolderRepairReview extends WalkReview {
  kind: "efs.folderRepairReview";
  author: PrincipalId;
  place: { words: readonly string[]; id: TopicId };
  /** The release direction: the cascade from the deepest level still walk-marked (null: the walk direction). */
  cascade: CascadeReview | null;
  parts: number;
  prompts: { sequential: number; atomicBatch: number };
  gas: { perPart: readonly number[]; schedule: string };
}
export type FolderRepairPlanResult =
  | {
      kind: "efs.folderRepairPlan";
      status: "PLANNED";
      parts: SequencePartInput[];
      review: FolderRepairReview;
      basis: Basis;
    }
  /** UNCHANGED: every level already shows the place for you (or is one you hide: `hiddenAbove`). */
  | {
      kind: "efs.folderRepairPlan";
      status: "REFUSED";
      code: "UNCHANGED";
      hiddenAbove: readonly { words: readonly string[]; id: TopicId }[];
      basis: Basis;
    }
  /** PATH_ABSENT: a level's path record does not exist (a typo, or a path never registered): `absent`, top down. */
  | {
      kind: "efs.folderRepairPlan";
      status: "REFUSED";
      code: "PATH_ABSENT";
      absent: readonly { words: readonly string[]; id: TopicId }[];
      basis: Basis;
    }
  /**
   * NOTHING_TO_REPAIR: you have no live data at the place (entries, tags or marks), so a mark would show an empty
   * folder, and no walk mark of yours above it is left to take back (none, or the cascade stops at once: data, a pin).
   */
  | {
      kind: "efs.folderRepairPlan";
      status: "REFUSED";
      code: "NOTHING_TO_REPAIR";
      basis: Basis;
    }
  | { kind: "efs.folderRepairPlan"; status: "TOO_LARGE"; reason: Reason }
  | { kind: "efs.folderRepairPlan"; status: "UNKNOWN"; reason: Reason; basis?: Basis };

/**
 * The repair's write (§7.2, "the walk also repairs"): the walk for one place, alone. Every level of the place's chain,
 * the root's included, that is not a mark of its own place gets a mark of 0 (the walk's rule, walk.ts: never set,
 * released, or a yes naming another target); a level the author hides is left (only they may unhide). The levels it
 * relies on (already marks) ride as guarded heads on its last mark, as many as the read set has room for (never a
 * refusal for depth). It reads, on the walk's endpoint at its basis, every level's path record (PATH_ABSENT when one
 * is missing: the walk registers none, and the kernel would refuse the mark E_TARGET_MISSING) and the author's live
 * data at the place (a count that is not PRESENT and COMPLETE is UNKNOWN, never a mark on unknown). The count is an
 * index read, not a head: data removed between this plan and its publication is not seen (§7.5's race, the other way).
 * With no data at the place it is the other half: the cascade (§7.5) from the deepest level of the chain that is still
 * a walk mark of 0, read at the same basis, so a cascade series cut short (a removal's later parts never sent) is
 * finished from what the chain holds, never from the old plan; NOTHING_TO_REPAIR when it releases nothing.
 */
export async function planRepair(
  efs: Efs,
  writer: { readonly principal: PrincipalId; readonly guard?: GuardMode },
  input: RepairInput,
  o: TagPlanOpts = {},
): Promise<FolderRepairPlanResult> {
  const path = input?.path;
  if (!Array.isArray(path) || path.length === 0)
    throw misuse("planRepair needs a place's path: a list of words");
  const d = efs.deployment;
  const t = topicTypesOf(d);
  const me = lower(writer.principal) as PrincipalId;
  const { words, ids } = placeOf(t, path, o.fold, false);
  const place = { words, id: lower(ids[ids.length - 1] as Hex) as TopicId };
  const guard = guardingOf(efs, writer);
  if (!guard.ok) return { kind: "efs.folderRepairPlan", status: "UNKNOWN", reason: guard.reason };
  const pin = await efs.at("latest", o);
  if (pin.status !== "VERIFIED")
    return {
      kind: "efs.folderRepairPlan",
      status: "UNKNOWN",
      reason: pin.status === "UNKNOWN" ? pin.reason : reason("NOT_VERIFIED_DEPLOYMENT", "never"),
    };
  const basis = pin.basis;
  const ctx: Ctx = { efs, requests: 0 };
  const lookup = d.readers.topicLookup;
  if (!lookup)
    throw misuse("this deployment names no topic lookup reader (it predates the tag release)");
  type Seen =
    | { absent: { words: readonly string[]; id: TopicId }[] }
    | { empty: true }
    | { release: CascadePlan }
    | { walk: Walk };
  const r = await onEndpoint<Seen>(
    efs._internal.pool,
    async (s) => {
      // The path's records and the data at the place, at the plan's basis.
      const calls: CallRequest[] = [];
      const chunks: { at: number; from: number; ids: Hex[] }[] = [];
      for (let k = 0; k < ids.length; k += READ_IDS) {
        const chunk = ids.slice(k, k + READ_IDS).map((x) => lower(x) as Hex);
        chunks.push({
          at:
            calls.push(
              callOf(d.readers.ledgerViews, ledgerViewsAbi, "records", [d.ledger, chunk]),
            ) - 1,
          from: k,
          ids: chunk,
        });
      }
      const countIdx = [PURPOSES.folder, PURPOSES.tag, SUBFOLDER].map(
        (p) =>
          calls.push(
            callOf(lookup, topicLookupReaderAbi, "entryCount", [
              me,
              p,
              place.id,
              false,
              EMPTY_BASIS,
            ]),
          ) - 1,
      );
      ctx.requests += calls.length;
      const outs = await callsAt(s, basis.blockHash, calls);
      const absent: { words: readonly string[]; id: TopicId }[] = [];
      for (const c of chunks) {
        const rec = decoded<[readonly number[], readonly unknown[]]>(
          ledgerViewsAbi,
          "records",
          outs[c.at],
        );
        if (!rec.ok) return rec;
        const [statuses] = rec.value;
        if (statuses.length !== c.ids.length) return badReply("records (one per id)");
        for (const [i, st] of statuses.entries()) {
          const cs = chainStatus(st);
          if (cs === "ABSENT_PROVEN")
            absent.push({ words: words.slice(0, c.from + i + 1), id: c.ids[i] as TopicId });
          else if (cs !== "PRESENT")
            return {
              ok: false,
              retryElsewhere: true,
              reason: reason("NOT_YET_DECIDABLE", "transient", `records answered ${cs}`),
            };
        }
      }
      if (absent.length) return { ok: true, value: { absent } };
      let data = 0n;
      for (const k of countIdx) {
        const c = decoded<[{ status: number }, number, bigint, bigint]>(
          topicLookupReaderAbi,
          "entryCount",
          outs[k],
        );
        if (!c.ok) return c;
        const [q, cov, all, live] = c.value;
        const st = chainStatus(Number(q.status));
        if (st !== "PRESENT" || Number(cov) !== 3)
          return {
            ok: false,
            retryElsewhere: true,
            reason: reason(
              "NOT_YET_DECIDABLE",
              "transient",
              `the data count at the place is ${st === "PRESENT" ? "not complete" : st}: never a mark on unknown`,
            ),
          };
        if (BigInt(live) > BigInt(all))
          return badReply("entryCount (more live entries than entries)");
        if (k !== countIdx[1] || TAGS_ARE_DATA_INSIDE) data += BigInt(live);
      }
      if (data === 0n) {
        // The release direction: the cascade from the deepest level still a walk mark of 0 (its counts decide).
        const rc = await readCascade(ctx, s, basis, me, guard.on, [words]);
        if (!rc.ok) return rc;
        const start = [...rc.value.levels]
          .sort((a, b) => b.words.length - a.words.length)
          .find((l) => markStop(l) === null);
        if (!start) return { ok: true, value: { empty: true } };
        const c = cascadePlan(rc.value, { starts: [start.id] }, me);
        return { ok: true, value: c.actions.length ? { release: c } : { empty: true } };
      }
      const w = await walkAt(efs, s, basis, me, t, [words], { guard: guard.on, ctx });
      return w.ok ? { ok: true, value: { walk: w.value } } : w;
    },
    o,
  );
  if (!r.ok) return { kind: "efs.folderRepairPlan", status: "UNKNOWN", reason: r.reason, basis };
  if ("absent" in r.value)
    return {
      kind: "efs.folderRepairPlan",
      status: "REFUSED",
      code: "PATH_ABSENT",
      absent: r.value.absent,
      basis,
    };
  if ("empty" in r.value)
    return { kind: "efs.folderRepairPlan", status: "REFUSED", code: "NOTHING_TO_REPAIR", basis };
  if ("release" in r.value) return releasePlan(efs, me, place, r.value.release, o, basis);
  const walk = r.value.walk;
  if (walk.actions.length === 0)
    return {
      kind: "efs.folderRepairPlan",
      status: "REFUSED",
      code: "UNCHANGED",
      hiddenAbove: walk.hiddenAbove,
      basis,
    };
  // The levels relied on ride on the last mark (the deepest written), beside its own head: nearest the place kept.
  const last = walk.actions.length - 1;
  const capped = capDecisions(
    walk.decisions,
    (h) => walkLevelAt(walk, h.position)?.words.length ?? 0,
    readSetRoom(d.limits) -
      new Set((walk.actions[last]?.guard ?? []).map((h) => lower(h.position))).size,
  );
  const actions = carryDecisions(walk.actions, last, { decisions: capped.kept });
  const g = await checkedGasSetup(efs, o);
  if (!g.ok) return { kind: "efs.folderRepairPlan", status: "UNKNOWN", reason: g.reason, basis };
  const gas = g.gas;
  const split = splitPublications(actions, {
    model: gas.model,
    limits: d.limits,
    txGasCap: gas.txGasCap,
    headroom: gas.headroom,
    ...(gas.blockGasLimit !== undefined ? { blockGasLimit: gas.blockGasLimit } : {}),
    typeNames: gas.typeNames,
    firstWrite: true,
  });
  if (!split.ok) return { kind: "efs.folderRepairPlan", status: "TOO_LARGE", reason: split.reason };
  const maxParts = o.maxParts ?? 64;
  if (split.parts.length > maxParts)
    return {
      kind: "efs.folderRepairPlan",
      status: "TOO_LARGE",
      reason: {
        ...reason(
          "LIMIT_EXCEEDED",
          "never",
          `${split.parts.length} publications; the limit is ${maxParts}`,
        ),
        parts: { maxParts, partsNeeded: split.parts.length },
      },
    };
  const total = split.parts.length;
  const childWords = wordsByChild(walk);
  // Top level down, each mark its own unit: a run cut anywhere leaves only levels above shown (never a hidden place).
  const parts = split.parts.map((part, k): SequencePartInput => {
    const effects = part.actions.map((a) => walkMarkEffect(a, childWords, k + 1, total));
    const units: PartUnit[] = effects.map((effect) => ({ actions: 1, effect }));
    const heads = partGuardOf(part.actions);
    return {
      actions: part.actions.map((a) => a.action),
      bodies: part.actions.map((a) => a.body),
      effects,
      units,
      ...(o.deadlineSeconds !== undefined ? { deadlineSeconds: o.deadlineSeconds } : {}),
      ...(heads.length ? { guard: heads } : {}),
      ...batchGasOf(part),
    };
  });
  const dropped = new Set(capped.dropped.map((h) => lower(h.position)));
  return {
    kind: "efs.folderRepairPlan",
    status: "PLANNED",
    parts,
    review: {
      kind: "efs.folderRepairReview",
      author: me,
      place,
      cascade: null,
      ...walkReview("WALKED", {
        ...walk,
        unguarded: [
          ...walk.unguarded,
          ...walk.levels
            .filter((l) => dropped.has(lower(l.position)))
            .map((l) => ({ words: l.words, id: l.child })),
        ],
      }),
      parts: total,
      prompts: { sequential: total, atomicBatch: atomicApprovals(d, parts, gas) },
      gas: { perPart: split.parts.map((p) => p.gas), schedule: gas.model.schedule },
    },
    basis,
  };
}

/** planRepair's release direction: the cascade's releases, deepest first, an ordered series of parts. */
async function releasePlan(
  efs: Efs,
  me: PrincipalId,
  place: { words: readonly string[]; id: TopicId },
  c: CascadePlan,
  o: TagPlanOpts,
  basis: Basis,
): Promise<FolderRepairPlanResult> {
  const d = efs.deployment;
  const g = await checkedGasSetup(efs, o);
  if (!g.ok) return { kind: "efs.folderRepairPlan", status: "UNKNOWN", reason: g.reason, basis };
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
  const w = withCascade([], c, 1, cascadeRoom(splitOpts));
  const split = splitPublications([...w.actions, ...w.follow], splitOpts);
  if (!split.ok) return { kind: "efs.folderRepairPlan", status: "TOO_LARGE", reason: split.reason };
  const maxParts = o.maxParts ?? 64;
  if (split.parts.length > maxParts)
    return {
      kind: "efs.folderRepairPlan",
      status: "TOO_LARGE",
      reason: {
        ...reason(
          "LIMIT_EXCEEDED",
          "never",
          `${split.parts.length} publications; the limit is ${maxParts}`,
        ),
        parts: { maxParts, partsNeeded: split.parts.length },
      },
    };
  const total = split.parts.length;
  const parts = split.parts.map((part, k): SequencePartInput => {
    const effects: EffectView[] = part.actions.map((a) => ({
      code: "folders.mark",
      args: {
        parent: lower(a.action.subject),
        child: lower(a.action.role),
        kind: String(a.action.kind),
        part: String(k + 1),
        parts: String(total),
      },
      text: "Stop showing an empty folder",
    }));
    const heads = partGuardOf(part.actions);
    return {
      actions: part.actions.map((a) => a.action),
      bodies: part.actions.map((a) => a.body),
      effects,
      ...(o.deadlineSeconds !== undefined ? { deadlineSeconds: o.deadlineSeconds } : {}),
      ...(heads.length ? { guard: heads } : {}),
      ...batchGasOf(part),
    };
  });
  return {
    kind: "efs.folderRepairPlan",
    status: "PLANNED",
    parts,
    review: {
      kind: "efs.folderRepairReview",
      author: me,
      place,
      cascade: w.review,
      ...walkReview("NONE", NO_WALK),
      parts: total,
      prompts: { sequential: total, atomicBatch: atomicApprovals(d, parts, gas) },
      gas: { perPart: split.parts.map((p) => p.gas), schedule: gas.model.schedule },
    },
    basis,
  };
}
