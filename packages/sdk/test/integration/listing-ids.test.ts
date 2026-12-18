// SPDX-License-Identifier: MIT
// Every id a listing row carries is what its field's name says, and reads back. The v1 SDK's folder listing returned
// a file's anchor id under the name `dataUID`, so reads, properties and mirrors on that id found nothing or the wrong
// record, and nothing noticed because nothing read the ids back. Here each row's ids are checked twice against writes
// made in this file:
// 1. against what the write's review says it made, under that field's name (a row's `head.record` is the revision
//    saved, never the file's subject or a position; `target.subject` is the file; `position` is the FOLDER or TAG
//    position recomputed from the parent and the name or thing);
// 2. by reading them back: through the SDK call that takes that kind of id (openFile by file and by revision, with
//    the bytes verified; listFolder on a folder target; openObject's kind), and through the ledger's own reads, called
//    here directly (recordHeader, subjectInfo, positionCell, head, admission, bindingPosition), so an id the SDK both
//    wrote and read wrongly can't agree with itself.
// Covered: listFolder (file, folder, edited file, home, two authors at one name, a HEAD from another Lens author),
// lookupEntry, resolvePath, openPath, openHome, listRemoved (released, hidden, a folder), folderNames, fileVersions,
// tagsOf, lensTagsOf, topicItems (every view, the exact tier), topicItemsMerged, topicChildren, wordPage, fileNames,
// labelOf, topicName, topicSynonyms and topicBroader. Every id round-trips. lookupEntry's and resolvePath's selected
// row leave typeId out by design (a lookup reads no record header), pinned by the last test.
// Accounts 100 and 101 of anvil's public development mnemonic (used by no other test file), funded here.
import { readFileSync } from "node:fs";
import { createPublicClient, http, keccak256, toBytes } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { createWriter, memoryJournal, type SequencePartInput } from "../../src/actions/index.ts";
import { createEfs, EVERYONE, type Lens } from "../../src/client.ts";
import {
  type Address,
  type Hex,
  lower,
  type PrincipalId,
  type RecordId,
  type SubjectId,
} from "../../src/core/hex.ts";
import { toJson } from "../../src/core/json.ts";
import { type FileRef, type OpenResult, openFile, readBytes } from "../../src/files/bytes.ts";
import { type EditReview, planEditFile } from "../../src/files/edit.ts";
import {
  type CreateFileReview,
  type CreateFolderReview,
  planCreateFile,
  planCreateFolder,
  planRemoveEntries,
} from "../../src/files/entries.ts";
import { folderNames } from "../../src/files/foldernames.ts";
import {
  type FolderRef,
  type FolderRow,
  type HomeRef,
  listFolder,
  lookupEntry,
  openHome,
  openObject,
  openPath,
  type ParentRef,
  resolvePath,
} from "../../src/files/folders.ts";
import { listRemoved } from "../../src/files/removed.ts";
import { fileVersions } from "../../src/files/versions.ts";
import { ledgerReadsAbi } from "../../src/generated/abis.ts";
import { PURPOSES } from "../../src/generated/constants.ts";
import { bindingKey, keyPrincipal, positionKey } from "../../src/protocol/keys.ts";
import { headState } from "../../src/protocol/status.ts";
import {
  authorCount,
  fileNames,
  homeId,
  labelKey,
  labelOf,
  lensTagsOf,
  pathId,
  placeCount,
  planBroader,
  planLabel,
  planSame,
  planTag,
  type TagReview,
  tagsOf,
  textRecordId,
  topicBroader,
  topicChildren,
  topicItems,
  topicItemsMerged,
  topicName,
  topicPath,
  topicSynonyms,
  topicTypesOf,
  wordPage,
  wordPageId,
} from "../../src/tags/index.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8")) as {
  root: { directoryRecordId: RecordId };
};
const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
const d = efs.deployment;
const root: FolderRef = { kind: "folder", directory: deployment.root.directoryRecordId };
const MNEMONIC = "test test test test test test test test test test test junk";
const W = mnemonicToAccount(MNEMONIC, { addressIndex: 100 });
const V = mnemonicToAccount(MNEMONIC, { addressIndex: 101 });
const T = topicTypesOf(d);
const ZERO = `0x${"0".repeat(64)}` as Hex;
const stamp = Date.now().toString(36);
const text = (s: string) => new TextEncoder().encode(s);
const typeOf = (name: string): Hex => lower(d.typeIds[name] as Hex);
const folderPosition = (parent: Hex, name: string) =>
  lower(positionKey(PURPOSES.folder, parent, keccak256(toBytes(name))));
const headPosition = (file: Hex) => lower(positionKey(PURPOSES.head, file, ZERO));
const tagPosition = (topic: Hex, thing: Hex) => lower(positionKey(PURPOSES.tag, topic, thing));

// ---- the ledger's own reads, called directly: the oracle the SDK's answers are checked against

const chain = createPublicClient({ transport: http(fixture.rpcUrl) });
const PRESENT = 2;
const reads = { address: d.readers.ledgerReads as `0x${string}`, abi: ledgerReadsAbi } as const;
const ledger = d.ledger as `0x${string}`;
const oracle = {
  /** A record's Type and word 0, or null when no record has this id. */
  async record(id: Hex): Promise<{ typeId: Hex; firstAdmission: bigint; word0: Hex } | null> {
    const [st, h] = await chain.readContract({
      ...reads,
      functionName: "recordHeader",
      args: [ledger, id],
    });
    return Number(st) === PRESENT
      ? { typeId: lower(h.typeId), firstAdmission: BigInt(h.firstAdmission), word0: lower(h.word0) }
      : null;
  },
  async body(id: Hex): Promise<string> {
    const [st, out] = await chain.readContract({
      ...reads,
      functionName: "bodySlice",
      args: [ledger, id, 0, 255],
    });
    expect(Number(st)).toBe(PRESENT);
    return new TextDecoder().decode(toBytes(out));
  },
  /** A created subject's creator, or null when no subject has this id. */
  async creator(id: Hex): Promise<Hex | null> {
    const [st, , creator] = await chain.readContract({
      ...reads,
      functionName: "subjectInfo",
      args: [ledger, id],
    });
    return Number(st) === PRESENT ? lower(creator) : null;
  },
  /** What a position key commits to: (purpose, subject, role). */
  async cell(position: Hex): Promise<{ purpose: Hex; subject: Hex; role: Hex }> {
    const [st, purpose, subject, role] = await chain.readContract({
      ...reads,
      functionName: "positionCell",
      args: [ledger, position],
    });
    expect(Number(st)).toBe(PRESENT);
    return { purpose: lower(purpose), subject: lower(subject), role: lower(role) };
  },
  /** One author's head at a position. */
  async head(principal: PrincipalId, position: Hex) {
    const [, h] = await chain.readContract({
      ...reads,
      functionName: "head",
      args: [ledger, bindingKey(principal, position)],
    });
    return {
      state: headState(h.state),
      revision: BigInt(h.revision),
      admission: BigInt(h.admission),
      bindingOrdinal: BigInt(h.bindingOrdinal),
      targetKind: Number(h.targetKind),
      target: lower(h.target),
    };
  },
  /** The position a binding ordinal names. */
  async bindingPosition(ordinal: bigint): Promise<Hex> {
    const [st, position] = await chain.readContract({
      ...reads,
      functionName: "bindingPosition",
      args: [ledger, ordinal],
    });
    expect(Number(st)).toBe(PRESENT);
    return lower(position);
  },
  /** An admission: the position it changed (through its binding) and who made it (its publication's principal). */
  async admission(ordinal: bigint): Promise<{ position: Hex; author: Hex }> {
    const [st, r] = await chain.readContract({
      ...reads,
      functionName: "admission",
      args: [ledger, ordinal],
    });
    expect(Number(st)).toBe(PRESENT);
    const [est, e] = await chain.readContract({
      ...reads,
      functionName: "evidence",
      args: [ledger, r.publication],
    });
    expect(Number(est)).toBe(PRESENT);
    return {
      position: await oracle.bindingPosition(BigInt(r.bindingOrdinal)),
      author: lower(e.principalId),
    };
  },
};

// ---- writes

type Writer = Awaited<ReturnType<typeof createWriter>>;
const writerOf = async (who: typeof W): Promise<Writer> => {
  await fetch(fixture.rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "anvil_setBalance",
      params: [who.address, "0x56bc75e2d63100000"],
    }),
  });
  return createWriter(efs, {
    authorizer: { kind: "local", profile: "direct", account: who },
    journal: memoryJournal(),
  });
};
/** Run a plan to COMPLETE and return its review: the ids the save says it made. */
const save = async <R>(w: Writer, planned: Promise<{ status: string }>): Promise<R> => {
  const p = (await planned) as { status: string; parts?: SequencePartInput[]; review?: R };
  if (p.status !== "PLANNED" || !p.parts) throw new Error(`not planned: ${toJson(p)}`);
  expect((await w.runSequence(p.parts)).state).toBe("COMPLETE");
  return p.review as R;
};
function present<R extends { status: string }>(r: R): Extract<R, { status: "PRESENT" }> {
  if (r.status !== "PRESENT") throw new Error(`expected PRESENT: ${toJson(r)}`);
  return r as Extract<R, { status: "PRESENT" }>;
}
/** A row without its Type id (lookupEntry's and resolvePath's selected rows carry none: see the last test). */
const withoutTypeId = (r: FolderRow): FolderRow => {
  const { typeId: _typeId, ...rest } = r;
  return rest;
};
const rowNamed = (rows: readonly FolderRow[], name: string): FolderRow => {
  const r = rows.find((x) => x.name === name);
  if (!r) throw new Error(`no row ${name} in ${rows.map((x) => x.name).join(", ")}`);
  return r;
};
/** The opened file's bytes, verified, as text. */
const bytesOf = async (open: OpenResult): Promise<string> => {
  const o = present(open);
  const b = await readBytes(efs, o.file);
  expect(b.grade).toBe("VERIFIED");
  return new TextDecoder().decode(b.bytes);
};

let w: Writer;
let v: Writer;
let pW: PrincipalId;
let pV: PrincipalId;
let lensW: Lens;
let lensWV: Lens;
let lensVW: Lens;
let wAddress: Address;
let wHome: HomeRef;
let folder: FolderRef & { owner: PrincipalId };
let sub: FolderRef & { owner: PrincipalId };
let oldDir: FolderRef & { owner: PrincipalId };
let a: CreateFileReview; // a.txt in folder
let aV: CreateFileReview; // V's own a.txt in folder
let inner: CreateFileReview; // sub/inner.txt
let innerV: EditReview; // V's version of inner.txt
let e1: CreateFileReview; // edit.txt, first version
let e2: EditReview; // edit.txt, edited
let editRowBefore: FolderRow;
let h: CreateFileReview; // home.txt in W's home
let gone: CreateFileReview; // gone.txt, removed (released)
let hid: CreateFileReview; // hid.txt, removed with hide
let tagged: TagReview;
const words = [`ids${stamp}`, "rows"];
let place: Hex;
const LABEL = "Listing ids";
const same = [`same${stamp}`];
const broader = [`up${stamp}`];

beforeAll(async () => {
  w = await writerOf(W);
  v = await writerOf(V);
  pW = lower(w.principal) as PrincipalId;
  pV = lower(v.principal) as PrincipalId;
  lensW = efs.lens.mineFirst(W.address);
  lensWV = efs.lens.from([W.address, V.address]);
  lensVW = efs.lens.from([V.address, W.address]);
  wAddress = W.address.toLowerCase() as Address;
  wHome = { kind: "home", address: wAddress };
  const file = (at: ParentRef, name: string, body: string, by = w) =>
    save<CreateFileReview>(by, planCreateFile(efs, by, { folder: at, name, content: text(body) }));
  const dir = async (at: ParentRef, name: string) =>
    (await save<CreateFolderReview>(w, planCreateFolder(efs, w, { folder: at, name }))).created;

  folder = await dir(root, `listing-ids-${stamp}`);
  a = await file(folder, "a.txt", "alpha\n");
  aV = await file(folder, "a.txt", "V's alpha\n", v);
  sub = await dir(folder, "sub");
  inner = await file(sub, "inner.txt", "inner\n");
  innerV = await save<EditReview>(
    v,
    planEditFile(efs, v, {
      file: inner.file,
      base: { kind: "revision", recordId: inner.revision },
      content: text("V's inner\n"),
      lens: lensW,
    }),
  );
  e1 = await file(folder, "edit.txt", "v1\n");
  editRowBefore = rowNamed(
    present(await listFolder(efs, folder, { lens: lensW })).rows,
    "edit.txt",
  );
  e2 = await save<EditReview>(
    w,
    planEditFile(efs, w, {
      file: e1.file,
      base: { kind: "revision", recordId: e1.revision },
      content: text("v2\n"),
      lens: lensW,
    }),
  );
  h = await file(wHome, "home.txt", "at home\n");
  gone = await file(folder, "gone.txt", "gone\n");
  hid = await file(folder, "hid.txt", "hidden\n");
  oldDir = await dir(folder, "old-dir");
  await save(
    w,
    planRemoveEntries(efs, w, {
      entries: [
        { folder, name: "gone.txt" },
        { folder, name: "old-dir" },
      ],
      lens: lensW,
    }),
  );
  await save(
    w,
    planRemoveEntries(efs, w, { entries: [{ folder, name: "hid.txt" }], hide: true, lens: lensW }),
  );
  tagged = await save<TagReview>(
    w,
    planTag(efs, w, {
      topic: words,
      targets: [
        a.file,
        { kind: "folder", directory: sub.directory },
        { kind: "revision", recordId: a.revision },
      ],
      number: 7,
    }),
  );
  place = lower(pathId(T, words));
  await save(w, planLabel(efs, w, { topic: words, lang: "en", text: LABEL }));
  await save(w, planSame(efs, w, { topic: words, other: same }));
  await save(w, planBroader(efs, w, { topic: words, broader }));
}, 240_000);

describe("listing ids round-trip (fixture)", () => {
  it("the writes' reviews name what they made (the expectations below are taken from them)", async () => {
    expect(folder.owner).toBe(pW);
    expect(a.file.kind).toBe("file");
    expect(a.revision).not.toBe(a.file.subject);
    expect(e2).toMatchObject({ file: e1.file.subject, base: e1.revision, author: pW });
    expect(e2.revision).not.toBe(e1.revision);
    expect(innerV).toMatchObject({ file: inner.file.subject, base: inner.revision, author: pV });
    expect(tagged.place).toEqual({ kind: "topic", words, id: place });
    // the ledger agrees on every kind: subjects are created subjects (never records), the rest are records
    for (const f of [a, aV, inner, e1, h, gone, hid]) {
      expect(await oracle.creator(f.file.subject)).toBe(f === aV ? pV : pW);
      expect(await oracle.record(f.file.subject)).toBeNull();
      expect((await oracle.record(f.revision))?.typeId).toBe(typeOf("files-root/1"));
      expect(await oracle.creator(f.revision)).toBeNull();
    }
    for (const r of [e2.revision, innerV.revision])
      expect((await oracle.record(r))?.typeId).toBe(typeOf("files-child/1"));
    for (const f of [folder, sub, oldDir]) {
      expect(await oracle.record(f.directory)).toMatchObject({
        typeId: typeOf("files-directory/1"),
        word0: pW,
      });
      expect(await oracle.creator(f.directory)).toBeNull();
    }
  });

  it("listFolder, a file row: the target is the file, head.record its revision, the position (FOLDER, folder, name)", async () => {
    const page = present(await listFolder(efs, folder, { lens: lensW }));
    expect(page.folder).toEqual({ kind: "folder", directory: folder.directory, owner: pW });
    const row = rowNamed(page.rows, "a.txt");
    expect(row).toMatchObject({
      kind: "file",
      typeId: typeOf("files-root/1"),
      target: { kind: "file", subject: a.file.subject },
      author: pW,
      position: folderPosition(folder.directory, "a.txt"),
      head: { record: a.revision },
    });
    // the ledger: the position is that cell; W's entry there points at the file and was set at `admission`
    expect(await oracle.cell(row.position)).toEqual({
      purpose: PURPOSES.folder,
      subject: folder.directory,
      role: keccak256(toBytes("a.txt")),
    });
    const entry = await oracle.head(pW, row.position);
    expect(entry).toMatchObject({
      state: "BOUND",
      target: a.file.subject,
      admission: row.admission,
    });
    expect(await oracle.admission(row.admission)).toEqual({ position: row.position, author: pW });
    // the file's HEAD (W's) names head.record, at head.revision
    const fileHead = await oracle.head(pW, headPosition(a.file.subject));
    expect(fileHead).toMatchObject({
      state: "BOUND",
      target: row.head?.record,
      revision: row.head?.revision,
    });

    // the SDK reads them back: by file, by revision (with the file), and openObject says what each id is
    const byFile = await openFile(efs, row.target as FileRef, { lens: lensW });
    expect(present(byFile).file).toMatchObject({
      file: a.file.subject,
      revision: a.revision,
      author: pW,
    });
    expect(await bytesOf(byFile)).toBe("alpha\n");
    const byRevision = await openFile(efs, {
      kind: "revision",
      recordId: row.head?.record as RecordId,
      file: a.file.subject,
    });
    expect(present(byRevision).file).toMatchObject({ file: a.file.subject, revision: a.revision });
    expect(await bytesOf(byRevision)).toBe("alpha\n");
    const obj = await openObject(efs, row.target?.kind === "file" ? row.target.subject : ZERO, {
      lens: lensW,
    });
    expect(obj).toMatchObject({
      status: "FILE",
      file: { kind: "file", subject: a.file.subject },
      creator: pW,
      open: { status: "PRESENT", file: { file: a.file.subject, revision: a.revision } },
    });
    // a revision id is not a file or a folder (a RECORD of the revision Type), and a file id is not a revision: never
    // read as each other
    expect(await openObject(efs, a.revision)).toMatchObject({
      status: "RECORD",
      typeId: typeOf("files-root/1"),
    });
    expect(
      (await openFile(efs, { kind: "file", subject: a.revision as Hex as SubjectId })).status,
    ).not.toBe("PRESENT");
    expect(
      (await openFile(efs, { kind: "revision", recordId: a.file.subject as Hex as RecordId }))
        .status,
    ).not.toBe("PRESENT");
  });

  it("listFolder, a folder row: the target is the folder record, which opens as that folder and lists what was put there", async () => {
    const row = rowNamed(present(await listFolder(efs, folder, { lens: lensW })).rows, "sub");
    expect(row).toMatchObject({
      kind: "folder",
      typeId: typeOf("files-directory/1"),
      target: { kind: "folder", directory: sub.directory, owner: pW },
      author: pW,
      position: folderPosition(folder.directory, "sub"),
    });
    expect(row.head).toBeUndefined();
    expect(await oracle.head(pW, row.position)).toMatchObject({
      state: "BOUND",
      target: sub.directory,
      admission: row.admission,
    });
    expect(await oracle.admission(row.admission)).toEqual({ position: row.position, author: pW });
    expect(await openObject(efs, sub.directory)).toMatchObject({
      status: "FOLDER",
      folder: { kind: "folder", directory: sub.directory, owner: pW },
    });
    const below = present(await listFolder(efs, row.target as FolderRef, { lens: lensW }));
    expect(below.folder).toMatchObject({ kind: "folder", directory: sub.directory, owner: pW });
    expect(below.rows.map((r) => r.name)).toEqual(["inner.txt"]);
    expect(rowNamed(below.rows, "inner.txt")).toMatchObject({
      target: { kind: "file", subject: inner.file.subject },
      head: { record: inner.revision },
      position: folderPosition(sub.directory, "inner.txt"),
    });
  });

  it("an edited file's row shows the new revision as head (head.revision one more); the entry itself is unchanged", async () => {
    expect(editRowBefore).toMatchObject({
      head: { record: e1.revision },
      typeId: typeOf("files-root/1"),
    });
    const row = rowNamed(present(await listFolder(efs, folder, { lens: lensW })).rows, "edit.txt");
    expect(row).toMatchObject({
      kind: "file",
      typeId: typeOf("files-child/1"),
      target: { kind: "file", subject: e1.file.subject },
      head: { record: e2.revision, revision: (editRowBefore.head?.revision ?? 0n) + 1n },
      // the FOLDER entry did not change: its admission is the create's, never the edit's
      admission: editRowBefore.admission,
      position: editRowBefore.position,
    });
    expect(await oracle.head(pW, headPosition(e1.file.subject))).toMatchObject({
      target: e2.revision,
      revision: row.head?.revision,
    });
    expect(await bytesOf(await openFile(efs, row.target as FileRef, { lens: lensW }))).toBe("v2\n");
    // both revisions open as revisions of this file, each with its own bytes
    const old = await openFile(efs, {
      kind: "revision",
      recordId: e1.revision,
      file: e1.file.subject,
    });
    expect(present(old).file).toMatchObject({ file: e1.file.subject, revision: e1.revision });
    expect(await bytesOf(old)).toBe("v1\n");
    const now = await openFile(efs, { kind: "revision", recordId: row.head?.record as RecordId });
    expect(present(now).file).toMatchObject({ file: e1.file.subject, revision: e2.revision });
    expect(await bytesOf(now)).toBe("v2\n");
  });

  it("two authors at one name: each Lens's row carries that author's own file and revision, never a mix", async () => {
    const wRow = rowNamed(present(await listFolder(efs, folder, { lens: lensWV })).rows, "a.txt");
    const vRow = rowNamed(present(await listFolder(efs, folder, { lens: lensVW })).rows, "a.txt");
    expect(wRow).toMatchObject({ author: pW, target: a.file, head: { record: a.revision } });
    expect(vRow).toMatchObject({ author: pV, target: aV.file, head: { record: aV.revision } });
    expect(vRow.position).toBe(wRow.position); // one name, one position; the binding is per author
    expect(await oracle.admission(vRow.admission)).toEqual({ position: vRow.position, author: pV });
    expect(
      await bytesOf(
        await openFile(efs, vRow.target as { kind: "file"; subject: SubjectId }, { lens: lensVW }),
      ),
    ).toBe("V's alpha\n");

    // lookupEntry: the same row selected (without its typeId: see the last test), and each candidate's ids are its
    // own author's binding
    const look = present(await lookupEntry(efs, { folder, name: "a.txt" }, { lens: lensWV }));
    // the selected entry names its binding: W's own revision there (the chain's head) and W's place in the Lens
    expect(look.selected).toEqual({
      ...withoutTypeId(wRow),
      revision: (await oracle.head(pW, wRow.position)).revision,
      lensIndex: 0,
    });
    expect(look.conflict).toBe(true);
    expect(look.candidates.map((c) => [c.author, c.target])).toEqual([
      [pW, a.file],
      [pV, aV.file],
    ]);
    for (const c of look.candidates) {
      const at = await oracle.head(c.author, wRow.position);
      expect(c).toMatchObject({
        revision: at.revision,
        admission: at.admission,
        firstBound: at.bindingOrdinal,
      });
      expect(await oracle.bindingPosition(c.firstBound)).toBe(wRow.position);
    }
  });

  it("head is the HEAD the Lens shows: under V's Lens W's entry shows V's version of the file", async () => {
    const wView = rowNamed(present(await listFolder(efs, sub, { lens: lensWV })).rows, "inner.txt");
    const vView = rowNamed(present(await listFolder(efs, sub, { lens: lensVW })).rows, "inner.txt");
    expect(wView).toMatchObject({
      author: pW,
      target: inner.file,
      head: { record: inner.revision },
    });
    // V has no entry here, so the entry is W's; V's HEAD on the file comes first in this Lens
    expect(vView).toMatchObject({
      author: pW,
      target: inner.file,
      head: { record: innerV.revision },
    });
    expect(await oracle.head(pV, headPosition(inner.file.subject))).toMatchObject({
      target: innerV.revision,
      revision: vView.head?.revision,
    });
    expect(await bytesOf(await openFile(efs, inner.file, { lens: lensVW }))).toBe("V's inner\n");
    expect(
      await bytesOf(
        await openFile(efs, {
          kind: "revision",
          recordId: vView.head?.record as RecordId,
          file: inner.file.subject,
        }),
      ),
    ).toBe("V's inner\n");
  });

  it("resolvePath: the target and every step's folder and target are the records written, with owners", async () => {
    const r = present(
      await resolvePath(efs, { from: folder, segments: ["sub", "inner.txt"] }, { lens: lensW }),
    );
    expect(r.target).toEqual(inner.file);
    expect(r.chain).toEqual([
      {
        folder: { kind: "folder", directory: folder.directory, owner: pW },
        name: "sub",
        author: pW,
        target: { kind: "folder", directory: sub.directory, owner: pW },
      },
      {
        folder: { kind: "folder", directory: sub.directory, owner: pW },
        name: "inner.txt",
        author: pW,
        target: inner.file,
      },
    ]);
    expect(r.entry.selected).toMatchObject({
      target: inner.file,
      head: { record: inner.revision },
      position: folderPosition(sub.directory, "inner.txt"),
    });
    expect(
      await bytesOf(
        await openFile(efs, r.target as { kind: "file"; subject: SubjectId }, { lens: lensW }),
      ),
    ).toBe("inner\n");
    // the same path as a link, opened by the folder's id: the same ids, under the Lens it says it chose
    const link = await openPath(
      efs,
      { kind: "path", folder: folder.directory, names: ["sub", "inner.txt"] },
      { reader: W.address },
    );
    expect(link).toMatchObject({ status: "PRESENT", target: inner.file, chain: r.chain });
    expect("lens" in link && link.lens.principals[0]).toBe(pW);
  });

  it("a home: its rows' positions are keyed by the padded address, and the file reads back", async () => {
    const opened = present(await openHome(efs, W.address));
    expect(opened.home).toEqual({ kind: "home", address: wAddress, owner: pW });
    const page = present(await listFolder(efs, wHome, { lens: lensW }));
    expect(page.folder).toEqual({ kind: "home", address: wAddress, owner: pW });
    const row = rowNamed(page.rows, "home.txt");
    const padded = lower(homeId(wAddress));
    expect(padded).toBe(lower(keyPrincipal(wAddress)));
    expect(row).toMatchObject({
      kind: "file",
      target: h.file,
      author: pW,
      head: { record: h.revision },
      position: folderPosition(padded, "home.txt"),
    });
    expect(await oracle.cell(row.position)).toMatchObject({
      purpose: PURPOSES.folder,
      subject: padded,
    });
    expect(await oracle.admission(row.admission)).toEqual({ position: row.position, author: pW });
    expect(
      present(await lookupEntry(efs, { folder: wHome, name: "home.txt" }, { lens: lensW }))
        .selected,
    ).toEqual({
      ...withoutTypeId(row),
      revision: (await oracle.head(pW, row.position)).revision,
      lensIndex: 0,
    });
    expect(
      await bytesOf(
        await openFile(efs, { kind: "revision", recordId: h.revision, file: h.file.subject }),
      ),
    ).toBe("at home\n");
  });

  it("listRemoved: position, revision and removedAt are the removed binding's; `last` is the file or folder it held", async () => {
    const page = present(await listRemoved(efs, { folder, author: pW }));
    expect(page.coverage).toEqual({ state: "COMPLETE" });
    const byName = new Map(page.rows.map((r) => [r.name, r]));
    expect([...byName.keys()].sort()).toEqual(["gone.txt", "hid.txt", "old-dir"]);
    const expected = {
      "gone.txt": { state: "RELEASED", target: gone.file },
      "hid.txt": { state: "MASKED", target: hid.file },
      "old-dir": { state: "RELEASED", target: { kind: "folder", directory: oldDir.directory } },
    } as const;
    for (const [name, want] of Object.entries(expected)) {
      const row = byName.get(name);
      expect(row).toMatchObject({
        state: want.state,
        position: folderPosition(folder.directory, name),
        last: "KNOWN",
        target: want.target,
      });
      if (!row) continue;
      const at = await oracle.head(pW, row.position);
      expect(at).toMatchObject({
        state: want.state,
        revision: row.revision,
        admission: row.removedAt,
      });
      expect(await oracle.admission(row.removedAt)).toEqual({ position: row.position, author: pW });
    }
    // what each row held still reads back by its link, as what it was
    for (const row of page.rows) {
      if (row.last !== "KNOWN") throw new Error(`${row.name}: ${row.last}`);
      if (row.target.kind === "folder") {
        expect(await openObject(efs, row.target.directory)).toMatchObject({
          status: "FOLDER",
          folder: { kind: "folder", directory: oldDir.directory, owner: pW },
        });
        continue;
      }
      const o = await openFile(efs, row.target, { lens: lensW });
      const made = row.name === "gone.txt" ? gone : hid;
      expect(present(o).file).toMatchObject({ file: made.file.subject, revision: made.revision });
      expect(await bytesOf(o)).toBe(row.name === "gone.txt" ? "gone\n" : "hidden\n");
    }
    // and the listing agrees it is gone
    const now = present(await listFolder(efs, folder, { lens: lensW }));
    expect(now.rows.map((r) => r.name).sort()).toEqual(["a.txt", "edit.txt", "sub"]);
    expect(await lookupEntry(efs, { folder, name: "gone.txt" }, { lens: lensW })).toMatchObject({
      status: "ABSENT_PROVEN",
    });
    expect(await lookupEntry(efs, { folder, name: "hid.txt" }, { lens: lensW })).toMatchObject({
      status: "MASKED",
      by: pW,
    });
  });

  it("folderNames: the row names its folder, its parent and creator; the parent lists that name for that folder", async () => {
    const r = present(await folderNames(efs, [{ folder: sub.directory }], { lens: lensW }));
    expect(r.rows).toEqual([
      {
        folder: sub.directory,
        name: {
          text: "sub",
          author: pW,
          parent: { kind: "folder", directory: folder.directory },
          why: "reader",
        },
        creator: pW,
        complete: true,
      },
    ]);
    expect((await oracle.record(sub.directory))?.word0).toBe(r.rows[0]?.creator);
    const name = r.rows[0]?.name;
    if (!name) throw new Error("no name");
    const parentRow = rowNamed(
      present(await listFolder(efs, name.parent, { lens: lensW })).rows,
      name.text,
    );
    expect(parentRow.target).toEqual({ kind: "folder", directory: sub.directory, owner: pW });
    expect(parentRow.author).toBe(name.author);
  });

  it("fileVersions: each version's revision is that author's HEAD revision of this file, and opens as it", async () => {
    const vs = present(await fileVersions(efs, inner.file, { lens: lensW }));
    expect(vs.file).toBe(inner.file.subject);
    expect(vs.decision).toEqual({
      kind: "version",
      author: pW,
      revision: inner.revision,
      lensIndex: 0,
    });
    expect(vs.lens).toEqual([
      {
        author: pW,
        state: "PRESENT",
        revision: inner.revision,
        revisionPublisher: pW, // each version here is its author's own edit
        creator: true,
        lensIndex: 0,
      },
    ]);
    expect(present(vs.public).rows).toEqual([
      {
        author: pV,
        state: "PRESENT",
        revision: innerV.revision,
        revisionPublisher: pV,
        creator: false,
        fromEveryone: true, // the public tier: not a Lens author, not the creator
      },
    ]);
    for (const [who, rev] of [
      [pW, inner.revision],
      [pV, innerV.revision],
    ] as const) {
      expect((await oracle.head(who, headPosition(inner.file.subject))).target).toBe(rev);
      const o = present(
        await openFile(efs, { kind: "revision", recordId: rev, file: inner.file.subject }),
      );
      expect(o.file).toMatchObject({ file: inner.file.subject, revision: rev });
    }
    const edited = present(await fileVersions(efs, e1.file, { lens: lensW }));
    expect(edited.decision).toMatchObject({ kind: "version", author: pW, revision: e2.revision });
  });

  it("tagsOf and lensTagsOf: each row names the place and this thing's TAG position there", async () => {
    for (const thing of [a.file.subject, sub.directory, a.revision] as Hex[]) {
      const position = tagPosition(place, thing);
      const all = present(await tagsOf(efs, thing));
      expect(all.rows).toEqual([{ topic: place, position, statements: 1n, yes: 1n, shown: true }]);
      expect(await oracle.cell(position)).toEqual({
        purpose: PURPOSES.tag,
        subject: place,
        role: thing,
      });
      expect(await oracle.head(pW, position)).toMatchObject({ state: "BOUND", target: thing });
      const mine = present(await lensTagsOf(efs, thing, { lens: lensW }));
      expect(mine.thing).toBe(lower(thing));
      expect(mine.rows).toHaveLength(1);
      const row = mine.rows[0];
      expect(row).toMatchObject({
        topic: place,
        position,
        number: 7,
        decider: { kind: "lens", index: 0, author: pW, number: 7 },
        statements: 1n,
        yes: 1n,
      });
      // `entry` is a binding ordinal: the ledger says it names this position
      expect(await oracle.bindingPosition(row?.entry as bigint)).toBe(position);
      // the place reads back as its words, and its count names this thing
      expect(present(await topicPath(efs, place)).words).toEqual(words);
      expect(present(await authorCount(efs, { kind: "topic", id: place }, thing))).toMatchObject({
        statements: 1n,
        yes: 1n,
      });
    }
    expect(tagged.statements.map((s) => [s.thing, s.position])).toEqual(
      [a.file.subject, sub.directory, a.revision].map((t) => [t, tagPosition(place, t)]),
    );
  });

  it("topicItems: each row's thing is what its kind says, and reads back through that kind's own call", async () => {
    const want = [
      { thing: a.file.subject, kind: "subject" },
      { thing: sub.directory, kind: "folder", typeId: typeOf("files-directory/1") },
      { thing: a.revision, kind: "revision", typeId: typeOf("files-root/1") },
    ];
    // The Lens's own rows, everyone's alone (one tier), and Raw.
    for (const view of ["lens", "everyone", "raw"] as const) {
      const o =
        view === "lens"
          ? { lens: lensW }
          : view === "everyone"
            ? { lens: [EVERYONE] as const }
            : { view: "raw" as const, lens: lensW };
      const page = present(await topicItems(efs, words, o));
      expect(page.place).toBe(place);
      expect(page.finished).toBe(true);
      const rows = [...page.rows].sort(
        (x, y) =>
          want.findIndex((w) => w.thing === x.thing) - want.findIndex((w) => w.thing === y.thing),
      );
      expect(
        rows.map((r) => ({
          thing: r.thing,
          kind: r.kind,
          ...(r.typeId ? { typeId: r.typeId } : {}),
        })),
      ).toEqual(want);
      for (const r of rows) {
        expect(r).toMatchObject({ topic: place, position: tagPosition(place, r.thing) });
        if (view === "lens")
          expect(r).toMatchObject({ number: 7, decider: { kind: "lens", author: pW, number: 7 } });
        if (view === "everyone")
          expect(r).toMatchObject({ fromEveryone: true, decider: { kind: "public" } });
        expect(await oracle.bindingPosition(r.entry)).toBe(r.position);
      }
    }
    // the exact tier says the subject is a file
    const exact = present(await topicItems(efs, words, { lens: lensW, kindsExact: true }));
    expect(exact.rows.find((r) => r.thing === a.file.subject)?.kind).toBe("file");
    // each thing reads back through the call for its kind, as that kind
    const asFile = present(
      await openFile(efs, { kind: "file", subject: a.file.subject }, { lens: lensW }),
    );
    expect(asFile.file).toMatchObject({ file: a.file.subject, revision: a.revision });
    expect(
      present(
        await listFolder(efs, { kind: "folder", directory: sub.directory }, { lens: lensW }),
      ).rows.map((r) => r.name),
    ).toEqual(["inner.txt"]);
    const asRevision = present(await openFile(efs, { kind: "revision", recordId: a.revision }));
    expect(asRevision.file).toMatchObject({ file: a.file.subject, revision: a.revision });
    expect((await openObject(efs, a.file.subject)).status).toBe("FILE");
    expect((await openObject(efs, sub.directory)).status).toBe("FOLDER");
    expect((await openObject(efs, a.revision)).status).toBe("RECORD");
    // the merged view: the same things, from the topic's own list
    const merged = present(await topicItemsMerged(efs, words, { lens: lensW }));
    expect(new Set(merged.rows.map((r) => r.thing))).toEqual(new Set(want.map((x) => x.thing)));
    for (const r of merged.rows) {
      expect(r).toMatchObject({
        topic: place,
        position: tagPosition(place, r.thing),
        via: { place, how: "self", hops: 0 },
      });
      expect(await oracle.bindingPosition(r.entry)).toBe(r.position);
    }
  });

  it("topicChildren and wordPage: each place row's topic is that topic, registered when it says, read back as its words", async () => {
    const top = lower(pathId(T, [words[0] as string]));
    expect(top).toBe(lower(wordPageId(T, words[0] as string)));
    const children = present(await topicChildren(efs, [words[0] as string]));
    expect(children.rows.map((r) => [r.topic, r.word])).toEqual([[place, "rows"]]);
    const pages = present(await wordPage(efs, words[0] as string));
    expect(pages.rows.map((r) => [r.topic, r.word])).toEqual([[top, words[0]]]);
    const deeper = present(await wordPage(efs, "rows"));
    expect(deeper.rows.map((r) => r.topic)).toContain(place);
    for (const [r, typeName, ws] of [
      [children.rows[0], "topic/1", words],
      [pages.rows[0], "topic-word/1", [words[0]]],
      [deeper.rows.find((x) => x.topic === place), "topic/1", words],
    ] as const) {
      if (!r) throw new Error("no row");
      const rec = await oracle.record(r.topic);
      expect(rec).toMatchObject({ typeId: typeOf(typeName), firstAdmission: r.registeredAt });
      expect(present(await topicPath(efs, r.topic)).words).toEqual(ws);
    }
    expect(present(await placeCount(efs, { kind: "topic", id: place }))).toMatchObject({
      positionsEver: 3n,
    });
    expect(
      present(await placeCount(efs, { kind: "topic", id: top }, { below: true })),
    ).toMatchObject({
      positionsEver: 3n,
    });
  });

  it("fileNames: the row names the file, its folder and author; that folder holds that name for that file", async () => {
    const r = present(
      await fileNames(efs, [{ file: a.file.subject, tagger: pW }, { file: h.file.subject }], {
        lens: lensW,
      }),
    );
    expect(r.rows).toEqual([
      {
        file: a.file.subject,
        name: {
          text: "a.txt",
          author: pW,
          folder: { kind: "folder", directory: folder.directory },
          why: "tagger",
        },
        creator: pW,
        complete: true,
      },
      {
        file: h.file.subject,
        name: {
          text: "home.txt",
          author: pW,
          folder: { kind: "home", address: wAddress },
          why: "creator",
        },
        creator: pW,
        complete: true,
      },
    ]);
    for (const row of r.rows) {
      if (!row.name) throw new Error("no name");
      const look = present(
        await lookupEntry(
          efs,
          { folder: row.name.folder, name: row.name.text },
          { lens: efs.lens.from([row.name.author]) },
        ),
      );
      expect(look.selected.target).toEqual({ kind: "file", subject: row.file });
      expect(await oracle.creator(row.file)).toBe(row.creator);
    }
  });

  it("labelOf and topicName: the label's record is the text record of what was said, bound by its author", async () => {
    const l = present(await labelOf(efs, words, { lens: lensW, langs: ["en"] }));
    expect(l.label).toEqual({
      text: LABEL,
      lang: "en",
      author: pW,
      record: textRecordId(T, LABEL),
    });
    expect(await oracle.record(l.label.record)).toMatchObject({ typeId: typeOf("text/1") });
    expect(await oracle.body(l.label.record)).toBe(LABEL);
    const position = lower(positionKey(PURPOSES.property, place, labelKey("en")));
    expect(await oracle.head(pW, position)).toMatchObject({
      state: "BOUND",
      target: l.label.record,
    });
    const n = present(
      await topicName(efs, { kind: "topic", id: place }, { lens: lensW, langs: ["en"] }),
    );
    expect(n.segments.map((s) => [s.word, s.id, s.name, s.source])).toEqual([
      [words[0], lower(pathId(T, [words[0] as string])), words[0], "word"],
      ["rows", place, LABEL, "label"],
    ]);
    // The word's record is its page; the label's is the text record its author bound, read on the place itself.
    expect(n.segments[0]?.record).toBe(lower(pathId(T, [words[0] as string])));
    expect(n.segments[1]).toMatchObject({
      text: l.label.text,
      lang: "en",
      author: l.label.author,
      record: l.label.record,
      on: place,
    });
  });

  it("topicSynonyms and topicBroader: each joined topic is the other topic, with the statement's own ends", async () => {
    const sameId = lower(pathId(T, same));
    const upId = lower(pathId(T, broader));
    const syn = present(await topicSynonyms(efs, words, { lens: lensW }));
    expect(syn.topic).toEqual({ words, id: place });
    expect(syn.places).toEqual([
      { id: sameId, kind: "word", hops: 1, author: pW, said: { subject: place, other: sameId } },
    ]);
    const br = present(await topicBroader(efs, words, { lens: lensW }));
    expect(br.broader).toEqual([
      { id: upId, kind: "word", author: pW, said: { subject: place, other: upId } },
    ]);
    // each statement is W's binding at (purpose, subject, other), pointing at the other topic
    for (const [purpose, other] of [
      [PURPOSES.same, sameId],
      [PURPOSES.broader, upId],
    ] as const) {
      const position = lower(positionKey(purpose, place, other));
      expect(await oracle.head(pW, position)).toMatchObject({ state: "BOUND", target: other });
      expect(await oracle.record(other)).toMatchObject({ typeId: typeOf("topic-word/1") });
      expect(present(await topicPath(efs, other)).words).toEqual(other === sameId ? same : broader);
    }
    // seen from the other end, the same statement, with the same ends
    const under = present(await topicBroader(efs, broader, { lens: lensW }));
    expect(under.narrower).toEqual([
      { id: place, kind: "path", author: pW, said: { subject: place, other: upId } },
    ]);
  });

  // By design (FolderRow.typeId, src/files/folders.ts): a lookup reads no record header, so lookupEntry's `selected`
  // and resolvePath's `entry.selected` leave typeId out, while listFolder's row for the same name carries it (its
  // pageDetails reads the HEAD revision's Type). Every other field is the listing's; openFile or openObject reads the
  // Type for one entry.
  it("lookupEntry and resolvePath: the selected row is the listing's row without typeId (no header read)", async () => {
    const rows = present(await listFolder(efs, folder, { lens: lensW })).rows;
    for (const [name, type] of [
      ["a.txt", "files-root/1"],
      ["sub", "files-directory/1"],
    ] as const) {
      const listed = rowNamed(rows, name);
      expect(listed.typeId).toBe(typeOf(type));
      const { selected } = present(await lookupEntry(efs, { folder, name }, { lens: lensW }));
      expect(selected).not.toHaveProperty("typeId");
      expect(selected).toMatchObject(withoutTypeId(listed));
    }
    const listed = rowNamed(rows, "edit.txt");
    expect(listed.typeId).toBe(typeOf("files-child/1"));
    const path = present(
      await resolvePath(efs, { from: folder, segments: ["edit.txt"] }, { lens: lensW }),
    );
    expect(path.entry.selected).not.toHaveProperty("typeId");
    expect(path.entry.selected).toMatchObject(withoutTypeId(listed));
  });
});
