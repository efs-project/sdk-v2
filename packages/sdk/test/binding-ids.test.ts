// SPDX-License-Identifier: MIT
// The two ids of a CUSTOM (grade 2) Type's binding (contracts issues 37 and 54, src/lib/BindingIds.sol), held to the
// release's test/vectors/bindings.json, and the registry's four-value binding() as the vendored ABIs declare it. No SDK
// code computes either id or calls binding() today; this pins what a future caller must get right:
//   - the authorization id (what a creator signs; it names the chain and the registry) and the stored binding id (no
//     chain; what binding() returns) are never interchangeable, and bindingDigest takes the AUTHORIZATION id;
//   - the chain a binding's signature named is the row's authorizedChainId, never the chain being read;
//   - binding() keeps its selector but returns one more word than before, so an older deployment's three-value
//     registry ABI and this one cannot stand in for each other.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type Abi,
  type AbiFunction,
  concat,
  decodeFunctionResult,
  encodeAbiParameters,
  getAddress,
  keccak256,
  stringToHex,
  toFunctionSelector,
} from "viem";
import { describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "../../..");
const vendored = (p: string) =>
  JSON.parse(readFileSync(join(root, "protocol-inputs/contracts", p), "utf8"));
type Hex = `0x${string}`;
interface Case {
  label: string;
  chainId: string;
  wrapperCodehash: Hex;
  registry: Hex;
  typeId: Hex;
  custom: Hex;
  customHash: Hex;
  customAbi: number;
  key: Hex;
  authorizationId: Hex;
  digest: Hex;
  bindingId: Hex;
}
const v = vendored("test/vectors/bindings.json") as {
  schema: string;
  domains: {
    authorization: { preimage: string; id: Hex };
    bindingId: { preimage: string; id: Hex };
    bindingTypehash: { preimage: string; id: Hex };
    declarationDomainSeparator: Hex;
  };
  cases: Case[];
};

const W = { type: "bytes32" } as const;
const A = { type: "address" } as const;
const U = { type: "uint256" } as const;
const authorizationId = (c: Case) =>
  keccak256(
    encodeAbiParameters(
      [W, W, U, A, W, A, W, U, A],
      [
        v.domains.authorization.id,
        c.wrapperCodehash,
        BigInt(c.chainId),
        c.registry,
        c.typeId,
        c.custom,
        c.customHash,
        BigInt(c.customAbi),
        c.key,
      ],
    ),
  );
const storedBindingId = (c: Case) =>
  keccak256(
    encodeAbiParameters(
      [W, W, A, W, A, W, U, A],
      [
        v.domains.bindingId.id,
        c.wrapperCodehash,
        c.registry,
        c.typeId,
        c.custom,
        c.customHash,
        BigInt(c.customAbi),
        c.key,
      ],
    ),
  );
const signedDigest = (authorization: Hex) =>
  keccak256(
    concat([
      "0x1901",
      v.domains.declarationDomainSeparator,
      keccak256(encodeAbiParameters([W, W], [v.domains.bindingTypehash.id, authorization])),
    ]),
  );

describe("bindings.json: the authorization id and the stored binding id", () => {
  it("is the schema this test reads", () => {
    expect(v.schema).toBe("efs/vectors/bindings/1");
    expect(v.cases.length).toBeGreaterThan(0);
  });

  it("derives each domain from its preimage", () => {
    for (const d of [v.domains.authorization, v.domains.bindingId, v.domains.bindingTypehash])
      expect(keccak256(stringToHex(d.preimage))).toBe(d.id);
    expect(v.domains.authorization.id).not.toBe(v.domains.bindingId.id);
  });

  for (const c of v.cases)
    it(`recomputes both ids and the signed digest: ${c.label}`, () => {
      expect(authorizationId(c)).toBe(c.authorizationId);
      expect(storedBindingId(c)).toBe(c.bindingId);
      expect(signedDigest(c.authorizationId)).toBe(c.digest);
      // never interchangeable: the stored id is not what is signed, and signing it gives another digest
      expect(c.bindingId).not.toBe(c.authorizationId);
      expect(signedDigest(c.bindingId)).not.toBe(c.digest);
    });

  it("stores one binding id across chain ids, and signs a different message on each", () => {
    const base = v.cases[0] as Case;
    const same = v.cases.filter(
      (c) =>
        c.wrapperCodehash === base.wrapperCodehash &&
        c.registry === base.registry &&
        c.typeId === base.typeId &&
        c.custom === base.custom &&
        c.customHash === base.customHash &&
        c.customAbi === base.customAbi &&
        c.key === base.key,
    );
    expect(new Set(same.map((c) => c.chainId)).size).toBeGreaterThan(1);
    expect(new Set(same.map((c) => c.bindingId)).size).toBe(1);
    expect(new Set(same.map((c) => c.authorizationId)).size).toBe(same.length);
  });
});

const fn = (abi: Abi, name: string) =>
  abi.find((e): e is AbiFunction => e.type === "function" && e.name === name) as AbiFunction;

describe("the registry's binding() in the vendored ABIs", () => {
  const abis: [string, Abi][] = [
    ["artifacts/prague/TypeRegistry.json", vendored("artifacts/prague/TypeRegistry.json").abi],
    ["artifacts/shanghai/TypeRegistry.json", vendored("artifacts/shanghai/TypeRegistry.json").abi],
    [
      "test/snapshots/abi/ITypeRegistry.json",
      vendored("test/snapshots/abi/ITypeRegistry.json").abi,
    ],
  ];
  for (const [path, abi] of abis)
    it(`${path}: four values under selector 0x3a49d747; bindingDigest takes the authorization id`, () => {
      const binding = fn(abi, "binding");
      expect(toFunctionSelector(binding)).toBe("0x3a49d747");
      expect(binding.outputs.map((o) => [o.name, o.type])).toEqual([
        ["custom", "address"],
        ["customAbi", "uint8"],
        ["bindingId", "bytes32"],
        ["authorizedChainId", "uint64"],
      ]);
      expect(fn(abi, "bindingDigest").inputs.map((i) => i.name)).toEqual(["authorizationId"]);
    });

  it("cannot decode an older registry's three-word answer with this ABI", () => {
    const abi = vendored("test/snapshots/abi/ITypeRegistry.json").abi as Abi;
    const c = v.cases[0] as Case;
    const threeWords = encodeAbiParameters(
      [A, { type: "uint8" }, W],
      [c.custom, c.customAbi, c.bindingId],
    );
    expect(() =>
      decodeFunctionResult({ abi, functionName: "binding", data: threeWords }),
    ).toThrow();
    const fourWords = encodeAbiParameters(
      [A, { type: "uint8" }, W, { type: "uint64" }],
      [c.custom, c.customAbi, c.bindingId, BigInt(c.chainId)],
    );
    expect(decodeFunctionResult({ abi, functionName: "binding", data: fourWords })).toEqual([
      getAddress(c.custom),
      c.customAbi,
      c.bindingId,
      BigInt(c.chainId),
    ]);
  });
});
