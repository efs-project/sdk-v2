// SPDX-License-Identifier: MIT
// S3a on a real chain: listFolder through everyone. The listed authors' entries come first (their own pages, as a Lens
// of them alone lists them); then, for each name where they are silent, everyone's pick (the newest save, else the
// newest placement: case 8 per name), rows marked `fromEveryone` and `by`. A listed author's mask hides the name. The
// folder's README is one of the rows. Paged with a budget: a page past it comes back with `next`, or UNKNOWN UNFINISHED
// with `next` when no name was final, and the pages together are the whole listing.
// Accounts 924 to 927 of anvil's public development mnemonic (used by no other test file); names are run-unique.
import { readFileSync } from "node:fs";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { createWriter, memoryJournal } from "../../src/actions/index.ts";
import { createEfs, EVERYONE, type LensEntry } from "../../src/client.ts";
import type { Address, PrincipalId, RecordId } from "../../src/core/hex.ts";
import type { FileRef } from "../../src/files/bytes.ts";
import { planCreateFile, planCreateFolder } from "../../src/files/entries.ts";
import {
  type FolderCursor,
  type FolderRef,
  type FolderRow,
  type ListFolderOpts,
  listFolder,
} from "../../src/files/folders.ts";
import { findReadme } from "../../src/files/readme.ts";
import { keyPrincipal } from "../../src/protocol/keys.ts";
import { planHeadRelease, planLoneHide } from "../../src/testing/index.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8")) as { ledger: Address };
const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
const MNEMONIC = "test test test test test test test test test test test junk";
const accounts = [924, 925, 926, 927].map((i) => mnemonicToAccount(MNEMONIC, { addressIndex: i }));
const RUN = `evl${Date.now().toString(36)}`;
const text = (s: string) => new TextEncoder().encode(s);
const journal = memoryJournal();
type Writer = Awaited<ReturnType<typeof createWriter>>;
let wa: Writer;
let wb: Writer;
let wc: Writer;
let wd: Writer;
let A: PrincipalId;
let B: PrincipalId;
let C: PrincipalId;
let L: { principals: LensEntry[] };
let P: FolderRef;
let bFile: FileRef;

const run = async <T>(w: Writer, planned: Promise<unknown>): Promise<T> => {
  const p = (await planned) as { status: string; parts?: unknown; review?: T };
  if (p.status !== "PLANNED")
    throw new Error(
      `not planned: ${JSON.stringify(p, (_k, v) => (typeof v === "bigint" ? `${v}` : v))}`,
    );
  expect((await w.runSequence(p.parts as never)).state).toBe("COMPLETE");
  return p.review as T;
};
const own = (w: Writer) => ({ principals: [w.principal] });
const fileIn = (w: Writer, name: string, body: string) =>
  run<{ file: FileRef; revision: RecordId }>(
    w,
    planCreateFile(efs, w, { folder: P, name, content: text(body), lens: own(w) }),
  );
const folderIn = async (w: Writer, name: string) =>
  (
    await run<{ created: FolderRef }>(
      w,
      planCreateFolder(efs, w, { folder: P, name, lens: own(w) }),
    )
  ).created;

/** Every page of the listing, read on through `next` and UNFINISHED; the pages' statuses too. */
async function all(o: ListFolderOpts) {
  const rows: FolderRow[] = [];
  const statuses: string[] = [];
  let cursor: FolderCursor | undefined;
  for (let i = 0; i < 200; i++) {
    const page = await listFolder(efs, P, { ...o, ...(cursor ? { cursor } : {}) });
    if (page.status === "UNKNOWN" && page.reason.code === "UNFINISHED") {
      statuses.push("UNFINISHED");
      cursor = (page.reason as unknown as { next: FolderCursor }).next;
      continue;
    }
    if (page.status !== "PRESENT")
      throw new Error(`${page.status}: ${page.reason.code} ${page.reason.detail ?? ""}`);
    statuses.push(page.status);
    rows.push(...page.rows);
    if (!page.next) return { rows, statuses };
    cursor = page.next;
  }
  throw new Error("the listing never ended");
}

beforeAll(async () => {
  for (const a of accounts)
    await fetch(fixture.rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "anvil_setBalance",
        params: [a.address, "0x56bc75e2d63100000"],
      }),
    });
  const ws = await Promise.all(
    accounts.map((account) =>
      createWriter(efs, { authorizer: { kind: "local", profile: "direct", account }, journal }),
    ),
  );
  [wa, wb, wc, wd] = ws as [Writer, Writer, Writer, Writer];
  [A, B, C] = accounts.map((a) => keyPrincipal(a.address)) as [
    PrincipalId,
    PrincipalId,
    PrincipalId,
  ];
  L = { principals: [A, EVERYONE] };
  P = (
    await run<{ created: FolderRef }>(
      wa,
      planCreateFolder(efs, wa, {
        folder: { kind: "folder", directory: efs.deployment.root.directoryRecordId as RecordId },
        name: `${RUN}-dir`,
        lens: own(wa),
      }),
    )
  ).created;
  await fileIn(wa, "a.txt", "A's\n"); // the listed author's own entry
  bFile = (await fileIn(wb, "b.txt", "B's\n")).file; // strangers' entries
  await fileIn(wc, "c.txt", "C's\n");
  await fileIn(wb, "README.md", "# B's readme\n"); // a stranger's README
  await fileIn(wb, "secret", "hidden by A\n");
  await run(wa, planLoneHide(efs, wa, { folder: P, name: "secret", lens: own(wa) }));
  // Case 8 per name: B's file "z" (a save), then C's folder "z" (the newer placement); D's file "y" with its save taken
  // back, then C's folder "y".
  await fileIn(wb, "z", "B's z\n");
  await folderIn(wc, "z");
  const y = await fileIn(wd, "y", "D's y\n");
  await run(wd, planHeadRelease(efs, wd, { file: y.file }));
  await folderIn(wc, "y");
});

describe("listFolder through everyone", () => {
  it("strangers' files appear after the listed authors' entries, marked fromEveryone", async () => {
    const { rows } = await all({ lens: L });
    const names = rows.map((r) => r.name);
    expect(names[0]).toBe("a.txt");
    expect(rows[0]).toMatchObject({ author: A, kind: "file" });
    expect(rows[0]).not.toHaveProperty("fromEveryone");
    expect([...names].sort()).toEqual(["README.md", "a.txt", "b.txt", "c.txt", "y", "z"]); // each name once
    expect(rows.find((r) => r.name === "b.txt")).toMatchObject({
      fromEveryone: true,
      by: "save",
      author: B,
      kind: "file",
      target: { kind: "file", subject: bFile.subject },
      head: { author: B, fromEveryone: true },
    });
    expect(rows.find((r) => r.name === "c.txt")).toMatchObject({ fromEveryone: true, author: C });
    // Under the listed author alone: only their entry.
    expect((await all({ lens: { principals: [A] } })).rows.map((r) => r.name)).toEqual(["a.txt"]);
  });

  it("a listed author's mask hides a name: it is in no tier", async () => {
    const { rows } = await all({ lens: L });
    expect(rows.map((r) => r.name)).not.toContain("secret");
    // Everyone alone: nothing hides it.
    expect((await all({ lens: { principals: [EVERYONE] } })).rows.map((r) => r.name)).toContain(
      "secret",
    );
  });

  it("case 8 in a listing: a file with a save beats a newer folder; with no save, the folder", async () => {
    const { rows } = await all({ lens: L });
    expect(rows.find((r) => r.name === "z")).toMatchObject({ kind: "file", by: "save", author: B });
    expect(rows.find((r) => r.name === "y")).toMatchObject({
      kind: "folder",
      by: "placement",
      author: C,
      target: { kind: "folder" },
    });
  });

  it("the folder's README is included: a stranger's README.md is the folder's README", async () => {
    const { rows } = await all({ lens: L });
    expect(findReadme(rows)).toMatchObject({ name: "README.md", author: B, fromEveryone: true });
  });

  it("paging: a small budget reads on through next and UNFINISHED to the same listing", async () => {
    const whole = await all({ lens: L });
    const paged = await all({ lens: L, budget: 1, limit: 1 });
    expect(paged.rows.map((r) => [r.name, r.author, r.by])).toEqual(
      whole.rows.map((r) => [r.name, r.author, r.by]),
    );
    expect(paged.statuses).toContain("UNFINISHED");
    expect(paged.statuses.length).toBeGreaterThan(whole.statuses.length);
  });
});
