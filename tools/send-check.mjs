#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// send-check: an OPT-IN live send check, run by hand by the project owner only, with his own key file. Pointed at a
// live network it SPENDS REAL FUNDS (one small transaction). Nothing in CI or in any other tool runs it.
//
// Why: before the first real write on a Frontier/Substrate EVM chain (Humanode), confirm that the node accepts a
// user-signed type 2 transaction signed exactly the way the SDK signs one for a local account, and see what the node
// reports back for a type 2 contract call. Fees: on a fixed-fee chain, max fee = the latest block's base fee + the
// node's eth_maxPriorityFeePerGas (0 there); elsewhere 2 × the base fee + the tip.
//
// What it sends: one zero-value type 2 transaction from the key's address to Multicall3
// (0xcA11bde05977b3631167028862bE2a173976CA11) calling getBlockNumber() (0x42cbb15c), about 22,400 gas.
//
// It reuses the SDK's own pieces from packages/sdk/dist (build it first: pnpm --filter @efs/sdk build): the endpoint
// pool and its per-endpoint chain check (chain/pool.js createPool, onEndpoint; chain/rpc.js httpPort, endpointOrigin),
// the estimate (actions/send.js estimate), the gas limit rule (actions/gaslimit.js gasLimitOf), the fee step
// (actions/send.js feesFrom, from the same one-endpoint batch of pending nonce, latest block and tip the SDK's
// local-account send makes), the receipt wait and verdict (actions/receipt.js waitForReceipt, receiptOf) and the
// finalized-block read (chain/basis.js getBlock, as reconcile reads it). Signing is viem's local account, the
// LocalAccountLike the SDK is handed, with the SDK's exact transaction shape.
//
// Guards: nothing is sent without both --send and --i-understand-this-is-a-live-network (the client seed's LIVE_FLAG);
// without them it is a dry run that does every read and the fee computation, prints them, and stops before signing.
// No chain id is built in: --chain-id is required and must equal the node's eth_chainId. The key comes only from
// --key-file (a regular file you own, mode 600 exactly, holding a 0x-prefixed 32-byte hex key) and is never printed,
// logged, written or put in an error. Before a send it prints what it will do, refuses a balance under the worst-case
// cost, and asks you to type the chain id (or takes --yes; a non-terminal without --yes refuses).
//
// Exit codes: 0 sent, mined with status 1 and final (a dry run: every check passed); 1 any failure or refusal; 2 usage;
// 3 sent, but no receipt or no finality within the bound.
//
//   node tools/send-check.mjs --rpc <url> --chain-id <n> --key-file <path> [--fixed-base-fee <wei>]
//       [--send --i-understand-this-is-a-live-network [--yes]] [--out <path>]
//       [--receipt-timeout <s>] [--final-timeout <s>]
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { keccak256 } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { transactionIdentityProblems } from "./lib/transaction-evidence.mjs";

/** The client seed's LIVE_FLAG (client-v2 tools/seed/seed.ts), word for word. */
export const LIVE_FLAG = "i-understand-this-is-a-live-network";
export const MULTICALL3 = "0xcA11bde05977b3631167028862bE2a173976CA11";
/** getBlockNumber() */
export const SELECTOR = "0x42cbb15c";
const READ_TIMEOUT_MS = 10_000;
const FINAL_POLL_MS = 1000;
const WEI_PER_COIN = 10n ** 18n;

const USAGE = `Usage: node tools/send-check.mjs --rpc <url> --chain-id <n> --key-file <path> [options]

  --rpc <url>              the node's JSON-RPC endpoint (http or https)
  --chain-id <n>           the chain you mean (decimal); must equal the node's eth_chainId
  --key-file <path>        a file you own, mode 600, holding a 0x-prefixed 32-byte hex private key
  --fixed-base-fee <wei>   state that this chain's base fee is fixed (decimal wei, as a deployment document's
                           chain.baseFee.fixed): max fee = latest base fee + tip. Omitted: the moving (EIP-1559) rule,
                           max fee = 2 x latest base fee + tip
  --send                   sign and send (needs --${LIVE_FLAG} too); without it, a dry run
  --${LIVE_FLAG}
  --yes                    do not ask for the chain id before sending
  --out <path>             the JSON record (default ./send-check-<chain id>-<time>.json; never overwritten)
  --receipt-timeout <s>    how long to wait for the receipt (default 120)
  --final-timeout <s>      how long to wait for the finalized block to reach it (default 300)

Pointed at a live network, --send spends real funds. Exit: 0 ok, 1 failure or refusal, 2 usage, 3 sent but not final.`;

export class UsageError extends Error {}
/** A refusal: nothing was signed or sent (the message says so). */
class Refusal extends Error {}

const looksLikeKey = (s) => /(?:0x)?[0-9a-fA-F]{64}/.test(s);

/**
 * The command line, checked. Throws UsageError, never echoing an argument's value (a value given in the wrong place
 * may be a key).
 */
export function parseCli(argv) {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: false,
      options: {
        rpc: { type: "string" },
        "chain-id": { type: "string" },
        "key-file": { type: "string" },
        "fixed-base-fee": { type: "string" },
        out: { type: "string" },
        "receipt-timeout": { type: "string" },
        "final-timeout": { type: "string" },
        send: { type: "boolean", default: false },
        [LIVE_FLAG]: { type: "boolean", default: false },
        yes: { type: "boolean", default: false },
        help: { type: "boolean", default: false },
      },
    }));
  } catch (e) {
    const what =
      e?.code === "ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL"
        ? "a stray argument"
        : e?.code === "ERR_PARSE_ARGS_INVALID_OPTION_VALUE"
          ? "an option without its value, or a value where none is taken"
          : "an unknown option";
    throw new UsageError(
      `${what} (not echoed: a value in the wrong place may be a key; the key is read only from --key-file)`,
    );
  }
  if (values.help) return { help: true };
  if (values.rpc === undefined) throw new UsageError("--rpc <url> is required");
  let url;
  try {
    url = new URL(values.rpc);
  } catch {
    throw new UsageError("--rpc is not a URL (not echoed)");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:")
    throw new UsageError("--rpc must be an http or https URL");
  const chainId = values["chain-id"];
  if (chainId === undefined)
    throw new UsageError("--chain-id <n> is required: no chain is built in");
  if (!/^[1-9]\d*$/.test(chainId) || !Number.isSafeInteger(Number(chainId)))
    throw new UsageError("--chain-id is a positive decimal integer");
  if (values["key-file"] === undefined) throw new UsageError("--key-file <path> is required");
  if (looksLikeKey(values["key-file"]))
    throw new UsageError(
      "--key-file names a path; its value looks like a key, so it is not used or echoed",
    );
  const fixed = values["fixed-base-fee"];
  if (fixed !== undefined && !/^(?:0|[1-9]\d*)$/.test(fixed))
    throw new UsageError("--fixed-base-fee is a decimal number of wei");
  const seconds = (name, d) => {
    const v = values[name];
    if (v === undefined) return d;
    if (!/^[1-9]\d*$/.test(v) || Number(v) > 86_400)
      throw new UsageError(`--${name} is a whole number of seconds, 1 to 86400`);
    return Number(v);
  };
  return {
    help: false,
    rpc: values.rpc,
    chainId: Number(chainId),
    keyFile: values["key-file"],
    fixedBaseFee: fixed === undefined ? undefined : BigInt(fixed),
    out: values.out,
    receiptTimeoutS: seconds("receipt-timeout", 120),
    finalTimeoutS: seconds("final-timeout", 300),
    send: values.send,
    live: values[LIVE_FLAG],
    yes: values.yes,
  };
}

/**
 * The account in `path`: { address, signTransaction, redact }. The file must be a regular file (not a link), owned by
 * this user, mode 600 exactly, holding a 0x-prefixed 32-byte hex key (whitespace trimmed). Every error names the file,
 * never its contents. The key stays inside the account; `redact` replaces it in any text.
 */
export function readKeyFile(path) {
  const p = resolve(path);
  const refuse = (why) => new Refusal(`--key-file ${p} ${why}. Nothing was read from it.`);
  let st;
  try {
    st = lstatSync(p);
  } catch (e) {
    throw refuse(`cannot be opened (${e?.code ?? "unreadable"})`);
  }
  if (st.isSymbolicLink()) throw refuse("is a symbolic link; pass the regular file itself");
  if (!st.isFile()) throw refuse("is not a regular file");
  let fd;
  try {
    fd = openSync(p, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch (e) {
    throw refuse(`cannot be opened (${e?.code ?? "unreadable"})`);
  }
  let text;
  try {
    const f = fstatSync(fd);
    if (!f.isFile()) throw refuse("is not a regular file");
    const uid = process.getuid?.();
    if (uid !== undefined && f.uid !== uid)
      throw refuse(`is owned by uid ${f.uid}, not by you (uid ${uid}); use a key file you own`);
    const mode = f.mode & 0o7777;
    if (mode !== 0o600)
      throw refuse(`has mode ${mode.toString(8)}, not 600; fix it with: chmod 600 ${p}`);
    text = readFileSync(fd, "utf8").trim();
  } finally {
    closeSync(fd);
  }
  if (!/^0x[0-9a-fA-F]{64}$/.test(text))
    throw new Refusal(
      `--key-file ${p} does not hold a 0x-prefixed 32-byte hex private key (0x and 64 hex digits). Its contents are not shown.`,
    );
  const hex = text.slice(2).toLowerCase();
  let account;
  try {
    account = privateKeyToAccount(`0x${hex}`);
  } catch {
    throw new Refusal(
      `--key-file ${p} does not hold a usable secp256k1 private key. Its contents are not shown.`,
    );
  }
  const pattern = new RegExp(hex, "gi");
  return {
    address: account.address,
    signTransaction: (tx) => account.signTransaction(tx),
    redact: (s) => String(s).replace(pattern, "[key hidden]"),
  };
}

/** A wei amount in the chain's coin, 18 decimals, no coin name assumed: "0.02002 coin". */
export function coinText(wei) {
  const whole = wei / WEI_PER_COIN;
  const frac = (wei % WEI_PER_COIN).toString().padStart(18, "0").replace(/0+$/, "");
  return `${whole}${frac ? `.${frac}` : ""} coin`;
}

/**
 * The endpoint, split for use: `url` without its credentials (fetch refuses a URL with them, and names the whole URL in
 * its error), `auth`, the Basic authorization header they become, `secrets`, every part of it that may hold a key
 * (credentials, path, query), hidden in any output, and `shown`, what is printed: the SDK's endpointOrigin (scheme
 * and host), saying what was hidden.
 */
export function endpointParts(rpc, origin) {
  const u = new URL(rpc);
  const clean = new URL(rpc);
  clean.username = "";
  clean.password = "";
  const creds = u.username !== "" || u.password !== "";
  const rest = (u.pathname !== "/" ? u.pathname : "") + u.search + u.hash;
  // A bare origin is no secret: only an endpoint with credentials, a path or a query is hidden.
  const secrets = [
    ...(creds || rest ? [rpc] : []),
    ...(creds ? [`${u.username}:${u.password}`, u.username, u.password] : []),
    ...(rest ? [clean.href, rest] : []),
  ].filter((x) => x.length > 0);
  const hidden = [...(creds ? ["credentials"] : []), ...(rest ? ["path and query"] : [])];
  return {
    url: clean.href,
    auth: creds
      ? `Basic ${Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString("base64")}`
      : undefined,
    secrets: [...new Set(secrets)].sort((a, b) => b.length - a.length),
    shown: hidden.length ? `${origin} (${hidden.join(", ")} hidden)` : origin,
  };
}

/** Text with every one of `secrets` replaced. */
export const hideSecrets = (secrets, s) =>
  secrets.reduce((t, x) => t.split(x).join("[hidden]"), String(s));

async function loadSdk() {
  const dist = new URL("../packages/sdk/dist/", import.meta.url);
  const at = (p) => import(new URL(p, dist).href);
  try {
    const [send, gaslimit, receipt, pool, rpc, basis, hex, errors] = await Promise.all([
      at("actions/send.js"),
      at("actions/gaslimit.js"),
      at("actions/receipt.js"),
      at("chain/pool.js"),
      at("chain/rpc.js"),
      at("chain/basis.js"),
      at("core/hex.js"),
      at("core/errors.js"),
    ]);
    if (typeof send.feesFrom !== "function")
      throw new Error("this SDK build does not export feesFrom");
    return { ...send, ...gaslimit, ...receipt, ...pool, ...rpc, ...basis, ...hex, ...errors };
  } catch (e) {
    throw new Refusal(
      `the SDK build in packages/sdk/dist could not be loaded (${e instanceof Error ? e.message : e}); run pnpm --filter @efs/sdk build first`,
    );
  }
}

const dec = (v) => {
  if (typeof v !== "string" || !/^0x[0-9a-fA-F]+$/.test(v)) return undefined;
  return BigInt(v);
};

/** Read the signed transaction and its receipt together. Only expose mined transaction fields for a correlated pair. */
export async function readMinedPair(s, txHash, sdk) {
  const [r, t] = await s.send([
    { method: "eth_getTransactionReceipt", params: [txHash] },
    { method: "eth_getTransactionByHash", params: [txHash] },
  ]);
  const isRecord = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
  if (!r?.ok || !t?.ok || !isRecord(r.result) || !isRecord(t.result))
    return {
      ok: false,
      retryElsewhere: true,
      reason: sdk.reason(
        "RPC_ERROR",
        "transient",
        "the receipt or the transaction was not answered",
      ),
    };
  const verdict = sdk.receiptOf(r.result, txHash);
  const problems = verdict?.at
    ? transactionIdentityProblems(t.result, txHash, verdict.at.blockHash)
    : ["no readable mined receipt matches the signed transaction"];
  return problems.length
    ? { ok: true, value: { receipt: r.result, problem: problems.join("; ") } }
    : { ok: true, value: { receipt: r.result, tx: t.result, verdict } };
}

async function main(argv) {
  let redact = (s) => String(s);
  let keyRedact = (s) => String(s);
  const out = (s = "") => process.stdout.write(`${redact(s)}\n`);
  const err = (s) => process.stderr.write(`${redact(s)}\n`);

  let cli;
  try {
    cli = parseCli(argv);
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    err(`send-check: ${e.message}\n\n${USAGE}`);
    return 2;
  }
  if (cli.help) {
    out(USAGE);
    return 0;
  }
  const { secrets } = endpointParts(cli.rpc, "rpc");
  redact = (s) => keyRedact(hideSecrets(secrets, s));
  if (cli.send && !cli.live) {
    err(
      `send-check: --send also needs --${LIVE_FLAG}: pointed at a live network, this spends real funds. Nothing was read. Nothing was sent.`,
    );
    return 1;
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const outPath = resolve(cli.out ?? `send-check-${cli.chainId}-${stamp}.json`);
  if (existsSync(outPath)) {
    err(`send-check: --out ${outPath} already exists; a record is never overwritten.`);
    return 2;
  }

  const record = {
    schema: "efs-send-check/1",
    startedAt: new Date().toISOString(),
    mode: cli.send ? "send" : "dry-run",
    chainId: cli.chainId,
    feeRule: cli.fixedBaseFee === undefined ? "moving" : "fixed",
    ...(cli.fixedBaseFee === undefined ? {} : { statedFixedBaseFee: cli.fixedBaseFee }),
    to: MULTICALL3,
    data: SELECTOR,
    sent: false,
  };
  let code = 1;
  try {
    code = await check(cli, record, out, (r) => {
      keyRedact = r;
    });
  } catch (e) {
    const message = redact(e instanceof Error ? e.message : String(e));
    record.error = message;
    if (e instanceof Refusal) {
      err(`send-check: refused: ${message}`);
      if (!record.sent) err("Nothing was sent.");
    } else {
      err(`send-check: failed: ${message}`);
      err(
        record.sent
          ? `The transaction ${record.txHash} may be out: check it before sending again.`
          : "Nothing was sent.",
      );
    }
    code = 1;
  } finally {
    record.exitCode = code;
    record.endedAt = new Date().toISOString();
    const json = JSON.stringify(record, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2);
    try {
      writeFileSync(outPath, `${redact(json)}\n`, { flag: "wx", mode: 0o644 });
      out(`Record: ${outPath}`);
    } catch (e) {
      err(`send-check: the record could not be written to ${outPath} (${e?.code ?? e})`);
    }
  }
  return code;
}

/** Every read, the fee step, the guards, and (with --send) the send and the waits. Returns the exit code. */
async function check(cli, record, out, setRedact) {
  const sdk = await loadSdk();
  const key = readKeyFile(cli.keyFile);
  setRedact(key.redact);
  const from = key.address;
  record.sender = from;

  const ep = endpointParts(cli.rpc, sdk.endpointOrigin(cli.rpc));
  const shown = ep.shown;
  const port = sdk.httpPort(ep.url, {
    label: sdk.endpointOrigin(cli.rpc),
    ...(ep.auth
      ? {
          fetch: (input, init) =>
            fetch(input, { ...init, headers: { ...init.headers, authorization: ep.auth } }),
        }
      : {}),
  });
  record.endpoint = shown;

  // The chain id the operator named, read back from the node before anything else.
  const [idOut] = await port.send([{ method: "eth_chainId", params: [] }], {
    timeoutMs: READ_TIMEOUT_MS,
  });
  if (!idOut?.ok)
    throw new Refusal(
      `eth_chainId from ${shown} failed: ${idOut?.reason.detail ?? idOut?.reason.code ?? "no answer"}`,
    );
  const nodeChain = dec(idOut.result);
  record.nodeChainId = nodeChain;
  if (nodeChain !== BigInt(cli.chainId))
    throw new Refusal(
      `${shown} serves chain ${nodeChain ?? String(idOut.result)}, not --chain-id ${cli.chainId}; nothing was signed`,
    );

  // A stand-in for the SDK's client: the pool (which checks the chain id again before each read) and the one fact the
  // fee step reads from a deployment document, chain.baseFee.fixed, stated by the operator or absent.
  const pool = sdk.createPool(cli.chainId, [port], READ_TIMEOUT_MS);
  const ctx = {
    deployment: {
      chain: {
        txGasCap: sdk.TX_GAS_CAP,
        blockGasLimit: null,
        ...(cli.fixedBaseFee === undefined ? {} : { fixedBaseFee: cli.fixedBaseFee }),
      },
    },
    _internal: { pool },
  };
  const need = (r, what) => {
    if (!r.ok) throw new Refusal(`${what}: ${r.reason.detail ?? r.reason.code}`);
    return r.value;
  };
  const bad = (detail) => ({
    ok: false,
    retryElsewhere: true,
    reason: sdk.reason("RPC_ERROR", "transient", detail),
  });

  const state = need(
    await sdk.onEndpoint(pool, async (s) => {
      const [code, call, balance] = await s.send([
        { method: "eth_getCode", params: [MULTICALL3, "latest"] },
        { method: "eth_call", params: [{ to: MULTICALL3, data: SELECTOR }, "latest"] },
        { method: "eth_getBalance", params: [from, "latest"] },
      ]);
      for (const o of [code, call, balance])
        if (!o?.ok)
          return {
            ok: false,
            retryElsewhere: true,
            reason: o?.reason ?? sdk.reason("RPC_UNAVAILABLE", "transient"),
          };
      const wei = sdk.quantityOf(balance.result);
      if (wei === undefined) return bad("eth_getBalance answered no quantity");
      return { ok: true, value: { code: code.result, call: call.result, balance: wei } };
    }),
    "reading Multicall3 and the balance",
  );
  if (typeof state.code !== "string" || state.code === "0x" || state.code === "0x0")
    throw new Refusal(
      `there is no contract at Multicall3 (${MULTICALL3}) on this chain: the check is a contract call, not a transfer`,
    );
  const callBlock = dec(state.call);
  record.balance = state.balance;
  record.getBlockNumber = callBlock;

  // The estimate gate (chain/basis.ts sendAtHead) judges the endpoint's head against a plan's basis: this check's
  // plan is read at the endpoint's latest block, as a save's plan is read at its basis.
  const head = need(
    await sdk.onEndpoint(pool, (s) => sdk.getBlock(s, "latest")),
    "reading the latest block",
  );
  const basis = {
    chainId: cli.chainId,
    blockNumber: head.number,
    blockHash: head.hash,
    timestamp: head.timestamp,
    executionSet: "0x",
    endpoint: "send-check",
  };
  const est = await sdk.estimate(ctx, {
    account: from,
    ledger: MULTICALL3,
    calldata: SELECTOR,
    basis,
  });
  if ("revert" in est)
    throw new Refusal(`the estimate reverts (${est.revert.error ?? est.revert.selector})`);
  if (!("gas" in est)) throw new Refusal(`no gas estimate: ${est.unknown}`);
  const limit = sdk.gasLimitOf({ reservoir: false, cap: sdk.TX_GAS_CAP, estimate: est.gas });
  if (!limit.ok) throw new Refusal(limit.detail);
  record.estimate = est.gas;
  record.gasLimit = limit.gas;

  // The SDK's local-account fee step (send.ts): one endpoint, one batch of the pending nonce, the latest block and the
  // node's tip, then feesFrom.
  const step = need(
    await sdk.onEndpoint(pool, async (s) => {
      const [n, block, tip] = await s.send([
        { method: "eth_getTransactionCount", params: [from, "pending"] },
        { method: "eth_getBlockByNumber", params: ["latest", false] },
        { method: "eth_maxPriorityFeePerGas", params: [] },
      ]);
      if (!n?.ok)
        return {
          ok: false,
          retryElsewhere: true,
          reason: sdk.reason("RPC_UNAVAILABLE", "transient"),
        };
      const nonce = sdk.quantityOf(n.result);
      if (nonce === undefined || nonce > BigInt(Number.MAX_SAFE_INTEGER))
        return bad("the account's pending nonce is not a quantity");
      const f = sdk.feesFrom(ctx, block, tip, {});
      if (!f.ok) return f;
      const b = block.result;
      return {
        ok: true,
        value: {
          nonce: Number(nonce),
          ...f.value,
          block: b.number,
          blockBaseFee: b.baseFeePerGas,
          nodeTip: tip?.ok ? tip.result : `no answer (${tip?.reason?.detail ?? "none"})`,
        },
      };
    }),
    "reading the nonce and fees",
  );
  const worst = limit.gas * step.maxFeePerGas;
  record.nonce = step.nonce;
  record.fees = {
    block: step.block,
    blockBaseFee: step.blockBaseFee,
    nodeTip: step.nodeTip,
    maxFeePerGas: step.maxFeePerGas,
    maxPriorityFeePerGas: step.maxPriorityFeePerGas,
    notices: step.notices.map((n) => ({ code: n.code, detail: n.detail })),
  };
  record.worstCaseWei = worst;

  const wei = (w) => `${w} wei (${sdk.gweiText(w)})`;
  out(`send-check: ${cli.send ? "SEND" : "dry run"}`);
  out(`  Endpoint:              ${shown}`);
  out(`  Chain id:              ${cli.chainId} (the node's eth_chainId agrees)`);
  out(`  Sender:                ${from}`);
  out(`  Balance:               ${coinText(state.balance)} (${state.balance} wei)`);
  out(`  Nonce (pending):       ${step.nonce}`);
  out(`  Call:                  ${MULTICALL3} getBlockNumber() = ${SELECTOR}, value 0`);
  out(`  eth_call answers:      ${callBlock ?? String(state.call)}`);
  out(`  Estimate:              ${est.gas} gas`);
  out(
    `  Gas limit:             ${limit.gas} gas (the SDK's rule: estimate x 1.25, at most ${sdk.TX_GAS_CAP})`,
  );
  out(
    `  Fee rule:              ${
      cli.fixedBaseFee === undefined
        ? "moving (EIP-1559; no --fixed-base-fee): max fee = 2 x latest base fee + tip"
        : `fixed (--fixed-base-fee ${cli.fixedBaseFee} stated by you): max fee = latest base fee + tip`
    }`,
  );
  out(`  Latest block:          ${dec(step.block)} base fee ${wei(dec(step.blockBaseFee) ?? 0n)}`);
  out(
    `  Node's tip answer:     ${dec(step.nodeTip) !== undefined ? wei(dec(step.nodeTip)) : step.nodeTip}`,
  );
  out(`  Max fee per gas:       ${wei(step.maxFeePerGas)}`);
  out(`  Priority fee per gas:  ${wei(step.maxPriorityFeePerGas)}`);
  for (const n of step.notices)
    out(
      `  Notice ${n.code}: ${n.detail}${n.code === "FIXED_FEE_CHANGED" ? " (here, the stated figure is your --fixed-base-fee)" : ""}`,
    );
  out(`  Worst-case cost:       ${coinText(worst)} (${worst} wei = gas limit x max fee)`);
  out("This spends real funds if this network is a main network.");

  if (state.balance < worst)
    throw new Refusal(
      `the balance (${coinText(state.balance)}) is less than the worst-case cost (${coinText(worst)}); nothing was signed`,
    );
  if (!cli.send) {
    out(`Dry run: every check passed. To send, add --send --${LIVE_FLAG}.`);
    out("Nothing was sent.");
    return 0;
  }

  if (!cli.yes) {
    if (!process.stdin.isTTY)
      throw new Refusal("stdin is not a terminal: pass --yes to send without the prompt");
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    let answer;
    try {
      answer = await rl.question(
        `Type the chain id (${cli.chainId}) to send; anything else stops: `,
      );
    } catch {
      throw new Refusal("not confirmed (the prompt was closed)");
    } finally {
      rl.close();
    }
    if (answer.trim() !== String(cli.chainId)) throw new Refusal("not confirmed");
  }

  // The SDK's local-account transaction (send.ts sendPlan): type 2, its fees, its limit, value 0.
  const signed = await key
    .signTransaction({
      type: "eip1559",
      chainId: cli.chainId,
      nonce: step.nonce,
      to: MULTICALL3,
      data: SELECTOR,
      gas: limit.gas,
      maxFeePerGas: step.maxFeePerGas,
      maxPriorityFeePerGas: step.maxPriorityFeePerGas,
      value: 0n,
    })
    .catch(() => {
      throw new Refusal("signing failed");
    });
  const txHash = keccak256(signed);
  record.txHash = txHash;
  out(`Signed transaction hash: ${txHash}`);

  let lost = false;
  const sentAt = Date.now();
  record.sent = true; // from here it may be out
  record.sentAt = new Date(sentAt).toISOString();
  const sent = await sdk.onEndpoint(pool, async (s) => {
    const o = await s.request("eth_sendRawTransaction", [signed]);
    if (!o.ok && o.kind === "transport") lost = true;
    return o.ok
      ? { ok: true, value: o.result }
      : { ok: false, retryElsewhere: o.kind === "transport", reason: o.reason };
  });
  if (!sent.ok) {
    const said = sent.reason.detail ?? sent.reason.code;
    if (!lost && !/already known|known transaction/i.test(said)) {
      record.sent = false;
      record.sendRefused = said;
      out(`The node refused eth_sendRawTransaction: ${said}`);
      throw new Refusal(`the node refused the transaction (${said})`);
    }
    out(`eth_sendRawTransaction: ${said}; the transaction may be out, waiting for its receipt`);
  } else if (String(sent.value).toLowerCase() !== txHash) {
    out(`Note: the node answered hash ${String(sent.value)}, not the signed ${txHash}`);
    record.nodeHash = sent.value;
  }

  const seen = await sdk.waitForReceipt(ctx, txHash, {}, cli.receiptTimeoutS * 1000);
  if (!seen || seen.status === "none") {
    out(
      `Sent, but no receipt within ${cli.receiptTimeoutS} s: look up ${txHash} before sending again.`,
    );
    record.receipt = null;
    return 3;
  }
  const receiptAt = Date.now();
  const mined = need(
    await sdk.onEndpoint(pool, (s) => readMinedPair(s, txHash, sdk)),
    "reading the mined transaction",
  );
  const { verdict } = mined;
  record.receipt = mined.receipt;
  record.verdict = verdict
    ? {
        status: verdict.status,
        ...(verdict.at
          ? { blockNumber: verdict.at.blockNumber, blockHash: verdict.at.blockHash }
          : {}),
      }
    : { status: "unreadable" };
  record.secondsToReceipt = (receiptAt - sentAt) / 1000;
  const at = verdict?.at;
  record.final = { reached: false };
  if (mined.problem) throw new Error(mined.problem);
  record.tx = mined.tx;

  const field = (o, k, fee) => {
    if (!(k in o) || o[k] === null) return "(absent)";
    const v = dec(o[k]);
    if (v === undefined) return String(o[k]);
    return fee ? `${v} (${sdk.gweiText(v)})` : `${v} (${o[k]})`;
  };
  out("Transaction as mined (eth_getTransactionByHash):");
  for (const [k, fee] of [
    ["type", false],
    ["nonce", false],
    ["gas", false],
    ["gasPrice", true],
    ["maxFeePerGas", true],
    ["maxPriorityFeePerGas", true],
    ["value", false],
    ["blockNumber", false],
  ])
    out(`  ${k.padEnd(22)} ${field(mined.tx, k, fee)}`);
  out("Receipt (eth_getTransactionReceipt):");
  for (const [k, fee] of [
    ["type", false],
    ["gasPrice", true],
    ["maxFeePerGas", true],
    ["maxPriorityFeePerGas", true],
    ["effectiveGasPrice", true],
    ["gasUsed", false],
    ["cumulativeGasUsed", false],
    ["status", false],
  ])
    out(`  ${k.padEnd(22)} ${field(mined.receipt, k, fee)}`);
  out(
    `  ${"logs".padEnd(22)} ${Array.isArray(mined.receipt.logs) ? mined.receipt.logs.length : "(absent)"}`,
  );
  const used = dec(mined.receipt.gasUsed);
  const price = dec(mined.receipt.effectiveGasPrice) ?? dec(mined.tx.gasPrice);
  if (used !== undefined && price !== undefined) {
    record.costWei = used * price;
    out(`  Charged:               ${coinText(used * price)} (gasUsed x effectiveGasPrice)`);
  }
  out(`  receiptOf verdict:     ${record.verdict.status}`);
  out(`  send → receipt: ${record.secondsToReceipt.toFixed(1)} s`);

  // Finality, as reconcile reads it: eth_getBlockByNumber("finalized") at or past the receipt's block.
  const deadline = receiptAt + cli.finalTimeoutS * 1000;
  let lastFinal;
  for (;;) {
    const f = await sdk.onEndpoint(pool, (s) => sdk.getBlock(s, "finalized"));
    if (f.ok) {
      lastFinal = f.value.number;
      if (f.value.number >= at.blockNumber) break;
    } else lastFinal = `unread (${f.reason.detail ?? f.reason.code})`;
    if (Date.now() >= deadline) {
      record.final = { reached: false, lastFinalized: lastFinal };
      out(
        `Sent and mined in block ${at.blockNumber}, but not final within ${cli.finalTimeoutS} s (finalized: ${lastFinal}).`,
      );
      return 3;
    }
    await new Promise((r) => setTimeout(r, FINAL_POLL_MS));
  }
  const finalAt = Date.now();
  // Still the block the receipt named, now that it is final.
  const canon = need(
    await sdk.onEndpoint(pool, (s) => sdk.getBlock(s, at.blockNumber)),
    "reading the receipt's block",
  );
  record.final = {
    reached: true,
    finalizedBlock: lastFinal,
    secondsReceiptToFinal: (finalAt - receiptAt) / 1000,
    canonical: canon.hash === at.blockHash,
  };
  out(
    `  receipt → final: ${((finalAt - receiptAt) / 1000).toFixed(1)} s (finalized block ${lastFinal})`,
  );
  if (canon.hash !== at.blockHash)
    throw new Error(
      `block ${at.blockNumber} is now ${canon.hash}, not the receipt's ${at.blockHash}`,
    );
  if (verdict.status !== "success") {
    out("Final, but the transaction reverted (status 0).");
    return 1;
  }
  out("Sent, mined with status 1, and final.");
  return 0;
}

const isMain = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  const code = await main(process.argv.slice(2)).catch((e) => {
    // Not reached with the key in hand (main catches everything after reading it); still, never the stack's values.
    process.stderr.write(`send-check: ${e instanceof Error ? e.name : "error"}\n`);
    return 1;
  });
  process.exitCode = code;
}
