// SPDX-License-Identifier: MIT
// The cascade (folder-marks.md §7.4, §7.5) on the local fixture chain: a removal, a move, an untag and an unpin each
// carry, in their own publication, the release of the author's walk marks of folders they leave empty, level by level,
// stopping at data, a pin, or anything it does not know. Each is run and read back with subFolders.
import { readFileSync } from "node:fs";
import { decodeFunctionData, decodeFunctionResult, encodeFunctionData } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { planGasLimit } from "../../src/actions/gaslimit.ts";
import { type GuardHead, headSnapshotHash } from "../../src/actions/guard.ts";
import { createWriter, memoryJournal } from "../../src/actions/index.ts";
import type { SequencePart } from "../../src/actions/journal.ts";
import { type PriorHeadRead, priorGuard, priorMarks } from "../../src/actions/prior.ts";
import { readsMoved } from "../../src/actions/reads.ts";
import { estimate } from "../../src/actions/send.ts";
import { sequenceEffect } from "../../src/actions/sequence.ts";
import { ACTION, type ActionData } from "../../src/actions/types.ts";
import { createEfs } from "../../src/client.ts";
import type { Reason } from "../../src/core/errors.ts";
import type { Hex, PrincipalId } from "../../src/core/hex.ts";
import { toJson } from "../../src/core/json.ts";
import {
  planCreateFile,
  planCreateFolder,
  planLinkEntries,
  planMoveEntries,
  planRemoveEntries,
} from "../../src/files/entries.ts";
import { listFolder, type PathRef } from "../../src/files/folders.ts";
import { ledgerViewsAbi, topicLookupReaderAbi } from "../../src/generated/abis.ts";
import { PURPOSES } from "../../src/generated/constants.ts";
import { bindingKey, positionKey } from "../../src/protocol/keys.ts";
import { markAction, planFolderMark, planNewFolder, unmarkAction } from "../../src/tags/marks.ts";
import { planTag, planUntag } from "../../src/tags/plan.ts";
import { planRemoveMine } from "../../src/tags/removemine.ts";
import { folderChain, planRepair } from "../../src/tags/repair.ts";
import { ROOT_PLACE, SUBFOLDER, subFolders } from "../../src/tags/subfolders.ts";
import { pathId, topicTypesOf } from "../../src/tags/topics.ts";
import { lyingEfs, lyingFetch } from "./lying.ts";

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
type CascadeLike = {
  continues: readonly { words: readonly string[] }[];
  remaining: { releases: number; steps: number | null };
} | null;
/** Every level of `words` shows in its parent for ann (her Lens). */
async function pathShows(words: readonly string[]): Promise<boolean> {
  for (let k = 0; k < words.length; k++)
    if (!(await shown(A, words.slice(0, k))).has(words[k] as string)) return false;
  return true;
}
/**
 * Finish a cascade that continues, the way a client does: planRepair at each level it names, each step from a fresh
 * read and one publication, passing the step before (`after`), until nothing continues. Every step's review says how
 * much is left; the last says none. Bounded: a loop that does not end fails. Returns the steps sent.
 */
async function finish(
  c: NonNullable<CascadeLike>,
  after: Parameters<typeof planRepair>[2]["after"] = {
    marks: [],
    cascade: c as NonNullable<Parameters<typeof planRepair>[2]["after"]>["cascade"],
  },
): Promise<number> {
  const todo = c.continues.map((x) => ({ words: [...x.words], after }));
  let sent = 0;
  for (let guard = 0; todo.length; guard++) {
    if (guard > 100) throw new Error("planRepair did not end");
    const { words, after: prev } = todo.shift() as (typeof todo)[number];
    const r = await planRepair(efs, wa, { path: words, ...(prev ? { after: prev } : {}) });
    if (r.status === "REFUSED" && r.code === "NOTHING_TO_REPAIR") continue;
    if (r.status !== "PLANNED") throw new Error(toJson(r));
    expect(r.parts).toHaveLength(1);
    const rc = r.review.cascade;
    if (rc && rc.continues.length === 0) expect(rc.remaining).toEqual({ releases: 0, steps: 0 });
    expect((await wa.runSequence(r.parts)).state).toBe("COMPLETE");
    sent++;
    for (const x of rc?.continues ?? []) todo.push({ words: [...x.words], after: r.review });
  }
  return sent;
}
const released = (r: { releases: readonly { child: { words: readonly string[] } }[] }) =>
  r.releases.map((x) => x.child.words.join("/"));
const stops = (r: { stops: readonly { words: readonly string[]; why: string }[] }) =>
  r.stops.map((x) => [x.words.join("/"), x.why]);

/**
 * ann's wallet over EIP-1193 (anvil sends as the impersonated account): `refuse` names the sends the person refuses
 * (4001: nothing sent), counted from 1.
 */
function annWallet(k: { atomic?: boolean } = {}) {
  const wallet = {
    sends: 0,
    batches: [] as number[],
    refuse: (_send: number): boolean => false,
    /** The sends the node refuses for funds (the account can't cover the gas limit): nothing lands. */
    poor: (_send: number): boolean => false,
    async request({ method, params }: { method: string; params?: unknown }): Promise<unknown> {
      if (method === "eth_accounts" || method === "eth_requestAccounts") return [ann.address];
      if (k.atomic && method === "wallet_getCapabilities") {
        const chain = (params as [string, string[]])[1][0] as string;
        return { [chain]: { atomic: { status: "supported" } } };
      }
      if (k.atomic && method === "wallet_sendCalls") {
        const req = (params as [{ from: string; calls: { to: string; data: string }[] }])[0];
        wallet.batches.push(req.calls.length);
        for (const c of req.calls) {
          const hash = await rpc("eth_sendTransaction", [
            { from: req.from, to: c.to, data: c.data },
          ]);
          for (let t = 0; t < 200 && !(await rpc("eth_getTransactionReceipt", [hash])); t++)
            await new Promise((ok) => setTimeout(ok, 20));
        }
        return { id: `batch-${wallet.batches.length}` };
      }
      if (k.atomic && method === "wallet_getCallsStatus") return { status: 200 };
      if (method.startsWith("wallet_"))
        throw Object.assign(new Error("method not found"), { code: -32601 });
      if (method === "eth_sendTransaction") {
        wallet.sends++;
        if (wallet.refuse(wallet.sends))
          throw Object.assign(new Error("User rejected"), { code: 4001 });
        if (wallet.poor(wallet.sends))
          throw Object.assign(new Error("insufficient funds for gas * price + value"), {
            code: -32000,
          });
      }
      return rpc(method, (params as unknown[] | undefined) ?? []);
    },
  };
  return wallet;
}
/**
 * A walk-first save of a file at `words`, its walk's parts sent and its first data part refused by the person: the
 * save stops PARTIAL there, the split-save window open.
 */
async function splitSave(words: string[], txGasCap?: bigint) {
  const wallet = annWallet();
  const j = memoryJournal();
  const w = await createWriter(efs, {
    authorizer: { kind: "eip1193", profile: "direct", provider: wallet, account: ann.address },
    journal: j,
  });
  const save = () =>
    planCreateFile(
      efs,
      w,
      { folder: path(...words), name: "s.txt", content: text("s\n") },
      txGasCap ? { txGasCap } : {},
    );
  const p = planned(await save());
  const walkParts = p.review.stages.filter((x) => x === "folders").length;
  expect(walkParts).toBeGreaterThan(0);
  expect(walkParts).toBeLessThan(p.parts.length);
  wallet.refuse = (n) => n === walkParts + 1;
  const first = await w.runSequence(p.parts);
  expect(first).toMatchObject({
    state: "PARTIAL",
    committed: walkParts,
    reason: { code: "USER_REJECTED" },
  });
  expect(await pathShows(words)).toBe(true); // the walk's marks landed: the path shows, its file not yet
  return { wallet, journal: j, w, save, p, walkParts, first };
}
/** The author's other device (a writer of its own, journal of its own): a repair at `words` that releases. */
async function repairFrom2ndSession(words: string[]) {
  const tab = await createWriter(efs, {
    authorizer: { kind: "local", profile: "direct", account: ann },
    journal: memoryJournal(),
  });
  const r = planned(await planRepair(efs, tab, { path: words }));
  expect(released(r.review.cascade as never).length).toBeGreaterThan(0);
  expect((await tab.runSequence(r.parts)).state).toBe("COMPLETE");
}
/** The raw heads at these binding keys, at the latest block. */
async function headsOf(keys: readonly string[]): Promise<readonly unknown[]> {
  const out = (await rpc("eth_call", [
    {
      to: efs.deployment.readers.ledgerViews,
      data: encodeFunctionData({
        abi: ledgerViewsAbi,
        functionName: "heads",
        args: [efs.deployment.ledger, keys as Hex[]],
      }),
    },
    "latest",
  ])) as Hex;
  const [hs] = decodeFunctionResult({
    abi: ledgerViewsAbi,
    functionName: "heads",
    data: out,
  }) as unknown as [readonly unknown[]];
  return hs;
}

/** The SUBFOLDER marks among a part's actions. */
const marksIn = (part: unknown): ActionData[] =>
  (part as { actions: ActionData[] }).actions.filter(
    (a) => a.purpose.toLowerCase() === SUBFOLDER.toLowerCase(),
  );
/** The index of a save's first part that writes marks (a walk registers its records first, in parts of their own). */
const firstMarked = (parts: readonly unknown[]): number =>
  parts.findIndex((x) => marksIn(x).length > 0);
/**
 * Heads each part's send adds for earlier parts' marks: one per earlier part that wrote marks above its places (here
 * one chain, so every earlier marking part): none up to the first marking part.
 */
const perPart = (parts: readonly unknown[], walkParts: number): number[] => {
  const f = firstMarked(parts);
  return parts.map((_, k) => (k <= f ? 0 : Math.min(k, walkParts) - f));
};
/** The binding keys (ann's) of the marks in these parts. */
const markKeys = (parts: readonly unknown[]): string[] =>
  parts
    .flatMap(marksIn)
    .map((a) => bindingKey(A, positionKey(a.purpose, a.subject, a.role)).toLowerCase());
/**
 * A writer over a node that serves the heads at `was` (key → head, as read earlier) as they were: the send-time read
 * passes, and only the kernel compares the real head.
 */
async function liarFor(
  was: ReadonlyMap<string, unknown>,
  wallet: ReturnType<typeof annWallet>,
  j: ReturnType<typeof memoryJournal>,
) {
  let asked: Hex = "0x";
  const lying = lyingFetch(
    ledgerViewsAbi,
    "heads",
    (o) => {
      const [, ks] = decodeFunctionData({ abi: ledgerViewsAbi, data: asked }).args as [Hex, Hex[]];
      return [
        (o[0] as unknown[]).map((h, k) => was.get((ks[k] as Hex).toLowerCase()) ?? h),
        ...o.slice(1),
      ];
    },
    (data) => {
      asked = data as Hex;
      return true;
    },
  );
  return createWriter(createEfs({ rpcs: [fixture.rpcUrl], deployment, fetch: lying }), {
    authorizer: { kind: "eip1193", profile: "direct", provider: wallet, account: ann.address },
    journal: j,
  });
}
/** ann's writer over `wallet` and journal `j`, on `e` (a deployment document of the caller's, or the fixture's). */
const annWriter = (
  wallet: ReturnType<typeof annWallet>,
  j: ReturnType<typeof memoryJournal>,
  e: typeof efs = efs,
) =>
  createWriter(e, {
    authorizer: { kind: "eip1193", profile: "direct", provider: wallet, account: ann.address },
    journal: j,
  });

beforeAll(async () => {
  for (const a of [ann, ben]) await rpc("anvil_setBalance", [a.address, "0x56bc75e2d63100000"]);
  wa = await writerFor(ann);
  wb = await writerFor(ben);
  A = efs.lens.principalOf(ann.address);
  B = efs.lens.principalOf(ben.address);
  await rpc("anvil_impersonateAccount", [ann.address]); // annWallet: anvil sends as ann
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

  it("a path deeper than one publication's room: one publication with the deepest releases, the rest continues; planRepair from fresh reads finishes it, never the same step twice", async () => {
    // 72 levels: more releases than one publication holds (64 actions, 64 binds), and depth never refuses.
    const deep = Array.from({ length: 72 }, (_, k) => `ctd${k}`);
    await file(wa, deep, "deep.txt");
    const p = planned(
      await planRemoveEntries(efs, wa, {
        entries: [{ folder: path(...deep), name: "deep.txt" }],
      }),
    );
    // One publication: the removal and the deepest releases in its group. Nothing is stored for later.
    expect(p.parts).toHaveLength(1);
    const c = p.review.cascade as NonNullable<typeof p.review.cascade>;
    const n = released(c).length;
    expect(n).toBeGreaterThan(0);
    expect(n).toBeLessThan(72);
    expect(released(c)).toEqual(
      deep.map((_, k) => deep.slice(0, deep.length - k).join("/")).slice(0, n),
    );
    const cont = deep.slice(0, 72 - n);
    expect(c.continues.map((x) => x.words.join("/"))).toEqual([cont.join("/")]);
    expect(stops(c)).toEqual([]);
    // How much is left, as this read sees it: the person approves each step, so they are told before the first.
    expect(c.remaining.releases).toBe(72 - n);
    expect(c.remaining.steps).toBeGreaterThanOrEqual(1);
    expect(sequenceEffect(p.parts)).toMatchObject({ kind: "files.remove" });
    seriesShape(p.parts);
    expect((await wa.runSequence(p.parts)).state).toBe("COMPLETE");
    // The next step, from a fresh read: one publication. Planned again before it is sent, with `after`, it is refused
    // (PREVIOUS_NOT_ON_CHAIN), never the same step planned forever.
    const first = planned(
      await planRepair(efs, wa, { path: cont, after: { marks: [], cascade: c } }),
    );
    expect(first.parts).toHaveLength(1);
    const fc = first.review.cascade as NonNullable<typeof first.review.cascade>;
    expect(released(fc)[0]).toBe(cont.join("/"));
    expect(await planRepair(efs, wa, { path: cont, after: first.review })).toMatchObject({
      status: "REFUSED",
      code: "PREVIOUS_NOT_ON_CHAIN",
      pending: fc.releases.map((x) => ({ words: x.child.words, id: x.child.id })),
    });
    expect((await wa.runSequence(first.parts)).state).toBe("COMPLETE");
    const steps = 1 + (await finish(fc, first.review));
    expect(steps).toBeLessThanOrEqual(c.remaining.steps as number);
    const after = await folderChain(efs, deep, { me: ann.address });
    if (after.status !== "PRESENT") throw new Error(toJson(after));
    expect(after.levels.every((l) => l.mine === "released")).toBe(true);
    expect((await shown(A, [])).has("ctd0")).toBe(false);
    // Nothing left: NOTHING_TO_REPAIR, no walk mark to start from.
    expect(await planRepair(efs, wa, { path: deep })).toMatchObject({
      status: "REFUSED",
      code: "NOTHING_TO_REPAIR",
      stops: [],
    });
  }, 300_000);

  it("every other cascade at 72 levels plans one publication and continues; planRepair finishes it, every level released: untag, unpin, remove-mine", async () => {
    const chainOf = (w: string) => Array.from({ length: 72 }, (_, k) => `${w}${k}`);
    const allReleased = async (words: readonly string[]) => {
      const c = await folderChain(efs, words, { me: ann.address });
      if (c.status !== "PRESENT") throw new Error(toJson(c));
      expect(c.levels.map((l) => l.mine)).toEqual(words.map(() => "released"));
    };
    const continuing = (c: unknown) => {
      const x = c as NonNullable<CascadeLike>;
      expect(x.continues.length).toBe(1);
      expect(x.remaining.releases).toBeGreaterThan(0);
      return x;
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
    expect(u.parts).toHaveLength(1);
    const uc = continuing(u.review.cascade);
    expect(sequenceEffect(u.parts)).toMatchObject({ kind: "tags.untag" });
    seriesShape(u.parts);
    expect((await wa.runSequence(u.parts)).state).toBe("COMPLETE");
    await finish(uc);
    await allReleased(tw);
    // unpin of a 72-level New folder: its own release, then the cascade from its parent.
    const pw = chainOf("cdp");
    await run(wa, planNewFolder(efs, wa, { path: pw }));
    const q = planned(await planFolderMark(efs, wa, { path: pw, act: "unmark" }));
    expect(q.parts).toHaveLength(1);
    const qc = continuing(q.review.cascade);
    seriesShape(q.parts);
    expect((await wa.runSequence(q.parts)).state).toBe("COMPLETE");
    await finish(qc);
    await allReleased(pw);
    // remove-mine at a 72-level folder: the file, the folder's own mark, the cascade's deepest releases.
    const mw = chainOf("cdm");
    await file(wa, mw, "m.txt");
    const m = planned(await planRemoveMine(efs, wa, { path: mw }));
    expect(m.parts).toHaveLength(1);
    expect(m.review).toMatchObject({ more: false, kept: [], ownMark: { child: { words: mw } } });
    const mc = continuing(m.review.cascade);
    seriesShape(m.parts);
    expect((await wa.runSequence(m.parts)).state).toBe("COMPLETE");
    await finish(mc);
    await allReleased(mw);
  }, 300_000);

  it("the race the re-plan closes: a save of the same author into a level the cascade has not reached; the next step stops there and says why", async () => {
    const deep = Array.from({ length: 72 }, (_, k) => `ctr${k}`);
    await file(wa, deep, "r.txt");
    const p = planned(
      await planRemoveEntries(efs, wa, { entries: [{ folder: path(...deep), name: "r.txt" }] }),
    );
    expect(p.parts).toHaveLength(1);
    expect((await wa.runSequence(p.parts)).state).toBe("COMPLETE");
    const c = p.review.cascade as NonNullable<typeof p.review.cascade>;
    const cont = [...(c.continues[0]?.words ?? [])];
    // The author's other tab (a second writer session, its own journal) saves x.txt three levels above where the
    // cascade goes on: its walk relies on the standing marks and writes none.
    const tab = await createWriter(efs, {
      authorizer: { kind: "local", profile: "direct", account: ann },
      journal: memoryJournal(),
    });
    const L = cont.slice(0, -3);
    const saved = planned(
      await planCreateFile(efs, tab, { folder: path(...L), name: "x.txt", content: text("x\n") }),
    );
    expect(saved.review).toMatchObject({ marks: [] });
    expect((await tab.runSequence(saved.parts)).state).toBe("COMPLETE");
    // The next step reads again: it releases the three empty levels below L and stops at L, typed (DATA).
    const r = planned(await planRepair(efs, wa, { path: cont, after: { marks: [], cascade: c } }));
    const rc = r.review.cascade as NonNullable<typeof r.review.cascade>;
    expect(released(rc)).toEqual(
      [cont, cont.slice(0, -1), cont.slice(0, -2)].map((w) => w.join("/")),
    );
    expect(stops(rc)).toEqual([[L.join("/"), "DATA"]]);
    expect(rc.continues).toEqual([]);
    expect(rc.remaining).toEqual({ releases: 0, steps: 0 });
    expect((await wa.runSequence(r.parts)).state).toBe("COMPLETE");
    // x.txt still shows: every level down to L.
    expect(await pathShows(L)).toBe(true);
    // And again: nothing to release, and why: the cascade stops at once at L's data.
    expect(await planRepair(efs, wa, { path: cont, after: r.review })).toMatchObject({
      status: "REFUSED",
      code: "NOTHING_TO_REPAIR",
      stops: [{ words: L, why: "DATA" }],
    });
  }, 300_000);

  it("the race at the level the next step starts from: a save into the continues level itself stops it there (DATA), never UNCHANGED", async () => {
    const deep = Array.from({ length: 72 }, (_, k) => `ctc${k}`);
    await file(wa, deep, "r.txt");
    const p = planned(
      await planRemoveEntries(efs, wa, { entries: [{ folder: path(...deep), name: "r.txt" }] }),
    );
    expect((await wa.runSequence(p.parts)).state).toBe("COMPLETE");
    const c = p.review.cascade as NonNullable<typeof p.review.cascade>;
    const C = [...(c.continues[0]?.words ?? [])];
    expect(C.length).toBeGreaterThan(0);
    // The other tab saves y.txt into C itself: its walk relies on the standing marks and writes none.
    const tab = await createWriter(efs, {
      authorizer: { kind: "local", profile: "direct", account: ann },
      journal: memoryJournal(),
    });
    const saved = planned(
      await planCreateFile(efs, tab, { folder: path(...C), name: "y.txt", content: text("y\n") }),
    );
    expect(saved.review).toMatchObject({ marks: [] });
    expect((await tab.runSequence(saved.parts)).state).toBe("COMPLETE");
    // The next step reads again: data at C, every level marked: a typed stop, never UNCHANGED.
    expect(await planRepair(efs, wa, { path: C, after: { marks: [], cascade: c } })).toMatchObject({
      status: "REFUSED",
      code: "NOTHING_TO_REPAIR",
      stops: [{ words: C, id: id(C), why: "DATA" }],
    });
    // The client's loop ends there; y.txt still shows.
    expect(await finish(c)).toBe(0);
    expect(await pathShows(C)).toBe(true);
  }, 300_000);

  // The split-save window (PM 2026-12-10): a save whose walk takes parts of its own sends the marks first; the data
  // part relies on them but does not write them, and their heads (written by an earlier part) have no snapshot at plan
  // time. A repair from another device between the parts sees empty walk-marked folders and releases them. At each
  // part's send the save reads the marks earlier parts wrote (actions/prior.ts): one that moved refuses the part
  // unsent (PRIOR_PART_MOVED, naming the earlier part and the place); the rest join its read-set guard with the
  // snapshot just read, so the kernel refuses a move after that read (the lie test below).
  it("the split-save window: a repair between the walk's parts and the data part; the data part is refused at send, and the save planned again lands showing", async () => {
    const P = Array.from({ length: 24 }, (_, k) => `css${k}`);
    const s = await splitSave(P, 3_000_000n);
    // The author's other device: a repair at the path sees empty walk-marked folders, and releases them.
    await repairFrom2ndSession(P);
    expect(await pathShows(P)).toBe(false);
    // Continue: the data part is refused before the wallet is asked, naming the earlier part and the mark.
    const again = await s.w.resume(s.first.sequenceId);
    expect(again).toMatchObject({
      state: "PARTIAL",
      committed: s.walkParts,
      current: { index: s.walkParts },
      reason: {
        code: "PRIOR_PART_MOVED",
        retry: "after-replan",
        prior: {
          index: s.walkParts,
          parent: id(P.slice(0, -1)),
          child: id(P),
          found: { state: 3 }, // RELEASED
        },
      },
    });
    const prior = (
      again.reason as { prior: { part: number; revision: bigint; found: { revision: bigint } } }
    ).prior;
    expect(prior.part).toBeLessThan(s.walkParts);
    expect(prior.found.revision).toBe(prior.revision + 1n);
    expect(s.wallet.sends).toBe(s.walkParts + 1); // the walk's parts and the one refused by the person: nothing more
    expect(await pathShows(P)).toBe(false);
    // Planned again: it walks again and lands with its folders showing.
    s.wallet.refuse = () => false;
    const p = planned(await s.save());
    expect((await s.w.runSequence(p.parts)).state).toBe("COMPLETE");
    expect(await pathShows(P)).toBe(true);
  }, 300_000);

  it("the split-save window, no repair between: every part after the first reads the earlier marks once and guards each earlier part's deepest", async () => {
    const P = Array.from({ length: 24 }, (_, k) => `csn${k}`);
    let reads = 0;
    const counting = lyingFetch(
      ledgerViewsAbi,
      "heads",
      (o) => o,
      (data) => {
        reads++;
        return data.length > 0;
      },
    );
    const w = await createWriter(
      createEfs({ rpcs: [fixture.rpcUrl], deployment, fetch: counting }),
      {
        authorizer: { kind: "local", profile: "direct", account: ann },
        journal,
      },
    );
    const p = planned(
      await planCreateFile(
        efs,
        w,
        { folder: path(...P), name: "s.txt", content: text("s\n") },
        { txGasCap: 3_000_000n },
      ),
    );
    const walkParts = p.review.stages.filter((x) => x === "folders").length;
    expect(walkParts).toBeGreaterThan(0);
    reads = 0;
    const done = await w.runSequence(p.parts);
    expect(done.state).toBe("COMPLETE");
    // One heads read per part after the first marking part (a walk part relies on the walk's marks above it too; the
    // registration parts before rely on none), and no other heads read.
    expect(reads).toBe(p.parts.length - 1 - firstMarked(p.parts));
    // Each part guards the deepest mark of each earlier marking part: one head per earlier part, never per level.
    const rec = await journal.getSequence(done.sequenceId);
    const added = rec?.parts.map((x) => x.priorGuard?.length ?? 0);
    expect(added).toEqual(perPart(p.parts, walkParts));
    expect(added?.at(-1)).toBeGreaterThan(1);
    // the planner priced as many stand-in heads per part (its review's gas, fees and batches count them)
    expect(p.parts.map((x) => (x as { priorHeads?: number }).priorHeads ?? 0)).toEqual(added);
    expect(rec?.parts.some((x) => x.unguarded)).toBe(false);
    expect(done.notices).toBeUndefined();
    expect(await pathShows(P)).toBe(true);
  }, 300_000);

  it("the split-save window, a node that says the earlier mark is unmoved: the kernel guard refuses the data part", async () => {
    const P = Array.from({ length: 24 }, (_, k) => `csl${k}`);
    const s = await splitSave(P, 3_000_000n);
    // The heads the walk's parts left, as the honest node reads them before the repair.
    const keys = (s.p.parts.slice(0, s.walkParts) as unknown as { actions: ActionData[] }[])
      .flatMap((x) => x.actions)
      .filter((a) => a.purpose.toLowerCase() === SUBFOLDER.toLowerCase())
      .map((a) => bindingKey(A, positionKey(a.purpose, a.subject, a.role)).toLowerCase());
    const before = (await headsOf(keys)).map((h, k) => [keys[k] as string, h] as const);
    const was = new Map(before);
    await repairFrom2ndSession(P);
    // A node that serves the heads as they were: the send-time read passes, the kernel compares the real head.
    let asked: Hex = "0x";
    const lying = lyingFetch(
      ledgerViewsAbi,
      "heads",
      (o) => {
        const [, ks] = decodeFunctionData({ abi: ledgerViewsAbi, data: asked }).args as [
          Hex,
          Hex[],
        ];
        return [
          (o[0] as unknown[]).map((h, k) => was.get((ks[k] as Hex).toLowerCase()) ?? h),
          ...o.slice(1),
        ];
      },
      (data) => {
        asked = data as Hex;
        return true;
      },
    );
    const liar = await createWriter(
      createEfs({ rpcs: [fixture.rpcUrl], deployment, fetch: lying }),
      {
        authorizer: {
          kind: "eip1193",
          profile: "direct",
          provider: s.wallet,
          account: ann.address,
        },
        journal: s.journal,
      },
    );
    const sends = s.wallet.sends;
    const lied = await liar.resume(s.first.sequenceId);
    expect(lied).toMatchObject({
      state: "PARTIAL",
      committed: s.walkParts,
      reason: { code: "STALE", revert: { error: "E_READSET_STALE" } },
    });
    expect(s.wallet.sends).toBe(sends); // refused by the estimate: the wallet was never asked
    // The honest node: refused at the read, naming the mark.
    expect((await s.w.resume(s.first.sequenceId)).reason?.code).toBe("PRIOR_PART_MOVED");
    expect(await pathShows(P)).toBe(false);
  }, 300_000);

  it("the split-save window at 101 levels: one guarded mark per earlier part, refused after a repair, and lands when planned again", async () => {
    const P = Array.from({ length: 101 }, (_, k) => `csh${k}`);
    const s = await splitSave(P);
    await repairFrom2ndSession(P);
    const again = await s.w.resume(s.first.sequenceId);
    expect(again.reason).toMatchObject({ code: "PRIOR_PART_MOVED", prior: { child: id(P) } });
    s.wallet.refuse = () => false;
    const p = planned(await s.save());
    const done = await s.w.runSequence(p.parts);
    expect(done.state).toBe("COMPLETE");
    const rec = await s.journal.getSequence(done.sequenceId);
    const walk = p.review.stages.filter((x) => x === "folders").length;
    // one head per earlier walk part at any depth (101 levels, never one per level)
    expect(rec?.parts.map((x) => x.priorGuard?.length ?? 0)).toEqual(perPart(p.parts, walk));
    expect(walk).toBeLessThan(10);
    expect(await pathShows(P)).toBe(true);
  }, 600_000);

  // Review of 3f17ecd (PM 2026-12-10), item 1: a part of marks alone is checked too. A New folder registers, then
  // marks top down with the folder's own mark last; split, its last part is that mark alone.
  it("a New folder split into parts: a repair between them refuses the folder's own mark at send (PRIOR_PART_MOVED); planned again, it lands and shows", async () => {
    const P = Array.from({ length: 40 }, (_, k) => `cnf${k}`);
    const wallet = annWallet();
    const w = await annWriter(wallet, memoryJournal());
    const make = () => planNewFolder(efs, w, { path: P }, { txGasCap: 3_000_000n });
    const p = planned(await make());
    const n = p.parts.length;
    expect(n).toBeGreaterThan(1);
    const last = marksIn(p.parts[n - 1]);
    expect(last.length).toBe((p.parts[n - 1] as unknown as { actions: unknown[] }).actions.length);
    expect(last.at(-1)?.role.toLowerCase()).toBe(id(P));
    // priced with a stand-in head per earlier marking part, the last part too
    expect(p.parts.map((x) => (x as { priorHeads?: number }).priorHeads ?? 0)).toEqual(
      perPart(p.parts, n),
    );
    wallet.refuse = (k) => k === n;
    const first = await w.runSequence(p.parts);
    expect(first).toMatchObject({
      state: "PARTIAL",
      committed: n - 1,
      reason: { code: "USER_REJECTED" },
    });
    // the other device's tidy-up: the walk-marked levels above are empty, and it releases them
    await repairFrom2ndSession(P.slice(0, -1));
    const again = await w.resume(first.sequenceId);
    expect(again).toMatchObject({
      state: "PARTIAL",
      committed: n - 1,
      reason: {
        code: "PRIOR_PART_MOVED",
        // the deepest mark the earlier parts wrote, released first by the tidy-up
        prior: {
          index: n - 1,
          part: n - 2,
          child: (marksIn(p.parts[n - 2]).at(-1) as ActionData).role.toLowerCase(),
          found: { state: 3 },
        },
      },
    });
    expect(wallet.sends).toBe(n); // nothing sent for the refused part
    expect(await pathShows(P)).toBe(false);
    wallet.refuse = () => false;
    expect((await w.runSequence(planned(await make()).parts)).state).toBe("COMPLETE");
    expect(await pathShows(P)).toBe(true);
    expect((await shown(A, P.slice(0, -1))).get(P.at(-1) as string)).toBe(1); // pinned
  }, 300_000);

  // Item 2: the stale-count race across two walk parts. A repair planned after walk part 1 sees part 1's deepest
  // level empty and releases from there up; it lands after part 2, whose marks then stand below released levels. A
  // guard on the last walk part's deepest alone misses it; the data part guards each earlier part's deepest.
  it("the stale-count race across two walk parts: a release planned after the first lands after the second; the kernel guard on the first part's deepest refuses the data part", async () => {
    const P = Array.from({ length: 40 }, (_, k) => `csr${k}`);
    const wallet = annWallet();
    const j = memoryJournal();
    const w = await annWriter(wallet, j);
    const p = planned(
      await planCreateFile(
        efs,
        w,
        { folder: path(...P), name: "s.txt", content: text("s\n") },
        { txGasCap: 3_000_000n },
      ),
    );
    const walkParts = p.review.stages.filter((x) => x === "folders").length;
    expect(walkParts).toBeGreaterThanOrEqual(2);
    // the walk's first marking part lands (after the records' parts); the person refuses the next
    const f = firstMarked(p.parts);
    expect(walkParts - f).toBeGreaterThanOrEqual(2);
    wallet.refuse = (k) => k === f + 2;
    const first = await w.runSequence(p.parts);
    expect(first).toMatchObject({ state: "PARTIAL", committed: f + 1 });
    // what a tidy-up planned now releases: that part's marks, deepest first (its count of their deepest is 0)
    const part1 = marksIn(p.parts[f]);
    const release = [...part1]
      .reverse()
      .map((a) => unmarkAction(a.subject, a.role, a.expectedRevision + 1n));
    // the rest of the walk lands; the person refuses the data part
    wallet.refuse = (k) => k === walkParts + 2;
    const mid = await w.resume(first.sequenceId);
    expect(mid).toMatchObject({ state: "PARTIAL", committed: walkParts });
    const keys = markKeys(p.parts.slice(0, walkParts));
    const was = new Map((await headsOf(keys)).map((h, k) => [keys[k] as string, h] as const));
    // the release lands (its count is stale: part 2's marks now stand below)
    await state(wa, release);
    expect(await pathShows(P)).toBe(false);
    // a node that says every walk mark is as it was: the read passes, the kernel guard (part 1's deepest) refuses
    const sends = wallet.sends;
    const lied = await (await liarFor(was, wallet, j)).resume(first.sequenceId);
    expect(lied).toMatchObject({
      state: "PARTIAL",
      committed: walkParts,
      reason: { code: "STALE", revert: { error: "E_READSET_STALE" } },
    });
    expect(wallet.sends).toBe(sends);
    // the honest node: refused at the read, naming part 1's deepest mark
    expect((await w.resume(first.sequenceId)).reason).toMatchObject({
      code: "PRIOR_PART_MOVED",
      prior: { index: walkParts, part: f, child: (part1.at(-1) as ActionData).role.toLowerCase() },
    });
  }, 300_000);

  // Item 3: with no room in the read set, the earlier parts' marks come before the part's decision heads, and what
  // still goes unguarded is named (UNGUARDED_HEADS, once, and on the part). A document that states a smaller read set.
  it("no room in the read set: the data part keeps its writes and one earlier mark; the rest is named UNGUARDED_HEADS, and it lands", async () => {
    const P = Array.from({ length: 40 }, (_, k) => `csq${k}`);
    const s = await splitSave(P, 3_000_000n);
    expect(s.walkParts).toBeGreaterThanOrEqual(2);
    const data = s.p.parts[s.walkParts] as unknown as { guard?: { position: Hex; term: string }[] };
    const writes = new Set(
      (data.guard ?? [])
        .filter((h) => h.term === "written" || h.term === "writtenUnread")
        .map((h) => h.position.toLowerCase()),
    ).size;
    const small = createEfs({
      rpcs: [fixture.rpcUrl],
      deployment: {
        ...deployment,
        limits: { ...deployment.limits, maxReadSetPositions: writes + 1 },
      },
    });
    const notices: { parts: readonly number[]; reason: Reason }[] = [];
    const onProgress = (_p: unknown, e: { kind: string }) => {
      if (e.kind === "notice") notices.push(e as never);
    };
    const smallWriter = await annWriter(s.wallet, s.journal, small);
    // The person refuses the part in the wallet: nothing went out, so nothing is announced (E5).
    const sends = s.wallet.sends;
    s.wallet.refuse = (k) => k === sends + 1;
    const refused = await smallWriter.resume(s.first.sequenceId, { onProgress });
    expect(refused.reason?.code).toBe("USER_REJECTED");
    expect(notices).toEqual([]);
    expect(refused.notices).toBeUndefined();
    s.wallet.refuse = () => false;
    const done = await smallWriter.resume(s.first.sequenceId, { onProgress });
    expect(done.state).toBe("COMPLETE");
    const rec = await s.journal.getSequence(done.sequenceId);
    const part = rec?.parts[s.walkParts];
    expect(part?.priorGuard).toHaveLength(1); // the latest walk part's deepest
    const decisions = new Set(
      (data.guard ?? [])
        .filter((h) => !h.term.startsWith("written"))
        .map((h) => h.position.toLowerCase()),
    );
    expect(new Set(part?.guardDropped ?? []).size).toBe(decisions.size);
    const { guarded } = priorMarks(rec?.parts ?? [], s.walkParts);
    expect(guarded.length).toBeGreaterThanOrEqual(2);
    expect(part?.priorGuard?.[0]?.position).toBe(guarded[0]?.position); // the latest part's, first
    expect(part?.unguarded).toEqual({
      positions: [...guarded.slice(1).map((m) => m.position), ...(part?.guardDropped ?? [])],
    });
    expect(notices).toEqual([
      {
        kind: "notice",
        parts: [s.walkParts],
        reason: expect.objectContaining({
          code: "UNGUARDED_HEADS",
          unguarded: {
            index: s.walkParts,
            planId: part?.planId,
            positions: part?.unguarded?.positions,
          },
        }),
      },
    ]);
    expect(done.notices?.map((x) => x.code)).toEqual(["UNGUARDED_HEADS"]);
    expect(await pathShows(P)).toBe(true);
  }, 300_000);

  // Item 5(d): a part of one unit over the cap only with the added heads is never refused for good: it is sent with
  // the read as the only check there, named UNGUARDED_HEADS. A document whose cap sits between the two estimates.
  it("a one-unit part over the cap only with the earlier parts' heads: sent with the read as the check (UNGUARDED_HEADS), never refused for good", async () => {
    const P = Array.from({ length: 24 }, (_, k) => `csc${k}`);
    const s = await splitSave(P, 3_000_000n);
    const rec = await s.journal.getSequence(s.first.sequenceId);
    const part = rec?.parts[s.walkParts] as SequencePart;
    expect(part.units?.length ?? 1).toBe(1); // one unit: nothing to cut between
    // the two estimates: the part as planned, and with the earlier parts' heads its send adds
    const { guarded } = priorMarks(rec?.parts ?? [], s.walkParts);
    const keys = guarded.map((m) => bindingKey(A, m.position));
    const heads = (await headsOf(keys)) as unknown as PriorHeadRead[];
    const added = priorGuard(
      A,
      guarded,
      heads.map((h) => ({ ...h, state: Number(h.state), strength: Number(h.strength) })),
    );
    const input = { actions: part.actions, bodies: part.bodies, effects: part.effects };
    const own = part.guard ?? [];
    const plans = await Promise.all(
      [own, [...own, ...added]].map(async (g) => {
        const x = await s.w.planActions({ ...input, ...(g.length ? { guard: g } : {}) });
        if (x.status !== "PLANNED") throw new Error(x.status);
        const e = await estimate(efs, x.plan);
        if (!("gas" in e)) throw new Error("no estimate");
        return { plan: x.plan, gas: e.gas };
      }),
    );
    const [bare, guarded2] = plans as [(typeof plans)[0], (typeof plans)[0]];
    expect(guarded2.gas).toBeGreaterThan(bare.gas);
    const capped = (cap: bigint) =>
      ({
        ...efs.deployment,
        chain: { ...efs.deployment.chain, txGasCap: cap },
      }) as typeof efs.deployment;
    let lo = bare.gas;
    let hi = bare.gas * 2n;
    while (lo < hi) {
      const mid = (lo + hi) / 2n;
      if (planGasLimit(capped(mid), bare.plan, bare.gas).ok) hi = mid;
      else lo = mid + 1n;
    }
    expect(planGasLimit(capped(lo), guarded2.plan, guarded2.gas).ok).toBe(false);
    const tight = createEfs({
      rpcs: [fixture.rpcUrl],
      deployment: { ...deployment, chain: { ...deployment.chain, txGasCap: Number(lo) } },
    });
    const done = await (await annWriter(s.wallet, s.journal, tight)).resume(s.first.sequenceId);
    expect(done.state).toBe("COMPLETE");
    const after = (await s.journal.getSequence(done.sequenceId))?.parts[s.walkParts];
    expect(after?.priorGuard).toBeUndefined();
    expect(after?.unguarded).toEqual({ positions: guarded.map((m) => m.position) });
    expect(done.notices?.map((x) => x.code)).toEqual(["UNGUARDED_HEADS"]);
    expect(await pathShows(P)).toBe(true);
  }, 300_000);

  // Item 6: a part refused for funds is sent again as the same plan; what it relies on is read again first.
  it("a part refused for funds, a repair, then Continue: refused PRIOR_PART_MOVED before it is sent again", async () => {
    const P = Array.from({ length: 24 }, (_, k) => `csf${k}`);
    const wallet = annWallet();
    const j = memoryJournal();
    const w = await annWriter(wallet, j);
    const p = planned(
      await planCreateFile(
        efs,
        w,
        { folder: path(...P), name: "s.txt", content: text("s\n") },
        { txGasCap: 3_000_000n },
      ),
    );
    const walkParts = p.review.stages.filter((x) => x === "folders").length;
    wallet.poor = (k) => k === walkParts + 1;
    const first = await w.runSequence(p.parts, { settleMs: 300 });
    expect(first).toMatchObject({ committed: walkParts, reason: { code: "INSUFFICIENT_FUNDS" } });
    await repairFrom2ndSession(P);
    wallet.poor = () => false;
    const sends = wallet.sends;
    const again = await w.resume(first.sequenceId, { settleMs: 300 });
    expect(again.reason).toMatchObject({
      code: "PRIOR_PART_MOVED",
      prior: { index: walkParts, child: id(P), found: { state: 3 } },
    });
    expect(wallet.sends).toBe(sends); // the stored plan was not sent again
    expect(await pathShows(P)).toBe(false);
  }, 300_000);

  // The atomic-batch path: parts after one already committed go in one EIP-5792 request; a part whose places hang
  // under the committed part's marks guards them (a part in the same request lands with it, or none does).
  it("an atomic batch after a walk part landed: each part of the request guards the committed part's deepest mark, and it lands", async () => {
    const P = Array.from({ length: 40 }, (_, k) => `csb${k}`);
    const wallet = annWallet();
    const j = memoryJournal();
    const w = await annWriter(wallet, j);
    const p = planned(
      await planCreateFile(
        efs,
        w,
        { folder: path(...P), name: "s.txt", content: text("s\n") },
        { txGasCap: 3_000_000n },
      ),
    );
    const walkParts = p.review.stages.filter((x) => x === "folders").length;
    expect(walkParts).toBeGreaterThanOrEqual(2);
    const f = firstMarked(p.parts);
    wallet.refuse = (k) => k === f + 2;
    const first = await w.runSequence(p.parts);
    expect(first).toMatchObject({ state: "PARTIAL", committed: f + 1 });
    // From another device, the committed part's deepest folder is pinned: a change of number that still shows it, so
    // no refusal; the guard is built from the head as read then (a new snapshot, not the refused attempt's).
    const deepest = marksIn(p.parts[f]).at(-1) as ActionData;
    await state(wa, [markAction(deepest.subject, deepest.role, deepest.expectedRevision + 1n, 1)]);
    const key = bindingKey(A, positionKey(deepest.purpose, deepest.subject, deepest.role));
    const [now] = (await headsOf([key])) as unknown as PriorHeadRead[];
    const h = now as PriorHeadRead;
    expect(Number(h.strength)).toBe(1);
    const atomic = annWallet({ atomic: true });
    const done = await (await annWriter(atomic, j)).resume(first.sequenceId);
    expect(done.state).toBe("COMPLETE");
    expect(atomic.batches[0]).toBeGreaterThan(1);
    expect(atomic.sends).toBe(0);
    const rec = await j.getSequence(done.sequenceId);
    const inFirst = atomic.batches[0] as number;
    // the first request: every part hangs under the committed part's marks (the climb follows the save's path past
    // the marks in the same request, which land with it or not at all, so none of those is guarded) and guards that
    // part's deepest, with the head as read after the pin
    const firstRequest = rec?.parts.slice(f + 1, f + 1 + inFirst) ?? [];
    expect(firstRequest.map((x) => x.priorGuard?.length ?? 0)).toEqual(
      Array.from({ length: inFirst }, () => 1),
    );
    const snap = headSnapshotHash(
      Number(h.state),
      h.revision,
      h.admission,
      h.target.toLowerCase() as Hex,
    );
    for (const x of firstRequest) {
      expect(x.priorGuard?.[0]?.position.toLowerCase()).toBe(
        positionKey(deepest.purpose, deepest.subject, deepest.role).toLowerCase(),
      );
      expect(x.priorGuard?.[0]?.expected).toBe(snap);
    }
    expect(await pathShows(P)).toBe(true);
  }, 300_000);

  it("unpin and unmark at a folder that holds the author's file: never released while the data is there", async () => {
    // A walk-marked folder with a file in it: unmark is refused HAS_DATA, naming the place (Hide is for a full folder).
    await file(wa, ["cud1", "cud2"], "d.txt");
    expect(await planFolderMark(efs, wa, { path: ["cud1", "cud2"], act: "unmark" })).toMatchObject({
      status: "REFUSED",
      code: "HAS_DATA",
      place: { words: ["cud1", "cud2"], id: id(["cud1", "cud2"]) },
    });
    // Pinned with a file in it: Unpin keeps it as a mark of 0 (a number change, no release, no cascade).
    await run(wa, planNewFolder(efs, wa, { path: ["cud1", "cud2"] }));
    const p = await run(wa, planFolderMark(efs, wa, { path: ["cud1", "cud2"], act: "unmark" }));
    expect(p.review).toMatchObject({ dataInside: true, unpin: "KEPT_DATA_INSIDE" });
    expect(p.review.cascade).toBeUndefined();
    expect((await shown(A, ["cud1"])).get("cud2")).toBe(0);
    expect(await pathShows(["cud1", "cud2"])).toBe(true);
  });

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

  it("no tidy-up at a place that is not a shared path: a created folder and a home plan no cascade, no mark release", async () => {
    const noRelease = (parts: readonly { actions: ActionData[] }[]) =>
      expect(parts.flatMap((x) => x.actions).some((a) => a.purpose === SUBFOLDER)).toBe(false);
    // A created folder (its record, not a shared path): its last file removed, nothing to cascade.
    const root = { kind: "folder" as const, directory: deployment.root.directoryRecordId as Hex };
    const made = planned(
      await planCreateFolder(efs, wa, { folder: root, name: `cnc-${Date.now()}`, lens: [A] }),
    );
    expect((await wa.runSequence(made.parts)).state).toBe("COMPLETE");
    const dir = { kind: "folder" as const, directory: made.review.created.directory };
    await run(wa, planCreateFile(efs, wa, { folder: dir, name: "c.txt", content: text("c\n") }));
    const rm = await run(
      wa,
      planRemoveEntries(efs, wa, { entries: [{ folder: dir, name: "c.txt" }] }),
    );
    expect(rm.review.cascade ?? null).toBeNull();
    noRelease(rm.parts as never);
    // A home: its last file removed, and its last tag taken back: nothing to cascade either.
    const home = { kind: "home" as const, address: ann.address };
    await run(wa, planCreateFile(efs, wa, { folder: home, name: "cnh.txt", content: text("h\n") }));
    const rh = await run(
      wa,
      planRemoveEntries(efs, wa, { entries: [{ folder: home, name: "cnh.txt" }] }),
    );
    expect(rh.review.cascade ?? null).toBeNull();
    noRelease(rh.parts as never);
    const tagged = { kind: "address" as const, address: ben.address };
    await run(wa, planTag(efs, wa, { topic: home, targets: [tagged] }));
    const ut = await run(wa, planUntag(efs, wa, { topic: home, targets: [tagged] }));
    expect(ut.review.cascade ?? null).toBeNull();
    noRelease(ut.parts as never);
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

  // Re-review of 29f5ed5 (PM 2026-12-11), item A: a save under an EXISTING folder (its root level a decision head, so
  // the files planner prices its parts again with the decisions on) keeps the stand-in heads on every part.
  it("a split save under an existing folder: the planner's stand-ins equal the heads each part adds", async () => {
    const top = "cra0";
    await file(wa, [top], "cra.txt");
    const P = [top, ...Array.from({ length: 30 }, (_, k) => `cra${k + 1}`)];
    const wallet = annWallet();
    const j = memoryJournal();
    const w = await annWriter(wallet, j);
    const p = planned(
      await planCreateFile(
        efs,
        w,
        { folder: path(...P), name: "cra.txt", content: text("cra\n") },
        { txGasCap: 3_000_000n },
      ),
    );
    const walkParts = p.review.stages.filter((x) => x === "folders").length;
    expect(walkParts).toBeGreaterThanOrEqual(2);
    // the data part carries the root level's decision head (the folder stood before the save)
    const rootPos = positionKey(SUBFOLDER, ROOT_PLACE, id([top])).toLowerCase();
    const data = p.parts.at(-1) as unknown as { guard?: { position: Hex; term: string }[] };
    expect(
      data.guard?.some(
        (h) => h.position.toLowerCase() === rootPos && !h.term.startsWith("written"),
      ),
    ).toBe(true);
    const stand = p.parts.map((x) => (x as { priorHeads?: number }).priorHeads ?? 0);
    expect(stand.at(-1)).toBeGreaterThan(0);
    const done = await w.runSequence(p.parts);
    expect(done.state).toBe("COMPLETE");
    const rec = await j.getSequence(done.sequenceId);
    expect(rec?.parts.map((x) => x.priorGuard?.length ?? 0)).toEqual(stand);
    expect(await pathShows(P)).toBe(true);
  }, 300_000);

  // Item C: the climb goes by the save's paths, past a level that stood before the save. /crg0/crg1 is marked (crg1
  // under crg0) but crg0 is not shown at the root: the save marks the root's level in a walk part, the level below
  // stands, the deeper ones are marked again. The root's level is released between parts: the data part is refused.
  it("a level that stood before the save between its marks: the mark above it is read, and its move refuses the part", async () => {
    const G = ["crg0", "crg1"];
    await file(wa, G, "crg.txt");
    const rootKey = bindingKey(A, positionKey(SUBFOLDER, ROOT_PLACE, id(G.slice(0, 1))));
    const unmarkRoot = async () => {
      const [h] = (await headsOf([rootKey])) as unknown as PriorHeadRead[];
      await state(wa, [
        unmarkAction(ROOT_PLACE, id(G.slice(0, 1)), BigInt((h as PriorHeadRead).revision)),
      ]);
    };
    await unmarkRoot();
    expect(await pathShows(G)).toBe(false);
    const P = [...G, ...Array.from({ length: 30 }, (_, k) => `crg${k + 2}`)];
    const wallet = annWallet();
    const j = memoryJournal();
    const w = await annWriter(wallet, j);
    const p = planned(
      await planCreateFile(
        efs,
        w,
        { folder: path(...P), name: "crg.txt", content: text("crg\n") },
        { txGasCap: 3_000_000n },
      ),
    );
    const walkParts = p.review.stages.filter((x) => x === "folders").length;
    expect(walkParts).toBeGreaterThanOrEqual(2);
    // the root's level is a walk mark; the level below it stood before the save (a decision head, not a mark)
    expect(markKeys(p.parts)).toContain(rootKey.toLowerCase());
    const below = bindingKey(A, positionKey(SUBFOLDER, id(G.slice(0, 1)), id(G))).toLowerCase();
    expect(markKeys(p.parts)).not.toContain(below);
    wallet.refuse = (k) => k === p.parts.length;
    const first = await w.runSequence(p.parts);
    expect(first).toMatchObject({ state: "PARTIAL", committed: p.parts.length - 1 });
    expect(await pathShows(P)).toBe(true);
    await unmarkRoot();
    wallet.refuse = () => false;
    const sends = wallet.sends;
    const again = await w.resume(first.sequenceId);
    expect(again.reason).toMatchObject({
      code: "PRIOR_PART_MOVED",
      prior: { child: id(G.slice(0, 1)) },
    });
    expect(wallet.sends).toBe(sends);
  }, 300_000);

  // Item B: a decision head left out of the guard for room is read at the send like the earlier parts' marks. A part
  // with two paths, one of them a chain that stood before the save; that chain moves between parts: refused unsent.
  it("a two-path part short of room: its left-out pre-existing chain moved between parts, refused unsent (STALE)", async () => {
    const old = ["crb0", "crb1"];
    const made = await file(wa, old, "crb-target.txt");
    const target = (made.review as unknown as { file: { kind: "file"; subject: Hex } }).file;
    const P = Array.from({ length: 30 }, (_, k) => `crb${k + 2}`);
    const wallet = annWallet();
    const j = memoryJournal();
    const w = await annWriter(wallet, j);
    const p = planned(
      await planLinkEntries(
        efs,
        w,
        {
          entries: [
            { folder: path(...old), name: "crb-a.txt", target },
            { folder: path(...P), name: "crb-b.txt", target },
          ],
          lens: { principals: [A] },
        },
        { txGasCap: 3_000_000n },
      ),
    );
    const walkParts = p.review.stages.filter((x) => x === "folders").length;
    expect(walkParts).toBeGreaterThanOrEqual(2);
    const data = p.parts.at(-1) as unknown as { guard?: { position: Hex; term: string }[] };
    const oldPos = [
      positionKey(SUBFOLDER, ROOT_PLACE, id(old.slice(0, 1))),
      positionKey(SUBFOLDER, id(old.slice(0, 1)), id(old)),
    ].map((x) => x.toLowerCase());
    const decisions = (data.guard ?? []).filter((h) => !h.term.startsWith("written"));
    for (const q of oldPos) expect(decisions.map((h) => h.position.toLowerCase())).toContain(q);
    const writes = new Set(
      (data.guard ?? [])
        .filter((h) => h.term.startsWith("written"))
        .map((h) => h.position.toLowerCase()),
    ).size;
    wallet.refuse = (k) => k === p.parts.length;
    const first = await w.runSequence(p.parts);
    expect(first).toMatchObject({ state: "PARTIAL", committed: p.parts.length - 1 });
    // From another device, the old chain's top folder is pinned: its head moves (it still shows).
    const key = bindingKey(A, oldPos[0] as Hex);
    const [h] = (await headsOf([key])) as unknown as PriorHeadRead[];
    await state(wa, [
      markAction(ROOT_PLACE, id(old.slice(0, 1)), BigInt((h as PriorHeadRead).revision), 1),
    ]);
    // A document that states a read set with room for the writes alone: every decision head is left out.
    const small = createEfs({
      rpcs: [fixture.rpcUrl],
      deployment: { ...deployment, limits: { ...deployment.limits, maxReadSetPositions: writes } },
    });
    wallet.refuse = () => false;
    const sends = wallet.sends;
    const again = await (await annWriter(wallet, j, small)).resume(first.sequenceId);
    expect(again).toMatchObject({
      state: "PARTIAL",
      reason: { code: "STALE", retry: "after-replan" },
    });
    expect(again.reason?.detail).toContain(oldPos[0] as string);
    expect(wallet.sends).toBe(sends);
    // with room, the same head rides the guard: the kernel refuses it after the send (E_READSET_STALE), never lands
    const roomy = await (await annWriter(wallet, j)).resume(first.sequenceId);
    expect(roomy.reason).toMatchObject({ code: "STALE" });
    // The same shape with nothing moved: the left-out chain is read as planned, and the save lands.
    const Q = Array.from({ length: 30 }, (_, k) => `crbq${k}`);
    const q = planned(
      await planLinkEntries(
        efs,
        w,
        {
          entries: [
            { folder: path(...old), name: "crb-c.txt", target },
            { folder: path(...Q), name: "crb-d.txt", target },
          ],
          lens: { principals: [A] },
        },
        { txGasCap: 3_000_000n },
      ),
    );
    const qj = memoryJournal();
    const at = wallet.sends;
    wallet.refuse = (k) => k === at + q.parts.length;
    const qFirst = await (await annWriter(wallet, qj)).runSequence(q.parts);
    expect(qFirst).toMatchObject({ state: "PARTIAL", committed: q.parts.length - 1 });
    wallet.refuse = () => false;
    const fine = await (await annWriter(wallet, qj, small)).resume(qFirst.sequenceId);
    expect(fine.reason).toBeUndefined();
    expect(fine.state).toBe("COMPLETE");
    const qrec = await qj.getSequence(fine.sequenceId);
    expect(qrec?.parts.at(-1)?.guardDropped).toEqual(expect.arrayContaining(oldPos));
    expect(await pathShows(Q)).toBe(true);
  }, 300_000);

  // Item D: each part (and attempt) that leaves heads out is told, not only the first. Item E4: a writer that adds no
  // heads is told once per save.
  it("two parts short of room are two notices; a writer with the guard off is told once per save", async () => {
    const P = Array.from({ length: 40 }, (_, k) => `crd${k}`);
    const wallet = annWallet();
    const j = memoryJournal();
    const p = planned(
      await planCreateFile(
        efs,
        await annWriter(wallet, j),
        { folder: path(...P), name: "crd.txt", content: text("crd\n") },
        { txGasCap: 3_000_000n },
      ),
    );
    // A document that states a read set with room for the largest part's own heads alone.
    const room = Math.max(
      ...p.parts.map((x) => new Set((x.guard ?? []).map((h) => h.position)).size),
    );
    const small = createEfs({
      rpcs: [fixture.rpcUrl],
      deployment: { ...deployment, limits: { ...deployment.limits, maxReadSetPositions: room } },
    });
    const notices: { parts: readonly number[]; reason: Reason }[] = [];
    const done = await (await annWriter(wallet, j, small)).runSequence(p.parts, {
      onProgress: (_p, e) => {
        if (e.kind === "notice") notices.push(e as never);
      },
    });
    expect(done.reason).toBeUndefined();
    expect(done.state).toBe("COMPLETE");
    const rec = await j.getSequence(done.sequenceId);
    const short = (rec?.parts ?? []).flatMap((x, k) => (x.unguarded ? [k] : []));
    expect(short.length).toBeGreaterThanOrEqual(2);
    expect(notices.map((n) => n.parts)).toEqual(short.map((k) => [k]));
    expect(notices.map((n) => n.reason.unguarded?.index)).toEqual(short);
    expect(done.notices?.map((x) => x.unguarded?.index)).toEqual(short);
    // the guard off: nothing added, one notice for the save
    const Q = Array.from({ length: 40 }, (_, k) => `cre${k}`);
    const off = planned(
      await planCreateFile(
        efs,
        { principal: A, guard: "never" },
        { folder: path(...Q), name: "cre.txt", content: text("cre\n") },
        { txGasCap: 3_000_000n },
      ),
    );
    const told: Reason[] = [];
    const never = await createWriter(efs, {
      authorizer: {
        kind: "eip1193",
        profile: "direct",
        provider: annWallet(),
        account: ann.address,
      },
      journal: memoryJournal(),
      guard: "never",
    });
    const offDone = await never.runSequence(off.parts, {
      onProgress: (_p, e) => {
        if (e.kind === "notice") told.push((e as unknown as { reason: Reason }).reason);
      },
    });
    expect(offDone.state).toBe("COMPLETE");
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({
      code: "UNGUARDED_HEADS",
      unguarded: { positions: [], off: true },
    });
    expect(offDone.notices).toHaveLength(1);
    expect(await pathShows(P)).toBe(true);
    expect(await pathShows(Q)).toBe(true);
  }, 600_000);

  // PM review of 618a794. One rule: a head a part relies on and does not write is guarded, or read at the send with
  // the part refused unsent if it moved. Pin (or pin again) a level: its head moves, the folder still shows.
  const pinAt = async (words: readonly string[]) => {
    const key = bindingKey(A, positionKey(SUBFOLDER, id(words.slice(0, -1)), id(words)));
    const [h] = (await headsOf([key])) as unknown as PriorHeadRead[];
    const x = h as PriorHeadRead;
    await state(wa, [
      markAction(id(words.slice(0, -1)), id(words), BigInt(x.revision), Number(x.strength) ? 0 : 1),
    ]);
  };
  const readsOf = (part: unknown) =>
    ((part as { reads?: { position: Hex }[] }).reads ?? []).map((h) => h.position.toLowerCase());

  // Must-fix 1: heads dropped at PLAN time (the chain's own read set, 128 positions, too small for a 135-level chain)
  // ride on the part and are read at the send, with or without earlier marks: a one-part save (by the sequence and by
  // writer.send alone) and a split one, each refused unsent when a dropped level moved.
  it("levels the plan had no room to guard are read at the send: one part, a plan sent alone, a split save; a moved one refuses it unsent (STALE)", async () => {
    const D = Array.from({ length: 135 }, (_, k) => `crp${k}`);
    await file(wa, D, "crp.txt");
    const top = positionKey(SUBFOLDER, ROOT_PLACE, id(D.slice(0, 1))).toLowerCase();
    const wallet = annWallet();
    const j = memoryJournal();
    const w = await annWriter(wallet, j);
    const one = planned(
      await planCreateFile(efs, w, {
        folder: path(...D),
        name: "crp-1.txt",
        content: text("crp-1\n"),
      }),
    );
    expect(one.parts).toHaveLength(1);
    // nearest the data kept: the top levels are the ones left out, named on the review and carried as reads
    expect(readsOf(one.parts[0])).toContain(top);
    expect(one.review.unguarded.map((u) => u.id.toLowerCase())).toContain(id(D.slice(0, 1)));
    await pinAt(D.slice(0, 1));
    const sends = wallet.sends;
    const seq = await w.runSequence(one.parts);
    expect(seq.reason).toMatchObject({ code: "STALE", retry: "after-replan" });
    expect(seq.reason?.detail).toContain(top);
    // the positions reach the sequence's caller on the Reason, not only in its text
    expect(seq.reason?.moved).toEqual([top]);
    // the same part planned and sent alone (no sequence): the plan carries the reads, and the send reads them
    const alone = await w.planActions(one.parts[0] as never);
    if (alone.status !== "PLANNED") throw new Error(toJson(alone));
    expect(alone.plan.reads?.map((h) => h.position)).toContain(top);
    const sent = await w.send(alone.plan);
    expect(sent).toMatchObject({ status: "STALE" });
    expect((sent as { moved?: Hex[] }).moved).toContain(top);
    expect(wallet.sends).toBe(sends);
    // planned again from the pinned chain, it lands
    const again = planned(
      await planCreateFile(efs, w, {
        folder: path(...D),
        name: "crp-1.txt",
        content: text("crp-1\n"),
      }),
    );
    expect((await w.runSequence(again.parts)).state).toBe("COMPLETE");
    // Split: the deep chain and 60 new levels; the data part's plan-time reads are read after the walk's parts landed.
    const P = [...D, ...Array.from({ length: 60 }, (_, k) => `crpn${k}`)];
    const p = planned(
      await planCreateFile(
        efs,
        w,
        { folder: path(...P), name: "crp-2.txt", content: text("crp-2\n") },
        { txGasCap: 6_000_000n },
      ),
    );
    expect(p.parts.length).toBeGreaterThan(1);
    expect(readsOf(p.parts.at(-1))).toContain(top);
    const at = wallet.sends;
    wallet.refuse = (k) => k === at + p.parts.length;
    const first = await w.runSequence(p.parts);
    expect(first).toMatchObject({ state: "PARTIAL", committed: p.parts.length - 1 });
    await pinAt(D.slice(0, 1));
    wallet.refuse = () => false;
    const before = wallet.sends;
    const resumed = await w.resume(first.sequenceId);
    expect(resumed.reason).toMatchObject({ code: "STALE", retry: "after-replan" });
    expect(resumed.reason?.detail).toContain(top);
    expect(wallet.sends).toBe(before);
  }, 600_000);

  // The atomic-batch send reads every plan's reads too, before the wallet is asked for the request.
  it("an atomic batch whose part carries plan-time reads: a moved one refuses its request unsent (STALE)", async () => {
    const D = Array.from({ length: 135 }, (_, k) => `crw${k}`);
    await file(wa, D, "crw.txt");
    const top = positionKey(SUBFOLDER, ROOT_PLACE, id(D.slice(0, 1))).toLowerCase();
    const P = [...D, ...Array.from({ length: 9 }, (_, k) => `crwn${k}`)];
    const wallet = annWallet();
    const j = memoryJournal();
    const w = await annWriter(wallet, j);
    const p = planned(
      await planCreateFile(
        efs,
        w,
        { folder: path(...P), name: "crw-2.txt", content: text("crw-2\n") },
        { txGasCap: 6_000_000n },
      ),
    );
    expect(p.parts).toHaveLength(3); // two walk parts, then the data part
    expect(readsOf(p.parts.at(-1))).toContain(top);
    wallet.refuse = (k) => k === 2;
    const first = await w.runSequence(p.parts);
    expect(first).toMatchObject({ state: "PARTIAL", committed: 1 });
    await pinAt(D.slice(0, 1));
    const atomic = annWallet({ atomic: true });
    const again = await (await annWriter(atomic, j)).resume(first.sequenceId);
    expect(again.reason).toMatchObject({ code: "STALE", retry: "after-replan" });
    expect(again.reason?.detail).toContain(top);
    // the second walk part and the data part go in one request: it was never made
    expect(again.committed).toBe(1);
    expect(atomic.batches).toEqual([]);
    expect(atomic.sends).toBe(0);
  }, 600_000);

  // Must-fix 2: a funds resend reads exactly what its stored plan left out, whatever the writer resuming it.
  it("a part refused for funds after leaving a head out for room: resumed with the guard off, or with room, a moved one refuses it unsent", async () => {
    const old = ["crq0", "crq1"];
    const made = await file(wa, old, "crq-target.txt");
    const target = (made.review as unknown as { file: { kind: "file"; subject: Hex } }).file;
    const P = Array.from({ length: 30 }, (_, k) => `crq${k + 2}`);
    const wallet = annWallet();
    const j = memoryJournal();
    const p = planned(
      await planLinkEntries(
        efs,
        await annWriter(wallet, j),
        {
          entries: [
            { folder: path(...old), name: "crq-a.txt", target },
            { folder: path(...P), name: "crq-b.txt", target },
          ],
          lens: { principals: [A] },
        },
        { txGasCap: 3_000_000n },
      ),
    );
    const data = p.parts.at(-1) as unknown as { guard?: { position: Hex; term: string }[] };
    const writes = new Set(
      (data.guard ?? [])
        .filter((h) => h.term.startsWith("written"))
        .map((h) => h.position.toLowerCase()),
    ).size;
    const D = positionKey(SUBFOLDER, ROOT_PLACE, id(old.slice(0, 1))).toLowerCase();
    const at = wallet.sends;
    wallet.refuse = (k) => k === at + p.parts.length;
    const first = await (await annWriter(wallet, j)).runSequence(p.parts);
    expect(first).toMatchObject({ state: "PARTIAL", committed: p.parts.length - 1 });
    wallet.refuse = () => false;
    // The data part's attempt, through a document with room for its writes alone: D left out, then refused for funds.
    const small = createEfs({
      rpcs: [fixture.rpcUrl],
      deployment: { ...deployment, limits: { ...deployment.limits, maxReadSetPositions: writes } },
    });
    const poorAt = wallet.sends + 1;
    wallet.poor = (k) => k === poorAt;
    const funds = await (await annWriter(wallet, j, small)).resume(first.sequenceId, {
      settleMs: 300,
    });
    expect(funds.reason).toMatchObject({ code: "INSUFFICIENT_FUNDS" });
    const rec = await j.getSequence(first.sequenceId);
    expect(rec?.parts.at(-1)?.guardDropped).toContain(D);
    wallet.poor = () => false;
    await pinAt(old.slice(0, 1));
    const sends = wallet.sends;
    // the guard off: it would leave nothing out and read nothing of its own; the stored plan's reads are read
    const never = await createWriter(efs, {
      authorizer: { kind: "eip1193", profile: "direct", provider: wallet, account: ann.address },
      journal: j,
      guard: "never",
    });
    const off = await never.resume(first.sequenceId, { settleMs: 300 });
    expect(off.reason).toMatchObject({ code: "STALE", retry: "after-replan" });
    expect(off.reason?.detail).toContain(D);
    // with room for every head: still the stored plan's reads
    const roomy = await (await annWriter(wallet, j)).resume(first.sequenceId, { settleMs: 300 });
    expect(roomy.reason).toMatchObject({ code: "STALE", retry: "after-replan" });
    expect(wallet.sends).toBe(sends);
  }, 300_000);

  // A stored plan's reads are outside its id: a funds resend refuses a stored attempt that lost them (RECORD_DAMAGED,
  // nothing sent), and a send of the same plan id handed in without them still reads the stored ones.
  it("a stored plan's reads: an attempt that lost them is not sent again; a plan handed in without them still reads them", async () => {
    const old = ["crx0", "crx1"];
    const made = await file(wa, old, "crx-target.txt");
    const target = (made.review as unknown as { file: { kind: "file"; subject: Hex } }).file;
    const P = Array.from({ length: 30 }, (_, k) => `crx${k + 2}`);
    const wallet = annWallet();
    const j = memoryJournal();
    const p = planned(
      await planLinkEntries(
        efs,
        await annWriter(wallet, j),
        {
          entries: [
            { folder: path(...old), name: "crx-a.txt", target },
            { folder: path(...P), name: "crx-b.txt", target },
          ],
          lens: { principals: [A] },
        },
        { txGasCap: 3_000_000n },
      ),
    );
    const data = p.parts.at(-1) as unknown as { guard?: { position: Hex; term: string }[] };
    const writes = new Set(
      (data.guard ?? [])
        .filter((h) => h.term.startsWith("written"))
        .map((h) => h.position.toLowerCase()),
    ).size;
    const D = positionKey(SUBFOLDER, ROOT_PLACE, id(old.slice(0, 1))).toLowerCase();
    const at = wallet.sends;
    wallet.refuse = (k) => k === at + p.parts.length;
    const first = await (await annWriter(wallet, j)).runSequence(p.parts);
    expect(first).toMatchObject({ state: "PARTIAL", committed: p.parts.length - 1 });
    wallet.refuse = () => false;
    const small = createEfs({
      rpcs: [fixture.rpcUrl],
      deployment: { ...deployment, limits: { ...deployment.limits, maxReadSetPositions: writes } },
    });
    const poorAt = wallet.sends + 1;
    wallet.poor = (k) => k === poorAt;
    const funds = await (await annWriter(wallet, j, small)).resume(first.sequenceId, {
      settleMs: 300,
    });
    expect(funds.reason).toMatchObject({ code: "INSUFFICIENT_FUNDS" });
    wallet.poor = () => false;
    const planId = (await j.getSequence(first.sequenceId))?.parts.at(-1)?.planId as Hex;
    const stored = await j.get(planId);
    if (!stored) throw new Error("no attempt");
    expect(stored.plan.reads?.map((h) => h.position)).toContain(D);
    const sends = wallet.sends;
    // its reads stripped: not this part's publication any more
    const { reads: _r, ...bare } = stored.plan;
    await j.put({ ...stored, plan: bare });
    await expect(
      (await annWriter(wallet, j)).resume(first.sequenceId, { settleMs: 300 }),
    ).rejects.toMatchObject({ code: "RECORD_DAMAGED" });
    expect(wallet.sends).toBe(sends);
    // restored, and D moved: the same plan id handed in without its reads reads the stored ones
    await j.put(stored);
    await pinAt(old.slice(0, 1));
    const sent = await (await annWriter(wallet, j)).send(bare);
    expect(sent).toMatchObject({ status: "STALE", moved: [D] });
    expect(wallet.sends).toBe(sends);
  }, 300_000);

  // The rule stands on the read: a read that fails, or answers short, sends nothing and never asks the wallet.
  it("a plan whose reads can't be read is not sent: a failed read and a short answer, NOT_SENT, the wallet never asked", async () => {
    const F = ["cry0", "cry1", "cry2", "cry3"];
    await file(wa, F, "cry.txt");
    const doc = { ...deployment, limits: { ...deployment.limits, maxReadSetPositions: 2 } };
    const small = createEfs({ rpcs: [fixture.rpcUrl], deployment: doc });
    const wallet = annWallet();
    const j = memoryJournal();
    const p = planned(
      await planCreateFile(small, await annWriter(wallet, j, small), {
        folder: path(...F),
        name: "cry-2.txt",
        content: text("cry-2\n"),
      }),
    );
    expect(p.parts).toHaveLength(1);
    expect(readsOf(p.parts[0]).length).toBeGreaterThan(0);
    const one = await (await annWriter(wallet, j, small)).planActions(p.parts[0] as never);
    if (one.status !== "PLANNED") throw new Error(toJson(one));
    // reads of the wrong shape are refused where the plan is made, not first at the send
    const bad = await (await annWriter(wallet, j, small)).planActions({
      ...(p.parts[0] as never as object),
      reads: [{ ...(one.plan.reads?.[0] as GuardHead), expected: "0x01" as Hex }],
    } as never);
    expect(bad).toMatchObject({ status: "REFUSED", reason: { code: "INVALID" } });
    const failing = createEfs({
      rpcs: [fixture.rpcUrl],
      deployment: doc,
      fetch: lyingFetch(ledgerViewsAbi, "headSnapshots", () => {
        throw new Error("the node is down for this read");
      }),
    });
    const short = createEfs({
      rpcs: [fixture.rpcUrl],
      deployment: doc,
      fetch: lyingFetch(ledgerViewsAbi, "headSnapshots", (out) => [
        (out[0] as Hex[]).slice(1),
        (out[1] as Hex[]).slice(1),
      ]),
    });
    for (const e of [failing, short]) {
      const sent = await (await annWriter(wallet, j, e)).send(one.plan);
      expect(sent.status).toBe("NOT_SENT");
      expect(wallet.sends).toBe(0);
      expect(await j.get(one.plan.id)).toBeUndefined(); // nothing journaled: no write-ahead was made
    }
    // read as it is, it lands
    expect(await (await annWriter(wallet, j, small)).send(one.plan)).toMatchObject({
      status: "SUBMITTED",
    });
  }, 300_000);

  // A plan-time drop end to end for the tag planner and for a cascade's stop (the chain's own room, 128 positions).
  it("plan-time drops of the tag planner and of a cascade stop are read at the send: a moved one refuses unsent", async () => {
    const D = Array.from({ length: 135 }, (_, k) => `crz${k}`);
    await file(wa, D, "crz.txt");
    const top = positionKey(SUBFOLDER, ROOT_PLACE, id(D.slice(0, 1))).toLowerCase();
    const wallet = annWallet();
    const j = memoryJournal();
    const w = await annWriter(wallet, j);
    // the tag planner: a tag at the 135-level topic relies on every level; the top ones have no room
    const tag = planned(
      await planTag(efs, w, { topic: D, targets: [{ kind: "address", address: ben.address }] }),
    );
    expect(readsOf(tag.parts.at(-1))).toContain(top);
    await pinAt(D.slice(0, 1));
    const tagged = await w.runSequence(tag.parts);
    expect(tagged.reason).toMatchObject({ code: "STALE", moved: [top] });
    expect(wallet.sends).toBe(0);
    // a cascade stop: a file moved out of a pinned folder (the cascade stops there at once) into the deep folder,
    // whose levels fill the read set first; the stop is read at the send
    const S = ["crzs0"];
    await file(wa, S, "crzs.txt");
    await pinAt(S);
    const stop = positionKey(SUBFOLDER, ROOT_PLACE, id(S)).toLowerCase();
    const mv = planned(
      await planMoveEntries(efs, w, {
        moves: [{ from: { folder: path(...S), name: "crzs.txt" }, to: { folder: path(...D) } }],
      }),
    );
    expect(readsOf(mv.parts.at(-1))).toContain(stop);
    expect(
      mv.review.cascade?.unguarded?.map((u: { position: Hex }) => u.position.toLowerCase()),
    ).toContain(stop);
    await pinAt(S); // unpinned: the stop's head moved, the folder still shows
    const moved = await w.runSequence(mv.parts);
    expect(moved.reason).toMatchObject({ code: "STALE" });
    expect(moved.reason?.moved).toContain(stop);
    expect(wallet.sends).toBe(0);
  }, 600_000);

  // Item 4: the stored guard's snapshots are compared whether or not the part relies on earlier parts' marks.
  it("a one-part save refused for funds, then a level its guard holds pinned: no earlier marks, still refused unsent", async () => {
    const F = ["cro0", "cro1"];
    await file(wa, F, "cro.txt");
    const wallet = annWallet();
    const j = memoryJournal();
    const w = await annWriter(wallet, j);
    const p = planned(
      await planCreateFile(efs, w, { folder: path(...F), name: "cro-2.txt", content: text("2\n") }),
    );
    expect(p.parts).toHaveLength(1);
    const top = positionKey(SUBFOLDER, ROOT_PLACE, id(F.slice(0, 1))).toLowerCase();
    expect(
      ((p.parts[0] as unknown as { guard?: GuardHead[] }).guard ?? []).map((h) =>
        h.position.toLowerCase(),
      ),
    ).toContain(top);
    wallet.poor = (k) => k === 1;
    const first = await w.runSequence(p.parts, { settleMs: 300 });
    expect(first.reason).toMatchObject({ code: "INSUFFICIENT_FUNDS" });
    expect(priorMarks((await j.getSequence(first.sequenceId))?.parts ?? [], 0).all).toEqual([]);
    wallet.poor = () => false;
    await pinAt(F.slice(0, 1));
    const sends = wallet.sends;
    const again = await w.resume(first.sequenceId, { settleMs: 300 });
    expect(again.reason).toMatchObject({ code: "STALE", retry: "after-replan", moved: [top] });
    expect(wallet.sends).toBe(sends);
  }, 300_000);

  // Item a: a funds resend signs the stored plan's snapshots for the earlier parts' marks; a mark pinned since still
  // shows its folder, but the kernel would refuse the stored guard after the send. Refused unsent instead.
  it("a part refused for funds, then the earlier part's mark pinned: the stored guard's snapshot is stale, refused unsent", async () => {
    const P = Array.from({ length: 24 }, (_, k) => `crs${k}`);
    const wallet = annWallet();
    const j = memoryJournal();
    const w = await annWriter(wallet, j);
    const p = planned(
      await planCreateFile(
        efs,
        w,
        { folder: path(...P), name: "crs.txt", content: text("crs\n") },
        { txGasCap: 3_000_000n },
      ),
    );
    const walkParts = p.review.stages.filter((x) => x === "folders").length;
    wallet.poor = (k) => k === walkParts + 1;
    const first = await w.runSequence(p.parts, { settleMs: 300 });
    expect(first).toMatchObject({ committed: walkParts, reason: { code: "INSUFFICIENT_FUNDS" } });
    const rec = await j.getSequence(first.sequenceId);
    const guarded = rec?.parts[walkParts]?.priorGuard?.[0];
    expect(guarded).toBeDefined();
    const deepest = marksIn(p.parts[walkParts - 1]).at(-1) as ActionData;
    expect(guarded?.position.toLowerCase()).toBe(
      positionKey(deepest.purpose, deepest.subject, deepest.role).toLowerCase(),
    );
    await state(wa, [markAction(deepest.subject, deepest.role, deepest.expectedRevision + 1n, 1)]);
    wallet.poor = () => false;
    const sends = wallet.sends;
    const again = await w.resume(first.sequenceId, { settleMs: 300 });
    expect(again.reason).toMatchObject({ code: "STALE", retry: "after-replan" });
    expect(again.reason?.detail).toContain(guarded?.position.toLowerCase() as string);
    expect(wallet.sends).toBe(sends);
    expect(await pathShows(P)).toBe(true);
  }, 300_000);

  // Item b and the snapshot encoding: every walk planner carries the save's path links on its first part, and the
  // snapshot LedgerViews.headSnapshots serves is the `expected` each planner computed, for every kind of head it
  // guards or reads (written, decided on, a stop): a mismatch would show here as a head "moved" with nothing moved.
  it("each walk planner carries the path's links; headSnapshots serves exactly the snapshots planned, for every kind of head", async () => {
    const linksOf = (words: readonly string[]) =>
      words.map((_, k) => ({ parent: id(words.slice(0, k)), child: id(words.slice(0, k + 1)) }));
    const lowerLinks = (x: unknown) =>
      ((x as { levels?: { parent: Hex; child: Hex }[] }).levels ?? []).map((l) => ({
        parent: l.parent.toLowerCase(),
        child: l.child.toLowerCase(),
      }));
    const T = ["crt0", "crt1", "crt2"];
    const tag = planned(
      await planTag(efs, wa, { topic: T, targets: [{ kind: "address", address: ben.address }] }),
    );
    const N = ["crn0", "crn1", "crn2"];
    const folder = planned(await planNewFolder(efs, wa, { path: N }));
    // a repair: data at a place whose top level was released
    const R = ["crr0", "crr1", "crr2"];
    await file(wa, R, "crr.txt");
    const [h] = (await headsOf([
      bindingKey(A, positionKey(SUBFOLDER, ROOT_PLACE, id(R.slice(0, 1)))),
    ])) as unknown as PriorHeadRead[];
    await state(wa, [
      unmarkAction(ROOT_PLACE, id(R.slice(0, 1)), BigInt((h as PriorHeadRead).revision)),
    ]);
    const repair = planned(await planRepair(efs, wa, { path: R }));
    // a file in a deep existing folder: written heads, decision heads and reads
    const save = planned(
      await planCreateFile(efs, wa, {
        folder: path(...R.slice(0, 2)),
        name: "crr-2.txt",
        content: text("2\n"),
      }),
    );
    expect(lowerLinks(tag.parts[0])).toEqual(linksOf(T));
    expect(lowerLinks(folder.parts[0])).toEqual(linksOf(N));
    expect(lowerLinks(repair.parts[0])).toEqual(linksOf(R));
    for (const plan of [tag, folder, repair, save]) {
      const heads = (
        plan.parts as unknown as { guard?: GuardHead[]; reads?: GuardHead[] }[]
      ).flatMap((x) => [...(x.guard ?? []), ...(x.reads ?? [])]);
      expect(heads.length).toBeGreaterThan(0);
      const r = await readsMoved(efs, heads);
      expect(r).toEqual({ ok: true, moved: [] });
    }
    // and one changed head is told apart
    const one = (save.parts[0] as unknown as { guard: GuardHead[] }).guard[0] as GuardHead;
    expect(await readsMoved(efs, [{ ...one, expected: `0x${"11".repeat(32)}` as Hex }])).toEqual({
      ok: true,
      moved: [one.position.toLowerCase()],
    });
  }, 300_000);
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

  it("between any two sends of any plan, no entry sits in a folder that does not show because of that plan", async () => {
    // A move of more than one publication: two files out of /cim-s0/cim-s1 (walk-marked by their saves) into a
    // 12-level folder registered but never marked, at a gas cap that cuts the walk's marks over several parts.
    const src = ["cim-s0", "cim-s1"];
    const dst = Array.from({ length: 12 }, (_, k) => `cim-d${k}`);
    await file(wa, src, "a.txt");
    await file(wa, src, "b.txt");
    await file(wa, dst, "tmp.txt", false);
    await run(
      wa,
      planRemoveEntries(efs, wa, { entries: [{ folder: path(...dst), name: "tmp.txt" }] }),
    );
    expect(await pathShows(dst)).toBe(false);
    const p = planned(
      await planMoveEntries(
        efs,
        wa,
        {
          moves: ["a.txt", "b.txt"].map((name) => ({
            from: { folder: path(...src), name },
            to: { folder: path(...dst) },
          })),
        },
        { txGasCap: 1_500_000n },
      ),
    );
    expect(p.parts.length).toBeGreaterThan(1);
    const all = (p.parts as unknown as { actions: ActionData[] }[]).flatMap((x) => x.actions);
    const isMark = (a: ActionData) => a.purpose.toLowerCase() === SUBFOLDER.toLowerCase();
    // Marks no later than the first entry that needs them: every mark of the destination's chain comes before the
    // first file bound there.
    const firstEntry = all.findIndex(
      (a) => a.kind === ACTION.BIND && !isMark(a) && a.subject.toLowerCase() === id(dst),
    );
    const lastMark = all.findLastIndex((a) => isMark(a) && a.kind === ACTION.BIND);
    expect(firstEntry).toBeGreaterThan(lastMark);
    // The source's release never rides in a stored part: no part releases a mark; the cascade continues instead.
    expect(all.some((a) => isMark(a) && a.kind === ACTION.RELEASE)).toBe(false);
    const c = p.review.cascade as NonNullable<typeof p.review.cascade>;
    expect(c.releases).toEqual([]);
    expect(c.continues.map((x) => x.words)).toEqual([src]);
    expect(c.remaining).toEqual({ releases: 2, steps: null });
    // Send one part at a time, and after each: a folder that holds ann's entries shows for her.
    const holds = async (words: readonly string[]) => {
      const l = await listFolder(efs, path(...words), { lens: { principals: [A] } });
      if (l.status !== "PRESENT") throw new Error(toJson(l));
      return l.rows.length > 0;
    };
    const invariant = async () => {
      for (const w of [src, dst]) if (await holds(w)) expect(await pathShows(w)).toBe(true);
    };
    await invariant();
    for (const part of p.parts) {
      expect((await wa.runSequence([part])).state).toBe("COMPLETE");
      await invariant();
    }
    expect(await holds(dst)).toBe(true);
    // The emptied source still shows (empty), until planRepair takes it back from a fresh read.
    expect(await pathShows(src)).toBe(true);
    await finish(c);
    await invariant();
    expect((await shown(A, [])).has("cim-s0")).toBe(false);
  }, 300_000);

  // The cascade counts what the publication adds, not only what it removes: a move's destination, and every level
  // above it, is data (publicationDelta: +1 for the entry bound there, +1 for a mark the walk adds), though neither is admitted
  // when the counts are read.
  const mineAt = async (words: readonly string[]) => {
    const c = await folderChain(efs, words, { me: ann.address });
    if (c.status !== "PRESENT") throw new Error(toJson(c));
    return c.levels.map((l) => l.mine);
  };
  const registered = async (words: string[]) => {
    // A folder registered but never marked: a save with no walk, then removed (no mark of ann's to release).
    await file(wa, words, "tmp.txt", false);
    await run(
      wa,
      planRemoveEntries(efs, wa, { entries: [{ folder: path(...words), name: "tmp.txt" }] }),
    );
  };
  const moveOne = (from: string[], to: string[]) =>
    run(
      wa,
      planMoveEntries(efs, wa, {
        moves: [{ from: { folder: path(...from), name: "f.txt" }, to: { folder: path(...to) } }],
      }),
    );

  it("a move to a sibling (/a/b/f to /a/x/f, the author's only file): /a and /a/x show, /a/b is released", async () => {
    await registered(["cms1a", "cms1x"]);
    await file(wa, ["cms1a", "cms1b"], "f.txt");
    const p = await moveOne(["cms1a", "cms1b"], ["cms1a", "cms1x"]);
    expect(released(p.review.cascade as never)).toEqual(["cms1a/cms1b"]);
    expect(stops(p.review.cascade as never)).toEqual([["cms1a", "DATA"]]);
    expect(await mineAt(["cms1a", "cms1x"])).toEqual(["walk", "walk"]);
    expect(await mineAt(["cms1a", "cms1b"])).toEqual(["walk", "released"]);
    expect((await shown(A, [])).has("cms1a")).toBe(true);
    expect([...(await shown(A, ["cms1a"])).keys()]).toEqual(["cms1x"]);
  });

  it("a move into a sub-folder (/a/b/f to /a/b/c/f): /a, /a/b and /a/b/c show; nothing is released", async () => {
    await registered(["cms2a", "cms2b", "cms2c"]);
    await file(wa, ["cms2a", "cms2b"], "f.txt");
    const p = await moveOne(["cms2a", "cms2b"], ["cms2a", "cms2b", "cms2c"]);
    expect(released(p.review.cascade as never)).toEqual([]);
    expect(stops(p.review.cascade as never)).toEqual([["cms2a/cms2b", "DATA"]]);
    expect(await mineAt(["cms2a", "cms2b", "cms2c"])).toEqual(["walk", "walk", "walk"]);
    expect(await pathShows(["cms2a", "cms2b", "cms2c"])).toBe(true);
  });

  it("a move up one level (/a/b/f to /a/f): /a shows, /a/b is released", async () => {
    await file(wa, ["cms3a", "cms3b"], "f.txt");
    const p = await moveOne(["cms3a", "cms3b"], ["cms3a"]);
    expect(released(p.review.cascade as never)).toEqual(["cms3a/cms3b"]);
    expect(stops(p.review.cascade as never)).toEqual([["cms3a", "DATA"]]);
    expect(await mineAt(["cms3a", "cms3b"])).toEqual(["walk", "released"]);
    expect((await shown(A, [])).has("cms3a")).toBe(true);
    expect((await shown(A, ["cms3a"])).has("cms3b")).toBe(false);
  });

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
    expect(stops(c)).toEqual([["cm1", "DATA"]]);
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
    expect(stops(p.review.cascade as never)).toEqual([["cn2", "DATA"]]);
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

  it("more than one publication: the folder's own mark waits for the next plan (PLAN_AGAIN); a maxParts cut says TRUNCATED; the review describes only the parts returned", async () => {
    const Y = ["rmc", "rmd"];
    await run(wa, planNewFolder(efs, wa, { path: Y }));
    for (const k of [1, 2, 3]) await file(wa, [...Y, `rme${k}`], `f${k}.txt`);
    const isOwn = (a: ActionData) =>
      a.purpose === SUBFOLDER && a.subject === id(["rmc"]) && a.role === id(Y);
    // A cut at one part: nothing of the folder's own mark or cascade is in it, and the review says so.
    const cut = planned(
      await planRemoveMine(efs, wa, { path: Y }, { txGasCap: 1_200_000n, maxParts: 1 }),
    );
    expect(cut.parts).toHaveLength(1);
    expect(cut.review).toMatchObject({ more: true, ownMark: null, cascade: null });
    expect(cut.review.kept).toContainEqual({ words: Y, id: id(Y), why: "TRUNCATED" });
    expect(actionsOf(cut as never).some(isOwn)).toBe(false);
    // Uncut but more than one publication: the inside goes, the folder's mark waits (never in a stored part).
    const p = planned(await planRemoveMine(efs, wa, { path: Y }, { txGasCap: 1_200_000n }));
    expect(p.parts.length).toBeGreaterThan(1);
    expect(p.review).toMatchObject({ more: false, ownMark: null, cascade: null });
    expect(p.review.kept).toEqual([{ words: Y, id: id(Y), why: "PLAN_AGAIN" }]);
    expect(actionsOf(p as never).some(isOwn)).toBe(false);
    expect((await wa.runSequence(p.parts)).state).toBe("COMPLETE");
    expect(await pathShows(Y)).toBe(true);
    // Planned again from a fresh read: the folder's own mark and the cascade, in one publication.
    const again = planned(await planRemoveMine(efs, wa, { path: Y }));
    expect(again.parts).toHaveLength(1);
    expect(again.review).toMatchObject({ ownMark: { child: { words: Y }, before: 1 }, kept: [] });
    expect(actionsOf(again as never).some(isOwn)).toBe(true);
    expect((await wa.runSequence(again.parts)).state).toBe("COMPLETE");
    expect((await shown(A, [])).has("rmc")).toBe(false);
  }, 300_000);

  it("more than one publication: a child's mark never goes in a later part than its contents (the race: a save into it between parts)", async () => {
    const Y = ["rmr", "rms"];
    const C = [...Y, "rme"];
    await run(wa, planNewFolder(efs, wa, { path: Y }));
    for (const k of [1, 2, 3, 4, 5, 6, 7, 8]) await file(wa, C, `f${k}.txt`);
    const p = planned(await planRemoveMine(efs, wa, { path: Y }, { txGasCap: 1_200_000n }));
    expect(p.parts.length).toBeGreaterThan(1);
    const inC = (a: ActionData) =>
      a.kind === ACTION.RELEASE && a.purpose === PURPOSES.folder && a.subject === id(C);
    const isMarkC = (a: ActionData) =>
      a.kind === ACTION.RELEASE &&
      a.purpose === SUBFOLDER &&
      a.subject === id(Y) &&
      a.role === id(C);
    const partsOf = (f: (a: ActionData) => boolean) =>
      p.parts.flatMap((x, k) => (x.actions.some(f) ? [k] : []));
    expect(partsOf(inC).length).toBeGreaterThan(1);
    // C's contents span publications: its mark is left for a plan from a fresh read (PLAN_AGAIN), not stored.
    expect(partsOf(isMarkC)).toEqual([]);
    expect(p.review.kept).toContainEqual({ words: C, id: id(C), why: "PLAN_AGAIN" });
    // The review names only what the parts release: Y releases nothing of its own here.
    expect(p.review.places.map((x) => x.words.join("/"))).toEqual([C.join("/")]);
    // The race: the first part lands, the author's other tab saves into C (its walk writes nothing), the rest lands.
    expect((await wa.runSequence(p.parts.slice(0, 1))).state).toBe("COMPLETE");
    const tab = await createWriter(efs, {
      authorizer: { kind: "local", profile: "direct", account: ann },
      journal: memoryJournal(),
    });
    const saved = planned(
      await planCreateFile(efs, tab, {
        folder: path(...C),
        name: "late.txt",
        content: text("l\n"),
      }),
    );
    expect(saved.review).toMatchObject({ marks: [] });
    expect((await tab.runSequence(saved.parts)).state).toBe("COMPLETE");
    expect((await wa.runSequence(p.parts.slice(1))).state).toBe("COMPLETE");
    // late.txt shows: C and every level above it.
    expect(await pathShows(C)).toBe(true);
  }, 300_000);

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

  it("a mark step that never landed: planned again with `after`, PREVIOUS_NOT_ON_CHAIN, never the same marks again", async () => {
    const P = ["frpw1", "frpw2"];
    await file(wa, P, "w.txt", false);
    const first = planned(await planRepair(efs, wa, { path: P }));
    expect(first.review.marks.map((m) => m.child.words.join("/"))).toEqual([
      "frpw1",
      "frpw1/frpw2",
    ]);
    // Not sent: the next step refuses, naming what has not landed.
    expect(await planRepair(efs, wa, { path: P, after: first.review })).toMatchObject({
      status: "REFUSED",
      code: "PREVIOUS_NOT_ON_CHAIN",
      pending: [
        { words: ["frpw1"], id: id(["frpw1"]) },
        { words: P, id: id(P) },
      ],
    });
    // Sent, then the next step: data at the place and every level marked: nothing to repair.
    expect((await wa.runSequence(first.parts)).state).toBe("COMPLETE");
    expect(await planRepair(efs, wa, { path: P, after: first.review })).toMatchObject({
      status: "REFUSED",
      code: "NOTHING_TO_REPAIR",
      stops: [{ words: P, why: "DATA" }],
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

  it("planRepair finds both directions and takes the dangerous one first: data in a folder that does not show, then the empty folders", async () => {
    const P = ["frpb1", "frpb2", "frpb3"];
    // frpb2 and frpb3 are empty walk marks; frpb1 holds keep.txt, but its own mark was taken back.
    await file(wa, P, "gone.txt", false);
    await run(
      wa,
      planRemoveEntries(efs, wa, { entries: [{ folder: path(...P), name: "gone.txt" }] }),
    );
    await state(wa, walkMarks(P));
    await file(wa, ["frpb1"], "keep.txt");
    await state(wa, [unmarkAction(ROOT_PLACE, id(["frpb1"]), 1n)]);
    expect(await pathShows(["frpb1"])).toBe(false);
    // First the data: the walk at the deepest level holding data that does not show (frpb2 holds frpb3's mark).
    const one = planned(await planRepair(efs, wa, { path: P }));
    expect(one.review).toMatchObject({
      walk: "WALKED",
      cascade: null,
      place: { words: ["frpb1", "frpb2"] },
    });
    expect(one.review.marks.map((m) => m.child.words)).toEqual([["frpb1"]]);
    expect((await wa.runSequence(one.parts)).state).toBe("COMPLETE");
    expect(await pathShows(["frpb1"])).toBe(true);
    // Then the empty folders, stopping at frpb1's data.
    const two = planned(await planRepair(efs, wa, { path: P, after: one.review }));
    const c = two.review.cascade as NonNullable<typeof two.review.cascade>;
    expect(released(c)).toEqual(["frpb1/frpb2/frpb3", "frpb1/frpb2"]);
    expect(stops(c)).toEqual([["frpb1", "DATA"]]);
    expect((await wa.runSequence(two.parts)).state).toBe("COMPLETE");
    expect(await pathShows(["frpb1"])).toBe(true);
    expect((await shown(A, ["frpb1"])).has("frpb2")).toBe(false);
  });

  it("planRepair with more to release than one publication holds: one part, the deepest; the rest continues", async () => {
    // 72 empty walk marks (a file saved with no walk, removed, then the marks stated by hand in two publications).
    const P = Array.from({ length: 72 }, (_, k) => `frpm${k}`);
    await file(wa, P, "m.txt", false);
    await run(wa, planRemoveEntries(efs, wa, { entries: [{ folder: path(...P), name: "m.txt" }] }));
    await state(wa, walkMarks(P).slice(0, 36));
    await state(wa, walkMarks(P).slice(36));
    const r = planned(await planRepair(efs, wa, { path: P }));
    expect(r.parts).toHaveLength(1);
    const c = r.review.cascade as NonNullable<typeof r.review.cascade>;
    const n = c.releases.length;
    expect(n).toBeGreaterThan(0);
    expect(n).toBeLessThan(72);
    expect(released(c)[0]).toBe(P.join("/"));
    expect(c.continues.map((x) => x.words)).toEqual([P.slice(0, 72 - n)]);
    expect(c.remaining.releases).toBe(72 - n);
    expect((await wa.runSequence(r.parts)).state).toBe("COMPLETE");
    await finish(c, r.review);
    const done = await folderChain(efs, P, { me: ann.address });
    if (done.status !== "PRESENT") throw new Error(toJson(done));
    expect(done.levels.every((l) => l.mine === "released")).toBe(true);
  }, 300_000);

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
