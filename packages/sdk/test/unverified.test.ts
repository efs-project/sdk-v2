// SPDX-License-Identifier: MIT
// The unverified opt-in for external files: bytes as they arrive, the grade at the end, fail-over only before the
// first byte, and a final MISMATCH that is loud. No chain needed: an external read makes no RPC calls.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sha256 } from "viem";
import { describe, expect, it } from "vitest";
import type { FetchLike } from "../src/chain/rpc.ts";
import { createEfs } from "../src/client.ts";
import { EfsFault } from "../src/core/errors.ts";
import type { Hex, RecordId, SubjectId } from "../src/core/hex.ts";
import type { OpenedFile } from "../src/files/bytes.ts";
import { type UnverifiedChunks, unverifiedChunks } from "../src/files/unverified.ts";

const deployment = JSON.parse(
  readFileSync(join(import.meta.dirname, "../fixtures/rpc/deployment.json"), "utf8"),
) as unknown;
const enc = (s: string) => new TextEncoder().encode(s);
const CONTENT = [enc("frame-1 "), enc("frame-2 "), enc("frame-3\n")];
const concat = (parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};
const ALL = enc("frame-1 frame-2 frame-3\n");

const external = (...uris: string[]): OpenedFile => ({
  file: `0x${"01".repeat(32)}` as SubjectId,
  revision: `0x${"02".repeat(32)}` as RecordId,
  author: null,
  revisionPublisher: `0x${"0".repeat(64)}` as never,
  size: BigInt(ALL.length),
  sha256: sha256(ALL) as Hex,
  layout: "external",
  locations: uris.map((uri) => ({ scheme: "https", uri })),
});

interface Serve {
  status?: number;
  parts?: Uint8Array[];
  /** The declared Content-Length; null: none (a chunked answer). Default: the body's own length. */
  length?: number | null;
  breakAfter?: number;
  hang?: boolean;
}
/** A fake gateway: per URL, a status and a body that arrives in parts. Records what was fetched and cancelled. */
function gateway(routes: Record<string, Serve>) {
  const log = { fetched: [] as string[], cancelled: 0 };
  const fetch: FetchLike = async (url) => {
    log.fetched.push(url);
    const r = routes[url] ?? { status: 404 };
    const parts = r.parts ?? CONTENT;
    const length = r.length === undefined ? parts.reduce((n, p) => n + p.length, 0) : r.length;
    let i = 0;
    return {
      ok: (r.status ?? 200) < 300,
      status: r.status ?? 200,
      headers: {
        get: (n: string) => (n === "content-length" && length !== null ? String(length) : null),
      },
      text: async () => "",
      arrayBuffer: async () => new ArrayBuffer(0),
      body: {
        getReader: () => ({
          async read() {
            if (r.hang) return new Promise<never>(() => {});
            if (r.breakAfter !== undefined && i === r.breakAfter)
              throw new Error("connection reset");
            return i < parts.length ? { done: false, value: parts[i++] } : { done: true };
          },
          async cancel() {
            log.cancelled++;
          },
        }),
      },
    };
  };
  return { fetch, log };
}
// Publisher https:// locations are off by default (privacy); these tests opt in as an app's "always" setting would.
const HTTPS = ["https", "ipfs", "ar", "data"];
const client = (fetch: FetchLike, timeoutMs?: number, maxBytes?: bigint) =>
  createEfs({
    rpcs: ["http://127.0.0.1:1"],
    deployment,
    fetch,
    gateways: {
      allowSchemes: HTTPS,
      ...(timeoutMs ? { timeoutMs } : {}),
      ...(maxBytes !== undefined ? { maxBytes } : {}),
    },
  });

async function drain(it: UnverifiedChunks): Promise<{ parts: Uint8Array[]; error?: EfsFault }> {
  const parts: Uint8Array[] = [];
  try {
    for await (const p of it) parts.push(p);
    return { parts };
  } catch (e) {
    if (e instanceof EfsFault) return { parts, error: e };
    throw e;
  }
}

describe("unverifiedChunks (external)", () => {
  it("emits bytes as they arrive and settles VERIFIED once the whole body is read", async () => {
    const g = gateway({ "https://a.example/f": {} });
    const it = unverifiedChunks(client(g.fetch), external("https://a.example/f"));
    const { parts, error } = await drain(it);
    expect(error).toBeUndefined();
    expect(parts.map((p) => new TextDecoder().decode(p))).toEqual([
      "frame-1 ",
      "frame-2 ",
      "frame-3\n",
    ]);
    expect(await it.result).toMatchObject({ grade: "VERIFIED", emitted: BigInt(ALL.length) });
  });

  it("a bad digest after the bytes are out is a final MISMATCH: the stream errors and result says so", async () => {
    const g = gateway({
      "https://a.example/f": { parts: [enc("frame-1 "), enc("frame-X "), enc("frame-3\n")] },
      "https://b.example/f": {},
    });
    const it = unverifiedChunks(
      client(g.fetch),
      external("https://a.example/f", "https://b.example/f"),
    );
    const { parts, error } = await drain(it);
    expect(parts.length).toBe(3);
    expect(error?.code).toBe("STREAM_FAILED");
    expect((await it.result).grade).toBe("MISMATCH");
    expect(g.log.fetched).toEqual(["https://a.example/f"]); // never a silent switch after bytes went out
  });

  it("fails over before the first byte on an HTTP error", async () => {
    const g = gateway({
      "https://a.example/f": { status: 502 },
      "https://b.example/f": {},
    });
    const it = unverifiedChunks(
      client(g.fetch),
      external("https://a.example/f", "https://b.example/f"),
    );
    expect((await drain(it)).error).toBeUndefined();
    const r = await it.result;
    expect(r.grade).toBe("VERIFIED");
    expect(r.attempts.map((a) => a.outcome)).toEqual(["FAILED", "VERIFIED"]);
  });

  // Under Content-Encoding, Content-Length is the compressed size, and a browser shows a cross-origin gateway's
  // Content-Length but usually not its Content-Encoding: a declared length is never a reason to refuse an answer.
  it("a declared length unlike the file's is no reason to fail over: the bytes decide", async () => {
    const g = gateway({
      "https://b.example/f": { length: 3 },
      "https://c.example/f": {},
    });
    const it = unverifiedChunks(
      client(g.fetch),
      external("https://b.example/f", "https://c.example/f"),
    );
    expect((await drain(it)).error).toBeUndefined();
    const r = await it.result;
    expect(r.grade).toBe("VERIFIED");
    expect(r.attempts.map((a) => a.outcome)).toEqual(["VERIFIED"]);
    expect(g.log.fetched).toEqual(["https://b.example/f"]);
  });

  // A wrong 200 answer (a gateway's error page) must fail over before a byte is emitted, as readBytes does: a
  // declared length unlike the file's is read whole and verified first (a compressed answer verifies that way too).
  it("a wrong page whose declared length is its own fails over, and none of it is emitted", async () => {
    for (const page of [enc("<html>gone</html>"), enc("x".repeat(100))]) {
      const g = gateway({ "https://a.example/f": { parts: [page] }, "https://b.example/f": {} });
      const it = unverifiedChunks(
        client(g.fetch),
        external("https://a.example/f", "https://b.example/f"),
      );
      const { parts, error } = await drain(it);
      expect(error).toBeUndefined();
      expect(concat(parts)).toEqual(ALL);
      const r = await it.result;
      expect(r.grade).toBe("VERIFIED");
      expect(r.attempts.map((a) => a.outcome)).toEqual(["MISMATCH", "VERIFIED"]);
    }
  });

  it("an answer with no declared length whose first chunk is longer than the file fails over", async () => {
    const g = gateway({
      "https://a.example/f": { parts: [enc("y".repeat(100))], length: null },
      "https://b.example/f": {},
    });
    const it = unverifiedChunks(
      client(g.fetch),
      external("https://a.example/f", "https://b.example/f"),
    );
    const { parts, error } = await drain(it);
    expect(error).toBeUndefined();
    expect(concat(parts)).toEqual(ALL);
    expect((await it.result).attempts.map((a) => a.outcome)).toEqual(["MISMATCH", "VERIFIED"]);
  });

  // Over the cap the stream is the only reader (readBytes says TOO_LARGE; checkRetrieval has no cap), so a header is
  // never a refusal there: a gateway whose declared length is unlike the file's is tried last, then streamed.
  it("over the cap, a declared length unlike the file's is tried last, after the others", async () => {
    const g = gateway({ "https://a.example/f": { length: 3 }, "https://b.example/f": {} });
    const it = unverifiedChunks(
      client(g.fetch, undefined, 8n),
      external("https://a.example/f", "https://b.example/f"),
    );
    const { parts, error } = await drain(it);
    expect(error).toBeUndefined();
    expect(concat(parts)).toEqual(ALL);
    expect((await it.result).attempts.map((a) => a.outcome)).toEqual(["FAILED", "VERIFIED"]);
    expect(g.log.fetched).toEqual(["https://a.example/f", "https://b.example/f"]);
  });

  it("over the cap, a compressed answer from the only gateway is streamed as a last resort and verifies", async () => {
    const g = gateway({ "https://a.example/f": { length: 7 } }); // gzip's size, the right bytes
    const it = unverifiedChunks(client(g.fetch, undefined, 8n), external("https://a.example/f"));
    const { parts, error } = await drain(it);
    expect(error).toBeUndefined();
    expect(concat(parts)).toEqual(ALL);
    const r = await it.result;
    expect(r.grade).toBe("VERIFIED");
    expect(r.attempts.map((a) => a.outcome)).toEqual(["FAILED", "VERIFIED"]);
  });

  it("a cancel while the last gateway's answer is on its way ends CANCELLED", async () => {
    let answer: (() => void) | undefined;
    const fetch: FetchLike = async () => {
      await new Promise<void>((r) => (answer = r));
      return {
        ok: false,
        status: 503,
        headers: { get: () => null },
        text: async () => "",
        arrayBuffer: async () => new ArrayBuffer(0),
      };
    };
    const it = unverifiedChunks(client(fetch), external("https://a.example/f"));
    const first = it.next();
    for (let i = 0; i < 50 && !answer; i++) await new Promise((r) => setTimeout(r, 1));
    const cancelled = it.return();
    answer?.();
    await cancelled;
    await first.catch(() => {});
    expect((await it.result).reason?.code).toBe("CANCELLED");
  });

  it("a cancel while an answer is on its way starts no other gateway", async () => {
    const fetched: string[] = [];
    let answerA: (() => void) | undefined;
    const fetch: FetchLike = async (url) => {
      fetched.push(url);
      if (url.startsWith("https://a.example")) await new Promise<void>((r) => (answerA = r));
      return {
        ok: false,
        status: 503,
        headers: { get: () => null },
        text: async () => "",
        arrayBuffer: async () => new ArrayBuffer(0),
      };
    };
    const it = unverifiedChunks(
      client(fetch),
      external("https://a.example/f", "https://b.example/f"),
    );
    const first = it.next();
    for (let i = 0; i < 50 && !answerA; i++) await new Promise((r) => setTimeout(r, 1));
    // The cancel lands while A's answer is on its way (this fake ignores the abort, as a slow network can): A then
    // answers, and no other gateway may be asked.
    const cancelled = it.return();
    answerA?.();
    await cancelled;
    await first.catch(() => {});
    await new Promise((r) => setTimeout(r, 10));
    expect(fetched).toEqual(["https://a.example/f"]);
  });

  it("a download that breaks mid-body is UNAVAILABLE with the bytes emitted, and is not retried elsewhere", async () => {
    const g = gateway({ "https://a.example/f": { breakAfter: 1 }, "https://b.example/f": {} });
    const it = unverifiedChunks(
      client(g.fetch),
      external("https://a.example/f", "https://b.example/f"),
    );
    const { parts, error } = await drain(it);
    expect(parts.length).toBe(1);
    expect(error?.details).toMatchObject({ grade: "UNAVAILABLE", emitted: 8n });
    expect(g.log.fetched).toEqual(["https://a.example/f"]);
  });

  it("stops as soon as a body runs longer than the file", async () => {
    const g = gateway({
      "https://a.example/f": { parts: [...CONTENT, enc("extra")], length: ALL.length },
    });
    const it = unverifiedChunks(client(g.fetch), external("https://a.example/f"));
    const { parts, error } = await drain(it);
    expect(parts.length).toBe(3);
    expect(error?.details).toMatchObject({ grade: "MISMATCH" });
  });

  it("an idle download times out; return() cancels the body", async () => {
    const hang = gateway({ "https://a.example/f": { hang: true } });
    const slow = unverifiedChunks(client(hang.fetch, 50), external("https://a.example/f"));
    expect((await drain(slow)).error?.details).toMatchObject({ grade: "UNAVAILABLE" });

    const g = gateway({ "https://a.example/f": {} });
    const it = unverifiedChunks(client(g.fetch), external("https://a.example/f"));
    await it.next();
    await it.return();
    expect(g.log.cancelled).toBe(1);
    expect(await it.next()).toEqual({ done: true, value: undefined });
    expect((await it.result).reason?.code).toBe("CANCELLED");
  });

  it("policy still applies: a private-host locator is never fetched", async () => {
    const g = gateway({});
    const it = unverifiedChunks(client(g.fetch), external("https://127.0.0.1/f"));
    expect((await drain(it)).error?.details).toMatchObject({ grade: "POLICY_BLOCKED" });
    expect(g.log.fetched).toEqual([]);
  });

  it("ledger layouts are verified per chunk and settle VERIFIED", async () => {
    const inline: OpenedFile = { ...external(), layout: "inline", inline: ALL, locations: [] };
    const it = unverifiedChunks(client(gateway({}).fetch), inline);
    expect((await drain(it)).parts).toEqual([ALL]);
    expect((await it.result).grade).toBe("VERIFIED");
  });
});
