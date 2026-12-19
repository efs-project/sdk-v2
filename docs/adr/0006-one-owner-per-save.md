# ADR-0006: One owner per save, and legal attempt transitions

**Status:** accepted · **Date:** 2026-12-19 · Issues 81 and 82 (efs-project/sdk-v2)

## Context

A split save's record (`efs-sdk-sequence/1`) was read once at the start of a call, carried through it, and written
back whole, with no lock. Two calls on one save (a resume beside a background `reconcileSequence`, an abandon beside
a resume, two tabs) each wrote their own copy, so the later write silently undid the earlier one. A part whose plan
had no attempt record was cleared as "never sent", which is true only when the save that assigned the plan never
reached its write-ahead. Measured on main fc9cb72: a content part was sent again and admitted twice, at two fees, and
a folder entry the ledger had stopped never read as saved.

Attempt records had the same flaw at a smaller scale. `noteReceipt` and `reconcileAttempt` read a record, changed it
and put it back whole: a late receipt report removed a discard mark, a late reconcile moved a COMMITTED record back to
SUBMITTED or wrote `final: false` over `final: true`, and a reconcile beside a same-plan resend dropped its hash.

## Decision

- **One owner per save.** Every call that changes a save (runSequence, resume, both reconcileSequence paths, abandon,
  resplit, batch and discard) holds the save's own lock, `sequenceLockKey(lock, id)`, for the whole call. The owner
  reads the record under it and every write is conditional on the copy it holds. A competing call never waits: it
  answers BUSY with the save as last recorded, asks no wallet, and writes nothing. A progress callback that calls back
  into its own save gets BUSY.
- **Lock order.** The save's lock before the account's lock, always. One account lock per submission. A discard
  discovers the save's owner, takes both locks in that order, checks again under them, and retries or answers BUSY.
- **A missing attempt is not proof.** Every assignment is recorded before any wallet request, with an owner's mark
  (`ownedPlanId`). A plan with no attempt is cleared only when the save's own mark names it. A link without the mark
  (left by an older SDK) stays UNRESOLVED: never planned again on its own, and the reason explains that a new save of
  that part may cost a second fee. Resume never reassigns by bytes, and never blocks other saves of the same bytes.
- **Only positive evidence continues a save** (PR 83 review). A new save is created with an ownership marker,
  `ownership: 1`, in its first `putSequence`; every rewrite and split keeps it, and it is never added to a save
  opened, rewritten or split later. Without it, a stale write by an older SDK may have dropped a part's link (its
  plan id and outcome) while the attempt survives, unlinked. So a save without the marker reconciles only what its
  records prove, and never leaves resume through a send: after the first reconcile (and the discard and walk-version
  checks) it answers its progress, before any funds resend, plan or batch, whatever path its parts took. The reason
  is UNRESOLVED when work is left that nothing proves safe (a part with no plan, a plan with no attempt, or a resend:
  a funds retry, a proven non-send), in NOT_STARTED and PARTIAL saves alike; with a part still in flight it is the
  plain in-flight progress, and a later Continue still sends nothing. No attempt is searched for and nothing is matched by bytes. A COMPLETE older save reads and
  settles as before. The way out is an explicit, separate save (abandon, then a new runSequence) after the possible
  second fee is explained; resume never does it, and Continue is never consent.
- **No paid step without exclusion.** A journal whose lock does not exclude every context on its store
  (`crossContext: false`: IndexedDB without Web Locks) is refused for runSequence, resume, send, run and batch with
  `JOURNAL_NOT_EXCLUSIVE` before any plan is assigned or the wallet is asked, and a missing attempt is never cleared
  on it. Reads still work. Conditional writes protect a record, but not a send between another context's assignment
  and its write-ahead, so this overrules accepting that gap.
- **One mutation module for attempt records** (`attempt-write.ts`). Evidence is read outside the lock; under the
  account's lock the record is read again and a pure change is applied to the record as it is now. A change from a
  stale observation is never returned as the winning verdict: the answer is the record's own. The changes follow
  legal transitions, never a ranking of stages: a receipt only onto the same hash, on its way, not discarded; a
  decided verdict only onto the record as read, or a finalized one onto a record that moved on; a reorg move-back
  only against the same current `committedAt`. Writes inside a send use the lock the send already holds. A write that
  takes the account's lock waits out of one budget per public call (`RECORD_WRITE_WAIT_MS`, 300 ms in all; issue 86,
  Codex's ruling): on the first BUSY the call stops its pass and answers the last verified progress with BUSY, with
  no further wait, settle sleep, send, retry or abandonment. An explicit `waitForLock` is used as given. A reconcile
  whose write lost answers with the winner's verdict and no basis of its own, so a save records the winner's
  `committedAt`, never the losing read's block as a check or an admission.
- **No schema bump.** `ownedPlanId` and `ownership` are optional fields. A conditional write is a read and a compare under the
  lock, then the same `put` or `putSequence` as before, so a journal wrapped to observe writes still sees each one.
  Only a journal whose lock is not exclusive (`crossContext: false`: IndexedDB without Web Locks) is written through
  its optional `replaceIf` and `replaceSequenceIf`, each one readwrite transaction. The node journal's lock is refreshed while it is held, so a live
  operation longer than `staleLockMs` is never taken over.

## Consequences

- A single save with no competing call answers and writes exactly as before, except that its parts carry
  `ownedPlanId` and some redundant rewrites are skipped.
- New answers: BUSY from save calls and discard while another call owns the save; UNRESOLVED for a link an older
  journal lost, and for an older save's unproven work; JOURNAL_NOT_EXCLUSIVE for any paid step on a journal without
  exclusion. Clients treat BUSY as "check again shortly", UNRESOLVED as "review, then abandon and save again", and
  JOURNAL_NOT_EXCLUSIVE as "save from a secure page".
- A custom journal must give exclusive `withLock` on any string key, not only account keys. One that sets `crossContext:
  false` must also implement `replaceIf` and `replaceSequenceIf`, and a wrapper that overrides `put` or
  `putSequence` on such a journal must override those too.
- An older save that was mid-way stops for review even where continuing would have been safe: the price of trusting
  no inference. Completed saves and new saves are not affected.
- Limits that remain: `memoryJournal` and the local locks cover one JavaScript context; two SDK versions on one
  journal follow the older one's rules. LIMITATIONS.md states them.
