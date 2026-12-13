// SPDX-License-Identifier: MIT
// `@efs/sdk/integrations/biomapper/testing` (PM 2026-12-11): the local test poll's runtime code, and a plan that calls
// TestGate.allow(scope, account), for rehearsal chains only. It refuses, unsent, unless the gate's code at the plan's
// block is the TestGate's; its review says anyone can allow anyone. Neither the root entry nor the biomapper entry can
// reach it. No chain here: a fake endpoint answers by method and selector; the same plan runs on the fixture chain in
// test/integration/biomapper-testing.test.ts.
import { readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { decodeFunctionData, keccak256, toHex } from "viem";
import { describe, expect, it } from "vitest";
import type { Basis } from "../src/chain/pool.ts";
import { createEfs } from "../src/client.ts";
import type { Address, Hex } from "../src/core/hex.ts";
import { createCountReader, localTestPoll } from "../src/integrations/biomapper/index.ts";
import {
  localTestPollCode,
  planTestAllow,
  sendTestAllow,
  testGateAbi,
} from "../src/integrations/biomapper/testing/index.ts";
import { held } from "./held.ts";

const art = JSON.parse(
  readFileSync(join(import.meta.dirname, "integration/biomapper/poll-artifacts.json"), "utf8"),
);
const standin = JSON.parse(
  readFileSync(join(import.meta.dirname, "integration/biomapper/biomapper-standin.json"), "utf8"),
);
const local = localTestPoll();
const ELSEWHERE = "0x00000000000000000000000000000000007e57ed" as Address; // the test gate's code, another address
const MOCK = "0x00000000000000000000000000000000000106ab" as Address;
const NOBODY = "0x00000000000000000000000000000000000c0de0" as Address;
const VOTER = "0x1111111111111111111111111111111111111111" as Address;
const HELPER = "0x2222222222222222222222222222222222222222" as Address;
const ALREADY = "0x3333333333333333333333333333333333333333" as Address;
const SCOPE = keccak256(toHex("unit-rehearsal")) as Hex;
const word = (n: bigint) => `0x${n.toString(16).padStart(64, "0")}`;
const basisOn = (chainId: number): Basis => ({
  chainId,
  blockNumber: 17_000_000n,
  blockHash: `0x${"b".repeat(64)}`,
  executionSet: "0x",
  endpoint: "fake",
});

/** lag: every estimate batch's head is one block below the basis; lagOnce: only the first one's. */
type Fault = "none" | "code" | "estimate" | "lag" | "lagOnce";
function endpoint(o: { chainId?: number; fault?: Fault } = {}) {
  const chainId = o.chainId ?? 31337;
  const deployment = {
    ...JSON.parse(
      readFileSync(join(import.meta.dirname, "../fixtures/rpc/deployment.json"), "utf8"),
    ),
    chainId,
  };
  const seen: { method: string; params: unknown[] }[] = [];
  let heads = 0;
  const codes: Record<string, Hex> = {
    [local.gate]: art.contracts.TestGate.runtime,
    [ELSEWHERE]: art.contracts.TestGate.runtime,
    [MOCK]: standin.runtime.biomapperLog,
  };
  const answer = (m: { id: number; method: string; params: unknown[] }) => {
    const ok = (result: unknown) => ({ jsonrpc: "2.0", id: m.id, result });
    const no = { jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "unavailable" } };
    if (m.method === "eth_chainId") return ok(`0x${chainId.toString(16)}`);
    // the pin guard: a test's basis at its own number (block 17,000,000; the lagging head is one below)
    if (m.method === "eth_getBlockByHash")
      return ok(held(m.params, m.params[0] === `0x${"c".repeat(64)}` ? 16_999_999 : 17_000_000));
    seen.push({ method: m.method, params: m.params });
    if (m.method === "eth_getBlockByNumber") {
      heads++;
      const lag = o.fault === "lag" || (o.fault === "lagOnce" && heads === 1);
      return ok({
        number: `0x${(lag ? 16_999_999 : 17_000_000).toString(16)}`,
        hash: `0x${(lag ? "c" : "b").repeat(64)}`,
        timestamp: "0x1",
        baseFeePerGas: "0x3b9aca00",
      });
    }
    if (m.method === "eth_maxPriorityFeePerGas") return ok("0x3b9aca00");
    if (m.method === "eth_estimateGas") return o.fault === "estimate" ? no : ok("0xb000");
    if (m.method === "eth_getCode") {
      if (o.fault === "code") return no;
      return ok(codes[(m.params[0] as string).toLowerCase()] ?? "0x");
    }
    if (m.method === "eth_call") {
      const [call] = m.params as [{ to: string; data: string }];
      if (call.data.slice(0, 10) === "0xcd03e43d") {
        const who = `0x${call.data.slice(-40)}`.toLowerCase();
        return ok(word(who === ALREADY ? 1n : 0n));
      }
      return ok("0x");
    }
    if (m.method === "eth_getTransactionReceipt")
      return ok({
        transactionHash: `0x${"d".repeat(64)}`,
        from: VOTER,
        to: local.gate,
        status: "0x1",
        blockNumber: "0x1036641",
        blockHash: `0x${"e".repeat(64)}`,
        gasUsed: "0xa000",
      });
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

/** An EIP-1193 wallet on `chainId` for `account`; records what it is asked to send. */
function wallet(account: Address, chainId = 31337) {
  const sent: unknown[] = [];
  return {
    sent,
    request: async ({ method, params }: { method: string; params?: unknown }) => {
      if (method === "eth_chainId") return `0x${chainId.toString(16)}`;
      if (method === "eth_accounts") return [account];
      if (method === "eth_sendTransaction") {
        sent.push(params);
        return `0x${"d".repeat(64)}`;
      }
      throw new Error(method);
    },
  };
}

describe("localTestPollCode: the runtimes localTestPoll's code hashes are of", () => {
  it("the vendored artifact's TestGate and GatedPoll runtimes, hashing to localTestPoll's hashes", () => {
    const code = localTestPollCode();
    expect(code).toEqual({
      gateRuntime: art.contracts.TestGate.runtime.toLowerCase(),
      counterRuntime: art.contracts.GatedPoll.runtime.toLowerCase(),
    });
    expect(keccak256(code.gateRuntime)).toBe(local.gateCodehash);
    expect(keccak256(code.counterRuntime)).toBe(local.counterCodehash);
    expect(Object.isFrozen(code)).toBe(true);
  });

  it("testGateAbi is the contract's own, entry by entry", () => {
    const strip = (e: unknown) =>
      JSON.parse(JSON.stringify(e, (k, v) => (k === "internalType" ? undefined : v)));
    for (const mine of testGateAbi) {
      const theirs = art.contracts.TestGate.abi.find(
        (e: { type: string; name?: string }) => e.type === mine.type && e.name === mine.name,
      );
      expect(strip(theirs), mine.name).toEqual(strip(mine));
    }
  });
});

describe("planTestAllow: TestGate.allow(scope, account), only at the TestGate's code", () => {
  it("PLANNED at the test gate's code (any address): the call, its cost, and a review that says what it is", async () => {
    const { efs, basis } = endpoint();
    for (const gate of [local.gate, ELSEWHERE]) {
      const r = await planTestAllow(efs, { gate, scope: SCOPE, account: VOTER }, { basis });
      if (r.status !== "PLANNED") throw new Error(r.status);
      expect(r.plan).toMatchObject({
        kind: "biomapper.testAllow",
        chainId: 31337,
        account: VOTER,
        to: gate,
        allows: VOTER,
        scope: SCOPE,
        gas: (0xb000n * 6n + 4n) / 5n,
      });
      expect(decodeFunctionData({ abi: testGateAbi, data: r.plan.data as Hex })).toMatchObject({
        functionName: "allow",
        args: [SCOPE, VOTER],
      });
      expect(r.review).toMatchObject({
        kind: "biomapper.testAllowReview",
        gate,
        account: VOTER,
        allows: VOTER,
        scope: SCOPE,
        prompts: 1,
        gas: { estimate: 0xb000n, limit: r.plan.gas },
      });
      expect(r.review.text).toMatch(/anyone can allow anyone/);
      expect(r.review.warning).toMatch(/test gate/i);
    }
  });

  it("another account may send it (from): the plan is that account's, the review names who is allowed", async () => {
    const { efs, basis } = endpoint();
    const r = await planTestAllow(
      efs,
      { gate: local.gate, scope: SCOPE, account: VOTER, from: HELPER },
      { basis },
    );
    if (r.status !== "PLANNED") throw new Error(r.status);
    expect(r.plan).toMatchObject({ account: HELPER, allows: VOTER });
    expect(r.review).toMatchObject({ account: HELPER, allows: VOTER });
  });

  it("an account already allowed in that scope: UNCHANGED, nothing to send", async () => {
    const { efs, basis } = endpoint();
    expect(
      await planTestAllow(efs, { gate: local.gate, scope: SCOPE, account: ALREADY }, { basis }),
    ).toMatchObject({ kind: "biomapper.testAllowPlan", status: "UNCHANGED", basis });
  });

  it("REFUSED, unestimated, unless the gate's code is the TestGate's: Humanode's mock, or no code", async () => {
    for (const [gate, codehash] of [
      [MOCK, keccak256(standin.runtime.biomapperLog)],
      [NOBODY, null],
    ] as const) {
      const { efs, basis, seen } = endpoint();
      const r = await planTestAllow(efs, { gate, scope: SCOPE, account: VOTER }, { basis });
      expect(r).toMatchObject({
        kind: "biomapper.testAllowPlan",
        status: "REFUSED",
        gate,
        codehash,
        expected: local.gateCodehash,
        basis,
      });
      expect(seen.map((s) => s.method)).not.toContain("eth_estimateGas");
    }
  });

  it("a read that fails is UNKNOWN, never PLANNED", async () => {
    for (const fault of ["code", "estimate"] as const) {
      const { efs, basis } = endpoint({ fault });
      const r = await planTestAllow(
        efs,
        { gate: local.gate, scope: SCOPE, account: VOTER },
        { basis },
      );
      expect(r.status, fault).toBe("UNKNOWN");
    }
  });

  it("the estimate gate: the head first in the estimate's batch; a lagging backend is UNKNOWN BEHIND, never PLANNED", async () => {
    const { efs, basis, seen } = endpoint({ fault: "lag" });
    const r = await planTestAllow(
      efs,
      { gate: local.gate, scope: SCOPE, account: VOTER },
      { basis },
    );
    expect(r).toMatchObject({
      status: "UNKNOWN",
      reason: {
        code: "BEHIND",
        floor: { blockNumber: 17_000_000n },
        served: [{ blockNumber: 16_999_999n }],
      },
    });
    expect(r.status === "UNKNOWN" && r.reason.detail).toMatch(/head is behind the plan/);
    const at = seen.findIndex((x) => x.method === "eth_estimateGas");
    expect(seen[at - 1]?.method).toBe("eth_getBlockByNumber");
  });

  it("behind once, then current (the same endpoint): PLANNED after the wait, priced at the head it read", async () => {
    const { efs, basis, seen } = endpoint({ fault: "lagOnce" });
    const r = await planTestAllow(
      efs,
      { gate: local.gate, scope: SCOPE, account: VOTER },
      { basis },
    );
    expect(r.status).toBe("PLANNED");
    expect(seen.filter((x) => x.method === "eth_estimateGas")).toHaveLength(2);
  });

  it("the count pool's read floor gates it; on another count chain, the files pool's floor does not", async () => {
    const same = endpoint();
    same.efs._internal.pool.floor.raise("latest", {
      blockNumber: 17_000_005n,
      blockHash: `0x${"ab".repeat(32)}`,
    });
    const r = await planTestAllow(
      same.efs,
      { gate: local.gate, scope: SCOPE, account: VOTER },
      { basis: same.basis },
    );
    expect(r).toMatchObject({ status: "UNKNOWN", reason: { code: "BEHIND" } });
    expect(r.status === "UNKNOWN" && r.reason.detail).toMatch(/below the read floor 17000005/);
    // the poll counted on chain 14853 through a reader; the client (chain 31337) has read far past it
    const files = endpoint();
    files.efs._internal.pool.floor.raise("latest", {
      blockNumber: 99_000_000n,
      blockHash: `0x${"ab".repeat(32)}`,
    });
    const other = endpoint({ chainId: 14853 });
    const count = createCountReader({
      chainId: 14853,
      rpcs: ["http://127.0.0.1:9/"],
      fetch: other.fetch as never,
    });
    const c = await planTestAllow(
      files.efs,
      { gate: local.gate, scope: SCOPE, account: VOTER },
      { basis: other.basis, count },
    );
    expect(c.status).toBe("PLANNED");
  });

  it("bad input is MISUSE before anything is read", async () => {
    const { efs, basis, seen } = endpoint();
    const good = { gate: local.gate, scope: SCOPE, account: VOTER };
    for (const bad of [
      { ...good, gate: "0x12" },
      { ...good, scope: "0x12" },
      { ...good, account: "0x12" },
      { ...good, from: "0x12" },
    ])
      await expect(planTestAllow(efs, bad as never, { basis })).rejects.toMatchObject({
        code: "MISUSE",
      });
    await expect(planTestAllow(efs, good, { basis: basisOn(5) })).rejects.toMatchObject({
      code: "MISUSE",
    });
    const own = createCountReader({ chainId: 31337, rpcs: ["http://127.0.0.1:9/"] });
    await expect(planTestAllow(efs, good, { count: own })).rejects.toMatchObject({
      code: "MISUSE",
    });
    expect(seen).toEqual([]);
  });
});

describe("sendTestAllow: through the app's wallet, after checking its chain and account", () => {
  it("COMMITTED through the right wallet; NOT_SENT WALLET_MISMATCH through another, which is asked nothing", async () => {
    const { efs, basis } = endpoint();
    const r = await planTestAllow(
      efs,
      { gate: local.gate, scope: SCOPE, account: VOTER },
      { basis },
    );
    if (r.status !== "PLANNED") throw new Error(r.status);
    const right = wallet(VOTER);
    expect(await sendTestAllow(efs, right, r.plan, { pollMs: 1 })).toMatchObject({
      kind: "biomapper.testAllowSend",
      status: "COMMITTED",
      blockNumber: 17_000_001n,
      blockHash: `0x${"e".repeat(64)}`,
    });
    expect(right.sent).toHaveLength(1);
    for (const w of [wallet(HELPER), wallet(VOTER, 5)]) {
      expect(await sendTestAllow(efs, w, r.plan)).toMatchObject({
        status: "NOT_SENT",
        reason: { code: "WALLET_MISMATCH" },
      });
      expect(w.sent).toEqual([]);
    }
  });

  it("anything but a planned allow is MISUSE", async () => {
    const { efs } = endpoint();
    await expect(
      sendTestAllow(efs, wallet(VOTER), { kind: "biomapper.vote" } as never),
    ).rejects.toMatchObject({
      code: "MISUSE",
    });
  });
});

describe("the testing entry stays off the startup bundles", () => {
  const SRC = resolve(import.meta.dirname, "../src");
  const TESTING = join(SRC, "integrations/biomapper/testing");
  /** Every source file `entry` reaches through relative imports and re-exports. */
  function reach(entry: string): Set<string> {
    const seen = new Set<string>();
    const walk = (file: string) => {
      if (seen.has(file)) return;
      seen.add(file);
      const text = readFileSync(file, "utf8");
      for (const m of text.matchAll(
        /(?:import|export)[^"';]*?from\s+"(\.[^"]+)"|import\("(\.[^"]+)"\)/g,
      )) {
        const spec = (m[1] ?? m[2]) as string;
        walk(resolve(dirname(file), spec.replace(/\.js$/, ".ts")));
      }
    };
    walk(entry);
    return seen;
  }

  it("neither the root entry nor the biomapper entry reaches it", () => {
    for (const entry of ["index.ts", "integrations/biomapper/index.ts"]) {
      const files = [...reach(join(SRC, entry))];
      expect(files.length, entry).toBeGreaterThan(5);
      expect(
        files.filter((f) => f.startsWith(TESTING)).map((f) => relative(SRC, f)),
        entry,
      ).toEqual([]);
    }
  });

  it("neither exports planTestAllow, sendTestAllow or localTestPollCode", async () => {
    const root = await import("../src/index.ts");
    const bio = await import("../src/integrations/biomapper/index.ts");
    for (const name of ["planTestAllow", "sendTestAllow", "localTestPollCode", "testGateAbi"]) {
      expect(name in root, name).toBe(false);
      expect(name in bio, name).toBe(false);
    }
  });

  it("package.json names the entry, and the build emits it beside the biomapper entry", () => {
    const pkg = JSON.parse(readFileSync(resolve(import.meta.dirname, "../package.json"), "utf8"));
    expect(pkg.exports["./integrations/biomapper/testing"]).toEqual({
      types: "./dist/integrations/biomapper/testing/index.d.ts",
      default: "./dist/integrations/biomapper/testing/index.js",
    });
  });
});
