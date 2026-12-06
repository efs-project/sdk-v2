// SPDX-License-Identifier: MIT
// revisionPublisher (PM 2026-12-06): who first published the revision an open shows, read at the same block, next to
// `author` (whose HEAD decided). B adopts A's revision with a bare BIND(HEAD, file, 0 → A's revision) (the shape
// planAdoptRevision will send); B's view then reads author B, revisionPublisher A. A publisher that can't be read
// fails the read (UNKNOWN), never a field dropped or copied from `author`.
import { readFileSync } from "node:fs";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { createWriter, memoryJournal } from "../../src/actions/index.ts";
import { batchGasOf, gasPlanFor, splitPublications } from "../../src/actions/split.ts";
import { createEfs, type Efs } from "../../src/client.ts";
import type { Address, PrincipalId, RecordId } from "../../src/core/hex.ts";
import { type FileRef, openFile, readBytes } from "../../src/files/bytes.ts";
import { planCreateFile } from "../../src/files/entries.ts";
import type { ParentRef } from "../../src/files/folders.ts";
import { revisionHistory } from "../../src/files/history.ts";
import { blank } from "../../src/files/plan.ts";
import { fileVersions } from "../../src/files/versions.ts";
import { ledgerReadsAbi } from "../../src/generated/abis.ts";
import { ACTION, PURPOSES } from "../../src/generated/constants.ts";
import { lyingEfs } from "./lying.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8"));
const MNEMONIC = "test test test test test test test test test test test junk"; // anvil's public dev mnemonic
const ada = mnemonicToAccount(MNEMONIC, { addressIndex: 140 });
const ben = mnemonicToAccount(MNEMONIC, { addressIndex: 141 });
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
const content = text(`A's corrected version ${Date.now().toString(36)}\n`);

beforeAll(async () => {
  for (const a of [ada, ben]) await rpc("anvil_setBalance", [a.address, "0x56bc75e2d63100000"]); // 100 ETH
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

  it("fileVersions rows carry it, in one batch at the read's block", async () => {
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

  it("revisionHistory reads every revision's publisher in one batch (never the zero word)", async () => {
    const h = await revisionHistory(efs, {
      kind: "revision",
      recordId: revision,
      file: file.subject,
    });
    if (h.status !== "PRESENT") throw new Error(h.status);
    expect(h.revisions.map((r) => r.revisionPublisher)).toEqual([A]);
  });

  describe("a publisher that can't be read fails the open (UNKNOWN), never falls back to author", () => {
    const lies: [string, (efs: Efs) => Efs][] = [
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
