// SPDX-License-Identifier: MIT
// Verified byte reads: open a file (resolve its HEAD revision under a Lens) and read its bytes. Inline bytes and
// on-chain chunks are verified against their record ids; span trees chunk by chunk; external locations against
// the descriptor's sha256. Bytes that fail a check are never handed back.

import { decodeFunctionResult, encodeFunctionData, sha256 } from "viem";
import { cacheGet, cachePut } from "../cache/stores.js";
import { type CallRequest, callsAt } from "../chain/basis.js";
import { type Attempt, type Basis, onEndpoint, type Session, type Step } from "../chain/pool.js";
import type { FetchLike, RpcOutcome } from "../chain/rpc.js";
import {
  chainAuthors,
  checkLensSize,
  type Efs,
  type Lens,
  type LensInput,
  type LensSplit,
  lensArg,
  splitLens,
} from "../client.js";
import { carrierFor } from "../content/carriers.js";
import {
  CARRIER,
  decodeChunk,
  decodeContent,
  decodeExternal,
  decodeRevision,
  decodeSpan,
} from "../content/codec.js";
import {
  type BlockRule,
  blockAdvice,
  canonicalLocator,
  carriesEncryptedReference,
  checkHttpUrl,
  DEFAULT_GATEWAYS,
  type GatewayPolicy,
  normalizeOrigin,
  originOfUrl,
  planLocator,
} from "../content/locator.js";
import { type LedgerRecord, readRecords } from "../content/records.js";
import type { Web3Url } from "../content/web3.js";
import {
  type AbortSignalLike,
  type CallOpts,
  EfsFault,
  type Reason,
  type ReasonCode,
  reason,
  throwIfAborted,
} from "../core/errors.js";
import {
  type Hex,
  lower,
  type PrincipalId,
  type RecordId,
  type SubjectId,
  ZERO_WORD,
} from "../core/hex.js";
import { clearTimer, setTimer } from "../core/platform.js";
import { LENS_READER_MAX_PRINCIPALS } from "../deployment/manifest.js";
import { lensReaderAbi } from "../generated/abis.js";
import { PURPOSES } from "../generated/constants.js";
import { chainStatus } from "../protocol/status.js";
import { staleIfPruned } from "../tags/paging.js";
import {
  chainSource,
  checkCursor,
  type EveryoneCursor,
  type EveryoneOpts,
  everyoneBasis,
  everyoneBudget,
  everyoneQuery,
  newPickState,
  pickStateFromWire,
  runPick,
  unfinished,
} from "./everyone.js";
import { publishersAt } from "./publisher.js";
import { openedOf, openTargetOf } from "./refs.js";
import { digestSiblings, externalLocation, siblingScanOf } from "./siblings.js";
import { readWeb3 } from "./web3read.js";

export { externalLocation };

export interface FileRef {
  kind: "file";
  subject: SubjectId;
}
export interface RevisionRef {
  kind: "revision";
  recordId: RecordId;
  file?: SubjectId;
}
export interface Evidence {
  attempts: readonly Attempt[];
  requests: number;
}

export interface Location {
  scheme: string;
  uri?: string;
  descriptor?: RecordId;
  /**
   * Set when the bytes came from another location of the same bytes (the digest list), not the revision's own:
   * `publisher` is who published that location's record (its first admission).
   */
  other?: { publisher: PrincipalId };
}

export interface OpenedFile {
  file: SubjectId;
  revision: RecordId;
  /**
   * The revision this one was edited from: the parent word of an edit (files-child/1). Absent on a file's first
   * revision (files-root/1). The chain admits an edit only when this names an existing revision of the same file
   * (FilesChildRule), so it always exists at a block where this revision does (it opens unless 0.1 can't read its
   * descriptor, e.g. encrypted content); revisionHistory walks these links.
   */
  parent?: RecordId;
  author: PrincipalId | null;
  /**
   * The principal that first published this revision record (its first admission's publication), read at the same
   * block as the rest of the open. Not `author`, which is whose HEAD decided this view (null for a revision opened
   * directly): after someone adopts another's revision (their HEAD names it, nothing republished) the two differ, and
   * a reader shows "A's version, chosen by B". Equal for an ordinary edit, and for a revert to your own revision.
   */
  revisionPublisher: PrincipalId;
  size: bigint;
  sha256: Hex;
  layout: "inline" | "chunk" | "span" | "external" | "remote";
  /** For inline layout only: the verified bytes (≤ one record body). */
  inline?: Uint8Array;
  /** For chunk/span layouts: the root record id. */
  root?: RecordId;
  locations: readonly Location[];
  /**
   * The media type the revision declares (e.g. "image/png", "text/html; charset=utf-8"): a hint about the bytes, never
   * their identity, so decide how to render from it but never trust it as proof of what the bytes are. Absent when
   * the revision declares none: always for inline files, which have no descriptor to carry one (fall back to the
   * name's extension).
   */
  mediaType?: string;
}

export type OpenResult =
  | {
      kind: "efs.open";
      status: "PRESENT";
      /**
       * The file's version is by an author who is not one of the Lens's listed authors, token or no token: under the
       * token, the newest BOUND head from anyone (`file.author` is whose).
       */
      fromEveryone?: true;
      file: OpenedFile;
      basis: Basis;
      evidence: Evidence;
    }
  | {
      kind: "efs.open";
      status: "ABSENT_PROVEN" | "MASKED" | "CONFLICT" | "UNKNOWN" | "INVALID";
      reason?: Reason;
      basis?: Basis;
      evidence: Evidence;
    };

export type ByteGrade =
  | "VERIFIED"
  | "MISMATCH"
  | "UNAVAILABLE"
  | "UNSUPPORTED_LOCATOR"
  | "POLICY_BLOCKED"
  | "UNKNOWN";

export interface LocationAttempt {
  location: string;
  /** REDIRECTED: a web3:// location answered 307; its target is tried next, through the same policy. */
  outcome: "VERIFIED" | "MISMATCH" | "FAILED" | "TOO_LARGE" | "REDIRECTED";
  detail?: string;
}

export interface ByteRangeResult {
  kind: "efs.bytes.range";
  grade: ByteGrade;
  offset: bigint;
  length: bigint;
  /** Present only when grade is VERIFIED. */
  bytes?: Uint8Array;
  location?: Location;
  attempts: readonly LocationAttempt[];
  reason?: Reason;
  /**
   * Origins blocked only because their scheme is not allowed, i.e. exactly the ones `allowOrigins` can unblock for
   * one call: each can become a "Load from <origin>" button. Present whenever there are any and the bytes are not
   * VERIFIED. Every blocked location, with the option that would allow it, is named in `reason`.
   */
  blockedOrigins?: readonly string[];
  evidence: Evidence;
}

export interface ReadOpts extends CallOpts {
  lens?: LensInput;
}

/** @internal An unpinned BasisCommit: the reads are pinned by block hash instead. */
export const EMPTY_BASIS: {
  executionSet: Hex;
  revision: number;
  indexGeneration: number;
  registryMutations: bigint;
  admissionHighWater: bigint;
  phase: number;
} = {
  executionSet: ZERO_WORD,
  revision: 0,
  indexGeneration: 0,
  registryMutations: 0n,
  admissionHighWater: 0n,
  phase: 0,
};

/** @internal */
export type Ctx = { efs: Efs; requests: number };

async function readOne(ctx: Ctx, s: Session, basis: Basis, id: Hex): Promise<Step<LedgerRecord>> {
  ctx.requests += 1;
  const r = await readRecords(
    s,
    ctx.efs.deployment,
    basis.blockHash,
    [id],
    ctx.efs._internal.cache.records,
  );
  return r.ok ? { ok: true, value: r.value[0] as LedgerRecord } : r;
}

/** @internal */
export const typeName = (efs: Efs, typeId: Hex): string | undefined => {
  for (const [name, id] of Object.entries(efs.deployment.typeIds))
    if (lower(id) === lower(typeId)) return name;
  return undefined;
};

/** @internal A file's HEAD under a Lens at the basis block (LensReader.resolve). */
export type HeadSelection =
  | { status: "PRESENT"; target: Hex; author: PrincipalId; admission: bigint }
  | { status: "ABSENT_PROVEN" }
  /** A Lens author's MASKED head decided (a hidden version or a lone "not this"): `author` is who. */
  | { status: "MASKED"; author?: PrincipalId }
  | { status: "UNKNOWN" | "INVALID"; reason?: Reason };

/** @internal The LensReader.resolve call for `subject`'s HEAD under `lens`, to batch with other reads at one basis. */
export function headCall(efs: Efs, lens: Lens, subject: Hex): CallRequest {
  return {
    to: efs.deployment.readers.lens as `0x${string}`,
    data: encodeFunctionData({
      abi: lensReaderAbi,
      functionName: "resolve",
      args: [
        chainAuthors(lens, "headCall"),
        { purpose: PURPOSES.head, subject, role: ZERO_WORD },
        EMPTY_BASIS,
      ],
    }),
  };
}

/**
 * @internal Decode and check a headCall reply, for the same `lens` the call was built with. A reply that does not
 * decode, or that a sound LensReader could not give, fails over to the next endpoint: a selection that disagrees with
 * the qualified status, a decider that is not the Lens's principal at the reply's own `selectedIndex`, or a refusal the
 * SDK's well-formed query can't earn. Never a value, and never "this can never work" for one endpoint's fault.
 */
export function decodeHead(out: RpcOutcome | undefined, lens: Lens): Step<HeadSelection> {
  if (!out?.ok)
    return {
      ok: false,
      retryElsewhere: true,
      reason: out ? out.reason : reason("RPC_UNAVAILABLE", "transient"),
    };
  const fault = (what: string): Step<never> => ({
    ok: false,
    retryElsewhere: true,
    reason: reason("RPC_ERROR", "transient", what),
  });
  let q: { status: number };
  let sel: {
    status: number;
    target: Hex;
    principalId: Hex;
    revision: bigint;
    admission: bigint;
    selectedIndex: number;
  };
  try {
    [q, sel] = decodeFunctionResult({
      abi: lensReaderAbi,
      functionName: "resolve",
      data: out.result as Hex,
    }) as unknown as [typeof q, typeof sel];
  } catch {
    return fault("LensReader.resolve did not decode");
  }
  const principals = chainAuthors(lens, "decodeHead");
  // LensReader.resolve: q.status equals the selection's status (PRESENT, MASKED, ABSENT_PROVEN, UNKNOWN), or is a
  // refusal (INVALID, LIMIT_EXCEEDED, BASIS_STALE, UNSUPPORTED). Anything else is not guessed at.
  const qs = chainStatus(q.status);
  if (qs === "BASIS_STALE")
    return {
      ok: false,
      retryElsewhere: true,
      reason: reason("BASIS_STALE", "transient", "the lens reader saw a different basis"),
    };
  if (qs === "ABSENT_PROVEN") return { ok: true, value: { status: qs } };
  if (qs === "UNKNOWN")
    return {
      ok: true,
      value: {
        status: qs,
        reason: reason(
          "NOT_YET_DECIDABLE",
          "transient",
          "the Lens reader met a head it can't interpret",
        ),
      },
    };
  // Refusals a well-formed query earns only for a Lens the SDK never trims: none, or past the reader's limit.
  if (qs === "INVALID" && principals.length === 0)
    return {
      ok: true,
      value: { status: "INVALID", reason: reason("UNSUPPORTED_PROFILE", "never", "an empty Lens") },
    };
  // The reader code's own bound (its LIMIT_EXCEEDED past it is a real refusal, not a fault).
  if (qs === "LIMIT_EXCEEDED" && principals.length > LENS_READER_MAX_PRINCIPALS)
    return {
      ok: true,
      value: {
        status: "INVALID",
        reason: reason(
          "LIMIT_EXCEEDED",
          "never",
          `a Lens of more than ${LENS_READER_MAX_PRINCIPALS} principals`,
        ),
      },
    };
  if (qs !== "PRESENT" && qs !== "MASKED") return fault(`the Lens reader answered ${qs}`);
  // The selection must agree with the qualified status, and name the Lens's principal at its own index.
  if (chainStatus(sel.status) !== qs)
    return fault(`unexpected lens status ${qs}/${chainStatus(sel.status)}`);
  const author = lower(sel.principalId) as PrincipalId;
  if (principals[Number(sel.selectedIndex)] !== author)
    return fault("the Lens reader names a decider outside the Lens");
  if (qs === "MASKED") return { ok: true, value: { status: qs, author } };
  return {
    ok: true,
    value: {
      status: "PRESENT",
      target: lower(sel.target),
      author,
      admission: BigInt(sel.admission),
    },
  };
}

/** @internal A file's HEAD under a Lens at the basis block, in its own request. */
export async function headUnderLens(
  ctx: Ctx,
  s: Session,
  basis: Basis,
  lens: Lens,
  subject: Hex,
): Promise<Step<HeadSelection>> {
  ctx.requests += 1;
  const [out] = await callsAt(s, basis.blockHash, [headCall(ctx.efs, lens, subject)]);
  return decodeHead(out, lens);
}

/**
 * @internal The file a HEAD selection opens, on this session at this basis: the selected revision checked by
 * resolveRevision (the HEAD law included), or the selection's own status when there is no HEAD to open.
 */
export async function openSelected(
  ctx: Ctx,
  s: Session,
  basis: Basis,
  subject: Hex,
  h: HeadSelection,
): Promise<Step<RevisionOpen>> {
  if (h.status !== "PRESENT") return { ok: true, value: h };
  const r = await resolveRevision(ctx, s, basis, h.target, subject, h.author);
  // A HEAD the Lens reader calls PRESENT names a revision the kernel admitted (the HEAD law): one that reads absent is
  // this endpoint's fault, never "no such file".
  if (r.ok && r.value.status === "ABSENT_PROVEN")
    return {
      ok: false,
      retryElsewhere: true,
      reason: reason(
        "RPC_ERROR",
        "transient",
        "the HEAD names a revision this endpoint says is absent",
      ),
    };
  return r;
}

/** @internal A RevisionOpen as the public OpenResult. */
export function openResult(v: RevisionOpen, basis: Basis, evidence: Evidence): OpenResult {
  return v.status === "PRESENT"
    ? { kind: "efs.open", status: "PRESENT", file: v.file, basis, evidence }
    : {
        kind: "efs.open",
        status: v.status,
        ...(v.reason ? { reason: v.reason } : {}),
        basis,
        evidence,
      };
}

/**
 * @internal The reasons resolveRevision gives a revision whose record decoded but whose DESCRIPTOR this SDK can't open
 * (encrypted content, a malformed or unknown descriptor): hash-checked data the chain admitted, never a reply's fault.
 * revisionHistory stops at such a parent (UNREADABLE) instead of failing over.
 */
export const descriptorRefusals: WeakSet<Reason> = new WeakSet<Reason>();
const refusedDescriptor = (r: Reason): Reason => {
  descriptorRefusals.add(r);
  return r;
};

/** @internal What one revision resolves to: the opened file, or why it cannot be opened. */
export type RevisionOpen =
  | { status: "PRESENT"; file: OpenedFile }
  | { status: "ABSENT_PROVEN" | "MASKED" | "CONFLICT" | "UNKNOWN" | "INVALID"; reason?: Reason };

/** @internal Read a revision record and its descriptor at the basis, on one endpoint session. */
export async function resolveRevision(
  ctx: Ctx,
  s: Session,
  basis: Basis,
  revisionId: Hex,
  fileSubject: Hex | undefined,
  author: PrincipalId | null,
  /**
   * Read the revision's publisher here (default). False only for a caller that never returns this OpenedFile
   * (planEditFile reads the base's content) or reads every publisher in one batch afterwards (revisionHistory): the
   * field is then the zero word until that caller fills it.
   */
  readPublisher = true,
): Promise<Step<RevisionOpen>> {
  const efs = ctx.efs;
  const rev = await readOne(ctx, s, basis, revisionId);
  if (!rev.ok) return rev;
  if (rev.value.status !== "PRESENT" || !rev.value.body) {
    if (rev.value.status === "ABSENT_PROVEN")
      return { ok: true, value: { status: "ABSENT_PROVEN" } };
    return {
      ok: true,
      value: {
        status: "UNKNOWN",
        reason: reason(
          "NOT_YET_DECIDABLE",
          "transient",
          `the revision record reads ${rev.value.status}`,
        ),
      },
    };
  }
  const kind = typeName(efs, rev.value.typeId);
  if (kind !== "files-root/1" && kind !== "files-child/1") {
    return {
      ok: true,
      value: {
        status: "INVALID",
        reason: reason(
          "UNSUPPORTED_PROFILE",
          "never",
          `record is ${kind ?? "an unknown Type"}, not a file revision`,
        ),
      },
    };
  }
  const decoded = decodeRevision(rev.value.body, kind === "files-root/1" ? "root" : "child");
  if (!decoded)
    return {
      ok: true,
      value: {
        status: "INVALID",
        reason: reason("UNSUPPORTED_PROFILE", "never", "malformed revision body"),
      },
    };
  // The HEAD law: a revision belongs to the file its own file word names. The ledger admits a HEAD bind at any subject
  // naming any existing revision (until the tag release refuses it), and the lens reader does not check, so a HEAD (or
  // a revision link) whose revision names another file is INVALID: never shown as this file's content.
  if (fileSubject !== undefined && lower(decoded.file) !== lower(fileSubject))
    return {
      ok: true,
      value: {
        status: "INVALID",
        reason: reason(
          "UNSUPPORTED_PROFILE",
          "never",
          "the revision belongs to another file (its file word is not this subject)",
        ),
      },
    };
  // Who first published the revision, at this same basis (never a fallback to `author`: a failed read fails the open).
  const published: Step<PrincipalId[]> = !readPublisher
    ? { ok: true, value: [ZERO_WORD as PrincipalId] }
    : await publishersAt(
        efs,
        s,
        basis,
        [{ id: revisionId, firstAdmission: rev.value.firstAdmission }],
        () => {
          ctx.requests += 1;
        },
      );
  if (!published.ok) return published;
  const base = {
    file: lower((fileSubject ?? decoded.file) as Hex) as SubjectId,
    revision: revisionId as RecordId,
    ...(decoded.parent ? { parent: lower(decoded.parent) as RecordId } : {}),
    author,
    revisionPublisher: published.value[0] as PrincipalId,
  };
  if (decoded.form === "inline") {
    return {
      ok: true,
      value: {
        status: "PRESENT",
        file: {
          ...base,
          size: BigInt(decoded.bytes.length),
          sha256: sha256(decoded.bytes),
          layout: "inline",
          inline: decoded.bytes,
          locations: [{ scheme: "ledger" }],
        },
      },
    };
  }
  const desc = await readOne(ctx, s, basis, decoded.descriptor);
  if (!desc.ok) return desc;
  if (desc.value.status !== "PRESENT" || !desc.value.body)
    return {
      ok: true,
      value: {
        status: "UNKNOWN",
        reason: reason("RPC_ERROR", "transient", "descriptor not readable"),
      },
    };
  const dType = typeName(efs, desc.value.typeId);
  const descriptor = lower(decoded.descriptor) as RecordId;
  if (dType === "files-external/1") {
    const ext = decodeExternal(desc.value.body);
    if (!ext)
      return {
        ok: true,
        value: {
          status: "INVALID",
          reason: refusedDescriptor(
            reason("UNSUPPORTED_PROFILE", "never", "malformed external descriptor"),
          ),
        },
      };
    return {
      ok: true,
      value: {
        status: "PRESENT",
        file: {
          ...base,
          size: ext.length,
          sha256: ext.sha256,
          layout: "external",
          locations: [externalLocation(ext.locator, descriptor)],
          ...(ext.mediaType ? { mediaType: ext.mediaType } : {}),
        },
      },
    };
  }
  if (dType === "files-content/1") {
    const c = decodeContent(desc.value.body);
    if (c?.cipher !== 0n)
      return {
        ok: true,
        value: {
          status: "INVALID",
          reason: refusedDescriptor(
            reason(
              "UNSUPPORTED_PROFILE",
              "never",
              c ? "encrypted content is not supported in 0.1" : "malformed content descriptor",
            ),
          ),
        },
      };
    const layout =
      c.carrier === CARRIER.span ? "span" : c.carrier === CARRIER.inlineChunk ? "chunk" : "remote";
    return {
      ok: true,
      value: {
        status: "PRESENT",
        file: {
          ...base,
          size: c.length,
          sha256: c.sha256,
          layout,
          ...(layout === "remote" ? {} : { root: lower(c.bytesRef) as RecordId }),
          locations: layout === "remote" ? [] : [{ scheme: "ledger", descriptor }],
          ...(c.mediaType ? { mediaType: c.mediaType } : {}),
        },
      },
    };
  }
  return {
    ok: true,
    value: {
      status: "INVALID",
      reason: refusedDescriptor(
        reason("UNSUPPORTED_PROFILE", "never", `descriptor is ${dType ?? "an unknown Type"}`),
      ),
    },
  };
}

/**
 * Resolve a file's HEAD revision under the Lens, then its content layout. `target` is a FileRef (the HEAD under the
 * Lens) or a RevisionRef (that revision, as a revision link opens it); anything else is MISUSE before any read.
 *
 * A Lens ending with the everyone token (S4): the Lens's authors' heads first (a mask of theirs answers MASKED), then
 * the newest BOUND head from anyone (`fromEveryone`). The file's head-authors list is read within `budget` entries;
 * past it, UNKNOWN UNFINISHED with `next` (pass it back as `cursor`). A RevisionRef names its revision: no Lens
 * decides it. TypeScript only: no contract reader picks a file's newest head from anyone yet.
 */
export async function openFile(
  efs: Efs,
  target: FileRef | RevisionRef,
  o: ReadOpts & EveryoneOpts = {},
): Promise<OpenResult> {
  const t = openTargetOf(target);
  if (o.lens !== undefined) {
    const split = splitLens(lensArg(efs, o.lens));
    checkLensSize(efs, split.authors.length);
    // A revision is that revision whatever the Lens: only a file's HEAD is picked by it.
    if (split.everyone && t.kind === "file") return openEveryone(efs, t.subject, split, o);
  }
  if (o.cursor !== undefined)
    throw new EfsFault(
      "MISUSE",
      "openFile: a cursor continues an everyone read (a Lens ending with everyone)",
    );
  const pin = await efs.at("latest", o);
  const ctx: Ctx = { efs, requests: pin.evidence.requests };
  if (pin.status !== "VERIFIED") {
    return {
      kind: "efs.open",
      status: "UNKNOWN",
      reason: pin.status === "UNKNOWN" ? pin.reason : reason("NOT_VERIFIED_DEPLOYMENT", "never"),
      evidence: pin.evidence,
    };
  }
  const basis = pin.basis;
  const lens = lensArg(efs, o.lens);
  const r = await onEndpoint<RevisionOpen>(
    efs._internal.pool,
    async (s) => {
      if (t.kind === "file") {
        const head = await headUnderLens(ctx, s, basis, lens, t.subject);
        if (!head.ok) return head;
        return openSelected(ctx, s, basis, t.subject, head.value);
      }
      return resolveRevision(ctx, s, basis, t.recordId, t.file, null);
    },
    o,
  );
  const evidence: Evidence = {
    attempts: [...pin.evidence.attempts, ...r.attempts],
    requests: ctx.requests,
  };
  if (!r.ok) return { kind: "efs.open", status: "UNKNOWN", reason: r.reason, basis, evidence };
  return openResult(r.value, basis, evidence);
}

/** openFile of a FileRef under a Lens with the token: the picker at the file (files/everyone.ts). */
async function openEveryone(
  efs: Efs,
  subject: Hex,
  split: LensSplit,
  o: ReadOpts & EveryoneOpts,
): Promise<OpenResult> {
  const query = everyoneQuery(efs.deployment, "file", [lower(subject)], split);
  const budget = everyoneBudget(o.budget, "openFile");
  const cursor = o.cursor !== undefined ? checkCursor(o.cursor, query, "openFile") : undefined;
  const pin = await everyoneBasis(efs, cursor, o);
  const ctx: Ctx = { efs, requests: pin.evidence.requests };
  if (!pin.ok)
    return { kind: "efs.open", status: "UNKNOWN", reason: pin.reason, evidence: pin.evidence };
  const basis = pin.basis;
  const r = await onEndpoint<EveryoneOpen>(
    efs._internal.pool,
    (s) => fileThroughEveryone(ctx, s, basis, subject, split, budget, query, cursor),
    o,
  );
  const evidence: Evidence = {
    attempts: [...pin.evidence.attempts, ...r.attempts],
    requests: ctx.requests,
  };
  // A call at a cursor's block that the node answers as pruned (the probe found it served): read again from the start.
  if (!r.ok)
    return {
      kind: "efs.open",
      status: "UNKNOWN",
      reason: cursor ? staleIfPruned(r.reason) : r.reason,
      basis,
      evidence,
    };
  return everyoneResult(r.value, basis, evidence);
}

/** @internal A file's open under a Lens with the token, and whether its version came from anyone. */
export type EveryoneOpen = { open: RevisionOpen; fromEveryone: boolean };
/** @internal EveryoneOpen as an OpenResult. */
export function everyoneResult(v: EveryoneOpen, basis: Basis, evidence: Evidence): OpenResult {
  const out = openResult(v.open, basis, evidence);
  return out.status === "PRESENT" && v.fromEveryone ? { ...out, fromEveryone: true } : out;
}

/**
 * @internal A file's version under a Lens ending with the token, opened, on one endpoint at the basis: the picker at
 * the file (listed authors' heads, then the newest BOUND head from anyone), then openSelected. Past the budget the
 * open is UNKNOWN UNFINISHED, its `next` continuing `query`.
 */
export async function fileThroughEveryone(
  ctx: Ctx,
  s: Session,
  basis: Basis,
  subject: Hex,
  split: LensSplit,
  budget: number,
  query: Hex,
  cursor: EveryoneCursor | undefined,
): Promise<Step<EveryoneOpen>> {
  const got = await runPick(
    { at: "file", file: lower(subject), everyone: true, listed: split.authors.length },
    chainSource(ctx, s, basis, split.authors),
    { budget },
    cursor ? pickStateFromWire(cursor.state) : newPickState(),
  );
  if (!got.ok) return got;
  const done = (open: RevisionOpen, fromEveryone = false): Step<EveryoneOpen> => ({
    ok: true,
    value: { open, fromEveryone },
  });
  if (!got.value.done)
    return done({ status: "UNKNOWN", reason: unfinished(ctx.efs, query, basis, got.value.state) });
  const p = got.value.picked;
  if (p.status !== "VERSION")
    return {
      ok: false,
      retryElsewhere: true,
      reason: reason("RPC_ERROR", "transient", `everyone picked ${p.status} at a file`),
    };
  const v = p.version;
  if (v.status !== "PRESENT") return done({ status: v.status });
  const open = await openSelected(ctx, s, basis, subject, {
    status: "PRESENT",
    target: v.head.target,
    author: v.head.author,
    admission: v.head.admission,
  });
  return open.ok ? done(open.value, v.fromEveryone) : open;
}

// ---- reading bytes

export interface BytesOpts extends CallOpts {
  /** Refuse files larger than this (default 50 MiB). */
  maxBytes?: bigint;
  /**
   * When the revision's own location fails, how many entries of the file's digest list to read for other locations
   * (default MAX_SIBLINGS, 32; a whole number of at least 1, no fixed most): see otherLocations' `scan`.
   */
  otherLocationsScan?: number;
  /**
   * The span walk's reads per 8,160-byte chunk asked for (default SPAN_READS_PER_CHUNK, 65): raise it for a tree built
   * of small chunks or as a long chain, which a read refuses with LIMIT_EXCEEDED naming this option.
   */
  spanReadsPerChunk?: number;
  /**
   * Exact origins (`https://host[:port]`) to allow for this call only, even when the client's policy blocks their
   * scheme: the "Load from example.com" button. A location is allowed iff its URL has exactly one of these origins,
   * and a fetch allowed this way never follows a redirect to another origin. Bytes are verified as usual. Entries
   * with a path, credentials, http (without allowInsecureHttp) or a private host (without allowPrivateHosts) are MISUSE.
   */
  allowOrigins?: readonly string[];
  /**
   * When the revision's own location fails, read the digest list and try other locations of the same bytes (default
   * true): a few batched RPC reads (the list, each entry's admission, publisher and record) and then those locations,
   * within six timeouts in all. False: the revision's own location only. The list is used whole or not at all: an
   * entry no endpoint reads right (an admitted record every endpoint calls absent) leaves no other location to try
   * (a FAILED "digest-list" attempt), never a guess at a shorter list.
   */
  otherLocations?: boolean;
}

/**
 * The span walk's node budget, per 8,160-byte chunk asked for (plus two for the range's ends): a default, raised by
 * `spanReadsPerChunk`. It keeps a read's RPC calls in proportion to the bytes asked for, whatever the tree declares.
 * The reason for 65: the SDK's writer builds balanced trees of full chunks, so a read costs one chunk read plus at
 * most one span read per level, and no balanced tree a uint64 length allows is deeper than 51 levels. A tree built
 * otherwise (small chunks, a long unbalanced chain) can need more, and the caller raises it. There is no depth cap:
 * records are content-addressed, so a tree can't loop, and the budget alone bounds the work.
 */
export const SPAN_READS_PER_CHUNK = 65;

/** @internal The span-walk budget from a read's options (MISUSE when not a positive whole number). */
export function spanReadsOf(o: { spanReadsPerChunk?: number }): number {
  const n = o.spanReadsPerChunk ?? SPAN_READS_PER_CHUNK;
  if (!Number.isInteger(n) || n < 1)
    throw new EfsFault("MISUSE", "spanReadsPerChunk is a whole number of at least 1");
  return n;
}

/** @internal Collect the verified chunk payloads of a span tree overlapping [offset, offset + length). */
export async function spanRange(
  ctx: Ctx,
  s: Session,
  basis: Basis,
  root: Hex,
  offset: bigint,
  length: bigint,
  readsPerChunk: number = SPAN_READS_PER_CHUNK,
): Promise<Step<Uint8Array>> {
  const parts: Uint8Array[] = [];
  const end = offset + length;
  const allowed = Math.ceil(Number(length) / 8160 + 2) * readsPerChunk;
  let budget = allowed;
  const fail = (code: ReasonCode, detail: string): Step<never> => ({
    ok: false,
    retryElsewhere: false,
    reason: reason(code, "never", detail),
  });
  const visit = async (id: Hex, start: bigint): Promise<Step<bigint>> => {
    budget -= 1;
    if (budget < 0)
      return {
        ok: false,
        retryElsewhere: false,
        reason: reason(
          "LIMIT_EXCEEDED",
          "after-replan",
          `the span tree needs more than ${allowed} reads for this range (${readsPerChunk} per chunk): raise spanReadsPerChunk`,
        ),
      };
    const rec = await readOne(ctx, s, basis, id);
    if (!rec.ok) return rec;
    if (rec.value.status !== "PRESENT" || !rec.value.body) {
      return {
        ok: false,
        retryElsewhere: true,
        reason: reason("RPC_ERROR", "transient", `chunk record ${id} not present`),
      };
    }
    const t = typeName(ctx.efs, rec.value.typeId);
    if (t === "files-bytes/1") {
      const chunk = decodeChunk(rec.value.body);
      if (!chunk) return fail("DIGEST_MISMATCH", `chunk ${id} fails its sha256`);
      const len = BigInt(chunk.payload.length);
      const lo = offset > start ? offset - start : 0n;
      const hi = end < start + len ? end - start : len;
      if (hi > lo) parts.push(chunk.payload.slice(Number(lo), Number(hi)));
      return { ok: true, value: len };
    }
    if (t === "files-span/1") {
      const span = decodeSpan(rec.value.body);
      if (!span) return fail("UNSUPPORTED_PROFILE", "malformed span");
      if (start + span.length <= offset || start >= end) return { ok: true, value: span.length }; // outside the range
      const left = await visit(span.left, start);
      if (!left.ok) return left;
      if (left.value > span.length)
        return fail("DIGEST_MISMATCH", `span ${id}: left child longer than the node`);
      if (start + left.value < end) {
        const right = await visit(span.right, start + left.value);
        if (!right.ok) return right;
        if (left.value + right.value !== span.length)
          return fail("DIGEST_MISMATCH", `span ${id}: children do not add up to its length`);
      }
      return { ok: true, value: span.length };
    }
    return fail("UNSUPPORTED_PROFILE", `span child is ${t ?? "an unknown Type"}`);
  };
  const done = await visit(root, 0n);
  if (!done.ok) return done;
  const total = parts.reduce((n, p) => n + p.length, 0);
  if (BigInt(total) !== length)
    return fail("DIGEST_MISMATCH", `span tree yielded ${total} bytes for a ${length}-byte range`);
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return { ok: true, value: out };
}

type BodyReader = {
  read(): Promise<{ done: boolean; value?: Uint8Array }>;
  cancel(): Promise<void>;
};

/**
 * @internal Read a response body, refusing more than `max` bytes while reading (never trusting content-length alone).
 */
export async function boundedBody(
  res: { body?: unknown; arrayBuffer(): Promise<ArrayBuffer> },
  max: bigint,
  /** Wraps each read (an idle timeout between chunks); the reader is cancelled if it throws. */
  eachRead: <T>(p: Promise<T>) => Promise<T> = (p) => p,
): Promise<Uint8Array | "TOO_LARGE"> {
  const reader = (res.body as { getReader?: () => BodyReader } | undefined)?.getReader?.();
  if (!reader) {
    const all = new Uint8Array(await eachRead(res.arrayBuffer()));
    return BigInt(all.length) > max ? "TOO_LARGE" : all;
  }
  const parts: Uint8Array[] = [];
  let total = 0n;
  for (;;) {
    let next: { done: boolean; value?: Uint8Array };
    try {
      next = await eachRead(reader.read());
    } catch (e) {
      await reader.cancel().catch(() => {});
      throw e;
    }
    const { done, value } = next;
    if (done) break;
    if (!value) continue;
    total += BigInt(value.length);
    if (total > max) {
      await reader.cancel().catch(() => {});
      return "TOO_LARGE";
    }
    parts.push(value);
  }
  const out = new Uint8Array(Number(total));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** The global URL constructor, typed structurally (the portable core has no DOM types). */
const resolveUrl = (target: string, base: string): string | null => {
  const U = (globalThis as unknown as { URL?: new (u: string, b?: string) => { href: string } })
    .URL;
  try {
    return U ? new U(target, base).href : null;
  } catch {
    return null;
  }
};

interface Origin {
  protocol: string;
  hostname: string;
  port: string;
}
/** Scheme, hostname and effective port of an absolute URL via the WHATWG parser, or null. */
const originOf = (url: string): Origin | null => {
  const U = (globalThis as unknown as { URL?: new (u: string) => Origin }).URL;
  try {
    if (!U) return null;
    const u = new U(url);
    const port = u.port || (u.protocol === "https:" ? "443" : u.protocol === "http:" ? "80" : "");
    return { protocol: u.protocol, hostname: u.hostname.toLowerCase(), port };
  } catch {
    return null;
  }
};

/**
 * A redirect hop stays within a configured gateway iff it keeps the gateway's exact scheme and port and lands on
 * the gateway's host or a subdomain of it (a subdomain gateway such as `<cid>.ipfs.localhost:8080`).
 */
export const withinGateway = (gateway: Origin | null, target: Origin | null): boolean =>
  gateway !== null &&
  target !== null &&
  target.protocol === gateway.protocol &&
  target.port === gateway.port &&
  (target.hostname === gateway.hostname || target.hostname.endsWith(`.${gateway.hostname}`));

/** In browsers the page's own network policy applies and redirects are followed; elsewhere each hop is re-checked. */
const inBrowser = (): boolean =>
  typeof (globalThis as { document?: unknown }).document !== "undefined";

/** @internal The gateway policy in force for this client. */
export function gatewayPolicyOf(efs: Efs, allowOrigins?: readonly string[]): GatewayPolicy {
  const base: GatewayPolicy = {
    ipfs: efs.gateways.ipfs ?? DEFAULT_GATEWAYS.ipfs,
    arweave: efs.gateways.arweave ?? DEFAULT_GATEWAYS.arweave,
    swarm: efs.gateways.swarm ?? DEFAULT_GATEWAYS.swarm,
    allowSchemes: efs.gateways.allowSchemes ?? DEFAULT_GATEWAYS.allowSchemes,
    allowInsecureHttp: efs.gateways.allowInsecureHttp ?? false,
    allowPrivateHosts: efs.gateways.allowPrivateHosts ?? false,
    web3ChainId: efs.deployment.chainId,
  };
  if (!allowOrigins?.length) return base;
  const origins = allowOrigins.map((entry, i) => {
    const n = normalizeOrigin(entry, base);
    if (typeof n !== "string")
      // Named by index, never echoed: a refused entry may carry a token or a Swarm key (as normalizeGateway does).
      throw new EfsFault("MISUSE", `allowOrigins[${i}] ${n.refused}`);
    return n;
  });
  return { ...base, allowOrigins: origins };
}

/** @internal Blocked locations seen during one read: their advice, and the origins allowOrigins could unblock. */
export class Blocked {
  private readonly seen = new Map<string, string>();
  readonly origins: string[] = [];
  note(plan: { scheme: string; origin?: string; rule?: BlockRule }): void {
    const label = plan.origin ?? plan.scheme;
    if (!plan.rule || this.seen.has(label)) return;
    this.seen.set(label, blockAdvice(label, plan.scheme, plan.rule));
    if (plan.rule === "scheme" && plan.origin) this.origins.push(plan.origin);
  }
  /** The POLICY_BLOCKED reason: every blocked location and the exact option that would allow it. */
  reason(): Reason {
    return reason(
      "POLICY_BLOCKED",
      "never",
      `blocked by the gateway policy: ${[...this.seen.values()].join("; ")}`,
    );
  }
}

/** @internal */
export type FetchResponse = Awaited<ReturnType<FetchLike>>;

/**
 * @internal GET one candidate URL, with no cookies. Outside browsers, follow at most 5 redirects. A gateway the user
 * configured (even a local, plain-http one) keeps that trust for hops on its own scheme and port and its host or a
 * subdomain (a subdomain gateway); every other target is planned as a location of its own (its scheme must be allowed,
 * or its origin granted for this call). A carrier whose redirect rule is "none" follows no redirect at all, and a
 * stranger's location (`stranger`) follows no hop off its gateway: a 3xx is then a failed attempt (in browsers, which
 * cannot check a hop, `redirect: "error"`).
 */
export async function getChecked(
  fetchImpl: FetchLike,
  url: string,
  scheme: string,
  policy: GatewayPolicy,
  signal: AbortSignalLike | undefined,
  timeout: Promise<never>,
  sameOriginOnly = false,
  stranger = false,
): Promise<FetchResponse> {
  const carrier = carrierFor(scheme);
  const noRedirects = carrier?.redirects === "none";
  const follow = inBrowser();
  // Allowed only through allowOrigins: no other origin may ever see the request. A browser cannot be told "same
  // origin only", so it refuses every redirect; elsewhere each hop must keep the exact origin. A carrier with no
  // redirects: a browser errors on a 3xx, elsewhere it comes back as a failed response.
  const mode = follow ? (sameOriginOnly || noRedirects || stranger ? "error" : "follow") : "manual";
  const start = sameOriginOnly ? originOfUrl(url) : null;
  const get = (u: string) =>
    Promise.race([
      fetchImpl(u, {
        method: "GET",
        headers: {},
        redirect: mode,
        credentials: "omit",
        ...(signal ? { signal } : {}),
      }),
      timeout,
    ]);
  let res = await get(url);
  if (noRedirects) return res;
  const gateway = carrier?.redirects === "within-gateway" ? originOf(url) : null;
  const gatewayPolicy: GatewayPolicy = {
    ...policy,
    allowInsecureHttp: true,
    allowPrivateHosts: true,
  };
  for (let hop = 0; !follow && res.status >= 300 && res.status < 400 && hop < 5; hop++) {
    const next = res.headers.get("location");
    const target = next ? resolveUrl(next, url) : null;
    if (!target) break;
    if (start !== null && originOfUrl(target) !== start) break; // a granted origin never redirects elsewhere
    if (carriesEncryptedReference(target)) break; // never followed, even within a gateway: it carries a key
    const trusted = withinGateway(gateway, originOf(target));
    if (
      trusted
        ? checkHttpUrl(target, gatewayPolicy) !== "ok"
        : stranger || !offGatewayHopOk(target, policy)
    )
      break;
    res = await get(target);
  }
  return res;
}

/** An off-gateway hop is a location of its own: its scheme allowed (or its origin granted) and its host checked. */
const offGatewayHopOk = (target: string, policy: GatewayPolicy): boolean => {
  if (carriesEncryptedReference(target)) return false;
  const p = planLocator(target, policy);
  return p.ok && "urls" in p;
};

/** @internal The origin of a URL for attempt records (never the path or query). */
export const originLabel = (url: string, fallback: string): string =>
  /^[a-z]+:\/\/[^/?#]+/i.exec(url)?.[0] ?? fallback;

/** @internal A location to try, with how many redirects led to it. */
export interface QueuedLocation {
  loc: Location;
  uri: string;
  hops: number;
  /** An on-chain copy found through the digest list (no uri): read through the client's own RPC. */
  ledger?: { layout: "chunk" | "span"; root: RecordId };
  /** A location published by an author outside the Lens: no redirect off its gateway is followed. */
  stranger?: true;
}
/** @internal The file's locations in order; redirects are inserted right after the location that sent them. */
export const locationQueue = (file: OpenedFile): QueuedLocation[] =>
  file.locations.flatMap((loc) => (loc.uri ? [{ loc, uri: loc.uri, hops: 0 }] : []));

/** @internal How a web3:// location appears in attempts: its contract and chain, never its path. */
export const web3Label = (u: Web3Url): string => `web3://${u.address}:${u.chainId}`;

const MAX_REDIRECTS = 5;
/**
 * @internal Queue a 307's target right after the location that sent it. A relative target stays on the same
 * contract; any target is planned through the gateway policy like a location of its own.
 */
export function follow(
  queue: QueuedLocation[],
  at: number,
  location: string,
  from: Web3Url,
  loc: Location,
  hops: number,
  attempts: LocationAttempt[],
  label: string,
): void {
  if (hops >= MAX_REDIRECTS) {
    attempts.push({
      location: label,
      outcome: "FAILED",
      detail: `more than ${MAX_REDIRECTS} redirects`,
    });
    return;
  }
  const target = location.startsWith("/") ? `${web3Label(from)}${location}` : location;
  if (carriesEncryptedReference(target)) {
    // Never followed, never repeated: the target carries a decryption key.
    attempts.push({
      location: label,
      outcome: "FAILED",
      detail: "redirected to an encrypted Swarm reference, which is never read",
    });
    return;
  }
  attempts.push({
    location: label,
    outcome: "REDIRECTED",
    detail: target.split(/[?#]/)[0] ?? target,
  });
  queue.splice(at + 1, 0, { loc, uri: target, hops: hops + 1 });
}

/** @internal The verified bytes for a file's digest, if the byte cache holds them (re-checked; a bad entry is a miss). */
export async function cachedContent(efs: Efs, file: OpenedFile): Promise<Uint8Array | undefined> {
  const raw = await cacheGet(() => efs._internal.cache.bytes.get(file.sha256));
  return raw && BigInt(raw.length) === file.size && sha256(raw) === file.sha256.toLowerCase()
    ? raw
    : undefined;
}

/** @internal */
export async function fetchExternal(
  efs: Efs,
  file: OpenedFile,
  o: BytesOpts,
  /** checkRetrieval reads one location as it is: no cached bytes, no other locations. */
  internal: { cache?: boolean; siblings?: boolean } = {},
): Promise<{
  grade: ByteGrade;
  bytes?: Uint8Array;
  location?: Location;
  attempts: LocationAttempt[];
  reason?: Reason;
  blockedOrigins?: string[];
}> {
  const attempts: LocationAttempt[] = [];
  const scan = siblingScanOf(o.otherLocationsScan); // checked before any request, used only if the own location fails
  const blocked = new Blocked();
  const policy = gatewayPolicyOf(efs, o.allowOrigins);
  const max = o.maxBytes ?? efs.gateways.maxBytes ?? 50n * 1024n * 1024n;
  if (file.size > max)
    return {
      grade: "UNAVAILABLE",
      attempts,
      reason: reason("TOO_LARGE", "never", `file is ${file.size} bytes; limit ${max}`),
    };
  // Verified bytes already held for this digest: re-checked, then served with no request at all (so no policy is
  // involved: nobody learns anything from a cache hit).
  const hit = internal.cache === false ? undefined : await cachedContent(efs, file);
  if (hit) {
    attempts.push({ location: "cache", outcome: "VERIFIED" });
    return { grade: "VERIFIED", bytes: hit, location: { scheme: "cache" }, attempts };
  }
  const keep = (bytes: Uint8Array) =>
    cachePut(() => efs._internal.cache.bytes.put(file.sha256, bytes));
  const fetchImpl = efs._internal.fetch ?? (globalThis as { fetch?: FetchLike }).fetch;
  const timeoutMs = efs.gateways.timeoutMs ?? 10_000;
  let sawSupported = false;
  let lastBlocked: ByteGrade = "UNSUPPORTED_LOCATOR";
  const queue = locationQueue(file);
  let siblingsRead = internal.siblings === false || o.otherLocations === false;
  /**
   * How the read ends when nothing verifies: decided by the revision's own locations alone. Other locations are a
   * bonus: a stranger's wrong bytes never make the file MISMATCH, and an unreachable one never hides the option
   * that would unblock the file's own location (POLICY_BLOCKED).
   */
  let own: { attempts: number; sawSupported: boolean; lastBlocked: ByteGrade } | undefined;
  let otherNote = "";
  let siblingsUntil = Number.POSITIVE_INFINITY;
  const Ctl = (globalThis as { AbortController?: new () => ControllerLike }).AbortController;
  const outOfTime = (): void => {
    attempts.push({
      location: "digest-list",
      outcome: "FAILED",
      detail: `other locations stopped after ${(OTHER_LOCATIONS_TIMEOUTS * timeoutMs) / 1000} s`,
    });
  };
  /**
   * Run one read of another location within what is left of the pass's one deadline: past it, the read is aborted
   * and the pass stops. The revision's own locations run as they always have.
   */
  const withinBudget = async <T>(
    run: (opts: BytesOpts) => Promise<T>,
  ): Promise<T | "OUT_OF_TIME"> => {
    if (!own) return run(o);
    const left = siblingsUntil - Date.now();
    if (left <= 0) return "OUT_OF_TIME";
    const ctl = Ctl ? new Ctl() : undefined;
    const forward = (): void => ctl?.abort(o.signal?.reason);
    o.signal?.addEventListener("abort", forward, { once: true });
    let timer: unknown;
    let expired = false;
    try {
      return await Promise.race([
        run(ctl ? { ...o, signal: ctl.signal } : o),
        new Promise<"OUT_OF_TIME">((resolve) => {
          timer = setTimer(() => {
            expired = true;
            ctl?.abort(new Error("deadline"));
            resolve("OUT_OF_TIME");
          }, left);
        }),
      ]);
    } catch (e) {
      if (expired && !o.signal?.aborted) return "OUT_OF_TIME";
      throw e;
    } finally {
      clearTimer(timer);
      o.signal?.removeEventListener("abort", forward);
    }
  };
  for (let qi = 0; ; qi++) {
    if (qi >= queue.length) {
      // The revision's own location failed: other locations of the same bytes, through the digest list (siblings.ts).
      if (siblingsRead) break;
      siblingsRead = true;
      own = { attempts: attempts.length, sawSupported, lastBlocked };
      throwIfAborted(o.signal);
      const sib = await digestSiblings(efs, file, o, scan);
      if (!sib.ok)
        attempts.push({
          location: "digest-list",
          outcome: "FAILED",
          detail: sib.reason.detail ? `${sib.reason.code}: ${sib.reason.detail}` : sib.reason.code,
        });
      else {
        if (sib.note) otherNote = sib.note;
        // Never a location this read already tried (its own, or a redirect's target), compared by the spelling a
        // reader requests (a carrier's one spelling; any other locator as written, never decoded).
        const tried = new Set(queue.map((q) => sameKey(q.uri)).filter((u) => u !== ""));
        for (const x of sib.siblings) {
          if (x.loc.uri && tried.has(sameKey(x.loc.uri))) continue;
          if (x.loc.uri) tried.add(sameKey(x.loc.uri));
          queue.push({
            loc: x.loc,
            uri: x.loc.uri ?? "",
            hops: 0,
            ...(x.ledger ? { ledger: x.ledger } : {}),
            ...(x.stranger ? { stranger: true as const } : {}),
          });
        }
        // One deadline for all of them, so a list of slow strangers can't hold a read for minutes.
        siblingsUntil = Date.now() + OTHER_LOCATIONS_TIMEOUTS * timeoutMs;
      }
      if (qi >= queue.length) break;
    }
    if (own && Date.now() >= siblingsUntil) {
      outOfTime();
      break;
    }
    const { loc, uri, hops, ledger, stranger } = queue[qi] as QueuedLocation;
    if (ledger) {
      sawSupported = true;
      const copy = await withinBudget((opts) =>
        readRange(
          efs,
          { ...file, layout: ledger.layout, root: ledger.root, locations: [loc] },
          { offset: 0n, length: file.size },
          opts,
        ),
      );
      if (copy === "OUT_OF_TIME") {
        outOfTime();
        break;
      }
      if (
        copy.grade === "VERIFIED" &&
        copy.bytes &&
        BigInt(copy.bytes.length) === file.size &&
        sha256(copy.bytes) === file.sha256
      ) {
        attempts.push({ location: "ledger", outcome: "VERIFIED" });
        await keep(copy.bytes);
        return { grade: "VERIFIED", bytes: copy.bytes, location: loc, attempts };
      }
      attempts.push({
        location: "ledger",
        outcome: copy.grade === "MISMATCH" ? "MISMATCH" : "FAILED",
        ...(copy.reason ? { detail: copy.reason.code } : {}),
      });
      continue;
    }
    const plan = planLocator(uri, policy);
    if (!plan.ok) {
      attempts.push({
        location: plan.origin ?? loc.scheme,
        outcome: "FAILED",
        detail: plan.detail ? `${plan.why}: ${plan.detail}` : plan.why,
      });
      if (plan.why === "POLICY_BLOCKED") {
        lastBlocked = "POLICY_BLOCKED";
        if (!own) blocked.note(plan);
      }
      continue;
    }
    sawSupported = true;
    if ("inline" in plan) {
      if (sha256(plan.inline) === file.sha256 && BigInt(plan.inline.length) === file.size) {
        attempts.push({ location: "data", outcome: "VERIFIED" });
        return { grade: "VERIFIED", bytes: plan.inline, location: loc, attempts };
      }
      attempts.push({ location: "data", outcome: "MISMATCH" });
      continue;
    }
    if ("web3" in plan) {
      throwIfAborted(o.signal);
      const label = web3Label(plan.web3);
      const out = await withinBudget((opts) =>
        readWeb3(efs, plan.web3, { size: file.size, max }, opts),
      );
      if (out === "OUT_OF_TIME") {
        outOfTime();
        break;
      }
      if (out.kind === "REDIRECT") {
        follow(queue, qi, out.location, plan.web3, loc, hops, attempts, label);
        continue;
      }
      if (out.kind === "FAILED") {
        attempts.push({ location: label, outcome: out.outcome, detail: out.detail });
        continue;
      }
      if (BigInt(out.bytes.length) === file.size && sha256(out.bytes) === file.sha256) {
        attempts.push({ location: label, outcome: "VERIFIED" });
        await keep(out.bytes);
        return { grade: "VERIFIED", bytes: out.bytes, location: loc, attempts };
      }
      attempts.push({ location: label, outcome: "MISMATCH" });
      continue;
    }
    let spent = false;
    for (const url of plan.urls) {
      throwIfAborted(o.signal);
      const origin = originLabel(url, plan.scheme);
      if (!fetchImpl) {
        attempts.push({ location: origin, outcome: "FAILED", detail: "no fetch implementation" });
        continue;
      }
      // Another location's gateway gets what is left of the pass's deadline, never a fresh full timeout.
      const budget = own ? Math.min(timeoutMs, siblingsUntil - Date.now()) : timeoutMs;
      if (budget <= 0) {
        spent = true;
        break;
      }
      // One controller per attempt, aborted on timeout or by the caller: a timed-out request never keeps downloading.
      const ctl = Ctl ? new Ctl() : undefined;
      const forward = (): void => ctl?.abort(o.signal?.reason);
      o.signal?.addEventListener("abort", forward, { once: true });
      let timer: unknown;
      try {
        const timeout = new Promise<never>((_, reject) => {
          timer = setTimer(() => {
            ctl?.abort(new Error("timeout"));
            reject(new Error("timeout"));
          }, budget);
        });
        const res = await getChecked(
          fetchImpl,
          url,
          plan.scheme,
          policy,
          ctl?.signal ?? o.signal,
          timeout,
          plan.originGrant === true,
          stranger === true,
        );
        if (!res.ok) {
          attempts.push({ location: origin, outcome: "FAILED", detail: `HTTP ${res.status}` });
          continue;
        }
        // A declared Content-Length is never compared with the cap: under Content-Encoding it is the compressed size,
        // which can exceed a file at the cap. The file's own size is within the cap (checked above), and the body is
        // read at most one byte past it.
        // The headers came within the attempt's timeout. The body may take longer: as checkRetrieval and a stream do,
        // `timeoutMs` bounds each gap between chunks, so a slow but steady gateway that verified when the location was
        // published reads back too (one timer over headers and body made a file that takes over 10 s to download
        // verify, land on chain, and then never read). Another location's read still stops at the pass's deadline.
        clearTimer(timer);
        const idle = async <T>(p: Promise<T>): Promise<T> => {
          const limit = own ? Math.min(timeoutMs, siblingsUntil - Date.now()) : timeoutMs;
          let t: unknown;
          try {
            return await Promise.race([
              p,
              new Promise<never>((_, reject) => {
                t = setTimer(
                  () => {
                    ctl?.abort(new Error("timeout"));
                    reject(new Error("timeout"));
                  },
                  Math.max(0, limit),
                );
              }),
            ]);
          } finally {
            clearTimer(t);
          }
        };
        // Never more than the file: a longer body stops at once (a wrong answer, never a download of maxBytes).
        const bytes = await boundedBody(res, file.size, idle);
        if (bytes === "TOO_LARGE") {
          attempts.push({ location: origin, outcome: "MISMATCH", detail: "longer than the file" });
          continue;
        }
        if (BigInt(bytes.length) === file.size && sha256(bytes) === file.sha256) {
          attempts.push({ location: origin, outcome: "VERIFIED" });
          await keep(bytes);
          return { grade: "VERIFIED", bytes, location: loc, attempts };
        }
        attempts.push({ location: origin, outcome: "MISMATCH" }); // fail over: a hostile first gateway never wins
      } catch (e) {
        if (o.signal?.aborted)
          throw new EfsFault("ABORTED", "aborted by the caller", { cause: o.signal.reason });
        attempts.push({
          location: origin,
          outcome: "FAILED",
          detail: e instanceof Error ? e.message : "fetch failed",
        });
      } finally {
        clearTimer(timer);
        o.signal?.removeEventListener("abort", forward);
        // Done with this attempt whatever it gave: a refused answer's unread body never keeps its request (and, in
        // Node, its socket) open. After a whole body was read this changes nothing.
        ctl?.abort(new Error("attempt over"));
      }
    }
    if (spent) {
      outOfTime();
      break;
    }
  }
  const ownAttempts = own ? attempts.slice(0, own.attempts) : attempts;
  const ownSupported = own ? own.sawSupported : sawSupported;
  const ownBlocked = own ? own.lastBlocked : lastBlocked;
  const also = otherNote ? `; other locations: ${otherNote}` : "";
  if (!ownSupported)
    return ownBlocked === "POLICY_BLOCKED"
      ? {
          grade: ownBlocked,
          attempts,
          reason: withDetail(blocked.reason(), also),
          blockedOrigins: blocked.origins,
        }
      : {
          grade: ownBlocked,
          attempts,
          ...(also ? { reason: reason("UNSUPPORTED_PROFILE", "never", also.slice(2)) } : {}),
        };
  const anyMismatch = ownAttempts.some((a) => a.outcome === "MISMATCH");
  return {
    grade: anyMismatch ? "MISMATCH" : "UNAVAILABLE",
    attempts,
    reason: also
      ? reason(anyMismatch ? "DIGEST_MISMATCH" : "GATEWAY_UNAVAILABLE", "transient", also.slice(2))
      : reason(anyMismatch ? "DIGEST_MISMATCH" : "GATEWAY_UNAVAILABLE", "transient"),
    ...(blocked.origins.length ? { blockedOrigins: blocked.origins } : {}),
  };
}

/** Other locations get this many timeouts in all (one deadline for the whole pass). */
const OTHER_LOCATIONS_TIMEOUTS = 6;

/** A reason with more words after its detail. */
const withDetail = (r: Reason, more: string): Reason =>
  more ? { ...r, detail: `${r.detail ?? r.code}${more}` } : r;

/** How a location is compared with the ones a read already tried: a carrier's one spelling, else as written. */
const sameKey = (uri: string): string => {
  if (uri === "") return "";
  const scheme = uri.slice(0, Math.max(0, uri.indexOf(":"))).toLowerCase();
  return carrierFor(scheme) ? (canonicalLocator(uri) ?? uri) : uri;
};

interface ControllerLike {
  signal: AbortSignalLike;
  abort(reason?: unknown): void;
}

/** Read [offset, offset + length) of an opened file, verified. */
export async function readRange(
  efs: Efs,
  file: OpenedFile,
  range: { offset: bigint; length: bigint },
  o: BytesOpts = {},
): Promise<ByteRangeResult> {
  openedOf(file, "file");
  const reads = spanReadsOf(o);
  const { offset } = range;
  if (offset < 0n || range.length < 0n)
    throw new EfsFault("MISUSE", "offset and length must be non-negative");
  const length =
    offset >= file.size
      ? 0n
      : range.length > file.size - offset
        ? file.size - offset
        : range.length;
  const base = { kind: "efs.bytes.range" as const, offset, length };
  const cap = o.maxBytes ?? efs.gateways.maxBytes ?? 50n * 1024n * 1024n;
  if (length > cap) {
    return {
      ...base,
      grade: "UNAVAILABLE",
      attempts: [],
      reason: reason("TOO_LARGE", "never", `range is ${length} bytes; limit ${cap}`),
      evidence: { attempts: [], requests: 0 },
    };
  }
  if (file.layout === "inline") {
    const bytes = (file.inline ?? new Uint8Array()).slice(Number(offset), Number(offset + length));
    return {
      ...base,
      grade: "VERIFIED",
      bytes,
      location: { scheme: "ledger" },
      attempts: [{ location: "ledger", outcome: "VERIFIED" }],
      evidence: { attempts: [], requests: 0 },
    };
  }
  if (file.layout === "chunk" || file.layout === "span") {
    const pin = await efs.at("latest", o);
    if (pin.status !== "VERIFIED") {
      return {
        ...base,
        grade: "UNKNOWN",
        attempts: [],
        reason: pin.status === "UNKNOWN" ? pin.reason : reason("NOT_VERIFIED_DEPLOYMENT", "never"),
        evidence: pin.evidence,
      };
    }
    const ctx: Ctx = { efs, requests: pin.evidence.requests };
    const r = await onEndpoint(
      efs._internal.pool,
      (s) => spanRange(ctx, s, pin.basis, file.root as Hex, offset, length, reads),
      o,
    );
    const evidence = {
      attempts: [...pin.evidence.attempts, ...r.attempts],
      requests: ctx.requests,
    };
    if (!r.ok) {
      const grade: ByteGrade = r.reason.code === "DIGEST_MISMATCH" ? "MISMATCH" : "UNKNOWN";
      return {
        ...base,
        grade,
        attempts: [{ location: "ledger", outcome: grade === "MISMATCH" ? "MISMATCH" : "FAILED" }],
        reason: r.reason,
        evidence,
      };
    }
    // A full read also checks the author's whole-file sha256 claim (a span root id already commits to every chunk).
    if (offset === 0n && length === file.size && sha256(r.value) !== file.sha256) {
      return {
        ...base,
        grade: "MISMATCH",
        attempts: [{ location: "ledger", outcome: "MISMATCH" }],
        reason: reason(
          "DIGEST_MISMATCH",
          "never",
          "whole-file sha256 claim does not match the span tree",
        ),
        evidence,
      };
    }
    return {
      ...base,
      grade: "VERIFIED",
      bytes: r.value,
      location: { scheme: "ledger" },
      attempts: [{ location: "ledger", outcome: "VERIFIED" }],
      evidence,
    };
  }
  if (file.layout === "external" || file.layout === "remote") {
    const got = await fetchExternal(efs, file, o);
    const evidence = { attempts: [], requests: 0 };
    if (got.grade !== "VERIFIED" || !got.bytes)
      return {
        ...base,
        grade: got.grade,
        attempts: got.attempts,
        ...(got.reason ? { reason: got.reason } : {}),
        ...(got.blockedOrigins?.length ? { blockedOrigins: got.blockedOrigins } : {}),
        evidence,
      };
    return {
      ...base,
      grade: "VERIFIED",
      bytes: got.bytes.slice(Number(offset), Number(offset + length)),
      ...(got.location ? { location: got.location } : {}),
      attempts: got.attempts,
      evidence,
    };
  }
  return {
    ...base,
    grade: "UNAVAILABLE",
    attempts: [],
    reason: reason(
      "GATEWAY_UNAVAILABLE",
      "transient",
      "no location is known for this content yet (digest-index lookup comes later)",
    ),
    evidence: { attempts: [], requests: 0 },
  };
}

/** Read the whole file, verified, bounded by maxBytes. */
export async function readBytes(
  efs: Efs,
  file: OpenedFile,
  o: BytesOpts = {},
): Promise<ByteRangeResult> {
  openedOf(file, "file");
  const max = o.maxBytes ?? efs.gateways.maxBytes ?? 50n * 1024n * 1024n;
  if (file.size > max) {
    return {
      kind: "efs.bytes.range",
      offset: 0n,
      length: 0n,
      grade: "UNAVAILABLE",
      attempts: [],
      reason: reason("TOO_LARGE", "never", `file is ${file.size} bytes; limit ${max}`),
      evidence: { attempts: [], requests: 0 },
    };
  }
  return readRange(efs, file, { offset: 0n, length: file.size }, o);
}
