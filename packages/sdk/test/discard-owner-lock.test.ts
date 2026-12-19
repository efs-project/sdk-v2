// SPDX-License-Identifier: MIT
// Who owns a discarded attempt, and whose plan id it is (issue 90; docs/design/discarded-attempt-advisory.md §2 and
// "The journal format"), offline.
//   - The discard captures the lock it ran under (`discarded.lock`), so a part whose plan lock fields are damaged stays
//     findable after its save is abandoned, and after a restart between the discard's two writes. A legacy discard
//     (no lock) is backfilled from its open save; with no open save no scope is invented.
//   - A plan id is not unique across scopes, and the store keys records by plan id alone: a send whose id another
//     scope's record holds answers NOT_SENT PLAN_ID_TAKEN, before any wallet request, and that record stays as it was.
//   - Back-compat: what this code writes reads under a frozen copy of the 402e5faf reader's rules.
// The chain cases (a resume, a batch after a committed part, a write that races the check) are in
// test/integration/discard-advisory.test.ts.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readAdvisory } from "../src/actions/advisory.ts";
import { sendPlansAsBatch } from "../src/actions/batch.ts";
import {
  type AttemptRecord,
  encodeJournalRecord,
  type Journal,
  journalScope,
  lockKey,
  scopedJournal,
} from "../src/actions/journal.ts";
import { sendPlan } from "../src/actions/send.ts";
import type { Plan } from "../src/actions/types.ts";
import { EfsFault } from "../src/core/errors.ts";
import type { Hex } from "../src/core/hex.ts";
import { toJson } from "../src/core/json.ts";
import {
  base,
  efs,
  LOCK,
  make0,
  me,
  real,
  type Store,
  saveOf,
  stores,
  wallet,
  writerOver,
} from "./discard-fixtures.ts";
import { frozen } from "./journal-402e5faf.ts";

const RESET = `0x${"5e".repeat(32)}` as Hex;
/** The same deployment seeded again: same chain id, realm and ledger, another genesis. Another scope. */
const elsewhere = (p: Plan): Plan => ({ ...p, genesisBlockHash: RESET });
const OTHER_LOCK = lockKey(elsewhere(base));

/** A part's attempt at `nonce`, its plan lock fields damaged (no chainId) and its calldata gone: past recovery. */
function damagedPart(nonce: bigint): AttemptRecord {
  const p = real(nonce);
  const { chainId: _c, ...bad } = { ...p, calldata: "0x" as Hex };
  void _c;
  return {
    schema: "efs-sdk-attempt/1",
    planId: p.id,
    plan: bad as unknown as Plan,
    stage: "SUBMITTED",
    txHash: `0x${nonce.toString(16).padStart(64, "b")}` as Hex,
    history: [{ stage: "SUBMITTED", at: 1 }],
  };
}
/** Another scope's record under `plan`'s id: the same plan, journaled on the chain seeded again. */
const foreignOf = (plan: Plan): AttemptRecord => ({
  schema: "efs-sdk-attempt/1",
  planId: plan.id,
  plan: elsewhere(plan),
  stage: "SUBMITTED",
  txHash: `0x${"7a".repeat(32)}` as Hex,
  history: [{ stage: "SUBMITTED", at: 1 }],
});
/** Codex's words for PLAN_ID_TAKEN, verbatim. */
const TAKEN =
  "Another deployment has a saved transaction record with this plan ID. Nothing was sent for this step. Prepare a different plan and review it.";

describe("the discard captures its owner lock (issue 90, §2)", () => {
  for (const [name, make] of stores) {
    it(`a part with damaged plan lock fields, discarded, then its save abandoned: a fresh handle finds it under the save's lock only; the plan is unchanged (12, ${name})`, async () => {
      const s = make();
      const w = await writerOver(s.a);
      const rec = damagedPart(80n);
      const S = saveOf(rec.planId);
      await s.inner.putSequence(S);
      await s.inner.put(rec);
      expect(await w.discardDamagedAttempt(rec.planId)).toMatchObject({
        status: "DISCARDED",
        sequenceId: S.sequenceId,
      });
      expect((await s.inner.get(rec.planId))?.discarded).toMatchObject({ lock: S.lock });
      expect(await w.abandon(S.sequenceId)).toMatchObject({ state: "ABANDONED" });
      const fresh = await writerOver(s.reopen());
      const adv = await fresh.discardAdvisory();
      expect(adv).toMatchObject({ risk: "UNKNOWN", active: [rec.planId] });
      expect(adv.attempts[0]).not.toHaveProperty("sequenceId"); // its save is closed
      expect(await readAdvisory(s.reopen(), OTHER_LOCK)).toMatchObject({ risk: "NONE" });
      expect(toJson((await s.reopen().get(rec.planId))?.plan)).toBe(toJson(rec.plan));
    });

    it(`a restart between the attempt write and the part write: the attempt is found by its owner lock (12b, ${name})`, async () => {
      const s = make();
      let crash = true;
      // The process dies at the part write: the attempt write (first) landed.
      const dying = Object.assign(Object.create(s.a) as Journal, {
        putSequence: async (r: Parameters<Journal["putSequence"]>[0]) => {
          if (crash) {
            crash = false;
            throw new EfsFault("JOURNAL_UNAVAILABLE", "the process died here (test)");
          }
          return s.a.putSequence(r);
        },
      });
      const rec = damagedPart(81n);
      const S = saveOf(rec.planId);
      await s.inner.putSequence(S);
      await s.inner.put(rec);
      await expect((await writerOver(dying)).discardDamagedAttempt(rec.planId)).rejects.toThrow();
      expect((await s.reopen().getSequence(S.sequenceId))?.parts[0]?.discarded).toBeUndefined();
      const fresh = await writerOver(s.reopen());
      expect((await fresh.discardAdvisory()).active).toEqual([rec.planId]);
      // The discard again completes the part write.
      expect(await fresh.discardDamagedAttempt(rec.planId)).toMatchObject({ status: "DISCARDED" });
      expect((await s.reopen().getSequence(S.sequenceId))?.parts[0]?.discarded).toBe(true);
    });

    it(`a legacy discard (no lock) of a damaged part: backfilled from its open save and found; after abandon, not found and nothing invented (12c, ${name})`, async () => {
      const s = make();
      const open = { ...damagedPart(82n), discarded: { at: 5 } };
      const S = saveOf(open.planId);
      await s.inner.putSequence({
        ...S,
        parts: S.parts.map((p) => ({ ...p, discarded: true as const })),
      });
      await s.inner.put(open);
      const w = await writerOver(s.reopen());
      const adv = await w.discardAdvisory();
      expect(adv).toMatchObject({ risk: "UNKNOWN", active: [open.planId] });
      expect(adv.attempts[0]?.sequenceId).toBe(S.sequenceId);
      const back = await s.reopen().get(open.planId);
      expect(back?.discarded).toEqual({ at: 5, lock: S.lock });
      expect(toJson(back?.plan)).toBe(toJson(open.plan));
      // Found by its owner lock from now on, its save closed or not.
      expect((await s.reopen().unresolved(S.lock)).map((r) => r.planId)).toEqual([open.planId]);

      const closed = { ...damagedPart(83n), discarded: { at: 6 } };
      const T = saveOf(closed.planId);
      await s.inner.putSequence({
        ...T,
        parts: T.parts.map((p) => ({ ...p, discarded: true as const })),
        state: "ABANDONED",
      });
      await s.inner.put(closed);
      const before = encodeJournalRecord((await s.reopen().get(closed.planId)) as AttemptRecord);
      const again = await (await writerOver(s.reopen())).discardAdvisory();
      expect(again.attempts.map((a) => a.planId)).toEqual([open.planId]);
      expect(encodeJournalRecord((await s.reopen().get(closed.planId)) as AttemptRecord)).toBe(
        before,
      );
    });
  }
});

describe("a plan id another scope's record holds: PLAN_ID_TAKEN (issue 90, §2)", () => {
  for (const [name, make] of stores) {
    it(`a direct send: NOT_SENT PLAN_ID_TAKEN, retry after-replan, Codex's words; no wallet, the other record byte-identical, nothing written (12d, 12f, ${name})`, async () => {
      const s = make();
      const w = wallet();
      const tab = await writerOver(s.a, w);
      const plan = real(84n);
      const theirs = foreignOf(plan);
      await s.inner.put(theirs);
      const stored = encodeJournalRecord((await s.inner.get(plan.id)) as AttemptRecord);
      // Twice, the same id (as a plan made again at the same head is): the same answer each time, no loop.
      for (let i = 0; i < 2; i++) {
        const sent = await tab.send(plan, { reviewedAdvisory: await tab.discardAdvisory() });
        expect(sent).toEqual({
          kind: "efs.send",
          status: "NOT_SENT",
          planId: plan.id,
          reason: { code: "PLAN_ID_TAKEN", retry: "after-replan", detail: TAKEN },
        });
        expect(encodeJournalRecord((await s.reopen().get(plan.id)) as AttemptRecord)).toBe(stored);
      }
      expect(w.methods).not.toContain("eth_sendTransaction");
      expect(w.methods.filter((m) => m !== "eth_accounts")).toEqual([]);
    });
  }

  it("through a save's scoped journal (whose get hides the other scope's row), still PLAN_ID_TAKEN (12d)", async () => {
    const s = make0();
    const plan = real(85n);
    await s.inner.put(foreignOf(plan));
    const scoped = scopedJournal(s.a, journalScope(plan));
    expect(await scoped.get(plan.id)).toBeUndefined();
    const sent = await sendPlan(
      efs,
      scoped,
      { kind: "eip1193", profile: "direct", provider: wallet().provider, account: me },
      plan,
    );
    expect(sent).toMatchObject({ status: "NOT_SENT", reason: { code: "PLAN_ID_TAKEN" } });
  });

  it("a row of this scope's plan whose discard names another scope's lock is that scope's: PLAN_ID_TAKEN (12d)", async () => {
    const s = make0();
    const tab = await writerOver(s.a);
    const plan = real(86n);
    await s.inner.put({
      ...foreignOf(plan),
      plan: { ...plan, calldata: "0x" },
      discarded: { at: 1, lock: OTHER_LOCK },
    });
    expect(await tab.send(plan)).toMatchObject({
      status: "NOT_SENT",
      reason: { code: "PLAN_ID_TAKEN" },
    });
  });

  it("a batch whose second member's id is taken: NOT_SENT PLAN_ID_TAKEN, no member written, no wallet (12d)", async () => {
    const s = make0();
    const w = wallet({ atomic: true });
    const [p1, p2] = [real(87n), real(88n)];
    const theirs = foreignOf(p2);
    await s.inner.put(theirs);
    const sent = await sendPlansAsBatch(efs, s.a, w.provider, [p1, p2]);
    expect(sent).toMatchObject({
      status: "NOT_SENT",
      reason: { code: "PLAN_ID_TAKEN", retry: "after-replan", detail: TAKEN },
    });
    expect(await s.inner.get(p1.id)).toBeUndefined();
    expect(toJson(await s.inner.get(p2.id))).toBe(toJson(theirs));
    expect(w.sends()).toBe(0);
  });
});

/** Every stored record's text: the node journal's files as they are on disk, else the stored form of each. */
async function storedTexts(s: Store, ids: readonly Hex[]): Promise<string[]> {
  if (s.dir) {
    const dir = join(s.dir, "attempts");
    return readdirSync(dir)
      .filter((f) => f.endsWith(".json"))
      .sort()
      .map((f) => readFileSync(join(dir, f), "utf8"));
  }
  const out: string[] = [];
  for (const id of ids) out.push(encodeJournalRecord((await s.inner.get(id)) as AttemptRecord));
  return out;
}

describe("back-compat: this code's discards read under the 402e5faf rules (issue 90, 15)", () => {
  for (const [name, make] of stores) {
    it(`every record decodes, each discarded one reads as discarded, the old match finds or skips it, nothing is refused or rewritten (${name})`, async () => {
      const s = make();
      const w = await writerOver(s.a);
      // A standalone discard, a part with damaged plan lock fields discarded under its save, and the record shape
      // later steps write (a clear and a hide), as this code stores them.
      const one = real(90n);
      await s.inner.put({
        schema: "efs-sdk-attempt/1",
        planId: one.id,
        plan: { ...one, calldata: "0x" },
        stage: "SUBMITTED",
        txHash: `0x${"c1".repeat(32)}` as Hex,
        history: [{ stage: "SUBMITTED", at: 1 }],
      });
      expect(await w.discardDamagedAttempt(one.id)).toMatchObject({ status: "DISCARDED" });
      const part = damagedPart(91n);
      await s.inner.putSequence(saveOf(part.planId));
      await s.inner.put(part);
      expect(await w.discardDamagedAttempt(part.planId)).toMatchObject({ status: "DISCARDED" });
      const later = real(92n);
      await s.inner.put({
        schema: "efs-sdk-attempt/1",
        planId: later.id,
        plan: later,
        stage: "SUBMITTED",
        history: [{ stage: "SUBMITTED", at: 1 }],
        discarded: {
          at: 2,
          lock: LOCK,
          cleared: {
            by: "ADMITTED",
            at: { blockNumber: 7n, blockHash: `0x${"d7".repeat(32)}` as Hex },
          },
          hidden: { at: 3 },
        },
      } as AttemptRecord);
      const ids = [one.id, part.planId, later.id];
      const texts = await storedTexts(s, ids);
      expect(texts).toHaveLength(3);
      const decoded = texts.map((t) => frozen.decodeJournalRecord(t));
      for (const r of decoded) expect(frozen.isDiscarded(r)).toBe(true);
      // The old match: on the plan's lock. The standalone and the later record are this lock's; the damaged part is
      // under its damaged plan's key (skipped there as discarded, as before), never refused.
      expect(
        frozen
          .unresolved(decoded, LOCK)
          .map((r) => r.planId)
          .sort(),
      ).toEqual([one.id, later.id].sort());
      const partKey = frozen.lockKey(part.plan as unknown as Plan);
      expect(frozen.unresolved(decoded, partKey).map((r) => r.planId)).toEqual([part.planId]);
      // Nothing was rewritten by reading.
      expect(await storedTexts(s, ids)).toEqual(texts);
    });
  }
});
