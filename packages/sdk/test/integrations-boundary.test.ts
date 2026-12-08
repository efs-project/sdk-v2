// SPDX-License-Identifier: MIT
// Integrations sit beside the SDK, never in it (PM 2026-12-08): "The core SDK must not grow or learn about Humanode."
// No source file outside src/integrations/ imports one or names Biomapper, so the other entry points' bundles are what
// they were, and an app that never imports an integration pays nothing for it. (The core does name Humanode already,
// for the Shanghai edition and its fixed fee: chain facts, not this integration.)
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(import.meta.dirname, "../src");
function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) =>
    d.isDirectory() ? files(join(dir, d.name)) : d.name.endsWith(".ts") ? [join(dir, d.name)] : [],
  );
}

describe("integrations stay outside the core", () => {
  it("no file outside src/integrations/ imports an integration or names Biomapper", () => {
    const offenders = files(SRC)
      .map((f) => relative(SRC, f))
      .filter((f) => !f.startsWith("integrations/"))
      .filter((f) => {
        const text = readFileSync(join(SRC, f), "utf8");
        return /integrations\//.test(text) || /biomapper/i.test(text);
      });
    expect(offenders).toEqual([]);
  });
});
