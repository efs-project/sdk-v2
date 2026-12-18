// SPDX-License-Identifier: MIT
// Issue 68: the contracts' own property example (examples/OnchainProperties.sol, vendored unchanged at the pin) built
// from the PACKED @efs/solidity, as a downstream app builds it, and run on the fixture chain. tools/pack.mjs packs the
// package into this run's own directory; tools/solidity-consumers.mjs compiles the example against that tarball alone
// (solc standard JSON, import callback off, optimizer 200, bytecodeHash none, solc 0.8.37, prague, no via-IR). Then:
// PropertyKeeper saves a 32-byte setting as itself and edits it; PayoutBoard (a second contract) and @efs/sdk read it
// under the keeper's Realm principal (openHome → home.owner); a label round-trips the same way; and the keeper's bare
// address in the Lens, a different author, reads nothing of the contract's.
// Accounts: 990 to 993 of anvil's public development mnemonic (this file's block is 990–999; 970 and 971 belong to
// typed-names.test.ts). Gas: each write's receipt gasUsed and each on-chain read's eth_estimateGas, printed as one
// JSON line (also written to $EFS_ISSUE68_GAS when set).
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Abi,
  createPublicClient,
  createWalletClient,
  encodeFunctionData,
  type Hex,
  hexToString,
  http,
  pad,
  toHex,
} from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { createEfs } from "../../src/client.ts";
import type { Address, PrincipalId } from "../../src/core/hex.ts";
import { openHome } from "../../src/files/folders.ts";
import { contractPrincipal } from "../../src/protocol/keys.ts";
import { labelOf } from "../../src/tags/names.ts";
import { propertyOf } from "../../src/tags/properties.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8")) as {
  ledger: Address;
  realmOrigin: Hex;
  typeIds: Record<string, Hex>;
  readers: {
    ledgerReads: Address;
    filesPageReader: { address: Address };
    lensReader: { address: Address };
  };
};
const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
const MNEMONIC = "test test test test test test test test test test test junk"; // anvil's public dev mnemonic
const owner = mnemonicToAccount(MNEMONIC, { addressIndex: 990 });
const payeeA = mnemonicToAccount(MNEMONIC, { addressIndex: 991 }).address;
const payeeB = mnemonicToAccount(MNEMONIC, { addressIndex: 992 }).address;
const pub = createPublicClient({ transport: http(fixture.rpcUrl) });
const wallet = createWalletClient({ transport: http(fixture.rpcUrl) });
const rpc = (method: string, params: unknown[]) =>
  fetch(fixture.rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });

const ROOT = join(import.meta.dirname, "../../../..");
type Art = { abi: Abi; bytecode: Hex; deployedBytecode: Hex };
let work: string;
let art: Record<"PropertyKeeper" | "PayoutBoard", Art>;
let keeper: Address;
let board: Address;
let stranger: Address; // a PayoutBoard whose list is the keeper's bare address
let P: PrincipalId;
let subject: Hex; // the keeper's home, a left-padded address
const gas: Record<string, string> = {};

/** Pack @efs/solidity into this run's own directory and compile the example against that tarball alone. */
function build(): Record<"PropertyKeeper" | "PayoutBoard", Art> {
  work = mkdtempSync(join(tmpdir(), "efs-issue68-"));
  const node = (args: string[]) => {
    const r = spawnSync(process.execPath, args, { cwd: ROOT, encoding: "utf8", timeout: 170_000 });
    if (r.status !== 0)
      throw new Error(`node ${args.join(" ")} (${r.status}):\n${r.stdout}\n${r.stderr}`);
  };
  node(["tools/pack.mjs", "--only", "solidity", "--dest", join(work, "packs")]);
  const pack = JSON.parse(readFileSync(join(work, "packs/pack.json"), "utf8")) as {
    artifacts: { name: string; file: string }[];
  };
  const tgz = pack.artifacts.find((a) => a.name === "@efs/solidity")?.file;
  if (!tgz) throw new Error("tools/pack.mjs packed no @efs/solidity");
  node([
    "tools/solidity-consumers.mjs",
    "--tarball",
    join(work, "packs", tgz),
    "--solc",
    "0.8.37",
    "--evm",
    "prague",
    "--via-ir",
    "false",
    "--only",
    "PropertyKeeper,PayoutBoard",
    "--out",
    join(work, "artifacts.json"),
  ]);
  return JSON.parse(readFileSync(join(work, "artifacts.json"), "utf8"));
}

async function deploy(a: Art, args: unknown[]): Promise<Address> {
  const hash = await wallet.deployContract({
    abi: a.abi,
    bytecode: a.bytecode,
    args,
    account: owner,
    chain: null,
  });
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== "success" || !r.contractAddress) throw new Error("deploy failed");
  return r.contractAddress.toLowerCase() as Address;
}

/** A keeper write; its receipt's gasUsed is kept under `label`. */
async function write(label: string, functionName: string, args: unknown[]) {
  const hash = await wallet.writeContract({
    address: keeper,
    abi: art.PropertyKeeper.abi,
    functionName,
    args,
    account: owner,
    chain: null,
  });
  const r = await pub.waitForTransactionReceipt({ hash });
  gas[label] = r.gasUsed.toString();
  return r;
}

const read = (address: Address, functionName: string, args: unknown[]) =>
  pub.readContract({ address, abi: art.PayoutBoard.abi, functionName, args });

/** eth_estimateGas of a view call on the board (the read as a transaction would pay it, 21,000 included). */
async function readGas(label: string, functionName: string, args: unknown[]) {
  const g = await pub.estimateGas({
    account: owner.address,
    to: board,
    data: encodeFunctionData({ abi: art.PayoutBoard.abi, functionName, args }),
  });
  gas[label] = g.toString();
}

const home = () => ({ kind: "home" as const, address: keeper });

beforeAll(async () => {
  art = build();
  await rpc("anvil_setBalance", [owner.address, "0x56bc75e2d63100000"]); // 100 ETH
  const t = deployment.typeIds;
  const files = {
    root: t["files-root/1"],
    child: t["files-child/1"],
    directory: t["files-directory/1"],
    name: t["files-name/3"],
    bytes_: t["files-bytes/1"],
    content: t["files-content/1"],
    external_: t["files-external/1"],
    alias_: t["directory-alias/1"],
    notice: t["realm-notice/1"],
    span: t["files-span/1"],
  };
  const topics = { word: t["topic-word/1"], topic: t["topic/1"], text: t["text/1"] };
  keeper = await deploy(art.PropertyKeeper, [deployment.ledger, files, topics]);
  subject = pad(keeper, { size: 32 });
  const opened = await openHome(efs, keeper);
  if (opened.status !== "PRESENT") throw new Error(`openHome: ${opened.status}`);
  P = opened.home.owner;
  const realm = {
    ledger: deployment.ledger,
    reads: deployment.readers.ledgerReads,
    pages: deployment.readers.filesPageReader.address,
    lens: deployment.readers.lensReader.address,
    rootType: t["files-root/1"],
    childType: t["files-child/1"],
  };
  board = await deploy(art.PayoutBoard, [realm, t["text/1"], [P]]);
  stranger = await deploy(art.PayoutBoard, [realm, t["text/1"], [subject]]);
});

afterAll(() => {
  if (work) rmSync(work, { recursive: true, force: true });
  const line = JSON.stringify({ issue68Gas: gas });
  console.log(line);
  if (process.env["EFS_ISSUE68_GAS"]) writeFileSync(process.env["EFS_ISSUE68_GAS"], `${line}\n`);
});

describe("@efs/solidity OnchainProperties from the packed tarball, on a fixture chain", () => {
  it("the keeper's Realm principal: openHome's owner, the contract's own principal(), not its bare address", async () => {
    expect(P).toBe(contractPrincipal(deployment.realmOrigin, keeper));
    expect(
      await pub.readContract({
        address: keeper,
        abi: art.PropertyKeeper.abi,
        functionName: "principal",
      }),
    ).toBe(P);
    expect(P).not.toBe(subject);
  });

  it("saves, then edits, a 32-byte setting; a second contract and @efs/sdk read each value", async () => {
    const key = await read(board, "PAYEE_KEY", []);
    const ts = (lens: readonly (PrincipalId | Address)[]) =>
      propertyOf(efs, home(), "payee", { lens });

    expect(
      (await write("set first", "set", [subject, toHex("payee"), pad(payeeA, { size: 32 })]))
        .status,
    ).toBe("success");
    expect((await read(board, "payee", [subject])) as Address).toBe(payeeA);
    await readGas("PayoutBoard.payee", "payee", [subject]);
    const first = await ts([P]);
    if (first.status !== "PRESENT") throw new Error(`propertyOf: ${first.status}`);
    expect(first.property.keyId).toBe(key);
    expect(first.subject).toBe(subject);
    expect(first.property.author).toBe(P);
    expect(first.property.value).toEqual({ kind: "address", address: payeeA.toLowerCase() });

    expect(
      (await write("set edit", "set", [subject, toHex("payee"), pad(payeeB, { size: 32 })])).status,
    ).toBe("success");
    expect((await read(board, "payee", [subject])) as Address).toBe(payeeB);
    const second = await ts([P]);
    if (second.status !== "PRESENT") throw new Error(`propertyOf: ${second.status}`);
    expect(second.property.value).toEqual({ kind: "address", address: payeeB.toLowerCase() });

    // the second contract acts on the edited value: the ether goes to B
    const before = await pub.getBalance({ address: payeeB });
    const hash = await wallet.writeContract({
      address: board,
      abi: art.PayoutBoard.abi,
      functionName: "pay",
      args: [subject],
      value: 1000n,
      account: owner,
      chain: null,
    });
    expect((await pub.waitForTransactionReceipt({ hash })).status).toBe("success");
    expect((await pub.getBalance({ address: payeeB })) - before).toBe(1000n);

    // negative control: the keeper's bare address is a different author (its key principal), who said nothing
    const bare = await ts([keeper]);
    expect(bare.status).toBe("ABSENT_PROVEN");
    await expect(read(stranger, "payee", [subject])).rejects.toThrow();
  });

  it("a label round-trips: set and changed by the keeper, read by the board and by @efs/sdk", async () => {
    const ts = async (lens: readonly (PrincipalId | Address)[]) =>
      labelOf(efs, home(), { lens, langs: ["en"] });
    expect(
      (await write("setLabel first", "setLabel", [subject, toHex("en"), toHex("Keeper's box")]))
        .status,
    ).toBe("success");
    expect(hexToString((await read(board, "nameOf", [subject])) as Hex)).toBe("Keeper's box");
    await readGas("PayoutBoard.nameOf", "nameOf", [subject]);
    const one = await ts([P]);
    if (one.status !== "PRESENT") throw new Error(`labelOf: ${one.status}`);
    expect(one.label).toMatchObject({ text: "Keeper's box", lang: "en", author: P });

    const remember = await wallet.writeContract({
      address: board,
      abi: art.PayoutBoard.abi,
      functionName: "remember",
      args: [subject],
      account: owner,
      chain: null,
    });
    expect((await pub.waitForTransactionReceipt({ hash: remember })).status).toBe("success");
    expect(await read(board, "sameName", [subject])).toBe(true);

    expect(
      (await write("setLabel edit", "setLabel", [subject, toHex("en"), toHex("Renamed box")]))
        .status,
    ).toBe("success");
    expect(hexToString((await read(board, "nameOf", [subject])) as Hex)).toBe("Renamed box");
    expect(await read(board, "sameName", [subject])).toBe(false);
    const two = await ts([P]);
    if (two.status !== "PRESENT") throw new Error(`labelOf: ${two.status}`);
    expect(two.label.text).toBe("Renamed box");

    // negative control: under the bare address no label of the contract's is read
    const bare = await ts([keeper]);
    expect(bare.status === "PRESENT" ? bare.label.author : null).not.toBe(P);
    expect(bare.status).toBe("ABSENT_PROVEN");
    await expect(read(stranger, "nameOf", [subject])).rejects.toThrow();
  });
});
