// SPDX-License-Identifier: MIT
// Vitest global setup: one fresh contracts fixture per test run, stopped afterwards.
import type { TestProject } from "vitest/node";
// @ts-expect-error tools/fixture.mjs is plain JS without declarations
import { down, up } from "../../../../tools/fixture.mjs";

declare module "vitest" {
  export interface ProvidedContext {
    fixture: Record<string, unknown>;
  }
}

export default function setup(project: TestProject): () => void {
  const name = `sdk-it-${process.pid}`;
  // The TTL only reaps an orphaned anvil (teardown calls down). It must outlast the whole suite, which runs every
  // integration file on this one chain: at 600 s anvil was killed mid-run once the suite grew past ten minutes on CI
  // (PR #44, run 48707565472), and every later file read RPC_UNAVAILABLE.
  const ready = up(name, { ttlSeconds: 2400 }) as Record<string, unknown>;
  project.provide("fixture", ready);
  return async () => {
    // The shared chain's clock at the end of the run: about 0 s ahead (or behind, idle) when no file warped it
    // (clock-guard.ts checks it around every file).
    try {
      const res = await fetch(ready["rpcUrl"] as string, {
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
      const ahead = Number(BigInt(result.timestamp)) - Math.floor(Date.now() / 1000);
      console.log(
        `[fixture] the shared fixture chain's clock ends ${ahead} s ahead of this machine`,
      );
    } catch {
      // The chain is unreachable: nothing to report, and teardown still stops it.
    } finally {
      down(name);
    }
  };
}
