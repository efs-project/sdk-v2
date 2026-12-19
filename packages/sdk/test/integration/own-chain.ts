// SPDX-License-Identifier: MIT
// A fixture chain of one test file's own, for a file that moves a chain's clock (evm_increaseTime, a block timestamp
// set by hand). The shared fixture chain (setup.ts) is never warped: every integration file plans on it, and the
// planner refuses a basis block more than CLOCK_SKEW_SECONDS ahead of this device's clock (src/actions/plan.ts), so
// warps that add up across files broke unrelated files with NOT_STARTED. clock-guard.ts checks the rule before and
// after every file. The chain is the same deployment as the shared one (same accounts, same deterministic ledger), and
// its port comes from the fixture's own allocator, so no file names a port.
import { afterAll, beforeAll } from "vitest";
// @ts-expect-error tools/fixture.mjs is plain JS without declarations
import { down, up } from "../../../../tools/fixture.mjs";

export type Fixture = { rpcUrl: string; deployment: string };

/**
 * Start this file's chain in a beforeAll and stop it in an afterAll, both registered where this is called: call it
 * first, at the top of the file, so the chain is up before the file's own beforeAll hooks run (vitest runs a suite's
 * beforeAll hooks in the order they were registered). The returned object is filled in by that beforeAll: read its
 * fields inside hooks and tests, never at module load.
 */
export function ownChain(label: string, ttlSeconds = 1200): Fixture {
  const name = `sdk-it-${label}-${process.pid}`;
  const chain: Fixture = { rpcUrl: "", deployment: "" };
  beforeAll(() => {
    const ready = up(name, { ttlSeconds }) as Fixture;
    chain.rpcUrl = ready.rpcUrl;
    chain.deployment = ready.deployment;
  }, 180_000);
  afterAll(() => {
    down(name);
  });
  return chain;
}
