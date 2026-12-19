// SPDX-License-Identifier: MIT
// Folder reads and plans against an endpoint whose replies are tampered with or fail: the real fixture chain behind
// a fetch that rewrites chosen eth_call results. Coverage is never overstated, an empty page is never "empty" unless
// COMPLETE, a reply that contradicts itself is refused, and a failed read is UNKNOWN, never absence.
import { readFileSync } from "node:fs";
import { decodeFunctionData, decodeFunctionResult, encodeFunctionResult, toHex } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { describe, expect, inject, it } from "vitest";
import { createWriter, memoryJournal } from "../../src/actions/index.ts";
import type { FetchLike } from "../../src/chain/rpc.ts";
import { createEfs, EVERYONE, type EveryoneUnfinished } from "../../src/client.ts";
import type { Hex, PrincipalId, RecordId } from "../../src/core/hex.ts";
import { planRemoveEntries } from "../../src/files/entries.ts";
import {
  type FolderCursor,
  type FolderRef,
  listFolder,
  lookupEntry,
  openObject,
  resolvePath,
} from "../../src/files/folders.ts";
import {
  filesPageReaderAbi,
  ledgerReadsAbi,
  ledgerViewsAbi,
  lensReaderAbi,
} from "../../src/generated/abis.ts";
import { type Edit, sel, tampered } from "./tamper.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8")) as {
  root: { directoryRecordId: RecordId; principalId: PrincipalId };
  seed: {
    root: { directoryRecordId: RecordId };
    files: { name: string; headRecordId: RecordId; subjectId: Hex }[];
  };
};
const root: FolderRef = { kind: "folder", directory: deployment.root.directoryRecordId };
const docs: FolderRef = { kind: "folder", directory: deployment.seed.root.directoryRecordId };
// A public development account (anvil mnemonic index 12); it only plans here, nothing is sent.
const carl = mnemonicToAccount("test test test test test test test test test test test junk", {
  addressIndex: 12,
});

const efsWith = (edits: Record<Hex, Edit>) =>
  createEfs({ rpcs: [fixture.rpcUrl], deployment, fetch: tampered(edits) });

const LIST = sel(filesPageReaderAbi, "listDirectory");
const MANY = sel(lensReaderAbi, "resolveManyAt");
type Page = Record<string, unknown> & {
  startsAtOrigin: boolean;
  rows: readonly unknown[];
  q: { status: number; observed: { admissionHighWater: bigint; executionSet: Hex } };
};
/** Rewrite a listDirectory reply's page. */
const editPage =
  (f: (p: Page) => Page): Edit =>
  (result) => {
    const page = decodeFunctionResult({
      abi: filesPageReaderAbi,
      functionName: "listDirectory",
      data: result,
    }) as unknown as Page;
    return encodeFunctionResult({
      abi: filesPageReaderAbi,
      functionName: "listDirectory",
      result: f({ ...page }) as never,
    });
  };
const failWith: Edit = () => ({ error: { code: -32000, message: "the node is sick" } });

describe("folder reads against tampered or failing replies (fixture)", () => {
  it.each([
    [1, 1_000_000n],
    [32, 1_000_000n],
    [33, 2_000_000n],
    [64, 2_000_000n],
  ] as const)("drains a %i-author Lens under a 5M cap on both readers", async (n, reserve) => {
    const principals = Array.from(
      { length: n - 1 },
      (_, i) => toHex(5000 + i, { size: 32 }) as PrincipalId,
    );
    principals.push(deployment.root.principalId); // last author wins every row
    const reserves = new Set<bigint>();
    let resolutions = 0;
    const capped: FetchLike = (url, init) => {
      const body = JSON.parse(init.body ?? "null");
      for (const req of Array.isArray(body) ? body : [body]) {
        if (req.method !== "eth_call") continue;
        const call = req.params[0];
        const selector = call.data.slice(0, 10);
        if (selector !== LIST && selector !== MANY) continue;
        call.gas = toHex(5_000_000);
        if (selector === MANY) resolutions++;
        else {
          const { args } = decodeFunctionData({ abi: filesPageReaderAbi, data: call.data });
          reserves.add(args?.[6] as bigint);
        }
      }
      return fetch(url, { ...init, body: JSON.stringify(body) } as RequestInit);
    };
    const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment, fetch: capped });
    const opts = { lens: { principals }, limit: 64 };
    const names: string[] = [];
    let page = await listFolder(efs, docs, opts);
    for (let i = 0; i < 8; i++) {
      if (page.status !== "PRESENT") throw new Error(page.status);
      for (const row of page.rows) {
        expect(row.author).toBe(deployment.root.principalId);
        names.push(row.name);
      }
      if (!page.next) {
        expect(page.coverage.state).toBe(i === 0 ? "COMPLETE" : "PARTIAL");
        break;
      }
      expect(page.coverage).toEqual({ state: "PARTIAL", why: "MORE_PAGES" });
      page = await listFolder(efs, docs, { ...opts, cursor: page.next });
    }
    expect(page.status === "PRESENT" && page.next).toBeUndefined();
    expect(names.sort()).toEqual(deployment.seed.files.map((x) => x.name).sort());
    expect(resolutions).toBeGreaterThan(0);
    expect(reserves).toEqual(new Set([reserve]));
  });

  it("fails over before attributing a page that made no progress; alone it is UNKNOWN", async () => {
    const stuck = editPage((p) => ({
      ...p,
      scanStatus: 3,
      scanned: 0n,
      rows: [],
      selectedSoFar: 0n,
    }));
    const opts = { limit: 1 };
    expect(await listFolder(efsWith({ [LIST]: stuck }), docs, opts)).toMatchObject({
      status: "UNKNOWN",
      reason: { code: "RPC_ERROR", retry: "transient" },
    });
    const second = "http://endpoint-b.invalid/";
    const efs = createEfs({
      rpcs: [fixture.rpcUrl, second],
      deployment,
      fetch: (url, init) => tampered(url === second ? {} : { [LIST]: stuck })(fixture.rpcUrl, init),
    });
    const page = await listFolder(efs, docs, opts);
    expect(page).toMatchObject({
      status: "PRESENT",
      rows: [{ author: deployment.root.principalId }],
    });
    expect(page.evidence.attempts.some((a) => a.outcome === "FAILED")).toBe(true);
  });

  it("rejects a repeated cursor even with nonzero scanned and a plausible row", async () => {
    const first = await listFolder(efsWith({}), docs, { limit: 1 });
    if (first.status !== "PRESENT" || !first.next) throw new Error("no cursor");
    const cursor = first.next;
    const efs = efsWith({ [LIST]: editPage((p) => ({ ...p, next: cursor.continuation })) });
    expect(await listFolder(efs, docs, { limit: 1, cursor })).toMatchObject({
      status: "UNKNOWN",
      reason: { code: "RPC_ERROR", retry: "transient" },
    });
  });

  it("refuses a LIMIT page with fewer rows than the limit (LIMIT means a full page)", async () => {
    const limit = 2;
    const honest = await listFolder(efsWith({}), docs, { limit });
    if (honest.status !== "PRESENT" || !honest.next) throw new Error("no second page");
    expect(honest.rows).toHaveLength(limit);
    // The same page, one row short, still LIMIT, its tally kept consistent: only the full-page rule refuses it.
    const short = editPage((p) =>
      p["scanStatus"] === 2
        ? { ...p, rows: p.rows.slice(0, 1), selectedSoFar: (p["selectedSoFar"] as bigint) - 1n }
        : p,
    );
    expect(await listFolder(efsWith({ [LIST]: short }), docs, { limit })).toMatchObject({
      status: "UNKNOWN",
      reason: {
        code: "RPC_ERROR",
        retry: "transient",
        detail: "listDirectory returned inconsistent scan metadata",
      },
    });
  });

  it.each([
    ["skip all remaining rows", { rows: [], scanned: 0n, selectedSoFar: 1n }],
    ["end two entries early", { rows: [], scanned: 1n, selectedSoFar: 1n }],
    ["forget the first selection", { selectedSoFar: 3n }],
    ["switch inventory", { inventoryPin: toHex(42, { size: 32 }) }],
    ["shrink the inventory", { rows: [], scanned: 1n, selectedSoFar: 1n, rawTotal: 2n }],
    ["rescan an already selected row", { scanned: 4n }],
  ] as const)("rejects a resumed scan that would %s before Everyone", async (_, delta) => {
    const lens = { principals: [deployment.root.principalId, EVERYONE] };
    const efs = efsWith({
      [LIST]: editPage((p) => (p["startsAtOrigin"] ? p : { ...p, ...delta })),
    });
    const first = await listFolder(efs, docs, { lens, limit: 1 });
    if (first.status !== "PRESENT" || !first.next) throw new Error("no cursor");
    expect(first.rows).toHaveLength(1);
    expect(first.next.continuation).not.toBe("0x");
    // Three rows remain in the same four-entry inventory at this sealed block.
    expect(await listFolder(efs, docs, { lens, cursor: first.next })).toMatchObject({
      status: "UNKNOWN",
      reason: { code: "RPC_ERROR", retry: "transient" },
    });
  });

  it("reserves at least one unread entry when a resumed page returns another cursor", async () => {
    const first = await listFolder(efsWith({}), docs, { limit: 1 });
    if (first.status !== "PRESENT" || !first.next) throw new Error("no cursor");
    // One already selected plus three scanned leaves no candidate for the continuation.
    const efs = efsWith({ [LIST]: editPage((p) => ({ ...p, scanned: 3n })) });
    expect(await listFolder(efs, docs, { limit: 1, cursor: first.next })).toMatchObject({
      status: "UNKNOWN",
      reason: { code: "RPC_ERROR", retry: "transient" },
    });
  });

  it.each([
    { scanStatus: 2 },
    { scanStatus: 3 },
    { scanStatus: 4 },
    { scanned: 3n },
    { rawTotal: 5n },
    { observedCurrent: 0n },
    { frontier: 0n },
    { scopesComplete: false },
    { listingCoverage: 2 },
    { completeFromOrigin: false },
    { startsAtOrigin: false },
  ])("refuses inconsistent page metadata %o before enrichment", async (delta) => {
    let enriched = false;
    const efs = efsWith({
      [LIST]: editPage((p) => ({ ...p, ...delta })),
      [MANY]: (result) => {
        enriched = true;
        return result;
      },
    });
    expect(await listFolder(efs, docs)).toMatchObject({
      status: "UNKNOWN",
      reason: { code: "RPC_ERROR", retry: "transient" },
    });
    expect(enriched).toBe(false);
  });

  it.each(["executionSet", "admissionHighWater"])(
    "checks the page's %s against the pin",
    async (field) => {
      const efs = efsWith({
        [LIST]: editPage((p) => {
          const observed = { ...p.q.observed };
          if (field === "executionSet") observed.executionSet = toHex(42, { size: 32 });
          else observed.admissionHighWater++;
          return {
            ...p,
            q: { ...p.q, observed },
            frontier: observed.admissionHighWater,
            observedCurrent: observed.admissionHighWater,
          };
        }),
      });
      expect(await listFolder(efs, docs)).toMatchObject({
        status: "UNKNOWN",
        reason: { code: "RPC_ERROR" },
      });
    },
  );

  it.each(["admission", "targetKind", "extra selection"])(
    "rejects a same-target Lens attribution with a mismatched %s",
    async (field) => {
      const lens = {
        principals: [toHex(5000, { size: 32 }) as PrincipalId, deployment.root.principalId],
      };
      const efs = efsWith({
        [MANY]: (result) => {
          const abi = lensReaderAbi;
          const functionName = "resolveManyAt";
          const [q, selections] = decodeFunctionResult({ abi, functionName, data: result });
          const changed =
            field === "extra selection"
              ? [...selections, ...selections]
              : selections.map((x) =>
                  field === "admission"
                    ? { ...x, admission: x.admission + 1n }
                    : { ...x, targetKind: x.targetKind + 1 },
                );
          return encodeFunctionResult({ abi, functionName, result: [q, changed] });
        },
      });
      expect(await listFolder(efs, docs, { lens })).toMatchObject({
        status: "UNKNOWN",
        reason: { code: "RPC_ERROR", retry: "transient" },
      });
    },
  );

  it.each(["admission", "targetKind"])(
    "rejects a same-target unnamed row that disagrees with headsAt on %s",
    async (field) => {
      const efs = efsWith({
        [LIST]: editPage((p) => ({
          ...p,
          rows: p.rows.map((raw) => {
            const row = raw as { admission: bigint; targetKind: number };
            const delta =
              field === "admission"
                ? { admission: row.admission + 1n }
                : { targetKind: row.targetKind + 1 };
            return { ...row, name: "0x", rowKind: 4, ...delta };
          }),
        })),
      });
      expect(await listFolder(efs, docs, { limit: 1 })).toMatchObject({
        status: "UNKNOWN",
        reason: { code: "RPC_ERROR", retry: "transient" },
      });
    },
  );

  it("refuses a bulk attribution observed under another index generation", async () => {
    const efs = efsWith({
      [MANY]: (result) => {
        const [q, sels] = decodeFunctionResult({
          abi: lensReaderAbi,
          functionName: "resolveManyAt",
          data: result,
        });
        const observed = { ...q.observed, indexGeneration: q.observed.indexGeneration + 1 };
        return encodeFunctionResult({
          abi: lensReaderAbi,
          functionName: "resolveManyAt",
          result: [{ ...q, observed }, sels],
        });
      },
    });
    expect(await listFolder(efs, docs)).toMatchObject({
      status: "UNKNOWN",
      reason: { code: "RPC_ERROR" },
    });
  });

  it("a frontier at admissions alone cannot vouch for the Everyone join", async () => {
    const lens = { principals: [deployment.root.principalId, EVERYONE] };
    const efs = efsWith({
      [LIST]: editPage((p) =>
        p.startsAtOrigin
          ? { ...p, scopesComplete: false, completeFromOrigin: false, listingCoverage: 2 }
          : p,
      ),
    });
    // Split the four seed rows even in isolation. Other suites can add many public names to this root.
    // Later healthy pages must not repair the missing coverage of the first one.
    let cursor: FolderCursor | undefined;
    for (let i = 0; i < 200; i++) {
      const page = await listFolder(efs, docs, { lens, limit: 2, ...(cursor ? { cursor } : {}) });
      if (page.status === "UNKNOWN" && page.reason.code === "UNFINISHED") {
        cursor = (page.reason as EveryoneUnfinished<FolderCursor>).next;
        expect(cursor).toBeDefined();
        continue;
      }
      if (page.status !== "PRESENT") throw new Error(page.reason.code);
      if (!page.next) {
        expect(i).toBeGreaterThanOrEqual(2);
        expect(page.coverage).toEqual({ state: "PARTIAL", why: "INDEX_PARTIAL" });
        return;
      }
      expect(page.coverage).toEqual({ state: "PARTIAL", why: "MORE_PAGES" });
      cursor = page.next;
    }
    throw new Error("the Everyone listing never ended");
  });

  it("a fresh scan the index can't vouch for is PARTIAL INDEX_PARTIAL, never 'the listing ended'", async () => {
    const efs = efsWith({
      [LIST]: editPage((p) => ({
        ...p,
        scopesComplete: false,
        completeFromOrigin: false,
        listingCoverage: 2,
      })),
    });
    const page = await listFolder(efs, docs);
    expect(page).toMatchObject({
      status: "PRESENT",
      coverage: { state: "PARTIAL", why: "INDEX_PARTIAL" },
    });
    expect(page.status === "PRESENT" && page.rows.length).toBe(4); // the seed's four files
    expect(page.status === "PRESENT" && page.next).toBeUndefined();
  });

  it("an empty page is 'empty' only when COMPLETE: otherwise UNKNOWN, never an empty folder", async () => {
    const efs = efsWith({
      [LIST]: editPage((p) => ({
        ...p,
        rows: [],
        selectedSoFar: 0n,
        scopesComplete: false,
        completeFromOrigin: false,
        listingCoverage: 2,
      })),
    });
    expect(await listFolder(efs, docs)).toMatchObject({
      status: "UNKNOWN",
      reason: { code: "NOT_YET_DECIDABLE" },
    });
  });

  it("an index whose coverage is UNKNOWN is reported as such", async () => {
    const efs = efsWith({
      [LIST]: editPage((p) => ({
        ...p,
        scopesComplete: false,
        completeFromOrigin: false,
        listingCoverage: 1,
      })),
    });
    expect(await listFolder(efs, docs)).toMatchObject({
      status: "PRESENT",
      coverage: { state: "UNKNOWN" },
    });
  });

  it("a reader that claims COMPLETE with more to read is refused", async () => {
    const efs = efsWith({ [LIST]: editPage((p) => ({ ...p, next: "0x01" })) });
    expect(await listFolder(efs, docs)).toMatchObject({
      status: "UNKNOWN",
      reason: { code: "RPC_ERROR" },
    });
  });

  it("a page whose Lens resolution fails, or names another target, is UNKNOWN", async () => {
    const failing = efsWith({ [sel(lensReaderAbi, "resolveManyAt")]: failWith });
    expect((await listFolder(failing, docs)).status).toBe("UNKNOWN");
    const swapped = efsWith({
      [sel(lensReaderAbi, "resolveManyAt")]: (result) => {
        const [q, sels] = decodeFunctionResult({
          abi: lensReaderAbi,
          functionName: "resolveManyAt",
          data: result,
        }) as unknown as [unknown, { target: Hex }[]];
        const moved = sels.map((x) => ({ ...x, target: `0x${"77".repeat(32)}` as Hex }));
        return encodeFunctionResult({
          abi: lensReaderAbi,
          functionName: "resolveManyAt",
          result: [q, moved] as never,
        });
      },
    });
    expect(await listFolder(swapped, docs)).toMatchObject({
      status: "UNKNOWN",
      reason: { code: "RPC_ERROR" },
    });
  });

  it("a follow-up read that sees another basis is read again, and the page says how many times", async () => {
    let left = 1;
    const efs = efsWith({
      [sel(lensReaderAbi, "resolveManyAt")]: (result) => {
        if (left-- <= 0) return result;
        const [q, sels] = decodeFunctionResult({
          abi: lensReaderAbi,
          functionName: "resolveManyAt",
          data: result,
        }) as unknown as [{ status: number }, unknown[]];
        // BASIS_STALE, as anvil's burst mining can make it (tools/anvil-blockhash-repro).
        return encodeFunctionResult({
          abi: lensReaderAbi,
          functionName: "resolveManyAt",
          result: [{ ...q, status: 11 }, sels] as never,
        });
      },
    });
    const page = await listFolder(efs, docs);
    expect(page).toMatchObject({ status: "PRESENT", rereads: 1 });
    expect(page.evidence.attempts.filter((a) => a.outcome === "FAILED")).toHaveLength(1);
    // A clean read carries no count.
    expect(
      "rereads" in (await listFolder(createEfs({ rpcs: [fixture.rpcUrl], deployment }), docs)),
    ).toBe(false);
  });

  it("lookups: a failed heads read is UNKNOWN (never ABSENT_PROVEN), and a selection that skips the Lens law is refused", async () => {
    const HEADS_AT = sel(ledgerViewsAbi, "headsAt");
    expect(
      (await lookupEntry(efsWith({ [HEADS_AT]: failWith }), { folder: docs, name: "readme.txt" }))
        .status,
    ).toBe("UNKNOWN");
    // An endpoint that reports nothing selected while its own heads hold a bound entry.
    const lying = efsWith({
      [HEADS_AT]: (result) => {
        const [, selected, , all, basis] = decodeFunctionResult({
          abi: ledgerViewsAbi,
          functionName: "headsAt",
          data: result,
        }) as unknown as [number, unknown, number, unknown[], unknown];
        return encodeFunctionResult({
          abi: ledgerViewsAbi,
          functionName: "headsAt",
          result: [3, selected, 0, all, basis] as never, // ABSENT_PROVEN
        });
      },
    });
    expect((await lookupEntry(lying, { folder: docs, name: "readme.txt" })).status).toBe("UNKNOWN");
    expect((await resolvePath(lying, { from: root, segments: ["readme.txt"] })).status).toBe(
      "UNKNOWN",
    );
  });

  it("a planner whose reads fail plans nothing: UNKNOWN", async () => {
    const efs = efsWith({ [sel(ledgerViewsAbi, "heads")]: failWith });
    const w = await createWriter(efs, {
      authorizer: { kind: "local", profile: "direct", account: carl },
      journal: memoryJournal(),
    });
    expect(
      await planRemoveEntries(efs, w, { entries: [{ folder: docs, name: "readme.txt" }] }),
    ).toMatchObject({
      status: "UNKNOWN",
    });
  });

  it("a lookup or a path in something that is not a folder is INVALID, never ABSENT_PROVEN", async () => {
    const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
    const file = deployment.seed.files[0]?.headRecordId as RecordId;
    const notFolder: FolderRef = { kind: "folder", directory: file };
    expect(await lookupEntry(efs, { folder: notFolder, name: "x" })).toMatchObject({
      status: "INVALID",
    });
    expect(await resolvePath(efs, { from: notFolder, segments: ["x"] })).toMatchObject({
      status: "INVALID",
      segment: 0,
    });
  });
});

// openObject reads the kind and, in the same batch, the file's HEAD. The kind decides routing, so once an endpoint has
// read it, a HEAD or revision read that then fails on every endpoint still answers FILE, with its open UNKNOWN.
describe("openObject when the file's open fails on every endpoint (fixture)", () => {
  const readme = deployment.seed.files.find((f) => f.name === "readme.txt")?.subjectId as Hex;
  const RESOLVE = sel(lensReaderAbi, "resolve");
  const SUBJECT_INFO = sel(ledgerReadsAbi, "subjectInfo");
  const B = "http://endpoint-b.invalid/";
  /** Two endpoints, both the fixture chain, each with its own edits; counts each endpoint's HEAD calls. */
  const twoEndpoints = (a: Record<Hex, Edit>, b: Record<Hex, Edit>) => {
    const heads = { a: 0, b: 0 };
    const fetch: FetchLike = (url, init) => {
      const which = url === B ? "b" : "a";
      if (String(init.body ?? "").includes(RESOLVE.slice(2))) heads[which] += 1;
      return tampered(which === "b" ? b : a)(fixture.rpcUrl, init);
    };
    return { efs: createEfs({ rpcs: [fixture.rpcUrl, B], deployment, fetch }), heads };
  };
  const headDown: Record<Hex, Edit> = { [RESOLVE]: failWith };

  it("the kind is read, the HEAD fails everywhere: FILE with its creator, open UNKNOWN", async () => {
    const { efs, heads } = twoEndpoints(headDown, headDown);
    const o = await openObject(efs, readme);
    if (o.status !== "FILE") throw new Error(o.status);
    expect(o.file).toEqual({ kind: "file", subject: readme.toLowerCase() });
    expect(o.creator).toMatch(/^0x[0-9a-f]{64}$/);
    expect(o.open).toMatchObject({ kind: "efs.open", status: "UNKNOWN" });
    expect(heads.a).toBeGreaterThan(0);
    expect(heads.b).toBeGreaterThan(0); // failover reached the second endpoint before giving up
    // The same file on an honest client opens, with the same creator.
    const honest = await openObject(createEfs({ rpcs: [fixture.rpcUrl], deployment }), readme);
    expect(honest.status === "FILE" && [honest.creator, honest.open.status]).toEqual([
      o.creator,
      "PRESENT",
    ]);
  });

  // Only a failure a healthy endpoint can have keeps the kind; a reply that failed validation drops it.
  const malformed: Edit = () => "0x1234" as Hex;
  const RECORD = sel(ledgerReadsAbi, "record");
  // openObject's kind probe and the revision read are both LedgerReads.record: the probe asks about the file's subject
  // id, which is no record (ABSENT_PROVEN), the revision read about a record that exists (PRESENT).
  const recordStatus = (result: Hex): number =>
    Number(
      (
        decodeFunctionResult({
          abi: ledgerReadsAbi,
          functionName: "record",
          data: result,
        }) as unknown as [number]
      )[0],
    );
  const onRevisionRead =
    (edit: Edit): Edit =>
    (result) =>
      recordStatus(result) === 2 ? edit(result) : result;
  const onKindProbe =
    (edit: Edit): Edit =>
    (result) =>
      recordStatus(result) === 3 ? edit(result) : result;
  const staleHead: Edit = (result) => {
    const [q, selection] = decodeFunctionResult({
      abi: lensReaderAbi,
      functionName: "resolve",
      data: result,
    }) as unknown as [Record<string, unknown>, unknown];
    return encodeFunctionResult({
      abi: lensReaderAbi,
      functionName: "resolve",
      result: [{ ...q, status: 11 }, selection] as never, // BASIS_STALE
    }) as Hex;
  };
  const only = (edits: Record<Hex, Edit>) =>
    createEfs({ rpcs: [fixture.rpcUrl], deployment, fetch: tampered(edits) });

  it("a malformed HEAD on the only endpoint: UNKNOWN (an endpoint caught sending a bad reply is not consistent)", async () => {
    expect((await openObject(only({ [RESOLVE]: malformed }), readme)).status).toBe("UNKNOWN");
  });

  it("a malformed HEAD on one endpoint and a HEAD error on the other: the healthy one's kind is kept", async () => {
    const { efs } = twoEndpoints({ [RESOLVE]: malformed }, headDown);
    const o = await openObject(efs, readme);
    expect(o.status === "FILE" && o.open.status).toBe("UNKNOWN");
  });

  it("a HEAD read at a different basis (BASIS_STALE) everywhere keeps the kind: FILE, open UNKNOWN", async () => {
    const o = await openObject(only({ [RESOLVE]: staleHead }), readme);
    expect(o.status === "FILE" && o.open).toMatchObject({ status: "UNKNOWN" });
  });

  it("the revision read: a JSON-RPC error keeps the kind, a malformed reply drops it", async () => {
    const erring = await openObject(only({ [RECORD]: onRevisionRead(failWith) }), readme);
    expect(erring.status === "FILE" && erring.open.status).toBe("UNKNOWN");
    expect((await openObject(only({ [RECORD]: onRevisionRead(malformed) }), readme)).status).toBe(
      "UNKNOWN",
    );
  });

  it("the kind itself can't be read anywhere: the whole answer is UNKNOWN", async () => {
    const down: Record<Hex, Edit> = { [RECORD]: onKindProbe(failWith), [RESOLVE]: failWith };
    const { efs } = twoEndpoints(down, down);
    expect((await openObject(efs, readme)).status).toBe("UNKNOWN");
  });

  it("endpoints that disagree on the creator keep no kind: the whole answer is UNKNOWN", async () => {
    const otherCreator: Edit = (result) => {
      const [st, x] = decodeFunctionResult({
        abi: ledgerReadsAbi,
        functionName: "subjectInfo",
        data: result,
      }) as unknown as [number, bigint, Hex];
      return encodeFunctionResult({
        abi: ledgerReadsAbi,
        functionName: "subjectInfo",
        result: [st, x, `0x${"77".repeat(32)}`] as never,
      }) as Hex;
    };
    const { efs } = twoEndpoints({ ...headDown, [SUBJECT_INFO]: otherCreator }, headDown);
    expect((await openObject(efs, readme)).status).toBe("UNKNOWN");
  });
});
