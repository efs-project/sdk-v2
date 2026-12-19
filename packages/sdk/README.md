# @efs/sdk

The TypeScript SDK for EFS: portable ESM for browsers, Workers, Node servers and scripts.

**Status: EFS SDK 0.1 in development.** The package is `private` and has never been published. It pins
deployments, reads, checks and streams files, lists and edits folders and homes, tags, labels and names topics,
and journals each write before it can broadcast; the ledger admits a plan at most once (see "What a save
guarantees" in api-0.1). The API is documented in
[`docs/design/api-0.1.md`](../../docs/design/api-0.1.md) (its appendix lists every export) and
[`docs/design/tags-0.1.md`](../../docs/design/tags-0.1.md); what is missing is listed in
[`LIMITATIONS.md`](../../LIMITATIONS.md).

## Quick start

New here? [`examples/getting-started`](../../examples/getting-started/README.md) walks through pinning, reading, editing
and recovering, with the copy rule for every outcome. CI runs it against a local chain.

```ts
import { createEfs } from "@efs/sdk";
import { openFile, readBytes } from "@efs/sdk/files";

// The app fetches its deployment document (efs-deployment/1); the SDK does no I/O at creation.
const efs = createEfs({ rpcs: ["https://rpc.example"], deployment });

const pin = await efs.pin(); // VERIFIED, MISMATCH or UNKNOWN: the live contracts checked against the document
const opened = await openFile(efs, { kind: "file", subject }); // PRESENT, ABSENT_PROVEN, UNKNOWN, …
if (opened.status === "PRESENT") {
  const r = await readBytes(efs, opened.file); // bytes only when grade is VERIFIED
}
```

Read a file by path in one call, from the Realm's root folder (or `from` a folder or home you name):

```ts
import { readText } from "@efs/sdk/files";

const t = await readText(efs, "/docs/hello.txt"); // or readPath (bytes), readJson
if (t.status === "VERIFIED") show(t.text);
else explain(t.stage, t.status); // "path", "open", "bytes" or "decode", with that step's own status
```

Every result is plain data with a status. `readBytes` hands bytes back only after they verify against their
content-addressed id or the file's sha256. Not every read waits for that final check: `readRange` and the verified
streams (`fileChunks`, `streamFile`) hand back a file stored on the ledger chunk by chunk, each chunk once it
verifies, and a whole-file stream checks the file's sha256 at the end; `streamUnverified` and `unverifiedChunks`, an
explicit opt-in for playback, emit external bytes before they can be verified (api-0.1, "Streaming"). The SDK throws
only for misuse (a bad caller-supplied limit included), the caller's abort, a journal that cannot be read or written,
a damaged save record, a stream that cannot continue, word-fold data that could not load, or an internal invariant
(api-0.1, "Errors that do throw").

### Publisher https:// locations are off by default

A file stored outside the chain may list a publisher's `https://` location. That server is chosen by the file's
author and sees the reader's IP address, so the SDK does not fetch it unless the app allows it. A blocked read is
`POLICY_BLOCKED`. Its `blockedOrigins` names the origins, and its `reason` names the exact option that would
allow each one. IPFS, Arweave and Swarm locations go through the gateways the app names (`gateways.ipfs`, `arweave`,
`swarm`; none by default) and their schemes are allowed by default (`DEFAULT_ALLOW_SCHEMES`).

```ts
import { createEfs, DEFAULT_ALLOW_SCHEMES } from "@efs/sdk";

// Always (an app setting): allow https locations for this client.
const efs = createEfs({ rpcs, deployment, gateways: { allowSchemes: [...DEFAULT_ALLOW_SCHEMES, "https"] } });

// Once ("Load from files.example.org"): allow one exact origin for one call. No redirect may leave that origin.
await readBytes(efs, opened.file, { allowOrigins: ["https://files.example.org"] });
```

Edit a file you opened (one wallet approval in the common case; never a silent overwrite):

```ts
import { createWriter } from "@efs/sdk/actions";
import { planEditFile, revisionOf } from "@efs/sdk/files";
import { indexedDbJournal } from "@efs/sdk/web/journal";

const writer = await createWriter(efs, {
  authorizer: { kind: "eip1193", profile: "direct", provider: window.ethereum },
  journal: indexedDbJournal(),
});
// The Lens the file was opened under (the default, above): the base check reads HEAD there. To show the person's own
// version first, open AND edit under one efs.lens.mineFirst(writer.account, thatLens), never mineFirst alone.
const lens = efs.lens.default;
const edit = await planEditFile(efs, writer, {
  file: { kind: "file", subject: opened.file.file },
  base: revisionOf(opened.file), // the revision the person was editing
  content: new TextEncoder().encode("new text\n"),
  lens,
});
if (edit.status === "BASE_CHANGED") {
  // "This file changed since you opened it": show edit.head, then plan again from it
} else if (edit.status === "UNCHANGED") {
  // the same content as the version you opened: nothing to save
} else if (edit.status === "PLANNED") {
  const saved = await writer.runSequence(edit.parts); // COMPLETE, or PARTIAL / IN_FLIGHT to resume later
}
```

### Outcomes every app handles

- **A read never comes from before your last save.** Each client keeps a read floor (the highest block it has
  read; a save's block counts, and a reload or another tab gets it from the journal). An endpoint behind it is
  skipped; when every endpoint is behind, the read is UNKNOWN with reason `BEHIND` after a short wait: "This network
  hasn't caught up with your last save yet. Checking…", then Retry. Never show it as empty. Pass `atLeast` for a
  block this client can't know about (a worker, a link).
- **The same save is never sent twice.** Saving parts that are already on their way, or saved and not yet final,
  sends nothing: `NOT_SENT` (a save: `NOT_STARTED`) with reason `ALREADY_ATTEMPTED` and `reason.twin`, which names
  the earlier save. `twin.relation` says whether it is the same save (`"same-save"`: "Already being saved", show its
  progress) or another save that shares this part (`"shared-part"`: the same bytes elsewhere; this save continues once
  that part is in). A file's content parts wait only while the earlier part is on its way, not until it is final. A
  lost wallet answer is `IN_FLIGHT`, never "not sent": `reconcileSequence` settles it from the ledger.
- **A wallet short of funds is named.** An account that can't cover the gas limit is `AMBIGUOUS` (a save stops
  `IN_FLIGHT`) with reason `INSUFFICIENT_FUNDS` and, for a single send, `reason.funds.gasLimit`: "Your wallet needs
  enough to cover the gas limit of N; a save is charged only the gas it uses." Once the account is topped up, "Send
  again" (`resume`, or `send` of the same plan) sends the same plan again, so it can't land twice; if the wallet had
  queued the original and it landed, nothing more is sent. With under a minute left before the plan's deadline, it
  waits for reconcile instead. A wallet that just disables its confirm button gives a plain `USER_REJECTED`.
- **What people type is folded.** Tag words go through `foldWord` (the word fold `efs/fold/1`: NFKC_Casefold plus
  the white-space step, at the chain's Unicode 18.0.0): a word is trimmed, its spaces become underscores, and its
  letters fold to lower case ("Notes" saves as `notes`, "École" as `école`, "Straße" as `strasse`: say so). An
  all-ASCII word folds at once, and so does a word the chain admits as it is (`école`, a joined emoji, a flag); for
  any other (`École`), `await loadWordFold()` once before calling `foldWord` yourself (its data is a lazy chunk; the
  planners and reads load it themselves).
- **Words and names keep links working.** Of ASCII, a tag word holds only a–z, 0–9, `-`, `_` and `.` after the fold
  (letters of other scripts and emoji are judged by the word rules, not refused as ASCII), never ends with `.` and
  never starts with `-` (`checkWord` gives the chain's code: "c++" is code 3, "inc." 4, "-x" 9). A
  file or folder name can't use `# ? % / \ < > " | : * ;` (`checkName`: `reserved-character`): "A name can't use
  # ? % / \ < > " | : * ;". Control characters are `excluded-character`, and a name can't be `.` or `..`. Spaces
  anywhere, a final `.`, `& ( ) ! @ ~` and the like are fine.
- **UNKNOWN is never absence.** Only `ABSENT_PROVEN` means "not there under this Lens"; a failed or unvouched read is
  UNKNOWN with a reason and a `retry` class. An entry by an author outside the Lens is not shown, so a writer sharing
  a path link into a folder it doesn't own passes a `lens` naming itself to `link()`: without one, a visitor's Lens
  may leave the writer out and see ABSENT_PROVEN for a file that exists.

## Entry points

| Import | For |
| --- | --- |
| `@efs/sdk` | `createEfs`, pinning, names, links, ids, `principalDisplay` (and `efs.lens.displayOf`), the JSON codec, memory caches |
| `@efs/sdk/links` | the route and link grammar alone, with no runtime dependencies (for startup routers) |
| `@efs/sdk/files` | `openFile`, `readBytes`, `readRange`, `fileChunks`, `unverifiedChunks`, `readPath` / `readText` / `readJson` (a file by path in one call), `planEditFile`, `fileVersions` (everyone's versions of a file), `revisionHistory` (one file's revisions, newest first), `checkRetrieval`, `planAddLocation`, `planWithdrawLocation` and `otherLocations` (external locations); folders and homes (an address as a parent): `listFolder`, `walkFolder` / `listFolderAll` (every page), `lookupEntry`, `resolvePath`, `openObject`, `openPath`, `openHome`, `listRemoved`, `findReadme` / `planReadme` (a folder's README, by convention), and the planners `planCreateFile`, `planCreateFolder`, `planMoveEntries`, `planRemoveEntries`, `planRestoreEntries`, `planHideEntries`, `planUnhideEntries` |
| `@efs/sdk/actions` | `createWriter`: plan, review, send and reconcile writes, journaled; each plan admitted at most once |
| `@efs/sdk/tags` | topics, tags and homes: `planTag`, `planDeny`, `planUntag`, `planLabel`, `planSame`, `planBroader`, `topicItems`, `tagsOf`, `topicChildren`, `wordPage`, `labelOf`, `topicName`, `fileNames`, `topicSynonyms`, `topicBroader`, `lensTagsOf`, `tagAt` (one stance at a place and thing) |
| `@efs/sdk/records` | records of any Type (the DATA layer, not files or tags), every author: `planPublishRecords` (typed references, checked before signing, each Type's own rule asked by simulation), `readRecords` (Type, body, references and header by id; no author), `recordsReferencing` (records of a Type whose reference in one slot is one record), `recordsOfType` (every record of a Type, once) |
| `@efs/sdk/swarm` | `uploadToSwarm`, `swarmStamp`: bytes onto Swarm through the app's own Bee |
| `@efs/sdk/integrations/biomapper` | one person, one vote with Humanode's Biomapper: `isUniqueHuman`, the poll file, `openPoll`, `pollResult`, `planVote` / `sendVote`, and for writing a poll `pollScopeFor`, `checkPollContracts`, `localTestPoll` (an integration: the rest of the SDK never imports it) |
| `@efs/sdk/integrations/biomapper/testing` | rehearsals of Biomapper polls on a local chain: `localTestPollCode`, `planTestAllow` / `sendTestAllow` (development only; no other entry imports it) |
| `@efs/sdk/web` | `streamFile` / `streamUnverified` (ReadableStream) |
| `@efs/sdk/web/journal` | `indexedDbJournal`, the durable write journal for pages and workers |
| `@efs/sdk/web/cache` | `indexedDbByteStore`, an opt-in persistent cache of verified bytes |
| `@efs/sdk/node` | `fileJournal`, `serveMockBee` (Node only) |
| `@efs/sdk/testing` | RPC transcript replay for chain-free tests; `mockBee` (an in-memory Bee); `planLoneHide`, `planOtherEntry`, `planHeadNo` and `planHeadRelease` for fixture tests (development only) |
| `@efs/sdk/fixtures/*.json` | recorded results and RPC transcripts from a real fixture chain |

License: MIT.
