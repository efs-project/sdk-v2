// SPDX-License-Identifier: MIT
// S4 on a real chain: a file at a path through everyone (James 2026-12-03; PM working rulings 2026-12-11). Under a Lens
// ending with the everyone token, the listed authors answer first and a mask of theirs hides; where they are silent,
// the file with the newest save from anyone wins (the highest admission among its BOUND heads: a re-bind or restore
// bumps it), else the newest placement. A walk's folder steps, and a link's trailing slash, take folders only, so a
// stranger's file named like a folder never breaks a walk or takes a folder's link. Lists past the budget answer
// UNKNOWN UNFINISHED with `next`, never a partial winner.
// Accounts 920 to 923 of anvil's public development mnemonic (used by no other test file); every name is run-unique,
// so the file runs on CI's shared chain.
import { readFileSync } from "node:fs";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { createWriter, memoryJournal } from "../../src/actions/index.ts";
import { createEfs, EVERYONE, type LensEntry } from "../../src/client.ts";
import { type Address, type PrincipalId, type RecordId, ZERO_WORD } from "../../src/core/hex.ts";
import { planAdoptRevision } from "../../src/files/adopt.ts";
import type { FileRef } from "../../src/files/bytes.ts";
import { openFile } from "../../src/files/bytes.ts";
import { planEditFile } from "../../src/files/edit.ts";
import { planCreateFile, planCreateFolder, planRemoveEntries } from "../../src/files/entries.ts";
import type { EveryoneCursor } from "../../src/files/everyone.ts";
import {
  entryPosition,
  type FolderRef,
  lookupEntry,
  openObject,
  openPath,
  type PathRef,
  resolvePath,
} from "../../src/files/folders.ts";
import { openPlaceLink, type PlaceCursor } from "../../src/files/places.ts";
import { readPath } from "../../src/files/read.ts";
import { fileVersions } from "../../src/files/versions.ts";
import { filesPageReaderAbi, ledgerReadsAbi, ledgerViewsAbi } from "../../src/generated/abis.ts";
import { keyPrincipal, positionKey } from "../../src/protocol/keys.ts";
import { planFolderMark, planNewFolder } from "../../src/tags/marks.ts";
import { SUBFOLDER } from "../../src/tags/subfolders.ts";
import { pathId, topicTypesOf } from "../../src/tags/topics.ts";
import { planHeadRelease, planLoneHide } from "../../src/testing/index.ts";
import { lyingEfs } from "./lying.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8")) as { ledger: Address };
const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
const MNEMONIC = "test test test test test test test test test test test junk"; // anvil's public dev mnemonic
const accounts = [920, 921, 922, 923].map((i) => mnemonicToAccount(MNEMONIC, { addressIndex: i }));
const RUN = `ev${Date.now().toString(36)}`;
const text = (s: string) => new TextEncoder().encode(s);
const journal = memoryJournal();
const rpc = async (method: string, params: unknown[]) =>
  fetch(fixture.rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
type Writer = Awaited<ReturnType<typeof createWriter>>;
let wa: Writer; // A: the listed author
let wb: Writer; // B, C, D: strangers
let wc: Writer;
let wd: Writer;
let A: PrincipalId;
let B: PrincipalId;
let C: PrincipalId;
let D: PrincipalId;
/** A, then everyone. */
let L: { principals: LensEntry[] };
const root = (): FolderRef => ({
  kind: "folder",
  directory: efs.deployment.root.directoryRecordId as RecordId,
});

const run = async <T>(w: Writer, planned: Promise<unknown>): Promise<T> => {
  const p = (await planned) as { status: string; parts?: unknown; review?: T };
  if (p.status !== "PLANNED")
    throw new Error(
      `not planned: ${JSON.stringify(p, (_k, v) => (typeof v === "bigint" ? `${v}` : v))}`,
    );
  expect((await w.runSequence(p.parts as never)).state).toBe("COMPLETE");
  return p.review as T;
};
const folderIn = async (w: Writer, parent: FolderRef | PathRef, name: string) =>
  (
    await run<{ created: FolderRef }>(
      w,
      planCreateFolder(efs, w, { folder: parent, name, lens: { principals: [w.principal] } }),
    )
  ).created;
const fileIn = async (w: Writer, parent: FolderRef | PathRef, name: string, body: string) =>
  run<{ file: FileRef; revision: RecordId }>(
    w,
    planCreateFile(efs, w, {
      folder: parent,
      name,
      content: text(body),
      lens: { principals: [w.principal] },
    }),
  );
const edit = async (w: Writer, file: FileRef, base: RecordId, body: string) =>
  (
    await run<{ revision: RecordId }>(
      w,
      planEditFile(efs, w, {
        file,
        base: { kind: "revision", recordId: base },
        content: text(body),
        lens: { principals: [w.principal] },
      }),
    )
  ).revision;
const adopt = (w: Writer, file: FileRef, revision: RecordId) =>
  run(w, planAdoptRevision(efs, w, { file, revision, lens: { principals: [w.principal] } }));

beforeAll(async () => {
  for (const a of accounts) await rpc("anvil_setBalance", [a.address, "0x56bc75e2d63100000"]); // 100 ETH
  const ws = await Promise.all(
    accounts.map((account) =>
      createWriter(efs, { authorizer: { kind: "local", profile: "direct", account }, journal }),
    ),
  );
  [wa, wb, wc, wd] = ws as [Writer, Writer, Writer, Writer];
  [A, B, C, D] = accounts.map((a) => keyPrincipal(a.address)) as [
    PrincipalId,
    PrincipalId,
    PrincipalId,
    PrincipalId,
  ];
  L = { principals: [A, EVERYONE] };
});

describe("a file at a name: the newest save from anyone", () => {
  let P: FolderRef;
  let F1: { file: FileRef; revision: RecordId };
  let F2: { file: FileRef; revision: RecordId };
  let F1v2: RecordId;

  it("the newest save wins over the newest placement", async () => {
    P = await folderIn(wa, root(), `${RUN}-saves`);
    F1 = await fileIn(wb, P, "doc", "B's first\n"); // B places first
    F2 = await fileIn(wc, P, "doc", "C's first\n"); // C places later: the newest placement
    F1v2 = await edit(wb, F1.file, F1.revision, "B's second\n"); // B saves again: the newest save
    const r = await lookupEntry(efs, { folder: P, name: "doc" }, { lens: L });
    expect(r).toMatchObject({
      status: "PRESENT",
      fromEveryone: true,
      by: "save",
      selected: {
        author: B,
        fromEveryone: true,
        by: "save",
        lensIndex: 1,
        kind: "file",
        target: { kind: "file", subject: F1.file.subject },
        head: { record: F1v2, author: B, fromEveryone: true },
      },
      candidates: [],
    });
    // Without the token, the listed author is silent: nothing.
    expect(
      (await lookupEntry(efs, { folder: P, name: "doc" }, { lens: { principals: [A] } })).status,
    ).toBe("ABSENT_PROVEN");
    // readPath reads the chosen version's bytes.
    const read = await readPath(efs, ["doc"], { from: P, lens: L });
    expect(read.status).toBe("VERIFIED");
    expect(read.status === "VERIFIED" && new TextDecoder().decode(read.bytes)).toBe("B's second\n");
    expect(read.status === "VERIFIED" && read.file.author).toBe(B);
    expect(read.status === "VERIFIED" && read.fromEveryone).toBe(true); // a stranger's version, said so
    // The file itself through everyone: its newest BOUND head (openFile, openObject, fileVersions agree).
    const open = await openFile(efs, F1.file, { lens: L });
    expect(open).toMatchObject({
      status: "PRESENT",
      fromEveryone: true,
      file: { revision: F1v2, author: B },
    });
    const obj = await openObject(efs, F1.file.subject, { lens: L });
    expect(obj).toMatchObject({ status: "FILE", open: { status: "PRESENT", fromEveryone: true } });
    const versions = await fileVersions(efs, F1.file, { lens: L });
    expect(versions).toMatchObject({
      status: "PRESENT",
      decision: {
        kind: "version",
        author: B,
        revision: F1v2,
        lensIndex: 1,
        fromEveryone: true,
        by: "save",
      },
    });
  });

  it("a re-bind bumps a file: restoring an older revision is the newest save", async () => {
    // C adopts C's own first revision again after B's edit: a bind of an OLDER revision, with the newest admission.
    const F2v2 = await edit(wc, F2.file, F2.revision, "C's second\n");
    await edit(wb, F1.file, F1v2, "B's third\n"); // F1 newest again
    await adopt(wc, F2.file, F2.revision); // the restore: F2's newest save, at its first revision
    void F2v2;
    const r = await lookupEntry(efs, { folder: P, name: "doc" }, { lens: L });
    expect(r).toMatchObject({
      status: "PRESENT",
      by: "save",
      selected: {
        author: C,
        target: { subject: F2.file.subject },
        head: { record: F2.revision, author: C },
      },
    });
  });

  it("UNFINISHED past one page: a budget of 1 reads on by `next` at one block, to the same answer", async () => {
    const whole = await lookupEntry(efs, { folder: P, name: "doc" }, { lens: L });
    let cursor: EveryoneCursor | undefined;
    let calls = 0;
    let r = await lookupEntry(efs, { folder: P, name: "doc" }, { lens: L, budget: 1 });
    // What one call costs whatever the strangers wrote: the pin, the probe of the cursor's block and the listed
    // authors' own lookup, plus the reads the budget allows (at most about 3 requests a read).
    const perCall: number[] = [r.evidence.requests];
    while (r.status === "UNKNOWN" && r.reason.code === "UNFINISHED") {
      calls++;
      cursor = (r.reason as unknown as { next: EveryoneCursor }).next;
      expect(cursor.kind).toBe("efs.everyoneCursor");
      expect(calls).toBeLessThan(40);
      r = await lookupEntry(efs, { folder: P, name: "doc" }, { lens: L, budget: 1, cursor });
      perCall.push(r.evidence.requests);
    }
    expect(Math.max(...perCall), perCall.join(",")).toBeLessThanOrEqual(3 * 1 + 12);
    // Two names entries and each file's head-authors list: more than one entry, so more than one call.
    expect(calls).toBeGreaterThan(1);
    expect(r.status).toBe("PRESENT");
    expect(r.status === "PRESENT" && r.selected).toEqual(
      whole.status === "PRESENT" && whole.selected,
    );
    // The cursor is this read's under this Lens only: [A, D, everyone] is another read.
    await expect(
      lookupEntry(
        efs,
        { folder: P, name: "doc" },
        { lens: { principals: [A, D, EVERYONE] }, cursor: cursor as EveryoneCursor },
      ),
    ).rejects.toThrow(/another read/);
    await expect(
      lookupEntry(
        efs,
        { folder: P, name: "doc" },
        { lens: { principals: [A] }, cursor: cursor as EveryoneCursor },
      ),
    ).rejects.toThrow(/everyone read/);
  });
});

describe("listed authors first", () => {
  it("a listed author's mask at the name hides it: everyone is never consulted", async () => {
    const P = await folderIn(wa, root(), `${RUN}-mask`);
    await fileIn(wb, P, "secret", "B's\n");
    await run(wa, planLoneHide(efs, wa, { folder: P, name: "secret", lens: { principals: [A] } }));
    expect(await lookupEntry(efs, { folder: P, name: "secret" }, { lens: L })).toMatchObject({
      status: "MASKED",
      by: A,
    });
    expect(await resolvePath(efs, { from: P, segments: ["secret"] }, { lens: L })).toMatchObject({
      status: "MASKED",
      segment: 0,
    });
    // Without A the stranger's file shows.
    expect(
      await lookupEntry(efs, { folder: P, name: "secret" }, { lens: { principals: [EVERYONE] } }),
    ).toMatchObject({ status: "PRESENT", selected: { author: B, fromEveryone: true } });
  });

  it("a listed author's head wins the version on a stranger-chosen file; another's later save then ranks", async () => {
    const P = await folderIn(wa, root(), `${RUN}-head`);
    const F = await fileIn(wb, P, "y", "B v1\n");
    await adopt(wa, F.file, F.revision); // A's head: v1
    await adopt(wc, F.file, F.revision); // C takes the file up, then saves its own version
    const v2 = await edit(wc, F.file, F.revision, "C v2\n"); // C's newer save on the same file
    const r = await lookupEntry(efs, { folder: P, name: "y" }, { lens: L });
    expect(r).toMatchObject({
      status: "PRESENT",
      fromEveryone: true,
      by: "save",
      selected: { author: B, head: { record: F.revision } },
    });
    expect(r.status === "PRESENT" && r.selected.head?.fromEveryone).toBeUndefined(); // A's head: not from everyone
    expect(r.status === "PRESENT" && r.selected.head?.author).toBe(A);
    const open = await openFile(efs, F.file, { lens: L });
    expect(open).toMatchObject({ status: "PRESENT", file: { revision: F.revision, author: A } });
    expect(open).not.toHaveProperty("fromEveryone");
    // Without A, C's newer save is the version.
    expect(await openFile(efs, F.file, { lens: { principals: [EVERYONE] } })).toMatchObject({
      status: "PRESENT",
      fromEveryone: true,
      file: { revision: v2, author: C },
    });
    // A's head on F gives F no rank: D's later file at the same name wins.
    const G = await fileIn(wd, P, "y", "D's\n");
    expect(await lookupEntry(efs, { folder: P, name: "y" }, { lens: L })).toMatchObject({
      status: "PRESENT",
      selected: { author: D, target: { subject: G.file.subject } },
    });
  });
});

describe("case 8 and case 9", () => {
  it("case 8: files with a save compete first; with no save, the newest placement answers, a folder", async () => {
    const P = await folderIn(wa, root(), `${RUN}-case8`);
    const F = await fileIn(wb, P, "z", "B's z\n");
    const Z = await folderIn(wc, P, "z"); // C's folder at the same name: the newest placement
    expect(await lookupEntry(efs, { folder: P, name: "z" }, { lens: L })).toMatchObject({
      status: "PRESENT",
      by: "save",
      selected: { author: B, kind: "file", target: { subject: F.file.subject } },
    });
    await run(wb, planHeadRelease(efs, wb, { file: F.file })); // B takes the only save back
    expect(await lookupEntry(efs, { folder: P, name: "z" }, { lens: L })).toMatchObject({
      status: "PRESENT",
      by: "placement",
      selected: { author: C, kind: "folder", target: { kind: "folder", directory: Z.directory } },
    });
  });

  it("case 9: a file whose saves were all taken back answers as a file with no content", async () => {
    const P = await folderIn(wa, root(), `${RUN}-case9`);
    const F = await fileIn(wb, P, "w", "B's w\n");
    await run(wb, planHeadRelease(efs, wb, { file: F.file }));
    const r = await lookupEntry(efs, { folder: P, name: "w" }, { lens: L });
    expect(r).toMatchObject({
      status: "PRESENT",
      by: "placement",
      selected: { author: B, kind: "other", target: { kind: "file", subject: F.file.subject } },
    });
    expect(r.status === "PRESENT" && r.selected.head).toBeUndefined();
    expect((await openFile(efs, F.file, { lens: L })).status).toBe("ABSENT_PROVEN");
  });
});

describe("folder links: a stranger's file named like a folder", () => {
  // P: A's folder. In it, C (a stranger) made folder "photos" with "cat.txt" in it; then B (a stranger) made a FILE
  // named "photos", the newest save at that name. A made folder "albums", and B a file "albums" after it.
  let P: FolderRef;
  let photos: FolderRef;
  let albums: FolderRef;
  let bPhotos: FileRef;
  beforeAll(async () => {
    P = await folderIn(wa, root(), `${RUN}-links`);
    photos = await folderIn(wc, P, "photos");
    await fileIn(wc, photos, "cat.txt", "meow\n");
    bPhotos = (await fileIn(wb, P, "photos", "not a folder\n")).file;
    albums = await folderIn(wa, P, "albums");
    await fileIn(wa, albums, "dog.txt", "woof\n");
    await fileIn(wb, P, "albums", "not a folder either\n");
  });

  it("does not break a walk through that folder", async () => {
    const r = await resolvePath(efs, { from: P, segments: ["photos", "cat.txt"] }, { lens: L });
    expect(r).toMatchObject({ status: "PRESENT", target: { kind: "file" } });
    expect(r.status === "PRESENT" && r.chain[0]).toMatchObject({
      author: C,
      fromEveryone: true,
      by: "placement",
      target: { kind: "folder", directory: photos.directory },
    });
    const read = await readPath(efs, ["photos", "cat.txt"], { from: P, lens: L });
    expect(read.status === "VERIFIED" && new TextDecoder().decode(read.bytes)).toBe("meow\n");
    // The older grammar: a path link from P's id.
    const link = await openPath(
      efs,
      { kind: "path", folder: P.directory, names: ["photos", "cat.txt"] },
      { lens: L },
    );
    expect(link).toMatchObject({ status: "PRESENT", target: { kind: "file" } });
    // Under the listed author's own folder too.
    expect(
      await resolvePath(efs, { from: P, segments: ["albums", "dog.txt"] }, { lens: L }),
    ).toMatchObject({ status: "PRESENT", chain: [{ author: A, target: { kind: "folder" } }, {}] });
  });

  it("does not take the folder's slash link", async () => {
    const slash = await openPath(
      efs,
      { kind: "path", folder: P.directory, names: ["photos"], trailingSlash: true },
      { lens: L },
    );
    expect(slash).toMatchObject({
      status: "PRESENT",
      target: { kind: "folder", directory: photos.directory },
      chain: [{ author: C, by: "placement", fromEveryone: true }],
    });
    const listed = await openPath(
      efs,
      { kind: "path", folder: P.directory, names: ["albums"], trailingSlash: true },
      { lens: L },
    );
    expect(listed).toMatchObject({
      status: "PRESENT",
      target: { kind: "folder", directory: albums.directory },
    });
    // A folder mark on the last name with only a file there: NOT_A_FOLDER, never the file.
    const onlyFile = await resolvePath(
      efs,
      { from: P, segments: ["photos", "cat.txt"] },
      { lens: L, folder: true },
    );
    expect(onlyFile.status).toBe("NOT_A_FOLDER");
  });

  it("still opens by its own no-slash link", async () => {
    const r = await openPath(
      efs,
      { kind: "path", folder: P.directory, names: ["photos"] },
      { lens: L },
    );
    expect(r).toMatchObject({
      status: "PRESENT",
      target: { kind: "file", subject: bPhotos.subject },
      chain: [{ author: B, by: "save", fromEveryone: true }],
    });
    // Where a listed author answers, the listed folder (no slash too).
    expect(
      await openPath(efs, { kind: "path", folder: P.directory, names: ["albums"] }, { lens: L }),
    ).toMatchObject({ status: "PRESENT", target: { kind: "folder", directory: albums.directory } });
  });
});

describe("folder links on a shared path", () => {
  it("protects a listed child folder even with no immediate file under photos", async () => {
    const club = { kind: "path", words: [`${RUN}-club`] } as const;
    const photos = { kind: "path", words: [...club.words, "photos"] } as const;
    const link = { kind: "place", place: photos, name: { parent: club, name: "photos" } } as const;
    await fileIn(wa, { kind: "path", words: [...photos.words, "cats"] }, "cat.txt", "meow\n");
    await fileIn(wb, club, "photos", "not a folder\n");
    expect(await openPlaceLink(efs, link, { lens: L })).toMatchObject({
      status: "PLACE",
      place: photos,
    });
    expect(await openPlaceLink(efs, link, { lens: L, budget: 1 })).toMatchObject({
      status: "PLACE",
    });
    await run(wa, planFolderMark(efs, wa, { path: [...photos.words, "cats"], act: "notThis" }));
    expect(await openPlaceLink(efs, link, { lens: L })).toMatchObject({ status: "PLACE" });
    expect(await openPlaceLink(efs, link, { lens: [EVERYONE] })).toMatchObject({
      status: "ENTRY",
      fromEveryone: true,
    });
  });

  // /RUN-sp/: A's file in the sub-path /RUN-sp/photos/; B's file named "photos" at /RUN-sp/. B's file "notes" at
  // /RUN-sp/ with nothing under /RUN-sp/notes/. C's folder "pics" with a file in it, and B's file "pics" after it.
  const sp = (...w: string[]): PathRef => ({ kind: "path", words: [`${RUN}-sp`, ...w] });
  let bPhotos: FileRef;
  let bNotes: FileRef;
  beforeAll(async () => {
    await fileIn(wa, sp("photos"), "cat.txt", "A's cat\n");
    bPhotos = (await fileIn(wb, sp(), "photos", "B's photos\n")).file;
    bNotes = (await fileIn(wb, sp(), "notes", "B's notes\n")).file;
    const pics = await folderIn(wc, sp(), "pics");
    await fileIn(wc, pics, "x.txt", "x\n");
    await fileIn(wb, sp(), "pics", "B's pics\n");
  });
  const placeLink = (name: string) => ({
    kind: "place" as const,
    place: sp(name),
    name: { parent: sp(), name },
  });

  it("honors a root pin, release and first listed mark mask independently of the name", async () => {
    const name = `${RUN}-pin`;
    const path = [name];
    const link = {
      kind: "place",
      place: { kind: "path", words: path },
      name: { parent: null, name },
    } as const;
    await run(wa, planNewFolder(efs, wa, { path }));
    await run(
      wb,
      planCreateFile(efs, wb, { folder: { kind: "root" }, name, content: text("B"), lens: [B] }),
    );
    expect(await openPlaceLink(efs, link, { lens: L })).toMatchObject({ status: "PLACE" });
    await run(wa, planFolderMark(efs, wa, { path, act: "unmark" }));
    expect(await openPlaceLink(efs, link, { lens: L })).toMatchObject({
      status: "ENTRY",
      fromEveryone: true,
    });
    await run(wc, planNewFolder(efs, wc, { path }));
    const lens = [A, C, EVERYONE] as const;
    expect(await openPlaceLink(efs, link, { lens })).toMatchObject({ status: "PLACE" });
    await run(wa, planFolderMark(efs, wa, { path, act: "notThis" }));
    expect(await openPlaceLink(efs, link, { lens })).toMatchObject({
      status: "ENTRY",
      fromEveryone: true,
    });
    await fileIn(wc, link.place, "visible", "C");
    expect(await openPlaceLink(efs, link, { lens })).toMatchObject({ status: "PLACE" });
  });

  it("refuses contradictory child-mark heads before an outside file can answer", async () => {
    const link = placeLink("guard");
    await run(wc, planNewFolder(efs, wc, { path: link.place.words }));
    await fileIn(wb, sp(), "guard", "B");
    const types = topicTypesOf(efs.deployment);
    const child = pathId(types, link.place.words);
    const position = positionKey(SUBFOLDER, pathId(types, sp().words), child);
    const forged = (edit: (reply: unknown[]) => unknown[]) =>
      openPlaceLink(
        lyingEfs(fixture.rpcUrl, deployment, ledgerViewsAbi, "headsAt", edit, (data) =>
          data.includes(position.slice(2)),
        ),
        link,
        { lens: L },
      );
    const refused = { status: "UNKNOWN", reason: { code: "RPC_ERROR" } };
    expect(await openPlaceLink(efs, link, { lens: L })).toMatchObject({
      status: "ENTRY",
      fromEveryone: true,
    });
    expect(
      await forged(([st, selected, i, heads, basis]) => [
        st,
        {
          ...(selected as object),
          admission: (basis as { admissionHighWater: bigint }).admissionHighWater + 1n,
        },
        i,
        heads,
        basis,
      ]),
    ).toMatchObject(refused);
    expect(await forged(([st, selected, , ...rest]) => [st, selected, 0, ...rest])).toMatchObject(
      refused,
    );
    expect(
      await forged(([st, selected, i, heads, basis]) => [
        st,
        selected,
        i,
        [{ ...(heads as object[])[0], target: child }],
        basis,
      ]),
    ).toMatchObject(refused);
    await run(wa, planFolderMark(efs, wa, { path: link.place.words, act: "notThis" }));
    expect(await openPlaceLink(efs, link, { lens: L })).toMatchObject({
      status: "ENTRY",
      fromEveryone: true,
    });
    expect(
      await forged(([st, selected, i, , basis]) => {
        const mask = { ...(selected as object), target: child };
        return [st, mask, i, [mask], basis];
      }),
    ).toMatchObject(refused);
  });

  it("rejects an absent shared path with a live entry and a file disguised as a whiteout", async () => {
    const link = placeLink("direct");
    await fileIn(wa, link.place, "a.txt", "A");
    await run(wa, planFolderMark(efs, wa, { path: link.place.words, act: "notThis" }));
    await fileIn(wb, sp(), "direct", "B");
    expect(await openPlaceLink(efs, link, { lens: L })).toMatchObject({ status: "PLACE" });
    const child = pathId(topicTypesOf(efs.deployment), link.place.words);
    const absent = lyingEfs(
      fixture.rpcUrl,
      deployment,
      ledgerReadsAbi,
      "record",
      ([, , , basis]) => [
        3,
        {
          typeId: ZERO_WORD,
          firstAdmission: 0n,
          length: 0,
          occurrences: 0n,
          carrierKind: 0,
          word0: ZERO_WORD,
        },
        "0x",
        basis,
      ],
      (data) => data.includes(child.slice(2)),
    );
    const whiteout = lyingEfs(
      fixture.rpcUrl,
      deployment,
      filesPageReaderAbi,
      "listDirectory",
      ([raw]) => {
        const page = raw as { rows: object[] };
        return [{ ...page, rows: page.rows.map((row) => ({ ...row, rowKind: 3 })) }];
      },
    );
    for (const client of [absent, whiteout])
      expect.soft(await openPlaceLink(client, link, { lens: L })).toMatchObject({
        status: "UNKNOWN",
        reason: { code: "RPC_ERROR" },
      });
  });

  it("accepts an honest whiteout retaining a prior binding kind over a lower author", async () => {
    const link = placeLink("prior");
    await fileIn(wc, link.place, "one", "C");
    await fileIn(wa, link.place, "one", "A");
    await run(wa, planFolderMark(efs, wa, { path: link.place.words, act: "notThis" }));
    await run(
      wa,
      planRemoveEntries(efs, wa, {
        entries: [{ folder: link.place, name: "one" }],
        hide: true,
        lens: [A],
      }),
    );
    await fileIn(wb, sp(), "prior", "B");
    expect(await openPlaceLink(efs, link, { lens: [A, C, EVERYONE] })).toMatchObject({
      status: "ENTRY",
      fromEveryone: true,
    });
  });

  it("refuses an absent name reply contradicting the listed mask in lookupName", async () => {
    const link = placeLink("masked");
    await fileIn(wb, sp(), "masked", "B");
    await run(wa, planLoneHide(efs, wa, { folder: sp(), name: "masked", lens: [A] }));
    expect(await openPlaceLink(efs, link, { lens: L })).toMatchObject({
      status: "ENTRY",
      entry: { status: "MASKED", by: A },
    });
    const position = entryPosition(efs, sp(), text("masked"));
    const empty = {
      state: 0,
      revision: 0n,
      admission: 0n,
      targetKind: 0,
      prevAdmission: 0n,
      bindingOrdinal: 0n,
      notAfter: 0,
      target: ZERO_WORD,
      strength: 0,
    };
    const forged = lyingEfs(
      fixture.rpcUrl,
      deployment,
      ledgerViewsAbi,
      "headsAt",
      ([, , , , basis]) => [3, empty, 255, [empty], basis],
      (data) => data.includes(position.slice(2)),
    );
    expect(await openPlaceLink(forged, link, { lens: L })).toMatchObject({
      status: "UNKNOWN",
      reason: { code: "RPC_ERROR" },
    });
  });

  it("rejects a resumed positive on an older admission history", async () => {
    const link = placeLink("stale");
    const lens = [A, C, EVERYONE] as const;
    await fileIn(wc, link.place, "first", "C");
    await run(wa, planFolderMark(efs, wa, { path: link.place.words, act: "notThis" }));
    await run(wa, planLoneHide(efs, wa, { folder: link.place, name: "first", lens: [A] }));
    await fileIn(wc, link.place, "second", "C");
    const first = await openPlaceLink(efs, link, { lens, budget: 1 });
    expect(first).toMatchObject({ status: "UNKNOWN", reason: { code: "UNFINISHED" } });
    if (first.status !== "UNKNOWN") throw new Error(first.status);
    const cursor = (first.reason as unknown as { next: PlaceCursor }).next;
    await run(wa, planLoneHide(efs, wa, { folder: link.place, name: "second", lens: [A] }));
    expect(await openPlaceLink(efs, link, { lens, cursor })).toMatchObject({
      status: "UNKNOWN",
      reason: { code: "BASIS_STALE" },
    });
  });

  it("never licenses Everyone with an unvouched first or last page of hidden entries", async () => {
    const link = placeLink("hidden");
    await run(wc, planNewFolder(efs, wc, { path: link.place.words }));
    const lens = [A, C, EVERYONE] as const;
    await run(wa, planFolderMark(efs, wa, { path: link.place.words, act: "notThis" }));
    for (const name of ["one", "two"]) {
      await fileIn(wc, link.place, name, "C");
      await run(wa, planLoneHide(efs, wa, { folder: link.place, name, lens: [A] }));
    }
    await fileIn(wb, sp(), "hidden", "B");
    for (const first of [true, false]) {
      const partial = lyingEfs(
        fixture.rpcUrl,
        deployment,
        filesPageReaderAbi,
        "listDirectory",
        ([raw]) => {
          const page = raw as { startsAtOrigin: boolean };
          return [
            page.startsAtOrigin === first
              ? { ...page, scopesComplete: false, completeFromOrigin: false, listingCoverage: 2 }
              : page,
          ];
        },
      );
      const r = await openPlaceLink(partial, link, { lens, budget: 1 });
      expect(r).toMatchObject({
        status: "UNKNOWN",
        reason: { code: "UNFINISHED", next: { kind: "efs.placeCursor" } },
      });
      if (r.status !== "UNKNOWN") throw new Error(r.status);
      const cursor = (r.reason as unknown as { next: PlaceCursor }).next;
      expect(await openPlaceLink(partial, link, { lens, cursor })).toMatchObject({
        status: "UNKNOWN",
        reason: { code: "NOT_YET_DECIDABLE" },
      });
    }
    let cursor: PlaceCursor | EveryoneCursor | undefined;
    for (let i = 0; i < 30; i++) {
      const r = await openPlaceLink(efs, link, { lens, budget: 1, ...(cursor ? { cursor } : {}) });
      if (r.status !== "UNKNOWN" || r.reason.code !== "UNFINISHED") {
        expect(r).toMatchObject({ status: "ENTRY", fromEveryone: true });
        return;
      }
      cursor = (r.reason as unknown as { next: PlaceCursor | EveryoneCursor }).next;
      await rpc("evm_mine", []);
    }
    throw new Error("tiny-budget continuation never finished");
  });

  it("does not take a no-slash link while the sub-path has anything under the listed authors", async () => {
    const r = await openPlaceLink(efs, placeLink("photos"), { lens: L });
    expect(r).toMatchObject({ status: "PLACE", by: "sub-path", place: sp("photos") });
    // Everyone alone: the stranger's file at the name answers first.
    expect(
      await openPlaceLink(efs, placeLink("photos"), { lens: { principals: [EVERYONE] } }),
    ).toMatchObject({
      status: "ENTRY",
      by: "name",
      fromEveryone: true,
      entry: { selected: { target: { subject: bPhotos.subject } } },
    });
  });

  it("still opens a stranger's file by its own no-slash link", async () => {
    expect(await openPlaceLink(efs, placeLink("notes"), { lens: L })).toMatchObject({
      status: "ENTRY",
      by: "name",
      fromEveryone: true,
      entry: { selected: { author: B, target: { subject: bNotes.subject } } },
    });
  });

  it("does not break a walk through a stranger's folder on a shared path, nor take its slash link", async () => {
    expect(
      await resolvePath(efs, { from: sp(), segments: ["pics", "x.txt"] }, { lens: L }),
    ).toMatchObject({
      status: "PRESENT",
      chain: [{ author: C, target: { kind: "folder" } }, { author: C }],
    });
    expect(
      await resolvePath(efs, { from: sp(), segments: ["pics"] }, { lens: L, folder: true }),
    ).toMatchObject({
      status: "PRESENT",
      target: { kind: "folder" },
      chain: [{ author: C, by: "placement" }],
    });
    expect(await resolvePath(efs, { from: sp(), segments: ["pics"] }, { lens: L })).toMatchObject({
      status: "PRESENT",
      target: { kind: "file" },
      chain: [{ author: B, by: "save" }],
    });
  });
});
