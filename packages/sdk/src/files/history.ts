// SPDX-License-Identifier: MIT
// A file's revision history (v1 parity gap #12): from one revision, follow its parent links (OpenedFile.parent, the
// parent word of a files-child/1 edit) back to the file's first revision, newest first, at one block. One parent chain
// only: other authors' edits from the same base are siblings, not this revision's history (fileVersions lists every
// author's version).
import type { Basis, Step } from "../chain/pool.js";
import { onEndpoint } from "../chain/pool.js";
import type { Efs } from "../client.js";
import { type CallOpts, misuse, type Reason, reason } from "../core/errors.js";
import type { PrincipalId, RecordId, SubjectId } from "../core/hex.js";
import {
  type Ctx,
  descriptorRefusals,
  type Evidence,
  type OpenedFile,
  type RevisionOpen,
  type RevisionRef,
  resolveRevision,
} from "./bytes.js";
import { publishersAt } from "./publisher.js";
import { revisionRefOf } from "./refs.js";

/**
 * The largest `max` revisionHistory accepts (MISUSE above; default 32): a bound per call, not on the history; pass
 * `next` to continue.
 */
export const MAX_HISTORY_PAGE = 100;

/** revisionHistory's options: `max`, and the call options every read takes. */
export interface HistoryOpts extends CallOpts {
  /**
   * The most revisions to read in this call, 1 to MAX_HISTORY_PAGE (default 32): a bound per call, not on the history;
   * pass `next` to continue.
   */
  max?: number;
}

/**
 * How much of the chain a page holds. COMPLETE: it reaches the file's first revision (one with no parent). PARTIAL
 * "MORE_PAGES": `max` revisions were read and there is an older one, named by `next`; read on with another call. PARTIAL
 * "UNREADABLE": the walk stopped at `revision`, a parent the chain admitted that this SDK can't open (`reason`, e.g.
 * "encrypted content is not supported in 0.1", retry "never"): the revisions listed are real, older ones are not read,
 * and there is no `next`. The same shape as FolderCoverage.
 */
export type HistoryCoverage =
  | { state: "COMPLETE" }
  | { state: "PARTIAL"; why: "MORE_PAGES" }
  | { state: "PARTIAL"; why: "UNREADABLE"; revision: RecordId; reason: Reason };

/** What revisionHistory read: PRESENT with the revisions, newest first, or why the start revision could not be read. */
export type RevisionHistory =
  | {
      kind: "efs.history";
      status: "PRESENT";
      /** Newest first: the start revision, then its parent, and so on, all read at `basis`. */
      revisions: readonly OpenedFile[];
      coverage: HistoryCoverage;
      /** The next older revision, when coverage is PARTIAL "MORE_PAGES": pass it back as the start to continue. */
      next?: RevisionRef;
      basis: Basis;
      evidence: Evidence;
    }
  | {
      kind: "efs.history";
      /**
       * The start revision itself could not be opened (the status openFile gives it), or no endpoint read the chain
       * through (UNKNOWN, e.g. RPC_ERROR when a parent the chain admitted is missing on every endpoint).
       */
      status: Exclude<RevisionOpen["status"], "PRESENT">;
      reason?: Reason;
      basis?: Basis;
      evidence: Evidence;
    };

/** One endpoint's walk: the revisions read and the next older id, or why the start revision did not open. */
type Walk =
  | {
      revisions: OpenedFile[];
      next?: RecordId;
      unreadable?: { revision: RecordId; reason: Reason };
    }
  | { first: Exclude<RevisionOpen, { status: "PRESENT" }> };

/**
 * A file's revision history from `from`: that revision, then the revision it was edited from (OpenedFile.parent), and
 * so on to the file's first revision, newest first, every one read at one block (one pin, one endpoint), up to `max`.
 *
 * It follows ONE parent chain, the one `from` names. Other authors' edits of the same base, and that base's other
 * descendants, are not this revision's history: use fileVersions for every author's version of the file.
 *
 * Each revision is opened as openFile opens `{ kind: "revision", recordId, file }`, so `author` is null (a revision
 * record does not say who saved it). The start revision must belong to `from.file` when it is given (otherwise the
 * result is INVALID, as openFile's); without it, the start revision's own file word names the file.
 *
 * The chain admits an edit only when its parent is an existing revision of the same file (FilesChildRule: parent ==
 * refs[0], and the parent's file word), so a missing parent is the endpoint's fault, never the data's: the walk moves
 * to the next endpoint, and is UNKNOWN when none reads it. A PRESENT page is never cut short by a broken link.
 *
 * A parent that exists but that 0.1 can't open (its descriptor is encrypted content, or of a Type this client doesn't
 * know) is the data's, not the endpoint's: the page ends there, PARTIAL "UNREADABLE" with that revision and its reason.
 *
 * `from` is a RevisionRef: revisionOf(opened) makes one from an OpenedFile, and a page's `next` is one.
 *
 * MISUSE: `from` not a RevisionRef (a bare id or an open result included), or `max` not a whole number from 1 to
 * MAX_HISTORY_PAGE.
 */
export async function revisionHistory(
  efs: Efs,
  from: RevisionRef,
  o: HistoryOpts = {},
): Promise<RevisionHistory> {
  const start = revisionRefOf(from, "from");
  const max = o.max ?? 32;
  if (!Number.isInteger(max) || max < 1 || max > MAX_HISTORY_PAGE)
    throw misuse(`max must be 1 to ${MAX_HISTORY_PAGE}`);
  const pin = await efs.at("latest", o);
  const ctx: Ctx = { efs, requests: pin.evidence.requests };
  if (pin.status !== "VERIFIED")
    return {
      kind: "efs.history",
      status: "UNKNOWN",
      reason: pin.status === "UNKNOWN" ? pin.reason : reason("NOT_VERIFIED_DEPLOYMENT", "never"),
      evidence: pin.evidence,
    };
  const basis = pin.basis;
  const r = await onEndpoint<Walk>(
    efs._internal.pool,
    async (s) => {
      const revisions: OpenedFile[] = [];
      // Every revision's publisher, in one batch at this block (files/publisher.ts): a failed read fails the walk.
      const published = async (): Promise<Step<OpenedFile[]>> => {
        const got = await publishersAt(
          efs,
          s,
          basis,
          revisions.map((v) => ({ id: v.revision })),
          () => {
            ctx.requests += 1;
          },
        );
        if (!got.ok) return got;
        return {
          ok: true,
          value: revisions.map((v, i) => ({
            ...v,
            revisionPublisher: got.value[i] as PrincipalId,
          })),
        };
      };
      let id: RecordId | undefined = start.recordId;
      let file: SubjectId | undefined = start.file;
      while (id !== undefined && revisions.length < max) {
        // each publisher is read below, all in one batch at this block
        const step = await resolveRevision(ctx, s, basis, id, file, null, false);
        if (!step.ok) return step;
        const v = step.value;
        if (v.status !== "PRESENT") {
          if (!revisions.length) return { ok: true, value: { first: v } };
          // Hash-checked data the chain admitted, whose descriptor 0.1 can't open: the history stops here, as it is.
          if (v.status === "INVALID" && v.reason && descriptorRefusals.has(v.reason)) {
            const done = await published();
            if (!done.ok) return done;
            return {
              ok: true,
              value: { revisions: done.value, unreadable: { revision: id, reason: v.reason } },
            };
          }
          return {
            ok: false,
            retryElsewhere: true,
            reason: reason(
              "RPC_ERROR",
              "transient",
              `a parent the chain admitted reads ${v.status} on this endpoint`,
            ),
          };
        }
        revisions.push(v.file);
        file = v.file.file;
        id = v.file.parent;
      }
      const done = await published();
      if (!done.ok) return done;
      return {
        ok: true,
        value: id === undefined ? { revisions: done.value } : { revisions: done.value, next: id },
      };
    },
    o,
  );
  const evidence: Evidence = {
    attempts: [...pin.evidence.attempts, ...r.attempts],
    requests: ctx.requests,
  };
  if (!r.ok) return { kind: "efs.history", status: "UNKNOWN", reason: r.reason, basis, evidence };
  const w = r.value;
  if ("first" in w)
    return {
      kind: "efs.history",
      status: w.first.status,
      ...(w.first.reason ? { reason: w.first.reason } : {}),
      basis,
      evidence,
    };
  const file = w.revisions[0]?.file;
  return {
    kind: "efs.history",
    status: "PRESENT",
    revisions: w.revisions,
    coverage: w.unreadable
      ? { state: "PARTIAL", why: "UNREADABLE", ...w.unreadable }
      : w.next === undefined
        ? { state: "COMPLETE" }
        : { state: "PARTIAL", why: "MORE_PAGES" },
    ...(w.next !== undefined
      ? { next: { kind: "revision", recordId: w.next, ...(file ? { file } : {}) } }
      : {}),
    basis,
    evidence,
  };
}
