// SPDX-License-Identifier: MIT
// Read-side evidence labels (PM 2026-12-08, section 8 recommendation 1): who stands behind a revision, from its
// publication's evidence row, in three values: "signed" (signed by the author: the SDK recovers the author's key from
// the row itself, so a copy elsewhere can show it), "this-chain" (sent by the author, this chain only: the native lane)
// and "unknown". A read that fails is UNKNOWN for the whole call, never a label.
//
// No deployment enables the signed lane yet (capability SIGNED_SECP256K1 needs a controller activation with canaries;
// the fixture has none), so a signed row is served by an endpoint here: the native row of a real publication, rewritten
// as the signed row the chain would keep, signed over the chain's OWN digests (the ingress's pure intentDigest and
// signingDigest, called on the fixture). The SDK hashes independently, so "signed" here also proves its hashing equals
// the chain's. Accounts of anvil's public development mnemonic: 170 is the author (local only).
import { readFileSync } from "node:fs";
import {
  decodeFunctionResult,
  encodeFunctionData,
  encodeFunctionResult,
  parseSignature,
} from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { createWriter, memoryJournal } from "../../src/actions/index.ts";
import { createEfs } from "../../src/client.ts";
import type { Address, Hex, RecordId } from "../../src/core/hex.ts";
import { revisionAuthorship } from "../../src/files/authorship.ts";
import { planCreateFile } from "../../src/files/entries.ts";
import { ingressAbi, ledgerReadsAbi } from "../../src/generated/abis.ts";
import { keyPrincipal } from "../../src/protocol/keys.ts";
import { sel, tampered } from "./tamper.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8")) as Record<string, unknown>;
const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
const d = efs.deployment;
const MNEMONIC = "test test test test test test test test test test test junk"; // anvil's public dev mnemonic
const ann = mnemonicToAccount(MNEMONIC, { addressIndex: 170 });
const ME = ann.address.toLowerCase() as Address;
const RELAYER = "0x00000000000000000000000000000000a11ce5e1" as Address; // a submitter that is not the author
const A = keyPrincipal(ann.address);
const ZERO = `0x${"0".repeat(64)}` as Hex;
const ZERO_ADDRESS = `0x${"0".repeat(40)}` as Address;
const runTag = Date.now().toString(36);
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n; // the secp256k1 group order

async function rpc(method: string, params: unknown[] = []): Promise<unknown> {
  const res = await fetch(fixture.rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const j = (await res.json()) as { result?: unknown; error?: { message: string } };
  if (j.error) throw new Error(`${method}: ${j.error.message}`);
  return j.result;
}
/** A view call on the fixture, decoded. */
async function view<T>(
  to: Address,
  abi: readonly unknown[],
  functionName: string,
  args: unknown[],
) {
  const data = encodeFunctionData({ abi: abi as never, functionName, args } as never);
  const out = (await rpc("eth_call", [{ to, data }, "latest"])) as Hex;
  return decodeFunctionResult({ abi: abi as never, functionName, data: out } as never) as T;
}

type Row = Record<string, unknown>;
let nativeRev: RecordId;
let nativeRow: Row;
let domainSeparator: Hex;

/**
 * The signed row the chain would keep for the native publication's intent, signed by the author over the chain's own
 * digests. `signedAs` is the Intent's author word (0 or the signer); `retention` 2 STATE, 1 LOG_ONLY.
 */
async function signedRow(signedAs: Address, retention: number, principalId?: Hex): Promise<Row> {
  const e = principalId ? { ...nativeRow, principalId } : nativeRow;
  const intent = {
    realmId: d.realmId,
    realmOrigin: d.realmOrigin,
    executionSet: e["executionSet"],
    principalId: e["principalId"],
    author: signedAs,
    nonce: e["nonce"],
    deadline: 1n << 40n,
    acceptanceProfile: e["acceptanceProfile"],
    indexObligations: e["indexObligations"],
    readSetHash: e["readSetHash"],
    verifierProfile: 1,
    authorityId: ZERO,
    authEpoch: 0n,
  };
  const actionsHash = e["actionsHash"] as Hex;
  const intentDigest = await view<Hex>(d.ingress, ingressAbi, "intentDigest", [
    intent,
    actionsHash,
  ]);
  const digest = await view<Hex>(d.ingress, ingressAbi, "signingDigest", [
    domainSeparator,
    intent,
    actionsHash,
  ]);
  const sig = parseSignature(await ann.sign({ hash: digest }));
  return {
    ...e,
    author: ann.address,
    submitter: RELAYER,
    proofKind: 2,
    principalKind: 1,
    verifierProfile: 1,
    deadline: 1n << 40n,
    intentDigest,
    witness0: sig.r,
    witness1: sig.s,
    v: Number(sig.v),
    retention,
  };
}

/** Serve a synthetic row and its matching intent lookup over the native publication. The principal, nonce
 * and publication number still come from the real ledger. */
const serving = (row: Row | "error") =>
  createEfs({
    rpcs: [fixture.rpcUrl],
    deployment,
    fetch: tampered({
      [sel(ledgerReadsAbi, "publicationAt")]: (res: Hex) => {
        const [st, publication, intent] = decodeFunctionResult({
          abi: ledgerReadsAbi,
          functionName: "publicationAt",
          data: res,
        });
        if (row === "error" || intent !== nativeRow["intentDigest"]) return res;
        return encodeFunctionResult({
          abi: ledgerReadsAbi,
          functionName: "publicationAt",
          result: [st, publication, row["intentDigest"] as Hex],
        });
      },
      [sel(ledgerReadsAbi, "evidence")]: (res: Hex) => {
        const [st, e] = decodeFunctionResult({
          abi: ledgerReadsAbi,
          functionName: "evidence",
          data: res,
        }) as unknown as [number, Row];
        if (e["intentDigest"] !== nativeRow["intentDigest"]) return res;
        if (row === "error") return { error: { code: -32000, message: "down" } };
        return encodeFunctionResult({
          abi: ledgerReadsAbi,
          functionName: "evidence",
          result: [st, row] as never,
        });
      },
    }),
  });

beforeAll(async () => {
  await rpc("anvil_setBalance", [ann.address, "0x56bc75e2d63100000"]);
  const w = await createWriter(efs, {
    authorizer: { kind: "local", profile: "direct", account: ann },
    journal: memoryJournal(),
    guard: "never",
  });
  const name = `authorship-${runTag}.txt`;
  const p = await planCreateFile(efs, w, {
    folder: { kind: "home", address: ME },
    name,
    content: new TextEncoder().encode(name),
  });
  if (p.status !== "PLANNED") throw new Error(p.status);
  expect((await w.runSequence(p.parts as never)).state).toBe("COMPLETE");
  nativeRev = p.review.revision;
  const r = await revisionAuthorship(efs, [nativeRev]);
  if (r.status !== "PRESENT") throw new Error(r.status);
  const [, row] = await view<[number, Row]>(d.readers.ledgerReads, ledgerReadsAbi, "evidence", [
    d.ledger,
    r.rows[0]?.publication,
  ]);
  nativeRow = row;
  ({ domainSeparator } = await view<{ domainSeparator: Hex }>(
    d.readers.ledgerReads,
    ledgerReadsAbi,
    "describe",
    [d.ledger],
  ));
});

describe("revisionAuthorship: three labels, from the publication's evidence row", () => {
  it("a native publication is this-chain: sent by the author, this chain only", async () => {
    const r = await revisionAuthorship(efs, [nativeRev]);
    if (r.status !== "PRESENT") throw new Error(r.status);
    expect(r.rows).toEqual([
      {
        revision: nativeRev,
        publisher: A,
        publication: expect.any(BigInt),
        authorship: "this-chain",
        author: ME,
        submitter: ME,
      },
    ]);
  });

  it("a signed row the SDK recovers to its author is signed, whoever submitted it; author 0 signs too", async () => {
    for (const signedAs of [ann.address as Address, ZERO_ADDRESS]) {
      const r = await revisionAuthorship(serving(await signedRow(signedAs, 2)), [nativeRev]);
      expect(r).toMatchObject({
        status: "PRESENT",
        rows: [
          {
            publisher: A,
            authorship: "signed",
            author: ME,
            submitter: RELAYER.toLowerCase(),
          },
        ],
      });
      expect(r.status === "PRESENT" && r.rows[0]).not.toHaveProperty("why");
    }
  });

  it("a signature kept only in logs is unknown (log-only), even when it recovers", async () => {
    const r = await revisionAuthorship(serving(await signedRow(ann.address, 1)), [nativeRev]);
    expect(r).toMatchObject({ rows: [{ authorship: "unknown", why: "log-only" }] });
  });

  it("an endpoint can't raise a label: a row that doesn't recover to its author is unknown (unverified)", async () => {
    const good = await signedRow(ann.address, 2);
    for (const lie of [
      { ...nativeRow, proofKind: 2, verifierProfile: 1, v: 27 }, // a native row called signed
      { ...good, intentDigest: ZERO }, // both readers agree, but this digest does not match the signed intent
      { ...good, witness1: `0x${"1".repeat(64)}` }, // a different signature
      { ...good, v: 29 },
      { ...good, v: Number(good["v"]) - 27 }, // yParity form: the chain takes only 27 or 28
      // The malleated twin (n - s, v flipped) recovers the same key, but the chain takes only low s.
      {
        ...good,
        witness1: `0x${(N - BigInt(good["witness1"] as Hex)).toString(16).padStart(64, "0")}`,
        v: Number(good["v"]) === 27 ? 28 : 27,
      },
    ]) {
      const r = await revisionAuthorship(serving(lie), [nativeRev]);
      expect(r).toMatchObject({ rows: [{ authorship: "unknown", why: "unverified" }] });
    }
  });

  it("contradictory publisher evidence fails the whole read before grading the signature", async () => {
    const good = await signedRow(ann.address, 2);
    for (const lie of [
      { ...good, nonce: BigInt(good["nonce"] as bigint) + 1n },
      { ...good, author: RELAYER },
      { ...good, principalKind: 2 },
      // A signed intent naming another principal: the chain refuses it (E_SIGNATURE 3).
      await signedRow(ann.address, 2, keyPrincipal(RELAYER)),
    ]) {
      const r = await revisionAuthorship(serving(lie), [nativeRev]);
      expect(r).toMatchObject({ status: "UNKNOWN", reason: { code: "RPC_ERROR" } });
      expect(r).not.toHaveProperty("rows");
    }
  });

  it("verifiers this SDK doesn't check and imported rows are unknown, with why", async () => {
    const good = await signedRow(ann.address, 2);
    for (const [row, why] of [
      [{ ...good, proofKind: 3 }, "verifier"],
      [{ ...good, verifierProfile: 2 }, "verifier"],
      [{ ...nativeRow, verifierProfile: 2 }, "verifier"],
      [{ ...good, imported: true }, "imported"],
      [{ ...nativeRow, imported: true }, "imported"],
    ] as const) {
      const r = await revisionAuthorship(serving(row), [nativeRev]);
      expect(r).toMatchObject({ rows: [{ authorship: "unknown", why }] });
    }
  });

  it("a failed read is UNKNOWN for the call, never a label; bad input is MISUSE", async () => {
    const r = await revisionAuthorship(serving("error"), [nativeRev]);
    expect(r.status).toBe("UNKNOWN");
    expect(r).not.toHaveProperty("rows");
    await expect(revisionAuthorship(efs, [])).rejects.toThrow(/at least one revision/);
    await expect(revisionAuthorship(efs, ["0x12" as RecordId])).rejects.toThrow(/revisions\[0\]/);
  });
});
