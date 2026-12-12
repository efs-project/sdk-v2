// SPDX-License-Identifier: MIT
// The gate label (PM 2026-12-08, binding rules R1 to R4). VERIFIED_HUMANS only when every one of R1's facts holds:
// the chain is pinned, the counter's chain, address and code hash are pinned, the gate's are, the log behind it is the
// pinned real proxy, the node is not anvil or Hardhat, and the poll's scope is a real generation of that log. R2: the
// test gate is TEST. R3: anything else is CUSTOM. R4: a read that fails makes the label UNKNOWN, never a weaker one.
// Each R1 fact fails here on its own, from one fixture that is VERIFIED_HUMANS. No local chain can earn the label (the
// node is anvil), so the reads are tested on a fake endpoint serving the real Testnet 5 BiomapperLog proxy's bytes
// (contracts-v2 integrations/poll/test/fixtures, read from the chain) against the list the SDK ships.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { encodeAbiParameters, keccak256 } from "viem";
import { describe, expect, it } from "vitest";
import type { Basis } from "../src/chain/pool.ts";
import { createEfs } from "../src/client.ts";
import type { Address, Hex } from "../src/core/hex.ts";
import { KNOWN_COUNTERS, KNOWN_GATES } from "../src/integrations/biomapper/chains.ts";
import {
  type CountSide,
  countSide,
  createCountReader,
} from "../src/integrations/biomapper/count.ts";
import {
  decideLabel,
  type KnownLists,
  type LabelFacts,
  readLabel,
} from "../src/integrations/biomapper/label.ts";
import { scopeOfGeneration } from "../src/integrations/biomapper/poll.ts";
import { held } from "./held.ts";

const art = JSON.parse(
  readFileSync(join(import.meta.dirname, "integration/biomapper/poll-artifacts.json"), "utf8"),
);
const standin = JSON.parse(
  readFileSync(join(import.meta.dirname, "integration/biomapper/biomapper-standin.json"), "utf8"),
);
const T5 = 14853;
const LOG = "0x3f2b3e471b207475519989369d5e4f2cabd0a39f" as Address;
const REAL_LOG_HASH = "0x0ab983579708e4fad917e40fe39d1bbb2d46f655090182bf2eff604aeba9642b" as Hex;
const MOCK_LOG_HASH = keccak256(standin.runtime.biomapperLog as Hex);
const GATE = (
  art.contracts.BiomapperGate.byChain["14853"].address as string
).toLowerCase() as Address;
const GATE_HASH = (
  art.contracts.BiomapperGate.byChain["14853"].runtimeCodeHash as string
).toLowerCase() as Hex;
const COUNTER = (art.contracts.GatedPoll.address as string).toLowerCase() as Address;
const COUNTER_HASH = (art.contracts.GatedPoll.runtimeCodeHash as string).toLowerCase() as Hex;
const TEST_GATE = (art.contracts.TestGate.address as string).toLowerCase() as Address;
const TEST_HASH = (art.contracts.TestGate.runtimeCodeHash as string).toLowerCase() as Hex;
const OTHER = "0x00000000000000000000000000000000000c0de0" as Address;
const OTHER_HASH = keccak256("0x6000") as Hex;
const GEN = 16_613_195n;

/** Every R1 fact holding: a counter poll behind Testnet 5's Biomapper gate, on Humanode's node. */
const verified: LabelFacts = {
  chainId: T5,
  scope: scopeOfGeneration(GEN),
  gate: { address: GATE, codehash: GATE_HASH },
  counter: { address: COUNTER, codehash: COUNTER_HASH },
  log: { address: LOG, codehash: REAL_LOG_HASH },
  client: "Humanode/v0.1.0/linux",
  generation: { head: GEN, nextPtr: 0n },
};
const with_ = (p: Partial<LabelFacts>): LabelFacts => ({ ...verified, ...p });

/**
 * R1's machinery is tested on a list where Testnet 5's Biomapper entries are VERIFIED_HUMANS, as they were before the
 * PM's 2026-12-08 ruling: the shipped list now lowers them to TEST (Humanode: Testnet 5's Biomapper is not a real
 * check), and mainnet's counter and gate are not listed until James's deploy. The shipped list is tested below.
 */
const R1_LIST: KnownLists = {
  gates: KNOWN_GATES.map((g) =>
    g.chainId === T5
      ? { ...g, label: "VERIFIED_HUMANS" as const, name: "Humanode Biomapper (Testnet 5)" }
      : g,
  ),
};
const decide = (f: LabelFacts) => decideLabel(f, R1_LIST);

describe("the shipped list (PM ruling 2026-12-08): Testnet 5's Biomapper is a test network's, never VERIFIED_HUMANS", () => {
  it("every fact of R1 holding on Testnet 5 is TEST, named as a test network's", () => {
    expect(decideLabel(verified)).toEqual({
      label: "TEST",
      kind: "eligibility",
      name: "Humanode Testnet 5 Biomapper (a test network's: not a real uniqueness check)",
    });
    const tags = {
      ...verified,
      gate: { address: LOG, codehash: REAL_LOG_HASH },
      counter: undefined,
      log: undefined,
    };
    expect(decideLabel(tags)).toMatchObject({ label: "TEST", kind: "biomapper-log" });
    expect(KNOWN_GATES.filter((g) => g.chainId === T5).map((g) => g.label)).toEqual([
      "TEST",
      "TEST",
    ]);
  });
  it("every VERIFIED_HUMANS entry is on Humanode mainnet (5234), its log among them", () => {
    const verified = KNOWN_GATES.filter((g) => g.label === "VERIFIED_HUMANS");
    expect(verified.every((g) => g.chainId === 5234)).toBe(true);
    expect(verified.map((g) => g.address)).toContain("0x877bb6c2d22918563c4688e68b62c2f678cc0bfd");
  });
});

describe("decideLabel: R1, every fact or no badge", () => {
  it("all of R1 holding is VERIFIED_HUMANS, with the generation and whether it is current", () => {
    expect(decide(verified)).toEqual({
      label: "VERIFIED_HUMANS",
      kind: "eligibility",
      name: "Humanode Biomapper (Testnet 5)",
      generation: GEN,
      currentGeneration: true,
    });
    // an ended generation is still real (it has a successor): verified, and said not to be current
    expect(decide(with_({ generation: { head: GEN + 10n, nextPtr: GEN + 10n } }))).toMatchObject({
      label: "VERIFIED_HUMANS",
      currentGeneration: false,
    });
  });

  const fails: [string, Partial<LabelFacts>][] = [
    ["the chain is not pinned", { chainId: 31337 }],
    [
      "the counter is at another address (same code)",
      { counter: { address: OTHER, codehash: COUNTER_HASH } },
    ],
    ["the counter has other code", { counter: { address: COUNTER, codehash: OTHER_HASH } }],
    ["no counter code at all", { counter: { address: COUNTER, codehash: null } }],
    ["the gate has other code", { gate: { address: GATE, codehash: OTHER_HASH } }],
    [
      "the gate is at another address (same code)",
      { gate: { address: OTHER, codehash: GATE_HASH } },
    ],
    ["no gate code at all", { gate: { address: GATE, codehash: null } }],
    [
      "the stand-in: Humanode's mock at the real log's address",
      { log: { address: LOG, codehash: MOCK_LOG_HASH } },
    ],
    ["no log code", { log: { address: LOG, codehash: null } }],
    ["the log read is another address", { log: { address: OTHER, codehash: REAL_LOG_HASH } }],
    ["the node is anvil", { client: "anvil/v1.4.3" }],
    ["the node is Hardhat", { client: "HardhatNetwork/2.22.0/@ethereumjs/vm/7.0.0" }],
    ["the scope is not a generation", { generation: { head: GEN + 10n, nextPtr: 0n } }],
    ["the scope is zero", { scope: `0x${"0".repeat(64)}`, generation: { head: GEN, nextPtr: 0n } }],
    ["the generation was not read", { generation: undefined }],
  ];
  for (const [name, broken] of fails)
    it(`${name}: not VERIFIED_HUMANS`, () => {
      const l = decide(with_(broken));
      expect(l.label).not.toBe("VERIFIED_HUMANS");
      expect(l.label).toBe("CUSTOM");
    });

  it("the stand-in on a local chain with Testnet 5's id: the gate and the bare log are both CUSTOM", () => {
    const local = with_({ log: { address: LOG, codehash: MOCK_LOG_HASH }, client: "anvil/v1.4.3" });
    expect(decide(local)).toEqual({ label: "CUSTOM", kind: "eligibility" });
    // a tags poll whose gate is the log itself, the mock's code at the real address
    expect(
      decide({
        ...local,
        gate: { address: LOG, codehash: MOCK_LOG_HASH },
        counter: undefined,
        log: undefined,
      }),
    ).toEqual({ label: "CUSTOM", kind: "biomapper-log" });
  });

  it("a tags poll on the real log needs no counter, and the rest of R1 still", () => {
    const tags = with_({
      gate: { address: LOG, codehash: REAL_LOG_HASH },
      counter: undefined,
      log: undefined,
    });
    expect(decide(tags)).toMatchObject({ label: "VERIFIED_HUMANS", kind: "biomapper-log" });
    expect(decide({ ...tags, client: "anvil/v1.4.3" }).label).toBe("CUSTOM");
    // no counter to pin the chain: the gate's own entry must
    expect(decide({ ...tags, chainId: 31337 }).label).toBe("CUSTOM");
  });
});

describe("decideLabel: R2 and R3", () => {
  it("R2: the test gate is TEST, on any chain, behind GatedPoll's code", () => {
    const t = with_({
      chainId: 31337,
      gate: { address: TEST_GATE, codehash: TEST_HASH },
      log: undefined,
    });
    expect(decide(t)).toEqual({
      label: "TEST",
      kind: "eligibility",
      name: expect.any(String),
    });
    // a counter that is not GatedPoll's code could report anything: no label at all
    expect(decide({ ...t, counter: { address: OTHER, codehash: OTHER_HASH } })).toEqual({
      label: "CUSTOM",
      kind: "eligibility",
    });
  });
  it("R3: any other gate is CUSTOM", () => {
    expect(
      decide(with_({ gate: { address: OTHER, codehash: OTHER_HASH }, log: undefined })),
    ).toEqual({
      label: "CUSTOM",
    });
  });
  it("the shipped lists are the artifact's pins: the counter by chain, address and code hash", () => {
    expect(KNOWN_COUNTERS).toEqual([
      expect.objectContaining({ chainId: T5, address: COUNTER, codehash: COUNTER_HASH }),
      expect.objectContaining({ chainId: MAIN, address: MAIN_COUNTER, codehash: COUNTER_HASH }),
    ]);
    expect(
      KNOWN_GATES.filter((g) => g.label === "VERIFIED_HUMANS").map((g) => g.chainId),
    ).not.toContain(null);
  });
});

// ---- the reads (R4) ----------------------------------------------------------------------------------------------

const REAL_PROXY = `0x${readFileSync(
  join(import.meta.dirname, "integration/biomapper/biomapperlog-14853.runtime.hex"),
  "utf8",
)
  .trim()
  .replace(/^0x/, "")}` as Hex;
const BASIS: Basis = {
  chainId: T5,
  blockNumber: 17_000_000n,
  blockHash: `0x${"b".repeat(64)}`,
  executionSet: "0x",
  endpoint: "fake",
};
const word = (n: bigint) => `0x${n.toString(16).padStart(64, "0")}`;
/** The endpoint's newest head: one block after BASIS. */
const HEAD = `0x${"9".repeat(64)}`;
type Fault = "none" | "client" | "code" | "head" | "item" | "anvil" | "mock" | "unmapped";
function endpoint(fault: Fault = "none", chainId = T5) {
  const deployment = {
    ...JSON.parse(
      readFileSync(join(import.meta.dirname, "../fixtures/rpc/deployment.json"), "utf8"),
    ),
    chainId: T5,
  };
  const seen: string[] = [];
  const answer = (m: { id: number; method: string; params: unknown[] }) => {
    const ok = (result: unknown) => ({ jsonrpc: "2.0", id: m.id, result });
    const no = { jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "unavailable" } };
    seen.push(m.method);
    if (m.method === "eth_chainId") return ok(`0x${chainId.toString(16)}`);
    // "unmapped": Frontier at a block hash it cannot map (source: frontier ff7ccb16 lib.rs load_hash, state.rs):
    // eth_getBlockByHash null, eth_getCode "0x" with no error, eth_call from its best block.
    if (m.method === "eth_getBlockByHash")
      return ok(
        fault === "unmapped"
          ? null
          : held(m.params, BASIS.blockNumber + (m.params[0] === HEAD ? 1n : 0n)),
      );
    if (m.method === "eth_getBlockByNumber") return ok(held([HEAD], BASIS.blockNumber + 1n)); // a newer head than the basis
    if (m.method === "web3_clientVersion")
      return fault === "client" ? no : ok(fault === "anvil" ? "anvil/v1.4.3" : "Humanode/v0.1.0");
    if (m.method === "eth_getCode") {
      if (fault === "code") return no;
      if (fault === "unmapped") return ok("0x");
      const a = (m.params[0] as string).toLowerCase();
      if (a === GATE) return ok(art.contracts.BiomapperGate.byChain["14853"].runtime);
      if (a === COUNTER) return ok(art.contracts.GatedPoll.runtime);
      if (a === LOG) return ok(fault === "mock" ? standin.runtime.biomapperLog : REAL_PROXY);
      return ok("0x");
    }
    if (m.method === "eth_call") {
      const [call] = m.params as [{ to: string; data: string }];
      if (call.to.toLowerCase() !== LOG) return no;
      const sel = call.data.slice(0, 10);
      if (sel === "0x14c78bba") return fault === "head" ? no : ok(word(GEN));
      if (sel === "0x87edc579")
        return fault === "item"
          ? { jsonrpc: "2.0", id: m.id, error: { code: 3, message: "execution reverted" } }
          : ok(
              encodeAbiParameters(
                [{ type: "bytes32" }, { type: "uint256" }, { type: "uint256" }],
                [`0x${"0".repeat(64)}`, GEN - 100n, 0n],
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
  };
}
const target = { gate: GATE, scope: scopeOfGeneration(GEN), counter: COUNTER };

// Humanode mainnet (5234): the pins come from the contracts poll artifact, its addresses predicted through the Safe
// singleton factory until James's deploy. These read through the SHIPPED lists (no `known`): deployed as pinned, a
// poll counted there is VERIFIED_HUMANS; with no code at the counter it never is.
const MAIN = 5234;
const MAIN_PINS = art.safeFactory.byChain["5234"].contracts;
const MAIN_GATE = (MAIN_PINS.BiomapperGate.address as string).toLowerCase() as Address;
const MAIN_COUNTER = (MAIN_PINS.GatedPoll.address as string).toLowerCase() as Address;
const MAIN_LOG = (MAIN_PINS.BiomapperGate.biomapperLog as string).toLowerCase() as Address;
const MAIN_PROXY = `0x${readFileSync(
  join(import.meta.dirname, "integration/biomapper/biomapperlog-5234.runtime.hex"),
  "utf8",
)
  .trim()
  .replace(/^0x/, "")}` as Hex;
function mainnet(counterCode: "deployed" | "none") {
  const deployment = {
    ...JSON.parse(
      readFileSync(join(import.meta.dirname, "../fixtures/rpc/deployment.json"), "utf8"),
    ),
    chainId: MAIN,
  };
  const answer = (m: { id: number; method: string; params: unknown[] }) => {
    const ok = (result: unknown) => ({ jsonrpc: "2.0", id: m.id, result });
    const no = { jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "unavailable" } };
    if (m.method === "eth_chainId") return ok(`0x${MAIN.toString(16)}`);
    if (m.method === "eth_getBlockByHash") return ok(held(m.params, BASIS.blockNumber));
    if (m.method === "eth_getBlockByNumber") return ok(held([BASIS.blockHash], BASIS.blockNumber)); // one block: latest is the basis
    if (m.method === "web3_clientVersion") return ok("Humanode/v0.1.0");
    if (m.method === "eth_getCode") {
      const a = (m.params[0] as string).toLowerCase();
      if (a === MAIN_GATE) return ok(art.contracts.BiomapperGate.byChain["5234"].runtime);
      if (a === MAIN_COUNTER)
        return ok(counterCode === "deployed" ? art.contracts.GatedPoll.runtime : "0x");
      if (a === MAIN_LOG) return ok(MAIN_PROXY);
      return ok("0x");
    }
    if (m.method === "eth_call") {
      const [call] = m.params as [{ to: string; data: string }];
      if (call.to.toLowerCase() !== MAIN_LOG) return no;
      const sel = call.data.slice(0, 10);
      if (sel === "0x14c78bba") return ok(word(GEN));
      if (sel === "0x87edc579")
        return ok(
          encodeAbiParameters(
            [{ type: "bytes32" }, { type: "uint256" }, { type: "uint256" }],
            [`0x${"0".repeat(64)}`, GEN - 100n, 0n],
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
  return createEfs({ rpcs: ["http://127.0.0.1:9/"], deployment, fetch: fetch as never });
}
const mainTarget = { gate: MAIN_GATE, scope: scopeOfGeneration(GEN), counter: MAIN_COUNTER };
const MAIN_BASIS: Basis = { ...BASIS, chainId: MAIN };

describe("Humanode mainnet (5234), through the shipped lists", () => {
  it("the vendored mainnet log bytes are the code hash the SDK pins", () => {
    expect(keccak256(MAIN_PROXY)).toBe(
      (MAIN_PINS.BiomapperGate.biomapperLogRuntimeCodeHash as string).toLowerCase(),
    );
  });
  it("deployed as pinned: VERIFIED_HUMANS", async () => {
    const r = await readLabel(
      countSide(mainnet("deployed"), MAIN, undefined, "test") as CountSide,
      mainTarget,
      MAIN_BASIS,
    );
    expect(r.label).toMatchObject({ label: "VERIFIED_HUMANS", generation: GEN });
  });
  it("no code at the counter's address is never VERIFIED_HUMANS", async () => {
    const r = await readLabel(
      countSide(mainnet("none"), MAIN, undefined, "test") as CountSide,
      mainTarget,
      MAIN_BASIS,
    );
    expect(r.label).not.toMatchObject({ label: "VERIFIED_HUMANS" });
  });
});

describe("readLabel: every fact read at the basis; a failed read is UNKNOWN (R4)", () => {
  it("the vendored proxy bytes are the code hash the SDK pins, and the stand-in's are not", () => {
    expect(keccak256(REAL_PROXY)).toBe(REAL_LOG_HASH);
    expect(art.pins.gates[0].biomapperLogRuntimeCodeHash).toBe(REAL_LOG_HASH);
    expect(MOCK_LOG_HASH).not.toBe(REAL_LOG_HASH);
  });
  it("all reads answering, all of R1 holding: VERIFIED_HUMANS, codes reported", async () => {
    const { efs, seen } = endpoint();
    const r = await readLabel(countSide(efs, T5, undefined, "test") as CountSide, target, BASIS, {
      known: R1_LIST,
    });
    expect(r.label).toMatchObject({
      label: "VERIFIED_HUMANS",
      generation: GEN,
      currentGeneration: true,
    });
    expect(r.gate).toEqual({ address: GATE, codehash: GATE_HASH });
    expect(r.counter).toEqual({ address: COUNTER, codehash: COUNTER_HASH });
    expect(seen).toContain("web3_clientVersion");
  });
  it("the stand-in: the mock's code at the real log's address is not VERIFIED_HUMANS", async () => {
    const r = await readLabel(
      countSide(endpoint("mock").efs, T5, undefined, "test") as CountSide,
      target,
      BASIS,
      { known: R1_LIST },
    );
    expect(r.label).toEqual({ label: "CUSTOM", kind: "eligibility" });
  });
  it("anvil answering web3_clientVersion is not VERIFIED_HUMANS", async () => {
    const r = await readLabel(
      countSide(endpoint("anvil").efs, T5, undefined, "test") as CountSide,
      target,
      BASIS,
      { known: R1_LIST },
    );
    expect(r.label).toEqual({ label: "CUSTOM", kind: "eligibility" });
  });
  it("Frontier at a block it does not hold (getBlockByHash null, eth_getCode 0x): UNKNOWN PIN_NOT_HELD, never no code", async () => {
    const r = await readLabel(
      countSide(endpoint("unmapped").efs, T5, undefined, "test") as CountSide,
      target,
      BASIS,
      { known: R1_LIST },
    );
    expect(r.label).toMatchObject({ label: "UNKNOWN", reason: { code: "PIN_NOT_HELD" } });
    expect(r.gate).toEqual({ address: GATE }); // no code hash, not "no code there"
  });
  for (const fault of ["client", "code", "head", "item"] as const)
    it(`the ${fault} read failing: UNKNOWN, never a weaker label`, async () => {
      const r = await readLabel(
        countSide(endpoint(fault).efs, T5, undefined, "test") as CountSide,
        target,
        BASIS,
        { known: R1_LIST },
      );
      expect(r.label).toMatchObject({ label: "UNKNOWN", reason: { code: expect.any(String) } });
      expect(r.gate).toEqual({ address: GATE });
    });
});

// ---- mainnet (5234) once James's deploy fills the pins --------------------------------------------------------------

describe("a poll counted on Humanode mainnet: VERIFIED_HUMANS in full once the pins are filled (James 2026-12-08)", () => {
  const MAINNET = 5234;
  /**
   * The shipped lists plus the two entries James's deploy fills, from the contracts poll artifact: the counter and the
   * BiomapperGate on 5234, each by address and code hash, the gate naming mainnet's log. The addresses and codes here
   * are stand-ins for the deploy's; filling the real ones is a change to chains.ts data only.
   */
  const FILLED: KnownLists = {
    gates: [
      ...KNOWN_GATES,
      {
        chainId: MAINNET,
        address: GATE,
        codehash: GATE_HASH,
        label: "VERIFIED_HUMANS",
        kind: "eligibility",
        name: "Humanode Biomapper",
        log: { address: LOG, codehash: REAL_LOG_HASH },
      },
    ],
    counters: [
      ...KNOWN_COUNTERS,
      { chainId: MAINNET, address: COUNTER, codehash: COUNTER_HASH, name: "GatedPoll" },
    ],
  };
  /** The files chain is Testnet 5; the count chain is mainnet, read through its own reader. */
  const sides = (fault: Fault = "none") => {
    const files = endpoint().efs;
    const reader = createCountReader({
      chainId: MAINNET,
      rpcs: ["http://127.0.0.1:9/"],
      fetch: endpoint(fault, MAINNET).fetch as never,
    });
    return countSide(files, MAINNET, reader, "test") as CountSide;
  };
  const labelOn = async (side: CountSide, known?: KnownLists) => {
    const at = await side.latest({});
    if (!at.ok) throw new Error(at.reason.code);
    expect(at.basis.chainId).toBe(MAINNET);
    return readLabel(side, target, at.basis, known ? { known } : {});
  };

  it("every fact holding on mainnet: VERIFIED_HUMANS, with no qualifier for the files chain being a testnet", async () => {
    const r = await labelOn(sides(), FILLED);
    expect(r.label).toEqual({
      label: "VERIFIED_HUMANS",
      kind: "eligibility",
      name: "Humanode Biomapper",
      generation: GEN,
      currentGeneration: true,
    });
  });
  it("until the pins are filled, the same poll is CUSTOM (never verified on a code hash alone)", async () => {
    expect((await labelOn(sides())).label).toEqual({ label: "CUSTOM" });
  });
  it("a local node never earns it on mainnet's chain id, and a failed read is UNKNOWN", async () => {
    expect((await labelOn(sides("anvil"), FILLED)).label).toEqual({
      label: "CUSTOM",
      kind: "eligibility",
    });
    expect((await labelOn(sides("head"), FILLED)).label).toMatchObject({ label: "UNKNOWN" });
  });
  it("a count endpoint serving Testnet 5 for a mainnet reader is refused: CHAIN_MISMATCH", async () => {
    const reader = createCountReader({
      chainId: MAINNET,
      rpcs: ["http://127.0.0.1:9/"],
      fetch: endpoint("none", T5).fetch as never,
    });
    const side = countSide(endpoint().efs, MAINNET, reader, "test") as CountSide;
    const at = await side.latest({});
    expect(at).toMatchObject({ ok: false, reason: { code: "CHAIN_MISMATCH" } });
  });
});
