// SPDX-License-Identifier: MIT
// A save on a fixed-fee chain never batches (src/actions/batch.ts mayBatch; review follow-up, 2026-12-04). An atomic
// EIP-5792 wallet would get consecutive parts in one wallet_sendCalls request, but EIP-5792 calls carry no fee fields:
// the wallet prices each call itself, from eth_feeHistory, which underprices a chain whose base fee is fixed
// (Humanode's predicts 625,000 gwei against a fixed 715,000). Where the deployment document states
// chain.baseFee.fixed, the save goes part by part, each through eth_sendTransaction with the latest block's base fee
// plus the node's tip (send.ts walletFees). On any other chain the same wallet still gets one batch. Sent for real on
// the fixture: the wallet passes each request on as the impersonated account. A review counts approvals the same way
// (prompts.atomicBatch, split.ts atomicApprovals), and sendPlansAsBatch refuses a fixed-fee document outright, in case
// a caller ever gets past mayBatch. Account 114 of anvil's public development mnemonic.
import { readFileSync } from "node:fs";
import { keccak256 } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { sendPlansAsBatch } from "../../src/actions/batch.ts";
import { createWriter, memoryJournal } from "../../src/actions/index.ts";
import type { Plan } from "../../src/actions/types.ts";
import { createEfs, type Efs } from "../../src/client.ts";
import { encode } from "../../src/content/codec.ts";
import { EfsFault } from "../../src/core/errors.ts";
import { type Hex, ZERO_WORD } from "../../src/core/hex.ts";
import { planCreateFile } from "../../src/files/entries.ts";
import { ledgerReadsAbi } from "../../src/generated/abis.ts";
import { ACTION } from "../../src/generated/constants.ts";
import { lyingFetch } from "./lying.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8")) as {
  chain: Record<string, unknown>;
  limits: Record<string, unknown>;
  activation: { set: { limits: Record<string, unknown> } };
  seed: { root: { directoryRecordId: Hex } };
};
/** The document with a fixed base fee far from the fixture's own (the block's is asked for; a notice says so). */
const fixedFee = { ...deployment, chain: { ...deployment.chain, baseFee: { fixed: "7" } } };
const MNEMONIC = "test test test test test test test test test test test junk";
const ME = mnemonicToAccount(MNEMONIC, { addressIndex: 114 }).address.toLowerCase() as Hex;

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

async function mined(hash: unknown): Promise<void> {
  for (let t = 0; t < 100; t++) {
    if (await rpc("eth_getTransactionReceipt", [hash])) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`not mined: ${String(hash)}`);
}

beforeAll(async () => {
  await rpc("anvil_setBalance", [ME, "0xd3c21bcecceda1000000"]); // 10^24 wei
  await rpc("anvil_impersonateAccount", [ME]);
});

/** An atomic EIP-5792 wallet over the fixture node: it passes every request on and records what it was asked. */
function atomicWallet() {
  const w = {
    capabilities: 0,
    batches: 0,
    sent: [] as { maxFeePerGas?: string; maxPriorityFeePerGas?: string }[],
    provider: {
      async request({ method, params }: { method: string; params?: unknown[] }): Promise<unknown> {
        if (method === "eth_accounts" || method === "eth_requestAccounts") return [ME];
        if (method === "wallet_getCapabilities") {
          w.capabilities++;
          const id = (params as [string, string[]])[1][0] as string;
          return { [id]: { atomic: { status: "supported" } } };
        }
        if (method === "wallet_sendCalls") {
          w.batches++;
          const req = (params as [{ from: string; calls: { to: string; data: string }[] }])[0];
          // A real wallet sequences its own nonces; on anvil, each call is mined before the next goes.
          for (const c of req.calls)
            await mined(
              await rpc("eth_sendTransaction", [{ from: req.from, to: c.to, data: c.data }]),
            );
          return { id: `batch-${w.batches}` };
        }
        if (method === "wallet_getCallsStatus") return { status: 200 };
        if (method === "eth_sendTransaction") {
          const tx = (params as [{ maxFeePerGas?: string; maxPriorityFeePerGas?: string }])[0];
          w.sent.push(tx);
          return rpc(method, [tx]);
        }
        return rpc(method, params ?? []);
      },
    },
  };
  return w;
}

let seed = 0;
function chunkPart(e: Efs) {
  const b = encode.chunk(new Uint8Array(64).fill(++seed).map((x, i) => x ^ (i * 5)));
  return {
    actions: [
      {
        kind: ACTION.PUBLISH,
        typeId: (e.deployment.typeIds as Record<string, Hex>)["files-bytes/1"] as Hex,
        bodyHashOrRecordId: keccak256(b),
        purpose: ZERO_WORD,
        subject: ZERO_WORD,
        role: ZERO_WORD,
        target: ZERO_WORD,
        expectedRevision: 0n,
        saltOrStrength: ZERO_WORD,
      },
    ],
    bodies: [`0x${Buffer.from(b).toString("hex")}` as Hex],
    effects: [{ code: "test.fixed-fee-batch", args: {} }],
    gas: 400_000,
  };
}

async function save(efs: Efs, parts: number) {
  const wallet = atomicWallet();
  const writer = await createWriter(efs, {
    authorizer: { kind: "eip1193", profile: "direct", provider: wallet.provider, account: ME },
    journal: memoryJournal(),
  });
  const done = await writer.runSequence(
    Array.from({ length: parts }, () => chunkPart(efs)),
    { settleMs: 10_000 },
  );
  return { done, wallet };
}

describe("an atomic wallet", () => {
  it("on a fixed-fee chain: no wallet_sendCalls; every part goes alone, with the block's fee", async () => {
    const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment: fixedFee });
    const { done, wallet } = await save(efs, 3);
    expect(done).toMatchObject({ state: "COMPLETE", committed: 3 });
    expect(wallet.batches).toBe(0);
    expect(wallet.capabilities).toBe(0); // never asked: a fixed-fee chain doesn't batch whatever the wallet says
    expect(wallet.sent).toHaveLength(3);
    for (const tx of wallet.sent) {
      expect(tx.maxFeePerGas).toMatch(/^0x[0-9a-f]+$/);
      expect(tx.maxPriorityFeePerGas).toMatch(/^0x[0-9a-f]+$/);
      expect(BigInt(tx.maxFeePerGas as string)).toBeGreaterThanOrEqual(
        BigInt(tx.maxPriorityFeePerGas as string),
      );
    }
  });

  it("on any other chain: the same wallet gets the parts in one wallet_sendCalls request", async () => {
    const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
    const { done, wallet } = await save(efs, 3);
    expect(done).toMatchObject({ state: "COMPLETE", committed: 3 });
    expect(wallet.batches).toBe(1);
    expect(wallet.sent).toHaveLength(0);
  });
});

// A review counts the approvals a save takes: one per part, or with a wallet that runs calls atomically the batches the
// parts pack into. Model a Realm with a one-chunk limit in both the document and describe(): two small
// publications fit in one batch. This is review-only: no publication is sent under the synthetic limit.
describe("a review's approvals with an atomic wallet (prompts.atomicBatch)", () => {
  const prompts = async (doc: typeof deployment) => {
    const deploymentCopy = structuredClone(doc);
    deploymentCopy.limits["maxBodyBytesPerPublication"] = 8192;
    deploymentCopy.activation.set.limits["maxBodyBytesPerPublication"] = 8192;
    const efs = createEfs({
      rpcs: [fixture.rpcUrl],
      deployment: deploymentCopy,
      fetch: lyingFetch(ledgerReadsAbi, "describe", ([description]) => {
        const d = description as { limits: Record<string, unknown> };
        return [{ ...d, limits: { ...d.limits, maxBodyBytesPerPublication: 8192 } }];
      }),
    });
    const writer = await createWriter(efs, {
      authorizer: {
        kind: "eip1193",
        profile: "direct",
        provider: atomicWallet().provider,
        account: ME,
      },
      journal: memoryJournal(),
    });
    const p = await planCreateFile(efs, writer, {
      folder: { kind: "folder", directory: deployment.seed.root.directoryRecordId },
      name: "fixed-fee-prompts.bin",
      content: new Uint8Array(9 * 1024 + 100).map((_, i) => (i * 7919) % 251),
    });
    if (p.status !== "PLANNED") throw new Error(p.status);
    return p.review.prompts;
  };

  it("on a fixed-fee chain: one per part, the same as sequential", async () => {
    expect(await prompts(fixedFee)).toEqual({ sequential: 2, atomicBatch: 2 });
  });

  it("on any other chain: the same file's two parts pack into one batch", async () => {
    expect(await prompts(deployment)).toEqual({ sequential: 2, atomicBatch: 1 });
  });
});

describe("sendPlansAsBatch", () => {
  it("on a fixed-fee chain: refused as misuse; nothing asked of the wallet, the journal untouched", async () => {
    const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment: fixedFee });
    const wallet = atomicWallet();
    const journal = memoryJournal();
    const writer = await createWriter(efs, {
      authorizer: { kind: "eip1193", profile: "direct", provider: wallet.provider, account: ME },
      journal,
    });
    const plans: Plan[] = [];
    for (let i = 0; i < 2; i++) {
      const p = await writer.planActions(chunkPart(efs));
      if (p.status !== "PLANNED") throw new Error(p.status);
      plans.push(p.plan);
    }
    const thrown = await sendPlansAsBatch(efs, journal, wallet.provider, plans).catch((e) => e);
    expect(thrown).toBeInstanceOf(EfsFault);
    expect(thrown).toMatchObject({ code: "MISUSE" });
    expect([wallet.capabilities, wallet.batches, wallet.sent.length]).toEqual([0, 0, 0]);
    for (const p of plans) expect(await journal.get(p.id)).toBeUndefined();
  });
});
