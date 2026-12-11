// SPDX-License-Identifier: MIT
// The codegen's fold-data template (review D5): tools/codegen.mjs generates into a temp dir from the vendored bundle
// (contracts 06c8d97 carries test/vectors/fold.json) and its lock; the output typechecks, imports, and its loader folds
// École. A lock whose pin doesn't match the file's bytes fails the codegen (review D4). The codegen is spawned, never
// imported: packages/ never imports tools/.
import { spawnSync } from "node:child_process";
import {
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
const TSC = join(PKG, "node_modules/.bin/tsc");

let tmp: string;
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
    const r = codegen(BUNDLE, lockWith(FOLD_DATA_SHA256, "lock.json"), out);
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    const files = readdirSync(out);
    expect(files).toContain("fold-data.ts");
    // ONE NFC engine: the fold's chunk leaves the NFC tables to generated/nfc.ts
    expect(files).toContain("nfc.ts");
    const chunk = readFileSync(join(out, "fold-data.ts"), "utf8");
    for (const k of ["decomposition", "ccc", "composition"])
      expect(chunk).not.toContain(`\\"${k}\\":`);
    expect(chunk).toContain(`\\"nfkcCasefold\\":`);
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
    const r = codegen(BUNDLE, lockWith(bad, "lock-bad.json"), out);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain(`lock.json pins ${bad}`);
  });
});
