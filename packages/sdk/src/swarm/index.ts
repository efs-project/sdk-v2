// SPDX-License-Identifier: MIT
/**
 * `@efs/sdk/swarm`: put bytes on Swarm through a Bee the app names (uploadToSwarm), and ask it how long a postage
 * batch has left (swarmStamp). The SDK never calls these itself, names no Bee and pays no postage. A future Swarm
 * settlement changes this module, never how bzz:// is read.
 */
import { sha256 } from "viem";
import { normalizeGateway } from "../content/locator.js";
import {
  type AbortSignalLike,
  EfsFault,
  type Reason,
  reason,
  throwIfAborted,
} from "../core/errors.js";
import type { Hex } from "../core/hex.js";
import { clearTimer, setTimer } from "../core/platform.js";

/** The fetch this module needs: FetchLike with a binary body. The platform's fetch fits, and so does mockBee().fetch. */
export type SwarmFetch = (
  input: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body?: Uint8Array;
    signal?: unknown;
    redirect?: "follow" | "error" | "manual";
    credentials?: "omit" | "same-origin" | "include";
  },
) => Promise<{
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}>;

/** Where and how to reach the app's Bee. */
export interface SwarmEndpointOpts {
  /**
   * The Bee: an http(s) origin, optionally with a path prefix, and no credentials, query or fragment. https to any
   * host; plain http only to a private or loopback host (a local Bee, `http://localhost:1633`) unless
   * `allowInsecureHttp`. Invalid: MISUSE, never repeating it.
   */
  endpoint: string;
  /** Allow plain http to a public host (default false; a private or loopback host never needs it). */
  allowInsecureHttp?: boolean;
  signal?: AbortSignalLike;
  /** Default: the platform's fetch. */
  fetch?: SwarmFetch;
  /**
   * One deadline for the whole request, answer included, after which it is aborted (default 120 000 ms for an
   * upload, 10 000 for a stamp).
   */
  timeoutMs?: number;
}

export interface UploadToSwarmInput extends SwarmEndpointOpts {
  bytes: Uint8Array;
  /**
   * The file's name in the manifest (default "file"): non-empty, well-formed text with no control character or "/".
   * Part of what the reference commits to: the same bytes under another name are another reference, while their
   * sha256 (the record's identity) stays the same.
   */
  name?: string;
  /** Sent as Content-Type and kept in the manifest (default "application/octet-stream"). */
  contentType?: string;
  /**
   * The postage batch to stamp with (64 hex). Most Bees refuse an upload without one (REFUSED); omitted, none is sent.
   */
  postageBatchId?: string;
}

/**
 * What an upload did: UPLOADED, REFUSED (a 4xx), UNAVAILABLE (no answer, a timeout, a 5xx or 429) or BAD_ANSWER.
 * UPLOADED's `locator` is what a record publishes (`bzz://<reference>/`, the manifest's index document being the file),
 * and its `length` and `sha256` are the record's claim, computed here from the bytes. REFUSED (for example no usable
 * postage batch) will not change by trying again unchanged; UNAVAILABLE may. BAD_ANSWER: anything but one 64-hex root
 * (an encrypted reference is refused here, unrepeated).
 */
export type UploadToSwarmResult =
  | {
      kind: "efs.swarmUpload";
      status: "UPLOADED";
      /** The manifest root, 64 lowercase hex. */
      reference: string;
      locator: string;
      length: bigint;
      sha256: Hex;
    }
  | { kind: "efs.swarmUpload"; status: "REFUSED"; httpStatus: number; reason: Reason }
  | { kind: "efs.swarmUpload"; status: "UNAVAILABLE"; httpStatus?: number; reason: Reason }
  | { kind: "efs.swarmUpload"; status: "BAD_ANSWER"; reason: Reason };

/**
 * A postage batch as the app's Bee sees it: KNOWN or UNKNOWN. KNOWN: whether Bee will stamp with it now, and its
 * estimate of the seconds left at today's price (a hint, never a promise). UNKNOWN: the Bee does not know it (`retry`
 * "never"), or could not be asked (transient).
 */
export type SwarmStampResult =
  | { kind: "efs.swarmStamp"; status: "KNOWN"; usable: boolean; ttlSeconds: number }
  | { kind: "efs.swarmStamp"; status: "UNKNOWN"; reason: Reason };

const HEX64 = /^[0-9a-fA-F]{64}$/;
const HEX128 = /^[0-9a-fA-F]{128}$/;

function endpointOf(o: SwarmEndpointOpts): string {
  const n = normalizeGateway(o.endpoint, o.allowInsecureHttp === true, "allowInsecureHttp");
  if (typeof n !== "string") throw new EfsFault("MISUSE", `the Swarm endpoint ${n.refused}`);
  return n;
}

function fetchOf(o: SwarmEndpointOpts): SwarmFetch {
  const f = o.fetch ?? (globalThis as { fetch?: SwarmFetch }).fetch;
  if (!f) throw new EfsFault("MISUSE", "no fetch: pass `fetch`");
  return f;
}

/** A Bee error body's message, bounded and printable (it comes from the app's own Bee). */
const beeMessage = (text: string): string => {
  let m = text;
  try {
    const j = JSON.parse(text) as { message?: unknown };
    if (typeof j.message === "string") m = j.message;
  } catch {}
  return m.replace(/[^\x20-\x7e]/g, "?").slice(0, 200);
};

interface ControllerLike {
  signal: AbortSignalLike;
  abort(reason?: unknown): void;
}

/**
 * Run `request` with one deadline: on timeout or the caller's abort, the request is aborted (it never keeps going in
 * the background) and the result is rejected.
 */
async function withDeadline<T>(
  ms: number,
  caller: AbortSignalLike | undefined,
  request: (signal: AbortSignalLike | undefined) => Promise<T>,
): Promise<T> {
  const Ctl = (globalThis as { AbortController?: new () => ControllerLike }).AbortController;
  const ctl = Ctl ? new Ctl() : undefined;
  const forward = (): void => ctl?.abort(caller?.reason);
  caller?.addEventListener("abort", forward, { once: true });
  let timer: unknown;
  try {
    return await Promise.race([
      request(ctl?.signal ?? caller),
      new Promise<never>((_, reject) => {
        timer = setTimer(() => {
          ctl?.abort(new Error("timeout"));
          reject(new Error(`no answer in ${ms} ms`));
        }, ms);
      }),
    ]);
  } finally {
    clearTimer(timer);
    caller?.removeEventListener("abort", forward);
  }
}

/**
 * Upload bytes to the app's own Bee as one file: `POST <endpoint>/bzz?name=<name>` with the bytes, their
 * Content-Type and, only when given, `swarm-postage-batch-id`. No cookies, no redirects, no tokens, and never
 * `swarm-encrypt` (an encrypted reference carries its key, so it could never be published). The UPLOADED result's
 * `{ length, sha256, locator }` is the external content to plan (planCreateFile reads it back first: list the same
 * Bee in `gateways.swarm`). Bad input throws MISUSE; the network never throws (ABORTED only for the caller's abort).
 */
export async function uploadToSwarm(input: UploadToSwarmInput): Promise<UploadToSwarmResult> {
  const endpoint = endpointOf(input);
  const fetchImpl = fetchOf(input);
  if (!(input.bytes instanceof Uint8Array))
    throw new EfsFault("MISUSE", "bytes must be a Uint8Array");
  const name = input.name ?? "file";
  const control = [...name].some((c) => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f);
  let query = "";
  try {
    query = encodeURIComponent(name); // throws on a lone surrogate
  } catch {}
  if (name === "" || control || name.includes("/") || query === "")
    throw new EfsFault(
      "MISUSE",
      "name must be non-empty, well-formed text, with no control character or '/'",
    );
  const contentType = input.contentType ?? "application/octet-stream";
  if (!/^[\x20-\x7e]{1,255}$/.test(contentType))
    throw new EfsFault("MISUSE", "contentType must be 1 to 255 printable ASCII bytes");
  if (input.postageBatchId !== undefined && !HEX64.test(input.postageBatchId))
    throw new EfsFault("MISUSE", "postageBatchId must be 64 hex digits");
  throwIfAborted(input.signal);
  const headers: Record<string, string> = { "content-type": contentType };
  if (input.postageBatchId !== undefined)
    headers["swarm-postage-batch-id"] = input.postageBatchId.toLowerCase();
  const base = { kind: "efs.swarmUpload" as const };
  let status: number;
  let text: string;
  try {
    ({ status, text } = await withDeadline(
      input.timeoutMs ?? 120_000,
      input.signal,
      async (signal) => {
        const res = await fetchImpl(`${endpoint}/bzz?name=${query}`, {
          method: "POST",
          headers,
          body: input.bytes,
          redirect: "error",
          credentials: "omit",
          ...(signal ? { signal } : {}),
        });
        return { status: res.status, text: await res.text() };
      },
    ));
  } catch (e) {
    if (input.signal?.aborted)
      throw new EfsFault("ABORTED", "aborted by the caller", { cause: input.signal.reason });
    return {
      ...base,
      status: "UNAVAILABLE",
      reason: reason(
        "GATEWAY_UNAVAILABLE",
        "transient",
        `the Bee did not answer: ${e instanceof Error ? e.message : "fetch failed"}`,
      ),
    };
  }
  if (status < 200 || status > 299) {
    const why = `the Bee refused the upload: HTTP ${status}: ${beeMessage(text)}`;
    return status >= 500 || status === 429
      ? {
          ...base,
          status: "UNAVAILABLE",
          httpStatus: status,
          reason: reason("GATEWAY_UNAVAILABLE", "transient", why),
        }
      : {
          ...base,
          status: "REFUSED",
          httpStatus: status,
          reason: reason("GATEWAY_UNAVAILABLE", "never", why),
        };
  }
  let ref: unknown;
  try {
    ref = (JSON.parse(text) as { reference?: unknown }).reference;
  } catch {
    ref = undefined;
  }
  if (typeof ref === "string" && HEX128.test(ref))
    // Never repeated: the second half is a decryption key.
    return {
      ...base,
      status: "BAD_ANSWER",
      reason: reason(
        "UNSUPPORTED_PROFILE",
        "never",
        "the Bee answered an encrypted reference, which can never be published: upload without encryption",
      ),
    };
  if (typeof ref !== "string" || !HEX64.test(ref))
    return {
      ...base,
      status: "BAD_ANSWER",
      reason: reason(
        "UNSUPPORTED_PROFILE",
        "never",
        "the Bee's answer carried no 64-hex reference",
      ),
    };
  const reference = ref.toLowerCase();
  return {
    ...base,
    status: "UPLOADED",
    reference,
    locator: `bzz://${reference}/`,
    length: BigInt(input.bytes.length),
    sha256: sha256(input.bytes) as Hex,
  };
}

/**
 * Ask the app's Bee about a postage batch: `GET <endpoint>/stamps/<batchId>`. A hint about rent, never a retention
 * promise: a batch runs out, its price moves, and an expired batch cannot be topped up. A public gateway answers
 * UNKNOWN. Bad input throws MISUSE; the network never throws (ABORTED only for the caller's abort).
 */
export async function swarmStamp(
  input: SwarmEndpointOpts & { batchId: string },
): Promise<SwarmStampResult> {
  const endpoint = endpointOf(input);
  const fetchImpl = fetchOf(input);
  if (!HEX64.test(input.batchId)) throw new EfsFault("MISUSE", "batchId must be 64 hex digits");
  const unknown = (why: string, retry: Reason["retry"] = "transient"): SwarmStampResult => ({
    kind: "efs.swarmStamp",
    status: "UNKNOWN",
    reason: reason("GATEWAY_UNAVAILABLE", retry, why),
  });
  throwIfAborted(input.signal);
  try {
    const { status, text } = await withDeadline(
      input.timeoutMs ?? 10_000,
      input.signal,
      async (signal) => {
        const res = await fetchImpl(`${endpoint}/stamps/${input.batchId.toLowerCase()}`, {
          method: "GET",
          headers: {},
          redirect: "error",
          credentials: "omit",
          ...(signal ? { signal } : {}),
        });
        return { status: res.status, text: await res.text() };
      },
    );
    if (status === 404) return unknown("the Bee does not know this batch", "never");
    if (status < 200 || status > 299)
      return unknown(`the Bee answered HTTP ${status}: ${beeMessage(text)}`);
    const j = JSON.parse(text) as { usable?: unknown; batchTTL?: unknown };
    if (
      typeof j.usable !== "boolean" ||
      typeof j.batchTTL !== "number" ||
      !Number.isFinite(j.batchTTL)
    )
      return unknown("the Bee's answer carried no usable flag and batchTTL", "never");
    return {
      kind: "efs.swarmStamp",
      status: "KNOWN",
      usable: j.usable,
      ttlSeconds: Math.max(0, Math.floor(j.batchTTL)),
    };
  } catch (e) {
    if (input.signal?.aborted)
      throw new EfsFault("ABORTED", "aborted by the caller", { cause: input.signal.reason });
    return unknown(e instanceof Error ? e.message : "fetch failed");
  }
}
