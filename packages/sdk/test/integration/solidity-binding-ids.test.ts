// SPDX-License-Identifier: MIT
// Contracts issue 54: BindingIds ships in @efs/solidity, and a consumer calls both of its functions. tools/pack.mjs
// packs the package into this run's own directory; tools/solidity-consumers.mjs compiles
// packages/solidity/examples/BindingIdsCheck.sol against that tarball alone (solc 0.8.37, prague, no via-IR). Its
// deployed code then runs on the fixture chain as an eth_call state override (no transaction, no account), and both
// ids match every case of the contracts' binding vectors (protocol-inputs/contracts/test/vectors/bindings.json).
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Abi, type Address, createPublicClient, type Hex, http } from "viem";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";

const fixture = inject("fixture") as { rpcUrl: string };
const pub = createPublicClient({ transport: http(fixture.rpcUrl) });
const ROOT = join(import.meta.dirname, "../../../..");
const vectors = JSON.parse(
  readFileSync(join(ROOT, "protocol-inputs/contracts/test/vectors/bindings.json"), "utf8"),
) as {
  cases: {
    label: string;
    chainId: string;
    wrapperCodehash: Hex;
    registry: Address;
    typeId: Hex;
    custom: Address;
    customHash: Hex;
    customAbi: number;
    key: Address;
    authorizationId: Hex;
    bindingId: Hex;
  }[];
};
// Where the override puts the consumer's code for each call; nothing is deployed there.
const AT = "0x00000000000000000000000000000000b1d1d5c4" as Address;

let work: string;
let art: { abi: Abi; deployedBytecode: Hex };

beforeAll(() => {
  work = mkdtempSync(join(tmpdir(), "efs-binding-ids-"));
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
    "BindingIdsCheck",
    "--out",
    join(work, "artifacts.json"),
  ]);
  art = JSON.parse(readFileSync(join(work, "artifacts.json"), "utf8")).BindingIdsCheck;
}, 180_000);

afterAll(() => {
  if (work) rmSync(work, { recursive: true, force: true });
});

const call = (functionName: "authorizationId" | "bindingId", args: unknown[]) =>
  pub.readContract({
    address: AT,
    abi: art.abi,
    functionName,
    args,
    stateOverride: [{ address: AT, code: art.deployedBytecode }],
  }) as Promise<Hex>;

describe("BindingIds from the packed @efs/solidity", () => {
  it("has the nine vectors to check", () => {
    expect(vectors.cases).toHaveLength(9);
  });

  it.each(vectors.cases.map((c) => [c.label, c] as const))("%s", async (_, c) => {
    const auth = await call("authorizationId", [
      c.wrapperCodehash,
      BigInt(c.chainId),
      c.registry,
      c.typeId,
      c.custom,
      c.customHash,
      BigInt(c.customAbi),
      c.key,
    ]);
    const stored = await call("bindingId", [
      c.wrapperCodehash,
      c.registry,
      c.typeId,
      c.custom,
      c.customHash,
      BigInt(c.customAbi),
      c.key,
    ]);
    expect(auth).toBe(c.authorizationId);
    expect(stored).toBe(c.bindingId);
    expect(stored).not.toBe(auth);
  });
});
