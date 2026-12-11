// SPDX-License-Identifier: MIT
// The typed form (PM ruling B, 2026-12-11; contracts docs/design/display-name.md "The typed form"): a word is stored
// folded ("école" for "École"). When what the person typed differs from the stored word, the planner that takes the
// word also writes the typed form as the label of the language `und` on the WORD's page, in the same save, through the
// label path (a text/1 record, published when the chain lacks it, then the PROPERTY bind; EfsTopics.label's actions).
// Never on the paths that use the word: displayName reads a path's last word's page. The form kept is what was typed,
// its ends trimmed of white space (as the fold trims: "  Todo " keeps "Todo"). Only when it differs from the word,
// only when it is a text the chain admits, and only when the writer's own `und` label there is not that text already
// (read at the plan's block, never guessed): no needless rewrite. A path that holds one word twice, typed two ways,
// writes the last occurrence's form (the one displayName shows for this path). The writer's own form only: the typed
// form is per author (display-name.md, row h9).
import type { PartUnit } from "../actions/journal.js";
import type { BindRow, PlannedAction } from "../actions/split.js";
import { ACTION, type EffectView } from "../actions/types.js";
import { type CallRequest, callsAt } from "../chain/basis.js";
import type { Basis, Session, Step } from "../chain/pool.js";
import { reason } from "../core/errors.js";
import { type Hex, lower, type PrincipalId } from "../core/hex.js";
import type { Ctx } from "../files/bytes.js";
import {
  consistentSnapshot,
  decodeHeadSnapshots,
  guardHead,
  type HeadRead,
  headSnapshotsCall,
  type Snapshot,
  snapshotChunk,
  writtenTerm,
} from "../files/guardheads.js";
import { ledgerViewsAbi } from "../generated/abis.js";
import { PURPOSES } from "../generated/constants.js";
import { positionKey } from "../protocol/keys.js";
import {
  chainStatus,
  headConsistent,
  headState,
  headsAtServed,
  neverBoundHead,
} from "../protocol/status.js";
import { badReply, callOf, decoded, READ_IDS } from "./plan.js";
import {
  checkText,
  labelKey,
  propertyAction,
  type TopicTypes,
  textRecordAction,
  textRecordId,
  wordPageId,
} from "./topics.js";

/** The language a typed form is stored under (BCP 47 "undetermined"). */
export const TYPED_LANG = "und";

/** White_Space at either end of a typed form (the fold's white-space step trims the same). */
const OUTER_SPACE = /^\p{White_Space}+|\p{White_Space}+$/gu;

/** @internal One word whose typed form differs from it: where its `und` label goes, and the text record it states. */
export interface TypedLabel {
  word: string;
  typed: string;
  page: Hex;
  record: Hex;
  position: Hex;
}

/**
 * What a plan does about a typed form, for the person to read: the word, what was typed, the word's page and the
 * text record. `write: false`: your `und` label there is this text already, so nothing is written.
 */
export interface TypedLabelReview {
  word: string;
  typed: string;
  page: Hex;
  record: Hex;
  write: boolean;
}

/**
 * @internal The typed forms a save keeps: each word whose typed form differs from it and is a text the chain admits,
 * one per word page (a word typed twice in one path: its last form).
 */
export function typedLabelsOf(
  t: TopicTypes,
  words: readonly string[],
  typed: readonly string[],
): TypedLabel[] {
  const byPage = new Map<string, TypedLabel>();
  for (const [i, word] of words.entries()) {
    // The typed form without the white space at its ends (the fold trims it too: "  Todo " keeps "Todo").
    const form = typed[i]?.replace(OUTER_SPACE, "");
    if (form === undefined || form === word || !checkText(form).ok) continue;
    const page = lower(wordPageId(t, word));
    byPage.delete(page); // the last occurrence's form, in its own place in the order
    byPage.set(page, {
      word,
      typed: form,
      page,
      record: lower(textRecordId(t, form)),
      position: lower(positionKey(PURPOSES.property, page, labelKey(TYPED_LANG))),
    });
  }
  return [...byPage.values()];
}

/** @internal The read typedLabelActions decides from: the writer's head at each `und` position, the text records. */
export interface TypedLabelSeen {
  heads: HeadRead[];
  present: Set<string>;
  snapshots: (Snapshot | undefined)[];
}

/**
 * @internal The writer's own `und` head at each word page (LedgerViews.headsAt, with its revision), whether each text
 * record exists, and with a guard each head's snapshot: one batch at the plan's block.
 */
export async function readTypedLabels(
  s: Session,
  basis: Basis,
  ctx: Ctx,
  me: PrincipalId,
  labels: readonly TypedLabel[],
  guarded: boolean,
): Promise<Step<TypedLabelSeen>> {
  if (labels.length === 0)
    return { ok: true, value: { heads: [], present: new Set(), snapshots: [] } };
  const d = ctx.efs.deployment;
  const calls: CallRequest[] = [];
  const records = [...new Set(labels.map((l) => l.record))] as Hex[];
  const chunks: { at: number; ids: Hex[] }[] = [];
  for (let k = 0; k < records.length; k += READ_IDS) {
    const ids = records.slice(k, k + READ_IDS);
    chunks.push({
      at: calls.push(callOf(d.readers.ledgerViews, ledgerViewsAbi, "records", [d.ledger, ids])) - 1,
      ids,
    });
  }
  const headIdx = labels.map(
    (l) =>
      calls.push(
        callOf(d.readers.ledgerViews, ledgerViewsAbi, "headsAt", [d.ledger, [me], l.position]),
      ) - 1,
  );
  const snapIdx: { at: number; from: number; count: number }[] = [];
  if (guarded)
    for (let k = 0, n = snapshotChunk(d, 1); k < labels.length; k += n) {
      const chunk = labels.slice(k, k + n).map((l) => l.position);
      snapIdx.push({
        at: calls.push(headSnapshotsCall(d, [me], chunk)) - 1,
        from: k,
        count: chunk.length,
      });
    }
  ctx.requests += calls.length;
  const outs = await callsAt(s, basis.blockHash, calls);
  const present = new Set<string>();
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
      if (cs === "PRESENT") present.add(c.ids[i] as string);
      else if (cs !== "ABSENT_PROVEN")
        return {
          ok: false,
          retryElsewhere: true,
          reason: reason("NOT_YET_DECIDABLE", "transient", `records answered ${cs}`),
        };
    }
  }
  type RawHead = {
    state: number;
    revision: bigint;
    admission: bigint;
    targetKind: number;
    target: Hex;
  };
  const heads: HeadRead[] = [];
  for (const k of headIdx) {
    const h = decoded<[number, unknown, number, readonly RawHead[]]>(
      ledgerViewsAbi,
      "headsAt",
      outs[k],
    );
    if (!h.ok) return h;
    if (!headsAtServed(h.value[0])) return badReply(`headsAt (status ${h.value[0]})`);
    const mine = h.value[3][0];
    if (!mine || h.value[3].length !== 1) return badReply("headsAt (your head)");
    if (!headConsistent(mine.state, mine.revision))
      return badReply("headsAt (a state its revision contradicts)");
    heads.push({
      state: Number(mine.state),
      revision: BigInt(mine.revision),
      admission: BigInt(mine.admission),
      targetKind: Number(mine.targetKind),
      target: lower(mine.target),
    });
  }
  const snapshots: (Snapshot | undefined)[] = labels.map(() => undefined);
  for (const c of snapIdx) {
    const sn = decodeHeadSnapshots(outs[c.at], c.count);
    if (!sn.ok) return sn;
    for (let j = 0; j < c.count; j++) {
      const i = c.from + j;
      const v = consistentSnapshot(
        heads[i] as HeadRead,
        PURPOSES.property,
        labelKey(TYPED_LANG),
        sn.value.snapshots[j] as Hex,
        sn.value.targets[j] as Hex,
      );
      if (!v.ok) return v;
      snapshots[i] = v.value;
    }
  }
  return { ok: true, value: { heads, present, snapshots } };
}

/**
 * @internal The actions that keep the typed forms: for each word whose `und` label by the writer is not its typed form
 * already, the text record (when the chain lacks it and no earlier action of this save publishes it) and the PROPERTY
 * bind, kept in one publication (`group`, from `firstGroup` on). `skip`: positions the save already writes (a label
 * the caller asked for at a word's `und`): the caller's own text wins. Each bind is priced by its row from the head,
 * and guarded when the plan is.
 */
export function typedLabelActions(
  t: TopicTypes,
  me: PrincipalId,
  labels: readonly TypedLabel[],
  seen: TypedLabelSeen,
  o: {
    firstGroup: number;
    skip?: ReadonlySet<string>;
    published?: ReadonlySet<string>;
    guarded: boolean;
  },
): { actions: PlannedAction[]; review: TypedLabelReview[]; records: number } {
  const actions: PlannedAction[] = [];
  const review: TypedLabelReview[] = [];
  const published = new Set(o.published ?? []);
  let records = 0;
  let group = o.firstGroup;
  for (const [i, l] of labels.entries()) {
    if (o.skip?.has(l.position)) continue;
    const head = seen.heads[i] as HeadRead;
    const state = headState(head.state);
    const write = !(state === "BOUND" && lower(head.target) === l.record);
    review.push({ word: l.word, typed: l.typed, page: l.page, record: l.record, write });
    if (!write) continue;
    const g = group++;
    if (!seen.present.has(l.record) && !published.has(l.record)) {
      const a = textRecordAction(t, l.typed);
      actions.push({ action: a.action, body: a.body, shape: "text/1", group: g });
      published.add(l.record);
      records++;
    }
    const first = state === "UNSET";
    const row: BindRow = first
      ? "bindPropertyFresh"
      : state === "BOUND"
        ? "bindPropertyRebind"
        : neverBoundHead(head)
          ? "bindPropertyAfterNo"
          : "restoreProperty";
    const bind = propertyAction(l.page, labelKey(TYPED_LANG), l.record, head.revision);
    const snap = seen.snapshots[i];
    actions.push({
      action: bind,
      body: "0x",
      firstStatement: first,
      bindRow: row,
      group: g,
      ...(o.guarded && snap
        ? { guard: [guardHead(me, l.position, snap, writtenTerm(bind.kind, head))] }
        : {}),
    });
  }
  return { actions, review, records };
}

/**
 * The effect code of a typed form a save keeps (args: `subject` the word's page, `word`, `record` the text). It rides
 * with the save's own statements: sequenceEffect leaves it out of the save's kind, as it does a registration.
 */
export const TYPED_EFFECT = "tags.typed";

/** @internal The effect a part shows for a typed form it keeps. */
export const typedLabelEffect = (
  a: PlannedAction,
  byPage: ReadonlyMap<string, TypedLabelReview>,
  part: number,
  parts: number,
): EffectView => {
  const r = byPage.get(lower(a.action.subject));
  return {
    code: TYPED_EFFECT,
    args: {
      subject: lower(a.action.subject),
      word: r?.word ?? "",
      record: lower(a.action.target),
      part: String(part),
      parts: String(parts),
      stage: "finish",
    },
    text: `Keep "${r?.typed ?? ""}" as typed: the und label of the word ${r?.word ?? lower(a.action.subject)}`,
  };
};

/**
 * @internal A part's typed-form actions as journal units and effects: each typed form (its text record, when this
 * save publishes it, and its bind) is one unit, shown by its bind's effect.
 */
export function typedPartUnits(
  actions: readonly PlannedAction[],
  typedSet: ReadonlySet<PlannedAction>,
  byPage: ReadonlyMap<string, TypedLabelReview>,
  part: number,
  parts: number,
): { effects: EffectView[]; units: PartUnit[] } {
  const effects: EffectView[] = [];
  const units: PartUnit[] = [];
  let run = 0;
  for (const a of actions) {
    if (!typedSet.has(a)) continue;
    run++;
    if (a.action.kind === ACTION.PUBLISH) continue;
    const effect = typedLabelEffect(a, byPage, part, parts);
    effects.push(effect);
    units.push({ actions: run, effect });
    run = 0;
  }
  return { effects, units };
}
