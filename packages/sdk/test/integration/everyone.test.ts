// SPDX-License-Identifier: MIT
// PROTOTYPE (branch only): a blank Lens is everyone, and the newest file wins (James, 2026-12-03). One file, made by C,
// then A and B each save a version of their own, D says "not this" only (a lone no), and E saves one and hides it.
// Under a blank Lens the newest standing version is B's (nobody's no or hidden version hides anyone else's); when C
// saves again, C's. A named Lens never widens: under [D] the file is hidden by D, under [A] it is A's. A list the index
// does not vouch for is UNKNOWN, never a guess. Accounts 90 to 94 of anvil's public development mnemonic.
import { readFileSync } from "node:fs";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { createWriter, memoryJournal } from "../../src/actions/index.ts";
import { createEfs } from "../../src/client.ts";
import type { PrincipalId, RecordId, SubjectId } from "../../src/core/hex.ts";
import { openFile, readBytes } from "../../src/files/bytes.ts";
import { planEditFile } from "../../src/files/edit.ts";
import { planCreateFile } from "../../src/files/entries.ts";
import type { FolderRef } from "../../src/files/folders.ts";
import { indexAbi } from "../../src/generated/abis.ts";
import { planHeadNo } from "../../src/testing/index.ts";
import { lyingEfs } from "./lying.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8")) as {
  root: { directoryRecordId: RecordId };
};
const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
const root: FolderRef = { kind: "folder", directory: deployment.root.directoryRecordId };
const MNEMONIC = "test test test test test test test test test test test junk";
const account = (i: number) => mnemonicToAccount(MNEMONIC, { addressIndex: i });
const C = account(90);
const A = account(91);
const B = account(92);
const D = account(93);
const E = account(94);
type Writer = Awaited<ReturnType<typeof createWriter>>;
const writers = new Map<string, Writer>();
const writerOf = async (who: typeof C): Promise<Writer> => {
  const known = writers.get(who.address);
  if (known) return known;
  await fetch(fixture.rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "anvil_setBalance",
      params: [who.address, "0x56bc75e2d63100000"],
    }),
  });
  const w = await createWriter(efs, {
    authorizer: { kind: "local", profile: "direct", account: who },
    journal: memoryJournal(),
  });
  writers.set(who.address, w);
  return w;
};
const p = (who: typeof C) => efs.lens.principalOf(who.address).toLowerCase() as PrincipalId;
const lensOf = (...who: (typeof C)[]) => efs.lens.from(who.map((x) => x.address));
const everyone = efs.lens.from([]);
let file: SubjectId;
const revisions = new Map<string, RecordId>();

const saveVersion = async (who: typeof C, text: string) => {
  const w = await writerOf(who);
  const base = await openFile(efs, { kind: "file", subject: file }, { lens: lensOf(who, C) });
  if (base.status !== "PRESENT") throw new Error(base.status);
  const r = await planEditFile(efs, w, {
    file: { kind: "file", subject: file },
    base: { kind: "revision", recordId: base.file.revision },
    content: new TextEncoder().encode(text),
    lens: lensOf(who, C),
  });
  if (r.status !== "PLANNED") throw new Error(r.status);
  expect((await w.runSequence(r.parts)).state).toBe("COMPLETE");
  const mine = await openFile(efs, { kind: "file", subject: file }, { lens: lensOf(who) });
  if (mine.status !== "PRESENT") throw new Error(mine.status);
  revisions.set(who.address, mine.file.revision);
};
const no = async (who: typeof C) => {
  const w = await writerOf(who);
  const r = await planHeadNo(efs, w, { file: { kind: "file", subject: file } });
  if (r.status !== "PLANNED") throw new Error(r.status);
  expect((await w.runSequence(r.parts)).state).toBe("COMPLETE");
};
const text = async (lens = everyone) => {
  const o = await openFile(efs, { kind: "file", subject: file }, { lens });
  if (o.status !== "PRESENT") return o.status;
  const r = await readBytes(efs, o.file);
  return r.grade === "VERIFIED" ? new TextDecoder().decode(r.bytes) : r.grade;
};

beforeAll(async () => {
  const wc = await writerOf(C);
  const made = await planCreateFile(efs, wc, {
    folder: root,
    name: "everyone-test.txt",
    content: new TextEncoder().encode("C's version\n"),
  });
  if (made.status !== "PLANNED") throw new Error(made.status);
  expect((await wc.runSequence(made.parts)).state).toBe("COMPLETE");
  file = made.review.file.subject;
  revisions.set(C.address, made.review.revision);
  await saveVersion(A, "A's version\n");
  await saveVersion(B, "B's version\n");
  await no(D); // a lone "not this"
  await saveVersion(E, "E's version\n");
  await no(E); // hides E's own version
}, 240_000);

describe("a blank Lens is everyone (prototype)", () => {
  it("the newest standing version wins: B's, past D's lone no and E's hidden version", async () => {
    const r = await openFile(efs, { kind: "file", subject: file }, { lens: everyone });
    expect(r.status).toBe("PRESENT");
    if (r.status !== "PRESENT") return;
    expect(r.file.author).toBe(p(B));
    expect(r.file.revision).toBe(revisions.get(B.address));
    expect(await text()).toBe("B's version\n");
  });

  it("a named Lens never widens: [D] is hidden by D, [A] is A's, [E] hides E's", async () => {
    expect((await openFile(efs, { kind: "file", subject: file }, { lens: lensOf(D) })).status).toBe(
      "MASKED",
    );
    const a = await openFile(efs, { kind: "file", subject: file }, { lens: lensOf(A) });
    expect(a.status === "PRESENT" && a.file.author).toBe(p(A));
    expect((await openFile(efs, { kind: "file", subject: file }, { lens: lensOf(E) })).status).toBe(
      "MASKED",
    );
  });

  it("when the creator saves again, the creator's new version is the newest", async () => {
    await saveVersion(C, "C's second version\n");
    const r = await openFile(efs, { kind: "file", subject: file }, { lens: everyone });
    expect(r.status === "PRESENT" && r.file.author).toBe(p(C));
    expect(await text()).toBe("C's second version\n");
  });

  it("everyone is for reading only: an edit planned under a blank Lens is refused, never based on a stranger's head", async () => {
    const r = await planEditFile(efs, await writerOf(A), {
      file: { kind: "file", subject: file },
      base: { kind: "revision", recordId: revisions.get(B.address) as RecordId },
      content: new TextEncoder().encode("never\n"),
      lens: everyone,
    });
    expect(r.status).not.toBe("PLANNED");
  });

  it("a head-authors list the index does not vouch for is UNKNOWN, never a guess", async () => {
    const lying = lyingEfs(fixture.rpcUrl, deployment, indexAbi, "postingHeadOf", (r) => [
      1,
      ...r.slice(1),
    ]);
    const r = await openFile(lying, { kind: "file", subject: file }, { lens: lying.lens.from([]) });
    expect(r.status).toBe("UNKNOWN");
    expect(r.status === "UNKNOWN" && r.reason?.code).toBe("NOT_YET_DECIDABLE");
  });
});
