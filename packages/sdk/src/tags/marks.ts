// SPDX-License-Identifier: MIT
// Folder marks, the writers (contracts docs/design/folder-marks.md §3, §4, §7.1, §7.3, §7.4, §7.6, §8; cb35766):
//   planNewFolder: register the path's missing records, mark the folder in its parent with bit 0 (made on purpose;
//     other bits carried over from a yes found there), and walk the levels above it (§7.2): each level never set or
//     released gets a mark of number 0, a yes gets nothing, and the author's own "not this" gets nothing and is
//     reported. Marks go top down, the folder's own last (§7.2 step 6). It is also "show this folder here".
//   planFolderMark, act:
//     "unmark" (§7.4 Unpin): s = the strength with bit 0 cleared; if the author has data inside or s is not 0, a
//       change of number to s; else a RELEASE. (The cascade from the parent that follows a RELEASE is the next slice:
//       the review says `cascade: "not run"`.)
//     "notThis" (§7.6 Hide): UNBIND strength 0, number −1. It may be said of a folder the author never marked.
//     "unhide": a RELEASE of the author's own "not this".
// Every head is the author's own, read raw at the latest block (LedgerViews.headsAt, with its revision): never through
// a Lens reader, which gives no revision for a released head (a BIND from it fails E_CAS). A head state this SDK does
// not know stops the plan. Each statement is priced by the row the contracts' vectors name (`pricing`), from the head.
import type { DiscardAdvisory, PlannerWriter } from "../actions/advisory.js";
import { journalScope } from "../actions/journal.js";
import type { SequencePartInput } from "../actions/sequence.js";
import {
  atomicApprovals,
  batchGasOf,
  type PlannedAction,
  splitPublications,
} from "../actions/split.js";
import type { ActionData, EffectView } from "../actions/types.js";
import { type CallRequest, callsAt } from "../chain/basis.js";
import { type Basis, onEndpoint, type Session } from "../chain/pool.js";
import type { Efs } from "../client.js";
import { EfsFault, misuse, type Reason, type RevertInfo, reason } from "../core/errors.js";
import { type Hex, lower, type PrincipalId } from "../core/hex.js";
import { type Ctx, EMPTY_BASIS } from "../files/bytes.js";
import {
  consistentSnapshot,
  decodeHeadSnapshots,
  guardHead,
  guardingOf,
  headSnapshotsCall,
  partGuardOf,
  readTerm,
  type Snapshot,
  writtenTerm,
} from "../files/guardheads.js";
import { checkedGasSetup } from "../files/plan.js";
import { ledgerAbi, ledgerViewsAbi, topicLookupReaderAbi } from "../generated/abis.js";
import { ACTION, PURPOSES } from "../generated/constants.js";
import { foldLoaded, foldReady } from "../names/fold.js";
import { nameLanguage } from "../names/languages.js";
import { trimFoldWhiteSpace } from "../names/segment.js";
import { positionKey } from "../protocol/keys.js";
import { chainStatus, headConsistent, headState, headsAtServed } from "../protocol/status.js";
import { checkedView, type NameView, type ShownInView, shownInView } from "./in-view.js";
import {
  type FolderMarkReview,
  markAction,
  markKindConsistent,
  markRow,
  notThisAction,
  unmarkAction,
  walkLevel,
} from "./mark-walk.js";
import {
  badReply,
  callOf,
  decoded,
  foldedBy,
  placeFold,
  placeOf,
  READ_IDS,
  type TagPlanOpts,
} from "./plan.js";
import { PINNED_BIT, ROOT_PLACE, SUBFOLDER, TAGS_ARE_DATA_INSIDE } from "./subfolders.js";
import {
  checkText,
  pathRecordAction,
  type TopicId,
  topicTypesOf,
  wordPageAction,
  wordPageId,
} from "./topics.js";
import {
  labelFor,
  langOf,
  readTypedLabels,
  sameText,
  type TypedLabel,
  type TypedLabelSeen,
  typedLabelActions,
  typedPartUnits,
} from "./typedlabels.js";

export {
  type FolderMarkReview,
  markAction,
  markRow,
  notThisAction,
  unmarkAction,
  walkLevel,
} from "./mark-walk.js";

export interface FolderInput {
  /** The folder's path, one word or more (a top-level folder's parent is the root). */
  path: readonly string[];
}
export interface NewFolderInput extends FolderInput {
  /**
   * What to call it: the name as the person typed it ("My Awesome Folder!!!", with `path` ending in the word it got:
   * folderWord). Without it, the last word as typed. It becomes your label on exactly this folder when it differs from
   * the word, and never a label on the word itself, which every folder of that word shares.
   */
  name?: string;
  /** The person's locale or locales (`navigator.languages`): the label's language is nameLanguage's. Default `en`. */
  locale?: string | readonly string[];
}
export interface NewFolderPlanOpts extends TagPlanOpts {
  /** Say in the review whether this view will show the name (`review.label.inView`). It costs one more read. */
  view?: NameView;
}
export type FolderAct = "unmark" | "notThis" | "unhide";

/** A new folder's name, as the review shows it. `write: false`: your label there is this text already. */
export interface FolderLabelReview {
  text: string;
  lang: string;
  /** The text record the label states. */
  record: Hex;
  write: boolean;
  /** A rewrite: the text record your label there is bound to now, which this save replaces. */
  replaces?: Hex;
  /** With `opts.view`: whether that view shows this name once it is saved, and what it shows instead. */
  inView?: ShownInView;
}

export interface FolderReview {
  kind: "efs.folderReview";
  author: PrincipalId;
  act: "newFolder" | FolderAct;
  /** The folder: its words as stored, and (`typed`) what was typed, one per word, when a word differs. */
  folder: { words: readonly string[]; id: TopicId; typed?: readonly string[] };
  parent: { words: readonly string[]; id: Hex };
  /** The topics this save registers (each missing prefix, root first). */
  newTopics: readonly { words: readonly string[]; id: TopicId }[];
  /** Records the save publishes: the registration, and the name's new text record (label). */
  records: number;
  /** Every mark statement, in publication order: the walk's (top down), then the folder's own. */
  marks: readonly FolderMarkReview[];
  /** Levels above the folder the walk left alone because the author says "not this" there: only they may unhide. */
  hiddenAbove: readonly { words: readonly string[]; id: TopicId }[];
  /**
   * Levels this plan read and relied on without writing them (a level above already marked, a level above the author
   * hides, the folder already pinned), when the writer's plans are not guarded: the chain does not check them at
   * admission, so a change there between the read and the send goes unnoticed. Empty when guarded: each such head
   * then rides the save's read-set guard, and a change refuses the publication.
   */
  unguarded: readonly { words: readonly string[]; id: TopicId }[];
  /** newFolder: the folder's name, your label on exactly this folder. Absent when it is the word itself. */
  label?: FolderLabelReview;
  /**
   * unmark: whether the author had data inside, from counts PRESENT and COMPLETE (null: unknown, read as data). A
   * RELEASE also says `cascade: "not run"`: the walk's marks of the levels above, now perhaps empty, stay.
   */
  dataInside?: boolean | null;
  cascade?: "not run";
  /**
   * newFolder: what the save does to the folder's own place in its parent, for the reader. NEW_FOLDER: its path is
   * registered by this save (public and permanent, owned by nobody) and pinned. PINNED: registered, not marked by the
   * author (never, or released), now pinned. WALK_MARK_PINNED: the author's walk mark gains bit 0 (a number change).
   * SHOWN_AGAIN: the author's own "not this" is replaced by a pin. ALREADY_PINNED: no mark at the folder; the
   * walk above writes (a level the author had released), or the folder's name.
   */
  outcome?: "NEW_FOLDER" | "PINNED" | "WALK_MARK_PINNED" | "SHOWN_AGAIN" | "ALREADY_PINNED";
  /**
   * unmark: what Unpin does to the folder in the author's own view. KEPT_DATA_INSIDE: it stays shown, as a walk mark,
   * because the author has data in it (DATA_UNKNOWN: a count could not be read, so it is treated as data).
   * KEPT_OTHER_BITS: it stays, because the mark's number keeps other bits. RELEASED: the author says nothing there any
   * more, so it stops showing for them unless another Lens author marks it.
   */
  unpin?: "KEPT_DATA_INSIDE" | "KEPT_DATA_UNKNOWN" | "KEPT_OTHER_BITS" | "RELEASED";
  parts: number;
  prompts: { sequential: number; atomicBatch: number };
  gas: { perPart: readonly number[]; schedule: string };
}
export type FolderPlanResult =
  | {
      kind: "efs.folderPlan";
      status: "PLANNED";
      parts: SequencePartInput[];
      review: FolderReview;
      basis: Basis;
      /**
       * This journal's discarded-attempt advisory for the writer's account, read last (writer.discardAdvisory): outside
       * the parts, which no advisory changes. Show its line above the save while `active` is not empty, and hand it to
       * runSequence as `reviewedAdvisory`.
       */
      advisory: DiscardAdvisory;
    }
  | {
      kind: "efs.folderPlan";
      status: "REFUSED";
      /** UNCHANGED: nothing to write. NOT_STATED: unmark with no yes of yours, unhide with no "not this" of yours. */
      code: "UNCHANGED" | "NOT_STATED";
      /** newFolder: the levels above the author hides (§7.2 rule 4), so the caller can say why the folder doesn't show. */
      hiddenAbove?: readonly { words: readonly string[]; id: TopicId }[];
      basis: Basis;
    }
  | { kind: "efs.folderPlan"; status: "TOO_LARGE"; reason: Reason }
  | { kind: "efs.folderPlan"; status: "UNKNOWN"; reason: Reason; basis?: Basis };

type Writer = PlannerWriter;
type Head = {
  state: number;
  revision: bigint;
  admission: bigint;
  strength: number;
  target: Hex;
  targetKind: number;
};

/** New folder (also "show this folder here"): register, mark with bit 0, walk the levels above. */
export const planNewFolder = (
  efs: Efs,
  writer: Writer,
  input: NewFolderInput,
  o: NewFolderPlanOpts = {},
): Promise<FolderPlanResult> => plan(efs, writer, input?.path, "newFolder", o, input);
/** Unmark (unpin), "not this" (hide) or unhide one folder in its parent. */
export const planFolderMark = async (
  efs: Efs,
  writer: Writer,
  input: FolderInput & { act: FolderAct },
  o: TagPlanOpts = {},
): Promise<FolderPlanResult> => {
  if (!["unmark", "notThis", "unhide"].includes(input?.act))
    throw misuse('act is "unmark", "notThis" or "unhide" (a new folder or a mark: planNewFolder)');
  return plan(efs, writer, input.path, input.act, o);
};

/**
 * The label a new folder gets: its name in the person's language, on the folder's own place. None when the name is the
 * word (as typedLabelsOf compares them). A name given (`name`) that the chain admits as no text is MISUSE; the last
 * word as typed, when it is no text, is no name.
 */
function labelOfFolder(
  t: ReturnType<typeof topicTypesOf>,
  input: NewFolderInput,
  words: readonly string[],
  typed: readonly string[],
  place: Hex,
  o: TagPlanOpts,
): TypedLabel | undefined {
  const word = words.at(-1) as string;
  const given = input.name;
  if (given !== undefined && typeof given !== "string") throw misuse("a folder's name is a string");
  if (given === undefined && o.keepTyped === false) return undefined;
  const name = trimFoldWhiteSpace(given ?? (typed.at(-1) as string));
  if (sameText(name, word, o.keepTyped === true)) return undefined;
  const c = checkText(name);
  if (!c.ok) {
    if (given === undefined) return undefined;
    throw misuse(`not a name the chain admits (code ${c.code}: ${c.rule})`, {
      code: c.code,
      rule: c.rule,
    });
  }
  return labelFor(t, place, nameLanguage(input.locale), word, name);
}

const nameEffect = (
  l: TypedLabel,
  words: readonly string[],
  part: number,
  parts: number,
): EffectView => ({
  code: "folders.name",
  args: {
    folder: l.page,
    lang: langOf(l),
    record: l.record,
    part: String(part),
    parts: String(parts),
    stage: "finish",
  },
  text: `Name /${words.join("/")} "${l.typed}" (${langOf(l)})`,
});

async function plan(
  efs: Efs,
  writer: Writer,
  path: readonly string[] | undefined,
  act: FolderReview["act"],
  o: NewFolderPlanOpts,
  called?: NewFolderInput,
): Promise<FolderPlanResult> {
  const d = efs.deployment;
  const t = topicTypesOf(d);
  const lookup = d.readers.topicLookup;
  if (!lookup)
    throw misuse("this deployment names no topic lookup reader (it predates the tag release)");
  if (!Array.isArray(path)) throw misuse("a folder's path is a list of words");
  const me = lower(writer.principal) as PrincipalId;
  const adds = act === "newFolder" || act === "notThis";
  {
    const ready = foldReady(placeFold(o.fold, adds), path, foldedBy(o.fold, adds, path));
    const why = ready ? await foldLoaded(ready) : null;
    if (why) return { kind: "efs.folderPlan", status: "UNKNOWN", reason: why };
  }
  const { words, typed, ids } = placeOf(t, path, o.fold, adds);
  const label = called && labelOfFolder(t, called, words, typed, ids.at(-1) as Hex, o);
  const labels = label ? [label] : [];
  const view = label && checkedView(efs, o.view);
  // Level k: the folder of the first k + 1 words in its parent (the root for k = 0).
  const levels = ids.map((id, k) => ({
    parent: k === 0 ? lower(ROOT_PLACE) : lower(ids[k - 1] as Hex),
    child: lower(id) as TopicId,
    words: words.slice(0, k + 1),
  }));
  const X = levels.length - 1;
  // The levels whose heads this plan reads: the folder's own, and for a new folder every level above.
  const read = act === "newFolder" ? levels.map((_, k) => k) : [X];
  const positions = levels.map((l) => lower(positionKey(SUBFOLDER, l.parent, l.child)));
  const pageIds = words.map((w) => lower(wordPageId(t, w)) as Hex);

  const pin = await efs.at("latest", o);
  if (pin.status !== "VERIFIED")
    return {
      kind: "efs.folderPlan",
      status: "UNKNOWN",
      reason: pin.status === "UNKNOWN" ? pin.reason : reason("NOT_VERIFIED_DEPLOYMENT", "never"),
    };
  const basis = pin.basis;
  // Whether this writer guards: the Realm's capabilities as the chain gave them at this pin (never the document's).
  const guard = guardingOf(writer, pin.live);
  if (!guard.ok) return { kind: "efs.folderPlan", status: "UNKNOWN", reason: guard.reason };
  const ctx: Ctx = { efs, requests: 0 };
  type Seen = {
    present: Set<string>;
    heads: Map<number, Head>;
    snapshots: Map<number, Snapshot>;
    live: (bigint | null)[];
    nonce: bigint | undefined;
    labelSeen: TypedLabelSeen;
  };
  const r = await onEndpoint<Seen>(
    efs._internal.pool,
    async (s: Session) => {
      const calls: CallRequest[] = [];
      const recordIds = adds ? [...new Set([...pageIds, ...ids.map((x) => lower(x) as Hex)])] : [];
      const chunks: { at: number; ids: Hex[] }[] = [];
      for (let k = 0; k < recordIds.length; k += READ_IDS) {
        const chunk = recordIds.slice(k, k + READ_IDS);
        chunks.push({
          at:
            calls.push(
              callOf(d.readers.ledgerViews, ledgerViewsAbi, "records", [d.ledger, chunk]),
            ) - 1,
          ids: chunk,
        });
      }
      const headIdx = read.map(
        (k) =>
          calls.push(
            callOf(d.readers.ledgerViews, ledgerViewsAbi, "headsAt", [
              d.ledger,
              [me],
              positions[k],
            ]),
          ) - 1,
      );
      const snapIdx = guard.on
        ? read.map((k) => calls.push(headSnapshotsCall(d, [me], [positions[k] as Hex])) - 1)
        : [];
      // unmark: the author's own live data in the folder (§7.1), one count a list.
      const purposes = [PURPOSES.folder, PURPOSES.tag, SUBFOLDER];
      const countIdx =
        act === "unmark"
          ? purposes.map(
              (p) =>
                calls.push(
                  callOf(lookup, topicLookupReaderAbi, "entryCount", [
                    me,
                    p,
                    levels[X]?.child,
                    false,
                    EMPTY_BASIS,
                  ]),
                ) - 1,
            )
          : [];
      // A new entry need not touch the mark. Bind a release to the author's nonce at the counts' exact pin.
      const nonceIdx =
        act === "unmark" ? calls.push(callOf(d.ledger, ledgerAbi, "nonceOf", [me])) - 1 : undefined;
      ctx.requests += calls.length;
      const outs = await callsAt(s, basis, calls);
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
      const heads = new Map<number, Head>();
      for (const [j, k] of read.entries()) {
        const h = decoded<[number, unknown, number, readonly Head[]]>(
          ledgerViewsAbi,
          "headsAt",
          outs[headIdx[j] as number],
        );
        if (!h.ok) return h;
        if (!headsAtServed(h.value[0])) return badReply(`headsAt (status ${h.value[0]})`);
        const mine = h.value[3][0];
        if (!mine || h.value[3].length !== 1) return badReply("headsAt (your head)");
        if (!headConsistent(mine.state, mine.revision))
          return badReply("headsAt (a state its revision contradicts)");
        // A state above 3 is unknown to the spec (§7.1): write nothing.
        if (headState(Number(mine.state)) === "UNRECOGNIZED")
          return {
            ok: false,
            retryElsewhere: false,
            reason: reason(
              "NOT_YET_DECIDABLE",
              "never",
              `a mark head in a state this SDK does not know (${mine.state})`,
            ),
          };
        if (!markKindConsistent(mine, levels[k]?.child as Hex))
          return badReply("headsAt (mark child is not a record)");
        heads.set(k, {
          state: Number(mine.state),
          revision: BigInt(mine.revision),
          admission: BigInt(mine.admission),
          strength: Number(mine.strength),
          target: lower(mine.target),
          targetKind: Number(mine.targetKind),
        });
      }
      const snapshots = new Map<number, Snapshot>();
      for (const [j, k] of read.entries()) {
        if (!guard.on) break;
        const sn = decodeHeadSnapshots(outs[snapIdx[j] as number], 1);
        if (!sn.ok) return sn;
        const v = consistentSnapshot(
          heads.get(k) as Head,
          SUBFOLDER,
          levels[k]?.child as Hex,
          sn.value.snapshots[0] as Hex,
          sn.value.targets[0] as Hex,
        );
        if (!v.ok) return v;
        snapshots.set(k, v.value);
      }
      // A count that is not PRESENT and COMPLETE is unknown (null), never zero: unknown is read as data.
      const live: (bigint | null)[] = [];
      for (const k of countIdx) {
        const c = decoded<[{ status: number }, number, bigint, bigint]>(
          topicLookupReaderAbi,
          "entryCount",
          outs[k],
        );
        if (!c.ok) return c;
        const [q, cov, count, n] = c.value;
        const st = chainStatus(Number(q.status));
        if (st === "PRESENT" && BigInt(n) > BigInt(count))
          return badReply("entryCount (more live entries than entries)");
        live.push(st === "PRESENT" && Number(cov) === 3 ? BigInt(n) : null);
      }
      let nonce: bigint | undefined;
      if (nonceIdx !== undefined) {
        const n = decoded<[bigint, bigint]>(ledgerAbi, "nonceOf", outs[nonceIdx]);
        if (!n.ok) return n;
        nonce = n.value[0];
      }
      // The writer's own label at the folder, at the same block.
      const labelSeen = await readTypedLabels(s, basis, ctx, me, labels, guard.on);
      if (!labelSeen.ok) return labelSeen;
      return {
        ok: true,
        value: { present, heads, snapshots, live, nonce, labelSeen: labelSeen.value },
      };
    },
    o,
  );
  if (!r.ok) return { kind: "efs.folderPlan", status: "UNKNOWN", reason: r.reason, basis };
  const seen = r.value;
  const hiddenAbove: { words: readonly string[]; id: TopicId }[] = [];
  const refused = (code: "UNCHANGED" | "NOT_STATED"): FolderPlanResult => ({
    kind: "efs.folderPlan",
    status: "REFUSED",
    code,
    ...(act === "newFolder" ? { hiddenAbove } : {}),
    basis,
  });
  // A yes is the author's mark of this child only when it points at the child's record (§5.2: the reader hides any
  // other yes). One that doesn't is not a mark: the writer binds it again, at its own revision (PM ruling, 2026-12-10).
  const marks = (k: number): boolean =>
    walkLevel(seen.heads.get(k) as Head, levels[k]?.child as Hex) === "shown";

  // ---- the statements
  const statements: { k: number; action: ActionData; after: number | null }[] = [];
  // Levels the plan decides on without writing: each is guarded (a read term), or named in `unguarded`.
  const relied: number[] = [];
  const h = seen.heads.get(X) as Head;
  const st = headState(h.state);
  let dataInside: boolean | null | undefined;
  if (act === "newFolder") {
    // The walk above the folder (§7.2), top down: never set, released, or a yes that is not a mark of this child → a
    // mark of 0; a mark → nothing; the author's own "not this" → nothing, reported. Both are relied on.
    for (let k = 0; k < X; k++) {
      const a = seen.heads.get(k) as Head;
      const step = walkLevel(a, levels[k]?.child as Hex);
      if (step === "hidden") {
        hiddenAbove.push({ words: levels[k]?.words as string[], id: levels[k]?.child as TopicId });
        relied.push(k);
      } else if (step === "shown") relied.push(k);
      else
        statements.push({
          k,
          action: markAction(levels[k]?.parent as Hex, levels[k]?.child as Hex, a.revision, 0),
          after: 0,
        });
    }
    // The folder's own mark with bit 0 set; a yes's other bits are carried over (§3), a yes that is not a mark too.
    const strength = st === "BOUND" ? h.strength | PINNED_BIT : PINNED_BIT;
    if (marks(X) && h.strength === strength) relied.push(X);
    else
      statements.push({
        k: X,
        action: markAction(levels[X]?.parent as Hex, levels[X]?.child as Hex, h.revision, strength),
        after: strength,
      });
  } else if (act === "unmark") {
    if (!marks(X)) return refused("NOT_STATED");
    const [entries, tags, folders] = seen.live;
    dataInside =
      entries === null || tags === null || folders === null
        ? null
        : (entries as bigint) +
            (folders as bigint) +
            (TAGS_ARE_DATA_INSIDE ? (tags as bigint) : 0n) >
          0n;
    const s = h.strength & ~PINNED_BIT;
    if (dataInside !== false || s !== 0) {
      if (s === h.strength) return refused("UNCHANGED");
      statements.push({
        k: X,
        action: markAction(levels[X]?.parent as Hex, levels[X]?.child as Hex, h.revision, s),
        after: s,
      });
    } else
      statements.push({
        k: X,
        action: unmarkAction(levels[X]?.parent as Hex, levels[X]?.child as Hex, h.revision),
        after: null,
      });
  } else if (act === "notThis") {
    if (st === "MASKED") return refused("UNCHANGED");
    statements.push({
      k: X,
      action: notThisAction(levels[X]?.parent as Hex, levels[X]?.child as Hex, h.revision),
      after: -1,
    });
  } else {
    if (st !== "MASKED") return refused("NOT_STATED");
    statements.push({
      k: X,
      action: unmarkAction(levels[X]?.parent as Hex, levels[X]?.child as Hex, h.revision),
      after: null,
    });
  }
  // The folder's name, after the marks: its text record (when new) and its bind, in one publication. A folder that is
  // there already is still given its new name.
  const kept = typedLabelActions(t, me, labels, seen.labelSeen, {
    firstGroup: 1,
    guarded: guard.on,
  });
  if (statements.length === 0 && kept.actions.length === 0) return refused("UNCHANGED");

  // ---- registration (a new folder, or a "not this" of a path not yet registered): pages, then path records
  const registration: PlannedAction[] = [];
  const newTopics: { words: readonly string[]; id: TopicId }[] = [];
  if (adds) {
    const pages = new Set<string>();
    for (const k of levels.keys()) {
      const page = pageIds[k] as Hex;
      if (!seen.present.has(page) && !pages.has(page)) {
        pages.add(page);
        const a = wordPageAction(t, words[k] as string);
        registration.push({ action: a.action, body: a.body, shape: "topic-word/1" });
      }
    }
    for (const [k, l] of levels.entries()) {
      if (k > 0 && !seen.present.has(l.child)) {
        const a = pathRecordAction(t, l.parent, words[k] as string);
        registration.push({ action: a.action, body: a.body, shape: "topic/1" });
      }
      if (!seen.present.has(l.child)) newTopics.push({ words: l.words, id: l.child });
    }
  }
  const plannedStatements: PlannedAction[] = statements.map((x) => {
    const head = seen.heads.get(x.k) as Head;
    const { row, first } = markRow(x.action.kind, head, {
      atRoot: (levels[x.k]?.parent as string) === ROOT_PLACE,
    });
    const snap = seen.snapshots.get(x.k);
    if (guard.on && !snap)
      throw new EfsFault("INVARIANT", "a head this plan writes was not read for its guard");
    return {
      action: x.action,
      body: "0x",
      bindRow: row,
      firstStatement: first,
      ...(snap
        ? {
            guard: [guardHead(me, positions[x.k] as Hex, snap, writtenTerm(x.action.kind, head))],
          }
        : {}),
    };
  });
  // The heads relied on but not written ride the last statement's guard: the pin, or the walk's last mark when the
  // folder is already pinned. A change at any of them between this read and the send refuses that publication.
  const reliedGuard = guard.on
    ? relied.map((k) => {
        const snap = seen.snapshots.get(k);
        if (!snap)
          throw new EfsFault("INVARIANT", "a head this plan relies on was not read for its guard");
        return guardHead(me, positions[k] as Hex, snap, readTerm(seen.heads.get(k) as Head));
      })
    : [];
  const relying = (list: readonly PlannedAction[]): PlannedAction[] =>
    list.map((p, i) =>
      i === list.length - 1 && reliedGuard.length
        ? { ...p, guard: [...(p.guard ?? []), ...reliedGuard] }
        : p,
    );
  const planned = relying(plannedStatements);
  // only a name to write: its bind, the last action, is the save's last statement
  const naming = planned.length ? kept.actions : relying(kept.actions);
  const unguarded = guard.on
    ? []
    : relied.map((k) => ({ words: levels[k]?.words as string[], id: levels[k]?.child as TopicId }));

  // ---- parts: registration first, then the marks top down (the folder's own last)
  const g = await checkedGasSetup(efs, o);
  if (!g.ok) return { kind: "efs.folderPlan", status: "UNKNOWN", reason: g.reason, basis };
  const gas = g.gas;
  const namingSet = new Set(naming);
  const named = new Map(kept.review.map((x) => [x.page, x]));
  const split = splitPublications([...registration, ...planned, ...naming], {
    model: gas.model,
    limits: d.limits,
    txGasCap: gas.txGasCap,
    headroom: gas.headroom,
    ...(gas.blockGasLimit !== undefined ? { blockGasLimit: gas.blockGasLimit } : {}),
    typeNames: gas.typeNames,
    firstWrite: true,
  });
  if (!split.ok) return { kind: "efs.folderPlan", status: "TOO_LARGE", reason: split.reason };
  const maxParts = o.maxParts ?? 64;
  if (split.parts.length > maxParts)
    return {
      kind: "efs.folderPlan",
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
  const regSet = new Set(registration);
  const levelWords = new Map<string, readonly string[]>(levels.map((l) => [l.child, l.words]));
  const total = split.parts.length;
  const folder = levels[X] as (typeof levels)[number];
  const parentWords = words.slice(0, X);
  const parts = split.parts.map((part, k): SequencePartInput => {
    const stmts = part.actions.filter((a) => !regSet.has(a) && !namingSet.has(a));
    const nameUnits = typedPartUnits(part.actions, namingSet, named, k + 1, total, () =>
      nameEffect(label as TypedLabel, words, k + 1, total),
    );
    const effects: EffectView[] =
      stmts.length || nameUnits.effects.length
        ? [
            ...stmts.map(
              (a): EffectView => ({
                code: "folders.mark",
                args: {
                  walk: "explicit",
                  ...(a.action.kind === ACTION.RELEASE ? { act } : {}),
                  parent: a.action.subject,
                  child: a.action.role,
                  kind: String(a.action.kind),
                  part: String(k + 1),
                  parts: String(total),
                },
                text: `${act === "notThis" ? "Hide" : act === "unhide" ? "Unhide" : act === "unmark" ? "Unmark" : "Show"} /${(levelWords.get(lower(a.action.role)) ?? words).join("/")}`,
              }),
            ),
            ...nameUnits.effects,
          ]
        : [
            {
              code: "folders.register",
              args: { folder: folder.child, part: String(k + 1), parts: String(total) },
              text: `Register /${words.join("/")}`,
            },
          ];
    const heads = partGuardOf(part.actions);
    return {
      actions: part.actions.map((a) => a.action),
      bodies: part.actions.map((a) => a.body),
      effects,
      ...(act === "unmark" && statements[0]?.after === null && seen.nonce !== undefined
        ? { unpinAt: { scope: journalScope(d), principal: me, nonce: seen.nonce } }
        : {}),
      ...(o.deadlineSeconds !== undefined ? { deadlineSeconds: o.deadlineSeconds } : {}),
      ...(heads.length ? { guard: heads } : {}),
      ...batchGasOf(part),
    };
  });
  const before = (k: number): number | null => {
    const a = seen.heads.get(k) as Head;
    const s = headState(a.state);
    return s === "BOUND" ? a.strength : s === "MASKED" ? -1 - a.strength : null;
  };
  const outcome: FolderReview["outcome"] =
    act !== "newFolder"
      ? undefined
      : newTopics.some((x) => x.id === folder.child)
        ? "NEW_FOLDER"
        : st === "MASKED"
          ? "SHOWN_AGAIN"
          : marks(X)
            ? (h.strength & PINNED_BIT) === PINNED_BIT
              ? "ALREADY_PINNED"
              : "WALK_MARK_PINNED"
            : "PINNED";
  const unpin: FolderReview["unpin"] =
    act !== "unmark"
      ? undefined
      : statements[0]?.after === null
        ? "RELEASED"
        : dataInside === null
          ? "KEPT_DATA_UNKNOWN"
          : dataInside
            ? "KEPT_DATA_INSIDE"
            : "KEPT_OTHER_BITS";
  const kl = kept.review[0];
  const review: FolderReview = {
    kind: "efs.folderReview",
    author: me,
    act,
    folder: {
      words: folder.words,
      id: folder.child,
      ...(typed.some((x, i) => x !== words[i]) ? { typed } : {}),
    },
    parent: { words: parentWords, id: folder.parent },
    newTopics,
    records: registration.length + kept.records,
    marks: statements.map((x) => ({
      parent: { words: words.slice(0, x.k), id: levels[x.k]?.parent as Hex },
      child: { words: levels[x.k]?.words as string[], id: levels[x.k]?.child as TopicId },
      before: before(x.k),
      after: x.after,
      first: markRow(x.action.kind, seen.heads.get(x.k) as Head).first,
    })),
    hiddenAbove,
    unguarded,
    ...(label && kl
      ? {
          label: {
            text: label.typed,
            lang: langOf(label),
            record: label.record,
            write: kl.write,
            ...(kl.replaces ? { replaces: kl.replaces } : {}),
            ...(view
              ? {
                  inView: await shownInView(
                    efs,
                    basis,
                    { subject: label.page, home: false, lang: langOf(label), me },
                    view,
                    o,
                  ),
                }
              : {}),
          },
        }
      : {}),
    ...(dataInside !== undefined ? { dataInside } : {}),
    ...(act === "unmark" && statements[0]?.after === null ? { cascade: "not run" as const } : {}),
    ...(outcome ? { outcome } : {}),
    ...(unpin ? { unpin } : {}),
    parts: total,
    prompts: { sequential: total, atomicBatch: atomicApprovals(d, parts, gas) },
    gas: { perPart: split.parts.map((p) => p.gas), schedule: gas.model.schedule },
  };
  return {
    kind: "efs.folderPlan",
    status: "PLANNED",
    parts,
    review,
    basis,
    advisory: await writer.discardAdvisory(),
  };
}

/**
 * A folder save's part the ledger refused because a mark named a child place with no record yet (the kernel's
 * E_TARGET_MISSING, before any validator): `child` is the place, `leaf` the action's index in that publication. A
 * planner orders registrations before marks, so this means the registration part did not land (or a caller reordered
 * the parts): run the registration again, or plan the folder again. Null for any other refusal. Reads a Reason, a send
 * result or anything carrying a decoded `revert`.
 */
export function folderRefusal(
  x: unknown,
): { code: "CHILD_NOT_REGISTERED"; child: Hex; leaf: number } | null {
  const r =
    typeof x === "object" && x !== null
      ? ((x as { revert?: unknown }).revert as RevertInfo | undefined)
      : undefined;
  if (typeof r !== "object" || r === null) return null;
  if (r.error !== "E_TARGET_MISSING" || !Array.isArray(r.args) || r.args.length !== 2) return null;
  const [leaf, child] = r.args;
  if (typeof child !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(child)) return null;
  return { code: "CHILD_NOT_REGISTERED", child: lower(child as Hex), leaf: Number(leaf) };
}
