// SPDX-License-Identifier: MIT
// The cascade (folder-marks.md §7.4, §7.5) on the local fixture chain: a removal, a move, an untag and an unpin each
// carry, in their own publication, the release of the author's walk marks of folders they leave empty, level by level,
// stopping at data, a pin, or anything it does not know. Each is run and read back with subFolders.
import { readFileSync } from "node:fs";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { createWriter, memoryJournal } from "../../src/actions/index.ts";
import { sequenceEffect } from "../../src/actions/sequence.ts";
import { ACTION, type ActionData } from "../../src/actions/types.ts";
import { createEfs } from "../../src/client.ts";
import type { Hex, PrincipalId } from "../../src/core/hex.ts";
import { toJson } from "../../src/core/json.ts";
import { planCreateFile, planMoveEntries, planRemoveEntries } from "../../src/files/entries.ts";
import { listFolder, type PathRef } from "../../src/files/folders.ts";
import { ledgerViewsAbi, topicLookupReaderAbi } from "../../src/generated/abis.ts";
import { PURPOSES } from "../../src/generated/constants.ts";
import { positionKey } from "../../src/protocol/keys.ts";
import { markAction, planFolderMark, planNewFolder, unmarkAction } from "../../src/tags/marks.ts";
import { planTag, planUntag } from "../../src/tags/plan.ts";
import { planRemoveMine } from "../../src/tags/removemine.ts";
import { folderChain, planRepair } from "../../src/tags/repair.ts";
import { ROOT_PLACE, SUBFOLDER, subFolders } from "../../src/tags/subfolders.ts";
import { pathId, topicTypesOf } from "../../src/tags/topics.ts";
import { lyingEfs } from "./lying.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8"));
const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
// Public development accounts (anvil mnemonic), this file's block: 740-749.
const acct = (i: number) =>
  mnemonicToAccount("test test test test test test test test test test test junk", {
    addressIndex: i,
  });
const ann = acct(740);
const ben = acct(741);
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
let B: PrincipalId;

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
type AnyPlan = { status: string; parts?: unknown[]; review?: unknown };
function planned<P extends AnyPlan>(p: P): P & { status: "PLANNED"; parts: never[] } {
  if (p.status !== "PLANNED") throw new Error(`not planned: ${toJson(p).slice(0, 800)}`);
  return p as never;
}
async function run<P extends AnyPlan>(w: typeof wa, p: Promise<P>) {
  const x = planned(await p);
  expect((await w.runSequence(x.parts)).state).toBe("COMPLETE");
  return x as P & { status: "PLANNED" };
}
/** Plain statements by `w`. */
async function state(w: typeof wa, actions: ActionData[]) {
  const p = await w.planActions({ actions, bodies: actions.map(() => "0x" as Hex), effects: [] });
  if (p.status !== "PLANNED") throw new Error(`plan: ${p.status}`);
  expect((await w.run(p.plan)).reconcile?.outcome).toBe("COMMITTED");
}
/** Walk marks (number 0), first statements, for every level of a path: what the walk on save writes. */
const walkMarks = (words: readonly string[]) =>
  words.map((_, k) => markAction(id(words.slice(0, k)), id(words.slice(0, k + 1)), 0n, 0));
/** The words shown under `parent` for one author's Lens. */
async function shown(who: PrincipalId, parent: readonly string[]): Promise<Map<string, number>> {
  const p = await subFolders(efs, parent.length ? [...parent] : { kind: "root" }, {
    lens: { principals: [who] },
    groups: ["marked"],
    counts: false,
  });
  if (p.status !== "PRESENT") throw new Error(toJson(p));
  return new Map(p.rows.map((r) => [r.word, r.number as number]));
}
/** A file saved at a shared path: its save walks (every level shown for its author), unless `walk` is false. */
const file = (w: typeof wa, words: string[], name: string, walk = true) =>
  run(
    w,
    planCreateFile(
      efs,
      w,
      { folder: path(...words), name, content: text(`${name}\n`) },
      walk ? {} : { walk: false },
    ),
  );
/**
 * A series' parts as a sequence takes them: each part's units cover its actions exactly (a re-split cuts between
 * them), and each folder mark is named by one folders.mark effect, never twice.
 */
function seriesShape(parts: readonly unknown[]) {
  for (const x of parts as {
    actions: ActionData[];
    effects: { code: string; args: Record<string, string> }[];
    units?: { actions: number }[];
  }[]) {
    if (x.units) expect(x.units.reduce((t, u) => t + u.actions, 0)).toBe(x.actions.length);
    const marks = x.actions.filter((a) => a.purpose.toLowerCase() === SUBFOLDER.toLowerCase());
    const named = x.effects.filter((e) => e.code === "folders.mark");
    if (named.length) expect(named).toHaveLength(marks.length);
  }
}
/**
 * Finish a cascade that continues: planRepair at each level it names, again and again from fresh reads, one
 * publication each, until nothing is left (UNCHANGED or NOTHING_TO_REPAIR). Returns the repairs sent.
 */
async function finish(c: { continues: readonly { words: readonly string[] }[] }): Promise<number> {
  const todo = c.continues.map((x) => [...x.words]);
  let sent = 0;
  while (todo.length) {
    const words = todo.shift() as string[];
    const r = await planRepair(efs, wa, { path: words });
    if (r.status === "REFUSED") continue;
    if (r.status !== "PLANNED") throw new Error(toJson(r));
    expect(r.parts).toHaveLength(1);
    expect((await wa.runSequence(r.parts)).state).toBe("COMPLETE");
    sent++;
    for (const x of r.review.cascade?.continues ?? []) todo.push([...x.words]);
  }
  return sent;
}
const released = (r: { releases: readonly { child: { words: readonly string[] } }[] }) =>
  r.releases.map((x) => x.child.words.join("/"));
const stops = (r: { stops: readonly { words: readonly string[]; why: string }[] }) =>
  r.stops.map((x) => [x.words.join("/"), x.why]);

beforeAll(async () => {
  for (const a of [ann, ben]) await rpc("anvil_setBalance", [a.address, "0x56bc75e2d63100000"]);
  wa = await writerFor(ann);
  wb = await writerFor(ben);
  A = efs.lens.principalOf(ann.address);
  B = efs.lens.principalOf(ben.address);
}, 120_000);

describe("the cascade on removal (fixture)", () => {
  it("emptying a walk-marked folder releases its mark and its empty parents', up to the first level with data", async () => {
    const deep = ["cz1", "cz2", "cz3"];
    await file(wa, deep, "a.txt");
    await file(wa, ["cz1"], "top.txt");
    // ben marks the same chain: his marks are his, never touched.
    await state(wb, walkMarks(deep));
    expect((await shown(A, ["cz1"])).get("cz2")).toBe(0);

    const p = await run(
      wa,
      planRemoveEntries(efs, wa, { entries: [{ folder: path(...deep), name: "a.txt" }] }),
    );
    const c = p.review.cascade;
    if (!c) throw new Error("no cascade in the review");
    expect(released(c)).toEqual(["cz1/cz2/cz3", "cz1/cz2"]);
    expect(stops(c)).toEqual([["cz1", "DATA"]]);
    expect(c.releases.every((x) => x.before === 0 && x.after === null)).toBe(true);
    expect(c.unguarded).toEqual([]);
    // The save's effect (what a save hold keys on): the removal, and each mark the cascade releases.
    expect(sequenceEffect(p.parts)).toMatchObject({
      kind: "files.remove",
      marks: [
        { place: id(["cz1", "cz2"]), child: id(deep) },
        { place: id(["cz1"]), child: id(["cz1", "cz2"]) },
      ],
    });
    // One publication: the removal and the releases.
    expect(p.parts).toHaveLength(1);
    // Read back: gone for ann below cz1, cz1 still shown (it holds top.txt); ben's untouched.
    expect((await shown(A, ["cz1", "cz2"])).has("cz3")).toBe(false);
    expect((await shown(A, ["cz1"])).has("cz2")).toBe(false);
    expect((await shown(A, [])).get("cz1")).toBe(0);
    expect((await shown(B, ["cz1"])).get("cz2")).toBe(0);
    expect((await shown(B, ["cz1", "cz2"])).get("cz3")).toBe(0);
  });

  it("the last entry anywhere in the chain: the releases reach the root", async () => {
    const deep = ["cr1", "cr2"];
    await file(wa, deep, "only.txt");
    const p = await run(
      wa,
      planRemoveEntries(efs, wa, { entries: [{ folder: path(...deep), name: "only.txt" }] }),
    );
    expect(released(p.review.cascade as never)).toEqual(["cr1/cr2", "cr1"]);
    expect(stops(p.review.cascade as never)).toEqual([["", "ROOT"]]);
    expect((await shown(A, [])).has("cr1")).toBe(false);
  });

  it("a path deeper than one publication's room: the releases are an ordered series of parts, deepest first; it lands, every level released", async () => {
    // 72 levels: more releases than one publication holds (64 actions, 64 binds), and depth never refuses.
    const deep = Array.from({ length: 72 }, (_, k) => `ctd${k}`);
    await file(wa, deep, "deep.txt");
    const p = await planned(
      await planRemoveEntries(efs, wa, {
        entries: [{ folder: path(...deep), name: "deep.txt" }],
      }),
    );
    const c = p.review.cascade as NonNullable<typeof p.review.cascade>;
    expect(released(c)).toEqual(deep.map((_, k) => deep.slice(0, deep.length - k).join("/")));
    expect(stops(c)).toEqual([["", "ROOT"]]);
    expect(p.parts.length).toBeGreaterThan(1);
    // The removal rides in the first part with the deepest releases; the later parts hold releases only, in order.
    const actionsOf = p.parts as unknown as { actions: ActionData[] }[];
    const roles = actionsOf.map((x) =>
      x.actions
        .filter((a) => a.purpose.toLowerCase() === SUBFOLDER.toLowerCase())
        .map((a) => a.role),
    );
    expect(roles.flat()).toEqual(deep.map((_, k) => id(deep.slice(0, deep.length - k))));
    expect(
      actionsOf
        .slice(1)
        .every((x) =>
          x.actions.every(
            (a) => a.kind === ACTION.RELEASE && a.purpose.toLowerCase() === SUBFOLDER.toLowerCase(),
          ),
        ),
    ).toBe(true);
    expect(sequenceEffect(p.parts)).toMatchObject({ kind: "files.remove" });
    seriesShape(p.parts);
    expect((await wa.runSequence(p.parts)).state).toBe("COMPLETE");
    const after = await folderChain(efs, deep, { me: ann.address });
    if (after.status !== "PRESENT") throw new Error(toJson(after));
    expect(after.levels.every((l) => l.mine === "released")).toBe(true);
    expect((await shown(A, [])).has("ctd0")).toBe(false);
  }, 300_000);

  it("every other cascade at 72 levels plans as a series and lands, every level released: untag, unpin, remove-mine", async () => {
    const chainOf = (w: string) => Array.from({ length: 72 }, (_, k) => `${w}${k}`);
    const allReleased = async (words: readonly string[]) => {
      const c = await folderChain(efs, words, { me: ann.address });
      if (c.status !== "PRESENT") throw new Error(toJson(c));
      expect(c.levels.map((l) => l.mine)).toEqual(words.map(() => "released"));
    };
    // untag of the last tag at a 72-level topic (its tag save walked every level).
    const tw = chainOf("cdt");
    const tagged = await planTag(efs, wa, {
      topic: tw,
      targets: [{ kind: "address", address: ben.address }],
    });
    if (tagged.status !== "PLANNED") throw new Error(toJson(tagged));
    expect((await wa.runSequence(tagged.parts)).state).toBe("COMPLETE");
    const u = planned(
      await planUntag(efs, wa, { topic: tw, targets: [{ kind: "address", address: ben.address }] }),
    );
    expect(u.parts.length).toBeGreaterThan(1);
    expect(released(u.review.cascade as never)).toHaveLength(72);
    expect(sequenceEffect(u.parts)).toMatchObject({ kind: "tags.untag" });
    seriesShape(u.parts);
    expect((await wa.runSequence(u.parts)).state).toBe("COMPLETE");
    await allReleased(tw);
    // unpin of a 72-level New folder: its own release, then the cascade from its parent.
    const pw = chainOf("cdp");
    await run(wa, planNewFolder(efs, wa, { path: pw }));
    const q = planned(await planFolderMark(efs, wa, { path: pw, act: "unmark" }));
    expect(q.parts.length).toBeGreaterThan(1);
    expect(released(q.review.cascade as never)).toHaveLength(71);
    seriesShape(q.parts);
    expect((await wa.runSequence(q.parts)).state).toBe("COMPLETE");
    await allReleased(pw);
    // remove-mine at a 72-level folder: the file, the folder's own mark, the cascade.
    const mw = chainOf("cdm");
    await file(wa, mw, "m.txt");
    const m = planned(await planRemoveMine(efs, wa, { path: mw }));
    expect(m.parts.length).toBeGreaterThan(1);
    expect(m.review).toMatchObject({ more: false, kept: [] });
    expect(released(m.review.cascade as never)).toHaveLength(71);
    seriesShape(m.parts);
    expect((await wa.runSequence(m.parts)).state).toBe("COMPLETE");
    await allReleased(mw);
  }, 300_000);

  it("a series cut after its first part: the readers accept the state, and planRepair finishes it from what the chain holds", async () => {
    const deep = Array.from({ length: 72 }, (_, k) => `ctc${k}`);
    await file(wa, deep, "cut.txt");
    const p = await planned(
      await planRemoveEntries(efs, wa, { entries: [{ folder: path(...deep), name: "cut.txt" }] }),
    );
    expect(p.parts.length).toBeGreaterThan(1);
    const n = (p.parts as unknown as { actions: ActionData[] }[])[0]?.actions.filter(
      (a) => a.purpose.toLowerCase() === SUBFOLDER.toLowerCase(),
    ).length as number;
    expect(n).toBeGreaterThan(0);
    // Only the first part lands.
    expect((await wa.runSequence([p.parts[0]] as never)).state).toBe("COMPLETE");
    // Every mark released is deeper than every mark standing: the deepest one standing shows an empty folder.
    const cut = await folderChain(efs, deep, { me: ann.address });
    if (cut.status !== "PRESENT") throw new Error(toJson(cut));
    expect(cut.levels.map((l) => l.mine)).toEqual(
      deep.map((_, k) => (k < deep.length - n ? "walk" : "released")),
    );
    expect(cut).toMatchObject({ dataAt: false, repair: false });
    const top = deep.slice(0, deep.length - n);
    expect((await shown(A, top.slice(0, -1))).get(top.at(-1) as string)).toBe(0);
    // Planned again from the chain: planRepair at the place takes back the rest, the cascade from the deepest level
    // still marked.
    const rest = planned(await planRepair(efs, wa, { path: deep }));
    expect(rest.review).toMatchObject({ kind: "efs.folderRepairReview", walk: "NONE", marks: [] });
    const rc = rest.review.cascade as NonNullable<typeof rest.review.cascade>;
    expect(released(rc)).toEqual(top.map((_, k) => top.slice(0, top.length - k).join("/")));
    expect(stops(rc)).toEqual([["", "ROOT"]]);
    expect((await wa.runSequence(rest.parts)).state).toBe("COMPLETE");
    const done = await folderChain(efs, deep, { me: ann.address });
    if (done.status !== "PRESENT") throw new Error(toJson(done));
    expect(done.levels.every((l) => l.mine === "released")).toBe(true);
    expect((await shown(A, [])).has("ctc0")).toBe(false);
    // Nothing left: NOTHING_TO_REPAIR.
    expect(await planRepair(efs, wa, { path: deep })).toMatchObject({
      status: "REFUSED",
      code: "NOTHING_TO_REPAIR",
    });
  }, 300_000);

  it("a pinned folder stays: the cascade stops there, and the pin is guarded as a head it decided on", async () => {
    // cp1 walk-marked, cp1/cp2 pinned (New folder), cp1/cp2/cp3 walk-marked by its file's save.
    await run(wa, planNewFolder(efs, wa, { path: ["cp1", "cp2"] }));
    await file(wa, ["cp1", "cp2", "cp3"], "f.txt");
    const p = await run(
      wa,
      planRemoveEntries(efs, wa, {
        entries: [{ folder: path("cp1", "cp2", "cp3"), name: "f.txt" }],
      }),
    );
    const c = p.review.cascade as NonNullable<typeof p.review.cascade>;
    expect(released(c)).toEqual(["cp1/cp2/cp3"]);
    expect(stops(c)).toEqual([["cp1/cp2", "PINNED"]]);
    // The guard: the release's own head (written) and the pin's (read), on the publication.
    const pin = positionKey(SUBFOLDER, id(["cp1"]), id(["cp1", "cp2"])).toLowerCase();
    const guards = (p.parts as unknown as { guard?: { position: Hex; term: string }[] }[]).flatMap(
      (x) => x.guard ?? [],
    );
    expect(guards.find((g) => g.position === pin)?.term).toMatch(/twoWords|oneWord/);
    expect((await shown(A, ["cp1"])).get("cp2")).toBe(1);
    expect((await shown(A, ["cp1", "cp2"])).has("cp3")).toBe(false);
  });

  it("a removal at a created folder or with no marks: no cascade review, or one that stops at once", async () => {
    // No walk marks at all: the cascade reaches the place, finds it empty, and stops at the never-set mark.
    await file(wa, ["cn1"], "x.txt", false);
    const p = await run(
      wa,
      planRemoveEntries(efs, wa, { entries: [{ folder: path("cn1"), name: "x.txt" }] }),
    );
    expect(p.review.cascade).toMatchObject({ releases: [] });
    expect(stops(p.review.cascade as never)).toEqual([["cn1", "NEVER_MARKED"]]);
  });

  it("an unknown count stops the cascade (an endpoint that says a count is not complete): nothing released", async () => {
    const deep = ["cu1", "cu2"];
    await file(wa, deep, "u.txt");
    const e = lyingEfs(fixture.rpcUrl, deployment, topicLookupReaderAbi, "entryCount", (out) => {
      const o = [...out];
      o[1] = 2; // coverage PARTIAL: every other output kept
      return o;
    });
    const w = await createWriter(e, {
      authorizer: { kind: "local", profile: "direct", account: ann },
      journal: memoryJournal(),
    });
    const p = planned(
      await planRemoveEntries(e, w, { entries: [{ folder: path(...deep), name: "u.txt" }] }),
    );
    expect(p.review.cascade).toMatchObject({ releases: [] });
    expect(stops(p.review.cascade as never)).toEqual([["cu1/cu2", "COUNT_UNKNOWN"]]);
    expect(p.parts.flatMap((x: { actions: unknown[] }) => x.actions)).toHaveLength(1);
  });

  it("a yes whose target is not the child is not a mark: the cascade stops there", async () => {
    const deep = ["cx1", "cx2"];
    await file(wa, deep, "x.txt");
    // ann's yes at (cx1, cx2), bound again naming cx1 as its target: no mark of cx2.
    await state(wa, [{ ...markAction(id(["cx1"]), id(deep), 1n, 0), target: id(["cx1"]) }]);
    const p = await run(
      wa,
      planRemoveEntries(efs, wa, { entries: [{ folder: path(...deep), name: "x.txt" }] }),
    );
    expect(p.review.cascade).toMatchObject({ releases: [] });
    expect(stops(p.review.cascade as never)).toEqual([["cx1/cx2", "NOT_A_MARK"]]);
  });
});

describe("the cascade on a move and an untag (fixture)", () => {
  it("a deep move into a deep folder: the walk's decision heads and the removal's guard are in the group before the releases are fitted; it plans and lands", async () => {
    // ann has /cmv-d0/…/cmv-d39/keep.txt and moves /cmv-s0/…/cmv-s71/f.txt into it: about 40 decision heads ride on
    // the destination's bind, beside the source's releases, in one group.
    const dst = Array.from({ length: 40 }, (_, k) => `cmv-d${k}`);
    const src = Array.from({ length: 72 }, (_, k) => `cmv-s${k}`);
    await file(wa, dst, "keep.txt");
    await file(wa, src, "f.txt");
    const p = planned(
      await planMoveEntries(efs, wa, {
        moves: [{ from: { folder: path(...src), name: "f.txt" }, to: { folder: path(...dst) } }],
      }),
    );
    expect((await wa.runSequence(p.parts)).state).toBe("COMPLETE");
    expect((await shown(A, dst.slice(0, -1))).has(dst.at(-1) as string)).toBe(true);
    // What the group had no room for is finished by planRepair, one publication at a time, from fresh reads.
    await finish(p.review.cascade as NonNullable<typeof p.review.cascade>);
    const c = await folderChain(efs, src, { me: ann.address });
    if (c.status !== "PRESENT") throw new Error(toJson(c));
    expect(c.levels.every((l) => l.mine === "released")).toBe(true);
  }, 300_000);

  it("a move out of a folder releases its mark; the destination's level stops it", async () => {
    await file(wa, ["cm1", "cm2"], "m.txt");
    const p = await run(
      wa,
      planMoveEntries(efs, wa, {
        moves: [
          { from: { folder: path("cm1", "cm2"), name: "m.txt" }, to: { folder: path("cm1") } },
        ],
      }),
    );
    const c = p.review.cascade as NonNullable<typeof p.review.cascade>;
    expect(released(c)).toEqual(["cm1/cm2"]);
    expect(stops(c)).toEqual([["cm1", "DATA_PLACED"]]);
    expect((await shown(A, ["cm1"])).has("cm2")).toBe(false);
    expect((await shown(A, [])).get("cm1")).toBe(0);
  });

  it("a rename in place leaves the folder as it is", async () => {
    await file(wa, ["cn2"], "old.txt");
    const p = await run(
      wa,
      planMoveEntries(efs, wa, {
        moves: [{ from: { folder: path("cn2"), name: "old.txt" }, to: { name: "new.txt" } }],
      }),
    );
    expect(p.review.cascade).toMatchObject({ releases: [] });
    expect(stops(p.review.cascade as never)).toEqual([["cn2", "DATA_PLACED"]]);
    expect((await shown(A, [])).get("cn2")).toBe(0);
  });

  it("untag of the last tag in a folder releases the walk marks (a tag is data inside)", async () => {
    const words = ["ct1", "ct2"];
    const tagged = await planTag(efs, wa, {
      topic: words,
      targets: [{ kind: "address", address: ben.address }],
    });
    if (tagged.status !== "PLANNED") throw new Error(toJson(tagged));
    expect((await wa.runSequence(tagged.parts)).state).toBe("COMPLETE");
    const p = await run(
      wa,
      planUntag(efs, wa, { topic: words, targets: [{ kind: "address", address: ben.address }] }),
    );
    expect(released(p.review.cascade as never)).toEqual(["ct1/ct2", "ct1"]);
    expect(sequenceEffect(p.parts)).toMatchObject({
      kind: "tags.untag",
      topic: id(words),
      marks: [
        { place: id(["ct1"]), child: id(words) },
        { place: id([]), child: id(["ct1"]) },
      ],
    });
    expect((await shown(A, [])).has("ct1")).toBe(false);
  });
});

describe("unpin's cascade (fixture)", () => {
  it("unpin with no data releases the folder and cascades from its parent", async () => {
    await run(wa, planNewFolder(efs, wa, { path: ["cq1", "cq2"] }));
    const p = await run(wa, planFolderMark(efs, wa, { path: ["cq1", "cq2"], act: "unmark" }));
    expect(p.review).toMatchObject({ unpin: "RELEASED", dataInside: false });
    expect(released(p.review.cascade as never)).toEqual(["cq1"]);
    expect(stops(p.review.cascade as never)).toEqual([["", "ROOT"]]);
    expect(p.kind).toBe("efs.folderMarkPlan");
    // The unpin's release and the cascade's, each named.
    expect(sequenceEffect(p.parts)).toEqual({
      kind: "folders.mark",
      marks: [
        { place: id(["cq1"]), child: id(["cq1", "cq2"]) },
        { place: id([]), child: id(["cq1"]) },
      ],
    });
    expect(p.parts).toHaveLength(1);
    expect((await shown(A, [])).has("cq1")).toBe(false);
  });

  it("unpin of a top-level folder: the cascade has nowhere to go", async () => {
    await run(wa, planNewFolder(efs, wa, { path: ["cq3"] }));
    const p = await run(wa, planFolderMark(efs, wa, { path: ["cq3"], act: "unmark" }));
    expect(p.review.cascade).toMatchObject({ releases: [], stops: [{ words: [], why: "ROOT" }] });
  });

  it("unpin where the parent holds other data: the parent stays", async () => {
    await run(wa, planNewFolder(efs, wa, { path: ["cq4", "cq5"] }));
    await file(wa, ["cq4"], "keep.txt");
    const p = await run(wa, planFolderMark(efs, wa, { path: ["cq4", "cq5"], act: "unmark" }));
    expect(released(p.review.cascade as never)).toEqual([]);
    expect(stops(p.review.cascade as never)).toEqual([["cq4", "DATA"]]);
    expect((await shown(A, [])).get("cq4")).toBe(0);
  });

  it("unpin under a pinned parent: the pin joins the guard; with the guard off it is named once, in the cascade's list", async () => {
    await run(wa, planNewFolder(efs, wa, { path: ["cpq1"] }));
    await run(wa, planNewFolder(efs, wa, { path: ["cpq1", "cpq2"] }));
    const pin = positionKey(SUBFOLDER, ROOT_PLACE, id(["cpq1"])).toLowerCase();
    const off = await createWriter(efs, {
      authorizer: { kind: "local", profile: "direct", account: ann },
      journal: memoryJournal(),
      guard: "never",
    });
    const u = planned(await planFolderMark(efs, off, { path: ["cpq1", "cpq2"], act: "unmark" }));
    expect(u.review.unguarded).toEqual([]);
    expect(u.review.cascade).toMatchObject({
      releases: [],
      stops: [{ words: ["cpq1"], why: "PINNED" }],
      unguarded: [{ words: ["cpq1"], id: id(["cpq1"]), position: pin }],
    });
    const p = await run(wa, planFolderMark(efs, wa, { path: ["cpq1", "cpq2"], act: "unmark" }));
    expect(p.review.unguarded).toEqual([]);
    expect((p.review.cascade as NonNullable<typeof p.review.cascade>).unguarded).toEqual([]);
    const guards = (p.parts as unknown as { guard?: { position: Hex; term: string }[] }[]).flatMap(
      (x) => x.guard ?? [],
    );
    expect(guards.map((g) => g.position).sort()).toEqual(
      [positionKey(SUBFOLDER, id(["cpq1"]), id(["cpq1", "cpq2"])).toLowerCase(), pin].sort(),
    );
    expect((await shown(A, [])).get("cpq1")).toBe(1);
  });
});

describe("remove what is mine in a folder (fixture)", () => {
  const X = ["rmp", "rm1"];
  const actionsOf = (p: { parts: { actions: ActionData[] }[] }) =>
    p.parts.flatMap((x) => x.actions);

  it("releases entries, tags and marks deepest first, the folder's own mark last, then the cascade; another author's stay", async () => {
    await run(wa, planNewFolder(efs, wa, { path: X }));
    await run(wa, planNewFolder(efs, wa, { path: [...X, "rm4"] }));
    await file(wa, X, "a.txt");
    await file(wa, [...X, "rm2"], "b.txt");
    await file(wa, [...X, "rm2", "rm3"], "c.txt");
    const tagged = await planTag(efs, wa, {
      topic: [...X, "rm2", "rm3"],
      targets: [{ kind: "address", address: ben.address }],
    });
    if (tagged.status !== "PLANNED") throw new Error(toJson(tagged));
    expect((await wa.runSequence(tagged.parts)).state).toBe("COMPLETE");
    // ben's own file in the same folder (its save walks: his marks).
    await file(wb, X, "ben.txt");

    const p = planned(await planRemoveMine(efs, wa, { path: X }));
    const r = p.review;
    expect(r.places.map((x) => [x.words.join("/"), x.entries, x.tags, x.marks])).toEqual([
      ["rmp/rm1/rm2/rm3", 1, 1, 0],
      ["rmp/rm1/rm2", 1, 0, 1],
      ["rmp/rm1", 1, 0, 2],
    ]);
    expect(r.totals).toEqual({ entries: 3, tags: 1, marks: 3 });
    expect(r.ownMark).toMatchObject({ before: 1, after: null, child: { words: X } });
    expect(r.kept).toEqual([]);
    expect(r.more).toBe(false);
    expect(released(r.cascade as never)).toEqual(["rmp"]);
    expect(stops(r.cascade as never)).toEqual([["", "ROOT"]]);
    // The save's effect names every statement it releases, by its place.
    const fx = sequenceEffect(p.parts);
    if (fx?.kind !== "folders.removeMine") throw new Error(toJson(fx));
    expect(fx.folder).toBe(id(X));
    expect(fx.entries.map((e) => e.place)).toEqual([
      id([...X, "rm2", "rm3"]),
      id([...X, "rm2"]),
      id(X),
    ]);
    expect(fx.tags).toEqual([{ topic: id([...X, "rm2", "rm3"]), thing: expect.any(String) }]);
    // The marks in the plan's order: the children's (in listing order) before the folder's own, then the cascade.
    expect(fx.marks.slice(0, 3)).toEqual(
      expect.arrayContaining([
        { place: id([...X, "rm2"]), child: id([...X, "rm2", "rm3"]) },
        { place: id(X), child: id([...X, "rm2"]) },
        { place: id(X), child: id([...X, "rm4"]) },
      ]),
    );
    expect(fx.marks.slice(3)).toEqual([
      { place: id(["rmp"]), child: id(X) },
      { place: id([]), child: id(["rmp"]) },
    ]);
    // Deepest first: rm3's entry and tag before rm2's mark of it; the folder's own mark, then the cascade, last.
    const acts = actionsOf(p as never);
    const markAt = (parent: string[], child: string[]) =>
      acts.findIndex(
        (a) => a.purpose === SUBFOLDER && a.subject === id(parent) && a.role === id(child),
      );
    const inRm3 = acts.findIndex((a) => a.subject === id([...X, "rm2", "rm3"]));
    expect(inRm3).toBeLessThan(markAt([...X, "rm2"], [...X, "rm2", "rm3"]));
    expect(markAt(["rmp"], X)).toBe(acts.length - 2);
    expect(markAt([], ["rmp"])).toBe(acts.length - 1);
    expect(acts.every((a) => a.kind === ACTION.RELEASE)).toBe(true);

    expect((await wa.runSequence(p.parts)).state).toBe("COMPLETE");
    expect((await shown(A, [])).has("rmp")).toBe(false);
    expect((await shown(A, X)).size).toBe(0);
    // ben's statements untouched.
    expect((await shown(B, [])).get("rmp")).toBe(0);
    expect((await shown(B, ["rmp"])).get("rm1")).toBe(0);
    const bens = await listFolder(efs, path(...X), { lens: { principals: [B] } });
    expect(bens.status === "PRESENT" && bens.rows.map((x) => x.name)).toEqual(["ben.txt"]);
    // Nothing of ann's left.
    expect(await planRemoveMine(efs, wa, { path: X })).toMatchObject({
      status: "REFUSED",
      code: "NOT_STATED",
    });
  });

  it("interrupted, then planned again: it goes on from what is left, and a cut never hides a folder with data", async () => {
    const Y = ["rmi", "rmj"];
    await run(wa, planNewFolder(efs, wa, { path: Y }));
    await file(wa, Y, "one.txt");
    await file(wa, [...Y, "rmk"], "two.txt");
    const first = planned(await planRemoveMine(efs, wa, { path: Y }));
    const acts = actionsOf(first as never);
    // Run only the first action (rmk's entry): the run stops there.
    await state(wa, [acts[0] as ActionData]);
    expect((await shown(A, Y)).get("rmk")).toBe(0); // rmk's mark is still there: its release did not run
    const again = planned(await planRemoveMine(efs, wa, { path: Y }));
    expect(again.review.places.map((x) => [x.words.join("/"), x.entries, x.marks])).toEqual([
      ["rmi/rmj", 1, 1],
    ]);
    expect(again.review.ownMark).toMatchObject({ before: 1 });
    expect((await wa.runSequence(again.parts)).state).toBe("COMPLETE");
    expect((await shown(A, ["rmi"])).has("rmj")).toBe(false);
    expect((await shown(A, [])).has("rmi")).toBe(false);
  });

  it("an unknown count keeps the folder's mark (and every level up to it): never data inside a folder that no longer shows", async () => {
    const Z = ["rmu"];
    await run(wa, planNewFolder(efs, wa, { path: Z }));
    await file(wa, Z, "u.txt");
    const e = lyingEfs(fixture.rpcUrl, deployment, topicLookupReaderAbi, "entryCount", (out) => {
      const o = [...out];
      o[1] = 2;
      return o;
    });
    const w = await createWriter(e, {
      authorizer: { kind: "local", profile: "direct", account: ann },
      journal: memoryJournal(),
    });
    const p = planned(await planRemoveMine(e, w, { path: Z }));
    expect(p.review).toMatchObject({
      ownMark: null,
      cascade: null,
      kept: [{ words: Z, why: "COUNT_UNKNOWN" }],
      totals: { entries: 1, tags: 0, marks: 0 },
    });
  });

  it("a count below what the listing found is a contradiction: the folder's mark stays (COUNT_UNKNOWN), never released over data", async () => {
    const Z = ["rmlie"];
    await run(wa, planNewFolder(efs, wa, { path: Z }));
    await file(wa, Z, "n1.txt");
    await file(wa, Z, "n2.txt");
    // The index says one live entry of ann's at rmn; the listing finds two.
    const e = lyingEfs(
      fixture.rpcUrl,
      deployment,
      topicLookupReaderAbi,
      "entryCount",
      (out) => {
        const o = [...out];
        o[3] = 1n;
        return o;
      },
      (data) =>
        data.toLowerCase().includes(id(Z).slice(2)) &&
        data.toLowerCase().includes(PURPOSES.folder.slice(2).toLowerCase()),
    );
    const w = await createWriter(e, {
      authorizer: { kind: "local", profile: "direct", account: ann },
      journal: memoryJournal(),
    });
    const p = planned(await planRemoveMine(e, w, { path: Z }));
    expect(p.review).toMatchObject({
      ownMark: null,
      cascade: null,
      kept: [{ words: Z, why: "COUNT_UNKNOWN" }],
      totals: { entries: 2, tags: 0, marks: 0 },
    });
    expect(actionsOf(p as never).some((a) => a.purpose === SUBFOLDER)).toBe(false);
  });

  it("an unknown count inside keeps that folder's mark, and every level up to the folder (INSIDE_KEPT)", async () => {
    const W = ["rmw"];
    const inner = ["rmw", "rmx"];
    await run(wa, planNewFolder(efs, wa, { path: W }));
    await file(wa, W, "w.txt");
    await file(wa, inner, "x.txt");
    // Only the counts at rmw/rmx are unknown.
    const e = lyingEfs(
      fixture.rpcUrl,
      deployment,
      topicLookupReaderAbi,
      "entryCount",
      (out) => {
        const o = [...out];
        o[1] = 2;
        return o;
      },
      (data) => data.toLowerCase().includes(id(inner).slice(2)),
    );
    const w = await createWriter(e, {
      authorizer: { kind: "local", profile: "direct", account: ann },
      journal: memoryJournal(),
    });
    const p = planned(await planRemoveMine(e, w, { path: W }));
    expect(p.review).toMatchObject({
      ownMark: null,
      cascade: null,
      kept: [
        { words: inner, why: "COUNT_UNKNOWN" },
        { words: W, why: "INSIDE_KEPT" },
      ],
      totals: { entries: 2, tags: 0, marks: 0 },
    });
    // rmx's mark is not among the releases: its folder may still hold data.
    const acts = actionsOf(p as never);
    expect(acts.some((a) => a.purpose === SUBFOLDER)).toBe(false);
  });

  it("nothing of yours inside and no mark: NOT_STATED", async () => {
    await file(wb, ["rmn"], "b.txt");
    expect(await planRemoveMine(efs, wa, { path: ["rmn"] })).toMatchObject({
      status: "REFUSED",
      code: "NOT_STATED",
    });
  });
});

describe("folderChain: the repair's read (fixture)", () => {
  it("data at a place with unmarked levels: repair; once marked, none; a hidden level is listed", async () => {
    const P = ["fc1", "fc2"];
    await file(wa, P, "f.txt", false);
    const before = await folderChain(efs, P, { me: ann.address });
    if (before.status !== "PRESENT") throw new Error(toJson(before));
    expect(before).toMatchObject({ dataAt: true, repair: true });
    expect(before.unmarked.map((x) => x.words.join("/"))).toEqual(["fc1", "fc1/fc2"]);
    expect(before.levels.map((x) => x.mine)).toEqual(["none", "none"]);
    await state(wa, walkMarks(P));
    const after = await folderChain(efs, P, { me: ann.address });
    expect(after).toMatchObject({ dataAt: true, repair: false, unmarked: [], hidden: [] });
    expect(after.status === "PRESENT" && after.levels.map((x) => [x.mine, x.number])).toEqual([
      ["walk", 0],
      ["walk", 0],
    ]);
    // Hidden by the author, released by the author: hidden is listed, released is unmarked.
    await run(wa, planFolderMark(efs, wa, { path: ["fc1"], act: "notThis" }));
    await state(wa, [unmarkAction(id(["fc1"]), id(P), 1n)]);
    const mixed = await folderChain(efs, P, { me: ann.address });
    expect(mixed).toMatchObject({
      hidden: [{ words: ["fc1"] }],
      unmarked: [{ words: P }],
      repair: true,
    });
    // No data of ben's there: nothing to repair.
    expect(await folderChain(efs, P, { me: ben.address })).toMatchObject({
      dataAt: false,
      repair: false,
    });
  });

  it("a level whose yes points at another target is unmarked (the walk binds it again): data inside, repair", async () => {
    const P = ["fo1", "fo2"];
    await file(wa, P, "o.txt", false);
    // ann's (fo1, fo1/fo2) head: an old yes naming fo1 as its target, no mark of fo2; fo1 itself walk-marked.
    await state(wa, [
      markAction(ROOT_PLACE, id(["fo1"]), 0n, 0),
      { ...markAction(id(["fo1"]), id(P), 0n, 0), target: id(["fo1"]) },
    ]);
    const c = await folderChain(efs, P, { me: ann.address });
    if (c.status !== "PRESENT") throw new Error(toJson(c));
    expect(c.levels.map((x) => x.mine)).toEqual(["walk", "other"]);
    expect(c).toMatchObject({ dataAt: true, repair: true, unmarked: [{ words: P }], hidden: [] });
  });

  it("the repair's write: marks every level folderChain lists unmarked, with the walk's rule; then nothing to repair", async () => {
    const P = ["frp1", "frp2", "frp3"];
    await file(wa, P, "r.txt");
    // The file's save walked; take its marks back by hand at two levels (a stale state the repair is for), and make
    // the middle one a yes naming another target (no mark of it).
    await state(wa, [
      unmarkAction(ROOT_PLACE, id(["frp1"]), 1n),
      { ...markAction(id(["frp1"]), id(["frp1", "frp2"]), 1n, 0), target: id(["frp1"]) },
    ]);
    const before = await folderChain(efs, P, { me: ann.address });
    if (before.status !== "PRESENT") throw new Error(toJson(before));
    expect(before).toMatchObject({ dataAt: true, repair: true });
    expect(before.unmarked.map((x) => x.words.join("/"))).toEqual(["frp1", "frp1/frp2"]);
    const p = planned(await planRepair(efs, wa, { path: P }));
    expect(p.kind).toBe("efs.folderRepairPlan");
    expect(p.review).toMatchObject({
      kind: "efs.folderRepairReview",
      walk: "WALKED",
      hiddenAbove: [],
    });
    expect(p.review.marks.map((m) => [m.child.words.join("/"), m.after])).toEqual([
      ["frp1", 0],
      ["frp1/frp2", 0],
    ]);
    // The level it relies on (frp3, already a walk mark) rides as a guarded head; the effect names each mark.
    const named = new Set(
      p.parts.flatMap((x) => (x.guard ?? []).map((g) => g.position.toLowerCase())),
    );
    expect(named.has(positionKey(SUBFOLDER, id(["frp1", "frp2"]), id(P)).toLowerCase())).toBe(true);
    expect(sequenceEffect(p.parts)).toEqual({
      kind: "folders.mark",
      marks: [
        { place: id([]), child: id(["frp1"]) },
        { place: id(["frp1"]), child: id(["frp1", "frp2"]) },
      ],
    });
    expect((await wa.runSequence(p.parts)).state).toBe("COMPLETE");
    expect(await folderChain(efs, P, { me: ann.address })).toMatchObject({
      repair: false,
      unmarked: [],
    });
    expect((await shown(A, ["frp1", "frp2"])).has("frp3")).toBe(true);
    expect(await planRepair(efs, wa, { path: P })).toMatchObject({
      kind: "efs.folderRepairPlan",
      status: "REFUSED",
      code: "UNCHANGED",
    });
  });

  it("the repair of a path whose records don't exist (a typo, never registered): PATH_ABSENT, before anything is sent", async () => {
    // frpa1 is registered (a file there), frpa1/frpa-typo never was.
    await file(wa, ["frpa1"], "a.txt", false);
    expect(await planRepair(efs, wa, { path: ["frpa1", "frpa-typo"] })).toMatchObject({
      kind: "efs.folderRepairPlan",
      status: "REFUSED",
      code: "PATH_ABSENT",
      absent: [{ words: ["frpa1", "frpa-typo"], id: id(["frpa1", "frpa-typo"]) }],
    });
  });

  it("the repair where your data is gone: NOTHING_TO_REPAIR, never a mark of an empty folder", async () => {
    // A file saved without the walk (both levels unmarked), then removed: no data of ann's left at the place.
    const P = ["frpn1", "frpn2"];
    await file(wa, P, "n.txt", false);
    expect(await folderChain(efs, P, { me: ann.address })).toMatchObject({ repair: true });
    await run(wa, planRemoveEntries(efs, wa, { entries: [{ folder: path(...P), name: "n.txt" }] }));
    expect(await folderChain(efs, P, { me: ann.address })).toMatchObject({
      dataAt: false,
      repair: false,
    });
    expect(await planRepair(efs, wa, { path: P })).toMatchObject({
      kind: "efs.folderRepairPlan",
      status: "REFUSED",
      code: "NOTHING_TO_REPAIR",
    });
  });

  it("planRepair never releases on an unknown count: a COUNT_UNKNOWN stop is UNKNOWN, not NOTHING_TO_REPAIR", async () => {
    // Walk marks of two empty levels (a registered path, its file removed, marked by hand).
    const P = ["frpu1", "frpu2"];
    await file(wa, P, "u.txt", false);
    await run(wa, planRemoveEntries(efs, wa, { entries: [{ folder: path(...P), name: "u.txt" }] }));
    await state(wa, walkMarks(P));
    // An endpoint whose count at frpu1 (the level above the place) is PARTIAL: the place's own count stays complete.
    const above = id(["frpu1"]).slice(2);
    const e = lyingEfs(
      fixture.rpcUrl,
      deployment,
      topicLookupReaderAbi,
      "entryCount",
      (out) => {
        const o = [...out];
        o[1] = 2;
        return o;
      },
      (data) => data.toLowerCase().includes(above),
    );
    const w = await createWriter(e, {
      authorizer: { kind: "local", profile: "direct", account: ann },
      journal: memoryJournal(),
    });
    // The cascade from frpu2 releases it, then reaches frpu1, whose count is unknown: never "nothing to repair".
    expect(await planRepair(e, w, { path: P })).toMatchObject({
      kind: "efs.folderRepairPlan",
      status: "UNKNOWN",
      reason: { code: "NOT_YET_DECIDABLE" },
    });
  });

  it("planRepair never starts above a head state it does not know", async () => {
    const P = ["frpx1", "frpx2", "frpx3"];
    await file(wa, P, "x.txt", false);
    await run(wa, planRemoveEntries(efs, wa, { entries: [{ folder: path(...P), name: "x.txt" }] }));
    await state(wa, walkMarks(P));
    // The endpoint says ann's head at (frpx2, frpx3) is in a state this SDK does not know (5).
    const at = positionKey(SUBFOLDER, id(["frpx1", "frpx2"]), id(P))
      .toLowerCase()
      .slice(2);
    const e = lyingEfs(
      fixture.rpcUrl,
      deployment,
      ledgerViewsAbi,
      "headsAt",
      (out) => {
        const o = [...out];
        const hs = [...(o[3] as Record<string, unknown>[])];
        hs[0] = { ...(hs[0] as Record<string, unknown>), state: 5 };
        o[3] = hs;
        return o;
      },
      (data) => data.toLowerCase().includes(at),
    );
    const w = await createWriter(e, {
      authorizer: { kind: "local", profile: "direct", account: ann },
      journal: memoryJournal(),
    });
    const r = await planRepair(e, w, { path: P });
    // Never frpx2 and frpx1 released over a level it can't read.
    expect(r.status).not.toBe("PLANNED");
    expect(r).toMatchObject({ status: "UNKNOWN" });
  });
});
