// SPDX-License-Identifier: MIT
// A folder id that no record has, at the block read, is INVALID NO_RECORD with retry "transient" (PM ruling,
// 2026-12-04): the folder may be newer than that block, or the endpoint may lag, so it is never "never". A record of
// another Type is still UNSUPPORTED_PROFILE, retry "never". Account 83 of anvil's public development mnemonic.
import { readFileSync } from "node:fs";
import { toHex } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { describe, expect, inject, it } from "vitest";
import { createWriter, memoryJournal } from "../../src/actions/index.ts";
import type { FetchLike } from "../../src/chain/rpc.ts";
import { createEfs } from "../../src/client.ts";
import type { Address, Hex, RecordId } from "../../src/core/hex.ts";
import { planCreateFile, planCreateFolder } from "../../src/files/entries.ts";
import {
  type FolderRef,
  lookupEntry,
  type ParentRef,
  resolvePath,
} from "../../src/files/folders.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8")) as {
  seed: { files: { name: string; headRecordId: string }[] };
};
const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
const MN = "test test test test test test test test test test test junk";
const me = mnemonicToAccount(MN, { addressIndex: 83 });

async function rpc(method: string, params: unknown[] = []): Promise<unknown> {
  const res = await fetch(fixture.rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return ((await res.json()) as { result?: unknown }).result;
}

/** Two endpoints: the first stuck at block `at` (no finality yet), the second the fixture as it is. */
function lagFirst(at: bigint) {
  type Req = { id: number; method: string; params: unknown[] };
  const fetchImpl: FetchLike = async (url, init) => {
    const lag = url.includes("lag=1");
    const body = JSON.parse(init.body ?? "null") as Req | Req[];
    const all = Array.isArray(body) ? body : [body];
    const list = lag
      ? all.map((r) =>
          r.method === "eth_getBlockByNumber" && r.params[0] === "latest"
            ? { ...r, params: [`0x${at.toString(16)}`, ...r.params.slice(1)] }
            : r.method === "eth_getBlockByNumber" && r.params[0] === "finalized"
              ? { ...r, params: ["earliest", ...r.params.slice(1)] }
              : r,
        )
      : all;
    const res = await fetch(url.replace(/[?&]lag=1/, ""), {
      ...init,
      body: JSON.stringify(Array.isArray(body) ? list : list[0]),
    } as RequestInit);
    const text = await res.text();
    return {
      ok: res.ok,
      status: res.status,
      headers: res.headers,
      text: async () => text,
      arrayBuffer: async () => new ArrayBuffer(0),
    };
  };
  const sep = fixture.rpcUrl.includes("?") ? "&" : "?";
  return createEfs({
    rpcs: [`${fixture.rpcUrl}${sep}lag=1`, fixture.rpcUrl],
    deployment,
    fetch: fetchImpl,
  });
}

describe("a folder id no record has is NO_RECORD, transient", () => {
  const nowhere: FolderRef = { kind: "folder", directory: `0x${"4e".repeat(32)}` as RecordId };
  const revision: FolderRef = {
    kind: "folder",
    directory: deployment.seed.files[0]?.headRecordId as RecordId,
  };

  it("lookupEntry and resolvePath from an id nothing has: INVALID NO_RECORD, retry transient, the block named", async () => {
    const l = await lookupEntry(efs, { folder: nowhere, name: "x" });
    expect(l).toMatchObject({
      status: "INVALID",
      reason: { code: "NO_RECORD", retry: "transient" },
    });
    if (l.status !== "INVALID" || !l.basis) throw new Error(l.status);
    expect(l.reason.detail).toBe(`no record has this id at block ${l.basis.blockNumber}`);
    const p = await resolvePath(efs, { from: nowhere, segments: ["x", "y"] });
    expect(p).toMatchObject({
      status: "INVALID",
      segment: 0,
      reason: { code: "NO_RECORD", retry: "transient" },
    });
  });

  it("a record of another Type is still UNSUPPORTED_PROFILE, retry never", async () => {
    for (const r of [
      await lookupEntry(efs, { folder: revision, name: "x" }),
      await resolvePath(efs, { from: revision, segments: ["x"] }),
    ])
      expect(r).toMatchObject({
        status: "INVALID",
        reason: { code: "UNSUPPORTED_PROFILE", retry: "never" },
      });
  });

  it("a folder made after the read's block is NO_RECORD there, and PRESENT with atLeast", async () => {
    await rpc("anvil_setBalance", [me.address, toHex(10n ** 20n)]);
    const before = BigInt((await rpc("eth_blockNumber")) as Hex);
    const w = await createWriter(efs, {
      authorizer: { kind: "local", profile: "direct", account: me },
      journal: memoryJournal(),
    });
    const home: ParentRef = { kind: "home", address: me.address.toLowerCase() as Address };
    const made = await planCreateFolder(efs, w, { folder: home, name: "made-later" });
    if (made.status !== "PLANNED") throw new Error(made.status);
    expect((await w.runSequence(made.parts)).state).toBe("COMPLETE");
    const folder: FolderRef = { kind: "folder", directory: made.review.created.directory };
    const file = await planCreateFile(efs, w, {
      folder,
      name: "hello.txt",
      content: new TextEncoder().encode("hello"),
    });
    if (file.status !== "PLANNED") throw new Error(file.status);
    const done = await w.runSequence(file.parts);
    expect(done.state).toBe("COMPLETE");
    if (done.state !== "COMPLETE" || !done.visibleAt) throw new Error("no visibleAt");
    // The first endpoint is stuck before the folder was made: no record has its id there, which is no proof of
    // anything, so it may be tried again.
    const lagging = lagFirst(before);
    expect(await lookupEntry(lagging, { folder, name: "hello.txt" })).toMatchObject({
      status: "INVALID",
      reason: {
        code: "NO_RECORD",
        retry: "transient",
        detail: `no record has this id at block ${before}`,
      },
    });
    // At or after the block the save was seen at, the first endpoint is behind and the second answers.
    const mine = { principals: [w.principal] };
    expect(
      await lookupEntry(
        lagging,
        { folder, name: "hello.txt" },
        { atLeast: done.visibleAt, lens: mine },
      ),
    ).toMatchObject({ status: "PRESENT" });
    expect(
      await resolvePath(
        lagging,
        { from: folder, segments: ["hello.txt"] },
        { atLeast: done.visibleAt, lens: mine },
      ),
    ).toMatchObject({ status: "PRESENT" });
  }, 60_000);
});
