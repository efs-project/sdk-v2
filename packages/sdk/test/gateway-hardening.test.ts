// SPDX-License-Identifier: MIT
// Gateway reads that the planners' check passed but a reader then failed, and requests left running (Swarm bug hunt,
// 2026-12-04). Each case is the confirms-but-unreadable shape: a check at publish time must use the rule a reader
// uses, or a record goes on chain that never reads back.
//   H1  a slow but steady gateway: readBytes judged the whole attempt by one timer, so a body still arriving was cut
//       off, though checkRetrieval (an idle timer) had VERIFIED it. Both now time the headers, then each pause.
//   H2  a compressed answer's Content-Length is the compressed size: unverifiedChunks refused it as a MISMATCH while
//       readBytes and checkRetrieval read it fine. The streamed bytes are checked against the record, never a header.
//   H3  unverifiedChunks never aborted a gateway that timed out on its headers: the request ran on after the stream.
//   H4  readBytes never cancelled a refused answer's body nor aborted its request.
//   H5  a locator whose one spelling carries more than the input did (a base58 CIDv1 whose base32 spelling looks
//       like an encrypted Swarm reference) passed checkLocator, was published in the spelling every reader refuses.
//       Such input is refused at the planner, so the spelling written is always one a reader takes.
//   H6  a bzz:// file over the reader's maxBytes: the stream now says TOO_LARGE (retry never) without fetching.
//   H7  a person cancelling a stream mid-download got a transient UNAVAILABLE ("the download broke"), not CANCELLED.
// (H9, an allowOrigins entry echoed in its MISUSE, is in allow-origins.test.ts.)
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sha256 } from "viem";
import { describe, expect, it } from "vitest";
import type { FetchLike } from "../src/chain/rpc.ts";
import { createEfs } from "../src/client.ts";
import { canonicalLocator, checkLocator } from "../src/content/locator.ts";
import type { Hex, RecordId } from "../src/core/hex.ts";
import { type OpenedFile, readBytes } from "../src/files/bytes.ts";
import { checkRetrieval } from "../src/files/location.ts";
import { externalLocation } from "../src/files/siblings.ts";
import { unverifiedChunks } from "../src/files/unverified.ts";
import { streamUnverified } from "../src/web/stream.ts";

const deployment = JSON.parse(
  readFileSync(join(import.meta.dirname, "../fixtures/rpc/deployment.json"), "utf8"),
) as unknown;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const REF = "ab".repeat(32);
const CID = "bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy";
const ZERO = `0x${"0".repeat(64)}` as RecordId;

const openedAt = (locator: string, bytes: Uint8Array): OpenedFile => ({
  file: ZERO as unknown as OpenedFile["file"],
  revision: ZERO,
  author: null,
  revisionPublisher: `0x${"0".repeat(64)}` as never,
  size: BigInt(bytes.length),
  sha256: sha256(bytes) as Hex,
  layout: "external",
  locations: [{ scheme: locator.slice(0, locator.indexOf(":")), uri: locator }],
});
const drain = async (it: AsyncIterable<Uint8Array>) => {
  try {
    for await (const _ of it) void _;
  } catch {
    // the result says why
  }
};

/** A gateway that sends `parts` chunks, `gapMs` apart: never idle for long, but slow in total. */
const slowFetch = (bytes: Uint8Array, parts: number, gapMs: number): FetchLike =>
  (async () => {
    let i = 0;
    const size = Math.ceil(bytes.length / parts);
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      text: async () => "",
      arrayBuffer: async () => bytes.slice().buffer,
      body: {
        getReader: () => ({
          read: async () => {
            if (i >= parts) return { done: true };
            await sleep(gapMs);
            const part = bytes.slice(i * size, (i + 1) * size);
            i++;
            return { done: false, value: part };
          },
          cancel: async () => {},
        }),
      },
    };
  }) as unknown as FetchLike;

describe("H1: a slow but steady gateway reads as it verified", () => {
  it("checkRetrieval and readBytes both VERIFY a body that never pauses past the timeout", async () => {
    const bytes = new Uint8Array(40_000).map((_, i) => i & 0xff);
    const efs = createEfs({
      rpcs: ["http://127.0.0.1:1"],
      deployment,
      fetch: slowFetch(bytes, 8, 60), // 8 × 60 ms = 480 ms in all, never more than 60 ms idle
      gateways: { swarm: ["https://bee.example"], timeoutMs: 200 },
    });
    const locator = `bzz://${REF}/`;
    const check = await checkRetrieval(efs, {
      locator,
      length: BigInt(bytes.length),
      sha256: sha256(bytes),
    });
    expect(check.status).toBe("VERIFIED");
    const read = await readBytes(efs, openedAt(locator, bytes), { otherLocations: false });
    expect(read.grade).toBe("VERIFIED");
  });

  it("a body that pauses past the timeout is still cut off", async () => {
    const bytes = new Uint8Array(4_000).map((_, i) => i & 0xff);
    const efs = createEfs({
      rpcs: ["http://127.0.0.1:1"],
      deployment,
      fetch: slowFetch(bytes, 2, 300),
      gateways: { swarm: ["https://bee.example"], timeoutMs: 100 },
    });
    const read = await readBytes(efs, openedAt(`bzz://${REF}/`, bytes), { otherLocations: false });
    expect(read.grade).not.toBe("VERIFIED");
  });
});

describe("H2: a compressed answer's Content-Length never refuses the bytes", () => {
  const KITE = new TextEncoder().encode("a kite on Swarm, compressed in transit\n");
  const gz: FetchLike = (async () => ({
    ok: true,
    status: 200,
    headers: { get: (n: string) => (n === "content-length" ? "7" : null) }, // gzip's size
    text: async () => "",
    arrayBuffer: async () => KITE.slice().buffer,
  })) as unknown as FetchLike;
  for (const locator of [`ipfs://${CID}`, `bzz://${REF}/`]) {
    it(`${locator.slice(0, 4)}: checkRetrieval, readBytes and unverifiedChunks all VERIFY`, async () => {
      const mk = () =>
        createEfs({
          rpcs: ["http://127.0.0.1:1"],
          deployment,
          fetch: gz,
          gateways: { swarm: ["https://bee.example"], ipfs: ["https://ipfs.example"] },
        });
      const claim = { locator, length: BigInt(KITE.length), sha256: sha256(KITE) };
      expect((await checkRetrieval(mk(), claim)).status).toBe("VERIFIED");
      expect(
        (await readBytes(mk(), openedAt(locator, KITE), { otherLocations: false })).grade,
      ).toBe("VERIFIED");
      const it = unverifiedChunks(mk(), openedAt(locator, KITE)); // a fresh client: no cached bytes
      await drain(it);
      expect((await it.result).grade).toBe("VERIFIED");
    });
  }

  // gzip grows incompressible bytes a little: a file right at the reader's cap can declare more than the cap.
  it("a file at the cap whose compressed answer declares more than the cap still reads", async () => {
    const over: FetchLike = (async () => ({
      ok: true,
      status: 200,
      headers: { get: (n: string) => (n === "content-length" ? String(KITE.length + 20) : null) },
      text: async () => "",
      arrayBuffer: async () => KITE.slice().buffer,
    })) as unknown as FetchLike;
    const mk = () =>
      createEfs({
        rpcs: ["http://127.0.0.1:1"],
        deployment,
        fetch: over,
        gateways: { ipfs: ["https://ipfs.example"], maxBytes: BigInt(KITE.length) },
      });
    const locator = `ipfs://${CID}`;
    const claim = { locator, length: BigInt(KITE.length), sha256: sha256(KITE) };
    expect((await checkRetrieval(mk(), claim)).status).toBe("VERIFIED");
    expect((await readBytes(mk(), openedAt(locator, KITE), { otherLocations: false })).grade).toBe(
      "VERIFIED",
    );
  });
});

describe("H3/H4: no request is left running", () => {
  const KITE = new TextEncoder().encode("a kite\n");
  type Seen = { url: string; signal?: AbortSignal; cancelled: boolean };
  /** Gateway A hangs or answers 404 with a body still streaming; gateway B serves the bytes. */
  const twoGateways = (a: "hang" | "404") => {
    const seen: Seen[] = [];
    const fetch = (async (url: string, init: { signal?: AbortSignal }) => {
      const s: Seen = { url, cancelled: false, ...(init.signal ? { signal: init.signal } : {}) };
      seen.push(s);
      if (url.startsWith("https://a.example")) {
        if (a === "hang")
          return new Promise((_, reject) => {
            init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
          });
        return {
          ok: false,
          status: 404,
          headers: { get: () => null },
          text: async () => "",
          arrayBuffer: async () => new ArrayBuffer(0),
          body: {
            getReader: () => ({
              read: async () => new Promise(() => {}),
              cancel: async () => {
                s.cancelled = true;
              },
            }),
          },
        };
      }
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () => "",
        arrayBuffer: async () => KITE.slice().buffer,
      };
    }) as unknown as FetchLike;
    const efs = createEfs({
      rpcs: ["http://127.0.0.1:1"],
      deployment,
      fetch,
      gateways: { ipfs: ["https://a.example", "https://b.example"], timeoutMs: 100 },
    });
    return { efs, seen };
  };
  const loc = `ipfs://${CID}`;

  it("H3: unverifiedChunks aborts a gateway that timed out on its headers", async () => {
    const s = twoGateways("hang");
    const it = unverifiedChunks(s.efs, openedAt(loc, KITE));
    await drain(it);
    expect((await it.result).grade).toBe("VERIFIED");
    expect(s.seen[0]?.url.startsWith("https://a.example")).toBe(true);
    expect(s.seen[0]?.signal?.aborted).toBe(true);
  });

  it("H4: readBytes cancels a refused answer's body or aborts its request", async () => {
    const r = twoGateways("404");
    const read = await readBytes(r.efs, openedAt(loc, KITE), { otherLocations: false });
    expect(read.grade).toBe("VERIFIED");
    expect(r.seen[0]?.cancelled || r.seen[0]?.signal?.aborted).toBe(true);
  });

  it("H4: unverifiedChunks does the same", async () => {
    const s = twoGateways("404");
    const it = unverifiedChunks(s.efs, openedAt(loc, KITE));
    await drain(it);
    expect((await it.result).grade).toBe("VERIFIED");
    expect(s.seen[0]?.cancelled || s.seen[0]?.signal?.aborted).toBe(true);
  });
});

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const base58 = (b: Uint8Array): string => {
  let n = 0n;
  for (const x of b) n = n * 256n + BigInt(x);
  let s = "";
  while (n > 0n) {
    s = B58[Number(n % 58n)] + s;
    n /= 58n;
  }
  for (const x of b) {
    if (x !== 0) break;
    s = `1${s}`;
  }
  return s;
};

describe("H5: the spelling a planner publishes is always one a reader takes", () => {
  // CIDv1, raw codec, identity multihash of 96 zero bytes (an inline CID): base58 looks random, base32 is all 'a',
  // which reads as an encrypted Swarm reference (64 bytes past the 32 of a plain one).
  const inline = `ipfs://z${base58(new Uint8Array([0x01, 0x55, 0x00, 0x60, ...new Uint8Array(96)]))}`;

  it("input whose one spelling carries an encrypted reference is refused at the planner", () => {
    const r = checkLocator(inline);
    expect(r.ok).toBe(false);
  });

  it("checkRetrieval refuses it as the planners do (MISUSE), so nothing publishes it", async () => {
    const content = new Uint8Array(96);
    const efs = createEfs({
      rpcs: ["http://127.0.0.1:1"],
      deployment,
      fetch: (async () => ({
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () => "",
        arrayBuffer: async () => content.slice().buffer,
      })) as unknown as FetchLike,
      gateways: { ipfs: ["https://ipfs.example"] },
    });
    await expect(
      checkRetrieval(efs, { locator: inline, length: 96n, sha256: sha256(content) }),
    ).rejects.toMatchObject({ code: "MISUSE" });
  });

  it("every locator checkLocator takes has a canonical spelling that checkLocator takes and a reader can read", () => {
    for (const input of [
      `ipfs://${CID}`,
      `ipfs://${CID}/a/b.txt`,
      `bzz://${REF}/`,
      `bzz://${REF}/site/index.html`,
      "https://files.example.org/a.txt",
      `ar://${"A".repeat(43)}`,
    ]) {
      const r = checkLocator(input);
      if (!r.ok) continue; // a form this build refuses outright is not this property's business
      const c = canonicalLocator(input);
      expect(c, input).not.toBeNull();
      expect(checkLocator(c as string).ok, input).toBe(true);
      expect(canonicalLocator(c as string), input).toBe(c); // one spelling: canonical of canonical is itself
      expect(externalLocation(c as string, ZERO).uri, input).toBe(c);
    }
  });
});

describe("H6: a bzz:// file over the reader's maxBytes", () => {
  it("readBytes and unverifiedChunks say TOO_LARGE, never transient, and the stream fetches nothing", async () => {
    const bytes = new Uint8Array(4096).map((_, i) => i & 0xff);
    let fetches = 0;
    const mk = () =>
      createEfs({
        rpcs: ["http://127.0.0.1:1"],
        deployment,
        fetch: (async () => {
          fetches++;
          return {
            ok: true,
            status: 200,
            headers: { get: () => null },
            text: async () => "",
            arrayBuffer: async () => bytes.slice().buffer,
          };
        }) as unknown as FetchLike,
        gateways: { swarm: ["https://bee.example"], maxBytes: 1024n }, // stands for the 50 MiB default
      });
    const locator = `bzz://${REF}/`;
    const read = await readBytes(mk(), openedAt(locator, bytes), { otherLocations: false });
    expect(read.grade).toBe("UNAVAILABLE");
    expect(read.reason?.code).toBe("TOO_LARGE");
    fetches = 0;
    const it = unverifiedChunks(mk(), openedAt(locator, bytes));
    await drain(it);
    const streamed = await it.result;
    expect(streamed.grade).toBe("UNAVAILABLE");
    expect(streamed.reason).toMatchObject({ code: "TOO_LARGE", retry: "never" });
    expect(fetches).toBe(0);
  });
});

describe("H7: a person cancelling a stream mid-download", () => {
  it("the result is CANCELLED, never a transient UNAVAILABLE", async () => {
    const bytes = new Uint8Array(4096).map((_, i) => i & 0xff);
    const fetch = (async (_url: string, init: { signal?: AbortSignal }) => {
      let i = 0;
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () => "",
        arrayBuffer: async () => bytes.slice().buffer,
        body: {
          getReader: () => ({
            read: () =>
              new Promise((resolve, reject) => {
                if (i++ === 0) return resolve({ done: false, value: bytes.slice(0, 1024) });
                // the rest is slow; an abort ends the read, as fetch does
                const t = setTimeout(
                  () => resolve({ done: false, value: bytes.slice(1024) }),
                  5000,
                );
                init.signal?.addEventListener("abort", () => {
                  clearTimeout(t);
                  reject(new DOMException("aborted", "AbortError"));
                });
              }),
            cancel: async () => {},
          }),
        },
      };
    }) as unknown as FetchLike;
    const efs = createEfs({
      rpcs: ["http://127.0.0.1:1"],
      deployment,
      fetch,
      gateways: { ipfs: ["https://ipfs.example"] },
    });
    const { stream, result } = streamUnverified(efs, openedAt(`ipfs://${CID}`, bytes));
    const reader = stream.getReader();
    await reader.read(); // the first 1,024 bytes
    const pending = reader.read().catch(() => {}); // a pull waiting on the slow body
    await sleep(20);
    await reader.cancel(); // the person closes the player
    await pending;
    expect((await result).reason?.code).toBe("CANCELLED");
  });
});
