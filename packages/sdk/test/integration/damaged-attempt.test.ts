// SPDX-License-Identifier: MIT
// A journaled attempt whose principal, nonce or deadline is damaged (issue 77). Reconcile used to answer UNKNOWN
// RECORD_DAMAGED, retry "never", while abandon refused the save as IN_FLIGHT: no exit. Now:
//   - reconcile recovers the lookup from the plan's own calldata (nonce, deadline) and the scoped account (principal),
//     only when the whole identity chain holds (lock, exact re-encoding, digest = plan id), and reads the ledger as for
//     any record, on a temporary candidate: the stored plan is never repaired;
//   - a well-typed wrong value (another plan's nonce, an earlier deadline) is caught, a zero deadline never expires,
//     and a receipt is a lead only;
//   - the nonce rule validates or recovers a record before it compares nonces: a recovered nonce holds its slot, an
//     unrecoverable record holds every nonce of the account until it is discarded;
//   - the twin check never throws on another record's damage: such a record is the nonce rule's;
//   - every plan checkPlan accepts is intact in lookupOf (planner output, each key path);
//   - discardDamagedAttempt stops local tracking of an unrecoverable attempt (evidence kept, idempotent across a
//     restart); its save becomes abandon-only, other parts untouched.
// Every damaged path counts the writer's wallet requests: none. Transactions that "went out" are sent straight to the
// node (impersonated), never through the counted wallet.
// Accounts 994–999 of anvil's public development mnemonic (used by no other test file), impersonated.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeFunctionData, keccak256, toHex } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
// @ts-expect-error tools/fixture.mjs is plain JS without declarations
import { down, up } from "../../../../tools/fixture.mjs";
import { EMPTY_GUARD } from "../../src/actions/guard.ts";
import { createWriter, type Journal, lockKey, memoryJournal } from "../../src/actions/index.ts";
import type {
  AttemptRecord,
  AttemptStage,
  SequencePart,
  SequenceRecord,
} from "../../src/actions/journal.ts";
import { lookupOf } from "../../src/actions/lookup.ts";
import { actionsHash, checkPlan } from "../../src/actions/plan.ts";
import { nonceHolds } from "../../src/actions/send.ts";
import { partsHashOf } from "../../src/actions/sequence.ts";
import type { Plan } from "../../src/actions/types.ts";
import { createEfs, type Efs } from "../../src/client.ts";
import { encode } from "../../src/content/codec.ts";
import { type Hex, ZERO_WORD } from "../../src/core/hex.ts";
import { planCreateFolder } from "../../src/files/entries.ts";
import { ledgerAbi } from "../../src/generated/abis.ts";
import { ACTION } from "../../src/generated/constants.ts";
import { fileJournal } from "../../src/node/journal.ts";
import { nativeIntentDigest } from "../../src/protocol/keys.ts";
import { ownChain } from "./own-chain.ts";

// A chain of this file's own: it warps time (evm_increaseTime), which the shared fixture chain never sees.
const fixture = ownChain("damaged-attempt");
let deployment: ReturnType<typeof JSON.parse>; // what JSON.parse gives, as before
let efs: Efs;
beforeAll(() => {
  deployment = JSON.parse(readFileSync(fixture.deployment, "utf8"));
  efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
});
const MNEMONIC = "test test test test test test test test test test test junk";
const acct = (i: number) =>
  mnemonicToAccount(MNEMONIC, { addressIndex: i }).address.toLowerCase() as Hex;
const RECOVER = acct(994);
const HOLD = acct(995);
const DISCARD = acct(996);
const DEADLINE = acct(997);
const RECEIPT = acct(998);
const TWIN = acct(999);

/** Codex's words for a discard, verbatim (issue 77 scope). */
const WORDS =
  "This may already have been saved or could still go through. Discarding stops local tracking, not the transaction. Saving again could duplicate it or cost another fee.";

async function rpcAt(url: string, method: string, params: unknown[] = []): Promise<unknown> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const j = (await res.json()) as { result?: unknown; error?: { code: number; message: string } };
  if (j.error) throw Object.assign(new Error(j.error.message), { code: j.error.code });
  return j.result;
}
/** This file's chain: plain mining and the file's small warps (see OWN_NAME for the rewind test's own). */
const rpc = (method: string, params: unknown[] = []) => rpcAt(fixture.rpcUrl, method, params);
const mined = async (txHash: Hex, url = fixture.rpcUrl) => {
  for (let i = 0; i < 200; i++) {
    const r = (await rpcAt(url, "eth_getTransactionReceipt", [txHash])) as { status?: Hex } | null;
    if (r) return r;
    await new Promise((ok) => setTimeout(ok, 25));
  }
  throw new Error(`not mined: ${txHash}`);
};
/** The plan's own transaction, sent straight to the node: it "went out" without the counted wallet. */
async function broadcast(me: Hex, plan: Plan): Promise<Hex> {
  const tx = (await rpc("eth_sendTransaction", [
    { from: me, to: efs.deployment.ledger, data: plan.calldata, gas: "0xe4e1c0" },
  ])) as Hex;
  const r = await mined(tx);
  if (r.status !== "0x1") throw new Error(`the plan's transaction reverted: ${tx}`);
  return tx;
}
/** A successful transaction from `me` that is not any plan: a plain transfer to itself. */
async function unrelatedSuccess(me: Hex): Promise<Hex> {
  const tx = (await rpc("eth_sendTransaction", [{ from: me, to: me, value: "0x1" }])) as Hex;
  await mined(tx);
  return tx;
}
const finalize = () => rpc("anvil_mine", ["0x50"]); // anvil finalizes 64 blocks behind the head
const warp = async (seconds: number, url = fixture.rpcUrl) => {
  await rpcAt(url, "evm_increaseTime", [seconds]);
  await rpcAt(url, "evm_mine");
};

/** A wallet for `me` that counts every request it gets. */
function wallet(me: Hex, url = fixture.rpcUrl) {
  const w = {
    requests: [] as string[],
    provider: {
      async request({ method, params }: { method: string; params?: unknown[] }): Promise<unknown> {
        w.requests.push(method);
        if (method === "eth_accounts" || method === "eth_requestAccounts") return [me];
        if (method === "wallet_getCapabilities")
          throw Object.assign(new Error("no"), { code: -32601 });
        return rpcAt(url, method, params ?? []);
      },
    },
  };
  return w;
}
const writerFor = (me: Hex, w: ReturnType<typeof wallet>, journal: Journal, e = efs) =>
  createWriter(e, {
    authorizer: { kind: "eip1193", profile: "direct", provider: w.provider, account: me },
    journal,
  });

let seed = 0;
/** One chunk record: a publication any account may make. */
function chunkPart(e = efs) {
  const b = encode.chunk(new Uint8Array(48).fill(++seed).map((x, i) => x ^ (i === 0 ? 0x77 : 0)));
  return {
    actions: [
      {
        kind: ACTION.PUBLISH,
        typeId: (e.deployment.typeIds as Record<string, Hex>)["files-bytes/1"] as Hex,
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
    effects: [{ code: "test.damaged-attempt", args: { seed: String(seed) } }],
  };
}
async function planned(
  writer: Awaited<ReturnType<typeof writerFor>>,
  o: { deadlineSeconds?: number } = {},
  e = efs,
) {
  const p = await writer.planActions({ ...chunkPart(e), ...o });
  if (p.status !== "PLANNED") throw new Error(`${p.status} ${p.reason.code}`);
  return p.plan;
}
/** The same publication signed with another deadline: calldata, digest and id derived again. */
function withDeadline(plan: Plan, deadline: bigint): Plan {
  const ctx = {
    nonce: plan.nonce,
    deadline,
    expectedExecutionSet: plan.executionSet,
    expectedAcceptanceProfile: plan.acceptanceProfile,
  };
  const guard = plan.guard ?? EMPTY_GUARD;
  const digest = nativeIntentDigest({
    realmId: plan.realmId,
    principal: plan.principal,
    nonce: plan.nonce,
    deadline,
    expectedExecutionSet: plan.executionSet,
    expectedAcceptanceProfile: plan.acceptanceProfile,
    guardHash: keccak256(guard),
    actionsHash: actionsHash(plan.actions),
  });
  return {
    ...plan,
    deadline,
    id: digest,
    digest,
    calldata: encodeFunctionData({
      abi: ledgerAbi,
      functionName: "execute",
      args: [plan.actions as never, plan.bodies, ctx, guard],
    }),
  };
}
/** `plan` with each named field replaced, or removed when the value is undefined. */
function damage(plan: Plan, fields: Record<string, unknown>): Plan {
  const p = { ...plan } as Record<string, unknown>;
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined) delete p[k];
    else p[k] = v;
  }
  return p as unknown as Plan;
}
const record = (
  plan: Plan,
  stage: AttemptStage,
  extra: Partial<AttemptRecord> = {},
  planId: Hex = plan.id ?? (extra.planId as Hex),
): AttemptRecord => ({
  schema: "efs-sdk-attempt/1",
  planId,
  plan,
  stage,
  history: [{ stage, at: 1 }],
  ...extra,
});
const NO_PRINCIPAL_OR_NONCE = { principal: undefined, nonce: undefined };
/** Nothing in the calldata to recover from, and no nonce: reconcile can't read it. */
const UNRECOVERABLE = { principal: undefined, nonce: undefined, calldata: "0x" };

const dirs: string[] = [];
const tempDir = () => {
  const d = mkdtempSync(join(tmpdir(), "efs-issue77-"));
  dirs.push(d);
  return d;
};

beforeAll(async () => {
  for (const me of [RECOVER, HOLD, DISCARD, DEADLINE, RECEIPT, TWIN]) {
    await rpc("anvil_impersonateAccount", [me]);
    await rpc("anvil_setBalance", [me, "0x56bc75e2d63100000"]);
  }
});
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

describe("reconcile recovers the lookup from the calldata (issue 77)", () => {
  it("the no-hash path: principal and nonce don't encode, the plan went out with no hash recorded: COMMITTED, and again after a restart, with no wallet request", async () => {
    const dir = tempDir();
    const w = wallet(RECOVER);
    const writer = await writerFor(RECOVER, w, fileJournal(dir));
    const plan = await planned(writer);
    const damaged = damage(plan, NO_PRINCIPAL_OR_NONCE);
    await fileJournal(dir).put(record(damaged, "SUBMISSION_POSSIBLE"));
    await broadcast(RECOVER, plan);
    // A restart: a new journal over the same directory, a new writer.
    const again = await writerFor(RECOVER, w, fileJournal(dir));
    expect(await again.reconcile(plan.id)).toMatchObject({ outcome: "COMMITTED" });
    // The temporary candidate was read; the stored plan was never repaired.
    const kept = await fileJournal(dir).get(plan.id);
    expect(kept?.stage).toBe("COMMITTED");
    expect(kept?.plan).toEqual(damaged);
    expect(kept?.plan).not.toHaveProperty("nonce");
    expect(w.requests).toEqual([]);
  });

  it("the recorded-hash path: SUBMITTED with its hash, principal and nonce damaged: COMMITTED, no wallet request", async () => {
    const w = wallet(RECOVER);
    const journal = memoryJournal();
    const writer = await writerFor(RECOVER, w, journal);
    const plan = await planned(writer);
    const tx = await broadcast(RECOVER, plan);
    await journal.put(
      record(damage(plan, { principal: 7, nonce: "seven" }), "SUBMITTED", { txHash: tx }),
    );
    expect(await writer.reconcile(plan.id)).toMatchObject({ outcome: "COMMITTED" });
    expect(w.requests).toEqual([]);
  });

  it("a well-typed wrong nonce (an earlier plan's, admitted and final) is caught: COMMITTED, never NOT_COMMITTED_PROVEN", async () => {
    const w = wallet(RECOVER);
    const journal = memoryJournal();
    const writer = await writerFor(RECOVER, w, journal);
    const first = await planned(writer);
    await broadcast(RECOVER, first);
    const second = await planned(writer);
    expect(second.nonce).toBe(first.nonce + 1n);
    await broadcast(RECOVER, second);
    await finalize();
    await journal.put(record(damage(second, { nonce: first.nonce }), "SUBMITTED"));
    expect(await writer.reconcile(second.id)).toMatchObject({ outcome: "COMMITTED", final: true });
    expect(w.requests).toEqual([]);
  });

  it("another plan's calldata in the record: the digest names another plan, so UNKNOWN RECORD_DAMAGED, never a verdict", async () => {
    const w = wallet(RECOVER);
    const journal = memoryJournal();
    const writer = await writerFor(RECOVER, w, journal);
    const other = await planned(writer);
    await broadcast(RECOVER, other);
    await finalize();
    const mine = await planned(writer); // never sent
    await journal.put(
      record(damage(mine, { calldata: other.calldata, nonce: other.nonce }), "SUBMISSION_POSSIBLE"),
    );
    const r = await writer.reconcile(mine.id);
    expect([r.outcome, r.reason?.code, r.reason?.retry]).toEqual([
      "UNKNOWN",
      "RECORD_DAMAGED",
      "never",
    ]);
    expect(w.requests).toEqual([]);
  });

  it("recovered, an unsent plan settles NOT_COMMITTED_PROVEN the ordinary way: a finalized block past its real deadline", async () => {
    const w = wallet(RECOVER);
    const journal = memoryJournal();
    const writer = await writerFor(RECOVER, w, journal);
    const plan = await planned(writer, { deadlineSeconds: 5 });
    await journal.put(record(damage(plan, NO_PRINCIPAL_OR_NONCE), "SUBMISSION_POSSIBLE"));
    expect(await writer.reconcile(plan.id)).toMatchObject({
      outcome: "UNKNOWN",
      reason: { code: "NOT_YET_DECIDABLE" },
    });
    await warp(60);
    await finalize();
    expect(await writer.reconcile(plan.id)).toMatchObject({
      outcome: "NOT_COMMITTED_PROVEN",
      final: true,
    });
    expect(w.requests).toEqual([]);
  });
});

describe("no release on a journal's deadline alone (issue 77)", () => {
  it("an earlier deadline in the record is caught: a finalized block past it proves nothing, and the plan still lands", async () => {
    const w = wallet(DEADLINE);
    const journal = memoryJournal();
    const writer = await writerFor(DEADLINE, w, journal);
    const plan = await planned(writer);
    await journal.put(record(damage(plan, { deadline: 1n }), "SUBMISSION_POSSIBLE"));
    await finalize();
    expect(await writer.reconcile(plan.id)).toMatchObject({
      outcome: "UNKNOWN",
      reason: { code: "NOT_YET_DECIDABLE" },
    });
    await broadcast(DEADLINE, plan);
    expect(await writer.reconcile(plan.id)).toMatchObject({ outcome: "COMMITTED" });
    expect(w.requests).toEqual([]);
  });

  it("a zero deadline never expires: past every finalized block it is UNKNOWN, intact or recovered, and it lands later", async () => {
    const w = wallet(DEADLINE);
    const intact = memoryJournal();
    const damagedJournal = memoryJournal();
    const writer = await writerFor(DEADLINE, w, intact);
    const recovering = await writerFor(DEADLINE, w, damagedJournal);
    const plan = withDeadline(await planned(writer), 0n);
    await intact.put(record(plan, "SUBMISSION_POSSIBLE"));
    await damagedJournal.put(record(damage(plan, NO_PRINCIPAL_OR_NONCE), "SUBMISSION_POSSIBLE"));
    // Every block is past a deadline of 0 (no warp: a basis far ahead of this device's clock can't be planned on).
    await finalize();
    for (const wr of [writer, recovering])
      expect(await wr.reconcile(plan.id)).toMatchObject({
        outcome: "UNKNOWN",
        reason: { code: "NOT_YET_DECIDABLE" },
      });
    // It could still go through: sent now, it is admitted.
    await broadcast(DEADLINE, plan);
    for (const wr of [writer, recovering])
      expect(await wr.reconcile(plan.id)).toMatchObject({ outcome: "COMMITTED" });
    expect(w.requests).toEqual([]);
  });
});

// This test rewinds a chain (evm_snapshot, evm_revert) and sets block timestamps: it runs on a chain of its own, as
// read-floor's chain B does, apart from the file's other tests (and never on the shared fixture chain, which no file
// warps: the planner allows a chain at most CLOCK_SKEW_SECONDS ahead of the device's clock).
const OWN_NAME = `sdk-it-issue77-${process.pid}`;
describe("a recovered holder's deadline release is the nonce hold's only (call 3; a chain of its own)", () => {
  let own: { rpcUrl: string; doc: unknown; efs: typeof efs };
  beforeAll(async () => {
    const ready = up(OWN_NAME, { ttlSeconds: 600 }) as { rpcUrl: string; deployment: string };
    const doc = JSON.parse(readFileSync(ready.deployment, "utf8"));
    own = { rpcUrl: ready.rpcUrl, doc, efs: createEfs({ rpcs: [ready.rpcUrl], deployment: doc }) };
    await rpcAt(own.rpcUrl, "anvil_impersonateAccount", [DEADLINE]);
    await rpcAt(own.rpcUrl, "anvil_setBalance", [DEADLINE, "0x56bc75e2d63100000"]);
  }, 180_000);
  afterAll(() => {
    down(OWN_NAME);
  });

  it("recomputed from the current head at each send: equal keeps it, later releases it, an unread head or a reorg back restores it; the record is never touched", async () => {
    const url = own.rpcUrl;
    const on = (method: string, params: unknown[] = []) => rpcAt(url, method, params);
    const w = wallet(DEADLINE, url);
    const journal = memoryJournal();
    const writer = await writerFor(DEADLINE, w, journal, own.efs);
    const holder = await planned(writer, { deadlineSeconds: 30 }, own.efs); // never sent
    const stored = record(damage(holder, NO_PRINCIPAL_OR_NONCE), "SUBMISSION_POSSIBLE");
    await journal.put(stored);
    const before = structuredClone(await journal.get(holder.id));
    const next = await planned(writer, {}, own.efs);
    expect(next.nonce).toBe(holder.nonce);
    const lock = lockKey(next);
    const holdAt = async (e = own.efs) => (await nonceHolds(e, journal, lock, [next]))[0]?.hold;
    const recovered = {
      record: { planId: holder.id },
      damaged: { recovered: true, deadline: holder.deadline },
    };
    expect(await holdAt()).toMatchObject(recovered);
    const snap = await on("evm_snapshot");
    // The head exactly at the deadline: the ledger still admits the plan in that block, so the hold stays.
    await on("anvil_setNextBlockTimestamp", [Number(holder.deadline)]);
    await on("evm_mine");
    expect(await holdAt()).toMatchObject(recovered);
    await warp(60, url);
    expect(await holdAt()).toBeUndefined(); // strictly later: released
    // No head read (the only endpoint down): held, whatever the chain says.
    const dead = createEfs({ rpcs: ["http://127.0.0.1:9/"], deployment: own.doc as never });
    expect(await holdAt(dead)).toMatchObject(recovered);
    // A reorg back to before the deadline: held again, since nothing was stored as released.
    await on("evm_revert", [snap]);
    expect(await holdAt()).toMatchObject(recovered);
    expect(await journal.get(holder.id)).toEqual(before);
    // Past it again, a send that passes the expired holder goes; the holder stays unresolved and untouched.
    await warp(60, url);
    const sent = await writer.send(next);
    expect(sent.status).toBe("SUBMITTED");
    if (sent.status === "SUBMITTED") await mined(sent.txHash, url);
    expect(await journal.get(holder.id)).toEqual(before);
    expect((await journal.unresolved(lock)).map((r) => r.planId)).toContain(holder.id);
    expect(w.requests.filter((m) => m === "eth_sendTransaction")).toHaveLength(1);
  });
});

describe("a receipt is a lead only (issue 77)", () => {
  it("an unrelated successful receipt on a damaged record: never COMMITTED, and it releases no nonce hold", async () => {
    const w = wallet(RECEIPT);
    const journal = memoryJournal();
    const writer = await writerFor(RECEIPT, w, journal);
    const plan = await planned(writer); // never sent
    const tx = await unrelatedSuccess(RECEIPT);
    await journal.put(
      record(damage(plan, { principal: undefined }), "SUBMITTED", {
        txHash: tx,
        receipt: {
          status: "success",
          at: { blockNumber: 1n, blockHash: ZERO_WORD },
          txHash: tx,
        },
      }),
    );
    expect(await writer.reconcile(plan.id)).toMatchObject({
      outcome: "UNKNOWN",
      reason: { code: "NOT_YET_DECIDABLE" },
    });
    // A new save at the same ledger nonce is held, though the recorded hash has a successful receipt.
    const next = await planned(writer);
    expect(next.nonce).toBe(plan.nonce);
    const sent = await writer.send(next);
    expect(sent).toMatchObject({
      status: "NOT_SENT",
      reason: {
        code: "NONCE_IN_FLIGHT",
        nonceHolder: { planId: plan.id, nonce: plan.nonce, damaged: true },
      },
    });
    expect(w.requests).toEqual([]);
  });
});

describe("the nonce rule validates or recovers before it filters (issue 77)", () => {
  it("a recovered nonce holds its slot: a new save at that nonce is held, even when the hold is named, with no wallet request", async () => {
    const w = wallet(HOLD);
    const journal = memoryJournal();
    const writer = await writerFor(HOLD, w, journal);
    const holder = await planned(writer); // never sent
    await journal.put(record(damage(holder, NO_PRINCIPAL_OR_NONCE), "SUBMISSION_POSSIBLE"));
    const next = await planned(writer);
    expect(next.nonce).toBe(holder.nonce);
    for (const o of [{}, { passHold: holder.id }])
      expect(await writer.send(next, o)).toMatchObject({
        status: "NOT_SENT",
        reason: {
          code: "NONCE_IN_FLIGHT",
          nonceHolder: { planId: holder.id, nonce: holder.nonce, why: "unchecked", damaged: true },
        },
      });
    expect(w.requests).toEqual([]);
  });

  it("an unrecoverable record holds every nonce of the account until it is discarded", async () => {
    const w = wallet(HOLD);
    const journal = memoryJournal();
    const writer = await writerFor(HOLD, w, journal);
    const holder = await planned(writer);
    await journal.put(record(damage(holder, UNRECOVERABLE), "SUBMISSION_POSSIBLE"));
    // Another publication takes the account's nonce meanwhile: the next save has a nonce the record never named.
    await broadcast(HOLD, await planned(writer));
    const next = await planned(writer);
    expect(next.nonce).toBe(holder.nonce + 1n);
    for (const o of [{}, { passHold: holder.id }])
      expect(await writer.send(next, o)).toMatchObject({
        status: "NOT_SENT",
        reason: {
          code: "NONCE_IN_FLIGHT",
          retry: "after-review",
          nonceHolder: { planId: holder.id, why: "unchecked", damaged: true },
        },
      });
    expect(w.requests).toEqual([]);
    // Discarded, it holds nothing: the save goes.
    expect(await writer.discardDamagedAttempt(holder.id)).toMatchObject({ status: "DISCARDED" });
    expect(w.requests).toEqual([]);
    // From a review that shows the discard (issue 90's advisory).
    const sent = await writer.send(next, { reviewedAdvisory: await writer.discardAdvisory() });
    expect(sent.status).toBe("SUBMITTED");
    if (sent.status === "SUBMITTED") await mined(sent.txHash);
  });
});

describe("the twin check never throws on another record's damage (issue 77)", () => {
  it("an unrecoverable record with its actions or bodies missing or malformed: every send answers NONCE_IN_FLIGHT, damaged, nothing thrown, no wallet request", async () => {
    for (const broken of [
      { actions: undefined },
      { bodies: undefined },
      { actions: "0x" },
      { bodies: [7] },
    ]) {
      const w = wallet(TWIN);
      const journal = memoryJournal();
      const writer = await writerFor(TWIN, w, journal);
      const holder = await planned(writer);
      await journal.put(record(damage(holder, { ...UNRECOVERABLE, ...broken }), "SUBMITTED"));
      const next = await planned(writer);
      expect(await writer.send(next)).toMatchObject({
        status: "NOT_SENT",
        reason: {
          code: "NONCE_IN_FLIGHT",
          retry: "after-review",
          nonceHolder: { planId: holder.id, why: "unchecked", damaged: true },
        },
      });
      expect(w.requests).toEqual([]);
    }
  });

  it("an intact lookup with its stored actions missing: not a twin; its own nonce is held, as for any record, no wallet request", async () => {
    const w = wallet(TWIN);
    const journal = memoryJournal();
    const writer = await writerFor(TWIN, w, journal);
    const holder = await planned(writer);
    await journal.put(record(damage(holder, { actions: undefined }), "SUBMISSION_POSSIBLE"));
    const next = await planned(writer);
    expect(next.nonce).toBe(holder.nonce);
    const out = await writer.send(next);
    expect(out).toMatchObject({
      status: "NOT_SENT",
      reason: {
        code: "NONCE_IN_FLIGHT",
        nonceHolder: { planId: holder.id, nonce: holder.nonce, why: "unchecked" },
      },
    });
    expect(out.status === "NOT_SENT" && out.reason.nonceHolder?.damaged).toBeUndefined();
    expect(w.requests).toEqual([]);
  });

  it("an unrecoverable record of the same publication, its actions well formed, is still a twin: ALREADY_ATTEMPTED names it, discard is its exit, no wallet request", async () => {
    const w = wallet(TWIN);
    const journal = memoryJournal();
    const writer = await writerFor(TWIN, w, journal);
    const input = chunkPart();
    const first = await writer.planActions({ ...input, deadlineSeconds: 600 });
    const again = await writer.planActions({ ...input, deadlineSeconds: 700 });
    if (first.status !== "PLANNED" || again.status !== "PLANNED") throw new Error("not planned");
    expect(again.plan.id).not.toBe(first.plan.id);
    await journal.put(record(damage(first.plan, UNRECOVERABLE), "SUBMITTED"));
    expect(await writer.send(again.plan)).toMatchObject({
      status: "NOT_SENT",
      reason: { code: "ALREADY_ATTEMPTED", twin: { planId: first.plan.id, stage: "SUBMITTED" } },
    });
    expect(await writer.reconcile(first.plan.id)).toMatchObject({
      outcome: "UNKNOWN",
      reason: { code: "RECORD_DAMAGED", retry: "never" },
    });
    expect(await writer.discardDamagedAttempt(first.plan.id)).toMatchObject({
      status: "DISCARDED",
    });
    expect(w.requests).toEqual([]);
  });
});

describe("every plan checkPlan accepts is intact in lookupOf (issue 77)", () => {
  // The two derive one identity: checkPlan (plan.ts) and lookupOf (lookup.ts) must agree on every plan the planner
  // makes, or a clean attempt would be read as damaged. A new key profile changes both together; this pins them.
  it("planner output: with and without a guard, with and without genesisBlockHash, a sequence part, eip1193 and local accounts", async () => {
    const { blockHash: _, ...genesis } = deployment.genesis;
    const bare = createEfs({ rpcs: [fixture.rpcUrl], deployment: { ...deployment, genesis } });
    expect(efs.deployment.genesisBlockHash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(bare.deployment.genesisBlockHash).toBeUndefined();
    const local = mnemonicToAccount(MNEMONIC, { addressIndex: 999 });
    let seen = 0;
    for (const e of [efs, bare])
      for (const authorizer of [
        {
          kind: "eip1193" as const,
          profile: "direct" as const,
          provider: wallet(TWIN).provider,
          account: TWIN,
        },
        { kind: "local" as const, profile: "direct" as const, account: local },
      ]) {
        const writer = await createWriter(e, { authorizer, journal: memoryJournal() });
        const folder = await planCreateFolder(e, writer, {
          folder: { kind: "home", address: TWIN },
          name: `inv-${++seed}-${Date.now().toString(36)}`,
        });
        if (folder.status !== "PLANNED") throw new Error(folder.status);
        const first = folder.parts[0] as SequencePart;
        expect(first.guard?.length).toBeGreaterThan(0); // the fixture's Realm has the guard on
        const guarded = await writer.planActions({
          actions: first.actions,
          bodies: first.bodies,
          effects: first.effects,
          guard: first.guard ?? [],
        });
        const plain = await writer.planActions(chunkPart());
        if (guarded.status !== "PLANNED" || plain.status !== "PLANNED")
          throw new Error("not planned");
        expect(guarded.plan.guard).toBeDefined();
        expect(plain.plan.guard).toBeUndefined();
        // The sequence part as sendOne records it: planned just in time, its plan id and deadline set.
        const part: SequencePart = {
          ...first,
          planId: guarded.plan.id,
          deadline: guarded.plan.deadline,
        };
        for (const [plan, p] of [
          [plain.plan, undefined],
          [guarded.plan, undefined],
          [guarded.plan, part],
        ] as const) {
          expect(plan.genesisBlockHash).toBe(e.deployment.genesisBlockHash);
          expect(() => checkPlan(e, plan)).not.toThrow();
          for (const stage of ["SUBMISSION_POSSIBLE", "SUBMITTED"] as const)
            expect(lookupOf(record(plan, stage), lockKey(plan), plan.id, p).status).toBe("intact");
          seen++;
        }
      }
    expect(seen).toBe(12);
  });
});

describe("discardDamagedAttempt (issue 77)", () => {
  it("a standalone attempt: DISCARDED with the words, the evidence kept, idempotent after a restart, never sent again, no wallet request", async () => {
    const dir = tempDir();
    const w = wallet(DISCARD);
    const writer = await writerFor(DISCARD, w, fileJournal(dir));
    const plan = await planned(writer);
    const txHash = `0x${"ab".repeat(32)}` as Hex;
    const damaged = damage(plan, UNRECOVERABLE);
    await fileJournal(dir).put(record(damaged, "SUBMITTED", { txHash }));
    expect(await writer.reconcile(plan.id)).toMatchObject({
      outcome: "UNKNOWN",
      reason: { code: "RECORD_DAMAGED", retry: "never" },
    });
    const out = await writer.discardDamagedAttempt(plan.id);
    expect(out).toEqual({
      kind: "efs.discard",
      planId: plan.id,
      status: "DISCARDED",
      reason: { code: "DISCARDED", retry: "never", detail: WORDS },
    });
    const kept = (await fileJournal(dir).get(plan.id)) as AttemptRecord;
    // Evidence kept: the stage (no ledger verdict), the plan as stored, the hash, the history, plus the disposition.
    expect(kept).toMatchObject({ stage: "SUBMITTED", txHash, plan: damaged });
    expect(typeof kept.discarded?.at).toBe("number");
    expect(kept.history.length).toBe(2);
    expect(await writer.pending()).toEqual([]);
    expect(await writer.reconcile(plan.id)).toMatchObject({
      outcome: "UNKNOWN",
      reason: { code: "DISCARDED", retry: "never" },
    });
    // A restart: the same answer, nothing rewritten.
    const again = await writerFor(DISCARD, w, fileJournal(dir));
    expect(await again.discardDamagedAttempt(plan.id)).toEqual(out);
    expect((await fileJournal(dir).get(plan.id))?.discarded).toEqual(kept.discarded);
    // Never sent again as that plan: the journal answers with the recorded hash, and no wallet is asked.
    expect(await again.send(plan)).toMatchObject({ status: "SUBMITTED", txHash });
    expect(w.requests).toEqual([]);
  });

  it("refused for an attempt reconcile can read (intact, or recovered from its calldata) and for a settled one", async () => {
    const w = wallet(DISCARD);
    const journal = memoryJournal();
    const writer = await writerFor(DISCARD, w, journal);
    const plan = await planned(writer);
    const cases: [string, AttemptRecord][] = [
      ["intact", record(plan, "SUBMISSION_POSSIBLE")],
      ["recovered", record(damage(plan, NO_PRINCIPAL_OR_NONCE), "SUBMISSION_POSSIBLE")],
      ["settled", record(damage(plan, UNRECOVERABLE), "NOT_COMMITTED_PROVEN")],
    ];
    const got: Record<string, string> = {};
    for (const [what, r] of cases) {
      await journal.put(r);
      const out = await writer.discardDamagedAttempt(plan.id);
      got[what] = `${out.status} ${out.reason?.code}`;
      expect((await journal.get(plan.id))?.discarded, what).toBeUndefined();
    }
    expect(got).toEqual({
      intact: "REFUSED INVALID",
      recovered: "REFUSED INVALID",
      settled: "REFUSED INVALID",
    });
    expect(w.requests).toEqual([]);
  });

  it("a damaged part beside another outstanding part: discard leaves the other in flight, the save becomes abandon-only, idempotent after a restart", async () => {
    const dir = tempDir();
    const w = wallet(DISCARD);
    const writer = await writerFor(DISCARD, w, fileJournal(dir));
    const inputs = [chunkPart(), chunkPart()];
    const ps = await writer.planSequence(inputs);
    if (ps.status !== "PLANNED") throw new Error(ps.status);
    const [p0, p1] = ps.plans as [Plan, Plan];
    // As an atomic batch leaves it: both parts in flight, neither decided.
    const parts = inputs.map((x, i) => ({
      ...x,
      planId: (ps.plans[i] as Plan).id,
      deadline: (ps.plans[i] as Plan).deadline,
    }));
    const seq: SequenceRecord = {
      schema: "efs-sdk-sequence/1",
      sequenceId: keccak256(toHex(`issue77-${Date.now()}`)),
      lock: lockKey({ ...efs.deployment, account: DISCARD }),
      chainId: efs.deployment.chainId,
      realmId: efs.deployment.realmId,
      ledger: efs.deployment.ledger,
      account: DISCARD,
      parts,
      partsHash: partsHashOf(parts),
      state: "IN_FLIGHT",
      history: [{ state: "IN_FLIGHT", at: 1 }],
    };
    const j = fileJournal(dir);
    await j.putSequence(seq);
    await j.put(record(damage(p0, UNRECOVERABLE), "SUBMISSION_POSSIBLE"));
    await j.put(record(p1, "SUBMISSION_POSSIBLE"));
    const id = seq.sequenceId;

    expect((await writer.reconcileSequence(id)).state).toBe("IN_FLIGHT");
    expect(await writer.abandon(id)).toMatchObject({
      state: "IN_FLIGHT",
      reason: { code: "IN_FLIGHT" },
    });
    expect(await writer.discardDamagedAttempt(p0.id)).toEqual({
      kind: "efs.discard",
      planId: p0.id,
      status: "DISCARDED",
      sequenceId: id,
      reason: { code: "DISCARDED", retry: "never", detail: WORDS },
    });
    const after = (await j.getSequence(id)) as SequenceRecord;
    expect(after.parts[0]).toMatchObject({ planId: p0.id, discarded: true });
    expect(after.parts[1]?.planId).toBe(p1.id);
    expect(after.parts[1]).not.toHaveProperty("discarded");
    expect((await j.get(p1.id))?.discarded).toBeUndefined();
    // Abandon-only: never advanced or retried; abandon still waits for the part genuinely in flight.
    expect(await writer.resume(id)).toMatchObject({
      state: "IN_FLIGHT",
      reason: { code: "DISCARDED", retry: "never" },
    });
    expect(await writer.reconcileSequence(id)).toMatchObject({ reason: { code: "DISCARDED" } });
    expect(await writer.abandon(id)).toMatchObject({ reason: { code: "IN_FLIGHT" } });
    expect((await j.get(p1.id))?.stage).toBe("SUBMISSION_POSSIBLE");
    // The discarded part can still go through, and the other part lands: it is reconciled as before.
    await broadcast(DISCARD, p0);
    await broadcast(DISCARD, p1);
    const settled = await writer.reconcileSequence(id);
    expect(settled).toMatchObject({
      state: "IN_FLIGHT",
      committed: 1,
      reason: { code: "DISCARDED" },
    });
    const now = (await j.getSequence(id)) as SequenceRecord;
    expect(now.parts[1]).toMatchObject({ committed: true });
    expect(now.parts[0]).toMatchObject({ planId: p0.id, discarded: true });
    expect(now.parts[0]).not.toHaveProperty("committed");
    // A restart: discard again is the same answer; then the save is abandoned.
    const again = await writerFor(DISCARD, w, fileJournal(dir));
    expect(await again.discardDamagedAttempt(p0.id)).toMatchObject({
      status: "DISCARDED",
      sequenceId: id,
    });
    expect(await again.abandon(id)).toMatchObject({ state: "ABANDONED" });
    expect(w.requests).toEqual([]);
  });
});
