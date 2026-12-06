// SPDX-License-Identifier: MIT
// Protocol inputs: copy the contracts release snapshot the SDK is generated from into protocol-inputs/contracts/
// and record its provenance in protocol-inputs/lock.json. The SDK never reads a sibling checkout at build or test time.
//
//   node tools/inputs.mjs sync --from ../contracts-v2 [--ref <commit>]
//                                                         copy the snapshot files AT A COMMIT (git archive; default
//                                                         HEAD) and update lock.json. Working-tree edits are ignored.
//   node tools/inputs.mjs sync-edition --name <schedule> --from <dir> [--ref <commit>]
//                                                         copy an edition's gas-model files AT A COMMIT into
//                                                         protocol-inputs/editions/<schedule>/ and record them in
//                                                         lock.json `editions` (a sync of the main snapshot keeps them)
//   node tools/inputs.mjs verify                          check every vendored file against lock.json
//
// An edition (PM 2026-12-06, James's edition ruling in planning c26c633) is a build of the same contracts for an
// older EVM, deployed on chains the main build can't run on (Humanode's Shanghai: no MCOPY, TSTORE or TLOAD). Its
// ABIs, errors and constants must equal the main snapshot's (codegen refuses otherwise), so all it may contribute is
// data: the fee schedule it alone is measured on, named after that schedule. The main snapshot stays the one the SDK
// is generated from; an edition never replaces a schedule the main snapshot has.
//
// James (2026-11-24): release digest pinning waits until the MVP works, so the lock records the contracts
// commit plus per-file sha256. The digest slot (`releaseDigest`) is filled once release pinning starts.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { fail, ok, ROOT, run, walk } from "./lib/util.mjs";

const DEST = join(ROOT, "protocol-inputs/contracts");
const LOCK = join(ROOT, "protocol-inputs/lock.json");
const EDITIONS = "protocol-inputs/editions";
/** What an edition contributes: its fee schedule's gas model, and the release whose abi/errors/constants codegen compares. */
export const EDITION_SNAPSHOT = [
  "release/release.json",
  "gas/model.json",
  "test/vectors/gas-schedules.json",
];
/** What the SDK consumes. Directories are copied whole. Everything else in the contracts repo is out of scope. */
const SNAPSHOT = [
  "release/release.json",
  "release/errors.json",
  "release/efs-deployment.json",
  "release/expected.json",
  "deploy/plan.json",
  "artifacts",
  "vectors/layout.json",
  // The release digest covers these together (contracts tools/RELEASE.md "What changes for a consumer"): the gas
  // model (planning rule, kernel floor, tag-list terms, read bounds), the ABI snapshots, and every vector file (ids,
  // media types, numbers, topics, and the planning rule's shared verdicts).
  "gas/model.json",
  "test/snapshots/abi",
  "test/vectors",
  // The planning rule's reference implementation (reads only gas/model.json): the SDK's planner is tested against it.
  "tools/gas-plan.mjs",
  // The contracts-owned fixture (a library and CLI). Vendored so SDK integration tests start their own chains from
  // this snapshot (`up --artifacts protocol-inputs/contracts`) without a contracts checkout.
  "tools/efs-fixture.mjs",
  "tools/fixture-registry.mjs",
  "tools/deploy-plan.mjs",
  "schemas",
  // The Solidity consumer closure, re-exported by @efs/solidity (tools/solidity.mjs): interfaces outside
  // internal/ and the compile-in libraries. The closure probe is vendored as the reference for what it must cover.
  "src/interfaces",
  "src/lib/Keys.sol",
  "src/lib/EfsNative.sol",
  "src/lib/EfsFiles.sol",
  "src/lib/EfsTopics.sol",
  "test/closure",
  "LICENSE",
];

const sha = (buf) => createHash("sha256").update(buf).digest("hex");
const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    from: { type: "string" },
    ref: { type: "string", default: "HEAD" },
    name: { type: "string" },
  },
});
const cmd = positionals[0];

/** Copy `paths` from the checkout `from` at `ref` (git archive: committed bytes only) into `dest`, emptied first. */
function archiveInto(from, ref, paths, dest) {
  const git = (...a) => run("git", ["-C", from, ...a], { capture: true }).stdout.trim();
  const commit = git("rev-parse", `${ref}^{commit}`);
  const present = paths.filter((p) => git("ls-tree", "--name-only", commit, "--", p).length > 0);
  const missing = paths.filter((x) => !present.includes(x));
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dest, { recursive: true });
  const archive = spawnSync(
    "git",
    ["-C", from, "archive", "--format=tar", commit, "--", ...present],
    { maxBuffer: 1 << 30 },
  );
  if (archive.status !== 0) throw new Error(`git archive failed: ${archive.stderr}`);
  const untar = spawnSync("tar", ["-x", "-C", dest], { input: archive.stdout });
  if (untar.status !== 0) throw new Error(`tar -x failed: ${untar.stderr}`);
  return { commit, missing };
}
/** sha256 of every file under a vendored directory, keyed by its path inside it. */
const hashes = (dir) =>
  Object.fromEntries(
    walk(dir).map((f) => [f.slice(dir.length + 1), sha(readFileSync(join(ROOT, f)))]),
  );
const readLock = () => JSON.parse(readFileSync(LOCK, "utf8"));
const writeLock = (lock) => writeFileSync(LOCK, `${JSON.stringify(lock, null, 2)}\n`);
/** Every vendored file against its lock entry: modified, missing, or not in the lock. */
function verifyDir(dir, want) {
  const have = hashes(dir);
  let bad = 0;
  for (const [p, h] of Object.entries(want))
    if (have[p] !== h) {
      fail(`${dir}/${p}: ${have[p] ? "modified" : "missing"}`);
      bad++;
    }
  for (const p of Object.keys(have))
    if (!(p in want)) {
      fail(`${dir}/${p}: not in lock.json`);
      bad++;
    }
  return bad;
}

if (cmd === "sync") {
  if (!values.from) throw new Error("sync needs --from <contracts checkout>");
  const { commit, missing } = archiveInto(resolve(values.from), values.ref, SNAPSHOT, DEST);
  for (const p of missing) console.warn(`! ${p} is absent at ${commit.slice(0, 12)}; skipped`);
  const files = hashes("protocol-inputs/contracts");
  // An edition is synced on its own (sync-edition) and survives a sync of the main snapshot.
  let editions;
  try {
    editions = readLock().editions;
  } catch {
    editions = undefined;
  }
  const lock = {
    schema: "efs-sdk-protocol-inputs/1",
    contracts: {
      repo: "https://github.com/efs-project/contracts-v2",
      commit,
      releaseDigest: null,
      files,
    },
    ...(editions ? { editions } : {}),
  };
  writeLock(lock);
  ok(`synced ${Object.keys(files).length} files from contracts ${commit.slice(0, 12)}`);
} else if (cmd === "sync-edition") {
  const name = values.name;
  if (!values.from || !name || !/^[a-z][a-z0-9-]*$/.test(name))
    throw new Error(
      "sync-edition needs --name <schedule> (lower case) and --from <contracts checkout>",
    );
  const dir = `${EDITIONS}/${name}`;
  const { commit, missing } = archiveInto(
    resolve(values.from),
    values.ref,
    EDITION_SNAPSHOT,
    join(ROOT, dir),
  );
  if (missing.length)
    throw new Error(`sync-edition: ${missing.join(", ")} absent at ${commit.slice(0, 12)}`);
  const lock = readLock();
  lock.editions = {
    ...(lock.editions ?? {}),
    [name]: { repo: "https://github.com/efs-project/contracts-v2", commit, files: hashes(dir) },
  };
  writeLock(lock);
  ok(
    `synced edition ${name} (${EDITION_SNAPSHOT.length} files) from contracts ${commit.slice(0, 12)}`,
  );
} else if (cmd === "verify") {
  const lock = readLock();
  let bad = verifyDir("protocol-inputs/contracts", lock.contracts.files);
  const named = Object.keys(lock.editions ?? {});
  for (const [name, e] of Object.entries(lock.editions ?? {}))
    bad += verifyDir(`${EDITIONS}/${name}`, e.files);
  let vendored = [];
  try {
    vendored = readdirSync(join(ROOT, EDITIONS));
  } catch {}
  for (const d of vendored.filter((d) => !named.includes(d))) {
    fail(`${EDITIONS}/${d}: an edition not in lock.json`);
    bad++;
  }
  if (!bad)
    ok(
      `protocol inputs match lock.json (contracts ${lock.contracts.commit.slice(0, 12)}, ${Object.keys(lock.contracts.files).length} files${named.map((n) => `; edition ${n} ${lock.editions[n].commit.slice(0, 12)}`).join("")})`,
    );
} else {
  throw new Error(
    "usage: node tools/inputs.mjs sync --from <dir> | sync-edition --name <schedule> --from <dir> | verify",
  );
}
