# Limitations

**Status: early development of EFS SDK 0.1.** Nothing is published. `@efs/sdk` and `@efs/fixture` are `private`;
`@efs/solidity` (`packages/solidity/src/package.json`) is publishable source, unpublished. An app that depends on the
SDK today pins a packed tarball of a named commit, as client-v2 does (`README.md`, "Packages and releases"). The API
can still change without notice.

**Implemented:**
- deployment pinning, and the read floor (a read is never served from a block older than one the client has read);
- verified byte reads (inline, span trees, external locations) and streaming;
- external carriers as one adapter each (IPFS, Arweave, Swarm), other locations of the same bytes through the digest
  list, reading a location before it is published, `planAddLocation`, and uploads to the app's own Bee
  (`@efs/sdk/swarm`);
- names, path segments, links and protocol ids;
- the write lifecycle (plan, review, send, reconcile, split saves) through durable journals (IndexedDB and Web Locks
  in browsers and workers, files in Node): each plan is journaled before it can broadcast and admitted by the ledger at
  most once; a lost response is AMBIGUOUS until reconcile settles it (api-0.1, "What a save guarantees");
- folders and homes (an address as a parent): list, look up, resolve paths and links; create, edit, move, rename,
  remove, restore, hide and unhide entries;
- tags: topics and homes as places, `planTag` / `planDeny` / `planUntag`; the Mine, Everyone and Raw reads; labels
  and topic names; file names in a topic; "same as", "broader", synonym gathering and the merged read.

**Not yet, and known limits:**
- **A stalled chain refuses every save until it makes a block** (client dev / PM 2026-12-06). A part's deadline is its
  basis block's timestamp + its window, so once this device's clock is past it the send is refused before signing
  (CHAIN_STALLED, with how long since the last block) instead of paying a fee for E_EXPIRED. Every plan's basis is the
  old head, so nothing goes until the chain moves (a dev chain with no block interval: mine one). The device's clock
  only refuses and never moves a signed deadline: a clock far ahead of real time refuses early, one behind can still
  send a part that expires.
- **`revisionPublisher` costs three or four additional rounds per open.** With the first admission from the
  record body read, the SDK checks `LedgerViews.records` alongside `LedgerReads.admission`, then reads `evidence`,
  then `publicationAt`. A cached body without its header needs `recordHeader` first, as do `fileVersions` and
  `revisionHistory` pages. Each round uses bounded batches. The evidence already includes the admission block;
  a "latest" pin does not establish finality, so publisher credit is read fresh. A future periphery
  `recordPublisher(ledger, ids[])` read could combine those checks.
- **Against the v1 SDK:** [`docs/design/v1-parity.md`](docs/design/v1-parity.md) compares the two capability by
  capability (2026-12-04) and ranks what v0.1 still lacks, with sizes.
- **The tag text rule (Q53, ruled: `efs/fold/1`).** In force since the re-vendor of contracts 06c8d97; joined emoji,
  flags and Persian and Indic joiners since the emoji release (contracts cc2411b). Its data is a lazy chunk (about 42
  KB gzipped, plus the 3.4 KB engine). `checkWord` never needs it, and a word it admits as it is folds to itself
  cold (`école`, a joined emoji, a flag: every word read from the chain). Only a non-ASCII word the grammar refuses
  as typed (`École`, `Straße`, a heart with U+FE0F, a joiner out of context) needs the data: a synchronous caller
  (`foldWord`, `checkStableWord`, `parseLink`, `placeId`, `namedKeyForm`) must `await loadWordFold()` first for it
  (else MISUSE `FOLD_NOT_LOADED`); the async reads and planners load it themselves.
- **No display helper for emoji yet.** A word never holds U+FE0F, so a heart shows as text-style where a font draws
  it so. The helper that puts U+FE0F back for display (after an emoji without Emoji_Presentation; contracts
  emoji-ids.md §2.4; display only, never an id) waits for the next contracts pin's `emojiPresentation` data; until
  then show the `label:und` text, which keeps the form that was typed.
  The write guard's refusal is now `not-own-fold` (code `NOT_OWN_FOLD`; it was `unstable-until-ruled` / `UNSTABLE`);
  with the ruled fold no typed word reaches it.
- **Plan-time reuse.** A part whose records all exist, or are being published by an attempt in flight, is still sent.
  An identical publish-only part (the same bytes saved again) is held back while its first attempt may still go out
  (ALREADY_ATTEMPTED). A content part (only files-bytes/1 and files-span/1 PUBLISHes) goes once that attempt is
  COMMITTED; any other publish-only part (a text/1 record) waits until it is final. Reuse is parked until after the
  MVP: it waits on a design note settling occurrences (what reads an author's own occurrence).
- **A second save's ledger nonce is checked against one journal only** (PM ruling 2026-12-11). A save started while
  another save's transaction from the same account waits to be mined (no receipt when read at the send) is held before
  the wallet (NOT_SENT NONCE_IN_FLIGHT, `nonceHolder`), but only when the earlier attempt is in the same journal (api-0.1, "A second save
  while the first one's transaction is unmined"). Two journals (another origin or app, another device, a separate
  `fileJournal` directory, a `memoryJournal` per tab) still both reach the wallet: one reverts on chain with its fee
  spent and resume completes it once finality proves it EXPIRED. Tabs of one origin share the IndexedDB journal.
- **A check beside an open wallet prompt answers BUSY** (issue 86). A send holds the account's lock through its
  wallet prompt. A check of another save of the account (resume, abandon, reconcileSequence, writer.reconcile) waits
  at most 300 ms in all for that lock to write what it read, then answers the last verified progress with BUSY (or
  UNKNOWN BUSY): nothing more is checked, sent or abandoned in that call, and a later check settles it. A client
  should not queue another blocking check at once on BUSY; its next timer tick is soon enough.
- **One owner per save: what it covers** (issues 81 and 82, ADR 0006). A second call on a save answers BUSY while
  another call owns it, through the save's lock. The lock is only as wide as the journal's `withLock`:
  - `memoryJournal()` locks within one JavaScript context; two pages with one memory journal each are two journals.
  - IndexedDB without Web Locks (`WebJournal.crossContext` false, a non-secure context) has no lock across tabs, so
    every paid step on it is refused: runSequence, resume, send, run and a batch answer `JOURNAL_NOT_EXCLUSIVE`
    (retry "never") before any plan is assigned, anything is written or the wallet is asked. Reads still work
    (reconcile, reconcileSequence, pending, pendingSequences), and a reconcile there never clears a part's link on a
    missing attempt. The same holds for any journal that sets `crossContext: false`. Save from a secure context
    (https, or localhost).
  - A custom journal must give exclusive `withLock` on any string key (save keys too, not only account keys). A journal
    that sets `crossContext: false` must implement `replaceIf` and `replaceSequenceIf`, and a wrapper over such a
    journal that overrides `put` or `putSequence` must override those too, or it misses those writes.
  - A save carries an ownership marker (`ownership: 1`) from its first record. A save without it was started by an
    older SDK: its parts already proven are reconciled (and finality settled), and a COMPLETE one reads as before, but
    any work left that no record proves safe (a part with no plan, whose link may have been lost; a plan with no
    attempt; a part to send again after a funds refusal or a proven non-send) is UNRESOLVED (retry "after-review"),
    in NOT_STARTED and PARTIAL saves alike. Resume never sends for an older save at all (no funds resend either): after
    reconciling, it answers the save's progress, so it asks no wallet, and Continue is never consent. The way out
    is the person's: check the wallet's activity, abandon, then start a separate save, which may cost a second fee
    for a part already saved. Nothing is inferred from identical bytes, no unlinked attempt is searched for, and the
    marker is never added to an older save by opening, rewriting or splitting it. Two SDK versions on one journal
    follow the older one's rules for the saves it touches.
  - The node journal refreshes a held lock every third of `staleLockMs`; a process frozen longer than `staleLockMs`
    (a stopped debugger, a suspended laptop) can still lose its lock to another process.
- **Chunk reuse.** For the same reason, an edit re-publishes every chunk of its content, including chunks already on
  chain. Each repeat adds one occurrence, an admission row and postings, and costs about 297k gas per 8,192-byte chunk
  on prague (measured; the model says publishExisting + perByte × 8,192 = 273,391); the bytes, the record ids and
  every file read are unchanged. This happened before too, once the earlier save was final; sending a content part
  past a COMMITTED twin only removes that wait (64 blocks on a quiet anvil, about 13 minutes on Sepolia) and adds no
  new kind of state.
- **Glamsterdam: measured on Sepolia, not yet run by the SDK there.**
  - Sepolia runs Glamsterdam. The contracts dev measured its rules on Geth and reth, and they match the SDK's gas limit
    (EIP-8037's reservoir: never clamped at 2^24, state gas held above it, at most the block gas limit). That includes
    `eth_estimateGas` returning execution plus state gas.
  - The SDK's own send path has not run there: no v2 deployment exists on Sepolia yet.
  - A Sepolia deployment document must name the `amsterdam` fee schedule (the fixture runs prague). A document that
    disagrees with its chain is refused before any plan or send: the fee-schedule check measures how the chain prices a
    fresh storage slot.
  - Wallets that estimate their own gas (EIP-5792 batches) must not clamp at 2^24 either.
- **Big files beyond linking elsewhere.** The file planners stop at `maxParts` (default 64) publications of up to
  16 KiB of body each, about 1 MiB, with TOO_LARGE. Raising it costs one wallet prompt and about 13M gas per part: a
  5 MB file is about 324 parts today, and far more gas on Glamsterdam. A larger file is linked instead:
  `files-external/1` is one publication for any size, with https, IPFS, Arweave or Swarm locations verified against
  the author's sha256. `uploadToSwarm` puts bytes on the app's own Bee; the SDK names no Bee, pays no postage and
  hosts nothing (pending James).
- **Swarm, known limits:**
  - A feed's reference looks exactly like a root. Planning refuses a location Bee serves through a feed; a read
    accepts it only while its bytes verify. In a browser that mark is seen only if the Bee exposes `Swarm-Feed-Index`
    to the app's origin (CORS).
  - A `/bytes` reference (no manifest) and an access-controlled reference look like a root too: they fail to read.
  - Encrypted Swarm content is refused (its reference carries the key); private bytes are encrypted before upload.
  - ENS contenthash (ENSIP-7) is not converted (decision D5): `bzz://name.eth` is refused as a name.
  - `swarmStamp` is a hint about rent, never a retention promise; nothing renews a batch.
  - Only the SDK that uploaded a file can promise the empty-path spelling (`bzz://<ref>/`); a locator with the index
    document's own name is a second record for the same bytes.
- **Other locations (the digest list):** at most 32 entries are read, from the list's start; the Lens tier is the
  client's default Lens (byte reads take no Lens).
- **Uploads are held in memory:** `uploadToSwarm` takes a `Uint8Array` (the client caps uploads at 50 MiB). A
  streaming upload is a follow-up.
- **Authoring as a contract principal:** the writer is key-principal only.
- **Edits of another author's revision:** guarded, the chain checks the base (your HEAD and every Lens author's up to
  the base's author: `review.chainChecked`); unguarded, only the planning-time base check covers it ("Writes" below).
- **web3://:** reads cover addresses on the client's own chain in ERC-5219 mode. ENS names, other chains and
  manual-mode contracts are reported as unsupported.
- **Streaming:**
  - Streaming an external file buffers and verifies it before emitting any byte. The opt-in `streamUnverified`
    plays one as it downloads and settles the grade at the end, but only for whole files.
  - Verified seeking into IPFS content is planned as per-block verification against the CID (trustless-gateway raw
    blocks or a CAR), not as unverified range reads, which can never be checked against a whole-file sha256.
- **A gateway that drips bytes slowly can hold a read.** `timeoutMs` bounds the headers and each pause in the body,
  never the whole download. A gateway that sends a byte just inside every pause can hold one location for up to the
  file's size × `timeoutMs`. The follow-up is a size-scaled overall ceiling, applied to `readBytes` and
  `checkRetrieval` together, so the two readers keep agreeing on what verifies.
- **A stream that fails after its first byte blames the file.** Once `streamUnverified` has emitted a byte, a body
  that fails the sha256 or runs past the file's size ends the stream MISMATCH with `DIGEST_MISMATCH`, retry
  "never", although only that gateway answered wrongly. The follow-up (PM ruling, 2026-12-04):
  - the retry is "transient", and the reason names the gateway's origin as what failed, not the file;
  - the client remembers that origin as a bad gateway: per client instance, in memory only, bounded and expiring;
  - a retry starts at the next location, in the same order `readBytes` uses.
- **A rewound dev chain keeps the record cache's key.** A store the app supplies is keyed by the hash of the block
  at the deployment's `genesis.blockNumber`. An `evm_revert` to a point after that block leaves the hash unchanged,
  so a new client with that store reads records the rewind removed. `resetReadFloor()` starts the cache over on the
  client that calls it; clearing the store covers every client.
- **A VERIFIED pin does not authenticate the entire deployment document.** It checks the live index manifest hash,
  not the preimage. List reads require the release's family IDs, kinds and universes; scope reads also check
  the live bitmap store. These checks do not verify arbitrary family recipes or the supplied work model against
  the hash. Root and Type ids and the genesis block hash are also outside `LedgerReads.describe`. Use a trusted
  deployment document.
- **The read floor guards against lag, not lies.** Endpoints are trusted for chain state. A chain shorter than the
  floor (a reset or rewound dev chain) stays BEHIND until `resetReadFloor()` or a reload.
- **A lookup's row carries no Type id.** lookupEntry's `selected` and resolvePath's `entry` leave `typeId` out (a
  listing's rows carry it). The follow-up is one more record-header read per file (PM ruling, 2026-12-04).
- **A fixed-fee notice can be lost.** FIXED_FEE_CHANGED (the chain's base fee is not the document's) rides on a send's
  progress; when the wallet then rejects the request, the result carries the rejection and the notice is dropped. A
  follow-up (PM ruling, 2026-12-04).
- **A "fixed" base fee is never a constant.** Humanode's fixed base fee is a runtime parameter, and it has moved both
  ways: a Testnet 5 transaction at block 8,367,467 paid 10,000 gwei; it then rose to 4,300,000 gwei and came down to
  715,000 gwei now (10,000 → 4,300,000 → 715,000 in autumn 2026: actions/send.ts `feesOf`, and the contracts dev's
  probe of 2026-12-04 in test/fixed-fee.test.ts). A send signs with the
  node's own `baseFeePerGas` from the latest block, read at send time (actions/send.ts `feesFrom`). The deployment
  document's `chain.fixedBaseFee` only adds the FIXED_FEE_CHANGED notice when the block's differs, and decides "don't
  double the base fee for headroom" (a vote's reader decides it with integrations/biomapper/count.ts `fixedFeeAt`,
  which trusts a stated fee only when the block shows it); it never lowers a fee and is never signed.
- **An underpriced refusal reads as AMBIGUOUS.** When a node refuses a single send with a plain "transaction
  underpriced" or "priority fee below minimum" (a tip under a chain's minimum), the result is AMBIGUOUS (RESPONSE_LOST
  for a local account) and reconcile decides, though such a refusal may be a definite NOT_SENT. A follow-up, not built
  (PM ruling R1(a), 2026-12-05): classify those as NOT_SENT. "replacement transaction underpriced" stays AMBIGUOUS
  whatever happens: it means a transaction with that nonce exists. The tip ceiling is offered, never 1 gwei, so a
  minimum up to the ceiling is met.
- **Some read bounds are the number 64, not the document's.** The Lens cap (MISUSE over 64 principals) is a constant,
  not `limits.maxLensPrincipals`, and readers throw it in two spellings; the tag reads' `READ_IDS`, openFile's Lens
  reader and planEditFile's key reads chunk at 64, not `limits.maxReadIds`; planEditFile's guard set is sized by
  `maxReadSetPrincipals` alone; and the document accepts 0 for `maxReadSetPositions` and `maxReadCount`. All match the
  current reader. A document with `maxReadIds` below 64 is refused at load, so the 64-id chunks stay within it; a
  Realm whose document states other numbers needs these read from it first (v1 SDK dev review of the read-bound audit,
  2026-12-04; the floor, PM 2026-12-05).
- **Some tag reads take a thing's word, not a TagTarget.** `tagsOf`, `lensTagsOf` and `authorCount` take the 32-byte
  word (a subject or record id, or a padded address); `tagAt` takes a TagTarget too. A caller with a FileRef,
  RevisionRef, FolderRef or address passes its word (PM 2026-12-05: TagTarget on these later).
- **Two spellings of one fetch.** `https://h` and `https://h/`, and `web3://a:1` and `web3://a:1/`, fetch the same
  thing but are two canonical locators, so two records (contracts gateway hunt S-3, 2026-12-04). A candidate rule for
  the pre-freeze list: write an empty path as "/" (or refuse one form), in the SDK and in the on-chain locator rule
  together. An Arweave id's free tail bits (S-1) are already folded: the SDK writes one spelling and lists the four
  as one location; the on-chain rule still takes all four, which is the contracts' pre-freeze item.
- **Everyone reads rely on the files validator** (PM 2026-12-11). Under a Lens ending with the everyone token, the
  reads take a row's target kind as the files validator (FilesFinalValidator, the index's final-phase validator) left
  it: a HEAD is a revision record (it reverts code 7 for an address, 8 for anything but a files-root/1 or files-child/1
  record of the bind's own file), a FOLDER entry a created subject or a directory record with a files-name/3 record
  (codes 1, 4, 5, 6), a folder mark (purpose child-mark) a yes whose target is its child, a record (law 19; S3b,
  sub-folders through everyone). A row against that law is the endpoint's fault. A Realm deployed without that
  validator unit is not supported for everyone reads.
- **A listing's everyone cursor grows with the folder's public names** (PM 2026-12-11). The chain's place list files a
  name once per author's first yes, so the listing keeps every name it has taken (32 bytes each) in its cursor to list
  each once. The same holds for `subFolders` through everyone (S3b): its cursor keeps every publicly marked child it
  has taken. Reason (paged, not capped): no deployed reader lists a place's entries once each; a reader that did would
  let the cursor keep only its place in the list.
- **A public sub-folder's row is its newest mark** (S3b). Through everyone, a child no listed author decides is shown
  under the author of the newest yes at its mark position (by placement), as a file at a path is: no deployed reader
  picks the winner at a position, so the pick is TypeScript (`files/everyone.ts`), reading the position's author list
  a page at a time within the call's budget (chain-read; raisable by the caller's `budget`, paged past it).
- **A pruned block is recognised by the node's wording** (PM 2026-12-11). Paged tag and folder reads pin one block.
  The SDK can answer BASIS_STALE, "read again from the start", when the cursor's probe or a read at that block
  recognizes pruning (tags/paging.ts `prunedState`, files/everyone.ts). Tag list calls check for pruning, but
  subsequent row reads can report their own failures. The wordings: Geth's "missing trie node" and "header not found"; "pruned", "pruning",
  "state (is) not available", "historical state … is not available" and "no state available for block" (Erigon,
  reth and Nethermind style); Substrate's "UnknownBlock" and "State already discarded"; and Frontier's eth_call answer
  at pruned state, "failed to retrieve Runtime Api version" (Frontier ff7ccb16 execute.rs:132, which throws the real
  cause away: it can also mean a broken runtime, so a false match there is possible). Each is tested at the transport
  (test/integration/frontier-pin.test.ts). The match is made only for a call at a cursor's block: a fresh read's call
  keeps the node's error. A false match is safe (an RPC error becomes "read again from the start"); a missed one
  leaves the RPC error as it is. The match by text goes when the nodes give pruned state its own error code.
- **The pin guard: a pinned batch is answered from only when the endpoint holds its block** (PM 2026-12-11, seen live
  on Humanode Testnet 5). Every batch of calls at a block hash (eth_call, and the pinned eth_getCode and
  eth_getStorageAt) carries `eth_getBlockByHash(pin, false)` first, in the same HTTP batch (chain/basis.ts `sendAt`);
  unless it names the pin (its hash, and its number where the read knows it), the whole batch is refused
  (PIN_NOT_HELD) and the read moves to the next endpoint. The entry is not a read: it never counts in a read's
  `budget` or `requests`. Why: Frontier (Substrate's EVM) runs eth_call at a hash it cannot map to a canonical block
  (unknown, not yet mapped, or off the canonical chain) on its best block, or on the pending block for a deployless
  call, with no error, and answers eth_getCode / eth_getStorageAt there 0x / 0; it parses `requireCanonical` and
  ignores it. A node a moment behind its own mapping (the pin is its newest head: Frontier's eth_getBlockByNumber
  reads past the mapping) gets the same batch again at the same pin, 3 sends over 1.5 s (`PIN_WAITS_MS`, its reason
  beside it), before the next endpoint. What the guard leaves open:
  - **It is not atomic with the calls.** The guard and the calls are separate lookups in one batch; jsonrpsee (0.16,
    Frontier's server) runs a batch's entries interleaved on one task, answers in order. The guard goes first, so a
    server that runs entries in order looks the pin up before the calls, and a mapping only grows; but a reorg that
    retracts the pin, or (with the guard after an unmapped lookup) a mapping landing mid-batch, between the guard's
    lookup and a call's, is not caught. An in-call witness would be atomic; see the report of 2026-12-11 (not built).
  - **A transport that cannot batch gets it as a separate request.** An EIP-1193 provider (no batch: the entry is asked
    alongside the calls) and an endpoint with `maxBatch: 1` (the entry goes just before each call) catch an endpoint
    that does not hold the pin at all, not a balancer that sends the entry and the calls to different backends.
  - **An endpoint that refuses eth_getBlockByHash fails every pinned read, by design.** A method allowlist that
    leaves it out (some hosted endpoints allow a fixed list) refuses the guard's entry, so every batch at a block hash
    is refused (the entry's error) and no read the SDK pins to a block answers there; give the client another
    endpoint. tools/conformance.mjs names the check: "eth_getBlockByHash at the pin".
  - **A try the guard discarded is not the read's.** When the guard waits and sends a batch again, the read's
    `requests` and its "did a call fail" checks see only the answers sendAt returned, once: not the discarded try,
    not the head read that decided the wait (chain/basis.ts `observed`; files/siblings.ts, records/lists.ts and the
    object link's fallback in files/folders.ts use it).
  - **Pruned state can pass the guard on Frontier.** Frontier's eth_getBlockByHash reads the block from state, so at
    pruned state it answers null (PIN_NOT_HELD; at a cursor's block, BASIS_STALE) unless the block is still in its LRU
    block cache, which answers without touching state (fc-rpc cache/mod.rs). A listing's pin is asked for in every
    batch, so it is often cached. Then eth_call answers "failed to retrieve Runtime Api version" (matched above), but
    eth_getCode and eth_getStorageAt answer 0x / 0 with no error. The SDK's pinned eth_getCode and eth_getStorageAt
    (the cold pin's ERC-1967 slot, the Biomapper label, scope and test-gate code reads) read at a fresh basis taken
    just before, far inside any pruning window, never at an old cursor's block. Reading eth_getCode by number is just
    as silent, so the SDK does not switch to numbers.
  - **`requireCanonical` is not relied on.** The SDK still sends it (EIP-1898) on every call at a block hash, the
    deployment pin's own calls included, and Geth-family nodes honour it: Geth answers eth_getBlockByHash for a
    side-chain block too, so there the flag, not the guard, refuses a pin that was reorged out. On Frontier the guard
    stands in for it, since a non-canonical hash answers null. The SDK's own canonical checks are the
    pin's `atLeast` check (`reorgedSince`: the endpoint's block at that height against the hash asked for), which a
    reconcile and a paged read's cursor use, and a cursor's probe. They check a block before a read, on that endpoint's
    word; none makes a batch's calls atomic with the check. (`stillCanonical` in chain/basis.ts is the same check by
    number; no read calls it today.)
- **The estimate gate: a send is estimated only by an endpoint whose head has reached the plan** (PM 2026-12-11, the
  seed's lying-node audit row 12). eth_estimateGas judges at its endpoint's head; a backend behind the plan (a lagging
  node behind a balancer) simulates it on older state, can pass a plan the head refuses, and the send then burns gas
  (an early revert, up to about 250 eHMND on Humanode). So every estimate the SDK takes sends
  eth_getBlockByNumber("latest") and eth_estimateGas in one batch, the head first (chain/basis.ts `sendAtHead`, judged
  by `headRefusal`). The gated paths, which are every eth_estimateGas the SDK sends: a save's send (actions/send.ts
  `estimate`), a vote and a retract (integrations/biomapper/vote.ts `planVote` / `planRetract`), and the test gate's
  allow (integrations/biomapper/testing/allow.ts `planTestAllow`). The estimate is refused when that head is below the
  plan's basis block or the read floor of the pool the plan was read through (a vote's: the count chain's pool, not
  the files pool), is another block at the basis height, or is no block. A head behind is sent again after the pin
  step's waits (`PIN_WAITS_MS`, 3 sends over 1.5 s: one endpoint balancing over backends a block apart, Testnet 5's
  shape, is current a moment later), then refused BEHIND; a fork at the basis height is refused at once, BASIS_STALE.
  Both are transient and move to the next endpoint; with none, there is no estimate and nothing is sent. Neither counts
  as an endpoint that answered (both are in NOT_REACHED), so a gated endpoint never hides another one's gas cap
  (`rpcGasCap`).
  A head an endpoint named and the plan could be judged at counts for the rest of the send, even when its gas answer
  failed: the next endpoint, and the read of a batch's guards, must be at that height or later and hold that block.
  Behind it they are passed over; another block in its place stops the send, REORGED, transient. The client's read floor
  is not raised by it. What the gate leaves open:
  - **A head above the basis on another fork is not caught** where no other endpoint named a head before it. Only a head
    AT the basis height is compared with the basis; checking a higher head's ancestry would need one more entry (eth_getBlockByNumber at the basis height). The
    ledger's own checks (the plan's CAS, the read-set guard, the nonce) still refuse such a plan on chain.
  - **The head and the estimate are separate lookups,** as with the pin guard: not atomic, and a transport that cannot
    batch (an EIP-1193 provider, `maxBatch: 1`) sends them as separate requests, which a balancer may route apart.
  - **A backend that is current but wrong is not caught.** The gate checks lag, not lies: an endpoint is trusted for
    chain state (the read floor's rule).
- **A batch's last look doesn't see everything.** Before a wallet is asked for several parts at once, their guards, the
  account's next ledger nonce and the execution set are read at one block. Two things it can miss:
  - **A reorg behind one address.** Where one endpoint has several servers behind it, whether a block named earlier is
    still on the chain may be answered by another server than the one the guards are read from. That check is best effort;
    what counts is that the nonce and the guards are read at one block.
  - **That something another account registered or created still exists.** Another account has just registered a topic
    and a later part files something there, or it has just created a file and a later part says "not this" about it; a
    reorg takes that back, and a late server hides it. That part then fails, at one fee. A single send has the same window
    between its estimate and its block, so nothing is built for it.
- **Release pinning:** `protocol-inputs/lock.json` records the contracts commit and every file's sha256; the release
  digest slot is filled once release pinning starts (James, after the MVP).

## Biomapper polls (`@efs/sdk/integrations/biomapper`)

- **The tags fallback is not counted yet.** A poll with `count.kind: "tags"` opens, but `pollResult` answers UNKNOWN
  (UNSUPPORTED_PROFILE). Counting it needs a reader that lists every author's statement on one thing
  (TopicLookupReader.byName), which the SDK does not wrap yet, and then a Biomapper read per author.
- **An efs-poll/2 poll counted by tags is not built either.** It parses and opens, and `pollResult` answers UNKNOWN,
  as for /1. A contract applying a /2 result refuses a tags count outright (its counter word is zero).
- **efs-poll/2 text values depend on the Files deployment's text/1 Type.** The declaration may differ between
  deployments. Pass the exact Type when encoding or parsing text ballots. `POLL_TEXT_TYPE` is a vector fixture,
  never a default. The SDK uses the Files deployment profile, not the count chain, when opening a decision.
- **A code hash pins a proxy, not what is behind it.** Humanode's Biomapper contracts are proxies. "Verified humans"
  says the gate and its log are the listed code at the listed addresses. It cannot see Humanode upgrade the
  implementation behind the log.
- **Labels trust the endpoint.** Every fact behind a label (codes, generations, `web3_clientVersion`) is read through
  the client's own RPC endpoints, like every read. A lying endpoint can show anything. The anvil and Hardhat check
  only stops honest rehearsals: a fork that puts the real proxy's code at the real address and reports another
  client version would earn the badge. The stand-in fails twice over (the mock's code, and anvil).
- **Testnet 5's Biomapper gate is listed before it is deployed.** Its address is fixed (CREATE2), so it is on
  `KNOWN_GATES` already. Until it is deployed there is no code there, and it reads as CUSTOM. The same holds for
  GatedPoll on `KNOWN_COUNTERS`: a counter poll reads CUSTOM until a counter with its code is there.
- **The lists are contracts-v2's pins at 00b8cd5.** A rebuilt GatedPoll or gate moves a code hash;
  `test/biomapper-artifacts.test.ts` fails until the lists and the vendored artifact agree.
- **No rehearsal earns a label but TEST.** Humanode's mock is recognised as a log but labelled CUSTOM (R3), so a
  rehearsal behind the Biomapper gate on a local chain shows "custom gate". Only the test gate shows "test".
- **A vote is not journaled.** It is one plain call outside the EFS write path: no journal record, no resume.
  Sending the same vote twice reverts the second (SameChoice) and its fee is spent. A page should disable voting
  while a vote is in flight, and read the account's vote before offering to send again after AMBIGUOUS or
  SUBMITTED.
- **One vote per address, one address per person.** The gate checks the voting account in the poll's generation.
  Biomapper lets one person map one address per generation, so a poll in an old generation counts the people who
  were biomapped then, and a person who maps a new address in a later generation cannot vote twice in it.

## A setting decided by a poll (`effectiveProperty`, `planDecidedBy`)

- **The SDK checks the complete file.** The committed words alone cannot establish that the readable JSON is
  canonical or even agrees with the commitment. A different revision carrying inconsistent JSON is not an SDK
  ballot, even if its 99-byte prefix would pass a contract's check of the committed words. A two-chain decision
  is client-only. These checks make no deployment or cross-repo release claim.
- **A tags-counted poll answers unknown.** A pointer to a poll with `count.kind: "tags"` reads `unknown` at the count
  stage (UNSUPPORTED_PROFILE, "not built"), as pollResult does: never the plain value.
- **Reader policy.** The SDK reader applies only VERIFIED_HUMANS by default. Explicit `allowTest: true` also
  accepts a TEST gate, labelled as such. CUSTOM, UNKNOWN and failed counts never decide. A custom PollReader is
  trusted application code. The SDK can reject inconsistent results, not authenticate its external reads.
- **Value references are not previews.** The SDK checks every candidate at the selector block: file creation,
  records and revision Types, the committed text/1 record, or a well-formed address. It does not fetch each
  candidate's content. A consumer must still verify the selected content before using it. A file choice names a
  file, not an immutable version of it.
- **theme is the only inheritable key**, and only along a path given by its words (a topic by id, a home, a file or a
  folder is read alone). A poll found above the subject decides only when its scope is "here-and-below".
- **A role-id key's pointer is read as given.** decidedByKey takes K in any lane and spells D from K's role id, so a
  pointer written under any spelling of K is found.

## Placeholders

Every file below is an S0 smoke placeholder. Each exists only to prove that the build,
test, packaging or consumer machinery works, and none of them is EFS API. The first
feature PR touching an area deletes its placeholder. `node tools/checks.mjs placeholders`
fails if a file carrying the `S0 placeholder` marker is missing from this list.

| File | Proves |
| --- | --- |
| `examples/smoke-ts-strict/index.ts` | strict TypeScript consumer of the published declarations |
| `examples/smoke-browser/build.mjs` | browser bundle excludes Node code; `./node` unresolvable in browsers |

## Known gaps in the scaffold itself

- **The shared fixture chain's clock.** Integration files share one fixture chain, and the `evm_increaseTime` calls
  already add up to about 738 s of the planner's 900 s clock-skew allowance. The next test that warps the clock can
  break unrelated later files in a confusing way. The follow-up: a test helper that tracks the total warp and fails
  with "fixture clock skew budget exceeded: X of 900 s", or a chain of its own for each file that warps.

- The release workflow is a **dry run** only. There is no publish job, no npm organization,
  no token and no trusted-publisher configuration.
- The draft release manifest records the source, toolchain and artifact digests only. Two clean
  builds matching shows **repeatability** within our CI and toolchain. It is not independent
  reproduction.
- Windows and macOS runners are not in CI yet. They arrive with the CLI/MCP packages that
  claim them.

## Gas estimates

- **Intrinsic gas and calldata are counted twice, on the safe side** (known, 2026-11-27). The gas model's rows were
  measured as whole transactions (forge isolates each call), so `fixed`, every constant and `floor.kernel` already
  hold the 21,000 intrinsic gas and the calldata of the shapes measured. The SDK's shown estimate and cap planning
  (`publicationGas`, the planning rule) add the intrinsic gas and the encoded call's real calldata on top. The
  addition stays until the contracts' generator release, which takes intrinsic and calldata out of the model: for a
  large body (a 16 KiB chunk) the real-calldata addition is what covers bytes the measured shapes never had, and
  dropping it could under-count. The cost is batches a few percent smaller than the cap allows.
- **The model over-predicts mid-size lists.** For a statement landing in a list of 49 to about 1,024 entries (the
  model's `midList` state), it predicts up to 17.25% more than the gas used on prague, and up to 20.57% more of the
  execution gas on amsterdam; it never predicts less there. A wallet must hold enough for the gas limit, which can
  then be that much (plus the limit's own margin) above what the save is charged. Quote these figures in funds copy,
  not 15% (that is the planning headroom, not an error bound). They are the guard release's (contracts 19891fe).
- **A guard's calldata is counted once in the cap proof, and amsterdam's margin there is thin.** The read-set guard's
  terms hold its calldata (they were measured as whole transactions, guarded minus plain, with a real guard's
  structure: id, position and keccak hash words), so the proof that a planned part fits the per-transaction cap counts
  it once, inside E, and its worst part is the widest unguarded one. A unit test checks the claim: a real guard's
  calldata gas is within the measured one's (0.1% of the guard's cost) at each shape the guard was fitted at.
  Counted twice, the worst guard (2 × 128 heads, 12,576 bytes) would take prague to 0.9829 and amsterdam to 0.9901 of
  the cap, past the 0.98 tripwires, though still within the 15% headroom (needed: 13.6% and 14.2%); amsterdam is
  0.0019 × cap from its tripwire with any guard over about 2,000 bytes counted twice. The shown estimate and the gas
  limit's floor still add the guard's bytes on top. The contracts' generator release removes the ambiguity for actions
  and guards alike: the model will exclude intrinsic gas and calldata, and the SDK will add the real values.
- **An endpoint that caps eth_estimateGas can't estimate a large part** (probed read-only on live Sepolia, 2026-12-05).
  Geth and reth refuse estimates over `--rpc.gascap` (50M by default): publicnode (Geth 1.17.9, mixed backends)
  refuses most estimates over 50M with -32003 "out of gas: gas required exceeds: 50000000"; Alchemy (reth) and
  Tenderly have no cap to 78M. A 16 KiB part needs ~59M on amsterdam pricing, a span file's tail part ~78M. The
  estimate fails over to the next endpoint; when every endpoint that answered is capped, the send is NOT_SENT with
  `rpcGasCap` (the lowest cap). Not built (PM 2026-12-05: signing without a simulation is a step back): sizing the
  limit from the plan's model when every endpoint is capped. Some publicnode backends also cap eth_call at 2^24
  (whole gas); the SDK simulates writes only with eth_estimateGas, and its eth_call reads are small.
  One edge (review N1, kept for now): an endpoint whose fee-schedule check fails with an RPC error such as a rate
  limit counts as answered, so a save where that endpoint and capped ones are the only ones left is NOT_SENT without
  `rpcGasCap`. The send is still refused; only the hint is lost.

- **Open (gas refit): a send near the cap on prague and osaka is signed with a thin margin.** The gas limit there is
  min(estimate × 5/4, cap), so a send whose estimate is within 20% of the 2^24 cap gets less than the usual 5/4
  margin, down to none at the cap. A small change in state between the estimate and the block can then fail it on
  chain and burn the whole limit. What the planners guarantee today: a planned part has E ≤ 0.85 × cap (the 15%
  headroom), and with the model's largest under-prediction, intrinsic gas and the widest calldata, every schedule's
  worst part stays under the 0.98 tripwire (test/gas-headroom.test.ts: prague 0.9154, amsterdam 0.9217 of execution
  gas, shanghai 0.9143 at 06c8d97). So a planned part's estimate can reach about 0.85 to 0.92 of the cap: inside the
  thin-margin zone, so the case IS reachable in normal use. A part from a caller who skips the planner can sit nearer
  the cap still. Recommended (PM, 2026-12-11), for the refit: refuse a send unsent when its margin under the cap
  falls below a stated figure, taken from the refit's measured spread between estimate and use and written beside
  it with its reason, and keep the planners' part sizes under that figure, so normal use never meets the refusal.
  amsterdam is not affected: its cap bounds execution only, and the limit's margin rides in the reservoir.

## Bundle size

- **The pinned Unicode tables add about 12 KB gzip** (re-vendor of contracts 06c8d97, 2026-12-11). The SDK
  normalizes with the chain's own Unicode 18.0.0 data (decomposition 7.7 KB, composition 2.4 KB, ccc 0.9 KB, packed),
  never the runtime's, so it refuses exactly what the chain refuses on any engine. That takes the main entry from
  about 30.6 to 43.2 KB gzip, and `@efs/sdk/links` from 11.6 to 23.7 KB, because both carry the tables. This was
  accepted under correct, then easy, then fast. sdk-v2 has no size-limit gate today, so there is no limit to raise; if
  one is added, it starts from these figures. Levers for later, not taken: one table chunk shared by the entries
  (loaded once, not bundled into each); deriving `composition` from `decomposition` plus the composition exclusions
  (about 2.4 KB, but a second table set to keep in step with the chain's); a denser packed form.
- **The word fold's data is a lazy chunk** (the fold switch, merged into the re-vendor of 06c8d97). The fold's engine
  (`names/word-fold.js`, 2.5 KB gzip) and its data (`generated/fold-data.js`, 41 KB gzip) load on first use by a
  dynamic import; it shares the one NFC engine and its tables with the word grammar, so the chunk leaves them out
  (with them it was 3.3 + 58.8 KB gzip). With a bundler that splits chunks, the NFC tables become a shared chunk
  (`generated/nfc.js`, about 12 KB gzip) that the entry imports statically: the startup cost above is unchanged.
  At the emoji release (contracts cc2411b, esbuild minified) the engine is 3.4 KB gzip and the data 42.2 KB; the
  word rule's context tables (`generated/word-context.js`, 4.0 KB raw, 1.4 KB gzip minified) are in the startup
  graph instead, because `checkWord` judges every stored word with them: the main entry's static graph went from
  73.3 to 75.6 KB gzip, `@efs/sdk/links` from 25.2 to 27.5 KB.

## Residual trust

A read takes nothing as fact from one endpoint that it can check: bodies are hash-checked against their
content-addressed ids, list slices must strictly increase and be the length asked for, every Lens decision names the
Lens's own principal at its own index, positions are recomputed from what they claim, and a reply a sound reader
can't give fails over to the next endpoint (or ends UNKNOWN), never a value, an absence or a "never".

What stays on one endpoint's word, by design, because checking it at listing time would need every record's body:

- **Record headers shown in listings** (a record's `typeId`, `length` and first word, from `LedgerViews.records`):
  file sizes, media and record kinds in folder listings, topic rows' kinds, the kinds at a synonym's ends. Each is
  **as reported by the serving endpoint until the record is opened**: opening reads and hash-checks the body.
- **`fileVersions`' authors** (from `LedgerViews.authorHeads`): each row's author and head, as the endpoint reports
  them; each is checked to be a HEAD statement at this file's position, and a version opened is checked like any open.
- **A list's omissions**: an endpoint can leave an entry out of a list together with its count; the SDK sees one
  consistent answer. Reading from more than one endpoint is the remedy (the SDK fails over, it doesn't vote).

What never rests on an unverified field (checked 2026-11-26): opening bytes (sha256 and the content-addressed ids), a
principal that builds a Lens (a folder's owner comes from its hash-checked record), a write planner's parent folder
(checked from its record), and the media gate (it reads the opened revision's verified descriptor).

### Writes: what the endpoint you plan on still decides

The write-path audit (2026-11-26) checked what the person reviews against what they sign
(test/integration/signed-equals-reviewed.test.ts). On an honest endpoint they are always the same. The ledger's
compare-and-swap binds a head's **revision only**, never its state or target, so one lying endpoint could steer a
write that rests on a head it reported. **The read-set guard closes that** (contracts 19891fe; a writer's `guard`,
default "auto": on whenever the deployment's live execution set has it, as the fixture's does). A guarded publication
names every head it writes, each with the snapshot (state, revision, admission, stored target) the plan was decided
on, computed from the head the planner read and never copied from a read of the hashes; the ledger compares each one
before any action applies and refuses the whole publication (E_READSET_STALE, a STALE send) on any difference. So in
the folder and tag planners a false state or target reverts instead of landing:

- `planCreateFile`, `planCreateFolder`: your own entry reported RELEASED (or MASKED) while it is bound;
- `planMoveEntries` (and renames): the destination's target as the endpoint reports it;
- `planHideEntries`, `planUnhideEntries`: your own head reported not bound (or MASKED) while it is bound;
- `planRestoreEntries`: the restored target, which is the head's stored last bound target (the one the guard binds);
- `planTag`, `planDeny`, `planUntag`, `planLabel`, `planSame`, `planBroader`, and the testing planners;
- `planEditFile`: your HEAD, and the HEAD of every Lens author up to the one whose version is the base (a false
  report that the base still shows, or that no one before its author stated, reverts).

test/integration/guard-lies.test.ts tells each of these lies consistently in every read of the head (so it passes
every check one endpoint can be held to): unguarded, each lands the save that was not reviewed; guarded, the chain
refuses it (E_READSET_STALE) and nothing changes.

Still the endpoint's word **where a writer is unguarded** (`guard: "never"`, or a Realm without the guard): each of
those lies lands as the reviewed save's opposite, as before the guard. An unguarded restore at least requires the
binding's history (`historyAt`, checked for shape) and the stored target to name the same one. An unguarded
`planEditFile` whose base is another author's version rests on the planning-time base check alone; guarded, the
chain checks it (your HEAD and every Lens author's up to the base's author: `review.chainChecked`). One edge: a full
64-author Lens deciding at its last author, with you outside it, needs 65 guarded heads and a guard names at most 64.
The save goes ahead guarded by all but one of them (the one left out is the Lens author just before the base's),
every head still checked at planning, and `chainChecked` is false: that one head is the endpoint's word.

Also the endpoint's word, by design: the review's description of other people's entries (`visibleInLens`,
`shownInstead`, `hiddenBy`, `shownAfter`, a hide's `shownNow` author), and the `via` path a folder move or restore
checks for INTO_ITSELF (a lying endpoint can bypass that refusal; the chain refuses only a folder holding itself).
Record presence (whether a name, registration or text record is published) and tag counts are fail-safe either way.

**The trusted case is a single node you run yourself** (the MVP's local chain): it isn't adversarial. On a remote RPC,
read through more than one endpoint, and treat a write planned on one you don't trust as that endpoint's word.

What a write does check, whatever the endpoint says:
- a guarded plan's heads, against the endpoint's own snapshots of them (a consistency check: a difference fails over
  before any review is shown; never the source of an expected value);
- a head is UNSET exactly at revision 0 (a head that says otherwise fails over): this closes the "UNSET" lies;
- the execution set signed is the deployment document's, and only while the chain's is the same; an acceptance
  profile of 0 is never signed (a zero would waive the ledger's check);
- a basis block more than `CLOCK_SKEW_SECONDS` (900 s) ahead of this device's clock fails over, so a signed deadline is
  at most the device's clock + 900 s + its window;
- before any wallet is asked, a plan's calldata and digest are re-derived from its own fields (a plan from the
  journal included), and a save resumes only the parts it recorded (`partsHash`; a record from before the field
  resumes as before). These detect a corrupted or version-skewed journal, not a party who can write it.
