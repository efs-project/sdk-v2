// SPDX-License-Identifier: MIT
// A chain whose base fee does not move with load (Humanode: 715,000 gwei a gas, whatever the load; measured on
// Testnet 5, 2026-12-01) is stated in the deployment document as chain.baseFee.fixed, in wei (form agreed with the
// contracts dev, 2026-12-04; the parsed facts carry it as chain.fixedBaseFee). A local account then signs the block's
// base fee plus the tip, not twice it: the wallet must hold gas × maxFee to be admitted, and on such a chain the
// doubled half is never charged, so it would only make a funded account look unfunded (at 30M gas, 21,450 HMND more).
// The figure itself is never signed: it is a runtime constant an upgrade can move either way (Humanode's has been
// 10,000, then 4,300,000, then 715,000 gwei; contracts dev's probe, 2026-12-04), and the block's is exact.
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
    // deployer's --tx-gas-cap, 30M by default. The hard limit is 52,000,000 a transaction on both chains, from the
    // contracts dev's read-only probe (planning 4b0161a; Reviews/2026-12-01-humanode-deploy-assessment.md): a normal
    // extrinsic may use 1,299,886,362,000 ref_time (System.BlockWeights, read from both runtimes), at 25,000 ref_time
    // a gas less a 113,638,000 base. 30M leaves half the block to others. The node's simulation never refuses an
    // over-size plan (eth_estimateGas answers above the block limit, up to ~10% high), so the SDK enforces the cap.
    const r = validateDeploymentManifest({
      ...fixture,
      chainId: 14853,
      chain: {
        target: "shanghai",
        pair: "shanghai/shanghai",
        hardfork: "shanghai",
        feeSchedule: "shanghai",
        txGasCap: 30_000_000,
        blockGasLimit: 60_000_000,
        baseFee: { fixed: "715000000000000" },
      },
    });
    expect(r.ok).toBe(true);
    expect(r.ok && r.deployment.chainId).toBe(14853);
    // an efs-deployment/2 document (the recorded fixture's, contracts e51cfe9): the shanghai build target, priced on
    // its own schedule
    expect(r.ok && r.deployment.chain).toEqual({
      target: "shanghai",
      pair: "shanghai/shanghai",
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
    expect(feesOf({ baseFee: 10n, priority: 3n, fixed: false }).maxFeePerGas).toBe(23n);
  });

  it("a fixed base fee: the block's own fee plus the tip, never doubled", () => {
    expect(feesOf({ baseFee: HUMANODE, priority: 0n, fixed: true })).toEqual({
      maxFeePerGas: HUMANODE,
      maxPriorityFeePerGas: 0n,
    });
    expect(feesOf({ baseFee: HUMANODE, priority: 7n, fixed: true })).toEqual({
      maxFeePerGas: HUMANODE + 7n,
      maxPriorityFeePerGas: 7n,
    });
  });

  it("after an upgrade moves the fee, the block's figure is signed, up or down", () => {
    // 4,300,000 gwei before Humanode's 715,000; a figure the document still states never floors the fee.
    const OLD = 4_300_000_000_000_000n;
    expect(feesOf({ baseFee: OLD, priority: 0n, fixed: true }).maxFeePerGas).toBe(OLD);
    expect(feesOf({ baseFee: HUMANODE, priority: 0n, fixed: true }).maxFeePerGas).toBe(HUMANODE);
  });
});
