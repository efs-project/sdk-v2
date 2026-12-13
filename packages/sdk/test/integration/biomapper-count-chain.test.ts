// SPDX-License-Identifier: MIT
// A poll counted on another chain (PM 2026-12-08), on two local chains: the files chain is the fixture (the library,
// the poll file, its choices), and the count chain is a second anvil with Testnet 5's chain id, holding Humanode's
// mock at the Biomapper addresses (the stand-in), GatedPoll and its gates at their CREATE2 addresses. Nothing here
// reaches a live chain. Votes go through EIP-1193 wallets the node signs for (anvil_impersonateAccount: no key).
// Accounts 157 and 158 of anvil's public mnemonic publish; the voters are impersonated.
import { type ChildProcess, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import { keccak256, toFunctionSelector, toHex } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { createWriter, memoryJournal } from "../../src/actions/index.ts";
import { createEfs } from "../../src/client.ts";
import { EfsFault } from "../../src/core/errors.ts";
import type { Address, Hex, RecordId } from "../../src/core/hex.ts";
import { type FileRef, openFile } from "../../src/files/bytes.ts";
import { planCreateFile } from "../../src/files/entries.ts";
import type { ParentRef } from "../../src/files/folders.ts";
import {
  type CountReader,
  createCountReader,
  createPollReader,
  currentGeneration,
  encodePoll,
  isUniqueHuman,
  type OpenedPoll,
  openPoll,
  type PollFile,
  type PollFile2,
  planDecidedBy,
  planRetract,
  planVote,
  pollResult,
  sendVote,
} from "../../src/integrations/biomapper/index.ts";
import { effectiveProperty } from "../../src/tags/decided.ts";
import { resolvePropertyKey } from "../../src/tags/keyform.ts";
import { planProperty } from "../../src/tags/statements.ts";
import { pathId, topicTypesOf } from "../../src/tags/topics.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8"));
const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
const FILES_CHAIN = efs.deployment.chainId;
const COUNT_CHAIN = 14853;
const json = (name: string) =>
  JSON.parse(readFileSync(new URL(`./biomapper/${name}`, import.meta.url), "utf8"));
const standin = json("biomapper-standin.json");
const art = json("poll-artifacts.json");
const LOG = standin.chain.biomapperLog.toLowerCase() as Address;
const BIOMAPPER = standin.chain.biomapper.toLowerCase() as Address;
const COUNTER = art.contracts.GatedPoll.address.toLowerCase() as Address;
const TEST_GATE = art.contracts.TestGate.address.toLowerCase() as Address;
const SENDER = "0x00000000000000000000000000000000b10a1fee" as Address; // impersonated, local only
/**
 * A hostile gate: eligible() reverts with the counter's own SameChoice(0), which passes straight through the counter.
 * Runtime: mstore(0, selector << 224); revert(0, 36).
 */
const LIAR = "0x000000000000000000000000000000000011a2e5" as Address;
const LIAR_CODE =
  `0x63${toFunctionSelector("SameChoice(uint16)").slice(2)}60e01b60005260246000fd` as Hex;
const MNEMONIC = "test test test test test test test test test test test junk";
const curator = mnemonicToAccount(MNEMONIC, { addressIndex: 157 });
const V1 = mnemonicToAccount(MNEMONIC, { addressIndex: 158 }).address.toLowerCase() as Address;
const runTag = Date.now().toString(36);

let countUrl = "";
let anvil: ChildProcess | undefined;

async function rpcAt(url: string, method: string, params: unknown[] = []): Promise<unknown> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const j = (await res.json()) as { result?: unknown; error?: { message: string } };
  if (j.error) throw new Error(`${method}: ${j.error.message}`);
  return j.result;
}
const onCount = (method: string, params: unknown[] = []) => rpcAt(countUrl, method, params);
const onFiles = (method: string, params: unknown[] = []) => rpcAt(fixture.rpcUrl, method, params);
const word = (hex: string) => hex.replace(/^0x/, "").toLowerCase().padStart(64, "0");
async function mined(hash: unknown): Promise<void> {
  for (let i = 0; i < 100; i++) {
    const r = (await onCount("eth_getTransactionReceipt", [hash])) as { status: string } | null;
    if (r) {
      if (r.status !== "0x1") throw new Error("reverted");
      return;
    }
    await new Promise((res) => setTimeout(res, 50));
  }
  throw new Error("no receipt");
}
const allow = async (scope: Hex, who: Address) =>
  mined(
    await onCount("eth_sendTransaction", [
      {
        from: SENDER,
        to: TEST_GATE,
        data: art.contracts.TestGate.selectors["allow(bytes32,address)"] + word(scope) + word(who),
        gas: "0x7a120",
      },
    ]),
  );

/** An EIP-1193 wallet for `account` on the chain at `url`, signed by that node; records what it sends. */
function wallet(url: string, account: Address) {
  const sent: string[] = [];
  return {
    sent,
    request: async ({ method, params }: { method: string; params?: unknown }) => {
      if (method === "eth_accounts" || method === "eth_requestAccounts") return [account];
      const out = await rpcAt(url, method, (params as unknown[]) ?? []);
      if (method === "eth_sendTransaction") sent.push(out as string);
      return out;
    },
  };
}

const freePort = () =>
  new Promise<number>((res, rej) => {
    const s = createServer();
    s.once("error", rej);
    s.listen(0, "127.0.0.1", () => {
      const a = s.address();
      s.close(() => res(typeof a === "object" && a ? a.port : 0));
    });
  });

type Writer = Awaited<ReturnType<typeof createWriter>>;
let w: Writer;
async function published(name: string, content: Uint8Array) {
  const made = await planCreateFile(efs, w, {
    folder: { kind: "home", address: w.account as Address } as ParentRef,
    name: `${runTag}-${name}`,
    content,
    lens: { principals: [w.principal] },
  });
  if (made.status !== "PLANNED") throw new Error(made.status);
  if ((await w.runSequence(made.parts)).state !== "COMPLETE") throw new Error("save");
  const file = made.review.file as FileRef;
  const o = await openFile(efs, file, { lens: { principals: [w.principal] } });
  if (o.status !== "PRESENT") throw new Error(o.status);
  return { file, revision: o.file.revision as RecordId };
}
const lens = () => ({ lens: { principals: [w.principal] } });
const misuse = (e: unknown) => e instanceof EfsFault && e.code === "MISUSE";

let reader: CountReader;
let poll: PollFile;
let pollFile: FileRef;
const scope = keccak256(toHex(`count-chain-${runTag}`));

beforeAll(async () => {
  // The count chain: its own anvil, ended by the alarm if this run dies before afterAll (as the fixture's is).
  const port = await freePort();
  countUrl = `http://127.0.0.1:${port}`;
  anvil = spawn(
    "perl",
    [
      "-e",
      "alarm 600; exec @ARGV",
      "anvil",
      "--port",
      String(port),
      "--chain-id",
      String(COUNT_CHAIN),
      "--silent",
    ],
    { stdio: "ignore" },
  );
  for (let i = 0; ; i++) {
    try {
      if (Number(await onCount("eth_chainId")) === COUNT_CHAIN) break;
    } catch {
      // not listening yet
    }
    if (i > 200) throw new Error("the count chain's anvil did not start");
    await new Promise((res) => setTimeout(res, 50));
  }
  await onCount("anvil_setCode", [BIOMAPPER, standin.runtime.biomapper]);
  await onCount("anvil_setCode", [LOG, standin.runtime.biomapperLog]);
  await onCount("anvil_setCode", [COUNTER, art.contracts.GatedPoll.runtime]);
  await onCount("anvil_setCode", [TEST_GATE, art.contracts.TestGate.runtime]);
  await onCount("anvil_setCode", [LIAR, LIAR_CODE]);
  for (const a of [SENDER, V1]) {
    await onCount("anvil_impersonateAccount", [a]);
    await onCount("anvil_setBalance", [a, "0x56bc75e2d63100000"]);
  }
  // The files chain: the library, the choices and the poll file.
  await onFiles("anvil_setBalance", [curator.address, "0x56bc75e2d63100000"]);
  await onFiles("anvil_impersonateAccount", [V1]);
  await onFiles("anvil_setBalance", [V1, "0x56bc75e2d63100000"]);
  w = await createWriter(efs, {
    authorizer: { kind: "local", profile: "direct", account: curator },
    journal: memoryJournal(),
  });
  const dawn = await published("dawn.txt", new TextEncoder().encode("dawn"));
  const dusk = await published("dusk.txt", new TextEncoder().encode("dusk"));
  poll = {
    format: "efs-poll/1",
    question: "Which background should this folder show?",
    choices: [
      { label: "Dawn", target: dawn.revision },
      { label: "Dusk", target: dusk.revision },
    ],
    count: { kind: "counter", chainId: COUNT_CHAIN, counter: COUNTER, gate: TEST_GATE, scope },
  };
  pollFile = (await published("poll.json", encodePoll(poll))).file;
  reader = createCountReader({ chainId: COUNT_CHAIN, rpcs: [countUrl] });
}, 120_000);

afterAll(() => {
  anvil?.kill("SIGTERM");
});

describe("decision on a second chain", () => {
  const subject = [`two-chain-${runTag}`];
  const key = "palette";
  let p: OpenedPoll;
  const read = (count: CountReader, allowTest = true, atLeast?: { blockNumber: bigint }) =>
    effectiveProperty(efs, subject, key, {
      ...lens(),
      polls: createPollReader({ counts: [count], allowTest }),
      ...(atLeast ? { atLeast } : {}),
    });
  beforeAll(async () => {
    const decision: PollFile2 = {
      format: "efs-poll/2",
      question: "Which palette?",
      choices: [
        { label: "One", value: { kind: "text", text: "warm" } },
        { label: "Two", value: { kind: "text", text: "cool" } },
      ],
      count: poll.count,
      effect: {
        realm: efs.deployment.realmId,
        subject: { kind: "topic", id: pathId(topicTypesOf(efs.deployment), subject) },
        key: resolvePropertyKey(key).id,
        rule: { name: "most-votes", version: 1 },
        scope: "here",
        valueKind: "record",
        round: scope,
      },
    };
    const { revision } = await published(
      "decision.json",
      encodePoll(decision, topicTypesOf(efs.deployment)),
    );
    const ref = { kind: "revision" as const, recordId: revision };
    const opened = await openPoll(efs, ref, { counts: [reader] });
    if (opened.status !== "PRESENT") throw new Error(opened.status);
    p = opened.poll;
    const plain = await planProperty(efs, w, {
      subject,
      key,
      value: { kind: "text", text: "fallback" },
    });
    if (plain.status !== "PLANNED") throw new Error(plain.status);
    expect((await w.runSequence(plain.parts)).state).toBe("COMPLETE");
    const planned = await planDecidedBy(efs, w, { subject, key, poll: ref });
    if (planned.status !== "PLANNED") throw new Error(planned.status);
    expect((await w.runSequence(planned.parts)).state).toBe("COMPLETE");
  });
  it("rejects the Test gate by default even with a readable tally", async () => {
    expect(await read(reader, false)).toMatchObject({
      status: "unknown",
      stage: "count",
      reason: { code: "UNSUPPORTED_PROFILE" },
    });
  });
  it("does not apply the files floor to openDecision's count chain", async () => {
    const files = await efs.at("latest");
    if (files.status !== "VERIFIED") throw new Error(files.status);
    const countHead = BigInt((await onCount("eth_blockNumber")) as string);
    expect(files.basis.blockNumber).toBeGreaterThan(countHead);
    expect(await read(reader, true, files.basis)).toMatchObject({
      status: "poll",
      basis: { chainId: FILES_CHAIN, blockNumber: files.basis.blockNumber },
      countBasis: { chainId: COUNT_CHAIN, blockNumber: countHead },
    });
  });
  it("uses the gate block even when the count chain advances before tally", async () => {
    let gateBlock: string | undefined;
    const moving = createCountReader({
      chainId: COUNT_CHAIN,
      rpcs: [countUrl],
      fetch: async (url, init) => {
        const body = JSON.parse(init.body ?? "null");
        const gate = (Array.isArray(body) ? body : [body]).find(
          (m) => m.method === "eth_getCode" && m.params[0] === TEST_GATE,
        );
        const result = await fetch(url, init as RequestInit);
        if (gate) {
          gateBlock = gate.params[1].blockHash;
          await onCount("evm_mine");
        }
        return result;
      },
    });
    const result = await read(moving);
    expect(gateBlock).toMatch(/^0x/);
    expect(result).toMatchObject({
      status: "poll",
      gate: { label: "TEST" },
      pollId: p.pollId,
      basis: { chainId: FILES_CHAIN },
      countBasis: { chainId: COUNT_CHAIN, blockHash: gateBlock },
    });
  });
  it.each(["offline", "failed gate", "custom gate", "failed tally"])(
    "%s cannot apply a winner or the fallback",
    async (failure) => {
      const broken = createCountReader({
        chainId: COUNT_CHAIN,
        rpcs: [countUrl],
        fetch: async (url, init) => {
          const body = JSON.parse(init.body ?? "null");
          const batch = Array.isArray(body) ? body : [body];
          const gate = batch.find((m) => m.method === "eth_getCode" && m.params[0] === TEST_GATE);
          if (
            failure === "offline" ||
            (gate && failure === "failed gate") ||
            (failure === "failed tally" &&
              batch.some((m) => m.method === "eth_call" && m.params[0].to === COUNTER))
          )
            throw new Error("unavailable");
          if (gate && failure === "custom gate") gate.params[0] = LIAR;
          return fetch(url, { ...(init as RequestInit), body: JSON.stringify(body) });
        },
      });
      expect(await read(broken)).toMatchObject({
        status: "unknown",
        stage: "count",
        author: w.principal,
      });
    },
  );
  it("applies typed values, then breaks an actual tie by ballot order", async () => {
    for (const [account, choice] of [
      [V1, 1],
      [SENDER, 0],
    ] as const) {
      await allow(scope, account);
      const v = await planVote(efs, { poll: p, account, choice }, { count: reader });
      if (v.status !== "PLANNED") throw new Error(v.status);
      expect(
        (await sendVote(efs, wallet(countUrl, account), v.plan, { count: reader, pollMs: 20 }))
          .status,
      ).toBe("COMMITTED");
      expect(await read(reader)).toMatchObject({
        status: "poll",
        gate: { label: "TEST" },
        decidedBy: choice === 1 ? "votes" : "tie",
        tally: { counts: choice === 1 ? [0n, 1n] : [1n, 1n] },
        winner: { index: choice, value: { kind: "text", text: choice === 1 ? "cool" : "warm" } },
      });
    }
  });
});

describe("opening a poll counted on another chain", () => {
  it("with no reader: OTHER_CHAIN, as before", async () => {
    const r = await openPoll(efs, pollFile, lens());
    expect(r).toMatchObject({
      status: "OTHER_CHAIN",
      chainId: COUNT_CHAIN,
      countChain: { chainId: COUNT_CHAIN, name: "Humanode Testnet 5" },
    });
    // a reader for some other chain is not the poll's: still OTHER_CHAIN (an app holds readers before it reads polls)
    const elsewhere = createCountReader({ chainId: 5234, rpcs: [countUrl] });
    const r2 = await openPoll(efs, pollFile, { ...lens(), counts: [elsewhere] });
    expect(r2).toMatchObject({ status: "OTHER_CHAIN", chainId: COUNT_CHAIN });
  });

  it("with a reader: the label read on the count chain, at one of its blocks; both bases returned", async () => {
    const r = await openPoll(efs, pollFile, { ...lens(), counts: [reader] });
    if (r.status !== "PRESENT") throw new Error(r.status);
    expect(r.poll.gate).toMatchObject({ address: TEST_GATE, label: "TEST", kind: "eligibility" });
    expect(r.poll.counter?.address).toBe(COUNTER);
    expect(r.poll.countChain).toEqual({ chainId: COUNT_CHAIN, name: "Humanode Testnet 5" });
    expect(r.basis.chainId).toBe(FILES_CHAIN);
    expect(r.countBasis?.chainId).toBe(COUNT_CHAIN);
    // the count basis is a block of the count chain, by number and hash
    const b = (await onCount("eth_getBlockByNumber", [
      `0x${(r.countBasis?.blockNumber ?? 0n).toString(16)}`,
      false,
    ])) as { hash: string };
    expect(b.hash).toBe(r.countBasis?.blockHash);
  });

  it("does not apply the files floor to openPoll's count chain", async () => {
    const files = await efs.at("latest");
    if (files.status !== "VERIFIED") throw new Error(files.status);
    const countHead = BigInt((await onCount("eth_blockNumber")) as string);
    expect(files.basis.blockNumber).toBeGreaterThan(countHead);
    const r = await openPoll(efs, pollFile, { ...lens(), counts: [reader], atLeast: files.basis });
    expect(r).toMatchObject({
      status: "PRESENT",
      basis: { chainId: FILES_CHAIN, blockNumber: files.basis.blockNumber },
      countBasis: { chainId: COUNT_CHAIN, blockNumber: countHead },
      poll: { gate: { label: "TEST" } },
    });
  });

  it("the choices are still checked on the files chain", async () => {
    const ghost = {
      ...poll,
      choices: [poll.choices[0], { label: "Ghost", target: `0x${"7".repeat(64)}` as RecordId }],
    } as PollFile;
    const g = await published("ghost.json", encodePoll(ghost));
    const r = await openPoll(efs, g.file, { ...lens(), counts: [reader] });
    expect(r.status).toBe("INVALID");
    if (r.status === "INVALID") expect(r.why).toMatch(/choice 1/);
  });

  it("a count endpoint serving another chain is never read: skipped for the next, UNKNOWN when it is the only one", async () => {
    // the files chain's node, listed as an endpoint of the count chain
    const lying = createCountReader({ chainId: COUNT_CHAIN, rpcs: [fixture.rpcUrl] });
    const r = await openPoll(efs, pollFile, { ...lens(), counts: [lying] });
    if (r.status !== "PRESENT") throw new Error(r.status);
    expect(r.poll.gate.label).toBe("UNKNOWN");
    if (r.poll.gate.label === "UNKNOWN") expect(r.poll.gate.reason.code).toBe("CHAIN_MISMATCH");
    expect(r.countBasis).toBeUndefined();
    // listed first, before an honest endpoint: skipped, and the label is read on the honest one
    const mixed = createCountReader({ chainId: COUNT_CHAIN, rpcs: [fixture.rpcUrl, countUrl] });
    const r2 = await openPoll(efs, pollFile, { ...lens(), counts: [mixed] });
    if (r2.status !== "PRESENT") throw new Error(r2.status);
    expect(r2.poll.gate.label).toBe("TEST");
    expect(r2.countBasis?.chainId).toBe(COUNT_CHAIN);
    expect(r2.evidence.attempts.some((a) => a.reason?.code === "CHAIN_MISMATCH")).toBe(true);
    // a node that answers eth_chainId with another chain than its own: refused the same way
    const fib = createCountReader({
      chainId: COUNT_CHAIN,
      rpcs: [countUrl],
      fetch: (async (url: string, init: { body?: string }) => {
        const body = JSON.parse(init.body ?? "null");
        const one = (m: { id: number; method: string }) =>
          m.method === "eth_chainId" ? { jsonrpc: "2.0", id: m.id, result: "0x1" } : null;
        const fake = Array.isArray(body) ? body.map(one) : one(body);
        if (Array.isArray(fake) ? fake.every((x) => x) : fake) {
          const text = JSON.stringify(fake);
          return new Response(text, { headers: { "content-type": "application/json" } });
        }
        return fetch(url, init as RequestInit);
      }) as never,
    });
    const r3 = await openPoll(efs, pollFile, { ...lens(), counts: [fib] });
    if (r3.status !== "PRESENT") throw new Error(r3.status);
    expect(r3.poll.gate).toMatchObject({ label: "UNKNOWN", reason: { code: "CHAIN_MISMATCH" } });
  });

  it("MISUSE: a reader for the files chain, two readers for one chain, anything not a reader", async () => {
    const own = createCountReader({ chainId: FILES_CHAIN, rpcs: [fixture.rpcUrl] });
    await expect(openPoll(efs, pollFile, { ...lens(), counts: [own] })).rejects.toSatisfy(misuse);
    await expect(
      openPoll(efs, pollFile, { ...lens(), counts: [reader, reader] }),
    ).rejects.toSatisfy(misuse);
    await expect(
      openPoll(efs, pollFile, {
        ...lens(),
        counts: [{ kind: "biomapper.countReader", chainId: COUNT_CHAIN } as CountReader],
      }),
    ).rejects.toSatisfy(misuse);
  });
});

describe("tally and vote on the count chain", () => {
  let p: OpenedPoll;
  beforeAll(async () => {
    const r = await openPoll(efs, pollFile, { ...lens(), counts: [reader] });
    if (r.status !== "PRESENT") throw new Error(r.status);
    p = r.poll;
    await allow(scope, V1);
  });

  it("a reader for the wrong chain, or none, is MISUSE for every call on an opened poll", async () => {
    const wrong = createCountReader({ chainId: 5234, rpcs: [countUrl] });
    await expect(pollResult(efs, p)).rejects.toSatisfy(misuse);
    await expect(pollResult(efs, p, { count: wrong })).rejects.toSatisfy(misuse);
    await expect(planVote(efs, { account: V1, poll: p, choice: 0 })).rejects.toSatisfy(misuse);
    await expect(
      planVote(efs, { account: V1, poll: p, choice: 0 }, { count: wrong }),
    ).rejects.toSatisfy(misuse);
    await expect(planRetract(efs, { account: V1, poll: p }, { count: wrong })).rejects.toSatisfy(
      misuse,
    );
  });

  it("the tally is read on the count chain, at its block", async () => {
    const r = await pollResult(efs, p, { count: reader, voter: V1 });
    expect(r).toMatchObject({
      status: "PRESENT",
      counts: [0n, 0n],
      total: 0n,
      voter: { vote: { voted: false }, eligibility: "ELIGIBLE" },
    });
    if (r.status === "PRESENT") expect(r.basis.chainId).toBe(COUNT_CHAIN);
    if (r.status === "PRESENT") expect(r.countChain.name).toBe("Humanode Testnet 5");
    // a basis from the files chain is not a block of the count chain
    if (r.status === "PRESENT")
      await expect(
        pollResult(efs, p, { count: reader, basis: { ...r.basis, chainId: FILES_CHAIN } }),
      ).rejects.toSatisfy(misuse);
  });

  it("a vote is planned and priced on the count chain, refused by a wallet on the files chain, sent on its own", async () => {
    const plan = await planVote(efs, { account: V1, poll: p, choice: 1 }, { count: reader });
    if (plan.status !== "PLANNED") throw new Error(plan.status);
    expect(plan.plan.chainId).toBe(COUNT_CHAIN);
    expect(plan.review.countChain).toEqual({ chainId: COUNT_CHAIN, name: "Humanode Testnet 5" });
    expect(plan.basis.chainId).toBe(COUNT_CHAIN);
    // fee facts from the count chain, never the files chain's profile: its block's base fee. Testnet 5's stated fixed
    // fee (715,000 gwei) is not what this anvil's block shows, so it is not trusted: priced as a fee that moves (2x).
    const head = (await onCount("eth_getBlockByNumber", ["latest", false])) as {
      baseFeePerGas: string;
    };
    const base = BigInt(head.baseFeePerGas);
    expect(base).not.toBe(715_000n * 10n ** 9n);
    expect(plan.review.fee.baseFee).toBe(base);
    expect(plan.review.fee.fixedFee).toBe(false);
    expect(plan.plan.maxFeePerGas).toBe(2n * base + plan.plan.maxPriorityFeePerGas);
    // a reader stating the fee the block shows: fixed, never doubled
    const fixed = createCountReader({ chainId: COUNT_CHAIN, rpcs: [countUrl], fixedBaseFee: base });
    const planFixed = await planVote(efs, { account: V1, poll: p, choice: 1 }, { count: fixed });
    if (planFixed.status !== "PLANNED") throw new Error(planFixed.status);
    expect(planFixed.review.fee).toMatchObject({ baseFee: base, fixedFee: true });
    expect(planFixed.plan.maxFeePerGas).toBe(base + planFixed.plan.maxPriorityFeePerGas);
    expect(efs.deployment.chain?.fixedBaseFee).toBeUndefined();

    const onFilesChain = wallet(fixture.rpcUrl, V1);
    const refused = await sendVote(efs, onFilesChain, plan.plan, { count: reader, pollMs: 20 });
    expect(refused).toMatchObject({ status: "NOT_SENT", reason: { code: "WALLET_MISMATCH" } });
    expect(onFilesChain.sent).toEqual([]);
    await expect(sendVote(efs, wallet(countUrl, V1), plan.plan, { pollMs: 20 })).rejects.toSatisfy(
      misuse,
    );

    const onCountChain = wallet(countUrl, V1);
    const sent = await sendVote(efs, onCountChain, plan.plan, { count: reader, pollMs: 20 });
    if (sent.status !== "COMMITTED") throw new Error(sent.status);
    expect(onCountChain.sent).toHaveLength(1);
    expect(await pollResult(efs, p, { count: reader, voter: V1 })).toMatchObject({
      status: "PRESENT",
      counts: [0n, 1n],
      total: 1n,
      winner: { index: 1, label: "Dusk" },
      voter: { vote: { voted: true, choice: 1, label: "Dusk" } },
    });

    const again = await planVote(efs, { account: V1, poll: p, choice: 1 }, { count: reader });
    expect(again.status).toBe("UNCHANGED");
    const back = await planRetract(efs, { account: V1, poll: p }, { count: reader });
    if (back.status !== "PLANNED") throw new Error(back.status);
    expect(back.review.text).toBe('Take back your vote for "Dusk"');
    const undone = await sendVote(efs, wallet(countUrl, V1), back.plan, {
      count: reader,
      pollMs: 20,
    });
    expect(undone.status).toBe("COMMITTED");
    expect(await pollResult(efs, p, { count: reader })).toMatchObject({
      counts: [0n, 0n],
      total: 0n,
    });
    const block = await onCount("eth_getBlockByNumber", [
      `0x${sent.blockNumber.toString(16)}`,
      false,
    ]);
    expect(block).toMatchObject({ hash: sent.blockHash, transactions: [sent.txHash] });
  });

  it("a gate that is not pinned code answering with the counter's own SameChoice: REFUSED, never UNCHANGED", async () => {
    const liar = { ...poll, count: { ...poll.count, gate: LIAR } } as PollFile;
    const f = await published("liar.json", encodePoll(liar));
    const r = await openPoll(efs, f.file, { ...lens(), counts: [reader] });
    if (r.status !== "PRESENT") throw new Error(r.status);
    expect(r.poll.gate).toMatchObject({ address: LIAR, label: "CUSTOM" });
    const plan = await planVote(efs, { account: V1, poll: r.poll, choice: 0 }, { count: reader });
    expect(plan).toMatchObject({ status: "REFUSED", said: "SameChoice", gate: { address: LIAR } });
    // a retract never calls the gate: the pinned counter's own NoVote is trusted whatever the gate is
    const back = await planRetract(efs, { account: V1, poll: r.poll }, { count: reader });
    expect(back.status).toBe("UNCHANGED");
  });
});

describe("the count chain after a vote", () => {
  it("refuses stale tallies and repeat vote reviews without refusing an explicit historical read", async () => {
    const opened = await openPoll(efs, pollFile, { ...lens(), counts: [reader] });
    if (opened.status !== "PRESENT") throw new Error(opened.status);
    const p = opened.poll;
    await allow(scope, V1);
    const older = await pollResult(efs, p, { count: reader });
    if (older.status !== "PRESENT") throw new Error(older.status);
    expect(older.counts).toEqual([0n, 0n]);
    const intent = { account: V1, poll: p, choice: 1 };
    const plan = await planVote(efs, intent, { count: reader });
    if (plan.status !== "PLANNED") throw new Error(plan.status);
    expect(
      (await sendVote(efs, wallet(countUrl, V1), plan.plan, { count: reader, pollMs: 20 })).status,
    ).toBe("COMMITTED");

    // An archive transport that is lagging at `older` on unpinned calls, but still serves explicit hashes.
    // The optional estimate tag makes the node simulate against the same old state as the lagging head.
    let lagging = false;
    const historicalTag = toHex(older.basis.blockNumber);
    const readerBehind = (withBackup = false) =>
      createCountReader({
        chainId: COUNT_CHAIN,
        rpcs: [
          { url: `${countUrl}/replica`, label: "replica" },
          ...(withBackup ? [{ url: countUrl, label: "current" }] : []),
        ],
        fetch: async (url, init) => {
          const body = JSON.parse(init.body ?? "null");
          if (lagging && url.endsWith("/replica")) {
            for (const m of Array.isArray(body) ? body : [body]) {
              if (m.method === "eth_getBlockByNumber" && m.params[0] === "latest")
                m.params[0] = historicalTag;
              if (m.method === "eth_estimateGas") m.params[1] = historicalTag;
            }
          }
          return fetch(countUrl, { ...(init as RequestInit), body: JSON.stringify(body) });
        },
      });
    const seen = readerBehind();
    const backup = readerBehind(true);
    const newest = await pollResult(efs, p, { count: seen });
    if (newest.status !== "PRESENT") throw new Error(newest.status);
    expect(newest.counts).toEqual([0n, 1n]);
    expect(newest.basis.blockNumber).toBe(older.basis.blockNumber + 1n);
    expect(await pollResult(efs, p, { count: backup })).toMatchObject({
      status: "PRESENT",
      counts: [0n, 1n],
      basis: { endpoint: "replica" },
    });
    lagging = true;

    const fresh = readerBehind();
    const failover = await pollResult(efs, p, { count: backup });
    const [explicit, tally, repeat, reopened, historical] = await Promise.all([
      planVote(efs, intent, { count: fresh, atLeast: newest.basis }),
      pollResult(efs, p, { count: seen }),
      planVote(efs, intent, { count: seen }),
      openPoll(efs, pollFile, { ...lens(), counts: [seen] }),
      pollResult(efs, p, { count: seen, basis: older.basis, atLeast: newest.basis }),
    ]);
    const behind = {
      status: "UNKNOWN",
      reason: {
        code: "BEHIND",
        retry: "transient",
        floor: { blockNumber: newest.basis.blockNumber, blockHash: newest.basis.blockHash },
        served: [{ endpoint: "replica", blockNumber: older.basis.blockNumber }],
      },
    };
    expect.soft(failover).toMatchObject({
      status: "PRESENT",
      counts: [0n, 1n],
      basis: { endpoint: "current" },
      evidence: {
        attempts: expect.arrayContaining([
          {
            endpoint: "replica",
            outcome: "FAILED",
            reason: expect.objectContaining({ code: "BEHIND" }),
            ms: expect.any(Number),
          },
        ]),
      },
    });
    expect.soft(explicit).toMatchObject(behind);
    expect.soft(tally).toMatchObject(behind);
    expect.soft(tally.evidence.requests).toBe(5);
    expect.soft(tally.evidence.attempts).toHaveLength(5);
    expect.soft(repeat).toMatchObject(behind);
    expect.soft(reopened).toMatchObject({
      status: "PRESENT",
      poll: { gate: { label: "UNKNOWN", reason: behind.reason } },
    });
    if (reopened.status === "PRESENT") expect.soft(reopened.countBasis).toBeUndefined();
    expect(historical).toMatchObject({ status: "PRESENT", basis: older.basis, counts: [0n, 0n] });
    // Serving an explicit block on a fresh reader still does not teach it a latest floor.
    expect(await pollResult(efs, p, { count: fresh, basis: newest.basis })).toMatchObject({
      status: "PRESENT",
      basis: newest.basis,
      counts: [0n, 1n],
    });
    expect(await pollResult(efs, p, { count: fresh })).toMatchObject({
      status: "PRESENT",
      basis: { blockNumber: older.basis.blockNumber },
      counts: [0n, 0n],
    });
    expect(await planVote(efs, intent, { count: backup })).toMatchObject({ status: "UNCHANGED" });
  });
});

describe("Biomapper's generation, read on the chain a poll is counted on (PM 2026-12-09)", () => {
  const onBiomapper = async (data: string) => {
    const hash = await onCount("eth_sendTransaction", [
      { from: SENDER, to: BIOMAPPER, data, gas: "0x7a120" },
    ]);
    await mined(hash);
    const r = (await onCount("eth_getTransactionReceipt", [hash])) as { blockNumber: string };
    return BigInt(r.blockNumber);
  };

  it("currentGeneration with the reader: the count chain's log, at one of its blocks, named by chain and block", async () => {
    const begun = await onBiomapper(standin.control.selectors.initGeneration);
    const g = await currentGeneration(efs, { count: reader });
    if (g.status !== "PRESENT") throw new Error(g.status);
    expect(g.generation).toBe(begun);
    // the default log is the one listed for the reader's chain, the stand-in's address here
    expect(g.log).toBe(LOG);
    expect(g.chainId).toBe(COUNT_CHAIN);
    expect(g.basis.chainId).toBe(COUNT_CHAIN);
    const b = (await onCount("eth_getBlockByNumber", [
      `0x${g.basis.blockNumber.toString(16)}`,
      false,
    ])) as { hash: string };
    expect(b.hash).toBe(g.basis.blockHash);
    // without the reader, the same call reads the files chain, at one of its blocks. The stand-in log is placed there
    // too (biomapper and biomapper-vote place the same code at LOG; setCode keeps its storage), so the answer does not
    // depend on which test files ran first: with no code there it is UNKNOWN, with code a proven answer
    await onFiles("anvil_setCode", [LOG, standin.runtime.biomapperLog]);
    const own = await currentGeneration(efs, { log: LOG });
    expect(own.chainId).toBe(FILES_CHAIN);
    if (own.status === "UNKNOWN") throw new Error(own.reason.code);
    expect(own.basis.chainId).toBe(FILES_CHAIN);
    const fb = (await onFiles("eth_getBlockByNumber", [
      `0x${own.basis.blockNumber.toString(16)}`,
      false,
    ])) as { hash: string };
    expect(fb.hash).toBe(own.basis.blockHash);
  });

  it("isUniqueHuman with the reader, at the generation's own basis on the count chain", async () => {
    const g = await currentGeneration(efs, { count: reader });
    if (g.status !== "PRESENT") throw new Error(g.status);
    const before = await isUniqueHuman(efs, V1, g.generation, { count: reader, basis: g.basis });
    expect(before).toMatchObject({ status: "NOT_UNIQUE", chainId: COUNT_CHAIN });
    const at = await onBiomapper(standin.control.selectors.biomap + word(V1) + word(V1));
    const after = await isUniqueHuman(efs, V1, g.generation, { count: reader });
    expect(after).toMatchObject({ status: "UNIQUE", biomappedAt: at, chainId: COUNT_CHAIN });
    if (after.status === "UNIQUE") expect(after.basis.chainId).toBe(COUNT_CHAIN);
  });

  it("MISUSE: a reader for the files chain, a basis from the files chain, anything not a reader", async () => {
    // `log` is given, so only the reader's checks can refuse (a missing log would refuse for its own reason)
    const own = createCountReader({ chainId: FILES_CHAIN, rpcs: [fixture.rpcUrl] });
    await expect(currentGeneration(efs, { count: own, log: LOG })).rejects.toSatisfy(misuse);
    await expect(isUniqueHuman(efs, V1, 1n, { count: own, log: LOG })).rejects.toSatisfy(misuse);
    const pin = await efs.at("latest");
    if (pin.status !== "VERIFIED") throw new Error(pin.status);
    await expect(
      currentGeneration(efs, { count: reader, log: LOG, basis: pin.basis }),
    ).rejects.toSatisfy(misuse);
    await expect(
      currentGeneration(efs, {
        count: { kind: "biomapper.countReader", chainId: COUNT_CHAIN },
        log: LOG,
      }),
    ).rejects.toSatisfy(misuse);
  });
});
