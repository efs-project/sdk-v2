# Changesets

Per-package version intent, used by `@changesets/cli` (independent versions). While nothing is
published (`@efs/sdk` and `@efs/fixture` private, `@efs/solidity` publishable but unpublished), changesets are **not
required** on pull requests.
The release dry run only runs `changeset status`. `privatePackages.version` is on, so versioning
can be rehearsed; tags stay off until publishing is authorized.
