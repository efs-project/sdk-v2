// SPDX-License-Identifier: MIT
// A chain whose base fee never moves (Humanode: 715,000 gwei a gas, whatever the load; measured on Testnet 5,
// 2026-12-01) is stated in the deployment document as chain.baseFee.fixed, in wei (form agreed with the contracts dev,
// 2026-12-04; the parsed facts carry it as chain.fixedBaseFee). A local account then signs with that
// fee plus the tip, not twice the base fee: the wallet must hold gas × maxFee to be admitted, and on such a chain the
// doubled half is never charged, so it would only make a funded account look unfunded (at 30M gas, 21,450 HMND more).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { feesOf } from "../src/actions/send.ts";
import { validateDeploymentManifest } from "../src/deployment/manifest.ts";

const fixture = JSON.parse(
  readFileSync(join(import.meta.dirname, "../fixtures/rpc/deployment.json"), "utf8"),
) as { chain: Record<string, unknown> };
const withChain = (extra: Record<string, unknown>) =>
  validateDeploymentManifest({ ...fixture, chain: { ...fixture.chain, ...extra } });
const HUMANODE = 715_000_000_000_000n; // 715,000 gwei

describe("chain.baseFee.fixed in the deployment document", () => {
  it("absent: the chain's base fee moves (EIP-1559), and the parsed facts carry no fixed fee", () => {
    const r = validateDeploymentManifest(fixture);
    expect(r.ok).toBe(true);
    expect(r.ok && r.deployment.chain?.fixedBaseFee).toBeUndefined();
  });

  it("a decimal string of wei, or a safe integer, is the fixed fee", () => {
    for (const v of ["715000000000000", 715_000_000_000_000]) {
      const r = withChain({ baseFee: { fixed: v } });
      expect(r.ok, String(v)).toBe(true);
      expect(r.ok && r.deployment.chain?.fixedBaseFee).toBe(HUMANODE);
    }
    // Wider than a JSON number can hold exactly: only the string form.
    const big = withChain({ baseFee: { fixed: "123456789012345678901234567890" } });
    expect(big.ok && big.deployment.chain?.fixedBaseFee).toBe(123456789012345678901234567890n);
  });

  it("anything else is a problem, never a silent EIP-1559 chain", () => {
    for (const v of [0, -1, 1.5, "0", "0715", "1e15", "0x28a4", " 715", "", null, true, 2 ** 60]) {
      const r = withChain({ baseFee: { fixed: v } });
      expect(r.ok, JSON.stringify(v)).toBe(false);
      expect(!r.ok && r.problems.join("\n"), JSON.stringify(v)).toContain("chain.baseFee.fixed");
    }
    // A baseFee block that names no fixed fee is a problem too: the only form today is { fixed }.
    for (const b of [{}, "fixed", 715, null]) {
      const r = withChain({ baseFee: b });
      expect(r.ok, JSON.stringify(b)).toBe(false);
      expect(!r.ok && r.problems.join("\n"), JSON.stringify(b)).toContain("chain.baseFee");
    }
  });
});

describe("a Humanode document", () => {
  it("Testnet 5 (chain 14853, Shanghai, fixed fee, no EIP-7825 cap) is accepted as written", () => {
    // The contracts dev's network deployer writes this chain block (2026-12-04): the block 60M, and the cap the
    // deployer's --tx-gas-cap. 30M is a GUESS, its default where no EIP-7825 cap exists: a Frontier chain may allow
    // one extrinsic only part of the block, and the contracts dev's read-only Testnet 5 probe is measuring the real
    // ceiling. The SDK enforces whatever the document states, so the measured figure belongs in the document.
    const r = validateDeploymentManifest({
      ...fixture,
      chainId: 14853,
      chain: {
        hardfork: "shanghai",
        feeSchedule: "shanghai",
        txGasCap: 30_000_000,
        blockGasLimit: 60_000_000,
        baseFee: { fixed: "715000000000000" },
      },
    });
    expect(r.ok).toBe(true);
    expect(r.ok && r.deployment.chainId).toBe(14853);
    expect(r.ok && r.deployment.chain).toEqual({
      hardfork: "shanghai",
      feeSchedule: "shanghai",
      txGasCap: 30_000_000n,
      blockGasLimit: 60_000_000n,
      fixedBaseFee: HUMANODE,
    });
  });
});

describe("feesOf: the fees a local account signs with", () => {
  it("a moving base fee: twice the latest plus the tip, room for it to rise", () => {
    expect(feesOf({ baseFee: 10n, priority: 3n })).toEqual({
      maxFeePerGas: 23n,
      maxPriorityFeePerGas: 3n,
    });
  });

  it("a fixed base fee: that fee plus the tip, never doubled", () => {
    expect(feesOf({ baseFee: HUMANODE, priority: 0n, fixedBaseFee: HUMANODE })).toEqual({
      maxFeePerGas: HUMANODE,
      maxPriorityFeePerGas: 0n,
    });
    expect(feesOf({ baseFee: HUMANODE, priority: 7n, fixedBaseFee: HUMANODE })).toEqual({
      maxFeePerGas: HUMANODE + 7n,
      maxPriorityFeePerGas: 7n,
    });
  });

  it("a block whose base fee is not the stated one: the higher of the two, so the send is never under-priced", () => {
    // A node that reports no base fee (0) still signs at the stated fee; a block above it is followed, undoubled.
    expect(feesOf({ baseFee: 0n, priority: 0n, fixedBaseFee: HUMANODE }).maxFeePerGas).toBe(
      HUMANODE,
    );
    expect(
      feesOf({ baseFee: HUMANODE + 1n, priority: 0n, fixedBaseFee: HUMANODE }).maxFeePerGas,
    ).toBe(HUMANODE + 1n);
  });
});
