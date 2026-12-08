// SPDX-License-Identifier: MIT
// Settings that cascade (James 2026-12-08, planning 7351a02 and 366e175): loadConfig(place, key, { authorities }) reads
// one PROPERTY key at the place and at every place above it, deepest first, and at each place the fixed authorities in
// order (the user, the OS maintainer, EFS defaults), never a Lens and never "everyone": config is sensitive. The first
// BOUND statement wins and says where it came from (which place, which author, which role). A MASKED "no setting"
// hides the authorities after it at that place only, and the walk goes on up. All at one block, one call per place,
// in one batch. The device layer is the client's. readView reads a place's view either way (held: is a view config or
// presentation data?).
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
import type { PlaceRef } from "../../src/names/links.ts";
import { keyPrincipal } from "../../src/protocol/keys.ts";
import {
  LENS_LIST_KEY,
  loadConfig,
  placeRefId,
  placesUp,
  readView,
  VIEW_KEY,
} from "../../src/tags/config.ts";
import { planLabel } from "../../src/tags/statements.ts";
import {
  homeId,
  pathId,
  propertyAction,
  propertyKey,
  topicTypesOf,
} from "../../src/tags/topics.ts";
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
/** The authorities in their fixed order: the user, the OS maintainer, EFS defaults. */
const auth = (user?: PrincipalId, osMaintainer?: PrincipalId, efsDefaults?: PrincipalId) => ({
  ...(user ? { user } : {}),
  ...(osMaintainer ? { osMaintainer } : {}),
  ...(efsDefaults ? { efsDefaults } : {}),
});
const path = (...words: string[]): PlaceRef => ({ kind: "path", words });
const TOP = path("nmcfg");
const FOO = path("nmcfg", "foo");
const BAR = path("nmcfg", "foo", "bar");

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
/** One raw PROPERTY statement (no planner yet: writes wait on the contracts note), committed. */
const state = async (writer: typeof we, action: ActionData) => {
  const p = await writer.planActions({
    actions: [action],
    bodies: ["0x"],
    effects: [{ code: "test.config", args: {} }],
  });
  if (p.status !== "PLANNED") throw new Error(p.status);
  expect((await writer.run(p.plan)).reconcile?.outcome).toBe("COMMITTED");
};
const set = (writer: typeof we, place: PlaceRef, key: string, target: Hex, expected = 0n) =>
  state(writer, propertyAction(placeRefId(efs, place), propertyKey(key), target, expected));
const mask = (writer: typeof we, place: PlaceRef, key: string, expected: bigint) =>
  state(writer, {
    ...propertyAction(placeRefId(efs, place), propertyKey(key), ZERO_WORD, expected),
    kind: ACTION.UNBIND,
    target: ZERO_WORD,
  });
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
  // Register the paths (a label registers every word page and path record, parent first), and two config files.
  await run(we, planLabel(efs, we, { topic: ["nmcfg", "foo", "bar"], lang: "en", text: "Bar" }));
  await run(we, planLabel(efs, we, { topic: ["nmcfg2", "x"], lang: "en", text: "X" }));
  fileE = await fileOf(we, eve.address, "eve.config.json");
  fileF = await fileOf(wf, fay.address, "fay.config.json");
});

describe("loadConfig (fixture)", () => {
  it("the places a walk reads, deepest first, and their ids", () => {
    expect(placesUp(BAR)).toEqual([BAR, FOO, TOP]);
    expect(placesUp({ kind: "address", address: eve.address, words: [] })).toEqual([
      { kind: "address", address: eve.address, words: [] },
    ]);
    expect(placeRefId(efs, BAR)).toBe(pathId(T, ["nmcfg", "foo", "bar"]));
    expect(placeRefId(efs, { kind: "address", address: eve.address, words: [] })).toBe(
      homeId(eve.address),
    );
    expect([VIEW_KEY, LENS_LIST_KEY]).toEqual(["efs/view", "efs/lenslist"]);
  });

  it("nothing set anywhere on the walk: ABSENT_PROVEN, one call per place", async () => {
    const r = await loadConfig(efs, BAR, VIEW_KEY, { authorities: auth(E, F) });
    expect(r).toMatchObject({ kind: "efs.config", status: "ABSENT_PROVEN", masked: [] });
    expect(r.evidence.requests).toBe(3);
  });

  it("a setting above the place is found, and says where it came from", async () => {
    await set(we, TOP, VIEW_KEY, fileE);
    const r = await loadConfig(efs, BAR, VIEW_KEY, { authorities: auth(F, E) });
    expect(r).toMatchObject({
      status: "PRESENT",
      found: {
        place: TOP,
        placeId: placeRefId(efs, TOP),
        author: E,
        role: "osMaintainer",
        target: fileE,
      },
      masked: [],
    });
    expect(r.status === "PRESENT" && r.basis.blockNumber > 0n).toBe(true);
    // An author outside the Lens never counts.
    expect(await loadConfig(efs, BAR, VIEW_KEY, { authorities: auth(F) })).toMatchObject({
      status: "ABSENT_PROVEN",
    });
  });

  it("the place comes before the Lens: a deeper place's setting wins over an earlier author's higher up", async () => {
    await set(wf, FOO, VIEW_KEY, fileF);
    expect(await loadConfig(efs, BAR, VIEW_KEY, { authorities: auth(E, F) })).toMatchObject({
      status: "PRESENT",
      found: { place: FOO, author: F, target: fileF },
    });
    // At one place, Lens order decides.
    await set(we, FOO, VIEW_KEY, fileE);
    expect(await loadConfig(efs, BAR, VIEW_KEY, { authorities: auth(E, F) })).toMatchObject({
      found: { place: FOO, author: E },
    });
    expect(await loadConfig(efs, BAR, VIEW_KEY, { authorities: auth(F, E) })).toMatchObject({
      found: { place: FOO, author: F },
    });
  });

  it("a MASKED 'no setting' hides the authors after it at that place only; the walk goes on up", async () => {
    // Fay masks hers at foo: for a Lens that ranks her first, Eve's at foo is hidden, so the walk reaches the top.
    await mask(wf, FOO, VIEW_KEY, 1n);
    expect(await loadConfig(efs, BAR, VIEW_KEY, { authorities: auth(F, E) })).toMatchObject({
      status: "PRESENT",
      found: { place: TOP, author: E },
      masked: [{ place: FOO, author: F, role: "user" }],
    });
    // Alone in the Lens, her mask hides no one, so it isn't listed; nothing else in that Lens: the default.
    expect(await loadConfig(efs, BAR, VIEW_KEY, { authorities: auth(F) })).toMatchObject({
      status: "ABSENT_PROVEN",
      masked: [],
    });
    // Ranked after Eve, her mask hides nothing: Eve's at foo decides.
    expect(await loadConfig(efs, BAR, VIEW_KEY, { authorities: auth(E, F) })).toMatchObject({
      found: { place: FOO, author: E },
      masked: [],
    });
  });

  it("keys are independent: the lens list is its own setting, cascading the same way", async () => {
    expect(await loadConfig(efs, BAR, LENS_LIST_KEY, { authorities: auth(E, F) })).toMatchObject({
      status: "ABSENT_PROVEN",
    });
    await set(wf, TOP, LENS_LIST_KEY, fileF);
    expect(await loadConfig(efs, BAR, LENS_LIST_KEY, { authorities: auth(E, F) })).toMatchObject({
      found: { place: TOP, author: F, target: fileF },
    });
    // The view is unchanged by it.
    expect(await loadConfig(efs, BAR, VIEW_KEY, { authorities: auth(E, F) })).toMatchObject({
      found: { place: FOO, author: E },
    });
  });

  it("a place with nothing above it: only itself; an address too, where anyone may state a setting", async () => {
    await set(wf, path("nmcfg2", "x"), VIEW_KEY, fileF);
    expect(await loadConfig(efs, path("nmcfg2"), VIEW_KEY, { authorities: auth(F) })).toMatchObject(
      {
        status: "ABSENT_PROVEN",
      },
    );
    const at: PlaceRef = { kind: "address", address: fay.address, words: [] };
    await set(we, at, VIEW_KEY, fileE);
    expect(
      await loadConfig(efs, at, VIEW_KEY, { authorities: auth(keyPrincipal(fay.address), E) }),
    ).toMatchObject({ status: "PRESENT", found: { place: at, author: E, target: fileE } });
  });

  it("a failed read is UNKNOWN, and a reply with the wrong number of heads at any place too, never 'not set'", async () => {
    const fail: Edit = () => ({ error: { code: -32000, message: "the node is sick" } });
    const sick = createEfs({
      rpcs: [fixture.rpcUrl],
      deployment,
      fetch: tampered({ [sel(ledgerViewsAbi, "headsAt")]: fail }),
    });
    expect(await loadConfig(sick, BAR, VIEW_KEY, { authorities: auth(E) })).toMatchObject({
      kind: "efs.config",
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
    expect(await loadConfig(short, BAR, VIEW_KEY, { authorities: auth(E, F) })).toMatchObject({
      status: "UNKNOWN",
      reason: { code: "RPC_ERROR" },
    });
  });

  it("refuses: a word that isn't folded, an address path with words below it, an empty key, an empty Lens", async () => {
    expect(() => placeRefId(efs, path("NMCfg"))).toThrow(/word 0/);
    expect(() => placeRefId(efs, path())).toThrow(/at least one word/);
    expect(() =>
      placeRefId(efs, { kind: "address", address: eve.address, words: ["notes"] }),
    ).toThrow(/address path/);
    await expect(loadConfig(efs, BAR, "", { authorities: auth(E) })).rejects.toThrow(/key/);
    await expect(loadConfig(efs, BAR, VIEW_KEY, { authorities: {} })).rejects.toThrow(
      /at least one/,
    );
  });

  it("never takes a Lens: a Lens, a list or an unknown role in its place is MISUSE", async () => {
    const as = (x: unknown) => ({ authorities: x }) as never;
    await expect(loadConfig(efs, BAR, VIEW_KEY, as(lens(E)))).rejects.toThrow(/never a Lens/);
    await expect(loadConfig(efs, BAR, VIEW_KEY, as([E]))).rejects.toThrow(/never a Lens/);
    await expect(loadConfig(efs, BAR, VIEW_KEY, as({ user: E, everyone: true }))).rejects.toThrow(
      /everyone/,
    );
    await expect(
      loadConfig(efs, BAR, VIEW_KEY, { authorities: auth(E), lens: lens(E) } as never),
    ).rejects.toThrow(/never a Lens/);
    await expect(loadConfig(efs, BAR, VIEW_KEY, {} as never)).rejects.toThrow(/authorities/);
  });

  it("the roles keep their order whatever the object's key order; one address in two roles counts once, first", async () => {
    // Fay (efsDefaults) has a lens-list setting at the top; Eve (user) has none there: Fay's wins, as efsDefaults.
    const r = await loadConfig(efs, BAR, LENS_LIST_KEY, {
      authorities: { efsDefaults: F, user: E },
    });
    expect(r).toMatchObject({ found: { place: TOP, author: F, role: "efsDefaults" } });
    // At foo both have a view; listed with efsDefaults first in the object, the user still goes first.
    expect(
      await loadConfig(efs, BAR, VIEW_KEY, { authorities: { efsDefaults: F, user: E } }),
    ).toMatchObject({ found: { place: FOO, author: E, role: "user" } });
    expect(
      await loadConfig(efs, BAR, LENS_LIST_KEY, { authorities: { user: F, osMaintainer: F } }),
    ).toMatchObject({ found: { author: F, role: "user" }, evidence: { requests: 3 } });
    // Fay's view mask at foo, with Fay in two roles: she is the last authority, so it hides no one (not listed).
    expect(
      await loadConfig(efs, BAR, VIEW_KEY, { authorities: { user: F, osMaintainer: F } }),
    ).toMatchObject({ status: "ABSENT_PROVEN", masked: [] });
  });
});

describe("readView (fixture): a place's view, by authorities or through a Lens", () => {
  it("by authorities it is loadConfig of efs/view; through a Lens the same walk with the Lens's authors", async () => {
    expect(await readView(efs, BAR, { authorities: auth(E, F) })).toMatchObject({
      key: VIEW_KEY,
      found: { place: FOO, author: E, role: "user" },
    });
    const r = await readView(efs, BAR, { lens: lens(F, E) });
    expect(r).toMatchObject({ key: VIEW_KEY, found: { place: TOP, author: E } });
    expect(r.status === "PRESENT" && "role" in r.found).toBe(false);
  });

  it("takes exactly one of the two", async () => {
    await expect(readView(efs, BAR, {} as never)).rejects.toThrow(/lens or authorities/);
    await expect(
      readView(efs, BAR, { lens: lens(E), authorities: auth(E) } as never),
    ).rejects.toThrow(/lens or authorities/);
  });
});
