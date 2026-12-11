// SPDX-License-Identifier: MIT
// The codegen's fold-data template, run for real before any release vendors the file (review D5): tools/codegen.mjs
// generates into a temp dir from the vendored bundle plus the next release's test/vectors/fold.json (test copy) and a
// lock that pins it; the output typechecks, imports, and its loader folds École. A lock whose pin doesn't match the
// file's bytes fails the codegen (review D4). The codegen is spawned, never imported: packages/ never imports tools/.
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FOLD_DATA_SHA256 } from "./fold-data.ts";

const PKG = join(import.meta.dirname, "..");
const ROOT = join(PKG, "../..");
const BUNDLE = join(ROOT, "protocol-inputs/contracts");
const FOLD_PATH = "test/vectors/fold.json";
const FOLD_COPY = join(PKG, "test/vectors/contracts-af45da8/fold.json");
const TSC = join(PKG, "node_modules/.bin/tsc");

let tmp: string;
/** A bundle dir: every vendored entry linked, with test/vectors/fold.json added (a copy, so its bytes are hashed). */
function bundleWithFold(): string {
  const dir = join(tmp, "contracts");
  mkdirSync(join(dir, "test/vectors"), { recursive: true });
  for (const e of readdirSync(BUNDLE)) if (e !== "test") symlinkSync(join(BUNDLE, e), join(dir, e));
  for (const e of readdirSync(join(BUNDLE, "test")))
    if (e !== "vectors") symlinkSync(join(BUNDLE, "test", e), join(dir, "test", e));
  for (const e of readdirSync(join(BUNDLE, "test/vectors")))
    symlinkSync(join(BUNDLE, "test/vectors", e), join(dir, "test/vectors", e));
  copyFileSync(FOLD_COPY, join(dir, FOLD_PATH));
  return dir;
}
/** lock.json with the fold data pinned at `sha`. */
function lockWith(sha: string, name: string): string {
  const lock = JSON.parse(readFileSync(join(ROOT, "protocol-inputs/lock.json"), "utf8")) as {
    contracts: { files: Record<string, string> };
  };
  lock.contracts.files[FOLD_PATH] = sha;
  const path = join(tmp, name);
  writeFileSync(path, JSON.stringify(lock, null, 2));
  return path;
}
const codegen = (bundle: string, lock: string, out: string) =>
  spawnSync(
    process.execPath,
    [join(ROOT, "tools/codegen.mjs"), "--in", bundle, "--lock", lock, "--out", out],
    {
      cwd: ROOT,
      encoding: "utf8",
    },
  );

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "efs-codegen-fold-"));
  // A copy of the package's layout: src/ (generated/ aside) and node_modules linked, so the output's imports resolve
  // as they would in src/generated.
  mkdirSync(join(tmp, "src"));
  writeFileSync(join(tmp, "package.json"), JSON.stringify({ type: "module" })); // as the package: ES modules
  symlinkSync(join(PKG, "node_modules"), join(tmp, "node_modules"));
  for (const e of readdirSync(join(PKG, "src")))
    if (e !== "generated") symlinkSync(join(PKG, "src", e), join(tmp, "src", e));
});
afterAll(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

describe("codegen with the fold data vendored", { timeout: 120_000 }, () => {
  it("writes inputs.ts and fold-data.ts that typecheck, import, and fold École", async () => {
    const out = join(tmp, "src/generated");
    const r = codegen(bundleWithFold(), lockWith(FOLD_DATA_SHA256, "lock.json"), out);
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    const files = readdirSync(out);
    expect(files).toContain("fold-data.ts");
    expect(readFileSync(join(out, "inputs.ts"), "utf8")).toContain(
      `${FOLD_PATH}@${FOLD_DATA_SHA256.slice(0, 12)}`,
    );

    writeFileSync(
      join(tmp, "tsconfig.json"),
      JSON.stringify({
        extends: join(ROOT, "tsconfig.base.json"),
        compilerOptions: { noEmit: true, rootDir: tmp },
        files: [join(out, "inputs.ts"), join(out, "fold-data.ts")],
      }),
    );
    const tsc = spawnSync(TSC, ["-p", join(tmp, "tsconfig.json")], { encoding: "utf8" });
    expect(tsc.stdout + tsc.stderr).toBe("");
    expect(tsc.status).toBe(0);

    const inputs = (await import(join(out, "inputs.ts"))) as {
      WORD_FOLD_DATA: {
        path: string;
        sha256: string;
        load: () => Promise<import("../src/names/word-fold.ts").WordFold>;
      };
    };
    expect(inputs.WORD_FOLD_DATA.path).toBe(FOLD_PATH);
    expect(inputs.WORD_FOLD_DATA.sha256).toBe(FOLD_DATA_SHA256);
    const fold = await inputs.WORD_FOLD_DATA.load();
    expect(fold.rule).toBe("efs/fold/1");
    expect(fold.foldWord("École")).toEqual({ ok: true, word: "école" });
    expect(fold.foldWord("Straße")).toEqual({ ok: true, word: "strasse" });
  });

  it("fails when the lock's pin doesn't match the file's bytes", () => {
    const out = join(tmp, "src/generated-tampered");
    const bad = `${FOLD_DATA_SHA256.slice(0, 63)}${FOLD_DATA_SHA256.endsWith("0") ? "1" : "0"}`;
    const r = codegen(join(tmp, "contracts"), lockWith(bad, "lock-bad.json"), out);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain(`lock.json pins ${bad}`);
  });
});
