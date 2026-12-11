// SPDX-License-Identifier: MIT
// topicItemsMerged on a real chain (tag spec 3.5): a topic's items with its Lens's synonyms, merged newest first on
// the global binding ordinal, one row per thing (the newest filing that shows, naming its list), across pages; a
// Lens author's "not this" at the viewed topic hiding a row that came through a synonym (spec 3.1's one walk, asked
// of lens[0..decider], or the whole Lens for the public tier), with a hidden row never marked seen; synonyms only from
// the Lens; word swaps of a multi-word path (registered paths, nearest first, last word first under the cap); and a
// synonym list that can't be read named in `missing`. Three accounts of anvil's public development mnemonic (indexes
// 24, 25 and 26, used by no other test file).
import { readFileSync } from "node:fs";
import { decodeFunctionData, decodeFunctionResult, encodeFunctionResult } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { createWriter, memoryJournal } from "../../src/actions/index.ts";
import { createEfs, EVERYONE } from "../../src/client.ts";
import type { Address, Hex, PrincipalId } from "../../src/core/hex.ts";
import {
  topicEveryoneReaderAbi,
  topicLookupReaderAbi,
  topicMineReaderAbi,
} from "../../src/generated/abis.ts";
import {
  homeId,
  type MergedCursor,
  type MergedPage,
  pathId,
  planDeny,
  planSame,
  planTag,
  topicItems,
  topicItemsMerged,
  topicTypesOf,
} from "../../src/tags/index.ts";
import { recordingFetch } from "../../src/testing/index.ts";
import { type Edit, sel, tampered, tamperedCalls } from "./tamper.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8"));
const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });

/** The same deployment on another chain id: one ledger address serves every chain (CREATE3), so cursors carry the chain. */
const otherChain = createEfs({
  rpcs: [fixture.rpcUrl],
  deployment: {
    ...deployment,
    chainId: Number((deployment as unknown as { chainId: number }).chainId) + 1,
  },
});
const MNEMONIC = "test test test test test test test test test test test junk";
const ella = mnemonicToAccount(MNEMONIC, { addressIndex: 24 });
const finn = mnemonicToAccount(MNEMONIC, { addressIndex: 25 });
const gus = mnemonicToAccount(MNEMONIC, { addressIndex: 26 });
const T = topicTypesOf(efs.deployment);
const journal = memoryJournal();
const writerFor = (account: typeof ella) =>
  createWriter(efs, { authorizer: { kind: "local", profile: "direct", account }, journal });
type W = Awaited<ReturnType<typeof writerFor>>;
let we: W;
let wf: W;
let wg: W;
let E: PrincipalId;
let F: PrincipalId;
let G: PrincipalId;
const lens = (...ps: PrincipalId[]) => ({ principals: ps });

const rpc = async (method: string, params: unknown[]) => {
  await fetch(fixture.rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
};
const run = async (w: W, planned: Promise<unknown>) => {
  const p = (await planned) as { status: string; parts?: unknown[] };
  if (p.status !== "PLANNED")
    throw new Error(
      `not planned: ${JSON.stringify(p, (_k, v) => (typeof v === "bigint" ? `${v}` : v))}`,
    );
  expect((await w.runSequence(p.parts as never)).state).toBe("COMPLETE");
};
/** A thing: an address no other test files (the tag needs no record). */
const addr = (n: number) => `0x${"e1".repeat(18)}${n.toString(16).padStart(4, "0")}` as Address;
const thing = (n: number) => homeId(addr(n));
const tag = (w: W, topic: string[], n: number) =>
  run(w, planTag(efs, w, { topic, targets: [{ kind: "address", address: addr(n) }] }));
const deny = (w: W, topic: string[], n: number) =>
  run(w, planDeny(efs, w, { topic, targets: [{ kind: "address", address: addr(n) }] }));
const same = (w: W, topic: string[], other: string[]) => run(w, planSame(efs, w, { topic, other }));
const present = (p: MergedPage) => {
  if (p.status !== "PRESENT") throw new Error(`${p.status}: ${p.reason.detail}`);
  return p;
};
const rowsOf = (p: MergedPage) => present(p).rows.map((r) => [r.thing, r.via.how]);
type Present = Extract<MergedPage, { status: "PRESENT" }>;
/** Every PRESENT page of a listing; an everyone-tier page that found nothing (UNKNOWN UNFINISHED) reads on. */
const all = async (
  first: () => Promise<MergedPage>,
  more: (next: never) => Promise<MergedPage>,
) => {
  const pages: Present[] = [];
  let p = await first();
  for (let i = 0; i < 80; i++) {
    if (p.status === "PRESENT") {
      pages.push(p);
      if (p.finished) break;
      p = await more(p.next as never);
    } else if (p.reason.code === "UNFINISHED")
      p = await more((p.reason as unknown as { next: never }).next);
    else throw new Error(`${p.status}: ${p.reason.detail}`);
  }
  return { pages, rows: pages.flatMap((x) => x.rows) };
};
/** A Lens of these authors, then everyone (the token). */
const ev = (...ps: PrincipalId[]) => ({ principals: [...ps, EVERYONE] as const });
/** Every page at a place under a Lens: its rows, and a count summed over the pages. */
const merged = async (place: string[], o: Parameters<typeof topicItemsMerged>[2] = {}) => {
  const r = await all(
    () => topicItemsMerged(efs, place, o),
    (next) => topicItemsMerged(efs, place, { ...o, cursor: next }),
  );
  const sum = (k: keyof Present["counts"]) => r.pages.reduce((n, x) => n + x.counts[k], 0);
  return { ...r, sum, last: r.pages[r.pages.length - 1] as Present };
};
const rowsOfAll = (rows: readonly { thing: Hex; via: { how: string } }[]) =>
  rows.map((r) => [r.thing, r.via.how]);

beforeAll(async () => {
  for (const a of [ella, finn, gus])
    await rpc("anvil_setBalance", [a.address, "0x56bc75e2d63100000"]);
  we = await writerFor(ella);
  wf = await writerFor(finn);
  wg = await writerFor(gus);
  E = we.principal;
  F = wf.principal;
  G = wg.principal;
});

describe("topicItemsMerged (fixture)", () => {
  it("merges a topic and its Lens synonyms newest first, and every row names the list it came from", async () => {
    await tag(we, ["ma1"], 1);
    await tag(we, ["ma2"], 2);
    await same(we, ["ma1"], ["ma2"]);
    await tag(we, ["ma1"], 3);
    await tag(we, ["ma2"], 4);
    // The Lens alone, and the Lens then everyone (Ella's rows all come from the Lens tier).
    for (const l of [lens(E), ev(E)]) {
      const { rows, pages, last } = await merged(["ma1"], { lens: l });
      expect(rowsOfAll(rows)).toEqual([
        [thing(4), "same"],
        [thing(3), "self"],
        [thing(2), "same"],
        [thing(1), "self"],
      ]);
      expect(rows[0]?.via).toEqual({ place: pathId(T, ["ma2"]), how: "same", hops: 1 });
      expect(pages[0]?.lists.map((x) => [x.place, x.how])).toEqual([
        [pathId(T, ["ma1"]), "self"],
        [pathId(T, ["ma2"]), "same"],
      ]);
      for (const x of pages) expect(x.missing).toEqual([]);
      expect(last.complete).toBe(true);
      expect(last.finished).toBe(true);
      expect(rows.every((r) => r.kind === "address")).toBe(true);
    }
  });

  it("one row per thing: the newest filing that shows wins, and a later sighting is a repeat", async () => {
    await same(we, ["mb1"], ["mb2"]);
    await tag(we, ["mb1"], 10);
    await tag(we, ["mb2"], 10);
    const page = present(await topicItemsMerged(efs, ["mb1"], { lens: lens(E) }));
    expect(rowsOf(page)).toEqual([[thing(10), "same"]]);
    expect(page.dedup).toEqual({ state: "COMPLETE", dropped: 1 });
  });

  it("pages through the merge with a cursor: the same rows in the same order, never repeated", async () => {
    await same(we, ["mc1"], ["mc2"]);
    for (let n = 20; n < 26; n++) await tag(we, [n % 2 ? "mc1" : "mc2"], n);
    const one = present(await topicItemsMerged(efs, ["mc1"], { lens: lens(E) }));
    const { pages, rows } = await all(
      () => topicItemsMerged(efs, ["mc1"], { lens: lens(E), rows: 1 }),
      (next) => topicItemsMerged(efs, ["mc1"], { lens: lens(E), rows: 1, cursor: next }),
    );
    expect(rows.map((r) => r.thing)).toEqual(one.rows.map((r) => r.thing));
    expect(rows.map((r) => r.thing)).toEqual([25, 24, 23, 22, 21, 20].map(thing));
    expect(pages.length).toBeGreaterThan(5);
    for (const p of pages.slice(0, -1)) expect(p.finished).toBe(false);
    // A resumed list re-reads its last call: what was decided before is left out, never counted as a repeat.
    expect(pages.every((p) => p.dedup.dropped === 0)).toBe(true);
    // Two rows a page: each list returns two, one of each is shown, and the resumed list re-reads the one shown.
    const two = await all(
      () => topicItemsMerged(efs, ["mc1"], { lens: lens(E), rows: 2 }),
      (next) => topicItemsMerged(efs, ["mc1"], { lens: lens(E), rows: 2, cursor: next }),
    );
    expect(two.rows.map((r) => r.thing)).toEqual([25, 24, 23, 22, 21, 20].map(thing));
    expect(two.pages.every((p) => p.dedup.dropped === 0)).toBe(true);
  });

  it("the merge waits for a list that may still hold a newer row: padding ahead of it never reorders the merge", async () => {
    // In ordinal order: /mi2 gets 93, /mi1 gets 95, then two of Gus's lone negatives at /mi1 (entries nobody says
    // yes to), /mi2 gets 97, /mi1 gets 98. With 2 entries a list, /mi1 reads 98 and a negative (its floor is 98, and
    // 95 is unread), while /mi2 reads 97 and 93: 97 and 93 must wait for /mi1 to reach 95. Finn files them, so
    // Ella's Lens then everyone reads them in the everyone tier (the everyone reader, through Ella's synonyms).
    await same(we, ["mi1"], ["mi2"]);
    await tag(wf, ["mi2"], 93);
    await tag(wf, ["mi1"], 95);
    await deny(wg, ["mi1"], 94);
    await deny(wg, ["mi1"], 96);
    await tag(wf, ["mi2"], 97);
    await tag(wf, ["mi1"], 98);
    const { pages, rows } = await merged(["mi1"], { lens: ev(E), entries: 4 });
    expect(rows.map((r) => r.thing)).toEqual([98, 97, 95, 93].map(thing));
    expect(pages.filter((p) => p.tier === "everyone").length).toBeGreaterThan(1);
  });

  it("a 'not this' at another synonym hides only that synonym's own row", async () => {
    await same(we, ["md1"], ["md2"]);
    await same(we, ["md1"], ["md3"]);
    await deny(we, ["md2"], 30);
    await tag(wf, ["md2"], 30);
    await tag(we, ["md3"], 30);
    // Ella then everyone: Ella's own /md3 row; Finn's /md2 row is hidden by Ella's "not this" there.
    const { rows, sum } = await merged(["md1"], { lens: ev(E) });
    expect(rowsOfAll(rows)).toEqual([[thing(30), "same"]]);
    expect(rows[0]?.via.place).toBe(pathId(T, ["md3"]));
    expect(sum("hiddenAtViewed")).toBe(0);
  });

  it("a 'not this' at the viewed topic hides a row from a synonym, asked of lens[0..decider] only", async () => {
    await same(we, ["me1"], ["me2"]);
    // x: Ella (lens 0) says "not this" at /me1; Finn (lens 1) files it at /me2. Finn decides the /me2 row, so
    // lens[0..1] is asked at /me1: Ella's "not this" hides it.
    await deny(we, ["me1"], 40);
    await tag(wf, ["me2"], 40);
    // y: Ella files it at /me2 (she decides that row), and Finn says "not this" at /me1: only lens[0..0] is asked,
    // so Ella's own yes beats a later Lens author's "not this".
    await tag(we, ["me2"], 41);
    await deny(wf, ["me1"], 41);
    for (const l of [lens(E, F), ev(E, F)]) {
      const { rows, sum } = await merged(["me1"], { lens: l });
      expect(rowsOfAll(rows)).toEqual([[thing(41), "same"]]);
      expect(sum("hiddenAtViewed")).toBe(1);
    }
    // The plain read of /me2 still shows both: the check is the merged view's, at the viewed topic.
    const plain = await topicItems(efs, ["me2"], { lens: lens(E, F) });
    expect(plain.status === "PRESENT" && plain.rows.map((r) => r.thing).sort()).toEqual(
      [thing(40), thing(41)].sort(),
    );
  });

  it("a row hidden at the viewed topic is never marked seen: an older filing that shows still appears", async () => {
    await same(we, ["mf1"], ["mf2"]);
    await same(we, ["mf1"], ["mf3"]);
    await deny(wf, ["mf1"], 50);
    await tag(we, ["mf2"], 50); // older, decided by Ella (lens 0): shown
    await tag(wf, ["mf3"], 50); // newer, decided by Finn (lens 1): Finn's own "not this" at /mf1 hides it
    const page = present(await topicItemsMerged(efs, ["mf1"], { lens: lens(E, F) }));
    expect(rowsOf(page)).toEqual([[thing(50), "same"]]);
    expect(page.rows[0]?.via.place).toBe(pathId(T, ["mf2"]));
    expect(page.counts.hiddenAtViewed).toBe(1);
    expect(page.dedup.dropped).toBe(0);
  });

  it("an earlier author's yes AT the viewed topic beats a later author's 'not this' there: the thing shows through its own list", async () => {
    // Ella (lens 0) files t at /mn1, then Finn (lens 1) says "not this" at /mn1 and files t at /mn2 (the newest).
    // The /mn2 row is decided by Finn, so lens[0..1] is asked at /mn1: Finn's MASKED head hides that row. It is not
    // marked seen, so the older /mn1 row, where the Lens law gives Ella's yes, still shows: spec 3.1's answer.
    await same(we, ["mn1"], ["mn2"]);
    await tag(we, ["mn1"], 110);
    await deny(wf, ["mn1"], 110);
    await tag(wf, ["mn2"], 110);
    for (const l of [lens(E, F), ev(E, F)]) {
      const { rows, sum, pages } = await merged(["mn1"], { lens: l });
      expect(rowsOfAll(rows)).toEqual([[thing(110), "self"]]);
      expect(rows[0]?.decider).toMatchObject({ kind: "lens", index: 0, author: E });
      expect(sum("hiddenAtViewed")).toBe(1);
      expect(pages.every((p) => p.dedup.dropped === 0)).toBe(true);
    }
  });

  it("the everyone tier: a public-tier row from a synonym is asked of the whole Lens at the viewed topic", async () => {
    await same(we, ["mg1"], ["mg2"]);
    await tag(wg, ["mg2"], 60); // Gus is in nobody's Lens: the public tier
    await tag(wg, ["mg2"], 61);
    await deny(we, ["mg1"], 60);
    const { rows, sum } = await merged(["mg1"], { lens: ev(E) });
    expect(rowsOfAll(rows)).toEqual([[thing(61), "same"]]);
    expect(rows[0]?.decider).toEqual({ kind: "public" });
    expect(rows[0]?.fromEveryone).toBe(true);
    expect(sum("hiddenAtViewed")).toBe(1);
  });

  it("the nobody-here shortcut trusts only a COMPLETE zero: any other coverage asks the heads", async () => {
    // Reuses /me1 (Ella's "not this" of x at /me1, Finn's x at /me2). The count says nobody stated anything at
    // (/me1, x): with PARTIAL coverage the heads are asked anyway, and Ella's "not this" still hides the row.
    const countSays = (coverage: number) =>
      createEfs({
        rpcs: [fixture.rpcUrl],
        deployment,
        fetch: tampered({
          [sel(topicLookupReaderAbi, "authorCount")]: (result) => {
            const out = decodeFunctionResult({
              abi: topicLookupReaderAbi,
              functionName: "authorCount",
              data: result,
            }) as unknown as unknown[];
            return encodeFunctionResult({
              abi: topicLookupReaderAbi,
              functionName: "authorCount",
              result: [out[0], coverage, 0n, 0n] as never,
            }) as Hex;
          },
        }),
      });
    const partial = present(await topicItemsMerged(countSays(2), ["me1"], { lens: lens(E, F) }));
    expect(rowsOf(partial)).toEqual([[thing(41), "same"]]);
    // A COMPLETE zero is the index vouching that nobody is there: no heads are asked, so x shows.
    const complete = present(await topicItemsMerged(countSays(3), ["me1"], { lens: lens(E, F) }));
    expect(
      rowsOf(complete)
        .map(([t]) => t)
        .sort(),
    ).toEqual([thing(40), thing(41)].sort());
  });

  it("synonyms come only from the Lens: a stranger's 'same' merges nothing into the view", async () => {
    await same(wg, ["mh1"], ["mh2"]);
    await tag(wg, ["mh2"], 70);
    for (const l of [lens(E), ev(E), ev()]) {
      const { rows, pages } = await merged(["mh1"], { lens: l });
      for (const p of pages) expect(p.lists.map((x) => x.how)).toEqual(["self"]);
      expect(rows).toEqual([]);
    }
    const withGus = present(await topicItemsMerged(efs, ["mh1"], { lens: lens(E, G) }));
    expect(rowsOf(withGus)).toEqual([[thing(70), "same"]]);
  });

  it("word swaps: a multi-word path takes its words' synonyms, registered paths only, nearest first, last word first", async () => {
    await same(we, ["mcarz"], ["mcar"]);
    await same(we, ["mtsl"], ["mtslz"]);
    await same(we, ["mtsl"], ["mtslq"]); // /mcarz/mtslq and /mcar/mtslq are never registered: no lists
    await tag(we, ["mcarz", "mtsl"], 80); // the viewed topic
    await tag(we, ["mcar", "mtsl"], 81); // one swap (the first word)
    await tag(we, ["mcarz", "mtslz"], 82); // one swap (the last word)
    await tag(we, ["mcar", "mtslz"], 83); // two swaps
    const page = present(await topicItemsMerged(efs, ["mcarz", "mtsl"], { lens: lens(E) }));
    expect(page.lists.map((l) => [l.place, l.how, l.hops])).toEqual([
      [pathId(T, ["mcarz", "mtsl"]), "self", 0],
      [pathId(T, ["mcarz", "mtslz"]), "swap", 1],
      [pathId(T, ["mcar", "mtsl"]), "swap", 1],
      [pathId(T, ["mcar", "mtslz"]), "swap", 2],
    ]);
    expect(rowsOf(page)).toEqual([
      [thing(83), "swap"],
      [thing(82), "swap"],
      [thing(81), "swap"],
      [thing(80), "self"],
    ]);
    // Under a cap of two lists, the last word's swap is kept, and the cut is reported.
    const capped = present(
      await topicItemsMerged(efs, ["mcarz", "mtsl"], {
        lens: lens(E),
        synonyms: { maxLists: 2 },
      }),
    );
    expect(capped.lists.map((l) => l.place)).toEqual([
      pathId(T, ["mcarz", "mtsl"]),
      pathId(T, ["mcarz", "mtslz"]),
    ]);
    expect(capped.synonyms.limited).toBe(true);
    expect(capped.complete).toBe(false);
    // One hop allowed: the two-swap path is left out.
    const near = present(
      await topicItemsMerged(efs, ["mcarz", "mtsl"], {
        lens: lens(E),
        synonyms: { maxHops: 1 },
      }),
    );
    expect(near.lists.map((l) => l.hops)).toEqual([0, 1, 1]);
    // The swap walk is a raisable default (PM 2026-12-08): walked short, the set says it was cut.
    expect(page.synonyms.limited).toBe(false);
    const short = present(
      await topicItemsMerged(efs, ["mcarz", "mtsl"], {
        lens: lens(E),
        synonyms: { swapWalk: 1 },
      }),
    );
    expect(short.synonyms.limited).toBe(true);
    expect(short.complete).toBe(false);
  });

  it("a place reached both ways is listed at its fewest hops: a one-word swap beats a two-hop 'same'", async () => {
    // /mj1/mjx = /mk1/mk2 = /mj1/mjy (paths, 2 hops), and mjx = mjy (words): /mj1/mjy is one swap away.
    await same(we, ["mjx"], ["mjy"]);
    await same(we, ["mj1", "mjx"], ["mk1", "mk2"]);
    await same(we, ["mk1", "mk2"], ["mj1", "mjy"]);
    const page = present(await topicItemsMerged(efs, ["mj1", "mjx"], { lens: lens(E) }));
    expect(page.lists.map((l) => [l.place, l.how, l.hops])).toEqual([
      [pathId(T, ["mj1", "mjx"]), "self", 0],
      [pathId(T, ["mk1", "mk2"]), "same", 1],
      [pathId(T, ["mj1", "mjy"]), "swap", 1],
    ]);
  });

  it("a synonym list the chain refuses is named in `missing`, and the rest still shows; the topic's own refused is the page's", async () => {
    // Reuses /ma1 and /ma2. The refusal a sound reader gives a list is UNKNOWN (the index can't vouch for it); one it
    // can't give this query (LIMIT_EXCEEDED) is the endpoint's fault and fails over (read-validation audit).
    const refuse = (place: Hex, status = 1) => {
      const edit: Edit = (result) => {
        const out = decodeFunctionResult({
          abi: topicMineReaderAbi,
          functionName: "mine",
          data: result,
        }) as unknown as [Record<string, unknown>, Record<string, unknown>[]];
        if (!out[1].some((r) => String(r["topic"]).toLowerCase() === place)) return result;
        const q = out[0]["q"] as Record<string, unknown>;
        return encodeFunctionResult({
          abi: topicMineReaderAbi,
          functionName: "mine",
          result: [{ ...out[0], q: { ...q, status } }, out[1]] as never,
        }) as Hex;
      };
      return createEfs({
        rpcs: [fixture.rpcUrl],
        deployment,
        fetch: tampered({ [sel(topicMineReaderAbi, "mine")]: edit }),
      });
    };
    const synonymRefused = present(
      await topicItemsMerged(refuse(pathId(T, ["ma2"])), ["ma1"], { lens: lens(E) }),
    );
    expect(rowsOf(synonymRefused)).toEqual([
      [thing(3), "self"],
      [thing(1), "self"],
    ]);
    expect(synonymRefused.missing).toMatchObject([
      {
        place: pathId(T, ["ma2"]),
        how: "same",
        status: "UNKNOWN",
        reason: { code: "NOT_YET_DECIDABLE" },
      },
    ]);
    expect(synonymRefused.complete).toBe(false);
    expect(synonymRefused.coverage).toBe("PARTIAL");
    expect(synonymRefused.finished).toBe(true);
    expect(
      await topicItemsMerged(refuse(pathId(T, ["ma1"])), ["ma1"], { lens: lens(E) }),
    ).toMatchObject({ status: "UNKNOWN", reason: { code: "NOT_YET_DECIDABLE" } });
    // LIMIT_EXCEEDED on a synonym's list: the endpoint's fault, the whole read fails over (never a missing list)
    expect(
      await topicItemsMerged(refuse(pathId(T, ["ma2"]), 12), ["ma1"], {
        lens: lens(E),
      }),
    ).toMatchObject({ status: "UNKNOWN", reason: { code: "RPC_ERROR", retry: "transient" } });

    // A cursor carries a missing list on (never retried in the listing). One from an earlier pack could name it
    // INVALID (the endpoint-fault refusals of then); resumed, it is UNKNOWN, as every missing list now is.
    const refusing = refuse(pathId(T, ["ma2"]));
    const first = present(await topicItemsMerged(refusing, ["ma1"], { lens: lens(E), rows: 1 }));
    const cursor = first.next as MergedCursor;
    expect(cursor.lists.map((l) => l.missing?.status ?? null)).toEqual([null, "UNKNOWN"]);
    // A cursor edited to say what an earlier pack's said (INVALID) fails its seal: read again from the start.
    const earlier = {
      ...cursor,
      lists: cursor.lists.map((l) =>
        l.missing
          ? {
              ...l,
              missing: {
                status: "INVALID",
                reason: { code: "LIMIT_EXCEEDED", retry: "never" },
              },
            }
          : l,
      ),
    } as unknown as MergedCursor;
    expect(
      await topicItemsMerged(refusing, ["ma1"], { lens: lens(E), cursor: earlier }),
    ).toMatchObject({
      status: "UNKNOWN",
      reason: { code: "CURSOR_REFUSED" },
    });
    // The cursor as it was given resumes with the list still missing, UNKNOWN (never retried in the listing).
    const resumed = present(await topicItemsMerged(refusing, ["ma1"], { lens: lens(E), cursor }));
    expect(resumed.missing).toMatchObject([
      { place: pathId(T, ["ma2"]), status: "UNKNOWN", reason: { retry: "transient" } },
    ]);
  });

  it("a list whose entries do not strictly fall is the endpoint's fault: UNKNOWN, never a row", async () => {
    const swapped = createEfs({
      rpcs: [fixture.rpcUrl],
      deployment,
      fetch: tampered({
        [sel(topicMineReaderAbi, "mine")]: (result) => {
          const out = decodeFunctionResult({
            abi: topicMineReaderAbi,
            functionName: "mine",
            data: result,
          }) as unknown as [unknown, unknown[]];
          return encodeFunctionResult({
            abi: topicMineReaderAbi,
            functionName: "mine",
            result: [out[0], [...out[1]].reverse()] as never,
          }) as Hex;
        },
      }),
    });
    expect(await topicItemsMerged(swapped, ["ma1"], { lens: lens(E) })).toMatchObject({
      status: "UNKNOWN",
    });
  });

  it("kinds filter the merged rows too, counting what they leave out", async () => {
    const page = present(
      await topicItemsMerged(efs, ["ma1"], { lens: lens(E), kinds: ["folder"] }),
    );
    expect(page.rows).toEqual([]);
    expect(page.counts.filtered).toBe(4);
    expect(page.finished).toBe(true);
  });

  it("a hand-built Lens that repeats a principal is read once: no reader sees the repeat", async () => {
    await same(we, ["mo1"], ["mo2"]);
    await tag(we, ["mo1"], 120);
    await tag(we, ["mo2"], 121);
    const rec = recordingFetch(fetch as never);
    const traced = createEfs({ rpcs: [fixture.rpcUrl], deployment, fetch: rec.fetch });
    const upper = `0x${E.slice(2).toUpperCase()}` as PrincipalId;
    const twice = { principals: [E, F, upper, E] };
    const merged = present(await topicItemsMerged(traced, ["mo1"], { lens: twice }));
    const plain = await topicItems(traced, ["mo1"], { lens: twice });
    expect(plain.status).toBe("PRESENT");
    const lenses = rec.calls
      .flatMap((c) => (Array.isArray(c.request) ? c.request : [c.request]))
      .filter((r: { method?: string }) => r.method === "eth_call")
      .map((r: { params: [{ data: Hex }] }) => r.params[0].data)
      .filter((d) => d.startsWith(sel(topicMineReaderAbi, "mine")))
      .map(
        (d) => (decodeFunctionData({ abi: topicMineReaderAbi, data: d }).args[0] as Hex[]).length,
      );
    expect(lenses.length).toBeGreaterThan(1);
    expect(new Set(lenses)).toEqual(new Set([2]));
    expect(merged.rows.map((r) => r.thing)).toEqual([121, 120].map(thing));
  });

  it("MISUSE: Raw (no Lens, so no synonyms), a home, and a cursor from another listing", async () => {
    await expect(
      topicItemsMerged(efs, ["ma1"], { view: "raw", lens: lens(E) } as never),
    ).rejects.toMatchObject({ code: "MISUSE" });
    await expect(
      topicItemsMerged(efs, { kind: "home", address: ella.address }, { lens: lens(E) }),
    ).rejects.toMatchObject({ code: "MISUSE" });
    const first = present(await topicItemsMerged(efs, ["mc1"], { lens: lens(E), rows: 1 }));
    await expect(
      topicItemsMerged(efs, ["ma1"], { lens: lens(E), cursor: first.next as never }),
    ).rejects.toMatchObject({ code: "MISUSE" });
    // Another chain's client: another client's cursor, refused by its seal before its query (the merged query is
    // made from the cursor's own lists, so it is checked once the seal holds).
    expect(
      await topicItemsMerged(otherChain, ["mc1"], {
        lens: lens(E),
        cursor: first.next as never,
      }),
    ).toMatchObject({
      status: "UNKNOWN",
      reason: { code: "CURSOR_REFUSED" },
      evidence: { requests: 0 },
    });
    await expect(
      topicItemsMerged(efs, ["mc1"], { lens: ev(E), cursor: first.next as never }),
    ).rejects.toMatchObject({ code: "MISUSE" });
    // `view` is gone: Mine and Everyone are the Lens's to decide.
    for (const view of ["mine", "everyone"])
      await expect(
        topicItemsMerged(efs, ["ma1"], { view, lens: lens(E) } as never),
      ).rejects.toMatchObject({ code: "MISUSE" });
  });
});

type Info = Record<string, unknown>;
type Row = Record<string, unknown>;
/** The fixture behind a fetch that rewrites one place's topic-reader replies: `f(info, rows, n)` for its nth call. */
const forgeList = (
  view: "mine" | "everyone",
  place: Hex,
  f: (info: Info, rows: Row[], n: number) => [Info, Row[]] | null,
) => {
  const abi = view === "mine" ? topicMineReaderAbi : topicEveryoneReaderAbi;
  let n = 0;
  return createEfs({
    rpcs: [fixture.rpcUrl],
    deployment,
    fetch: tamperedCalls((data, result) => {
      if (!data.startsWith(sel(abi, view))) return null;
      const args = decodeFunctionData({ abi, data } as never).args as unknown[];
      const at = (view === "mine" ? args[1] : (args[0] as { place: Hex }).place) as Hex;
      if (at.toLowerCase() !== place) return null;
      const [info, rows] = decodeFunctionResult({
        abi,
        functionName: view,
        data: result,
      } as never) as unknown as [Info, Row[]];
      const out = f(info, [...rows], n++);
      return out
        ? (encodeFunctionResult({ abi, functionName: view, result: out } as never) as Hex)
        : null;
    }),
  });
};

describe("the reader frontier (fixture)", () => {
  // /mp1 and /mp2 are the same to Ella. In ordinal order: Finn files 130 at /mp2, Gus's four lone negatives pad
  // /mp2 (131 to 134: entries nobody says yes to), then Finn files 135 and 136 at /mp1. Read under Ella then everyone:
  // Ella has no rows here, so her Lens tier ends on its first page, and these are the everyone tier's (the everyone
  // reader, with Ella as its lens, through her synonym): each read starts from that tier's cursor.
  const mp1 = () => pathId(T, ["mp1"]);
  const mp2 = () => pathId(T, ["mp2"]);
  let intoEveryone: MergedCursor;
  // A cursor is its client's own (sealed): a forged client reads its own Lens tier first (its everyone reader is the
  // only one forged, so that page is honest), and reads on into everyone from there.
  const intoEveryoneOf = async (e: ReturnType<typeof createEfs>) =>
    present(await topicItemsMerged(e, ["mp1"], { lens: ev(E) })).next as MergedCursor;
  const intoEveryoneItemsOf = async (e: ReturnType<typeof createEfs>) => {
    const t = await topicItems(e, ["mp1"], { lens: ev(E) });
    return t.status === "PRESENT" ? t.next : undefined;
  };
  // A fault is the endpoint's: UNKNOWN, and never the cursor refused (which would pass for the wrong reason).
  const fault = (r: unknown) => {
    expect(r).toMatchObject({ status: "UNKNOWN" });
    expect((r as { reason: { code: string } }).reason.code).not.toBe("CURSOR_REFUSED");
  };
  beforeAll(async () => {
    await same(we, ["mp1"], ["mp2"]);
    await tag(wf, ["mp2"], 130);
    for (let n = 131; n < 135; n++) await deny(wg, ["mp2"], n);
    await tag(wf, ["mp1"], 135);
    await tag(wf, ["mp1"], 136);
    const m = present(await topicItemsMerged(efs, ["mp1"], { lens: ev(E) }));
    expect(m).toMatchObject({ tier: "lens", rows: [], finished: false });
    intoEveryone = m.next as MergedCursor;
    const t = await topicItems(efs, ["mp1"], { lens: ev(E) });
    expect(t).toMatchObject({ tier: "lens", rows: [], finished: false });
  });

  it("a padded synonym list no longer holds the merge back: its frontier moves the floor with no rows", async () => {
    // Two entries a list: /mp2 reads two negatives and no row, but its frontier (the next unread entry) is below
    // 135, so /mp1's rows are decided on the first page.
    const o = { lens: ev(E), entries: 4 };
    const first = present(await topicItemsMerged(efs, ["mp1"], { ...o, cursor: intoEveryone }));
    expect(first.rows.map((r) => r.thing)).toEqual([136, 135].map(thing));
    const { rows } = await all(
      () => topicItemsMerged(efs, ["mp1"], { ...o, cursor: intoEveryone }),
      (next) => topicItemsMerged(efs, ["mp1"], { ...o, cursor: next }),
    );
    expect(rows.map((r) => r.thing)).toEqual([136, 135, 130].map(thing));
  });

  it("a refused page carries frontier 0 and never ends a list: the synonym is missing, not finished", async () => {
    const refused = forgeList("everyone", mp2(), (info, rows) => [
      { ...info, q: { ...(info["q"] as Info), status: 1 }, scanStatus: 1, frontier: 0n },
      rows,
    ]);
    const page = present(
      await topicItemsMerged(refused, ["mp1"], {
        lens: ev(E),
        cursor: await intoEveryoneOf(refused),
      }),
    );
    expect(rowsOf(page)).toEqual([
      [thing(136), "self"],
      [thing(135), "self"],
    ]);
    expect(page.missing.map((m) => [m.place, m.status])).toEqual([[mp2(), "UNKNOWN"]]);
    expect(page.complete).toBe(false);
  });

  it("a frontier that breaks the page laws is the endpoint's fault: UNKNOWN, never rows", async () => {
    const reads = [
      async (e: ReturnType<typeof createEfs>, o: object) =>
        topicItems(e, ["mp1"], {
          lens: ev(E),
          cursor: (await intoEveryoneItemsOf(e)) as never,
          ...o,
        }),
      async (e: ReturnType<typeof createEfs>, o: object) =>
        topicItemsMerged(e, ["mp1"], { lens: ev(E), cursor: await intoEveryoneOf(e), ...o }),
    ];
    for (const read of reads) {
      // 0 on a page that is not the end (one entry a page: /mp1 does not end on the first).
      const zero = forgeList("everyone", mp1(), (info, rows) =>
        Number(info["scanStatus"]) === 1 ? null : [{ ...info, frontier: 0n }, rows],
      );
      fault(await read(zero, { entries: 1 }));
      // At or above a row of its own page.
      const above = forgeList("everyone", mp1(), (info, rows) =>
        rows.length
          ? [{ ...info, frontier: BigInt(rows[0]?.["bindingOrdinal"] as bigint) }, rows]
          : null,
      );
      fault(await read(above, { entries: 1 }));
      // Not 0 at the end.
      const atEnd = forgeList("everyone", mp1(), (info, rows) =>
        Number(info["scanStatus"]) === 1 ? [{ ...info, frontier: 7n }, rows] : null,
      );
      fault(await read(atEnd, {}));
      // The honest endpoint: PRESENT.
      expect(await read(efs, { entries: 1 })).toMatchObject({ status: "PRESENT" });
    }
  });

  it("a frontier must fall from call to call of a list within a page", async () => {
    // /mp2's first call claims frontier 1 (nothing older is unread), then the honest one is higher: a rise. Six
    // entries: /mp1 ends in two, /mp2 reads three, then once more within the same page.
    const rising = forgeList("everyone", mp2(), (info, rows, n) =>
      n === 0 && Number(info["scanStatus"]) !== 1 ? [{ ...info, frontier: 1n }, rows] : null,
    );
    fault(
      await topicItemsMerged(rising, ["mp1"], {
        lens: ev(E),
        entries: 6,
        cursor: await intoEveryoneOf(rising),
      }),
    );
  });
});
