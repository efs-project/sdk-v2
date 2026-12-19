// SPDX-License-Identifier: MIT
// The discarded-attempt advisory, offline (issue 90; docs/design/discarded-attempt-advisory.md §5). A discarded
// attempt may still land, and a later send at its ledger nonce then reverts and pays its fee. The advisory is the set of
// this journal's discarded attempts of one lock; a send goes only when every attempt still at risk is one the person's
// review showed (SendOpts.reviewedAdvisory), compared under the account lock before any wallet request. A new one
// answers NOT_SENT ADVISORY_CHANGED, retry "after-review", with the current advisory on the reason.
//
// Two tabs are two writers over one store: one memoryJournal, or two fileJournal handles over one directory. Damaged
// records are written to the journal directly (the only way a record is ever damaged) and discarded through
// writer.discardDamagedAttempt. Offline: nothing listens at the endpoint, so a send that passes the recheck fails at
// its first chain read; "wallet calls" counts eth_sendTransaction and wallet_sendCalls (none may come).
// The chain cases (a send that goes, a save, a batch, a resume, the planners) are in
// test/integration/discard-advisory.test.ts.
import { keccak256 } from "viem";
import { describe, expect, it } from "vitest";
import { advisoryFrom, type DiscardAdvisory, readAdvisory } from "../src/actions/advisory.ts";
import { sendPlansAsBatch } from "../src/actions/batch.ts";
import { type Journal, lockKey, memoryJournal, openJournal } from "../src/actions/index.ts";
import { checkPlan } from "../src/actions/plan.ts";
import type { Address, Hex } from "../src/core/hex.ts";
import { toJson } from "../src/core/json.ts";
import { utf8Encode } from "../src/core/platform.ts";
import {
  base,
  damaged,
  discard,
  efs,
  failingReads,
  freshSave,
  LOCK,
  make0,
  real,
  saveOf,
  stores,
  unknownOf,
  wallet,
  writerOver,
} from "./discard-fixtures.ts";

describe("the test plans are real (the control)", () => {
  it("checkPlan passes them", () => {
    for (const k of [20n, 21n, 22n]) expect(() => checkPlan(efs, real(k))).not.toThrow();
  });
});

describe("the advisory is read from this journal (issue 90)", () => {
  for (const [name, make] of stores) {
    it(`no discard: NONE; a discard: UNKNOWN with that attempt, active, proving nothing (1, ${name})`, async () => {
      const s = make();
      const w = await writerOver(s.a);
      const none = await w.discardAdvisory();
      expect(none).toMatchObject({
        kind: "efs.discardAdvisory",
        lock: LOCK,
        risk: "NONE",
        active: [],
        attempts: [],
      });
      const d1 = damaged(30n);
      await discard(s.inner, await writerOver(s.b), d1);
      const got = await w.discardAdvisory();
      expect(got).toMatchObject({
        risk: "UNKNOWN",
        active: [d1.planId],
        attempts: [
          {
            planId: d1.planId,
            stage: "SUBMITTED",
            untrustedTxHash: d1.txHash,
            proves: null,
            collision: { state: "UNKNOWN" },
            outcome: "UNKNOWN",
          },
        ],
      });
      expect(got.attempts[0]?.discardedAt).toEqual(expect.any(Number));
      expect(got.id).not.toBe(none.id);
      // A reload reads the same.
      expect(await (await writerOver(s.reopen())).discardAdvisory()).toEqual(got);
    });
  }

  it("a journal that can't be read answers UNREAD, never NONE; UNREAD and NONE of one lock differ in id (2e)", async () => {
    const j = memoryJournal();
    const unread = await readAdvisory(failingReads(j), LOCK);
    expect(unread).toMatchObject({ risk: "UNREAD", active: [], attempts: [], lock: LOCK });
    expect(unread.id).not.toBe((await readAdvisory(j, LOCK)).id);
  });

  it("attempts are ordered by discard; a save's part names its save; the id follows the set, not the order (4)", async () => {
    const s = make0();
    const w = await writerOver(s.a);
    const d1 = damaged(31n);
    await discard(s.inner, w, d1);
    const one = await w.discardAdvisory();
    // D2 is a part of save S: discarding it marks the part too (abandon-only). Its planId sorts before D1's, so the
    // discard order is not the planId order.
    let k = 32n;
    while (damaged(k).planId > d1.planId) k++;
    const d2 = damaged(k);
    const S = saveOf(d2.planId);
    await s.inner.putSequence(S);
    await new Promise((r) => setTimeout(r, 2)); // a later discardedAt
    await discard(s.inner, w, d2);
    const two = await w.discardAdvisory();
    expect(two.attempts.map((a) => a.planId)).toEqual([d1.planId, d2.planId]);
    expect(two.attempts[0]).not.toHaveProperty("sequenceId");
    expect(two.attempts[1]?.sequenceId).toBe(S.sequenceId);
    expect(two.id).not.toBe(one.id);
    // The id is keccak256 of the lock, the risk, the UNKNOWN planIds sorted and the active ones sorted (§1), whatever
    // the discard order: a display memo, so a hide or a restore changes it too.
    const both = [d1.planId, d2.planId].sort();
    expect(two.id).toBe(keccak256(utf8Encode(toJson([LOCK, "UNKNOWN", both, both]))));
    // The same set read in the other order has the same id.
    const recs = await s.inner.unresolved(LOCK);
    const open = await s.inner.openSequences(LOCK);
    expect(advisoryFrom(LOCK, [...recs].reverse(), open).id).toBe(two.id);
    expect(advisoryFrom(LOCK, recs, open)).toEqual(two);
  });

  it("another account, another realm, a reseeded genesis: NONE, and their sends are not held (5)", async () => {
    const s = make0();
    const w = await writerOver(s.a);
    await discard(s.inner, w, damaged(33n));
    expect((await w.discardAdvisory()).risk).toBe("UNKNOWN");
    const other = "0x00000000000000000000000000000000000000b2" as Address;
    expect(await (await writerOver(s.a, wallet(), other)).discardAdvisory()).toMatchObject({
      risk: "NONE",
      attempts: [],
    });
    const realm = lockKey({ ...base, realmId: `0x${"77".repeat(32)}` as Hex });
    const genesis = lockKey({ ...base, genesisBlockHash: `0x${"88".repeat(32)}` as Hex });
    for (const lock of [realm, genesis]) {
      expect(lock).not.toBe(LOCK);
      expect(await readAdvisory(s.inner, lock)).toMatchObject({ risk: "NONE", attempts: [] });
    }
  });
});

describe("the send compares the reviewed advisory under the lock (issue 90)", () => {
  for (const [name, make] of stores) {
    it(`tab 2 discards after tab 1's review: NOT_SENT ADVISORY_CHANGED with the new set, no wallet asked, nothing written (1, ${name})`, async () => {
      const s = make();
      const w1 = wallet();
      const tab1 = await writerOver(s.a, w1);
      const tab2 = await writerOver(s.b);
      const plan = real(40n);
      const reviewed = await tab1.discardAdvisory();
      expect(reviewed.risk).toBe("NONE");
      const d1 = damaged(41n);
      await discard(s.inner, tab2, d1);
      const sent = await tab1.send(plan, { reviewedAdvisory: reviewed });
      expect(sent).toMatchObject({
        status: "NOT_SENT",
        planId: plan.id,
        reason: {
          code: "ADVISORY_CHANGED",
          retry: "after-review",
          advisory: { risk: "UNKNOWN", lock: LOCK, active: [d1.planId] },
        },
      });
      if (sent.status !== "NOT_SENT") throw new Error(sent.status);
      expect(unknownOf(sent.reason.advisory as DiscardAdvisory)).toEqual([d1.planId]);
      expect(sent.reason.detail).toMatch(/nothing was sent/);
      expect(w1.sends()).toBe(0);
      expect(await s.reopen().get(plan.id)).toBeUndefined();
      // The reason's advisory is the one to show: handed back, the compare passes (the send fails later, offline).
      const again = await tab1.send(plan, {
        reviewedAdvisory: sent.reason.advisory as DiscardAdvisory,
      });
      expect(again.status === "NOT_SENT" && again.reason.code).not.toBe("ADVISORY_CHANGED");
    });

    it(`{A} reviewed, then B discarded: ADVISORY_CHANGED naming A and B; {A, B} passes; an unchanged set never returns (2a, 2c, ${name})`, async () => {
      const s = make();
      const w = wallet();
      const tab1 = await writerOver(s.a, w);
      const tab2 = await writerOver(s.b);
      const plan = real(42n);
      const a = damaged(43n);
      await discard(s.inner, tab2, a);
      const reviewedA = await tab1.discardAdvisory();
      // Unchanged: twice, never ADVISORY_CHANGED (each fails later, at the chain read).
      for (let i = 0; i < 2; i++) {
        const r = await tab1.send(plan, { reviewedAdvisory: reviewedA });
        expect(r.status === "NOT_SENT" && r.reason.code).not.toBe("ADVISORY_CHANGED");
      }
      await new Promise((r) => setTimeout(r, 2));
      const b = damaged(44n);
      await discard(s.inner, tab2, b);
      const changed = await tab1.send(plan, { reviewedAdvisory: reviewedA });
      expect(changed).toMatchObject({ status: "NOT_SENT", reason: { code: "ADVISORY_CHANGED" } });
      if (changed.status !== "NOT_SENT") throw new Error(changed.status);
      expect(unknownOf(changed.reason.advisory as DiscardAdvisory)).toEqual([a.planId, b.planId]);
      const ab = await tab1.send(plan, {
        reviewedAdvisory: changed.reason.advisory as DiscardAdvisory,
      });
      expect(ab.status === "NOT_SENT" && ab.reason.code).not.toBe("ADVISORY_CHANGED");
      expect(w.sends()).toBe(0);
    });

    it(`no advisory handed back, with a discard on the account: ADVISORY_CHANGED (3, ${name})`, async () => {
      const s = make();
      const w = wallet();
      const tab1 = await writerOver(s.a, w);
      await discard(s.inner, tab1, damaged(45n));
      expect(await tab1.send(real(46n))).toMatchObject({
        status: "NOT_SENT",
        reason: { code: "ADVISORY_CHANGED" },
      });
      expect(w.sends()).toBe(0);
    });
  }

  it("an UNREAD review acknowledges nothing (2e)", async () => {
    const j = memoryJournal();
    const w = wallet();
    const tab = await writerOver(j, w);
    const unread = await readAdvisory(failingReads(j), LOCK);
    await discard(j, tab, damaged(47n));
    expect(await tab.send(real(48n), { reviewedAdvisory: unread })).toMatchObject({
      status: "NOT_SENT",
      reason: { code: "ADVISORY_CHANGED" },
    });
    expect(w.sends()).toBe(0);
  });

  it("a read that fails under the lock: NOT_SENT JOURNAL_UNAVAILABLE, never ADVISORY_CHANGED, no wallet (2f)", async () => {
    const j = memoryJournal();
    const w = wallet();
    const ok = await writerOver(j, w);
    await discard(j, ok, damaged(49n));
    const reviewed = await ok.discardAdvisory();
    const tab = await writerOver(failingReads(j), w);
    expect(await tab.send(real(50n), { reviewedAdvisory: reviewed })).toMatchObject({
      status: "NOT_SENT",
      reason: { code: "JOURNAL_UNAVAILABLE" },
    });
    expect(w.sends()).toBe(0);
  });

  it("the lock is held elsewhere: BUSY, no compare, no wallet; a discard that waited lands after, and the next press returns (7)", async () => {
    const j = memoryJournal();
    const w = wallet();
    const tab1 = await writerOver(j, w);
    const tab2 = await writerOver(j);
    const reviewed = await tab1.discardAdvisory();
    let release: () => void = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    let entered: () => void = () => {};
    const inside = new Promise<void>((r) => {
      entered = r;
    });
    const holding = j.withLock(LOCK, false, async () => {
      entered();
      await held;
    });
    await inside;
    expect(await tab1.send(real(51n), { reviewedAdvisory: reviewed })).toMatchObject({
      status: "BUSY",
    });
    // The discard waits for the lock.
    const d = damaged(52n);
    await j.put(d);
    const discarding = tab2.discardDamagedAttempt(d.planId, { waitForLock: 5000 });
    await new Promise((r) => setTimeout(r, 20));
    expect((await j.get(d.planId))?.discarded).toBeUndefined();
    release();
    await holding;
    expect(await discarding).toMatchObject({ status: "DISCARDED" });
    expect(await tab1.send(real(51n), { reviewedAdvisory: reviewed })).toMatchObject({
      status: "NOT_SENT",
      reason: { code: "ADVISORY_CHANGED" },
    });
    expect(w.sends()).toBe(0);
  });

  it("a batch compares once for all its parts: NOT_SENT ADVISORY_CHANGED, no wallet_sendCalls (8, the send)", async () => {
    const j = memoryJournal();
    const w = wallet({ atomic: true });
    const tab = await writerOver(j, w);
    const reviewed = await tab.discardAdvisory();
    await discard(j, tab, damaged(53n));
    const sent = await sendPlansAsBatch(efs, j, w.provider, [real(54n), real(55n)], {
      reviewedAdvisory: reviewed,
    });
    expect(sent).toMatchObject({ status: "NOT_SENT", reason: { code: "ADVISORY_CHANGED" } });
    expect(w.sends()).toBe(0);
    expect(await j.get(real(54n).id)).toBeUndefined();
  });
});

describe("listings carry the advisory, one read per lock (issue 90)", () => {
  for (const [name, make] of stores) {
    it(`pendingSequences and openJournal: UNKNOWN [D1] on every open save, from one read for three saves (6, ${name})`, async () => {
      const s = make();
      const w = await writerOver(s.a);
      const d1 = damaged(60n);
      await discard(s.inner, w, d1);
      const saves = [freshSave(), freshSave(), freshSave()];
      for (const r of saves) await s.inner.putSequence(r);
      // A fresh handle, counting its unresolved reads.
      const reads = { n: 0 };
      const counted = (j: Journal): Journal =>
        Object.assign(Object.create(j) as Journal, {
          unresolved: (lock: string) => {
            reads.n++;
            return j.unresolved(lock);
          },
        });
      const fresh = counted(s.reopen());
      const listed = await (await writerOver(fresh)).pendingSequences();
      expect(listed.map((p) => p.sequenceId).sort()).toEqual(saves.map((r) => r.sequenceId).sort());
      for (const p of listed) {
        expect(p.advisory).toMatchObject({ risk: "UNKNOWN", active: [d1.planId] });
      }
      expect(reads.n).toBe(1);
      reads.n = 0;
      const opened = await openJournal(efs, { journal: fresh }).pendingSequences();
      expect(opened).toHaveLength(3);
      for (const p of opened) expect(p.advisory?.active).toEqual([d1.planId]);
      expect(reads.n).toBe(1);
      // A closed save carries none.
      const closed = await (await writerOver(fresh)).abandon(saves[0]?.sequenceId as Hex);
      expect(closed.state).toBe("ABANDONED");
      expect(closed).not.toHaveProperty("advisory");
    });
  }
});

describe("shapes (13)", () => {
  it("the advisory and the reason survive structuredClone; a reviewedAdvisory of another lock is MISUSE before any read", async () => {
    const j = memoryJournal();
    const w = wallet();
    const tab = await writerOver(j, w);
    const empty = await tab.discardAdvisory();
    await discard(j, tab, damaged(70n));
    const adv = await tab.discardAdvisory();
    expect(structuredClone(adv)).toEqual(adv);
    const sent = await tab.send(real(71n), { reviewedAdvisory: empty });
    expect(structuredClone(sent)).toEqual(sent);
    const locks = { n: 0 };
    const counted = Object.assign(Object.create(j) as Journal, {
      withLock: (...args: Parameters<Journal["withLock"]>) => {
        locks.n++;
        return j.withLock(...args);
      },
      unresolved: (lock: string) => {
        locks.n++;
        return j.unresolved(lock);
      },
    });
    const other = await writerOver(counted, w);
    const foreign = { ...adv, lock: lockKey({ ...base, realmId: `0x${"77".repeat(32)}` as Hex }) };
    await expect(other.send(real(71n), { reviewedAdvisory: foreign })).rejects.toMatchObject({
      code: "MISUSE",
    });
    await expect(
      other.send(real(71n), { reviewedAdvisory: { kind: "nope" } as unknown as DiscardAdvisory }),
    ).rejects.toMatchObject({ code: "MISUSE" });
    await expect(
      other.runSequence([{ actions: [], bodies: [], effects: [] }], { reviewedAdvisory: foreign }),
    ).rejects.toMatchObject({ code: "MISUSE" });
    expect(locks.n).toBe(0);
    expect(w.sends()).toBe(0);
  });
});
