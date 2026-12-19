// SPDX-License-Identifier: MIT
// A setting decided by a poll (PM working ruling 2026-12-12), on the fixture chain: an author's pointer D(K)
// (decidedByKey) on a place, read with K per author at one block by effectiveProperty; masks on K and on D; the
// author order between a plain value and a pointer; the everyone token's pointer ignored; a literal that takes the
// pointer back in the same save; and pointers that do not decide (a file, an efs-poll/1 question, no poll reader).
// The efs-poll/2 cases (a poll that decides, another subject or key, an edited poll, ties, no votes, theme inherited,
// a count chain that is down) are in the second half. Accounts 961 to 963 of anvil's public mnemonic sign; voters are
// impersonated addresses. GatedPoll and its test gate sit at their CREATE2 addresses, as in biomapper-vote.test.ts.
import { readFileSync } from "node:fs";
import { keccak256, pad, toHex } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { ACTION, createWriter, memoryJournal } from "../../src/actions/index.ts";
import { createEfs, EVERYONE } from "../../src/client.ts";
import { EfsFault } from "../../src/core/errors.ts";
import type { Address, PrincipalId, RecordId } from "../../src/core/hex.ts";
import { type FileRef, openFile } from "../../src/files/bytes.ts";
import { planEditFile } from "../../src/files/edit.ts";
import { planCreateFile } from "../../src/files/entries.ts";
import type { ParentRef } from "../../src/files/folders.ts";
import {
  createPollReader,
  encodePoll,
  type PollEffect,
  type PollFile,
  type PollFile2,
  type PollValue,
  planDecidedBy,
} from "../../src/integrations/biomapper/index.ts";
import { effectiveProperty, nameToShow } from "../../src/tags/decided.ts";
import {
  decidedByKey,
  FRONTPAGE_KEY,
  resolvePropertyKey,
  THEME_KEY,
  VIEW_KEY,
} from "../../src/tags/keyform.ts";
import { propertyOf } from "../../src/tags/properties.ts";
import {
  planLabel,
  planProperty,
  planReleaseDecidedBy,
  planSetting,
} from "../../src/tags/statements.ts";
import { pathId, topicTypesOf } from "../../src/tags/topics.ts";
import { planner } from "../planner-writer.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8")) as Record<string, unknown>;
const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
const T = topicTypesOf(efs.deployment);
const json = (name: string) =>
  JSON.parse(readFileSync(new URL(`./biomapper/${name}`, import.meta.url), "utf8"));
const art = json("poll-artifacts.json");
const COUNTER = art.contracts.GatedPoll.address.toLowerCase() as Address;
const TEST_GATE = art.contracts.TestGate.address.toLowerCase() as Address;
const MNEMONIC = "test test test test test test test test test test test junk"; // anvil's public dev mnemonic
const acct = (i: number) => mnemonicToAccount(MNEMONIC, { addressIndex: i });
const amy = acct(961);
const ben = acct(962);
const cat = acct(963);
const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 36 ** 4).toString(36)}`;
const ROOT = `decided-${RUN}`;
const PLACE = [ROOT, `porch-${RUN}`];
const misuse = (e: unknown) => e instanceof EfsFault && e.code === "MISUSE";

async function rpc(method: string, params: unknown[] = []): Promise<unknown> {
  const res = await fetch(fixture.rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const j = (await res.json()) as { result?: unknown; error?: { message: string } };
  if (j.error) throw new Error(`${method}: ${j.error.message}`);
  return j.result;
}

type Writer = Awaited<ReturnType<typeof createWriter>>;
const journal = memoryJournal();
async function writerOf(a: ReturnType<typeof acct>): Promise<Writer> {
  await rpc("anvil_setBalance", [a.address, "0x56bc75e2d63100000"]);
  return createWriter(efs, {
    authorizer: { kind: "local", profile: "direct", account: a },
    journal,
  });
}
type Plannable = { status: string; parts?: unknown };
async function send<P extends Plannable>(w: Writer, planned: P | Promise<P>): Promise<P> {
  const p = await planned;
  if (p.status !== "PLANNED")
    throw new Error(
      `not planned: ${JSON.stringify(p, (_k, v) => (typeof v === "bigint" ? `${v}` : v))}`,
    );
  expect((await w.runSequence(p.parts as never)).state).toBe("COMPLETE");
  return p;
}
async function published(w: Writer, name: string, content: Uint8Array) {
  const made = await planCreateFile(efs, w, {
    folder: { kind: "home", address: w.account as Address } as ParentRef,
    name: `${RUN}-${name}`,
    content,
    lens: { principals: [w.principal] },
  });
  if (made.status !== "PLANNED") throw new Error(made.status);
  if ((await w.runSequence(made.parts)).state !== "COMPLETE") throw new Error("save");
  const file = made.review.file as FileRef;
  const o = await openFile(efs, file, { lens: { principals: [w.principal] } });
  if (o.status !== "PRESENT") throw new Error(o.status);
  return { file, revision: o.file.revision as RecordId };
}

let wa: Writer;
let wb: Writer;
let wc: Writer;
let A: PrincipalId;
let B: PrincipalId;
let C: PrincipalId;
let plainFile: { file: FileRef; revision: RecordId };
let question: { file: FileRef; revision: RecordId };
const lens = (...ps: (PrincipalId | typeof EVERYONE)[]) => ({ lens: { principals: ps } });
const polls = createPollReader({ allowTest: true });
const D = decidedByKey(FRONTPAGE_KEY);
/** A key unique to a test, so tests on the shared place never meet. */
const keyOf = (name: string) => `${name.toLowerCase()}-${RUN}`;

beforeAll(async () => {
  await rpc("anvil_setCode", [COUNTER, art.contracts.GatedPoll.runtime]);
  await rpc("anvil_setCode", [TEST_GATE, art.contracts.TestGate.runtime]);
  wa = await writerOf(amy);
  wb = await writerOf(ben);
  wc = await writerOf(cat);
  A = wa.principal;
  B = wb.principal;
  C = wc.principal;
  // the place, registered by a first plain value
  await send(
    wa,
    planProperty(efs, wa, {
      subject: PLACE,
      key: keyOf("seed"),
      value: { kind: "text", text: "seed" },
    }),
  );
  plainFile = await published(wa, "page.txt", new TextEncoder().encode("a front page"));
  const q: PollFile = {
    format: "efs-poll/1",
    question: "Which front page?",
    choices: [{ label: "This" }, { label: "That" }],
    count: {
      kind: "counter",
      chainId: efs.deployment.chainId,
      counter: COUNTER,
      gate: TEST_GATE,
      scope: keccak256(toHex(`decided-q-${RUN}`)),
    },
  };
  question = await published(wa, "question.json", encodePoll(q));
}, 180_000);

/** Bind an author's pointer D(key) directly (no poll check): what a careless or hostile writer could state. */
const rawPointer = (
  w: Writer,
  key: string,
  target: { kind: "revision"; recordId: RecordId } | FileRef,
) =>
  send(
    w,
    planProperty(efs, w, {
      subject: PLACE,
      key: { bytes: decidedByKey(key).bytes },
      value: target,
    }),
  );
const read = (key: string, ...ps: (PrincipalId | typeof EVERYONE)[]) =>
  effectiveProperty(efs, PLACE, key, { ...lens(...ps), polls });

describe("effectiveProperty: K and D per author", () => {
  it("nobody said anything: unset, at a basis; a plain value reads as that author's value", async () => {
    const k = keyOf("plain");
    expect(await read(k, A, B)).toMatchObject({ status: "unset", subject: pathId(T, PLACE) });
    await send(
      wb,
      planProperty(efs, wb, { subject: PLACE, key: k, value: { kind: "text", text: "Ben's" } }),
    );
    expect(await read(k, A, B)).toMatchObject({
      status: "value",
      value: { kind: "text", text: "Ben's" },
      author: B,
      place: { id: pathId(T, PLACE), up: 0 },
    });
  });

  it("a mask on K is none, and the later author's value is never reached", async () => {
    const k = keyOf("masked");
    await send(
      wb,
      planProperty(efs, wb, { subject: PLACE, key: k, value: { kind: "text", text: "Ben's" } }),
    );
    await send(
      wa,
      planSetting(efs, wa, { place: { kind: "path", words: PLACE }, key: k, block: true }),
    );
    expect(await read(k, A, B)).toMatchObject({ status: "none", author: A });
    // a mask on K stops the same author's pointer too
    await rawPointer(wa, k, { kind: "revision", recordId: question.revision });
    expect(await read(k, A, B)).toMatchObject({ status: "none", author: A });
  });

  it("a masked D is that author's plain K, else none; the next author is not asked", async () => {
    const k = keyOf("maskedD");
    await send(
      wb,
      planProperty(efs, wb, { subject: PLACE, key: k, value: { kind: "text", text: "Ben's" } }),
    );
    const dText = new TextDecoder().decode(
      Uint8Array.from(Buffer.from(decidedByKey(k).bytes.slice(2), "hex")),
    );
    await send(
      wa,
      planSetting(efs, wa, { place: { kind: "path", words: PLACE }, key: dText, block: true }),
    );
    expect(await read(k, A, B)).toMatchObject({ status: "none", author: A });
    await send(
      wa,
      planProperty(efs, wa, { subject: PLACE, key: k, value: { kind: "text", text: "Amy's" } }),
    );
    expect(await read(k, A, B)).toMatchObject({
      status: "value",
      author: A,
      value: { text: "Amy's" },
    });
  });

  it("an earlier author's plain value beats a later author's pointer", async () => {
    const k = keyOf("plainFirst");
    await rawPointer(wb, k, { kind: "revision", recordId: question.revision });
    expect(await read(k, B)).toMatchObject({ status: "unknown", stage: "poll", author: B });
    await send(
      wa,
      planProperty(efs, wa, { subject: PLACE, key: k, value: { kind: "text", text: "Amy's" } }),
    );
    expect(await read(k, A, B)).toMatchObject({ status: "value", author: A });
    // and the pointer, first in the Lens, decides (here: by name, it is no poll that decides anything)
    expect(await read(k, B, A)).toMatchObject({ status: "unknown", author: B });
  });

  it("the everyone token's pointer is ignored: an unlisted author never decides, by value or by pointer", async () => {
    const k = keyOf("everyone");
    await rawPointer(wc, k, { kind: "revision", recordId: question.revision });
    expect(await read(k, A, EVERYONE)).toMatchObject({ status: "unset" });
    expect(await read(k, EVERYONE)).toMatchObject({
      status: "unset",
      reason: { code: "NO_LISTED_AUTHORS" },
      evidence: { requests: 0 },
    });
    // C's pointer counts once C is listed
    expect(await read(k, A, C, EVERYONE)).toMatchObject({ status: "unknown", author: C });
  });
});

describe("a pointer that does not decide: refused by name, never absent, never the plain value", () => {
  it("a pointer to a file, not a revision record", async () => {
    const k = keyOf("toFile");
    await send(
      wa,
      planProperty(efs, wa, { subject: PLACE, key: k, value: { kind: "text", text: "plain" } }),
    );
    await rawPointer(wa, k, plainFile.file);
    expect(await read(k, A)).toMatchObject({
      status: "unknown",
      stage: "poll",
      reason: { code: "POLL_DOES_NOT_DECIDE_THIS" },
      author: A,
    });
  });

  it("a pointer to a revision that is no poll, and to an efs-poll/1 question", async () => {
    const k = keyOf("toQuestion");
    await rawPointer(wa, k, { kind: "revision", recordId: plainFile.revision });
    expect(await read(k, A)).toMatchObject({ status: "unknown", stage: "poll", author: A });
    await rawPointer(wa, k, { kind: "revision", recordId: question.revision });
    expect(await read(k, A)).toMatchObject({
      status: "unknown",
      stage: "poll",
      reason: { code: "POLL_DOES_NOT_DECIDE_THIS" },
      poll: { kind: "revision", recordId: question.revision },
    });
  });

  it("with no poll reader, a pointer is unknown", async () => {
    const k = keyOf("noReader");
    await rawPointer(wa, k, { kind: "revision", recordId: question.revision });
    expect(await effectiveProperty(efs, PLACE, k, lens(A))).toMatchObject({
      status: "unknown",
      stage: "poll",
      reason: {
        code: "UNSUPPORTED_PROFILE",
        detail: "no poll reader was given (createPollReader)",
      },
    });
  });

  it("the four settings keys are MISUSE: efs/view chooses data, config is read from authorities", async () => {
    for (const k of [VIEW_KEY, "efs/lenslist", "efs/community", "efs/osmaintainer"]) {
      await expect(read(k, A)).rejects.toSatisfy(misuse);
      await expect(
        planDecidedBy(efs, wa, {
          subject: PLACE,
          key: k,
          poll: { kind: "revision", recordId: question.revision },
        }),
      ).rejects.toSatisfy(misuse);
      await expect(planReleaseDecidedBy(efs, wa, { subject: PLACE, key: k })).rejects.toSatisfy(
        misuse,
      );
    }
  });

  it("planDecidedBy refuses an efs-poll/1 question by name, and plans nothing", async () => {
    const r = await planDecidedBy(efs, wa, {
      subject: PLACE,
      key: keyOf("planQ"),
      poll: { kind: "revision", recordId: question.revision },
    });
    expect(r).toMatchObject({ status: "REFUSED", code: "POLL_DOES_NOT_DECIDE_THIS" });
  });
});

describe("a literal takes the writer's pointer back in the same save", () => {
  it.each(["planProperty", "planSetting", "planLabel"])(
    "%s refuses a pointer bound after review",
    async (planner) => {
      const key = planner === "planLabel" ? "label:en" : keyOf(planner);
      const p =
        planner === "planLabel"
          ? await planLabel(efs, wa, { topic: PLACE, lang: "en", text: "Label" })
          : planner === "planSetting"
            ? await planSetting(efs, wa, {
                place: { kind: "path", words: PLACE },
                key,
                value: plainFile.file,
              })
            : await planProperty(efs, wa, { subject: PLACE, key, value: plainFile.file });
      if (p.status !== "PLANNED") throw new Error(p.status);
      await rawPointer(wa, key, { kind: "revision", recordId: question.revision });
      expect(await wa.runSequence(p.parts)).toMatchObject({
        reason: { code: "STALE", revert: { error: "E_READSET_STALE" } },
      });
    },
  );

  it("planProperty: one publication, the release beside the value; the read is the value", async () => {
    const k = keyOf("literal");
    await rawPointer(wb, k, { kind: "revision", recordId: question.revision });
    const p = await planProperty(efs, wb, {
      subject: PLACE,
      key: k,
      value: { kind: "text", text: "Ben's" },
    });
    if (p.status !== "PLANNED") throw new Error(p.status);
    expect(p.review.releasesPointer).toEqual({
      keyId: decidedByKey(k).id,
      target: question.revision,
      poll: { kind: "revision", recordId: question.revision },
    });
    const last = p.parts.at(-1) as (typeof p.parts)[number];
    // the pointer's release and the value in one publication
    expect(last.actions.length).toBeGreaterThanOrEqual(2);
    expect(last.effects[0]?.args["releases"]).toBe(decidedByKey(k).id);
    expect(last.effects[0]?.text).toContain(`stops following the poll ${question.revision}`);
    await send(wb, p);
    expect(await read(k, B)).toMatchObject({
      status: "value",
      author: B,
      value: { text: "Ben's" },
    });
    expect(await propertyOf(efs, PLACE, { bytes: decidedByKey(k).bytes }, lens(B))).toMatchObject({
      status: "ABSENT_PROVEN",
    });
    // nothing to release now: the same literal is UNCHANGED again
    expect(
      await planProperty(efs, wb, {
        subject: PLACE,
        key: k,
        value: { kind: "text", text: "Ben's" },
      }),
    ).toMatchObject({ status: "REFUSED", code: "UNCHANGED" });
  });

  it("the same value as before, with a pointer bound: the save is the release alone", async () => {
    const k = keyOf("sameValue");
    await send(
      wb,
      planProperty(efs, wb, { subject: PLACE, key: k, value: { kind: "text", text: "Same" } }),
    );
    await rawPointer(wb, k, { kind: "revision", recordId: question.revision });
    const p = await planProperty(efs, wb, {
      subject: PLACE,
      key: k,
      value: { kind: "text", text: "Same" },
    });
    if (p.status !== "PLANNED") throw new Error(p.status);
    expect(p.parts).toHaveLength(1);
    expect(p.parts[0]?.actions).toHaveLength(1);
    expect(p.parts[0]?.effects[0]?.text).toContain(`stops following the poll ${question.revision}`);
    expect(p.review.releasesPointer?.keyId).toBe(decidedByKey(k).id);
    await send(wb, p);
    expect(await read(k, B)).toMatchObject({ status: "value", value: { text: "Same" } });
  });

  it("a release-only save refuses if the unchanged literal was removed after review", async () => {
    const key = keyOf("changedLiteral");
    const input = { subject: PLACE, key, value: plainFile.file };
    await send(wb, planProperty(efs, wb, input));
    await rawPointer(wb, key, { kind: "revision", recordId: question.revision });
    const p = await planProperty(efs, wb, input);
    if (p.status !== "PLANNED") throw new Error(p.status);
    await send(wb, planProperty(efs, wb, { subject: PLACE, key, remove: true }));
    expect(await wb.runSequence(p.parts)).toMatchObject({
      reason: { code: "STALE", revert: { error: "E_READSET_STALE" } },
    });
  });

  it("a bad file pointer can be released but is not presented as a poll revision", async () => {
    const key = keyOf("wrongTarget");
    await rawPointer(wb, key, plainFile.file);
    const p = await planProperty(efs, wb, { subject: PLACE, key, value: plainFile.file });
    if (p.status !== "PLANNED") throw new Error(p.status);
    expect(p.review.releasesPointer?.poll).toBeUndefined();
    expect(p.parts.at(-1)?.effects[0]?.text).toContain(
      `releases the pointer to ${plainFile.file.subject}`,
    );
  });

  it("planSetting does the same for any non-settings key; planReleaseDecidedBy releases alone", async () => {
    const k = keyOf("setting");
    await rawPointer(wb, k, { kind: "revision", recordId: question.revision });
    const s = await planSetting(efs, wb, {
      place: { kind: "path", words: PLACE },
      key: k,
      value: plainFile.file,
    });
    if (s.status !== "PLANNED") throw new Error(s.status);
    expect(s.review.releasesPointer?.keyId).toBe(decidedByKey(k).id);
    expect(s.review.releasesPointer?.poll).toEqual({
      kind: "revision",
      recordId: question.revision,
    });
    expect(s.parts.at(-1)?.effects[0]?.text).toContain(
      `stops following the poll ${question.revision}`,
    );
    await send(wb, s);
    expect(await read(k, B)).toMatchObject({ status: "value", value: { kind: "file" } });
    // release alone
    await rawPointer(wb, k, { kind: "revision", recordId: question.revision });
    expect(await read(k, B)).toMatchObject({ status: "unknown" });
    await send(wb, planReleaseDecidedBy(efs, wb, { subject: PLACE, key: k }));
    expect(await read(k, B)).toMatchObject({ status: "value", value: { kind: "file" } });
    expect(await planReleaseDecidedBy(efs, wb, { subject: PLACE, key: k })).toMatchObject({
      status: "REFUSED",
      code: "NOT_STATED",
    });
  });

  it("D itself is frontpage's pointer key, spelled from frontpage's role id", () => {
    expect(D.lane).toBe("bytes");
  });
});

function ballot(key: string, effect: Partial<PollEffect> = {}): PollFile2 {
  return {
    format: "efs-poll/2",
    question: "Which page?",
    choices: [
      { label: "First", value: { kind: "revision", id: plainFile.revision } },
      { label: "Second", value: { kind: "revision", id: question.revision } },
    ],
    count: {
      kind: "counter",
      chainId: efs.deployment.chainId,
      counter: COUNTER,
      gate: TEST_GATE,
      scope: keccak256(toHex(RUN)),
    },
    effect: {
      realm: efs.deployment.realmId,
      subject: { kind: "topic", id: pathId(T, PLACE) },
      key: resolvePropertyKey(key).id,
      rule: { name: "most-votes", version: 1 },
      scope: "here",
      valueKind: "record",
      round: keccak256(toHex(key)),
      ...effect,
    },
  };
}

const edition = async (name: string, p: PollFile2) => ({
  kind: "revision" as const,
  recordId: (await published(wa, name, encodePoll(p, T))).revision,
});

describe("efs-poll/2: read and adopt the same exact revision", () => {
  it("uses one position for typed adoption, canonical lookup and typed release", async () => {
    const subject = [ROOT, "\u200b a", "a \u200b b"];
    const canonical = [ROOT, "a", "a_b"];
    const key = "\u200b a:a \u200b b";
    const id = pathId(T, canonical);
    const poll = await edition("ignored", ballot("a:a_b", { subject: { kind: "topic", id } }));
    await send(wb, planDecidedBy(efs, wb, { subject, key, poll }));
    const options = { ...lens(B), polls };
    expect(await effectiveProperty(efs, canonical, "a:a_b", options)).toMatchObject({
      status: "poll",
      poll,
    });
    const bytes = new TextEncoder().encode(key);
    expect(await effectiveProperty(efs, canonical, { bytes }, options)).toMatchObject({
      status: "unset",
    });
    await send(wb, planReleaseDecidedBy(efs, wb, { subject, key }));
    expect(await effectiveProperty(efs, canonical, "a:a_b", options)).toMatchObject({
      status: "unset",
    });
  });
  it("keeps the checked position and author when a form is reused during adoption", async () => {
    const key = keyOf("stable");
    const poll = await edition("stable", ballot(key));
    const bytes = new TextEncoder().encode(key);
    const author = planner<{ principal: PrincipalId; guard: "always" | "never" }>({
      principal: B,
      guard: "always",
    });
    const input = { subject: [...PLACE], key: { bytes }, poll: { ...poll } };
    const pending = planDecidedBy(efs, author, input);
    input.subject[1] = "other";
    bytes[0] = 116;
    input.poll.recordId = question.revision;
    author.principal = C;
    author.guard = "never";
    const p = await pending;
    if (p.status !== "PLANNED") throw new Error(p.status);
    const subject = pathId(T, PLACE);
    const role = decidedByKey(key).id;
    expect(p.review).toMatchObject({
      author: B,
      subject: { id: subject },
      keyId: role,
      target: poll.recordId,
    });
    expect(
      p.parts.flatMap((part) => part.actions).filter((a) => a.kind === ACTION.BIND),
    ).toMatchObject([{ subject, role, target: poll.recordId }]);
    expect(p.parts.at(-1)?.guard?.length).toBeGreaterThan(0);
    await send(wb, p);
    expect(await read(key, B)).toMatchObject({ status: "poll", poll });
  });

  it("keeps the checked position for mutable topic and key references", async () => {
    const key = keyOf("stable-id");
    const poll = await edition("stable-id", ballot(key));
    const id = pathId(T, PLACE);
    const subject = { kind: "topic" as const, id };
    const role = { roleId: resolvePropertyKey(key).id };
    const pending = planDecidedBy(efs, wb, { subject, key: role, poll });
    subject.id = pathId(T, [ROOT]);
    role.roleId = resolvePropertyKey("other").id;
    expect(await pending).toMatchObject({
      status: "PLANNED",
      review: { subject: { id }, keyId: decidedByKey(key).id, target: poll.recordId },
    });
  });

  it("keeps the checked position for both typed labels and the pointer with an unstable fold", async () => {
    const key = keyOf("stable-fold");
    const typed = `Typed${RUN}`;
    const word = typed.toLowerCase();
    const id = pathId(T, [word]);
    const poll = await edition("stable-fold", ballot(key, { subject: { kind: "topic", id } }));
    let calls = 0;
    const p = await planDecidedBy(
      efs,
      wb,
      { subject: [typed], key, poll },
      {
        fold: () => ({ ok: true, word: ++calls === 1 ? word : "other" }),
      },
    );
    if (p.status !== "PLANNED") throw new Error(p.status);
    expect(p.review).toMatchObject({
      subject: { id },
      typedLabels: [{ word, typed, page: id, write: true }],
      newTopics: [{ id }],
    });
    const binds = p.parts.flatMap((part) => part.actions).filter((a) => a.kind === ACTION.BIND);
    expect(binds).toMatchObject([{ subject: id }, { subject: id }]);
    expect(calls).toBe(1);
  });

  it("separates proposal from adoption, original publisher from selector, and Test from verified", async () => {
    const key = keyOf("decision");
    const p = ballot(key);
    const { file, revision } = await published(wa, "decision", encodePoll(p));
    const poll = { kind: "revision" as const, recordId: revision };
    expect(await read(key, A, B)).toMatchObject({ status: "unset" });
    await send(wb, planDecidedBy(efs, wb, { subject: PLACE, key, poll }));
    await send(wa, planProperty(efs, wa, { subject: PLACE, key, value: plainFile.file }));
    expect(await read(key, A, B)).toMatchObject({ status: "value", author: A });
    await send(
      wa,
      planEditFile(efs, wa, {
        file,
        base: poll,
        content: encodePoll({ ...p, choices: [...p.choices].reverse() }),
        ...lens(A),
      }),
    );
    const head = await openFile(efs, file, lens(A));
    if (head.status !== "PRESENT") throw new Error(head.status);
    expect(head.file.revision).not.toBe(revision);
    expect(await read(key, B, A)).toMatchObject({
      status: "poll",
      poll,
      author: B,
      publisher: A,
      gate: { label: "TEST" },
      counter: COUNTER,
      decidedBy: "no-votes",
      winner: { index: 0, value: { kind: "revision", id: plainFile.revision } },
    });
    expect(
      await effectiveProperty(efs, PLACE, key, { ...lens(B, A), polls: createPollReader() }),
    ).toMatchObject({ status: "unknown", stage: "count", reason: { code: "UNSUPPORTED_PROFILE" } });
  });

  it.each(["revision", "record", "address", "home"] as const)(
    "a %s subject uses its 32-byte identity",
    async (kind) => {
      const key = keyOf(kind);
      const subject =
        kind === "revision"
          ? { kind, recordId: plainFile.revision }
          : kind === "record"
            ? { kind, id: plainFile.revision }
            : { kind, address: amy.address };
      const effectSubject =
        kind === "revision" || kind === "record"
          ? { kind, id: plainFile.revision }
          : {
              kind: "address" as const,
              id: pad(amy.address.toLowerCase() as Address, { size: 32 }),
            };
      const poll = await edition(kind, ballot(key, { subject: effectSubject }));
      await send(wb, planDecidedBy(efs, wb, { subject, key, poll }));
      expect(await effectiveProperty(efs, subject, key, { ...lens(B), polls })).toMatchObject({
        status: "poll",
        poll,
        subject: effectSubject.id,
        gate: { label: "TEST" },
      });
    },
  );

  it.each([
    { lang: "es", fallback: "subject" },
    { lang: "und", fallback: "page" },
    { lang: "und", fallback: "word" },
  ])(
    "a mask on D(label:$lang) still allows a safe $fallback fallback",
    async ({ lang, fallback }) => {
      const word = keyOf(`mask-${fallback}`);
      const topic = fallback === "word" ? [word] : [ROOT, word];
      await send(wb, planLabel(efs, wb, { topic, lang, text: "Hidden" }));
      if (fallback !== "word") {
        await send(
          wb,
          planLabel(efs, wb, {
            topic: fallback === "page" ? [word] : topic,
            lang: "und",
            text: "Safe",
          }),
        );
      }
      const key = `label:${lang}`;
      const dText = new TextDecoder().decode(
        Uint8Array.from(Buffer.from(decidedByKey(key).bytes.slice(2), "hex")),
      );
      await send(
        wa,
        planSetting(efs, wa, { place: { kind: "path", words: topic }, key: dText, block: true }),
      );
      expect(await effectiveProperty(efs, topic, key, lens(A, B))).toMatchObject({
        status: "none",
        author: A,
      });
      expect(await nameToShow(efs, topic, { ...lens(A, B), language: lang })).toMatchObject({
        source: "displayName",
        name: {
          status: "PRESENT",
          name:
            fallback === "word"
              ? { source: "word", text: word }
              : { source: "typed", text: "Safe" },
        },
      });
    },
  );

  it("uses the first basis and subject for the displayName fallback, even for a non-text literal", async () => {
    const topic = [keyOf("stable-name")];
    const lang = "fr";
    await send(wb, planLabel(efs, wb, { topic, lang, text: "Old" }));
    await send(
      wa,
      planProperty(efs, wa, {
        subject: topic,
        key: { roleId: resolvePropertyKey("label:fr").id },
        value: plainFile.file,
      }),
    );
    let first: string | undefined;
    const moving: typeof efs = {
      ...efs,
      at: async (...args) => {
        const p = await efs.at(...args);
        if (!first && p.status === "VERIFIED") {
          first = p.basis.blockHash;
          await send(wb, planLabel(efs, wb, { topic, lang, text: "New" }));
        }
        return p;
      },
    };
    const result = await nameToShow(moving, topic, { ...lens(A, B), language: lang });
    expect(first).toBeDefined();
    expect.soft(result).toMatchObject({
      source: "displayName",
      name: { status: "PRESENT", name: { text: "Old", author: B }, basis: { blockHash: first } },
    });
    const form = [...topic];
    const options = { ...lens(A, B), language: lang };
    const reading = nameToShow(efs, form, options);
    form[0] = "other";
    options.lens.principals.splice(1);
    expect(await reading).toMatchObject({
      source: "displayName",
      name: { name: { text: "New", author: B } },
    });
  });

  it("applies maxBytes to a poll winner in UTF-8 without falling back", async () => {
    const key = "label:it";
    const p = ballot(key);
    p.choices = ["é", "x"].map((text) => ({ label: "Name", value: { kind: "text", text } }));
    const poll = await edition("limited-name", p);
    await send(wb, planDecidedBy(efs, wb, { subject: PLACE, key, poll }));
    const show = (maxBytes: number) =>
      nameToShow(efs, PLACE, { ...lens(B), polls, language: "IT", maxBytes });
    const short = await show(1);
    expect(short).toMatchObject({
      source: "unknown",
      stage: "poll",
      reason: { code: "TOO_LARGE" },
    });
    expect(short).not.toHaveProperty("text");
    expect(await show(2)).toMatchObject({ source: "poll", text: "é" });
    await expect(show(-1)).rejects.toSatisfy(misuse);
  });

  it("missing texts are refused on request, otherwise published and readable as a governed name", async () => {
    const key = "label:es";
    const p = ballot(key);
    const texts = Array.from({ length: 10 }, (_, i) => `choice-${i}-${RUN}`);
    p.choices = texts.map((text) => ({ label: "Not the value", value: { kind: "text", text } }));
    const poll = await edition("name", p);
    const input = { subject: PLACE, key, poll };
    await rawPointer(wb, key, poll);
    expect(await read(key, B)).toMatchObject({
      status: "unknown",
      stage: "poll",
      reason: { code: "INVALID" },
    });
    expect(await planDecidedBy(efs, wb, input, { publishTexts: false })).toMatchObject({
      status: "REFUSED",
      code: "TEXT_NOT_PUBLISHED",
      missing: texts,
    });
    const repair = await planDecidedBy(efs, wb, input, { txGasCap: 1_800_000n });
    if (repair.status !== "PLANNED")
      throw new Error(JSON.stringify(repair, (_, v) => (typeof v === "bigint" ? String(v) : v)));
    expect(repair.review).toMatchObject({ repairOnly: true, records: texts.length });
    expect(repair.parts.length).toBeGreaterThan(1);
    for (const part of repair.parts) {
      expect(part.guard?.map((h) => h.term)).toEqual(["twoWords"]);
      expect(part.actions.every((a) => a.kind === ACTION.PUBLISH && a.typeId === T.text)).toBe(
        true,
      );
      expect(part.effects.every((e) => e.code === "poll.publishText")).toBe(true);
    }
    expect(
      await planDecidedBy(efs, planner({ principal: B, guard: "never" }), input),
    ).toMatchObject({
      status: "UNKNOWN",
      reason: { code: "UNSUPPORTED_PROFILE" },
    });
    const first = repair.parts.slice(0, 1);
    expect((await wb.runSequence(first)).state).toBe("COMPLETE");
    await send(wb, planReleaseDecidedBy(efs, wb, { subject: PLACE, key }));
    expect(await wb.runSequence(repair.parts.slice(1))).toMatchObject({
      reason: { code: "STALE", revert: { error: "E_READSET_STALE" } },
    });
    await rawPointer(wb, key, poll);
    await send(wb, planDecidedBy(efs, wb, input));
    expect(await planDecidedBy(efs, wb, input)).toMatchObject({
      status: "REFUSED",
      code: "UNCHANGED",
    });
    expect(await planDecidedBy(efs, wc, input, { publishTexts: false })).toMatchObject({
      status: "PLANNED",
      review: { records: 0 },
    });
    expect(await nameToShow(efs, PLACE, { ...lens(B), polls, language: "es" })).toMatchObject({
      source: "poll",
      text: texts[0],
      effective: { gate: { label: "TEST" } },
    });
  });

  it.each(["here", "here-and-below"] as const)("theme at a parent, scope %s", async (scope) => {
    const key = THEME_KEY;
    const subject = [ROOT];
    const p = ballot(key, { scope, subject: { kind: "topic", id: pathId(T, subject) } });
    const poll = await edition(scope, p);
    await send(wb, planDecidedBy(efs, wb, { subject, key, poll }));
    expect(await read(key, B)).toMatchObject(
      scope === "here"
        ? { status: "unknown", stage: "poll", reason: { code: "POLL_DOES_NOT_DECIDE_THIS" } }
        : { status: "poll", poll, place: { up: 1 }, gate: { label: "TEST" } },
    );
    expect(await effectiveProperty(efs, subject, key, { ...lens(B), polls })).toMatchObject({
      status: "poll",
      poll,
      gate: { label: "TEST" },
    });
  });

  it.each(["realm", "subject", "subjectKind", "key"])(
    "another %s cannot decide here even with a broken counter",
    async (field) => {
      const key = keyOf(field);
      const p = ballot(key);
      if (field === "realm") p.effect.realm = keccak256(toHex("elsewhere"));
      if (field === "subject") p.effect.subject.id = pathId(T, [ROOT]);
      if (field === "subjectKind") p.effect.subject.kind = "folder";
      if (field === "key") p.effect.key = resolvePropertyKey("elsewhere").id;
      p.count = { ...p.count, kind: "counter", counter: ben.address };
      const poll = await edition(field, p);
      expect(await planDecidedBy(efs, wb, { subject: PLACE, key, poll })).toMatchObject({
        status: "REFUSED",
        code: "POLL_DOES_NOT_DECIDE_THIS",
      });
      await rawPointer(wb, key, poll);
      expect(await read(key, B)).toMatchObject({
        status: "unknown",
        stage: "poll",
        reason: { code: "POLL_DOES_NOT_DECIDE_THIS" },
      });
    },
  );

  it.each(["record", "revision", "file"] as const)(
    "rejects a non-winning invalid %s reference on read and adoption",
    async (kind) => {
      const key = keyOf(`bad${kind}`);
      const p = ballot(key, { valueKind: kind === "file" ? "subject" : "record" });
      const valid: PollValue =
        kind === "file" ? { kind, id: plainFile.file.subject } : { kind, id: plainFile.revision };
      p.choices = [
        { label: "OK", value: valid },
        {
          label: "Bad",
          value: { kind, id: kind === "revision" ? pathId(T, PLACE) : keccak256(toHex("absent")) },
        },
      ];
      const poll = await edition(key, p);
      await rawPointer(wb, key, poll);
      expect(await read(key, B)).toMatchObject({
        status: "unknown",
        stage: "poll",
        reason: { code: "INVALID", detail: expect.stringMatching(/choice 1/) },
      });
      expect(await planDecidedBy(efs, wc, { subject: PLACE, key, poll })).toMatchObject({
        status: "REFUSED",
        code: "INVALID",
        why: expect.stringMatching(/choice 1/),
      });
    },
  );

  it("a second revision carrying inconsistent JSON under a valid commitment is not a ballot", async () => {
    const key = keyOf("inconsistent");
    const p = ballot(key);
    const valid = await edition("consistent", p);
    const bytes = new TextDecoder()
      .decode(encodePoll(p))
      .replace(plainFile.revision, question.revision);
    const changed = await published(wa, "inconsistent", new TextEncoder().encode(bytes));
    const poll = { kind: "revision" as const, recordId: changed.revision };
    expect(poll).not.toEqual(valid);
    await rawPointer(wb, key, poll);
    expect(await read(key, B)).toMatchObject({
      status: "unknown",
      stage: "poll",
      reason: { code: "INVALID" },
    });
    expect(await planDecidedBy(efs, wc, { subject: PLACE, key, poll })).toMatchObject({
      status: "REFUSED",
      code: "INVALID",
    });
  });
});
