# Contributing

EFS SDK 0.1 is in development, and client-v2 already runs on it (`README.md`, "Packages and releases"). See
`LIMITATIONS.md` before starting anything.

## Toolchain

| Tool | Version | Where it is pinned |
| --- | --- | --- |
| Node | 24.21.0 (runtime support `>=22.12`) | `.node-version`, `package.json#devEngines` |
| pnpm | 12.6.0 | `package.json#devEngines`, CI |
| TypeScript | 7.0.2 | pnpm catalog |
| Foundry | 1.8.3 | CI (`foundry-rs/foundry-toolchain`) |
| solc | 0.8.37 (release builds) | `packages/solidity/foundry.toml` |

Supported consumer compiler × EVM combinations are listed in `packages/solidity/compat.json`.

## TypeScript lane

```sh
pnpm install --frozen-lockfile
pnpm --filter @efs/sdk exec playwright install chromium    # once
pnpm lint          # Biome format + lint (restricted imports in portable code)
pnpm typecheck     # portable, dom, worker, node and test projects
pnpm test          # Vitest: Node + real Chromium
pnpm checks        # SPDX, licenses, placeholder registry, negative fixtures, compat policy
pnpm build
pnpm pack:all      # .packs/: tarballs, Solidity archive, SHA256SUMS, pack.json
pnpm test:package  # install the tarballs into fresh copies of examples/ and run them
pnpm lint:package  # publint + are-the-types-wrong on the packed tarball
```

`pnpm check` runs all of the above in order.

When you add, rename or remove an export, or change the first sentence of its JSDoc, run `pnpm docs:index`: it
regenerates the export index at the end of `docs/design/api-0.1.md`. `pnpm test` fails while the index is stale, while
a function or constant has no JSDoc summary, or while a document names an API that does not exist
(`packages/sdk/test/docs-api.test.ts`).

## Solidity lane (no Node required)

```sh
cd packages/solidity
forge soldeer install
forge fmt --check
forge build --sizes
forge test
cd ../..             # return to the repository root for the commands below
```

Then, from the repository root with Node available: `node tools/checks.mjs solidity` (internal-only libraries, no link
references). For packaging: `node tools/pack.mjs --only solidity && node tools/consumers.mjs --only foundry`.

`packages/solidity/src/` is generated from the vendored contracts snapshot (`node tools/solidity.mjs`; `pnpm
generate:check` fails on any difference); edit only its `package.json`, `README.md` and `LICENSE`. The example
`packages/solidity/examples/FileBox.sol` compiles through its forge test (`test/FileBox.t.sol`, load's decoding
against stubbed reads) and runs on a fixture chain in the SDK's integration suite
(`packages/sdk/test/integration/solidity-filebox.test.ts`, which builds it with `forge`).

## Release dry run

`node tools/release-dry-run.mjs` writes a draft release manifest from `.packs/`. To compare two
builds: `node tools/release-dry-run.mjs --compare <other-.packs-dir>`. The CI workflow
`release-dry-run.yml` does both on separate runners. Nothing is published.

## Live send check (owner only)

`tools/send-check.mjs` checks, by hand, that a chain's node accepts a transaction signed the way the SDK signs a local
account's send (type 2; max fee = the latest base fee, doubled unless `--fixed-base-fee` says the chain's fee is fixed,
plus the node's `eth_maxPriorityFeePerGas`), and records what the node reports back for a type 2 contract call: one
zero-value call of Multicall3's `getBlockNumber()`, about 22,400 gas. It reuses the SDK's endpoint pool, estimate, gas
limit rule, fee step, receipt wait and finalized-block read from `packages/sdk/dist` (build it first).

**Pointed at a live network, it spends real funds. Only the project owner runs it, with his own key file; no agent,
CI job or other tool does.** Without `--send --i-understand-this-is-a-live-network` it is a dry run: every read, the
fees and the estimate, printed, and nothing signed. No chain id is built in (`--chain-id` must match the node's), the
key is read only from `--key-file` (yours, mode 600) and never printed or recorded, and a send asks for the chain id to
be typed (or `--yes`). It waits for the receipt and then for the finalized block, and writes a JSON record (`--out`).
Exit codes: 0 sent, mined with status 1 and final; 1 failure or refusal; 2 usage; 3 sent but not final in time.

```sh
node tools/send-check.mjs --rpc <url> --chain-id <n> --key-file ~/.config/efs/<name>.key [--fixed-base-fee <wei>]
node --test tools/send-check.test.mjs   # its tests: local anvil only (ports 18931, 18932), never a live network; CI runs them in the integration job
```

## Changesets

Changesets is configured, but changesets are **not required** on pull requests until
publishing is authorized. `@efs/sdk` and `@efs/fixture` are private; `@efs/solidity` is publishable but unpublished
(agents never publish).

## Pull requests

Keep changes small and in one lane where possible. CI must pass: jobs `typescript`, `solidity`
and `solidity-package`. Record consequential decisions as an ADR in `docs/adr/`.
