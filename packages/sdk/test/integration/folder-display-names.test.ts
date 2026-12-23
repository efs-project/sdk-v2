// SPDX-License-Identifier: MIT
// A folder's name on a real chain: the word is the folder, and what the person typed is their label on exactly that
// folder, in their language; never a label on the word, which every folder of that word shares. Also given to a folder
// that is there already, changed alone (planLabel), and the review says beforehand when a view shows another author's
// name first.
// Two accounts of anvil's public development mnemonic (indexes 972 and 973, used by no other test file), funded here;
// every word carries this run's suffix, so a shared chain (CI) never sees them from another run.
import { readFileSync } from "node:fs";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { createWriter, memoryJournal } from "../../src/actions/index.ts";
import { createEfs } from "../../src/client.ts";
import { type Hex, lower, type PrincipalId } from "../../src/core/hex.ts";
import { PURPOSES } from "../../src/generated/constants.ts";
import { folderWord } from "../../src/names/folder-word.ts";
import { nameLanguages } from "../../src/names/languages.ts";
import { type FolderPlanResult, planFolderMark, planNewFolder } from "../../src/tags/marks.ts";
import { displayName } from "../../src/tags/names.ts";
import { planLabel, type TopicStatementPlanResult } from "../../src/tags/statements.ts";
import { labelKey, pathId, textRecordId, topicTypesOf } from "../../src/tags/topics.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8")) as Record<string, unknown>;
const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
const T = topicTypesOf(efs.deployment);
const MNEMONIC = "test test test test test test test test test test test junk"; // anvil's public dev mnemonic
const uma = mnemonicToAccount(MNEMONIC, { addressIndex: 972 });
const vic = mnemonicToAccount(MNEMONIC, { addressIndex: 973 });
const journal = memoryJournal();
const writerFor = (account: typeof uma) =>
  createWriter(efs, { authorizer: { kind: "local", profile: "direct", account }, journal });
let wu: Awaited<ReturnType<typeof writerFor>>;
let wv: Awaited<ReturnType<typeof writerFor>>;
let U: PrincipalId;
let V: PrincipalId;
const RUN = Date.now().toString(36);

const planned = <P extends { status: string }>(p: P): Extract<P, { status: "PLANNED" }> => {
  if (p.status !== "PLANNED")
    throw new Error(
      `not planned: ${JSON.stringify(p, (_k, v) => (typeof v === "bigint" ? `${v}` : v))}`,
    );
  return p as Extract<P, { status: "PLANNED" }>;
};
const folder = async (w: typeof wu, plan: Promise<FolderPlanResult>) => {
  const p = planned(await plan);
  expect((await w.runSequence(p.parts)).state).toBe("COMPLETE");
  return p;
};
const rename = async (w: typeof wu, plan: Promise<TopicStatementPlanResult>) => {
  const p = planned(await plan);
  expect((await w.runSequence(p.parts)).state).toBe("COMPLETE");
  return p;
};
/** The subject and key of every property statement in a plan. */
const properties = (p: Extract<FolderPlanResult, { status: "PLANNED" }>): Hex[][] =>
  p.parts
    .flatMap((x) => x.actions)
    .filter((a) => lower(a.purpose) === lower(PURPOSES.property))
    .map((a) => [lower(a.subject), lower(a.role)]);
/** The name as a new session reads it. */
const shown = async (path: readonly string[], locale: string, ...who: PrincipalId[]) => {
  const fresh = createEfs({ rpcs: [fixture.rpcUrl], deployment });
  const r = await displayName(fresh, path, {
    lens: { principals: who },
    langs: nameLanguages(locale),
  });
  if (r.status !== "PRESENT") throw new Error(r.status);
  return [r.name.text, r.name.source];
};

beforeAll(async () => {
  for (const a of [uma, vic])
    await fetch(fixture.rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "anvil_setBalance",
        params: [a.address, "0x56bc75e2d63100000"],
      }),
    });
  wu = await writerFor(uma);
  wv = await writerFor(vic);
  U = wu.principal;
  V = wv.principal;
}, 120_000);

describe("a new folder's name (fixture)", () => {
  it("one label on exactly the folder, in the person's language without its region, and none on the word", async () => {
    const name = `My Awesome Folder ${RUN}!!!`;
    const word = `my_awesome_folder_${RUN}`;
    expect(folderWord(name)).toEqual({ ok: true, word });
    const p = await folder(wu, planNewFolder(efs, wu, { path: [word], name, locale: "en-US" }));
    expect(p.review).toMatchObject({
      outcome: "NEW_FOLDER",
      folder: { words: [word] },
      label: { text: name, lang: "en", record: lower(textRecordId(T, name)), write: true },
      records: 2, // the word, and the name's text
    });
    expect(properties(p)).toEqual([[lower(pathId(T, [word])), lower(labelKey("en"))]]);
    expect(await shown([word], "en-US", U)).toEqual([name, "label"]);
    // somebody else's view, and a folder of the same word elsewhere, know nothing of it
    expect(await shown([word], "en-US", V)).toEqual([word, "word"]);
    const inside = await folder(wv, planNewFolder(efs, wv, { path: ["fnother", word] }));
    expect(inside.review.label).toBeUndefined();
    expect(await shown(["fnother", word], "en-US", U, V)).toEqual([word, "word"]);
  });

  it("without `name`, the last word as typed is it; `en` without a locale", async () => {
    const p = await folder(wu, planNewFolder(efs, wu, { path: [`Up${RUN}`, `Low Er${RUN}`] }));
    const words = [`up${RUN}`, `low_er${RUN}`];
    expect(p.review).toMatchObject({
      folder: { words },
      label: { text: `Low Er${RUN}`, lang: "en", write: true },
    });
    expect(properties(p)).toEqual([[lower(pathId(T, words)), lower(labelKey("en"))]]);
  });

  it("nothing differs: no label; the same name again: nothing to write", async () => {
    const word = `fnplain${RUN}`;
    const p = await folder(wu, planNewFolder(efs, wu, { path: [word], name: word }));
    expect(p.review.label).toBeUndefined();
    expect(properties(p)).toEqual([]);
    const name = `FN Plain ${RUN}`;
    await folder(wu, planNewFolder(efs, wu, { path: [word], name }));
    expect(await planNewFolder(efs, wu, { path: [word], name })).toMatchObject({
      status: "REFUSED",
      code: "UNCHANGED",
    });
  });

  it("the folder is there already: its new name is written alone, and replaces the old one", async () => {
    const path = [`fntop${RUN}`, `fnthere${RUN}`];
    await folder(wu, planNewFolder(efs, wu, { path }));
    const first = `There ${RUN}`;
    const p = await folder(wu, planNewFolder(efs, wu, { path, name: first }));
    expect(p.review).toMatchObject({
      outcome: "ALREADY_PINNED",
      marks: [],
      label: { write: true },
    });
    expect(p.review.label).not.toHaveProperty("replaces");
    expect(p.parts).toHaveLength(1);
    // what the plan relied on rides with the name: its own head, the folder's mark, and the mark of the level above
    expect(p.parts[0]?.guard).toHaveLength(3);
    const second = `Over There ${RUN}`;
    const q = await folder(wu, planNewFolder(efs, wu, { path, name: second }));
    expect(q.review.label).toMatchObject({ replaces: lower(textRecordId(T, first)) });
    expect(await shown(path, "en", U)).toEqual([second, "label"]);
  });

  it("two languages: each reader sees their own, then English, then the word", async () => {
    const path = [`fnlang${RUN}`];
    const [fr, en] = [`Fenêtre ${RUN}`, `Window ${RUN}`];
    await folder(wu, planNewFolder(efs, wu, { path, name: fr, locale: "fr-CA" }));
    expect(await shown(path, "fr-FR", U)).toEqual([fr, "label"]);
    expect(await shown(path, "de-DE", U)).toEqual([path[0], "word"]);
    await folder(wu, planNewFolder(efs, wu, { path, name: en, locale: ["en-GB", "fr"] }));
    expect(await shown(path, "de-DE", U)).toEqual([en, "label"]);
    expect(await shown(path, "fr", U)).toEqual([fr, "label"]);
  });

  it("a name that is no text is refused before anything is planned; hiding a folder names nothing", async () => {
    const path = [`fnbad${RUN}`];
    for (const name of ["a".repeat(256), "a\nb", ""])
      await expect(planNewFolder(efs, wu, { path, name })).rejects.toMatchObject({
        code: "MISUSE",
      });
    const p = planned(await planFolderMark(efs, wu, { path: [`Fn Hid ${RUN}`], act: "notThis" }));
    expect(p.review.label).toBeUndefined();
    expect(properties(p)).toEqual([]);
  });
});

describe("change the display name (fixture)", () => {
  it("one of three folders of the same word is renamed; the others keep their names", async () => {
    const word = `fnnotes${RUN}`;
    const [top, a, b] = [[word], ["fna", word], ["fnb", word]] as [string[], string[], string[]];
    for (const [i, path] of [top, a, b].entries())
      await folder(wu, planNewFolder(efs, wu, { path, name: `Notes ${i} ${RUN}` }));
    const p = await rename(
      wu,
      planLabel(efs, wu, { topic: a, lang: "en", text: `Changed ${RUN}` }),
    );
    expect(p.review).not.toHaveProperty("inView"); // no view asked about
    expect(await shown(top, "en", U)).toEqual([`Notes 0 ${RUN}`, "label"]);
    expect(await shown(a, "en", U)).toEqual([`Changed ${RUN}`, "label"]);
    expect(await shown(b, "en", U)).toEqual([`Notes 2 ${RUN}`, "label"]);
  });

  it("says beforehand whether the view will show it", async () => {
    const topic = [`fnview${RUN}`];
    const [text, theirs, french] = [`Uma ${RUN}`, `Vic ${RUN}`, `Vue ${RUN}`];
    const view = (langs: string[], ...principals: PrincipalId[]) => ({
      view: { lens: { principals }, langs },
    });
    const ask = async (v: ReturnType<typeof view>) =>
      planned(await planLabel(efs, wu, { topic, lang: "en", text }, v)).review.inView;
    // the first name anybody gives it
    const made = await folder(
      wv,
      planNewFolder(efs, wv, { path: topic, name: theirs }, view(["en"], U, V)),
    );
    expect(made.review.label?.inView).toEqual({ shows: true });

    expect(await ask(view(["en"], U, V))).toEqual({ shows: true });
    expect(await ask(view(["en"], V, U))).toMatchObject({
      shows: false,
      name: { text: theirs, author: V },
    });
    // a view that doesn't list the writer, or doesn't read the language
    expect(await ask(view(["en"], V))).toMatchObject({ shows: false, name: { text: theirs } });
    expect(await ask(view(["de"], U))).toEqual({ shows: false });
    // a language the reader prefers comes first, whoever wrote it: the writer's own too
    await rename(wu, planLabel(efs, wu, { topic, lang: "fr", text: french }));
    expect(await ask(view(["fr", "en"], U, V))).toMatchObject({
      shows: false,
      name: { text: french, author: U },
    });
    // what it said is what the view then shows
    await rename(wu, planLabel(efs, wu, { topic, lang: "en", text }));
    expect(await shown(topic, "en", U, V)).toEqual([text, "label"]);
    expect(await shown(topic, "en", V, U)).toEqual([theirs, "label"]);
    // a new text over the writer's own is shown where the old one was; taking a label back asks nothing
    const again = await planLabel(
      efs,
      wu,
      { topic, lang: "en", text: `${text} 2` },
      view(["en"], U, V),
    );
    expect(planned(again).review.inView).toEqual({ shows: true });
    const gone = await planLabel(efs, wu, { topic, lang: "en", remove: true }, view(["en"], U));
    expect(planned(gone).review).not.toHaveProperty("inView");
  });
});
