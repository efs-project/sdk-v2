// SPDX-License-Identifier: MIT
// Walking a folder (v1 parity gap #2): walkFolder yields every page, each read at a block no older than the page
// before; listFolderAll gathers them up to maxRows. A listing read over several pages is never COMPLETE (a page
// reached from a cursor never proves the whole listing): it is PARTIAL "RESUMED" with no `next`, and "no `next`" is
// the test for "every page read". Account 85 of anvil's public development mnemonic.
import { readFileSync } from "node:fs";
import { toHex } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { createWriter, memoryJournal } from "../../src/actions/index.ts";
import { createEfs } from "../../src/client.ts";
import type { Address, RecordId } from "../../src/core/hex.ts";
import { planCreateFile } from "../../src/files/entries.ts";
import { type FolderPage, listFolder, type ParentRef } from "../../src/files/folders.ts";
import { listFolderAll, walkFolder } from "../../src/files/walk.ts";
import { tamperedCalls } from "./tamper.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8"));
const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
const me = mnemonicToAccount("test test test test test test test test test test test junk", {
  addressIndex: 85,
});
const home: ParentRef = { kind: "home", address: me.address.toLowerCase() as Address };
const lens = efs.lens.mineFirst(me.address);
const NAMES = ["a.txt", "b.txt", "c.txt", "d.txt", "e.txt"];

async function rpc(method: string, params: unknown[] = []): Promise<unknown> {
  const res = await fetch(fixture.rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return ((await res.json()) as { result?: unknown }).result;
}

beforeAll(async () => {
  await rpc("anvil_setBalance", [me.address, toHex(10n ** 20n)]);
  const w = await createWriter(efs, {
    authorizer: { kind: "local", profile: "direct", account: me },
    journal: memoryJournal(),
  });
  for (const name of NAMES) {
    const made = await planCreateFile(efs, w, {
      folder: home,
      name,
      content: new TextEncoder().encode(name),
    });
    if (made.status !== "PLANNED") throw new Error(`${name}: ${made.status}`);
    expect((await w.runSequence(made.parts)).state).toBe("COMPLETE");
  }
}, 120_000);

const names = (rows: readonly { name: string }[]) => rows.map((r) => r.name).sort();

describe("walkFolder and listFolderAll", () => {
  it("one page that holds the whole listing: COMPLETE, one page, no next", async () => {
    const all = await listFolderAll(efs, home, { lens });
    if (all.status !== "PRESENT") throw new Error(all.status);
    expect(names(all.rows)).toEqual(NAMES);
    expect(all.coverage).toEqual({ state: "COMPLETE" });
    expect(all.pages).toBe(1);
    expect(all).not.toHaveProperty("next");
  });

  it("read to the end over several pages: every row, PARTIAL RESUMED, no next", async () => {
    const all = await listFolderAll(efs, home, { lens, limit: 2 });
    if (all.status !== "PRESENT") throw new Error(all.status);
    expect(names(all.rows)).toEqual(NAMES);
    expect(all.pages).toBe(3);
    expect(all.coverage).toEqual({ state: "PARTIAL", why: "RESUMED" });
    expect(all).not.toHaveProperty("next");
    expect(all).not.toHaveProperty("reason");
  });

  it("maxRows stops it with `next`, never more rows than asked; the cursor carries on", async () => {
    const some = await listFolderAll(efs, home, { lens, limit: 2, maxRows: 3 });
    if (some.status !== "PRESENT") throw new Error(some.status);
    expect(some.rows).toHaveLength(3);
    expect(some.coverage).toEqual({ state: "PARTIAL", why: "MORE_PAGES" });
    if (!some.next) throw new Error("no next");
    const rest = await listFolderAll(efs, home, { lens, limit: 2, cursor: some.next });
    if (rest.status !== "PRESENT") throw new Error(rest.status);
    expect(names([...some.rows, ...rest.rows])).toEqual(NAMES);
    expect(rest.coverage).toEqual({ state: "PARTIAL", why: "RESUMED" });
    expect(rest).not.toHaveProperty("next");
  });

  it("walkFolder yields each page, each at a block no older than the one before, and stops with no next", async () => {
    const pages: FolderPage[] = [];
    for await (const page of walkFolder(efs, home, { lens, limit: 2 })) pages.push(page);
    expect(pages).toHaveLength(3);
    const rows = pages.flatMap((p) => (p.status === "PRESENT" ? p.rows : []));
    expect(names(rows)).toEqual(NAMES);
    const blocks = pages.map((p) => p.basis?.blockNumber ?? -1n);
    for (let i = 1; i < blocks.length; i++)
      expect(blocks[i] as bigint).toBeGreaterThanOrEqual(blocks[i - 1] as bigint);
    expect(pages.at(-1)).not.toHaveProperty("next");
  });

  it("a later page that fails: the rows read so far, PARTIAL MORE_PAGES, `next` to retry and the reason", async () => {
    const first = await listFolder(efs, home, { lens, limit: 2 });
    if (first.status !== "PRESENT" || !first.next) throw new Error("no second page");
    // Every call that carries the first page's continuation fails: the second page can't be read anywhere.
    const cont = first.next.continuation.slice(2).toLowerCase();
    const broken = createEfs({
      rpcs: [fixture.rpcUrl],
      deployment,
      fetch: tamperedCalls((data) =>
        data.toLowerCase().includes(cont) ? { error: { code: -32000, message: "down" } } : null,
      ),
    });
    const all = await listFolderAll(broken, home, { lens, limit: 2 });
    if (all.status !== "PRESENT") throw new Error(all.status);
    expect(all.rows).toHaveLength(2);
    expect(all.pages).toBe(1);
    expect(all.coverage).toEqual({ state: "PARTIAL", why: "MORE_PAGES" });
    expect(all.next).toEqual(first.next);
    expect(all.reason).toBeDefined();
    // walkFolder yields the failed page and stops there.
    const pages: FolderPage[] = [];
    for await (const page of walkFolder(broken, home, { lens, limit: 2 })) pages.push(page);
    expect(pages.map((p) => p.status)).toEqual(["PRESENT", "UNKNOWN"]);
  });

  it("a first page that isn't PRESENT is the answer, with its own status", async () => {
    const nowhere: ParentRef = { kind: "folder", directory: `0x${"7a".repeat(32)}` as RecordId };
    const page = await listFolder(efs, nowhere);
    const all = await listFolderAll(efs, nowhere);
    expect(page.status).not.toBe("PRESENT");
    expect(all).toMatchObject({ kind: "efs.folderAll", status: page.status });
  });

  it("maxRows outside 1 to 10,000 is MISUSE", async () => {
    await expect(listFolderAll(efs, home, { lens, maxRows: 0 })).rejects.toMatchObject({
      code: "MISUSE",
    });
    await expect(listFolderAll(efs, home, { lens, maxRows: 10_001 })).rejects.toMatchObject({
      code: "MISUSE",
    });
  });
});
