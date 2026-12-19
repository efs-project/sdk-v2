// SPDX-License-Identifier: MIT
// Issue 86: while a send holds the account's lock on an open wallet prompt, a check of ANOTHER save of the account
// must not stall on it. Codex's ruling: 300 ms of total account-lock waiting for reconciliation writes per public
// call; on the first account-lock BUSY the pass stops, and the call answers the last verified progress with BUSY (no
// follow-up wait, settle sleep, send, retry or abandonment). The prompt is a held lock here (a wallet that does not
// answer until released), never a sleep, and every read is a fast local one.
//
// Measured on 206bef8 (issue 85 fixed, before this change), each call on a save whose parts need a receipt report and
// a verdict: about 5 s per write, one after another (RECORD_WRITE_WAIT_MS each), so 10 s per part.
//
// A chain of this file's own (own-chain.ts). Accounts 1400 to 1419 of anvil's public development mnemonic.
import { appendFileSync, readFileSync } from "node:fs";
import { keccak256 } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, it } from "vitest";
import {
  createWriter,
  type Journal,
  lockKey,
  memoryJournal,
  openJournal,
} from "../../src/actions/index.ts";
import type { AttemptRecord, SequenceRecord } from "../../src/actions/journal.ts";
import type { SequenceProgress } from "../../src/actions/sequence.ts";
import { createEfs, type Efs } from "../../src/client.ts";
import { encode } from "../../src/content/codec.ts";
import { type Hex, ZERO_WORD } from "../../src/core/hex.ts";
import { ACTION } from "../../src/generated/constants.ts";
import { ownChain } from "./own-chain.ts";

const fixture = ownChain("lock-budget");
const RICH = "0x56bc75e2d63100000";
async function rpc(method: string, params: unknown[] = []): Promise<unknown> {
  const res = await fetch(fixture.rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const j = (await res.json()) as { result?: unknown; error?: { code: number; message: string } };
  if (j.error) throw Object.assign(new Error(j.error.message), { code: j.error.code });
  return j.result;
}
let efs: Efs;
beforeAll(() => {
  efs = createEfs({
    rpcs: [fixture.rpcUrl],
    deployment: JSON.parse(readFileSync(fixture.deployment, "utf8")),
  });
});
const MNEMONIC = "test test test test test test test test test test test junk";
let next = 1400;
const fresh = async (): Promise<Hex> => {
  const me = mnemonicToAccount(MNEMONIC, { addressIndex: next++ }).address.toLowerCase() as Hex;
  await rpc("anvil_impersonateAccount", [me]);
  await rpc("anvil_setBalance", [me, RICH]);
  return me;
};

let seed = 0;
function chunkPart() {
  const b = encode.chunk(new Uint8Array(40).fill(++seed).map((x, i) => x ^ (i === 0 ? 0x3c : 0)));
  return {
    actions: [
      {
        kind: ACTION.PUBLISH,
        typeId: (efs.deployment.typeIds as Record<string, Hex>)["files-bytes/1"] as Hex,
        bodyHashOrRecordId: keccak256(b),
        purpose: ZERO_WORD,
        subject: ZERO_WORD,
        role: ZERO_WORD,
        target: ZERO_WORD,
        expectedRevision: 0n,
        saltOrStrength: ZERO_WORD,
      },
    ],
    bodies: [`0x${Buffer.from(b).toString("hex")}` as Hex],
    effects: [{ code: "test.lock-budget", args: { seed: String(seed) } }],
  };
}

/** A wallet over the node. `hold`: its next eth_sendTransaction waits (the prompt is open) until `answer()`. */
function wallet(me: Hex) {
  let opened = (): void => {};
  let answer = (): void => {};
  const w = {
    requests: 0,
    held: false,
    prompt: undefined as Promise<void> | undefined,
    answered: undefined as Promise<void> | undefined,
    hold() {
      w.held = true;
      w.prompt = new Promise<void>((r) => {
        opened = r;
      });
      w.answered = new Promise<void>((r) => {
        answer = r;
      });
    },
    answer: () => answer(),
    provider: {
      async request({ method, params }: { method: string; params?: unknown[] }): Promise<unknown> {
        if (method === "eth_accounts" || method === "eth_requestAccounts") return [me];
        if (method === "wallet_getCapabilities")
          throw Object.assign(new Error("method not found"), { code: -32601 });
        if (method === "eth_sendTransaction") {
          w.requests++;
          if (w.held) {
            w.held = false;
            opened();
            await w.answered;
          }
          return rpc(method, params ?? []);
        }
        return rpc(method, params ?? []);
      },
    },
  };
  return w;
}
type Wallet = ReturnType<typeof wallet>;
const writerOver = (journal: Journal, me: Hex, w: Wallet) =>
  createWriter(efs, {
    authorizer: { kind: "eip1193", profile: "direct", provider: w.provider, account: me },
    journal,
  });

/**
 * `inner` with the account lock's waiting timed: from the ask to the section's start, or to BUSY. `afterSection(n)`
 * runs at the end of the n-th section, while it still holds the lock (a caller that asks then queues behind it).
 */
function timed(inner: Journal, lock: string, afterSection?: (n: number) => void) {
  const t = { waited: 0, asks: 0, busy: 0, sections: 0 };
  const journal: Journal = {
    ...inner,
    async withLock(l, wait, fn) {
      if (l !== lock) return inner.withLock(l, wait, fn);
      const asked = Date.now();
      let got = false;
      t.asks++;
      const out = await inner.withLock(l, wait, async () => {
        got = true;
        t.waited += Date.now() - asked;
        const v = await fn();
        afterSection?.(++t.sections);
        return v;
      });
      if (!got) {
        t.waited += Date.now() - asked;
        t.busy++;
      }
      return out;
    },
  };
  const reset = () => Object.assign(t, { waited: 0, asks: 0, busy: 0, sections: 0 });
  return { journal, t, reset };
}

/**
 * The save as if its parts were sent and mined but never reconciled (a reload, or settleMs 0): each attempt
 * SUBMITTED with its hash and no receipt kept, each part not committed. A check then reports each receipt and writes
 * each verdict, two account-lock writes per part.
 */
async function unsettle(inner: Journal, id: Hex): Promise<void> {
  const r = (await inner.getSequence(id)) as SequenceRecord;
  for (const p of r.parts) {
    const a = (await inner.get(p.planId as Hex)) as AttemptRecord;
    const { receipt: _r, committedAt: _c, final: _f, publication: _p, ...rest } = a;
    void [_r, _c, _f, _p];
    await inner.put({
      ...rest,
      stage: "SUBMITTED",
      history: a.history.filter((h) => h.stage !== "COMMITTED"),
    } as AttemptRecord);
  }
  const { final: _sf, ...save } = r;
  void _sf;
  await inner.putSequence({
    ...save,
    state: "IN_FLIGHT",
    parts: r.parts.map((p) => {
      const {
        committed: _a,
        committedAt: _b,
        final: _c,
        publication: _d,
        checkedAt: _e,
        ...bare
      } = p;
      void [_a, _b, _c, _d, _e];
      return bare;
    }),
  });
}

const OPTS = { pollMs: 50, settleMs: 5_000 };
const BUDGET_MS = 300;
const SLACK_MS = 150;

describe("issue 86: a check of another save answers fast while a wallet prompt holds the account's lock", () => {
  it("resume, abandon and both reconcileSequence paths: under 1 s, one shared 300 ms budget, no wallet, no downgrade, then recovery", async () => {
    const me = await fresh();
    const inner = memoryJournal();
    const lock = lockKey({ ...efs.deployment, account: me });
    const tab1 = wallet(me);
    const A = await writerOver(inner, me, tab1);
    const tab2 = wallet(me);
    const two = timed(inner, lock);
    const W = await writerOver(two.journal, me, tab2);
    const check = openJournal(efs, { journal: two.journal });

    // Other saves of this account, sent and mined, then unsettled: B of two parts, C and D of one.
    const made: Hex[] = [];
    for (const parts of [[chunkPart(), chunkPart()], [chunkPart()], [chunkPart()]]) {
      const done = await A.runSequence(parts, OPTS);
      expect(done.state).toBe("COMPLETE");
      made.push(done.sequenceId);
    }
    const [B, C, D] = made as [Hex, Hex, Hex];
    for (const id of made) await unsettle(inner, id);

    // Tab 1: a new save; its wallet prompt opens and stays open (it holds the account's lock).
    tab1.hold();
    const sending = A.runSequence([chunkPart()], OPTS);
    await tab1.prompt;
    const asked = tab2.requests;

    const logRow = (row: Record<string, unknown>) => {
      const out = process.env["EFS_LOCKS_LOG"];
      if (out) appendFileSync(out, `[86] ${JSON.stringify(row)}\n`);
    };
    const measure = async (label: string, id: Hex, call: () => Promise<SequenceProgress>) => {
      const before = (await inner.getSequence(id)) as SequenceRecord;
      two.reset();
      const start = Date.now();
      const p = await call();
      const ms = Date.now() - start;
      const row = {
        label,
        ms,
        lockWaitMs: two.t.waited,
        asks: two.t.asks,
        busy: two.t.busy,
        state: p.state,
        reason: p.reason?.code ?? null,
        committed: p.committed,
      };
      logRow(row);
      const after = (await inner.getSequence(id)) as SequenceRecord;
      return { p, ms, before, after, row };
    };
    const checks = [
      await measure("resume B (two parts)", B, () => W.resume(B, OPTS)),
      await measure("writer.reconcileSequence B", B, () => W.reconcileSequence(B, OPTS)),
      await measure("openJournal.reconcileSequence B", B, () => check.reconcileSequence(B, OPTS)),
      await measure("abandon D", D, () => W.abandon(D, OPTS)),
    ];
    // A standalone verdict: UNKNOWN BUSY, as fast.
    const bPlan = (await inner.getSequence(B))?.parts[0]?.planId as Hex;
    two.reset();
    const v0 = Date.now();
    const verdict = await W.reconcile(bPlan);
    const verdictMs = Date.now() - v0;
    logRow({
      label: "writer.reconcile (one plan of B)",
      ms: verdictMs,
      lockWaitMs: two.t.waited,
      outcome: verdict.outcome,
      reason: verdict.reason?.code ?? null,
    });
    expect(verdict).toMatchObject({ outcome: "UNKNOWN", reason: { code: "BUSY" } });
    expect(verdictMs).toBeLessThan(1_000);
    expect(two.t.waited).toBeLessThanOrEqual(BUDGET_MS + SLACK_MS);
    expect((await inner.get(bPlan))?.stage).toBe("SUBMITTED");
    // The client's press with its timer's check already running on another save.
    two.reset();
    const started = Date.now();
    const running = check.reconcileSequence(C, OPTS).then((p) => ({ p, ms: Date.now() - started }));
    const pressStart = Date.now();
    const press = await W.resume(B, OPTS);
    const pressMs = Date.now() - pressStart;
    const bg = await running;
    logRow({
      label: "press resume B beside a running check of C",
      ms: pressMs,
      checkMs: bg.ms,
      lockWaitMs: two.t.waited,
      asks: two.t.asks,
      busy: two.t.busy,
      state: press.state,
      reason: press.reason?.code ?? null,
    });

    for (const c of checks) {
      expect(c.ms).toBeLessThan(1_000);
      expect(c.row.lockWaitMs as number).toBeLessThanOrEqual(BUDGET_MS + SLACK_MS);
      expect(c.p.reason?.code).toBe("BUSY");
      // No downgrade: the same state, the same parts, nothing abandoned.
      expect(c.after.state).toBe(c.before.state);
      expect(c.after.parts.map((p) => [p.planId, p.committed ?? false])).toEqual(
        c.before.parts.map((p) => [p.planId, p.committed ?? false]),
      );
    }
    expect(pressMs).toBeLessThan(1_000);
    expect(bg.ms).toBeLessThan(1_000);
    expect(two.t.waited).toBeLessThanOrEqual(2 * (BUDGET_MS + SLACK_MS)); // two calls, one budget each
    expect(tab2.requests - asked).toBe(0);

    // The prompt answers; tab 1's save completes, and the next checks settle normally.
    tab1.answer();
    expect((await sending).state).toBe("COMPLETE");
    expect(await W.reconcileSequence(B, OPTS)).toMatchObject({ state: "COMPLETE", committed: 2 });
    expect(await check.reconcileSequence(C, OPTS)).toMatchObject({
      state: "COMPLETE",
      committed: 1,
    });
    expect(await W.reconcileSequence(D, OPTS)).toMatchObject({ state: "COMPLETE", committed: 1 });
    expect(tab2.requests - asked).toBe(0);
  }, 300_000);

  it("one budget for the whole call: a receipt that waited 200 ms leaves 100 ms for the verdict, then BUSY", async () => {
    const me = await fresh();
    const inner = memoryJournal();
    const lock = lockKey({ ...efs.deployment, account: me });
    const w = wallet(me);
    const A = await writerOver(inner, me, w);
    const done = await A.runSequence([chunkPart()], OPTS);
    expect(done.state).toBe("COMPLETE");
    const E = done.sequenceId;
    await unsettle(inner, E);
    const planId = (await inner.getSequence(E))?.parts[0]?.planId as Hex;
    // A holder of the lock for `ms`, from now (a send's short section, then another's).
    const holdFor = (ms: number) => {
      void inner.withLock(lock, true, () => new Promise<void>((ok) => setTimeout(ok, ms)));
    };
    // The receipt's write gets the lock after 200 ms; as it ends, a second holder queues for 400 ms more.
    const two = timed(inner, lock, (n) => {
      if (n === 1) holdFor(400);
    });
    const W = await writerOver(two.journal, me, wallet(me));
    holdFor(200);
    const start = Date.now();
    const p = await W.reconcileSequence(E, OPTS);
    const ms = Date.now() - start;
    const row = {
      label: "reconcileSequence E: receipt then verdict",
      ms,
      lockWaitMs: two.t.waited,
      asks: two.t.asks,
      busy: two.t.busy,
      state: p.state,
      reason: p.reason?.code ?? null,
    };
    const out = process.env["EFS_LOCKS_LOG"];
    if (out) appendFileSync(out, `[86] ${JSON.stringify(row)}\n`);
    expect(p).toMatchObject({ state: "IN_FLIGHT", committed: 0, reason: { code: "BUSY" } });
    expect(two.t.asks).toBe(2); // the receipt's write, then the verdict's
    expect(two.t.busy).toBe(1);
    expect(two.t.waited).toBeGreaterThanOrEqual(BUDGET_MS - 20);
    expect(two.t.waited).toBeLessThanOrEqual(BUDGET_MS + 100); // a per-write budget waits 200 + 300
    expect(ms).toBeLessThan(1_000);
    const rec = (await inner.get(planId)) as AttemptRecord;
    expect(rec.receipt?.status).toBe("success"); // the receipt was written; the verdict was not
    expect(rec.stage).toBe("SUBMITTED");
    // Recovery: once the holders are gone, the next check settles it.
    await new Promise((ok) => setTimeout(ok, 500));
    expect(await W.reconcileSequence(E, OPTS)).toMatchObject({ state: "COMPLETE", committed: 1 });
    expect(w.requests).toBe(1);
  }, 120_000);
});
