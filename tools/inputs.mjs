// SPDX-License-Identifier: MIT
// Protocol inputs: copy the contracts release snapshot the SDK is generated from into protocol-inputs/contracts/
// and record its provenance in protocol-inputs/lock.json. The SDK never reads a sibling checkout at build or test time.
//
//   node tools/inputs.mjs sync --from ../contracts-v2 [--ref <commit>]
//                                                         copy the snapshot files AT A COMMIT (git archive; default
//                                                         HEAD) and update lock.json. Working-tree edits are ignored.
//   node tools/inputs.mjs verify                          check every vendored file against lock.json
//
// One codebase builds for every target (James 2026-12-08, one build from main; contracts e51cfe9, the build-targets
// release): the main snapshot carries each target's artifacts, plan and sample, and the gas model prices every
// (target, schedule) pair. The per-schedule "editions" vendored before it are gone.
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
/** What the SDK consumes. Directories are copied whole. Everything else in the contracts repo is out of scope. */
const SNAPSHOT = [
  // The build-targets release (contracts e51cfe9, items 90 to 100): one release over every target. Per target t:
  // release/<t>/ (the sample deployment and expected), deploy/<t>/plan.json and artifacts/<t>/. chains/ picks a
  // chain's (target, schedule) pair; compat/targets.json names the targets (read by the vendored tools/targets.mjs).
  "release",
  "deploy/prague/plan.json",
  "deploy/shanghai/plan.json",
  "artifacts",
  "chains",
  "compat/targets.json",
  "compat/id-code.json",
  "vectors/layout.json",
  // The release digest covers these together (contracts tools/RELEASE.md "What changes for a consumer"): the gas
  // model (planning rule, kernel floor, tag-list terms, read bounds), the ABI snapshots, and every vector file (ids,
  // media types, numbers, topics, and the planning rule's shared verdicts). test/vectors also carries the ruled word
  // fold's data, fold.json, from contracts af45da8 on: codegen's FOLD_DATA_PATH, absent from older bundles, which keep
  // the interim fold.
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
  "tools/targets.mjs",
  // Imported by deploy-plan.mjs and efs-fixture.mjs from contracts a01fcd3 (the shared Type declarations, issue 28):
  // whoever vendors those two vendors this with them (contracts tools/RELEASE.md). Its hand-kept declarations digest,
  // RELEASE_DECLARATIONS_SHA256, is the only thing that names the release's set of standard Types.
  "tools/type-declarations.mjs",
  "schemas",
  // The Solidity consumer closure, re-exported by @efs/solidity (tools/solidity.mjs): interfaces outside
  // internal/ and the compile-in libraries. The closure probe is vendored as the reference for what it must cover.
  // These libraries move only with the pin: they are the contracts' own files at `commit`, copied byte for byte and
  // never edited here. A newer library comes in only by re-syncing the whole snapshot at a new commit (issue 68).
  "src/interfaces",
  "src/lib/Keys.sol",
  "src/lib/EfsNative.sol",
  "src/lib/EfsFiles.sol",
  "src/lib/EfsTopics.sol",
  // EfsRead (reads as a contract: own statements, entries, pages), EfsProperties (properties and labels, set and
  // read) and EfsFolders (New folder, the walk, unpin and the cascade). Their imports are interfaces plus Keys,
  // EfsFiles and EfsTopics, all above.
  "src/lib/EfsRead.sol",
  "src/lib/EfsProperties.sol",
  "src/lib/EfsFolders.sol",
  // BindingIds (contracts issue 54, from bf6911c): the two ids of a CUSTOM Type's binding, the authorization id a
  // creator signs and the stored binding id, so a consumer imports the encodings instead of copying them. No imports.
  "src/lib/BindingIds.sol",
  "test/closure",
  // The contracts' own consumer examples, vendored unchanged as @efs/solidity's packed-consumer fixtures
  // (tools/solidity-consumers.mjs compiles them against the packed tarball; never shipped in @efs/solidity).
  "examples/OnchainFiles.sol",
  "examples/OnchainProperties.sol",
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
  const lock = {
    schema: "efs-sdk-protocol-inputs/1",
    contracts: {
      repo: "https://github.com/efs-project/contracts-v2",
      commit,
      releaseDigest: null,
      files,
    },
  };
  writeLock(lock);
  ok(`synced ${Object.keys(files).length} files from contracts ${commit.slice(0, 12)}`);
} else if (cmd === "verify") {
  const lock = readLock();
  const bad = verifyDir("protocol-inputs/contracts", lock.contracts.files);
  if (!bad)
    ok(
      `protocol inputs match lock.json (contracts ${lock.contracts.commit.slice(0, 12)}, ${Object.keys(lock.contracts.files).length} files)`,
    );
} else {
  throw new Error("usage: node tools/inputs.mjs sync --from <dir> | verify");
}
