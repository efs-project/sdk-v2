// SPDX-License-Identifier: MIT
// A mock Bee for tests: the slice of Bee's HTTP API the SDK uses (upload, read, stamps), in memory, with switches for
// the failure cases. Portable (no Node imports). Its references are a deterministic stand-in, not Swarm's.
import { keccak256 } from "viem";
import { setTimer, utf8DecodeLossy, utf8Encode } from "../core/platform.js";

/**
 * The mock Bee's behaviour, switched at any time. In "ok" it behaves like Bee; "wrong-bytes" serves other bytes of the same
 * length (a digest MISMATCH); "unavailable" answers 503 to everything; "feed" marks reads with `Swarm-Feed-Index`
 * (content served through a feed); "redirect" answers reads with a 302 to an error page (as some public gateways do
 * for a missing root); "refuse-upload" answers uploads 402 (no usable postage batch).
 */
export type MockBeeMode =
  | "ok"
  | "wrong-bytes"
  | "unavailable"
  | "feed"
  | "redirect"
  | "refuse-upload";

export interface MockBeeRequest {
  method: string;
  /** Absolute or origin-relative ("/bzz/…"). */
  url: string;
  headers?: Readonly<Record<string, string>>;
  body?: Uint8Array | string | null | undefined;
}

/**
 * A response, with CORS headers a page can read (any origin; `swarm-feed-index` exposed). In a Playwright route, fulfil
 * with `route.fulfill({ status, headers, body: Buffer.from(res.body) })` (a Uint8Array body is not sent as bytes).
 */
export interface MockBeeResponse {
  status: number;
  headers: Record<string, string>;
  body: Uint8Array;
}

export interface MockBeeUpload {
  reference: string;
  name: string;
  contentType: string;
  /** The swarm-postage-batch-id header, when one was sent. */
  batchId?: string;
  bytes: Uint8Array;
}

type FetchResult = {
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
};
type FetchInit = { method: string; headers?: Record<string, string>; body?: unknown };

export interface MockBee {
  /** The origin it answers as: the one to configure (`gateways.swarm`, `uploadToSwarm({ endpoint })`). */
  readonly origin: string;
  /** Switch at any time; applies to the next request. */
  mode: MockBeeMode;
  /** Milliseconds to wait before each answer (default 0): a slow Bee. */
  delayMs: number;
  /** Every upload, in order. */
  readonly uploads: readonly MockBeeUpload[];
  /** Batches `GET /stamps/<id>` knows (lowercase hex). Add or change entries at any time. */
  readonly stamps: Map<string, { usable: boolean; batchTTL: number }>;
  /** Every request, in order: method and path (with query). */
  readonly log: readonly { method: string; path: string }[];
  /** Answer one request, whatever its origin (a route handler has already chosen it). */
  handle(req: MockBeeRequest): Promise<MockBeeResponse>;
  /**
   * A fetch for createEfs({ fetch }) or uploadToSwarm({ fetch }): requests to `origin` are answered here, everything
   * else (the client's RPC) goes to `fallback` (default: a 404).
   */
  fetch(input: string, init: FetchInit): Promise<FetchResult>;
}

const CORS: Readonly<Record<string, string>> = {
  "access-control-allow-origin": "*",
  "access-control-expose-headers": "swarm-feed-index, content-length, content-type",
};
const json = (status: number, value: unknown): MockBeeResponse => ({
  status,
  headers: { ...CORS, "content-type": "application/json" },
  body: utf8Encode(JSON.stringify(value)),
});
const empty = (status: number, headers: Record<string, string> = {}): MockBeeResponse => ({
  status,
  headers: { ...CORS, ...headers },
  body: new Uint8Array(),
});

/** The largest upload the mock takes (64 MiB): more answers 413. */
const MAX_UPLOAD = 64 * 1024 * 1024;

/**
 * A fresh in-memory Bee for tests, with switches for the failure cases (`mode`, `delayMs`). Use its `fetch` as a
 * client's or uploader's fetch (`fallback` takes every other request), call `handle(request)` from a Playwright
 * `page.route` (see MockBeeResponse), or serve it over HTTP with `serveMockBee` from `@efs/sdk/node`. It answers
 * `POST /bzz?name=` (201 `{ reference }`), `GET /bzz/<ref>/` and `/bzz/<ref>/<name>` (the bytes), `/bzz/<ref>` (308
 * to the slash form, as Bee does), `GET /stamps/<id>`, and CORS preflights. Its references are a deterministic
 * stand-in (keccak256 of the name, content type and bytes), not Swarm's: they have a root's shape (64 hex), which is
 * all a reader or writer may rely on.
 */
export function mockBee(
  o: { origin?: string; fallback?: (input: string, init: FetchInit) => Promise<FetchResult> } = {},
): MockBee {
  const origin = (o.origin ?? "http://localhost:1633").replace(/\/+$/, "");
  const uploads: MockBeeUpload[] = [];
  const stamps = new Map<string, { usable: boolean; batchTTL: number }>();
  const log: { method: string; path: string }[] = [];
  const byRef = new Map<string, MockBeeUpload>();
  const toResult = (res: MockBeeResponse): FetchResult => {
    const lower = Object.fromEntries(
      Object.entries(res.headers).map(([k, v]) => [k.toLowerCase(), v]),
    );
    return {
      ok: res.status >= 200 && res.status < 300,
      status: res.status,
      headers: { get: (n: string) => lower[n.toLowerCase()] ?? null },
      text: async () => utf8DecodeLossy(res.body),
      arrayBuffer: async () => res.body.slice().buffer,
    };
  };
  const bee: MockBee = {
    origin,
    mode: "ok",
    delayMs: 0,
    uploads,
    stamps,
    log,
    async handle(req) {
      if (bee.delayMs > 0) await new Promise<void>((r) => setTimer(() => r(), bee.delayMs));
      const m = /^(?:[a-z]+:\/\/[^/]+)?(\/[^?#]*)(\?[^#]*)?/i.exec(req.url);
      const path = m?.[1] ?? "/";
      const query = new Map<string, string>();
      for (const kv of (m?.[2] ?? "").replace(/^\?/, "").split("&")) {
        if (!kv) continue;
        const [k, v = ""] = kv.split("=");
        try {
          query.set(decodeURIComponent(k as string), decodeURIComponent(v));
        } catch {
          return json(400, { code: 400, message: "malformed query" });
        }
      }
      log.push({ method: req.method, path: `${path}${m?.[2] ?? ""}` });
      if (req.method === "OPTIONS")
        return empty(204, {
          "access-control-allow-methods": "GET, POST, OPTIONS",
          "access-control-allow-headers": "content-type, swarm-postage-batch-id",
        });
      if (bee.mode === "unavailable") return json(503, { code: 503, message: "unavailable" });
      const header = (n: string): string | undefined => {
        for (const [k, v] of Object.entries(req.headers ?? {})) if (k.toLowerCase() === n) return v;
        return undefined;
      };
      if (req.method === "POST" && path === "/bzz") {
        if (bee.mode === "refuse-upload")
          return json(402, { code: 402, message: "batch not usable" });
        const bytes =
          typeof req.body === "string" ? utf8Encode(req.body) : (req.body ?? new Uint8Array());
        if (bytes.length > MAX_UPLOAD) return json(413, { code: 413, message: "too large" });
        const name = query.get("name") ?? "";
        const contentType = header("content-type") ?? "application/octet-stream";
        const tag = utf8Encode(`mock-bee/1\0${name}\0${contentType}\0`);
        const all = new Uint8Array(tag.length + bytes.length);
        all.set(tag);
        all.set(bytes, tag.length);
        const reference = keccak256(all).slice(2);
        const batchId = header("swarm-postage-batch-id");
        const up: MockBeeUpload = {
          reference,
          name,
          contentType,
          ...(batchId ? { batchId } : {}),
          bytes: bytes.slice(),
        };
        uploads.push(up);
        byRef.set(reference, up);
        return json(201, { reference });
      }
      if (req.method === "GET" && path.startsWith("/stamps/")) {
        const id = path.slice("/stamps/".length).toLowerCase();
        const s = stamps.get(id);
        return s
          ? json(200, { batchID: id, usable: s.usable, batchTTL: s.batchTTL, exists: true })
          : json(404, { code: 404, message: "issuer does not exist" });
      }
      const r = /^\/bzz\/([0-9a-f]{64})(\/.*)?$/.exec(path);
      if (req.method === "GET" && r) {
        const ref = r[1] as string;
        if (r[2] === undefined) return empty(308, { location: `/bzz/${ref}/` });
        if (bee.mode === "redirect") return empty(302, { location: "/error" });
        const up = byRef.get(ref);
        let sub: string;
        try {
          sub = decodeURIComponent((r[2] as string).slice(1));
        } catch {
          return json(400, { code: 400, message: "malformed path" });
        }
        if (!up || (sub !== "" && sub !== up.name))
          return json(404, { code: 404, message: "not found" });
        let bytes = up.bytes;
        if (bee.mode === "wrong-bytes") {
          bytes = up.bytes.slice();
          if (bytes.length) bytes[bytes.length - 1] = (bytes[bytes.length - 1] as number) ^ 0xff;
          else bytes = utf8Encode("x");
        }
        return {
          status: 200,
          headers: {
            ...CORS,
            "content-type": up.contentType,
            "content-length": String(bytes.length),
            ...(bee.mode === "feed" ? { "swarm-feed-index": "0000000000000000" } : {}),
          },
          body: bytes,
        };
      }
      return json(404, { code: 404, message: "not found" });
    },
    async fetch(input, init) {
      if (input !== origin && !input.startsWith(`${origin}/`))
        return o.fallback ? o.fallback(input, init) : toResult(json(404, { code: 404 }));
      return toResult(
        await bee.handle({
          method: init.method,
          url: input,
          headers: init.headers ?? {},
          body: init.body as Uint8Array | string | undefined,
        }),
      );
    },
  };
  return bee;
}
