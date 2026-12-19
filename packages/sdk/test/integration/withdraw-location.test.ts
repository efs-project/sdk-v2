// SPDX-License-Identifier: MIT
// planWithdrawLocation (v1 parity gap 10, "Remove a location"): a writer withdraws the files-external/1 record they
// published first, by its id or by the admission that published it, in one WITHDRAW. Refused, never planned: someone
// else's publication (NOT_YOURS), a location you didn't publish first, a reuse included (NOT_FIRST_PUBLISHER, with a
// sentence that is true for whoever reads it), one already withdrawn (ALREADY_WITHDRAWN), anything that is not a
// location (NOT_A_LOCATION). The review says how many other publications keep it listed, which is the rule
// otherLocations marks `withdrawn` by. Adding a location you withdrew is planned, but its review warns that the new
// publication can't be withdrawn (PM ruling, 2026-12-04). An endpoint that lies about who published, or contradicts
// itself, is skipped for the next, and alone gives UNKNOWN: never a plan on its word, never a wrong refusal. Accounts
// 120 to 123 of anvil's public development mnemonic (used by no other test file).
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
import type { AdvisoryWriter } from "../../src/actions/advisory.ts";
import { ACTION, createWriter, memoryJournal } from "../../src/actions/index.ts";
import type { FetchLike } from "../../src/chain/rpc.ts";
import { createEfs, type Efs } from "../../src/client.ts";
import { encode } from "../../src/content/codec.ts";
import { type Address, type Hex, type PrincipalId, ZERO_WORD } from "../../src/core/hex.ts";
import type { OpenedFile } from "../../src/files/bytes.ts";
import { planCreateFile } from "../../src/files/entries.ts";
import {
  planAddLocation,
  planWithdrawLocation,
  type WithdrawLocationPlanResult,
} from "../../src/files/location.ts";
import { otherLocations } from "../../src/files/siblings.ts";
import { ledgerReadsAbi } from "../../src/generated/abis.ts";
import { recordId } from "../../src/protocol/keys.ts";
import { sel, tamperedCalls } from "./tamper.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8"));
const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
const d = efs.deployment;
const MN = "test test test test test test test test test test test junk";
const alice = mnemonicToAccount(MN, { addressIndex: 120 });
const bob = mnemonicToAccount(MN, { addressIndex: 121 });
const carol = mnemonicToAccount(MN, { addressIndex: 122 });
const dave = mnemonicToAccount(MN, { addressIndex: 123 });
const run = `${Date.now()} ${Math.random()}`;
const NOT_FIRST =
  "you didn't publish this location first; if you reused it, removing a reuse isn't supported yet";
/** NOT_FIRST_PUBLISHER for a later publication of your own, your first one (admission n) still live. */
const laterOfYours = (n: bigint) =>
  `That's a later publication of yours; withdraw your first one (admission ${n}).`;
/** NOT_FIRST_PUBLISHER for a later publication of your own, your first one (admission n) withdrawn already. */
const laterOfYoursFirstWithdrawn = (n: bigint) =>
  `That's a later publication of yours; your first one (admission ${n}) is already withdrawn, and withdrawing a later one isn't supported yet.`;
/** planAddLocation's review notice for a location you published first and withdrew. */
const WITHDRAWN_BEFORE = {
  code: "WITHDRAWN_BEFORE",
  text: "You withdrew this location before. Adding it again can't be withdrawn later.",
};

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
type At = { blockNumber: bigint; blockHash: Hex };
/** planAddLocation of `locator` for `bytes`, without reading the location. */
const planAdd = (
  w: { readonly principal: PrincipalId } & AdvisoryWriter,
  bytes: Uint8Array,
  locator: string,
  o: { atLeast?: At } = {},
  e: Efs = efs,
) =>
  planAddLocation(
    e,
    w,
    {
      content: {
        kind: "external",
        length: BigInt(bytes.length),
        sha256: sha256(bytes),
        locator,
        verify: false,
      },
    },
    o,
  );
/** Publish `locator` for `bytes` (planAddLocation); the block the save is visible at. */
const add = async (w: W, bytes: Uint8Array, locator: string): Promise<At> => {
  const p = await planAdd(w, bytes, locator);
  if (p.status !== "PLANNED") throw new Error(p.status);
  const done = await w.runSequence(p.parts);
  expect(done.state).toBe("COMPLETE");
  return done.visibleAt as At;
};
/** The files-external/1 record id planAddLocation publishes for `locator` (no media type). */
const externalId = (bytes: Uint8Array, locator: string): Hex => {
  const body = encode.external(EMPTY_CHUNK, BigInt(bytes.length), sha256(bytes), locator);
  return recordId(d.typeIds["files-external/1"] as Hex, body);
};
/** The empty chunk every external descriptor references: a files-bytes/1 record, not a location. */
const EMPTY_CHUNK = recordId(d.typeIds["files-bytes/1"] as Hex, encode.chunk(new Uint8Array()));

/** A record's header on the honest node. */
const headerOf = async (id: Hex) => {
  const [st, h] = await call<
    [number, { typeId: Hex; firstAdmission: bigint; occurrences: bigint }]
  >(d.readers.ledgerReads as Hex, ledgerReadsAbi, "record", [d.ledger, id]);
  return { st, ...h };
};
type Row = { kind: number; publication: bigint; withdrawn: boolean; a: Hex };
/** Every admission row from `from` on (the honest node), with its ordinal. */
const rowsFrom = async (from: bigint): Promise<{ ordinal: bigint; row: Row }[]> => {
  const out: { ordinal: bigint; row: Row }[] = [];
  let at = from;
  for (;;) {
    const [rows, next] = await call<[readonly Row[], bigint]>(
      d.readers.ledgerReads as Hex,
      ledgerReadsAbi,
      "admissions",
      [d.ledger, at, 64],
    );
    for (const [i, row] of rows.entries()) out.push({ ordinal: at + BigInt(i), row });
    if (rows.length === 0 || next <= at) return out;
    at = next;
  }
};
/** The publication that admission `ordinal` belongs to (the honest node). */
const publicationOf = async (ordinal: bigint): Promise<bigint> => {
  const [, row] = await call<[number, Row]>(
    d.readers.ledgerReads as Hex,
    ledgerReadsAbi,
    "admission",
    [d.ledger, ordinal],
  );
  return BigInt(row.publication);
};
/** The admissions (PUBLISH or REUSE) of record `id`, oldest first. */
const admissionsOf = async (id: Hex): Promise<{ ordinal: bigint; kind: number }[]> => {
  const h = await headerOf(id);
  return (await rowsFrom(h.firstAdmission))
    .filter((x) => (x.row.kind === 1 || x.row.kind === 2) && x.row.a.toLowerCase() === id)
    .map((x) => ({ ordinal: x.ordinal, kind: x.row.kind }));
};
/** A raw REUSE of record `id` by `w` (no planner makes one): its admission. */
const reuse = async (w: W, id: Hex): Promise<bigint> => {
  const plan = await w.planActions({
    actions: [
      {
        kind: ACTION.REUSE,
        typeId: d.typeIds["files-external/1"] as Hex,
        bodyHashOrRecordId: id,
        purpose: ZERO_WORD,
        subject: ZERO_WORD,
        role: ZERO_WORD,
        target: ZERO_WORD,
        expectedRevision: 0n,
        saltOrStrength: ZERO_WORD,
      },
    ],
    bodies: ["0x"],
    effects: [{ code: "test.reuse", args: {} }],
  });
  if (plan.status !== "PLANNED") throw new Error(plan.status);
  expect((await w.run(plan.plan)).reconcile).toMatchObject({ outcome: "COMMITTED" });
  const mine = (await admissionsOf(id)).filter((x) => x.kind === ACTION.REUSE);
  return (mine[mine.length - 1] as { ordinal: bigint }).ordinal;
};
/** A file of these bytes, as otherLocations takes it (no location of its own, no author). */
const fileOf = (bytes: Uint8Array): OpenedFile => ({
  file: ZERO_WORD as OpenedFile["file"],
  revision: ZERO_WORD as OpenedFile["revision"],
  author: null,
  revisionPublisher: `0x${"0".repeat(64)}` as never,
  size: BigInt(bytes.length),
  sha256: sha256(bytes),
  layout: "inline",
  locations: [],
});
let made = 0;
const newBytes = (): Uint8Array => {
  made += 1;
  return new TextEncoder().encode(`withdraw-location ${run} #${made}`);
};
const refused = (r: WithdrawLocationPlanResult) => {
  if (r.status !== "REFUSED") throw new Error(`not refused: ${r.status}`);
  return r;
};

let wa: W;
/**
 * Alice on another device (its own journal): a writer holds back the same publication from one journal until the
 * first is final (ALREADY_ATTEMPTED, LIMITATIONS.md "Plan-time reuse"), so her repeat publications go from here.
 */
let wa2: W;
let wb: W;
let wc: W;
let wd: W;
let A: PrincipalId;
let B: PrincipalId;

beforeAll(async () => {
  [wa, wb, wc, wd] = await Promise.all([writer(alice), writer(bob), writer(carol), writer(dave)]);
  wa2 = await writer(alice);
  A = wa.principal;
  B = wb.principal;
}, 120_000);

describe("planWithdrawLocation", () => {
  it("your own location, by its id or its admission: one WITHDRAW of your first publication; nothing else keeps it listed, so otherLocations lists it last, withdrawn", async () => {
    const bytes = newBytes();
    const gone = "https://alice.example/gone.txt";
    const at = await add(wa, bytes, gone);
    const id = externalId(bytes, gone);
    const [first] = await admissionsOf(id);
    const ordinal = (first as { ordinal: bigint }).ordinal;

    const byId = await planWithdrawLocation(efs, wa, { descriptor: id }, { atLeast: at });
    if (byId.status !== "PLANNED") throw new Error(JSON.stringify(byId));
    expect(byId.review).toEqual({
      kind: "efs.withdrawLocationReview",
      descriptor: id,
      admission: ordinal,
      scheme: "https",
      locator: gone,
      size: BigInt(bytes.length),
      sha256: sha256(bytes),
      mediaType: "",
      author: A,
      keptListedBy: 0,
      parts: 1,
      prompts: { sequential: 1, atomicBatch: 1 },
      gas: { perPart: [expect.any(Number)], schedule: expect.any(String) },
    });
    expect(byId.parts).toHaveLength(1);
    expect(byId.parts[0]?.actions).toEqual([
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
    ]);
    expect(byId.parts[0]?.bodies).toEqual(["0x"]);
    expect(byId.parts[0]?.effects).toEqual([
      {
        code: "files.withdrawLocation",
        args: {
          descriptor: id,
          admission: String(ordinal),
          locator: gone,
          sha256: sha256(bytes),
          size: String(bytes.length),
          part: "1",
          parts: "1",
          stage: "finish",
        },
        text: `Remove the web location ${gone}`,
      },
    ]);
    // By the admission: the same plan.
    const byAdmission = await planWithdrawLocation(efs, wa, { admission: ordinal });
    if (byAdmission.status !== "PLANNED") throw new Error(byAdmission.status);
    expect(byAdmission.review).toEqual(byId.review);
    expect(byAdmission.parts.map((p) => p.actions)).toEqual(byId.parts.map((p) => p.actions));

    const done = await wa.runSequence(byId.parts);
    expect(done.state).toBe("COMPLETE");
    expect(done.effect).toEqual({
      kind: "files.withdrawLocation",
      descriptor: id,
      admission: String(ordinal),
      locator: gone,
      sha256: sha256(bytes),
      size: String(bytes.length),
    });
    expect(await headerOf(id)).toMatchObject({ occurrences: 0n });
    const kept = "https://alice.example/kept.txt";
    const later = await add(wa, bytes, kept);
    const r = await otherLocations(efs, fileOf(bytes), {
      lens: { principals: [A] },
      atLeast: later,
    });
    if (r.status !== "PRESENT") throw new Error(r.status);
    expect(r.locations.map((l) => [l.location.uri, l.withdrawn ?? false])).toEqual([
      [kept, false],
      [gone, true],
    ]);

    // A second withdraw, either way: ALREADY_WITHDRAWN.
    for (const input of [{ descriptor: id }, { admission: ordinal }] as const)
      expect(refused(await planWithdrawLocation(efs, wa, input, { atLeast: later }))).toMatchObject(
        {
          kind: "efs.withdrawLocationPlan",
          status: "REFUSED",
          code: "ALREADY_WITHDRAWN",
          descriptor: id,
          admission: ordinal,
        },
      );
  }, 90_000);

  describe("a location someone else published too", () => {
    let bytes: Uint8Array;
    const shared = "ipfs://bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy";
    let id: Hex;
    let first: bigint;
    let reused: bigint;
    let again: bigint;
    beforeAll(async () => {
      bytes = newBytes();
      await add(wa, bytes, shared);
      id = externalId(bytes, shared);
      reused = await reuse(wb, id); // Bob REUSEs Alice's record (a raw action: no planner makes one)
      await add(wb, bytes, shared); // and publishes it again (planAddLocation: a PUBLISH of an existing record)
      const all = await admissionsOf(id);
      expect(all.map((x) => x.kind)).toEqual([ACTION.PUBLISH, ACTION.REUSE, ACTION.PUBLISH]);
      [first, , again] = all.map((x) => x.ordinal) as [bigint, bigint, bigint];
      expect(reused).toBe(all[1]?.ordinal);
    }, 90_000);

    it("the other publisher, by the id or by their own REUSE or PUBLISH: NOT_FIRST_PUBLISHER, with the detail, naming the record's first admission", async () => {
      for (const input of [{ descriptor: id }, { admission: reused }, { admission: again }]) {
        const r = refused(await planWithdrawLocation(efs, wb, input));
        expect(r).toEqual({
          kind: "efs.withdrawLocationPlan",
          status: "REFUSED",
          code: "NOT_FIRST_PUBLISHER",
          detail: NOT_FIRST,
          descriptor: id,
          admission: first,
          basis: expect.objectContaining({ blockNumber: expect.any(BigInt) }),
        });
      }
    }, 60_000);

    it("a stranger, by the first admission: NOT_YOURS, naming whose it is", async () => {
      expect(refused(await planWithdrawLocation(efs, wc, { admission: first }))).toMatchObject({
        status: "REFUSED",
        code: "NOT_YOURS",
        descriptor: id,
        admission: first,
        publisher: A,
      });
      // By the id, the stranger never published it first either.
      expect(refused(await planWithdrawLocation(efs, wc, { descriptor: id }))).toMatchObject({
        code: "NOT_FIRST_PUBLISHER",
        detail: NOT_FIRST,
      });
    }, 60_000);

    it("the first publisher: the review counts the two publications that keep it listed, and it stays listed after", async () => {
      const p = await planWithdrawLocation(efs, wa, { descriptor: id });
      if (p.status !== "PLANNED") throw new Error(p.status);
      expect(p.review).toMatchObject({ descriptor: id, admission: first, keptListedBy: 2 });
      expect(p.parts[0]?.effects[0]?.text).toBe(`Remove the IPFS location ${shared}`);
      const done = await wa.runSequence(p.parts);
      expect(done.state).toBe("COMPLETE");
      expect(await headerOf(id)).toMatchObject({ occurrences: 2n });
      const r = await otherLocations(efs, fileOf(bytes), {
        lens: { principals: [A, B] },
        atLeast: done.visibleAt as At,
      });
      if (r.status !== "PRESENT") throw new Error(r.status);
      expect(r.locations.map((l) => [l.location.uri, l.withdrawn ?? false])).toEqual([
        [shared, false],
      ]);
      // Bob's own publications still can't be withdrawn here: removing a reuse isn't supported yet.
      expect(refused(await planWithdrawLocation(efs, wb, { admission: reused }))).toMatchObject({
        code: "NOT_FIRST_PUBLISHER",
        detail: NOT_FIRST,
      });
    }, 90_000);
  });

  describe("a later publication of your own", () => {
    it("while your first is live: NOT_FIRST_PUBLISHER, saying it is a later one of yours, naming your first; by the id, your first is withdrawn and the later one keeps it listed", async () => {
      const bytes = newBytes();
      const twice = "https://alice.example/twice.txt";
      await add(wa, bytes, twice);
      const at = await add(wa2, bytes, twice); // a PUBLISH of the record again: a later publication
      const id = externalId(bytes, twice);
      const all = await admissionsOf(id);
      expect(all.map((x) => x.kind)).toEqual([ACTION.PUBLISH, ACTION.PUBLISH]);
      const [first, later] = all.map((x) => x.ordinal) as [bigint, bigint];
      expect(
        refused(await planWithdrawLocation(efs, wa, { admission: later }, { atLeast: at })),
      ).toEqual({
        kind: "efs.withdrawLocationPlan",
        status: "REFUSED",
        code: "NOT_FIRST_PUBLISHER",
        detail: laterOfYours(first),
        descriptor: id,
        admission: first,
        basis: expect.objectContaining({ blockNumber: expect.any(BigInt) }),
      });
      expect(
        await planWithdrawLocation(efs, wa, { descriptor: id }, { atLeast: at }),
      ).toMatchObject({
        status: "PLANNED",
        review: { admission: first, keptListedBy: 1 },
      });
    }, 90_000);

    it("adding a location you withdrew: planned, and the review warns it can't be withdrawn again; no notice on a fresh add, while your first is live, or for anyone else; the re-add is refused with the sentence that says why", async () => {
      const bytes = newBytes();
      const again = "https://alice.example/again.txt";
      const id = externalId(bytes, again);
      const fresh = await planAdd(wa, bytes, again);
      if (fresh.status !== "PLANNED") throw new Error(fresh.status);
      expect(fresh.review.descriptor).toBe(id);
      expect(fresh.review).not.toHaveProperty("notice");
      expect(fresh.basis).toMatchObject({ blockNumber: expect.any(BigInt) });
      const sent = await wa.runSequence(fresh.parts);
      expect(sent.state).toBe("COMPLETE");
      const first = (await headerOf(id)).firstAdmission;
      // Your first publication still live: adding it again warns nothing (withdraw that one).
      const live = await planAdd(wa, bytes, again, { atLeast: sent.visibleAt as At });
      if (live.status !== "PLANNED") throw new Error(live.status);
      expect(live.review).not.toHaveProperty("notice");

      const w = await planWithdrawLocation(
        efs,
        wa,
        { descriptor: id },
        { atLeast: sent.visibleAt as At },
      );
      if (w.status !== "PLANNED") throw new Error(w.status);
      const gone = await wa.runSequence(w.parts);
      expect(gone.state).toBe("COMPLETE");
      const after = { atLeast: gone.visibleAt as At };

      const readd = await planAdd(wa, bytes, again, after);
      if (readd.status !== "PLANNED") throw new Error(readd.status);
      expect(readd.review.notice).toEqual(WITHDRAWN_BEFORE);
      // The notice is all that differs from the fresh plan.
      const { notice: _, ...rest } = readd.review;
      expect(rest).toEqual(fresh.review);
      expect(readd.parts).toEqual(fresh.parts);
      // Someone else adding it: not their withdrawal, no notice.
      const bobs = await planAdd(wb, bytes, again, after);
      if (bobs.status !== "PLANNED") throw new Error(bobs.status);
      expect(bobs.review).not.toHaveProperty("notice");

      // Signed anyway: a later publication of the record, which no plan withdraws.
      const back = await wa2.runSequence(readd.parts);
      expect(back.state).toBe("COMPLETE");
      const at = { atLeast: back.visibleAt as At };
      const [, later] = (await admissionsOf(id)).map((x) => x.ordinal) as [bigint, bigint];
      expect(refused(await planWithdrawLocation(efs, wa, { descriptor: id }, at))).toMatchObject({
        code: "ALREADY_WITHDRAWN",
        admission: first,
      });
      expect(refused(await planWithdrawLocation(efs, wa, { admission: later }, at))).toEqual({
        kind: "efs.withdrawLocationPlan",
        status: "REFUSED",
        code: "NOT_FIRST_PUBLISHER",
        detail: laterOfYoursFirstWithdrawn(first),
        descriptor: id,
        admission: first,
        basis: expect.objectContaining({ blockNumber: expect.any(BigInt) }),
      });
      // A third add still warns: the first is still yours and withdrawn.
      expect(await planAdd(wa, bytes, again, at)).toMatchObject({
        status: "PLANNED",
        review: { notice: WITHDRAWN_BEFORE },
      });
    }, 120_000);
  });

  it("not a location: another Type's record, a revision, a BIND or CREATE admission, an unknown id, an admission past the end", async () => {
    const bytes = newBytes();
    const p = await planCreateFile(efs, wd, {
      folder: { kind: "home", address: dave.address.toLowerCase() as Address },
      name: `not-a-location-${made}.txt`,
      content: bytes,
    });
    if (p.status !== "PLANNED") throw new Error(p.status);
    const done = await wd.runSequence(p.parts);
    expect(done.state).toBe("COMPLETE");
    const revision = p.review.revision as Hex;
    const rows = await rowsFrom((await headerOf(revision)).firstAdmission - 1n);
    const ordinalOf = (kind: number) => rows.find((x) => x.row.kind === kind)?.ordinal as bigint;
    expect(ordinalOf(ACTION.CREATE)).toBeDefined();
    expect(ordinalOf(ACTION.BIND)).toBeDefined();
    await add(wd, bytes, "https://dave.example/chunked.txt"); // so the empty chunk is on chain
    const chunk = (await headerOf(EMPTY_CHUNK)).firstAdmission;
    const inputs = [
      { descriptor: revision },
      { descriptor: EMPTY_CHUNK },
      { descriptor: `0x${"5e".repeat(32)}` as Hex },
      { admission: (await headerOf(revision)).firstAdmission },
      { admission: chunk },
      { admission: ordinalOf(ACTION.CREATE) },
      { admission: ordinalOf(ACTION.BIND) },
      { admission: 2n ** 40n },
    ];
    for (const input of inputs)
      expect(
        refused(await planWithdrawLocation(efs, wd, input as never)),
        JSON.stringify(input, (_, v) => (typeof v === "bigint" ? String(v) : v)),
      ).toMatchObject({ status: "REFUSED", code: "NOT_A_LOCATION" });
  }, 90_000);

  it("MISUSE before any read: both or neither, a malformed id, an ordinal that is not a positive 64-bit bigint", async () => {
    let requests = 0;
    const counted = createEfs({
      rpcs: [fixture.rpcUrl],
      deployment,
      fetch: (url, init) => {
        requests += 1;
        return globalThis.fetch(url, init as RequestInit) as never;
      },
    });
    const id = `0x${"ab".repeat(32)}`;
    const bad = [
      {},
      { descriptor: id, admission: 1n },
      { descriptor: "0x1234" },
      { descriptor: `0x${"zz".repeat(32)}` },
      { descriptor: 42 },
      { admission: 0n },
      { admission: -1n },
      { admission: 2n ** 64n },
      { admission: 7 },
      { admission: "7" },
    ];
    for (const input of bad)
      await expect(
        planWithdrawLocation(counted, wa, input as never),
        JSON.stringify(input, (_, v) => (typeof v === "bigint" ? String(v) : v)),
      ).rejects.toMatchObject({ code: "MISUSE" });
    expect(requests).toBe(0);
  }, 30_000);

  describe("an endpoint that lies about who published, or contradicts itself, is skipped: never a plan on its word, never a wrong refusal", () => {
    let bytes: Uint8Array;
    const mine = "https://alice.example/liar.txt";
    let id: Hex;
    let first: bigint;
    let publication: bigint;
    beforeAll(async () => {
      bytes = newBytes();
      await add(wa, bytes, mine);
      id = externalId(bytes, mine);
      first = (await headerOf(id)).firstAdmission;
      publication = await publicationOf(first);
    }, 60_000);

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
    /** The honest endpoint's answer after the liar; UNKNOWN with the liar alone. */
    const failsOver = async (
      liar: FetchLike,
      plan: (e: Efs) => Promise<{ status: string }>,
      honest: Record<string, unknown>,
    ) => {
      const e = twoEndpoints(liar);
      expect(await plan(e.two)).toMatchObject(honest);
      expect(e.calls.b).toBeGreaterThan(0);
      expect(await plan(e.alone)).toMatchObject({
        status: "UNKNOWN",
        reason: { code: "RPC_ERROR", retry: "transient" },
      });
    };
    /** Every evidence() reply for publication `of` (Alice's, unless named) names `who` as its principal. */
    const publishedBy = (who: () => Hex, of: () => bigint = () => publication) => {
      const EVIDENCE = sel(ledgerReadsAbi, "evidence");
      return tamperedCalls((data, result) => {
        if (!data.startsWith(EVIDENCE)) return null;
        const [, asked] = decodeFunctionData({ abi: ledgerReadsAbi, data }).args as readonly [
          Hex,
          bigint,
        ];
        if (BigInt(asked) !== of()) return null;
        const [st, e] = decodeFunctionResult({
          abi: ledgerReadsAbi,
          functionName: "evidence",
          data: result,
        }) as unknown as readonly [number, Record<string, unknown>];
        return encodeFunctionResult({
          abi: ledgerReadsAbi,
          functionName: "evidence",
          result: [st, { ...e, principalId: who() }] as never,
        });
      });
    };

    it("says Alice's publication is the stranger's own: the honest NOT_YOURS; alone, UNKNOWN, never a plan", async () => {
      await failsOver(
        publishedBy(() => wc.principal),
        (e) => planWithdrawLocation(e, wc, { admission: first }),
        { status: "REFUSED", code: "NOT_YOURS", publisher: A },
      );
    }, 60_000);

    it("says Alice's own publication is a stranger's: the honest plan; alone, UNKNOWN, never a refusal", async () => {
      await failsOver(
        publishedBy(() => wc.principal),
        (e) => planWithdrawLocation(e, wa, { descriptor: id }),
        { status: "PLANNED", review: { admission: first, keptListedBy: 0 } },
      );
    }, 60_000);

    it("says the withdrawn first publication of a location Alice adds again is a stranger's: the honest notice; alone, UNKNOWN, never a plan without it", async () => {
      const bytes = newBytes();
      const again = "https://alice.example/liar-again.txt";
      const at = await add(wa, bytes, again);
      const lid = externalId(bytes, again);
      const w = await planWithdrawLocation(efs, wa, { descriptor: lid }, { atLeast: at });
      if (w.status !== "PLANNED") throw new Error(w.status);
      const gone = await wa.runSequence(w.parts);
      expect(gone.state).toBe("COMPLETE");
      const pub = await publicationOf(w.review.admission);
      await failsOver(
        publishedBy(
          () => wc.principal,
          () => pub,
        ),
        (e) => planAdd(wa, bytes, again, { atLeast: gone.visibleAt as At }, e),
        { status: "PLANNED", review: { notice: WITHDRAWN_BEFORE } },
      );
    }, 90_000);

    it("a first admission that names another record: the honest plan; alone, UNKNOWN", async () => {
      const ADMISSION = sel(ledgerReadsAbi, "admission");
      await failsOver(
        tamperedCalls((data, result) => {
          if (!data.startsWith(ADMISSION)) return null;
          const [st, row] = decodeFunctionResult({
            abi: ledgerReadsAbi,
            functionName: "admission",
            data: result,
          }) as unknown as readonly [number, Row];
          return encodeFunctionResult({
            abi: ledgerReadsAbi,
            functionName: "admission",
            result: [st, { ...row, a: EMPTY_CHUNK }] as never,
          });
        }),
        (e) => planWithdrawLocation(e, wa, { descriptor: id }),
        { status: "PLANNED", review: { admission: first } },
      );
    }, 60_000);

    it("no live publication counted while the first is live (occurrences 0): the honest plan; alone, UNKNOWN", async () => {
      const RECORD = sel(ledgerReadsAbi, "record");
      await failsOver(
        tamperedCalls((data, result) => {
          if (!data.startsWith(RECORD)) return null;
          const [st, h, body, basis] = decodeFunctionResult({
            abi: ledgerReadsAbi,
            functionName: "record",
            data: result,
          }) as unknown as readonly [number, Record<string, unknown>, Hex, unknown];
          return encodeFunctionResult({
            abi: ledgerReadsAbi,
            functionName: "record",
            result: [st, { ...h, occurrences: 0n }, body, basis] as never,
          });
        }),
        (e) => planWithdrawLocation(e, wa, { admission: first }),
        { status: "PLANNED", review: { admission: first, keptListedBy: 0 } },
      );
    }, 60_000);

    /** Every record() reply for record `of` (the location's, unless named), through `edit` (status, header, body). */
    const recordSaying = (
      edit: (
        st: number,
        h: Record<string, unknown>,
        body: Hex,
      ) => [number, Record<string, unknown>, Hex],
      of: () => Hex = () => id,
    ) => {
      const RECORD = sel(ledgerReadsAbi, "record");
      return tamperedCalls((data, result) => {
        if (!data.startsWith(RECORD)) return null;
        const [, asked] = decodeFunctionData({ abi: ledgerReadsAbi, data }).args as readonly [
          Hex,
          Hex,
        ];
        if (asked.toLowerCase() !== of()) return null;
        const [st, h, body, basis] = decodeFunctionResult({
          abi: ledgerReadsAbi,
          functionName: "record",
          data: result,
        }) as unknown as readonly [number, Record<string, unknown>, Hex, unknown];
        return encodeFunctionResult({
          abi: ledgerReadsAbi,
          functionName: "record",
          result: [...edit(st, h, body), basis] as never,
        });
      });
    };

    it("a body that does not hash to its id, an admitted record called absent, a record first admitted after an admission of it: the honest plan; alone, UNKNOWN", async () => {
      const liars = [
        recordSaying((st, h, body) => [
          st,
          h,
          `${body.slice(0, -2)}${body.endsWith("00") ? "01" : "00"}` as Hex,
        ]),
        recordSaying((_, h) => [3, h, "0x"]),
        recordSaying((st, h, body) => [st, { ...h, firstAdmission: first + 1n }, body]),
      ];
      for (const liar of liars)
        await failsOver(liar, (e) => planWithdrawLocation(e, wa, { admission: first }), {
          status: "PLANNED",
          review: { admission: first },
        });
    }, 60_000);

    it("a record whose first admission is said to be a later PUBLISH of it, or a REUSE of it: the honest plan, the honest refusal; alone, UNKNOWN, never a wrong refusal or a withdrawn reuse", async () => {
      const bytes = newBytes();
      const thrice = "https://alice.example/liar-thrice.txt";
      await add(wa, bytes, thrice);
      await add(wa2, bytes, thrice); // a later PUBLISH of the record
      const tid = externalId(bytes, thrice);
      const reused = await reuse(wa, tid);
      const [first, later] = (await admissionsOf(tid)).map((x) => x.ordinal) as [bigint, bigint];
      const firstSaidToBe = (n: bigint) =>
        recordSaying(
          (st, h, body) => [st, { ...h, firstAdmission: n }, body],
          () => tid,
        );
      // Believed, the later PUBLISH would be "the first", and Alice's real first "a later publication of yours".
      await failsOver(
        firstSaidToBe(later),
        (e) => planWithdrawLocation(e, wa, { admission: first }),
        { status: "PLANNED", review: { admission: first, keptListedBy: 2 } },
      );
      // Believed, her REUSE would be the record's first admission, and withdrawing it would be planned.
      await failsOver(
        firstSaidToBe(reused),
        (e) => planWithdrawLocation(e, wa, { admission: reused }),
        {
          status: "REFUSED",
          code: "NOT_FIRST_PUBLISHER",
          detail: laterOfYours(first),
          admission: first,
        },
      );
    }, 90_000);

    it("a publication that does not hold the admission: the honest plan; alone, UNKNOWN", async () => {
      const EVIDENCE = sel(ledgerReadsAbi, "evidence");
      await failsOver(
        tamperedCalls((data, result) => {
          if (!data.startsWith(EVIDENCE)) return null;
          const [st, e] = decodeFunctionResult({
            abi: ledgerReadsAbi,
            functionName: "evidence",
            data: result,
          }) as unknown as readonly [number, { firstAdmission: bigint }];
          return encodeFunctionResult({
            abi: ledgerReadsAbi,
            functionName: "evidence",
            result: [st, { ...e, firstAdmission: BigInt(e.firstAdmission) + 1n }] as never,
          });
        }),
        (e) => planWithdrawLocation(e, wa, { descriptor: id }),
        { status: "PLANNED", review: { admission: first } },
      );
    }, 60_000);
  });
});
