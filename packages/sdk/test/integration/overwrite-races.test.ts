// SPDX-License-Identifier: MIT
// Whole-record overwrites from unlocked read-change-write, on a real chain (efs-project/sdk-v2 issues 81 and 82).
//
// Issue 81: a split save's SequenceRecord is read once and carried in memory through `advance`; save()
// (src/actions/sequence.ts) writes that copy back whole, with no lock held. Two calls on one save each write their own
// copy, and the last write wins; reconcileParts then drops a part's planId when that plan has no attempt record, as
// if it never went out. A save can so forget a part it sent.
// Issue 82: noteReceipt (src/actions/receipt.ts) and reconcileAttempt (src/actions/reconcile.ts) read an attempt
// record, change it and put it back whole, with no lock: a write that lands between the read and the put is lost.
//
// EXPECTED FAILURES on main fc9cb72: every test here is `it.fails` until its issue is fixed (then flip it to `it`).
// Each comment names the issue, the overlap, and the assertion that fails today. The interleavings are exact: a
// journal wrapper (../journal-gate.ts) holds one chosen journal call until the test releases it; nothing sleeps.
//
// A chain of this file's own (own-chain.ts): it mines past finality (anvil finalizes 64 blocks behind the head).
// Accounts 1300 to 1311 of anvil's public development mnemonic (used by no other test file), impersonated and funded.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeFunctionResult, encodeFunctionData, keccak256, toHex } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createWriter, type Journal, lockKey, memoryJournal } from "../../src/actions/index.ts";
import type {
  AttemptRecord,
  AttemptStage,
  SequencePart,
  SequenceRecord,
} from "../../src/actions/journal.ts";
import {
  partsHashOf,
  type SequenceOpts,
  type SequencePartInput,
} from "../../src/actions/sequence.ts";
import type { Plan } from "../../src/actions/types.ts";
import { createEfs, type Efs } from "../../src/client.ts";
import { encode } from "../../src/content/codec.ts";
import { type Hex, type PrincipalId, ZERO_WORD } from "../../src/core/hex.ts";
import { ledgerReadsAbi } from "../../src/generated/abis.ts";
import { ACTION } from "../../src/generated/constants.ts";
import { fileJournal } from "../../src/node/journal.ts";
import { gated } from "../journal-gate.ts";
import { ownChain } from "./own-chain.ts";
import { putInline } from "./recipes.ts";

const fixture = ownChain("overwrite-races");
type Deployment = { seed: { root: { directoryRecordId: Hex } } };
let efs: Efs;
let docs: Hex;
beforeAll(() => {
  const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8")) as Deployment;
  docs = deployment.seed.root.directoryRecordId;
  efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
});
const MNEMONIC = "test test test test test test test test test test test junk";
const acct = (i: number) =>
  mnemonicToAccount(MNEMONIC, { addressIndex: i }).address.toLowerCase() as Hex;
const FORGET_MEMORY = acct(1300);
const FORGET_FILE = acct(1301);
const BACKGROUND_MEMORY = acct(1302);
const BACKGROUND_FILE = acct(1303);
const MEASURE_CONTENT = acct(1304);
const MEASURE_ENTRY = acct(1305);
const DISCARD = acct(1306);
const NOTE = acct(1307);
const FINAL = acct(1308);
const RESEND = acct(1309);
const ALL = [
  FORGET_MEMORY,
  FORGET_FILE,
  BACKGROUND_MEMORY,
  BACKGROUND_FILE,
  MEASURE_CONTENT,
  MEASURE_ENTRY,
  DISCARD,
  NOTE,
  FINAL,
  RESEND,
];
const RICH = "0x56bc75e2d63100000"; // 100 ETH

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
type Receipt = { status: Hex; gasUsed: Hex; effectiveGasPrice: Hex; blockNumber: Hex };
const mined = async (txHash: Hex): Promise<Receipt> => {
  for (let i = 0; i < 200; i++) {
    const r = (await rpc("eth_getTransactionReceipt", [txHash])) as Receipt | null;
    if (r) return r;
    await new Promise((ok) => setTimeout(ok, 25));
  }
  throw new Error(`not mined: ${txHash}`);
};
const finalize = () => rpc("anvil_mine", ["0x50"]); // anvil finalizes 64 blocks behind the head

/**
 * A wallet over the node for an impersonated account: counts every send it is asked for, keeps the hashes, refuses
 * the `refuse`-th send as the person would (4001), and rethrows the node's own errors (a funds refusal).
 */
function wallet(me: Hex, k: { refuse?: number } = {}) {
  const w = {
    sends: 0,
    hashes: [] as Hex[],
    provider: {
      async request({ method, params }: { method: string; params?: unknown[] }): Promise<unknown> {
        if (method === "eth_accounts" || method === "eth_requestAccounts") return [me];
        if (method === "wallet_getCapabilities")
          throw Object.assign(new Error("method not found"), { code: -32601 });
        if (method === "eth_sendTransaction") {
          w.sends++;
          if (k.refuse === w.sends) throw Object.assign(new Error("User rejected"), { code: 4001 });
          const hash = (await rpc(method, params ?? [])) as Hex;
          w.hashes.push(hash);
          return hash;
        }
        return rpc(method, params ?? []);
      },
    },
  };
  return w;
}
const writerOver = (journal: Journal, me: Hex, w: ReturnType<typeof wallet>) =>
  createWriter(efs, {
    authorizer: { kind: "eip1193", profile: "direct", provider: w.provider, account: me },
    journal,
  });

let seed = 0;
/** One chunk record (files-bytes/1): a content part, publishable by any account. */
function chunkPart() {
  const b = encode.chunk(new Uint8Array(48).fill(++seed).map((x, i) => x ^ (i === 0 ? 0x5a : 0)));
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
    effects: [{ code: "test.overwrite-races", args: { seed: String(seed) } }],
  };
}
/** A new inline file in the root folder (a folder entry: CREATE, PUBLISH, BIND), never a content part. */
const entryPart = (principal: PrincipalId) => () => {
  const tag = `race-${++seed}-${Date.now()}`;
  return putInline(
    efs,
    principal,
    docs,
    `${tag}.txt`,
    new TextEncoder().encode(tag),
    keccak256(toHex(tag)),
  );
};

const dirs: string[] = [];
const journals: [string, () => Journal][] = [
  ["memoryJournal", () => memoryJournal()],
  [
    "the node journal",
    () => {
      const d = mkdtempSync(join(tmpdir(), "efs-issue81-"));
      dirs.push(d);
      return fileJournal(d);
    },
  ],
];
const OPTS: SequenceOpts = { pollMs: 50 };

beforeAll(async () => {
  for (const me of ALL) {
    await rpc("anvil_impersonateAccount", [me]);
    await rpc("anvil_setBalance", [me, RICH]);
  }
});
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/**
 * Issue 81's overlap, step by step, with two resume calls (A and B) on one save over one journal:
 *   B reads the record first (its copy has no plan for the part);
 *   A plans the part as X, saves planId X and sends X: SUBMITTED, mined (held at its receipt note, not reconciled);
 *   B plans the part as Y from its copy, saves planId Y, and its send answers ALREADY_ATTEMPTED (X is Y's twin, on
 *   its way), so Y gets no attempt record; reconcileParts drops planId Y, and that write waits;
 *   A settles X: COMMITTED, the save COMPLETE; then B's write lands last.
 * The save starts NOT_STARTED, as runSequence leaves one whose first send the person refused.
 */
async function forgetSentPart(
  make: () => Journal,
  me: Hex,
  partOf: () => SequencePartInput = chunkPart,
) {
  const inner = make();
  const w = wallet(me, { refuse: 1 });
  const a = gated(inner);
  const b = gated(inner);
  const A = await writerOver(a.journal, me, w);
  const B = await writerOver(b.journal, me, w);
  const started = await A.runSequence([partOf()], { ...OPTS, settleMs: 0 });
  expect(started).toMatchObject({ state: "NOT_STARTED", reason: { code: "USER_REJECTED" } });
  const id = started.sequenceId;

  const bRead = b.hold("getSequence", { mode: "result" });
  const bLast = b.hold("putSequence", { match: (_r, log) => log.includes("withLock") });
  const runB = B.resume(id, OPTS);
  expect((await bRead.reached).toLowerCase()).toBe(id.toLowerCase());

  const aNote = a.hold("put", { match: (r) => r.receipt !== undefined });
  const runA = A.resume(id, OPTS);
  const X = (await aNote.reached).planId;
  expect((await inner.get(X))?.stage).toBe("SUBMITTED");

  bRead.release();
  const bWrites = await bLast.reached;
  aNote.release();
  const doneA = await runA;
  const afterA = (await inner.getSequence(id)) as SequenceRecord;
  bLast.release();
  const doneB = await runB;
  const after = (await inner.getSequence(id)) as SequenceRecord;
  return { inner, w, A, id, X, doneA, afterA, bWrites, doneB, after };
}

describe("issue 81: two calls on one save, the last write wins", () => {
  for (const [name, make] of journals) {
    const me = name === "memoryJournal" ? FORGET_MEMORY : FORGET_FILE;
    // EXPECTED FAILURE (issue 81, overlap 1, two resumes): B's write, from its older copy, lands after A's; it has
    // dropped Y (no attempt record) and never knew X, so the part has no planId: "never broadcast". Fails today on
    // `after.parts[0].planId` (undefined, not X); the save reads NOT_STARTED though X is committed on chain.
    it.fails(`two resumes: the part keeps the plan that was sent (${name})`, async () => {
      const r = await forgetSentPart(make, me);
      // The interleaving happened as the issue says (the controls).
      expect(r.doneA).toMatchObject({ state: "COMPLETE" });
      expect(r.afterA.parts[0]).toMatchObject({ planId: r.X, committed: true });
      expect(r.doneB.reason?.code).toBe("ALREADY_ATTEMPTED");
      expect((await r.inner.get(r.X))?.stage).toBe("COMMITTED");
      expect(r.w.sends).toBe(2); // the refused send and X: B asked the wallet nothing
      // The right behaviour: the part keeps X, and the save stays COMPLETE.
      expect.soft(r.after.parts[0]?.planId).toBe(r.X);
      expect.soft(r.after.state).toBe("COMPLETE");
    });

    // EXPECTED FAILURE (issue 81, overlap 1, a background reconcileSequence beside runSequence, one page): the
    // background call reads the record while part 1 is in flight; runSequence moves on, saves planId X for part 2,
    // sends it and completes; the background save() lands last with its older copy. Fails today on
    // `after.parts[1].planId` (undefined, not X); the save reads PARTIAL though both parts are committed.
    it.fails(`a background reconcileSequence: part 2 keeps the plan that was sent (${name})`, async () => {
      const bgMe = name === "memoryJournal" ? BACKGROUND_MEMORY : BACKGROUND_FILE;
      const inner = make();
      const w = wallet(bgMe);
      const fg = gated(inner);
      const bg = gated(inner);
      const W = await writerOver(fg.journal, bgMe, w);
      const background = await writerOver(bg.journal, bgMe, w);

      // runSequence sends part 1 and is held at its receipt note: part 1 SUBMITTED, mined, not yet reconciled.
      const firstNote = fg.hold("put", { match: (r) => r.receipt !== undefined });
      const run = W.runSequence([chunkPart(), chunkPart()], OPTS);
      const p0 = (await firstNote.reached).planId;
      const id = (await inner.openSequences()).find((q) => q.parts[0]?.planId === p0)
        ?.sequenceId as Hex;
      expect(id).toBeDefined();

      // The background reconcile reads the record now (part 1 in flight) and its save() waits to write.
      const bgWrite = bg.hold("putSequence");
      const settling = background.reconcileSequence(id, OPTS);
      const stale = await bgWrite.reached;
      expect(stale.parts[1]?.planId).toBeUndefined();

      firstNote.release();
      expect(await run).toMatchObject({ state: "COMPLETE", committed: 2 });
      const X = ((await inner.getSequence(id)) as SequenceRecord).parts[1]?.planId as Hex;
      expect((await inner.get(X))?.stage).toBe("COMMITTED");

      bgWrite.release();
      await settling;
      const after = (await inner.getSequence(id)) as SequenceRecord;
      expect.soft(after.parts[1]?.planId).toBe(X);
      expect.soft(after.state).toBe("COMPLETE");
    });
  }
});

/** publicationAt(principal, nonce) at the latest block: the digest admitted there, or undefined when unused. */
async function admittedAt(principal: Hex, nonce: bigint): Promise<Hex | undefined> {
  const out = (await rpc("eth_call", [
    {
      to: efs.deployment.readers.ledgerReads,
      data: encodeFunctionData({
        abi: ledgerReadsAbi,
        functionName: "publicationAt",
        args: [efs.deployment.ledger, principal, nonce],
      }),
    },
    "latest",
  ])) as Hex;
  const [, publication, digest] = decodeFunctionResult({
    abi: ledgerReadsAbi,
    functionName: "publicationAt",
    data: out,
  }) as unknown as [number, bigint, Hex];
  return publication === 0n ? undefined : (digest.toLowerCase() as Hex);
}
const feeOf = (r: Receipt) => ({
  gasUsed: BigInt(r.gasUsed),
  effectiveGasPrice: BigInt(r.effectiveGasPrice),
  fee: BigInt(r.gasUsed) * BigInt(r.effectiveGasPrice),
});

/**
 * Issue 81's open question, measured: after the save forgot X, X becomes COMMITTED and final on chain (its attempt
 * record still says COMMITTED, not final: nobody reconciles a plan the save forgot), and the person continues.
 */
async function measure(me: Hex, partOf: () => SequencePartInput) {
  const r = await forgetSentPart(() => memoryJournal(), me, partOf);
  expect(r.after.parts[0]?.planId).toBeUndefined(); // the control: the save has forgotten X
  const x = (await r.inner.get(r.X)) as AttemptRecord;
  const nonce = x.plan.nonce;
  const principal = x.plan.principal as Hex;
  await finalize();
  const asked = r.w.sends;
  const resumed = await r.A.resume(r.id, OPTS);
  const steps: unknown[] = [
    { resume: resumed.state, reason: resumed.reason?.code, asked: r.w.sends - asked },
  ];
  // Not sent because X's record still holds it (not final): the person settles X (reconcile), then continues.
  let last = resumed;
  if (r.w.sends === asked) {
    const settled = await r.A.reconcile(r.X);
    last = await r.A.resume(r.id, OPTS);
    steps.push({
      reconcileX: [settled.outcome, settled.final],
      resume: last.state,
      reason: last.reason?.code,
      revert: last.reason?.revert,
      asked: r.w.sends - asked,
    });
  }
  const seq = (await r.inner.getSequence(r.id)) as SequenceRecord;
  const zId = seq.parts[0]?.planId;
  const z = zId ? await r.inner.get(zId) : undefined;
  const receipts = await Promise.all(
    [x.txHash, z?.txHash].filter(Boolean).map((h) => mined(h as Hex)),
  );
  const facts = {
    steps,
    walletAskedAgain: r.w.sends - asked,
    save: [seq.state, seq.parts[0]?.committed === true],
    X: { planId: r.X, nonce, txHash: x.txHash },
    Z: z ? { planId: z.planId, nonce: z.plan.nonce, stage: z.stage, txHash: z.txHash } : null,
    onChain: {
      atX: (await admittedAt(principal, nonce)) === x.plan.digest.toLowerCase(),
      atNextNonce: (await admittedAt(principal, nonce + 1n)) ?? null,
      zDigest: z?.plan.digest.toLowerCase() ?? null,
    },
    receipts: receipts.map((t) => ({ status: t.status, ...feeOf(t) })),
    totalFee: receipts.reduce((s, t) => s + feeOf(t).fee, 0n),
  };
  if (process.env["EFS_RACES_LOG"])
    console.log(JSON.stringify(facts, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 1));
  return { r, facts };
}

describe("issue 81: what a forgotten sent part costs (measured)", () => {
  // EXPECTED FAILURE (issue 81, step 5, content part). Measured on main fc9cb72, 2026-12-19, on this file's chain:
  //   - the resume plans the part again as Z (nonce 1; X took nonce 0) and asks the wallet again (1 request);
  //   - nothing in the SDK stops it: the twin check (send.ts inFlightTwin) lets a content part past a COMMITTED twin
  //     (X's record says COMMITTED, final: false), and the nonce rule holds only X's own nonce;
  //   - the ledger ADMITS it, no revert: publicationAt(principal, 0) is X and publicationAt(principal, 1) is Z, two
  //     publications of the same chunk; the save then reads COMPLETE, its part pointing at Z;
  //   - paid twice: X 617,970 gas, Z 501,034 gas, at ~1 gwei on anvil (fees 617,990,404,751,430 and
  //     501,034,003,507,238 wei; 1,119,024,408,258,668 wei in all), the same in 5 runs. EFS_RACES_LOG=1
  //     prints them.
  // Fails today on `walletAskedAgain` (1, not 0), the publication at the next nonce, and the second receipt.
  it.fails("a content part: never sent again, nothing paid twice", async () => {
    const { facts } = await measure(MEASURE_CONTENT, chunkPart);
    expect.soft(facts.walletAskedAgain).toBe(0);
    expect.soft(facts.onChain.atX).toBe(true);
    expect.soft(facts.onChain.atNextNonce).toBeNull();
    expect.soft(facts.receipts.length).toBe(1);
    expect.soft(facts.save).toEqual(["COMPLETE", true]);
  });

  // EXPECTED FAILURE (issue 81, step 5, a folder entry, not content). Measured on main fc9cb72, 2026-12-19:
  //   - first resume: X's record (still COMMITTED, final: false; the save forgot X, so nothing reconciles it) holds
  //     the new plan as its twin: ALREADY_ATTEMPTED, nothing sent, the wallet not asked;
  //   - once X is reconciled (COMMITTED, final), the next resume plans the entry again (nonce 1) and the SDK stops it
  //     before sending: its estimate reverts E_SUBJECT_EXISTS, the resume answers STALE, the wallet not asked;
  //   - on chain: X alone (nonce 0, about 1,717,900 gas, one fee); nothing at nonce 1.
  // No second fee, but the save never reads saved again: NOT_STARTED, then STALE, for an entry that is on chain.
  // Fails today on `save` (["NOT_STARTED", false]).
  it.fails("a folder entry: never sent again, and the save is saved", async () => {
    const { principal } = await writerOver(memoryJournal(), MEASURE_ENTRY, wallet(MEASURE_ENTRY));
    const { facts } = await measure(MEASURE_ENTRY, entryPart(principal));
    expect.soft(facts.walletAskedAgain).toBe(0);
    expect.soft(facts.onChain.atX).toBe(true);
    expect.soft(facts.onChain.atNextNonce).toBeNull();
    expect.soft(facts.receipts.length).toBe(1);
    expect.soft(facts.save).toEqual(["COMPLETE", true]);
  });
});

/** `plan` with each named field replaced, or removed when the value is undefined (as issue 77's tests damage one). */
function damage(plan: Plan, fields: Record<string, unknown>): Plan {
  const p = { ...plan } as Record<string, unknown>;
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined) delete p[k];
    else p[k] = v;
  }
  return p as unknown as Plan;
}
/** Nothing in the calldata to recover from, and no nonce: reconcile can't read it (issue 77's UNRECOVERABLE). */
const UNRECOVERABLE = { principal: undefined, nonce: undefined, calldata: "0x" };
const record = (
  plan: Plan,
  stage: AttemptStage,
  extra: Partial<AttemptRecord> = {},
): AttemptRecord => ({
  schema: "efs-sdk-attempt/1",
  planId: plan.id,
  plan,
  stage,
  history: [{ stage, at: 1 }],
  ...extra,
});
async function planned(writer: Awaited<ReturnType<typeof writerOver>>) {
  const p = await writer.planActions(chunkPart());
  if (p.status !== "PLANNED") throw new Error(`${p.status} ${p.reason.code}`);
  return p.plan;
}

describe("issue 82: attempt records, read, changed and put back with no lock", () => {
  // EXPECTED FAILURE (issue 82, overlap 1): a background reconcileSequence's receipt report (noteReceipt) reads the
  // damaged part's record before discardDamagedAttempt and puts it back after, without the `discarded` mark; the
  // unrecoverable record then holds every nonce of the account again. Fails today on the mark (undefined) and on
  // the next send (NOT_SENT NONCE_IN_FLIGHT, retry after-review, nonceHolder { planId: the discarded attempt,
  // why: "unchecked", damaged: true }). The save's part loses its own `discarded` mark too, to the same
  // reconcileSequence's save() of its older copy (issue 81's shape), so the next pass cannot re-mark it.
  it.fails("the discard mark survives a receipt report, and the next send is not held by that record", async () => {
    const inner = memoryJournal();
    const g = gated(inner);
    const w = wallet(DISCARD);
    const writer = await writerOver(g.journal, DISCARD, w);
    const plan = await planned(writer);
    // A one-part save whose part's record is damaged past recovery, SUBMITTED with a hash no node knows.
    const txHash = `0x${"ab".repeat(32)}` as Hex;
    const part: SequencePart = { ...chunkPart(), planId: plan.id, deadline: plan.deadline };
    const id = keccak256(toHex(`issue82-discard-${Date.now()}`));
    await inner.putSequence({
      schema: "efs-sdk-sequence/1",
      sequenceId: id,
      lock: lockKey({ ...efs.deployment, account: DISCARD }),
      chainId: efs.deployment.chainId,
      realmId: efs.deployment.realmId,
      ledger: efs.deployment.ledger,
      account: DISCARD,
      parts: [part],
      partsHash: partsHashOf([part]),
      state: "IN_FLIGHT",
      history: [{ state: "IN_FLIGHT", at: 1 }],
    });
    await inner.put(record(damage(plan, UNRECOVERABLE), "SUBMITTED", { txHash }));

    // noteReceipt has read the record; its put waits.
    const note = g.hold("put", { match: (r) => r.planId === plan.id && r.receipt !== undefined });
    const settling = writer.reconcileSequence(id, OPTS);
    await note.reached;
    expect(await writer.discardDamagedAttempt(plan.id)).toMatchObject({ status: "DISCARDED" });
    expect((await inner.get(plan.id))?.discarded).toBeDefined(); // the control: discarded
    note.release();
    await settling;

    expect.soft((await inner.get(plan.id))?.discarded).toBeDefined();
    const next = await planned(writer);
    const sent = await writer.send(next);
    if (process.env["EFS_RACES_LOG"])
      console.log(
        JSON.stringify(
          { sent, part: ((await inner.getSequence(id)) as SequenceRecord).parts[0] },
          (_k, v) => (typeof v === "bigint" ? v.toString() : v),
          1,
        ),
      );
    expect.soft(sent).toMatchObject({ status: "SUBMITTED" });
    if (sent.status === "SUBMITTED") await mined(sent.txHash);
  });

  // EXPECTED FAILURE (issue 82, overlap 2): runSequence's receipt report (noteReceipt) reads the part's record
  // (SUBMITTED), a reconcile commits it (its COMMITTED put lands), then the report puts back its SUBMITTED copy with
  // the receipt. Fails today on the stage read right after that put lands: SUBMITTED, not COMMITTED (runSequence's
  // own reconcile then commits it again: a flicker, "pending again" until the next reconcile).
  it.fails("a COMMITTED record never goes back to SUBMITTED", async () => {
    const inner = memoryJournal();
    const g = gated(inner);
    const writer = await writerOver(g.journal, NOTE, wallet(NOTE));
    const note = g.hold("put", { mode: "around", match: (r) => r.receipt !== undefined });
    const run = writer.runSequence([chunkPart()], OPTS);
    const x = (await note.reached).planId;
    expect(await writer.reconcile(x)).toMatchObject({ outcome: "COMMITTED" });
    expect((await inner.get(x))?.stage).toBe("COMMITTED"); // the control: committed
    note.release();
    await note.landed;
    const after = (await inner.get(x)) as AttemptRecord;
    note.finish();
    expect(await run).toMatchObject({ state: "COMPLETE" });
    expect(after.stage).toBe("COMMITTED");
  });

  // EXPECTED FAILURE (issue 82, overlap 3, two reconciles): B reads the record (COMMITTED, final: false) and decides
  // final: false; its put waits; the chain finalizes, A reads, decides and writes final: true; B's put lands last.
  // Fails today on `final` (false, not true): the attempt is open again ("Saved · confirming").
  it.fails("final stays final when an older reconcile writes last", async () => {
    const inner = memoryJournal();
    const g = gated(inner);
    const writer = await writerOver(g.journal, FINAL, wallet(FINAL));
    const plan = await planned(writer);
    const sent = await writer.send(plan);
    if (sent.status !== "SUBMITTED") throw new Error(sent.status);
    await mined(sent.txHash);
    expect(await writer.reconcile(plan.id)).toMatchObject({ outcome: "COMMITTED", final: false });

    const bPut = g.hold("put", { match: (r) => r.planId === plan.id });
    const runB = writer.reconcile(plan.id);
    expect((await bPut.reached).final).toBe(false);
    await finalize();
    expect(await writer.reconcile(plan.id)).toMatchObject({ outcome: "COMMITTED", final: true });
    expect((await inner.get(plan.id))?.final).toBe(true); // the control: final
    bPut.release();
    await runB;
    expect((await inner.get(plan.id))?.final).toBe(true);
  });

  // EXPECTED FAILURE (issue 82, overlap 3, a reconcile beside a locked same-plan resend): a reconcile reads the
  // funds-refused record (SUBMISSION_POSSIBLE, no hash); resume sends the same plan again under the lock (the record
  // gains its txHash and receipt) and it commits; the reconcile then writes COMMITTED built from its older copy.
  // Fails today on txHash and receipt (both dropped).
  it.fails("a reconcile beside a same-plan resend keeps its txHash, receipt and notices", async () => {
    const inner = memoryJournal();
    const g = gated(inner);
    const writer = await writerOver(g.journal, RESEND, wallet(RESEND));
    await rpc("anvil_setBalance", [RESEND, "0x1"]); // 1 wei: no gas limit is covered
    const stopped = await writer.runSequence([chunkPart()], { ...OPTS, settleMs: 500 });
    expect(stopped).toMatchObject({ state: "IN_FLIGHT", reason: { code: "INSUFFICIENT_FUNDS" } });
    const x = (await inner.getSequence(stopped.sequenceId))?.parts[0]?.planId as Hex;
    await rpc("anvil_setBalance", [RESEND, RICH]);

    // The reconcile's read: the copy it read now comes back only after the resend.
    const stale = g.hold("get", { mode: "result", match: (id) => id === x });
    const settling = writer.reconcile(x);
    await stale.reached;
    expect(await writer.resume(stopped.sequenceId, { ...OPTS, settleMs: 10_000 })).toMatchObject({
      state: "COMPLETE",
    });
    const kept = (await inner.get(x)) as AttemptRecord;
    expect(kept).toMatchObject({ stage: "COMMITTED" }); // the control: the resend's record
    expect(kept.txHash).toBeDefined();
    expect(kept.receipt).toBeDefined();
    stale.release();
    expect(await settling).toMatchObject({ outcome: "COMMITTED" });
    const after = (await inner.get(x)) as AttemptRecord;
    expect.soft(after.txHash).toBe(kept.txHash);
    expect.soft(after.receipt).toEqual(kept.receipt);
    expect.soft(after.notices).toEqual(kept.notices);
  });
});
