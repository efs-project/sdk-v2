// SPDX-License-Identifier: MIT
// JSON-RPC ports: plain HTTP (with batching) or any EIP-1193 provider. A port never throws for an expected failure;
// it returns an RpcOutcome so callers can record the attempt and fail over.
import {
  type AbortSignalLike,
  EfsFault,
  type Reason,
  reason,
  throwIfAborted,
} from "../core/errors.js";
import { clearTimer, setTimer } from "../core/platform.js";

export interface Eip1193Like {
  request(args: { method: string; params?: readonly unknown[] | object }): Promise<unknown>;
  on?(
    event: "accountsChanged" | "chainChanged" | "disconnect",
    listener: (...a: unknown[]) => void,
  ): unknown;
  removeListener?(event: string, listener: (...a: unknown[]) => void): unknown;
}

/** Structural fetch, so the portable core needs no DOM or Node types. */
export type FetchLike = (
  input: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body?: string;
    signal?: unknown;
    redirect?: "follow" | "error" | "manual";
    /** External reads send "omit": a gateway or publisher never receives the page's cookies. */
    credentials?: "omit" | "same-origin" | "include";
  },
) => Promise<{
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
  body?: unknown;
}>;

export type RpcEndpoint =
  | string
  | {
      url: string;
      label?: string;
      /**
       * The most calls sent in one JSON-RPC batch to this endpoint (default 40): a larger read is split into batches
       * sent one after another, within the read's one timeout. Public providers refuse large batches (measured:
       * Tenderly answers 429 from 50 calls). Every call of a logical read names its block hash, so a split read still
       * reads one block; after a batch the endpoint didn't answer (transport, or a 429) the rest aren't sent.
       */
      maxBatch?: number;
    }
  | { provider: Eip1193Like; label?: string };

/** The default most calls in one JSON-RPC batch (under the smallest public limit measured, 50). */
export const DEFAULT_MAX_BATCH = 40;

export interface RpcRequest {
  method: string;
  params: readonly unknown[];
}
export type RpcOutcome =
  | { ok: true; result: unknown }
  | { ok: false; kind: "transport"; reason: Reason } // retry elsewhere
  | { ok: false; kind: "rpc"; code: number; message: string; data?: unknown; reason: Reason }; // the node answered

/**
 * @internal The endpoint's "not now": a rate or quota limit (HTTP 429, or -32005, which on eth_call is a rate or
 * quota limit, never a result size). A read meeting one fails over; it never retries smaller on that endpoint, as it
 * does when the node refuses a call's size.
 */
export function throttled(out: RpcOutcome | undefined): boolean {
  return (
    out !== undefined && !out.ok && out.kind === "rpc" && (out.code === 429 || out.code === -32005)
  );
}

export interface RequestEvent {
  endpoint: string;
  methods: readonly string[];
  batched: boolean;
}

export interface RpcPort {
  /** Label or origin, never a URL with a path or query (those often carry API keys). */
  readonly label: string;
  /**
   * The most calls this port sends in one JSON-RPC batch (an HTTP endpoint's `maxBatch`). Reads that go out in pieces
   * (callsIn) cut them at this size, so each piece is one batch with its own timeout. Absent for an EIP-1193 provider,
   * which has no batch.
   */
  readonly maxBatch?: number;
  send(
    requests: readonly RpcRequest[],
    o: { signal?: AbortSignalLike; timeoutMs: number },
  ): Promise<RpcOutcome[]>;
}

/** The scheme and host of a URL, with any user:password removed. */
export function endpointOrigin(url: string): string {
  const m = /^([a-z][a-z0-9+.-]*:\/\/)(?:[^@/?#]*@)?([^/?#]*)/i.exec(url);
  return m ? `${(m[1] as string).toLowerCase()}${(m[2] as string).toLowerCase()}` : "rpc";
}

let nextId = 1;
const rpcError = (code: number, message: string, data: unknown): RpcOutcome => ({
  ok: false,
  kind: "rpc",
  code,
  message,
  data,
  reason: reason(
    "RPC_ERROR",
    code === -32005 || code === 429 ? "transient" : "never",
    `${code} ${message}`,
  ),
});
const transport = (detail: string): RpcOutcome => ({
  ok: false,
  kind: "transport",
  reason: reason("RPC_UNAVAILABLE", "transient", detail),
});

/** Run `work` with a timeout and the caller's signal; resolves to a transport failure on timeout. */
async function bounded<T>(
  work: (signal: AbortSignalLike | undefined) => Promise<T>,
  o: { signal?: AbortSignalLike; timeoutMs: number },
  onTimeout: () => T,
): Promise<T> {
  throwIfAborted(o.signal);
  const Ctl = (
    globalThis as {
      AbortController?: new () => { signal: AbortSignalLike; abort(r?: unknown): void };
    }
  ).AbortController;
  const ctl = Ctl ? new Ctl() : undefined;
  const forward = (): void => ctl?.abort(o.signal?.reason);
  o.signal?.addEventListener("abort", forward, { once: true });
  let timer: unknown;
  const timeout = new Promise<T>((resolve) => {
    timer = setTimer(() => {
      ctl?.abort(new Error("timeout"));
      resolve(onTimeout());
    }, o.timeoutMs);
  });
  try {
    return await Promise.race([work(ctl?.signal), timeout]);
  } finally {
    clearTimer(timer);
    o.signal?.removeEventListener("abort", forward);
    throwIfAborted(o.signal);
  }
}

export function httpPort(
  url: string,
  o: {
    label?: string;
    fetch?: FetchLike;
    onRequest?: (e: RequestEvent) => void;
    maxBatch?: number;
  },
): RpcPort {
  const label = o.label ?? endpointOrigin(url);
  const maxBatch = o.maxBatch ?? DEFAULT_MAX_BATCH;
  if (!Number.isInteger(maxBatch) || maxBatch < 1)
    throw new EfsFault("MISUSE", `maxBatch must be a positive integer (got ${maxBatch})`);
  /**
   * One JSON-RPC batch. `whole` is the outcome every call shares when the batch itself was not answered: a transport
   * failure (no fetch, an HTTP failure, a timeout, a reply that is not JSON-RPC) or the endpoint's rate limit (429).
   * `totalMs` names the read's own timeout in a timeout's detail.
   */
  const sendOne = async (
    requests: readonly RpcRequest[],
    call: { signal?: AbortSignalLike; timeoutMs: number },
    totalMs: number,
  ): Promise<{ each: RpcOutcome[] } | { whole: RpcOutcome }> => {
    const fetchImpl = o.fetch ?? (globalThis as { fetch?: FetchLike }).fetch;
    if (!fetchImpl) return { whole: transport("no fetch implementation available") };
    o.onRequest?.({
      endpoint: label,
      methods: requests.map((r) => r.method),
      batched: requests.length > 1,
    });
    const ids = requests.map(() => nextId++);
    const body = requests.map((r, i) => ({
      jsonrpc: "2.0",
      id: ids[i],
      method: r.method,
      params: r.params,
    }));
    return bounded(
      async (signal) => {
        let text: string;
        try {
          const res = await fetchImpl(url, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(requests.length === 1 ? body[0] : body),
            signal,
          });
          if (res.status === 429) return { whole: rpcError(429, "rate limited", undefined) };
          if (!res.ok) return { whole: transport(`HTTP ${res.status}`) };
          text = await res.text();
        } catch (e) {
          if (call.signal?.aborted) throw e;
          return { whole: transport(e instanceof Error ? e.message : "fetch failed") };
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(text);
        } catch {
          return { whole: transport("malformed JSON-RPC response") };
        }
        const list = Array.isArray(parsed) ? parsed : [parsed];
        const byId = new Map<
          number,
          { result?: unknown; error?: { code: number; message: string; data?: unknown } }
        >();
        for (const item of list)
          if (item && typeof item === "object" && "id" in item) byId.set(item.id as number, item);
        return {
          each: ids.map((id): RpcOutcome => {
            const item = byId.get(id);
            if (!item) return transport("missing JSON-RPC response item");
            if (item.error) return rpcError(item.error.code, item.error.message, item.error.data);
            return { ok: true, result: item.result };
          }),
        };
      },
      call,
      () => ({ whole: transport(`timeout after ${totalMs} ms`) }),
    );
  };
  return {
    label,
    maxBatch,
    // A read larger than the endpoint's batch is sent as consecutive batches, results in the order asked: every call
    // names its own block hash (callsAt), so the pieces read one block. The read has one deadline (each batch gets
    // what the earlier ones left), and after a batch that was not answered (transport, or a 429) nothing more is
    // sent: every call not yet answered shares that outcome, as the read fails over anyway.
    async send(requests, call) {
      const deadline = Date.now() + call.timeoutMs;
      const out: RpcOutcome[] = [];
      for (let i = 0; i < requests.length; i += maxBatch) {
        throwIfAborted(call.signal);
        const left = deadline - Date.now();
        const reply =
          left > 0
            ? await sendOne(
                requests.slice(i, i + maxBatch),
                { ...call, timeoutMs: left },
                call.timeoutMs,
              )
            : { whole: transport(`timeout after ${call.timeoutMs} ms`) };
        if ("whole" in reply) {
          const failed = reply.whole;
          while (out.length < requests.length) out.push(failed);
          return out;
        }
        out.push(...reply.each);
      }
      return out;
    },
  };
}

export function eip1193Port(
  provider: Eip1193Like,
  o: { label?: string; onRequest?: (e: RequestEvent) => void },
): RpcPort {
  const label = o.label ?? "provider";
  return {
    label,
    async send(requests, call) {
      o.onRequest?.({ endpoint: label, methods: requests.map((r) => r.method), batched: false });
      return Promise.all(
        requests.map((r) =>
          bounded(
            async () => {
              try {
                return {
                  ok: true,
                  result: await provider.request({ method: r.method, params: r.params }),
                } as RpcOutcome;
              } catch (e) {
                if (call.signal?.aborted) throw e;
                const err = e as { code?: unknown; message?: unknown; data?: unknown };
                if (typeof err?.code === "number")
                  return rpcError(err.code, String(err.message ?? ""), err.data);
                return transport(e instanceof Error ? e.message : "provider request failed");
              }
            },
            call,
            () => transport(`timeout after ${call.timeoutMs} ms`),
          ),
        ),
      );
    },
  };
}

export function toPort(
  endpoint: RpcEndpoint,
  o: { fetch?: FetchLike; onRequest?: (e: RequestEvent) => void },
): RpcPort {
  if (typeof endpoint === "string") return httpPort(endpoint, o);
  if ("url" in endpoint)
    return httpPort(endpoint.url, {
      ...o,
      ...(endpoint.label ? { label: endpoint.label } : {}),
      ...(endpoint.maxBatch !== undefined ? { maxBatch: endpoint.maxBatch } : {}),
    });
  return eip1193Port(endpoint.provider, {
    ...o,
    ...(endpoint.label ? { label: endpoint.label } : {}),
  });
}
