// SPDX-License-Identifier: MIT
// Settings that cascade (James 2026-12-08, planning 7351a02 and 366e175): loadConfig(place, key, { authorities }) reads
// one PROPERTY key at the place and at every place above it, deepest first, and at each place the fixed authorities in
// order (the user, the OS maintainer, EFS defaults), never a Lens and never "everyone": config is sensitive. The first
// BOUND statement wins and says where it came from (which place, which author, which role). A MASKED "no setting"
// hides the authorities after it at that place only, and the walk goes on up. All at one block, one call per place,
// in one batch. The device layer is the client's. lensAt builds the effective Lens at a place (the base, with the
// place's community, a setting, right after the reader); loadView reads a view as data, through a Lens.
// Accounts of anvil's public development mnemonic (130, 131 and 133 sign, funded here; 132 is only an address), used
// by no other test file.
import { readFileSync } from "node:fs";
import { decodeFunctionResult, encodeFunctionData, encodeFunctionResult } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { ACTION, type ActionData, createWriter, memoryJournal } from "../../src/actions/index.ts";
import { createEfs, EVERYONE } from "../../src/client.ts";
import { type Address, type Hex, lower, type PrincipalId, ZERO_WORD } from "../../src/core/hex.ts";
import { planCreateFile } from "../../src/files/entries.ts";
import { listFolder, openHome, openPath } from "../../src/files/folders.ts";
import { ledgerAbi, ledgerViewsAbi, lensReaderAbi } from "../../src/generated/abis.ts";
import { PURPOSES } from "../../src/generated/constants.ts";
import { acceptSuggestedLens, type PlaceRef, suggestLens } from "../../src/names/links.ts";
import { contractPrincipal, keyPrincipal } from "../../src/protocol/keys.ts";
import { chainStatus } from "../../src/protocol/status.ts";
import {
  applyViewSources,
  COMMUNITY_KEY,
  LENS_LIST_KEY,
  lensAt,
  loadConfig,
  loadView,
  MAINTAINER_KEY,
  placeRefId,
  placesUp,
  VIEW_KEY,
} from "../../src/tags/config.ts";
import { topicItems } from "../../src/tags/read.ts";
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
const hal = mnemonicToAccount(MNEMONIC, { addressIndex: 133 }); // a third author, for one test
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
/** One raw PROPERTY statement, committed (planSetting is tested in place-settings.test.ts). */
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
/** A RELEASE of one's own statement: back to saying nothing, so the level inherits again. */
const release = (writer: typeof we, place: PlaceRef, key: string, expected: bigint) =>
  state(writer, {
    ...propertyAction(placeRefId(efs, place), propertyKey(key), ZERO_WORD, expected),
    kind: ACTION.RELEASE,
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
  for (const a of [eve, fay, hal])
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
    const r = await loadConfig(efs, BAR, VIEW_KEY, {
      order: "nearest",
      acceptPublished: true,
      authorities: auth(E, F),
    });
    expect(r).toMatchObject({ kind: "efs.config", status: "ABSENT_PROVEN" });
    expect("blocked" in r).toBe(false);
    expect(r.evidence.requests).toBe(3);
  });

  it("a setting above the place is found, and says where it came from", async () => {
    await set(we, TOP, VIEW_KEY, fileE);
    const r = await loadConfig(efs, BAR, VIEW_KEY, {
      order: "nearest",
      acceptPublished: true,
      authorities: auth(F, E),
    });
    expect(r).toMatchObject({
      status: "PRESENT",
      found: {
        place: TOP,
        placeId: placeRefId(efs, TOP),
        author: E,
        role: "osMaintainer",
        target: fileE,
      },
    });
    expect(r.status === "PRESENT" && r.basis.blockNumber > 0n).toBe(true);
    // An author outside the Lens never counts.
    expect(
      await loadConfig(efs, BAR, VIEW_KEY, {
        order: "nearest",
        acceptPublished: true,
        authorities: auth(F),
      }),
    ).toMatchObject({
      status: "ABSENT_PROVEN",
    });
  });

  it("the place comes before the Lens: a deeper place's setting wins over an earlier author's higher up", async () => {
    await set(wf, FOO, VIEW_KEY, fileF);
    expect(
      await loadConfig(efs, BAR, VIEW_KEY, {
        order: "nearest",
        acceptPublished: true,
        authorities: auth(E, F),
      }),
    ).toMatchObject({
      status: "PRESENT",
      found: { place: FOO, author: F, target: fileF },
    });
    // At one place, Lens order decides.
    await set(we, FOO, VIEW_KEY, fileE);
    expect(
      await loadConfig(efs, BAR, VIEW_KEY, {
        order: "nearest",
        acceptPublished: true,
        authorities: auth(E, F),
      }),
    ).toMatchObject({
      found: { place: FOO, author: E },
    });
    expect(
      await loadConfig(efs, BAR, VIEW_KEY, {
        order: "nearest",
        acceptPublished: true,
        authorities: auth(F, E),
      }),
    ).toMatchObject({
      found: { place: FOO, author: F },
    });
  });

  it("a mask is a block: it ends the read with no value and says who blocked it (PM ruling A)", async () => {
    // Fay unbinds her own value at foo: ranked first, her block ends the read there, and the top's value is not used.
    await mask(wf, FOO, VIEW_KEY, 1n);
    const r = await loadConfig(efs, BAR, VIEW_KEY, {
      order: "nearest",
      acceptPublished: true,
      authorities: auth(F, E),
    });
    expect(r).toMatchObject({
      status: "ABSENT_PROVEN",
      blocked: { place: FOO, placeId: placeRefId(efs, FOO), author: F, role: "user" },
    });
    expect("found" in r).toBe(false);
    expect(
      await loadConfig(efs, BAR, VIEW_KEY, {
        order: "nearest",
        acceptPublished: true,
        authorities: auth(F),
      }),
    ).toMatchObject({ status: "ABSENT_PROVEN", blocked: { place: FOO, author: F } });
    // Ranked after Eve, at the same place: Eve's value at foo comes first and decides.
    expect(
      await loadConfig(efs, BAR, VIEW_KEY, {
        order: "nearest",
        acceptPublished: true,
        authorities: auth(E, F),
      }),
    ).toMatchObject({ status: "PRESENT", found: { place: FOO, author: E } });
  });

  it("keys are independent: the lens list is its own setting, cascading the same way", async () => {
    expect(
      await loadConfig(efs, BAR, LENS_LIST_KEY, {
        order: "nearest",
        acceptPublished: true,
        authorities: auth(E, F),
      }),
    ).toMatchObject({
      status: "ABSENT_PROVEN",
    });
    await set(wf, TOP, LENS_LIST_KEY, fileF);
    expect(
      await loadConfig(efs, BAR, LENS_LIST_KEY, {
        order: "nearest",
        acceptPublished: true,
        authorities: auth(E, F),
      }),
    ).toMatchObject({
      found: { place: TOP, author: F, target: fileF },
    });
    // The view is unchanged by it.
    expect(
      await loadConfig(efs, BAR, VIEW_KEY, {
        order: "nearest",
        acceptPublished: true,
        authorities: auth(E, F),
      }),
    ).toMatchObject({
      found: { place: FOO, author: E },
    });
  });

  it("a place with nothing above it: only itself; an address too, where anyone may state a setting", async () => {
    await set(wf, path("nmcfg2", "x"), VIEW_KEY, fileF);
    expect(
      await loadConfig(efs, path("nmcfg2"), VIEW_KEY, {
        order: "nearest",
        acceptPublished: true,
        authorities: auth(F),
      }),
    ).toMatchObject({
      status: "ABSENT_PROVEN",
    });
    const at: PlaceRef = { kind: "address", address: fay.address, words: [] };
    await set(we, at, VIEW_KEY, fileE);
    expect(
      await loadConfig(efs, at, VIEW_KEY, {
        order: "nearest",
        acceptPublished: true,
        authorities: auth(keyPrincipal(fay.address), E),
      }),
    ).toMatchObject({ status: "PRESENT", found: { place: at, author: E, target: fileE } });
  });

  it("a failed read is UNKNOWN, and a reply with the wrong number of heads at any place too, never 'not set'", async () => {
    const fail: Edit = () => ({ error: { code: -32000, message: "the node is sick" } });
    const sick = createEfs({
      rpcs: [fixture.rpcUrl],
      deployment,
      fetch: tampered({ [sel(ledgerViewsAbi, "headsAt")]: fail }),
    });
    expect(
      await loadConfig(sick, BAR, VIEW_KEY, {
        order: "nearest",
        acceptPublished: true,
        authorities: auth(E),
      }),
    ).toMatchObject({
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
    expect(
      await loadConfig(short, BAR, VIEW_KEY, {
        order: "nearest",
        acceptPublished: true,
        authorities: auth(E, F),
      }),
    ).toMatchObject({
      status: "UNKNOWN",
      reason: { code: "RPC_ERROR" },
    });
    // A head state no release defines, at the top only (a place the walk would not reach): UNKNOWN, never skipped.
    let n = 0;
    const odd = createEfs({
      rpcs: [fixture.rpcUrl],
      deployment,
      fetch: tampered({
        [sel(ledgerViewsAbi, "headsAt")]: (result) => {
          if (n++ % 3 !== 2) return result;
          const out = decodeFunctionResult({
            abi: ledgerViewsAbi,
            functionName: "headsAt",
            data: result,
          } as never) as unknown as unknown[];
          const heads = (out[3] as Record<string, unknown>[]).map((h) => ({ ...h, state: 9 }));
          return encodeFunctionResult({
            abi: ledgerViewsAbi,
            functionName: "headsAt",
            result: out.map((x, i) => (i === 3 ? heads : x)) as never,
          } as never) as Hex;
        },
      }),
    });
    expect(
      await loadConfig(odd, BAR, VIEW_KEY, {
        order: "nearest",
        acceptPublished: true,
        authorities: auth(E, F),
      }),
    ).toMatchObject({ status: "UNKNOWN", reason: { code: "RPC_ERROR" } });
  });

  it("refuses: a word that isn't folded, an address path with words below it, an empty key, an empty Lens", async () => {
    expect(() => placeRefId(efs, path("NMCfg"))).toThrow(/word 0/);
    expect(() => placeRefId(efs, path())).toThrow(/at least one word/);
    expect(() =>
      placeRefId(efs, { kind: "address", address: eve.address, words: ["notes"] }),
    ).toThrow(/address path/);
    await expect(
      loadConfig(efs, BAR, "", { order: "nearest", acceptPublished: true, authorities: auth(E) }),
    ).rejects.toThrow(/key/);
    await expect(
      loadConfig(efs, BAR, VIEW_KEY, { order: "nearest", acceptPublished: true, authorities: {} }),
    ).rejects.toThrow(/at least one/);
  });

  it("never takes a Lens: a Lens, a list or an unknown role in its place is MISUSE", async () => {
    const as = (x: unknown) =>
      ({ order: "nearest", acceptPublished: true, authorities: x }) as never;
    await expect(loadConfig(efs, BAR, VIEW_KEY, as(lens(E)))).rejects.toThrow(/never a Lens/);
    await expect(loadConfig(efs, BAR, VIEW_KEY, as([E]))).rejects.toThrow(/never a Lens/);
    await expect(loadConfig(efs, BAR, VIEW_KEY, as({ user: E, everyone: true }))).rejects.toThrow(
      /everyone/,
    );
    await expect(
      loadConfig(efs, BAR, VIEW_KEY, {
        order: "nearest",
        acceptPublished: true,
        authorities: auth(E),
        lens: lens(E),
      } as never),
    ).rejects.toThrow(/never a Lens/);
    await expect(loadConfig(efs, BAR, VIEW_KEY, {} as never)).rejects.toThrow(/authorities/);
  });

  it("the roles keep their order whatever the object's key order; one address in two roles counts once, first", async () => {
    // Fay (efsDefaults) has a lens-list setting at the top; Eve (user) has none there: Fay's wins, as efsDefaults.
    const r = await loadConfig(efs, BAR, LENS_LIST_KEY, {
      order: "nearest",
      acceptPublished: true,
      authorities: { efsDefaults: F, user: E },
    });
    expect(r).toMatchObject({ found: { place: TOP, author: F, role: "efsDefaults" } });
    // At foo both have a view; listed with efsDefaults first in the object, the user still goes first.
    expect(
      await loadConfig(efs, BAR, VIEW_KEY, {
        order: "nearest",
        acceptPublished: true,
        authorities: { efsDefaults: F, user: E },
      }),
    ).toMatchObject({ found: { place: FOO, author: E, role: "user" } });
    expect(
      await loadConfig(efs, BAR, LENS_LIST_KEY, {
        order: "nearest",
        acceptPublished: true,
        authorities: { user: F, osMaintainer: F },
      }),
    ).toMatchObject({ found: { author: F, role: "user" }, evidence: { requests: 3 } });
    // Fay's view block at foo, with Fay in two roles: named once, in her first role.
    expect(
      await loadConfig(efs, BAR, VIEW_KEY, {
        order: "nearest",
        acceptPublished: true,
        authorities: { user: F, osMaintainer: F },
      }),
    ).toMatchObject({ status: "ABSENT_PROVEN", blocked: { place: FOO, author: F, role: "user" } });
  });
});

describe("the three rules of 2026-11-25 (planning Ideas.md, 'Settings inherit down a path')", () => {
  // The walk reads every place in one batch, deepest first: call k of each batch is the k-th place.
  const failing = (which: (k: number) => boolean) => {
    let n = 0;
    const edit: Edit = (result) =>
      which(n++ % 3) ? { error: { code: -32000, message: "this place can't be read" } } : result;
    return createEfs({
      rpcs: [fixture.rpcUrl],
      deployment,
      fetch: tampered({ [sel(ledgerViewsAbi, "headsAt")]: edit }),
    });
  };

  it("a: one place that can't be read stops the walk: UNKNOWN, never its parent's value", async () => {
    // A value at foo and above; only bar (the deepest) fails: the answer is UNKNOWN, not foo's.
    expect(
      await loadConfig(
        failing((k) => k === 0),
        BAR,
        VIEW_KEY,
        {
          order: "nearest",
          acceptPublished: true,
          authorities: auth(E, F),
        },
      ),
    ).toMatchObject({ status: "UNKNOWN" });
    // Only the top fails, below a value found at foo: still UNKNOWN (every reply is checked before any is used).
    expect(
      await loadConfig(
        failing((k) => k === 2),
        BAR,
        VIEW_KEY,
        {
          order: "nearest",
          acceptPublished: true,
          authorities: auth(E, F),
        },
      ),
    ).toMatchObject({ status: "UNKNOWN" });
    expect(
      await loadView(
        failing((k) => k === 1),
        BAR,
        { order: "author", lens: lens(E, F) },
      ),
    ).toMatchObject({ status: "UNKNOWN" });
  });

  it("b: a child blocks inheritance with a lone negative (T-4's primitive), and a release takes it back", async () => {
    // Eve never stated the lens list at bar: her block there is a lone negative.
    await mask(we, BAR, LENS_LIST_KEY, 0n);
    // Fay's lens list at the top is not inherited: blocked at bar, by Eve, and the app's default applies.
    expect(
      await loadConfig(efs, BAR, LENS_LIST_KEY, {
        order: "nearest",
        acceptPublished: true,
        authorities: auth(E, F),
      }),
    ).toMatchObject({
      status: "ABSENT_PROVEN",
      blocked: { place: BAR, placeId: placeRefId(efs, BAR), author: E, role: "user" },
    });
    // Eve's block counts only where Eve is an authority.
    expect(
      await loadConfig(efs, BAR, LENS_LIST_KEY, {
        order: "nearest",
        acceptPublished: true,
        authorities: auth(F),
      }),
    ).toMatchObject({ status: "PRESENT", found: { place: TOP, author: F } });
    // Read at foo (above the block), Fay's value is still found.
    expect(
      await loadConfig(efs, FOO, LENS_LIST_KEY, {
        order: "nearest",
        acceptPublished: true,
        authorities: auth(E, F),
      }),
    ).toMatchObject({ found: { place: TOP, author: F } });
    // Eve releases it: bar says nothing again and inherits Fay's.
    await release(we, BAR, LENS_LIST_KEY, 1n);
    expect(
      await loadConfig(efs, BAR, LENS_LIST_KEY, {
        order: "nearest",
        acceptPublished: true,
        authorities: auth(E, F),
      }),
    ).toMatchObject({ status: "PRESENT", found: { place: TOP, author: F } });
  });

  it("c: nearest place first (the default, James 2026-12-08), or the most trusted author first", async () => {
    const K = "test/order";
    await set(wf, FOO, K, fileF);
    await set(we, TOP, K, fileE);
    const read = (order: "nearest" | "author", ...ps: PrincipalId[]) =>
      loadConfig(efs, BAR, K, { order, acceptPublished: true, authorities: auth(...ps) });
    expect(await read("nearest", E, F)).toMatchObject({ found: { place: FOO, author: F } });
    expect(await read("author", E, F)).toMatchObject({ found: { place: TOP, author: E } });
    expect(await read("author", F, E)).toMatchObject({ found: { place: FOO, author: F } });
    // No order: nearest (James 2026-12-08), on loadConfig and loadView alike (timings aside).
    const bare = ({ evidence: _, ...r }: { evidence: unknown }) => r;
    expect(
      bare(await loadConfig(efs, BAR, K, { acceptPublished: true, authorities: auth(E, F) })),
    ).toEqual(bare(await read("nearest", E, F)));
    expect(bare(await loadView(efs, BAR, { lens: lens(E, F) }))).toEqual(
      bare(await loadView(efs, BAR, { order: "nearest", lens: lens(E, F) })),
    );
    await expect(
      loadConfig(efs, BAR, K, {
        order: "deepest",
        acceptPublished: true,
        authorities: auth(E),
      } as never),
    ).rejects.toThrow(/order/);
    await expect(loadView(efs, BAR, { lens: lens(E), order: "up" } as never)).rejects.toThrow(
      /order/,
    );
  });

  it("c: a block ends the read in either order; by author, never on a less trusted author's value", async () => {
    const K = "test/order-mask";
    await mask(we, FOO, K, 0n); // Eve: a lone negative at foo
    await set(wf, FOO, K, fileF);
    await set(wf, TOP, K, fileF);
    for (const order of ["author", "nearest"] as const) {
      expect(
        await loadConfig(efs, BAR, K, { order, acceptPublished: true, authorities: auth(E, F) }),
      ).toMatchObject({
        status: "ABSENT_PROVEN",
        blocked: { place: FOO, author: E, role: "user" },
      });
      expect(
        await loadConfig(efs, BAR, K, { order, acceptPublished: true, authorities: auth(F, E) }),
      ).toMatchObject({
        status: "PRESENT",
        found: { place: FOO, author: F },
      });
    }
    const B = "test/order-block";
    await mask(we, FOO, B, 0n);
    await set(wf, BAR, B, fileF);
    // By author, Eve (first) blocked at foo: the read ends there, never on Fay's value at bar. Nearest first, Fay's at
    // bar comes first.
    expect(
      await loadConfig(efs, BAR, B, {
        order: "author",
        acceptPublished: true,
        authorities: auth(E, F),
      }),
    ).toMatchObject({ status: "ABSENT_PROVEN", blocked: { place: FOO, author: E } });
    expect(
      await loadConfig(efs, BAR, B, {
        order: "nearest",
        acceptPublished: true,
        authorities: auth(E, F),
      }),
    ).toMatchObject({ status: "PRESENT", found: { place: BAR, author: F } });
  });

  it("a block by the first author hides two later authors' values at its place, in either order", async () => {
    const K = "test/mask-once";
    const wh = await writerFor(hal);
    await mask(we, FOO, K, 0n);
    await set(wf, FOO, K, fileF);
    await set(wh, FOO, K, fileF);
    for (const order of ["nearest", "author"] as const) {
      const r = await loadConfig(efs, BAR, K, {
        order,
        acceptPublished: true,
        authorities: auth(E, F, wh.principal),
      });
      expect(r).toMatchObject({ status: "ABSENT_PROVEN" });
      expect(r.status === "ABSENT_PROVEN" && r.blocked).toEqual({
        from: "chain",
        place: FOO,
        placeId: placeRefId(efs, FOO),
        author: E,
        role: "user",
      });
    }
  });

  it("the nearest order equals LensReader.resolveManyAt over the same places and list (values, blocks, releases)", async () => {
    const K = "test/differential";
    const wh = await writerFor(hal);
    const H = wh.principal;
    const levels = placesUp(BAR).map((place) => ({
      purpose: PURPOSES.property,
      subject: placeRefId(efs, place),
      role: propertyKey(K),
      place,
    }));
    const lensReader = (efs.deployment.readers as { lens: Hex }).lens;
    const call = async (to: Hex, data: Hex, block: bigint) => {
      const res = await fetch(fixture.rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "eth_call",
          params: [{ to, data }, `0x${block.toString(16)}`],
        }),
      });
      return ((await res.json()) as { result: Hex }).result;
    };
    /** The chain's own answer: one resolveManyAt at the block, read path first (first level that says something). */
    const chain = async (ps: PrincipalId[], block: bigint) => {
      const counts = decodeFunctionResult({
        abi: ledgerAbi,
        functionName: "counts",
        data: await call(
          efs.deployment.ledger as Hex,
          encodeFunctionData({ abi: ledgerAbi, functionName: "counts" }),
          block,
        ),
      }) as readonly bigint[];
      const zero = {
        executionSet: ZERO_WORD,
        revision: 0,
        indexGeneration: 0,
        registryMutations: 0n,
        admissionHighWater: 0n,
        phase: 0,
      };
      const [q, got] = decodeFunctionResult({
        abi: lensReaderAbi,
        functionName: "resolveManyAt",
        data: await call(
          lensReader,
          encodeFunctionData({
            abi: lensReaderAbi,
            functionName: "resolveManyAt",
            args: [ps, levels.map(({ place: _, ...c }) => c), counts[0] as bigint, zero],
          }),
          block,
        ),
      }) as unknown as [
        { status: number },
        readonly { status: number; principalId: Hex; target: Hex }[],
      ];
      expect(chainStatus(q.status)).toBe("PRESENT");
      for (const [k, sel] of got.entries()) {
        const st = chainStatus(sel.status);
        const place = (levels[k] as { place: PlaceRef }).place;
        if (st === "PRESENT")
          return {
            status: "PRESENT",
            place,
            author: lower(sel.principalId),
            target: lower(sel.target),
          };
        if (st === "MASKED") return { status: "BLOCKED", place, author: lower(sel.principalId) };
        if (st !== "ABSENT_PROVEN") return { status: st };
      }
      return { status: "ABSENT_PROVEN" };
    };
    /** The SDK's walk, in the same shape. */
    const sdk = async (ps: PrincipalId[]) => {
      const r = await loadConfig(efs, BAR, K, {
        order: "nearest",
        acceptPublished: true,
        authorities: auth(...ps),
      });
      if (r.status === "PRESENT" && r.found.from === "chain")
        return {
          block: r.basis.blockNumber,
          got: {
            status: "PRESENT",
            place: r.found.place,
            author: lower(r.found.author),
            target: lower(r.found.target),
          },
        };
      if (r.status === "ABSENT_PROVEN") {
        // loadConfig reads at a block (only loadView's token-alone answer has no basis).
        if (!r.basis) throw new Error("ABSENT_PROVEN with no basis");
        return {
          block: r.basis.blockNumber,
          got:
            r.blocked?.from === "chain"
              ? { status: "BLOCKED", place: r.blocked.place, author: lower(r.blocked.author) }
              : { status: "ABSENT_PROVEN" },
        };
      }
      throw new Error(r.status === "UNKNOWN" ? `UNKNOWN: ${r.reason.code}` : "a device value");
    };
    const orders: PrincipalId[][] = [
      [E, F, H],
      [E, H, F],
      [F, E, H],
      [F, H, E],
      [H, E, F],
      [H, F, E],
      [E, F],
      [F, E],
      [F],
      [H],
    ];
    const compare = async (label: string, expectBlocked: boolean) => {
      let blocks = 0;
      for (const ps of orders) {
        const { block, got } = await sdk(ps);
        expect(got, `${label}, lens ${ps.map((p) => p.slice(-4)).join(",")}`).toEqual(
          await chain(ps, block),
        );
        if (got.status === "BLOCKED") blocks++;
      }
      expect(blocks > 0, `${label}: some lens is blocked`).toBe(expectBlocked);
    };
    await compare("nothing set", false);
    await set(wf, TOP, K, fileF); // Fay: a value at the top
    await set(we, FOO, K, fileE); // Eve: a value at foo
    await mask(wh, BAR, K, 0n); // Hal: a lone negative (a block) at bar
    await compare("values and a lone negative", true);
    await mask(we, FOO, K, 1n); // Eve unbinds her own value at foo: a block
    await compare("an unbind of one's own value", true);
    await release(wh, BAR, K, 1n); // Hal takes his block back
    await release(we, FOO, K, 2n); // and Eve hers: both levels inherit again
    await compare("released", false);
  });
});

describe("authorities given as addresses: each one's author identity at the read block", () => {
  it("a key account's address is its key principal; once it has code, its Realm contract principal", async () => {
    // Fay's lens-list setting at the top was stated by her key principal.
    expect(
      await loadConfig(efs, BAR, LENS_LIST_KEY, {
        order: "nearest",
        acceptPublished: true,
        authorities: { user: fay.address },
      }),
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
        await loadConfig(efs, BAR, LENS_LIST_KEY, {
          order: "nearest",
          acceptPublished: true,
          authorities: { user: fay.address },
        }),
      ).toMatchObject({ status: "ABSENT_PROVEN" });
      // Her principal id, given as an id, is used as it is.
      expect(
        await loadConfig(efs, BAR, LENS_LIST_KEY, {
          order: "nearest",
          acceptPublished: true,
          authorities: { user: F },
        }),
      ).toMatchObject({ found: { author: F } });
    } finally {
      await rpc("anvil_setCode", [fay.address, "0x"]);
    }
  });
});

describe("lensAt: the effective Lens at a place (the base, with the place's community after the reader)", () => {
  it("no community anywhere on the walk: the reader, then the base", async () => {
    const r = await lensAt(efs, BAR, {
      order: "nearest",
      reader: F,
      base: lens(E),
      acceptPublished: true,
      authorities: auth(E),
    });
    expect(r).toMatchObject({ kind: "efs.lensAt", status: "PRESENT", spliced: null });
    expect(r.status === "PRESENT" && r.lens.principals).toEqual([F, E]);
  });

  it("a community set above the place by an authority is spliced in right after the reader", async () => {
    await set(we, TOP, COMMUNITY_KEY, homeId(gil.address));
    const r = await lensAt(efs, BAR, {
      order: "nearest",
      reader: F,
      base: lens(E),
      acceptPublished: true,
      authorities: auth(E),
    });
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
      await lensAt(efs, BAR, {
        order: "nearest",
        reader: F,
        base: lens(E),
        acceptPublished: true,
        authorities: auth(F),
      }),
    ).toMatchObject({ spliced: null });
    // No reader: the community first; one already in the base counts once, in its first place.
    const noReader = await lensAt(efs, BAR, {
      order: "nearest",
      base: lens(E, G),
      acceptPublished: true,
      authorities: auth(E),
    });
    expect(noReader.status === "PRESENT" && noReader.lens.principals).toEqual([G, E]);
  });

  it("a community that is a contract joins as its Realm contract principal", async () => {
    await set(we, FOO, COMMUNITY_KEY, homeId(efs.deployment.ledger));
    const r = await lensAt(efs, BAR, {
      order: "nearest",
      reader: F,
      base: lens(E),
      acceptPublished: true,
      authorities: auth(E),
    });
    const C = contractPrincipal(efs.deployment.realmOrigin, efs.deployment.ledger);
    expect(r).toMatchObject({ spliced: { principal: C, source: { place: FOO } } });
    expect(r.status === "PRESENT" && r.lens.principals).toEqual([F, C, E]);
  });

  it("a community value that is not an address is ignored (named), never a stranger in the Lens", async () => {
    await set(wf, BAR, COMMUNITY_KEY, fileF);
    const r = await lensAt(efs, BAR, {
      order: "nearest",
      reader: E,
      base: lens(E),
      acceptPublished: true,
      authorities: auth(F),
    });
    expect(r).toMatchObject({
      status: "PRESENT",
      spliced: null,
      ignored: { place: BAR, author: F, target: fileF },
    });
    expect(r.status === "PRESENT" && r.lens.principals).toEqual([E]);
  });

  it("an address place splices its own address after the reader, as an address page does", async () => {
    const at: PlaceRef = { kind: "address", address: gil.address, words: [] };
    const r = await lensAt(efs, at, {
      order: "nearest",
      reader: F,
      base: lens(E),
      acceptPublished: true,
      authorities: auth(E),
    });
    expect(r).toMatchObject({ spliced: { from: "address", principal: G } });
    expect(r.status === "PRESENT" && r.lens.principals).toEqual([F, G, E]);
  });

  it("a community blocked at a child is not inherited: no splice, and the block is named", async () => {
    await mask(we, BAR, COMMUNITY_KEY, 0n);
    const r = await lensAt(efs, BAR, {
      order: "nearest",
      reader: F,
      base: lens(E),
      acceptPublished: true,
      authorities: auth(E),
    });
    expect(r).toMatchObject({ spliced: null, blocked: { place: BAR, author: E, role: "user" } });
    expect(r.status === "PRESENT" && r.lens.principals).toEqual([F, E]);
  });

  it("a failed read is UNKNOWN; a Lens over 64 principals, or authorities that are a Lens, is MISUSE", async () => {
    const fail: Edit = () => ({ error: { code: -32000, message: "the node is sick" } });
    const sick = createEfs({
      rpcs: [fixture.rpcUrl],
      deployment,
      fetch: tampered({ [sel(ledgerViewsAbi, "headsAt")]: fail }),
    });
    expect(
      await lensAt(sick, BAR, {
        order: "nearest",
        reader: F,
        base: lens(E),
        acceptPublished: true,
        authorities: auth(E),
      }),
    ).toMatchObject({ kind: "efs.lensAt", status: "UNKNOWN" });
    const many = Array.from(
      { length: 63 },
      (_, i) => `0x${"0".repeat(24)}${(i + 1).toString(16).padStart(40, "0")}` as PrincipalId,
    );
    await expect(
      lensAt(efs, BAR, {
        order: "nearest",
        reader: F,
        base: lens(...many),
        acceptPublished: true,
        authorities: auth(E),
      }),
    ).rejects.toThrow(/64/);
    await expect(
      lensAt(efs, BAR, {
        order: "nearest",
        reader: F,
        base: lens(E),
        acceptPublished: true,
        authorities: lens(E),
      } as never),
    ).rejects.toThrow(/never a Lens/);
  });
});

describe("loadView: a place's view is data, read through the effective Lens", () => {
  it("the same walk over a Lens, with no roles; authorities in its place are MISUSE", async () => {
    // Fay first: her block at foo ends the read (a block by the Lens's first author), with no role.
    const r = await loadView(efs, BAR, { order: "nearest", lens: lens(F, E) });
    expect(r).toMatchObject({
      key: VIEW_KEY,
      status: "ABSENT_PROVEN",
      blocked: { place: FOO, author: F },
    });
    expect(r.status === "ABSENT_PROVEN" && r.blocked && "role" in r.blocked).toBe(false);
    expect(await loadView(efs, BAR, { order: "nearest", lens: lens(E, F) })).toMatchObject({
      found: { place: FOO, author: E },
    });
    await expect(
      loadView(efs, BAR, {
        order: "nearest",
        acceptPublished: true,
        authorities: auth(E),
      } as never),
    ).rejects.toThrow(/a Lens, never authorities/);
    await expect(loadView(efs, BAR, {} as never)).rejects.toThrow(/lens/);
  });

  it("through lensAt: the effective Lens's view, and a reader's own block comes first", async () => {
    // The effective Lens at bar, read without Fay: Eve's view at foo.
    const at = await lensAt(efs, BAR, {
      order: "nearest",
      base: lens(E),
      acceptPublished: true,
      authorities: auth(E),
    });
    if (at.status !== "PRESENT") throw new Error(at.status);
    expect(at.lens.principals).toEqual([E]); // the community is blocked at bar (Eve's block, above): no splice
    expect(await loadView(efs, BAR, { order: "nearest", lens: at.lens })).toMatchObject({
      status: "PRESENT",
      found: { place: FOO, author: E },
    });
    // With Fay reading, she comes first: her own block at foo ends the read.
    const mine = await lensAt(efs, BAR, {
      order: "nearest",
      reader: F,
      base: lens(E),
      acceptPublished: true,
      authorities: auth(E),
    });
    if (mine.status !== "PRESENT") throw new Error(mine.status);
    expect(await loadView(efs, BAR, { order: "nearest", lens: mine.lens })).toMatchObject({
      status: "ABSENT_PROVEN",
      blocked: { place: FOO, author: F },
    });
  });
});

describe("D2 (PM 2026-12-08): view sources are applied by an explicit call, never inside a read", () => {
  const H = keyPrincipal(hal.address);
  const viewAt = async () => {
    const v = await loadView(efs, BAR, { lens: lens(E, F) });
    if (v.status !== "PRESENT" || v.found.from !== "chain") throw new Error(v.status);
    return v; // Eve's view at foo (the loadView block above)
  };

  it("sources go after every explicit author, marked with who added them and where; the SDK's value says which", async () => {
    const v = await viewAt();
    const vl = applyViewSources(efs, lens(E, F), v, [G, hal.address, F]);
    expect(vl).toEqual({
      kind: "efs.viewLens",
      principals: [E, F, G, H],
      explicit: [E, F],
      added: [
        { principal: G, addedBy: E, place: FOO },
        { principal: H, addedBy: E, place: FOO },
      ],
      // F is already explicit: not added again, and nothing names her as a source.
      place: FOO,
    });
    // Nothing to add: still a ViewLens over the explicit Lens (the app shows it the same way).
    expect(applyViewSources(efs, lens(E, F), v, [])).toMatchObject({
      principals: [E, F],
      added: [],
    });
  });

  it("only loadView's own PRESENT result, by an author in the explicit Lens; a source never adds sources", async () => {
    const v = await viewAt();
    // A copy, or an edited author, is not the SDK's value.
    expect(() => applyViewSources(efs, lens(E, F), { ...v }, [G])).toThrow(/loadView returned/);
    expect(() =>
      applyViewSources(efs, lens(E, F), { ...v, found: { ...v.found, author: F } } as never, [G]),
    ).toThrow(/loadView returned/);
    // A loadConfig result is not a view.
    const c = await loadConfig(efs, BAR, VIEW_KEY, { authorities: auth(E) });
    expect(() => applyViewSources(efs, lens(E), c as never, [G])).toThrow(/loadView returned/);
    // The view's author must be in the explicit Lens it is applied to.
    expect(() => applyViewSources(efs, lens(F), v, [G])).toThrow(/explicit Lens/);
    // No view found: nothing to apply.
    const none = await loadView(efs, BAR, { lens: lens(F, E) });
    expect(none.status).toBe("ABSENT_PROVEN");
    expect(() => applyViewSources(efs, lens(F, E), none, [G])).toThrow(/a view loadView found/);
    // Sources can't add sources: a ViewLens is not an explicit Lens.
    const vl = applyViewSources(efs, lens(E, F), v, [G]);
    expect(() => applyViewSources(efs, vl, v, [H])).toThrow(/explicit Lens, not a ViewLens/);
    // A source that is neither an address nor a principal id.
    expect(() => applyViewSources(efs, lens(E, F), v, ["nobody" as never])).toThrow(/sources\[0\]/);
  });

  it("a suggested Lens the reader accepted is the sender's view, never the reader's explicit Lens (PM's reading)", async () => {
    const v = await viewAt();
    const accepted = acceptSuggestedLens(suggestLens(lens(E, F)));
    expect(() => applyViewSources(efs, accepted, v, [G])).toThrow(/suggested Lens/);
    // The mark is on the SDK's object: a caller who copies the principals into a Lens of its own gets past it, so
    // keeping a suggestion out of the explicit Lens is the caller's duty (documented).
    expect(
      applyViewSources(efs, { principals: [...accepted.principals] }, v, [G]).added,
    ).toHaveLength(1);
  });

  it("a full Lens names the sources it could not add; nothing is dropped silently", async () => {
    const v = await viewAt();
    const max = efs.deployment.limits.maxLensPrincipals;
    const many = Array.from(
      { length: max },
      (_, i) => `0x${(i + 1).toString(16).padStart(40, "0")}` as Address,
    );
    const vl = applyViewSources(efs, lens(E, F), v, many);
    expect(vl.principals).toHaveLength(max);
    expect(vl.added).toHaveLength(max - 2);
    expect(vl.notAdded).toEqual(many.slice(max - 2).map((a) => keyPrincipal(a)));
  });

  it("everyone: sources go before the token; the token's own count is not an author", async () => {
    const v = await viewAt();
    const vl = applyViewSources(efs, { principals: [E, F, EVERYONE] }, v, [G, hal.address]);
    expect(vl.principals).toEqual([E, F, G, H, EVERYONE]);
    expect(vl.explicit).toEqual([E, F, EVERYONE]);
    expect(vl.added.map((a) => a.principal)).toEqual([G, H]);
    expect(vl.refused).toBeUndefined();
    // The size counts authors: a full set of sources still leaves the token last.
    const max = efs.deployment.limits.maxLensPrincipals;
    const many = Array.from(
      { length: max },
      (_, i) => `0x${(i + 1).toString(16).padStart(40, "0")}` as Address,
    );
    const full = applyViewSources(efs, [E, F, EVERYONE], v, many);
    expect(full.principals).toHaveLength(max + 1);
    expect(full.principals.at(-1)).toBe(EVERYONE);
    // No sources is no sources.
    expect(applyViewSources(efs, lens(E, F), v, []).principals).toEqual([E, F]);
  });

  it("everyone: a stored view naming the token is refused as a view, never thrown; the page reads on under the explicit Lens", async () => {
    // Eve's stored view at foo, as loadView read it; its sources as the client parsed them name the token.
    const v = await viewAt();
    for (const explicit of [lens(E, F), { principals: [E, F, EVERYONE] }]) {
      const vl = applyViewSources(efs, explicit, v, [G, EVERYONE as never]);
      expect(vl).toMatchObject({
        kind: "efs.viewLens",
        principals: explicit.principals,
        explicit: explicit.principals,
        added: [],
        refused: { code: "VIEW_NAMES_EVERYONE", retry: "never" },
        place: { kind: "path", words: ["nmcfg", "foo"] },
      });
      expect(vl.refused?.detail).toMatch(/names everyone as a source/);
    }
  });

  it("everyone: a view is read from the Lens's listed authors only; the token alone reads nothing", async () => {
    const plain = await loadView(efs, BAR, { lens: lens(E, F) });
    const withToken = await loadView(efs, BAR, { lens: [E, F, EVERYONE] });
    const { evidence: _a, ...p } = plain;
    const { evidence: _b, ...w } = withToken;
    expect(w).toEqual(p); // the same answer at the same block; only the attempts' timings differ
    expect(withToken.evidence.requests).toBe(plain.evidence.requests);
    const alone = await loadView(efs, BAR, { lens: [EVERYONE] });
    expect(alone).toEqual({
      kind: "efs.config",
      status: "ABSENT_PROVEN",
      key: VIEW_KEY,
      reason: expect.objectContaining({ code: "NO_LISTED_AUTHORS", retry: "never" }),
      evidence: { attempts: [], requests: 0 },
    });
    // An empty list is no one, never everyone (ruling 2).
    await expect(loadView(efs, BAR, { lens: [] })).rejects.toThrow(
      /pass \[EVERYONE\] to read everyone/,
    );
  });

  it("everyone: lensAt keeps a base's token last; an empty base is no base authors, as on main", async () => {
    const r = await lensAt(efs, BAR, { reader: F, base: [E, EVERYONE], authorities: auth(E) });
    expect(r.status).toBe("PRESENT");
    const ps = r.status === "PRESENT" ? r.lens.principals : [];
    expect(ps[0]).toBe(F);
    expect(ps.at(-1)).toBe(EVERYONE);
    expect(ps.indexOf(E)).toBe(ps.length - 2);
    const bare = await lensAt(efs, BAR, { reader: F, base: [], authorities: auth(E) });
    const withE = await lensAt(efs, BAR, { reader: F, base: [E], authorities: auth(E) });
    if (bare.status !== "PRESENT" || withE.status !== "PRESENT") throw new Error("not read");
    expect(bare.lens.principals).toEqual(withE.lens.principals.filter((p) => p !== E));
    expect(bare.lens.principals).not.toContain(EVERYONE);
  });

  it("a ViewLens is refused by loadView, loadConfig and lensAt: a source's own view is never read", async () => {
    const vl = applyViewSources(efs, lens(E, F), await viewAt(), [G]);
    await expect(loadView(efs, BAR, { lens: vl })).rejects.toThrow(/ViewLens/);
    await expect(
      loadConfig(efs, BAR, VIEW_KEY, { authorities: auth(E), lens: vl } as never),
    ).rejects.toThrow(/never a Lens/);
    await expect(loadConfig(efs, BAR, VIEW_KEY, { authorities: vl } as never)).rejects.toThrow(
      /ViewLens/,
    );
    await expect(lensAt(efs, BAR, { authorities: auth(E), base: vl })).rejects.toThrow(/ViewLens/);
    await expect(openHome(efs, eve.address, { base: vl })).rejects.toThrow(/ViewLens/);
  });

  it("a read with a ViewLens outside its place's subtree is MISUSE; a created folder is the caller's duty", async () => {
    const vl = applyViewSources(efs, lens(E, F), await viewAt(), [G]);
    // Inside foo's subtree: reads as any Lens does.
    expect(
      (await listFolder(efs, { kind: "path", words: ["nmcfg", "foo", "bar"] }, { lens: vl })).kind,
    ).toBe("efs.folderPage");
    expect(
      (await listFolder(efs, { kind: "path", words: ["nmcfg", "foo"] }, { lens: vl })).kind,
    ).toBe("efs.folderPage");
    // Outside: the parent, a sibling, a home.
    for (const at of [
      { kind: "path", words: ["nmcfg"] },
      { kind: "path", words: ["nmcfg", "food"] },
      { kind: "home", address: eve.address },
    ] as const)
      await expect(listFolder(efs, at, { lens: vl })).rejects.toThrow(/outside the view's place/);
    await expect(topicItems(efs, ["nmcfg", "other"], { lens: vl })).rejects.toThrow(
      /outside the view's place/,
    );
    await expect(
      openPath(efs, { kind: "home", address: eve.address, names: ["x.txt"] }, { lens: vl }),
    ).rejects.toThrow(/outside the view's place/);
    // A created folder (a files-directory/1 record): no cheap check, so the caller keeps the Lens to its place.
    expect(
      (
        await listFolder(
          efs,
          { kind: "folder", directory: `0x${"ab".repeat(32)}` as never },
          { lens: vl },
        )
      ).kind,
    ).toBe("efs.folderPage");
  });
});

describe("D1 (PM 2026-12-08): device values, the user's published values, the maintainer key", () => {
  const PLACE = path("nmcfg", "foo", "bar");
  it("the user's own published value is offered, never applied, until the call accepts it", async () => {
    const K = "test/d1-offer";
    await set(we, FOO, K, fileE); // the user (Eve) at foo
    await set(wf, TOP, K, fileF); // the maintainer (Fay) at the top
    const r = await loadConfig(efs, PLACE, K, { authorities: auth(E, F) });
    expect(r).toMatchObject({
      status: "PRESENT",
      found: { from: "chain", place: TOP, author: F, role: "osMaintainer", target: fileF },
      offered: { from: "chain", place: FOO, author: E, role: "user", target: fileE },
    });
    const yes = await loadConfig(efs, PLACE, K, { acceptPublished: true, authorities: auth(E, F) });
    expect(yes).toMatchObject({ found: { place: FOO, author: E, role: "user" } });
    expect("offered" in yes).toBe(false);
    // Only the user's own statements wait for the yes: the maintainer's and EFS defaults' apply.
    expect(await loadConfig(efs, PLACE, K, { authorities: auth(undefined, E, F) })).toMatchObject({
      found: { place: FOO, author: E, role: "osMaintainer" },
    });
  });

  it("a published block is offered too, and blocks only once accepted", async () => {
    const K = "test/d1-block";
    await mask(we, FOO, K, 0n);
    await set(wf, TOP, K, fileF);
    const r = await loadConfig(efs, PLACE, K, { authorities: auth(E, F) });
    expect(r).toMatchObject({
      status: "PRESENT",
      found: { place: TOP, author: F },
      offered: { from: "chain", place: FOO, author: E, role: "user" },
    });
    expect(r.status === "PRESENT" && r.offered && "target" in r.offered).toBe(false);
    expect(
      await loadConfig(efs, PLACE, K, { acceptPublished: true, authorities: auth(E, F) }),
    ).toMatchObject({ status: "ABSENT_PROVEN", blocked: { from: "chain", place: FOO, author: E } });
  });

  it("device values: first at their place, but a nearer maintainer value beats a farther device value (James's arcade case)", async () => {
    const K = "test/d1-device";
    await set(wf, FOO, K, fileF); // the maintainer at foo (the specific place)
    // The user's device value at the top (general): the maintainer's nearer value wins.
    const general = [{ place: TOP, value: { theme: "dark" } }];
    expect(
      await loadConfig(efs, PLACE, K, { authorities: auth(E, F), device: general }),
    ).toMatchObject({ found: { from: "chain", place: FOO, author: F } });
    // At the same place the device comes first.
    const here = [{ place: FOO, value: "mine" }];
    expect(
      await loadConfig(efs, PLACE, K, { authorities: auth(E, F), device: here }),
    ).toMatchObject({
      found: { from: "device", place: FOO, placeId: placeRefId(efs, FOO), value: "mine" },
    });
    // A device block ends the read; a device value at a place off the walk is ignored.
    expect(
      await loadConfig(efs, PLACE, K, {
        authorities: auth(E, F),
        device: [
          { place: FOO, block: true },
          { place: path("elsewhere"), value: 1 },
        ],
      }),
    ).toMatchObject({ status: "ABSENT_PROVEN", blocked: { from: "device", place: FOO } });
    // By author, the device is the first column: its value anywhere on the walk wins.
    expect(
      await loadConfig(efs, PLACE, K, {
        order: "author",
        authorities: auth(E, F),
        device: general,
      }),
    ).toMatchObject({ found: { from: "device", place: TOP } });
  });

  it("an offer is only what the walk passed over: a device value that decides first leaves nothing offered", async () => {
    const K = "test/d1-reach";
    await set(we, TOP, K, fileE);
    const r = await loadConfig(efs, PLACE, K, {
      authorities: auth(E),
      device: [{ place: FOO, value: 7 }],
    });
    expect(r).toMatchObject({ found: { from: "device", place: FOO } });
    expect("offered" in r).toBe(false);
  });

  it("refuses: a malformed device value, two for one place, a non-boolean acceptPublished", async () => {
    const K = "test/d1-misuse";
    const o = (x: Record<string, unknown>) => ({ authorities: auth(E), ...x }) as never;
    await expect(loadConfig(efs, PLACE, K, o({ device: {} }))).rejects.toThrow(/device/);
    await expect(loadConfig(efs, PLACE, K, o({ device: [{ place: FOO }] }))).rejects.toThrow(
      /device\[0\]/,
    );
    await expect(
      loadConfig(efs, PLACE, K, o({ device: [{ place: FOO, value: 1, block: true }] })),
    ).rejects.toThrow(/device\[0\]/);
    await expect(
      loadConfig(efs, PLACE, K, o({ device: [{ place: FOO, block: false }] })),
    ).rejects.toThrow(/device\[0\]/);
    await expect(
      loadConfig(
        efs,
        PLACE,
        K,
        o({
          device: [
            { place: TOP, value: 1 },
            { place: TOP, value: 2 },
          ],
        }),
      ),
    ).rejects.toThrow(/twice/);
    await expect(loadConfig(efs, PLACE, K, o({ acceptPublished: "yes" }))).rejects.toThrow(
      /acceptPublished/,
    );
  });

  it("the maintainer key is read from the device and the user only: any other authority is MISUSE", async () => {
    for (const a of [auth(E, F), auth(undefined, F), auth(E, undefined, F)])
      await expect(loadConfig(efs, PLACE, MAINTAINER_KEY, { authorities: a })).rejects.toThrow(
        /device and the user only/,
      );
    expect(await loadConfig(efs, PLACE, MAINTAINER_KEY, { authorities: auth(E) })).toMatchObject({
      status: "ABSENT_PROVEN",
    });
  });

  it("lensAt: the user's own published community is offered, not spliced, until accepted; a device community splices", async () => {
    const place = path("nmcfg", "d1c");
    await set(
      we,
      place,
      COMMUNITY_KEY,
      `0x${"00".repeat(12)}${gil.address.slice(2).toLowerCase()}` as Hex,
    );
    const r = await lensAt(efs, place, { authorities: auth(E) });
    expect(r).toMatchObject({
      status: "PRESENT",
      spliced: null,
      offered: { from: "chain", author: E, role: "user" },
    });
    expect(await lensAt(efs, place, { authorities: auth(E), acceptPublished: true })).toMatchObject(
      { spliced: { from: "community", principal: G } },
    );
    expect(
      await lensAt(efs, place, {
        authorities: auth(E),
        device: [{ place, value: gil.address }],
      }),
    ).toMatchObject({
      spliced: { from: "community", principal: G, source: { from: "device", value: gil.address } },
    });
  });
});
