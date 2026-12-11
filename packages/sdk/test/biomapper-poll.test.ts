// SPDX-License-Identifier: MIT
// The poll file (efs-poll/1, agreed with the contracts dev 2026-12-08) and its on-chain key. The hard rule (PM): a
// reader recomputes the tally key from the file's own bytes plus its publisher, never trusting an id written anywhere,
// so nobody can point a poll at another tally. pollId = keccak256(abi.encode(POLL_DOMAIN, author, gate, scope,
// choices, subject)), subject = keccak256(the file's exact bytes).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { encodeAbiParameters, keccak256, toBytes, toHex } from "viem";
import { describe, expect, it } from "vitest";
import type { Hex } from "../src/core/hex.ts";
import {
  encodePoll,
  generationOfScope,
  POLL_DOMAIN,
  type PollFile,
  parsePoll,
  pollIdOf,
  scopeOfGeneration,
} from "../src/integrations/biomapper/index.ts";

const rev = (c: string) => `0x${c.repeat(64)}` as Hex;
const GATE = "0x3f2b3e471b207475519989369d5e4f2cabd0a39f" as Hex;
const COUNTER = "0x00000000000000000000000000000000c0ffee00" as Hex;
const AUTHOR = rev("a");
const POLL: PollFile = {
  format: "efs-poll/1",
  question: "Which background should this folder show?",
  choices: [
    { label: "Dawn", target: rev("1") },
    { label: "Noon", target: rev("2") },
    { label: "Dusk", target: rev("3") },
  ],
  count: {
    kind: "counter",
    chainId: 14853,
    counter: COUNTER,
    gate: GATE,
    scope: scopeOfGeneration(16_613_195n),
  },
};
const text = (o: unknown) => new TextEncoder().encode(JSON.stringify(o));

describe("efs-poll/1", () => {
  it("encodePoll writes a file parsePoll reads back as the same poll", () => {
    const bytes = encodePoll(POLL);
    const p = parsePoll(bytes);
    expect(p).toEqual({ ok: true, poll: POLL, subject: keccak256(bytes) });
    expect(generationOfScope(POLL.count.scope)).toBe(16_613_195n);
  });

  it("the subject is the exact bytes: whitespace or key order makes another poll, read as the same content", () => {
    const a = encodePoll(POLL);
    const b = new TextEncoder().encode(JSON.stringify(POLL, null, 4));
    const pa = parsePoll(a);
    const pb = parsePoll(b);
    if (!pa.ok || !pb.ok) throw new Error("parse");
    expect(pb.poll).toEqual(pa.poll);
    expect(pb.subject).not.toBe(pa.subject);
  });

  it("refuses anything but a well-formed poll, naming why (INVALID, never a guess)", () => {
    const bad: [string, unknown][] = [
      ["format", { ...POLL, format: "efs-poll/2" }],
      ["unknown field", { ...POLL, extra: 1 }],
      ["unknown count field", { ...POLL, count: { ...POLL.count, note: "x" } }],
      ["counter on tags", { ...POLL, count: { ...POLL.count, kind: "tags" } }],
      ["no counter", { ...POLL, count: { ...POLL.count, counter: undefined } }],
      ["kind", { ...POLL, count: { ...POLL.count, kind: "other" } }],
      ["question", { ...POLL, question: "" }],
      ["one choice", { ...POLL, choices: POLL.choices.slice(0, 1) }],
      ["target", { ...POLL, choices: [{ label: "x", target: "0x12" }, POLL.choices[1]] }],
      ["repeated target", { ...POLL, choices: [POLL.choices[0], POLL.choices[0]] }],
      ["label", { ...POLL, choices: [{ label: "", target: rev("1") }, POLL.choices[1]] }],
      ["gate", { ...POLL, count: { ...POLL.count, gate: "0xnope" } }],
      ["scope", { ...POLL, count: { ...POLL.count, scope: "0x01" } }],
      ["chain", { ...POLL, count: { ...POLL.count, chainId: 0 } }],
    ];
    for (const [why, o] of bad) {
      const r = parsePoll(text(o));
      expect(r.ok, why).toBe(false);
    }
    expect(parsePoll(new TextEncoder().encode("{")).ok).toBe(false);
    expect(parsePoll(new Uint8Array([0xff, 0xfe])).ok).toBe(false); // not UTF-8
    // 257 choices: over the counter's 256
    const many = Array.from({ length: 257 }, (_, i) => ({
      label: `c${i}`,
      target: `0x${i.toString(16).padStart(64, "0")}`,
    }));
    expect(parsePoll(text({ ...POLL, choices: many })).ok).toBe(false);
  });

  it("a tags poll has no counter", () => {
    const tags = {
      ...POLL,
      count: { kind: "tags", chainId: 14853, gate: GATE, scope: POLL.count.scope },
    };
    const r = parsePoll(text(tags));
    expect(r.ok && r.poll.count.kind).toBe("tags");
  });

  it("pollIdOf is keccak256(abi.encode(POLL_DOMAIN, author, gate, scope, uint16 choices, subject))", () => {
    expect(POLL_DOMAIN).toBe(keccak256(toBytes("efs.integrations.GatedPoll.poll/1")));
    const subject = keccak256(encodePoll(POLL));
    const want = keccak256(
      encodeAbiParameters(
        [
          { type: "bytes32" },
          { type: "bytes32" },
          { type: "address" },
          { type: "bytes32" },
          { type: "uint16" },
          { type: "bytes32" },
        ],
        [POLL_DOMAIN, AUTHOR, GATE, POLL.count.scope, 3, subject],
      ),
    );
    expect(
      pollIdOf({ author: AUTHOR, gate: GATE, scope: POLL.count.scope, choices: 3, subject }),
    ).toBe(want);
    // every field moves the key: another author, gate, scope, choice count or byte gives another tally
    const base = { author: AUTHOR, gate: GATE, scope: POLL.count.scope, choices: 3, subject };
    const ids = new Set(
      [
        base,
        { ...base, author: rev("b") },
        { ...base, gate: COUNTER },
        { ...base, scope: scopeOfGeneration(1n) },
        { ...base, choices: 4 },
        { ...base, subject: keccak256(toHex("x")) },
      ].map(pollIdOf),
    );
    expect(ids.size).toBe(6);
  });
});

describe("efs-poll/1 files already valid keep their bytes and their key", () => {
  // Fixed files (test/vectors/efs-poll-1.json), valid before choices could be text only: a later SDK reading one must
  // give the same poll, write the same bytes back, and so recompute the same subject and pollId (the tally's key).
  const pinned = JSON.parse(
    readFileSync(join(import.meta.dirname, "vectors/efs-poll-1.json"), "utf8"),
  ) as { vectors: { name: string; file: string; author: Hex; subject: Hex; pollId: Hex }[] };
  it.each(pinned.vectors.map((v) => [v.name, v] as const))("%s", (_, v) => {
    const bytes = new TextEncoder().encode(v.file);
    const p = parsePoll(bytes);
    if (!p.ok) throw new Error(p.why);
    expect(p.subject).toBe(v.subject);
    expect(encodePoll(p.poll)).toEqual(bytes);
    const c = p.poll.count;
    expect(
      pollIdOf({
        author: v.author,
        gate: c.gate,
        scope: c.scope,
        choices: p.poll.choices.length,
        subject: p.subject,
      }),
    ).toBe(v.pollId);
  });
});
