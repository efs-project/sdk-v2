// SPDX-License-Identifier: MIT
// What a part sent past its deadline costs (PM question, 2026-12-04). With EIP-1193 the wallet signs and broadcasts in
// one step, so a prompt left open past a part's deadline can still go out: the SDK has handed the request over and
// cannot stop it. The kernel refuses it (E_EXPIRED, LedgerIngress.prepareNative) right after hashing the actions,
// before any fold, quote or storage write, so the transaction should burn its intrinsic and calldata gas and little
// more. This measures it against the same part sent in time, for a small part and a chunked one, and checks the SDK's
// answer (never COMMITTED) and that Send again plans anew and commits once. Account 117 of anvil's public development
// mnemonic.
import { readFileSync } from "node:fs";
import { decodeErrorResult, hexToBytes, type Hex as ViemHex } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { createWriter, memoryJournal } from "../../src/actions/index.ts";
import { createEfs } from "../../src/client.ts";
import type { Address, Hex } from "../../src/core/hex.ts";
import { planCreateFile } from "../../src/files/entries.ts";
import type { ParentRef } from "../../src/files/folders.ts";
import { ledgerAbi } from "../../src/generated/abis.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8"));
const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
const me = mnemonicToAccount("test test test test test test test test test test test junk", {
  addressIndex: 117,
});
const ME = me.address.toLowerCase() as Hex;
const home: ParentRef = { kind: "home", address: ME as Address };

async function rpc(method: string, params: unknown[] = []): Promise<unknown> {
  const res = await fetch(fixture.rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const j = (await res.json()) as { result?: unknown; error?: { code: number; message: string } };
  if (j.error) throw Object.assign(new Error(j.error.message), { code: j.error.code });
  return j.result;
}

type Receipt = { status: string; gasUsed: string; transactionHash: string };
type Tx = { input: string; gas: string };
const latestTimestamp = async () =>
  BigInt(
    ((await rpc("eth_getBlockByNumber", ["latest", false])) as { timestamp: string }).timestamp,
  );

/**
 * A wallet over the fixture node. With `holdFor` seconds, the prompt "sits open" while the chain moves on: blocks are
 * mined until the latest one is more than `holdFor` seconds past the one the prompt opened at, so the block that
 * includes the part is past any deadline planned `holdFor` seconds from then. The chain's clock is never warped
 * (evm_increaseTime, a block timestamp set by hand): this file runs on the shared fixture chain, which no file warps,
 * since every file plans on it and the planner refuses a basis more than CLOCK_SKEW_SECONDS (900 s) ahead of this
 * device's clock; clock-guard.ts fails the run if its clock gets ahead. A file that must warp starts a chain of its
 * own (own-chain.ts). anvil mines plain blocks at the current second, so the wait is `holdFor` seconds of wall clock.
 */
function wallet() {
  const w = {
    holdFor: 0,
    hashes: [] as string[],
    provider: {
      async request({ method, params }: { method: string; params?: unknown[] }): Promise<unknown> {
        if (method === "eth_accounts" || method === "eth_requestAccounts") return [ME];
        if (method === "wallet_getCapabilities")
          throw Object.assign(new Error("method not found"), { code: -32601 });
        if (method === "eth_sendTransaction") {
          if (w.holdFor > 0) {
            const opened = await latestTimestamp();
            while ((await latestTimestamp()) <= opened + BigInt(w.holdFor)) await rpc("evm_mine");
          }
          const hash = (await rpc(method, params ?? [])) as string;
          w.hashes.push(hash);
          return hash;
        }
        return rpc(method, params ?? []);
      },
    },
  };
  return w;
}

/** Intrinsic gas of a call with this input, and the EIP-7623 floor (Prague: 10 per token, 4 tokens a nonzero byte). */
function calldataGas(input: string) {
  const bytes = hexToBytes(input as Hex);
  const zero = bytes.filter((b) => b === 0).length;
  const nonzero = bytes.length - zero;
  return {
    bytes: bytes.length,
    standard: 21_000 + 4 * zero + 16 * nonzero,
    floor: 21_000 + 10 * (zero + 4 * nonzero),
  };
}
const receiptOf = async (hash: string) => {
  for (let i = 0; i < 200; i++) {
    const r = (await rpc("eth_getTransactionReceipt", [hash])) as Receipt | null;
    if (r) return r;
    await new Promise((ok) => setTimeout(ok, 50));
  }
  throw new Error("not mined");
};

let w: ReturnType<typeof wallet>;
let writer: Awaited<ReturnType<typeof createWriter>>;
beforeAll(async () => {
  await rpc("anvil_setBalance", [ME, "0x56bc75e2d63100000"]);
  await rpc("anvil_impersonateAccount", [ME]);
  w = wallet();
  writer = await createWriter(efs, {
    authorizer: { kind: "eip1193", profile: "direct", provider: w.provider, account: ME },
    journal: memoryJournal(),
  });
}, 60_000);

const content = (label: string, size: number) => {
  const b = new Uint8Array(size);
  for (let i = 0; i < size; i++)
    b[i] = (i * 31 + label.length * 7 + label.charCodeAt(i % label.length)) & 0xff;
  return b;
};

/**
 * Plan one file's save and send its single part: in time (the default 900 s window), or late (a 3 s window, and the
 * prompt held open until the chain is more than 3 s past where it opened, so the block that includes it is past the
 * deadline).
 */
async function sendOne(name: string, size: number, late: boolean) {
  const p = await planCreateFile(efs, writer, { folder: home, name, content: content(name, size) });
  if (p.status !== "PLANNED") throw new Error(p.status);
  expect(p.parts).toHaveLength(1);
  const parts = late ? p.parts.map((part) => ({ ...part, deadlineSeconds: 3 })) : p.parts;
  w.holdFor = late ? 3 : 0;
  const from = w.hashes.length;
  const r = await writer.runSequence(parts, { settleMs: 200, pollMs: 50 });
  w.holdFor = 0;
  const hash = w.hashes[from];
  if (hash === undefined) throw new Error(`no send: ${r.state} ${r.reason?.code}`);
  const receipt = await receiptOf(hash);
  const tx = (await rpc("eth_getTransactionByHash", [hash])) as Tx;
  return {
    r,
    receipt,
    gasUsed: BigInt(receipt.gasUsed),
    gasLimit: BigInt(tx.gas),
    calldata: calldataGas(tx.input),
    p,
  };
}

describe("a part broadcast past its deadline (fixture)", () => {
  for (const [label, size] of [
    ["small (inline)", 200],
    ["chunked (about 12 KiB)", 12_000],
  ] as const) {
    it(`${label}: the kernel refuses it early; it burns its calldata and little more, and Send again commits once`, async () => {
      const name = `deadline-${size}-${Date.now()}`;
      const ok = await sendOne(`${name}-ok.bin`, size, false);
      expect(ok.receipt.status).toBe("0x1");
      expect(ok.r.state).toBe("COMPLETE");

      const late = await sendOne(`${name}-late.bin`, size, true);
      expect(late.receipt.status).toBe("0x0");
      expect(late.r.state).not.toBe("COMPLETE");
      const burned = late.gasUsed;
      // gasUsed = max(intrinsic + execution, the EIP-7623 floor): when the floor binds, execution is under it.
      const floorBinds = burned === BigInt(late.calldata.floor);
      const execution = burned - BigInt(late.calldata.standard);
      // The revert is the kernel's E_EXPIRED (its trace's output), not some other early failure.
      const trace = (await rpc("debug_traceTransaction", [
        late.receipt.transactionHash,
        { tracer: "callTracer" },
      ])) as { output?: string };
      expect(
        decodeErrorResult({ abi: ledgerAbi, data: (trace.output ?? "0x") as ViemHex }).errorName,
      ).toBe("E_EXPIRED");
      console.info(
        JSON.stringify({
          part: label,
          calldataBytes: late.calldata.bytes,
          inTimeGasUsed: ok.gasUsed.toString(),
          lateGasUsed: burned.toString(),
          lateGasLimit: late.gasLimit.toString(),
          intrinsicStandard: late.calldata.standard,
          intrinsicFloor: late.calldata.floor,
          executionBeforeRefusal: floorBinds
            ? `<= ${late.calldata.floor - late.calldata.standard} (the floor binds)`
            : execution.toString(),
          burnedShareOfInTime: Number((burned * 10_000n) / ok.gasUsed) / 100,
          sdk: { state: late.r.state, reason: late.r.reason?.code },
        }),
      );
      // Refused before any storage write: the calldata's own price (or its EIP-7623 floor), plus decoding and hashing.
      expect(burned).toBeLessThanOrEqual(
        BigInt(Math.max(late.calldata.floor, late.calldata.standard + 150_000)),
      );
      expect(burned).toBeLessThan(ok.gasUsed);
      // Mined and reverted, but not final: the SDK says nothing is proven yet (a reorg could still change it).
      expect(late.r).toMatchObject({
        state: "IN_FLIGHT",
        committed: 0,
        current: { pastDeadline: true },
      });

      // A finalized block past the deadline (anvil finalizes 64 blocks behind): EXPIRED, never COMMITTED.
      await rpc("anvil_mine", ["0x50"]);
      expect(await writer.reconcileSequence(late.r.sequenceId)).toMatchObject({
        state: "NOT_STARTED",
        committed: 0,
        reason: { code: "EXPIRED", retry: "transient" },
      });

      // Send again: the person's click plans it anew, in time, and it commits once.
      const sent = w.hashes.length;
      const again = await writer.resume(late.r.sequenceId, { pollMs: 50 });
      expect(w.hashes.length - sent).toBe(1); // one new transaction, not a part counted twice
      console.info(
        JSON.stringify({ part: label, sendAgain: again.state, reason: again.reason?.code }),
      );
      expect(again).toMatchObject({ state: "COMPLETE", committed: 1 });
    }, 120_000);
  }
});
