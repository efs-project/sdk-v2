// SPDX-License-Identifier: MIT
// Tags and texts through the everyone token (S2; PM rulings 2026-12-11) on a real chain. The token decides what
// `view` decided: a Lens without it reads its listed authors alone (Mine), a Lens ending with it reads the listed
// authors' rows first, then everyone's rows not already given by a listed author, marked `fromEveryone`; a listed
// author's mask hides an item from everyone's tier too; `[EVERYONE]` alone reads everyone with no Lens. Raw stays,
// and reads no Lens. Paging under the token is a budget (reads a call) plus a cursor carrying the first page's block: an
// everyone-tier page that found no row is UNKNOWN UNFINISHED with `next`, a block no longer served is BASIS_STALE, and
// a cursor is checked whole. [A] and [A, everyone] never share a cursor. A stranger's odd tag never breaks a read. A
// link may suggest a view ending with the token; a reader reads through it only after acceptSuggestedLens.
// Accounts 950 to 952 of anvil's public development mnemonic (used by no other test file), funded here. Every word,
// text and thing carries this run's nonce: CI runs every integration file on one shared chain.
import { readFileSync } from "node:fs";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { createWriter, memoryJournal } from "../../src/actions/index.ts";
import { createEfs, EVERYONE, type LensEntry } from "../../src/client.ts";
import type { Address, Hex, PrincipalId } from "../../src/core/hex.ts";
import { seal } from "../../src/files/cursor-seal.ts";
import { acceptSuggestedLens, link, parseLink, suggestLens } from "../../src/names/links.ts";
import {
  homeId,
  lensTagsOf,
  type MergedPage,
  pathId,
  planDeny,
  planSame,
  planTag,
  planTextTag,
  planUntag,
  type TextsPage,
  type ThingTagsPage,
  type TopicPage,
  tagAt,
  textsAt,
  topicItems,
  topicItemsMerged,
  topicTypesOf,
} from "../../src/tags/index.ts";
import { rewrittenReplies } from "./tamper.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8")) as unknown;
const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
const MNEMONIC = "test test test test test test test test test test test junk";
const ann = mnemonicToAccount(MNEMONIC, { addressIndex: 950 });
const bob = mnemonicToAccount(MNEMONIC, { addressIndex: 951 });
const cy = mnemonicToAccount(MNEMONIC, { addressIndex: 952 });
const journal = memoryJournal();
const writerFor = (account: typeof ann) =>
  createWriter(efs, { authorizer: { kind: "local", profile: "direct", account }, journal });
type W = Awaited<ReturnType<typeof writerFor>>;
let wa: W;
let wb: W;
let wc: W;
let A: PrincipalId;
let B: PrincipalId;

// This run's nonce: 12 hex digits, in every word, text and thing.
const RUN = Date.now().toString(16).padStart(12, "0").slice(-12);
const addr = (n: number) =>
  `0x${"9e".repeat(12)}${RUN}${n.toString(16).padStart(4, "0")}` as Address;
const thing = (n: number) => homeId(addr(n));
const ITEMS = [`ev2${RUN}`, "items"];
const SYN = [`ev2${RUN}`, "same"];
const ELSE = [`ev2${RUN}`, "else"];
const HID = [`ev2${RUN}`, "hid"];
const PIN = [`ev2${RUN}`, "pin"];
const ODD = [`ev2${RUN}`, "odd"];
const THREAD = [`ev2${RUN}`, "thread"];
const TEXT_A = `ann ${RUN}`;
const TEXT_B = `bob ${RUN}`;
const TEXT_SPAM = `spam ${RUN}`;

const rpc = async (method: string, params: unknown[]) => {
  await fetch(fixture.rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
};
const run = async (w: W, planned: Promise<unknown>) => {
  const p = (await planned) as { status: string; parts?: unknown[]; review?: unknown };
  if (p.status !== "PLANNED")
    throw new Error(
      `not planned: ${JSON.stringify(p, (_k, v) => (typeof v === "bigint" ? `${v}` : v))}`,
    );
  expect((await w.runSequence(p.parts as never)).state).toBe("COMPLETE");
  return p.review as Record<string, unknown>;
};
const target = (n: number) => ({ kind: "address" as const, address: addr(n) });
const tag = (w: W, topic: string[], n: number) =>
  run(w, planTag(efs, w, { topic, targets: [target(n)] }));
const deny = (w: W, topic: string[], n: number) =>
  run(w, planDeny(efs, w, { topic, targets: [target(n)] }));

type AnyPage = TopicPage | TextsPage | MergedPage | ThingTagsPage;
type Present<P> = Extract<P, { status: "PRESENT" }>;
/**
 * Every page of a listing: a PRESENT page reads on from `next` until `finished`; an UNKNOWN UNFINISHED page (an
 * everyone-tier page that read its budget and found no row) reads on from its reason's `next`. Anything else throws.
 */
async function walk<P extends AnyPage>(
  first: () => Promise<P>,
  more: (next: never) => Promise<P>,
): Promise<{ pages: P[]; rows: Present<P>["rows"][number][]; unfinished: number }> {
  const pages: P[] = [await first()];
  let unfinished = 0;
  for (let i = 0; i < 200; i++) {
    const last = pages[pages.length - 1] as P;
    if (last.status === "PRESENT") {
      if (last.finished) break;
      expect(last.next, "a page that is not finished carries next").toBeDefined();
      pages.push(await more(last.next as never));
      continue;
    }
    const why = (last as { reason: { code: string; detail?: string; next?: unknown } }).reason;
    if (why.code !== "UNFINISHED") throw new Error(`${last.status}: ${why.code} ${why.detail}`);
    expect(why.next, "UNFINISHED carries next").toBeDefined();
    unfinished++;
    pages.push(await more(why.next as never));
  }
  const rows: Present<P>["rows"][number][] = [];
  for (const p of pages)
    if (p.status === "PRESENT") rows.push(...((p as Present<P>).rows as never[]));
  return { pages, rows, unfinished };
}
const present = <P extends AnyPage>(p: P): Present<P> => {
  if (p.status !== "PRESENT")
    throw new Error(`${p.status}: ${(p as { reason: { detail?: string } }).reason.detail}`);
  return p as Present<P>;
};
const lensOf = (...ps: LensEntry[]) => ({ principals: ps });
/** A topic's rows as [thing number, from everyone]. */
const items = (rows: readonly { thing: Hex; fromEveryone?: true }[]) =>
  rows.map((r) => [numOf(r.thing), r.fromEveryone === true]);
const numOf = (h: Hex) => {
  for (let n = 0; n < 32; n++) if (thing(n) === h) return n;
  return h;
};

beforeAll(async () => {
  for (const a of [ann, bob, cy]) await rpc("anvil_setBalance", [a.address, "0x56bc75e2d63100000"]);
  wa = await writerFor(ann);
  wb = await writerFor(bob);
  wc = await writerFor(cy);
  A = wa.principal;
  B = wb.principal;
  // ITEMS, in statement order (a place's list is newest first-stated first):
  //   e1 B 3, e2 A 1, e3 B 4, e4 A 2, e5 B 2 (B's first yes: a new entry), e6 B 5, then A says "not this" to 5.
  await tag(wb, ITEMS, 3);
  await tag(wa, ITEMS, 1);
  await tag(wb, ITEMS, 4);
  await tag(wa, ITEMS, 2);
  await tag(wb, ITEMS, 2);
  await tag(wb, ITEMS, 5);
  await deny(wa, ITEMS, 5);
  // A says ITEMS is the same as SYN, where only B tags 6: a join from a listed author.
  await tag(wb, SYN, 6);
  await run(wa, planSame(efs, wa, { topic: ITEMS, other: SYN }));
  // C (a stranger) says ITEMS is the same as ELSE, where B tags 7: a stranger's join never merges.
  await tag(wb, ELSE, 7);
  await run(wc, planSame(efs, wc, { topic: ITEMS, other: ELSE }));
  // Thing 2 elsewhere: B files it at ELSE too; at HID, B says yes and A "not this".
  await tag(wb, ELSE, 2);
  await tag(wb, HID, 2);
  await deny(wa, HID, 2);
  // THREAD: A's text, then B's, then B's spam, which A says "not this" to.
  for (const [w, text] of [
    [wa, TEXT_A],
    [wb, TEXT_B],
    [wb, TEXT_SPAM],
  ] as const)
    await run(w, planTextTag(efs, w, { topic: THREAD, text }));
  const spam = present(await textsAt(efs, THREAD, { lens: [B] })).rows.find(
    (r) => r.text === TEXT_SPAM,
  );
  await run(
    wa,
    planDeny(efs, wa, { topic: THREAD, targets: [{ kind: "record", id: spam?.id as Hex }] }),
  );
});

describe("topicItems: the token decides (S2)", () => {
  it("[A] alone reads A's rows only (Mine), none from everyone", async () => {
    const p = present(await topicItems(efs, ITEMS, { lens: [A] }));
    expect(p.tier).toBe("lens");
    expect(p.finished).toBe(true);
    expect(items(p.rows)).toEqual([
      [2, false],
      [1, false],
    ]);
    for (const r of p.rows) expect(r.decider).toMatchObject({ kind: "lens", author: A });
  });

  it("[A, everyone]: A's rows first, then strangers' rows not already given, marked; A's mask hides 5", async () => {
    const { pages, rows } = await walk(
      () => topicItems(efs, ITEMS, { lens: [A, EVERYONE] }),
      (next) => topicItems(efs, ITEMS, { lens: [A, EVERYONE], cursor: next }),
    );
    expect(items(rows)).toEqual([
      [2, false],
      [1, false],
      [4, true],
      [3, true],
    ]);
    // The tiers: the Lens's pages first, never finished (everyone's follow), then everyone's.
    const first = present(pages[0] as TopicPage);
    expect(first.tier).toBe("lens");
    expect(first.finished).toBe(false);
    expect(first.coverage).toBe("PARTIAL");
    expect(first.next?.tier).toBe("everyone");
    const last = present(pages[pages.length - 1] as TopicPage);
    expect(last.tier).toBe("everyone");
    expect(last.finished).toBe(true);
    // A's rows in the everyone tier were left out as given (2 and 1; the chain drops 2's repeat within its call).
    expect(last.counts.givenByLens).toBe(2);
    for (const r of rows.slice(2)) expect(r.decider).toEqual({ kind: "public" });
  });

  it("[everyone] alone: everyone's rows, newest first, no Lens, so nothing hides 5", async () => {
    const p = present(await topicItems(efs, ITEMS, { lens: [EVERYONE] }));
    expect(p.tier).toBe("everyone");
    expect(p.finished).toBe(true);
    expect(items(p.rows)).toEqual([
      [5, true],
      [2, true],
      [4, true],
      [1, true],
      [3, true],
    ]);
  });

  it("raw reads no Lens: the token changes nothing", async () => {
    const plain = present(await topicItems(efs, ITEMS, { view: "raw" }));
    expect(plain.tier).toBe("raw");
    for (const lens of [[A, EVERYONE], [EVERYONE], [A]]) {
      const p = present(await topicItems(efs, ITEMS, { view: "raw", lens: lens as never }));
      expect(items(p.rows)).toEqual(items(plain.rows));
      expect(p.next?.query).toEqual(plain.next?.query);
    }
    expect(items(plain.rows).map(([n]) => n)).toEqual([5, 2, 4, 1, 3]);
  });

  it("paging past one page: a budget of 1, UNFINISHED with next where a page found nothing, the same rows", async () => {
    const opts = { lens: [A, EVERYONE] as never, rows: 1, budget: 1 };
    const { rows, unfinished, pages } = await walk(
      () => topicItems(efs, ITEMS, opts),
      (next) => topicItems(efs, ITEMS, { ...opts, cursor: next }),
    );
    expect(items(rows)).toEqual([
      [2, false],
      [1, false],
      [4, true],
      [3, true],
    ]);
    // The everyone tier's first entry is 5, which A hides: that page read its budget and found nothing.
    expect(unfinished).toBeGreaterThan(0);
    const u = pages.find((p) => p.status === "UNKNOWN") as Exclude<
      TopicPage,
      { status: "PRESENT" }
    >;
    expect(u.reason).toMatchObject({ code: "UNFINISHED", retry: "transient" });
    expect(u.tier).toBe("everyone");
    expect(pages.length).toBeGreaterThan(4);
  });

  it("a budget is a whole number of at least 1 (no cap): else MISUSE", async () => {
    for (const budget of [0, -1, 1.5])
      await expect(topicItems(efs, ITEMS, { lens: [A, EVERYONE], budget })).rejects.toThrow(
        /budget is a whole number of at least 1/,
      );
    const big = present(await topicItems(efs, ITEMS, { lens: [EVERYONE], budget: 100_000 }));
    expect(big.rows.length).toBe(5);
  });

  it("key separation: [A] and [A, everyone] never share a cursor", async () => {
    const a = present(await topicItems(efs, ITEMS, { lens: [A], rows: 1 }));
    const ae = present(await topicItems(efs, ITEMS, { lens: [A, EVERYONE], rows: 1 }));
    expect(a.next?.query).toBeDefined();
    expect(a.next?.query).not.toBe(ae.next?.query);
    await expect(
      topicItems(efs, ITEMS, { lens: [A, EVERYONE], cursor: a.next as never }),
    ).rejects.toThrow(/another listing/);
    await expect(topicItems(efs, ITEMS, { lens: [A], cursor: ae.next as never })).rejects.toThrow(
      /another listing/,
    );
  });

  it("the view option is gone, but for raw: Mine and Everyone are MISUSE naming the token", async () => {
    for (const view of ["mine", "everyone"])
      await expect(topicItems(efs, ITEMS, { lens: [A], view } as never)).rejects.toThrow(
        /the Lens decides/,
      );
  });
});

describe("textsAt through the token", () => {
  const texts = (
    rows: readonly { text?: string | undefined; fromEveryone?: true; author?: Hex | undefined }[],
  ) => rows.map((r) => [r.text, r.fromEveryone === true]);

  it("[A] alone: A's text", async () => {
    const p = present(await textsAt(efs, THREAD, { lens: [A] }));
    expect(p.tier).toBe("lens");
    expect(texts(p.rows)).toEqual([[TEXT_A, false]]);
  });

  it("[A, everyone]: A's text first, then B's, marked; A's mask hides the spam", async () => {
    const { rows } = await walk(
      () => textsAt(efs, THREAD, { lens: [A, EVERYONE] }),
      (next) => textsAt(efs, THREAD, { lens: [A, EVERYONE], cursor: next }),
    );
    expect(texts(rows)).toEqual([
      [TEXT_A, false],
      [TEXT_B, true],
    ]);
    expect(rows[1]?.author).toBe(B);
  });

  it("[everyone] alone: every text, all from everyone, the spam included", async () => {
    const p = present(await textsAt(efs, THREAD, { lens: [EVERYONE] }));
    expect(texts(p.rows)).toEqual([
      [TEXT_SPAM, true],
      [TEXT_B, true],
      [TEXT_A, true],
    ]);
  });

  it("paging with a small budget, and key separation", async () => {
    const { rows } = await walk(
      () => textsAt(efs, THREAD, { lens: [A, EVERYONE], limit: 1, budget: 1 }),
      (next) => textsAt(efs, THREAD, { lens: [A, EVERYONE], limit: 1, budget: 1, cursor: next }),
    );
    expect(texts(rows)).toEqual([
      [TEXT_A, false],
      [TEXT_B, true],
    ]);
    // [A] alone: the budget is not its (no token); one list entry a page leaves it unfinished, with a cursor.
    const a = present(await textsAt(efs, THREAD, { lens: [A], limit: 1, entries: 1 }));
    const ae = present(await textsAt(efs, THREAD, { lens: [A, EVERYONE], limit: 1, budget: 1 }));
    expect(a.next?.query).not.toBe(ae.next?.query);
    await expect(
      textsAt(efs, THREAD, { lens: [A, EVERYONE], cursor: a.next as never }),
    ).rejects.toThrow(/another listing/);
  });
});

describe("topicItemsMerged through the token: synonyms from listed authors only", () => {
  const merged = (rows: readonly { thing: Hex; fromEveryone?: true; via: { how: string } }[]) =>
    rows.map((r) => [numOf(r.thing), r.fromEveryone === true, r.via.how]);

  it("[A]: A's rows (A's join to SYN brings nothing A tagged)", async () => {
    const p = present(await topicItemsMerged(efs, ITEMS, { lens: [A] }));
    expect(p.tier).toBe("lens");
    expect(p.lists.map((l) => l.how)).toEqual(["self", "same"]);
    expect(merged(p.rows)).toEqual([
      [2, false, "self"],
      [1, false, "self"],
    ]);
  });

  it("[A, everyone]: A's rows, then strangers' through A's join (6) and the topic, never C's join (7); 5 hidden", async () => {
    const { rows, pages } = await walk(
      () => topicItemsMerged(efs, ITEMS, { lens: [A, EVERYONE] }),
      (next) => topicItemsMerged(efs, ITEMS, { lens: [A, EVERYONE], cursor: next }),
    );
    expect(merged(rows)).toEqual([
      [2, false, "self"],
      [1, false, "self"],
      [6, true, "same"],
      [4, true, "self"],
      [3, true, "self"],
    ]);
    expect(present(pages[0] as MergedPage).next?.tier).toBe("everyone");
  });

  it("[everyone] alone: no joins at all (joins never come from strangers), the topic's own rows", async () => {
    const p = present(await topicItemsMerged(efs, ITEMS, { lens: [EVERYONE] }));
    expect(p.lists.map((l) => l.how)).toEqual(["self"]);
    expect(merged(p.rows)).toEqual([
      [5, true, "self"],
      [2, true, "self"],
      [4, true, "self"],
      [1, true, "self"],
      [3, true, "self"],
    ]);
  });

  it("paging with a small budget, and key separation", async () => {
    const opts = { lens: [A, EVERYONE] as never, rows: 1, budget: 1 };
    const { rows } = await walk(
      () => topicItemsMerged(efs, ITEMS, opts),
      (next) => topicItemsMerged(efs, ITEMS, { ...opts, cursor: next }),
    );
    expect(merged(rows)).toEqual([
      [2, false, "self"],
      [1, false, "self"],
      [6, true, "same"],
      [4, true, "self"],
      [3, true, "self"],
    ]);
    const a = present(await topicItemsMerged(efs, ITEMS, { lens: [A], rows: 1 }));
    const ae = present(await topicItemsMerged(efs, ITEMS, { lens: [A, EVERYONE], rows: 1 }));
    expect(a.next?.query).not.toBe(ae.next?.query);
    await expect(
      topicItemsMerged(efs, ITEMS, { lens: [A, EVERYONE], cursor: a.next as never }),
    ).rejects.toThrow(/another listing/);
  });
});

describe("tagAt through the token", () => {
  it("B's 3: [A] has no stance; [A, everyone] and [everyone] apply from everyone", async () => {
    const a = await tagAt(efs, ITEMS, thing(3), { lens: [A] });
    expect(a).toMatchObject({ status: "PRESENT", applies: false, decider: null });
    expect(a.status === "PRESENT" && a.fromEveryone).toBeFalsy();
    for (const lens of [[A, EVERYONE], [EVERYONE]]) {
      const r = await tagAt(efs, ITEMS, thing(3), { lens: lens as never });
      expect(r).toMatchObject({
        status: "PRESENT",
        applies: true,
        decider: null,
        fromEveryone: true,
        everyone: { yes: 1n, statements: 1n },
      });
    }
  });

  it("5: A's mask decides under [A, everyone]; everyone alone says yes", async () => {
    const ae = await tagAt(efs, ITEMS, thing(5), { lens: [A, EVERYONE] });
    expect(ae).toMatchObject({ status: "PRESENT", applies: false, decider: { author: A } });
    expect(ae.status === "PRESENT" && ae.everyone).toBeUndefined();
    const e = await tagAt(efs, ITEMS, thing(5), { lens: [EVERYONE] });
    expect(e).toMatchObject({ status: "PRESENT", applies: true, fromEveryone: true, authors: [] });
  });

  it("1: A decides under [A, everyone], and everyone is not read", async () => {
    const r = await tagAt(efs, ITEMS, thing(1), { lens: [A, EVERYONE] });
    expect(r).toMatchObject({ status: "PRESENT", applies: true, decider: { author: A } });
    expect(r.status === "PRESENT" && (r.fromEveryone ?? r.everyone)).toBeUndefined();
  });

  it("nobody: no stance and nobody says yes", async () => {
    const r = await tagAt(efs, ITEMS, thing(9), { lens: [A, EVERYONE] });
    expect(r).toMatchObject({
      status: "PRESENT",
      applies: false,
      decider: null,
      everyone: { yes: 0n, statements: 0n },
    });
    expect(r.status === "PRESENT" && r.fromEveryone).toBeFalsy();
  });
});

describe("lensTagsOf through the token", () => {
  const places = (rows: readonly { topic: Hex; fromEveryone?: true }[]) =>
    rows.map((r) => [r.topic, r.fromEveryone === true]);
  const id = (w: string[]) => pathId(topicTypesOf(efs.deployment), w).toLowerCase() as Hex;

  it("[A]: where A files 2; [A, everyone]: then where strangers do, marked, minus A's HID mask; [everyone]: all", async () => {
    const all = present(await lensTagsOf(efs, thing(2), { lens: [EVERYONE] }));
    expect(all.tier).toBe("everyone");
    // Newest first: HID (B), ELSE (B), ITEMS; nobody in the Lens, so A's HID mask hides nothing.
    expect(places(all.rows)).toEqual([
      [id(HID), true],
      [id(ELSE), true],
      [id(ITEMS), true],
    ]);
    const a = present(await lensTagsOf(efs, thing(2), { lens: [A] }));
    expect(a.tier).toBe("lens");
    expect(places(a.rows)).toEqual([[id(ITEMS), false]]);
    const { rows } = await walk(
      () => lensTagsOf(efs, thing(2), { lens: [A, EVERYONE] }),
      (next) => lensTagsOf(efs, thing(2), { lens: [A, EVERYONE], cursor: next }),
    );
    expect(places(rows)).toEqual([
      [id(ITEMS), false],
      [id(ELSE), true],
    ]);
  });

  it("paging with a small budget, and key separation", async () => {
    const opts = { lens: [A, EVERYONE] as never, rows: 1, budget: 1 };
    const { rows, unfinished } = await walk(
      () => lensTagsOf(efs, thing(2), opts),
      (next) => lensTagsOf(efs, thing(2), { ...opts, cursor: next }),
    );
    expect(rows.map((r) => r.fromEveryone === true)).toEqual([false, true]);
    // The everyone tier reads HID first, which A hides: a page that found nothing.
    expect(unfinished).toBeGreaterThan(0);
    const a = present(await lensTagsOf(efs, thing(2), { lens: [A], rows: 1, entries: 1 }));
    const ae = present(await lensTagsOf(efs, thing(2), opts));
    expect(a.next?.query).not.toBe(ae.next?.query);
    await expect(
      lensTagsOf(efs, thing(2), { lens: [A, EVERYONE], cursor: a.next as never }),
    ).rejects.toThrow(/another listing/);
  });
});

describe("a link keeps the everyone view (rule 5, 6)", () => {
  it("the tag page under [A, everyone] links with the token; parseLink round-trips it", () => {
    const s = link({
      kind: "topic",
      segments: ITEMS,
      words: ITEMS,
      suggested: suggestLens(lensOf(A, EVERYONE)),
    });
    expect(s).toMatch(/^@0x[0-9a-f]{40},everyone\//);
    const p = parseLink(s);
    expect(p.status).toBe("OK");
    const t = p.status === "OK" ? (p.target as { suggested?: unknown }) : null;
    expect(t?.suggested).toEqual({ from: "link", lens: { sender: [A], everyone: true } });
    expect(p.status === "OK" && p.canonical).toBe(s);
    expect(
      link({ kind: "topic", segments: ITEMS, words: ITEMS, suggested: t?.suggested as never }),
    ).toBe(s);
  });

  it("with accept the read goes through everyone; without, the reader's own Lens decides", async () => {
    const s = link({
      kind: "topic",
      segments: ITEMS,
      words: ITEMS,
      suggested: suggestLens(lensOf(A, EVERYONE)),
    });
    const p = parseLink(s);
    if (p.status !== "OK" || p.target.kind !== "topic" || !p.target.suggested)
      throw new Error("parse");
    const accepted = acceptSuggestedLens(p.target.suggested);
    expect(accepted.principals).toEqual([A, EVERYONE]);
    const via = await walk(
      () => topicItems(efs, ITEMS, { lens: accepted }),
      (next) => topicItems(efs, ITEMS, { lens: accepted, cursor: next }),
    );
    expect(items(via.rows)).toEqual([
      [2, false],
      [1, false],
      [4, true],
      [3, true],
    ]);
    // Not accepted: the reader reads under their own Lens ([A] here), and no stranger's row shows.
    const own = present(await topicItems(efs, ITEMS, { lens: [A] }));
    expect(own.rows.every((r) => r.fromEveryone !== true)).toBe(true);
    // The suggestion itself is never a Lens.
    await expect(topicItems(efs, ITEMS, { lens: p.target.suggested as never })).rejects.toThrow();
  });
});

describe("paging under the token: one block, a budget of reads, a cursor never trusted (S4 review points)", () => {
  const all = (lens: LensEntry[], more: object = {}) =>
    walk(
      () => topicItems(efs, PIN, { lens, ...more }),
      (next) => topicItems(efs, PIN, { lens, ...more, cursor: next }),
    );

  it("every page of one read is read at its first page's block, both tiers; a fresh read sees the new row", async () => {
    await tag(wb, PIN, 21);
    // A has nothing at PIN: the Lens tier ends at once, its next leads into everyone's.
    const first = present(await topicItems(efs, PIN, { lens: [A, EVERYONE] }));
    expect(first).toMatchObject({ tier: "lens", rows: [], finished: false });
    expect(first.next?.basis?.blockHash).toBe(first.basis.blockHash);
    await tag(wb, PIN, 22); // after the read began
    const rest = present(
      await topicItems(efs, PIN, { lens: [A, EVERYONE], cursor: first.next as never }),
    );
    expect(rest.basis.blockHash).toBe(first.basis.blockHash);
    expect(items(rest.rows)).toEqual([[21, true]]);
    expect(rest.finished).toBe(true);
    // Read again from the start: the newer block, with 22.
    expect(items((await all([A, EVERYONE])).rows)).toEqual([
      [22, true],
      [21, true],
    ]);
    // The named-author walk carries its origin too.
    const own = present(await topicItems(efs, PIN, { lens: [B], rows: 1 }));
    expect(own.next?.basis?.blockHash).toBe(own.basis.blockHash);
  });

  it.each([false, true])("a pruned origin needs a restart (EVERYONE=%s)", async (everyone) => {
    let pruned: string | undefined;
    // Every eth_call at the pruned block fails as a pruned node answers: "missing trie node".
    const pruning = rewrittenReplies((method, params) =>
      pruned !== undefined &&
      method === "eth_call" &&
      (params[1] as { blockHash?: string } | undefined)?.blockHash === pruned
        ? { error: { code: -32000, message: "missing trie node" } }
        : undefined,
    );
    const client = createEfs({
      rpcs: [fixture.rpcUrl],
      deployment: deployment as never,
      fetch: pruning,
    });
    const lens = everyone ? ([A, B, EVERYONE] as const) : [A, B];
    const reads = [
      (cursor?: never) => topicItems(client, PIN, { lens, rows: 1, ...(cursor ? { cursor } : {}) }),
      (cursor?: never) =>
        lensTagsOf(client, thing(2), { lens, rows: 1, ...(cursor ? { cursor } : {}) }),
      (cursor?: never) =>
        topicItemsMerged(client, ITEMS, { lens, rows: 1, ...(cursor ? { cursor } : {}) }),
      (cursor?: never) =>
        textsAt(client, THREAD, { lens, limit: 1, ...(cursor ? { cursor } : {}) }),
    ];
    if (!everyone)
      reads.push((cursor?: never) =>
        topicItems(client, PIN, { view: "raw", rows: 1, ...(cursor ? { cursor } : {}) }),
      );
    for (const [i, read] of reads.entries()) {
      const first = present(await read());
      expect(first.next, `read ${i}`).toBeDefined();
      pruned = first.basis.blockHash;
      await rpc("evm_mine", []); // the cursor's block is now an old one
      const r = (await read(first.next as never)) as {
        status: string;
        reason?: { code: string; detail?: string };
      };
      expect(r, `read ${i}`).toMatchObject({ status: "UNKNOWN", reason: { code: "BASIS_STALE" } });
      expect(r.reason?.detail).toMatch(/read again from the start/);
      pruned = undefined;
    }
  });

  it("the budget bounds one call's reads (each eth_call counted), and is ignored without the token", async () => {
    // textsAt: a list call, then a record and an author list a row: a budget of 3 is one row's step a call.
    const t = await walk(
      () => textsAt(efs, THREAD, { lens: [A, EVERYONE], budget: 3 }),
      (next) => textsAt(efs, THREAD, { lens: [A, EVERYONE], budget: 3, cursor: next }),
    );
    for (const p of t.pages) expect(p.evidence.requests).toBeLessThanOrEqual(3);
    expect(t.rows.map((r) => r.text)).toEqual([TEXT_A, TEXT_B]);
    // A larger budget reads more a call: fewer pages, the same rows.
    const big = await walk(
      () => textsAt(efs, THREAD, { lens: [A, EVERYONE], budget: 64 }),
      (next) => textsAt(efs, THREAD, { lens: [A, EVERYONE], budget: 64, cursor: next }),
    );
    expect(big.rows.map((r) => r.text)).toEqual([TEXT_A, TEXT_B]);
    expect(big.pages.length).toBeLessThan(t.pages.length);
    // topicItems with a budget of 1: one list call a page (its rows are addresses: no more reads).
    const one = await all([A, EVERYONE], { budget: 1 });
    for (const p of one.pages) expect(p.evidence.requests).toBe(1);
    // No token: the budget is not this read's (never refused, never checked).
    for (const budget of [0, -1, 1.5])
      expect(await topicItems(efs, PIN, { lens: [B], budget })).toMatchObject({
        status: "PRESENT",
      });
  });
});

describe("tag walks without EVERYONE keep their origin", () => {
  const untag = (w: W, topic: string[], n: number) =>
    run(w, planUntag(efs, w, { topic, targets: [target(n)] }));

  it.each([
    ["topicItems", topicItems],
    ["topicItemsMerged", topicItemsMerged],
  ] as const)(
    "%s cannot turn two disjoint snapshots into a COMPLETE page walk",
    async (name, read) => {
      const topic = [`ev2${RUN}`, name === "topicItems" ? "cut" : "mergecut"];
      await tag(wb, topic, 23); // Y is older and hidden by A at the first block.
      await tag(wb, topic, 24); // X is newer and visible.
      await deny(wa, topic, 23);
      const opts = { lens: [A, B], rows: 1 };
      const first = present(await read(efs, topic, opts));
      expect(items(first.rows)).toEqual([[24, false]]);
      expect(first.finished).toBe(false);

      await deny(wa, topic, 24);
      expect(present(await read(efs, topic, opts)).rows).toEqual([]);
      await untag(wa, topic, 23); // Y is now visible, but never at the same block as visible X.

      const last = present(await read(efs, topic, { ...opts, cursor: first.next as never }));
      expect(last.rows).toEqual([]);
      expect(last).toMatchObject({ finished: true, coverage: "COMPLETE", basis: first.basis });
      expect(items(present(await read(efs, topic, opts)).rows)).toEqual([[23, false]]);
    },
  );

  it("Raw keeps the aggregate count from the first block even after a release", async () => {
    const topic = [`ev2${RUN}`, "rawcut"];
    await tag(wb, topic, 23);
    await tag(wb, topic, 24);
    const opts = { view: "raw", rows: 1 } as const;
    const first = present(await topicItems(efs, topic, opts));
    expect(items(first.rows)).toEqual([[24, false]]);
    if (!first.next) throw new Error("Raw has a continuation");
    await untag(wb, topic, 23);

    const last = present(await topicItems(efs, topic, { ...opts, cursor: first.next }));
    expect(last).toMatchObject({ finished: true, coverage: "COMPLETE", basis: first.basis });
    expect(last.rows).toMatchObject([{ thing: thing(23), yes: 1n }]);
    const fresh = present(await topicItems(efs, topic, { view: "raw" }));
    expect(fresh.rows).toMatchObject([
      { thing: thing(24), yes: 1n },
      { thing: thing(23), yes: 0n },
    ]);
  });

  it("textsAt keeps an older text that a listed author masks while paging", async () => {
    const topic = [`ev2${RUN}`, "textcut"];
    const older = `older ${RUN}`;
    const newer = `newer ${RUN}`;
    await run(wb, planTextTag(efs, wb, { topic, text: older }));
    const oldRow = present(await textsAt(efs, topic, { lens: [A, B] })).rows[0];
    expect(oldRow?.text).toBe(older);
    await run(wb, planTextTag(efs, wb, { topic, text: newer }));
    const opts = { lens: [A, B], limit: 1 };
    const first = present(await textsAt(efs, topic, opts));
    expect(first.rows.map((r) => r.text)).toEqual([newer]);
    if (!first.next) throw new Error("textsAt has a continuation");
    await run(
      wa,
      planDeny(efs, wa, { topic, targets: [{ kind: "record", id: oldRow?.id as Hex }] }),
    );

    const last = present(await textsAt(efs, topic, { ...opts, cursor: first.next }));
    expect(last.rows.map((r) => r.text)).toEqual([older]);
    expect(last).toMatchObject({ finished: true, coverage: "COMPLETE", basis: first.basis });
    const fresh = present(await textsAt(efs, topic, { lens: [A, B] }));
    expect(fresh.rows.map((r) => r.text)).toEqual([newer]);
  });

  it("lensTagsOf keeps an older topic that a listed author masks while paging", async () => {
    const older = [`ev2${RUN}`, "reverseold"];
    const newer = [`ev2${RUN}`, "reversenew"];
    const types = topicTypesOf(efs.deployment);
    await tag(wb, older, 25);
    await tag(wb, newer, 25);
    const opts = { lens: [A, B], rows: 1 };
    const first = present(await lensTagsOf(efs, thing(25), opts));
    expect(first.rows.map((r) => r.topic)).toEqual([pathId(types, newer)]);
    if (!first.next) throw new Error("lensTagsOf has a continuation");
    await deny(wa, older, 25);

    const last = present(await lensTagsOf(efs, thing(25), { ...opts, cursor: first.next }));
    expect(last.rows.map((r) => r.topic)).toEqual([pathId(types, older)]);
    expect(last).toMatchObject({ finished: true, basis: first.basis });
    const fresh = present(await lensTagsOf(efs, thing(25), { lens: [A, B] }));
    expect(fresh.rows.map((r) => r.topic)).toEqual([pathId(types, newer)]);
  });
});

describe("the first merged page gathers synonyms at its row block", () => {
  it.each([false, true])(
    "a SAME released just after the first pin still joins (EVERYONE=%s)",
    async (everyone) => {
      const suffix = everyone ? "public" : "named";
      const topic = [`ev2${RUN}`, `origin${suffix}`];
      const other = [`ev2${RUN}`, `joined${suffix}`];
      await tag(wb, topic, 26);
      await tag(wb, other, 27);
      await run(wa, planSame(efs, wa, { topic, other }));

      // Run the actual pin and chain reads, but deterministically land the release between pin and gathering.
      let crossed = false;
      const racing: typeof efs = {
        ...efs,
        at: async (...args) => {
          const pinned = await efs.at(...args);
          if (!crossed && pinned.status === "VERIFIED") {
            crossed = true;
            await run(wa, planSame(efs, wa, { topic, other, remove: true }));
          }
          return pinned;
        },
      };
      const lens = everyone ? ([A, B, EVERYONE] as const) : [A, B];
      const first = present(await topicItemsMerged(racing, topic, { lens }));
      expect(first.lists.map((l) => l.how)).toEqual(["self", "same"]);
      expect(items(first.rows)).toEqual([
        [27, false],
        [26, false],
      ]);
      const fresh = present(await topicItemsMerged(efs, topic, { lens }));
      expect(fresh.lists.map((l) => l.how)).toEqual(["self"]);
      expect(items(fresh.rows)).toEqual([[26, false]]);
    },
  );
});

describe("an in-flight resume uses the verified cursor snapshot", () => {
  // Let the real pin validate the origin passed into at(), while changing the caller's object before it resolves.
  function interceptPin() {
    let duringPin: (() => void) | undefined;
    const client: typeof efs = {
      ...efs,
      at: async (...args) => {
        const pinned = efs.at(...args);
        const mutate = duringPin;
        duringPin = undefined;
        mutate?.();
        return pinned;
      },
    };
    return {
      client,
      onNextPin: (mutate: () => void) => {
        duringPin = mutate;
      },
    };
  }

  it.each([false, true])(
    "mutating the supplied origin does not switch the pending page's block (EVERYONE=%s)",
    async (everyone) => {
      const topic = [`ev2${RUN}`, everyone ? "livepublic" : "livenamed"];
      await tag(wb, topic, 28); // Y: older, initially hidden.
      await tag(wb, topic, 29); // X: initially visible.
      await deny(wa, topic, 28);
      const { client, onNextPin } = interceptPin();
      const opts = { lens: everyone ? ([A, B, EVERYONE] as const) : [A, B], rows: 1 };
      const first = present(await topicItems(client, topic, opts));
      expect(items(first.rows)).toEqual([[29, false]]);
      const cursor = first.next;
      const suppliedBasis = cursor?.basis;
      if (!cursor || !suppliedBasis) throw new Error("expected a continuation with an origin");

      await deny(wa, topic, 29);
      await run(wa, planUntag(efs, wa, { topic, targets: [target(28)] }));
      const fresh = present(await topicItems(efs, topic, opts));
      expect(items(fresh.rows)).toEqual([[28, false]]);
      onNextPin(() =>
        Object.assign(suppliedBasis, {
          blockNumber: String(fresh.basis.blockNumber),
          blockHash: fresh.basis.blockHash,
        }),
      );

      const last = present(await topicItems(client, topic, { ...opts, cursor }));
      expect(suppliedBasis.blockHash).toBe(fresh.basis.blockHash);
      expect(last.rows).toEqual([]);
      expect(last.basis.blockHash).toBe(first.basis.blockHash);
      if (!everyone) expect(last).toMatchObject({ finished: true, coverage: "COMPLETE" });
    },
  );

  it("mutating the supplied merged list and verdict does not change the pending result", async () => {
    const { client, onNextPin } = interceptPin();
    const opts = { lens: [A], rows: 1 };
    const first = present(await topicItemsMerged(client, ITEMS, opts));
    expect(items(first.rows)).toEqual([[2, false]]);
    const cursor = first.next;
    const openList = cursor?.lists.find((l) => l.how === "self" && l.next !== null);
    if (!cursor || !openList) throw new Error("expected an unfinished list");
    onNextPin(() => {
      openList.next = null;
      cursor.vouched = false;
    });

    const last = present(await topicItemsMerged(client, ITEMS, { ...opts, cursor }));
    expect(items(last.rows)).toEqual([[1, false]]);
    expect(last).toMatchObject({ finished: true, coverage: "COMPLETE", basis: first.basis });
  });
});

describe("a cursor is sealed (S4's files/cursor-seal.ts): changed, or another client's, is CURSOR_REFUSED", () => {
  const other = createEfs({ rpcs: [fixture.rpcUrl], deployment: deployment as never });
  type Page = { status: string; next?: unknown; reason?: { code: string; detail?: string } };
  type Read = {
    first: (client: typeof efs) => Promise<Page>;
    on: (cursor: unknown) => Promise<Page>;
  };
  // Each read's first page has a next (rows: 1), in its first tier; textsAt [A] alone is a Lens-only cursor.
  const reads: Record<string, Read> = {
    "topicItems [A, everyone]": {
      first: (c) => topicItems(c, ITEMS, { lens: [A, EVERYONE], rows: 1 }) as Promise<Page>,
      on: (cursor) =>
        topicItems(efs, ITEMS, {
          lens: [A, EVERYONE],
          rows: 1,
          cursor: cursor as never,
        }) as Promise<Page>,
    },
    "topicItems [B] (no token)": {
      first: (c) => topicItems(c, ITEMS, { lens: [B], rows: 1 }) as Promise<Page>,
      on: (cursor) =>
        topicItems(efs, ITEMS, { lens: [B], rows: 1, cursor: cursor as never }) as Promise<Page>,
    },
    "textsAt [A, everyone]": {
      first: (c) => textsAt(c, THREAD, { lens: [A, EVERYONE], limit: 1 }) as Promise<Page>,
      on: (cursor) =>
        textsAt(efs, THREAD, {
          lens: [A, EVERYONE],
          limit: 1,
          cursor: cursor as never,
        }) as Promise<Page>,
    },
    "lensTagsOf [A, everyone]": {
      first: (c) => lensTagsOf(c, thing(2), { lens: [A, EVERYONE], rows: 1 }) as Promise<Page>,
      on: (cursor) =>
        lensTagsOf(efs, thing(2), {
          lens: [A, EVERYONE],
          rows: 1,
          cursor: cursor as never,
        }) as Promise<Page>,
    },
    "topicItemsMerged [A, everyone]": {
      first: (c) => topicItemsMerged(c, ITEMS, { lens: [A, EVERYONE], rows: 1 }) as Promise<Page>,
      on: (cursor) =>
        topicItemsMerged(efs, ITEMS, {
          lens: [A, EVERYONE],
          rows: 1,
          cursor: cursor as never,
        }) as Promise<Page>,
    },
  };
  const nextOf = async (r: Read, client = efs) => {
    const p = await r.first(client);
    expect(p.status, JSON.stringify(p.reason)).toBe("PRESENT");
    expect(p.next).toBeDefined();
    return JSON.parse(JSON.stringify(p.next)) as Record<string, unknown>;
  };
  const refused = (r: Page & { evidence?: { requests: number } }) => {
    expect(r).toMatchObject({ status: "UNKNOWN", reason: { code: "CURSOR_REFUSED" } });
    expect(r.reason?.detail).toMatch(/read again from the start/);
    expect(r.evidence?.requests).toBe(0); // refused before any request
  };
  const other32 = `0x${"ab".repeat(32)}`;

  for (const [name, r] of Object.entries(reads)) {
    it(`${name}: its own cursor reads on; a forged row is refused`, async () => {
      const c = await nextOf(r);
      expect((await r.on(c)).reason?.code).not.toBe("CURSOR_REFUSED");
      // A forged row: a thing the cursor says was given (seen), or where a list resumes.
      const seen = c["seen"] as string[];
      const forged =
        seen.length > 0 ? { ...c, seen: [other32, ...seen.slice(1)] } : { ...c, next: other32 };
      refused(await r.on(forged));
    });
    it(`${name}: a swapped tier is refused`, async () => {
      const c = await nextOf(r);
      refused(await r.on({ ...c, tier: c["tier"] === "everyone" ? undefined : "everyone" }));
    });
    it(`${name}: another client's cursor is refused`, async () => {
      refused(await r.on(await nextOf(r, other)));
    });
    it(`${name}: an uncloneable cursor is refused even if its visible fields match`, async () => {
      refused(await r.on(new Proxy(await nextOf(r), {})));
    });
  }

  it("a changed block (under the token) is refused; a cursor of another read is still MISUSE", async () => {
    const c = await nextOf(reads["topicItems [A, everyone]"] as Read);
    const basis = c["basis"] as Record<string, unknown>;
    refused(
      (await topicItems(efs, ITEMS, {
        lens: [A, EVERYONE],
        rows: 1,
        cursor: { ...c, basis: { ...basis, blockNumber: "1" } } as never,
      })) as Page,
    );
    await expect(
      topicItems(efs, ELSE, { lens: [A, EVERYONE], rows: 1, cursor: c as never }),
    ).rejects.toMatchObject({ code: "MISUSE" });
  });

  it("a validly sealed cursor with no origin cannot resume at the latest block", async () => {
    const read = reads["topicItems [B] (no token)"] as Read;
    const { seal: _seal, basis: _basis, ...legacy } = await nextOf(read);
    refused(await read.on(seal(efs, legacy)));
  });

  it("a continuation cannot ignore an explicit bound its origin does not satisfy", async () => {
    const opts = { lens: [B], rows: 1 };
    const first = present(await topicItems(efs, ITEMS, opts));
    if (!first.next) throw new Error("the first page has a continuation");
    const { blockNumber, blockHash } = first.basis;
    const continuation = { ...opts, cursor: first.next };
    await rpc("evm_mine", []);
    refused(
      await topicItems(efs, ITEMS, { ...continuation, atLeast: { blockNumber: blockNumber + 1n } }),
    );
    refused(
      await topicItems(efs, ITEMS, {
        ...continuation,
        atLeast: { blockNumber, blockHash: other32 as Hex },
      }),
    );
    // An earlier numeric minimum is satisfied. An earlier hash is not attested by the cursor's origin check.
    refused(
      await topicItems(efs, ITEMS, {
        ...continuation,
        atLeast: { blockNumber: blockNumber - 1n, blockHash: other32 as Hex },
      }),
    );
    await expect(
      topicItems(efs, ITEMS, { ...continuation, atLeast: { blockNumber: -1n } }),
    ).rejects.toMatchObject({ code: "MISUSE" });
    for (const atLeast of [{ blockNumber, blockHash }, { blockNumber: blockNumber - 1n }]) {
      const last = present(await topicItems(efs, ITEMS, { ...continuation, atLeast }));
      expect(last.basis.blockHash).toBe(blockHash);
    }
  });
});

describe("a stranger's odd statement never breaks a read under the token (rule 1, the S4 review)", () => {
  // What a TAG may name is not checked by any validator but the place (a registered topic or a home, final validator
  // code 9) and target = role (code 14): a stranger may tag an address or a record of another Type (an id nothing has
  // too, though this SDK's planner refuses to write one: TARGET_ABSENT). Neither is a text: skipped and counted in
  // `other`, never a fault, never UNKNOWN.
  beforeAll(async () => {
    await run(
      wb,
      planTag(efs, wb, {
        topic: ODD,
        targets: [
          { kind: "address", address: addr(30) },
          { kind: "topic", id: pathId(topicTypesOf(efs.deployment), ITEMS) },
        ],
      }),
    );
    await run(wa, planTextTag(efs, wa, { topic: ODD, text: `ann odd ${RUN}` }));
  });

  it("textsAt: A's text, then the stranger's odd things skipped and counted; every page answers", async () => {
    const { pages, rows } = await walk(
      () => textsAt(efs, ODD, { lens: [A, EVERYONE] }),
      (next) => textsAt(efs, ODD, { lens: [A, EVERYONE], cursor: next }),
    );
    expect(rows.map((r) => r.text)).toEqual([`ann odd ${RUN}`]);
    expect(pages.reduce((n, p) => n + (p.status === "PRESENT" ? p.other : 0), 0)).toBe(2);
    expect(pages.at(-1)).toMatchObject({ status: "PRESENT", finished: true });
  });

  it("topicItems: the odd things are rows of their kinds, from everyone", async () => {
    const { rows } = await walk(
      () => topicItems(efs, ODD, { lens: [A, EVERYONE] }),
      (next) => topicItems(efs, ODD, { lens: [A, EVERYONE], cursor: next }),
    );
    expect(rows.map((r) => [r.kind, r.fromEveryone === true])).toEqual([
      ["record", false],
      ["topic", true],
      ["address", true],
    ]);
  });
});
