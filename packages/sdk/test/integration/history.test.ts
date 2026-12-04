// SPDX-License-Identifier: MIT
// A file's revision history (parity gap #12): OpenedFile.parent names the revision an edit was made from, and
// revisionHistory walks that one parent chain, newest first, at one block, up to `max`. Account 84 of anvil's public
// development mnemonic.
import { readFileSync } from "node:fs";
import {
  decodeFunctionData,
  decodeFunctionResult,
  encodeFunctionResult,
  keccak256,
  sha256,
  toHex,
} from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { ACTION, createWriter, memoryJournal } from "../../src/actions/index.ts";
import type { FetchLike } from "../../src/chain/rpc.ts";
import { createEfs } from "../../src/client.ts";
import { encode } from "../../src/content/codec.ts";
import {
  bytesToHex,
  type Hex,
  type RecordId,
  type SubjectId,
  ZERO_WORD,
} from "../../src/core/hex.ts";
import { openFile } from "../../src/files/bytes.ts";
import { planEditFile } from "../../src/files/edit.ts";
import { revisionHistory } from "../../src/files/history.ts";
import { ledgerReadsAbi } from "../../src/generated/abis.ts";
import { PURPOSES } from "../../src/generated/constants.ts";
import { recordId } from "../../src/protocol/keys.ts";
import { putEncrypted, putExternal, putInline } from "./recipes.ts";
import { sel, tamperedCalls } from "./tamper.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8")) as {
  seed: { folder: { directoryRecordId: Hex } };
  typeIds: Record<string, Hex>;
};
const docs = deployment.seed.folder.directoryRecordId;
const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
const MN = "test test test test test test test test test test test junk";
const me = mnemonicToAccount(MN, { addressIndex: 84 });
const text = (s: string) => new TextEncoder().encode(s);
const lens = efs.lens.mineFirst(me.address);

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
});

/** A new inline file, edited to each of `edits` in turn; every revision id, oldest first. */
async function editedFile(name: string, edits: string[]) {
  const put = putInline(efs, w.principal, docs, name, text("v1"), keccak256(toHex(name)));
  const created = await w.planActions(put);
  if (created.status !== "PLANNED") throw new Error(created.status);
  expect((await w.run(created.plan)).reconcile?.outcome).toBe("COMMITTED");
  const file = put.file as SubjectId;
  const head = async () => {
    const o = await openFile(efs, { kind: "file", subject: file }, { lens });
    if (o.status !== "PRESENT") throw new Error(o.status);
    return o.file;
  };
  const ids: RecordId[] = [(await head()).revision];
  for (const content of edits) {
    const r = await planEditFile(efs, w, {
      file: { kind: "file", subject: file },
      base: { kind: "revision", recordId: ids[ids.length - 1] as RecordId },
      content: text(content),
      lens,
    });
    if (r.status !== "PLANNED") throw new Error(r.status);
    expect((await w.runSequence(r.parts)).state).toBe("COMPLETE");
    ids.push((await head()).revision);
  }
  return { file, ids };
}

/** A raw inline edit of `file` on top of `parent` (its HEAD at revision 1): the new revision's id. */
async function childOn(file: SubjectId, parent: Hex, content: string): Promise<RecordId> {
  const t = deployment.typeIds;
  const body = encode.childInline(parent, file, text(content));
  const blank = {
    kind: 0,
    typeId: ZERO_WORD,
    bodyHashOrRecordId: ZERO_WORD,
    purpose: ZERO_WORD,
    subject: ZERO_WORD,
    role: ZERO_WORD,
    target: ZERO_WORD,
    expectedRevision: 0n,
    saltOrStrength: ZERO_WORD,
  };
  const child = recordId(t["files-child/1"] as Hex, body) as RecordId;
  const p = await w.planActions({
    actions: [
      {
        ...blank,
        kind: ACTION.PUBLISH,
        typeId: t["files-child/1"] as Hex,
        bodyHashOrRecordId: keccak256(body),
      },
      {
        ...blank,
        kind: ACTION.BIND,
        purpose: PURPOSES.head,
        subject: file,
        target: child,
        expectedRevision: 1n,
      },
    ],
    bodies: [bytesToHex(body), "0x"],
    effects: [{ code: "test.history", args: {} }],
  });
  if (p.status !== "PLANNED") throw new Error(p.status);
  expect((await w.run(p.plan)).reconcile?.outcome).toBe("COMMITTED");
  return child;
}

/** Run a raw put recipe; the recipe's result. */
async function runPut<T extends { actions: unknown; bodies: unknown; effects: unknown }>(
  put: T,
): Promise<T> {
  const p = await w.planActions(put as never);
  if (p.status !== "PLANNED") throw new Error(p.status);
  expect((await w.run(p.plan)).reconcile?.outcome).toBe("COMMITTED");
  return put;
}

describe("revision history", () => {
  it("OpenedFile.parent names the revision an edit was made from; a first revision has none", async () => {
    const { file, ids } = await editedFile("history-parent.txt", ["v2"]);
    const head = await openFile(efs, { kind: "file", subject: file }, { lens });
    if (head.status !== "PRESENT") throw new Error(head.status);
    expect(head.file.parent).toBe(ids[0]);
    const first = await openFile(efs, { kind: "revision", recordId: ids[0] as RecordId, file });
    if (first.status !== "PRESENT") throw new Error(first.status);
    expect(first.file).not.toHaveProperty("parent");
  });

  it("walks the parent chain newest first, to the first revision, at one block", async () => {
    const { file, ids } = await editedFile("history-walk.txt", ["v2", "v3"]);
    const from = { kind: "revision" as const, recordId: ids[2] as RecordId, file };
    const h = await revisionHistory(efs, from);
    if (h.status !== "PRESENT") throw new Error(h.status);
    expect(h.revisions.map((r) => r.revision)).toEqual([ids[2], ids[1], ids[0]]);
    expect(h.revisions.map((r) => r.size)).toEqual([2n, 2n, 2n]);
    expect(h.coverage).toEqual({ state: "COMPLETE" });
    expect(h).not.toHaveProperty("next");
    // Bounded: `max` revisions, then `next` continues the walk.
    const two = await revisionHistory(efs, from, { max: 2 });
    if (two.status !== "PRESENT") throw new Error(two.status);
    expect(two.revisions.map((r) => r.revision)).toEqual([ids[2], ids[1]]);
    expect(two.coverage).toEqual({ state: "PARTIAL", why: "MORE_PAGES" });
    expect(two.next).toEqual({ kind: "revision", recordId: ids[0], file });
    const rest = await revisionHistory(efs, two.next as typeof from);
    expect(rest).toMatchObject({ status: "PRESENT", coverage: { state: "COMPLETE" } });
    if (rest.status === "PRESENT") expect(rest.revisions.map((r) => r.revision)).toEqual([ids[0]]);
  }, 60_000);

  it("the chain refuses an edit whose parent is missing or another file's revision, so a walk never meets one", async () => {
    // FilesChildRule (contracts DESIGN.md, files-child/1): parent == refs[0], and the parent is a revision of the same
    // file. revisionHistory relies on it: a parent that does not open at the basis is the endpoint's fault.
    const { file } = await editedFile("history-guard.txt", []);
    const other = await editedFile("history-guard-other.txt", []);
    const t = deployment.typeIds;
    const blank = {
      kind: 0,
      typeId: ZERO_WORD,
      bodyHashOrRecordId: ZERO_WORD,
      purpose: ZERO_WORD,
      subject: ZERO_WORD,
      role: ZERO_WORD,
      target: ZERO_WORD,
      expectedRevision: 0n,
      saltOrStrength: ZERO_WORD,
    };
    const rawEdit = async (parent: Hex) => {
      const body = encode.childInline(parent, file, text("orphan"));
      const p = await w.planActions({
        actions: [
          {
            ...blank,
            kind: ACTION.PUBLISH,
            typeId: t["files-child/1"] as Hex,
            bodyHashOrRecordId: keccak256(body),
          },
          {
            ...blank,
            kind: ACTION.BIND,
            purpose: PURPOSES.head,
            subject: file,
            target: recordId(t["files-child/1"] as Hex, body),
            expectedRevision: 1n,
          },
        ],
        bodies: [bytesToHex(body), "0x"],
        effects: [{ code: "test.history", args: {} }],
      });
      if (p.status !== "PLANNED") throw new Error(p.status);
      return (await w.run(p.plan)).send;
    };
    const missing = await rawEdit(`0x${"5e".repeat(32)}` as Hex);
    expect(missing).toMatchObject({ status: "STALE", revert: { error: "E_REF" } });
    const foreign = await rawEdit(other.ids[0] as Hex);
    // The validator's refusal (action 0), not a missing ref.
    expect(foreign).toMatchObject({ status: "STALE", revert: { error: "E_REJECTED" } });
    expect((foreign as { revert?: { args?: readonly unknown[] } }).revert?.args?.[0]).toBe(0);
  }, 60_000);

  it("a parent an endpoint calls absent is that endpoint's fault: the walk reads on the next one", async () => {
    const { file, ids } = await editedFile("history-liar.txt", ["v2"]);
    const parent = (ids[0] as Hex).toLowerCase();
    const RECORD = sel(ledgerReadsAbi, "record");
    const B = "http://endpoint-b.invalid/";
    // Endpoint A answers the parent's record() as ABSENT_PROVEN (status 3, no body); B is honest.
    const liar = tamperedCalls((data, result) => {
      if (!data.startsWith(RECORD)) return null;
      const [, id] = decodeFunctionData({ abi: ledgerReadsAbi, data }).args as readonly [Hex, Hex];
      if (id.toLowerCase() !== parent) return null;
      const [, header, , rest] = decodeFunctionResult({
        abi: ledgerReadsAbi,
        functionName: "record",
        data: result,
      }) as unknown as readonly [number, { length: number }, Hex, unknown];
      return encodeFunctionResult({
        abi: ledgerReadsAbi,
        functionName: "record",
        result: [3, { ...header, length: 0 }, "0x", rest] as never,
      });
    });
    const calls = { a: 0, b: 0 };
    const fetch: FetchLike = (url, init) => {
      const which = url === B ? "b" : "a";
      calls[which] += 1;
      return which === "a"
        ? liar(fixture.rpcUrl, init)
        : (globalThis.fetch(fixture.rpcUrl, init as RequestInit) as never);
    };
    const two = createEfs({ rpcs: [fixture.rpcUrl, B], deployment, fetch });
    const from = { kind: "revision" as const, recordId: ids[1] as RecordId, file };
    const h = await revisionHistory(two, from);
    expect(h).toMatchObject({ status: "PRESENT", coverage: { state: "COMPLETE" } });
    if (h.status === "PRESENT")
      expect(h.revisions.map((r) => r.revision)).toEqual([ids[1], ids[0]]);
    expect(calls.b).toBeGreaterThan(0);
    // With the liar alone, the walk is UNKNOWN: never a page cut short, never "no older revision".
    const alone = await revisionHistory(
      createEfs({ rpcs: [fixture.rpcUrl], deployment, fetch: liar }),
      from,
    );
    expect(alone).toMatchObject({ status: "UNKNOWN", reason: { code: "RPC_ERROR" } });
  }, 60_000);

  it("a start no record has is ABSENT_PROVEN", async () => {
    const h = await revisionHistory(efs, {
      kind: "revision",
      recordId: `0x${"6f".repeat(32)}` as RecordId,
    });
    expect(h).toMatchObject({ kind: "efs.history", status: "ABSENT_PROVEN" });
  });
  it("a parent the chain admitted that 0.1 can't open (encrypted content) ends the page UNREADABLE, never UNKNOWN", async () => {
    const put = await runPut(
      putEncrypted(
        efs,
        w.principal,
        docs,
        "history-encrypted.txt",
        5n,
        keccak256(toHex("history-encrypted")),
      ),
    );
    const file = put.file as SubjectId;
    const child = await childOn(file, put.root, "plain on top");
    const h = await revisionHistory(efs, { kind: "revision", recordId: child, file });
    expect(h).toMatchObject({
      status: "PRESENT",
      coverage: {
        state: "PARTIAL",
        why: "UNREADABLE",
        revision: put.root,
        reason: { code: "UNSUPPORTED_PROFILE", retry: "never" },
      },
    });
    if (h.status !== "PRESENT") throw new Error(h.status);
    expect(h.revisions.map((r) => r.revision)).toEqual([child]);
    expect(h).not.toHaveProperty("next");
  }, 60_000);

  it("a parent whose descriptor Type this client doesn't know ends the page UNREADABLE too", async () => {
    const abc = text("abc");
    const put = await runPut(
      putExternal(
        efs,
        w.principal,
        docs,
        "history-unknown-type.txt",
        {
          length: 3n,
          sha256: sha256(abc),
          locator: "ipfs://bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy",
        },
        keccak256(toHex("history-unknown-type")),
      ),
    );
    const file = put.file as SubjectId;
    const first = await openFile(efs, { kind: "file", subject: file }, { lens });
    if (first.status !== "PRESENT") throw new Error(first.status);
    const child = await childOn(file, first.file.revision, "inline on top");
    // A client whose document doesn't name files-external/1 (an older client, a newer descriptor Type).
    const { ["files-external/1"]: _gone, ...typeIds } = deployment.typeIds;
    const older = createEfs({ rpcs: [fixture.rpcUrl], deployment: { ...deployment, typeIds } });
    const h = await revisionHistory(older, { kind: "revision", recordId: child, file });
    expect(h).toMatchObject({
      status: "PRESENT",
      coverage: {
        state: "PARTIAL",
        why: "UNREADABLE",
        revision: first.file.revision,
        reason: { retry: "never" },
      },
    });
  }, 60_000);

  it("max outside 1 to MAX_HISTORY_PAGE, or not whole, is MISUSE", async () => {
    const from = { kind: "revision" as const, recordId: `0x${"11".repeat(32)}` as RecordId };
    for (const max of [0, 101, 1.5, Number.NaN])
      await expect(revisionHistory(efs, from, { max })).rejects.toMatchObject({ code: "MISUSE" });
  });

  it("a start revision of another file than `from.file` is INVALID, never that other file's history", async () => {
    const a = await editedFile("history-start-a.txt", ["v2"]);
    const b = await editedFile("history-start-b.txt", []);
    const h = await revisionHistory(efs, {
      kind: "revision",
      recordId: a.ids[1] as RecordId,
      file: b.file,
    });
    expect(h).toMatchObject({ kind: "efs.history", status: "INVALID" });
  }, 60_000);
});
