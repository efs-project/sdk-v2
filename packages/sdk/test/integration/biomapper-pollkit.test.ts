// SPDX-License-Identifier: MIT
// The poll-writing helpers on the fixture chain (PM 2026-12-11): pollScopeFor and checkPollContracts against real
// code, placed as the other Biomapper files place it (contracts-v2's TestGate and GatedPoll at localTestPoll's
// addresses, Humanode's mock at Testnet 5's Biomapper addresses). Generations are made through an impersonated
// account (index 890 of anvil's public mnemonic: no key used). Every address this file invents is new to this run.
import { readFileSync } from "node:fs";
import { keccak256, toHex } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { createEfs } from "../../src/client.ts";
import type { Address, Hex } from "../../src/core/hex.ts";
import {
  checkPollContracts,
  currentGeneration,
  localTestPoll,
  pollScopeFor,
  scopeOfGeneration,
} from "../../src/integrations/biomapper/index.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8"));
const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
const json = (name: string) =>
  JSON.parse(readFileSync(new URL(`./biomapper/${name}`, import.meta.url), "utf8"));
const standin = json("biomapper-standin.json");
const art = json("poll-artifacts.json");
const LOG = standin.chain.biomapperLog.toLowerCase() as Address;
const BIOMAPPER = standin.chain.biomapper.toLowerCase() as Address;
const local = localTestPoll();
const SENDER = mnemonicToAccount("test test test test test test test test test test test junk", {
  addressIndex: 890,
}).address.toLowerCase() as Address;
const runTag = `pollkit-${Date.now().toString(36)}-${process.pid}`;
/** An address no one has used: the last 20 bytes of a hash of this run's words. */
const fresh = (what: string) => `0x${keccak256(toHex(`${runTag}-${what}`)).slice(-40)}` as Address;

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
async function newGeneration(): Promise<void> {
  const hash = await rpc("eth_sendTransaction", [
    { from: SENDER, to: BIOMAPPER, data: standin.control.selectors.initGeneration, gas: "0x7a120" },
  ]);
  for (let i = 0; i < 100; i++) {
    const r = (await rpc("eth_getTransactionReceipt", [hash])) as { status: string } | null;
    if (r) {
      if (r.status !== "0x1") throw new Error("initGeneration reverted");
      return;
    }
    await new Promise((res) => setTimeout(res, 50));
  }
  throw new Error("no receipt");
}

beforeAll(async () => {
  await rpc("anvil_setCode", [BIOMAPPER, standin.runtime.biomapper]);
  await rpc("anvil_setCode", [LOG, standin.runtime.biomapperLog]);
  await rpc("anvil_setCode", [local.counter, art.contracts.GatedPoll.runtime]);
  await rpc("anvil_setCode", [local.gate, art.contracts.TestGate.runtime]);
  await rpc("anvil_impersonateAccount", [SENDER]);
  await rpc("anvil_setBalance", [SENDER, "0x56bc75e2d63100000"]);
});

describe("checkPollContracts on the fixture chain", () => {
  it("localTestPoll's test gate and counter: HAS_CODE with the hashes it names, labelled TEST", async () => {
    const r = await checkPollContracts(efs, {
      kind: "counter",
      chainId: efs.deployment.chainId,
      counter: local.counter,
      gate: local.gate,
      scope: keccak256(toHex(runTag)),
    });
    expect(r).toMatchObject({
      status: "PRESENT",
      chainId: efs.deployment.chainId,
      gate: { address: local.gate, status: "HAS_CODE", codehash: local.gateCodehash },
      counter: { address: local.counter, status: "HAS_CODE", codehash: local.counterCodehash },
      label: { label: "TEST", kind: "eligibility" },
    });
  });

  it("an empty address as the counter: NO_CODE, and the label is CUSTOM; as the gate: NO_CODE too", async () => {
    const empty = fresh("empty-counter");
    const r = await checkPollContracts(efs, {
      kind: "counter",
      chainId: efs.deployment.chainId,
      counter: empty,
      gate: local.gate,
      scope: keccak256(toHex(runTag)),
    });
    expect(r).toMatchObject({
      status: "PRESENT",
      gate: { status: "HAS_CODE" },
      counter: { address: empty, status: "NO_CODE" },
      label: { label: "CUSTOM" },
    });
    const g = await checkPollContracts(efs, {
      kind: "tags",
      chainId: efs.deployment.chainId,
      gate: fresh("empty-gate"),
      scope: keccak256(toHex(runTag)),
    });
    expect(g).toMatchObject({ status: "PRESENT", gate: { status: "NO_CODE" } });
    expect(g).not.toHaveProperty("counter");
  });
});

describe("pollScopeFor on the fixture chain", () => {
  it("the test gate: TEST, the default scope (generation 1) or the caller's", async () => {
    expect(await pollScopeFor(efs, local.gate)).toMatchObject({
      status: "PRESENT",
      gateKind: "test",
      codehash: local.gateCodehash,
      scope: scopeOfGeneration(1n),
      from: "test-default",
    });
    const mine = keccak256(toHex(`${runTag}-scope`));
    expect(await pollScopeFor(efs, local.gate, { scope: mine })).toMatchObject({
      gateKind: "test",
      scope: mine,
      from: "given",
    });
  });

  it("Humanode's mock log: its current generation, the one currentGeneration reads", async () => {
    await newGeneration();
    const r = await pollScopeFor(efs, LOG);
    if (r.status !== "PRESENT") throw new Error(r.status);
    const g = await currentGeneration(efs, { log: LOG, basis: r.basis });
    if (g.status !== "PRESENT") throw new Error(g.status);
    expect(r).toMatchObject({
      gateKind: "biomapper",
      log: LOG,
      generation: g.generation,
      scope: scopeOfGeneration(g.generation),
      from: "current-generation",
    });
  });

  it("an empty address: MISUSE without a scope, the caller's scope with one", async () => {
    const empty = fresh("empty-scope-gate");
    await expect(pollScopeFor(efs, empty)).rejects.toMatchObject({ code: "MISUSE" });
    const mine = keccak256(toHex(`${runTag}-custom`));
    expect(await pollScopeFor(efs, empty, { scope: mine })).toMatchObject({
      status: "PRESENT",
      gateKind: "custom",
      codehash: null,
      scope: mine,
      from: "given",
    });
  });

  it("a mock log with no generation yet: ABSENT_PROVEN", async () => {
    const bare = fresh("bare-log");
    await rpc("anvil_setCode", [bare, standin.runtime.biomapperLog]);
    expect(await pollScopeFor(efs, bare as Hex)).toMatchObject({
      status: "ABSENT_PROVEN",
      gateKind: "biomapper",
      log: bare,
    });
  });
});
