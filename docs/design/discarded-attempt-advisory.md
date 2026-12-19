# A discarded attempt that may still land: the advisory (issue 90)

**Status:** design for Codex's review, 2026-12-19. Nothing is built. The client side is client-v2 issue 188.
**Code read:** main `a44f6ac`. The send-path files there equal `402e5faf`; every `file:line` below is at that commit,
under `packages/sdk/src/`. Ledger lines are contracts-v2 at `bf6911c`, the commit `protocol-inputs/lock.json:5` vendors.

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
  id: Hex;                          // keccak256 of the sorted planIds whose collision is UNKNOWN: a UI memo key
  attempts: readonly DiscardedAttempt[]; // every discarded attempt of this lock in this journal, oldest discard first
}
export interface DiscardedAttempt {
  planId: Hex;
  discardedAt: number;              // discarded.at
  stage: "SUBMISSION_POSSIBLE" | "SUBMITTED"; // as recorded; the discard freezes it
  untrustedTxHash?: Hex;            // the recorded hash, when well formed; never read to decide anything
  sequenceId?: Hex;                 // the open save it is a part of, when this journal knows it
  proves: { nonce: bigint; deadline: bigint } | null; // from its own calldata (lookupOf, no part); null: nothing
  /** The future: can a new send still collide with it? */
  collision: { state: "UNKNOWN" } | { state: "CLEARED"; by: "ADMITTED" | "NONCE_TAKEN" | "DEADLINE_PASSED"; at: BlockRef };
  /** The past: what happened to it, from finalized ledger evidence only. */
  outcome: "UNKNOWN" | "COMMITTED" | "NOT_COMMITTED_PROVEN";
}
```

`collision` and `outcome` are separate fields: one says whether a new send can still collide, the other what happened
to the discarded attempt. Every field is a string, number, bigint or plain object, so `structuredClone` keeps it.

**Results that carry `advisory`.** The advisory is read last, after the chain reads, so it is the freshest part of the
answer. A journal read that fails gives `risk: "UNREAD"`; the plan is still PLANNED.
- `writer.planActions`: `PlanResult` PLANNED (`actions/types.ts:77`).
- `writer.planSequence`: `PlanSequenceResult` PLANNED (`actions/types.ts:72`).
- `writer.review`: `Review` (`actions/types.ts:80-98`). Today it reads no journal (`actions/writer.ts:172-189`).
- Every EFS ledger planner's PLANNED answer: files (`files/entries.ts:185`, `files/edit.ts:184`,
  `files/location.ts:389`, `:614`, `files/adopt.ts:110`), tags (`tags/plan.ts:193`, `tags/statements.ts:188`,
  `:291`, `:576`, `tags/texts.ts:210`, `tags/marks.ts:155`) and records (`records/publish.ts:152`). These planners
  take a structural writer, `{ principal, guard? }` (`files/entries.ts:1112`). It gains a required
  `discardAdvisory(): Promise<DiscardAdvisory>`, a new `EfsWriter` method.
- `SequenceProgress` of an open save (`actions/sequence.ts:178-240`), from `runSequence`, `resume`,
  `reconcileSequence`, `pendingSequences` and `openJournal` (`actions/sequence.ts:2081-2112`). The listing after a
  reload is where a save shows NOT_STARTED with no reason today (`actions/sequence.ts:907-918`).
- `Reason.advisory`, on the new ADVISORY_CHANGED (§3): on `SendResult` NOT_SENT from `send` and `run`, and on the
  batch's NOT_SENT (`actions/batch.ts:47`). The batch path is internal; it reaches a caller as
  `SequenceProgress.reason` with `mode: "batch"`.

Biomapper votes do not carry it: they touch no ledger and no journal (`integrations/biomapper/send.ts:3-4`).
`onProgress` snapshots do not either, because they are built without a journal read (`actions/sequence.ts:1161-1163`).

**The caller hands back the set it reviewed.** `SendOpts.reviewedAdvisory?: DiscardAdvisory` is the object the review
showed. `SequenceOpts` extends `SendOpts` (`actions/sequence.ts:71`), so `runSequence`, `resume` and the batch hand it to
every send, as they do `passHold` (`actions/send.ts:89`). Under the lock, let *current* be the planIds whose
`collision` is UNKNOWN now, and *reviewed* the same set from `reviewedAdvisory` (empty when it is absent). The send
goes only when current ⊆ reviewed. `reviewedAdvisory.lock` must equal `lockKey(plan)`, or the call throws MISUSE.
- The SDK compares members, not `id`. A digest cannot tell a shrink from a change.
- **A shrink needs no renewed review.** The person accepted every member, and a subset is less risk. Asking again for
  less risk is the repeated modal the issue rules out. {A, B} becoming {B, C} is not a subset, so it returns.
- **No loop.** An unchanged set passes. A return happens only for a member the caller has not reviewed, and it carries
  the current advisory. Each return therefore needs a new discard, and only a person can discard.
- A client that never asked sends no `reviewedAdvisory`. When the set is not empty, the send returns before the wallet
  is asked. Forgetting costs a round trip, never a silent fee.

## 2. The scope

The scope is the journal lock, `lockKey` (`actions/journal.ts:194-198`) over `journalScope`
(`actions/journal.ts:109-115`): chain and genesis, realm, ledger, account. The nonce rule uses the same scope
(`actions/send.ts:948-953`). Every EFS send in it takes that lock: a fresh plan (`actions/send.ts:1199`), a batch
(`actions/batch.ts:118`), and a save's parts, resent ones included (`actions/sequence.ts:1346`, `:1424`, `:1576`).
Only this journal is known. Another device's journal, or a `memoryJournal` in another tab, is not seen
(`actions/send.ts:954-955`).

**Finding the records:** `journal.unresolved(lock).filter(isDiscarded)`, together with the discarded parts of
`openSequences(lock)` whose attempt that filter missed (see the limit below).
- A discard requires stage SUBMISSION_POSSIBLE or SUBMITTED (`actions/sequence.ts:1876-1879`) and keeps the stage
  (`actions/sequence.ts:594-607`).
- Nothing moves the stage afterwards. Reconcile answers DISCARDED before it reads anything
  (`actions/reconcile.ts:136-143`). `reconcileParts` skips the part (`actions/sequence.ts:987-996`). The nonce rule
  skips the record (`actions/send.ts:973`).
- So the record is never settled (`actions/journal.ts:604-605`) and stays in `unresolved` for good.
- `pending` does not serve: by definition it is `unresolved` minus the discarded records (`actions/writer.ts:203-204`).

**Limit.** `unresolved(lock)` matches on the lock the stored plan names. The memory and file journals compute it at
read (`actions/journal.ts:558-561`, `node/journal.ts:334`). The IndexedDB journal takes the row's lock, written at put
(`web/journal.ts:197`, `:214-218`). A save's part can be discarded even when its plan's lock fields are damaged: the
lock check applies only to a standalone attempt (`actions/sequence.ts:1866-1867`). Such a part is found only through
its open save, and after `abandon` it is not found at all.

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

In `sendPlan`, after the twin check (`actions/send.ts:1232-1234`) and before `nonceHolds` (`actions/send.ts:1237`),
so no RPC is spent before it can return. In `sendPlansAsBatch`, after the twin loop (`actions/batch.ts:136-140`) and
before `actions/batch.ts:143`. The sequence paths reach the wallet only through these two (`actions/sequence.ts:1346`,
`:1424`, `:1576`). The recheck runs under the account lock, and so does a discard (`actions/sequence.ts:1848`). The set
therefore cannot change between the recheck and the write-ahead (`actions/send.ts:1343`, `actions/batch.ts:223`).

**The answer to a newly observed risk:** status `NOT_SENT`, with
`reason: { code: "ADVISORY_CHANGED", retry: "after-review", detail, advisory }`. No wallet request is made and the
plan is not journaled. A save answers its progress, NOT_STARTED or PARTIAL. The part never reached a write-ahead, so
`reconcileParts` clears its plan (`actions/sequence.ts:1004-1009`). The call never resubmits by itself, and the batch
size is unchanged (`smallerBatch` keeps it for a NOT_SENT without a wallet code, `actions/sequence.ts:1947-1952`).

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
- for a save, `resume(progress.sequenceId, …)`. The save already exists (`actions/sequence.ts:1725`), and
  `runSequence` again would start a second one.

**Beside the nonce hold.** The hold and the twin rule skip discarded records (`actions/send.ts:973`, `:891`). The
advisory reads exactly those records, so no record answers to both. The hold refuses a send until a fact changes. The
advisory never refuses a send whose risk set was reviewed.

## 4. What clears it, and what does not

None of these clears it:
- **A receipt alone, or the retained hash.** A damaged record's hash is never read (`actions/send.ts:1081-1089`).
- **The wallet's nonce advancing.** In B2w both transactions were mined on different account nonces and the same
  ledger nonce.
- **Elapsed time.**
- **One later send.** In B3 the later send is the one that reverted.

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

**(b) can be cleared by all three.** Today `writer.reconcile(planId)` answers DISCARDED without reading
(`actions/reconcile.ts:136-143`). The change: for a discarded record whose own lookup holds, reconcile reads at the
finalized block, records `discarded.cleared: { by, at }` on the record itself, and answers its outcome with reason
DISCARDED kept. The save stays abandon-only. Nothing runs this read by itself: a client calls it for attempts whose
`proves` is set, for example beside its `reconcileSequence` pass. The write goes through `actions/attempt-write.ts`
like every attempt change, under the account lock, as one new legal transition: a discarded record gains
`discarded.cleared` once, and never loses it or moves back.

**What a client shows.** One quiet inline line above every paying press while `risk` is UNKNOWN: Save from a planner
review, Send, Send again, Continue, and a batch. No modal and no lock; the press stays enabled. A renewed review comes
only when the set grows. The line lasts as long as the risk. For (b), evidence ends it. For (a), nothing on chain ever
will; open question 4 proposes a person's act for it. No fixed time limit: the only clock is a proven deadline, and
the ledger enforces that.

## 5. Tests, red first

Two tabs are two writers over one shared journal, which means one store and one lock. The same tests run on the
IndexedDB journal in `test/journal.browser.test.ts`. A damaged record is written to the journal directly, as
`test/damaged-attempt.test.ts` does. "Wallet calls" counts `eth_sendTransaction` and `wallet_sendCalls`. Chain tests
run on a local anvil fixture of their own, as `test/integration/damaged-holder.test.ts` does.

| # | Setup | Assertion |
|---|---|---|
| 1 | Tab 1 plans (advisory empty). Tab 2 discards D1. Tab 1 presses with the reviewed advisory: `send`, and separately `runSequence`. | `send`: NOT_SENT, `reason.code` ADVISORY_CHANGED, retry "after-review", `reason.advisory` planIds = [D1]. `runSequence`: state NOT_STARTED, same reason. 0 wallet calls, no SUBMISSION_POSSIBLE record for the plan. |
| 2a | {A} reviewed, then B is discarded, then the press. | ADVISORY_CHANGED, `advisory` planIds = [A, B], 0 wallet calls. |
| 2b | Press again with {A, B} (`resume` for a save). | SUBMITTED (COMPLETE for a save), 1 wallet call. |
| 2c | {A} reviewed, set unchanged; press twice. | Neither press returns ADVISORY_CHANGED; each makes its wallet calls. |
| 2d | {A, B} reviewed, A cleared (test 10), then the press. | It sends, with no return. {A} reviewed and the set now {B}: ADVISORY_CHANGED. |
| 3 | D1 discarded. A new, unrelated save on the same account. | Its planner's PLANNED answer has `risk` UNKNOWN and planIds [D1]. Pressed without `reviewedAdvisory`: ADVISORY_CHANGED, 0 wallet calls. |
| 4 | Discard D1 (standalone), then D2 (a part of save S). | `attempts` = [D1, D2] by `discardedAt`; `sequenceId` = S on D2 only; `id` changes when D2 is added; the same set read in another order has the same `id`. |
| 5 | D1 discarded on account 1. Account 2 on the same deployment; account 1 on another realm, or on a reseeded genesis. | `risk` NONE and `attempts` empty for each. Their sends go with no `reviewedAdvisory`. |
| 6 | Reload: a new writer, `openJournal` and a new fileJournal or IndexedDB instance over the same store, with a NOT_STARTED save and D1. | `pendingSequences()` progress has `advisory.risk` UNKNOWN and planIds [D1]; so does `openJournal(...).pendingSequences()`. |
| 7 | Another call holds the account lock (`withLock` pending). Press, with `waitForLock: false`. A discard waits for the lock while a send holds it. | BUSY, no compare, 0 wallet calls. The discard's write lands after that send's wallet call. The next press returns ADVISORY_CHANGED. |
| 8 | Batch: an atomic wallet stub and two or more parts. Discard between plan and press. | Progress reason ADVISORY_CHANGED, `mode` "batch", 0 `wallet_sendCalls`, `batchMax` unchanged. |
| 9 | Resume: a part refused for funds (fundsResendable). Another attempt is discarded. `resume` with the old review. | ADVISORY_CHANGED, 0 wallet calls, the part's record unchanged. |
| 10 | (b): a discarded part whose own calldata proves its lookup, on the chain. | UNKNOWN while the admission is at latest but not finalized. CLEARED ADMITTED once finalized. Variants: NONCE_TAKEN; DEADLINE_PASSED with a nonzero deadline; a zero deadline never clears by time. |
| 11 | (a): unrecoverable and discarded. Mine past any deadline, advance the account nonce, record a receipt for its hash, make one later send. | `collision` UNKNOWN after each step. |
| 12 | A part discarded with damaged lock fields, then `abandon`. | Found while the save is open; not found after abandon. This pins the limit. |
| 13 | Shapes. | `structuredClone(x)` deep-equals x for the advisory on PlanResult, Review, progress and reason. A `reviewedAdvisory` of another lock throws MISUSE before any read. `test/reason-codes.test.ts` names ADVISORY_CHANGED. |

## 6. The press-path cost

**Today, under the lock.** `sendPlan` reads `unresolved(lock)` in `inFlightTwin` (`actions/send.ts:887`) and again
in `nonceInFlight` for each plan (`actions/send.ts:970`, through `:1080`). A batch of k plans reads it 2k times
(`actions/batch.ts:137-139`, `:143`).

**What the recheck needs:** the planIds of uncleared discarded records, which are records those reads already return.
It needs no receipt, no head, no RPC and no `lookupOf` decode. The build reads `unresolved(lock)` once per call and
hands the same array to the twin rule, the nonce rule and the recheck. That removes reads. The one addition is
`openSequences(lock)` on every press, for the parts the limit in §2 covers: one local read.

**The gate.** Before this is accepted, a timed press trace measures press to `onWalletRequest`, before and after the
change, on the same machine: the IndexedDB journal in a browser test, and the fileJournal, each with 0, 1 and 20
discarded records. The figures pass the benchmark checklist, as for issues 85 and 86.

## The client's words

Quoted unchanged from issue 90.
- Scoped, keyed to `advisory.risk === "UNKNOWN"` (on PLANNED, `Review`, progress, or `reason.advisory`): "An earlier
  transaction from this account may still go through. If it does, this save could fail and still cost a fee."
- Conditional fallback, keyed to `advisory.risk === "UNREAD"`: "If you discarded an earlier transaction, it could
  still go through. Trying again could cost another fee."

Neither shows for NONE. Together they replace the client's tab-memory line and the line it shows on every recovered
retry (client-v2 issue 188).

## Limits

- No browser sidecar. No new storage beside the journal; the one new field, `discarded.cleared`, lives on the record.
- No fixed limit: no cap on the number of attempts and no time cap.
- Only this journal is known.
- Local chains only, for the tests and the trace.
- After `abandon`, a discarded part with damaged lock fields is not found (§2).

## Open questions for Codex

1. **Where the advisory rides.** Recommend every EFS planner's PLANNED answer, through the widened writer parameter,
   because the planner's review is the screen a person presses from. The alternative is `writer.review` and the send's
   backstop only.
2. **The hand-back.** Recommend the whole `DiscardAdvisory` as `reviewedAdvisory`, with the subset rule and no renewed
   review on a shrink. The alternatives are a bare planId list (the same rule, easier to get wrong) or a digest (it
   cannot tell a shrink from a change).
3. **The code.** Recommend a new ADVISORY_CHANGED, retry "after-review", for the reasons in §3. The alternative is
   reusing NONCE_IN_FLIGHT, which would tell a caller to wait for a holder that holds nothing.
4. **Ending (a).** Recommend one deliberate person's act, `writer.dismissDiscarded(planId)`. It records
   `discarded.dismissed: { at }` behind words in the style of `DISCARD_WORDS` (`actions/journal.ts:589`) and drops the
   attempt from the set. Without it, one corrupt record keeps a fee line above every save of that account for good.
5. **(b) and the nonce rule.** A discarded record that proves its nonce is a known, exact collision. Recommend that
   the nonce rule hold that nonce until it is cleared, as it does for a recovered record today (`actions/send.ts:979-985`;
   NONCE_IN_FLIGHT damaged, retry "after-reconcile", `actions/send.ts:1142`). This narrows "a discarded attempt holds
   nothing" (`actions/journal.ts:90-91`) to kind (a).
