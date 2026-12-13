// SPDX-License-Identifier: MIT
// tools/conformance.mjs against a transport double (no network): a Geth-like endpoint with everything the checks need
// passes them all (exit 0); a check it cannot make is NOT CHECKED, never PASS (exit 3, the last line saying how to make
// it); any FAIL is exit 1. The probes are the SDK's own build: those tests need packages/sdk/dist
// (pnpm --filter @efs/sdk build) and are skipped without it outside CI; the usage and field checks are not. CI runs
// this file in the integration job (.github/workflows/ci.yml).
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { DEFAULT_DIST, loadSdk, main, receiptProblems, verdict } from "./conformance.mjs";
import { readMinedPair } from "./send-check.mjs";

const built = existsSync(resolve(DEFAULT_DIST, "deployment/pin.js"));
// In CI (the integration job, after the SDK build) a missing build is a failure, never a skip.
const needsDist = { skip: !built && !process.env.CI && "no packages/sdk/dist" };
const word = (n) => `0x${BigInt(n).toString(16).padStart(64, "0")}`;
const hashOf = (n) => `0x${BigInt(n).toString(16).padStart(64, "a")}`;
const HEAD = 100;
const TX = `0x${"a7".repeat(32)}`;
const mixed = (hex) => `0x${hex.slice(2).toUpperCase()}`;
const MULTICALL3 = "0xca11bde05977b3631167028862be2a173976ca11";
const SAFE_FACTORY = "0x914d7fec6aac8cd542e72bca78b30650d45643d7";
const PROXY = "0x82309c161ed219a0f36c5915a4a3e710b1141c7c";

const receipt = () => ({
  type: "0x2",
  status: "0x1",
  transactionHash: TX,
  blockHash: hashOf(HEAD - 2),
  blockNumber: `0x${(HEAD - 2).toString(16)}`,
  gasUsed: "0x5208",
  cumulativeGasUsed: "0x5208",
  effectiveGasPrice: "0x1",
  contractAddress: null,
  logs: [
    {
      blockHash: hashOf(HEAD - 2),
      logIndex: "0x0",
      transactionIndex: "0x0",
      transactionHash: TX,
      topics: [word(1)],
      data: "0x",
    },
  ],
});
const transaction = () => ({
  type: "0x2",
  hash: TX,
  blockHash: hashOf(HEAD - 2),
  maxFeePerGas: "0x2",
  maxPriorityFeePerGas: "0x1",
});

/**
 * A chain of blocks 0..100 with finalized at 98, a transaction in block 98 unless `noTx`, Multicall3 and the Safe
 * factory with code (Multicall3 not with `noMulticall`), and a proxy whose implementation slot is set. `byHash(hash)`
 * overrides eth_getBlockByHash; `receipt` and `tx` replace their RPC replies; `heights` the fresh-connection block numbers
 * (a number: that read answers it; null: that read fails); `refuse` the methods a method allowlist answers -32601.
 */
function node(sdk, o = {}) {
  const block = (n) => ({
    number: `0x${n.toString(16)}`,
    hash: hashOf(n),
    timestamp: `0x${(1_700_000_000 + n * 6).toString(16)}`,
    baseFeePerGas: `0x${(o.baseFee ?? 715_000_000_000_000n).toString(16)}`,
    transactions: n === HEAD - 2 && !o.noTx ? [o.walkTx ?? TX] : [],
  });
  const code = (a) =>
    (a === MULTICALL3 && !o.noMulticall) || a === SAFE_FACTORY || a === PROXY ? "0x6080" : "0x";
  const answer = (m) => {
    const p = m.params;
    switch (m.method) {
      case "eth_getBlockByNumber":
        if (p[0] === receipt().blockNumber && o.dropReceiptBlock) return null;
        return block(
          p[0] === "latest" ? HEAD : p[0] === "finalized" ? HEAD - 2 : Number(BigInt(p[0])),
        );
      case "eth_getBlockByHash":
        if (o.byHash) return o.byHash(p[0]);
        return p[0] === hashOf(HEAD) ? block(HEAD) : null;
      case "eth_getCode":
        return code(p[0]);
      case "eth_call": {
        const [c] = p;
        if (c.to === MULTICALL3) {
          if (o.noMulticall) return "0x";
          return c.data === "0x42cbb15c" ? word(HEAD) : word(1_700_000_000 + HEAD * 6);
        }
        if (c.data === sdk.SCHEDULE_PROBE) return word(22_108);
        if (/^0x(73[0-9a-f]{40}3f61[0-9a-f]{4}52)+61[0-9a-f]{4}6000f3$/.test(c.data)) {
          // the codehash probe (deployment/pin.ts): a code hash where there is code, 0 elsewhere
          const addrs = [...c.data.matchAll(/73([0-9a-f]{40})3f/g)].map((x) => `0x${x[1]}`);
          return `0x${"0".repeat(64)}${addrs.map((a, i) => (code(a) !== "0x" ? word(i + 1).slice(2) : "0".repeat(64))).join("")}`;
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
        return p[0]?.toLowerCase?.() === TX && !o.noTx ? (o.receipt ?? receipt()) : null;
      case "eth_getTransactionByHash":
        return p[0]?.toLowerCase?.() === TX && !o.noTx ? (o.tx ?? transaction()) : null;
      case "eth_estimateGas":
        return "0x5a3c";
      default:
        throw new Error(`the double does not know ${m.method}`);
    }
  };
  const fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    const out = body.map((m) =>
      o.refuse?.includes(m.method) ||
      (o.refuseReceiptBlock &&
        m.method === "eth_getBlockByNumber" &&
        m.params[0] === receipt().blockNumber)
        ? { jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "method not allowed" } }
        : { jsonrpc: "2.0", id: m.id, result: answer(m) },
    );
    return { ok: true, status: 200, text: async () => JSON.stringify(out) };
  };
  let n = 0;
  const heights = o.heights ?? [HEAD];
  const fresh = async () => {
    const h = heights[n++ % heights.length];
    return h === null
      ? { error: { code: -32000, message: "unavailable" } }
      : { result: `0x${h.toString(16)}` };
  };
  return { fetch, fresh };
}

const run = async (args, double) => {
  const lines = [];
  const code = await main(args, {
    ...double,
    sleep: async () => {},
    log: (l) => lines.push(l),
    error: (l) => lines.push(l),
  });
  return { code, lines, of: (name) => lines.find((l) => l.includes(` ${name}:`)) ?? "" };
};
const ALL = ["https://rpc.example", "--proxy", PROXY, "--fixed-base-fee", "715000000000000"];

test("usage errors are exit code 2", async () => {
  assert.equal((await run([], {})).code, 2);
  assert.equal((await run(["https://rpc.example", "--nope"], {})).code, 2);
  assert.equal((await run(["https://rpc.example", "--proxy", "0x12"], {})).code, 2);
  assert.equal((await run(["https://rpc.example", "--tx", "0x12"], {})).code, 2);
});

test("verdict: 0 only when all passed; 1 on any FAIL; 3 when none failed and some were not checked", () => {
  const p = { name: "a", status: "PASS" };
  const f = { name: "b", status: "FAIL" };
  const n = { name: "c", status: "NOT CHECKED", how: "rerun with --x" };
  assert.deepEqual(verdict([p]), { code: 0, notes: [], line: "ALL CHECKED, ALL PASSED" });
  // a passing check's note is a NOTE line, and never changes the code
  assert.deepEqual(verdict([{ ...p, note: "see this" }]), {
    code: 0,
    notes: ["NOTE: a: see this"],
    line: "ALL CHECKED, ALL PASSED",
  });
  assert.equal(verdict([p, n]).code, 3);
  assert.equal(verdict([p, n]).line, "NOT CHECKED: c (rerun with --x)");
  assert.equal(verdict([p, n, f]).code, 1);
  assert.match(verdict([p, n, f]).line, /^FAILED: b\nNOT CHECKED: c/);
});

test("receiptProblems names each field the SDK reads that is absent, null or mistyped", () => {
  assert.deepEqual(receiptProblems(receipt(), transaction(), TX), []);
  const r = receipt();
  delete r.cumulativeGasUsed;
  r.effectiveGasPrice = null;
  r.logs[0].blockHash = hashOf(1);
  r.logs[0].topics = ["0x12"];
  const t = { ...transaction(), type: "0x0" }; // legacy: gasPrice, which it lacks
  assert.deepEqual(receiptProblems(r, t, TX), [
    "receipt.cumulativeGasUsed absent",
    "receipt.effectiveGasPrice null",
    `receipt.logs[0].blockHash ${hashOf(1)} is not the receipt's ${hashOf(HEAD - 2)}`,
    'receipt.logs[0].topics mistyped (["0x12"])',
    "tx.gasPrice absent",
  ]);
  assert.deepEqual(receiptProblems({ ...receipt(), contractAddress: "0x1" }, transaction(), TX), [
    'receipt.contractAddress mistyped ("0x1")',
  ]);
});

test("an endpoint with everything the checks need: all PASS, exit 0", needsDist, async () => {
  const r = await run(ALL, node(await loadSdk()));
  assert.equal(r.code, 0, r.lines.join("\n"));
  assert.ok(!r.lines.some((l) => /^(FAIL|NOT CHECKED) /.test(l)), r.lines.join("\n"));
  assert.match(r.of("pin-shaped batch"), /^PASS .*names the pin/);
  assert.match(
    r.of("eth_getBlockByHash at the pin"),
    /^PASS .*the pin guard's entry names the pin/,
  );
  assert.match(r.of("transaction and receipt"), /^PASS .*every field the SDK reads/);
  assert.match(r.of("finalized lag"), /^PASS .*2 blocks \/ 12 s behind latest/);
  assert.equal(r.lines.at(-1), "ALL CHECKED, ALL PASSED");
});

test(
  "one check it cannot make (no transaction in 50 blocks): NOT CHECKED, exit 3, the last line says how",
  needsDist,
  async () => {
    const r = await run(ALL, node(await loadSdk(), { noTx: true }));
    assert.equal(r.code, 3, r.lines.join("\n"));
    assert.match(r.of("transaction and receipt"), /^NOT CHECKED /);
    assert.equal(
      r.lines.at(-1),
      "NOT CHECKED: transaction and receipt (rerun with --tx <hash> --only-tx)",
    );
  },
);

test("no --proxy and no Multicall3: each NOT CHECKED, never PASS", needsDist, async () => {
  const r = await run(["https://rpc.example"], node(await loadSdk(), { noMulticall: true }));
  assert.equal(r.code, 3, r.lines.join("\n"));
  assert.match(r.of("getStorageAt by hash"), /^NOT CHECKED /);
  assert.match(r.of("Multicall3 at the pin"), /^NOT CHECKED /);
  assert.match(r.lines.at(-1), /--proxy <an ERC-1967 proxy on this chain>/);
});

test(
  "one failure (Frontier at its own head before mapping: getBlockByHash null) is exit 1",
  needsDist,
  async () => {
    const r = await run(ALL, node(await loadSdk(), { byHash: () => null }));
    assert.equal(r.code, 1);
    assert.match(r.of("pin-shaped batch"), /^FAIL /);
    assert.match(r.of("eth_getBlockByHash at the pin"), /^FAIL .*PIN_NOT_HELD/);
    assert.equal(r.lines.at(-1), "FAILED: pin-shaped batch, eth_getBlockByHash at the pin");
  },
);

test(
  "a stated fixed fee the head does not carry FAILs (exit 1); without one, that check is not made",
  needsDist,
  async () => {
    const sdk = await loadSdk();
    const r = await run(
      ["https://rpc.example", "--proxy", PROXY, "--fixed-base-fee", "1"],
      node(sdk),
    );
    assert.equal(r.code, 1);
    assert.match(r.of("fixed base fee"), /^FAIL .*DIFFERS/);
    const without = await run(["https://rpc.example", "--proxy", PROXY], node(sdk));
    assert.equal(without.code, 0, without.lines.join("\n"));
    assert.equal(without.of("fixed base fee"), "");
  },
);

test(
  "eth_blockNumber stepping backwards on fresh connections is informational: PASS, the step and count in its detail and a NOTE",
  needsDist,
  async () => {
    const r = await run(ALL, node(await loadSdk(), { heights: [100, 98, 100] }));
    assert.equal(r.code, 0, r.lines.join("\n"));
    assert.match(
      r.of("eth_blockNumber on fresh connections"),
      /^PASS .*30 answers; 10 below one already seen; largest backwards step 2 blocks/,
    );
    // the NOTE sits in the last summary lines, before the verdict
    assert.equal(
      r.lines.at(-2),
      "NOTE: eth_blockNumber on fresh connections: 10 of 30 reads below a head already seen, largest backwards step 2 blocks: expect refused and retried reads; give the client a second endpoint",
    );
    assert.equal(r.lines.at(-1), "ALL CHECKED, ALL PASSED");
    // never backwards: no NOTE
    const steady = await run(ALL, node(await loadSdk()));
    assert.ok(!steady.lines.some((l) => l.startsWith("NOTE:")), steady.lines.join("\n"));
    // a read that does not answer: FAIL (the check is the 30 reads answering)
    const failing = await run(ALL, node(await loadSdk(), { heights: [100, null] }));
    assert.equal(failing.code, 1);
    assert.match(failing.of("eth_blockNumber on fresh connections"), /^FAIL .*15 errors/);
  },
);

test(
  "an endpoint whose method allowlist refuses eth_getBlockByHash: the check named for it FAILs, every pinned read fails",
  needsDist,
  async () => {
    const r = await run(ALL, node(await loadSdk(), { refuse: ["eth_getBlockByHash"] }));
    assert.equal(r.code, 1);
    assert.match(
      r.of("eth_getBlockByHash at the pin"),
      /^FAIL .*-32601.*every read the SDK pins to a block fails on this endpoint/,
    );
    assert.match(r.lines.at(-1), /^FAILED: .*eth_getBlockByHash at the pin/);
  },
);

test(
  "--tx --only-tx reads that transaction through receiptOf and runs nothing else",
  needsDist,
  async () => {
    const bad = receipt();
    delete bad.logs[0].logIndex;
    const r = await run(
      ["https://rpc.example", "--tx", TX, "--only-tx"],
      node(await loadSdk(), { receipt: bad }),
    );
    assert.equal(r.code, 1);
    const checks = r.lines.filter((l) => /^(PASS|FAIL|NOT CHECKED) /.test(l));
    assert.equal(checks.length, 1, checks.join("\n"));
    assert.match(
      checks[0],
      /^FAIL +transaction and receipt: .*receipt\.logs\[0\]\.logIndex absent/,
    );
  },
);

test(
  "the requested transaction and its block may use different hex case in receipts",
  needsDist,
  async () => {
    const r = await run(
      ["https://rpc.example", "--tx", mixed(TX), "--only-tx"],
      node(await loadSdk(), { receipt: { ...receipt(), blockHash: mixed(receipt().blockHash) } }),
    );
    assert.equal(r.code, 0, r.lines.join("\n"));
    assert.match(r.of("transaction and receipt"), /^PASS .*receiptOf success/);
  },
);

test("a revert for another transaction is not receipt evidence for --tx", needsDist, async () => {
  const other = word(5);
  const r = await run(
    ["https://rpc.example", "--tx", TX, "--only-tx"],
    node(await loadSdk(), { receipt: { ...receipt(), transactionHash: other, status: "0x0" } }),
  );
  assert.equal(r.code, 1);
  assert.ok(
    r.of("transaction and receipt").includes(`receipt.transactionHash is ${other}, not ${TX}`),
  );
  assert.match(r.of("transaction and receipt"), /receiptOf reads nothing it can use/);
});

test(
  "a stringify-able transaction hash is reported as a malformed receipt field",
  needsDist,
  async () => {
    const r = await run(
      ["https://rpc.example", "--tx", TX, "--only-tx"],
      node(await loadSdk(), { receipt: { ...receipt(), transactionHash: [TX] } }),
    );
    assert.equal(r.code, 1);
    assert.match(r.of("transaction and receipt"), /receipt\.transactionHash mistyped/);
  },
);

test("the walk rejects a purported transaction hash that isn't a string", needsDist, async () => {
  const sdk = await loadSdk();
  const fake = node(sdk, { walkTx: [TX] });
  const transactionReads = [];
  const r = await run(["https://rpc.example", "--only-tx"], {
    ...fake,
    fetch: (url, init) => {
      transactionReads.push(
        ...JSON.parse(init.body).filter(({ method }) => method.startsWith("eth_getTransaction")),
      );
      return fake.fetch(url, init);
    },
  });
  assert.equal(r.code, 1);
  assert.match(r.of("transaction and receipt"), /unusable transaction hash/);
  assert.deepEqual(transactionReads, []);
});

test("--tx checks the companion transaction hash and block identity", needsDist, async () => {
  const sdk = await loadSdk();
  const args = ["https://rpc.example", "--tx", TX, "--only-tx"];
  for (const [tx, diagnostic] of [
    [{ ...transaction(), hash: word(5) }, /tx\.hash .* is not /],
    [{ ...transaction(), hash: undefined }, /tx\.hash absent/],
    [{ ...transaction(), hash: [TX] }, /tx\.hash mistyped/],
    [{ ...transaction(), hash: word(0) }, /tx\.hash mistyped/],
    [{ ...transaction(), hash: `0X${TX.slice(2)}` }, /tx\.hash mistyped/],
    [{ ...transaction(), blockHash: undefined }, /tx\.blockHash absent/],
    [{ ...transaction(), blockHash: word(12) }, /tx\.blockHash .* is not /],
  ]) {
    const r = await run(args, node(sdk, { tx }));
    assert.equal(r.code, 1, r.lines.join("\n"));
    assert.match(r.of("transaction and receipt"), diagnostic);
  }
  const mixedTx = { ...transaction(), hash: mixed(TX), blockHash: mixed(transaction().blockHash) };
  assert.equal((await run(args, node(sdk, { tx: mixedTx }))).code, 0);
});

test(
  "a receipt's log must also name the transaction, even in the same block",
  needsDist,
  async () => {
    const r = receipt();
    r.logs[0].transactionHash = word(12);
    const result = await run(
      ["https://rpc.example", "--tx", TX, "--only-tx"],
      node(await loadSdk(), { receipt: r }),
    );
    assert.equal(result.code, 1, result.lines.join("\n"));
    assert.match(
      result.of("transaction and receipt"),
      /receipt\.logs\[0\]\.transactionHash .* is not /,
    );
  },
);

test("an explicit --tx requires a block that lists the transaction", needsDist, async () => {
  const sdk = await loadSdk();
  const args = ["https://rpc.example", "--tx", TX, "--only-tx"];
  for (const [o, diagnostic] of [
    [{ dropReceiptBlock: true }, /receipt block could not be read/],
    [{ refuseReceiptBlock: true }, /receipt block could not be read.*method not allowed/],
    [{ walkTx: word(5) }, /does not list/],
  ]) {
    const result = await run(args, node(sdk, o));
    assert.equal(result.code, 1, result.lines.join("\n"));
    assert.match(result.of("transaction and receipt"), diagnostic);
  }
});

test("--tx requires lowercase 0x; the hex digits may be mixed-case", needsDist, async () => {
  const r = await run(
    ["https://rpc.example", "--tx", `0X${TX.slice(2)}`, "--only-tx"],
    node(await loadSdk()),
  );
  assert.equal(r.code, 2, r.lines.join("\n"));
});

test(
  "send-check exposes transaction values only from a pair matching the signed hash and receipt block",
  needsDist,
  async () => {
    const sdk = await loadSdk();
    const r = receipt();
    delete r.effectiveGasPrice; // send-check would otherwise fall back to the companion transaction's gasPrice
    const read = (tx) =>
      readMinedPair(
        {
          async send(requests) {
            assert.deepEqual(requests, [
              { method: "eth_getTransactionReceipt", params: [TX] },
              { method: "eth_getTransactionByHash", params: [TX] },
            ]);
            return [
              { ok: true, result: r },
              { ok: true, result: tx },
            ];
          },
        },
        TX,
        sdk,
      );
    const data = { ...transaction(), gasPrice: "0x99" };
    for (const tx of [
      { ...data, hash: word(4) },
      { ...data, hash: undefined },
      { ...data, hash: [TX] },
      { ...data, blockHash: undefined },
      { ...data, blockHash: word(3) },
    ]) {
      const pair = await read(tx);
      assert.match(pair.value.problem, /tx\.(hash|blockHash)/);
      assert.ok(
        !("tx" in pair.value),
        "unrelated fields must not be available for mined fee reporting",
      );
    }
    const matching = { ...data, hash: mixed(TX), blockHash: mixed(r.blockHash) };
    const pair = await read(matching);
    assert.deepEqual(pair.value.tx, matching);
    assert.equal(pair.value.verdict.status, "success");
  },
);
