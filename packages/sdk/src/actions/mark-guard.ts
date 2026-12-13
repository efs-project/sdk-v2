// SPDX-License-Identifier: MIT
// A save can span publications. A later placement must check the post-mark
// head the earlier publication actually created, not whatever is current
// when the wallet wakes up. Only the admission ordinal was unknown at review.
import { decodeFunctionResult, encodeFunctionData } from "viem";
import { callsAt } from "../chain/basis.js";
import { onEndpoint, type Step } from "../chain/pool.js";
import type { Efs } from "../client.js";
import { type CallOpts, EfsFault, reason } from "../core/errors.js";
import { type Hex, lower, ZERO_WORD } from "../core/hex.js";
import { ledgerReadsAbi } from "../generated/abis.js";
import { ACTION, PURPOSES } from "../generated/constants.js";
import { keyPrincipal, positionKey } from "../protocol/keys.js";
import { chainStatus } from "../protocol/status.js";
import { headSnapshotHash, type PartGuardHead, usesFolderMarks } from "./guard.js";
import type { SequencePart, SequenceRecord } from "./journal.js";
import { actionsHash, missingUnpinReview } from "./plan.js";

/** Old create/link journals could cut a walk without carrying its dependencies.
 * Reconciliation remains available; don't resume those placements automatically. */
export function checkWalkVersion({ parts, partsHash }: SequenceRecord): void {
  let legacyMark = false;
  for (const part of parts) {
    if (!part.committed && (missingUnpinReview(part) || (part.unpinAt && partsHash === undefined)))
      throw new EfsFault(
        "RECORD_DAMAGED",
        "this save cannot verify the folder release; reconcile and review it again",
      );
    if (
      partsHash === undefined &&
      (part.guard?.some((h) => h.afterMark) ||
        part.effects.some((e) => e.code === "folders.mark" && e.args["walk"] === "1"))
    )
      throw new EfsFault(
        "RECORD_DAMAGED",
        "a save with automatic folder marks must have its parts hash",
      );
    if (
      legacyMark &&
      !part.committed &&
      part.effects.some((e) => e.code === "files.create" || e.code === "files.link") &&
      part.actions.some((a) => a.kind === ACTION.BIND && a.purpose === PURPOSES.folder)
    )
      throw new EfsFault(
        "RECORD_DAMAGED",
        "this older save cannot verify its earlier folder marks; reconcile and replan",
      );
    // A separately planned explicit folder operation ends at its own last
    // part. A pre-fix automatic mark can precede its entry in the same save.
    if (
      part.effects.some(
        (e) =>
          e.code === "folders.mark" &&
          e.args["walk"] === undefined &&
          e.args["kind"] === String(ACTION.BIND) &&
          Number(e.args["part"]) < Number(e.args["parts"]),
      )
    )
      legacyMark = true;
  }
}

function unavailable(detail: string) {
  return {
    ok: false,
    retryElsewhere: true,
    reason: reason("RPC_ERROR", "transient", detail),
  } as const;
}

/** Resolve only a copy. Keep the template unchanged for partsHash, retries and reorgs. */
export async function resolveMarkGuard(
  efs: Efs,
  r: SequenceRecord,
  i: number,
  o: CallOpts,
): Promise<Step<SequencePart>> {
  const part = r.parts[i] as SequencePart;
  const reads = part.guard?.filter((h) => h.afterMark);
  if (!reads?.length) return { ok: true, value: part };
  const me = keyPrincipal(r.account);
  const positions = new Set<Hex>();
  for (const h of reads) {
    const a = part.actions[h.action];
    if (
      h.principal !== me ||
      h.term !== "twoWords" ||
      h.expected !== ZERO_WORD ||
      !usesFolderMarks(a) ||
      positions.has(h.position)
    )
      throw new EfsFault("RECORD_DAMAGED", "invalid placement dependency");
    positions.add(h.position);
  }
  // Look up by issuer + position, not by part numbers: unrelated units may have been re-cut.
  const sources = new Map<SequencePart, Map<Hex, number>>();
  const found = new Set<Hex>();
  for (const p of r.parts.slice(0, i)) {
    for (const [j, a] of p.actions.entries()) {
      if (a.purpose !== PURPOSES.childMark) continue;
      const pos = positionKey(a.purpose, a.subject, a.role);
      if (!positions.has(pos)) continue;
      if (
        found.has(pos) ||
        a.kind !== ACTION.BIND ||
        a.target !== a.role ||
        !p.guard?.some(
          (h) =>
            h.action === j &&
            h.principal === me &&
            h.position === pos &&
            !h.afterMark &&
            h.term === "written",
        )
      )
        throw new EfsFault("RECORD_DAMAGED", "expected a single guarded mark for this child");
      if (!p.committed || p.reorged || !p.planId || !p.publication)
        return unavailable("earlier folder mark is not confirmed");
      const indexes = sources.get(p) ?? new Map<Hex, number>();
      indexes.set(pos, j);
      sources.set(p, indexes);
      found.add(pos);
    }
  }
  if (found.size !== positions.size)
    throw new EfsFault("RECORD_DAMAGED", "missing earlier mark for this placement");

  const pin = await efs.at("latest", o);
  if (pin.status !== "VERIFIED")
    return {
      ok: false,
      retryElsewhere: false,
      reason: pin.status === "UNKNOWN" ? pin.reason : reason("NOT_VERIFIED_DEPLOYMENT", "never"),
    };
  if (pin.basis.reorgedSince)
    return {
      ok: false,
      retryElsewhere: false,
      reason: reason("REORGED", "transient", "reconcile the earlier folder marks"),
    };
  const d = efs.deployment;
  const producers = [...sources];
  const calls = producers.map(([p]) => ({
    to: d.readers.ledgerReads,
    data: encodeFunctionData({
      abi: ledgerReadsAbi,
      functionName: "evidence",
      args: [d.ledger, p.publication as bigint],
    }),
  }));
  const result = await onEndpoint(
    efs._internal.pool,
    async (s): Promise<Step<SequencePart>> => {
      const outs = await callsAt(s, pin.basis, calls);
      const snapshots = new Map<Hex, Hex>();
      for (const [index, [p, indexes]] of producers.entries()) {
        const out = outs[index];
        if (!out?.ok)
          return out
            ? { ok: false, retryElsewhere: true, reason: out.reason }
            : unavailable("missing publication evidence");
        if (p.committedAt && pin.basis.blockNumber < p.committedAt.blockNumber)
          return unavailable("read fell behind the earlier folder mark");
        try {
          const [st, ev] = decodeFunctionResult({
            abi: ledgerReadsAbi,
            functionName: "evidence",
            data: out.result as Hex,
          });
          if (
            chainStatus(st) !== "PRESENT" ||
            lower(ev.principalId) !== me ||
            lower(ev.intentDigest) !== p.planId ||
            lower(ev.actionsHash) !== actionsHash(p.actions) ||
            ev.leafCount !== p.actions.length ||
            ev.firstAdmission <= 0n
          )
            return unavailable("evidence does not confirm this save's earlier folder marks");
          for (const [pos, j] of indexes) {
            const a = p.actions[j];
            if (a)
              snapshots.set(
                pos,
                headSnapshotHash(
                  1,
                  a.expectedRevision + 1n,
                  ev.firstAdmission + BigInt(j),
                  a.target,
                ),
              );
          }
        } catch {
          return unavailable("invalid folder mark evidence");
        }
      }
      const guard: PartGuardHead[] = [];
      for (const h of part.guard ?? []) {
        if (!h.afterMark) {
          guard.push(h);
          continue;
        }
        const expected = snapshots.get(h.position);
        if (!expected) return unavailable("missing committed folder mark");
        const { afterMark: _, ...head } = h;
        guard.push({ ...head, expected });
      }
      return { ok: true, value: { ...part, guard } };
    },
    o,
  );
  return result.ok ? result : { ...result, retryElsewhere: false };
}
