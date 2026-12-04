// SPDX-License-Identifier: MIT
// fileVersions over a head-authors list longer than the reader's id bound (LedgerViews.authorHeads answers
// LIMIT_EXCEEDED for every entry of a call over limits.maxReadIds, 64, and names no author). Found by the contracts
// index audit, 2026-12-04: the default page (150) sent all 65 entries of a 65-author file in one call, read the refusal
// as a bad reply and failed over on every endpoint. One file, made by C, with a version from each of 64 more authors:
// the list holds 65. Checked: the default page reads all of them in chunks of the deployment's bound; a page of 64 and
// the next one agree with it; one endpoint refusing a chunk within the bound is that endpoint's fault and the read
// moves on (PM ruling, 2026-12-04); and when every endpoint refuses (a document that states a larger bound than the
// reader has) the read ends LIMITS_MISMATCH, retry never, after one attempt per endpoint. Accounts 500 to 564 of
// anvil's public development mnemonic (used by no other test file), funded here.
import { readFileSync } from "node:fs";
import {
  type AbiFunction,
  decodeFunctionResult,
  encodeFunctionResult,
  getAbiItem,
  toFunctionSelector,
} from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { createWriter, memoryJournal } from "../../src/actions/index.ts";
import type { FetchLike } from "../../src/chain/rpc.ts";
import { createEfs } from "../../src/client.ts";
import type { Address, Hex, PrincipalId, RecordId, SubjectId } from "../../src/core/hex.ts";
import { planEditFile } from "../../src/files/edit.ts";
import { planCreateFile } from "../../src/files/entries.ts";
import { fileVersions } from "../../src/files/versions.ts";
import { ledgerViewsAbi } from "../../src/generated/abis.ts";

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

  it("one endpoint refusing a chunk within the bound is its fault: the read moves on and is exact", async () => {
    // The first endpoint answers every authorHeads row LIMIT_EXCEEDED (12), as a reader with a smaller bound would.
    const sel = toFunctionSelector(
      getAbiItem({ abi: ledgerViewsAbi, name: "authorHeads" }) as AbiFunction,
    );
    let lies = 0;
    const fetch: FetchLike = async (url, init) => {
      const res = await globalThis.fetch(url, init as RequestInit);
      let text = await res.text();
      if (url.includes("127.0.0.1") && init.body) {
        const asked = JSON.parse(init.body) as unknown;
        const reqs = [asked].flat() as {
          id: number;
          method: string;
          params?: { data?: string }[];
        }[];
        const answers = [JSON.parse(text)].flat() as { id: number; result?: Hex }[];
        const out = answers.map((a) => {
          const q = reqs.find((x) => x.id === a.id);
          if (q?.method !== "eth_call" || !q.params?.[0]?.data?.startsWith(sel) || !a.result)
            return a;
          lies++;
          const [st, ...rest] = decodeFunctionResult({
            abi: ledgerViewsAbi,
            functionName: "authorHeads",
            data: a.result,
          }) as unknown as [readonly number[], ...unknown[]];
          const result = [st.map(() => 12), ...rest] as never;
          return {
            ...a,
            result: encodeFunctionResult({
              abi: ledgerViewsAbi,
              functionName: "authorHeads",
              result,
            }),
          };
        });
        text = JSON.stringify(Array.isArray(asked) ? out : out[0]);
      }
      return {
        ok: res.ok,
        status: res.status,
        headers: res.headers,
        text: async () => text,
        arrayBuffer: async () => new ArrayBuffer(0),
      };
    };
    const o = createEfs({ rpcs: [fixture.rpcUrl, other], deployment, fetch });
    const v = await fileVersions(
      o,
      { kind: "file", subject: file },
      { lens: o.lens.from([C.address]) },
    );
    if (v.status !== "PRESENT") throw new Error(JSON.stringify(v, big));
    expect(lies).toBeGreaterThan(0);
    expect(v.decision).toMatchObject({ kind: "version", author: p(C), revision: base });
    expect(v.public).toMatchObject({
      status: "PRESENT",
      count: 65,
      live: 65,
      total: 64,
      scanned: 65,
    });
    const failed = v.evidence.attempts.filter((a) => a.outcome === "FAILED");
    expect(failed.length).toBeGreaterThan(0);
    expect(failed.every((a) => a.endpoint.includes("127.0.0.1"))).toBe(true);
    expect(failed.every((a) => a.reason?.code === "LIMITS_MISMATCH")).toBe(true);
  });

  it("every endpoint refusing a call within the document's bound: LIMITS_MISMATCH, retry never, no endless retry", async () => {
    // A document that states a larger bound than the reader has: the SDK sends all 65 entries in one call, within the
    // document's limits, and both endpoints refuse it for its size.
    const overstated = createEfs({
      rpcs: [fixture.rpcUrl, other],
      deployment: { ...deployment, limits: { ...deployment.limits, maxReadIds: 150 } },
    });
    const v = await fileVersions(
      overstated,
      { kind: "file", subject: file },
      { lens: overstated.lens.from([C.address]) },
    );
    expect(v).toMatchObject({
      status: "UNKNOWN",
      reason: { code: "LIMITS_MISMATCH", retry: "never" },
    });
    // One attempt per endpoint, then it stops.
    const failed = v.evidence.attempts.filter((a) => a.outcome === "FAILED");
    expect(failed).toHaveLength(2);
    expect(new Set(failed.map((a) => a.endpoint)).size).toBe(2);
  });
});
