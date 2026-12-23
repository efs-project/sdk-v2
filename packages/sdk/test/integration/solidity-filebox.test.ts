// SPDX-License-Identifier: MIT
// The @efs/solidity example on a real chain: packages/solidity/examples/FileBox.sol, compiled here with forge (the
// integration lane has Foundry for anvil), deployed on the fixture chain, saves a file into its own home as its own
// principal, and the file reads back two ways: through @efs/sdk (readPath under a Lens of the box's principal) and
// through the contract's own on-chain load (ILedgerHot head → HEAD → revision body). A second save edits the file; a
// name another author already published is not published again; another account cannot save.
// Account: index 770 of anvil's public development mnemonic (this file's block is 770–779), funded here.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Abi,
  bytesToHex,
  createPublicClient,
  createWalletClient,
  encodeAbiParameters,
  getAddress,
  type Hex,
  hexToBytes,
  http,
  keccak256,
  toHex,
} from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { createEfs } from "../../src/client.ts";
import type { Address, PrincipalId } from "../../src/core/hex.ts";
import { type HomeRef, listFolder } from "../../src/files/folders.ts";
import { readPath } from "../../src/files/read.ts";
import { ledgerAbi } from "../../src/generated/abis.ts";
import { contractPrincipal, keyPrincipal } from "../../src/protocol/keys.ts";
import { recordingFetch } from "../../src/testing/index.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8")) as {
  ledger: Address;
  realmOrigin: Hex;
  typeIds: Record<string, Hex>;
};
const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
const MNEMONIC = "test test test test test test test test test test test junk"; // anvil's public dev mnemonic
const owner = mnemonicToAccount(MNEMONIC, { addressIndex: 770 });
const stranger = mnemonicToAccount(MNEMONIC, { addressIndex: 771 });
const pub = createPublicClient({ transport: http(fixture.rpcUrl) });
const wallet = createWalletClient({ transport: http(fixture.rpcUrl) });
const text = (s: string) => new TextEncoder().encode(s);
const rpc = (method: string, params: unknown[]) =>
  fetch(fixture.rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });

const SOLIDITY = join(import.meta.dirname, "../../../solidity");
let work: string;
let abi: Abi;
let box: Address;
// Names this box alone uses: the integration suite shares one chain, and other files publish "hello.txt" and
// "note.txt", so a "new name" assertion on a shared name is false on a full run.
let HELLO: string;
let NOTE: string;
let P: PrincipalId;
const home = (): HomeRef => ({ kind: "home", address: box });

/** Compile the example alone (no tests, so no forge-std), into a directory of this run's own. */
function compile(): { abi: Abi; bytecode: Hex } {
  work = mkdtempSync(join(tmpdir(), "efs-filebox-"));
  const r = spawnSync(
    "forge",
    [
      "build",
      "--root",
      SOLIDITY,
      "--out",
      join(work, "out"),
      "--cache-path",
      join(work, "cache"),
      join(SOLIDITY, "examples/FileBox.sol"),
    ],
    { encoding: "utf8", timeout: 170_000 },
  );
  if (r.status !== 0)
    throw new Error(`forge build failed (${r.status}):\n${r.stdout}\n${r.stderr}`);
  const art = JSON.parse(readFileSync(join(work, "out/FileBox.sol/FileBox.json"), "utf8")) as {
    abi: Abi;
    bytecode: { object: Hex };
  };
  return { abi: art.abi, bytecode: art.bytecode.object };
}

async function save(name: string, data: Uint8Array, account = owner) {
  const hash = await wallet.writeContract({
    address: box,
    abi,
    functionName: "save",
    args: [toHex(text(name)), bytesToHex(data)],
    account,
    chain: null,
  });
  return pub.waitForTransactionReceipt({ hash });
}

async function load(name: string): Promise<[boolean, Uint8Array]> {
  const [found, data] = (await pub.readContract({
    address: box,
    abi,
    functionName: "load",
    args: [toHex(text(name))],
  })) as [boolean, Hex];
  return [found, hexToBytes(data)];
}

/** The SDK's read of `name` in the box's home under a Lens of the box's principal alone. */
async function sdkRead(name: string) {
  const r = await readPath(efs, [name], { from: home(), lens: [P] });
  if (r.status !== "VERIFIED") throw new Error(`readPath: ${r.stage} ${r.status}`);
  return r;
}

/** How many times the files-name/3 record of `name` has been published (0 when it does not exist). */
async function nameOccurrences(name: string): Promise<bigint> {
  const id = keccak256(
    encodeAbiParameters(
      [{ type: "bytes32" }, { type: "bytes32" }, { type: "bytes32" }],
      [
        keccak256(toHex("efs/record/1")),
        deployment.typeIds["files-name/3"] as Hex,
        keccak256(toHex(name)),
      ],
    ),
  );
  const h = (await pub.readContract({
    address: deployment.ledger,
    abi: ledgerAbi,
    functionName: "recordHeader",
    args: [id],
  })) as readonly [Hex, bigint, number, bigint, number];
  return h[3];
}

beforeAll(async () => {
  const built = compile();
  abi = built.abi;
  for (const a of [owner, stranger])
    await rpc("anvil_setBalance", [a.address, "0x56bc75e2d63100000"]); // 100 ETH
  const t = deployment.typeIds;
  const hash = await wallet.deployContract({
    abi,
    bytecode: built.bytecode,
    args: [deployment.ledger, t["files-root/1"], t["files-child/1"], t["files-name/3"]],
    account: owner,
    chain: null,
  });
  const receipt = await pub.waitForTransactionReceipt({ hash });
  if (!receipt.contractAddress) throw new Error("FileBox was not deployed");
  box = receipt.contractAddress.toLowerCase() as Address;
  P = contractPrincipal(deployment.realmOrigin, box);
  HELLO = `hello-${box.slice(2, 10)}.txt`;
  NOTE = `note-${box.slice(2, 10)}.txt`;
});

afterAll(() => {
  if (work) rmSync(work, { recursive: true, force: true });
});

describe("@efs/solidity FileBox on a fixture chain", () => {
  it("authors as its own contract principal, and its home is its address", async () => {
    expect(await pub.readContract({ address: box, abi, functionName: "author" })).toBe(P);
    expect(await pub.readContract({ address: box, abi, functionName: "home" })).toBe(
      `0x${box.slice(2).padStart(64, "0")}`,
    );
  });

  it("save creates the file; @efs/sdk and the contract's own load read the same bytes", async () => {
    const hello = text("hello from a contract\n");
    const before = await nameOccurrences(HELLO);
    expect(before).toBe(0n);
    expect((await save(HELLO, hello)).status).toBe("success");
    // the name was new, so the box published its files-name/3 record once
    expect(await nameOccurrences(HELLO)).toBe(1n);

    const r = await sdkRead(HELLO);
    expect(r.bytes).toEqual(hello);
    expect(r.path.chain).toHaveLength(1);
    expect(r.path.chain[0]?.author).toBe(P);
    expect(await load(HELLO)).toEqual([true, hello]);

    // the home lists it, and its owner is the box's contract principal
    const page = await listFolder(efs, home(), { lens: [P] });
    if (page.status !== "PRESENT") throw new Error(page.status);
    expect(page.folder).toMatchObject({ kind: "home", address: box, owner: P });
    expect(page.rows.map((row) => row.name)).toContain(HELLO);
  });

  it("binary bytes at an odd length round-trip both ways", async () => {
    const data = Uint8Array.from({ length: 1001 }, (_, i) => (i * 37 + 11) & 0xff);
    expect((await save("data.bin", data)).status).toBe("success");
    expect((await sdkRead("data.bin")).bytes).toEqual(data);
    expect(await load("data.bin")).toEqual([true, data]);
  });

  it("a second save edits the file: a new revision, read back both ways", async () => {
    expect(await readPath(efs, [NOTE], { from: home(), lens: [P] })).toMatchObject({
      stage: "path",
      status: "ABSENT_PROVEN",
    });
    expect((await save(NOTE, text("one"))).status).toBe("success");
    const r1 = await sdkRead(NOTE);
    expect((await save(NOTE, text("two, longer than the first"))).status).toBe("success");
    const r2 = await sdkRead(NOTE);
    expect(r2.bytes).toEqual(text("two, longer than the first"));
    expect(r2.file.file).toBe(r1.file.file);
    expect(r2.file.revision).not.toBe(r1.file.revision);
    expect(r2.file.parent).toBe(r1.file.revision); // a files-child/1 edit of the first revision
    expect(r2.file.author).toBe(P);
    expect(await load(NOTE)).toEqual([true, text("two, longer than the first")]);
    // an edit publishes no name record
    expect(await nameOccurrences(NOTE)).toBe(1n);
    // the box created two files so far plus this one; the edit created none
    expect(await pub.readContract({ address: box, abi, functionName: "created" })).toBe(3n);
  });

  it("a name another author already published is reused, not published again", async () => {
    const before = await nameOccurrences("readme.txt");
    expect(before).toBeGreaterThan(0n); // the seed's readme.txt
    expect((await save("readme.txt", text("the box's own readme"))).status).toBe("success");
    expect(await nameOccurrences("readme.txt")).toBe(before);
    expect((await sdkRead("readme.txt")).bytes).toEqual(text("the box's own readme"));
    expect(await load("readme.txt")).toEqual([true, text("the box's own readme")]);
  });

  it("a name with no file is not found; only the owner saves", async () => {
    expect(await load("missing.txt")).toEqual([false, new Uint8Array()]);
    await expect(save("x.txt", text("x"), stranger)).rejects.toThrow(/NotOwner/);
    expect(await load("x.txt")).toEqual([false, new Uint8Array()]);
  });

  it("its author id leads back to its address (addressesOf), without a read once a file of its was opened", async () => {
    expect((await save(`author-${HELLO}`, text("who wrote this?"))).status).toBe("success");
    const stranger20 = `0x${"7b".repeat(20)}` as Address;
    const never = contractPrincipal(deployment.realmOrigin, stranger20);
    const key = keyPrincipal(owner.address);
    const calls = recordingFetch(globalThis.fetch as never);
    const fresh = () =>
      createEfs({ rpcs: [fixture.rpcUrl], deployment, fetch: calls.fetch as never });
    const looked = await fresh().lens.addressesOf([P, never, key]);
    expect(looked).toMatchObject({
      kind: "efs.addresses",
      status: "PRESENT",
      rows: [
        { status: "PRESENT", id: P, address: getAddress(box), account: "contract" },
        { status: "ABSENT_PROVEN", id: never },
        { status: "PRESENT", id: key, address: getAddress(owner.address), account: "key" },
      ],
    });
    // reading the file checks who published it: the address is kept from that
    const reader = fresh();
    const r = await readPath(reader, [`author-${HELLO}`], { from: home(), lens: [P] });
    if (r.status !== "VERIFIED") throw new Error(r.status);
    const before = calls.calls.length;
    expect(await reader.lens.addressesOf([P])).toEqual({
      kind: "efs.addresses",
      status: "PRESENT",
      rows: [{ status: "PRESENT", id: P, address: getAddress(box), account: "contract" }],
      evidence: { attempts: [], requests: 0 },
    });
    expect(calls.calls.length).toBe(before);
  });
});
