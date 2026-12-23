// SPDX-License-Identifier: MIT
// Typed names on a real chain (PM rulings A and B, 2026-12-11; contracts docs/design/display-name.md "The typed
// form"). A word is stored folded; when what the person typed differs, the planner writes the typed form as the `und`
// label on the WORD's page in the same save, through the label path, and its review says both (place.typed beside
// place.words, and typedLabels). Only when different, never again when the writer's own `und` label there is that
// text already, and rewritten when typed another way. displayName and topicName then show the typed form (source
// "typed", the chain's NAME_TYPED 2). Gas: a difference of two saves at two DIFFERENT new words, logged and not
// asserted. It is no measure of the typed form alone (the two registrations and first tags differ too); the reference
// figures are the contracts dev's rows in display-name.md "What a write costs" (a2: 607,461 execution).
// Two accounts of anvil's public development mnemonic (indexes 970 and 971, used by no other test file), funded here;
// every word carries this run's suffix, so a shared chain (CI) never sees them from another run.
import { readFileSync } from "node:fs";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { createWriter, memoryJournal } from "../../src/actions/index.ts";
import { createEfs } from "../../src/client.ts";
import { type Hex, lower, type PrincipalId } from "../../src/core/hex.ts";
import { planCreateFile } from "../../src/files/entries.ts";
import { PURPOSES } from "../../src/generated/constants.ts";
import { VIEW_KEY } from "../../src/tags/keyform.ts";
import { planNewFolder } from "../../src/tags/marks.ts";
import { displayName, topicName } from "../../src/tags/names.ts";
import { planTag } from "../../src/tags/plan.ts";
import { planBroader, planLabel, planSetting } from "../../src/tags/statements.ts";
import { labelKey, pathId, textRecordId, topicTypesOf, wordPageId } from "../../src/tags/topics.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8")) as Record<string, unknown>;
const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
const T = topicTypesOf(efs.deployment);
const MNEMONIC = "test test test test test test test test test test test junk"; // anvil's public dev mnemonic
const tia = mnemonicToAccount(MNEMONIC, { addressIndex: 970 });
const ugo = mnemonicToAccount(MNEMONIC, { addressIndex: 971 });
const journal = memoryJournal();
const writerFor = (account: typeof tia) =>
  createWriter(efs, { authorizer: { kind: "local", profile: "direct", account }, journal });
let wt: Awaited<ReturnType<typeof writerFor>>;
let wu: Awaited<ReturnType<typeof writerFor>>;
let A: PrincipalId;
let B: PrincipalId;
const RUN = Date.now().toString(36);
const lens = (...ps: PrincipalId[]) => ({ principals: ps });
const files: { kind: "file"; subject: Hex }[] = [];
const UND = labelKey("und");

const rpc = async (method: string, params: unknown[]): Promise<unknown> => {
  const r = await fetch(fixture.rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return ((await r.json()) as { result: unknown }).result;
};
const blockNumber = async () => BigInt((await rpc("eth_blockNumber", [])) as Hex);
/** Gas every transaction from `from` used in the blocks after `after` (the chain may be shared: by sender). */
async function gasSince(after: bigint, from: string): Promise<bigint> {
  let sum = 0n;
  for (let n = after + 1n, last = await blockNumber(); n <= last; n++) {
    const b = (await rpc("eth_getBlockByNumber", [`0x${n.toString(16)}`, true])) as {
      transactions: { hash: Hex; from: string }[];
    };
    for (const tx of b.transactions)
      if (tx.from.toLowerCase() === from.toLowerCase()) {
        const rc = (await rpc("eth_getTransactionReceipt", [tx.hash])) as { gasUsed: Hex };
        sum += BigInt(rc.gasUsed);
      }
  }
  return sum;
}

type Planned = {
  status: string;
  parts?: { actions: { purpose: Hex; subject: Hex; role: Hex; kind: number }[] }[];
  review?: Record<string, unknown>;
};
/** Run a plan; its review, and the gas its transactions used. */
const run = async (
  writer: typeof wt,
  planned: Promise<unknown>,
): Promise<{
  review: { place?: unknown; typedLabels?: unknown; [k: string]: unknown };
  gas: bigint;
  undBinds: number;
  effect: unknown;
}> => {
  const p = (await planned) as Planned;
  if (p.status !== "PLANNED")
    throw new Error(
      `not planned: ${JSON.stringify(p, (_k, v) => (typeof v === "bigint" ? `${v}` : v))}`,
    );
  const undBinds = (p.parts ?? [])
    .flatMap((x) => x.actions)
    .filter(
      (a) => lower(a.purpose) === lower(PURPOSES.property) && lower(a.role) === lower(UND),
    ).length;
  const before = await blockNumber();
  const done = await writer.runSequence(p.parts as never);
  expect(done.state).toBe("COMPLETE");
  return {
    review: p.review as { place?: unknown; typedLabels?: unknown },
    gas: await gasSince(before, writer === wt ? tia.address : ugo.address),
    undBinds,
    effect: done.effect,
  };
};

beforeAll(async () => {
  for (const a of [tia, ugo]) await rpc("anvil_setBalance", [a.address, "0x56bc75e2d63100000"]);
  wt = await writerFor(tia);
  wu = await writerFor(ugo);
  A = wt.principal;
  B = wu.principal;
  for (const name of ["a.txt", "b.txt", "c.txt", "d.txt"]) {
    const p = await planCreateFile(efs, wt, {
      folder: { kind: "home", address: tia.address },
      name,
      content: new TextEncoder().encode(`${name} ${RUN}`),
    });
    if (p.status !== "PLANNED") throw new Error(p.status);
    expect((await wt.runSequence(p.parts)).state).toBe("COMPLETE");
    files.push({ kind: "file", subject: (p.review as { file: { subject: Hex } }).file.subject });
  }
}, 120_000);

describe("planTag keeps the typed form (fixture)", () => {
  it("defaults only missing keycap and joined selectors away; explicit true keeps them", async () => {
    const topic = ["1\u20e3", "❤‍🔥", "a\u200bb", "❤️"];
    const input = { topic, targets: [files[0] as never] };
    const labels = [{ typed: topic[0] }, { typed: topic[1] }, { typed: topic[2] }];
    expect(await planTag(efs, wt, input)).toMatchObject({
      status: "PLANNED",
      review: { typedLabels: [{ typed: topic[2] }], place: { typed: topic } },
    });
    const keep = { keepTyped: true };
    for (const plan of [
      await planTag(efs, wt, input, keep),
      await planLabel(efs, wt, { topic, lang: "en", text: "Test" }, keep),
    ]) {
      expect(plan).toMatchObject({ status: "PLANNED", review: { typedLabels: labels } });
    }
    // a new folder's name is its last word's, by the same comparison
    for (const [i, typed] of topic.entries()) {
      const path = topic.slice(0, i + 1);
      const bare = await planNewFolder(efs, wt, { path });
      const kept = await planNewFolder(efs, wt, { path }, keep);
      const name = (r: typeof bare) => (r.status === "PLANNED" ? r.review.label?.text : r.status);
      expect([name(bare), name(kept)]).toEqual([
        i === 2 ? typed : undefined,
        i === 3 ? undefined : typed,
      ]);
    }
  });
  it("says both, writes each differing word's und label on its page, and names the path by it", async () => {
    const [top, low] = [`Ty${RUN}`, `Éc${RUN}`];
    const words = [`ty${RUN}`, `éc${RUN}`];
    const first = await run(
      wt,
      planTag(efs, wt, { topic: [top, low], targets: [files[0] as never] }),
    );
    expect(first.review.place).toMatchObject({ kind: "topic", words, typed: [top, low] });
    expect(first.review.typedLabels).toMatchObject([
      { word: words[0], typed: top, page: lower(wordPageId(T, words[0] as string)), write: true },
      { word: words[1], typed: low, page: lower(wordPageId(T, words[1] as string)), write: true },
    ]);
    expect(first.undBinds).toBe(2);
    // The save still names what it did: a tag (the typed forms ride with it, as a registration does).
    expect(first.effect).toMatchObject({ kind: "tags.tag", targets: [files[0]?.subject] });
    // The path's name is its last word's typed form (NAME_TYPED 2); each prefix's is its own word's.
    const shown = await displayName(efs, words, { lens: lens(A), langs: ["en"] });
    expect(shown).toMatchObject({
      status: "PRESENT",
      subject: pathId(T, words),
      name: { text: low, source: "typed", code: 2, language: 1, lang: "und", author: A },
    });
    expect(await topicName(efs, words, { lens: lens(A), langs: [] })).toMatchObject({
      status: "PRESENT",
      segments: [
        { word: words[0], name: top, source: "typed", author: A },
        { word: words[1], name: low, source: "typed", author: A },
      ],
    });
    // Another author's Lens never sees A's typed form: the word.
    expect(await displayName(efs, words, { lens: lens(B), langs: [] })).toMatchObject({
      name: { text: words[1], source: "word", code: 3 },
    });

    // The same typed form again: nothing more is written (A's und label there is that text already).
    const again = await run(
      wt,
      planTag(efs, wt, { topic: [top, low], targets: [files[1] as never] }),
    );
    expect(again.review.typedLabels).toMatchObject([
      { word: words[0], write: false },
      { word: words[1], write: false },
    ]);
    expect(again.undBinds).toBe(0);

    // Typed as stored: no typed form at all, and the review has no `typed`.
    const asStored = await run(
      wt,
      planTag(efs, wt, { topic: words, targets: [files[2] as never] }),
    );
    expect(asStored.review.place).not.toHaveProperty("typed");
    expect(asStored.review.typedLabels).toEqual([]);

    // Typed another way: rewritten (a re-bind), and the name follows.
    const other = `TY${RUN}`;
    const re = await run(wt, planTag(efs, wt, { topic: [other], targets: [files[0] as never] }));
    // The review says what the rewrite replaces: the text A's und label is bound to now (from the head it read).
    expect(re.review.typedLabels).toEqual([
      {
        word: words[0],
        typed: other,
        page: lower(wordPageId(T, words[0] as string)),
        record: lower(textRecordId(T, other)),
        write: true,
        replaces: lower(textRecordId(T, top)),
      },
    ]);
    expect(re.undBinds).toBe(1);
    expect(await displayName(efs, [words[0] as string], { lens: lens(A) })).toMatchObject({
      name: { text: other, source: "typed" },
    });
    // Each author keeps their own: B's form beside A's, and the first listed author names it (row h9).
    await run(wu, planTag(efs, wu, { topic: [`tY${RUN}`], targets: [files[3] as never] }));
    expect(await displayName(efs, [words[0] as string], { lens: lens(B, A) })).toMatchObject({
      name: { text: `tY${RUN}`, author: B },
    });
    expect(await displayName(efs, [words[0] as string], { lens: lens(A, B) })).toMatchObject({
      name: { text: other, author: A },
    });
  });
});

describe("the other planners keep it too (fixture)", () => {
  it("planLabel, planBroader and planSetting: the review says both, the und label is written; planNewFolder names the folder", async () => {
    const w = (s: string) => s.toLowerCase();
    // planLabel: the typed word's und label beside the label asked for.
    const lab = await run(
      wt,
      planLabel(efs, wt, { topic: [`La${RUN}`], lang: "en", text: "Label" }),
    );
    expect(lab.review).toMatchObject({
      subject: { kind: "topic", words: [w(`La${RUN}`)], typed: [`La${RUN}`] },
      typedLabels: [{ typed: `La${RUN}`, write: true }],
    });
    expect(lab.undBinds).toBe(1);
    // A label the caller asks for at the word's und is the caller's text: no typed form over it.
    const own = await run(
      wt,
      planLabel(efs, wt, { topic: [`Lb${RUN}`], lang: "und", text: "Mine" }),
    );
    expect(own.review.typedLabels).toEqual([]);
    expect(own.undBinds).toBe(1);
    expect(await displayName(efs, [w(`Lb${RUN}`)], { lens: lens(A) })).toMatchObject({
      name: { text: "Mine", source: "typed" },
    });
    // planBroader: both ends' typed words.
    const br = await run(wt, planBroader(efs, wt, { topic: [`Bn${RUN}`], broader: [`Bb${RUN}`] }));
    expect(br.review).toMatchObject({
      other: { words: [w(`Bb${RUN}`)], typed: [`Bb${RUN}`] },
      typedLabels: [{ typed: `Bn${RUN}` }, { typed: `Bb${RUN}` }],
    });
    expect(br.undBinds).toBe(2);
    // planNewFolder: the folder's own label instead (folder-display-names.test.ts), and no typed form on any word.
    const nf = await run(wt, planNewFolder(efs, wt, { path: [`Fo${RUN}`, `Sub${RUN}`] }));
    expect(nf.review).toMatchObject({
      folder: { words: [w(`Fo${RUN}`), w(`Sub${RUN}`)], typed: [`Fo${RUN}`, `Sub${RUN}`] },
      label: { text: `Sub${RUN}`, lang: "en", write: true },
    });
    expect(nf.review).not.toHaveProperty("typedLabels");
    expect(nf.undBinds).toBe(0);
    // planSetting: a typed path is folded now (it was refused), and said so.
    const st = await run(
      wt,
      planSetting(efs, wt, {
        place: { kind: "path", words: [`Se${RUN}`] },
        key: VIEW_KEY,
        value: files[0] as never,
      }),
    );
    expect(st.review).toMatchObject({
      place: { kind: "path", words: [w(`Se${RUN}`)], typed: [`Se${RUN}`] },
      typedLabels: [{ typed: `Se${RUN}`, write: true }],
    });
    expect(await displayName(efs, [w(`Se${RUN}`)], { lens: lens(A) })).toMatchObject({
      name: { text: `Se${RUN}`, source: "typed" },
    });
  });
});

describe("two saves, one keeping a typed form (fixture, prague; logged, not asserted; not a clean measure)", () => {
  it("a first typed form, and a rewrite: a save less the same save typed as stored", async () => {
    // Two fresh one-word topics, same length, each a first tag: one typed other than stored.
    const fresh = await run(
      wt,
      planTag(efs, wt, { topic: [`Gx${RUN}`], targets: [files[0] as never] }),
    );
    const plain = await run(
      wt,
      planTag(efs, wt, { topic: [`gy${RUN}`], targets: [files[0] as never] }),
    );
    expect(fresh.undBinds).toBe(1);
    expect(plain.undBinds).toBe(0);
    // A second tag into each: one typed another way (a new text and a re-bind), one typed as stored.
    const rewrite = await run(
      wt,
      planTag(efs, wt, { topic: [`GX${RUN}`], targets: [files[1] as never] }),
    );
    const plain2 = await run(
      wt,
      planTag(efs, wt, { topic: [`gy${RUN}`], targets: [files[1] as never] }),
    );
    expect(rewrite.undBinds).toBe(1);
    const first = fresh.gas - plain.gas;
    const again = rewrite.gas - plain2.gas;
    console.log(
      `[typed-names gas, prague; two different words, not a clean measure] typed first tag less plain first tag: ${first} ` +
        `(save ${fresh.gas} vs ${plain.gas}); rewrite (new text + re-bind): ${again} (save ${rewrite.gas} vs ${plain2.gas})`,
    );
    expect(first).toBeGreaterThan(0n);
    expect(again).toBeGreaterThan(0n);
  });
});

describe("the review counts what it publishes, and keepTyped: false opts out (fixture)", () => {
  type Reviewed = {
    status: string;
    review?: { records: number; typedLabels: unknown[]; label?: unknown; place?: unknown };
  };
  it("TagReview.records counts the typed forms' text records; keepTyped: false keeps none, and reads none", async () => {
    const typed = [`Kt${RUN}`, `\u00c9k${RUN}`];
    const keep = (await planTag(efs, wt, {
      topic: typed,
      targets: [files[0] as never],
    })) as Reviewed;
    const skip = (await planTag(
      efs,
      wt,
      { topic: typed, targets: [files[0] as never] },
      { keepTyped: false },
    )) as Reviewed;
    expect([keep.status, skip.status]).toEqual(["PLANNED", "PLANNED"]);
    // Two new text records (one per differing word), beside the same registration.
    expect(keep.review?.records).toBe((skip.review?.records ?? 0) + 2);
    expect(keep.review?.typedLabels).toHaveLength(2);
    // Opted out: no typed form, but the review still says what was typed.
    expect(skip.review?.typedLabels).toEqual([]);
    expect(skip.review?.place).toMatchObject({ typed });
    const ran = await run(
      wt,
      planTag(efs, wt, { topic: typed, targets: [files[0] as never] }, { keepTyped: false }),
    );
    expect(ran.undBinds).toBe(0);
    expect(await displayName(efs, [`kt${RUN}`], { lens: lens(A) })).toMatchObject({
      name: { text: `kt${RUN}`, source: "word" },
    });
  });
  it("planNewFolder and planLabel count their typed text records too, and honour keepTyped: false", async () => {
    const nfKeep = (await planNewFolder(efs, wt, { path: [`Kf${RUN}`] })) as Reviewed;
    const nfSkip = (await planNewFolder(
      efs,
      wt,
      { path: [`Kf${RUN}`] },
      { keepTyped: false },
    )) as Reviewed;
    expect(nfKeep.review?.records).toBe((nfSkip.review?.records ?? 0) + 1);
    expect([nfKeep.review?.label !== undefined, nfSkip.review?.label]).toEqual([true, undefined]);
    const lbSkip = (await planLabel(
      efs,
      wt,
      { topic: [`Kl${RUN}`], lang: "en", text: "x" },
      { keepTyped: false },
    )) as Reviewed;
    expect(lbSkip.review?.typedLabels).toEqual([]);
  });
});
