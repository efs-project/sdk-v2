// SPDX-License-Identifier: MIT
// Helpers for the range-manifest experiment's integration test and bench (docs/design/range-manifest-experiment.md):
//   - serveCarrier: a local stub carrier on 127.0.0.1 (an ephemeral port), honouring Range or ignoring it, with optional
//     injected latency. Files are bytes in memory or a file on disk. Every response is logged with the body bytes the
//     server wrote before the client stopped reading.
//   - independentRead: READER 2, a minimal implementation of the note's reader written from the note alone, with
//     node:crypto and fetch only (it imports nothing from the SDK): parse the manifest words, fetch the covering chunks
//     with one Range request (bounded the same way when a carrier ignores Range), fetch (B)'s proof slots, check every
//     chunk, return the range.
//   - seeded / fragmentedMp4 / mp4Boxes: generated fixtures, never committed.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export type Served = Uint8Array | { path: string; size: number };
export interface CarrierLog {
  path: string;
  range: string | null;
  status: number;
  /** Body bytes the server wrote before the response ended or the client went away. */
  written: number;
  aborted: boolean;
}
export interface Carrier {
  url: string;
  log: CarrierLog[];
  files: Map<string, Served>;
  close(): Promise<void>;
}

const sizeOf = (f: Served): number => (f instanceof Uint8Array ? f.length : f.size);

/** A local stub carrier. `honourRange: false` sends the whole body with 200 whatever Range says. */
export async function serveCarrier(opts: {
  honourRange: boolean;
  latencyMs?: number;
  /** Send the headers, then one body byte every `dripMs` until the client goes away (a slow-drip carrier). */
  dripMs?: number;
  /** Awaited before a Range request's response (a held answer); whole requests are answered at once. */
  hold?: () => Promise<void>;
  /** Send the body in two writes, split at this offset of the file, 30 ms apart (the framing a client sees). */
  splitAt?: number;
  /** Send the body without a length and never end it (the client sees no EOF). */
  hang?: boolean;
  files?: Map<string, Served>;
}): Promise<Carrier> {
  const files = opts.files ?? new Map<string, Served>();
  const log: CarrierLog[] = [];
  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const path = (req.url ?? "/").split("?")[0] as string;
    const f = files.get(path);
    const range = req.headers.range ?? null;
    const entry: CarrierLog = { path, range, status: 0, written: 0, aborted: false };
    log.push(entry);
    if (opts.latencyMs) await new Promise((r) => setTimeout(r, opts.latencyMs));
    if (opts.hold && range) await opts.hold();
    if (!f) {
      entry.status = 404;
      res.writeHead(404).end();
      return;
    }
    const size = sizeOf(f);
    let start = 0;
    let end = size; // exclusive
    let status = 200;
    const m = range ? /^bytes=(\d+)-(\d*)$/.exec(range) : null;
    if (opts.honourRange && m) {
      start = Number(m[1]);
      end = m[2] ? Math.min(size, Number(m[2]) + 1) : size;
      if (start >= size || end <= start) {
        entry.status = 416;
        res.writeHead(416, { "content-range": `bytes */${size}` }).end();
        return;
      }
      status = 206;
    }
    entry.status = status;
    res.writeHead(status, {
      "content-type": "application/octet-stream",
      ...(opts.hang ? {} : { "content-length": String(end - start) }),
      "accept-ranges": opts.honourRange ? "bytes" : "none",
      ...(status === 206 ? { "content-range": `bytes ${start}-${end - 1}/${size}` } : {}),
    });
    res.on("close", () => {
      if (!res.writableFinished) entry.aborted = true;
    });
    if ((opts.splitAt !== undefined || opts.hang) && f instanceof Uint8Array) {
      const cut = Math.min(end, Math.max(start, opts.splitAt ?? end));
      res.write(f.subarray(start, cut));
      entry.written += cut - start;
      await new Promise((r) => setTimeout(r, 30));
      if (cut < end) {
        res.write(f.subarray(cut, end));
        entry.written += end - cut;
      }
      if (!opts.hang) res.end();
      return;
    }
    if (opts.dripMs && f instanceof Uint8Array) {
      for (let at = start; at < end && !res.destroyed; at++) {
        res.write(f.subarray(at, at + 1));
        entry.written++;
        await new Promise((r) => setTimeout(r, opts.dripMs));
      }
      res.end();
      return;
    }
    if (f instanceof Uint8Array) {
      const STEP = 64 * 1024;
      for (let at = start; at < end; at += STEP) {
        if (res.destroyed) return;
        const piece = f.subarray(at, Math.min(end, at + STEP));
        entry.written += piece.length;
        if (!res.write(piece))
          await new Promise<void>((r) => {
            const done = () => {
              res.off("drain", done);
              res.off("close", done);
              r();
            };
            res.once("drain", done);
            res.once("close", done);
          });
      }
      res.end();
      return;
    }
    const stream = createReadStream(f.path, { start, end: end - 1, highWaterMark: 64 * 1024 });
    stream.on("data", (c) => {
      entry.written += (c as Buffer).length;
    });
    res.on("close", () => stream.destroy());
    stream.pipe(res);
  };
  const server = createServer((req, res) => {
    handle(req, res).catch(() => res.destroy());
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    log,
    files,
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}

// ---- READER 2: from the design note only

const H = (...parts: Uint8Array[]) => {
  const h = createHash("sha256");
  for (const p of parts) h.update(p);
  return new Uint8Array(h.digest());
};
const same = (a: Uint8Array, b: Uint8Array) => Buffer.from(a).equals(Buffer.from(b));
const big = (b: Uint8Array, w: number) =>
  BigInt(`0x${Buffer.from(b.subarray(w * 32, w * 32 + 32)).toString("hex")}`);

export class Reader2Refusal extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

/** Parse a manifest per the note's table (refuses what the note refuses). */
export function parseManifest2(b: Uint8Array) {
  const profile = Buffer.alloc(32);
  profile.write("efs-range-manifest-exp/0", "ascii");
  if (b.length < 288 || !same(b.subarray(0, 32), profile)) throw new Reader2Refusal("MALFORMED");
  const shape = big(b, 1);
  const L = big(b, 4);
  const C = big(b, 6);
  const n = big(b, 7);
  if (shape !== 1n && shape !== 2n) throw new Reader2Refusal("MALFORMED");
  if (L < 1n || C < 4096n || C > 8388608n || C % 4096n !== 0n)
    throw new Reader2Refusal("MALFORMED");
  if (n !== (L + C - 1n) / C) throw new Reader2Refusal("MALFORMED");
  if (b.length !== 256 + 32 * (shape === 1n ? Number(n) : 1)) throw new Reader2Refusal("MALFORMED");
  return {
    shape: shape === 1n ? ("flat" as const) : ("tree" as const),
    revision: `0x${Buffer.from(b.subarray(64, 96)).toString("hex")}`,
    descriptor: `0x${Buffer.from(b.subarray(96, 128)).toString("hex")}`,
    length: L,
    sha256: `0x${Buffer.from(b.subarray(160, 192)).toString("hex")}`,
    chunkSize: Number(C),
    n: Number(n),
    body: b.subarray(256),
  };
}

/** Fold per the note's `verify`. */
function fold2(
  root: Uint8Array,
  n: number,
  i: number,
  h: Uint8Array,
  proof: Uint8Array[],
): boolean {
  let x = H(Uint8Array.of(0), h);
  let idx = i;
  let p = 0;
  for (let len = n; len > 1; len = (len + 1) >> 1) {
    if (idx === len - 1 && len % 2 === 1) {
      idx >>= 1;
      continue;
    }
    const s = proof[p++];
    if (!s) return false;
    x = idx % 2 === 0 ? H(Uint8Array.of(1), x, s) : H(Uint8Array.of(1), s, x);
    idx >>= 1;
  }
  return p === proof.length && same(x, root);
}
const depth2 = (n: number) => {
  let d = 0;
  for (let len = n; len > 1; len = Math.ceil(len / 2)) d++;
  return d;
};
const proofLen2 = (n: number, i: number) => {
  let k = 0;
  let idx = i;
  for (let len = n; len > 1; len = (len + 1) >> 1) {
    if (!(idx === len - 1 && len % 2 === 1)) k++;
    idx >>= 1;
  }
  return k;
};

/** GET [a, b) with Range; a 200 is used only when a ≤ margin (then its first `a` bytes are dropped). */
async function get2(url: string, a: number, b: number, margin: number): Promise<Uint8Array> {
  const ctl = new AbortController();
  const res = await fetch(url, {
    headers: { range: `bytes=${a}-${b - 1}` },
    signal: ctl.signal,
    redirect: "manual",
  });
  try {
    if (res.status === 200 && a > margin) throw new Reader2Refusal("RANGE_IGNORED");
    if (res.status !== 200 && res.status !== 206) throw new Reader2Refusal("UNAVAILABLE");
    const skip = res.status === 200 ? a : 0;
    const want = b - a;
    const out = new Uint8Array(want);
    let got = 0;
    let seen = 0;
    const reader = res.body?.getReader();
    if (!reader) throw new Reader2Refusal("UNAVAILABLE");
    while (got < want) {
      const { done, value } = await reader.read();
      if (done) throw new Reader2Refusal("UNAVAILABLE");
      let v = value;
      if (seen < skip) {
        const drop = Math.min(skip - seen, v.length);
        seen += drop;
        v = v.subarray(drop);
      }
      const n = Math.min(v.length, want - got);
      out.set(v.subarray(0, n), got);
      got += n;
    }
    return out;
  } finally {
    ctl.abort();
  }
}

/** READER 2: the range [offset, offset + length) of `carrier`, checked against `manifest` (and `proofs` for (B)). */
export async function independentRead(
  manifestBytes: Uint8Array,
  carrier: string,
  offset: number,
  length: number,
  o: { proofs?: string; margin?: number } = {},
): Promise<Uint8Array> {
  const m = parseManifest2(manifestBytes);
  const L = Number(m.length);
  const C = m.chunkSize;
  const end = Math.min(L, offset + length);
  const first = Math.floor(offset / C);
  const last = Math.floor((end - 1) / C);
  const margin = o.margin ?? C;
  let proofs: { h: Uint8Array; nodes: Uint8Array[] }[] = [];
  if (m.shape === "tree") {
    if (!o.proofs) throw new Reader2Refusal("PROOF_UNAVAILABLE");
    const D = depth2(m.n);
    const S = 32 * (D + 1);
    const raw = await get2(o.proofs, first * S, (last + 1) * S, margin);
    proofs = [];
    for (let i = first; i <= last; i++) {
      const slot = raw.subarray((i - first) * S, (i - first + 1) * S);
      const k = proofLen2(m.n, i);
      if (slot.subarray(32 + 32 * k).some((x) => x !== 0))
        throw new Reader2Refusal("PROOF_MALFORMED");
      const nodes = Array.from({ length: k }, (_, j) => slot.subarray(32 + 32 * j, 64 + 32 * j));
      const h = slot.subarray(0, 32);
      if (!fold2(m.body.subarray(0, 32), m.n, i, h, nodes))
        throw new Reader2Refusal("PROOF_MISMATCH");
      proofs.push({ h, nodes });
    }
  }
  const chunkEnd = Math.min(L, (last + 1) * C);
  const raw = await get2(carrier, first * C, chunkEnd, margin);
  for (let i = first; i <= last; i++) {
    const chunk = raw.subarray((i - first) * C, Math.min(raw.length, (i - first + 1) * C));
    if (chunk.length !== Math.min(C, L - i * C)) throw new Reader2Refusal("CHUNK_MISMATCH");
    const h = H(chunk);
    const want = m.shape === "flat" ? m.body.subarray(32 * i, 32 * i + 32) : proofs[i - first]?.h;
    if (!want || !same(h, want)) throw new Reader2Refusal("CHUNK_MISMATCH");
  }
  return raw.slice(offset - first * C, end - first * C);
}

// ---- fixtures

/** Deterministic pseudo-random bytes (xorshift32 from `seed`). */
export function seeded(n: number, seed = 0x73): Uint8Array {
  const out = new Uint8Array(n);
  let x = seed >>> 0 || 1;
  for (let i = 0; i < n; i++) {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    out[i] = x & 0xff;
  }
  return out;
}

export const FFMPEG = "/opt/homebrew/bin/ffmpeg";
export const hasFfmpeg = (): boolean => existsSync(FFMPEG);

/**
 * A prepared fragmented MP4: testsrc video plus a sine tone, `seconds` long, H.264 with a keyframe every `gop` frames
 * at 30 fps (no scene-cut keyframes), one fragment per keyframe, an empty moov (init segment = ftyp + moov).
 */
export function fragmentedMp4(
  out: string,
  seconds: number,
  o: { size?: string; gop?: number } = {},
): void {
  execFileSync(
    FFMPEG,
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      `testsrc=size=${o.size ?? "640x360"}:rate=30`,
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:sample_rate=48000",
      "-t",
      String(seconds),
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-pix_fmt",
      "yuv420p",
      "-g",
      String(o.gop ?? 60),
      "-keyint_min",
      String(o.gop ?? 60),
      "-sc_threshold",
      "0",
      "-c:a",
      "aac",
      "-b:a",
      "64k",
      "-movflags",
      "+frag_keyframe+empty_moov+default_base_moof",
      "-f",
      "mp4",
      out,
    ],
    { stdio: "ignore" },
  );
  if (!statSync(out).size) throw new Error("ffmpeg wrote nothing");
}

/** The top-level boxes of an MP4: type, offset and size. */
export function mp4Boxes(b: Uint8Array): { type: string; start: number; size: number }[] {
  const out: { type: string; start: number; size: number }[] = [];
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  for (let at = 0; at + 8 <= b.length; ) {
    let size = dv.getUint32(at);
    const type = Buffer.from(b.subarray(at + 4, at + 8)).toString("latin1");
    if (size === 1) size = Number(dv.getBigUint64(at + 8));
    if (size === 0) size = b.length - at;
    if (size < 8) break;
    out.push({ type, start: at, size });
    at += size;
  }
  return out;
}
