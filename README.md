# EFS v2 SDK

Software development kits for **EFS v2**, the Ethereum File System, for browser and server
JavaScript/TypeScript, for Solidity contracts, and later for native applications and agents.

> **Status: EFS SDK 0.1 in development.** `@efs/sdk` pins deployments, reads and streams verified files, edits
> folders, files and tags, journals each write before it can broadcast (a plan is admitted at most once; see
> [What a save guarantees](docs/design/api-0.1.md#what-a-save-guarantees-01)), and parses links. client-v2 already runs
> on it, from a packed tarball it vendors. See [`packages/sdk/README.md`](packages/sdk/README.md) for a quick start,
> [`examples/getting-started`](examples/getting-started/README.md) for the guide (pin, read, edit, recover, and what to
> say for each outcome), and [`LIMITATIONS.md`](LIMITATIONS.md) for what is missing.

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

## Repository layout

```text
packages/sdk/        @efs/sdk: portable TypeScript (src/web and src/node are platform-specific)
packages/fixture/    @efs/fixture: startFixtureChain for live-chain tests (Node only; needs anvil)
packages/solidity/   Foundry project; src/ is the @efs/solidity package root
examples/            packed-consumer tests (outside the pnpm workspace)
tools/               dependency-free Node scripts: pack, consumers, checks, release dry run
docs/adr/            decision records for this repository
```

## Quick start for contributors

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

See [`CONTRIBUTING.md`](CONTRIBUTING.md) for every command, and [`AGENTS.md`](AGENTS.md) for rules
that apply to human and AI contributors alike.

## License

[MIT](LICENSE). The software license covers this repository's code only. It does not license
content that anyone reads or writes through EFS.
