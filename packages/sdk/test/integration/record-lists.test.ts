// SPDX-License-Identifier: MIT
// Record lists on the local fixture chain. The records are topic/1 path records: a Type whose first typed reference
// (slot 0) is its parent topic, so "the records of topic/1 whose slot 0 is P" are P's child topics, which topicChildren
// lists through the chain's own TopicLookupReader: the two reads must agree, row for row. Alice registers /P and three
// children, Bob two more and publishes one of Alice's path records again (the same bytes: one record, listed once at
// Alice's admission, two occurrences). Paged with a small page both ways, the cursor through JSON; the slot-1 list (a
// word's page); proven-empty lists; a list that grows mid-listing; and an endpoint that lies about each thing the
// reader checks. Every row is read back through the ledger's own reads, called directly.
// Accounts 760 and 761 of anvil's public development mnemonic (used by no other test file), funded here.
import { readFileSync } from "node:fs";
import { createPublicClient, decodeFunctionData, http } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { createWriter, memoryJournal } from "../../src/actions/index.ts";
import type { ActionData } from "../../src/actions/types.ts";
import { createEfs, type Efs } from "../../src/client.ts";
import { type Hex, lower } from "../../src/core/hex.ts";
import { fromJson, toJson } from "../../src/core/json.ts";
import { indexAbi, ledgerReadsAbi, ledgerViewsAbi } from "../../src/generated/abis.ts";
import {
  type RecordListCursor,
  type RecordListOpts,
  type RecordListPage,
  type RecordListRow,
  recordsOfType,
  recordsReferencing,
} from "../../src/records/index.ts";
import { topicChildren } from "../../src/tags/read.ts";
import { pathId, registerPathActions, topicTypesOf, wordPageId } from "../../src/tags/topics.ts";
import { lyingEfs, lyingFetch } from "./lying.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8"));
const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
const d = efs.deployment;
const acct = (i: number) =>
  mnemonicToAccount("test test test test test test test test test test test junk", {
    addressIndex: i,
  });
const alice = acct(760);
const bob = acct(761);
const t = topicTypesOf(d);
const stamp = Date.now().toString(36);
const P = `rlp${stamp}`;
const kids = [1, 2, 3, 4, 5, 6].map((i) => `rlc${i}${stamp}`);
const parent = lower(pathId(t, [P])) as Hex;
const kid = (i: number): Hex => lower(pathId(t, [P, kids[i - 1] as string]));
const byRef = { type: t.path, slot: 0, target: parent };

const chain = createPublicClient({ transport: http(fixture.rpcUrl) });
const PRESENT = 2;
async function header(id: Hex) {
  const [st, h] = await chain.readContract({
    address: d.readers.ledgerReads as `0x${string}`,
    abi: ledgerReadsAbi,
    functionName: "recordHeader",
    args: [d.ledger as `0x${string}`, id],
  });
  expect(Number(st)).toBe(PRESENT);
  return {
    typeId: lower(h.typeId),
    firstAdmission: BigInt(h.firstAdmission),
    occurrences: BigInt(h.occurrences),
  };
}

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
async function send(
  who: ReturnType<typeof acct>,
  regs: { actions: ActionData[]; bodies: Hex[] }[],
) {
  const actions: ActionData[] = [];
  const bodies: Hex[] = [];
  const seen = new Set<Hex>();
  // word pages first, then path records, each once
  for (const pass of [0, 1])
    for (const r of regs)
      r.actions.forEach((a, i) => {
        const isPage = lower(a.typeId) === t.word;
        if ((pass === 0) !== isPage || seen.has(a.bodyHashOrRecordId)) return;
        seen.add(a.bodyHashOrRecordId);
        actions.push(a);
        bodies.push(r.bodies[i] as Hex);
      });
  const w = await createWriter(efs, {
    authorizer: { kind: "local", profile: "direct", account: who },
    journal: memoryJournal(),
  });
  const p = await w.planActions({ actions, bodies, effects: [] });
  if (p.status !== "PLANNED") throw new Error(`plan: ${p.status} ${toJson(p).slice(0, 300)}`);
  const r = await w.run(p.plan);
  if (r.reconcile?.outcome !== "COMMITTED") throw new Error(`run: ${toJson(r).slice(0, 300)}`);
}
const child = (i: number) => registerPathActions(t, [P, kids[i - 1] as string]);

const present = (p: RecordListPage) => {
  if (p.status !== "PRESENT") throw new Error(`not PRESENT: ${toJson(p).slice(0, 500)}`);
  return p;
};
type Read = (o: RecordListOpts) => Promise<RecordListPage>;
/** Every row of a listing, page by page, the cursor through JSON. */
async function all(read: Read, o: RecordListOpts) {
  const rows: RecordListRow[] = [];
  const pages: Extract<RecordListPage, { status: "PRESENT" }>[] = [];
  let cursor: RecordListCursor | undefined;
  for (let i = 0; i < 400; i++) {
    const p = present(await read({ ...o, ...(cursor ? { cursor } : {}) }));
    pages.push(p);
    rows.push(...p.rows);
    if (p.finished) {
      expect(p.next).toBeUndefined();
      return { rows, pages };
    }
    cursor = fromJson(toJson(p.next)) as RecordListCursor;
  }
  throw new Error("the listing never finished");
}
const refs = (e: Efs) => (o: RecordListOpts) => recordsReferencing(e, byRef, o);

beforeAll(async () => {
  for (const a of [alice, bob]) await rpc("anvil_setBalance", [a.address, "0x56bc75e2d63100000"]);
  await send(alice, [child(1), child(2), child(3)]);
  // Bob: two children of his own, and Alice's first child's path record again (the same bytes).
  await send(bob, [
    child(4),
    child(5),
    registerPathActions(t, [P, kids[0] as string], { pages: [], paths: [2] }),
  ]);
}, 300_000);

describe("recordsReferencing: the reference list (fixture)", () => {
  it("lists every child record of P by every author, newest first, paged by 2, each read back", async () => {
    const { rows, pages } = await all(refs(efs), { limit: 2 });
    expect(pages.map((p) => p.rows.length)).toEqual([2, 2, 1]);
    expect(rows.map((r) => r.record)).toEqual([kid(5), kid(4), kid(3), kid(2), kid(1)]);
    for (const p of pages) {
      expect(p.coverage).toBe("complete");
      expect(p.count).toBe(5);
      expect(p.changed).toBe(false);
      expect(p.list).toEqual({ kind: "reference", ...byRef });
    }
    for (const r of rows) {
      const h = await header(r.record);
      expect(h.typeId).toBe(t.path);
      expect(h.firstAdmission).toBe(r.admission);
      expect(r.occurrences).toBe(h.occurrences);
    }
    // Bob's second publication of Alice's bytes: one record, at Alice's admission, published twice.
    expect(rows.filter((r) => r.record === kid(1))).toHaveLength(1);
    expect((rows.find((r) => r.record === kid(1)) as RecordListRow).occurrences).toBe(2n);
    expect((rows.find((r) => r.record === kid(5)) as RecordListRow).occurrences).toBe(1n);
  });

  it("oldest first gives the same rows in admission order", async () => {
    const newest = await all(refs(efs), { limit: 2 });
    const oldest = await all(refs(efs), { limit: 3, order: "oldest" });
    expect(oldest.pages.map((p) => p.rows.length)).toEqual([3, 2]);
    expect(oldest.rows).toEqual([...newest.rows].reverse());
    const adm = oldest.rows.map((r) => r.admission);
    expect([...adm].sort((a, b) => (a < b ? -1 : 1))).toEqual(adm);
  });

  it("agrees with topicChildren (the chain's TopicLookupReader over the same list), row for row", async () => {
    const c = await topicChildren(efs, { kind: "topic", id: parent });
    if (c.status !== "PRESENT") throw new Error(c.status);
    const mine = present(await recordsReferencing(efs, byRef));
    expect(mine.finished).toBe(true);
    expect(mine.rows.map((r) => [r.record, r.admission])).toEqual(
      c.rows.map((r) => [r.topic, r.registeredAt]),
    );
  });

  it("slot 1 is the other reference: the path records whose last word is this word", async () => {
    const p = present(
      await recordsReferencing(efs, {
        type: t.path,
        slot: 1,
        target: wordPageId(t, kids[2] as string),
      }),
    );
    expect(p.rows.map((r) => r.record)).toEqual([kid(3)]);
    expect(p.finished).toBe(true);
  });

  it("an empty list the index vouches for is ABSENT_PROVEN, for a reference and for a Type", async () => {
    const nobody = `0x${"5e".repeat(32)}` as Hex;
    const a = await recordsReferencing(efs, { ...byRef, target: nobody });
    expect(a.status).toBe("ABSENT_PROVEN");
    expect(a.list).toEqual({ kind: "reference", ...byRef, target: nobody });
    // A slot past the Type's references: nothing can be there.
    expect((await recordsReferencing(efs, { ...byRef, slot: 7 })).status).toBe("ABSENT_PROVEN");
    expect((await recordsOfType(efs, nobody)).status).toBe("ABSENT_PROVEN");
  });

  it("a listing is fixed at its first page: a record added later is not mixed in, and `changed` says so", async () => {
    const first = present(await recordsReferencing(efs, byRef, { limit: 2 }));
    expect(first.changed).toBe(false);
    await send(alice, [child(6)]);
    let p = first;
    const rows = [...first.rows];
    while (!p.finished) {
      p = present(
        await recordsReferencing(efs, byRef, { limit: 2, cursor: p.next as RecordListCursor }),
      );
      expect(p.changed).toBe(true);
      expect(p.count).toBe(5);
      rows.push(...p.rows);
    }
    expect(rows.map((r) => r.record)).not.toContain(kid(6));
    expect(rows).toHaveLength(5);
    const again = present(await recordsReferencing(efs, byRef, { limit: 1 }));
    expect(again.rows.map((r) => r.record)).toEqual([kid(6)]);
    expect(again.count).toBe(6);
  });

  it("a cursor of another listing or order is MISUSE", async () => {
    const p = present(await recordsReferencing(efs, byRef, { limit: 1 }));
    await expect(
      recordsOfType(efs, t.path, { cursor: p.next as RecordListCursor }),
    ).rejects.toThrow(/another listing/);
    await expect(
      recordsReferencing(efs, byRef, { cursor: p.next as RecordListCursor, order: "oldest" }),
    ).rejects.toThrow(/its own order/);
  });
});

describe("recordsOfType: the unique-by-type list (fixture)", () => {
  it("lists every topic/1 record once, newest first; this file's are the newest", async () => {
    const top = present(await recordsOfType(efs, t.path, { limit: 3 }));
    expect(top.rows.map((r) => r.record)).toEqual([kid(6), kid(5), kid(4)]);
    const { rows, pages } = await all((o) => recordsOfType(efs, t.path, o), { limit: 64 });
    expect(rows).toHaveLength(pages[0]?.count as number);
    expect(new Set(rows.map((r) => r.record)).size).toBe(rows.length);
    expect(rows.filter((r) => r.record === kid(1))).toHaveLength(1);
    for (const r of rows.slice(0, 6))
      expect((await header(r.record)).firstAdmission).toBe(r.admission);
    const words = present(await recordsOfType(efs, t.word, { limit: 1 }));
    expect(words.list).toEqual({ kind: "type", type: t.word });
    expect((await header(words.rows[0]?.record as Hex)).typeId).toBe(t.word);
  });
});

// ---- lies: one function's reply edited, every other output kept, so each fails on the state, not on decoding

const lie = (
  fn: string,
  abi: readonly unknown[],
  edit: (o: unknown[]) => unknown[],
  when?: (c: string) => boolean,
) => lyingEfs(fixture.rpcUrl, deployment, abi, fn, edit, when);
const unknownWith = (p: RecordListPage, code: string, detail: RegExp) => {
  expect(p.status).toBe("UNKNOWN");
  if (p.status !== "UNKNOWN") return;
  expect(p.reason.code).toBe(code);
  expect(p.reason.detail ?? "").toMatch(detail);
};

describe("recordsReferencing: what the index says about its coverage", () => {
  it("PARTIAL: the rows are real records, marked partial; an empty list is UNKNOWN, never ABSENT_PROVEN", async () => {
    const partial = lie("postingHeadOf", indexAbi, (o) => [2, ...o.slice(1)]);
    // The slices say what the head says (a slice that disagrees is a fault, below).
    const e = createEfs({
      rpcs: [fixture.rpcUrl],
      deployment,
      fetch: lyingFetch(
        indexAbi,
        "postingSliceOf",
        (o) => [2, ...o.slice(1)],
        undefined,
        lyingFetch(indexAbi, "postingHeadOf", (o) => [2, ...o.slice(1)]),
      ),
    });
    const p = present(await recordsReferencing(e, byRef));
    expect(p.coverage).toBe("partial");
    expect(p.rows.length).toBe(p.count);
    expect(p.rows.map((r) => r.record)).toContain(kid(1));
    unknownWith(
      await recordsReferencing(partial, { ...byRef, target: `0x${"5e".repeat(32)}` }),
      "NOT_YET_DECIDABLE",
      /does not vouch/,
    );
  });

  it("UNKNOWN coverage (a list the index does not keep) is UNKNOWN, not empty", async () => {
    unknownWith(
      await recordsReferencing(
        lie("postingHeadOf", indexAbi, (o) => [1, ...o.slice(1)]),
        byRef,
      ),
      "UNSUPPORTED_PROFILE",
      /does not keep/,
    );
  });

  it("a slice whose coverage is not the head's is the endpoint's fault", async () => {
    unknownWith(
      await recordsReferencing(
        lie("postingSliceOf", indexAbi, (o) => [2, ...o.slice(1)]),
        byRef,
      ),
      "RPC_ERROR",
      /coverage other than the head's/,
    );
  });
});

describe("recordsReferencing: an endpoint that lies about the entries", () => {
  it("a dropped entry (a short slice)", async () => {
    unknownWith(
      await recordsReferencing(
        lie("postingSliceOf", indexAbi, (o) => [o[0], (o[1] as bigint[]).slice(1), o[2]]),
        byRef,
        { limit: 2 },
      ),
      "RPC_ERROR",
      /length/,
    );
  });
  it("entries out of order", async () => {
    unknownWith(
      await recordsReferencing(
        lie("postingSliceOf", indexAbi, (o) => [o[0], [...(o[1] as bigint[])].reverse(), o[2]]),
        byRef,
        { limit: 2 },
      ),
      "RPC_ERROR",
      /out of order/,
    );
  });
  it("a newest entry that is not the head's", async () => {
    unknownWith(
      await recordsReferencing(
        lie("postingHeadOf", indexAbi, (o) => [o[0], o[1], o[2], (o[3] as bigint) + 1n, o[4]]),
        byRef,
      ),
      "RPC_ERROR",
      /newest entry/,
    );
  });
  it("a list shorter than at its origin", async () => {
    const first = present(await recordsReferencing(efs, byRef, { limit: 2 }));
    unknownWith(
      await recordsReferencing(
        lie("postingHeadOf", indexAbi, (o) => [o[0], 4n, o[2], o[3], o[4]]),
        byRef,
        { limit: 2, cursor: first.next as RecordListCursor },
      ),
      "RPC_ERROR",
      /shorter than at its origin/,
    );
  });
  it("a continuation that serves an earlier page's entries again", async () => {
    const first = present(await recordsReferencing(efs, byRef, { limit: 2 }));
    const seen = first.rows.map((r) => r.admission).reverse();
    unknownWith(
      await recordsReferencing(
        lie("postingSliceOf", indexAbi, (o) => [o[0], seen, o[2]]),
        byRef,
        { limit: 2, cursor: first.next as RecordListCursor },
      ),
      "RPC_ERROR",
      /earlier page/,
    );
  });
  it("an entry whose admission row names another record", async () => {
    unknownWith(
      await recordsReferencing(
        lie("admission", ledgerReadsAbi, (o) => [o[0], { ...(o[1] as object), a: kid(3) }]),
        byRef,
        { limit: 1 },
      ),
      "RPC_ERROR",
      /first admitted elsewhere/,
    );
  });
  it("an entry whose admission row is not a publication", async () => {
    unknownWith(
      await recordsReferencing(
        lie("admission", ledgerReadsAbi, (o) => [o[0], { ...(o[1] as object), kind: 2 }]),
        byRef,
        { limit: 1 },
      ),
      "RPC_ERROR",
      /not a record's first publication/,
    );
  });
  it("a record of another Type", async () => {
    unknownWith(
      await recordsReferencing(
        lie("records", ledgerViewsAbi, (o) => [
          o[0],
          (o[1] as { typeId: Hex }[]).map((h) => ({ ...h, typeId: t.word })),
          o[2],
        ]),
        byRef,
      ),
      "RPC_ERROR",
      /another Type/,
    );
  });
  it("a record the endpoint calls absent", async () => {
    unknownWith(
      await recordsReferencing(
        lie("records", ledgerViewsAbi, (o) => [(o[0] as number[]).map(() => 3), o[1], o[2]]),
        byRef,
      ),
      "RPC_ERROR",
      /calls absent/,
    );
  });
  it("a record whose reference is another record", async () => {
    unknownWith(
      await recordsReferencing(
        lie(
          "bodyWords",
          ledgerReadsAbi,
          (o) => [o[0], [kid(2)]],
          (c) => {
            const { args } = decodeFunctionData({ abi: ledgerReadsAbi, data: c as Hex });
            return args[1] === kid(4);
          },
        ),
        byRef,
      ),
      "RPC_ERROR",
      /reference is another record/,
    );
  });
});
