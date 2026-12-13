// SPDX-License-Identifier: MIT
// S3a on a real chain: listFolder through everyone. The listed authors' entries come first (their own pages, as a Lens
// of them alone lists them); then, for each name where they are silent, everyone's pick (the newest save, else the
// newest placement: case 8 per name), rows marked `fromEveryone` and `by`. A listed author's mask hides the name. The
// folder's README is one of the rows. Paged with a budget: a page past it comes back with `next`, or UNKNOWN UNFINISHED
// with `next` when no name was final, and the pages together are the whole listing.
// Accounts 924 to 927 of anvil's public development mnemonic (used by no other test file); names are run-unique.
import { readFileSync } from "node:fs";
import { decodeFunctionResult, encodeFunctionResult } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { createWriter, memoryJournal } from "../../src/actions/index.ts";
import type { FetchLike } from "../../src/chain/rpc.ts";
import { createEfs, EVERYONE, type LensEntry } from "../../src/client.ts";
import type { Address, Hex, PrincipalId, RecordId } from "../../src/core/hex.ts";
import { planAdoptRevision } from "../../src/files/adopt.ts";
import type { FileRef } from "../../src/files/bytes.ts";
import { planCreateFile, planCreateFolder } from "../../src/files/entries.ts";
import {
  type FolderCursor,
  type FolderPage,
  type FolderRef,
  type FolderRow,
  type ListFolderOpts,
  listFolder,
  lookupEntry,
} from "../../src/files/folders.ts";
import { findReadme } from "../../src/files/readme.ts";
import { listFolderAll, walkFolder } from "../../src/files/walk.ts";
import { ledgerReadsAbi, topicEveryoneReaderAbi } from "../../src/generated/abis.ts";
import { keyPrincipal } from "../../src/protocol/keys.ts";
import { planHeadRelease, planLoneHide } from "../../src/testing/index.ts";
import { sel, tampered } from "./tamper.ts";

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
async function all(
  o: ListFolderOpts,
  at: FolderRef = P,
  between?: (call: number) => Promise<void>,
  client = efs,
) {
  const rows: FolderRow[] = [];
  const statuses: string[] = [];
  let filtered = 0;
  let cursor: FolderCursor | undefined;
  for (let i = 0; i < 200; i++) {
    if (i > 0 && between) await between(i);
    const page = await listFolder(client, at, { ...o, ...(cursor ? { cursor } : {}) });
    if (page.status === "UNKNOWN" && page.reason.code === "UNFINISHED") {
      statuses.push("UNFINISHED");
      cursor = (page.reason as unknown as { next: FolderCursor }).next;
      continue;
    }
    if (page.status !== "PRESENT")
      throw new Error(`${page.status}: ${page.reason.code} ${page.reason.detail ?? ""}`);
    statuses.push(page.status);
    filtered += page.skipped.filtered;
    rows.push(...page.rows);
    if (!page.next) return { rows, statuses, filtered, coverage: page.coverage };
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
  const visible = ["README.md", "a.txt", "b.txt", "c.txt", "y", "z"];

  it("walks the sealed Everyone queue even while the listed continuation stays empty", async () => {
    const pages: FolderPage[] = [];
    for await (const page of walkFolder(efs, P, { lens: L, limit: 1 })) {
      pages.push(page);
      if (pages.length > 10) throw new Error("the walk did not end");
    }
    const names = pages.flatMap((page) => {
      if (page.status !== "PRESENT") throw new Error(page.reason.code);
      return page.rows.map((row) => row.name);
    });
    expect(names[0]).toBe("a.txt");
    expect(names.sort()).toEqual(visible);
    expect(pages.at(-1)).not.toHaveProperty("next");
  });

  it("gathers all six names through Everyone without upgrading aggregate coverage", async () => {
    const gathered = await listFolderAll(efs, P, { lens: L, limit: 1 });
    if (gathered.status !== "PRESENT") throw new Error(gathered.reason.code);
    expect(gathered.reason).toBeUndefined();
    expect(gathered.next).toBeUndefined();
    expect(gathered.coverage).toEqual({ state: "PARTIAL", why: "RESUMED" });
    expect(gathered.rows.map((row) => row.name).sort()).toEqual(visible);
  });

  it.each([
    { scanStatus: 1 }, // the reader still supplied a continuation
    { scanStatus: 5 },
    { scanStatus: 1, next: "0x" as const }, // early exhaustion, even without the continuation
    { scanStatus: 1, next: "0x" as const, scanned: 0n },
    { selectedSoFar: 0n },
  ])("rejects a contradictory Everyone scan before draining its queue: %o", async (delta) => {
    const client = createEfs({
      rpcs: [fixture.rpcUrl],
      deployment,
      fetch: tampered({
        [sel(topicEveryoneReaderAbi, "everyone")]: (result) => {
          const abi = topicEveryoneReaderAbi;
          const functionName = "everyone";
          const [info, rows] = decodeFunctionResult({ abi, functionName, data: result });
          return encodeFunctionResult({ abi, functionName, result: [{ ...info, ...delta }, rows] });
        },
      }),
    });
    const lens = { principals: [EVERYONE] } as const;
    expect(await listFolder(client, P, { lens, budget: 1 })).toMatchObject({
      status: "UNKNOWN",
      reason: { code: "RPC_ERROR", retry: "transient" },
    });
  });

  it("rejects an Everyone place reader replaying a nonterminal page", async () => {
    // Read one entry to get a genuine nonterminal reply. Replay it once when asked to advance.
    let reply: Hex | undefined;
    let calls = 0;
    const client = createEfs({
      rpcs: [fixture.rpcUrl],
      deployment,
      fetch: tampered({
        [sel(topicEveryoneReaderAbi, "everyone")]: (result) => {
          reply ??= result;
          return ++calls === 2 ? reply : result;
        },
      }),
    });
    const lens = { principals: [EVERYONE] } as const;
    const first = await listFolder(client, P, { lens, budget: 1 });
    if (first.status !== "UNKNOWN" || first.reason.code !== "UNFINISHED")
      throw new Error("expected an unfinished public pick");
    const cursor = (first.reason as unknown as { next: FolderCursor }).next;
    expect(cursor.everyone?.next).not.toBe("0x");
    expect(await listFolder(client, P, { lens, cursor })).toMatchObject({
      status: "UNKNOWN",
      reason: { code: "RPC_ERROR", retry: "transient" },
    });
  });

  it("strangers' files appear after the listed authors' entries, marked fromEveryone", async () => {
    const { rows } = await all({ lens: L });
    const names = rows.map((r) => r.name);
    expect(names[0]).toBe("a.txt");
    expect(rows[0]).toMatchObject({ author: A, kind: "file" });
    expect(rows[0]).not.toHaveProperty("fromEveryone");
    expect([...names].sort()).toEqual(visible); // each name once
    expect(rows.find((r) => r.name === "b.txt")).toMatchObject({
      fromEveryone: true,
      by: "save",
      author: B,
      kind: "file",
      target: { kind: "file", subject: bFile.subject },
      head: { author: B, fromEveryone: true },
    });
    expect(rows.find((r) => r.name === "c.txt")).toMatchObject({ fromEveryone: true, author: C });
    // The last page says the listing is done: COMPLETE (every listed-authors page vouched for, one block).
    const whole = await all({ lens: L });
    expect(whole.coverage).toEqual({ state: "COMPLETE" });
    // Under the listed author alone: only their entry.
    expect((await all({ lens: { principals: [A] } })).rows.map((r) => r.name)).toEqual(["a.txt"]);
  });

  it("a listed author's mask hides a name: it is in no tier", async () => {
    const { rows } = await all({ lens: L });
    expect(rows.map((r) => r.name)).not.toContain("secret");
    // Everyone alone: nothing hides it, in a listing or a lookup ([EVERYONE] lists no author whose mask counts).
    expect((await all({ lens: { principals: [EVERYONE] } })).rows.map((r) => r.name)).toContain(
      "secret",
    );
    expect(
      await lookupEntry(efs, { folder: P, name: "secret" }, { lens: { principals: [EVERYONE] } }),
    ).toMatchObject({ status: "PRESENT", selected: { author: B, fromEveryone: true } });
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

describe("listFolder through everyone: one block, the fill, and a block no longer served", () => {
  let Q: FolderRef;
  const fileAt = (w: Writer, name: string, body: string) =>
    run<{ file: FileRef; revision: RecordId }>(
      w,
      planCreateFile(efs, w, { folder: Q, name, content: text(body), lens: own(w) }),
    );
  beforeAll(async () => {
    Q = (
      await run<{ created: FolderRef }>(
        wa,
        planCreateFolder(efs, wa, {
          folder: { kind: "folder", directory: efs.deployment.root.directoryRecordId as RecordId },
          name: `${RUN}-q`,
          lens: own(wa),
        }),
      )
    ).created;
    await fileAt(wa, "q1", "A's q1\n");
    await fileAt(wb, "q2", "B's q2\n");
    await fileAt(wc, "q3", "C's q3\n");
    // A's entry whose only version is B's: B adopts A's revision, then A takes A's own save back.
    const shared = await fileAt(wa, "shared.txt", "A's shared\n");
    await run(
      wb,
      planAdoptRevision(efs, wb, { file: shared.file, revision: shared.revision, lens: own(wb) }),
    );
    await run(wa, planHeadRelease(efs, wa, { file: shared.file }));
  });

  it("a listed file with no listed version takes it from anyone, as lookupEntry does (row 9)", async () => {
    const { rows } = await all({ lens: L }, Q);
    const row = rows.find((r) => r.name === "shared.txt");
    expect(row).toMatchObject({ author: A, kind: "file", head: { author: B, fromEveryone: true } });
    expect(row).not.toHaveProperty("fromEveryone"); // the entry is A's
    const look = await lookupEntry(efs, { folder: Q, name: "shared.txt" }, { lens: L });
    expect(look).toMatchObject({
      status: "PRESENT",
      selected: { author: A, kind: "file", head: { author: B, fromEveryone: true } },
    });
    // Without the token, A's entry shows no version.
    const plain = await all({ lens: { principals: [A] } }, Q);
    expect(plain.rows.find((r) => r.name === "shared.txt")).toMatchObject({ kind: "other" });
  });

  it("filters the final kind after a paged version fill, counting each skipped name once", async () => {
    const options = { lens: L, budget: 1, limit: 1 };
    const files = await all({ ...options, kinds: ["file"] }, Q);
    expect(files.rows.map((r) => r.name).sort()).toEqual(["q1", "q2", "q3", "shared.txt"]);
    expect(files.rows.find((r) => r.name === "shared.txt")).toMatchObject({
      author: A,
      kind: "file",
      head: { author: B, fromEveryone: true },
    });
    expect(files.filtered).toBe(0);
    expect(files.coverage).toEqual({ state: "COMPLETE" });
  });

  it("does not leak a filled file into other or double-count a replayed page", async () => {
    const other = await all({ lens: L, kinds: ["other"], budget: 1 }, Q);
    expect(other.rows).toEqual([]);
    expect(other.filtered).toBe(4);
    expect(other.coverage).toEqual({ state: "COMPLETE" });
  });

  it("retries a version fill from scratch when the endpoint fails reading its size", async () => {
    const second = "http://endpoint-b.invalid/";
    const broken = tampered({
      [sel(ledgerReadsAbi, "bodySlice")]: () => ({
        error: { code: -32000, message: "size unavailable" },
      }),
    });
    const client = createEfs({
      rpcs: [fixture.rpcUrl, second],
      deployment,
      fetch: (url, init) => (url === second ? tampered({}) : broken)(fixture.rpcUrl, init),
    });
    const first = await listFolder(client, Q, { lens: L, limit: 1 });
    if (first.status !== "PRESENT" || !first.next) throw new Error("no listed continuation");
    const page = await listFolder(client, Q, { lens: L, cursor: first.next, withSize: true });
    expect(page.evidence.attempts.some((a) => a.outcome === "FAILED")).toBe(true);
    expect(page).toMatchObject({
      status: "PRESENT",
      rows: [
        {
          name: "shared.txt",
          head: { author: B, fromEveryone: true },
          typeId: efs.deployment.typeIds["files-root/1"],
          size: 11n,
        },
      ],
    });
  });

  it("a write between two paged calls changes nothing: every page reads at the first call's block", async () => {
    const before = await all({ lens: L }, Q);
    const want = before.rows.map((r) => r.name);
    let wrote = false;
    const paged = await all({ lens: L, budget: 2, limit: 1 }, Q, async (call) => {
      if (call !== 1) return;
      wrote = true;
      await fileAt(wa, "late-a", "A, late\n"); // a listed author's new entry: tier 1
      await fileAt(wd, "late-d", "D, late\n"); // a stranger's: tier 2
    });
    expect(wrote).toBe(true);
    expect(paged.rows.map((r) => r.name)).toEqual(want); // no name twice, none dropped, none new
    expect(paged.coverage).toEqual({ state: "COMPLETE" });
    const after = (await all({ lens: L }, Q)).rows.map((r) => r.name);
    expect(after).toEqual(expect.arrayContaining([...want, "late-a", "late-d"]));
  });

  it("a cursor whose block no endpoint still serves is BASIS_STALE: list again from the start", async () => {
    let pruned: string | undefined;
    const pruning: FetchLike = async (url, init) => {
      const sent = JSON.parse(init.body ?? "null");
      const reqs = (Array.isArray(sent) ? sent : [sent]) as {
        id: number;
        method: string;
        params?: [unknown, { blockHash?: string }];
      }[];
      if (
        pruned &&
        reqs.some((r) => r.method === "eth_call" && r.params?.[1]?.blockHash === pruned)
      ) {
        const outs = reqs.map((r) => ({
          jsonrpc: "2.0",
          id: r.id,
          error: { code: -32000, message: "missing trie node" },
        }));
        const body = JSON.stringify(Array.isArray(sent) ? outs : outs[0]);
        return {
          ok: true,
          status: 200,
          headers: new Headers({ "content-type": "application/json" }),
          text: async () => body,
          arrayBuffer: async () => new TextEncoder().encode(body).buffer as ArrayBuffer,
        } as never;
      }
      return (await fetch(url, init as RequestInit)) as never;
    };
    const client = createEfs({ rpcs: [fixture.rpcUrl], deployment, fetch: pruning });
    const first = await listFolder(client, Q, { lens: L, limit: 1 });
    expect(first.status).toBe("PRESENT");
    const next = first.status === "PRESENT" ? first.next : undefined;
    expect(next?.at).toBeDefined();
    pruned = next?.at?.blockHash;
    // A new block, so the cursor's block is old.
    await fetch(fixture.rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "evm_mine", params: [] }),
    });
    const r = await listFolder(client, Q, { lens: L, limit: 1, cursor: next as FolderCursor });
    expect(r).toMatchObject({ status: "UNKNOWN", reason: { code: "BASIS_STALE" } });
    expect(r.status === "UNKNOWN" && r.reason.detail).toMatch(/read again from the start/);
    // Another client's cursor (this file's client sealed none of it) is refused before any read.
    const theirs = await listFolder(efs, Q, { lens: L, limit: 1, cursor: next as FolderCursor });
    expect(theirs).toMatchObject({ status: "UNKNOWN", reason: { code: "CURSOR_REFUSED" } });
  });
});
