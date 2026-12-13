// SPDX-License-Identifier: MIT
// Read-side evidence labels (PM 2026-12-08, section 8 recommendation 1; contracts 615b511). Who stands behind a
// revision, from the evidence row of the publication that first published it (the record header's firstAdmission,
// its admission's publication, LedgerReads.evidence), in three values:
//   - "signed": signed by the author. The row is a signed-lane publication (proofKind 2, verifier profile 1, the
//     signature kept in state), and the SDK itself rebuilds the Intent, checks the stored intent digest and recovers
//     the author's key from the EIP-712 signing digest (ILedgerCommitments.signingDigest). Whoever submitted it, the
//     author's signature is the proof, so a copy elsewhere can show it.
//   - "this-chain": sent by the author, this chain only. The native lane: the chain admitted it from the author's own
//     account; nothing outside this chain can re-check that.
//   - "unknown": anything else, with `why`: a signature whose proof lives only in logs ("log-only": a guarded signed
//     publication, whose read-set preimage the chain keeps only in logs, contracts design §7.4: portability graded
//     UNKNOWN), a row the SDK can't verify ("unverified": the signature does not recover to the row's author, which
//     the chain never admits, so an endpoint is wrong; a label is never raised on its word), a verifier this SDK
//     doesn't check ("verifier": ERC-1271 and reserved profiles), or an imported publication ("imported": not
//     designed yet).
// A read that fails is UNKNOWN for the whole call, never a label: no label is inferred from a missing row.
//
// The label is the revision's first publication's, not its HEAD's: an author who adopts another's revision binds it
// in a publication of their own (see OpenedFile.revisionPublisher). The evidence row commits to the publication's
// actions by hash only (the actions are calldata); checking that this revision's PUBLISH is among them needs the
// transaction or the logs, which 0.1 does not read.
//
// The domain separator is the endpoint's (describe() at the basis), but the Intent is rebuilt with the realm id and
// origin from the pinned deployment, so a signature recovers to the author only if the author signed an intent naming
// this realm, these actions and this nonce: a foreign separator can make a real signature fail (unknown), never pass
// one made for another realm. realmOrigin hashes the realm's genesis chain and core, so a copy of the realm elsewhere
// can carry the author's real signature over its own separator, and that is "signed" as meant.
import { concat, encodeAbiParameters, keccak256, recoverAddress, toHex } from "viem";
import { callsAt } from "../chain/basis.js";
import type { Basis } from "../chain/pool.js";
import { onEndpoint } from "../chain/pool.js";
import type { Efs } from "../client.js";
import { type CallOpts, misuse, type Reason, reason } from "../core/errors.js";
import { type Address, type Hex, lower, type PrincipalId, type RecordId } from "../core/hex.js";
import { ledgerReadsAbi } from "../generated/abis.js";
import { keyPrincipal } from "../protocol/keys.js";
import type { Evidence } from "./bytes.js";
import { type EvidenceRow, evidenceRowsAt } from "./publisher.js";
import { callOf, decoded } from "./siblings.js";

/** Who stands behind a revision: signed by the author, sent by the author on this chain only, or unknown. */
export type Authorship = "signed" | "this-chain" | "unknown";
/** Why a revision's authorship is unknown. */
export type AuthorshipWhy = "log-only" | "unverified" | "verifier" | "imported";
export interface AuthorshipRow {
  revision: RecordId;
  /** The principal that first published the revision (OpenedFile.revisionPublisher). */
  publisher: PrincipalId;
  /** That publication's ordinal. */
  publication: bigint;
  authorship: Authorship;
  /** The author key the row names (the signer, or the native sender's key). */
  author: Address;
  /** Who sent the transaction: the author for a native publication (the chain keeps none), anyone for a signed one. */
  submitter: Address;
  /** Present exactly when `authorship` is "unknown". */
  why?: AuthorshipWhy;
}
export type AuthorshipResult =
  | {
      kind: "efs.authorship";
      status: "PRESENT";
      /** One row per revision asked, in order. */
      rows: readonly AuthorshipRow[];
      basis: Basis;
      evidence: Evidence;
    }
  | {
      kind: "efs.authorship";
      status: "UNKNOWN";
      reason: Reason;
      basis?: Basis;
      evidence: Evidence;
    };

const ZERO = `0x${"0".repeat(64)}` as Hex;
const ZERO_ADDRESS = `0x${"0".repeat(40)}` as Address;
const SECP256K1N_HALF = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;
const PROOF_NATIVE = 1;
const PROOF_EIP712 = 2;
const VERIFIER_EOA = 1;
const RETENTION_STATE = 2; // contracts Results.sol: UNSET 0, LOG_ONLY 1, STATE 2
const INTENT_FIELDS =
  "bytes32 realmId,bytes32 realmOrigin,bytes32 executionSet,bytes32 principalId,address author,uint64 nonce,uint64 deadline,bytes32 acceptanceProfile,bytes32 indexObligations,bytes32 readSetHash,uint16 verifierProfile,bytes32 authorityId,uint64 authEpoch";
const INTENT_TYPEHASH = keccak256(toHex(`Intent(${INTENT_FIELDS})`));
const INTENT_WITH_ACTIONS_TYPEHASH = keccak256(
  toHex(`IntentWithActions(Intent intent,bytes32 actionsHash)Intent(${INTENT_FIELDS})`),
);
const DOM_SIGNED_INTENT = keccak256(toHex("efs/signed-intent/1")); // contracts Keys.DOM_SIGNED_INTENT
const INTENT_TYPES = [
  { type: "bytes32" },
  { type: "bytes32" },
  { type: "bytes32" },
  { type: "bytes32" },
  { type: "bytes32" },
  { type: "address" },
  { type: "uint64" },
  { type: "uint64" },
  { type: "bytes32" },
  { type: "bytes32" },
  { type: "bytes32" },
  { type: "uint16" },
  { type: "bytes32" },
  { type: "uint64" },
] as const;

/** The Intent's struct hash (LedgerIngress._hashIntent), with `author` as signed (0 or the signer). */
function hashIntent(efs: Efs, e: EvidenceRow, author: Address): Hex {
  return keccak256(
    encodeAbiParameters(INTENT_TYPES, [
      INTENT_TYPEHASH,
      efs.deployment.realmId,
      efs.deployment.realmOrigin,
      e.executionSet,
      e.principalId,
      author,
      BigInt(e.nonce),
      BigInt(e.deadline),
      e.acceptanceProfile,
      e.indexObligations,
      e.readSetHash,
      Number(e.verifierProfile),
      ZERO, // authorityId: zero-enforced until capability b8
      0n, // authEpoch: likewise
    ]),
  );
}

/** @internal Whether the SDK recovers the row's author from its signature (verifier profile 1, an EOA). */
async function signatureHolds(efs: Efs, e: EvidenceRow, domainSeparator: Hex): Promise<boolean> {
  const author = lower(e.author) as Address;
  if (BigInt(e.witness1) > SECP256K1N_HALF || (Number(e.v) !== 27 && Number(e.v) !== 28))
    return false;
  if (lower(keyPrincipal(author)) !== lower(e.principalId)) return false;
  // The signer may have signed with author 0 or with their own key: the stored intent digest says which.
  for (const signedAs of [author, ZERO_ADDRESS]) {
    const h = hashIntent(efs, e, signedAs);
    const intentDigest = keccak256(
      encodeAbiParameters(
        [{ type: "bytes32" }, { type: "bytes32" }, { type: "bytes32" }],
        [DOM_SIGNED_INTENT, h, e.actionsHash],
      ),
    );
    if (lower(intentDigest) !== lower(e.intentDigest)) continue;
    const structHash = keccak256(
      encodeAbiParameters(
        [{ type: "bytes32" }, { type: "bytes32" }, { type: "bytes32" }],
        [INTENT_WITH_ACTIONS_TYPEHASH, h, e.actionsHash],
      ),
    );
    const digest = keccak256(concat(["0x1901", domainSeparator, structHash]));
    try {
      const signer = await recoverAddress({
        hash: digest,
        signature: { r: e.witness0, s: e.witness1, v: BigInt(e.v) },
      });
      return lower(signer) === author;
    } catch {
      return false;
    }
  }
  return false;
}

/** @internal A row's label. */
async function grade(
  efs: Efs,
  e: EvidenceRow,
  domainSeparator: Hex,
): Promise<{ authorship: Authorship; why?: AuthorshipWhy }> {
  if (e.imported) return { authorship: "unknown", why: "imported" };
  const kind = Number(e.proofKind);
  if (kind === PROOF_NATIVE && e.verifierProfile === 0) return { authorship: "this-chain" };
  if (kind !== PROOF_EIP712 || Number(e.verifierProfile) !== VERIFIER_EOA)
    return { authorship: "unknown", why: "verifier" };
  if (!(await signatureHolds(efs, e, domainSeparator)))
    return { authorship: "unknown", why: "unverified" };
  if (Number(e.retention) !== RETENTION_STATE) return { authorship: "unknown", why: "log-only" };
  return { authorship: "signed" };
}

/**
 * Who stands behind each revision (PM 2026-12-08): "signed" (signed by the author, checked by the SDK from the
 * evidence row), "this-chain" (sent by the author, this chain only) or "unknown" with `why`. One basis for the whole
 * call; five batched stages after the pin (headers, records + admissions, evidence, publicationAt and the ledger's
 * domain separator). A read that fails is UNKNOWN for the call: no row is ever labelled from a read that didn't answer.
 * MISUSE for no revisions or one that is not a 32-byte id.
 */
export async function revisionAuthorship(
  efs: Efs,
  revisions: readonly RecordId[],
  o: CallOpts = {},
): Promise<AuthorshipResult> {
  if (!Array.isArray(revisions) || revisions.length === 0)
    throw misuse("revisionAuthorship needs at least one revision");
  revisions.forEach((r, i) => {
    if (typeof r !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(r))
      throw misuse(`revisions[${i}] is not a 32-byte record id`, { index: i });
  });
  const pin = await efs.at("latest", o);
  if (pin.status !== "VERIFIED")
    return {
      kind: "efs.authorship",
      status: "UNKNOWN",
      reason: pin.status === "UNKNOWN" ? pin.reason : reason("NOT_VERIFIED_DEPLOYMENT", "never"),
      evidence: pin.evidence,
    };
  const basis = pin.basis;
  let requests = pin.evidence.requests;
  const d = efs.deployment;
  const r = await onEndpoint(
    efs._internal.pool,
    async (s) => {
      const rows = await evidenceRowsAt(
        efs,
        s,
        basis,
        revisions.map((id) => ({ id: lower(id) })),
        () => {
          requests += 1;
        },
      );
      if (!rows.ok) return rows;
      requests += 1;
      const [out] = await callsAt(s, basis, [
        callOf(d.readers.ledgerReads, ledgerReadsAbi, "describe", [d.ledger]),
      ]);
      const desc = decoded<{ domainSeparator: Hex }>(ledgerReadsAbi, "describe", out);
      if (!desc.ok) return desc;
      const labelled: AuthorshipRow[] = [];
      for (const [i, { publication, row }] of rows.value.entries()) {
        const g = await grade(efs, row, desc.value.domainSeparator);
        labelled.push({
          revision: lower(revisions[i] as RecordId) as RecordId,
          publisher: lower(row.principalId) as PrincipalId,
          publication,
          authorship: g.authorship,
          author: lower(row.author) as Address,
          // A native row keeps no submitter: the author sent it (the lane authenticates the sender).
          submitter: lower(
            Number(row.proofKind) === PROOF_NATIVE ? row.author : row.submitter,
          ) as Address,
          ...(g.why ? { why: g.why } : {}),
        });
      }
      return { ok: true as const, value: labelled };
    },
    o,
  );
  const evidence: Evidence = { attempts: [...pin.evidence.attempts, ...r.attempts], requests };
  if (!r.ok)
    return { kind: "efs.authorship", status: "UNKNOWN", reason: r.reason, basis, evidence };
  return { kind: "efs.authorship", status: "PRESENT", rows: r.value, basis, evidence };
}
