// SPDX-License-Identifier: MIT
// planAdoptRevision on a real chain (PM 2026-12-06): B makes A's revision B's version with one HEAD bind, nothing
// published; B's view then reads author B, revisionPublisher A. Going back to your own earlier revision and taking a
// non-current one are allowed; another file's revision, or no record at all, is refused before anything is signed.
import { readFileSync } from "node:fs";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { createWriter, memoryJournal } from "../../src/actions/index.ts";
import { sequenceEffect } from "../../src/actions/sequence.ts";
import { createEfs } from "../../src/client.ts";
import type { Address, PrincipalId, RecordId } from "../../src/core/hex.ts";
import { planAdoptRevision } from "../../src/files/adopt.ts";
import { type FileRef, openFile, readBytes } from "../../src/files/bytes.ts";
import { planEditFile } from "../../src/files/edit.ts";
import { planCreateFile } from "../../src/files/entries.ts";
import type { ParentRef } from "../../src/files/folders.ts";
import { ledgerReadsAbi } from "../../src/generated/abis.ts";
import { planner } from "../planner-writer.ts";
import { lyingEfs } from "./lying.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8"));
const MNEMONIC = "test test test test test test test test test test test junk"; // anvil's public dev mnemonic
const ada = mnemonicToAccount(MNEMONIC, { addressIndex: 142 });
const ben = mnemonicToAccount(MNEMONIC, { addressIndex: 143 });
const text = (s: string) => new TextEncoder().encode(s);
const tag = Date.now().toString(36);
const rpc = async (method: string, params: unknown[]) => {
  const r = await fetch(fixture.rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return ((await r.json()) as { result: unknown }).result;
};

const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
type Writer = Awaited<ReturnType<typeof createWriter>>;
let wa: Writer;
let wb: Writer;
let A: PrincipalId;
let B: PrincipalId;

/** A new file in `who`'s home, and its first revision. */
async function created(w: Writer, home: Address, name: string, body: string) {
  const made = await planCreateFile(efs, w, {
    folder: { kind: "home", address: home } as ParentRef,
    name,
    content: text(body),
    lens: { principals: [w.principal] },
  });
  if (made.status !== "PLANNED") throw new Error(made.status);
  expect((await w.runSequence(made.parts)).state).toBe("COMPLETE");
  const file = made.review.file as FileRef;
  return { file, revision: await headOf(file, w.principal) };
}

async function headOf(file: FileRef, who: PrincipalId) {
  const o = await openFile(efs, file, { lens: { principals: [who] } });
  if (o.status !== "PRESENT") throw new Error(o.status);
  return o.file.revision;
}

async function edited(w: Writer, file: FileRef, base: RecordId, body: string) {
  const e = await planEditFile(efs, w, {
    file,
    base: { kind: "revision", recordId: base, file: file.subject },
    content: text(body),
    lens: { principals: [w.principal] },
  });
  if (e.status !== "PLANNED") throw new Error(e.status);
  expect((await w.runSequence(e.parts)).state).toBe("COMPLETE");
  return e.review.revision;
}

beforeAll(async () => {
  for (const a of [ada, ben]) await rpc("anvil_setBalance", [a.address, "0x56bc75e2d63100000"]); // 100 ETH
  const journal = memoryJournal();
  wa = await createWriter(efs, {
    authorizer: { kind: "local", profile: "direct", account: ada },
    journal,
  });
  wb = await createWriter(efs, {
    authorizer: { kind: "local", profile: "direct", account: ben },
    journal,
  });
  A = wa.principal;
  B = wb.principal;
});

const homeOf = (a: { address: string }) => a.address.toLowerCase() as Address;

describe("planAdoptRevision (fixture)", () => {
  it("B adopts A's revision: one bind, nothing published; B's view reads author B, revisionPublisher A", async () => {
    const { file, revision } = await created(wa, homeOf(ada), `adopt-${tag}.txt`, "A's text\n");
    const p = await planAdoptRevision(efs, wb, { file, revision, lens: { principals: [B] } });
    if (p.status !== "PLANNED") throw new Error(p.status);
    expect(p.review).toMatchObject({
      kind: "efs.adoptReview",
      file: file.subject,
      revision,
      revisionPublisher: A,
      author: B,
      expectedRevision: 0n,
      previous: null,
      chainChecked: true,
      visibleInLens: true,
    });
    expect(p.review.gas.perPart).toHaveLength(1);
    expect(p.review.gas.schedule).toBe(deployment.chain.feeSchedule);
    expect(p.parts).toHaveLength(1);
    expect(p.parts[0]?.actions).toHaveLength(1); // the HEAD bind alone: no record published
    expect(p.parts[0]?.effects?.[0]?.code).toBe("files.adopt");
    expect(sequenceEffect(p.parts)).toEqual({ kind: "files.adopt", file: file.subject, revision });
    // A Lens that puts A first keeps showing A's own HEAD (the same revision, A's version)
    const ab = await planAdoptRevision(efs, wb, { file, revision, lens: { principals: [A, B] } });
    expect(ab.status === "PLANNED" && ab.review.visibleInLens).toBe(false);

    expect((await wb.runSequence(p.parts)).state).toBe("COMPLETE");
    const o = await openFile(efs, file, { lens: { principals: [B] } });
    if (o.status !== "PRESENT") throw new Error(o.status);
    expect([o.file.revision, o.file.author, o.file.revisionPublisher]).toEqual([revision, B, A]);
    const bytes = await readBytes(efs, o.file);
    expect(bytes.grade).toBe("VERIFIED");
    expect(new TextDecoder().decode(bytes.bytes)).toBe("A's text\n");

    // once it is B's HEAD, adopting it again is nothing to save
    const again = await planAdoptRevision(efs, wb, { file, revision, lens: { principals: [B] } });
    expect(again).toMatchObject({
      status: "UNCHANGED",
      head: { kind: "revision", recordId: revision, file: file.subject },
    });
  });

  it("going back to your own earlier revision, and adopting a revision that is not current", async () => {
    const { file, revision: r1 } = await created(wa, homeOf(ada), `revert-${tag}.txt`, "first\n");
    const r2 = await edited(wa, file, r1, "second\n");
    // A goes back to r1: revisionPublisher equals author, previous is r2
    const back = await planAdoptRevision(efs, wa, {
      file,
      revision: r1,
      lens: { principals: [A] },
    });
    if (back.status !== "PLANNED") throw new Error(back.status);
    expect(back.review).toMatchObject({
      revisionPublisher: A,
      author: A,
      previous: r2,
      visibleInLens: true,
    });
    expect(back.review.expectedRevision).toBeGreaterThan(0n);
    expect(back.parts[0]?.effects?.[0]?.text).toContain("Go back to your earlier version");
    expect((await wa.runSequence(back.parts)).state).toBe("COMPLETE");
    expect(await headOf(file, A)).toBe(r1);
    // B takes r2, which is no one's current version now
    const old = await planAdoptRevision(efs, wb, { file, revision: r2, lens: { principals: [B] } });
    if (old.status !== "PLANNED") throw new Error(old.status);
    expect(old.review).toMatchObject({ revisionPublisher: A, author: B, previous: null });
    expect((await wb.runSequence(old.parts)).state).toBe("COMPLETE");
    const o = await openFile(efs, file, { lens: { principals: [B] } });
    if (o.status !== "PRESENT") throw new Error(o.status);
    expect([o.file.revision, o.file.author, o.file.revisionPublisher]).toEqual([r2, B, A]);
    expect(new TextDecoder().decode((await readBytes(efs, o.file)).bytes)).toBe("second\n");
  });

  it("A publishes a newer revision between B's plan and send: B gets exactly the revision B named", async () => {
    const { file, revision: r1 } = await created(wa, homeOf(ada), `moving-${tag}.txt`, "named\n");
    const p = await planAdoptRevision(efs, wb, { file, revision: r1, lens: { principals: [B] } });
    if (p.status !== "PLANNED") throw new Error(p.status);
    const r2 = await edited(wa, file, r1, "newer\n"); // A's HEAD moves on; B's own HEAD (the guarded one) does not
    expect(await headOf(file, A)).toBe(r2);
    expect((await wb.runSequence(p.parts)).state).toBe("COMPLETE");
    const o = await openFile(efs, file, { lens: { principals: [B] } });
    if (o.status !== "PRESENT") throw new Error(o.status);
    expect([o.file.revision, o.file.author, o.file.revisionPublisher]).toEqual([r1, B, A]);
    expect(new TextDecoder().decode((await readBytes(efs, o.file)).bytes)).toBe("named\n");
  });

  it("another file's revision, or no record at all, is NOT_A_REVISION: refused before anything is signed", async () => {
    const one = await created(wa, homeOf(ada), `one-${tag}.txt`, "one\n");
    const two = await created(wa, homeOf(ada), `two-${tag}.txt`, "two\n");
    const other = await planAdoptRevision(efs, wb, { file: one.file, revision: two.revision });
    expect(other.status).toBe("NOT_A_REVISION");
    expect(other.status === "NOT_A_REVISION" && other.reason.detail).toContain("another file");
    const none = await planAdoptRevision(efs, wb, {
      file: one.file,
      revision: `0x${"ab".repeat(32)}` as RecordId,
    });
    expect(none.status).toBe("NOT_A_REVISION");
    // a bare string that is not an id is the caller's mistake
    await expect(
      planAdoptRevision(efs, wb, { file: one.file, revision: "0x12" as RecordId }),
    ).rejects.toMatchObject({ code: "MISUSE" });
  });

  it.each([
    { mode: "never" as const, error: "E_CAS" },
    { mode: "auto" as const, error: "E_READSET_STALE" },
  ])(
    "two adopts planned at one block: the first lands, the second is STALE ($error, guard $mode)",
    async ({ mode, error }) => {
      const { file, revision: r1 } = await created(
        wa,
        homeOf(ada),
        `race-${mode}-${tag}.txt`,
        "r1\n",
      );
      const r2 = await edited(wa, file, r1, "r2\n");
      const w = planner({ principal: wb.principal, guard: mode });
      const [a, b] = await Promise.all([
        planAdoptRevision(efs, w, { file, revision: r1 }),
        planAdoptRevision(efs, w, { file, revision: r2 }),
      ]);
      if (a.status !== "PLANNED" || b.status !== "PLANNED") throw new Error("not planned");
      expect(a.review.chainChecked).toBe(mode === "auto");
      expect((await wb.runSequence(a.parts)).state).toBe("COMPLETE");
      const lost = await wb.runSequence(b.parts);
      expect(lost).toMatchObject({
        state: "NOT_STARTED",
        reason: { code: "STALE", revert: { error } },
      });
      await wb.abandon(lost.sequenceId);
      expect(await headOf(file, B)).toBe(r1);
    },
  );

  it("a publisher that can't be read leaves the plan UNKNOWN, never a review without one", async () => {
    const { file, revision } = await created(wa, homeOf(ada), `liar-${tag}.txt`, "x\n");
    const liar = lyingEfs(fixture.rpcUrl, deployment, ledgerReadsAbi, "evidence", (out) => [
      3,
      out[1],
    ]);
    const p = await planAdoptRevision(liar, wb, { file, revision });
    expect(p.status).toBe("UNKNOWN");
  });
});
