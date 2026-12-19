// SPDX-License-Identifier: MIT
// A wrong-shaped ref is MISUSE with a sentence saying what was expected, before anything is read (dogfood G1): never a
// TypeError from deep inside a read. The RPC here is unreachable, so a call that read first would answer UNKNOWN
// instead of throwing: every refusal below happens before the first request.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createEfs } from "../src/client.ts";
import { EfsFault } from "../src/core/errors.ts";
import type { Hex, PrincipalId, RecordId, SubjectId } from "../src/core/hex.ts";
import { folderNames } from "../src/files/foldernames.ts";
import { listingQuery } from "../src/files/folders.ts";
import type { OpenedFile, OpenResult } from "../src/files/index.ts";
import {
  fileChunks,
  fileVersions,
  listFolder,
  lookupEntry,
  openFile,
  openPath,
  openPlaceLink,
  otherLocations,
  planCreateFile,
  planEditFile,
  readBytes,
  readJson,
  readPath,
  readRange,
  readText,
  resolvePath,
  revisionHistory,
  revisionOf,
  unverifiedChunks,
} from "../src/files/index.ts";
import { acceptSuggestedLens, link, suggestLens } from "../src/names/links.ts";
import { fileNames } from "../src/tags/filenames.ts";
import {
  authorCount,
  ROOT_PLACE,
  subFolders,
  tagAt,
  tagsOf,
  topicItemsMerged,
  topicSynonyms,
  wordPage,
} from "../src/tags/index.ts";
import { streamFile, streamUnverified } from "../src/web/stream.ts";
import { planner } from "./planner-writer.ts";

const deployment = JSON.parse(
  readFileSync(join(import.meta.dirname, "../fixtures/rpc/deployment.json"), "utf8"),
) as unknown;
const efs = createEfs({ rpcs: ["http://127.0.0.1:9/"], deployment });
const writer = planner({ principal: `0x${"0".repeat(24)}${"61".repeat(20)}` as PrincipalId });

const SUBJECT = `0x${"aa".repeat(32)}` as SubjectId;
const REVISION = `0x${"bb".repeat(32)}` as RecordId;
const opened: OpenedFile = {
  file: SUBJECT,
  revision: REVISION,
  author: null,
  revisionPublisher: `0x${"0".repeat(64)}` as never,
  size: 3n,
  sha256: `0x${"cc".repeat(32)}` as Hex,
  layout: "inline",
  inline: new Uint8Array([1, 2, 3]),
  locations: [],
};
const result = {
  kind: "efs.open",
  status: "PRESENT",
  file: opened,
  basis: {},
  evidence: { attempts: [], requests: 0 },
} as unknown as OpenResult;
const fileRef = { kind: "file" as const, subject: SUBJECT };
const content = new Uint8Array([4, 5, 6]);

/** The MISUSE a call threw (sync or async), or a failure naming what it did instead. */
async function misuseOf(call: () => unknown): Promise<EfsFault> {
  let out: unknown;
  try {
    out = await call();
  } catch (e) {
    if (e instanceof EfsFault && e.code === "MISUSE") return e;
    throw new Error(`threw ${(e as Error)?.name}: ${(e as Error)?.message}`);
  }
  throw new Error(
    `no MISUSE: answered ${JSON.stringify(out, (_k, v) => (typeof v === "bigint" ? `${v}` : v))}`,
  );
}

describe("the dogfood repros are MISUSE, before any read", () => {
  it("planEditFile: base given as the opened file's revision id (hex)", async () => {
    const e = await misuseOf(() =>
      planEditFile(efs, writer, { file: fileRef, base: opened.revision as never, content }),
    );
    expect(e.message).toMatch(/^base is a RevisionRef \{ kind: 'revision', recordId, file \}/);
    expect(e.message).toMatch(/got a bare 32-byte id/);
    expect(e.message).toMatch(/revisionOf\(opened\)/);
  });

  it("planEditFile: base given as the OpenResult", async () => {
    const e = await misuseOf(() =>
      planEditFile(efs, writer, { file: fileRef, base: result as never, content }),
    );
    expect(e.message).toMatch(/^base is a RevisionRef/);
    expect(e.message).toMatch(/got an OpenResult/);
    expect(e.message).toMatch(/revisionOf\(result\.file\)/);
  });

  it("planEditFile: file given as a bare subject id", async () => {
    const e = await misuseOf(() =>
      planEditFile(efs, writer, {
        file: SUBJECT as never,
        base: { kind: "revision", recordId: REVISION, file: SUBJECT },
        content,
      }),
    );
    expect(e.message).toMatch(/^file is a FileRef \{ kind: 'file', subject \}/);
    expect(e.message).toMatch(/\{ kind: 'file', subject: id \}/);
  });

  it("revisionHistory: from given as a revision id (hex)", async () => {
    const e = await misuseOf(() => revisionHistory(efs, opened.revision as never));
    expect(e.message).toMatch(/^from is a RevisionRef/);
    expect(e.message).toMatch(/revisionOf\(opened\)/);
  });

  it("otherLocations: the OpenResult, not its file", async () => {
    const e = await misuseOf(() => otherLocations(efs, result as never));
    expect(e.message).toMatch(/^file is an OpenedFile/);
    expect(e.message).toMatch(/got an OpenResult/);
    expect(e.message).toMatch(/result\.file/);
  });

  it("fileVersions: a bare subject id, not a FileRef", async () => {
    const e = await misuseOf(() => fileVersions(efs, SUBJECT as never));
    expect(e.message).toMatch(/^file is a FileRef/);
    expect(e.message).toMatch(/\{ kind: 'file', subject: id \}/);
  });

  it("the right shapes still go on to read (UNKNOWN here: the RPC is unreachable)", async () => {
    const base = { kind: "revision" as const, recordId: REVISION, file: SUBJECT };
    expect(await planEditFile(efs, writer, { file: fileRef, base, content })).toMatchObject({
      status: "UNKNOWN",
    });
    expect(await revisionHistory(efs, base)).toMatchObject({ status: "UNKNOWN" });
    expect(await otherLocations(efs, opened)).toMatchObject({ status: "UNKNOWN" });
    expect(await fileVersions(efs, fileRef)).toMatchObject({ status: "UNKNOWN" });
  });
});

describe("the shared root is an explicit, ownerless parent", () => {
  const root = { kind: "root" } as const;
  it("starts a top-level shared name at the shared root even on a failed read", async () => {
    expect(
      await openPlaceLink(
        efs,
        { kind: "place", name: { parent: null, name: "efs" } },
        { lens: [writer.principal] },
      ),
    ).toMatchObject({ status: "UNKNOWN", step: { entry: { folder: root } } });
  });
  it("never reports a complete empty root or an absent name when the RPC is unreachable", async () => {
    expect(await listFolder(efs, root)).toMatchObject({ status: "UNKNOWN" });
    expect(await lookupEntry(efs, { folder: root, name: "efs" })).toMatchObject({
      status: "UNKNOWN",
    });
  });
  it("cannot resume a seeded Directory cursor at the shared root", async () => {
    const directory = efs.deployment.root.directoryRecordId as RecordId;
    const lens = [writer.principal];
    const query = listingQuery(efs, { kind: "folder", directory }, lens, []);
    await misuseOf(() =>
      listFolder(efs, root, { lens, cursor: { v: 1, query, continuation: "0x" } }),
    );
  });
  it.each([
    { kind: "root", directory: REVISION },
    { kind: "root", address: "0x1234" },
    { kind: "root", owner: writer.principal },
    { kind: "root", words: [] },
    { kind: "folder", directory: ROOT_PLACE },
    { kind: "path", words: [] },
  ])("rejects a disguised root: %j", async (bad) => {
    await misuseOf(() => listFolder(efs, bad as never));
    await misuseOf(() =>
      planCreateFile(efs, writer, { folder: bad as never, name: "efs", content }),
    );
  });
  it("does not extend a path's ViewLens up to the root, even via a shared link", async () => {
    const lens = {
      kind: "efs.viewLens" as const,
      principals: [writer.principal],
      explicit: [writer.principal],
      added: [],
      place: { kind: "path" as const, words: ["efs"] },
    };
    const link = { kind: "place" as const, name: { parent: null, name: "efs" } };
    await misuseOf(() => listFolder(efs, root, { lens }));
    for (const parent of [root, [], { kind: "topic", id: ROOT_PLACE }] as const) {
      await misuseOf(() => subFolders(efs, parent, { lens }));
      expect(await subFolders(efs, parent, { lens: lens.explicit })).toMatchObject({
        status: "UNKNOWN",
      });
    }
    await misuseOf(() => openPlaceLink(efs, link, { lens }));
    await misuseOf(() => planCreateFile(efs, writer, { folder: root, name: "efs", content, lens }));
  });
});

describe("revisionOf", () => {
  it("makes the RevisionRef of an opened file's revision, lowercased", () => {
    const upper = { ...opened, file: SUBJECT.toUpperCase().replace("0X", "0x") as SubjectId };
    expect(revisionOf(upper)).toEqual({ kind: "revision", recordId: REVISION, file: SUBJECT });
  });

  it("is what planEditFile and revisionHistory take (they go on to read: UNKNOWN here)", async () => {
    const base = revisionOf(opened);
    expect(await planEditFile(efs, writer, { file: fileRef, base, content })).toMatchObject({
      status: "UNKNOWN",
    });
    expect(await revisionHistory(efs, base)).toMatchObject({ status: "UNKNOWN" });
  });

  it("refuses the OpenResult itself, saying to pass its file", async () => {
    const e = await misuseOf(() => revisionOf(result as never));
    expect(e.message).toMatch(/^file is an OpenedFile/);
    expect(e.message).toMatch(/got an OpenResult/);
    expect(e.message).toMatch(/pass result\.file/);
  });
});

describe("the other entry points that take a ref, an opened file or a path: MISUSE before any read", () => {
  const range = { offset: 0n, length: 1n };
  const cases: [string, () => unknown, RegExp][] = [
    [
      "openFile, a bare id",
      () => openFile(efs, SUBJECT as never),
      /^target is a FileRef .* or a RevisionRef/,
    ],
    ["openFile, an OpenResult", () => openFile(efs, result as never), /that file is open already/],
    [
      "openFile, a FileRef without a subject",
      () => openFile(efs, { kind: "file" } as never),
      /^target is a FileRef/,
    ],
    [
      "openFile, a RevisionRef with a bad id",
      () => openFile(efs, { kind: "revision", recordId: "0x12" } as never),
      /^target is a RevisionRef/,
    ],
    [
      "readBytes, an OpenResult",
      () => readBytes(efs, result as never),
      /^file is an OpenedFile.*pass result\.file/,
    ],
    ["readBytes, a FileRef", () => readBytes(efs, fileRef as never), /open it first \(openFile\)/],
    ["readBytes, undefined", () => readBytes(efs, undefined as never), /^file is an OpenedFile/],
    [
      "unverifiedChunks, undefined",
      () => unverifiedChunks(efs, undefined as never),
      /^file is an OpenedFile/,
    ],
    [
      "streamUnverified, undefined",
      () => streamUnverified(efs, undefined as never),
      /^file is an OpenedFile/,
    ],
    [
      "readRange, an OpenResult",
      () => readRange(efs, result as never, range),
      /^file is an OpenedFile/,
    ],
    ["fileChunks, an OpenResult", () => fileChunks(efs, result as never), /^file is an OpenedFile/],
    [
      "unverifiedChunks, an OpenResult",
      () => unverifiedChunks(efs, result as never),
      /^file is an OpenedFile/,
    ],
    ["streamFile, an OpenResult", () => streamFile(efs, result as never), /^file is an OpenedFile/],
    [
      "streamUnverified, an OpenResult",
      () => streamUnverified(efs, result as never),
      /^file is an OpenedFile/,
    ],
    [
      "openPath, a parseLink result",
      () => openPath(efs, { status: "OK", target: {} } as never),
      /^openPath: link is a PathLink or a HomeLink/,
    ],
    [
      "openPath, undefined",
      () => openPath(efs, undefined as never),
      /^openPath: link is a PathLink or a HomeLink/,
    ],
    ["readPath, a FileRef", () => readPath(efs, fileRef as never), /^a path is a string/],
    ["readText, undefined", () => readText(efs, undefined as never), /^a path is a string/],
    [
      "readJson, a list with a non-string",
      () => readJson(efs, ["a", 1] as never),
      /^a path is a string/,
    ],
    ["lookupEntry, undefined", () => lookupEntry(efs, undefined as never), /^a folder is/],
    [
      "authorCount, a FileRef",
      () => authorCount(efs, ["a"], fileRef as never),
      /^a thing is 32 bytes of hex/,
    ],
    [
      "authorCount, a short id",
      () => authorCount(efs, ["a"], "0x12" as never),
      /^a thing is 32 bytes of hex/,
    ],
    ["link, undefined", () => link(undefined as never), /^link: /],
  ];
  it.each(cases)("%s", async (_name, call, message) => {
    expect((await misuseOf(call)).message).toMatch(message);
  });

  it("the right shapes still go on (UNKNOWN here: the RPC is unreachable)", async () => {
    expect(await openFile(efs, fileRef)).toMatchObject({ status: "UNKNOWN" });
    expect(await openFile(efs, revisionOf(opened))).toMatchObject({ status: "UNKNOWN" });
    expect(await openFile(efs, { kind: "revision", recordId: REVISION })).toMatchObject({
      status: "UNKNOWN",
    });
    expect(await readBytes(efs, opened)).toMatchObject({ grade: "VERIFIED" }); // inline: no read at all
    expect(await readPath(efs, "a/b")).toMatchObject({ status: "UNKNOWN" });
    expect(await authorCount(efs, ["a"], SUBJECT)).toMatchObject({ status: "UNKNOWN" });
  });
});

describe("tagAt's thing: 32 bytes of hex, or a target as planTag takes it (dogfood G3)", () => {
  it.each([
    ["a FileRef", fileRef],
    ["a RevisionRef", { kind: "revision", recordId: REVISION, file: SUBJECT }],
    ["a FolderRef", { kind: "folder", directory: REVISION }],
    ["a topic", { kind: "topic", id: REVISION }],
    ["an address", { kind: "address", address: `0x${"61".repeat(20)}` }],
    ["hex", SUBJECT],
  ])("%s goes on to read (UNKNOWN here: the RPC is unreachable)", async (_name, thing) => {
    expect(await tagAt(efs, ["a"], thing as never)).toMatchObject({ status: "UNKNOWN" });
  });

  it.each([
    ["a short id", "0x12", /^a thing is 32 bytes of hex .* or a target as planTag takes it/],
    ["undefined", undefined, /^a thing is 32 bytes of hex/],
    [
      "an OpenResult",
      result,
      /^the thing is not a file, revision, folder, topic, record or address/,
    ],
    ["a FileRef without a subject", { kind: "file" }, /^the thing: a file's subject is 32 bytes/],
    [
      "an address that is not 20 bytes",
      { kind: "address", address: "0x12" },
      /a home is a 20-byte/,
    ],
  ])("%s is MISUSE before any read", async (_name, thing, message) => {
    expect((await misuseOf(() => tagAt(efs, ["a"], thing as never))).message).toMatch(message);
  });
});

describe("a link's suggested view is accepted or declined, never dropped (PM 2026-12-08)", () => {
  const ME = `0x${"0".repeat(24)}${"61".repeat(20)}` as PrincipalId;
  const suggested = suggestLens({ principals: [ME] });
  const ADDRESS = `0x${"61".repeat(20)}` as Hex;
  const homeLink = { kind: "home", address: ADDRESS, names: ["a.txt"], suggested } as const;
  const pathLink = { kind: "path", folder: REVISION, names: ["a.txt"], suggested } as const;

  it.each([
    ["a home link", homeLink],
    ["a path link", pathLink],
  ])(
    "openPath on %s with a suggestion and no choice is MISUSE naming both choices",
    async (_n, l) => {
      for (const o of [{}, { reader: ME }, { base: "default" as const }]) {
        const e = await misuseOf(() => openPath(efs, l as never, o as never));
        expect(e.message).toMatch(/acceptSuggestedLens\(link\.suggested\)/);
        expect(e.message).toMatch(/declineSuggested: true/);
      }
    },
  );

  it.each([
    ["accepted", { lens: acceptSuggestedLens(suggested) }],
    ["declined", { declineSuggested: true }],
    ["declined, with the reader", { declineSuggested: true, reader: ME }],
    ["the reader's own Lens", { lens: { principals: [ME] } }],
  ])("openPath with the suggestion %s goes on to read (UNKNOWN here)", async (_n, o) => {
    expect(await openPath(efs, homeLink as never, o as never)).toMatchObject({
      status: "UNKNOWN",
    });
  });

  it("a link with no suggestion needs no choice; declineSuggested is a boolean", async () => {
    const { suggested: _s, ...plain } = homeLink;
    expect(await openPath(efs, plain as never)).toMatchObject({ status: "UNKNOWN" });
    const e = await misuseOf(() =>
      openPath(efs, homeLink as never, { declineSuggested: "yes" } as never),
    );
    expect(e.message).toMatch(/declineSuggested is true or left out/);
  });

  it.each([
    ["listFolder", () => listFolder(efs, homeLink as never)],
    ["lookupEntry", () => lookupEntry(efs, { folder: homeLink as never, name: "a.txt" })],
    ["resolvePath", () => resolvePath(efs, { from: homeLink as never, segments: ["a.txt"] })],
    [
      "listFolder, a suggestion with no names",
      () => listFolder(efs, { kind: "home", address: ADDRESS, suggested } as never),
    ],
    [
      "listFolder, names without a suggestion",
      () => listFolder(efs, { kind: "home", address: ADDRESS, names: ["a"] } as never),
    ],
  ])(
    "%s: a link passed as a parent is MISUSE (its view and names would be dropped)",
    async (_n, call) => {
      expect((await misuseOf(call)).message).toMatch(/a link is not a parent/);
    },
  );

  it("openFile: a target carrying a link's suggestion is MISUSE", async () => {
    const e = await misuseOf(() =>
      openFile(efs, { kind: "file", subject: SUBJECT, suggested } as never),
    );
    expect(e.message).toMatch(/suggested view/);
    expect(await openFile(efs, { kind: "file", subject: SUBJECT })).toMatchObject({
      status: "UNKNOWN",
    });
  });
});

describe("fileNames and folderNames: no fixed count a call; scan up to the index's own uint16 (PM 2026-12-08)", () => {
  const many = Array.from({ length: 33 }, (_, i) => `0x${i.toString(16).padStart(64, "0")}` as Hex);
  it("33 files or folders, and a scan of 17, go on to read (UNKNOWN here)", async () => {
    expect(
      await fileNames(
        efs,
        many.map((file) => ({ file })),
        { scan: 17 },
      ),
    ).toMatchObject({
      status: "UNKNOWN",
    });
    expect(
      await folderNames(
        efs,
        many.map((f) => ({ folder: f as RecordId })),
        { scan: 65_535 },
      ),
    ).toMatchObject({ status: "UNKNOWN" });
  });
  it.each([0, 65_536, 1.5])("scan %s is MISUSE (the index reads a uint16 count)", async (scan) => {
    expect((await misuseOf(() => fileNames(efs, [{ file: SUBJECT }], { scan }))).message).toMatch(
      /scan is 1 to 65,535/,
    );
    expect(
      (await misuseOf(() => folderNames(efs, [{ folder: REVISION }], { scan }))).message,
    ).toMatch(/scan is 1 to 65,535/);
  });
});

describe("a ViewLens's address place has no words, or the read fails loudly (PM 2026-12-08)", () => {
  it("an address place with words is MISUSE at every place check, never read as the whole home", async () => {
    const address = `0x${"61".repeat(20)}`;
    const forged = {
      kind: "efs.viewLens",
      principals: [writer.principal],
      explicit: [writer.principal],
      added: [],
      place: { kind: "address", address, words: ["a"] },
    };
    const e = await misuseOf(() =>
      listFolder(efs, { kind: "home", address } as never, { lens: forged } as never),
    );
    expect(e.message).toMatch(/address place with words/);
  });
});

describe("lookup pages: a limit past the reader's own page is MISUSE, never clamped (PM 2026-12-08)", () => {
  it.each([65, 0, 1.5, -1])("limit %s is MISUSE naming 1 to 64", async (limit) => {
    expect((await misuseOf(() => tagsOf(efs, SUBJECT, { limit }))).message).toMatch(
      /limit is 1 to 64/,
    );
    expect((await misuseOf(() => wordPage(efs, "a", { limit }))).message).toMatch(
      /limit is 1 to 64/,
    );
  });
  it.each([1, 64, undefined])("limit %s goes on to read (UNKNOWN here)", async (limit) => {
    expect(await tagsOf(efs, SUBJECT, limit === undefined ? {} : { limit })).toMatchObject({
      status: "UNKNOWN",
    });
  });
});

describe("synonym walks: raisable defaults, no fixed upper bound (PM 2026-12-08)", () => {
  it("raised past the old 4 hops, 16 topics, 16 entries and 1,024 swaps, the reads go on (UNKNOWN here)", async () => {
    expect(
      await topicSynonyms(efs, ["a"], { maxHops: 9, maxTopics: 200, scan: 1000 }),
    ).toMatchObject({ status: "UNKNOWN" });
    expect(
      await topicItemsMerged(efs, ["a", "b"], {
        synonyms: { maxHops: 9, maxLists: 40, scan: 1000, swapWalk: 50_000 },
      }),
    ).toMatchObject({ status: "UNKNOWN" });
  });
  it.each([
    ["maxHops 0", { maxHops: 0 }, /maxHops is a whole number of at least 1/],
    ["maxTopics 1", { maxTopics: 1 }, /maxTopics is a whole number of at least 2/],
    ["scan 0", { scan: 0 }, /scan is 1 to 65,535/],
    ["maxHops 1.5", { maxHops: 1.5 }, /maxHops is a whole number/],
  ])("topicSynonyms: %s is MISUSE", async (_n, o, message) => {
    expect((await misuseOf(() => topicSynonyms(efs, ["a"], o as never))).message).toMatch(message);
  });
  it.each([
    ["maxHops 0", { maxHops: 0 }, /synonyms.maxHops is a whole number of at least 1/],
    ["maxLists 0", { maxLists: 0 }, /synonyms.maxLists is a whole number of at least 1/],
    ["swapWalk 0", { swapWalk: 0 }, /synonyms.swapWalk is a whole number of at least 1/],
    ["scan 65,536", { scan: 65_536 }, /scan is 1 to 65,535/],
  ])("topicItemsMerged: %s is MISUSE", async (_n, synonyms, message) => {
    expect(
      (await misuseOf(() => topicItemsMerged(efs, ["a", "b"], { synonyms } as never))).message,
    ).toMatch(message);
  });
});
