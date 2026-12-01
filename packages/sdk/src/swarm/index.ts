// SPDX-License-Identifier: MIT
/**
 * `@efs/sdk/swarm`: putting bytes on Swarm through a Bee the app names, and asking it how long a postage batch has
 * left. Never called by the SDK itself, never a default, and the endpoint is always the caller's: the SDK names no Bee
 * and no public upload service. A future Swarm settlement changes this module, never how bzz:// is read.
 *
 * `uploadToSwarm` sends `POST <endpoint>/bzz?name=<name>` with the bytes, their Content-Type and, only when given,
 * `swarm-postage-batch-id`. No cookies, no redirects, no tokens, and never `swarm-encrypt` (an encrypted reference
 * carries its key, so it could never be published). It returns the root as the locator a record publishes
 * (`bzz://<ref>/`) with the bytes' length and sha256 computed here, ready for
 * `{ kind: "external", length, sha256, locator }`. Planning that content reads it back first (ExternalContent.verify).
 *
 * `swarmStamp` asks `GET <endpoint>/stamps/<batchId>` for a batch's time to live. It is a hint, not a promise: a batch
 * runs out, its price changes, and an expired batch cannot be topped up. A public gateway answers UNKNOWN.
 *
 * The endpoint follows the gateway rule (GatewayConfig): https to any host, plain http only to a private or loopback
 * host (a local Bee, `http://localhost:1633`) unless `allowInsecureHttp`; no credentials, query or fragment.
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

/** The fetch this module needs: FetchLike, with a binary body. The platform's fetch fits. */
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

interface EndpointOpts {
  /** The Bee to use: an http(s) origin, optionally with a path prefix (see the module comment). */
  endpoint: string;
  /** Allow plain http to a public host (default false; a private or loopback host never needs it). */
  allowInsecureHttp?: boolean;
  signal?: AbortSignalLike;
  /** Default: the platform's fetch. */
  fetch?: SwarmFetch;
  /** Milliseconds for the whole request (default 120 000 for an upload, 10 000 for a stamp). */
  timeoutMs?: number;
}

export interface UploadToSwarmInput extends EndpointOpts {
  bytes: Uint8Array;
  /**
   * The file's name in the manifest (default "file"). Part of what the reference commits to: the same bytes under
   * another name are another reference, while their sha256 (the record's identity) stays the same.
   */
  name?: string;
  /** Sent as Content-Type and kept in the manifest (default "application/octet-stream"). */
  contentType?: string;
  /** The postage batch to stamp with (64 hex). Omitted: none is sent (a Bee may use its default, or refuse). */
  postageBatchId?: string;
}

export type UploadToSwarmResult =
  | {
      ok: true;
      /** The manifest root, 64 lowercase hex. */
      reference: string;
      /** What a record publishes: `bzz://<reference>/` (the root's index document is the file). */
      locator: string;
      /** The record's claim, computed here from `bytes`. */
      length: bigint;
      sha256: Hex;
    }
  | { ok: false; reason: Reason };

export type SwarmStampResult =
  | {
      kind: "efs.swarmStamp";
      status: "KNOWN";
      /** Whether Bee will stamp with it now. */
      usable: boolean;
      /** Bee's estimate of the seconds left at today's price (batchTTL). */
      ttlSeconds: number;
    }
  | { kind: "efs.swarmStamp"; status: "UNKNOWN"; reason: Reason };

const HEX64 = /^[0-9a-fA-F]{64}$/;
const HEX128 = /^[0-9a-fA-F]{128}$/;

function endpointOf(o: EndpointOpts): string {
  const n = normalizeGateway(o.endpoint, o.allowInsecureHttp === true);
  if (typeof n !== "string") throw new EfsFault("MISUSE", `the Swarm endpoint ${n.refused}`);
  return n;
}

function fetchOf(o: EndpointOpts): SwarmFetch {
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

async function timed<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: unknown;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => {
        timer = setTimer(() => reject(new Error(`no answer in ${ms} ms`)), ms);
      }),
    ]);
  } finally {
    clearTimer(timer);
  }
}

/** Upload bytes to the app's Bee as one file (see the module comment). Never throws for the network: `{ ok: false }`. */
export async function uploadToSwarm(input: UploadToSwarmInput): Promise<UploadToSwarmResult> {
  const endpoint = endpointOf(input);
  const fetchImpl = fetchOf(input);
  if (!(input.bytes instanceof Uint8Array))
    throw new EfsFault("MISUSE", "bytes must be a Uint8Array");
  const name = input.name ?? "file";
  const control = [...name].some((c) => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f);
  if (name === "" || control || name.includes("/"))
    throw new EfsFault("MISUSE", "name must be non-empty, with no control character or '/'");
  const contentType = input.contentType ?? "application/octet-stream";
  if (!/^[\x20-\x7e]{1,255}$/.test(contentType))
    throw new EfsFault("MISUSE", "contentType must be 1 to 255 printable ASCII bytes");
  if (input.postageBatchId !== undefined && !HEX64.test(input.postageBatchId))
    throw new EfsFault("MISUSE", "postageBatchId must be 64 hex digits");
  throwIfAborted(input.signal);
  const headers: Record<string, string> = { "content-type": contentType };
  if (input.postageBatchId !== undefined)
    headers["swarm-postage-batch-id"] = input.postageBatchId.toLowerCase();
  let status: number;
  let text: string;
  try {
    const res = await timed(
      fetchImpl(`${endpoint}/bzz?name=${encodeURIComponent(name)}`, {
        method: "POST",
        headers,
        body: input.bytes,
        redirect: "error",
        credentials: "omit",
        ...(input.signal ? { signal: input.signal } : {}),
      }),
      input.timeoutMs ?? 120_000,
    );
    status = res.status;
    text = await timed(res.text(), input.timeoutMs ?? 120_000);
    if (!res.ok)
      return {
        ok: false,
        reason: reason(
          "GATEWAY_UNAVAILABLE",
          status >= 500 || status === 429 ? "transient" : "never",
          `the Bee refused the upload: HTTP ${status}: ${beeMessage(text)}`,
        ),
      };
  } catch (e) {
    if (input.signal?.aborted)
      throw new EfsFault("ABORTED", "aborted by the caller", { cause: input.signal.reason });
    return {
      ok: false,
      reason: reason(
        "GATEWAY_UNAVAILABLE",
        "transient",
        `the Bee did not answer: ${e instanceof Error ? e.message : "fetch failed"}`,
      ),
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
      ok: false,
      reason: reason(
        "UNSUPPORTED_PROFILE",
        "never",
        "the Bee answered an encrypted reference, which can never be published: upload without encryption",
      ),
    };
  if (typeof ref !== "string" || !HEX64.test(ref))
    return {
      ok: false,
      reason: reason("RPC_ERROR", "never", "the Bee's answer carried no 64-hex reference"),
    };
  const reference = ref.toLowerCase();
  return {
    ok: true,
    reference,
    locator: `bzz://${reference}/`,
    length: BigInt(input.bytes.length),
    sha256: sha256(input.bytes) as Hex,
  };
}

/** A postage batch's usability and time to live, from the app's Bee (see the module comment). */
export async function swarmStamp(
  input: EndpointOpts & { batchId: string },
): Promise<SwarmStampResult> {
  const endpoint = endpointOf(input);
  const fetchImpl = fetchOf(input);
  if (!HEX64.test(input.batchId)) throw new EfsFault("MISUSE", "batchId must be 64 hex digits");
  const unknown = (why: string): SwarmStampResult => ({
    kind: "efs.swarmStamp",
    status: "UNKNOWN",
    reason: reason("GATEWAY_UNAVAILABLE", "transient", why),
  });
  throwIfAborted(input.signal);
  try {
    const ms = input.timeoutMs ?? 10_000;
    const res = await timed(
      fetchImpl(`${endpoint}/stamps/${input.batchId.toLowerCase()}`, {
        method: "GET",
        headers: {},
        redirect: "error",
        credentials: "omit",
        ...(input.signal ? { signal: input.signal } : {}),
      }),
      ms,
    );
    const text = await timed(res.text(), ms);
    if (!res.ok) return unknown(`the Bee answered HTTP ${res.status}: ${beeMessage(text)}`);
    const j = JSON.parse(text) as { usable?: unknown; batchTTL?: unknown };
    if (
      typeof j.usable !== "boolean" ||
      typeof j.batchTTL !== "number" ||
      !Number.isFinite(j.batchTTL)
    )
      return unknown("the Bee's answer carried no usable flag and batchTTL");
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
