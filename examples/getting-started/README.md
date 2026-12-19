# EFS SDK v0.1: getting started

Steps 1 to 5 are in [`index.mjs`](index.mjs), which runs in CI against a local fixture chain, so this page cannot
drift from the SDK. Steps 6 and 7 point to the [folders](../folders/README.md) and [tags](../tags/README.md)
walkthroughs, which CI runs the same way. To run them yourself, you need Foundry's `anvil` on PATH, then, from the
repository root:

```bash
pnpm install --frozen-lockfile && pnpm build
node tools/pack.mjs --only sdk,fixture && node tools/consumers.mjs --only fixture
```

Every result is data, never a guess. Show it with the rules in [`copy.mjs`](copy.mjs): **state first, then
`reason.code`, then `reason.retry`**, and never parse `reason.detail`. Say "nothing was sent" only where the SDK
proved it.

## 1. Pin the deployment

```js
const efs = createEfs({ rpcs: [rpcUrl], deployment }); // the efs-deployment document you ship
const pin = await efs.pin(); // VERIFIED | MISMATCH | UNKNOWN
```
Show chain data as EFS data only after VERIFIED. UNKNOWN means "can't check right now", never "not EFS". Every read
pins for itself through `efs.at()`, the same check with a fresh basis per read, never older than a block this client
has already read (the read floor) nor than `atLeast`; call it yourself only to pass `atLeast` or a policy.

## 2. Open and read a file

```js
const opened = await openFile(efs, { kind: "file", subject }); // PRESENT | ABSENT_PROVEN | MASKED | CONFLICT | UNKNOWN | INVALID
const read = await readBytes(efs, opened.file); // grade VERIFIED: bytes checked against their sha256
```
UNKNOWN is never "doesn't exist". Only ABSENT_PROVEN is.

## 3. Edit: plan, review, send

```js
const writer = await createWriter(efs, {
  authorizer: { kind: "eip1193", profile: "direct", provider: wallet, account }, // pass the account you show
  journal: indexedDbJournal(), // browser; fileJournal(dir) in Node
});
const edit = await planEditFile(efs, writer, { file, base: revisionOf(opened.file), content }); // the revision you opened
// PLANNED | BASE_CHANGED (reopen) | UNCHANGED (nothing to save) | TOO_LARGE | LOCATION_UNVERIFIED | UNKNOWN.
// Planning never calls the wallet.
edit.review; // prompts, size, gas per part, guard, visibleInLens (warn before Send when false)
const saved = await writer.runSequence(edit.parts, { onProgress }); // onProgress: advisory hints only
```

## 4. Recover

Saves outlive the page. The journal records each one before anything is sent.
- **On every start**, without a wallet: `openJournal(efs, { journal }).pendingSequences()`, then
  `reconcileSequence(id)` for each save. That settles saves that are in flight or confirming, and sends nothing.
- **Continue, Send again, Try again** call `writer.resume(id)`, and only when the person clicks. The SDK never sends
  again on its own.

## 5. What to say

| Outcome | Say | Offer |
|---|---|---|
| COMPLETE, `final: false` | Saved · confirming | — |
| COMPLETE, `final: true` | Saved | — |
| IN_FLIGHT | Sent, checking. (REORGED: undone by the network, checking. WALLET_DISCONNECTED: the wallet lost its connection, checking.) | nothing: it settles by itself |
| NOT_STARTED + USER_REJECTED | Not saved: you declined. Nothing was sent. | Try again |
| PARTIAL (k of N) + retry `transient` / `after-reconcile` | Partially saved (k of N) | Continue |
| STALE + `revert.error === "E_CAS"` | This file changed since you opened it | Review changes (plan again; abandon the old save) |
| WALLET_MISMATCH | Switch your wallet back to `reason.wallet.expected` | Continue |
| EXPIRED / REORGED_DROPPED | It didn't go through / it was undone by the network | Send again |
| A throw, `sequenceMayHaveSent === false` | Not saved. Nothing was sent. | Try again |
| A throw, otherwise | We couldn't confirm this save yet; checking | `reconcileSequence(e.sequenceId)` later |

"Nothing was sent" goes only with NOT_STARTED, for a code the SDK returns when nothing was broadcast (the list is
in `copy.mjs`). It also goes with a throw whose `sequenceMayHaveSent` is false. Everything else may have gone out,
and the ledger decides.

## 6. Folders

```js
const made = await planCreateFolder(efs, writer, { folder: parent, name: "notes", lens }); // parent: always yours to name
const page = await listFolder(efs, made.review.created, { lens }); // page.coverage.state: COMPLETE, PARTIAL or UNKNOWN; `next` means more
// PARTIAL with `next`: keep reading (pass it as `cursor`). PARTIAL with no `next`: the listing ended (a page reached
// from a cursor is never COMPLETE). listFolderAll reads every page for you.
const object = await openObject(efs, idFromALink, { lens }); // FOLDER | FILE | RECORD | ABSENT_PROVEN (or UNKNOWN, INVALID): route by the id
```
Create, rename and move (`planMoveEntries`), remove (`planRemoveEntries`: it releases, so the next author's entry at
that name shows; `hide: true` masks it) and restore (`planRestoreEntries`). Every plan is reviewed and sent with
`runSequence`, like an edit. A walkthrough CI runs on a live chain is in [`examples/folders`](../folders/README.md).

## 7. Homes, tags and names

```js
const home = await openHome(efs, address, { reader }); // your address as a parent; home.lens: reader, then its owner
await planTag(efs, writer, { topic: ["notes"], targets: [file] }); // words as the chain admits them: fold first
const page = await topicItems(efs, ["notes"], { lens }); // finished only when the chain says so
const name = await topicName(efs, ["notes"], { lens, langs: ["en"] }); // a label, else the word itself
```
A walkthrough CI runs on a live chain, with what trips people up, is in [`examples/tags`](../tags/README.md).

More: [`docs/design/api-0.1.md`](../../docs/design/api-0.1.md), the full API and every reason code.
