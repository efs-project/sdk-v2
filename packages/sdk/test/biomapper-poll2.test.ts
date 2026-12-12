// SPDX-License-Identifier: MIT
// The efs-poll/2 file profile: a poll that decides a setting (PM rulings 2026-12-12; the encoding agreed with the
// contracts dev the same day). Each choice carries a value (required); the file names its effect. The poll id is /1's,
// from keccak256 of the file's exact bytes. The bytes begin with a fixed 99-byte head holding c, the commitment of the
// words a contract needs:
//   c = keccak256(abi.encode(keccak256("efs/poll/2"), realm, PROPERTY purpose, subject, key, uint8 valueKind,
//       uint8 scope, ruleId, round, keccak256(abi.encodePacked(bytes32[] values)), uint256 countChainId,
//       address counter, address gate, countScope))
// The parser recomputes c from the readable fields and refuses a file where they disagree, or whose bytes are not the
// encoder's exactly. The references below are computed from the words alone, never through the SDK's own functions.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { concat, encodeAbiParameters, keccak256, pad, toBytes, toHex } from "viem";
import { describe, expect, it } from "vitest";
import { encode } from "../src/content/codec.ts";
import { EfsFault } from "../src/core/errors.ts";
import type { Address, Hex } from "../src/core/hex.ts";
import { FILES, PURPOSES } from "../src/generated/constants.ts";
import {
  checkPollFile as checkWithTypes,
  effectMatches,
  encodePoll as encodeWithTypes,
  MAX_CHOICES,
  MAX_POLL_BYTES,
  newPollRound,
  POLL_FORMAT,
  POLL_FORMAT_2,
  POLL_TEXT_TYPE,
  POLL2_COMMIT_OFFSET,
  POLL2_HEAD_LENGTH,
  POLL2_PREFIX,
  type PollFile2,
  type PollValue,
  type PollWords,
  parsePoll as parseWithTypes,
  pollCommit,
  pollIdOf,
  scopeOfGeneration,
  valueWords,
  pollWords as wordsWithTypes,
} from "../src/integrations/biomapper/index.ts";
import { winnerOf } from "../src/integrations/biomapper/result.ts";
import { recordId } from "../src/protocol/keys.ts";

const w = (c: string) => `0x${c.repeat(64)}` as Hex;
const GATE = "0x3f2b3e471b207475519989369d5e4f2cabd0a39f" as Address;
const COUNTER = "0x00000000000000000000000000000000c0ffee00" as Address;
const HOME = "0x00000000000000000000000000000000000a11ce" as Address;
const REALM = w("5");
const KEY = w("6");
const ROUND = w("7");
const W32 = { type: "bytes32" } as const;
const enc = (types: readonly { type: string }[], values: readonly unknown[]) =>
  keccak256(encodeAbiParameters(types, values as never));
const utf8 = (s: string) => new TextEncoder().encode(s);
const textId = (t: string) => recordId(POLL_TEXT_TYPE, utf8(t));
// The shared vectors use one explicit fixture declaration. Real applications use their Files deployment's.
const fixtureTypes = { text: POLL_TEXT_TYPE };
const checkPollFile = (v: unknown) => checkWithTypes(v, fixtureTypes);
const encodePoll = (p: PollFile2) => encodeWithTypes(p, fixtureTypes);
const parsePoll = (b: Uint8Array) => parseWithTypes(b, fixtureTypes);
const pollWords = (p: PollFile2) => wordsWithTypes(p, fixtureTypes);
const RULE = keccak256(toBytes("efs/rule/most-votes/1"));
const ZERO_ADDRESS = `0x${"0".repeat(40)}` as Address;

/** The agreed c, from the words alone: 14 static words, the values packed and hashed. */
const refCommit = (x: PollWords): Hex =>
  enc(
    [
      W32,
      W32,
      W32,
      W32,
      W32,
      { type: "uint8" },
      { type: "uint8" },
      W32,
      W32,
      W32,
      { type: "uint256" },
      { type: "address" },
      { type: "address" },
      W32,
    ],
    [
      keccak256(toBytes("efs/poll/2")),
      x.realm,
      x.purpose,
      x.subject,
      x.key,
      x.valueKind,
      x.scope,
      x.ruleId,
      x.round,
      keccak256(concat([...x.values])),
      x.countChainId,
      x.counter,
      x.gate,
      x.countScope,
    ],
  );

const POLL: PollFile2 = {
  format: "efs-poll/2",
  question: "Which view should this folder show?",
  choices: [
    { label: "Grid", value: { kind: "text", text: "grid" } },
    { label: "Dawn", value: { kind: "revision", id: w("1") } },
    { label: "A record", value: { kind: "record", id: w("3") } },
  ],
  count: {
    kind: "counter",
    chainId: 14853,
    counter: COUNTER,
    gate: GATE,
    scope: scopeOfGeneration(16_613_195n),
  },
  effect: {
    realm: REALM,
    subject: { kind: "folder", id: w("4") },
    key: KEY,
    valueKind: "record",
    scope: "here",
    rule: { name: "most-votes", version: 1 },
    round: ROUND,
  },
};
const WORDS: PollWords = {
  realm: REALM,
  purpose: PURPOSES.property,
  subject: w("4"),
  key: KEY,
  valueKind: 1,
  scope: 0,
  ruleId: RULE,
  round: ROUND,
  values: [textId("grid"), w("1"), w("3")],
  countChainId: 14853n,
  counter: COUNTER,
  gate: GATE,
  countScope: scopeOfGeneration(16_613_195n),
};
const FILES_POLL: PollFile2 = {
  ...POLL,
  choices: [
    { label: "The readme", value: { kind: "file", id: w("2") } },
    { label: "The other", value: { kind: "file", id: w("8") } },
  ],
  effect: { ...POLL.effect, valueKind: "subject", scope: "here-and-below" },
};
const ADDRESS_POLL: PollFile2 = {
  ...POLL,
  choices: [
    { label: "Alice", value: { kind: "address", address: HOME } },
    { label: "Bob", value: { kind: "address", address: GATE } },
  ],
  effect: {
    ...POLL.effect,
    subject: { kind: "address", id: pad(HOME, { size: 32 }) },
    valueKind: "address",
  },
};
const text = (o: unknown) => utf8(JSON.stringify(o));
const withChoice = (p: PollFile2, i: number, c: unknown) => ({
  ...p,
  choices: p.choices.map((x, k) => (k === i ? c : x)),
});
const withValue = (i: number, v: unknown) =>
  withChoice(POLL, i, { label: (POLL.choices[i] as { label: string }).label, value: v });
const withEffect = (e: Record<string, unknown>) => ({ ...POLL, effect: { ...POLL.effect, ...e } });
const fileOf = (p: PollFile2) => new TextDecoder().decode(encodePoll(p));

describe("efs-poll/2: the words", () => {
  it("POLL_FORMAT_2 is efs-poll/2, and efs-poll/1 stays", () => {
    expect(POLL_FORMAT_2).toBe("efs-poll/2");
    expect(POLL_FORMAT).toBe("efs-poll/1");
  });

  it("each value's word is the one the chain holds at the position", () => {
    const types = { text: POLL_TEXT_TYPE };
    expect(POLL.choices.map((c) => valueWords(c.value, types))).toEqual(WORDS.values);
    expect(valueWords({ kind: "file", id: w("2") }, types)).toBe(w("2"));
    expect(valueWords({ kind: "address", address: HOME }, types)).toBe(pad(HOME, { size: 32 }));
    // a text is its text/1 record (content-addressed: the same whoever publishes it), under the Type given
    expect(valueWords({ kind: "text", text: "grid" }, { text: w("9") })).toBe(
      recordId(w("9"), utf8("grid")),
    );
  });

  it("the vector declaration is the fixture's text/1 Type", () => {
    const release = JSON.parse(
      readFileSync(
        join(import.meta.dirname, "../../../protocol-inputs/contracts/release/release.json"),
        "utf8",
      ),
    ) as { shared: { typeIds: { type: string; typeId: string }[] } };
    const shared = release.shared.typeIds.find((t) => t.type === "text/1");
    expect(POLL_TEXT_TYPE).toBe(shared?.typeId.toLowerCase());
    const fixture = JSON.parse(
      readFileSync(join(import.meta.dirname, "../fixtures/rpc/deployment.json"), "utf8"),
    ) as { typeIds: Record<string, string> };
    expect(POLL_TEXT_TYPE).toBe(fixture.typeIds["text/1"]?.toLowerCase());
  });

  it("a different Files declaration changes the commitment, and only its own pin verifies", () => {
    const other = { text: w("9") };
    const bytes = encodeWithTypes(POLL, other);
    const words = wordsWithTypes(POLL, other);
    expect(words.values[0]).toBe(recordId(other.text, utf8("grid")));
    expect(bytes).not.toEqual(encodePoll(POLL));
    expect(parseWithTypes(bytes, other)).toMatchObject({ ok: true, poll: POLL });
    expect(parsePoll(bytes)).toMatchObject({ ok: false, field: "commit" });
    expect(parseWithTypes(encodePoll(POLL), other)).toMatchObject({ ok: false, field: "commit" });
    const doc = JSON.parse(new TextDecoder().decode(bytes));
    expect(checkWithTypes(doc, other)).toMatchObject({ ok: true });
    expect(checkPollFile(doc)).toMatchObject({ ok: false, field: "commit" });
  });

  it("text ballots need the Files text/1 pin, while non-text ballots do not", () => {
    expect(() => encodeWithTypes(POLL)).toThrow(/text\/1/);
    expect(() => wordsWithTypes(POLL)).toThrow(/text\/1/);
    expect(parseWithTypes(encodePoll(POLL))).toMatchObject({ ok: false, field: "types.text" });
    expect(checkWithTypes(POLL, { text: w("0") })).toMatchObject({
      ok: false,
      field: "types.text",
    });
    expect(parseWithTypes(encodeWithTypes(FILES_POLL))).toMatchObject({ ok: true });
  });

  it("valueWords refuses (MISUSE) a value the chain can't hold", () => {
    const types = { text: POLL_TEXT_TYPE };
    for (const v of [
      { kind: "text", text: "" },
      { kind: "text", text: "a\nb" },
      { kind: "revision", id: w("0") },
      { kind: "file", id: "0x12" },
      { kind: "address", address: ZERO_ADDRESS },
      { kind: "other", id: w("1") },
    ])
      expect(() => valueWords(v as PollValue, types), JSON.stringify(v)).toThrow(EfsFault);
  });

  it("pollWords are the effect's words, the ledger kinds (1 record, 2 subject, 3 address), the scope and the count", () => {
    expect(pollWords(POLL)).toEqual(WORDS);
    expect([FILES.targetKind.RECORD, FILES.targetKind.SUBJECT, FILES.targetKind.ADDRESS]).toEqual([
      1, 2, 3,
    ]);
    expect(pollWords(FILES_POLL)).toMatchObject({
      valueKind: 2,
      scope: 1,
      values: [w("2"), w("8")],
    });
    expect(pollWords(ADDRESS_POLL)).toMatchObject({
      valueKind: 3,
      subject: pad(HOME, { size: 32 }),
      values: [pad(HOME, { size: 32 }), pad(GATE, { size: 32 })],
    });
    const tags = { ...POLL, count: { kind: "tags", chainId: 1, gate: GATE, scope: w("9") } };
    expect(pollWords(tags as PollFile2)).toMatchObject({
      countChainId: 1n,
      counter: ZERO_ADDRESS,
      countScope: w("9"),
    });
    expect(() => pollWords(withValue(1, { kind: "revision" }) as PollFile2)).toThrow(EfsFault);
  });

  it("pollCommit is the agreed c, from the words alone", () => {
    expect(pollCommit(WORDS)).toBe(refCommit(WORDS));
    // the outer hash is 14 static words (448 bytes): the values enter only through their packed hash
    const outer = encodeAbiParameters(
      Array.from({ length: 14 }, () => W32),
      Array.from({ length: 14 }, () => w("1")) as never,
    );
    expect((outer.length - 2) / 2).toBe(448);
  });

  it("every word moves c; the subject's kind, the labels and the question are not words", () => {
    const base = pollCommit(WORDS);
    const moved: Partial<PollWords>[] = [
      { realm: w("8") },
      { purpose: PURPOSES.tag },
      { subject: w("9") },
      { key: w("a") },
      { valueKind: 2 },
      { scope: 1 },
      { ruleId: w("b") },
      { round: w("c") },
      { values: [WORDS.values[1] as Hex, WORDS.values[0] as Hex, WORDS.values[2] as Hex] },
      { values: WORDS.values.slice(0, 2) },
      { countChainId: 14854n },
      { counter: GATE },
      { gate: COUNTER },
      { countScope: w("d") },
    ];
    for (const m of moved) expect(pollCommit({ ...WORDS, ...m }), Object.keys(m)[0]).not.toBe(base);
    const same: PollFile2[] = [
      withEffect({ subject: { kind: "topic", id: w("4") } }) as PollFile2,
      withValue(1, { kind: "record", id: w("1") }) as PollFile2,
      { ...POLL, question: "Another question?" },
      withChoice(POLL, 0, { label: "Another label", value: POLL.choices[0]?.value }) as PollFile2,
    ];
    for (const p of same) expect(pollCommit(pollWords(p))).toBe(base);
  });

  it("pollCommit takes 1 to MAX_CHOICES values, and refuses words of the wrong size", () => {
    const many = (n: number) =>
      Array.from({ length: n }, (_, i) => pad(toHex(i + 1), { size: 32 }));
    expect(pollCommit({ ...WORDS, values: many(1) })).toMatch(/^0x[0-9a-f]{64}$/);
    expect(pollCommit({ ...WORDS, values: many(MAX_CHOICES) })).toMatch(/^0x[0-9a-f]{64}$/);
    for (const bad of [
      { values: [] },
      { values: many(MAX_CHOICES + 1) },
      { realm: "0x12" },
      { values: ["0x12"] },
      { counter: "0x12" },
      { valueKind: 256 },
      { scope: -1 },
      { countChainId: 1 },
    ])
      expect(() => pollCommit({ ...WORDS, ...bad } as PollWords), JSON.stringify(bad)).toThrow(
        EfsFault,
      );
  });

  it("newPollRound is 32 fresh random bytes", () => {
    const a = newPollRound();
    expect(a).toMatch(/^0x[0-9a-f]{64}$/);
    expect(newPollRound()).not.toBe(a);
  });
});

describe("efs-poll/2: the file and its head", () => {
  it("the head is the encoder's: the prefix, c's 64 lower-case hex digits, then a quote and a comma (99 bytes)", () => {
    const bytes = encodePoll(POLL);
    const s = new TextDecoder().decode(bytes);
    // the constants are the encoder's: checked against its output, never against a typed literal alone
    expect(s.startsWith(POLL2_PREFIX)).toBe(true);
    expect(POLL2_COMMIT_OFFSET).toBe(utf8(POLL2_PREFIX).length);
    expect(s.slice(POLL2_COMMIT_OFFSET, POLL2_COMMIT_OFFSET + 64)).toBe(pollCommit(WORDS).slice(2));
    expect(s.slice(POLL2_COMMIT_OFFSET + 64, POLL2_HEAD_LENGTH)).toBe('",');
    expect(JSON.parse(s).commit).toBe(pollCommit(WORDS).slice(2));
    // the numbers the contracts dev builds against
    expect([POLL2_COMMIT_OFFSET, POLL2_HEAD_LENGTH]).toEqual([33, 99]);
    for (const p of [FILES_POLL, ADDRESS_POLL])
      expect(fileOf(p).slice(0, POLL2_HEAD_LENGTH)).toBe(
        `${POLL2_PREFIX}${pollCommit(pollWords(p)).slice(2)}",`,
      );
  });

  it("encodePoll writes one canonical encoding: this key order, no whitespace, lower-case ids", () => {
    const s = fileOf(POLL);
    expect(Object.keys(JSON.parse(s))).toEqual([
      "format",
      "commit",
      "question",
      "choices",
      "count",
      "effect",
    ]);
    expect(s).toContain('{"label":"Grid","value":{"kind":"text","text":"grid"}}');
    expect(s).toContain(
      `"effect":{"realm":"${REALM}","subject":{"kind":"folder","id":"${w("4")}"},"key":"${KEY}","valueKind":"record","scope":"here","rule":{"name":"most-votes","version":1},"round":"${ROUND}"}}`,
    );
    expect(s).not.toMatch(/\s(?=["{[])/);
  });

  it("parsePoll reads a /2 file back as the poll; its subject is keccak256 of the bytes, as /1", () => {
    for (const p of [POLL, FILES_POLL, ADDRESS_POLL]) {
      const bytes = encodePoll(p);
      expect(parsePoll(bytes)).toEqual({ ok: true, poll: p, subject: keccak256(bytes) });
    }
  });

  it("checkPollFile lower-cases ids; a value may hold its commit, which must be its own", () => {
    const upper = withEffect({ realm: w("A"), subject: { kind: "file", id: w("B") }, key: w("C") });
    const c = checkPollFile(upper);
    if (!c.ok || c.poll.format !== "efs-poll/2") throw new Error("refused");
    expect(c.poll.effect).toMatchObject({ realm: w("a"), subject: { id: w("b") }, key: w("c") });
    expect(c.poll).not.toHaveProperty("commit");
    const own = JSON.parse(fileOf(POLL));
    expect(checkPollFile(own)).toEqual({ ok: true, poll: POLL });
    expect(checkPollFile({ ...own, commit: w("0").slice(2) })).toMatchObject({
      ok: false,
      field: "commit",
    });
  });

  it("refuses anything but a well-formed /2 poll, naming the field", () => {
    const noValue = { ...POLL, choices: [{ label: "x" }, ...POLL.choices.slice(1)] };
    const bad: [string, unknown][] = [
      ["choices[0].value", noValue],
      ["choices[1].value", withValue(1, null)],
      ["choices[1].value", withValue(1, "0x11")],
      ["choices[1].value.kind", withValue(1, { kind: "folder", id: w("1") })],
      ["choices[1].value.kind", withValue(1, { kind: "file", id: w("1") })],
      ["choices[1].value.kind", withValue(1, { kind: "address", address: HOME })],
      ["choices[1].value.id", withValue(1, { kind: "revision", id: "0x12" })],
      ["choices[1].value.id", withValue(1, { kind: "revision" })],
      ["choices[1].value.id", withValue(1, { kind: "revision", id: w("0") })],
      ["choices[2].value.id", withValue(2, { kind: "record", id: 7 })],
      ["choices[1].value.text", withValue(1, { kind: "revision", id: w("1"), text: "x" })],
      ["choices[0].value.id", withValue(0, { kind: "text", text: "grid", id: w("1") })],
      ["choices[0].value.text", withValue(0, { kind: "text", text: "" })],
      ["choices[0].value.text", withValue(0, { kind: "text", text: "two\nlines" })],
      ["choices[0].value.text", withValue(0, { kind: "text", text: "x".repeat(256) })],
      ["choices[0].value.text", withValue(0, { kind: "text", text: "a\uD800" })],
      ["choices[0].value.text", withValue(0, { kind: "text" })],
      [
        "choices[0].value.address",
        withChoice(ADDRESS_POLL, 0, { label: "x", value: { kind: "address", address: "0x1" } }),
      ],
      [
        "choices[0].value.address",
        withChoice(ADDRESS_POLL, 0, {
          label: "x",
          value: { kind: "address", address: ZERO_ADDRESS },
        }),
      ],
      [
        "choices[1].target",
        withChoice(POLL, 1, { label: "Dawn", value: POLL.choices[1]?.value, target: w("1") }),
      ],
      ["choices[1].label", withChoice(POLL, 1, { label: "", value: POLL.choices[1]?.value })],
      ["choices", { ...POLL, choices: POLL.choices.slice(0, 1) }],
      ["effect", { ...POLL, effect: undefined }],
      ["effect", { ...POLL, effect: [] }],
      ["effect.note", withEffect({ note: 1 })],
      ["effect.realm", withEffect({ realm: "0x01" })],
      ["effect.key", withEffect({ key: undefined })],
      ["effect.subject", withEffect({ subject: w("4") })],
      ["effect.subject.kind", withEffect({ subject: { kind: "unknown", id: w("4") } })],
      ["effect.subject.id", withEffect({ subject: { kind: "folder", id: "0x4" } })],
      ["effect.subject.id", withEffect({ subject: { kind: "address", id: w("4") } })],
      ["effect.subject.id", withEffect({ subject: { kind: "address", id: w("0") } })],
      ["effect.subject.note", withEffect({ subject: { kind: "folder", id: w("4"), note: 1 } })],
      ["effect.valueKind", withEffect({ valueKind: "revision" })],
      ["effect.valueKind", withEffect({ valueKind: 1 })],
      ["effect.scope", withEffect({ scope: "below" })],
      ["effect.scope", withEffect({ scope: undefined })],
      ["effect.round", withEffect({ round: undefined })],
      ["effect.round", withEffect({ round: "0x12" })],
      ["effect.rule", withEffect({ rule: "most-votes" })],
      ["effect.rule.name", withEffect({ rule: { name: "plurality", version: 1 } })],
      ["effect.rule.version", withEffect({ rule: { name: "most-votes", version: 2 } })],
      ["effect.rule.note", withEffect({ rule: { name: "most-votes", version: 1, note: 1 } })],
      ["count.gate", { ...POLL, count: { ...POLL.count, gate: "0xnope" } }],
      ["commit", { ...POLL, commit: 7 }],
      ["commit", { ...POLL, commit: `0x${pollCommit(WORDS).slice(2)}` }],
      ["commit", { ...POLL, commit: pollCommit(WORDS).slice(2).toUpperCase() }],
      ["extra", { ...POLL, extra: 1 }],
    ];
    for (const [field, o] of bad) {
      const c = checkPollFile(o);
      expect(c, field).toMatchObject({ ok: false, field });
      expect(() => encodePoll(o as PollFile2), field).toThrow(EfsFault);
      const r = parsePoll(text(o));
      expect(r.ok, field).toBe(false);
    }
    // a file must hold its commit
    const { commit: _, ...noCommit } = JSON.parse(fileOf(POLL));
    expect(parsePoll(text(noCommit))).toMatchObject({ ok: false, field: "commit" });
  });

  it("the encoder's MISUSE names the field", () => {
    let e: unknown;
    try {
      encodePoll(withValue(1, { kind: "revision" }) as PollFile2);
    } catch (x) {
      e = x;
    }
    expect(e).toMatchObject({ code: "MISUSE", details: { field: "choices[1].value.id" } });
  });

  it("readable fields that disagree with the head are not a /2 file: swapped values under the old prefix", () => {
    const good = fileOf(POLL);
    const head = good.slice(0, POLL2_HEAD_LENGTH);
    const swapped = {
      ...POLL,
      choices: [
        { label: "Grid", value: POLL.choices[1]?.value },
        { label: "Dawn", value: POLL.choices[0]?.value },
        POLL.choices[2],
      ],
    } as PollFile2;
    const forged = head + fileOf(swapped).slice(POLL2_HEAD_LENGTH);
    expect(forged.slice(0, POLL2_HEAD_LENGTH)).toBe(head);
    expect(forged).not.toBe(good);
    expect(parsePoll(utf8(forged))).toMatchObject({ ok: false, field: "commit" });
  });

  it("only the encoder's exact bytes are a /2 file: whitespace, key order or an upper-case id is refused", () => {
    const o = JSON.parse(fileOf(POLL));
    const spellings = [
      JSON.stringify(o, null, 1),
      `${fileOf(POLL)} `,
      JSON.stringify({ commit: o.commit, ...o }), // commit before format
      fileOf(POLL).replace(GATE.slice(2), GATE.slice(2).toUpperCase()),
      fileOf(POLL).replace('"text":"grid"', '"text":"\\u0067rid"'),
    ];
    for (const s of spellings) {
      expect(s).not.toBe(fileOf(POLL));
      expect(parsePoll(utf8(s)), s.slice(0, 60)).toMatchObject({
        ok: false,
        field: "",
        why: expect.stringMatching(/canonical/),
      });
    }
  });

  it("a /1 file stays /1: a choice's value, or an effect, is an unknown field there", () => {
    const v1 = {
      format: "efs-poll/1",
      question: "q?",
      choices: [{ label: "a" }, { label: "b" }],
      count: POLL.count,
    };
    expect(parsePoll(text(v1)).ok).toBe(true);
    expect(checkPollFile({ ...v1, effect: POLL.effect })).toMatchObject({
      ok: false,
      field: "effect",
    });
    expect(
      checkPollFile({
        ...v1,
        choices: [{ label: "a", value: { kind: "text", text: "a" } }, { label: "b" }],
      }),
    ).toMatchObject({ ok: false, field: "choices[0].value" });
    expect(checkPollFile({ ...v1, format: "efs-poll/3" })).toMatchObject({
      ok: false,
      field: "format",
    });
  });

  it("the same size limit as /1: the largest /2 poll that encodes also parses, one byte more is refused", () => {
    const sized = (n: number): PollFile2 => {
      const at = (label: string) =>
        withChoice(POLL, 0, { label, value: POLL.choices[0]?.value }) as PollFile2;
      return at("x".repeat(1 + n - encodePoll(at("x")).length));
    };
    const max = sized(MAX_POLL_BYTES);
    const bytes = encodePoll(max);
    expect(bytes.length).toBe(MAX_POLL_BYTES);
    expect(parsePoll(bytes)).toMatchObject({ ok: true, poll: max });
    const over = withChoice(POLL, 0, {
      label: `${max.choices[0]?.label}x`,
      value: POLL.choices[0]?.value,
    });
    expect(checkPollFile(over)).toMatchObject({ ok: false, field: "" });
  });
});

describe("effectMatches: the poll decides this read's setting", () => {
  const want = { realm: REALM, subject: w("4"), key: KEY };
  it("true for its own (any case)", () => {
    expect(effectMatches(POLL, want)).toBe(true);
    expect(
      effectMatches(POLL, { ...want, realm: w("5").toUpperCase().replace("0X", "0x") as Hex }),
    ).toBe(true);
  });
  it("another realm, subject or key: a refusal naming the field", () => {
    expect(effectMatches(POLL, { ...want, realm: w("7") })).toMatchObject({
      field: "effect.realm",
    });
    expect(effectMatches(POLL, { ...want, subject: w("7") })).toMatchObject({
      field: "effect.subject.id",
    });
    expect(effectMatches(POLL, { ...want, key: w("7") })).toMatchObject({ field: "effect.key" });
  });
  it("below its subject: a here-and-below poll decides, a here-only poll does not", () => {
    expect(effectMatches(POLL, { ...want, below: false })).toBe(true);
    expect(effectMatches(POLL, { ...want, below: true })).toMatchObject({
      ok: false,
      field: "effect.scope",
    });
    expect(effectMatches(FILES_POLL, { ...want, below: true })).toBe(true);
  });
  it("a /1 poll decides nothing; a want that isn't words is MISUSE", () => {
    const v1 = { format: "efs-poll/1", question: "q", choices: [], count: POLL.count };
    expect(effectMatches(v1 as never, want)).toMatchObject({ ok: false, field: "format" });
    expect(() => effectMatches(POLL, { ...want, key: "0x12" as Hex })).toThrow(EfsFault);
  });
});

// ---- the shared vectors (test/vectors/poll-effect.json). The contracts dev keeps a byte copy and recomputes every
// id in Solidity from the words alone. Regenerate with EFS_WRITE_POLL_VECTORS=1 (then review the diff: the encoding is
// agreed, so a moved word is a break).

type WordsJson = Omit<PollWords, "countChainId"> & { countChainId: string; valuesHash: Hex };
const AUTHOR_X = w("a");
const AUTHOR_Y = w("b");
const filesTypes = (() => {
  const d = JSON.parse(
    readFileSync(join(import.meta.dirname, "../fixtures/rpc/deployment.json"), "utf8"),
  ) as { typeIds: Record<string, Hex> };
  return {
    root: d.typeIds["files-root/1"] as Hex,
    bytes: d.typeIds["files-bytes/1"] as Hex,
    content: d.typeIds["files-content/1"] as Hex,
  };
})();
const FILE_SUBJECT = w("f");
const wordsJson = (x: PollWords): WordsJson => ({
  ...x,
  values: [...x.values],
  valuesHash: keccak256(concat([...x.values])),
  countChainId: x.countChainId.toString(),
});
const wordsOfJson = (x: WordsJson): PollWords => {
  const { valuesHash: _, ...rest } = x;
  return { ...rest, countChainId: BigInt(x.countChainId) };
};
/** The two contract paths: form 0 (inline) and form 1 with carrier 0 (one files-bytes/1 chunk). */
function contentForms(bytes: Uint8Array) {
  const inline = encode.rootInline(FILE_SUBJECT, bytes);
  const chunkBody = encode.chunk(bytes);
  const chunkId = recordId(filesTypes.bytes, chunkBody);
  const digest = toHex(chunkBody.slice(0, 32)); // a chunk's body begins with its payload's sha256
  const descriptorBody = encode.content(
    chunkId,
    0n,
    BigInt(bytes.length),
    digest,
    "application/json",
  );
  const descriptorId = recordId(filesTypes.content, descriptorBody);
  const root = encode.rootContent(FILE_SUBJECT, descriptorId);
  return {
    fileSubject: FILE_SUBJECT,
    form0: {
      revisionType: filesTypes.root,
      revisionBody: toHex(inline),
      revisionId: recordId(filesTypes.root, inline),
    },
    form1carrier0: {
      mediaType: "application/json",
      chunkType: filesTypes.bytes,
      chunkBody: toHex(chunkBody),
      chunkId,
      descriptorType: filesTypes.content,
      descriptorBody: toHex(descriptorBody),
      descriptorId,
      revisionType: filesTypes.root,
      revisionBody: toHex(root),
      revisionId: recordId(filesTypes.root, root),
    },
  };
}
const VECTOR_POLLS: [string, PollFile2][] = [
  [
    "record values (a text, a revision, a record), a counter, here only, on a folder",
    {
      ...POLL,
      question: 'Quelle «vue» ? "quoted"\n2 lines',
      choices: [...POLL.choices, { label: "Été ☀️", value: { kind: "text", text: "Été ☀️" } }],
    },
  ],
  [
    "file values (subjects), here and below, on a topic",
    {
      ...FILES_POLL,
      effect: { ...FILES_POLL.effect, subject: { kind: "topic", id: w("9") } },
    },
  ],
  ["address values, on a home", ADDRESS_POLL],
  [
    "a tags count: counter zero (the SDK reads it UNKNOWN; contract: refuse)",
    { ...POLL, count: { kind: "tags", chainId: 14853, gate: GATE, scope: POLL.count.scope } },
  ],
];
function buildVectors() {
  const positives = VECTOR_POLLS.map(([name, p], i) => {
    const bytes = encodePoll(p);
    const words = pollWords(p);
    const subject = keccak256(bytes);
    return {
      name,
      file: new TextDecoder().decode(bytes),
      fileHex: toHex(bytes),
      words: wordsJson(words),
      c: pollCommit(words),
      head: new TextDecoder().decode(bytes.slice(0, POLL2_HEAD_LENGTH)),
      fileHash: subject,
      author: AUTHOR_X,
      choices: p.choices.length,
      pollId: pollIdOf({
        author: AUTHOR_X,
        gate: p.count.gate,
        scope: p.count.scope,
        choices: p.choices.length,
        subject,
      }),
      ...(p.count.kind === "tags" ? { contract: "refuse: the counter is zero" } : {}),
      ...(i === 0 ? { content: contentForms(bytes) } : {}),
    };
  });
  const first = positives[0] as (typeof positives)[number];
  const fw = wordsOfJson(first.words);
  const swap = [fw.values[1], fw.values[0], ...fw.values.slice(2)] as Hex[];
  const wordNegatives = (
    [
      ["the same file's words with two values swapped", { values: swap }],
      ["a wrong round", { round: w("e") }],
      ["another counter", { counter: GATE }],
      ["another gate", { gate: COUNTER }],
      ["another count scope", { countScope: w("e") }],
      ["another count chain", { countChainId: 1n }],
      ["another valueKind", { valueKind: 2 }],
      ["another scope", { scope: 1 }],
    ] as const
  ).map(([name, m]) => ({
    name,
    of: first.name,
    words: wordsJson({ ...fw, ...(m as Partial<PollWords>) }),
    expect: "c mismatch: pollCommit(words) differs from the file's c",
  }));
  const v0 = VECTOR_POLLS[0]?.[1] as PollFile2;
  const swappedPoll = {
    ...v0,
    choices: [
      { label: v0.choices[0]?.label, value: v0.choices[1]?.value },
      { label: v0.choices[1]?.label, value: v0.choices[0]?.value },
      ...v0.choices.slice(2),
    ],
  } as PollFile2;
  const forged =
    first.file.slice(0, POLL2_HEAD_LENGTH) + fileOf(swappedPoll).slice(POLL2_HEAD_LENGTH);
  const notExact = JSON.stringify(JSON.parse(first.file), null, 1);
  const byteNegatives = [
    {
      name: "readable fields changed (two values swapped) under the old head",
      of: first.name,
      fileHex: toHex(utf8(forged)),
      expect: "parsePoll refuses (field commit): not a /2 file, never shown to vote on",
    },
    {
      name: "a file that is not the encoder's exact bytes (the same fields, indented)",
      of: first.name,
      fileHex: toHex(utf8(notExact)),
      expect: "parsePoll refuses (not the canonical encoding), before any tally is read",
    },
  ];
  const contractNegatives = [
    {
      name: "a count on another chain than the contract's",
      of: first.name,
      contractChainId: "1",
      expect: "contract: refuse (an unreadable count is not an empty one; never the first choice)",
    },
    {
      name: "the same bytes first published by X, later adopted by Y: one poll, X's",
      of: first.name,
      adoptedBy: AUTHOR_Y,
      pollIdIfY: pollIdOf({
        author: AUTHOR_Y,
        gate: v0.count.gate,
        scope: v0.count.scope,
        choices: v0.choices.length,
        subject: first.fileHash,
      }),
      expect:
        "contract: author from the ledger (a caller cannot supply one): recordHeader(R).firstAdmission, its PUBLISH admission's publication, that publication's evidence principalId = X; a re-publication is a REUSE and moves nothing",
    },
  ];
  return {
    about:
      "efs-poll/2 (a poll deciding a setting): the words a contract checks, c, the exact file bytes and the poll id. The SDK's test/biomapper-poll2.test.ts recomputes every value from the words alone; the contracts dev keeps a byte copy (integrations/poll/vectors/poll-effect.json).",
    status: "agreed 2026-12-12 with the contracts dev; ruleId final (PM ruling 2026-12-12)",
    encoding: {
      version: "efs-poll/2 c, 2026-12-12",
      c: "keccak256(abi.encode(keccak256('efs/poll/2'), bytes32 realm, bytes32 purpose, bytes32 subject, bytes32 key, uint8 valueKind, uint8 scope, bytes32 ruleId, bytes32 round, bytes32 valuesHash, uint256 countChainId, address counter, address gate, bytes32 countScope)): 14 words, 448 bytes",
      valuesHash:
        "keccak256(abi.encodePacked(bytes32[] values)): one word per choice, in order; c takes 1 to 256 values, a file has at least 2 choices",
      head: "the file's first 99 bytes: the prefix (bytes 0-32), c's 64 lower-case hex digits (33-96), then '\",' (97-98)",
      pollId:
        "keccak256(abi.encode(keccak256('efs.integrations.GatedPoll.poll/1'), bytes32 author, address gate, bytes32 scope, uint16 choices, keccak256(file bytes))), as efs-poll/1",
    },
    constants: {
      prefix: POLL2_PREFIX,
      commitOffset: POLL2_COMMIT_OFFSET,
      headLength: POLL2_HEAD_LENGTH,
      domain: keccak256(toBytes("efs/poll/2")),
      purpose: PURPOSES.property,
      ruleId: RULE,
      textType: POLL_TEXT_TYPE,
      valueKinds: { record: 1, subject: 2, address: 3 },
      scopes: { here: 0, "here-and-below": 1 },
    },
    rules: [
      "most-votes/1: the choice with the most votes; among equals the earliest listed, which includes nobody having voted. A counted vote stays counted if the voter later loses eligibility. Whether an applying contract writes at zero votes is its own policy.",
      "A contract reads a tally only when countChainId is its own chain and the counter is not zero; otherwise it refuses (an unreadable count is not an empty one).",
      "The counter's address is the publisher's word: a consumer that cares pins the counter's code hash.",
      "author is the FIRST publisher of the poll's revision record (from the ledger), never a HEAD author.",
      "Contract path, no file HEAD anywhere: R = the selecting author's position value (Lens order); author = R's first publisher; bytes checked against R; head; c; poll id; tally.",
      "A text value's text/1 record must be on the ledger when a result is applied.",
      "Contract paths for the file's bytes: form 0 (inline) and form 1 with carrier 0 (one files-bytes/1 chunk) only; carriers 1 and 2, external descriptors and ciphers are not.",
    ],
    positives,
    negatives: [...wordNegatives, ...byteNegatives, ...contractNegatives],
    tally: [
      {
        name: "an honest empty tally: the first choice",
        of: first.name,
        counts: fw.values.map(() => "0"),
        winner: 0,
        value: fw.values[0],
      },
      {
        name: "a tie: the earliest of the tied",
        of: first.name,
        counts: ["1", "3", "3", "0"],
        winner: 1,
        value: fw.values[1],
      },
    ],
  };
}
const VECTORS = join(import.meta.dirname, "vectors/poll-effect.json");

describe.runIf(process.env["EFS_WRITE_POLL_VECTORS"] === "1")("write the vectors", () => {
  it("writes test/vectors/poll-effect.json", () => {
    writeFileSync(VECTORS, `${JSON.stringify(buildVectors(), null, 2)}\n`);
  });
});

describe("test/vectors/poll-effect.json (shared with the contracts dev)", () => {
  type Doc = ReturnType<typeof buildVectors>;
  const doc = () => JSON.parse(readFileSync(VECTORS, "utf8")) as Doc;

  it("is what this SDK builds now (regenerate only on purpose)", () => {
    expect(doc()).toEqual(JSON.parse(JSON.stringify(buildVectors())));
  });

  it("its status, constants and value kinds", () => {
    const d = doc();
    expect(d.status).toBe(
      "agreed 2026-12-12 with the contracts dev; ruleId final (PM ruling 2026-12-12)",
    );
    expect(d.constants).toMatchObject({ commitOffset: 33, headLength: 99, ruleId: RULE });
    const kinds = new Set(
      d.positives.flatMap((v) => {
        const p = parsePoll(utf8(v.file));
        return p.ok && p.poll.format === "efs-poll/2"
          ? p.poll.choices.map((c) => c.value.kind)
          : [];
      }),
    );
    expect([...kinds].sort()).toEqual(["address", "file", "record", "revision", "text"]);
  });

  it("every positive, from its words alone and from its bytes", () => {
    for (const v of doc().positives) {
      const x = wordsOfJson(v.words as WordsJson);
      expect(x.purpose, v.name).toBe(PURPOSES.property);
      expect(x.ruleId).toBe(RULE);
      expect(x.values.length).toBe(v.choices);
      expect(keccak256(concat([...x.values]))).toBe(v.words.valuesHash);
      expect(refCommit(x), v.name).toBe(v.c);
      const bytes = toBytes(v.fileHex as Hex);
      expect(new TextDecoder().decode(bytes)).toBe(v.file);
      expect(v.file.slice(0, POLL2_HEAD_LENGTH)).toBe(`${POLL2_PREFIX}${v.c.slice(2)}",`);
      expect(v.head).toBe(v.file.slice(0, POLL2_HEAD_LENGTH));
      expect(keccak256(bytes)).toBe(v.fileHash);
      expect(
        enc(
          [W32, W32, { type: "address" }, W32, { type: "uint16" }, W32],
          [
            keccak256(toBytes("efs.integrations.GatedPoll.poll/1")),
            v.author,
            x.gate,
            x.countScope,
            v.choices,
            v.fileHash,
          ],
        ),
      ).toBe(v.pollId);
      const p = parsePoll(bytes);
      if (!p.ok || p.poll.format !== "efs-poll/2") throw new Error(`${v.name}: not a /2 poll`);
      expect(p.subject).toBe(v.fileHash);
      expect(pollWords(p.poll)).toEqual(x);
      expect(encodePoll(p.poll)).toEqual(bytes);
    }
  });

  it("the content forms a contract rebuilds the revision from", () => {
    const v = doc().positives[0] as { fileHex: Hex; content: ReturnType<typeof contentForms> };
    const bytes = toBytes(v.fileHex);
    const c = v.content;
    // form 0: abi.encode(fileSubject, 0) || bytes
    expect(c.form0.revisionBody).toBe(
      concat([encodeAbiParameters([W32, { type: "uint8" }], [c.fileSubject, 0]), v.fileHex]),
    );
    expect(recordId(c.form0.revisionType, c.form0.revisionBody)).toBe(c.form0.revisionId);
    const f1 = c.form1carrier0;
    expect(f1.chunkBody).toBe(concat([toHex(sha256Of(bytes)), v.fileHex]));
    expect(recordId(f1.chunkType, f1.chunkBody)).toBe(f1.chunkId);
    expect(recordId(f1.descriptorType, f1.descriptorBody)).toBe(f1.descriptorId);
    expect(f1.revisionBody).toBe(
      encodeAbiParameters([W32, { type: "uint8" }, W32], [c.fileSubject, 1, f1.descriptorId]),
    );
    expect(recordId(f1.revisionType, f1.revisionBody)).toBe(f1.revisionId);
  });

  it("every words negative fails the c check", () => {
    const d = doc();
    for (const n of d.negatives.filter((x) => "words" in x)) {
      const of = d.positives.find((p) => p.name === n.of);
      const words = wordsOfJson((n as { words: WordsJson }).words);
      expect(refCommit(words), n.name).not.toBe(of?.c);
      expect(pollCommit(words), n.name).not.toBe(of?.c);
    }
  });

  it("every bytes negative is refused by parsePoll, so never counted", () => {
    for (const n of doc().negatives.filter((x) => "fileHex" in x)) {
      const r = parsePoll(toBytes((n as { fileHex: Hex }).fileHex));
      expect(r.ok, n.name).toBe(false);
    }
  });

  it("an adopter is not the author: X's bytes adopted by Y are another id", () => {
    const d = doc();
    const n = d.negatives.find((x) => "adoptedBy" in x) as { of: string; pollIdIfY: Hex };
    const of = d.positives.find((p) => p.name === n.of);
    expect(n.pollIdIfY).not.toBe(of?.pollId);
  });

  it("the tally vectors follow most-votes/1", () => {
    const d = doc();
    for (const t of d.tally) {
      const w2 = winnerOf(t.counts.map(BigInt));
      expect(w2.index, t.name).toBe(t.winner);
      const of = d.positives.find((p) => p.name === t.of);
      expect(of?.words.values[t.winner]).toBe(t.value);
    }
  });
});

/** sha256 of bytes, through the chunk encoder's own word (its first 32 bytes are the payload's sha256). */
function sha256Of(bytes: Uint8Array): Uint8Array {
  return encode.chunk(bytes).slice(0, 32);
}
