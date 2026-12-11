// SPDX-License-Identifier: MIT
// planSetting (PM 2026-12-09): the public planner for a setting or a view at a place. A writer publishes a value for a
// key at a place (a path or an address), takes it back (release: the level inherits again), or blocks it ("none here,
// and don't use my parent's"). Every case reads back through the readers the client uses: loadConfig, loadView and
// lensAt. Accounts of anvil's public development mnemonic (180 and 181 sign, funded here; 182 is only an address), used
// by no other test file.
import { readFileSync } from "node:fs";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { createWriter, memoryJournal } from "../../src/actions/index.ts";
import { sequenceEffect } from "../../src/actions/sequence.ts";
import { createEfs } from "../../src/client.ts";
import type { Address, Hex, PrincipalId } from "../../src/core/hex.ts";
import { planCreateFile } from "../../src/files/entries.ts";
import type { PlaceRef } from "../../src/names/links.ts";
import { keyPrincipal } from "../../src/protocol/keys.ts";
import {
  COMMUNITY_KEY,
  LENS_LIST_KEY,
  lensAt,
  loadConfig,
  loadView,
  placeRefId,
  VIEW_KEY,
} from "../../src/tags/config.ts";
import { planSetting } from "../../src/tags/statements.ts";
import { propertyKey } from "../../src/tags/topics.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8")) as Record<string, unknown>;
const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
const MNEMONIC = "test test test test test test test test test test test junk"; // anvil's public dev mnemonic
const ivy = mnemonicToAccount(MNEMONIC, { addressIndex: 180 });
const jon = mnemonicToAccount(MNEMONIC, { addressIndex: 181 });
const kit = mnemonicToAccount(MNEMONIC, { addressIndex: 182 }); // a community address: never signs
const journal = memoryJournal();
const writerFor = (account: typeof ivy) =>
  createWriter(efs, { authorizer: { kind: "local", profile: "direct", account }, journal });
let wi: Awaited<ReturnType<typeof writerFor>>;
let wj: Awaited<ReturnType<typeof writerFor>>;
let I: PrincipalId;
let J: PrincipalId;
let fileI: Hex;
const path = (...words: string[]): PlaceRef => ({ kind: "path", words });
const TOP = path("nmset");
const FOO = path("nmset", "foo");
const BAR = path("nmset", "foo", "bar");
const file = (subject: Hex) => ({ kind: "file", subject }) as const;
const address = (a: Address) => ({ kind: "address", address: a }) as const;

type Planned = Awaited<ReturnType<typeof planSetting>>;
const send = async (writer: typeof wi, planned: Planned) => {
  if (planned.status !== "PLANNED")
    throw new Error(
      `not planned: ${JSON.stringify(planned, (_k, v) => (typeof v === "bigint" ? `${v}` : v))}`,
    );
  expect((await writer.runSequence(planned.parts)).state).toBe("COMPLETE");
  return planned;
};

beforeAll(async () => {
  for (const a of [ivy, jon])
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
  wi = await writerFor(ivy);
  wj = await writerFor(jon);
  I = wi.principal;
  J = wj.principal;
  const p = await planCreateFile(efs, wi, {
    folder: { kind: "home", address: ivy.address },
    name: "view.json",
    content: new TextEncoder().encode('{"schema":"efs-view/1"}'),
  });
  if (p.status !== "PLANNED") throw new Error(p.status);
  expect((await wi.runSequence(p.parts)).state).toBe("COMPLETE");
  fileI = (p.review as { file: { subject: Hex } }).file.subject;
}, 120_000);

describe("planSetting: publish, release and block a setting at a place", () => {
  it("publishes a view at a new path: registers the path first, says it is public and permanent, reads back through loadView", async () => {
    const p = await send(
      wi,
      await planSetting(efs, wi, { place: FOO, key: VIEW_KEY, value: file(fileI) }),
    );
    expect(p.review).toMatchObject({
      kind: "efs.settingReview",
      action: "publish",
      author: I,
      place: FOO,
      placeId: placeRefId(efs, FOO),
      key: VIEW_KEY,
      keyId: propertyKey(VIEW_KEY),
      value: file(fileI),
      target: fileI,
      before: null,
    });
    expect(p.review.notice).toMatch(/public/);
    expect(p.review.notice).toMatch(/permanent/);
    expect(p.review.newTopics.map((x) => x.words)).toEqual([["nmset"], ["nmset", "foo"]]);
    for (const part of p.parts)
      for (const e of part.effects) expect(e.text).toMatch(/^Publish.*\(public and permanent\)$/);
    expect(sequenceEffect(p.parts)).toEqual({
      kind: "settings.setting",
      place: placeRefId(efs, FOO),
      key: propertyKey(VIEW_KEY),
      name: VIEW_KEY,
      action: "publish",
      target: fileI,
    });
    // Read as data, through a Lens, from a deeper place.
    expect(await loadView(efs, BAR, { lens: { principals: [I] } })).toMatchObject({
      status: "PRESENT",
      found: { from: "chain", place: FOO, author: I, target: fileI },
    });
    // The same again: UNCHANGED, nothing to send. Another place under it: nothing more to register.
    expect(
      await planSetting(efs, wi, { place: FOO, key: VIEW_KEY, value: file(fileI) }),
    ).toMatchObject({ kind: "efs.settingPlan", status: "REFUSED", code: "UNCHANGED" });
    const deeper = await planSetting(efs, wi, {
      place: FOO,
      key: LENS_LIST_KEY,
      value: file(fileI),
    });
    expect(deeper.status === "PLANNED" && deeper.review.newTopics).toEqual([]);
  });

  it("a community (an address) is spliced by lensAt; a block below stops it; a release lets the level inherit again", async () => {
    await send(
      wj,
      await planSetting(efs, wj, { place: TOP, key: COMMUNITY_KEY, value: address(kit.address) }),
    );
    const at = (place: PlaceRef) =>
      lensAt(efs, place, { authorities: { efsDefaults: J, osMaintainer: I } });
    expect(await at(BAR)).toMatchObject({
      status: "PRESENT",
      spliced: {
        from: "community",
        address: kit.address.toLowerCase(),
        principal: keyPrincipal(kit.address),
      },
    });
    // Ivy, ranked first, blocks the community at foo: "none here, and don't use my parent's".
    const b = await send(
      wi,
      await planSetting(efs, wi, { place: FOO, key: COMMUNITY_KEY, block: true }),
    );
    expect(b.review).toMatchObject({ action: "block", before: null });
    expect(b.review.notice).toMatch(/public/);
    const blocked = await at(BAR);
    expect(blocked).toMatchObject({
      status: "PRESENT",
      spliced: null,
      blocked: { from: "chain", place: FOO, author: I, role: "osMaintainer" },
    });
    // Blocking again changes nothing.
    expect(
      await planSetting(efs, wi, { place: FOO, key: COMMUNITY_KEY, block: true }),
    ).toMatchObject({
      status: "REFUSED",
      code: "UNCHANGED",
    });
    // Ivy takes the block back: the level inherits Jon's community again.
    const r = await send(
      wi,
      await planSetting(efs, wi, { place: FOO, key: COMMUNITY_KEY, release: true }),
    );
    expect(r.review).toMatchObject({
      action: "release",
      before: { state: "MASKED" },
      newTopics: [],
    });
    expect(await at(BAR)).toMatchObject({
      spliced: { from: "community", address: kit.address.toLowerCase() },
    });
    // Nothing left to take back.
    expect(
      await planSetting(efs, wi, { place: FOO, key: COMMUNITY_KEY, release: true }),
    ).toMatchObject({
      status: "REFUSED",
      code: "NOT_STATED",
    });
  });

  it("the lens list through loadConfig: a value, a block over one's own value, a release", async () => {
    const cfg = () =>
      loadConfig(efs, BAR, LENS_LIST_KEY, { authorities: { osMaintainer: J, efsDefaults: I } });
    await send(
      wi,
      await planSetting(efs, wi, { place: BAR, key: LENS_LIST_KEY, value: file(fileI) }),
    );
    expect(await cfg()).toMatchObject({
      status: "PRESENT",
      found: { place: BAR, author: I, role: "efsDefaults", target: fileI },
    });
    // Ivy blocks over her own value at bar: an unbind of it.
    const b = await send(
      wi,
      await planSetting(efs, wi, { place: BAR, key: LENS_LIST_KEY, block: true }),
    );
    expect(b.review.before).toEqual({ state: "BOUND", target: fileI });
    expect(await cfg()).toMatchObject({
      status: "ABSENT_PROVEN",
      blocked: { place: BAR, author: I, role: "efsDefaults" },
    });
    // Jon's value at the top is not reached while Ivy's block stands below it; her release lets it through.
    await send(
      wj,
      await planSetting(efs, wj, { place: TOP, key: LENS_LIST_KEY, value: file(fileI) }),
    );
    expect(await cfg()).toMatchObject({ status: "ABSENT_PROVEN", blocked: { author: I } });
    await send(wi, await planSetting(efs, wi, { place: BAR, key: LENS_LIST_KEY, release: true }));
    expect(await cfg()).toMatchObject({
      status: "PRESENT",
      found: { place: TOP, author: J, role: "osMaintainer" },
    });
  });

  it("an address place: a view at Jon's address, read by loadView at that address", async () => {
    const home: PlaceRef = { kind: "address", address: jon.address, words: [] };
    const p = await send(
      wj,
      await planSetting(efs, wj, { place: home, key: VIEW_KEY, value: file(fileI) }),
    );
    expect(p.review.newTopics).toEqual([]);
    expect(await loadView(efs, home, { lens: { principals: [J] } })).toMatchObject({
      status: "PRESENT",
      found: { author: J, target: fileI },
    });
  });

  it("a topic this same plan registers is a value that exists: the registration lands first", async () => {
    const at = path("nmset2", "x");
    const parent = { kind: "topic", id: placeRefId(efs, path("nmset2")) } as const;
    const p = await planSetting(efs, wi, { place: at, key: "nmtest/related", value: parent });
    expect(p.status).toBe("PLANNED");
    await send(wi, p);
    expect(
      await loadConfig(efs, at, "nmtest/related", { authorities: { efsDefaults: I } }),
    ).toMatchObject({ status: "PRESENT", found: { target: parent.id } });
  });

  it("a value that does not exist is refused before anything is sent", async () => {
    expect(
      await planSetting(efs, wi, {
        place: TOP,
        key: VIEW_KEY,
        value: file(`0x${"ab".repeat(32)}`),
      }),
    ).toMatchObject({ status: "REFUSED", code: "TARGET_ABSENT" });
  });

  it("MISUSE: not one verb, a value of the wrong kind for a known key, text that cannot be a word", async () => {
    const bad = async (input: unknown, re: RegExp) =>
      expect(planSetting(efs, wi, input as never)).rejects.toThrow(re);
    await bad({ place: TOP, key: VIEW_KEY }, /one of value, release or block/);
    await bad(
      { place: TOP, key: VIEW_KEY, value: file(fileI), block: true },
      /one of value, release or block/,
    );
    await bad({ place: TOP, key: VIEW_KEY, value: address(kit.address) }, /efs\/view.*a file/);
    await bad(
      { place: TOP, key: LENS_LIST_KEY, value: address(kit.address) },
      /efs\/lenslist.*a file/,
    );
    await bad({ place: TOP, key: COMMUNITY_KEY, value: file(fileI) }, /efs\/community.*an address/);
    // A typed word is folded and said so (PM ruling A: test/integration/typed-names.test.ts); only text that cannot be
    // a word is refused, naming the rule and the character.
    await bad(
      { place: path("a\u202eb"), key: VIEW_KEY, value: file(fileI) },
      /bidi-control.*U\+202E/,
    );
    await bad({ place: path("c++"), key: VIEW_KEY, value: file(fileI) }, /code 3.*U\+002B/);
    await bad({ place: TOP, key: "", value: file(fileI) }, /non-empty/);
    await bad({ place: TOP, key: "", block: true }, /non-empty/);
    // A label's key is planLabel's: a setting never writes over a label (or masks one).
    await bad({ place: TOP, key: "label:en", value: file(fileI) }, /planLabel/);
    await bad({ place: TOP, key: "label:en", block: true }, /planLabel/);
    await bad(
      { place: TOP, key: VIEW_KEY, value: null },
      /one of value, release or block|a TagTarget|is not a file/,
    );
    // An address place's entry is the address itself: lensAt never reads a community there.
    await bad(
      {
        place: { kind: "address", address: jon.address, words: [] },
        key: COMMUNITY_KEY,
        value: address(kit.address),
      },
      /address place/,
    );
  });
});
