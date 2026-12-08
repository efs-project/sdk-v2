// SPDX-License-Identifier: MIT
// Settings that cascade (James 2026-12-08, planning 7351a02 and 366e175): loadConfig(place, key, { authorities }) reads
// one PROPERTY key at the place and at every place above it, deepest first, and at each place the fixed authorities in
// order (the user, the OS maintainer, EFS defaults), never a Lens and never "everyone": config is sensitive. The first
// BOUND statement wins and says where it came from (which place, which author, which role). A MASKED "no setting"
// hides the authorities after it at that place only, and the walk goes on up. All at one block, one call per place,
// in one batch. The device layer is the client's. lensAt builds the effective Lens at a place (the base, with the
// place's community, a setting, right after the reader); loadView reads a view as data, through a Lens.
// Accounts of anvil's public development mnemonic (130 and 131 sign, funded here; 132 is only an address), used by no
// other test file.
import { readFileSync } from "node:fs";
import { decodeFunctionResult, encodeFunctionResult } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { ACTION, type ActionData, createWriter, memoryJournal } from "../../src/actions/index.ts";
import { createEfs } from "../../src/client.ts";
import { type Address, type Hex, lower, type PrincipalId, ZERO_WORD } from "../../src/core/hex.ts";
import { planCreateFile } from "../../src/files/entries.ts";
import { ledgerViewsAbi } from "../../src/generated/abis.ts";
import type { PlaceRef } from "../../src/names/links.ts";
import { contractPrincipal, keyPrincipal } from "../../src/protocol/keys.ts";
import {
  COMMUNITY_KEY,
  LENS_LIST_KEY,
  lensAt,
  loadConfig,
  loadView,
  placeRefId,
  placesUp,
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
const gil = mnemonicToAccount(MNEMONIC, { addressIndex: 132 }); // a community address: never signs here
const G = keyPrincipal(gil.address);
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

describe("authorities given as addresses: each one's author identity at the read block", () => {
  it("a key account's address is its key principal; once it has code, its Realm contract principal", async () => {
    // Fay's lens-list setting at the top was stated by her key principal.
    expect(
      await loadConfig(efs, BAR, LENS_LIST_KEY, { authorities: { user: fay.address } }),
    ).toMatchObject({ found: { place: TOP, author: F, role: "user" }, evidence: { requests: 4 } });
    // With code at her address, the address is a contract: its principal is not her key principal any more.
    const rpc = (method: string, params: unknown[]) =>
      fetch(fixture.rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
    await rpc("anvil_setCode", [fay.address, "0x6001600055"]);
    try {
      expect(
        await loadConfig(efs, BAR, LENS_LIST_KEY, { authorities: { user: fay.address } }),
      ).toMatchObject({ status: "ABSENT_PROVEN" });
      // Her principal id, given as an id, is used as it is.
      expect(await loadConfig(efs, BAR, LENS_LIST_KEY, { authorities: { user: F } })).toMatchObject(
        { found: { author: F } },
      );
    } finally {
      await rpc("anvil_setCode", [fay.address, "0x"]);
    }
  });
});

describe("lensAt: the effective Lens at a place (the base, with the place's community after the reader)", () => {
  it("no community anywhere on the walk: the reader, then the base", async () => {
    const r = await lensAt(efs, BAR, { reader: F, base: lens(E), authorities: auth(E) });
    expect(r).toMatchObject({ kind: "efs.lensAt", status: "PRESENT", spliced: null });
    expect(r.status === "PRESENT" && r.lens.principals).toEqual([F, E]);
  });

  it("a community set above the place by an authority is spliced in right after the reader", async () => {
    await set(we, TOP, COMMUNITY_KEY, homeId(gil.address));
    const r = await lensAt(efs, BAR, { reader: F, base: lens(E), authorities: auth(E) });
    expect(r).toMatchObject({
      status: "PRESENT",
      spliced: {
        from: "community",
        address: lower(gil.address),
        principal: G,
        source: { place: TOP, author: E, role: "user" },
      },
    });
    expect(r.status === "PRESENT" && r.lens.principals).toEqual([F, G, E]);
    // Only an authority's community counts: Fay's, outside the authorities, never does.
    expect(
      await lensAt(efs, BAR, { reader: F, base: lens(E), authorities: auth(F) }),
    ).toMatchObject({ spliced: null });
    // No reader: the community first; one already in the base counts once, in its first place.
    const noReader = await lensAt(efs, BAR, { base: lens(E, G), authorities: auth(E) });
    expect(noReader.status === "PRESENT" && noReader.lens.principals).toEqual([G, E]);
  });

  it("a community that is a contract joins as its Realm contract principal", async () => {
    await set(we, FOO, COMMUNITY_KEY, homeId(efs.deployment.ledger));
    const r = await lensAt(efs, BAR, { reader: F, base: lens(E), authorities: auth(E) });
    const C = contractPrincipal(efs.deployment.realmOrigin, efs.deployment.ledger);
    expect(r).toMatchObject({ spliced: { principal: C, source: { place: FOO } } });
    expect(r.status === "PRESENT" && r.lens.principals).toEqual([F, C, E]);
  });

  it("a community value that is not an address is ignored (named), never a stranger in the Lens", async () => {
    await set(wf, BAR, COMMUNITY_KEY, fileF);
    const r = await lensAt(efs, BAR, { reader: E, base: lens(E), authorities: auth(F) });
    expect(r).toMatchObject({
      status: "PRESENT",
      spliced: null,
      ignored: { place: BAR, author: F, target: fileF },
    });
    expect(r.status === "PRESENT" && r.lens.principals).toEqual([E]);
  });

  it("an address place splices its own address after the reader, as an address page does", async () => {
    const at: PlaceRef = { kind: "address", address: gil.address, words: [] };
    const r = await lensAt(efs, at, { reader: F, base: lens(E), authorities: auth(E) });
    expect(r).toMatchObject({ spliced: { from: "address", principal: G } });
    expect(r.status === "PRESENT" && r.lens.principals).toEqual([F, G, E]);
  });

  it("a failed read is UNKNOWN; a Lens over 64 principals, or authorities that are a Lens, is MISUSE", async () => {
    const fail: Edit = () => ({ error: { code: -32000, message: "the node is sick" } });
    const sick = createEfs({
      rpcs: [fixture.rpcUrl],
      deployment,
      fetch: tampered({ [sel(ledgerViewsAbi, "headsAt")]: fail }),
    });
    expect(
      await lensAt(sick, BAR, { reader: F, base: lens(E), authorities: auth(E) }),
    ).toMatchObject({ kind: "efs.lensAt", status: "UNKNOWN" });
    const many = Array.from(
      { length: 63 },
      (_, i) => `0x${"0".repeat(24)}${(i + 1).toString(16).padStart(40, "0")}` as PrincipalId,
    );
    await expect(
      lensAt(efs, BAR, { reader: F, base: lens(...many), authorities: auth(E) }),
    ).rejects.toThrow(/64/);
    await expect(
      lensAt(efs, BAR, { reader: F, base: lens(E), authorities: lens(E) } as never),
    ).rejects.toThrow(/never a Lens/);
  });
});

describe("loadView: a place's view is data, read through the effective Lens", () => {
  it("the same walk over a Lens, with no roles; authorities in its place are MISUSE", async () => {
    const r = await loadView(efs, BAR, { lens: lens(F, E) });
    expect(r).toMatchObject({ key: VIEW_KEY, found: { place: TOP, author: E } });
    expect(r.status === "PRESENT" && "role" in r.found).toBe(false);
    expect(await loadView(efs, BAR, { lens: lens(E, F) })).toMatchObject({
      found: { place: FOO, author: E },
    });
    await expect(loadView(efs, BAR, { authorities: auth(E) } as never)).rejects.toThrow(
      /a Lens, never authorities/,
    );
    await expect(loadView(efs, BAR, {} as never)).rejects.toThrow(/lens/);
  });

  it("through lensAt: the community's view counts where the community sits", async () => {
    // Gil (the community at the top) has no view; the effective Lens still reads every author in it.
    const at = await lensAt(efs, BAR, { reader: F, base: lens(E), authorities: auth(E) });
    if (at.status !== "PRESENT") throw new Error(at.status);
    expect(await loadView(efs, BAR, { lens: at.lens })).toMatchObject({
      status: "PRESENT",
      found: { author: E },
    });
  });
});
