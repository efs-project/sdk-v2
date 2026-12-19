// SPDX-License-Identifier: MIT
// External locations, writer side.
//   - checkRetrieval: does this one location serve these bytes now? The location is read the way a reader would
//     read it (the client's gateway policy and gateways, the canonical spelling a writer publishes), with no cache and
//     no other locations, and the body is hashed as it streams, so a large file is checked without holding it.
//   - Planning an external file reads its location first (ExternalContent.verify, default true): a record nobody can
//     read now is refused as LOCATION_UNVERIFIED with this check, never planned silently.
//   - planAddLocation: publish another location for bytes already described on EFS (anyone may; readers find it
//     through the digest list, siblings.ts). One files-external/1 record, no bind. Adding one you withdrew is planned,
//     with a notice: the new publication can't be withdrawn.
//   - planWithdrawLocation: withdraw a location you published first (one WITHDRAW of that admission). The record
//     stays; otherLocations lists it last, `withdrawn`, unless other publications of it keep it live.

import { sha256 as sha256Hasher } from "@noble/hashes/sha2";
import { numberToHex } from "viem";
import type { AdvisoryWriter, DiscardAdvisory } from "../actions/advisory.js";
import type { SequencePartInput } from "../actions/sequence.js";
import { atomicApprovals, batchGasOf, splitPublications } from "../actions/split.js";
import type { EffectView } from "../actions/types.js";
import { callsAt } from "../chain/basis.js";
import { type Basis, onEndpoint, type Session, type Step } from "../chain/pool.js";
import type { FetchLike } from "../chain/rpc.js";
import type { Efs } from "../client.js";
import { decodeExternal, type ExternalDescriptor } from "../content/codec.js";
import { canonicalLocator, planLocator } from "../content/locator.js";
import { recordCall } from "../content/records.js";
import {
  type AbortSignalLike,
  type CallOpts,
  EfsFault,
  misuse,
  type Reason,
  reason,
  throwIfAborted,
} from "../core/errors.js";
import { type Hex, hexToBytes, lower, type PrincipalId, type RecordId } from "../core/hex.js";
import { clearTimer, setTimer } from "../core/platform.js";
import { ledgerReadsAbi } from "../generated/abis.js";
import { ACTION } from "../generated/constants.js";
import { recordId } from "../protocol/keys.js";
import { chainStatus } from "../protocol/status.js";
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
  plain,
  publish,
} from "./plan.js";
import { callOf, decoded, externalLocation, wrongReply } from "./siblings.js";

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
      // a stand-in revision for the fetch only (never returned): no record, so no publisher
      revisionPublisher: `0x${"0".repeat(64)}` as OpenedFile["revisionPublisher"],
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
  /**
   * Present when you published this location first and withdrew that publication (WITHDRAWN_BEFORE): adding it again
   * is a later publication of the record, which planWithdrawLocation can't withdraw. Show `text` before signing.
   */
  notice?: { code: "WITHDRAWN_BEFORE"; text: string };
}

export type AddLocationPlanResult =
  | {
      kind: "efs.addLocationPlan";
      status: "PLANNED";
      parts: SequencePartInput[];
      review: AddLocationReview;
      /** The block the record was read at (the review's notice). */
      basis: Basis;
      /**
       * This journal's discarded-attempt advisory for the writer's account, read last (writer.discardAdvisory): outside
       * the parts, which no advisory changes. Show its line above the save while `active` is not empty, and hand it to
       * runSequence as `reviewedAdvisory`.
       */
      advisory: DiscardAdvisory;
    }
  /** The location did not read as these bytes now (see RetrievalCheck); pass `verify: false` to publish it anyway. */
  | { kind: "efs.addLocationPlan"; status: "LOCATION_UNVERIFIED"; check: RetrievalCheck }
  | { kind: "efs.addLocationPlan"; status: "TOO_LARGE"; reason: Reason }
  /** The chain could not be read (the record, or the fee schedule): nothing was decided. */
  | { kind: "efs.addLocationPlan"; status: "UNKNOWN"; reason: Reason; basis?: Basis };

const WITHDRAWN_BEFORE_TEXT =
  "You withdrew this location before. Adding it again can't be withdrawn later.";

/**
 * Plan publishing another location for bytes, for writer.runSequence: one files-external/1 record (and the empty
 * chunk every external descriptor references), no bind, no name. Any file whose revision has this length and sha256
 * can then be read from it when the revision's own location fails. A reader whose Lens leaves you out (and who is
 * not reading your own file) follows only an ipfs://, ar:// or bzz:// location of yours, through its own gateways.
 * Publishing a location already on chain adds no new location: it is a later publication of the same record (a
 * PUBLISH again; no planner makes a REUSE), which planWithdrawLocation can't withdraw. When it is one you published
 * first and withdrew, the review says so (`notice`, WITHDRAWN_BEFORE), read at one basis; nothing is refused. A lone
 * endpoint that says the record is absent, or its first publication live, leaves the notice out: that can't be caught
 * over eth_call.
 */
export async function planAddLocation(
  efs: Efs,
  writer: { readonly principal: PrincipalId } & AdvisoryWriter,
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
  const id = lower(descriptor.id);
  const pin = await efs.at("latest", o);
  if (pin.status !== "VERIFIED")
    return {
      kind: "efs.addLocationPlan",
      status: "UNKNOWN",
      reason: pin.status === "UNKNOWN" ? pin.reason : reason("NOT_VERIFIED_DEPLOYMENT", "never"),
    };
  const basis = pin.basis;
  // Did you publish this location first and withdraw it? Then adding it again can't be withdrawn: the review says so.
  const before = await onEndpoint(
    efs._internal.pool,
    (s) => readWithdrawnBefore({ efs, s, at: basis.blockHash }, id, me),
    o,
  );
  if (!before.ok)
    return { kind: "efs.addLocationPlan", status: "UNKNOWN", reason: before.reason, basis };
  const g = await checkedGasSetup(efs, o);
  if (!g.ok) return { kind: "efs.addLocationPlan", status: "UNKNOWN", reason: g.reason, basis };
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
    descriptor: id as RecordId,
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
    ...(before.value ? { notice: { code: "WITHDRAWN_BEFORE", text: WITHDRAWN_BEFORE_TEXT } } : {}),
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
  return {
    kind: "efs.addLocationPlan",
    status: "PLANNED",
    parts,
    review,
    basis,
    advisory: await writer.discardAdvisory(),
  };
}

// ---- withdraw a location you published

/** NOT_FIRST_PUBLISHER's detail, as ruled (PM, 2026-12-04), when someone else published the location first. */
const NOT_FIRST_DETAIL =
  "you didn't publish this location first; if you reused it, removing a reuse isn't supported yet";
/** NOT_FIRST_PUBLISHER's detail for a later publication of yours, your first one (admission n) live (PM, 2026-12-04). */
const laterOfYours = (n: bigint): string =>
  `That's a later publication of yours; withdraw your first one (admission ${n}).`;
/** NOT_FIRST_PUBLISHER's detail for a later publication of yours, your first one (admission n) withdrawn already. */
const laterOfYoursFirstWithdrawn = (n: bigint): string =>
  `That's a later publication of yours; your first one (admission ${n}) is already withdrawn, and withdrawing a later one isn't supported yet.`;

/**
 * Which location to withdraw: its files-external/1 record id (`descriptor`, the id planAddLocation's review names), or
 * the admission that published it (`admission`, an ordinal). Exactly one.
 */
export type WithdrawLocationInput =
  | { descriptor: RecordId; admission?: never }
  | { admission: bigint; descriptor?: never };

export interface WithdrawLocationOpts extends CallOpts, GasOpts {
  /** Each part's deadline, in seconds from the block it is planned at (default 15 minutes). */
  deadlineSeconds?: number;
}

export interface WithdrawLocationReview {
  kind: "efs.withdrawLocationReview";
  /** The files-external/1 record: the location's permanent id. */
  descriptor: RecordId;
  /** The admission withdrawn: the record's first, which is yours. */
  admission: bigint;
  /** The locator's scheme. */
  scheme: string;
  /** The location as published; absent when it may never be shown (an encrypted Swarm reference carries its key). */
  locator?: string;
  size: bigint;
  sha256: Hex;
  mediaType: string;
  /** Who withdraws it: the writer, who published it first. */
  author: PrincipalId;
  /**
   * The other publications of this record that stay live after this withdraw (PUBLISH or REUSE, anyone's, a later one
   * of your own included). Above 0, otherLocations still lists the location as live; at 0 it lists it last with
   * `withdrawn: true`, because a whole-file read may still try it. The record's bytes stay on chain either way.
   */
  keptListedBy: number;
  parts: number;
  prompts: { sequential: number; atomicBatch: number };
  gas: { perPart: readonly number[]; schedule: string };
}

/**
 * Why planWithdrawLocation planned nothing, one code per result.
 * - NOT_A_LOCATION: no record has this id, the record is not a files-external/1 record, or the admission does not
 *   exist or is not a PUBLISH or REUSE of one.
 * - NOT_YOURS: the admission was published by someone else (`publisher`): only its publisher can withdraw it.
 * - NOT_FIRST_PUBLISHER: the record's first admission (`admission`) is not yours, or the admission asked for is not the
 *   record's first (a REUSE, or a PUBLISH of it again: a later publication). Its detail is true for you: "you didn't
 *   publish this location first; if you reused it, removing a reuse isn't supported yet" when someone else published
 *   it first; "That's a later publication of yours; withdraw your first one (admission N)." when your first is live;
 *   "That's a later publication of yours; your first one (admission N) is already withdrawn, and withdrawing a later
 *   one isn't supported yet." when it is not. N is `admission`.
 * - ALREADY_WITHDRAWN: your first publication of it (`admission`) was withdrawn already.
 *
 * No planner makes a REUSE: planAddLocation of a location already on chain is another PUBLISH of the same record, a
 * later publication. A REUSE comes only from raw actions (writer.planActions).
 */
export type WithdrawLocationRefusal =
  | "NOT_A_LOCATION"
  | "NOT_YOURS"
  | "NOT_FIRST_PUBLISHER"
  | "ALREADY_WITHDRAWN";

export type WithdrawLocationPlanResult =
  | {
      kind: "efs.withdrawLocationPlan";
      status: "PLANNED";
      parts: SequencePartInput[];
      review: WithdrawLocationReview;
      basis: Basis;
      /**
       * This journal's discarded-attempt advisory for the writer's account, read last (writer.discardAdvisory): outside
       * the parts, which no advisory changes. Show its line above the save while `active` is not empty, and hand it to
       * runSequence as `reviewedAdvisory`.
       */
      advisory: DiscardAdvisory;
    }
  | {
      kind: "efs.withdrawLocationPlan";
      status: "REFUSED";
      code: WithdrawLocationRefusal;
      /** The refusal in words (NOT_FIRST_PUBLISHER's three sentences: see WithdrawLocationRefusal). */
      detail: string;
      /** The record, when one was read. */
      descriptor?: RecordId;
      /** The admission the refusal is about: the one asked for, or (NOT_FIRST_PUBLISHER) the record's first. */
      admission?: bigint;
      /** NOT_YOURS: who published that admission. */
      publisher?: PrincipalId;
      basis: Basis;
    }
  | { kind: "efs.withdrawLocationPlan"; status: "TOO_LARGE"; reason: Reason }
  /** The chain could not be read (or answered something this SDK does not accept): nothing was decided. */
  | { kind: "efs.withdrawLocationPlan"; status: "UNKNOWN"; reason: Reason; basis?: Basis };

const MAX_ORDINAL = 2n ** 64n - 1n;

/** The one target of a withdraw, or MISUSE before any read. */
function withdrawTarget(
  input: WithdrawLocationInput,
): { descriptor: Hex; admission?: undefined } | { admission: bigint; descriptor?: undefined } {
  const { descriptor, admission } = (input ?? {}) as { descriptor?: unknown; admission?: unknown };
  if ((descriptor === undefined) === (admission === undefined))
    throw misuse("planWithdrawLocation takes exactly one of { descriptor } and { admission }");
  if (descriptor !== undefined) {
    if (typeof descriptor !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(descriptor))
      throw misuse("descriptor is a record id: 32 bytes of hex");
    return { descriptor: lower(descriptor as Hex) };
  }
  if (typeof admission !== "bigint" || admission < 1n || admission > MAX_ORDINAL)
    throw misuse("admission is an admission ordinal: a bigint from 1 to 2^64 - 1");
  return { admission };
}

type RowRead = {
  kind: number;
  leaf: number;
  publication: bigint;
  withdrawn: boolean;
  a: Hex;
};
type RecordRead = {
  status: string;
  typeId: Hex;
  firstAdmission: bigint;
  occurrences: bigint;
  body: Uint8Array;
};

// ---- ledger reads at one basis (planWithdrawLocation, and planAddLocation's notice). A reply that contradicts
// another, or the chain's rules, moves the read to the next endpoint (wrongReply).

/** One endpoint at one block: where a plan's reads go. */
type Reads = { efs: Efs; s: Session; at: Hex };

/** admission(ordinal): its status and row. */
async function readRowAt(
  r: Reads,
  ordinal: bigint,
): Promise<Step<{ status: string; row: RowRead }>> {
  const d = r.efs.deployment;
  const [out] = await callsAt(r.s, r.at, [
    callOf(d.readers.ledgerReads, ledgerReadsAbi, "admission", [d.ledger, ordinal]),
  ]);
  const x = decoded<[number, RowRead]>(ledgerReadsAbi, "admission", out);
  if (!x.ok) return x;
  const [st, row] = x.value;
  return {
    ok: true,
    value: {
      status: chainStatus(st),
      row: {
        kind: Number(row.kind),
        leaf: Number(row.leaf),
        publication: BigInt(row.publication),
        withdrawn: row.withdrawn,
        a: lower(row.a),
      },
    },
  };
}

/** record(id): its status, header and body. */
async function readRecordAt(r: Reads, id: Hex): Promise<Step<RecordRead>> {
  const [out] = await callsAt(r.s, r.at, [recordCall(r.efs.deployment, id)]);
  const x = decoded<
    [number, { typeId: Hex; firstAdmission: bigint; occurrences: bigint }, Hex, unknown]
  >(ledgerReadsAbi, "record", out);
  if (!x.ok) return x;
  const [st, h, body] = x.value;
  const bytes = hexToBytes(body);
  const status = chainStatus(st);
  // A PRESENT record's body must hash, with its own Type, to its id: then both are verified.
  if (status === "PRESENT" && recordId(h.typeId, bytes) !== id)
    return wrongReply(`record: a body that does not hash to record ${id}`);
  return {
    ok: true,
    value: {
      status,
      typeId: lower(h.typeId),
      firstAdmission: BigInt(h.firstAdmission),
      occurrences: BigInt(h.occurrences),
      body: bytes,
    },
  };
}

/** A present record's first admission: the PUBLISH that stored it (a REUSE needs the record to exist already). */
async function readFirstRowAt(r: Reads, id: Hex, rec: RecordRead): Promise<Step<RowRead>> {
  if (rec.firstAdmission === 0n)
    return wrongReply("record: a present record with no first admission");
  const got = await readRowAt(r, rec.firstAdmission);
  if (!got.ok) return got;
  const { status, row } = got.value;
  if (status !== "PRESENT" || row.kind !== ACTION.PUBLISH || row.a !== id)
    return wrongReply("admission: a record's first admission that is not the PUBLISH of it");
  return { ok: true, value: row };
}

/**
 * Who published admission `ordinal` (its `row`): its publication's evidence, which must hold the admission at the
 * row's leaf, named back by the ledger's own index of publications by (principal, nonce).
 */
async function readPublisherAt(
  r: Reads,
  ordinal: bigint,
  row: RowRead,
): Promise<Step<PrincipalId>> {
  const d = r.efs.deployment;
  const reads = d.readers.ledgerReads;
  const [evOut] = await callsAt(r.s, r.at, [
    callOf(reads, ledgerReadsAbi, "evidence", [d.ledger, row.publication]),
  ]);
  const ev = decoded<
    [
      number,
      {
        principalId: Hex;
        leafCount: number;
        firstAdmission: bigint;
        nonce: bigint;
        intentDigest: Hex;
      },
    ]
  >(ledgerReadsAbi, "evidence", evOut);
  if (!ev.ok) return ev;
  const [evSt, e] = ev.value;
  const from = BigInt(e.firstAdmission);
  if (
    chainStatus(evSt) !== "PRESENT" ||
    ordinal < from ||
    ordinal >= from + BigInt(e.leafCount) ||
    ordinal - from !== BigInt(row.leaf)
  )
    return wrongReply("evidence: a publication that does not hold this admission");
  const publisher = lower(e.principalId) as PrincipalId;
  const [pubOut] = await callsAt(r.s, r.at, [
    callOf(reads, ledgerReadsAbi, "publicationAt", [d.ledger, publisher, BigInt(e.nonce)]),
  ]);
  const pub = decoded<[number, bigint, Hex]>(ledgerReadsAbi, "publicationAt", pubOut);
  if (!pub.ok) return pub;
  const [pubSt, named, intent] = pub.value;
  if (
    chainStatus(pubSt) !== "PRESENT" ||
    BigInt(named) !== row.publication ||
    lower(intent) !== lower(e.intentDigest)
  )
    return wrongReply("evidence: a publisher the ledger's publication index does not name back");
  return { ok: true, value: publisher };
}

/**
 * Whether `me` published record `id` first and withdrew that publication (planAddLocation's WITHDRAWN_BEFORE notice).
 * A record not on chain is a fresh add: false.
 */
async function readWithdrawnBefore(r: Reads, id: Hex, me: PrincipalId): Promise<Step<boolean>> {
  const got = await readRecordAt(r, id);
  if (!got.ok) return got;
  const rec = got.value;
  if (rec.status === "ABSENT_PROVEN") return { ok: true, value: false };
  if (rec.status !== "PRESENT") return wrongReply(`record() answered ${rec.status}`);
  // Its Type needs no check: the id is the hash of the Type and the body, which readRecordAt verified.
  const first = await readFirstRowAt(r, id, rec);
  if (!first.ok) return first;
  if (!first.value.withdrawn) return { ok: true, value: false };
  const by = await readPublisherAt(r, rec.firstAdmission, first.value);
  if (!by.ok) return by;
  return { ok: true, value: by.value === me };
}
/** What the reads decided: a refusal, or the location and your first publication of it. */
type Decided =
  | {
      refused: Omit<
        Extract<WithdrawLocationPlanResult, { status: "REFUSED" }>,
        "kind" | "status" | "basis"
      >;
    }
  | {
      refused?: undefined;
      descriptor: RecordId;
      admission: bigint;
      location: ExternalDescriptor;
      keptListedBy: number;
    };

/**
 * Plan withdrawing a location you published, for writer.runSequence: one WITHDRAW of your first publication of its
 * files-external/1 record (by its id, or by that admission). Nothing is erased: the record stays on chain, and a
 * location nobody else publishes too is listed last by otherLocations, marked `withdrawn`; one that others publish
 * too stays listed (the review's `keptListedBy`). Only the record's first publisher can withdraw this way: a reuse,
 * or a later publication of the same record (adding a location already on chain), is refused NOT_FIRST_PUBLISHER,
 * with a sentence that is true for you (WithdrawLocationRefusal). Every read is at one basis; who published is
 * checked against the ledger's own publication index, so an endpoint that lies about it, or answers something the
 * chain's rules forbid, is skipped for the next (with none left, UNKNOWN), never a plan or a refusal.
 * A lie that contradicts nothing it also served (a record or admission said to be absent, a row said to be withdrawn)
 * can't be caught over eth_call: it gives a wrong refusal (NOT_A_LOCATION or ALREADY_WITHDRAWN).
 */
export async function planWithdrawLocation(
  efs: Efs,
  writer: { readonly principal: PrincipalId } & AdvisoryWriter,
  input: WithdrawLocationInput,
  o: WithdrawLocationOpts = {},
): Promise<WithdrawLocationPlanResult> {
  const d = efs.deployment;
  const externalType = (d.typeIds as Record<string, Hex | undefined>)["files-external/1"];
  if (!externalType) throw new EfsFault("MISUSE", "this deployment has no files external Type");
  const ask = withdrawTarget(input);
  const me = lower(writer.principal) as PrincipalId;
  const pin = await efs.at("latest", o);
  if (pin.status !== "VERIFIED")
    return {
      kind: "efs.withdrawLocationPlan",
      status: "UNKNOWN",
      reason: pin.status === "UNKNOWN" ? pin.reason : reason("NOT_VERIFIED_DEPLOYMENT", "never"),
    };
  const basis = pin.basis;
  const r = await onEndpoint(
    efs._internal.pool,
    (s) => readWithdrawal({ efs, s, at: basis.blockHash }, ask, me, lower(externalType)),
    o,
  );
  if (!r.ok)
    return { kind: "efs.withdrawLocationPlan", status: "UNKNOWN", reason: r.reason, basis };
  const v = r.value;
  if (v.refused)
    return { kind: "efs.withdrawLocationPlan", status: "REFUSED", ...v.refused, basis };

  const g = await checkedGasSetup(efs, o);
  if (!g.ok)
    return { kind: "efs.withdrawLocationPlan", status: "UNKNOWN", reason: g.reason, basis };
  const gas = g.gas;
  const split = splitPublications(
    [plain({ kind: ACTION.WITHDRAW, target: numberToHex(v.admission, { size: 32 }) as Hex })],
    {
      model: gas.model,
      limits: d.limits,
      txGasCap: gas.txGasCap,
      headroom: gas.headroom,
      ...(gas.blockGasLimit !== undefined ? { blockGasLimit: gas.blockGasLimit } : {}),
      typeNames: gas.typeNames,
      firstWrite: true, // priced as a first publication: planning does not read the nonce (see planEditFile)
    },
  );
  if (!split.ok)
    return { kind: "efs.withdrawLocationPlan", status: "TOO_LARGE", reason: split.reason };
  const loc = externalLocation(v.location.locator, v.descriptor);
  const review: WithdrawLocationReview = {
    kind: "efs.withdrawLocationReview",
    descriptor: v.descriptor,
    admission: v.admission,
    scheme: loc.scheme,
    ...(loc.uri !== undefined ? { locator: loc.uri } : {}),
    size: v.location.length,
    sha256: lower(v.location.sha256) as Hex,
    mediaType: v.location.mediaType,
    author: me,
    keptListedBy: v.keptListedBy,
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
  };
  // What the person signs: this admission of this record, for these bytes (SequenceEffect "files.withdrawLocation").
  const where = carrierName(`${loc.scheme}:`);
  const effect = (i: number, n: number): EffectView => ({
    code: "files.withdrawLocation",
    args: {
      descriptor: review.descriptor,
      admission: review.admission.toString(),
      ...(review.locator !== undefined ? { locator: review.locator } : {}),
      sha256: review.sha256,
      size: review.size.toString(),
      ...(review.mediaType ? { mediaType: review.mediaType } : {}),
      part: String(i + 1),
      parts: String(n),
      stage: "finish",
    },
    text:
      review.locator !== undefined
        ? `Remove the ${where} location ${review.locator}`
        : `Remove a ${where} location`,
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
  return {
    kind: "efs.withdrawLocationPlan",
    status: "PLANNED",
    parts,
    review,
    basis,
    advisory: await writer.discardAdvisory(),
  };
}

/**
 * The reads behind planWithdrawLocation, on one endpoint at one block: the record and its first admission (or the
 * admission asked for and its record), and who published that admission (readPublisherAt). For a later publication
 * of yours, also who published the first, so the refusal says what is true for you.
 */
async function readWithdrawal(
  r: Reads,
  ask: { descriptor: Hex; admission?: undefined } | { admission: bigint; descriptor?: undefined },
  me: PrincipalId,
  externalType: Hex,
): Promise<Step<Decided>> {
  const notALocation = (detail: string, extra: { descriptor?: Hex; admission?: bigint } = {}) => ({
    ok: true as const,
    value: {
      refused: {
        code: "NOT_A_LOCATION" as const,
        detail,
        ...(extra.descriptor ? { descriptor: extra.descriptor as RecordId } : {}),
        ...(extra.admission !== undefined ? { admission: extra.admission } : {}),
      },
    },
  });

  // 1. The record and the admission it is about: its first (by id), or the one asked for.
  let id: Hex;
  let ordinal: bigint;
  let row: RowRead;
  let rec: RecordRead;
  if (ask.descriptor !== undefined) {
    id = ask.descriptor;
    const got = await readRecordAt(r, id);
    if (!got.ok) return got;
    rec = got.value;
    if (rec.status === "ABSENT_PROVEN") return notALocation("no record has this id");
    if (rec.status !== "PRESENT") return wrongReply(`record() answered ${rec.status}`);
    if (rec.typeId !== externalType)
      return notALocation(
        `this record is not a location (files-external/1): its Type is ${rec.typeId}`,
        { descriptor: id },
      );
    const first = await readFirstRowAt(r, id, rec);
    if (!first.ok) return first;
    ordinal = rec.firstAdmission;
    row = first.value;
  } else {
    ordinal = ask.admission;
    const got = await readRowAt(r, ordinal);
    if (!got.ok) return got;
    if (got.value.status === "ABSENT_PROVEN")
      return notALocation(`admission ${ordinal} does not exist`, { admission: ordinal });
    if (got.value.status !== "PRESENT")
      return wrongReply(`admission() answered ${got.value.status}`);
    row = got.value.row;
    if (row.kind !== ACTION.PUBLISH && row.kind !== ACTION.REUSE)
      return notALocation(`admission ${ordinal} is not a publication of a record`, {
        admission: ordinal,
      });
    id = row.a;
    const g = await readRecordAt(r, id);
    if (!g.ok) return g;
    rec = g.value;
    // An admitted record is always there to read: an endpoint that says otherwise is wrong.
    if (rec.status !== "PRESENT")
      return wrongReply("record: an admitted record the endpoint calls absent");
    if (rec.typeId !== externalType)
      return notALocation(
        `admission ${ordinal} publishes a record that is not a location (files-external/1)`,
        { descriptor: id, admission: ordinal },
      );
    if (
      rec.firstAdmission === 0n ||
      rec.firstAdmission > ordinal ||
      (rec.firstAdmission === ordinal && row.kind !== ACTION.PUBLISH)
    )
      return wrongReply("record: a first admission the admission contradicts");
  }

  // 2. Who published that admission.
  const by = await readPublisherAt(r, ordinal, row);
  if (!by.ok) return by;
  const publisher = by.value;

  // 3. Whose, which, and whether it is still live.
  const descriptor = id as RecordId;
  const refuse = (
    code: WithdrawLocationRefusal,
    detail: string,
    extra: { admission: bigint; publisher?: PrincipalId },
  ): Step<Decided> => ({
    ok: true,
    value: { refused: { code, detail, descriptor, ...extra } },
  });
  if (ask.descriptor !== undefined) {
    if (publisher !== me)
      return refuse("NOT_FIRST_PUBLISHER", NOT_FIRST_DETAIL, { admission: ordinal });
  } else {
    if (publisher !== me)
      return refuse(
        "NOT_YOURS",
        `admission ${ordinal} was published by someone else: only its publisher can withdraw it`,
        { admission: ordinal, publisher },
      );
    if (ordinal !== rec.firstAdmission) {
      // A later publication of yours: whose the first one is, and whether it is live, says which sentence is true.
      const n = rec.firstAdmission;
      const first = await readFirstRowAt(r, id, rec);
      if (!first.ok) return first;
      const firstBy = await readPublisherAt(r, n, first.value);
      if (!firstBy.ok) return firstBy;
      const detail =
        firstBy.value !== me
          ? NOT_FIRST_DETAIL
          : first.value.withdrawn
            ? laterOfYoursFirstWithdrawn(n)
            : laterOfYours(n);
      return refuse("NOT_FIRST_PUBLISHER", detail, { admission: n });
    }
  }
  if (row.withdrawn)
    return refuse("ALREADY_WITHDRAWN", "your publication of this location was already withdrawn", {
      admission: ordinal,
    });
  // Your live publication is one of the record's occurrences (live PUBLISH and REUSE admissions).
  if (rec.occurrences < 1n)
    return wrongReply("record: no live publication counted while its first one is live");
  const location = decodeExternal(rec.body);
  if (!location)
    return {
      ok: false,
      retryElsewhere: false,
      reason: reason(
        "UNSUPPORTED_PROFILE",
        "never",
        "a files-external/1 body this SDK can't read: nothing was planned",
      ),
    };
  return {
    ok: true,
    value: {
      descriptor,
      admission: ordinal,
      location,
      keptListedBy: Number(rec.occurrences - 1n),
    },
  };
}
