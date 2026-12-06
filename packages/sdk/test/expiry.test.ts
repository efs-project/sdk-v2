// SPDX-License-Identifier: MIT
// A send that is certain to expire is never signed (client dev / PM 2026-12-06): a plan's deadline is its basis block's
// timestamp + its window, the ledger refuses a block stamped after it (E_EXPIRED), and a block can't be stamped before
// real time. So once this device's clock is at the deadline, the send would pay a fee for nothing. Which case it is
// comes from the head: no block since before the deadline is a stalled chain (wait for it); a newer one means the plan
// is just old (plan again).
import { describe, expect, it } from "vitest";
import { expiryCheck } from "../src/actions/send.ts";

const DEADLINE = 1_800_000_900n;

describe("expiryCheck", () => {
  it("passes while the device's clock is before the deadline, whatever the head's age", () => {
    expect(expiryCheck(DEADLINE - 1n, DEADLINE, { number: 10n, timestamp: DEADLINE - 900n })).toBe(
      null,
    );
    expect(expiryCheck(DEADLINE - 1n, DEADLINE, null)).toBe(null); // the head isn't even read
  });

  it("at or past the deadline with no block since: CHAIN_STALLED, how long since the last block", () => {
    const head = { number: 41n, timestamp: DEADLINE - 900n }; // the plan's own basis
    const now = DEADLINE + 2340n; // 54 minutes after the head
    expect(expiryCheck(now, DEADLINE, head)).toMatchObject({
      code: "CHAIN_STALLED",
      retry: "transient",
      stall: { headBlock: 41n, headTimestamp: DEADLINE - 900n, secondsSinceHead: 3240 },
    });
    expect(expiryCheck(DEADLINE, DEADLINE, { ...head, timestamp: DEADLINE })?.code).toBe(
      "CHAIN_STALLED",
    );
  });

  it("at or past the deadline while the chain moved on: the plan is old, plan again (BASIS_STALE)", () => {
    const r = expiryCheck(DEADLINE + 30n, DEADLINE, { number: 90n, timestamp: DEADLINE + 12n });
    expect(r).toMatchObject({ code: "BASIS_STALE", retry: "after-replan" });
    expect(r?.stall).toBeUndefined();
  });

  it("at or past the deadline with the head unreadable: still refused (BASIS_STALE), never sent on a guess", () => {
    expect(expiryCheck(DEADLINE + 30n, DEADLINE, null)).toMatchObject({
      code: "BASIS_STALE",
      retry: "after-replan",
    });
  });
});
