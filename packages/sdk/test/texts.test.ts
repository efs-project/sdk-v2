// SPDX-License-Identifier: MIT
// Texts at a topic without a chain: planTextTag's refusals agree exactly with the chain's text grammar
// (TopicProfile.textRefusal, codes 20 to 23) on the contracts' own vectors, with the text's size; textBytes; and the
// read's row decoding (a body that isn't readable or doesn't match its id is a row, never dropped; a thing that isn't
// a text is counted in `other`; an endpoint whose authors contradict its listing fails over). No Type or record id is
// written here: each comes from the fixture's deployment (topicTypesOf, textRecordId) or the vendored vectors.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { encodeFunctionResult, hexToBytes, toHex } from "viem";
import { describe, expect, it } from "vitest";
import type { RpcOutcome } from "../src/chain/rpc.ts";
import { createEfs } from "../src/client.ts";
import type { Hex, PrincipalId } from "../src/core/hex.ts";
import { ledgerReadsAbi, topicLookupReaderAbi } from "../src/generated/abis.ts";
import { STATUS_CODES } from "../src/generated/constants.ts";
import type { BareRow } from "../src/tags/read.ts";
import {
  decodeAuthors,
  decodeTextBody,
  planTextTag,
  TEXT_MAX_BYTES,
  type TextBody,
  textBytes,
  textRefusal,
  textRows,
} from "../src/tags/texts.ts";
import { textRecordId, topicTypesOf, wordPageId } from "../src/tags/topics.ts";

const deployment = JSON.parse(
  readFileSync(join(import.meta.dirname, "../fixtures/rpc/deployment.json"), "utf8"),
) as unknown;
/** A client whose every request fails the test: the refusals are decided before any read. */
const efs = createEfs({
  rpcs: ["http://127.0.0.1:9/"],
  deployment,
  fetch: async () => {
    throw new Error("a refusal made a request");
  },
});
const T = topicTypesOf(efs.deployment);
const ME = { principal: `0x${"11".repeat(32)}` as PrincipalId };

// The contracts' text vectors (vendored). The table may move (a later release names it `refused.text`): take either.
const IN = join(import.meta.dirname, "../../../protocol-inputs/contracts/test/vectors");
const topics = JSON.parse(readFileSync(join(IN, "topics.json"), "utf8"));
const vectors = (topics.texts ?? topics.refused?.text) as {
  label: string;
  hex: string;
  code: number;
}[];
const chainCodes = Object.keys(topics.grammar?.textCodes ?? {})
  .map(Number)
  .filter((n) => n !== 0);

/** The chain's text codes (TopicProfile.textRefusal), each mapped to the typed code planTextTag refuses with. */
const typed = (chainCode: number, bytes: number) =>
  chainCode === 0
    ? null
    : chainCode === 20
      ? bytes === 0
        ? "TEXT_EMPTY" // 20: empty
        : "TEXT_TOO_LONG" // 20: longer than 255 bytes
      : "TEXT_NOT_ALLOWED"; // 21 malformed UTF-8, 22 a control (C0, DEL, C1), 23 bidi, invisible or noncharacter

describe("planTextTag's refusals are the chain's (TopicProfile.textRefusal, codes 20 to 23)", () => {
  it("the vendored vectors name codes 20, 21, 22 and 23, each at least once", () => {
    expect(vectors.length).toBeGreaterThan(0);
    expect(chainCodes.sort((a, b) => a - b)).toEqual([20, 21, 22, 23]);
    for (const c of chainCodes)
      expect(
        vectors.some((v) => v.code === c),
        `code ${c}`,
      ).toBe(true);
  });
  it.each(vectors)("$label: chain code $code", ({ hex, code }) => {
    const bytes = hexToBytes(hex as Hex);
    const r = textRefusal(bytes);
    const want = typed(code, bytes.length);
    if (want === null) expect(r).toBeNull();
    else
      expect(r).toMatchObject({
        code: want,
        chainCode: code,
        bytes: bytes.length,
        max: TEXT_MAX_BYTES,
      });
  });
  it("each refusal comes back REFUSED from planTextTag, with its size, before any request", async () => {
    for (const code of chainCodes) {
      const v = vectors.find((x) => x.code === code) as { hex: string };
      const bytes = hexToBytes(v.hex as Hex);
      expect(await planTextTag(efs, ME, { topic: ["t"], text: bytes })).toEqual({
        kind: "efs.textTagPlan",
        status: "REFUSED",
        code: typed(code, bytes.length),
        bytes: bytes.length,
        max: TEXT_MAX_BYTES,
        chainCode: code,
        rule: expect.any(String),
      });
    }
    expect(await planTextTag(efs, ME, { topic: ["t"], text: "" })).toMatchObject({
      code: "TEXT_EMPTY",
      bytes: 0,
    });
    expect(await planTextTag(efs, ME, { topic: ["t"], text: "é".repeat(128) })).toMatchObject({
      code: "TEXT_TOO_LONG",
      bytes: 256,
      max: 255,
    });
    expect(await planTextTag(efs, ME, { topic: ["t"], text: "a\nb" })).toMatchObject({
      code: "TEXT_NOT_ALLOWED",
      chainCode: 22,
      bytes: 3,
    });
  });
  it("TEXT_MAX_BYTES is the longest text the vectors admit, and one byte more is refused", () => {
    const admitted = vectors
      .filter((v) => v.code === 0)
      .map((v) => hexToBytes(v.hex as Hex).length);
    expect(TEXT_MAX_BYTES).toBe(Math.max(...admitted));
    expect(textRefusal("a".repeat(TEXT_MAX_BYTES))).toBeNull();
    expect(textRefusal("a".repeat(TEXT_MAX_BYTES + 1))?.code).toBe("TEXT_TOO_LONG");
  });
});

describe("textBytes", () => {
  it("counts UTF-8 bytes of a string, and bytes as given", () => {
    expect(textBytes("")).toBe(0);
    expect(textBytes("abc")).toBe(3);
    expect(textBytes("é")).toBe(2);
    expect(textBytes("👍")).toBe(4);
    expect(textBytes(new Uint8Array([0xff, 0x00]))).toBe(2);
    expect(() => textBytes(5 as never)).toThrow(/string or bytes/);
  });
});

// ---- the read's decoding

const code = (name: string): number =>
  Number(Object.entries(STATUS_CODES).find(([, v]) => v === name)?.[0]);
type Param = { type: string; name?: string; components?: readonly Param[] };
/** A value of an ABI parameter: zero everywhere, with `over`'s fields (by name) laid on top, at any depth. */
const abiValue = (p: Param, over?: unknown): unknown => {
  if (p.type === "tuple") {
    const o = (over ?? {}) as Record<string, unknown>;
    return Object.fromEntries(
      (p.components ?? []).map((c) => [c.name, abiValue(c, o[c.name as string])]),
    );
  }
  if (over !== undefined) return over;
  if (p.type.endsWith("[]")) return [];
  if (p.type === "bool") return false;
  if (p.type === "address") return `0x${"00".repeat(20)}`;
  if (p.type === "bytes") return "0x";
  if (p.type.startsWith("bytes")) return `0x${"00".repeat(Number(p.type.slice(5)))}`;
  if (/^u?int(\d+)$/.test(p.type)) return Number(p.type.replace(/^u?int/, "")) > 48 ? 0n : 0;
  throw new Error(`no zero for ${p.type}`);
};
/** A reply to `fn` built from its generated ABI: each output zero but for `over` (by position, fields by name). */
const reply = (abi: readonly unknown[], fn: string, over: readonly unknown[]): RpcOutcome => {
  const item = (abi as { name?: string; type: string; outputs?: Param[] }[]).find(
    (x) => x.type === "function" && x.name === fn,
  );
  const outs = (item?.outputs ?? []).map((o, i) => abiValue(o, over[i]));
  return {
    ok: true,
    result: encodeFunctionResult({ abi: abi as never, functionName: fn, result: outs as never }),
  } as RpcOutcome;
};
const recordReply = (status: string, typeId: Hex, body: Uint8Array): RpcOutcome =>
  reply(ledgerReadsAbi, "record", [
    code(status),
    { typeId, length: body.length, firstAdmission: 1n, occurrences: 1n },
    toHex(body),
  ]);
const enc = (s: string) => new TextEncoder().encode(s);
const OTHER_TYPE = T.word; // a record of another Type: a word page

describe("decodeTextBody: a listed thing's record", () => {
  const hi = enc("hello there");
  const id = textRecordId(T, hi);
  it("a text/1 body that hashes to the id is the text", () => {
    expect(decodeTextBody(T, id, recordReply("PRESENT", T.text, hi))).toEqual({
      ok: true,
      value: { kind: "text", text: "hello there" },
    });
  });
  it("a body that doesn't hash to the id is unreadable, never dropped (whatever Type is named)", () => {
    for (const ty of [T.text, OTHER_TYPE])
      expect(decodeTextBody(T, id, recordReply("PRESENT", ty, enc("hello thera")))).toEqual({
        ok: true,
        value: { kind: "unreadable", unreadable: { code: "DIGEST_MISMATCH" } },
      });
  });
  it("a text whose Type the endpoint misnames is still the text (the id decides)", () => {
    expect(decodeTextBody(T, id, recordReply("PRESENT", OTHER_TYPE, hi))).toMatchObject({
      value: { kind: "text" },
    });
  });
  it("no record (a file, an address) or a record of another Type is other", () => {
    expect(
      decodeTextBody(T, id, recordReply("ABSENT_PROVEN", OTHER_TYPE, new Uint8Array())),
    ).toEqual({ ok: true, value: { kind: "other" } });
    const word = enc("cars");
    const page = wordPageId(T, word);
    expect(decodeTextBody(T, page, recordReply("PRESENT", OTHER_TYPE, word))).toEqual({
      ok: true,
      value: { kind: "other" },
    });
  });
  it("a text/1 record the ledger serves no body for is unreadable, with its status", () => {
    expect(decodeTextBody(T, id, recordReply("LIMIT_EXCEEDED", T.text, new Uint8Array()))).toEqual({
      ok: true,
      value: {
        kind: "unreadable",
        unreadable: { code: "BODY_UNREADABLE", status: "LIMIT_EXCEEDED" },
      },
    });
  });
  it("a ledger that can't decide fails over (never other, never a row)", () => {
    expect(decodeTextBody(T, id, recordReply("UNKNOWN", T.text, new Uint8Array())).ok).toBe(false);
  });
});

const A = `0x${"aa".repeat(32)}` as PrincipalId;
const B = `0x${"bb".repeat(32)}` as PrincipalId;
const S = `0x${"cc".repeat(32)}` as PrincipalId;
const row = (thing: Hex, over: Partial<BareRow> = {}): BareRow => ({
  thing,
  topic: `0x${"01".repeat(32)}`,
  position: `0x${"02".repeat(32)}`,
  number: 0,
  decider: { kind: "public" },
  yes: 1n,
  statements: 1n,
  entry: 9n,
  ...over,
});
const t1 = textRecordId(T, enc("one"));
const t2 = textRecordId(T, enc("two"));
const file = `0x${"ee".repeat(32)}` as Hex;
const address = `0x${"00".repeat(12)}${"12".repeat(20)}` as Hex;
const text = (s: string): TextBody => ({ kind: "text", text: s });

describe("textRows: a page's rows", () => {
  it("one row per author who says yes; things that aren't texts are counted in `other`", () => {
    const bare = [
      row(t1, { yes: 2n, entry: 9n }),
      row(file, { entry: 8n }),
      row(address, { entry: 7n }),
    ];
    const asked = bare.slice(0, 2);
    const r = textRows(
      bare,
      asked,
      [text("one"), { kind: "other" }],
      [
        { yes: [B, S], complete: true },
        { yes: [], complete: true },
      ],
      "everyone",
      [A],
    );
    expect(r).toEqual({
      ok: true,
      value: {
        rows: [
          { id: t1, author: B, entry: 9n, text: "one" },
          { id: t1, author: S, entry: 9n, text: "one" },
        ],
        other: 2,
        partial: false,
      },
    });
  });
  it("an unreadable text is a row with `unreadable` and no text", () => {
    const bare = [row(t2)];
    const r = textRows(
      bare,
      bare,
      [{ kind: "unreadable", unreadable: { code: "DIGEST_MISMATCH" } }],
      [{ yes: [A], complete: true }],
      "everyone",
      [A],
    );
    expect(r.ok && r.value.rows).toEqual([
      { id: t2, author: A, entry: 9n, text: undefined, unreadable: { code: "DIGEST_MISMATCH" } },
    ]);
  });
  it("Mine shows only the Lens's authors; the row's deciding author always shows", () => {
    const bare = [row(t1, { decider: { kind: "lens", index: 0, author: A, number: 0 } })];
    const r = textRows(bare, bare, [text("one")], [{ yes: [S, A, B], complete: true }], "mine", [
      A,
      B,
    ]);
    expect(r.ok && r.value.rows.map((x) => x.author)).toEqual([A, B]);
    // past byName's page the decider may be unlisted: still its row, and the page is PARTIAL
    const p = textRows(bare, bare, [text("one")], [{ yes: [S], complete: false }], "mine", [A]);
    expect(p.ok && [p.value.rows.map((x) => x.author), p.value.partial]).toEqual([[A], true]);
  });
  it("authors that contradict the listing fail over: Everyone's yes count, a deciding author not listed", () => {
    const bare = [row(t1, { yes: 2n })];
    expect(
      textRows(bare, bare, [text("one")], [{ yes: [A], complete: true }], "everyone", []).ok,
    ).toBe(false);
    const lens = [row(t1, { decider: { kind: "lens", index: 0, author: A, number: 0 } })];
    expect(
      textRows(lens, lens, [text("one")], [{ yes: [B], complete: true }], "everyone", [A]).ok,
    ).toBe(false);
  });
});

describe("decodeAuthors: a byName reply", () => {
  const info = (status: string, scan: number) => ({
    q: { status: code(status) },
    scanStatus: scan,
  });
  const author = (p: Hex, status: string, number: number) => ({
    principalId: p,
    status: code(status),
    number,
  });
  const byName = (i: unknown, rows: unknown[]) =>
    reply(topicLookupReaderAbi, "byName", [
      i,
      rows.map((r) => {
        const item = (
          topicLookupReaderAbi as unknown as { name?: string; outputs?: Param[] }[]
        ).find((x) => x.name === "byName");
        const row = item?.outputs?.[1] as Param;
        return abiValue({ type: "tuple", components: row.components ?? [] }, r);
      }),
    ]);
  it("yes = BOUND authors, newest first as served; complete only at EXHAUSTED", () => {
    const r = decodeAuthors(
      byName(info("PRESENT", 1), [
        author(A, "PRESENT", 0),
        author(B, "MASKED", -1),
        author(S, "PRESENT", 3),
      ]),
    );
    expect(r).toEqual({ ok: true, value: { yes: [A, S], complete: true } });
    expect(decodeAuthors(byName(info("PRESENT", 2), [author(A, "PRESENT", 0)]))).toMatchObject({
      value: { complete: false },
    });
  });
  it("a refused list or a bound author with a negative number fails over", () => {
    expect(decodeAuthors(byName(info("UNKNOWN", 1), [])).ok).toBe(false);
    expect(decodeAuthors(byName(info("PRESENT", 1), [author(A, "PRESENT", -1)])).ok).toBe(false);
  });
});
