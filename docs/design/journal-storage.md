# Attempt journal storage (`efs-sdk-attempt/1`)

Status: stable for EFS SDK 0.1. `@efs/sdk/web` stays guest-safe (no storage, no write capability), which is why the
browser journal has its own subpath. Apps consume the journals through the exports below. The on-disk shapes are
documented so apps can avoid colliding with them and can inspect them while debugging. Only the SDK writes them.

## Exports

| Import | Export | Notes |
| --- | --- | --- |
| `@efs/sdk/actions` | `Journal`, `AttemptRecord`, `AttemptStage`, `WithLock` (types) | the port every journal implements |
| `@efs/sdk/actions` | `memoryJournal()` | not durable (`durable: false`); for tests only |
| `@efs/sdk/actions` | `localLocks()`, `lockKey(plan)`, `isResolved(stage)` | building blocks for custom journals |
| `@efs/sdk/actions` | `encodeJournalRecord(record)`, `decodeJournalRecord(text)` | the storage form below; decode checks the schema |
| `@efs/sdk/web/journal` | `indexedDbJournal({ name? })` → `WebJournal` | pages and workers; `crossContext`, `close()` |
| `@efs/sdk/web/journal` | `IndexedDbJournalOptions`, `WebJournal` (types) | |
| `@efs/sdk/node` | `fileJournal(dir, { staleLockMs?, pollMs? })` → `Journal` | `node` export condition only |
| `@efs/sdk/node` | `FileJournalOptions` (type) | |

Pass a journal to `createWriter(efs, { authorizer, journal })`. On start, `writer.pending()` lists the attempts that
still need `writer.reconcile(planId)`.

## The record

One record per plan, replaced on every stage change. It is serialized with `encodeJournalRecord` (the same tagged
JSON as `toJson` from `@efs/sdk`): a bigint is
`{"$efs:bigint":"<decimal>"}` and bytes are `{"$efs:bytes":"<hex>"}`.

```ts
interface AttemptRecord {
  schema: "efs-sdk-attempt/1";
  planId: Hex;                // lowercase 0x + 64 hex
  plan: Plan;                 // the full plan: chain, realm, ledger, account, nonce, deadline, actions, calldata, basis
  stage: "PLANNED" | "SUBMISSION_POSSIBLE" | "SUBMITTED" | "NOT_SENT" | "COMMITTED" | "NOT_COMMITTED_PROVEN";
  txHash?: Hex;
  publication?: bigint;       // set at COMMITTED
  final?: boolean;            // on COMMITTED: false until the admission is at a finalized block (absent: final)
  committedAt?: { blockNumber: bigint; blockHash: Hex }; // on COMMITTED: the block reconcile first saw it at (BlockRef)
  notices?: Reason[];         // the fees' notices (TIP_OVER_CEILING, FIXED_FEE_CHANGED), from the write-ahead on
  receipt?:                   // the last receipt read for txHash (a report, never a stage; absent if none was read)
    | { status: "success" | "reverted"; at: { blockNumber: bigint; blockHash: Hex }; txHash: Hex }
    | { status: "none"; readAt: number /* ms epoch */; txHash: Hex };
  passedHold?: { planId: Hex; at: number /* ms epoch */ }; // sent past the nonce hold of that hashless attempt (passHold)
  discarded?: {                // the person stopped tracking it (discardDamagedAttempt): not a verdict
    at: number /* ms epoch */;
    lock?: string;             // the lock the discard ran under (its owner: the save's lock for a part); issue 90
    cleared?: {                // set once by reconcile on finalized evidence, never removed (issue 90)
      by: "ADMITTED" | "NONCE_TAKEN" | "DEADLINE_PASSED";
      at: { blockNumber: bigint; blockHash: Hex }; // the finalized block read
    };
    hidden?: { at: number /* ms epoch */ }; // the person hid its warning (hideDiscardWarning); no evidence
  };
  history: { stage: AttemptStage; at: number /* ms epoch */; detail?: string }[];
  extensions?: Record<string, unknown>; // fields from newer SDKs, preserved on rewrite
}
```

An attempt is settled when it is `NOT_SENT`, `NOT_COMMITTED_PROVEN`, or `COMMITTED` at a finalized block
(`isSettled`); every other attempt is pending, a `COMMITTED` with `final: false` included, so reconcile keeps
re-checking it. If a reorg drops it, it goes back to `SUBMISSION_POSSIBLE` with "reorged out" in its history.
Reconcile reads a `COMMITTED` attempt at or after its `committedAt`: an endpoint behind that block is UNKNOWN
`BEHIND` and the record is left alone, and only another hash at that height (a reorg) or no `committedAt` (a record
from before 0.1 had it) can move it back. A `final` attempt is never moved back.
A `discarded` attempt (issue 77: a record damaged past recovery, discarded with `discardDamagedAttempt`) keeps its
stage, plan, hash and history: it is a local disposition, never a verdict, and the SDK no longer lists, reconciles,
sends or holds a nonce for it. A sequence part of it carries `discarded: true` too, and keeps its `planId`.
A limit: a well-formed `discarded` flag (`at` a number) is trusted as written, as the `stage` field is. Neither is
bound to the plan's identity chain, so a journal edited to mark an attempt discarded makes the SDK stop tracking it.
A discard records its owner lock (`discarded.lock`, issue 90), and `unresolved(lock)` lists a record under
`attemptLock(record)`: that lock when it is a well-formed lock key, else `lockKey(record.plan)`. So a part whose plan
lock fields are damaged is still listed under its save's lock after the save is closed, and the damaged plan is never
rewritten. A discard written before the owner lock is listed by its plan's lock when that lock is well formed (a part
discarded again from its open save gains that save's lock). A discard written before the owner lock whose plan scope
is unusable is not reliably discoverable, and no scope is invented for it. A custom
`Journal` keys `unresolved` on `attemptLock`; one that keys on `lockKey(record.plan)` finds what it did before. A
`402e5faf` reader accepts the key and ignores it (the schema stays `efs-sdk-attempt/1`).
A plan id names no chain, so two journal scopes can share one (a dev chain seeded again), and the store keys records by
plan id alone. A send never writes over another scope's record: its write-ahead is a `replaceIf` against the row it
read, and a row another scope holds answers NOT_SENT `PLAN_ID_TAKEN` (nothing sent; that record left as it was).
`SUBMISSION_POSSIBLE` is written before any call that might broadcast. An attempt in that stage is reconciled, not
sent again, except under the same-plan retry policy for a recorded funds refusal.

A direct wallet's reply supplies `txHash` only if it is a nonzero 32-byte hex string. Otherwise the write-ahead
record and its fee notices are kept without a hash. Older records with unusable hashes remain in the journal but the
SDK does not use those hashes for receipt reads or report them as submitted evidence. Only a receipt naming the same
transaction (compared without case) is kept as a mined report; only an explicit null is kept as `none`. This checks
which transaction the endpoint reported, not the truth or finality of the report.

`notices` (EFS SDK 0.1, from 2026-12-04) are the notices of the fees the attempt was signed or asked with, a `Reason`
each with its `tip` figures as tagged bigints. They are written with the write-ahead record and replaced when the same
plan is sent again after a funds refusal (absent when that send met none). Sending a `SUBMITTED` attempt again returns
them. A record without the field (written before it) has no notices.

The lock key is `efs:<chainId>@<genesisBlockHash>:<realmId>:<ledger>:<account>`, all lowercase, from `lockKey(plan)`.
`<genesisBlockHash>` is the deployment document's `genesis.blockHash` (the block the ledger was deployed in;
`plan.genesisBlockHash`); a document that names none gives `efs:<chainId>:<realmId>:<ledger>:<account>`. A dev chain
seeded again keeps its chain id, realm and ledger address but never that hash, so its journal starts empty: a save
journaled on the earlier chain is never listed, resumed or reconciled there, and `checkPlan` refuses its plans
(`RECORD_DAMAGED`, `genesis block`). Records written before the hash joined the key (`efs:<chainId>:…`) match no
scope that names one: they stay in the store, inert. So a save in flight when its deployment document gains the
hash is no longer listed, and no longer guarded against a duplicate send (its attempt is not this scope's); a tab on
an older build and a tab on a newer one also take different locks. That is acceptable only because no v2 deployment
was live when the key changed. Lookups by plan id are scoped too (`attemptIn`): a plan id is the ledger's intent
digest and names no chain, so on a chain seeded again the same publication at the same nonce and deadline has the
same id, and the earlier chain's record never answers for it (send, batch, reconcile and sequences treat it as absent;
reconcile says `NOT_IN_JOURNAL`). A record whose plan can't be read is never taken as another chain's: it may have
gone out, so it still answers (fail closed).

## The sequence record (`efs-sdk-sequence/1`)

A save split into several publications (`writer.runSequence`) is one record, replaced whenever a part moves:

```ts
interface SequenceRecord {
  schema: "efs-sdk-sequence/1";
  sequenceId: Hex;
  lock: string;               // the account's lock key
  chainId: number; realmId: Hex; ledger: Address; account: Address;
  parts: { actions, bodies, effects, planId?: Hex, ownedPlanId?: Hex, committed?: boolean, publication?: bigint,
           notices?: Reason[] }[];
  partsHash?: Hex;            // keccak256 of the parts' content as the SDK last set them (0.1; absent before)
  state: "NOT_STARTED" | "IN_FLIGHT" | "PARTIAL" | "COMPLETE" | "ABANDONED";
  ownership?: 1;              // the ownership generation it was created under, in its first record (ADR 0006)
  batchMax?: number;          // most parts per wallet request, lowered after a failed batch (1: part by part)
  history: { state, at, detail? }[];
  extensions?: Record<string, unknown>;
}
```

A part's `planId` is set only while it is planned or in flight, and each part's attempt record is the exactly-once
authority. A part's `notices` are its current attempt's, copied each time the save reads that attempt, so a save with
no `onProgress`, or resumed in another process, still has them; they are cleared when the part is planned again or
its attempt never went out, and a part without the field (written before it) has none. They are per attempt, so
`partsHash` never covers them. COMPLETE and ABANDONED are closed, so `openSequences` never returns them.

**Ownership (0.1, ADR 0006).** Every call that changes a save holds the save's lock, `sequenceLockKey(lock,
sequenceId)` = `<lock>:sequence:<sequenceId>` (lowercase), for the whole call, and takes the account's lock (`lock`)
only inside it, never the other way round. The owner writes the record only over the copy it read: a read and
compare under the lock, then `putSequence`; a journal whose lock is not exclusive (`crossContext: false`) uses its
`replaceSequenceIf` instead. A
part's `ownedPlanId` is the plan its save's owner assigned, written with `planId` before any wallet request. A
`planId` with no attempt record is cleared only when `ownedPlanId` equals it; without that, the part is UNRESOLVED and
never planned again by itself. `ownedPlanId` is optional, so no schema bump: a record written before it reads as an
older save's (its lost links are UNRESOLVED), and an older SDK ignores the field.

A new save's first `putSequence` carries `ownership: 1`; every rewrite and split keeps it, and nothing adds it to a
save later. A save without it was started by an older SDK: its proven parts are still reconciled, but work no record
proves safe (a part with no plan, a plan with no attempt, a resend) is UNRESOLVED, NOT_STARTED and PARTIAL alike. The
SDK never searches for unlinked attempts or matches bytes. On a journal whose lock is not exclusive (`crossContext:
false`) every paid step is refused (`JOURNAL_NOT_EXCLUSIVE`) before anything is written, and no missing attempt is
cleared; reads still work.

Attempt records are changed by one module (`src/actions/attempt-write.ts`): under the account's lock the record is
read again and a pure change applied to it (with `put`; `replaceIf` on a journal whose `crossContext` is false; a
send's write-ahead always goes through `replaceIf` when the journal has it, as the memory, file and IndexedDB journals
do). A receipt report or a reconcile
waits for the lock out of one budget per public call, `RECORD_WRITE_WAIT_MS` (300 ms in all, issue 86), so a ledger
read never waits on a wallet prompt; when it can't get it, nothing is written and the call stops its pass there.

`partsHash` covers each part's actions, bodies, effects, units, gas figures, split depth, deadline window, guard and
Unpin's `unpinAt` (never the per-attempt fields), set at `runSequence` and at a re-split. Resume refuses parts that
don't hash to it (RECORD_DAMAGED, nothing sent). A pending folder release that predates the distinction between
Unpin and Unhide can still be reconciled but must be reviewed again. The hash detects a corrupted or version-skewed
record; it is no secret, so it can't stop a party who can write the journal.

## Browser and worker storage (`indexedDbJournal`)

| Thing | Value |
| --- | --- |
| IndexedDB database | `efs-sdk-journal` by default (`name` option), version **2** |
| Object store | `attempts`, keyPath `planId`, index `lock` (not unique) |
| Row | `{ planId: string, lock: string, stage: string, json: string }`; `json` is the record's storage form; `lock` is `attemptLock(record)` (a discarded record's owner lock, issue 90) |
| Object store (v2) | `sequences`, keyPath `sequenceId`, index `lock` (not unique) |
| Row (v2) | `{ sequenceId: string, lock: string, state: string, json: string }`; `json` is `encodeSequenceRecord` |
| Upgrade 1 → 2 | adds `sequences`; `attempts` and every record in it are untouched. A v1 database read by v2 code (without a write) is not upgraded, and its sequences read as empty. The first sequence write upgrades it. |
| Transactions | `durability: "strict"`; `put` resolves only after the transaction completes |
| Web Lock name | the lock key itself (`efs:…`). Locks are per origin, so they cover every tab and worker |
| Conditional write | Without Web Locks (`crossContext: false`), the SDK writes through `replaceIf` / `replaceSequenceIf`: the read, compare and put run in one `readwrite` transaction, atomic across tabs. Such a journal takes no paid step (`JOURNAL_NOT_EXCLUSIVE`); these writes serve its reconciles. With Web Locks, `put` and `putSequence` under the lock |

Nothing is written until a submission: creating the journal, `get`, `unresolved` (so `writer.pending()`) and
`withLock` never create the database. Reads open it without a version and abort the creating upgrade, so on a fresh
origin they return nothing and leave `indexedDB.databases()` unchanged. The first `put` creates it, and `put` runs
only as the write-ahead of a real send. A reader that found nothing still sees a database created later by another
tab.

Apps keep their own data in **their own database**, under a name that does not start with `efs-sdk-`. Apps never open
the `efs-sdk-journal` database themselves. An app's Web Lock names do not start with `efs:`. A future SDK version
that changes this layout raises the database version and migrates. A connection open in another tab is closed on
`versionchange` and reopened at its next use.

## Node storage (`fileJournal(dir)`)

```text
<dir>/attempts/<planId>.json    one record per plan (encodeJournalRecord), written temp → fsync → rename → dir fsync
<dir>/attempts/.<planId>.json.<pid>.<random>.tmp   only while a write is in flight (ignored by readers)
<dir>/sequences/<sequenceId>.json  one record per split save (encodeSequenceRecord), written like attempts
<dir>/locks/<sha256(lockKey)[0:32]>.lock   {"pid","host","at","token"} while a send holds the lock
```

A lock file whose owner is gone is taken over. An owner is gone when the lock is on the same host and its pid no
longer exists, or when the lock is older than `staleLockMs` (default 30 minutes). A live holder refreshes its lock's `at` every third of
`staleLockMs` (temp file and rename, only while the token is still its own), so a live operation longer than
`staleLockMs` is never taken over; only a holder that stopped running (a frozen or killed process) ages out. A record that does not parse
raises an `EfsFault`; it is never skipped. Use a local disk, one directory per user and machine. Network filesystems
are not supported.

**The tag release (contracts 2462e54).** `ActionData.salt` is `saltOrStrength` (the vendored ABI's field name: CREATE's
salt, a BIND's or UNBIND's strength). Records written before name the field `salt`; they belong to deployments the tag
release replaced (another ledger, another Realm), so they are never sent again, and readers that only display them may
read either name.
