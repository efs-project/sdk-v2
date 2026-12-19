// SPDX-License-Identifier: MIT
// One owner per save, offline (efs-project/sdk-v2 issues 81 and 82; docs/adr/0006). A split save's record used to be
// read once, carried through `advance` and written back whole with no lock, so a second call on the save (an abandon,
// a background check, a second resume) could be overwritten, or overwrite. Now every call that changes a save holds
// the save's own lock (sequenceLockKey) for the whole call, and every write of the record is conditional on the copy
// it read; a competing call answers BUSY at once: the save as last recorded, no wallet asked, nothing written.
//
// The interleavings are exact: a journal wrapper (journal-gate.ts) holds one chosen call until the test releases it.
// Each journal kind runs with two handles on one store: two wrappers over one memoryJournal (two calls in one page),
// and two fileJournal handles over one directory (two processes, or a page reopened), plus a reopen after the race.
// Offline: nothing here reaches a chain; a part that is planned fails at once (the endpoint is unreachable).
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  createWriter,
  type Journal,
  lockKey,
  memoryJournal,
  openJournal,
} from "../src/actions/index.ts";
import type { AttemptRecord, SequencePart, SequenceRecord } from "../src/actions/journal.ts";
import { noteReceipt } from "../src/actions/receipt.ts";
import { partsHashOf } from "../src/actions/sequence.ts";
import type { Plan } from "../src/actions/types.ts";
import { createEfs } from "../src/client.ts";
import type { Hex } from "../src/core/hex.ts";
import { fileJournal } from "../src/node/journal.ts";
import { SAMPLE } from "./journal-contract.ts";
import { gated, type Hold } from "./journal-gate.ts";

const deployment = JSON.parse(
  readFileSync(join(import.meta.dirname, "../fixtures/rpc/deployment.json"), "utf8"),
) as unknown;
// Nothing listens there: a plan fails at once.
const efs = createEfs({ rpcs: ["http://127.0.0.1:9/"], deployment });
const plan0: Plan = { ...SAMPLE.plan, genesisBlockHash: efs.deployment.genesisBlockHash as Hex };
const me = plan0.account;
const LOCK = lockKey(plan0);

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** Two handles on one store, and a reopen (a new handle, as after a reload or a restart). */
interface Store {
  a: Journal;
  b: Journal;
  reopen(): Journal;
  /** The store itself (for seeding and reading back). */
  inner: Journal;
}
const stores: [string, () => Store][] = [
  [
    "memoryJournal",
    () => {
      const inner = memoryJournal();
      return { a: inner, b: inner, reopen: () => inner, inner };
    },
  ],
  [
    "the node journal",
    () => {
      const d = mkdtempSync(join(tmpdir(), "efs-own-"));
      dirs.push(d);
      return {
        a: fileJournal(d),
        b: fileJournal(d),
        reopen: () => fileJournal(d),
        inner: fileJournal(d),
      };
    },
  ],
];

/** A wallet that counts every request (none may come from a BUSY call) and has nothing to sign with. */
function wallet() {
  const w = {
    requests: 0,
    provider: {
      async request(): Promise<unknown> {
        w.requests++;
        throw Object.assign(new Error("unavailable in this test"), { code: 4900 });
      },
    },
  };
  return w;
}
const writerOver = (journal: Journal, w = wallet()) =>
  createWriter(efs, {
    authorizer: { kind: "eip1193", profile: "direct", provider: w.provider, account: me },
    journal,
  });

let n = 0;
/**
 * A save of one part, as this SDK creates it (with the ownership marker) unless `older` (as an SDK before it wrote
 * it); `part` adds to it (a plan id, an owner's mark).
 */
function save(tag: string, part: Partial<SequencePart> = {}, older = false): SequenceRecord {
  const d = efs.deployment;
  const parts: SequencePart[] = [
    {
      actions: [],
      bodies: [],
      effects: [{ code: "test.overwrite-races", args: { tag } }],
      ...part,
    },
  ];
  return {
    schema: "efs-sdk-sequence/1",
    sequenceId:
      `0x${(++n).toString(16).padStart(8, "0")}${Buffer.from(tag.padEnd(28, "-")).toString("hex").slice(0, 56)}` as Hex,
    lock: lockKey({ ...d, account: me }),
    chainId: d.chainId,
    realmId: d.realmId,
    ledger: d.ledger,
    account: me,
    parts,
    partsHash: partsHashOf(parts),
    state: part.planId ? "IN_FLIGHT" : "NOT_STARTED",
    ...(older ? {} : { ownership: 1 as const }),
    history: [{ state: part.planId ? "IN_FLIGHT" : "NOT_STARTED", at: 1 }],
  };
}

/** A plan id that is no attempt's. */
const word = (k: number) => `0x${k.toString(16).padStart(64, "0")}` as Hex;

/** An attempt of the account, its record damaged past recovery (issue 77): SUBMITTED, with a hash. */
function damaged(): AttemptRecord {
  const { principal: _p, nonce: _n, ...rest } = plan0;
  void _p;
  void _n;
  return {
    schema: "efs-sdk-attempt/1",
    planId: plan0.id,
    plan: { ...rest, calldata: "0x" } as unknown as Plan,
    stage: "SUBMITTED",
    txHash: `0x${"ab".repeat(32)}` as Hex,
    history: [{ stage: "SUBMITTED", at: 1 }],
  };
}

/** Resolves when the hold is reached, or rejects after `ms`: a hold the code never reaches fails, never hangs. */
async function within<A>(h: Hold<A>, ms = 3000): Promise<A> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      h.reached,
      new Promise<never>((_, no) => {
        timer = setTimeout(() => no(new Error(`the held call was not reached in ${ms} ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
const settled = <T>(p: Promise<T>) =>
  p.then(
    (v) => v,
    (e: unknown) => e,
  );

describe("issue 81: one owner per save (offline)", () => {
  for (const [name, make] of stores) {
    it(`abandon beside a running resume answers BUSY; once that call ends it abandons for good (${name})`, async () => {
      const s = make();
      const g = gated(s.a);
      const h = gated(s.b);
      const w = wallet();
      const running = await writerOver(g.journal, w);
      const other = await writerOver(h.journal, w);
      const r = save(`abandon-${name}`);
      await s.inner.putSequence(r);

      // The resume owns the save; its first write waits.
      const held = g.hold("putSequence", { match: (x) => x.sequenceId === r.sequenceId });
      const resumed = settled(running.resume(r.sequenceId, { settleMs: 0 }));
      expect((await within(held)).state).toBe("NOT_STARTED");

      // The person abandons meanwhile: BUSY at once, nothing written, nothing undone later.
      const busy = await other.abandon(r.sequenceId);
      expect(busy).toMatchObject({
        state: "NOT_STARTED",
        reason: { code: "BUSY", retry: "transient" },
      });
      expect(h.writes()).toBe(0);
      expect(w.requests).toBe(0);

      held.release();
      await resumed;
      // Then the abandon goes through, and nothing later brings the save back.
      expect(await other.abandon(r.sequenceId)).toMatchObject({ state: "ABANDONED" });
      expect(await running.resume(r.sequenceId)).toMatchObject({ state: "ABANDONED" });
      const reopened = await writerOver(s.reopen(), w);
      expect((await reopened.pendingSequences()).map((p) => p.sequenceId)).toEqual([]);
      expect((await s.inner.getSequence(r.sequenceId))?.state).toBe("ABANDONED");
      expect(w.requests).toBe(0);
    });

    it(`a resume beside a running abandon answers BUSY, and never undoes it (${name})`, async () => {
      const s = make();
      const g = gated(s.a);
      const h = gated(s.b);
      const w = wallet();
      const abandoning = await writerOver(g.journal, w);
      const other = await writerOver(h.journal, w);
      const r = save(`undo-${name}`);
      await s.inner.putSequence(r);

      const held = g.hold("putSequence", {
        match: (x) => x.sequenceId === r.sequenceId && x.state === "ABANDONED",
      });
      const done = abandoning.abandon(r.sequenceId);
      await within(held);
      for (const late of [
        () => other.resume(r.sequenceId, { settleMs: 0 }),
        () => other.reconcileSequence(r.sequenceId),
        () => openJournal(efs, { journal: h.journal }).reconcileSequence(r.sequenceId),
      ])
        expect(await late()).toMatchObject({ state: "NOT_STARTED", reason: { code: "BUSY" } });
      expect(h.writes()).toBe(0);
      held.release();
      expect(await done).toMatchObject({ state: "ABANDONED" });
      expect(await other.resume(r.sequenceId, { settleMs: 0 })).toMatchObject({
        state: "ABANDONED",
      });
      expect((await s.reopen().getSequence(r.sequenceId))?.state).toBe("ABANDONED");
      expect(w.requests).toBe(0);
    });

    it(`every competing call answers BUSY at once, from the save as recorded, and changes nothing (${name})`, async () => {
      const s = make();
      const g = gated(s.a);
      const h = gated(s.b);
      const w = wallet();
      const owner = await writerOver(g.journal, w);
      const other = await writerOver(h.journal, w);
      // A save whose one part is an attempt damaged past recovery (so discard would mark it).
      const r = save(`busy-${name}`, { planId: plan0.id, ownedPlanId: plan0.id });
      await s.inner.putSequence(r);
      await s.inner.put(damaged());

      const held = g.hold("putSequence", { match: (x) => x.sequenceId === r.sequenceId });
      const checking = settled(owner.reconcileSequence(r.sequenceId));
      await within(held);
      const before = JSON.stringify(await s.inner.getSequence(r.sequenceId), (_k, v) =>
        typeof v === "bigint" ? String(v) : v,
      );
      const answers = [
        await other.resume(r.sequenceId, { settleMs: 0 }),
        await other.reconcileSequence(r.sequenceId),
        await openJournal(efs, { journal: h.journal }).reconcileSequence(r.sequenceId),
        await other.abandon(r.sequenceId),
      ];
      for (const a of answers)
        expect(a).toMatchObject({
          state: "IN_FLIGHT",
          current: { index: 0, planId: plan0.id, stage: "SUBMITTED" },
          reason: { code: "BUSY", retry: "transient" },
        });
      expect(answers[0]?.reason?.detail).toMatch(/asked no wallet and changed nothing/);
      expect(await other.discardDamagedAttempt(plan0.id)).toEqual({
        kind: "efs.discard",
        planId: plan0.id,
        status: "BUSY",
      });
      expect(h.writes()).toBe(0);
      expect(w.requests).toBe(0);
      expect(
        JSON.stringify(await s.inner.getSequence(r.sequenceId), (_k, v) =>
          typeof v === "bigint" ? String(v) : v,
        ),
      ).toBe(before);
      expect((await s.inner.get(plan0.id))?.discarded).toBeUndefined();

      held.release();
      await checking;
      // Once the check is done, the discard goes through: the save is abandon-only.
      expect(await other.discardDamagedAttempt(plan0.id)).toMatchObject({ status: "DISCARDED" });
      expect((await s.reopen().getSequence(r.sequenceId))?.parts[0]?.discarded).toBe(true);
      expect(await other.resume(r.sequenceId, { settleMs: 0 })).toMatchObject({
        reason: { code: "DISCARDED" },
      });
      expect(w.requests).toBe(0);
    });

    it(`a part linked to a plan with no attempt that its owner did not assign stays UNRESOLVED (${name})`, async () => {
      const s = make();
      const w = wallet();
      const writer = await writerOver(s.a, w);
      // As an older SDK leaves a save that lost its link (issue 81): a plan id with no attempt, no owner's mark.
      const lost = word(0x81);
      const r = save(`legacy-${name}`, { planId: lost, deadline: 1n }, true);
      await s.inner.putSequence(r);
      const unresolved = {
        state: "IN_FLIGHT",
        current: { index: 0, planId: lost, stage: "NOT_PLANNED" },
        reason: { code: "UNRESOLVED", retry: "after-review" },
      };
      for (const call of [
        () => writer.resume(r.sequenceId, { settleMs: 0 }),
        () => writer.reconcileSequence(r.sequenceId),
        () => openJournal(efs, { journal: s.b }).reconcileSequence(r.sequenceId),
        async () => (await writer.pendingSequences())[0],
      ])
        expect(await call()).toMatchObject(unresolved);
      const p = await writer.reconcileSequence(r.sequenceId);
      // The person is told before any explicit new save that it may cost a second fee.
      expect(p.reason?.detail).toMatch(/may already be saved/);
      expect(p.reason?.detail).toMatch(/second fee/);
      // Never planned again on its own: the link stays, across a reopen; no wallet asked.
      expect((await s.reopen().getSequence(r.sequenceId))?.parts[0]?.planId).toBe(lost);
      expect(w.requests).toBe(0);
      // Abandon is the person's exit (nothing journaled is in flight to wait for).
      expect(await writer.abandon(r.sequenceId)).toMatchObject({ state: "ABANDONED" });
    });

    it(`a plan its owner assigned with no attempt (a stop before the write-ahead) is planned again (${name})`, async () => {
      const s = make();
      const writer = await writerOver(s.a);
      const stopped = word(0x82);
      const r = save(`owned-${name}`, { planId: stopped, ownedPlanId: stopped, deadline: 1n });
      await s.inner.putSequence(r);
      expect(await writer.reconcileSequence(r.sequenceId)).toMatchObject({
        state: "NOT_STARTED",
        current: { index: 0, stage: "NOT_PLANNED" },
      });
      const part = (await s.reopen().getSequence(r.sequenceId))?.parts[0];
      expect(part?.planId).toBeUndefined();
      expect(part?.ownedPlanId).toBeUndefined();
    });
  }

  it("the node journal: a save's lock held past staleLockMs by a live call is never taken over", async () => {
    const d = mkdtempSync(join(tmpdir(), "efs-stale-"));
    dirs.push(d);
    const a = fileJournal(d, { staleLockMs: 300, pollMs: 20 });
    const b = fileJournal(d, { staleLockMs: 300, pollMs: 20 });
    const key = "efs:test:a-long-live-call";
    let release = (): void => {};
    let inside = 0;
    const long = a.withLock(key, false, async () => {
      inside++;
      await new Promise<void>((r) => {
        release = r;
      });
      return "a";
    });
    await new Promise((r) => setTimeout(r, 1000)); // more than three times staleLockMs
    // Another handle (another process) must find it held, not stale.
    expect(
      await b.withLock(key, false, async () => {
        inside++;
        return "b";
      }),
    ).toBe("BUSY");
    expect(inside).toBe(1);
    release();
    expect(await long).toBe("a");
    expect(await b.withLock(key, false, async () => "b")).toBe("b");
  });

  it("the node journal: a resume held past staleLockMs keeps the save; a second handle's resume is BUSY", async () => {
    const d = mkdtempSync(join(tmpdir(), "efs-stale-seq-"));
    dirs.push(d);
    const inner = fileJournal(d, { staleLockMs: 300, pollMs: 20 });
    const g = gated(inner);
    const w = wallet();
    const first = await writerOver(g.journal, w);
    const second = await writerOver(fileJournal(d, { staleLockMs: 300, pollMs: 20 }), w);
    const r = save("stale-seq");
    await inner.putSequence(r);
    const held = g.hold("putSequence", { match: (x) => x.sequenceId === r.sequenceId });
    const running = settled(first.resume(r.sequenceId, { settleMs: 0 }));
    await within(held);
    await new Promise((ok) => setTimeout(ok, 1000));
    expect(await second.resume(r.sequenceId, { settleMs: 0 })).toMatchObject({
      reason: { code: "BUSY" },
    });
    held.release();
    await running;
    expect(w.requests).toBe(0);
  });
});

describe("issue 82: a receipt report beside a discard (offline)", () => {
  it("a report read before the discard and written after never takes the discard mark away", async () => {
    const inner = memoryJournal();
    const g = gated(inner);
    const writer = await writerOver(inner);
    const rec = damaged();
    await inner.put(rec);
    const seen = {
      status: "success" as const,
      at: { blockNumber: 9n, blockHash: `0x${"cd".repeat(32)}` as Hex },
    };
    // The receipt was read; the report now asks for the account's lock (and waits there).
    const asking = g.hold("withLock", { match: (lock) => lock === LOCK });
    const note = noteReceipt(g.journal, rec.planId, rec.txHash as Hex, seen, {
      lock: LOCK,
      wait: true,
    });
    await within(asking);
    expect(await writer.discardDamagedAttempt(rec.planId)).toMatchObject({ status: "DISCARDED" });
    asking.release();
    await note;
    const after = (await inner.get(rec.planId)) as AttemptRecord;
    expect(after.discarded).toBeDefined();
    expect(after.receipt).toBeUndefined();
  });
});

// PR 83 hold, change 2 (Codex): a store shared by contexts that the lock can't exclude is refused for every paid step,
// before any plan is assigned or the wallet is asked. Reads still work. indexedDbJournal without Web Locks is the
// built-in case (journal.browser.test.ts); here, any journal that says so (crossContext false).
describe("a journal whose lock is not exclusive: paid steps refused before assignment, reads work (offline)", () => {
  const notExclusive = (inner = memoryJournal()) => ({
    inner,
    g: gated({ ...inner, crossContext: false }),
  });
  const refused = { reason: { code: "JOURNAL_NOT_EXCLUSIVE", retry: "never" } };

  it("runSequence: refused, nothing written, no wallet asked", async () => {
    const { inner, g } = notExclusive();
    const w = wallet();
    const writer = await writerOver(g.journal, w);
    const p = await writer.runSequence([
      { actions: [], bodies: [], effects: [{ code: "test.not-exclusive", args: {} }] },
    ]);
    expect(p).toMatchObject({ state: "NOT_STARTED", committed: 0, ...refused });
    expect(g.writes()).toBe(0);
    expect(await inner.openSequences()).toEqual([]);
    expect(w.requests).toBe(0);
  });

  it("send and run: NOT_SENT, nothing journaled, no wallet asked", async () => {
    const { inner, g } = notExclusive();
    const w = wallet();
    const writer = await writerOver(g.journal, w);
    expect(await writer.send(plan0)).toMatchObject({ status: "NOT_SENT", ...refused });
    expect(await writer.run(plan0)).toMatchObject({ send: { status: "NOT_SENT", ...refused } });
    expect(g.writes()).toBe(0);
    expect(await inner.get(plan0.id)).toBeUndefined();
    expect(w.requests).toBe(0);
  });

  it("resume of a save not yet started: refused before any plan is made, nothing written", async () => {
    const { inner, g } = notExclusive();
    const w = wallet();
    const writer = await writerOver(g.journal, w);
    const r = save("not-exclusive-unstarted");
    await inner.putSequence(r);
    expect(await writer.resume(r.sequenceId, { settleMs: 0 })).toMatchObject({
      state: "NOT_STARTED",
      ...refused,
    });
    expect(g.writes()).toBe(0);
    expect((await inner.getSequence(r.sequenceId))?.history).toHaveLength(1);
    expect(w.requests).toBe(0);
  });

  it("resume: refused before the save is touched; a missing attempt is never cleared; reads still answer", async () => {
    const { inner, g } = notExclusive();
    const w = wallet();
    const writer = await writerOver(g.journal, w);
    const planId = word(0x83);
    const r = save("not-exclusive", { planId, ownedPlanId: planId, deadline: 1n });
    await inner.putSequence(r);
    const before = JSON.stringify(await inner.getSequence(r.sequenceId), (_k, v) =>
      typeof v === "bigint" ? String(v) : v,
    );
    expect(await writer.resume(r.sequenceId, { settleMs: 0 })).toMatchObject(refused);
    // Reads: the check reports the save as it stands, and clears nothing without exclusion.
    expect(await writer.reconcileSequence(r.sequenceId)).toMatchObject({
      state: "IN_FLIGHT",
      ...refused,
    });
    expect(
      await openJournal(efs, { journal: g.journal }).reconcileSequence(r.sequenceId),
    ).toMatchObject({
      state: "IN_FLIGHT",
    });
    expect((await writer.pendingSequences()).map((p) => p.sequenceId)).toEqual([r.sequenceId]);
    expect(await writer.pending()).toEqual([]);
    expect((await inner.getSequence(r.sequenceId))?.parts[0]?.planId).toBe(planId);
    expect(
      JSON.stringify(await inner.getSequence(r.sequenceId), (_k, v) =>
        typeof v === "bigint" ? String(v) : v,
      ),
    ).toBe(before);
    expect(w.requests).toBe(0);
  });
});
