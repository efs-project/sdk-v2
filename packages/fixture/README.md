# @efs/fixture

A local EFS chain for live-chain tests. `startFixtureChain()` runs the contracts' own fixture tool from the snapshot
this package was built with:
- anvil on a free loopback port;
- the genesis deployment and the ten Files Types;
- the seed: the root, `docs/`, and four files (`readme.txt` inline, `big.bin` as a span tree, `remote.txt` at an
  external web3:// locator, `kite.txt` at an external bzz:// root), all owned by the fixture principal (anvil account
  #0).

anvil's ten default accounts stay unlocked, so a test wallet can forward `eth_sendTransaction` to anvil. That is the
same path a real wallet takes through `createWriter({ authorizer: { kind: "eip1193", profile: "direct", … } })`.
`chain.wallet(account?)` is that test wallet: an EIP-1193 provider for one unlocked account (default the fixture
account). It answers `eth_accounts` with the account, forwards everything else to anvil, refuses to send from another
account (4100), and throws a node error with its JSON-RPC `code` and `data`.

Node only. Needs `anvil` (Foundry; CI pins 1.8.3) and `perl` (the watchdog that stops anvil after `ttlSeconds`).
The contracts commit is in `contracts/PROVENANCE.json` and `chain.contracts.commit`: vendor this tarball together
with the `@efs/sdk` tarball packed from the same commit.

```js
import { startFixtureChain } from "@efs/fixture";
import { createEfs } from "@efs/sdk";
import { createWriter, memoryJournal } from "@efs/sdk/actions";

const chain = await startFixtureChain(); // { name, rpcUrl, chainId, deployment, accounts, seed, wallet, contracts, stop }
const efs = createEfs({ rpcs: [chain.rpcUrl], deployment: chain.deployment });
const wallet = chain.wallet(); // signs as chain.accounts.fixture.address, the seed's author
const writer = await createWriter(efs, {
  authorizer: { kind: "eip1193", profile: "direct", provider: wallet, account: wallet.account },
  journal: memoryJournal(),
});
// … plan an edit of chain.seed.files[0], then writer.runSequence(plan.parts) …
await chain.stop();
```

Options: `anvilPath` (an `anvil` binary; default `anvil` on PATH), `port` (default: a free port), `ttlSeconds`
(default 900; 0 = never), `home` (lease and state directory; default a temporary one, removed by `stop()`),
`chainId` (default 31337; the deployment is built for that chain, e.g. a sticky id per worktree so wallets keep
them apart) and `name` (the lease name; default a unique one per process; letters, digits, `.`, `_`, `-`, at most
64).

A chain left running under a sticky `name` (its process died without `stop()`) makes the next start fail as already
leased. `stopFixtureChain({ name, home })` stops it and removes its state; it is a no-op when nothing is leased under
that name, and it signals only the anvil whose pid, start time and command match the lease:

```js
import { startFixtureChain, stopFixtureChain } from "@efs/fixture";

const opts = { name: "efs-dev-3f9a1c", home: ".efs-dev/fixture", chainId: 3133742, ttlSeconds: 86_400 };
const chain = await startFixtureChain(opts).catch(async (e) => {
  if (!/already leased/.test(String(e))) throw e;
  await stopFixtureChain(opts); // this worktree's own orphan
  return startFixtureChain(opts);
});
```

The keys are anvil's public development keys: never use them with value. License: MIT.
