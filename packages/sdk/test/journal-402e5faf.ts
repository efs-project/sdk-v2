// SPDX-License-Identifier: MIT
// Back-compat for issue 90: the rules the 402e5faf SDK reads a journal by, frozen here so a test can apply them to
// what this code writes (test/discard-owner-lock.test.ts, test/journal.browser.test.ts). Do not change them to match
// newer code: they are what a tab still running that SDK does.
import type { AttemptRecord } from "../src/actions/journal.ts";
import type { Plan } from "../src/actions/types.ts";
import { fromJson } from "../src/core/json.ts";

// A frozen copy of the 402e5faf reader's rules: what a tab still running that SDK reads. Do not edit.
//   packages/sdk/src/actions/journal.ts:109-115 journalScope, :194-198 lockKey, :593-594 isDiscarded,
//   :604-605 isSettled, :613-630 decodeJournalRecord, :558-561 memoryJournal.unresolved (lockKey(r.plan) === lock);
//   packages/sdk/src/node/journal.ts:323-337 unresolved (the same match); packages/sdk/src/web/journal.ts:197 a row's
//   lock at put (lockKey(record.plan)) and :214-218 the lock-index query (test/journal.browser.test.ts runs that one).
export const frozen = {
  journalScope(d: {
    chainId: unknown;
    realmId: unknown;
    ledger: unknown;
    genesisBlockHash?: unknown;
  }) {
    const chain = d.genesisBlockHash ? `${d.chainId}@${d.genesisBlockHash}` : `${d.chainId}`;
    return `efs:${chain}:${d.realmId}:${d.ledger}`.toLowerCase();
  },
  lockKey(plan: {
    chainId: unknown;
    realmId: unknown;
    ledger: unknown;
    genesisBlockHash?: unknown;
    account: unknown;
  }) {
    return `${frozen.journalScope(plan)}:${plan.account}`.toLowerCase();
  },
  isDiscarded: (r: { discarded?: unknown }): boolean =>
    typeof (r.discarded as { at?: unknown } | null | undefined)?.at === "number",
  isSettled: (r: { stage: string; final?: boolean }): boolean =>
    ["COMMITTED", "NOT_COMMITTED_PROVEN", "NOT_SENT"].includes(r.stage) &&
    !(r.stage === "COMMITTED" && r.final === false),
  decodeJournalRecord(text: string): AttemptRecord {
    const o = fromJson(text) as Partial<AttemptRecord> | null;
    if (
      o?.schema !== "efs-sdk-attempt/1" ||
      typeof o.planId !== "string" ||
      typeof o.stage !== "string" ||
      !o.plan ||
      !Array.isArray(o.history)
    )
      throw new Error("not an efs-sdk-attempt/1 journal record");
    return o as AttemptRecord;
  },
  unresolved: (records: readonly AttemptRecord[], lock: string) =>
    records.filter(
      (r) => !frozen.isSettled(r) && frozen.lockKey(r.plan as unknown as Plan) === lock,
    ),
};

/** The 402e5faf IndexedDB journal's lock-index query (web/journal.ts:214-218), on a database by name. */
export async function frozenIdbUnresolved(name: string, lock: string): Promise<AttemptRecord[]> {
  const db = await new Promise<IDBDatabase>((ok, no) => {
    const r = indexedDB.open(name);
    r.onsuccess = () => ok(r.result);
    r.onerror = () => no(r.error);
  });
  try {
    const t = db.transaction("attempts", "readonly");
    const rows = await new Promise<{ json: string }[]>((ok, no) => {
      const q = t.objectStore("attempts").index("lock").getAll(lock);
      q.onsuccess = () => ok(q.result as { json: string }[]);
      q.onerror = () => no(q.error);
    });
    return rows.map((r) => frozen.decodeJournalRecord(r.json)).filter((r) => !frozen.isSettled(r));
  } finally {
    db.close();
  }
}
