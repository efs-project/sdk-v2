// SPDX-License-Identifier: MIT
/**
 * `@efs/sdk/records`: the data layer, records of any Type, below files and tags. Record lists: `recordsReferencing`
 * (records of a Type whose typed reference in one slot is one record, every author) and `recordsOfType` (every record
 * of a Type, once), the index's generic lists, kept from genesis for every Type. See docs/design/api-0.1.md, "Record
 * lists".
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
