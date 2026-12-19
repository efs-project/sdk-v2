// SPDX-License-Identifier: MIT
// The layer-1 record surface (@efs/sdk/records), without a chain: the TypeRegistry fragment is the vendored ABI, a
// Type's facts and a record() reply are checked before use (a lie fails over, never a wrong answer), a simulated
// revert maps to a typed refusal of the record it names, and caller errors are MISUSE before any request.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { encodeFunctionResult, toHex } from "viem";
import { describe, expect, it } from "vitest";
import { createEfs } from "../src/client.ts";
import type { Hex, PrincipalId } from "../src/core/hex.ts";
import { ledgerReadsAbi } from "../src/generated/abis.ts";
import { recordId, typeId } from "../src/protocol/keys.ts";
import { planPublishRecords, refusalOfRevert, refusalsOf } from "../src/records/publish.ts";
import { decodeRecordRow } from "../src/records/read.ts";
import {
  decodeTypeFacts,
  isSentinel,
  type TypeFacts,
  typeRegistryReadsAbi,
} from "../src/records/registry.ts";
import { planner } from "./planner-writer.ts";

const ROOT = join(import.meta.dirname, "../../..");
const W = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hex;
const T = `0x${"7a".repeat(32)}` as Hex;
const ok = (result: Hex) => ({ ok: true as const, result });

describe("the TypeRegistry fragment", () => {
  it("is exactly the vendored artifact's typeInfo and refTypes", () => {
    for (const target of ["prague", "shanghai"]) {
      const abi = JSON.parse(
        readFileSync(
          join(ROOT, `protocol-inputs/contracts/artifacts/${target}/TypeRegistry.json`),
          "utf8",
        ),
      ).abi as { name?: string }[];
      for (const f of typeRegistryReadsAbi)
        expect(abi.find((x) => x.name === f.name)).toEqual(JSON.parse(JSON.stringify(f)));
    }
  });
});

const info = (grade: number, refCount: number) =>
  ok(
    encodeFunctionResult({
      abi: typeRegistryReadsAbi,
      functionName: "typeInfo",
      result: {
        grade,
        refCount,
        wrapperVersion: 0,
        ruleMode: 0,
        dependencyClass: 0,
        refHeaderWords: 0,
        validationGas: 0,
        policyRows: 0,
        mandatory: "0x0000000000000000000000000000000000000000",
        ruleId: W(0),
        shape: W(0),
        descriptorBlob: "0x0000000000000000000000000000000000000000",
        policy: "0x0000000000000000000000000000000000000000",
        policyCodehash: W(0),
        policyRow: 0,
        custom: "0x0000000000000000000000000000000000000000",
        bindingId: W(0),
        flags: 0,
      },
    }),
  );
const refTypes = (ts: Hex[]) =>
  ok(encodeFunctionResult({ abi: typeRegistryReadsAbi, functionName: "refTypes", result: ts }));

describe("a Type's facts", () => {
  it("a registered Type with its declared reference Types; an unregistered one with none", () => {
    expect(
      decodeTypeFacts(info(1, 2), refTypes([W(0), W(1)]), typeId(W(0), [W(0), W(1)], W(0))),
    ).toEqual({
      ok: true,
      value: { registered: true, refTypes: [W(0), W(1)] },
    });
    expect(decodeTypeFacts(info(0, 0), refTypes([]), T)).toEqual({
      ok: true,
      value: { registered: false, refTypes: [] },
    });
  });

  it("refTypes that is not refCount long, or an unregistered Type with references, is the endpoint's fault", () => {
    expect(decodeTypeFacts(info(1, 2), refTypes([W(0)]), T)).toMatchObject({
      ok: false,
      retryElsewhere: true,
    });
    expect(decodeTypeFacts(info(0, 1), refTypes([W(0)]), T)).toMatchObject({ ok: false });
  });

  it("a Type's id commits to its shape, references and rule: facts it does not commit to are the endpoint's fault", () => {
    // a Type with one reference, answered as if it had two (a data word would read back as a reference)
    const oneRef = typeId(W(0), [W(0)], W(0));
    expect(decodeTypeFacts(info(1, 2), refTypes([W(0), W(0)]), oneRef)).toMatchObject({
      ok: false,
      retryElsewhere: true,
      reason: { code: "RPC_ERROR" },
    });
  });

  it("a word below 2^16 is a sentinel, never a record id", () => {
    expect(isSentinel(W(0))).toBe(true);
    expect(isSentinel(W(0xffff))).toBe(true);
    expect(isSentinel(W(0x10000))).toBe(false);
    expect(isSentinel(T)).toBe(false);
  });
});

const recordReply = (status: number, typeId: Hex, body: Hex, length?: number) =>
  ok(
    encodeFunctionResult({
      abi: ledgerReadsAbi,
      functionName: "record",
      result: [
        status,
        {
          typeId,
          firstAdmission: 5n,
          length: length ?? (body.length - 2) / 2,
          occurrences: 2n,
          carrierKind: 0,
          word0: W(0),
        },
        body,
        {
          executionSet: W(0),
          revision: 0,
          indexGeneration: 0,
          registryMutations: 0n,
          admissionHighWater: 0n,
          phase: 0,
        },
      ] as never,
    }),
  );

describe("a record() reply", () => {
  const body = toHex(new TextEncoder().encode("hello"));
  const id = recordId(T, body);
  it("present: its Type, body and header as served, checked against the id", () => {
    expect(decodeRecordRow(id, recordReply(2, T, body))).toMatchObject({
      ok: true,
      value: { typeId: T, body, firstAdmission: 5n, length: 5, occurrences: 2n },
    });
  });
  it("absent is proven absence; any other status is undecided, never absent", () => {
    expect(decodeRecordRow(id, recordReply(3, W(0), "0x"))).toEqual({ ok: true, value: null });
    expect(decodeRecordRow(id, recordReply(1, W(0), "0x"))).toMatchObject({
      ok: false,
      reason: { code: "NOT_YET_DECIDABLE" },
    });
  });
  it("a body or Type that does not hash to the id, or a length its body contradicts, fails over", () => {
    expect(
      decodeRecordRow(id, recordReply(2, T, toHex(new TextEncoder().encode("hellO")))),
    ).toMatchObject({ ok: false, reason: { code: "DIGEST_MISMATCH" } });
    expect(decodeRecordRow(id, recordReply(2, W(0x10001), body))).toMatchObject({
      ok: false,
      reason: { code: "DIGEST_MISMATCH" },
    });
    expect(decodeRecordRow(id, recordReply(2, T, body, 6))).toMatchObject({
      ok: false,
      reason: { code: "RPC_ERROR" },
    });
  });
});

describe("a simulated revert as a record's refusal", () => {
  const rec = { typeId: T, id: W(0x99999) };
  it("the Type's rule or the Realm's policy refused it: RULE_REFUSED, with the revert", () => {
    const rev = { selector: "0x12345678" as Hex, error: "E_REJECTED", args: [1, T] };
    expect(refusalOfRevert(rev, 3, rec)).toEqual({
      index: 3,
      record: rec,
      revert: rev,
      code: "RULE_REFUSED",
    });
    expect(
      refusalOfRevert(
        { selector: "0x1" as Hex, error: "E_POLICY_REJECTED", args: [0, T, 2] },
        0,
        rec,
      )?.code,
    ).toBe("RULE_REFUSED");
  });
  it("E_REF codes name the reference; E_BODY 1 is too large; E_UNKNOWN_TYPE is TYPE_UNKNOWN", () => {
    const ref = (code: number) =>
      refusalOfRevert({ selector: "0x1" as Hex, error: "E_REF", args: [0, 2, code] }, 0, rec);
    expect(ref(1)).toMatchObject({ code: "REF_ABSENT", ref: 2 });
    expect(ref(2)).toMatchObject({ code: "REF_TYPE", ref: 2 });
    expect(ref(3)).toMatchObject({ code: "REF_REFUSED", ref: 2 });
    expect(ref(4)).toMatchObject({ code: "REF_REFUSED", ref: 2 });
    const body = (code: number) =>
      refusalOfRevert({ selector: "0x1" as Hex, error: "E_BODY", args: [0, code] }, 0, rec)?.code;
    expect(body(1)).toBe("BODY_TOO_LARGE");
    expect(body(3)).toBe("BODY_REFUSED");
    expect(
      refusalOfRevert({ selector: "0x1" as Hex, error: "E_UNKNOWN_TYPE", args: [0, T] }, 0, rec)
        ?.code,
    ).toBe("TYPE_UNKNOWN");
  });
  it("a revert that is no record's own (gas, a stale nonce, an unknown selector) is not a refusal", () => {
    expect(
      refusalOfRevert({ selector: "0x1" as Hex, error: "E_ACCEPTOR_GAS", args: [0, T, 1] }, 0, rec),
    ).toBeNull();
    expect(refusalOfRevert({ selector: "0xdeadbeef" as Hex }, 0, rec)).toBeNull();
  });
});

describe("planPublishRecords: caller errors are MISUSE before any request", () => {
  const deployment = JSON.parse(
    readFileSync(join(import.meta.dirname, "../fixtures/rpc/deployment.json"), "utf8"),
  );
  const efs = createEfs({ rpcs: ["http://127.0.0.1:9/"], deployment });
  const writer = planner({
    account: "0x1111111111111111111111111111111111111111" as const,
    principal: W(0x11) as PrincipalId,
  });
  const plan = (records: unknown) => planPublishRecords(efs, writer, { records } as never);
  it.each([
    ["no records", []],
    ["a Type id that is not a word", [{ typeId: "0x12" }]],
    ["a reference that is not a word", [{ typeId: T, refs: ["0x12"] }]],
    ["refs that is not a list", [{ typeId: T, refs: T }]],
    ["data that is neither bytes nor hex", [{ typeId: T, data: "hello" }]],
    [
      "the same record twice",
      [
        { typeId: T, data: "0x01" },
        { typeId: T, data: new Uint8Array([1]) },
      ],
    ],
  ])("%s", async (_what, records) => {
    await expect(plan(records)).rejects.toMatchObject({ code: "MISUSE" });
  });
});

describe("what the kernel would refuse, from the facts at one block", () => {
  const WORD = W(0x20001);
  const PATH = W(0x20002);
  const TEXT = W(0x20003);
  const facts = new Map<string, TypeFacts>([
    [WORD, { registered: true, refTypes: [] }],
    // parent: any record; word: a WORD record
    [PATH, { registered: true, refTypes: [W(0), WORD] }],
    [TEXT, { registered: true, refTypes: [] }],
    // a Type whose one reference is a record of its own Type
    [T, { registered: true, refTypes: [W(1)] }],
    [W(0x20004), { registered: true, refTypes: [W(7)] }], // a reserved sentinel
    [W(0x20005), { registered: false, refTypes: [] }],
  ]);
  const w1 = W(0x30001);
  const t1 = W(0x30002);
  const self = W(0x30003);
  const present = new Map<string, Hex>([
    [w1, WORD],
    [t1, TEXT],
    [self, T],
  ]);
  const rec = (
    typeId: Hex,
    refs: Hex[] = [],
    length = refs.length * 32,
    id = W(0x40000 + refs.length),
  ) => ({
    typeId,
    id,
    refs,
    length,
  });
  const check = (rs: ReturnType<typeof rec>[]) => refusalsOf(rs, present, facts, 100);

  it("accepts what the kernel accepts: any record for 0, the declared Type, SELF as the record's own Type", () => {
    expect(check([rec(PATH, [t1, w1]), rec(T, [self], 32, W(0x5)), rec(TEXT, [], 100)])).toEqual(
      [],
    );
  });
  it("an unregistered Type, a body over the limit, the wrong number of references", () => {
    expect(check([rec(W(0x20005)), rec(W(0x99999))]).map((r) => r.code)).toEqual([
      "TYPE_UNKNOWN",
      "TYPE_UNKNOWN",
    ]);
    expect(check([rec(TEXT, [], 101)])).toMatchObject([{ code: "BODY_TOO_LARGE", limit: 100 }]);
    expect(check([rec(PATH, [w1])])).toMatchObject([{ code: "REF_COUNT", refCount: 2 }]);
    expect(check([rec(TEXT, [w1])])).toMatchObject([{ code: "REF_COUNT", refCount: 0 }]);
  });
  it("a reference that is absent, of the wrong Type (SELF included), a sentinel, or to a reserved Type", () => {
    expect(check([rec(PATH, [w1, W(0x77777)])])).toMatchObject([{ code: "REF_ABSENT", ref: 1 }]);
    expect(check([rec(PATH, [w1, t1])])).toMatchObject([
      { code: "REF_TYPE", ref: 1, wantType: WORD, haveType: TEXT },
    ]);
    expect(check([rec(T, [w1])])).toMatchObject([
      { code: "REF_TYPE", ref: 0, wantType: T, haveType: WORD },
    ]);
    expect(check([rec(PATH, [W(5), w1])])).toMatchObject([{ code: "REF_REFUSED", ref: 0 }]);
    expect(check([rec(W(0x20004), [w1])])).toMatchObject([{ code: "REF_REFUSED", ref: 0 }]);
  });
  it("a record earlier in the save counts as present, with its Type; a later one or a refused one does not", () => {
    const w2 = W(0x50001);
    expect(check([rec(WORD, [], 3, w2), rec(PATH, [w1, w2], 64, W(0x50002))])).toEqual([]);
    expect(check([rec(PATH, [w1, w2], 64, W(0x50002)), rec(WORD, [], 3, w2)])).toMatchObject([
      { index: 0, code: "REF_ABSENT", ref: 1 },
    ]);
    expect(check([rec(WORD, [], 101, w2), rec(PATH, [w1, w2], 64, W(0x50002))])).toMatchObject([
      { index: 0, code: "BODY_TOO_LARGE" },
      { index: 1, code: "REF_ABSENT", ref: 1 },
    ]);
    // the earlier record's Type is checked too
    const t2 = W(0x50003);
    expect(check([rec(TEXT, [], 3, t2), rec(PATH, [w1, t2], 64, W(0x50004))])).toMatchObject([
      { index: 1, code: "REF_TYPE", haveType: TEXT },
    ]);
  });
});
