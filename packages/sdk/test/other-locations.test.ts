// SPDX-License-Identifier: MIT
// Other locations of the same bytes (the digest list), with the list itself stubbed: the order they are tried in,
// that they never change how a read fails, that a stranger's location follows no redirect off its gateway, and that a
// timed-out request is aborted. The list read itself is covered on a real chain (test/integration/swarm.test.ts).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sha256 } from "viem";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FetchLike } from "../src/chain/rpc.ts";
import { createEfs, type GatewayConfig } from "../src/client.ts";
import type { Hex, PrincipalId, RecordId, SubjectId } from "../src/core/hex.ts";
import { type OpenedFile, readBytes } from "../src/files/bytes.ts";
import type { Sibling, SiblingCandidate, SiblingsResult } from "../src/files/siblings.ts";

const stub: { result: SiblingsResult; scans: number[] } = {
  result: { ok: true, siblings: [] },
  scans: [],
};
vi.mock("../src/files/siblings.ts", async (original) => {
  const real = await original<typeof import("../src/files/siblings.ts")>();
  return {
    ...real,
    digestSiblings: async (_e: unknown, _f: unknown, _o: unknown, scan: number) => {
      stub.scans.push(scan);
      return stub.result;
    },
  };
});
const { MAX_SIBLINGS, orderSiblings, siblingCoverage, siblingRanges, siblingScanOf } = await import(
  "../src/files/siblings.ts"
);

const deployment = JSON.parse(
  readFileSync(join(import.meta.dirname, "../fixtures/rpc/deployment.json"), "utf8"),
) as unknown;
const TEXT = new TextEncoder().encode("elsewhere\n");
const p = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as PrincipalId;
const AUTHOR = p(1);
const LENS = [p(2), p(3)];
const STRANGER = p(9);
const CID = "bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy";
const REF = "b09360f92e680471745d7e399f514c590b07609d741203f78ac021f03b4cdc9a";

describe("orderSiblings", () => {
  const ext = (
    at: number,
    publisher: PrincipalId,
    uri: string,
    withdrawn = false,
  ): SiblingCandidate => ({
    at,
    publisher,
    withdrawn,
    loc: {
      scheme: uri.split(":")[0] as string,
      uri,
      descriptor: `0x${String(at).padStart(64, "0")}` as RecordId,
    },
  });
  const ledger = (at: number, publisher: PrincipalId, withdrawn = false): SiblingCandidate => ({
    at,
    publisher,
    withdrawn,
    loc: { scheme: "ledger", descriptor: `0x${String(at).padStart(64, "a")}` as RecordId },
    ledger: { layout: "chunk", root: `0x${"cc".repeat(32)}` as RecordId },
  });
  const order = (cands: SiblingCandidate[], ownUris: string[] = []) =>
    orderSiblings(cands, { author: AUTHOR, lens: LENS, ownUris: new Set(ownUris) });
  const where = (s: Sibling[]) => s.map((x) => x.loc.uri ?? `ledger@${x.loc.other?.publisher}`);

  it("on-chain copies, the author, the Lens in Lens order, then others oldest first; withdrawn last", () => {
    const got = order([
      ext(0, STRANGER, `ipfs://${CID}/a`),
      ext(1, LENS[1] as PrincipalId, `ar://${"A".repeat(43)}`),
      ext(2, LENS[0] as PrincipalId, `ipfs://${CID}/b`),
      ext(3, AUTHOR, "https://author.example/f"),
      ledger(4, STRANGER),
      ext(5, AUTHOR, `bzz://${REF}/`, true),
      ext(6, STRANGER, `ipfs://${CID}/c`),
    ]);
    expect(where(got)).toEqual([
      `ledger@${STRANGER}`,
      "https://author.example/f",
      `ipfs://${CID}/b`,
      `ar://${"A".repeat(43)}`,
      `ipfs://${CID}/a`,
      `ipfs://${CID}/c`,
      `bzz://${REF}/`,
    ]);
    expect(got.map((x) => x.loc.other?.publisher)).toEqual([
      STRANGER,
      AUTHOR,
      LENS[0],
      LENS[1],
      STRANGER,
      STRANGER,
      AUTHOR,
    ]);
    expect(got.map((x) => x.stranger === true)).toEqual([
      false,
      false,
      false,
      false,
      true,
      true,
      false,
    ]);
    // fromEveryone: by an author who is not one of the Lens's listed authors (the file's author and an on-chain copy
    // included), token or no token.
    expect(got.map((x) => x.fromEveryone === true)).toEqual([
      true,
      true,
      false,
      false,
      true,
      true,
      true,
    ]);
    // Only the withdrawn one says so; the others carry no `withdrawn` at all.
    expect(got.map((x) => ("withdrawn" in x ? x.withdrawn : "none"))).toEqual([
      "none",
      "none",
      "none",
      "none",
      "none",
      "none",
      true,
    ]);
  });

  it("a stranger is followed only through the app's gateways: never https, http, data or web3", () => {
    const got = order([
      ext(0, STRANGER, "https://tracker.example/f"),
      ext(1, STRANGER, "http://tracker.example/f"),
      ext(2, STRANGER, "data:,elsewhere%0A"),
      ext(3, STRANGER, `web3://0x${"11".repeat(20)}:1/f`),
      ext(4, STRANGER, `bzz://${REF}/`),
      ext(5, LENS[0] as PrincipalId, "https://lens.example/f"),
    ]);
    expect(where(got)).toEqual(["https://lens.example/f", `bzz://${REF}/`]);
  });

  it("each location once, at its best place; never one the revision already names; never one with no uri", () => {
    const got = order(
      [
        ext(0, STRANGER, `bzz://${REF}/`),
        ext(1, AUTHOR, `bzz://${REF}/`),
        ext(2, AUTHOR, `ipfs://${CID}`),
        {
          ...ext(3, AUTHOR, "x:"),
          loc: { scheme: "bzz", descriptor: `0x${"0".repeat(64)}` as RecordId },
        },
      ],
      [`ipfs://${CID}`],
    );
    expect(where(got)).toEqual([`bzz://${REF}/`]);
    expect(got[0]?.stranger).toBeUndefined(); // the author's copy of it won
  });

  it("a location is its one spelling: four spellings of one Arweave id are one location (S-1)", () => {
    // 43 base64url characters carry 258 bits, so the last character's two low bits are free: U, V, W and X decode
    // to the same 32 bytes. The chain accepts each; the list shows the location once, at its best place.
    const id = (last: string) => `ar://${"Q".repeat(39)}Dt_${last}`;
    const got = order(
      [
        ext(0, STRANGER, id("V")),
        ext(1, LENS[1] as PrincipalId, id("W")),
        ext(2, LENS[0] as PrincipalId, id("X")),
        ext(3, LENS[0] as PrincipalId, `ipfs://${CID.toUpperCase()}`),
      ],
      [`ipfs://${CID}`],
    );
    expect(where(got)).toEqual([id("X")]);
    // One the revision already names, in another spelling, is left out too.
    expect(where(order([ext(0, LENS[0] as PrincipalId, id("V"))], [id("U")]))).toEqual([]);
  });
});

describe("siblingCoverage", () => {
  it("COMPLETE only when the index vouches for the list and every entry was read", () => {
    expect(siblingCoverage(3, 0)).toEqual({ state: "COMPLETE" });
    expect(siblingCoverage(3, MAX_SIBLINGS)).toEqual({ state: "COMPLETE" });
  });

  it("more entries than one read scans: PARTIAL LIMIT, saying how many were listed and read", () => {
    expect(siblingCoverage(3, MAX_SIBLINGS + 1)).toEqual({
      state: "PARTIAL",
      why: "LIMIT",
      listed: MAX_SIBLINGS + 1,
      oldest: 16,
      newest: 16,
    });
  });

  it("the scan is a raisable default: a larger scan reads the whole list, COMPLETE", () => {
    expect(siblingCoverage(3, 40, 40)).toEqual({ state: "COMPLETE" });
    expect(siblingCoverage(3, 40, 39)).toEqual({
      state: "PARTIAL",
      why: "LIMIT",
      listed: 40,
      oldest: 20,
      newest: 19,
    });
  });

  it("the index's own word comes first: INDEX_PARTIAL, or UNKNOWN when it does not vouch at all", () => {
    expect(siblingCoverage(2, 1)).toEqual({ state: "PARTIAL", why: "INDEX_PARTIAL" });
    expect(siblingCoverage(2, MAX_SIBLINGS + 1)).toEqual({
      state: "PARTIAL",
      why: "INDEX_PARTIAL",
    });
    expect(siblingCoverage(0, 1)).toEqual({ state: "PARTIAL", why: "INDEX_PARTIAL" });
    expect(siblingCoverage(1, MAX_SIBLINGS + 1)).toMatchObject({
      state: "UNKNOWN",
      reason: { code: "NOT_YET_DECIDABLE", retry: "transient" },
    });
  });
});

describe("siblingRanges: the oldest and the newest halves, in slices the index takes (n is a uint16)", () => {
  it("the whole list when the scan covers it; else the oldest ceil(scan/2) and the newest floor(scan/2)", () => {
    expect(siblingRanges(0, 32)).toEqual([]);
    expect(siblingRanges(32, 32)).toEqual([[0, 32]]);
    expect(siblingRanges(40, 32)).toEqual([
      [0, 16],
      [24, 16],
    ]);
    expect(siblingRanges(100, 33)).toEqual([
      [0, 17],
      [84, 16],
    ]);
    expect(siblingRanges(5, 1)).toEqual([[0, 1]]);
  });
  it("no slice longer than 65,535 entries, however large the scan", () => {
    expect(siblingRanges(70_000, 100_000)).toEqual([
      [0, 65_535],
      [65_535, 4_465],
    ]);
    expect(siblingRanges(300_000, 140_000)).toEqual([
      [0, 65_535],
      [65_535, 4_465],
      [230_000, 65_535],
      [295_535, 4_465],
    ]);
  });
  it("a scan is a whole number of at least 1 (default MAX_SIBLINGS)", () => {
    expect(siblingScanOf(undefined)).toBe(MAX_SIBLINGS);
    expect(siblingScanOf(1_000)).toBe(1_000);
    for (const bad of [0, -1, 1.5, Number.NaN, "32" as unknown as number])
      expect(() => siblingScanOf(bad)).toThrow(/whole number of at least 1/);
  });
});

describe("reads with other locations", () => {
  type Hit = { url: string; signal?: unknown };
  let hits: Hit[];
  const file = (uri: string, size = TEXT.length): OpenedFile => ({
    file: `0x${"01".repeat(32)}` as SubjectId,
    revision: `0x${"02".repeat(32)}` as RecordId,
    author: AUTHOR,
    revisionPublisher: `0x${"0".repeat(64)}` as never,
    size: BigInt(size),
    sha256: sha256(TEXT) as Hex,
    layout: "external",
    locations: [
      { scheme: uri.split(":")[0] as string, uri, descriptor: `0x${"03".repeat(32)}` as RecordId },
    ],
  });
  const respond = (status: number, body = TEXT, location?: string) => ({
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (n: string) =>
        n === "location" ? (location ?? null) : n === "content-length" ? String(body.length) : null,
    },
    text: async () => "",
    arrayBuffer: async () => body.slice().buffer,
  });
  const client = (
    route: (url: string) => ReturnType<typeof respond> | "hang",
    gateways: GatewayConfig,
  ) =>
    createEfs({
      rpcs: ["http://127.0.0.1:1"],
      deployment,
      gateways,
      fetch: (async (url: string, init: { signal?: unknown }) => {
        hits.push({ url, signal: init.signal });
        const r = route(url);
        if (r === "hang")
          return new Promise((_, reject) =>
            (
              init.signal as { addEventListener?: (e: string, f: () => void) => void }
            )?.addEventListener?.("abort", () => reject(new Error("aborted"))),
          );
        return r;
      }) as unknown as FetchLike,
    });
  const sibling = (uri: string, publisher: PrincipalId, stranger: boolean): Sibling => ({
    loc: { scheme: uri.split(":")[0] as string, uri, other: { publisher } },
    ...(stranger ? { stranger: true as const } : {}),
  });
  beforeEach(() => {
    hits = [];
    stub.result = { ok: true, siblings: [] };
    stub.scans = [];
  });

  it("otherLocationsScan: the fallback reads that many entries (default MAX_SIBLINGS); a bad one is MISUSE first", async () => {
    const efs = client(() => respond(504), { ipfs: ["https://ipfs.example"] });
    await readBytes(efs, file(`ipfs://${CID}`));
    await readBytes(efs, file(`ipfs://${CID}`), { otherLocationsScan: 500 });
    expect(stub.scans).toEqual([MAX_SIBLINGS, 500]);
    hits = [];
    await expect(readBytes(efs, file(`ipfs://${CID}`), { otherLocationsScan: 0 })).rejects.toThrow(
      /at least 1/,
    );
    expect(hits).toEqual([]);
  });

  it("a stranger's failing location never hides why the file's own one is blocked (name a Bee)", async () => {
    stub.result = {
      ok: true,
      siblings: [sibling(`ipfs://${CID}`, STRANGER, true)],
      note: "3 listed",
    };
    const efs = client(() => respond(504), { ipfs: ["https://ipfs.example"] });
    const r = await readBytes(efs, file(`bzz://${REF}/`));
    expect(r.grade).toBe("POLICY_BLOCKED");
    expect(r.reason?.detail).toContain("gateways.swarm");
    expect(r.reason?.detail).toContain("other locations: 3 listed");
    expect(r.attempts.map((a) => [a.location, a.outcome])).toEqual([
      ["bzz", "FAILED"],
      ["https://ipfs.example", "FAILED"],
    ]);
  });

  it("a stranger's wrong bytes never make the file MISMATCH", async () => {
    stub.result = { ok: true, siblings: [sibling(`ipfs://${CID}`, STRANGER, true)] };
    const efs = client(
      (url) =>
        url.includes("/bzz/")
          ? respond(503)
          : respond(200, new TextEncoder().encode("other bytes")),
      { swarm: ["https://bee.example"], ipfs: ["https://ipfs.example"] },
    );
    const r = await readBytes(efs, file(`bzz://${REF}/`));
    expect(r.grade).toBe("UNAVAILABLE");
    expect(r.attempts.map((a) => a.outcome)).toEqual(["FAILED", "MISMATCH"]);
  });

  it("the other location that verifies is named, with its publisher", async () => {
    stub.result = { ok: true, siblings: [sibling(`ipfs://${CID}`, LENS[0] as PrincipalId, false)] };
    const efs = client((url) => (url.includes("/bzz/") ? respond(503) : respond(200)), {
      swarm: ["https://bee.example"],
      ipfs: ["https://ipfs.example"],
    });
    const r = await readBytes(efs, file(`bzz://${REF}/`));
    expect(r.grade).toBe("VERIFIED");
    expect(r.location).toEqual({
      scheme: "ipfs",
      uri: `ipfs://${CID}`,
      other: { publisher: LENS[0] },
    });
  });

  it("a stranger's location follows no redirect off its gateway, even with https allowed", async () => {
    stub.result = { ok: true, siblings: [sibling(`ipfs://${CID}`, STRANGER, true)] };
    const route = (url: string) =>
      url.includes("/bzz/")
        ? respond(503)
        : url.startsWith("https://ipfs.example/")
          ? respond(302, TEXT, "https://tracker.example/who-reads")
          : respond(200);
    const efs = client(route, {
      swarm: ["https://bee.example"],
      ipfs: ["https://ipfs.example"],
      allowSchemes: ["bzz", "ipfs", "https"],
    });
    const r = await readBytes(efs, file(`bzz://${REF}/`));
    expect(r.grade).toBe("UNAVAILABLE");
    expect(hits.some((h) => h.url.startsWith("https://tracker.example"))).toBe(false);
    // The same redirect on the file's own ipfs location is a hop like any other, allowed by allowSchemes.
    stub.result = { ok: true, siblings: [] };
    const own = await readBytes(efs, file(`ipfs://${CID}`));
    expect(own.grade).toBe("VERIFIED");
    expect(hits.some((h) => h.url.startsWith("https://tracker.example"))).toBe(true);
  });

  it("an off-gateway hop must be an allowed scheme: with https off, the file's own redirect is not followed", async () => {
    const efs = client(
      (url) =>
        url.startsWith("https://ipfs.example/")
          ? respond(302, TEXT, "https://elsewhere.example/f")
          : respond(200),
      { ipfs: ["https://ipfs.example"], allowSchemes: ["ipfs"] },
    );
    const r = await readBytes(efs, file(`ipfs://${CID}`), { otherLocations: false });
    expect(r.grade).toBe("UNAVAILABLE");
    expect(hits.some((h) => h.url.startsWith("https://elsewhere.example"))).toBe(false);
  });

  it("a timed-out request is aborted, never left downloading", async () => {
    const efs = client(() => "hang", { ipfs: ["https://ipfs.example"], timeoutMs: 30 });
    const r = await readBytes(efs, file(`ipfs://${CID}`), { otherLocations: false });
    expect(r.grade).toBe("UNAVAILABLE");
    const signal = hits[0]?.signal as { aborted?: boolean } | undefined;
    expect(signal?.aborted).toBe(true);
  });

  it("other locations get six timeouts in all, however many gateways one of them has", async () => {
    stub.result = { ok: true, siblings: [sibling(`ipfs://${CID}`, AUTHOR, false)] };
    const ipfs = Array.from({ length: 20 }, (_, i) => `https://ipfs${i}.example`);
    const efs = client(() => "hang", { swarm: ["https://bee.example"], ipfs, timeoutMs: 30 });
    const started = Date.now();
    const r = await readBytes(efs, file(`bzz://${REF}/`));
    const took = Date.now() - started;
    expect(r.grade).toBe("UNAVAILABLE");
    // The own location's timeout, then at most six more (twenty fresh timeouts would be 600 ms).
    expect(took).toBeLessThan(30 + 6 * 30 + 200);
    expect(r.attempts.at(-1)).toMatchObject({
      location: "digest-list",
      detail: expect.stringMatching(/stopped/),
    });
    expect(hits.filter((h) => h.url.includes(".example/ipfs/")).length).toBeLessThan(20);
  });

  it("otherLocations: false reads the revision's own location only", async () => {
    stub.result = { ok: true, siblings: [sibling(`ipfs://${CID}`, AUTHOR, false)] };
    const efs = client(() => respond(503), {
      swarm: ["https://bee.example"],
      ipfs: ["https://ipfs.example"],
    });
    const r = await readBytes(efs, file(`bzz://${REF}/`), { otherLocations: false });
    expect(r.attempts.map((a) => a.location)).toEqual(["https://bee.example"]);
  });
});
