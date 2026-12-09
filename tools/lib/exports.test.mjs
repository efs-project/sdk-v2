// SPDX-License-Identifier: MIT
// missingExports: every file a package.json points at (exports, main, module, types) must be in the tarball, so a pack
// made before the build (no dist/) is refused instead of shipped (client dev, 2026-12-08: such a tarball packed and
// hashed cleanly, and nothing could import it).
import assert from "node:assert/strict";
import { test } from "node:test";
import { missingExports } from "./exports.mjs";

const pkg = {
  main: "./dist/index.js",
  types: "./dist/index.d.ts",
  exports: {
    ".": { types: "./dist/index.d.ts", default: "./dist/index.js" },
    "./files": { types: "./dist/files/index.d.ts", import: "./dist/files/index.js" },
    "./fixtures/*": "./fixtures/*",
    "./package.json": "./package.json",
  },
};
const built = [
  "package.json",
  "dist/index.js",
  "dist/index.d.ts",
  "dist/files/index.js",
  "dist/files/index.d.ts",
  "fixtures/a.json",
];

test("a built package points at nothing missing", () => {
  assert.deepEqual(missingExports(pkg, built), []);
});

test("a package packed before its build is refused, naming each missing target once", () => {
  assert.deepEqual(missingExports(pkg, ["package.json", "fixtures/a.json"]), [
    "dist/files/index.d.ts",
    "dist/files/index.js",
    "dist/index.d.ts",
    "dist/index.js",
  ]);
});

test("a wildcard target needs at least one file under its prefix", () => {
  assert.deepEqual(
    missingExports(
      pkg,
      built.filter((p) => !p.startsWith("fixtures/")),
    ),
    ["fixtures/*"],
  );
});

test("a string exports and null targets (a hidden subpath) are read too", () => {
  assert.deepEqual(missingExports({ exports: "./dist/x.js" }, []), ["dist/x.js"]);
  assert.deepEqual(
    missingExports({ exports: { ".": "./a.js", "./internal": null } }, ["a.js"]),
    [],
  );
});
