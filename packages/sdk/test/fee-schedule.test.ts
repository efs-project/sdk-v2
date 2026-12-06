// SPDX-License-Identifier: MIT
// The fee-schedule check's classification (src/actions/schedule.ts): a fresh slot's measured price belongs to a known
// schedule only inside its band, the bands never overlap, and anything outside every band is no schedule, never a
// guess. The probe's bytes are its opcodes. The check against a chain is tested on the fixture
// (test/integration/fee-schedule.test.ts).
//
// Measured on Sepolia, 2026-11-26 (Glamsterdam live; block 12,216,821): this exact probe, as a read-only deployless
// eth_call with gas 2,000,000 against the keyless publicnode endpoint, read 110,028 on both backends serving it
// (Geth 1.17.9 and reth 2.11.0): a fresh slot's 110,020 plus the probe's 8, so a deployless creation context prices
// the slot exactly as the contracts' state-override probe did. On the fixture (prague) it reads 22,108.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  checkFeeSchedule,
  classifySchedule,
  matchingSchedules,
  SCHEDULE_PROBE,
  scheduleBands,
} from "../src/actions/schedule.ts";
import { FRESH_SLOT_GAS } from "../src/generated/gas.ts";

describe("classifying a measured fresh-slot price", () => {
  it("prague's 22,100 and amsterdam's 110,020 (each plus the probe's 8) are their schedules", () => {
    // shanghai (the shanghai edition) prices a slot as prague does: a 22,108 reading is both, and the document decides
    expect(FRESH_SLOT_GAS).toEqual({ prague: 22_100, amsterdam: 110_020, shanghai: 22_100 });
    expect(classifySchedule(22_108n)).toBeNull();
    expect(matchingSchedules(22_108n)).toEqual(["prague", "shanghai"]);
    expect(classifySchedule(110_028n)).toBe("amsterdam");
    // This probe's own reading on Sepolia (both backends, see the header), and the contracts dev's loop (110,068).
    expect(classifySchedule(110_028n)).toBe("amsterdam");
    expect(classifySchedule(110_068n)).toBe("amsterdam");
  });

  it("outside every band is no schedule (UNKNOWN), never the nearest", () => {
    for (const m of [0n, 2_108n, 12_108n, 60_000n, 200_000n])
      expect(classifySchedule(m)).toBeNull();
  });

  it("a reading in two bands matches both; the document names which (Humanode: Shanghai and Prague price a slot alike)", () => {
    const bands = [
      { schedule: "prague", low: 21_000n, high: 23_000n },
      { schedule: "shanghai", low: 21_000n, high: 23_000n },
      { schedule: "amsterdam", low: 104_000n, high: 116_000n },
    ];
    // 22,108: Humanode Testnet 5, and a local `anvil --hardfork shanghai --chain-id 14853 --base-fee 715000000000000`
    // (anvil 1.8.3, 2026-12-04), where MCOPY is NotActivated.
    expect(matchingSchedules(22_108n, bands)).toEqual(["prague", "shanghai"]);
    expect(matchingSchedules(110_028n, bands)).toEqual(["amsterdam"]);
    expect(matchingSchedules(60_000n, bands)).toEqual([]);
  });

  it("the check passes when the document's schedule is among the chain's matching bands", async () => {
    const d = JSON.parse(
      readFileSync(join(import.meta.dirname, "../fixtures/rpc/deployment.json"), "utf8"),
    ) as unknown;
    const deployment = (await import("../src/deployment/manifest.ts")).validateDeploymentManifest(
      d,
    );
    if (!deployment.ok) throw new Error("fixture document");
    const at = Date.now();
    const pool = {} as never; // never asked: the cache holds a fresh measurement
    const both = {
      last: { at, measured: 22_108n, schedule: null, schedules: ["prague", "shanghai"] },
    };
    expect(await checkFeeSchedule(pool, deployment.deployment, both, {}, () => at)).toEqual({
      ok: true,
    });
    const other = {
      last: { at, measured: 110_028n, schedule: "amsterdam", schedules: ["amsterdam"] },
    };
    const r = await checkFeeSchedule(pool, deployment.deployment, other, {}, () => at);
    expect(r).toMatchObject({
      ok: false,
      reason: {
        code: "UNSUPPORTED_PROFILE",
        feeSchedule: { document: "prague", chain: "amsterdam", schedules: ["amsterdam"] },
      },
    });
    // a price no schedule this SDK knows: chain null, and the list empty (never absent)
    const none = { last: { at, measured: 60_008n, schedule: null, schedules: [] } };
    expect(await checkFeeSchedule(pool, deployment.deployment, none, {}, () => at)).toMatchObject({
      ok: false,
      reason: { feeSchedule: { document: "prague", chain: null, schedules: [] } },
    });
  });

  it("two schedules' bands overlap only when they price a fresh slot the same", () => {
    // Shanghai (Humanode) prices a slot as Prague does, so their bands coincide and a reading matches both: the
    // document's name decides. Schedules that price differently must never share a reading.
    const b = scheduleBands();
    const price = FRESH_SLOT_GAS as Record<string, number>;
    for (const x of b)
      for (const y of b)
        if (x !== y && x.low <= y.high && y.low <= x.high)
          expect(price[x.schedule], `${x.schedule} overlaps ${y.schedule}`).toBe(price[y.schedule]);
  });

  it("the probe is GAS, a fresh SSTORE, GAS, the difference returned as one word", () => {
    expect(SCHEDULE_PROBE).toBe("0x5a60016000555a900360005260206000f3");
  });
});
