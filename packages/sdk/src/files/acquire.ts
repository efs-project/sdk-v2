// SPDX-License-Identifier: MIT
// Verified acquisition of an external file to private host staging (issue 97, a bounded draft for review: not
// exported, its API not settled). The body is streamed, never buffered whole: each decoded chunk is counted, charged
// to the call's one transfer meter, hashed and written to a staging attempt before the next is read (the write's
// await is the backpressure). Only after the exact length and the sha256 agree does the adapter finalize ONE
// read-only snapshot, and the SDK reads that same snapshot back through length and sha256 before anyone sees it.
//
// Trust boundary: the staging adapter is trusted host code (like a byte store), never View code. The SDK hands it
// bytes that are not yet verified, and nothing else ever gets them: no bytes, URL, handle or progress stream leaves
// here before the result. A snapshot may later fail to read (its file changed underneath); it never yields other
// bytes, because the read-back pass and the snapshot's own change check stand between them.
//
// Sources: the revision's own locations only, in order, and only streamed HTTP bodies. A data: location (a buffered
// source), a web3:// one (not metered under a transfer budget yet) and any body that is not a stream are SKIPPED or
// FAILED, never read. No duplicate-URL rule in this draft. The byte cache is never read or written.
// Budgets are the host's and are required: the file's largest size, the decoded bytes across every attempt of the
// call, and one total deadline (slow writes included) on top of the per-chunk idle timeout (`gateways.timeoutMs`).
import { sha256 as sha256Hasher } from "@noble/hashes/sha2";
import type { FetchLike } from "../chain/rpc.js";
import type { Efs } from "../client.js";
import { type LocatorPlan, planLocator } from "../content/locator.js";
import {
  type AbortSignalLike,
  EfsFault,
  type Reason,
  reason,
  throwIfAborted,
} from "../core/errors.js";
import type { Hex, RecordId } from "../core/hex.js";
import { clearTimer, setTimer } from "../core/platform.js";
import {
  Blocked,
  type FetchResponse,
  gatewayPolicyOf,
  getChecked,
  type Location,
  locationQueue,
  type OpenedFile,
  originLabel,
} from "./bytes.js";
import { openedOf } from "./refs.js";
import { transferMeter } from "./transfer.js";

/** A byte stream reader, structurally (the portable core has no DOM types). */
export interface ByteReaderLike {
  read(): Promise<{ done: boolean; value?: Uint8Array | undefined }>;
  cancel(reason?: unknown): Promise<void>;
}
/** A read-only Blob, structurally: a browser `File` or `Blob`, or Node's `fs.openAsBlob` result. */
export interface BlobLike {
  readonly size: number;
  stream(): { getReader(): ByteReaderLike };
  slice(start?: number, end?: number): BlobLike;
}

/**
 * Trusted host storage for one acquisition at a time per attempt. `begin` makes one private backing object for one
 * attempt; nothing else may read or replace it until `release()`.
 */
export interface Staging<B extends BlobLike = BlobLike> {
  begin(o: { size: bigint; sha256: Hex; signal?: AbortSignalLike }): Promise<StagingAttempt<B>>;
  /** Free space, if the host can tell. An estimate, never a reservation: a later write can still fail. */
  estimate?(): Promise<{ free: bigint } | undefined>;
}
export interface StagingAttempt<B extends BlobLike = BlobLike> {
  /** Write one chunk; resolves with the bytes accepted (anything short of the chunk is a storage failure). */
  write(chunk: Uint8Array): Promise<number>;
  /** Flush, close and capture ONE read-only snapshot. Called only after the SDK's own length and digest check. */
  finalize(): Promise<StagedSnapshot<B>>;
  /** Remove the attempt's backing object. Idempotent. */
  discard(): Promise<void>;
}
export interface StagedSnapshot<B extends BlobLike = BlobLike> {
  snapshot: B;
  /** Remove the backing object. Idempotent. Not a revocation of copies a host already made. */
  release(): Promise<void>;
}

export interface AcquireBudget {
  /** The largest file to acquire: a file over it is TOO_LARGE before any request. */
  maxFileBytes: bigint;
  /**
   * Decoded payload bytes observed across every attempt of this call (one meter per call; failed and partial
   * attempts are charged, the chunk that crosses a limit in full). Zero or more.
   */
  transferBudget: bigint;
  /** One deadline for the whole call, slow writes included (ms). Separate from the idle timeout between chunks. */
  deadlineMs: number;
}
export interface AcquireOpts<B extends BlobLike = BlobLike> {
  budget: AcquireBudget;
  staging: Staging<B>;
  signal?: AbortSignalLike;
  /** Exact origins to allow for this call only (see BytesOpts.allowOrigins). */
  allowOrigins?: readonly string[];
}

/**
 * VERIFIED, or why not. Beyond ByteGrade: TOO_LARGE (over the caller's maxFileBytes), STORAGE_FAILED (the staging
 * adapter failed: a short write, a failed cleanup, a snapshot that reads back other bytes), QUOTA_EXCEEDED.
 */
export type AcquireGrade =
  | "VERIFIED"
  | "MISMATCH"
  | "UNAVAILABLE"
  | "POLICY_BLOCKED"
  | "UNSUPPORTED_LOCATOR"
  | "TOO_LARGE"
  | "STORAGE_FAILED"
  | "QUOTA_EXCEEDED";

export interface AcquireAttempt {
  location: string;
  /** SKIPPED: not read at all (a buffered or unmetered source, the transfer budget, other locations). */
  outcome: "VERIFIED" | "MISMATCH" | "FAILED" | "SKIPPED";
  detail?: string;
  /** Decoded bytes this attempt was charged (0 for an HTTP error, whose body is cancelled unread). */
  charged?: bigint;
}

export interface AcquireTransfer {
  budget: bigint;
  /** May exceed `budget`: the chunk that crossed it is charged in full, then refused. */
  spent: bigint;
  /**
   * Only with TRANSFER_BUDGET_EXHAUSTED: the known eligible distinct attempts skipped for budget. A lower bound (a
   * redirect not yet discovered is not counted; nothing is discovered just to count).
   */
  untried?: number;
}

export interface AcquiredFile<B extends BlobLike = BlobLike> {
  size: bigint;
  sha256: Hex;
  revision: RecordId;
  /** The one snapshot the adapter captured at finalize, read back by the SDK. The same object every time. */
  snapshot: B;
  /** Idempotent cleanup of the staged file. Not a revocation of copies the host already made. */
  release(): Promise<void>;
}

export type AcquireResult<B extends BlobLike = BlobLike> =
  | {
      grade: "VERIFIED";
      file: AcquiredFile<B>;
      location: Location;
      attempts: readonly AcquireAttempt[];
      transfer: AcquireTransfer;
    }
  | {
      grade: Exclude<AcquireGrade, "VERIFIED">;
      reason: Reason;
      attempts: readonly AcquireAttempt[];
      transfer: AcquireTransfer;
      blockedOrigins?: readonly string[];
    };

type Failure<B extends BlobLike> = Extract<AcquireResult<B>, { reason: Reason }>;

interface ControllerLike {
  signal: AbortSignalLike;
  abort(reason?: unknown): void;
}

const toHex = (bytes: Uint8Array): string => {
  let h = "0x";
  for (const b of bytes) h += b.toString(16).padStart(2, "0");
  return h;
};
const message = (e: unknown, fallback: string): string =>
  e instanceof Error && e.message ? e.message : fallback;
const isQuota = (e: unknown): boolean =>
  (e as { name?: unknown } | null)?.name === "QuotaExceededError";

/** Inline in the locator: never decoded or read by acquireFile. */
const BUFFERED = /^data:/i;

function budgetOf(b: unknown): AcquireBudget {
  const x = b as Partial<AcquireBudget> | null | undefined;
  if (typeof x !== "object" || x === null)
    throw new EfsFault(
      "MISUSE",
      "budget is required: { maxFileBytes, transferBudget, deadlineMs } (transferBudget may be 0n)",
    );
  if (typeof x.maxFileBytes !== "bigint" || x.maxFileBytes <= 0n)
    throw new EfsFault("MISUSE", "budget.maxFileBytes is a positive bigint (bytes)");
  if (typeof x.transferBudget !== "bigint" || x.transferBudget < 0n)
    throw new EfsFault("MISUSE", "budget.transferBudget is a non-negative bigint (decoded bytes)");
  const d = x.deadlineMs;
  if (typeof d !== "number" || !Number.isFinite(d) || d <= 0)
    throw new EfsFault("MISUSE", "budget.deadlineMs is a finite positive number (ms)");
  return x as AcquireBudget;
}

/** Why the call stopped from outside: the caller's signal, or the total deadline. */
const HALT = Symbol("halt");

/**
 * Acquire an external file into the host's private staging, verified, without buffering it whole. One promise,
 * settled once. ABORTED (thrown) only after the attempt's staging was discarded or its snapshot released.
 *
 * @internal Issue 97 draft: not exported until the API is settled.
 */
export async function acquireFile<B extends BlobLike>(
  efs: Efs,
  file: OpenedFile,
  o: AcquireOpts<B>,
): Promise<AcquireResult<B>> {
  openedOf(file, "file");
  const b = budgetOf(o?.budget);
  const staging = o.staging;
  if (typeof staging?.begin !== "function")
    throw new EfsFault("MISUSE", "staging is a Staging adapter (begin, optional estimate)");
  const policy = gatewayPolicyOf(efs, o.allowOrigins);
  throwIfAborted(o.signal);
  const Ctl = (globalThis as { AbortController?: new () => ControllerLike }).AbortController;
  if (!Ctl) throw new EfsFault("INVARIANT", "acquireFile needs AbortController");

  const meter = transferMeter(b.transferBudget);
  const attempts: AcquireAttempt[] = [];
  const transfer = (untried?: number): AcquireTransfer => ({
    budget: meter.budget,
    spent: meter.spent,
    ...(untried === undefined ? {} : { untried }),
  });
  const fail = (
    grade: Failure<B>["grade"],
    why: Reason,
    more: { untried?: number; blockedOrigins?: readonly string[] } = {},
  ): Failure<B> => ({
    grade,
    reason: why,
    attempts,
    transfer: transfer(more.untried),
    ...(more.blockedOrigins?.length ? { blockedOrigins: more.blockedOrigins } : {}),
  });
  const storageFailed = (e: unknown, what: string): Failure<B> =>
    isQuota(e)
      ? fail(
          "QUOTA_EXCEEDED",
          reason("QUOTA_EXCEEDED", "after-review", `${what}: ${message(e, "quota")}`),
        )
      : fail(
          "STORAGE_FAILED",
          reason("STORAGE_FAILED", "after-review", `${what}: ${message(e, "failed")}`),
        );

  if (file.size > b.maxFileBytes)
    return fail(
      "TOO_LARGE",
      reason("TOO_LARGE", "never", `file is ${file.size} bytes; maxFileBytes ${b.maxFileBytes}`),
    );
  if (file.layout !== "external" && file.layout !== "remote")
    return fail(
      "UNSUPPORTED_LOCATOR",
      reason(
        "UNSUPPORTED_PROFILE",
        "never",
        `acquireFile reads external files; a ${file.layout} file reads through readBytes or fileChunks`,
      ),
    );

  // One controller for the call: the caller's abort and the total deadline both end it, and every attempt follows it.
  const call = new Ctl();
  let expired = false;
  const forward = (): void => call.abort(o.signal?.reason);
  o.signal?.addEventListener("abort", forward, { once: true });
  let haltNow: (why: typeof HALT) => void = () => {};
  const halted = new Promise<never>((_, reject) => {
    haltNow = reject;
  });
  halted.catch(() => {});
  call.signal.addEventListener("abort", () => haltNow(HALT), { once: true });
  const deadline = setTimer(() => {
    expired = true;
    call.abort(new Error("deadline"));
  }, b.deadlineMs);
  /** `p`, unless the call stops first (then HALT). */
  const guard = <T>(p: Promise<T>): Promise<T> => Promise.race([p, halted]);
  const stoppedByCaller = (): boolean => o.signal?.aborted === true;
  const aborted = (cleanup?: string): EfsFault =>
    new EfsFault("ABORTED", "aborted by the caller", {
      cause: o.signal?.reason,
      ...(cleanup ? { details: { cleanup } } : {}),
    });
  const deadlineResult = (): Failure<B> =>
    fail(
      "UNAVAILABLE",
      reason("DEADLINE_EXCEEDED", "after-review", `stopped at the ${b.deadlineMs} ms deadline`),
    );

  try {
    if (staging.estimate) {
      let est: { free: bigint } | undefined;
      try {
        est = await guard(staging.estimate());
      } catch (e) {
        if (e === HALT) {
          if (stoppedByCaller()) throw aborted();
          return deadlineResult();
        }
        return storageFailed(e, "the storage estimate failed");
      }
      if (est && est.free < file.size)
        return fail(
          "QUOTA_EXCEEDED",
          reason(
            "QUOTA_EXCEEDED",
            "after-review",
            `about ${est.free} bytes free; the file is ${file.size}`,
          ),
        );
    }

    const fetchImpl = efs._internal.fetch ?? (globalThis as { fetch?: FetchLike }).fetch;
    const timeoutMs = efs.gateways.timeoutMs ?? 10_000;
    const queue = locationQueue(file);
    // data: is never planned (planning decodes it); web3:// is planned for its permission, then skipped.
    const plans: (LocatorPlan | null)[] = queue.map((q) =>
      BUFFERED.test(q.uri) ? null : planLocator(q.uri, policy),
    );
    const blocked = new Blocked();
    let sawSupported = false;
    let lastBlocked: "POLICY_BLOCKED" | "UNSUPPORTED_LOCATOR" = "UNSUPPORTED_LOCATOR";
    /** Eligible distinct attempts the transfer budget stopped (skipped, or cut mid-body). */
    const barred = new Set<string>();
    let budgetCut = false;

    type Step = { kind: "retry" } | { kind: "done"; result: AcquireResult<B> };
    const RETRY: Step = { kind: "retry" };

    /** One request and, if its answer streams, one staging attempt. Throws ABORTED; returns every other end. */
    const attempt = async (
      url: string,
      plan: Extract<LocatorPlan, { urls: readonly string[] }>,
      loc: Location,
    ): Promise<Step> => {
      const origin = originLabel(url, plan.scheme);
      let charged = 0n;
      const record = (outcome: AcquireAttempt["outcome"], detail?: string): void => {
        attempts.push({ location: origin, outcome, ...(detail ? { detail } : {}), charged });
      };
      const ctl = new Ctl();
      const link = (): void => ctl.abort(call.signal.reason);
      call.signal.addEventListener("abort", link, { once: true });
      let reader: ByteReaderLike | undefined;
      let staged: StagingAttempt<B> | undefined;
      const cancelReader = async (): Promise<void> => {
        await reader?.cancel().catch(() => {});
        reader = undefined;
      };
      /** Discard the attempt's staging; a failed cleanup stops the call (no other download starts). */
      const discard = async (): Promise<Step | undefined> => {
        const s = staged;
        staged = undefined;
        if (!s) return undefined;
        try {
          await s.discard();
          return undefined;
        } catch (e) {
          return {
            kind: "done",
            result: storageFailed(e, "the failed attempt could not be cleaned up"),
          };
        }
      };
      /** The call stopped from outside: clean up first, then ABORTED (thrown) or the deadline's result. */
      const halt = async (detail: string): Promise<Step> => {
        await cancelReader();
        record("FAILED", detail);
        const cleanup = await discard();
        if (stoppedByCaller()) throw aborted(cleanup ? "failed" : undefined);
        return cleanup ?? { kind: "done", result: deadlineResult() };
      };
      /** A retryable source failure: discard, then the next source (unless the cleanup failed). */
      const retry = async (outcome: "MISMATCH" | "FAILED", detail?: string): Promise<Step> => {
        await cancelReader();
        record(outcome, detail);
        return (await discard()) ?? RETRY;
      };
      /** A local storage failure: discard and stop; no other download starts. */
      const storageStop = async (e: unknown, what: string): Promise<Step> => {
        await cancelReader();
        record("FAILED", `staging: ${message(e, what)}`);
        const cleanup = await discard();
        return cleanup ?? { kind: "done", result: storageFailed(e, what) };
      };
      try {
        let res: FetchResponse;
        let timer: unknown;
        try {
          const timeout = new Promise<never>((_, reject) => {
            timer = setTimer(() => {
              ctl.abort(new Error("timeout"));
              reject(new Error("timeout"));
            }, timeoutMs);
          });
          res = await guard(
            getChecked(
              fetchImpl as FetchLike,
              url,
              plan.scheme,
              policy,
              ctl.signal,
              timeout,
              plan.originGrant === true,
              false,
            ),
          );
        } catch (e) {
          if (e === HALT || call.signal.aborted) return halt(expired ? "deadline" : "aborted");
          return retry("FAILED", message(e, "fetch failed"));
        } finally {
          clearTimer(timer);
        }
        if (!res.ok) {
          // Cancelled unread: costs nothing.
          await (res.body as { cancel?: () => Promise<void> } | undefined)
            ?.cancel?.()
            .catch(() => {});
          return retry("FAILED", `HTTP ${res.status}`);
        }
        reader = (res.body as { getReader?: () => ByteReaderLike } | undefined)?.getReader?.();
        if (!reader) return retry("FAILED", "no streaming body"); // never arrayBuffer(): nothing bounds it

        // A fresh private staging attempt. A begin still running when the call stops is awaited, then discarded.
        const beginning = staging.begin({
          size: file.size,
          sha256: file.sha256,
          signal: call.signal,
        });
        try {
          staged = await guard(beginning);
        } catch (e) {
          if (e === HALT) {
            staged = await beginning.catch(() => undefined);
            return halt(expired ? "deadline" : "aborted");
          }
          return storageStop(e, "could not begin a staged file");
        }

        const hasher = sha256Hasher.create();
        let total = 0n;
        for (;;) {
          let next: { done: boolean; value?: Uint8Array | undefined };
          let idle: unknown;
          try {
            next = await guard(
              Promise.race([
                (reader as ByteReaderLike).read(),
                new Promise<never>((_, reject) => {
                  idle = setTimer(() => {
                    ctl.abort(new Error("timeout"));
                    reject(new Error(`no data for ${timeoutMs} ms`));
                  }, timeoutMs);
                }),
              ]),
            );
          } catch (e) {
            if (e === HALT || call.signal.aborted) return halt(expired ? "deadline" : "aborted");
            return retry("FAILED", message(e, "read failed"));
          } finally {
            clearTimer(idle);
          }
          if (next.done) break;
          const chunk = next.value;
          if (!chunk?.length) continue;
          const n = BigInt(chunk.length);
          total += n;
          charged += n;
          const within = meter.charge(n); // every chunk observed, the one that crosses a limit included
          if (total > file.size) return retry("MISMATCH", "longer than the file");
          if (!within) {
            // Refused before it is hashed or written; no later attempt can start (canStart fails from here on).
            budgetCut = true;
            return retry("FAILED", "transfer budget exhausted");
          }
          hasher.update(chunk);
          let wrote: number;
          try {
            wrote = await guard((staged as StagingAttempt<B>).write(chunk));
          } catch (e) {
            // A write still running when the call stops is not awaited: discard ends it.
            if (e === HALT) return halt(expired ? "deadline" : "aborted");
            return storageStop(e, "the write failed");
          }
          if (wrote !== chunk.length)
            return storageStop(
              new Error(`short write: ${wrote} of ${chunk.length} bytes`),
              "short write",
            );
        }
        reader = undefined; // read to its end
        if (total !== file.size) return retry("MISMATCH", "shorter than the file");
        if (toHex(hasher.digest()) !== file.sha256.toLowerCase()) return retry("MISMATCH");

        // Finalize: one snapshot. One still running when the call stops is awaited, then released.
        const finalizing = (staged as StagingAttempt<B>).finalize();
        let snap: StagedSnapshot<B>;
        try {
          snap = await guard(finalizing);
        } catch (e) {
          if (e === HALT) {
            const late = await finalizing.catch(() => undefined);
            if (late) {
              staged = undefined;
              await late.release().catch(() => {});
            }
            return halt(expired ? "deadline" : "aborted");
          }
          return storageStop(e, "could not finalize the staged file");
        }
        staged = undefined; // from here the snapshot is what to clean up
        const releaseThen = async (then: () => Promise<Step> | Step): Promise<Step> => {
          await snap.release().catch(() => {});
          return then();
        };
        if (call.signal.aborted) return releaseThen(() => halt(expired ? "deadline" : "aborted"));

        // Read the SAME snapshot back through length and sha256 before exposing it.
        let back: { size: bigint; sha256: string };
        try {
          back = await readBack(snap.snapshot, guard);
        } catch (e) {
          if (e === HALT) return releaseThen(() => halt(expired ? "deadline" : "aborted"));
          return releaseThen(() => storageStop(e, "the staged file could not be read back"));
        }
        if (back.size !== file.size || back.sha256 !== file.sha256.toLowerCase())
          return releaseThen(() =>
            storageStop(
              new Error("the staged file reads back other bytes"),
              "the staged file reads back other bytes",
            ),
          );
        if (call.signal.aborted) return releaseThen(() => halt(expired ? "deadline" : "aborted"));

        record("VERIFIED");
        let releasing: Promise<void> | undefined;
        const out: AcquireResult<B> = {
          grade: "VERIFIED",
          file: {
            size: file.size,
            sha256: file.sha256,
            revision: file.revision,
            snapshot: snap.snapshot,
            release: () => {
              releasing ??= snap.release();
              return releasing;
            },
          },
          location: loc,
          attempts,
          transfer: transfer(),
        };
        return { kind: "done", result: out };
      } finally {
        call.signal.removeEventListener("abort", link);
        ctl.abort(new Error("attempt over")); // a refused answer's unread body never keeps its request open
      }
    };

    for (let qi = 0; qi < queue.length; qi++) {
      const { loc, uri } = queue[qi] as (typeof queue)[number];
      if (call.signal.aborted) {
        if (stoppedByCaller()) throw aborted();
        return deadlineResult();
      }
      const plan = plans[qi];
      if (!plan || (plan.ok && "inline" in plan)) {
        attempts.push({
          location: uri.slice(0, Math.max(0, uri.indexOf(":"))).toLowerCase() || loc.scheme,
          outcome: "SKIPPED",
          detail: "buffered source",
        });
        continue;
      }
      if (plan.ok && "web3" in plan) {
        // Permission checked first (planLocator); allowed, it is still never run unmetered.
        attempts.push({
          location: `web3://${plan.web3.address}:${plan.web3.chainId}`,
          outcome: "SKIPPED",
          detail: "not metered under a transfer budget yet",
        });
        continue;
      }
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
      const urls = plan as Extract<LocatorPlan, { urls: readonly string[] }>;
      sawSupported = true;
      for (let ui = 0; ui < urls.urls.length; ui++) {
        const url = urls.urls[ui] as string;
        if (!meter.canStart(file.size)) {
          attempts.push({
            location: originLabel(url, urls.scheme),
            outcome: "SKIPPED",
            detail: "transfer budget",
          });
          barred.add(url);
          continue;
        }
        if (!fetchImpl) {
          attempts.push({
            location: originLabel(url, urls.scheme),
            outcome: "FAILED",
            detail: "no fetch implementation",
          });
          continue;
        }
        const step = await attempt(url, urls, loc);
        if (step.kind === "done") return step.result;
      }
    }

    attempts.push({
      location: "digest-list",
      outcome: "SKIPPED",
      detail: "other locations are not read by acquireFile yet",
    });
    // Only when the budget stopped eligible work: a last exact-fit wrong body with nothing eligible left stays MISMATCH.
    if (barred.size > 0 || budgetCut)
      return fail(
        "UNAVAILABLE",
        reason(
          "TRANSFER_BUDGET_EXHAUSTED",
          "after-review",
          `${meter.spent} decoded bytes observed of a ${meter.budget} budget; the file is ${file.size}`,
        ),
        { untried: barred.size },
      );
    if (!sawSupported)
      return lastBlocked === "POLICY_BLOCKED"
        ? fail("POLICY_BLOCKED", blocked.reason(), { blockedOrigins: blocked.origins })
        : fail(
            "UNSUPPORTED_LOCATOR",
            reason(
              "UNSUPPORTED_PROFILE",
              "never",
              "no location acquireFile can stream (a data: or web3:// location is a buffered source)",
            ),
          );
    const anyMismatch = attempts.some((a) => a.outcome === "MISMATCH");
    return fail(
      anyMismatch ? "MISMATCH" : "UNAVAILABLE",
      reason(anyMismatch ? "DIGEST_MISMATCH" : "GATEWAY_UNAVAILABLE", "transient"),
      blocked.origins.length ? { blockedOrigins: blocked.origins } : {},
    );
  } finally {
    clearTimer(deadline);
    o.signal?.removeEventListener("abort", forward);
  }
}

/** Stream a snapshot through length and sha256, each read raced against the call's stop. */
async function readBack(
  snapshot: BlobLike,
  guard: <T>(p: Promise<T>) => Promise<T>,
): Promise<{ size: bigint; sha256: string }> {
  const reader = snapshot.stream().getReader();
  const hasher = sha256Hasher.create();
  let size = 0n;
  try {
    for (;;) {
      const { done, value } = await guard(reader.read());
      if (done) break;
      if (!value?.length) continue;
      size += BigInt(value.length);
      hasher.update(value);
    }
  } catch (e) {
    await reader.cancel().catch(() => {});
    throw e;
  }
  return { size, sha256: toHex(hasher.digest()) };
}
