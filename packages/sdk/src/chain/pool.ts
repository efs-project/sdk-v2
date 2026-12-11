// SPDX-License-Identifier: MIT
// An ordered list of RPC endpoints for ONE chain. A logical read runs on one endpoint at one basis (block hash);
// if that endpoint fails, the whole read restarts on the next endpoint at a fresh basis. Results are never
// stitched across endpoints or bases. Every endpoint is checked against the expected chain id before first use.

import {
  type AbortSignalLike,
  type CallOpts,
  type Reason,
  reason,
  throwIfAborted,
  untilAborted,
} from "../core/errors.js";
import type { Hex } from "../core/hex.js";
import { ReadFloor } from "./floor.js";
import type { RpcOutcome, RpcPort, RpcRequest } from "./rpc.js";

export interface Attempt {
  endpoint: string;
  outcome: "OK" | "FAILED";
  reason?: Reason;
  ms: number;
}

export interface Basis {
  chainId: number;
  blockNumber: bigint;
  blockHash: Hex;
  /** The basis block's timestamp (unix seconds). Absent in results recorded before 0.1 carried it. */
  timestamp?: bigint;
  /** Execution set from describe() at this basis; "0x" until the deployment pin reads it. */
  executionSet: Hex;
  /**
   * How many admissions the ledger had at this basis (describe().admissions). Compare it with a head's `admission`
   * to tell whether the head was set before this basis or after it. Absent before the pin reads it.
   */
  admissions?: bigint;
  /** Label or origin of the endpoint that served this basis. Never a URL. */
  endpoint: string;
  /**
   * Set when the read asked for `atLeast` with a block hash, and the canonical block at that height (as this basis
   * sees it) is another one: the asked-for block was reorged out. The basis is newer and canonical; a save that was
   * at that block may be gone, so reconcile it rather than say "not there".
   */
  reorgedSince?: { blockNumber: bigint; blockHash: Hex };
}
export type BasisPolicy = "latest" | "safe" | "finalized";

/** What a read step can say about one attempt. `retryElsewhere` restarts the read on the next endpoint. */
export type Step<T> =
  | { ok: true; value: T }
  | { ok: false; retryElsewhere: boolean; reason: Reason };

/**
 * A reader refused, for its size, a call the SDK made within the deployment document's limits: a wrong endpoint, or a
 * document whose limits don't match the chain. The read moves to the next endpoint; onEndpoint ends LIMITS_MISMATCH
 * only when every endpoint said so.
 */
export const limitsRefused = (detail: string, extra: Partial<Reason> = {}): Step<never> => ({
  ok: false,
  retryElsewhere: true,
  reason: { ...reason("LIMITS_MISMATCH", "never", detail), ...extra },
});

export interface Pool {
  readonly chainId: number;
  readonly ports: readonly RpcPort[];
  readonly timeoutMs: number;
  /**
   * Per-endpoint chain check results, cached for this pool's lifetime. Keyed by the endpoint itself, never its label:
   * two endpoints on one origin (paths naming different chains) or two providers labelled alike are each checked.
   */
  readonly checked: Map<RpcPort, Promise<Reason | null>>;
  /** The read floor of the Efs instance that owns this pool (chain/floor.ts). */
  readonly floor: ReadFloor;
}

export function createPool(
  chainId: number,
  ports: readonly RpcPort[],
  timeoutMs = 10_000,
  floor: ReadFloor = new ReadFloor(),
): Pool {
  if (ports.length === 0) throw new TypeError("at least one RPC endpoint is required");
  return { chainId, ports, timeoutMs, checked: new Map(), floor };
}

/** One endpoint, used for one logical read. */
export interface Session {
  readonly port: RpcPort;
  readonly chainId: number;
  /** The read's own signal: a wait inside the read (the pin step, chain/basis.ts) ends as soon as it fires. */
  readonly signal?: AbortSignalLike;
  /** `o.timeoutMs` replaces the pool's timeout for this one batch (an estimate's batch waits longer than a read). */
  send(requests: readonly RpcRequest[], o?: { timeoutMs: number }): Promise<RpcOutcome[]>;
  /** `o.timeoutMs` replaces the pool's timeout for this one request (eth_estimateGas waits longer than a read). */
  request(
    method: string,
    params: readonly unknown[],
    o?: { timeoutMs: number },
  ): Promise<RpcOutcome>;
}

function checkChain(pool: Pool, port: RpcPort, o: CallOpts): Promise<Reason | null> {
  let pending = pool.checked.get(port);
  if (!pending) {
    // Shared by every read on this endpoint, so it runs on its own timeout and no caller's signal (each caller waits
    // on it with its own, below). A check that fails or throws is forgotten, so the next read checks again: a cached
    // rejection made every later read on the pool throw ABORTED after one read was cancelled mid-check.
    const p: Promise<Reason | null> = port
      .send([{ method: "eth_chainId", params: [] }], { timeoutMs: pool.timeoutMs })
      .then(
        ([out]) => {
          if (!out?.ok) {
            if (pool.checked.get(port) === p) pool.checked.delete(port); // transient: check again next time
            return out ? out.reason : reason("RPC_UNAVAILABLE", "transient");
          }
          const got = Number.parseInt(String(out.result), 16);
          return got === pool.chainId
            ? null
            : reason(
                "CHAIN_MISMATCH",
                "never",
                `endpoint serves chain ${got}, deployment is on ${pool.chainId}`,
              );
        },
        (e: unknown) => {
          if (pool.checked.get(port) === p) pool.checked.delete(port);
          throw e;
        },
      );
    pool.checked.set(port, p);
    pending = p;
  }
  return untilAborted(pending, o.signal);
}

export type PoolResult<T> =
  | { ok: true; value: T; endpoint: string; attempts: Attempt[] }
  | { ok: false; reason: Reason; attempts: Attempt[] };

/**
 * Failures that say nothing about the document's limits: before the read was answered (wrong chain, unreachable or
 * timed out, behind, not holding the read's block: PIN_NOT_HELD), or an answer at another basis (BASIS_STALE). They
 * count neither way toward LIMITS_MISMATCH.
 */
export const NOT_REACHED: ReadonlySet<string> = new Set([
  "CHAIN_MISMATCH",
  "RPC_UNAVAILABLE",
  "BASIS_STALE",
  "BEHIND",
  "PIN_NOT_HELD",
]);

/** Run `read` on the first healthy endpoint; on a retryable failure, restart it on the next one. */
export async function onEndpoint<T>(
  pool: Pool,
  read: (s: Session) => Promise<Step<T>>,
  o: CallOpts = {},
): Promise<PoolResult<T>> {
  const attempts: Attempt[] = [];
  let last: Reason = reason("RPC_UNAVAILABLE", "transient", "no endpoint answered");
  for (const port of pool.ports) {
    throwIfAborted(o.signal);
    const started = Date.now();
    const chain = await checkChain(pool, port, o);
    if (chain) {
      attempts.push({
        endpoint: port.label,
        outcome: "FAILED",
        reason: chain,
        ms: Date.now() - started,
      });
      last = chain;
      continue;
    }
    const call = { timeoutMs: pool.timeoutMs, ...(o.signal ? { signal: o.signal } : {}) };
    const session: Session = {
      port,
      chainId: pool.chainId,
      ...(o.signal ? { signal: o.signal } : {}),
      send: (requests, t) => port.send(requests, t ? { ...call, timeoutMs: t.timeoutMs } : call),
      request: async (method, params, t) =>
        (
          await port.send([{ method, params }], t ? { ...call, timeoutMs: t.timeoutMs } : call)
        )[0] as RpcOutcome,
    };
    const step = await read(session);
    if (step.ok) {
      attempts.push({ endpoint: port.label, outcome: "OK", ms: Date.now() - started });
      return { ok: true, value: step.value, endpoint: port.label, attempts };
    }
    attempts.push({
      endpoint: port.label,
      outcome: "FAILED",
      reason: step.reason,
      ms: Date.now() - started,
    });
    last = step.reason;
    if (!step.retryElsewhere) break;
  }
  // The document's limits are wrong only if every endpoint that answered the read refused within them, and at least
  // one did. An endpoint on the wrong chain, unreachable, timed out or without the block never reached the read, so it
  // counts neither way (v1 SDK dev review of 584cfc8, F1; PM ruling 2026-12-05). One that answered otherwise makes a
  // refusal that endpoint's fault: the read is UNKNOWN as any read that no endpoint answered.
  const answered = attempts.filter((a) => a.reason && !NOT_REACHED.has(a.reason.code));
  const refused = answered.filter((a) => a.reason?.code === "LIMITS_MISMATCH");
  if (refused.length > 0 && refused.length === answered.length)
    last = refused[refused.length - 1]?.reason as Reason;
  else if (last.code === "LIMITS_MISMATCH")
    last = reason(
      "RPC_ERROR",
      "transient",
      `an endpoint refused a read within the deployment document's limits (${last.detail ?? ""})`,
    );
  return { ok: false, reason: last, attempts };
}
