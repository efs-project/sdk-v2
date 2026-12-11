// SPDX-License-Identifier: MIT
// The entry a Lens selects names which binding it is (PM review 2026-12-10, finding 2): lookupEntry's and
// resolvePath's `selected` carry the entry's binding revision and the selected author's place in the Lens, read back
// against the ledger's own head. "Following latest" (look again) and "citing this entry" (author, revision, target)
// are then told apart: a later change by the same author raises the revision, and the cited one is no longer it.
// Accounts 750 to 752 of anvil's public development mnemonic (750 and 751 write; 752 is a Lens author with nothing).
import { readFileSync } from "node:fs";
import { createPublicClient, http, keccak256, toBytes, toHex } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { createWriter, memoryJournal } from "../../src/actions/index.ts";
import { createEfs } from "../../src/client.ts";
import { type Address, lower, type PrincipalId } from "../../src/core/hex.ts";
import { planCreateFile, planRemoveEntries, planRestoreEntries } from "../../src/files/entries.ts";
import { type HomeRef, lookupEntry, resolvePath } from "../../src/files/folders.ts";
import { ledgerReadsAbi } from "../../src/generated/abis.ts";
import { PURPOSES } from "../../src/generated/constants.ts";
import { bindingKey, keyPrincipal, positionKey } from "../../src/protocol/keys.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8"));
const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
const d = efs.deployment;
const MN = "test test test test test test test test test test test junk";
const alice = mnemonicToAccount(MN, { addressIndex: 750 });
const bob = mnemonicToAccount(MN, { addressIndex: 751 });
const carl = mnemonicToAccount(MN, { addressIndex: 752 });
const text = (s: string) => new TextEncoder().encode(s);
const NAME = "pick.txt";
const place: HomeRef = { kind: "home", address: lower(alice.address) as Address };
const position = lower(
  positionKey(
    PURPOSES.folder,
    `0x${"0".repeat(24)}${place.address.slice(2)}`,
    keccak256(toBytes(NAME)),
  ),
);

const chain = createPublicClient({ transport: http(fixture.rpcUrl) });
/** The ledger's own head for (author, the entry's position): the oracle. */
async function chainHead(author: PrincipalId): Promise<{ state: number; revision: bigint }> {
  const [, h] = await chain.readContract({
    address: d.readers.ledgerReads as `0x${string}`,
    abi: ledgerReadsAbi,
    functionName: "head",
    args: [d.ledger as `0x${string}`, bindingKey(author, position)],
  });
  return { state: Number(h.state), revision: BigInt(h.revision) };
}
async function rpc(method: string, params: unknown[]): Promise<unknown> {
  const r = await fetch(fixture.rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return ((await r.json()) as { result: unknown }).result;
}
const journal = memoryJournal();
const writerFor = async (a: typeof alice) => {
  await rpc("anvil_setBalance", [a.address, toHex(10n ** 20n)]);
  return createWriter(efs, {
    authorizer: { kind: "local", profile: "direct", account: a },
    journal,
  });
};
type W = Awaited<ReturnType<typeof writerFor>>;
const run = async (w: W, planned: Promise<unknown>) => {
  const p = (await planned) as { status: string; parts?: unknown[] };
  if (p.status !== "PLANNED") throw new Error(`not planned: ${p.status}`);
  expect((await w.runSequence(p.parts as never)).state).toBe("COMPLETE");
};
const lookup = async (lens: PrincipalId[]) => {
  const r = await lookupEntry(efs, { folder: place, name: NAME }, { lens: { principals: lens } });
  if (r.status !== "PRESENT") throw new Error(`lookup: ${r.status}`);
  return r;
};

let wa: W;
let wb: W;
let A: PrincipalId;
let B: PrincipalId;
const C = keyPrincipal(carl.address);

beforeAll(async () => {
  wa = await writerFor(alice);
  wb = await writerFor(bob);
  A = wa.principal;
  B = wb.principal;
  await run(wa, planCreateFile(efs, wa, { folder: place, name: NAME, content: text("alice\n") }));
  await run(wb, planCreateFile(efs, wb, { folder: place, name: NAME, content: text("bob\n") }));
}, 180_000);

describe("lookupEntry: the selected entry's revision and Lens index (fixture)", () => {
  it("is the selected author's own binding at the name, read back from the ledger, and their place in the Lens", async () => {
    const r = await lookup([C, B, A]);
    const bobs = await chainHead(B);
    expect(bobs).toEqual({ state: 1, revision: 1n });
    // Carl (first) has nothing here, so Bob (second) decides
    expect(r.selected).toMatchObject({ author: B, revision: bobs.revision, lensIndex: 1 });
    expect(r.candidates.find((c) => c.author === B)?.revision).toBe(r.selected.revision);
    expect((await lookup([A, B])).selected).toMatchObject({ author: A, lensIndex: 0 });
  });

  it("a later change by the selected author raises the revision: a citation of the old one no longer matches", async () => {
    const before = (await lookup([A, B])).selected;
    await run(wa, planRemoveEntries(efs, wa, { entries: [{ folder: place, name: NAME }] }));
    // released: Alice falls through, Bob's entry (index 1) is selected now
    const between = (await lookup([A, B])).selected;
    expect(between).toMatchObject({
      author: B,
      lensIndex: 1,
      revision: (await chainHead(B)).revision,
    });
    await run(wa, planRestoreEntries(efs, wa, { entries: [{ folder: place, name: NAME }] }));
    const after = (await lookup([A, B])).selected;
    const alices = await chainHead(A);
    expect(alices).toEqual({ state: 1, revision: before.revision + 2n }); // release, then restore
    expect(after).toMatchObject({
      author: A,
      lensIndex: 0,
      revision: alices.revision,
      target: before.target,
    });
    expect(after.revision).not.toBe(before.revision);
  });

  it("resolvePath's entry carries the same two fields", async () => {
    const p = await resolvePath(
      efs,
      { from: place, segments: [NAME] },
      { lens: { principals: [C, A, B] } },
    );
    if (p.status !== "PRESENT") throw new Error(p.status);
    expect(p.entry.selected).toMatchObject({
      author: A,
      lensIndex: 1,
      revision: (await chainHead(A)).revision,
    });
  });
});
