// SPDX-License-Identifier: MIT
// A folder's README (v1 parity gap #14), a convention, not a ruling: planReadme is planCreateFile named README.md with
// no media type, directly in the folder; findReadme finds it in a listing. A second planReadme in the same place is
// NAME_TAKEN_MINE, as any name of your own: open it and save a new version instead. Account 91 of anvil's public
// development mnemonic.
import { readFileSync } from "node:fs";
import { toHex } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { createWriter, memoryJournal } from "../../src/actions/index.ts";
import { createEfs } from "../../src/client.ts";
import type { Address } from "../../src/core/hex.ts";
import { openFile, readBytes } from "../../src/files/bytes.ts";
import { listFolder, type ParentRef } from "../../src/files/folders.ts";
import { findReadme, planReadme, README_NAME } from "../../src/files/readme.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8"));
const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
const me = mnemonicToAccount("test test test test test test test test test test test junk", {
  addressIndex: 91,
});
const home: ParentRef = { kind: "home", address: me.address.toLowerCase() as Address };
const lens = efs.lens.mineFirst(me.address);
const text = new TextEncoder().encode("# My folder\n\nWhat is in here.\n");

async function rpc(method: string, params: unknown[] = []): Promise<unknown> {
  const res = await fetch(fixture.rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return ((await res.json()) as { result?: unknown }).result;
}

let w: Awaited<ReturnType<typeof createWriter>>;
beforeAll(async () => {
  await rpc("anvil_setBalance", [me.address, toHex(10n ** 20n)]);
  w = await createWriter(efs, {
    authorizer: { kind: "local", profile: "direct", account: me },
    journal: memoryJournal(),
  });
}, 60_000);

describe("planReadme and findReadme", () => {
  it("plans README.md with no media type in the folder; the listing's findReadme names it; its bytes read back", async () => {
    const p = await planReadme(efs, w, { folder: home, content: text, lens });
    if (p.status !== "PLANNED") throw new Error(p.status);
    expect(p.review).toMatchObject({ name: README_NAME, folder: home, mediaType: "" });
    const done = await w.runSequence(p.parts);
    expect(done.state).toBe("COMPLETE");
    const page = await listFolder(efs, home, {
      lens,
      atLeast: done.visibleAt as { blockNumber: bigint },
    });
    if (page.status !== "PRESENT") throw new Error(page.status);
    const found = findReadme(page.rows);
    expect(found).toMatchObject({
      name: "README.md",
      kind: "file",
      target: { kind: "file", subject: p.review.file.subject },
    });
    const o = await openFile(efs, p.review.file, { lens });
    if (o.status !== "PRESENT") throw new Error(o.status);
    const r = await readBytes(efs, o.file);
    expect(r.grade).toBe("VERIFIED");
    expect(r.bytes).toEqual(text);
  });

  it("a second planReadme in the same place is NAME_TAKEN_MINE, and plans nothing", async () => {
    // Self-contained: make the first README unless an earlier test already did.
    const first = await planReadme(efs, w, { folder: home, content: text, lens });
    if (first.status === "PLANNED")
      expect((await w.runSequence(first.parts)).state).toBe("COMPLETE");
    else expect(first).toMatchObject({ refused: [{ code: "NAME_TAKEN_MINE" }] });
    const again = await planReadme(efs, w, { folder: home, content: text, lens });
    expect(again).toMatchObject({ status: "REFUSED", refused: [{ code: "NAME_TAKEN_MINE" }] });
  });
});
