// SPDX-License-Identifier: MIT
// The build-targets release (contracts e51cfe9, items 90 to 100; James 2026-12-08, one build from main): one release
// builds for two targets (prague, shanghai), and the gas model prices three (target, schedule) pairs, keyed
// "<target>/<schedule>". A deployment document (efs-deployment/2) names its chain's target and pair; the SDK plans
// with that pair's figures and refuses, never guesses, a pair it does not carry or one that disagrees with the
// document's target and schedule. A document written before /2 names a schedule only; it maps to its pair while
// exactly one pair prices that schedule.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { gasLimitOf, limitMayExceedCap } from "../src/actions/gaslimit.ts";
import { matchingSchedules } from "../src/actions/schedule.ts";
import { feeScheduleOf, gasPlanFor, TX_GAS_CAP } from "../src/actions/split.ts";
import { type DeploymentInfo, validateDeploymentManifest } from "../src/deployment/manifest.ts";
import { FRESH_SLOT_GAS, GAS_READS, GAS_SCHEDULES } from "../src/generated/gas.ts";
import { PROTOCOL_INPUTS } from "../src/generated/inputs.ts";
import { bounds } from "../src/tags/read.ts";

const root = join(import.meta.dirname, "../../..");
const vendored = (p: string) =>
  JSON.parse(readFileSync(join(root, "protocol-inputs/contracts", p), "utf8"));
const lock = JSON.parse(readFileSync(join(root, "protocol-inputs/lock.json"), "utf8"));
/** The release's own sample deployment of each target (release/<t>/efs-deployment.json, efs-deployment/2). */
const sample = (t: "prague" | "shanghai") => vendored(`release/${t}/efs-deployment.json`);

function doc(over: Record<string, unknown>, base = sample("prague")) {
  return validateDeploymentManifest({ ...base, ...over });
}
function ok(over: Record<string, unknown>, base = sample("prague")): DeploymentInfo {
  const r = doc(over, base);
  if (!r.ok) throw new Error(JSON.stringify(r));
  return r.deployment;
}
/** A Testnet 5 document's chain block, as the contracts network deployer writes it for chains/humanode-testnet5.json. */
const testnet5 = () =>
  ok(
    {
      chainId: 14853,
      chain: {
        target: "shanghai",
        hardfork: "shanghai",
        feeSchedule: "shanghai",
        pair: "shanghai/shanghai",
        txGasCap: 30_000_000,
        blockGasLimit: 60_000_000,
        baseFee: { fixed: "715000000000000" },
      },
    },
    sample("shanghai"),
  );

describe("the vendored release", () => {
  it("is one release over every target, from the commit lock.json records, with no editions", () => {
    expect(PROTOCOL_INPUTS.contractsCommit).toBe(lock.contracts.commit);
    expect("editions" in PROTOCOL_INPUTS).toBe(false);
    expect(lock.editions).toBeUndefined();
    expect(vendored("release/release.json").schema).toBe("efs-contracts-release/2");
    expect(Object.keys(GAS_SCHEDULES).sort()).toEqual([
      "prague/amsterdam",
      "prague/prague",
      "shanghai/shanghai",
    ]);
  });

  it("keys every per-pair figure by its own target and schedule", () => {
    for (const [pair, p] of Object.entries(GAS_SCHEDULES)) {
      expect(pair).toBe(`${p.target}/${p.schedule}`);
      expect(GAS_READS.recommended[pair as keyof typeof GAS_READS.recommended]).toBeDefined();
      expect(FRESH_SLOT_GAS[p.schedule as keyof typeof FRESH_SLOT_GAS]).toBeGreaterThan(0);
    }
    // EIP-7825's cap on the prague and amsterdam schedules; on shanghai the chain's own limit, a parameter.
    expect(GAS_SCHEDULES["prague/prague"].txGasCap).toBe(16_777_216);
    expect(GAS_SCHEDULES["prague/amsterdam"].txGasCap).toBe(16_777_216);
    expect(GAS_SCHEDULES["shanghai/shanghai"].txGasCap).toBeNull();
    expect(TX_GAS_CAP).toBe(16_777_216n);
    // shanghai has no state gas: one all-gas table, like prague
    expect("executionGas" in GAS_SCHEDULES["shanghai/shanghai"]).toBe(false);
    expect("executionGas" in GAS_SCHEDULES["prague/amsterdam"]).toBe(true);
  });
});

describe("efs-deployment/2", () => {
  it("reads the chain's target and pair from the release's own samples", () => {
    for (const t of ["prague", "shanghai"] as const) {
      const d = ok({}, sample(t));
      expect(d.chain?.target).toBe(t);
      expect(d.chain?.pair).toBe(sample(t).chain.pair);
    }
  });

  it("refuses a /2 chain block without a target, or with a pair that is not its target and schedule", () => {
    const c = sample("prague").chain;
    const { target: _t, ...noTarget } = c;
    expect(doc({ chain: noTarget }).ok).toBe(false);
    expect(doc({ chain: { ...c, pair: "shanghai/shanghai" } }).ok).toBe(false);
    expect(doc({ chain: { ...c, pair: 7 } }).ok).toBe(false);
    // an unmeasured pair is recorded as null (with chain.pairNote): the document is valid, planning is refused
    expect(doc({ chain: { ...c, pair: null, pairNote: "not measured" } }).ok).toBe(true);
  });

  it("still reads an efs-deployment/1 document (no target, no pair)", () => {
    const { target: _t, pair: _p, ...v1chain } = sample("prague").chain;
    const d = ok({ schema: "efs-deployment/1", chain: v1chain });
    expect(d.chain?.target).toBeNull();
    expect(d.chain?.pair).toBeNull();
  });
});

describe("planning by pair", () => {
  it("a Testnet 5 document plans with shanghai/shanghai's figures and the document's cap", () => {
    const d = testnet5();
    expect(feeScheduleOf(d)?.pair).toBe("shanghai/shanghai");
    const plan = gasPlanFor(d);
    if (!plan.ok) throw new Error(plan.reason.detail);
    expect(plan.model.schedule).toBe("shanghai");
    expect(plan.model.pair).toBe("shanghai/shanghai");
    expect(plan.txGasCap).toBe(30_000_000n);
    expect(plan.blockGasLimit).toBe(60_000_000n);
    expect(plan.model.bindHeadFresh).toBe(
      GAS_SCHEDULES["shanghai/shanghai"].constants.bindHeadFresh,
    );
    expect(plan.model.bindHeadFresh).not.toBe(
      GAS_SCHEDULES["prague/prague"].constants.bindHeadFresh,
    );
  });

  it("a Sepolia document takes prague/amsterdam (execution gas, and all gas as `total`)", () => {
    const d = ok({
      chainId: 11155111,
      chain: {
        ...sample("prague").chain,
        hardfork: "amsterdam",
        feeSchedule: "amsterdam",
        pair: "prague/amsterdam",
      },
    });
    const f = feeScheduleOf(d);
    expect(f?.pair).toBe("prague/amsterdam");
    expect(f?.schedule.executionGas).toBeDefined();
    // the prague sample's kernel floor is the prague/prague pair's: planned on amsterdam it is refused, never mixed
    const plan = gasPlanFor(d);
    expect(plan.ok).toBe(false);
    if (!plan.ok) expect(plan.reason.detail).toContain("kernel floor");
  });

  it("refuses an unmeasured pair (null) instead of borrowing another target's figures", () => {
    const d = ok(
      {
        chain: {
          ...sample("shanghai").chain,
          feeSchedule: "prague",
          hardfork: "osaka",
          pair: null,
          pairNote: "shanghai bytes on the prague schedule: not measured",
        },
      },
      sample("shanghai"),
    );
    const plan = gasPlanFor(d);
    expect(plan.ok).toBe(false);
    if (!plan.ok) expect(plan.reason.code).toBe("UNSUPPORTED_PROFILE");
    expect(feeScheduleOf(d)).toBeUndefined();
  });

  it("refuses a pair this SDK was not generated with", () => {
    const d = ok(
      {
        chain: {
          ...sample("shanghai").chain,
          feeSchedule: "amsterdam",
          pair: "shanghai/amsterdam",
        },
      },
      sample("shanghai"),
    );
    const plan = gasPlanFor(d);
    expect(plan.ok).toBe(false);
    if (!plan.ok) expect(plan.reason.detail).toContain("shanghai/amsterdam");
  });

  it("maps an efs-deployment/1 document's schedule to the one pair that prices it", () => {
    const { target: _t, pair: _p, ...v1chain } = sample("prague").chain;
    const d = ok({
      schema: "efs-deployment/1",
      chain: { ...v1chain, hardfork: "shanghai", feeSchedule: "shanghai", txGasCap: 30_000_000 },
    });
    expect(feeScheduleOf(d)?.pair).toBe("shanghai/shanghai");
    const { feeSchedule: _f, ...byFork } = v1chain;
    const amsterdam = ok({
      schema: "efs-deployment/1",
      chain: { ...byFork, hardfork: "amsterdam" },
    });
    expect(feeScheduleOf(amsterdam)?.pair).toBe("prague/amsterdam");
  });

  it("an efs-deployment/1 document on the shanghai schedule is read, never planned for: redeploy from this release", () => {
    // PM 2026-12-09: a /1 document predates build targets; on shanghai its bytes came from the retired edition, not the
    // shanghai target this SDK's figures were measured on (the edition's `fixed` was 333,844, the target's is 286,875).
    // No live network has one (Testnet 5 will be /2 from e51cfe9). Reading needs no gas model and stays.
    const { target: _t, pair: _p, ...v1chain } = sample("prague").chain;
    const d = ok({
      schema: "efs-deployment/1",
      chain: { ...v1chain, hardfork: "shanghai", feeSchedule: "shanghai", txGasCap: 30_000_000 },
    });
    expect(feeScheduleOf(d)?.pair).toBe("shanghai/shanghai"); // reads keep their bounds
    const plan = gasPlanFor(d);
    expect(plan).toMatchObject({
      ok: false,
      reason: { code: "UNSUPPORTED_PROFILE", retry: "never" },
    });
    if (!plan.ok) {
      expect(plan.reason.detail).toMatch(/efs-deployment\/1/);
      expect(plan.reason.detail).toMatch(/redeploy from the current release/);
    }
    // the same chain as efs-deployment/2 on the shanghai target plans
    expect(gasPlanFor(testnet5()).ok).toBe(true);
    // /1 on prague keeps planning, and the target rule never touches a /1 amsterdam document
    expect(gasPlanFor(ok({ schema: "efs-deployment/1", chain: v1chain })).ok).toBe(true);
    const { feeSchedule: _f, ...byFork } = v1chain;
    const amsterdam = gasPlanFor(
      ok({ schema: "efs-deployment/1", chain: { ...byFork, hardfork: "amsterdam" } }),
    );
    // (this sample's kernel floor is prague's, so amsterdam refuses for the floor, as before: never for the target)
    expect(amsterdam).toMatchObject({
      ok: false,
      reason: { detail: expect.stringMatching(/kernel floor/) },
    });
  });

  it("read bounds: the pair's own, and with no pair the smallest of every pair's, field by field (PM 2026-12-09)", () => {
    const at = (deployment: DeploymentInfo) => bounds({ deployment } as never);
    expect(at(testnet5())).toEqual(GAS_READS.recommended["shanghai/shanghai"]);
    expect(at(ok({}))).toEqual(GAS_READS.recommended["prague/prague"]);
    // a Shanghai document whose pair is unmeasured never starts above shanghai's own bounds
    const unmeasured = ok(
      {
        chain: { ...testnet5().chain, txGasCap: 30_000_000, blockGasLimit: 60_000_000, pair: null },
      },
      sample("shanghai"),
    );
    expect(feeScheduleOf(unmeasured)).toBeUndefined();
    const all = Object.values(GAS_READS.recommended);
    const least = (f: (r: (typeof all)[number]) => number) => Math.min(...all.map(f));
    const want = {
      pageTimesLens: {
        mineExact: least((r) => r.pageTimesLens.mineExact),
        mineBelow: least((r) => r.pageTimesLens.mineBelow),
        everyoneExact: least((r) => r.pageTimesLens.everyoneExact),
        everyoneBelow: least((r) => r.pageTimesLens.everyoneBelow),
      },
      maxRows: least((r) => r.maxRows),
      limitEntries: least((r) => r.limitEntries),
    };
    expect(at(unmeasured)).toEqual(want);
    // today that is shanghai's row: no field above it
    expect(want).toEqual(GAS_READS.recommended["shanghai/shanghai"]);
  });

  it("the limit on shanghai is the estimate × 1.25 clamped at the document's cap, and never shows over it", () => {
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
    expect(matchingSchedules(22_108n).sort()).toEqual(["prague", "shanghai"]);
  });
});
