// SPDX-License-Identifier: MIT
// Results carry PrincipalIds (dogfood G4): keyPrincipal / efs.lens.principalOf turn an address into one, and addressOf
// turns a key principal back into its address; a contract principal (a hash) has none.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { addressOf, createEfs, keyPrincipal, type PrincipalId } from "../src/index.ts";
import { contractPrincipal } from "../src/protocol/keys.ts";

const deployment = JSON.parse(
  readFileSync(join(import.meta.dirname, "../fixtures/rpc/deployment.json"), "utf8"),
) as unknown;
const efs = createEfs({ rpcs: ["http://127.0.0.1:9/"], deployment });
const checksummed = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266" as const;
const lower = checksummed.toLowerCase();

describe("addressOf and keyPrincipal", () => {
  it("round-trip: an address becomes its key principal and back (lowercase)", () => {
    const p = keyPrincipal(checksummed);
    expect(p).toBe(`0x${"0".repeat(24)}${lower.slice(2)}`);
    expect(addressOf(p)).toBe(lower);
    expect(keyPrincipal(addressOf(p) as `0x${string}`)).toBe(p);
    expect(addressOf(efs.lens.principalOf(checksummed))).toBe(lower);
    expect(addressOf(p.toUpperCase().replace("0X", "0x") as PrincipalId)).toBe(lower);
  });

  it("null for a principal that is not a key principal: a contract principal, the zero word", () => {
    const contract = contractPrincipal(efs.deployment.realmOrigin, checksummed);
    expect(addressOf(contract)).toBeNull();
    expect(addressOf(`0x${"0".repeat(64)}` as PrincipalId)).toBeNull();
  });

  it("MISUSE for a principal that is not a 32-byte word, and for an address that is not 20 bytes", () => {
    expect(() => addressOf(lower as PrincipalId)).toThrow(/a principal is a 32-byte word/);
    expect(() => addressOf(undefined as never)).toThrow(/a principal is a 32-byte word/);
    expect(() => keyPrincipal("0x1234")).toThrow(/an account is a 20-byte address/);
    expect(() => efs.lens.principalOf(`0x${"0".repeat(24)}${lower.slice(2)}`)).toThrow(
      /an account is a 20-byte address/,
    );
  });
});
