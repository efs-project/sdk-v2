// SPDX-License-Identifier: MIT
// A stalled chain (client dev / PM 2026-12-06): a dump whose head was 54 minutes old made the first save fail on chain
// with E_EXPIRED, its fee spent. A part's deadline is its basis block's timestamp + 15 minutes, so when the head is
// older than that by this device's clock, any block that includes the part is stamped past it. The send is now refused
// before the wallet is asked (CHAIN_STALLED, with how long since the last block), and goes once the clock and the
// chain agree again. The device's clock is moved (Date.now), never the shared fixture chain's. Account 144 of anvil's
// public development mnemonic.
import { readFileSync } from "node:fs";
import { mnemonicToAccount } from "viem/accounts";
import { afterEach, describe, expect, inject, it, vi } from "vitest";
import { createWriter, memoryJournal } from "../../src/actions/index.ts";
import { createEfs } from "../../src/client.ts";
import type { Address, Hex } from "../../src/core/hex.ts";
import { planCreateFile } from "../../src/files/entries.ts";
import type { ParentRef } from "../../src/files/folders.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8"));
const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
const me = mnemonicToAccount("test test test test test test test test test test test junk", {
  addressIndex: 144,
});
const ME = me.address.toLowerCase() as Hex;

async function rpc(method: string, params: unknown[] = []): Promise<unknown> {
  const res = await fetch(fixture.rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const j = (await res.json()) as { result?: unknown; error?: { message: string } };
  if (j.error) throw new Error(j.error.message);
  return j.result;
}

/** The fixture node as the wallet, counting what it is asked to send. */
function wallet() {
  const sent: string[] = [];
  return {
    sent,
    provider: {
      async request({ method, params }: { method: string; params?: unknown[] }): Promise<unknown> {
        if (method === "eth_accounts" || method === "eth_requestAccounts") return [ME];
        if (method === "wallet_getCapabilities")
          throw Object.assign(new Error("method not found"), { code: -32601 });
        const out = await rpc(method, params ?? []);
        if (method === "eth_sendTransaction") sent.push(out as string);
        return out;
      },
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("a stalled chain (fixture)", () => {
  it("no block for 20 minutes: CHAIN_STALLED before the wallet is asked; the same save goes once blocks resume", async () => {
    await rpc("anvil_setBalance", [ME, "0x56bc75e2d63100000"]);
    await rpc("anvil_impersonateAccount", [ME]); // the node signs for it, as a wallet would
    const w = wallet();
    const writer = await createWriter(efs, {
      authorizer: { kind: "eip1193", profile: "direct", provider: w.provider, account: ME },
      journal: memoryJournal(),
    });
    const head = (await rpc("eth_getBlockByNumber", ["latest", false])) as {
      number: string;
      timestamp: string;
    };
    // this device's clock 20 minutes past the head (the shared chain's clock is never warped)
    const realNow = Date.now;
    const at = (Number(BigInt(head.timestamp)) + 1200) * 1000;
    const offset = at - realNow(); // and still running
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + offset);
    const plan = await planCreateFile(efs, writer, {
      folder: { kind: "home", address: ME as Address } as ParentRef,
      name: `stalled-${realNow().toString(36)}.txt`,
      content: new TextEncoder().encode("sent once the chain moves\n"),
    });
    if (plan.status !== "PLANNED") throw new Error(plan.status);
    const stalled = await writer.runSequence(plan.parts);
    expect(stalled).toMatchObject({
      state: "NOT_STARTED",
      committed: 0,
      reason: { code: "CHAIN_STALLED", retry: "transient" },
    });
    const stall = stalled.reason?.stall;
    expect(stall?.headTimestamp).toBeGreaterThanOrEqual(BigInt(head.timestamp));
    expect(stall?.secondsSinceHead).toBeGreaterThanOrEqual(1199);
    expect(stall?.secondsSinceHead).toBeLessThanOrEqual(1200);
    expect(w.sent).toEqual([]); // the wallet was never asked: no fee spent

    // blocks resume (the device's clock is real again, and behind the fixture chain's): the same save goes
    vi.restoreAllMocks();
    await rpc("evm_mine");
    expect((await writer.runSequence(plan.parts)).state).toBe("COMPLETE");
    expect(w.sent).toHaveLength(1);
  });
});
