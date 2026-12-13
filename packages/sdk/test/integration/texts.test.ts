// SPDX-License-Identifier: MIT
// Texts tagged at a topic on a real chain: a first post registers the thread's words and lands in one publication and
// reads back; a later post at the same thread; another author's same text is the same record, tagged twice (both rows
// show); your own repeat is refused before signing (ALREADY_TAGGED); a stranger's text shows in Everyone through the
// public tier; newest first; the round trips per page; and two endpoint lies (a short author list, a forged body) that
// never hide a row or show a partial page as complete. The words and texts carry a suffix unique to the run (the
// integration files share one chain). Accounts: anvil's public development mnemonic, indexes 795, 796 and 797 (used
// by no other test file), funded here.
import { readFileSync } from "node:fs";
import { decodeFunctionResult, encodeFunctionData } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { ACTION, createWriter, memoryJournal } from "../../src/actions/index.ts";
import { resplit, sequenceEffect } from "../../src/actions/sequence.ts";
import type { FetchLike } from "../../src/chain/rpc.ts";
import { createEfs, EVERYONE } from "../../src/client.ts";
import type { Hex, PrincipalId } from "../../src/core/hex.ts";
import { EMPTY_BASIS } from "../../src/files/bytes.ts";
import { ledgerReadsAbi, topicLookupReaderAbi } from "../../src/generated/abis.ts";
import { PURPOSES } from "../../src/generated/constants.ts";
import { positionKey } from "../../src/protocol/keys.ts";
import {
  displayName,
  pathId,
  planDeny,
  planTag,
  planTextTag,
  ROOT_PLACE,
  subFolders,
  type TextsPage,
  type TopicCursor,
  textAuthorsAt,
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
// Every word carries the run's suffix: the shared chain may hold "talk" or "poll" already (real poll threads do).
const THREAD = [`texts${RUN}`, `talk${RUN}`, `poll${RUN}`];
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
/** Gas the account's transactions used in the blocks after `from`, and their calldata's zero and non-zero bytes. */
const gasSince = async (from: number, who: string) => {
  const to = Number(await rpc("eth_blockNumber", []));
  let gas = 0n;
  let zero = 0;
  let nonzero = 0;
  for (let n = from + 1; n <= to; n++) {
    const b = (await rpc("eth_getBlockByNumber", [`0x${n.toString(16)}`, true])) as {
      transactions: { from: string; hash: string; input: string }[];
    };
    for (const tx of b.transactions)
      if (tx.from.toLowerCase() === who.toLowerCase()) {
        const r = (await rpc("eth_getTransactionReceipt", [tx.hash])) as { gasUsed: string };
        gas += BigInt(r.gasUsed);
        for (let i = 2; i < tx.input.length; i += 2)
          if (tx.input.slice(i, i + 2) === "00") zero++;
          else nonzero++;
      }
  }
  return { gas, zero, nonzero };
};
/**
 * Plan against receipt, execution only: the plan's figure less 21,000 and its calldata at 16 a byte (how it prices
 * calldata), against gasUsed less 21,000 and the real calldata (4 a zero byte, 16 a non-zero one).
 */
const compare = (
  what: string,
  planned: number,
  used: { gas: bigint; zero: number; nonzero: number },
) => {
  const bytes = used.zero + used.nonzero;
  const plannedExec = planned - 21_000 - 16 * bytes;
  const usedExec = Number(used.gas) - 21_000 - 4 * used.zero - 16 * used.nonzero;
  console.info(
    what,
    JSON.stringify({
      planned,
      gasUsed: Number(used.gas),
      calldata: { bytes, zero: used.zero, nonzero: used.nonzero },
      plannedExec,
      usedExec,
      undercount: usedExec - plannedExec,
      undercountPct: (((usedExec - plannedExec) / usedExec) * 100).toFixed(2),
    }),
  );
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
type Present = Extract<TextsPage, { status: "PRESENT" }>;
/**
 * Every page of a textsAt listing (a Lens ending with EVERYONE reads two tiers): the PRESENT pages, read on through
 * `next` and through an everyone-tier page that found nothing (UNKNOWN UNFINISHED, its `next`).
 */
const walk = async (e: typeof efs, o: Omit<Parameters<typeof textsAt>[2], "cursor">) => {
  const pages: Present[] = [];
  let p = await textsAt(e, THREAD, o);
  for (let i = 0; i < 60; i++) {
    let next: TopicCursor | undefined;
    if (p.status === "PRESENT") {
      pages.push(p);
      next = p.next;
    } else if (p.reason.code === "UNFINISHED")
      next = (p.reason as unknown as { next: TopicCursor }).next;
    else throw new Error(`${p.status}: ${p.reason.detail}`);
    if (!next) break;
    p = await textsAt(e, THREAD, { ...o, cursor: next });
  }
  return { pages, rows: pages.flatMap((x) => x.rows) };
};
const withEveryone = (...ps: PrincipalId[]) => ({ principals: [...ps, EVERYONE] as const });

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
  it("lists a zero tag and a comment by ID from root only through their authors", async () => {
    const words = [`zero${RUN}`, `notes${RUN}`];
    const id = pathId(T, words);
    const parent = pathId(T, words.slice(0, 1));
    const input = { topic: words, targets: [{ kind: "address" as const, address: sam.address }] };
    const tag = await planTag(efs, wa, input);
    if (tag.status !== "PLANNED") throw new Error(tag.status);
    expect((await wa.runSequence(tag.parts)).state).toBe("COMPLETE");
    const visible = async (principals: PrincipalId[]) => {
      for (const [i, word] of words.entries()) {
        const page = await subFolders(efs, words.slice(0, i), { lens: { principals } });
        if (page.status !== "PRESENT") throw new Error(page.status);
        expect(page.rows.some((x) => x.word === word && x.group === "marked")).toBe(
          principals.includes(A) || principals.includes(B),
        );
      }
    };
    await visible([A]);
    await visible([B, A]);
    await visible([S]);
    const marks = [
      { parent: { id: ROOT_PLACE }, child: { id: parent }, after: 0 },
      { parent: { id: parent }, child: { id }, after: 0 },
    ];
    expect(tag.review).toMatchObject({ marks, statements: [{ number: 0 }] });
    expect(
      await topicItems(efs, [words[0] as string], { lens: { principals: [A] } }),
    ).toMatchObject({
      status: "PRESENT",
      rows: [],
    });
    const text = `By id ${RUN}`;
    const comment = await planTextTag(efs, wb, { topic: { kind: "topic", id }, text });
    if (comment.status !== "PLANNED") throw new Error(comment.status);
    expect(comment.review).toMatchObject({ marks, hiddenAbove: [], unguarded: [], newTopics: [] });
    expect((await wb.runSequence(comment.parts)).state).toBe("COMPLETE");
    await visible([B]);
    await visible([S]);
    expect(await textsAt(efs, words, { lens: { principals: [B, A] } })).toMatchObject({
      status: "PRESENT",
      rows: [{ text }],
    });
    expect(await textsAt(efs, words, { lens: { principals: [S] } })).toMatchObject({
      status: "PRESENT",
      rows: [],
    });
  });

  it("prices a typed post, with the new label after the indivisible text and TAG", async () => {
    const topic = [`Typed${RUN}`, `reply${RUN}`];
    const text = `Post with label ${RUN}`;
    const p = await planTextTag(efs, wa, { topic, text });
    if (p.status !== "PLANNED" || !p.parts[0]) throw new Error(p.status);
    expect(p.review.prompts).toEqual({ sequential: 1, atomicBatch: 1 });
    const part = p.parts[0];
    expect(part.effects.map((e) => e.code)).toEqual([
      "folders.mark",
      "folders.mark",
      "tags.tag",
      "tags.typed",
    ]);
    expect(part.actions.slice(-4)).toMatchObject([
      { typeId: T.text },
      { purpose: PURPOSES.tag, target: textRecordId(T, text) },
      { typeId: T.text },
      { purpose: PURPOSES.property, target: textRecordId(T, topic[0] as string) },
    ]);
    expect(resplit(part, 3)).toBeNull();
    const start = Number(await rpc("eth_blockNumber", []));
    expect((await wa.runSequence(p.parts)).state).toBe("COMPLETE");
    const used = await gasSince(start, ann.address);
    expect(used.gas).toBeGreaterThan(0n);
    expect(Number(used.gas)).toBeLessThanOrEqual(p.review.gas.perPart[0] as number);
    compare("typed post plus marks:", p.review.gas.perPart[0] as number, used);
  });

  it("keeps a derived comment path discoverable without saving typed labels", async () => {
    // Derived thread of view.poll.json at /humanode.
    const topic = ["humanode", "talk", "view"];
    const p = await planTextTag(efs, wa, { topic, text: `Vote ${RUN}` }, { keepTyped: false });
    if (p.status !== "PLANNED") throw new Error(p.status);
    expect(p.review.typedLabels).toEqual([]);
    expect(p.review.marks).toHaveLength(3);
    expect((await wa.runSequence(p.parts)).state).toBe("COMPLETE");
    expect(await textsAt(efs, topic, { lens: { principals: [A] } })).toMatchObject({
      status: "PRESENT",
      rows: [{ text: `Vote ${RUN}` }],
    });
  });

  it("posting by ID never replaces a typed label with the recovered word", async () => {
    const typed = `Title❤${RUN}`;
    const original = await planTextTag(efs, wa, { topic: [typed], text: `Original ${RUN}` });
    if (original.status !== "PLANNED") throw new Error(original.status);
    expect((await wa.runSequence(original.parts)).state).toBe("COMPLETE");
    const topic = { kind: "topic" as const, id: pathId(T, [`title❤${RUN}`]) };
    const name = () => displayName(efs, topic, { lens: { principals: [A] } });
    expect(await name()).toMatchObject({ name: { source: "typed", text: typed } });
    for (const opts of [{}, { keepTyped: true }]) {
      const text = `New post ${RUN} ${opts.keepTyped}`;
      const post = await planTextTag(efs, wa, { topic, text }, opts);
      if (post.status !== "PLANNED") throw new Error(post.status);
      expect((await wa.runSequence(post.parts)).state).toBe("COMPLETE");
      expect(await name()).toMatchObject({ name: { source: "typed", text: typed } });
      expect(post.review).toMatchObject({ typedLabels: [], publishes: true, records: 1 });
    }
  });

  it("a newly published label is not a newly published post", async () => {
    const text = `Reused ${RUN}`;
    const seed = await planTextTag(efs, wb, { topic: [`elsewhere${RUN}`], text });
    if (seed.status !== "PLANNED") throw new Error(seed.status);
    expect((await wb.runSequence(seed.parts)).state).toBe("COMPLETE");
    const word = `❤${RUN}`;
    expect(await planTextTag(efs, wa, { topic: [word], text })).toMatchObject({
      status: "PLANNED",
      review: {
        publishes: false,
        records: 2,
        typedLabels: [{ word, typed: word, record: textRecordId(T, word), write: true }],
      },
    });
  });

  it("counts one new text record when a label and post share exact bytes", async () => {
    const text = `Shared${RUN}`;
    const plan = await planTextTag(efs, wa, { topic: [text], text });
    if (plan.status !== "PLANNED") throw new Error(plan.status);
    const record = textRecordId(T, text);
    expect(plan.review).toMatchObject({
      record,
      publishes: true,
      records: 2,
      typedLabels: [{ typed: text, record, write: true }],
    });
    const published = plan.parts.flatMap((part) =>
      part.actions.filter((a) => a.kind === ACTION.PUBLISH),
    );
    expect(published).toHaveLength(plan.review.records);
    expect(published.filter((a) => a.typeId === T.text)).toHaveLength(1);
  });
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
    // No later cut can orphan the text, its tag or any mark they need.
    const part = plan.parts[0];
    if (!part) throw new Error("missing post");
    expect(resplit(part, 3)).toBeNull();
    expect(part.actions.slice(5)).toMatchObject([
      ...THREAD.map(() => ({ purpose: PURPOSES.childMark })),
      { typeId: T.text },
      { purpose: PURPOSES.tag, role: first() },
    ]);
    compare("first post (3 new words):", plan.review.gas.perPart[0] as number, used);
    const page = present(await textsAt(efs, THREAD, { lens: { principals: [A] } }));
    expect(page).toMatchObject({ coverage: "COMPLETE", other: 0 });
    expect(page.next).toBeUndefined();
    expect(page.rows).toEqual([{ id: first(), author: A, entry: expect.any(BigInt), text: FIRST }]);
  });

  it("a later post at the same thread registers nothing; the page is newest first", async () => {
    const { plan, used } = await post(wa, ann, SECOND);
    expect(plan.review).toMatchObject({ publishes: true, records: 1, parts: 1, newTopics: [] });
    compare("later post (words exist):", plan.review.gas.perPart[0] as number, used);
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
    // Ann's Lens, then everyone: her row first (the Lens tier), then Ben's yes to the same text (the everyone tier).
    const { rows: all } = await walk(efs, { lens: withEveryone(A) });
    const rows = all.filter((r) => r.id === first());
    expect(rows.map((r) => [r.author, r.text, r.fromEveryone])).toEqual([
      [A, FIRST, undefined],
      [B, FIRST, true],
    ]);
    // The listing has one thing for it (one record, one position): its two tags are its authors.
    // Everyone's rows (the token alone) carry the yes count.
    const items = await topicItems(efs, THREAD, { lens: { principals: [EVERYONE] } });
    expect(
      items.status === "PRESENT" && items.rows.filter((r) => r.thing === first()),
    ).toMatchObject([{ yes: 2n }]);
  });

  it("Everyone shows a stranger's text through the public tier; Mine shows only the Lens's", async () => {
    await post(ws, sam, STRANGER);
    const id = textRecordId(T, STRANGER);
    const everyone = await walk(efs, { lens: withEveryone(A) });
    // The Lens tier first (Ann's texts, newest first), then everyone's: the stranger's newest.
    const tiers = everyone.pages.map((p) => p.tier);
    expect(tiers[0]).toBe("lens");
    expect(tiers.at(-1)).toBe("everyone");
    const fromEveryone = everyone.rows.filter((r) => r.fromEveryone);
    expect(
      everyone.rows
        .slice(0, everyone.rows.length - fromEveryone.length)
        .every((r) => r.author === A),
    ).toBe(true);
    expect(fromEveryone[0]).toEqual({
      id,
      author: S,
      entry: expect.any(BigInt),
      text: STRANGER,
      fromEveryone: true,
    });
    const items = await topicItems(efs, THREAD, { lens: withEveryone(A) });
    const onward = items.status === "PRESENT" ? items.next : undefined;
    const tier2 = onward
      ? await topicItems(efs, THREAD, { lens: withEveryone(A), cursor: onward })
      : items;
    const row = tier2.status === "PRESENT" ? tier2.rows.find((r) => r.thing === id) : undefined;
    expect(row?.decider).toEqual({ kind: "public" });
    expect(row?.fromEveryone).toBe(true);
    // A row a Lens author decided is not from everyone.
    expect(
      items.status === "PRESENT" &&
        items.rows.filter((r) => r.decider.kind === "lens").map((r) => r.fromEveryone),
    ).not.toContain(true);
    const mine = present(await textsAt(efs, THREAD, { lens: { principals: [A] } }));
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
    const { pages, rows } = await walk(efs, { lens: withEveryone(A) });
    // Counted once, by the tier that decides it (Ann's tag of the address: the Lens tier).
    expect(pages.reduce((n, p) => n + p.other, 0)).toBe(1);
    // Ann's second and first (the Lens tier), then the stranger's, and Ben's yeses to the first and the second
    // (the everyone tier): no row for the address
    expect(rows.length).toBe(5);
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
      // Every page but the last is PARTIAL; the last ends a listing whose every call was vouched for: COMPLETE.
      expect(p.coverage).toBe(p.next ? "PARTIAL" : "COMPLETE");
      rows.push(...p.rows.map((r) => `${r.author}:${r.text}`));
      if (!p.next) break;
      next = p.next;
    }
    expect(rows).toEqual(page.rows.map((r) => `${r.author}:${r.text}`));
  });

  it("a page carries the listing's dedup and finished; past dedupMemory a text may show again, and BOUNDED says so", async () => {
    const pages = async (dedupMemory?: number) => {
      // Everyone's texts alone (the token: one tier, every author's yes), a row a page.
      const { pages: out } = await walk(efs, {
        lens: { principals: [EVERYONE] },
        limit: 1,
        ...(dedupMemory ? { dedupMemory } : {}),
      });
      return out;
    };
    const whole = await pages();
    expect(whole.map((p) => p.finished)).toEqual(whole.map((_, i) => i === whole.length - 1));
    expect(whole.every((p) => p.dedup.state === "COMPLETE")).toBe(true);
    const ids = (ps: typeof whole) => ps.flatMap((p) => [...new Set(p.rows.map((r) => r.id))]);
    expect(new Set(ids(whole)).size).toBe(ids(whole).length);
    // Remembering one thing: the first text's older filing (A's) shows it again, and the page says BOUNDED.
    const short = await pages(1);
    expect(short.some((p) => p.dedup.state === "BOUNDED")).toBe(true);
    expect(ids(short).filter((x) => x === first()).length).toBe(2);
  });

  it("Mine asks the Lens's own heads: an author list that leaves a Lens author out can't hide them", async () => {
    const empty = lyingEfs(fixture.rpcUrl, deployment, topicLookupReaderAbi, "byName", (o) => {
      const [info] = o as [Record<string, unknown>, unknown[]];
      return [info, []];
    });
    const p = present(await textsAt(empty, THREAD, { lens: { principals: [A, B] } }));
    expect(p.rows.filter((r) => r.id === first()).map((r) => r.author)).toEqual([A, B]);
  });

  it("lies: an author list cut short is PARTIAL (never COMPLETE); a forged body is an unreadable row, never dropped", async () => {
    const short = lyingEfs(fixture.rpcUrl, deployment, topicLookupReaderAbi, "byName", (o) => {
      const [info, rows] = o as [Record<string, unknown>, unknown[]];
      return [{ ...info, scanStatus: 2, next: "0x01" }, rows];
    });
    // Everyone's texts alone: every row's authors come from byName.
    const p = present(await textsAt(short, THREAD, { lens: { principals: [EVERYONE] } }));
    expect(p.coverage).toBe("PARTIAL");
    expect(p.rows.length).toBe(5);
    expect(p.rows.every((r) => r.authors === "PARTIAL")).toBe(true);
    const forged = lyingEfs(fixture.rpcUrl, deployment, ledgerReadsAbi, "record", (o) => {
      const [st, h, body, b] = o as [number, unknown, Hex, unknown];
      return [st, h, body === "0x" ? body : (`${body.slice(0, -2)}00` as Hex), b];
    });
    const f = present(await textsAt(forged, THREAD, { lens: { principals: [EVERYONE] } }));
    expect(f.rows.length).toBe(5);
    expect(f.rows.every((r) => r.text === undefined)).toBe(true);
    expect(f.rows[0]?.unreadable).toEqual({ code: "DIGEST_MISMATCH" });
  });

  it("a repost after your own 'not this' restores the yes (never ALREADY_TAGGED)", async () => {
    const THIRD = `Third post (${RUN}), taken back and said again.`;
    await post(wb, ben, THIRD);
    const id = textRecordId(T, THIRD);
    const d = await planDeny(efs, wb, { topic: THREAD, targets: [{ kind: "record", id }] });
    if (d.status !== "PLANNED") throw new Error(d.status);
    expect((await wb.runSequence(d.parts)).state).toBe("COMPLETE");
    const gone = present(await textsAt(efs, THREAD, { lens: { principals: [B] } }));
    expect(gone.rows.some((r) => r.id === id)).toBe(false);
    const again = await planTextTag(efs, wb, { topic: THREAD, text: THIRD });
    expect(again).toMatchObject({ status: "PLANNED", review: { publishes: false, records: 0 } });
    if (again.status !== "PLANNED") throw new Error(again.status);
    expect((await wb.runSequence(again.parts)).state).toBe("COMPLETE");
    const back = present(await textsAt(efs, THREAD, { lens: { principals: [B] } }));
    expect(back.rows.filter((r) => r.id === id).map((r) => r.author)).toEqual([B]);
  });

  it("a row whose authors weren't all read carries where they stopped: textAuthorsAt reads on from it to the yes", async () => {
    // A text ann says yes to and ben (newer) says "not this" to: byName lists ben first, then ann.
    const NOTE = `A note (${RUN}) ben says not this to.`;
    await post(wa, ann, NOTE);
    const id = textRecordId(T, NOTE);
    const d = await planDeny(efs, wb, { topic: THREAD, targets: [{ kind: "record", id }] });
    if (d.status !== "PLANNED") throw new Error(d.status);
    expect((await wb.runSequence(d.parts)).state).toBe("COMPLETE");
    // From the start, a page of one author holds no yes (ben's) and is not the end; read on, ann's yes.
    const one = await textAuthorsAt(efs, THREAD, id, { limit: 1 });
    if (one.status !== "PRESENT" || !one.next) throw new Error(one.status);
    expect([one.rows, one.finished]).toEqual([[], false]);
    const on = await textAuthorsAt(efs, THREAD, id, { cursor: one.next });
    expect(on).toMatchObject({ status: "PRESENT", rows: [A], finished: true });
    // An endpoint that answers every author page at this text with no yes and the chain's own continuation (the
    // shape of a text whose newest authors all said "not this", past byName's 64 a page): byName with limit 1 gives
    // a real continuation past ben.
    const position = positionKey(PURPOSES.tag, pathId(T, THREAD), id);
    const data = encodeFunctionData({
      abi: topicLookupReaderAbi,
      functionName: "byName",
      args: [position, EMPTY_BASIS, "0x", 1],
    });
    const [info] = decodeFunctionResult({
      abi: topicLookupReaderAbi,
      functionName: "byName",
      data: (await rpc("eth_call", [
        { to: efs.deployment.readers.topicLookup, data },
        "latest",
      ])) as Hex,
    }) as unknown as [{ scanStatus: number; next: Hex }];
    const past = info.next;
    const liar = lyingEfs(
      fixture.rpcUrl,
      deployment,
      topicLookupReaderAbi,
      "byName",
      (o) => {
        const [real, rows] = o as [Record<string, unknown>, { principalId: Hex }[]];
        const no = rows.filter((r) => r.principalId.toLowerCase() !== A.toLowerCase());
        return [{ ...real, scanStatus: info.scanStatus, next: past }, no];
      },
      (calldata) => calldata.toLowerCase().includes(position.slice(2).toLowerCase()),
    );
    // Sam's Lens then everyone: Sam has no stance on the note, so it is the everyone tier's, its authors from byName.
    const { pages } = await walk(liar, { lens: withEveryone(S) });
    const p = pages.find((x) => x.rows.some((r) => r.id === id));
    if (!p) throw new Error("the note never showed");
    expect(p.coverage).toBe("PARTIAL");
    const marked = p.rows.filter((r) => r.id === id);
    expect(marked).toMatchObject([{ author: undefined, text: NOTE, authors: "PARTIAL" }]);
    const cursor = marked[0]?.authorsNext;
    if (!cursor) throw new Error("a PARTIAL row with no authorsNext");
    expect(cursor.next).toBe(past);
    // Read on, honestly, from where the row stopped: the yes it couldn't reach.
    expect(await textAuthorsAt(efs, THREAD, id, { cursor })).toMatchObject({
      status: "PRESENT",
      rows: [A],
      finished: true,
    });
  });
});
