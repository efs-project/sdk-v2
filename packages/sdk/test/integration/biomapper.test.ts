// SPDX-License-Identifier: MIT
// The Biomapper check end to end (PM 2026-12-08) on the fixture chain, with Humanode's own mock (MIT) placed at the
// real Testnet 5 addresses, as contracts-v2's stand-in does (integrations/biomapper/standin at 03291c1; its JSON is
// vendored beside this file, byte for byte). Transactions go out through an impersonated throwaway address that exists
// only on this local chain: no key. Only this file touches those two addresses, and its tests run in order.
import { readFileSync } from "node:fs";
import { keccak256 } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { createWriter, memoryJournal } from "../../src/actions/index.ts";
import { createEfs } from "../../src/client.ts";
import type { Address, Hex, PrincipalId, RecordId } from "../../src/core/hex.ts";
import { type FileRef, openFile } from "../../src/files/bytes.ts";
import { planCreateFile } from "../../src/files/entries.ts";
import type { ParentRef } from "../../src/files/folders.ts";
import {
  currentGeneration,
  encodePoll,
  isUniqueHuman,
  openPoll,
  type PollFile,
  pollIdOf,
  scopeOfGeneration,
} from "../../src/integrations/biomapper/index.ts";
import { decideLabel } from "../../src/integrations/biomapper/label.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8"));
const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
const standin = JSON.parse(
  readFileSync(new URL("./biomapper/biomapper-standin.json", import.meta.url), "utf8"),
) as {
  chain: { biomapper: Address; biomapperLog: Address };
  control: { selectors: { biomap: Hex; initGeneration: Hex } };
  runtime: { biomapper: Hex; biomapperLog: Hex };
};
const BIOMAPPER = standin.chain.biomapper.toLowerCase() as Address;
const LOG = standin.chain.biomapperLog.toLowerCase() as Address;
const SENDER = "0x00000000000000000000000000000000b10a1fee"; // impersonated, local only
const ALICE = "0x000000000000000000000000000000000000a11c" as Address;
const BOB = "0x0000000000000000000000000000000000000b0b" as Address;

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
async function send(data: string): Promise<bigint> {
  const hash = await rpc("eth_sendTransaction", [
    { from: SENDER, to: BIOMAPPER, data, gas: "0x7a120" },
  ]);
  for (let i = 0; i < 100; i++) {
    const r = (await rpc("eth_getTransactionReceipt", [hash])) as {
      status: string;
      blockNumber: string;
    } | null;
    if (r) {
      if (r.status !== "0x1") throw new Error(`reverted: ${data.slice(0, 10)}`);
      return BigInt(r.blockNumber);
    }
    await new Promise((res) => setTimeout(res, 50));
  }
  throw new Error("no receipt");
}
const newGeneration = () => send(standin.control.selectors.initGeneration);
const biomap = (a: Address) => send(standin.control.selectors.biomap + word(a) + word(a));

beforeAll(async () => {
  await rpc("anvil_setCode", [BIOMAPPER, standin.runtime.biomapper]);
  await rpc("anvil_setCode", [LOG, standin.runtime.biomapperLog]);
  await rpc("anvil_impersonateAccount", [SENDER]);
  await rpc("anvil_setBalance", [SENDER, "0x56bc75e2d63100000"]);
});

describe("the Biomapper check on a chain (Humanode's mock at Testnet 5's addresses)", () => {
  it("biomapped in this generation: UNIQUE with its block; before that, and for anyone else, NOT_UNIQUE", async () => {
    await newGeneration();
    const g = await currentGeneration(efs, { log: LOG });
    if (g.status !== "PRESENT") throw new Error(g.status);
    const gen = g.generation;
    expect((await isUniqueHuman(efs, ALICE, gen, { log: LOG })).status).toBe("NOT_UNIQUE");
    const before = await efs.at("latest");
    if (before.status !== "VERIFIED") throw new Error(before.status);
    const at = await biomap(ALICE);
    expect(await isUniqueHuman(efs, ALICE, gen, { log: LOG })).toMatchObject({
      status: "UNIQUE",
      account: ALICE,
      generation: gen,
      biomappedAt: at,
      log: LOG,
    });
    expect((await isUniqueHuman(efs, BOB, gen, { log: LOG })).status).toBe("NOT_UNIQUE");
    // at a stated basis: the answer as of that block, before the biomapping
    expect((await isUniqueHuman(efs, ALICE, gen, { log: LOG, basis: before.basis })).status).toBe(
      "NOT_UNIQUE",
    );
  });

  it("a new generation voids every mapping in it, and the old one still answers as it was", async () => {
    const old = await currentGeneration(efs, { log: LOG });
    if (old.status !== "PRESENT") throw new Error(old.status);
    await newGeneration();
    const now = await currentGeneration(efs, { log: LOG });
    if (now.status !== "PRESENT") throw new Error(now.status);
    expect(now.generation).toBeGreaterThan(old.generation);
    expect((await isUniqueHuman(efs, ALICE, now.generation, { log: LOG })).status).toBe(
      "NOT_UNIQUE",
    );
    expect((await isUniqueHuman(efs, ALICE, old.generation, { log: LOG })).status).toBe("UNIQUE");
  });

  it("an address with no contract is UNKNOWN, never NOT_UNIQUE", async () => {
    const r = await isUniqueHuman(efs, ALICE, 1n, {
      log: "0x000000000000000000000000000000000000dead",
    });
    expect(r.status).toBe("UNKNOWN");
  });

  it("the stand-in, as if this node were Testnet 5: the mock at the real address and anvil each lose the badge", async () => {
    const code = (await rpc("eth_getCode", [LOG, "latest"])) as Hex;
    const client = (await rpc("web3_clientVersion")) as string;
    expect(client).toMatch(/anvil/i);
    const gen = (await currentGeneration(efs, { log: LOG })) as { generation: bigint };
    const facts = {
      chainId: 14853,
      scope: scopeOfGeneration(gen.generation),
      gate: { address: LOG, codehash: keccak256(code) },
      client,
      generation: { head: gen.generation, nextPtr: 0n },
    };
    expect(decideLabel(facts)).toEqual({ label: "CUSTOM", kind: "biomapper-log" });
    // even on a node that did not say anvil, the mock's code is not the pinned proxy's
    expect(decideLabel({ ...facts, client: "Humanode/v0.1.0" }).label).toBe("CUSTOM");
  });
});

// Polls published as ordinary files: a curator (account 150 of anvil's public mnemonic) and an impostor (151).
const MNEMONIC = "test test test test test test test test test test test junk";
const curator = mnemonicToAccount(MNEMONIC, { addressIndex: 150 });
const impostor = mnemonicToAccount(MNEMONIC, { addressIndex: 151 });
type Writer = Awaited<ReturnType<typeof createWriter>>;
const runTag = Date.now().toString(36);

async function writerOf(account: typeof curator): Promise<Writer> {
  await rpc("anvil_setBalance", [account.address, "0x56bc75e2d63100000"]);
  return createWriter(efs, {
    authorizer: { kind: "local", profile: "direct", account },
    journal: memoryJournal(),
  });
}
/** A new file in the writer's home, and its revision. */
async function published(w: Writer, name: string, content: Uint8Array) {
  const made = await planCreateFile(efs, w, {
    folder: { kind: "home", address: w.account as Address } as ParentRef,
    name: `${runTag}-${name}`,
    content,
    lens: { principals: [w.principal] },
  });
  if (made.status !== "PLANNED") throw new Error(made.status);
  const run = await w.runSequence(made.parts);
  if (run.state !== "COMPLETE") throw new Error(run.state);
  const file = made.review.file as FileRef;
  const o = await openFile(efs, file, { lens: { principals: [w.principal] } });
  if (o.status !== "PRESENT") throw new Error(o.status);
  return { file, revision: o.file.revision as RecordId };
}

describe("openPoll: the key is recomputed from the file's bytes and its publisher", () => {
  let wc: Writer;
  let wi: Writer;
  let poll: PollFile;
  beforeAll(async () => {
    wc = await writerOf(curator);
    wi = await writerOf(impostor);
    const dawn = await published(wc, "dawn.txt", new TextEncoder().encode("dawn"));
    const dusk = await published(wc, "dusk.txt", new TextEncoder().encode("dusk"));
    const g = await currentGeneration(efs, { log: LOG });
    if (g.status !== "PRESENT") throw new Error(g.status);
    poll = {
      format: "efs-poll/1",
      question: "Which background should this folder show?",
      choices: [
        { label: "Dawn", target: dawn.revision },
        { label: "Dusk", target: dusk.revision },
      ],
      // a tags poll may name the BiomapperLog itself as its gate (a counter poll needs a gate contract)
      count: {
        kind: "tags",
        chainId: efs.deployment.chainId,
        gate: LOG,
        scope: scopeOfGeneration(g.generation),
      },
    };
  });

  it("PRESENT: author is the revision's publisher, subject the bytes, pollId from both; the mock gate is CUSTOM", async () => {
    const bytes = encodePoll(poll);
    const { file } = await published(wc, "poll.json", bytes);
    const r = await openPoll(efs, file, { lens: { principals: [wc.principal] } });
    if (r.status !== "PRESENT") throw new Error(`${r.status} ${"why" in r ? r.why : ""}`);
    const subject = keccak256(bytes);
    expect(r.poll.author).toBe(wc.principal);
    expect(r.poll.subject).toBe(subject);
    expect(r.poll.poll).toEqual(poll);
    expect(r.poll.pollId).toBe(
      pollIdOf({
        author: wc.principal as PrincipalId,
        gate: LOG,
        scope: poll.count.scope,
        choices: 2,
        subject,
      }),
    );
    expect(r.poll.gate).toMatchObject({ address: LOG, label: "CUSTOM", kind: "biomapper-log" });
  });

  it("the same bytes published by someone else are another poll: another key, never the curator's tally", async () => {
    const bytes = encodePoll(poll);
    const mine = await published(wc, "poll-b.json", bytes);
    const theirs = await published(wi, "poll-b.json", bytes);
    const a = await openPoll(efs, mine.file, { lens: { principals: [wc.principal] } });
    const b = await openPoll(efs, theirs.file, { lens: { principals: [wi.principal] } });
    if (a.status !== "PRESENT" || b.status !== "PRESENT") throw new Error("open");
    expect(b.poll.subject).toBe(a.poll.subject);
    expect(b.poll.author).toBe(wi.principal);
    expect(b.poll.pollId).not.toBe(a.poll.pollId);
  });

  it("INVALID: not a poll, a choice that is no revision, a gate with no code is CUSTOM", async () => {
    const notPoll = await published(wc, "notes.txt", new TextEncoder().encode("hello"));
    const r1 = await openPoll(efs, notPoll.file, { lens: { principals: [wc.principal] } });
    expect(r1).toMatchObject({ status: "INVALID", why: "not UTF-8 JSON" });
    const ghost = {
      ...poll,
      choices: [poll.choices[0], { label: "Ghost", target: `0x${"7".repeat(64)}` as RecordId }],
    } as PollFile;
    const g = await published(wc, "ghost.json", encodePoll(ghost));
    const r2 = await openPoll(efs, g.file, { lens: { principals: [wc.principal] } });
    expect(r2.status).toBe("INVALID");
    if (r2.status === "INVALID") expect(r2.why).toMatch(/choice 1/);
    // a counter poll whose gate is the log itself: the counter calls eligible(), which a log has not
    const onLog = {
      ...poll,
      count: {
        kind: "counter",
        chainId: poll.count.chainId,
        counter: "0x00000000000000000000000000000000c0ffee00",
        gate: LOG,
        scope: poll.count.scope,
      },
    } as PollFile;
    const l = await published(wc, "on-log.json", encodePoll(onLog));
    const r4 = await openPoll(efs, l.file, { lens: { principals: [wc.principal] } });
    expect(r4.status).toBe("INVALID");
    if (r4.status === "INVALID") expect(r4.why).toMatch(/eligible/);
    const custom = {
      ...poll,
      count: { ...poll.count, gate: "0x000000000000000000000000000000000000dead" },
    } as PollFile;
    const c = await published(wc, "custom.json", encodePoll(custom));
    const r3 = await openPoll(efs, c.file, { lens: { principals: [wc.principal] } });
    if (r3.status !== "PRESENT") throw new Error(r3.status);
    expect(r3.poll.gate).toEqual({
      address: "0x000000000000000000000000000000000000dead",
      codehash: null,
      label: "CUSTOM",
    });
  });

  it("OTHER_CHAIN: a poll counted on another chain is never counted here", async () => {
    const other = { ...poll, count: { ...poll.count, chainId: 14853 } } as PollFile;
    const f = await published(wc, "other.json", encodePoll(other));
    const r = await openPoll(efs, f.file, { lens: { principals: [wc.principal] } });
    expect(r).toMatchObject({ status: "OTHER_CHAIN", chainId: 14853 });
  });
});
