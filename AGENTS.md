# AGENTS.md

Instructions for everyone working in this repository, human or AI. They stand alone: you do
not need access to any private planning repository.

## What this repository is

The EFS v2 SDKs: a portable TypeScript package (`@efs/sdk`) and a Solidity source package
(`@efs/solidity`), with Node/CLI/MCP packages to come. Protocol truth, contract interfaces and
release bundles belong to the **contracts** repository. User interfaces belong to the
**client**. This repository must not redefine either.

**Current stage: EFS SDK 0.1 in development.** Apps use `@efs/sdk` today: client-v2 runs on a packed tarball of a
named `main` commit, so treat the exports it uses as public API (Pushing, below). Nothing is published. Package states: `README.md`, "Packages and
releases". Write guarantees: `docs/design/api-0.1.md`, "What a save guarantees". Gaps and every placeholder:
`LIMITATIONS.md`. Do not add SDK behavior without an explicitly authorized task.

## Package map and import rules

| Path | Rules |
| --- | --- |
| `packages/sdk/src/**` (except `web/`, `node/`) | Portable. No `node:*` imports, no DOM or Node globals, no top-level side effects. Enforced by Biome and by `tsconfig.json` (`types: []`, `lib: ["es2023"]`). |
| `packages/sdk/src/web/**` | Must typecheck as window code (`tsconfig.dom.json`) **and** as Worker code (`tsconfig.worker.json`). DOM and WebWorker libs never share a project. |
| `packages/sdk/src/node/**` | Node-only; exported only under the `node` condition. |
| `packages/solidity/src/**` | Import other package files by **relative path** only. Libraries are `internal`-only; nothing needs linking. `forge-std` is for tests only. |
| `examples/**` | Not workspace members. They consume packed tarballs via `tools/consumers.mjs`. |
| `tools/**` | Node built-ins only; no dependencies. |

Nothing in `packages/` may import from `tools/` or `examples/`.

## Commands

**Before every push to `main`, docs-only included: `pnpm gates`.** It runs the four CI jobs in order (`pnpm check`,
the Solidity lane, the integration suite with the packed fixture consumers, and the Solidity package), so a push never
rests on a partial set (the docs-api check, for one, lives in the unit suite). The lanes below are for iterating
locally; each is one of `gates:solidity`, `gates:integration`, `gates:solidity-package` or part of `pnpm check`.

| Change touches | Run while you iterate |
| --- | --- |
| anything | `pnpm lint` and `pnpm typecheck` |
| TypeScript source or exports | `pnpm test`, `pnpm build`, `pnpm pack:all`, `pnpm lint:package`, `pnpm test:package` |
| Solidity | in `packages/solidity`: `forge soldeer install && forge fmt --check && forge build --sizes && forge test`, then return to the root (`cd ../..`) for `node tools/checks.mjs solidity` |
| Solidity packaging | `node tools/pack.mjs --only solidity && node tools/consumers.mjs --only foundry && node tools/solidity-consumers.mjs --via-ir false` (`--matrix` for every compat.json entry, via-IR both ways) |
| everything | `pnpm check` (TypeScript lanes) plus the Solidity lane above |

## Rules

- **Placeholders:** any file carrying the `S0 placeholder` marker must be listed in `LIMITATIONS.md`; `pnpm checks` enforces this.
- **Licensing:** every source file starts with `// SPDX-License-Identifier: MIT` (or `#` for TOML/YAML). Keep third-party notices intact. The package `LICENSE` copies must equal the root file.
- **Versions** are pinned: Node `.node-version`, pnpm in `package.json#devEngines`, TypeScript and Vitest in the pnpm catalog, Foundry in CI, solc in `foundry.toml`. Never write "latest" in configuration or docs.
- **Dependencies:** no dependency lifecycle scripts (`strictDepBuilds`). New runtime dependencies need an ADR and a permissive license.
- **Pushing** (owner decision, 2026-11-25, recorded in the planning Decisions log; for the MVP push only): push to `main` directly, and keep PRs for really big things (a release rehearsal, an npm publish), asking the integration owner first. Low-risk work (docs, tests, internal fixes) goes to `main` once the gates in Commands pass; CI runs on every push to `main`. Higher-risk work (exports the client uses, the write, journal and reconcile path, re-vendors of the contracts inputs) goes to a branch first, gets the integration owner's review, and is then pushed to `main` without a PR. Never force-push or rewrite `main`. Once the MVP is finished, return to the standard model: every change to `main` through a reviewed PR.
- **Authority:** agents never publish packages, create registry tokens, change repository settings or deploy contracts. The release workflow is a dry run with no publish path.
- **Local processes:** do not start long-lived chains or servers from this repo. Never kill processes by port or by name; other work may share the machine.
- **Decisions:** record consequential choices as a short ADR in `docs/adr/`.
