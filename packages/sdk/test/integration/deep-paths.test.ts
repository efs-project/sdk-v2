// SPDX-License-Identifier: MIT
// Paths of any depth (James 2026-12-08: "I don't like artificial limits without very good reasons"). The chain has no
// depth cap (the ancestor walk is bounded by gas alone), so no read refuses a path the chain holds, and no write has a
// depth constant: registration splits across transactions as the planner prices it. A write is refused only when the
// gas model says one action cannot fit (a single first tag on a very deep path), with the model's own figure.
// A 100-word path, registered across transactions on anvil, then: a file placed and listed there, lookupEntry and
// resolvePath, a settings read from the bottom that finds a value at the top, and a tag read at that depth.
// Two accounts of anvil's public development mnemonic (indexes 162 and 163, used by no other test file), funded here.
import { readFileSync } from "node:fs";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { type ActionData, createWriter, memoryJournal } from "../../src/actions/index.ts";
import { createEfs } from "../../src/client.ts";
import type { Address, Hex, PrincipalId } from "../../src/core/hex.ts";
import { planCreateFile } from "../../src/files/entries.ts";
import { listFolder, lookupEntry, type PathRef, resolvePath } from "../../src/files/folders.ts";
import { keyPrincipal } from "../../src/protocol/keys.ts";
import { loadConfig, placeRefId } from "../../src/tags/config.ts";
import { fileNames } from "../../src/tags/filenames.ts";
import { topicName } from "../../src/tags/names.ts";
import { planTag } from "../../src/tags/plan.ts";
import { topicItems, topicPath } from "../../src/tags/read.ts";
import { pathId, propertyAction, propertyKey, topicTypesOf } from "../../src/tags/topics.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8")) as { ledger: Address };
const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
const MNEMONIC = "test test test test test test test test test test test junk"; // anvil's public dev mnemonic
const alice = mnemonicToAccount(MNEMONIC, { addressIndex: 162 });
const bob = mnemonicToAccount(MNEMONIC, { addressIndex: 163 });
const text = (s: string) => new TextEncoder().encode(s);
const journal = memoryJournal();
const writerFor = (account: typeof alice) =>
  createWriter(efs, { authorizer: { kind: "local", profile: "direct", account }, journal });
const rpc = async (method: string, params: unknown[]) => {
  const r = await fetch(fixture.rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return ((await r.json()) as { result: unknown }).result;
};
const t = topicTypesOf(efs.deployment);
/** 100 words: well past every cap the SDK used to have (32 and 64). */
const DEEP = Array.from({ length: 100 }, (_, i) => `dp-${i}`);
const deep: PathRef = { kind: "path", words: DEEP };

let wa: Awaited<ReturnType<typeof writerFor>>;
let A: PrincipalId;
let file: Hex;

type Planned = { status: string; parts?: unknown[]; review?: Record<string, unknown> };
const run = async (writer: typeof wa, planned: Promise<unknown>) => {
  const p = (await planned) as Planned;
  if (p.status !== "PLANNED")
    throw new Error(
      `not planned: ${JSON.stringify(p, (_k, v) => (typeof v === "bigint" ? `${v}` : v))}`,
    );
  expect((await writer.runSequence(p.parts as never)).state).toBe("COMPLETE");
  return p;
};
const state = async (writer: typeof wa, action: ActionData) => {
  const p = await writer.planActions({
    actions: [action],
    bodies: ["0x"],
    effects: [{ code: "test.config", args: {} }],
  });
  if (p.status !== "PLANNED") throw new Error(p.status);
  expect((await writer.run(p.plan)).reconcile?.outcome).toBe("COMMITTED");
};

beforeAll(async () => {
  for (const a of [alice, bob]) await rpc("anvil_setBalance", [a.address, "0x56bc75e2d63100000"]); // 100 ETH
  wa = await writerFor(alice);
  A = keyPrincipal(alice.address);
});

describe("a 100-word path", () => {
  it("registers across transactions, takes a file, and lists, looks up and resolves it", async () => {
    const p = await run(
      wa,
      planCreateFile(efs, wa, { folder: deep, name: "bottom.txt", content: text("deep\n") }),
    );
    expect(p.parts?.length).toBeGreaterThan(1); // 100 word pages and 99 path records do not fit one transaction
    file = (p.review as { file: { subject: Hex } }).file.subject;
    const lens = { principals: [A] };
    const page = await listFolder(efs, deep, { lens });
    if (page.status !== "PRESENT") throw new Error(page.status);
    expect(page.rows.map((r) => [r.name, r.author])).toEqual([["bottom.txt", A]]);
    expect(await lookupEntry(efs, { folder: deep, name: "bottom.txt" }, { lens })).toMatchObject({
      status: "PRESENT",
      selected: { author: A, target: { kind: "file", subject: file } },
    });
    expect(
      await resolvePath(efs, { from: deep, segments: ["bottom.txt"] }, { lens }),
    ).toMatchObject({ status: "PRESENT", target: { kind: "file", subject: file } });
  });

  it("finds all 100 words of a backlink parent", async () => {
    expect(await fileNames(efs, [{ file }], { lens: { principals: [A] } })).toMatchObject({
      status: "PRESENT",
      rows: [{ name: { folder: deep, text: "bottom.txt", why: "creator" } }],
    });
  });

  it("a settings read from the bottom walks all 100 levels and finds the value at the top", async () => {
    await state(
      wa,
      propertyAction(
        placeRefId(efs, { kind: "path", words: ["dp-0"] }),
        propertyKey("test/deep"),
        file,
        0n,
      ),
    );
    const got = await loadConfig(efs, deep, "test/deep", {
      order: "nearest",
      authorities: { user: A },
      acceptPublished: true,
    });
    expect(got).toMatchObject({
      status: "PRESENT",
      found: { place: { kind: "path", words: ["dp-0"] }, author: A, target: file },
    });
    // Unaccepted (D1), the same walk passes the published value over and offers it, from the same folder.
    const offered = await loadConfig(efs, deep, "test/deep", { authorities: { user: A } });
    expect(offered).toMatchObject({
      status: "ABSENT_PROVEN",
      offered: { place: { kind: "path", words: ["dp-0"] }, author: A, target: file },
    });
  });

  it("a tag at that depth plans, reads back, and its topic's words read up all 100 levels", async () => {
    await run(
      wa,
      planTag(efs, wa, { topic: DEEP, targets: [{ kind: "file", subject: file } as never] }),
    );
    const items = await topicItems(efs, DEEP, { lens: { principals: [A] } });
    expect(items.status === "PRESENT" && items.rows.map((r) => r.thing)).toEqual([file]);
    // The roll-up from the top word walks each row's topic up all 99 levels to prove it lies below.
    const rolled = await topicItems(efs, ["dp-0"], {
      below: true,
      lens: { principals: [A] },
    });
    expect(rolled.status === "PRESENT" && rolled.rows.map((r) => r.thing)).toEqual([file]);
    const words = await topicPath(efs, pathId(t, DEEP));
    expect(words).toMatchObject({ status: "PRESENT", words: DEEP });
    // Its name at that depth, by words and by id (no "at most 32 words" refusal): every segment unlabelled here.
    for (const topic of [DEEP, { kind: "topic" as const, id: pathId(t, DEEP) }]) {
      const named = await topicName(efs, topic, { langs: ["en"], lens: [A] });
      expect(named.status === "PRESENT" && named.segments.map((x) => x.word)).toEqual(DEEP);
    }
  });

  it("only a single action the gas model can't fit is refused, with the model's figure, never a depth constant", async () => {
    // A first tag pays its per-level terms at every ancestor in one statement: at 300 new words it is over the cap.
    const words = Array.from({ length: 300 }, (_, i) => `dq-${i}`);
    const on = { topic: words, targets: [{ kind: "file", subject: file } as never] };
    // Ordinary discovery needs all 300 mark dependencies plus the tag: it cannot fit one guard.
    expect(await planTag(efs, wa, on)).toMatchObject({
      status: "TOO_LARGE",
      reason: { code: "LIMIT_EXCEEDED" },
    });
    const refused = await planTag(efs, wa, on, { unlisted: true });
    expect(refused).toMatchObject({ status: "TOO_LARGE", reason: { code: "OVER_TX_GAS_CAP" } });
    const m = /^~(\d+) gas \(E \d+, V \d+\); the budget is (\d+) \(cap (\d+)\)$/.exec(
      (refused as { reason: { detail: string } }).reason.detail,
    );
    if (!m)
      throw new Error(JSON.stringify(refused, (_k, v) => (typeof v === "bigint" ? `${v}` : v)));
    expect(Number(m[1])).toBeGreaterThan(Number(m[2]));
    // The same tag under a larger cap plans: the refusal was the model's gas figure against the cap, nothing else.
    const cap = (BigInt(m[3] as string) * 3n) / 2n;
    expect(await planTag(efs, wa, on, { txGasCap: cap, unlisted: true })).toMatchObject({
      status: "PLANNED",
    });
  });
});
