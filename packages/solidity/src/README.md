# @efs/solidity

The EFS on-chain SDK: Solidity interfaces and `internal` libraries that you compile into your own contract, so your
contract reads and writes the Ethereum File System as itself. Nothing is deployed or linked: the ledger records
your contract's own principal as the author of every write it makes, never the account that called it.

**Status: EFS SDK 0.1, prerelease `0.1.0-alpha.0`.** The package is publishable but has not been published yet; the
install commands below work once it is.

## Install

| Tool | Install | Remapping |
| --- | --- | --- |
| npm + Hardhat | `npm install @efs/solidity` | none (`import "@efs/solidity/...";` resolves through node_modules) |
| npm + Foundry | `npm install @efs/solidity` | `@efs/solidity/=node_modules/@efs/solidity/` |
| Foundry + Soldeer (git tag) | `forge soldeer install efs-solidity~0.1.0-alpha.0 --git https://github.com/efs-project/sdk-v2.git --tag solidity-v0.1.0-alpha.0` | `@efs/solidity/=dependencies/efs-solidity-0.1.0-alpha.0/packages/solidity/src/` |
| `forge install` | `forge install efs-project/sdk-v2@solidity-v0.1.0-alpha.0` | `@efs/solidity/=lib/sdk-v2/packages/solidity/src/` |
| Release archive | unpack `efs-solidity-<version>.tar` into `lib/` | `@efs/solidity/=lib/efs-solidity-<version>/src/` (its `remappings.example.txt`) |

Supported compilers: solc 0.8.27 to 0.8.37 (`pragma ^0.8.27`), EVM cancun and prague, and osaka from 0.8.37
(`compat.json` in the repository lists every combination; each is compiled with and without via-IR).

## Import paths

```solidity
import {Action, Coordinate, Native, Purpose} from "@efs/solidity/interfaces/Actions.sol";
import {ILedger} from "@efs/solidity/interfaces/ILedger.sol";        // the write lanes
import {ILedgerHot} from "@efs/solidity/interfaces/ILedgerHot.sol";  // the ledger's own getters
import {EfsNative} from "@efs/solidity/lib/EfsNative.sol";          // write as your contract
import {EfsFiles} from "@efs/solidity/lib/EfsFiles.sol";            // files, names, folders
import {EfsTopics} from "@efs/solidity/lib/EfsTopics.sol";          // topics, tags, labels, properties
import {Keys} from "@efs/solidity/lib/Keys.sol";                    // every id derivation
```

| Path | What |
| --- | --- |
| `interfaces/` | the ledger, reader, registry and gateway interfaces, actions, errors, results and views (outside the contracts' `internal/`) |
| `lib/Keys.sol` | every id derivation: principals, Realm origin and id, Types, records, subjects, positions, bindings, scopes, posting lists |
| `lib/EfsNative.sol` | writing as your contract on the native lane: principal, nonce, bind (execution set + acceptance profile), action builders, one-shot writes, retry classes |
| `lib/EfsFiles.sol` | Files bodies and recipes: create a file or folder, edit, rename/move, remove, hide, restore, names, large files (chunks, spans, content and external descriptors) |
| `lib/EfsTopics.sol` | topics as paths of words, tags and "not this", labels, properties, `SAME` and `BROADER` |

Every file is copied byte for byte from `efs-project/contracts-v2` at the commit named in
[`PROVENANCE.json`](PROVENANCE.json), which lists every file's sha256. The repository's `generate:check` fails if any
file differs from the vendored contracts release. Files import each other by relative path, so the package works
under any mount point.

## What a contract can do today

**Write** (all of it, as your contract's principal, in one atomic publication per `execute`):

- publish records, create subjects, bind, unbind, release, withdraw: `EfsNative` (`publish`, `create`, `bind`,
  `batch`, `tryExecute` with retry classes), bound to the live execution set and acceptance profile
  (`EfsNative.currentBind`);
- files: `EfsFiles.createFile`, `edit`, and large files through `storeContent` + `createFileRef`/`editRef`
  (canonical chunking, `split`/`slice` across publications);
- names: the `files-name/3` record is published with the file (`withName`);
- folders: `EfsFiles.createFolder`, `move`, `remove`, `hide`, `restore`; a place may be a folder you created, any
  home (an address) or a registered topic;
- topics and tags: `EfsTopics.registerPath`, `tag`, `deny`, `label`, `property`, `same`, `broader`.

The Type ids are inputs (`EfsFiles.Types`, `EfsTopics.Types`): take them from the deployment document's `typeIds`.
They are the same on every Realm for one declaration key.

**Read**, through interfaces only (no library helpers yet):

- the ledger's own getters, with no other address: `ILedgerHot.head(bindingKey)`, `recordHeader`, `bodyWord`,
  `nonceOf`, `subjectCreatedAt`, `publicationAt`. With `Keys.binding` and `EfsFiles.folderPosition`/`headPosition`
  these load any one author's file by name, which is what the example below does;
- the ledger facets `ILedgerReads` (`record`, `bodySlice`, `head`, `evidence`) and `ILedgerViews` (`heads`,
  `headsAt`: first-touch over an ordered list of principals, `historyAt`);
- the readers: `ILensReader` (`resolve`, `resolveRecord`, `list`), `IFilesPageReader` (`lookupName`,
  `listDirectory`), the topic readers (`ITopicMineReader`, `ITopicEveryoneReader`, `ITopicLookupReader`) and the
  `web3://` content server (`IWeb3Content.serveRevision`). Their addresses are in the deployment document (the
  ledger's `readerDirectory()` lists readers too, advisory).

**Waits for the read half** (a library in the contracts' places release): helpers that walk a path of names under a
Lens, open a file and assemble a large file's chunks and spans with its sha256 checked, page a folder or a topic, and
read a tag's fold. Until then a contract calls the read interfaces above itself.

## Example: save a file and load it back

[`examples/FileBox.sol`](https://github.com/efs-project/sdk-v2/blob/main/packages/solidity/examples/FileBox.sol)
in the repository saves a file into the contract's own home and reads it back on chain. The SDK's integration
test deploys it on a fixture chain and reads the same bytes through `@efs/sdk`. The heart of it:

```solidity
// save: a new file the first time a name is used, an edit afterwards
bytes32 me = EfsNative.myPrincipal(ledger);
(Action[] memory a, bytes[] memory b, bytes32 file, bytes32 revision) =
    EfsFiles.createFile(types, me, home(), bytes32(++created), name, data, nameIsNew);
EfsNative.batch(ledger, EfsNative.nextNonce(ledger), EfsNative.currentBind(ledger, a), a, b);

// load: my FOLDER head at (home, name) → the file; the file's HEAD → the revision; its body after the header
(, , , , , , bytes32 file, ) =
    ILedgerHot(address(ledger)).head(Keys.binding(me, EfsFiles.folderPosition(home(), name)));
(, , , , , , bytes32 revision, ) =
    ILedgerHot(address(ledger)).head(Keys.binding(me, EfsFiles.headPosition(file)));
// files-root/1 = file ‖ form ‖ document; read it with recordHeader + bodyWord
```

Any EFS client sees that file at `/<contract address>/<name>` under a Lens that holds the contract's principal
(`Keys.contractPrincipal(realmOrigin, contract)`).

Publishing this source verifies nothing about any deployed contract. Pin a deployment with the TypeScript SDK
(`efs.pin()`), which checks the live code hashes.

License: MIT.
