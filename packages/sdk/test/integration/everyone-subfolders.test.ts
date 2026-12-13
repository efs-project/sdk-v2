// SPDX-License-Identifier: MIT
// S3b on a real chain: subFolders through everyone. Under a Lens ending with the token, the listed authors' marks come
// first (their own rows, as a Lens of them alone lists them); then the children someone else marks where they are
// silent, rows `fromEveryone` under the newest mark's author; a listed author's "not this" hides a child from both
// tiers, a stranger's hides nothing. Below a place, part 2 lists the registered children nobody shows. Paged with a
// budget at one block (a write between two calls changes nothing), a sealed cursor, and BASIS_STALE for a block the
// node no longer serves (at the start, or mid-read).
// Accounts 980 to 984 of anvil's public development mnemonic (used by no other test file); every word is run-unique.
import { readFileSync } from "node:fs";
import { decodeFunctionResult, encodeFunctionResult, toFunctionSelector } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { createWriter, memoryJournal } from "../../src/actions/index.ts";
import { ACTION, type ActionData } from "../../src/actions/types.ts";
import { createEfs, EVERYONE, type LensEntry } from "../../src/client.ts";
import { type Hex, type PrincipalId, ZERO_WORD } from "../../src/core/hex.ts";
import { fromJson, toJson } from "../../src/core/json.ts";
import { topicEveryoneReaderAbi } from "../../src/generated/abis.ts";
import {
  ROOT_PLACE,
  SUBFOLDER,
  type SubfolderRow,
  type SubfoldersCursor,
  type SubfoldersOpts,
  subFolders,
} from "../../src/tags/subfolders.ts";
import { pathId, registerPathActions, topicTypesOf } from "../../src/tags/topics.ts";
import { rewrittenReplies, sel, tampered } from "./tamper.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8"));
const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
const acct = (i: number) =>
  mnemonicToAccount("test test test test test test test test test test test junk", {
    addressIndex: i,
  });
const [a, b, c, d, e] = [980, 981, 982, 983, 984].map(acct) as [
  ReturnType<typeof acct>,
  ReturnType<typeof acct>,
  ReturnType<typeof acct>,
  ReturnType<typeof acct>,
  ReturnType<typeof acct>,
];
const pr = (x: { address: Hex }) => efs.lens.principalOf(x.address) as PrincipalId;
const t = topicTypesOf(efs.deployment);
const R = `s3b${Date.now().toString(36)}`;
const id = (path: string) => (path === "" ? ROOT_PLACE : pathId(t, path.split("/")));
/** A, then everyone. */
const L = (): { principals: LensEntry[] } => ({ principals: [pr(a), EVERYONE] });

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
/** One publication of plain actions by `who`. */
async function send(who: ReturnType<typeof acct>, actions: ActionData[], bodies?: Hex[]) {
  const w = await createWriter(efs, {
    authorizer: { kind: "local", profile: "direct", account: who },
    journal: memoryJournal(),
  });
  const p = await w.planActions({
    actions,
    bodies: bodies ?? actions.map(() => "0x" as Hex),
    effects: [],
  });
  if (p.status !== "PLANNED") throw new Error(`plan: ${p.status} ${toJson(p).slice(0, 300)}`);
  const r = await w.run(p.plan);
  if (r.reconcile?.outcome !== "COMMITTED") throw new Error(`run: ${toJson(r).slice(0, 300)}`);
}
/** A mark: yes (strength n), or "not this" (UNBIND), at a parent path ("" the root). */
const mark = (parent: string, child: string, o: { no?: boolean; n?: number } = {}) =>
  ({
    kind: o.no ? ACTION.UNBIND : ACTION.BIND,
    typeId: ZERO_WORD,
    bodyHashOrRecordId: ZERO_WORD,
    purpose: SUBFOLDER,
    subject: id(parent),
    role: id(child),
    target: o.no ? ZERO_WORD : id(child),
    expectedRevision: 0n,
    saltOrStrength: `0x${(o.n ?? 0).toString(16).padStart(64, "0")}` as Hex,
  }) as ActionData;

/** Every page of a listing, read on through `next` and UNFINISHED (the cursor through JSON); the pages' statuses. */
async function all(
  parent: Parameters<typeof subFolders>[1],
  o: SubfoldersOpts,
  between?: (call: number) => Promise<void>,
  client = efs,
) {
  const rows: SubfolderRow[] = [];
  const statuses: string[] = [];
  let cursor: SubfoldersCursor | undefined;
  for (let i = 0; i < 400; i++) {
    if (i > 0 && between) await between(i);
    const p = await subFolders(client, parent, { ...o, ...(cursor ? { cursor } : {}) });
    if (p.status === "UNKNOWN" && p.reason.code === "UNFINISHED") {
      statuses.push("UNFINISHED");
      cursor = fromJson(toJson((p.reason as unknown as { next: unknown }).next)) as never;
      continue;
    }
    if (p.status !== "PRESENT") throw new Error(`${p.status}: ${toJson(p).slice(0, 400)}`);
    statuses.push(`${p.part}`);
    rows.push(...p.rows);
    if (p.finished) return { rows, statuses, coverage: p.coverage };
    cursor = fromJson(toJson(p.next)) as SubfoldersCursor;
  }
  throw new Error("the listing never finished");
}
const brief = (rows: readonly SubfolderRow[]) =>
  rows.map((r) => `${r.group}:${r.word}${r.fromEveryone ? "*" : ""}@${r.lensIndex ?? "-"}`).sort();

beforeAll(async () => {
  for (const x of [a, b, c, d, e])
    await rpc("anvil_setBalance", [x.address, "0x56bc75e2d63100000"]);
  // R with children c1..c6, each registered once; R itself at the root.
  const reg = registerPathActions(t, [R]);
  const actions: ActionData[] = [...reg.actions];
  const bodies: Hex[] = [...reg.bodies];
  for (const w of ["c1", "c2", "c3", "c4", "c5", "c6"]) {
    const r = registerPathActions(t, [R, w]);
    for (const [i, x] of r.actions.entries()) {
      if (actions.some((y) => y.bodyHashOrRecordId === x.bodyHashOrRecordId)) continue;
      actions.push(x);
      bodies.push(r.bodies[i] as Hex);
    }
  }
  await send(a, actions, bodies);
  // A (the listed author) pins c1 and hides c3. B marks c2 then C marks c2 (the newest mark: C's). B marks c3. C says
  // "not this" to c4, D marks c4 (a stranger's "not this" hides nothing). c5 and c6: nobody marks them.
  // At the root: B marks R (a stranger's top-level folder).
  await send(a, [mark(R, `${R}/c1`, { n: 1 }), mark(R, `${R}/c3`, { no: true })]);
  await send(b, [mark(R, `${R}/c2`), mark(R, `${R}/c3`), mark("", R, { n: 1 })]);
  await send(c, [mark(R, `${R}/c2`, { n: 1 }), mark(R, `${R}/c4`, { no: true })]);
  await send(d, [mark(R, `${R}/c4`)]);
}, 300_000);

describe("subFolders through everyone", () => {
  it("resumes the verified marks tier even when the caller edits its progress", async () => {
    const lens = L();
    const first = await subFolders(efs, [R], { lens });
    if (first.status !== "PRESENT" || !first.next?.everyone) throw new Error(first.status);
    // The fullwidth S folds to the same place, but on a cold client the fold data loads before the query check.
    const options = { lens, cursor: first.next };
    const pending = subFolders(efs, [`Ｓ${R.slice(1)}`], options);
    options.cursor = { ...first.next, query: ZERO_WORD };
    first.next.everyone.done = true;
    const page = await pending;
    if (page.status !== "PRESENT") throw new Error(page.status);
    expect(page.basis).toEqual(first.basis);
    expect(page.rows.map((row) => row.word).sort()).toEqual(["c2", "c4"]);
  });

  it.each([{ scanStatus: 1 }, { scanStatus: 5 }, { selectedSoFar: 0n }])(
    "rejects a contradictory mark scan before picking a child: %o",
    async (delta) => {
      const abi = topicEveryoneReaderAbi;
      const functionName = "everyone";
      const client = createEfs({
        rpcs: [fixture.rpcUrl],
        deployment,
        fetch: tampered({
          [sel(abi, functionName)]: (result) => {
            const [info, rows] = decodeFunctionResult({ abi, functionName, data: result });
            return encodeFunctionResult({
              abi,
              functionName,
              result: [{ ...info, ...delta }, rows],
            });
          },
        }),
      });
      const lens = { principals: [EVERYONE] } as const;
      expect(await subFolders(client, [R], { lens, budget: 1 })).toMatchObject({
        status: "UNKNOWN",
        reason: { code: "RPC_ERROR", retry: "transient" },
      });
    },
  );

  it("the Lens tier first, then strangers' marks where the listed author is silent, fromEveryone", async () => {
    const { rows, statuses, coverage } = await all([R], { lens: L() });
    expect(brief(rows)).toEqual(
      [
        "hidden:c3@0", // A's "not this" hides B's mark from both tiers
        "marked:c1@0", // A's own
        "marked:c2*@1", // C's (the newest mark), the token's index
        "marked:c4*@1", // D's: C's "not this" hides nothing
        "unmarked:c5@-",
        "unmarked:c6@-",
      ].sort(),
    );
    expect(rows[0]).toMatchObject({ word: "c1", author: pr(a), pinned: true });
    expect(rows[0]).not.toHaveProperty("fromEveryone");
    expect(rows.find((r) => r.word === "c2")).toMatchObject({
      group: "marked",
      fromEveryone: true,
      author: pr(c),
      lensIndex: 1,
      number: 1,
      pinned: true,
      inside: { entries: 0n, tags: 0n, folders: 0n },
      empty: true,
    });
    expect(rows.find((r) => r.word === "c4")).toMatchObject({ author: pr(d), pinned: false });
    expect(statuses.at(-1)).toBe("2");
    expect(coverage).toEqual({ state: "COMPLETE" });
  });

  it("the token alone: every marked child, nothing hidden", async () => {
    const { rows, coverage } = await all([R], { lens: { principals: [EVERYONE] } });
    expect(brief(rows)).toEqual(
      [
        "marked:c1*@0",
        "marked:c2*@0",
        "marked:c3*@0",
        "marked:c4*@0",
        "unmarked:c5@-",
        "unmarked:c6@-",
      ].sort(),
    );
    expect(rows.find((r) => r.word === "c3")).toMatchObject({ author: pr(b) });
    expect(coverage).toEqual({ state: "COMPLETE" });
  });

  it("without the token, as before: A alone", async () => {
    const { rows } = await all([R], { lens: { principals: [pr(a)] } });
    expect(brief(rows)).toEqual(
      [
        "hidden:c3@0",
        "marked:c1@0",
        "unmarked:c2@-",
        "unmarked:c4@-",
        "unmarked:c5@-",
        "unmarked:c6@-",
      ].sort(),
    );
  });

  it("groups: marked alone, unmarked alone, and the reader's own heads (`me`)", async () => {
    const marked = await all([R], { lens: L(), groups: ["marked"] });
    expect(brief(marked.rows)).toEqual(["marked:c1@0", "marked:c2*@1", "marked:c4*@1"]);
    const unmarked = await all([R], { lens: L(), groups: ["unmarked"] });
    expect(brief(unmarked.rows)).toEqual(["unmarked:c5@-", "unmarked:c6@-"]);
    const mine = await all([R], { lens: L(), groups: ["marked"], me: c.address });
    expect(mine.rows.find((r) => r.word === "c2")?.mine).toMatchObject({ state: "pinned" });
    expect(mine.rows.find((r) => r.word === "c4")?.mine).toMatchObject({ state: "notThis" });
  });

  it("at the root: a stranger's top-level folder, fromEveryone", async () => {
    const { rows } = await all({ kind: "root" }, { lens: L(), counts: false });
    expect(rows.filter((r) => r.word === R)).toEqual([
      expect.objectContaining({ fromEveryone: true, author: pr(b), pinned: true }),
    ]);
  });

  it("paging: a budget of 1 and one row a page read on through next and UNFINISHED to the same listing", async () => {
    const whole = await all([R], { lens: L() });
    const paged = await all([R], { lens: L(), budget: 1, rows: 1 });
    expect(brief(paged.rows)).toEqual(brief(whole.rows));
    expect(paged.rows.map((r) => [r.word, r.author])).toEqual(
      whole.rows.map((r) => [r.word, r.author]),
    );
    expect(paged.statuses).toContain("UNFINISHED");
    expect(paged.coverage).toEqual({ state: "COMPLETE" });
  });

  for (const budget of [4, 16])
    it(`one call's reads are bounded by the budget (${budget}), and the listing takes as many calls as it needs`, async () => {
      let cursor: SubfoldersCursor | undefined;
      const spent: number[] = [];
      const rows: SubfolderRow[] = [];
      for (let i = 0; i < 100; i++) {
        const p = await subFolders(efs, [R], {
          lens: { principals: [EVERYONE] },
          groups: ["marked"],
          budget,
          ...(cursor ? { cursor } : {}),
        });
        if (p.status === "UNKNOWN" && p.reason.code !== "UNFINISHED")
          throw new Error(toJson(p.reason));
        if (p.status === "NOT_LISTED") throw new Error("not listed");
        spent.push(p.evidence.requests);
        if (p.status === "PRESENT") rows.push(...p.rows);
        const next =
          p.status === "PRESENT"
            ? p.next
            : (p.reason as unknown as { next: SubfoldersCursor }).next;
        if (!next) break;
        cursor = next;
      }
      // A call: the pin and the probe of the cursor's block (2 to 3 requests), then at most the budget plus one row's
      // checks (8 here: a row's checks are kept back before its pick, except on a call's first read).
      expect(Math.max(...spent), spent.join(",")).toBeLessThanOrEqual(budget + 8 + 3);
      // Four marked children, each a pick and its checks (more than 16 reads in all): never one call.
      expect(spent.length, spent.join(",")).toBeGreaterThan(1);
      expect(rows.map((r) => r.word).sort()).toEqual(["c1", "c2", "c3", "c4"]);
    });

  it("a write between two paged calls changes nothing: every page reads at the first call's block", async () => {
    const before = brief((await all([R], { lens: L() })).rows);
    let wrote = false;
    const paged = await all([R], { lens: L(), budget: 2, rows: 1 }, async (call) => {
      if (call !== 1) return;
      wrote = true;
      await send(e, [mark(R, `${R}/c5`)]); // a stranger marks c5: the everyone tier, and part 2
    });
    expect(wrote).toBe(true);
    expect(brief(paged.rows)).toEqual(before); // c5 still unmarked: no child twice, none dropped
    const after = brief((await all([R], { lens: L() })).rows);
    expect(after).toContain("marked:c5*@1");
    expect(after).not.toContain("unmarked:c5@-");
  });
});

describe("subFolders through everyone: a block the node no longer serves", () => {
  const ledgerIndex = toFunctionSelector("index()");
  /** A client whose node answers every eth_call at `pruned` (all, or all but the probe) as a pruned node does. */
  const pruningClient = (state: { pruned?: string | undefined; probeServed?: boolean }) =>
    createEfs({
      rpcs: [fixture.rpcUrl],
      deployment,
      fetch: rewrittenReplies((method, params) => {
        const [call, block] = params as [{ to?: string; data?: string }, { blockHash?: string }?];
        if (method !== "eth_call" || !state.pruned || block?.blockHash !== state.pruned)
          return undefined;
        const probe =
          call.to?.toLowerCase() === String(deployment.ledger).toLowerCase() &&
          call.data === ledgerIndex;
        if (probe && state.probeServed) return undefined;
        return { error: { code: -32000, message: "missing trie node" } };
      }),
    });
  const firstNext = async (client: typeof efs, o: SubfoldersOpts) => {
    const p = await subFolders(client, [R], o);
    const next =
      p.status === "PRESENT"
        ? p.next
        : p.status === "UNKNOWN"
          ? (p.reason as unknown as { next?: SubfoldersCursor }).next
          : undefined;
    expect(next?.at).toBeDefined();
    return next as SubfoldersCursor;
  };

  for (const probeServed of [false, true])
    it(`BASIS_STALE, read again from the start (${probeServed ? "pruned mid-read" : "the probe finds it gone"})`, async () => {
      const state: { pruned?: string | undefined; probeServed?: boolean } = { probeServed };
      const client = pruningClient(state);
      // Every tier: the Lens tier's cursor, the everyone tier's, and part 2's.
      for (const o of [
        { lens: L(), rows: 1 },
        { lens: { principals: [EVERYONE] }, rows: 1 },
        { lens: { principals: [EVERYONE] }, groups: ["unmarked" as const] },
      ] as SubfoldersOpts[]) {
        const next = await firstNext(client, o);
        state.pruned = next.at?.blockHash;
        await rpc("evm_mine"); // the cursor's block is an old one now
        const r = await subFolders(client, [R], { ...o, cursor: next });
        expect(r, toJson(o)).toMatchObject({ status: "UNKNOWN", reason: { code: "BASIS_STALE" } });
        expect(r.status === "UNKNOWN" && r.reason.detail).toMatch(/read again from the start/);
        state.pruned = undefined;
      }
    });

  it("another client's cursor is refused before any read", async () => {
    const next = await firstNext(efs, { lens: L(), rows: 1 });
    const theirs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
    expect(await subFolders(theirs, [R], { lens: L(), rows: 1, cursor: next })).toMatchObject({
      status: "UNKNOWN",
      reason: { code: "CURSOR_REFUSED" },
    });
  });
});
