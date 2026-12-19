Future release, deployment and fixture schemas belong here after their design is reviewed.
The foundation publishes no protocol schema or consumer bundle.

Current versions (the build-targets release, docs/design/compat-targets.md): `efs-contracts-release/2` (one release
over every build target: `shared` once, `targets.<target>` each with its own digest, `shared.idCode`),
`efs-gas-model/4` (every per-pair figure keyed `"<target>/<schedule>"`, `targetDelta`; since `/4` the folder-mark rows, `lists` and `wordRule`), `efs-deployment/2` (the
chain block names `target`, `feeSchedule` and `pair`), `efs-fixture-expected/2` and `efs-fixture-lease/2` (seed
`efs-fixture-seed/6`: no sample folder), `efs-type-declarations/1` (the standard Types' public declarations). The `-1` files of the release, deployment, expected and lease documents are
kept so that documents written before this release still validate; `efs-gas-model-2` is gone.
