// SPDX-License-Identifier: MIT
// topicNames against topicName on a real chain: every row is, field by field, what topicName gives for that place's
// last segment, at the same block, over the kinds of names there are: a label in each language, another author's, a
// typed form of the path and of the word, a value that is no text, no name, a place nobody registered.
// Two accounts of anvil's public development mnemonic (indexes 974 and 975, used by no other test file), funded here;
// every word carries this run's suffix, so a shared chain (CI) never sees them from another run.
import { readFileSync } from "node:fs";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { createWriter, memoryJournal } from "../../src/actions/index.ts";
import { createEfs } from "../../src/client.ts";
import type { PrincipalId } from "../../src/core/hex.ts";
import { topicNames } from "../../src/tags/many-names.ts";
import { planNewFolder } from "../../src/tags/marks.ts";
import { topicName } from "../../src/tags/names.ts";
import { planLabel, planProperty } from "../../src/tags/statements.ts";
import { labelKey } from "../../src/tags/topics.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8")) as Record<string, unknown>;
const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
const MNEMONIC = "test test test test test test test test test test test junk"; // anvil's public dev mnemonic
const wes = mnemonicToAccount(MNEMONIC, { addressIndex: 974 });
const xia = mnemonicToAccount(MNEMONIC, { addressIndex: 975 });
const journal = memoryJournal();
const RUN = Date.now().toString(36);
const top = `mt${RUN}`;
const NAMES = ["both", "french", "theirs", "typed", "word", "address", "plain", "nowhere"] as const;
const place = (n: (typeof NAMES)[number]) => [top, `${n}${RUN}`];
let W: PrincipalId;
let X: PrincipalId;

beforeAll(async () => {
  for (const a of [wes, xia])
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
  const writerOf = (account: typeof wes) =>
    createWriter(efs, { authorizer: { kind: "local", profile: "direct", account }, journal });
  const [w, x] = [await writerOf(wes), await writerOf(xia)];
  W = w.principal;
  X = x.principal;
  const run = async (writer: typeof w, plan: Promise<{ status: string; parts?: unknown }>) => {
    const p = await plan;
    if (p.status !== "PLANNED") throw new Error(p.status);
    expect((await writer.runSequence(p.parts as never)).state).toBe("COMPLETE");
  };
  const label = (writer: typeof w, topic: string[], lang: string, text: string) =>
    run(writer, planLabel(efs, writer, { topic, lang, text }));
  for (const n of NAMES)
    if (n !== "nowhere") await run(w, planNewFolder(efs, w, { path: place(n) }));
  await label(w, place("both"), "en", `Both ${RUN}`);
  await label(w, place("both"), "fr", `Les deux ${RUN}`);
  await label(x, place("both"), "en", `Mine ${RUN}`);
  await label(w, place("french"), "fr", `Seul ${RUN}`);
  await label(x, place("theirs"), "en", `Theirs ${RUN}`);
  await label(w, place("typed"), "und", `TyPed ${RUN}`);
  await label(x, [`word${RUN}`], "und", `WoRd ${RUN}`);
  // a value under a label's key that is no text: passed over
  await run(
    w,
    planProperty(efs, w, {
      subject: place("address"),
      key: { roleId: labelKey("en") },
      value: { kind: "address", address: wes.address },
    }),
  );
}, 180_000);

describe("topicNames is topicName for each place (fixture)", () => {
  const views = [
    [["en"], ["W", "X"]],
    [["en"], ["X", "W"]],
    [
      ["fr", "en"],
      ["W", "X"],
    ],
    [["fr", "en"], ["X"]],
    [["de"], ["W"]],
    [[], ["X", "W"]],
  ] as const;
  it.each(views)("languages %j, authors %j", async (langs, who) => {
    const o = {
      langs,
      lens: { principals: who.map((x) => (x === "W" ? W : X)) },
    };
    const places = [[top], ...NAMES.map(place)];
    const many = await topicNames(efs, places, o);
    if (many.status !== "PRESENT") throw new Error(many.status);
    const one = await Promise.all(places.map((p) => topicName(efs, p, o)));
    expect(many.names).toEqual(
      one.map((r) => {
        if (r.status !== "PRESENT") throw new Error(r.status);
        return { status: "PRESENT", ...r.segments.at(-1) };
      }),
    );
  });

  it("the names are the ones written, so the two are not alike by being empty", async () => {
    const read = async (langs: string[], ...principals: PrincipalId[]) => {
      const r = await topicNames(efs, NAMES.map(place), { langs, lens: { principals } });
      if (r.status !== "PRESENT") throw new Error(r.status);
      return r.names.map((x) => (x.status === "PRESENT" ? `${x.source} ${x.name}` : x.status));
    };
    const word = (n: string) => `word ${n}${RUN}`;
    expect(await read(["en"], W, X)).toEqual([
      `label Both ${RUN}`,
      word("french"),
      `label Theirs ${RUN}`,
      `typed TyPed ${RUN}`,
      `typed WoRd ${RUN}`,
      word("address"),
      word("plain"),
      word("nowhere"),
    ]);
    expect((await read(["fr", "en"], X, W)).slice(0, 3)).toEqual([
      `label Les deux ${RUN}`,
      `label Seul ${RUN}`,
      `label Theirs ${RUN}`,
    ]);
  });

  it("a name over `maxBytes` is TOO_LONG in both", async () => {
    const o = { langs: ["en"], lens: { principals: [W] }, maxBytes: 4 };
    const many = await topicNames(efs, [place("both")], o);
    const one = await topicName(efs, place("both"), o);
    if (many.status !== "PRESENT") throw new Error(many.status);
    expect(many.names[0]?.status).toBe("TOO_LONG");
    expect(one.status).toBe("TOO_LONG");
  });
});
