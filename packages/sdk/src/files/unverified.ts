// SPDX-License-Identifier: MIT
// The explicit opt-in for playing a single-digest (external) file while it downloads: bytes are emitted as they
// arrive, BEFORE they can be verified, and `result` settles with the real grade once the whole body has been read.
//
//   - Ledger layouts (inline, chunk, span) are verified per chunk anyway: this behaves as fileChunks and settles
//     VERIFIED.
//   - External: candidate locations are tried in order. Fail-over happens only BEFORE the first byte is emitted;
//     once bytes are out, a bad digest or length is a final MISMATCH, never a silent switch to another gateway.
//   - A final MISMATCH both settles `result` and errors the stream (EfsFault STREAM_FAILED), so a consumer piping to
//     disk sees the failure instead of keeping bad bytes.
//   - Whole files only. A range of a file cannot be verified against a whole-file sha256. Verified seeking over IPFS
//     is per-block verification against the CID (trustless-gateway raw blocks or a CAR), not unverified range reads.
//   - Nothing is buffered, so maxBytes does not apply; the caller's signal and return()/cancel() abort the download.
//     Timeouts: `gateways.timeoutMs` to the response headers, and the same again as an idle limit between chunks.
import { sha256 as sha256Hasher } from "@noble/hashes/sha2";
import type { FetchLike } from "../chain/rpc.js";
import type { Efs } from "../client.js";
import { carrierFor } from "../content/carriers.js";
import { planLocator } from "../content/locator.js";
import {
  type AbortSignalLike,
  type CallOpts,
  EfsFault,
  type Reason,
  reason,
  throwIfAborted,
} from "../core/errors.js";
import type { Hex } from "../core/hex.js";
import { clearTimer, setTimer } from "../core/platform.js";
import {
  Blocked,
  type ByteGrade,
  boundedBody,
  cachedContent,
  type FetchResponse,
  follow,
  gatewayPolicyOf,
  getChecked,
  type Location,
  type LocationAttempt,
  locationQueue,
  type OpenedFile,
  originLabel,
  type QueuedLocation,
  web3Label,
} from "./bytes.js";
import { openedOf } from "./refs.js";
import { fileChunks, type StreamFailure } from "./stream.js";
import { readWeb3 } from "./web3read.js";

export interface UnverifiedOpts extends CallOpts {
  /** Ledger layouts only: bytes fetched per pull (see StreamOpts.windowBytes). */
  windowBytes?: number;
  /** Exact origins to allow for this call only (see BytesOpts.allowOrigins). */
  allowOrigins?: readonly string[];
}

export interface UnverifiedResult {
  /** VERIFIED or MISMATCH once the whole body was read; otherwise the grade that stopped it. */
  grade: ByteGrade;
  reason?: Reason;
  /** Bytes emitted (all of them unverified until `grade` says VERIFIED). */
  emitted: bigint;
  location?: Location;
  attempts: readonly LocationAttempt[];
  /** Locations the gateway policy blocked (see ByteRangeResult.blockedOrigins). */
  blockedOrigins?: readonly string[];
}

/** Chunks emitted before they are verified. `result` never rejects. */
export interface UnverifiedChunks extends AsyncIterableIterator<Uint8Array> {
  readonly result: Promise<UnverifiedResult>;
  return(): Promise<IteratorResult<Uint8Array, undefined>>;
}

interface ControllerLike {
  signal: AbortSignalLike;
  abort(reason?: unknown): void;
}
type BodyReader = {
  read(): Promise<{ done: boolean; value?: Uint8Array }>;
  cancel(): Promise<void>;
};
const toHex = (bytes: Uint8Array): Hex => {
  let h = "0x";
  for (const b of bytes) h += b.toString(16).padStart(2, "0");
  return h as Hex;
};

/** Stream a whole file, emitting external bytes before they can be verified. Read `result` for the grade. */
export function unverifiedChunks(
  efs: Efs,
  file: OpenedFile,
  o: UnverifiedOpts = {},
): UnverifiedChunks {
  openedOf(file, "file");
  let settle = (_r: UnverifiedResult): void => {};
  const result = new Promise<UnverifiedResult>((r) => {
    settle = r;
  });
  let settled = false;
  const finish = (r: UnverifiedResult): void => {
    if (settled) return;
    settled = true;
    settle(r);
  };

  if (file.layout !== "external") {
    // Verified per chunk already: delegate, and translate its outcome into `result`.
    const inner = fileChunks(efs, file, o);
    let emitted = 0n;
    const it: UnverifiedChunks = {
      result,
      async next() {
        try {
          const r = await inner.next();
          if (r.done)
            finish({ grade: "VERIFIED", emitted, location: { scheme: "ledger" }, attempts: [] });
          else emitted += BigInt(r.value.length);
          return r;
        } catch (e) {
          const f =
            e instanceof EfsFault && e.code === "STREAM_FAILED"
              ? (e.details as unknown as StreamFailure)
              : undefined;
          finish({
            grade: f?.grade ?? "UNKNOWN",
            ...(f?.reason ? { reason: f.reason } : {}),
            emitted,
            attempts: [],
          });
          throw e;
        }
      },
      async return() {
        await inner.return();
        finish({
          grade: "UNKNOWN",
          reason: reason("CANCELLED", "never", "cancelled"),
          emitted,
          attempts: [],
        });
        return { done: true, value: undefined };
      },
      [Symbol.asyncIterator]() {
        return it;
      },
    };
    return it;
  }

  const Ctl = (globalThis as { AbortController?: new () => ControllerLike }).AbortController;
  const ctl = Ctl ? new Ctl() : undefined;
  const forward = (): void => ctl?.abort(o.signal?.reason);
  o.signal?.addEventListener("abort", forward, { once: true });
  const signal = ctl?.signal ?? o.signal;
  const timeoutMs = efs.gateways.timeoutMs ?? 10_000;
  const fetchImpl = efs._internal.fetch ?? (globalThis as { fetch?: FetchLike }).fetch;
  const attempts: LocationAttempt[] = [];
  const blocked = new Blocked();
  // Validated now, so a bad allowOrigins entry is MISUSE at the call, not at the first pull.
  const policy = gatewayPolicyOf(efs, o.allowOrigins);
  let emitted = 0n;
  let done = false;
  /** Set by return() before it aborts the stream's own controller: what that abort breaks is a cancel, not a failure. */
  let cancelled = false;
  /** The caller's abort or the stream's own cancel, rethrown as such: never a gateway failure, never a next gateway. */
  const rethrowIfStopped = (): void => {
    if (o.signal?.aborted)
      throw new EfsFault("ABORTED", "aborted by the caller", { cause: o.signal.reason });
    if (cancelled) throw new EfsFault("ABORTED", "stream cancelled");
  };

  const stop = (grade: ByteGrade, why: Reason | undefined, location?: Location): never => {
    const b = blocked.origins.length ? { blockedOrigins: [...blocked.origins] } : {};
    finish({
      grade,
      ...(why ? { reason: why } : {}),
      emitted,
      ...(location ? { location } : {}),
      attempts,
      ...b,
    });
    throw new EfsFault("STREAM_FAILED", `stream stopped after ${emitted} bytes: ${grade}`, {
      details: { grade, ...(why ? { reason: why } : {}), emitted, ...b } satisfies StreamFailure,
    });
  };

  /** Race a promise against a fresh timer of `timeoutMs`. */
  const timed = async <T>(p: Promise<T>): Promise<T> => {
    let timer: unknown;
    try {
      return await Promise.race([
        p,
        new Promise<never>((_, reject) => {
          timer = setTimer(() => reject(new Error(`no data for ${timeoutMs} ms`)), timeoutMs);
        }),
      ]);
    } finally {
      clearTimer(timer);
    }
  };

  /**
   * Stream one answer, verifying as it goes. "failover": the first chunk was already longer than the file, so nothing
   * was emitted and the next gateway may still be tried honestly.
   */
  async function* body(
    res: FetchResponse,
    loc: Location,
    origin: string,
  ): AsyncGenerator<Uint8Array, "failover" | undefined> {
    const hasher = sha256Hasher.create();
    let total = 0n;
    const reader = (res.body as { getReader?: () => BodyReader } | undefined)?.getReader?.();
    const parts: AsyncGenerator<Uint8Array> = reader
      ? (async function* () {
          try {
            for (;;) {
              const { done: end, value } = await timed(reader.read());
              if (end) return;
              if (value?.length) yield value;
            }
          } finally {
            await reader.cancel().catch(() => {});
          }
        })()
      : (async function* () {
          yield new Uint8Array(await timed(res.arrayBuffer()));
        })();
    try {
      for await (const part of parts) {
        throwIfAborted(o.signal);
        const first = total === 0n;
        total += BigInt(part.length);
        if (total > file.size) {
          attempts.push({ location: origin, outcome: "MISMATCH", detail: "longer than the file" });
          if (first) return "failover"; // nothing of it was emitted
          return stop(
            "MISMATCH",
            reason("DIGEST_MISMATCH", "never", `the body is longer than ${file.size} bytes`),
            loc,
          );
        }
        hasher.update(part);
        yield part;
      }
    } catch (e) {
      if (e instanceof EfsFault) throw e;
      rethrowIfStopped();
      attempts.push({
        location: origin,
        outcome: "FAILED",
        detail: e instanceof Error ? e.message : "read failed",
      });
      return stop(
        "UNAVAILABLE",
        reason("GATEWAY_UNAVAILABLE", "transient", `the download broke after ${emitted} bytes`),
        loc,
      );
    }
    if (total !== file.size || toHex(hasher.digest()) !== file.sha256.toLowerCase()) {
      attempts.push({ location: origin, outcome: "MISMATCH" });
      return stop(
        "MISMATCH",
        reason("DIGEST_MISMATCH", "never", "the downloaded bytes fail the file's sha256"),
        loc,
      );
    }
    attempts.push({ location: origin, outcome: "VERIFIED" });
    finish({ grade: "VERIFIED", emitted: total, location: loc, attempts });
  }

  async function* source(): AsyncGenerator<Uint8Array> {
    const hit = await cachedContent(efs, file);
    if (hit) {
      attempts.push({ location: "cache", outcome: "VERIFIED" });
      yield hit;
      finish({
        grade: "VERIFIED",
        emitted: BigInt(hit.length),
        location: { scheme: "cache" },
        attempts,
      });
      return;
    }
    let sawSupported = false;
    let lastBlocked: ByteGrade = "UNSUPPORTED_LOCATOR";
    // `lastResort`: a gateway whose declared length was unlike an over-the-cap file's, tried again after every other
    // location (appended to the queue's end), then streamed like any answer.
    const queue: (QueuedLocation & { lastResort?: string })[] = locationQueue(file);
    for (let qi = 0; qi < queue.length; qi++) {
      const entry = queue[qi] as QueuedLocation & { lastResort?: string };
      const { loc, uri, hops } = entry;
      const plan = planLocator(uri, policy);
      if (!plan.ok) {
        attempts.push({
          location: plan.origin ?? loc.scheme,
          outcome: "FAILED",
          detail: plan.detail ? `${plan.why}: ${plan.detail}` : plan.why,
        });
        if (plan.why === "POLICY_BLOCKED") {
          lastBlocked = "POLICY_BLOCKED";
          blocked.note(plan);
        }
        continue;
      }
      sawSupported = true;
      if ("inline" in plan) {
        // A data: locator is already in hand: verify before emitting, there is nothing to stream.
        const ok =
          BigInt(plan.inline.length) === file.size &&
          toHex(sha256Hasher(plan.inline)) === file.sha256.toLowerCase();
        attempts.push({ location: "data", outcome: ok ? "VERIFIED" : "MISMATCH" });
        if (!ok) continue;
        yield plan.inline;
        finish({ grade: "VERIFIED", emitted: BigInt(plan.inline.length), location: loc, attempts });
        return;
      }
      if ("web3" in plan) {
        // Chunks of a web3:// file come through the client's own RPC, already bounded; verify, then emit (nothing
        // is emitted before it verifies, so failing over is still honest).
        throwIfAborted(o.signal);
        const label = web3Label(plan.web3);
        // Buffered (web3 chunks are not verifiable one by one), so bounded by the client's cap, never by the
        // size the file declares.
        const cap = efs.gateways.maxBytes ?? 50n * 1024n * 1024n;
        if (file.size > cap) {
          attempts.push({
            location: label,
            outcome: "TOO_LARGE",
            detail: `file is ${file.size} bytes; limit ${cap}`,
          });
          continue;
        }
        const out = await readWeb3(
          efs,
          plan.web3,
          { size: file.size, max: cap },
          signal ? { signal } : {},
        );
        if (out.kind === "REDIRECT") {
          follow(queue, qi, out.location, plan.web3, loc, hops, attempts, label);
          continue;
        }
        if (out.kind === "FAILED") {
          attempts.push({ location: label, outcome: out.outcome, detail: out.detail });
          continue;
        }
        const ok =
          BigInt(out.bytes.length) === file.size &&
          toHex(sha256Hasher(out.bytes)) === file.sha256.toLowerCase();
        attempts.push({ location: label, outcome: ok ? "VERIFIED" : "MISMATCH" });
        if (!ok) continue;
        yield out.bytes;
        finish({ grade: "VERIFIED", emitted: BigInt(out.bytes.length), location: loc, attempts });
        return;
      }
      // D4: an id that can serve other bytes later (a Swarm feed looks exactly like a root) is read whole and verified
      // before it is emitted, so one over the client's cap can't be read here at all: decided before any request.
      const mutable = carrierFor(plan.scheme)?.immutable === false;
      const cap = efs.gateways.maxBytes ?? 50n * 1024n * 1024n;
      if (mutable && file.size > cap) {
        attempts.push({
          location: originLabel(plan.urls[0] ?? uri, plan.scheme),
          outcome: "TOO_LARGE",
          detail: `${plan.scheme}:// is verified before it is emitted; file is ${file.size} bytes, limit ${cap}`,
        });
        continue;
      }
      const last = entry.lastResort !== undefined;
      for (const url of last ? [entry.lastResort as string] : plan.urls) {
        rethrowIfStopped(); // the caller's abort, or a cancel that landed while the last answer was on its way
        const origin = originLabel(url, plan.scheme);
        if (!fetchImpl) {
          attempts.push({ location: origin, outcome: "FAILED", detail: "no fetch implementation" });
          continue;
        }
        // One controller per attempt, following the stream's own (a cancel or the caller's abort still reaches it): an
        // attempt that times out or is answered wrongly is aborted, so its request and body never keep running while
        // the stream moves on to the next gateway.
        const attempt = Ctl ? new Ctl() : undefined;
        const link = (): void => attempt?.abort(signal?.reason);
        signal?.addEventListener("abort", link, { once: true });
        const abandon = (why: string): void => {
          signal?.removeEventListener("abort", link);
          attempt?.abort(new Error(why));
        };
        let res: FetchResponse;
        let timer: unknown;
        try {
          const headers = new Promise<never>((_, reject) => {
            timer = setTimer(() => {
              attempt?.abort(new Error("timeout"));
              reject(new Error("timeout"));
            }, timeoutMs);
          });
          res = await getChecked(
            fetchImpl,
            url,
            plan.scheme,
            policy,
            attempt?.signal ?? signal,
            headers,
            plan.originGrant === true,
          );
        } catch (e) {
          abandon("failed");
          rethrowIfStopped();
          attempts.push({
            location: origin,
            outcome: "FAILED",
            detail: e instanceof Error ? e.message : "fetch failed",
          });
          continue;
        } finally {
          clearTimer(timer);
        }
        if (!res.ok) {
          abandon("refused");
          attempts.push({ location: origin, outcome: "FAILED", detail: `HTTP ${res.status}` });
          continue;
        }
        // A declared length unlike the file's is either a wrong answer (a gateway's error page) or a compressed one:
        // under Content-Encoding, Content-Length is the compressed size, and a browser shows a cross-origin gateway's
        // Content-Length but usually not its Content-Encoding. A header alone never refuses an answer:
        //   - within the cap it is read whole and verified first (a compressed answer verifies, as readBytes and
        //     checkRetrieval read it; a wrong one fails over, emitting nothing);
        //   - over the cap this stream is the only reader (readBytes says TOO_LARGE), so it is tried again after every
        //     other gateway, then streamed like any answer.
        const declared = res.headers.get("content-length");
        const unlike =
          declared !== null && /^\d+$/.test(declared) && BigInt(declared) !== file.size;
        if (unlike && file.size > cap && !last) {
          abandon("deferred");
          attempts.push({
            location: origin,
            outcome: "FAILED",
            detail: `declares ${declared} bytes, unlike the file's ${file.size}: tried again last`,
          });
          queue.push({ ...entry, lastResort: url });
          continue;
        }
        if (mutable || (unlike && file.size <= cap)) {
          // Read whole (under the cap), verify, then emit: failing over is still honest. D4: an id that can serve
          // other bytes later is never streamed unverified.
          let whole: Uint8Array | "TOO_LARGE";
          try {
            whole = await boundedBody(res, file.size, timed); // `timeoutMs` between chunks, as a stream
          } catch (e) {
            abandon("failed");
            rethrowIfStopped();
            attempts.push({
              location: origin,
              outcome: "FAILED",
              detail: e instanceof Error ? e.message : "read failed",
            });
            continue;
          }
          const ok =
            whole !== "TOO_LARGE" &&
            BigInt(whole.length) === file.size &&
            toHex(sha256Hasher(whole)) === file.sha256.toLowerCase();
          attempts.push({ location: origin, outcome: ok ? "VERIFIED" : "MISMATCH" });
          if (!ok || whole === "TOO_LARGE") {
            abandon("refused");
            continue;
          }
          yield whole;
          finish({ grade: "VERIFIED", emitted: BigInt(whole.length), location: loc, attempts });
          return;
        }
        // From the first byte on, this location is final.
        if ((yield* body(res, loc, origin)) === "failover") {
          abandon("refused");
          continue;
        }
        return;
      }
    }
    rethrowIfStopped(); // a cancel that landed on the last gateway is CANCELLED, not that gateway's failure
    if (!sawSupported)
      return stop(lastBlocked, lastBlocked === "POLICY_BLOCKED" ? blocked.reason() : undefined);
    // Every location over the cap: no retry helps (readBytes says the same), never a transient gateway failure.
    if (attempts.length > 0 && attempts.every((a) => a.outcome === "TOO_LARGE"))
      return stop(
        "UNAVAILABLE",
        reason("TOO_LARGE", "never", attempts[attempts.length - 1]?.detail ?? "over the cap"),
      );
    const anyMismatch = attempts.some((a) => a.outcome === "MISMATCH");
    return stop(
      anyMismatch ? "MISMATCH" : "UNAVAILABLE",
      reason(anyMismatch ? "DIGEST_MISMATCH" : "GATEWAY_UNAVAILABLE", "transient"),
    );
  }

  const inner = source();
  const end = (): void => {
    done = true;
    o.signal?.removeEventListener("abort", forward);
  };
  const it: UnverifiedChunks = {
    result,
    async next() {
      if (done) return { done: true, value: undefined };
      try {
        const r = await inner.next();
        if (r.done) end();
        else emitted += BigInt(r.value.length);
        return r.done ? { done: true, value: undefined } : r;
      } catch (e) {
        end();
        if (cancelled)
          finish({
            grade: "UNKNOWN",
            reason: reason("CANCELLED", "never", "cancelled"),
            emitted,
            attempts,
          });
        else if (!(e instanceof EfsFault && e.code === "STREAM_FAILED"))
          finish({
            grade: "UNKNOWN",
            reason: reason("ABORTED", "never", String(e)),
            emitted,
            attempts,
          });
        throw e;
      }
    },
    async return() {
      if (!done) {
        end();
        cancelled = true;
        ctl?.abort(new EfsFault("ABORTED", "stream cancelled"));
        await inner.return(undefined).catch(() => {});
        finish({
          grade: "UNKNOWN",
          reason: reason("CANCELLED", "never", "cancelled"),
          emitted,
          attempts,
        });
      }
      return { done: true, value: undefined };
    },
    [Symbol.asyncIterator]() {
      return it;
    },
  };
  return it;
}
