// SPDX-License-Identifier: MIT
// A chain whose document states chain.baseFee.fixed signs the block's base fee, and says so when the two differ
// (PM, 2026-12-04): a runtime upgrade can move a fixed fee either way, and the document goes stale. The send still
// goes; its SUBMITTED result carries `notice` FIXED_FEE_CHANGED, above or below, and a save reports it once, on the
// first part that met it, as a "notice" progress event. When the block's fee is the document's, nothing is said.
// Sent for real on the fixture. Accounts 95, 96 and 97 of anvil's public development mnemonic.
import { readFileSync } from "node:fs";
import { keccak256, toHex } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { describe, expect, inject, it } from "vitest";
import { createWriter, memoryJournal, type SequenceEvent } from "../../src/actions/index.ts";
import type { FetchLike } from "../../src/chain/rpc.ts";
import { createEfs } from "../../src/client.ts";
import type { Hex } from "../../src/core/hex.ts";
import { putInline } from "./recipes.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8")) as {
  chain: Record<string, unknown>;
  seed: { folder: { directoryRecordId: Hex } };
};
const docs = deployment.seed.folder.directoryRecordId;
const MNEMONIC = "test test test test test test test test test test test junk";
const acct = (i: number) => mnemonicToAccount(MNEMONIC, { addressIndex: i });

async function rpc(method: string, params: unknown[] = []): Promise<unknown> {
  const res = await fetch(fixture.rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return ((await res.json()) as { result?: unknown }).result;
}
const baseFee = async () =>
  BigInt(
    ((await rpc("eth_getBlockByNumber", ["latest", false])) as { baseFeePerGas: Hex })
      .baseFeePerGas,
  );

/**
 * A client whose document states this fixed fee. `reportAs` makes the endpoint report that base fee on `latest`, or
 * none at all ("none": a block without baseFeePerGas, as a faulty endpoint might serve).
 */
function fixedFeeClient(fixed: bigint, reportAs?: bigint | "none") {
  const fetchImpl: FetchLike | undefined =
    reportAs === undefined
      ? undefined
      : async (url, init) => {
          type Req = { id: number; method: string; params: unknown[] };
          const body = JSON.parse(init.body ?? "null") as Req | Req[];
          const reqs = Array.isArray(body) ? body : [body];
          const res = await fetch(url, init as RequestInit);
          const parsed = JSON.parse(await res.text()) as
            | { id: number; result?: { baseFeePerGas?: string } }
            | { id: number; result?: { baseFeePerGas?: string } }[];
          for (const item of Array.isArray(parsed) ? parsed : [parsed]) {
            const req = reqs.find((r) => r.id === item.id);
            if (
              req?.method === "eth_getBlockByNumber" &&
              req.params[0] === "latest" &&
              item.result &&
              typeof item.result === "object"
            ) {
              const { baseFeePerGas: _real, ...rest } = item.result;
              void _real;
              item.result =
                reportAs === "none" ? rest : { ...rest, baseFeePerGas: toHex(reportAs) };
            }
          }
          const text = JSON.stringify(parsed);
          return {
            ok: res.ok,
            status: res.status,
            headers: res.headers,
            text: async () => text,
            arrayBuffer: async () => new ArrayBuffer(0),
          };
        };
  return createEfs({
    rpcs: [fixture.rpcUrl],
    deployment: {
      ...deployment,
      chain: { ...deployment.chain, baseFee: { fixed: String(fixed) } },
    },
    ...(fetchImpl ? { fetch: fetchImpl } : {}),
  });
}

async function writerFor(efs: ReturnType<typeof createEfs>, index: number) {
  const me = acct(index);
  await rpc("anvil_setBalance", [me.address, toHex(10n ** 24n)]);
  return createWriter(efs, {
    authorizer: { kind: "local", profile: "direct", account: me },
    journal: memoryJournal(),
  });
}

/**
 * The base fee the mined transaction signed (maxFeePerGas less its tip), and every base fee the chain had from
 * `from` up to the block before the one that mined it: the send read one of those as "latest" (other test files may
 * mine meanwhile).
 */
async function signedBase(txHash: Hex, from: bigint) {
  for (let i = 0; i < 100 && !(await rpc("eth_getTransactionReceipt", [txHash])); i++)
    await new Promise((r) => setTimeout(r, 100));
  const tx = (await rpc("eth_getTransactionByHash", [txHash])) as {
    blockNumber: Hex;
    maxFeePerGas: Hex;
    maxPriorityFeePerGas: Hex;
  };
  const signed = BigInt(tx.maxFeePerGas) - BigInt(tx.maxPriorityFeePerGas);
  const seen: bigint[] = [];
  for (let n = from; n < BigInt(tx.blockNumber); n++) {
    const b = (await rpc("eth_getBlockByNumber", [toHex(n), false])) as { baseFeePerGas: Hex };
    seen.push(BigInt(b.baseFeePerGas));
  }
  return { signed, seen };
}
const latestNumber = async () => BigInt((await rpc("eth_blockNumber")) as Hex);

async function sendOne(efs: ReturnType<typeof createEfs>, index: number, name: string) {
  const w = await writerFor(efs, index);
  const p = await w.planActions(
    putInline(efs, w.principal, docs, name, new Uint8Array([index]), keccak256(toHex(name))),
  );
  if (p.status !== "PLANNED") throw new Error(p.status);
  return w.send(p.plan);
}

describe("a fixed fee the block disagrees with", () => {
  it("the document's figure above the chain's: SUBMITTED, with a notice that the chain's is below", async () => {
    const chain = await baseFee();
    const stated = chain * 1000n + 715_000_000_000_000n; // far above whatever the fixture charges
    const from = await latestNumber();
    const sent = await sendOne(fixedFeeClient(stated), 95, "fee-notice-below.txt");
    expect(sent.status).toBe("SUBMITTED");
    if (sent.status !== "SUBMITTED") return;
    expect(sent.notice).toMatchObject({ code: "FIXED_FEE_CHANGED", retry: "never" });
    expect(sent.notice?.detail).toContain("below");
    expect(sent.notice?.detail).toContain(`${stated} wei`);
    // Signed at the block's own fee: never the document's, as a floor or otherwise.
    const { signed, seen } = await signedBase(sent.txHash, from);
    expect(seen).toContain(signed);
    expect(signed).toBeLessThan(stated);
  });

  it("the document's figure below the chain's: SUBMITTED, with a notice that the chain's is above", async () => {
    const from = await latestNumber();
    const sent = await sendOne(fixedFeeClient(1n), 96, "fee-notice-above.txt");
    expect(sent.status).toBe("SUBMITTED");
    if (sent.status !== "SUBMITTED") return;
    expect(sent.notice).toMatchObject({ code: "FIXED_FEE_CHANGED" });
    expect(sent.notice?.detail).toContain("above");
    // The block's fee, undoubled.
    const { signed, seen } = await signedBase(sent.txHash, from);
    expect(seen).toContain(signed);
  });

  it("the block's fee is the document's: no notice", async () => {
    // The endpoint reports the stated fee on `latest` (above the fixture's own, so the signed fee still covers it).
    const stated = (await baseFee()) * 4n + 10_000_000_000n;
    const sent = await sendOne(fixedFeeClient(stated, stated), 95, "fee-notice-none.txt");
    expect(sent.status).toBe("SUBMITTED");
    if (sent.status !== "SUBMITTED") return;
    expect(sent.notice).toBeUndefined();
    const { signed } = await signedBase(sent.txHash, await latestNumber());
    expect(signed).toBe(stated); // the block's figure as reported, which here is the document's
  });

  it("a block without a base fee is never a fee of 0: nothing is signed, no notice", async () => {
    const sent = await sendOne(
      fixedFeeClient(715_000_000_000_000n, "none"),
      96,
      "fee-notice-nobase.txt",
    );
    expect(sent.status).toBe("NOT_SENT");
    if (sent.status !== "NOT_SENT") return;
    expect(sent.reason).toMatchObject({ retry: "transient" });
    expect(sent.reason.detail).toContain("no base fee");
  });

  it("a save reports it once, on the first part, as a notice progress event", async () => {
    const efs = fixedFeeClient(1n);
    const w = await writerFor(efs, 97);
    const parts = [0, 1].map((i) =>
      putInline(
        efs,
        w.principal,
        docs,
        `fee-notice-seq-${i}.txt`,
        new Uint8Array([i]),
        keccak256(toHex(`fee-notice-seq-${i}`)),
      ),
    );
    const events: SequenceEvent[] = [];
    const done = await w.runSequence(parts, { onProgress: (_p, e) => events.push(e) });
    expect(done).toMatchObject({ state: "COMPLETE", committed: 2 });
    const notices = events.filter((e) => e.kind === "notice");
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({
      kind: "notice",
      parts: [0],
      reason: { code: "FIXED_FEE_CHANGED" },
    });
  });

  it("a save whose chain charges the document's fee says nothing", async () => {
    const stated = (await baseFee()) * 4n + 10_000_000_000n;
    const efs = fixedFeeClient(stated, stated);
    const w = await writerFor(efs, 97);
    const events: SequenceEvent[] = [];
    const done = await w.runSequence(
      [
        putInline(
          efs,
          w.principal,
          docs,
          "fee-notice-quiet.txt",
          new Uint8Array([3]),
          keccak256(toHex("quiet")),
        ),
      ],
      { onProgress: (_p, e) => events.push(e) },
    );
    expect(done).toMatchObject({ state: "COMPLETE" });
    expect(events.some((e) => e.kind === "notice")).toBe(false);
  });
});
