// SPDX-License-Identifier: MIT
// The files page reader's stop at a bitmap word (contracts issue 53), read through the PUBLIC listFolder on the
// fixture chain's real reader. The reader tests the SDK's gas reserve before every word of 256 places of an author's
// list as well as before each live entry, so a page can stop where nothing is live, or after a full page of rows.
//
// The list is the shape of contracts test/readers/FilesPageWordReserve.t.sol, one folder and two authors:
//   author A: 800 places, live at 100 and 600, the rest released (words 0, 1 (empty), 2, and 3 (empty));
//   author B: 270 places, live at 260 (word 0 empty, a short final word).
// (The contracts fixture's A has 700 places; the 100 more give A a released-only word after its last live entry.)
//
// The SDK's reserve is fixed (1,000,000 gas for a narrow Lens), so a page is made to stop by the endpoint's gas
// instead: a fetch that gives one listDirectory eth_call the least gas with which that very request's page passes
// more than k places, found by bisection on the node, or one gas less than the least that passes any (no
// progress). No gas figure is asserted; each stop is checked by the page's own shape.
//   1. A page that stops inside a released stretch: GAS, no row, scanned 256 (A's empty word 1); read on, the
//      listing ends with exactly the rows and tally of a default-gas read.
//   2. A page that makes no progress (GAS before the first word, scanned 0): UNKNOWN with a reason, in a bounded
//      number of reader calls and bounded time, from the start and from a cursor.
//   3. A full GAS page, then resume. (a) Codex's reproduction: limit 1 under [A, B], GAS with A's row 100 and
//      scanned 256; the resume gives A 600 and B 260 and the end. (b) A released-only tail: limit 1 under [A] from
//      A 600, GAS with that one row before A's empty word 3; the resume passes it and ends with no new row.
// Accounts 1400 and 1401 of anvil's public development mnemonic (used by no other test file), funded here; names are
// run-unique.
import { readFileSync } from "node:fs";
import { decodeFunctionResult, type Hex, toHex } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { createWriter, memoryJournal } from "../../src/actions/index.ts";
import type { FetchLike } from "../../src/chain/rpc.ts";
import { createEfs } from "../../src/client.ts";
import type { Address, PrincipalId, RecordId } from "../../src/core/hex.ts";
import type { FileRef } from "../../src/files/bytes.ts";
import {
  planCreateFile,
  planCreateFolder,
  planLinkEntries,
  planRemoveEntries,
} from "../../src/files/entries.ts";
import {
  type FolderCursor,
  type FolderPage,
  type FolderRef,
  listFolder,
} from "../../src/files/folders.ts";
import { filesPageReaderAbi } from "../../src/generated/abis.ts";
import { keyPrincipal } from "../../src/protocol/keys.ts";
import { sel } from "./tamper.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8")) as { ledger: Address };
const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
const MNEMONIC = "test test test test test test test test test test test junk"; // anvil's public dev mnemonic
const accounts = [1400, 1401].map((i) => mnemonicToAccount(MNEMONIC, { addressIndex: i }));
const RUN = `ws${Date.now().toString(36)}`;
const LIST = sel(filesPageReaderAbi, "listDirectory");
const A_COUNT = 800;
const B_COUNT = 270;
const A_LIVE = [100, 600];
const B_LIVE = [260];
type Writer = Awaited<ReturnType<typeof createWriter>>;
let wa: Writer;
let wb: Writer;
let A: PrincipalId;
let B: PrincipalId;
let F: FileRef; // the one file every entry here links to
let D: FolderRef; // the folder both lists are in

const big = (_k: string, v: unknown) => (typeof v === "bigint" ? `${v}` : v);
const rpc = async (method: string, params: unknown[]) => {
  const r = await fetch(fixture.rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return (await r.json()) as { result?: unknown; error?: unknown };
};
const run = async (w: Writer, planned: Promise<unknown>) => {
  const p = (await planned) as { status: string; parts?: unknown; review?: unknown };
  if (p.status !== "PLANNED") throw new Error(`not planned: ${JSON.stringify(p, big)}`);
  expect((await w.runSequence(p.parts as never)).state).toBe("COMPLETE");
  return p.review;
};
const AB = () => ({ principals: [A, B] });
const name = (who: string, i: number) => `${who}-${i}`;
/** `count` entries in D in order (places 0..count-1 of `w`'s list), then every one not in `live` released. */
async function fill(w: Writer, who: string, count: number, live: number[]) {
  const all = Array.from({ length: count }, (_, i) => i);
  for (let i = 0; i < count; i += 100)
    await run(
      w,
      planLinkEntries(efs, w, {
        entries: all.slice(i, i + 100).map((j) => ({ folder: D, name: name(who, j), target: F })),
        lens: AB(),
      }),
    );
  const gone = all.filter((j) => !live.includes(j));
  for (let i = 0; i < gone.length; i += 100)
    await run(
      w,
      planRemoveEntries(efs, w, {
        entries: gone.slice(i, i + 100).map((j) => ({ folder: D, name: name(who, j) })),
        lens: AB(),
      }),
    );
}

/** The reader's page, decoded. */
type Page = {
  rows: readonly unknown[];
  next: Hex;
  scanStatus: number;
  scanned: bigint;
  rawTotal: bigint;
  selectedSoFar: bigint;
};
const EXHAUSTED = 1;
const LIMIT = 2;
const GAS = 3;
const decodePage = (data: Hex) =>
  decodeFunctionResult({
    abi: filesPageReaderAbi,
    functionName: "listDirectory",
    data,
  }) as unknown as Page;

/** This exact eth_call's page at `gas`, or undefined when it reverts (out of gas). */
async function pageAt(call: object, block: unknown, gas: bigint): Promise<Page | undefined> {
  const r = await rpc("eth_call", [{ ...call, gas: toHex(gas) }, block]);
  if (typeof r.result !== "string" || r.result === "0x") return undefined;
  return decodePage(r.result as Hex);
}

/** The least gas with which this exact eth_call's page passes more than `k` places, by bisection on the node. */
async function least(call: object, block: unknown, k: bigint): Promise<bigint> {
  const cap = BigInt(
    ((await rpc("eth_getBlockByNumber", ["latest", false])).result as { gasLimit: Hex }).gasLimit,
  );
  const passes = async (gas: bigint) => ((await pageAt(call, block, gas))?.scanned ?? 0n) > k;
  let lo = 21_000n;
  let hi = cap;
  if (!(await passes(hi)))
    throw new Error(`the page passes ${k} places or fewer even at ${hi} gas`);
  while (hi - lo > 1n) {
    const mid = (lo + hi) / 2n;
    if (await passes(mid)) hi = mid;
    else lo = mid;
  }
  return hi;
}

/** What one listDirectory call gets: the node's gas, the least that passes more than k places, or one less than
 *  the least that passes any. */
type Gas = "default" | { past: bigint } | "noProgress";

/**
 * A fetch to the fixture whose n-th listDirectory eth_call gets `plan[n]` (past the plan's end: the last entry). It
 * keeps every reader page the SDK was answered with and counts the reader calls the SDK made.
 */
function endpoint(plan: Gas[]) {
  const pages: Page[] = [];
  let calls = 0;
  const f: FetchLike = async (url, init) => {
    const sent = JSON.parse(init.body ?? "null");
    const reqs = (Array.isArray(sent) ? sent : [sent]) as {
      id: number;
      method: string;
      params: [Record<string, unknown>, unknown];
    }[];
    const listed = new Set<number>();
    for (const r of reqs) {
      if (r?.method !== "eth_call" || !String(r.params?.[0]?.["data"] ?? "").startsWith(LIST))
        continue;
      listed.add(r.id);
      const [call, block] = r.params;
      const g = plan[Math.min(calls++, plan.length - 1)] ?? "default";
      if (g === "default") continue;
      const gas =
        g === "noProgress" ? (await least(call, block, 0n)) - 1n : await least(call, block, g.past);
      r.params = [{ ...call, gas: toHex(gas) }, block];
    }
    const res = await fetch(url, { ...init, body: JSON.stringify(sent) } as RequestInit);
    const text = await res.text();
    const got = JSON.parse(text);
    for (const o of Array.isArray(got) ? got : [got])
      if (listed.has(o?.id) && typeof o.result === "string") pages.push(decodePage(o.result));
    return {
      ok: res.ok,
      status: res.status,
      headers: res.headers,
      text: async () => text,
      arrayBuffer: async () => new TextEncoder().encode(text).buffer as ArrayBuffer,
    };
  };
  return {
    efs: createEfs({ rpcs: [fixture.rpcUrl], deployment, fetch: f }),
    pages,
    calls: () => calls,
  };
}

type Lens = { principals: PrincipalId[] };
/** Every page of a listing, as the public call gives them: `limits[i]` for page i (past the end: the last). */
async function listAll(client: typeof efs, lens: Lens, limits: number[], from?: FolderCursor) {
  const out: FolderPage[] = [];
  let cursor = from;
  for (let i = 0; i < 20; i++) {
    const limit = limits[Math.min(i, limits.length - 1)] as number;
    const page = await listFolder(client, D, { lens, limit, ...(cursor ? { cursor } : {}) });
    out.push(page);
    if (page.status !== "PRESENT" || !page.next) return out;
    cursor = page.next;
  }
  throw new Error("the listing did not end in 20 pages");
}
/** A page's refusal, for an assertion's message. */
const why = (pages: FolderPage[]) =>
  JSON.stringify(
    pages.map((p) => (p.status === "PRESENT" ? p.status : p.reason)),
    big,
  );
const rowsOf = (p: FolderPage | undefined) =>
  p?.status === "PRESENT" ? p.rows.map((r) => `${r.name}`) : [];
const allRows = (pages: FolderPage[]) => pages.flatMap(rowsOf);
const nextOf = (p: FolderPage | undefined) => (p?.status === "PRESENT" ? p.next : undefined);
const sum = (pages: Page[]) => pages.reduce((s, p) => s + p.scanned, 0n);
const LIVE = [...A_LIVE.map((i) => name("a", i)), ...B_LIVE.map((i) => name("b", i))];

beforeAll(async () => {
  for (const a of accounts) await rpc("anvil_setBalance", [a.address, "0x56bc75e2d63100000"]);
  [wa, wb] = (await Promise.all(
    accounts.map((account) =>
      createWriter(efs, {
        authorizer: { kind: "local", profile: "direct", account },
        journal: memoryJournal(),
      }),
    ),
  )) as [Writer, Writer];
  A = keyPrincipal(accounts[0]?.address as Address);
  B = keyPrincipal(accounts[1]?.address as Address);
  const root: FolderRef = {
    kind: "folder",
    directory: efs.deployment.root.directoryRecordId as RecordId,
  };
  const folder = async (n: string) =>
    (
      (await run(wa, planCreateFolder(efs, wa, { folder: root, name: n, lens: AB() }))) as {
        created: FolderRef;
      }
    ).created;
  const home = await folder(`${RUN}-home`);
  F = (
    (await run(
      wa,
      planCreateFile(efs, wa, {
        folder: home,
        name: "f.txt",
        content: new TextEncoder().encode("one file, many names\n"),
        lens: AB(),
      }),
    )) as { file: FileRef }
  ).file;
  D = await folder(`${RUN}-words`);
  await fill(wa, "a", A_COUNT, A_LIVE);
  await fill(wb, "b", B_COUNT, B_LIVE);
}, 900_000);

describe("the files page reader's word stops, through listFolder", () => {
  it("the lists have the shape the stops need (default gas)", async () => {
    // One page under [A, B]: every place, the three live rows.
    const plain = endpoint(["default"]);
    const whole = await listAll(plain.efs, AB(), [64]);
    expect(whole).toHaveLength(1);
    expect(whole[0]).toMatchObject({ status: "PRESENT", coverage: { state: "COMPLETE" } });
    expect(allRows(whole).sort()).toEqual([...LIVE].sort());
    expect(plain.pages[0]).toMatchObject({
      scanStatus: EXHAUSTED,
      scanned: BigInt(A_COUNT + B_COUNT),
      rawTotal: BigInt(A_COUNT + B_COUNT),
      selectedSoFar: 3n,
    });
    // Limit 1 under [A]: A 100, the stop at the next live candidate, A 600, so A 100 and A 600 are where they belong.
    const one = endpoint(["default"]);
    const first = await listFolder(one.efs, D, { lens: { principals: [A] }, limit: 1 });
    expect(rowsOf(first)).toEqual([name("a", 100)]);
    expect(one.pages[0]).toMatchObject({ scanStatus: LIMIT, scanned: 600n });
  });

  it("1: a page that stops inside a released stretch reads on to exactly the default read's rows and tally", async () => {
    const plain = endpoint(["default"]);
    const whole = await listAll(plain.efs, AB(), [64]);
    const once = plain.pages[0] as Page;
    // Page 0 holds A 100 and stops before word 1; page 1 passes A's empty word 1 and stops before word 2.
    const capped = endpoint([{ past: 100n }, { past: 0n }, "default"]);
    const paged = await listAll(capped.efs, AB(), [64]);
    expect(capped.pages[0]).toMatchObject({ scanStatus: GAS, scanned: 256n });
    expect(capped.pages[0]?.rows).toHaveLength(1);
    // The page this test is for: GAS, no row, a whole released word passed, more to read.
    const stretch = capped.pages[1] as Page;
    expect(stretch.scanStatus).toBe(GAS);
    expect(stretch.rows).toHaveLength(0);
    expect(stretch.scanned).toBe(256n);
    expect(stretch.next).not.toBe("0x");
    expect(paged[1]).toMatchObject({
      status: "PRESENT",
      rows: [],
      coverage: { state: "PARTIAL", why: "MORE_PAGES" },
    });
    // Read on to the end: the same rows and the same tally as the one default-gas page.
    expect(paged, why(paged)).toHaveLength(3);
    expect(nextOf(paged[2])).toBeUndefined();
    expect(allRows(paged).sort()).toEqual(allRows(whole).sort());
    const last = capped.pages.at(-1) as Page;
    expect(last.scanStatus).toBe(EXHAUSTED);
    expect(sum(capped.pages)).toBe(once.scanned);
    expect(last.selectedSoFar).toBe(once.selectedSoFar);
    expect(last.rawTotal).toBe(once.rawTotal);
  });

  it("2: a page that makes no progress is UNKNOWN with a reason, in a bounded number of calls", async () => {
    const answer = {
      status: "UNKNOWN",
      reason: { code: "RPC_ERROR", retry: "transient", detail: "listDirectory made no progress" },
    };
    // From the start.
    const stuck = endpoint(["noProgress"]);
    let t0 = Date.now();
    const fresh = await listFolder(stuck.efs, D, { lens: AB(), limit: 64 });
    expect((Date.now() - t0) / 1000).toBeLessThan(60);
    expect(stuck.pages.length).toBeGreaterThan(0);
    for (const p of stuck.pages)
      expect(p).toMatchObject({ scanStatus: GAS, scanned: 0n, rows: [] });
    expect(fresh).toMatchObject(answer);
    expect(stuck.calls()).toBe(1);
    // From a cursor (after A 100): the resumed page passes nothing and hands back the same continuation.
    const first = await listFolder(endpoint(["default"]).efs, D, { lens: AB(), limit: 1 });
    const cursor = nextOf(first);
    if (!cursor) throw new Error("no cursor");
    const again = endpoint(["noProgress"]);
    t0 = Date.now();
    const resumed = await listFolder(again.efs, D, { lens: AB(), limit: 64, cursor });
    expect((Date.now() - t0) / 1000).toBeLessThan(60);
    for (const p of again.pages) {
      expect(p).toMatchObject({ scanStatus: GAS, scanned: 0n, rows: [] });
      expect(p.next).toBe(cursor.continuation);
    }
    expect(resumed).toMatchObject(answer);
    expect(again.calls()).toBe(1);
  });

  it("3a: a full GAS page (Codex's reproduction): limit 1, GAS with one row, and the resume gives the other two", async () => {
    const capped = endpoint([{ past: 100n }, "default"]);
    const paged = await listAll(capped.efs, AB(), [1, 64]);
    const full = capped.pages[0] as Page;
    expect(full.scanStatus).toBe(GAS); // not LIMIT, though rows === limit
    expect(full.rows).toHaveLength(1);
    expect(full.scanned).toBe(256n);
    expect(full.next).not.toBe("0x");
    expect(paged[0], why(paged)).toMatchObject({
      status: "PRESENT",
      coverage: { state: "PARTIAL", why: "MORE_PAGES" },
    });
    expect(rowsOf(paged[0])).toEqual([name("a", 100)]);
    expect(paged, why(paged)).toHaveLength(2);
    expect(rowsOf(paged[1]).sort()).toEqual([name("a", 600), name("b", 260)].sort());
    expect(nextOf(paged[1])).toBeUndefined();
    expect(capped.pages[1]).toMatchObject({ scanStatus: EXHAUSTED, selectedSoFar: 3n });
    expect(sum(capped.pages)).toBe(BigInt(A_COUNT + B_COUNT));
  });

  it("3b: a full GAS page before a released-only tail: the resume ends with no new row", async () => {
    const lensA = { principals: [A] };
    // Page 0 at the node's gas: A 100, LIMIT at A 600. Page 1 holds A 600 and stops before A's empty word 3.
    const capped = endpoint(["default", { past: 0n }, "default"]);
    const paged = await listAll(capped.efs, lensA, [1]);
    expect(capped.pages[0]).toMatchObject({ scanStatus: LIMIT, scanned: 600n });
    const full = capped.pages[1] as Page;
    expect(full.scanStatus).toBe(GAS);
    expect(full.rows).toHaveLength(1);
    expect(full.scanned).toBe(168n); // 600..767: the rest of word 2
    expect(full.next).not.toBe("0x");
    expect(paged, why(paged)).toHaveLength(3);
    expect(paged[2]).toMatchObject({ status: "PRESENT", rows: [] });
    expect(nextOf(paged[2])).toBeUndefined();
    expect(capped.pages[2]).toMatchObject({ scanStatus: EXHAUSTED, scanned: 32n, rows: [] });
    expect(allRows(paged)).toEqual([name("a", 100), name("a", 600)]);
    expect(sum(capped.pages)).toBe(BigInt(A_COUNT));
  });
});
