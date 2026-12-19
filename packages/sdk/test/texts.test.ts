// SPDX-License-Identifier: MIT
// Texts at a topic without a chain: planTextTag's refusals agree exactly with the chain's text grammar
// (TopicProfile.textRefusal, codes 20 to 23) on the contracts' own vectors, with the text's size; textBytes; and the
// read's row decoding (a body that isn't readable or doesn't match its id is a row, never dropped; a thing that isn't
// a text is counted in `other`; an endpoint whose authors contradict its listing fails over). No Type or record id is
// written here: each comes from the fixture's deployment (topicTypesOf, textRecordId) or the vendored vectors.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { decodeFunctionData, encodeFunctionResult, hexToBytes, toHex } from "viem";
import { describe, expect, it } from "vitest";
import type { Basis, Session } from "../src/chain/pool.ts";
import type { RpcOutcome } from "../src/chain/rpc.ts";
import { createEfs } from "../src/client.ts";
import type { Hex, PrincipalId } from "../src/core/hex.ts";
import { ledgerReadsAbi, ledgerViewsAbi, topicLookupReaderAbi } from "../src/generated/abis.ts";
import { STATUS_CODES } from "../src/generated/constants.ts";
import type { BareRow, LookupCursor } from "../src/tags/read.ts";
import { lookupQuery } from "../src/tags/read.ts";
import {
  AUTHOR_PAGES_MORE,
  decodeAuthors,
  decodeTextBody,
  planTextTag,
  TEXT_MAX_BYTES,
  type TextBody,
  textBytes,
  textRefusal,
  textRows,
  textRowsAt,
  textsCoverage,
} from "../src/tags/texts.ts";
import { textRecordId, topicTypesOf, wordPageId } from "../src/tags/topics.ts";
import { held } from "./held.ts";
import { planner } from "./planner-writer.ts";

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
const ME = planner({ principal: `0x${"11".repeat(32)}` as PrincipalId });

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
  if (p.type.endsWith("[]")) {
    const el = { ...p, type: p.type.slice(0, -2) };
    return ((over ?? []) as unknown[]).map((x) => abiValue(el, x));
  }
  if (over !== undefined) return over;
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
    result: encodeFunctionResult({ abi, functionName: fn, result: outs } as never),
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

/** A row's author continuation as textRowsAt builds it (here the position stands in for the lookup's query). */
const cursorOf = (position: Hex, next: Hex): LookupCursor => ({ v: 1, query: position, next });

describe("textsCoverage: a page's coverage", () => {
  it("COMPLETE only when the listing is COMPLETE and every text's authors were read", () => {
    expect([
      textsCoverage("COMPLETE", false),
      textsCoverage("COMPLETE", true),
      textsCoverage("PARTIAL", false),
      textsCoverage("PARTIAL", true),
    ]).toEqual(["COMPLETE", "PARTIAL", "PARTIAL", "PARTIAL"]);
  });
});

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
      cursorOf,
    );
    expect(r).toEqual({
      ok: true,
      value: {
        rows: [
          // Neither is a Lens author: both came from everyone.
          { id: t1, author: B, entry: 9n, text: "one", fromEveryone: true },
          { id: t1, author: S, entry: 9n, text: "one", fromEveryone: true },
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
      // The everyone tier of [EVERYONE] alone: A is no listed author.
      "everyone",
      [],
      cursorOf,
    );
    expect(r.ok && r.value.rows).toEqual([
      {
        fromEveryone: true,
        id: t2,
        author: A,
        entry: 9n,
        text: undefined,
        unreadable: { code: "DIGEST_MISMATCH" },
      },
    ]);
  });
  it("Mine shows only the Lens's authors; the row's deciding author always shows", () => {
    const bare = [row(t1, { decider: { kind: "lens", index: 0, author: A, number: 0 } })];
    const r = textRows(
      bare,
      bare,
      [text("one")],
      [{ yes: [S, A, B], complete: true }],
      "mine",
      [A, B],
      cursorOf,
    );
    expect(r.ok && r.value.rows.map((x) => x.author)).toEqual([A, B]);
    // past byName's page the decider may be unlisted: still its row, and the page is PARTIAL
    const p = textRows(
      bare,
      bare,
      [text("one")],
      [{ yes: [S], complete: false, next: "0x07" }],
      "mine",
      [A],
      cursorOf,
    );
    expect(p.ok && [p.value.rows.map((x) => x.author), p.value.partial]).toEqual([[A], true]);
  });
  it("a row whose authors weren't all read carries their continuation (authorsNext, for textAuthorsAt)", () => {
    const bare = [row(t1)];
    const r = textRows(
      bare,
      bare,
      [text("one")],
      [{ yes: [], complete: false, next: "0x07" }],
      "everyone",
      [A],
      cursorOf,
    );
    expect(r.ok && r.value.rows).toEqual([
      {
        // No Lens author decided the row (the public tier): from everyone.
        fromEveryone: true,
        id: t1,
        author: undefined,
        entry: 9n,
        text: "one",
        authors: "PARTIAL",
        authorsNext: cursorOf(bare[0]?.position as Hex, "0x07"),
      },
    ]);
    // an author list that isn't whole and gives no resume point would be a dead end: the endpoint's fault
    expect(
      textRows(bare, bare, [text("one")], [{ yes: [], complete: false }], "everyone", [A], cursorOf)
        .ok,
    ).toBe(false);
  });
  it("the everyone tier: strangers' yeses only, to a text a listed author decides too; none of them, no row", () => {
    const decided = [
      row(t1, { yes: 3n, decider: { kind: "lens", index: 0, author: A, number: 0 } }),
    ];
    const r = textRows(
      decided,
      decided,
      [text("one")],
      [{ yes: [S, A, B], complete: true }],
      "everyone",
      [A],
      cursorOf,
    );
    // A is listed (the Lens tier's row); S and B are strangers' rows, from everyone.
    expect(r.ok && r.value.rows.map((x) => [x.author, x.fromEveryone])).toEqual([
      [S, true],
      [B, true],
    ]);
    const alone = textRows(
      [row(t1, { yes: 1n, decider: { kind: "lens", index: 0, author: A, number: 0 } })],
      [row(t1, { yes: 1n, decider: { kind: "lens", index: 0, author: A, number: 0 } })],
      [text("one")],
      [{ yes: [A], complete: true }],
      "everyone",
      [A],
      cursorOf,
    );
    expect(alone.ok && alone.value.rows).toEqual([]);
  });
  it("authors that contradict the listing fail over: Everyone's yes count, a deciding author not listed", () => {
    const bare = [row(t1, { yes: 2n })];
    expect(
      textRows(bare, bare, [text("one")], [{ yes: [A], complete: true }], "everyone", [], cursorOf)
        .ok,
    ).toBe(false);
    const lens = [row(t1, { decider: { kind: "lens", index: 0, author: A, number: 0 } })];
    expect(
      textRows(lens, lens, [text("one")], [{ yes: [B], complete: true }], "everyone", [A], cursorOf)
        .ok,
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
    expect(r).toEqual({ ok: true, value: { yes: [A, S], complete: true, next: "0x" } });
    expect(
      decodeAuthors(byName({ ...info("PRESENT", 2), next: "0x07" }, [author(A, "PRESENT", 0)])),
    ).toMatchObject({ value: { complete: false, next: "0x07" } });
    // a page that is not the end must say where to read on
    expect(decodeAuthors(byName(info("PRESENT", 2), [author(A, "PRESENT", 0)])).ok).toBe(false);
  });
  it("a refused list or a bound author with a negative number fails over", () => {
    expect(decodeAuthors(byName(info("UNKNOWN", 1), [])).ok).toBe(false);
    expect(decodeAuthors(byName(info("PRESENT", 1), [author(A, "PRESENT", -1)])).ok).toBe(false);
  });
});

// ---- the tail against a stub endpoint: byName paged past non-yes authors (Everyone), the Lens's heads (Mine)

const X = (i: number) => `0x${i.toString(16).padStart(64, "0")}` as PrincipalId;
type Answer = (fn: string, args: readonly unknown[]) => RpcOutcome;
/** A session whose eth_calls are answered by `answer` (by function name and arguments), and which counts its sends. */
const stub = (answer: Answer) => {
  const sent = { requests: 0, calls: [] as string[] };
  const abis = [ledgerReadsAbi, topicLookupReaderAbi, ledgerViewsAbi];
  const session = {
    port: { maxBatch: 40, label: "stub" },
    send: async (reqs: { method: string; params: [{ data: Hex }] }[]) => {
      sent.requests++;
      return reqs.map((r) => {
        if ((r.method as string) === "eth_getBlockByHash")
          return { ok: true, result: held(r.params as unknown[], 0) }; // the pin guard
        for (const abi of abis) {
          let call: { functionName: string; args?: readonly unknown[] } | undefined;
          try {
            call = decodeFunctionData({ abi, data: r.params[0].data });
          } catch {
            continue;
          }
          sent.calls.push(call.functionName);
          return answer(call.functionName, call.args ?? []);
        }
        throw new Error("a call the stub doesn't know");
      });
    },
  } as unknown as Session;
  return { session, sent };
};
const ctxOf = () => ({ efs, requests: 0 });
const BASIS = { blockHash: `0x${"00".repeat(32)}` } as unknown as Basis;
const LOOKUP = (deployment as { readers: { topicLookup: Hex } }).readers.topicLookup;
const authorRow = (p: Hex, status: string, number: number) => ({
  principalId: p,
  status: code(status),
  number,
});
const byNamePage = (rows: unknown[], scan: number, next: Hex) =>
  reply(topicLookupReaderAbi, "byName", [
    { q: { status: code("PRESENT") }, scanStatus: scan, next },
    rows.map((r) => abiValue({ type: "tuple", components: byNameRowParam().components ?? [] }, r)),
  ]);
const byNameRowParam = () =>
  (topicLookupReaderAbi as unknown as { name?: string; outputs?: Param[] }[]).find(
    (x) => x.name === "byName",
  )?.outputs?.[1] as Param;
const textReply = (s: string) => recordReply("PRESENT", T.text, enc(s));

describe("the tail on a stub endpoint", () => {
  const thing = textRecordId(T, enc("hello"));
  const masked = Array.from({ length: 64 }, (_, i) => authorRow(X(i + 1), "MASKED", -1));
  // textAuthorsAt's own lookup query at the row's position: the continuation is a cursor it takes.
  const QUERY = lookupQuery(efs.deployment, "byName", row(thing).position);
  it("Everyone pages byName past 64 non-yes authors to the yes on page 2 (never zero rows)", async () => {
    const { session, sent } = stub((fn, args) => {
      if (fn === "record") return textReply("hello");
      if (fn === "byName")
        return args[2] === "0x"
          ? byNamePage(masked, 2, "0x01")
          : byNamePage([authorRow(S, "PRESENT", 0)], 1, "0x");
      throw new Error(fn);
    });
    const r = await textRowsAt(session, BASIS, ctxOf(), T, LOOKUP, [row(thing)], "everyone", [A]);
    expect(r).toEqual({
      ok: true,
      value: {
        // S is not in the Lens: from everyone.
        rows: [{ id: thing, author: S, entry: 9n, text: "hello", fromEveryone: true }],
        other: 0,
        partial: false, // page 2 ended the list: every author was read
      },
    });
    expect(sent.requests).toBe(2); // the batch, then one more page of authors
  });
  it("a text with a yes on its first page reads no more (its rows marked: more authors may say yes)", async () => {
    const { session, sent } = stub((fn) =>
      fn === "record"
        ? textReply("hello")
        : byNamePage([authorRow(S, "PRESENT", 0), ...masked.slice(1)], 2, "0x01"),
    );
    const r = await textRowsAt(session, BASIS, ctxOf(), T, LOOKUP, [row(thing)], "everyone", [A]);
    expect(r.ok && r.value.rows).toEqual([
      {
        fromEveryone: true,
        id: thing,
        author: S,
        entry: 9n,
        text: "hello",
        authors: "PARTIAL",
        authorsNext: { v: 1, query: QUERY, next: "0x01" },
      },
    ]);
    expect(sent.requests).toBe(1);
  });
  it("a text whose bound runs out with no yes found is still a row, its author unknown and marked", async () => {
    let pages = 0;
    const { session } = stub((fn) => {
      if (fn === "record") return textReply("hello");
      pages++;
      return byNamePage(masked, 2, `0x0${pages}`);
    });
    const r = await textRowsAt(session, BASIS, ctxOf(), T, LOOKUP, [row(thing)], "everyone", [A]);
    expect(r).toEqual({
      ok: true,
      value: {
        rows: [
          {
            fromEveryone: true, // the public tier decided the row
            id: thing,
            author: undefined,
            entry: 9n,
            text: "hello",
            authors: "PARTIAL",
            // where the last page read stopped: textAuthorsAt reads on from it
            authorsNext: { v: 1, query: QUERY, next: `0x0${1 + AUTHOR_PAGES_MORE}` },
          },
        ],
        other: 0,
        partial: true,
      },
    });
    expect(pages).toBe(1 + AUTHOR_PAGES_MORE);
  });
  it("Mine reads the Lens's own heads (no byName): each Lens author bound there is a row, in Lens order", async () => {
    const C = X(99);
    const head = (state: number) => ({ state, revision: state ? 1n : 0n, strength: 0 });
    const { session, sent } = stub((fn, args) => {
      if (fn === "record") return textReply("hello");
      if (fn === "headsAt") {
        const who = args[1] as Hex[];
        expect(who).toEqual([A, B, C]);
        return reply(ledgerViewsAbi, "headsAt", [
          code("PRESENT"),
          head(1),
          0,
          [head(1), head(2), head(1)],
        ]);
      }
      throw new Error(fn);
    });
    const decided = row(thing, { decider: { kind: "lens", index: 0, author: A, number: 0 } });
    const r = await textRowsAt(session, BASIS, ctxOf(), T, LOOKUP, [decided], "mine", [A, B, C]);
    expect(r.ok && r.value.rows.map((x) => x.author)).toEqual([A, C]);
    expect(sent.calls).not.toContain("byName");
    // the deciding author's head must say yes: else the endpoint lies (fail over)
    const liar = stub((fn) =>
      fn === "record"
        ? textReply("hello")
        : reply(ledgerViewsAbi, "headsAt", [
            code("PRESENT"),
            head(1),
            1,
            [head(0), head(1), head(1)],
          ]),
    );
    expect(
      (await textRowsAt(liar.session, BASIS, ctxOf(), T, LOOKUP, [decided], "mine", [A, B, C])).ok,
    ).toBe(false);
  });
});
