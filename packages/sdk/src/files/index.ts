// SPDX-License-Identifier: MIT
/**
 * `@efs/sdk/files`: verified byte reads (open a file, read ranges or the whole file, or stream verified chunks; or
 * readPath, readText and readJson by path in one call), a
 * revision's history (revisionHistory: its parent chain, newest first), and
 * the edit planner (planEditFile: a new revision of an existing file, for writer.runSequence; revisionOf makes its
 * `base` from the OpenedFile being edited), planAdoptRevision (make an existing revision, anyone's, your version of the
 * file: one HEAD bind, nothing published), and normalizeMediaType
 * (the check planning applies to a declared media type, for validating one as it is typed).
 * Folders, homes (an address as a folder parent, HomeRef) and shared paths (a registered topic, PathRef): listFolder, lookupEntry and resolvePath read one under
 * a Lens (walkFolder and listFolderAll read every page of a listing), always from a parent the caller names, and openHome / openPath open a home link
 * (openPlaceLink a shared-path link); a Lens ending with the everyone token reads a file at a path from anyone where the
 * Lens's authors are silent (EveryoneOpts: a budget, and a cursor to read on);
 * planCreateFile, planCreateFolder, planMoveEntries, planRemoveEntries, planRestoreEntries, planUnhideEntries and
 * planLinkEntries (a hardlink: one more entry for an existing file) plan the writer's own entries, and planHideEntries hides other authors' entries for views that put the writer first, for
 * writer.runSequence.
 */

export type {
  AdoptPlanResult,
  AdoptReview,
  AdoptRevisionInput,
  AdoptRevisionOpts,
} from "./adopt.js";
export { planAdoptRevision } from "./adopt.js";
export type {
  Authorship,
  AuthorshipResult,
  AuthorshipRow,
  AuthorshipWhy,
} from "./authorship.js";
export { revisionAuthorship } from "./authorship.js";
export type {
  ByteGrade,
  ByteRangeResult,
  BytesOpts,
  FileRef,
  Location,
  LocationAttempt,
  OpenedFile,
  OpenResult,
  ReadOpts,
  RevisionRef,
} from "./bytes.js";
export { openFile, readBytes, readRange, SPAN_READS_PER_CHUNK } from "./bytes.js";
export type {
  EditFileInput,
  EditFileOpts,
  EditLayout,
  EditPlanResult,
  EditReview,
  ExternalContent,
} from "./edit.js";
export { planEditFile } from "./edit.js";
export type {
  CreateFileInput,
  CreateFilePlanResult,
  CreateFileReview,
  CreateFolderInput,
  CreateFolderReview,
  EntryRefusal,
  FolderPlanOpts,
  FolderPlanResult,
  FolderReviewBase,
  HideEntriesInput,
  HideReview,
  HideReviewItem,
  LensView,
  LinkEntriesInput,
  LinkReview,
  LinkReviewItem,
  MoveEntriesInput,
  MoveInput,
  MoveReview,
  MoveReviewItem,
  RemoveEntriesInput,
  RemoveReview,
  RemoveReviewItem,
  RestoreEntriesInput,
  RestoreEntriesOpts,
  RestoreReview,
  RestoreReviewItem,
  UnhideEntriesInput,
  UnhideReview,
  UnhideReviewItem,
} from "./entries.js";
export {
  planCreateFile,
  planCreateFolder,
  planHideEntries,
  planLinkEntries,
  planMoveEntries,
  planRemoveEntries,
  planRestoreEntries,
  planUnhideEntries,
} from "./entries.js";
export type { CursorBasis, EveryoneCursor, EveryoneOpts } from "./everyone.js";
export { DEFAULT_EVERYONE_BUDGET } from "./everyone.js";
export type {
  FolderName,
  FolderNameInput,
  FolderNameRow,
  FolderNamesOpts,
  FolderNamesResult,
} from "./foldernames.js";
export { folderNames } from "./foldernames.js";
export type {
  EntryCandidate,
  EntryKind,
  EntryLookup,
  EntryRef,
  EntryTarget,
  FolderCoverage,
  FolderCursor,
  FolderPage,
  FolderRef,
  FolderRow,
  HomeOpen,
  HomeRef,
  ListFolderOpts,
  ObjectOpen,
  OpenPathOpts,
  ParentRef,
  PathOpen,
  PathRef,
  PathResolution,
  PathStep,
  ResolvePathOpts,
  SelectedEntry,
} from "./folders.js";
export {
  listFolder,
  lookupEntry,
  openHome,
  openObject,
  openPath,
  resolvePath,
} from "./folders.js";
export type { HistoryCoverage, HistoryOpts, RevisionHistory } from "./history.js";
export { MAX_HISTORY_PAGE, revisionHistory } from "./history.js";
export type {
  AddLocationInput,
  AddLocationOpts,
  AddLocationPlanResult,
  AddLocationReview,
  RetrievalCheck,
  RetrievalInput,
  RetrievalOpts,
  WithdrawLocationInput,
  WithdrawLocationOpts,
  WithdrawLocationPlanResult,
  WithdrawLocationRefusal,
  WithdrawLocationReview,
} from "./location.js";
export { checkRetrieval, planAddLocation, planWithdrawLocation } from "./location.js";
export type { MediaTypeCheck } from "./media.js";
export { MAX_MEDIA_TYPE_BYTES, normalizeMediaType } from "./media.js";
export type { OpenPlaceOpts, PlaceCursor, PlaceOpen } from "./places.js";
export { openPlaceLink } from "./places.js";
export type { JsonRead, PathInput, PathRead, ReadPathOpts, TextRead } from "./read.js";
export { readJson, readPath, readText } from "./read.js";
export type { ReadmeInput } from "./readme.js";
export { findReadme, planReadme, README_NAME } from "./readme.js";
export { revisionOf } from "./refs.js";
export type {
  HistoryResume,
  HistoryWalkOpts,
  LastBound,
  ListRemovedOpts,
  RemovedCursor,
  RemovedPage,
  RemovedRow,
} from "./removed.js";
export { HISTORY_WALK_VERSIONS, listRemoved, MAX_HISTORY_VERSIONS } from "./removed.js";
export type {
  OtherLocation,
  OtherLocations,
  OtherLocationsCoverage,
  OtherLocationsOpts,
} from "./siblings.js";
export { MAX_SIBLINGS, otherLocations } from "./siblings.js";
export type { FileChunks, StreamFailure, StreamOpts } from "./stream.js";
export { fileChunks } from "./stream.js";
export type { UnverifiedChunks, UnverifiedOpts, UnverifiedResult } from "./unverified.js";
export { unverifiedChunks } from "./unverified.js";
export type {
  FileVersion,
  FileVersionsCursor,
  FileVersionsOpts,
  FileVersionsResult,
  LensVersion,
  PublicVersions,
  VersionsDecision,
} from "./versions.js";
export { fileVersions, MAX_VERSIONS_PAGE } from "./versions.js";
export type { FolderAll, ListFolderAllOpts } from "./walk.js";
export { listFolderAll, MAX_FOLDER_ALL_ROWS, walkFolder } from "./walk.js";
