// SPDX-License-Identifier: MIT
// The operator's pre-flight check for a new network: does an RPC endpoint answer the reads the SDK makes, as the SDK
// makes them, the way Geth does? Run it against a network's endpoint before pointing a deployment document at it.
// READ-ONLY: it sends only reads (eth_getBlockByNumber/ByHash, eth_call, eth_getStorageAt, eth_maxPriorityFeePerGas,
// eth_feeHistory, eth_gasPrice, eth_getTransactionCount, eth_getTransactionReceipt, eth_getTransactionByHash,
// eth_estimateGas); never a transaction, never a signature. The probes come from the SDK's own build, so the bytes
// are exactly what the SDK sends (build first: pnpm --filter @efs/sdk build).
//
//   node tools/conformance.mjs <rpc-url> [--fixed-base-fee <wei>] [--proxy <address>] [--dist <dir>] [--out <file>]
//
//   --fixed-base-fee  the chain's fixed base fee (deployment document chain.baseFee.fixed); the fee check then needs
//                     the head's baseFeePerGas to equal it. Left out: the base fee must only be readable.
//   --proxy           an ERC-1967 proxy on this chain (its implementation slot is read by block hash). Left out: that
//                     check is SKIPPED and the pin-shaped batch reads the slot of Multicall3 (any word passes).
//   --dist            the SDK build to take the probes from (default: packages/sdk/dist in this repository).
//   --out             write every request and raw reply there (JSON).
//
// Each check prints PASS, FAIL or SKIPPED; the exit code is 1 when any check FAILs, 2 for a usage error, else 0.
// From the PM's checks of 2026-12-11 (Humanode Testnet 5: the deployless probes, the pin-shaped batch with the pin
// guard's eth_getBlockByHash, the send path's reads). Node built-ins only.
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
export const DEFAULT_DIST = resolve(root, "packages/sdk/dist");

const MULTICALL3 = "0xca11bde05977b3631167028862be2a173976ca11";
const SAFE_FACTORY = "0x914d7fec6aac8cd542e72bca78b30650d45643d7"; // the Safe singleton factory
const IMPL_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc"; // ERC-1967
const EMPTY = "0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470"; // keccak256 of empty code
const GET_BLOCK_NUMBER = "0x42cbb15c"; // Multicall3.getBlockNumber()
const GET_TIMESTAMP = "0x0f28c97d"; // Multicall3.getCurrentBlockTimestamp()

/** The SDK exports the checks use, from its build at `dist`. */
export async function loadSdk(dist = DEFAULT_DIST) {
  const imp = (p) => import(pathToFileURL(resolve(dist, p)).href);
  const [pin, schedule, folders, send, receipt] = await Promise.all([
    imp("deployment/pin.js"),
    imp("actions/schedule.js"),
    imp("files/folders.js"),
    imp("actions/send.js"),
    imp("actions/receipt.js"),
  ]);
  return {
    codehashProbe: pin.codehashProbe,
    SCHEDULE_PROBE: schedule.SCHEDULE_PROBE,
    matchingSchedules: schedule.matchingSchedules,
    principalProbe: folders.principalProbe,
    feesOf: send.feesOf,
    TIP_CEILING: send.TIP_CEILING,
    decodeRevert: send.decodeRevert,
    rpcGasCapOf: send.rpcGasCapOf,
    receiptOf: receipt.receiptOf,
  };
}

const json = (v) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x));
const q = (x) => (typeof x === "string" && /^0x[0-9a-f]+$/i.test(x) ? BigInt(x) : undefined);
const hex = (x) => typeof x === "string" && /^0x[0-9a-f]*$/i.test(x);

/**
 * Run every check against `url`. `fetch` is the transport (default the global one); `sdk` the SDK's exports (default
 * loadSdk(dist)). Returns { results: [{ name, status: "PASS" | "FAIL" | "SKIPPED", detail }], raw, head }.
 */
export async function conformance(o) {
  const url = o.url;
  const fetchImpl = o.fetch ?? globalThis.fetch;
  const sdk = o.sdk ?? (await loadSdk(o.dist));
  const log = o.log ?? ((line) => console.log(line));
  const random = o.random ?? ((n) => `0x${randomBytes(n).toString("hex")}`);
  let id = 0;
  const raw = [];
  const results = [];
  async function batch(calls) {
    const body = calls.map(([method, params]) => ({ jsonrpc: "2.0", id: ++id, method, params }));
    const res = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": "rpc-check/1.0" },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    let out;
    try {
      out = JSON.parse(text);
    } catch {
      out = [];
    }
    raw.push({ request: body, response: out });
    const byId = new Map((Array.isArray(out) ? out : [out]).map((r) => [r?.id, r]));
    return body.map(
      (b) => byId.get(b.id) ?? { error: { code: 0, message: "no answer in the batch" } },
    );
  }
  const check = (name, ok, detail) => {
    const status = ok === "skip" ? "SKIPPED" : ok ? "PASS" : "FAIL";
    results.push({ name, status, detail });
    log(`${status.padEnd(7)} ${name}: ${detail}`);
  };
  const UNUSED = random(20);

  const [latest] = await batch([["eth_getBlockByNumber", ["latest", false]]]);
  const head = latest?.result;
  if (!head || typeof head.hash !== "string") {
    check("latest block", false, json(latest?.error ?? latest?.result ?? null));
    return { results, raw, head: undefined };
  }
  const at = { blockHash: head.hash, requireCanonical: true };
  log(`endpoint ${url}\nhead ${BigInt(head.number)} ${head.hash}\nunused address ${UNUSED}`);

  // ---- the read path: deployless probes and pinned reads

  // 1. SCHEDULE_PROBE, as the SDK sends it (deployless, gas 2,000,000)
  const [sch] = await batch([["eth_call", [{ data: sdk.SCHEDULE_PROBE, gas: "0x1e8480" }, at]]]);
  if (sch.error) check("schedule probe", false, json(sch.error));
  else {
    const w = q(sch.result) ?? -1n;
    const bands = sdk.matchingSchedules(w);
    check(
      "schedule probe",
      sch.result.length === 66 && bands.length > 0,
      `${sch.result.length === 66 ? "one word" : `${(sch.result.length - 2) / 2} bytes`}, reading ${w}, bands ${json(bands)}`,
    );
  }

  // 2. codehashProbe over Multicall3, the Safe factory and an unused address
  const [ch] = await batch([
    ["eth_call", [{ data: sdk.codehashProbe([MULTICALL3, SAFE_FACTORY, UNUSED]) }, at]],
  ]);
  if (ch.error) check("codehash probe", false, json(ch.error));
  else {
    const w = String(ch.result).slice(2).match(/.{64}/g) ?? [];
    const word = (i) => `0x${w[i]}`;
    const code = (i) => !/^0x0{64}$/.test(word(i)) && word(i) !== EMPTY;
    const u = word(3);
    const says = /^0x0{64}$/.test(u)
      ? "zero (no account)"
      : u === EMPTY
        ? "empty-code hash (account exists, no code)"
        : u;
    check(
      "codehash probe",
      w.length === 4 && /^0{64}$/.test(w[0] ?? "") && code(1) && code(2),
      `zero word ${/^0{64}$/.test(w[0] ?? "")}; multicall3 ${word(1)}; safe factory ${word(2)}; unused ${says}`,
    );
  }

  // 3. principalProbe of an unused address: size 0
  const [pr] = await batch([["eth_call", [{ data: sdk.principalProbe(UNUSED).data }, at]]]);
  if (pr.error) check("principal probe", false, json(pr.error));
  else {
    const ok = /^0x[0-9a-f]{192}$/i.test(pr.result) && /^0x0{64}/.test(pr.result);
    const size = ok ? BigInt(`0x${pr.result.slice(66, 130)}`) : -1n;
    check(
      "principal probe",
      ok && size === 0n,
      `${(String(pr.result).length - 2) / 2} bytes, size ${size}`,
    );
  }

  // 4. eth_getStorageAt with the blockHash object at a real recent hash (an ERC-1967 proxy's implementation slot)
  if (!o.proxy) check("getStorageAt by hash object", "skip", "no --proxy given");
  else {
    const [st] = await batch([["eth_getStorageAt", [o.proxy, IMPL_SLOT, at]]]);
    check(
      "getStorageAt by hash object",
      !st.error && /^0x[0-9a-f]{64}$/i.test(st.result) && !/^0x0{64}$/.test(st.result),
      st.error ? json(st.error) : `${o.proxy} implementation slot ${st.result}`,
    );
  }

  // 5. the same eth_call at a real hash and at that block's number
  const call = { to: MULTICALL3, data: GET_TIMESTAMP };
  const [byHash, byNum] = await batch([
    ["eth_call", [call, at]],
    ["eth_call", [call, head.number]],
  ]);
  check(
    "call by hash = by number",
    !byHash.error && !byNum.error && byHash.result === byNum.result,
    `hash ${byHash.result ?? json(byHash.error)}; number ${byNum.result ?? json(byNum.error)}; header timestamp ${BigInt(head.timestamp ?? "0x0")}`,
  );

  // 6. the pin step's batch as the SDK sends it: the pin guard's eth_getBlockByHash FIRST, then a describe-style call,
  //    a storage slot and a 20-address codehash probe, all at the head's hash
  const slotOf = o.proxy ?? MULTICALL3;
  const addrs = [MULTICALL3, SAFE_FACTORY, slotOf, ...Array.from({ length: 17 }, () => random(20))];
  const pinAt = { blockHash: head.hash };
  const shaped = await batch([
    ["eth_getBlockByHash", [head.hash, false]],
    ["eth_call", [{ to: MULTICALL3, data: GET_BLOCK_NUMBER }, pinAt]],
    ["eth_getStorageAt", [slotOf, IMPL_SLOT, pinAt]],
    ["eth_call", [{ data: sdk.codehashProbe(addrs) }, pinAt]],
  ]);
  const errs = shaped.filter((r) => !r || r.error);
  const words = shaped[3]?.result ? (String(shaped[3].result).length - 2) / 64 : 0;
  const guard = shaped[0]?.result;
  check(
    "pin-shaped batch",
    errs.length === 0 &&
      guard?.hash === head.hash &&
      q(guard?.number) === q(head.number) &&
      q(shaped[1]?.result) === q(head.number) &&
      /^0x[0-9a-f]{64}$/i.test(shaped[2]?.result ?? "") &&
      words === addrs.length + 1,
    `${shaped.length} answers, errors ${errs.length}; getBlockByHash ${guard?.hash === head.hash ? "names the pin" : json(guard ?? null)}; block number ${q(shaped[1]?.result)}; probe words ${words}`,
  );

  // ---- the send path's reads (never a send)

  // 7. fee reads, as walletFees sends them: eth_getBlockByNumber latest and eth_maxPriorityFeePerGas in one batch
  const [blk, tip] = await batch([
    ["eth_getBlockByNumber", ["latest", false]],
    ["eth_maxPriorityFeePerGas", []],
  ]);
  const base = q(blk.result?.baseFeePerGas);
  const t = tip.error ? undefined : q(tip.result);
  const priority = t === undefined ? 1_000_000_000n : t > sdk.TIP_CEILING ? sdk.TIP_CEILING : t;
  const fixed = o.fixedBaseFee;
  const fees =
    base === undefined
      ? undefined
      : sdk.feesOf({ baseFee: base, priority, fixed: fixed !== undefined });
  check(
    "fee reads",
    base !== undefined && !tip.error && (fixed === undefined || base === fixed),
    `baseFeePerGas ${base}${fixed === undefined ? "" : ` (stated ${fixed}${base === fixed ? ", equal" : ", DIFFERS: a FIXED_FEE_CHANGED notice"})`}; eth_maxPriorityFeePerGas ${tip.error ? json(tip.error) : t}; SDK fees maxFeePerGas ${fees?.maxFeePerGas} maxPriorityFeePerGas ${fees?.maxPriorityFeePerGas}`,
  );
  // The SDK never reads these two; recorded for the operator only.
  const [fh, gp] = await batch([
    ["eth_feeHistory", ["0x1", "latest", []]],
    ["eth_gasPrice", []],
  ]);
  const next = fh.result?.baseFeePerGas?.at?.(-1);
  log(
    `        (not read by the SDK) eth_feeHistory next base ${q(next)}; eth_gasPrice ${q(gp.result)}`,
  );

  // 8. eth_getTransactionCount at "pending" for an unused address
  const [nonce] = await batch([["eth_getTransactionCount", [UNUSED, "pending"]]]);
  check(
    "nonce pending (unused)",
    !nonce.error && q(nonce.result) === 0n,
    nonce.error ? json(nonce.error) : `${nonce.result}`,
  );

  // 9. receipt and transaction for a random hash: null, no error
  const rnd = random(32);
  const [rc, tx] = await batch([
    ["eth_getTransactionReceipt", [rnd]],
    ["eth_getTransactionByHash", [rnd]],
  ]);
  const none = sdk.receiptOf(rc.result);
  check(
    "random hash: receipt and tx null",
    !rc.error && !tx.error && rc.result === null && tx.result === null && none?.status === "none",
    `receipt ${json(rc.error ?? rc.result)}; tx ${json(tx.error ?? tx.result)}; receiptOf ${none?.status}`,
  );

  // 10. one real transaction from a recent block (walking back at most 50 blocks), read through receiptOf
  let found;
  const top = BigInt(head.number);
  for (let i = 0n; i < 50n && !found && i <= top; i += 10n) {
    const span = Array.from({ length: 10 }, (_, k) => top - i - BigInt(k)).filter((n) => n >= 0n);
    const outs = await batch(
      span.map((n) => ["eth_getBlockByNumber", [`0x${n.toString(16)}`, false]]),
    );
    found = outs.find((x) => x?.result?.transactions?.length)?.result;
  }
  if (!found)
    check("real tx and receipt", "skip", "no transaction in the 50 blocks below the head");
  else {
    const h = found.transactions[0];
    const [r, tr] = await batch([
      ["eth_getTransactionReceipt", [h]],
      ["eth_getTransactionByHash", [h]],
    ]);
    const R = r.result;
    const T = tr.result;
    const s = sdk.receiptOf(R);
    const shape = {
      type: hex(R?.type),
      status: R?.status === "0x1" || R?.status === "0x0",
      gasUsed: hex(R?.gasUsed),
      effectiveGasPrice: hex(R?.effectiveGasPrice),
      blockHash: /^0x[0-9a-f]{64}$/i.test(R?.blockHash ?? ""),
      blockNumber: hex(R?.blockNumber),
      logs: Array.isArray(R?.logs),
      txType: hex(T?.type),
    };
    check(
      "real tx and receipt",
      Object.values(shape).every(Boolean) &&
        (s?.status === "success" || s?.status === "reverted") &&
        R.blockHash === found.hash,
      `block ${BigInt(found.number)} tx ${h}; fields ${json(shape)}; receiptOf ${s?.status}; gasUsed ${q(R?.gasUsed)}; effectiveGasPrice ${q(R?.effectiveGasPrice)}; logs ${R?.logs?.length}; receipt's block is the block's ${R?.blockHash === found.hash}`,
    );
  }

  // 11. eth_estimateGas in the SDK's shape ({ from, to, data }: no gas, no fees), an unused account calling Multicall3
  const [est] = await batch([
    ["eth_estimateGas", [{ from: UNUSED, to: MULTICALL3, data: GET_BLOCK_NUMBER }]],
  ]);
  if (est.error)
    check(
      "estimateGas (zero balance)",
      false,
      `${json(est.error)}; decodeRevert ${json(sdk.decodeRevert(est.error.data))}; rpcGasCapOf ${sdk.rpcGasCapOf(est.error.message)}`,
    );
  else check("estimateGas (zero balance)", q(est.result) !== undefined, `${q(est.result)} gas`);

  return { results, raw, head: { number: head.number, hash: head.hash } };
}

/** The command line: parse, run, print, write --out, and the exit code (0, 1 on any FAIL, 2 on a usage error). */
export async function main(argv, o = {}) {
  const usage =
    "usage: node tools/conformance.mjs <rpc-url> [--fixed-base-fee <wei>] [--proxy <address>] [--dist <dir>] [--out <file>]";
  const err = o.error ?? ((line) => console.error(line));
  const args = { url: undefined };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${a} needs a value`);
      return v;
    };
    try {
      if (a === "--fixed-base-fee") args.fixedBaseFee = BigInt(value());
      else if (a === "--proxy") args.proxy = value().toLowerCase();
      else if (a === "--dist") args.dist = resolve(value());
      else if (a === "--out") args.out = value();
      else if (!a.startsWith("--") && args.url === undefined) args.url = a;
      else throw new Error(`unknown argument ${a}`);
    } catch (e) {
      err(`${e instanceof Error ? e.message : e}\n${usage}`);
      return 2;
    }
  }
  if (!args.url || !/^https?:\/\//i.test(args.url)) {
    err(usage);
    return 2;
  }
  if (args.proxy !== undefined && !/^0x[0-9a-f]{40}$/.test(args.proxy)) {
    err(`--proxy must be an address\n${usage}`);
    return 2;
  }
  const r = await conformance({ ...args, ...o });
  if (args.out) {
    writeFileSync(
      args.out,
      json({
        url: args.url,
        at: new Date().toISOString(),
        head: r.head,
        results: r.results,
        raw: r.raw,
      }),
    );
    (o.log ?? console.log)(`raw replies: ${args.out}`);
  }
  return r.results.some((x) => x.status === "FAIL") || r.head === undefined ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  process.exitCode = await main(process.argv.slice(2));
