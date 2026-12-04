// SPDX-License-Identifier: MIT
// External locations, writer side.
//   - checkRetrieval: does this one location serve these bytes now? The location is read the way a reader would
//     read it (the client's gateway policy and gateways, the canonical spelling a writer publishes), with no cache and
//     no other locations, and the body is hashed as it streams, so a large file is checked without holding it.
//   - Planning an external file reads its location first (ExternalContent.verify, default true): a record nobody can
//     read now is refused as LOCATION_UNVERIFIED with this check, never planned silently.
//   - planAddLocation: publish another location for bytes already described on EFS (anyone may; readers find it
//     through the digest list, siblings.ts). One files-external/1 record, no bind.
import { sha256 as sha256Hasher } from "@noble/hashes/sha2";
import type { SequencePartInput } from "../actions/sequence.js";
import { atomicApprovals, batchGasOf, splitPublications } from "../actions/split.js";
import type { EffectView } from "../actions/types.js";
import type { FetchLike } from "../chain/rpc.js";
import type { Efs } from "../client.js";
import { canonicalLocator, planLocator } from "../content/locator.js";
import {
  type AbortSignalLike,
  type CallOpts,
  EfsFault,
  type Reason,
  reason,
  throwIfAborted,
} from "../core/errors.js";
import { type Hex, lower, type PrincipalId, type RecordId } from "../core/hex.js";
import { clearTimer, setTimer } from "../core/platform.js";
import {
  Blocked,
  fetchExternal,
  gatewayPolicyOf,
  getChecked,
  type LocationAttempt,
  type OpenedFile,
  originLabel,
} from "./bytes.js";
import {
  askedMediaType,
  buildContent,
  checkContent,
  checkedGasSetup,
  type ExternalContent,
  type FilesTypes,
  type GasOpts,
  publish,
} from "./plan.js";

export interface RetrievalInput {
  locator: string;
  length: bigint;
  sha256: Hex;
}

export interface RetrievalOpts extends CallOpts {
  /** Exact origins to allow for this check only (see BytesOpts.allowOrigins). */
  allowOrigins?: readonly string[];
}

/**
 * Whether one location serves a file's bytes now (checkRetrieval). Statuses:
 * - VERIFIED: a gateway (or the location itself) served exactly `length` bytes with this sha256.
 * - MISMATCH: every answer that came was other bytes (DIGEST_MISMATCH).
 * - UNAVAILABLE: nothing answered with the bytes (GATEWAY_UNAVAILABLE, transient: try again later).
 * - POLICY_BLOCKED: this client may not read it (no gateway named, https off, ...): `reason.detail` names the option.
 * - UNSUPPORTED_LOCATOR: no reader of this SDK fetches its scheme.
 * - MUTABLE: it answered through a Swarm feed, which its owner can point at other bytes later: never published. Best
 *   effort: seen only when the Bee sends `Swarm-Feed-Index` and (in a browser) exposes it to the page through CORS. A
 *   feed that goes unseen reads as content and is checked against the sha256 like any other, so a feed moved later
 *   reads as other bytes, never as this file.
 */
export interface RetrievalCheck {
  kind: "efs.retrievalCheck";
  status:
    | "VERIFIED"
    | "MISMATCH"
    | "UNAVAILABLE"
    | "POLICY_BLOCKED"
    | "UNSUPPORTED_LOCATOR"
    | "MUTABLE";
  /** The location as a writer publishes it (canonicalLocator), which is what was read. */
  locator: string;
  reason?: Reason;
  attempts: readonly LocationAttempt[];
  /** Origins `allowOrigins` could unblock (see ByteRangeResult.blockedOrigins). */
  blockedOrigins?: readonly string[];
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

/**
 * Read `input.locator` as a reader would and check it serves `length` bytes with this `sha256`. Every gateway of the
 * location is tried in order (a wrong answer moves on to the next). No cache, no other location. The body is hashed
 * as it arrives, never held: `gateways.timeoutMs` bounds the wait for the headers and each gap between chunks, and a
 * body longer than `length` stops at once. An input planning would refuse (a malformed locator, an encrypted Swarm
 * reference) throws MISUSE, as in the planners.
 */
export async function checkRetrieval(
  efs: Efs,
  input: RetrievalInput,
  o: RetrievalOpts = {},
): Promise<RetrievalCheck> {
  checkContent({ kind: "external", ...input });
  const locator = canonicalLocator(input.locator) as string; // checkContent refused every null
  const sha = lower(input.sha256) as Hex;
  const base = { kind: "efs.retrievalCheck" as const, locator };
  const policy = gatewayPolicyOf(efs, o.allowOrigins);
  const plan = planLocator(locator, policy);
  const attempts: LocationAttempt[] = [];
  if (!plan.ok) {
    if (plan.why === "POLICY_BLOCKED") {
      const blocked = new Blocked();
      blocked.note(plan);
      attempts.push({ location: plan.origin ?? plan.scheme, outcome: "FAILED", detail: plan.why });
      return {
        ...base,
        status: "POLICY_BLOCKED",
        reason: blocked.reason(),
        attempts,
        ...(blocked.origins.length ? { blockedOrigins: blocked.origins } : {}),
      };
    }
    return {
      ...base,
      status: "UNSUPPORTED_LOCATOR",
      reason: reason("UNSUPPORTED_PROFILE", "never", plan.detail ?? plan.why),
      attempts,
    };
  }
  if (!("urls" in plan)) {
    // data: and web3:// are read whole through the client (bounded by the claimed length), as a reader would.
    const file: OpenedFile = {
      file: `0x${"0".repeat(64)}` as OpenedFile["file"],
      revision: `0x${"0".repeat(64)}` as RecordId,
      author: null,
      size: input.length,
      sha256: sha,
      layout: "external",
      locations: [{ scheme: plan.scheme, uri: locator }],
    };
    const got = await fetchExternal(
      efs,
      file,
      { ...o, maxBytes: input.length },
      { cache: false, siblings: false },
    );
    const status =
      got.grade === "VERIFIED" ||
      got.grade === "MISMATCH" ||
      got.grade === "POLICY_BLOCKED" ||
      got.grade === "UNSUPPORTED_LOCATOR"
        ? got.grade
        : "UNAVAILABLE";
    return {
      ...base,
      status,
      ...(got.reason ? { reason: got.reason } : {}),
      attempts: got.attempts,
      ...(got.blockedOrigins?.length ? { blockedOrigins: got.blockedOrigins } : {}),
    };
  }

  const fetchImpl = efs._internal.fetch ?? (globalThis as { fetch?: FetchLike }).fetch;
  const timeoutMs = efs.gateways.timeoutMs ?? 10_000;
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
  const Ctl = (globalThis as { AbortController?: new () => ControllerLike }).AbortController;
  for (const url of plan.urls) {
    throwIfAborted(o.signal);
    const origin = originLabel(url, plan.scheme);
    if (!fetchImpl) {
      attempts.push({ location: origin, outcome: "FAILED", detail: "no fetch implementation" });
      continue;
    }
    let reader: BodyReader | undefined;
    // One controller per attempt, aborted on a timeout or by the caller: a timed-out request never keeps going.
    const ctl = Ctl ? new Ctl() : undefined;
    const forward = (): void => ctl?.abort(o.signal?.reason);
    o.signal?.addEventListener("abort", forward, { once: true });
    try {
      let timer: unknown;
      const headers = new Promise<never>((_, reject) => {
        timer = setTimer(() => {
          ctl?.abort(new Error("timeout"));
          reject(new Error("timeout"));
        }, timeoutMs);
      });
      const res = await getChecked(
        fetchImpl,
        url,
        plan.scheme,
        policy,
        ctl?.signal ?? o.signal,
        headers,
        plan.originGrant === true,
      ).finally(() => clearTimer(timer));
      reader = (res.body as { getReader?: () => BodyReader } | undefined)?.getReader?.();
      if (!res.ok) {
        attempts.push({ location: origin, outcome: "FAILED", detail: `HTTP ${res.status}` });
        continue;
      }
      // A feed's reference looks exactly like a root; Bee marks what it serves through one (contracts LARGE-FILES).
      // A feed is a property of the reference, not of one gateway: one that says so settles it, whatever another
      // serves. (In a browser the Bee must expose the header to the page, or it can't be seen.)
      if (res.headers.get("swarm-feed-index") !== null) {
        attempts.push({
          location: origin,
          outcome: "FAILED",
          detail: "served through a Swarm feed, which can serve other bytes later",
        });
        return {
          ...base,
          status: "MUTABLE",
          reason: reason(
            "POLICY_BLOCKED",
            "never",
            "the location answered through a Swarm feed: publish the root reference of the bytes instead",
          ),
          attempts,
        };
      }
      // No check of a declared Content-Length: under Content-Encoding it is the compressed size, and fetch hands back
      // the decoded body. The count below stops one byte past the claim.
      const hasher = sha256Hasher.create();
      let total = 0n;
      let longer = false;
      const take = (part: Uint8Array): void => {
        total += BigInt(part.length);
        if (total > input.length) longer = true;
        else hasher.update(part);
      };
      if (reader) {
        for (;;) {
          throwIfAborted(o.signal);
          const { done, value } = await timed(reader.read());
          if (done) break;
          if (value?.length) take(value);
          if (longer) break;
        }
      } else {
        take(new Uint8Array(await timed(res.arrayBuffer())));
      }
      if (longer || total !== input.length || toHex(hasher.digest()) !== sha) {
        attempts.push({
          location: origin,
          outcome: "MISMATCH",
          ...(longer ? { detail: "longer than the file" } : {}),
        });
        continue;
      }
      attempts.push({ location: origin, outcome: "VERIFIED" });
      return { ...base, status: "VERIFIED", attempts };
    } catch (e) {
      if (o.signal?.aborted)
        throw new EfsFault("ABORTED", "aborted by the caller", { cause: o.signal.reason });
      attempts.push({
        location: origin,
        outcome: "FAILED",
        detail: e instanceof Error ? e.message : "fetch failed",
      });
    } finally {
      await reader?.cancel().catch(() => {});
      o.signal?.removeEventListener("abort", forward);
    }
  }
  const anyMismatch = attempts.some((a) => a.outcome === "MISMATCH");
  return {
    ...base,
    status: anyMismatch ? "MISMATCH" : "UNAVAILABLE",
    reason: reason(anyMismatch ? "DIGEST_MISMATCH" : "GATEWAY_UNAVAILABLE", "transient"),
    attempts,
  };
}

/**
 * @internal The planners' verify step (PM decision D1): external content is read before a record names it unless the
 * caller passes `verify: false`. Null when planning may go on; otherwise the check that refused it.
 */
export async function unverifiedLocation(
  efs: Efs,
  content: Uint8Array | ExternalContent,
  o: RetrievalOpts,
): Promise<RetrievalCheck | null> {
  if (content instanceof Uint8Array || content.verify === false) return null;
  const check = await checkRetrieval(efs, content, {
    ...(o.signal ? { signal: o.signal } : {}),
    ...(o.allowOrigins ? { allowOrigins: o.allowOrigins } : {}),
  });
  return check.status === "VERIFIED" ? null : check;
}

// ---- another location for the same bytes

/** A locator's network, for an effect's words. */
const carrierName = (locator: string): string => {
  const scheme = locator.slice(0, Math.max(0, locator.indexOf(":"))).toLowerCase();
  return (
    (
      {
        bzz: "Swarm",
        ipfs: "IPFS",
        ar: "Arweave",
        https: "web",
        http: "web",
        web3: "web3://",
        data: "inline",
      } as Record<string, string>
    )[scheme] ?? scheme
  );
};

export interface AddLocationInput {
  /** The bytes' length and sha256 and where they are. Read first unless `verify: false` (see ExternalContent). */
  content: ExternalContent;
  /** As in planCreateFile; omitted or "" declares none. Part of the record: the same location with another media type is another record. */
  mediaType?: string;
}

export interface AddLocationOpts extends CallOpts, GasOpts {
  /** Exact origins the location may be read from for the verify step (see BytesOpts.allowOrigins). */
  allowOrigins?: readonly string[];
  /** Each part's deadline, in seconds from the block it is planned at (default 15 minutes). */
  deadlineSeconds?: number;
}

export interface AddLocationReview {
  kind: "efs.addLocationReview";
  /** The files-external/1 record this publishes: the location's permanent id. */
  descriptor: RecordId;
  /** The location as published (canonicalLocator). */
  locator: string;
  size: bigint;
  sha256: Hex;
  mediaType: string;
  /** Who publishes it: readers try a location by the file's author, then their Lens, before anyone else's. */
  author: PrincipalId;
  parts: number;
  prompts: { sequential: number; atomicBatch: number };
  gas: { perPart: readonly number[]; schedule: string };
  records: number;
}

export type AddLocationPlanResult =
  | {
      kind: "efs.addLocationPlan";
      status: "PLANNED";
      parts: SequencePartInput[];
      review: AddLocationReview;
    }
  /** The location did not read as these bytes now (see RetrievalCheck); pass `verify: false` to publish it anyway. */
  | { kind: "efs.addLocationPlan"; status: "LOCATION_UNVERIFIED"; check: RetrievalCheck }
  | { kind: "efs.addLocationPlan"; status: "TOO_LARGE"; reason: Reason }
  /** The chain could not be read for the fee schedule: nothing was decided. */
  | { kind: "efs.addLocationPlan"; status: "UNKNOWN"; reason: Reason };

/**
 * Plan publishing another location for bytes, for writer.runSequence: one files-external/1 record (and the empty
 * chunk every external descriptor references), no bind, no name. Any file whose revision has this length and sha256
 * can then be read from it when the revision's own location fails. A reader whose Lens leaves you out (and who is
 * not reading your own file) follows only an ipfs://, ar:// or bzz:// location of yours, through its own gateways.
 * Publishing the same location again adds nothing new.
 */
export async function planAddLocation(
  efs: Efs,
  writer: { readonly principal: PrincipalId },
  input: AddLocationInput,
  o: AddLocationOpts = {},
): Promise<AddLocationPlanResult> {
  const d = efs.deployment;
  const t = d.typeIds as Record<string, Hex | undefined>;
  const types = {
    content: t["files-content/1"],
    bytes: t["files-bytes/1"],
    span: t["files-span/1"],
    external: t["files-external/1"],
  };
  for (const [k, v] of Object.entries(types))
    if (!v) throw new EfsFault("MISUSE", `this deployment has no files ${k} Type`);
  if (input.content instanceof Uint8Array || input.content?.kind !== "external")
    throw new EfsFault(
      "MISUSE",
      'planAddLocation takes external content: { kind: "external", ... }',
    );
  const mediaType = askedMediaType(input.mediaType) ?? "";
  checkContent(input.content);
  const me = lower(writer.principal) as PrincipalId;
  const built = buildContent(
    types as FilesTypes,
    input.content,
    mediaType,
    d.limits.maxBodyBytes,
    0,
  );
  if (!built.ok) return { kind: "efs.addLocationPlan", status: "TOO_LARGE", reason: built.reason };
  const descriptor = built.descriptor as NonNullable<typeof built.descriptor>;
  const unverified = await unverifiedLocation(efs, input.content, o);
  if (unverified)
    return { kind: "efs.addLocationPlan", status: "LOCATION_UNVERIFIED", check: unverified };
  const g = await checkedGasSetup(efs, o);
  if (!g.ok) return { kind: "efs.addLocationPlan", status: "UNKNOWN", reason: g.reason };
  const gas = g.gas;
  // The empty chunk every external descriptor references, then the descriptor itself.
  const split = splitPublications(
    [...built.records, publish(descriptor.typeId, descriptor.body, descriptor.shape)],
    {
      model: gas.model,
      limits: d.limits,
      txGasCap: gas.txGasCap,
      headroom: gas.headroom,
      ...(gas.blockGasLimit !== undefined ? { blockGasLimit: gas.blockGasLimit } : {}),
      typeNames: gas.typeNames,
      firstWrite: true,
    },
  );
  if (!split.ok) return { kind: "efs.addLocationPlan", status: "TOO_LARGE", reason: split.reason };
  const review: AddLocationReview = {
    kind: "efs.addLocationReview",
    descriptor: lower(descriptor.id) as RecordId,
    locator: canonicalLocator(input.content.locator) as string,
    size: built.size,
    sha256: built.sha256,
    mediaType,
    author: me,
    parts: split.parts.length,
    prompts: {
      sequential: split.parts.length,
      atomicBatch: atomicApprovals(
        d,
        split.parts.map((p) => ({
          actions: p.actions.map((a) => a.action),
          bodies: p.actions.map((a) => a.body),
          ...batchGasOf(p),
        })),
        gas,
      ),
    },
    gas: { perPart: split.parts.map((p) => p.gas), schedule: gas.model.schedule },
    records: built.records.length + 1,
  };
  // What the person signs: this record, at this locator, for these bytes (SequenceEffect "files.addLocation").
  const effect = (i: number, n: number): EffectView => ({
    code: "files.addLocation",
    args: {
      descriptor: review.descriptor,
      locator: review.locator,
      sha256: review.sha256,
      size: review.size.toString(),
      ...(review.mediaType ? { mediaType: review.mediaType } : {}),
      part: String(i + 1),
      parts: String(n),
      stage: "finish",
    },
    text: `Add a ${carrierName(review.locator)} location for ${review.size} bytes: ${review.locator}`,
  });
  const n = split.parts.length;
  const parts = split.parts.map(
    (p, i): SequencePartInput => ({
      actions: p.actions.map((a) => a.action),
      bodies: p.actions.map((a) => a.body),
      effects: [effect(i, n)],
      ...(o.deadlineSeconds !== undefined ? { deadlineSeconds: o.deadlineSeconds } : {}),
      ...batchGasOf(p),
    }),
  );
  return { kind: "efs.addLocationPlan", status: "PLANNED", parts, review };
}
