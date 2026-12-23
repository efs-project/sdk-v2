// SPDX-License-Identifier: MIT
/**
 * `@efs/sdk/tags`: topics, tags and homes (the tag release). Pure ids and the chain's word and text grammars, the tag
 * planners (registration before the tag, the 16-bit number, pricing by the gas model's tag rows), and the topic
 * readers' views (Mine, Everyone, Raw; exact or roll-up) with the page laws: a short page is never the end, and
 * repeats are removed by thing across pages. Topic statements: planLabel, planSame, planBroader, and the names they
 * give (labelOf, displayName, topicName) under a Lens. Properties: planProperty, propertyOf, propertiesAt (any key on any node: a
 * place, a home, a file, a folder or a record; a label is the property label:<lang>). A setting decided by a poll:
 * decidedByKey (the pointer key D(K)), effectiveProperty (what K is for this reader, pointers and masks included),
 * nameToShow and planReleaseDecidedBy; an integration's createPollReader opens and counts the poll. positionsAt: a Lens's listing of any (purpose, subject), purpose-generic.
 * subFolders: a place's sub-folders under a Lens (folder marks: marked, hidden, unmarked; the root as a parent).
 * planNewFolder and planFolderMark (unmark, "not this", unhide): the folder-mark writers.
 * Texts at a topic: planTextTag (a text/1 record tagged at a topic, in one save), textsAt (a page of them) and
 * textAuthorsAt (a text's authors, a page at a time: reads on from a row's authorsNext); textsOf reads texts by their
 * record ids (no Lens filters them); fitText cuts a text to a byte budget between grapheme clusters, for display and
 * for fitting a field.
 * See docs/design/tags-0.1.md.
 */

export type { FolderWord, NoFolderWord } from "../names/folder-word.js";
export { folderWord } from "../names/folder-word.js";
export { nameLanguage, nameLanguages } from "../names/languages.js";
export type { TagAt, TagAtOpts } from "./at.js";
export { tagAt } from "./at.js";
export type {
  AuthorityRole,
  ConfigAuthorities,
  ConfigBlock,
  ConfigOpts,
  ConfigResult,
  ConfigSource,
  LensAtOpts,
  LensAtResult,
  ReadOrder,
  Spliced,
  ViewOpts,
} from "./config.js";
export {
  AUTHORITY_ROLES,
  applyViewSources,
  COMMUNITY_KEY,
  LENS_LIST_KEY,
  lensAt,
  loadConfig,
  loadView,
  placeRefId,
  placesUp,
  VIEW_KEY,
} from "./config.js";
export type {
  DecisionEffect,
  DecisionSubject,
  DecisionValue,
  EffectiveOpts,
  EffectivePlace,
  EffectiveResult,
  NameToShowOpts,
  NameToShowResult,
  PollDecision,
  PollReader,
  PollReading,
} from "./decided.js";
export { effectiveProperty, MOST_VOTES_RULE, mostVotes, nameToShow } from "./decided.js";
export type {
  FileName,
  FileNameInput,
  FileNameRow,
  FileNamesOpts,
  FileNamesResult,
} from "./filenames.js";
export { fileNames } from "./filenames.js";
export type { NameView, ShownInView } from "./in-view.js";
export type {
  DecidedByKey,
  NamedKeyForm,
  NamedKeyRefusal,
  PropertyKeyBytes,
  PropertyKeyInput,
  PropertyRoleId,
  ResolvedPropertyKey,
} from "./keyform.js";
export {
  decidedByKey,
  FRONTPAGE_KEY,
  namedKeyForm,
  resolvePropertyKey,
  THEME_KEY,
  THUMBNAIL_KEY,
} from "./keyform.js";
export type { LensTagsOpts, ThingTagRow, ThingTagsPage } from "./lenstags.js";
export { lensTagsOf } from "./lenstags.js";
export type { NamedPlace, TopicNamesResult, TopicNamesRow } from "./many-names.js";
export { topicNames } from "./many-names.js";
export type {
  FolderAct,
  FolderInput,
  FolderLabelReview,
  FolderMarkReview,
  FolderPlanResult,
  FolderReview,
  NewFolderInput,
  NewFolderPlanOpts,
} from "./marks.js";
export {
  folderRefusal,
  markAction,
  markRow,
  notThisAction,
  planFolderMark,
  planNewFolder,
  unmarkAction,
} from "./marks.js";
export type {
  MergedCursor,
  MergedHow,
  MergedItemsOpts,
  MergedList,
  MergedPage,
  MergedRow,
  MissingList,
} from "./merged.js";
export { topicItemsMerged } from "./merged.js";
export type {
  DisplayNameOpts,
  DisplayNameResult,
  HiddenLabel,
  Label,
  LabelResult,
  NameOpts,
  NameSource,
  PassedOver,
  SegmentName,
  ShownName,
  TooLongName,
  TopicNameResult,
  UnusableLabel,
} from "./names.js";
export { displayName, displayNameText, labelOf, NAME_SOURCE, topicName } from "./names.js";
export { DEFAULT_TAG_BUDGET } from "./paging.js";
export type {
  PositiveTagPlanOpts,
  TagInput,
  TagPlace,
  TagPlanOpts,
  TagPlanResult,
  TagRefusal,
  TagReview,
  TagStatementReview,
  TagTarget,
} from "./plan.js";
export { planDeny, planTag, planUntag } from "./plan.js";
export type {
  PositionRow,
  PositionsAtOpts,
  PositionsCoverage,
  PositionsCursor,
  PositionsPage,
  PositionsPolicy,
  PositionTargetKind,
} from "./positions.js";
export { LIST_MAX_BUDGET, positionsAt } from "./positions.js";
export type {
  PropertiesAtOpts,
  PropertiesPage,
  PropertyAuthorsResult,
  PropertyFound,
  PropertyOpts,
  PropertyResult,
  PropertyRow,
  PropertySubject,
  PropertyValue,
  PropertyValueRead,
} from "./properties.js";
export { propertiesAt, propertyAuthors, propertyOf } from "./properties.js";
export type {
  CountResult,
  Decider,
  FiledRow,
  LookupCursor,
  LookupPage,
  PlaceCountRow,
  PlacesOpts,
  ScanStatus,
  ThingKind,
  TopicCursor,
  TopicItemsOpts,
  TopicPage,
  TopicPathResult,
  TopicPlace,
  TopicRow,
  TopicView,
} from "./read.js";
export {
  authorCount,
  placeCount,
  placeId,
  tagsOf,
  topicChildren,
  topicItems,
  topicPath,
  wordPage,
} from "./read.js";
export type {
  BroaderInput,
  DecidedByInput,
  LabelInput,
  LabelPlanOpts,
  PropertyInput,
  PropertyPlanResult,
  PropertyReview,
  PropertySubjectView,
  SameInput,
  SettingInput,
  SettingPlanResult,
  SettingReview,
  TextNotPublished,
  TopicStatementPlanResult,
  TopicStatementReview,
} from "./statements.js";
export {
  langTag,
  planBroader,
  planLabel,
  planProperty,
  planReleaseDecidedBy,
  planSame,
  planSetting,
} from "./statements.js";
export type {
  SubfolderGroup,
  SubfolderMine,
  SubfolderParent,
  SubfolderRow,
  SubfoldersCursor,
  SubfoldersOpts,
  SubfoldersPage,
  SubfoldersTally,
} from "./subfolders.js";
export {
  PINNED_BIT,
  ROOT_PLACE,
  ROOT_PLACE_WORD,
  SUBFOLDER,
  SUBFOLDER_WORD,
  subFolders,
  TAGS_ARE_DATA_INSIDE,
} from "./subfolders.js";
export type {
  BroaderResult,
  Joined,
  Related,
  SynonymOpts,
  SynonymsResult,
  WordSynonyms,
} from "./synonyms.js";
export { topicBroader, topicSynonyms } from "./synonyms.js";
export type {
  FittedText,
  TextAuthorsOpts,
  TextRefusal,
  TextRefusalCode,
  TextRow,
  TextsOpts,
  TextsPage,
  TextTagInput,
  TextTagPlanResult,
  TextTagReview,
  UnreadableText,
} from "./texts.js";
export {
  fitText,
  planTextTag,
  TEXT_MAX_BYTES,
  textAuthorsAt,
  textBytes,
  textsAt,
} from "./texts.js";
export type { TextGrammarRefusal, TextOf, TextsOfResult } from "./texts-by-id.js";
export { textsOf } from "./texts-by-id.js";
export type { GrammarCheck, TopicId, TopicTypes } from "./topics.js";
export {
  blockAction,
  broaderAction,
  checkText,
  checkWord,
  childId,
  denyAction,
  homeId,
  labelActions,
  labelKey,
  numberOf,
  pathId,
  pathIds,
  propertyAction,
  propertyKey,
  registerPathActions,
  releaseAction,
  sameAction,
  strengthOf,
  tagAction,
  textRecordAction,
  textRecordId,
  topicTypesOf,
  untagAction,
  wordPageId,
} from "./topics.js";
export type { TypedWordRefusal } from "./typed.js";
export type { TypedLabelReview } from "./typedlabels.js";
export { TYPED_EFFECT, TYPED_LANG } from "./typedlabels.js";
