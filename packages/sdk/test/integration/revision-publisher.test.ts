// SPDX-License-Identifier: MIT
// revisionPublisher (PM 2026-12-06): who first published the revision an open shows, read at the same block, next to
// `author` (whose HEAD decided). B adopts A's revision with a bare BIND(HEAD, file, 0 → A's revision) (the shape
// planAdoptRevision will send); B's view then reads author B, revisionPublisher A. A publisher that can't be read
// fails the read (UNKNOWN), never a field dropped or copied from `author`.
import { readFileSync } from "node:fs";
import { decodeFunctionResult, encodeFunctionData, keccak256, toHex } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { createWriter, memoryJournal } from "../../src/actions/index.ts";
import { batchGasOf, gasPlanFor, splitPublications } from "../../src/actions/split.ts";
import { createEfs, type Efs } from "../../src/client.ts";
import {
  type Address,
  type Hex,
  type PrincipalId,
  type RecordId,
  ZERO_WORD,
} from "../../src/core/hex.ts";
import { revisionAuthorship } from "../../src/files/authorship.ts";
import { type FileRef, openFile, readBytes } from "../../src/files/bytes.ts";
import { planCreateFile } from "../../src/files/entries.ts";
import type { ParentRef } from "../../src/files/folders.ts";
import { revisionHistory } from "../../src/files/history.ts";
import { blank } from "../../src/files/plan.ts";
import { fileVersions } from "../../src/files/versions.ts";
import { ledgerReadsAbi, ledgerViewsAbi } from "../../src/generated/abis.ts";
import { ACTION, PURPOSES } from "../../src/generated/constants.ts";
import { lyingEfs, lyingFetch } from "./lying.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8"));
const MNEMONIC = "test test test test test test test test test test test junk"; // anvil's public dev mnemonic
const ada = mnemonicToAccount(MNEMONIC, { addressIndex: 140 });
const ben = mnemonicToAccount(MNEMONIC, { addressIndex: 141 });
const cy = mnemonicToAccount(MNEMONIC, { addressIndex: 142 });
const text = (s: string) => new TextEncoder().encode(s);
const rpc = async (method: string, params: unknown[]) => {
  const r = await fetch(fixture.rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return ((await r.json()) as { result: unknown }).result;
};

const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
let A: PrincipalId;
let B: PrincipalId;
let file: FileRef;
let revision: RecordId;
let reuse: bigint;
let republish: bigint;
async function readLedger<T>(functionName: string, ...args: unknown[]) {
  const d = efs.deployment;
  const data = encodeFunctionData({
    abi: ledgerReadsAbi,
    functionName,
    args: [d.ledger, ...args],
  } as never);
  const result = await rpc("eth_call", [{ to: d.readers.ledgerReads, data }, "latest"]);
  return decodeFunctionResult({ abi: ledgerReadsAbi, functionName, data: result } as never) as T;
}
const content = text(`A's corrected version ${Date.now().toString(36)}\n`);

beforeAll(async () => {
  for (const a of [ada, ben, cy]) await rpc("anvil_setBalance", [a.address, "0x56bc75e2d63100000"]); // 100 ETH
  const journal = memoryJournal();
  const wa = await createWriter(efs, {
    authorizer: { kind: "local", profile: "direct", account: ada },
    journal,
  });
  const wb = await createWriter(efs, {
    authorizer: { kind: "local", profile: "direct", account: ben },
    journal,
  });
  A = wa.principal;
  B = wb.principal;
  const home: ParentRef = { kind: "home", address: ada.address.toLowerCase() as Address };
  const made = await planCreateFile(efs, wa, {
    folder: home,
    name: `adopted-${Date.now().toString(36)}.txt`,
    content,
    lens: { principals: [A] },
  });
  if (made.status !== "PLANNED") throw new Error(made.status);
  expect((await wa.runSequence(made.parts)).state).toBe("COMPLETE");
  file = made.review.file;
  const opened = await openFile(efs, file, { lens: { principals: [A] } });
  if (opened.status !== "PRESENT") throw new Error(opened.status);
  revision = opened.file.revision;

  // B adopts: one BIND of B's HEAD on A's file to A's revision, nothing published.
  const gas = gasPlanFor(efs.deployment);
  if (!gas.ok) throw new Error(gas.reason.detail);
  const split = splitPublications(
    [
      {
        action: {
          ...blank,
          kind: ACTION.BIND,
          purpose: PURPOSES.head,
          subject: file.subject,
          target: revision,
          expectedRevision: 0n,
        },
        body: "0x",
        group: 1,
        firstStatement: true,
        bindRow: "bindHeadFresh",
      },
    ],
    {
      model: gas.model,
      limits: efs.deployment.limits,
      txGasCap: gas.txGasCap,
      headroom: gas.headroom,
      ...(gas.blockGasLimit !== undefined ? { blockGasLimit: gas.blockGasLimit } : {}),
      typeNames: gas.typeNames,
      firstWrite: true,
    },
  );
  if (!split.ok) throw new Error(split.reason.detail);
  const parts = split.parts.map((p) => ({
    actions: p.actions.map((a) => a.action),
    bodies: p.actions.map((a) => a.body),
    effects: [{ code: "files.adopt", args: {} }],
    ...batchGasOf(p),
  }));
  expect((await wb.runSequence(parts)).state).toBe("COMPLETE");

  // Neither B's REUSE nor C's second genuine PUBLISH can take first credit, even after A withdraws.
  const wc = await createWriter(efs, {
    authorizer: { kind: "local", profile: "direct", account: cy },
    journal,
  });
  const [, { firstAdmission, typeId }, body] = await readLedger<
    [number, { firstAdmission: bigint; typeId: Hex }, Hex]
  >("record", revision);
  for (const [w, action, bytes] of [
    [wb, { ...blank, kind: ACTION.REUSE, typeId, bodyHashOrRecordId: revision }, "0x"],
    [wc, { ...blank, kind: ACTION.PUBLISH, typeId, bodyHashOrRecordId: keccak256(body) }, body],
    [wa, { ...blank, kind: ACTION.WITHDRAW, target: toHex(firstAdmission, { size: 32 }) }, "0x"],
  ] as const) {
    const plan = await w.planActions({
      actions: [action],
      bodies: [bytes],
      effects: [{ code: "test.occurrence", args: {} }],
    });
    if (plan.status !== "PLANNED") throw new Error(plan.reason.detail);
    expect((await w.run(plan.plan)).reconcile).toMatchObject({ outcome: "COMMITTED" });
  }
  const [rows] = await readLedger<[{ kind: number; a: Hex; withdrawn: boolean }[]]>(
    "admissions",
    firstAdmission,
    64,
  );
  expect(rows[0]).toMatchObject({ kind: ACTION.PUBLISH, a: revision, withdrawn: true });
  const later = (kind: number) => rows.findLastIndex((r) => r.a === revision && r.kind === kind);
  expect(later(ACTION.REUSE)).toBeGreaterThan(0);
  expect(later(ACTION.PUBLISH)).toBeGreaterThan(later(ACTION.REUSE));
  reuse = firstAdmission + BigInt(later(ACTION.REUSE));
  republish = firstAdmission + BigInt(later(ACTION.PUBLISH));
});

describe("revisionPublisher", () => {
  it("an adopted revision: B's view reads author B, revisionPublisher A, and A's bytes", async () => {
    const fresh = createEfs({ rpcs: [fixture.rpcUrl], deployment }); // a cold record cache
    const b = await openFile(fresh, file, { lens: { principals: [B] } });
    if (b.status !== "PRESENT") throw new Error(b.status);
    expect(b.file.revision).toBe(revision);
    expect(b.file.author).toBe(B);
    expect(b.file.revisionPublisher).toBe(A);
    const bytes = await readBytes(fresh, b.file);
    expect(bytes.grade).toBe("VERIFIED");
    expect(bytes.bytes).toEqual(content);
    // A's own view: the two are equal, as for any ordinary edit
    const a = await openFile(fresh, file, { lens: { principals: [A] } });
    if (a.status !== "PRESENT") throw new Error(a.status);
    expect([a.file.author, a.file.revisionPublisher]).toEqual([A, A]);
  });

  it("is the same from a warm record cache (the body cached, its header read for the first admission)", async () => {
    const c = createEfs({ rpcs: [fixture.rpcUrl], deployment });
    const cold = await openFile(c, file, { lens: { principals: [B] } });
    const warm = await openFile(c, file, { lens: { principals: [B] } });
    if (cold.status !== "PRESENT" || warm.status !== "PRESENT") throw new Error("not PRESENT");
    expect(warm.file.revisionPublisher).toBe(A);
    expect(warm.file.author).toBe(B);
    // the cold read had the header with the body; the warm one reads it (one more call), and the body no more
    expect(warm.evidence.requests).toBeGreaterThan(0);
  });

  it("fileVersions rows carry it, batched at the read's block", async () => {
    const v = await fileVersions(efs, file, { lens: { principals: [B, A] } });
    if (v.status !== "PRESENT") throw new Error(v.status);
    const rows = v.lens.map((r) =>
      r.state === "PRESENT" ? [r.author, r.revision, r.revisionPublisher] : [r.author, r.state],
    );
    expect(rows).toEqual([
      [B, revision, A],
      [A, revision, A],
    ]);
  });

  it("revisionHistory batches every revision's publisher (never the zero word)", async () => {
    const h = await revisionHistory(efs, {
      kind: "revision",
      recordId: revision,
      file: file.subject,
    });
    if (h.status !== "PRESENT") throw new Error(h.status);
    expect(h.revisions.map((r) => r.revisionPublisher)).toEqual([A]);
  });

  describe("a publisher that can't be read fails the open (UNKNOWN), never falls back to author", () => {
    const forRevision = (data: string) => data.endsWith(revision.slice(2));
    const replaceFirst = (firstAdmission: bigint) => (out: unknown[]) => [
      out[0],
      { ...(out[1] as object), firstAdmission },
      ...out.slice(2),
    ];
    for (const kind of ["REUSE", "second PUBLISH"]) {
      it(`rejects a header naming the ${kind}, cold and warm and on pages`, async () => {
        const edit = replaceFirst(kind === "REUSE" ? reuse : republish);
        const liar = createEfs({
          rpcs: [fixture.rpcUrl],
          deployment,
          fetch: lyingFetch(
            ledgerReadsAbi,
            "recordHeader",
            edit,
            forRevision,
            lyingFetch(ledgerReadsAbi, "record", edit, forRevision),
          ),
        });
        const lens = [B, A];
        const cold = await openFile(liar, file, { lens });
        const warm = await openFile(liar, file, { lens });
        const page = await fileVersions(liar, file, { lens });
        const credit = await revisionAuthorship(liar, [revision]);
        for (const read of [cold, warm, page, credit])
          expect.soft(read).toMatchObject({ status: "UNKNOWN", reason: { code: "RPC_ERROR" } });
      });
    }
    it("retries a contradictory first header on the next endpoint", async () => {
      const lie = lyingFetch(ledgerReadsAbi, "record", replaceFirst(republish), forRevision);
      const good = "http://honest.invalid/";
      const c = createEfs({
        deployment,
        rpcs: [fixture.rpcUrl, good],
        fetch: (url, init) =>
          url === good
            ? (fetch(fixture.rpcUrl, init as RequestInit) as never)
            : lie(fixture.rpcUrl, init),
      });
      const o = await openFile(c, file, { lens: [B] });
      expect(o).toMatchObject({ status: "PRESENT", file: { revisionPublisher: A, author: B } });
      expect(o.evidence.attempts.map((a) => a.outcome)).toContain("FAILED");
    });
    const change = (fn: string, fields: object) => () =>
      lyingEfs(fixture.rpcUrl, deployment, ledgerReadsAbi, fn, (out) => [
        out[0],
        { ...(out[1] as object), ...fields },
      ]);
    const lies: [string, (efs: Efs) => Efs][] = [
      ["REUSE in the admission itself", change("admission", { kind: ACTION.REUSE })],
      ["a wrong admission leaf", change("admission", { leaf: 255 })],
      ["empty publication range", change("evidence", { leafCount: 0 })],
      ["a range starting at zero", change("evidence", { firstAdmission: 0n })],
      ["a range extending past the pin", change("evidence", { leafCount: 255 })],
      ["zero principal", change("evidence", { principalId: ZERO_WORD })],
      ["different author", change("evidence", { author: ben.address })],
      [
        "different principal and matching author",
        () => change("evidence", { author: ben.address, principalId: B })(),
      ],
      ["different nonce", change("evidence", { nonce: 999999n })],
      ["different intent digest", change("evidence", { intentDigest: ZERO_WORD })],
      [
        "wrong publication ordinal",
        () =>
          lyingEfs(fixture.rpcUrl, deployment, ledgerReadsAbi, "publicationAt", (out) => [
            out[0],
            999999n,
            out[2],
          ]),
      ],
      [
        "different execution set",
        () =>
          lyingEfs(fixture.rpcUrl, deployment, ledgerViewsAbi, "records", (out) => [
            out[0],
            out[1],
            { ...(out[2] as object), executionSet: ZERO_WORD },
          ]),
      ],
      [
        "different admission high water",
        () =>
          lyingEfs(fixture.rpcUrl, deployment, ledgerViewsAbi, "records", (out) => [
            out[0],
            out[1],
            { ...(out[2] as object), admissionHighWater: 0n },
          ]),
      ],
      [
        "short header list",
        () =>
          lyingEfs(fixture.rpcUrl, deployment, ledgerViewsAbi, "records", (out) => [
            out[0],
            [],
            out[2],
          ]),
      ],
      [
        "evidence for a publication that is not present",
        () =>
          lyingEfs(fixture.rpcUrl, deployment, ledgerReadsAbi, "evidence", (out) => [3, out[1]]),
      ],
      [
        "an admission row naming another record",
        () =>
          lyingEfs(fixture.rpcUrl, deployment, ledgerReadsAbi, "admission", (out) => [
            out[0],
            { ...(out[1] as object), a: `0x${"ee".repeat(32)}` },
          ]),
      ],
    ];
    for (const [name, make] of lies)
      it(name, async () => {
        const liar = make(efs);
        const o = await openFile(liar, file, { lens: { principals: [B] } });
        expect(o.status).toBe("UNKNOWN");
        expect(o.status === "UNKNOWN" && o.reason?.code).toBe("RPC_ERROR");
        const v = await fileVersions(liar, file, { lens: { principals: [B, A] } });
        expect(v.status).toBe("UNKNOWN");
      });
  });
});
