// SPDX-License-Identifier: MIT
// Topic statements (the tag release, contracts step 2): planProperty (any key on any subject: a place, a home, a
// file, a folder or a record, to a text, a record, a file or an address), planLabel ("this topic or home is called
// <text> in <lang>", the property label:<lang> to a text/1 record, through planProperty's core), planSame ("this
// topic is the same as that one") and planBroader ("this topic is narrower than that one"). Each reads, at one
// block, which word pages, path records and text record already exist and the writer's own head at the statement's
// position; then it plans. planSetting (PM 2026-12-09) shares the
// same core for a setting or a view at a place (a PROPERTY statement of a config key: publish, release or block):
//   - registration first (word pages, then path records, parent first, for both ends), so a first SAME or BROADER
//     finds both topics registered strictly before it (FilesFinalValidator codes 10 and 11; an earlier action of the
//     same publication counts);
//   - the text record when it is new, then the one statement, or with `remove: true` a RELEASE of your own;
//   - parts by the planning rule, each statement priced by its measured gas row (contracts 0fb4804: bindPropertyFresh,
//     bindSameFreshWord, restoreSame, releaseBroader, …); eth_estimateGas decides before each send.
import type { DiscardAdvisory, PlannerWriter } from "../actions/advisory.js";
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
import type { CallRequest } from "../chain/basis.js";
import { callsAt } from "../chain/basis.js";
import { type Basis, onEndpoint, type Session } from "../chain/pool.js";
import type { Efs } from "../client.js";
import { EfsFault, misuse, type Reason, reason } from "../core/errors.js";
import { type Hex, lower, type PrincipalId, type RecordId } from "../core/hex.js";
import type { Ctx, RevisionRef } from "../files/bytes.js";
import { decodeCreator, subjectInfoCall } from "../files/folders.js";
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
import { ledgerViewsAbi } from "../generated/abis.js";
import { FILES, PURPOSES } from "../generated/constants.js";
import { foldLoaded, foldReady } from "../names/fold.js";
import type { PlaceRef } from "../names/links.js";
import { positionKey } from "../protocol/keys.js";
import {
  chainStatus,
  headConsistent,
  headState,
  headsAtServed,
  neverBoundHead,
} from "../protocol/status.js";
import { COMMUNITY_KEY, LENS_LIST_KEY, MAINTAINER_KEY, placesUp, VIEW_KEY } from "./config.js";
import { checkedView, type NameView, type ShownInView, shownInView } from "./in-view.js";
import {
  decidedByKey,
  isSettingKeyId,
  keyText,
  type PropertyKeyInput,
  propertyKeyReady,
  type ResolvedPropertyKey,
  settingKeyId,
} from "./keyform.js";
import {
  badReply,
  callOf,
  decoded,
  foldedBy,
  placeFold,
  placeOf,
  READ_IDS,
  type TagPlace,
  type TagPlanOpts,
  type TagReview,
  type TagTarget,
  thingOf,
} from "./plan.js";
import {
  checkPlannedKey,
  type PropertySubject,
  type PropertyValue,
  subjectOf,
  type ThingSubject,
} from "./properties.js";
import {
  blockAction,
  broaderAction,
  checkText,
  labelKey,
  labelLang,
  pathRecordAction,
  propertyAction,
  releaseAction,
  sameAction,
  type TopicId,
  textRecordAction,
  textRecordId,
  topicTypesOf,
  wordPageAction,
  wordPageId,
} from "./topics.js";
import { foldTyped } from "./typed.js";
import {
  readTypedLabels,
  type TypedLabelReview,
  type TypedLabelSeen,
  typedLabelActions,
  typedLabelsOf,
  typedPartUnits,
} from "./typedlabels.js";

/**
 * A BCP 47 language tag, lowercased (the tag is case-insensitive; EfsTopics' own example is `pt-br`). The tag as typed
 * is checked first (ASCII letters, digits and `-` only), then only A-Z is lowered (labelLang, EfsTopics.labelKey's
 * fold): never the engine's lowercase, which maps U+212A (KELVIN SIGN) to "k" and would decide the key itself.
 */
export function langTag(lang: string): string {
  const raw = String(lang ?? "");
  if (!/^[A-Za-z]{2,8}(-[A-Za-z0-9]{1,8})*$/.test(raw))
    throw misuse(`not a BCP 47 language tag: ${JSON.stringify(lang)}`);
  return labelLang(raw);
}

export interface LabelInput {
  /** The topic (its words, registered as needed) or a home. */
  topic: TagPlace;
  /** A BCP 47 language tag (`en`, `pt-br`), lowercased before use. */
  lang: string;
  /** The display string (text/1 grammar: 1–255 bytes of UTF-8, no controls). Omit with `remove`. */
  text?: string;
  /** Take your label in this language back (RELEASE) instead. */
  remove?: boolean;
}
export interface LabelPlanOpts extends TagPlanOpts {
  /** Say in the review whether this view will show the label (`review.inView`). It costs one more read. */
  view?: NameView;
}
export interface SameInput {
  topic: readonly string[];
  other: readonly string[];
  remove?: boolean;
}
export interface BroaderInput {
  topic: readonly string[];
  broader: readonly string[];
  remove?: boolean;
}

/** The pointer being released. A record target is the claimed poll revision, not a verified ballot. */
type ReleasedPointer = { keyId: Hex; target: Hex; poll?: RevisionRef };

export interface TopicStatementReview {
  kind: "efs.topicStatementReview";
  author: PrincipalId;
  purpose: "label" | "same" | "broader";
  /** What the statement is about. */
  subject: TagReview["place"];
  /** label: the language (lowercased) and the text (absent with remove). */
  lang?: string;
  text?: string;
  /** label, with `opts.view`: whether that view shows the label once it is saved, and what it shows instead. */
  inView?: ShownInView;
  /** same / broader: the other topic (`typed`: what was typed, when a word differs from its stored form). */
  other?: { words: readonly string[]; id: TopicId; typed?: readonly string[] };
  /** true: a RELEASE of your statement (back to "said nothing"). */
  remove: boolean;
  /** Your statement there before: its state and target (label: the text record id), or null. */
  before: { state: "BOUND" | "MASKED"; target: Hex } | null;
  /**
   * Your pointer D(key) (decidedByKey) this literal takes back in the same save, so the value you state is the one
   * readers see, and the poll revision it named. Absent when you had none bound.
   */
  releasesPointer?: ReleasedPointer;
  /** The topics this save registers, root first, and the records it publishes (those, plus a new text record). */
  newTopics: readonly { words: readonly string[]; id: TopicId }[];
  records: number;
  /**
   * The typed forms this save keeps (PM ruling B): each retained difference from the word's display, `write: true` when the
   * save writes it as the word page's `und` label, `false` when your `und` label there is that text already.
   */
  typedLabels: readonly TypedLabelReview[];
  parts: number;
  prompts: { sequential: number; atomicBatch: number };
  gas: { perPart: readonly number[]; schedule: string };
}

export type TopicStatementPlanResult =
  | {
      kind: "efs.topicStatementPlan";
      status: "PLANNED";
      parts: SequencePartInput[];
      review: TopicStatementReview;
      basis: Basis;
      /**
       * This journal's discarded-attempt advisory for the writer's account, read last (writer.discardAdvisory): outside
       * the parts, which no advisory changes. Show its line above the save while `active` is not empty, and hand it to
       * runSequence as `reviewedAdvisory`.
       */
      advisory: DiscardAdvisory;
    }
  | {
      kind: "efs.topicStatementPlan";
      /** UNCHANGED: you already say exactly this. NOT_STATED: remove, and you have said nothing there. */
      status: "REFUSED";
      code: "UNCHANGED" | "NOT_STATED";
      basis: Basis;
    }
  | { kind: "efs.topicStatementPlan"; status: "TOO_LARGE"; reason: Reason }
  /** The chain could not be read (or answered something this SDK does not accept): nothing was decided. */
  | { kind: "efs.topicStatementPlan"; status: "UNKNOWN"; reason: Reason; basis?: Basis };

/** Plan a label of a topic or home in one language (or, with `remove`, take yours back). */
export async function planLabel(
  efs: Efs,
  writer: PlannerWriter,
  input: LabelInput,
  o: LabelPlanOpts = {},
): Promise<TopicStatementPlanResult> {
  const lang = langTag(input.lang);
  const view = input.remove ? undefined : checkedView(efs, o.view);
  if (input.remove) {
    if (input.text !== undefined) throw misuse("a label removal takes no text");
  } else {
    const c = checkText(input.text ?? "");
    if (!c.ok) throw misuse(`not a text the chain admits (code ${c.code}: ${c.rule})`);
  }
  // A label is the property label:<lang> (the label helper, labelKey: EfsTopics.labelKey's twin) to a text:
  // planProperty's core, shaped as a label.
  const plan = await statementPlan(
    efs,
    writer,
    {
      purpose: "property",
      topic: input.topic,
      key: `label:${lang}`,
      keyId: labelKey(lang),
      lang,
      text: input.text,
      value: undefined,
      decided: decidedByKey({ roleId: labelKey(lang) }).id,
    },
    !!input.remove,
    o,
  );
  if (!view || plan.status !== "PLANNED") return plan;
  const place = plan.review.subject;
  const inView = await shownInView(
    efs,
    plan.basis,
    { subject: place.id, home: place.kind === "home", lang, me: plan.review.author },
    view,
    o,
  );
  return { ...plan, review: { ...plan.review, inView } };
}

/** What planProperty states: a value for `key` on `subject`, or with `remove` takes yours back. */
export type PropertyInput =
  | { subject: PropertySubject; key: PropertyKeyInput; value: PropertyValue; remove?: undefined }
  | { subject: PropertySubject; key: PropertyKeyInput; remove: true; value?: undefined };

/** What a property is about, as planned: a topic (its words) or a home, or a record or created subject (`thing`). */
export type PropertySubjectView =
  | TagReview["place"]
  | { kind: "thing"; ref: Exclude<TagTarget, { kind: "address" }>; id: Hex };

type ChoicePublication = { part: number; text: string; recordId: RecordId };

/** What a property plan does, for the person to read before they sign. */
export interface PropertyReview {
  kind: "efs.propertyReview";
  author: PrincipalId;
  subject: PropertySubjectView;
  /** The key in its lane: a named key's canonical form (shown before signing), exact bytes, or a role id. */
  key: ResolvedPropertyKey;
  /** The role the statement is at (EfsTopics.propertyKey of the key's bytes, or the role id as given). */
  keyId: Hex;
  /** true: a RELEASE of your statement (back to "said nothing"). */
  remove: boolean;
  /** The value as given, and the word it states (a text's text/1 record id). Absent with remove. */
  value?: PropertyValue;
  target?: Hex;
  /** Your statement there before: its state and target, or null. */
  before: { state: "BOUND" | "MASKED"; target: Hex } | null;
  /**
   * Your pointer D(key) (decidedByKey) this literal takes back in the same save, so the value you state is the one
   * readers see, and the poll revision it named. Absent when you had none bound.
   */
  releasesPointer?: ReleasedPointer;
  /** Each missing poll text this author publishes permanently, with its one-based signing part. */
  choiceTexts?: readonly ChoicePublication[];
  /** Only publish missing choices under the existing pointer. No new binding or label. */
  repairOnly?: true;
  /** The topics this save registers, root first (a subject given by words), and the records it publishes. */
  newTopics: readonly { words: readonly string[]; id: TopicId }[];
  records: number;
  /**
   * The typed forms this save keeps (PM ruling B): each retained difference from the word's display, `write: true` when the
   * save writes it as the word page's `und` label, `false` when your `und` label there is that text already.
   */
  typedLabels: readonly TypedLabelReview[];
  parts: number;
  prompts: { sequential: number; atomicBatch: number };
  gas: { perPart: readonly number[]; schedule: string };
}

export type PropertyPlanResult =
  | {
      kind: "efs.propertyPlan";
      status: "PLANNED";
      parts: SequencePartInput[];
      review: PropertyReview;
      basis: Basis;
      /**
       * This journal's discarded-attempt advisory for the writer's account, read last (writer.discardAdvisory): outside
       * the parts, which no advisory changes. Show its line above the save while `active` is not empty, and hand it to
       * runSequence as `reviewedAdvisory`.
       */
      advisory: DiscardAdvisory;
    }
  | {
      kind: "efs.propertyPlan";
      /**
       * UNCHANGED: you already state this value. NOT_STATED: remove, and you have said nothing there. TARGET_ABSENT:
       * the value names a file, record or topic the chain does not have. SUBJECT_ABSENT: the subject is a file,
       * record or topic (by id) the chain does not have.
       */
      status: "REFUSED";
      code: "UNCHANGED" | "NOT_STATED" | "TARGET_ABSENT" | "SUBJECT_ABSENT";
      basis: Basis;
    }
  | { kind: "efs.propertyPlan"; status: "TOO_LARGE"; reason: Reason }
  /** The chain could not be read (or answered something this SDK does not accept): nothing was decided. */
  | { kind: "efs.propertyPlan"; status: "UNKNOWN"; reason: Reason; basis?: Basis };

/**
 * Plan a property: your value for `key` on `subject` (any node: a place by its words, registered as needed; a home;
 * a file, revision, folder or topic that exists), or with `remove` take yours back (RELEASE). A text value is
 * published as a text/1 record in the same save, as a label's is. Labels and settings have their own planners
 * (planLabel, planSetting): their keys are MISUSE here. Contract twin: EfsTopics.property (and EfsTopics.label).
 */
export async function planProperty(
  efs: Efs,
  writer: PlannerWriter,
  input: PropertyInput,
  o: TagPlanOpts = {},
): Promise<PropertyPlanResult> {
  return propertyPlan(efs, writer, input, o, { kind: "literal" }) as Promise<PropertyPlanResult>;
}

/** planDecidedBy's refusal: text choices whose text/1 records the ledger does not have (and `publishTexts` was off). */
export type TextNotPublished = {
  kind: "efs.propertyPlan";
  status: "REFUSED";
  code: "TEXT_NOT_PUBLISHED";
  /** The texts with no text/1 record yet, each once. */
  missing: readonly string[];
  basis: Basis;
};
/**
 * @internal How propertyPlan writes: a literal (planProperty: it also releases your pointer D(key)), or a pointer's
 * own statement (planDecidedBy binds it, after checking the poll's text choices' records; planReleaseDecidedBy takes
 * it back), which never touches another pointer.
 */
export type PropertyPlanMode =
  | { kind: "literal" }
  | { kind: "pointer"; texts?: { texts: readonly string[]; publish: boolean } };

/** @internal planProperty's core, for planProperty, planDecidedBy and planReleaseDecidedBy. */
export async function propertyPlan(
  efs: Efs,
  writer: PlannerWriter,
  input: PropertyInput,
  o: TagPlanOpts,
  mode: PropertyPlanMode,
): Promise<PropertyPlanResult | TextNotPublished> {
  const i = input as unknown as Record<string, unknown> | null;
  if (i === null || typeof i !== "object")
    throw misuse("planProperty takes { subject, key, value } or { subject, key, remove: true }");
  {
    const ready = propertyKeyReady(input.key);
    const why = ready ? await foldLoaded(ready) : null;
    if (why) return { kind: "efs.propertyPlan", status: "UNKNOWN", reason: why };
  }
  const key = checkPlannedKey(input.key);
  const keyId = key.id;
  const remove = i["remove"] !== undefined;
  if (remove && i["remove"] !== true) throw misuse("planProperty: remove is true");
  if (remove === (i["value"] !== undefined))
    throw misuse("planProperty takes exactly one of value or remove");
  const subject = subjectOf(input.subject);
  let text: string | undefined;
  let value: { thing: Hex; proof: "subject" | "record" | "address" } | undefined;
  if (!remove) {
    const v = input.value as PropertyValue | null;
    if (v === null || typeof v !== "object")
      throw misuse(
        "planProperty: a value is { kind: 'text', text } or a file, revision, folder, topic or address",
      );
    if (v.kind === "text") {
      const c = checkText((v as { text?: unknown }).text as string);
      if (typeof v.text !== "string" || !c.ok)
        throw misuse(
          `planProperty: not a text the chain admits${c.ok ? "" : ` (code ${c.code}: ${c.rule})`}`,
        );
      text = v.text;
    } else value = thingOf(v as TagTarget, "the value");
  }
  const r = await plan(
    efs,
    writer,
    {
      purpose: "property",
      topic: subject,
      key: keyText(key),
      keyId,
      text,
      value,
      ...(mode.kind === "literal" && !remove
        ? { decided: decidedByKey({ roleId: keyId }).id }
        : {}),
      ...(mode.kind === "pointer" && mode.texts ? { texts: mode.texts } : {}),
    },
    remove ? "remove" : "state",
    o,
  );
  if (r.status !== "PLANNED") return { kind: "efs.propertyPlan", ...r };
  const c = r.core;
  return {
    kind: "efs.propertyPlan",
    status: "PLANNED",
    advisory: await writer.discardAdvisory(),
    parts: r.parts,
    basis: r.basis,
    review: {
      kind: "efs.propertyReview",
      author: c.author,
      subject: c.subject,
      key: key,
      keyId,
      remove,
      ...(c.choiceTexts.length ? { choiceTexts: c.choiceTexts } : {}),
      ...(c.repairOnly ? { repairOnly: true } : {}),
      ...(remove ? {} : { value: input.value as PropertyValue, target: c.target as Hex }),
      before: c.before,
      ...(c.releasesPointer ? { releasesPointer: c.releasesPointer } : {}),
      newTopics: c.newTopics,
      records: c.records,
      typedLabels: c.typedLabels,
      parts: c.parts,
      prompts: c.prompts,
      gas: c.gas,
    },
  };
}
/** What planReleaseDecidedBy takes back: your pointer D(key) on `subject`. */
export interface DecidedByInput {
  subject: PropertySubject;
  /** K, in any lane (never a config key: MISUSE). */
  key: PropertyKeyInput;
}
/**
 * Take back your pointer D(key) on `subject` (a RELEASE of the decidedByKey position): your plain value of `key`, or
 * your silence, speaks for you again. REFUSED NOT_STATED when you have no pointer there. Setting a literal with
 * planProperty, planSetting or planLabel releases it in the same save; this is the release alone.
 */
export async function planReleaseDecidedBy(
  efs: Efs,
  writer: PlannerWriter,
  input: DecidedByInput,
  o: TagPlanOpts = {},
): Promise<PropertyPlanResult> {
  if (input === null || typeof input !== "object")
    throw misuse("planReleaseDecidedBy takes { subject, key }");
  const ready = propertyKeyReady(input.key);
  const why = ready && (await foldLoaded(ready));
  if (why) return { kind: "efs.propertyPlan", status: "UNKNOWN", reason: why };
  const d = decidedByKey(input.key);
  return propertyPlan(
    efs,
    writer,
    { subject: input.subject, key: { bytes: d.bytes }, remove: true },
    o,
    { kind: "pointer" },
  ) as Promise<PropertyPlanResult>;
}
/**
 * @internal planDecidedBy's statement, once the poll is checked: your pointer D(key) on `subject`, bound to the poll's
 * exact revision record. `texts`: the poll's text choices, whose text/1 records must exist (or, with `publish`, are
 * published in the same save).
 */
export async function pointerPlan(
  efs: Efs,
  writer: PlannerWriter,
  input: DecidedByInput & { revision: Hex },
  texts: { texts: readonly string[]; publish: boolean },
  o: TagPlanOpts = {},
): Promise<PropertyPlanResult | TextNotPublished> {
  const d = decidedByKey(input.key);
  return propertyPlan(
    efs,
    writer,
    {
      subject: input.subject,
      key: { bytes: d.bytes },
      value: { kind: "revision", recordId: input.revision as RecordId },
    },
    o,
    { kind: "pointer", texts },
  );
}
/** Plan "this topic is the same as that one" (or, with `remove`, take yours back). */
export function planSame(
  efs: Efs,
  writer: PlannerWriter,
  input: SameInput,
  o: TagPlanOpts = {},
): Promise<TopicStatementPlanResult> {
  return statementPlan(
    efs,
    writer,
    { purpose: "same", topic: input.topic, other: input.other },
    !!input.remove,
    o,
  );
}
/** Plan "this topic is narrower than that one" (or, with `remove`, take yours back). */
export function planBroader(
  efs: Efs,
  writer: PlannerWriter,
  input: BroaderInput,
  o: TagPlanOpts = {},
): Promise<TopicStatementPlanResult> {
  return statementPlan(
    efs,
    writer,
    { purpose: "broader", topic: input.topic, other: input.broader },
    !!input.remove,
    o,
  );
}

/** What to publish at a place (planSetting): exactly one of `value`, `release` or `block`. */
export interface SettingInput {
  /**
   * Where: a path (its words as typed: each is folded, as every planner folds, and the review says so) or an address
   * (`{ kind: "address", address, words: [] }`). loadConfig, loadView and lensAt read the folded path.
   */
  place: PlaceRef;
  /**
   * The key: VIEW_KEY (a file), LENS_LIST_KEY (a file), COMMUNITY_KEY or MAINTAINER_KEY (an address), or another
   * key (any value).
   */
  key: string;
  /** Publish this value: your statement of the key at the place. It must exist (REFUSED TARGET_ABSENT otherwise). */
  value?: TagTarget;
  /** Take your statement back (a value or a block): you say nothing here again, and the level inherits. */
  release?: true;
  /** Block: "none here, and don't use my parent's". Readers stop at it with no value, and the app's default applies. */
  block?: true;
}

/** What a setting plan does, for the person to read before they sign. */
export interface SettingReview {
  kind: "efs.settingReview";
  author: PrincipalId;
  /** Every one of them is a publication: public, and permanent (a later one replaces it, nothing erases it). */
  action: "publish" | "release" | "block";
  /** Says, in words, that the statement is published: public, and permanent. */
  notice: string;
  /** The place, its words folded; `typed`: what was typed, one per word, when a word differs from its stored form. */
  place: PlaceRef & { typed?: readonly string[] };
  placeId: Hex;
  key: string;
  keyId: Hex;
  /** publish: the value as given, and the word it states. */
  value?: TagTarget;
  target?: Hex;
  /** Your statement there before: its state and target, or null (you said nothing there). */
  before: { state: "BOUND" | "MASKED"; target: Hex } | null;
  /**
   * Your pointer D(key) (decidedByKey) this literal takes back in the same save, so the value you state is the one
   * readers see, and the poll revision it named. Absent when you had none bound.
   */
  releasesPointer?: ReleasedPointer;
  /** The topics this registers first, root first (a path's missing word pages and path records). */
  newTopics: readonly { words: readonly string[]; id: TopicId }[];
  records: number;
  /**
   * The typed forms this save keeps (PM ruling B): each retained difference from the word's display, `write: true` when the
   * save writes it as the word page's `und` label, `false` when your `und` label there is that text already.
   */
  typedLabels: readonly TypedLabelReview[];
  parts: number;
  prompts: { sequential: number; atomicBatch: number };
  gas: { perPart: readonly number[]; schedule: string };
}

export type SettingPlanResult =
  | {
      kind: "efs.settingPlan";
      status: "PLANNED";
      parts: SequencePartInput[];
      review: SettingReview;
      basis: Basis;
      /**
       * This journal's discarded-attempt advisory for the writer's account, read last (writer.discardAdvisory): outside
       * the parts, which no advisory changes. Show its line above the save while `active` is not empty, and hand it to
       * runSequence as `reviewedAdvisory`.
       */
      advisory: DiscardAdvisory;
    }
  | {
      kind: "efs.settingPlan";
      /**
       * UNCHANGED: you already state this value, or already block here. NOT_STATED: release, and you say nothing here.
       * TARGET_ABSENT: the value names a file, record or topic the chain does not have.
       */
      status: "REFUSED";
      code: "UNCHANGED" | "NOT_STATED" | "TARGET_ABSENT";
      basis: Basis;
    }
  | { kind: "efs.settingPlan"; status: "TOO_LARGE"; reason: Reason }
  /** The chain could not be read (or answered something this SDK does not accept): nothing was decided. */
  | { kind: "efs.settingPlan"; status: "UNKNOWN"; reason: Reason; basis?: Basis };

/** The value each known key takes: a file or an address. Other keys take any value. */
const KEY_VALUE: Readonly<Record<string, "file" | "address">> = {
  [VIEW_KEY]: "file",
  [LENS_LIST_KEY]: "file",
  [COMMUNITY_KEY]: "address",
  [MAINTAINER_KEY]: "address",
};
const SETTING_NOTICE =
  "Published on the chain: public, and permanent. A later statement replaces it or takes it back; nothing erases it.";
/**
 * Plan a setting or a view at a place (PM 2026-12-09): publish your value for `key` at `place`, take your statement
 * back (`release`), or block (`block`). A path's missing topics are registered first, as the entry planners do; a
 * release registers nothing. loadConfig, loadView and lensAt read the result (a block as `blocked`). The words
 * "publish", "public" and "permanent" are in the review (`notice`) and in every part's effect text.
 */
export async function planSetting(
  efs: Efs,
  writer: PlannerWriter,
  input: SettingInput,
  o: Omit<TagPlanOpts, "fold"> = {},
): Promise<SettingPlanResult> {
  const i = input as unknown as Record<string, unknown> | null;
  if (i === null || typeof i !== "object")
    throw misuse("planSetting takes { place, key, value | release | block }");
  const verbs = [i["value"] !== undefined, i["release"] !== undefined, i["block"] !== undefined];
  if (verbs.filter(Boolean).length !== 1)
    throw misuse("planSetting takes exactly one of value, release or block");
  if (i["release"] !== undefined && i["release"] !== true) throw misuse("release is true");
  if (i["block"] !== undefined && i["block"] !== true) throw misuse("block is true");
  // The readers' own key rule (loadConfig's checkKey); a label's key is planLabel's, never a setting's.
  if (typeof input.key !== "string" || input.key === "")
    throw misuse("planSetting: a key is a non-empty string");
  if (input.key.startsWith("label:"))
    throw misuse("planSetting: a label: key is a topic's label; write it with planLabel");
  // A settings key is exact bytes (kept byte for byte, PM 2026-12-10): hashed as given, never folded.
  const keyId = settingKeyId(input.key);
  {
    const words = (input.place as { words?: unknown } | null)?.words;
    const ready = foldReady(undefined, Array.isArray(words) ? words : []);
    const why = ready ? await foldLoaded(ready) : null;
    if (why) return { kind: "efs.settingPlan", status: "UNKNOWN", reason: why };
  }
  // A path's typed words are folded and said so (PM ruling A): the review's place is the folded one, with `typed`.
  const given = input.place;
  const folded =
    given?.kind === "path" && Array.isArray(given.words)
      ? given.words.map((w, i) => foldTyped(w, i, undefined, true))
      : null;
  const place: PlaceRef = folded
    ? { kind: "path", words: folded.map((f) => f.word) }
    : (given as PlaceRef);
  placesUp(place); // the place's own checks: a path's words, or an address with no words below it
  const typedWords = folded?.some((f) => f.typed !== f.word)
    ? folded.map((f) => f.typed)
    : undefined;
  const topic: TagPlace =
    place.kind === "address"
      ? { kind: "home", address: place.address }
      : folded
        ? folded.map((f) => f.typed)
        : place.words;
  const verb = verbs[0] ? "state" : verbs[1] ? "remove" : "block";
  let value: { thing: Hex; proof: "subject" | "record" | "address" } | undefined;
  if (place.kind === "address" && input.key === COMMUNITY_KEY)
    throw misuse(
      "planSetting: an address place's entry is the address itself; lensAt never reads efs/community there",
    );
  if (verb === "state") {
    const want = KEY_VALUE[input.key];
    if (input.value === null || typeof input.value !== "object")
      throw misuse(
        "planSetting: a value is a TagTarget (a file, revision, folder, topic, record or address)",
      );
    const kind = (input.value as { kind?: unknown }).kind;
    if (want === "file" && kind !== "file")
      throw misuse(`${input.key} is a file: { kind: "file", subject }`);
    if (want === "address" && kind !== "address")
      throw misuse(`${input.key} is an address: { kind: "address", address }`);
    value = thingOf(input.value as TagTarget, "the value");
  }
  const r = await plan(
    efs,
    writer,
    {
      purpose: "setting",
      topic,
      key: input.key,
      keyId,
      value,
      // A settings key is never poll-decided (refusePollDecided): no pointer to release. Any other key's literal
      // takes back your pointer.
      ...(verb === "state" && !isSettingKeyId(keyId)
        ? { decided: decidedByKey({ roleId: keyId }).id }
        : {}),
    },
    verb,
    o,
  );
  if (r.status === "REFUSED") {
    if (r.code === "SUBJECT_ABSENT" || r.code === "TEXT_NOT_PUBLISHED")
      throw new EfsFault(
        "INVARIANT",
        "a setting's place is a path or an address: nothing to prove",
      );
    return { kind: "efs.settingPlan", status: "REFUSED", code: r.code, basis: r.basis };
  }
  if (r.status !== "PLANNED") return { kind: "efs.settingPlan", ...r };
  const c = r.core;
  return {
    kind: "efs.settingPlan",
    status: "PLANNED",
    advisory: await writer.discardAdvisory(),
    parts: r.parts,
    basis: r.basis,
    review: {
      kind: "efs.settingReview",
      author: c.author,
      action: verb === "state" ? "publish" : verb === "remove" ? "release" : "block",
      notice: SETTING_NOTICE,
      place: typedWords ? { ...place, typed: typedWords } : place,
      placeId: c.subject.id,
      key: input.key,
      keyId,
      ...(verb === "state"
        ? { value: input.value as TagTarget, target: (value as { thing: Hex }).thing }
        : {}),
      before: c.before,
      ...(c.releasesPointer ? { releasesPointer: c.releasesPointer } : {}),
      newTopics: c.newTopics,
      records: c.records,
      typedLabels: c.typedLabels,
      parts: c.parts,
      prompts: c.prompts,
      gas: c.gas,
    },
  };
}

type Spec =
  /**
   * A property (planProperty), or a label (planLabel: `lang` set, a text value): `text` publishes a text/1 record and
   * states it; `value` states an existing thing or an address.
   */
  | {
      purpose: "property";
      topic: TagPlace | ThingSubject;
      key: string;
      keyId: Hex;
      lang?: string;
      text: string | undefined;
      value: { thing: Hex; proof: "subject" | "record" | "address" } | undefined;
      /** A literal's pointer to release in the same save: D(key) (decidedByKey). */
      decided?: Hex;
      /** planDecidedBy: the poll's text choices, whose text/1 records must exist (or be published with them). */
      texts?: { texts: readonly string[]; publish: boolean };
    }
  | { purpose: "same" | "broader"; topic: readonly string[]; other: readonly string[] }
  | {
      purpose: "setting";
      topic: TagPlace;
      key: string;
      keyId: Hex;
      value: { thing: Hex; proof: "subject" | "record" | "address" } | undefined;
      /** A literal's pointer to release in the same save: D(key) (decidedByKey). */
      decided?: Hex;
    };
/** state: say it; remove: take yours back (RELEASE); block: a setting's mask (UNBIND, no target). */
type Verb = "state" | "remove" | "block";
type RawHead = {
  state: number;
  revision: bigint;
  admission: bigint;
  target: Hex;
  targetKind: number;
};
const PURPOSE = {
  property: PURPOSES.property,
  same: PURPOSES.same,
  broader: PURPOSES.broader,
  setting: PURPOSES.property,
} as const;

/** @internal A planned statement, before its public review is shaped. */
type Core = {
  author: PrincipalId;
  subject: PropertySubjectView;
  choiceTexts: ChoicePublication[];
  repairOnly: boolean;
  /** The word the statement states (absent for a removal or a block). */
  target?: Hex;
  other?: { words: readonly string[]; id: TopicId; typed?: readonly string[] };
  before: { state: "BOUND" | "MASKED"; target: Hex } | null;
  /** Your pointer D(key) this literal takes back in the same save, and the poll revision it named. */
  releasesPointer?: ReleasedPointer;
  newTopics: { words: readonly string[]; id: TopicId }[];
  records: number;
  typedLabels: TypedLabelReview[];
  parts: number;
  prompts: { sequential: number; atomicBatch: number };
  gas: { perPart: readonly number[]; schedule: string };
};
type CoreResult =
  | { status: "PLANNED"; parts: SequencePartInput[]; core: Core; basis: Basis }
  | {
      status: "REFUSED";
      code: "UNCHANGED" | "NOT_STATED" | "TARGET_ABSENT" | "SUBJECT_ABSENT";
      basis: Basis;
    }
  | { status: "REFUSED"; code: "TEXT_NOT_PUBLISHED"; missing: readonly string[]; basis: Basis }
  | { status: "TOO_LARGE"; reason: Reason }
  | { status: "UNKNOWN"; reason: Reason; basis?: Basis };

/**
 * @internal A topic statement's public result, from the shared core (never TARGET_ABSENT or SUBJECT_ABSENT: a label
 * states a text it publishes, and its subject is a place).
 */
async function statementPlan(
  efs: Efs,
  writer: PlannerWriter,
  spec:
    | (Extract<Spec, { purpose: "property" }> & { topic: TagPlace; lang: string })
    | Extract<Spec, { purpose: "same" | "broader" }>,
  remove: boolean,
  o: TagPlanOpts,
): Promise<TopicStatementPlanResult> {
  const r = await plan(efs, writer, spec, remove ? "remove" : "state", o);
  if (r.status === "REFUSED") {
    if (
      r.code === "TARGET_ABSENT" ||
      r.code === "SUBJECT_ABSENT" ||
      r.code === "TEXT_NOT_PUBLISHED"
    )
      throw new EfsFault("INVARIANT", "a topic statement has no target or subject to prove");
    return { kind: "efs.topicStatementPlan", status: "REFUSED", code: r.code, basis: r.basis };
  }
  if (r.status !== "PLANNED") return { kind: "efs.topicStatementPlan", ...r };
  const c = r.core;
  const review: TopicStatementReview = {
    kind: "efs.topicStatementReview",
    author: c.author,
    purpose: spec.purpose === "property" ? "label" : spec.purpose,
    subject: c.subject as TagReview["place"],
    ...(spec.purpose === "property"
      ? { lang: spec.lang, ...(remove ? {} : { text: spec.text as string }) }
      : { other: c.other as { words: readonly string[]; id: TopicId } }),
    remove,
    before: c.before,
    ...(c.releasesPointer ? { releasesPointer: c.releasesPointer } : {}),
    newTopics: c.newTopics,
    records: c.records,
    typedLabels: c.typedLabels,
    parts: c.parts,
    prompts: c.prompts,
    gas: c.gas,
  };
  return {
    kind: "efs.topicStatementPlan",
    status: "PLANNED",
    advisory: await writer.discardAdvisory(),
    parts: r.parts,
    review,
    basis: r.basis,
  };
}

async function plan(
  efs: Efs,
  writer: PlannerWriter,
  spec: Spec,
  verb: Verb,
  o: TagPlanOpts,
): Promise<CoreResult> {
  const remove = verb === "remove";
  {
    const other = (spec as { other?: unknown }).other;
    const ready = foldReady(
      placeFold(o.fold, !remove),
      spec.topic,
      other,
      foldedBy(o.fold, !remove, spec.topic),
      foldedBy(o.fold, !remove, other),
    );
    const why = ready ? await foldLoaded(ready) : null;
    if (why) return { status: "UNKNOWN", reason: why };
  }
  const d = efs.deployment;
  const t = topicTypesOf(d);
  const me = lower(writer.principal) as PrincipalId;
  // A property's subject may be a thing (a record or created subject): no words to register, proven to exist instead.
  const thing =
    spec.purpose === "property" && (spec.topic as { kind?: unknown }).kind === "thing"
      ? (spec.topic as ThingSubject)
      : undefined;
  const subject: {
    place: PropertySubjectView;
    words: string[];
    typed: string[];
    ids: TopicId[];
  } = thing
    ? {
        place: { kind: "thing", ref: thing.ref, id: thing.thing },
        words: [],
        typed: [],
        ids: [],
      }
    : placeOf(t, spec.topic as TagPlace, o.fold, !remove);
  const other =
    spec.purpose === "property" || spec.purpose === "setting"
      ? undefined
      : (() => {
          if (!Array.isArray(spec.other))
            throw misuse(`${spec.purpose}'s other end is a topic: a list of words`);
          const p = placeOf(t, spec.other, o.fold, !remove);
          if (p.place.kind !== "topic") throw misuse("both ends are topics");
          return p;
        })();
  if ((spec.purpose === "same" || spec.purpose === "broader") && subject.place.kind !== "topic")
    throw misuse(`${spec.purpose} is said about a topic (a list of words), never a home`);
  const subjectId = subject.place.id;
  const otherId = other?.place.id as Hex | undefined;
  if (otherId !== undefined && lower(otherId) === lower(subjectId))
    throw misuse(
      "a topic is not the same as, or narrower than, itself (the chain refuses it: code 12)",
    );
  const textId =
    spec.purpose === "property" && !remove && spec.text !== undefined
      ? textRecordId(t, spec.text)
      : undefined;
  const purpose = PURPOSE[spec.purpose];
  const role =
    spec.purpose === "property" || spec.purpose === "setting" ? spec.keyId : (otherId as Hex);
  // A setting's or property's value, proven to exist in the same read: a record (or topic) by records(), a file by
  // its creator.
  const value = spec.purpose === "setting" || spec.purpose === "property" ? spec.value : undefined;
  const position = lower(positionKey(purpose, subjectId, role));
  // A literal takes back the writer's own pointer D(key) in the same save (PM working ruling 2026-12-12): its head is
  // read in the same batch, at the same basis, and released when it is bound.
  const decided =
    (spec.purpose === "property" || spec.purpose === "setting") && verb === "state"
      ? spec.decided
      : undefined;
  const positionD = decided ? lower(positionKey(purpose, subjectId, decided)) : undefined;
  // planDecidedBy: the poll's text choices' text/1 records, each proven to exist (or published in this save).
  const choiceTexts =
    spec.purpose === "property" && spec.texts
      ? [...new Set(spec.texts.texts)].map((x) => ({ text: x, id: lower(textRecordId(t, x)) }))
      : [];
  // The typed forms this save keeps (PM ruling B): compare both ends with their display. Not for a
  // removal, and never over the statement itself (a label the caller asks for at a word's und: the caller's text).
  const typedLabels =
    remove || o.keepTyped === false
      ? []
      : typedLabelsOf(
          t,
          [...subject.words, ...(other?.words ?? [])],
          [...subject.typed, ...(other?.typed ?? [])],
          o.keepTyped,
        );
  // Both ends' chains of topics, root first, each id once: the registration order.
  const chains = [subject, ...(other ? [other] : [])];
  const topics: { words: string[]; id: Hex; pageOf: Hex; parent: Hex | null }[] = [];
  const seenIds = new Set<string>();
  const pageIds = new Set<string>();
  for (const c of chains)
    c.words.forEach((w, i) => {
      pageIds.add(lower(wordPageId(t, w)));
      const id = lower(c.ids[i] as Hex);
      if (seenIds.has(id)) return;
      seenIds.add(id);
      topics.push({
        words: c.words.slice(0, i + 1),
        id,
        pageOf: lower(wordPageId(t, w)),
        parent: i === 0 ? null : lower(c.ids[i - 1] as Hex),
      });
    });
  const recordIds = [
    ...new Set([
      ...pageIds,
      ...seenIds,
      ...(textId ? [lower(textId)] : []),
      ...(value?.proof === "record" ? [lower(value.thing)] : []),
      ...(thing?.proof === "record" ? [lower(thing.thing)] : []),
      ...choiceTexts.map((x) => x.id),
    ]),
  ] as Hex[];

  const pin = await efs.at("latest", o);
  if (pin.status !== "VERIFIED")
    return {
      status: "UNKNOWN",
      reason: pin.status === "UNKNOWN" ? pin.reason : reason("NOT_VERIFIED_DEPLOYMENT", "never"),
    };
  const basis = pin.basis;
  // Whether this writer guards: the Realm's capabilities as the chain gave them at this pin (never the document's).
  const guard = guardingOf(writer, pin.live);
  if (!guard.ok) return { status: "UNKNOWN", reason: guard.reason };
  const ctx: Ctx = { efs, requests: 0 };
  const r = await onEndpoint<{
    present: Set<string>;
    head: RawHead;
    snapshot?: Snapshot;
    created?: boolean;
    subjectCreated?: boolean;
    pointer?: { head: RawHead; snapshot?: Snapshot };
    typedSeen: TypedLabelSeen;
  }>(
    efs._internal.pool,
    async (s: Session) => {
      const calls: CallRequest[] = [];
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
      const hi =
        calls.push(
          callOf(d.readers.ledgerViews, ledgerViewsAbi, "headsAt", [d.ledger, [me], position]),
        ) - 1;
      // The guard's read, in the same batch: the endpoint's snapshot and stored target of your head here.
      const si = guard.on ? calls.push(headSnapshotsCall(d, [me], [position])) - 1 : -1;
      const vi =
        value?.proof === "subject" ? calls.push(subjectInfoCall(efs, value.thing)) - 1 : -1;
      // A property about a file: its creation, read in the same batch.
      const wi =
        thing?.proof === "subject" ? calls.push(subjectInfoCall(efs, thing.thing)) - 1 : -1;
      // The writer's pointer D(key), and its guard snapshot, in the same batch.
      const di = positionD
        ? calls.push(
            callOf(d.readers.ledgerViews, ledgerViewsAbi, "headsAt", [d.ledger, [me], positionD]),
          ) - 1
        : -1;
      const dsi =
        positionD && guard.on ? calls.push(headSnapshotsCall(d, [me], [positionD])) - 1 : -1;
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
          // Anything but a proven absence is not "absent": never plan a registration on a guess.
          else if (cs !== "ABSENT_PROVEN")
            return {
              ok: false,
              retryElsewhere: true,
              reason: reason("NOT_YET_DECIDABLE", "transient", `records answered ${cs}`),
            };
        }
      }
      const h = decoded<[number, unknown, number, readonly RawHead[]]>(
        ledgerViewsAbi,
        "headsAt",
        outs[hi],
      );
      if (!h.ok) return h;
      if (!headsAtServed(h.value[0])) return badReply(`headsAt (status ${h.value[0]})`);
      const mine = h.value[3][0];
      if (!mine || h.value[3].length !== 1) return badReply("headsAt (one head per Lens author)");
      if (!headConsistent(mine.state, mine.revision))
        return badReply("headsAt (a state its revision contradicts)");
      const head: RawHead = {
        state: Number(mine.state),
        revision: BigInt(mine.revision),
        admission: BigInt(mine.admission),
        target: lower(mine.target),
        targetKind: Number(mine.targetKind),
      };
      // The expected snapshot, computed from the head just read (a removed label's stored text is read; a removed
      // "same as" or "broader" stores its role, the other topic), and checked against the endpoint's own.
      let snapshot: Snapshot | undefined;
      if (si >= 0) {
        const sn = decodeHeadSnapshots(outs[si], 1);
        if (!sn.ok) return sn;
        const v = consistentSnapshot(
          head,
          purpose,
          role,
          sn.value.snapshots[0] as Hex,
          sn.value.targets[0] as Hex,
        );
        if (!v.ok) return v;
        snapshot = v.value;
      }
      let created: boolean | undefined;
      if (vi >= 0) {
        const cr = decodeCreator(outs[vi]);
        if (!cr.ok) return cr;
        created = cr.value !== null;
      }
      let subjectCreated: boolean | undefined;
      if (wi >= 0) {
        const cr = decodeCreator(outs[wi]);
        if (!cr.ok) return cr;
        subjectCreated = cr.value !== null;
      }
      let pointer: { head: RawHead; snapshot?: Snapshot } | undefined;
      if (di >= 0) {
        const hd = decoded<[number, unknown, number, readonly RawHead[]]>(
          ledgerViewsAbi,
          "headsAt",
          outs[di],
        );
        if (!hd.ok) return hd;
        if (!headsAtServed(hd.value[0])) return badReply(`headsAt (status ${hd.value[0]})`);
        const p = hd.value[3][0];
        if (!p || hd.value[3].length !== 1) return badReply("headsAt (one head per Lens author)");
        if (!headConsistent(p.state, p.revision))
          return badReply("headsAt (a state its revision contradicts)");
        const ph: RawHead = {
          state: Number(p.state),
          revision: BigInt(p.revision),
          admission: BigInt(p.admission),
          target: lower(p.target),
          targetKind: Number(p.targetKind),
        };
        pointer = { head: ph };
        if (dsi >= 0) {
          const sn = decodeHeadSnapshots(outs[dsi], 1);
          if (!sn.ok) return sn;
          const v = consistentSnapshot(
            ph,
            purpose,
            decided as Hex,
            sn.value.snapshots[0] as Hex,
            sn.value.targets[0] as Hex,
          );
          if (!v.ok) return v;
          pointer.snapshot = v.value;
        }
      }
      // The writer's own und label at each typed word's page, at the same block.
      const typedSeen = await readTypedLabels(s, basis, ctx, me, typedLabels, guard.on);
      if (!typedSeen.ok) return typedSeen;
      return {
        ok: true,
        value: {
          present,
          head,
          typedSeen: typedSeen.value,
          ...(snapshot ? { snapshot } : {}),
          ...(pointer ? { pointer } : {}),
          ...(created !== undefined ? { created } : {}),
          ...(subjectCreated !== undefined ? { subjectCreated } : {}),
        },
      };
    },
    o,
  );
  if (!r.ok) return { status: "UNKNOWN", reason: r.reason, basis };
  const { present, head, snapshot, created, subjectCreated, typedSeen, pointer } = r.value;
  const pointerBound = pointer !== undefined && headState(pointer.head.state) === "BOUND";
  const state = headState(head.state);
  const before = state === "BOUND" || state === "MASKED" ? { state, target: head.target } : null;
  const refused = (
    code: "UNCHANGED" | "NOT_STATED" | "TARGET_ABSENT" | "SUBJECT_ABSENT",
  ): CoreResult => ({
    status: "REFUSED",
    code,
    basis,
  });
  if (remove && !before) return refused("NOT_STATED");
  // A new statement about a thing the chain does not have would confirm and mean nothing: refused before the value.
  if (
    !remove &&
    thing &&
    !(thing.proof === "record" ? present.has(lower(thing.thing)) : subjectCreated === true)
  )
    return refused("SUBJECT_ABSENT");
  if (
    value &&
    !(
      value.proof === "address" ||
      (value.proof === "record"
        ? // a topic this plan registers (the place or a parent) lands before the statement
          present.has(lower(value.thing)) || seenIds.has(lower(value.thing))
        : created === true)
    )
  )
    return refused("TARGET_ABSENT");
  const missingTexts = choiceTexts.filter((x) => !present.has(x.id));
  if (missingTexts.length && spec.purpose === "property" && !spec.texts?.publish)
    return {
      status: "REFUSED",
      code: "TEXT_NOT_PUBLISHED",
      missing: missingTexts.map((x) => x.text),
      basis,
    };
  if (verb === "block" && state === "MASKED") return refused("UNCHANGED");
  const target = textId ?? value?.thing ?? otherId;
  // The value matches: a literal may still need a pointer release, or a pointer its missing poll texts.
  const sameValue = verb === "state" && state === "BOUND" && head.target === lower(target as Hex);
  const repairOnly = sameValue && missingTexts.length > 0;
  if (sameValue && !pointerBound && !repairOnly) return refused("UNCHANGED");
  if (repairOnly && !guard.on)
    return {
      status: "UNKNOWN",
      basis,
      reason: reason(
        "UNSUPPORTED_PROFILE",
        "never",
        "repairing missing poll texts without rebinding requires a guarded pointer",
      ),
    };

  // ---- registration (not for a removal or a text-only repair)
  const registration: PlannedAction[] = [];
  const newTopics: { words: readonly string[]; id: TopicId }[] = [];
  if (!remove && !repairOnly) {
    const pagesDone = new Set<string>();
    for (const x of topics) {
      if (!present.has(x.pageOf) && !pagesDone.has(x.pageOf)) {
        pagesDone.add(x.pageOf);
        const a = wordPageAction(t, x.words[x.words.length - 1] as string);
        registration.push({ action: a.action, body: a.body, shape: "topic-word/1" });
      }
      if (x.parent !== null && !present.has(x.id)) {
        const a = pathRecordAction(t, x.parent, x.words[x.words.length - 1] as string);
        registration.push({ action: a.action, body: a.body, shape: "topic/1" });
      }
      if (!present.has(x.id)) newTopics.push({ words: x.words, id: x.id as TopicId });
    }
  }
  const actions: PlannedAction[] = [...registration];
  let records = registration.length;
  if (textId && !present.has(lower(textId))) {
    const a = textRecordAction(t, (spec as { text: string }).text);
    actions.push({ action: a.action, body: a.body, shape: "text/1" });
    records++;
  }
  const choiceActions = new Map<PlannedAction, { text: string; id: Hex }>();
  for (const x of missingTexts) {
    const a = textRecordAction(t, x.text);
    const publication: PlannedAction = { action: a.action, body: a.body, shape: "text/1" };
    choiceActions.set(publication, x);
    actions.push(publication);
    records++;
  }
  const rev = head.revision;
  const statement = remove
    ? releaseAction(purpose, subjectId, role, rev)
    : verb === "block"
      ? blockAction(subjectId, role, rev)
      : spec.purpose === "property" || spec.purpose === "setting"
        ? propertyAction(subjectId, role, target as Hex, rev)
        : spec.purpose === "same"
          ? sameAction(subjectId, otherId as Hex, rev)
          : broaderAction(subjectId, otherId as Hex, rev);
  // Each statement is priced by its measured row, chosen from your head (gas/model.json laterRows.rule; contracts
  // 0fb4804, 04526b1). A first SAME takes bindSameFreshWord, the dearer of the two first-SAME rows (word ↔ word and
  // path ↔ path differ by about 100 gas). A later bind on a BOUND head is a re-bind (a label's new text); on a MASKED
  // or RELEASED one it is a yes after a lone no where you never said yes (bind<P>AfterNo), else a restore.
  // A block is an UNBIND: of your own value or block-taken-back (`unbindProperty`), or a lone negative on a head you
  // never wrote, which has no measured row yet: it goes unrowed, priced at the dearest UNBIND row (split.actionGas).
  const first = !remove && state === "UNSET";
  const P =
    spec.purpose === "property" || spec.purpose === "setting"
      ? "Property"
      : spec.purpose === "same"
        ? "Same"
        : "Broader";
  const row: BindRow | undefined = remove
    ? `release${P}`
    : verb === "block"
      ? first
        ? undefined
        : "unbindProperty"
      : first
        ? P === "Property"
          ? "bindPropertyFresh"
          : P === "Same"
            ? "bindSameFreshWord"
            : "bindBroaderFresh"
        : state === "BOUND" && P === "Property"
          ? "bindPropertyRebind"
          : neverBoundHead(head)
            ? `bind${P}AfterNo`
            : `restore${P}`;
  if (guard.on && !snapshot)
    throw new EfsFault("INVARIANT", "a head this plan writes was not read for its guard");
  const own: PlannedAction = {
    action: statement,
    body: "0x",
    firstStatement: first,
    ...(row ? { bindRow: row } : {}),
    // a guarded plan guards the head this statement writes
    ...(snapshot
      ? { guard: [guardHead(me, position, snapshot, writtenTerm(statement.kind, head))] }
      : {}),
  };
  // The pointer's release, kept in one publication with the literal (group 0; typed forms take 1 on).
  let release: PlannedAction | undefined;
  if (guard.on && positionD && !pointer?.snapshot)
    throw new EfsFault("INVARIANT", "the pointer this save relies on was not read for its guard");
  if (pointerBound && pointer) {
    const rel = releaseAction(purpose, subjectId, decided as Hex, pointer.head.revision);
    release = {
      action: rel,
      body: "0x",
      bindRow: "releaseProperty",
      firstStatement: false,
      ...(pointer.snapshot
        ? {
            guard: [
              guardHead(
                me,
                positionD as Hex,
                pointer.snapshot,
                writtenTerm(rel.kind, pointer.head),
              ),
            ],
          }
        : {}),
    };
  }
  const main = sameValue && release ? release : own;
  // Both positions decide the reviewed effect, even when only one is written. Attach the read-only
  // dependency to the action that survives splitting: D for a plain save, K for a release-only save.
  if (!release && positionD && pointer?.snapshot) {
    main.guard = [
      ...(main.guard ?? []),
      guardHead(me, positionD, pointer.snapshot, readTerm(pointer.head)),
    ];
  } else if (main === release && snapshot) {
    main.guard = [...(main.guard ?? []), guardHead(me, position, snapshot, readTerm(head))];
  }
  if (release && main !== release) {
    release.group = 0;
    own.group = 0;
    actions.push(release);
  }
  if (!repairOnly) actions.push(main);
  // The typed forms, after the statement: each its text record (when new) and its bind, in one publication.
  const kept = typedLabelActions(t, me, repairOnly ? [] : typedLabels, typedSeen, {
    firstGroup: 1,
    skip: new Set([position]),
    published: new Set([
      ...(textId && !present.has(lower(textId)) ? [lower(textId)] : []),
      ...missingTexts.map((x) => x.id),
    ]),
    guarded: guard.on,
  });
  actions.push(...kept.actions);
  records += kept.records;
  const typedSet = new Set(kept.actions);
  const typedByPage = new Map(kept.review.map((x) => [x.page, x]));

  // ---- parts
  const g = await checkedGasSetup(efs, o);
  if (!g.ok) return { status: "UNKNOWN", reason: g.reason, basis };
  const gas = g.gas;
  const pricing: SplitOptions = {
    model: gas.model,
    limits: d.limits,
    txGasCap: gas.txGasCap,
    headroom: gas.headroom,
    ...(gas.blockGasLimit !== undefined ? { blockGasLimit: gas.blockGasLimit } : {}),
    typeNames: gas.typeNames,
    firstWrite: true,
  };
  const split = splitPublications(actions, pricing);
  if (!split.ok) return { status: "TOO_LARGE", reason: split.reason };
  // Before a bind (or instead of one, for a repair), each independently signed choice publication
  // relies on D(K) staying put. The splitter only accepts one copy of a head per input. Price each
  // affected part again with one guard; any new tail without that guard gets its own on the next pass.
  if (snapshot && choiceActions.size) {
    for (const [i, part] of split.parts.entries()) {
      const first = part.actions.find((a) => choiceActions.has(a));
      if (!first || first.guard || part.actions.includes(main)) continue;
      first.guard = [guardHead(me, position, snapshot, readTerm(head))];
      const guarded = splitPublications(part.actions, { ...pricing, firstWrite: i === 0 });
      if (!guarded.ok) return { status: "TOO_LARGE", reason: guarded.reason };
      split.parts.splice(i, 1, ...guarded.parts);
    }
  }
  const maxParts = o.maxParts ?? 64;
  if (split.parts.length > maxParts)
    return {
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
  const subjectText =
    subject.place.kind === "topic"
      ? `/${subject.words.join("/")}`
      : subject.place.kind === "home"
        ? subject.place.address
        : `${subject.place.ref.kind} ${subject.place.id}`;
  // A label (planLabel) is said as a label; any other property by its key.
  const label = spec.purpose === "property" && spec.lang !== undefined ? spec.lang : undefined;
  const otherText = other ? `/${other.words.join("/")}` : "";
  const text =
    spec.purpose === "setting"
      ? `Publish ${
          remove
            ? `a take-back of your ${spec.key} at ${subjectText}: the level inherits again`
            : verb === "block"
              ? `a block of ${spec.key} at ${subjectText}: none here, and don't use the parent's`
              : `${spec.key} at ${subjectText}: ${target as Hex}`
        } (public and permanent)`
      : remove
        ? `Take back your ${
            label !== undefined
              ? `${label} label`
              : spec.purpose === "property"
                ? spec.key
                : spec.purpose
          } on ${subjectText}`
        : label !== undefined
          ? `Name ${subjectText} "${(spec as { text: string }).text}" (${label})`
          : spec.purpose === "property"
            ? `Set ${spec.key} on ${subjectText} to ${
                spec.text !== undefined ? `"${spec.text}"` : (target as Hex)
              }`
            : spec.purpose === "same"
              ? `${subjectText} is the same as ${otherText}`
              : `${subjectText} is narrower than ${otherText}`;
  const released: ReleasedPointer | undefined =
    release && pointer && decided
      ? {
          keyId: decided,
          target: pointer.head.target,
          ...(pointer.head.targetKind === FILES.targetKind.RECORD
            ? { poll: { kind: "revision", recordId: pointer.head.target as RecordId } }
            : {}),
        }
      : undefined;
  const releaseText = released
    ? `${sameValue ? " (your value already)" : ""}. This save ${released.poll ? "stops following the poll" : "releases the pointer to"} ${released.target}`
    : "";
  const releaseArgs: Record<string, string> = released
    ? { releases: released.keyId, releasedTarget: released.target }
    : {};
  const total = split.parts.length;
  const publications: ChoicePublication[] = [];
  const parts = split.parts.map((part, k): SequencePartInput => {
    const finishes = part.actions.includes(main);
    const typedUnits = typedPartUnits(part.actions, typedSet, typedByPage, k + 1, total);
    const shown: EffectView[] = [
      finishes && spec.purpose === "setting"
        ? {
            code: "settings.setting",
            args: {
              place: subjectId,
              key: spec.keyId,
              name: spec.key,
              action: remove ? "release" : verb === "block" ? "block" : "publish",
              ...(verb === "state" ? { target: target as Hex } : {}),
              ...releaseArgs,
              part: String(k + 1),
              parts: String(total),
              stage: "finish",
            },
            text: `${text}${releaseText}`,
          }
        : finishes && spec.purpose === "property" && label === undefined
          ? {
              code: "tags.property",
              args: {
                subject: subjectId,
                key: spec.keyId,
                name: spec.key,
                remove: String(remove),
                ...(remove ? {} : { target: target as Hex }),
                ...releaseArgs,
                part: String(k + 1),
                parts: String(total),
                stage: "finish",
              },
              text: `${text}${releaseText}`,
            }
          : finishes && spec.purpose !== "setting"
            ? {
                code: spec.purpose === "property" ? "tags.label" : `tags.${spec.purpose}`,
                args: {
                  subject: subjectId,
                  ...(spec.purpose === "property"
                    ? { lang: label as string }
                    : { other: otherId as Hex }),
                  remove: String(remove),
                  ...releaseArgs,
                  part: String(k + 1),
                  parts: String(total),
                  stage: "finish",
                },
                text: `${text}${releaseText}`,
              }
            : {
                code: "tags.register",
                args: {
                  topic: subjectId,
                  part: String(k + 1),
                  parts: String(total),
                  stage: "register",
                },
                text:
                  spec.purpose === "setting"
                    ? `Publish: register ${subjectText} (public and permanent)`
                    : `Register ${subjectText}${otherText ? ` and ${otherText}` : ""}`,
              },
    ];
    // A choice record survives even if a later part fails. Never describe it as mere registration.
    const choices: EffectView[] = [];
    for (const a of part.actions) {
      const choice = choiceActions.get(a);
      if (!choice) continue;
      const { text, id: recordId } = choice;
      publications.push({ part: k + 1, text, recordId: recordId as RecordId });
      choices.push({
        code: "poll.publishText",
        args: {
          author: me,
          recordId,
          text,
          part: String(k + 1),
          parts: String(total),
          stage: "publish",
        },
        text: `Permanently publish poll choice ${JSON.stringify(text)} as ${me} (text/1 ${recordId}), even if a later part fails`,
      });
    }
    const own = finishes || part.actions.some((a) => !typedSet.has(a) && !choiceActions.has(a));
    const effects: EffectView[] = [...choices, ...(own ? shown : []), ...typedUnits.effects];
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
  const core: Core = {
    author: me,
    subject: subject.place,
    choiceTexts: publications,
    repairOnly,
    ...(remove || verb === "block" ? {} : { target: lower(target as Hex) }),
    ...(other
      ? {
          other: {
            words: other.words,
            id: otherId as TopicId,
            ...(other.place.kind === "topic" && other.place.typed
              ? { typed: other.place.typed }
              : {}),
          },
        }
      : {}),
    before,
    ...(released ? { releasesPointer: released } : {}),
    newTopics,
    records,
    typedLabels: kept.review,
    parts: total,
    prompts: { sequential: total, atomicBatch: atomicApprovals(d, parts, gas) },
    gas: { perPart: split.parts.map((p) => p.gas), schedule: gas.model.schedule },
  };
  return { status: "PLANNED", parts, core, basis };
}
