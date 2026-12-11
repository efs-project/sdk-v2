// SPDX-License-Identifier: MIT
// The walk on save (contracts folder-marks.md §7.2, §7.7) in the planners that place data, on the local fixture chain:
// a save at a shared path marks every level of its chain the author does not show yet, the root's included, in the
// same save, and each one is read back with subFolders. Raw heads (a released level is re-marked at its own revision),
// a hidden level left alone and reported, nothing written where every level shows, a tag walks, a save too big for one
// publication puts the walk's parts first (labelled), and `walk: false` writes no marks. Lies: an unknown head state.
import { readFileSync } from "node:fs";
import { pad, toHex } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { createWriter, memoryJournal } from "../../src/actions/index.ts";
import { sequenceEffect } from "../../src/actions/sequence.ts";
import { partStage } from "../../src/actions/stage.ts";
import { ACTION, type ActionData } from "../../src/actions/types.ts";
import { createEfs } from "../../src/client.ts";
import { type Hex, type PrincipalId, ZERO_WORD } from "../../src/core/hex.ts";
import { toJson } from "../../src/core/json.ts";
import {
  planCreateFile,
  planCreateFolder,
  planLinkEntries,
  planMoveEntries,
  planRemoveEntries,
  planRestoreEntries,
} from "../../src/files/entries.ts";
import type { PathRef } from "../../src/files/folders.ts";
import { ledgerViewsAbi } from "../../src/generated/abis.ts";
import { PURPOSES } from "../../src/generated/constants.ts";
import { positionKey } from "../../src/protocol/keys.ts";
import { planFolderMark, planNewFolder } from "../../src/tags/marks.ts";
import { planDeny, planTag } from "../../src/tags/plan.ts";
import { planRepair } from "../../src/tags/repair.ts";
import { ROOT_PLACE, SUBFOLDER, type SubfolderRow, subFolders } from "../../src/tags/subfolders.ts";
import { pathId, topicTypesOf } from "../../src/tags/topics.ts";
import { lyingEfs } from "./lying.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8"));
const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
// Public development accounts (anvil mnemonic), this file's own block (730–739).
const acct = (i: number) =>
  mnemonicToAccount("test test test test test test test test test test test junk", {
    addressIndex: i,
  });
const ann = acct(730);
const ben = acct(731);
const t = topicTypesOf(efs.deployment);
const id = (words: readonly string[]) =>
  (words.length ? pathId(t, words) : ROOT_PLACE).toLowerCase() as Hex;
const path = (...words: string[]): PathRef => ({ kind: "path", words });
const text = (s: string) => new TextEncoder().encode(s);
const journal = memoryJournal();
const writerFor = (a: ReturnType<typeof acct>) =>
  createWriter(efs, { authorizer: { kind: "local", profile: "direct", account: a }, journal });
let wa: Awaited<ReturnType<typeof writerFor>>;
let wb: Awaited<ReturnType<typeof writerFor>>;
let A: PrincipalId;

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
type AnyPlan = {
  status: string;
  parts?: { actions: readonly ActionData[]; effects: readonly { code: string }[] }[];
  review?: unknown;
};
function planned<P extends AnyPlan>(p: P): Extract<P, { status: "PLANNED" }> {
  if (p.status !== "PLANNED") throw new Error(`not planned: ${toJson(p).slice(0, 800)}`);
  return p as Extract<P, { status: "PLANNED" }>;
}
async function run<P extends AnyPlan>(w: typeof wa, p: Promise<P>) {
  const x = planned(await p);
  expect((await w.runSequence(x.parts as never)).state).toBe("COMPLETE");
  return x;
}
/** The marks a plan writes, in order. */
const marksIn = (p: AnyPlan) =>
  (p.parts ?? []).flatMap((x) =>
    x.actions.filter((a) => a.purpose.toLowerCase() === SUBFOLDER.toLowerCase()),
  );
/** A plain statement by `w`. */
async function state(w: typeof wa, actions: ActionData[]) {
  const p = await w.planActions({ actions, bodies: actions.map(() => "0x" as Hex), effects: [] });
  if (p.status !== "PLANNED") throw new Error(`plan: ${p.status}`);
  expect((await w.run(p.plan)).reconcile?.outcome).toBe("COMMITTED");
}
const raw = (kind: number, words: readonly string[], rev: bigint, target?: Hex) =>
  ({
    kind,
    typeId: ZERO_WORD,
    bodyHashOrRecordId: ZERO_WORD,
    purpose: SUBFOLDER,
    subject: id(words.slice(0, -1)),
    role: id(words),
    target: kind === ACTION.BIND ? (target ?? id(words)) : ZERO_WORD,
    expectedRevision: rev,
    saltOrStrength: pad(toHex(0), { size: 32 }),
  }) as ActionData;
/** ann's marked rows in a parent, by word. */
async function shown(parent: readonly string[]): Promise<Map<string, SubfolderRow>> {
  const p = await subFolders(efs, parent.length ? [...parent] : { kind: "root" }, {
    lens: { principals: [A] },
    groups: ["marked"],
  });
  if (p.status !== "PRESENT") throw new Error(toJson(p));
  return new Map(p.rows.map((r) => [r.word, r]));
}
/** Each level of `words` shows in its parent for ann, as a mark of 0 unless pinned. */
async function shownAll(words: readonly string[]) {
  for (let k = 0; k < words.length; k++)
    expect(
      (await shown(words.slice(0, k))).get(words[k] as string),
      words.slice(0, k + 1).join("/"),
    ).toBeDefined();
}

beforeAll(async () => {
  for (const a of [ann, ben]) await rpc("anvil_setBalance", [a.address, "0x56bc75e2d63100000"]);
  wa = await writerFor(ann);
  wb = await writerFor(ben);
  A = efs.lens.principalOf(ann.address);
}, 120_000);

describe("the walk in planCreateFile (fixture)", () => {
  it("a save in a fresh deep path marks every level, the root's included, after the registration, in one publication", async () => {
    const words = ["wsone", "wstwo", "wsthree"];
    const p = planned(
      await planCreateFile(efs, wa, {
        folder: path(...words),
        name: "a.txt",
        content: text("a\n"),
      }),
    );
    expect(p.review).toMatchObject({
      walk: "WALKED",
      hiddenAbove: [],
      parts: 1,
      stages: ["finish"],
    });
    expect(
      p.review.marks.map((m) => [m.child.words.join("/"), m.parent.id, m.before, m.after, m.first]),
    ).toEqual([
      ["wsone", ROOT_PLACE.toLowerCase(), null, 0, true],
      ["wsone/wstwo", id(["wsone"]), null, 0, true],
      ["wsone/wstwo/wsthree", id(["wsone", "wstwo"]), null, 0, true],
    ]);
    // Registrations first (3 pages, 2 path records), then the marks top down, then the file.
    const actions = p.parts.flatMap((x) => x.actions);
    const firstMark = actions.findIndex((a) => a.purpose.toLowerCase() === SUBFOLDER.toLowerCase());
    expect(actions.slice(0, firstMark).every((a) => a.kind === ACTION.PUBLISH)).toBe(true);
    expect(firstMark).toBe(5);
    expect(marksIn(p).map((a) => a.role)).toEqual([
      id(["wsone"]),
      id(["wsone", "wstwo"]),
      id(words),
    ]);
    expect(marksIn(p).every((a) => BigInt(a.saltOrStrength) === 0n)).toBe(true);
    expect(actions.findIndex((a) => a.kind === ACTION.CREATE)).toBeGreaterThan(firstMark + 2);
    // The effects name every mark position (listing sync), beside the file's own.
    expect(p.parts[0]?.effects.map((e) => e.code)).toEqual([
      "folders.mark",
      "folders.mark",
      "folders.mark",
      "files.create",
    ]);
    // The save's effect (what a client's save hold keys on): the file, and each level the walk marks.
    expect(sequenceEffect(p.parts)).toMatchObject({
      kind: "files.create",
      name: "a.txt",
      marks: [
        { place: ROOT_PLACE.toLowerCase(), child: id(["wsone"]) },
        { place: id(["wsone"]), child: id(["wsone", "wstwo"]) },
        { place: id(["wsone", "wstwo"]), child: id(words) },
      ],
    });
    expect((await wa.runSequence(p.parts)).state).toBe("COMPLETE");
    await shownAll(words);
    expect((await shown(["wsone", "wstwo"])).get("wsthree")).toMatchObject({
      pinned: false,
      number: 0,
      empty: false,
    });
  });

  it("every level already shown: the walk reads and writes nothing more", async () => {
    const p = await run(
      wa,
      planCreateFile(efs, wa, {
        folder: path("wsone", "wstwo", "wsthree"),
        name: "b.txt",
        content: text("b\n"),
      }),
    );
    expect(p.review).toMatchObject({ walk: "WALKED", marks: [], hiddenAbove: [] });
    expect(marksIn(p)).toEqual([]);
    // A one-part save that carries decision heads is still its finish (stage, effect and progress text).
    expect(p.review.stages).toEqual(["finish"]);
    expect(p.parts[0]?.effects.map((e) => [e.code, e.args["stage"]])).toEqual([
      ["files.create", "finish"],
    ]);
    expect(p.parts[0]?.effects[0]?.text).toMatch(/^Create b\.txt/);
    // The levels relied on are guarded (each a decision head on the entry's bind), or listed unguarded.
    const levels = [["wsone"], ["wsone", "wstwo"], ["wsone", "wstwo", "wsthree"]];
    const at = (w: readonly string[]) =>
      positionKey(SUBFOLDER, id(w.slice(0, -1)), id(w)).toLowerCase();
    const guarded = new Set(
      p.parts.flatMap((x) => (x.guard ?? []).map((g) => g.position.toLowerCase())),
    );
    if (p.review.unguarded.length === 0)
      for (const w of levels) expect(guarded.has(at(w))).toBe(true);
    else {
      expect(guarded.size).toBe(0);
      expect(p.review.unguarded.map((x) => x.words)).toEqual(levels);
    }
  });

  it("a released level is re-marked from its raw head at its own revision (no E_CAS)", async () => {
    // ann's mark of wsone (revision 1) released by hand.
    await state(wa, [raw(ACTION.RELEASE, ["wsone"], 1n)]);
    expect((await shown([])).has("wsone")).toBe(false);
    const p = await run(
      wa,
      planCreateFile(efs, wa, {
        folder: path("wsone", "wstwo"),
        name: "c.txt",
        content: text("c\n"),
      }),
    );
    expect(
      p.review.marks.map((m) => [m.child.words.join("/"), m.before, m.after, m.first]),
    ).toEqual([["wsone", null, 0, false]]);
    expect(marksIn(p).map((a) => a.expectedRevision)).toEqual([2n]);
    expect((await shown([])).get("wsone")).toMatchObject({ number: 0 });
  });

  it("a yes whose target is not the child is no mark of it: re-bound with 0 at its own revision", async () => {
    // ann's mark of wsodd names another record (wsone's page) instead of its child.
    await run(
      wa,
      planCreateFile(efs, wa, { folder: path("wsodd"), name: "x.txt", content: text("x\n") }),
    );
    await state(wa, [raw(ACTION.BIND, ["wsodd"], 1n, id(["wsone"]))]);
    expect((await shown([])).has("wsodd")).toBe(false);
    const p = await run(
      wa,
      planCreateFile(efs, wa, { folder: path("wsodd"), name: "y.txt", content: text("y\n") }),
    );
    expect(p.review.marks.map((m) => [m.child.words.join("/"), m.before, m.after])).toEqual([
      ["wsodd", 0, 0],
    ]);
    expect((await shown([])).get("wsodd")).toMatchObject({ number: 0 });
  });

  it("a level the author hides is left alone and reported; the levels below are still marked", async () => {
    await run(wa, planFolderMark(efs, wa, { path: ["wshid"], act: "notThis" }));
    const p = await run(
      wa,
      planCreateFile(efs, wa, {
        folder: path("wshid", "wsin"),
        name: "d.txt",
        content: text("d\n"),
      }),
    );
    expect(p.review.hiddenAbove).toEqual([{ words: ["wshid"], id: id(["wshid"]) }]);
    expect(p.review.marks.map((m) => m.child.words.join("/"))).toEqual(["wshid/wsin"]);
    expect((await shown([])).has("wshid")).toBe(false);
    expect((await shown(["wshid"])).has("wsin")).toBe(true);
    // Refused (the name is ann's already): the refusal still says which level above she hides (PM rule 3).
    expect(
      await planCreateFile(efs, wa, {
        folder: path("wshid", "wsin"),
        name: "d.txt",
        content: text("d\n"),
      }),
    ).toMatchObject({
      status: "REFUSED",
      refused: [{ code: "NAME_TAKEN_MINE" }],
      hiddenAbove: [{ words: ["wshid"], id: id(["wshid"]) }],
    });
    // A refused tag there too (nothing new to state).
    await run(
      wa,
      planTag(efs, wa, {
        topic: ["wshid", "wsin"],
        targets: [{ kind: "address", address: ben.address }],
      }),
    );
    expect(
      await planTag(efs, wa, {
        topic: ["wshid", "wsin"],
        targets: [{ kind: "address", address: ben.address }],
      }),
    ).toMatchObject({
      status: "REFUSED",
      refused: [{ code: "UNCHANGED" }],
      hiddenAbove: [{ words: ["wshid"], id: id(["wshid"]) }],
    });
  });

  it("a save too big for one publication: the walk's own parts first, labelled, top level down; the data last", async () => {
    const words = ["wsbig", "wsdeep"];
    const p = planned(
      await planCreateFile(efs, wa, {
        folder: path(...words),
        name: "big.bin",
        content: new Uint8Array(20_000).map((_, i) => (i * 7) & 0xff),
      }),
    );
    expect(p.review.parts).toBeGreaterThan(2);
    const stages = p.parts.map(partStage);
    expect(p.review.stages).toEqual(stages);
    expect(stages[0]).toBe("folders");
    expect(stages[stages.length - 1]).toBe("finish");
    const walkParts = stages.filter((s) => s === "folders").length;
    // the walk's parts carry the registration and the marks only; no later part carries a mark
    for (const x of p.parts.slice(0, walkParts))
      expect(
        x.actions.every(
          (a) => a.kind === ACTION.PUBLISH || a.purpose.toLowerCase() === SUBFOLDER.toLowerCase(),
        ),
      ).toBe(true);
    for (const x of p.parts.slice(walkParts))
      expect(x.actions.some((a) => a.purpose.toLowerCase() === SUBFOLDER.toLowerCase())).toBe(
        false,
      );
    expect(marksIn(p).map((a) => a.role)).toEqual([id(["wsbig"]), id(words)]);
    expect(p.parts[0]?.effects.every((e) => e.code.startsWith("folders."))).toBe(true);
    // The walk's own parts and the data's are one save: its effect is the file's, with the walk's marks.
    expect(sequenceEffect(p.parts)).toMatchObject({
      kind: "files.create",
      marks: [
        { place: ROOT_PLACE.toLowerCase(), child: id(["wsbig"]) },
        { place: id(["wsbig"]), child: id(words) },
      ],
    });
    expect((await wa.runSequence(p.parts)).state).toBe("COMPLETE");
    await shownAll(words);
  });

  it("walk: false writes no marks, and the review says so", async () => {
    const p = await run(
      wa,
      planCreateFile(
        efs,
        wa,
        { folder: path("wsoff", "wsquiet"), name: "e.txt", content: text("e\n") },
        { walk: false },
      ),
    );
    expect(p.review).toMatchObject({ walk: "OFF", marks: [], hiddenAbove: [], unguarded: [] });
    expect(marksIn(p)).toEqual([]);
    expect((await shown([])).has("wsoff")).toBe(false);
  });

  it("a folder parent has no marks: walk NONE", async () => {
    const f = await run(wa, planCreateFolder(efs, wa, { folder: path("wsone"), name: "made" }));
    expect(f.review).toMatchObject({ walk: "WALKED", marks: [] });
    const p = await run(
      wa,
      planCreateFile(efs, wa, { folder: f.review.created, name: "f.txt", content: text("f\n") }),
    );
    expect(p.review).toMatchObject({ walk: "NONE", marks: [] });
    expect(marksIn(p)).toEqual([]);
  });
});

describe("the walk at depth: never a new limit (fixture)", () => {
  it("a second save 130 levels deep plans: the levels nearest the data are guarded as the read set allows, the rest listed unguarded", async () => {
    const words = Array.from({ length: 130 }, (_, i) => `wsd${i}`);
    await run(
      wa,
      planCreateFile(efs, wa, { folder: path(...words), name: "a.txt", content: text("a\n") }),
    );
    const cap = efs.deployment.limits.maxReadSetPositions ?? 128;
    const levels = words.map((_, k) => words.slice(0, k + 1));
    const at = (w: readonly string[]) =>
      positionKey(SUBFOLDER, id(w.slice(0, -1)), id(w)).toLowerCase();
    const check = (p: {
      parts: readonly { guard?: readonly { position: Hex }[] }[];
      review: { unguarded: readonly { words: readonly string[] }[] };
    }) => {
      const guarded = new Set<string>();
      for (const x of p.parts) {
        const named = new Set((x.guard ?? []).map((g) => g.position.toLowerCase()));
        expect(named.size).toBeLessThanOrEqual(cap);
        for (const n of named) guarded.add(n);
      }
      const off = p.review.unguarded.map((u) => u.words.join("/"));
      expect(off.length).toBeGreaterThan(0);
      // the unguarded are the levels farthest from the data (the top), and every level is one or the other
      expect(off).toEqual(levels.slice(0, off.length).map((w) => w.join("/")));
      for (const w of levels.slice(off.length)) expect(guarded.has(at(w)), w.join("/")).toBe(true);
    };
    const f = planned(
      await planCreateFile(efs, wa, {
        folder: path(...words),
        name: "b.txt",
        content: text("b\n"),
      }),
    );
    expect(f.review).toMatchObject({ walk: "WALKED", marks: [] });
    check(f);
    expect((await wa.runSequence(f.parts)).state).toBe("COMPLETE");
    const g = planned(
      await planTag(efs, wa, {
        topic: words,
        targets: [{ kind: "address", address: ben.address }],
      }),
    );
    check(g);
    expect((await wa.runSequence(g.parts)).state).toBe("COMPLETE");
    // A new folder one level below relies on all 130 too (the levels above, beside its own pin).
    const n = planned(await planNewFolder(efs, wa, { path: [...words, "wsdx"] }));
    check(n);
    expect((await wa.runSequence(n.parts)).state).toBe("COMPLETE");
  });
});

describe("the walk in the other entry writers (fixture)", () => {
  it("a move walks its destination", async () => {
    await run(
      wa,
      planCreateFile(efs, wa, { folder: path("wsone"), name: "m.txt", content: text("m\n") }),
    );
    const p = await run(
      wa,
      planMoveEntries(efs, wa, {
        moves: [
          { from: { folder: path("wsone"), name: "m.txt" }, to: { folder: path("wsmv", "wsto") } },
        ],
      }),
    );
    expect(p.review).toMatchObject({ walk: "WALKED" });
    expect(p.review.marks.map((m) => m.child.words.join("/"))).toEqual(["wsmv", "wsmv/wsto"]);
    await shownAll(["wsmv", "wsto"]);
  });

  // The source empties, so the cascade (§7.5) would take its mark back. A plan of more than one publication carries
  // no release (it would rely on a read from before the earlier parts landed): the cascade continues, and planRepair
  // takes the source's mark back from a fresh read once the move has landed. At both caps.
  it.each([
    { cap: 2_000_000n, src: "wsmsrc", dst: "wsmd" },
    { cap: 1_500_000n, src: "wsmsrt", dst: "wsmdt" },
  ])(
    "a move over several parts (cap $cap): each part carries the decision heads of the levels its own entries rely on, and the cascade continues after it",
    async ({ cap, src, dst }) => {
      // Both destinations already show for ann (every level a yes): the move writes no mark and relies on them all.
      const [one, two] = [`${dst}one`, `${dst}two`];
      for (const w of [one, two])
        await run(
          wa,
          planCreateFile(efs, wa, { folder: path(dst, w), name: "k.txt", content: text("k\n") }),
        );
      const names = Array.from({ length: 6 }, (_, i) => `m${i}.txt`);
      for (const name of names)
        await run(
          wa,
          planCreateFile(efs, wa, { folder: path(src), name, content: text(`${name}\n`) }),
        );
      const to = (i: number) => path(dst, i < 3 ? one : two);
      const p = planned(
        await planMoveEntries(
          efs,
          wa,
          {
            moves: names.map((name, i) => ({
              from: { folder: path(src), name },
              to: { folder: to(i) },
            })),
          },
          { txGasCap: cap },
        ),
      );
      expect(p.review).toMatchObject({ walk: "WALKED", marks: [] });
      expect(p.parts.length).toBeGreaterThan(1);
      const c = p.review.cascade;
      expect(c?.releases).toEqual([]);
      expect(c?.continues.map((x) => x.words)).toEqual([[src]]);
      expect(c?.remaining).toEqual({ releases: 1, steps: null });
      const at = (w: readonly string[]) =>
        positionKey(SUBFOLDER, id(w.slice(0, -1)), id(w)).toLowerCase();
      let parts = 0;
      for (const x of p.parts) {
        const binds = x.actions.filter(
          (a) =>
            a.kind === ACTION.BIND && a.purpose.toLowerCase() === PURPOSES.folder.toLowerCase(),
        );
        const into = new Set(binds.map((a) => a.subject.toLowerCase()));
        const named = new Set((x.guard ?? []).map((g) => g.position.toLowerCase()));
        if (into.size === 0) continue;
        parts++;
        // every level above each of the part's own destinations, guarded in this part
        expect(named.has(at([dst]))).toBe(true);
        for (const [w, f] of [
          [one, id([dst, one])],
          [two, id([dst, two])],
        ] as const)
          expect(named.has(at([dst, w])), `part with ${[...into]}`).toBe(into.has(f));
      }
      expect(parts).toBeGreaterThan(1);
      // No part releases a mark.
      expect(
        p.parts.some((x) =>
          x.actions.some(
            (a) => a.kind === ACTION.RELEASE && a.purpose.toLowerCase() === SUBFOLDER.toLowerCase(),
          ),
        ),
      ).toBe(false);
      expect((await wa.runSequence(p.parts)).state).toBe("COMPLETE");
      await shownAll([dst, one]);
      await shownAll([dst, two]);
      // The emptied source still shows, until the next step: planRepair there, from a fresh read, one publication.
      expect((await shown([])).has(src)).toBe(true);
      const r = await planRepair(efs, wa, {
        path: [src],
        after: { marks: [], cascade: c ?? null },
      });
      if (r.status !== "PLANNED") throw new Error(toJson(r));
      expect(r.parts).toHaveLength(1);
      expect(r.review.cascade?.releases.map((x) => x.child.words)).toEqual([[src]]);
      expect((await wa.runSequence(r.parts)).state).toBe("COMPLETE");
      expect((await shown([])).has(src)).toBe(false);
    },
  );

  it("a link walks its place", async () => {
    const f = await run(
      wa,
      planCreateFile(efs, wa, { folder: path("wsone"), name: "l.txt", content: text("l\n") }),
    );
    const p = await run(
      wa,
      planLinkEntries(efs, wa, {
        entries: [{ folder: path("wslink"), name: "l.txt", target: f.review.file }],
        lens: { principals: [A] },
      }),
    );
    expect(p.review.marks.map((m) => m.child.words.join("/"))).toEqual(["wslink"]);
    await shownAll(["wslink"]);
  });

  it("a restore walks its place again", async () => {
    // Saved without the walk, so the level was never marked; removed; restored with it.
    await run(
      wa,
      planCreateFile(
        efs,
        wa,
        { folder: path("wsrest"), name: "r.txt", content: text("r\n") },
        { walk: false },
      ),
    );
    await run(
      wa,
      planRemoveEntries(efs, wa, { entries: [{ folder: path("wsrest"), name: "r.txt" }] }),
    );
    expect((await shown([])).has("wsrest")).toBe(false);
    const p = await run(
      wa,
      planRestoreEntries(efs, wa, { entries: [{ folder: path("wsrest"), name: "r.txt" }] }),
    );
    expect(p.review.marks.map((m) => [m.child.words.join("/"), m.before, m.first])).toEqual([
      ["wsrest", null, true],
    ]);
    await shownAll(["wsrest"]);
  });
});

describe("the walk in planTag (fixture)", () => {
  it("a tag at a shared path is data in it (TAGS_ARE_DATA_INSIDE): it walks", async () => {
    const p = await run(
      wa,
      planTag(efs, wa, {
        topic: ["wstag", "wscats"],
        targets: [{ kind: "address", address: ben.address }],
      }),
    );
    expect(p.review).toMatchObject({ walk: "WALKED", hiddenAbove: [], stages: ["finish"] });
    expect(p.review.marks.map((m) => [m.child.words.join("/"), m.after, m.first])).toEqual([
      ["wstag", 0, true],
      ["wstag/wscats", 0, true],
    ]);
    // registration, the marks, then the tag
    const kinds = p.parts.flatMap((x) => x.actions.map((a) => a.purpose.toLowerCase()));
    const tagAt = kinds.findIndex((k) => k !== ZERO_WORD && k !== SUBFOLDER.toLowerCase());
    expect(kinds.lastIndexOf(SUBFOLDER.toLowerCase())).toBeLessThan(tagAt);
    expect(sequenceEffect(p.parts)).toMatchObject({
      kind: "tags.tag",
      topic: id(["wstag", "wscats"]),
      marks: [
        { place: ROOT_PLACE.toLowerCase(), child: id(["wstag"]) },
        { place: id(["wstag"]), child: id(["wstag", "wscats"]) },
      ],
    });
    await shownAll(["wstag", "wscats"]);
    expect((await shown(["wstag"])).get("wscats")).toMatchObject({ empty: false });
    // Tagged again: every level shows, so no mark; each level relied on rides as a guarded head on the tag.
    const again = planned(
      await planTag(efs, wa, {
        topic: ["wstag", "wscats"],
        targets: [{ kind: "address", address: ann.address }],
      }),
    );
    expect(again.review).toMatchObject({ walk: "WALKED", marks: [], unguarded: [] });
    const named = new Set(
      again.parts.flatMap((x) => (x.guard ?? []).map((g) => g.position.toLowerCase())),
    );
    for (const w of [["wstag"], ["wstag", "wscats"]])
      expect(named.has(positionKey(SUBFOLDER, id(w.slice(0, -1)), id(w)).toLowerCase())).toBe(true);
  });

  it("a not this is no data: no walk", async () => {
    const p = await run(
      wb,
      planDeny(efs, wb, {
        topic: ["wsno", "wsthere"],
        targets: [{ kind: "address", address: ann.address }],
      }),
    );
    expect(p.review).toMatchObject({ walk: "NONE", marks: [] });
    expect(marksIn(p)).toEqual([]);
  });

  it("walk: false: a tag writes no marks", async () => {
    const p = await run(
      wb,
      planTag(
        efs,
        wb,
        { topic: ["wstagoff"], targets: [{ kind: "address", address: ann.address }] },
        { walk: false },
      ),
    );
    expect(p.review).toMatchObject({ walk: "OFF", marks: [] });
    expect(marksIn(p)).toEqual([]);
  });
});

describe("the walk: an endpoint that lies (fixture)", () => {
  it("a mark head in a state this SDK does not know: nothing is planned", async () => {
    // Every output kept (heads has two): the lie is the state alone, at the levels ann has stated (revision > 0).
    const e = lyingEfs(fixture.rpcUrl, deployment, ledgerViewsAbi, "heads", (out) => {
      const [hs, ...rest] = out as [{ state: number; revision: bigint }[], ...unknown[]];
      return [hs.map((h) => (h.revision > 0n ? { ...h, state: 4 } : h)), ...rest];
    });
    const w = await createWriter(e, {
      authorizer: { kind: "local", profile: "direct", account: ann },
      journal: memoryJournal(),
    });
    expect(
      await planTag(e, w, {
        topic: ["wsone", "wstwo"],
        targets: [{ kind: "address", address: ben.address }],
      }),
    ).toMatchObject({
      status: "UNKNOWN",
      reason: { detail: "a mark head in a state this SDK does not know (4)" },
    });
  });
});
