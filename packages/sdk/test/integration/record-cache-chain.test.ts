// SPDX-License-Identifier: MIT
// The app's persistent record cache is keyed by the chain it was filled on (PM ruling, 2026-12-04). A reset dev chain
// keeps its chain id and its deterministic ledger address, so a key of (chain id, ledger, id) let records from the old
// chain answer reads on the new one: an upload the new chain never saw read as complete. A store the app supplies is
// now keyed by (chain id, ledger, the hash of the block at the deployment's genesis.blockNumber), read once per client;
// the in-memory default is unchanged. Account 81 of anvil's public development mnemonic.
import { readFileSync } from "node:fs";
import { decodeFunctionData } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
// @ts-expect-error tools/fixture.mjs is plain JS without declarations
import { down, up } from "../../../../tools/fixture.mjs";
import { createWriter, memoryJournal } from "../../src/actions/index.ts";
import { memoryByteStore } from "../../src/cache/stores.ts";
import type { FetchLike } from "../../src/chain/rpc.ts";
import { createEfs } from "../../src/client.ts";
import type { Address, RecordId, SubjectId } from "../../src/core/hex.ts";
import { openFile, readBytes } from "../../src/files/bytes.ts";
import { planCreateFile } from "../../src/files/entries.ts";
import { ledgerReadsAbi } from "../../src/generated/abis.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deploymentA = JSON.parse(readFileSync(fixture.deployment, "utf8")) as Record<
  string,
  unknown
> & {
  chainId: number;
  ledger: string;
  genesis: { blockNumber: number };
  seed: { files: { name: string; subjectId: string }[] };
};
const MNEMONIC = "test test test test test test test test test test test junk";
const ivy = mnemonicToAccount(MNEMONIC, { addressIndex: 81 });
const B_NAME = `sdk-it-cache-b-${process.pid}`;
let chainB: { rpcUrl: string; deployment: Record<string, unknown> };

/** A fetch that counts record() reads and block-by-number reads of one block. */
function counting(block: number) {
  const stats = { records: 0, genesisReads: 0 };
  type Req = { method: string; params: unknown[] };
  const wrapped: FetchLike = async (url, init) => {
    const body = JSON.parse(init.body ?? "null") as Req | Req[];
    for (const r of Array.isArray(body) ? body : [body]) {
      if (r.method === "eth_getBlockByNumber" && r.params[0] === `0x${block.toString(16)}`)
        stats.genesisReads++;
      const data = (r.params[0] as { data?: `0x${string}` } | undefined)?.data;
      if (r.method === "eth_call" && data) {
        try {
          if (decodeFunctionData({ abi: ledgerReadsAbi, data }).functionName === "record")
            stats.records++;
        } catch {
          // another contract or function
        }
      }
    }
    const res = await globalThis.fetch(url, init as RequestInit);
    const text = await res.text();
    return {
      ok: res.ok,
      status: res.status,
      headers: res.headers,
      text: async () => text,
      arrayBuffer: async () => new ArrayBuffer(0),
    };
  };
  return { fetch: wrapped, stats };
}

beforeAll(async () => {
  const ready = up(B_NAME, { ttlSeconds: 600 }) as { rpcUrl: string; deployment: string };
  chainB = { rpcUrl: ready.rpcUrl, deployment: JSON.parse(readFileSync(ready.deployment, "utf8")) };
  await fetch(fixture.rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "anvil_setBalance",
      params: [ivy.address, "0x56bc75e2d63100000"],
    }),
  });
}, 180_000);
afterAll(() => {
  down(B_NAME);
});

describe("the app's record cache is keyed by the chain it was filled on", () => {
  it("a revision only chain A has is not PRESENT on a reset chain B through the app's store", async () => {
    const shared = memoryByteStore();
    const onA = createEfs({
      rpcs: [fixture.rpcUrl],
      deployment: deploymentA,
      cache: { bytes: shared },
    });
    const w = await createWriter(onA, {
      authorizer: { kind: "local", profile: "direct", account: ivy },
      journal: memoryJournal(),
    });
    const made = (await planCreateFile(onA, w, {
      folder: { kind: "home", address: ivy.address.toLowerCase() as Address },
      name: "only-on-a.txt",
      content: new TextEncoder().encode("only on chain A"),
    })) as {
      status: string;
      parts: unknown[];
      review: { file: { subject: SubjectId }; revision: RecordId };
    };
    if (made.status !== "PLANNED") throw new Error(made.status);
    expect((await w.runSequence(made.parts as never)).state).toBe("COMPLETE");
    const rev = {
      kind: "revision" as const,
      recordId: made.review.revision,
      file: made.review.file.subject,
    };
    expect((await openFile(onA, rev)).status).toBe("PRESENT");

    // Chain B: the same chain id and ledger (a reset dev chain), and the app's store carried over.
    expect(chainB.deployment["chainId"]).toBe(deploymentA.chainId);
    expect(String(chainB.deployment["ledger"]).toLowerCase()).toBe(
      deploymentA.ledger.toLowerCase(),
    );
    const fresh = createEfs({ rpcs: [chainB.rpcUrl], deployment: chainB.deployment });
    const cached = createEfs({
      rpcs: [chainB.rpcUrl],
      deployment: chainB.deployment,
      cache: { bytes: shared },
    });
    expect((await openFile(fresh, rev)).status).toBe("ABSENT_PROVEN");
    expect((await openFile(cached, rev)).status).toBe("ABSENT_PROVEN");
    // Chain A, through the same store, still reads it.
    const againA = createEfs({
      rpcs: [fixture.rpcUrl],
      deployment: deploymentA,
      cache: { bytes: shared },
    });
    expect((await openFile(againA, rev)).status).toBe("PRESENT");
  }, 60_000);

  it("on the same chain the store still answers: a new client reads a span file with no record calls, and reads the genesis block once", async () => {
    const shared = memoryByteStore();
    const big = deploymentA.seed.files.find((f) => f.name === "big.bin")?.subjectId as SubjectId;
    const first = createEfs({
      rpcs: [fixture.rpcUrl],
      deployment: deploymentA,
      cache: { bytes: shared },
    });
    const o = await openFile(first, { kind: "file", subject: big });
    if (o.status !== "PRESENT") throw new Error(o.status);
    expect((await readBytes(first, o.file)).grade).toBe("VERIFIED");
    const c = counting(deploymentA.genesis.blockNumber);
    const second = createEfs({
      rpcs: [fixture.rpcUrl],
      deployment: deploymentA,
      cache: { bytes: shared },
      fetch: c.fetch,
    });
    const o2 = await openFile(second, { kind: "file", subject: big });
    if (o2.status !== "PRESENT") throw new Error(o2.status);
    const before = c.stats.records;
    expect((await readBytes(second, o2.file)).grade).toBe("VERIFIED");
    expect((await readBytes(second, o2.file)).grade).toBe("VERIFIED");
    expect(c.stats.records).toBe(before);
    expect(c.stats.genesisReads).toBe(1);
  }, 60_000);

  it("resetReadFloor forgets the key: the next read checks the chain again and takes no record from before", async () => {
    const big = deploymentA.seed.files.find((f) => f.name === "big.bin")?.subjectId as SubjectId;
    for (const supplied of [true, false]) {
      const c = counting(deploymentA.genesis.blockNumber);
      const efs = createEfs({
        rpcs: [fixture.rpcUrl],
        deployment: deploymentA,
        fetch: c.fetch,
        ...(supplied ? { cache: { bytes: memoryByteStore() } } : {}),
      });
      const o = await openFile(efs, { kind: "file", subject: big });
      if (o.status !== "PRESENT") throw new Error(o.status);
      expect((await readBytes(efs, o.file)).grade).toBe("VERIFIED");
      const warm = c.stats.records;
      expect((await readBytes(efs, o.file)).grade).toBe("VERIFIED");
      expect(c.stats.records).toBe(warm); // from the cache
      // A dev chain was reset or rewound: the app starts over on this client.
      efs.resetReadFloor();
      expect((await readBytes(efs, o.file)).grade).toBe("VERIFIED");
      expect(c.stats.records).toBeGreaterThan(warm); // read again, never from before the reset
      expect(c.stats.genesisReads).toBe(supplied ? 2 : 0);
    }
  }, 60_000);

  it("a document without genesis.blockNumber never puts records in the app's store", async () => {
    const keys: string[] = [];
    const store = {
      get: async () => undefined,
      put: async (k: string) => {
        keys.push(k);
      },
    };
    const { genesis: _g, ...noGenesis } = deploymentA;
    void _g;
    const big = deploymentA.seed.files.find((f) => f.name === "big.bin")?.subjectId as SubjectId;
    const efs = createEfs({
      rpcs: [fixture.rpcUrl],
      deployment: noGenesis,
      cache: { bytes: store },
    });
    const o = await openFile(efs, { kind: "file", subject: big });
    if (o.status !== "PRESENT") throw new Error(o.status);
    expect((await readBytes(efs, o.file)).grade).toBe("VERIFIED");
    // Only content-addressed bytes (keyed by their sha256) may be stored; no record body.
    expect(keys.every((k) => k.toLowerCase() === o.file.sha256.toLowerCase())).toBe(true);
  }, 60_000);
});
