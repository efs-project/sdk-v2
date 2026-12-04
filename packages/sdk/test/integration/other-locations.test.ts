// SPDX-License-Identifier: MIT
// Other locations of a file's bytes, as a read of its own (F2): otherLocations lists the digest list's locations in
// the order a whole-file read tries them, with who published each, and a coverage in FolderCoverage's shape. Not
// COMPLETE never means "no other location". Accounts 89 and 90 of anvil's public development mnemonic.
import { readFileSync } from "node:fs";
import { sha256, toHex } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { createWriter, memoryJournal } from "../../src/actions/index.ts";
import { createEfs } from "../../src/client.ts";
import type { Address, Hex, PrincipalId } from "../../src/core/hex.ts";
import { type OpenedFile, openFile } from "../../src/files/bytes.ts";
import { planCreateFile } from "../../src/files/entries.ts";
import { planAddLocation } from "../../src/files/location.ts";
import { otherLocations } from "../../src/files/siblings.ts";
import { indexAbi } from "../../src/generated/abis.ts";
import { sel, tampered } from "./tamper.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8"));
const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
const MN = "test test test test test test test test test test test junk";
const alice = mnemonicToAccount(MN, { addressIndex: 89 });
const bob = mnemonicToAccount(MN, { addressIndex: 90 });
const bytes = new TextEncoder().encode(`other-locations ${Date.now()} ${Math.random()}`);
const CID = "ipfs://bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy";

async function rpc(method: string, params: unknown[] = []): Promise<unknown> {
  const res = await fetch(fixture.rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return ((await res.json()) as { result?: unknown }).result;
}
type W = Awaited<ReturnType<typeof createWriter>>;
const writer = async (a: typeof alice) => {
  await rpc("anvil_setBalance", [a.address, toHex(10n ** 20n)]);
  return createWriter(efs, {
    authorizer: { kind: "local", profile: "direct", account: a },
    journal: memoryJournal(),
  });
};
/** Publish `locator` for the file's bytes; the block the save is visible at. */
const add = async (w: W, locator: string) => {
  const p = await planAddLocation(efs, w, {
    content: {
      kind: "external",
      length: BigInt(bytes.length),
      sha256: sha256(bytes),
      locator,
      verify: false,
    },
  });
  if (p.status !== "PLANNED") throw new Error(p.status);
  const done = await w.runSequence(p.parts);
  expect(done.state).toBe("COMPLETE");
  return done.visibleAt as { blockNumber: bigint; blockHash: Hex };
};

let wa: W;
let wb: W;
let A: PrincipalId;
let B: PrincipalId;
let file: OpenedFile;
beforeAll(async () => {
  wa = await writer(alice);
  wb = await writer(bob);
  A = wa.principal;
  B = wb.principal;
  const made = await planCreateFile(efs, wa, {
    folder: { kind: "home", address: alice.address.toLowerCase() as Address },
    name: "located.txt",
    content: bytes,
  });
  if (made.status !== "PLANNED") throw new Error(made.status);
  expect((await wa.runSequence(made.parts)).state).toBe("COMPLETE");
  const o = await openFile(efs, made.review.file, { lens: { principals: [A] } });
  if (o.status !== "PRESENT") throw new Error(o.status);
  file = o.file;
}, 120_000);

describe("otherLocations", () => {
  it("none yet: PRESENT, no locations, COMPLETE", async () => {
    const r = await otherLocations(efs, file, { lens: { principals: [A] } });
    expect(r).toMatchObject({ kind: "efs.otherLocations", status: "PRESENT", locations: [] });
    if (r.status === "PRESENT") expect(r.coverage).toEqual({ state: "COMPLETE" });
  });

  it("your own planAddLocation reads back at its block, with you as its publisher", async () => {
    const at = await add(wa, "https://alice.example/located.txt");
    const r = await otherLocations(efs, file, { lens: { principals: [A] }, atLeast: at });
    if (r.status !== "PRESENT") throw new Error(r.status);
    expect(r.basis.blockNumber).toBeGreaterThanOrEqual(at.blockNumber);
    expect(r.coverage).toEqual({ state: "COMPLETE" });
    expect(r.locations).toEqual([
      {
        location: expect.objectContaining({
          scheme: "https",
          uri: "https://alice.example/located.txt",
        }),
        publisher: A,
      },
    ]);
  });

  it("someone outside the Lens: only a carrier locator, marked stranger; inside the Lens, every one in Lens order", async () => {
    await add(wb, "https://bob.example/located.txt");
    const at = await add(wb, CID);
    const outside = await otherLocations(efs, file, { lens: { principals: [A] }, atLeast: at });
    if (outside.status !== "PRESENT") throw new Error(outside.status);
    expect(
      outside.locations.map((l) => [l.location.uri, l.publisher, l.stranger ?? false]),
    ).toEqual([
      ["https://alice.example/located.txt", A, false],
      [CID, B, true],
    ]);
    const inside = await otherLocations(efs, file, { lens: { principals: [A, B] }, atLeast: at });
    if (inside.status !== "PRESENT") throw new Error(inside.status);
    expect(inside.locations.map((l) => [l.location.uri, l.publisher, l.stranger ?? false])).toEqual(
      [
        ["https://alice.example/located.txt", A, false],
        ["https://bob.example/located.txt", B, false],
        [CID, B, false],
      ],
    );
  });

  it("the index's word on the list is the coverage: INDEX_PARTIAL, or UNKNOWN when it does not vouch", async () => {
    const HEAD = sel(indexAbi, "postingHeadOf");
    // The first word of postingHeadOf's reply is the index's Coverage (1 UNKNOWN, 2 PARTIAL, 3 COMPLETE).
    const saying = (coverage: number) =>
      createEfs({
        rpcs: [fixture.rpcUrl],
        deployment,
        fetch: tampered({
          [HEAD]: (r) => `0x${coverage.toString(16).padStart(64, "0")}${r.slice(66)}` as Hex,
        }),
      });
    const lens = { lens: { principals: [A] } };
    const partial = await otherLocations(saying(2), file, lens);
    if (partial.status !== "PRESENT") throw new Error(partial.status);
    expect(partial.coverage).toEqual({ state: "PARTIAL", why: "INDEX_PARTIAL" });
    expect(partial.locations.map((l) => l.location.uri)).toContain(
      "https://alice.example/located.txt",
    );
    const unknown = await otherLocations(saying(1), file, lens);
    expect(unknown).toMatchObject({
      status: "PRESENT",
      coverage: { state: "UNKNOWN", reason: { code: "NOT_YET_DECIDABLE" } },
    });
  });

  it("a deployment that keeps no digest list: INVALID, never PRESENT with no locations", async () => {
    const families = (deployment.index.families as { kind: number }[]).filter((f) => f.kind !== 15);
    const none = createEfs({
      rpcs: [fixture.rpcUrl],
      deployment: { ...deployment, index: { ...deployment.index, families } },
    });
    expect(await otherLocations(none, file)).toMatchObject({
      kind: "efs.otherLocations",
      status: "INVALID",
      reason: { code: "UNSUPPORTED_PROFILE", retry: "never" },
    });
  });
});
