// SPDX-License-Identifier: MIT
// One person, one vote end to end (PM 2026-12-08) on the fixture chain: contracts-v2's GatedPoll and its gates
// (integrations/poll, vendored beside this file) at their CREATE2 addresses, Humanode's mock at Testnet 5's Biomapper
// addresses, polls published as ordinary EFS files, votes sent through an EIP-1193 wallet that the node signs for
// (anvil_impersonateAccount: no key). Accounts 152 to 156 of anvil's public mnemonic, 880 to 884 for text-only
// choices, 885 for the size edge, and 970 and 971 for an efs-poll/2 poll.
import { readFileSync } from "node:fs";
import { decodeFunctionData, encodeFunctionData, getAddress, keccak256, toHex } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { createWriter, memoryJournal } from "../../src/actions/index.ts";
import type { FetchLike } from "../../src/chain/rpc.ts";
import { createEfs } from "../../src/client.ts";
import type { Address, Hex, RecordId } from "../../src/core/hex.ts";
import { type FileRef, openFile } from "../../src/files/bytes.ts";
import { planCreateFile } from "../../src/files/entries.ts";
import type { ParentRef } from "../../src/files/folders.ts";
import {
  currentGeneration,
  encodePoll,
  gatedPollAbi,
  MAX_POLL_BYTES,
  newPollRound,
  type OpenedPoll,
  openPoll,
  POLL2_HEAD_LENGTH,
  type PollFile,
  type PollFile2,
  planRetract,
  planVote,
  pollResult,
  scopeOfGeneration,
  sendVote,
} from "../../src/integrations/biomapper/index.ts";
import { topicTypesOf } from "../../src/tags/topics.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8"));
const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
const types = topicTypesOf(efs.deployment);
const json = (name: string) =>
  JSON.parse(readFileSync(new URL(`./biomapper/${name}`, import.meta.url), "utf8"));
const standin = json("biomapper-standin.json");
const art = json("poll-artifacts.json");
const LOG = standin.chain.biomapperLog.toLowerCase() as Address;
const BIOMAPPER = standin.chain.biomapper.toLowerCase() as Address;
const COUNTER = art.contracts.GatedPoll.address.toLowerCase() as Address;
const TEST_GATE = art.contracts.TestGate.address.toLowerCase() as Address;
const BIO_GATE = art.contracts.BiomapperGate.byChain["14853"].address.toLowerCase() as Address;
const SENDER = "0x00000000000000000000000000000000b10a1fee" as Address; // impersonated, local only
const MNEMONIC = "test test test test test test test test test test test junk";
const acct = (i: number) => mnemonicToAccount(MNEMONIC, { addressIndex: i });
const curator = acct(152);
const impostor = acct(153);
const V1 = acct(154).address.toLowerCase() as Address;
const V2 = acct(155).address.toLowerCase() as Address;
const V3 = acct(156).address.toLowerCase() as Address;
const runTag = Date.now().toString(36);

async function rpc(method: string, params: unknown[] = []): Promise<unknown> {
  const res = await fetch(fixture.rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const j = (await res.json()) as { result?: unknown; error?: { message: string } };
  if (j.error) throw new Error(`${method}: ${j.error.message}`);
  return j.result;
}
const word = (hex: string) => hex.replace(/^0x/, "").toLowerCase().padStart(64, "0");
async function mined(hash: unknown): Promise<void> {
  for (let i = 0; i < 100; i++) {
    const r = (await rpc("eth_getTransactionReceipt", [hash])) as { status: string } | null;
    if (r) {
      if (r.status !== "0x1") throw new Error("reverted");
      return;
    }
    await new Promise((res) => setTimeout(res, 50));
  }
  throw new Error("no receipt");
}
const control = async (to: Address, data: string) =>
  mined(await rpc("eth_sendTransaction", [{ from: SENDER, to, data, gas: "0x7a120" }]));
const allow = (scope: Hex, who: Address) =>
  control(
    TEST_GATE,
    art.contracts.TestGate.selectors["allow(bytes32,address)"] + word(scope) + word(who),
  );
const biomap = (who: Address) =>
  control(BIOMAPPER, standin.control.selectors.biomap + word(who) + word(who));

/** An EIP-1193 wallet for `account`, signed by the node; counts what it is asked to send. */
function wallet(account: Address) {
  const sent: string[] = [];
  return {
    sent,
    request: async ({ method, params }: { method: string; params?: unknown }) => {
      if (method === "eth_accounts" || method === "eth_requestAccounts") return [account];
      const out = await rpc(method, (params as unknown[]) ?? []);
      if (method === "eth_sendTransaction") sent.push(out as string);
      return out;
    },
  };
}

type Writer = Awaited<ReturnType<typeof createWriter>>;
async function writerOf(a: ReturnType<typeof acct>): Promise<Writer> {
  await rpc("anvil_setBalance", [a.address, "0x56bc75e2d63100000"]);
  return createWriter(efs, {
    authorizer: { kind: "local", profile: "direct", account: a },
    journal: memoryJournal(),
  });
}
async function published(w: Writer, name: string, content: Uint8Array) {
  const made = await planCreateFile(efs, w, {
    folder: { kind: "home", address: w.account as Address } as ParentRef,
    name: `${runTag}-${name}`,
    content,
    lens: { principals: [w.principal] },
  });
  if (made.status !== "PLANNED") throw new Error(made.status);
  const run = await w.runSequence(made.parts);
  if (run.state !== "COMPLETE")
    throw new Error(
      `save: ${JSON.stringify(run, (_, v) => (typeof v === "bigint" ? `${v}` : v)).slice(0, 600)}`,
    );
  const file = made.review.file as FileRef;
  const o = await openFile(efs, file, { lens: { principals: [w.principal] } });
  if (o.status !== "PRESENT") throw new Error(o.status);
  return { file, revision: o.file.revision as RecordId };
}
async function opened(w: Writer, poll: PollFile | PollFile2, name: string): Promise<OpenedPoll> {
  const { file } = await published(w, name, encodePoll(poll, types));
  const r = await openPoll(efs, file, { lens: { principals: [w.principal] } });
  if (r.status !== "PRESENT") throw new Error(`${r.status} ${"why" in r ? r.why : ""}`);
  return r.poll;
}
async function vote(p: OpenedPoll, who: Address, choice: number) {
  const plan = await planVote(efs, { account: who, poll: p, choice });
  if (plan.status !== "PLANNED") return plan;
  return { ...plan, sent: await sendVote(efs, wallet(who), plan.plan, { pollMs: 20 }) };
}

let wc: Writer;
let wi: Writer;
let choices: PollFile["choices"];
beforeAll(async () => {
  await rpc("anvil_setCode", [BIOMAPPER, standin.runtime.biomapper]);
  await rpc("anvil_setCode", [LOG, standin.runtime.biomapperLog]);
  await rpc("anvil_setCode", [COUNTER, art.contracts.GatedPoll.runtime]);
  await rpc("anvil_setCode", [TEST_GATE, art.contracts.TestGate.runtime]);
  await rpc("anvil_setCode", [BIO_GATE, art.contracts.BiomapperGate.byChain["14853"].runtime]);
  await rpc("anvil_impersonateAccount", [SENDER]);
  await rpc("anvil_setBalance", [SENDER, "0x56bc75e2d63100000"]);
  for (const v of [V1, V2, V3]) {
    await rpc("anvil_impersonateAccount", [v]);
    await rpc("anvil_setBalance", [v, "0x56bc75e2d63100000"]);
  }
  wc = await writerOf(curator);
  wi = await writerOf(impostor);
  const dawn = await published(wc, "dawn.txt", new TextEncoder().encode("dawn"));
  const dusk = await published(wc, "dusk.txt", new TextEncoder().encode("dusk"));
  choices = [
    { label: "Dawn", target: dawn.revision },
    { label: "Dusk", target: dusk.revision },
  ];
});

describe("a counter poll behind the test gate", () => {
  const scope = keccak256(toHex(`rehearsal-${Date.now()}`));
  let poll: PollFile;
  let p: OpenedPoll;
  beforeAll(async () => {
    poll = {
      format: "efs-poll/1",
      question: "Which background should this folder show?",
      choices,
      count: {
        kind: "counter",
        chainId: efs.deployment.chainId,
        counter: COUNTER,
        gate: TEST_GATE,
        scope,
      },
    };
    p = await opened(wc, poll, "poll.json");
  });

  it("the test gate is labelled TEST, and the counter agrees on the poll id", async () => {
    expect(p.gate).toMatchObject({ address: TEST_GATE, label: "TEST", kind: "eligibility" });
    const id = (await rpc("eth_call", [
      {
        to: COUNTER,
        data: encodeFunctionData({
          abi: [{ ...gatedPollAbi[2], name: "pollId", outputs: [{ name: "", type: "bytes32" }] }],
          functionName: "pollId",
          args: [{ author: p.author, gate: TEST_GATE, scope, choices: 2, subject: p.subject }],
        } as never),
      },
      "latest",
    ])) as Hex;
    expect(id).toBe(p.pollId);
    const r = await pollResult(efs, p);
    expect(r).toMatchObject({
      status: "PRESENT",
      counts: [0n, 0n],
      total: 0n,
      winner: { index: 0, label: "Dawn", decidedBy: "no-votes" },
    });
  });

  it("the counter is vouched for by its code: other code there makes the test gate CUSTOM", async () => {
    // A poll file names its own counter. Code that is not GatedPoll's can echo the poll id and report any counts, so
    // the test gate is TEST only behind GatedPoll's code (wherever it is deployed: it has no owner).
    expect(p.counter).toEqual({
      address: COUNTER,
      codehash: art.contracts.GatedPoll.runtimeCodeHash.toLowerCase(),
    });
    const FAKE = "0x00000000000000000000000000000000fa6ec0de" as Address;
    const ELSEWHERE = "0x00000000000000000000000000000000c0de9011" as Address;
    await rpc("anvil_setCode", [FAKE, art.contracts.TestGate.runtime]);
    await rpc("anvil_setCode", [ELSEWHERE, art.contracts.GatedPoll.runtime]);
    const fake = await opened(
      wc,
      { ...poll, count: { ...poll.count, counter: FAKE } as PollFile["count"] },
      "poll-fake-counter.json",
    );
    expect(fake.counter).toEqual({
      address: FAKE,
      codehash: art.contracts.TestGate.runtimeCodeHash.toLowerCase(),
    });
    expect(fake.gate).toEqual({
      address: TEST_GATE,
      codehash: p.gate.codehash,
      label: "CUSTOM",
      kind: "eligibility",
    });
    const none = await opened(
      wc,
      {
        ...poll,
        count: {
          ...poll.count,
          counter: "0x00000000000000000000000000000000000c0de0",
        } as PollFile["count"],
      },
      "poll-no-counter.json",
    );
    expect(none.counter).toMatchObject({ codehash: null });
    expect(none.gate.label).toBe("CUSTOM");
    const moved = await opened(
      wc,
      { ...poll, count: { ...poll.count, counter: ELSEWHERE } as PollFile["count"] },
      "poll-counter-elsewhere.json",
    );
    expect(moved.counter).toMatchObject({ address: ELSEWHERE });
    expect(moved.gate).toMatchObject({ label: "TEST", kind: "eligibility" });
  });

  it("the estimate gate: a backend whose head is behind the vote's basis is never estimated from (UNKNOWN BEHIND)", async () => {
    // A balancer: every request reaches a current backend but the estimate's batch, which reaches one at block 1. Its
    // estimate answers as the current one does (here, the counter's NotEligible revert): it is not used either way.
    const batches: string[][] = [];
    const lagging: FetchLike = async (url, init) => {
      const body = JSON.parse(init.body ?? "null");
      const reqs = (Array.isArray(body) ? body : [body]) as { id: number; method: string }[];
      batches.push(reqs.map((r) => r.method));
      const res = await fetch(url, init as RequestInit);
      if (!reqs.some((r) => r.method === "eth_estimateGas")) return res as never;
      const json = (await res.json()) as { id: number; result?: { number?: string } }[];
      for (const o of json)
        if (reqs.find((r) => r.id === o.id)?.method === "eth_getBlockByNumber" && o.result)
          o.result = { ...o.result, number: "0x1" };
      return new Response(JSON.stringify(json), { status: 200 }) as never;
    };
    const behind = createEfs({ rpcs: [fixture.rpcUrl], deployment, fetch: lagging });
    const plan = await planVote(behind, { account: V1, poll: p, choice: 0 });
    expect(plan).toMatchObject({ status: "UNKNOWN", reason: { code: "BEHIND" } });
    expect(plan.status === "UNKNOWN" && plan.reason.detail).toMatch(/head is behind the plan/);
    const est = batches.find((b) => b.includes("eth_estimateGas"));
    expect(est?.[0]).toBe("eth_getBlockByNumber");
  });

  it("a noncanonical /1 keeps the original subject, label, target and destination across awaits", async () => {
    const legacy = {
      ...poll,
      count: { ...poll.count, scope: keccak256(toHex(`legacy-${runTag}`)) },
    };
    const bytes = new TextEncoder().encode(JSON.stringify(legacy, null, 2));
    const { file } = await published(wc, "legacy.json", bytes);
    const r = await openPoll(efs, file, { lens: { principals: [wc.principal] } });
    if (r.status !== "PRESENT") throw new Error(r.status);
    // A legacy JSON spelling cannot be reconstructed. Protect the SDK's read, not the app's copy.
    const original = r.poll.poll.choices[0];
    if (!original) throw new Error("missing first label");
    expect(Reflect.set(original, "label", "Edited")).toBe(false);
    await allow(legacy.count.scope, V2);
    const copy = structuredClone(r.poll);
    if (copy.poll.format !== "efs-poll/1" || copy.poll.count.kind !== "counter")
      throw new Error("legacy ballot");
    const dawn = copy.poll.choices[0];
    const dusk = choices[1]?.target;
    if (!dawn || !dusk) throw new Error("missing choice");
    const pending = planVote(efs, { account: V2, poll: copy, choice: 0 });
    dawn.label = "Wrong";
    dawn.target = dusk;
    copy.poll.question = "Later";
    const result = await pending;
    if (result.status !== "PLANNED") throw new Error(result.status);
    expect(result.review.choice).toEqual({ index: 0, label: "Dawn", target: choices[0]?.target });
    expect(result.review.question).toBe(legacy.question);
    expect(result.plan.to).toBe(COUNTER);
    expect(decodeFunctionData({ abi: gatedPollAbi, data: result.plan.data })).toMatchObject({
      functionName: "vote",
      args: [{ subject: keccak256(bytes) }, 0],
    });
  });

  it("not let in: NOT_ELIGIBLE before anything is signed; the result says so for the voter", async () => {
    const w = wallet(V1);
    const plan = await planVote(efs, { account: V1, poll: p, choice: 0 });
    expect(plan.status).toBe("NOT_ELIGIBLE");
    expect(w.sent).toEqual([]);
    const r = await pollResult(efs, p, { voter: V1 });
    if (r.status !== "PRESENT") throw new Error(r.status);
    expect(r.voter).toEqual({ account: V1, vote: { voted: false }, eligibility: "NOT_ELIGIBLE" });
  });

  it("let in: the review shows the cost; the vote counts, once; a change of mind moves it", async () => {
    await allow(scope, V1);
    const plan = await planVote(efs, { account: V1, poll: p, choice: 0 });
    if (plan.status !== "PLANNED") throw new Error(plan.status);
    const rv = plan.review;
    expect(rv).toMatchObject({ text: 'Vote "Dawn"', previous: null, prompts: 1, counter: COUNTER });
    expect(rv.gas.limit).toBeGreaterThanOrEqual(rv.gas.estimate);
    expect(rv.fee.expected).toBe(rv.gas.estimate * (rv.fee.baseFee + rv.fee.maxPriorityFeePerGas));
    expect(rv.fee.max).toBe(rv.gas.limit * rv.fee.maxFeePerGas);
    const sent = await sendVote(efs, wallet(V1), plan.plan, { pollMs: 20 });
    expect(sent.status).toBe("COMMITTED");
    const r = await pollResult(efs, p, { voter: V1 });
    expect(r).toMatchObject({
      status: "PRESENT",
      counts: [1n, 0n],
      total: 1n,
      winner: { index: 0, label: "Dawn", decidedBy: "votes" },
      voter: { vote: { voted: true, choice: 0, label: "Dawn" }, eligibility: "ELIGIBLE" },
    });
    // the same vote again: nothing to send
    expect((await planVote(efs, { account: V1, poll: p, choice: 0 })).status).toBe("UNCHANGED");
    // a change of mind: the review names the earlier vote
    const change = await planVote(efs, { account: V1, poll: p, choice: 1 });
    if (change.status !== "PLANNED") throw new Error(change.status);
    expect(change.review.text).toBe('Change your vote from "Dawn" to "Dusk"');
    expect((await sendVote(efs, wallet(V1), change.plan, { pollMs: 20 })).status).toBe("COMMITTED");
    expect(
      (await pollResult(efs, p)).status === "PRESENT" && (await pollResult(efs, p)),
    ).toMatchObject({
      counts: [0n, 1n],
      winner: { index: 1, decidedBy: "votes" },
    });
  });

  it("a tie goes to the earliest choice; a retract takes a vote back, and a second retract is UNCHANGED", async () => {
    await allow(scope, V2);
    expect((await vote(p, V2, 0)).status).toBe("PLANNED");
    expect(await pollResult(efs, p)).toMatchObject({
      counts: [1n, 1n],
      winner: { index: 0, label: "Dawn", decidedBy: "tie" },
    });
    const back = await planRetract(efs, { account: V2, poll: p });
    if (back.status !== "PLANNED") throw new Error(back.status);
    expect(back.review.text).toBe('Take back your vote for "Dawn"');
    expect((await sendVote(efs, wallet(V2), back.plan, { pollMs: 20 })).status).toBe("COMMITTED");
    expect(await pollResult(efs, p)).toMatchObject({ counts: [0n, 1n], total: 1n });
    expect((await planRetract(efs, { account: V2, poll: p })).status).toBe("UNCHANGED");
  });

  it("the same bytes published by an impostor are another tally: the curator's votes are not theirs", async () => {
    const theirs = await opened(wi, poll, "poll.json");
    expect(theirs.pollId).not.toBe(p.pollId);
    expect(await pollResult(efs, theirs)).toMatchObject({ counts: [0n, 0n], total: 0n });
  });

  it("a wallet on another account is refused before it is asked to send", async () => {
    await allow(scope, V3);
    const plan = await planVote(efs, { account: V3, poll: p, choice: 0 });
    if (plan.status !== "PLANNED") throw new Error(plan.status);
    const w = wallet(V2);
    const r = await sendVote(efs, w, plan.plan);
    expect(r).toMatchObject({ status: "NOT_SENT", reason: { code: "WALLET_MISMATCH" } });
    expect(w.sent).toEqual([]);
  });
});

describe("a counter poll behind the Biomapper gate (Humanode's mock behind it)", () => {
  it("only an account biomapped in the poll's generation can vote", async () => {
    await control(BIOMAPPER, standin.control.selectors.initGeneration);
    const g = await currentGeneration(efs, { log: LOG });
    if (g.status !== "PRESENT") throw new Error(g.status);
    const p = await opened(
      wc,
      {
        format: "efs-poll/1",
        question: "Which background, by verified humans?",
        choices,
        count: {
          kind: "counter",
          chainId: efs.deployment.chainId,
          counter: COUNTER,
          gate: BIO_GATE,
          scope: scopeOfGeneration(g.generation),
        },
      },
      "bio-poll.json",
    );
    // the listed gate's address and code, but on a chain that is not Testnet 5, an anvil node and Humanode's mock
    // behind it: never "verified humans" here
    expect(p.gate).toEqual({
      address: BIO_GATE,
      codehash: art.contracts.BiomapperGate.byChain["14853"].runtimeCodeHash.toLowerCase(),
      label: "CUSTOM",
    });
    // a CUSTOM gate's refusal is its word, not a fact: BiomapperGate calls the log its code names, and here that
    // address holds the mock, on a chain the pin is not for
    expect(await planVote(efs, { account: V3, poll: p, choice: 1 })).toMatchObject({
      status: "REFUSED",
      said: "NotEligible",
    });
    await biomap(V3);
    const r = await vote(p, V3, 1);
    expect(r.status === "PLANNED" && r.sent.status).toBe("COMMITTED");
    expect(await pollResult(efs, p, { voter: V3 })).toMatchObject({
      counts: [0n, 1n],
      voter: { vote: { voted: true, choice: 1 }, eligibility: "ELIGIBLE" },
    });
    // a new generation: the poll still counts in its own; V3 is no longer biomapped in the current one
    await control(BIOMAPPER, standin.control.selectors.initGeneration);
    expect(await pollResult(efs, p, { voter: V3 })).toMatchObject({
      counts: [0n, 1n],
      voter: { eligibility: "ELIGIBLE" },
    });
  });
});

describe("text-only choices: a poll's effect is its winner's target", () => {
  // A choice may be a label and nothing else (PM 2026-12-11). The tally counts choice numbers either way; only the
  // winner's target, when it has one, is what the poll decides.
  const curator2 = acct(880);
  const [T1, T2, T3, T4] = [881, 882, 883, 884].map(
    (i) => acct(i).address.toLowerCase() as Address,
  ) as [Address, Address, Address, Address];
  let w2: Writer;
  const scopeOf = (what: string) => keccak256(toHex(`text-choice-${runTag}-${what}`));
  const pollOf = (question: string, cs: PollFile["choices"], scope: Hex): PollFile => ({
    format: "efs-poll/1",
    question,
    choices: cs,
    count: {
      kind: "counter",
      chainId: efs.deployment.chainId,
      counter: COUNTER,
      gate: TEST_GATE,
      scope,
    },
  });
  async function voted(p: OpenedPoll, who: Address, choice: number) {
    await allow(p.poll.count.scope, who);
    const r = await vote(p, who, choice);
    if (r.status !== "PLANNED" || r.sent.status !== "COMMITTED")
      throw new Error(`vote: ${r.status}`);
    return r;
  }
  beforeAll(async () => {
    for (const v of [T1, T2, T3, T4]) {
      await rpc("anvil_impersonateAccount", [v]);
      await rpc("anvil_setBalance", [v, "0x56bc75e2d63100000"]);
    }
    w2 = await writerOf(curator2);
  });

  it("a Yes/No poll opens with no target to resolve, and its winner has none", async () => {
    const scope = scopeOf("yes-no");
    const poll = pollOf("Ship it?", [{ label: "Yes" }, { label: "No" }], scope);
    const bytes = encodePoll(poll);
    expect(new TextDecoder().decode(bytes)).toContain('"choices":[{"label":"Yes"},{"label":"No"}]');
    const p = await opened(w2, poll, "yes-no.json");
    expect(p.poll.choices).toEqual([{ label: "Yes" }, { label: "No" }]);
    const r = await voted(p, T1, 1);
    expect(r.review.text).toBe('Vote "No"');
    expect(r.review.choice).toEqual({ index: 1, label: "No" });
    const res = await pollResult(efs, p);
    if (res.status !== "PRESENT") throw new Error(res.status);
    expect(res).toMatchObject({ counts: [0n, 1n], total: 1n });
    expect(res.winner).toEqual({ index: 1, label: "No", decidedBy: "votes" });
  });

  it("a mixed poll where the file choice wins: the winner carries its target", async () => {
    const dawn = choices[0] as { label: string; target: RecordId };
    const p = await opened(
      w2,
      pollOf("Background?", [dawn, { label: "Leave the folder as it is" }], scopeOf("mixed-file")),
      "mixed-file.json",
    );
    expect(p.poll.choices[0]).toEqual(dawn);
    const r = await voted(p, T2, 0);
    expect(r.review.choice).toEqual({ index: 0, label: dawn.label, target: dawn.target });
    expect(await pollResult(efs, p)).toMatchObject({
      status: "PRESENT",
      counts: [1n, 0n],
      winner: { index: 0, label: dawn.label, target: dawn.target, decidedBy: "votes" },
    });
  });

  it("a mixed poll where the text choice wins: no target, and the result names the choice", async () => {
    const dawn = choices[0] as { label: string; target: RecordId };
    const p = await opened(
      w2,
      pollOf("Background?", [dawn, { label: "Leave the folder as it is" }], scopeOf("mixed-text")),
      "mixed-text.json",
    );
    await voted(p, T3, 1);
    await voted(p, T4, 1);
    const res = await pollResult(efs, p);
    if (res.status !== "PRESENT") throw new Error(res.status);
    expect(res.counts).toEqual([0n, 2n]);
    expect(res.winner).toEqual({
      index: 1,
      label: "Leave the folder as it is",
      decidedBy: "votes",
    });
  });
});

describe("efs-poll/2: a poll deciding a setting opens, counts and votes as /1 does", () => {
  // PM 2026-12-12: the key is /1's (keccak256 of the file's exact bytes); the file's head holds c. A file whose
  // readable fields disagree with its head is not a poll: openPoll answers INVALID and nobody is shown it to vote on.
  const curator4 = acct(970);
  const A1 = acct(971).address.toLowerCase() as Address;
  let w4: Writer;
  let poll2: PollFile2;
  beforeAll(async () => {
    await rpc("anvil_impersonateAccount", [A1]);
    await rpc("anvil_setBalance", [A1, "0x56bc75e2d63100000"]);
    w4 = await writerOf(curator4);
    poll2 = {
      format: "efs-poll/2",
      question: "Which view should this folder show?",
      choices: [
        { label: "Grid", value: { kind: "text", text: "grid" } },
        { label: "List", value: { kind: "text", text: "list" } },
      ],
      count: {
        kind: "counter",
        chainId: efs.deployment.chainId,
        counter: COUNTER,
        gate: TEST_GATE,
        scope: keccak256(toHex(`poll2-${runTag}`)),
      },
      effect: {
        realm: efs.deployment.realmId as Hex,
        subject: { kind: "folder", id: keccak256(toHex(`folder-${runTag}`)) },
        key: keccak256(toHex("view")),
        valueKind: "record",
        scope: "here-and-below",
        rule: { name: "most-votes", version: 1 },
        round: newPollRound(),
      },
    };
  });

  it("opens with the bytes' hash as its subject, the counter agrees on the id, and a vote counts", async () => {
    const p = await opened(w4, poll2, "poll2.json");
    expect(p.poll).toEqual(poll2);
    expect(p.subject).toBe(keccak256(encodePoll(poll2, types)));
    const id = (await rpc("eth_call", [
      {
        to: COUNTER,
        data: encodeFunctionData({
          abi: [{ ...gatedPollAbi[2], name: "pollId", outputs: [{ name: "", type: "bytes32" }] }],
          functionName: "pollId",
          args: [
            {
              author: p.author,
              gate: TEST_GATE,
              scope: poll2.count.scope,
              choices: 2,
              subject: p.subject,
            },
          ],
        } as never),
      },
      "latest",
    ])) as Hex;
    expect(id).toBe(p.pollId);
    expect(p.author).toBe(w4.principal.toLowerCase());
    await allow(poll2.count.scope, A1);
    const r = await vote(p, A1, 1);
    if (r.status !== "PLANNED" || r.sent.status !== "COMMITTED") throw new Error(r.status);
    expect(r.review.choice).toEqual({
      index: 1,
      label: "List",
      value: { kind: "text", text: "list" },
    });
    const res = await pollResult(efs, p);
    if (res.status !== "PRESENT") throw new Error(res.status);
    expect(res).toMatchObject({ counts: [0n, 1n], total: 1n });
    // a /2 winner has no `target`: its value is applied through the setting it decides
    expect(res.winner).toEqual({ index: 1, label: "List", decidedBy: "votes" });
  });

  it("identical labels: review the typed consequence on vote, change and retraction", async () => {
    const p = await opened(
      w4,
      {
        ...poll2,
        choices: [
          { label: "Name", value: { kind: "text", text: "day" } },
          { label: "Name", value: { kind: "text", text: "night" } },
        ],
      },
      "identical.json",
    );
    await allow(poll2.count.scope, A1);
    const day = { index: 0, label: "Name", value: { kind: "text", text: "day" } };
    const night = { index: 1, label: "Name", value: { kind: "text", text: "night" } };
    const copy = structuredClone(p);
    if (copy.poll.format !== "efs-poll/2" || !copy.poll.choices[0])
      throw new Error(copy.poll.format);
    const options = { tipCeiling: 0n };
    const voting = planVote(efs, { account: A1, poll: copy, choice: 0 }, options);
    copy.poll.choices[0].value = { kind: "text", text: "night" };
    copy.poll.question = "Changed";
    copy.gate.label = "CUSTOM";
    copy.pollId = keccak256(toHex("different tally"));
    options.tipCeiling = 1_000_000_000n;
    const planned = await voting;
    if (planned.status !== "PLANNED") throw new Error(planned.status);
    expect.soft(planned.review).toMatchObject({
      question: poll2.question,
      choice: day,
      text: expect.stringContaining("day"),
      pollId: p.pollId,
      gate: { label: "TEST" },
      fee: { maxPriorityFeePerGas: 0n },
    });
    expect
      .soft(planned.plan)
      .toMatchObject({ to: COUNTER, pollId: p.pollId, maxPriorityFeePerGas: 0n });
    expect(decodeFunctionData({ abi: gatedPollAbi, data: planned.plan.data })).toMatchObject({
      functionName: "vote",
      args: [{ subject: p.subject, author: p.author, gate: getAddress(TEST_GATE) }, 0],
    });
    const first = await vote(p, A1, 0);
    if (first.status !== "PLANNED" || first.sent.status !== "COMMITTED")
      throw new Error(first.status);
    expect(first.review.choice).toEqual(day);
    expect(first.review.text).toContain("day");
    const changing = structuredClone(p);
    if (changing.poll.format !== "efs-poll/2" || !changing.poll.choices[0])
      throw new Error(changing.poll.format);
    const next = planVote(efs, { account: A1, poll: changing, choice: 1 });
    const undo = planRetract(efs, { account: A1, poll: changing });
    changing.poll.choices[0].value = { kind: "text", text: "moved" };
    const change = await next;
    if (change.status !== "PLANNED") throw new Error(change.status);
    const v = changing.poll.choices[1]?.value;
    if (v?.kind !== "text") throw new Error("missing text");
    v.text = "late";
    changing.gate.address = V2;
    expect
      .soft(change.review)
      .toMatchObject({ choice: night, previous: day, gate: { address: TEST_GATE } });
    expect.soft(change.review.text).toMatch(/day.*night/);
    const back = await undo;
    if (back.status !== "PLANNED") throw new Error(back.status);
    expect.soft(back.review.previous).toEqual(day);
    expect.soft(back.review.text).toContain("day");
  });

  it("estimates the originally selected counter even if the form changes meanwhile", async () => {
    const p = structuredClone(
      await opened(
        w4,
        { ...poll2, effect: { ...poll2.effect, round: newPollRound() } },
        "fixed-counter.json",
      ),
    );
    await allow(poll2.count.scope, A1);
    if (p.poll.count.kind !== "counter") throw new Error(p.poll.count.kind);
    const voting = planVote(efs, { account: A1, poll: p, choice: 0 });
    p.poll.count.counter = V3;
    expect(await voting).toMatchObject({
      status: "PLANNED",
      plan: { to: COUNTER },
      review: { counter: COUNTER },
    });
  });

  it("refuses an already edited /2 ballot or tally id before planning a vote or retract", async () => {
    const p = await opened(w4, poll2, "edited.json");
    const edited = structuredClone(p);
    if (edited.poll.format !== "efs-poll/2" || !edited.poll.choices[0])
      throw new Error(edited.poll.format);
    edited.poll.choices[0].value = { kind: "text", text: "forged" };
    for (const changed of [
      edited,
      { ...p, file: { ...p.file, sha256: keccak256(toHex("different file")) } },
      { ...p, pollId: keccak256(toHex("different tally")) },
    ]) {
      await expect(planVote(efs, { account: A1, poll: changed, choice: 0 })).rejects.toMatchObject({
        code: "MISUSE",
      });
      await expect(planRetract(efs, { account: A1, poll: changed })).rejects.toMatchObject({
        code: "MISUSE",
      });
    }
  });

  it("holds the fee policy from the start of a vote estimate", async () => {
    const p = await opened(
      w4,
      { ...poll2, effect: { ...poll2.effect, round: newPollRound() } },
      "fixed-fee.json",
    );
    await allow(poll2.count.scope, A1);
    const client = createEfs({ rpcs: [fixture.rpcUrl], deployment });
    const chain = client.deployment.chain;
    if (!chain) throw new Error("expected a chain profile");
    const fixed = chain.fixedBaseFee !== undefined;
    const pending = planVote(client, { account: A1, poll: p, choice: 0 });
    // The client's deployment snapshot is frozen: attempt the edit without throwing in strict mode.
    const changed = fixed
      ? Reflect.deleteProperty(chain, "fixedBaseFee")
      : Reflect.set(chain, "fixedBaseFee", 1n);
    expect(changed).toBe(false);
    expect(await pending).toMatchObject({
      status: "PLANNED",
      review: { fee: { fixedFee: fixed } },
    });
  });

  it("the readable fields changed under the old head (values swapped): INVALID, never a poll", async () => {
    const good = new TextDecoder().decode(encodePoll(poll2, types));
    const swapped: PollFile2 = {
      ...poll2,
      choices: [
        { label: "Grid", value: { kind: "text", text: "list" } },
        { label: "List", value: { kind: "text", text: "grid" } },
      ],
    };
    const forged =
      good.slice(0, POLL2_HEAD_LENGTH) +
      new TextDecoder().decode(encodePoll(swapped, types)).slice(POLL2_HEAD_LENGTH);
    const { file } = await published(w4, "poll2-forged.json", new TextEncoder().encode(forged));
    const r = await openPoll(efs, file, { lens: { principals: [w4.principal] } });
    expect(r).toMatchObject({ status: "INVALID", why: expect.stringMatching(/commit/) });
  });

  it("the same fields in another spelling (indented): INVALID, not the canonical encoding", async () => {
    const indented = JSON.stringify(
      JSON.parse(new TextDecoder().decode(encodePoll(poll2, types))),
      null,
      2,
    );
    const { file } = await published(w4, "poll2-indented.json", new TextEncoder().encode(indented));
    const r = await openPoll(efs, file, { lens: { principals: [w4.principal] } });
    expect(r).toMatchObject({ status: "INVALID", why: expect.stringMatching(/canonical/) });
  });
});

describe("the file's size is a poll's only limit (MAX_POLL_BYTES)", () => {
  // PM 2026-12-11: no limit on a question or a label; the writer and the reader refuse at the same number.
  const curator3 = acct(885);
  let w3: Writer;
  const pollOf = (label: string): PollFile => ({
    format: "efs-poll/1",
    question: "The largest poll?",
    choices: [{ label }, { label: "No" }],
    count: {
      kind: "counter",
      chainId: efs.deployment.chainId,
      counter: COUNTER,
      gate: TEST_GATE,
      scope: keccak256(toHex(`max-poll-${runTag}`)),
    },
  });
  /**
   * A poll whose compact JSON is `n` bytes: its first label padded with `pad` (another pad for another file: one
   * writer's journal refuses a part that is byte-identical to one it has not seen final).
   */
  const sized = (n: number, pad: string): PollFile => {
    const len = new TextEncoder().encode(JSON.stringify(pollOf(pad))).length;
    return pollOf(pad.repeat(1 + n - len));
  };
  beforeAll(async () => {
    w3 = await writerOf(curator3);
  });

  it("a poll of exactly MAX_POLL_BYTES encodes, publishes and opens", async () => {
    const max = sized(MAX_POLL_BYTES, "x");
    expect(encodePoll(max).length).toBe(MAX_POLL_BYTES);
    const p = await opened(w3, max, "max-poll.json");
    expect(p.file.size).toBe(BigInt(MAX_POLL_BYTES));
    expect(p.poll).toEqual(max);
  });

  it("one byte more: encodePoll refuses it, and the same bytes published by hand do not open", async () => {
    const over = sized(MAX_POLL_BYTES + 1, "y");
    expect(() => encodePoll(over)).toThrow();
    const bytes = new TextEncoder().encode(JSON.stringify(over));
    expect(bytes.length).toBe(MAX_POLL_BYTES + 1);
    const { file } = await published(w3, "over-poll.json", bytes);
    const r = await openPoll(efs, file, { lens: { principals: [w3.principal] } });
    expect(r).toMatchObject({ status: "INVALID", why: `larger than ${MAX_POLL_BYTES} bytes` });
  });
});
