// SPDX-License-Identifier: MIT
// Runs before every integration file (vitest setupFiles, so it is part of each file's run): the shared fixture chain's
// clock must track this machine's. The planner refuses a basis block more than CLOCK_SKEW_SECONDS ahead of this
// device's clock (src/actions/plan.ts), and every file plans on the shared chain, so warps that add up across files
// once failed a dozen unrelated files with NOT_STARTED and an RPC_ERROR that named no cause (CI run 50433163975).
// A file that warps time runs on a chain of its own (own-chain.ts). The check runs again after each file, so the file
// that moved the clock is the one named.
import { afterAll, inject } from "vitest";
import { CLOCK_SKEW_SECONDS } from "../../src/actions/plan.ts";

/**
 * How far ahead the shared chain may run, in seconds. No file warps it, and anvil mines plain blocks (anvil_mine,
 * evm_mine, automine) at the current second, so its honest offset is 0 ± 1 s. 30 s fails at once on any single warp
 * the suite has ever used (30 s and up) and on smaller ones once they add up to 30 s, far below the planner's 900 s, so
 * this message comes first, never a file's misleading NOT_STARTED.
 */
const MARGIN_SECONDS = 30;

const { rpcUrl } = inject("fixture") as { rpcUrl: string };

async function secondsAhead(): Promise<number> {
  const res = await fetch(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "eth_getBlockByNumber",
      params: ["latest", false],
    }),
  });
  const { result } = (await res.json()) as { result: { timestamp: string } };
  return Number(BigInt(result.timestamp)) - Math.floor(Date.now() / 1000);
}

function check(ahead: number, culprit: string): void {
  if (ahead > MARGIN_SECONDS)
    throw new Error(
      `the shared fixture chain's clock is ${ahead} s ahead of this machine (margin ${MARGIN_SECONDS} s; the planner ` +
        `refuses past ${CLOCK_SKEW_SECONDS} s), moved by ${culprit}: a test that warps time must use a chain of its ` +
        "own (see test/integration/own-chain.ts)",
    );
}

check(await secondsAhead(), "an earlier file in this run");
afterAll(async () => {
  check(await secondsAhead(), "this file");
});
