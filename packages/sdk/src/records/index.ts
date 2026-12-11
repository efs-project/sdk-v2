// SPDX-License-Identifier: MIT
/**
 * `@efs/sdk/records`: layer 1, the DATA layer. Publish records of any Type (planPublishRecords: typed references,
 * checked at one block, each Type's own rule asked by simulation before anything is signed) and read records of any
 * Type back by id (readRecords: Type, body, references and header, every body checked against its id; absent proven
 * apart from unknown). Record lists: `recordsReferencing` (records of a Type whose typed reference in one slot is one
 * record, every author) and `recordsOfType` (every record of a Type, once), the index's generic lists, kept from
 * genesis for every Type. No Files, folder or tag meaning: those live in `@efs/sdk/files` and `@efs/sdk/tags`. A
 * record has no author: the same bytes of the same Type are one record whoever published them. See
 * docs/design/api-0.1.md, "Record lists".
 */

export type {
  RecordListCoverage,
  RecordListCursor,
  RecordListOf,
  RecordListOpts,
  RecordListOrder,
  RecordListPage,
  RecordListRow,
  ReferenceQuery,
} from "./lists.js";
export { RECORD_LIST_PAGE_MAX, recordsOfType, recordsReferencing } from "./lists.js";
export type {
  PublishRecordReview,
  PublishRecordsInput,
  PublishRecordsOpts,
  PublishRecordsResult,
  PublishRecordsReview,
  RecordInput,
  RecordRefusal,
  RecordRefusalCode,
} from "./publish.js";
export { planPublishRecords } from "./publish.js";
export type { RecordRow, RecordsRead } from "./read.js";
export { readRecords } from "./read.js";
