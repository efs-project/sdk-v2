# @efs/solidity

The EFS on-chain SDK: Solidity interfaces and `internal` libraries that you compile into your own contract, so your
contract reads and writes the Ethereum File System as itself. Nothing is deployed or linked: the ledger records
your contract's own principal as the author of every write it makes, never the account that called it.

**Status: EFS SDK 0.1, prerelease `0.1.0-alpha.0`.** The package is publishable but has not been published yet, and
the `solidity-v0.1.0-alpha.0` tag does not exist yet. The npm rows below work once the package is published, and the
Soldeer and `forge install` rows once the tag exists. Until then, pack it yourself (below the table).

## Install

| Tool | Install | Remapping |
| --- | --- | --- |
| npm + Hardhat (once published) | `npm install @efs/solidity` | none (`import "@efs/solidity/...";` resolves through node_modules) |
| npm + Foundry (once published) | `npm install @efs/solidity` | `@efs/solidity/=node_modules/@efs/solidity/` |
| Foundry + Soldeer (git tag) | `forge soldeer install efs-solidity~0.1.0-alpha.0 --git https://github.com/efs-project/sdk-v2.git --tag solidity-v0.1.0-alpha.0` | `@efs/solidity/=dependencies/efs-solidity-0.1.0-alpha.0/packages/solidity/src/` |
| `forge install` | `forge install efs-project/sdk-v2@solidity-v0.1.0-alpha.0` | `@efs/solidity/=lib/sdk-v2/packages/solidity/src/` |
| Release archive | unpack `efs-solidity-<version>.tar` into `lib/` | `@efs/solidity/=lib/efs-solidity-<version>/src/` (its `remappings.example.txt`) |

**Today: the packed tarball.** In a checkout of the sdk-v2 repository, `node tools/pack.mjs --only solidity` writes
`.packs/efs-solidity-0.1.0-alpha.0.tgz` and the release archive `.packs/efs-solidity-0.1.0-alpha.0.tar`. In your
project, `npm install <path to>/efs-solidity-0.1.0-alpha.0.tgz` installs the tarball as `@efs/solidity`, and the npm
rows' remappings then apply unchanged; or unpack the archive as in the last row.

Supported compilers: solc 0.8.27 to 0.8.37 (`pragma ^0.8.27`), EVM shanghai (the Humanode profile), cancun and
prague, and osaka from 0.8.37 (`compat.json` in the repository lists every combination; each is compiled with and
without via-IR, the package sources and the contracts' own examples built against the packed package).

## Compiler settings: via-IR

**No library here needs via-IR.** Every `EfsFolders` entry point, `newFolder` included, compiles from a call site
with and without via-IR (`viaIR` in standard JSON, `via_ir` in Foundry, `viaIR` in Hardhat's solidity settings), on
every supported solc (0.8.27, 0.8.30, 0.8.37) and every supported EVM (shanghai, cancun, prague, osaka), with the
optimizer on at 200 runs. The contracts' own examples build both ways on all of those combinations: `FilesKeeper`
(its `makePlace` calls `newFolder`) and `ConfigUser`, and `PropertyKeeper` and `PayoutBoard` (properties and labels).
Before [contracts-v2 issue 45](https://github.com/efs-project/contracts-v2/issues/45), a contract calling
`newFolder` needed via-IR.

Two limits stay:

- **Your own function can still need via-IR.** A caller that holds many local values of its own around a library
  call can run out of stack (`Stack too deep`) at that call without via-IR. That is the caller's function, and
  splitting it (or turning via-IR on) is the cure.
- **Only `EfsFolders` is held to this entry point by entry point** (the contracts build one caller for each of its
  functions on both code generators). `EfsRead`, `EfsProperties` and the other libraries are held to it only
  through the examples that call them, so a function no example calls is not promised.

## Import paths

```solidity
import {Action, Coordinate, Native, Purpose} from "@efs/solidity/interfaces/Actions.sol";
import {ILedger} from "@efs/solidity/interfaces/ILedger.sol";        // the write lanes
import {ILedgerHot} from "@efs/solidity/interfaces/ILedgerHot.sol";  // the ledger's own getters
import {EfsNative} from "@efs/solidity/lib/EfsNative.sol";          // write as your contract
import {EfsFiles} from "@efs/solidity/lib/EfsFiles.sol";            // files, names, folders
import {EfsTopics} from "@efs/solidity/lib/EfsTopics.sol";          // topics, tags, labels, properties
import {EfsRead} from "@efs/solidity/lib/EfsRead.sol";              // read as a contract: names, files, pages
import {EfsProperties} from "@efs/solidity/lib/EfsProperties.sol";  // properties and labels, set and read
import {EfsFolders} from "@efs/solidity/lib/EfsFolders.sol";        // New folder, the walk, unpin
import {Keys} from "@efs/solidity/lib/Keys.sol";                    // every id derivation
import {BindingIds} from "@efs/solidity/lib/BindingIds.sol";        // a CUSTOM Type's two binding ids
```

| Path | What |
| --- | --- |
| `interfaces/` | the ledger, reader, registry and gateway interfaces, actions, errors, results and views (outside the contracts' `internal/`) |
| `lib/Keys.sol` | every id derivation: principals, Realm origin and id, Types, records, subjects, positions, bindings, scopes, posting lists |
| `lib/EfsNative.sol` | writing as your contract on the native lane: principal, nonce, bind (execution set + acceptance profile), action builders, one-shot writes, retry classes |
| `lib/EfsFiles.sol` | Files bodies and recipes: create a file or folder, edit, rename/move, remove, hide, restore, names, large files (chunks, spans, content and external descriptors) |
| `lib/EfsTopics.sol` | topics as paths of words, tags and "not this", labels, properties, `SAME` and `BROADER` |
| `lib/EfsRead.sol` | reads under an ordered list of authors: an entry, a file and its bytes, a path, a byte range, your own statement at a position, a page of a folder, the sub-folders at a shared place |
| `lib/EfsProperties.sol` | properties and labels: set an address, "not this", take back, your own statement; read one value, an address, a label or text under a list of authors, every author's value, a page of a subject's properties |
| `lib/EfsFolders.sol` | folder marks: New folder, the walk on save, unpin and the cascade |
| `lib/BindingIds.sol` | a CUSTOM Type's two binding ids: `authorizationId` (what a creator signs; names the chain and the registry; `ITypeRegistry.bindingDigest` takes it) and `bindingId` (what the registry stores and `binding()` returns; no chain). Never interchangeable |

These libraries move only with the pin: each is the contracts' own file at the commit in `PROVENANCE.json`, never
edited here, and a newer version comes in only when the whole snapshot moves to a new commit.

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
- topics and tags: `EfsTopics.registerPath`, `tag`, `deny`, `label`, `property`, `same`, `broader`;
- properties: `EfsProperties.setAddress`, `deny` ("not this"), `release` (take it back);
- shared places: `EfsFolders.newFolder` (New folder: the registrations, the walk's marks and the pinned mark),
  `walk`, `unpin` and the cascade.

The Type ids are inputs (`EfsFiles.Types`, `EfsTopics.Types`): take them from the deployment document's `typeIds`.
They are the same on every Realm for one declaration key.

**Read** with the libraries, as your contract, under an ordered list of authors you pass (your trust decision; a
contract's own principal is `EfsNative.myPrincipal`, never its bare address):

- `EfsRead`: `exists`, `entry`, `file`, `read` and `readRevision` (a file's bytes, bounded), `resolvePath` and
  `readPath` (a path of names), `readRange`, `content` and `location` (bytes kept outside the record), `own` and
  `ownEntry` (your own statement and its revision, which a write must expect), `list` and `listWithin` (a page of
  a folder; `listWithin` with a gas budget), `children` (the sub-folders at a shared place), `tagged`, `taggedByAny` and `first`;
- `EfsProperties`: `value`, `addressOf`, `subjectOf`, `label`, `text`, `readText`, `displayName`, `anyOf`, `list` (a
  page of a subject's properties) and `own`.

Each returns its answer or reverts with an error that says why; "could not tell" is never returned as "no".
Or call the interfaces yourself:

- the ledger's own getters, with no other address: `ILedgerHot.head(bindingKey)`, `recordHeader`, `bodyWord`,
  `nonceOf`, `subjectCreatedAt`, `publicationAt`. With `Keys.binding` and `EfsFiles.folderPosition`/`headPosition`
  these load any one author's file by name, which is what the example below does;
- the ledger facets `ILedgerReads` (`record`, `bodySlice`, `head`, `evidence`) and `ILedgerViews` (`heads`,
  `headsAt`: first-touch over an ordered list of principals, `historyAt`);
- the readers: `ILensReader` (`resolve`, `resolveRecord`, `list`), `IFilesPageReader` (`lookupName`,
  `listDirectory`), the topic readers (`ITopicMineReader`, `ITopicEveryoneReader`, `ITopicLookupReader`) and the
  `web3://` content server (`IWeb3Content.serveRevision`). Their addresses are in the deployment document (the
  ledger's `readerDirectory()` lists readers too, advisory).

**Paging a folder from a contract (`EfsRead.list`).** The page is read as the chain is now (unpinned), so a
listing a contract walks across several calls is not one snapshot: a continuation passed back after any listed
author's entries at the place changed is refused (`E_EFS_READ(WHAT_FOLDER, BASIS_STALE)`), and the caller starts
again from an empty continuation. `maxRows` bounds the rows the reader returns, skipped ones included, so a page may
hold fewer rows than asked, even none, while the listing goes on: only an empty `next` ends it. `0` sets no row bound,
and the page then ends where gas runs short; a page that stops short without a continuation reverts
(`E_EFS_READ(WHAT_FOLDER, UNKNOWN)`). A place whose index does not vouch for every author's list reverts
`E_EFS_NOT_WHOLE` rather than return part of it. `EfsRead.list` keeps no gas back: with many masked or silent
authors ahead of a visible entry, even `maxRows = 1` can run out of gas, so use it off chain or on a folder whose
authors you trust.

**Paging with a gas budget (`EfsRead.listWithin`).** A contract that lists, inside a transaction, a folder an author
it does not control can write to calls `listWithin(r, place, authors, continuation, maxRows, gasReserve)`: `list`
with the same rows and checks, where the reader stops "before the next thing it would read (a live entry, or a word
of 256 places of an author's list)" once its gas left is below `gasReserve`, and hands back one page, `next`,
`skipped` and `done`. Only `done` ends the folder: a page that is not `done` may have no rows and still move on (a
page that stops inside a released stretch is one), and a page that has no row and passed nothing at all reverts
`E_EFS_READ(WHAT_FOLDER, LIMIT_EXCEEDED)`.

**Count `skipped` before you call a page or a folder empty.** A row the library drops (one the reader marks as
breaking a file law) is counted in `skipped` and is not in `rows`, and it can be the only row a folder has. A folder
is empty only when every page, through the `done` one, had no row and `skipped` 0.

**`gasReserve` is a stop threshold, not gas you get back.** The reader tests it before each read and then does that
read whatever it costs. The library's comment says it must cover, with room to spare:

1. one more read after the test passed: one word of a list (one storage read in the index's bitmap store, about
   5,700 gas cold, 7,900 for the first), or one entry (a handful of cold storage reads, growing with the number of
   authors listed before the one who holds it);
2. what the scan does between two tests besides the read: closing an author's list and opening the next;
3. returning the page (the reader encodes every row found so far; `maxRows` bounds it);
4. whatever your contract does after the call returns, plus the 1/64 the EVM keeps back at each call.

Because the reserve is tested before every word, a released stretch of any length costs a page at most one word past
the threshold. That holds for the files page reader of this release. **A files page reader deployed before it tests
the reserve only at a live entry and walks a whole stretch first**: against such a reader, add the stretch (22 gas a
released entry). The library's comments on `listWithin` give the measured costs (contracts-v2 issues 32 and 53).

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
