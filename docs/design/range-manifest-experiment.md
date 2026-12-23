# Verified external range reads against a publisher's manifest (EXPERIMENT, 2026-12-17)

**Status: experiment for sdk-v2 issue 73. Nothing here is frozen.** No new Type, no contract change, nothing
published anywhere but a local anvil. `files-external/1` is unchanged. The profile word, the digest, the chunk size,
the tree encoding, the property key and the proof layout are all experiment values that a later decision may change
or drop. The code is `packages/sdk/src/files/experimental/range-manifest.ts`, kept internal: no entry point of
`@efs/sdk` exports it.

## The question

A whole read of an external file checks its sha256, so it needs no trust in whoever wrote the location. A partial
read (a seek, the first frame of a video) cannot check the whole sha256, so today `readRange` downloads the whole
file first. This experiment asks whether a small companion file, the **range manifest**, bound to the revision by a
statement of the revision's own publisher, lets a reader check each range it fetches before it hands on any byte,
and which of two commitment shapes is better: (A) a flat list of chunk hashes, or (B) a binary Merkle tree with
proofs fetched separately.

## Geometry (both shapes)

- `L` = the file's length in bytes, `1 ≤ L ≤ 2^64 − 1` (an empty file has no range to check: refused).
- `C` = the chunk size: a whole number with `4,096 ≤ C ≤ 8,388,608` and `C mod 4,096 = 0`. Default 262,144
  (256 KiB), a parameter, not a constant of any format.
- `n` = `ceil(L / C)`, the chunk count, `1 ≤ n ≤ 2^24` (`MAX_CHUNK_COUNT`, so a tree proof has at most 24 nodes).
- Chunks are numbered from 0 in byte order. Chunk `i` is bytes `[i·C, min((i+1)·C, L))`: every chunk is `C` bytes
  except the last, which is `L − (n−1)·C` bytes, between 1 and `C`.
- `h_i = SHA-256(chunk_i)`, the plain digest of the chunk's bytes.
- A range `[offset, offset + length)` is covered by chunks `floor(offset / C)` to `floor((offset + length − 1) / C)`.

## The manifest file

32-byte big-endian words (an ABI-style head, no dynamic offsets):

| Word | Field | Rule |
|---:|---|---|
| 0 | profile | ASCII `efs-range-manifest-exp/0`, zero-padded on the right |
| 1 | shape | `1` = flat list (A), `2` = tree (B) |
| 2 | revision | the record id of the revision V it describes |
| 3 | descriptor | the `files-external/1` record id V names |
| 4 | length | `L` |
| 5 | sha256 | V's whole-file sha256, as its descriptor states it |
| 6 | chunkSize | `C` |
| 7 | chunkCount | `n`, which must equal `ceil(L / C)` |
| (A) 8 … 8+n−1 | chunk hashes | `h_0 … h_{n−1}`, in chunk order |
| (B) 8 | root | the tree root below |

The file is exactly `256 + 32n` bytes for (A) and exactly 288 bytes for (B). Any other length, profile or shape, a
uint word above its bound, `n ≠ ceil(L / C)`, or a zero root is `MALFORMED`. A manifest that names another revision
or descriptor, or another length or sha256 than V's descriptor, is `STALE`.

The manifest is an ordinary EFS file: published in a home folder like any other file (on-chain bytes in the tests), so
its revision record M commits to its bytes. M names V; V never names M, so no id is circular (a manifest that names
itself, M = V, is refused before planning).

## Shape (B): the tree

```text
leaf_i  = SHA-256(0x00 ‖ h_i)                 -- 33-byte preimage
node    = SHA-256(0x01 ‖ left ‖ right)        -- 65-byte preimage
level_0 = [leaf_0 … leaf_{n−1}]
level_{k+1}[j] = node(level_k[2j], level_k[2j+1])   when 2j+1 < len(level_k)
                 level_k[len−1]                     promoted unchanged when len(level_k) is odd
root    = the one element of the last level (n = 1: root = leaf_0)
```

- Domain separation: the first byte (0x00 leaf, 0x01 node) and the preimage length (33 or 65) differ, so a leaf can
  never be presented as a node or the reverse.
- Ordered pairing (never sorted pairs), and an odd node is promoted, never duplicated (no duplicate-leaf ambiguity).
- `n`, `C` and `L` are manifest fields; the proof walk below depends on `n`, so a tree of another count cannot fold
  to the same root at the same index.
- This is the Stage A Keccak candidate (`ChunkTree/1`, planning Reviews 2026-08-13, b0 §5.2) with SHA-256 instead of
  keccak256 and the leaf taken over `h_i` instead of the chunk, so one pass of hashing gives both shapes and (A)'s
  hashes stay plain per-chunk SHA-256 values.

**Proof of chunk i**: its siblings bottom-up; a level where i's node is promoted contributes nothing. `D` = the number
of levels above the leaves = `ceil(log2 n)` (0 when n = 1), so every proof has `k_i ≤ D ≤ 24` nodes.

**The proof file** (B's sidecar, fetched separately from wherever the caller names): `n` slots of `32·(D + 1)` bytes,
slot `i` at byte `32·(D + 1)·i`, holding `h_i`, then proof_i's `k_i` nodes in order, then `D − k_i` zero words. A
range's proofs are one HTTP range: slots `first … last`. A slot whose padding is not all zero, or a short slot, is
`PROOF_MALFORMED`. Carrying `h_i` in the slot costs 32 bytes per chunk and buys a clean split: the proof is checked
by folding `h_i` to the root on its own (`PROOF_MISMATCH` when it does not, a corrupt or reordered node), and only
then is the chunk compared with the proven `h_i` (`CHUNK_MISMATCH`). Folding the chunk's own hash alone could not tell
a corrupt chunk from a corrupt proof. The fold:

```text
verify(root, n, i, h, proof):            -- proof: k_i words
  if i ≥ n: false
  x = SHA-256(0x00 ‖ h); idx = i; len = n; p = 0
  while len > 1:
    if idx == len − 1 and len is odd: idx = idx >> 1          -- promoted
    else:
      if p ≥ k_i: false
      s = proof[p]; p += 1
      x = (idx even) ? SHA-256(0x01 ‖ x ‖ s) : SHA-256(0x01 ‖ s ‖ x)
      idx = idx >> 1
    len = (len + 1) >> 1
  return p == k_i and x == root
```

The proof file has no hash of its own in the manifest: every node a reader uses is checked by folding to the root.

## The binding statement

**An ordinary PROPERTY statement on V's revision record, by V's publisher, whose value is M's revision record.**

- subject: V's revision record id (`{ kind: "revision", recordId: V }`);
- key: the exact key bytes `efs/experimental/range-manifest/0` (the bytes lane, hashed as given: no named-key fold);
- value: the record M (`{ kind: "revision", recordId: M }`), a `files-root/1` or `files-child/1` record.

Why this shape: PROPERTY already admits any subject and any record value (FilesFinalValidator does not judge
PROPERTY), so it needs no Type and no contract change. Its subject is the exact revision, not the file: a file's
HEAD moves, and a manifest describes the bytes of one revision. One author has one head per (subject, key), so a
reader asks for exactly one principal's statement and nobody else's can stand in for it. The author is the ledger's,
not a field of the manifest: the reader reads the heads of `[P]` only, where P is V's `revisionPublisher` (the
principal of V's first admission, read at the open's block, as `openPoll` reads a poll's author), and checks that
the statement's author is P.

The reader then opens M as a revision (never M's file HEAD), reads its bytes whole (checked against M's sha256 and
record ids), and keeps M and its decoded fields for the whole read. A later rebinding by the publisher, or an edit of
the manifest's file, changes nothing for a read that already holds M; a new load sees the new statement.

**A curator's manifest is another authority.** The caller names it: `{ kind: "curator", principal }`. The reader
then reads that principal's statement on V the same way and labels every result with it ("range checked against
Bob's manifest"). It is never found by adoption, a hash index, a Lens, or any other property. A curator cannot make a
manifest publisher-authenticated after the fact.

## The reader

1. **Load**: authenticate the statement, open M, decode it, check it names V, V's descriptor, V's length and sha256
   (else `STALE`), and check its geometry (else `MALFORMED`).
2. **Range**: compute the covering chunks; for (B) fetch their proof slots first (one HTTP range) and check their
   shape. Fetch the covering chunks with one `Range: bytes=a-b` request per carrier attempt, read the body
   incrementally, and check each chunk the moment its last byte arrives: (A) `SHA-256(chunk) = h_i`; (B) the fold.
   Only a checked chunk is kept or yielded; the stream form yields each checked chunk's slice of the range, as an
   owned copy (what a sink does with it never reaches the cache), and awaits the sink before the next chunk, so
   delivery is serialized and in order. Before each delivery, each cache insertion and the success result, the
   reader checks that M has not been found in conflict meanwhile (`MANIFEST_CONFLICT`).
3. **Bound**: a carrier is read at most to the end of the covering chunks. A `206` body is read to exactly the
   requested bytes and cancelled. A `200` (the carrier ignored Range and sends the whole body) is read only when the
   bytes before the first covering chunk, which would be read and discarded, are at most `ignoredRangeMargin`
   (default: one chunk); it is then read to the end of the covering chunks and cancelled. Otherwise it is cancelled
   at once and the attempt fails `RANGE_IGNORED`. So a `200` wastes at most the margin; the needed chunks themselves
   are read either way. A range read never waits for the body's end. An HTTP range, a `Content-Range` header or a `206` status is transport, never proof.
4. **Fail over**: a missing, short or failing chunk moves to the next carrier for the chunks still needed (all of them
   checked against the same manifest). **Time is bounded too**: every wait is at most `timeoutMs`; every attempt ends
   by its own ceiling, one `timeoutMs` per 256 KiB asked for plus one (a carrier that drips a byte just inside each
   timeout still ends); and the digest list's other locations share one deadline per call, `6 × timeoutMs` from the
   first of them, as `readBytes` gives them. Past it the read stops with `OUT_OF_TIME`. With none left the result is a refusal and names `next`: `WHOLE_READ` when a
   whole read fits `maxBytes` (the caller may run `checkWhole`), else `STOP`. There is no unverified fallback.
5. **Whole check** (`checkWhole`): read the complete ordered bytes (a budgeted whole read, never assembled from
   range-checked pieces), check the length (the body must end right after it: one more read must say EOF, under the
   deadline, so a trailing byte is a mismatch however the body is framed) and sha256, then recompute the manifest's commitment from the same bytes.
   Only then does it report agreement.

## Two claims, kept apart

| Claim | API word | Means | Stored |
|---|---|---|---|
| this range matches the manifest | `RANGE_MATCHES_MANIFEST` | each covering chunk matches the commitment in manifest M, bound to V by `authority` (publisher P, or the named curator) | a partial cache keyed by (M, chunk index), private to one reader, never the byte cache |
| the whole file matches its sha256 | `WHOLE_FILE_MATCHES_SHA256` | the complete bytes have V's length and sha256 | nothing: `checkWhole` streams the bytes through the hashes and discards them (no byte-cache entry) |

A range result never carries the word VERIFIED or the grade a whole read returns, names the manifest's revision and
author, and never puts bytes in the byte cache. Range checks of every chunk never become a whole claim: a manifest
can describe other bytes than the sha256 (the dishonest pair below). `checkWhole` reports one of:

- `AGREES`: the sha256 matches and so does the recomputed commitment;
- `CONFLICT`: the sha256 matches and the commitment does not (the manifest is wrong), or the bytes a carrier sent
  match the manifest and not the sha256 (the manifest describes other bytes). The reader keeps the discrepancy
  (`conflicts()`), refuses every later range read against that M (`MANIFEST_CONFLICT`), and a whole read through the
  sha256 alone still works.

## Refusals (experiment-local codes)

| Code | When |
|---|---|
| `NO_MANIFEST` | the authority states nothing on V (or masked it) |
| `NOT_BOUND_BY_AUTHORITY` | a manifest the caller named is not the one the authority's statement names |
| `NOT_A_REVISION` | the statement's value is not a file revision record |
| `MANIFEST_UNREADABLE` | M's bytes could not be read and checked whole |
| `MALFORMED` | the manifest's bytes break the encoding or geometry |
| `STALE` | it names another revision, descriptor, length or sha256 |
| `CHUNK_MISMATCH` | a chunk's bytes do not match (A)'s hash or (B)'s fold, on every carrier |
| `CHUNK_OUT_OF_ORDER` | (A) the chunk's hash is listed, at another index (reordered hashes) |
| `PROOF_UNAVAILABLE` | (B) no proof carrier, or none answered |
| `PROOF_MALFORMED` | (B) a proof slot of the wrong size or with non-zero padding |
| `PROOF_MISMATCH` | (B) a proof that does not fold to the root (corrupt or reordered nodes) |
| `RANGE_IGNORED` | the only carriers sent whole bodies the bound refused |
| `UNAVAILABLE` | no carrier answered |
| `OUT_OF_TIME` | an attempt's ceiling or the other locations' one deadline ran out |
| `MANIFEST_CONFLICT` | this reader already found the manifest in conflict with the bytes |

Each refusal also carries a `Reason` with an existing `ReasonCode` (no new codes for an experiment).

## What a contract can check

| Piece | Contract-capable? |
|---|---|
| One chunk against (A) | Yes: the SHA-256 precompile over the chunk (60 + 12 gas per word, ≈ 98k for 256 KiB) and one word of the manifest's bytes, read from its on-chain chunk records. |
| One chunk against (B) | Yes: the precompile, then at most 24 more 65-byte hashes. The proof arrives in calldata. |
| The binding statement | Yes: `headsAt` / LensReader at `positionKey(PROPERTY, V, propertyKey(key))` for the one principal V's first admission names (`LedgerReads.admission`). |
| The manifest's fields | Yes, when its bytes are on chain (the tests' layout): the record body. Not when it is external. |
| Fetching any byte from a carrier | No: TypeScript only. |
| The whole-file check of a large file | Not practical (the bytes are not on chain). |

## Measurements

Filled in from `test/integration/range-manifest-bench.test.ts` (see "Running" below).

<!-- measurements:start -->
One run, 2026-12-17, Apple-silicon laptop, local anvil from the fixture, default build target **prague/prague**
(`fixtures/rpc/deployment.json`: chain target prague, hardfork osaka, tx gas cap 16,777,216). Raw output:
`EFS/shots/2026-12-17-range-manifest/bench.json` (kept outside the repo). Files: a 512 MiB AES-256-CTR keystream
(fixed key), and a 4 minute 1280x720 fragmented MP4 from ffmpeg (testsrc + sine, a keyframe and a fragment every
2 s: 5,680,557 bytes, 120 fragments; init + first fragment = bytes 0..48,884). Carriers: in-process HTTP on
127.0.0.1; the "latency" carrier adds 50 ms before every response.

**Publication** (gas of the manifest file's save, then of the binding statement, every receipt summed):

| File, shape, chunk | Chunks | Manifest bytes | Manifest gas (txs) | Binding gas |
|---|---:|---:|---:|---:|
| 512 MiB (A) 256 KiB, manifest on chain | 2,048 | 65,792 | 55,480,433 (5) | 673,630 |
| 512 MiB (A) 256 KiB, manifest external | 2,048 | 65,792 | 2,338,505 (1) | 661,859 |
| 512 MiB (B) 256 KiB | 2,048 | 288 | 1,853,878 (1) | 678,932 |
| 512 MiB (A) 1 MiB, on chain | 512 | 16,640 | 15,894,466 (2) | 661,847 |
| 512 MiB (B) 1 MiB | 512 | 288 | 1,854,023 (1) | 661,847 |
| fMP4 (A) 256 KiB, on chain | 22 | 960 | 2,408,062 (1) | 678,947 |
| fMP4 (B) 256 KiB | 22 | 288 | 1,853,116 (1) | 661,835 |

(B)'s proof file (2,048 × 384 bytes at 256 KiB; 512 × 320 at 1 MiB) is not published here: the experiment takes its
location from the caller, so its cost as an external file would be one more ~2.3M-gas location.

**Reads** (one fresh reader per figure, manifest already loaded except in "load"):

| File, shape, chunk | Load: RPC requests, ms, peak | First verified frame: carrier requests, bytes (of which proof) | Seek to middle on the 50 ms carrier: median of 3, requests, bytes (proof) | 20 seeks of 4 KiB: requests, bytes (proof) |
|---|---|---|---|---|
| 512 MiB (A) 256 KiB on chain | 27, 37 ms, 2.6 MB | 1, 262,144 (0) | 55 ms, 1, 262,144 (0) | 20, 5,767,168 (0) |
| 512 MiB (A) 256 KiB external | 9 + 1 carrier GET, 5 ms, 1.9 MB | 1, 262,144 (0) | 53 ms, 1, 262,144 (0) | 20, 5,767,168 (0) |
| 512 MiB (B) 256 KiB | 8, 8 ms, 0.3 MB | 2, 262,528 (384) | 107 ms, 2, 262,528 (384) | 40, 5,775,616 (8,448) |
| 512 MiB (A) 1 MiB on chain | 15, 7 ms, 3.4 MB | 1, 1,048,576 (0) | 59 ms, 1, 1,048,576 (0) | 20, 20,971,520 (0) |
| 512 MiB (B) 1 MiB | 8, 4 ms, 1.1 MB | 2, 1,048,896 (320) | 114 ms, 2, 1,048,896 (320) | 40, 20,977,920 (6,400) |
| fMP4 (A) 256 KiB | 8, 6 ms, 0.4 MB | 1, 262,144 (0) | 53 ms, 1, 262,144 (0) | 13, 3,407,872 (0) |
| fMP4 (B) 256 KiB | 8, 4 ms, 1.1 MB | 2, 262,336 (192) | 108 ms, 2, 262,336 (192) | 26, 3,410,368 (2,496) |

(For the 512 MiB file "first frame" is the first 64 KiB. The fMP4 has fewer than 20 distinct chunks under its seeks,
so its reader served some from its partial cache.)

**Whole check of 512 MiB** (streamed, whole SHA-256 and every chunk hash at once, nothing kept): (A) 4.3 s, (B)
4.6 s, 536,870,912 bytes read each, peak 66 MB and 57 MB.

**Memory, what was measured**: `process.memoryUsage()` heapUsed + arrayBuffers, sampled every 2 ms, peak minus the
level before the call. It is an approximation (garbage collection moves it either way); the point it supports is that
no figure scales with the file: a 512 MiB whole check peaks near 60 MB, a chunk read near one chunk plus the
streaming buffers.

**The same arithmetic at 50 GB** (n = 190,735 chunks at 256 KiB; 47,684 at 1 MiB): (A)'s manifest is 6,103,776
bytes (1,525,888 at 1 MiB), read whole before the first frame; on chain that is about 5 G gas (around 820 gas a byte
measured above, some 300 transactions), so it must be external. (B)'s manifest stays 288 bytes; a proof slot is
608 bytes (18 nodes plus h_i) and the proof file is 116 MB.

### (A) or (B)

The attempt to prove "(A) wins" wrong succeeded only at one end of the range.

- **For talk-sized and up-to-a-few-GiB files, (A) wins**: one request per seek instead of two (53 against 107 ms
  on the 50 ms carrier; 20 against 40 requests for twenty seeks), no proof file to publish, find or keep in step,
  and a reader of a few lines. Its manifest is 32 bytes a chunk, so for these sizes it is small (960 bytes for the
  talk, 64 KiB for 512 MiB).
- **Publish (A)'s manifest as an external file, not on chain**, once it passes a few KiB: 2.34M against 55.5M gas
  at 512 MiB, the same as any external file. With the binding, the external companion costs 2,338,505 + 661,859 =
  **3,000,364 gas** in all (V itself and the storage services are not counted). On chain is only reasonable for a talk-sized file (2.41M gas for 960
  bytes).
- **(B) wins when the manifest itself is the cost**: at 50 GB (A) means about 6 MB downloaded and hashed before the
  first frame (1.5 MB at 1 MiB chunks), where (B) needs 288 bytes plus a 608-byte proof. (B)'s second request is
  partly this implementation's choice: it fetches the proof before the chunk; fetching both at once would bring it
  near one round trip, at the cost of a wasted proof on a failed carrier.
- **Chunk size**: 1 MiB cuts (A)'s manifest by four and costs four times the bytes per small seek (20.9 MB against
  5.8 MB for twenty 4 KiB seeks). 256 KiB stays the better default for seeking video.

Recommendation: (A) at 256 KiB with an external manifest for the profile's first version; leave room in the
profile word for (B) (or a two-level list) for files where an (A) manifest would pass about 1 MB (above about 8 GiB
at 256 KiB). That 8 GiB is a size heuristic from the arithmetic above, not a measured crossover.

Known limit, not fixed: a carrier whose gateway policy plans several URLs (`planLocator`) is tried at its first URL
only (`urls[0]`); the others are not.
<!-- measurements:end -->

## What would need a new Files profile

- **A publisher who is gone.** The binding is a statement by V's first publisher. If that principal never makes it
  (lost key, dead project), nobody else can: a curator's manifest is only ever "checked against the curator's
  manifest". A day-one claim that the original publisher committed to the chunks needs the commitment in the
  revision itself (a descriptor field, a new descriptor Type, new revision Types, a new HEAD law and new readers; the
  contract notes say the media type consumes the tail of `files-external/1`, so nothing can be appended).
- **Atomicity.** The statement is a separate action after V; a reader can see V before its manifest. Two different
  claims:
  - *The publisher committed at publication* (this one save admits V, M and the binding together). It needs no
    descriptor field, but it is **not possible with today's planners**: `planProperty` reads the subject at its
    basis and refuses a statement about a record the chain does not have yet (`SUBJECT_ABSENT`, before V is
    admitted; test "A6" in the integration file). Whether the chain would admit such a publication is untested: it
    would need a hand-built statement, which the experiment does not invent. What it needs is a planner that can
    state about records published earlier in the same publication.
  - *The Files protocol requires it on every write*: that needs a versioned descriptor (or a native field) plus new
    revision Types, ancestry and HEAD law, and readers for old revisions.
- **Discovery of (B)'s proofs.** The experiment takes proof locations from the caller. A real (B) needs a rule for
  where proofs live (a second statement, or the proof file as its own external file found by its sha256), which is
  more of a profile than (A) needs.
- Nothing else here needs one: the manifest is an ordinary file, the statement an ordinary property, and the
  carriers ordinary locations.

## Running

- Unit: `pnpm --filter @efs/sdk exec vitest run --project unit test/range-manifest.test.ts`.
- Integration (fixture chain, two local stub carriers, a seeded 21-chunk file, and a short fragmented MP4 when
  `ffmpeg` is installed): `EFS_SDK_FIXTURE_PORT_RANGE=18960-18969 pnpm --filter @efs/sdk exec vitest run --project
  integration test/integration/range-manifest.test.ts`.
- Bench (talk-sized fMP4 and a 512 MiB seeded file, generated in a temp directory and deleted after; skipped unless
  the flag is set): `EFS_RANGE_BENCH=1 EFS_SDK_FIXTURE_PORT_RANGE=18960-18969 pnpm --filter @efs/sdk exec vitest run
  --project integration test/integration/range-manifest-bench.test.ts`.
