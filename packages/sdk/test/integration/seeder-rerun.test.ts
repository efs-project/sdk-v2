// SPDX-License-Identifier: MIT
// Re-running a seed (the v2 seeder prototype's findings F3 and F4, 2026-12-04). F3: NAME_TAKEN_MINE says what your
// entry at the name points at (`existing`: its target and the admission that set it), so a second run needs no lookup
// to get a folder's ref or a file to edit. F4: an edit whose new revision would carry exactly the base's content (the
// same descriptor record, or the same inline bytes) is UNCHANGED, never a no-op revision. Two accounts of anvil's
// public development mnemonic (indexes 125 and 126, used by no other test file), funded here.
import { readFileSync } from "node:fs";
import { sha256 } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { createWriter, memoryJournal } from "../../src/actions/index.ts";
import { createEfs } from "../../src/client.ts";
import type { Address, PrincipalId, RecordId, SubjectId } from "../../src/core/hex.ts";
import { openFile } from "../../src/files/bytes.ts";
import { planEditFile } from "../../src/files/edit.ts";
import {
  planCreateFile,
  planCreateFolder,
  planHideEntries,
  planMoveEntries,
} from "../../src/files/entries.ts";
import { type FolderRef, lookupEntry, type ParentRef } from "../../src/files/folders.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8"));
const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
const MNEMONIC = "test test test test test test test test test test test junk"; // anvil's public dev mnemonic
const rae = mnemonicToAccount(MNEMONIC, { addressIndex: 125 });
const sol = mnemonicToAccount(MNEMONIC, { addressIndex: 126 });
const text = (s: string) => new TextEncoder().encode(s);
const writerFor = (account: typeof rae) =>
  createWriter(efs, {
    authorizer: { kind: "local", profile: "direct", account },
    journal: memoryJournal(),
  });
const homeR: ParentRef = { kind: "home", address: rae.address.toLowerCase() as Address };

const rpc = async (method: string, params: unknown[]) => {
  const r = await fetch(fixture.rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return ((await r.json()) as { result: unknown }).result;
};

let wr: Awaited<ReturnType<typeof writerFor>>;
let ws: Awaited<ReturnType<typeof writerFor>>;
let R: PrincipalId;
let both: { principals: PrincipalId[] };

/** Plan, expect PLANNED, send, expect COMPLETE; returns the review. */
const run = async <R>(
  writer: typeof wr,
  planned: Promise<
    | { status: "PLANNED"; parts: Parameters<typeof wr.runSequence>[0]; review: R }
    | { status: string }
  >,
) => {
  const p = await planned;
  if (p.status !== "PLANNED")
    throw new Error(
      `not planned: ${JSON.stringify(p, (_k, v) => (typeof v === "bigint" ? `${v}` : v))}`,
    );
  const done = await writer.runSequence(
    (p as { parts: Parameters<typeof wr.runSequence>[0] }).parts,
  );
  expect(done.state).toBe("COMPLETE");
  return (p as { review: R }).review;
};
const revisionOf = async (subject: SubjectId) => {
  const o = await openFile(efs, { kind: "file", subject }, { lens: both });
  if (o.status !== "PRESENT") throw new Error(`file is ${o.status}`);
  return o.file.revision;
};
/** The admission that last set the entry this Lens shows at (folder, name). */
const admissionAt = async (folder: ParentRef, name: string) => {
  const look = await lookupEntry(efs, { folder, name }, { lens: both });
  if (look.status !== "PRESENT") throw new Error(`entry is ${look.status}`);
  return look.selected.admission;
};

beforeAll(async () => {
  for (const a of [rae, sol]) await rpc("anvil_setBalance", [a.address, "0x56bc75e2d63100000"]); // 100 ETH
  wr = await writerFor(rae);
  ws = await writerFor(sol);
  R = wr.principal;
  both = { principals: [R, ws.principal] };
}, 60_000);

describe("NAME_TAKEN_MINE says what is there (F3)", () => {
  let kit: FolderRef;
  let a: SubjectId;
  beforeAll(async () => {
    const made = await run(
      wr,
      planCreateFolder(efs, wr, { folder: homeR, name: "kit", lens: both }),
    );
    kit = { kind: "folder", directory: made.created.directory };
    const f = await run(
      wr,
      planCreateFile(efs, wr, { folder: homeR, name: "a.txt", content: text("a"), lens: both }),
    );
    a = f.file.subject;
  }, 60_000);

  it("a create, folder or file, names your entry's target and the admission that set it", async () => {
    const file = {
      target: { kind: "file", subject: a },
      admission: await admissionAt(homeR, "a.txt"),
    };
    const folder = { target: kit, admission: await admissionAt(homeR, "kit") };
    expect(file.admission).toBeGreaterThan(0n);
    expect(
      await planCreateFile(efs, wr, {
        folder: homeR,
        name: "a.txt",
        content: text("b"),
        lens: both,
      }),
    ).toMatchObject({
      status: "REFUSED",
      refused: [{ index: 0, code: "NAME_TAKEN_MINE", entry: { name: "a.txt" }, existing: file }],
    });
    expect(
      await planCreateFolder(efs, wr, { folder: homeR, name: "kit", lens: both }),
    ).toMatchObject({
      status: "REFUSED",
      refused: [{ code: "NAME_TAKEN_MINE", existing: folder }],
    });
    expect(
      await planCreateFolder(efs, wr, { folder: homeR, name: "a.txt", lens: both }),
    ).toMatchObject({
      status: "REFUSED",
      refused: [{ code: "NAME_TAKEN_MINE", existing: file }],
    });
  });

  it("a move onto your own name, and a hide of your own entry, name it too; other refusals carry none", async () => {
    const moved = await planMoveEntries(efs, wr, {
      moves: [{ from: { folder: homeR, name: "a.txt" }, to: { name: "kit" } }],
      lens: both,
    });
    expect(moved).toMatchObject({
      status: "REFUSED",
      refused: [{ code: "NAME_TAKEN_MINE", existing: { target: kit } }],
    });
    const hidden = await planHideEntries(efs, wr, {
      entries: [{ folder: homeR, name: "a.txt" }],
      lens: both,
    });
    expect(hidden).toMatchObject({
      status: "REFUSED",
      refused: [{ code: "NAME_TAKEN_MINE", existing: { target: { kind: "file", subject: a } } }],
    });
    const nowhere: FolderRef = { kind: "folder", directory: `0x${"ab".repeat(32)}` as RecordId };
    const absent = await planCreateFile(efs, wr, {
      folder: nowhere,
      name: "x",
      content: text("x"),
    });
    expect(absent).toMatchObject({ status: "REFUSED", refused: [{ code: "FOLDER_ABSENT" }] });
    if (absent.status === "REFUSED") expect(absent.refused[0]).not.toHaveProperty("existing");
  });
});

describe("an edit with nothing new is UNCHANGED (F4)", () => {
  const edit = async (
    subject: SubjectId,
    content: Parameters<typeof planEditFile>[2]["content"],
    mediaType?: string,
    w = wr,
  ) =>
    planEditFile(efs, w, {
      file: { kind: "file", subject },
      base: { kind: "revision", recordId: await revisionOf(subject) },
      content,
      lens: both,
      ...(mediaType !== undefined ? { mediaType } : {}),
    });

  it("inline: the same bytes are UNCHANGED; a media type or other bytes are a new revision", async () => {
    const f = await run(
      wr,
      planCreateFile(efs, wr, {
        folder: homeR,
        name: "same.txt",
        content: text("same"),
        lens: both,
      }),
    );
    const subject = f.file.subject;
    const head = { kind: "revision", recordId: f.revision, file: subject };
    expect(await edit(subject, text("same"))).toMatchObject({
      kind: "efs.editPlan",
      status: "UNCHANGED",
      head,
      headAuthor: R,
    });
    expect(await edit(subject, text("same"), "")).toMatchObject({ status: "UNCHANGED", head });
    expect(await edit(subject, text("same"), "text/plain")).toMatchObject({
      status: "PLANNED",
      review: { layout: "chunk" },
    });
    expect(await edit(subject, text("same!"))).toMatchObject({ status: "PLANNED" });
  });

  it("under a descriptor: the same bytes and media type are UNCHANGED; another type or none is not", async () => {
    const f = await run(
      wr,
      planCreateFile(efs, wr, {
        folder: homeR,
        name: "typed.txt",
        content: text("typed"),
        mediaType: "text/plain",
        lens: both,
      }),
    );
    expect(f.layout).toBe("chunk");
    const subject = f.file.subject;
    expect(await edit(subject, text("typed"))).toMatchObject({ status: "UNCHANGED" }); // keeps the base's type
    expect(await edit(subject, text("typed"), "TEXT/plain")).toMatchObject({ status: "UNCHANGED" });
    expect(await edit(subject, text("typed"), "text/html")).toMatchObject({ status: "PLANNED" });
    expect(await edit(subject, text("typed"), "")).toMatchObject({
      status: "PLANNED",
      review: { layout: "inline" },
    });
  });

  it("external: the same location record is UNCHANGED; the same bytes at another locator are not", async () => {
    const payload = text("far away");
    const ext = (locator: string) => ({
      kind: "external" as const,
      length: BigInt(payload.length),
      sha256: sha256(payload),
      locator,
      verify: false, // the record path only: reading a location first is covered in swarm.test.ts
    });
    const f = await run(
      wr,
      planCreateFile(efs, wr, {
        folder: homeR,
        name: "far.bin",
        content: ext(`bzz://${"c1".repeat(32)}`),
        lens: both,
      }),
    );
    const subject = f.file.subject;
    expect(await edit(subject, ext(`bzz://${"c1".repeat(32)}`))).toMatchObject({
      status: "UNCHANGED",
    });
    expect(await edit(subject, ext(`bzz://${"c2".repeat(32)}`))).toMatchObject({
      status: "PLANNED",
    });
  });

  it("another author's version: UNCHANGED names whose it is; a stale base is BASE_CHANGED first", async () => {
    const f = await run(
      wr,
      planCreateFile(efs, wr, {
        folder: homeR,
        name: "theirs.txt",
        content: text("v1"),
        lens: both,
      }),
    );
    const subject = f.file.subject;
    // Sol saves Rae's bytes again: Rae's version is what this Lens shows, and nothing would change.
    expect(await edit(subject, text("v1"), undefined, ws)).toMatchObject({
      status: "UNCHANGED",
      headAuthor: R,
    });
    await run(
      wr,
      planEditFile(efs, wr, {
        file: { kind: "file", subject },
        base: { kind: "revision", recordId: f.revision },
        content: text("v2"),
        lens: both,
      }),
    );
    // Identical to the old base, but the base is no longer the HEAD: the base check comes first.
    expect(
      await planEditFile(efs, wr, {
        file: { kind: "file", subject },
        base: { kind: "revision", recordId: f.revision },
        content: text("v1"),
        lens: both,
      }),
    ).toMatchObject({ status: "BASE_CHANGED" });
  });
});
