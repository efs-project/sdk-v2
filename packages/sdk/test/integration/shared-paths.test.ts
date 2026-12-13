// SPDX-License-Identifier: MIT
// Shared paths on a real chain (contracts 382ca33, the shared-paths release): a registered topic is a place for named
// entries. `/sp-cars/sp-tesla/readme.txt` is the FOLDER binding (the id of /sp-cars/sp-tesla, keccak("readme.txt")) → the
// file, admitted when the topic was registered STRICTLY BEFORE the bind, an earlier action of the same publication
// included. So every folder planner takes a path where it takes a folder or a home, and registers each missing word
// page and path record first, root first, in the same publication. Nobody owns a path: anyone may enter a name there
// and the Lens decides whose entries show. A path's sub-paths are not rows of its listing (topicChildren lists them).
// Two accounts of anvil's public development mnemonic (indexes 160 and 161, used by no other test file), funded here.
import { readFileSync } from "node:fs";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { createWriter, memoryJournal } from "../../src/actions/index.ts";
import { createEfs, EVERYONE } from "../../src/client.ts";
import type { Address, Hex, PrincipalId, RecordId } from "../../src/core/hex.ts";
import {
  planCreateFile,
  planCreateFolder,
  planLinkEntries,
  planMoveEntries,
  planRemoveEntries,
} from "../../src/files/entries.ts";
import { listFolder, lookupEntry, type PathRef, resolvePath } from "../../src/files/folders.ts";
import {
  folderNames,
  listRemoved,
  openPlaceLink,
  type RootRef,
  readPath,
} from "../../src/files/index.ts";
import { ACTION, PURPOSES } from "../../src/generated/constants.ts";
import { parseLink } from "../../src/names/links.ts";
import { keyPrincipal } from "../../src/protocol/keys.ts";
import { placesUp } from "../../src/tags/config.ts";
import { fileNames, planNewFolder, subFolders } from "../../src/tags/index.ts";
import { topicChildren } from "../../src/tags/read.ts";
import { pathId, topicTypesOf } from "../../src/tags/topics.ts";
import { planLoneHide } from "../../src/testing/index.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8")) as { ledger: Address };
const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
const MNEMONIC = "test test test test test test test test test test test junk"; // anvil's public dev mnemonic
const alice = mnemonicToAccount(MNEMONIC, { addressIndex: 160 });
const bob = mnemonicToAccount(MNEMONIC, { addressIndex: 161 });
const text = (s: string) => new TextEncoder().encode(s);
const journal = memoryJournal();
const writerFor = (account: typeof alice) =>
  createWriter(efs, { authorizer: { kind: "local", profile: "direct", account }, journal });
const rpc = async (method: string, params: unknown[]) => {
  const r = await fetch(fixture.rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return ((await r.json()) as { result: unknown }).result;
};
const path = (...words: string[]): PathRef => ({ kind: "path", words });
const t = topicTypesOf(efs.deployment);
const idOf = (...words: string[]) => pathId(t, words).toLowerCase() as Hex;

let wa: Awaited<ReturnType<typeof writerFor>>;
let wb: Awaited<ReturnType<typeof writerFor>>;
let A: PrincipalId;
let B: PrincipalId;
let both: { principals: PrincipalId[] };

type Planned = { status: string; parts?: { actions: { kind: number; typeId: Hex }[] }[] };
const run = async (writer: typeof wa, planned: Promise<unknown>) => {
  const p = (await planned) as Planned & { review?: Record<string, unknown> };
  if (p.status !== "PLANNED")
    throw new Error(
      `not planned: ${JSON.stringify(p, (_k, v) => (typeof v === "bigint" ? `${v}` : v))}`,
    );
  expect((await writer.runSequence(p.parts as never)).state).toBe("COMPLETE");
  return p;
};
/** The Type ids a plan publishes, in order. */
const published = (p: Planned) =>
  (p.parts ?? []).flatMap((x) =>
    x.actions.filter((a) => a.kind === ACTION.PUBLISH).map((a) => a.typeId.toLowerCase()),
  );

beforeAll(async () => {
  for (const a of [alice, bob]) await rpc("anvil_setBalance", [a.address, "0x56bc75e2d63100000"]); // 100 ETH
  wa = await writerFor(alice);
  wb = await writerFor(bob);
  A = keyPrincipal(alice.address);
  B = keyPrincipal(bob.address);
  both = { principals: [A, B] };
});

describe("the shared root", () => {
  const folder: RootRef = { kind: "root" };
  const name = "efs";
  const directory = {
    kind: "folder" as const,
    directory: efs.deployment.root.directoryRecordId as RecordId,
  };
  const link = (s: string) => {
    const parsed = parseLink(s, { paths: true });
    if (parsed.status !== "OK" || parsed.target.kind !== "place") throw new Error(s);
    return parsed.target;
  };

  it("keeps the seeded Directory reachable but out of top-level shared links", async () => {
    await run(
      wa,
      planCreateFile(efs, wa, { folder: directory, name, content: text("seed"), lens: both }),
    );
    expect(await readPath(efs, name, { lens: both })).toMatchObject({
      status: "VERIFIED",
      bytes: text("seed"),
    });
    expect(await openPlaceLink(efs, link(name), { lens: both })).toMatchObject({
      status: "PLACE",
      place: path(name),
    });
    expect(await listFolder(efs, folder, { lens: both })).toMatchObject({
      status: "PRESENT",
      folder,
      rows: [],
      coverage: { state: "COMPLETE" },
    });
  });

  it("binds at the native subject and keeps a same-spelled child independent across two Lens orders and a release", async () => {
    const a = await planCreateFile(efs, wa, { folder, name, content: text("Alice"), lens: both });
    if (a.status !== "PLANNED") throw new Error(a.status);
    expect(a.review).toMatchObject({ folder, parts: 1, prompts: { sequential: 1 } });
    expect(a.review.gas.perPart[0]).toBeGreaterThan(0);
    const part = a.parts[0];
    if (!part) throw new Error("no part");
    expect(part.actions.find((x) => x.purpose === PURPOSES.folder)).toMatchObject({
      kind: ACTION.BIND,
      subject: "0x81e7cd723585d98f97fc0d866b6437b847896328a8301d77fac943899a0a96e4",
      target: a.review.file.subject,
    });
    expect(part.actions.filter((x) => x.typeId === t.path || x.typeId === t.word)).toEqual([]);
    const pl = await wa.planActions(part);
    if (pl.status !== "PLANNED") throw new Error(pl.status);
    const r = await wa.run(pl.plan);
    expect(r.reconcile?.outcome).toBe("COMMITTED");
    if (r.send.status !== "SUBMITTED") throw new Error(r.send.status);
    const receipt = (await rpc("eth_getTransactionReceipt", [r.send.txHash])) as {
      status: string;
      gasUsed: Hex;
    };
    expect(receipt.status).toBe("0x1");
    expect(BigInt(receipt.gasUsed)).toBeGreaterThan(0n);
    console.log(
      `[shared root, local fixture] model ${a.review.gas.perPart[0]}, receipt ${BigInt(receipt.gasUsed)} gas (${r.send.txHash})`,
    );
    await run(wa, planNewFolder(efs, wa, { path: [name] }));
    const b = await run(
      wb,
      planCreateFile(efs, wb, { folder, name, content: text("Bob"), lens: both }),
    );
    expect(b.review).toMatchObject({ folder, shownInstead: { author: A } });
    const fresh = createEfs({ rpcs: [fixture.rpcUrl], deployment });
    const ba = { principals: [B, A] };
    expect(await listFolder(fresh, folder, { lens: both })).toMatchObject({
      status: "PRESENT",
      rows: [{ name, author: A, kind: "file" }],
    });
    expect(await lookupEntry(fresh, { folder, name }, { lens: ba })).toMatchObject({
      status: "PRESENT",
      selected: { author: B },
    });
    expect(await openPlaceLink(fresh, link(name), { lens: ba })).toMatchObject({
      status: "ENTRY",
      entry: { selected: { author: B } },
    });
    expect(await readPath(fresh, name, { from: folder, lens: both })).toMatchObject({
      status: "VERIFIED",
      bytes: text("Alice"),
    });
    expect(await openPlaceLink(fresh, link("efs/"), { lens: ba })).toMatchObject({
      status: "PLACE",
      place: path(name),
    });
    expect(
      await fileNames(fresh, [{ file: a.review.file.subject, tagger: A }], { lens: both }),
    ).toMatchObject({
      status: "PRESENT",
      rows: [{ name: { folder, text: name, why: "creator" } }],
    });
    await run(wb, planRemoveEntries(efs, wb, { entries: [{ folder, name }], lens: ba }));
    expect(await listRemoved(fresh, { folder, author: B })).toMatchObject({
      status: "PRESENT",
      folder,
      rows: [{ name, state: "RELEASED" }],
    });
    expect(await lookupEntry(fresh, { folder, name }, { lens: ba })).toMatchObject({
      status: "PRESENT",
      selected: { author: A },
    });
    expect(await subFolders(fresh, folder, { lens: ba })).toMatchObject({
      status: "PRESENT",
      rows: [{ word: name, author: A }],
    });
    expect(await lookupEntry(fresh, { folder, name }, { lens: [EVERYONE] })).toMatchObject({
      status: "PRESENT",
      fromEveryone: true,
    });
  });

  it("returns root breadcrumbs without claiming a reader owns it", async () => {
    const d = await planCreateFolder(efs, wa, { folder, name: "sp-crumb", lens: both });
    if (d.status !== "PLANNED") throw new Error(d.status);
    expect((await wa.runSequence(d.parts)).state).toBe("COMPLETE");
    expect(
      await folderNames(efs, [{ folder: d.review.created.directory, reader: A }], { lens: both }),
    ).toMatchObject({
      status: "PRESENT",
      rows: [{ name: { parent: folder, text: "sp-crumb", why: "creator" } }],
    });
  });
});

describe("a shared path as a place for named entries", () => {
  it("an unregistered path lists as ABSENT_PROVEN, never as an empty folder", async () => {
    const page = await listFolder(efs, path("sp-nowhere"), { lens: both });
    expect(page.status).toBe("ABSENT_PROVEN");
    expect((page as { reason: { message?: string } }).reason).toMatchObject({
      code: "NOT_YET_DECIDABLE",
    });
  });

  it("a file at a new path registers each word page and path record first, in one publication", async () => {
    const p = await run(
      wa,
      planCreateFile(efs, wa, {
        folder: path("sp-cars", "sp-tesla"),
        name: "readme.txt",
        content: text("a shared readme\n"),
        lens: both,
      }),
    );
    const types = published(p);
    // Both word pages, then the path record, before anything else.
    expect(types.slice(0, 3)).toEqual([t.word, t.word, t.path]);
    expect(p.parts).toHaveLength(1);
    const page = await listFolder(efs, path("sp-cars", "sp-tesla"), { lens: both });
    if (page.status !== "PRESENT") throw new Error(page.status);
    expect(page.folder).toEqual({ kind: "path", words: ["sp-cars", "sp-tesla"] });
    expect(page.rows.map((r) => [r.name, r.kind, r.author])).toEqual([["readme.txt", "file", A]]);
  });

  it("a second author at the same path registers nothing, and the Lens decides whose entry shows", async () => {
    const p = await run(
      wb,
      planCreateFile(efs, wb, {
        folder: path("sp-cars", "sp-tesla"),
        name: "readme.txt",
        content: text("bob's readme\n"),
        lens: both,
      }),
    );
    expect(published(p).filter((x) => x === t.word || x === t.path)).toEqual([]);
    const ab = await lookupEntry(
      efs,
      { folder: path("sp-cars", "sp-tesla"), name: "readme.txt" },
      { lens: both },
    );
    const ba = await lookupEntry(
      efs,
      { folder: path("sp-cars", "sp-tesla"), name: "readme.txt" },
      { lens: { principals: [B, A] } },
    );
    expect(ab).toMatchObject({ status: "PRESENT", selected: { author: A } });
    expect(ba).toMatchObject({ status: "PRESENT", selected: { author: B } });
  });

  it("a deeper path registers only what is missing, and is a child topic, not a row of its parent", async () => {
    const p = await run(
      wb,
      planCreateFolder(efs, wb, {
        folder: path("sp-cars", "sp-tesla", "sp-model-s"),
        name: "photos",
      }),
    );
    // sp-cars and sp-tesla exist; sp-model-s's word page and path record are new.
    expect(published(p).slice(0, 2)).toEqual([t.word, t.path]);
    const parent = await listFolder(efs, path("sp-cars", "sp-tesla"), { lens: both });
    if (parent.status !== "PRESENT") throw new Error(parent.status);
    expect(parent.rows.map((r) => r.name)).toEqual(["readme.txt"]);
    const kids = await topicChildren(efs, { kind: "topic", id: idOf("sp-cars", "sp-tesla") });
    if (kids.status !== "PRESENT") throw new Error(kids.status);
    expect(kids.rows).toEqual([
      expect.objectContaining({
        topic: idOf("sp-cars", "sp-tesla", "sp-model-s"),
        word: "sp-model-s",
      }),
    ]);
    // A path walks from a shared path through a folder.
    const walked = await resolvePath(
      efs,
      { from: path("sp-cars", "sp-tesla", "sp-model-s"), segments: ["photos"] },
      { lens: both },
    );
    expect(walked).toMatchObject({ status: "PRESENT", target: { kind: "folder", owner: B } });
  });

  it("a move and a link into a new path each register it once, in the entry's own publication", async () => {
    const made = await run(
      wa,
      planCreateFile(efs, wa, {
        folder: path("sp-cars", "sp-tesla"),
        name: "notes.txt",
        content: text("notes\n"),
        lens: both,
      }),
    );
    const file = (made.review as { file: { subject: Hex } }).file;
    const linked = await run(
      wa,
      planLinkEntries(efs, wa, {
        entries: [
          {
            folder: path("sp-boats", "sp-sail"),
            name: "notes.txt",
            target: { kind: "file", ...file },
          },
          {
            folder: path("sp-boats", "sp-sail"),
            name: "again.txt",
            target: { kind: "file", ...file },
          },
        ],
        lens: both,
      }),
    );
    expect(published(linked).filter((x) => x === t.word || x === t.path)).toEqual([
      t.word,
      t.word,
      t.path,
    ]);
    const moved = await run(
      wa,
      planMoveEntries(efs, wa, {
        moves: [
          {
            from: { folder: path("sp-cars", "sp-tesla"), name: "notes.txt" },
            to: { folder: path("sp-planes") },
          },
        ],
        lens: both,
      }),
    );
    expect(published(moved).filter((x) => x === t.word || x === t.path)).toEqual([t.word]);
    const planes = await listFolder(efs, path("sp-planes"), { lens: both });
    if (planes.status !== "PRESENT") throw new Error(planes.status);
    expect(planes.rows.map((r) => r.name)).toEqual(["notes.txt"]);
    const sail = await listFolder(efs, path("sp-boats", "sp-sail"), { lens: both });
    if (sail.status !== "PRESENT") throw new Error(sail.status);
    expect(sail.rows.map((r) => r.name).sort()).toEqual(["again.txt", "notes.txt"]);
  });

  it("a folder moves into a new path with `via` starting at the path itself", async () => {
    const made = await run(
      wa,
      planCreateFolder(efs, wa, { folder: path("sp-cars", "sp-tesla"), name: "drafts" }),
    );
    const moved = await run(
      wa,
      planMoveEntries(efs, wa, {
        moves: [
          {
            from: { folder: path("sp-cars", "sp-tesla"), name: "drafts" },
            to: { folder: path("sp-trucks"), via: { from: path("sp-trucks"), segments: [] } },
          },
        ],
        lens: both,
      }),
    );
    expect(published(moved).filter((x) => x === t.word || x === t.path)).toEqual([t.word]);
    const dir = (made.review as { created: { directory: Hex } }).created.directory;
    const walked = await resolvePath(
      efs,
      { from: path("sp-trucks"), segments: ["drafts"] },
      { lens: both },
    );
    expect(walked).toMatchObject({
      status: "PRESENT",
      target: { kind: "folder", directory: dir, owner: A },
    });
  });

  it("a first hide at a new path registers it too (the validator judges a first mask's parent)", async () => {
    const p = await run(
      wb,
      planLoneHide(efs, wb, { folder: path("sp-hidden"), name: "nothing.txt", lens: both }),
    );
    expect(published(p).filter((x) => x === t.word || x === t.path)).toEqual([t.word]);
  });

  it("a path has no depth cap, as on the chain: a 40-word path registers, binds and reads back", async () => {
    // A read must never refuse a path the chain accepts (another writer's deep entry would confirm and be unreadable),
    // and the registration of a deep path may take earlier parts of its own, always before the entry.
    const deep = Array.from({ length: 40 }, (_, i) => `sp-deep-${i}`);
    const p = await run(
      wa,
      planCreateFile(efs, wa, {
        folder: path(...deep),
        name: "bottom.txt",
        content: text("deep\n"),
      }),
    );
    const types = published(p).filter((x) => x === t.word || x === t.path);
    expect(types.filter((x) => x === t.word)).toHaveLength(40);
    expect(types.filter((x) => x === t.path)).toHaveLength(39);
    const page = await listFolder(efs, path(...deep), { lens: both });
    if (page.status !== "PRESENT") throw new Error(page.status);
    expect(page.rows.map((r) => [r.name, r.author])).toEqual([["bottom.txt", A]]);
    // The settings walk reads every level of it too (one place per word, nearest first).
    expect(placesUp({ kind: "path", words: deep })).toHaveLength(40);
  });

  it("a path is checked before anything is read: one or more topic words", async () => {
    await expect(listFolder(efs, path(), { lens: both })).rejects.toMatchObject({
      code: "MISUSE",
    });
    // Checked by the parent rule itself, with the word's index (not only by the topic id's own grammar check).
    await expect(
      listFolder(efs, path("sp-ok", "Not A Word"), { lens: both }),
    ).rejects.toMatchObject({ code: "MISUSE", details: { segment: 1 } });
  });
});
