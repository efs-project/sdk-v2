// SPDX-License-Identifier: MIT
// The layer-1 record surface on a real chain (PM review 2026-12-10, section 3): planPublishRecords publishes records
// of Types that are not Files Types (text/1, topic-word/1 and topic/1, all registered by the fixture's genesis), with
// typed references, and readRecords reads each back by id: its Type, body, references and header, checked against
// the id. What the chain would refuse is a typed refusal before anything is signed, the Type's own rule included (a
// text/1 body with a control character, asked by simulation). Records are shared: a second author publishing the same
// bytes publishes the same record, and the read names no author. A forged reply is the endpoint's fault, never an
// answer. Accounts 754 and 755 of anvil's public development mnemonic.
import { readFileSync } from "node:fs";
import { decodeFunctionResult, encodeFunctionResult, toHex } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { createWriter, memoryJournal } from "../../src/actions/index.ts";
import { createEfs } from "../../src/client.ts";
import { type Hex, hexToBytes, lower } from "../../src/core/hex.ts";
import { ledgerReadsAbi } from "../../src/generated/abis.ts";
import { recordId } from "../../src/protocol/keys.ts";
import { planPublishRecords, type RecordInput, readRecords } from "../../src/records/index.ts";
import { typeRegistryReadsAbi } from "../../src/records/registry.ts";
import { pathId, topicTypesOf, wordPageId } from "../../src/tags/index.ts";
import { rewrittenReplies, sel, tampered } from "./tamper.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8"));
const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
const d = efs.deployment;
const T = topicTypesOf(d);
const MN = "test test test test test test test test test test test junk";
const carol = mnemonicToAccount(MN, { addressIndex: 754 });
const dave = mnemonicToAccount(MN, { addressIndex: 755 });
const stamp = Date.now().toString(36);
const typeOf = (name: string) => lower(d.typeIds[name] as Hex);
const TEXT = typeOf("text/1");
const WORD = typeOf("topic-word/1");
const PATH = typeOf("topic/1");
const utf8 = (s: string) => new TextEncoder().encode(s);
const idOf = (typeId: Hex, refs: readonly Hex[], data: Uint8Array) =>
  lower(
    recordId(typeId, toHex(new Uint8Array([...refs.flatMap((r) => [...hexToBytes(r)]), ...data]))),
  );

async function rpc(method: string, params: unknown[]): Promise<unknown> {
  const r = await fetch(fixture.rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return ((await r.json()) as { result: unknown }).result;
}
const writerFor = async (a: typeof carol) => {
  await rpc("anvil_setBalance", [a.address, toHex(10n ** 20n)]);
  return createWriter(efs, {
    authorizer: { kind: "local", profile: "direct", account: a },
    journal: memoryJournal(),
  });
};
type W = Awaited<ReturnType<typeof writerFor>>;
let wc: W;
let wd: W;
let firstGas = 0;
const publish = async (w: W, records: RecordInput[]) => {
  const p = await planPublishRecords(efs, w, { records });
  if (p.status !== "PLANNED")
    throw new Error(
      `not planned: ${p.status} ${JSON.stringify(p, (_k, v) => (typeof v === "bigint" ? `${v}` : v))}`,
    );
  expect((await w.runSequence(p.parts)).state).toBe("COMPLETE");
  return p.review;
};
const present = async (ids: Hex[]) => {
  const r = await readRecords(efs, ids);
  if (r.status !== "PRESENT") throw new Error(`read: ${r.status}`);
  return r.records;
};

const note = utf8(`a review of /games/doom, ${stamp}`);
const w1 = `rec${stamp}a`;
const w2 = `rec${stamp}b`;

beforeAll(async () => {
  wc = await writerFor(carol);
  wd = await writerFor(dave);
}, 60_000);

describe("planPublishRecords and readRecords (fixture)", () => {
  it("publishes a record of a Type that is not a Files Type, and reads it back by id with no author", async () => {
    const review = await publish(wc, [{ typeId: TEXT, data: note }]);
    firstGas = review.gas.perPart[0] as number;
    const id = idOf(TEXT, [], note);
    expect(review.records).toEqual([
      { index: 0, typeId: TEXT, id, bytes: note.length, refs: [], exists: false },
    ]);
    // the Type's rule was asked: the part was simulated, and is priced by the model (text/1 is a modelled Type)
    expect(review.gas.simulated[0]).toBeGreaterThan(21_000n);
    expect(review.gas.modelled).toBe(true);
    const [row] = await present([id]);
    expect(row).toMatchObject({
      id,
      status: "PRESENT",
      typeId: TEXT,
      body: note,
      refs: [],
      data: note,
      length: note.length,
      occurrences: 1n,
    });
    expect(row && "author" in row).toBe(false);
  });

  it("typed references: topic/1 is (parent, word page); its id is the tags layer's path id, and its refs read back", async () => {
    // the two word pages first, then the path record that references both, in one save
    const review = await publish(wc, [
      { typeId: WORD, data: utf8(w1) },
      { typeId: WORD, data: utf8(w2) },
      { typeId: PATH, refs: [wordPageId(T, w1), wordPageId(T, w2)] },
    ]);
    const path = lower(pathId(T, [w1, w2]) as Hex);
    expect(review.records[2]).toMatchObject({
      id: path,
      refs: [wordPageId(T, w1), wordPageId(T, w2)],
    });
    // a part that references a record an earlier part publishes can't be simulated first; one part here: simulated
    expect(review.parts).toBe(1);
    const rows = await present([path, wordPageId(T, w1)]);
    expect(rows[0]).toMatchObject({
      status: "PRESENT",
      typeId: PATH,
      refs: [lower(wordPageId(T, w1)), lower(wordPageId(T, w2))],
      data: new Uint8Array(),
    });
    expect(rows[1]).toMatchObject({ status: "PRESENT", typeId: WORD, refs: [], data: utf8(w1) });
  });

  it("records are shared: a second author's same bytes are the same record, published again, never claimed", async () => {
    const review = await publish(wd, [{ typeId: TEXT, data: note }]);
    const id = idOf(TEXT, [], note);
    expect(review.records[0]).toMatchObject({ id, exists: true });
    // priced as an existing record: an admission, no stored body
    expect(review.gas.perPart[0]).toBeLessThan(firstGas);
    const [row] = await present([id]);
    expect(row).toMatchObject({ status: "PRESENT", occurrences: 2n });
  });

  it("absent proven, in the order asked, beside present ones; a repeated id answers at each place", async () => {
    const missing = `0x${"5e".repeat(32)}` as Hex;
    const id = idOf(TEXT, [], note);
    const rows = await present([missing, id, missing]);
    expect(rows.map((r) => r.status)).toEqual(["ABSENT_PROVEN", "PRESENT", "ABSENT_PROVEN"]);
    expect(rows[0]).toEqual({ id: lower(missing), status: "ABSENT_PROVEN" });
  });

  it("a body the Type's own rule refuses is RULE_REFUSED (E_REJECTED, by simulation), never a send", async () => {
    const bad = new Uint8Array([...utf8("bell"), 0x07]); // a C0 control: text/1's rule refuses it
    const r = await planPublishRecords(efs, wc, {
      records: [
        { typeId: TEXT, data: utf8(`fine ${stamp}`) },
        { typeId: TEXT, data: bad },
      ],
    });
    expect(r).toMatchObject({
      status: "REFUSED",
      refused: [
        {
          index: 1,
          code: "RULE_REFUSED",
          record: { typeId: TEXT, id: idOf(TEXT, [], bad) },
          revert: { error: "E_REJECTED", args: [1, TEXT] },
        },
      ],
    });
    // nothing was published
    expect((await present([idOf(TEXT, [], bad)]))[0]?.status).toBe("ABSENT_PROVEN");
  });

  it("what the chain refuses by its records' shape is refused by record, before any simulation", async () => {
    const unknownType = `0x${"7a".repeat(32)}` as Hex;
    const absent = `0x${"5e".repeat(32)}` as Hex;
    const textId = idOf(TEXT, [], note);
    const r = await planPublishRecords(
      efs,
      wc,
      {
        records: [
          { typeId: unknownType, data: utf8("x") },
          { typeId: PATH, refs: [wordPageId(T, w1)] }, // one reference where topic/1 declares two
          { typeId: PATH, refs: [wordPageId(T, w1), absent] },
          { typeId: PATH, refs: [wordPageId(T, w1), textId] }, // the word slot is topic-word/1
          { typeId: PATH, refs: [`0x${"0".repeat(63)}5` as Hex, wordPageId(T, w2)] }, // a sentinel
          { typeId: TEXT, data: new Uint8Array(d.limits.maxBodyBytes + 1).fill(0x61) },
        ],
      },
      { simulate: false },
    );
    expect(r).toMatchObject({
      status: "REFUSED",
      refused: [
        { index: 0, code: "TYPE_UNKNOWN" },
        { index: 1, code: "REF_COUNT", refCount: 2 },
        { index: 2, code: "REF_ABSENT", ref: 1 },
        { index: 3, code: "REF_TYPE", ref: 1, wantType: WORD, haveType: TEXT },
        { index: 4, code: "REF_REFUSED", ref: 0 },
        { index: 5, code: "BODY_TOO_LARGE", limit: d.limits.maxBodyBytes },
      ],
    });
  });

  it("a part whose simulation needs more than one transaction may use is TOO_LARGE, never a half-sent save", async () => {
    // the model fits it, but the chain says the Type's rule costs more: 22M gas, over the 2^24 cap
    const dear = createEfs({
      rpcs: [fixture.rpcUrl],
      deployment,
      fetch: rewrittenReplies((method) =>
        method === "eth_estimateGas" ? { result: toHex(22_000_000n) } : undefined,
      ),
    });
    const r = await planPublishRecords(dear, wc, {
      records: [{ typeId: TEXT, data: utf8(`dear ${stamp}`) }],
    });
    expect(r).toMatchObject({
      status: "TOO_LARGE",
      part: 0,
      reason: { code: "OVER_TX_GAS_CAP", gas: { estimate: 22_000_000n, cap: 16_777_216n } },
    });
  });

  it("a registry that calls a present record's Type unregistered is the endpoint's fault: UNKNOWN", async () => {
    const forged = createEfs({
      rpcs: [fixture.rpcUrl],
      deployment,
      fetch: tampered({
        [sel(typeRegistryReadsAbi, "typeInfo")]: (result) => {
          const info = decodeFunctionResult({
            abi: typeRegistryReadsAbi,
            functionName: "typeInfo",
            data: result,
          });
          return encodeFunctionResult({
            abi: typeRegistryReadsAbi,
            functionName: "typeInfo",
            result: { ...info, grade: 0 },
          });
        },
      }),
    });
    expect(await readRecords(forged, [idOf(TEXT, [], note)])).toMatchObject({
      status: "UNKNOWN",
      reason: { code: "RPC_ERROR" },
    });
  });

  it("a forged record() reply is the endpoint's fault: UNKNOWN, never a wrong record", async () => {
    const id = idOf(TEXT, [], note);
    const forged = createEfs({
      rpcs: [fixture.rpcUrl],
      deployment,
      fetch: tampered({
        [sel(ledgerReadsAbi, "record")]: (result) => {
          const [st, h, , b] = decodeFunctionResult({
            abi: ledgerReadsAbi,
            functionName: "record",
            data: result,
          }) as unknown as [number, Record<string, unknown>, Hex, unknown];
          // another body of the same length, every other output kept
          return encodeFunctionResult({
            abi: ledgerReadsAbi,
            functionName: "record",
            result: [st, h, toHex(utf8("x".repeat(note.length))), b] as never,
          });
        },
      }),
    });
    expect(await readRecords(forged, [id])).toMatchObject({
      status: "UNKNOWN",
      reason: { code: "DIGEST_MISMATCH" },
    });
  });
});
