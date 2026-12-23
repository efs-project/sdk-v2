// SPDX-License-Identifier: MIT
// Who first published a record (PM 2026-12-06): a revision's publisher, which differs from `author` (whose HEAD
// decided the view) once someone adopts another's revision (BIND(HEAD, file, 0 → their revision), no PUBLISH). The
// record's id commits to type and body, not its first publisher. Cross-check the header with LedgerViews.records,
// the admission with the publication's evidence, and the publisher with publicationAt, all pinned to one block.
// These checks detect inconsistent replies, not an endpoint fabricating a consistent history.
// A periphery batch read (recordPublisher(ledger, ids[])) would make it one call: logged for a later contracts batch.
//
// Read fresh for files and by-id texts, never cached (PM 2026-12-06 allowed a cache only once final).
// Evidence names the admission block, but a "latest" pin does not establish its finality.
import { type CallRequest, callsAndBlockAt, callsPerBatch } from "../chain/basis.js";
import type { Basis, Session, Step } from "../chain/pool.js";
import type { RpcOutcome } from "../chain/rpc.js";
import type { Efs } from "../client.js";
import { type Address, type Hex, lower, type PrincipalId, ZERO_WORD } from "../core/hex.js";
import { ledgerReadsAbi, ledgerViewsAbi } from "../generated/abis.js";
import { ACTION } from "../generated/constants.js";
import { contractPrincipal, keyPrincipal } from "../protocol/keys.js";
import { chainStatus } from "../protocol/status.js";
import { keepAddress } from "./addresses.js";
import { badReply, callOf, decoded, wrongReply } from "./siblings.js";

// A decoded uint64 may still carry high bits. Reject those replies before encoding a dependent call.
const MAX_U64 = (1n << 64n) - 1n;

// Bound concurrency even for unbatched providers. As in sendAt, a guard refusal invalidates
// the entire round, including earlier pages, and no later page may be sent.
async function publisherCalls(s: Session, basis: Basis, calls: readonly CallRequest[]) {
  const size = callsPerBatch(s);
  const results: RpcOutcome[] = [];
  for (let i = 0; i < calls.length; i += size) {
    const { block, outs } = await callsAndBlockAt(s, basis, calls.slice(i, i + size));
    if (block === undefined) return Array<RpcOutcome>(calls.length).fill(outs[0] as RpcOutcome);
    results.push(...outs);
  }
  return results;
}

/** @internal One publication's evidence row as LedgerReads.evidence decodes it (contracts Views.sol `Evidence`). */
export interface EvidenceRow {
  principalId: Hex;
  author: Hex;
  submitter: Hex;
  proofKind: number;
  principalKind: number;
  verifierProfile: number;
  firstAdmission: bigint;
  leafCount: number;
  nonce: bigint;
  deadline: bigint;
  basisBlock: bigint;
  executionSet: Hex;
  intentDigest: Hex;
  actionsHash: Hex;
  acceptanceProfile: Hex;
  indexObligations: Hex;
  readSetHash: Hex;
  witness0: Hex;
  witness1: Hex;
  v: number;
  imported: boolean;
  guarded: boolean;
  retention: number;
}

// LedgerIngress: a native sender can be a key or a Realm contract; signed profile 1 always stores
// the recovered key. Imported and unsupported proofs have no author derivation we can verify.
function consistentPrincipal(e: EvidenceRow, origin: Hex): boolean {
  const principal = lower(e.principalId);
  if (e.imported) return true;
  const native = e.proofKind === 1 && e.verifierProfile === 0;
  const signed = e.proofKind === 2 && e.verifierProfile === 1;
  if (!native && !signed) return true;
  if (e.principalKind === 1) return principal === keyPrincipal(e.author);
  return native && e.principalKind === 2 && principal === contractPrincipal(origin, e.author);
}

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
  const rows = await evidenceRowsAt(efs, s, basis, records, onRound);
  return rows.ok
    ? { ok: true, value: rows.value.map((r) => lower(r.row.principalId) as PrincipalId) }
    : rows;
}

/**
 * @internal Each record's first publication and its evidence row, at `basis` (the reads publishersAt makes: header,
 * admission + records, evidence, publicationAt). All of them or a failed step, never a partial answer.
 */
export async function evidenceRowsAt(
  efs: Efs,
  s: Session,
  basis: Basis,
  records: readonly { id: Hex; firstAdmission?: bigint | undefined }[],
  onRound: () => void = () => {},
): Promise<Step<{ publication: bigint; row: EvidenceRow }[]>> {
  const d = efs.deployment;
  if (records.length === 0) return { ok: true, value: [] };

  // 1. The first admission, where the caller has none (a body from the verified record cache carries no header).
  const firsts = records.map((r) => r.firstAdmission ?? 0n);
  const unknown = records.flatMap((r, k) =>
    r.firstAdmission === undefined ? [{ id: r.id, k }] : [],
  );
  if (unknown.length) {
    onRound();
    const headers = await publisherCalls(
      s,
      basis,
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
      if (chainStatus(h.value[0]) !== "PRESENT")
        return wrongReply("recordHeader (a record read PRESENT at this block is not)");
      firsts[(unknown[j] as { k: number }).k] = BigInt(h.value[1].firstAdmission);
    }
  }
  if (
    firsts.some(
      (a) => a <= 0n || a > MAX_U64 || (basis.admissions !== undefined && a > basis.admissions),
    )
  )
    return wrongReply("record: first admission outside the pinned ledger");

  // 2. A later PUBLISH can have exactly the same id. Check *first* independently of record/recordHeader,
  // even on a cold read. Send the bounded header calls alongside the admission lookups.
  const bound = d.limits.maxReadIds;
  const chunks: Hex[][] = [];
  for (let i = 0; i < records.length; i += bound)
    chunks.push(records.slice(i, i + bound).map((r) => r.id));
  onRound();
  const rows = await publisherCalls(s, basis, [
    ...chunks.map((ids) =>
      callOf(d.readers.ledgerViews, ledgerViewsAbi, "records", [d.ledger, ids]),
    ),
    ...firsts.map((a) => callOf(d.readers.ledgerReads, ledgerReadsAbi, "admission", [d.ledger, a])),
  ]);
  for (const [k, part] of chunks.entries()) {
    const h = decoded<
      [number[], { firstAdmission: bigint }[], { executionSet: Hex; admissionHighWater: bigint }]
    >(ledgerViewsAbi, "records", rows[k]);
    if (!h.ok) return h;
    const [statuses, headers, observed] = h.value;
    if (statuses.length !== part.length || headers.length !== part.length)
      return badReply("records (one status and header per id)");
    if (
      (basis.executionSet !== "0x" && lower(observed.executionSet) !== lower(basis.executionSet)) ||
      (basis.admissions !== undefined && observed.admissionHighWater !== basis.admissions)
    )
      return wrongReply("records: disagrees with the pinned basis");
    for (const [j, st] of statuses.entries()) {
      if (chainStatus(st) !== "PRESENT" || headers[j]?.firstAdmission !== firsts[k * bound + j])
        return wrongReply("records: inconsistent first admission");
    }
  }
  type Admission = { kind: number; publication: bigint; a: Hex; leaf: number };
  const admissions: Admission[] = [];
  for (const [k, r] of records.entries()) {
    const row = decoded<[number, Admission]>(ledgerReadsAbi, "admission", rows[chunks.length + k]);
    if (!row.ok) return row;
    const [st, rr] = row.value;
    if (chainStatus(st) !== "PRESENT" || rr.publication <= 0n || rr.publication > MAX_U64)
      return wrongReply("admission: no publication");
    if (rr.kind !== ACTION.PUBLISH || lower(rr.a) !== lower(r.id))
      return wrongReply("admission: not the PUBLISH of this record");
    admissions.push(rr);
  }

  // 3. Read each publication once, but check every leaf against its own admission. Withdrawal
  // does not rewrite history. The evidence's executionSet is historical, not the records() basis.
  const publications = [...new Set(admissions.map((a) => a.publication))];
  onRound();
  const evs = await publisherCalls(
    s,
    basis,
    publications.map((publication) =>
      callOf(d.readers.ledgerReads, ledgerReadsAbi, "evidence", [d.ledger, publication]),
    ),
  );
  const evidence = new Map<bigint, EvidenceRow>();
  for (const [k, publication] of publications.entries()) {
    const ev = decoded<[number, EvidenceRow]>(ledgerReadsAbi, "evidence", evs[k]);
    if (!ev.ok) return ev;
    const [st, e] = ev.value;
    if (
      chainStatus(st) !== "PRESENT" ||
      e.firstAdmission === 0n ||
      e.leafCount === 0 ||
      (basis.admissions !== undefined &&
        e.firstAdmission + BigInt(e.leafCount) - 1n > basis.admissions)
    )
      return wrongReply("evidence: publication range outside the pinned ledger");
    if (e.nonce < 0n || e.nonce > MAX_U64) return wrongReply("evidence: nonce outside uint64");
    if (e.basisBlock === 0n || e.basisBlock > basis.blockNumber)
      return wrongReply("a publication with no block, or admitted after the block read");
    if (lower(e.principalId) === ZERO_WORD) return wrongReply("evidence: no principal");
    if (!consistentPrincipal(e, d.realmOrigin))
      return wrongReply("evidence: inconsistent publisher principal");
    evidence.set(publication, e);
  }
  const out: { publication: bigint; row: EvidenceRow }[] = [];
  for (const [k, { publication, leaf }] of admissions.entries()) {
    const row = evidence.get(publication) as EvidenceRow;
    if (leaf >= row.leafCount || row.firstAdmission + BigInt(leaf) !== firsts[k])
      return wrongReply("evidence: admission outside its publication or at the wrong leaf");
    out.push({ publication, row });
  }

  // 4. A matching address and principal can both be wrong. Require the ledger's reverse mapping.
  onRound();
  const pubs = await publisherCalls(
    s,
    basis,
    [...evidence.values()].map((row) =>
      callOf(d.readers.ledgerReads, ledgerReadsAbi, "publicationAt", [
        d.ledger,
        row.principalId,
        row.nonce,
      ]),
    ),
  );
  for (const [k, publication] of publications.entries()) {
    const row = evidence.get(publication) as EvidenceRow;
    const pub = decoded<[number, bigint, Hex]>(ledgerReadsAbi, "publicationAt", pubs[k]);
    if (!pub.ok) return pub;
    const [st, named, intent] = pub.value;
    if (
      chainStatus(st) !== "PRESENT" ||
      named !== publication ||
      lower(intent) !== lower(row.intentDigest)
    )
      return wrongReply(
        "publicationAt: publisher and nonce do not name this publication and intent",
      );
  }
  // The address of a contract author is in hand here, checked: the next one who asks for it (addressesOf) needn't.
  const seen = new Map([...evidence.values()].map((e) => [lower(e.principalId) as PrincipalId, e]));
  await Promise.all(
    [...seen].map(([id, e]) =>
      e.principalKind === 2 && !e.imported ? keepAddress(efs, id, e.author as Address) : undefined,
    ),
  );
  return { ok: true, value: out };
}
