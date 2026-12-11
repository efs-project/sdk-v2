// SPDX-License-Identifier: MIT
// subFolders on the local fixture chain: marks written as plain statements (the planners are a later slice), read
// back under a Lens. The groups, the child check by id, the root as a parent, the counts, paging across both parts,
// the snapshot that joins them, and refusals.
import { readFileSync } from "node:fs";
import { bytesToHex, decodeFunctionData, hexToBytes, keccak256, pad, toHex } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { createWriter, memoryJournal } from "../../src/actions/index.ts";
import { ACTION, type ActionData } from "../../src/actions/types.ts";
import { createEfs } from "../../src/client.ts";
import { encode } from "../../src/content/codec.ts";
import { EfsFault } from "../../src/core/errors.ts";
import { type Hex, ZERO_WORD } from "../../src/core/hex.ts";
import { fromJson, toJson } from "../../src/core/json.ts";
import {
  indexAbi,
  ledgerReadsAbi,
  ledgerViewsAbi,
  lensReaderAbi,
  topicLookupReaderAbi,
} from "../../src/generated/abis.ts";
import { recordId } from "../../src/protocol/keys.ts";
import {
  ROOT_PLACE,
  SUBFOLDER,
  type SubfolderRow,
  type SubfoldersCursor,
  type SubfoldersOpts,
  type SubfoldersPage,
  subFolders,
} from "../../src/tags/subfolders.ts";
import {
  pathId,
  registerPathActions,
  releaseAction,
  textRecordAction,
  textRecordId,
  topicTypesOf,
} from "../../src/tags/topics.ts";
import { lyingEfs, lyingFetch } from "./lying.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8"));
const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
// Public development accounts (anvil mnemonic), indexes no other test uses.
const acct = (i: number) =>
  mnemonicToAccount("test test test test test test test test test test test junk", {
    addressIndex: i,
  });
const alice = acct(710);
const bob = acct(711);
const carol = acct(712);
const pr = (a: { address: Hex }) => efs.lens.principalOf(a.address);
const t = topicTypesOf(efs.deployment);
const id = (path: string) => pathId(t, path.split("/"));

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
/**
 * The code of the chain's E_FILES_FINAL refusal (FilesFinalValidator, inside E_INDEX_CALL) for one publication of
 * plain actions by `who`, found in the send's simulation; nothing is sent.
 */
async function filesFinalCode(who: ReturnType<typeof acct>, actions: ActionData[]) {
  const w = await createWriter(efs, {
    authorizer: { kind: "local", profile: "direct", account: who },
    journal: memoryJournal(),
  });
  const p = await w.planActions({ actions, bodies: actions.map(() => "0x" as Hex), effects: [] });
  if (p.status !== "PLANNED") throw new Error(`plan: ${p.status}`);
  const r = await w.run(p.plan);
  const m = /0xaf7811e9([0-9a-f]{64})/.exec(toJson(r));
  return m ? Number.parseInt(m[1] as string, 16) : null;
}

const word32 = (n: number) => pad(toHex(n), { size: 32 });
/** A mark: yes (strength n), or "not this" (UNBIND). Parent "" is the root. */
const mark = (parent: string, child: Hex, o: { no?: boolean; n?: number; target?: Hex } = {}) =>
  ({
    kind: o.no ? ACTION.UNBIND : ACTION.BIND,
    typeId: ZERO_WORD,
    bodyHashOrRecordId: ZERO_WORD,
    purpose: SUBFOLDER,
    subject: parent === "" ? ROOT_PLACE : id(parent),
    role: child,
    target: o.no ? ZERO_WORD : (o.target ?? child),
    expectedRevision: 0n,
    saltOrStrength: word32(o.n ?? 0),
  }) as ActionData;

const present = (p: SubfoldersPage) => {
  if (p.status !== "PRESENT") throw new Error(`not PRESENT: ${toJson(p).slice(0, 500)}`);
  return p;
};
/** Every row of a listing, page by page, the cursor through JSON. */
async function all(e: typeof efs, parent: Parameters<typeof subFolders>[1], o: SubfoldersOpts) {
  const rows: SubfolderRow[] = [];
  const pages: SubfoldersPage[] = [];
  let cursor: SubfoldersCursor | undefined;
  for (let i = 0; i < 60; i++) {
    const p = present(await subFolders(e, parent, { ...o, ...(cursor ? { cursor } : {}) }));
    pages.push(p);
    rows.push(...p.rows);
    if (p.finished) return { rows, pages };
    cursor = fromJson(toJson(p.next)) as SubfoldersCursor;
  }
  throw new Error("the listing never finished");
}
const brief = (rows: readonly SubfolderRow[]) =>
  rows.map((r) => `${r.group}:${r.word}${r.lensIndex === undefined ? "" : `@${r.lensIndex}`}`);

beforeAll(async () => {
  for (const a of [alice, bob, carol])
    await rpc("anvil_setBalance", [a.address, "0x56bc75e2d63100000"]);
  // Places: /sfa with children sfx, sfy, sfz, sfw (and sfx/sfdeep), /sfb, /sfc (registered, never marked at the root).
  const paths = ["sfa/sfx/sfdeep", "sfa/sfy", "sfa/sfz", "sfa/sfw", "sfb/sfq", "sfc"].map((p) =>
    p.split("/"),
  );
  const seen = new Set<Hex>();
  const actions: ActionData[] = [];
  const bodies: Hex[] = [];
  // Word pages first, then path records parent first, each once.
  const regs = paths.map((ws) => registerPathActions(t, ws));
  for (const pass of [0, 1])
    for (const r of regs)
      r.actions.forEach((a, i) => {
        const isPage = lower(a.typeId) === lower(t.word);
        if ((pass === 0) !== isPage || seen.has(a.bodyHashOrRecordId)) return;
        seen.add(a.bodyHashOrRecordId);
        actions.push(a);
        bodies.push(r.bodies[i] as Hex);
      });
  // A text record whose body is a word: a record, but no word page.
  const text = textRecordAction(t, "sftext");
  await send(alice, [...actions, text.action], [...bodies, text.body]);
  // At the root: alice pins /sfa and marks /sfb by a walk; a mark whose role is a path, not a word page: no child.
  // (A mark that names no child, and a yes whose target is not its role, are refused by the chain since contracts
  // 06c8d97: FilesFinalValidator codes 18 and 19. The test "the chain refuses…" below checks it; none is written.)
  await send(alice, [
    mark("", id("sfa"), { n: 1 }),
    mark("", id("sfb")),
    // A number with another bit set and bit 0 clear: shown, not pinned.
    mark("", id("sfc"), { n: 2 }),
  ]);
  // In /sfa: alice marks x (pinned) and x/deep inside x. bob says "not this" to y and marks z. carol marks y (hidden
  // by bob for a Lens with bob first).
  await send(alice, [mark("sfa", id("sfa/sfx"), { n: 1 }), mark("sfa/sfx", id("sfa/sfx/sfdeep"))]);
  await send(bob, [mark("sfa", id("sfa/sfy"), { no: true }), mark("sfa", id("sfa/sfz"))]);
  await send(carol, [mark("sfa", id("sfa/sfy"))]);
}, 300_000);
const lower = (h: Hex) => h.toLowerCase() as Hex;

describe("subFolders: the groups (fixture)", () => {
  const lens = { principals: [pr(bob), pr(alice), pr(carol)] };

  it("below a place: marked rows (child-checked, named), then hidden and unmarked children", async () => {
    const { rows, pages } = await all(efs, ["sfa"], { lens });
    expect(brief(rows)).toEqual(
      expect.arrayContaining(["marked:sfz@0", "marked:sfx@1", "hidden:sfy@0", "unmarked:sfw"]),
    );
    expect(rows).toHaveLength(4);
    // Part 1 first, then part 2; only the last page is finished.
    expect(pages.map((p) => p.status === "PRESENT" && p.part)).toEqual([1, 2]);
    const first = pages[0] as Extract<SubfoldersPage, { status: "PRESENT" }>;
    // The chain admits no mark that names no child (contracts 06c8d97), so nothing is skipped here.
    expect(first.skipped.notAChild).toBe(0);
    expect(first.coverage).toEqual({ state: "COMPLETE" });
    const x = rows.find((r) => r.word === "sfx") as SubfolderRow;
    expect(x).toMatchObject({
      place: id("sfa/sfx"),
      author: pr(alice),
      lensIndex: 1,
      number: 1,
      pinned: true,
      // alice's own data in x: her mark of x/deep.
      inside: { entries: 0n, tags: 0n, folders: 1n },
      empty: false,
    });
    expect(rows.find((r) => r.word === "sfz")).toMatchObject({
      author: pr(bob),
      pinned: false,
      inside: { entries: 0n, tags: 0n, folders: 0n },
      empty: true,
    });
    expect(rows.find((r) => r.word === "sfy")).toMatchObject({
      group: "hidden",
      author: pr(bob),
      number: -1,
    });
  });

  it("the Lens order decides: carol's yes shows y when she comes before bob", async () => {
    const { rows } = await all(efs, ["sfa"], { lens: { principals: [pr(carol), pr(bob)] } });
    expect(brief(rows)).toEqual(
      expect.arrayContaining(["marked:sfy@0", "marked:sfz@1", "unmarked:sfx", "unmarked:sfw"]),
    );
    expect(rows).toHaveLength(4);
  });

  it("groups: only those asked for; marked alone ends with part 1", async () => {
    const marked = await all(efs, ["sfa"], { lens, groups: ["marked"] });
    expect(marked.pages).toHaveLength(1);
    expect(brief(marked.rows).sort()).toEqual(["marked:sfx@1", "marked:sfz@0"]);
    const hidden = await all(efs, ["sfa"], { lens, groups: ["hidden"] });
    expect(brief(hidden.rows)).toEqual(["hidden:sfy@0"]);
  });

  it("the root as a parent: its marks, word pages only; no list of its other children", async () => {
    const p = present(
      await subFolders(efs, { kind: "root" }, { lens: { principals: [pr(alice)] } }),
    );
    expect(p).toMatchObject({
      parent: ROOT_PLACE,
      finished: true,
      part: 1,
      notListed: { groups: ["hidden", "unmarked"], why: "NO_CHILD_LIST_AT_ROOT" },
      // The chain admits only word pages as the root's children (contracts 06c8d97): nothing to skip.
      skipped: { notAChild: 0 },
    });
    expect(brief(p.rows).sort()).toEqual(["marked:sfa@0", "marked:sfb@0", "marked:sfc@0"]);
    expect(p.rows.find((r) => r.word === "sfc")).toMatchObject({ number: 2, pinned: false });
    expect(p.rows.find((r) => r.word === "sfa")).toMatchObject({ pinned: true, empty: false });
    // An empty word list is the root too.
    expect(present(await subFolders(efs, [], { lens: { principals: [pr(alice)] } })).parent).toBe(
      ROOT_PLACE,
    );
  });

  it("counts: false reads none", async () => {
    const p = present(await subFolders(efs, ["sfa"], { lens, groups: ["marked"], counts: false }));
    for (const r of p.rows) expect(r.inside).toBeUndefined();
  });
});

describe("subFolders: paging (fixture)", () => {
  const lens = { principals: [pr(bob), pr(alice), pr(carol)] };

  it("pages of one row join to the one-page listing, across both parts", async () => {
    const one = await all(efs, ["sfa"], { lens });
    const paged = await all(efs, ["sfa"], { lens, rows: 1 });
    expect(brief(paged.rows).sort()).toEqual(brief(one.rows).sort());
    expect(paged.pages.length).toBeGreaterThan(3);
    for (const p of paged.pages.slice(0, -1)) expect(p).toMatchObject({ finished: false });
  });

  it("part 2 reads as of part 1's origin: a mark made in between shows as unmarked, never twice or not at all", async () => {
    const solo = { principals: [pr(carol)] };
    const first = present(
      await subFolders(efs, ["sfa"], { lens: solo, groups: ["marked", "unmarked"] }),
    );
    expect(first.part).toBe(1);
    expect(first.next).toMatchObject({ part: 2 });
    // carol marks w after the origin.
    await send(carol, [mark("sfa", id("sfa/sfw"))]);
    const rest = await all(efs, ["sfa"], {
      lens: solo,
      groups: ["marked", "unmarked"],
      cursor: first.next as SubfoldersCursor,
    });
    expect(brief([...first.rows, ...rest.rows]).sort()).toEqual([
      "marked:sfy@0",
      "unmarked:sfw",
      "unmarked:sfx",
      "unmarked:sfz",
    ]);
    // A fresh read sees the new mark.
    const now = await all(efs, ["sfa"], { lens: solo, groups: ["marked", "unmarked"] });
    expect(brief(now.rows)).toContain("marked:sfw@0");
  });

  it("a cursor belongs to its listing: another Lens, groups or chain is MISUSE; an altered one too", async () => {
    const p = present(await subFolders(efs, ["sfa"], { lens, rows: 1 }));
    const next = p.next as SubfoldersCursor;
    const misuse = async (e: typeof efs, o: SubfoldersOpts, m: RegExp) => {
      const x = await subFolders(e, ["sfa"], o).catch((err: unknown) => err);
      expect(x).toBeInstanceOf(EfsFault);
      expect((x as EfsFault).code).toBe("MISUSE");
      expect((x as Error).message).toMatch(m);
    };
    await misuse(efs, { lens: { principals: [pr(alice)] }, cursor: next }, /another listing/);
    await misuse(efs, { lens, groups: ["marked"], cursor: next }, /another listing/);
    const elsewhere = createEfs({
      rpcs: [fixture.rpcUrl],
      deployment: { ...deployment, chainId: Number(deployment.chainId) + 1 },
    });
    await misuse(elsewhere, { lens, cursor: next }, /another listing/);
    const two = (await all(efs, ["sfa"], { lens })).pages[0] as Extract<
      SubfoldersPage,
      { status: "PRESENT" }
    >;
    const part2 = two.next as SubfoldersCursor;
    await misuse(efs, { lens, cursor: { ...part2, origin: "x" } }, /altered/);
    // A part-2 cursor before its first children page carries no inner cursor: only the listing's own query binds it.
    expect(part2.children).toBeUndefined();
    await misuse(elsewhere, { lens, cursor: part2 }, /another listing/);
    await misuse(efs, { lens, cursor: { ...part2, part: 3 as never } }, /altered/);
  });

  it("an origin past the chain's high water: BASIS_STALE, read again from the start", async () => {
    const two = present(await subFolders(efs, ["sfa"], { lens }));
    const cursor = { ...(two.next as SubfoldersCursor), origin: "999999999" };
    expect(await subFolders(efs, ["sfa"], { lens, cursor })).toMatchObject({
      status: "UNKNOWN",
      reason: { code: "BASIS_STALE" },
    });
  });

  it("MISUSE: a home, unknown groups, a repeated group, rows 0", async () => {
    const m = (p: Parameters<typeof subFolders>[1], o: SubfoldersOpts) =>
      expect(subFolders(efs, p, o)).rejects.toMatchObject({ code: "MISUSE" });
    await m({ kind: "home", address: alice.address }, {});
    await m(["sfa"], { groups: ["shown" as never] });
    await m(["sfa"], { groups: ["marked", "marked"] });
    await m(["sfa"], { groups: [] });
    await m(["sfa"], { rows: 0 });
  });
});

describe("subFolders: an endpoint that lies is refused or read as unknown (fixture)", () => {
  const lens = { principals: [pr(bob), pr(alice), pr(carol)] };

  it("a count with more live entries than entries is the endpoint's fault", async () => {
    const e = lyingEfs(fixture.rpcUrl, deployment, topicLookupReaderAbi, "entryCount", (out) => {
      const o = [...out];
      o[3] = BigInt(o[2] as bigint) + 1n;
      return o;
    });
    const p = await subFolders(e, ["sfa"], { lens, groups: ["marked"] });
    expect(p).toMatchObject({ status: "UNKNOWN", reason: { code: "RPC_ERROR" } });
  });

  it("a count the index can't vouch for is unknown, never zero", async () => {
    const e = lyingEfs(fixture.rpcUrl, deployment, topicLookupReaderAbi, "entryCount", (out) => {
      const o = [...out];
      o[1] = 2;
      return o;
    });
    const p = present(await subFolders(e, ["sfa"], { lens, groups: ["marked"] }));
    for (const r of p.rows) expect(r).toMatchObject({ inside: null, empty: null });
  });

  it("a child's selection that names another author than its Lens index is the endpoint's fault", async () => {
    const e = lyingEfs(fixture.rpcUrl, deployment, lensReaderAbi, "resolveManyAt", (out) => {
      const [q, sels] = out as [unknown, { principalId: Hex }[]];
      return [q, sels.map((s) => ({ ...s, principalId: keccak256(toHex("someone")) }))];
    });
    const { pages } = await all(efs, ["sfa"], { lens });
    const p = await subFolders(e, ["sfa"], {
      lens,
      cursor: (pages[0] as { next: SubfoldersCursor }).next,
    });
    expect(p).toMatchObject({ status: "UNKNOWN", reason: { code: "RPC_ERROR" } });
  });
});

describe("subFolders: the review of 4eb7f23 (fixture)", () => {
  const lens = { principals: [pr(bob), pr(alice), pr(carol)] };
  const unknownCode = async (e: typeof efs, o: SubfoldersOpts = { lens }) => {
    let cursor: SubfoldersCursor | undefined;
    for (let i = 0; i < 60; i++) {
      const p = await subFolders(e, ["sfa"], { ...o, ...(cursor ? { cursor } : {}) });
      if (p.status !== "PRESENT") return p;
      if (p.finished) return p;
      cursor = p.next as SubfoldersCursor;
    }
    throw new Error("never finished");
  };

  it("a record read that lies about a body is the endpoint's fault, never 'not a child'", async () => {
    const e = lyingEfs(fixture.rpcUrl, deployment, ledgerReadsAbi, "bodySlice", (out) => {
      const b = out[1] as Hex;
      return [out[0], b.length > 2 ? `${b.slice(0, -2)}${b.endsWith("00") ? "01" : "00"}` : b];
    });
    expect(await subFolders(e, ["sfa"], { lens })).toMatchObject({
      status: "UNKNOWN",
      reason: { code: "RPC_ERROR" },
    });
    // A header with another Type: the body no longer hashes to the id under it.
    const f = lyingEfs(fixture.rpcUrl, deployment, ledgerReadsAbi, "record", (out) => {
      const h = out[1] as { typeId: Hex };
      return [out[0], { ...h, typeId: keccak256(toHex("another type")) }, out[2], out[3]];
    });
    expect(await subFolders(f, ["sfa"], { lens })).toMatchObject({
      status: "UNKNOWN",
      reason: { code: "RPC_ERROR" },
    });
  });

  it("a header that says a word page is longer than 255 bytes is a fault: at the root nothing else would catch it", async () => {
    const e = lyingEfs(fixture.rpcUrl, deployment, ledgerReadsAbi, "record", (out) => {
      const h = out[1] as Record<string, unknown>;
      return [out[0], { ...h, length: 1000 }, out[2], out[3]];
    });
    expect(
      await subFolders(e, { kind: "root" }, { lens: { principals: [pr(alice)] } }),
    ).toMatchObject({ status: "UNKNOWN", reason: { code: "RPC_ERROR" } });
  });

  it("records that lie ABSENT in every read: part 1 refuses them (a marked record exists)", async () => {
    const absent = (out: unknown[]) => [3, ...out.slice(1)];
    const inner = lyingFetch(ledgerReadsAbi, "record", (out) => {
      const h = out[1] as Record<string, unknown>;
      return [3, { ...h, typeId: ZERO_WORD, length: 0 }, "0x", out[3]];
    });
    const e = createEfs({
      rpcs: [fixture.rpcUrl],
      deployment,
      fetch: lyingFetch(
        ledgerReadsAbi,
        "bodySlice",
        (out) => [absent(out)[0], "0x"],
        undefined,
        inner,
      ),
    });
    expect(await subFolders(e, ["sfa"], { lens })).toMatchObject({
      status: "UNKNOWN",
      reason: { code: "RPC_ERROR", detail: "a marked record reads as absent" },
    });
  });

  it("a resolveManyAt that says yes for an unmarked child, or hides a shown one, is caught at the end", async () => {
    // The children asked about, read from the call itself, so the lie can name each child as its own target.
    let roles: Hex[] = [];
    const flip = (to: "yes" | "masked" | "swap") =>
      lyingEfs(
        fixture.rpcUrl,
        deployment,
        lensReaderAbi,
        "resolveManyAt",
        (out) => {
          const [q, sels] = out as [unknown, Record<string, unknown>[]];
          return [
            q,
            sels.map((s, i) =>
              to === "yes" && Number(s["status"]) === 3
                ? {
                    ...s,
                    status: 2,
                    target: roles[i],
                    targetKind: 1,
                    principalId: pr(acct(799)),
                    selectedIndex: 0,
                    strength: 0,
                  }
                : to === "masked" && Number(s["status"]) === 2
                  ? { ...s, status: 4 }
                  : to === "swap" && Number(s["status"]) === 2 && roles[i] === id("sfa/sfx")
                    ? { ...s, status: 3 }
                    : to === "swap" && Number(s["status"]) === 3 && roles[i] === id("sfa/sfw")
                      ? {
                          ...s,
                          status: 2,
                          target: roles[i],
                          targetKind: 1,
                          principalId: pr(alice),
                          selectedIndex: 1,
                          strength: 0,
                        }
                      : s,
            ),
          ];
        },
        (calldata) => {
          const { args } = decodeFunctionData({ abi: lensReaderAbi, data: calldata as Hex });
          roles = ((args ?? [])[1] as unknown as { role: Hex }[]).map((c) => c.role);
          return true;
        },
      );
    // Nobody in this Lens marks anything: every child is unmarked, and the lie says yes for each.
    expect(await unknownCode(flip("yes"), { lens: { principals: [pr(acct(799))] } })).toMatchObject(
      {
        status: "UNKNOWN",
        reason: { code: "NOT_YET_DECIDABLE" },
      },
    );
    // The same count, another child: sfx's yes said absent, and w's no-yes said to be a yes for w.
    expect(await unknownCode(flip("swap"))).toMatchObject({
      status: "UNKNOWN",
      reason: { code: "NOT_YET_DECIDABLE" },
    });
    // The children part 1 showed, hidden in part 2.
    expect(await unknownCode(flip("masked"))).toMatchObject({
      status: "UNKNOWN",
      reason: { code: "NOT_YET_DECIDABLE" },
    });
  });

  it("a row whose target is not a record is no sub-folder (part 1 keeps record rows only)", async () => {
    const e = lyingEfs(fixture.rpcUrl, deployment, lensReaderAbi, "list", (out) => {
      const [p] = out as [{ rows: { selection: Record<string, unknown> }[] }];
      return [
        { ...p, rows: p.rows.map((r) => ({ ...r, selection: { ...r.selection, targetKind: 2 } })) },
      ];
    });
    const p = present(await subFolders(e, ["sfa"], { lens, groups: ["marked"] }));
    expect(p.rows).toEqual([]);
    expect(p.skipped.notAChild).toBe(3); // every part-1 row: bob's z, alice's x, carol's y
  });

  it("a caller's fold never drops a child from part 2: the children are read by id", async () => {
    // A fold under which "sfw" is not its own fold: before the fix, part 2 left sfw out and counted it nowhere.
    const fold = (w: string) => ({ ok: true as const, word: w === "sfw" ? "sfw-folded" : w });
    // (bob alone: w is unmarked for him; carol marks it in an earlier test)
    const { rows } = await all(efs, ["sfa"], {
      lens: { principals: [pr(bob)] },
      groups: ["unmarked"],
      fold,
    });
    expect(rows.map((x) => x.word)).toContain("sfw");
  });

  it("part 2 reports part 1's coverage on every page, the last one too", async () => {
    const { pages } = await all(efs, ["sfa"], { lens, rows: 1 });
    const two = pages.filter((p) => p.status === "PRESENT" && p.part === 2);
    expect(two.length).toBeGreaterThan(1);
    for (const p of two) expect(p).toMatchObject({ coverage: { state: "COMPLETE" } });
    // An index that can't vouch: part 1 ends PARTIAL, and so does every part-2 page.
    const e = createEfs({
      rpcs: [fixture.rpcUrl],
      deployment,
      fetch: lyingFetch(indexAbi, "coverage", (out) => [2, ...out.slice(1)]),
    });
    const partial = await all(e, ["sfa"], { lens, rows: 1 });
    const last = partial.pages.at(-1) as Extract<SubfoldersPage, { status: "PRESENT" }>;
    expect(last).toMatchObject({
      part: 2,
      finished: true,
      coverage: { state: "PARTIAL", why: "RESUMED" },
    });
  });

  it("a place with no children after part 1 showed some is a fault, not the end", async () => {
    const e = lyingEfs(fixture.rpcUrl, deployment, topicLookupReaderAbi, "children", (out) => {
      const [info] = out as [{ q: { status: number } }, unknown[]];
      return [{ ...info, q: { ...info.q, status: 3 } }, []];
    });
    expect(await unknownCode(e)).toMatchObject({
      status: "UNKNOWN",
      reason: { code: "RPC_ERROR", detail: "part 1 showed children of a place that has none" },
    });
  });

  it("a place whose children were listed and now has none, mid-listing, is a fault, not the end", async () => {
    let calls = 0;
    const e = lyingEfs(
      fixture.rpcUrl,
      deployment,
      topicLookupReaderAbi,
      "children",
      (out) => {
        const [info] = out as [{ q: { status: number } }, unknown[]];
        return [{ ...info, q: { ...info.q, status: 3 } }, []];
      },
      () => ++calls > 1,
    );
    const p = await unknownCode(e, { lens, rows: 1 });
    expect(p).toMatchObject({
      status: "UNKNOWN",
      reason: { code: "RPC_ERROR", detail: "a place whose children were listed now has none" },
    });
  });

  it("no honest race on this release: a mark whose child is no record yet is refused (E_TARGET_MISSING)", async () => {
    // The target is the child record itself, so a mark can't be admitted before its child's record, and records are
    // never removed. The tally check above still catches an endpoint that drops or adds a child between the parts.
    await expect(send(alice, [mark("sfa", id("sfa/sfrace"))])).rejects.toThrow(/E_TARGET_MISSING/);
  });

  it("smaller: NOT_LISTED at the root without 'marked'; notListed on every page; no lookup reader; a huge origin", async () => {
    expect(await subFolders(efs, { kind: "root" }, { lens, groups: ["hidden"] })).toEqual({
      kind: "efs.subfoldersPage",
      status: "NOT_LISTED",
      parent: ROOT_PLACE,
      groups: ["hidden"],
      why: "NO_CHILD_LIST_AT_ROOT",
    });
    const below = present(await subFolders(efs, ["sfa"], { lens }));
    expect(below.notListed).toBeNull();
    const noLookup = createEfs({
      rpcs: [fixture.rpcUrl],
      // A deployment from before the tag release: no topic lookup reader.
      deployment: {
        ...deployment,
        readers: { ...deployment.readers, topicLookupReader: undefined },
      },
    });
    const p = present(
      await subFolders(noLookup, { kind: "root" }, { lens: { principals: [pr(alice)] } }),
    );
    expect(p.rows.length).toBeGreaterThan(0);
    for (const r of p.rows) expect(r).toMatchObject({ inside: null, empty: null });
    const two = (await all(efs, ["sfa"], { lens })).pages[0] as { next: SubfoldersCursor };
    await expect(
      subFolders(efs, ["sfa"], { lens, cursor: { ...two.next, origin: "18446744073709551616" } }),
    ).rejects.toMatchObject({ code: "MISUSE" });
  });
});

describe("subFolders: the reader's own head beside the Lens (`me`, fixture)", () => {
  const lens = { principals: [pr(bob), pr(alice), pr(carol)] };
  const mineOf = (rows: readonly SubfolderRow[]) =>
    Object.fromEntries(rows.map((r) => [r.word, r.mine?.state ?? "absent"]));

  it("every group's rows carry the reader's raw head: walk, not this, none, pinned, other", async () => {
    const bobs = await all(efs, ["sfa"], { lens, me: bob.address });
    expect(mineOf(bobs.rows)).toEqual({ sfz: "walk", sfy: "notThis", sfx: "none", sfw: "none" });
    const z = bobs.rows.find((r) => r.word === "sfz") as SubfolderRow;
    expect(z.mine).toMatchObject({ number: 0 });
    expect((z.mine as { revision: bigint }).revision > 0n).toBe(true);
    expect(bobs.rows.find((r) => r.word === "sfy")?.mine).toMatchObject({ number: -1 });
    expect(bobs.rows.find((r) => r.word === "sfx")?.mine).toEqual({
      state: "none",
      number: 0,
      revision: 0n,
    });
    // alice pinned x and says nothing at w or z (a yes whose target is not its role, "other", can no longer be
    // written: contracts 06c8d97 code 19).
    const alices = await all(efs, ["sfa"], { lens, me: alice.address });
    expect(mineOf(alices.rows)).toMatchObject({ sfx: "pinned", sfw: "none", sfz: "none" });
    // carol's mark of w (an earlier test) shows: alice says nothing there to come before it
    expect(alices.rows.find((r) => r.word === "sfw")?.group).toBe("marked");
  });

  it("at the root: pinned, a walk mark, and a number with bit 0 clear is a walk mark", async () => {
    const { rows } = await all(
      efs,
      { kind: "root" },
      {
        lens: { principals: [pr(alice)] },
        groups: ["marked"],
        me: alice.address,
      },
    );
    expect(mineOf(rows)).toMatchObject({ sfa: "pinned", sfb: "walk", sfc: "walk" });
    expect(rows.find((r) => r.word === "sfc")?.mine).toMatchObject({ number: 2 });
  });

  it("released, and no `mine` without `me`", async () => {
    await send(alice, [mark("sfb", id("sfb/sfq"))]);
    await send(alice, [releaseAction(SUBFOLDER, id("sfb"), id("sfb/sfq"), 1n)]);
    const { rows } = await all(efs, ["sfb"], {
      lens: { principals: [pr(alice)] },
      me: alice.address,
    });
    expect(rows.map((r) => `${r.group}:${r.word}:${r.mine?.state}`)).toEqual([
      "unmarked:sfq:released",
    ]);
    const plain = await all(efs, ["sfb"], { lens: { principals: [pr(alice)] } });
    expect(plain.rows[0]).not.toHaveProperty("mine");
    await expect(subFolders(efs, ["sfb"], { me: "0x1234" as Hex })).rejects.toMatchObject({
      code: "MISUSE",
    });
  });

  it("a head read that lies is the endpoint's fault: two heads, a state against its revision, a status against its head", async () => {
    // headsAt: (status, selected head, selected index, every head asked, basis); the reader reads every head.
    const lies: ((out: unknown[]) => unknown[])[] = [
      (out) => [
        out[0],
        out[1],
        out[2],
        [...(out[3] as unknown[]), ...(out[3] as unknown[])],
        out[4],
      ],
      (out) => [
        out[0],
        out[1],
        out[2],
        // A yes with revision 0 (only an unset head has it); its status still agrees.
        (out[3] as Record<string, unknown>[]).map((h) =>
          Number(h["state"]) === 1 ? { ...h, revision: 0n } : h,
        ),
        out[4],
      ],
      (out) => [Number(out[0]) === 3 ? 2 : 3, ...out.slice(1)],
    ];
    for (const [i, lie] of lies.entries()) {
      const e = lyingEfs(fixture.rpcUrl, deployment, ledgerViewsAbi, "headsAt", lie);
      const p = await subFolders(e, ["sfa"], { lens, me: bob.address });
      expect(p, `lie ${i}`).toMatchObject({ status: "UNKNOWN", reason: { code: "RPC_ERROR" } });
    }
  });
});

describe("subFolders: a marked record never reads as absent (fixture)", () => {
  const lens = { principals: [pr(bob), pr(alice), pr(carol)] };
  /** A lie of ABSENT in both reads of a record (header and body), for the ids `lied` accepts. */
  const absentFor = (lied: (id: Hex) => boolean) => {
    const idOf = (calldata: string) =>
      (decodeFunctionData({ abi: ledgerReadsAbi, data: calldata as Hex }).args?.[1] ?? "0x") as Hex;
    const when = (calldata: string) => lied(idOf(calldata).toLowerCase() as Hex);
    const inner = lyingFetch(
      ledgerReadsAbi,
      "record",
      (out) => [
        3,
        { ...(out[1] as Record<string, unknown>), typeId: ZERO_WORD, length: 0 },
        "0x",
        out[3],
      ],
      when,
    );
    return createEfs({
      rpcs: [fixture.rpcUrl],
      deployment,
      fetch: lyingFetch(ledgerReadsAbi, "bodySlice", () => [3, "0x"], when, inner),
    });
  };
  const marked = ["marked"] as const;

  it("stage 1, the role's record: below a place with only 'marked' asked, and at the root", async () => {
    const roles = new Set([id("sfa/sfx"), id("sfa/sfz"), id("sfa"), id("sfb")].map(lower));
    const e = absentFor((x) => roles.has(x));
    expect(await subFolders(e, ["sfa"], { lens, groups: marked })).toMatchObject({
      status: "UNKNOWN",
      reason: { code: "RPC_ERROR", detail: "a marked record reads as absent" },
    });
    expect(
      await subFolders(e, { kind: "root" }, { lens: { principals: [pr(alice)] } }),
    ).toMatchObject({
      status: "UNKNOWN",
      reason: { code: "RPC_ERROR", detail: "a marked record reads as absent" },
    });
  });

  it("stage 2, the path record's word page: below a place with only 'marked' asked", async () => {
    const pages = new Set(["sfx", "sfy", "sfz", "sfw"].map((w) => lower(id(w))));
    const e = absentFor((x) => pages.has(x));
    expect(await subFolders(e, ["sfa"], { lens, groups: marked })).toMatchObject({
      status: "UNKNOWN",
      reason: { code: "RPC_ERROR", detail: "a path record's word page reads as absent" },
    });
  });

  it("the chain refuses a mark that names no child (code 18) and a yes whose target is not its role (code 19)", async () => {
    // (contracts 06c8d97, FilesFinalValidator: a mark can only say "this child shows in its own parent".)
    const bytesType = (deployment.typeIds as Record<string, Hex>)["files-bytes/1"] as Hex;
    const body = bytesToHex(encode.chunk(new Uint8Array(300).fill(7)));
    const long = recordId(bytesType, hexToBytes(body));
    await send(
      alice,
      [
        {
          kind: ACTION.PUBLISH,
          typeId: bytesType,
          bodyHashOrRecordId: keccak256(body),
          purpose: ZERO_WORD,
          subject: ZERO_WORD,
          role: ZERO_WORD,
          target: ZERO_WORD,
          expectedRevision: 0n,
          saltOrStrength: ZERO_WORD,
        } as ActionData,
      ],
      [body],
    );
    for (const m of [
      mark("", id("sfa/sfx")), // a path record at the root
      mark("", textRecordId(t, "sftext")), // a text record whose body is a word
      mark("", long), // a record of another Type
      mark("sfa", id("sfb")), // a place that is not the parent's child
      mark("sfa", id("sfb/sfq")), // a path under another place
      mark("sfc", long),
      mark("sfa", id("sfb"), { no: true }), // a first "not this" is judged too
    ])
      expect(await filesFinalCode(carol, [m]), m.role).toBe(18);
    expect(
      // bob's first statement at w: the child is right, the target is not
      await filesFinalCode(bob, [mark("sfa", id("sfa/sfw"), { target: id("sfa/sfz") })]),
    ).toBe(19);
  });
});
