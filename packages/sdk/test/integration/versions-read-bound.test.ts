// SPDX-License-Identifier: MIT
// fileVersions over a head-authors list longer than the reader's id bound (LedgerViews.authorHeads answers
// LIMIT_EXCEEDED for every entry of a call over limits.maxReadIds, 64, and names no author). Found by the contracts
// index audit, 2026-12-04: the default page (150) sent all 65 entries of a 65-author file in one call, read the refusal
// as a bad reply and failed over on every endpoint. One file, made by C, with a version from each of 64 more authors:
// the list holds 65. Checked: the default page reads all of them in chunks of the deployment's bound; a page of 64 and
// the next one agree with it; and a call over the bound (a document that states a larger bound than the reader has)
// is a limit, never a bad node: the public tier is UNKNOWN (LIMIT_EXCEEDED), the decision and the Lens tier stay exact,
// and no other endpoint is tried. Accounts 500 to 564 of anvil's public development mnemonic (used by no other test
// file), funded here.
import { readFileSync } from "node:fs";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { createWriter, memoryJournal } from "../../src/actions/index.ts";
import { createEfs } from "../../src/client.ts";
import type { Address, PrincipalId, RecordId, SubjectId } from "../../src/core/hex.ts";
import { planEditFile } from "../../src/files/edit.ts";
import { planCreateFile } from "../../src/files/entries.ts";
import { fileVersions } from "../../src/files/versions.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8")) as {
  limits: Record<string, unknown>;
};
// Two endpoints on the one fixture node: a read that fails over shows a second attempt.
const other = fixture.rpcUrl.replace("127.0.0.1", "localhost");
const efs = createEfs({ rpcs: [fixture.rpcUrl, other], deployment });
const MNEMONIC = "test test test test test test test test test test test junk"; // anvil's public dev mnemonic
const account = (i: number) => mnemonicToAccount(MNEMONIC, { addressIndex: i });
const C = account(500);
const OTHERS = Array.from({ length: 64 }, (_, i) => account(501 + i));
const text = (s: string) => new TextEncoder().encode(s);
const big = (_k: string, x: unknown) => (typeof x === "bigint" ? `${x}` : x);
const p = (who: typeof C) => efs.lens.principalOf(who.address).toLowerCase() as PrincipalId;

const rpc = async (method: string, params: unknown[]) => {
  const r = await fetch(fixture.rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return ((await r.json()) as { result: unknown }).result;
};
const writerOf = async (who: typeof C) => {
  await rpc("anvil_setBalance", [who.address, "0x56bc75e2d63100000"]); // 100 ETH
  return createWriter(efs, {
    authorizer: { kind: "local", profile: "direct", account: who },
    journal: memoryJournal(),
  });
};

let file: SubjectId;
let base: RecordId;
beforeAll(async () => {
  expect(other).not.toBe(fixture.rpcUrl);
  const wc = await writerOf(C);
  const made = await planCreateFile(efs, wc, {
    folder: { kind: "home", address: C.address.toLowerCase() as Address },
    name: "many-authors.txt",
    content: text("C's version\n"),
  });
  if (made.status !== "PLANNED") throw new Error(made.status);
  expect((await wc.runSequence(made.parts)).state).toBe("COMPLETE");
  file = made.review.file.subject;
  base = made.review.revision;
  // Each of 64 more authors saves a version of their own, edited from C's; eight at a time.
  for (let i = 0; i < OTHERS.length; i += 8)
    await Promise.all(
      OTHERS.slice(i, i + 8).map(async (who, k) => {
        const w = await writerOf(who);
        const r = await planEditFile(efs, w, {
          file: { kind: "file", subject: file },
          base: { kind: "revision", recordId: base },
          content: text(`version ${i + k}\n`),
          lens: efs.lens.from([who.address, C.address]),
        });
        if (r.status !== "PLANNED") throw new Error(`${who.address}: ${r.status}`);
        expect((await w.runSequence(r.parts)).state).toBe("COMPLETE");
      }),
    );
}, 300_000);

const lensC = () => efs.lens.from([C.address]);

describe("fileVersions over more authors than the reader takes in one call", () => {
  it("the default page reads all 65 entries, in chunks of the deployment's bound, on one endpoint", async () => {
    const v = await fileVersions(efs, { kind: "file", subject: file }, { lens: lensC() });
    if (v.status !== "PRESENT") throw new Error(JSON.stringify(v, big));
    expect(v.decision).toMatchObject({ kind: "version", author: p(C), revision: base });
    expect(v.public).toMatchObject({
      status: "PRESENT",
      count: 65,
      live: 65,
      total: 64,
      scanned: 65,
      changed: false,
    });
    if (v.public.status !== "PRESENT") return;
    expect(v.public.next).toBeUndefined();
    expect(v.public.rows).toHaveLength(64);
    expect(new Set(v.public.rows.map((r) => r.author))).toEqual(new Set(OTHERS.map(p)));
    expect(v.public.rows.every((r) => r.state === "PRESENT")).toBe(true);
    expect(v.evidence.attempts.filter((a) => a.outcome === "FAILED")).toEqual([]);
    expect(new Set(v.evidence.attempts.map((a) => a.endpoint)).size).toBe(1);
  });

  it("a page of 64 finds every standing version and stops; with includeRemoved it pages on to the list's start", async () => {
    const page = (o: Parameters<typeof fileVersions>[2]) =>
      fileVersions(efs, { kind: "file", subject: file }, { lens: lensC(), limit: 64, ...o });
    const stop = await page({});
    if (stop.status !== "PRESENT" || stop.public.status !== "PRESENT") throw new Error("page");
    expect(stop.public).toMatchObject({ scanned: 64, total: 64 });
    expect(stop.public.rows).toHaveLength(64);
    expect(stop.public.next).toBeUndefined(); // the early stop: all 64 standing public versions found
    const first = await page({ includeRemoved: true });
    if (first.status !== "PRESENT" || first.public.status !== "PRESENT") throw new Error("first");
    expect(first.public.scanned).toBe(64);
    const next = first.public.next;
    expect(next).toBeDefined();
    const second = await page({ includeRemoved: true, ...(next ? { cursor: next } : {}) });
    if (second.status !== "PRESENT" || second.public.status !== "PRESENT")
      throw new Error("second");
    // The list's oldest entry is C's own (the creator, shown in the Lens): scanned, never a row.
    expect(second.public).toMatchObject({ scanned: 1, rows: [] });
    expect(second.public.next).toBeUndefined();
    expect(new Set(first.public.rows.map((r) => r.author))).toEqual(new Set(OTHERS.map(p)));
  });

  it("a call over the reader's bound is a limit, not a bad node: no failover, the Lens answer stays", async () => {
    // A document that states a larger bound than the reader has: the SDK sends all 65 entries in one call.
    const overstated = createEfs({
      rpcs: [fixture.rpcUrl, other],
      deployment: { ...deployment, limits: { ...deployment.limits, maxReadIds: 150 } },
    });
    const v = await fileVersions(
      overstated,
      { kind: "file", subject: file },
      { lens: overstated.lens.from([C.address]) },
    );
    if (v.status !== "PRESENT") throw new Error(JSON.stringify(v, big));
    expect(v.decision).toMatchObject({ kind: "version", author: p(C), revision: base });
    expect(v.public).toMatchObject({
      status: "UNKNOWN",
      reason: { code: "LIMIT_EXCEEDED", retry: "never" },
    });
    // The pin's attempt and the read's, both on the first endpoint: nothing failed, nothing moved on.
    expect(v.evidence.attempts.filter((a) => a.outcome === "FAILED")).toEqual([]);
    expect(new Set(v.evidence.attempts.map((a) => a.endpoint)).size).toBe(1);
  });
});
