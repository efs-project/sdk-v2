// SPDX-License-Identifier: MIT
// S4's paged path reads through everyone, owed from S4 (S3b brief, item 2): readPath, openPath and resolvePath under a
// Lens ending with the token, read a page at a time (a small budget, UNKNOWN UNFINISHED with `next`).
//   (a) A write between two pages: every call of one read reads at the first call's block (the sealed cursor carries
//       it), so a newer save landing in between is not part of this read's answer: it is the answer at that block,
//       never a mix of two states. A fresh read sees the write.
//   (b) A dead block: when the node no longer serves the cursor's block (pruned: "missing trie node"), the next page is
//       UNKNOWN BASIS_STALE, "read again from the start", whether the first probe finds it gone or a later call does.
//       openFile (a FileRef), fileVersions' decision and listFolder, paged the same way, too.
// The node's error is injected at the transport, as the other paging tests do. Accounts 985 to 987 of anvil's public
// development mnemonic (used by no other test file); every name is run-unique.
import { readFileSync } from "node:fs";
import { toFunctionSelector } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { createWriter, memoryJournal } from "../../src/actions/index.ts";
import { createEfs, EVERYONE, type LensEntry } from "../../src/client.ts";
import type { Address, PrincipalId, RecordId } from "../../src/core/hex.ts";
import type { FileRef } from "../../src/files/bytes.ts";
import { openFile } from "../../src/files/bytes.ts";
import { planCreateFile, planCreateFolder } from "../../src/files/entries.ts";
import type { EveryoneCursor } from "../../src/files/everyone.ts";
import {
  type FolderCursor,
  type FolderRef,
  listFolder,
  openObject,
  openPath,
  resolvePath,
} from "../../src/files/folders.ts";
import { readText } from "../../src/files/read.ts";
import { fileVersions } from "../../src/files/versions.ts";
import { keyPrincipal } from "../../src/protocol/keys.ts";
import { rewrittenReplies } from "./tamper.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8")) as { ledger: Address };
const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
const MNEMONIC = "test test test test test test test test test test test junk";
const accounts = [985, 986, 987].map((i) => mnemonicToAccount(MNEMONIC, { addressIndex: i }));
const RUN = `evp${Date.now().toString(36)}`;
const text = (s: string) => new TextEncoder().encode(s);
const journal = memoryJournal();
type Writer = Awaited<ReturnType<typeof createWriter>>;
let wa: Writer; // A: the listed author, owner of the folder
let wb: Writer; // B, C: strangers
let wc: Writer;
let A: PrincipalId;
let L: { principals: LensEntry[] };
let P: FolderRef;
let DOC: FileRef; // B's doc: no listed author has a version of it, so under [A, everyone] anyone's decides
const root = (): FolderRef => ({
  kind: "folder",
  directory: efs.deployment.root.directoryRecordId as RecordId,
});
const rpc = (method: string, params: unknown[] = []) =>
  fetch(fixture.rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
const run = async <T>(w: Writer, planned: Promise<unknown>): Promise<T> => {
  const p = (await planned) as { status: string; parts?: unknown; review?: T };
  if (p.status !== "PLANNED") throw new Error(`not planned: ${p.status}`);
  expect((await w.runSequence(p.parts as never)).state).toBe("COMPLETE");
  return p.review as T;
};
const fileIn = (w: Writer, folder: FolderRef, name: string, body: string) =>
  run<{ file: FileRef; revision: RecordId }>(
    w,
    planCreateFile(efs, w, {
      folder,
      name,
      content: text(body),
      lens: { principals: [w.principal] },
    }),
  );

type Next = { next?: EveryoneCursor };
const nextOf = (r: { status: string; reason?: unknown }): EveryoneCursor | undefined =>
  r.status === "UNKNOWN" && (r.reason as { code?: string })?.code === "UNFINISHED"
    ? (r.reason as Next).next
    : undefined;

/** The three paged path reads, each from its first call; `cursor` reads on. */
const reads = {
  readText: (client: typeof efs, budget: number, cursor?: EveryoneCursor) =>
    readText(client, [`${RUN}-p`, "doc"], { lens: L, budget, ...(cursor ? { cursor } : {}) }),
  resolvePath: (client: typeof efs, budget: number, cursor?: EveryoneCursor) =>
    resolvePath(
      client,
      { from: root(), segments: [`${RUN}-p`, "doc"] },
      { lens: L, budget, ...(cursor ? { cursor } : {}) },
    ),
  openPath: (client: typeof efs, budget: number, cursor?: EveryoneCursor) =>
    openPath(
      client,
      { kind: "path", folder: root().directory, names: [`${RUN}-p`, "doc"] },
      { lens: L, budget, ...(cursor ? { cursor } : {}) },
    ),
};

beforeAll(async () => {
  for (const a of accounts) await rpc("anvil_setBalance", [a.address, "0x56bc75e2d63100000"]);
  const ws = await Promise.all(
    accounts.map((account) =>
      createWriter(efs, { authorizer: { kind: "local", profile: "direct", account }, journal }),
    ),
  );
  [wa, wb, wc] = ws as [Writer, Writer, Writer];
  A = keyPrincipal(accounts[0]?.address as Address);
  L = { principals: [A, EVERYONE] };
  P = (
    await run<{ created: FolderRef }>(
      wa,
      planCreateFolder(efs, wa, { folder: root(), name: `${RUN}-p`, lens: { principals: [A] } }),
    )
  ).created;
  DOC = (await fileIn(wb, P, "doc", "B's doc\n")).file; // a stranger's file: the only one at the name, for now
}, 300_000);

describe("a paged path read through everyone", () => {
  for (const [name, read] of Object.entries(reads))
    it(`${name} holds the walk and its verified block through preliminary reads`, async () => {
      const cursor = nextOf(await read(efs, 1));
      if (!cursor?.walk) throw new Error("expected an unfinished path");
      const origin = BigInt(cursor.basis.blockNumber);
      const pending = read(efs, 100, cursor);
      cursor.basis.blockNumber = "0";
      cursor.walk.chain.length = 0;
      const result = await pending;
      const path = "path" in result ? result.path : result;
      expect(path).toMatchObject({
        status: "PRESENT",
        basis: { blockNumber: origin },
        chain: [{ author: A }, { author: wb.principal }],
      });
    });

  it("the file readers share a decision cursor but not the caller's mutable block", async () => {
    const cursor = nextOf(await openFile(efs, DOC, { lens: L, budget: 1 }));
    if (!cursor) throw new Error("expected an unfinished file");
    const basis = { blockNumber: BigInt(cursor.basis.blockNumber) };
    const pending = Promise.all([
      openObject(efs, DOC.subject, { lens: L, cursor }),
      openFile(efs, DOC, { lens: L, cursor }),
      fileVersions(efs, DOC, { lens: L, everyone: { cursor } }),
    ]);
    cursor.basis.blockNumber = "0";
    expect(await pending).toMatchObject([
      { status: "FILE", basis, open: { status: "PRESENT" } },
      { status: "PRESENT", basis, file: { author: wb.principal } },
      { status: "PRESENT", basis, decision: { kind: "version", author: wb.principal } },
    ]);
  });

  it("(a) a write between two pages: the read is its first call's block, whole; a fresh read sees the write", async () => {
    const whole = await readText(efs, [`${RUN}-p`, "doc"], { lens: L });
    expect(whole).toMatchObject({ status: "VERIFIED", text: "B's doc\n", fromEveryone: true });
    let r = await reads.readText(efs, 1);
    let cursor = nextOf(r);
    expect(cursor, "a budget of 1 pages the read").toBeDefined();
    // C saves a newer file at the same name: under the token it would now win.
    await fileIn(wc, P, "doc", "C's doc\n");
    let calls = 0;
    while (cursor) {
      expect(++calls).toBeLessThan(60);
      r = await reads.readText(efs, 1, cursor);
      cursor = nextOf(r);
    }
    expect(r).toMatchObject({ status: "VERIFIED", text: "B's doc\n" }); // the first call's block, not a mix
    expect(calls).toBeGreaterThan(0);
    // resolvePath and openPath, paged from before the write too: read on at their own first block.
    for (const name of ["resolvePath", "openPath"] as const) {
      const first = await reads[name](efs, 1);
      const c0 = nextOf(first);
      expect(c0, name).toBeDefined();
      await fileIn(wb, P, `other-${name}`, "noise\n"); // a write between, elsewhere in the folder
      let x = await reads[name](efs, 1, c0);
      let c = nextOf(x);
      for (let i = 0; c && i < 60; i++) {
        x = await reads[name](efs, 1, c);
        c = nextOf(x);
      }
      // Its first block was after C's save: C's file.
      expect(x, name).toMatchObject({ status: "PRESENT", entry: { fromEveryone: true } });
      expect((x as { entry: { selected: { author: string } } }).entry.selected.author).toBe(
        wc.principal,
      );
    }
    // A fresh read sees C's save.
    expect(await readText(efs, [`${RUN}-p`, "doc"], { lens: L })).toMatchObject({
      status: "VERIFIED",
      text: "C's doc\n",
    });
  });

  const ledgerIndex = toFunctionSelector("index()");
  /** A client whose node answers eth_calls at `pruned` as a pruned node does: every one, or every one but the probe. */
  const pruningClient = (state: { pruned?: string | undefined; probeServed: boolean }) =>
    createEfs({
      rpcs: [fixture.rpcUrl],
      deployment,
      fetch: rewrittenReplies((method, params) => {
        const [call, block] = params as [{ to?: string; data?: string }, { blockHash?: string }?];
        if (method !== "eth_call" || !state.pruned || block?.blockHash !== state.pruned)
          return undefined;
        // The cursor's probe (files/everyone.ts pinAt: Ledger.index() at the block).
        const probe =
          call.to?.toLowerCase() === deployment.ledger.toLowerCase() && call.data === ledgerIndex;
        if (probe && state.probeServed) return undefined;
        return { error: { code: -32000, message: "missing trie node" } };
      }),
    });

  /** The file reads paged under the token: openFile (a FileRef) and fileVersions' decision; their `next`. */
  const fileReads = {
    openFile: async (client: typeof efs, budget: number, cursor?: EveryoneCursor) => {
      const r = await openFile(client, DOC, { lens: L, budget, ...(cursor ? { cursor } : {}) });
      return { r, next: nextOf(r) };
    },
    fileVersions: async (client: typeof efs, budget: number, cursor?: EveryoneCursor) => {
      const r = await fileVersions(client, DOC, {
        lens: L,
        everyone: { budget, ...(cursor ? { cursor } : {}) },
      });
      const d = r.status === "PRESENT" ? r.decision : undefined;
      const next = d?.kind === "unknown" ? (d.reason as { next?: EveryoneCursor }).next : nextOf(r);
      return { r, next };
    },
    listFolder: async (client: typeof efs, budget: number, cursor?: EveryoneCursor) => {
      const r = await listFolder(client, P, {
        lens: L,
        budget,
        limit: 1,
        ...(cursor ? { cursor: cursor as unknown as FolderCursor } : {}),
      });
      const next = (r.status === "PRESENT" ? r.next : nextOf(r)) as unknown as
        | EveryoneCursor
        | undefined;
      return { r, next };
    },
  };

  for (const [name, read] of Object.entries(fileReads))
    it(`(b) a dead block met mid-read by ${name} (paged): BASIS_STALE, read again from the start`, async () => {
      const state: { pruned?: string | undefined; probeServed: boolean } = { probeServed: true };
      const client = pruningClient(state);
      const first = await read(client, 1);
      expect(first.next, `${name}: a budget of 1 pages it`).toBeDefined();
      const at = first.next as unknown as {
        basis?: { blockHash: string };
        at?: { blockHash: string };
      };
      state.pruned = (at.basis ?? at.at)?.blockHash;
      await rpc("evm_mine"); // the cursor's block is an old one now
      const { r } = (await read(client, 1, first.next)) as {
        r: { status: string; reason?: { code: string; detail?: string } };
      };
      expect(r, name).toMatchObject({ status: "UNKNOWN", reason: { code: "BASIS_STALE" } });
      expect(r.reason?.detail, name).toMatch(/read again from the start/);
    });

  for (const probeServed of [false, true])
    it(`(b) a dead block: BASIS_STALE, read again from the start (${probeServed ? "met mid-read" : "the probe finds it gone"})`, async () => {
      const state: { pruned?: string | undefined; probeServed: boolean } = { probeServed };
      const client = pruningClient(state);
      for (const [name, read] of Object.entries(reads)) {
        const first = await read(client, 1);
        const cursor = nextOf(first);
        expect(cursor, name).toBeDefined();
        state.pruned = cursor?.basis.blockHash;
        await rpc("evm_mine"); // the cursor's block is an old one now
        const r = (await read(client, 1, cursor)) as {
          status: string;
          stage?: string;
          reason?: { code: string; detail?: string };
        };
        expect(r, name).toMatchObject({ status: "UNKNOWN", reason: { code: "BASIS_STALE" } });
        expect(r.reason?.detail, name).toMatch(/read again from the start/);
        if (name === "readText") expect(r.stage).toBe("path");
        state.pruned = undefined;
      }
    });
});
