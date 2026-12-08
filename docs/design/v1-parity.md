# v1 parity: what the v1 SDK did, and where v0.1 stands (AUDIT, 2026-12-04)

**Status: audit, not a plan.** Three expert reviews compared the v1 SDK (efs-project/sdk main d7059fa) with this
repository (main 8a7bf76), capability by capability, and checked every row in code (v1 read only through `git show`
and `git grep`). Each slice was audited separately: writes and carriers; reads and Lenses; tags, names and links.
Their tables are merged here. Paths are under `packages/sdk/src/` unless another repository is named.

**Update, 2026-12-04 (branch feat/2026-12-04-parity):** gaps 1, 2, 3, 4, 7, 12 and 14 are built, and so is a read of
a file's other locations (`otherLocations`, which v1 had as `mirrors.list`). Gap 10 followed, in part (branch
feat/2026-12-04-withdraw-location). Their rows below say what shipped; the gap list marks them **Built**.

**How to read a row.**
- **SAME:** v0.1 does what v1 did, perhaps in another shape.
- **DIFFERENT-BY-RULING:** v0.1 does it differently because an owner ruling says so.
- **PARTIAL:** some of it, or only through low-level calls.
- **MISSING:** v1 had it; v0.1 doesn't.
- **BLOCKED:** v1 had it; the chain can't hold it until an open owner question is answered (the row names it). There
  is nothing for the SDK to read yet, so nothing to build.
- **V2-ONLY:** v0.1 has it; v1 didn't.

**Sizes.**
- **S:** SDK only, under a day.
- **M:** SDK only, a day or two, perhaps with one small convention to agree.
- **L:** needs contracts work, a design, or an owner ruling first.

Some v1 rows were stubs that threw `NotImplemented` (sorts, offline reads, `fs.preview`, `efs.batch()`). They are
counted as v1 not having the feature.

## Writes

| Capability | v1 | v0.1 | Status | Size |
|---|---|---|---|---|
| Create a file | `fs.write(path, bytes)` | `planCreateFile` (files/entries.ts), then `runSequence` | SAME | – |
| Edit (a new revision) | `fs.write` to an existing path | `planEditFile` (files/edit.ts): base revision, CAS, guard | SAME | – |
| Create a folder | only implicitly: `createParents` (default true) minted missing parents | `planCreateFolder`, one level; `planCreateFile` refuses FOLDER_ABSENT | PARTIAL | M |
| Move, rename | none | `planMoveEntries` (RELEASE + BIND, one publication) | V2-ONLY | – |
| Remove | `pins.unplace` | `planRemoveEntries` (RELEASE, or UNBIND with `hide`) | SAME | – |
| Restore, hide, unhide | none | `planRestoreEntries`, `planHideEntries`, `planUnhideEntries`, `listRemoved` | V2-ONLY | – |
| Hardlink (one content, a second name) | `pins.place(anchor, dataUID)` | `planLinkEntries` (files/entries.ts): the name record when missing, then a FOLDER bind to an existing file, no RELEASE; files only (a subject the Lens shows no version of is `NOT_A_FILE` or `NOT_IN_LENS`); `alsoPlaced` in the review | SAME | – |
| Folder overview (README) | `fs.setOverview`: a README.md tagged `system` | `planReadme` (files/readme.ts): README.md, no media type; a convention, not a ruling; no `system` tag (see Tags) | SAME (by convention) | – |
| On-chain bytes | one SSTORE2 chunk, at most 24,575 B | inline, chunk or span-tree records, `maxParts` 64 × 16 KiB ≈ 1 MiB, raisable | DIFFERENT-BY-RULING (greenfield) | – |
| EIP-5792 batching | detection only; `efs.batch()` not implemented | `wallet_sendCalls` for consecutive parts | V2-ONLY | – |
| Journal, resume, reconcile | `resume` refused; errors carry `landed` | journals, `resume`, `reconcileSequence`, `pendingSequences`, `abandon` | V2-ONLY | – |
| Preview and gas planning | `fs.preview` not implemented | `review`, `splitPublications`, `gasLimitOf`, the fee-schedule check, RESPLIT | V2-ONLY | – |
| Read-set guard | none | `guard` auto, always or never | V2-ONLY | – |
| Fees | the wallet's | the wallet's (EIP-1193); a local account signs 2 × base + tip | V2-ONLY | – |
| Wallet or signer | EIP-1193 or a viem WalletClient | `Authorizer`: EIP-1193 or a local `signTransaction`; WALLET_MISMATCH | SAME | – |
| Smart-contract wallets | wrote from whatever account the wallet used | key principal only (`keyPrincipal`, actions/writer.ts) | PARTIAL | L |
| Account capabilities | `account.capabilities()`: EOA, smart or 7702; one-signature; gasless | `atomicBatchSupport` only | PARTIAL | S |
| Raw writes | `eas.attest`, `multiAttest`, `revoke` | `planActions` / `planSequence` with raw ledger actions | DIFFERENT-BY-RULING | – |
| Indexing repair | `efs.index(uid)` | not needed: indexing is mandatory | DIFFERENT-BY-RULING | – |
| Cancel, progress | AbortSignal, `onProgress` | `CallOpts.signal`, `SequenceOpts.onProgress` | SAME | – |
| Errors | thrown subclasses (WriteRevertedError, UserRejected, …) | result unions with `Reason`; `EfsFault` for misuse and damage only | SAME (shape differs) | – |

## Content, carriers and mirrors

| Capability | v1 | v0.1 | Status | Size |
|---|---|---|---|---|
| External content | `mirrors: string[]` with the bytes; the SDK hashed them | `ExternalContent {locator, length, sha256}`, one locator per revision | PARTIAL | S |
| Add a location later | `mirrors.add` | `planAddLocation` (files/location.ts) | SAME | – |
| List a file's locations | `mirrors.list(dataUID, { lens })` | `otherLocations` (files/siblings.ts): the digest list in the order a read tries it under a Lens, each with its publisher (`stranger` outside the Lens, `withdrawn` last), with coverage; at most the oldest and newest 16 of a longer list (LIMIT) | SAME | – |
| Remove a location | `mirrors.remove` (revoke) | `planWithdrawLocation` (files/location.ts): one WITHDRAW of your first publication of the location's record, by its id or that admission; the review says how many other publications keep it listed (`keptListedBy`); a location you didn't publish first, a reuse or a later publication of your own included, is refused NOT_FIRST_PUBLISHER; adding a location you withdrew is planned with a notice that it can't be withdrawn again (WITHDRAWN_BEFORE) | PARTIAL (v1 removes any mirror of your own; v2 withdraws only the first publisher's publication) | M |
| Check a location before publishing | parsed only | fetched and checked (length, sha256); LOCATION_UNVERIFIED; `checkRetrieval` | V2-ONLY | – |
| Schemes | ipfs, ar, bzz, https, http, data, web3, magnet, and any custom scheme (ADR-0056); 8,192 B | https, http, ipfs, ar, bzz, data, web3; canonical spelling; 2,048 B | PARTIAL (no ruling found) | L |
| Upload | none | `uploadToSwarm`, `swarmStamp` (the app's own Bee) | V2-ONLY | – |
| Gateways | ipfs.io, dweb.link and arweave.net by default; per call `transports`, `allowHosts` | none by default; the app names them; per call `allowOrigins` | DIFFERENT-BY-RULING (D14) | S |
| Verification | the winning attester's `contentHash`; mismatched bytes returned, marked | length and sha256 from the descriptor, span chunks by record id; bytes only when VERIFIED | SAME (stricter) | – |
| Range reads, streams | none (buffered, 50 MB) | `readRange`, `fileChunks`, `streamFile`, `streamUnverified` | V2-ONLY | – |
| Byte caches | none | `memoryByteStore`, `indexedDbByteStore`, re-verified on read | V2-ONLY | – |

## Reads and Lenses

| Capability | v1 | v0.1 | Status | Size |
|---|---|---|---|---|
| Read a file by path | `fs.readText('/a/b')`, `readJson`, `readBytes` | `readPath`, `readText`, `readJson` (files/read.ts), from the Realm root or `from`; results with a `stage`, never thrown | SAME | – |
| Open an exact version | `fs.read(DataRef)` | `openFile(RevisionRef)`, `openObject` | SAME | – |
| Metadata without bytes | `locate`, `info`, `exists` | `openFile`, `lookupEntry` | SAME | – |
| Folder listing | `fs.list` → iterator, `byPage`, `toArray` | `listFolder` (one page, ≤ 64); `walkFolder` (every page) and `listFolderAll` (bounded) in files/walk.ts | SAME | – |
| Look up one name | `exists`, `locate` | `lookupEntry` (the Lens's choice, every candidate, `conflict`) | SAME | – |
| Path resolution | from the root, opt-in symlinks | `resolvePath` from an explicit parent (each segment's author), `readPath` from the Realm root, `openPath`, `openHome`, `folderNames` | PARTIAL (no symlinks) | S |
| Default Lens | `opts.lens` → config → the wallet → the system account | `o.lens ?? efs.lens.default` (the document's `defaultLensPrincipals`) | SAME | – |
| Mine first, place | build it yourself | `efs.lens.mineFirst`, `efs.lens.place` | V2-ONLY | – |
| An explicit Lens | `lens(addrs)` up to 20; `identity('x.eth')` | `efs.lens.from(...)` up to 64; no ENS | PARTIAL | M |
| A blank Lens (everyone) | threw `LensRequired` | MISUSE / INVALID for files and folders; everyone exists in the tag reads and `fileVersions` | PARTIAL | L |
| Everyone's versions of a file | none | `fileVersions` (Lens tier, creator, public tier) | V2-ONLY | – |
| Paging | an opaque string cursor | `FolderCursor` bound to folder, Lens and kinds; coverage COMPLETE / PARTIAL / UNKNOWN | SAME (stronger) | – |
| Freshness | always `current` | `Basis` on every result; the read floor (BEHIND); `onCaughtUp` | V2-ONLY | – |
| Offline reads | stubs that threw | none | MISSING (v1 never worked) | L |
| Results | thrown errors; absence as `null` | status unions; proven absence kept apart from UNKNOWN | DIFFERENT-BY-RULING | – |
| Folder overview | `fs.overview(path)` | `findReadme(rows)` over a listing (files/readme.ts), a convention, not a ruling | SAME (by convention) | – |
| Fixtures, replay | none | `@efs/sdk/fixtures`, `createRpcReplay`, `mockBee` | V2-ONLY | – |

## Tags, filters and sorts

| Capability | v1 | v0.1 | Status | Size |
|---|---|---|---|---|
| Tag a thing | `tags.add(target, def, {weight})`, int256, a definition first | `planTag({topic, targets, number})`, 0..65,535, batched, paths registered | DIFFERENT-BY-RULING (T-2, T-4) | – |
| Take a tag back | `tags.remove` | `planUntag` | SAME | – |
| Deny ("not this") | a negative weight | `planDeny`, −1..−65,536 | DIFFERENT-BY-RULING (D-C, T-4) | – |
| One stance at (tag, thing) | `tags.active`, `tags.list(target, def, {lens})` | `tagAt` (tags/at.ts): the deciding Lens author and each Lens author's number, in one call | SAME | – |
| A thing's tags | none | `tagsOf`, `lensTagsOf` | V2-ONLY | – |
| Everything at a topic | none | `topicItems` (mine, everyone, raw, `below`), `placeCount` | V2-ONLY | – |
| Topic tree, word pages | flat `/tags/<name>` | `topicChildren`, `wordPage`, `topicPath`, `registerPathActions` | DIFFERENT-BY-RULING | – |
| Synonyms, broader terms | none for tags | `planSame`, `planBroader`, `topicSynonyms`, `topicItemsMerged` | V2-ONLY | – |
| A listing that hides tagged items | `fs.list({excludes, minWeights})`, `SAFETY_EXCLUDES`, on chain | `listFolder` filters by `kinds` only; the page reader's tag filter is S3, UNSUPPORTED | MISSING | M (SDK) / L (on chain) |
| The `system` tag, safety defaults | `SYSTEM_TAG_PATH`, `SAFETY_EXCLUDES ['system','nsfw']` | none | MISSING | L |
| Sorts | `sorts.*` threw; lists newest first | none; the order is per author, by first placement | SAME (neither sorts on chain) | – |
| Lists | `lists.get/entries/create/add/remove` | none: no list purpose in the contracts | MISSING | L |

## Properties

| Capability | v1 | v0.1 | Status | Size |
|---|---|---|---|---|
| Set a property | `props.set(uid, key, value)`, any string | raw `propertyAction`; a planner for labels only (`planLabel`) | PARTIAL | M (L for non-text values) |
| Read a property | `props.get`, `readReservedProperty` | labels only (`labelOf`); `mediaType` from the file name until the contracts ship properties | PARTIAL | S to M |
| List a subject's keys | `props.list` | none: keys are hashed | MISSING | L |
| Display names | none | `planLabel`, `labelOf`, `topicName`, `folderNames`, `principalDisplay` | V2-ONLY | – |

## Names, ENS and links

| Capability | v1 | v0.1 | Status | Size |
|---|---|---|---|---|
| Name rules | `encodeName`: NFC, reserved characters `%XX`-escaped | `checkName` (files-name/3 refuses `/ \ # ? % < > " \| : * ;`, a trailing dot, `~efs`, bidi) | DIFFERENT-BY-RULING | – |
| Word grammar and fold | none | `checkWord`, `foldWord` (interim ASCII fold) | V2-ONLY | L (the ruled NFKC_Casefold) |
| ENS | `identity('x.eth')` → address | none; a Lens link naming ENS is refused | MISSING | M + ruling |
| EFS links | none for EFS objects | `link`, `parseLink` (object, path, revision, home, topic, v1's `?lenses=` with `?lens=` still read), `@efs/sdk/links` | V2-ONLY | – |
| web3:// gateway | `efs.raw.router`; no URL builder | reads web3:// locations; no gateway address in efs-deployment/1, no formatter | MISSING | M + a document field |
| Homes (an address as a place) | none | `homeId`, `openHome`, tags and labels at homes | V2-ONLY | – |
| Schemas and Types | `EFS_SCHEMA_FIELDS`, `efs.decode(uid)` | `typeIds`, `topicTypesOf`; `recordId`, `typeId`, `positionKey` and `PURPOSES` exported from the root; no generic decode | PARTIAL | M / L |

## Versions, redirects and whiteouts

| Capability | v1 | v0.1 | Status | Size |
|---|---|---|---|---|
| Revision history | `redirects.history` (a supersededBy walk) | `OpenedFile.parent`, `revisionHistory` (files/history.ts), newest first, a bound per call | SAME | – |
| Redirects, aliases | `followRedirects`, `redirects.*` | none. In generation 1 a FOLDER bind's target must be a created file subject or a files-directory/1 record (FilesFinalValidator `_folderTarget`, codes 5 and 6), so a directory-alias/1 record can be admitted but never placed, and the page reader's ALIAS row never occurs. Allowing it is contracts QUESTIONS-FOR-JAMES item 39 (a new generation, or a reader convention) | BLOCKED (Q39) | L |
| Whiteouts (removed and hidden entries) | none (revoked reads as absent) | MASKED in open, lookup and resolve; `skipped.hidden`; `listRemoved` | V2-ONLY | – |

## The gaps, most useful first

**S, SDK only:**
1. **Built.** **Read by path in one call:** `readText` / `readJson` / `readPath` from `efs.deployment.root`, returning results, not throwing.
2. **Built.** **Walk a folder:** an async iterator and a bounded `toArray` over `listFolder`, paging on while a page has `next`.
3. **Built.** **One stance at (topic, thing):** `tagAt(place, thing, {lens})`, the deciding author and each Lens author's number.
   This is what an "is this nsfw under my Lens?" check needs.
4. **Built.** **`efs.capabilities` from the document:** `tags` is true when the document names the three topic readers,
   `homes` is true (every files deployment), and `properties`, `lists` and `web3Gateway` stay false, each until its gap
   ships. They were hard-coded false; nothing read them (client-v2 doesn't).
5. **Several locations in one save, and external content from bytes:** `locators: string[]`, and a form that computes
   length and sha256 itself.
6. **Account capabilities:** EOA, smart or 7702 by `getCode`, with the EIP-5792 capabilities.
7. **Built.** **Export `recordId`, `typeId`, `positionKey`** from the root entry point.
8. **Per-call transport order** (low value).

**M, SDK only (some need one convention):**
9. **`mkdir -p`:** create missing parent folders in the same publication (folder ids are deterministic).
10. **Built, in part.** **Remove a location:** `planWithdrawLocation` on WITHDRAW, which the planner already prices.
    v1 removes any mirror of your own; v2 withdraws only the first publisher's publication. A reuse, or a later
    publication of your own, is refused NOT_FIRST_PUBLISHER, and `planAddLocation` warns before you re-add a location
    you withdrew (WITHDRAWN_BEFORE), since the re-add can't be withdrawn.
11. **Properties on files:** `planProperty(subject, key, text | remove)` and a property read (generalise `labelsAt`).
    Needs a key convention.
12. **Built.** **Revision history:** the parent on `OpenedFile`, and a bounded walk.
13. **Built.** **Hardlinks:** `planLinkEntries`, a BIND with no RELEASE.
14. **Built.** **Folder overview:** read README.md; whose README, and hiding it, need a convention.
15. **Hide tagged items in a listing, SDK-side:** built on 3. A default safety list needs a ruling.
16. **web3:// gateway URLs:** a gateway address in the document (contracts) and a formatter in names/links.ts.
17. **ENS for a Lens or home input:** needs an L1 endpoint setting and a ruling (outside calls only on a click).
18. **Open any record:** `openRecord(id)` decoding by Type.

**L, contracts, design or a ruling first:**
19. **A blank Lens means everyone for files and folders.** Ruled 2026-12-03: everyone is one more Lens, last, and the
    newest file wins. Prototyped on a branch, not merged.
    Held with it, not built before James rules (seeder finding F1(c)): telling a reader whose Lens has no entry at a
    path that someone outside the view has one costs one more `postingHeadOf`; an exact count is about M, the same
    read Everyone needs.
20. Tag filters on chain (the page reader's S3).
21. Lists.
22. Redirects and aliases: blocked on contracts question 39 (may a FOLDER bind target an alias record?). No reader
    until it is answered: generation 1 has no alias rows to read.
23. Authoring from smart-contract wallets.
24. Custom locator schemes, magnet, IPNS.
25. Listing a subject's property keys.
26. The `system` tag and safety defaults.
27. The ruled fold, NFKC_Casefold (waits on the Unicode answer).
28. Offline reads (v1 never had them working).
29. Admitting an app's own Type.

## Docs out of step with the code

- api-0.1's original `FilesReader` sketch (`efs.files`, `history`, `placements`, `pathsOf`, `changedSince`,
  `listAll`, `ResultStore`, …; moved out of §5 to an appendix on 2026-12-04) and §7's `writer.plan.{mkdir,put,update,link,copy,batch}`, `Review.fee` and a bytes-in
  `PutContent` describe APIs that were never built. The export index at the end of api-0.1 matches the code; cite it.
- `maxParts` in files/edit.ts says "about 0.5 MB"; 64 parts of 16 KiB is about 1 MiB (LIMITATIONS.md is right).
