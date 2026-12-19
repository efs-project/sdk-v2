// SPDX-License-Identifier: MIT
// One owner per save and legal attempt transitions, on a real chain (efs-project/sdk-v2 issues 81 and 82;
// docs/adr/0006).
//
// Issue 81: a split save's SequenceRecord was read once and carried through `advance`, and written back whole with no
// lock: two calls on one save each wrote their own copy, and reconcileParts dropped a part's plan id when that plan had
// no attempt record, as if it never went out. Measured on main fc9cb72 (1479604): a content part was sent again and
// admitted twice (two fees); a folder entry was stopped by the ledger but the save never read saved. Now every call
// that changes a save holds the save's own lock for the whole call, and a competing call answers BUSY at once: no
// wallet asked, nothing written, the save as last recorded. A missing attempt clears a plan only when the save's owner
// assigned it (ownedPlanId); a link an older journal lost stays UNRESOLVED.
// Issue 82: noteReceipt and reconcileAttempt read an attempt record, changed it and put it back whole, with no lock.
// Now each reads its evidence first, then, under the account's lock, applies a legal transition to the record as it is.
//
// Every interleaving is exact: a journal wrapper (../journal-gate.ts) holds one chosen journal call until the test
// releases it. Each test reports four counts (wallet requests, broadcasts as distinct transaction hashes, paid
// receipts, and distinct ledger admissions of the account); EFS_RACES_LOG=<file> appends them there.
//
// A chain of this file's own (own-chain.ts): it mines past finality (anvil finalizes 64 blocks behind the head).
// Accounts 1300 to 1349 of anvil's public development mnemonic (used by no other test file), impersonated and funded.
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  decodeFunctionData,
  decodeFunctionResult,
  encodeFunctionData,
  encodeFunctionResult,
  keccak256,
  toHex,
} from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createWriter,
  type Journal,
  lockKey,
  memoryJournal,
  openJournal,
} from "../../src/actions/index.ts";
import type { AttemptRecord, SequencePart, SequenceRecord } from "../../src/actions/journal.ts";
import {
  partsHashOf,
  type SequenceOpts,
  type SequencePartInput,
  type SequenceProgress,
} from "../../src/actions/sequence.ts";
import type { Plan } from "../../src/actions/types.ts";
import type { FetchLike } from "../../src/chain/rpc.ts";
import { createEfs, type Efs } from "../../src/client.ts";
import { encode } from "../../src/content/codec.ts";
import { type Hex, type PrincipalId, ZERO_WORD } from "../../src/core/hex.ts";
import { ledgerReadsAbi } from "../../src/generated/abis.ts";
import { ACTION } from "../../src/generated/constants.ts";
import { fileJournal } from "../../src/node/journal.ts";
import { gated, type Hold } from "../journal-gate.ts";
import { ownChain } from "./own-chain.ts";
import { putInline } from "./recipes.ts";

const fixture = ownChain("overwrite-races");
type Deployment = { seed: { root: { directoryRecordId: Hex } } };
let deployment: Deployment;
let efs: Efs;
let docs: Hex;
beforeAll(() => {
  deployment = JSON.parse(readFileSync(fixture.deployment, "utf8")) as Deployment;
  docs = deployment.seed.root.directoryRecordId;
  efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
});
const MNEMONIC = "test test test test test test test test test test test junk";
let next = 1300;
/** A fresh account of this file's range, impersonated and funded on first use. */
const fresh = async (): Promise<Hex> => {
  const me = mnemonicToAccount(MNEMONIC, { addressIndex: next++ }).address.toLowerCase() as Hex;
  if (next > 1350) throw new Error("this file's accounts are 1300 to 1349");
  await rpc("anvil_impersonateAccount", [me]);
  await rpc("anvil_setBalance", [me, RICH]);
  return me;
};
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
 * A wallet over the node for an impersonated account. `requests` counts every prompt (eth_sendTransaction and
 * wallet_sendCalls, a refused one included), `hashes` every transaction it broadcast. It refuses the `refuse`-th send
 * as the person would (4001); with `atomic` it runs EIP-5792 batches, one transaction per call.
 */
function wallet(me: Hex, k: { refuse?: number; atomic?: boolean; loseAfter?: number } = {}) {
  const w = {
    requests: 0,
    sends: 0,
    hashes: [] as Hex[],
    provider: {
      async request({ method, params }: { method: string; params?: unknown[] }): Promise<unknown> {
        if (method === "eth_accounts" || method === "eth_requestAccounts") return [me];
        if (method === "wallet_getCapabilities") {
          if (!k.atomic) throw Object.assign(new Error("method not found"), { code: -32601 });
          const id = (params as [string, string[]])[1][0] as string;
          return { [id]: { atomic: { status: "supported" } } };
        }
        if (method === "wallet_sendCalls") {
          w.requests++;
          const req = (params as [{ from: string; calls: { to: string; data: string }[] }])[0];
          for (const c of req.calls) {
            const hash = (await rpc("eth_sendTransaction", [
              { from: req.from, to: c.to, data: c.data },
            ])) as Hex;
            w.hashes.push(hash);
            await mined(hash);
          }
          return { id: `batch-${w.requests}` };
        }
        if (method === "wallet_getCallsStatus") return { status: 200 };
        if (method === "eth_sendTransaction") {
          w.requests++;
          w.sends++;
          if (k.refuse === w.sends) throw Object.assign(new Error("User rejected"), { code: 4001 });
          const hash = (await rpc(method, params ?? [])) as Hex;
          w.hashes.push(hash);
          // Relayed, then the answer is lost (the connection dropped): the send is AMBIGUOUS.
          if (k.loseAfter === w.sends)
            throw Object.assign(new Error("disconnected"), { code: 4900 });
          return hash;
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

/** Two handles on one store (two wrappers, each gated: two calls or two tabs), and a reopen (a reload, a restart). */
interface Store {
  name: string;
  inner: Journal;
  a: ReturnType<typeof gated>;
  b: ReturnType<typeof gated>;
  reopen(): Journal;
}
const dirs: string[] = [];
const stores: [string, () => Store][] = [
  [
    "memoryJournal",
    () => {
      const inner = memoryJournal();
      return {
        name: "memoryJournal",
        inner,
        a: gated(inner),
        b: gated(inner),
        reopen: () => inner,
      };
    },
  ],
  [
    "the node journal",
    () => {
      const d = mkdtempSync(join(tmpdir(), "efs-races-"));
      dirs.push(d);
      return {
        name: "the node journal",
        inner: fileJournal(d),
        a: gated(fileJournal(d)),
        b: gated(fileJournal(d)),
        reopen: () => fileJournal(d),
      };
    },
  ],
];
const OPTS: SequenceOpts = { pollMs: 50 };

afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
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
const feeOf = (r: Receipt) => BigInt(r.gasUsed) * BigInt(r.effectiveGasPrice);

/**
 * The four counts, separately: wallet requests, broadcasts (distinct transaction hashes, so one is never counted
 * twice), paid receipts (mined, of those hashes) and the successful ones, and the account's distinct ledger admissions
 * (publicationAt from nonce 0 until an unused one; a fresh account per test).
 */
async function counts(label: string, w: Wallet, principal: Hex) {
  const hashes = [...new Set(w.hashes.map((h) => h.toLowerCase() as Hex))];
  const receipts = await Promise.all(hashes.map(mined));
  const admitted: Hex[] = [];
  for (let nonce = 0n; ; nonce++) {
    const d = await admittedAt(principal, nonce);
    if (!d) break;
    admitted.push(d);
  }
  const c = {
    walletRequests: w.requests,
    broadcasts: hashes.length,
    paidReceipts: receipts.length,
    successfulReceipts: receipts.filter((r) => r.status === "0x1").length,
    admissions: new Set(admitted).size,
    fees: receipts.reduce((s, r) => s + feeOf(r), 0n).toString(),
  };
  const out = process.env["EFS_RACES_LOG"];
  if (out) appendFileSync(out, `[counts] ${label} ${JSON.stringify(c)}\n`);
  return c;
}

/** Resolves when the hold is reached, or rejects after `ms`: a hold the code never reaches fails, never hangs. */
async function within<A>(h: Hold<A>, ms = 20_000): Promise<A> {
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
/** `p` settles within `ms`, or this rejects (a bounded completion check: a deadlock fails, never hangs). */
async function bounded<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, no) => {
        timer = setTimeout(() => no(new Error(`${what} did not finish in ${ms} ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
/** Not reached so far (a macrotask later): a hold a BUSY call must never get to. */
async function notReached(h: Hold<unknown>): Promise<boolean> {
  let hit = false;
  void h.reached.then(() => {
    hit = true;
  });
  await new Promise((r) => setTimeout(r, 50));
  return !hit;
}
const busy = { reason: { code: "BUSY", retry: "transient" } };
const partOf = async (j: Journal, id: Hex, i = 0) =>
  ((await j.getSequence(id)) as SequenceRecord).parts[i] as SequencePart;

/**
 * Every call that may compete with a save's owner, from the second handle, each answering at once: BUSY for the save
 * calls (no wallet request, no write), and a reconcile of the in-flight attempt that never writes past the owner.
 */
async function competitors(s: Store, me: Hex, w: Wallet, id: Hex, x: Hex | undefined) {
  const B = await writerOver(s.b.journal, me, w);
  const asked = w.requests;
  const wrote = s.b.writes();
  for (const p of [
    await B.resume(id, OPTS),
    await B.reconcileSequence(id, OPTS),
    await openJournal(efs, { journal: s.b.journal }).reconcileSequence(id, OPTS),
    await B.abandon(id, OPTS),
  ])
    expect(p).toMatchObject(busy);
  if (x) expect(await B.discardDamagedAttempt(x)).toMatchObject({ status: "BUSY" });
  expect(s.b.writes()).toBe(wrote);
  expect(w.requests).toBe(asked);
}

describe("issue 81: one owner per save", () => {
  for (const [name, make] of stores) {
    // Issue 81's schedule (formerly an expected failure): B takes the save first; A's resume, which used to plan the
    // part again and overwrite B's link, answers BUSY at once and never reaches its write.
    it(`two resumes: the second answers BUSY without writing, and the part keeps the plan that was sent (${name})`, async () => {
      const s = make();
      const me = await fresh();
      const w = wallet(me, { refuse: 1 });
      const A = await writerOver(s.a.journal, me, w);
      const B = await writerOver(s.b.journal, me, w);
      const started = await A.runSequence([chunkPart()], { ...OPTS, settleMs: 0 });
      expect(started).toMatchObject({ state: "NOT_STARTED", reason: { code: "USER_REJECTED" } });
      const id = started.sequenceId;

      // B owns the save: it has read the record under its lock and waits there.
      const bRead = s.b.hold("getSequence", { mode: "result" });
      const runB = B.resume(id, OPTS);
      await within(bRead);
      // A's resume: BUSY, and its write (the losing putSequence) is never reached.
      const aWrite = s.a.hold("putSequence");
      const aWrote = s.a.writes();
      expect(await A.resume(id, OPTS)).toMatchObject({ state: "NOT_STARTED", ...busy });
      expect(await notReached(aWrite)).toBe(true);
      expect(s.a.writes()).toBe(aWrote);
      expect(w.requests).toBe(1); // the refused send only

      bRead.release();
      expect(await runB).toMatchObject({ state: "COMPLETE" });
      const X = (await partOf(s.inner, id)).planId as Hex;
      expect(await partOf(s.inner, id)).toMatchObject({
        planId: X,
        ownedPlanId: X,
        committed: true,
      });

      // Close and reopen, then Continue on the kept save: nothing more is asked or sent.
      const C = await writerOver(s.reopen(), me, w);
      expect(await C.resume(id, OPTS)).toMatchObject({ state: "COMPLETE" });
      expect((await partOf(s.reopen(), id)).planId).toBe(X);
      expect(await counts(`two-resumes ${name}`, w, C.principal as Hex)).toMatchObject({
        walletRequests: 2,
        broadcasts: 1,
        paidReceipts: 1,
        successfulReceipts: 1,
        admissions: 1,
      });
    });

    // The owner paused at each point a competitor could have overwritten or cleared its link: just after the plan is
    // assigned (before any attempt record), at the write-ahead, and after the wallet answered.
    for (const pause of ["assignment", "write-ahead", "wallet-answer"] as const)
      it(`paused at ${pause}: resume, reconcile, openJournal, abandon and discard answer BUSY; the plan stays linked (${name})`, async () => {
        const s = make();
        const me = await fresh();
        const w = wallet(me);
        const A = await writerOver(s.a.journal, me, w);
        const held =
          pause === "assignment"
            ? s.a.hold("putSequence", {
                mode: "result",
                match: (r) => r.parts.some((p) => p.planId && !p.committed),
              })
            : s.a.hold("put", {
                mode: "result",
                match: (r) =>
                  !r.receipt &&
                  r.stage === (pause === "write-ahead" ? "SUBMISSION_POSSIBLE" : "SUBMITTED"),
              });
        const run = A.runSequence([chunkPart()], OPTS);
        const at = await within(held as Hold<SequenceRecord | AttemptRecord>);
        const X = ("parts" in at ? at.parts[0]?.planId : at.planId) as Hex;
        const id = (await s.inner.openSequences()).find((q) => q.parts[0]?.planId === X)
          ?.sequenceId as Hex;
        expect(id).toBeDefined();
        await competitors(s, me, w, id, X);
        // A walletless reconcile of the attempt itself: it never writes past the owner's send (which holds the
        // account's lock from the write-ahead on), and never turns BUSY into a ledger result.
        const B = await writerOver(s.b.journal, me, w);
        const rec = await B.reconcile(X, { waitForLock: 100 });
        if (pause === "assignment") expect(rec.reason?.code).toBe("NOT_IN_JOURNAL");
        else expect(rec.outcome).toBe("UNKNOWN");
        expect(s.b.writes()).toBe(0);

        held.release();
        expect(await run).toMatchObject({ state: "COMPLETE" });
        expect((await partOf(s.inner, id)).planId).toBe(X);
        const C = await writerOver(s.reopen(), me, w);
        expect(await C.resume(id, OPTS)).toMatchObject({ state: "COMPLETE" });
        expect(await counts(`pause-${pause} ${name}`, w, C.principal as Hex)).toMatchObject({
          walletRequests: 1,
          broadcasts: 1,
          paidReceipts: 1,
          successfulReceipts: 1,
          admissions: 1,
        });
      });

    it(`batch: paused at the write-ahead and after the wallet answered, every competitor is BUSY (${name})`, async () => {
      for (const stage of ["SUBMISSION_POSSIBLE", "SUBMITTED"] as const) {
        const s = make();
        const me = await fresh();
        const w = wallet(me, { atomic: true });
        const A = await writerOver(s.a.journal, me, w);
        const held = s.a.hold("put", {
          mode: "result",
          match: (r) => !r.receipt && r.stage === stage,
        });
        const run = A.runSequence([chunkPart(), chunkPart()], OPTS);
        const X = (await within(held)).planId;
        const id = (await s.inner.openSequences()).find((q) => q.parts.some((p) => p.planId === X))
          ?.sequenceId as Hex;
        await competitors(s, me, w, id, X);
        held.release();
        expect(await run).toMatchObject({ state: "COMPLETE", mode: "batch" });
        const C = await writerOver(s.reopen(), me, w);
        expect(await C.resume(id, OPTS)).toMatchObject({ state: "COMPLETE" });
        expect(await counts(`batch-${stage} ${name}`, w, C.principal as Hex)).toMatchObject({
          walletRequests: 1,
          broadcasts: 2,
          paidReceipts: 2,
          successfulReceipts: 2,
          admissions: 2,
        });
      }
    });

    // Codex's addendum: one foreground runSequence of two distinct chunks, and the page's background check through a
    // separate openJournal handle, in the assignment-to-write-ahead gap and once part 2 (X) has an attempt.
    it(`a background check through openJournal beside runSequence of two chunks: BUSY, then COMPLETE with X linked (${name})`, async () => {
      for (const gap of ["assignment", "write-ahead"] as const) {
        const s = make();
        const me = await fresh();
        const w = wallet(me);
        const W = await writerOver(s.a.journal, me, w);
        const view = openJournal(efs, { journal: s.b.journal });
        const held =
          gap === "assignment"
            ? s.a.hold("putSequence", {
                mode: "result",
                match: (r) => r.parts[1]?.planId !== undefined && !r.parts[1]?.committed,
              })
            : s.a.hold("put", {
                mode: "result",
                match: (r, log) =>
                  r.stage === "SUBMISSION_POSSIBLE" &&
                  !r.receipt &&
                  log.filter((m) => m === "put").length > 1,
              });
        const run = W.runSequence([chunkPart(), chunkPart()], OPTS);
        await within(held as Hold<unknown>);
        const id = (await s.inner.openSequences())[0]?.sequenceId as Hex;
        const X = (await partOf(s.inner, id, 1)).planId as Hex;
        expect(X).toBeDefined();
        const wrote = s.b.writes();
        expect(await view.reconcileSequence(id, OPTS)).toMatchObject({ ...busy, committed: 1 });
        expect(s.b.writes()).toBe(wrote);
        held.release();
        expect(await run).toMatchObject({ state: "COMPLETE", committed: 2 });
        expect(await view.reconcileSequence(id, OPTS)).toMatchObject({ state: "COMPLETE" });
        expect((await partOf(s.reopen(), id, 1)).planId).toBe(X);
        expect(await counts(`background-${gap} ${name}`, w, W.principal as Hex)).toMatchObject({
          walletRequests: 2,
          broadcasts: 2,
          paidReceipts: 2,
          successfulReceipts: 2,
          admissions: 2,
        });
      }
    });
  }

  it("after X has an attempt and the foreground stopped (no later repair), a background check keeps X and settles it", async () => {
    const s = (stores[1] as [string, () => Store])[1]();
    const me = await fresh();
    const w = wallet(me, { loseAfter: 2 }); // part 2's send goes out, its answer is lost
    const W = await writerOver(s.a.journal, me, w);
    await rpc("evm_setAutomine", [true]);
    // Part 2 is relayed while blocks wait: the foreground's settle window runs out with X undecided.
    const held = s.a.hold("put", {
      mode: "before",
      match: (r, log) =>
        r.stage === "SUBMISSION_POSSIBLE" &&
        !r.receipt &&
        log.filter((m) => m === "put").length > 1,
    });
    const run = W.runSequence([chunkPart(), chunkPart()], { ...OPTS, settleMs: 300 });
    await within(held);
    await rpc("evm_setAutomine", [false]);
    held.release();
    let stopped: SequenceProgress;
    try {
      stopped = await run;
    } finally {
      await rpc("evm_setAutomine", [true]);
    }
    expect(stopped).toMatchObject({ state: "IN_FLIGHT", committed: 1 });
    const id = stopped.sequenceId;
    const X = (await partOf(s.inner, id, 1)).planId as Hex;
    expect((await s.inner.get(X))?.stage).toBe("SUBMISSION_POSSIBLE");
    await rpc("anvil_mine", ["0x1"]);
    // The page's check, through its own handle, with no foreground call left: X stays linked and commits.
    const view = openJournal(efs, { journal: s.reopen() });
    expect(await view.reconcileSequence(id, OPTS)).toMatchObject({ state: "COMPLETE" });
    expect((await partOf(s.reopen(), id, 1)).planId).toBe(X);
    expect(await counts("no-repair", w, W.principal as Hex)).toMatchObject({
      walletRequests: 2,
      broadcasts: 2,
      paidReceipts: 2,
      successfulReceipts: 2,
      admissions: 2,
    });
  });

  it("a cancelled background check with a late answer: the foreground is BUSY meanwhile, then continues once", async () => {
    const s = (stores[0] as [string, () => Store])[1]();
    const me = await fresh();
    const w = wallet(me, { refuse: 2 });
    const W = await writerOver(s.a.journal, me, w);
    const partial = await W.runSequence([chunkPart(), chunkPart()], OPTS);
    expect(partial).toMatchObject({ state: "PARTIAL", reason: { code: "USER_REJECTED" } });
    const id = partial.sequenceId;
    const first = (await partOf(s.inner, id, 0)).planId as Hex;
    // The check owns the save, and is cancelled (the page moved on) while its read is out.
    const ac = new AbortController();
    const out = s.b.hold("get", { mode: "result", match: (x) => x === first });
    const late = openJournal(efs, { journal: s.b.journal }).reconcileSequence(id, {
      ...OPTS,
      signal: ac.signal,
    });
    await within(out);
    expect(await W.resume(id, OPTS)).toMatchObject({ state: "PARTIAL", ...busy });
    ac.abort();
    out.release();
    await late.then(
      () => undefined,
      () => undefined,
    ); // its answer arrives late, and changes nothing that matters
    expect((await partOf(s.inner, id, 0)).planId).toBe(first);
    expect(await W.resume(id, OPTS)).toMatchObject({ state: "COMPLETE" });
    expect(await counts("cancelled-check", w, W.principal as Hex)).toMatchObject({
      walletRequests: 3,
      broadcasts: 2,
      paidReceipts: 2,
      successfulReceipts: 2,
      admissions: 2,
    });
  });

  it("a progress callback that calls back into its own save gets BUSY at once, and never waits on itself", async () => {
    const inner = memoryJournal();
    const me = await fresh();
    const w = wallet(me);
    const W = await writerOver(inner, me, w);
    const answers: Promise<SequenceProgress>[] = [];
    const done = await bounded(
      W.runSequence([chunkPart(), chunkPart()], {
        ...OPTS,
        onProgress: (p, e) => {
          if (e.kind === "wallet-request" || e.kind === "committed")
            answers.push(
              W.resume(p.sequenceId),
              W.reconcileSequence(p.sequenceId),
              W.abandon(p.sequenceId),
            );
        },
      }),
      30_000,
      "runSequence with a re-entering onProgress",
    );
    expect(done).toMatchObject({ state: "COMPLETE" });
    expect(answers.length).toBeGreaterThan(0);
    for (const a of await bounded(Promise.all(answers), 10_000, "the callbacks' calls"))
      expect(a).toMatchObject(busy);
    expect(w.requests).toBe(2);
  });
});

/**
 * Issue 81's measured cost, prevented: issue 81's two-resume schedule, then the chain finalizes and the person
 * continues (as measure() did on 1479604, where the save had forgotten X and sent the part again).
 */
async function prevented(label: string, part: (principal: PrincipalId) => SequencePartInput) {
  const s = (stores[0] as [string, () => Store])[1]();
  const me = await fresh();
  const w = wallet(me, { refuse: 1 });
  const A = await writerOver(s.a.journal, me, w);
  const B = await writerOver(s.b.journal, me, w);
  const started = await A.runSequence([part(A.principal)], { ...OPTS, settleMs: 0 });
  expect(started).toMatchObject({ reason: { code: "USER_REJECTED" } });
  const id = started.sequenceId;
  const bRead = s.b.hold("getSequence", { mode: "result" });
  const runB = B.resume(id, OPTS);
  await within(bRead);
  expect(await A.resume(id, OPTS)).toMatchObject(busy);
  bRead.release();
  await runB;
  const X = (await partOf(s.inner, id)).planId as Hex;
  const x = (await s.inner.get(X)) as AttemptRecord;
  // measure()'s prerequisite, now the other way round: the link to X is KEPT.
  expect(X).toBeDefined();
  expect(x.stage).toBe("COMMITTED");
  await finalize();
  const asked = w.requests;
  // Continue (nothing to send: X is linked and committed), then the walletless check settles finality.
  expect(await A.resume(id, OPTS)).toMatchObject({ state: "COMPLETE" });
  const resumed = await A.reconcileSequence(id, OPTS);
  const seq = (await s.inner.getSequence(id)) as SequenceRecord;
  const nonce = x.plan.nonce;
  const principal = x.plan.principal as Hex;
  const facts = {
    walletAskedAgain: w.requests - asked,
    link: seq.parts[0]?.planId === X,
    save: [seq.state, seq.final === true],
    atX: (await admittedAt(principal, nonce)) === x.plan.digest.toLowerCase(),
    atNextNonce: (await admittedAt(principal, nonce + 1n)) ?? null,
    counts: await counts(label, w, principal),
  };
  return { resumed, facts };
}

describe("issue 81: what a forgotten sent part cost, prevented", () => {
  // Formerly an expected failure: on 1479604 the content part was planned again as Z and admitted a second time.
  it("a content part: the link is kept, never sent again, nothing paid twice", async () => {
    const { resumed, facts } = await prevented("measured-content", () => chunkPart());
    expect(resumed).toMatchObject({ state: "COMPLETE", final: true });
    expect(facts).toMatchObject({
      walletAskedAgain: 0,
      link: true,
      save: ["COMPLETE", true],
      atX: true,
      atNextNonce: null,
      counts: { broadcasts: 1, paidReceipts: 1, successfulReceipts: 1, admissions: 1 },
    });
  });

  // Formerly an expected failure: on 1479604 the save never read saved for an entry that was on chain.
  it("a folder entry: the link is kept, never sent again, and the save is saved", async () => {
    const { resumed, facts } = await prevented("measured-entry", (principal) =>
      entryPart(principal)(),
    );
    expect(resumed).toMatchObject({ state: "COMPLETE", final: true });
    expect(facts).toMatchObject({
      walletAskedAgain: 0,
      link: true,
      save: ["COMPLETE", true],
      atX: true,
      atNextNonce: null,
      counts: { broadcasts: 1, paidReceipts: 1, successfulReceipts: 1, admissions: 1 },
    });
  });
});

describe("issue 81: an older journal that already lost the link", () => {
  // Codex's ruling: a resume proves THIS assignment from the save's link and the scoped attempt. A link an older
  // journal lost is UNRESOLVED (no automatic replan, the possible extra fee explained); an intentional new save of the
  // same bytes still sends and pays (it is a new save).
  it("stays UNRESOLVED with no replan and the extra fee explained; a new save sharing the chunk still sends and pays", async () => {
    const inner = memoryJournal();
    const me = await fresh();
    const w = wallet(me);
    const W = await writerOver(inner, me, w);
    const chunk = chunkPart();
    // X: the part, sent and admitted (as the save that lost it did), its attempt still in the journal.
    const done = await W.runSequence([chunk], OPTS);
    expect(done).toMatchObject({ state: "COMPLETE" });
    const X = (await partOf(inner, done.sequenceId)).planId as Hex;
    // The damage an SDK before 0.1's ownership rule could leave: the part links Y, a plan with no attempt, and no
    // owner's mark. The save says nothing of X.
    const Y = keccak256(toHex(`never-sent-${me}`));
    const {
      planId: _x,
      ownedPlanId: _o,
      committed: _c,
      committedAt: _a,
      final: _f,
      ...bare
    } = await partOf(inner, done.sequenceId);
    void [_x, _o, _c, _a, _f];
    const lost: SequenceRecord = {
      ...((await inner.getSequence(done.sequenceId)) as SequenceRecord),
      sequenceId: keccak256(toHex(`lost-${me}`)),
      parts: [{ ...bare, planId: Y }],
      state: "IN_FLIGHT",
      final: false,
      history: [{ state: "IN_FLIGHT", at: 1 }],
    };
    lost.partsHash = partsHashOf(lost.parts);
    await inner.putSequence(lost);
    const asked = w.requests;
    for (const call of [
      () => W.resume(lost.sequenceId, OPTS),
      () => W.reconcileSequence(lost.sequenceId, OPTS),
      () => openJournal(efs, { journal: inner }).reconcileSequence(lost.sequenceId, OPTS),
    ]) {
      const p = await call();
      expect(p).toMatchObject({
        state: "IN_FLIGHT",
        current: { planId: Y },
        reason: { code: "UNRESOLVED", retry: "after-review" },
      });
      expect(p.reason?.detail).toMatch(/second fee/);
    }
    expect(w.requests).toBe(asked); // no wallet request, no replan
    expect((await partOf(inner, lost.sequenceId)).planId).toBe(Y);
    // The person's exit: abandon. Then an intentional new save of the same chunk is a new save: it sends and pays.
    expect(await W.abandon(lost.sequenceId, OPTS)).toMatchObject({ state: "ABANDONED" });
    expect((await inner.get(X))?.stage).toBe("COMMITTED");
    const again = await W.runSequence([chunk], OPTS);
    expect(again).toMatchObject({ state: "COMPLETE" });
    expect(w.requests).toBe(asked + 1);
    expect(await counts("legacy-and-control", w, W.principal as Hex)).toMatchObject({
      walletRequests: 2,
      broadcasts: 2,
      paidReceipts: 2,
      successfulReceipts: 2,
      admissions: 2,
    });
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
async function planned(
  writer: Awaited<ReturnType<typeof writerOver>>,
  over: { nonce?: bigint } = {},
) {
  const p = await writer.planActions({ ...chunkPart(), ...over });
  if (p.status !== "PLANNED") throw new Error(`${p.status} ${p.reason.code}`);
  return p.plan;
}
/** A one-part save of this account whose part's record is damaged past recovery, SUBMITTED with a hash no node knows. */
async function damagedSave(inner: Journal, me: Hex, plan: Plan) {
  const part: SequencePart = {
    ...chunkPart(),
    planId: plan.id,
    ownedPlanId: plan.id,
    deadline: plan.deadline,
  };
  const id = keccak256(toHex(`issue82-discard-${me}`));
  await inner.putSequence({
    schema: "efs-sdk-sequence/1",
    sequenceId: id,
    lock: lockKey({ ...efs.deployment, account: me }),
    chainId: efs.deployment.chainId,
    realmId: efs.deployment.realmId,
    ledger: efs.deployment.ledger,
    account: me,
    parts: [part],
    partsHash: partsHashOf([part]),
    state: "IN_FLIGHT",
    history: [{ state: "IN_FLIGHT", at: 1 }],
  });
  await inner.put({
    schema: "efs-sdk-attempt/1",
    planId: plan.id,
    plan: damage(plan, UNRECOVERABLE),
    stage: "SUBMITTED",
    txHash: `0x${"ab".repeat(32)}` as Hex,
    history: [{ stage: "SUBMITTED", at: 1 }],
  });
  return id;
}

describe("issue 82: attempt records change only by legal transitions, under the account's lock", () => {
  // Formerly an expected failure (overlap 1): the receipt report put back a copy without the discard mark.
  it("a discard beside a background check is BUSY until the check ends, then sticks; the next send is not held", async () => {
    const inner = memoryJournal();
    const g = gated(inner);
    const me = await fresh();
    const w = wallet(me);
    const writer = await writerOver(g.journal, me, w);
    const plan = await planned(writer);
    const id = await damagedSave(inner, me, plan);
    const lock = lockKey({ ...efs.deployment, account: me });

    // The check owns the save; its receipt report has the receipt and now asks for the account's lock.
    const asking = g.hold("withLock", { match: (l) => l === lock });
    const settling = writer.reconcileSequence(id, OPTS);
    await within(asking);
    expect(await writer.discardDamagedAttempt(plan.id)).toMatchObject({ status: "BUSY" });
    expect((await inner.get(plan.id))?.discarded).toBeUndefined();
    asking.release();
    await settling;
    expect(await writer.discardDamagedAttempt(plan.id)).toMatchObject({ status: "DISCARDED" });
    // A later check writes nothing over the mark, and the save follows it.
    await writer.reconcileSequence(id, OPTS);
    expect((await inner.get(plan.id))?.discarded).toBeDefined();
    expect((await partOf(inner, id)).discarded).toBe(true);
    const sent = await writer.send(await planned(writer));
    expect(sent).toMatchObject({ status: "SUBMITTED" });
    if (sent.status === "SUBMITTED") await mined(sent.txHash);
  });

  it("a discard that waits beside a check that waits: the save's lock first, then the account's (no deadlock)", async () => {
    const inner = memoryJournal();
    const g = gated(inner);
    const me = await fresh();
    const writer = await writerOver(g.journal, me, wallet(me));
    const plan = await planned(writer);
    const id = await damagedSave(inner, me, plan);
    const lock = lockKey({ ...efs.deployment, account: me });
    // The check holds the save and is about to ask for the account's lock (waiting as long as it takes).
    const asking = g.hold("withLock", { match: (l) => l === lock });
    const settling = writer.reconcileSequence(id, { ...OPTS, waitForLock: true });
    await within(asking);
    // The discard waits too. Taking the account's lock before the save's would deadlock the two.
    const discarding = writer.discardDamagedAttempt(plan.id, { waitForLock: true });
    await new Promise((r) => setTimeout(r, 100));
    asking.release();
    const [checked, discarded] = await bounded(
      Promise.all([settling, discarding]),
      15_000,
      "a waiting check beside a waiting discard",
    );
    expect(checked.state).toBe("IN_FLIGHT");
    expect(discarded).toMatchObject({ status: "DISCARDED" });
  });

  // Formerly an expected failure (overlap 2): the report put back its SUBMITTED copy over the reconcile's COMMITTED.
  it("a COMMITTED record never goes back to SUBMITTED: a receipt read before the commit writes nothing after it", async () => {
    const inner = memoryJournal();
    const g = gated(inner);
    const me = await fresh();
    const w = wallet(me);
    const writer = await writerOver(g.journal, me, w);
    const lock = lockKey({ ...efs.deployment, account: me });
    // runSequence's receipt report (after its send's lock was released): the receipt is read, the lock not yet taken.
    const asking = g.hold("withLock", {
      match: (l, log) => l === lock && log.includes("withLock"),
    });
    const run = writer.runSequence([chunkPart()], OPTS);
    await within(asking);
    const id = (await inner.openSequences())[0]?.sequenceId as Hex;
    const x = (await partOf(inner, id)).planId as Hex;
    expect(await writer.reconcile(x)).toMatchObject({ outcome: "COMMITTED" });
    const committed = (await inner.get(x)) as AttemptRecord;
    expect(committed.stage).toBe("COMMITTED");
    asking.release();
    expect(await run).toMatchObject({ state: "COMPLETE" });
    const after = (await inner.get(x)) as AttemptRecord;
    expect(after.stage).toBe("COMMITTED");
    expect(after.receipt).toEqual(committed.receipt); // the late report wrote nothing
  });

  // Formerly an expected failure (overlap 3): an older reconcile wrote final: false over final: true.
  it("final stays final when an older reconcile writes last; its answer is the record's, never its own stale one", async () => {
    const inner = memoryJournal();
    const g = gated(inner);
    const me = await fresh();
    const writer = await writerOver(g.journal, me, wallet(me));
    const plan = await planned(writer);
    const sent = await writer.send(plan);
    if (sent.status !== "SUBMITTED") throw new Error(sent.status);
    await mined(sent.txHash);
    expect(await writer.reconcile(plan.id)).toMatchObject({ outcome: "COMMITTED", final: false });

    // B has read the ledger (not final yet) and asks for the lock to write; meanwhile the chain finalizes and A writes.
    const lock = lockKey({ ...efs.deployment, account: me });
    const bWrite = g.hold("withLock", { match: (l) => l === lock });
    const runB = writer.reconcile(plan.id);
    await within(bWrite);
    await finalize();
    expect(await writer.reconcile(plan.id)).toMatchObject({ outcome: "COMMITTED", final: true });
    bWrite.release();
    expect(await runB).toMatchObject({ outcome: "COMMITTED", final: true });
    expect((await inner.get(plan.id))?.final).toBe(true);
  });

  // Formerly an expected failure (overlap 3): a reconcile beside a same-plan resend dropped its txHash and receipt.
  it("a reconcile beside a same-plan resend keeps its txHash, receipt and notices", async () => {
    const inner = memoryJournal();
    const g = gated(inner);
    const me = await fresh();
    const writer = await writerOver(g.journal, me, wallet(me));
    await rpc("anvil_setBalance", [me, "0x1"]); // 1 wei: no gas limit is covered
    const stopped = await writer.runSequence([chunkPart()], { ...OPTS, settleMs: 500 });
    expect(stopped).toMatchObject({ state: "IN_FLIGHT", reason: { code: "INSUFFICIENT_FUNDS" } });
    const x = (await inner.getSequence(stopped.sequenceId))?.parts[0]?.planId as Hex;
    await rpc("anvil_setBalance", [me, RICH]);

    // The reconcile's read: the copy it read now comes back only after the resend.
    const stale = g.hold("get", { mode: "result", match: (id) => id === x });
    const settling = writer.reconcile(x);
    await within(stale);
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
    expect(after.txHash).toBe(kept.txHash);
    expect(after.receipt).toEqual(kept.receipt);
    expect(after.notices).toEqual(kept.notices);
  });

  it("the nonce rule's receipt report inside a send uses the send's own lock: written, and the send completes promptly", async () => {
    const inner = memoryJournal();
    const me = await fresh();
    const writer = await writerOver(inner, me, wallet(me));
    // P1 goes out and is mined, but is never reconciled: its record says SUBMITTED, with its hash.
    const p1 = await planned(writer);
    const s1 = await writer.send(p1);
    if (s1.status !== "SUBMITTED") throw new Error(s1.status);
    await mined(s1.txHash);
    expect((await inner.get(p1.id))?.receipt).toBeUndefined();
    // P2 takes P1's nonce: the nonce rule reads P1's receipt inside P2's send (holding the account's lock) and keeps
    // it on P1's record. Taking that lock again would wait on itself (RECORD_WRITE_WAIT_MS) and write nothing.
    const p2 = await planned(writer, { nonce: p1.nonce });
    const t = Date.now();
    const s2 = await bounded(writer.send(p2), 3_000, "a send whose nonce rule notes a receipt");
    expect(Date.now() - t).toBeLessThan(3_000);
    expect(s2.status).not.toBe("BUSY");
    expect((await inner.get(p1.id))?.receipt).toMatchObject({
      status: "success",
      txHash: s1.txHash,
    });
  });
});

/**
 * An endpoint whose view can be steered (as finality.test.ts's): no finality yet, publications forgotten, or other
 * block hashes from a height on (a reorg, by height).
 */
function steered() {
  const knobs: { forget: boolean; rehashFrom?: bigint | undefined } = { forget: false };
  const fetchImpl: FetchLike = async (url, init) => {
    type Req = { id: number; method: string; params: unknown[] };
    const body = JSON.parse(init.body ?? "null") as Req | Req[];
    const reqs = (Array.isArray(body) ? body : [body]).map((r) =>
      r.method === "eth_getBlockByNumber" && r.params[0] === "finalized"
        ? { ...r, params: ["earliest", ...r.params.slice(1)] }
        : r,
    );
    const res = await fetch(url, {
      ...init,
      body: JSON.stringify(Array.isArray(body) ? reqs : reqs[0]),
    } as RequestInit);
    const parsed = JSON.parse(await res.text()) as
      | { id: number; result?: unknown }[]
      | { id: number; result?: unknown };
    for (const item of Array.isArray(parsed) ? parsed : [parsed]) {
      const req = reqs.find((r) => r.id === item.id);
      if (!req) continue;
      if (knobs.forget && req.method === "eth_call") {
        try {
          const f = decodeFunctionData({
            abi: ledgerReadsAbi,
            data: (req.params[0] as { data: Hex }).data,
          });
          if (f.functionName === "publicationAt")
            item.result = encodeFunctionResult({
              abi: ledgerReadsAbi,
              functionName: "publicationAt",
              result: [3, 0n, ZERO_WORD],
            });
        } catch {
          // not a reader call
        }
      }
      const at = req.params[0];
      if (
        knobs.rehashFrom !== undefined &&
        req.method === "eth_getBlockByNumber" &&
        typeof at === "string" &&
        at.startsWith("0x") &&
        BigInt(at) >= knobs.rehashFrom &&
        typeof item.result === "object" &&
        item.result
      )
        item.result = {
          ...(item.result as object),
          hash: keccak256((item.result as { hash: Hex }).hash),
        };
    }
    const text = JSON.stringify(parsed);
    return {
      ok: res.ok,
      status: res.status,
      headers: res.headers,
      text: async () => text,
      arrayBuffer: async () => new ArrayBuffer(0),
    };
  };
  return {
    knobs,
    efs: createEfs({ rpcs: [fixture.rpcUrl], deployment, fetch: fetchImpl }),
  };
}

describe("issue 82: a stale reorg verdict against a record another reconcile moved", () => {
  it("a proven reorg moves a provisional COMMITTED back only against the same current committedAt", async () => {
    const { knobs, efs: view } = steered();
    const inner = memoryJournal();
    const g = gated(inner);
    const me = await fresh();
    const w = wallet(me);
    const writer = await createWriter(view, {
      authorizer: { kind: "eip1193", profile: "direct", provider: w.provider, account: me },
      journal: g.journal,
    });
    const p = await writer.planActions(chunkPart());
    if (p.status !== "PLANNED") throw new Error(p.status);
    const sent = await writer.send(p.plan);
    if (sent.status !== "SUBMITTED") throw new Error(sent.status);
    await mined(sent.txHash);
    expect(await writer.reconcile(p.plan.id)).toMatchObject({ outcome: "COMMITTED", final: false });
    const first = (await inner.get(p.plan.id))?.committedAt;
    expect(first).toBeDefined();

    // A reorg under it: B proves it (other blocks from that height, the admission gone) and asks for the lock.
    knobs.rehashFrom = first?.blockNumber;
    knobs.forget = true;
    await rpc("anvil_mine", ["0x1"]);
    const lock = lockKey({ ...efs.deployment, account: me });
    const bWrite = g.hold("withLock", { match: (l) => l === lock });
    const runB = writer.reconcile(p.plan.id);
    await within(bWrite);
    // Meanwhile it is re-included and A records it at the new block: the record has moved on.
    knobs.forget = false;
    await rpc("anvil_mine", ["0x1"]);
    expect(await writer.reconcile(p.plan.id)).toMatchObject({ outcome: "COMMITTED" });
    const moved = (await inner.get(p.plan.id)) as AttemptRecord;
    expect(moved.stage).toBe("COMMITTED");
    expect(moved.committedAt?.blockHash).not.toBe(first?.blockHash);
    bWrite.release();
    // B's reorg was against the old block: it never moves the record back, and answers the record's verdict.
    expect(await runB).toMatchObject({ outcome: "COMMITTED" });
    const after = (await inner.get(p.plan.id)) as AttemptRecord;
    expect(after.stage).toBe("COMMITTED");
    expect(after.committedAt).toEqual(moved.committedAt);
    // The control: a reorg proven against the current block still moves it back (reconcile.ts's reorg rule).
    knobs.rehashFrom = moved.committedAt?.blockNumber;
    knobs.forget = true;
    await rpc("anvil_mine", ["0x1"]);
    expect(await writer.reconcile(p.plan.id)).toMatchObject({
      outcome: "UNKNOWN",
      reason: { code: "REORGED" },
    });
    expect((await inner.get(p.plan.id))?.stage).toBe("SUBMISSION_POSSIBLE");
  });
});
