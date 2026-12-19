// SPDX-License-Identifier: MIT
// Reconcile never proves "not committed" from a pin older than the finalized block (write-path bug hunt, 2026-12-04).
// The rule "not admitted at the pin, and a finalized block is past the deadline" held only while the pin was at or
// after the finalized block. A pin taken on a lagging endpoint (a reload with no read floor yet, a first endpoint
// stuck at the plan's basis) and a read that fails over to a healthy one could pair a stale "not admitted" with a
// fresh finalized block, and a plan committed and finalized before its deadline was settled as NOT_COMMITTED_PROVEN,
// final: the journal never checked it again, and a sequence offered "Send again" (REORGED_DROPPED). The finalized
// read decides now: this plan's digest there is COMMITTED (final), and "not committed by the deadline" is proven only
// when the finalized block itself, past the deadline, holds no admission. And a reload whose only endpoint is behind
// the block a COMMITTED attempt was seen at (its committedAt) is UNKNOWN BEHIND with the record untouched, never
// "reorged out". A read that proves nothing (an endpoint behind the save, or one that answers no ledger read) moves
// neither the attempt nor its save: "Saved · confirming" stays, and a COMMITTED record from before committedAt is
// moved only by the finalized read. Accounts 70 to 74 of anvil's public development mnemonic.
import { readFileSync } from "node:fs";
import { decodeFunctionData, keccak256, toHex } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, it } from "vitest";
import { createWriter, memoryJournal, openJournal } from "../../src/actions/index.ts";
import type { FetchLike } from "../../src/chain/rpc.ts";
import { createEfs } from "../../src/client.ts";
import type { Hex } from "../../src/core/hex.ts";
import { ledgerReadsAbi } from "../../src/generated/abis.ts";
import { ownChain } from "./own-chain.ts";
import { putInline } from "./recipes.ts";

// A chain of this file's own: it warps time (evm_increaseTime), which the shared fixture chain never sees.
const fixture = ownChain("reconcile-stale-pin");
type Deployment = { seed: { root: { directoryRecordId: Hex } } };
let deployment: Deployment;
let docs: Hex;
beforeAll(() => {
  deployment = JSON.parse(readFileSync(fixture.deployment, "utf8")) as Deployment;
  docs = deployment.seed.root.directoryRecordId;
});
const MN = "test test test test test test test test test test test junk";
const acct = (i: number) => mnemonicToAccount(MN, { addressIndex: i });

async function rpc(method: string, params: unknown[] = []): Promise<unknown> {
  const res = await fetch(fixture.rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return ((await res.json()) as { result?: unknown }).result;
}

const isPublicationAt = (r: { method: string; params: unknown[] }) => {
  if (r.method !== "eth_call") return false;
  try {
    return (
      decodeFunctionData({ abi: ledgerReadsAbi, data: (r.params[0] as { data: Hex }).data })
        .functionName === "publicationAt"
    );
  } catch {
    return false;
  }
};

/**
 * Two honest endpoints: "lag" is a node stuck at block `lagAt` (its latest is that block, it has no finality yet) that
 * rate-limits one kind of call; "good" is the fixture as it is. "lag" is listed first.
 */
function lagThenGood(lagAt: bigint) {
  const fetchImpl: FetchLike = async (url, init) => {
    type Req = { id: number; jsonrpc: string; method: string; params: unknown[] };
    const lag = url.includes("lag=1");
    const real = url.replace(/[?&]lag=1/, "");
    const body = JSON.parse(init.body ?? "null") as Req | Req[];
    const list = Array.isArray(body) ? body : [body];
    if (lag && list.some(isPublicationAt)) {
      // the lagging node rate-limits this call (any per-endpoint failure does the same)
      const out = list.map((r) => ({
        jsonrpc: "2.0",
        id: r.id,
        error: { code: -32005, message: "rate limited" },
      }));
      const text = JSON.stringify(Array.isArray(body) ? out : out[0]);
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        text: async () => text,
        arrayBuffer: async () => new ArrayBuffer(0),
      };
    }
    const reqs = lag
      ? list.map((r) =>
          r.method === "eth_getBlockByNumber" && r.params[0] === "latest"
            ? { ...r, params: [`0x${lagAt.toString(16)}`, ...r.params.slice(1)] }
            : r.method === "eth_getBlockByNumber" && r.params[0] === "finalized"
              ? { ...r, params: ["earliest", ...r.params.slice(1)] }
              : r,
        )
      : list;
    const res = await fetch(real, {
      ...init,
      body: JSON.stringify(Array.isArray(body) ? reqs : reqs[0]),
    } as RequestInit);
    const text = await res.text();
    return {
      ok: res.ok,
      status: res.status,
      headers: res.headers,
      text: async () => text,
      arrayBuffer: async () => new ArrayBuffer(0),
    };
  };
  const sep = fixture.rpcUrl.includes("?") ? "&" : "?";
  return createEfs({
    rpcs: [`${fixture.rpcUrl}${sep}lag=1`, fixture.rpcUrl],
    deployment,
    fetch: fetchImpl,
  });
}

/**
 * A client whose only endpoint is a node stuck at block `at`: its latest is that block and it has no finality yet. With
 * `failCalls`, every eth_call fails instead (a node that answers nothing about the ledger).
 */
function stuckAt(at: bigint, failCalls = false) {
  type Req = { id: number; method: string; params: unknown[] };
  const fetchImpl: FetchLike = async (url, init) => {
    const body = JSON.parse(init.body ?? "null") as Req | Req[];
    const all = Array.isArray(body) ? body : [body];
    if (failCalls && all.some((r) => r.method === "eth_call")) {
      const out = all.map((r) => ({
        jsonrpc: "2.0",
        id: r.id,
        error: { code: -32000, message: "unavailable" },
      }));
      const text = JSON.stringify(Array.isArray(body) ? out : out[0]);
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        text: async () => text,
        arrayBuffer: async () => new ArrayBuffer(0),
      };
    }
    const list = all.map((r) =>
      r.method === "eth_getBlockByNumber" && r.params[0] === "latest"
        ? { ...r, params: [`0x${at.toString(16)}`, ...r.params.slice(1)] }
        : r.method === "eth_getBlockByNumber" && r.params[0] === "finalized"
          ? { ...r, params: ["earliest", ...r.params.slice(1)] }
          : r,
    );
    const res = await fetch(url, {
      ...init,
      body: JSON.stringify(Array.isArray(body) ? list : list[0]),
    } as RequestInit);
    const text = await res.text();
    return {
      ok: res.ok,
      status: res.status,
      headers: res.headers,
      text: async () => text,
      arrayBuffer: async () => new ArrayBuffer(0),
    };
  };
  return createEfs({ rpcs: [fixture.rpcUrl], deployment, fetch: fetchImpl });
}

describe("reconcile on a pin older than the finalized block", () => {
  it("a part committed and finalized before its deadline is COMMITTED, final, on a client whose first endpoint lags", async () => {
    const me = acct(70);
    await rpc("anvil_setBalance", [me.address, toHex(10n ** 20n)]);
    const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
    const journal = memoryJournal();
    const w = await createWriter(efs, {
      authorizer: { kind: "local", profile: "direct", account: me },
      journal,
    });
    const recipe = putInline(
      efs,
      w.principal,
      docs,
      "hunt-reconcile.txt",
      new Uint8Array([7]),
      keccak256(toHex("hunt-reconcile")),
    );
    const done = await w.runSequence([{ ...recipe, deadlineSeconds: 30 }]);
    expect(done).toMatchObject({ state: "COMPLETE", final: false });
    const planId = (await journal.getSequence(done.sequenceId))?.parts[0]?.planId as Hex;
    const attempt = await journal.get(planId);
    const basisBlock = attempt?.plan.basis.blockNumber as bigint; // before the admission
    // Time passes: the admission is finalized and a finalized block is past the deadline.
    await rpc("evm_increaseTime", [120]);
    await rpc("anvil_mine", ["0x50"]);
    // The fixture itself: committed, final.
    expect(await w.reconcile(planId)).toMatchObject({ outcome: "COMMITTED", final: true });
    // Undo the settle so the next client re-checks it (as a reload before the first final check would have it),
    // as a record without committedAt (from before it): nothing then keeps the pin off the lagging endpoint.
    if (!attempt) throw new Error("no attempt");
    const { committedAt: seenAt, ...bare } = attempt;
    expect(seenAt).toBeDefined();
    const reload = async () => {
      const w2 = await createWriter(lagThenGood(basisBlock), {
        authorizer: { kind: "local", profile: "direct", account: me },
        journal,
      });
      return w2.reconcile(planId);
    };
    await journal.put({ ...bare, stage: "COMMITTED", final: false });
    const r = await reload();
    // What the ledger says at the finalized block: this plan's digest, admitted. Expected COMMITTED.
    expect({ outcome: r.outcome, final: r.final }).toEqual({ outcome: "COMMITTED", final: true });
    expect(r.publication).toBe(attempt.publication);
    expect(r.publication).toBeGreaterThan(0n);
    // With committedAt, the lagging endpoint is turned away (BEHIND) and the healthy one answers: the same.
    await journal.put({ ...attempt, stage: "COMMITTED", final: false });
    expect(await reload()).toMatchObject({ outcome: "COMMITTED", final: true });
  });

  it("a reload whose only endpoint is behind the committed block is UNKNOWN BEHIND, the record untouched", async () => {
    const me = acct(73);
    await rpc("anvil_setBalance", [me.address, toHex(10n ** 20n)]);
    const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
    const journal = memoryJournal();
    const w = await createWriter(efs, {
      authorizer: { kind: "local", profile: "direct", account: me },
      journal,
    });
    const p = await w.planActions(
      putInline(
        efs,
        w.principal,
        docs,
        "lag-only.txt",
        new Uint8Array([9]),
        keccak256(toHex("lag-only")),
      ),
    );
    if (p.status !== "PLANNED") throw new Error(p.status);
    expect((await w.run(p.plan)).reconcile).toMatchObject({ outcome: "COMMITTED", final: false });
    const before = await journal.get(p.plan.id);
    expect(before?.committedAt?.blockNumber).toBeGreaterThan(p.plan.basis.blockNumber);
    // Its only endpoint is stuck at the plan's basis, before the admission (its own view is consistent).
    const lagOnly = stuckAt(p.plan.basis.blockNumber);
    const w2 = await createWriter(lagOnly, {
      authorizer: { kind: "local", profile: "direct", account: me },
      journal,
    });
    const r = await w2.reconcile(p.plan.id);
    expect({ outcome: r.outcome, code: r.reason?.code }).toEqual({
      outcome: "UNKNOWN",
      code: "BEHIND",
    });
    expect(await journal.get(p.plan.id)).toEqual(before);
    // A damaged committedAt (a hand-edited or foreign record) is ignored, never a read's floor, never a throw.
    if (!before) throw new Error("no record");
    await journal.put({
      ...before,
      committedAt: { blockNumber: "12", blockHash: "0xnope" },
    } as unknown as typeof before);
    expect(await w.reconcile(p.plan.id)).toMatchObject({ outcome: "COMMITTED" });
  }, 30_000);

  it("the sequence view on such a client shows the save COMPLETE, never 'Send again'", async () => {
    const me = acct(71);
    await rpc("anvil_setBalance", [me.address, toHex(10n ** 20n)]);
    const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
    const journal = memoryJournal();
    const w = await createWriter(efs, {
      authorizer: { kind: "local", profile: "direct", account: me },
      journal,
    });
    const recipe = putInline(
      efs,
      w.principal,
      docs,
      "hunt-reconcile-seq.txt",
      new Uint8Array([8]),
      keccak256(toHex("hunt-reconcile-seq")),
    );
    const done = await w.runSequence([{ ...recipe, deadlineSeconds: 30 }]);
    expect(done).toMatchObject({ state: "COMPLETE", final: false });
    const planId = (await journal.getSequence(done.sequenceId))?.parts[0]?.planId as Hex;
    const basisBlock = (await journal.get(planId))?.plan.basis.blockNumber as bigint;
    await rpc("evm_increaseTime", [120]);
    await rpc("anvil_mine", ["0x50"]);
    // Records without the blocks they were seen at (from before them): nothing keeps the pin off the lagging endpoint.
    const attempt = await journal.get(planId);
    if (!attempt) throw new Error("no attempt");
    const { committedAt: _a, ...bare } = attempt;
    void _a;
    await journal.put(bare);
    const seq = await journal.getSequence(done.sequenceId);
    if (!seq) throw new Error("no sequence");
    await journal.putSequence({
      ...seq,
      parts: seq.parts.map(({ committedAt: _p, ...part }) => part),
    });
    // A wallet-free view on a client whose first endpoint lags: what the app shows on start.
    const view = openJournal(lagThenGood(basisBlock), { journal });
    const p = await view.reconcileSequence(done.sequenceId);
    expect({ state: p.state, committed: p.committed, reason: p.reason?.code }).toEqual({
      state: "COMPLETE",
      committed: 1,
      reason: undefined,
    });
  });
});

describe("a read that proves nothing never moves a save (PM ruling, 2026-12-04)", () => {
  /** One part saved COMPLETE (not final) by account 74; its journal and the block its admission was seen at. */
  async function savedOnce(name: string) {
    const me = acct(74);
    await rpc("anvil_setBalance", [me.address, toHex(10n ** 20n)]);
    const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
    const journal = memoryJournal();
    const w = await createWriter(efs, {
      authorizer: { kind: "local", profile: "direct", account: me },
      journal,
    });
    const done = await w.runSequence([
      putInline(efs, w.principal, docs, name, new Uint8Array([7]), keccak256(toHex(name))),
    ]);
    expect(done).toMatchObject({ state: "COMPLETE", final: false, committed: 1 });
    const seq = await journal.getSequence(done.sequenceId);
    const planId = seq?.parts[0]?.planId as Hex;
    const basisBlock = (await journal.get(planId))?.plan.basis.blockNumber as bigint;
    return { journal, sequenceId: done.sequenceId, seq, planId, basisBlock };
  }

  it("an endpoint behind the save leaves it 'Saved · confirming', never back to 'Saving'", async () => {
    const s = await savedOnce("seq-lag-only.txt");
    const attempt = await s.journal.get(s.planId);
    const view = openJournal(stuckAt(s.basisBlock), { journal: s.journal });
    const p = await view.reconcileSequence(s.sequenceId);
    expect({ state: p.state, committed: p.committed, final: p.final }).toEqual({
      state: "COMPLETE",
      committed: 1,
      final: false,
    });
    // Neither record moved: the part keeps its committed flag and the block it was seen at.
    expect(await s.journal.get(s.planId)).toEqual(attempt);
    expect((await s.journal.getSequence(s.sequenceId))?.parts[0]).toMatchObject({
      committed: true,
      committedAt: s.seq?.parts[0]?.committedAt,
    });
  });

  it("a part takes its attempt's block only when its save already knows its chain", async () => {
    // A save whose record lacks the chain (genesisHash) and the part's block: as after a crash between the attempt's
    // write and the save's. The attempt's block may belong to a chain since reset, so it is not copied: copying it
    // would stamp it with the current chain's genesis and hold every later read on this chain BEHIND.
    const s = await savedOnce("seq-no-chain.txt");
    const seq = await s.journal.getSequence(s.sequenceId);
    if (!seq) throw new Error("no sequence");
    const { genesisHash: _g, ...bare } = seq;
    void _g;
    await s.journal.putSequence({
      ...bare,
      parts: seq.parts.map(({ committedAt: _p, ...part }) => part),
    });
    expect((await s.journal.get(s.planId))?.committedAt).toBeDefined();
    const view = openJournal(stuckAt(s.basisBlock), { journal: s.journal });
    const p = await view.reconcileSequence(s.sequenceId);
    expect({ state: p.state, committed: p.committed, final: p.final }).toEqual({
      state: "COMPLETE",
      committed: 1,
      final: false,
    });
    const after = await s.journal.getSequence(s.sequenceId);
    expect(after?.parts[0]).toMatchObject({ committed: true });
    expect(after?.parts[0]).not.toHaveProperty("committedAt");
    expect(after).not.toHaveProperty("genesisHash");
  });

  it("an endpoint that answers no ledger read leaves it as it was", async () => {
    const s = await savedOnce("seq-no-answer.txt");
    const head = BigInt((await rpc("eth_blockNumber")) as Hex);
    const view = openJournal(stuckAt(head, true), { journal: s.journal });
    const p = await view.reconcileSequence(s.sequenceId);
    expect({ state: p.state, committed: p.committed, final: p.final }).toEqual({
      state: "COMPLETE",
      committed: 1,
      final: false,
    });
    expect((await s.journal.getSequence(s.sequenceId))?.parts[0]).toMatchObject({
      committed: true,
      committedAt: s.seq?.parts[0]?.committedAt,
    });
  });
});

describe("a COMMITTED record from before committedAt (PM ruling, 2026-12-04)", () => {
  // The same rule: an absence at the latest block is no proof, so only the finalized read moves the record.
  it("stays put on a lagging latest, then becomes COMMITTED final once finality shows it", async () => {
    const me = acct(72);
    await rpc("anvil_setBalance", [me.address, toHex(10n ** 20n)]);
    const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
    const journal = memoryJournal();
    const w = await createWriter(efs, {
      authorizer: { kind: "local", profile: "direct", account: me },
      journal,
    });
    const p = await w.planActions(
      putInline(
        efs,
        w.principal,
        docs,
        "pre-1b.txt",
        new Uint8Array([5]),
        keccak256(toHex("pre-1b")),
      ),
    );
    if (p.status !== "PLANNED") throw new Error(p.status);
    expect((await w.run(p.plan)).reconcile).toMatchObject({ outcome: "COMMITTED", final: false });
    const seen = await journal.get(p.plan.id);
    if (!seen) throw new Error("no record");
    const { committedAt: _c, ...bare } = seen;
    void _c;
    await journal.put(bare);
    // (a) Its only endpoint is stuck at the plan's basis, before the admission, with no finality yet.
    const w2 = await createWriter(stuckAt(p.plan.basis.blockNumber), {
      authorizer: { kind: "local", profile: "direct", account: me },
      journal,
    });
    const r = await w2.reconcile(p.plan.id);
    expect({ outcome: r.outcome, code: r.reason?.code }).toEqual({
      outcome: "UNKNOWN",
      code: "NOT_YET_DECIDABLE",
    });
    expect(await journal.get(p.plan.id)).toEqual(bare);
    // (b) Finality shows the admission: COMMITTED, final.
    await rpc("anvil_mine", ["0x50"]);
    expect(await w.reconcile(p.plan.id)).toMatchObject({ outcome: "COMMITTED", final: true });
    expect(await journal.get(p.plan.id)).toMatchObject({ stage: "COMMITTED", final: true });
  }, 30_000);

  it("(c) resolves to NOT_COMMITTED_PROVEN once the finalized block past the deadline lacks it", async () => {
    const me = acct(72);
    const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
    const journal = memoryJournal();
    const w = await createWriter(efs, {
      authorizer: { kind: "local", profile: "direct", account: me },
      journal,
    });
    const p = await w.planActions({
      ...putInline(
        efs,
        w.principal,
        docs,
        "pre-1b-never.txt",
        new Uint8Array([6]),
        keccak256(toHex("pre-1b-never")),
      ),
      deadlineSeconds: 30,
    });
    if (p.status !== "PLANNED") throw new Error(p.status);
    // A COMMITTED record (not final, no committedAt) for a plan that was never sent.
    await journal.put({
      schema: "efs-sdk-attempt/1",
      planId: p.plan.id,
      plan: p.plan,
      stage: "COMMITTED",
      publication: 1n,
      final: false,
      history: [{ stage: "COMMITTED", at: Date.now() }],
    });
    // Before the deadline, an absence proves nothing: the record stays.
    const early = await w.reconcile(p.plan.id);
    expect(early.outcome).toBe("UNKNOWN");
    expect(await journal.get(p.plan.id)).toMatchObject({ stage: "COMMITTED", final: false });
    // A finalized block past the deadline holds no admission: not committed, final.
    await rpc("evm_increaseTime", [120]);
    await rpc("anvil_mine", ["0x50"]);
    expect(await w.reconcile(p.plan.id)).toMatchObject({
      outcome: "NOT_COMMITTED_PROVEN",
      final: true,
    });
  }, 30_000);
});
