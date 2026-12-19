# EFS v2 SDK

The software development kits for EFS v2: `@efs/sdk` for apps in TypeScript, and `@efs/solidity` for smart
contracts.

## What EFS is

EFS, the Ethereum File System, is a shared file system and a way for people and smart contracts to publish
and connect data. Two people can each publish a different `guide.md` in `/ethereum/` without overwriting
each other. You choose whose entries to see. Apps can follow links between files, tags and other records to
build different views of the same data.

You can check a file's contents against a fingerprint recorded on-chain, even when the file itself is stored
elsewhere.

## Status

**Status, December 2026:** [Browse the public demo](https://humanode.efs.eth.limo/) without a wallet. The
EFS v2 file system runs on Humanode Testnet 5. The demo's community votes run separately on Humanode mainnet
and cost real network fees. EFS v2 is experimental and unaudited. Contracts, identifiers and APIs can change,
and testnet data may be reset.

What this repository has today:

- `@efs/sdk` opens, reads and streams files; lists and edits folders; tags files; and saves through the person's
  wallet. It records each save before sending it, so a reload can pick the save up again. The web client,
  [client-v2](https://github.com/efs-project/client-v2), is built on it.
- `@efs/solidity` lets a contract write and read files, folders and tags as itself.
- Nothing is published to npm yet. Apps use a packed tarball of a named commit (see
  [Packages and releases](#packages-and-releases)).

## Try it

The quickest look is the [public demo](https://humanode.efs.eth.limo/). It is a published build of the web
client, so it can be behind this repository.

To run the SDK yourself, you need Node 24.21.0, pnpm 12.6.0, Foundry's `anvil` (CI uses Foundry 1.8.3) and
`perl` on your PATH. From a fresh clone:

```sh
pnpm install --frozen-lockfile
pnpm build
node tools/pack.mjs --only sdk,fixture
node tools/consumers.mjs --only fixture
```

This packs the SDK, installs the tarballs into fresh copies of the examples, and runs each one against its own
local chain with sample files: a smoke test, then the [getting started](examples/getting-started/README.md),
[folders](examples/folders/README.md) and [tags](examples/tags/README.md) guides. Every step is asserted, and each
one that passes prints a ✓ line. The last command takes about a minute.

To try the Solidity side (Foundry only, no Node):

```sh
cd packages/solidity
forge soldeer install
forge test --match-contract FileBoxTest
cd ../..
```

## What is in this repository

```text
packages/sdk/        @efs/sdk: portable TypeScript (src/web and src/node are platform-specific)
packages/fixture/    @efs/fixture: startFixtureChain, a local chain for live-chain tests (Node only; needs anvil)
packages/solidity/   Foundry project; src/ is the @efs/solidity package root
examples/            guides and packed-consumer tests (outside the pnpm workspace)
conformance/         test vectors for names and links
protocol-inputs/     the contracts snapshot the SDK is built against, with its lock file
tools/               dependency-free Node scripts: pack, consumers, checks, release dry run
docs/                design notes and decision records (see Docs, below)
```

### Write your own

- **An app on the SDK:** start with [`examples/getting-started`](examples/getting-started/README.md). It pins a
  deployment, opens and reads a file, edits it, recovers a save after a reload, and says what to show for each
  outcome. Then [`examples/folders`](examples/folders/README.md) and [`examples/tags`](examples/tags/README.md).
  The package's own guide is [`packages/sdk/README.md`](packages/sdk/README.md).
- **A contract with `@efs/solidity`:** start with
  [`packages/solidity/examples/FileBox.sol`](packages/solidity/examples/FileBox.sol). It saves a file into the
  contract's own home and reads it back on chain. Its forge test compiles it, and the SDK's integration suite
  deploys it on a local chain and reads the same bytes through `@efs/sdk`. For a project that consumes the packed
  archive with the documented remapping, see [`examples/smoke-foundry`](examples/smoke-foundry/src/Guestbook.sol).
  The package's own guide is [`packages/solidity/src/README.md`](packages/solidity/src/README.md).

## Packages and releases

Nothing is published. Five states, kept apart:

- **Locally packable:** `pnpm pack:all` (`tools/pack.mjs`) writes each package's tarball, the Solidity source
  archive, `SHA256SUMS` and `pack.json` to `.packs/`. Packing is not publishing.
- **Private:** `"private": true` in the package's `package.json`; npm refuses to publish it.
- **Publishable source:** a manifest without `private` (`packages/solidity/src/package.json`, `publishConfig.access`
  public). Publishable is a manifest state, not a release.
- **Dry run:** `pnpm release:dry-run` (`tools/release-dry-run.mjs`, the `release-dry-run` workflow) writes
  `.packs/release-manifest.draft.json` with `"published": false`. It has no publish step, id-token or secrets.
- **Published:** a version on the npm registry. None exists: no release tags, no changelogs, no pending changesets.
  Agents never publish (`AGENTS.md`, Authority).

| Package | Version | Manifest | How apps get it today |
| --- | --- | --- | --- |
| `@efs/sdk` (browser, Worker, server or script) | `0.0.0` | private | a packed tarball vendored by the app (client-v2 `vendor/`, pinned by sha256 and lockfile integrity) |
| `@efs/fixture` (live-chain tests, Node; needs anvil) | `0.0.0` | private | a packed tarball, beside `@efs/sdk` |
| `@efs/solidity` (contracts that write files, folders, names and tags, and read through interfaces; [`packages/solidity/src/README.md`](packages/solidity/src/README.md)) | `0.1.0-alpha.0` | publishable source, unpublished | the packed tarball or source archive, or a git checkout |
| `@efs/cli`, `@efs/mcp`, native apps | — | planned | — |

## The other repos

| Repo | What it is |
|---|---|
| [contracts-v2](https://github.com/efs-project/contracts-v2) | The contracts and the data model |
| [sdk-v2](https://github.com/efs-project/sdk-v2) | The SDK: TypeScript for apps, Solidity for contracts |
| [client-v2](https://github.com/efs-project/client-v2) | The web client |
| [planning](https://github.com/efs-project/planning) | Designs, decisions and the work board |
| [content](https://github.com/efs-project/content) | Sample content |

The older `contracts`, `sdk` and `client` repos are EFS v1, kept for reference.

## Build and test

TypeScript side (Node 24.21.0, pnpm 12.6.0):

```sh
pnpm install --frozen-lockfile
pnpm --filter @efs/sdk exec playwright install chromium   # once, for browser tests
pnpm check                              # lint, typecheck, tests, checks, build, pack, consumers
```

Solidity side (Foundry 1.8.3 only; no Node needed):

```sh
cd packages/solidity
forge soldeer install
forge fmt --check && forge build --sizes && forge test
cd ../..                               # return to the repository root
```

`pnpm gates` runs all four CI jobs in order; run it before every push to `main`. See
[`CONTRIBUTING.md`](CONTRIBUTING.md) for every command, and [`AGENTS.md`](AGENTS.md) for rules that apply to
human and AI contributors alike.

## Docs

Current:

- [`docs/design/api-0.1.md`](docs/design/api-0.1.md): the API, with every reason code and, at the end, an index of
  every export that the tests keep in step with the code. Its opening note from November 2026, which calls the
  folder API provisional, is out of date: folders have shipped (see "Folders (0.1)").
- [`docs/design/tags-0.1.md`](docs/design/tags-0.1.md): tags, topics and homes.
- [`docs/design/journal-storage.md`](docs/design/journal-storage.md): how saves are recorded before they are sent.
- [`docs/design/read-floor.md`](docs/design/read-floor.md): why a read never comes from before your last save.
- [`docs/design/limits-0.1.md`](docs/design/limits-0.1.md): every fixed limit a caller can run into.
- [`LIMITATIONS.md`](LIMITATIONS.md): what is missing, and every placeholder.
- [`docs/adr/`](docs/adr/README.md): decision records for this repository.
- The guides in [`examples/`](examples/README.md), which CI runs on a local chain.

History (how a choice was made; build from the current documents instead):

- [`docs/design/v1-parity.md`](docs/design/v1-parity.md): an audit against the v1 SDK, from 2026-12-04.
- [`docs/design/properties-proposal.md`](docs/design/properties-proposal.md): the proposal for properties, which
  are now built (`planProperty`, `planLabel`; see the API).
- [`docs/design/shared-paths.md`](docs/design/shared-paths.md): the analysis behind shared paths; what shipped is
  in the API, "Shared paths".
- [`docs/design/fold-evaluation/`](docs/design/fold-evaluation/README.md) and
  [`docs/design/word-characters/`](docs/design/word-characters/README.md): the evaluations behind the tag word
  rules, now ruled and built (`foldWord`, `checkWord`). Their vector files still feed the tests, and
  `docs/design/word-fold/` holds the dev-only scripts that derive test data.

## Community, security and license

**Community:** [X (@efs_project)](https://x.com/efs_project) · [Discord](https://discord.gg/yREVdeC5U5) ·
[GitHub (efs-project)](https://github.com/efs-project)

**Security:** report a vulnerability privately through this repository's Security tab, "Report a vulnerability",
as [`SECURITY.md`](SECURITY.md) describes.

**License:** [MIT](LICENSE). The software license covers this repository's code only. It does not license
content that anyone reads or writes through EFS.
