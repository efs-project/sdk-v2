// SPDX-License-Identifier: MIT
// Other locations of a file's bytes, as a read of its own (F2): otherLocations lists the digest list's locations in
// the order a whole-file read tries them, with who published each, and a coverage in FolderCoverage's shape. Not
// COMPLETE never means "no other location", and a reply that drops or swaps an entry is the endpoint's fault, never a
// shorter list. Each test makes its own file. Accounts 89, 90, 92 and 93 of anvil's public development mnemonic.
import { readFileSync } from "node:fs";
import {
  decodeFunctionData,
  decodeFunctionResult,
  encodeFunctionData,
  encodeFunctionResult,
  sha256,
  toHex,
} from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { ACTION, createWriter, memoryJournal } from "../../src/actions/index.ts";
import type { FetchLike } from "../../src/chain/rpc.ts";
import { createEfs, type Efs, EVERYONE } from "../../src/client.ts";
import { encode } from "../../src/content/codec.ts";
import { type Address, type Hex, type PrincipalId, ZERO_WORD } from "../../src/core/hex.ts";
import { type OpenedFile, openFile } from "../../src/files/bytes.ts";
import { planCreateFile } from "../../src/files/entries.ts";
import { planAddLocation } from "../../src/files/location.ts";
import { digestValue, MAX_SIBLINGS, otherLocations } from "../../src/files/siblings.ts";
import { indexAbi, ledgerAbi, ledgerReadsAbi, ledgerViewsAbi } from "../../src/generated/abis.ts";
import { recordId } from "../../src/protocol/keys.ts";
import { sel, tampered, tamperedCalls } from "./tamper.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8"));
const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
const MN = "test test test test test test test test test test test junk";
const alice = mnemonicToAccount(MN, { addressIndex: 89 });
const bob = mnemonicToAccount(MN, { addressIndex: 90 });
const dave = mnemonicToAccount(MN, { addressIndex: 92 });
const carol = mnemonicToAccount(MN, { addressIndex: 93 });
const CID = "ipfs://bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy";
const run = `${Date.now()} ${Math.random()}`;

async function rpc(method: string, params: unknown[] = []): Promise<unknown> {
  const res = await fetch(fixture.rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return ((await res.json()) as { result?: unknown }).result;
}
/** One eth_call on the honest node, decoded. */
async function call<T>(to: Hex, abi: readonly unknown[], functionName: string, args: unknown[]) {
  const data = encodeFunctionData({ abi: abi as never, functionName, args } as never);
  const out = (await rpc("eth_call", [{ to, data }, "latest"])) as Hex;
  return decodeFunctionResult({ abi: abi as never, functionName, data: out } as never) as T;
}

type W = Awaited<ReturnType<typeof createWriter>>;
const writer = async (a: typeof alice) => {
  await rpc("anvil_setBalance", [a.address, toHex(10n ** 20n)]);
  return createWriter(efs, {
    authorizer: { kind: "local", profile: "direct", account: a },
    journal: memoryJournal(),
  });
};
/** Publish `locator` for `bytes`; the block the save is visible at. */
const add = async (w: W, bytes: Uint8Array, locator: string) => {
  const p = await planAddLocation(efs, w, {
    content: {
      kind: "external",
      length: BigInt(bytes.length),
      sha256: sha256(bytes),
      locator,
      verify: false,
    },
  });
  if (p.status !== "PLANNED") throw new Error(p.status);
  const done = await w.runSequence(p.parts);
  expect(done.state).toBe("COMPLETE");
  return done.visibleAt as { blockNumber: bigint; blockHash: Hex };
};
/** The files-external/1 record id planAddLocation publishes for `locator` (no media type). */
const externalId = (bytes: Uint8Array, locator: string): Hex => {
  const sentinel = recordId(
    efs.deployment.typeIds["files-bytes/1"] as Hex,
    encode.chunk(new Uint8Array()),
  );
  const body = encode.external(sentinel, BigInt(bytes.length), sha256(bytes), locator);
  return recordId(efs.deployment.typeIds["files-external/1"] as Hex, body);
};

let wa: W;
let wb: W;
let wc: W;
let wd: W;
let A: PrincipalId;
let B: PrincipalId;
let C: PrincipalId;
let D: PrincipalId;
let made = 0;
/** A fresh file of Alice's (inline, so it has no descriptor of its own), with bytes no other test uses. */
const newFile = async (): Promise<{ file: OpenedFile; bytes: Uint8Array }> => {
  made += 1;
  const bytes = new TextEncoder().encode(`other-locations ${run} #${made}`);
  const p = await planCreateFile(efs, wa, {
    folder: { kind: "home", address: alice.address.toLowerCase() as Address },
    name: `located-${made}.txt`,
    content: bytes,
  });
  if (p.status !== "PLANNED") throw new Error(p.status);
  expect((await wa.runSequence(p.parts)).state).toBe("COMPLETE");
  const o = await openFile(efs, p.review.file, { lens: { principals: [A] } });
  if (o.status !== "PRESENT") throw new Error(o.status);
  return { file: o.file, bytes };
};
const uris = (r: Awaited<ReturnType<typeof otherLocations>>) => {
  if (r.status !== "PRESENT") throw new Error(r.status);
  return r.locations.map((l) => l.location.uri);
};

/** Two endpoints, A through `liar` and B honest; and the liar alone. */
const twoEndpoints = (liar: FetchLike) => {
  const BURL = "http://endpoint-b.invalid/";
  const calls = { a: 0, b: 0 };
  const fetch: FetchLike = (url, init) => {
    const which = url === BURL ? "b" : "a";
    calls[which] += 1;
    return which === "a"
      ? liar(fixture.rpcUrl, init)
      : (globalThis.fetch(fixture.rpcUrl, init as RequestInit) as never);
  };
  return {
    two: createEfs({ rpcs: [fixture.rpcUrl, BURL], deployment, fetch }),
    alone: createEfs({ rpcs: [fixture.rpcUrl], deployment, fetch: liar }),
    calls,
  };
};

beforeAll(async () => {
  [wa, wb, wc, wd] = await Promise.all([writer(alice), writer(bob), writer(carol), writer(dave)]);
  A = wa.principal;
  B = wb.principal;
  C = wc.principal;
  D = wd.principal;
}, 120_000);

describe("otherLocations", () => {
  it("none yet: PRESENT, no locations, COMPLETE", async () => {
    const { file } = await newFile();
    const r = await otherLocations(efs, file, { lens: { principals: [A] } });
    expect(r).toMatchObject({ kind: "efs.otherLocations", status: "PRESENT", locations: [] });
    if (r.status === "PRESENT") expect(r.coverage).toEqual({ state: "COMPLETE" });
  }, 60_000);

  it("your own planAddLocation reads back at its block, with you as its publisher", async () => {
    const { file, bytes } = await newFile();
    const at = await add(wa, bytes, "https://alice.example/located.txt");
    const r = await otherLocations(efs, file, { lens: { principals: [A] }, atLeast: at });
    if (r.status !== "PRESENT") throw new Error(r.status);
    expect(r.basis.blockNumber).toBeGreaterThanOrEqual(at.blockNumber);
    expect(r.coverage).toEqual({ state: "COMPLETE" });
    expect(r.locations).toEqual([
      {
        location: expect.objectContaining({
          scheme: "https",
          uri: "https://alice.example/located.txt",
        }),
        publisher: A,
      },
    ]);
  }, 60_000);

  it("someone outside the Lens: only a carrier locator, marked stranger; inside the Lens, every one in Lens order", async () => {
    const { file, bytes } = await newFile();
    await add(wa, bytes, "https://alice.example/located.txt");
    await add(wb, bytes, "https://bob.example/located.txt");
    const at = await add(wb, bytes, CID);
    const outside = await otherLocations(efs, file, { lens: { principals: [A] }, atLeast: at });
    if (outside.status !== "PRESENT") throw new Error(outside.status);
    expect(
      outside.locations.map((l) => [l.location.uri, l.publisher, l.stranger ?? false]),
    ).toEqual([
      ["https://alice.example/located.txt", A, false],
      [CID, B, true],
    ]);
    expect(outside.locations.map((l) => l.fromEveryone ?? false)).toEqual([false, true]);
    // The token changes nothing here: the digest list is everyone's already, its strangers listed after the Lens.
    const withToken = await otherLocations(efs, file, {
      lens: { principals: [A, EVERYONE] },
      atLeast: at,
    });
    expect(withToken.status === "PRESENT" && withToken.locations).toEqual(outside.locations);
    const inside = await otherLocations(efs, file, { lens: { principals: [A, B] }, atLeast: at });
    if (inside.status !== "PRESENT") throw new Error(inside.status);
    expect(inside.locations.map((l) => [l.location.uri, l.publisher, l.stranger ?? false])).toEqual(
      [
        ["https://alice.example/located.txt", A, false],
        ["https://bob.example/located.txt", B, false],
        [CID, B, false],
      ],
    );
  }, 60_000);

  it("two Lens authors who are not the file's author: Lens order, not age, puts one first", async () => {
    const { file, bytes } = await newFile();
    await add(wb, bytes, "https://bob.example/older.txt");
    const at = await add(wc, bytes, "https://carol.example/newer.txt");
    const lensCB = await otherLocations(efs, file, {
      lens: { principals: [A, C, B] },
      atLeast: at,
    });
    expect(uris(lensCB)).toEqual([
      "https://carol.example/newer.txt",
      "https://bob.example/older.txt",
    ]);
    const lensBC = await otherLocations(efs, file, {
      lens: { principals: [A, B, C] },
      atLeast: at,
    });
    expect(uris(lensBC)).toEqual([
      "https://bob.example/older.txt",
      "https://carol.example/newer.txt",
    ]);
  }, 60_000);

  it("an on-chain copy someone else published comes first, read through the client's own RPC", async () => {
    const { file, bytes } = await newFile();
    await add(wa, bytes, "https://alice.example/first.txt");
    // Bob's file of the same bytes, with a media type: a files-content/1 descriptor (chunk layout), not inline.
    const p = await planCreateFile(efs, wb, {
      folder: { kind: "home", address: bob.address.toLowerCase() as Address },
      name: `copy-${made}.txt`,
      content: bytes,
      mediaType: "text/plain",
    });
    if (p.status !== "PLANNED") throw new Error(p.status);
    const done = await wb.runSequence(p.parts);
    expect(done.state).toBe("COMPLETE");
    const r = await otherLocations(efs, file, {
      lens: { principals: [A] },
      atLeast: done.visibleAt as { blockNumber: bigint; blockHash: Hex },
    });
    if (r.status !== "PRESENT") throw new Error(r.status);
    expect(r.locations).toHaveLength(2);
    expect(r.locations[0]).toEqual({
      location: expect.objectContaining({ scheme: "ledger" }),
      publisher: B,
      onLedger: { layout: "chunk", root: expect.stringMatching(/^0x[0-9a-f]{64}$/) },
      fromEveryone: true, // by B, not one of the Lens's listed authors: not a stranger's (no gateway), but not the Lens's
    });
    expect(r.locations[1]?.location.uri).toBe("https://alice.example/first.txt");
  }, 60_000);

  it("a location whose every publication was withdrawn: listed last, marked withdrawn", async () => {
    const { file, bytes } = await newFile();
    const gone = "https://bob.example/withdrawn.txt";
    await add(wb, bytes, gone);
    // The withdrawn record's admission: the digest list's entries are admission ordinals.
    const value = digestValue(sha256(bytes));
    const d = efs.deployment;
    const family = d.index.digestFamily;
    const [, ordinals] = await call<[number, readonly bigint[], boolean]>(
      d.index.address as Hex,
      indexAbi,
      "postingSliceOf",
      [family, ZERO_WORD, 0, value, 0, 1],
    );
    const ordinal = ordinals[0] as bigint;
    const [, row] = await call<[number, { a: Hex }]>(
      d.readers.ledgerReads as Hex,
      ledgerReadsAbi,
      "admission",
      [d.ledger, ordinal],
    );
    expect(row.a.toLowerCase()).toBe(externalId(bytes, gone));
    const plan = await wb.planActions({
      actions: [
        {
          kind: ACTION.WITHDRAW,
          typeId: ZERO_WORD,
          bodyHashOrRecordId: ZERO_WORD,
          purpose: ZERO_WORD,
          subject: ZERO_WORD,
          role: ZERO_WORD,
          target: toHex(ordinal, { size: 32 }),
          expectedRevision: 0n,
          saltOrStrength: ZERO_WORD,
        },
      ],
      bodies: ["0x"],
      effects: [{ code: "test.withdraw", args: {} }],
    });
    if (plan.status !== "PLANNED") throw new Error(plan.status);
    expect((await wb.run(plan.plan)).reconcile).toMatchObject({ outcome: "COMMITTED" });
    const at = await add(wb, bytes, "https://bob.example/kept.txt");
    const r = await otherLocations(efs, file, { lens: { principals: [A, B] }, atLeast: at });
    if (r.status !== "PRESENT") throw new Error(r.status);
    expect(r.locations.map((l) => [l.location.uri, l.withdrawn ?? false])).toEqual([
      ["https://bob.example/kept.txt", false],
      [gone, true],
    ]);
  }, 60_000);

  it("more entries than one read scans: the oldest and newest halves, PARTIAL LIMIT", async () => {
    const { file, bytes } = await newFile();
    const n = MAX_SIBLINGS + 1;
    let at = { blockNumber: 0n, blockHash: ZERO_WORD as Hex };
    for (let i = 0; i < n; i++) at = await add(wd, bytes, `https://dave.example/n${i}`);
    const r = await otherLocations(efs, file, { lens: { principals: [A, D] }, atLeast: at });
    if (r.status !== "PRESENT") throw new Error(r.status);
    expect(r.coverage).toEqual({
      state: "PARTIAL",
      why: "LIMIT",
      listed: n,
      oldest: MAX_SIBLINGS / 2,
      newest: MAX_SIBLINGS / 2,
    });
    const half = MAX_SIBLINGS / 2;
    const want = [...Array(n).keys()]
      .filter((i) => i < half || i >= n - half)
      .map((i) => `https://dave.example/n${i}`);
    expect(uris(r)).toEqual(want);
    // the scan is a raisable default: one more entry reads the whole list, COMPLETE
    const all = await otherLocations(efs, file, {
      lens: { principals: [A, D] },
      atLeast: at,
      scan: n,
    });
    if (all.status !== "PRESENT") throw new Error(all.status);
    expect(all.coverage).toEqual({ state: "COMPLETE" });
    expect(uris(all)).toEqual([...Array(n).keys()].map((i) => `https://dave.example/n${i}`));
    // and a smaller one reads less: the oldest two and the newest one
    const few = await otherLocations(efs, file, {
      lens: { principals: [A, D] },
      atLeast: at,
      scan: 3,
    });
    if (few.status !== "PRESENT") throw new Error(few.status);
    expect(uris(few)).toEqual([0, 1, n - 1].map((i) => `https://dave.example/n${i}`));
    await expect(otherLocations(efs, file, { scan: 0 })).rejects.toThrow(/at least 1/);
  }, 180_000);

  it("the index's word on the list is the coverage: INDEX_PARTIAL, or UNKNOWN when it does not vouch", async () => {
    const { file, bytes } = await newFile();
    await add(wa, bytes, "https://alice.example/located.txt");
    const HEAD = sel(indexAbi, "postingHeadOf");
    // The first word of postingHeadOf's reply is the index's Coverage (1 UNKNOWN, 2 PARTIAL, 3 COMPLETE).
    const saying = (coverage: number) =>
      createEfs({
        rpcs: [fixture.rpcUrl],
        deployment,
        fetch: tampered({
          [HEAD]: (r) => `0x${coverage.toString(16).padStart(64, "0")}${r.slice(66)}` as Hex,
        }),
      });
    const lens = { lens: { principals: [A] } };
    const partial = await otherLocations(saying(2), file, lens);
    if (partial.status !== "PRESENT") throw new Error(partial.status);
    expect(partial.coverage).toEqual({ state: "PARTIAL", why: "INDEX_PARTIAL" });
    expect(uris(partial)).toContain("https://alice.example/located.txt");
    const unknown = await otherLocations(saying(1), file, lens);
    expect(unknown).toMatchObject({
      status: "PRESENT",
      coverage: { state: "UNKNOWN", reason: { code: "NOT_YET_DECIDABLE" } },
    });
  }, 60_000);

  describe("a reply that drops or swaps an entry is the endpoint's fault, never a shorter list", () => {
    let file: OpenedFile;
    let bytes: Uint8Array;
    const mine = "https://alice.example/liar.txt";
    // Built per call: A is only known once the outer beforeAll has run.
    const lens = () => ({ lens: { principals: [A] } });
    /** PRESENT with Alice's location, on the honest endpoint after the liar; UNKNOWN with the liar alone. */
    const failsOver = async (liar: FetchLike, alone = "UNKNOWN") => {
      const e = twoEndpoints(liar);
      const r = await otherLocations(e.two, file, lens());
      expect(r).toMatchObject({ status: "PRESENT", coverage: { state: "COMPLETE" } });
      expect(uris(r)).toEqual([mine]);
      expect(e.calls.b).toBeGreaterThan(0);
      expect(await otherLocations(e.alone, file, lens())).toMatchObject({ status: alone });
    };
    beforeAll(async () => {
      ({ file, bytes } = await newFile());
      await add(wa, bytes, mine);
    }, 60_000);

    it("a record the endpoint calls absent", async () => {
      const RECORD = sel(ledgerReadsAbi, "record");
      const id = externalId(bytes, mine);
      await failsOver(
        tamperedCalls((data, result) => {
          if (!data.startsWith(RECORD)) return null;
          const [, asked] = decodeFunctionData({ abi: ledgerReadsAbi, data }).args as readonly [
            Hex,
            Hex,
          ];
          if (asked.toLowerCase() !== id) return null;
          const [, header, , rest] = decodeFunctionResult({
            abi: ledgerReadsAbi,
            functionName: "record",
            data: result,
          }) as unknown as readonly [number, { length: number }, Hex, unknown];
          return encodeFunctionResult({
            abi: ledgerReadsAbi,
            functionName: "record",
            result: [3, { ...header, length: 0 }, "0x", rest] as never,
          });
        }),
      );
    }, 60_000);

    it("a record header that is not PRESENT", async () => {
      const RECORDS = sel(ledgerViewsAbi, "records");
      await failsOver(
        tamperedCalls((data, result) => {
          if (!data.startsWith(RECORDS)) return null;
          const [st, hs, b] = decodeFunctionResult({
            abi: ledgerViewsAbi,
            functionName: "records",
            data: result,
          }) as unknown as readonly [readonly number[], readonly unknown[], unknown];
          return encodeFunctionResult({
            abi: ledgerViewsAbi,
            functionName: "records",
            result: [st.map(() => 3), hs, b] as never,
          });
        }),
      );
    }, 60_000);

    /** Every admission() reply names `swapTo` as its record. */
    const swappingTo = (swapTo: Hex) => {
      const ADMISSION = sel(ledgerReadsAbi, "admission");
      return tamperedCalls((data, result) => {
        if (!data.startsWith(ADMISSION)) return null;
        const [st, row, ...rest] = decodeFunctionResult({
          abi: ledgerReadsAbi,
          functionName: "admission",
          data: result,
        }) as unknown as readonly [number, { a: Hex }, ...unknown[]];
        return encodeFunctionResult({
          abi: ledgerReadsAbi,
          functionName: "admission",
          result: [st, { ...row, a: swapTo }, ...rest] as never,
        });
      });
    };

    it("an entry swapped for a location of other bytes (filed under another digest)", async () => {
      const other = new TextEncoder().encode(`other-locations ${run} other bytes`);
      const otherLocator = "https://bob.example/other-bytes.txt";
      await add(wb, other, otherLocator);
      await failsOver(swappingTo(externalId(other, otherLocator)));
    }, 60_000);

    it("an entry swapped for an on-chain copy of other bytes", async () => {
      const other = new TextEncoder().encode(`other-locations ${run} other on-chain bytes`);
      const p = await planCreateFile(efs, wb, {
        folder: { kind: "home", address: bob.address.toLowerCase() as Address },
        name: `other-copy-${made}.txt`,
        content: other,
        mediaType: "text/plain",
      });
      if (p.status !== "PLANNED") throw new Error(p.status);
      expect((await wb.runSequence(p.parts)).state).toBe("COMPLETE");
      const o = await openFile(efs, p.review.file, { lens: { principals: [B] } });
      if (o.status !== "PRESENT") throw new Error(o.status);
      const descriptor = o.file.locations[0]?.descriptor as Hex;
      expect(descriptor).toMatch(/^0x[0-9a-f]{64}$/);
      await failsOver(swappingTo(descriptor));
    }, 60_000);

    it("a live index that is not the deployment's: the next endpoint; INVALID only when no endpoint says otherwise", async () => {
      const INDEX = sel(ledgerAbi, "index");
      await failsOver(
        tampered({ [INDEX]: () => `0x${"00".repeat(12)}${"ab".repeat(20)}` as Hex }),
        "INVALID",
      );
    }, 60_000);
  });

  it("a deployment that keeps no digest list: INVALID, never PRESENT with no locations", async () => {
    const { file } = await newFile();
    const families = (deployment.index.families as { kind: number }[]).filter((f) => f.kind !== 15);
    const none: Efs = createEfs({
      rpcs: [fixture.rpcUrl],
      deployment: { ...deployment, index: { ...deployment.index, families } },
    });
    expect(await otherLocations(none, file)).toMatchObject({
      kind: "efs.otherLocations",
      status: "INVALID",
      reason: { code: "UNSUPPORTED_PROFILE", retry: "never" },
    });
  }, 60_000);
});
