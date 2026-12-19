// SPDX-License-Identifier: MIT
// Packed-consumer compile of the contracts' own Solidity examples against the PACKED @efs/solidity tarball (issue 68),
// and of this repository's own consumers of it.
//
// The contracts' examples are vendored unchanged at the pin (protocol-inputs/contracts/examples, lock-verified). A
// downstream app copies one and points its relative `../src/` imports at the package; that rewrite is the only change
// made, and only to import paths. This repository's own consumers (`own`) already import `@efs/solidity/` and are
// compiled as they are. Every source the compiler sees is passed inline in solc standard JSON, with the import
// callback off (`--no-import-callback`) and an empty working directory: an import the tarball does not carry is
// "Source not found", never a file picked up from a contracts checkout. The package is reached the way a consumer
// reaches it, through a remapping (`@efs/solidity/=node_modules/@efs/solidity/`). Settings: optimizer 200 runs,
// metadata bytecodeHash none, each contract compiled on its own, its real deployed bytecode read back, and no link
// references (the libraries are internal-only, so no linked deployment is needed).
//
//   node tools/solidity-consumers.mjs [--tarball <tgz>] --matrix
//       every packages/solidity/compat.json entry, via_ir false and true, for every example contract
//   node tools/solidity-consumers.mjs [--tarball <tgz>] --solc 0.8.37 --evm prague --via-ir false [--only A,B]
//       [--out artifacts.json] one combination (compat.yml runs one per job; the integration test takes --out)
//
// compat.json `viaIrRequired` marks a contract that needs via-IR: without it, it must fail with the recorded error
// (a mark that stops failing is reported, so it is removed rather than left stale); with it, it must build.
// The tarball defaults to .packs/pack.json's @efs/solidity (node tools/pack.mjs --only solidity).
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, homedir, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { readTar } from "./lib/tar.mjs";
import { fail, ok, PACKS, ROOT } from "./lib/util.mjs";

/** The vendored examples, then this repository's own consumers (`own`: a path from the repo root), and the
 *  contracts each defines. */
export const CONSUMERS = [
  { source: "examples/OnchainProperties.sol", contracts: ["PropertyKeeper", "PayoutBoard"] },
  { source: "examples/OnchainFiles.sol", contracts: ["FilesKeeper", "ConfigUser"] },
  // Both BindingIds functions through the package (contracts issue 54); the integration test runs it on the vectors.
  {
    source: "packages/solidity/examples/BindingIdsCheck.sol",
    contracts: ["BindingIdsCheck"],
    own: true,
  },
];
const PKG = "node_modules/@efs/solidity/";
const REMAP = `@efs/solidity/=${PKG}`;

const { values } = parseArgs({
  options: {
    tarball: { type: "string" },
    matrix: { type: "boolean" },
    solc: { type: "string" },
    evm: { type: "string" },
    "via-ir": { type: "string" },
    only: { type: "string" },
    out: { type: "string" },
    report: { type: "string" },
  },
});

const sha = (b) => createHash("sha256").update(b).digest("hex");
const lock = JSON.parse(readFileSync(join(ROOT, "protocol-inputs/lock.json"), "utf8"));
const compat = JSON.parse(readFileSync(join(ROOT, "packages/solidity/compat.json"), "utf8"));

/** The packed package's .sol files, keyed as a consumer's node_modules would hold them. */
function packageSources(tarball) {
  const files = readTar(readFileSync(tarball));
  const out = {};
  for (const [p, data] of files)
    if (p.startsWith("package/") && p.endsWith(".sol"))
      out[`${PKG}${p.slice("package/".length)}`] = { content: data.toString("utf8") };
  if (!Object.keys(out).length) throw new Error(`${tarball}: no .sol files`);
  return out;
}

/** A vendored example as a consumer copies it: lock-verified bytes, `../src/` import paths pointed at the package. */
export function consumerSource(source) {
  const bytes = readFileSync(join(ROOT, "protocol-inputs/contracts", source));
  if (lock.contracts.files[source] !== sha(bytes))
    throw new Error(`${source} differs from lock.json (run node tools/inputs.mjs verify)`);
  const text = bytes.toString("utf8");
  let n = 0;
  const rewritten = text.replace(/(\bfrom\s+")\.\.\/src\//g, (_, from) => {
    n++;
    return `${from}@efs/solidity/`;
  });
  if (n === 0) throw new Error(`${source}: no ../src/ import to point at the package`);
  if (/\bimport\b[^;]*"\.\.?\//s.test(rewritten))
    throw new Error(`${source}: a relative import is left after the rewrite`);
  // Only import paths changed: undoing the rewrite gives the vendored bytes back.
  if (rewritten.replaceAll('"@efs/solidity/', '"../src/') !== text)
    throw new Error(`${source}: the rewrite changed more than import paths`);
  return rewritten;
}

/** One of this repository's own consumers, as it is: every import through `@efs/solidity/`, none relative. */
export function ownSource(source) {
  const text = readFileSync(join(ROOT, source), "utf8");
  if (!/\bfrom\s+"@efs\/solidity\//.test(text))
    throw new Error(`${source}: imports nothing from @efs/solidity`);
  if (/\bimport\b[^;]*"\.\.?\//s.test(text)) throw new Error(`${source}: a relative import`);
  return text;
}

/** solc `version` from forge's svm store; installed through forge once if it is missing. */
function solcPath(version) {
  const roots = [
    process.env.SVM_HOME,
    join(homedir(), ".svm"),
    join(homedir(), "Library/Application Support/svm"),
    join(homedir(), ".local/share/svm"),
  ].filter(Boolean);
  const find = () =>
    roots.map((r) => join(r, version, `solc-${version}`)).find((p) => existsSync(p));
  let path = find();
  if (!path) {
    // forge's own installer (the integration and compat lanes already have Foundry).
    const dir = mkdtempSync(join(tmpdir(), "efs-solc-install-"));
    mkdirSync(join(dir, "src"));
    writeFileSync(
      join(dir, "src/A.sol"),
      `// SPDX-License-Identifier: MIT\npragma solidity ${version};\ncontract A {}\n`,
    );
    spawnSync("forge", ["build", "--root", dir, "--use", version], { stdio: "inherit" });
    rmSync(dir, { recursive: true, force: true });
    path = find();
  }
  if (!path) throw new Error(`solc ${version} not found in ${roots.join(", ")}`);
  const v = spawnSync(path, ["--version"], { encoding: "utf8" }).stdout;
  if (!v.includes(`Version: ${version}+`)) throw new Error(`${path} is not solc ${version}: ${v}`);
  return path;
}

/** One contract, one combination: { ok, abi, bytecode, deployedBytecode, errors, seconds }. */
function compile(solc, sources, unit, contract, { evm, viaIr }) {
  const input = {
    language: "Solidity",
    sources,
    settings: {
      remappings: [REMAP],
      optimizer: { enabled: true, runs: 200 },
      viaIR: viaIr,
      evmVersion: evm,
      metadata: { bytecodeHash: "none" },
      outputSelection: {
        [unit]: {
          [contract]: [
            "abi",
            "evm.bytecode.object",
            "evm.bytecode.linkReferences",
            "evm.deployedBytecode.object",
            "evm.deployedBytecode.linkReferences",
          ],
        },
      },
    },
  };
  const cwd = mkdtempSync(join(tmpdir(), "efs-solc-")); // empty: nothing on disk to resolve against
  const t0 = Date.now();
  return new Promise((done, reject) => {
    const p = spawn(solc, ["--standard-json", "--no-import-callback"], { cwd });
    let out = "";
    let err = "";
    p.stdout.on("data", (d) => {
      out += d;
    });
    p.stderr.on("data", (d) => {
      err += d;
    });
    p.on("error", reject);
    p.on("close", () => {
      rmSync(cwd, { recursive: true, force: true });
      const seconds = (Date.now() - t0) / 1000;
      let j;
      try {
        j = JSON.parse(out);
      } catch {
        return done({ ok: false, errors: [`solc printed no JSON: ${err || out}`], seconds });
      }
      const errors = (j.errors ?? [])
        .filter((e) => e.severity === "error")
        .map((e) => e.formattedMessage ?? e.message);
      const c = j.contracts?.[unit]?.[contract];
      const deployed = c?.evm?.deployedBytecode?.object ?? "";
      const links = {
        ...c?.evm?.bytecode?.linkReferences,
        ...c?.evm?.deployedBytecode?.linkReferences,
      };
      if (!errors.length && !deployed) errors.push(`${contract}: no deployed bytecode`);
      if (Object.keys(links).length) errors.push(`${contract}: unexpected link references`);
      done({
        ok: errors.length === 0,
        abi: c?.abi,
        bytecode: c?.evm?.bytecode?.object ? `0x${c.evm.bytecode.object}` : undefined,
        deployedBytecode: deployed ? `0x${deployed}` : undefined,
        errors,
        seconds,
      });
    });
    p.stdin.end(JSON.stringify(input));
  });
}

/** The recorded via-IR need of `contract`, if any. */
const needsIr = (source, contract) =>
  (compat.viaIrRequired ?? []).find((m) => m.source === source && m.contract === contract);

async function pool(jobs, n) {
  const results = new Array(jobs.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, jobs.length) }, async () => {
      while (next < jobs.length) {
        const i = next++;
        results[i] = await jobs[i]();
      }
    }),
  );
  return results;
}

function defaultTarball() {
  const pack = JSON.parse(readFileSync(join(PACKS, "pack.json"), "utf8"));
  const a = pack.artifacts.find((x) => x.name === "@efs/solidity");
  if (!a) throw new Error("@efs/solidity not in .packs/pack.json; run node tools/pack.mjs first");
  return join(PACKS, a.file);
}

const tarball = values.tarball ? resolve(values.tarball) : defaultTarball();
const pkgSources = packageSources(tarball);
const only = values.only ? new Set(values.only.split(",")) : null;
const combos = values.matrix
  ? compat.supported.flatMap(({ solc, evm }) =>
      evm.flatMap((e) => [false, true].map((viaIr) => ({ solc, evm: e, viaIr }))),
    )
  : [
      {
        solc: values.solc ?? "0.8.37",
        evm: values.evm ?? "prague",
        viaIr: (values["via-ir"] ?? "false") === "true",
      },
    ];
const solcs = Object.fromEntries(
  [...new Set(combos.map((c) => c.solc))].map((v) => [v, solcPath(v)]),
);
const jobs = [];
for (const combo of combos)
  for (const { source, contracts, own } of CONSUMERS) {
    const unit = `src/${basename(source)}`;
    const content = own ? ownSource(source) : consumerSource(source);
    const sources = { ...pkgSources, [unit]: { content } };
    for (const contract of contracts) {
      if (only && !only.has(contract)) continue;
      jobs.push(async () => ({
        ...combo,
        source,
        contract,
        result: await compile(solcs[combo.solc], sources, unit, contract, combo),
      }));
    }
  }
const results = await pool(jobs, Math.max(1, Math.floor(availableParallelism() / 2)));

const rows = [];
const artifacts = {};
for (const r of results) {
  const mark = needsIr(r.source, r.contract);
  const tag = `solc ${r.solc} ${r.evm} via_ir=${r.viaIr} ${r.contract}`;
  let verdict;
  if (r.result.ok) {
    if (mark && !r.viaIr) {
      verdict = "UNEXPECTED_OK";
      fail(`${tag}: builds without via-IR; remove its viaIrRequired mark in compat.json`);
    } else {
      verdict = "ok";
      artifacts[r.contract] = {
        abi: r.result.abi,
        bytecode: r.result.bytecode,
        deployedBytecode: r.result.deployedBytecode,
      };
    }
  } else if (mark && !r.viaIr && r.result.errors.some((e) => e.includes(mark.error))) {
    verdict = "needs-ir";
  } else {
    verdict = "FAIL";
    fail(`${tag}:\n${r.result.errors.join("\n")}`);
  }
  const size = r.result.deployedBytecode ? (r.result.deployedBytecode.length - 2) / 2 : null;
  rows.push({
    solc: r.solc,
    evm: r.evm,
    viaIr: r.viaIr,
    contract: r.contract,
    verdict,
    deployedBytes: size,
    seconds: r.result.seconds,
    ...(verdict === "ok" ? {} : { errors: r.result.errors }),
  });
  console.log(
    `${verdict === "ok" || verdict === "needs-ir" ? "✓" : "✖"} ${tag}: ${verdict}${size ? ` (${size} bytes deployed)` : ""}, ${r.result.seconds.toFixed(1)} s`,
  );
}
if (values.report) writeFileSync(values.report, `${JSON.stringify(rows, null, 2)}\n`);
if (values.out) writeFileSync(values.out, `${JSON.stringify(artifacts, null, 2)}\n`);
if (!process.exitCode)
  ok(
    `${rows.length} packed-consumer compiles of the vendored examples and own consumers, all as expected (${basename(tarball)})`,
  );
