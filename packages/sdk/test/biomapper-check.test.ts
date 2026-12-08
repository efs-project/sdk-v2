// SPDX-License-Identifier: MIT
// The Biomapper check (PM 2026-12-08): "is this account a unique human in this generation" is two reads of
// BiomapperLog, generationsHead() and generationBiomapping(account, generation), at one stated basis. A read that
// fails is UNKNOWN, never "no". No chain here: a fake endpoint answers by selector. The same check runs end to end on
// the fixture chain with Humanode's mock installed in test/integration/biomapper.test.ts.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Basis } from "../src/chain/pool.ts";
import { createEfs } from "../src/client.ts";
import type { Hex } from "../src/core/hex.ts";
import {
  BIOMAPPER_CHAINS,
  currentGeneration,
  gateLabel,
  isUniqueHuman,
  logOfGate,
} from "../src/integrations/biomapper/index.ts";

const deployment = JSON.parse(
  readFileSync(join(import.meta.dirname, "../fixtures/rpc/deployment.json"), "utf8"),
) as { chainId: number };
const LOG = "0x3f2b3e471b207475519989369d5e4f2cabd0a39f" as Hex;
const HUMAN = "0x1111111111111111111111111111111111111111" as Hex;
const STRANGER = "0x2222222222222222222222222222222222222222" as Hex;
const GEN = 16_613_195n;
const word = (n: bigint) => `0x${n.toString(16).padStart(64, "0")}`;
const BASIS: Basis = {
  chainId: deployment.chainId,
  blockNumber: 17_000_000n,
  blockHash: `0x${"b".repeat(64)}`,
  executionSet: "0x",
  endpoint: "fake",
};

type Mode = "ok" | "error" | "garbage" | "empty";
/** A fake endpoint: eth_chainId, and eth_call to the log answered by selector. Records every eth_call's block. */
function endpoint(mode: Mode = "ok", mapped: Record<string, bigint> = { [HUMAN]: GEN + 53n }) {
  const blocks: unknown[] = [];
  const answer = (m: { id: number; method: string; params: unknown[] }) => {
    if (m.method === "eth_chainId")
      return { jsonrpc: "2.0", id: m.id, result: `0x${deployment.chainId.toString(16)}` };
    if (m.method !== "eth_call")
      return { jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "no" } };
    const [call, block] = m.params as [{ to: string; data: string }, unknown];
    blocks.push(block);
    if (mode === "error")
      return { jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "header not found" } };
    if (mode === "garbage") return { jsonrpc: "2.0", id: m.id, result: "0x1234" };
    if (mode === "empty") return { jsonrpc: "2.0", id: m.id, result: "0x" }; // no code at the address
    if (call.to.toLowerCase() !== LOG) return { jsonrpc: "2.0", id: m.id, result: "0x" };
    const sel = call.data.slice(0, 10);
    if (sel === "0x14c78bba") return { jsonrpc: "2.0", id: m.id, result: word(GEN) };
    if (sel === "0x35d12af5") {
      const account = `0x${call.data.slice(10 + 24, 10 + 64)}`.toLowerCase();
      const gen = BigInt(`0x${call.data.slice(10 + 64, 10 + 128)}`);
      return { jsonrpc: "2.0", id: m.id, result: word(gen === GEN ? (mapped[account] ?? 0n) : 0n) };
    }
    return { jsonrpc: "2.0", id: m.id, error: { code: 3, message: "execution reverted" } };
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
  const efs = createEfs({
    rpcs: ["http://127.0.0.1:9/"],
    deployment: deployment as never,
    fetch: fetch as never,
  });
  return { efs, blocks };
}

describe("the Biomapper check", () => {
  it("currentGeneration: generationsHead() at the stated basis, pinned by block hash", async () => {
    const { efs, blocks } = endpoint();
    const g = await currentGeneration(efs, { log: LOG, basis: BASIS });
    expect(g).toMatchObject({
      kind: "biomapper.generation",
      status: "PRESENT",
      generation: GEN,
      log: LOG,
      basis: BASIS,
    });
    expect(blocks).toEqual([{ blockHash: BASIS.blockHash, requireCanonical: true }]);
  });

  it("isUniqueHuman: UNIQUE with the block it was biomapped in, or NOT_UNIQUE (the log answered 0)", async () => {
    const { efs } = endpoint();
    expect(await isUniqueHuman(efs, HUMAN, GEN, { log: LOG, basis: BASIS })).toMatchObject({
      kind: "biomapper.uniqueHuman",
      status: "UNIQUE",
      account: HUMAN,
      generation: GEN,
      biomappedAt: GEN + 53n,
      basis: BASIS,
    });
    const no = await isUniqueHuman(efs, STRANGER, GEN, { log: LOG, basis: BASIS });
    expect(no).toMatchObject({ status: "NOT_UNIQUE", account: STRANGER, generation: GEN });
    // an earlier generation is its own question: the same human is not unique in it
    expect((await isUniqueHuman(efs, HUMAN, GEN - 1n, { log: LOG, basis: BASIS })).status).toBe(
      "NOT_UNIQUE",
    );
  });

  it("a read that fails, does not decode, or finds no contract is UNKNOWN, never NOT_UNIQUE", async () => {
    for (const mode of ["error", "garbage", "empty"] as const) {
      const { efs } = endpoint(mode);
      const r = await isUniqueHuman(efs, HUMAN, GEN, { log: LOG, basis: BASIS });
      expect(r.status, mode).toBe("UNKNOWN");
      if (r.status === "UNKNOWN") expect(r.reason.code, mode).toMatch(/^RPC_/);
      expect((await currentGeneration(efs, { log: LOG, basis: BASIS })).status, mode).toBe(
        "UNKNOWN",
      );
    }
  });

  it("a log that has no generation yet answers ABSENT_PROVEN, not a generation 0", async () => {
    const { efs } = endpoint();
    const zero = createEfs({
      rpcs: ["http://127.0.0.1:9/"],
      deployment: deployment as never,
      fetch: (async (_u: string, init: { body?: string }) => {
        const body = JSON.parse(init.body ?? "null");
        const one = (m: { id: number; method: string }) => ({
          jsonrpc: "2.0",
          id: m.id,
          result: m.method === "eth_chainId" ? `0x${deployment.chainId.toString(16)}` : word(0n),
        });
        const out = Array.isArray(body) ? body.map(one) : one(body);
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          text: async () => JSON.stringify(out),
        };
      }) as never,
    });
    expect((await currentGeneration(zero, { log: LOG, basis: BASIS })).status).toBe(
      "ABSENT_PROVEN",
    );
    expect(efs).toBeDefined();
  });

  it("misuse is thrown, never answered: a bad account, generation 0, no log known for this chain", async () => {
    const { efs } = endpoint();
    await expect(
      isUniqueHuman(efs, "0x12" as Hex, GEN, { log: LOG, basis: BASIS }),
    ).rejects.toThrow(/account/);
    await expect(isUniqueHuman(efs, HUMAN, 0n, { log: LOG, basis: BASIS })).rejects.toThrow(
      /generation/,
    );
    // the fixture deployment's chain has no Biomapper listed, so the log must be given
    expect(BIOMAPPER_CHAINS[deployment.chainId]).toBeUndefined();
    await expect(currentGeneration(efs, { basis: BASIS })).rejects.toThrow(/BiomapperLog/);
    await expect(
      currentGeneration(efs, { log: LOG, basis: { ...BASIS, chainId: 1 } }),
    ).rejects.toThrow(/chain/);
  });
});

describe("gate labels", () => {
  const T5 = 14853;
  const T5_HASH = "0x0ab983579708e4fad917e40fe39d1bbb2d46f655090182bf2eff604aeba9642b" as Hex;
  const MOCK_HASH = "0x2926b8902d4143d1510fce2805610506d599d8004f80bda7a7256bf79b64fbf6" as Hex;

  it("verified humans only for a listed chain, address and code hash together", () => {
    expect(gateLabel(T5, LOG, T5_HASH)).toMatchObject({
      label: "VERIFIED_HUMANS",
      kind: "biomapper-log",
    });
    expect(gateLabel(T5, LOG.toUpperCase().replace("0X", "0x") as Hex, T5_HASH).label).toBe(
      "VERIFIED_HUMANS",
    );
    expect(gateLabel(5234, LOG, T5_HASH).label).toBe("CUSTOM"); // the right code on another chain's list entry
    expect(gateLabel(T5, STRANGER, T5_HASH).label).toBe("CUSTOM"); // the same proxy code elsewhere
    expect(gateLabel(T5, LOG, `0x${"e".repeat(64)}`).label).toBe("CUSTOM"); // other code at the address
    expect(gateLabel(T5, LOG, null).label).toBe("CUSTOM"); // no code
  });

  it("the Biomapper gate is verified only while the log it asks is Humanode's: the stand-in behind it is TEST", () => {
    const GATE = "0x4741486a36483d4de6f42cd57f5fd9e712ea90e6" as Hex;
    const GATE_HASH = "0xf97cb0177c5ed7c14b236eab632f27f0389d01f138ea6aef00fe8e58f5997b0c" as Hex;
    expect(logOfGate(T5, GATE)).toBe(LOG);
    expect(gateLabel(T5, GATE, GATE_HASH, { logCodehash: T5_HASH })).toMatchObject({
      label: "VERIFIED_HUMANS",
      kind: "eligibility",
    });
    expect(gateLabel(T5, GATE, GATE_HASH, { logCodehash: MOCK_HASH }).label).toBe("TEST");
    expect(gateLabel(T5, GATE, GATE_HASH, { logCodehash: null }).label).toBe("CUSTOM"); // no log there
    expect(gateLabel(T5, GATE, GATE_HASH).label).toBe("CUSTOM"); // the log not read: never verified
    expect(gateLabel(T5, GATE, GATE_HASH, { logCodehash: `0x${"e".repeat(64)}` }).label).toBe(
      "CUSTOM",
    );
  });

  it("the test gate is TEST at any address", () => {
    const TEST_HASH = "0x1c475f5b5cc4f29425cfc9b9a9d32ea9641abde1e5f3f9dc60df002b2e56395f" as Hex;
    expect(gateLabel(T5, STRANGER, TEST_HASH)).toMatchObject({
      label: "TEST",
      kind: "eligibility",
    });
  });

  it("Humanode's mock is TEST wherever it is, the stand-in at the real address included", () => {
    expect(gateLabel(T5, LOG, MOCK_HASH)).toMatchObject({ label: "TEST", kind: "biomapper-log" });
    expect(gateLabel(31337, STRANGER, MOCK_HASH).label).toBe("TEST");
  });
});
