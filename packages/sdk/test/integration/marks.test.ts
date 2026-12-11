// SPDX-License-Identifier: MIT
// The folder-mark writers on the local fixture chain: planNewFolder (registration, the mark with bit 0, the walk
// above), planFolderMark (unmark, "not this", unhide), each run and read back with subFolders. Raw heads (a released
// level is re-marked with its own revision), the number's other bits carried over, refusals, and lies.
import { readFileSync } from "node:fs";
import { pad, toHex } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { headSnapshotHash } from "../../src/actions/guard.ts";
import { createWriter, memoryJournal } from "../../src/actions/index.ts";
import { sequenceEffect } from "../../src/actions/sequence.ts";
import { ACTION, type ActionData } from "../../src/actions/types.ts";
import { createEfs } from "../../src/client.ts";
import { type Hex, type PrincipalId, ZERO_WORD } from "../../src/core/hex.ts";
import { toJson } from "../../src/core/json.ts";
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
    // Too many publications for the caller's limit: TOO_LARGE, of the folder-mark plan's own kind.
    expect(await planNewFolder(efs, wk, { path }, { maxParts: 0 })).toMatchObject({
      kind: "efs.folderMarkPlan",
      status: "TOO_LARGE",
    });
    const p = planned(await planNewFolder(efs, wk, { path }));
    expect(p.kind).toBe("efs.folderMarkPlan");
    // The save's effect (what a save hold keys on) names each mark it writes: the walk's two and the pin.
    expect(sequenceEffect(p.parts)).toEqual({
      kind: "folders.mark",
      marks: [
        [[], ["mkone"]],
        [["mkone"], ["mkone", "mktwo"]],
        [["mkone", "mktwo"], path],
      ].map(([a, b]) => ({
        place: id(a as string[]).toLowerCase(),
        child: id(b as string[]).toLowerCase(),
      })),
    });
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
      kind: "efs.folderMarkPlan",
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
  it("unmark: an empty pinned folder is released; the cascade from the root has nowhere to go", async () => {
    await run(wk, planNewFolder(efs, wk, { path: ["mkempty"] }));
    const r = await run(wk, planFolderMark(efs, wk, { path: ["mkempty"], act: "unmark" }));
    expect(r).toMatchObject({
      dataInside: false,
      unpin: "RELEASED",
      cascade: { releases: [], stops: [{ words: [], why: "ROOT" }] },
    });
    expect(r.marks).toMatchObject([{ before: 1, after: null, first: false }]);
    expect((await shown([])).has("mkempty")).toBe(false);
    // Nothing of yours left to unmark.
    expect(await planFolderMark(efs, wk, { path: ["mkempty"], act: "unmark" })).toMatchObject({
      status: "REFUSED",
      code: "NOT_STATED",
    });
  });

  it("unmark: a pinned folder with data inside stays, as a mark of 0; then it can't go while the data is there", async () => {
    // mkone/mktwo is pinned and holds kim's mark of mkthree.
    const r = await run(wk, planFolderMark(efs, wk, { path: ["mkone", "mktwo"], act: "unmark" }));
    expect(r).toMatchObject({ dataInside: true, unpin: "KEPT_DATA_INSIDE" });
    expect(r.cascade).toBeUndefined();
    expect(r.marks).toMatchObject([{ before: 1, after: 0 }]);
    expect((await shown(["mkone"])).get("mktwo")).toMatchObject({ number: 0, pinned: false });
    // The mark of 0 is all that shows kim's data there (the contracts refuse E_FOLDERS_HAS_DATA): HAS_DATA, naming
    // the place; Hide is the way to stop showing a full folder.
    expect(
      await planFolderMark(efs, wk, { path: ["mkone", "mktwo"], act: "unmark" }),
    ).toMatchObject({
      status: "REFUSED",
      code: "HAS_DATA",
      place: { words: ["mkone", "mktwo"], id: pathId(t, ["mkone", "mktwo"]).toLowerCase() },
    });
    expect((await shown(["mkone"])).get("mktwo")).toMatchObject({ number: 0, pinned: false });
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
      kind: "efs.folderMarkPlan",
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

  it("a yes whose target is not the child is not a mark: the walk and the pin bind it again at its own revision", async () => {
    // History before the laws: kim's raw yes at (root, mkt) and (root, mkx) pointing at another record.
    await run(wl, planNewFolder(efs, wl, { path: ["mkt"] }));
    await run(wl, planNewFolder(efs, wl, { path: ["mkx"] }));
    await run(wl, planNewFolder(efs, wl, { path: ["mkoth"] }));
    await state(wk, [
      { ...raw(ACTION.BIND, ["mkt"], 0n, 0), target: id(["mkoth"]) },
      { ...raw(ACTION.BIND, ["mkx"], 0n, 2), target: id(["mkoth"]) },
    ]);
    expect((await shown([])).has("mkt")).toBe(false);
    const r = await run(wk, planNewFolder(efs, wk, { path: ["mkt", "mktin"] }));
    expect(r.marks.map((m) => [m.child.words.join("/"), m.before, m.after])).toEqual([
      ["mkt", 0, 0],
      ["mkt/mktin", null, 1],
    ]);
    expect((await shown([])).get("mkt")).toMatchObject({ number: 0 });
    // The folder's own level: the pin keeps the head's other bits (2 becomes 3); it was not a mark, so PINNED.
    const x = await run(wk, planNewFolder(efs, wk, { path: ["mkx"] }));
    expect(x).toMatchObject({ outcome: "PINNED", marks: [{ before: 2, after: 3 }] });
    expect((await shown([])).get("mkx")).toMatchObject({ number: 3 });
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

  it("MISUSE: no input; a word not stable until the fold is ruled carries a code", async () => {
    await expect(planNewFolder(efs, wk, undefined as never)).rejects.toMatchObject({
      code: "MISUSE",
    });
    await expect(planFolderMark(efs, wk, undefined as never)).rejects.toMatchObject({
      code: "MISUSE",
    });
    await expect(planNewFolder(efs, wk, { path: ["straße"] })).rejects.toMatchObject({
      code: "MISUSE",
      details: { index: 0, code: "UNSTABLE", rule: "unstable-until-ruled", check: "nfkc-casefold" },
    });
  });
});
