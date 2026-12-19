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
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeFunctionData, keccak256 } from "viem";
import { afterAll, describe, expect, it } from "vitest";
import { advisoryFrom, type DiscardAdvisory, readAdvisory } from "../src/actions/advisory.ts";
import { sendPlansAsBatch } from "../src/actions/batch.ts";
import { EMPTY_GUARD } from "../src/actions/guard.ts";
import {
  createWriter,
  type Journal,
  lockKey,
  memoryJournal,
  openJournal,
} from "../src/actions/index.ts";
import type { AttemptRecord, SequencePart, SequenceRecord } from "../src/actions/journal.ts";
import { actionsHash, checkPlan } from "../src/actions/plan.ts";
import { partsHashOf } from "../src/actions/sequence.ts";
import type { Plan } from "../src/actions/types.ts";
import { createEfs } from "../src/client.ts";
import { toJson } from "../src/core/json.ts";
import { utf8Encode } from "../src/core/platform.ts";
import { EfsFault } from "../src/core/errors.ts";
import type { Address, Hex } from "../src/core/hex.ts";
import { ledgerAbi } from "../src/generated/abis.ts";
import { fileJournal } from "../src/node/journal.ts";
import { nativeIntentDigest } from "../src/protocol/keys.ts";
import { SAMPLE } from "./journal-contract.ts";

const doc = JSON.parse(
  readFileSync(join(import.meta.dirname, "../fixtures/rpc/deployment.json"), "utf8"),
) as unknown;
// Nothing listens there: any chain read fails at once.
const efs = createEfs({ rpcs: ["http://127.0.0.1:9/"], deployment: doc });
const base: Plan = { ...SAMPLE.plan, genesisBlockHash: efs.deployment.genesisBlockHash as Hex };
const me = base.account;
const LOCK = lockKey(base);

/** A real plan of `base`'s publication at this nonce and deadline: calldata, digest and id derived. */
function real(nonce: bigint, deadline = 0n): Plan {
  const guard = base.guard ?? EMPTY_GUARD;
  const digest = nativeIntentDigest({
    realmId: base.realmId,
    principal: base.principal,
    nonce,
    deadline,
    expectedExecutionSet: base.executionSet,
    expectedAcceptanceProfile: base.acceptanceProfile,
    guardHash: keccak256(guard),
    actionsHash: actionsHash(base.actions),
  });
  return {
    ...base,
    nonce,
    deadline,
    id: digest,
    digest,
    calldata: encodeFunctionData({
      abi: ledgerAbi,
      functionName: "execute",
      args: [
        base.actions as never,
        base.bodies,
        {
          nonce,
          deadline,
          expectedExecutionSet: base.executionSet,
          expectedAcceptanceProfile: base.acceptanceProfile,
        },
        guard,
      ],
    }),
  };
}

/** An attempt of the account at `nonce`, its record damaged past recovery (its calldata gone): SUBMITTED, with a hash. */
function damaged(nonce: bigint): AttemptRecord {
  const p = real(nonce);
  return {
    schema: "efs-sdk-attempt/1",
    planId: p.id,
    plan: { ...p, calldata: "0x" } as Plan,
    stage: "SUBMITTED",
    txHash: `0x${nonce.toString(16).padStart(64, "a")}` as Hex,
    history: [{ stage: "SUBMITTED", at: 1 }],
  };
}

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** Two handles on one store (two tabs), a reopen (a reload), and the store itself for seeding. */
interface Store {
  a: Journal;
  b: Journal;
  reopen(): Journal;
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
      const d = mkdtempSync(join(tmpdir(), "efs-advisory-"));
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

/** A wallet that counts its requests by method and has nothing to sign with. */
function wallet(o: { atomic?: boolean } = {}) {
  const w = {
    methods: [] as string[],
    /** eth_sendTransaction and wallet_sendCalls: what a fee could follow. */
    sends: () =>
      w.methods.filter((m) => m === "eth_sendTransaction" || m === "wallet_sendCalls").length,
    provider: {
      async request({ method }: { method: string }): Promise<unknown> {
        w.methods.push(method);
        if (method === "eth_accounts" || method === "eth_requestAccounts") return [me];
        if (method === "wallet_getCapabilities" && o.atomic)
          return { "0x7a69": { atomic: { status: "supported" } } };
        throw Object.assign(new Error("unavailable in this test"), { code: 4900 });
      },
    },
  };
  return w;
}
type Wallet = ReturnType<typeof wallet>;
const writerOver = (journal: Journal, w: Wallet = wallet(), account: Address = me) =>
  createWriter(efs, {
    authorizer: { kind: "eip1193", profile: "direct", provider: w.provider, account },
    journal,
  });

/** Write `rec` to the store and discard it through `writer` (the person's discard). */
async function discard(
  store: Journal,
  writer: { discardDamagedAttempt(id: Hex): Promise<{ status: string }> },
  rec: AttemptRecord,
): Promise<void> {
  await store.put(rec);
  expect(await writer.discardDamagedAttempt(rec.planId)).toMatchObject({ status: "DISCARDED" });
}

let n = 0;
/** A save of one part at `planId` (as this SDK creates it), IN_FLIGHT. */
function saveOf(planId: Hex): SequenceRecord {
  const d = efs.deployment;
  const parts: SequencePart[] = [
    {
      actions: [],
      bodies: [],
      effects: [{ code: "test.discard-advisory", args: { n: String(n) } }],
      planId,
    },
  ];
  return {
    schema: "efs-sdk-sequence/1",
    sequenceId: `0x${(++n).toString(16).padStart(64, "5")}` as Hex,
    lock: lockKey({ ...d, account: me }),
    chainId: d.chainId,
    realmId: d.realmId,
    ledger: d.ledger,
    account: me,
    parts,
    partsHash: partsHashOf(parts),
    state: "IN_FLIGHT",
    ownership: 1,
    history: [{ state: "IN_FLIGHT", at: 1 }],
  };
}
/** A save of one part not yet planned (NOT_STARTED). */
function freshSave(): SequenceRecord {
  const r = saveOf(`0x${"00".repeat(32)}` as Hex);
  const parts: SequencePart[] = [{ actions: [], bodies: [], effects: r.parts[0]?.effects ?? [] }];
  return {
    ...r,
    parts,
    partsHash: partsHashOf(parts),
    state: "NOT_STARTED",
    history: [{ state: "NOT_STARTED", at: 1 }],
  };
}

/** The planIds whose collision is UNKNOWN, as a send compares them. */
const unknownOf = (a: DiscardAdvisory) =>
  a.attempts.filter((x) => x.collision.state === "UNKNOWN").map((x) => x.planId);

/** A journal whose `unresolved` throws (a store that went away): everything else is `inner`'s. */
function failingReads(inner: Journal): Journal {
  return Object.assign(Object.create(inner) as Journal, {
    unresolved: async () => {
      throw new EfsFault("JOURNAL_UNAVAILABLE", "the store went away (test)");
    },
  });
}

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
    // The id is keccak256 of the lock, the risk and the UNKNOWN planIds sorted (§1), whatever the discard order.
    expect(two.id).toBe(
      keccak256(utf8Encode(toJson([LOCK, "UNKNOWN", [d1.planId, d2.planId].sort()]))),
    );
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
const make0 = (stores[0] as [string, () => Store])[1];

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
