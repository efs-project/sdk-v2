// SPDX-License-Identifier: MIT
// The poll file (efs-poll/1, agreed with the contracts dev 2026-12-08) and its on-chain key. The hard rule (PM): a
// reader recomputes the tally key from the file's own bytes plus its publisher, never trusting an id written anywhere,
// so nobody can point a poll at another tally. pollId = keccak256(abi.encode(POLL_DOMAIN, author, gate, scope,
// choices, subject)), subject = keccak256(the file's exact bytes).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { encodeAbiParameters, keccak256, toBytes, toHex } from "viem";
import { describe, expect, it } from "vitest";
import { EfsFault } from "../src/core/errors.ts";
import type { Hex } from "../src/core/hex.ts";
import {
  checkPollFile,
  encodePoll,
  generationOfScope,
  MAX_POLL_BYTES,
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

  it("refuses anything but a well-formed poll, naming why and the field (INVALID, never a guess)", () => {
    const bad: [string, unknown][] = [
      ["format", { ...POLL, format: "efs-poll/3" }],
      ["extra", { ...POLL, extra: 1 }],
      ["count.note", { ...POLL, count: { ...POLL.count, note: "x" } }],
      ["count.counter", { ...POLL, count: { ...POLL.count, kind: "tags" } }],
      ["count.counter", { ...POLL, count: { ...POLL.count, counter: undefined } }],
      ["count.kind", { ...POLL, count: { ...POLL.count, kind: "other" } }],
      ["question", { ...POLL, question: "" }],
      ["question", { ...POLL, question: 7 }],
      ["choices", { ...POLL, choices: POLL.choices.slice(0, 1) }],
      [
        "choices[0].target",
        { ...POLL, choices: [{ label: "x", target: "0x12" }, POLL.choices[1]] },
      ],
      ["choices[1].target", { ...POLL, choices: [POLL.choices[0], { label: "x", target: null }] }],
      [
        "choices[0].label",
        { ...POLL, choices: [{ label: "", target: rev("1") }, POLL.choices[1]] },
      ],
      ["choices[1].label", { ...POLL, choices: [POLL.choices[0], { target: rev("1") }] }],
      ["choices[1].note", { ...POLL, choices: [POLL.choices[0], { label: "x", note: 1 }] }],
      ["choices[2]", { ...POLL, choices: [POLL.choices[0], POLL.choices[1], "Dusk"] }],
      ["count", { ...POLL, count: null }],
      ["count.gate", { ...POLL, count: { ...POLL.count, gate: "0xnope" } }],
      ["count.scope", { ...POLL, count: { ...POLL.count, scope: "0x01" } }],
      ["count.chainId", { ...POLL, count: { ...POLL.count, chainId: 0 } }],
      ["", [POLL]],
    ];
    for (const [field, o] of bad) {
      const r = parsePoll(text(o));
      expect(r.ok, field).toBe(false);
      if (!r.ok) expect(r.field, `${field}: ${r.why}`).toBe(field);
      // the same check, on the value, before anything is encoded
      const c = checkPollFile(JSON.parse(JSON.stringify(o)));
      expect(c, field).toMatchObject({ ok: false, field });
      expect(c).not.toHaveProperty("subject");
    }
    expect(parsePoll(new TextEncoder().encode("{"))).toMatchObject({ ok: false, field: "" });
    expect(parsePoll(new Uint8Array([0xff, 0xfe]))).toMatchObject({ ok: false, field: "" }); // not UTF-8
    expect(parsePoll(new Uint8Array(MAX_POLL_BYTES + 1))).toMatchObject({ ok: false, field: "" });
    // 257 choices: over the counter's 256
    const many = Array.from({ length: 257 }, (_, i) => ({
      label: `c${i}`,
      target: `0x${i.toString(16).padStart(64, "0")}`,
    }));
    expect(parsePoll(text({ ...POLL, choices: many }))).toMatchObject({
      ok: false,
      field: "choices",
    });
  });

  it("checkPollFile: a well-formed poll is the poll (lower-cased ids), with no subject", () => {
    const upper = {
      ...POLL,
      choices: [{ label: "Dawn", target: rev("A") }, ...POLL.choices.slice(1)],
    };
    const c = checkPollFile(upper);
    expect(c).toEqual({
      ok: true,
      poll: { ...POLL, choices: [{ label: "Dawn", target: rev("a") }, ...POLL.choices.slice(1)] },
    });
  });

  it("encodePoll's MISUSE names the field in its details", () => {
    const tryEncode = (p: unknown) => {
      try {
        encodePoll(p as PollFile);
      } catch (e) {
        return e;
      }
      throw new Error("encoded");
    };
    const e = tryEncode({ ...POLL, choices: [POLL.choices[0], { label: "", target: rev("2") }] });
    expect(e).toBeInstanceOf(EfsFault);
    expect(e).toMatchObject({ code: "MISUSE", details: { field: "choices[1].label" } });
    expect(tryEncode({ ...POLL, count: { ...POLL.count, gate: "0x1" } })).toMatchObject({
      details: { field: "count.gate" },
    });
  });

  it("a lone surrogate can't be UTF-8: refused with its field by checkPollFile, encodePoll and parsePoll", () => {
    const cases: [string, unknown][] = [
      ["question", { ...POLL, question: "a\uD800b" }],
      ["question", { ...POLL, question: "trailing \uDBFF" }],
      ["choices[1].label", { ...POLL, choices: [POLL.choices[0], { label: "x\uDC00" }] }],
      [
        "choices[0].label",
        { ...POLL, choices: [{ label: "\uDC00\uD800", target: rev("1") }, POLL.choices[1]] },
      ],
    ];
    for (const [field, o] of cases) {
      expect(checkPollFile(o), field).toMatchObject({ ok: false, field });
      let thrown: unknown;
      try {
        encodePoll(o as PollFile);
      } catch (e) {
        thrown = e;
      }
      expect(thrown, field).toMatchObject({ code: "MISUSE", details: { field } });
      // JSON.stringify writes a lone surrogate as an ASCII escape: the file is UTF-8, its text is not
      const bytes = text(o);
      expect(new TextDecoder().decode(bytes)).not.toContain("�");
      expect(parsePoll(bytes), field).toMatchObject({ ok: false, field });
    }
  });

  it("a raw file holding the escape \\ud800 is refused, never read as U+FFFD; an escaped pair is text", () => {
    const raw = (q: string) =>
      new TextEncoder().encode(
        new TextDecoder().decode(encodePoll(POLL)).replace(POLL.question, q),
      );
    expect(parsePoll(raw("a\\ud800b"))).toMatchObject({ ok: false, field: "question" });
    expect(parsePoll(raw("\\udc00"))).toMatchObject({ ok: false, field: "question" });
    const pair = parsePoll(raw("smile \\ud83d\\ude00"));
    expect(pair.ok && pair.poll.question).toBe("smile \u{1F600}");
    expect(checkPollFile({ ...POLL, question: "😀" }).ok).toBe(true);
  });

  it("a question or a label is refused only when empty: a string of spaces is text", () => {
    const spaces = {
      ...POLL,
      question: "   ",
      choices: [{ label: " ", target: rev("1") }, { label: "\t\n" }],
    };
    const r = parsePoll(encodePoll(spaces as PollFile));
    expect(r.ok && r.poll.question).toBe("   ");
    expect(r.ok && r.poll.choices.map((c) => c.label)).toEqual([" ", "\t\n"]);
    expect(checkPollFile({ ...POLL, question: "" })).toMatchObject({
      ok: false,
      field: "question",
    });
  });

  it("no limit on a question or a label but the file's: a 10 KB label and a 20 KB question pass", () => {
    const long = {
      ...POLL,
      question: "é".repeat(10_000),
      choices: [{ label: "x".repeat(10_000) }, { label: "日".repeat(3_400) }],
    };
    const c = checkPollFile(long);
    expect(c.ok).toBe(true);
    const p = parsePoll(encodePoll(long));
    expect(p.ok && p.poll).toEqual(long);
  });

  it("the largest poll that encodes also parses: exactly MAX_POLL_BYTES in, one byte more refused by both", () => {
    // A poll whose compact encoding is `n` bytes: one label padded with ASCII.
    const sized = (n: number): PollFile => {
      const at = (label: string): PollFile => ({
        ...POLL,
        choices: [{ label }, ...POLL.choices.slice(1)],
      });
      const len = text(at("x")).length;
      return at("x".repeat(1 + n - len));
    };
    const max = sized(MAX_POLL_BYTES);
    const bytes = encodePoll(max);
    expect(bytes.length).toBe(MAX_POLL_BYTES);
    expect(checkPollFile(max).ok).toBe(true);
    expect(parsePoll(bytes)).toEqual({ ok: true, poll: max, subject: keccak256(bytes) });

    const over = sized(MAX_POLL_BYTES + 1);
    expect(text(over).length).toBe(MAX_POLL_BYTES + 1);
    expect(checkPollFile(over)).toMatchObject({ ok: false, field: "" });
    expect(() => encodePoll(over)).toThrow(EfsFault);
    expect(parsePoll(text(over))).toMatchObject({ ok: false, field: "" });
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

describe("text-only choices", () => {
  const YES_NO: PollFile = {
    ...POLL,
    question: "Ship it?",
    choices: [{ label: "Yes" }, { label: "No" }],
  };

  it("a choice with no target is a label only: encodePoll writes no target key, parsePoll reads it back", () => {
    const bytes = encodePoll(YES_NO);
    const json = JSON.parse(new TextDecoder().decode(bytes));
    expect(json.choices).toEqual([{ label: "Yes" }, { label: "No" }]);
    expect(new TextDecoder().decode(bytes)).toContain('"choices":[{"label":"Yes"},{"label":"No"}]');
    expect(parsePoll(bytes)).toEqual({ ok: true, poll: YES_NO, subject: keccak256(bytes) });
  });

  it("a mixed poll keeps each choice as written", () => {
    const mixed: PollFile = {
      ...POLL,
      choices: [{ label: "Dawn", target: rev("1") }, { label: "Keep the folder as it is" }],
    };
    const p = parsePoll(encodePoll(mixed));
    expect(p.ok && p.poll.choices).toEqual(mixed.choices);
    expect(p.ok && "target" in (p.poll.choices[1] as object)).toBe(false);
  });

  it("an explicit undefined target is no target (as JSON would write it)", () => {
    const c = checkPollFile({
      ...YES_NO,
      choices: [{ label: "Yes", target: undefined }, { label: "No" }],
    });
    expect(c.ok && c.poll.choices).toEqual([{ label: "Yes" }, { label: "No" }]);
  });

  it("two choices may share a label, or a target: a vote counts a choice's number", () => {
    const twice = { ...POLL, choices: [{ label: "Yes" }, { label: "Yes" }] };
    expect(checkPollFile(twice).ok).toBe(true);
    const same = { ...POLL, choices: [POLL.choices[0], { label: "Dawn again", target: rev("1") }] };
    expect(checkPollFile(same).ok).toBe(true);
    expect(parsePoll(text(same)).ok).toBe(true);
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
