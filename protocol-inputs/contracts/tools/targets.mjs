// SPDX-License-Identifier: MIT
// The build targets and the (target, schedule) pairs: the one table every release, gas and deploy tool reads
// (docs/design/compat-targets.md sections 2, 5 and 7).
//
// A TARGET is a bytecode set: the same source compiled for the oldest fork it needs (`prague`, the default profile and
// out/; `shanghai`, FOUNDRY_PROFILE=shanghai and out/shanghai). Its data (EVM version, Foundry profile, the opcodes the
// fork lacks) is compat/targets.json, which tools/checks.mjs reads too. A SCHEDULE is how a chain prices gas
// (tools/deploy-plan.mjs GAS_SCHEDULES: prague, amsterdam, shanghai). A PAIR is one target's bytes priced under one
// schedule, written "<target>/<schedule>"; every per-pair figure in the generated files (gas/model.json profiles,
// reads.recommended, planning.txGasCapBySchedule, test/vectors/floor-plan.json) uses that key. Only the pairs below are
// measured and gated, and only pairs a chain file (chains/*.json) names are deployed.
//
// Each pair is measured by one forge run whose Foundry environment is `env`: its own out/ and cache/ directories, so no
// run ever builds one target into another's output. `prague/amsterdam` is the default target's source recompiled with
// solc's experimental amsterdam target, under the amsterdam profile: the bytes differ from the release's only in what
// solc emits for that fork, and the figures are the release bytes' under Glamsterdam prices (never release bytes).
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
/** compat/targets.json: `{ <target>: { evmVersion, profile, missingOpcodes } }`. */
export const TARGETS_FILE = "compat/targets.json";
export const TARGETS = JSON.parse(readFileSync(join(root, TARGETS_FILE), "utf8"));
/** The default target: the default Foundry profile's, whose identity build is out/. */
export const DEFAULT_TARGET = Object.keys(TARGETS).find((t) => TARGETS[t].profile === "default");
assert.ok(DEFAULT_TARGET, `${TARGETS_FILE}: no target has the default profile`);
/** The fee schedules, in the order the documents list them (tools/deploy-plan.mjs GAS_SCHEDULES has their prices). */
export const SCHEDULES = ["prague", "amsterdam", "shanghai"];

/** `<target>/<schedule>`. */
export const pairKey = (target, schedule) => `${target}/${schedule}`;
/** `"<target>/<schedule>"` → `{ target, schedule }`, refused unless it is one of PAIRS. */
export function parsePair(key) {
  assert.ok(typeof key === "string" && PAIRS[key], `pair ${JSON.stringify(key)}: one of ${Object.keys(PAIRS).join(", ")}`);
  return { target: PAIRS[key].target, schedule: PAIRS[key].schedule };
}

/** The identity build of a target: the directory its own profile writes (out/ for the default profile). */
export const outOf = (target) => {
  assert.ok(TARGETS[target], `target ${JSON.stringify(target)}: one of ${Object.keys(TARGETS).join(", ")} (${TARGETS_FILE})`);
  return TARGETS[target].profile === "default" ? "out" : `out/${TARGETS[target].profile}`;
};
/** A target's cache directory (the profile's `cache_path`). */
export const cacheOf = (target) => (TARGETS[target].profile === "default" ? "cache" : `cache/${TARGETS[target].profile}`);
/** The Foundry environment of a target's identity build (FOUNDRY_PROFILE only; the profile sets out and cache). */
export const buildEnvOf = (target) => ({ FOUNDRY_PROFILE: TARGETS[target].profile });
/** The auxiliary AST build of a target (immutable names; tools/RELEASE.md): its out/ and cache/ directories. */
export const astOutOf = (target) => `${outOf(target)}/release-ast`;
export const astCacheOf = (target) => `${cacheOf(target)}/release-ast`;

/** Where each target's committed files live (docs/design/compat-targets.md section 7). */
export const artifactsDirOf = (target) => `artifacts/${target}`;
export const planPathOf = (target) => `deploy/${target}/plan.json`;
export const releaseDirOf = (target) => `release/${target}`;

/** The measured pairs. `env` is the forge run's Foundry environment (added to the caller's, less every target override);
 *  `out` and `cache` its directories; `reference` the committed per-step gas table of a deployment rehearsal on that
 *  pair (tools/efs-deploy.mjs reads it for a step's state and execution split and for a node that cannot estimate). */
export const PAIRS = {
  "prague/prague": {
    target: "prague", schedule: "prague", profile: "default", out: "out", cache: "cache",
    env: { FOUNDRY_PROFILE: "default" },
    how: "FOUNDRY_PROFILE=default (target prague: evm prague, the release bytes, out/)",
    reference: "gas/report.json",
  },
  "prague/amsterdam": {
    target: "prague", schedule: "amsterdam", profile: "amsterdam", out: "out/amsterdam", cache: "cache/amsterdam",
    env: { FOUNDRY_PROFILE: "amsterdam", FOUNDRY_OUT: "out/amsterdam", FOUNDRY_CACHE_PATH: "cache/amsterdam" },
    how: "FOUNDRY_PROFILE=amsterdam FOUNDRY_OUT=out/amsterdam FOUNDRY_CACHE_PATH=cache/amsterdam (the prague target's source under solc's experimental amsterdam target, priced under Glamsterdam; never release bytes)",
    reference: "deploy/gas-amsterdam.json",
  },
  "shanghai/shanghai": {
    target: "shanghai", schedule: "shanghai", profile: "shanghai", out: "out/shanghai", cache: "cache/shanghai",
    env: { FOUNDRY_PROFILE: "shanghai" },
    how: "FOUNDRY_PROFILE=shanghai (target shanghai: evm shanghai, the shanghai release bytes, out/shanghai)",
    reference: "deploy/gas-shanghai.json",
  },
};
for (const [k, p] of Object.entries(PAIRS)) {
  assert.equal(k, pairKey(p.target, p.schedule), `PAIRS.${k}: its key is not <target>/<schedule>`);
  assert.ok(TARGETS[p.target], `PAIRS.${k}: target ${p.target} is not in ${TARGETS_FILE}`);
  assert.ok(SCHEDULES.includes(p.schedule), `PAIRS.${k}: schedule ${p.schedule} is not a fee schedule`);
}
for (const t of Object.keys(TARGETS)) {
  // every target has its identity pair: the target priced by its own schedule, measured on its own build
  const own = PAIRS[pairKey(t, t)];
  assert.ok(own && own.out === outOf(t) && own.profile === TARGETS[t].profile, `${TARGETS_FILE}: target ${t} has no identity pair ${t}/${t} in tools/targets.mjs PAIRS`);
}
export const PAIR_KEYS = Object.keys(PAIRS);
/** The pairs of one target. */
export const pairsOf = (target) => PAIR_KEYS.filter((k) => PAIRS[k].target === target);

/** The watchdog of one forge run, in seconds: `EFS_GAS_ALARM` when set, else the caller's default; at least 60 and
 *  at most 3300 (no forge run of these tools is left alone for longer). */
export const alarmOf = (fallback) => Math.min(3300, Math.max(60, Number(process.env.EFS_GAS_ALARM ?? fallback) || fallback));
/** The publication suites' watchdog (15 minutes unless `EFS_GAS_ALARM` says otherwise). */
export const ALARM = alarmOf(900);
const OVERRIDES = ["FOUNDRY_PROFILE", "FOUNDRY_EVM_VERSION", "FOUNDRY_OUT", "FOUNDRY_CACHE_PATH"];
/** The environment of one pair's forge run: the caller's, less every Foundry target override, plus the pair's own. */
export function runEnv(pair, base = process.env) {
  assert.ok(PAIRS[pair], `pair ${JSON.stringify(pair)}: one of ${PAIR_KEYS.join(", ")}`);
  const env = { ...base };
  for (const k of OVERRIDES) delete env[k];
  return Object.assign(env, PAIRS[pair].env);
}
/** The pairs a gas tool measures: `--pairs a,b` (parsed options) or every pair; `--skip-amsterdam 1` drops
 *  prague/amsterdam (the CI shorthand of the single-target tools); `--target t` keeps one target's pairs. */
export function measuredPairs(o = {}) {
  const on = (k) => !!o[k] && o[k] !== "0";
  let list = o.pairs ? String(o.pairs).split(",").map((s) => s.trim()).filter(Boolean) : [...PAIR_KEYS];
  for (const k of list) parsePair(k);
  if (o.target) { assert.ok(TARGETS[o.target], `--target ${o.target}: one of ${Object.keys(TARGETS).join(", ")}`); list = list.filter((k) => PAIRS[k].target === o.target); }
  if (on("skip-amsterdam")) list = list.filter((k) => PAIRS[k].schedule !== "amsterdam");
  assert.ok(list.length, "no pair left to measure");
  return PAIR_KEYS.filter((k) => list.includes(k));
}

/** The target a Foundry build was made for, from one artifact's metadata settings: the `efs-target/` remapping names
 *  the target's directory of compat/target/, and the EVM version must be that target's. null when the build has no
 *  `efs-target/` remapping (an older checkout) or the two disagree. */
export function targetOfSettings(settings) {
  const m = (settings?.remappings ?? []).map((r) => r.match(/^efs-target\/=compat\/target\/([A-Za-z0-9_-]+)\/$/)).find(Boolean);
  if (!m) return null;
  const t = m[1];
  if (!TARGETS[t]) return null;
  return settings.evmVersion === TARGETS[t].evmVersion ? t : null;
}
/** The target of a Foundry build directory, read from LedgerCore's artifact (null when it is not there). */
export function targetOfBuild(dir) {
  const path = join(resolve(root, dir), "LedgerCore.sol", "LedgerCore.json");
  if (!existsSync(path)) return null;
  return targetOfSettings(JSON.parse(readFileSync(path, "utf8")).metadata?.settings);
}
/** The target of an artifact set, whatever its layout: a release directory (artifacts/<target>/, efs-artifact/1
 *  documents) by its index.json `target`; a Foundry build or an artifacts snapshot (tools/artifacts-snapshot.mjs) by
 *  LedgerCore's metadata. null when the set does not say (an index written before targets, a build without the
 *  `efs-target/` remapping). */
export function artifactTargetOf(dir) {
  const d = resolve(root, dir);
  const flat = join(d, "LedgerCore.json");
  if (existsSync(flat) && JSON.parse(readFileSync(flat, "utf8")).schema === "efs-artifact/1") {
    // artifacts/<target>/ says it by its name; an index written since targets says it too, and the two must agree
    const named = basename(dirname(d)) === "artifacts" && TARGETS[basename(d)] ? basename(d) : null;
    const index = join(d, "index.json");
    const said = existsSync(index) ? JSON.parse(readFileSync(index, "utf8")).target ?? null : null;
    if (named && said && named !== said) return null;
    const t = named ?? said;
    return t && TARGETS[t] ? t : null;
  }
  return targetOfBuild(d);
}
