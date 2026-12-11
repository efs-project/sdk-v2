// SPDX-License-Identifier: MIT
// inFlightTwin: which earlier attempt holds back another plan of the same publication. Open attempts hold it (on its
// way: SUBMISSION_POSSIBLE or SUBMITTED; COMMITTED and not yet final). Settled ones (final, NOT_SENT, proven not
// committed) and an unsent PLANNED record don't. Only the same actions and bodies, from the same account, under
// another plan id count, and the twin names its save when the journal has one.
import { keccak256, toHex } from "viem";
import { describe, expect, it } from "vitest";
import { ACTION } from "../src/actions/index.ts";
import {
  type AttemptRecord,
  type AttemptStage,
  lockKey,
  memoryJournal,
  type SequenceRecord,
} from "../src/actions/journal.ts";
import { inFlightTwin, twinReason } from "../src/actions/send.ts";
import type { Plan } from "../src/actions/types.ts";
import type { Hex } from "../src/core/hex.ts";
import { textRecordAction } from "../src/tags/topics.ts";

const T = {
  word: `0x${"11".repeat(32)}`,
  path: `0x${"22".repeat(32)}`,
  text: `0x${"33".repeat(32)}`,
} as never;
const account = `0x${"cc".repeat(20)}` as Hex;
const ZERO = `0x${"00".repeat(32)}` as Hex;
const planOf = (id: string, text: string, who: Hex = account): Plan => {
  const { action, body } = textRecordAction(T, text);
  return {
    chainId: 31337,
    realmId: `0x${"aa".repeat(32)}`,
    ledger: `0x${"bb".repeat(20)}`,
    account: who,
    id: `0x${id.repeat(64)}`,
    actions: [action],
    bodies: [body],
  } as unknown as Plan;
};
const attempt = (plan: Plan, stage: AttemptStage, final?: boolean): AttemptRecord => ({
  schema: "efs-sdk-attempt/1",
  planId: plan.id,
  plan,
  stage,
  history: [],
  ...(final !== undefined ? { final } : {}),
});

describe("inFlightTwin", () => {
  const first = planOf("1", "the same publication");
  const again = planOf("2", "the same publication");
  const cases: [AttemptStage, boolean | undefined, boolean][] = [
    ["PLANNED", undefined, false],
    ["SUBMISSION_POSSIBLE", undefined, true],
    ["SUBMITTED", undefined, true],
    ["COMMITTED", false, true],
    ["COMMITTED", true, false],
    ["NOT_SENT", undefined, false],
    ["NOT_COMMITTED_PROVEN", undefined, false],
  ];
  for (const [stage, final, holds] of cases)
    it(`${stage}${final === undefined ? "" : final ? " (final)" : " (not final)"} ${holds ? "holds the repeat back" : "lets it go"}`, async () => {
      const j = memoryJournal();
      await j.put(attempt(first, stage, final));
      const twin = await inFlightTwin(j, lockKey(again), again);
      expect(twin?.record.planId).toBe(holds ? first.id : undefined);
    });

  it("only the same publication from the same account under another plan id: never itself, another text or account", async () => {
    const j = memoryJournal();
    await j.put(attempt(first, "SUBMITTED"));
    expect(await inFlightTwin(j, lockKey(first), first)).toBeUndefined();
    const other = planOf("3", "another publication");
    expect(await inFlightTwin(j, lockKey(other), other)).toBeUndefined();
    const elsewhere = planOf("4", "the same publication", `0x${"dd".repeat(20)}` as Hex);
    expect(await inFlightTwin(j, lockKey(elsewhere), elsewhere)).toBeUndefined();
  });

  it("names the twin's save when the journal holds it", async () => {
    const j = memoryJournal();
    await j.put(attempt(first, "SUBMITTED"));
    const seq = {
      schema: "efs-sdk-sequence/1",
      sequenceId: `0x${"5".repeat(64)}`,
      lock: lockKey(first),
      state: "IN_FLIGHT",
      parts: [{ actions: first.actions, bodies: first.bodies, effects: [], planId: first.id }],
      history: [],
    } as unknown as SequenceRecord;
    await j.putSequence(seq);
    expect(await inFlightTwin(j, lockKey(again), again)).toMatchObject({
      record: { planId: first.id },
      sequenceId: seq.sequenceId,
    });
  });
});

// A content part (every action a PUBLISH of files-bytes/1 or files-span/1 for this deployment) repeats harmlessly once
// its twin is COMMITTED: the ledger nonce is spent, and the repeat only adds an occurrence, an admission row and
// postings (bytes, id and every file read unchanged). While the twin may still go out (SUBMISSION_POSSIBLE,
// SUBMITTED) it shares the ledger nonce, so it is held as before. Every other part keeps the old rule.
describe("inFlightTwin: content parts", () => {
  const BYTES = `0x${"b1".repeat(32)}` as Hex;
  const SPAN = `0x${"b2".repeat(32)}` as Hex;
  const content = { bytes: BYTES, span: SPAN };
  const publishOf = (typeId: Hex, payload: string) => {
    const body = toHex(new TextEncoder().encode(payload));
    return {
      action: {
        kind: ACTION.PUBLISH,
        typeId,
        bodyHashOrRecordId: keccak256(body),
        purpose: ZERO,
        subject: ZERO,
        role: ZERO,
        target: ZERO,
        expectedRevision: 0n,
        saltOrStrength: ZERO,
      },
      body,
    };
  };
  const bind = {
    kind: ACTION.BIND,
    typeId: ZERO,
    bodyHashOrRecordId: ZERO,
    purpose: `0x${"a1".repeat(32)}` as Hex,
    subject: `0x${"a2".repeat(32)}` as Hex,
    role: ZERO,
    target: `0x${"a3".repeat(32)}` as Hex,
    expectedRevision: 0n,
    saltOrStrength: ZERO,
  };
  const partOf = (id: string, items: { action: object; body: Hex }[]): Plan =>
    ({
      chainId: 31337,
      realmId: `0x${"aa".repeat(32)}`,
      ledger: `0x${"bb".repeat(20)}`,
      account,
      id: `0x${id.repeat(64)}`,
      actions: items.map((x) => x.action),
      bodies: items.map((x) => x.body),
    }) as unknown as Plan;
  const chunks = [publishOf(BYTES, "chunk one"), publishOf(BYTES, "chunk two")];
  const span = [publishOf(SPAN, "a span")];
  const held = async (items: { action: object; body: Hex }[], stage: AttemptStage) => {
    const j = memoryJournal();
    const first = partOf("1", items);
    await j.put(attempt(first, stage, stage === "COMMITTED" ? false : undefined));
    const again = partOf("2", items);
    return (await inFlightTwin(j, lockKey(again), again, content))?.record.planId;
  };

  it("a content-only part with a COMMITTED (not final) twin is sent", async () => {
    expect(await held(chunks, "COMMITTED")).toBeUndefined();
  });
  for (const stage of ["SUBMISSION_POSSIBLE", "SUBMITTED"] as const)
    it(`a content-only part with a ${stage} twin is held (the two share the ledger nonce)`, async () => {
      expect(await held(chunks, stage)).toBe(`0x${"1".repeat(64)}`);
    });
  it("with one twin COMMITTED and another SUBMITTED, the SUBMITTED one holds it and is the one named", async () => {
    const j = memoryJournal();
    const committed = partOf("1", chunks);
    const onItsWay = partOf("3", chunks);
    await j.put(attempt(committed, "COMMITTED", false));
    await j.put(attempt(onItsWay, "SUBMITTED"));
    const again = partOf("2", chunks);
    const twin = await inFlightTwin(j, lockKey(again), again, content);
    expect(twin?.record.planId).toBe(onItsWay.id);
    expect(twinReason(twin as never).twin).toMatchObject({
      planId: onItsWay.id,
      stage: "SUBMITTED",
    });
  });
  it("a span-only part, and spans with chunks, are content too", async () => {
    expect(await held(span, "COMMITTED")).toBeUndefined();
    expect(await held([...chunks, ...span], "COMMITTED")).toBeUndefined();
    expect(await held(span, "SUBMITTED")).toBe(`0x${"1".repeat(64)}`);
  });
  it("content with a BIND is held while its twin is COMMITTED and not final", async () => {
    expect(await held([...chunks, { action: bind, body: "0x" }], "COMMITTED")).toBe(
      `0x${"1".repeat(64)}`,
    );
  });
  it("a text/1-only part is held while its twin is COMMITTED and not final", async () => {
    const { action, body } = textRecordAction(T, "a text, not content");
    expect(await held([{ action, body }], "COMMITTED")).toBe(`0x${"1".repeat(64)}`);
  });
  it("a PUBLISH of another Type (not this deployment's bytes or span) is held", async () => {
    const other = [publishOf(`0x${"b3".repeat(32)}` as Hex, "chunk one")];
    expect(await held(other, "COMMITTED")).toBe(`0x${"1".repeat(64)}`);
  });
  it("without the deployment's content Types, every part keeps the old rule", async () => {
    const j = memoryJournal();
    await j.put(attempt(partOf("1", chunks), "COMMITTED", false));
    const again = partOf("2", chunks);
    expect((await inFlightTwin(j, lockKey(again), again))?.record.planId).toBe(
      `0x${"1".repeat(64)}`,
    );
  });
});

// A held part says whether it is the SAME SAVE as its twin (the two saves publish the same thing: every part's
// actions and bodies, in order, are identical) or only SHARES THIS PART with it (another save of some of the same
// bytes). A save is its journal record's parts; a plan sent outside a save is its own one-part save.
describe("inFlightTwin: same save or shared part", () => {
  const sequence = (id: string, parts: { plan: Plan; sent?: boolean }[]): SequenceRecord =>
    ({
      schema: "efs-sdk-sequence/1",
      sequenceId: `0x${id.repeat(64)}`,
      lock: lockKey(parts[0]?.plan as Plan),
      state: "IN_FLIGHT",
      parts: parts.map(({ plan, sent }) => ({
        actions: plan.actions,
        bodies: plan.bodies,
        effects: [],
        ...(sent ? { planId: plan.id } : {}),
      })),
      history: [],
    }) as unknown as SequenceRecord;
  const one = planOf("1", "part one");
  const oneAgain = planOf("2", "part one");
  const two = planOf("3", "part two");
  const other = planOf("4", "another part two");

  it("a true repeat of a whole save is same-save", async () => {
    const j = memoryJournal();
    await j.put(attempt(one, "SUBMITTED"));
    await j.putSequence(sequence("5", [{ plan: one, sent: true }, { plan: two }]));
    await j.putSequence(sequence("6", [{ plan: oneAgain, sent: true }, { plan: two }]));
    const twin = await inFlightTwin(j, lockKey(oneAgain), oneAgain);
    expect(twinReason(twin as never).twin).toEqual({
      planId: one.id,
      stage: "SUBMITTED",
      sequenceId: `0x${"5".repeat(64)}`,
      relation: "same-save",
    });
  });
  it("another save that shares only this part is shared-part", async () => {
    const j = memoryJournal();
    await j.put(attempt(one, "SUBMITTED"));
    await j.putSequence(sequence("5", [{ plan: one, sent: true }, { plan: two }]));
    await j.putSequence(sequence("6", [{ plan: oneAgain, sent: true }, { plan: other }]));
    const twin = await inFlightTwin(j, lockKey(oneAgain), oneAgain);
    expect(twinReason(twin as never).twin).toMatchObject({
      planId: one.id,
      sequenceId: `0x${"5".repeat(64)}`,
      relation: "shared-part",
    });
  });
  it("the same parts cut at other boundaries are still the same save", async () => {
    // One save of [A+B] against one of [A, B]: the same publications in the same order.
    const j = memoryJournal();
    const ab = {
      ...one,
      actions: [...one.actions, ...two.actions],
      bodies: [...one.bodies, ...two.bodies],
    };
    const abAgain = { ...ab, id: oneAgain.id } as Plan;
    await j.put(attempt(ab as Plan, "SUBMITTED"));
    await j.putSequence(sequence("5", [{ plan: ab as Plan, sent: true }]));
    await j.putSequence(sequence("6", [{ plan: abAgain, sent: true }]));
    const twin = await inFlightTwin(j, lockKey(abAgain), abAgain);
    expect(twinReason(twin as never).twin?.relation).toBe("same-save");
  });
  it("plans sent outside a save: an identical plan is same-save; a twin inside a bigger save is shared-part", async () => {
    const j = memoryJournal();
    await j.put(attempt(one, "SUBMITTED"));
    const alone = await inFlightTwin(j, lockKey(oneAgain), oneAgain);
    expect(twinReason(alone as never).twin).toEqual({
      planId: one.id,
      stage: "SUBMITTED",
      relation: "same-save",
    });
    await j.putSequence(sequence("5", [{ plan: one, sent: true }, { plan: two }]));
    const inside = await inFlightTwin(j, lockKey(oneAgain), oneAgain);
    expect(twinReason(inside as never).twin?.relation).toBe("shared-part");
  });
});
