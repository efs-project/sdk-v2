// SPDX-License-Identifier: MIT
// The folder-mark writers on the local fixture chain: planNewFolder (registration, the mark with bit 0, the walk
// above), planFolderMark (unmark, "not this", unhide), each run and read back with subFolders. Raw heads (a released
// level is re-marked with its own revision), the number's other bits carried over, refusals, and lies.
import { readFileSync } from "node:fs";
import { pad, toHex } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { headSnapshotHash } from "../../src/actions/guard.ts";
import { createWriter, lockKey, memoryJournal } from "../../src/actions/index.ts";
import { journalScope } from "../../src/actions/journal.ts";
import { partsHashOf } from "../../src/actions/sequence.ts";
import { ACTION, type ActionData } from "../../src/actions/types.ts";
import { createEfs } from "../../src/client.ts";
import { type Hex, type PrincipalId, ZERO_WORD } from "../../src/core/hex.ts";
import { toJson } from "../../src/core/json.ts";
import { planCreateFile } from "../../src/files/entries.ts";
import { readPath } from "../../src/files/read.ts";
import { ledgerViewsAbi, topicLookupReaderAbi } from "../../src/generated/abis.ts";
import { positionKey } from "../../src/protocol/keys.ts";
import {
  type FolderPlanResult,
  type FolderReview,
  folderRefusal,
  planFolderMark,
  planNewFolder,
} from "../../src/tags/marks.ts";
import { planTag } from "../../src/tags/plan.ts";
import { ROOT_PLACE, SUBFOLDER, type SubfolderRow, subFolders } from "../../src/tags/subfolders.ts";
import { checkWord, pathId, topicTypesOf } from "../../src/tags/topics.ts";
import { lyingEfs, lyingFetch } from "./lying.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8"));
const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
// Public development accounts (anvil mnemonic), indexes no other test uses.
const acct = (i: number) =>
  mnemonicToAccount("test test test test test test test test test test test junk", {
    addressIndex: i,
  });
const kim = acct(720);
const lee = acct(721);
const t = topicTypesOf(efs.deployment);
const id = (words: readonly string[]) => (words.length ? pathId(t, words) : ROOT_PLACE);
const journal = memoryJournal();
const writerFor = (a: ReturnType<typeof acct>) =>
  createWriter(efs, { authorizer: { kind: "local", profile: "direct", account: a }, journal });
let wk: Awaited<ReturnType<typeof writerFor>>;
let wl: Awaited<ReturnType<typeof writerFor>>;
let K: PrincipalId;

async function rpc(method: string, params: unknown[] = []): Promise<unknown> {
  const res = await fetch(fixture.rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const j = (await res.json()) as { result?: unknown; error?: unknown };
  if (j.error) throw new Error(JSON.stringify(j.error));
  return j.result;
}
const planned = (p: FolderPlanResult) => {
  if (p.status !== "PLANNED") throw new Error(`not planned: ${toJson(p).slice(0, 600)}`);
  return p;
};
async function run(w: typeof wk, p: Promise<FolderPlanResult>): Promise<FolderReview> {
  const x = planned(await p);
  expect((await w.runSequence(x.parts)).state).toBe("COMPLETE");
  return x.review;
}
/** A plain statement by `w` (to set up heads the planners then meet). */
async function state(w: typeof wk, actions: ActionData[]) {
  const p = await w.planActions({ actions, bodies: actions.map(() => "0x" as Hex), effects: [] });
  if (p.status !== "PLANNED") throw new Error(`plan: ${p.status}`);
  expect((await w.run(p.plan)).reconcile?.outcome).toBe("COMMITTED");
}
const raw = (kind: number, words: readonly string[], rev: bigint, strength: number) =>
  ({
    kind,
    typeId: ZERO_WORD,
    bodyHashOrRecordId: ZERO_WORD,
    purpose: SUBFOLDER,
    subject: id(words.slice(0, -1)),
    role: id(words),
    target: kind === ACTION.BIND ? id(words) : ZERO_WORD,
    expectedRevision: rev,
    saltOrStrength: pad(toHex(strength), { size: 32 }),
  }) as ActionData;
/** kim's rows in a parent, by word. */
async function shown(parent: readonly string[]): Promise<Map<string, SubfolderRow>> {
  const p = await subFolders(efs, parent.length ? [...parent] : { kind: "root" }, {
    lens: { principals: [K] },
    groups: ["marked"],
  });
  if (p.status !== "PRESENT") throw new Error(toJson(p));
  return new Map(p.rows.map((r) => [r.word, r]));
}

beforeAll(async () => {
  for (const a of [kim, lee]) await rpc("anvil_setBalance", [a.address, "0x56bc75e2d63100000"]);
  wk = await writerFor(kim);
  wl = await writerFor(lee);
  K = efs.lens.principalOf(kim.address);
}, 120_000);

describe("planNewFolder (fixture)", () => {
  it("registers the path, walks the levels above top down with 0, and pins the folder last", async () => {
    const path = ["mkone", "mktwo", "mkthree"];
    const p = planned(await planNewFolder(efs, wk, { path }));
    expect(p.review).toMatchObject({
      act: "newFolder",
      folder: { words: path, id: id(path) },
      parent: { words: ["mkone", "mktwo"], id: id(["mkone", "mktwo"]) },
      newTopics: [
        { words: ["mkone"] },
        { words: ["mkone", "mktwo"] },
        { words: ["mkone", "mktwo", "mkthree"] },
      ],
      records: 5,
      hiddenAbove: [],
      outcome: "NEW_FOLDER",
    });
    expect(
      p.review.marks.map((m) => [m.child.words.join("/"), m.before, m.after, m.first]),
    ).toEqual([
      ["mkone", null, 0, true],
      ["mkone/mktwo", null, 0, true],
      ["mkone/mktwo/mkthree", null, 1, true],
    ]);
    // Registration first, then the marks in the same order.
    const actions = p.parts.flatMap((x) => x.actions);
    expect(actions.map((a) => a.kind)).toEqual([1, 1, 1, 1, 1, 3, 3, 3]);
    expect(actions.slice(5).map((a) => a.subject)).toEqual([
      ROOT_PLACE,
      id(["mkone"]),
      id(["mkone", "mktwo"]),
    ]);
    expect((await wk.runSequence(p.parts)).state).toBe("COMPLETE");
    expect((await shown([])).get("mkone")).toMatchObject({ pinned: false, number: 0 });
    expect((await shown(["mkone"])).get("mktwo")).toMatchObject({ pinned: false, empty: false });
    expect((await shown(["mkone", "mktwo"])).get("mkthree")).toMatchObject({
      pinned: true,
      number: 1,
      empty: true,
    });
    // Nothing left to write.
    expect(await planNewFolder(efs, wk, { path })).toMatchObject({
      status: "REFUSED",
      code: "UNCHANGED",
    });
  });

  it("pins a level the walk marked (a change of number), and walks only what is missing above", async () => {
    const r = await run(wk, planNewFolder(efs, wk, { path: ["mkone", "mktwo"] }));
    expect(r.marks.map((m) => [m.child.words.join("/"), m.before, m.after, m.first])).toEqual([
      ["mkone/mktwo", 0, 1, false],
    ]);
    expect(r.outcome).toBe("WALK_MARK_PINNED");
    expect(r.records).toBe(0);
    expect((await shown(["mkone"])).get("mktwo")).toMatchObject({ pinned: true });
  });

  it("carries a mark's other bits over: strength 2 becomes 3", async () => {
    const path = ["mkbits"];
    await run(wk, planNewFolder(efs, wk, { path }));
    // Unpin (empty: released), then a yes of 2 by hand: a client that knows another bit.
    await run(wk, planFolderMark(efs, wk, { path, act: "unmark" }));
    await state(wk, [raw(ACTION.BIND, path, 2n, 2)]);
    const r = await run(wk, planNewFolder(efs, wk, { path }));
    expect(r.marks.map((m) => [m.before, m.after])).toEqual([[2, 3]]);
    expect(r.outcome).toBe("WALK_MARK_PINNED");
    expect((await shown([])).get("mkbits")).toMatchObject({ number: 3, pinned: true });
  });

  it("re-marks a released level from its raw head (a Lens read would give revision 0: E_CAS)", async () => {
    // mkrel is marked by a walk, then released by hand; a new folder below walks it again.
    await run(wk, planNewFolder(efs, wk, { path: ["mkrel", "mkin"] }));
    await state(wk, [{ ...raw(ACTION.RELEASE, ["mkrel"], 1n, 0), target: ZERO_WORD }]);
    expect((await shown([])).has("mkrel")).toBe(false);
    const r = await run(wk, planNewFolder(efs, wk, { path: ["mkrel", "mkin", "mkdeep"] }));
    expect(r.marks.map((m) => [m.child.words.join("/"), m.before, m.after, m.first])).toEqual([
      ["mkrel", null, 0, false],
      ["mkrel/mkin/mkdeep", null, 1, true],
    ]);
    expect((await shown([])).get("mkrel")).toMatchObject({ number: 0 });
  });

  it("leaves a level the author hides alone and reports it", async () => {
    await run(wk, planFolderMark(efs, wk, { path: ["mkhid"], act: "notThis" }));
    const r = await run(wk, planNewFolder(efs, wk, { path: ["mkhid", "mkunder"] }));
    expect(r.hiddenAbove).toEqual([{ words: ["mkhid"], id: id(["mkhid"]) }]);
    expect(r.outcome).toBe("NEW_FOLDER");
    expect(r.marks.map((m) => m.child.words.join("/"))).toEqual(["mkhid/mkunder"]);
    expect((await shown([])).has("mkhid")).toBe(false);
  });

  it('outcome: PINNED (registered, never marked by you), SHOWN_AGAIN (your own "not this"), ALREADY_PINNED', async () => {
    // mkone is kim's; lee never marked it.
    const lp = await run(wl, planNewFolder(efs, wl, { path: ["mkone"] }));
    expect(lp).toMatchObject({
      outcome: "PINNED",
      records: 0,
      marks: [{ before: null, after: 1 }],
    });
    await run(wl, planFolderMark(efs, wl, { path: ["mkagain"], act: "notThis" }));
    const again = await run(wl, planNewFolder(efs, wl, { path: ["mkagain"] }));
    expect(again).toMatchObject({ outcome: "SHOWN_AGAIN", marks: [{ before: -1, after: 1 }] });
    // Pinned below, and the walk's level above released by hand: only the walk writes.
    await run(wk, planNewFolder(efs, wk, { path: ["mkap", "mkapin"] }));
    await state(wk, [{ ...raw(ACTION.RELEASE, ["mkap"], 1n, 0), target: ZERO_WORD }]);
    const ap = await run(wk, planNewFolder(efs, wk, { path: ["mkap", "mkapin"] }));
    expect(ap.outcome).toBe("ALREADY_PINNED");
    expect(ap.marks.map((m) => m.child.words.join("/"))).toEqual(["mkap"]);
  });

  it("a mark sent before its child's registration: the kernel's E_TARGET_MISSING, named CHILD_NOT_REGISTERED", async () => {
    const p = planned(await planNewFolder(efs, wk, { path: ["mkorder", "mkchild"] }));
    const actions = p.parts.flatMap((x) => x.actions);
    const bodies = p.parts.flatMap((x) => x.bodies);
    // Marks first, then the registration: the order the planner never makes.
    const idx = actions.map((_, i) => i);
    const order = [
      ...idx.filter((i) => (actions[i] as ActionData).kind !== ACTION.PUBLISH),
      ...idx.filter((i) => (actions[i] as ActionData).kind === ACTION.PUBLISH),
    ];
    const plan = await wk.planActions({
      actions: order.map((i) => actions[i] as ActionData),
      bodies: order.map((i) => bodies[i] as Hex),
      effects: [],
    });
    if (plan.status !== "PLANNED") throw new Error(toJson(plan));
    const r = await wk.run(plan.plan);
    expect(folderRefusal(r.send)).toEqual({
      code: "CHILD_NOT_REGISTERED",
      child: id(["mkorder"]),
      leaf: 0,
    });
    // Anything else is not this refusal.
    expect(folderRefusal(null)).toBeNull();
    expect(
      folderRefusal({
        revert: { selector: "0x1c708df6", error: "E_REJECTED", args: [0, id(["mkorder"])] },
      }),
    ).toBeNull();
    expect(
      folderRefusal({
        revert: { selector: "0xbdc2c981", error: "E_TARGET_MISSING", args: [0, "0x01"] },
      }),
    ).toBeNull();
  });
});

describe("planFolderMark (fixture)", () => {
  it("won't release an empty folder after the author's other device saves the first file inside", async () => {
    const path = ["mkrace", "notes"];
    await run(wk, planNewFolder(efs, wk, { path }));
    const p = planned(await planFolderMark(efs, wk, { path, act: "unmark" }));
    expect(p.review).toMatchObject({ dataInside: false, unpin: "RELEASED" });
    const first = p.parts[0];
    if (!first) throw new Error("missing release");
    const before = await wk.planActions(first);
    if (before.status !== "PLANNED") throw new Error(before.status);

    const other = await createWriter(efs, {
      authorizer: { kind: "local", profile: "direct", account: kim },
      journal: memoryJournal(),
    });
    const folder = { kind: "path" as const, words: path };
    const content = new TextEncoder().encode("first");
    const file = await planCreateFile(efs, other, { folder, name: "first.txt", content });
    if (file.status !== "PLANNED") throw new Error(file.status);
    expect(file.parts.flatMap((x) => x.actions).some((a) => a.purpose === SUBFOLDER)).toBe(false);
    expect((await other.runSequence(file.parts)).state).toBe("COMPLETE");
    const read = await readPath(efs, "first.txt", { from: folder, lens: { principals: [K] } });
    expect(read).toMatchObject({
      status: "VERIFIED",
      bytes: content,
    });

    const reason = { code: "STALE", retry: "after-replan" };
    const stopped = await wk.runSequence(p.parts);
    expect(stopped).toMatchObject({ state: "NOT_STARTED", reason });
    expect(await wk.resume(stopped.sequenceId)).toMatchObject({ state: "NOT_STARTED", reason });
    expect(await wk.planActions({ ...first, nonce: before.plan.nonce })).toMatchObject({
      status: "REFUSED",
      reason,
    });
    expect((await shown(["mkrace"])).get("notes")).toMatchObject({ pinned: true });
    const reviewed = await run(wk, planFolderMark(efs, wk, { path, act: "unmark" }));
    expect(reviewed.unpin).toBe("KEPT_DATA_INSIDE");
    expect((await shown(["mkrace"])).get("notes")).toMatchObject({ pinned: false });
  });

  it("won't change the reviewed author or allocate a later sequence nonce to an unpin", async () => {
    const path = ["mkbatch"];
    await run(wk, planNewFolder(efs, wk, { path }));
    const p = planned(await planFolderMark(efs, wk, { path, act: "unmark" }));
    const part = p.parts[0];
    if (!part) throw new Error("missing release");
    const stale = { status: "REFUSED", reason: { code: "STALE", retry: "after-replan" } };
    expect(await wk.planSequence([part, part])).toMatchObject({ ...stale, at: 1 });
    const unpinAt = part.unpinAt;
    if (!unpinAt) throw new Error("missing unpin constraint");
    expect(
      await wk.planActions({ ...part, unpinAt: { ...unpinAt, principal: wl.principal } }),
    ).toMatchObject(stale);
  });

  it("won't reuse an empty-folder decision on a reseeded deployment at the same nonce", async () => {
    const path = ["mkscope"];
    await run(wk, planNewFolder(efs, wk, { path }));
    const p = planned(await planFolderMark(efs, wk, { path, act: "unmark" }));
    const part = p.parts[0];
    if (!part?.unpinAt) throw new Error("missing unpin constraint");
    const scope = journalScope({ ...efs.deployment, genesisBlockHash: ZERO_WORD });
    const unpinAt = { ...part.unpinAt, scope };
    expect(await wk.planActions({ ...part, unpinAt })).toMatchObject({
      status: "REFUSED",
      reason: { code: "STALE", retry: "after-replan" },
    });
  });

  it("won't send a legacy release even if already planned with the current nonce", async () => {
    const path = ["mkplan"];
    await run(wk, planNewFolder(efs, wk, { path }));
    const p = planned(await planFolderMark(efs, wk, { path, act: "unmark" }));
    const part = p.parts[0];
    if (!part) throw new Error("missing release");
    const current = await wk.planActions(part);
    if (current.status !== "PLANNED") throw new Error(current.status);
    const effects = part.effects.map((e) => {
      const { act: _, ...args } = e.args;
      return { ...e, args };
    });
    const legacy = { ...current.plan, effects };
    await expect(wk.run(legacy)).rejects.toMatchObject({ code: "RECORD_DAMAGED" });
    expect(await journal.get(legacy.id)).toBeUndefined();
    expect((await wk.run(current.plan)).reconcile?.outcome).toBe("COMMITTED");
  });

  it("an older pending folder release can be reconciled but needs fresh review before resume", async () => {
    const path = ["mkold"];
    await run(wk, planNewFolder(efs, wk, { path }));
    const p = planned(await planFolderMark(efs, wk, { path, act: "unmark" }));
    const parts = p.parts.map(({ unpinAt: _, ...part }) => ({
      ...part,
      effects: part.effects.map((e) => {
        const { act: _, ...args } = e.args;
        return { ...e, args, text: "Unhide /mkold" };
      }),
    }));
    const { chainId, realmId, ledger } = efs.deployment;
    const sequenceId = id(path);
    await journal.putSequence({
      schema: "efs-sdk-sequence/1",
      sequenceId,
      lock: lockKey({ ...efs.deployment, account: wk.account }),
      chainId,
      realmId,
      ledger,
      account: wk.account,
      parts,
      partsHash: partsHashOf(parts),
      state: "NOT_STARTED",
      history: [],
    });
    expect((await wk.reconcileSequence(sequenceId)).state).toBe("NOT_STARTED");
    await expect(wk.resume(sequenceId)).rejects.toMatchObject({
      code: "RECORD_DAMAGED",
      mayHaveSent: false,
    });
  });

  it("a funds retry must match the reviewed unpin nonce, including after journal reload", async () => {
    const path = ["mkfunds"];
    await run(wk, planNewFolder(efs, wk, { path }));
    const p = planned(await planFolderMark(efs, wk, { path, act: "unmark" }));
    await rpc("anvil_setBalance", [kim.address, "0x1"]);
    const stopped = await wk
      .runSequence(p.parts, { settleMs: 0 })
      .finally(() => rpc("anvil_setBalance", [kim.address, "0x56bc75e2d63100000"]));
    expect(stopped).toMatchObject({ state: "IN_FLIGHT", reason: { code: "INSUFFICIENT_FUNDS" } });
    const saved = await journal.getSequence(stopped.sequenceId);
    const part = saved?.parts[0];
    if (!saved || !part?.unpinAt) throw new Error("missing unpin constraint");
    const { nonce } = part.unpinAt;
    const parts = [{ ...part, unpinAt: { ...part.unpinAt, nonce: nonce + 1n } }];
    const damaged = { code: "RECORD_DAMAGED", mayHaveSent: false };
    await journal.putSequence({ ...saved, parts });
    await expect(wk.resume(saved.sequenceId)).rejects.toMatchObject(damaged);
    await journal.putSequence({ ...saved, parts, partsHash: partsHashOf(parts) });
    await expect(wk.resume(saved.sequenceId)).rejects.toMatchObject(damaged);
    const changed = [{ ...part, unpinAt: { ...part.unpinAt, principal: wl.principal } }];
    await journal.putSequence({ ...saved, parts: changed, partsHash: partsHashOf(changed) });
    await expect(wk.resume(saved.sequenceId)).rejects.toMatchObject(damaged);
    const scope = journalScope({ ...efs.deployment, genesisBlockHash: ZERO_WORD });
    const other = [{ ...part, unpinAt: { ...part.unpinAt, scope } }];
    await journal.putSequence({ ...saved, parts: other, partsHash: partsHashOf(other) });
    await expect(wk.resume(saved.sequenceId)).rejects.toMatchObject(damaged);
    await journal.putSequence(saved);
    expect((await wk.resume(saved.sequenceId)).state).toBe("COMPLETE");
  });

  it("unmark: an empty pinned folder is released; the cascade is not run", async () => {
    await run(wk, planNewFolder(efs, wk, { path: ["mkempty"] }));
    const r = await run(wk, planFolderMark(efs, wk, { path: ["mkempty"], act: "unmark" }));
    expect(r).toMatchObject({ dataInside: false, cascade: "not run", unpin: "RELEASED" });
    expect(r.marks).toMatchObject([{ before: 1, after: null, first: false }]);
    expect((await shown([])).has("mkempty")).toBe(false);
    // Nothing of yours left to unmark.
    expect(await planFolderMark(efs, wk, { path: ["mkempty"], act: "unmark" })).toMatchObject({
      status: "REFUSED",
      code: "NOT_STATED",
    });
  });

  it("unmark: a pinned folder with data inside stays, as a mark of 0; then there is nothing to change", async () => {
    // mkone/mktwo is pinned and holds kim's mark of mkthree.
    const r = await run(wk, planFolderMark(efs, wk, { path: ["mkone", "mktwo"], act: "unmark" }));
    expect(r).toMatchObject({ dataInside: true, unpin: "KEPT_DATA_INSIDE" });
    expect(r.cascade).toBeUndefined();
    expect(r.marks).toMatchObject([{ before: 1, after: 0 }]);
    expect((await shown(["mkone"])).get("mktwo")).toMatchObject({ number: 0, pinned: false });
    expect(
      await planFolderMark(efs, wk, { path: ["mkone", "mktwo"], act: "unmark" }),
    ).toMatchObject({ status: "REFUSED", code: "UNCHANGED" });
  });

  it("unmark: a tag inside counts as data (the one switch): the mark stays as 0", async () => {
    const path = ["mktagged"];
    await run(wk, planNewFolder(efs, wk, { path }));
    const tagged = await planTag(efs, wk, {
      topic: path,
      targets: [{ kind: "address", address: lee.address }],
    });
    if (tagged.status !== "PLANNED") throw new Error(toJson(tagged));
    expect((await wk.runSequence(tagged.parts)).state).toBe("COMPLETE");
    const r = await run(wk, planFolderMark(efs, wk, { path, act: "unmark" }));
    expect(r).toMatchObject({
      dataInside: true,
      unpin: "KEPT_DATA_INSIDE",
      marks: [{ before: 1, after: 0 }],
    });
  });

  it("unmark: other bits keep a mark even when empty (3 → 2)", async () => {
    const r = await run(wk, planFolderMark(efs, wk, { path: ["mkbits"], act: "unmark" }));
    expect(r).toMatchObject({ dataInside: false, unpin: "KEPT_OTHER_BITS" });
    expect(r.marks).toMatchObject([{ before: 3, after: 2 }]);
  });

  it('"not this" on a folder never marked (a first statement), again is unchanged, unhide takes it back', async () => {
    const path = ["mkno", "mknever"];
    const r = await run(wl, planFolderMark(efs, wl, { path, act: "notThis" }));
    expect(r.marks).toMatchObject([{ before: null, after: -1, first: true }]);
    // The path was registered first.
    expect(r.newTopics.map((x) => x.words.join("/"))).toEqual(["mkno", "mkno/mknever"]);
    expect(await planFolderMark(efs, wl, { path, act: "notThis" })).toMatchObject({
      status: "REFUSED",
      code: "UNCHANGED",
    });
    const u = await run(wl, planFolderMark(efs, wl, { path, act: "unhide" }));
    expect(u.marks).toMatchObject([{ before: -1, after: null }]);
    expect(await planFolderMark(efs, wl, { path, act: "unhide" })).toMatchObject({
      status: "REFUSED",
      code: "NOT_STATED",
    });
  });

  it('"not this" by an earlier Lens author hides another author\'s mark', async () => {
    await run(wl, planFolderMark(efs, wl, { path: ["mkone", "mktwo", "mkthree"], act: "notThis" }));
    const p = await subFolders(efs, ["mkone", "mktwo"], {
      lens: { principals: [efs.lens.principalOf(lee.address), K] },
    });
    if (p.status !== "PRESENT") throw new Error(toJson(p));
    expect(p.rows.map((r) => r.word)).not.toContain("mkthree");
  });

  it("MISUSE: an unknown act, an empty path", async () => {
    await expect(
      planFolderMark(efs, wk, { path: ["mkone"], act: "pin" as never }),
    ).rejects.toMatchObject({ code: "MISUSE" });
    await expect(planNewFolder(efs, wk, { path: [] })).rejects.toMatchObject({ code: "MISUSE" });
    // A word the chain refuses: the same code checkWord gives, typed, before any read.
    const bad = checkWord("mk!bad");
    if (bad.ok) throw new Error("mk!bad should be refused");
    await expect(planNewFolder(efs, wk, { path: ["mkone", "mk!bad"] })).rejects.toMatchObject({
      code: "MISUSE",
      details: { index: 1, code: bad.code, rule: bad.rule },
    });
  });
});

describe("folder-mark writers: an endpoint that lies (fixture)", () => {
  it("a head in a state this SDK does not know: nothing is written", async () => {
    const e = lyingEfs(fixture.rpcUrl, deployment, ledgerViewsAbi, "headsAt", (out) => {
      const o = [...out] as [number, unknown, number, { state: number }[]];
      // Every output kept (headsAt has five): the lie is the state alone.
      return [o[0], o[1], o[2], o[3].map((h) => ({ ...h, state: 4 })), ...out.slice(4)];
    });
    const w = await createWriter(e, {
      authorizer: { kind: "local", profile: "direct", account: kim },
      journal: memoryJournal(),
    });
    expect(await planNewFolder(e, w, { path: ["mkone"] })).toMatchObject({
      status: "UNKNOWN",
      reason: { detail: "a mark head in a state this SDK does not know (4)" },
    });
  });

  it("an unknown count is read as data inside: unmark keeps the mark (a change of number)", async () => {
    await run(wk, planNewFolder(efs, wk, { path: ["mkcount"] }));
    const e = lyingEfs(fixture.rpcUrl, deployment, topicLookupReaderAbi, "entryCount", (out) => {
      const o = [...out];
      o[1] = 2;
      return o;
    });
    const w = await createWriter(e, {
      authorizer: { kind: "local", profile: "direct", account: kim },
      journal: memoryJournal(),
    });
    const p = planned(await planFolderMark(e, w, { path: ["mkcount"], act: "unmark" }));
    expect(p.review).toMatchObject({
      dataInside: null,
      unpin: "KEPT_DATA_UNKNOWN",
      marks: [{ before: 1, after: 0 }],
    });
  });
});

describe("folder-mark writers: what the plan relies on but does not write (PM review B1, S1, S2)", () => {
  it("a level read as yes is guarded: released between read and send, the save is refused", async () => {
    await run(wk, planNewFolder(efs, wk, { path: ["mkg"] }));
    const p = planned(await planNewFolder(efs, wk, { path: ["mkg", "mkgin"] }));
    expect(p.review.marks.map((m) => m.child.words.join("/"))).toEqual(["mkg/mkgin"]);
    // The same author's other client releases mkg after the read.
    await state(wk, [{ ...raw(ACTION.RELEASE, ["mkg"], 1n, 0), target: ZERO_WORD }]);
    expect((await wk.runSequence(p.parts)).state).not.toBe("COMPLETE");
    expect((await shown(["mkg"])).has("mkgin")).toBe(false);
  });

  it("the folder read as already pinned is guarded too: released before the walk's mark lands, the save is refused", async () => {
    await run(wk, planNewFolder(efs, wk, { path: ["mkpg", "mkpgin"] }));
    await state(wk, [{ ...raw(ACTION.RELEASE, ["mkpg"], 1n, 0), target: ZERO_WORD }]);
    const p = planned(await planNewFolder(efs, wk, { path: ["mkpg", "mkpgin"] }));
    expect(p.review.outcome).toBe("ALREADY_PINNED");
    expect(p.review.marks.map((m) => m.child.words.join("/"))).toEqual(["mkpg"]);
    // The folder's pin is released after the read: only the walk would write, and the folder would not show.
    await state(wk, [{ ...raw(ACTION.RELEASE, ["mkpg", "mkpgin"], 1n, 0), target: ZERO_WORD }]);
    expect((await wk.runSequence(p.parts)).state).not.toBe("COMPLETE");
    expect((await shown([])).has("mkpg")).toBe(false);
  });

  it("an endpoint that says yes for an unmarked level in headsAt AND headSnapshots: the chain refuses the save", async () => {
    // mkly is registered (lee's folder) and never marked by kim.
    await run(wl, planNewFolder(efs, wl, { path: ["mkly"] }));
    const child = id(["mkly"]);
    const pos = positionKey(SUBFOLDER, ROOT_PLACE, child).slice(2).toLowerCase();
    const at = (data: string) => data.toLowerCase().includes(pos);
    const adm = 7n;
    const heads = lyingFetch(
      ledgerViewsAbi,
      "headsAt",
      (out) => {
        const o = [...out] as [number, Record<string, unknown>, number, Record<string, unknown>[]];
        const yes = (h: Record<string, unknown>) => ({
          ...h,
          state: 1,
          revision: 1n,
          admission: adm,
          targetKind: 1,
          target: child,
          strength: 0,
        });
        return [2, yes(o[1]), o[2], o[3].map(yes), ...out.slice(4)];
      },
      at,
    );
    const snaps = lyingFetch(
      ledgerViewsAbi,
      "headSnapshots",
      () => [[headSnapshotHash(1, 1n, adm, child)], [child]],
      at,
      heads,
    );
    const e = createEfs({ rpcs: [fixture.rpcUrl], deployment, fetch: snaps });
    const w = await createWriter(e, {
      authorizer: { kind: "local", profile: "direct", account: kim },
      journal: memoryJournal(),
    });
    const p = planned(await planNewFolder(e, w, { path: ["mkly", "mklyin"] }));
    // The lie is believed (no walk mark), but the save carries a guard on the level it relied on.
    expect(p.review.marks.map((m) => m.child.words.join("/"))).toEqual(["mkly/mklyin"]);
    expect((await w.runSequence(p.parts)).state).not.toBe("COMPLETE");
    expect((await shown(["mkly"])).has("mklyin")).toBe(false);
  });

  it("with the guard off, the review names every level the plan relied on unguarded", async () => {
    await run(wk, planNewFolder(efs, wk, { path: ["mkoff"] }));
    await run(wk, planFolderMark(efs, wk, { path: ["mkoffh"], act: "notThis" }));
    const w = await createWriter(efs, {
      authorizer: { kind: "local", profile: "direct", account: kim },
      journal: memoryJournal(),
      guard: "never",
    });
    const a = planned(await planNewFolder(efs, w, { path: ["mkoff", "mkoffin"] }));
    expect(a.review.unguarded).toEqual([{ words: ["mkoff"], id: id(["mkoff"]) }]);
    const b = planned(await planNewFolder(efs, w, { path: ["mkoffh", "mkoffhin"] }));
    expect(b.review.unguarded).toEqual([{ words: ["mkoffh"], id: id(["mkoffh"]) }]);
    // Guarded: nothing is unguarded.
    const c = planned(await planNewFolder(efs, wk, { path: ["mkoff", "mkoffin"] }));
    expect(c.review.unguarded).toEqual([]);
  });

  it("a yes whose target is not the child can't be written: the chain refuses it (contracts 06c8d97, code 19)", async () => {
    // Before the laws such history could be written, and the walk and the pin bind it again at its own revision
    // (marks.ts keeps that path for a realm whose older generation holds it). On this release the chain refuses it.
    await run(wl, planNewFolder(efs, wl, { path: ["mkt"] }));
    await run(wl, planNewFolder(efs, wl, { path: ["mkoth"] }));
    const p = await wk.planActions({
      actions: [{ ...raw(ACTION.BIND, ["mkt"], 0n, 0), target: id(["mkoth"]) }],
      bodies: ["0x" as Hex],
      effects: [],
    });
    if (p.status !== "PLANNED") throw new Error(`plan: ${p.status}`);
    const r = await wk.run(p.plan);
    expect(r.reconcile?.outcome).not.toBe("COMMITTED");
    // E_FILES_FINAL(19, leaf) inside the index's E_INDEX_CALL
    expect(toJson(r)).toMatch(/0xaf7811e90{62}13/);
    expect((await shown([])).has("mkt")).toBe(false);
  });

  it("nothing to write: REFUSED UNCHANGED still says which level above is hidden", async () => {
    await run(wk, planFolderMark(efs, wk, { path: ["mkuh"], act: "notThis" }));
    await run(wk, planNewFolder(efs, wk, { path: ["mkuh", "mkuhin"] }));
    expect(await planNewFolder(efs, wk, { path: ["mkuh", "mkuhin"] })).toMatchObject({
      status: "REFUSED",
      code: "UNCHANGED",
      hiddenAbove: [{ words: ["mkuh"], id: id(["mkuh"]) }],
    });
  });

  it("a top-level folder whose word page exists through a deeper path: nothing registered, PINNED", async () => {
    await run(wl, planNewFolder(efs, wl, { path: ["mkdp1", "mkdp2"] }));
    const r = await run(wk, planNewFolder(efs, wk, { path: ["mkdp2"] }));
    expect(r).toMatchObject({ outcome: "PINNED", records: 0, newTopics: [] });
    expect((await shown([])).get("mkdp2")).toMatchObject({ number: 1 });
  });

  it("MISUSE: no input; a word the chain refuses carries a code", async () => {
    await expect(planNewFolder(efs, wk, undefined as never)).rejects.toMatchObject({
      code: "MISUSE",
    });
    await expect(planFolderMark(efs, wk, undefined as never)).rejects.toMatchObject({
      code: "MISUSE",
    });
    // Nothing remains after removing the direction control.
    await expect(planNewFolder(efs, wk, { path: ["\u202e"] })).rejects.toMatchObject({
      code: "MISUSE",
      details: { index: 0, code: 1 },
    });
    // and a word the chain's grammar refuses (an ASCII symbol, code 3) is refused with its code
    await expect(planNewFolder(efs, wk, { path: ["c++"] })).rejects.toMatchObject({
      code: "MISUSE",
      details: { index: 0, code: 3 },
    });
  });
});
