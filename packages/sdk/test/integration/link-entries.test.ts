// SPDX-License-Identifier: MIT
// Hardlinks on a real chain (planLinkEntries, v1 parity gap #13). A link is one more entry for an existing file: the
// name record when missing, then a FOLDER bind, with nothing released, so the file stays where it was and every entry
// opens the same file. Covered here: the review (alsoPlaced, the Lens view) and the save's effect; a batch that shares
// one new name record; another author's file; replacing your own removed entry; another author's entry at the name;
// the refusals (all listed, by index): NOT_A_FILE for a created subject no author has a version of, NOT_IN_LENS for
// a file the plan's Lens shows no version of; and the MISUSE cases. Two accounts of anvil's public development mnemonic
// (indexes 118 and 119, used by no other test file), funded here.
import { readFileSync } from "node:fs";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { createWriter, memoryJournal } from "../../src/actions/index.ts";
import { createEfs } from "../../src/client.ts";
import type { Address, PrincipalId, RecordId, SubjectId } from "../../src/core/hex.ts";
import type { FileRef } from "../../src/files/bytes.ts";
import {
  planCreateFile,
  planCreateFolder,
  planLinkEntries,
  planOtherEntry,
  planRemoveEntries,
} from "../../src/files/entries.ts";
import {
  type FolderRef,
  listFolder,
  lookupEntry,
  type ParentRef,
  parentSubject,
} from "../../src/files/folders.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8"));
const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
const MNEMONIC = "test test test test test test test test test test test junk"; // anvil's public dev mnemonic
const ada = mnemonicToAccount(MNEMONIC, { addressIndex: 118 });
const ben = mnemonicToAccount(MNEMONIC, { addressIndex: 119 });
const text = (s: string) => new TextEncoder().encode(s);
const journal = memoryJournal();
const writerFor = (account: typeof ada) =>
  createWriter(efs, { authorizer: { kind: "local", profile: "direct", account }, journal });
const homeA: ParentRef = { kind: "home", address: ada.address.toLowerCase() as Address };
const homeB: ParentRef = { kind: "home", address: ben.address.toLowerCase() as Address };

const rpc = async (method: string, params: unknown[]) => {
  const r = await fetch(fixture.rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return ((await r.json()) as { result: unknown }).result;
};

let wa: Awaited<ReturnType<typeof writerFor>>;
let wb: Awaited<ReturnType<typeof writerFor>>;
let A: PrincipalId;
let B: PrincipalId;
let both: { principals: PrincipalId[] };
let shelf: FolderRef;
let file: FileRef;
const stamp = Date.now().toString(36);

/** Plan, expect PLANNED, send, expect COMPLETE; returns the review and the save's id. */
const run = async <R>(
  writer: typeof wa,
  planned: Promise<
    | { status: "PLANNED"; parts: Parameters<typeof wa.runSequence>[0]; review: R }
    | { status: string }
  >,
) => {
  const p = await planned;
  if (p.status !== "PLANNED")
    throw new Error(
      `not planned: ${JSON.stringify(p, (_k, v) => (typeof v === "bigint" ? `${v}` : v))}`,
    );
  const done = await writer.runSequence(
    (p as { parts: Parameters<typeof wa.runSequence>[0] }).parts,
  );
  expect(done.state).toBe("COMPLETE");
  return { review: (p as { review: R }).review, sequenceId: done.sequenceId };
};

/** What this Lens shows at (folder, name): the selected row's author and target, or null. */
const shown = async (folder: ParentRef, name: string) => {
  const look = await lookupEntry(efs, { folder, name }, { lens: both });
  return look.status === "PRESENT"
    ? { author: look.selected.author, target: look.selected.target }
    : null;
};

beforeAll(async () => {
  for (const a of [ada, ben]) await rpc("anvil_setBalance", [a.address, "0x56bc75e2d63100000"]); // 100 ETH
  wa = await writerFor(ada);
  wb = await writerFor(ben);
  A = wa.principal;
  B = wb.principal;
  both = { principals: [A, B] };
  const made = await run(
    wa,
    planCreateFolder(efs, wa, { folder: homeA, name: `shelf-${stamp}`, lens: both }),
  );
  shelf = { kind: "folder", directory: made.review.created.directory };
  const f = await run(
    wa,
    planCreateFile(efs, wa, { folder: homeA, name: "a.txt", content: text("a"), lens: both }),
  );
  file = f.review.file;
}, 60_000);

describe("planLinkEntries (fixture)", () => {
  it("places an existing file in another folder too: one file, two entries, nothing released", async () => {
    const linked = await run(
      wa,
      planLinkEntries(efs, wa, {
        entries: [{ folder: shelf, name: "a-link.txt", target: file }],
        lens: both,
      }),
    );
    // The review: one live placement already points at the file (its entry in A's home); the link is visible.
    expect(linked.review).toMatchObject({
      kind: "efs.linkReview",
      author: A,
      parts: 1,
      records: 1, // a-link.txt's name record is new
      entries: [
        {
          entry: { folder: shelf, name: "a-link.txt" },
          target: file,
          alsoPlaced: 1,
          visibleInLens: true,
          shownInstead: null,
        },
      ],
    });
    // The save says what it did, from the journal alone.
    expect((await journal.getSequence(linked.sequenceId))?.effect).toEqual({
      kind: "files.link",
      entries: [{ folder: shelf.directory, name: "a-link.txt", target: file.subject }],
    });
    // Both entries open the same file; the first one is still there.
    expect(await shown(shelf, "a-link.txt")).toEqual({ author: A, target: file });
    expect(await shown(homeA, "a.txt")).toEqual({ author: A, target: file });
    const listed = await listFolder(efs, shelf, { lens: both });
    expect(
      listed.status === "PRESENT" && listed.rows.find((r) => r.name === "a-link.txt"),
    ).toMatchObject({ kind: "file", author: A, target: file });
    // A second link counts both earlier placements.
    const again = await planLinkEntries(efs, wa, {
      entries: [{ folder: shelf, name: "a-link-2.txt", target: file }],
      lens: both,
    });
    expect(again).toMatchObject({ status: "PLANNED", review: { entries: [{ alsoPlaced: 2 }] } });
  });

  it("links several entries in one save; a new name shared by two folders is published once", async () => {
    const name = `twin-${stamp}.txt`;
    const linked = await run(
      wa,
      planLinkEntries(efs, wa, {
        entries: [
          { folder: homeA, name, target: file },
          { folder: shelf, name, target: file },
        ],
        lens: both,
      }),
    );
    expect(linked.review).toMatchObject({
      records: 1,
      entries: [{ entry: { folder: homeA, name } }, { entry: { folder: shelf, name } }],
    });
    expect((await journal.getSequence(linked.sequenceId))?.effect).toEqual({
      kind: "files.link",
      entries: [
        { folder: parentSubject(efs, homeA), name, target: file.subject },
        { folder: shelf.directory, name, target: file.subject },
      ],
    });
    for (const where of [homeA, shelf])
      expect(await shown(where, name)).toEqual({ author: A, target: file });
  });

  it("links another author's file into your own home", async () => {
    const linked = await run(
      wb,
      planLinkEntries(efs, wb, {
        entries: [{ folder: homeB, name: "adas-a.txt", target: file }],
        lens: both,
      }),
    );
    expect(linked.review).toMatchObject({
      author: B,
      entries: [{ target: file, visibleInLens: true, shownInstead: null }],
    });
    // A's file under a Lens that has A: a file row, B's entry pointing at it.
    const listed = await listFolder(efs, homeB, { lens: both });
    expect(
      listed.status === "PRESENT" && listed.rows.find((r) => r.name === "adas-a.txt"),
    ).toMatchObject({ kind: "file", author: B, target: file });
  });

  it("replaces your own removed entry at the name, as a create does", async () => {
    const other = await run(
      wa,
      planCreateFile(efs, wa, {
        folder: shelf,
        name: "swap.txt",
        content: text("old"),
        lens: both,
      }),
    );
    await run(
      wa,
      planRemoveEntries(efs, wa, { entries: [{ folder: shelf, name: "swap.txt" }], lens: both }),
    );
    expect(await shown(shelf, "swap.txt")).toBeNull();
    const linked = await run(
      wa,
      planLinkEntries(efs, wa, {
        entries: [{ folder: shelf, name: "swap.txt", target: file }],
        lens: both,
      }),
    );
    expect(linked.review).toMatchObject({ records: 0, entries: [{ visibleInLens: true }] });
    // The save is a link, not a restore: it points at another file than the one removed.
    expect((await journal.getSequence(linked.sequenceId))?.effect).toEqual({
      kind: "files.link",
      entries: [{ folder: shelf.directory, name: "swap.txt", target: file.subject }],
    });
    expect(await shown(shelf, "swap.txt")).toEqual({ author: A, target: file });
    expect(other.review.file).not.toEqual(file);
  });

  it("another author's entry at the name is not a refusal: the review says whose entry this Lens shows", async () => {
    // B's own entry at a.txt in A's home: A comes first in this Lens, so A's entry shows instead.
    const p = await planLinkEntries(efs, wb, {
      entries: [{ folder: homeA, name: "a.txt", target: file }],
      lens: both,
    });
    expect(p).toMatchObject({
      status: "PLANNED",
      review: { entries: [{ visibleInLens: false, shownInstead: { author: A } }] },
    });
  });

  it("refuses as a whole and lists every refusal by index: FOLDER_ABSENT, NAME_TAKEN_MINE, TARGET_ABSENT", async () => {
    const nowhere: FolderRef = { kind: "folder", directory: `0x${"ab".repeat(32)}` as RecordId };
    const ghost: FileRef = { kind: "file", subject: `0x${"cd".repeat(32)}` as SubjectId };
    const p = await planLinkEntries(efs, wa, {
      entries: [
        { folder: nowhere, name: "x.txt", target: file },
        { folder: homeA, name: "a.txt", target: file }, // A's own entry already holds it
        { folder: shelf, name: "ghost.txt", target: ghost },
        { folder: nowhere, name: "both.txt", target: ghost },
      ],
      lens: both,
    });
    expect(p).toMatchObject({
      status: "REFUSED",
      refused: [
        { index: 0, code: "FOLDER_ABSENT", entry: { folder: nowhere, name: "x.txt" } },
        {
          index: 1,
          code: "NAME_TAKEN_MINE",
          entry: { folder: homeA, name: "a.txt" },
          existing: { target: file, admission: expect.any(BigInt) }, // what your entry points at (seeder F3)
        },
        { index: 2, code: "TARGET_ABSENT", entry: { folder: shelf, name: "ghost.txt" } },
        { index: 3, code: "FOLDER_ABSENT" },
        { index: 3, code: "TARGET_ABSENT" },
      ],
    });
    if (p.status === "REFUSED") expect(p.refused).toHaveLength(5);
  });

  it("refuses NOT_A_FILE before any send: a created subject no author has a version of, under any Lens", async () => {
    // A created subject never given a file version: a listing shows its entry as kind "other".
    const made = await run(
      wa,
      planOtherEntry(efs, wa, { folder: shelf, name: `other-${stamp}`, lens: both }),
    );
    const notFile: FileRef = { kind: "file", subject: made.review.subject };
    const p = await planLinkEntries(efs, wa, {
      entries: [
        { folder: shelf, name: `ok-${stamp}`, target: file },
        { folder: homeA, name: `junk-${stamp}`, target: notFile },
      ],
      lens: both,
    });
    expect(p).toMatchObject({
      status: "REFUSED",
      refused: [{ index: 1, code: "NOT_A_FILE", entry: { folder: homeA, name: `junk-${stamp}` } }],
    });
    // Refused as a whole: no parts, nothing to send.
    expect(p).not.toHaveProperty("parts");
    if (p.status === "REFUSED") expect(p.refused).toHaveLength(1);
    expect(await shown(shelf, `ok-${stamp}`)).toBeNull();
    // Not a file whatever the Lens: under B alone too, in one plan with A's file, which B's Lens doesn't show.
    expect(
      await planLinkEntries(efs, wb, {
        entries: [
          { folder: homeB, name: `junk-${stamp}`, target: notFile },
          { folder: homeB, name: `a-${stamp}`, target: file },
        ],
        lens: { principals: [B] },
      }),
    ).toMatchObject({
      status: "REFUSED",
      refused: [
        { index: 0, code: "NOT_A_FILE" },
        { index: 1, code: "NOT_IN_LENS" },
      ],
    });
    // A deployment that names no head-authors list can't prove "no version": the true, weaker NOT_IN_LENS.
    const doc = JSON.parse(readFileSync(fixture.deployment, "utf8"));
    doc.index.families = doc.index.families.filter((f: { kind: number }) => f.kind !== 22);
    const blind = createEfs({ rpcs: [fixture.rpcUrl], deployment: doc });
    expect(blind.deployment.index.headAuthorsFamily).toBeNull();
    expect(
      await planLinkEntries(blind, wb, {
        entries: [{ folder: homeB, name: `junk-${stamp}`, target: notFile }],
        lens: { principals: [B] },
      }),
    ).toMatchObject({ status: "REFUSED", refused: [{ index: 0, code: "NOT_IN_LENS" }] });
  });

  it("NOT_IN_LENS: A's file under a Lens of B alone, which shows no version of it; it links under [A, B]", async () => {
    const entries = [{ folder: homeB, name: `lens-${stamp}`, target: file }];
    const p = await planLinkEntries(efs, wb, { entries, lens: { principals: [B] } });
    expect(p).toMatchObject({
      status: "REFUSED",
      refused: [{ index: 0, code: "NOT_IN_LENS", entry: { folder: homeB, name: `lens-${stamp}` } }],
    });
    expect(p).not.toHaveProperty("parts");
    expect(await planLinkEntries(efs, wb, { entries, lens: both })).toMatchObject({
      status: "PLANNED",
    });
  });

  it("throws MISUSE for no entries, a folder target, a target that is not a file, or the same entry twice", async () => {
    const misuse = { code: "MISUSE" };
    await expect(planLinkEntries(efs, wa, { entries: [] })).rejects.toMatchObject(misuse);
    await expect(
      planLinkEntries(efs, wa, {
        entries: [{ folder: shelf, name: "f", target: shelf as unknown as FileRef }],
      }),
    ).rejects.toMatchObject({ ...misuse, message: expect.stringMatching(/files only/) });
    for (const target of [
      { kind: "file", subject: "0x1234" },
      { kind: "file" },
      { subject: file.subject },
      null,
    ])
      await expect(
        planLinkEntries(efs, wa, {
          entries: [{ folder: shelf, name: "f", target: target as unknown as FileRef }],
        }),
      ).rejects.toMatchObject({ ...misuse, details: { index: 0 } });
    await expect(
      planLinkEntries(efs, wa, {
        entries: [
          { folder: shelf, name: "f", target: file },
          { folder: shelf, name: "f", target: file },
        ],
      }),
    ).rejects.toMatchObject({ ...misuse, details: { index: 1 } });
    // An invalid name is MISUSE before any read, as for every folder planner.
    await expect(
      planLinkEntries(efs, wa, { entries: [{ folder: shelf, name: "a/b", target: file }] }),
    ).rejects.toMatchObject(misuse);
  });
});
