// SPDX-License-Identifier: MIT
// A journal wrapper that holds one chosen call until the test releases it, so two SDK calls on one journal interleave
// in an exact order (issues 81 and 82), with no sleeps. Test-only.
//
//   const g = gated(inner);
//   const held = g.hold("putSequence", { mode: "before" });   // the next putSequence waits before it writes
//   const run = writer.resume(id);                            // a writer over g.journal
//   await held.reached;                                       // it is waiting now
//   ...                                                       // another call runs to the end meanwhile
//   held.release(); await run;                                // the held write lands last
//
// Each hold catches exactly one call: the first one, after it was armed, whose method matches and whose `match`
// returns true. Every other call goes straight to the inner journal. Several wrappers over one inner journal are one
// store and one lock domain: two writers over two wrappers are two callers (two tabs, or two calls in one page).
import type { AttemptRecord, Journal, SequenceRecord } from "../src/actions/journal.ts";
import type { Hex } from "../src/core/hex.ts";

type Args = {
  put: AttemptRecord;
  get: Hex;
  putSequence: SequenceRecord;
  getSequence: Hex;
  /** A lock's name; held "before" waits before the lock is asked for (the caller holds nothing of it yet). */
  withLock: string;
};
export type Method = keyof Args;

/**
 * Where the held call waits.
 *   before: before the inner call (a write lands only after release; a read reads only after it);
 *   result: after the inner call, before its answer goes back (a read returns the copy it read at the call);
 *   around: before the inner call, and again after it (`landed` resolves between the two; `finish` lets it return).
 */
export type HoldMode = "before" | "result" | "around";

export interface Hold<A> {
  /** Resolves with the call's argument once the call is held. */
  readonly reached: Promise<A>;
  /** Let the held call go on. */
  release(): void;
  /** Resolves once the inner call has completed (for "around", while the caller still waits). */
  readonly landed: Promise<void>;
  /** For "around": hand the answer back to the caller. */
  finish(): void;
}

/** The completed calls of one wrapper, in order, by method (withLock included, once its function returned). */
export type CallLog = readonly string[];

interface Armed {
  method: Method;
  mode: HoldMode;
  match: (arg: never, log: CallLog) => boolean;
  taken: boolean;
  arrive: (arg: unknown) => void;
  go: Promise<void>;
  land: () => void;
  back: Promise<void>;
}

const deferred = <T = void>() => {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

export function gated(inner: Journal) {
  const log: string[] = [];
  const armed: Armed[] = [];

  const pass = async <T>(method: Method, arg: unknown, call: () => Promise<T>): Promise<T> => {
    // Chosen at the call itself, so the order of calls decides which one is held.
    const g = armed.find(
      (a) =>
        !a.taken &&
        a.method === method &&
        (a.match as (x: unknown, l: CallLog) => boolean)(arg, log),
    );
    if (!g) {
      const v = await call();
      log.push(method);
      return v;
    }
    g.taken = true;
    if (g.mode !== "result") {
      g.arrive(arg);
      await g.go;
    }
    const v = await call();
    log.push(method);
    g.land();
    if (g.mode === "result") {
      g.arrive(arg);
      await g.go;
    } else if (g.mode === "around") await g.back;
    return v;
  };

  const journal: Journal = {
    durable: inner.durable,
    ...(inner.crossContext !== undefined ? { crossContext: inner.crossContext } : {}),
    put: (r) => pass("put", r, () => inner.put(r)),
    get: (id) => pass("get", id, () => inner.get(id)),
    unresolved: (lock) => inner.unresolved(lock),
    putSequence: (r) => pass("putSequence", r, () => inner.putSequence(r)),
    getSequence: (id) => pass("getSequence", id, () => inner.getSequence(id)),
    openSequences: (lock) => inner.openSequences(lock),
    withLock: async (lock, wait, fn) => {
      const g = armed.find(
        (a) =>
          !a.taken &&
          a.method === "withLock" &&
          (a.match as (x: unknown, l: CallLog) => boolean)(lock, log),
      );
      if (g) {
        g.taken = true;
        g.arrive(lock);
        await g.go;
        g.land();
      }
      const v = await inner.withLock(lock, wait, fn);
      log.push("withLock");
      return v;
    },
  };
  /** How many writes (put, putSequence) this wrapper's callers have completed. */
  const writes = () => log.filter((m) => m === "put" || m === "putSequence").length;

  return {
    journal,
    log: log as CallLog,
    writes,
    /** Hold the next call of `method` (whose argument `match` accepts) in `mode` (default "before"). */
    hold<M extends Method>(
      method: M,
      o: { mode?: HoldMode; match?: (arg: Args[M], log: CallLog) => boolean } = {},
    ): Hold<Args[M]> {
      const reached = deferred<Args[M]>();
      const go = deferred();
      const landed = deferred();
      const back = deferred();
      armed.push({
        method,
        mode: o.mode ?? "before",
        match: (o.match ?? (() => true)) as Armed["match"],
        taken: false,
        arrive: (a) => reached.resolve(a as Args[M]),
        go: go.promise,
        land: landed.resolve,
        back: back.promise,
      });
      return {
        reached: reached.promise,
        release: go.resolve,
        landed: landed.promise,
        finish: back.resolve,
      };
    },
  };
}
