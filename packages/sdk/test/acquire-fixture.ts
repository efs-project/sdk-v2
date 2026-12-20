// SPDX-License-Identifier: MIT
// Fixtures for acquireFile's tests (issue 97 draft): a deterministic body generator in 64 KiB chunks (its sha256
// computed first by the same generator), a literal external OpenedFile, a synthetic fetch by URL, a trusted test sink
// that can misbehave on purpose, a logging wrapper over any Staging, and OPFS helpers. Not a test file.
import { sha256 } from "@noble/hashes/sha2";
import type { Hex, RecordId, SubjectId } from "../src/core/hex.ts";
import type { BlobLike, StagedSnapshot, Staging, StagingAttempt } from "../src/files/acquire.ts";
import type { OpenedFile } from "../src/files/bytes.ts";

export const KiB = 1024;
export const MiB = 1024 * KiB;
export const CHUNK = 64 * KiB;

/** Chunk `index` of the body for `seed`: xorshift32 words, so each chunk is cheap and the same every time. */
export function chunkAt(seed: number, index: number): Uint8Array {
  const out = new Uint8Array(CHUNK);
  const w = new Uint32Array(out.buffer);
  let x = (Math.imul(seed + 1, 0x9e3779b1) ^ Math.imul(index + 1, 0x85ebca6b)) >>> 0 || 1;
  for (let i = 0; i < w.length; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    w[i] = x >>> 0;
  }
  return out;
}

const hex = (b: Uint8Array): Hex => {
  let h = "0x";
  for (const v of b) h += v.toString(16).padStart(2, "0");
  return h as Hex;
};

/** The sha256 of the first `size` bytes of the body for `seed`, through the same generator. */
export function digestOf(seed: number, size: number): Hex {
  const h = sha256.create();
  for (let at = 0, i = 0; at < size; at += CHUNK, i++) {
    const c = chunkAt(seed, i);
    h.update(size - at < CHUNK ? c.subarray(0, size - at) : c);
  }
  return hex(h.digest());
}

/** sha256 of a Uint8Array, as the SDK writes it. */
export const digestBytes = (b: Uint8Array): Hex => hex(sha256(b));

/** Read a Blob-like snapshot through its stream: length and sha256. */
export async function readBack(b: BlobLike): Promise<{ size: number; sha256: Hex }> {
  const reader = b.stream().getReader();
  const h = sha256.create();
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    size += value.length;
    h.update(value);
  }
  return { size, sha256: hex(h.digest()) };
}

export interface BodyOpts {
  seed: number;
  size: number;
  /** Flip the last byte. */
  flipLast?: boolean;
  /** Append this many bytes past the file. */
  extra?: number;
  /** End the body after this many bytes. */
  cut?: number;
  /** Wait this long before each chunk. */
  delayMs?: number;
  /** Called with the bytes delivered so far before each chunk is enqueued (and once at EOF); may wait. */
  onProgress?: (delivered: number, done: boolean) => void | Promise<void>;
  /** Called when the reader cancels the body. */
  onCancel?: () => void;
}

/** A pull-based streaming body of the generator's bytes. */
export function bodyStream(o: BodyOpts): ReadableStream<Uint8Array> {
  const end = (o.cut ?? o.size) + (o.extra ?? 0);
  let at = 0;
  let i = 0;
  return new ReadableStream<Uint8Array>(
    {
      async pull(ctl) {
        if (at >= end) {
          await o.onProgress?.(at, true);
          ctl.close();
          return;
        }
        if (o.delayMs) await new Promise((r) => setTimeout(r, o.delayMs));
        let c: Uint8Array;
        if (at >= o.size) c = new Uint8Array(Math.min(CHUNK, end - at)).fill(7);
        else {
          const full = chunkAt(o.seed, i++);
          c = full.subarray(0, Math.min(CHUNK, end - at, o.size - at));
          if (o.flipLast && at + c.length === o.size)
            c[c.length - 1] = (c[c.length - 1] ?? 0) ^ 0xff;
        }
        await o.onProgress?.(at, false);
        at += c.length;
        ctl.enqueue(c);
      },
      cancel() {
        o.onCancel?.();
      },
    },
    { highWaterMark: 0 },
  );
}

/** A literal external OpenedFile (no chain), as the stream browser test builds one. */
export function externalFile(size: number, sha: Hex, uris: readonly string[]): OpenedFile {
  return {
    file: `0x${"01".repeat(32)}` as SubjectId,
    revision: `0x${"02".repeat(32)}` as RecordId,
    author: null,
    revisionPublisher: `0x${"0".repeat(64)}` as never,
    size: BigInt(size),
    sha256: sha,
    layout: "external",
    locations: uris.map((uri) => ({ scheme: uri.slice(0, uri.indexOf(":")), uri })),
  };
}

type Answer = () => unknown | Promise<unknown>;
/** A fetch that answers by exact URL and logs every request. An unknown URL is a 404. */
export function routedFetch(routes: Record<string, Answer>): {
  fetch: never;
  calls: string[];
} {
  const calls: string[] = [];
  const fetch = (async (url: string, init?: { signal?: AbortSignal }) => {
    calls.push(url);
    if (init?.signal?.aborted) throw init.signal.reason ?? new Error("aborted");
    const answer = routes[url];
    if (!answer) return new Response("not found", { status: 404 });
    return answer();
  }) as never;
  return { fetch, calls };
}

export const ok = (body: ReadableStream<Uint8Array>): Response => new Response(body);

// ---------------------------------------------------------------------------------------------------------------
// A trusted test sink: records every call in order and misbehaves on request.

export interface SinkOpts {
  /** The write that crosses this many bytes accepts only up to it (a short write). */
  shortWriteAt?: number;
  /** The write that crosses this many bytes throws QuotaExceededError. */
  quotaAt?: number;
  /** After the last write and before the snapshot is captured, change one byte (same length). */
  mutateBeforeFinalize?: boolean;
  /** discard() rejects. */
  failDiscard?: boolean;
  /** estimate() answers this much free space (absent: no estimate method). */
  free?: bigint;
  /** Runs inside discard() before it completes (it may abort the caller, or wait). */
  beforeDiscard?: () => void | Promise<void>;
  /** discard() blocks the thread this long before it completes (a synchronous adapter). */
  syncDiscardMs?: number;
  /** discard() never settles. */
  hangDiscard?: boolean;
  /** release() rejects. */
  failRelease?: boolean;
  /** Each write blocks the thread this long (a synchronous adapter), then succeeds. */
  syncWriteMs?: number;
  /** The snapshot's reads resolve at once (no macrotask between them). */
  instantSnapshot?: boolean;
  /** begin() resolves only after this settles (a late begin). */
  beginGate?: Promise<void>;
  /** begin() throws synchronously (not a rejected promise). */
  syncThrowBegin?: boolean;
  /** finalize() throws synchronously. */
  syncThrowFinalize?: boolean;
}

export interface TestSink extends Staging<BlobLike> {
  readonly log: string[];
  /** Attempts begun and neither discarded nor released. */
  live(): number;
}

export function testSink(o: SinkOpts = {}): TestSink {
  const log: string[] = [];
  let live = 0;
  let n = 0;
  const sink: TestSink = {
    log,
    live: () => live,
    begin({ size }) {
      if (o.syncThrowBegin) {
        log.push("begin threw");
        throw new Error("begin threw synchronously");
      }
      return beginAsync(size);
    },
  };
  const beginAsync = async (size: bigint): Promise<StagingAttempt<BlobLike>> => {
    if (o.beginGate) await o.beginGate;
    {
      const id = ++n;
      log.push(`begin#${id} ${size}`);
      live++;
      const parts: Uint8Array[] = [];
      let total = 0;
      let gone = false;
      const end = (what: string): void => {
        log.push(`${what}#${id}`);
        if (!gone) live--;
        gone = true;
      };
      const attempt: StagingAttempt<BlobLike> = {
        async write(chunk) {
          log.push(`write#${id} ${chunk.length}`);
          if (o.syncWriteMs) busy(o.syncWriteMs);
          if (o.quotaAt !== undefined && total + chunk.length > o.quotaAt)
            throw new DOMException("the origin's quota is used up", "QuotaExceededError");
          let take = chunk.length;
          if (o.shortWriteAt !== undefined && total + take > o.shortWriteAt)
            take = Math.max(0, o.shortWriteAt - total);
          parts.push(chunk.slice(0, take));
          total += take;
          return take;
        },
        finalize(): Promise<StagedSnapshot<BlobLike>> {
          if (o.syncThrowFinalize) {
            log.push(`finalize#${id} threw`);
            throw new Error("finalize threw synchronously");
          }
          return finalizeAsync();
        },
        discard: async () => {
          log.push(`discard#${id} called`);
          await o.beforeDiscard?.();
          if (o.syncDiscardMs) busy(o.syncDiscardMs);
          if (o.hangDiscard) await new Promise<never>(() => {});
          if (o.failDiscard) {
            log.push(`discard#${id} failed`);
            throw new Error("could not remove the staged file");
          }
          if (!gone) end("discard");
          else log.push(`discard#${id} again`);
        },
      };
      const finalizeAsync = async (): Promise<StagedSnapshot<BlobLike>> => {
        {
          log.push(`finalize#${id}`);
          if (o.mutateBeforeFinalize) {
            const last = parts[parts.length - 1];
            if (last?.length) last[0] = (last[0] ?? 0) ^ 0x01;
          }
          const blob = new Blob(parts as BlobPart[]);
          const snap: BlobLike = o.instantSnapshot ? instantBlob(concat(parts)) : blob;
          return {
            snapshot: loggedBlob(snap, log, `snapshot#${id}`),
            async release() {
              if (o.failRelease) {
                log.push(`release#${id} failed`);
                throw new Error("could not remove the staged file");
              }
              if (!gone) end("release");
              else log.push(`release#${id} again`);
            },
          };
        }
      };
      return attempt;
    }
  };
  if (o.free !== undefined) {
    const free = o.free;
    sink.estimate = async () => {
      log.push("estimate");
      return { free };
    };
  }
  return sink;
}

const concat = (parts: readonly Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};

/** Keep the thread busy for `ms` (a synchronous adapter): no timer can run meanwhile. */
export function busy(ms: number): void {
  const until = performance.now() + ms;
  while (performance.now() < until) {
    // spin
  }
}

/** A fetch whose answer and every body read resolve at once (no task between them), with these bytes. */
export function instantFetch(bytes: Uint8Array): { fetch: never; calls: string[] } {
  const calls: string[] = [];
  const fetch = ((url: string) => {
    calls.push(url);
    const body = instantBlob(bytes).stream();
    return Promise.resolve({
      ok: true,
      status: 200,
      url,
      redirected: false,
      headers: { get: () => null },
      body,
    });
  }) as never;
  return { fetch, calls };
}

/** A Blob-like whose reader resolves every read at once, from memory. */
export function instantBlob(bytes: Uint8Array): BlobLike {
  return {
    size: bytes.length,
    stream() {
      let at = 0;
      return {
        getReader() {
          return {
            read: () => {
              if (at >= bytes.length) return Promise.resolve({ done: true });
              const v = bytes.subarray(at, at + CHUNK);
              at += v.length;
              return Promise.resolve({ done: false, value: v });
            },
            cancel: () => Promise.resolve(),
          };
        },
      };
    },
    slice(start?: number, end?: number) {
      return instantBlob(bytes.slice(start, end));
    },
  };
}

/** A Blob-like that logs every read of it. */
export function loggedBlob(b: BlobLike, log: string[], name: string): BlobLike {
  return {
    get size() {
      return b.size;
    },
    stream() {
      log.push(`${name}.stream`);
      return b.stream();
    },
    slice(start?: number, end?: number) {
      log.push(`${name}.slice`);
      return b.slice(start, end);
    },
  };
}

export interface LogHooks {
  /** Before attempt `attempt`'s write number `write` (both from 1) goes to the staging. */
  beforeWrite?: (attempt: number, write: number) => void | Promise<void>;
  /** Right after an attempt's finalize resolved, before acquireFile sees it. */
  afterFinalize?: () => void;
}

/** Log every call to a Staging, its attempts and its snapshots, in order (the "no exposure before finalize" log). */
export function logged<B extends BlobLike>(
  inner: Staging<B>,
  log: string[],
  hooks: LogHooks = {},
): Staging<BlobLike> & { finalized: StagedSnapshot<BlobLike>[]; finalizedAt: number[] } {
  let n = 0;
  const finalized: StagedSnapshot<BlobLike>[] = [];
  const finalizedAt: number[] = [];
  const out: Staging<BlobLike> & {
    finalized: StagedSnapshot<BlobLike>[];
    finalizedAt: number[];
  } = {
    finalized,
    finalizedAt,
    async begin(b) {
      const id = ++n;
      log.push(`begin#${id}`);
      const a = await inner.begin(b);
      let writes = 0;
      return {
        async write(chunk) {
          writes++;
          await hooks.beforeWrite?.(id, writes);
          log.push(`write#${id}`);
          return a.write(chunk);
        },
        async finalize() {
          log.push(`finalize#${id}`);
          const s = await a.finalize();
          const wrapped: StagedSnapshot<BlobLike> = {
            snapshot: loggedBlob(s.snapshot, log, `snapshot#${id}`),
            async release() {
              log.push(`release#${id}`);
              await s.release();
            },
          };
          finalized.push(wrapped);
          finalizedAt.push(performance.now());
          hooks.afterFinalize?.();
          return wrapped;
        },
        async discard() {
          log.push(`discard#${id}`);
          await a.discard();
        },
      };
    },
  };
  if (inner.estimate) {
    const est = inner.estimate.bind(inner);
    out.estimate = async () => {
      log.push("estimate");
      return est();
    };
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// OPFS helpers.

type DirLike = {
  getDirectoryHandle(name: string, o?: { create?: boolean }): Promise<DirLike>;
  getFileHandle(name: string): Promise<{
    createWritable(): Promise<{ write(b: Uint8Array): Promise<void>; close(): Promise<void> }>;
  }>;
  removeEntry(name: string, o?: { recursive?: boolean }): Promise<void>;
  keys(): AsyncIterable<string>;
};
const root = (): Promise<DirLike> =>
  (navigator.storage as unknown as { getDirectory(): Promise<DirLike> }).getDirectory();

/** The names in an OPFS directory ([] when it does not exist). */
export async function listDir(name: string): Promise<string[]> {
  let dir: DirLike;
  try {
    dir = await (await root()).getDirectoryHandle(name);
  } catch {
    return [];
  }
  const out: string[] = [];
  for await (const k of dir.keys()) out.push(k);
  return out.sort();
}

/** Overwrite an OPFS file in `dir` through another writable (another owner's write). */
export async function overwrite(dir: string, file: string, bytes: Uint8Array): Promise<void> {
  const w = await (
    await (await (await root()).getDirectoryHandle(dir)).getFileHandle(file)
  ).createWritable();
  await w.write(bytes);
  await w.close();
}

export async function removeDir(name: string): Promise<void> {
  await (await root()).removeEntry(name, { recursive: true }).catch(() => {});
}

/** Web Locks held right now, by name. */
export async function heldLocks(): Promise<string[]> {
  const q = await navigator.locks.query();
  return (q.held ?? []).map((l) => l.name ?? "");
}

export const uniqueDir = (): string =>
  `efs-staging-test-${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
