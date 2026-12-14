// SPDX-License-Identifier: MIT
// The operator's pre-flight check for a new network: does an RPC endpoint answer the reads the SDK makes, as the SDK
// makes them, the way Geth does? Run it against a network's endpoint before pointing a deployment document at it.
// READ-ONLY: it sends only reads (eth_getBlockByNumber/ByHash, eth_call, eth_getCode, eth_getStorageAt,
// eth_maxPriorityFeePerGas, eth_feeHistory, eth_gasPrice, eth_getTransactionCount, eth_getTransactionReceipt,
// eth_getTransactionByHash, eth_estimateGas, eth_blockNumber); never a transaction, never a signature. The probes and
// the receipt reader come from the SDK's own build, so the bytes are exactly what the SDK sends and reads (build first:
// pnpm --filter @efs/sdk build).
//
//   node tools/conformance.mjs <rpc-url> [--fixed-base-fee <wei>] [--proxy <address>] [--code <address>]
//                              [--tx <hash>] [--only-tx] [--dist <dir>] [--out <file>]
//
//   --fixed-base-fee  the chain's fixed base fee (deployment document chain.baseFee.fixed): adds a check that the
//                     head's baseFeePerGas equals it. Left out, that check is not made (not every chain fixes it).
//   --proxy           an ERC-1967 proxy on this chain: its implementation slot is read by block hash.
//   --code            a contract on this chain, for the code-hash probe when Multicall3 and the Safe factory are absent.
//   --tx              a mined transaction to read through the SDK's receiptOf; without it, the newest one in the 50
//                     blocks below the head.
//   --only-tx         run only the transaction check.
//   --dist            the SDK build to take the probes from (default: packages/sdk/dist in this repository).
//   --out             write every request and raw reply there (JSON).
//
// THREE STATES (PM 2026-12-11): each check is PASS, FAIL or NOT CHECKED, and a check not made never counts as a pass.
// Exit 0 only when every check passed; 1 on any FAIL; 3 when none failed but some were not checked (the last line
// names each and how to make it); 2 for a usage error.
// Two measurements of a load-balanced endpoint (Humanode Testnet 5's behaviour): eth_getBlockByNumber("finalized")
// read 3 times a few seconds apart (its lag behind latest), and 30 eth_blockNumber reads, each on a fresh connection
// (Connection: close), for answers that step backwards (a balancer's backends at different heights). The second is
// informational (PM ruling on #63): it PASSES when its reads answer; a backwards step is in its detail and in a NOTE
// before the last line ("expect refused and retried reads; give the client a second endpoint").
// "eth_getBlockByHash at the pin" is its own check: an endpoint whose method allowlist refuses it fails every read the
// SDK pins to a block (the pin guard), by design.
// From the PM's checks of 2026-12-11 (Humanode Testnet 5: the deployless probes, the pin-shaped batch with the pin
// guard's eth_getBlockByHash, the send path's reads). Node built-ins only. Never run it from CI against a network.
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  isTxHash,
  isWord,
  sameWord,
  transactionIdentityProblems,
} from "./lib/transaction-evidence.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
export const DEFAULT_DIST = resolve(root, "packages/sdk/dist");

const MULTICALL3 = "0xca11bde05977b3631167028862be2a173976ca11";
const SAFE_FACTORY = "0x914d7fec6aac8cd542e72bca78b30650d45643d7"; // the Safe singleton factory
const IMPL_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc"; // ERC-1967
const EMPTY = "0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470"; // keccak256 of empty code
const ZERO = `0x${"0".repeat(64)}`;
const GET_BLOCK_NUMBER = "0x42cbb15c"; // Multicall3.getBlockNumber()
const GET_TIMESTAMP = "0x0f28c97d"; // Multicall3.getCurrentBlockTimestamp()

export const PASS = "PASS";
export const FAIL = "FAIL";
export const NOT_CHECKED = "NOT CHECKED";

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
const isQty = (x) => typeof x === "string" && /^0x(0|[1-9a-f][0-9a-f]*)$/i.test(x);
const isData = (x) => typeof x === "string" && /^0x([0-9a-f]{2})*$/i.test(x);
const isAddress = (x) => typeof x === "string" && /^0x[0-9a-f]{40}$/i.test(x);
const hasCode = (code) => typeof code === "string" && code !== "0x" && code !== "0x0";

/**
 * The fields of a receipt and its transaction that the SDK reads, each absent, null or mistyped one as a problem
 * ("receipt.gasUsed absent"). `R` the eth_getTransactionReceipt result, `T` the eth_getTransactionByHash result,
 * `hash` the transaction's hash.
 */
export function receiptProblems(R, T, hash) {
  const problems = [];
  const field = (where, obj, key, ok, nullOk = false) => {
    if (!obj || typeof obj !== "object") return;
    if (!(key in obj)) problems.push(`${where}.${key} absent`);
    else if (obj[key] === null && !nullOk) problems.push(`${where}.${key} null`);
    else if (!(obj[key] === null && nullOk) && !ok(obj[key]))
      problems.push(`${where}.${key} mistyped (${json(obj[key])})`);
  };
  if (!R || typeof R !== "object")
    problems.push(`receipt ${R === null ? "null" : "not an object"}`);
  else {
    field("receipt", R, "type", isQty);
    field("receipt", R, "status", (x) => x === "0x1" || x === "0x0");
    field("receipt", R, "transactionHash", isTxHash);
    field("receipt", R, "blockHash", isWord);
    field("receipt", R, "blockNumber", isQty);
    field("receipt", R, "gasUsed", isQty);
    field("receipt", R, "cumulativeGasUsed", isQty);
    field("receipt", R, "effectiveGasPrice", isQty);
    field("receipt", R, "contractAddress", isAddress, true);
    field("receipt", R, "logs", Array.isArray);
    if (isTxHash(R.transactionHash) && !sameWord(R.transactionHash, hash))
      problems.push(`receipt.transactionHash is ${R.transactionHash}, not ${hash}`);
    if (Array.isArray(R.logs))
      R.logs.forEach((l, i) => {
        const at = `receipt.logs[${i}]`;
        field(at, l, "blockHash", isWord);
        if (
          isWord(l?.blockHash) &&
          isWord(R.blockHash) &&
          l.blockHash.toLowerCase() !== R.blockHash.toLowerCase()
        )
          problems.push(`${at}.blockHash ${l.blockHash} is not the receipt's ${R.blockHash}`);
        field(at, l, "logIndex", isQty);
        field(at, l, "transactionIndex", isQty);
        field(at, l, "transactionHash", isTxHash);
        if (isTxHash(l?.transactionHash) && !sameWord(l.transactionHash, hash))
          problems.push(`${at}.transactionHash ${l.transactionHash} is not ${hash}`);
        field(at, l, "topics", (x) => Array.isArray(x) && x.every(isWord));
        field(at, l, "data", isData);
      });
  }
  if (!T || typeof T !== "object" || Array.isArray(T))
    problems.push(`transaction ${T === null ? "null" : "not an object"}`);
  else {
    problems.push(...transactionIdentityProblems(T, hash, R?.blockHash));
    field("tx", T, "type", isQty);
    const type = q(T.type);
    // the fee fields by type: legacy (0x0) and access-list (0x1) carry gasPrice; 0x2 and later the 1559 pair
    if (type === 0n || type === 1n) field("tx", T, "gasPrice", isQty);
    else if (type !== undefined) {
      field("tx", T, "maxFeePerGas", isQty);
      field("tx", T, "maxPriorityFeePerGas", isQty);
    }
  }
  return problems;
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * One JSON-RPC request on a connection of its own (no keep-alive agent, Connection: close): a balancer routes each
 * connection afresh. Resolves to the parsed reply, or { error } when the request failed.
 */
export function freshRequest(url, method, params = []) {
  return new Promise((resolve) => {
    const u = new URL(url);
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
    const req = (u.protocol === "https:" ? httpsRequest : httpRequest)(
      u,
      {
        method: "POST",
        agent: false,
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
          connection: "close",
          "user-agent": "rpc-check/1.0",
        },
        timeout: 15_000,
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (c) => {
          text += c;
        });
        res.on("end", () => {
          try {
            resolve(JSON.parse(text));
          } catch {
            resolve({ error: { code: 0, message: `HTTP ${res.statusCode}: not JSON` } });
          }
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("timed out")));
    req.on("error", (e) => resolve({ error: { code: 0, message: e.message } }));
    req.end(body);
  });
}

/**
 * Run every check against `url`. `fetch` is the transport (default the global one); `sdk` the SDK's exports (default
 * loadSdk(dist)). Returns { results: [{ name, status, detail, how? }], raw, head }.
 */
export async function conformance(o) {
  const url = o.url;
  const fetchImpl = o.fetch ?? globalThis.fetch;
  const sdk = o.sdk ?? (await loadSdk(o.dist));
  const log = o.log ?? ((line) => console.log(line));
  const random = o.random ?? ((n) => `0x${randomBytes(n).toString("hex")}`);
  const sleep = o.sleep ?? wait;
  const fresh = o.fresh ?? ((method, params) => freshRequest(url, method, params));
  let id = 0;
  const raw = [];
  const results = [];
  async function batch(calls) {
    const body = calls.map(([method, params]) => ({ jsonrpc: "2.0", id: ++id, method, params }));
    let out = [];
    try {
      const res = await fetchImpl(url, {
        method: "POST",
        headers: { "content-type": "application/json", "user-agent": "rpc-check/1.0" },
        body: JSON.stringify(body),
      });
      out = JSON.parse(await res.text());
    } catch (e) {
      out = { transport: String(e instanceof Error ? e.message : e) };
    }
    raw.push({ request: body, response: out });
    const byId = new Map((Array.isArray(out) ? out : [out]).map((r) => [r?.id, r]));
    return body.map(
      (b) =>
        byId.get(b.id) ?? {
          error: { code: 0, message: out?.transport ?? "no answer in the batch" },
        },
    );
  }
  /**
   * One result: ok true is PASS, false FAIL; `how` given instead makes it NOT CHECKED, with how to make it. `note`, if
   * any, is repeated as a NOTE in the last summary lines (verdict): what a passing check found that the operator acts on.
   */
  const check = (name, ok, detail, how, note) => {
    const status = how !== undefined ? NOT_CHECKED : ok ? PASS : FAIL;
    results.push({
      name,
      status,
      detail,
      ...(how !== undefined ? { how } : {}),
      ...(note !== undefined ? { note } : {}),
    });
    log(`${status.padEnd(11)} ${name}: ${detail}`);
  };
  const UNUSED = random(20);

  const [latest] = await batch([["eth_getBlockByNumber", ["latest", false]]]);
  const head = latest?.result;
  if (!head || !isWord(head.hash) || !isQty(head.number)) {
    check("latest block", false, json(latest?.error ?? latest?.result ?? null));
    return { results, raw, head: undefined };
  }
  const at = { blockHash: head.hash, requireCanonical: true };
  log(`endpoint ${url}\nhead ${BigInt(head.number)} ${head.hash}\nunused address ${UNUSED}`);

  if (!o.onlyTx) {
    // ---- the read path: deployless probes and pinned reads, at the head's hash

    // 1. SCHEDULE_PROBE, as the SDK sends it (deployless, gas 2,000,000): one word in a known schedule's band
    const [sch] = await batch([["eth_call", [{ data: sdk.SCHEDULE_PROBE, gas: "0x1e8480" }, at]]]);
    if (sch.error) check("schedule probe", false, json(sch.error));
    else {
      const w = isWord(sch.result) ? BigInt(sch.result) : undefined;
      const bands = w === undefined ? [] : sdk.matchingSchedules(w);
      check(
        "schedule probe",
        w !== undefined && bands.length > 0,
        w === undefined
          ? `not one word: ${json(sch.result)}`
          : `reading ${w}, bands ${json(bands)}`,
      );
    }

    // 2. codehashProbe: each word agrees with eth_getCode at the same block (code: a hash that is neither 0 nor the
    //    empty-code hash; no code: 0 or the empty-code hash); an unused address has none. Needs one address with code.
    const known = [...new Set([MULTICALL3, SAFE_FACTORY, ...(o.code ? [o.code] : [])])];
    const probed = [...known, UNUSED];
    const outs = await batch([
      ["eth_call", [{ data: sdk.codehashProbe(probed) }, at]],
      ...probed.map((a) => ["eth_getCode", [a, at]]),
    ]);
    const [ch, ...codes] = outs;
    const codeAt = new Map(probed.map((a, i) => [a, codes[i]?.result]));
    const withCode = known.filter((a) => hasCode(codeAt.get(a)));
    if (ch.error || codes.some((c) => c.error))
      check("codehash probe", false, json(ch.error ?? codes.find((c) => c.error)?.error));
    else {
      const words = (String(ch.result).slice(2).match(/.{64}/g) ?? []).map((w) => `0x${w}`);
      const wrong = probed.filter((a, i) => {
        const w = words[i + 1];
        return hasCode(codeAt.get(a)) ? w === ZERO || w === EMPTY : w !== ZERO && w !== EMPTY;
      });
      const shape = words.length === probed.length + 1 && words[0] === ZERO;
      const detail = `${words.length} words; ${probed.map((a, i) => `${a} ${hasCode(codeAt.get(a)) ? "code" : "none"} ${words[i + 1]}`).join("; ")}`;
      if (!shape || wrong.length > 0)
        check(
          "codehash probe",
          false,
          `${shape ? `disagrees with eth_getCode at ${wrong.join(", ")}` : "wrong shape"}; ${detail}`,
        );
      else if (withCode.length === 0)
        check(
          "codehash probe",
          true,
          `no address with code here, so a code hash was never read; ${detail}`,
          "rerun with --code <address of a contract on this chain>",
        );
      else check("codehash probe", true, detail);
    }

    // 3. principalProbe of an unused address: three words, the first 0, size 0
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

    // 4. eth_getStorageAt with the blockHash object (an ERC-1967 proxy's implementation slot, which is set)
    if (!o.proxy)
      check(
        "getStorageAt by hash",
        false,
        "no proxy given",
        "rerun with --proxy <an ERC-1967 proxy on this chain>",
      );
    else {
      const [st] = await batch([["eth_getStorageAt", [o.proxy, IMPL_SLOT, at]]]);
      check(
        "getStorageAt by hash",
        !st.error && isWord(st.result) && st.result !== ZERO,
        st.error ? json(st.error) : `${o.proxy} implementation slot ${st.result}`,
      );
    }

    // 5. the pin step's batch as the SDK sends it: the pin guard's eth_getBlockByHash FIRST, then a to-call, a storage
    //    slot and a 20-address code-hash probe, all at the head's hash. The guard must name the pin.
    const slotOf = o.proxy ?? MULTICALL3;
    const addrs = [
      MULTICALL3,
      SAFE_FACTORY,
      slotOf,
      ...Array.from({ length: 17 }, () => random(20)),
    ];
    const pinAt = { blockHash: head.hash };
    const shaped = await batch([
      ["eth_getBlockByHash", [head.hash, false]],
      ["eth_call", [{ to: MULTICALL3, data: GET_BLOCK_NUMBER }, pinAt]],
      ["eth_getStorageAt", [slotOf, IMPL_SLOT, pinAt]],
      ["eth_call", [{ data: sdk.codehashProbe(addrs) }, pinAt]],
    ]);
    const errs = shaped.filter((r) => r.error);
    const words = shaped[3].result ? (String(shaped[3].result).length - 2) / 64 : 0;
    const guard = shaped[0].result;
    check(
      "pin-shaped batch",
      errs.length === 0 &&
        guard?.hash === head.hash &&
        q(guard?.number) === q(head.number) &&
        isData(shaped[1].result) &&
        isWord(shaped[2].result) &&
        words === addrs.length + 1,
      `${shaped.length} answers, errors ${errs.length}${errs.length ? ` ${json(errs.map((e) => e.error))}` : ""}; getBlockByHash ${guard?.hash === head.hash && q(guard?.number) === q(head.number) ? "names the pin" : json(guard ?? null)}; probe words ${words}`,
    );

    // 5b. the pin guard's own method, BY NAME: every read the SDK pins to a block asks eth_getBlockByHash(pin) first in
    //     its batch, and is refused unless it names the pin. An endpoint whose method allowlist refuses it fails every
    //     pinned read, by design (LIMITATIONS.md, "The pin guard").
    const g0 = shaped[0];
    const names = !g0.error && guard?.hash === head.hash && q(guard?.number) === q(head.number);
    check(
      "eth_getBlockByHash at the pin",
      names,
      g0.error
        ? `${json(g0.error)}: every read the SDK pins to a block fails on this endpoint (its pin guard asks eth_getBlockByHash in each batch); allow the method, or give the client another endpoint`
        : names
          ? `the pin guard's entry names the pin (block ${BigInt(head.number)})`
          : `answered ${json(guard ?? null)} for the head's own hash: every pinned read on this endpoint is refused (PIN_NOT_HELD)`,
    );

    // 6. Multicall3 at the pin: getBlockNumber is the pin's number, and a call by hash answers as by number
    if (!hasCode(codeAt.get(MULTICALL3)))
      check(
        "Multicall3 at the pin",
        false,
        `no code at ${MULTICALL3}`,
        "deploy Multicall3 (its presigned deployment), or rerun on a chain that has it",
      );
    else {
      const call = { to: MULTICALL3, data: GET_TIMESTAMP };
      const [byHash, byNum] = await batch([
        ["eth_call", [call, at]],
        ["eth_call", [call, head.number]],
      ]);
      check(
        "Multicall3 at the pin",
        !byHash.error &&
          !byNum.error &&
          byHash.result === byNum.result &&
          q(shaped[1].result) === q(head.number),
        `getBlockNumber at the pin ${q(shaped[1].result)} (pin ${BigInt(head.number)}); timestamp by hash ${byHash.result ?? json(byHash.error)}, by number ${byNum.result ?? json(byNum.error)}; header ${BigInt(head.timestamp ?? "0x0")}`,
      );
    }

    // ---- a load-balanced endpoint's heads

    // 7. finalized: read with latest 3 times, 3 s apart; its lag behind latest in blocks and seconds, never backwards
    const fin = [];
    for (let i = 0; i < 3; i++) {
      if (i) await sleep(3000);
      const [l, f] = await batch([
        ["eth_getBlockByNumber", ["latest", false]],
        ["eth_getBlockByNumber", ["finalized", false]],
      ]);
      fin.push({ l: l.result, f: f.result, error: l.error ?? f.error });
    }
    const bad = fin.find((x) => x.error || !isQty(x.f?.number) || !isQty(x.l?.number));
    const lags = (bad ? [] : fin).map((x) => ({
      blocks: q(x.l.number) - q(x.f.number),
      seconds: (q(x.l.timestamp) ?? 0n) - (q(x.f.timestamp) ?? 0n),
      f: q(x.f.number),
    }));
    const finBack = lags.some((x, i) => i > 0 && x.f < lags[i - 1].f);
    check(
      "finalized lag",
      !bad && !finBack && lags.every((x) => x.blocks >= 0n),
      bad
        ? `finalized not read: ${json(bad.error ?? bad.f ?? null)}`
        : `${lags.map((x) => `${x.blocks} blocks / ${x.seconds} s behind latest (finalized ${x.f})`).join("; ")}${finBack ? "; finalized went BACKWARDS" : ""}`,
    );

    // 8. eth_blockNumber 30 times, each on a fresh connection, 200 ms apart: the largest backwards step, and how many
    //    answers were below one already seen
    const seen = [];
    const errors = [];
    for (let i = 0; i < 30; i++) {
      if (i) await sleep(200);
      const r = await fresh("eth_blockNumber", []);
      if (r?.error || !isQty(r?.result)) errors.push(r?.error ?? r?.result ?? null);
      else seen.push(BigInt(r.result));
    }
    let top = -1n;
    let below = 0;
    let step = 0n;
    for (const n of seen) {
      if (n < top) {
        below++;
        if (top - n > step) step = top - n;
      } else top = n;
    }
    // Informational (PM ruling on #63, (a)): a balancer whose backends sit at different heights is a fact about the
    // endpoint, which the SDK handles (the read floor and the estimate gate refuse a backend behind, and retry); the
    // check passes when its reads answer, and a backwards step is a NOTE for the operator.
    const range = seen.length
      ? `${seen.reduce((a, b) => (b < a ? b : a))}..${seen.reduce((a, b) => (b > a ? b : a))}`
      : "none";
    check(
      "eth_blockNumber on fresh connections",
      errors.length === 0,
      `${seen.length} answers${errors.length ? `, ${errors.length} errors (${json(errors[0])})` : ""}; ${below} below one already seen; largest backwards step ${step} blocks; range ${range}`,
      undefined,
      below
        ? `${below} of ${seen.length + errors.length} reads below a head already seen, largest backwards step ${step} blocks: expect refused and retried reads; give the client a second endpoint`
        : undefined,
    );

    // ---- the send path's reads (never a send)

    // 9. fee reads, as walletFees sends them: eth_getBlockByNumber latest and eth_maxPriorityFeePerGas in one batch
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
      base !== undefined && !tip.error,
      `baseFeePerGas ${base}; eth_maxPriorityFeePerGas ${tip.error ? json(tip.error) : t}; SDK fees maxFeePerGas ${fees?.maxFeePerGas} maxPriorityFeePerGas ${fees?.maxPriorityFeePerGas}`,
    );
    if (fixed !== undefined)
      check(
        "fixed base fee",
        base === fixed,
        `head ${base}, stated ${fixed}${base === fixed ? ", equal" : ", DIFFERS: a send would carry a FIXED_FEE_CHANGED notice"}`,
      );
    // The SDK never reads these two; recorded for the operator only.
    const [fh, gp] = await batch([
      ["eth_feeHistory", ["0x1", "latest", []]],
      ["eth_gasPrice", []],
    ]);
    const next = fh.result?.baseFeePerGas?.at?.(-1);
    log(
      `            (not read by the SDK) eth_feeHistory next base ${q(next)}; eth_gasPrice ${q(gp.result)}`,
    );

    // 10. eth_getTransactionCount at "pending" for an unused address
    const [nonce] = await batch([["eth_getTransactionCount", [UNUSED, "pending"]]]);
    check(
      "nonce pending (unused)",
      !nonce.error && q(nonce.result) === 0n,
      nonce.error ? json(nonce.error) : `${nonce.result}`,
    );

    // 11. receipt and transaction for a random hash: null, no error
    const rnd = random(32);
    const [rc, tx] = await batch([
      ["eth_getTransactionReceipt", [rnd]],
      ["eth_getTransactionByHash", [rnd]],
    ]);
    const none = sdk.receiptOf(rc.result, rnd);
    check(
      "random hash: receipt and tx null",
      !rc.error && !tx.error && rc.result === null && tx.result === null && none?.status === "none",
      `receipt ${json(rc.error ?? rc.result)}; tx ${json(tx.error ?? tx.result)}; receiptOf ${none?.status}`,
    );
  }

  // 12. a mined transaction (--tx, else the newest in the 50 blocks below the head) through the SDK's receiptOf: every
  //     field the SDK reads present and well typed, and its block holds it
  let hash = o.tx;
  let block;
  if (hash === undefined) {
    const top = BigInt(head.number);
    for (let i = 0n; i < 50n && !block && i <= top; i += 10n) {
      const span = Array.from({ length: 10 }, (_, k) => top - i - BigInt(k)).filter(
        (n) => n >= 0n && n > top - 50n,
      );
      const found = (
        await batch(span.map((n) => ["eth_getBlockByNumber", [`0x${n.toString(16)}`, false]]))
      ).find((x) => Array.isArray(x?.result?.transactions) && x.result.transactions.length)?.result;
      if (found) [hash, block] = [found.transactions[0], found];
    }
  }
  if (hash === undefined && !block)
    check(
      "transaction and receipt",
      false,
      "no transaction in the 50 blocks below the head",
      "rerun with --tx <hash> --only-tx",
    );
  else if (!isTxHash(hash))
    check("transaction and receipt", false, `unusable transaction hash: ${json(hash)}`);
  else {
    const [r, tr] = await batch([
      ["eth_getTransactionReceipt", [hash]],
      ["eth_getTransactionByHash", [hash]],
    ]);
    const R = r.result;
    const T = tr.result;
    const seen = sdk.receiptOf(R, hash);
    let blockReply;
    if (!block && seen?.at && isQty(R?.blockNumber)) {
      [blockReply] = await batch([["eth_getBlockByNumber", [R.blockNumber, false]]]);
      block = blockReply.result;
    }
    const problems = [
      ...(r.error ? [`eth_getTransactionReceipt ${json(r.error)}`] : []),
      ...(tr.error ? [`eth_getTransactionByHash ${json(tr.error)}`] : []),
      ...receiptProblems(R, T, hash),
    ];
    if (seen?.status !== "success" && seen?.status !== "reverted")
      problems.push(`receiptOf reads ${seen?.status ?? "nothing it can use"}`);
    if (!block)
      problems.push(
        `receipt block could not be read${blockReply?.error ? `: ${json(blockReply.error)}` : ""}`,
      );
    else {
      if (seen?.at && !sameWord(block.hash, seen.at.blockHash))
        problems.push(
          `block ${seen.at.blockNumber} is ${json(block.hash)}, not the receipt's ${seen.at.blockHash}`,
        );
      if (!(Array.isArray(block.transactions) && block.transactions.some((x) => sameWord(x, hash))))
        problems.push(`block ${json(block.hash)} does not list ${hash}`);
    }
    check(
      "transaction and receipt",
      problems.length === 0,
      `tx ${hash}${o.tx ? "" : " (found by the walk)"}; receiptOf ${seen?.status} at ${seen?.at?.blockNumber}; type ${R?.type}; logs ${R?.logs?.length}${problems.length ? `; ${problems.join("; ")}` : "; every field the SDK reads is present and well typed"}`,
    );
  }

  if (!o.onlyTx) {
    // 13. eth_estimateGas in the SDK's shape ({ from, to, data }: no gas, no fees), an unused account, to Multicall3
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
  }

  return { results, raw, head: { number: head.number, hash: head.hash } };
}

/**
 * The summary line and the exit code: 0 all passed, 1 any FAIL, 3 none failed but some not checked. `notes`: one NOTE
 * line per check that carries one (an informational finding), printed just before the summary line.
 */
export function verdict(results) {
  const failed = results.filter((r) => r.status === FAIL);
  const unchecked = results.filter((r) => r.status === NOT_CHECKED);
  const notes = results.filter((r) => r.note).map((r) => `NOTE: ${r.name}: ${r.note}`);
  const notChecked = `NOT CHECKED: ${unchecked.map((r) => `${r.name} (${r.how})`).join("; ")}`;
  if (failed.length)
    return {
      code: 1,
      notes,
      line: `FAILED: ${failed.map((r) => r.name).join(", ")}${unchecked.length ? `\n${notChecked}` : ""}`,
    };
  if (unchecked.length) return { code: 3, notes, line: notChecked };
  return { code: 0, notes, line: "ALL CHECKED, ALL PASSED" };
}

/** The command line: parse, run, print, write --out, and the exit code (verdict's, or 2 for a usage error). */
export async function main(argv, o = {}) {
  const usage =
    "usage: node tools/conformance.mjs <rpc-url> [--fixed-base-fee <wei>] [--proxy <address>] [--code <address>] [--tx <hash>] [--only-tx] [--dist <dir>] [--out <file>]";
  const err = o.error ?? ((line) => console.error(line));
  const log = o.log ?? ((line) => console.log(line));
  const args = { url: undefined };
  const address = (v, flag) => {
    if (!isAddress(v)) throw new Error(`${flag} must be an address`);
    return v.toLowerCase();
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${a} needs a value`);
      return v;
    };
    try {
      if (a === "--fixed-base-fee") args.fixedBaseFee = BigInt(value());
      else if (a === "--proxy") args.proxy = address(value(), a);
      else if (a === "--code") args.code = address(value(), a);
      else if (a === "--tx") {
        args.tx = value();
        if (!isTxHash(args.tx)) throw new Error("--tx must be a nonzero transaction hash");
      } else if (a === "--only-tx") args.onlyTx = true;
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
    log(`raw replies: ${args.out}`);
  }
  const v = verdict(r.results);
  for (const line of [...v.notes, ...v.line.split("\n")]) log(line);
  return v.code;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  process.exitCode = await main(process.argv.slice(2));
