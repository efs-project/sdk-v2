// SPDX-License-Identifier: MIT
// The shanghai edition (PM 2026-12-06, James's edition ruling, planning c26c633): Humanode Testnet 5 runs the
// contracts' Shanghai build, whose ABIs, errors and constants are the main build's and whose gas is its own. The SDK
// carries that gas as data, a fee schedule named shanghai vendored from the edition's commit (protocol-inputs/editions/,
// tools/inputs.mjs sync-edition), so a Testnet 5 document plans instead of answering UNSUPPORTED_PROFILE, and nothing
// in the planners branches on the chain.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { gasLimitOf, limitMayExceedCap } from "../src/actions/gaslimit.ts";
import { matchingSchedules } from "../src/actions/schedule.ts";
import { feeScheduleOf, gasPlanFor } from "../src/actions/split.ts";
import { type DeploymentInfo, validateDeploymentManifest } from "../src/deployment/manifest.ts";
import { FRESH_SLOT_GAS, GAS_READS, GAS_SCHEDULES } from "../src/generated/gas.ts";
import { PROTOCOL_INPUTS } from "../src/generated/inputs.ts";

const root = join(import.meta.dirname, "../../..");
const fixture = JSON.parse(
  readFileSync(join(import.meta.dirname, "../fixtures/rpc/deployment.json"), "utf8"),
);
const lock = JSON.parse(readFileSync(join(root, "protocol-inputs/lock.json"), "utf8"));

/** A Testnet 5 document's chain block, as the contracts dev's network deployer writes it (--fee-schedule shanghai). */
function testnet5(): DeploymentInfo {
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
  if (!r.ok) throw new Error(JSON.stringify(r));
  return r.deployment;
}

describe("the shanghai edition", () => {
  it("is vendored from the commit lock.json records, beside the main snapshot, never in place of it", () => {
    expect(PROTOCOL_INPUTS.contractsCommit).toBe(lock.contracts.commit);
    expect(PROTOCOL_INPUTS.editions?.shanghai).toBe(lock.editions.shanghai.commit);
    expect(Object.keys(GAS_SCHEDULES).sort()).toEqual(["amsterdam", "prague", "shanghai"]);
    expect(GAS_SCHEDULES.shanghai.hardforks).toEqual(["shanghai"]);
    // Shanghai has no state gas and no EIP-7825 cap: one all-gas constants table, like prague.
    expect("executionGas" in GAS_SCHEDULES.shanghai).toBe(false);
    expect(FRESH_SLOT_GAS.shanghai).toBe(22_100);
    expect(GAS_READS.recommended.shanghai).toBeDefined();
  });

  it("a Testnet 5 document plans with the shanghai model (it answered UNSUPPORTED_PROFILE before)", () => {
    const d = testnet5();
    expect(feeScheduleOf(d)?.name).toBe("shanghai");
    const plan = gasPlanFor(d);
    if (!plan.ok) throw new Error(plan.reason.detail);
    expect(plan.model.schedule).toBe("shanghai");
    expect(plan.txGasCap).toBe(30_000_000n);
    expect(plan.blockGasLimit).toBe(60_000_000n);
    // the edition's own figures (its lock sits in storage, not transient storage), never prague's
    expect(plan.model.bindHeadFresh).toBe(GAS_SCHEDULES.shanghai.constants.bindHeadFresh);
    expect(plan.model.bindHeadFresh).not.toBe(GAS_SCHEDULES.prague.constants.bindHeadFresh);
  });

  it("the limit is the estimate × 1.25 clamped at the document's cap, and never shows over it", () => {
    const d = testnet5();
    expect(limitMayExceedCap(d, { plannedGas: { execution: 18_500_000, total: 18_500_000 } })).toBe(
      false,
    );
    expect(limitMayExceedCap(d, {})).toBe(false);
    const g = gasLimitOf({
      reservoir: false,
      cap: 30_000_000n,
      estimate: 18_500_000n,
      model: { execution: 18_500_000, total: 18_500_000 },
      blockGasLimit: 60_000_000n,
    });
    expect(g.ok && g.gas).toBe(23_125_000n);
  });

  it("a Shanghai chain's fresh-slot reading (22,108 on Humanode and anvil) matches the document's schedule", () => {
    // prague and shanghai price a fresh slot alike; the document says which (schedule.ts matchingSchedules)
    expect(matchingSchedules(22_108n).sort()).toEqual(["prague", "shanghai"]);
  });
});
