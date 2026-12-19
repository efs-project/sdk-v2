// SPDX-License-Identifier: MIT
// Shared paths on a real chain (contracts 382ca33, the shared-paths release): a registered topic is a place for named
// entries. `/sp-cars/sp-tesla/readme.txt` is the FOLDER binding (the id of /sp-cars/sp-tesla, keccak("readme.txt")) → the
// file, admitted when the topic was registered STRICTLY BEFORE the bind, an earlier action of the same publication
// included. So every folder planner takes a path where it takes a folder or a home, and registers each missing word
// page and path record root first, possibly in earlier publications. Nobody owns a path: anyone may enter a name
// there and the Lens decides whose entries show. Visible sub-paths come from subFolders, not the placement listing.
// Anvil's public development mnemonic (indexes 160, 161, 164 and 165, used by no other test file).
import { readFileSync } from "node:fs";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { createWriter, memoryJournal } from "../../src/actions/index.ts";
import { partsHashOf, resplit, type SequencePartInput } from "../../src/actions/sequence.ts";
import { createEfs, EVERYONE } from "../../src/client.ts";
import type { Address, Hex, PrincipalId, RecordId } from "../../src/core/hex.ts";
import {
  planCreateFile,
  planCreateFolder,
  planLinkEntries,
  planMoveEntries,
  planRemoveEntries,
  planRestoreEntries,
  planUnhideEntries,
} from "../../src/files/entries.ts";
import { listFolder, lookupEntry, type PathRef, resolvePath } from "../../src/files/folders.ts";
import {
  folderNames,
  listRemoved,
  openPlaceLink,
  type RootRef,
  readPath,
} from "../../src/files/index.ts";
import { ledgerReadsAbi, ledgerViewsAbi } from "../../src/generated/abis.ts";
import { ACTION, PURPOSES } from "../../src/generated/constants.ts";
import { parseLink } from "../../src/names/links.ts";
import { keyPrincipal, positionKey } from "../../src/protocol/keys.ts";
import { placesUp } from "../../src/tags/config.ts";
import {
  fileNames,
  planNewFolder,
  planTag,
  planTextTag,
  subFolders,
  topicItems,
} from "../../src/tags/index.ts";
import { markAction, notThisAction, planFolderMark, unmarkAction } from "../../src/tags/marks.ts";
import { topicChildren } from "../../src/tags/read.ts";
import { ROOT_PLACE } from "../../src/tags/subfolders.ts";
import { pathId, topicTypesOf } from "../../src/tags/topics.ts";
import { planLoneHide } from "../../src/testing/index.ts";
import { planner } from "../planner-writer.ts";
import { lyingEfs } from "./lying.ts";
import { tamperedCalls } from "./tamper.ts";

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

type Planned = {
  status: string;
  parts?: readonly { actions: readonly { kind: number; typeId: Hex }[] }[];
};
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

async function checkFileName(file: Hex, name: string, parent: PathRef) {
  const r = await fileNames(efs, [{ file, tagger: A }], { lens: both });
  const choice = r.status === "PRESENT" && r.rows[0]?.name;
  if (!choice) throw new Error(r.status);
  expect(choice).toEqual({ text: name, folder: parent, author: A, why: "creator" });
  expect(
    await lookupEntry(efs, { folder: choice.folder, name: choice.text }, { lens: both }),
  ).toMatchObject({
    status: "PRESENT",
    selected: { target: { kind: "file", subject: file } },
  });
}

async function checkFolderName(
  folder: RecordId,
  name: string,
  parent: PathRef,
  reader: PrincipalId,
) {
  const r = await folderNames(efs, [{ folder, reader }], { lens: both });
  const choice = r.status === "PRESENT" && r.rows[0]?.name;
  if (!choice) throw new Error(r.status);
  expect(choice).toEqual({ text: name, parent, author: reader, why: "creator" });
  expect(
    await lookupEntry(efs, { folder: choice.parent, name: choice.text }, { lens: both }),
  ).toMatchObject({
    status: "PRESENT",
    selected: { target: { kind: "folder", directory: folder } },
  });
}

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
  it("does not infer home ownership when the address now holds contract code", async () => {
    const folder = { kind: "home" as const, address: alice.address.toLowerCase() as Address };
    const d = await planCreateFolder(efs, wa, { folder, name: "sp-home-crumb", lens: both });
    if (d.status !== "PLANNED") throw new Error(d.status);
    expect((await wa.runSequence(d.parts)).state).toBe("COMPLETE");
    const inputs = [{ folder: d.review.created.directory, reader: A }];
    expect(await folderNames(efs, inputs, { lens: both })).toMatchObject({
      status: "PRESENT",
      rows: [{ name: { parent: folder, why: "reader" } }],
    });
    // Change just the code probe to report a one-byte contract (STOP).
    const changed = createEfs({
      rpcs: [fixture.rpcUrl],
      deployment,
      fetch: tamperedCalls((data) =>
        data.startsWith(`0x73${folder.address.slice(2)}`)
          ? `0x${"0".repeat(127)}1${"0".repeat(64)}`
          : null,
      ),
    });
    expect(await folderNames(changed, inputs, { lens: both })).toMatchObject({
      status: "PRESENT",
      rows: [{ name: { parent: folder, why: "creator" } }],
    });
  });

  it("discovers a save and a hardlink from root for A and B+A but not C", async () => {
    // Fresh author: no seeded marks, in particular no pin at /efs from the root tests.
    const account = mnemonicToAccount(MNEMONIC, { addressIndex: 164 });
    await rpc("anvil_setBalance", [account.address, "0x56bc75e2d63100000"]);
    const writer = await writerFor(account);
    const author = writer.principal;
    const visitor = keyPrincipal(mnemonicToAccount(MNEMONIC, { addressIndex: 165 }).address);
    const lens = { principals: [author] };
    const name = "first.txt";
    const folder = path("efs", "notes");
    const gas: bigint[] = [];
    const send = async (parts: SequencePartInput[]) => {
      const result = await writer.runSequence(parts);
      expect(result).toMatchObject({ state: "COMPLETE", committed: 1 });
      const id = (await journal.getSequence(result.sequenceId))?.parts[0]?.planId;
      const tx = id && (await journal.get(id))?.txHash;
      if (!tx) throw new Error("no transaction hash");
      const receipt = (await rpc("eth_getTransactionReceipt", [tx])) as { gasUsed: Hex };
      gas.push(BigInt(receipt.gasUsed));
    };
    const saved = await planCreateFile(efs, writer, { folder, name, content: text("first"), lens });
    if (saved.status !== "PLANNED") throw new Error(saved.status);
    await send(saved.parts);
    const target = saved.review.file;
    const linked = await planLinkEntries(efs, writer, {
      entries: [{ folder: path("ethereum", "notes"), name, target }],
      lens,
    });
    if (linked.status !== "PLANNED") throw new Error(linked.status);
    await send(linked.parts);
    // The older entry's topic is not owned. Its ancestors cannot affect the winning name.
    const unavailable = lyingEfs(
      fixture.rpcUrl,
      deployment,
      ledgerReadsAbi,
      "record",
      ([, ...rest]) => [3, ...rest],
      (data) => data.endsWith(idOf("efs").slice(2)),
    );
    expect(
      await fileNames(unavailable, [{ file: target.subject, tagger: author }], { lens }),
    ).toMatchObject({
      status: "PRESENT",
      rows: [{ name: { folder: path("ethereum", "notes"), why: "creator" } }],
    });
    for (const top of ["efs", "ethereum"]) {
      const walk = [];
      for (const principals of [[author], [B, author], [visitor]]) {
        const o = { lens: { principals } };
        const entry = await lookupEntry(efs, { folder: path(top, "notes"), name }, o);
        if (principals.includes(author))
          expect(entry).toMatchObject({ status: "PRESENT", selected: { author, target } });
        else expect(entry.status).toBe("ABSENT_PROVEN");
        const root = await subFolders(efs, { kind: "root" }, o);
        const children = await subFolders(efs, [top], o);
        if (root.status !== "PRESENT" || children.status !== "PRESENT")
          throw new Error(`${root.status} / ${children.status}`);
        walk.push([
          root.rows.some((r) => r.word === top && r.author === author),
          children.rows.some((r) => r.word === "notes" && r.author === author),
        ]);
      }
      expect.soft(walk, top).toEqual([
        [true, true],
        [true, true],
        [false, false],
      ]);
    }
    const repeat = await planCreateFile(efs, writer, {
      folder,
      name: "other.txt",
      content: text("other"),
      lens,
    });
    if (repeat.status !== "PLANNED") throw new Error(repeat.status);
    await send(repeat.parts);
    for (const p of [saved, linked, repeat]) {
      const count = p === repeat ? 0 : 2;
      expect(p.review.marks).toHaveLength(count);
      expect(p.review.prompts.sequential).toBe(1);
      expect(
        p.parts.flatMap((x) => x.effects).filter((x) => x.code === "folders.mark"),
      ).toHaveLength(count);
      expect(
        p.parts.flatMap((x) => x.actions).filter((x) => x.purpose === PURPOSES.childMark),
      ).toHaveLength(count);
    }
    expect(saved.review.gas.perPart[0]).toBeGreaterThan(repeat.review.gas.perPart[0] as number);
    console.log(
      "[shared paths, model and fixture receipt gas: save, link, repeat]",
      [saved, linked, repeat].map((p) => p.review.gas.perPart),
      gas,
    );
  });

  async function changeFirstMark(root: Hex, choice: string) {
    const other = await createWriter(efs, {
      authorizer: { kind: "local", profile: "direct", account: alice },
      journal: memoryJournal(),
    });
    const change = await other.planActions({
      actions: [(choice === "hide" ? notThisAction : unmarkAction)(ROOT_PLACE, root, 1n)],
      bodies: ["0x"],
      effects: [],
    });
    if (change.status !== "PLANNED") throw new Error(change.status);
    expect((await other.run(change.plan)).reconcile?.outcome).toBe("COMMITTED");
  }

  async function checkDiscovery(top: string, name: string, target: object) {
    const visitor = keyPrincipal(mnemonicToAccount(MNEMONIC, { addressIndex: 165 }).address);
    for (const principals of [[A], [B, A], [visitor]]) {
      const o = { lens: { principals } };
      const root = await subFolders(efs, [], o);
      const children = await subFolders(efs, [top], o);
      if (root.status !== "PRESENT" || children.status !== "PRESENT")
        throw new Error(`${root.status} / ${children.status}`);
      const entry = await lookupEntry(efs, { folder: path(top, "nested"), name }, o);
      const visible = principals.includes(A);
      expect.soft(root.rows.some((r) => r.word === top && r.author === A)).toBe(visible);
      expect.soft(children.rows.some((r) => r.word === "nested" && r.author === A)).toBe(visible);
      if (visible)
        expect(entry).toMatchObject({ status: "PRESENT", selected: { author: A, target } });
      else expect(entry.status).toBe("ABSENT_PROVEN");
    }
  }

  it("discovers a move and rename from root without repairing the source", async () => {
    const from = { folder: path("sp-left-behind"), name: "moved" };
    const saved = await planCreateFile(efs, wa, { ...from, content: text("move") });
    if (saved.status !== "PLANNED") throw new Error(saved.status);
    expect((await wa.runSequence(saved.parts)).state).toBe("COMPLETE");
    await changeFirstMark(idOf(...from.folder.words), "release");
    const top = "sp-moved";
    const folder = path(top, "nested");
    const moved = await run(wa, planMoveEntries(efs, wa, { moves: [{ from, to: { folder } }] }));
    await checkDiscovery(top, from.name, saved.review.file);
    expect(moved.review).toMatchObject({
      marks: [{ child: { words: [top] } }, { child: { words: folder.words } }],
    });
    await changeFirstMark(idOf(top), "release");
    const renamed = await run(
      wa,
      planMoveEntries(efs, wa, {
        moves: [{ from: { folder, name: from.name }, to: { name: "renamed" } }],
      }),
    );
    expect(renamed.review).toMatchObject({ marks: [{ child: { words: [top] }, first: false }] });
    await checkDiscovery(top, "renamed", saved.review.file);
  });

  it("discovers a restored entry above an already-marked level after releasing its ancestor", async () => {
    const top = "sp-restored";
    const entry = { folder: path(top, "nested"), name: "back" };
    const saved = await planCreateFile(efs, wa, { ...entry, content: text("restore") });
    if (saved.status !== "PLANNED") throw new Error(saved.status);
    expect((await wa.runSequence(saved.parts)).state).toBe("COMPLETE");
    await run(wa, planRemoveEntries(efs, wa, { entries: [entry] }));
    await changeFirstMark(idOf(top), "release");
    const restored = await run(wa, planRestoreEntries(efs, wa, { entries: [entry] }));
    await checkDiscovery(top, entry.name, saved.review.file);
    expect(restored.review).toMatchObject({
      marks: [{ child: { words: [top] }, first: false, after: 0 }],
    });
  });

  it("discovers the placement of an owned Directory but never marks the Directory", async () => {
    const top = "sp-owned";
    const name = "owned";
    const p = await planCreateFolder(efs, wa, { folder: path(top, "nested"), name });
    if (p.status !== "PLANNED") throw new Error(p.status);
    expect((await wa.runSequence(p.parts)).state).toBe("COMPLETE");
    await checkDiscovery(top, name, p.review.created);
    expect(p.review).toMatchObject({
      marks: [{ child: { words: [top] } }, { child: { words: [top, "nested"] } }],
    });
    for (const folder of [
      p.review.created,
      { kind: "root" as const },
      { kind: "home" as const, address: alice.address },
    ]) {
      const child = await planCreateFolder(efs, wa, { folder, name: "inside" });
      expect(child).toMatchObject({ status: "PLANNED", review: { marks: [], hiddenAbove: [] } });
    }
  });

  it("keeps an explicit pin and hide when creating and restoring an owned Directory", async () => {
    const top = "sp-dir-pin";
    const folder = path(top, "hidden");
    const name = "private";
    await run(wa, planNewFolder(efs, wa, { path: [top] }));
    await run(wa, planFolderMark(efs, wa, { path: folder.words, act: "notThis" }));
    const made = await run(wa, planCreateFolder(efs, wa, { folder, name }));
    const entry = { folder, name, via: { from: folder, segments: [] } };
    await run(wa, planRemoveEntries(efs, wa, { entries: [entry] }));
    const restored = await run(wa, planRestoreEntries(efs, wa, { entries: [entry] }));
    for (const p of [made, restored])
      expect(p.review).toMatchObject({ marks: [], hiddenAbove: [{ words: folder.words }] });
    const roots = await subFolders(efs, [], { lens: both });
    if (roots.status !== "PRESENT") throw new Error(roots.status);
    expect(roots.rows.find((r) => r.word === top)).toMatchObject({ pinned: true });
    expect(await subFolders(efs, [top], { lens: both })).toMatchObject({
      status: "PRESENT",
      rows: [],
    });
  });

  it("preserves pin bits and hides, restores a released level, and discloses unguarded reliance", async () => {
    const words = ["sp-pin", "sp-rel", "sp-no"];
    const folder = path(...words);
    await run(wa, planNewFolder(efs, wa, { path: ["sp-pin", "sp-rel"] }));
    await run(wa, planFolderMark(efs, wa, { path: ["sp-pin", "sp-rel"], act: "unmark" }));
    await run(wa, planFolderMark(efs, wa, { path: words, act: "notThis" }));
    const bits = await wa.planActions({
      actions: [markAction(ROOT_PLACE, idOf("sp-pin"), 1n, 3)],
      bodies: ["0x"],
      effects: [],
    });
    if (bits.status !== "PLANNED") throw new Error(bits.status);
    expect((await wa.run(bits.plan)).reconcile?.outcome).toBe("COMMITTED");
    const input = { folder, name: "hidden.txt", content: text("direct"), lens: both };
    const bare = await planCreateFile(efs, planner({ principal: A, guard: "never" }), input);
    expect(bare).toMatchObject({
      status: "PLANNED",
      review: {
        hiddenAbove: [{ words }],
        unguarded: [{ words: ["sp-pin"] }, { words }],
      },
    });
    const p = await planCreateFile(efs, wa, input);
    if (p.status !== "PLANNED") throw new Error(p.status);
    // The validator rejects a mismatched target today. A guardless plan on that anomalous
    // head still repairs the child at its own revision without clearing the prior number.
    const malformed = lyingEfs(fixture.rpcUrl, deployment, ledgerViewsAbi, "heads", (out) => {
      const heads = out[0] as Record<string, unknown>[];
      return [
        heads.map((h) => (h["target"] === idOf("sp-pin") ? { ...h, target: idOf("sp-rel") } : h)),
        ...out.slice(1),
      ];
    });
    expect(
      await planCreateFile(malformed, planner({ principal: A, guard: "never" }), input),
    ).toMatchObject({
      status: "PLANNED",
      review: { marks: [{ before: 3, after: 3, first: false }, { after: 0 }] },
    });
    expect(await planCreateFile(malformed, wa, input)).toMatchObject({ status: "UNKNOWN" });
    expect(p.review).toMatchObject({
      marks: [{ child: { words: ["sp-pin", "sp-rel"] }, before: null, after: 0, first: false }],
      hiddenAbove: [{ words }],
      unguarded: [],
    });
    expect(
      p.parts.flatMap((x) => x.actions).filter((x) => x.purpose === PURPOSES.childMark),
    ).toMatchObject([{ expectedRevision: 2n }]);
    expect((await wa.runSequence(p.parts)).state).toBe("COMPLETE");
    expect(await lookupEntry(efs, input, { lens: both })).toMatchObject({
      status: "PRESENT",
      selected: { target: p.review.file },
    });
    expect(await subFolders(efs, words.slice(0, 2), { lens: both })).toMatchObject({
      status: "PRESENT",
      rows: [],
    });
    const roots = await subFolders(efs, [], { lens: both });
    if (roots.status !== "PRESENT") throw new Error(roots.status);
    expect(roots.rows.find((r) => r.word === "sp-pin")).toMatchObject({ pinned: true, number: 3 });
  });

  it("refuses an unrecognized writer mark head even without read-set guards", async () => {
    const liar = lyingEfs(fixture.rpcUrl, deployment, ledgerViewsAbi, "heads", (out) => {
      const heads = out[0] as Record<string, unknown>[];
      return [
        heads.map((h, i) => (i === 1 ? { ...h, state: 4, revision: 1n } : h)),
        ...out.slice(1),
      ];
    });
    expect(
      await planCreateFile(liar, planner({ principal: A, guard: "never" }), {
        folder: path("sp-unknown"),
        name: "test",
        content: text("x"),
        lens: both,
      }),
    ).toMatchObject({ status: "UNKNOWN" });
  });

  it("never repairs a pinned child on an impossible kind with its genuine snapshot", async () => {
    const top = "sp-pin-kind";
    const words = [top, "leaf"];
    await run(wa, planNewFolder(efs, wa, { path: [top] }));
    const wrong = (fn: "heads" | "headsAt") =>
      lyingEfs(fixture.rpcUrl, deployment, ledgerViewsAbi, fn, (out) => {
        const index = fn === "heads" ? 0 : 3;
        const rows = out[index] as Record<string, unknown>[];
        // Neither targetKind nor strength is hashed by headSnapshots.
        out[index] = rows.map((h) =>
          h["target"] === idOf(top) ? { ...h, targetKind: 2, strength: 0 } : h,
        );
        return out;
      });
    const liar = wrong("heads");
    const plans = await Promise.all([
      planCreateFile(liar, wa, { folder: path(...words), name: "note", content: text("note") }),
      planTag(liar, wa, { topic: words, targets: [{ kind: "address", address: bob.address }] }),
      planTextTag(liar, wa, { topic: words, text: "test" }),
      planNewFolder(wrong("headsAt"), wa, { path: words }),
    ]);
    expect(plans.map((p) => p.status)).toEqual(["UNKNOWN", "UNKNOWN", "UNKNOWN", "UNKNOWN"]);
  });

  it("does not borrow B's pin or replace A's concurrent hide with a pending walk mark", async () => {
    const words = ["sp-other"];
    const folder = path(...words);
    await run(wb, planNewFolder(efs, wb, { path: words }));
    const p = await planCreateFile(efs, wa, {
      folder,
      name: "later",
      content: text("later"),
      lens: both,
    });
    if (p.status !== "PLANNED" || !p.parts[0]) throw new Error(p.status);
    expect(p.review.marks).toMatchObject([{ child: { words }, before: null, after: 0 }]);
    expect(p.parts[0].guard?.map((h) => h.position)).toContain(
      positionKey(PURPOSES.childMark, ROOT_PLACE, idOf(...words)),
    );
    await run(wa, planFolderMark(efs, wa, { path: words, act: "notThis" }));
    const stale = await wa.planActions(p.parts[0]);
    if (stale.status !== "PLANNED") throw new Error(stale.status);
    expect(await wa.send(stale.plan)).toMatchObject({
      status: "STALE",
      revert: { error: "E_READSET_STALE" },
    });
    expect(await lookupEntry(efs, { folder, name: "later" }, { lens: both })).toMatchObject({
      status: "ABSENT_PROVEN",
    });
  });

  const throughFirstMark = async (
    parts: SequencePartInput[],
    beforeEntry = false,
    committed?: number[],
  ) => {
    const mark = beforeEntry
      ? parts.length - 2
      : parts.findIndex((x) => x.actions.some((a) => a.purpose === PURPOSES.childMark));
    expect(mark).toBeGreaterThanOrEqual(0);
    expect(mark).toBeLessThan(parts.length - 1);
    // Stop on the actual commit. A zero settle timeout can still see an
    // instantly mined part and continue before the next test action.
    const ctl = new AbortController();
    const fault = await wa
      .runSequence(parts, {
        signal: ctl.signal,
        onProgress: (_, e) => {
          if (e.kind !== "committed") return;
          committed?.push(e.index);
          if (e.index === mark) ctl.abort();
        },
      })
      .catch((e: unknown) => e);
    expect(fault).toMatchObject({ code: "ABORTED", mayHaveSent: true });
    const { sequenceId } = fault as { sequenceId: Hex };
    expect(await wa.reconcileSequence(sequenceId)).toMatchObject({
      state: "PARTIAL",
      committed: mark + 1,
    });
    return sequenceId;
  };

  const interrupted = async (word: string, beforeEntry = false) => {
    const words = Array.from({ length: 5 }, (_, i) => `${word}-${i}`);
    const input = { folder: path(...words), name: `${word}.txt`, content: text(word), lens: both };
    const p = await planCreateFile(efs, wa, input, { txGasCap: 4_000_000n });
    if (p.status !== "PLANNED") throw new Error(p.status);
    return {
      sequenceId: await throughFirstMark(p.parts, beforeEntry),
      p,
      input,
      root: idOf(words[0] as string),
    };
  };

  it("protects both tag targets when the first mark is released between parts", async () => {
    const top = "sp-tag-cut";
    const topic = [top, "one", "two", "three", "four"];
    const targets = [alice, bob].map(({ address }) => ({ kind: "address" as const, address }));
    const opts = { txGasCap: 2_100_000n };
    const p = await planTag(efs, wa, { topic, targets }, opts);
    if (p.status !== "PLANNED") throw new Error(p.status);
    const id = await throughFirstMark(p.parts);
    const dependent = p.parts.filter((part) =>
      part.actions.some((a) => a.purpose === PURPOSES.tag),
    );
    expect(dependent).toHaveLength(2);
    for (const part of dependent) {
      expect(part.guard).toContainEqual(
        expect.objectContaining({
          position: positionKey(PURPOSES.childMark, ROOT_PLACE, idOf(top)),
          afterMark: true,
        }),
      );
      expect(resplit(part, 2)).toBeNull();
    }
    await changeFirstMark(idOf(top), "release");
    expect(await wa.resume(id)).toMatchObject({ state: "PARTIAL", reason: { code: "STALE" } });
    expect(await topicItems(efs, topic, { lens: both })).toMatchObject({
      status: "PRESENT",
      rows: [],
    });
    expect(
      await planTag(
        efs,
        planner({ principal: A, guard: "never" }),
        {
          topic: ["sp-tag-bare", ...topic.slice(1)],
          targets,
        },
        opts,
      ),
    ).toMatchObject({ status: "TOO_LARGE", reason: { code: "LIMIT_EXCEEDED" } });
  });

  it("checks the skipped pin on every part, including after one target committed", async () => {
    const top = "sp-tag-skip";
    const topic = [top, "a", "b", "c", "d"];
    await run(wa, planNewFolder(efs, wa, { path: topic }));
    const targets = [alice, bob].map(({ address }) => ({ kind: "address" as const, address }));
    const p = await planTag(efs, wa, { topic, targets }, { txGasCap: 2_100_000n });
    if (p.status !== "PLANNED") throw new Error(p.status);
    expect(p.parts).toHaveLength(2);
    const id = await throughFirstMark(p.parts, true);
    await changeFirstMark(idOf(top), "release");
    expect(await wa.resume(id)).toMatchObject({ state: "PARTIAL", reason: { code: "STALE" } });
    expect(await topicItems(efs, topic, { lens: both })).toMatchObject({
      status: "PRESENT",
      rows: [{ thing: A }],
    });
  });

  it("posting by ID uses one pin, preserves a pin and a hide, and restores a released ancestor", async () => {
    const words = ["sp-tag-pin", "released", "hidden"];
    const mid = words.slice(0, 2);
    await run(wa, planNewFolder(efs, wa, { path: [words[0] as string] }));
    await run(wa, planNewFolder(efs, wa, { path: mid }));
    await run(wa, planFolderMark(efs, wa, { path: mid, act: "unmark" }));
    await run(wa, planFolderMark(efs, wa, { path: words, act: "notThis" }));
    const input = { topic: { kind: "topic" as const, id: idOf(...words) }, text: "still hidden" };
    let pins = 0;
    const at: typeof efs.at = (...args) => {
      pins++;
      return efs.at(...args);
    };
    const p = await planTextTag({ ...efs, at }, wa, input);
    if (p.status !== "PLANNED") throw new Error(p.status);
    expect(pins).toBe(1);
    expect(p.review).toMatchObject({
      marks: [{ child: { words: mid }, first: false, before: null, after: 0 }],
      hiddenAbove: [{ words }],
      unguarded: [],
    });
    expect(
      p.parts.flatMap((part) => part.actions).filter((a) => a.purpose === PURPOSES.childMark),
    ).toMatchObject([{ expectedRevision: 2n }]);
    expect(await planTextTag(efs, planner({ principal: A, guard: "never" }), input)).toMatchObject({
      status: "PLANNED",
      review: { unguarded: [{ words: words.slice(0, 1) }, { words }] },
    });
    expect((await wa.runSequence(p.parts)).state).toBe("COMPLETE");
    expect(await subFolders(efs, mid, { lens: both })).toMatchObject({
      status: "PRESENT",
      rows: [],
    });
    const roots = await subFolders(efs, [], { lens: both });
    if (roots.status !== "PRESENT") throw new Error(roots.status);
    expect(roots.rows.find((r) => r.word === words[0])).toMatchObject({ pinned: true });
  });

  it.each(["hide", "release"])(
    "refuses the entry when a second device changes an earlier mark: %s",
    async (choice) => {
      const { sequenceId, root, input } = await interrupted(`sp-${choice}`);
      await changeFirstMark(root, choice);
      expect(await wa.resume(sequenceId)).toMatchObject({
        state: "PARTIAL",
        reason: { code: "STALE" },
      });
      expect(await lookupEntry(efs, input, { lens: both })).toMatchObject({
        status: "ABSENT_PROVEN",
      });
      const roots = await subFolders(efs, [], { lens: both });
      if (roots.status !== "PRESENT") throw new Error(roots.status);
      expect(roots.rows.map((x) => x.word)).not.toContain(input.folder.words[0]);
    },
  );

  it.each(["hide", "release"])(
    "keeps the source when a later move loses the first move's shared prefix: %s",
    async (choice) => {
      const top = `sp-move-${choice}`;
      const first = { folder: { kind: "root" as const }, name: `${top}-first` };
      const last = { ...first, name: `${top}-last` };
      for (const source of [first, last])
        await run(wa, planCreateFile(efs, wa, { ...source, content: text(source.name) }));
      const folder = path(top, "branch", "stem", "twig", "leaf");
      const input = {
        moves: [
          { from: first, to: { folder: path(top) } },
          { from: last, to: { folder, name: "renamed-on-move" } },
        ],
        lens: both,
      };
      const cap = { txGasCap: 4_000_000n };
      const p = await planMoveEntries(efs, wa, input, cap);
      if (p.status !== "PLANNED") throw new Error(p.status);
      const id = await throughFirstMark(p.parts);
      expect(
        await lookupEntry(efs, { folder: path(top), name: first.name }, { lens: both }),
      ).toMatchObject({ status: "PRESENT" });
      expect(
        p.parts.flatMap((part) => part.actions).filter((a) => a.purpose === PURPOSES.childMark),
      ).toHaveLength(5);
      const end = p.parts.at(-1);
      expect(end?.actions.filter((a) => a.purpose === PURPOSES.folder)).toMatchObject([
        { kind: ACTION.RELEASE },
        { kind: ACTION.BIND },
      ]);
      expect(end?.guard).toContainEqual(
        expect.objectContaining({
          position: positionKey(PURPOSES.childMark, ROOT_PLACE, idOf(top)),
          afterMark: true,
        }),
      );
      await changeFirstMark(idOf(top), choice);
      expect(await wa.resume(id)).toMatchObject({ state: "PARTIAL", reason: { code: "STALE" } });
      expect(await lookupEntry(efs, last, { lens: both })).toMatchObject({ status: "PRESENT" });
      expect(
        await lookupEntry(efs, { folder, name: "renamed-on-move" }, { lens: both }),
      ).toMatchObject({ status: "ABSENT_PROVEN" });
    },
  );

  it("rejects a guardless cut between destination marks and a move", async () => {
    const from = { folder: { kind: "root" as const }, name: "sp-bare-move" };
    await run(wa, planCreateFile(efs, wa, { ...from, content: text("bare") }));
    // The marks alone fill one publication, before the two inseparable move statements.
    const depth = efs.deployment.limits.maxBindsPerPublication;
    const folder = path(...Array.from({ length: depth }, (_, i) => `sp-bare-move-${i}`));
    expect(
      await planMoveEntries(
        efs,
        planner({ principal: A, guard: "never" }),
        { moves: [{ from, to: { folder } }] },
        { txGasCap: 4_000_000n },
      ),
    ).toMatchObject({ status: "TOO_LARGE", reason: { code: "LIMIT_EXCEEDED" } });
  });

  it("protects a common prefix already published for another link in the same sequence", async () => {
    const file = await planCreateFile(efs, wa, {
      folder: { kind: "root" },
      name: "sp-links",
      content: text("links"),
    });
    if (file.status !== "PLANNED") throw new Error(file.status);
    expect((await wa.runSequence(file.parts)).state).toBe("COMPLETE");
    const first = { folder: path("sp-prefix"), name: "first", target: file.review.file };
    const last = {
      folder: path("sp-prefix", "sp-a", "sp-z", "sp-sub"),
      name: "second",
      target: file.review.file,
    };
    const p = await planLinkEntries(
      efs,
      wa,
      { entries: [first, last], lens: both },
      { txGasCap: 4_000_000n },
    );
    if (p.status !== "PLANNED") throw new Error(p.status);
    const id = await throughFirstMark(p.parts);
    expect(await lookupEntry(efs, first, { lens: both })).toMatchObject({ status: "PRESENT" });
    await run(wa, planFolderMark(efs, wa, { path: ["sp-prefix"], act: "notThis" }));
    expect(await wa.resume(id)).toMatchObject({ state: "PARTIAL", reason: { code: "STALE" } });
    // This publication would also have registered the parent. An unregistered
    // parent is not a registered folder with an absent entry.
    expect(await lookupEntry(efs, last, { lens: both })).toMatchObject({
      status: "INVALID",
      reason: { code: "NO_RECORD" },
    });
  });

  it("requires producer evidence before planning the entry and can retry with a sound endpoint", async () => {
    const { sequenceId, p } = await interrupted("sp-proof");
    const last = p.parts.at(-1) as SequencePartInput;
    const dishonest = lyingEfs(
      fixture.rpcUrl,
      deployment,
      ledgerReadsAbi,
      "evidence",
      ([s, ev]) => [s, { ...(ev as object), actionsHash: idOf("unrelated") }],
    );
    const retry = await createWriter(dishonest, {
      authorizer: { kind: "local", profile: "direct", account: alice },
      journal,
    });
    expect(await retry.resume(sequenceId)).toMatchObject({ state: "PARTIAL" });
    expect((await wa.planActions(last)).status).not.toBe("PLANNED");
    expect((await wa.planSequence(p.parts)).status).not.toBe("PLANNED");
    expect((await wa.resume(sequenceId)).state).toBe("COMPLETE");
  });

  it("checks the original template and the attempted guard before retrying a funds refusal", async () => {
    const { sequenceId, p } = await interrupted("sp-funds", true);
    await rpc("anvil_setBalance", [alice.address, "0x1"]);
    try {
      expect(await wa.resume(sequenceId, { settleMs: 0 })).toMatchObject({
        state: "IN_FLIGHT",
        reason: { code: "INSUFFICIENT_FUNDS" },
      });
    } finally {
      await rpc("anvil_setBalance", [alice.address, "0x56bc75e2d63100000"]);
    }
    const original = await journal.getSequence(sequenceId);
    if (!original) throw new Error("missing sequence");
    expect(partsHashOf(original.parts)).toBe(partsHashOf(p.parts));
    const changed = original.parts.map((x) => ({
      ...x,
      ...(x.guard ? { guard: x.guard.filter((h) => !h.afterMark) } : {}),
    }));
    await journal.putSequence({ ...original, parts: changed });
    await expect(wa.resume(sequenceId)).rejects.toMatchObject({
      code: "RECORD_DAMAGED",
      mayHaveSent: false,
    });
    await journal.putSequence(original);
    const dishonest = lyingEfs(
      fixture.rpcUrl,
      deployment,
      ledgerReadsAbi,
      "evidence",
      ([s, ev]) => [s, { ...(ev as object), firstAdmission: 1n }],
    );
    const retry = await createWriter(dishonest, {
      authorizer: { kind: "local", profile: "direct", account: alice },
      journal,
    });
    await expect(retry.resume(sequenceId)).rejects.toMatchObject({
      code: "RECORD_DAMAGED",
      mayHaveSent: false,
    });
    expect((await wa.resume(sequenceId)).state).toBe("COMPLETE");
  });

  it("still composes an explicit mark and an unrelated placement", async () => {
    const mark = await planNewFolder(efs, wa, { path: ["sp-explicit"] });
    const file = await planCreateFile(efs, wa, {
      folder: { kind: "root" },
      name: "separate",
      content: text("separate"),
    });
    if (mark.status !== "PLANNED" || file.status !== "PLANNED") throw new Error("expected plans");
    expect((await wa.runSequence([...mark.parts, ...file.parts])).state).toBe("COMPLETE");
  });

  it("keeps the reviewed guard when the caller clears its input after the first commit", async () => {
    const p = await planCreateFile(
      efs,
      wa,
      {
        folder: path(...Array.from({ length: 5 }, (_, i) => `sp-local-${i}`)),
        name: "local",
        content: text("local"),
      },
      { txGasCap: 4_000_000n },
    );
    if (p.status !== "PLANNED") throw new Error(p.status);
    const reviewed = partsHashOf(p.parts);
    const last = p.parts.at(-1)?.guard;
    expect(last?.some((h) => h.afterMark)).toBe(true);
    const sent = await wa.runSequence(p.parts, {
      onProgress: (_, e) => {
        if (e.kind === "committed" && e.index === 0 && last)
          Array.prototype.splice.call(last, 0, last.length);
      },
    });
    expect(last).toHaveLength(0);
    expect(sent.state).toBe("COMPLETE");
    const saved = await journal.getSequence(sent.sequenceId);
    if (!saved) throw new Error("missing journal");
    expect(partsHashOf(saved.parts)).toBe(reviewed);
  });

  it("does not mistake a damaged new walk for a journal from before parts hashes", async () => {
    const { sequenceId } = await interrupted("sp-hashless");
    const original = await journal.getSequence(sequenceId);
    if (!original) throw new Error("missing sequence");
    const { partsHash: _, ...saved } = original;
    const parts = saved.parts.map((p) => ({
      ...p,
      ...(p.guard ? { guard: p.guard.filter((h) => !h.afterMark) } : {}),
    }));
    await journal.putSequence({ ...saved, parts });
    await expect(wa.resume(sequenceId)).rejects.toMatchObject({
      code: "RECORD_DAMAGED",
      mayHaveSent: false,
    });
  });

  it("will not finish a pre-fix split with a missing walk guard, even with its original hash", async () => {
    const { sequenceId, input } = await interrupted("sp-legacy");
    const original = await journal.getSequence(sequenceId);
    if (!original) throw new Error("missing sequence");
    const parts = original.parts.map((x) => ({
      ...x,
      ...(x.guard ? { guard: x.guard.filter((h) => !h.afterMark) } : {}),
      effects: x.effects.map((e) => {
        const { walk: _, ...args } = e.args;
        return { ...e, args };
      }),
    }));
    await journal.putSequence({ ...original, parts, partsHash: partsHashOf(parts) });
    await expect(wa.resume(sequenceId)).rejects.toMatchObject({
      code: "RECORD_DAMAGED",
      mayHaveSent: false,
    });
    expect(await lookupEntry(efs, input, { lens: both })).toMatchObject({
      status: "ABSENT_PROVEN",
    });
  });

  it("doesn't cut an automatic mark away from its entry on a journal re-split", async () => {
    const p = await planCreateFile(efs, wa, {
      folder: path("sp-recut"),
      name: "recut",
      content: text("recut"),
      lens: both,
    });
    if (p.status !== "PLANNED" || !p.parts[0]) throw new Error(p.status);
    expect(p.parts).toHaveLength(1);
    expect(resplit(p.parts[0], 3)).toBeNull();
  });

  it("refuses a guardless split between a new mark and the entry", async () => {
    const folder = path(...Array.from({ length: 5 }, (_, i) => `sp-bare-${i}`));
    expect(
      await planCreateFile(
        efs,
        planner({ principal: A, guard: "never" }),
        {
          folder,
          name: "bare",
          content: text("bare"),
          lens: both,
        },
        { txGasCap: 4_000_000n },
      ),
    ).toMatchObject({ status: "TOO_LARGE", reason: { code: "LIMIT_EXCEEDED" } });
  });

  it("guards every link destination across a re-split; shared reads stay with both links", async () => {
    const make = async (name: string) => {
      const p = await planCreateFile(efs, wa, {
        folder: { kind: "root" },
        name,
        content: text(name),
        lens: both,
      });
      if (p.status !== "PLANNED") throw new Error(p.status);
      expect((await wa.runSequence(p.parts)).state).toBe("COMPLETE");
      return p.review.file;
    };
    const left = await make("sp-left");
    const right = await make("sp-right");
    for (const word of ["sp-left", "sp-right"])
      await run(wa, planNewFolder(efs, wa, { path: [word] }));
    const entries = [
      { folder: path("sp-left"), name: "left", target: left },
      { folder: path("sp-right"), name: "right", target: right },
    ];
    const links = await planLinkEntries(efs, wa, { entries, lens: both });
    if (links.status !== "PLANNED") throw new Error(links.status);
    const part = links.parts[0];
    if (!part) throw new Error("no part");
    const pieces = resplit(part, 2);
    expect(pieces).toHaveLength(2);
    const pos = (word: string) => positionKey(PURPOSES.childMark, ROOT_PLACE, idOf(word));
    for (const [i, word] of ["sp-left", "sp-right"].entries()) {
      const piece = pieces?.[i];
      expect(piece?.guard?.map((h) => h.position)).toContain(pos(word));
      expect(piece?.guard).toHaveLength(2);
    }
    const shared = await planLinkEntries(efs, wa, {
      entries: entries.map((entry) => ({ ...entry, folder: path("sp-right") })),
      lens: both,
    });
    if (shared.status !== "PLANNED" || !shared.parts[0]) throw new Error(shared.status);
    expect(shared.parts).toHaveLength(1);
    expect(shared.parts[0].guard).toHaveLength(3);
    expect(resplit(shared.parts[0], 2)).toBeNull();
    const crowded = await planLinkEntries(efs, wa, {
      entries: Array.from({ length: efs.deployment.limits.maxBindsPerPublication + 1 }, (_, i) => ({
        folder: path("sp-right"),
        name: `many-${i}`,
        target: left,
      })),
      lens: both,
    });
    expect(crowded).toMatchObject({ status: "TOO_LARGE", reason: { code: "LIMIT_EXCEEDED" } });
    await run(wa, planFolderMark(efs, wa, { path: ["sp-right"], act: "notThis" }));
    expect((await wa.runSequence(links.parts)).state).not.toBe("COMPLETE");
    expect((await wa.runSequence(shared.parts)).state).not.toBe("COMPLETE");
    expect(
      await lookupEntry(efs, { folder: path("sp-right"), name: "right" }, { lens: both }),
    ).toMatchObject({ status: "ABSENT_PROVEN" });
  });

  it("an unregistered path lists as ABSENT_PROVEN, never as an empty folder", async () => {
    expect(await listRemoved(efs, { folder: path("sp-nowhere"), author: A })).toMatchObject({
      status: "ABSENT_PROVEN",
    });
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
    const file = (p.review as { file: { subject: Hex } }).file.subject;
    await checkFileName(file, "readme.txt", path("sp-cars", "sp-tesla"));
    expect(await listRemoved(efs, { folder: page.folder, author: A })).toMatchObject({
      status: "PRESENT",
      rows: [],
    });
  });

  it("does not return a path when its parent or last word page is missing", async () => {
    const page = await listFolder(efs, path("sp-cars", "sp-tesla"), { lens: both });
    const row = page.status === "PRESENT" ? page.rows[0] : undefined;
    if (row?.target?.kind !== "file") throw new Error(page.status);
    for (const word of ["sp-cars", "sp-tesla"]) {
      const lie = lyingEfs(
        fixture.rpcUrl,
        deployment,
        ledgerReadsAbi,
        "record",
        ([, ...rest]) => [3, ...rest],
        (data) => data.endsWith(idOf(word).slice(2)),
      );
      expect(await fileNames(lie, [{ file: row.target.subject }], { lens: both })).toMatchObject({
        status: "UNKNOWN",
      });
    }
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
    const dir = (p.review as { created: { directory: RecordId } }).created.directory;
    await checkFolderName(dir, "photos", path("sp-cars", "sp-tesla", "sp-model-s"), B);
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
    expect(linked.review).toMatchObject({
      marks: [
        { child: { words: ["sp-boats"] }, after: 0 },
        { child: { words: ["sp-boats", "sp-sail"] }, after: 0 },
      ],
    });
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
    await checkFileName(file.subject, "notes.txt", path("sp-planes"));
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
    const dir = (made.review as { created: { directory: RecordId } }).created.directory;
    const walked = await resolvePath(
      efs,
      { from: path("sp-trucks"), segments: ["drafts"] },
      { lens: both },
    );
    expect(walked).toMatchObject({
      status: "PRESENT",
      target: { kind: "folder", directory: dir, owner: A },
    });
    await checkFolderName(dir, "drafts", path("sp-trucks"), A);
  });

  it("shows both released placements with the targets to restore", async () => {
    expect(
      await listRemoved(efs, { folder: path("sp-cars", "sp-tesla"), author: A }),
    ).toMatchObject({
      status: "PRESENT",
      rows: [
        { name: "notes.txt", state: "RELEASED", last: "KNOWN", target: { kind: "file" } },
        { name: "drafts", state: "RELEASED", last: "KNOWN", target: { kind: "folder" } },
      ],
    });
  });

  it("a first hide at a new path registers it too (the validator judges a first mask's parent)", async () => {
    const p = await run(
      wb,
      planLoneHide(efs, wb, { folder: path("sp-hidden"), name: "nothing.txt", lens: both }),
    );
    expect(published(p).filter((x) => x === t.word || x === t.path)).toEqual([t.word]);
    const folder = path("sp-hidden");
    expect(await listRemoved(efs, { folder, author: B })).toMatchObject({
      status: "PRESENT",
      rows: [{ name: "nothing.txt", state: "MASKED", last: "NEVER_BOUND" }],
    });
    await run(wb, planUnhideEntries(efs, wb, { entries: [{ folder, name: "nothing.txt" }] }));
    expect(await listRemoved(efs, { folder, author: B })).toMatchObject({
      status: "PRESENT",
      rows: [],
    });
  });

  it("a path has no depth cap, as on the chain: a 40-word path registers, binds and reads back", async () => {
    // A read must never refuse a path the chain accepts (another writer's deep entry would confirm and be unreadable),
    // and the registration of a deep path may take earlier parts of its own, always before the entry.
    const deep = Array.from({ length: 40 }, (_, i) => `sp-deep-${i}`);
    const p = await planCreateFile(efs, wa, {
      folder: path(...deep),
      name: "bottom.txt",
      content: text("deep\n"),
    });
    if (p.status !== "PLANNED") throw new Error(p.status);
    expect(p.parts.length).toBeGreaterThan(1);
    expect(p.review.marks).toHaveLength(40);
    const committed: number[] = [];
    const id = await throughFirstMark(p.parts, false, committed);
    const resume = () =>
      wa.resume(id, {
        onProgress: (_, e) => {
          if (e.kind === "committed") committed.push(e.index);
        },
      });
    expect((await resume()).state).toBe("COMPLETE");
    expect((await resume()).state).toBe("COMPLETE");
    expect(committed).toEqual(p.parts.map((_, i) => i));
    expect(
      await planCreateFile(efs, wa, {
        folder: path(...deep),
        name: "bottom.txt",
        content: text("again"),
      }),
    ).toMatchObject({ status: "REFUSED", refused: [{ code: "NAME_TAKEN_MINE" }] });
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
