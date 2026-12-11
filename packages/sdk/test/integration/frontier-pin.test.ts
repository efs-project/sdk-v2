// SPDX-License-Identifier: MIT
// The pin guard on the fixture chain (PM 2026-12-11, Humanode Testnet 5). Every batch pinned at a block hash carries
// eth_getBlockByHash(pin) first, in the same HTTP batch; it is not a read and never counts in `requests`.
//   (a) the normal path still answers, the guard in every pinned batch, `requests` unchanged;
//   (b) the cold pin at a head the node has not mapped yet (Frontier's mapping lag: getBlockByHash null, the ERC-1967
//       slot 0 and the deployless probe from the pending block, no error) waits at the same pin and ends VERIFIED,
//       never NOT_VERIFIED_DEPLOYMENT;
//   (c) every pruned-state wording, injected at the transport for calls at a cursor's block: BASIS_STALE, "read again
//       from the start"; a call at a fresh read's block keeps the node's error (RPC_ERROR);
//   (d) a cursor whose block the endpoint no longer holds at all (getBlockByHash null): BASIS_STALE.
// The node's answers are rewritten at the transport, as the other paging tests do. Accounts 930 and 931 of anvil's
// public development mnemonic (used by no other test file); every name is run-unique.
import { readFileSync } from "node:fs";
import { toFunctionSelector } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { createWriter, memoryJournal } from "../../src/actions/index.ts";
import { createEfs, EVERYONE, type LensEntry } from "../../src/client.ts";
import type { Address, PrincipalId, RecordId } from "../../src/core/hex.ts";
import { planCreateFile, planCreateFolder } from "../../src/files/entries.ts";
import type { EveryoneCursor } from "../../src/files/everyone.ts";
import type { FolderRef } from "../../src/files/folders.ts";
import { readText } from "../../src/files/read.ts";
import { keyPrincipal } from "../../src/protocol/keys.ts";
import { recordsOfType } from "../../src/records/lists.ts";
import { topicTypesOf } from "../../src/tags/topics.ts";
import { rewrittenReplies } from "./tamper.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8")) as { ledger: Address };
const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
const MNEMONIC = "test test test test test test test test test test test junk";
const accounts = [930, 931].map((i) => mnemonicToAccount(MNEMONIC, { addressIndex: i }));
const RUN = `frp${Date.now().toString(36)}`;
const rpc = (method: string, params: unknown[] = []) =>
  fetch(fixture.rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });

describe("(a) the normal path: the guard rides every pinned batch and is not a request", () => {
  it("a record list answers; each eth_call batch has eth_getBlockByHash first; requests count the calls only", async () => {
    const batches: string[][] = [];
    const client = createEfs({
      rpcs: [fixture.rpcUrl],
      deployment,
      onRequest: (e) => batches.push([...e.methods]),
    });
    // Warm the pin (the same block for the read below is then one eth_getBlockByNumber, one request).
    const pin = await client.at("latest");
    expect(pin.status).toBe("VERIFIED");
    // The pin's own batch: the guard, then describe(), the ERC-1967 slot and the code hash probe.
    expect(batches.at(-1)).toEqual([
      "eth_getBlockByHash",
      "eth_call",
      "eth_getStorageAt",
      "eth_call",
    ]);
    batches.length = 0;
    const page = await recordsOfType(client, topicTypesOf(client.deployment).path, { limit: 3 });
    expect(["PRESENT", "ABSENT_PROVEN"]).toContain(page.status);
    const reads = batches.filter((b) => b.includes("eth_call"));
    expect(reads.length).toBeGreaterThan(0);
    for (const b of reads) {
      expect(b[0]).toBe("eth_getBlockByHash");
      expect(b.filter((m) => m === "eth_getBlockByHash")).toHaveLength(1);
    }
    // The read's pin: one eth_getBlockByNumber at a remembered block, or (a block came between) that and the pin's
    // own batch, one envelope. Then the list's calls, each one request; never a guard entry.
    const fresh = reads.some((b) => b.includes("eth_getStorageAt"));
    const calls = reads
      .filter((b) => !b.includes("eth_getStorageAt"))
      .flat()
      .filter((m) => m !== "eth_getBlockByHash").length;
    expect(page.evidence.requests).toBe((fresh ? 2 : 1) + calls);
  });
});

describe("(b) the cold pin at a head the node has not mapped yet", () => {
  it("getBlockByHash null on the first try (slot 0, probe from the pending block): VERIFIED after the wait, never MISMATCH", async () => {
    let head: unknown;
    // The first pin batch reaches the node before its mapping-sync worker has mapped the head; the second after.
    let mapped = false;
    const methods: string[][] = [];
    const client = createEfs({
      rpcs: [fixture.rpcUrl],
      deployment,
      onRequest: (e) => methods.push([...e.methods]),
      fetch: rewrittenReplies((method, params, result) => {
        // The node's newest head stays the first one it named (no block made by another test moves it here).
        if (method === "eth_getBlockByNumber" && params[0] === "latest") {
          head ??= result;
          return { result: head };
        }
        if (mapped) return undefined;
        if (method === "eth_getBlockByHash") return { result: null };
        // As Frontier answers at a hash it has not mapped: the ERC-1967 slot from other state, 0, with no error
        // (answered from, it would be a "never" mismatch: the wrong implementation). The batch's last entry, the
        // deployless probe, runs after it: the head is mapped from then on.
        if (method === "eth_getStorageAt") return { result: `0x${"0".repeat(64)}` };
        if (method === "eth_call" && !(params[0] as { to?: string }).to) mapped = true;
        return undefined;
      }),
    });
    const pin = await client.pin();
    expect(
      pin.status,
      JSON.stringify(pin, (_k, v) => (typeof v === "bigint" ? `${v}` : v)),
    ).toBe("VERIFIED");
    const sent = methods.filter((m) => m.includes("eth_getStorageAt"));
    expect(sent).toHaveLength(2); // the unmapped try, then the same pin again
    expect(methods.flat().filter((m) => m === "eth_getBlockByNumber")).toHaveLength(2); // pin + head check
  });
});

type Writer = Awaited<ReturnType<typeof createWriter>>;
let L: { principals: LensEntry[] };
const path = () => [`${RUN}-p`, "doc"];
const nextOf = (r: { status: string; reason?: unknown }): EveryoneCursor | undefined =>
  r.status === "UNKNOWN" && (r.reason as { code?: string })?.code === "UNFINISHED"
    ? (r.reason as { next?: EveryoneCursor }).next
    : undefined;

describe("pruned and unheld blocks at a cursor (paged reads through everyone)", () => {
  beforeAll(async () => {
    for (const a of accounts) await rpc("anvil_setBalance", [a.address, "0x56bc75e2d63100000"]);
    const journal = memoryJournal();
    const [wa, wb] = (await Promise.all(
      accounts.map((account) =>
        createWriter(efs, { authorizer: { kind: "local", profile: "direct", account }, journal }),
      ),
    )) as [Writer, Writer];
    const run = async <T>(w: Writer, planned: Promise<unknown>): Promise<T> => {
      const p = (await planned) as { status: string; parts?: unknown; review?: T };
      if (p.status !== "PLANNED") throw new Error(`not planned: ${p.status}`);
      expect((await w.runSequence(p.parts as never)).state).toBe("COMPLETE");
      return p.review as T;
    };
    const A = keyPrincipal(accounts[0]?.address as Address) as PrincipalId;
    L = { principals: [A, EVERYONE] };
    const root: FolderRef = {
      kind: "folder",
      directory: efs.deployment.root.directoryRecordId as RecordId,
    };
    const P = (
      await run<{ created: FolderRef }>(
        wa,
        planCreateFolder(efs, wa, { folder: root, name: `${RUN}-p`, lens: { principals: [A] } }),
      )
    ).created;
    // a stranger's file: no listed author has one, so everyone decides and a budget of 1 pages the read
    await run(
      wb,
      planCreateFile(efs, wb, {
        folder: P,
        name: "doc",
        content: new TextEncoder().encode("B's doc\n"),
        lens: { principals: [wb.principal] },
      }),
    );
  }, 300_000);

  const h = `0x${"ab".repeat(32)}`;
  /** One wording per alternative of prunedState (tags/paging.ts), as the named clients give it. */
  const WORDINGS = [
    `missing trie node ${h} (path ) state ${h} is not available`, // Geth
    "state at block #5 is pruned",
    "old data not available due to pruning",
    `state not available: ${h}`,
    "header not found", // Geth
    `UnknownBlock: Header was not found in the database: ${h}`, // Substrate
    `State already discarded for ${h}`, // Substrate (Frontier's eth_getBalance wraps it)
    "failed to retrieve Runtime Api version", // Frontier's eth_call at pruned state
    "historical state for block 5 is not available",
    `No state available for block ${h} (5)`,
  ];

  const ledgerIndex = toFunctionSelector("index()");
  /**
   * A client whose node answers every eth_call at `state.at` with `state.error` but the cursor's probe (files/
   * everyone.ts pinAt: Ledger.index() at the block, served, so the wording is met mid-read), and the guard's own entry
   * as it is unless `unheld`.
   */
  const failingAt = (state: { at?: string; error?: string; unheld?: boolean }) =>
    createEfs({
      rpcs: [fixture.rpcUrl],
      deployment,
      fetch: rewrittenReplies((method, params) => {
        if (!state.at) return undefined;
        if (method === "eth_getBlockByHash")
          return state.unheld && params[0] === state.at ? { result: null } : undefined;
        const block = params[1] as { blockHash?: string } | undefined;
        if (method !== "eth_call" || block?.blockHash !== state.at || !state.error)
          return undefined;
        const call = params[0] as { to?: string; data?: string };
        if (call.to?.toLowerCase() === deployment.ledger.toLowerCase() && call.data === ledgerIndex)
          return undefined;
        return { error: { code: -32000, message: state.error } };
      }),
    });

  for (const wording of WORDINGS)
    it(`(c) "${wording.slice(0, 48)}" at a cursor's block: BASIS_STALE, read again from the start`, async () => {
      const state: { at?: string; error?: string } = {};
      const client = failingAt(state);
      const first = await readText(client, path(), { lens: L, budget: 1 });
      const cursor = nextOf(first);
      expect(cursor, "a budget of 1 pages the read").toBeDefined();
      Object.assign(state, { at: cursor?.basis.blockHash, error: wording });
      await rpc("evm_mine"); // the cursor's block is an old one now
      const r = (await readText(client, path(), {
        lens: L,
        budget: 1,
        ...(cursor ? { cursor } : {}),
      })) as {
        status: string;
        reason?: { code: string; detail?: string };
      };
      expect(r).toMatchObject({ status: "UNKNOWN", reason: { code: "BASIS_STALE" } });
      expect(r.reason?.detail).toMatch(/read again from the start/);
    });

  it("(c) the same wording at a fresh read's block is the node's error, never BASIS_STALE", async () => {
    const state: { at?: string; error?: string } = {};
    const client = failingAt(state);
    const pin = await client.at("latest");
    if (pin.status !== "VERIFIED") throw new Error(pin.status);
    Object.assign(state, {
      at: pin.basis.blockHash,
      error: "failed to retrieve Runtime Api version",
    });
    const r = (await readText(client, path(), { lens: L })) as {
      status: string;
      reason?: { code: string };
    };
    expect(r.status).toBe("UNKNOWN");
    expect(r.reason?.code).not.toBe("BASIS_STALE");
  });

  it("(d) a cursor whose block the endpoint no longer holds (getBlockByHash null): BASIS_STALE", async () => {
    const state: { at?: string; unheld?: boolean } = {};
    const client = failingAt(state);
    const first = await readText(client, path(), { lens: L, budget: 1 });
    const cursor = nextOf(first);
    expect(cursor).toBeDefined();
    Object.assign(state, { at: cursor?.basis.blockHash, unheld: true });
    await rpc("evm_mine");
    const r = (await readText(client, path(), {
      lens: L,
      budget: 1,
      ...(cursor ? { cursor } : {}),
    })) as {
      status: string;
      reason?: { code: string; detail?: string };
    };
    expect(r).toMatchObject({ status: "UNKNOWN", reason: { code: "BASIS_STALE" } });
  });
});
