# A discarded attempt that may still land: the advisory (issue 90)

**Status:** design, reviewed. Codex answered "design yes, with corrections" at `7af7e11` and ruled on the five
questions; this revision carries those rulings, which the note follows wherever the two once differed. Nothing is
built. The client side is client-v2 issue 188.
**Code read:** main `a44f6ac`. The SDK files there equal `402e5faf`; every `file:line` below is at that commit, under
`packages/sdk/src/`. Ledger lines are contracts-v2 at `bf6911c`, the commit `protocol-inputs/lock.json:5` vendors.

**The gap.** `discardDamagedAttempt` stops tracking a record damaged past recovery, but its transaction may still
land. A later EFS send that takes the same principal and ledger nonce reverts with `E_NONCE`
(`src/core/LedgerCore.sol:283`, `:285`) and pays its fee: 49,508 gas in PR 88's variants B2w and B3. Today every
check skips a discarded record: the nonce rule (`actions/send.ts:973`), the twin rule (`actions/send.ts:891`) and
`pending` (`actions/writer.ts:204`). Nothing durable tells a client the risk exists.

## 1. The shape

```ts
/** What this journal knows of discarded attempts that may still land, for one lock. Plain data (api-0.1:15). */
export interface DiscardAdvisory {
  kind: "efs.discardAdvisory";
  lock: string;                     // lockKey: efs:<chain>@<genesis>:<realm>:<ledger>:<account>
  risk: "NONE" | "UNKNOWN" | "UNREAD"; // UNKNOWN: an attempt may still land. UNREAD: the journal could not be read.
  active: readonly Hex[];           // planIds whose collision is UNKNOWN and that are not hidden: what the line shows
  id: Hex;                          // keccak256 of (lock, risk, sorted UNKNOWN planIds, sorted active planIds): a display memo, never compared by the SDK
  attempts: readonly DiscardedAttempt[]; // every discarded attempt of this lock in this journal, oldest discard first
}
export interface DiscardedAttempt {
  planId: Hex;
  discardedAt: number;              // discarded.at
  stage: "SUBMISSION_POSSIBLE" | "SUBMITTED"; // as recorded; the discard freezes it
  untrustedTxHash?: Hex;            // the recorded hash, when well formed; never read to decide anything
  sequenceId?: Hex;                 // the save it was a part of, when this journal knows it
  proves: { nonce: bigint; deadline: bigint } | null; // from its own calldata (lookupOf, no part); null: nothing
  /** The future: can a new send still collide with it? */
  collision: { state: "UNKNOWN" } | { state: "CLEARED"; by: "ADMITTED" | "NONCE_TAKEN" | "DEADLINE_PASSED"; at: BlockRef };
  /** The past: what happened to it, from finalized ledger evidence only. */
  outcome: "UNKNOWN" | "COMMITTED" | "NOT_COMMITTED_PROVEN";
  /** Set while the person hides its warning (§4). Changes no evidence: collision and outcome stay as they are. */
  hidden?: { at: number };
}
```

- `collision` and `outcome` are separate fields: one says whether a new send can still collide, the other what
  happened to the discarded attempt.
- Every field is a string, number, bigint or plain object, so `structuredClone` keeps it.
- The advisory lives beside the plan, never inside it. It is not part of the `Plan`, the intent digest or any id, so a
  plan's id and calldata are the same with or without it.
- `id` hashes the lock and the risk state with the planIds, so UNREAD and NONE, or two accounts, never share a memo
  key. It also hashes `active`, so it is a display key: it changes whenever the line would change, a hide or a restore
  included (Codex's hold on `fb8327d`). One key, not a risk key beside a display key: the SDK never compares `id`
  (it compares members, below), so a separate risk key would have no reader, and a UI that memoizes the line on a key
  that a restore leaves unchanged would keep the line hidden after the warning came back.

**Results that carry `advisory`.** The advisory is read last, after the chain reads, so it is the freshest part of the
answer. A journal read that fails gives `risk: "UNREAD"`; the plan is still PLANNED.
- `writer.planActions`: `PlanResult` PLANNED (`actions/types.ts:77`).
- `writer.planSequence`: `PlanSequenceResult` PLANNED (`actions/types.ts:72`).
- `writer.review`: `Review` (`actions/types.ts:80-98`). Today it reads no journal (`actions/writer.ts:172-189`).
- Every EFS ledger planner's PLANNED answer:
  - files: `files/entries.ts:185`, `files/edit.ts:184`, `files/location.ts:389` and `:614`, `files/adopt.ts:110`;
  - tags: `tags/plan.ts:193`, `tags/statements.ts:188`, `:291` and `:576`, `tags/texts.ts:210`, `tags/marks.ts:155`;
  - records: `records/publish.ts:152`.
- **The structural writer change.** These planners take a structural writer, `{ principal, guard? }`
  (`files/entries.ts:1112`). It gains a required `discardAdvisory(): Promise<DiscardAdvisory>`, a new `EfsWriter`
  method. An app that passes its own object must add the method. api-0.1 and each planner's doc say so.
- `SequenceProgress` of an actionable save (`actions/sequence.ts:178-240`), from `runSequence`, `resume`,
  `reconcileSequence`, `pendingSequences` and `openJournal` (`actions/sequence.ts:2081-2112`), reload included. The
  listing after a reload is where a save shows NOT_STARTED with no reason today (`actions/sequence.ts:907-918`).
- **One read per lock in a listing.** A listing reads the advisory once for each distinct lock and shares that
  snapshot across its rows: one read for one account, never one per save.
- `Reason.advisory`, on the new ADVISORY_CHANGED (§3): on `SendResult` NOT_SENT from `send` and `run`, and on the
  batch's NOT_SENT (`actions/batch.ts:47`). The batch path is internal; it reaches a caller as
  `SequenceProgress.reason` with `mode: "batch"`.

These do not carry it:
- Biomapper votes: they touch no ledger and no journal (`integrations/biomapper/send.ts:3-4`).
- `onProgress` snapshots: they are built without a journal read (`actions/sequence.ts:1161-1163`). A snapshot leaves
  `advisory` absent, and an absent advisory never means NONE.

**The caller hands back what the person saw.** `SendOpts.reviewedAdvisory?: DiscardAdvisory` is the object the review
showed for this action: never a newer background read. `SequenceOpts` extends `SendOpts` (`actions/sequence.ts:71`),
so `runSequence`, `resume` and the batch hand it to every send, as they do `passHold` (`actions/send.ts:89`).

Under the lock:
- *Current* is the normalized (lower-case) planIds whose `collision` is UNKNOWN now, hidden ones included.
- *Reviewed* is the same set from `reviewedAdvisory`. It is empty when `reviewedAdvisory` is absent, and empty when its
  `risk` is UNREAD: an UNREAD review acknowledges no ids.
- *Shown now* is the planIds whose collision is UNKNOWN and that are not hidden now (`active` of the current read).
  *Shown then* is `reviewedAdvisory.active`, empty when absent or UNREAD.
- The send goes only when current ⊆ reviewed **and** shown now ⊆ shown then.
- `reviewedAdvisory.lock` must equal `lockKey(plan)`, or the call throws MISUSE.

The rules that follow from this:
- The SDK compares members, never `id`. A digest cannot tell a shrink from a change.
- **A shrink needs no renewed review.** The person accepted every member, and a subset is less risk. Asking again for
  less risk is the repeated modal the issue rules out. {A, B} becoming {B, C} is not a subset, so it returns.
- **No loop.** An unchanged set passes. A return happens only for a member the caller has not reviewed or not been
  shown, and it carries the current advisory. Each return therefore needs a new discard or a restore, and only a
  person does either.
- **The press reads what a review reads.** The locked comparison and the advisory on the ADVISORY_CHANGED reason use
  the same discovery as `readAdvisory`: the lock's unresolved attempts, plus the legacy discards its open saves name
  (§2). So a press never sees less than a review did, and a first direct send with no review, or a review whose
  backfill was skipped because the lock was held, still answers before the wallet. The lock is already held there, so
  the press writes each legacy owner lock itself (`held: true`, no second `withLock`); it never relies on an earlier
  review's write having landed.
- **A hide is a shrink; a restore is not.** Hidden ids stay in *current*, so a hide in another tab never removes a risk
  already accepted, and shown now only lost a member: the press sends. A warning hidden when the person reviewed and
  turned back on since (in any tab) is in shown now but not in shown then, so the press answers ADVISORY_CHANGED
  before the wallet. The person never saw that line for this action. The detail allows either cause: "not shown in
  the review (discarded since, or its warning turned back on)". It never says a new discard happened.
- **A client that never asked** sends no `reviewedAdvisory`. When the set is not empty, the send returns before the
  wallet is asked. Forgetting costs a round trip, never a silent fee.
- **A failed read under the lock stops before the wallet with a journal error.** That is NOT_SENT JOURNAL_UNAVAILABLE,
  the path `sendPlan` and the batch already take (`actions/send.ts:1532-1541`, `actions/batch.ts:286-297`). It is
  never read as an empty set, and it never answers ADVISORY_CHANGED, so it cannot loop the review.

## 2. The scope

The scope is the journal lock, `lockKey` (`actions/journal.ts:194-198`) over `journalScope`
(`actions/journal.ts:109-115`): chain and genesis, realm, ledger, account. The nonce rule uses the same scope
(`actions/send.ts:948-953`). Every EFS send in it takes that lock: a fresh plan (`actions/send.ts:1199`), a batch
(`actions/batch.ts:118`), and a save's parts, resent ones included (`actions/sequence.ts:1346`, `:1424`, `:1576`).
Only this journal is known. Another device's journal, or a `memoryJournal` in another tab, is not seen
(`actions/send.ts:954-955`).

**Finding the records:** `journal.unresolved(lock).filter(isDiscarded)`.
- A discard requires stage SUBMISSION_POSSIBLE or SUBMITTED (`actions/sequence.ts:1876-1879`) and keeps the stage
  (`actions/sequence.ts:594-607`).
- Nothing moves the stage afterwards. Reconcile answers DISCARDED before it reads anything
  (`actions/reconcile.ts:136-143`). `reconcileParts` skips the part (`actions/sequence.ts:987-996`). The nonce rule
  skips the record (`actions/send.ts:973`).
- So the record is never settled (`actions/journal.ts:604-605`) and stays in `unresolved` for good.
- `pending` does not serve: by definition it is `unresolved` minus the discarded records (`actions/writer.ts:203-204`).

**The owner lock is captured at the discard.** Abandon is not evidence, so a discarded record must stay findable
after its save is abandoned.
- **The hole today.** `unresolved(lock)` matches on the lock the stored plan names. The memory and file journals
  compute it at read (`actions/journal.ts:558-561`, `node/journal.ts:334`). The IndexedDB journal writes the row's
  lock from the plan at put (`web/journal.ts:165`, `:197`) and reads by that column (`web/journal.ts:214-218`). A
  save's part can be discarded with damaged plan lock fields, because only a standalone attempt gets the lock check
  (`actions/sequence.ts:1866-1867`). Today such a part is found only through its open save, and after `abandon`, not
  at all.
- **The fix.** The discard writes `discarded: { at, lock }`, where `lock` is the lock the discard ran under
  (`actions/sequence.ts:1848`). For a part, that equals its save's own lock. Discovery keys on one helper,
  `attemptLock(r) = r.discarded?.lock ?? lockKey(r.plan)` (a `lock` that is a well-formed lockKey only). The three
  journals use it in `unresolved`, and the IndexedDB journal also uses it for the row's `lock` column at put. The
  damaged plan is never rewritten.
- **A restart between the two writes** is covered. The attempt write comes first (`actions/sequence.ts:1885-1889`), and
  it carries the lock, so the record is findable before the part is marked (`actions/sequence.ts:1891-1899`).
- **Legacy discards** (`discarded: { at }` with no lock, written before this change). While an open save still holds
  the part, its lock is the save's recorded `lock`: the SDK backfills `discarded.lock` from it, under the account lock,
  as one legal attempt-write transition. Both the review (`readAdvisory`, which takes the lock only if it is free) and
  the press (which already holds it) find the part through its open save and write the backfill. With no open save,
  attribution cannot be recovered. That record is found only by its plan's lock, if that is well formed. The SDK never
  invents a scope, and api-0.1 states this limit.
- **A plan id is not unique across scopes** (`actions/journal.ts:116-120`), and the store keys records by plan id
  alone (`web/journal.ts:75`, the file name in `node/journal.ts`). A write-ahead from another scope with the same id
  would replace that scope's record and erase its evidence, a discarded one included. The send refuses instead:
  NOT_SENT, reason `PLAN_ID_TAKEN`, retry "after-replan".
  - **What it means.** A local journal key is occupied by another scope's record. It is not an on-chain refusal. The
    detail, Codex's words: "Another deployment has a saved transaction record with this plan ID. Nothing was sent for
    this step. Prepare a different plan and review it."
  - **No promise that a new plan changes the id.** The same head, or a fixed deadline, can give the same id again. There
    is no automatic loop: each call answers PLAN_ID_TAKEN once, and nothing reconciles or reads the other scope's record.
  - **The scoped reads cannot see the collision.** `attemptIn` hides another scope's row (`actions/journal.ts:124-128`).
    A save wraps its journal in `scopedJournal` (`actions/sequence.ts:1158`) before `watchWriteAhead`
    (`actions/sequence.ts:1283`), so even its `get` misses it. The check is therefore a raw store read inside the SDK.
    A row is another scope's when its `discarded.lock`, or else its plan, names another scope. The raw read is never
    exposed to reconcile or to any public read.
  - **The raw read replaces a read, not adds one.** `sendPlan` and the batch already read the stored record under the
    plan id (`actions/send.ts:1202`, `actions/batch.ts:123`). The build reads the raw row once and derives the scoped
    `prior` from it, so the press path makes the same number of reads.
  - **The write itself is guarded.** Different account locks do not serialize the shared plan-id slot, so a check before
    the write is not enough. The write-ahead is a compare-and-replace against the row the check read: `replaceIf`
    (`actions/journal.ts:466`), which the IndexedDB journal has (`web/journal.ts:161-176`) and the memory and file
    journals gain. It refuses when the row appeared or changed since the check, and the send then answers
    PLAN_ID_TAKEN. A journal without `replaceIf` falls back to a read and a put.
  - **A batch** checks every member before it writes any, so a collision on a later member leaves no SUBMISSION_POSSIBLE
    record. If a later member's guarded write is refused (a concurrent write from another scope), the members already
    written are set to NOT_SENT before the call answers. The wallet is not asked either way.

**What a damaged record can still prove.** A discard requires `lookupOf(record, lock, planId, part)` to be
unrecoverable (`actions/sequence.ts:1880-1883`), with the part. The nonce rule looks the record up without the part
(`actions/send.ts:974`). Looked up that way, a record that failed only the part checks (`actions/lookup.ts:106-115`)
is intact or recovered, and its calldata proves its principal, nonce and deadline (`actions/lookup.ts:116-128`). So
there are two kinds: **(a)** a record that proves nothing (`proves: null`), and **(b)** a record that proves its nonce.

**No narrowing to (b)'s nonce.** Show the advisory across the whole lock for both kinds. A save plans each part at the
latest nonce just before it sends it (`actions/sequence.ts:1563-1566`), so a review cannot know which nonce a later
part takes. A send below N moves the principal to N, and then (b) can take N from the next part. A notice narrowed to
one nonce would mislead. The proven nonce is used to clear (b) (§4).

## 3. The recheck

**Where it runs.**
- In `sendPlan`, after the twin check (`actions/send.ts:1232-1234`) and before `nonceHolds` (`actions/send.ts:1237`).
- In `sendPlansAsBatch`, after the twin loop (`actions/batch.ts:136-140`) and before `actions/batch.ts:143`.
- The sequence paths reach the wallet only through these two (`actions/sequence.ts:1346`, `:1424`, `:1576`).
- The recheck runs under the account lock, and so does a discard (`actions/sequence.ts:1848`). The set therefore
  cannot change between the recheck and the write-ahead (`actions/send.ts:1343`, `actions/batch.ts:223`).

**What RPC runs before it.** The recheck itself makes no RPC, and it runs before `nonceHolds`, the estimate and the
wallet. One RPC can already precede it: for a funds resend, `sendPlan` calls `resendWindow` (`actions/send.ts:1204`,
`:175-187`) before the twin check. The recheck cannot move above that point. A plan already SUBMITTED must keep
answering SUBMITTED (`actions/send.ts:1205-1229`) rather than ask for a review.

**The answer to a newly observed risk.** Status `NOT_SENT`, with
`reason: { code: "ADVISORY_CHANGED", retry: "after-review", detail, advisory }`.
- That step makes no wallet request and writes no attempt.
- A save answers its progress, NOT_STARTED or PARTIAL. Parts already paid for stay as they are, committed or in
  flight. The refused part never reached a write-ahead, so `reconcileParts` clears its plan
  (`actions/sequence.ts:1004-1009`). The same save resumes.
- There is no automatic batch fallback. `smallerBatch` keeps the batch size for a NOT_SENT without a wallet code
  (`actions/sequence.ts:1947-1952`). So the save does not retry part by part, and the loop at
  `actions/sequence.ts:1625-1646` stops with the reason.
- The call never resubmits by itself.

**Why a new code.** Callers branch on `code` (`core/errors.ts:5-6`), and none of the existing codes says "the risk you
agreed to grew":
- NONCE_IN_FLIGHT means a named holder blocks this nonce: wait, or settle it (`core/errors.ts:128-136`, `:271-277`). A
  discarded attempt holds nothing.
- DISCARDED is retry "never" and makes a save abandon-only (`core/errors.ts:298-304`).
- RESPLIT means more approvals (`core/errors.ts:212-218`).
- UNRESOLVED means a save lost a link (`core/errors.ts:248-256`).

The retry class "after-review" already means "the person must see what changed and choose to go on"
(`core/errors.ts:8-11`). The new code joins `ReasonCode` and api-0.1, which `test/reason-codes.test.ts` enforces.

**What the caller does.** Show the review again with the line, read from `reason.advisory`. On the person's press,
pass `reviewedAdvisory: reason.advisory`:
- for one plan, `send(plan, …)` again; the plan stays valid until its deadline;
- for a save, `resume(progress.sequenceId, …)` on the same save. The save already exists (`actions/sequence.ts:1725`),
  and `runSequence` again would start a second one.

**Beside the nonce hold.** The hold and the twin rule skip discarded records (`actions/send.ts:973`, `:891`). The
advisory reads exactly those records, so no record answers to both. The hold refuses a send until a fact changes. The
advisory never refuses a send whose risk set was reviewed.
- **No new hard hold** (ruling 5). A proven nonce is not proof of a pending transaction. A zero deadline with no
  admission would block the account for good.
- What stays as it is: the holds before a discard, the exact-plan protection, and abandon-only after a discard.

## 4. What clears it, and what does not

None of these clears it:
- **A receipt alone, or the retained hash.** A damaged record's hash is never read (`actions/send.ts:1081-1089`).
- **The wallet's nonce advancing.** In B2w both transactions were mined on different account nonces and the same
  ledger nonce.
- **Elapsed time.**
- **One later send.** In B3 the later send is the one that reverted.
- **An abandon** (§2).
- **A hide** (below).

Only verified scope (`lookupOf` holds in this lock, without a part) and **finalized** ledger evidence clear it. The
evidence is `publicationAt(principal, nonce)`, the read reconcile already makes (`actions/reconcile.ts:171-175`):
- **ADMITTED:** the admission at its nonce has its digest. Outcome COMMITTED. It cannot land again: the ledger answers
  `AlreadyAdmitted` (`LedgerCore.sol:280-281`).
- **NONCE_TAKEN:** the admission at its nonce has another digest. Outcome NOT_COMMITTED_PROVEN, because the ledger
  answers `E_NONCE` (`LedgerCore.sol:283`).
- **DEADLINE_PASSED:** the proven deadline is nonzero, the finalized block's timestamp is past it, and that block
  holds no admission. Outcome NOT_COMMITTED_PROVEN, because the ledger answers `E_EXPIRED`
  (`src/core/LedgerIngress.sol:168-169`). A zero deadline never passes.

**(a) can never be cleared.** Its nonce is unknown, so there is nothing to read. Its deadline is unknown and may be
zero. Its hash is untrusted. It stays UNKNOWN for good.

**(b) can be cleared by all three.**
- Today `writer.reconcile(planId)` answers DISCARDED without reading (`actions/reconcile.ts:136-143`).
- The change: for a discarded record whose own lookup holds, reconcile reads at the finalized block. It records
  `discarded.cleared: { by, at }` on the record itself, and answers the outcome with reason DISCARDED kept.
- The save stays abandon-only; clearing never revives it.
- Nothing runs this read by itself. A client calls it for attempts whose `proves` is set, for example beside its
  `reconcileSequence` pass.
- The write goes through `actions/attempt-write.ts` like every attempt change, under the account lock, as one new
  legal transition: a discarded record gains `discarded.cleared` once, and never loses it or moves back.

**What a client shows.**
- One quiet inline line above every paying press while `active` is not empty: Save from a planner review, Send, Send
  again, Continue, and a batch.
- No modal and no lock; the press stays enabled. A renewed review comes only when the set grows.
- The line lasts as long as the risk. For (b), evidence ends it. For (a), nothing on chain ever will, so the person
  can hide it.
- No fixed time limit: the only clock is a proven deadline, and the ledger enforces that.

**"Hide this warning"** (ruling 4) is optional and reversible.
- `writer.hideDiscardWarning(planId, { hidden })` sets or clears `discarded.hidden: { at }`. It applies to one
  attempt of kind (a) in this journal, and it is another legal attempt-write transition under the account lock.
- It changes no evidence. `collision` and `outcome` stay UNKNOWN, `hidden` is exposed, and the history keeps a line
  for each hide and each restore.
- `active` leaves the attempt out, but the recheck still counts it (§1). It never mutes a later discard, which has
  its own planId.
- Another tab's hide never removes a line already on screen here. This tab shows the advisory it reviewed until its
  next review, and its press sends (a shrink).
- Another tab's restore of a warning this tab reviewed while hidden brings this tab's review back: ADVISORY_CHANGED
  before the wallet (§1). `risk` stays UNKNOWN while every warning is hidden; the client keys the line on `active`.
- The words, Codex's: "The earlier transaction could still go through and cost you a fee. Hiding this warning does
  not cancel it. You can turn the warning back on in save history." Show the last sentence only where the client has
  that history.
- If restoring is too large to build now, the hide waits. The advisory does not.

## 5. Tests, red first

**How they run.**
- Two tabs are two writers over one shared journal, which means one store and one lock.
- A "fresh handle" is a new journal instance over the same store: a reload.
- The same tests run on the IndexedDB journal in `test/journal.browser.test.ts`.
- A damaged record is written to the journal directly, as `test/damaged-attempt.test.ts` does.
- "Wallet calls" counts `eth_sendTransaction` and `wallet_sendCalls`.
- Chain tests run on a local anvil fixture of their own, as `test/integration/damaged-holder.test.ts` does.

| # | Setup | Assertion |
|---|---|---|
| 1 | Tab 1 plans (advisory empty). Tab 2 discards D1. Tab 1 presses with the reviewed advisory: `send`, and separately `runSequence`. | `send`: NOT_SENT, `reason.code` ADVISORY_CHANGED, retry "after-review", `reason.advisory` UNKNOWN planIds = [D1]. `runSequence`: state NOT_STARTED, same reason. 0 wallet calls, no SUBMISSION_POSSIBLE record for the plan. |
| 2a | {A} reviewed, then B is discarded, then the press. | ADVISORY_CHANGED, `advisory` UNKNOWN planIds = [A, B], 0 wallet calls. |
| 2b | Press again with {A, B} (`resume` for a save). | SUBMITTED (COMPLETE for a save), 1 wallet call. |
| 2c | {A} reviewed, set unchanged; press twice. | Neither press returns ADVISORY_CHANGED; each makes its wallet calls. |
| 2d | {A, B} reviewed, A cleared (test 10), then the press. | It sends, with no return. {A} reviewed and the set now {B}: ADVISORY_CHANGED. |
| 2e | The reviewed advisory has `risk` UNREAD, and D1 is discarded. | ADVISORY_CHANGED (UNREAD acknowledges nothing). UNREAD and NONE advisories of one lock have different `id`s. |
| 2f | `unresolved` throws JOURNAL_UNAVAILABLE under the lock. | NOT_SENT JOURNAL_UNAVAILABLE, 0 wallet calls, no ADVISORY_CHANGED. |
| 3 | D1 discarded. A new, unrelated save on the same account. | Its planner's PLANNED answer has `risk` UNKNOWN and planIds [D1], and the plan's id and calldata equal those planned with an empty journal. Pressed without `reviewedAdvisory`: ADVISORY_CHANGED, 0 wallet calls. |
| 4 | Discard D1 (standalone), then D2 (a part of save S). | `attempts` = [D1, D2] by `discardedAt`; `sequenceId` = S on D2 only; `id` changes when D2 is added; the same set read in another order has the same `id`. |
| 5 | D1 discarded on account 1. Account 2 on the same deployment; account 1 on another realm, or on a reseeded genesis. | `risk` NONE and `attempts` empty for each. Their sends go with no `reviewedAdvisory`. |
| 6 | Reload: a fresh handle, a new writer and `openJournal`, with a NOT_STARTED save and D1. Three saves of one account listed. | `pendingSequences()` progress has `advisory.risk` UNKNOWN and planIds [D1]; so does `openJournal(...).pendingSequences()`. One journal read for the three rows. An `onProgress` snapshot has no `advisory`. |
| 7 | Another call holds the account lock (`withLock` pending). Press, with `waitForLock: false`. A discard waits for the lock while a send holds it. | BUSY, no compare, 0 wallet calls. The discard's write lands after that send's wallet call. The next press returns ADVISORY_CHANGED. |
| 8 | Batch: an atomic wallet stub and two or more parts. Discard between plan and press. | Progress reason ADVISORY_CHANGED, `mode` "batch", 0 `wallet_sendCalls`, 0 `eth_sendTransaction` (no fallback to one part at a time), `batchMax` unchanged. |
| 8b | A part-by-part save of three parts. Part 1 commits; D1 is discarded before part 2 is planned. | PARTIAL, `committed` 1, ADVISORY_CHANGED, no record for part 2. `resume` of the same save with the new advisory sends parts 2 and 3; part 1 is not sent again. |
| 9 | Resume: a part refused for funds (fundsResendable). Another attempt is discarded. `resume` with the old review. | ADVISORY_CHANGED, 0 wallet calls, the part's record unchanged. |
| 10 | (b): a discarded part whose own calldata proves its lookup, on the chain. | UNKNOWN while the admission is at latest but not finalized. CLEARED ADMITTED once finalized. Variants: NONCE_TAKEN; DEADLINE_PASSED with a nonzero deadline; a zero deadline never clears by time. The save stays abandon-only after each. |
| 11 | (a): unrecoverable and discarded. Mine past any deadline, advance the account nonce, record a receipt for its hash, make one later send, abandon its save. | `collision` UNKNOWN after each step. No nonce hold for it at any step. |
| 12 | A part with damaged plan lock fields is discarded, then its save abandoned. | A fresh handle finds it in the advisory of the save's lock (`discarded.lock`). A writer of an unrelated scope does not. The plan is unchanged byte for byte. |
| 12b | A restart between the attempt write and the part write of a discard. | A fresh handle finds the attempt by `discarded.lock` before the part is marked. |
| 12c | A legacy discard (`discarded: { at }`, no lock) of a part with damaged plan lock fields: once while its save is open, once after abandon. | Open: backfilled with the save's lock, and found. After abandon: not found, with no scope invented. |
| 12d | Another scope's record holds D1's planId. Three paths: a direct send; `resume` of a save; a batch whose collision is on its second member, after a first part already committed. | NOT_SENT (progress reason for the save), `reason.code` PLAN_ID_TAKEN, retry "after-replan", Codex's detail. 0 wallet calls. The other scope's record is byte-identical. No SUBMISSION_POSSIBLE record is written. The committed part is intact. |
| 12e | The other scope writes the id between the check and the write-ahead (a journal gate holds the send there). | PLAN_ID_TAKEN from the refused compare-and-replace, 0 wallet calls, the other scope's record byte-identical. In a batch, earlier members end NOT_SENT. |
| 12f | Plan again at the same head, so the same id. | PLAN_ID_TAKEN again, once per call; no loop, and the other scope's record is never reconciled. |
| 13 | Shapes. | `structuredClone(x)` deep-equals x for the advisory on PlanResult, Review, progress and reason. A `reviewedAdvisory` of another lock throws MISUSE before any read. `test/reason-codes.test.ts` names ADVISORY_CHANGED. |
| 14 | Hide (only if it is built). Hide D1, in tab 2, while tab 1 shows a review with [D1]; then a later discard D2; then restore D1. | Tab 1's press sends with its reviewed [D1]. D1's `collision` and `outcome` stay UNKNOWN, `hidden` is set, and it is not in `active`. D2 is in `active`. After the restore D1 is in `active` again, and its history has both lines. |
| 14b | Tab 1 reviews while D1 is hidden (`active` []); tab 2 restores D1; tab 1 presses with that review. Then tab 1 reviews with D1 shown; tab 2 hides it; tab 1 presses. Each unchanged retry once more. | Restored: NOT_SENT ADVISORY_CHANGED, 0 wallet calls, `reason.advisory.active` = [D1], a detail that allows a restored warning; the retry with that advisory sends. Hidden after the review: it sends. The unchanged retry of each sends: no loop. The `id` differs between a hidden and a shown read. |
| 12g | A 12c legacy row in an open save, written after planning: (i) a first direct send with no review; (ii) a review read while another call holds the account lock (its backfill skipped), then a press with no review; (iii) a batch with no review. | Each: NOT_SENT ADVISORY_CHANGED with the legacy planId in `reason.advisory.active`, 0 wallet requests. (i) The press writes the save's lock onto the record. (ii) The press with that review sends. |
| 15 | Back-compat: a journal written by this code (discards with `discarded.lock`, `.cleared`, `.hidden`), read by a frozen copy of the `402e5faf` rules: `decodeJournalRecord`, `isDiscarded`, `unresolved` matching on `lockKey(plan)`, and the IndexedDB lock-index query. | Every record decodes; each discarded one reads as discarded; nothing is refused, and nothing is rewritten. |

## 6. The press-path cost

**Today, under the lock.** `sendPlan` reads `unresolved(lock)` in `inFlightTwin` (`actions/send.ts:887`) and again
in `nonceInFlight` for each plan (`actions/send.ts:970`, through `:1080`). A batch of k plans reads it 2k times
(`actions/batch.ts:137-139`, `:143`).

**What the recheck needs:** the planIds of uncleared discarded records, found as a review finds them. `unresolved`
keys on `attemptLock` (§2), so it returns every discard written with an owner lock. A legacy discard with damaged plan
lock fields is named only by its open save, so the press also reads `openSequences(lock)` once, under the lock, and
hands that one array to the twin rule, the nonce rule and the recheck (each read it on its own before, when it had a
candidate). In the common case (no open save has a discarded part the attempts missed) the recheck adds no `get`; a
legacy part adds one `get` and, the first time, one write. The build reads `unresolved(lock)` once per call and hands
the same array to all three, which removes reads. There is no way to skip `openSequences` without new storage beside
the journal or a new journal method: only the save names a legacy part. The read's cost grows with the account's
stored saves, closed ones included (the file journal reads every save file; the IndexedDB journal reads the lock's
rows), so the file journal reads its save files side by side, in name order. The recheck adds no RPC, no head read and no `lookupOf` decode. The one RPC that can come before it is
the funds resend's `resendWindow` (§3).

**The gate.** Before this is accepted, a timed press trace measures press to `onWalletRequest`, before and after the
change, on the same machine: the IndexedDB journal in a browser test, and the fileJournal, each with 0, 1 and 20
discarded records. The figures pass the benchmark checklist, as for issues 85 and 86.

## The journal format

The owner lock lives in the attempt record, as `discarded: { at, lock }`. It is a new optional key inside an existing
optional object. The schema stays `efs-sdk-attempt/1`, and no IndexedDB version change is needed.

**How a `402e5faf` reader handles it.** It accepts the record and ignores the key. It also never rewrites the record.
- **Decode.** `decodeJournalRecord` checks only `schema`, `planId`, `stage`, `plan` and `history`, and returns the
  object as stored (`actions/journal.ts:613-630`). The file journal decodes each file the same way
  (`node/journal.ts:116-131`).
- **Discarded test.** `isDiscarded` checks only that `discarded.at` is a number (`actions/journal.ts:593-594`), so the
  record still reads as discarded.
- **No old path rewrites a discarded record.**
  - Each of these skips it: the nonce rule (`actions/send.ts:973`), the twin rule (`:891`), `fundsResendable`
    (`:161`), reconcile (`actions/reconcile.ts:136-143`), `reconcileParts` (`actions/sequence.ts:993`), the receipt
    report (`actions/attempt-write.ts:135`), and a repeat discard (`actions/sequence.ts:1875`).
  - Where any of them would copy the record, it spreads the record, so the key survives (`actions/sequence.ts:594-596`).
- **IndexedDB row.** The row's shape is unchanged: `planId`, `lock`, `stage`, `json` (`web/journal.ts:40-45`), keyed
  by `planId`, with the `lock` index (`web/journal.ts:75-76`). For a discarded record, only the value written to `lock`
  changes: it becomes the owner lock. A `402e5faf` reader then finds the record under the owner lock instead of the
  plan's lock, and skips it as discarded either way.
- **Rows already discarded.** They keep the lock they were written with, which is the legacy case in §2.

**One contract change.** A custom `Journal` must key `unresolved` on `attemptLock(record)`, a new export, instead of
`lockKey(record.plan)`. A custom journal that does not finds exactly what it finds today, so the result is no worse
than now. The `Journal` doc (`actions/journal.ts:439`) and `docs/design/journal-storage.md` say so.

## The client's words

Quoted unchanged from issue 90.
- Scoped, keyed to `advisory.active.length > 0` (on PLANNED, `Review`, progress, or `reason.advisory`): "An earlier
  transaction from this account may still go through. If it does, this save could fail and still cost a fee."
- Conditional fallback, keyed to `advisory.risk === "UNREAD"`: "If you discarded an earlier transaction, it could
  still go through. Trying again could cost another fee."

Neither shows for NONE. Together they replace the client's tab-memory line and the line it shows on every recovered
retry (client-v2 issue 188). The hide's words are in §4.

## Limits

- No browser sidecar. There is no new storage beside the journal: `discarded.lock`, `.cleared` and `.hidden` live on
  the attempt record itself.
- No fixed limit: no cap on the number of attempts and no time cap.
- Only this journal is known.
- Local chains only, for the tests and the trace.
- A legacy discard with damaged plan lock fields whose save was closed before the owner lock was written (abandoned
  under an older SDK) names no owner, so it cannot be attributed and nothing is invented (§2).

## Codex's rulings (`7af7e11`), as built here

1. **Yes** to every EFS planner, writer review and actionable progress, reload included. The advisory stays outside
   the plan and its ids. A listing reads once per lock. The structural writer change is documented. A snapshot with no
   read never implies NONE.
2. **Yes** to handing back the reviewed object. The SDK compares normalized UNKNOWN ids under the same lock, never the
   digest, and uses what the person saw. The memo key includes the lock and the risk. UNREAD acknowledges no ids. A
   failed locked read is a journal error before the wallet.
3. **Yes** to ADVISORY_CHANGED, retry "after-review", with no wallet request and no attempt for that step. Paid parts
   are kept and the same save resumes. There is no batch fallback. The no-RPC claim is narrowed to `resendWindow`.
4. **Yes** to an optional, reversible hide for one kind (a) attempt, with no change to evidence. It is deferred if
   restoring does not fit; the advisory is not.
5. **No** new hard hold for a proven nonce. Clear on finalized evidence, and never revive the discarded save.

**The cross-scope plan id** (Codex's later ruling): `PLAN_ID_TAKEN`, NOT_SENT, retry "after-replan", with a raw
check and a guarded write (§2). It joins `ReasonCode` and api-0.1.
