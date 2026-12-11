# Limits register (SDK v0.1)

At sdk-v2 main 9788128 (contracts 615b511, efs-gas-model/2); the removed-entry walk and the span tree rows as changed after it (PM 2026-12-08). Re-vendored on contracts e51cfe9 (efs-gas-model/3, keyed by build target and schedule): the model's stated bounds and the read rows below are updated; the deepest-tag word counts are still the 615b511 figures, not re-measured.

Every fixed number a caller of `@efs/sdk` can run into: a refusal, a truncated or partial result, or a cap on what one
call does. Internal chunk sizes a caller never sees (batching inside one read) are left out. James reviews this before
the freeze (PM, 2026-12-08). His rule: no fixed limit without a very good written reason; a read never refuses what
the chain holds; a loop guard is a caller-raisable work budget with "continue from here", never a "never".

**Source**: *chain* = the contracts refuse or cannot express more; *gas* = the vendored gas model (efs-gas-model/3,
contracts e51cfe9) or EIP-7825's per-transaction cap; *deployment* = the deployment document's `limits`; *SDK* = this
SDK's choice. **Raise**: the option that raises it, *continue* (the result carries a cursor), or *no*. **Flag** marks
an SDK choice without a strong reason, for James's review.

Removed on 2026-12-08 under the rule above: the 32-word cap on a shared path, the 32-level settings walk, the
64-level topic walks (`topicPath`, roll-up reads), the 32-word cap on `topicName`, and the 63-character cap on link
app and view ids. A path, a topic and a settings walk now go as deep as the chain holds; the only depth refusal left
is gas: a first TAG statement plans to 219 to 355 words on prague and 204 to 325 on amsterdam, by what already exists along the path (contracts floor-plan.json `deepestPaths`, reproduced by the SDK's floor-plan test); every other operation costs the same at any depth.

## Writes and planning

| Limit | Value | Source | Reason | Raise | Flag |
|---|---|---|---|---|---|
| Gas per transaction | the deployment's `chain.txGasCap`; 2^24 (16,777,216) when the document states none | chain (EIP-7825 where the chain has it; the document's cap otherwise) | prague and amsterdam: EIP-7825's protocol cap. Shanghai (Humanode Testnet 5) has no protocol cap: the document's cap is used (30,000,000 there; the chain's hard limit is 52,000,000) | the document's `chain.txGasCap` (no SDK option) | with no cap in the document a Shanghai chain still plans at 2^24 (owed, below) |
| Planning headroom | 15% of the cap | gas (`planning.headroomPercent`) | covers intrinsic gas, calldata and the model's worst under-prediction (3.41% at e51cfe9, prague/amsterdam execution gas) | `headroom` option | |
| One action that can't fit | refused `OVER_TX_GAS_CAP` with the model's figure (`~N gas …; the budget is B (cap C)`) | gas | e.g. a first tag deeper than 219 words on prague or 204 on amsterdam (the least that exists along the path; up to 355 / 325; 615b511 figures) | `txGasCap` on a chain with a larger cap | |
| Actions per publication | `limits.maxActionsPerPublication` (64) | deployment | the kernel's refusal | no (planners split) | |
| Binds per publication | `limits.maxBindsPerPublication` (64) | deployment | the kernel's refusal | no (planners split) | |
| Body bytes per record / per publication | `limits.maxBodyBytes`, `limits.maxBodyBytesPerPublication` (16,384) | deployment | the kernel's refusal | no (content is chunked) | |
| Read-set guard shape | 64 principals × 128 positions, 256 heads | deployment | `E_READSET_SHAPE` | no | |
| Parts one save may need | `maxParts` default 64 (about 1 MiB on chain) | SDK | a save of hundreds of transactions should be a choice, not a default | `maxParts` | Flag: 64 is a round number; the reason is cost, which the review shows anyway |
| Plan deadline | 900 s after the basis block | SDK | a stale plan expires instead of landing on moved state | `deadlineSeconds` | |
| Clock skew allowed | 900 s | SDK | a device clock far ahead of the chain is a fault | no | |
| Tip ceiling | 100 gwei | SDK | caps what a node's suggestion can make the user pay | `tipCeiling` | |
| Re-split depth / count | 6 levels (`MAX_SPLIT_DEPTH`); no fixed count of re-splits or re-groupings | SDK | each level at least doubles a part's pieces, and a re-split cuts between units, so the depth bounds the work; the loop goes again only on progress that can't repeat forever (a re-group strictly lowers `batchMax`, which stops at 1; a re-split strictly adds parts, at most the save's units), so a wallet that refuses everything can't loop a save | `resplit: "continue"` (the person's choice) | |
| Resend margin | 60 s before the deadline | SDK | a resend that can't land in time is not sent | no | |

## Reads

| Limit | Value | Source | Reason | Raise | Flag |
|---|---|---|---|---|---|
| Lens size | `limits.maxLensPrincipals`: the document's when it names one, else 64 (LensReader's `MAX_PRINCIPALS`, a constant of the reader code the document pins) | chain (LensReader, the topic and files-page readers) | the readers' bound: past it they answer LIMIT_EXCEEDED, so every read and planner refuses a larger Lens first with MISUSE naming the deployment's number (`checkLensSize`) | no | the contracts document does not name it yet (asked of the contracts dev); a link's Lens keeps the link grammar's own 64, as a parse never depends on a deployment |
| Folder page | 1 to 64 rows, default 50 | chain (one Lens resolution, one header read) | one page fits one read | *continue* | |
| `listFolderAll` | 1,000 rows (up to 10,000), 1,000 pages a call | SDK | a bound per call, not on the listing | `maxRows`; *continue* | Flag: 10,000 has no stated reason |
| Removed-entries page | 1 to 64 | chain (reader batch) | | *continue* | |
| Removed entry's last version | 32 versions of history a call (`HISTORY_WALK_VERSIONS`) | SDK | each version is one read: a listing of many deep histories stays bounded per call | `historyVersions` (to 32,767); *continue* (`resume` → `historyResume`) | |
| History walk in all | 32,767 versions (`MAX_HISTORY_VERSIONS`) | chain (`LedgerViews.historyAt` counts hops in a uint16, two a version) | the reader's own bound | no | |
| `revisionHistory` page | 1 to 100, default 32 | SDK | a bound per call | *continue* | Flag: 100 has no stated reason |
| `fileVersions` page | 1 to 150 | gas (`reads.recommended["prague/prague"].maxRows`) | | *continue* | always the prague/prague row, whatever the pair |
| Topic and lookup pages | rows default 50 / limit default 32, at most 64 | chain (reader batch; TopicLookupReader BY_NAME_MAX) | the reader's own page | *continue* | |
| Calls per topic page | 8 reader calls, 4 out-of-gas halvings | SDK | a padded list returns a page, never loops | *continue* | |
| `positionsAt` entries a call | by Lens size L, under the gas model's call cap less its margin (9,000,000): 92 (L 1), 81 (2), 45 (8), 13 (32), 5 (64); at most 256 | chain (LensReader `MAX_BUDGET`) / SDK (measured) | each entry reads every Lens author's head at its position, so a call's cost grows with L; the per-entry figures were measured on the prague fixture (2026-12-10, contracts e51cfe9, deciding author last) and sit above every measured point; the integration test holds each budget under the cap on the chain | `entries` (per page, not per call); a refused call halves the budget, 4 times | the gas model has no `list` row: owed by the contracts' read bounds (below) |
| Calls per `positionsAt` page | 8 reader calls; rows default 50, entries default 4 × the per-call budget; plus one `coverage` read per Lens author on the last page of a listing that ended over several calls | SDK | a list of hidden positions returns a page, never loops; the coverage reads are bounded by the Lens size (64) | *continue* | |
| Cursor de-duplication | 256 things remembered by default | SDK (default) | memory: the cursor carries them, so it grows with it | `dedupMemory` (at least 1); past it `dedup.state` is "BOUNDED" | |
| Synonym walk | 4 hops, 16 topics, 16 newest entries a list by default; the merged page walks 1,024 word-swap combinations by default | SDK (defaults) / chain (`scan`: the index's uint16) | spec defaults (synonyms); the walk is cycle-safe and stops at `maxTopics`, so each bounds only the reads the caller asks for, and a set that hit one says `limited` | `maxHops`, `maxTopics`, `scan` (to 65,535); merged: `synonyms.maxHops`, `maxLists`, `scan`, `swapWalk` | |
| Merged page | 8 rounds and 32 list calls a page; 64 word-swap paths checked | SDK (page budget) / chain (one records call of `maxReadIds`) | a page always returns; more comes from `next`; swaps past one records call say `limited` | *continue* / `limited: true` | |
| `fileNames` / `folderNames` | any count a call, read in the endpoint's batches (`maxBatch`, default 40; 40 at a time for an EIP-1193 provider); `scan` default 16, at most 65,535 | SDK (count, batch) / chain (`scan`: postingSliceOf takes a uint16 count) | the reads are in proportion to what the caller asks; each batch is one request with its own timeout | `scan`; the endpoint's `maxBatch` | |
| Languages per name read | any number a read, read in the endpoint's batches (`maxBatch`) | caller | each language is one `headsAt` per subject: the caller's list is the work asked for | — | |
| Other locations of a file | `scan` entries of the digest list, default 32 (`MAX_SIBLINGS`): the oldest half and the newest half when there are more; read in slices of 65,535 | SDK (default) / chain (`postingSliceOf` takes a uint16 count) | each entry is a record read and a possible gateway probe; both ends, so strangers appending can't push out the author's later location | `scan` (otherLocations), `otherLocationsScan` (whole-file reads, readPath); LIMIT says `listed`, `oldest`, `newest` | |
| File span tree | no depth cap; node budget ⌈length/8160 + 2⌉ × 65 reads (`SPAN_READS_PER_CHUNK`) | SDK | keeps a read's calls in proportion to the bytes asked for; 65 covers any balanced tree of full chunks (at most 51 levels for a uint64 length) | `spanReadsPerChunk` | |
| Bytes fetched | 50 MiB default | SDK | memory | `maxBytes` | |
| web3:// reads | 8,192 chunks, 1,024-byte minimum chunk, 10 × timeout | SDK | a hostile contract can't stream forever | `gateways.timeoutMs` | |
| Gateway redirects | 5 | SDK | HTTP practice | no | |
| `resolvePath` segments | none by default | caller | | `maxSegments` (opt-in guard) | |

## Settings, links and names

| Limit | Value | Source | Reason | Raise | Flag |
|---|---|---|---|---|---|
| Settings walk | the place to its first word, any depth | chain | | — | |
| Name / word / label | 255 bytes | chain (files-name/3, `TOPICS.wordMax`, `TOPICS.textMax`) | | no | the name's 255 is typed by hand; the generated `FILE_NAMES` carries no length |
| Lens in a link | 1 to 64 principals | chain (Lens size) | | no | |
| Link app / view id | lowercase, digits, hyphens; no length cap | SDK grammar | | — | |
| Locator | 2,048 bytes | chain (`locatorLength`) | | no | |
| Tag number | −65,536 to 65,535 | chain (`MAX_STRENGTH`) | | no | |

## Transport

| Limit | Value | Source | Reason | Raise | Flag |
|---|---|---|---|---|---|
| JSON-RPC batch | 40 calls | SDK (public endpoints measured: limit 50; Tenderly 429 from 50) | | `maxBatch` per endpoint | names reads batch 100 regardless |
| RPC attempt timeout | 10 s | SDK | | `timeoutMs` | |
| Gateway timeout | 10 s | SDK | | `gateways.timeoutMs` | |
| Behind-node wait | 4 s | SDK | | `reads.behindWaitMs` | |

## Owed after the build-targets re-vendor (PM 2026-12-09)

No code yet; each is written here so it is not lost.

- **The per-pair cap is generated and never read.** `GAS_SCHEDULES[pair].txGasCap` (null for shanghai/shanghai: a
  parameter with no default) is generated, but `txGasCapOf` uses 2^24 whenever the document states no cap, even on
  shanghai, where the model says there is no default. A Shanghai document without `chain.txGasCap` should be refused
  for planning or required to state one.
- **A document with no resolvable pair** (pair null, unknown, or not target/schedule) skips the fee-schedule probe
  and is treated as non-reservoir by `gasLimitOf`. Planning refuses it, so nothing is sent; reads still use the least
  bounds of every pair.
- **A deployment document should name the release its bytes came from**, so the SDK can say when its figures were
  measured on other bytes (the general case behind refusing efs-deployment/1 on shanghai). It belongs with the gas
  refit, before Sepolia.

## Owed after `positionsAt` (2026-12-10)

- **The gas model has no read bound for `LensReader.list`.** `positionsAt` budgets each call from its own
  measurement (`listCallEntries`, the Reads table). The bound belongs in `reads.recommended` beside the topic readers',
  per Lens size, measured on every pair; asked of the contracts dev with the folder-marks rows.

## Owed after the content twin (2026-12-11)

- **A repeat PUBLISH of a large body is under the model.** A content part now goes past a COMMITTED twin, so an
  edit republishes chunks already on chain more often. On prague (the fixture), one republished 8,192-byte
  `files-bytes/1` chunk adds 296,672 gas to its part (receipt gasUsed, the two-chunk part less the one-chunk one:
  132,984 calldata, 163,688 the rest), against the model's publishExisting + perByte × 8,192 = 176,725 + 11.8 × 8,192
  = 273,391: 8.5% over. A model row to refit: `publishExisting` is one constant whatever the body's size, while the
  repeat still carries and hashes the whole body. Not measured on shanghai or amsterdam. Until the refit,
  `test/integration/content-twin.test.ts` keeps its 15% tolerance.
