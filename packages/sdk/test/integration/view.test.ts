// SPDX-License-Identifier: MIT
// A place's view config through the Lens (PM 2026-12-08; James: the community vote is config data attested to the path
// by the community's address, seen when that address is in the reader's Lens): readView reads the PROPERTY
// (place, viewKey) of each Lens author at one block and the first BOUND one decides, unless an earlier author's
// MASKED "no view" stops the search. Nobody owns the place: whoever is in the Lens counts, in Lens order.
// Two accounts of anvil's public development mnemonic (indexes 130 and 131, used by no other test file), funded here.
import { readFileSync } from "node:fs";
import { decodeFunctionResult, encodeFunctionResult } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { ACTION, type ActionData, createWriter, memoryJournal } from "../../src/actions/index.ts";
import { createEfs } from "../../src/client.ts";
import { type Address, type Hex, type PrincipalId, ZERO_WORD } from "../../src/core/hex.ts";
import { planCreateFile } from "../../src/files/entries.ts";
import { ledgerViewsAbi } from "../../src/generated/abis.ts";
import { keyPrincipal } from "../../src/protocol/keys.ts";
import { planLabel } from "../../src/tags/statements.ts";
import { homeId, pathId, propertyAction, topicTypesOf } from "../../src/tags/topics.ts";
import { placeRefId, readView, VIEW_KEY, viewKey } from "../../src/tags/view.ts";
import { type Edit, sel, tampered } from "./tamper.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8")) as Record<string, unknown>;
const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
const T = topicTypesOf(efs.deployment);
const MNEMONIC = "test test test test test test test test test test test junk"; // anvil's public dev mnemonic
const eve = mnemonicToAccount(MNEMONIC, { addressIndex: 130 });
const fay = mnemonicToAccount(MNEMONIC, { addressIndex: 131 });
const journal = memoryJournal();
const writerFor = (account: typeof eve) =>
  createWriter(efs, { authorizer: { kind: "local", profile: "direct", account }, journal });
let we: Awaited<ReturnType<typeof writerFor>>;
let wf: Awaited<ReturnType<typeof writerFor>>;
let E: PrincipalId;
let F: PrincipalId;
let fileE: Hex;
let fileF: Hex;
const lens = (...ps: PrincipalId[]) => ({ principals: ps });
const PLACE = { kind: "path", words: ["nmview", "demo"] } as const;

const run = async (
  writer: typeof we,
  planned: Promise<{ status: string } & Record<string, unknown>>,
): Promise<Record<string, unknown>> => {
  const p = (await planned) as { status: string; parts?: unknown[]; review?: unknown };
  if (p.status !== "PLANNED")
    throw new Error(
      `not planned: ${JSON.stringify(p, (_k, v) => (typeof v === "bigint" ? `${v}` : v))}`,
    );
  expect((await writer.runSequence(p.parts as never)).state).toBe("COMPLETE");
  return p as Record<string, unknown>;
};
/** One raw PROPERTY statement (no planner yet: writes wait on the model), committed. */
const state = async (writer: typeof we, action: ActionData) => {
  const p = await writer.planActions({
    actions: [action],
    bodies: ["0x"],
    effects: [{ code: "test.view", args: {} }],
  });
  if (p.status !== "PLANNED") throw new Error(p.status);
  expect((await writer.run(p.plan)).reconcile?.outcome).toBe("COMMITTED");
};
const setView = (writer: typeof we, place: Hex, target: Hex, expected: bigint) =>
  state(writer, propertyAction(place, viewKey(), target, expected));
const fileOf = async (writer: typeof we, address: Address, name: string) => {
  const made = await run(
    writer,
    planCreateFile(efs, writer, {
      folder: { kind: "home", address },
      name,
      content: new TextEncoder().encode('{"schema":"efs-view/1"}'),
    }) as never,
  );
  return ((made["review"] as Record<string, unknown>)["file"] as { subject: Hex }).subject;
};

beforeAll(async () => {
  for (const a of [eve, fay])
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
  we = await writerFor(eve);
  wf = await writerFor(fay);
  E = we.principal;
  F = wf.principal;
  // Register the path (a label registers its words, as any statement must come after them), and two view files.
  await run(we, planLabel(efs, we, { topic: ["nmview", "demo"], lang: "en", text: "Demo" }));
  fileE = await fileOf(we, eve.address, "eve.view.json");
  fileF = await fileOf(wf, fay.address, "fay.view.json");
});

describe("readView (fixture)", () => {
  it("a place's id: a path's is its topic id, an address's is its home id", () => {
    expect(placeRefId(efs, PLACE)).toBe(pathId(T, ["nmview", "demo"]));
    expect(placeRefId(efs, { kind: "address", address: eve.address, words: [] })).toBe(
      homeId(eve.address),
    );
    expect(viewKey()).toMatch(/^0x[0-9a-f]{64}$/);
    expect(VIEW_KEY).toBe("efs/view");
  });

  it("nobody in the Lens set a view: ABSENT_PROVEN (the app's default applies)", async () => {
    expect(await readView(efs, PLACE, { lens: lens(E, F) })).toMatchObject({
      kind: "efs.view",
      status: "ABSENT_PROVEN",
    });
  });

  it("the first Lens author with a view decides; an author outside the Lens never does", async () => {
    await setView(we, placeRefId(efs, PLACE), fileE, 0n);
    const r = await readView(efs, PLACE, { lens: lens(F, E) });
    expect(r).toMatchObject({ status: "PRESENT", view: { author: E, target: fileE } });
    expect(r.status === "PRESENT" && r.basis.blockNumber > 0n).toBe(true);
    expect(await readView(efs, PLACE, { lens: lens(F) })).toMatchObject({
      status: "ABSENT_PROVEN",
    });
    await setView(wf, placeRefId(efs, PLACE), fileF, 0n);
    expect(await readView(efs, PLACE, { lens: lens(F, E) })).toMatchObject({
      status: "PRESENT",
      view: { author: F, target: fileF },
    });
    expect(await readView(efs, PLACE, { lens: lens(E, F) })).toMatchObject({
      status: "PRESENT",
      view: { author: E, target: fileE },
    });
  });

  it("an earlier author's 'no view' (MASKED) stops the search: the default applies, and says who", async () => {
    // Fay takes hers back with a mask: for a Lens that ranks her first, Eve's view behind her is not used.
    await state(wf, {
      ...propertyAction(placeRefId(efs, PLACE), viewKey(), fileF, 1n),
      kind: ACTION.UNBIND,
      target: ZERO_WORD,
    });
    expect(await readView(efs, PLACE, { lens: lens(F, E) })).toMatchObject({
      status: "ABSENT_PROVEN",
      maskedBy: F,
    });
    expect(await readView(efs, PLACE, { lens: lens(E, F) })).toMatchObject({
      status: "PRESENT",
      view: { author: E },
    });
  });

  it("an address path works the same: anyone may state a view there, the Lens decides", async () => {
    const at = { kind: "address", address: fay.address, words: [] } as const;
    await setView(we, placeRefId(efs, at), fileE, 0n);
    expect(await readView(efs, at, { lens: lens(keyPrincipal(fay.address), E) })).toMatchObject({
      status: "PRESENT",
      view: { author: E, target: fileE },
    });
  });

  it("a failed read is UNKNOWN, and a reply with the wrong number of heads too, never 'no view'", async () => {
    const fail: Edit = () => ({ error: { code: -32000, message: "the node is sick" } });
    const sick = createEfs({
      rpcs: [fixture.rpcUrl],
      deployment,
      fetch: tampered({ [sel(ledgerViewsAbi, "headsAt")]: fail }),
    });
    expect(await readView(sick, PLACE, { lens: lens(E) })).toMatchObject({
      kind: "efs.view",
      status: "UNKNOWN",
    });
    // A two-author Lens asked of a node that answers for one author only: a reply a sound node can't give.
    const short = createEfs({
      rpcs: [fixture.rpcUrl],
      deployment,
      fetch: tampered({
        [sel(ledgerViewsAbi, "headsAt")]: (result) => {
          const out = decodeFunctionResult({
            abi: ledgerViewsAbi,
            functionName: "headsAt",
            data: result,
          } as never) as unknown as unknown[];
          return encodeFunctionResult({
            abi: ledgerViewsAbi,
            functionName: "headsAt",
            result: out.map((x, i) => (i === 3 ? (x as unknown[]).slice(1) : x)) as never,
          } as never) as Hex;
        },
      }),
    });
    expect(await readView(short, PLACE, { lens: lens(E, F) })).toMatchObject({
      status: "UNKNOWN",
      reason: { code: "RPC_ERROR" },
    });
  });

  it("refuses: a word that isn't folded, an address path with words below it, an empty Lens", () => {
    expect(() => placeRefId(efs, { kind: "path", words: ["NMView"] })).toThrow(/word 0/);
    expect(() => placeRefId(efs, { kind: "path", words: [] })).toThrow(/at least one word/);
    expect(() =>
      placeRefId(efs, { kind: "address", address: eve.address, words: ["notes"] }),
    ).toThrow(/address path/);
    return expect(readView(efs, PLACE, { lens: { principals: [] } })).rejects.toThrow(/Lens/);
  });
});
