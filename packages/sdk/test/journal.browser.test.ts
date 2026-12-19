// SPDX-License-Identifier: MIT
// The IndexedDB journal in a real browser: real IndexedDB, real Web Locks.
import { describe, expect, it } from "vitest";
import deployment from "../fixtures/rpc/deployment.json" with { type: "json" };
import { createWriter } from "../src/actions/index.ts";
import { encodeJournalRecord, lockKey } from "../src/actions/journal.ts";
import { createEfs } from "../src/client.ts";
import { indexedDbJournal } from "../src/web/journal.ts";
import { frozen, frozenIdbUnresolved } from "./journal-402e5faf.ts";
import { journalContract, SAMPLE, variant } from "./journal-contract.ts";

let n = 0;
let current = "";
journalContract(
  "indexedDB",
  () => {
    current = `efs-test-${Date.now()}-${n++}`;
    return indexedDbJournal({ name: current });
  },
  { reopen: () => indexedDbJournal({ name: current }) },
);

describe("indexedDB journal specifics", () => {
  it("uses Web Locks, so the lock spans every tab and worker of the origin", async () => {
    const a = indexedDbJournal({ name: `efs-test-locks-${Date.now()}` });
    const b = indexedDbJournal({ name: `efs-test-locks-other-${Date.now()}` });
    expect(a.crossContext).toBe(true);
    // Two journals (even over different databases) share the origin's lock space, as two tabs would.
    let release = (): void => {};
    const held = a.withLock(
      "efs:test:shared",
      false,
      () => new Promise<void>((r) => (release = r)),
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(await b.withLock("efs:test:shared", false, async () => "b")).toBe("BUSY");
    release();
    await held;
    expect(await b.withLock("efs:test:shared", false, async () => "b")).toBe("b");
  });
});

describe("indexedDB journal on a fresh origin", () => {
  const listed = async (name: string) => (await indexedDB.databases()).some((d) => d.name === name);
  it("reads and locks create no database; the first put does", async () => {
    const name = `efs-test-guest-${Date.now()}`;
    const j = indexedDbJournal({ name });
    expect(await j.unresolved("efs:1:0x0:0x0:0x0")).toEqual([]);
    expect(await j.get(SAMPLE.planId)).toBeUndefined();
    expect(await j.withLock("efs:test:guest", false, async () => "locked")).toBe("locked");
    expect(await listed(name)).toBe(false);
    await j.put(SAMPLE);
    expect(await listed(name)).toBe(true);
    expect((await j.get(SAMPLE.planId))?.stage).toBe(SAMPLE.stage);
  });
  it("a reader that found nothing still sees a database another context creates later", async () => {
    const name = `efs-test-late-${Date.now()}`;
    const reader = indexedDbJournal({ name });
    expect(await reader.get(SAMPLE.planId)).toBeUndefined();
    await indexedDbJournal({ name }).put(SAMPLE); // "another tab"
    expect((await reader.get(SAMPLE.planId))?.planId).toBe(SAMPLE.planId);
  });
});

describe("indexedDbByteStore", () => {
  it("persists verified bytes across instances, stays under its cap, and creates nothing on reads", async () => {
    const { indexedDbByteStore } = await import("../src/web/cache.ts");
    const name = `efs-test-cache-${Date.now()}`;
    const k = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as `0x${string}`;
    const a = indexedDbByteStore({ name, maxBytes: 100 });
    expect(await a.get(k(1))).toBeUndefined();
    expect((await indexedDB.databases()).some((d) => d.name === name)).toBe(false);
    const tick = () => new Promise((r) => setTimeout(r, 5)); // distinct "last used" times
    await a.put(k(1), new Uint8Array(40).fill(1));
    await tick();
    await a.put(k(2), new Uint8Array(40).fill(2));
    await tick();
    const b = indexedDbByteStore({ name, maxBytes: 100 });
    expect((await b.get(k(1)))?.[0]).toBe(1); // a fresh instance (a reload) sees it, and 1 is now the most recent
    await tick();
    await a.put(k(3), new Uint8Array(40).fill(3)); // over 100: the least recently used (2) goes
    const c = indexedDbByteStore({ name, maxBytes: 100 });
    expect(await c.get(k(2))).toBeUndefined();
    expect((await c.get(k(3)))?.[0]).toBe(3);
    await c.clear();
    expect(await c.get(k(3))).toBeUndefined();
  });
});

describe("indexedDB journal v1 → v2", () => {
  it("keeps every v1 attempt, reads sequences as empty on v1, and upgrades on the first sequence write", async () => {
    const name = `efs-test-v1-${Date.now()}`;
    // A database written by the v1 SDK: only the attempts store.
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.open(name, 1);
      req.onupgradeneeded = () => {
        const store = req.result.createObjectStore("attempts", { keyPath: "planId" });
        store.createIndex("lock", "lock", { unique: false });
        store.put({
          planId: SAMPLE.planId,
          lock: lockKey(SAMPLE.plan),
          stage: SAMPLE.stage,
          json: encodeJournalRecord(SAMPLE),
        });
      };
      req.onsuccess = () => {
        req.result.close();
        resolve();
      };
      req.onerror = () => reject(req.error);
    });
    const j = indexedDbJournal({ name });
    expect((await j.get(SAMPLE.planId))?.stage).toBe(SAMPLE.stage);
    expect(await j.openSequences(lockKey(SAMPLE.plan))).toEqual([]); // v1: no sequences store, and none created
    await j.putSequence({
      schema: "efs-sdk-sequence/1",
      sequenceId: `0x${"5e".repeat(32)}`,
      lock: lockKey(SAMPLE.plan),
      chainId: SAMPLE.plan.chainId,
      realmId: SAMPLE.plan.realmId,
      ledger: SAMPLE.plan.ledger,
      account: SAMPLE.plan.account,
      parts: [],
      state: "NOT_STARTED",
      history: [],
    });
    const fresh = indexedDbJournal({ name });
    expect((await fresh.get(SAMPLE.planId))?.stage).toBe(SAMPLE.stage); // the v1 attempt survived the upgrade
    expect((await fresh.openSequences(lockKey(SAMPLE.plan))).length).toBe(1);
    const dbs = await indexedDB.databases();
    expect(dbs.find((d) => d.name === name)?.version).toBe(2);
  });
});

describe("indexedDB journal: conditional writes (issue 82, docs/adr/0006)", () => {
  it("replaceIf writes only over the record it names, in one transaction: exactly one of two racers wins", async () => {
    const name = `efs-test-cas-${Date.now()}`;
    const a = indexedDbJournal({ name });
    const b = indexedDbJournal({ name }); // another tab on the same database
    await a.put(SAMPLE);
    const read = (await a.get(SAMPLE.planId)) as typeof SAMPLE;
    const one = { ...read, stage: "SUBMITTED" as const };
    const two = { ...read, discarded: { at: 7 } };
    const won = await Promise.all([a.replaceIf?.(read, one), b.replaceIf?.(read, two)]);
    expect(won.filter(Boolean)).toHaveLength(1);
    const now = await a.get(SAMPLE.planId);
    expect(encodeJournalRecord(now as typeof SAMPLE)).toBe(encodeJournalRecord(won[0] ? one : two));
    // A stale expectation (the record moved on) writes nothing.
    expect(await b.replaceIf?.(read, { ...read, stage: "NOT_SENT" })).toBe(false);
    expect(await a.replaceIf?.(undefined, read)).toBe(false); // not absent
  });

  it("without Web Locks (a non-secure context) the conditional write is still atomic", async () => {
    const nav = navigator as unknown as Record<string, unknown>;
    Object.defineProperty(nav, "locks", { value: undefined, configurable: true });
    try {
      const name = `efs-test-cas-nolocks-${Date.now()}`;
      const a = indexedDbJournal({ name });
      const b = indexedDbJournal({ name });
      expect(a.crossContext).toBe(false);
      const seq = {
        schema: "efs-sdk-sequence/1" as const,
        sequenceId: SAMPLE.planId,
        lock: lockKey(SAMPLE.plan),
        chainId: SAMPLE.plan.chainId,
        realmId: SAMPLE.plan.realmId,
        ledger: SAMPLE.plan.ledger,
        account: SAMPLE.plan.account,
        parts: [],
        state: "NOT_STARTED" as const,
        history: [],
      };
      expect(await a.replaceSequenceIf?.(undefined, seq)).toBe(true);
      const read = await a.getSequence(seq.sequenceId);
      const won = await Promise.all([
        a.replaceSequenceIf?.(read, { ...seq, state: "ABANDONED" }),
        b.replaceSequenceIf?.(read, { ...seq, state: "PARTIAL" }),
      ]);
      expect(won.filter(Boolean)).toHaveLength(1);
    } finally {
      delete nav["locks"];
    }
  });
});

describe("indexedDB journal without Web Locks: paid steps are refused (PR 83 hold, change 2)", () => {
  it("runSequence, send and run are refused before any plan is assigned or the wallet is asked; reads work", async () => {
    const nav = navigator as unknown as Record<string, unknown>;
    Object.defineProperty(nav, "locks", { value: undefined, configurable: true });
    try {
      const journal = indexedDbJournal({ name: `efs-test-refuse-${Date.now()}` });
      expect(journal.crossContext).toBe(false);
      const efs = createEfs({ rpcs: ["http://127.0.0.1:9/"], deployment: deployment as never });
      let requests = 0;
      const provider = {
        async request(): Promise<unknown> {
          requests++;
          throw Object.assign(new Error("no wallet in this test"), { code: 4900 });
        },
      };
      const plan = { ...SAMPLE.plan, genesisBlockHash: efs.deployment.genesisBlockHash };
      const writer = await createWriter(efs, {
        authorizer: { kind: "eip1193", profile: "direct", provider, account: plan.account },
        journal,
      });
      const refused = { reason: { code: "JOURNAL_NOT_EXCLUSIVE", retry: "never" } };
      expect(
        await writer.runSequence([{ actions: [], bodies: [], effects: [{ code: "t", args: {} }] }]),
      ).toMatchObject({ state: "NOT_STARTED", ...refused });
      expect(await writer.send(plan as never)).toMatchObject({ status: "NOT_SENT", ...refused });
      expect(await writer.run(plan as never)).toMatchObject({ send: { status: "NOT_SENT" } });
      expect(requests).toBe(0);
      // Reads: nothing was written, and the journal still answers.
      expect(await writer.pending()).toEqual([]);
      expect(await writer.pendingSequences()).toEqual([]);
      expect(await journal.openSequences()).toEqual([]);
      journal.close();
    } finally {
      delete nav["locks"];
    }
  });
});

describe("indexedDB journal: issue 90 discards read by the 402e5faf reader (15)", () => {
  it("rows this code writes decode under the old rules, the old lock-index query finds the owned ones as discarded, and reading rewrites nothing", async () => {
    const name = `efs-test-402e5faf-${Date.now()}`;
    const j = indexedDbJournal({ name });
    const lock = lockKey(SAMPLE.plan);
    const owned = variant(SAMPLE, 0x901, { stage: "SUBMITTED", discarded: { at: 1, lock } });
    // A part whose plan lock fields are damaged, discarded under its save's lock: its row is keyed on that lock.
    const { chainId: _c, ...bad } = { ...SAMPLE.plan, id: owned.planId };
    void _c;
    const part = {
      ...variant(SAMPLE, 0x902, { stage: "SUBMITTED", discarded: { at: 2, lock } }),
      plan: bad as unknown as typeof SAMPLE.plan,
    };
    const later = variant(SAMPLE, 0x903, {
      stage: "SUBMITTED",
      discarded: {
        at: 3,
        lock,
        cleared: { by: "ADMITTED", at: { blockNumber: 7n, blockHash: `0x${"d7".repeat(32)}` } },
        hidden: { at: 4 },
      },
    } as never);
    for (const r of [owned, part, later]) await j.put(r);
    j.close();
    const texts = async () =>
      Promise.all(
        [owned, part, later].map(async (r) =>
          encodeJournalRecord((await j.get(r.planId)) as typeof r),
        ),
      );
    const before = await texts();
    const found = await frozenIdbUnresolved(name, lock);
    expect(found.map((r) => r.planId).sort()).toEqual(
      [owned.planId, part.planId, later.planId].sort(),
    );
    for (const r of found) expect(frozen.isDiscarded(r)).toBe(true); // every old consumer skips it (send.ts:891, :973)
    expect(await frozenIdbUnresolved(name, frozen.lockKey(part.plan as never))).toEqual([]);
    expect(await texts()).toEqual(before);
  });
});
