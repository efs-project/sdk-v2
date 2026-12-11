// SPDX-License-Identifier: MIT
// The testing entry end to end on the fixture chain (PM 2026-12-11): localTestPollCode installed at localTestPoll's
// addresses, a poll behind the test gate published as an ordinary EFS file, then planTestAllow and sendTestAllow let
// an account in, and that account votes. At Humanode's mock (a Biomapper log, not the test gate) the plan is REFUSED
// and the wallet is asked nothing. Accounts 891 and 892 of anvil's public mnemonic; votes and allows go through an
// EIP-1193 wallet the node signs for (anvil_impersonateAccount: no key). Every scope and file name is this run's own.
import { readFileSync } from "node:fs";
import { keccak256, toHex } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { createWriter, memoryJournal } from "../../src/actions/index.ts";
import { createEfs } from "../../src/client.ts";
import type { Address, Hex, RecordId } from "../../src/core/hex.ts";
import { type FileRef, openFile } from "../../src/files/bytes.ts";
import { planCreateFile } from "../../src/files/entries.ts";
import type { ParentRef } from "../../src/files/folders.ts";
import {
  encodePoll,
  localTestPoll,
  openPoll,
  type PollFile,
  planVote,
  pollResult,
  sendVote,
} from "../../src/integrations/biomapper/index.ts";
import {
  localTestPollCode,
  planTestAllow,
  sendTestAllow,
} from "../../src/integrations/biomapper/testing/index.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8"));
const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
const standin = JSON.parse(
  readFileSync(new URL("./biomapper/biomapper-standin.json", import.meta.url), "utf8"),
);
const MNEMONIC = "test test test test test test test test test test test junk";
const acct = (i: number) => mnemonicToAccount(MNEMONIC, { addressIndex: i });
const curator = acct(891);
const VOTER = acct(892).address.toLowerCase() as Address;
const local = localTestPoll();
const code = localTestPollCode();
const runTag = `polltesting-${Date.now().toString(36)}-${process.pid}`;
const MOCK = `0x${keccak256(toHex(`${runTag}-mock`)).slice(-40)}` as Address;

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

/** An EIP-1193 wallet for `account`, signed by the node; records what it is asked to send. */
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

beforeAll(async () => {
  await rpc("anvil_setCode", [local.gate, code.gateRuntime]);
  await rpc("anvil_setCode", [local.counter, code.counterRuntime]);
  await rpc("anvil_setCode", [MOCK, standin.runtime.biomapperLog]);
  await rpc("anvil_impersonateAccount", [VOTER]);
  await rpc("anvil_setBalance", [VOTER, "0x56bc75e2d63100000"]);
  await rpc("anvil_setBalance", [curator.address, "0x56bc75e2d63100000"]);
  w = await createWriter(efs, {
    authorizer: { kind: "local", profile: "direct", account: curator },
    journal: memoryJournal(),
  });
});

describe("planTestAllow on the fixture chain", () => {
  it("allow, then the account votes", async () => {
    const scope = keccak256(toHex(`${runTag}-scope`)) as Hex;
    const a = await published("a.txt", new TextEncoder().encode(`${runTag} a`));
    const b = await published("b.txt", new TextEncoder().encode(`${runTag} b`));
    const poll: PollFile = {
      format: "efs-poll/1",
      question: "Rehearsal: which one?",
      choices: [
        { label: "A", target: a.revision },
        { label: "B", target: b.revision },
      ],
      count: {
        kind: "counter",
        chainId: efs.deployment.chainId,
        counter: local.counter,
        gate: local.gate,
        scope,
      },
    };
    const { file } = await published("poll.json", encodePoll(poll));
    const opened = await openPoll(efs, file, { lens: { principals: [w.principal] } });
    if (opened.status !== "PRESENT") throw new Error(opened.status);
    const p = opened.poll;
    expect(p.gate.label).toBe("TEST");
    expect((await planVote(efs, { account: VOTER, poll: p, choice: 1 })).status).toBe(
      "NOT_ELIGIBLE",
    );

    const plan = await planTestAllow(efs, { gate: local.gate, scope, account: VOTER });
    if (plan.status !== "PLANNED") throw new Error(plan.status);
    expect(plan.review.text).toMatch(/anyone can allow anyone/);
    expect(plan.review.gas.limit).toBeGreaterThanOrEqual(plan.review.gas.estimate);
    const sent = await sendTestAllow(efs, wallet(VOTER), plan.plan, { pollMs: 20 });
    expect(sent.status).toBe("COMMITTED");
    // allowed already: nothing more to send
    expect((await planTestAllow(efs, { gate: local.gate, scope, account: VOTER })).status).toBe(
      "UNCHANGED",
    );

    const vote = await planVote(efs, { account: VOTER, poll: p, choice: 1 });
    if (vote.status !== "PLANNED") throw new Error(vote.status);
    expect((await sendVote(efs, wallet(VOTER), vote.plan, { pollMs: 20 })).status).toBe(
      "COMMITTED",
    );
    expect(await pollResult(efs, p, { voter: VOTER })).toMatchObject({
      status: "PRESENT",
      counts: [0n, 1n],
      voter: { vote: { voted: true, choice: 1 }, eligibility: "ELIGIBLE" },
    });
  });

  it("refused at Humanode's mock (not the test gate's code): nothing estimated, the wallet asked nothing", async () => {
    const scope = keccak256(toHex(`${runTag}-refused`)) as Hex;
    const plan = await planTestAllow(efs, { gate: MOCK, scope, account: VOTER });
    expect(plan).toMatchObject({
      status: "REFUSED",
      gate: MOCK,
      codehash: keccak256(standin.runtime.biomapperLog),
      expected: local.gateCodehash,
    });
  });
});
