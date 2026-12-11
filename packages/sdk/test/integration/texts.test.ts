// SPDX-License-Identifier: MIT
// Texts tagged at a topic on a real chain: a first post registers the thread's words and lands in one publication and
// reads back; a later post at the same thread; another author's same text is the same record, tagged twice (both rows
// show); your own repeat is refused before signing (ALREADY_TAGGED); a stranger's text shows in Everyone through the
// public tier; newest first; the round trips per page; and two endpoint lies (a short author list, a forged body) that
// never hide a row or show a partial page as complete. The words and texts carry a suffix unique to the run (the
// integration files share one chain). Accounts: anvil's public development mnemonic, indexes 795, 796 and 797 (used
// by no other test file), funded here.
import { readFileSync } from "node:fs";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { createWriter, memoryJournal } from "../../src/actions/index.ts";
import { sequenceEffect } from "../../src/actions/sequence.ts";
import type { FetchLike } from "../../src/chain/rpc.ts";
import { createEfs } from "../../src/client.ts";
import type { Hex, PrincipalId } from "../../src/core/hex.ts";
import { ledgerReadsAbi, topicLookupReaderAbi } from "../../src/generated/abis.ts";
import {
  pathId,
  planTag,
  planTextTag,
  type TextsPage,
  type TopicCursor,
  textRecordId,
  textsAt,
  topicItems,
  topicTypesOf,
} from "../../src/tags/index.ts";
import { lyingEfs } from "./lying.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8")) as unknown;
const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
const MNEMONIC = "test test test test test test test test test test test junk";
const ann = mnemonicToAccount(MNEMONIC, { addressIndex: 795 });
const ben = mnemonicToAccount(MNEMONIC, { addressIndex: 796 });
const sam = mnemonicToAccount(MNEMONIC, { addressIndex: 797 });
const T = topicTypesOf(efs.deployment);
const journal = memoryJournal();
const writerFor = (account: typeof ann) =>
  createWriter(efs, { authorizer: { kind: "local", profile: "direct", account }, journal });
let wa: Awaited<ReturnType<typeof writerFor>>;
let wb: Awaited<ReturnType<typeof writerFor>>;
let ws: Awaited<ReturnType<typeof writerFor>>;
let A: PrincipalId;
let B: PrincipalId;
let S: PrincipalId;

const RUN = Math.random().toString(36).slice(2, 10);
const THREAD = [`texts${RUN}`, "talk", "poll"];
const FIRST = `First post (${RUN}): the paper theme reads best on a phone.`;
const SECOND = `Second post (${RUN}), by the same author.`;
const STRANGER = `A stranger's post (${RUN}).`;

const rpc = async (method: string, params: unknown[]) => {
  const r = await fetch(fixture.rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return ((await r.json()) as { result: unknown }).result;
};
/** Gas the account's transactions used in the blocks after `from`. */
const gasSince = async (from: number, who: string) => {
  const to = Number(await rpc("eth_blockNumber", []));
  let gas = 0n;
  for (let n = from + 1; n <= to; n++) {
    const b = (await rpc("eth_getBlockByNumber", [`0x${n.toString(16)}`, true])) as {
      transactions: { from: string; hash: string }[];
    };
    for (const tx of b.transactions)
      if (tx.from.toLowerCase() === who.toLowerCase()) {
        const r = (await rpc("eth_getTransactionReceipt", [tx.hash])) as { gasUsed: string };
        gas += BigInt(r.gasUsed);
      }
  }
  return gas;
};
type Planned = Extract<Awaited<ReturnType<typeof planTextTag>>, { status: "PLANNED" }>;
const post = async (writer: typeof wa, account: typeof ann, text: string) => {
  const p = await planTextTag(efs, writer, { topic: THREAD, text });
  if (p.status !== "PLANNED") throw new Error(`not planned: ${p.status}`);
  const start = Number(await rpc("eth_blockNumber", []));
  expect((await writer.runSequence(p.parts)).state).toBe("COMPLETE");
  return { plan: p as Planned, used: await gasSince(start, account.address) };
};
const present = (p: TextsPage) => {
  if (p.status !== "PRESENT") throw new Error(`${p.status}: ${p.reason.detail}`);
  return p;
};

beforeAll(async () => {
  for (const a of [ann, ben, sam])
    await rpc("anvil_setBalance", [a.address, "0x56bc75e2d63100000"]);
  wa = await writerFor(ann);
  wb = await writerFor(ben);
  ws = await writerFor(sam);
  A = wa.principal;
  B = wb.principal;
  S = ws.principal;
});

describe("texts at a topic (fixture)", () => {
  const topic = () => pathId(T, THREAD);
  const first = () => textRecordId(T, FIRST);

  it("a first post registers the thread, publishes the text and tags it in one publication, and reads back", async () => {
    const { plan, used } = await post(wa, ann, FIRST);
    expect(plan.review).toMatchObject({
      kind: "efs.textTagReview",
      author: A,
      text: FIRST,
      record: first(),
      publishes: true,
      records: 6, // three word pages, two path records, the text
      parts: 1,
    });
    expect(plan.review.newTopics.map((x) => x.words)).toEqual([
      THREAD.slice(0, 1),
      THREAD.slice(0, 2),
      THREAD,
    ]);
    // The save's effect is a tag, naming the topic and the record.
    expect(sequenceEffect(plan.parts)).toEqual({
      kind: "tags.tag",
      topic: topic(),
      number: 0,
      targets: [first()],
    });
    // Re-splittable only between units: the registration run, then the text with its tag (never apart).
    expect(plan.parts[0]?.units?.map((u) => [u.actions, u.effect.code])).toEqual([
      [5, "tags.register"],
      [2, "tags.tag"],
    ]);
    console.info("first post (new words): planned", plan.review.gas.perPart, "used", `${used}`);
    const page = present(await textsAt(efs, THREAD, { lens: { principals: [A] } }));
    expect(page).toMatchObject({ coverage: "COMPLETE", other: 0 });
    expect(page.next).toBeUndefined();
    expect(page.rows).toEqual([{ id: first(), author: A, entry: expect.any(BigInt), text: FIRST }]);
  });

  it("a later post at the same thread registers nothing; the page is newest first", async () => {
    const { plan, used } = await post(wa, ann, SECOND);
    expect(plan.review).toMatchObject({ publishes: true, records: 1, parts: 1, newTopics: [] });
    console.info("later post (same thread): planned", plan.review.gas.perPart, "used", `${used}`);
    const page = present(await textsAt(efs, THREAD, { lens: { principals: [A] } }));
    expect(page.rows.map((r) => r.text)).toEqual([SECOND, FIRST]);
    expect((page.rows[0] as { entry: bigint }).entry).toBeGreaterThan(
      (page.rows[1] as { entry: bigint }).entry,
    );
    // The topic given by its id plans the same tag (its words are read back: nothing to register).
    const byId = await planTextTag(efs, wa, {
      topic: { kind: "topic", id: topic() },
      text: `By id (${RUN}).`,
    });
    expect(byId).toMatchObject({ status: "PLANNED", review: { newTopics: [], records: 1 } });
    expect(
      await planTextTag(efs, wa, {
        topic: { kind: "topic", id: `0x${"5a".repeat(32)}` },
        text: "x",
      }),
    ).toMatchObject({ status: "REFUSED", code: "TOPIC_ABSENT" });
  });

  it("your own text again is refused before signing (ALREADY_TAGGED)", async () => {
    expect(await planTextTag(efs, wa, { topic: THREAD, text: FIRST })).toMatchObject({
      kind: "efs.textTagPlan",
      status: "REFUSED",
      code: "ALREADY_TAGGED",
      bytes: new TextEncoder().encode(FIRST).length,
      max: 255,
    });
  });

  it("a yes you already state with another number is ALREADY_TAGGED too (never a number change)", async () => {
    const id = textRecordId(T, SECOND);
    const r = await planTag(efs, wb, {
      topic: THREAD,
      targets: [{ kind: "record", id }],
      number: 7,
    });
    if (r.status !== "PLANNED") throw new Error(r.status);
    expect((await wb.runSequence(r.parts)).state).toBe("COMPLETE");
    expect(await planTextTag(efs, wb, { topic: THREAD, text: SECOND })).toMatchObject({
      status: "REFUSED",
      code: "ALREADY_TAGGED",
    });
  });

  it("another author's same text is the same record, tagged twice: both rows show", async () => {
    const { plan } = await post(wb, ben, FIRST);
    expect(plan.review).toMatchObject({ record: first(), publishes: false, records: 0 });
    const page = present(await textsAt(efs, THREAD, { lens: { principals: [A] } }));
    const rows = page.rows.filter((r) => r.id === first());
    expect(rows.map((r) => [r.author, r.text])).toEqual([
      [B, FIRST],
      [A, FIRST],
    ]);
    // The listing has one thing for it (one record, one position): its two tags are its authors.
    const items = await topicItems(efs, THREAD, { lens: { principals: [A] } });
    expect(
      items.status === "PRESENT" && items.rows.filter((r) => r.thing === first()),
    ).toMatchObject([{ yes: 2n }]);
  });

  it("Everyone shows a stranger's text through the public tier; Mine shows only the Lens's", async () => {
    await post(ws, sam, STRANGER);
    const id = textRecordId(T, STRANGER);
    const everyone = present(await textsAt(efs, THREAD, { lens: { principals: [A] } }));
    expect(everyone.rows[0]).toEqual({ id, author: S, entry: expect.any(BigInt), text: STRANGER });
    const items = await topicItems(efs, THREAD, { lens: { principals: [A] } });
    expect(items.status === "PRESENT" && items.rows.find((r) => r.thing === id)?.decider).toEqual({
      kind: "public",
    });
    const mine = present(await textsAt(efs, THREAD, { view: "mine", lens: { principals: [A] } }));
    expect(mine.rows.some((r) => r.author !== A)).toBe(false);
    expect(mine.rows.map((r) => r.text)).toEqual([SECOND, FIRST]);
  });

  it("a thing that isn't a text is skipped and counted in other", async () => {
    const r = await planTag(efs, wa, {
      topic: THREAD,
      targets: [{ kind: "address", address: sam.address }],
    });
    if (r.status !== "PLANNED") throw new Error(r.status);
    expect((await wa.runSequence(r.parts)).state).toBe("COMPLETE");
    const page = present(await textsAt(efs, THREAD, { lens: { principals: [A] } }));
    expect(page.other).toBe(1);
    // the stranger's, the first (by B, then A) and the second (by B, then A): no row for the address
    expect(page.rows.length).toBe(5);
  });

  it("a page is three round trips: the block pin, the list call and one batch of bodies and authors", async () => {
    const n = { requests: 0 };
    const fetchCounted: FetchLike = async (url, init) => {
      n.requests += 1;
      return (globalThis.fetch as unknown as FetchLike)(url, init);
    };
    const counted = createEfs({ rpcs: [fixture.rpcUrl], deployment, fetch: fetchCounted });
    present(await textsAt(counted, THREAD, { lens: { principals: [A] } })); // cold: the deployment's checks
    const before = n.requests;
    const page = present(await textsAt(counted, THREAD, { lens: { principals: [A] } }));
    console.info(
      "textsAt requests per page (warm):",
      n.requests - before,
      "rows",
      page.rows.length,
    );
    expect(n.requests - before).toBe(3);
    // Paged one thing at a time, the rows come back whole and in order (a page that met only repeats is empty, with
    // a cursor).
    const rows: string[] = [];
    let next: TopicCursor | undefined;
    for (let i = 0; i < 10; i++) {
      const p = present(
        await textsAt(counted, THREAD, {
          lens: { principals: [A] },
          limit: 1,
          ...(next ? { cursor: next } : {}),
        }),
      );
      expect(p.coverage).toBe("PARTIAL");
      rows.push(...p.rows.map((r) => `${r.author}:${r.text}`));
      if (!p.next) break;
      next = p.next;
    }
    expect(rows).toEqual(page.rows.map((r) => `${r.author}:${r.text}`));
  });

  it("lies: an author list cut short is PARTIAL (never COMPLETE); a forged body is an unreadable row, never dropped", async () => {
    const short = lyingEfs(fixture.rpcUrl, deployment, topicLookupReaderAbi, "byName", (o) => {
      const [info, rows] = o as [Record<string, unknown>, unknown[]];
      return [{ ...info, scanStatus: 2 }, rows];
    });
    const p = present(await textsAt(short, THREAD, { lens: { principals: [A] } }));
    expect(p.coverage).toBe("PARTIAL");
    expect(p.rows.length).toBe(5);
    const forged = lyingEfs(fixture.rpcUrl, deployment, ledgerReadsAbi, "record", (o) => {
      const [st, h, body, b] = o as [number, unknown, Hex, unknown];
      return [st, h, body === "0x" ? body : (`${body.slice(0, -2)}00` as Hex), b];
    });
    const f = present(await textsAt(forged, THREAD, { lens: { principals: [A] } }));
    expect(f.rows.length).toBe(5);
    expect(f.rows.every((r) => r.text === undefined)).toBe(true);
    expect(f.rows[0]?.unreadable).toEqual({ code: "DIGEST_MISMATCH" });
  });
});
