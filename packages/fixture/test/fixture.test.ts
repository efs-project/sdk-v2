// SPDX-License-Identifier: MIT
// The client's live-chain path end to end: start a fixture chain, pin it, edit the seeded readme.txt as the fixture
// principal through an EIP-1193 provider that forwards eth_sendTransaction to anvil's unlocked account, read the new
// HEAD back under the default Lens, then stop the chain and see it gone.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createWriter, memoryJournal } from "../../sdk/src/actions/index.ts";
import type { Eip1193Like } from "../../sdk/src/chain/rpc.ts";
import { createEfs } from "../../sdk/src/client.ts";
import type { Hex, RecordId, SubjectId } from "../../sdk/src/core/hex.ts";
import { openFile, readBytes } from "../../sdk/src/files/bytes.ts";
import { planEditFile } from "../../sdk/src/files/edit.ts";
import { type FixtureChain, startFixtureChain, stopFixtureChain } from "../src/index.ts";

let chain: FixtureChain;
beforeAll(async () => {
  chain = await startFixtureChain({ ttlSeconds: 300 });
});
afterAll(async () => {
  await chain?.stop();
});

const rpc = async (method: string, params: unknown[] = []): Promise<unknown> => {
  const res = await fetch(chain.rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const j = (await res.json()) as { result?: unknown; error?: { message: string } };
  if (j.error) throw new Error(j.error.message);
  return j.result;
};

describe("startFixtureChain", () => {
  it("starts a pinned deployment with the seed and unlocked accounts", async () => {
    expect(chain.chainId).toBe(31337);
    expect(chain.accounts.unlocked).toHaveLength(10);
    expect(chain.accounts.fixture.address.toLowerCase()).toBe(
      (chain.accounts.unlocked[0] as Hex).toLowerCase(),
    );
    expect(chain.seed.files.map((f) => f.name)).toEqual([
      "readme.txt",
      "big.bin",
      "remote.txt",
      "kite.txt",
    ]);
    expect(chain.contracts.commit).toMatch(/^[0-9a-f]{40}$/);
    const efs = createEfs({ rpcs: [chain.rpcUrl], deployment: chain.deployment });
    expect((await efs.at("latest")).status).toBe("VERIFIED");
  });

  it("wallet(): an EIP-1193 provider for an unlocked account, which anvil signs for", async () => {
    const w = chain.wallet();
    expect(w.account).toBe(chain.accounts.fixture.address);
    expect(await w.request({ method: "eth_accounts" })).toEqual([w.account]);
    expect(await w.request({ method: "eth_chainId" })).toBe("0x7a69");
    const other = chain.wallet(chain.accounts.unlocked[3]);
    expect(await other.request({ method: "eth_requestAccounts" })).toEqual([
      chain.accounts.unlocked[3],
    ]);
    const hash = await other.request({
      method: "eth_sendTransaction",
      params: [{ from: other.account, to: other.account, value: "0x1" }],
    });
    expect(hash).toMatch(/^0x[0-9a-f]{64}$/);
    // Like a wallet, it signs only for its own account (EIP-1193 4100 "unauthorized").
    await expect(
      other.request({
        method: "eth_sendTransaction",
        params: [{ from: chain.accounts.unlocked[4], to: other.account, value: "0x1" }],
      }),
    ).rejects.toMatchObject({ code: 4100 });
    // A JSON-RPC error keeps its code, as a wallet's would.
    await expect(w.request({ method: "no_suchMethod" })).rejects.toMatchObject({ code: -32601 });
    expect(() => chain.wallet("0x000000000000000000000000000000000000dEaD")).toThrow(/unlocked/);
  });

  it("edits the seeded readme through an unlocked-account wallet (the client's live e2e path)", async () => {
    const efs = createEfs({ rpcs: [chain.rpcUrl], deployment: chain.deployment });
    const wallet: Eip1193Like = chain.wallet();
    const writer = await createWriter(efs, {
      authorizer: { kind: "eip1193", profile: "direct", provider: wallet },
      journal: memoryJournal(),
    });
    const readme = chain.seed.files.find((f) => f.name === "readme.txt");
    if (!readme) throw new Error("no readme.txt in the seed");
    const file = { kind: "file" as const, subject: readme.subjectId as SubjectId };
    const opened = await openFile(efs, file);
    if (opened.status !== "PRESENT") throw new Error(opened.status);
    expect(opened.file.revision).toBe(readme.headRecordId);
    const edit = await planEditFile(efs, writer, {
      file,
      base: { kind: "revision", recordId: opened.file.revision as RecordId },
      content: new TextEncoder().encode("Meeting moved to 11:00.\n"),
    });
    if (edit.status !== "PLANNED") throw new Error(edit.status);
    expect(edit.review).toMatchObject({ guard: "own-head", visibleInLens: true, parts: 1 });
    expect((await writer.runSequence(edit.parts)).state).toBe("COMPLETE");
    const after = await openFile(efs, file);
    if (after.status !== "PRESENT") throw new Error(after.status);
    expect(after.file.revision).toBe(edit.review.revision);
    expect(new TextDecoder().decode((await readBytes(efs, after.file)).bytes)).toBe(
      "Meeting moved to 11:00.\n",
    );
  });

  it("a sticky chain id and lease name: the deployment is built for that chain", async () => {
    const id = 3133742;
    const name = `efs-dev-test-${process.pid}`;
    const other = await startFixtureChain({ chainId: id, name, ttlSeconds: 120 });
    try {
      expect([other.name, other.chainId]).toEqual([name, id]);
      const call = async (method: string) => {
        const res = await fetch(other.rpcUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: [] }),
        });
        return ((await res.json()) as { result: unknown }).result;
      };
      expect(await call("eth_chainId")).toBe(`0x${id.toString(16)}`);
      const d = other.deployment as {
        chainId: number;
        realmId: string;
        domainSeparator: string;
        activation: { acceptedChainId: number };
        rpc: { chainId: number };
      };
      // The realm's activation and the chain block carry the id; the realm and its domain are this chain's own.
      expect([d.chainId, d.activation.acceptedChainId, d.rpc.chainId]).toEqual([id, id, id]);
      const base = chain.deployment as { realmId: string; domainSeparator: string };
      expect(d.realmId).not.toBe(base.realmId);
      expect(d.domainSeparator).not.toBe(base.domainSeparator);
      const efs = createEfs({ rpcs: [other.rpcUrl], deployment: other.deployment });
      expect((await efs.at("latest")).status).toBe("VERIFIED");
    } finally {
      await other.stop();
    }
  });

  it("refuses a bad chain id or lease name before starting anything", async () => {
    for (const chainId of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])
      await expect(startFixtureChain({ chainId })).rejects.toThrow(/chainId must be/);
    for (const name of ["", "../x", "-dash", "a".repeat(65), "with space"])
      await expect(startFixtureChain({ name })).rejects.toThrow(/must match/);
  });

  it("a sticky name left running (kill -9): the next start is refused; stopFixtureChain clears it", async () => {
    const home = mkdtempSync(join(tmpdir(), "efs-dev-test-"));
    const name = `efs-dev-sticky-${process.pid}`;
    try {
      const orphan = await startFixtureChain({ name, home, ttlSeconds: 120 }); // its process "dies": never stopped
      await expect(startFixtureChain({ name, home, ttlSeconds: 120 })).rejects.toThrow(
        /already leased/,
      );
      expect(await stopFixtureChain({ name, home })).toEqual({ existed: true, wasLive: true });
      expect(await stopFixtureChain({ name, home })).toEqual({ existed: false, wasLive: false }); // a no-op
      await expect(
        fetch(orphan.rpcUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
        }),
      ).rejects.toThrow();
      await orphan.stop(); // already stopped by someone else: still harmless
      const again = await startFixtureChain({ name, home, ttlSeconds: 120 });
      expect(again.name).toBe(name);
      await again.stop();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("stopFixtureChain refuses a bad name or a missing home", async () => {
    await expect(stopFixtureChain({ name: "../x", home: tmpdir() })).rejects.toThrow(/must match/);
    await expect(stopFixtureChain({ name: "ok", home: "" })).rejects.toThrow(/home is required/);
  });

  it("stop() ends anvil, and a second stop() is harmless", async () => {
    const other = await startFixtureChain({ ttlSeconds: 120 });
    expect(await rpc("eth_chainId")).toBe("0x7a69");
    await other.stop();
    await other.stop();
    await expect(
      fetch(other.rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
      }),
    ).rejects.toThrow();
  });
});
