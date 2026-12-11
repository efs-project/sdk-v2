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
  return () => {
    down(name);
  };
}
