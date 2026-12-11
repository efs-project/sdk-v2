// SPDX-License-Identifier: MIT
// Helpers for a page that writes a poll (PM 2026-12-11): the scope a gate takes, the codes at the addresses a poll
// would name (before it is published), and where a local chain's test poll contracts sit. No chain here: a fake endpoint answers by method and selector. The same helpers run on the fixture chain in
// test/integration/biomapper-pollkit.test.ts.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { encodeAbiParameters, keccak256 } from "viem";
import { describe, expect, it } from "vitest";
import type { Basis } from "../src/chain/pool.ts";
import { createEfs } from "../src/client.ts";
import type { Address, Hex } from "../src/core/hex.ts";
import {
  checkPollContracts,
  createCountReader,
  KNOWN_COUNTERS,
  KNOWN_GATES,
  localTestPoll,
  type PollCount,
  pollScopeFor,
  scopeOfGeneration,
} from "../src/integrations/biomapper/index.ts";
import { held } from "./held.ts";

const art = JSON.parse(
  readFileSync(join(import.meta.dirname, "integration/biomapper/poll-artifacts.json"), "utf8"),
);
const standin = JSON.parse(
  readFileSync(join(import.meta.dirname, "integration/biomapper/biomapper-standin.json"), "utf8"),
);
const lowerOf = (s: string) => s.toLowerCase() as Address;
const TEST_GATE = lowerOf(art.contracts.TestGate.address);
const COUNTER = lowerOf(art.contracts.GatedPoll.address);
const T5 = 14853;
const T5_LOG = "0x3f2b3e471b207475519989369d5e4f2cabd0a39f" as Address;
const T5_GATE = lowerOf(art.contracts.BiomapperGate.byChain["14853"].address);
const MOCK_LOG = "0x00000000000000000000000000000000000106ab" as Address;
const ELSEWHERE_GATE = "0x00000000000000000000000000000000007e57ed" as Address;
const NOBODY = "0x00000000000000000000000000000000000c0de0" as Address;
const STRANGE = "0x0000000000000000000000000000000000057a9e" as Address;
const GEN = 16_613_195n;
const word = (n: bigint) => `0x${n.toString(16).padStart(64, "0")}`;
const basisOn = (chainId: number): Basis => ({
  chainId,
  blockNumber: 17_000_000n,
  blockHash: `0x${"b".repeat(64)}`,
  executionSet: "0x",
  endpoint: "fake",
});

type Fault = "none" | "code" | "head" | "unmapped";
/**
 * A fake endpoint on `chainId`: codes by address (the test gate at two addresses, Humanode's mock log, Testnet 5's
 * Biomapper gate in front of the mock at Testnet 5's log address, GatedPoll, some other code), generationsHead at the
 * logs. Records every request's method and block.
 */
function endpoint(o: { chainId?: number; fault?: Fault; head?: bigint } = {}) {
  const chainId = o.chainId ?? 31337;
  const deployment = {
    ...JSON.parse(
      readFileSync(join(import.meta.dirname, "../fixtures/rpc/deployment.json"), "utf8"),
    ),
    chainId,
  };
  const seen: { method: string; block?: unknown }[] = [];
  const codes: Record<string, Hex> = {
    [TEST_GATE]: art.contracts.TestGate.runtime,
    [ELSEWHERE_GATE]: art.contracts.TestGate.runtime,
    [MOCK_LOG]: standin.runtime.biomapperLog,
    [T5_LOG]: standin.runtime.biomapperLog,
    [T5_GATE]: art.contracts.BiomapperGate.byChain["14853"].runtime,
    [COUNTER]: art.contracts.GatedPoll.runtime,
    [STRANGE]: "0x6000",
  };
  const answer = (m: { id: number; method: string; params: unknown[] }) => {
    const ok = (result: unknown) => ({ jsonrpc: "2.0", id: m.id, result });
    const no = { jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "unavailable" } };
    if (m.method === "eth_chainId") return ok(`0x${chainId.toString(16)}`);
    // the pin guard: the latest block below at 0x10, a test's basis at its own number
    // "unmapped": Frontier at a block hash it cannot map: getBlockByHash null, eth_getCode "0x" with no error
    if (m.method === "eth_getBlockByHash")
      return o.fault === "unmapped"
        ? ok(null)
        : ok(held(m.params, m.params[0] === `0x${"c".repeat(64)}` ? 0x10 : 17_000_000));
    seen.push({ method: m.method, block: m.params?.[m.method === "eth_call" ? 1 : 1] });
    if (m.method === "web3_clientVersion") return ok("anvil/v1.4.3");
    if (m.method === "eth_getBlockByNumber")
      return ok({ number: "0x10", hash: `0x${"c".repeat(64)}`, timestamp: "0x1" });
    if (m.method === "eth_getCode") {
      if (o.fault === "code") return no;
      if (o.fault === "unmapped") return ok("0x");
      return ok(codes[(m.params[0] as string).toLowerCase()] ?? "0x");
    }
    if (m.method === "eth_call") {
      const [call] = m.params as [{ to: string; data: string }];
      const to = call.to.toLowerCase();
      if (to !== MOCK_LOG && to !== T5_LOG) return ok("0x");
      const sel = call.data.slice(0, 10);
      if (sel === "0x14c78bba") return o.fault === "head" ? no : ok(word(o.head ?? GEN));
      if (sel === "0x87edc579")
        return ok(
          encodeAbiParameters(
            [{ type: "bytes32" }, { type: "uint256" }, { type: "uint256" }],
            [`0x${"0".repeat(64)}`, 0n, 0n],
          ),
        );
    }
    return no;
  };
  const fetch = async (_url: string, init: { body?: string }) => {
    const body = JSON.parse(init.body ?? "null");
    const out = Array.isArray(body) ? body.map(answer) : answer(body);
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      text: async () => JSON.stringify(out),
      json: async () => out,
      arrayBuffer: async () => new TextEncoder().encode(JSON.stringify(out)).buffer,
    };
  };
  return {
    efs: createEfs({ rpcs: ["http://127.0.0.1:9/"], deployment, fetch: fetch as never }),
    fetch,
    seen,
    basis: basisOn(chainId),
  };
}

describe("localTestPoll: where a local chain's test gate and counter sit (no reads)", () => {
  it("the vendored artifact's TestGate and GatedPoll addresses and code hashes", () => {
    const t = localTestPoll();
    expect(t).toEqual({
      gate: TEST_GATE,
      counter: COUNTER,
      gateCodehash: art.contracts.TestGate.runtimeCodeHash.toLowerCase(),
      counterCodehash: art.contracts.GatedPoll.runtimeCodeHash.toLowerCase(),
    });
    // the hashes are the runtimes', and the ones the label lists match (TEST by code hash; GatedPoll's pin)
    expect(keccak256(art.contracts.TestGate.runtime)).toBe(t.gateCodehash);
    expect(keccak256(art.contracts.GatedPoll.runtime)).toBe(t.counterCodehash);
    expect(KNOWN_GATES.some((g) => g.label === "TEST" && g.codehash === t.gateCodehash)).toBe(true);
    expect(KNOWN_COUNTERS.every((c) => c.codehash === t.counterCodehash)).toBe(true);
  });
  it("a fresh frozen object each call: a caller cannot move the next caller's addresses", () => {
    const a = localTestPoll();
    expect(Object.isFrozen(a)).toBe(true);
    expect(localTestPoll()).not.toBe(a);
    expect(localTestPoll()).toEqual(a);
  });
});

describe("pollScopeFor: the scope a poll behind this gate takes", () => {
  it("the test gate (by its code, at any address): scopeOfGeneration(1n), or the caller's scope", async () => {
    const { efs, basis, seen } = endpoint();
    for (const gate of [TEST_GATE, ELSEWHERE_GATE]) {
      expect(await pollScopeFor(efs, gate, { basis })).toMatchObject({
        kind: "biomapper.pollScope",
        status: "PRESENT",
        chainId: 31337,
        gate,
        codehash: art.contracts.TestGate.runtimeCodeHash.toLowerCase(),
        gateKind: "test",
        scope: scopeOfGeneration(1n),
        from: "test-default",
        basis,
      });
    }
    const mine = keccak256("0x1234");
    expect(await pollScopeFor(efs, TEST_GATE, { basis, scope: mine })).toMatchObject({
      status: "PRESENT",
      gateKind: "test",
      scope: mine,
      from: "given",
    });
    // every read at the basis, pinned by its hash
    expect(seen.filter((s) => s.method === "eth_getCode").map((s) => s.block)).toContainEqual({
      blockHash: basis.blockHash,
      requireCanonical: true,
    });
  });

  it("a BiomapperLog (Humanode's mock, by code): its current generation; a given scope is not used", async () => {
    const { efs, basis } = endpoint();
    const want = {
      kind: "biomapper.pollScope",
      status: "PRESENT",
      gate: MOCK_LOG,
      gateKind: "biomapper",
      scope: scopeOfGeneration(GEN),
      from: "current-generation",
      generation: GEN,
      log: MOCK_LOG,
      basis,
    };
    expect(await pollScopeFor(efs, MOCK_LOG, { basis })).toMatchObject(want);
    expect(await pollScopeFor(efs, MOCK_LOG, { basis, scope: keccak256("0x12") })).toMatchObject(
      want,
    );
  });

  it("a Biomapper gate on its listed chain: the generation of the log its code names", async () => {
    const { efs, basis } = endpoint({ chainId: T5 });
    expect(await pollScopeFor(efs, T5_GATE, { basis })).toMatchObject({
      status: "PRESENT",
      chainId: T5,
      gate: T5_GATE,
      gateKind: "biomapper",
      log: T5_LOG,
      generation: GEN,
      scope: scopeOfGeneration(GEN),
    });
  });

  it("a log with no generation yet: ABSENT_PROVEN (no scope to give)", async () => {
    const { efs, basis } = endpoint({ head: 0n });
    expect(await pollScopeFor(efs, MOCK_LOG, { basis })).toMatchObject({
      status: "ABSENT_PROVEN",
      gateKind: "biomapper",
      log: MOCK_LOG,
      basis,
    });
  });

  it("no code, or code this SDK does not know: MISUSE without a scope, the caller's scope with one", async () => {
    const { efs, basis } = endpoint();
    for (const gate of [NOBODY, STRANGE]) {
      await expect(pollScopeFor(efs, gate, { basis })).rejects.toMatchObject({ code: "MISUSE" });
      const s = keccak256("0x99");
      expect(await pollScopeFor(efs, gate, { basis, scope: s })).toMatchObject({
        status: "PRESENT",
        gateKind: "custom",
        codehash: gate === NOBODY ? null : keccak256("0x6000"),
        scope: s,
        from: "given",
      });
    }
    // a listed chain's Biomapper gate code at another chain is not recognised (as the label does not): custom
    await expect(pollScopeFor(efs, T5_GATE, { basis })).rejects.toMatchObject({ code: "MISUSE" });
  });

  it("Frontier at a block it does not hold (eth_getCode 0x, getBlockByHash null): UNKNOWN PIN_NOT_HELD, never no code", async () => {
    const { efs, basis } = endpoint({ fault: "unmapped" });
    for (const gate of [MOCK_LOG, NOBODY]) {
      const r = await pollScopeFor(efs, gate, { basis, scope: keccak256("0x99") });
      expect(r, gate).toMatchObject({ status: "UNKNOWN", reason: { code: "PIN_NOT_HELD" } });
    }
  });

  it("a read that fails is UNKNOWN with its reason", async () => {
    for (const fault of ["code", "head"] as const) {
      const { efs, basis } = endpoint({ fault });
      const r = await pollScopeFor(efs, MOCK_LOG, { basis });
      expect(r.status, fault).toBe("UNKNOWN");
      if (r.status === "UNKNOWN") expect(r.reason.code, fault).toMatch(/^RPC_/);
    }
  });

  it("bad input is MISUSE before anything is read", async () => {
    const { efs, basis, seen } = endpoint();
    await expect(pollScopeFor(efs, "0x12" as Address, { basis })).rejects.toMatchObject({
      code: "MISUSE",
    });
    await expect(
      pollScopeFor(efs, TEST_GATE, { basis, scope: "0x12" as Hex }),
    ).rejects.toMatchObject({ code: "MISUSE" });
    await expect(pollScopeFor(efs, TEST_GATE, { basis: basisOn(5) })).rejects.toMatchObject({
      code: "MISUSE",
    });
    const own = createCountReader({ chainId: 31337, rpcs: ["http://127.0.0.1:9/"] });
    await expect(pollScopeFor(efs, TEST_GATE, { count: own })).rejects.toMatchObject({
      code: "MISUSE",
    });
    expect(seen).toEqual([]);
  });

  it("with a count reader, the reader's chain is read", async () => {
    const files = endpoint();
    const count = endpoint({ chainId: T5 });
    const reader = createCountReader({
      chainId: T5,
      rpcs: ["http://127.0.0.1:9/"],
      fetch: count.fetch as never,
    });
    const r = await pollScopeFor(files.efs, T5_GATE, { count: reader });
    expect(r).toMatchObject({
      status: "PRESENT",
      chainId: T5,
      gateKind: "biomapper",
      generation: GEN,
    });
    expect(files.seen).toEqual([]);
  });
});

describe("checkPollContracts: the codes a poll would name, and its label, before it is published", () => {
  const counted = (
    o: Partial<{ gate: Address; counter: Address; scope: Hex }> = {},
  ): PollCount => ({
    kind: "counter",
    chainId: 31337,
    counter: o.counter ?? COUNTER,
    gate: o.gate ?? TEST_GATE,
    scope: o.scope ?? scopeOfGeneration(1n),
  });

  it("the test gate in front of GatedPoll: both HAS_CODE with their hashes, labelled TEST", async () => {
    const { efs, basis, seen } = endpoint();
    expect(await checkPollContracts(efs, counted(), { basis })).toEqual({
      kind: "biomapper.pollContracts",
      status: "PRESENT",
      chainId: 31337,
      countChain: { chainId: 31337 },
      gate: {
        address: TEST_GATE,
        status: "HAS_CODE",
        codehash: art.contracts.TestGate.runtimeCodeHash.toLowerCase(),
      },
      counter: {
        address: COUNTER,
        status: "HAS_CODE",
        codehash: art.contracts.GatedPoll.runtimeCodeHash.toLowerCase(),
      },
      label: { label: "TEST", kind: "eligibility", name: "Test gate (anyone can allow anyone)" },
      basis,
      evidence: expect.any(Object),
    });
    // one batch, at the basis
    expect(seen.filter((s) => s.method === "eth_getCode").length).toBe(2);
  });

  it("no counter at that address on this chain: NO_CODE, and the label falls to CUSTOM", async () => {
    const { efs, basis } = endpoint();
    const r = await checkPollContracts(efs, counted({ counter: NOBODY }), { basis });
    expect(r).toMatchObject({
      status: "PRESENT",
      counter: { address: NOBODY, status: "NO_CODE" },
      label: { label: "CUSTOM" },
    });
    if (r.status === "PRESENT") expect(r.counter).not.toHaveProperty("codehash");
    const g = await checkPollContracts(efs, counted({ gate: NOBODY }), { basis });
    expect(g).toMatchObject({
      gate: { address: NOBODY, status: "NO_CODE" },
      label: { label: "CUSTOM" },
    });
  });

  it("a tags poll has no counter to check", async () => {
    const { efs, basis } = endpoint();
    const r = await checkPollContracts(
      efs,
      { kind: "tags", chainId: 31337, gate: TEST_GATE, scope: scopeOfGeneration(1n) },
      { basis },
    );
    expect(r).toMatchObject({ status: "PRESENT", gate: { status: "HAS_CODE" } });
    expect(r).not.toHaveProperty("counter");
  });

  it("a read that fails is UNKNOWN with its reason, never NO_CODE", async () => {
    const { efs, basis } = endpoint({ fault: "code" });
    const r = await checkPollContracts(efs, counted(), { basis });
    expect(r).toMatchObject({ kind: "biomapper.pollContracts", status: "UNKNOWN", chainId: 31337 });
    if (r.status === "UNKNOWN") expect(r.reason.code).toMatch(/^RPC_/);
  });

  it("bad input, or another chain with no reader for it: MISUSE before anything is read", async () => {
    const { efs, basis, seen } = endpoint();
    const bad: unknown[] = [
      null,
      { ...counted(), kind: "other" },
      { ...counted(), chainId: 0 },
      { ...counted(), gate: "0x12" },
      { ...counted(), counter: undefined },
      { ...counted(), scope: "0x12" },
      { ...counted(), chainId: T5 },
    ];
    for (const c of bad)
      await expect(checkPollContracts(efs, c as PollCount, { basis })).rejects.toMatchObject({
        code: "MISUSE",
      });
    expect(seen).toEqual([]);
  });
});
