// SPDX-License-Identifier: MIT
// Properties on a real chain (James 2026-12-10: "properties are core in v2; a node's display name is a property").
// planProperty sets and releases any key on any node, and every case reads back through propertyOf and propertiesAt:
// a text, a record, a file and an address value on a place, a file subject and a home; two authors under a Lens (the
// first who has spoken decides, and a "no value here" blocks); a key nobody set; a subject or a value the chain does
// not have; and endpoints that lie (every ABI output kept, so each fails on the state, never on decoding). A label is
// the property label:<lang>: what planLabel writes, propertyOf reads, and a winning label bound to a non-text is no usable label for
// labelOf, never an UNKNOWN for everyone.
// Accounts 780 and 781 of anvil's public development mnemonic sign (funded here); used by no other test file.
import { readFileSync } from "node:fs";
import { decodeFunctionResult, encodeFunctionResult, keccak256, toHex } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { ACTION, createWriter, memoryJournal } from "../../src/actions/index.ts";
import { sequenceEffect } from "../../src/actions/sequence.ts";
import { createEfs } from "../../src/client.ts";
import { type Address, type Hex, lower, type PrincipalId } from "../../src/core/hex.ts";
import { planCreateFile } from "../../src/files/entries.ts";
import { ledgerReadsAbi, ledgerViewsAbi } from "../../src/generated/abis.ts";
import { PURPOSES } from "../../src/generated/constants.ts";
import { labelOf, topicName } from "../../src/tags/names.ts";
import { propertiesAt, propertyOf } from "../../src/tags/properties.ts";
import { planLabel, planProperty } from "../../src/tags/statements.ts";
import {
  blockAction,
  homeId,
  labelKey,
  pathId,
  propertyAction,
  propertyKey,
  textRecordId,
  topicTypesOf,
} from "../../src/tags/topics.ts";
import { type Edit, sel, tampered } from "./tamper.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8")) as Record<string, unknown>;
const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
const T = topicTypesOf(efs.deployment);
const MNEMONIC = "test test test test test test test test test test test junk"; // anvil's public dev mnemonic
const amy = mnemonicToAccount(MNEMONIC, { addressIndex: 780 });
const ben = mnemonicToAccount(MNEMONIC, { addressIndex: 781 });
const journal = memoryJournal();
const writerFor = (account: typeof amy) =>
  createWriter(efs, { authorizer: { kind: "local", profile: "direct", account }, journal });
let wa: Awaited<ReturnType<typeof writerFor>>;
let wb: Awaited<ReturnType<typeof writerFor>>;
let A: PrincipalId;
let B: PrincipalId;
let fileA: Hex;
let revA: Hex;
const lens = (...ps: PrincipalId[]) => ({ principals: ps });
// Words and texts unique to this run: the integration suite shares one chain across files, so a word page or a text
// another file already published would change this file's counts of fresh registrations (main CI 48685524925).
const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 36 ** 4).toString(36)}`;
const ROOT = `nmprops-${RUN}`;
const W2 = `cars-${RUN}`;
const PLACE = [ROOT, W2];
const CARS = `Cars ${RUN}`;
const LICENSE = `CC-BY-4.0 ${RUN}`;
const OTHER = `0x${"5e".repeat(20)}` as Address;

type Planned = Awaited<ReturnType<typeof planProperty>>;
const send = async (writer: typeof wa, planned: Planned | Promise<Planned>) => {
  const p = await planned;
  if (p.status !== "PLANNED")
    throw new Error(
      `not planned: ${JSON.stringify(p, (_k, v) => (typeof v === "bigint" ? `${v}` : v))}`,
    );
  expect((await writer.runSequence(p.parts)).state).toBe("COMPLETE");
  return p;
};
/** A raw statement of the writer's own, sent as is (what a careless or hostile writer could say). */
const raw = async (writer: typeof wa, action: ReturnType<typeof propertyAction>) => {
  const p = await writer.planActions({
    actions: [action],
    bodies: ["0x"],
    effects: [{ code: "test.raw", args: {} }],
  });
  if (p.status !== "PLANNED") throw new Error(p.status);
  expect((await writer.run(p.plan)).reconcile?.outcome).toBe("COMMITTED");
};
const readProp = async (
  subject: Parameters<typeof propertyOf>[1],
  key: Parameters<typeof propertyOf>[2],
  ...ps: PrincipalId[]
) => propertyOf(efs, subject, key, { lens: lens(...ps) });

beforeAll(async () => {
  for (const a of [amy, ben])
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
  wa = await writerFor(amy);
  wb = await writerFor(ben);
  A = wa.principal;
  B = wb.principal;
  const p = await planCreateFile(efs, wa, {
    folder: { kind: "home", address: amy.address },
    name: "props.txt",
    content: new TextEncoder().encode("a file with properties"),
  });
  if (p.status !== "PLANNED") throw new Error(p.status);
  expect((await wa.runSequence(p.parts)).state).toBe("COMPLETE");
  fileA = (p.review as { file: { subject: Hex } }).file.subject;
  revA = (p.review as { revision: Hex }).revision;
}, 120_000);

describe("planProperty: set any key on any node, read back", () => {
  it("a text on a new place registers the place and the text in one save; the signed actions are the review", async () => {
    const p = await send(
      wa,
      planProperty(efs, wa, {
        subject: PLACE,
        key: "display name",
        value: { kind: "text", text: CARS },
      }),
    );
    const placeId = pathId(T, PLACE);
    const textId = textRecordId(T, CARS);
    expect(p.review).toMatchObject({
      kind: "efs.propertyReview",
      author: A,
      subject: { kind: "topic", words: PLACE, id: placeId },
      // The named key's canonical form, in the review before signing: the space folds to an underscore.
      key: { lane: "named", name: "display_name", reserved: false },
      keyId: propertyKey("display_name"),
      remove: false,
      value: { kind: "text", text: CARS },
      target: textId,
      before: null,
      newTopics: [{ words: [ROOT] }, { words: PLACE }],
      records: 4, // two word pages, the path record, the text
    });
    // The last action is the statement the review describes; the effect names it.
    const last = p.parts.at(-1)?.actions.at(-1);
    expect(last).toMatchObject({
      kind: ACTION.BIND,
      purpose: PURPOSES.property,
      subject: placeId,
      role: propertyKey("display_name"),
      target: textId,
    });
    expect(sequenceEffect(p.parts)).toEqual({
      kind: "tags.property",
      subject: placeId,
      key: propertyKey("display_name"),
      name: "display_name",
      remove: false,
      target: textId,
    });
    expect(p.parts.at(-1)?.effects[0]?.text).toBe(
      `Set display_name on /${ROOT}/${W2} to "${CARS}"`,
    );
    expect(await readProp(PLACE, "display name", A)).toMatchObject({
      status: "PRESENT",
      subject: placeId,
      property: {
        key: { lane: "named", name: "display_name" },
        author: A,
        target: textId,
        value: { kind: "text", text: CARS, record: textId },
      },
    });
    // The same place by id reads the same.
    expect(await readProp({ kind: "topic", id: placeId }, "display name", A)).toMatchObject({
      status: "PRESENT",
      property: { value: { text: CARS } },
    });
  });

  it("a record, a file and an address value; on a file subject and on a home", async () => {
    await send(
      wa,
      planProperty(efs, wa, {
        subject: PLACE,
        key: "readme",
        value: { kind: "revision", recordId: revA },
      }),
    );
    await send(
      wa,
      planProperty(efs, wa, {
        subject: PLACE,
        key: "moved-to",
        value: { kind: "address", address: OTHER },
      }),
    );
    const onFile = await send(
      wa,
      planProperty(efs, wa, {
        subject: { kind: "file", subject: fileA },
        key: "license",
        value: { kind: "text", text: LICENSE },
      }),
    );
    expect(onFile.review).toMatchObject({
      subject: { kind: "thing", ref: { kind: "file", subject: fileA }, id: fileA },
      newTopics: [],
      records: 1,
    });
    await send(
      wa,
      planProperty(efs, wa, {
        subject: { kind: "file", subject: fileA },
        key: "source",
        value: { kind: "file", subject: fileA },
      }),
    );
    // A home: given as a home or as an address target, one subject.
    await send(
      wa,
      planProperty(efs, wa, {
        subject: { kind: "home", address: amy.address },
        key: "avatar",
        value: { kind: "file", subject: fileA },
      }),
    );
    expect(
      await planProperty(efs, wa, {
        subject: { kind: "address", address: amy.address },
        key: "avatar",
        value: { kind: "file", subject: fileA },
      }),
    ).toMatchObject({ status: "REFUSED", code: "UNCHANGED" });

    expect(await readProp(PLACE, "readme", A)).toMatchObject({
      property: { value: { kind: "record", record: lower(revA) } },
    });
    const rec = await readProp(PLACE, "readme", A);
    expect(
      rec.status === "PRESENT" && rec.property.value.kind === "record" && rec.property.value.typeId,
    ).toBe(lower(efs.deployment.typeIds["files-root/1"] as Hex));
    expect(await readProp(PLACE, "moved-to", A)).toMatchObject({
      property: { value: { kind: "address", address: OTHER } },
    });
    expect(await readProp({ kind: "file", subject: fileA }, "license", A)).toMatchObject({
      subject: lower(fileA),
      property: { value: { kind: "text", text: LICENSE } },
    });
    expect(await readProp({ kind: "file", subject: fileA }, "source", A)).toMatchObject({
      property: { value: { kind: "file", subject: lower(fileA) } },
    });
    for (const s of [
      { kind: "home", address: amy.address } as const,
      { kind: "address", address: amy.address } as const,
    ])
      expect(await readProp(s, "avatar", A)).toMatchObject({
        subject: homeId(amy.address),
        property: { value: { kind: "file", subject: lower(fileA) } },
      });

    // Every key of the place, with its value, one page; named where the caller knows the key.
    const page = await propertiesAt(efs, PLACE, {
      lens: lens(A),
      keys: ["display name", "readme"],
    });
    expect(page).toMatchObject({
      status: "PRESENT",
      finished: true,
      coverage: { state: "COMPLETE" },
    });
    if (page.status !== "PRESENT") throw new Error(page.status);
    expect(
      page.rows.map((r) => [r.key, r.keyId, r.unknown, r.author, r.lensIndex, r.value.kind]),
    ).toEqual([
      ["display_name", propertyKey("display_name"), undefined, A, 0, "text"],
      ["readme", propertyKey("readme"), undefined, A, 0, "record"],
      // a key the caller did not name: an unknown key id, never dropped and never guessed
      [undefined, propertyKey("moved-to"), true, A, 0, "address"],
    ]);
    // Each row agrees with propertyOf.
    for (const r of page.rows) {
      const one = await readProp(PLACE, r.key ?? "moved-to", A);
      expect(one.status === "PRESENT" && one.property.value).toEqual(r.value);
    }
    const fileProps = await propertiesAt(
      efs,
      { kind: "file", subject: fileA },
      {
        lens: lens(A),
        keys: ["license", "source"],
      },
    );
    expect(fileProps.status === "PRESENT" && fileProps.rows.map((r) => [r.key, r.value])).toEqual([
      ["license", { kind: "text", text: LICENSE, record: textRecordId(T, LICENSE) }],
      ["source", { kind: "file", subject: lower(fileA) }],
    ]);
  });

  it("the same value again is UNCHANGED; a new one re-binds; remove releases; nothing to remove is NOT_STATED", async () => {
    const S = { kind: "file", subject: fileA } as const;
    expect(
      await planProperty(efs, wa, {
        subject: S,
        key: "license",
        value: { kind: "text", text: LICENSE },
      }),
    ).toMatchObject({ status: "REFUSED", code: "UNCHANGED" });
    const changed = await send(
      wa,
      planProperty(efs, wa, { subject: S, key: "license", value: { kind: "text", text: "MIT" } }),
    );
    expect(changed.review).toMatchObject({
      before: { state: "BOUND", target: textRecordId(T, LICENSE) },
      target: textRecordId(T, "MIT"),
    });
    expect(await readProp(S, "license", A)).toMatchObject({ property: { value: { text: "MIT" } } });
    const removed = await send(
      wa,
      planProperty(efs, wa, { subject: S, key: "license", remove: true }),
    );
    expect(removed.review).toMatchObject({ remove: true, before: { state: "BOUND" } });
    expect(removed.review.value).toBeUndefined();
    expect(sequenceEffect(removed.parts)).toEqual({
      kind: "tags.property",
      subject: lower(fileA),
      key: propertyKey("license"),
      name: "license",
      remove: true,
    });
    expect(removed.parts.at(-1)?.actions.at(-1)).toMatchObject({ kind: ACTION.RELEASE });
    expect(await readProp(S, "license", A)).toMatchObject({ status: "ABSENT_PROVEN" });
    expect(await planProperty(efs, wa, { subject: S, key: "license", remove: true })).toMatchObject(
      {
        status: "REFUSED",
        code: "NOT_STATED",
      },
    );
    // Gone from the listing too; the other key stays.
    const page = await propertiesAt(efs, S, { lens: lens(A), keys: ["license", "source"] });
    expect(page.status === "PRESENT" && page.rows.map((r) => r.key)).toEqual(["source"]);
  });

  it("a subject or a value the chain does not have is refused before anything is sent", async () => {
    const nofile = { kind: "file", subject: keccak256(toHex("props.test.no-file")) } as const;
    expect(
      await planProperty(efs, wa, {
        subject: nofile,
        key: "k",
        value: { kind: "text", text: "x" },
      }),
    ).toMatchObject({ status: "REFUSED", code: "SUBJECT_ABSENT" });
    expect(
      await planProperty(efs, wa, {
        subject: { kind: "topic", id: keccak256(toHex("props.test.no-topic")) },
        key: "k",
        value: { kind: "text", text: "x" },
      }),
    ).toMatchObject({ status: "REFUSED", code: "SUBJECT_ABSENT" });
    expect(await planProperty(efs, wa, { subject: PLACE, key: "k", value: nofile })).toMatchObject({
      status: "REFUSED",
      code: "TARGET_ABSENT",
    });
    expect(
      await planProperty(efs, wa, {
        subject: PLACE,
        key: "k",
        value: { kind: "revision", recordId: keccak256(toHex("props.test.no-record")) },
      }),
    ).toMatchObject({ status: "REFUSED", code: "TARGET_ABSENT" });
  });
});

describe("the exact lanes: a key written under any spelling stays reachable", () => {
  it("two keys that differ only by case, written as exact bytes, are separately readable and releasable", async () => {
    // A place of this run's own (the shared chain): Hue and hue are two roles; the named lane would fold both to hue.
    const HUES = [ROOT, "hues"];
    const upper = { bytes: toHex("Hue") };
    const lowerKey = { bytes: toHex("hue") };
    const p = await send(
      wa,
      planProperty(efs, wa, {
        subject: HUES,
        key: upper,
        value: { kind: "text", text: `Upper ${RUN}` },
      }),
    );
    expect(p.review.key).toEqual({
      lane: "bytes",
      bytes: toHex("Hue"),
      id: propertyKey("Hue"),
      reserved: false,
    });
    await send(
      wa,
      planProperty(efs, wa, {
        subject: HUES,
        key: lowerKey,
        value: { kind: "text", text: `Lower ${RUN}` },
      }),
    );
    expect(await readProp(HUES, upper, A)).toMatchObject({
      property: { keyId: propertyKey("Hue"), value: { text: `Upper ${RUN}` } },
    });
    expect(await readProp(HUES, lowerKey, A)).toMatchObject({
      property: { keyId: propertyKey("hue"), value: { text: `Lower ${RUN}` } },
    });
    // The same roles by id, never hashed again; and the named lane's "Hue" is hue (it folds), never Hue.
    expect(await readProp(HUES, { roleId: propertyKey("Hue") }, A)).toMatchObject({
      property: { key: { lane: "id" }, value: { text: `Upper ${RUN}` } },
    });
    expect(await readProp(HUES, "Hue", A)).toMatchObject({
      property: { key: { lane: "named", name: "hue" }, value: { text: `Lower ${RUN}` } },
    });
    // The listing names each by the exact bytes it was given; a role nothing names is an unknown key id.
    const listed = await propertiesAt(efs, HUES, { lens: lens(A), keys: [upper] });
    expect(
      listed.status === "PRESENT" && listed.rows.map((r) => [r.keyId, r.keyBytes, r.unknown]),
    ).toEqual([
      [propertyKey("Hue"), toHex("Hue"), undefined],
      [propertyKey("hue"), undefined, true],
    ]);
    // Release Hue by its role id: hue stands. Then hue by its bytes.
    await send(
      wa,
      planProperty(efs, wa, { subject: HUES, key: { roleId: propertyKey("Hue") }, remove: true }),
    );
    expect(await readProp(HUES, upper, A)).toMatchObject({ status: "ABSENT_PROVEN" });
    expect(await readProp(HUES, lowerKey, A)).toMatchObject({
      property: { value: { text: `Lower ${RUN}` } },
    });
    await send(wa, planProperty(efs, wa, { subject: HUES, key: lowerKey, remove: true }));
    expect(await readProp(HUES, lowerKey, A)).toMatchObject({ status: "ABSENT_PROVEN" });
  });
});

describe("under a Lens: the first author who has spoken decides", () => {
  it("two authors: Lens order picks; a release falls through; a 'no value here' blocks", async () => {
    await send(
      wa,
      planProperty(efs, wa, {
        subject: PLACE,
        key: "definition",
        value: { kind: "text", text: "Amy's" },
      }),
    );
    await send(
      wb,
      planProperty(efs, wb, {
        subject: PLACE,
        key: "definition",
        value: { kind: "text", text: "Ben's" },
      }),
    );
    expect(await readProp(PLACE, "definition", B, A)).toMatchObject({
      property: { author: B, value: { text: "Ben's" } },
    });
    expect(await readProp(PLACE, "definition", A, B)).toMatchObject({
      property: { author: A, value: { text: "Amy's" } },
    });
    // The listing decides the same way: Ben first, his row; Amy's other keys under her.
    const both = await propertiesAt(efs, PLACE, { lens: lens(B, A), keys: ["definition"] });
    if (both.status !== "PRESENT") throw new Error(both.status);
    const def = both.rows.filter((r) => r.key === "definition");
    expect(def).toMatchObject([{ author: B, lensIndex: 0, value: { text: "Ben's" } }]);
    expect(both.rows.filter((r) => r.author === A).length).toBe(3); // display name, readme, moved-to

    // Ben takes his back: Amy's shows through.
    await send(wb, planProperty(efs, wb, { subject: PLACE, key: "definition", remove: true }));
    expect(await readProp(PLACE, "definition", B, A)).toMatchObject({
      property: { author: A, value: { text: "Amy's" } },
    });
    // Ben says "no value here" (a lone negative): it decides for a Lens that puts him first, and hides the key there.
    await raw(wb, blockAction(pathId(T, PLACE), propertyKey("definition"), 2n));
    expect(await readProp(PLACE, "definition", B, A)).toMatchObject({
      status: "ABSENT_PROVEN",
      blockedBy: B,
    });
    expect(await readProp(PLACE, "definition", A, B)).toMatchObject({ property: { author: A } });
    const hidden = await propertiesAt(efs, PLACE, { lens: lens(B, A), keys: ["definition"] });
    expect(hidden.status === "PRESENT" && hidden.rows.some((r) => r.key === "definition")).toBe(
      false,
    );
    // planProperty restates over the block (a yes after a no), and it reads again.
    const back = await send(
      wb,
      planProperty(efs, wb, {
        subject: PLACE,
        key: "definition",
        value: { kind: "text", text: "Ben's" },
      }),
    );
    expect(back.review.before).toMatchObject({ state: "MASKED" });
    expect(await readProp(PLACE, "definition", B, A)).toMatchObject({ property: { author: B } });
  });

  it("a key nobody set is ABSENT_PROVEN; a subject nobody spoke about lists nothing, finished", async () => {
    expect(await readProp(PLACE, "nobody-set-this", A, B)).toMatchObject({
      status: "ABSENT_PROVEN",
      keyId: propertyKey("nobody-set-this"),
    });
    const r = await readProp(PLACE, "nobody-set-this", A, B);
    expect(r.status === "ABSENT_PROVEN" && r.blockedBy).toBeUndefined();
    expect(await propertiesAt(efs, [ROOT, "empty"], { lens: lens(A, B) })).toMatchObject({
      status: "PRESENT",
      rows: [],
      finished: true,
      coverage: { state: "COMPLETE" },
    });
  });
});

describe("labels are properties", () => {
  it("planLabel writes label:<lang>; propertyOf and propertiesAt read it; a winning label bound to an address is no usable label", async () => {
    await send(wa, planLabel(efs, wa, { topic: PLACE, lang: "en", text: "Cars (en)" }) as never);
    expect(await readProp(PLACE, "label:en", A)).toMatchObject({
      property: { keyId: labelKey("en"), value: { kind: "text", text: "Cars (en)" } },
    });
    // A named key is put in its canonical form first: label:EN is label:en, the label helper's own key.
    expect(await readProp(PLACE, "label:EN", A)).toMatchObject({
      property: { key: { name: "label:en" }, keyId: labelKey("en"), value: { text: "Cars (en)" } },
    });
    const page = await propertiesAt(efs, PLACE, { lens: lens(A), langs: ["EN"] });
    expect(page.status === "PRESENT" && page.rows.find((r) => r.lang === "en")).toMatchObject({
      key: "label:en",
      value: { text: "Cars (en)" },
    });
    // Ben binds his English label of the place to an address (the chain allows it). Before properties, the label read
    // asked for an address as a record and failed over for everyone. Now the read stands: under a Lens with Ben first
    // his yes is the winner (propertyOf and LensReader.resolve agree), and it is no usable label, never Amy's.
    await raw(wb, propertyAction(pathId(T, PLACE), labelKey("en"), homeId(OTHER), 0n));
    expect(await readProp(PLACE, "label:en", B)).toMatchObject({
      property: { value: { kind: "address", address: OTHER } },
    });
    expect(await readProp(PLACE, "label:en", B, A)).toMatchObject({
      property: { author: B, value: { kind: "address", address: OTHER } },
    });
    const benEn = {
      lang: "en",
      author: B,
      reason: "NOT_TEXT",
      value: { kind: "address", address: OTHER },
    };
    const benFirst = await labelOf(efs, PLACE, { lens: lens(B, A), langs: ["en"] });
    expect(benFirst).toMatchObject({ status: "ABSENT_PROVEN", unusable: [benEn] });
    expect(benFirst).not.toHaveProperty("label");
    expect(await labelOf(efs, PLACE, { lens: lens(A, B), langs: ["en"] })).toMatchObject({
      status: "PRESENT",
      label: { text: "Cars (en)", author: A },
      unusable: [],
    });
    // An unusable winner ends its own language only: the reader's next language is tried (PM 2026-12-10). Amy's
    // German label stands behind Ben's broken English one: PRESENT, with the English one reported.
    await send(wa, planLabel(efs, wa, { topic: PLACE, lang: "de", text: "Autos (de)" }) as never);
    const deNext = await labelOf(efs, PLACE, { lens: lens(B, A), langs: ["en", "de"] });
    expect(deNext).toMatchObject({
      status: "PRESENT",
      label: { text: "Autos (de)", lang: "de", author: A },
      unusable: [benEn],
    });
    // Unusable in every language: ABSENT_PROVEN with all of them, in the reader's order.
    await raw(wb, propertyAction(pathId(T, PLACE), labelKey("de"), fileA, 0n));
    const benDe = { lang: "de", author: B, reason: "NOT_TEXT", value: { kind: "file" } };
    expect(await labelOf(efs, PLACE, { lens: lens(B, A), langs: ["en", "de"] })).toMatchObject({
      status: "ABSENT_PROVEN",
      unusable: [benEn, benDe],
    });
    // The name to show (displayName's order) asks every author: Ben's address is passed over and Amy's English
    // label names the place. A label of the word's page in a language names that word's top-level topic, never this
    // path (display-name.md row h4), so Amy's "Cars, the word" is not read here.
    await send(
      wa,
      planLabel(efs, wa, { topic: [W2], lang: "en", text: "Cars, the word" }) as never,
    );
    const named = await topicName(efs, PLACE, { lens: lens(B, A), langs: ["en", "de"] });
    expect(named).toMatchObject({
      status: "PRESENT",
      segments: [
        { word: ROOT, source: "word", passedOver: [] },
        {
          word: W2,
          name: "Cars (en)",
          source: "label",
          language: 0,
          author: A,
          passedOver: [{ lang: "en", author: B, why: "NOT_TEXT" }],
        },
      ],
    });
    // The word's own page is named by that label.
    expect(await topicName(efs, [W2], { lens: lens(B, A), langs: ["en"] })).toMatchObject({
      segments: [{ word: W2, name: "Cars, the word", source: "label", author: A }],
    });
  });
});

describe("an endpoint that lies is refused: UNKNOWN, never a value", () => {
  const fail: Edit = () => ({ error: { code: -32000, message: "the node is sick" } });
  const lying = (edits: Record<Hex, Edit>) =>
    createEfs({ rpcs: [fixture.rpcUrl], deployment, fetch: tampered(edits) });
  /** headsAt with every Lens author's head rewritten by `f` (all outputs kept). */
  const heads =
    (f: (h: Record<string, unknown>) => Record<string, unknown>): Edit =>
    (out) => {
      const v = decodeFunctionResult({
        abi: ledgerViewsAbi,
        functionName: "headsAt",
        data: out,
      }) as unknown as [
        number,
        Record<string, unknown>,
        number,
        readonly Record<string, unknown>[],
        unknown,
      ];
      return encodeFunctionResult({
        abi: ledgerViewsAbi,
        functionName: "headsAt",
        result: [v[0], v[1], v[2], v[3].map(f), v[4]] as never,
      });
    };

  it("a failed read, a yes of an address kind that is no address, a yes with no target, a state outside the law", async () => {
    expect(
      await propertyOf(lying({ [sel(ledgerViewsAbi, "headsAt")]: fail }), PLACE, "display name", {
        lens: lens(A),
      }),
    ).toMatchObject({ status: "UNKNOWN" });
    for (const edit of [
      // an "address" value that is a record id
      heads((h) => (h["state"] === 1 ? { ...h, targetKind: 3 } : h)),
      // a yes with no target, of each kind (a zero record also fails its record read; a file or an address does not)
      heads((h) => (h["state"] === 1 ? { ...h, target: `0x${"0".repeat(64)}` } : h)),
      heads((h) => (h["state"] === 1 ? { ...h, target: `0x${"0".repeat(64)}`, targetKind: 2 } : h)),
      heads((h) => (h["state"] === 1 ? { ...h, target: `0x${"0".repeat(64)}`, targetKind: 3 } : h)),
      // a target kind the chain has none of
      heads((h) => (h["state"] === 1 ? { ...h, targetKind: 9 } : h)),
      // a head state outside the law
      heads((h) => ({ ...h, state: 7 })),
    ]) {
      const r = await propertyOf(
        lying({ [sel(ledgerViewsAbi, "headsAt")]: edit }),
        PLACE,
        "display name",
        {
          lens: lens(A),
        },
      );
      expect(r).toMatchObject({ status: "UNKNOWN", reason: { code: "RPC_ERROR" } });
    }
  });

  it("a reply whose own status or selection contradicts its heads", async () => {
    /** headsAt with its status and selected index rewritten (the heads kept). */
    const selection =
      (status: number, index: number): Edit =>
      (out) => {
        const v = decodeFunctionResult({
          abi: ledgerViewsAbi,
          functionName: "headsAt",
          data: out,
        }) as unknown as [number, unknown, number, readonly unknown[], unknown];
        return encodeFunctionResult({
          abi: ledgerViewsAbi,
          functionName: "headsAt",
          result: [status, v[1], index, v[3], v[4]] as never,
        });
      };
    // PRESENT, selecting A, where nobody spoke: never ABSENT_PROVEN.
    expect(
      await propertyOf(
        lying({ [sel(ledgerViewsAbi, "headsAt")]: selection(2, 0) }),
        PLACE,
        "nobody-set-this",
        { lens: lens(A) },
      ),
    ).toMatchObject({ status: "UNKNOWN", reason: { code: "RPC_ERROR" } });
    // ABSENT_PROVEN where A said yes: never PRESENT.
    expect(
      await propertyOf(
        lying({ [sel(ledgerViewsAbi, "headsAt")]: selection(3, 0) }),
        PLACE,
        "display name",
        { lens: lens(A) },
      ),
    ).toMatchObject({ status: "UNKNOWN", reason: { code: "RPC_ERROR" } });
  });

  it("a value record whose body does not hash to its id, or one the endpoint says is absent", async () => {
    // The record read answers another body (keeping its Type): the id no longer matches, so no text is shown.
    const forged: Edit = (out) => {
      const v = decodeFunctionResult({
        abi: ledgerReadsAbi,
        functionName: "record",
        data: out,
      }) as unknown as [number, Record<string, unknown>, Hex, unknown];
      return encodeFunctionResult({
        abi: ledgerReadsAbi,
        functionName: "record",
        result: [v[0], v[1], toHex("Trucks"), v[3]] as never,
      });
    };
    const absent: Edit = (out) => {
      const v = decodeFunctionResult({
        abi: ledgerReadsAbi,
        functionName: "record",
        data: out,
      }) as unknown as [number, Record<string, unknown>, Hex, unknown];
      return encodeFunctionResult({
        abi: ledgerReadsAbi,
        functionName: "record",
        result: [3, v[1], v[2], v[3]] as never, // ABSENT_PROVEN: the kernel bound to it, so it exists
      });
    };
    for (const edit of [forged, absent]) {
      const e = lying({ [sel(ledgerReadsAbi, "record")]: edit });
      expect(await propertyOf(e, PLACE, "display name", { lens: lens(A) })).toMatchObject({
        status: "UNKNOWN",
      });
      expect(await propertiesAt(e, PLACE, { lens: lens(A) })).toMatchObject({ status: "UNKNOWN" });
    }
  });

  it("a plan whose head read lies is UNKNOWN, never a plan", async () => {
    expect(
      await planProperty(lying({ [sel(ledgerViewsAbi, "headsAt")]: fail }), wa, {
        subject: PLACE,
        key: "display name",
        value: { kind: "text", text: "Autos" },
      }),
    ).toMatchObject({ kind: "efs.propertyPlan", status: "UNKNOWN" });
    // A file subject whose creation can't be read: UNKNOWN, never SUBJECT_ABSENT.
    expect(
      await planProperty(lying({ [sel(ledgerReadsAbi, "subjectInfo")]: fail }), wa, {
        subject: { kind: "file", subject: fileA },
        key: "k",
        value: { kind: "text", text: "x" },
      }),
    ).toMatchObject({ status: "UNKNOWN" });
  });
});
