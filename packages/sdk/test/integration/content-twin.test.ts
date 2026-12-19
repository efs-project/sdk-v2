// SPDX-License-Identifier: MIT
// Content parts and the twin hold, on a real chain. A file's content is split into parts of PUBLISHes of chunks
// (files-bytes/1) and spans (files-span/1), planned without reading the chain, so two saves that share their opening
// bytes share their first parts. Such a part goes past a COMMITTED twin (inFlightTwin): republishing an admitted chunk
// adds one occurrence, an admission row and postings, and leaves the bytes, the id and every file read unchanged, as it
// already did once the twin was final. A twin still on its way holds it (they may share the ledger nonce), and the
// hold says which save holds it and whether it is the same save or only shares the part. Last, what two saves from one
// account started together do.
//
// Accounts: indexes 900 to 909 of anvil's public development mnemonic, used by no other test file. Names carry a run
// stamp: the integration suite shares one chain.
import { readFileSync } from "node:fs";
import {
  decodeFunctionResult,
  encodeFunctionData,
  type Hex,
  hexToBytes,
  keccak256,
  type TransactionSerializable,
  toHex,
} from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, it } from "vitest";
import {
  ACTION,
  createWriter,
  memoryJournal,
  type SequencePartInput,
} from "../../src/actions/index.ts";
import { gasPlanFor } from "../../src/actions/split.ts";
import { createEfs, type Efs } from "../../src/client.ts";
import { CHUNK_PAYLOAD } from "../../src/content/codec.ts";
import type { SubjectId } from "../../src/core/hex.ts";
import { openFile, readBytes } from "../../src/files/bytes.ts";
import { planEditFile } from "../../src/files/edit.ts";
import { planCreateFile } from "../../src/files/entries.ts";
import { revisionOf } from "../../src/files/index.ts";
import { indexAbi } from "../../src/generated/abis.ts";
import { recordId } from "../../src/protocol/keys.ts";
import { readRecords } from "../../src/records/read.ts";
import { ownChain } from "./own-chain.ts";

// A chain of this file's own: it warps time (evm_increaseTime), which the shared fixture chain never sees.
const fixture = ownChain("content-twin");
type Deployment = { seed: { root: { directoryRecordId: Hex } } };
let deployment: Deployment;
let docs: Hex;
let efs: Efs;
let BYTES_TYPE: string;
beforeAll(() => {
  deployment = JSON.parse(readFileSync(fixture.deployment, "utf8")) as Deployment;
  docs = deployment.seed.root.directoryRecordId;
  efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
  BYTES_TYPE = (efs.deployment.typeIds["files-bytes/1"] as Hex).toLowerCase();
});
const MNEMONIC = "test test test test test test test test test test test junk";
const RUN = Date.now().toString(36);

async function rpc(method: string, params: unknown[] = []): Promise<unknown> {
  const res = await fetch(fixture.rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const j = (await res.json()) as { result?: unknown; error?: { message: string } };
  if (j.error) throw new Error(j.error.message);
  return j.result;
}
const account = (i: number) => mnemonicToAccount(MNEMONIC, { addressIndex: i });
const sent = async (i: number) =>
  Number(await rpc("eth_getTransactionCount", [account(i).address, "latest"]));
const localWriter = (i: number) =>
  createWriter(efs, {
    authorizer: { kind: "local", profile: "direct", account: account(i) },
    journal: memoryJournal(),
  });

/** Pseudo-random bytes, distinct per seed. */
const noise = (n: number, seed: number): Uint8Array => {
  const a = new Uint8Array(n);
  let x = seed >>> 0 || 1;
  for (let i = 0; i < n; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    a[i] = x & 255;
  }
  return a;
};
const seedOf = (word: string) =>
  Number.parseInt(keccak256(toHex(`${RUN}:${word}`)).slice(2, 10), 16);

type W = Awaited<ReturnType<typeof localWriter>>;
const createFile = async (w: W, name: string, content: Uint8Array) => {
  const p = await planCreateFile(efs, w, {
    folder: { kind: "folder", directory: docs },
    name: `${RUN}-${name}`,
    content,
  });
  if (p.status !== "PLANNED") throw new Error(`${name}: ${p.status}`);
  return p;
};
const readBack = async (subject: SubjectId, who: Hex) => {
  const o = await openFile(efs, { kind: "file", subject }, { lens: efs.lens.mineFirst(who) });
  if (o.status !== "PRESENT") throw new Error(`file is ${o.status}`);
  const r = await readBytes(efs, o.file);
  return { file: o.file, bytes: r.bytes as Uint8Array };
};
/** A part whose every action is a PUBLISH of a chunk (files-bytes/1). */
const chunkOnly = (part: SequencePartInput) =>
  part.actions.length > 0 &&
  part.actions.every((a) => a.kind === ACTION.PUBLISH && a.typeId.toLowerCase() === BYTES_TYPE);

async function occurrences(id: Hex): Promise<bigint> {
  const data = encodeFunctionData({ abi: indexAbi, functionName: "occurrencesOf", args: [id] });
  const out = (await rpc("eth_call", [
    { to: efs.deployment.index.address, data },
    "latest",
  ])) as Hex;
  const [, count] = decodeFunctionResult({
    abi: indexAbi,
    functionName: "occurrencesOf",
    data: out,
  }) as [number, bigint, bigint, readonly bigint[]];
  return count;
}
/** The gas the latest transaction from account `i` used (anvil mines one block per transaction here). */
async function lastGasUsed(i: number): Promise<{ gasUsed: bigint; input: Hex }> {
  const block = (await rpc("eth_getBlockByNumber", ["latest", true])) as {
    transactions: { hash: Hex; from: string; input: Hex }[];
  };
  const tx = block.transactions.find(
    (t) => t.from.toLowerCase() === account(i).address.toLowerCase(),
  );
  if (!tx) throw new Error("no transaction from that account in the latest block");
  const receipt = (await rpc("eth_getTransactionReceipt", [tx.hash])) as { gasUsed: Hex };
  return { gasUsed: BigInt(receipt.gasUsed), input: tx.input };
}
/** EIP-2028 calldata gas: 16 per nonzero byte, 4 per zero byte. */
const calldataGas = (data: Hex) => hexToBytes(data).reduce((s, b) => s + (b === 0 ? 4 : 16), 0);

beforeAll(async () => {
  for (let i = 900; i <= 909; i++)
    await rpc("anvil_setBalance", [account(i).address, "0x56bc75e2d63100000"]);
});

describe("content parts past a committed twin (fixture)", () => {
  it("republishing an admitted chunk: one more occurrence; the record and the file read unchanged; gas as the model says", async () => {
    const w = await localWriter(900);
    const content = noise(3 * CHUNK_PAYLOAD + 100, seedOf("republish"));
    const p = await createFile(w, "republish.bin", content);
    const first = await w.runSequence(p.parts);
    expect(first).toMatchObject({ state: "COMPLETE", final: false });
    const lead = p.parts[0] as SequencePartInput;
    expect(chunkOnly(lead)).toBe(true);
    expect(lead.actions.length).toBe(2); // prague: two 8,192-byte chunk bodies per content part
    const ids = lead.actions.map((a, k) => recordId(a.typeId, lead.bodies[k] as Hex));
    const before = await Promise.all(ids.map(occurrences));
    const rowsOf = async () => {
      const r = await readRecords(efs, ids);
      if (r.status !== "PRESENT") throw new Error(r.status);
      return r.records;
    };
    // A record row as a read gives it, less its occurrence count (which the republish moves).
    const fixed = (rows: Awaited<ReturnType<typeof rowsOf>>) =>
      rows.map((r) => (r.status === "PRESENT" ? { ...r, occurrences: undefined } : r));
    const records = await rowsOf();
    expect(records.map((r) => r.status)).toEqual(["PRESENT", "PRESENT"]);
    const file = await readBack(p.review.file.subject, account(900).address);
    expect(file.bytes).toEqual(content);

    // One chunk alone, then the save's whole first part again. The second has a twin: the first save's part 1, still
    // COMMITTED and not final (64 blocks on anvil). It goes out.
    const one: SequencePartInput = {
      actions: [lead.actions[0] as never],
      bodies: [lead.bodies[0] as Hex],
      effects: [],
    };
    expect(await w.runSequence([one])).toMatchObject({ state: "COMPLETE", final: false });
    const g1 = await lastGasUsed(900);
    const twice = await w.runSequence([lead]);
    expect(twice).toMatchObject({ state: "COMPLETE", final: false });
    const g2 = await lastGasUsed(900);

    expect(await Promise.all(ids.map(occurrences))).toEqual([
      (before[0] as bigint) + 2n,
      (before[1] as bigint) + 1n,
    ]);
    const after = await rowsOf();
    expect(fixed(after)).toEqual(fixed(records)); // the same Type, body, refs and first admission
    expect(after.map((r) => (r.status === "PRESENT" ? r.occurrences : undefined))).toEqual([
      (before[0] as bigint) + 2n,
      (before[1] as bigint) + 1n,
    ]);
    const again = await readBack(p.review.file.subject, account(900).address);
    expect(again.file.revision).toBe(file.file.revision);
    expect(again.bytes).toEqual(content);

    // The contracts gas model (gas/model.json prague/prague): a repeat PUBLISH is publishExisting, and the PM's figure
    // for one chunk is publishExisting + perByte x 8,192 (about 273k). Measured: one chunk's marginal is the two-chunk
    // transaction less the one-chunk one (receipt gasUsed: execution and calldata, the frame and the 8 KiB it carries).
    const plan = gasPlanFor(efs.deployment);
    if (!plan.ok) throw new Error("no gas model");
    const m = plan.model;
    expect(hexToBytes(lead.bodies[1] as Hex).length).toBe(8192);
    const model = Math.round(m.publishExisting + m.perByte * 8192);
    const marginal = Number(g2.gasUsed - g1.gasUsed);
    const calldata = calldataGas(g2.input) - calldataGas(g1.input);
    console.log(
      `[content-twin gas, prague] one chunk republished alone: ${g1.gasUsed}; the two-chunk part: ${g2.gasUsed}; ` +
        `one chunk's marginal ${marginal} (calldata ${calldata}, the rest ${marginal - calldata}); ` +
        `model publishExisting + perByte x 8192 = ${m.publishExisting} + ${m.perByte} x 8192 = ${model}`,
    );
    expect(Math.abs(marginal - model) / model).toBeLessThan(0.15);
  });

  it("(a) an edit of a 40 KB file where only the end changed, sent while the first save is COMMITTED and not final: it completes", async () => {
    const w = await localWriter(901);
    const me = account(901).address;
    const v1 = noise(40_000, seedOf("edit-a"));
    const p = await createFile(w, "edit-a.bin", v1);
    expect(p.parts.length).toBeGreaterThanOrEqual(3);
    expect(await w.runSequence(p.parts)).toMatchObject({ state: "COMPLETE", final: false });
    const opened = await readBack(p.review.file.subject, me);
    const v2 = v1.slice();
    v2[v2.length - 1] = (v2[v2.length - 1] as number) ^ 1;
    const edit = await planEditFile(efs, w, {
      file: p.review.file,
      base: revisionOf(opened.file),
      content: v2,
      lens: efs.lens.mineFirst(me),
    });
    if (edit.status !== "PLANNED") throw new Error(edit.status);
    // Its leading content parts are the first save's, published again.
    const shared = edit.parts.filter((x, k) => {
      const y = p.parts[k];
      return y && chunkOnly(x) && x.bodies.join() === y.bodies.join();
    });
    expect(shared.length).toBeGreaterThanOrEqual(2);
    const before = await sent(901);
    const done = await w.runSequence(edit.parts);
    expect(done).toMatchObject({ state: "COMPLETE", committed: edit.parts.length });
    expect((await sent(901)) - before).toBe(edit.parts.length); // one send per part, none twice
    expect((await readBack(p.review.file.subject, me)).bytes).toEqual(v2);
  });

  it("(b) two files sharing their first 16 KiB, saved back to back: both complete", async () => {
    const w = await localWriter(902);
    const me = account(902).address;
    const head = noise(2 * CHUNK_PAYLOAD, seedOf("shared-head"));
    const withTail = (seed: string) => {
      const tail = noise(CHUNK_PAYLOAD + 500, seedOf(seed));
      const out = new Uint8Array(head.length + tail.length);
      out.set(head);
      out.set(tail, head.length);
      return out;
    };
    const x = withTail("tail-x");
    const y = withTail("tail-y");
    const px = await createFile(w, "head-x.bin", x);
    const py = await createFile(w, "head-y.bin", y);
    expect((py.parts[0] as SequencePartInput).bodies).toEqual(
      (px.parts[0] as SequencePartInput).bodies,
    );
    expect(await w.runSequence(px.parts)).toMatchObject({ state: "COMPLETE" });
    expect(await w.runSequence(py.parts)).toMatchObject({ state: "COMPLETE" });
    expect((await readBack(px.review.file.subject, me)).bytes).toEqual(x);
    expect((await readBack(py.review.file.subject, me)).bytes).toEqual(y);
  });

  it("(c) the same bytes at two paths: both complete", async () => {
    const w = await localWriter(903);
    const me = account(903).address;
    const bytes = noise(2 * CHUNK_PAYLOAD + 700, seedOf("two-paths"));
    const one = await createFile(w, "here.bin", bytes);
    const two = await createFile(w, "there.bin", bytes);
    expect(await w.runSequence(one.parts)).toMatchObject({ state: "COMPLETE" });
    expect(await w.runSequence(two.parts)).toMatchObject({ state: "COMPLETE" });
    expect((await readBack(one.review.file.subject, me)).bytes).toEqual(bytes);
    expect((await readBack(two.review.file.subject, me)).bytes).toEqual(bytes);
  });
});

/**
 * A wallet that signs each eth_sendTransaction with the account's key and holds it: the hash comes back at once, and
 * the transaction reaches the chain only when the test calls `land()`.
 */
function holdingWallet(index: number) {
  const a = account(index);
  const held: Hex[] = [];
  let sends = 0;
  let nonce: number | undefined;
  return {
    address: a.address,
    sends: () => sends,
    async land() {
      for (const raw of held.splice(0)) await rpc("eth_sendRawTransaction", [raw]);
      await rpc("evm_mine", []);
    },
    provider: {
      async request({ method, params }: { method: string; params?: unknown[] }) {
        if (method === "eth_accounts" || method === "eth_requestAccounts") return [a.address];
        if (method !== "eth_sendTransaction") return rpc(method, params ?? []);
        sends++;
        const tx = params?.[0] as { to: Hex; data: Hex; gas?: Hex };
        nonce ??= Number(await rpc("eth_getTransactionCount", [a.address, "pending"]));
        const fee = BigInt((await rpc("eth_gasPrice", [])) as string);
        const signed = await a.signTransaction({
          type: "eip1559",
          chainId: 31337,
          nonce: nonce++,
          to: tx.to,
          data: tx.data,
          gas: tx.gas ? BigInt(tx.gas) : 3_000_000n,
          maxFeePerGas: fee * 4n + 10_000_000_000n,
          maxPriorityFeePerGas: 1_000_000_000n,
        } satisfies TransactionSerializable);
        held.push(signed);
        return keccak256(signed);
      },
    },
  };
}

describe("a held part says what holds it (fixture)", () => {
  it("a content part whose twin is on its way is held: shared-part for another save, same-save for a repeat; once committed it goes", async () => {
    const wallet = holdingWallet(904);
    const w = await createWriter(efs, {
      authorizer: {
        kind: "eip1193",
        profile: "direct",
        provider: wallet.provider,
        account: wallet.address,
      },
      journal: memoryJournal(),
    });
    const fast = { settleMs: 300, pollMs: 50 };
    const bytes = noise(2 * CHUNK_PAYLOAD + 900, seedOf("held"));
    const here = await createFile(w, "held-here.bin", bytes);
    const there = await createFile(w, "held-there.bin", bytes);
    const first = await w.runSequence(here.parts, fast);
    expect(first).toMatchObject({ state: "IN_FLIGHT", committed: 0 });
    expect(wallet.sends()).toBe(1);
    // A later block, so the next plans are new plans (planned at the same block, an identical part is the same plan,
    // and the second save follows that one attempt instead).
    const later = async () => {
      await rpc("evm_increaseTime", [5]);
      await rpc("evm_mine", []);
    };
    await later();
    // The same bytes at another path: its first part is the held one's twin (SUBMITTED), and the saves differ after.
    const other = await w.runSequence(there.parts, fast);
    expect(other).toMatchObject({
      state: "NOT_STARTED",
      reason: {
        code: "ALREADY_ATTEMPTED",
        twin: { stage: "SUBMITTED", sequenceId: first.sequenceId, relation: "shared-part" },
      },
    });
    // The same save again (a double click): same-save.
    await later();
    const repeat = await w.runSequence(here.parts, fast);
    expect(repeat).toMatchObject({
      state: "NOT_STARTED",
      reason: {
        code: "ALREADY_ATTEMPTED",
        twin: { stage: "SUBMITTED", sequenceId: first.sequenceId, relation: "same-save" },
      },
    });
    expect(wallet.sends()).toBe(1);
    await w.abandon(repeat.sequenceId);
    // It lands: the first part is COMMITTED (not final), and the other save's content part now goes.
    await wallet.land();
    expect((await w.reconcileSequence(first.sequenceId, fast)).committed).toBe(1);
    const moved = await w.resume(other.sequenceId, fast);
    expect(moved.reason?.code).not.toBe("ALREADY_ATTEMPTED");
    expect(wallet.sends()).toBe(2); // the other save's content part went to the wallet
    for (let k = 0; k < 8; k++) {
      await wallet.land();
      const a = await w.resume(first.sequenceId, fast);
      await wallet.land();
      const b = await w.resume(other.sequenceId, fast);
      if (a.state === "COMPLETE" && b.state === "COMPLETE") break;
    }
    expect((await w.reconcileSequence(first.sequenceId, fast)).state).toBe("COMPLETE");
    expect((await w.reconcileSequence(other.sequenceId, fast)).state).toBe("COMPLETE");
    expect((await readBack(here.review.file.subject, wallet.address)).bytes).toEqual(bytes);
    expect((await readBack(there.review.file.subject, wallet.address)).bytes).toEqual(bytes);
  });
});

// What stops a second save from one account while another is in flight, as the SDK stands:
// - The journal lock (lockKey: chain, realm, deployment, account) is held for one send call only (sendPlan or one
//   batch): its re-read of the journal, the twin check, the estimate and the wallet request. Not across a save, and
//   not while a transaction waits to be mined. Taken without waiting (waitForLock false), so a send that meets it is
//   BUSY and sends nothing.
// - Each part is planned just before it is sent, its ledger nonce read at the latest block. The ledger admits one plan
//   per nonce; a second plan of the same nonce is refused in simulation once the first is mined (STALE).
// - The twin check holds only the same publication; another save's parts are never held by it.
// - The nonce check (PM ruling 2026-12-11) holds a plan whose ledger nonce an attempt of this journal still holds
//   (SUBMISSION_POSSIBLE or SUBMITTED, and no receipt when read at the send): NOT_SENT NONCE_IN_FLIGHT, before the
//   wallet is asked. Without it both went to the wallet, and one reverted on chain with its fee spent.
describe("two saves from one account at once (fixture)", () => {
  const tagParts = async (w: W, word: string) => {
    const { planTag } = await import("../../src/tags/index.ts");
    const p = await planTag(efs, w, {
      topic: [`${RUN}-${word}`],
      targets: [{ kind: "address", address: "0x00000000000000000000000000000000000000c9" }],
    });
    if (p.status !== "PLANNED") throw new Error(p.status);
    return p.parts;
  };

  it("started together through one writer: one goes, the other meets the lock (BUSY) and sends nothing; resume completes it", async () => {
    const w = await localWriter(905);
    const a = await createFile(w, "together-a.bin", noise(2 * CHUNK_PAYLOAD + 300, seedOf("ta")));
    const b = await createFile(w, "together-b.bin", noise(2 * CHUNK_PAYLOAD + 300, seedOf("tb")));
    const before = await sent(905);
    const [ra, rb] = await Promise.all([w.runSequence(a.parts), w.runSequence(b.parts)]);
    const done = [ra, rb].filter((r) => r.state === "COMPLETE");
    const stopped = [ra, rb].filter((r) => r.state !== "COMPLETE");
    expect(done).toHaveLength(1);
    expect(stopped).toHaveLength(1);
    // The loser met the lock while the winner's first send held it. (Arriving after the winner's first part was mined
    // instead, its plan would carry a spent ledger nonce: STALE once the winner's attempt is reconciled, and
    // NONCE_IN_FLIGHT in the moment before, while the journal still says SUBMITTED. Nothing sent either way.)
    expect(stopped[0]).toMatchObject({ state: "NOT_STARTED", committed: 0 });
    expect(["BUSY", "STALE", "NONCE_IN_FLIGHT"]).toContain(stopped[0]?.reason?.code);
    expect((await sent(905)) - before).toBe(done[0]?.total); // every transaction sent was the winner's, and committed
    const resumed = await w.resume((stopped[0] as { sequenceId: Hex }).sequenceId);
    expect(resumed.state).toBe("COMPLETE");
    expect((await sent(905)) - before).toBe(a.parts.length + b.parts.length);
  });

  it("a second save while the first's transaction waits to be mined: NOT_SENT NONCE_IN_FLIGHT, never asked of the wallet; once the first is mined it goes", async () => {
    const wallet = holdingWallet(906);
    const journal = memoryJournal();
    const w = await createWriter(efs, {
      authorizer: {
        kind: "eip1193",
        profile: "direct",
        provider: wallet.provider,
        account: wallet.address,
      },
      journal,
    });
    const fast = { settleMs: 300, pollMs: 50 };
    const one = await w.runSequence(await tagParts(w, "pending-one"), fast);
    expect(one.state).toBe("IN_FLIGHT");
    const n1 = (await journal.get(one.current?.planId as Hex))?.plan.nonce;
    expect(n1).toBeDefined();
    const balance = async () =>
      BigInt((await rpc("eth_getBalance", [wallet.address, "latest"])) as string);
    const before = await balance();
    // Another publication (the twin check lets it pass), planned at the same ledger nonce: held before the wallet.
    const two = await w.runSequence(await tagParts(w, "pending-two"), fast);
    expect(two).toMatchObject({
      state: "NOT_STARTED",
      committed: 0,
      reason: {
        code: "NONCE_IN_FLIGHT",
        retry: "transient",
        nonceHolder: {
          planId: one.current?.planId,
          stage: "SUBMITTED",
          sequenceId: one.sequenceId,
          nonce: n1,
          why: "pending",
        },
      },
    });
    expect(wallet.sends()).toBe(1); // the wallet saw no second request
    expect(await balance()).toBe(before);
    // The first is mined: the second is planned at the next nonce, sent, and admitted (no revert, no fee lost).
    await wallet.land();
    expect((await w.reconcileSequence(one.sequenceId, fast)).state).toBe("COMPLETE");
    const again = await w.resume(two.sequenceId, fast);
    expect(again.state).toBe("IN_FLIGHT");
    expect(wallet.sends()).toBe(2);
    const twoAttempt = await journal.get(again.current?.planId as Hex);
    expect(twoAttempt?.plan.nonce).toBe((n1 as bigint) + 1n);
    await wallet.land();
    expect((await w.reconcileSequence(two.sequenceId, fast)).state).toBe("COMPLETE");
    const receipt = (await rpc("eth_getTransactionReceipt", [twoAttempt?.txHash])) as {
      status: Hex;
    };
    expect(receipt.status).toBe("0x1");
  });
});
