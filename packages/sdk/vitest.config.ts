// SPDX-License-Identifier: MIT
import { playwright } from "@vitest/browser-playwright";
import { defineConfig } from "vitest/config";
import type { BrowserCommand, BrowserCommandContext } from "vitest/node";

// Heap figures for the acquisition memory curve (issue 97 draft, test/acquire.memory.browser.test.ts), through the
// test page's own CDP session: Runtime.getHeapUsage (usedSize, totalSize, embedderHeapUsedSize, backingStorageSize)
// and HeapProfiler.collectGarbage. Chromium only.
type Cdp = Awaited<ReturnType<BrowserCommandContext["context"]["newCDPSession"]>>;
const sessions = new WeakMap<object, Promise<Cdp>>();
const cdp = (ctx: BrowserCommandContext): Promise<Cdp> => {
  let s = sessions.get(ctx.page);
  if (!s) {
    s = ctx.context.newCDPSession(ctx.page);
    sessions.set(ctx.page, s);
  }
  return s;
};
const heapUsage: BrowserCommand<[]> = async (ctx) => (await cdp(ctx)).send("Runtime.getHeapUsage");
const collectGarbage: BrowserCommand<[]> = async (ctx) => {
  await (await cdp(ctx)).send("HeapProfiler.collectGarbage");
};
/** The memory curve is slow (hundreds of MiB through OPFS): run it with EFS_MEMORY=1 only. */
const memory = process.env["EFS_MEMORY"] === "1";

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "unit",
          environment: "node",
          include: ["test/**/*.test.ts"],
          exclude: ["test/**/*.browser.test.ts", "test/integration/**"],
        },
      },
      {
        test: {
          name: "integration",
          environment: "node",
          include: ["test/integration/**/*.test.ts"],
          globalSetup: ["test/integration/setup.ts"],
          // Before and after every file: the shared chain's clock tracks this machine's (no file warps it).
          setupFiles: ["test/integration/clock-guard.ts"],
          // The files share one fixture chain, and several switch its automine off and on: run them one at a time.
          fileParallelism: false,
          testTimeout: 60_000,
          hookTimeout: 180_000,
        },
      },
      {
        test: {
          name: "browser",
          include: ["test/**/*.browser.test.ts"],
          exclude: memory ? [] : ["test/**/*.memory.browser.test.ts"],
          ...(memory ? { testTimeout: 1_800_000 } : {}),
          browser: {
            commands: { heapUsage, collectGarbage },
            enabled: true,
            headless: true,
            provider: playwright(),
            instances: [{ browser: "chromium" }],
          },
        },
      },
    ],
  },
});
