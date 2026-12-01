// SPDX-License-Identifier: MIT
// A mock Bee for tests: the slice of Bee's HTTP API the SDK uses (upload, read, stamps), in memory, with switches for
// the failure cases. Portable (no Node imports): pass `bee.fetch` as a client's or uploader's fetch, call
// `bee.handle(request)` from a Playwright `page.route`, or serve it over HTTP with `serveMockBee` (`@efs/sdk/node`).
// Its references are a deterministic stand-in (keccak256 of the name, content type and bytes), NOT Swarm's: they
// have a real root's shape (64 hex), which is all a reader or writer may rely on.
import { keccak256 } from "viem";
import { utf8DecodeLossy, utf8Encode } from "../core/platform.js";

/**
 * - "ok": behaves like Bee.
 * - "wrong-bytes": reads serve other bytes of the same length (a digest MISMATCH).
 * - "unavailable": every request answers 503.
 * - "feed": reads carry `Swarm-Feed-Index`, as Bee marks content served through a feed.
 * - "redirect": reads answer 302 to an error page, as some public gateways do for a missing root.
 */
export type MockBeeMode = "ok" | "wrong-bytes" | "unavailable" | "feed" | "redirect";

export interface MockBeeRequest {
  method: string;
  /** Absolute or origin-relative ("/bzz/…"). */
  url: string;
  headers?: Readonly<Record<string, string>>;
  body?: Uint8Array | string | null | undefined;
}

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

export interface MockBee {
  /** The origin to configure (`gateways.swarm`, `uploadToSwarm({ endpoint })`); `fetch` answers any origin. */
  readonly origin: string;
  /** Switch at any time; applies to the next request. */
  mode: MockBeeMode;
  /** Every upload, in order. */
  readonly uploads: readonly MockBeeUpload[];
  /** Batches `GET /stamps/<id>` knows. Add or change entries at any time. */
  readonly stamps: Map<string, { usable: boolean; batchTTL: number }>;
  /** Every request, in order: method and path (with query). */
  readonly log: readonly { method: string; path: string }[];
  handle(req: MockBeeRequest): Promise<MockBeeResponse>;
  /** A fetch for createEfs({ fetch }) or uploadToSwarm({ fetch }). Only this Bee's API is answered (404 otherwise). */
  fetch(
    input: string,
    init: { method: string; headers?: Record<string, string>; body?: unknown },
  ): Promise<{
    ok: boolean;
    status: number;
    headers: { get(name: string): string | null };
    text(): Promise<string>;
    arrayBuffer(): Promise<ArrayBuffer>;
  }>;
}

const json = (status: number, value: unknown): MockBeeResponse => ({
  status,
  headers: { "content-type": "application/json" },
  body: utf8Encode(JSON.stringify(value)),
});

/** A fresh mock Bee (see the module comment). */
export function mockBee(o: { origin?: string } = {}): MockBee {
  const origin = (o.origin ?? "http://localhost:1633").replace(/\/+$/, "");
  const uploads: MockBeeUpload[] = [];
  const stamps = new Map<string, { usable: boolean; batchTTL: number }>();
  const log: { method: string; path: string }[] = [];
  const byRef = new Map<string, MockBeeUpload>();
  const bee: MockBee = {
    origin,
    mode: "ok",
    uploads,
    stamps,
    log,
    async handle(req) {
      const m = /^(?:[a-z]+:\/\/[^/]+)?(\/[^?#]*)(\?[^#]*)?/i.exec(req.url);
      const path = m?.[1] ?? "/";
      const query = new Map<string, string>();
      for (const kv of (m?.[2] ?? "").replace(/^\?/, "").split("&")) {
        if (!kv) continue;
        const [k, v = ""] = kv.split("=");
        query.set(decodeURIComponent(k as string), decodeURIComponent(v));
      }
      log.push({ method: req.method, path: `${path}${m?.[2] ?? ""}` });
      if (bee.mode === "unavailable") return json(503, { code: 503, message: "unavailable" });
      const header = (n: string): string | undefined => {
        for (const [k, v] of Object.entries(req.headers ?? {})) if (k.toLowerCase() === n) return v;
        return undefined;
      };
      if (req.method === "POST" && path === "/bzz") {
        const bytes =
          typeof req.body === "string" ? utf8Encode(req.body) : (req.body ?? new Uint8Array());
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
        const s = stamps.get(path.slice("/stamps/".length).toLowerCase());
        return s
          ? json(200, {
              batchID: path.slice(8),
              usable: s.usable,
              batchTTL: s.batchTTL,
              exists: true,
            })
          : json(404, { code: 404, message: "issuer does not exist" });
      }
      const r = /^\/bzz\/([0-9a-f]{64})(\/.*)?$/.exec(path);
      if (req.method === "GET" && r) {
        const ref = r[1] as string;
        if (r[2] === undefined)
          return { status: 308, headers: { location: `/bzz/${ref}/` }, body: new Uint8Array() };
        if (bee.mode === "redirect")
          return { status: 302, headers: { location: "/error" }, body: new Uint8Array() };
        const up = byRef.get(ref);
        const sub = decodeURIComponent((r[2] as string).slice(1));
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
      const res = await bee.handle({
        method: init.method,
        url: input,
        headers: init.headers ?? {},
        body: init.body as Uint8Array | string | undefined,
      });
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
    },
  };
  return bee;
}
