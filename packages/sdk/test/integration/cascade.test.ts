// SPDX-License-Identifier: MIT
// The cascade (folder-marks.md §7.4, §7.5) on the local fixture chain: a removal, a move, an untag and an unpin each
// carry, in their own publication, the release of the author's walk marks of folders they leave empty, level by level,
// stopping at data, a pin, or anything it does not know. Each is run and read back with subFolders.
import { readFileSync } from "node:fs";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { createWriter, memoryJournal } from "../../src/actions/index.ts";
import type { ActionData } from "../../src/actions/types.ts";
import { createEfs } from "../../src/client.ts";
import type { Hex, PrincipalId } from "../../src/core/hex.ts";
import { toJson } from "../../src/core/json.ts";
import { planCreateFile, planMoveEntries, planRemoveEntries } from "../../src/files/entries.ts";
import type { PathRef } from "../../src/files/folders.ts";
import { topicLookupReaderAbi } from "../../src/generated/abis.ts";
import { positionKey } from "../../src/protocol/keys.ts";
import { markAction, planFolderMark, planNewFolder } from "../../src/tags/marks.ts";
import { planTag, planUntag } from "../../src/tags/plan.ts";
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
const file = (w: typeof wa, words: string[], name: string) =>
  run(w, planCreateFile(efs, w, { folder: path(...words), name, content: text(`${name}\n`) }));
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
    await state(wa, walkMarks(deep));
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
    await state(wa, walkMarks(deep));
    const p = await run(
      wa,
      planRemoveEntries(efs, wa, { entries: [{ folder: path(...deep), name: "only.txt" }] }),
    );
    expect(released(p.review.cascade as never)).toEqual(["cr1/cr2", "cr1"]);
    expect(stops(p.review.cascade as never)).toEqual([["", "ROOT"]]);
    expect((await shown(A, [])).has("cr1")).toBe(false);
  });

  it("a pinned folder stays: the cascade stops there, and the pin is guarded as a head it decided on", async () => {
    // cp1 walk-marked, cp1/cp2 pinned (New folder), cp1/cp2/cp3 walk-marked with a file.
    await run(wa, planNewFolder(efs, wa, { path: ["cp1", "cp2"] }));
    await file(wa, ["cp1", "cp2", "cp3"], "f.txt");
    await state(wa, [markAction(id(["cp1", "cp2"]), id(["cp1", "cp2", "cp3"]), 0n, 0)]);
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
    await file(wa, ["cn1"], "x.txt");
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
    await state(wa, walkMarks(deep));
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
    // ann's yes at (cx1, cx2) names cx1 as its target: no mark of cx2.
    await state(wa, [
      { ...markAction(id(["cx1"]), id(deep), 0n, 0), target: id(["cx1"]) },
      markAction(ROOT_PLACE, id(["cx1"]), 0n, 0),
    ]);
    const p = await run(
      wa,
      planRemoveEntries(efs, wa, { entries: [{ folder: path(...deep), name: "x.txt" }] }),
    );
    expect(p.review.cascade).toMatchObject({ releases: [] });
    expect(stops(p.review.cascade as never)).toEqual([["cx1/cx2", "NOT_A_MARK"]]);
  });
});

describe("the cascade on a move and an untag (fixture)", () => {
  it("a move out of a folder releases its mark; the destination's level stops it", async () => {
    await file(wa, ["cm1", "cm2"], "m.txt");
    await state(wa, walkMarks(["cm1", "cm2"]));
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
    await state(wa, walkMarks(["cn2"]));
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
    await state(wa, walkMarks(words));
    const p = await run(
      wa,
      planUntag(efs, wa, { topic: words, targets: [{ kind: "address", address: ben.address }] }),
    );
    expect(released(p.review.cascade as never)).toEqual(["ct1/ct2", "ct1"]);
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
});
