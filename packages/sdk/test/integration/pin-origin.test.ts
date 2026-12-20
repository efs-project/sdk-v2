// SPDX-License-Identifier: MIT
// Issue 96: a read resumed at a sealed cursor's block A reads A throughout, never the head B's metadata.
// pinAt verifies the deployment at the head B, probes Ledger.index() at A, and reads at A. It used to hand back B's
// verified `live` beside A's basis, and withPin passed that pair on to inner reads as a VERIFIED pin. An ordinary
// admission between A and B is enough to make the two disagree (live.admissions); no upgrade is needed.
//   - pinAt at A, after an admission at B: A's basis, A's admission count, and nothing of B's.
//   - an inner read of that pin (withPin, pinOf): the same, and never a synthesized VERIFIED pin.
//   - a cursor sealed in the older shape (no admission count in its basis): read at A, the count never filled from B.
//   - a paged read resumed after the admission: every block-bound call goes to A, and its answer is at A.
// Accounts 1410 and 1411 of anvil's public development mnemonic (used by no other test file); names are run-unique.
import { readFileSync } from "node:fs";
import { encodeFunctionData } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { createWriter, memoryJournal } from "../../src/actions/index.ts";
import type { Basis } from "../../src/chain/pool.ts";
import { createEfs, EVERYONE, type LensEntry } from "../../src/client.ts";
import type { Address, PrincipalId, RecordId } from "../../src/core/hex.ts";
import { planCreateFile, planCreateFolder } from "../../src/files/entries.ts";
import { basisOfCursor, type EveryoneCursor, pinAt } from "../../src/files/everyone.ts";
import { type FolderRef, resolvePath } from "../../src/files/folders.ts";
import { ledgerReadsAbi } from "../../src/generated/abis.ts";
import { keyPrincipal } from "../../src/protocol/keys.ts";
import { pinOf, withPin } from "../../src/tags/paging.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8")) as { ledger: Address };
const MNEMONIC = "test test test test test test test test test test test junk";
const accounts = [1410, 1411].map((i) => mnemonicToAccount(MNEMONIC, { addressIndex: i }));
const RUN = `pin96${Date.now().toString(36)}`;
const text = (s: string) => new TextEncoder().encode(s);

/** Every JSON-RPC request this client sends, flattened out of batches. */
const sent: { method: string; params: unknown[] }[] = [];
const efs = createEfs({
  rpcs: [fixture.rpcUrl],
  deployment,
  fetch: async (input, init) => {
    const body = JSON.parse(String(init?.body ?? "null")) as unknown;
    for (const r of Array.isArray(body) ? body : [body])
      sent.push(r as { method: string; params: unknown[] });
    return fetch(input, init as RequestInit);
  },
});
type Writer = Awaited<ReturnType<typeof createWriter>>;
let wa: Writer;
let wb: Writer;
let L: { principals: LensEntry[] };
let P: FolderRef;
const root = (): FolderRef => ({
  kind: "folder",
  directory: efs.deployment.root.directoryRecordId as RecordId,
});
const rpc = (method: string, params: unknown[] = []) =>
  fetch(fixture.rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
const run = async <T>(w: Writer, planned: Promise<unknown>): Promise<T> => {
  const p = (await planned) as { status: string; parts?: unknown; review?: T };
  if (p.status !== "PLANNED") throw new Error(`not planned: ${p.status}`);
  expect((await w.runSequence(p.parts as never)).state).toBe("COMPLETE");
  return p.review as T;
};
let files = 0;
/** One more admission on the chain: a stranger's file in P. */
const admit = () =>
  run(
    wb,
    planCreateFile(efs, wb, {
      folder: P,
      name: `extra-${files++}`,
      content: text("later\n"),
      lens: { principals: [wb.principal] },
    }),
  );
/** A, at the head: its verified basis (with its admission count). */
async function headA(): Promise<Basis & { admissions: bigint }> {
  const pin = await efs.at("latest");
  if (pin.status !== "VERIFIED") throw new Error(`pin: ${pin.status}`);
  if (pin.basis.admissions === undefined) throw new Error("a verified pin has an admission count");
  return pin.basis as Basis & { admissions: bigint };
}
/** The head's admission count now (B). */
async function countNow(): Promise<bigint> {
  return (await headA()).admissions;
}
/** What an internal pin says, read loosely: on main it was a PinResult, after #96 a block-only result. */
type Loose = { basis?: Basis; live?: { admissions?: bigint }; kind?: string; status?: string };
// withPin's third argument (the deployment metadata) is gone after #96; call it the same way before and after.
const nest = withPin as (o: object, basis: Basis, live?: unknown) => object;

beforeAll(async () => {
  for (const a of accounts) await rpc("anvil_setBalance", [a.address, "0x56bc75e2d63100000"]);
  const journal = memoryJournal();
  [wa, wb] = (await Promise.all(
    accounts.map((account) =>
      createWriter(efs, { authorizer: { kind: "local", profile: "direct", account }, journal }),
    ),
  )) as [Writer, Writer];
  const A = keyPrincipal(accounts[0]?.address as Address) as PrincipalId;
  L = { principals: [A, EVERYONE] };
  P = (
    await run<{ created: FolderRef }>(
      wa,
      planCreateFolder(efs, wa, { folder: root(), name: `${RUN}-p`, lens: { principals: [A] } }),
    )
  ).created;
  // A stranger's file: under [A, everyone] its pick needs the everyone tier, so a small budget pages the read.
  await run(
    wb,
    planCreateFile(efs, wb, {
      folder: P,
      name: "doc",
      content: text("B's doc\n"),
      lens: { principals: [wb.principal] },
    }),
  );
}, 300_000);

describe("a read at a sealed cursor's block reads that block throughout (issue 96)", () => {
  it("pinAt at A, after an admission at B: A's basis and admission count, nothing of B's", async () => {
    const a = await headA();
    await admit();
    const b = await countNow();
    expect(b).toBeGreaterThan(a.admissions);
    const r = (await pinAt(efs, basisOfCursor(a), {})) as { ok: boolean } & Loose;
    expect(r.ok).toBe(true);
    expect(r.basis).toMatchObject({ blockHash: a.blockHash, admissions: a.admissions });
    // Wherever metadata is supplied with A's basis, it is A's.
    expect(r.live?.admissions ?? a.admissions).toBe(a.admissions);
  });

  it("an inner read of that pin (withPin, pinOf) reads A's basis, and is no synthesized VERIFIED pin", async () => {
    const a = await headA();
    await admit();
    const r = (await pinAt(efs, basisOfCursor(a), {})) as { ok: boolean } & Loose;
    if (!r.ok || !r.basis) throw new Error("pinAt at A");
    const inner = (await pinOf(efs, nest({}, r.basis, r.live) as never)) as Loose;
    expect(inner.basis).toMatchObject({ blockHash: a.blockHash, admissions: a.admissions });
    expect(inner.live?.admissions ?? a.admissions).toBe(a.admissions);
    // A pin handed down to an inner read was never verified at A: it does not claim to be a verified pin.
    expect(inner.kind).not.toBe("efs.pin");
    expect(inner.status).not.toBe("VERIFIED");
  });

  it("an older cursor's basis (no admission count): read at A, the count never filled in from B", async () => {
    const a = await headA();
    await admit();
    const { admissions: _dropped, ...older } = basisOfCursor(a);
    const r = (await pinAt(efs, older, {})) as { ok: boolean } & Loose;
    expect(r.ok).toBe(true);
    expect(r.basis?.blockHash).toBe(a.blockHash);
    expect(r.basis?.admissions).toBeUndefined();
    expect(r.live).toBeUndefined();
  });

  it("a paged read resumed after an admission: every block-bound call at A, its answer at A", async () => {
    const segments = [`${RUN}-p`, "doc"];
    const first = await resolvePath(efs, { from: root(), segments }, { lens: L, budget: 1 });
    const reasonOf = first.status === "UNKNOWN" ? (first.reason as { next?: EveryoneCursor }) : {};
    const cursor = reasonOf.next;
    if (!cursor) throw new Error(`expected an unfinished path: ${first.status}`);
    const origin = cursor.basis;
    await admit();
    sent.length = 0;
    const done = await resolvePath(
      efs,
      { from: root(), segments },
      { lens: L, budget: 100, cursor },
    );
    expect(done).toMatchObject({
      status: "PRESENT",
      basis: {
        blockNumber: BigInt(origin.blockNumber),
        blockHash: origin.blockHash,
        admissions: BigInt(origin.admissions as string),
      },
    });
    // pinAt verifies the deployment at the head (describe() and the deployless code-hash probe): those name B. Every
    // other call names A.
    const describe = encodeFunctionData({
      abi: ledgerReadsAbi,
      functionName: "describe",
      args: [deployment.ledger],
    }).slice(0, 10);
    const verify = (c: { to?: string; data?: string }) =>
      c.to === undefined || (c.data ?? "").startsWith(describe);
    const named = sent.flatMap((r) => {
      if (r.method !== "eth_call") return [];
      const [c, at] = r.params as [{ to?: string; data?: string }, { blockHash?: string }];
      return verify(c) ? [] : [at.blockHash?.toLowerCase()];
    });
    expect(named.length).toBeGreaterThan(0);
    expect(new Set(named)).toEqual(new Set([origin.blockHash.toLowerCase()]));
  });
});
