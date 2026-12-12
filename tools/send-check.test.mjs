// SPDX-License-Identifier: MIT
// tools/send-check.mjs against local anvil nodes only (ports 18931, 18932; 18939 is left unused, as an endpoint that
// never answers). Keys come from anvil's public development mnemonic. Needs the SDK built (`pnpm --filter @efs/sdk
// build`) and anvil on PATH or in ~/.foundry/bin. Run: node --test tools/send-check.test.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { toHex } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { coinText, endpointParts, hideSecrets, parseCli, readKeyFile } from "./send-check.mjs";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const TOOL = join(ROOT, "tools/send-check.mjs");
const MNEMONIC = "test test test test test test test test test test test junk";
const MULTICALL3 = "0xcA11bde05977b3631167028862bE2a173976CA11";
/** A stand-in for Multicall3's getBlockNumber(): NUMBER PUSH0 MSTORE PUSH1 32 PUSH0 RETURN (any selector). */
const BLOCK_NUMBER_CODE = "0x435f5260205ff3";
const LIVE = "--i-understand-this-is-a-live-network";
const MOVING = { port: 18931, chainId: 31337 };
const FIXED = { port: 18932, chainId: 14853, baseFee: 715_000_000_000_000n };
const DEAD_RPC = "http://127.0.0.1:18939";
const ANVIL = existsSync(join(homedir(), ".foundry/bin/anvil"))
  ? join(homedir(), ".foundry/bin/anvil")
  : "anvil";

const dir = mkdtempSync(join(tmpdir(), "send-check-test-"));
const keyOf = (i) => {
  const a = mnemonicToAccount(MNEMONIC, { addressIndex: i });
  return { key: toHex(a.getHdKey().privateKey), address: a.address.toLowerCase() };
};
const MAIN = keyOf(3);
const POOR = keyOf(4);
const FIXED_KEY = keyOf(5);
const BAD_KEY = `0x${"f".repeat(64)}`; // over the curve order: no account
function keyFile(name, text, mode = 0o600) {
  const p = join(dir, name);
  writeFileSync(p, text, { mode });
  chmodSync(p, mode);
  return p;
}
const MAIN_FILE = keyFile("main.key", `${MAIN.key}\n`);
const POOR_FILE = keyFile("poor.key", ` ${POOR.key} `);
const FIXED_FILE = keyFile("fixed.key", FIXED_KEY.key);

async function rpc(port, method, params = []) {
  const res = await fetch(`http://127.0.0.1:${port}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const j = await res.json();
  if (j.error) throw new Error(`${method}: ${j.error.message}`);
  return j.result;
}
const nonceOf = async (port, a) =>
  BigInt(await rpc(port, "eth_getTransactionCount", [a, "latest"]));

const nodes = [];
async function startAnvil(port, args) {
  const child = spawn(ANVIL, ["--port", String(port), "--silent", ...args], { stdio: "ignore" });
  nodes.push(child);
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) throw new Error(`anvil on ${port} exited (${child.exitCode})`);
    try {
      await rpc(port, "eth_chainId");
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  throw new Error(`anvil on ${port} did not start`);
}

/** Run the tool; `whileRunning` (optional) is polled every 100 ms until it exits. */
function run(args, whileRunning) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [TOOL, ...args], {
      cwd: dir,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += d;
    });
    child.stderr.on("data", (d) => {
      stderr += d;
    });
    const timer = whileRunning
      ? setInterval(() => {
          whileRunning().catch(() => {});
        }, 100)
      : undefined;
    child.on("close", (code) => {
      if (timer) clearInterval(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

let outN = 0;
const outPath = () => join(dir, `record-${++outN}.json`);
const base = (node, file = MAIN_FILE) => [
  "--rpc",
  `http://127.0.0.1:${node.port}`,
  "--chain-id",
  String(node.chainId),
  "--key-file",
  file,
];

/** No form of the key in stdout, stderr or the record. */
function assertNoKey(r, key, out) {
  const hex = key.slice(2);
  const texts = [r.stdout, r.stderr, out && existsSync(out) ? readFileSync(out, "utf8") : ""];
  for (const t of texts) {
    assert.ok(!t.toLowerCase().includes(hex.toLowerCase()), "the key appears in the output");
  }
}

before(async () => {
  await startAnvil(MOVING.port, ["--chain-id", String(MOVING.chainId)]);
  await startAnvil(FIXED.port, [
    "--base-fee",
    String(FIXED.baseFee),
    "--chain-id",
    String(FIXED.chainId),
    "--hardfork",
    "shanghai",
    "--gas-limit",
    "60000000",
  ]);
  for (const n of [MOVING, FIXED])
    await rpc(n.port, "anvil_setCode", [MULTICALL3, BLOCK_NUMBER_CODE]);
});

after(() => {
  for (const n of nodes) n.kill();
  rmSync(dir, { recursive: true, force: true });
});

describe("arguments", () => {
  test("no chain id, no endpoint or no key file is a usage error (2)", async () => {
    assert.equal((await run([])).code, 2);
    assert.equal((await run(["--rpc", DEAD_RPC, "--key-file", MAIN_FILE])).code, 2);
    assert.equal((await run(["--chain-id", "1", "--key-file", MAIN_FILE])).code, 2);
    assert.equal((await run(["--rpc", DEAD_RPC, "--chain-id", "1"])).code, 2);
    assert.equal((await run([...base(MOVING), "--chain-id", "0x7a69"])).code, 2);
  });

  test("a key passed as an argument is refused as usage and never echoed", async () => {
    for (const args of [
      [...base(MOVING), "--private-key", MAIN.key],
      [...base(MOVING), MAIN.key],
      [...base(MOVING), `--key=${MAIN.key}`],
    ]) {
      const r = await run(args);
      assert.equal(r.code, 2);
      assertNoKey(r, MAIN.key);
    }
  });

  test("the parser takes only the documented options", () => {
    const p = parseCli([...base(MOVING), "--fixed-base-fee", "715000000000000", "--yes"]);
    assert.equal(p.chainId, 31337);
    assert.equal(p.fixedBaseFee, 715_000_000_000_000n);
    assert.equal(p.send, false);
    assert.throws(() => parseCli([...base(MOVING), "--fixed-base-fee", "0x10"]));
  });

  test("coin text has 18 decimals and names no coin", () => {
    assert.equal(coinText(20_020_000_000_000_000n), "0.02002 coin");
    assert.equal(coinText(10n ** 18n), "1 coin");
    assert.equal(coinText(1n), "0.000000000000000001 coin");
    assert.equal(coinText(0n), "0 coin");
  });
});

describe("guards", () => {
  test("--send without the live flag refuses before any read", async () => {
    const before = await nonceOf(MOVING.port, MAIN.address);
    const r = await run([
      "--rpc",
      DEAD_RPC,
      "--chain-id",
      "31337",
      "--key-file",
      MAIN_FILE,
      "--send",
      "--yes",
    ]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /i-understand-this-is-a-live-network/);
    assert.match(r.stderr, /Nothing was sent\./);
    assert.doesNotMatch(`${r.stdout}${r.stderr}`, /RPC|unavailable|fetch/i);
    // and against a live node, nothing moves
    const r2 = await run([...base(MOVING), "--send", "--yes", "--out", outPath()]);
    assert.equal(r2.code, 1);
    assert.equal(await nonceOf(MOVING.port, MAIN.address), before);
  });

  test("a key file that is not mode 600 exactly is refused, with the chmod to fix it", async () => {
    for (const mode of [0o644, 0o640, 0o400, 0o700]) {
      const f = keyFile(`mode-${mode.toString(8)}.key`, MAIN.key, mode);
      const r = await run([...base(MOVING, f), "--out", outPath()]);
      assert.equal(r.code, 1, `mode ${mode.toString(8)}`);
      assert.match(r.stderr, new RegExp(`chmod 600 ${f.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
      assertNoKey(r, MAIN.key);
    }
  });

  test("a symlink, a missing file or a key without 0x is refused", async () => {
    const link = join(dir, "link.key");
    symlinkSync(MAIN_FILE, link);
    assert.throws(() => readKeyFile(link), /symbolic link|regular file/);
    assert.throws(() => readKeyFile(join(dir, "missing.key")), /ENOENT|cannot be opened/);
    const bare = keyFile("bare.key", MAIN.key.slice(2));
    assert.throws(() => readKeyFile(bare), /0x/);
    try {
      readKeyFile(bare);
    } catch (e) {
      assert.ok(!String(e.message).includes(MAIN.key.slice(2)));
    }
    const k = readKeyFile(MAIN_FILE);
    assert.equal(k.address.toLowerCase(), MAIN.address);
    assert.ok(!JSON.stringify(Object.keys(k)).includes("key"), "no key field on the result");
  });

  test("redact hides the key, in either case and with or without 0x (key hidden)", () => {
    const k = readKeyFile(MAIN_FILE);
    const hex = MAIN.key.slice(2);
    for (const t of [`a ${MAIN.key} b`, `a${hex.toUpperCase()}b`, `{"k":"0X${hex}"}`])
      assert.ok(!k.redact(t).toLowerCase().includes(hex), t.slice(0, 4));
    assert.match(k.redact(MAIN.key), /\[key hidden\]/);
  });

  test("a key that is no secp256k1 key is refused without echoing it (a forced signer error)", async () => {
    const f = keyFile("bad.key", BAD_KEY);
    const out = outPath();
    const r = await run([...base(MOVING, f), "--out", out]);
    assert.equal(r.code, 1);
    assertNoKey(r, BAD_KEY, out);
  });

  test("an endpoint that never answers fails without the key in any output (a forced RPC error)", async () => {
    const out = outPath();
    const r = await run([
      "--rpc",
      DEAD_RPC,
      "--chain-id",
      "31337",
      "--key-file",
      MAIN_FILE,
      "--out",
      out,
    ]);
    assert.equal(r.code, 1);
    assertNoKey(r, MAIN.key, out);
    assert.ok(existsSync(out), "the record is written on a failure too");
  });

  test("an endpoint's credentials, path and query are never shown; credentials go as Basic auth", async () => {
    // anvil serves only "/", so the live read carries a query; the dead endpoint's URL carries a path too
    const secretUrl = `http://us3r:pa55word@127.0.0.1:${MOVING.port}/?apikey=k3y`;
    const out = outPath();
    const r = await run([
      "--rpc",
      secretUrl,
      "--chain-id",
      "31337",
      "--key-file",
      MAIN_FILE,
      "--out",
      out,
    ]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(
      r.stdout,
      /Endpoint: +http:\/\/127\.0\.0\.1:18931 \(credentials, path and query hidden\)/,
    );
    const dead = `http://us3r:pa55word@127.0.0.1:18939/s3cretpath?apikey=k3y`;
    const out2 = outPath();
    const r2 = await run([
      "--rpc",
      dead,
      "--chain-id",
      "31337",
      "--key-file",
      MAIN_FILE,
      "--out",
      out2,
    ]);
    assert.equal(r2.code, 1);
    for (const [x, file] of [
      [r, out],
      [r2, out2],
    ]) {
      const all = `${x.stdout}${x.stderr}${readFileSync(file, "utf8")}`;
      for (const secret of ["us3r", "pa55word", "s3cretpath", "apikey", "k3y"])
        assert.ok(!all.includes(secret), secret);
    }
    const p = endpointParts(secretUrl, "http://127.0.0.1:18931");
    assert.equal(p.url, `http://127.0.0.1:${MOVING.port}/?apikey=k3y`);
    assert.equal(
      endpointParts(dead, "http://127.0.0.1:18939").url,
      "http://127.0.0.1:18939/s3cretpath?apikey=k3y",
    );
    assert.equal(p.auth, `Basic ${Buffer.from("us3r:pa55word").toString("base64")}`);
    assert.deepEqual(endpointParts("http://127.0.0.1:8545", "http://127.0.0.1:8545").secrets, []);
    const said = hideSecrets(p.secrets, `fetch: ${secretUrl} (${p.url}) us3r:pa55word`);
    for (const secret of ["us3r", "pa55word", "apikey", "k3y"])
      assert.ok(!said.includes(secret), secret);
  });

  test("a wrong --chain-id refuses before signing", async () => {
    const before = await nonceOf(MOVING.port, MAIN.address);
    const out = outPath();
    const r = await run([
      "--rpc",
      `http://127.0.0.1:${MOVING.port}`,
      "--chain-id",
      "31338",
      "--key-file",
      MAIN_FILE,
      "--send",
      LIVE,
      "--yes",
      "--out",
      out,
    ]);
    assert.equal(r.code, 1);
    // The tool's own check, before the SDK pool's (which would refuse too, as CHAIN_MISMATCH).
    assert.match(r.stderr, /serves chain 31337, not --chain-id 31338/);
    assert.doesNotMatch(r.stdout, /Signed transaction/);
    assert.equal(await nonceOf(MOVING.port, MAIN.address), before);
    assertNoKey(r, MAIN.key, out);
  });

  test("a dry run reads, computes and prints everything, and sends nothing", async () => {
    const before = await nonceOf(MOVING.port, MAIN.address);
    const out = outPath();
    const r = await run([...base(MOVING), "--out", out]);
    assert.equal(r.code, 0, r.stderr);
    for (const word of [
      /Endpoint: +http:\/\/127\.0\.0\.1:18931/,
      /Chain id: +31337/,
      new RegExp(`Sender: +${MAIN.address}`, "i"),
      /Balance: /,
      /Nonce \(pending\): /,
      /Estimate: /,
      /Gas limit: /,
      /Max fee per gas: /,
      /Priority fee per gas: /,
      /Worst-case cost: .* coin/,
      /This spends real funds if this network is a main network\./,
      /moving/,
      /Nothing was sent\./,
    ])
      assert.match(r.stdout, word);
    assert.equal(await nonceOf(MOVING.port, MAIN.address), before);
    const rec = JSON.parse(readFileSync(out, "utf8"));
    assert.equal(rec.mode, "dry-run");
    assert.equal(rec.sent, false);
    assertNoKey(r, MAIN.key, out);
  });

  test("no contract at Multicall3 refuses: the check is a contract call", async () => {
    await rpc(MOVING.port, "anvil_setCode", [MULTICALL3, "0x"]);
    try {
      const r = await run([...base(MOVING), "--out", outPath()]);
      assert.equal(r.code, 1);
      assert.match(r.stderr, /no contract/i);
    } finally {
      await rpc(MOVING.port, "anvil_setCode", [MULTICALL3, BLOCK_NUMBER_CODE]);
    }
  });

  test("a balance under the worst-case cost refuses before signing", async () => {
    await rpc(MOVING.port, "anvil_setBalance", [POOR.address, "0x1"]);
    const before = await nonceOf(MOVING.port, POOR.address);
    const out = outPath();
    const r = await run([...base(MOVING, POOR_FILE), "--send", LIVE, "--yes", "--out", out]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /balance .* is less than the worst-case cost/i);
    assert.match(r.stderr, /Nothing was sent\./);
    assert.equal(await nonceOf(MOVING.port, POOR.address), before);
    assertNoKey(r, POOR.key, out);
  });

  test("a send from a non-terminal without --yes refuses", async () => {
    const before = await nonceOf(MOVING.port, MAIN.address);
    const r = await run([...base(MOVING), "--send", LIVE, "--out", outPath()]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /not a terminal/);
    assert.match(r.stderr, /Nothing was sent\./);
    assert.equal(await nonceOf(MOVING.port, MAIN.address), before);
  });
});

describe("sends (local anvil)", () => {
  test("a full send on a moving-fee chain mines with status 1, at the SDK's fees, and reaches finality", async () => {
    const { feesOf } = await import("../packages/sdk/dist/actions/send.js");
    const before = await nonceOf(MOVING.port, MAIN.address);
    const out = outPath();
    const r = await run([...base(MOVING), "--send", LIVE, "--yes", "--out", out], () =>
      rpc(MOVING.port, "anvil_mine", ["0x10"]),
    );
    assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`);
    assert.equal(await nonceOf(MOVING.port, MAIN.address), before + 1n);
    const rec = JSON.parse(readFileSync(out, "utf8"));
    assert.equal(rec.mode, "send");
    assert.equal(rec.receipt.status, "0x1");
    assert.equal(rec.verdict.status, "success");
    assert.equal(rec.final.reached, true);
    assert.equal(rec.feeRule, "moving");
    const tx = await rpc(MOVING.port, "eth_getTransactionByHash", [rec.txHash]);
    assert.equal(tx.type, "0x2");
    assert.equal(tx.to.toLowerCase(), MULTICALL3.toLowerCase());
    assert.equal(tx.input, "0x42cbb15c");
    assert.equal(BigInt(tx.value), 0n);
    // The SDK's fee step for the block the fees were read at: 2 × its base fee + the node's tip.
    const block = await rpc(MOVING.port, "eth_getBlockByNumber", [rec.fees.block, false]);
    const tip = BigInt(await rpc(MOVING.port, "eth_maxPriorityFeePerGas"));
    const want = feesOf({ baseFee: BigInt(block.baseFeePerGas), priority: tip });
    assert.equal(BigInt(tx.maxFeePerGas), want.maxFeePerGas);
    assert.equal(BigInt(tx.maxPriorityFeePerGas), want.maxPriorityFeePerGas);
    for (const f of [
      "type",
      "gasPrice",
      "maxFeePerGas",
      "maxPriorityFeePerGas",
      "effectiveGasPrice",
      "gasUsed",
      "cumulativeGasUsed",
      "status",
      "logs",
    ])
      assert.match(r.stdout, new RegExp(`${f}`), f);
    assert.match(r.stdout, /send → receipt: [\d.]+ s/);
    assert.match(r.stdout, /receipt → final: [\d.]+ s/);
    assertNoKey(r, MAIN.key, out);
  });

  test("the fixed-fee rehearsal (Humanode shape) signs the latest base fee plus the tip, never doubled", async () => {
    const { feesOf } = await import("../packages/sdk/dist/actions/send.js");
    const out = outPath();
    const r = await run(
      [
        ...base(FIXED, FIXED_FILE),
        "--fixed-base-fee",
        String(FIXED.baseFee),
        "--send",
        LIVE,
        "--yes",
        "--out",
        out,
      ],
      () => rpc(FIXED.port, "anvil_mine", ["0x10"]),
    );
    assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stdout, /fixed/);
    const rec = JSON.parse(readFileSync(out, "utf8"));
    assert.equal(rec.feeRule, "fixed");
    const tx = await rpc(FIXED.port, "eth_getTransactionByHash", [rec.txHash]);
    const block = await rpc(FIXED.port, "eth_getBlockByNumber", [rec.fees.block, false]);
    const tip = BigInt(await rpc(FIXED.port, "eth_maxPriorityFeePerGas"));
    const want = feesOf({ baseFee: BigInt(block.baseFeePerGas), priority: tip, fixed: true });
    assert.equal(BigInt(tx.maxFeePerGas), want.maxFeePerGas);
    assert.equal(BigInt(tx.maxPriorityFeePerGas), want.maxPriorityFeePerGas);
    assert.equal(rec.verdict.status, "success");
    assertNoKey(r, FIXED_KEY.key, out);
  });

  test("sent but not final within the bound exits 3", async () => {
    const out = outPath();
    const r = await run([
      ...base(MOVING),
      "--send",
      LIVE,
      "--yes",
      "--final-timeout",
      "2",
      "--out",
      out,
    ]);
    assert.equal(r.code, 3, `${r.stdout}\n${r.stderr}`);
    assert.match(`${r.stdout}${r.stderr}`, /not final within 2 s/);
    const rec = JSON.parse(readFileSync(out, "utf8"));
    assert.equal(rec.sent, true);
    assert.equal(rec.final.reached, false);
    // let it finalize so later tests start clean
    await rpc(MOVING.port, "anvil_mine", ["0x50"]);
  });

  test("sent but no receipt within the bound exits 3", async () => {
    await rpc(MOVING.port, "evm_setAutomine", [false]);
    try {
      const r = await run([
        ...base(MOVING),
        "--send",
        LIVE,
        "--yes",
        "--receipt-timeout",
        "2",
        "--out",
        outPath(),
      ]);
      assert.equal(r.code, 3, `${r.stdout}\n${r.stderr}`);
      assert.match(`${r.stdout}${r.stderr}`, /no receipt within 2 s/);
    } finally {
      await rpc(MOVING.port, "evm_setAutomine", [true]);
      await rpc(MOVING.port, "anvil_mine", ["0x50"]);
    }
  });
});
