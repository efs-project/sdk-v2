// SPDX-License-Identifier: MIT
// The genesis deploy plan of design §8.2, computed offline from the Foundry artifacts in out/ (the identity build)
// and nothing else: every CREATE2 address from its initcode hash, the three RealmGenesis creations from its nonces,
// every runtime code hash (immutables filled from their recorded offsets), the thirteen descriptors and Type ids (the
// ten Files Types and the three Topics Types; an independent JS twin of src/profiles/FilesTypes.sol and TopicTypes.sol), the index manifest hash and the genesis execution set.
// Imported by tools/efs-fixture.mjs and tools/release.mjs; as a CLI it writes deploy/<target>/plan.json (the target of
// the artifacts: tools/targets.mjs; prague for out/, shanghai for out/shanghai or artifacts/shanghai):
//
//   node tools/deploy-plan.mjs [--chain-id 31337] [--realm-salt 0x…] [--out deploy/<target>/plan.json] [--artifacts DIR]
//                              [--factory arachnid|safe|0x…]   (default arachnid: the committed plan)
//                              [--type-declarations FILE]      (reuse a published set of the standard Types:
//                                                              tools/type-declarations.mjs; needs --out)
//
// Immutable names come from the AST of an auxiliary build (`FOUNDRY_OUT=out/release-ast forge build --ast`), whose
// bytecode must equal the identity build's; without that build they come from release/release.json.
//
// The artifact source is one of three layouts, detected from the directory (`useArtifacts(dir)`; default
// $EFS_ARTIFACTS_DIR, else out/; absolute or relative to the repository root):
//   - "forge":    a Foundry identity build (out/); immutable names from $EFS_AST_DIR (default <dir>/release-ast);
//   - "snapshot": a tools/artifacts-snapshot.mjs copy carrying its sources and immutable layouts, so a fixture can
//                 run while the working tree is edited and rebuilt;
//   - "release":  a committed artifacts/<target>/ directory that tools/release.mjs writes (efs-artifact/1 per unit,
//                 named immutable offsets, index.json naming the target), so a checkout or release directory deploys
//                 without a forge build. Each unit is checked against <dir>/../../release/release.json
//                 (targets.<target>.contracts) when that file exists.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  concat,
  encodeAbiParameters,
  encodeDeployData,
  encodeFunctionData,
  encodePacked,
  getAddress,
  getContractAddress,
  keccak256,
  pad,
  isAddress,
  sha256,
  size,
  stringToHex,
  toHex,
  zeroAddress,
} from "viem";
import { privateKeyToAccount, sign } from "viem/accounts";
import { EXIT, FixtureError } from "./fixture-registry.mjs";
import { DEFAULT_TARGET, TARGETS, planPathOf, targetOfBuild } from "./targets.mjs";
import { DECLARATIONS_FILE, blobAddressOf, blobRuntimeOf, checkDeclarations, declarationDigest, isDeclarationRefusal, ownTypesLine, parseDeclarations, plannedEvidence, readDeclarationsText, setLine } from "./type-declarations.mjs";

export const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const SNAPSHOT_FILE = "efs-artifacts-snapshot.json";
export const ARTIFACTS_INDEX = "index.json";
/** The default artifact source: $EFS_ARTIFACTS_DIR, else out/. */
export const DEFAULT_ARTIFACTS = resolve(root, process.env.EFS_ARTIFACTS_DIR || "out");
/** The current source (live bindings, switched by useArtifacts). */
export let OUT;
export let AST_OUT;
export let SNAPSHOT = null;
export let SOURCE_ROOT = root;
export let ARTIFACTS_MODE = "forge";
/** The repository the artifact source belongs to (release/, deploy/, vectors/ are read from it). */
export let REPO_ROOT = root;
/** The build target of the current source (compat/targets.json), or null when the source does not say. */
export let ARTIFACTS_TARGET = null;
let RELEASE_UNITS = null;
let INDEX = null;

/** Point every artifact read at `dir` and detect its layout. Returns a summary of the source. */
export function useArtifacts(dir = DEFAULT_ARTIFACTS) {
  const d = resolve(root, dir);
  assert.ok(existsSync(d), `artifact directory ${d} does not exist`);
  OUT = d;
  SNAPSHOT = existsSync(join(d, SNAPSHOT_FILE)) ? JSON.parse(readFileSync(join(d, SNAPSHOT_FILE), "utf8")) : null;
  const releaseLayout = !SNAPSHOT && existsSync(join(d, "LedgerCore.json")) && JSON.parse(readFileSync(join(d, "LedgerCore.json"), "utf8")).schema === "efs-artifact/1";
  ARTIFACTS_MODE = SNAPSHOT ? "snapshot" : releaseLayout ? "release" : "forge";
  AST_OUT = resolve(root, process.env.EFS_AST_DIR || join(d, "release-ast"));
  SOURCE_ROOT = SNAPSHOT ? join(d, "sources") : root;
  // a release directory is artifacts/<target>/ of a checkout (or of a vendored copy of one): its repository is two
  // levels up. A directory not named for a target is the older flat layout (artifacts/), one level up
  const perTarget = releaseLayout && basename(dirname(d)) === "artifacts" && !!TARGETS[basename(d)];
  REPO_ROOT = releaseLayout ? (perTarget ? dirname(dirname(d)) : dirname(d)) : root;
  INDEX = releaseLayout && existsSync(join(d, ARTIFACTS_INDEX)) ? JSON.parse(readFileSync(join(d, ARTIFACTS_INDEX), "utf8")) : null;
  ARTIFACTS_TARGET = releaseLayout ? (perTarget ? basename(d) : INDEX?.target ?? null) : targetOfBuild(d);
  const relPath = join(REPO_ROOT, "release/release.json");
  RELEASE_UNITS = releaseLayout && existsSync(relPath) ? releaseUnitsOf(JSON.parse(readFileSync(relPath, "utf8")), ARTIFACTS_TARGET) : null;
  cache.clear();
  astSeen.clear();
  astIndex = undefined;
  return artifactSource();
}
/** The units of a release manifest for one target: efs-contracts-release/2 keeps them per target
 *  (`targets.<target>.contracts`); /1 had one set (`contracts`), the prague target's. null when it has none. */
export const releaseUnitsOf = (rel, target) => (rel?.schema === "efs-contracts-release/1" ? (target === null || target === "prague" ? rel.contracts : null) : rel?.targets?.[target]?.contracts ?? null);
export const artifactSource = () => ({ dir: OUT, mode: ARTIFACTS_MODE, target: ARTIFACTS_TARGET, repoRoot: REPO_ROOT, checkedAgainstRelease: !!RELEASE_UNITS, snapshot: SNAPSHOT ? { createdAt: SNAPSHOT.createdAt, from: SNAPSHOT.from, rev: SNAPSHOT.rev } : null });
/** A repository file the plan reads (vectors/layout.json, the harness factory): the snapshot's copy, or the release
 *  directory's, when it has one; else this checkout's. */
export const repoFile = (rel) => {
  if (SNAPSHOT && existsSync(join(SOURCE_ROOT, rel))) return join(SOURCE_ROOT, rel);
  if (REPO_ROOT !== root && existsSync(join(REPO_ROOT, rel))) return join(REPO_ROOT, rel);
  return join(root, rel);
};
const shown = (p) => (p.startsWith(`${root}/`) ? p.slice(root.length + 1) : p);
const at = (dir) => (isAbsolute(dir) ? dir : resolve(root, dir));
const ZERO = pad("0x", { size: 32 });
const h = (s) => keccak256(stringToHex(s));
const enc = (types, values) => encodeAbiParameters(types.map((type) => ({ type })), values);

// ---- fixed facts of this release line ------------------------------------------------------------------------------

/** EIP-7997 / Arachnid deterministic-deployment proxy (design §8.2), its presigned pre-EIP-155 deployment. */
export const FACTORY = {
  address: "0x4e59b44847b379578588920cA78FbF26c0B4956C",
  deployer: "0x3fab184622dc19b6109349b94811493bf2a45362",
  presignedTx:
    "0xf8a58085174876e800830186a08080b853604580600e600039806000f350fe7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffe03601600081602082378035828234f58015156039578182fd5b8082525050506014600cf31ba02222222222222222222222222222222222222222222222222222222222222222a02222222222222222222222222222222222222222222222222222222222222222",
  fundWei: 10n ** 17n,
};
/** keccak256 of the factory runtime (the 69 bytes `FACTORY_RUNTIME()` reads from the presigned transaction). */
export const FACTORY_RUNTIME_CODEHASH = "0x2fa86add0aed31f33a762c9d88e807c475bd51d0f52bd0955754b2608f7e4989";
/** The Safe singleton factory (safe-global/safe-singleton-factory): the same proxy, created per chain by a transaction
 *  Safe signs for that chain id at the chain's own gas price, so it exists on chains where Arachnid's 100 gwei
 *  presigned transaction can never be mined. Same calling convention: calldata = 32-byte salt ‖ initcode.
 *  Its runtime was read with `eth_getCode` on 2026-12-04 (07:00 UTC) from Sepolia
 *  (https://ethereum-sepolia-rpc.publicnode.com) and from Humanode Testnet 5
 *  (https://explorer-rpc-http.testnet5.stages.humanode.io, chain 14853): on both it is byte for byte Arachnid's
 *  69-byte runtime, so the pinned code hash is the same value. Both addresses held that code on both chains. */
export const SAFE_FACTORY = { address: "0x914d7Fec6aaC8cd542e72Bca78B30650d45643d7", runtimeCodehash: FACTORY_RUNTIME_CODEHASH };
/** The CREATE2 factories a plan may be computed for, each with the pinned hash of its runtime code. */
export const FACTORIES = {
  arachnid: { kind: "arachnid", contract: "DeterministicDeploymentProxy", address: FACTORY.address, runtimeCodehash: FACTORY_RUNTIME_CODEHASH },
  safe: { kind: "safe", contract: "SafeSingletonFactory", address: SAFE_FACTORY.address, runtimeCodehash: SAFE_FACTORY.runtimeCodehash },
};
/** The factory a plan names: a key of FACTORIES or an address. Another address is a factory with the same calling
 *  convention and the same pinned runtime (kind "custom"); whoever sends through it checks the code hash first. */
export function factoryOf(nameOrAddress = FACTORY.address) {
  if (FACTORIES[nameOrAddress]) return FACTORIES[nameOrAddress];
  assert.ok(/^0x[0-9a-fA-F]{40}$/.test(nameOrAddress), `factory ${JSON.stringify(nameOrAddress)}: one of ${Object.keys(FACTORIES).join(", ")} or an address`);
  const known = Object.values(FACTORIES).find((f) => f.address.toLowerCase() === nameOrAddress.toLowerCase());
  return known ?? { kind: "custom", contract: "Create2Factory", address: getAddress(nameOrAddress), runtimeCodehash: FACTORY_RUNTIME_CODEHASH };
}
/** The factories, among `candidates`, that this build's TypeRegistry admits NATIVE rule instances from.
 *  `TypeRegistry.FACTORY` is a constant of the contract (src/types/TypeRegistry.sol): `predictInstance` is
 *  CREATE2(FACTORY, 0, initcode hash) and a described registration reverts `E_INSTANCE` for any other instance. A
 *  constant address is in the runtime as a PUSH20, so the runtime is searched for it. A plan through a factory that
 *  is not admitted can create every contract and can never register its Types (step G21). */
export function registryFactories(candidates) {
  const runtime = artifact("TypeRegistry", { file: UNITS.TypeRegistry }).runtime.toLowerCase();
  return candidates.filter((a) => runtime.includes(`73${a.slice(2).toLowerCase()}`));
}
/** anvil's first default key: a public throwaway, the fixture's owner, declaration key and seed principal. */
export const FIXTURE_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
export const DEFAULTS = { chainId: 31337, realmSalt: h("efs/fixture/realm/1"), executionProfileId: 1 };
/** The release hot-ABI id's name (the suites use the same rule under "efs/ledger-hot/2:test"). The id is LedgerCore's
 *  HOT_ABI_ID immutable, IndexReads' HOT_ABI_ID and the FilesFinalValidator unit's hotAbiId. */
export const HOT_ABI_ID_STRING = "efs/ledger-hot/2";
/** keccak(name ‖ for each ILedgerHot function by selector: selector ‖ keccak(output tuple)) (tools/abi-id.mjs), from the
 *  committed test/snapshots/abi/ILedgerHot.json; `pnpm abi:check` fails when this pin differs from the snapshot. */
export const HOT_ABI_ID = "0xf37d24d0ced96ce84fa2a8dd011fc0594eec8f33e3212c27762b76fc9e469856";
/** ReaderDirectory kind labels (the directory does not interpret them; the strings of test/periphery/ReaderDirectory.t.sol). */
export const READER_KINDS = { lens: h("efs/reader/lens/1"), filesPage: h("efs/reader/files-page/1"), topicMine: h("efs/reader/topic-mine/1"), topicEveryone: h("efs/reader/topic-everyone/1"), topicLookup: h("efs/reader/topic-lookup/1") };
/** The per-schedule storage prices, the single source (docs/GAS-SCHEDULES.md; design §4.2, §10.4): execution gas is what
 *  the GAS opcode sees and EIP-7825's 2^24 cap counts, state gas EIP-8037's second dimension. The Realm's floor prices
 *  are read from here (LIMITS, GLAMSTERDAM_FLOOR); test/vectors/gas-schedules.json mirrors it for the Solidity suites
 *  (test/integration/FloorPrices.t.sol checks KernelDeploy.s1Limits() against it and measures both prices), and
 *  tools/test/gas-schedules.test.mjs fails when the mirror, the docs table or a floor price differs from it. On
 *  Glamsterdam a cold rewrite of an existing slot costs the same execution gas as a fresh slot (EIP-8038).
 *  `hardforks` are the chain rule sets a schedule prices; `txGasCap` is the per-transaction gas limit cap the rules
 *  enforce (EIP-7825, from Osaka), or null where the rules have none: there the planning cap is a parameter, the
 *  chain's own per-transaction limit (its chain file's txGasCap; gas/model.json planning.txGasCapBySchedule).
 *  `shanghai` is a chain that stops at Shanghai (Humanode is one; docs/design/compat-targets.md): Berlin's storage
 *  prices, which are Prague's, no state gas and no EIP-7825 cap. */
export const GAS_SCHEDULES = {
  prague: {
    name: "Prague/Osaka (Fusaka)",
    hardforks: ["prague", "osaka"],
    txGasCap: 16777216,
    freshSlot: { executionGas: 22100, stateGas: 0 },
    rewriteColdSlot: { executionGas: 5000 },
    codeDepositPerByte: { executionGas: 200, stateGas: 0 },
    newAccount: { executionGas: 25000, stateGas: 0 },
  },
  amsterdam: {
    name: "Glamsterdam (EIP-8037 + EIP-8038, with EIP-7954 and EIP-7997)",
    hardforks: ["amsterdam"],
    txGasCap: 16777216,
    freshSlot: { executionGas: 12100, stateGas: 97920 },
    rewriteColdSlot: { executionGas: 12100 },
    codeDepositPerByte: { executionGas: 0, stateGas: 1530 },
    newAccount: { executionGas: 0, stateGas: 183600 },
  },
  shanghai: {
    name: "Shanghai (Berlin storage prices; no EIP-7825 cap)",
    hardforks: ["shanghai"],
    txGasCap: null,
    freshSlot: { executionGas: 22100, stateGas: 0 },
    rewriteColdSlot: { executionGas: 5000 },
    codeDepositPerByte: { executionGas: 200, stateGas: 0 },
    newAccount: { executionGas: 25000, stateGas: 0 },
  },
};
/** The floor prices of one schedule's Realm (`Limits.floorFreshGas`, `floorRewriteGas`): execution-gas prices only. */
export const floorPrices = (schedule) => ({
  floorFreshGas: GAS_SCHEDULES[schedule].freshSlot.executionGas,
  floorRewriteGas: GAS_SCHEDULES[schedule].rewriteColdSlot.executionGas,
});
/** Capability b0 (src/interfaces/Actions.sol `Capability.NATIVE_GUARD`): a publication may carry a read set. */
export const CAPABILITY_NATIVE_GUARD = 1;
/** test/harness/KernelDeploy.sol s1Limits() — the design's §4.2 values (prague floor prices). */
export const LIMITS = {
  maxActions: 64, maxBody: 8192, maxRefs: 8, maxReadSetPrincipals: 64, maxReadSetPositions: 128, maxWitness: 4096,
  maxTransitionBlocks: 7200, inlineWordMax: 256, witnessRetention: 1, maxBindsPerPublication: 64,
  maxBodyBytesPerPublication: 16384, maxFreshSlotsPerPublication: 600, maxReadIds: 64, maxReadCount: 256,
  ...floorPrices("prague"), kernelTail: 20000,
};
/** test/harness/doubles/IndexDoubles.sol IndexDoubleDefaults.workModel(): work-model formula 3 (docs/WORK-MODEL-V3.md
 *  §3.4), slot counts ×10 and compute, in the struct's field order (the ingress reads the ABI reply as raw words, so the
 *  order is part of the formula). The first-statement, re-bind and later-statement rows are measured per action on both
 *  schedules (test/integration/FloorSplit.t.sol): each slot count is the largest of its class, and compute covers the
 *  dearest whole shape of the class the floor claims (later statements: lists of up to LIST_LENGTH_CLAIM = 1,024
 *  entries per author per place, test/harness/doubles/IndexDoubles.sol). The surcharge is HEAD's (`PURPOSE.HEAD`,
 *  written out here because PURPOSE is declared below): generation 1 keeps `head-authors` for HEAD alone, and the surcharge
 *  rows are that list's measured cost. No release work model exists in src/. */
export const WORK_MODEL = {
  formulaVersion: 3, freshPerPublication: 30, rwPerPublication: 10, freshPerPublishFresh: 6, freshPerPublishExisting: 29,
  rwPerPublish: 46, freshPerRef: 30, freshPerDigestSpec: 10, computeBase: 54000, computePerAction: 8000,
  finalComputeBase: 20000, finalComputePerBind: 7400, finalComputePerPublish: 2800,
  freshPerBindFirst: 55, rwPerBindFirst: 20, computePerBindFirst: 44000,
  freshPerRebind: 20, rwPerRebind: 40, computePerRebind: 42000,
  freshPerBindLater: 30, rwPerBindLater: 50, computePerBindLater: 78000,
  surchargePurpose: h("efs/purpose/head/1"), surchargeFreshFirst: 10, surchargeRwFirst: 10, surchargeComputeFirst: 4500,
  surchargeFreshRebind: 0, surchargeRwRebind: 0, surchargeComputeRebind: 0, surchargeFreshLater: 0, surchargeRwLater: 10, surchargeComputeLater: 10000,
};
/** src/interfaces/Index.sol WORK_MODEL_WORDS and FORMULA_VERSION: the work model's ABI words (one per field) and the
 *  formula the ingress implements. */
export const WORK_MODEL_WORDS = 32;
export const FORMULA_VERSION = 3;
/** The floor prices a Realm on a Glamsterdam (EIP-8037/8038) chain activates: execution-gas prices only, because the GAS
 *  opcode never sees the state-gas reservoir (design §10.4): the regular 12,100 of a fresh slot, never the all-in
 *  ≈ 110,020, and the 12,100 of a cold rewrite (GAS_SCHEDULES). `KernelDeploy.s1Limits()` uses them under
 *  FOUNDRY_PROFILE=amsterdam. The fixture's chains (osaka, prague) use LIMITS. */
export const GLAMSTERDAM_FLOOR = { ...floorPrices("amsterdam"), kernelTail: LIMITS.kernelTail };
/** The floor fields of `Limits` the quote reads (the Realm's prices; `floor.limits` in the gas model). */
export const FLOOR_LIMIT_FIELDS = ["floorFreshGas", "floorRewriteGas", "kernelTail"];

/** One message per field where a release source prices differently from what the chain answers: `fields` the struct's
 *  field names (from the ABI, so a field added on chain is never skipped), `chain` the decoded struct, `sources`
 *  `{name: object}` (the deploy plan's work model, each gas-model floor). A source missing a field, carrying one the
 *  chain does not have, or holding another value fails with the struct and field named. */
export function priceMismatches(struct, fields, chain, sources) {
  const out = [];
  for (const f of fields) if (chain[f] === undefined) out.push(`${struct}.${f}: the chain's reply has no such field`);
  for (const [src, obj] of Object.entries(sources)) {
    if (!obj || typeof obj !== "object") {
      out.push(`${struct}: ${src} has none`);
      continue;
    }
    for (const k of Object.keys(obj)) if (!fields.includes(k)) out.push(`${struct}.${k}: in ${src}, not a field on chain`);
    for (const f of fields) {
      if (chain[f] === undefined) continue;
      if (obj[f] === undefined) out.push(`${struct}.${f}: chain ${chain[f]}, missing from ${src}`);
      else if (BigInt(obj[f]) !== BigInt(chain[f])) out.push(`${struct}.${f}: chain ${chain[f]} != ${src} ${obj[f]}`);
    }
  }
  return out;
}
export const DOM = {
  type: h("efs/type/1"), describedShape: h("efs/described-shape/1"), executionSet: h("efs/execution-set/1"),
  realmOrigin: h("efs/realm-origin/1"), realm: h("efs/realm/1"), record: h("efs/record/1"),
  subject: h("efs/subject/1"), position: h("efs/position/1"), binding: h("efs/binding/1"),
  scope: h("efs/vk/binding-scope/1"),
};
export const PURPOSE = {
  HEAD: h("efs/purpose/head/1"), FOLDER: h("efs/purpose/folder/1"), TAG: h("efs/purpose/tag/1"),
  PROPERTY: h("efs/purpose/property/1"), SAME: h("efs/purpose/same/1"), BROADER: h("efs/purpose/broader/1"),
  // a folder mark (Purpose.CHILD_MARK; tools/folder-mark-vectors.mjs checks the same string)
  CHILD_MARK: h("efs/purpose/child-mark/1"),
};
export const ACTION = { PUBLISH: 1, REUSE: 2, BIND: 3, UNBIND: 4, CREATE: 5, WITHDRAW: 6, RELEASE: 7 };
export const familyId = (name) => h(`efs/family/${name}/1`);
export const POSTING_FAMILIES = ["by-type", "by-author", "backlink", "history", "reference-position", "by-record", "unique-by-type", "scalar", "digest", "role-scope", "place", "place-below", "scope-below", "position-authors", "role-places", "head-authors"];
export const BITMAP_FAMILIES = ["scope", "roster", "live-scope"];
export const IMPLEMENTATION_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
export const ADMIN_SLOT = "0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103";

export const keys = {
  principal: (address) => pad(address.toLowerCase(), { size: 32 }),
  typeId: (shape, refs, ruleId) => keccak256(enc(["bytes32", "bytes32", "bytes32", "bytes32"], [DOM.type, shape, keccak256(enc(["bytes32[]"], [refs])), ruleId])),
  shape: (d) => keccak256(enc(["bytes32", "bytes"], [DOM.describedShape, d])),
  record: (typeId, body) => keccak256(enc(["bytes32", "bytes32", "bytes32"], [DOM.record, typeId, keccak256(body)])),
  subject: (p, salt) => keccak256(enc(["bytes32", "bytes32", "bytes32"], [DOM.subject, p, salt])),
  position: (purpose, subject, role) => keccak256(enc(["bytes32", "bytes32", "bytes32", "bytes32"], [DOM.position, purpose, subject, role])),
  binding: (p, position) => keccak256(enc(["bytes32", "bytes32", "bytes32"], [DOM.binding, p, position])),
  scope: (p, purpose, subject) => keccak256(enc(["bytes32", "bytes32", "bytes32", "bytes32"], [DOM.scope, p, purpose, subject])),
  realmOrigin: (chainId, core, salt) => keccak256(enc(["bytes32", "uint64", "address", "bytes32"], [DOM.realmOrigin, BigInt(chainId), core, salt])),
  realmId: (origin, profile) => keccak256(enc(["bytes32", "bytes32", "uint16"], [DOM.realm, origin, profile])),
};

// ---- artifacts -----------------------------------------------------------------------------------------------------

const cache = new Map();
const astSeen = new Map();
let astIndex;
// The default source is selected at import only when it exists: a tree without out/ (a vendored release directory)
// must still be importable, and `buildPlan({artifacts})` / `--artifacts` select the source before any read.
if (existsSync(DEFAULT_ARTIFACTS)) useArtifacts();
/** <dir>/<File>.sol/<Name>.json, refused when stale against the source on disk (the abi-snapshot rule); in the
 *  release layout <dir>/<Name>.json, refused when its bytes differ from release/release.json. */
export function artifact(name, { file = name, dir = OUT } = {}) {
  assert.ok(dir, `no artifact directory: ${DEFAULT_ARTIFACTS} does not exist (run \`forge build\`, pass --artifacts DIR or set EFS_ARTIFACTS_DIR)`);
  const base = at(dir);
  const key = `${base}/${file}/${name}`;
  if (cache.has(key)) return cache.get(key);
  if (ARTIFACTS_MODE === "release" && base === OUT) {
    const path = join(base, `${name}.json`);
    assert.ok(existsSync(path), `${shown(path)} is missing (the release artifacts are written by tools/release.mjs)`);
    const r = JSON.parse(readFileSync(path, "utf8"));
    assert.equal(r.schema, "efs-artifact/1", `${shown(path)}: not an efs-artifact/1 document`);
    const u = RELEASE_UNITS?.[name];
    if (RELEASE_UNITS) {
      assert.ok(u, `${shown(path)}: release/release.json has no unit ${name}`);
      assert.equal(keccak256(r.deployedBytecode), u.runtimeHash, `${shown(path)}: runtime differs from release/release.json`);
      assert.equal(keccak256(r.bytecode), u.initcodeHash, `${shown(path)}: creation code differs from release/release.json`);
    }
    const refs = Object.fromEntries((r.immutables ?? []).map((i) => [i.name, i.offsets.map((start) => ({ start, length: 32 }))]));
    const out = { name, source: r.source, abi: r.abi, bytecode: r.bytecode, runtime: r.deployedBytecode, refs, immutables: r.immutables ?? [], settings: null, compiler: null, ast: null };
    cache.set(key, out);
    return out;
  }
  const path = join(base, `${file}.sol`, `${name}.json`);
  assert.ok(existsSync(path), `${shown(path)} is missing: run \`forge build\` first (or point EFS_ARTIFACTS_DIR at a build)`);
  const a = JSON.parse(readFileSync(path, "utf8"));
  const [source, target] = Object.entries(a.metadata.settings.compilationTarget)[0];
  assert.equal(target, name, `${path}: compilation target ${target}`);
  const srcPath = join(SOURCE_ROOT, source);
  assert.ok(existsSync(srcPath), `${shown(path)}: its source ${shown(srcPath)} is missing`);
  const text = readFileSync(srcPath);
  assert.equal(a.metadata.sources[source].keccak256, keccak256(text), `${shown(path)} was built from a different ${source}: run \`forge build\`, or run the fixture from a snapshot (tools/artifacts-snapshot.mjs, EFS_ARTIFACTS_DIR)`);
  const out = { name, source, abi: a.abi, bytecode: a.bytecode.object, runtime: a.deployedBytecode.object, refs: a.deployedBytecode.immutableReferences ?? {}, settings: a.metadata.settings, compiler: a.metadata.compiler, ast: a.ast };
  cache.set(key, out);
  return out;
}

/** The release units (design §3.1) with their artifact file names. */
export const UNITS = {
  LedgerIngress: "LedgerIngress", LedgerApply: "LedgerApply", LedgerControl: "LedgerControl", LedgerCore: "LedgerCore",
  LedgerReads: "LedgerReads", LedgerViews: "LedgerViews", DescriptorStore: "DescriptorStore", IndexReplayDecoder: "IndexReplayDecoder",
  ReaderDirectory: "ReaderDirectory", TypeRegistry: "TypeRegistry", RealmGenesis: "RealmGenesis", RealmController: "RealmController",
  PostingStore: "PostingStore", BitmapStore: "BitmapStore", IndexReads: "IndexReads", RealmIndex: "RealmIndex", FilesFinalValidator: "FilesFinalValidator",
  FilesRootRule: "FilesRootRule", FilesChildRule: "FilesChildRule", FilesDirectoryRule: "FilesDirectoryRule", FilesNameRule: "FilesNameRule",
  FilesBytesRule: "FilesBytesRule", FilesContentRule: "FilesContentRule", FilesExternalContentRule: "FilesExternalContentRule",
  DirectoryAliasRule: "DirectoryAliasRule", RealmNoticeRule: "RealmNoticeRule", RefuseAllPolicy: "RefuseAllPolicy",
  TransparentUpgradeableProxy: "TransparentUpgradeableProxy", ProxyAdmin: "ProxyAdmin", LensReader: "LensReader", FilesPageReader: "FilesPageReader", TopicMineReader: "TopicMineReader", TopicEveryoneReader: "TopicEveryoneReader", TopicLookupReader: "TopicLookupReader",
  FilesSpanRule: "FilesSpanRule", KeysView: "KeysView", EfsWeb3Content: "EfsWeb3Content", EfsWeb3Gateway: "EfsWeb3Gateway",
  TopicWordRule: "TopicWordRule", TopicRule: "TopicRule", TextRule: "TextRule",
  // not created at genesis: the one-shot deployer of a later index generation with a fresh store (efs-upgrade --swap
  // index), so a network upgrade can take its code from the committed artifacts like every other contract
  IndexDeployer: "IndexDeployer",
};

// ---- immutables: names → offsets ------------------------------------------------------------------------------------

function astNames() {
  if (astIndex) return astIndex;
  astIndex = new Map();
  const walk = (n) => {
    if (Array.isArray(n)) return n.forEach(walk);
    if (!n || typeof n !== "object") return;
    if (n.nodeType === "VariableDeclaration" && n.mutability === "immutable") astIndex.set(String(n.id), n.name);
    for (const v of Object.values(n)) walk(v);
  };
  const scan = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) { if (!["build-info", "release-ast", "closure"].includes(e.name)) scan(join(dir, e.name)); }
      else if (e.name.endsWith(".json") && e.name !== SNAPSHOT_FILE) walk(JSON.parse(readFileSync(join(dir, e.name), "utf8")).ast);
    }
  };
  scan(AST_OUT);
  return astIndex;
}

/** Whether the AST build has this unit with its AST (a build without `--ast` has the artifact but no tree). */
export function hasAst(name) {
  const path = join(AST_OUT, `${UNITS[name]}.sol`, `${name}.json`);
  if (!astSeen.has(path)) astSeen.set(path, existsSync(path) && !!JSON.parse(readFileSync(path, "utf8")).ast);
  return astSeen.get(path);
}

/** `[{name, offsets}]` for a unit: from a snapshot's manifest, from the AST build (bytecode-checked against the
 *  identity build) or from release/release.json. */
export function immutableLayout(name) {
  const a = artifact(name, { file: UNITS[name] });
  if (Object.keys(a.refs).length === 0) return [];
  if (ARTIFACTS_MODE === "release") return a.immutables;
  if (SNAPSHOT?.immutables?.[name]) return SNAPSHOT.immutables[name];
  if (hasAst(name)) {
    const b = artifact(name, { file: UNITS[name], dir: AST_OUT });
    assert.equal(b.runtime, a.runtime, `${name}: the AST build's runtime differs from the identity build's (not reproducible)`);
    assert.equal(b.bytecode, a.bytecode, `${name}: the AST build's creation code differs from the identity build's`);
    const names = astNames();
    const layout = Object.entries(b.refs).map(([id, refs]) => {
      assert.ok(names.has(id), `${name}: immutable AST id ${id} not found in ${AST_OUT}`);
      return { name: names.get(id), offsets: refs.map((r) => (assert.equal(r.length, 32), r.start)).sort((x, y) => x - y) };
    }).sort((x, y) => (x.name < y.name ? -1 : 1));
    const fromIdentity = Object.values(a.refs).map((refs) => refs.map((r) => r.start).sort((x, y) => x - y).join(",")).sort();
    assert.deepEqual(layout.map((l) => l.offsets.join(",")).sort(), fromIdentity, `${name}: immutable offsets differ between the builds`);
    return layout;
  }
  const rel = join(root, "release/release.json");
  assert.ok(existsSync(rel), `${name} has immutables: build ${AST_OUT} (see tools/RELEASE.md) or provide release/release.json`);
  const unit = releaseUnitsOf(JSON.parse(readFileSync(rel, "utf8")), ARTIFACTS_TARGET)?.[name];
  assert.ok(unit?.immutables, `release/release.json has no immutable layout for ${name}${ARTIFACTS_TARGET ? ` (target ${ARTIFACTS_TARGET})` : ""}`);
  // the names are the manifest's; the offsets must still be this build's
  const offsets = (groups) => groups.map((g) => g.join(",")).sort();
  assert.deepEqual(offsets(unit.immutables.map((i) => i.offsets)), offsets(Object.values(a.refs).map((refs) => refs.map((r) => r.start).sort((x, y) => x - y))), `${name}: release/release.json immutable offsets differ from the build's (run \`pnpm run release\` with the AST build)`);
  return unit.immutables;
}

/** The runtime the constructor will leave: the artifact's deployed bytecode with every immutable filled. */
export function runtimeOf(name, values = {}) {
  const a = artifact(name, { file: UNITS[name] });
  const layout = immutableLayout(name);
  const bytes = Buffer.from(a.runtime.slice(2), "hex");
  const seen = new Set();
  for (const { name: imm, offsets } of layout) {
    assert.ok(imm in values, `${name}: no value for immutable ${imm}`);
    const v = values[imm];
    const word = Buffer.from(pad(typeof v === "string" ? v.toLowerCase() : toHex(v), { size: 32 }).slice(2), "hex");
    for (const o of offsets) word.copy(bytes, o);
    seen.add(imm);
  }
  for (const k of Object.keys(values)) assert.ok(seen.has(k), `${name}: immutable ${k} has no runtime reference`);
  return `0x${bytes.toString("hex")}`;
}

// ---- the Files and Topics profiles: a JS twin of src/profiles/FilesTypes.sol and TopicTypes.sol ----------------------

export const T = { ROOT: 0, CHILD: 1, DIRECTORY: 2, NAME: 3, BYTES: 4, CONTENT: 5, EXTERNAL: 6, ALIAS: 7, NOTICE: 8, SPAN: 9, TOPIC_WORD: 10, TOPIC: 11, TEXT: 12 };
export const TYPE_NAMES = ["files-root/1", "files-child/1", "files-directory/1", "files-name/3", "files-bytes/1", "files-content/1", "files-external/1", "directory-alias/1", "realm-notice/1", "files-span/1", "topic-word/1", "topic/1", "text/1"];
export const RULES = ["FilesRootRule", "FilesChildRule", "FilesDirectoryRule", "FilesNameRule", "FilesBytesRule", "FilesContentRule", "FilesExternalContentRule", "DirectoryAliasRule", "RealmNoticeRule", "FilesSpanRule", "TopicWordRule", "TopicRule", "TextRule"];
const NAMESPACE = h("efs/files/1");
const TOPICS_NAMESPACE = h("efs/topics/1");
const FIELD_TOPIC_PARENT = h("efs/topics/field/parent/1");
const FIELD_TOPIC_WORD = h("efs/topics/field/word/1");
const SEMANTIC_PARENT_TOPIC = h("efs/topics/semantic/parent-topic/1");
const SEMANTIC_WORD_PAGE = h("efs/topics/semantic/word-page/1");
const FIELD_PARENT = h("efs/files/field/parent/1");
const FIELD_BYTES = h("efs/files/field/bytes/1");
const FIELD_LEFT = h("efs/files/field/left/1");
const FIELD_RIGHT = h("efs/files/field/right/1");
const SEMANTIC_REVISION = h("efs/files/semantic/parent-revision/1");
const SEMANTIC_CARRIER = h("efs/files/semantic/bytes-carrier/1");
const SEMANTIC_SPAN_CHILD = h("efs/files/semantic/span-child/1");
/** `refTypes` sentinel: any Type. */
const REF_ANY = ZERO;
const refField = (id, semantic, ref) => encodePacked(["bytes32", "bytes32", "uint8", "uint8", "uint16", "uint256", "uint256", "bytes32"], [id, semantic, 1, 0, 32, 0n, 0n, ref]);
/** FilesTypes.*Spec() and TopicTypes.*Spec(), byte for byte: description, dependencyClass, refHeaderWords, the REF32
 *  field rows as [id, semantic, ref(ids)] (fieldCount = rows; refTypes = each row's ref, in order), the namespace
 *  (efs/files/1 unless named) and header byte 133, the `flags` byte (0 unless named; bit 0 is TYPE_FLAG_EMITS_BODY:
 *  the kernel logs a fresh body of at most 256 bytes in `Body`). */
const SPECS = [
  { description: "abi.encode(fileSubject, form) || rest; the first revision of a created file subject; form 0 rest is the file bytes, form 1 rest is one word naming a files-content/1 or files-external/1 record", dependencyClass: 2, refHeaderWords: 1, fields: [] },
  { description: "abi.encode(parentRecord, fileSubject, form) || rest; parent is files-root/1 or files-child/1 of the same file; form 0 rest is the file bytes, form 1 rest is one word naming a files-content/1 or files-external/1 record", dependencyClass: 2, refHeaderWords: 2, fields: [[FIELD_PARENT, SEMANTIC_REVISION, () => REF_ANY]] },
  { description: "abi.encode(bytes32 creatorPrincipal, bytes32 salt); a folder is this record, admitted only when the publishing principal is the creator word and the salt is nonzero", dependencyClass: 1, refHeaderWords: 1, fields: [] },
  { description: "raw UTF-8 name, 1-255 bytes, well-formed, byte-exact, case-sensitive; refused: / \\ # ? % < > \" | : * ; (URI syntax, and delimiters kept free for EFS URLs), control characters (no URI holds one), the line breaks U+2028 and U+2029 (a name is one line), noncharacters (never characters), the whole names . and .. (URL dot-segments), a ~efs prefix (reserved)", dependencyClass: 1, refHeaderWords: 1, fields: [], flags: 1 },
  { description: "sha256(payload) || payload; one chunk, bounded only by the Realm maxBody; the empty payload is the remote sentinel", dependencyClass: 1, refHeaderWords: 1, fields: [] },
  { description: "[bytesRef, version, carrier, hashAlg, length, sha256, cipher, nonce12, plaintextLength, plaintextSHA256OrZero] || media, the media type being the rest of the body after 320 bytes; carrier 0 one files-bytes/1 record, 1 the remote sentinel, 2 a files-span/1 root; lengths below 2^64; media empty (unknown) or a lowercase RFC 6838 type/subtype with optional ;parameters, at most 255 bytes", dependencyClass: 1, refHeaderWords: 3, fields: [[FIELD_BYTES, SEMANTIC_CARRIER, () => REF_ANY]] },
  { description: "[bytesRef (the empty sentinel), version 2, carrier 2, hashAlg 1, length, sha256, locatorLength] || locator || media; a URI of 1-2048 printable ASCII bytes with an RFC 3986 scheme, no scheme allowlist; media as files-content/1, the rest of the body", dependencyClass: 1, refHeaderWords: 1, fields: [[FIELD_BYTES, SEMANTIC_CARRIER, (ids) => ids[T.BYTES]]] },
  { description: "abi.encode(targetObjectId, kind); kind 1 a files-directory/1 record, 2 a created file subject", dependencyClass: 2, refHeaderWords: 1, fields: [] },
  { description: "abi.encode(bytes32 kind, uint256 revision, bytes note); kind frozen | successor | migration", dependencyClass: 2, refHeaderWords: 1, fields: [] },
  { description: "abi.encode(left, right, length); each child a files-bytes/1 record with a nonempty payload or a files-span/1 record; length is the sum of the children payload lengths, below 2^64", dependencyClass: 1, refHeaderWords: 3, fields: [[FIELD_LEFT, SEMANTIC_SPAN_CHILD, () => REF_ANY], [FIELD_RIGHT, SEMANTIC_SPAN_CHILD, () => REF_ANY]] },
  { description: "a word's page and the root-level topic /<word>: 1-255 bytes of NFC UTF-8; ASCII only a-z 0-9 - _ .; no leading - or trailing .; not 0x plus 40 lowercase hex digits; pinned rule defines Unicode exclusions and joiner/tag contexts", dependencyClass: 1, refHeaderWords: 1, fields: [], namespace: TOPICS_NAMESPACE,
    flags: 1 }, // TYPE_FLAG_EMITS_BODY
  { description: "abi.encode(parent, wordPage); a path of two or more words; parent is a topic/1 or topic-word/1 record, wordPage a topic-word/1 record", dependencyClass: 1, refHeaderWords: 1, fields: [[FIELD_TOPIC_PARENT, SEMANTIC_PARENT_TOPIC, () => REF_ANY], [FIELD_TOPIC_WORD, SEMANTIC_WORD_PAGE, (ids) => ids[T.TOPIC_WORD]]], namespace: TOPICS_NAMESPACE,
    flags: 1 }, // TYPE_FLAG_EMITS_BODY
  { description: "a short display string, one line: 1-255 bytes of well-formed UTF-8, every code point an RFC 9839 Unicode Assignable, less the four line breaks LF, CR, U+2028 and U+2029: no control but tab, no line break, no noncharacter; everything else is kept as written", dependencyClass: 1, refHeaderWords: 1, fields: [], namespace: TOPICS_NAMESPACE,
    flags: 1 }, // TYPE_FLAG_EMITS_BODY
];
/** The rules' constructor arguments (sibling Type ids) and the dependency order they force (FilesTypes). */
const RULE_ARGS = {
  [T.SPAN]: (ids) => [ids[T.BYTES]], [T.CONTENT]: (ids) => [ids[T.BYTES], ids[T.SPAN]], [T.ROOT]: (ids) => [ids[T.CONTENT], ids[T.EXTERNAL]],
  [T.CHILD]: (ids) => [ids[T.ROOT], ids[T.CONTENT], ids[T.EXTERNAL]], [T.ALIAS]: (ids) => [ids[T.DIRECTORY]],
  [T.TOPIC]: (ids) => [ids[T.TOPIC_WORD]],
};
export const RULE_ORDER = [T.BYTES, T.SPAN, T.CONTENT, T.EXTERNAL, T.ROOT, T.CHILD, T.DIRECTORY, T.NAME, T.NOTICE, T.ALIAS, T.TOPIC_WORD, T.TOPIC, T.TEXT];
/** FilesFinalValidator's constructor arguments, in order (also the order of its identity). */
export const validatorArgs = (ids) => [ids[T.NAME], ids[T.DIRECTORY], ids[T.ROOT], ids[T.CHILD], ids[T.TOPIC], ids[T.TOPIC_WORD]];
/** FilesFinalValidator.identity(): keccak(abi.encode(keccak("efs/unit/files-final/2"), ...validatorArgs)). */
export const validatorIdentityOf = (ids) => keccak256(enc(["bytes32", "bytes32", "bytes32", "bytes32", "bytes32", "bytes32", "bytes32"], [h("efs/unit/files-final/2"), ...validatorArgs(ids)]));

/** FilesTypes.encode (TopicTypes.encode for the Topics namespace): the codec-1 bytes of a NATIVE descriptor (design
 *  §9.2 offsets). */
export function descriptor(t, key, ruleCodehash, initcodeHash, ids) {
  const s = SPECS[t];
  const name = stringToHex(TYPE_NAMES[t]);
  const description = stringToHex(s.description);
  const fields = s.fields.length ? concat(s.fields.map(([id, sem, ref]) => refField(id, sem, ref(ids)))) : "0x";
  const header = encodePacked(
    ["uint8", "uint8", "uint8", "uint8", "uint8", "uint8", "uint8", "uint8", "uint24", "uint8", "uint8", "uint8", "address", "bytes32", "bytes32", "bytes32", "uint16", "uint8", "uint8"],
    [1, 0, 3, s.fields.length, 1, s.dependencyClass, 1, 1, 0, 0, 0, size(name), key, s.namespace ?? NAMESPACE, ruleCodehash, initcodeHash, size(description), s.refHeaderWords, s.flags ?? 0],
  );
  assert.equal(size(header), 134);
  return concat([header, name, description, fields]);
}
export const refTypesOf = (t, ids) => SPECS[t].fields.map(([, , ref]) => ref(ids));

export { declarationDigest };
export async function declare(typeId, privateKey) {
  const s = await sign({ hash: declarationDigest(typeId), privateKey });
  return concat([s.r, s.s, toHex(Number(s.v), { size: 1 })]);
}

/**
 * The thirteen Types this source and the current artifacts give for a declaring key: everything an id depends on, and
 * nothing else (no factory, chain, salt or owner). In TYPE_NAMES' order; each row's `args` are its rule's constructor
 * arguments, the ids of the Types before it in RULE_ORDER.
 */
export function deriveTypes(declarationKey) {
  const ids = new Array(TYPE_NAMES.length);
  const out = new Array(TYPE_NAMES.length);
  for (const t of RULE_ORDER) {
    const args = RULE_ARGS[t] ? RULE_ARGS[t](ids) : [];
    const ruleCodehash = keccak256(runtimeOf(RULES[t]));
    const ruleInitcodeHash = keccak256(deployData(RULES[t], args));
    const d = descriptor(t, declarationKey, ruleCodehash, ruleInitcodeHash, ids);
    const refTypes = refTypesOf(t, ids);
    const shape = keys.shape(d);
    ids[t] = keys.typeId(shape, refTypes, ruleCodehash);
    out[t] = { type: TYPE_NAMES[t], typeId: ids[t], rule: RULES[t], args, ruleCodehash, ruleInitcodeHash, refTypes, shape, descriptor: d };
  }
  return out;
}

// ---- ABI-typed hashing ---------------------------------------------------------------------------------------------

const fnInputs = (abi, name) => abi.find((i) => i.type === "function" && i.name === name).inputs;
const ctorInputs = (abi) => abi.find((i) => i.type === "constructor").inputs;
const component = (params, name) => params.find((p) => p.name === name);

export function limitsProfileId(limits) {
  const limitsParam = component(fnInputs(artifact("RealmGenesis").abi, "run"), "limits");
  return keccak256(encodeAbiParameters([limitsParam], [limits]));
}
export function domainSeparator(chainId, ledger) {
  return keccak256(enc(["bytes32", "bytes32", "bytes32", "uint256", "address"], [h("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"), h("EFS"), h("1"), BigInt(chainId), ledger]));
}
/** Design §8.1, exactly as LedgerControl._activate (and test/harness/ExecutionSets.sol) computes it. */
export function executionSet(set, ledger) {
  const setParam = fnInputs(artifact("RealmController").abi, "activate")[0];
  const componentsParam = component(setParam.components, "components");
  return keccak256(encodeAbiParameters(
    [{ type: "bytes32" }, { type: "bytes32" }, { type: "bytes32" }, componentsParam, { type: "uint256" }, { type: "uint16" }, { type: "uint16" }, { type: "uint64" }, { type: "bytes32" }],
    [DOM.executionSet, set.layoutId, domainSeparator(set.acceptedChainId, ledger), set.components, BigInt(set.revision), set.executionProfileId, set.capabilities, BigInt(set.acceptedChainId), limitsProfileId(set.limits)],
  ));
}
/** RealmIndex's MANIFEST_HASH: keccak(abi.encode(MANIFEST_HEADER, families, units, specs, work, PHYSICAL, CALLBACK, reads,
 *  readsCodehash)), the first seven being IndexReads.manifest() and the last two RealmIndex.readsContract(). */
export function manifestHash(families, units, specs, work, reads, readsCodehash) {
  const ir = artifact("IndexReads").abi;
  const out = ir.find((i) => i.name === "manifest").outputs;
  return keccak256(encodeAbiParameters(
    [{ type: "bytes32" }, component(out, "families"), component(out, "units"), component(out, "specs"), component(out, "work"), { type: "bytes32" }, { type: "bytes32" }, { type: "address" }, { type: "bytes32" }],
    [MANIFEST_HEADER, families, units, specs, work, MANIFEST_PROFILES.physical, MANIFEST_PROFILES.callback, reads, readsCodehash],
  ));
}
/** The data contract `RealmIndex` creates to serve `workModel()` (its first CREATE, nonce 1): one STOP byte, then
 *  `abi.encode(work)`; its address and codehash are the index's `WORK` and `WORK_CODEHASH` immutables. */
export function workModelHolder(index, work) {
  const out = artifact("IndexReads").abi.find((i) => i.name === "manifest").outputs;
  const code = concat(["0x00", encodeAbiParameters([component(out, "work")], [work])]);
  return { address: createAt(index, 1), codehash: keccak256(code), bytes: size(code) };
}
export const MANIFEST_HEADER = h("efs/index-manifest/2");
export const MANIFEST_PROFILES = {
  physical: h("efs/index-layout/1:stores:inline-singleton:five-u48:live-bits-in-head"),
  callback: h("efs/index-callback/4:ordered-prefix:static-final:effect-24:refs"),
};
/** IndexReads' constructor `_declare` table: (name, kind, universe, shape, liveSemantics, store, fromAdmission). */
/** What a generation files under a family of `kind` (IndexReads._recipe): the kind, then every word and constructor
 *  value that decides which entries the fold appends there (the purposes of the first-statement lists, the topic
 *  Types of the two roll-ups, the digest specs in order). A later generation carries a store only when the live one
 *  declares the same recipe. `parts` is `{ specs, topicType, topicWordType }`. */
/** The folder mark's purpose word (Purpose.CHILD_MARK), from PURPOSE: the seven words the gas planner prices. */
const CHILD_MARK = PURPOSE.CHILD_MARK;
const SPEC_TUPLE = { type: "tuple[]", components: [{ name: "typeId", type: "bytes32" }, { name: "wordIndex", type: "uint8" }, { name: "algorithm", type: "uint8" }] };
export const familyRecipe = (kind, parts) => {
  const r = keccak256(encodePacked(["string", "uint8"], ["efs/family-recipe/", kind]));
  const words = (...w) => keccak256(enc(["bytes32", ...w.map(() => "bytes32")], [r, ...w]));
  if (kind === 6 || kind === 20) return words(PURPOSE.TAG, PURPOSE.FOLDER, CHILD_MARK);
  if (kind === 7 || kind === 19) return words(PURPOSE.TAG, parts.topicType, parts.topicWordType);
  if (kind === 15) return keccak256(encodeAbiParameters([{ type: "bytes32" }, SPEC_TUPLE], [r, parts.specs]));
  if (kind === 21) return words(PURPOSE.TAG);
  if (kind === 22) return words(PURPOSE.HEAD);
  return r;
};
const FAMILY_TABLE = [
  ["by-type", 1, 1, 1, 2, "posting", 1n], ["by-author", 4, 2, 1, 2, "posting", 1n], ["backlink", 5, 4, 1, 3, "posting", 1n],
  ["history", 8, 3, 1, 1, "posting", 1n], ["scope", 10, 3, 1, 1, "bitmap", 1n], ["reference-position", 11, 1, 1, 1, "posting", 1n],
  ["by-record", 12, 5, 1, 2, "posting", 1n], ["unique-by-type", 13, 1, 1, 1, "posting", 1n], ["scalar", 14, 1, 1, 1, "posting", 1n],
  ["digest", 15, 5, 1, 1, "posting", 1n], ["role-scope", 16, 3, 1, 1, "posting", 1n], ["roster", 17, 3, 2, 2, "bitmap", 2n ** 64n - 1n],
  ["live-scope", 18, 3, 2, 2, "bitmap", 1n],
  // the first-statement lists (design §10.2); the two topic roll-ups are maintained because the Topics Types are in the release
  ["place", 6, 3, 1, 4, "posting", 1n], ["place-below", 7, 3, 1, 4, "posting", 1n], ["scope-below", 19, 3, 1, 1, "posting", 1n],
  ["position-authors", 20, 3, 1, 3, "posting", 1n], ["role-places", 21, 4, 1, 1, "posting", 1n],
  // everyone's versions of a file (QUESTIONS Q52, ruled 2026-11-26), its own family so a later generation can drop it
  ["head-authors", 22, 3, 1, 3, "posting", 1n],
];

// ---- the plan ------------------------------------------------------------------------------------------------------

const SALT0 = ZERO;
const create2From = (factory) => (initcode) => getContractAddress({ opcode: "CREATE2", from: factory, salt: SALT0, bytecode: initcode });
const createAt = (from, nonce) => getContractAddress({ opcode: "CREATE", from, nonce: BigInt(nonce) });
/** The initcode of a release unit: its creation bytecode, then its constructor arguments. */
export const deployData = (name, args = []) => {
  const a = artifact(name, { file: UNITS[name] });
  return args.length ? encodeDeployData({ abi: a.abi, bytecode: a.bytecode, args }) : a.bytecode;
};

/**
 * Builds the whole plan offline. Every step names its kind, the address it produces, the initcode hash it is
 * created from, its arguments and the post-check `verify` runs. Nothing here reads a chain.
 */
let planQueue = Promise.resolve();
/** `artifacts` selects the artifact source for this plan (default DEFAULT_ARTIFACTS); calls are serialized, because
 *  the source is module state. The result's `local` (excluded from planDocument) carries the ABIs and the other
 *  artifact facts a consumer needs after the plan, so nothing later depends on which source is current. */
/** A store's family set as its immutables F0.. (zero beyond the set; PostingStore has 17 slots, BitmapStore 4). */
export const familySlots = (names, capacity) => Object.fromEntries(Array.from({ length: capacity }, (_, i) => [`F${i}`, i < names.length ? familyId(names[i]) : ZERO]));

/** What genesis and a later generation share of one index generation (docs/DESIGN.md §10.1): the unit list
 *  (FilesFinalValidator, purposeFilter FOLDER), the two Files digest specs, the family table over the two stores, and
 *  the constructor arguments and immutables of its two contracts. `posting`, `bitmap` and `validator` are
 *  `{ address, runtimeCodehash }`. `liveCopy` is the live index's manifest preimage (IIndexReads.liveManifestCopy):
 *  "0x" at genesis, where the reads contract holds no data contract; otherwise the reads contract creates one first
 *  (its nonce 1) holding one STOP byte and the copy. BUILT_HOOKS is 0: no fold hook is built from history. */
export function indexParts({ ledger, decoder, posting, bitmap, ids, validator, liveCopy = "0x" }) {
  const units = [{ foldHook: zeroAddress, foldCodehash: ZERO, finalHook: validator.address, finalCodehash: validator.runtimeCodehash, familyIds: [], purposeFilter: PURPOSE.FOLDER, hotAbiId: HOT_ABI_ID, identity: validatorIdentityOf(ids) }];
  const specs = [{ typeId: ids[T.CONTENT], wordIndex: 5, algorithm: 1 }, { typeId: ids[T.EXTERNAL], wordIndex: 5, algorithm: 1 }];
  const recipeParts = { specs, topicType: ids[T.TOPIC], topicWordType: ids[T.TOPIC_WORD] };
  const families = FAMILY_TABLE.map(([n, kind, universe, shape, live, s, from]) => ({
    familyId: familyId(n), kind, universe, shape, mandatory: from === 1n, liveSemantics: live, recipe: familyRecipe(kind, recipeParts),
    fromAdmission: from, store: s === "posting" ? posting.address : bitmap.address, storeCodehash: s === "posting" ? posting.runtimeCodehash : bitmap.runtimeCodehash,
  }));
  const F = Object.fromEntries(FAMILY_TABLE.map(([n]) => [`F_${n.toUpperCase().replace(/-/g, "_")}`, familyId(n)]));
  const topicTypes = { TOPIC_TYPE: ids[T.TOPIC], TOPIC_WORD_TYPE: ids[T.TOPIC_WORD] };
  const readsArgs = [ledger, HOT_ABI_ID, posting.address, bitmap.address, units, specs, WORK_MODEL, topicTypes.TOPIC_TYPE, topicTypes.TOPIC_WORD_TYPE, liveCopy];
  const copy = size(liveCopy) === 0 ? null : keccak256(concat(["0x00", liveCopy]));
  const readsImmutables = (self) => ({
    LEDGER: ledger, HOT_ABI_ID, POSTING: posting.address, BITMAP: bitmap.address, F_BY_RECORD: F.F_BY_RECORD, F_DIGEST: F.F_DIGEST,
    LIVE_COPY: copy === null ? zeroAddress : createAt(self, 1), LIVE_COPY_CODEHASH: copy ?? ZERO, ...topicTypes,
  });
  /** The generation over a reads contract `{ address, runtimeCodehash }`: its manifest hash, arguments and immutables. */
  const generation = (reads) => {
    const mHash = manifestHash(families, units, specs, WORK_MODEL, reads.address, reads.runtimeCodehash);
    const imm = { LEDGER: ledger, DECODER: decoder, POSTING: posting.address, BITMAP: bitmap.address, READS: reads.address, READS_CODEHASH: reads.runtimeCodehash, MANIFEST_HASH: mHash, BUILT_HOOKS: ZERO, TOPIC_T: topicTypes.TOPIC_TYPE, WORD_T: topicTypes.TOPIC_WORD_TYPE, ...F };
    const referenced = new Set(immutableLayout("RealmIndex").map((l) => l.name));
    // the index creates the data contract that serves its work model (its WORK and WORK_CODEHASH immutables)
    const immutables = (self) => {
      const holder = workModelHolder(self, WORK_MODEL);
      return Object.fromEntries(Object.entries({ ...imm, WORK: holder.address, WORK_CODEHASH: holder.codehash }).filter(([k]) => referenced.has(k)));
    };
    return { manifestHash: mHash, args: [ledger, decoder, reads.address], immutables };
  };
  return { units, specs, families, readsArgs, readsImmutables, generation };
}

export function buildPlan(opts = {}) {
  return withArtifacts(opts.artifacts, () => computePlan(opts));
}
function withArtifacts(artifacts, fn) {
  const run = planQueue.then(() => {
    useArtifacts(artifacts ?? DEFAULT_ARTIFACTS);
    return fn();
  });
  planQueue = run.catch(() => {});
  return run;
}

/**
 * The check of a Type declarations file (tools/type-declarations.mjs) against this source and an artifact source, on
 * its own: it takes no key, owner, factory, chain or RPC, so a deploy tool runs it before it touches any of them.
 * `text` is the file's bytes, or `path` names it; `name` is what a refusal calls it. Returns the parsed file ({text, sha256, declarationKey, types}); throws
 * a DECLARATION_* FixtureError.
 */
export function preflightDeclarations({ text = null, path = null, artifacts = undefined, name = path ?? "the Type declarations file" } = {}) {
  const file = parseDeclarations(text ?? readDeclarationsText(path), { name, typeNames: TYPE_NAMES });
  return withArtifacts(artifacts, () => matchesSource(file, name));
}
const matchesSource = (file, name) => checkDeclarations(file, { expected: deriveTypes(file.declarationKey), order: RULE_ORDER, name, build: `${shown(OUT)} (${ARTIFACTS_TARGET ?? "unknown"} target)` });

/** The line an operator reads about a plan's Types: whose set it reuses, or, when it signs its own, how many of its
 *  ids are the release's. It only informs: no plan byte depends on it. */
export function typesLine(plan, declarations = null) {
  if (declarations) return setLine(declarations);
  const path = join(root, DECLARATIONS_FILE);
  return ownTypesLine(Object.fromEntries(plan.profile.map((p) => [p.type, p.typeId])), existsSync(path) ? readFileSync(path, "utf8") : null);
}

/** `factory`: the CREATE2 factory every address follows from (a key of FACTORIES or an address; default Arachnid's).
 *  `floorSchedule`: the key of GAS_SCHEDULES whose floor prices the Realm activates with (default "prague", which is
 *  LIMITS; "amsterdam" for a Glamsterdam chain, GLAMSTERDAM_FLOOR). `key` signs the declarations and its address is
 *  the owner, the declaration key and the seed principal. The defaults give the committed deploy/<target>/plan.json.
 *  `key: null` with `owner` (an address) is a plan nobody can send, for a dry run without the key: every address
 *  that follows from the owner is right, but the thirteen declaration signatures are placeholders (65 zero bytes), so
 *  the descriptor blobs' addresses (G11) and the registrations that name them (G21) are not the real ones
 *  (`local.unsigned` is true).
 *  `declarations`: the bytes of a Type declarations file (tools/type-declarations.mjs). The plan then installs those
 *  Types: the file's key is the declaration key and its signatures are used, and the owner stays the owner, the
 *  controller and the author of the seed. The file is checked whole, here too. Such a plan is complete without a key. */
async function computePlan({ chainId = DEFAULTS.chainId, realmSalt = DEFAULTS.realmSalt, key = FIXTURE_KEY, owner: ownerOnly = null, factory = FACTORY.address, floorSchedule = "prague", declarations = null } = {}) {
  assert.ok(key !== null || /^0x[0-9a-fA-F]{40}$/.test(ownerOnly ?? ""), "a plan without a key needs `owner`");
  const owner = key === null ? getAddress(ownerOnly) : privateKeyToAccount(key).address;
  assert.ok(key === null || ownerOnly === null || getAddress(ownerOnly) === owner, "`owner` must be the key's address");
  const file = declarations === null ? null : await matchesSource(parseDeclarations(declarations, { name: "the Type declarations file", typeNames: TYPE_NAMES }), "the Type declarations file");
  const declarationKey = file ? file.declarationKey : owner;
  const FAC = factoryOf(factory);
  const create2 = create2From(FAC.address);
  assert.ok(GAS_SCHEDULES[floorSchedule], `floorSchedule ${JSON.stringify(floorSchedule)}: one of ${Object.keys(GAS_SCHEDULES).join(", ")}`);
  const limits = floorSchedule === "prague" ? LIMITS : { ...LIMITS, ...floorPrices(floorSchedule) };
  const steps = [];
  const units = {};
  const add = (id, name, args, immutables, extra = {}) => {
    const initcode = deployData(name, args);
    const address = create2(initcode);
    const runtime = runtimeOf(name, typeof immutables === "function" ? immutables(address) : immutables);
    const entry = { id, kind: "CREATE2", contract: name, source: artifact(name, { file: UNITS[name] }).source, address, salt: SALT0, initcodeHash: keccak256(initcode), initcodeBytes: size(initcode), args: jsonable(args), runtimeCodehash: keccak256(runtime), runtimeBytes: size(runtime), postCheck: "extcodehash(address) == runtimeCodehash", ...extra };
    steps.push({ ...entry, data: concat([SALT0, initcode]) });
    units[extra.label ?? name] = { address, runtimeCodehash: entry.runtimeCodehash, runtime };
    return entry;
  };

  // F0: Arachnid's proxy with its presigned transaction (the default: this object is part of the committed plan), or
  // another factory that must already hold the pinned runtime
  if (FAC.kind === "arachnid") steps.push({ id: "F0", kind: "FACTORY", contract: "DeterministicDeploymentProxy", address: FACTORY.address, deployer: FACTORY.deployer, presignedTx: FACTORY.presignedTx, runtimeCodehash: keccak256(FACTORY_RUNTIME()), postCheck: "extcode(address) == the presigned tx runtime (codehash 0x2fa86add…4989)" });
  else steps.push({ id: "F0", kind: "FACTORY", contract: FAC.contract, address: FAC.address, factoryKind: FAC.kind, runtimeCodehash: FAC.runtimeCodehash, postCheck: "extcodehash(address) == runtimeCodehash (the factory is already on the chain; nothing creates it)" });

  const ingress = add("G1", "LedgerIngress", [zeroAddress], (self) => ({ SELF: self, SIGNATURE_STORE: zeroAddress }));
  const apply = add("G2", "LedgerApply", [], (self) => ({ SELF: self }));
  const control = add("G2c", "LedgerControl", [ingress.address, apply.address, ZERO], (self) => ({ SELF: self, INGRESS: ingress.address, INGRESS_CODEHASH: ingress.runtimeCodehash, APPLY: apply.address, APPLY_CODEHASH: apply.runtimeCodehash, PREDECESSOR_LAYOUT_ID: ZERO }));
  const reads = add("G3", "LedgerReads", [], {});
  const views = add("G4", "LedgerViews", [], {});
  const store = add("G5", "DescriptorStore", [], {});
  const layoutId = INDEX?.layoutId ?? JSON.parse(readFileSync(repoFile("vectors/layout.json"), "utf8")).layoutId;
  const decoder = add("G7", "IndexReplayDecoder", [], { LAYOUT_ID: layoutId });
  const directory = add("G8", "ReaderDirectory", [], {});

  // G10: the thirteen NATIVE rule instances in FilesTypes' then TopicTypes' dependency order (a rule naming a sibling
  // Type id in its initcode follows that Type)
  const types = deriveTypes(declarationKey);
  const ids = types.map((t) => t.typeId);
  const descriptors = types.map((t) => t.descriptor);
  const instances = new Array(TYPE_NAMES.length);
  const profile = [];
  for (const t of RULE_ORDER) {
    const { args, ruleCodehash, ruleInitcodeHash, refTypes, shape, descriptor: d } = types[t];
    const e = add(`G10.${t}`, RULES[t], args, {}, { label: `${RULES[t]}`, type: TYPE_NAMES[t] });
    assert.deepEqual([e.runtimeCodehash, e.initcodeHash], [ruleCodehash, ruleInitcodeHash], `${RULES[t]}: the step's code is not the code its Type names`);
    instances[t] = e.address;
    profile[t] = { type: TYPE_NAMES[t], typeId: ids[t], rule: RULES[t], instance: e.address, ruleCodehash, ruleInitcodeHash, refTypes, shape, descriptor: d, descriptorBytes: size(d) };
  }
  const refuseAll = add("G10.policy", "RefuseAllPolicy", [], {});

  // G11: the thirteen descriptor blobs (CREATE2 by the DescriptorStore at salt 0; runtime 0x00 ‖ descriptor ‖ sig)
  for (let t = 0; t < TYPE_NAMES.length; t++) {
    const sig = file ? file.types[t].declarationSig : key === null ? `0x${"00".repeat(65)}` : await declare(ids[t], key);
    const blobRuntime = blobRuntimeOf(descriptors[t], sig);
    const blob = blobAddressOf(store.address, blobRuntime);
    profile[t].declarationSig = sig;
    profile[t].blob = blob;
    profile[t].blobCodehash = keccak256(blobRuntime);
    steps.push({ id: `G11.${t}`, kind: "CALL", contract: "DescriptorStore", to: store.address, function: "put(bytes,bytes)", type: TYPE_NAMES[t], address: blob, args: [descriptors[t], sig], runtimeCodehash: profile[t].blobCodehash, postCheck: "extcodehash(blob) == keccak256(0x00 ‖ descriptor ‖ sig)", data: encodeFunctionData({ abi: artifact("DescriptorStore").abi, functionName: "put", args: [descriptors[t], sig] }) });
  }

  // G12: FilesFinalValidator (name, directory, root, child, topic, topic-word), no caller pin
  const validator = add("G12", "FilesFinalValidator", validatorArgs(ids), {});
  const validatorIdentity = validatorIdentityOf(ids);

  // G13–G14: the two implementations
  const core = add("G13", "LedgerCore", [ingress.address, apply.address, control.address, HOT_ABI_ID], { INGRESS: ingress.address, INGRESS_CODEHASH: ingress.runtimeCodehash, APPLY: apply.address, APPLY_CODEHASH: apply.runtimeCodehash, CONTROL: control.address, CONTROL_CODEHASH: control.runtimeCodehash, HOT_ABI_ID });
  const registryImpl = add("G14", "TypeRegistry", [store.address], { DESCRIPTOR_STORE: store.address });

  // G15: RealmGenesis by CREATE2; its three creations are f(G, nonce)
  const controllerInit = artifact("RealmController").bytecode;
  const proxyInit = artifact("TransparentUpgradeableProxy").bytecode;
  const executionProfileId = DEFAULTS.executionProfileId;
  const limitsHash = limitsProfileId(limits);
  const genesisArgs = [owner, core.address, registryImpl.address, realmSalt, executionProfileId, limitsHash, directory.address, zeroAddress, ids[T.NOTICE], keccak256(controllerInit), keccak256(proxyInit)];
  const genesisInit = deployData("RealmGenesis", genesisArgs);
  const G = create2(genesisInit);
  const controller = createAt(G, 1);
  const registryProxy = createAt(G, 2);
  const ledgerProxy = createAt(G, 3);
  const ledgerAdmin = createAt(ledgerProxy, 1);
  const registryAdmin = createAt(registryProxy, 1);
  add("G15", "RealmGenesis", genesisArgs, {
    OWNER: owner, LEDGER_IMPL: core.address, LEDGER_IMPL_CODEHASH: core.runtimeCodehash, REGISTRY_IMPL: registryImpl.address, REGISTRY_IMPL_CODEHASH: registryImpl.runtimeCodehash,
    REALM_SALT: realmSalt, EXECUTION_PROFILE_ID: executionProfileId, LIMITS_HASH: limitsHash, READER_DIRECTORY: directory.address, WRAPPER_V1: zeroAddress,
    NOTICE_TYPE: ids[T.NOTICE], CONTROLLER_INITCODE_HASH: keccak256(controllerInit), PROXY_INITCODE_HASH: keccak256(proxyInit),
  }, { nonces: { controller: 1, registryProxy: 2, ledgerProxy: 3 } });

  // G16–G17: the stores name the predicted ledger proxy, INITIAL_WRITER = 0
  // each store also holds its family set as immutables F0.. (zero padding beyond the set; PostingStore 16, BitmapStore 4)
  const posting = add("G16", "PostingStore", [ledgerProxy, zeroAddress, POSTING_FAMILIES.map(familyId)], { LEDGER: ledgerProxy, INITIAL_WRITER: zeroAddress, ...familySlots(POSTING_FAMILIES, 17) });
  const bitmap = add("G17", "BitmapStore", [ledgerProxy, zeroAddress, BITMAP_FAMILIES.map(familyId)], { LEDGER: ledgerProxy, INITIAL_WRITER: zeroAddress, FAMILY_LIVE_SCOPE: familyId("live-scope"), ...familySlots(BITMAP_FAMILIES, 4) });

  // G18: RealmGenesis.run — the controller, the registry proxy, the ledger proxy (each initialized in its creation)
  const controllerRuntime = runtimeOf("RealmController", { LEDGER: ledgerProxy, REGISTRY: registryProxy, LEDGER_ADMIN: ledgerAdmin, REGISTRY_ADMIN: registryAdmin, NOTICE_TYPE: ids[T.NOTICE] });
  const proxyRuntime = (admin) => runtimeOf("TransparentUpgradeableProxy", { _admin: admin });
  const adminRuntime = runtimeOf("ProxyAdmin", {});
  const runData = encodeFunctionData({ abi: artifact("RealmGenesis").abi, functionName: "run", args: [limits, controllerInit, proxyInit] });
  const created = [
    { label: "RealmController", address: controller, nonce: 1, runtimeCodehash: keccak256(controllerRuntime), runtimeBytes: size(controllerRuntime) },
    { label: "TypeRegistryProxy", address: registryProxy, nonce: 2, runtimeCodehash: keccak256(proxyRuntime(registryAdmin)), implementation: registryImpl.address, admin: registryAdmin, initializer: encodeFunctionData({ abi: artifact("TypeRegistry").abi, functionName: "initialize", args: [ledgerProxy, zeroAddress] }) },
    { label: "LedgerProxy", address: ledgerProxy, nonce: 3, runtimeCodehash: keccak256(proxyRuntime(ledgerAdmin)), implementation: core.address, admin: ledgerAdmin },
    { label: "RegistryProxyAdmin", address: registryAdmin, creator: registryProxy, nonce: 1, runtimeCodehash: keccak256(adminRuntime), owner: controller },
    { label: "LedgerProxyAdmin", address: ledgerAdmin, creator: ledgerProxy, nonce: 1, runtimeCodehash: keccak256(adminRuntime), owner: controller },
  ];
  for (const c of created) units[c.label] = { address: c.address, runtimeCodehash: c.runtimeCodehash };
  const realmInit = { realmSalt, controller, registry: registryProxy, readerDirectory: directory.address, executionProfileId, limits };
  created[2].initializer = encodeFunctionData({ abi: artifact("LedgerCore").abi, functionName: "initialize", args: [realmInit] });
  steps.push({ id: "G18", kind: "CALL", contract: "RealmGenesis", to: G, function: "run(Limits,bytes,bytes)", args: [limits, keccak256(controllerInit), keccak256(proxyInit)], creates: created, postCheck: "genesis.controller/registryProxy/ledgerProxy == predicted; codehashes; ProxyAdmin.owner() == controller; a second run() reverts E_GENESIS(0)", data: runData });

  // G19: RealmIndex/1 with FilesFinalValidator pinned (purposeFilter FOLDER) and the two Files digest specs
  // G19a: the generation's IndexReads (its manifest and read side), built over the stores before the generation; genesis
  // has no live index, so its copy of the live index's manifest is empty and it holds no data contract (both zero);
  // generation 1 builds no fold hook from history, so the index's BUILT_HOOKS (IndexReads.builtHooks()) is 0
  // the topic lists walk the release's Topics Types; the validator unit is built for the same two ids (IndexProfiles.requireTopicUnit)
  const parts = indexParts({ ledger: ledgerProxy, decoder: decoder.address, posting, bitmap, ids, validator });
  const { units: unitsList, specs, families } = parts;
  const indexReads = add("G19a", "IndexReads", parts.readsArgs, parts.readsImmutables);
  const generation = parts.generation(indexReads);
  const mHash = generation.manifestHash;
  const index = add("G19", "RealmIndex", generation.args, generation.immutables, { manifestHash: mHash });

  // G20: the genesis activation through the controller
  const components = {
    ledgerImpl: core.address, ledgerImplCodehash: core.runtimeCodehash, registryImpl: registryImpl.address, registryImplCodehash: registryImpl.runtimeCodehash,
    index: index.address, indexCodehash: index.runtimeCodehash, indexManifestHash: mHash, ingress: ingress.address, ingressCodehash: ingress.runtimeCodehash,
    applyDelegate: apply.address, applyCodehash: apply.runtimeCodehash, controller, controllerCodehash: keccak256(controllerRuntime), controllerOwner: owner,
    steward: zeroAddress, verifierProfilesRoot: ZERO,
  };
  const set = { revision: 1, components, layoutId, executionProfileId, capabilities: 0, acceptedChainId: BigInt(chainId), limits, expectedExecutionSet: ZERO, dependencyRoot: ZERO, noticePrincipal: ZERO, migrationScope: [], migration: "0x" };
  set.expectedExecutionSet = executionSet(set, ledgerProxy);
  steps.push({ id: "G20", kind: "CALL", contract: "RealmController", to: controller, from: owner, function: "activate(ActivationSet)", args: jsonable([set]), postCheck: "ledger.executionSet() == expectedExecutionSet; revision 1; index installed", data: encodeFunctionData({ abi: artifact("RealmController").abi, functionName: "activate", args: [set] }) });
  // G20b: the second activation turns on the native read-set guard (capability b0). Genesis activates with no
  // capability (design §8.2 G20); a capability arrives by an activation of its own. Same components, so a same-code
  // reactivation: revision 2, a new execution set, and everything after this step is published under it. The signed
  // lane (b1) stays off.
  const genesisSet = set;
  const liveSet = { ...genesisSet, revision: 2, capabilities: CAPABILITY_NATIVE_GUARD, expectedExecutionSet: ZERO };
  liveSet.expectedExecutionSet = executionSet(liveSet, ledgerProxy);
  steps.push({ id: "G20b", kind: "CALL", contract: "RealmController", to: controller, from: owner, function: "activate(ActivationSet)", args: jsonable([liveSet]), postCheck: "ledger.executionSet() == expectedExecutionSet; revision 2; capabilities 1 (b0 NATIVE_GUARD)", data: encodeFunctionData({ abi: artifact("RealmController").abi, functionName: "activate", args: [liveSet] }) });

  // R1–R4: the two readers (their constructors read layoutId() from the ledger proxy, so they follow G18) and their
  // permissionless ReaderDirectory listings (advisory discovery hints; design §5.13)
  // R0: KeysView, the pure identity derivations as an on-chain view (design §5.8; outside the execution set)
  const keysView = add("R0", "KeysView", [], {});
  const lens = add("R1", "LensReader", [ledgerProxy, views.address, reads.address], { LEDGER: ledgerProxy, VIEWS: views.address, READS: reads.address, LAYOUT: layoutId, F_SCOPE: familyId("scope") });
  const page = add("R2", "FilesPageReader", [ledgerProxy, views.address, reads.address, ids[T.NAME], ids[T.ROOT], ids[T.CHILD]], { LEDGER: ledgerProxy, VIEWS: views.address, READS: reads.address, LAYOUT: layoutId, NAME_TYPE: ids[T.NAME], ROOT_TYPE: ids[T.ROOT], CHILD_TYPE: ids[T.CHILD] });
  const listing = (id, kind, reader, label) => steps.push({ id, kind: "CALL", contract: "ReaderDirectory", to: directory.address, function: "list(address,bytes32,address)", label, args: [ledgerProxy, kind, reader], postCheck: "readers(ledger, kind) lists the reader with its codehash, layoutId and physical profile", data: encodeFunctionData({ abi: artifact("ReaderDirectory").abi, functionName: "list", args: [ledgerProxy, kind, reader] }) });
  listing("R3", READER_KINDS.lens, lens.address, "list LensReader under efs/reader/lens/1");
  listing("R4", READER_KINDS.filesPage, page.address, "list FilesPageReader under efs/reader/files-page/1");

  // G21: permissionless registration of the thirteen Types
  for (let t = 0; t < TYPE_NAMES.length; t++) {
    steps.push({ id: `G21.${t}`, kind: "CALL", contract: "TypeRegistry", to: registryProxy, function: "registerDescribed(bytes,bytes,address,bytes)", type: TYPE_NAMES[t], typeId: ids[t], postCheck: "returns typeId; typeInfo(typeId).mandatory == instance", data: encodeFunctionData({ abi: artifact("TypeRegistry").abi, functionName: "registerDescribed", args: [descriptors[t], profile[t].declarationSig, instances[t], "0x"] }) });
  }

  const realmOrigin = keys.realmOrigin(chainId, ledgerProxy, realmSalt);
  const realm = { chainId, realmSalt, realmOrigin, realmId: keys.realmId(realmOrigin, executionProfileId), executionProfileId, domainSeparator: domainSeparator(chainId, ledgerProxy), limitsProfileId: limitsHash, indexObligations: keccak256(enc(["address", "bytes32", "bytes32"], [index.address, index.runtimeCodehash, mHash])) };
  // the seed's root is computed before the gateway (its constructor takes it); the seed itself after (remote.txt's
  // locator names the gateway)
  const rootDirectory = seedRootDirectory({ ids, principalId: keys.principal(owner) });
  // R5a–R5: the web3:// gateway (ERC-5219 with ERC-7617 chunks; docs/LARGE-FILES.md) in two immutable contracts. R5a
  // the content server (a revision record served: inline bytes, a chunk of a span tree, a location), R5 the entry
  // point a web3:// URL names (parsing, names, lens, HEAD selection, listings), bound to the seed's root directory
  // record, the page reader and the content server by address and codehash. Readers outside the execution set and
  // outside the ReaderDirectory (not IReaders).
  const contentTypes = { root: ids[T.ROOT], child: ids[T.CHILD], content: ids[T.CONTENT], external_: ids[T.EXTERNAL], bytes_: ids[T.BYTES], span: ids[T.SPAN] };
  const web3Content = add("R5a", "EfsWeb3Content", [ledgerProxy, reads.address, contentTypes], {
    LEDGER: ledgerProxy, READS: reads.address, LAYOUT: layoutId,
    ROOT_TYPE: ids[T.ROOT], CHILD_TYPE: ids[T.CHILD], CONTENT_TYPE: ids[T.CONTENT], EXTERNAL_TYPE: ids[T.EXTERNAL], BYTES_TYPE: ids[T.BYTES], SPAN_TYPE: ids[T.SPAN],
  });
  const gateway = add("R5", "EfsWeb3Gateway", [ledgerProxy, reads.address, views.address, page.address, web3Content.address, rootDirectory, ids[T.DIRECTORY]], {
    LEDGER: ledgerProxy, READS: reads.address, VIEWS: views.address, PAGER: page.address, CONTENT: web3Content.address, CONTENT_CODEHASH: web3Content.runtimeCodehash,
    LAYOUT: layoutId, ROOT_DIRECTORY: rootDirectory, DIRECTORY_TYPE: ids[T.DIRECTORY],
  });
  const seed = seedPlan({ ids, principalId: keys.principal(owner), limits, gateway: gateway.address, chainId });
  assert.equal(seed.expected.root.directoryRecordId, rootDirectory, "the seed's root is the gateway's");
  // R6–R11: the three topic readers (docs/TAG-DESIGN.md §6; the lens view, the public views, the lookups) and their
  // ReaderDirectory listings
  const topicMine = add("R6", "TopicMineReader", [ledgerProxy, views.address, reads.address], { LEDGER: ledgerProxy, VIEWS: views.address, READS: reads.address, LAYOUT: layoutId });
  const topicEveryone = add("R7", "TopicEveryoneReader", [ledgerProxy, views.address, reads.address], { LEDGER: ledgerProxy, VIEWS: views.address, READS: reads.address, LAYOUT: layoutId });
  const topicLookup = add("R8", "TopicLookupReader", [ledgerProxy, views.address, reads.address, ids[T.TOPIC], ids[T.TOPIC_WORD]], { LEDGER: ledgerProxy, VIEWS: views.address, READS: reads.address, LAYOUT: layoutId, TOPIC_TYPE: ids[T.TOPIC], WORD_TYPE: ids[T.TOPIC_WORD] });
  listing("R9", READER_KINDS.topicMine, topicMine.address, "list TopicMineReader under efs/reader/topic-mine/1");
  listing("R10", READER_KINDS.topicEveryone, topicEveryone.address, "list TopicEveryoneReader under efs/reader/topic-everyone/1");
  listing("R11", READER_KINDS.topicLookup, topicLookup.address, "list TopicLookupReader under efs/reader/topic-lookup/1");
  steps.push(...seed.steps.map((s) => ({ id: s.id, kind: "EXECUTE", contract: "LedgerCore", to: ledgerProxy, from: owner, label: s.label, actions: jsonable(s.actions), bodies: s.bodies, marker: s.marker, postCheck: s.postCheck })));

  return {
    schema: "efs-deploy-plan/1",
    chainId, realmSalt, owner, fixturePrincipal: owner, declarationKey, factory: FAC.address,
    // the planned evidence of a reused set: which input file. Absent in a plan that signs its own Types
    ...(file ? { typeDeclarations: plannedEvidence(file) } : {}),
    hotAbiId: HOT_ABI_ID, layoutId, executionProfileId, limits, workModel: WORK_MODEL,
    genesis: { address: G, nonces: { controller: 1, registryProxy: 2, ledgerProxy: 3 } },
    addresses: { ingress: ingress.address, apply: apply.address, control: control.address, ledgerReads: reads.address, ledgerViews: views.address, descriptorStore: store.address, indexReplayDecoder: decoder.address, readerDirectory: directory.address, filesFinalValidator: validator.address, refuseAllPolicy: refuseAll.address, ledgerImpl: core.address, registryImpl: registryImpl.address, genesis: G, controller, registryProxy, ledgerProxy, ledgerAdmin, registryAdmin, postingStore: posting.address, bitmapStore: bitmap.address, indexReads: indexReads.address, index: index.address, lensReader: lens.address, filesPageReader: page.address, topicMineReader: topicMine.address, topicEveryoneReader: topicEveryone.address, topicLookupReader: topicLookup.address, keysView: keysView.address, web3Gateway: gateway.address, web3Content: web3Content.address },
    readers: { lens: { address: lens.address, kind: READER_KINDS.lens, kindLabel: "efs/reader/lens/1", runtimeCodehash: lens.runtimeCodehash }, filesPage: { address: page.address, kind: READER_KINDS.filesPage, kindLabel: "efs/reader/files-page/1", runtimeCodehash: page.runtimeCodehash }, topicMine: { address: topicMine.address, kind: READER_KINDS.topicMine, kindLabel: "efs/reader/topic-mine/1", runtimeCodehash: topicMine.runtimeCodehash }, topicEveryone: { address: topicEveryone.address, kind: READER_KINDS.topicEveryone, kindLabel: "efs/reader/topic-everyone/1", runtimeCodehash: topicEveryone.runtimeCodehash }, topicLookup: { address: topicLookup.address, kind: READER_KINDS.topicLookup, kindLabel: "efs/reader/topic-lookup/1", runtimeCodehash: topicLookup.runtimeCodehash } },
    gateway: { address: gateway.address, runtimeCodehash: gateway.runtimeCodehash, resolveMode: "5219", rootDirectory, pager: page.address, content: { address: web3Content.address, runtimeCodehash: web3Content.runtimeCodehash }, urlBase: `web3://${gateway.address}:${chainId}/` },
    hotAbiIdString: HOT_ABI_ID_STRING,
    realm, activation: liveSet, genesisActivation: genesisSet, index: { address: index.address, runtimeCodehash: index.runtimeCodehash, reads: { address: indexReads.address, runtimeCodehash: indexReads.runtimeCodehash }, manifestHash: mHash, families, units: unitsList, specs, validatorIdentity },
    profile, seed: seed.expected, units, steps,
    local: {
      artifacts: artifactSource(),
      abis: Object.fromEntries(Object.entries(UNITS).map(([n, f]) => [n, artifact(n, { file: f }).abi])),
      proxyAdminImmutableOffsets: Object.values(artifact("TransparentUpgradeableProxy").refs).flat().map((r) => r.start).sort((x, y) => x - y),
      harnessFactoryRuntime: harnessFactoryRuntime(),
      repoRoot: REPO_ROOT,
      // true for a plan made with neither the key nor a declarations file (a dry run): the signatures are placeholders
      unsigned: key === null && !file,
      // whether the registry of this build will register rule instances created through the plan's factory
      registryFactory: (() => {
        const admitted = registryFactories([...new Set([FAC.address, ...Object.values(FACTORIES).map((f) => f.address)])]);
        return { admitted, admitsPlanFactory: admitted.includes(FAC.address) };
      })(),
    },
  };
}

/** `n` deterministic bytes: word i is keccak256(abi.encode(seed, i)) (test/integration/FilesLargeFiles.t.sol `_payload`). */
export function fixturePayload(n, seed) {
  const words = [];
  for (let i = 0; i < n; i += 32) words.push(keccak256(enc(["bytes32", "uint256"], [seed, BigInt(i)])).slice(2));
  return `0x${words.join("").slice(0, n * 2)}`;
}

/** EfsFiles.chunk (`efs/chunking/1`): chunks in payload order, then the span nodes in post-order. */
export function chunkPayload(ids, payload, chunkSize = CHUNK_PAYLOAD) {
  const total = size(payload);
  const n = total === 0 ? 1 : Math.ceil(total / chunkSize);
  const bodies = [];
  const chunks = [];
  for (let i = 0; i < n; i++) {
    const piece = `0x${payload.slice(2 + i * chunkSize * 2, 2 + Math.min((i + 1) * chunkSize, total) * 2)}`;
    const body = concat([sha256(piece), piece]);
    bodies.push({ typeId: ids[T.BYTES], body });
    chunks.push(keys.record(ids[T.BYTES], body));
  }
  if (n === 1) return { bodies, root: chunks[0], isSpan: false, chunks, spans: [] };
  const spans = [];
  const tree = (lo, hi) => {
    if (hi - lo === 1) return chunks[lo];
    let k = 1;
    while (k * 2 < hi - lo) k *= 2;
    const left = tree(lo, lo + k);
    const right = tree(lo + k, hi);
    const length = Math.min(hi * chunkSize, total) - lo * chunkSize;
    const body = enc(["bytes32", "bytes32", "uint256"], [left, right, BigInt(length)]);
    bodies.push({ typeId: ids[T.SPAN], body });
    const id = keys.record(ids[T.SPAN], body);
    spans.push(id);
    return id;
  };
  const root = tree(0, n);
  return { bodies, root, isSpan: true, chunks, spans };
}

/** EfsFiles.split: greedy publication ends under maxActions and maxBodyBytes. */
export function splitPublications(bodies, maxActions, maxBodyBytes) {
  const ends = [];
  let actions = 0;
  let bytes = 0;
  bodies.forEach((b, i) => {
    const len = size(b);
    if (actions !== 0 && (actions === maxActions || bytes + len > maxBodyBytes)) { ends.push(i); actions = 0; bytes = 0; }
    actions++;
    bytes += len;
  });
  if (actions) ends.push(bodies.length);
  return ends;
}

/** `files-content/1` (EfsFiles.contentBody, plaintext): the ten words, then the media bytes as the rest of the body
 *  (docs/LARGE-FILES.md). `media` is a string, already valid (`mediaTypeRefusal(media) === 0`). */
export function filesContentBody({ bytesRef: ref, carrier, length, sha256: digest, media = "" }) {
  const m = stringToHex(media);
  assert.equal(mediaTypeRefusal(m), 0, `invalid media type ${JSON.stringify(media)}`);
  return concat([enc(["bytes32", "uint256", "uint256", "uint256", "uint256", "bytes32", "uint256", "bytes32", "uint256", "bytes32"], [ref, 1n, BigInt(carrier), 1n, BigInt(length), digest, 0n, ZERO, BigInt(length), digest]), m]);
}
/** `files-external/1` (EfsFiles.externalBody): seven words, then the locator, then the media bytes (the rest).
 *  `locator` is a string the locator law admits (`locatorRefusal` is 0), `media` one the media law admits. */
export function filesExternalBody({ sentinel, length, sha256: digest, locator, media = "" }) {
  const l = stringToHex(locator);
  const m = stringToHex(media);
  assert.equal(locatorRefusal(l), 0, `the locator law refuses ${JSON.stringify(locator)} (code ${locatorRefusal(l)})`);
  assert.equal(mediaTypeRefusal(m), 0, `invalid media type ${JSON.stringify(media)}`);
  return concat([enc(["bytes32", "uint256", "uint256", "uint256", "uint256", "bytes32", "uint256"], [sentinel, 2n, 2n, 1n, BigInt(length), digest, BigInt(size(l))]), l, m]);
}
/** The longest locator `files-external/1` admits, in bytes (FilesExternalContentRule's private LOCATOR_MAX). The one
 *  place the tools take the bound from: `locatorRefusal`, release.json `constants.files.locator.maxLength` and
 *  test/vectors/locators.json; test/profiles/FilesLocatorVectors.t.sol asserts the rule admits this many bytes and
 *  refuses one more. */
export const LOCATOR_MAX = 2048;
/** The locator law of `FilesExternalContentRule` (hex in), with the rule's own `E_FILES_REFUSED` codes: 0 admitted;
 *  5 the length is outside 1..LOCATOR_MAX; 6 the grammar: a byte outside 0x21..0x7e, no RFC 3986 scheme
 *  (`ALPHA *(ALPHA / DIGIT / "+" / "-" / ".")`) before the first colon, or nothing after that colon. Written from the
 *  rule's NatSpec, a byte at a time; the rule works a word at a time. The length is judged first, as the rule does. */
export function locatorRefusal(hex) {
  const b = Buffer.from(hex.slice(2), "hex");
  if (b.length === 0 || b.length > LOCATOR_MAX) return 5;
  for (const c of b) if (c < 0x21 || c > 0x7e) return 6;
  const alpha = (c) => (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a);
  const scheme = (c) => alpha(c) || (c >= 0x30 && c <= 0x39) || c === 0x2b || c === 0x2d || c === 0x2e;
  if (!alpha(b[0])) return 6;
  let i = 1;
  while (i < b.length && scheme(b[i])) i++;
  // the first byte that is not a scheme byte must be a colon, and not the last byte
  return i < b.length - 1 && b[i] === 0x3a ? 0 : 6;
}
/** The media-type grammar of `FilesProfile.mediaTypeRefusal` (hex in): 0 valid (empty is valid: unknown), else the
 *  first refusal: 1 longer than 255 bytes, 2 a bad type name, 3 no "/" after the type, 4 a bad subtype name, 5 the
 *  subtype is followed by a byte other than ";", 6 a parameter byte outside 0x20..0x7e. A name is an RFC 6838
 *  restricted-name in lowercase: 1..127 bytes, first a-z or 0-9, then a-z 0-9 ! # $ & - ^ _ . +. */
export function mediaTypeRefusal(hex) {
  const b = Buffer.from(hex.slice(2), "hex");
  if (b.length === 0) return 0;
  if (b.length > 255) return 1;
  const first = (c) => (c >= 0x61 && c <= 0x7a) || (c >= 0x30 && c <= 0x39);
  const rest = (c) => first(c) || "!#$&-^_.+".includes(String.fromCharCode(c));
  const name = (i) => { if (i >= b.length || !first(b[i])) return -1; let j = i + 1; while (j < b.length && rest(b[j])) j++; return j - i > 127 ? -1 : j; };
  const t = name(0);
  if (t < 0) return 2;
  if (t >= b.length || b[t] !== 0x2f) return 3;
  const s = name(t + 1);
  if (s < 0) return 4;
  if (s === b.length) return 0;
  if (b[s] !== 0x3b) return 5;
  for (let i = s + 1; i < b.length; i++) if (b[i] < 0x20 || b[i] > 0x7e) return 6;
  return 0;
}
/** The one spelling of a media type an SDK writes (docs/LARGE-FILES.md "Media types"; a convention, never enforced:
 *  the chain compares bytes and normalizes nothing, so two spellings are two records). The twin of the v2 SDK's
 *  `normalizeMediaType` (sdk-v2 main 69fd1f6, packages/sdk/src/files/media.ts), which is what writes. A string in;
 *  the string an SDK stores out, or null when the SDK refuses it (the chain's grammar refuses it even with its type
 *  and subtype lowercased). The rule, in order:
 *    1. the type and subtype (everything before the first `;`) with A-Z lowercased, nothing else changed;
 *    2. if the grammar refuses that string, there is no spelling: null;
 *    3. the parameters are split at each `;` outside a quoted string. When EVERY non-empty parameter is `name=value`
 *       with `name` an RFC 9110 token and `value` a token or a quoted string (no space around the `=`), each is
 *       written `; name=value`, its NAME lowercased and its VALUE exactly as given (a quoted string keeps its quotes,
 *       its case and its spaces), spaces and tabs around a parameter trimmed, an empty parameter dropped;
 *    4. when any parameter is anything else (`flowed`, `a = b`, an unterminated quote), the WHOLE parameter list is
 *       kept exactly as given: the writer guesses nothing;
 *    5. when the one spelling would pass 255 bytes (it adds a space after each `;`), the spelling of step 1 is kept. */
const MEDIA_TOKEN = "[!#$%&'*+.^_`|~0-9A-Za-z-]+";
const MEDIA_PARAM = new RegExp(`^(${MEDIA_TOKEN})=(${MEDIA_TOKEN}|"(?:[^"\\\\]|\\\\.)*")$`);
function mediaParametersCanonical(rest) {
  const parts = [];
  let cur = "";
  let quoted = false;
  for (let i = 0; i < rest.length; i++) {
    const c = rest[i];
    if (quoted && c === "\\" && i + 1 < rest.length) { cur += c + rest[++i]; continue; }
    if (c === '"') quoted = !quoted;
    if (c === ";" && !quoted) { parts.push(cur); cur = ""; } else cur += c;
  }
  if (quoted) return null;
  parts.push(cur);
  let out = "";
  for (const p of parts) {
    const t = p.replace(/^[ \t]+|[ \t]+$/g, "");
    if (t === "") continue;
    const m = MEDIA_PARAM.exec(t);
    if (!m) return null;
    out += `; ${m[1].toLowerCase()}=${m[2]}`;
  }
  return out;
}
export function mediaTypeCanonical(media) {
  const semi = media.indexOf(";");
  const head = semi === -1 ? media : media.slice(0, semi);
  const tail = media.slice(head.length);
  const lowered = head.replace(/[A-Z]/g, (c) => c.toLowerCase());
  const asGiven = lowered + tail;
  if (mediaTypeRefusal(stringToHex(asGiven)) !== 0) return null;
  const params = tail === "" ? "" : mediaParametersCanonical(tail.slice(1));
  const one = params === null ? asGiven : lowered + params;
  return mediaTypeRefusal(stringToHex(one)) === 0 ? one : asGiven;
}
/** `files-directory/1` (EfsFiles.directoryBody): abi.encode(creatorPrincipal, salt), 64 bytes; FilesDirectoryRule
 *  admits it only from the creator principal and with a nonzero salt. */
export function filesDirectoryBody(creatorPrincipal, salt) {
  assert.notEqual(BigInt(salt), 0n, "a folder salt is nonzero");
  return enc(["bytes32", "bytes32"], [creatorPrincipal, salt]);
}
/** The canonical chunk payload of efs/chunking/1 (EfsFiles.CHUNK_PAYLOAD). */
export const CHUNK_PAYLOAD = 8160;
/** efs-fixture-seed/6: the four sample files are bound at the Realm root (no docs/ folder), and remote.txt's locator is
 *  a revision link the deployment's own gateway serves on its own chain. */
export const SEED_VERSION = "efs-fixture-seed/6";
/** The seed's big file: about 20 KB of deterministic bytes (three chunks, two span nodes). */
export const BIG_FILE = { name: "big.bin", length: 20_000, seed: h("efs-fixture/big.bin"), media: "application/octet-stream" };
/** The seed's remote file: a files-external/1 record whose web3:// locator is a revision link the deployment's own
 *  gateway serves on its own chain (`remoteLocator`): the text's inline form-0 revision of the same subject, which the
 *  seed publishes first and never makes HEAD. */
export const REMOTE_FILE = { name: "remote.txt", text: "This file lives at its locator, not on the ledger.\n", media: "text/plain; charset=utf-8" };
/** The remote file's locator: `web3://<gateway, lower case>:<chain id>/~efs/v/<revision record id>` (EfsWeb3Gateway's
 *  revision link: exactly that record's bytes, with no lens, whether or not it is anyone's HEAD). */
export const remoteLocator = ({ gateway, chainId, revision }) => `web3://${gateway.toLowerCase()}:${chainId}/~efs/v/${revision}`;
/** The seed's root: the Realm root's files-directory/1 record id, abi.encode(principal, keccak256("root")). It is
 *  computed before the gateway (whose constructor takes it); the rest of the seed after (remote.txt names the gateway). */
export const seedRootDirectory = ({ ids, principalId }) => keys.record(ids[T.DIRECTORY], filesDirectoryBody(principalId, h("root")));
/** The seed's Swarm file: a files-external/1 record naming a `bzz://` locator, in the one spelling of efs/locators/1.
 *  The reference is a real public upload of exactly these 73 bytes (no trailing newline); the fixture never fetches
 *  it. `sha256` is stated here and asserted against the text when the seed is built. */
export const SWARM_FILE = {
  name: "kite.txt", text: "A paper kite crosses a blue sky. Swarm public retrieval test, 2026-12-01.", length: 73,
  sha256: "0x1bdd22dd7688533e8d72d1634e70c3540273cb84ffc7c61c12620e59fd7f944c",
  locator: "bzz://b09360f92e680471745d7e399f514c590b07609d741203f78ac021f03b4cdc9a/", media: "text/plain; charset=utf-8",
};

/**
 * The seed of design §12.2 (G22) and docs/LARGE-FILES.md, as the fixture principal: the root (the Realm root's
 * files-directory/1 record), and four files bound in it by FOLDER statements at the root (there is no sample folder):
 * readme.txt (form 0, inline bytes); big.bin (form 1 naming a files-content/1 carrier-2 descriptor over an
 * efs/chunking/1 span tree, split into publications under the Realm limits); remote.txt (an inline form-0 revision of
 * its own subject, then a form-1 HEAD naming a files-external/1 record whose web3:// locator is that revision's link
 * on this deployment's gateway, `remoteLocator`, with the empty files-bytes/1 sentinel); kite.txt (form 1 naming a
 * files-external/1 record with a bzz:// locator, which references the sentinel remote.txt's step published).
 * `gateway` and `chainId` name the deployment's EfsWeb3Gateway (plan step R5), which remote.txt's locator points at.
 */
export function seedPlan({ ids, principalId, limits = LIMITS, gateway, chainId }) {
  assert.ok(isAddress(gateway ?? "", { strict: false }) && Number.isSafeInteger(Number(chainId)), "seedPlan: the gateway address and chain id (remote.txt's locator names them)");
  const action = (o) => ({ kind: 0, typeId: ZERO, bodyHashOrRecordId: ZERO, purpose: ZERO, subject: ZERO, role: ZERO, target: ZERO, expectedRevision: 0n, saltOrStrength: ZERO, ...o });
  const create = (salt) => ({ a: action({ kind: ACTION.CREATE, saltOrStrength: salt }), b: "0x" });
  const publish = (typeId, body) => ({ a: action({ kind: ACTION.PUBLISH, typeId, bodyHashOrRecordId: keccak256(body) }), b: body });
  const bind = (purpose, subject, role, target, expectedRevision = 0n) => ({ a: action({ kind: ACTION.BIND, purpose, subject, role, target, expectedRevision }), b: "0x" });
  const step = (id, label, list, marker, postCheck) => ({ id, label, actions: list.map((x) => x.a), bodies: list.map((x) => x.b), marker, postCheck });
  const bindingKey = (purpose, subject, role) => keys.binding(principalId, keys.position(purpose, subject, role));

  // a folder is the files-directory/1 record abi.encode(creatorPrincipal, salt), published by its creator; no CREATE
  const rootBody = filesDirectoryBody(principalId, h("root"));
  const rootDir = seedRootDirectory({ ids, principalId });
  assert.equal(rootDir, keys.record(ids[T.DIRECTORY], rootBody));
  const steps = [
    step("G22.root", "seed root (PUBLISH files-directory/1)", [publish(ids[T.DIRECTORY], rootBody)], { record: rootDir }, "recordHeader(root).typeId == files-directory/1"),
  ];
  const scopeKey = keys.scope(principalId, PURPOSE.FOLDER, rootDir);
  /** A file of `salt` at the root whose revision is `rest` after abi.encode(file, form). */
  const revisionOf = (salt, form, rest) => {
    const file = keys.subject(principalId, h(salt));
    const body = concat([enc(["bytes32", "uint256"], [file, BigInt(form)]), rest]);
    return { file, body, id: keys.record(ids[T.ROOT], body) };
  };
  // a file created at the root whose first HEAD revision is `rest` after abi.encode(file, form); `before` are the
  // actions between its CREATE and that revision's PUBLISH (remote.txt's inline revision)
  const fileIn = (salt, name, form, rest, before = []) => {
    const { file, body, id: head } = revisionOf(salt, form, rest);
    const nameHex = stringToHex(name);
    return {
      file, head, body, nameHex,
      actions: [create(h(salt)), ...before, publish(ids[T.ROOT], body), publish(ids[T.NAME], nameHex), bind(PURPOSE.HEAD, file, ZERO, head), bind(PURPOSE.FOLDER, rootDir, keccak256(nameHex), file)],
      ids: { name, subjectId: file, headRecordId: head, headRevision: 1, form, nameRecordId: keys.record(ids[T.NAME], nameHex), headKey: bindingKey(PURPOSE.HEAD, file, ZERO), bindingKey: bindingKey(PURPOSE.FOLDER, rootDir, keccak256(nameHex)), scopeKey },
    };
  };

  // readme.txt: form 0, the bytes inline
  const readmeText = stringToHex("Meeting at 10:00.\n");
  const readme = fileIn("readme", "readme.txt", 0, readmeText);
  steps.push(step("G22.file", "seed file readme.txt at the root (CREATE, PUBLISH root form 0, PUBLISH name, BIND HEAD, BIND FOLDER)", readme.actions, { subject: readme.file }, "head(HEAD file) → root record; head(FOLDER root/readme.txt) → file"));

  // big.bin: chunks + spans + files-content/1 (carrier 2) + the form-1 revision, split under the limits
  const bigPayload = fixturePayload(BIG_FILE.length, BIG_FILE.seed);
  const tree = chunkPayload(ids, bigPayload);
  const bigSha = sha256(bigPayload);
  const contentBody = filesContentBody({ bytesRef: tree.root, carrier: tree.isSpan ? 2 : 0, length: BIG_FILE.length, sha256: bigSha, media: BIG_FILE.media });
  const contentId = keys.record(ids[T.CONTENT], contentBody);
  const big = fileIn("big.bin", BIG_FILE.name, 1, enc(["bytes32"], [contentId]));
  const bigList = [...tree.bodies.map((x) => publish(x.typeId, x.body)), publish(ids[T.CONTENT], contentBody), ...big.actions];
  const ends = splitPublications(bigList.map((x) => x.b), limits.maxActions, limits.maxBodyBytesPerPublication);
  let from = 0;
  ends.forEach((end, i) => {
    const part = bigList.slice(from, end);
    const last = i === ends.length - 1;
    const lastPublish = [...part].reverse().find((x) => x.a.kind === ACTION.PUBLISH);
    steps.push(step(`G22.big.${i}`, `seed big.bin at the root, publication ${i + 1}/${ends.length} (${part.length} actions, ${part.reduce((n, x) => n + size(x.b), 0)} body bytes)`, part,
      last ? { subject: big.file } : { record: keys.record(lastPublish.a.typeId, lastPublish.b) },
      last ? "head(HEAD big.bin) → form-1 root naming the files-content/1 record; head(FOLDER root/big.bin) → file" : "every chunk and span of this publication admitted"));
    from = end;
  });

  // remote.txt: CREATE; the text as an inline form-0 revision of the same subject (never HEAD), which the gateway
  // serves as a revision link; the empty files-bytes/1 sentinel; a files-external/1 record whose locator is that link;
  // the form-1 HEAD revision naming it
  const text = stringToHex(REMOTE_FILE.text);
  const inline = revisionOf("remote.txt", 0, text);
  const locatorText = remoteLocator({ gateway, chainId, revision: inline.id });
  const sentinelBody = concat([sha256("0x"), "0x"]);
  const sentinelId = keys.record(ids[T.BYTES], sentinelBody);
  const externalBody = filesExternalBody({ sentinel: sentinelId, length: size(text), sha256: sha256(text), locator: locatorText, media: REMOTE_FILE.media });
  const externalId = keys.record(ids[T.EXTERNAL], externalBody);
  const remote = fileIn("remote.txt", REMOTE_FILE.name, 1, enc(["bytes32"], [externalId]), [publish(ids[T.ROOT], inline.body), publish(ids[T.BYTES], sentinelBody), publish(ids[T.EXTERNAL], externalBody)]);
  steps.push(step("G22.remote", "seed remote.txt at the root (CREATE, PUBLISH root form 0 inline, PUBLISH sentinel bytes, PUBLISH files-external/1 naming the form-0 revision's link, PUBLISH root form 1, PUBLISH name, BIND HEAD, BIND FOLDER)", remote.actions, { subject: remote.file }, "head(HEAD remote.txt) → form-1 root naming the files-external/1 record; its locator serves the form-0 revision"));

  // kite.txt: a second location record, on Swarm. It references the sentinel G22.remote published (an existing
  // record needs no second PUBLISH), so the step is the location, then the file
  const kiteText = stringToHex(SWARM_FILE.text);
  assert.equal(size(kiteText), SWARM_FILE.length, "the Swarm seed file's length");
  assert.equal(sha256(kiteText), SWARM_FILE.sha256, "the Swarm seed file's sha256");
  const swarmBody = filesExternalBody({ sentinel: sentinelId, length: SWARM_FILE.length, sha256: SWARM_FILE.sha256, locator: SWARM_FILE.locator, media: SWARM_FILE.media });
  const swarmId = keys.record(ids[T.EXTERNAL], swarmBody);
  const kite = fileIn("kite.txt", SWARM_FILE.name, 1, enc(["bytes32"], [swarmId]));
  steps.push(step("G22.swarm", "seed kite.txt at the root (PUBLISH files-external/1 with a bzz:// locator, CREATE, PUBLISH root form 1, PUBLISH name, BIND HEAD, BIND FOLDER)", [publish(ids[T.EXTERNAL], swarmBody), ...kite.actions], { subject: kite.file }, "head(HEAD kite.txt) → form-1 root naming the files-external/1 record with the bzz:// locator"));

  // counts the ledger must report: every action is one admission; records and binding cells are distinct ids
  const records = new Set();
  const bindings = new Set();
  let admissions = 0;
  for (const st of steps) {
    st.actions.forEach((a, i) => {
      admissions++;
      if (a.kind === ACTION.PUBLISH) records.add(keys.record(a.typeId, st.bodies[i]));
      if (a.kind === ACTION.BIND) bindings.add(bindingKey(a.purpose, a.subject, a.role));
    });
  }
  const file = { name: "readme.txt", subjectId: readme.file, rootRecordId: readme.head, nameRecordId: readme.ids.nameRecordId, headKey: readme.ids.headKey, bindingKey: readme.ids.bindingKey, scopeKey, body: readme.body };
  return {
    steps,
    expected: {
      version: SEED_VERSION,
      principalId,
      root: { directoryRecordId: rootDir, principalId, scopeKey },
      file,
      files: [
        { ...readme.ids, length: size(readmeText), sha256: sha256(readmeText) },
        { ...big.ids, contentRecordId: contentId, media: BIG_FILE.media, spanRootId: tree.root, length: BIG_FILE.length, sha256: bigSha, chunkCount: tree.chunks.length, spanCount: tree.spans.length, chunkPayload: CHUNK_PAYLOAD, payloadSeed: BIG_FILE.seed, publications: ends.length },
        { ...remote.ids, externalRecordId: externalId, sentinelRecordId: sentinelId, inlineRevisionId: inline.id, locator: locatorText, media: REMOTE_FILE.media, length: size(text), sha256: sha256(text), text: REMOTE_FILE.text },
        { ...kite.ids, externalRecordId: swarmId, sentinelRecordId: sentinelId, locator: SWARM_FILE.locator, media: SWARM_FILE.media, length: SWARM_FILE.length, sha256: SWARM_FILE.sha256, text: SWARM_FILE.text },
      ],
      counts: { admissions, records: records.size, bindings: bindings.size, publications: steps.length },
    },
  };
}

/** The factory runtime: the code the presigned transaction's init code returns (bytes 14.. of its data field;
 *  codehash 0x2fa86add…4989, the canonical Arachnid proxy). */
export function FACTORY_RUNTIME() {
  const tx = FACTORY.presignedTx;
  const at = tx.indexOf("b853"); // the 83-byte data field: a 14-byte prologue, then the 69-byte runtime
  const data = tx.slice(at + 4, at + 4 + 83 * 2);
  assert.equal(data.slice(0, 28), "604580600e600039806000f350fe", "presigned factory prologue");
  return `0x${data.slice(28)}`;
}

/** test/harness/doubles/Factory.sol RUNTIME, which the suites etch only when no factory exists (Foundry's test EVM
 *  pre-deploys the canonical one, so the constant is normally unused). Compared, not trusted. */
export function harnessFactoryRuntime() {
  const path = repoFile("test/harness/doubles/Factory.sol");
  if (!existsSync(path)) return null; // a release directory without the test harness
  const src = readFileSync(path, "utf8");
  const m = src.match(/RUNTIME\s*=\s*hex"([0-9a-f]+)"/);
  assert.ok(m, "Factory.sol RUNTIME not found");
  return `0x${m[1]}`;
}

/** JSON-safe copy (bigint → decimal string). */
export function jsonable(x) {
  return JSON.parse(JSON.stringify(x, (_, v) => (typeof v === "bigint" ? v.toString() : v)));
}

export const toJSON = (x) => `${JSON.stringify(jsonable(x), null, 2)}\n`;

/** The plan file: the steps without their raw calldata (the fixture recomputes it) plus a digest of all of it. */
export function planDocument(plan) {
  const { units, local, ...rest } = plan;
  const doc = jsonable({ ...rest, steps: plan.steps.map(({ data, ...s }) => ({ ...s, calldataHash: data ? keccak256(data) : undefined })) });
  doc.planHash = keccak256(stringToHex(JSON.stringify(doc)));
  return doc;
}

// ---- the schemas/ subset this tooling enforces (type, const, enum, required, properties, additionalProperties, items, minItems)

export function validate(doc, schemaFile) {
  // a bare name is a file of schemas/; a path (chains/efs-chain-1.schema.json) is relative to the repository
  const schema = JSON.parse(readFileSync(schemaFile.includes("/") ? join(root, schemaFile) : join(root, "schemas", schemaFile), "utf8"));
  const errs = [];
  const typeOf = (v) => (v === null ? "null" : Array.isArray(v) ? "array" : Number.isInteger(v) ? "integer" : typeof v);
  const check = (v, s, at) => {
    if (s.const !== undefined && JSON.stringify(v) !== JSON.stringify(s.const)) errs.push(`${at}: != const ${JSON.stringify(s.const)}`);
    if (s.enum && !s.enum.some((e) => JSON.stringify(e) === JSON.stringify(v))) errs.push(`${at}: not in ${JSON.stringify(s.enum)}`);
    if (s.type) {
      const types = [].concat(s.type);
      const t = typeOf(v);
      if (!types.includes(t) && !(t === "integer" && types.includes("number"))) errs.push(`${at}: type ${t}, want ${types.join("|")}`);
    }
    if (v && typeof v === "object" && !Array.isArray(v)) {
      for (const k of s.required ?? []) if (!(k in v)) errs.push(`${at}: missing ${k}`);
      for (const [k, sub] of Object.entries(s.properties ?? {})) if (k in v) check(v[k], sub, `${at}.${k}`);
      if (s.additionalProperties && typeof s.additionalProperties === "object") {
        for (const [k, x] of Object.entries(v)) if (!(k in (s.properties ?? {}))) check(x, s.additionalProperties, `${at}.${k}`);
      }
    }
    if (Array.isArray(v)) {
      if (s.minItems !== undefined && v.length < s.minItems) errs.push(`${at}: fewer than ${s.minItems} items`);
      if (s.items) v.forEach((x, i) => check(x, s.items, `${at}[${i}]`));
    }
  };
  check(doc, schema, schema.$id);
  return errs;
}

// ---- CLI -----------------------------------------------------------------------------------------------------------

export function parseArgs(argv, allowed) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") continue; // pnpm run passes it through
    if (!a.startsWith("--")) { (out._ ??= []).push(a); continue; }
    const k = a.slice(2);
    assert.ok(allowed.includes(k), `unknown option ${a} (allowed: ${allowed.map((x) => `--${x}`).join(" ")})`);
    out[k] = argv[++i];
    assert.ok(out[k] !== undefined, `${a} needs a value`);
  }
  return out;
}

async function main() {
  const o = parseArgs(process.argv.slice(2), ["chain-id", "realm-salt", "out", "artifacts", "factory", "type-declarations"]);
  // the declarations first: a file that is refused is refused before a plan is begun
  const path = o["type-declarations"];
  if (path !== undefined && o.out === undefined) throw new FixtureError("USAGE", "--type-declarations needs --out: the committed plan of a target is the default plan, and this one is another", EXIT.USAGE);
  const declarations = path === undefined ? null : await preflightDeclarations({ path, artifacts: o.artifacts });
  const plan = await buildPlan({ chainId: Number(o["chain-id"] ?? DEFAULTS.chainId), realmSalt: o["realm-salt"] ?? DEFAULTS.realmSalt, artifacts: o.artifacts, factory: o.factory, declarations: declarations?.text ?? null });
  const target = ARTIFACTS_TARGET ?? DEFAULT_TARGET;
  const out = resolve(root, o.out ?? planPathOf(target));
  mkdirSync(dirname(out), { recursive: true });
  const doc = planDocument(plan);
  writeFileSync(out, toJSON(doc));
  console.log(`deploy-plan: ${doc.steps.length} steps for chain ${plan.chainId} → ${o.out ?? planPathOf(target)} (target ${target}; ledger ${plan.addresses.ledgerProxy}, executionSet ${plan.activation.expectedExecutionSet}, planHash ${doc.planHash})`);
  console.log(`deploy-plan: ${typesLine(plan, declarations)}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try { await main(); } catch (e) {
    if (!isDeclarationRefusal(e) && e.code !== "USAGE") throw e;
    console.error(`deploy-plan: ${e.code}: ${e.message}`);
    process.exitCode = e.exitCode;
  }
}
