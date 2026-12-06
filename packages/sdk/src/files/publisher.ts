// SPDX-License-Identifier: MIT
// Who first published a record (PM 2026-12-06): a revision's publisher, which differs from `author` (whose HEAD
// decided the view) once someone adopts another's revision (BIND(HEAD, file, 0 → their revision), no PUBLISH). The
// chain has no one read for it: the record header's firstAdmission, then LedgerReads.admission(firstAdmission) for its
// publication, then LedgerReads.evidence(publication) for the principal. Every call is pinned to the read's basis
// block (callsAt), so the publisher is the one at the same block as the revision it describes, never a mixed view.
// A periphery batch read (recordPublisher(ledger, ids[])) would make it one call: logged for a later contracts batch.
//
// Read fresh on every open, never cached (PM 2026-12-06 allowed a cache only once final): SDK 0.1 reads pin "latest",
// the client's finalized floor is raised only by "finalized" pins, and the chain names no admission block without a
// fourth chained read (LedgerViews.publication), so a cache kept to that rule would never fill.
import { callsAt } from "../chain/basis.js";
import type { Basis, Session, Step } from "../chain/pool.js";
import type { Efs } from "../client.js";
import { type Hex, lower, type PrincipalId } from "../core/hex.js";
import { ledgerReadsAbi } from "../generated/abis.js";
import { chainStatus } from "../protocol/status.js";
import { badReply, callOf, decoded, wrongReply } from "./siblings.js";

/**
 * @internal The principal that first published each record, at `basis`. `firstAdmission` is the record header's,
 * where the caller already read it at this basis (absent: read here). Every id must be a record PRESENT at the basis;
 * a reply that says otherwise, or does not decode, is the endpoint's fault (the read moves on), so a caller never
 * gets a partial answer: all of them or a failed step.
 */
export async function publishersAt(
  efs: Efs,
  s: Session,
  basis: Basis,
  records: readonly { id: Hex; firstAdmission?: bigint | undefined }[],
  /** Called once per batched round trip sent (a caller's request count). */
  onRound: () => void = () => {},
): Promise<Step<PrincipalId[]>> {
  const d = efs.deployment;
  const out: (PrincipalId | undefined)[] = records.map(() => undefined);
  const todo = records.map((r, i) => ({ ...r, i }));
  if (todo.length === 0) return { ok: true, value: [] };
  const at = basis.blockHash;

  // 1. The first admission, where the caller has none (a body from the verified record cache carries no header).
  const firsts: bigint[] = todo.map((r) => r.firstAdmission ?? -1n);
  const unknown = todo.map((r, k) => ({ id: r.id, k })).filter((r) => (firsts[r.k] as bigint) < 0n);
  if (unknown.length) {
    onRound();
    const headers = await callsAt(
      s,
      at,
      unknown.map((r) =>
        callOf(d.readers.ledgerReads, ledgerReadsAbi, "recordHeader", [d.ledger, r.id]),
      ),
    );
    for (let j = 0; j < unknown.length; j++) {
      const h = decoded<[number, { firstAdmission: bigint }]>(
        ledgerReadsAbi,
        "recordHeader",
        headers[j],
      );
      if (!h.ok) return h;
      if (chainStatus(h.value[0]) !== "PRESENT" || BigInt(h.value[1].firstAdmission) === 0n)
        return wrongReply("recordHeader (a record read PRESENT at this block is not)");
      firsts[(unknown[j] as { k: number }).k] = BigInt(h.value[1].firstAdmission);
    }
  }

  // 2. Each first admission's publication. It must be a PUBLISH admission of this very record.
  onRound();
  const rows = await callsAt(
    s,
    at,
    firsts.map((a) => callOf(d.readers.ledgerReads, ledgerReadsAbi, "admission", [d.ledger, a])),
  );
  const publications: bigint[] = [];
  for (let k = 0; k < todo.length; k++) {
    const row = decoded<[number, { kind: number; publication: bigint; a: Hex }]>(
      ledgerReadsAbi,
      "admission",
      rows[k],
    );
    if (!row.ok) return row;
    const [st, rr] = row.value;
    if (
      chainStatus(st) !== "PRESENT" ||
      (Number(rr.kind) !== 1 && Number(rr.kind) !== 2) ||
      lower(rr.a) !== lower((todo[k] as { id: Hex }).id)
    )
      return wrongReply("admission (a record's first admission is not its PUBLISH)");
    publications.push(BigInt(rr.publication));
  }

  // 3. Each publication's evidence: the principal that published it.
  onRound();
  const evs = await callsAt(
    s,
    at,
    publications.map((p) =>
      callOf(d.readers.ledgerReads, ledgerReadsAbi, "evidence", [d.ledger, p]),
    ),
  );
  for (let k = 0; k < todo.length; k++) {
    const ev = decoded<[number, { principalId: Hex }]>(ledgerReadsAbi, "evidence", evs[k]);
    if (!ev.ok) return ev;
    if (chainStatus(ev.value[0]) !== "PRESENT")
      return badReply("evidence (a publication that is not present)");
    const principal = lower(ev.value[1].principalId) as PrincipalId;
    const r = todo[k] as { id: Hex; i: number };
    out[r.i] = principal;
  }
  return { ok: true, value: out as PrincipalId[] };
}
