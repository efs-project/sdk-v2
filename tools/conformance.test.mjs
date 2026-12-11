// SPDX-License-Identifier: MIT
// tools/conformance.mjs against a transport double (no network): a Geth-like endpoint passes every check; a
// Frontier-like one that does not hold its own head by hash FAILs the pin-shaped batch; checks it cannot make are
// SKIPPED, never PASS; any FAIL is exit code 1. The probes are the SDK's own build: these tests need
// packages/sdk/dist (pnpm --filter @efs/sdk build) and are skipped without it, except the usage checks.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { DEFAULT_DIST, loadSdk, main } from "./conformance.mjs";

const built = existsSync(resolve(DEFAULT_DIST, "deployment/pin.js"));
const word = (n) => `0x${BigInt(n).toString(16).padStart(64, "0")}`;
const hashOf = (n) => `0x${BigInt(n).toString(16).padStart(64, "a")}`;
const HEAD = 100;
const TX = `0x${"7".repeat(64)}`;
const MULTICALL3 = "0xca11bde05977b3631167028862be2a173976ca11";
const SAFE_FACTORY = "0x914d7fec6aac8cd542e72bca78b30650d45643d7";
const PROXY = "0x82309c161ed219a0f36c5915a4a3e710b1141c7c";

/**
 * A chain of blocks 0..100, a transaction in block 98 unless `noTx`, Multicall3 and the Safe factory with code, and a
 * proxy whose implementation slot is set. `byHash(hash)` overrides eth_getBlockByHash.
 */
function node(sdk, o = {}) {
  const block = (n) => ({
    number: `0x${n.toString(16)}`,
    hash: hashOf(n),
    timestamp: `0x${(1_700_000_000 + n).toString(16)}`,
    baseFeePerGas: `0x${(o.baseFee ?? 715_000_000_000_000n).toString(16)}`,
    transactions: n === HEAD - 2 && !o.noTx ? [TX] : [],
  });
  const numberAt = (b) => (typeof b === "string" ? Number(BigInt(b)) : HEAD); // a hash: the head's
  const answer = (m) => {
    const p = m.params;
    switch (m.method) {
      case "eth_getBlockByNumber":
        return block(p[0] === "latest" ? HEAD : Number(BigInt(p[0])));
      case "eth_getBlockByHash":
        if (o.byHash) return o.byHash(p[0]);
        return p[0] === hashOf(HEAD) ? block(HEAD) : null;
      case "eth_call": {
        const [c, b] = p;
        if (c.to === MULTICALL3)
          return c.data === "0x42cbb15c" ? word(numberAt(b)) : word(1_700_000_000 + HEAD);
        if (c.data === sdk.SCHEDULE_PROBE) return word(22_108);
        if (/^0x(73[0-9a-f]{40}3f61[0-9a-f]{4}52)+61[0-9a-f]{4}6000f3$/.test(c.data)) {
          // the codehash probe (deployment/pin.ts): a code hash for the known contracts, 0 for the rest
          const known = [MULTICALL3, SAFE_FACTORY, PROXY];
          const addrs = [...c.data.matchAll(/73([0-9a-f]{40})3f/g)].map((x) => `0x${x[1]}`);
          return `0x${"0".repeat(64)}${addrs
            .map((a, i) => (known.includes(a) ? word(i + 1).slice(2) : "0".repeat(64)))
            .join("")}`;
        }
        return `0x${"0".repeat(192)}`; // the principal probe of an unused address
      }
      case "eth_getStorageAt":
        return p[0] === PROXY ? word(0xbeef) : word(0);
      case "eth_maxPriorityFeePerGas":
        return "0x0";
      case "eth_feeHistory":
        return { baseFeePerGas: ["0x1", "0x1"] };
      case "eth_gasPrice":
        return "0x1";
      case "eth_getTransactionCount":
        return "0x0";
      case "eth_getTransactionReceipt":
        return p[0] === TX
          ? {
              type: "0x2",
              status: "0x1",
              gasUsed: "0x5208",
              effectiveGasPrice: "0x1",
              blockHash: hashOf(HEAD - 2),
              blockNumber: `0x${(HEAD - 2).toString(16)}`,
              transactionHash: TX,
              logs: [],
            }
          : null;
      case "eth_getTransactionByHash":
        return p[0] === TX ? { type: "0x2", hash: TX } : null;
      case "eth_estimateGas":
        return "0x5a3c";
      default:
        throw new Error(`the double does not know ${m.method}`);
    }
  };
  return async (_url, init) => {
    const body = JSON.parse(init.body);
    const out = body.map((m) => ({ jsonrpc: "2.0", id: m.id, result: answer(m) }));
    return { ok: true, status: 200, text: async () => JSON.stringify(out) };
  };
}

const run = async (args, fetch) => {
  const lines = [];
  const code = await main(args, { fetch, log: (l) => lines.push(l), error: (l) => lines.push(l) });
  return { code, lines, of: (name) => lines.find((l) => l.includes(` ${name}:`)) ?? "" };
};

test("usage: no endpoint, or an unknown argument, is exit code 2", async () => {
  assert.equal((await run([], undefined)).code, 2);
  assert.equal((await run(["https://rpc.example", "--nope"], undefined)).code, 2);
  assert.equal((await run(["https://rpc.example", "--proxy", "0x12"], undefined)).code, 2);
});

test("a Geth-like endpoint passes every check; the fixed fee checked when stated", {
  skip: !built && "no packages/sdk/dist",
}, async () => {
  const sdk = await loadSdk();
  const r = await run(
    ["https://rpc.example", "--proxy", PROXY, "--fixed-base-fee", "715000000000000"],
    node(sdk),
  );
  assert.equal(r.code, 0, r.lines.join("\n"));
  assert.ok(!r.lines.some((l) => /^(FAIL|SKIPPED)/.test(l)), r.lines.join("\n"));
  assert.match(r.of("pin-shaped batch"), /^PASS.*names the pin/);
  assert.match(r.of("real tx and receipt"), /^PASS/);
});

test("a stated fixed fee the head does not carry FAILs the fee check (exit 1)", {
  skip: !built && "no packages/sdk/dist",
}, async () => {
  const sdk = await loadSdk();
  const r = await run(["https://rpc.example", "--fixed-base-fee", "1"], node(sdk));
  assert.equal(r.code, 1);
  assert.match(r.of("fee reads"), /^FAIL.*DIFFERS/);
});

test("Frontier at its own head before mapping (getBlockByHash null): the pin-shaped batch FAILs (exit 1)", {
  skip: !built && "no packages/sdk/dist",
}, async () => {
  const sdk = await loadSdk();
  const r = await run(["https://rpc.example", "--proxy", PROXY], node(sdk, { byHash: () => null }));
  assert.equal(r.code, 1);
  assert.match(r.of("pin-shaped batch"), /^FAIL/);
});

test("checks it cannot make are SKIPPED, not PASS, and do not fail the run", {
  skip: !built && "no packages/sdk/dist",
}, async () => {
  const sdk = await loadSdk();
  const r = await run(["https://rpc.example"], node(sdk, { noTx: true }));
  assert.equal(r.code, 0, r.lines.join("\n"));
  assert.match(r.of("getStorageAt by hash object"), /^SKIPPED/);
  assert.match(r.of("real tx and receipt"), /^SKIPPED/);
});
