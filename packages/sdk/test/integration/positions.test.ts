// SPDX-License-Identifier: MIT
// positionsAt against the fixture chain: the LensReader.list constants the SDK carries agree with the chain; the Lens
// rule under both policies; paging (a short page is never the end, pages join to the one-page listing); a listing
// whose author list changed after it started is BASIS_STALE; the per-call budget stays under the call cap at every
// Lens size; a node that refuses a call is asked again with half the budget; and an endpoint that lies about any one
// field of a page, in every read, is refused (each guard below names the one it trips).
import { readFileSync } from "node:fs";
import { decodeFunctionResult, encodeFunctionData, keccak256, pad, toHex } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { createWriter, memoryJournal } from "../../src/actions/index.ts";
import { ACTION } from "../../src/actions/types.ts";
import type { FetchLike } from "../../src/chain/rpc.ts";
import { createEfs, type Efs } from "../../src/client.ts";
import { EfsFault } from "../../src/core/errors.ts";
import { type Hex, type PrincipalId, ZERO_WORD } from "../../src/core/hex.ts";
import { fromJson, toJson } from "../../src/core/json.ts";
import { EMPTY_BASIS } from "../../src/files/bytes.ts";
import { indexAbi, lensReaderAbi } from "../../src/generated/abis.ts";
import { GAS_READS } from "../../src/generated/gas.ts";
import { positionKey, scopeKey } from "../../src/protocol/keys.ts";
import {
  LIST_MAX_BUDGET,
  listCallEntries,
  listQueryHash,
  type PositionRow,
  type PositionsCursor,
  type PositionsPage,
  positionsAt,
} from "../../src/tags/positions.ts";
import { lyingEfs, lyingFetch } from "./lying.ts";
import { type Edit, sel, tampered } from "./tamper.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8"));
const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
const LENS = efs.deployment.readers.lens as Hex;
// Public development accounts (anvil mnemonic), indexes no other test uses: 700–704 write, 800–862 never do.
const acct = (i: number) =>
  mnemonicToAccount("test test test test test test test test test test test junk", {
    addressIndex: i,
  });
const alice = acct(700);
const bob = acct(701);
const stale = acct(702);
const big = acct(703);
const dave = acct(704);
const eve = acct(705);
const pr = (a: { address: Hex }) => efs.lens.principalOf(a.address);
const empties = Array.from({ length: 63 }, (_, i) => pr(acct(800 + i)));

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

const word = (s: string) => keccak256(toHex(s)) as Hex;
// A purpose word this SDK has never heard of: the reader is purpose-generic.
const P = word("positions.test.purpose");
const S = word("positions.test.subject");
const at = { purpose: P, subject: S };
const P5 = word("positions.test.empty");
const role = (i: number) => word(`positions.test.role.${i}`);

/** One publication of statements at (purpose, subject), each targeting the author's own padded address. */
async function state(
  who: ReturnType<typeof acct>,
  items: readonly { role: Hex; kind?: "yes" | "not this"; purpose?: Hex; subject?: Hex }[],
) {
  const w = await createWriter(efs, {
    authorizer: { kind: "local", profile: "direct", account: who },
    journal: memoryJournal(),
  });
  const target = pad(who.address, { size: 32 }).toLowerCase() as Hex;
  const actions = items.map((x) => ({
    kind: x.kind === "not this" ? ACTION.UNBIND : ACTION.BIND,
    typeId: ZERO_WORD,
    bodyHashOrRecordId: ZERO_WORD,
    purpose: x.purpose ?? P,
    subject: x.subject ?? S,
    role: x.role,
    target: x.kind === "not this" ? ZERO_WORD : target,
    expectedRevision: 0n,
    saltOrStrength: ZERO_WORD,
  }));
  const p = await w.planActions({ actions, bodies: actions.map(() => "0x" as Hex), effects: [] });
  if (p.status !== "PLANNED") throw new Error(`plan: ${p.status}`);
  const r = await w.run(p.plan);
  if (r.reconcile?.outcome !== "COMMITTED") throw new Error(`run: ${toJson(r).slice(0, 300)}`);
}

const present = (p: PositionsPage) => {
  if (p.status !== "PRESENT") throw new Error(`not PRESENT: ${toJson(p).slice(0, 400)}`);
  return p;
};
/** Every row of a listing, page by page. */
async function all(e: Efs, o: Parameters<typeof positionsAt>[2]) {
  const rows: PositionRow[] = [];
  const pages: PositionsPage[] = [];
  let cursor: PositionsCursor | undefined;
  for (let i = 0; i < 100; i++) {
    const p = present(await positionsAt(e, at, { ...o, ...(cursor ? { cursor } : {}) }));
    pages.push(p);
    rows.push(...p.rows);
    if (p.finished) return { rows, pages };
    // The cursor is plain data: it survives the journal's JSON.
    cursor = fromJson(toJson(p.next)) as PositionsCursor;
  }
  throw new Error("the listing never finished");
}

beforeAll(async () => {
  for (const a of [alice, bob, stale, big, dave, eve])
    await rpc("anvil_setBalance", [a.address, "0x56bc75e2d63100000"]);
  // alice: roles 0–29, oldest first. bob: a yes at 0–4 (alice's too) and at 100–104 (his own), and a lone
  // "not this" at 5 (alice's).
  await state(
    alice,
    Array.from({ length: 12 }, (_, i) => ({ role: role(i) })),
  );
  await state(
    alice,
    Array.from({ length: 18 }, (_, i) => ({ role: role(12 + i) })),
  );
  await state(bob, [
    ...[0, 1, 2, 3, 4, 100, 101, 102, 103, 104].map((i) => ({ role: role(i) })),
    { role: role(5), kind: "not this" as const },
  ]);
  // dave: three lone "not this", then one yes.
  await state(dave, [
    ...[40, 41, 42].map((i) => ({ role: role(i), kind: "not this" as const })),
    { role: role(43) },
  ]);
  // eve: three lone "not this" at their own purpose (a listing of three entries and no rows).
  await state(
    eve,
    [50, 51, 52].map((i) => ({ role: role(i), kind: "not this" as const, purpose: P5 })),
  );
}, 300_000);

describe("positionsAt: the reader's constants are the chain's", () => {
  const read = async (functionName: string, args: unknown[] = []) =>
    decodeFunctionResult({
      abi: lensReaderAbi,
      functionName,
      data: (await rpc("eth_call", [
        { to: LENS, data: encodeFunctionData({ abi: lensReaderAbi, functionName, args } as never) },
        "latest",
      ])) as Hex,
    } as never) as unknown;

  it("MAX_BUDGET, the two policies and the query hash", async () => {
    expect(Number(await read("MAX_BUDGET"))).toBe(LIST_MAX_BUDGET);
    expect(Number(await read("MASK_BEATS_FALLTHROUGH"))).toBe(1);
    expect(Number(await read("SILENCE_FALLS_THROUGH"))).toBe(2);
    const lens = [pr(bob), pr(alice)];
    for (const [policy, code] of [
      ["mask", 1],
      ["silence", 2],
    ] as const)
      expect(await read("queryHash", [lens, P, S, code])).toBe(
        listQueryHash(efs.deployment.ledger, lens, P, S, policy),
      );
  });
});

describe("positionsAt: the Lens rule (fixture)", () => {
  it("one author: every position, oldest first, COMPLETE on one call", async () => {
    const p = present(await positionsAt(efs, at, { lens: [alice.address] }));
    expect(p.finished).toBe(true);
    expect(p.coverage).toEqual({ state: "COMPLETE" });
    expect(p.next).toBeUndefined();
    expect(p.rows.map((r) => r.role)).toEqual(Array.from({ length: 30 }, (_, i) => role(i)));
    const r = p.rows[0] as PositionRow;
    expect(r).toMatchObject({
      position: positionKey(P, S, role(0)),
      target: pad(alice.address, { size: 32 }).toLowerCase(),
      targetKind: "address",
      author: pr(alice),
      lensIndex: 0,
      number: 0,
    });
    expect(r.revision).toBe(1n);
    expect(p.counts).toMatchObject({
      scanned: 30,
      skipped: 0,
      rawTotal: 30n,
      calls: 1,
      backoffs: 0,
    });
  });

  it('"mask": the earlier author decides, and their "not this" hides the later author\'s yes', async () => {
    const p = present(await positionsAt(efs, at, { lens: [bob.address, alice.address] }));
    expect(p.rows.filter((r) => r.lensIndex === 0).map((r) => r.role)).toEqual(
      [0, 1, 2, 3, 4, 100, 101, 102, 103, 104].map(role),
    );
    expect(p.rows.filter((r) => r.lensIndex === 1).map((r) => r.role)).toEqual(
      Array.from({ length: 24 }, (_, i) => role(6 + i)),
    );
    // bob's 11 entries (his "not this" is one: listed, never a row) and alice's 30, of which 5 bob decided and 1 he hid.
    expect(p.counts).toMatchObject({ scanned: 41, skipped: 7, rawTotal: 41n });
    expect(p.coverage).toEqual({ state: "COMPLETE" });
  });

  it('"silence": only a yes decides, so the later author\'s yes shows past a "not this"', async () => {
    const p = present(
      await positionsAt(efs, at, { lens: [bob.address, alice.address], policy: "silence" }),
    );
    expect(p.rows.filter((r) => r.lensIndex === 1).map((r) => r.role)).toEqual(
      Array.from({ length: 25 }, (_, i) => role(5 + i)),
    );
  });

  it("a stranger's statements change nothing for a Lens that does not name them", async () => {
    const p = present(
      await positionsAt(efs, at, { lens: [alice.address, empties[0] as PrincipalId] }),
    );
    expect(p.rows).toHaveLength(30);
  });

  it("nobody stated anything: an empty listing, COMPLETE", async () => {
    const p = present(
      await positionsAt(
        efs,
        { purpose: P, subject: word("positions.test.nothing") },
        { lens: [alice.address] },
      ),
    );
    expect(p).toMatchObject({ rows: [], finished: true, coverage: { state: "COMPLETE" } });
  });
});

describe("positionsAt: paging (fixture)", () => {
  it("pages of 7 rows join to the one-page listing; only the last is finished", async () => {
    const one = present(await positionsAt(efs, at, { lens: [bob.address, alice.address] }));
    const { rows, pages } = await all(efs, { lens: [bob.address, alice.address], rows: 7 });
    expect(rows).toEqual(one.rows);
    expect(pages.length).toBeGreaterThan(4);
    for (const p of pages.slice(0, -1)) {
      expect(p).toMatchObject({
        finished: false,
        coverage: { state: "PARTIAL", why: "MORE_PAGES" },
      });
      expect(p.status === "PRESENT" && p.rows.length).toBeLessThanOrEqual(7);
    }
    // Every page of one listing carries its origin.
    const origin = (pages[0] as { origin: bigint }).origin;
    expect(origin).toBeGreaterThan(0n);
    for (const p of pages) expect((p as { origin: bigint }).origin).toBe(origin);
    // The last page vouches for the whole listing: the index holds every author's list complete at its block.
    expect(pages.at(-1)).toMatchObject({ finished: true, coverage: { state: "COMPLETE" } });
  });

  it("a continued page keeps the listing's origin when the chain moves on elsewhere", async () => {
    const first = present(await positionsAt(efs, at, { lens: [alice.address], rows: 3 }));
    // A statement at another purpose: the high water rises, alice's list at (P, S) does not change.
    await state(dave, [{ role: role(99), purpose: word("positions.test.elsewhere") }]);
    const second = present(
      await positionsAt(efs, at, { lens: [alice.address], cursor: first.next as PositionsCursor }),
    );
    expect(second.origin).toBe(first.origin);
    expect(second.basis.blockNumber).toBeGreaterThan(first.basis.blockNumber);
  });

  it('"silence" pages join to its one-page listing too', async () => {
    const o = { lens: [bob.address, alice.address], policy: "silence" as const };
    const one = present(await positionsAt(efs, at, o));
    const { rows, pages } = await all(efs, { ...o, rows: 7 });
    expect(rows).toEqual(one.rows);
    expect(pages.length).toBeGreaterThan(4);
    expect(pages.at(-1)).toMatchObject({ finished: true });
  });

  it("a listing that ended empty over several calls, which the index vouches for: an empty COMPLETE page", async () => {
    // rows: 1 makes each call read one entry: three calls, three lone "not this", no row. The index, asked at the
    // page's block, holds eve's list complete.
    const p = present(
      await positionsAt(efs, { purpose: P5, subject: S }, { lens: [eve.address], rows: 1 }),
    );
    expect(p).toMatchObject({ rows: [], finished: true, coverage: { state: "COMPLETE" } });
    expect(p.counts.calls).toBe(3);
    // The same listing in one call is the chain's own to vouch for: an empty COMPLETE page.
    const one = present(
      await positionsAt(efs, { purpose: P5, subject: S }, { lens: [eve.address] }),
    );
    expect(one).toMatchObject({ rows: [], finished: true, coverage: { state: "COMPLETE" } });
  });

  it("a page that may read 3 entries can come back empty and unfinished: read on", async () => {
    // dave's first three entries are lone "not this": listed, never a row.
    const p = present(await positionsAt(efs, at, { lens: [dave.address], entries: 3 }));
    expect(p).toMatchObject({
      rows: [],
      finished: false,
      coverage: { state: "PARTIAL", why: "MORE_PAGES" },
    });
    expect(p.counts).toMatchObject({ scanned: 3, skipped: 3 });
    const rest = await all(efs, { lens: [dave.address], entries: 3 });
    expect(rest.rows.map((r) => r.role)).toEqual([role(43)]);
  });

  it("a cursor belongs to its listing: another one, or an edited one, is MISUSE before any request", async () => {
    const p = present(await positionsAt(efs, at, { lens: [alice.address], rows: 3 }));
    const next = p.next as NonNullable<typeof p.next>;
    const misuse = async (o: Parameters<typeof positionsAt>[2], m: RegExp) => {
      const e = await positionsAt(efs, at, o).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(EfsFault);
      expect((e as EfsFault).code).toBe("MISUSE");
      expect((e as Error).message).toMatch(m);
    };
    await misuse({ lens: [alice.address], policy: "silence", cursor: next }, /another listing/);
    await misuse({ lens: [bob.address], cursor: next }, /another listing/);
    // Same query, edited chain cursor: the scope, the Lens hash, the Lens index, a non-canonical encoding. (An edited
    // basis or raw index the SDK can't see; the chain answers BASIS_STALE or reads from there: the caller's own cursor.)
    const flip = (word: number, by = 1) => {
      const b = next.next.slice(2).split("");
      const i = word * 64 + 63; // the word's last hex digit
      b[i] = ((Number.parseInt(b[i] as string, 16) + by) % 16).toString(16);
      return { ...next, next: `0x${b.join("")}` as Hex };
    };
    // Cursor words: 0–5 basis, 6 scope, 7 lensHash, 8 lensIndex, 9 rawIndex, 10 selectedSoFar, 11 queryHash.
    await misuse({ lens: [alice.address], cursor: flip(6) }, /altered/);
    await misuse({ lens: [alice.address], cursor: flip(7) }, /altered/);
    await misuse({ lens: [alice.address], cursor: flip(8) }, /altered/);
    await misuse({ lens: [alice.address], cursor: flip(11) }, /altered/);
    // A zero basis: a continuation must carry the origin it was minted at.
    const zeroBasis = `0x${"0".repeat(64)}${next.next.slice(66)}` as Hex;
    await misuse({ lens: [alice.address], cursor: { ...next, next: zeroBasis } }, /altered/);
    await misuse(
      { lens: [alice.address], cursor: { ...next, next: `${next.next}00` as Hex } },
      /altered/,
    );
    await misuse({ lens: [alice.address], cursor: { ...next, next: "0x" } }, /altered/);
    // The count read and the total: read past the total, not a count, or not the raw index in the first author's list.
    expect(next).toMatchObject({ read: "3", total: "30" });
    await misuse({ lens: [alice.address], cursor: { ...next, read: "30" } }, /altered/);
    await misuse({ lens: [alice.address], cursor: { ...next, read: "4" } }, /altered/);
    await misuse({ lens: [alice.address], cursor: { ...next, read: "03" } }, /altered/);
    await misuse({ lens: [alice.address], cursor: { ...next, total: "x" } }, /altered/);
    await misuse({ lens: [alice.address], cursor: { ...next, total: "3" } }, /altered/);
    // Stopped past the first author: the count must still cover the entries read in this author's list, and the rows.
    // eve has no entries at P, so [eve, dave] stops in dave's list at raw index 2 with nothing selected.
    const inDave = present(
      await positionsAt(efs, at, { lens: [eve.address, dave.address], entries: 2 }),
    ).next as PositionsCursor;
    expect(inDave).toMatchObject({ read: "2" });
    await misuse(
      { lens: [eve.address, dave.address], cursor: { ...inDave, read: "1" } },
      /altered/,
    );
    // [bob, alice] after 12 entries: in alice's list at raw index 1, with bob's 10 rows selected.
    const inAlice = present(
      await positionsAt(efs, at, { lens: [bob.address, alice.address], entries: 12 }),
    ).next as PositionsCursor;
    expect(inAlice).toMatchObject({ read: "12" });
    await misuse(
      { lens: [bob.address, alice.address], cursor: { ...inAlice, read: "5" } },
      /altered/,
    );
    // A cursor from another chain: the same ledger address serves every chain (CREATE3).
    const elsewhere = createEfs({
      rpcs: [fixture.rpcUrl],
      deployment: { ...deployment, chainId: Number(deployment.chainId) + 1 },
    });
    const e = await positionsAt(elsewhere, at, { lens: [alice.address], cursor: next }).catch(
      (x: unknown) => x,
    );
    expect((e as EfsFault).code).toBe("MISUSE");
    expect((e as Error).message).toMatch(/another listing/);
  });

  it("a cursor whose total is not the lists' total: BASIS_STALE, read again from the start", async () => {
    // Past the local checks (read < total), the chain's own total decides.
    const p = present(await positionsAt(efs, at, { lens: [alice.address], rows: 3 }));
    const next = p.next as PositionsCursor;
    expect(
      await positionsAt(efs, at, { lens: [alice.address], cursor: { ...next, total: "31" } }),
    ).toMatchObject({ status: "UNKNOWN", reason: { code: "BASIS_STALE", retry: "after-replan" } });
  });

  it("the author's list changed after the listing started: BASIS_STALE, read again from the start", async () => {
    const P2 = word("positions.test.stale");
    const at2 = { purpose: P2, subject: S };
    await state(
      stale,
      [0, 1, 2, 3].map((i) => ({ role: role(i), purpose: P2 })),
    );
    const first = present(await positionsAt(efs, at2, { lens: [stale.address], rows: 2 }));
    await state(stale, [{ role: role(9), purpose: P2 }]);
    const after = await positionsAt(efs, at2, {
      lens: [stale.address],
      cursor: first.next as PositionsCursor,
    });
    expect(after).toMatchObject({
      status: "UNKNOWN",
      reason: { code: "BASIS_STALE", retry: "after-replan" },
    });
    const again = present(await positionsAt(efs, at2, { lens: [stale.address] }));
    expect(again.rows.map((r) => r.role)).toEqual([0, 1, 2, 3, 9].map(role));
  });

  it('"silence": the author\'s list changed after the listing started: BASIS_STALE', async () => {
    const P2 = word("positions.test.stale.silence");
    const at2 = { purpose: P2, subject: S };
    const o = { lens: [stale.address], policy: "silence" as const };
    await state(
      stale,
      [0, 1, 2, 3].map((i) => ({ role: role(i), purpose: P2 })),
    );
    const first = present(await positionsAt(efs, at2, { ...o, rows: 2 }));
    await state(stale, [{ role: role(9), purpose: P2, kind: "not this" as const }]);
    expect(
      await positionsAt(efs, at2, { ...o, cursor: first.next as PositionsCursor }),
    ).toMatchObject({ status: "UNKNOWN", reason: { code: "BASIS_STALE", retry: "after-replan" } });
  });
});

const P3 = word("positions.test.big");
describe("positionsAt: the per-call budget (fixture)", () => {
  beforeAll(async () => {
    await rpc("anvil_setBalance", [big.address, "0x56bc75e2d63100000"]);
    // More entries than one call of a one-author Lens may read, so every Lens size below runs a full budget.
    const n = listCallEntries(1) + 4;
    for (let i = 0; i < n; i += 12)
      await state(
        big,
        Array.from({ length: Math.min(12, n - i) }, (_, j) => ({
          role: role(1000 + i + j),
          purpose: P3,
        })),
      );
  }, 600_000);

  it("stays under the call cap with the author last, at every Lens size measured", async () => {
    const cap = Math.floor((GAS_READS.callGasCap * (100 - GAS_READS.marginPercent)) / 100);
    for (const L of [1, 2, 8, 32, 64]) {
      const lens = [...empties.slice(0, L - 1), pr(big)];
      const budget = listCallEntries(L);
      const data = encodeFunctionData({
        abi: lensReaderAbi,
        functionName: "list",
        args: [
          lens,
          P3,
          S,
          {
            basis: EMPTY_BASIS,
            scope: ZERO_WORD,
            lensHash: ZERO_WORD,
            lensIndex: 0n,
            rawIndex: 0n,
            selectedSoFar: 0n,
            queryHash: ZERO_WORD,
          },
          budget,
          1,
          EMPTY_BASIS,
        ],
      });
      const gas = BigInt((await rpc("eth_estimateGas", [{ to: LENS, data }])) as string);
      // The figure is a real scan of a full budget, every entry a row of the last author.
      const page = decodeFunctionResult({
        abi: lensReaderAbi,
        functionName: "list",
        data: (await rpc("eth_call", [{ to: LENS, data }, "latest"])) as Hex,
      }) as unknown as { q: { status: number }; scanned: bigint; rows: unknown[] };
      expect({ L, status: page.q.status, scanned: page.scanned, rows: page.rows.length }).toEqual({
        L,
        status: 2,
        scanned: BigInt(budget),
        rows: budget,
      });
      expect({ L, budget, under: gas <= BigInt(cap) }).toEqual({ L, budget, under: true });
    }
  });

  it("a page reads several calls when the listing is longer than one call's budget", async () => {
    const p = present(
      await positionsAt(efs, { purpose: P3, subject: S }, { lens: [big.address], rows: 500 }),
    );
    expect(p.counts.calls).toBe(2);
    expect(p.rows).toHaveLength(listCallEntries(1) + 4);
    expect(p).toMatchObject({ finished: true, coverage: { state: "COMPLETE" } });
  });

  it("a node that refuses a call is asked again with half the budget", async () => {
    let refusals = 0;
    const LIST = sel(lensReaderAbi, "list");
    const edit: Edit = (r) =>
      refusals++ < 2 ? { error: { code: -32000, message: "out of gas" } } : r;
    const e = createEfs({ rpcs: [fixture.rpcUrl], deployment, fetch: tampered({ [LIST]: edit }) });
    const p = present(await positionsAt(e, at, { lens: [alice.address] }));
    expect(p.counts.backoffs).toBe(2);
    expect(p.rows).toHaveLength(30);
  });
});

// ---- lies: each in every read of `list`, each tripping one guard

type ChainBasis = {
  executionSet: Hex;
  revision: number;
  indexGeneration: number;
  registryMutations: bigint;
  admissionHighWater: bigint;
  phase: number;
};
/** LensReader's `Page`, as decoded. */
type Page = {
  q: { status: number; observed: ChainBasis };
  rows: {
    position: Hex;
    role: Hex;
    selection: {
      status: number;
      target: Hex;
      targetKind: number;
      revision: bigint;
      principalId: Hex;
      admission: bigint;
      selectedIndex: number;
      strength: number;
    };
  }[];
  next: {
    basis: ChainBasis;
    scope: Hex;
    lensHash: Hex;
    lensIndex: bigint;
    rawIndex: bigint;
    selectedSoFar: bigint;
    queryHash: Hex;
  };
  scanned: bigint;
  rawTotal: bigint;
  observedCurrent: bigint;
  selectedSoFar: bigint;
  inventoryPin: Hex;
  scanStatus: number;
  startsAtOrigin: boolean;
  completeFromOrigin: boolean;
  listingCoverage: number;
};
const lie = (f: (p: Page) => void, when?: (calldata: string) => boolean) =>
  lyingEfs(
    fixture.rpcUrl,
    deployment,
    lensReaderAbi,
    "list",
    (out) => {
      const p = structuredClone(out[0]) as Page;
      f(p);
      return [p];
    },
    when,
  );

/** A scan stopped at its budget, dressed as the end of a whole listing the index vouches for. */
function falseEnd(p: Page, n: bigint) {
  p.scanStatus = 1;
  p.next.lensIndex = n;
  p.next.rawIndex = 0n;
  p.next.scope = ZERO_WORD;
  p.completeFromOrigin = p.startsAtOrigin;
  p.listingCoverage = p.startsAtOrigin ? 3 : 2;
}

describe("positionsAt: an endpoint that lies about one field of a page is refused (fixture)", () => {
  const two = { lens: [bob.address, alice.address] };
  const refusedFor = async (
    e: Efs,
    why: RegExp,
    o: Parameters<typeof positionsAt>[2] = two,
    where: { purpose: Hex; subject: Hex } = at,
  ) => {
    const p = await positionsAt(e, where, o);
    expect(p.status).toBe("UNKNOWN");
    expect(p.status === "UNKNOWN" && p.reason.code).toBe("RPC_ERROR");
    expect(p.status === "UNKNOWN" && p.reason.detail).toMatch(why);
  };

  const cases: [string, (p: Page) => void, RegExp, Parameters<typeof positionsAt>[2]?][] = [
    [
      "no observed basis",
      (p) => {
        p.q.observed.executionSet = ZERO_WORD;
      },
      /no basis was observed/,
    ],
    [
      "observedCurrent",
      (p) => {
        p.observedCurrent = BigInt(p.observedCurrent as bigint) + 1n;
      },
      /observedCurrent/,
    ],
    [
      "an inventory pin",
      (p) => {
        p.inventoryPin = word("pin");
      },
      /inventory pin/,
    ],
    [
      "more entries than the budget",
      (p) => {
        p.scanned = 999n;
      },
      /more entries than its budget/,
    ],
    [
      "more rows than entries",
      (p) => {
        p.scanned = BigInt(p.rows.length - 1);
      },
      /more rows than entries/,
    ],
    [
      "an unknown scan status",
      (p) => {
        p.scanStatus = 3;
      },
      /unknown scan status/,
    ],
    [
      "a stop short of the budget",
      (p) => {
        p.scanStatus = 2;
      },
      /stopped before its budget/,
    ],
    [
      "another query's cursor",
      (p) => {
        p.next.queryHash = word("q");
      },
      /another query/,
    ],
    [
      "another Lens's cursor",
      (p) => {
        p.next.lensHash = word("l");
      },
      /another query/,
    ],
    [
      "a cursor off the origin",
      (p) => {
        p.next.basis.admissionHighWater = BigInt(p.next.basis.admissionHighWater as bigint) + 1n;
      },
      /origin/,
    ],
    [
      "a scan that read every entry without ending",
      (p) => {
        p.rawTotal = p.scanned;
      },
      /read every entry without ending/,
      { ...two, entries: 12 },
    ],
    [
      "a row of the next author at a resume point that starts that author's list",
      (p) => {
        // bob's 11 entries end the call at (1, 0): no entry of alice was read, so no row can be hers.
        const r = p.rows.at(-1) as Page["rows"][0];
        r.selection.selectedIndex = 1;
        r.selection.principalId = pr(alice);
      },
      /out of Lens order/,
      { ...two, entries: 11 },
    ],
    [
      '"silence": a false end on a first call',
      (p) => falseEnd(p, 2n),
      /ended before reading every entry/,
      { ...two, policy: "silence", entries: 12 },
    ],
    [
      '"silence": a row that names another author',
      (p) => {
        (p.rows[0] as Page["rows"][0]).selection.principalId = pr(alice);
      },
      /another author than its Lens index/,
      { ...two, policy: "silence" },
    ],
    [
      "a false end on a first call",
      (p) => falseEnd(p, 2n),
      /ended before reading every entry/,
      { ...two, entries: 12 },
    ],
    [
      "an ended scan with a resume point",
      (p) => {
        p.next.lensIndex = 0n;
      },
      /ended scan gave a resume point/,
    ],
    [
      "a resume point in another author's list",
      (p) => {
        p.next.scope = word("s");
      },
      /another author's list/,
      { ...two, entries: 3 },
    ],
    [
      "a resume point the scan never reached",
      (p) => {
        p.next.rawIndex = BigInt(p.next.rawIndex as bigint) + 1n;
      },
      /not where the scan stopped/,
      { ...two, entries: 3 },
    ],
    [
      "a resume point past the entries read",
      (p) => {
        p.next.rawIndex = 13n;
      },
      /past the entries read/,
      { lens: [bob.address, alice.address], entries: 12 },
    ],
    [
      "an unended scan with no resume point",
      (p) => {
        p.next.lensIndex = 2n;
      },
      /gave no resume point/,
      { ...two, entries: 3 },
    ],
    [
      "more entries than the lists hold",
      (p) => {
        p.rawTotal = 1n;
      },
      /more entries read than the lists hold/,
    ],
    [
      "a selected count",
      (p) => {
        p.selectedSoFar = BigInt(p.selectedSoFar as bigint) + 1n;
      },
      /does not add up/,
    ],
    [
      "startsAtOrigin",
      (p) => {
        p.startsAtOrigin = false;
      },
      /startsAtOrigin/,
    ],
    [
      "complete without ending",
      (p) => {
        p.completeFromOrigin = true;
        p.listingCoverage = 3;
      },
      /complete from origin without/,
      { ...two, entries: 3 },
    ],
    [
      "coverage against completeFromOrigin",
      (p) => {
        p.listingCoverage = 2;
      },
      /listing coverage contradicts/,
    ],
    [
      "a row's role",
      (p) => {
        (p.rows[0] as Page["rows"][0]).role = word("r");
      },
      /position is not its own/,
    ],
    [
      "a row twice",
      (p) => {
        p.rows.push(structuredClone(p.rows[0] as Page["rows"][0]));
        p.selectedSoFar = BigInt(p.selectedSoFar as bigint) + 1n;
        p.next.selectedSoFar = p.selectedSoFar;
      },
      /listed twice/,
    ],
    [
      "a row not present",
      (p) => {
        (p.rows[0] as Page["rows"][0]).selection.status = 4;
      },
      /not a present selection/,
    ],
    [
      "rows out of Lens order",
      (p) => {
        const a = p.rows[0] as Page["rows"][0];
        p.rows[0] = p.rows.at(-1) as Page["rows"][0];
        p.rows[p.rows.length - 1] = a;
      },
      /out of Lens order/,
    ],
    [
      "another author",
      (p) => {
        (p.rows[0] as Page["rows"][0]).selection.principalId = word("who");
      },
      /another author/,
    ],
    [
      "an unknown target kind",
      (p) => {
        (p.rows[0] as Page["rows"][0]).selection.targetKind = 9;
      },
      /known target/,
    ],
    [
      "a zero target",
      (p) => {
        (p.rows[0] as Page["rows"][0]).selection.target = ZERO_WORD;
      },
      /known target/,
    ],
    [
      "an address target that is not padded",
      (p) => {
        (p.rows[0] as Page["rows"][0]).selection.target = word("t");
      },
      /padded address/,
    ],
    [
      "a row with no statement",
      (p) => {
        (p.rows[0] as Page["rows"][0]).selection.revision = 0n;
      },
      /no statement/,
    ],
    [
      "a row admitted after the origin",
      (p) => {
        (p.rows[0] as Page["rows"][0]).selection.admission = 2n ** 60n;
      },
      /admitted after/,
    ],
    [
      "INVALID to a well-formed query",
      (p) => {
        p.q.status = 9;
      },
      /answered INVALID/,
    ],
    [
      "BASIS_STALE to a first page",
      (p) => {
        p.q.status = 11;
      },
      /BASIS_STALE to a cursor/,
    ],
  ];
  for (const [name, f, why, o] of cases)
    it(name, async () => {
      await refusedFor(lie(f), why, o);
    });

  it("a scan that went back to an earlier author", async () => {
    // A clean first page stops inside alice's list (Lens index 1); the lying second page points back at bob's.
    const first = present(await positionsAt(efs, at, { ...two, entries: 12 }));
    const back = lie((p) => {
      p.next.lensIndex = 0n;
      p.next.scope = scopeKey(pr(bob), P, S);
    });
    await refusedFor(back, /went back/, {
      ...two,
      entries: 3,
      cursor: first.next as PositionsCursor,
    });
  });

  it("a position repeated across two calls of one page", async () => {
    // Only the second call lies: its first row becomes the first call's first row.
    const e = lie(
      (p) => {
        const r = p.rows[0] as Page["rows"][0];
        r.role = role(1000);
        r.position = positionKey(P3, S, role(1000));
      },
      (data) => !data.includes("0".repeat(64 * 12)),
    );
    await refusedFor(
      e,
      /listed twice/,
      { lens: [big.address], rows: 500 },
      { purpose: P3, subject: S },
    );
  });

  it("a false end on the second call of a page", async () => {
    // The second call (its calldata carries a cursor) may read 2 of the last 4 entries; it says the listing ended.
    const e = lie(
      (p) => falseEnd(p, 1n),
      (data) => !data.includes("0".repeat(64 * 12)),
    );
    await refusedFor(
      e,
      /ended before reading every entry/,
      { lens: [big.address], rows: 500, entries: listCallEntries(1) + 2 },
      { purpose: P3, subject: S },
    );
  });

  it("a false end on a continuation page", async () => {
    const first = present(await positionsAt(efs, at, { ...two, entries: 12 }));
    await refusedFor(
      lie((p) => falseEnd(p, 2n)),
      /ended before reading every entry/,
      {
        ...two,
        entries: 3,
        cursor: first.next as PositionsCursor,
      },
    );
  });

  it("the lists' total changed between two calls of one page", async () => {
    const e = lie(
      (p) => {
        p.rawTotal = BigInt(p.rawTotal) + 1n;
      },
      (data) => !data.includes("0".repeat(64 * 12)),
    );
    await refusedFor(
      e,
      /total changed within one listing/,
      { lens: [big.address], rows: 500 },
      { purpose: P3, subject: S },
    );
  });

  it("two calls of one page that observed different bases", async () => {
    // Only the second call of a two-call page lies (its calldata carries a cursor).
    const e = lie(
      (p) => {
        p.q.observed.registryMutations = BigInt(p.q.observed.registryMutations as bigint) + 1n;
      },
      (data) => !data.includes("0".repeat(64 * 12)),
    );
    await refusedFor(
      e,
      /different bases/,
      { lens: [big.address], rows: 500 },
      { purpose: P3, subject: S },
    );
  });

  it("an index that can't vouch: a whole listing that ended empty is UNKNOWN, never 'nothing here'", async () => {
    const e = lie((p) => {
      p.rows = [];
      p.completeFromOrigin = false;
      p.listingCoverage = 2;
      p.selectedSoFar = 0n;
      p.next.selectedSoFar = 0n;
    });
    expect(await positionsAt(e, at, two)).toMatchObject({
      status: "UNKNOWN",
      reason: { code: "NOT_YET_DECIDABLE" },
    });
  });

  it("an index that can't vouch, with rows: PARTIAL INDEX_PARTIAL, rows kept", async () => {
    const e = lie((p) => {
      p.completeFromOrigin = false;
      p.listingCoverage = 2;
    });
    const p = present(await positionsAt(e, at, two));
    expect(p.coverage).toEqual({ state: "PARTIAL", why: "INDEX_PARTIAL" });
    expect(p.rows).toHaveLength(34);
  });

  it("a reader that can't decide (UNKNOWN) is UNKNOWN, never an empty listing", async () => {
    expect(
      await positionsAt(
        lie((p) => {
          p.q.status = 1;
        }),
        at,
        two,
      ),
    ).toMatchObject({
      status: "UNKNOWN",
      reason: { code: "NOT_YET_DECIDABLE" },
    });
  });
});

// ---- the index's coverage, asked on a listing that ended over several calls or pages

/** An endpoint whose every `coverage` reply is edited by `f` (state, from, through, phase), for the lists `when` takes. */
const coverageLie = (
  f: (c: [number, bigint, bigint, number]) => void,
  when?: (calldata: string) => boolean,
  inner?: FetchLike,
) =>
  lyingFetch(
    indexAbi,
    "coverage",
    (out) => {
      const c = [...out] as [number, bigint, bigint, number];
      f(c);
      return c;
    },
    when,
    inner,
  );
const withFetch = (fetch: FetchLike) => createEfs({ rpcs: [fixture.rpcUrl], deployment, fetch });

describe("positionsAt: the index vouches for a listing that ended over several calls (fixture)", () => {
  const atBig = { purpose: P3, subject: S };
  const several = { lens: [big.address], rows: 500 };

  it("a list the index holds PARTIAL: the ended listing is RESUMED, not COMPLETE", async () => {
    const p = present(
      await positionsAt(
        withFetch(
          coverageLie((c) => {
            c[0] = 2;
          }),
        ),
        atBig,
        several,
      ),
    );
    expect(p).toMatchObject({ finished: true, coverage: { state: "PARTIAL", why: "RESUMED" } });
    expect(p.rows).toHaveLength(listCallEntries(1) + 4);
  });

  it("COMPLETE, but not from admission 1, or not through the high water: RESUMED (the chain's own rule)", async () => {
    for (const f of [
      (c: [number, bigint, bigint, number]) => {
        c[1] = 2n;
      },
      (c: [number, bigint, bigint, number]) => {
        c[2] -= 1n;
      },
      (c: [number, bigint, bigint, number]) => {
        c[2] += 1n;
      },
    ])
      expect(
        present(await positionsAt(withFetch(coverageLie(f)), atBig, several)).coverage,
      ).toEqual({
        state: "PARTIAL",
        why: "RESUMED",
      });
  });

  it("a coverage the list reads at the same block contradict (UNKNOWN, or no state) is the endpoint's fault", async () => {
    for (const state of [0, 1, 4]) {
      const p = await positionsAt(
        withFetch(
          coverageLie((c) => {
            c[0] = state;
          }),
        ),
        atBig,
        several,
      );
      expect(p).toMatchObject({ status: "UNKNOWN", reason: { code: "RPC_ERROR" } });
      expect(p.status === "UNKNOWN" && p.reason.detail).toMatch(/contradict/);
    }
  });

  it("one author's list held PARTIAL is enough: a continued listing's last page is RESUMED", async () => {
    // Only alice's list, in a Lens of two, paged 7 rows at a time.
    const alices = scopeKey(pr(alice), P, S).slice(2).toLowerCase();
    const e = withFetch(
      coverageLie(
        (c) => {
          c[0] = 2;
        },
        (data) => data.toLowerCase().includes(alices),
      ),
    );
    const { pages } = await all(e, { lens: [bob.address, alice.address], rows: 7 });
    expect(pages.at(-1)).toMatchObject({
      finished: true,
      coverage: { state: "PARTIAL", why: "RESUMED" },
    });
  });

  it("an empty listing over several calls whose list the index holds PARTIAL: UNKNOWN, never 'nothing here'", async () => {
    const p = await positionsAt(
      withFetch(
        coverageLie((c) => {
          c[0] = 2;
        }),
      ),
      { purpose: P5, subject: S },
      { lens: [eve.address], rows: 1 },
    );
    expect(p).toMatchObject({ status: "UNKNOWN", reason: { code: "NOT_YET_DECIDABLE" } });
  });

  it("a one-call listing keeps the chain's own word and never asks the index", async () => {
    // The call's own completeFromOrigin is the same coverage, read by the chain in the same call: no second read, so a
    // coverage reply can neither raise an INDEX_PARTIAL listing to COMPLETE nor lower a COMPLETE one.
    const clean = present(await positionsAt(efs, at, { lens: [alice.address] }));
    expect(clean.coverage).toEqual({ state: "COMPLETE" });
    expect(clean.evidence.requests).toBe(1); // the one list call, nothing else
    const lowered = present(
      await positionsAt(
        withFetch(
          coverageLie((c) => {
            c[0] = 2;
          }),
        ),
        at,
        { lens: [alice.address] },
      ),
    );
    expect(lowered.coverage).toEqual({ state: "COMPLETE" });
    expect(lowered.evidence.requests).toBe(clean.evidence.requests);
    // The list call says the index can't vouch; every coverage reply says COMPLETE: the list call wins.
    const listSays = lyingFetch(lensReaderAbi, "list", (out) => {
      const p = structuredClone(out[0]) as Page;
      p.completeFromOrigin = false;
      p.listingCoverage = 2;
      return [p];
    });
    const raised = present(
      await positionsAt(
        withFetch(
          coverageLie(
            (c) => {
              c[0] = 3;
            },
            undefined,
            listSays,
          ),
        ),
        at,
        { lens: [alice.address] },
      ),
    );
    expect(raised.coverage).toEqual({ state: "PARTIAL", why: "INDEX_PARTIAL" });
    expect(raised.evidence.requests).toBe(clean.evidence.requests);
  });

  it("a listing asks the index once per Lens author, on its last page only", async () => {
    // Two calls, then one coverage read for the one author.
    const two = present(await positionsAt(efs, atBig, several));
    expect([two.counts.calls, two.evidence.requests]).toEqual([2, 3]);
    // Paged: the unfinished continued pages ask only the list; the last asks the index for both authors.
    const { pages } = await all(efs, { lens: [bob.address, alice.address], rows: 7 });
    for (const p of pages)
      if (p.status === "PRESENT")
        expect(p.evidence.requests).toBe(p.counts.calls + (p.finished ? 2 : 0));
  });
});
