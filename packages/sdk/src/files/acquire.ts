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
  /**
   * Make one private backing object. A rejection means nothing is left behind, unless it is a StagingRollbackError:
   * the begin acquired storage and could not remove it (an entry already absent counts as removed).
   */
  begin(o: { size: bigint; sha256: Hex; signal?: AbortSignalLike }): Promise<StagingAttempt<B>>;
  /** Free space, if the host can tell. An estimate, never a reservation: a later write can still fail. */
  estimate?(): Promise<{ free: bigint } | undefined>;
}
/**
 * A begin that failed after it acquired storage, and whose rollback could not remove it: never a clean refusal.
 * `cause` is why the begin failed; `rollback` is why the removal failed. Its lock, if any, is released.
 *
 * @internal Issue 97 draft.
 */
export class StagingRollbackError extends Error {
  override readonly name = "StagingRollbackError";
  readonly rollback: unknown;
  constructor(cause: unknown, rollback: unknown) {
    super(
      `${message(cause, "begin failed")}; the partial staged file could not be removed: ${message(rollback, "failed")}`,
      { cause },
    );
    this.rollback = rollback;
  }
}
/** Structural, so an adapter bundled with another copy of the SDK is still read right. */
const isRollbackFailure = (e: unknown): boolean =>
  e instanceof StagingRollbackError ||
  (e as { name?: unknown } | null)?.name === "StagingRollbackError";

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
      /**
       * On a deadline stop after staging began: the call settles without waiting for storage, and this says whether
       * the cleanup it owed is done, still pending or failed. An ABORTED fault carries the same object at
       * details.cleanup. Absent when the stop came before any staging. Nothing needs to await `settled`.
       */
      cleanup?: AcquireCleanup;
    };

type Failure<B extends BlobLike> = Extract<AcquireResult<B>, { reason: Reason }>;

/** Where the cleanup owed at a stop stood when the call settled. */
export type CleanupState = "done" | "pending" | "failed";
export interface AcquireCleanup {
  state: CleanupState;
  /**
   * Resolves (never rejects) when the one owner of that cleanup finishes: "done" once the staged file is removed and
   * its lock released, "failed" if it could not be removed. A pending cleanup may stay pending indefinitely.
   */
  settled: Promise<"done" | "failed">;
}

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

/** setTimeout's range (a signed 32-bit ms count); a longer wait is split into segments, never overflowed. */
const MAX_TIMER_MS = 2_147_483_647;
const monotonic = (): number => {
  const p = (globalThis as { performance?: { now(): number } }).performance;
  return p ? p.now() : Date.now();
};
/** Run `fn` once after `ms`, in segments a timer can hold. Returns the clear function. */
function longTimer(fn: () => void, ms: number): () => void {
  const end = monotonic() + ms;
  let handle: unknown;
  let cleared = false;
  const arm = (): void => {
    if (cleared) return;
    const left = end - monotonic();
    handle = left > MAX_TIMER_MS ? setTimer(arm, MAX_TIMER_MS) : setTimer(fn, Math.max(0, left));
  };
  arm();
  return () => {
    cleared = true;
    clearTimer(handle);
  };
}
/**
 * The one owner of a call's cleanup accounting. Every path reports what it did (`owe` the work that would remove
 * what is staged now, `nothingToRemove`, `removalFailed`) and the owner decides what the call says: no path writes
 * the state. Its only moves are pending to done and pending to failed; a failure it has learned is final, whatever
 * arrives later. Owed work runs once: a stop hands the same run to `settled`, never a second removal.
 */
interface CleanupOwner {
  /** Staging was asked for: from here a stop reports its cleanup. */
  begun(): void;
  /** The work that removes (or will remove) what is staged now. Replaces work that is no longer owed. */
  owe(work: () => Promise<void>): void;
  /** Nothing is staged, or the host owns it now. */
  nothingToRemove(): void;
  /** A removal already failed (an adapter said so). Final. */
  removalFailed(why: unknown): void;
  /** Run what is owed and wait for it, unless the call stops first ("stopped": the run goes on, for `handOff`). */
  run(): Promise<"done" | "stopped" | { failed: unknown }>;
  /** At a stop: where the cleanup stands, and when it settles. Undefined before any staging. */
  handOff(): AcquireCleanup | undefined;
}

function cleanupOwner(guard: <T>(p: Promise<T>) => Promise<T>): CleanupOwner {
  let touched = false;
  let known: { why: unknown } | undefined;
  let owed: (() => Promise<void>) | undefined;
  let running: Promise<void> | undefined;
  const start = (): Promise<void> | undefined => {
    if (running || !owed) return running;
    const work = owed;
    owed = undefined;
    // Never rejects: a failure is learned, once, and kept.
    const p: Promise<void> = invoke(work).then(
      () => {},
      (e: unknown) => {
        known ??= { why: e };
      },
    );
    running = p;
    void p.then(() => {
      if (running === p) running = undefined;
    });
    return p;
  };
  const idle = (what: string): void => {
    if (running)
      throw new EfsFault("INVARIANT", `acquireFile cleanup: ${what} while a cleanup runs`);
  };
  return {
    begun() {
      touched = true;
    },
    owe(work) {
      idle("new work owed");
      owed = work;
    },
    nothingToRemove() {
      idle("nothing to remove");
      owed = undefined;
    },
    removalFailed(why) {
      known ??= { why };
    },
    async run() {
      const p = start();
      if (p) {
        try {
          await guard(p);
        } catch (e) {
          if (e === HALT) return "stopped";
          throw e;
        }
        if (running === p) running = undefined;
      }
      return known ? { failed: known.why } : "done";
    },
    handOff() {
      if (!touched && !known) return undefined;
      const p = start();
      return {
        state: known ? "failed" : p ? "pending" : "done",
        settled: (p ?? Promise.resolve()).then(() => (known ? "failed" : "done")),
      };
    },
  };
}

/** Call an adapter (or stream) method so that a synchronous throw is a rejection, inside the caller's catch. */
const invoke = <T>(f: () => T | Promise<T>): Promise<T> =>
  new Promise<T>((resolve) => resolve(f()));

/**
 * Acquire an external file into the host's private staging, verified, without buffering it whole. One promise,
 * settled once. A stop (the caller's abort, thrown as ABORTED, or the deadline) settles at once and starts no other
 * work; the cleanup it owes runs under one owner and is reported as done, pending or failed. An ordinary retry
 * starts only after the failed attempt's discard is confirmed.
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
  // The stop is always read from the caller's signal and the monotonic clock (stopKind), before new work and before
  // success: the timer and the listeners only interrupt waits, since microtasks alone can outrun any timer.
  const t0 = monotonic();
  const call = new Ctl();
  let expired = false;
  const forward = (): void => call.abort(o.signal?.reason);
  o.signal?.addEventListener("abort", forward, { once: true });
  let haltNow: () => void = () => {};
  const halted = new Promise<never>((_, reject) => {
    haltNow = () => reject(HALT);
  });
  halted.catch(() => {});
  call.signal.addEventListener("abort", () => haltNow(), { once: true });
  const clearDeadline = longTimer(() => {
    expired = true;
    call.abort(new Error("deadline"));
  }, b.deadlineMs);
  /** Why the call must stop now, if it must. */
  const stopKind = (): "caller" | "deadline" | undefined => {
    if (o.signal?.aborted) {
      if (!call.signal.aborted) call.abort(o.signal.reason);
      return "caller";
    }
    if (expired || monotonic() - t0 >= b.deadlineMs) {
      expired = true;
      if (!call.signal.aborted) call.abort(new Error("deadline"));
      return "deadline";
    }
    return undefined;
  };
  /** `p`, unless the call stops first (then HALT). */
  const guard = <T>(p: Promise<T>): Promise<T> => Promise.race([p, halted]);
  /**
   * End the call for a stop. The cleanup still owed goes to its one owner (`settled`) and is never awaited here, so
   * the caller's settlement never waits on storage: ABORTED (thrown) or the deadline's result, saying where it stands.
   */
  const owner = cleanupOwner(guard);
  const stopWith = (kind: "caller" | "deadline"): Failure<B> => {
    const cleanup = owner.handOff();
    if (kind === "caller")
      throw new EfsFault("ABORTED", "aborted by the caller", {
        cause: o.signal?.reason,
        ...(cleanup ? { details: { cleanup } } : {}),
      });
    return {
      ...fail(
        "UNAVAILABLE",
        reason("DEADLINE_EXCEEDED", "after-review", `stopped at the ${b.deadlineMs} ms deadline`),
      ),
      ...(cleanup ? { cleanup } : {}),
    };
  };

  try {
    if (staging.estimate) {
      const estimate = staging.estimate.bind(staging);
      let est: { free: bigint } | undefined;
      try {
        est = await guard(invoke(estimate));
      } catch (e) {
        const k = stopKind();
        if (e === HALT || k) return stopWith(k ?? "deadline");
        return storageFailed(e, "the storage estimate failed");
      }
      const k = stopKind();
      if (k) return stopWith(k);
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
      stranger: boolean,
    ): Promise<Step> => {
      const origin = originLabel(url, plan.scheme);
      let charged = 0n;
      const record = (outcome: AcquireAttempt["outcome"], detail?: string): void => {
        attempts.push({ location: origin, outcome, ...(detail ? { detail } : {}), charged });
      };
      const ctl = new Ctl();
      const link = (): void => ctl.abort(call.signal.reason);
      // Never a listener alone: one added after the call's abort fired would never hear it.
      if (call.signal.aborted) ctl.abort(call.signal.reason);
      else call.signal.addEventListener("abort", link, { once: true });
      let reader: ByteReaderLike | undefined;
      /** What to call a failed cleanup here (the owner keeps whether it failed). */
      let cleanupWhat = "the failed attempt could not be cleaned up";
      const dropReader = async (): Promise<void> => {
        const r = reader;
        reader = undefined;
        if (r) await guard(invoke(() => r.cancel())).catch(() => {});
      };
      /** After the owner's cleanup: a stop wins (checked again here, after the last one too); else its failure; else `then`. */
      const settle = (
        c: "done" | "stopped" | { failed: unknown },
        then: () => Step,
        cleanupFailed: (e: unknown) => Failure<B> = (e) => storageFailed(e, cleanupWhat),
      ): Step => {
        const k = stopKind();
        if (c === "stopped" || k) return { kind: "done", result: stopWith(k ?? "deadline") };
        if (typeof c === "object") return { kind: "done", result: cleanupFailed(c.failed) };
        return then();
      };
      /** The call stopped: record it, hand the cleanup to its owner, end. */
      const stop = async (k: "caller" | "deadline" | undefined): Promise<Step> => {
        const kind = k ?? stopKind() ?? "deadline";
        await dropReader();
        record("FAILED", kind === "caller" ? "aborted" : "deadline");
        return { kind: "done", result: stopWith(kind) };
      };
      /** A retryable source failure: a confirmed cleanup, then the next source (unless the call stopped). */
      const retry = async (outcome: "MISMATCH" | "FAILED", detail?: string): Promise<Step> => {
        await dropReader();
        record(outcome, detail);
        return settle(await owner.run(), () => RETRY);
      };
      /** A local storage failure: clean up and stop; no other download starts. */
      const storageStop = async (e: unknown, what: string): Promise<Step> => {
        await dropReader();
        record("FAILED", `staging: ${message(e, what)}`);
        const failedWhat = cleanupWhat;
        return settle(
          await owner.run(),
          () => ({ kind: "done", result: storageFailed(e, what) }),
          (ce) =>
            storageFailed(
              e,
              ce === e
                ? `${what}; ${failedWhat}`
                : `${what}; ${failedWhat}: ${message(ce, "failed")}`,
            ),
        );
      };
      try {
        const k0 = stopKind();
        if (k0) return stop(k0);
        let res: FetchResponse;
        let clearHeaders: () => void = () => {};
        try {
          const timeout = new Promise<never>((_, reject) => {
            clearHeaders = longTimer(() => {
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
              stranger,
            ),
          );
        } catch (e) {
          const k = stopKind();
          if (e === HALT || k) return stop(k);
          return retry("FAILED", message(e, "fetch failed"));
        } finally {
          clearHeaders();
        }
        const k1 = stopKind();
        if (k1) {
          void invoke(() =>
            (res.body as { cancel?: () => Promise<void> } | undefined)?.cancel?.(),
          ).catch(() => {});
          return stop(k1);
        }
        if (!res.ok) {
          // Cancelled unread: costs nothing.
          await guard(
            invoke(() => (res.body as { cancel?: () => Promise<void> } | undefined)?.cancel?.()),
          ).catch(() => {});
          return retry("FAILED", `HTTP ${res.status}`);
        }
        reader = (res.body as { getReader?: () => ByteReaderLike } | undefined)?.getReader?.();
        if (!reader) return retry("FAILED", "no streaming body"); // never arrayBuffer(): nothing bounds it

        // A fresh private staging attempt. A synchronous throw is a rejection here (invoke). A begin still running
        // when the call stops stays owed: its owner waits for it, then discards it. A late rejection is clean unless
        // it says its rollback failed (StagingRollbackError).
        owner.begun();
        const beginning = invoke(() =>
          staging.begin({ size: file.size, sha256: file.sha256, signal: call.signal }),
        );
        owner.owe(async () => {
          const late = await beginning.catch((e: unknown) => {
            if (isRollbackFailure(e)) throw e;
            return undefined;
          });
          if (late) await late.discard();
        });
        let staged: StagingAttempt<B>;
        try {
          staged = await guard(beginning);
        } catch (e) {
          const k = stopKind();
          if (e === HALT || k) return stop(k);
          // Reported to the owner before any other await: a stop that lands later still says "failed".
          owner.nothingToRemove(); // nothing more this call can remove
          if (isRollbackFailure(e)) owner.removalFailed(e);
          return storageStop(e, "could not begin a staged file");
        }
        owner.owe(() => staged.discard());
        const k2 = stopKind();
        if (k2) return stop(k2);

        const hasher = sha256Hasher.create();
        let total = 0n;
        for (;;) {
          let next: { done: boolean; value?: Uint8Array | undefined };
          let clearIdle: () => void = () => {};
          try {
            next = await guard(
              Promise.race([
                invoke(() => (reader as ByteReaderLike).read()),
                new Promise<never>((_, reject) => {
                  clearIdle = longTimer(() => {
                    ctl.abort(new Error("timeout"));
                    reject(new Error(`no data for ${timeoutMs} ms`));
                  }, timeoutMs);
                }),
              ]),
            );
          } catch (e) {
            const k = stopKind();
            if (e === HALT || k) return stop(k);
            return retry("FAILED", message(e, "read failed"));
          } finally {
            clearIdle();
          }
          const k3 = stopKind();
          if (k3) return stop(k3);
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
            // A write still running when the call stops is not awaited: the owed discard ends it.
            wrote = await guard(invoke(() => staged.write(chunk)));
          } catch (e) {
            const k = stopKind();
            if (e === HALT || k) return stop(k);
            return storageStop(e, "the write failed");
          }
          const k4 = stopKind();
          if (k4) return stop(k4);
          if (wrote !== chunk.length)
            return storageStop(
              new Error(`short write: ${wrote} of ${chunk.length} bytes`),
              "short write",
            );
        }
        reader = undefined; // read to its end
        if (total !== file.size) return retry("MISMATCH", "shorter than the file");
        if (toHex(hasher.digest()) !== file.sha256.toLowerCase()) return retry("MISMATCH");

        // Finalize: one snapshot. A synchronous throw is a rejection (invoke). One still running when the call stops
        // stays owed: its owner waits for it, then releases the snapshot (or discards the attempt if it failed).
        const finalizing = invoke(() => staged.finalize());
        owner.owe(async () => {
          const late = await finalizing.catch(() => undefined);
          if (late) await late.release();
          else await staged.discard();
        });
        let snap: StagedSnapshot<B>;
        try {
          snap = await guard(finalizing);
        } catch (e) {
          const k = stopKind();
          if (e === HALT || k) return stop(k);
          owner.owe(() => staged.discard());
          return storageStop(e, "could not finalize the staged file");
        }
        // From here the snapshot is what is owed; a release failure is reported, never swallowed.
        owner.owe(() => snap.release());
        cleanupWhat = "the staged file could not be released";
        const k5 = stopKind();
        if (k5) return stop(k5);

        // Read the SAME snapshot back through length and sha256 before exposing it.
        let back: { size: bigint; sha256: string };
        try {
          back = await readBack(snap.snapshot, guard, () => stopKind() !== undefined);
        } catch (e) {
          const k = stopKind();
          if (e === HALT || k) return stop(k);
          return storageStop(e, "the staged file could not be read back");
        }
        if (back.size !== file.size || back.sha256 !== file.sha256.toLowerCase())
          return storageStop(
            new Error("the staged file reads back other bytes"),
            "the staged file reads back other bytes",
          );
        const k6 = stopKind();
        if (k6) return stop(k6); // checked last, right before success: no late bytes are exposed

        record("VERIFIED");
        owner.nothingToRemove(); // the host owns the release from here
        let releasing: Promise<void> | undefined;
        const out: AcquireResult<B> = {
          grade: "VERIFIED",
          file: {
            size: file.size,
            sha256: file.sha256,
            revision: file.revision,
            snapshot: snap.snapshot,
            release: () => {
              releasing ??= invoke(() => snap.release());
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
      const { loc, uri, stranger } = queue[qi] as (typeof queue)[number];
      const kq = stopKind();
      if (kq) return stopWith(kq);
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
        const ku = stopKind(); // inside the URL loop too: a stop never lets the next gateway start
        if (ku) return stopWith(ku);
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
        const step = await attempt(url, urls, loc, stranger === true);
        if (step.kind === "done") return step.result;
      }
    }
    // Checked again before any source verdict: a stop is never reported as the sources' answer.
    const kv = stopKind();
    if (kv) return stopWith(kv);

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
    clearDeadline();
    o.signal?.removeEventListener("abort", forward);
  }
}

/** Stream a snapshot through length and sha256, each read raced against the call's stop and checked after it. */
async function readBack(
  snapshot: BlobLike,
  guard: <T>(p: Promise<T>) => Promise<T>,
  stopped: () => boolean,
): Promise<{ size: bigint; sha256: string }> {
  const reader = await invoke(() => snapshot.stream().getReader());
  const hasher = sha256Hasher.create();
  let size = 0n;
  try {
    for (;;) {
      const { done, value } = await guard(invoke(() => reader.read()));
      if (stopped()) throw HALT;
      if (done) break;
      if (!value?.length) continue;
      size += BigInt(value.length);
      hasher.update(value);
    }
  } catch (e) {
    void invoke(() => reader.cancel()).catch(() => {});
    throw e;
  }
  return { size, sha256: toHex(hasher.digest()) };
}
