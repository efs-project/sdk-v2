// SPDX-License-Identifier: MIT
// A setting decided by a poll (PM working ruling 2026-12-12): the pointer key D(K) against its vectors, the decision
// over K's and D's heads per author (masks, the masked pointer, author and place order), the both-sides check of a
// poll's stated effect, most-votes/1, and a pointer followed through a poll reader double. The chain reads are the
// integration suite's (test/integration/decided.test.ts).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { encodeAbiParameters, keccak256, toHex } from "viem";
import { describe, expect, it } from "vitest";
import type { Basis } from "../src/chain/pool.ts";
import type { Efs } from "../src/client.ts";
import { EfsFault } from "../src/core/errors.ts";
import type { Hex, PrincipalId } from "../src/core/hex.ts";
import { winnerOf } from "../src/integrations/biomapper/result.ts";
import {
  type DecisionEffect,
  decideGrid,
  decisionWord,
  type HeadSays,
  MOST_VOTES_RULE,
  mostVotes,
  type PollReader,
  type PollReading,
  pollDecision,
  readingRefusal,
} from "../src/tags/decided.ts";
import {
  COMMUNITY_KEY,
  decidedByKey,
  LENS_LIST_KEY,
  MAINTAINER_KEY,
  resolvePropertyKey,
  THEME_KEY,
  VIEW_KEY,
} from "../src/tags/keyform.ts";

const here = import.meta.dirname;
const vectors = JSON.parse(readFileSync(join(here, "vectors/property-keys.json"), "utf8")) as {
  decidedBy: { label: string; keyBytes: Hex; keyId: Hex; bytes: Hex; id: Hex }[];
};
const DOM = keccak256(toHex("efs/property-key/1"));
const roleOf = (b: Hex): Hex =>
  keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "bytes32" }], [DOM, keccak256(b)]));
const misuse = (e: unknown) => e instanceof EfsFault && e.code === "MISUSE";

describe("decidedByKey: D(K), spelled in one place", () => {
  it("is the bytes lane of efs:decided_by:1: and K's role id in 64 lower-case hex digits (the vectors)", () => {
    expect(vectors.decidedBy.length).toBeGreaterThanOrEqual(4);
    for (const v of vectors.decidedBy) {
      // the vector itself, from the definition (viem, not the SDK)
      expect(v.keyId).toBe(roleOf(v.keyBytes));
      expect(v.bytes).toBe(toHex(`efs:decided_by:1:${v.keyId.slice(2)}`));
      expect(v.id).toBe(roleOf(v.bytes));
      // every lane of K gives the same D
      for (const k of [
        { bytes: v.keyBytes },
        { roleId: v.keyId },
        { roleId: v.keyId.toUpperCase().replace("0X", "0x") as Hex },
      ])
        expect(decidedByKey(k), v.label).toEqual({
          lane: "bytes",
          bytes: v.bytes,
          id: v.id,
          reserved: false,
        });
    }
    // the named lane: K's canonical name, folded first (Theme is theme)
    const theme = vectors.decidedBy.find((v) => v.label.startsWith("theme")) as { id: Hex };
    expect(decidedByKey(THEME_KEY).id).toBe(theme.id);
    expect(decidedByKey("Theme").id).toBe(theme.id);
    // D is a key in its own right: resolving its bytes gives its id, and it is no settings key
    const d = decidedByKey(THEME_KEY);
    expect(resolvePropertyKey({ bytes: d.bytes })).toEqual(d);
  });

  it("never a 0x, never upper case, never K's spelling: only its role id", () => {
    const k = resolvePropertyKey(THEME_KEY).id;
    const text = new TextDecoder().decode(
      Uint8Array.from(Buffer.from(decidedByKey(THEME_KEY).bytes.slice(2), "hex")),
    );
    expect(text).toBe(`efs:decided_by:1:${k.slice(2)}`);
    expect(text).not.toMatch(/0x|[A-F]|theme/);
  });

  it("MISUSE for the four settings keys, in every lane; any other key is fine", () => {
    for (const key of [VIEW_KEY, LENS_LIST_KEY, COMMUNITY_KEY, MAINTAINER_KEY]) {
      expect(() => decidedByKey(key)).toThrow(EfsFault);
      expect(() => decidedByKey({ bytes: toHex(key) })).toSatisfy((f: () => unknown) => {
        try {
          f();
          return false;
        } catch (e) {
          return misuse(e);
        }
      });
      expect(() => decidedByKey({ roleId: roleOf(toHex(key)) })).toThrow(/settings key/);
    }
    for (const key of ["frontpage", "thumbnail", "label:en", "color", "game:equipment:shirt"])
      expect(decidedByKey(key).lane).toBe("bytes");
  });
});

describe("the decision over K and D per author (decideGrid)", () => {
  const N: HeadSays = "NONE";
  const B: HeadSays = "BOUND";
  const M: HeadSays = "MASKED";
  const one = (k: HeadSays, d: HeadSays) => decideGrid([[k]], [[d]], "nearest");

  it("within one author: a mask on K stops both; a bound D wins; a masked D is the plain K, else none", () => {
    expect(one(M, N)).toEqual({ say: "none", place: 0, author: 0 });
    expect(one(M, B)).toEqual({ say: "none", place: 0, author: 0 }); // the mask on K stops the pointer too
    expect(one(M, M)).toEqual({ say: "none", place: 0, author: 0 });
    expect(one(B, B)).toEqual({ say: "pointer", place: 0, author: 0 });
    expect(one(N, B)).toEqual({ say: "pointer", place: 0, author: 0 });
    expect(one(B, M)).toEqual({ say: "value", place: 0, author: 0 });
    expect(one(N, M)).toEqual({ say: "none", place: 0, author: 0 });
    expect(one(B, N)).toEqual({ say: "value", place: 0, author: 0 });
    expect(one(N, N)).toEqual({ say: "unset" });
  });

  it("authors in Lens order: an earlier plain beats a later pointer, and an earlier pointer a later plain", () => {
    expect(decideGrid([[B, N]], [[N, B]], "nearest")).toEqual({
      say: "value",
      place: 0,
      author: 0,
    });
    expect(decideGrid([[N, B]], [[B, N]], "nearest")).toEqual({
      say: "pointer",
      place: 0,
      author: 0,
    });
    // only an author silent at both lets the next speak
    expect(decideGrid([[N, B]], [[N, N]], "nearest")).toEqual({
      say: "value",
      place: 0,
      author: 1,
    });
    expect(decideGrid([[N, N]], [[N, B]], "nearest")).toEqual({
      say: "pointer",
      place: 0,
      author: 1,
    });
    // an earlier author's masked pointer (and no plain K) is "none": the later author's value is never reached
    expect(decideGrid([[N, B]], [[M, N]], "nearest")).toEqual({ say: "none", place: 0, author: 0 });
  });

  it("places: nearest first by default; with order author, the earlier author anywhere on the walk", () => {
    // place 0 (the subject): author 1 has a value; place 1 (the parent): author 0 points at a poll
    const k = [
      [N, B],
      [N, N],
    ];
    const d = [
      [N, N],
      [B, N],
    ];
    expect(decideGrid(k, d, "nearest")).toEqual({ say: "value", place: 0, author: 1 });
    expect(decideGrid(k, d, "author")).toEqual({ say: "pointer", place: 1, author: 0 });
  });
});

describe("most-votes/1", () => {
  it("most votes; the earliest of the tied; choice 0 with no votes", () => {
    expect(mostVotes([0n, 0n, 0n])).toEqual({ index: 0, decidedBy: "no-votes" });
    expect(mostVotes([1n, 3n, 2n])).toEqual({ index: 1, decidedBy: "votes" });
    expect(mostVotes([1n, 3n, 3n])).toEqual({ index: 1, decidedBy: "tie" });
    expect(mostVotes([0n, 2n, 0n, 2n])).toEqual({ index: 1, decidedBy: "tie" });
    // a poll's page and a poll-decided setting share one implementation
    expect(winnerOf).toBe(mostVotes);
    expect(MOST_VOTES_RULE).toEqual({ name: "most-votes", version: 1 });
  });
});

const REALM = `0x${"ab".repeat(32)}` as Hex;
const KEY = `0x${"cd".repeat(32)}` as Hex;
const FILE = `0x${"11".repeat(32)}` as Hex;
const basis: Basis = {
  chainId: 31337,
  blockNumber: 7n,
  blockHash: `0x${"77".repeat(32)}` as Hex,
  timestamp: 1n,
  executionSet: "0x",
  endpoint: "test",
} as Basis;
const effect = (e: Partial<DecisionEffect> = {}): DecisionEffect => ({
  realm: REALM,
  subject: { kind: "file", id: FILE },
  key: KEY,
  rule: { name: "most-votes", version: 1 },
  scope: "here",
  valueKind: "record",
  round: KEY,
  ...e,
});
const reading = (
  e: Partial<DecisionEffect> = {},
  more: Partial<Extract<PollReading, { ok: true }>> = {},
): Extract<PollReading, { ok: true }> => ({
  ok: true,
  format: "efs-poll/2",
  publisher: FILE as PrincipalId,
  pollId: KEY,
  counter: "0x0000000000000000000000000000000000000001",
  gate: {
    label: "TEST",
    kind: "eligibility",
    name: "Test",
    address: "0x0000000000000000000000000000000000000002",
  },
  effect: effect(e),
  choices: [
    { label: "Dawn", value: { kind: "text", text: "dawn" } },
    { label: "Dusk", value: { kind: "text", text: "dusk" } },
  ],
  counts: [0n, 0n],
  total: 0n,
  countBasis: basis,
  evidence: { attempts: [], requests: 0 },
  ...more,
});
const want = { realm: REALM, subject: { kind: "file" as const, id: FILE }, key: KEY, up: 0 };

describe("the both-sides check (readingRefusal)", () => {
  it("a poll stating exactly this realm, subject, key and rule decides", () => {
    expect(readingRefusal(reading(), want)).toBeNull();
    // ids compare as words, whatever their case
    expect(
      readingRefusal(
        reading({ subject: { kind: "file", id: FILE.toUpperCase().replace("0X", "0x") as Hex } }),
        want,
      ),
    ).toBeNull();
  });

  it("anything else is refused by name: format, realm, subject kind or id, key, rule, scope, tally shape", () => {
    expect(readingRefusal(reading({}, { format: "efs-poll/1" as never }), want)).toMatch(
      /no effect/,
    );
    expect(readingRefusal(reading({ realm: `0x${"ac".repeat(32)}` as Hex }), want)).toMatch(
      /realm/,
    );
    expect(readingRefusal(reading({ subject: { kind: "folder", id: FILE } }), want)).toMatch(
      /another subject/,
    );
    expect(
      readingRefusal(
        reading({ subject: { kind: "file", id: `0x${"12".repeat(32)}` as Hex } }),
        want,
      ),
    ).toMatch(/another subject/);
    expect(readingRefusal(reading({ key: `0x${"ce".repeat(32)}` as Hex }), want)).toMatch(
      /another key/,
    );
    expect(
      readingRefusal(reading({ rule: { name: "most-votes", version: 2 } as never }), want),
    ).toMatch(/rule/);
    expect(
      readingRefusal(reading({ rule: { name: "approval", version: 1 } as never }), want),
    ).toMatch(/rule/);
    expect(readingRefusal(reading({}, { counts: [0n] }), want)).toMatch(/one count per choice/);
    for (const kind of ["revision", "record"] as const) {
      const subject = { kind, id: FILE };
      expect(readingRefusal(reading({ subject }), { ...want, subject })).toBeNull();
    }
  });

  it("a poll found above the subject decides only with scope here-and-below", () => {
    expect(readingRefusal(reading({ scope: "here" }), { ...want, up: 1 })).toMatch(/here only/);
    expect(readingRefusal(reading({ scope: "here-and-below" }), { ...want, up: 1 })).toBeNull();
    expect(readingRefusal(reading({ scope: "here-and-below" }), want)).toBeNull();
    expect(readingRefusal(reading({ scope: "everywhere" as never }), want)).toMatch(/scope/);
  });

  it("rejects impossible successful replies from an injected poll reader", () => {
    const r = reading();
    const selected = { ...want, basis };
    for (const size of [1, 257]) {
      const choices = Array.from(
        { length: size },
        () => r.choices[0] as (typeof r.choices)[number],
      );
      expect(
        readingRefusal({ ...r, choices, counts: choices.map(() => 0n) }, selected),
      ).not.toBeNull();
    }
    expect(readingRefusal({ ...r, total: 1n }, selected)).toMatch(/total/);
    expect(readingRefusal({ ...r, counts: [1n, -1n] }, selected)).toMatch(/count/);
    for (const gate of [undefined, { label: "UNKNOWN" }, { label: "CUSTOM" }])
      expect(readingRefusal({ ...r, gate: gate as never }, selected)).toMatch(/gate/);
    expect(readingRefusal({ ...r, countBasis: { ...basis, blockHash: KEY } }, selected)).toMatch(
      /block/,
    );
    expect(readingRefusal({ ...r, countBasis: { ...basis, blockNumber: 1n } }, selected)).toMatch(
      /block/,
    );
    expect(
      readingRefusal({ ...r, countBasis: { ...basis, chainId: 5234, blockHash: KEY } }, selected),
    ).toBeNull();
  });
});

describe("following a pointer (pollDecision) through a reader double", () => {
  const efs = { deployment: { realmId: REALM } } as unknown as Efs;
  const reader = (r: PollReading): PollReader => ({
    kind: "efs.pollReader",
    read: async () => r,
  });
  const REV = `0x${"99".repeat(32)}` as Hex;

  it("decides by most-votes/1 and names the revision exactly", async () => {
    const p = await pollDecision(
      efs,
      REV,
      want,
      reader(reading({}, { counts: [1n, 2n], total: 3n })),
      {},
    );
    expect(p).toMatchObject({
      ok: true,
      decision: {
        poll: { kind: "revision", recordId: REV },
        winner: { index: 1, label: "Dusk", value: { kind: "text", text: "dusk" } },
        tally: { counts: [1n, 2n], total: 3n },
        decidedBy: "votes",
        countBasis: basis,
      },
    });
    const none = await pollDecision(efs, REV, want, reader(reading()), {});
    expect(none).toMatchObject({
      ok: true,
      decision: { decidedBy: "no-votes", winner: { index: 0 } },
    });
  });

  it("a poll that does not decide this: POLL_DOES_NOT_DECIDE_THIS, stage poll", async () => {
    const p = await pollDecision(
      efs,
      REV,
      want,
      reader(reading({ key: `0x${"ce".repeat(32)}` as Hex })),
      {},
    );
    expect(p).toMatchObject({
      ok: false,
      stage: "poll",
      reason: { code: "POLL_DOES_NOT_DECIDE_THIS" },
    });
  });

  it("a count that fails stays unknown at its stage; no reader is unknown; never a value", async () => {
    const down = await pollDecision(
      efs,
      REV,
      want,
      reader({
        ok: false,
        stage: "count",
        reason: { code: "RPC_UNAVAILABLE", retry: "transient" },
        evidence: { attempts: [], requests: 1 },
      }),
      {},
    );
    expect(down).toMatchObject({ ok: false, stage: "count", reason: { code: "RPC_UNAVAILABLE" } });
    const blind = await pollDecision(efs, REV, want, undefined, {});
    expect(blind).toMatchObject({
      ok: false,
      stage: "poll",
      reason: { code: "UNSUPPORTED_PROFILE" },
    });
  });
});

describe("decisionWord", () => {
  it("the word a winning value states, as a PROPERTY target would", () => {
    const efs = {
      deployment: { typeIds: { "text/1": `0x${"05".repeat(32)}` } },
    } as unknown as Efs;
    expect(decisionWord(efs, { kind: "file", id: FILE })).toBe(FILE);
    expect(
      decisionWord(efs, { kind: "address", address: "0x00000000000000000000000000000000000000AB" }),
    ).toBe(`0x${"0".repeat(62)}ab`);
  });
});
