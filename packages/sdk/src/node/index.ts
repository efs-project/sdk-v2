// SPDX-License-Identifier: MIT
/** `@efs/sdk/node`: Node-only adapters (`node` export condition only): a file journal, and the mock Bee over HTTP. */

export type { ServedMockBee } from "./bee.js";
export { serveMockBee } from "./bee.js";
export type { FileJournalOptions } from "./journal.js";
export { fileJournal } from "./journal.js";
