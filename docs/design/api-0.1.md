# EFS SDK 0.1 — API

**Status:** current. This is the reference for the 0.1 API as built on `main`. The export index at the end is
generated from the code, and CI checks both ways: every export is in the index, and every API this document names
exists (`test/docs-api.test.ts`). Folders shipped as described in §7 "Folders (0.1)". The API is not frozen and can
still change before a release. §11 and the files-reader sketch in the last appendix are history.
**First written:** 2026-11-24, as the API draft the client dev reviewed (revision 2).
**Inputs:**
- The client dev's asks of 2026-11-24.
- The accepted SDK plan (results, wallet lifecycle, resume tokens).
- The contracts surface (working tree at 2026-11-24).
- Lessons from the earlier SDK. The main one: ship fewer calls, each one fully built. Nothing in the API throws "not implemented".

**Rules every type below follows**
- **Plain data only.** Results survive `structuredClone`, so a result can cross a worker boundary or go into IndexedDB unchanged. Nothing carries meaning through a class instance, a function or a symbol. `bigint` and `Uint8Array` are allowed.
- **Ids** are lowercase `0x` hex strings. The brands below exist only at compile time.
- **Discriminants:** every result has a `kind` string, and most have a `status`.
- **Uncertainty is data, not an exception.** `UNKNOWN`, `PARTIAL`, `MASKED`, `CONFLICT` and unavailable bytes are values in the result. A call throws only for misuse, for cancellation (an `AbortError`) or when a resource bound is exceeded.
- **Every call** accepts `{ signal?: AbortSignal }`.
- **No UI or Signals dependency.** No hidden caches: the stores are passed in by the caller.
- **Adding later is non-breaking.** Optional fields, new union members (string unions are open) and new namespaces can be added without breaking callers. Tags, properties, lists and homes will arrive that way, once the contracts model them. Until then they do not exist; there are no stubs that throw.

---

## 1. Entry points and subpaths

| Import | Contains | Guest-safe? |
|---|---|---|
| `@efs/sdk` | `createEfs`, the result and evidence types, names and paths, `validateDeploymentManifest` | yes |
| `@efs/sdk/links` | the route and link grammar alone (`link`, `parseLink`, `formatRealm`, `splitRealm`): no runtime dependencies, for startup routers | yes |
| `@efs/sdk/files` | the Files reader (`resolve`, `list`, `lookup`, `open`, `read`, `stream`, `history`, `folderNames`, …) | yes |
| `@efs/sdk/actions` | `createWriter`, plans, `review`, `send`, `reconcile`, `memoryJournal` | no |
| `@efs/sdk/tags` | topics, tags and homes: ids and the chain's word grammar, `planTag` / `planDeny` / `planUntag`, `planLabel` / `planSame` / `planBroader`, `topicItems` (the Lens decides: its authors, then everyone with the token; Raw; each row's kind, a `kinds` filter), `topicItemsMerged` (a topic with its Lens's synonyms), `tagsOf`, `topicChildren`, `wordPage`, `topicPath`, `labelOf` / `topicName`, `fileNames`, `topicSynonyms`, `topicBroader`, `lensTagsOf`, `tagAt`, the counts (docs/design/tags-0.1.md) | reads yes, planners no |
| `@efs/sdk/records` | layer 1, the DATA layer, records of any Type: `planPublishRecords` (typed references, checked at one block and by each Type's own rule before anything is signed), `readRecords` (records by id: Type, body, references, header; absent proven apart from unknown; no author) (§7, Records of any Type), `recordsReferencing` (records of a Type whose typed reference in one slot is one record, every author) and `recordsOfType` (every record of a Type, once); see "Record lists" below | reads yes, planner no |
| `@efs/sdk/swarm` | `uploadToSwarm`, `swarmStamp`: putting bytes on Swarm through the app's own Bee (never called by the SDK itself) | no |
| `@efs/sdk/integrations/biomapper` | one person, one vote with Humanode's Biomapper: `currentGeneration`, `isUniqueHuman`, the poll file (`parsePoll`, `checkPollFile`, `encodePoll`, `pollIdOf`; `efs-poll/2`, a poll deciding a setting: `pollWords`, `pollCommit`, `valueWords`, `effectMatches`, `newPollRound`), `openPoll`, `pollResult`, `planVote` / `planRetract` / `sendVote`, the gate's label, decided in `openPoll` (`KNOWN_GATES`, `KNOWN_COUNTERS`), and for writing a poll `pollScopeFor`, `checkPollContracts`, `localTestPoll`. An integration beside the SDK: no other entry point imports it | reads yes, votes no |
| `@efs/sdk/integrations/biomapper/testing` | rehearsals of Biomapper polls on a local chain: `localTestPollCode` (the TestGate's and GatedPoll's runtime code), `planTestAllow` / `sendTestAllow` (TestGate.allow, refused unless the gate's code is the TestGate's). Neither `@efs/sdk` nor the biomapper entry imports it | dev only |
| `@efs/sdk/web` | browser helpers (no journal) | yes |
| `@efs/sdk/web/journal` | `indexedDbJournal`, submission lock (Web Locks) | no |
| `@efs/sdk/node` | `fileJournal`, file-system stores, `serveMockBee` (the mock Bee over HTTP, for tests) (Node condition only) | no |
| `@efs/sdk/testing` | `guestProbe`, RPC transcript replay, `mockBee` (an in-memory Bee with failure modes), `planLoneHide` (a lone hide, for Unhide tests), `planOtherEntry` (a junk row, for blocking tests), `planHeadNo` / `planHeadRelease` (a "not this" or a take-back on a file's HEAD, for fileVersions tests) | dev only |
| `@efs/sdk/fixtures/*.json` | recorded result fixtures (§9) | dev only |
| `@efs/sdk/protocol-inputs.json` | the contracts commit (later, the release digest) this build targets | — |

### Record lists (`@efs/sdk/records`, 0.1)

The data layer, below files and tags: the index's generic, all-authors lists of records, for any Type, kept from
genesis for Types registered at any later time (contracts `RealmIndex._foldRecord`, read with
`IndexReads.postingHeadOf` and `postingSliceOf`).

```ts
recordsReferencing(efs, { type, slot, target }, { limit?, order?, cursor? }): Promise<RecordListPage>
recordsOfType(efs, type, { limit?, order?, cursor? }): Promise<RecordListPage>
```

- `recordsReferencing`: the records of `type` whose typed reference in `slot` (0 is the first; a reference is a body's
  leading word) is the record `target`, by every author: family `reference-position`. "Every review of Type R whose
  slot 0 is the Topic `/games/doom`." `topicChildren` is this list for `topic/1`, slot 0, read through the chain's
  `TopicLookupReader`; the two are tested to agree row for row.
- `recordsOfType`: every record of `type`, once, at its first admission: family `unique-by-type`. (Not `by-type`, which
  holds every publication, so a record published twice shows twice.)
- A row is `{ record, admission, occurrences }`: the record id, its first admission (the list entry; lists are in
  admission order) and its publications not withdrawn (0: all withdrawn; the record stays listed).
- Pages: `limit` rows (1 to 65,535, the index's uint16; default 50), newest first by default or `order: "oldest"`.
  The listing is fixed at its first page: later records are not mixed in, `changed` says the list grew. `next` is a
  plain-data cursor, checked (another listing, another order or an edit is MISUSE).
- Coverage, from the index at the first page: `complete` (the list holds every record admitted by then) or `partial`
  (the index said it was behind: the rows are real, others may be missing). An empty list is ABSENT_PROVEN only when
  complete; an index that keeps no such list, or an empty list it can't vouch for, is UNKNOWN, never "none".
- Every entry is checked before it is a row (the slice's length, order and coverage against the head; a PUBLISH
  admission; the record's Type and first admission; for a reference list, its reference word). A failed check is the
  endpoint's fault: the read fails over.

What these lists are not (contracts review 2026-12-10, section 7):

- The caller must know the Type. Nothing lists records of every Type at a record; a tag at a place does that.
- A reference points at a record: a Topic is one, a file's subject is not, nor an address.
- The list holds records, and a record is shared: two authors who publish the same bytes of the same Type publish one
  record, listed once. Who stands behind it is a second read these readers do not do.
- On chain: a contract can read the same lists today (`IIndexReads.postingSliceOf` at the index, then
  `ILedgerReads.admission` for each entry's record); there is no library helper for it yet.

## 2. Creating a client and pinning the deployment

```ts
import { createEfs } from "@efs/sdk";

export function createEfs(config: EfsConfig): Efs;

export interface EfsConfig {
  /** Ordered. A logical read is pinned to ONE endpoint and ONE basis; on failure it restarts on the next
   *  endpoint at a fresh basis and records the attempt. Results are never stitched across endpoints.
   *  Trust model: every reply is checked for its shape, its consistency with the rest of the read and the ledger's
   *  rules, and a reply that fails a check fails over to the next endpoint. A well-formed lie (an answer that passes
   *  every check, such as a false "this id is a created file" with a matching "no HEAD") is out of scope without
   *  proofs or a quorum across endpoints, which 0.1 does not do: the first endpoint that answers consistently wins. */
  rpcs: readonly RpcEndpoint[];
  /** efs-deployment.json, the object (fetched by the app; the SDK does no network I/O at import time). */
  deployment: DeploymentManifest;
  /** release.json, the expected code hashes and Type ids used for the cold pin. */
  release: ReleaseManifest;
  gateways?: GatewayConfig;
  cache?: { bytes?: ByteStore; results?: ResultStore };
  /** Called once per RPC request (or HTTP batch envelope) and once per gateway fetch. For metering. */
  onRequest?: (event: RequestEvent) => void;
  /** Injected for tests or proxies. Defaults to globalThis.fetch, looked up at call time, never at import. */
  fetch?: FetchLike;
  limits?: Partial<ReadLimits>;
}

export type RpcEndpoint =
  | string                                         // http(s) JSON-RPC URL; labelled by its origin
  | { url: string; label?: string; maxBatch?: number }   // calls per JSON-RPC batch (default 40); larger reads split
  | { provider: Eip1193Like; label?: string };     // a wallet, or the user's own node via an extension
// A read larger than maxBatch is sent as consecutive batches, each call pinned to the read's block hash, within the
// read's one timeout (a batch gets what the earlier ones left). After a batch the endpoint didn't answer (transport,
// or a 429) the rest aren't sent: the read fails over.
// Every endpoint is checked against deployment.chainId before it serves a read. A mismatched endpoint becomes a
// FAILED attempt (reason CHAIN_MISMATCH), never data. An Efs instance is immutable: build a new one when the RPC
// list changes. The byte and result stores can be shared safely across instances, because every key includes the
// deployment and the basis.

export interface Eip1193Like {
  request(args: { method: string; params?: readonly unknown[] | object }): Promise<unknown>;
  on?(event: "accountsChanged" | "chainChanged" | "disconnect", listener: (...a: unknown[]) => void): unknown;
  removeListener?(event: string, listener: (...a: unknown[]) => void): unknown;
}

export interface GatewayConfig {
  // Ordered gateway origins, tried in order (the first whose bytes match the descriptor's length and sha256 wins).
  // None by default: the SDK names no third party (which one sees a reader's IP and content ids is the app's visible
  // choice), so ipfs://, ar:// and bzz:// are POLICY_BLOCKED (rule "no-gateway") until the app names its gateways.
  // Checked and normalized at createEfs (efs.gateways is a frozen copy; checkGatewayUrl checks one entry the same way).
  ipfs?: readonly string[];
  arweave?: readonly string[];
  swarm?: readonly string[];    // Bee origins: GET <bee>/bzz/<ref>/<path>, no redirects
  /** Which location schemes may be fetched at all (default DEFAULT_ALLOW_SCHEMES: ipfs, ar, bzz, data, web3). */
  allowSchemes?: readonly string[];
  allowInsecureHttp?: boolean;  // plain http locations (a named gateway on a private host never needs it)
  allowPrivateHosts?: boolean;  // locations naming private hosts (a named gateway never needs it)
  maxBytes?: bigint;            // per file (default 50 MiB)
  timeoutMs?: number;           // per RPC attempt (default 10 000); eth_estimateGas waits at least 30 s
}

export interface Efs {
  readonly deployment: DeploymentInfo;           // validated from the manifest at creation; not yet pinned
  readonly limits: ProtocolLimits;               // so the UI can warn "this takes N prompts" before planning
  readonly capabilities: Capabilities;           // plain data from the document: tags (the three topic readers
                                                 // named), homes (always); properties, lists, web3Gateway false for now
  /** The cold pin: chain id, block, describe(), proxy implementation slot and the code hashes of every contract the
   *  SDK reads through (the ledger implementation, LedgerReads, LedgerViews, the Lens and Files page readers, and,
   *  when the document names them, the index, its reads contract and the three topic readers), compared with
   *  the deployment document. One deployless eth_call returns the hashes after a zero word (EIP-3541 refuses code
   *  that starts with 0xEF). Reuses its first VERIFIED result (the result, basis and live fields are frozen).
   *  Logical reads use at() instead: their snapshots do not share mutable fields with the pin cache. */
  pin(o?: CallOpts): Promise<PinResult>;
  /** A fresh basis for one logical read. Defaults to "latest". */
  at(policy?: BasisPolicy, o?: CallOpts): Promise<PinResult>;
  readonly gateways: GatewayConfig;
  readonly lens: LensTools;
}

export interface ProtocolLimits {
  maxInlineBytes: number;            // largest inline file body (maxBody minus the header)
  maxActionsPerPublication: number;  // 64
  maxBodyBytesPerPublication: number;// 16 384 on the fixture
  spanChunkBytes: number;            // 8 160 (efs/chunking/1)
  maxLensPrincipals: number;         // 64
  maxReadSetPrincipals: number;      // 64: the read-set guard's principals
  maxReadSetPositions: number;       // 128: its positions
  maxReadCount: number;              // 256: principals × positions
  maxReadIds: number;                // 64: ids one reader call takes (over it, the call is refused whole); < 64 refused
}
export interface Capabilities { tags: boolean; properties: boolean; lists: boolean; homes: boolean; web3Gateway: boolean }

export interface LensTools {
  readonly default: Lens;                                     // from the manifest (defaultLensPrincipals)
  from(input: readonly (PrincipalId | Address | Everyone)[]): Lens; // addresses become EOA principals; dedupe; ≤ 64 authors; [] is no one
  mineFirst(me: Address | PrincipalId, base?: LensInput): Lens; // [me, ...base without me]; base: the default Lens
  principalOf(account: Address): PrincipalId;                 // EOA/7702 rule (keyPrincipal); contract principals need code (async variant below)
  principalOfAccount(account: Address, o?: CallOpts): Promise<PrincipalId>;
  // What a person should see for a principal (pure, no reads): a key principal is { kind: "address", address }
  // (EIP-55: "0xf39F…2266", never the padded "0x0000…2266"); a contract principal is { kind: "contract", address }
  // only for an address in `contracts` (recomputed in this Realm: a hash is never read back or guessed); anything
  // else { kind: "principal", id }. A match holds forever, so it can be cached. principalDisplay(p, realmOrigin, ...)
  // in @efs/sdk is the same without a client.
  displayOf(principal: PrincipalId, o?: { contracts?: readonly Address[] }): PrincipalDisplay;
  // The addresses of many authors, a row for each id in order (AddressesResult): PRESENT { address, account: "key" |
  // "contract" }, ABSENT_PROVEN (never published here) or UNKNOWN (couldn't be read; the other rows stand). A key's is in
  // its id and is never asked for. A contract that has published is looked up: publicationAt(id, 0), then that
  // publication's evidence, two rounds for the whole list at one block, as many requests as the endpoint takes. Its
  // address counts only when the id is made of it in this Realm, and then stays on the device (`cache.bytes`, under the
  // chain, the ledger and the Realm; checked again when read), so the next time nothing is asked. Reading a file or its
  // versions leaves its contract authors there too. Pass the addresses to displayOf as `contracts`.
  addressesOf(ids: readonly PrincipalId[], o?: Pick<CallOpts, "signal">): Promise<AddressesResult>;
}
export function checksumAddress(address: Hex): Address;      // EIP-55
export function keyPrincipal(account: Address): PrincipalId; // the address padded to 32 bytes; MISUSE for a non-address
export function addressOf(principal: PrincipalId): Address | null; // a key principal's address (lowercase); null otherwise

export type BasisPolicy = "latest" | "safe" | "finalized";

export interface Basis {
  chainId: number;
  blockNumber: bigint;
  blockHash: Hex;
  timestamp?: bigint;       // the block's time (unix seconds); absent in results recorded before 0.1 carried it
  executionSet: Hex;        // from describe()
  admissions?: bigint;      // from describe() at this basis, once pinned
  /** The endpoint's LABEL, or its origin only when no label was given. A raw URL never appears in a result,
   *  cache, journal or export: URLs often carry API keys. */
  endpoint: string;
  /** With `atLeast.blockHash`: the asked-for block is no longer canonical as this basis sees it (reconcile it). */
  reorgedSince?: { blockNumber: bigint; blockHash: Hex };
}

export interface LiveDeployment {
  executionSet: Hex;
  revision: number;
  layoutId: Hex;
  capabilities: number;
  frozen: boolean;
  admissions: bigint;
}
export type PinResult =
  | { kind: "efs.pin"; status: "VERIFIED"; basis: Basis; live: LiveDeployment; evidence: Evidence }
  | { kind: "efs.pin"; status: "MISMATCH"; basis: Basis; mismatches: readonly PinMismatch[]; evidence: Evidence }
  | { kind: "efs.pin"; status: "UNKNOWN"; reason: Reason; evidence: Evidence };
// MISMATCH also when the document's LedgerReads has no code at basis.blockNumber (a wrong network, or a document for a
// deployment not made yet): every `code: …` row then reads actual "absent", and basis.executionSet is the zero word
// (nothing was described). Never UNKNOWN: the network answered. Suggested copy: "There's no EFS deployment at this
// address on <network> (as of block N)", with Check again.

export interface DeploymentInfo {
  chainId: number;
  capabilities: number | null; // activation.capabilities only; null when the outer field is absent
  genesisBlockHash?: Hex;   // the document's genesis.blockHash (lowercase), when named: the journal scope (lockKey)
  realmId: Hex;
  ledger: Address;
  readers: { ledgerReads: Address; ledgerViews: Address; lens: Address; filesPage: Address };
  root: FolderRef;
  defaultLens: Lens;
  typeIds: Readonly<Record<string, Hex>>;     // "files-root/1" → id; always read, never hardcoded
  contractsCommit: string;
}
```

### What the deployment pin verifies

`createEfs` copies the validated deployment and freezes its own copy, including `efs.limits`. The supplied
document remains yours. Use a new client to change deployments. Each cold pin checks the current activation
against the existing `LedgerReads.describe` reply at that basis, alongside the implementation slot and code probes.
It checks Realm origin (including genesis chain and salt), current chain identity, revision and execution set,
profiles, component addresses and hashes, activation roles, reader identity, index generation and manifest hash,
and all described limits. Redundant fields count independently: a correct `activation.set` does not excuse
a contradictory top-level limit, or vice versa. A disagreement is a MISMATCH on that endpoint. The planner's
separate execution-set check and the send guards still apply.

The current activation can differ from `genesisActivation`. The pin does not require admission and registry
counters, phase or frozen state to match a deployment-time snapshot. The activation's controller owner is not
a fresh read of the controller's owner. A VERIFIED pin is not proof of every document field: in particular,
`LedgerReads.describe` does not return the root or Type ids, or authenticate the supplied family and work-model data
against the index manifest hash.

For list reads the SDK accepts a family only when its kind and generated release ID each occur once,
on the same row, with the expected universe. Supported mappings (kind / universe) are `backlink` (5 / 4),
`scope` (10 / 3), `reference-position` (11 / 1), `unique-by-type` (13 / 1), `digest` (15 / 5) and
`head-authors` (22 / 3). A missing, custom or conflicting mapping makes that family unavailable
(`null`), without invalidating unrelated features. The SDK never fills in a missing row. In particular,
`recordsOfType` and `recordsReferencing` then answer UNKNOWN, not ABSENT_PROVEN.

The scope row's store must also match `index.stores.bitmap`. Reads of removed entries and topic links
(SAME and BROADER) check the live index and its bitmap store at the read's basis before reading scopes.

### The read floor (0.1)

A read is never served from a block older than one this client has already read (design: docs/design/read-floor.md,
accepted 2026-11-26). After a save commits, a re-read through an endpoint that is behind would otherwise show the
state from before the save, and the new tag would quietly not be there.
- **The floor:**
  - Each `Efs` instance keeps one floor per policy, raised by every VERIFIED pin to the block it served.
  - `latest` must be at or above every floor; `safe` at or above the safe and finalized floors; `finalized` at or
    above its own. A finalized read after a latest one is not held back: it asked for an older block.
  - Only a pin raises a floor. Calls pinned to a block hash (pages, bodies) never do.
  - The files-chain check runs in `efs.at` (`pinDeployment`); a separate Biomapper `CountReader` has its own
    latest floor (see below). Neither costs a request on the happy path.
- **Behind:** an endpoint whose head is below the floor fails over; that costs one `eth_getBlockByNumber` and none of
  the pin's other calls. When every endpoint is behind, the pin polls within `reads.behindWaitMs` (default 4000;
  polls at 0.5, 1, 2 and 3.5 s), then answers UNKNOWN with reason `BEHIND` (`retry: "transient"`). `reason.floor`
  is the block it must reach; `reason.served` is each endpoint's head. Never a quiet older read. Suggested copy:
  "This network hasn't caught up with your last save yet. Checking…", with Retry once it is UNKNOWN.
- **Reorgs:**
  - A block at the floor's height with another hash is served and becomes the floor.
  - A head above the floor is served without checking the floor's hash. Newer canonical state is right even if the
    floor's block was reorged out.
  - A chain shorter than the floor (every endpoint below its height) can't be told apart from lag. It happens in a
    shallow reorg after a missed slot (it clears at the next block), and on a dev chain that was reset or rewound.
    It stays BEHIND: there is no time-based reset, because a stuck node would then serve old reads again.
    `efs.resetReadFloor()` is the escape: for a local chain only, behind a "The test chain was reset? Start over"
    action. A new client starts with no floor.
- **Hearing that it caught up:** `efs.onCaughtUp(listener, { policy? })` calls `listener` once, `{ policy, at }`, when
  this client is caught up with its floor under that policy (default "latest"). A pin that ends UNKNOWN BEHIND opens
  an episode, and the next read, reconcile or save step that serves under the same policy closes it. With none open, it
  fires on the next microtask, so a view that subscribes after the read already caught up still hears. One-shot;
  returns an unsubscribe; per policy (a `latest` catch-up never closes a `finalized` episode); `resetReadFloor` calls
  every waiting listener (`at: null`). Nothing is read for it and nothing polls: it fires only from reads that happen
  anyway. `at` is informational: re-read, never compare it. A view showing BEHIND subscribes and re-reads once.
- **A save's block:**
  - `SequencePart.committedAt` is the reconcile basis at which the part was first seen committed (at or after its
    inclusion), cleared when a reorg undoes it.
  - `SequenceProgress.visibleAt` (COMPLETE) is the highest of them: a read at or after it sees the whole save.
  - On this client the floor already holds it, because reconcile's pin raised the floor.
  - The record also stores the chain's genesis block hash (`genesisHash`). It is read once per client, at the first
    commit: one request.
- **The journal raises the floor by itself:** when `pendingSequences`, `reconcileSequence` or `resume` reads a save
  back (a reload, another tab), its highest `committedAt` becomes a floor on that client.
  - **Same chain only:** the record's chain id and ledger must match, and its genesis hash must match the current
    chain's. That hash is read once per client, and only when the save's block would hold a read back.
  - **Why the genesis:** a reset or restarted local chain (`pnpm dev:reset`, a fresh `pnpm demo`) keeps its chain id
    and deterministic addresses, but anvil sets the genesis timestamp at start, so the genesis hash is new. The old
    save is then ignored rather than holding every read BEHIND.
  - **Caveats:** two anvil starts in the same wall-clock second share a genesis; and an anvil fork reports the forked
    chain's genesis.
- **`atLeast`:** `CallOpts.atLeast?: { blockNumber: bigint; blockHash?: Hex }` holds any read or plan to a block this
  client can't know about: a worker, another tab (post `efs.readFloor()` or a save's `visibleAt`), or a link that
  carries a basis.
  - With `blockHash`, one `eth_getBlockByNumber` per new head checks that the block is still canonical. When it isn't,
    the read is served (newer and canonical) with `basis.reorgedSince`, so reconcile the save rather than say "not
    there".
  - A malformed `atLeast` is MISUSE.
- **Trust:** the floor guards against endpoints that are *behind*, not endpoints that *lie*.
  - Endpoints are already trusted for chain state: the SDK checks code hashes and record ids, not state proofs. An
    endpoint that lies about a block number, a block's ancestry or the genesis can serve old state with or without
    a floor.
  - So every judgement here fails toward "no floor", never toward a wrong read:
    - the genesis is read from one endpoint, once per client;
    - a mismatch makes a journal floor not count, rather than holding reads (that is what keeps a reset dev chain
      usable);
    - the floor compares heights, not ancestry (ancestry would cost a request on every read).
  - A journal record seeds a floor only when it is well formed: 32-byte genesis and block hashes, a block number
    from 0 to 2^53 − 1, this chain id and ledger. A damaged part is skipped, and the highest well-formed part still
    counts.
- **Replay:** the floor follows a transcript's recorded heads (epoch replay repeats an epoch's last head, never a
  lower one). The recorded edit flows include the one genesis read.

## 3. Shared vocabulary

```ts
export type Hex = `0x${string}`;
export type Address = Hex;
export type PrincipalId = Hex & { readonly __efs?: "principal" };  // compile-time brand only
export type RecordId = Hex & { readonly __efs?: "record" };
export type SubjectId = Hex & { readonly __efs?: "subject" };

export interface FolderRef { kind: "folder"; recordId: RecordId }              // a folder IS a directory record
export interface FileRef { kind: "file"; subject: SubjectId }                  // a stable file identity
export interface RevisionRef { kind: "revision"; recordId: RecordId; file: SubjectId }

export const EVERYONE = "everyone";
export type Everyone = typeof EVERYONE;
export type LensEntry = PrincipalId | Everyone;                                // EVERYONE only ever last, once
export interface Lens { principals: readonly LensEntry[] }                      // ordered, ≤ 64 authors (more: MISUSE)
export type LensInput = Lens | readonly (PrincipalId | Address | Everyone)[] | "default";
// Every LensInput taker (the reads' and planners' `lens`, efs.lens.mineFirst / place and openHome / openPath's `base`)
// reads an array as efs.lens.from does and "default" (or leaving it out) as the client's default Lens. Any other
// shape is MISUSE naming the argument (`lens`, `lens[i]`, `lens.principals[i]`, `base`) before any request; more than
// 64 authors is MISUSE at the read, as for a Lens (the token is not an author).
```

#### Everyone in a Lens (S1, 2026-12-11; PM rulings 1 and 2 the same day)

James's ruling (2026-12-03): a blank lens list means everyone; `everyone` acts as one more lens, placed last; the
first data found wins; for a file at a path, the newest FILE from anyone wins. In the SDK the "blank list" is the
token: an empty list never means everyone (PM ruling 2).

- **The token is a Lens entry.** `EVERYONE` (`"everyone"`) may end a Lens, at most once: `[A, B, EVERYONE]` is "A,
  then B, then anyone". Anywhere else, or twice (in an array or a Lens object), is MISUSE (`lens[i]: everyone is only
  ever the last entry`). `mineFirst` and `place` keep a base's token last. The Lens size (`maxLensPrincipals`,
  LensReader's 64) counts authors only, each principal once whatever its case.
- **An empty list is no one, never everyone.** `efs.lens.from([])` and a `lens: []` argument are `{ principals: [] }`,
  as on main: refused where a read needs someone (MISUSE `a Lens names at least one principal (an empty list is no one,
  never everyone: pass [EVERYONE] to read everyone)`), no base authors where a base is optional (`mineFirst(me, [])`
  is `[me]`; `place`, `openHome`, `openPath` and `lensAt` with `base: []` add the reader, the owner or the place's
  entry and nothing else).
- **One list per person.** A person's view is one list, `[me, A, B, EVERYONE]`; the client keeps no second list for
  the reads everyone doesn't apply to. Those reads **skip the token** and read the Lens's listed authors: settings
  (`loadView`'s `lens`; `loadConfig` takes no Lens), names and labels (`labelOf`, `topicName`, `topicNames`,
  `fileNames`, `folderNames`), properties (`propertyOf`, `propertiesAt`), hides (`subFolders`' `hidden` group alone,
  `planHideEntries`), joins (`topicSynonyms`, `topicBroader`: joins never come from strangers, by rule), and anything
  with an effect (every write planner, `openPoll`).
- **The token alone** (`[EVERYONE]`) there: the read answers what it answers when no listed author said anything,
  with no request, and `reason` `NO_LISTED_AUTHORS` (retry "never": "nothing is read from everyone here: add someone
  to the view"), and no `basis` (nothing was read). A topic named by id still reads its words (`topicName`,
  `topicSynonyms`, `topicBroader`), and `fileNames` / `folderNames` still read their tagger's, reader's and creator's
  rules (only their third rule is the Lens's). A planner refuses it (MISUSE "the Lens lists no author"): a write stands
  on what its Lens's listed authors said, and planning against the writer alone would plan against data the person's
  view doesn't show first.
- **Still refused.** A malformed Lens; `positionsAt` (a generic read of LensReader.list: UNKNOWN
  `UNSUPPORTED_PROFILE`); `suggestLens` with the token anywhere but last (S2 below). A view
  SOURCE that is the token: `applyViewSources` returns the explicit Lens with `refused` (`VIEW_NAMES_EVERYONE`) and
  adds none of that view's sources, never a thrown MISUSE (a stored view is data a stranger may have written; the page
  shows why and reads on). A config list (`lensAt`'s `base`) MAY name the token, last ("ours first, then everyone");
  view sources go before it.
- **Rows say where they came from.** `fromEveryone: true` marks a row or result by an author who is not one of the
  Lens's listed authors, token or no token. Set today: `topicItems` / `topicItemsMerged` / `lensTagsOf` everyone-tier
  rows (decider `public`), `textsAt` everyone-tier rows, `tagAt` answered by everyone's count, `fileVersions` public-tier rows and the
  creator's row when the creator is not in the Lens, and `otherLocations` rows by a publisher outside the Lens (a
  stranger's, the file's author's, or an on-chain copy's), `FolderRow`, `SubfolderRow`, `EntryLookup` and
  `OpenResult` (PRESENT).
- **Paging.** Every all-authors list is append-only, newest first-stated first, and can't be read whole within a fixed
  bound. The everyone reads take `EveryonePageOpts` `{ budget?, cursor? }`: a caller-chosen budget (any whole number
  of at least 1; no fixed cap) and the last page's cursor. Leaving `budget` out takes the read's own default, for a
  caller that can't choose (a link). A read that stops before the list's end is UNKNOWN with reason `UNFINISHED`
  (`EveryoneUnfinished`, carrying `next`), never "nothing more". The reads adopt it in their slices.
- **What each read does with the token today:**

| Read | `[A, EVERYONE]` | `[EVERYONE]` |
| --- | --- | --- |
| `topicItems`, `textsAt`, `topicItemsMerged`, `lensTagsOf` (S2) | A's rows first (the Lens tier), then everyone's rows A doesn't decide (`fromEveryone`; textsAt: every yes by an author other than A); A's "not this" hides a row from both | everyone's rows, newest first, nothing hidden |
| `tagAt` (S2) | A's stance decides; with none, `applies` when anyone says yes (`everyone` counts, `fromEveryone`) | everyone's count alone |
| `topicItems` view `raw` | reads (Raw reads no Lens) | reads |
| `listFolder` | reads (S3a): "Files in a folder through everyone" below | the same |
| `subFolders` with `marked` or `unmarked` | reads (S3b): "Sub-folders through everyone" below | the same: every marked child, nothing hidden |
| `openFile` (a FileRef), `openObject`, `lookupEntry`, `resolvePath`, `readPath`, `openPath`, `fileVersions`, `openPlaceLink` | reads (S4): "A file at a path through everyone" below | the same |
| `openFile` (a RevisionRef) | reads: a revision is itself whatever the Lens | reads |
| `loadView` | as `[A]` | ABSENT_PROVEN, `NO_LISTED_AUTHORS`, no request |
| `labelOf` | as `[A]` | ABSENT_PROVEN, `unusable: []`, `NO_LISTED_AUTHORS`, no request |
| `topicName` | as `[A]` | PRESENT, every segment its word (`source: "none"`), `NO_LISTED_AUTHORS`; no request for given words |
| `topicNames` | as `[A]` | PRESENT, every row its word, `NO_LISTED_AUTHORS`, no request |
| `fileNames`, `folderNames` | as `[A]` | as `[]`: the tagger's or reader's and the creator's rules only (reads) |
| `propertyOf` | as `[A]` | ABSENT_PROVEN, `NO_LISTED_AUTHORS`, no request |
| `propertiesAt` | as `[A]` | PRESENT, no rows, finished, COMPLETE, `NO_LISTED_AUTHORS`, no request |
| `subFolders` with `hidden` alone | as `[A]` | PRESENT, no rows, finished, `NO_LISTED_AUTHORS`, no request (at the root: NOT_LISTED, as always) |
| `topicSynonyms`, `topicBroader` | as `[A]` | PRESENT, nothing joined, `complete`, `NO_LISTED_AUTHORS`; no request for given words |
| `openPoll` | as `[A]` (a RevisionRef: reads) | a FileRef: ABSENT_PROVEN, `NO_LISTED_AUTHORS`, no request; a RevisionRef: reads |
| every write planner (`planHideEntries`, folder planners, `planEditFile`, `planAdoptRevision`, `planReadme`) | as `[A]` | MISUSE: the Lens lists no author |
| `positionsAt` | UNKNOWN `UNSUPPORTED_PROFILE` "never" | the same |
| `otherLocations` | as `[A]`: the digest list is everyone's already | as `[]` |
| `suggestLens` (S2) | `{ sender: [A], everyone: true }` (`@A,everyone`) | `{ sender: [], everyone: true }` (`@everyone`) |

  No read answers "not yet" any more: the reason `EVERYONE_NOT_YET` is removed (S3b).
- **S2: tags and texts through the token** (PM rulings 2026-12-11). The token decides what `view` decided:
  - **Removed:** `topicItems`' `view` values `"mine"` and `"everyone"` (Mine is a Lens of authors; Everyone is the
    Lens ending with `EVERYONE`), and the default `"everyone"` (a Lens without the token now reads its authors alone);
    `view: "raw"` stays. `textsAt`', `topicItemsMerged`' and `lensTagsOf`' `view` option is gone. A Mine or Everyone
    view is MISUSE saying the Lens decides. Each page's `view` is now `tier` (`"lens"`, `"everyone"`, or `"raw"`).
    `TopicView` is `"raw"` only. `entries` stays (list entries a page reads, every tier). New: `budget` (below),
    `counts.givenByLens`, a cursor's `tier` and `basis`, `TagAt`'s `fromEveryone` and `everyone`.
  - **Order:** a Lens ending with the token reads in two tiers. First the listed authors' rows (the Mine readers,
    unchanged). Then everyone's: the everyone reader with the listed authors as its lens, which walks them first at
    every row, so a listed author's "not this" hides the row from everyone's tier too (policy 1), keeping only the
    rows no listed author decides (`decider` `public`, `fromEveryone`); rows a listed author decides were given by
    the first tier (`counts.givenByLens`). One de-duplication set runs across both. A page never spans tiers: the
    Lens tier's last page has `finished: false` and a `next` with `tier: "everyone"`, read from the list's start.
    `[EVERYONE]` alone is the everyone tier with no lens. `textsAt`: a row is one author's yes, so the everyone tier
    holds every yes by an author outside the listed authors: to a text no listed author decides, and to one a listed
    author showed (its own row, `fromEveryone`). `topicItemsMerged`: synonyms come from the listed authors only, in
    both tiers (a Lens that is the token alone merges nothing). `tagAt`: no listed author's stance, then the
    position's exact counts (`authorCount`, the same batch and block): `applies` when `everyone.yes > 0`.
  - **Paging**: `cursor` in every mode, and `budget` under the token.
    - `budget` is the most reads (eth_calls, each call of a batch counted) one call makes, default `DEFAULT_TAG_BUDGET`
      (256: a default page of the costliest tail fits). It is checked before each step: a step is one list call
      with the reads its rows need (records, author lists, heads, kinds; a roll-up's walk), and the list call asks
      for no more rows than the budget left can read. An attempt's first step always goes (the merge's first round
      whole), so a read always moves on. Optional reads (textsAt's reads on to a first yes) stop at the budget and
      leave the row PARTIAL with `authorsNext`. A budget that is not a whole number of at least 1 is MISUSE under
      the token, and ignored without it (never refused, never checked).
    - A page with rows and more to read is PRESENT with `next`; an everyone-tier page that found no row is UNKNOWN
      `UNFINISHED` with `next` (`EveryoneUnfinished`): read on from it. The last page is PRESENT with
      `finished: true` (and no `next`).
    - `topicItems` (including Raw), `textsAt`, `topicItemsMerged`, and `lensTagsOf` read every page at the first
      page's block, with or without the token, including the merged view's synonym set. The cursor carries that
      origin (`basis`). Resuming checks and reads the old block; if it is no longer canonical or served, the read
      is UNKNOWN `BASIS_STALE`, "read again from the start".
    - A cursor is never trusted: every tag cursor (`TopicCursor`, `MergedCursor`, with or without the token) is
      sealed as S4's are (`seal`, files/cursor-seal.ts: HMAC-SHA256 over its canonical bytes, a per-client key).
      Each resume checks and uses a private copy. A cursor that cannot be copied, whose sealed data changed, or
      that was made by another client is UNKNOWN `CURSOR_REFUSED`, "read again from the start", before any request.
      A continuation without an origin block or with an incompatible `atLeast` bound is refused too. One that is
      not this read's (another place, Lens or option) is MISUSE. `[A]` and `[A, EVERYONE]` never share a cursor
      (`lensKey`). A tag list call recognized as pruned at the cursor's block also yields `BASIS_STALE`; later
      row reads can report other failures, so not every mid-read pruning failure is classified as stale.
    - **Coverage across pages** (`topicItems`, `textsAt`, `topicItemsMerged`, with or without the token): COMPLETE
      only on the last page (`finished`), when every reader call of the listing from its origin, on every page and in
      both tiers at the same origin block, was one the index vouched for by the page laws (`listingVouched`: served,
      `listingCoverage` COMPLETE exactly for an origin-started call that ended the list, PARTIAL for every other);
      every other page is PARTIAL. So an empty thread under `[A, EVERYONE]` (the Lens tier's page, then the everyone tier's) ends
      COMPLETE, and so does any listing read whole over many pages. One call not vouched for anywhere (or, textsAt, a
      page whose text authors weren't read whole; the merged view, a missing list) leaves the end PARTIAL. The
      verdict so far rides in the cursor as `vouched`, read only after its seal checks: a cursor changed to claim it
      is `CURSOR_REFUSED`. A client never works out coverage itself. Each call's vouching is the chain's; pinning
      and combining it across pages is the SDK's. Page-local vouching cannot certify a multi-block walk.
  - **A stranger's odd statement is never a fault.** A tag's place is a registered topic or a home (final validator
    code 9) and its target its role (code 14), so a head that says otherwise contradicts the chain and stays the
    endpoint's fault. Nothing checks what a tag names: a stranger's tag of an address, a record of another Type or an
    id nothing has is a row of its kind (topicItems) or skipped and counted in `other` (textsAt), never UNKNOWN. A
    `text/1` record is well-formed by its Type's rule (TextRule, codes 20 to 24); a body that doesn't match its id is
    a row with `unreadable`, never dropped.
  - **Never through the token:** names, labels, hides, joins and effects, as S1. No SDK read that feeds one of those
    calls these reads.
  - **A link keeps an Everyone view.** A suggested view may end with the token, last (`@0x…,everyone`, or
    `@everyone`; `?lenses=` reads it too): `SuggestedLens.lens` gains `everyone: true`. `suggestLens` keeps it,
    `acceptSuggestedLens` returns the Lens ending with `EVERYONE`, so a link never moves a reader into strangers'
    data until the reader accepts it; a reader who declines reads under their own Lens. The token anywhere else, or
    twice, is `bad-lens`.
  - **On chain:** a contract can make the same reads today: `TopicMineReader.mine` for the Lens tier,
    `TopicEveryoneReader.everyone` with the listed authors (or an empty lens) for the everyone tier, keeping the rows
    whose decider is `NO_DECIDER` (textsAt: every row, with `TopicLookupReader.byName` for its authors), and
    `TopicLookupReader.authorCount` for tagAt's count. Splitting the tiers, the cross-page de-duplication, the
    budget, the block pin and the merged view's synonym merge are TypeScript; each decides no meaning a contract
    can't reproduce from those calls (a contract reads at one block by construction).
- **On chain.** `TopicEveryoneReader.everyone` takes an empty lens (its all-authors lists for TAG, FOLDER and the folder
  mark; `TopicLookupReader.byName` and `authorCount` for a position's authors, HEAD's `head-authors` included).
  `LensReader`, `FilesPageReader` and `TopicMineReader` refuse an empty list (INVALID), and no `EfsRead` library
  function reads everyone. So the SDK splits the token off (`splitLens`, one place): the authors go to the Lens
  readers, the token to the all-authors readers, and a token that reached a Lens reader's address slot is INVARIANT.
  Skipping the token and the `NO_LISTED_AUTHORS` answers are TypeScript-only and decide no meaning a contract can't:
  a contract reads the same reads with the listed authors (and none, for the token alone, is "nothing said").
  "Newest FILE from anyone" (S4) is TypeScript-only until the contracts add a "winner at a position" reader; the SDK's
  picker is one function the read calls, so that reader can replace it. A read key or cursor built from a Lens
  includes the token (`lensKey`), so `[A]` and `[A, EVERYONE]` never share a cache entry or a cursor.

#### A file at a path through everyone (S4)

James 2026-12-03 plus the PM's working rulings (2026-12-11, agreed with the contracts dev). One picker
(`files/everyone.ts` `pickAt`, driven by `runPick`) serves every read below; its cases are the vector table
`packages/sdk/test/vectors/everyone-winner.json`, which the contracts dev builds a reader to.

- **Listed authors first**, as before (the Lens readers, unchanged). A listed author's MASK at the name answers MASKED
  with that author, and everyone is never consulted.
- **Where they are silent**, the candidates are the files that anyone's BOUND entry at the name names, once each. The
  winner is the file with the **newest save**: the highest head `admission` among its BOUND heads from anyone
  (`rankOf`, the one rank function). An admission moves on every bind, a re-bind or restore of an older revision
  included, so re-saving bumps a file; revisions' publication order is never compared. A masked or released head
  never ranks; a file with no BOUND head is no candidate; a listed author's head on a file no listed author placed is
  one save like anyone's. Admissions never tie (a tie is the endpoint's fault, and the read fails over).
  The rank reads the head's `admission`, not the revision's (the vectors' `admission` is the same): in real data a
  save and a number-only re-bind (the same revision bound again) look the same, both moving the head's admission.
- **The files validator's law, from the row.** FilesFinalValidator (the index's final-phase validator) reverts a
  HEAD to an address (code 7) or to anything but a files-root/1 or files-child/1 record of the bind's own file (8),
  and a FOLDER entry to a subject not yet created (4), a non-directory record (5), any other target kind (6), or with
  no files-name/3 record (1). So a save is a BOUND HEAD with a RECORD target, a file entry has a SUBJECT target and a
  folder entry a RECORD target, all read from the row's own target kind with no extra read; a row against that law
  contradicts the chain and is the endpoint's fault. Everyone reads need that validator (LIMITATIONS).
- **The version** shown: the listed authors' heads first (a MASK hides it), then the newest BOUND head from anyone.
- **Case 8**, a name some make a file and others a folder: files with a save compete first; only when no candidate
  has one does the newest BOUND entry answer (it may be a folder). **Case 9**: a file whose saves were all taken back
  answers only there, as a file with no content (kind `other`, no `head`; `openFile` ABSENT_PROVEN).
- **Folder steps** (8a): every walk step but the last, and the last when the caller marks it (`resolvePath`'s
  `folder: true`, a link's `trailingSlash`), picks among folder entries only, by placement. A stranger's file named
  like a folder never takes a walk or a folder's link. `HomeLink` and `PathLink` keep a trailing slash after a name as
  `trailingSlash: true` (8b), and `link` writes it back.
- **Shared-path links** (8c): `openPlaceLink(efs, link, { lens, budget?, cursor? })` opens a `PlaceLink`. No slash:
  the listed authors' entry at the name; else the sub-path if it shows anything under them; else everyone's entry at
  the name; else the sub-path as it is. It answers `ENTRY` or `PLACE` with `by: "name" | "sub-path"`. A listed
  author's MASK at the name hides the name's entry, not the place (ruling b): the sub-path still opens if it shows
  anything under them, and otherwise the answer is the mask; never everyone's entry or step 4 after a listed mask.
  Step 2 reads at most `budget` rows a call (64 a page); past it, UNKNOWN `UNFINISHED` with a sealed `PlaceCursor`.
- **Rows say how.** A result or row the token answered carries `fromEveryone: true` and `by: "save" | "placement"`
  (`EntryLookup`, `SelectedEntry`, `PathStep`); a version from anyone carries `head.fromEveryone` and `head.author`;
  `openFile`'s PRESENT carries `fromEveryone`; `fileVersions`' decision is `{ kind: "version", fromEveryone: true,
  by: "save", lensIndex: <the token's index> }` where no Lens author decides. An everyone-chosen entry's `lensIndex` is
  the token's own (after every author); its `candidates` stay the Lens authors' (none).
- **Lists and paging.** A name's level is `position-authors` at the name's FOLDER position
  (`TopicLookupReader.authorCount`'s `yes` is its live count, then `byName` pages of at most 64); a file's level is
  `head-authors` at `Keys.position(HEAD, file, 0)` (`IndexReads.postingHeadOf` / `postingSliceOf` with
  `LedgerViews.authorHeads`, each entry checked as its author's first HEAD statement, as `fileVersions` reads it). A
  level is read from its newest end until the BOUND authors found equal its live count (`live` 0: no page read); a
  list that ends short, or an author BOUND twice, is the endpoint's fault. A winner is never picked from a partial
  read: past the budget the answer is UNKNOWN `UNFINISHED` with `next` (`EveryoneCursor`), and every call of one read
  is read at the first call's block. `budget` bounds one call's READS (each list entry read is one, and each other
  read, a list's head or the listed authors' heads at a file, is one); every read is charged and none starts once it
  is spent, so a call makes at most `budget` reads, about 3 x `budget` requests at most (a head-authors entry costs
  its share of an authorHeads call and its admission row). Default `DEFAULT_EVERYONE_BUDGET`, 1,024 (its reason is
  beside it in `files/everyone.ts`); not a cap. A `budget` is ignored under a Lens without the token (ruling c); a
  cursor there is still MISUSE. `openFile`, `openObject` and `fileVersions` (`everyone: { budget?, cursor? }`, since
  its `cursor` is the public tier's) of one file under one Lens share one cursor; `resolvePath` / `readPath` /
  `openPath` share the walk's (it resumes at the segment it stopped at).
- **Cursors are sealed** (must-fix 4). A cursor carries what the read has found (rows, a walk's folder and steps, a
  listing's names taken) and its block, and the read trusts it, so every everyone cursor (`EveryoneCursor`,
  `PlaceCursor`, a token listing's `FolderCursor`) carries `seal`: HMAC-SHA256 over its canonical bytes under a random
  key each client makes for itself and never exports (`files/cursor-seal.ts`, stateless). A cursor changed in any
  byte, or made by another client (another tab, a reload), answers UNKNOWN `CURSOR_REFUSED` with no request; a block
  that is no longer canonical, or that no endpoint still serves (every endpoint answers the probe at it with an
  error), answers UNKNOWN `BASIS_STALE`. Both say: read again from the start.
- **On chain today vs TypeScript only.** A contract can read every list above (the readers named) and apply the same
  rule; the Lens part is the existing Lens readers. No deployed reader picks the winner: the pick, the folder-step
  restriction and `openPlaceLink`'s order are TypeScript only until a "winner at a position" reader replaces `pickAt`
  with no change in answers. A vendored `byName` at a HEAD position is not relied on (the raw index reads are).

#### Files in a folder through everyone (S3a)

`listFolder` under a Lens ending with the token lists in two tiers, one sealed cursor (`FolderCursor`, keyed on
`lensKey`), every page at the first call's block (the cursor's `at`), so a write between two calls never shows a name
twice or drops one:

- **Tier 1, the listed authors' entries**: their own pages, exactly as a Lens of them alone lists them (a listed
  MASK hides the name; none under a token-only Lens). A listed file entry with no listed version takes its version
  from anyone, as `lookupEntry`'s does (row `head.fromEveryone`), unless a listed author masked the file's HEAD. Its
  last page's `next` starts tier 2.
- **Tier 2, the names where they are silent**: the folder's place list (`TopicEveryoneReader.everyone`, purpose
  FOLDER, exact, with the listed authors as its lens) gives each name with someone's yes and who decides it. A name a
  listed author decides was in tier 1; one they hid is left out by the reader; each public name (`decider` 255) is
  answered by the S4 picker at that name (case 8 per name, rows `fromEveryone` and `by`), its name read back with
  `FilesPageReader.lookupName` under the chosen author and checked against the position. The list files a position
  once per author's first yes, so the cursor carries the positions taken.
- **Paging.** `budget` (default `DEFAULT_EVERYONE_BUDGET`) bounds one call's reads: the place list's entries, each
  pick's reads, each row's read-back and tier 1's version picks; `limit` the rows. A name is listed only once its pick
  is final: past the budget the rows so far come back with `next`, or UNKNOWN `UNFINISHED` with `next` when no row
  was final. A `budget` without the token is ignored.
- **The end is testable.** The last page has no `next`; its coverage is COMPLETE when every listed-authors page was
  one the index vouched for (the pages from the first are then the whole listing at the cursor's block), else PARTIAL
  INDEX_PARTIAL. Pages before it are PARTIAL MORE_PAGES.
- **The README** is a row like any other, so `findReadme` finds a stranger's `README.md` where the listed authors
  have none.
- **On chain today vs TypeScript only.** The place list, the name lists and `lookupName` are contract reads; the
  tiers' order and each name's pick are TypeScript only (as S4's picker).

#### Sub-folders through everyone (S3b)

`subFolders` with `marked` or `unmarked` under a Lens ending with the token lists in the same order as a Lens of
authors (marked rows, part 1; then, below a place, the other registered children, part 2), with one sealed cursor
(`SubfoldersCursor`, keyed on `lensKey`) and every page at the first call's block (the cursor's `at`):

- **The Lens tier**: the listed authors' marks, exactly as a Lens of them alone lists them (rows by lens index, a
  listed "not this" hides the child). None under the token alone. Its last page's `next` starts the everyone tier.
- **The everyone tier**: the place list at (child-mark purpose, parent) (`TopicEveryoneReader.everyone`, the root
  included, with the listed authors as its lens) gives each child with someone's yes and who decides it. A child a
  listed author decides was in the Lens tier, or is hidden; the reader leaves out the ones they hid. Each public child
  (`decider` 255) is answered by the S4 picker over its mark position's authors (the newest yes by placement), and the
  picked author's own head gives the row's `number` and `pinned`. Rows `fromEveryone: true`, `author` the newest
  mark's, `lensIndex` the token's index (the number of listed authors). A stranger's "not this" hides nothing.
- **Part 2 under the token**: a registered child no listed author decides is `unmarked` only when nobody says yes
  (`TopicLookupReader.authorCount` at its mark position, at the listing's block); one somebody marks was a row of the
  everyone tier. `hidden` is the listed authors' hides, as without the token.
- **Paging.** `budget` (default `DEFAULT_EVERYONE_BUDGET`) bounds the everyone tier's reads in one call (the place
  list's entries, each pick's reads, each row's checks); `rows` the rows. Past the budget the rows so far come back
  with `next`, or UNKNOWN `UNFINISHED` with `next` when no child was decided. A `budget` without the token is ignored.
  A cursor that fails its seal is UNKNOWN `CURSOR_REFUSED` before any request; a block the node no longer serves is
  `BASIS_STALE`, read again from the start.
- **The end is testable.** Coverage is PARTIAL MORE_PAGES until part 1 ends; then the Lens tier's own (COMPLETE for
  the token alone: the everyone reader serves a page only when its lists are COMPLETE, else the read is UNKNOWN
  `NOT_YET_DECIDABLE`).
- **`hidden` alone** still skips the token (hides never come from strangers): `[EVERYONE]` is PRESENT, no rows,
  `NO_LISTED_AUTHORS`, no request.
- **On chain today vs TypeScript only.** The place list, the position-author lists, `authorCount` and every head are
  contract reads, and FilesFinalValidator law 19 (a mark's target is its child, a record) is relied on, with the
  reader's row check kept. The tiers' order and each child's pick (newest yes) are TypeScript only, as S4's picker.

```ts

export interface CallOpts { signal?: AbortSignal }
export interface ReadOpts extends CallOpts { lens?: LensInput }

/** Every result has one. Reading it is never required; it's there for an Inspector. */
export interface Evidence {
  attempts: readonly Attempt[];       // one per endpoint or gateway attempt, in order
  requests: number;                   // RPC requests made for this result (never the pin guard's entry, below)
  raw?: readonly RawRead[];           // exact return data, kept when requested ({ keepRaw: true })
}
export interface Attempt { endpoint: string /* label or origin, never the URL */; outcome: "OK" | "FAILED" | "ABANDONED"; reason?: Reason; ms: number }
export interface RawRead { call: string; to: Address; data: Hex; result: Hex; basis: Hex }

/** Why something is unknown, unsupported or failed. Branch on code, retry and the structured fields, never on detail. */
export interface Reason {
  code: ReasonCode;
  retry: "never" | "transient" | "after-reconcile" | "after-replan" | "after-review"; // after-review: RESPLIT
  detail?: string;          // free text for logs and support: not a contract
  revert?: RevertInfo;      // the ledger refused the call (a simulated revert)
  wallet?: WalletMismatch;  // on WALLET_MISMATCH
  floor?: { blockNumber: bigint; blockHash?: Hex };              // on BEHIND: the block the read must reach
  served?: readonly { endpoint: string; blockNumber: bigint }[]; // on BEHIND: each endpoint's head
  feeSchedule?: { document: string; chain: string | null; schedules: readonly string[]; freshSlotGas: bigint }; // the document is not the chain's
  gas?: { estimate: bigint; cap: bigint; suggestedParts: number }; // on OVER_TX_GAS_CAP: how many publications
  rpcGasCap?: bigint;   // on RPC_ERROR from a send: every endpoint that answered caps eth_estimateGas (--rpc.gascap,
                        // 50M by default) below what the part needs; the lowest cap seen. Add an uncapped endpoint.
  prompts?: { before: number; now: number }; // on RESPLIT: wallet approvals before the cut and now
  parts?:                                    // on a planner's TOO_LARGE for maxParts: the limit and what it needs
    | { maxParts: number; partsNeeded: number }        // exact: the save was split; with that limit it plans that many
    | { maxParts: number; partsNeededAtLeast: number }; // a floor: a file's bytes alone are over, refused unsplit
  funds?: { gasLimit: bigint };   // on INSUFFICIENT_FUNDS for a single send: the limit the wallet must cover
  tip?: { suggested: bigint; ceiling: bigint; used: bigint }; // on TIP_OVER_CEILING: node's ask, ceiling, ceiling
  twin?: {                        // on ALREADY_ATTEMPTED for a held-back repeat: the open attempt that holds it
    planId: Hex;
    stage: "SUBMISSION_POSSIBLE" | "SUBMITTED" | "COMMITTED";
    sequenceId?: Hex;             // its save, when the journal holds it
    relation: "same-save" | "shared-part"; // the same save again, or another save that shares this part
  };
  nonceHolder?: {                 // on NONCE_IN_FLIGHT: this journal's unmined attempt that holds the plan's ledger nonce
    planId: Hex;
    stage: "SUBMISSION_POSSIBLE" | "SUBMITTED";
    sequenceId?: Hex;             // its save, when the journal holds it
    nonce: bigint;                // the ledger nonce both plans carry
    why: "pending" | "unchecked"; // read at the send: no receipt yet, or its receipt could not be read
    unanswered?: true;            // no transaction hash was recorded; broadcast is unknown
    damaged?: true;               // the holder's record is damaged: recovered, it holds `nonce`; past recovery, every nonce
  };
  advisory?: DiscardAdvisory;     // on ADVISORY_CHANGED: this journal's discarded-attempt advisory, read under the lock
}
export interface RevertInfo {
  selector: Hex;                // always
  error?: string;               // the name from the vendored errors table ("E_CAS"); absent when unknown, never guessed
  args?: readonly unknown[];    // only when they decode cleanly as that error (uints as bigint: serialize with toJson)
}
export interface WalletMismatch {
  expected: { chainId: number; account: Address };        // what the plan needs
  actual: { chainId: number; account: Address | null };   // the wallet's chain and first account now
}
export type ReasonCode =
  | "RPC_UNAVAILABLE" | "RPC_ERROR" | "BASIS_STALE" | "REORGED" | "LIMIT_EXCEEDED"
  | "LIMITS_MISMATCH"           // every endpoint that answered refused, for its size, a read within the document's limits
  | "NOT_VERIFIED_DEPLOYMENT" | "UNSUPPORTED_PROFILE" | "GATEWAY_UNAVAILABLE" | "DIGEST_MISMATCH"
  | "POLICY_BLOCKED" | "INVALID_RESUME_TOKEN" | "TOO_LARGE" | "CHAIN_MISMATCH"
  | "JOURNAL_UNAVAILABLE" | "OVER_TX_GAS_CAP" | "STALE" | "WALLET_MISMATCH" | "USER_REJECTED" | "BUSY"
  | "FOLD_UNAVAILABLE"          // the word fold's data (its own chunk) could not be loaded: transient, ask again
  | "NOT_YET_DECIDABLE" | "REORGED_DROPPED" | "EXPIRED"
  | "WALLET_UNAUTHORIZED" | "WALLET_UNSUPPORTED" | "WALLET_INVALID_PARAMS"        // NOT_SENT
  | "WALLET_DISCONNECTED" | "WALLET_CHAIN_DISCONNECTED" | "INSUFFICIENT_FUNDS"   // AMBIGUOUS
  | "BEHIND"                    // every endpoint behind the read floor or atLeast (floor, served)
  | "PIN_NOT_HELD"              // transient: no endpoint holds the read's block (unmapped, pruned or off the canonical chain); read again
  | "CHAIN_STALLED"             // NOT_SENT: no block since before the plan's deadline (stall: how long since the last)
  | "RESPLIT"                   // a cut needs more approvals than the review said: nothing more sent (prompts)
  | "ALREADY_ATTEMPTED"         // the same publication is already on its way (twin: same-save or shared-part), or too close to its deadline to resend
  | "NONCE_IN_FLIGHT"           // NOT_SENT: another save of this account holds the same ledger nonce, no receipt yet (nonceHolder)
  | "ADVISORY_CHANGED"          // NOT_SENT, after-review: a discarded attempt that may still land was not shown by the reviewed advisory (advisory)
  | "PLAN_ID_TAKEN"             // NOT_SENT, after-replan: a local journal key, not an on-chain refusal: another scope's record holds this plan id
  | "IN_FLIGHT"                 // abandon: a part is still in flight; reconcile first
  | "UNRESOLVED"                // after-review: a part links a plan with no attempt its owner did not assign, or an older save has work no record proves safe; never sent on its own
  | "JOURNAL_NOT_EXCLUSIVE"     // never: the journal's lock can't exclude other contexts (no Web Locks); no paid step, reads work
  | "RESPONSE_LOST"             // AMBIGUOUS: the answer to a send was lost; reconcile decides
  | "ABORTED" | "CANCELLED"     // an unverified fetch: the caller aborted, or the reader cancelled the stream
  | "INVALID"                   // the caller's input can never work as given
  | "NOT_IN_JOURNAL"            // reconcile: no attempt with that plan id
  | "RECORD_DAMAGED"            // reconcile, UNKNOWN, never: the record is damaged past recovery (its calldata proves no lookup)
  | "DISCARDED"                 // never: the person discarded a damaged attempt (discardDamagedAttempt); not a ledger verdict
  | "NO_RECORD"                 // INVALID, transient: no record has this id at the block read (in detail)
  | "FIXED_FEE_CHANGED"         // a notice, never a stop: the chain's fixed fee is not the document's
  | "TIP_OVER_CEILING"          // a notice, never a stop: the node's tip was over the ceiling (tip)
  | "UNFINISHED"                // UNKNOWN, transient: an all-authors list read stopped at the budget; read on from `next`
  | "CURSOR_REFUSED"            // UNKNOWN, after-replan: an everyone cursor failed its seal (changed, or another client's)
  | "NO_LISTED_AUTHORS"         // never: the Lens is the everyone token alone and this read never reads everyone (no request)
  | "VIEW_NAMES_EVERYONE"       // never: a view's sources name the everyone token; the view is refused (ViewLens.refused)
  | "POLL_DOES_NOT_DECIDE_THIS" // never: a pointer D(K) names no poll that decides this key here (effectiveProperty, stage poll)
  | (string & Record<never, never>);    // open union
```

**The pin guard.** Every batch of calls at a block hash carries one more entry, an eth_getBlockByHash of the pin,
first, in the same HTTP batch; unless it names the pin, nothing in the batch is used and the read moves to the next
endpoint (`PIN_NOT_HELD` when none holds it; a node whose newest head is the pin is asked again at the same pin first,
3 sends over 1.5 s). It is not a read of EFS: it never counts against a read's `budget` or its evidence's `requests`,
and neither does a try it discarded and sent again, nor the head read that decided that wait. An endpoint that refuses
eth_getBlockByHash (a method allowlist) fails every pinned read, by design. The deployment pin's own calls also ask
`requireCanonical`. Recorded RPC transcripts carry it. See LIMITATIONS.md, "The pin guard".

**The estimate gate.** Every gas estimate the SDK takes (a save's send, `planVote` / `planRetract`, `planTestAllow`)
is one batch: eth_getBlockByNumber("latest") first, then eth_estimateGas (no block tag: it judges at that endpoint's
head). The estimate is used only when that head is at or above the plan's basis and the read floor of the pool the plan
was read through (for a vote, the count chain's), and is the basis itself at the basis height. A head behind is sent
again after the pin step's waits (3 sends over 1.5 s), then passed over (`BEHIND`, transient, "this endpoint's head is
behind the plan"); another block at the basis height is passed over at once (`BASIS_STALE`). Neither counts as an
endpoint that answered, so neither hides another endpoint's gas cap (`rpcGasCap`). With none left there is no
estimate and nothing is sent. A head that was named counts from then on, also where its endpoint gave no gas answer: the
next endpoint must have reached it (`BEHIND`), and another block in its place stops the send (`REORGED`, transient). The
head read is not counted anywhere and is in every send's recorded transcript. See LIMITATIONS.md, "The estimate gate".

`retry` says what can move a stopped operation forward. **transient:** try the same thing again (for a save,
Continue). **after-reconcile:** settle from the ledger first, then try again. **after-replan:** this plan cannot go
as it stands; plan again from fresh state, and for a save abandon the old sequence. Continue never helps here, even
when the save is PARTIAL. **never:** nothing will.

**The SDK never sends again on its own.** Continue (`resume`), Send again and every other retry is always the
person's click. A wallet decline is `USER_REJECTED` with `retry: "transient"`: the plan is still good, and they may
approve it next time. Map by `code` first, then use `retry` for codes the UI does not name.

**Refs are checked before anything is read.** A call that takes a `FileRef`, a `RevisionRef` or an `OpenedFile` throws
MISUSE when given another shape, with a sentence naming the argument, what it expected and what it got: never a
TypeError from inside a read. The usual slips are a bare id where a ref goes (`fileVersions(efs, subject)`: write `{
kind: "file", subject }`), an open result where its `file` goes (`readBytes(efs, result)`: pass `result.file`), and an
opened file's revision id where a `RevisionRef` goes (`planEditFile`'s `base`, `revisionHistory`'s `from`):
`revisionOf(opened)` in `@efs/sdk/files` makes the `RevisionRef` of an `OpenedFile`. The same holds for `openFile`'s
target, the byte reads and streams that take an `OpenedFile`, `openPath`'s link (a `PathLink` or `HomeLink`, a
parse result's `target`) and `readPath`'s path.

## 4. Names, paths, links

```ts
export interface Names {
  /** files-name/3 rules. A name is written exactly as given: nothing normalizes it, the SDK included. */
  check(name: string): NameCheck;
  normalize(name: string): string;      // NFC, for an app that offers it; never applied on write
}
export type NameCheck =
  | { status: "VALID"; text: string; bytes: Uint8Array; nfc: boolean }
  | { status: "INVALID"; rule: NameRule; at?: number }   // e.g. "dot-segment", "excluded-character"
  | { status: "UNSUPPORTED_BY_PROFILE"; profile: string };

export interface PathCodec {
  /**
   * Wire form: pure ASCII, RFC 3986 percent-encoding, uppercase %HH, a final "." as %2E. Display form: an RFC 3987
   * IRI segment: ucschar shown unless default-ignorable or white space, the rest percent-encoded.
   */
  parse(path: string): PathParse;                        // "/docs/read me.txt" or "/docs/read%20me.txt"
  formatWire(segments: readonly string[]): string;
  formatDisplay(segments: readonly string[]): string;
  /** Links: by path (Lens-dependent; may carry the sender's Lens so "share my view" reproduces it; off by
   *  default), by object (stable across renames), by revision (exact). */
  link(target: PathLink | ObjectLink | RevisionLink): string;
  parseLink(link: string): LinkParse;
}
```

**Object and revision links (shipped in 0.1, root exports `link` / `parseLink`).** A link is one fragment-safe
string that an app places in its route, for example after `#/files/`:

| Link | Form | Opens | Lens |
|---|---|---|---|
| object | `~efs/o/0x<64 hex subject id>` | the current head of that subject (a file today; folders reuse the form) | the route default, or the given ordered principals |
| path | `~efs/o/0x<64 hex folder id>/<name>[/<name>…]` | a folder or file by name below a folder named by its id (files-name/3, case kept). Any Directory, the deployment's seeded Directory included | the given principals, else the reader then the folder's creator (`efs.lens.place`) |
| revision | `~efs/v/0x<64 hex revision record id>` | exactly that revision's bytes | no |
| home | `0x<40 hex address>[/<name>/…]` | a place under an address (parsed from `0x` or `0X` and hex of either case, as the gateway reads it; written lowercase), then folder and file names (files-name/3, case kept) | the given principals, else the reader then the address's own identity at the read (`openHome`: the key principal of a key account, a contract's Realm principal) |
| topic | `<word>[/<word>/…]` | a topic; one word alone is that word's page. Words are folded before lookup | the route default, or the given ordered principals |

- The first segment is `~efs`. The name profile reserves that prefix, so no path can look like a link. This
  departs from the naming review's `o/<id>` and `v/<id>`, which collide with root folders named `o` or `v`.
- `link()` emits lowercase ids. `parseLink()` accepts any hex case and one percent-decode per segment, and returns
  `canonical` so a router can redirect to the canonical form. `%2F` is never a separator.
- **The link shape** (James 2026-12-08, the working form, not final; `src/names/shape.ts`, its only home, with
  vectors `packages/sdk/test/vectors/link-shape.json`): every link above sits inside
  `[~<app>/][@<lens>/]<link>[;<view>][?<params>]`, each part only when needed, after the realm.
  - `~<app>`: the app that opens the link, an id of lowercase letters, digits and hyphens (no length cap).
    `~efs` keeps its meaning (`~browser/~efs/o/<id>` is the browser opening an object); `~root` and `~home` are
    `reserved-name`, because as app ids they would read as places (the root, a home). A reserved id can be released
    later; one in use can't be taken back; a bad id, a second app, or an app after the Lens is `bad-app`. Deeper in a link a name that
    starts with `~` is a name (files-name/3 allows it until the next contracts release).
  - `@<lens>`: the sender's suggested view, a comma list where order is precedence, 1 to `MAX_LINK_LENS` (64)
    principals, each once: a 20-byte address for an account, else a 32-byte principal id (ENS names are
    `lens-name-unsupported` for now). v1's `?lenses=` (ADR-0031) and the older `?lens=` read the same; `link()` and
    `canonical` write `@`, so a router redirects an old link to it. `@` beside a Lens parameter is `two-lens-forms`;
    both parameters, one twice, one without a value, or a Lens key in another case (`?Lenses=`) is
    `unsupported-parameter`.
  - `;<view>`: a suffix on the place, after its last segment (and its trailing "/"): an id like an app's. It never
    carries config (`bad-view` for anything else, a second view, or a view not at the end).
  - `?<params>`: minor settings, `key=value` or a bare `key`, in order, duplicates kept, each decoded once; the SDK
    does not interpret them. An empty key or piece is `unsupported-parameter`.
  - A revision link takes an app only: a Lens or a param is `unsupported-parameter`, a view `bad-view`.
  - An OK parse carries `app`, `view` and `params` beside `target` and `canonical`, each only when present;
    `link(target, { app, view, params })` writes them (MISUSE for anything the grammar refuses). A refusal's
    `segment` counts from the start of the link, the shape's segments included.
  - A link carries no point in time: the SDK reads no param as one; a link that ever names a time and a place that
    conflict is an error, never a pick.
- **A link's Lens is the sender's suggested view, never the reader's own** (PM 2026-12-08, after James's prior-designs
  check): `parseLink` gives it as `target.suggested`, a `SuggestedLens` `{ from: "link", lens: { sender } }`
  (`sender`: the principals in the sender's order). It is not a Lens: no read takes it as `{ lens }` (a type error,
  and MISUSE at run time). A client shows it as the sender's view; when the reader chooses "use the sender's view",
  the app calls `acceptSuggestedLens(suggested)` → `Lens` and passes that to its reads, so the choice is a visible
  step in client code. Never save it as the reader's lens: no SDK call stores it, nothing a parse returns invites
  saving it, and it never feeds the settings read for system settings. A parse is a pure function of the string, so
  no read differs by whether the caller keeps the suggestion before the reader decides (lens-spec §8.3, critic AV-1).
  Its scope is the client's (the linked place and below, this session): the parse gives the place beside it. A writer builds one with `suggestLens(lens)` for `link()`;
  a link target with a `lens` field is MISUSE. Before 2026-12-08 the field was `target.lens: Lens`
  (`links/1` vectors; now `links/2`).
- **`~efs/app` is reserved** for an app's own routes (`#/~efs/app/<id>/…`, PM ruling C2): `parseLink` refuses it
  with `{ rule: "reserved-kind", segment: 1 }` whatever follows (a broken escape after it included), so it never has
  another meaning. An app's router takes those routes before it calls `parseLink`. A folder or file named `app` below
  a home or a folder link, and the topic `app`, are unaffected.
- **Shared paths, behind a flag** (PM 2026-12-08, James's model version 1; not confirmed, so off by default):
  `parseLink(input, { paths: true })` returns a `PlaceLinkParse`, where a link not starting with `~` is a
  `PlaceLink` in place of a topic or a home link. A place (`PlaceRef`) is a root path of folded words
  (`humanode/projects/`) or an address path (`0x…/notes/`). A trailing `/` means a sub-path (`place` only).
  Without one, the last segment is read as a file's name at its parent (`name`, case kept, files-name/3; a null
  parent is the shared root, not the seeded Directory) and, when it can also be a word, as a sub-path (`place`): a reader looks the name up first.
  A last segment that is neither is the name's refusal (`bad-name`); other path words refuse as `bad-word`.
  `canonical` folds the path words and keeps the name; a place-only link ends with `/`. `link()` writes `name` when
  given, else `place`. System links (`~efs/…`) are unchanged, folder path links included. The flag needs a fold
  (`fold: null` is MISUSE). How a file carries its name at a path is built: a named entry at the path's topic
  (contracts 382ca33, the shared-paths release; `PathRef`, the entry planners, `listFolder` and `lookupEntry` at a
  path). James has not yet confirmed the model, so it stays behind the `paths` flag. The link carries only the
  text. Shared folders can't be renamed, only aliased (ruled 2026-12-08). Design
  note: `docs/design/shared-paths.md`.
- **Settings that cascade, and a place's view** (`@efs/sdk/tags`; James 2026-12-08, planning 7351a02 and 366e175;
  the PM's working defaults in planning `Reviews/2026-12-08-shared-paths-options.md`). One walker, two kinds of
  author list that can't be mixed up. James's three rules of 2026-11-25 (planning `Ideas.md`, "Settings inherit
  down a path") bind the walk. The walk: the place and each place above it (`placesUp`, deepest first), and each
  author in order, in the caller's `order` (`ReadOrder`, required, no default until James answers): `"nearest"`
  (places outer, authors inner: the nearest place with any author's statement wins) or `"author"` (authors outer:
  the first author with a statement anywhere wins, at their nearest place). The first head that says something
  decides. A BOUND PROPERTY `(place, propertyKey(key))` is the value, and `found` says where (`place`, `placeId`,
  `author`, for config `role`, `target`), so a client can pin what it names to its author and name its source. A block ("none here, and don't
  use my parent's", rule 2: T-4's lone negative is the primitive; PM ruling A, 2026-12-08) is a mask at the setting's
  position: `EfsFiles.loneNegative(PROPERTY, place, propertyKey(key), strength)` when the author never stated there,
  or an unbind of their own value. The first MASKED head in the read's order ends the read with `ABSENT_PROVEN` and
  `blocked` (where, by whom); in the author order a block by an earlier author ends the whole read, never falling
  through to a less trusted author's value. A RELEASE says nothing, so the level inherits again. `ABSENT_PROVEN`
  means the app's default. A place that can't be read (a failed or short reply, or a head state no release defines)
  stops the walk: `UNKNOWN`, never a higher place's value (a config read is a gate read, `lens-read-gotchas.md`).
  The nearest order is `LensReader.resolveManyAt`'s over the same places and list; a differential test on the
  fixture holds the two together. All at one block: address probes in one batch, then one `headsAt` per place in
  one batch, every reply checked before any is used. The walk ends at a path's first word (the root has no id yet)
  or at the address.
  - `loadConfig(efs, place, key, { order?, authorities, device?, acceptPublished? })`: config, from a fixed list,
    `{ user, osMaintainer, efsDefaults }` (`ConfigAuthorities`; any may be absent; one principal in two roles counts
    once). Never the Lens and never everyone ("config is sensitive … data and config are different"); a Lens, a list
    or an unknown role is MISUSE. At each place the order is the user's device value (`device`, the client's own
    store, passed in), the user's published value, the OS maintainer's, then EFS defaults' (`FOLDER_ORDER`); then one
    place up. `order` defaults to `"nearest"` (James 2026-12-08, for every setting, trust settings included). The
    user's own published value applies only with `acceptPublished` (per call); without it, it is passed over and
    reported in `offered`, as is a passed-over block. `found` says where the value came from: `from: "device"` with
    the place, or `from: "chain"` with the place, author and role. Keys: `LENS_LIST_KEY` (`efs/lenslist`),
    `COMMUNITY_KEY` (`efs/community`, an address that belongs to a place) and `MAINTAINER_KEY` (`efs/osmaintainer`).
  - **Who the maintainer is** comes only from the device or the reader's own accepted value: `MAINTAINER_KEY` read
    with an `osMaintainer` or `efsDefaults` authority is MISUSE. A default for a reader who never chose is the
    client's shipped config (a device-tier default), never a chain read.
  - `lensAt(efs, place, { reader, base, authorities, order })`: the effective Lens at a place: the reader, then the place's
    own entry, then `base` (default: the client's), each principal once in its first place. For a path, the entry is
    its community (`efs/community` by `loadConfig`'s walk under `authorities`); for an address place, the address
    itself, the splice an address page gets. `spliced` names it (`from: "community"` with its `source`, or
    `"address"`); a community value that is not an address is `ignored`, never a stranger in the Lens; a blocked
    community read splices nothing and names the block (`blocked`). MISUSE when
    the base leaves no room for the reader and the entry within 64 authors. A base may end with `EVERYONE`, kept last
    ("ours first, then everyone"); an empty base is no base authors, never everyone.
  - `loadView(efs, place, { order, lens })`: a place's view (`VIEW_KEY`, `efs/view`) is data, so it is read through a Lens,
    normally `lensAt`'s, by the same walk, with no roles; authorities in its place are MISUSE. Everyone's views are
    never read: the `lens`'s `EVERYONE` token is skipped, and a Lens that is the token alone is ABSENT_PROVEN with
    reason `NO_LISTED_AUTHORS`, no request; an empty list is MISUSE (no one).
  - `applyViewSources(efs, lens, view, sources)` (James 2026-12-08, PM D2): a view's sources, applied by an explicit
    call, never inside a read. The SDK owns the trust rules; the client owns the view format until one is designed,
    so `sources` (addresses or principal ids) are what the client read in the view. `view` is the object `loadView`
    returned (PRESENT): who added the sources and where are taken from what the SDK read, never from the object's
    fields, so a copy or an edited author is MISUSE. MISUSE too when the view's author is not in the explicit `lens`,
    or `lens` is a ViewLens (a source never adds sources), or `lens` is the Lens `acceptSuggestedLens` returned: a
    suggestion the reader accepted is the sender's view, never the reader's explicit Lens (the PM's reading of James's
    "the reader's EXPLICIT lens", 2026-12-08; it may be loosened later). The mark is on the SDK's own object, so a
    caller that copies a suggestion's principals into a Lens of its own gets past it: keeping a suggestion out of the
    explicit Lens is then the caller's duty. The `ViewLens` is the explicit Lens, then the sources after
    every explicit author and before its `EVERYONE` token if it names one (a view whose sources name the token is
    refused, not thrown: `refused`, `VIEW_NAMES_EVERYONE`, none of its sources added),
    each once and none already explicit, each marked `{ principal, addedBy, place }`; sources
    past the deployment's `maxLensPrincipals` are named in `notAdded`, never dropped unsaid. Plain view uses
    `explicit`. A ViewLens reads only at the view's place and below (an address place is the whole home, as an
    address place has no words; a ViewLens whose address place has words is MISUSE at every check, so the day address
    places gain words this fails loudly): a path or home read outside it is MISUSE
    (listFolder, lookupEntry, resolvePath, openPath from a home, topicItems, topicItemsMerged, tagAt). Where the read
    is at a created folder or an id (a folder link, openFile, openObject, fileVersions, otherLocations, the write
    planners), the SDK can't check cheaply, and keeping the ViewLens to its place is the caller's duty. A ViewLens is
    refused by `loadView`, `loadConfig` (any option), `lensAt`'s and `openHome`'s and `openPath`'s `base`: a source's
    own view is never read, and sources never reach settings or permissions. No SDK call stores it.
  - Every address given (an authority, the reader, a community, an address place) is its author identity at the
    read's block (`Keys.principalFor`: a key account's key principal, a contract's Realm principal), so a Safe or a
    DAO counts as itself; a principal id is used as it is. `placeRefId` gives a place's id. The answer names the value
    and never opens it.
  - **Writing one** (PM 2026-12-09): `planSetting(efs, writer, { place, key, value | release | block }, o?)` plans
    your PROPERTY statement of `key` at `place` (a path of folded words, or an address with `words: []`), for
    `writer.runSequence`. The key is non-empty and never `label:…` (a label is planLabel's); `COMMUNITY_KEY` at an
    address place is MISUSE (its entry is the address itself). Exactly one of: `value` (publish; a `TagTarget`:
    `VIEW_KEY` and `LENS_LIST_KEY` take a file, `COMMUNITY_KEY` and `MAINTAINER_KEY` an address, any other key any
    target; a topic this plan registers counts as existing; MISUSE otherwise), `release:
    true` (take yours back, a value or a block: the level inherits again), or `block: true` ("none here, and don't
    use my parent's", an UNBIND with no target: the readers' `blocked`). A path's missing word pages and path records
    are registered first, parents first, in the same publication (none for a release). REFUSED `UNCHANGED` (you
    already state that value, or already block), `NOT_STATED` (a release where you say nothing) or `TARGET_ABSENT`
    (the value's file, record or topic is not on the chain), each with nothing sent. The review
    (`kind: "efs.settingReview"`) names `action` (`publish`, `release` or `block`), the place and its id, the key and its
    id, the value and the word it states, your statement `before`, `newTopics`, parts, prompts and gas, and a
    `notice` that it is published: public, and permanent. Every part's effect text starts "Publish" and ends
    "(public and permanent)"; a save in progress reads as the journal effect `settings.setting` (place, key, name,
    action, target). A first block where you never stated the key has no measured gas row yet, so it is priced at
    the dearest UNBIND row. `blockAction` is the raw action. Device values are the client's own and never written.
- **Names (files-name/3, contracts 06c8d97 item 101; `checkName`):** 1–255 bytes of strict UTF-8, byte-exact and
  case-sensitive; not starting with `~efs`; not `.` or `..` (the dot segments); no C0 control (tab, LF and CR
  included) or DEL; none of `/ \ # ? % < > " | : * ;` (a pasted link keeps its meaning, and EFS URL syntax keeps its
  delimiters); and from U+0080 no C1 control, U+2028, U+2029 or noncharacter (the scalars text/1 refuses there). That
  is all: a refusal needs a technical reason (James 2026-12-10). So a name may end in `.` or in white space, start with
  white space, and hold direction controls, invisible and format characters, private use and unassigned code points;
  inner spaces, `& ( ) ' , + = ! @ $ [ ] { } ^ ~`, a leading dot or `-` and Windows device names (`con`, `nul.txt`)
  are names. `NameRule` gives the chain's first failed check in its own order: `empty` / `too-long`,
  `reserved-prefix`, `dot-segment`, then from the first byte `reserved-character` (one of the twelve),
  `excluded-character` or `malformed-utf8` (with `at`, the scalar's index). `trailing-dot`, `leading-whitespace` and
  `trailing-whitespace` are gone (the chain admits those names). Copy: "A name can't use # ? % / \ < > " | : * ; or a
  control character, and can't be . or ..". Every row of the contracts' `test/vectors/names.json` is asserted with
  its reason (`test/names.test.ts`).
  - **Nothing normalizes a name.** It is stored as given; two names that differ only in normalization are two names.
    `checkName` reports `nfc` (whether the name is its own NFC) for an app that wants to warn about look-alikes;
    `normalizeName` gives the NFC form for an app that offers it. The SDK never applies it. Both use the SDK's own
    NFC at the chain's pinned Unicode, 18.0.0 (from the vendored fold.json tables), as the word grammar's code 14
    does: the SDK never asks the engine's `String.prototype.normalize` anything the chain decides, and a code point
    the pin doesn't assign stays a starter with no mapping whatever the engine's Unicode.
  - **Showing a name** is the reader's duty, as for any text/1 (docs/design/tags-0.1.md "Showing a stored text"):
    escape it, isolate it, and balance its direction controls in a display-only copy. A name ending in white space or
    holding invisible characters looks like another name: an app that lists names says so where it matters.
  - **Links** (RFC 3986, RFC 3987): `link()`, `wireSegment` and every canonical form are pure ASCII. A name's bytes are
    percent-encoded except the unreserved characters (`A–Z a–z 0–9 - . _ ~`); a space is `%20` wherever it stands,
    and a FINAL `.` is `%2E`, because auto-linkers and chat apps drop a trailing full stop or space from a pasted link.
    `displaySegment` writes the IRI form (RFC 3987 section 2.2): a scalar shows as itself only when it is printable
    ASCII outside the escape set, or a `ucschar` that is neither Default_Ignorable_Code_Point nor White_Space (both
    tables fixed in source, never read from the engine); everything else (controls, C1, U+FFFD and the specials,
    private use, noncharacters, direction controls, zero-width and other invisible characters, variation selectors,
    tag characters, white space) is percent-encoded, and so is a final `.`. Both forms parse back to the exact bytes
    (`parseSegment` decodes once). `test/link-ascii.test.ts` checks that `link()` is ASCII for every valid name of
    the vectors and 4,000 random ones.
- **The fold:** `foldWord` (from `@efs/sdk` and `@efs/sdk/links`) is the ruled word fold, `efs/fold/1` (`FOLD_RULE`;
  docs/design/tags-0.1.md section 2), in force since the re-vendor of contracts 06c8d97: the white-space step
  (trimmed; a run of white space with the underscores touching it becomes one underscore), then NFKC_Casefold at the
  chain's Unicode 18.0.0 (its NFC is the SDK's own, `names/nfc.ts`), then the white-space step again. `École` folds
  to `école`, `Straße` to `strasse`, `My Notes` to `my_notes`; joined emoji, flags and Persian and Indic joiners
  are kept (the emoji release, contracts cc2411b), a joiner out of context is removed; a bidi control, invisible or
  stray tag character refuses (FoldStep refusal). An all-ASCII word folds at once, and so does a word `checkWord`
  admits as it is (`école`, a joined emoji, a flag: it is its own fold). Any other word needs the fold's data, its own
  lazy chunk: `await loadWordFold()` once before a synchronous fold (`foldWord`, `checkStableWord`, `parseLink`,
  `placeId`); before that such a word is MISUSE `FOLD_NOT_LOADED`. Named property keys need the data for **any**
  non-ASCII spelling, even `école`: `namedKeyForm` returns `FOLD_NOT_LOADED` before loading. Exact bytes and role IDs
  never need it. Async reads and planners load it themselves, and a failed load is `FOLD_UNAVAILABLE` (transient;
  UNKNOWN where the result can say so).
  `checkStableWord(word)` is the write guard: a word is stable when it is its own fold (check `not-folded`
  otherwise; only a caller's own fold can make one). A write that adds a statement refuses an unstable word as MISUSE
  with `details: { rule: "not-own-fold", code: "NOT_OWN_FOLD", check, folded }` (named `unstable-until-ruled`,
  code `UNSTABLE`, until 2026-12-11). With the ruled fold no word reaches it: the chain refuses every character the
  fold changes (code 7), so a word it admits is its own fold. Planners and reads fold what was typed and say so
  (`review.place.typed` beside `review.place.words`, and each typed form kept as the word page's `und` label:
  docs/design/tags-0.1.md section 4, "Typed words"); text that cannot be a word is MISUSE with `TypedWordRefusal`
  details (`index`, `rule`, `code`, `typed`, `word`, and `char: { in, index, codePoint }`). It is the
  default fold of the tag planners, the topic reads and `parseLink`, so a typed `Cars/Tesla` opens `cars/tesla` and
  its `canonical` is the folded link. Pass your own `fold` to override it, or `fold: null` to `parseLink` for the
  grammar alone.
- `parseLink(input, { fold? })` returns `{ status: "OK", target: ObjectLink | PathLink | RevisionLink | HomeLink |
  TopicLink, canonical }` or an INVALID result. `{ status: "INVALID", rule: "bad-word", segment, word, detail, code?,
  foldRule? }`: `word` is the refused segment as the link spelled it (percent-decoded, not folded), so a page can say
  which word; it may hold the characters that broke the rule, so show it escaped or isolated. `{ status: "INVALID",
  rule: "bad-name", segment, detail }`: `detail` is the `NameRule`. Any other rule: `{ status: "INVALID", rule,
  segment? }`. For `bad-word`, `code` is the chain's own refusal code (`checkWord`: 1 length, 2 malformed UTF-8, 3 an
  ASCII character other than a–z, 0–9, `-`, `_` and `.`, 4 ends with `.`, 6 address-shaped, 7 a refused character, 9
  starts with `-`, 14 not its own NFC; 5 is unused since the list release), present whenever the word grammar
  refused. `detail` is a
  closed union, `WordDetail` (and `WORD_DETAILS` at runtime), so a message map keyed on it (`Record<WordDetail, …>`)
  makes a rename a type error: `length`, `malformed-utf8`, `slash`, `control`, `forbidden-ascii` (code 3: `~` and every
  other ASCII symbol; letters of other scripts and emoji are not ASCII, and the word rules judge them), `unfolded` (a
  caller's fold left a capital or a space), `trailing-dot`, `leading-dash`, `address-shaped`, `refused-character`,
  `not-nfc` (code 14, new at contracts 06c8d97), `out-of-context` (code 15, new at contracts cc2411b: a joiner or a
  flag's tag character out of context in what the fold produced; the default fold removes a joiner out of context, so
  it reaches 15 only through a caller's own fold), and `fold-refused` when the fold refused the segment (its rule in
  `foldRule`, no `code`; `foldWord` refuses only a bidi control, an invisible or a stray tag character, at
  contracts cc2411b).
  - **A link names only words the chain can hold:** what the fold produced must pass `checkWord`, the chain's whole
    word grammar, so a link never opens a page for a word that can't exist. With the default fold a no-break space
    becomes `_`, a variation selector and a joiner out of context are removed (the word is named without them), a
    joiner in context is kept, and a bidi override or soft hyphen makes the link INVALID (`fold-refused`); a C1
    control, a noncharacter or a backslash survives the fold and makes it INVALID (codes 7, 7, 3).
  - **Grammar only (`fold: null`) applies only the fold-independent rules** (length; a slash, an ASCII control or
    any other ASCII but a–z, A–Z, 0–9, a space, `-`, `_` and `.`; a trailing `.`; a leading `-`; the address
    shape). What the chain refuses in typed text depends on the fold: the fold removes variation selectors and
    joiners out of context, so a typed segment refused by the grammar alone may name a real word once folded. A grammar-only parse has no `words`, and every read and planner folds and checks the word in full before it
    becomes an id: a read by words refuses a word `checkWord` refuses with MISUSE, before any request.
  - **Kinds:** a first segment `~efs` starts a system link (a `~` segment in front of it is an app, above); a first segment that
    is an address (`0x` or `0X` and exactly 40 hex digits) is a home; anything else is a topic (tag model spec §5), a
    first segment such as `0xsplits` or `0x` and 41 hex digits included (the gateway answers those 501, as it does
    every topic path). The shared root has no named link (no
    `~root`), and `~home` is never defined: both are INVALID with rule `reserved-name`.
- **Path links** (`PathLink`, kind `path`): names after an object id are a path from that folder. It is its own
  kind, never an object link with names, so a router that only opens objects can't open the folder in place of the
  entry the link names. Without names the link is an object link, and `link()` refuses a path link with none. The
  string can't say whether the id is a folder, so the reader decides. `openPath(efs, link, { reader?, base?, lens?, declineSuggested? })` in
  `@efs/sdk/files` does it, so no client can open a file id that has names, or leave the creator out of the Lens:
  1. `openObject(efs, link.folder)`;
  2. on FOLDER, `resolvePath(efs, { from: open.folder, segments: link.names }, { lens })`, with `lens` the caller's
     `lens` option, used as it is (for example `acceptSuggestedLens(link.suggested)` once the reader accepts the
     sender's view; with `reader` or `base` it is MISUSE), else `efs.lens.place({ reader, owner: open.folder.owner,
     base })` (the reader, then the folder's creator, then `base`, by default the client's default Lens). The link's
     suggestion is never used on its own, and never dropped without a word (PM 2026-12-08): a link that carries
     `suggested` with neither `lens` nor `declineSuggested: true` is MISUSE naming both choices;
  3. any other answer, a file included, makes the link INVALID: a file has no names below it.

  A parsed link is not a parent: `listFolder`, `lookupEntry` and `resolvePath` refuse a parent that carries
  `suggested` or a link's names (a HomeLink is shaped like a home, and would be listed without its names or its
  suggestion), and `openFile` refuses a target that carries `suggested`. A parse is the same whether or not the
  caller keeps the suggestion.

  A revision link takes no names (rule `bad-id`). The app links and the web3:// gateway share this grammar
  (planning D12). One trailing "/" is ignored, an empty segment is refused, and each segment is percent-decoded once
  before folding. Home and topic segments are written in the canonical wire form (RFC 3986, uppercase %HH).
- **The fold is the caller's to override**: `fold(segment)` (by default `foldWord`, `efs/fold/1`) returns the word or
  the rule it breaks. Without a fold, a topic parses with `segments` only and no `words`, and its `canonical` keeps the
  typed form (don't redirect on it). Either way the fold-independent word rules apply: 1–255 bytes, no `/`, no
  control, not `.` or `..`, no leading `~`, not address-shaped. The folded word is checked again, including for
  space and `A–Z`. Vectors: `packages/sdk/test/vectors/links.json`.
- `link()` formats home links from the address and names, and topic links from folded `words` (MISUSE for anything
  the grammar refuses).
- **Lens** (naming review §6): object, path, home, topic and place links carry one, as the leading `@` segment (or
  v1's `?lenses=`; revision links never do). Its value is an ordered,
  comma-separated list of 1 to 64 principals without duplicates. An account (key principal) is written as its
  20-byte address and any other principal as its 32-byte id. `target.suggested` is the sender's suggested view
  (`SuggestedLens`, above), a Lens only through `acceptSuggestedLens`. Names such
  as `alice.eth` are INVALID with rule `lens-name-unsupported` in 0.1. A revision link with a Lens or a param is
  INVALID with rule `unsupported-parameter`.
- **Routes** are `#/r/<realm>/<link>`. `<realm>` is either an app-configured alias (`sepolia`, `local-1`: lowercase
  letters, digits and hyphens, resolved by the app) or the full form `eip155:<chainId>/0x<ledger>`, which apps
  always accept. In the full form `<ledger>` is the deployment's ledger proxy, the "core" in
  `realmOrigin(genesisChainId, core, realmSalt)`. One ledger is one Realm, so links carry no realm id.
  `formatRealm({ chainId, ledger })` writes the full form, and `splitRealm(path)` takes the realm off the front of
  a route. It returns `{ status: "FULL", realm, canonical, rest }`, `{ status: "ALIAS", alias, rest }` or
  `{ status: "INVALID", rule }`, and `rest` is passed to `parseLink`. A colon always means a chain namespace, and
  only `eip155` is supported. Apps cross-check a full-form realm against the deployment document they fetch.

## 5. Files reader (`@efs/sdk/files`)

What ships is the free functions in the subsections below, and every export is in the index at the end of this file.
The original sketch of this section (a `FilesReader` member on the client, `history`, `placements`, `pathsOf`,
`changedSince`, `listAll`, `ResultStore` and more) was never built as written; it is kept, for its history, in the
appendix "[The original files-reader sketch](#appendix-the-original-files-reader-sketch-never-built-as-written)".
v1-parity.md lists the gaps.

### Everyone's versions of a file (`fileVersions`, 0.1)

`fileVersions(efs, { kind: "file", subject }, { lens?, cursor?, limit?, includeRemoved? })` reads, at one block, every
author's version of a file from the contracts' `head-authors` list (contracts 04526b1 item 49; tag model spec §3.9).
The list holds one entry per author's FIRST HEAD statement of either sign, in order: creating the file, saving one's
own version of another's, or a first "not this". Anyone can add an entry with one HEAD statement, so it is a public
tier. The result has four parts:

- **`decision`**: what the file shows under the Lens, from the same LensReader walk `openFile` uses. The first Lens
  author with a BOUND or MASKED head decides; UNSET and RELEASED heads fall through. `{ kind: "version", author,
  revision, lensIndex }`; `{ kind: "hidden", author, lensIndex }` (a Lens author's MASKED head, their own version
  hidden or a lone "not this": "hidden for you by" them); `{ kind: "none" }`; `{ kind: "unknown", reason }` (a head
  that couldn't be read, never shown as "none"). Pass the Lens the file was actually opened under, an app's fallback
  Lens included ("you, then its creator, then that Lens"): only then is `decision` what the file view shows.
- **`lens`**: each Lens author's own version, in Lens order, with `lensIndex`. These are kernel reads, exact whatever
  the list's coverage. A Lens author never listed: one with no head, or one who only ever said "not this".
- **`creator`**: the creator's version (the subject's CREATE principal, never list position), when the creator is not
  in the Lens. A view shows it after the Lens tier and before the public tier.
- **`public`**: everyone else, newest first author first (by first HEAD statement: an edit writes nothing to the
  list, so "most recently edited" can't be read from it). Lens authors and a creator shown apart are skipped.
  `{ status: "UNKNOWN", reason }` unless the index vouches for the list (coverage COMPLETE): then there are no rows
  and no counts, never "no other versions" or "1 version". Otherwise `{ status: "PRESENT", rows, total, live, count,
  scanned, changed, next? }`:
  - `live` is everyone's standing versions, the "N versions" a view shows. `count` is the authors who ever made a
    HEAD statement on the file, of either sign: never a count of versions, and nothing should be derived from
    `count − live`, which mixes lone noes, hidden and removed versions, and which anyone can raise cheaply.
  - `total` is the standing public versions: `live` less the Lens authors' and the shown creator's standing ones.
  - Paging is by absolute list position: each call scans at most `limit` entries (1 to `MAX_VERSIONS_PAGE`, 150, the
    default) from the cursor's position toward the list's start, so appends never shift a page. Lone noes and
    removed versions are filtered after the read, so a page can be short or empty while `next` is set: only a
    missing `next` is the end. The scan ends early once every standing public version has been returned, unless
    `includeRemoved` is set (removed versions can lie further back) or the list moved since the first page.
  - A page reads its entries' heads in calls of at most `limits.maxReadIds` (64) entries, in one batch at the one
    block. Those calls are within the deployment document's limits, so an endpoint that refuses one for its size is
    at fault and the read moves to the next endpoint. If every endpoint that answered the read refuses (at least
    one; an endpoint on the wrong chain, unreachable or without the block never answered it), the document's limits
    don't match the chain: the read is `UNKNOWN` with `LIMITS_MISMATCH` (`retry: "never"`), after one attempt per
    endpoint. With one endpoint, "never" means that endpoint never will. A document whose `maxReadIds` is below 64
    is refused at createEfs (this SDK reads some lists in fixed chunks of 64).
  - `changed`: the list's `count` or `live` differs from the first page's (the cursor carries them): the scan
    carries on, and the view can offer a refresh. A remove and a restore that cancel out are not seen.
  - The cursor also carries the lowest entry the pages so far returned (`lowest`): a later page's entries must all
    be lower, so an endpoint that serves an entry twice across pages is refused (it would count twice toward
    `total`); every slice must strictly increase.
- **Authors** here, as in every result, are PrincipalIds: a key principal is its account's address padded to 32
  bytes. `addressOf(author)` (`@efs/sdk`) gives the address back (null for a contract principal, a hash that can't be
  reversed; `efs.lens.addressesOf` looks those up), `efs.lens.principalOf(address)` makes one to compare with, and `efs.lens.displayOf(author)` is what to
  show.
- **Rows**: `{ author, state: "PRESENT", revision, creator }` for a standing version; with `includeRemoved`, also `{
  author, state: "MASKED" | "RELEASED", creator }` for a version hidden or taken back, with no revision (its head
  names none; no history is read per row). An author who only ever said "not this" (targetKind 0) is never a row.
- `ABSENT_PROVEN`: the subject was never created. `UNKNOWN`: the deployment isn't verified, every endpoint is behind
  (`BEHIND`), or the reads failed. A cursor for another file, Lens or `includeRemoved` setting is MISUSE.

### Reading by path (`readPath`, `readText`, `readJson`, 0.1)

`readPath(efs, path, { from?, lens?, maxSegments?, maxBytes?, allowOrigins?, otherLocations?, otherLocationsScan? })` resolves the names
(`resolvePath`), opens what they name (`openFile`, at a block no older than the path's) and reads its bytes
(`readBytes`), in one call. `path` is `"/a/b.txt"`, `"a/b.txt"` or `["a", "b.txt"]`: names are split on "/" and taken
as written, with no percent-decoding. A path that is not a string or a list of strings, an empty name (`"a//b"`, a
trailing "/") or no names is MISUSE.

- **It never throws for what it reads.** The answer is `VERIFIED { bytes, file, path, read }`, or the first step that
  did not succeed, as `stage` with that step's own status and result: `stage: "path"` with resolvePath's status
  (`ABSENT_PROVEN`, `MASKED`, `NOT_A_FOLDER`, `INVALID`, `UNKNOWN`) or `NOT_A_FILE` when the path ends at a folder;
  `stage: "open"` with openFile's status and `open`; `stage: "bytes"` with readBytes' grade and `read`.
- **`from`** defaults to the seeded Directory (`deployment.root`). Pass `from: { kind: "root" }` for the shared root.
- **The Lens.** With no `lens`, the path is resolved and the file opened under the client's default Lens, exactly as
  resolvePath and openFile do on their own. readPath has no default of its own, so when the default changes (an
  Everyone Lens, for example), it changes there, in one place. When the file's own location fails, the other
  locations `readBytes` tries are ordered by the client's default Lens, as `readBytes` always orders them, not by
  `lens`.
- **`maxBytes`** reaches `readBytes`: a larger file is `UNAVAILABLE` `TOO_LARGE` at `stage: "bytes"`, never read.
- **`readText`** decodes the verified bytes as UTF-8 with a fatal decoder, after removing one leading byte order mark
  (EF BB BF; a second stays in the text): `VERIFIED { text }`, or `NOT_TEXT` (`stage: "decode"`, with the bytes),
  never replacement characters.
- **`readJson`** parses that text (`JSON.parse`): `VERIFIED { text, value }`, `NOT_JSON` (`stage: "decode"`, with the
  text) or `NOT_TEXT`.

### Adopting a revision (`planAdoptRevision`, 0.1)

`planAdoptRevision(efs, writer, { file, revision, lens? }, opts?)` in `@efs/sdk/files` plans making an existing
revision of a file your version of it, publishing nothing: one `BIND(HEAD, file, 0 → revision)` with a
compare-and-swap on your own HEAD binding, in one part. The revision may be anyone's: another author's ("use A's
version"), or an earlier one of your own (going back); current or not. `revision` is a record id, as a `fileVersions`
row's `revision`, a `revisionHistory` entry's or an `OpenedFile`'s gives it. `lens` only sets `review.visibleInLens`.
Planning reads the chain at one basis and never calls the wallet.

```ts
type AdoptPlanResult =
  | { status: "PLANNED"; parts: SequencePartInput[]; review: AdoptReview; basis } // one part: runSequence(parts)
  | { status: "UNCHANGED"; head: RevisionRef; basis }       // your HEAD already names it: nothing to save
  | { status: "NOT_A_REVISION"; reason; basis }             // no such record, or not a revision of this file
  | { status: "UNKNOWN"; reason; basis? };                  // the chain could not be read: nothing decided
```
- **No protocol change:** the kernel admits the bind when the target record exists, and the files validator's HEAD law
  when it is a files-root/1 or files-child/1 whose file word is this file; neither asks who published it. Planning
  checks both first, reading the revision as `openFile` does at the same block as your HEAD, so a record of another
  file, a record that is no revision, or no record at all is NOT_A_REVISION before anything is signed (`reason.detail`
  says which; a revision this SDK cannot open, such as encrypted content, is refused the same way).
- **Never a silent overwrite:** the bind carries your HEAD binding's revision as `expectedRevision`, and a guarding
  writer also guards your HEAD (`review.chainChecked`); if your HEAD moves first, `runSequence` reports STALE
  (`E_CAS`, or `E_READSET_STALE` when guarded) and nothing changed: plan again.
- **`review`:** `file`, `revision`, `revisionPublisher` (who first published it; equal to `author` when you go back to
  your own), `author` (the writer's principal), `expectedRevision`, `previous` (the revision your HEAD shows now; null
  when none, hidden or taken back), `gas { perPart, schedule }` (as an edit's), `chainChecked` and `visibleInLens`
  (false when the Lens leaves you out or an earlier author in it has bound or hidden this HEAD: the save still lands,
  but that view keeps showing theirs; advisory: read at planning and not guarded). The part's effect is `files.adopt`
  (SequenceEffect `{ kind: "files.adopt", file, revision }`, holding new saves of the file as an edit does).
- **After it lands:** views through your HEAD read `author` = you and `revisionPublisher` = whoever first published
  the revision.

### Who published a revision (`revisionPublisher`, 0.1)

Every `OpenedFile`, and every PRESENT row of `fileVersions` (`lens`, `creator`, `public.rows`), carries
`revisionPublisher`: the principal that first published the revision record, read at the same block as the rest of
the read. It is not `author`, which is whose HEAD decided the view. The two differ once someone adopts another's
revision (their HEAD names it, nothing is republished): show "A's version, chosen by B". They are equal for an
ordinary edit and for a revert to your own revision.

- **First, not latest or live:** neither REUSE, another PUBLISH of identical content, nor withdrawal of the
  original occurrence changes the first publisher. The record id commits to type and body, not to credit.
  At one pinned block the SDK checks the first admission from `LedgerReads.record` or `recordHeader` against
  `LedgerViews.records` and requires a PUBLISH of that id. It checks the admission's exact leaf in the publication's
  range and the range against the pin, then looks up the publisher and nonce with `LedgerReads.publicationAt`:
  both publication number and intent digest must agree. For supported non-imported proofs it also derives the
  principal from the stored author (a key, or a Realm contract for native publications). These are consistency
  checks on one endpoint's answers, not proof against a fabricated but internally consistent history.
- **Cost:** a cold open adds three sequential stages: `records` alongside `LedgerReads.admission`, then
  `LedgerReads.evidence`, then `publicationAt` (four contract calls). A cached body has no first admission, so
  a warm open adds a preceding `recordHeader` stage. `fileVersions` and `revisionHistory` batch the same four
  stages across the page. Each `records` call takes at most `limits.maxReadIds` ids; the transport can split
  batches further. No occurrence scan, optional index or cross-block cache of first admissions is needed.
- **Never a fallback:** a publisher that can't be read fails the read like any other (`UNKNOWN`, with the reason);
  the field is never dropped or copied from `author`.

### Who stands behind a revision (`revisionAuthorship`, 0.1)

`revisionAuthorship(efs, revisions)` (PM 2026-12-08, section 8 recommendation 1) labels each revision from the
evidence row of the publication that first published it (the publisher's, not a later adopter's), one row per revision
in order, all at one basis in five stages after pinning (the four publisher stages above, then
`LedgerReads.describe` for the domain separator):

- `"signed"`: signed by the author. A signed-lane row (verifier profile 1, an EOA) kept in state, and the SDK itself
  rebuilds the Intent, checks the stored intent digest and recovers the author's key from the EIP-712 signing digest
  (low s, v 27 or 28, the author's key principal = the row's principal), so a copy on another chain can show it.
  `submitter` may be anyone.
- `"this-chain"`: sent by the author, this chain only (the native lane). `submitter` is the author (the chain keeps
  none for a native row).
- `"unknown"`, with `why`: `"log-only"` (a guarded signed row: its read-set preimage lives only in logs, so contracts
  design §7.4 grades its portability UNKNOWN even though the signature recovers), `"unverified"` (the row does not
  recover to its author, which the chain never admits: an endpoint is wrong, and a label is never raised on its word),
  `"verifier"` (ERC-1271 and reserved profiles) or `"imported"` (not designed yet).

A read that fails is UNKNOWN for the whole call (`status`), never a label. The row commits to the publication's
actions by hash only; checking that the revision's PUBLISH is among them needs the transaction or the logs, which 0.1
does not read. No deployment enables the signed lane yet (capability SIGNED_SECP256K1 needs an activation), so every
live row today reads `"this-chain"`; the tests serve signed rows signed over the chain's own `signingDigest`.

### A revision's history (`revisionHistory`, 0.1)

`OpenedFile.parent` is the revision an edit was made from (the parent word of a files-child/1 record); a file's first
revision (files-root/1) has none. `revisionHistory(efs, { kind: "revision", recordId, file? }, { max? })` follows those
links from one revision back to the file's first, newest first, every revision read at one block on one endpoint:

- **One parent chain.** It is that revision's line, not the file's whole history: other authors' edits of the same base
  are siblings, not ancestors, and are not listed. `fileVersions` lists every author's version.
- **`revisions`**: `OpenedFile`s, opened as `openFile` opens a revision link, so `author` is null (no HEAD decided
  them); each `revisionPublisher` is who first published it, batched across the page.
- **`coverage`**: `{ state: "COMPLETE" }` when the walk reached the first revision; `{ state: "PARTIAL", why:
  "MORE_PAGES" }` when it read `max` revisions (default 32, at most `MAX_HISTORY_PAGE`, 100: a bound per call, not on
  the history; pass `next` to continue) and there is an older one, named by `next`, a `RevisionRef` to pass back to
  continue; or `{ state: "PARTIAL", why: "UNREADABLE", revision, reason }` (below), with no `next`. The same shape as
  FolderCoverage.
- **Never cut short by a broken link.** The chain admits an edit only when its parent is an existing revision of the
  same file (FilesChildRule: `parent == refs[0]`, the parent's file word), so every parent exists at the block its
  child was read at, and a missing parent is the endpoint's fault, never the data's. A parent an endpoint answers
  absent, or as another file's, moves the walk to the next endpoint, and the result is `UNKNOWN` (`RPC_ERROR`) when
  none reads it.
- **A parent 0.1 can't open stops the page.** A parent that exists but whose descriptor 0.1 can't read (encrypted
  content, a descriptor Type this client doesn't know) is the data's: the page ends there, PARTIAL "UNREADABLE" with
  that `revision` and its `reason` (retry "never"). The revisions listed are real; older ones are not read.
- `revisionOf(opened)` makes the start from an `OpenedFile`. A start that is not a `RevisionRef` (a bare revision id,
  an open result) is MISUSE, as is `max` outside 1 to `MAX_HISTORY_PAGE`, or not a whole number.
- The start revision itself answers as `openFile` would: `ABSENT_PROVEN` when no record has the id, `INVALID` when it
  is not a revision of `file`, `UNKNOWN` when the deployment isn't verified or the reads failed.

### Gateway policy and publisher locations (0.1)

The default `gateways.allowSchemes` is `["ipfs", "ar", "bzz", "data", "web3"]`: a publisher's `https://` location is
fetched only when the app allows it. The reason is that the author chose that server, and it sees the reader's IP
address.
- **The gateway lists (`ipfs`, `arweave`, `swarm`) are the app's own configuration**, none by default, checked once at
  `createEfs` (MISUSE naming the list and index, never the entry): each entry is an http(s) origin, optionally with a
  path prefix, with no credentials, query or fragment, normalized (`efs.gateways` holds the normalized lists). Plain
  http needs `allowInsecureHttp` unless the host is private or loopback (a node on the app's own machine or network,
  such as a local Bee at `http://localhost:1633`). A named gateway needs neither `allowInsecureHttp` for a local node
  nor `allowPrivateHosts`: those two govern only the locations records name, so naming a local node never lets a
  stranger's record make the reader probe its network.
- No external read sends cookies (`credentials: "omit"`).
- **Redirects:** a hop that stays on a configured gateway (its scheme, port, host or a subdomain) keeps that trust;
  any other hop is a location of its own (its scheme in `allowSchemes`, or its origin granted for the call; its host
  checked). bzz:// follows none, and a stranger's location (below) follows no hop off its gateway (in browsers,
  `redirect: "error"`).
- **Timeouts:** `gateways.timeoutMs` per attempt; a timed-out request is aborted, never left downloading. A body is
  never read past the file's size.
- `gateways.allowSchemes` including `"https"` allows such locations for the whole client.
- `allowOrigins: ["https://host[:port]"]` on `readBytes`, `readRange`, `fileChunks`, `streamFile`,
  `streamUnverified` and `unverifiedChunks` allows exact origins for one call. A fetch allowed that way never
  follows a redirect to another origin (each hop is checked outside browsers; `redirect: "error"` in browsers).
  Entries with a path, credentials, http (without `allowInsecureHttp`) or a private host (without
  `allowPrivateHosts`) are MISUSE.
- Blocked locations: `blockedOrigins` lists the origins `allowOrigins` can unblock, and `reason.detail` names every
  blocked location with the option that would allow it (`allowOrigins`, `gateways.allowSchemes`,
  `gateways.allowInsecureHttp`, `gateways.allowPrivateHosts`; credentials never). Stream failures carry the same
  `blockedOrigins`.

### web3:// locations (0.1)

`web3://0x<address>[:<chainId>]/<path>[?query]` locations (ERC-6860) are read through the client's own RPC endpoints,
so no new party sees the reader, and `web3` is in the default `allowSchemes`.
- The contract must answer `resolveMode()` with "5219" (ERC-6944). The SDK calls the standard ERC-5219
  `request(resource, params)` and decodes the body slot as bytes, so binary content survives. It follows ERC-7617
  `web3-next-chunk` until the header is absent. Header names are matched case-insensitively.
- One read runs on one endpoint at one block. It stops early when `Content-Length` (the whole file's length on every
  chunk) disagrees with the file, when the body runs past the file or `maxBytes`, or when a chunk makes no
  progress. A 307's `Location` is tried next, planned through the same gateway policy (at most 5 hops). Any status
  other than 200 or 307 is a failure of that location, and a reverting call is a fault of the call, never "not
  found".
- The whole body is verified against the file's sha256 before any byte is emitted, as for every external location.
- Unsupported in 0.1, reported as UNSUPPORTED_LOCATOR with a reason: names (ENS), a userinfo "from" address,
  contracts in manual mode, and other chains (the client has endpoints for its own chain only).
- Fixtures: `bytes-web3-verified`, `bytes-web3-own-locator` (the seed's remote.txt at its own locator,
  `web3://<gateway>:<chainId>/~efs/v/<revision>`, since efs-fixture-seed/6), `bytes-web3-no-contract` (the same
  file at a locator naming the zero address, other locations off), and `bytes-external-unsupported` (web3:// on
  another chain).

### Carriers: IPFS, Arweave, Swarm (0.1)

`ipfs://`, `ar://` and `bzz://` are one adapter each (`src/content/carriers.ts`), with the same policy and the same
conformance suite (`test/carriers.test.ts`: grammar, canonical spelling, URL building, no-gateway, fail-over on a
wrong answer, the MISMATCH and UNAVAILABLE grades, bounds, redirects, no cookies). A carrier reached by a URI that
does not exist yet is one more adapter and one more `GatewayConfig` list.
- **The file's identity is the record's length and sha256**, never a carrier's id. A Swarm reference is a manifest's
  address (it changes with the file's name and media type), a CID changes with the chunker, an Arweave id is the hash
  of a signature. Every external read is checked against the length and sha256 before a byte is returned.
- **An Arweave id has four spellings**: 32 bytes in 43 base64url characters is 258 bits, so the last character's two
  low bits are free (`…U`, `…V`, `…W` and `…X` decode to the same id). The chain takes each as its own record; the SDK
  writes and fetches the one with those bits 0, as the encoder writes it, so it never publishes a second record for
  one location, and a read lists records that spell one location differently once.
- **Swarm reads:** `GET <bee>/bzz/<64-hex root>/<path>` from `gateways.swarm`, in order. No redirect is followed (Bee
  answers the slash form; a 3xx is a failed attempt and the next Bee is tried). Until the app names a Bee, a bzz://
  read is POLICY_BLOCKED, rule "no-gateway", advice naming `gateways.swarm`.
- **What checkLocator refuses, and why** (`rule`, for the app to word):
  - `"encrypted-reference"`: a decryption key may be in it (MALFORMED). The v1 SDK's rule (ADR-0021), so the
    ecosystem has one: any token of the percent-decoded locator (a host label, path segment or query value) holding
    128 or more hex digits, in any scheme but `data:`, so `https://<gateway>/bzz/<128 hex>/`, a subdomain gateway, a
    query parameter and `bzz://` alike. Deliberately broad: a published key can never be withdrawn, so an unrelated
    128-hex token (a SHA-512 file name) is refused too. Refused before planning, never fetched or followed (a
    redirect to one included), and never repeated in a check, detail, attempt, error or opened file (an opened file
    whose on-chain locator is one has no `uri`).
  - `"mutable-name"`: `bzz://site.eth` and other names, which can be pointed elsewhere later (UNSUPPORTED_LOCATOR).
  - `"bad-id"`, `"bad-path"` (MALFORMED), for ipfs:// and ar:// too.
  - `"not-publishable"` (MALFORMED): readable, but never a spelling a writer publishes: a fragment, a web3:// with no
    chain id or a name, or longer than 2,048 bytes in its one spelling. `checkLocator` refuses exactly what the
    planners refuse.
- **Feeds can't be told from roots by their spelling** (both 64 hex). A moved feed is a digest MISMATCH, never
  content. `checkRetrieval` refuses a location any Bee marks as served through a feed (`Swarm-Feed-Index`), so a
  planner never publishes one (MUTABLE); a whole-file read that verifies is still served. In a browser the Bee must
  allow the app's origin (CORS) and expose `Swarm-Feed-Index`, or the mark can't be seen.
- **One spelling per location** (`canonicalLocator`, contracts `efs/locators/1`): the chain folds nothing, so planners
  publish one spelling and the same location of the same bytes is always one record. The scheme in lowercase, no
  fragment; a path's bytes outside `A-Z a-z 0-9 - . _ ~` as `%XX` in uppercase; Swarm `bzz://<64 lowercase hex>/`
  then the path; IPFS a CIDv1 in lowercase base32 (any base this SDK reads converted, a `Qm…` CIDv0 too) with nothing
  after a bare CID; Arweave the id as issued; web3:// a lowercase address and the chain id always written (a web3://
  with no chain id or a name is MISUSE for a writer); https a lowercase host, the rest as given. The media type is
  written in one spelling too (`normalizeMediaType`: `text/html; charset=utf-8`). Readers accept every admitted
  spelling.
- **Streams:** `streamUnverified` / `unverifiedChunks` never emit bzz:// bytes before they verify (decision D4): a
  root can turn out to be a feed, so Swarm content is read whole within `gateways.maxBytes` (`timeoutMs` between
  chunks), checked, then emitted. It never uses other locations.

### Other locations of the same bytes (the digest list, 0.1)

A revision names ONE descriptor. Every `files-content/1` and `files-external/1` record is also filed, at its first
admission, in the digest list of its sha256 (index family 15, `DeploymentInfo.index.digestFamily`), whoever published
it. When the revision's own location fails (blocked, unreachable, wrong bytes), a whole-file read (`readBytes`,
`readRange` of an external file, `fileChunks`) reads that list once and tries the other locations, each checked
against the file's length and sha256:
1. on-chain copies (`files-content/1` chunks or spans, read through the client's own RPC: no third party sees it);
2. locations published by the file's author, then by the client's default Lens (in Lens order), then by anyone else,
   each oldest first; a location whose every publication was withdrawn (occurrences 0) last;
3. from an author outside the Lens, only a location resolved through the app's own gateways (ipfs://, ar://, bzz://),
   never an https, http, data or web3 one: following a stranger's server tells it who is reading;
   A location is listed once, at its best place, by its one spelling (`canonicalLocator`): records that spell one
   location differently (an Arweave id's free bits, a CID's base) are one, and one the revision already names in
   another spelling is left out;
4. `otherLocationsScan` list entries (default 32, `MAX_SIBLINGS`; a whole number of at least 1, no fixed most): the
   whole list when it holds no more, else the oldest ceil(scan / 2) and the newest floor(scan / 2) (anyone can
   append entries for a public sha256); a list the index does not vouch for, or one that cannot be read, means "nothing more to try",
   never "no other location" (a failed list read is an attempt named `digest-list`; a partial one is noted in the
   failure's `reason.detail`);
5. six timeouts in all for the whole pass.

- **They never change how a read fails:** when nothing verifies, the grade and reason come from the revision's own
  locations alone. A stranger's wrong bytes never make the file MISMATCH, and an unreachable one never hides the
  option that would unblock the file's own location (POLICY_BLOCKED "name a gateway with gateways.swarm").
- **Which one served it:** `location.other.publisher` is set when the bytes came from another location, with its
  `descriptor` (the location record) and `uri`.
- **Cost:** only when the own location fails, a few batched RPC reads (the list, then each entry's admission,
  publisher and record), then those locations. `otherLocations: false` (BytesOpts) reads the revision's own location
  only.
- **Listing them (F2):** `otherLocations(efs, file, { lens?, atLeast?, scan? })` reads the same list as its own read, for
  an app that shows "also at": PRESENT with `locations` (each `{ location, publisher, onLedger?, stranger?,
  withdrawn? }`) in the order a whole-file read tries them, under `lens` (default: the client's default Lens, the one
  `readBytes` orders by), with `coverage`, `basis` and `evidence`. Not listed: the file's own locations, a location an
  outside author published that is not a carrier locator, and a record no read could use (encrypted, remote-only,
  another length). A location whose every publication was withdrawn is listed last with `withdrawn: true`, only
  because a whole-file read may still try it. `coverage` has FolderCoverage's shape: COMPLETE; PARTIAL with `why`
  INDEX_PARTIAL (the index cannot vouch for the whole list) or LIMIT `{ listed, oldest, newest }` (more entries than
  `scan`, default `MAX_SIBLINGS`: the oldest and the newest were read; there is no `next`, raise `scan` for more); or UNKNOWN with a `reason` (the index does not vouch yet). The
  index's word comes first: a list it does not vouch for is UNKNOWN or INDEX_PARTIAL, however long. **Not COMPLETE
  never means "no other location."** The statuses: PRESENT; INVALID when the deployment keeps no digest list (or every
  endpoint names another live index); UNKNOWN when the deployment isn't verified or no endpoint gave a reply that
  keeps the chain's rules. An endpoint that drops or swaps an entry (an admitted record it calls absent, a record of
  another digest) is skipped for the next: never a shorter list. Pass `atLeast` (a save's `visibleAt`) to read your
  own `planAddLocation` back.

Every location still goes through the gateway policy. A file whose descriptor is a remote-only `files-content/1`
(no location of its own) is read the same way. `planAddLocation` publishes another location (below).

### Publishing an external location (0.1)

- **Read before planning** (decision D1): `planCreateFile`, `planEditFile` and `planAddLocation` read an external
  location through the client's gateway policy and plan only when it serves exactly the claimed length and sha256.
  Otherwise the result is `LOCATION_UNVERIFIED` with the check (`CreateFilePlanResult`, `EditPlanResult`,
  `AddLocationPlanResult`), and nothing is planned. "Check again" is planning again (one read each time).
  `allowOrigins` in the planner's options lets an https location the client's policy blocks be read for the check.
  For a Swarm upload, list the Bee you uploaded to in `gateways.swarm`, or the check reads only other Bees, which may
  not have the chunks yet. `verify: false` in the content skips the read (for bytes uploaded after the record lands);
  the record may then name a location nobody can read. The reviews name the locator as published (`review.locator`).
- **`checkRetrieval(efs, { locator, length, sha256 })`** is that check, for an app that wants to show it: this one
  location as a reader would read it (its canonical spelling), no cache, no other locations, the body hashed as it
  streams (never held, so a large file can be checked). Statuses: VERIFIED, MISMATCH, UNAVAILABLE, POLICY_BLOCKED
  (with the option that would allow it), UNSUPPORTED_LOCATOR, MUTABLE (a Swarm feed).
- **`planAddLocation(efs, writer, { content, mediaType? })`** plans one `files-external/1` record (and the empty chunk
  every external descriptor references), no bind: another location for bytes any file may already name. Anyone may
  publish one; readers order it by who published it (above). The same location with another media type is another
  record. A location already on chain is not refused: publishing it again is a later publication of its record (a
  PUBLISH again; no planner makes a REUSE), which `planWithdrawLocation` can't withdraw. So the record is read first,
  at one basis (`basis` on PLANNED): when its first publication is yours and withdrawn, the review carries `notice:
  { code: "WITHDRAWN_BEFORE", text: "You withdrew this location before. Adding it again can't be withdrawn later." }`,
  for the app to show before signing; otherwise there is no `notice`. A lone endpoint that says the record is absent,
  or its first publication live, leaves the notice out: that can't be caught over eth_call. A read that fails is
  UNKNOWN. Its save's effect is `files.addLocation` (SequenceEffect `{ kind: "files.addLocation", descriptor,
  locator, sha256, size }`): what the person signs, checked by the signed-equals-reviewed suite.
- **`planWithdrawLocation(efs, writer, { descriptor } | { admission })`** plans one WITHDRAW of your first
  publication of a location: the `files-external/1` record by its id (`descriptor`, as planAddLocation's review names
  it), or the admission that published it (`admission`, a bigint ordinal). Exactly one, or MISUSE before any read
  (also a malformed id, or an ordinal outside 1 to 2^64 − 1). Nothing is erased: the record stays on chain. The
  review (`"efs.withdrawLocationReview"`) names the `descriptor`, the `admission` withdrawn, the `scheme`, the
  `locator` (absent when it may never be shown), `size`, `sha256`, `mediaType`, and `keptListedBy`: how many other
  live publications of the record remain (anyone's, a later one of yours included). Above 0, `otherLocations` still
  lists the location as live; at 0 it lists it last with `withdrawn: true`. A refusal is `status: "REFUSED"` with one
  `code`, a `detail` in words, and the `descriptor`, `admission` and (NOT_YOURS) `publisher` it is about:
  NOT_A_LOCATION (no such record or admission, another Type's record, or an admission that is not a PUBLISH or REUSE
  of a location), NOT_YOURS (someone else published that admission), NOT_FIRST_PUBLISHER (the record's first
  admission isn't yours, or the admission asked for isn't the record's first: a REUSE, or a PUBLISH of it again;
  `admission` is the record's first, N) or ALREADY_WITHDRAWN. NOT_FIRST_PUBLISHER's detail is the sentence that is
  true for the writer: "you didn't publish this location first; if you reused it, removing a reuse isn't supported
  yet" when someone else published it first; "That's a later publication of yours; withdraw your first one
  (admission N)." when the first is the writer's and live; "That's a later publication of yours; your first one
  (admission N) is already withdrawn, and withdrawing a later one isn't supported yet." when it is the writer's and
  withdrawn. No planner makes a REUSE: `planAddLocation` of a location already on chain is another PUBLISH of its
  record, and a REUSE comes only from raw actions (`writer.planActions`). Every read is at one basis, and who
  published is checked against the ledger's own publication index (`publicationAt` must name the publication back),
  so an endpoint that lies about it, or contradicts the chain's rules, is skipped for the next; with none left the
  result is UNKNOWN, never a plan or a refusal. A lie that contradicts nothing it also served (a record or admission
  said to be absent, or a row said to be withdrawn) can't be caught over eth_call: it gives a wrong refusal
  (NOT_A_LOCATION or ALREADY_WITHDRAWN), and planning again may reach an honest endpoint. Pass `atLeast` (the add's
  `visibleAt`) to withdraw a location you just published. Once withdrawn, publishing the same location again is a
  later publication of the record, which this planner can't take back yet (`planAddLocation`'s review says so first:
  WITHDRAWN_BEFORE). Its save's effect is `files.withdrawLocation` (SequenceEffect `{ kind:
  "files.withdrawLocation", descriptor, admission, sha256, size, locator? }`, `admission` a decimal string).
- **`uploadToSwarm({ endpoint, bytes, name?, contentType?, postageBatchId? })`** (`@efs/sdk/swarm`) sends `POST
  <endpoint>/bzz?name=…` to the app's own Bee. Its result is `{ kind: "efs.swarmUpload", status }`: UPLOADED
  (`reference`, `locator` in its canonical spelling, and `length` and `sha256` computed from the bytes), REFUSED (a
  4xx, `httpStatus`: for example no usable batch), UNAVAILABLE (no answer, a timeout, a 5xx or 429) or BAD_ANSWER.
  No cookies, no redirects, no tokens, never encryption; a 128-hex answer is refused unrepeated; one deadline
  (`timeoutMs`, default 120 s) after which the request is aborted. The endpoint follows the gateway rule. The bytes are
  held in memory (a streaming upload is a follow-up). `swarmStamp({ endpoint, batchId })` reads a postage batch's
  `usable` flag and time to live (KNOWN, or UNKNOWN): a hint, never a promise (a batch runs out, its price moves, an
  expired one cannot be topped up).
- **Tests:** `mockBee()` (`@efs/sdk/testing`) and `serveMockBee()` (`@efs/sdk/node`) are one in-memory Bee: modes
  "ok", "wrong-bytes", "unavailable", "feed", "redirect", "refuse-upload", and `delayMs`. It answers CORS preflights
  and exposes `Swarm-Feed-Index`. Pass `mockBee({ fallback })` so the client's RPC still reaches its chain; in a
  Playwright route, `route.fulfill({ status, headers, body: Buffer.from(res.body) })`. Its references are a stand-in,
  not Swarm's.

## 6. Caches (shipped in 0.1)

```ts
/** Exact verified bytes, keyed by content id. Eviction is a cache miss, never "absent". */
export interface ByteStore {
  get(key: Hex): Promise<Uint8Array | undefined>;
  put(key: Hex, bytes: Uint8Array): Promise<void>;
}
export function memoryByteStore(o?: { maxBytes?: number }): ByteStore;       // default, 32 MiB
// @efs/sdk/web/cache (opt-in, persistent):
export function indexedDbByteStore(o?: { name?: string; maxBytes?: number }): WebByteStore; // 256 MiB, LRU
```

Pass a store as `createEfs({ cache: { bytes } })`. The default lives in memory only, so a guest visit writes
nothing to storage. The persistent store, like the journal, creates no database on reads.
- **Ledger records** are cached as `typeId ‖ body` under a key scoped to the chain and ledger. On every read the
  entry is re-hashed against its record id, so a tampered or corrupted entry is a miss. The scoping means that
  only records this ledger itself returned as PRESENT are reused: a body cached from another deployment can never
  make a file read here while this ledger lacks its records. A second read of a span file needs no record calls.
  - **A store the app supplies** is also keyed by the chain it was filled on: the hash of the block at the deployment
    document's `genesis.blockNumber`, read once per client (one request, at the first record read). A reset dev chain
    keeps its chain id and deterministic ledger address, so without it the old chain's records would answer on the
    new one, and an upload the new chain never saw would read as complete. Until that hash is read, a read uses no
    store. A document that names no `genesis.blockNumber` keeps records in the client's memory only.
  - **The default in-memory store** stays keyed by chain id and ledger.
  - **`efs.resetReadFloor()`** also starts the record cache over on that client, in either store: a word drawn at
    random joins the key, so nothing cached before it is read again there, and the genesis-block hash is read again.
  - **A rewind keeps the key:** a chain rewound (`evm_revert`) to a point after its deployment block has the same
    hash at that block. A new client with the app's store then reads records the rewind removed. Clear the app's
    store after a rewind, or reset the floor on the client that saw it.
- **External content** is cached by sha256 and checked against the digest and size on every read. A hit makes no
  request, so no gateway policy is involved: nobody learns anything from it. The PM ruled on this (#19).
  Consequences: bytes allowed once with `allowOrigins` are reused by the same client without asking, and with a
  persistent store they are also reused after a reload. The permission itself is never remembered. Span files are
  never cached whole under their sha256 claim, so a lying claim still grades MISMATCH.
- **Pins** are security decisions, so they are never read from a caller's store. Each client remembers its
  verified pins privately in memory, per deployment, endpoint and block hash. `efs.at("latest")` at a block that
  endpoint already verified costs one call, and a new block or another endpoint is verified in full.
- A cache that throws is a miss on read and is ignored on write. It never fails a read.
- `ResultStore` (caching other results) is deferred: every result cached so far is either content-addressed
  (bytes) or a security decision (pins).

## 7. Writes (`@efs/sdk/actions`)

**Parts of the block below are the original sketch and were never built:** a `plan` namespace on the writer
(mkdir, put, update, link, copy, batch), `Review.fee`, a bytes-in `PutContent` and a `review` that takes a PlanSet. What ships is the `plan*` functions in the
subsections that follow and in the export index at the end of this file. v1-parity.md lists the gaps.

```ts
import { createWriter } from "@efs/sdk/actions";
import { indexedDbJournal } from "@efs/sdk/web/journal";

export function createWriter(efs: Efs, config: WriterConfig): Promise<EfsWriter>;

export interface WriterConfig {
  authorizer: Authorizer;
  journal: Journal;                       // durable before resolve; memoryJournal() is for tests only
  guard?: "auto" | "always" | "never";    // the read-set guard (below); default "auto"
}

/** 0.1 supports the direct profile: one wallet prompt per publication (eth_sendTransaction). The signed and
 *  session profiles come later; adding a variant here is non-breaking. */
export type Authorizer =
  | { kind: "eip1193"; profile: "direct"; provider: Eip1193Like; account?: Address }
  | { kind: "local"; profile: "direct"; account: LocalAccountLike };

export interface EfsWriter {
  readonly account: Address;
  readonly principal: PrincipalId;
  readonly plan: Planner;
  /** For the consent screen: a human-readable list of effects, a gas estimate (indexFloor plus execution), the
   *  number of prompts, and a staleness check. */
  review(plan: Plan | PlanSet, o?: CallOpts): Promise<Review>;
  /** Journals SUBMISSION_POSSIBLE, then makes the single wallet call that authorizes and broadcasts. */
  send(plan: Plan, o?: SendOpts): Promise<SendResult>;
  /** No prompt, no rebroadcast. Reads publicationAt(principal, nonce) at a fresh basis. */
  reconcile(planId: Hex, o?: CallOpts): Promise<ReconcileResult>;
  /** send, then reconcile, for each plan in order. Never retries on its own. */
  run(plan: Plan | PlanSet, o?: SendOpts & { onProgress?: (p: RunProgress) => void }): Promise<RunResult>;
  /** Unresolved attempts for this (chain, realm, deployment, account), read under the submission lock. */
  pending(o?: CallOpts): Promise<readonly AttemptRecord[]>;
  /** Stop tracking an attempt whose record is damaged past recovery (reconcile: RECORD_DAMAGED). Evidence kept, a
   *  local disposition recorded (never a ledger verdict), idempotent; its save becomes abandon-only. */
  discardDamagedAttempt(planId: Hex, o?: { waitForLock?: boolean | number }): Promise<DiscardResult>;
  /** This journal's discarded attempts of this account that may still land (see "Discarded attempts"). One local
   *  read: no prompt, no chain read, never throws (UNREAD when the journal can't be read). */
  discardAdvisory(): Promise<DiscardAdvisory>;
  /** Hide or show again one discarded attempt's warning (proves nothing only); no evidence changes. */
  hideDiscardWarning(planId: Hex, o: { hidden: boolean; waitForLock?: boolean | number }): Promise<HideResult>;
}

export interface Planner {
  mkdir(parent: FolderRef, name: string, o?: PlanOpts & { parents?: boolean }): Promise<PlanResult>;
  put(dir: FolderRef, name: string, content: PutContent, o?: PlanOpts): Promise<PlanResult>;
  update(file: FileRef, content: PutContent, o?: PlanOpts): Promise<PlanResult>;  // new revision
  rename(entry: DirectoryEntry, newName: string, o?: PlanOpts): Promise<PlanResult>;
  move(entry: DirectoryEntry, to: FolderRef, o?: PlanOpts & { name?: string }): Promise<PlanResult>;
  link(target: FileRef | FolderRef, dir: FolderRef, name: string, o?: PlanOpts): Promise<PlanResult>; // hardlink
  copy(file: FileRef, dir: FolderRef, name: string, o?: PlanOpts): Promise<PlanResult>;               // new identity
  remove(entry: DirectoryEntry, o?: PlanOpts): Promise<PlanResult>;           // mask: hides lower authors too
  restore(entry: DirectoryEntry, o?: PlanOpts): Promise<PlanResult>;
  revertToInherited(entry: DirectoryEntry, o?: PlanOpts): Promise<PlanResult>; // release: lower authors show
  hide(entry: DirectoryEntry, o?: PlanOpts): Promise<PlanResult>;             // mask another author's entry
  /** Staged save: combine many edits into one publication when they fit the limits; otherwise a PlanSet
   *  labelled non-atomic. */
  batch(steps: readonly PlanResult[], o?: PlanOpts): Promise<PlanResult>;
}

export interface SendOpts extends CallOpts {
  /** If another tab or process holds the submission lock: false (default) returns BUSY at once; true waits; a
   *  number waits at most that many milliseconds. */
  waitForLock?: boolean | number;
  /** Called just before the wallet is asked to approve, after the write-ahead record. Not awaited. */
  onWalletRequest?: () => void;
  /** The highest tip, in wei, taken from a node's eth_maxPriorityFeePerGas: default TIP_CEILING (100 gwei). A
   *  positive bigint, else MISUSE. See "Fees" under the send. */
  tipCeiling?: bigint;
  /** Send past the nonce rule's hold of the attempt with this planId, only when it has no transaction hash recorded
   *  (NONCE_IN_FLIGHT with nonceHolder.unanswered). It may already have been broadcast. Check wallet activity and
   *  reconcile; reject any still-open request before choosing to send anyway. The new attempt records the override
   *  (passedHold). A 32-byte hex word, else MISUSE. */
  passHold?: Hex;
  /** The advisory the person's review showed (a planner's PLANNED answer, writer.review, a save's progress, or an
   *  ADVISORY_CHANGED reason), never a newer background read. Under the lock the send goes only when every discarded
   *  attempt still at risk was at risk in it, and every one whose warning shows now was in its `active`; else NOT_SENT
   *  ADVISORY_CHANGED, before any wallet request. Absent: none shown. UNREAD acknowledges none. Another lock's: MISUSE. */
  reviewedAdvisory?: DiscardAdvisory;
}
export interface RunProgress { planIndex: number; of: number; planId: Hex; stage: "SENDING" | "SUBMITTED" | "RECONCILING" | "DONE" }

export type PutContent =
  | { bytes: Uint8Array; mediaType?: string }               // inline if it fits, otherwise a span tree on-chain
  | { external: string; size: bigint; sha256: Hex; mediaType?: string }   // ipfs://, ar://, https://, web3://
  | { external: string; bytes: Uint8Array; mediaType?: string };          // the SDK hashes the bytes

export interface PlanOpts extends ReadOpts { deadlineSeconds?: number }

export type PlanResult =
  | { kind: "efs.planResult"; status: "PLANNED"; plan: Plan | PlanSet }
  | { kind: "efs.planResult"; status: "REFUSED"; reason: Reason }   // e.g. INVALID name, a stale head, too large
  | { kind: "efs.planResult"; status: "UNKNOWN"; reason: Reason };  // the preconditions could not be read

/** Plain, journal-safe data. `digest` is the native intent digest, the thing a wallet approval covers. */
export interface Plan {
  kind: "efs.plan"; v: 1;
  id: Hex;                                // = digest
  digest: Hex;
  chainId: number; realmId: Hex; ledger: Address;
  genesisBlockHash?: Hex;                 // the deployment's, when its document names one: in the lock key, not the digest
  principal: PrincipalId; account: Address;
  nonce: bigint; deadline: bigint; executionSet: Hex; acceptanceProfile: Hex;
  actions: readonly ActionData[]; bodies: readonly Hex[];
  effects: readonly Effect[];             // human-readable, for review and reconcile
  preconditions: readonly Precondition[]; // e.g. head revision at the basis
  basis: Basis;
}
export interface PlanSet {
  kind: "efs.planSet"; atomic: false; plans: readonly Plan[];
  why: "BODY_LIMIT" | "ACTION_LIMIT";
}

export interface Review {
  kind: "efs.review";
  effects: readonly EffectView[];
  prompts: number;                        // the wallet prompts this profile needs
  gas: {
    estimate: bigint | null;              // eth_estimateGas on the exact call; null when it failed
    floor: bigint | null;                 // the kernel floor's visible gas (V); null with no floor in the gas model
    limit: GasLimit | null;               // the limit the send will ask the wallet for (planGasLimit on this estimate):
                                          // { ok: true, gas }, or ok: false with suggestedParts; null with no estimate.
                                          // The send estimates again: show it as "about". Over txGasCapOf(deployment),
                                          // a wallet that caps the limit would cut it. To ask only where it could
                                          // be: limitMayExceedCap(deployment, plan or part), no I/O.
  };
  fee?: { maxFeePerGas: bigint; totalWei: bigint };
  wouldRevert: RevertInfo | null;         // the simulated revert, if the plan would fail now (error? is the vendored
                                          // name; absent for an unknown selector, where 0.0 said "unknown")
  stale: boolean;                         // a precondition no longer holds; re-plan first
  atomic: boolean;
}

/** Stable codes for the client's message catalog. `text` is English, for logs only. */
export interface EffectView {
  code: "files.mkdir" | "files.put" | "files.update" | "files.rename" | "files.move" | "files.link" | "files.copy"
      | "files.remove" | "files.restore" | "files.revert" | "files.hide" | "files.name" | (string & Record<never, never>);
  args: Readonly<Record<string, string>>;   // e.g. files.update → { path, fromRevision, toRevision }
  text?: string;
}

export type SendResult =
  | { kind: "efs.send"; status: "SUBMITTED"; planId: Hex; txHash: Hex; notice?: Reason; notices?: readonly Reason[] }
                                  // notices: FIXED_FEE_CHANGED, TIP_OVER_CEILING, in that order; notice: the first
  | { kind: "efs.send"; status: "NOT_SENT"; planId: Hex; reason: Reason }          // nothing broadcast: see "Wallet errors"
  | { kind: "efs.send"; status: "AMBIGUOUS"; planId: Hex; reason: Reason; notices?: readonly Reason[] }
                                  // lost response or timeout; notices: as on SUBMITTED, since it may still land
                                  // (sent again while it may: ALREADY_ATTEMPTED, with the journaled notices)
  | { kind: "efs.send"; status: "STALE"; planId: Hex; reasons: readonly string[]; revert?: RevertInfo }
                                                                                   // the ledger refuses the plan (e.g. E_CAS)
  | { kind: "efs.send"; status: "BUSY"; planId: Hex; holder?: Hex };              // the lock is held (another tab)

export interface ReconcileResult {
  kind: "efs.reconcile";
  planId: Hex;
  outcome: "COMMITTED" | "NOT_COMMITTED_PROVEN" | "UNKNOWN";
  publication?: bigint;                   // ordinal when committed
  effects: readonly { effect: Effect; state: "COMMITTED" | "NOT_COMMITTED_PROVEN" | "UNKNOWN" }[];
  basis: Basis; evidence: Evidence;
}
```

**The signed values a plan takes from the chain** (`planPublication`). The execution set signed is the deployment
document's (`activation.executionSet`), and only while the chain's (the ledger's own execution set, read at the basis) is the same one
(otherwise the plan fails over, NOT_VERIFIED_DEPLOYMENT). An acceptance profile of 0 is never signed: a zero would
waive the ledger's check. The deadline is the basis block's timestamp + `deadlineSeconds` (default 900), and a basis
block more than `CLOCK_SKEW_SECONDS` (900) ahead of this device's clock fails over, so an endpoint can never stretch a
signed deadline past the device's clock + 900 s + the window. A basis in the past only shortens the deadline. A send
certain to expire is never signed (`expiryCheck`): once this device's clock is at a plan's deadline (no block can be
stamped before real time, and the ledger refuses one stamped after it, E_EXPIRED), `send` and `sendBatch` (the earliest
deadline) are NOT_SENT before the estimate, which can't tell, since it simulates at the old head's time. With no block
since before the deadline it is `CHAIN_STALLED` (`retry: "transient"`, `reason.stall: { headBlock, headTimestamp,
secondsSinceHead }`: "the network hasn't made a block for N minutes"; on a dev chain, mine a block); with a newer
head the plan is just old, `BASIS_STALE` (`retry: "after-replan"`). The clock only refuses: it never moves or extends a
signed deadline. A device clock far ahead of real time refuses early; one behind can still send a part that expires.
A stalled chain refuses every save until it makes a block, since every plan's basis is that old head. The deadline
is not taken from the device's clock, so a plan's calldata is deterministic (transcript replay and the same-plan resend depend on it). A number signed from an
endpoint's answer (this timestamp; at a send, the gas estimate, the base fee and tip, and a local account's pending
nonce) is read only as a JSON-RPC quantity, "0x" and one to 64 hex digits: "" is never 0, a decimal "12" is never
twelve, nothing wider than an EVM word counts, and "0x" or null never throws. Anything else is the endpoint's fault
(`RPC_ERROR`, `retry: "transient"`) and the next endpoint is tried; for the tip alone it counts as no answer (1 gwei).

**Journal (`@efs/sdk/web/journal`, `@efs/sdk/node`):**
- The lock key is `(chainId, genesis block hash, realmId, ledger, account)`: the genesis block hash is the deployment document's `genesis.blockHash`, so a dev chain seeded again (same chain id, realm and ledger) starts with an empty journal (journal-storage.md). The lock is taken *before* an attempt is created, and the journal is re-read once it is held.
- Each record stores the plan, every stage transition (including the write-ahead `SUBMISSION_POSSIBLE`), the tx hash and the nonce.
- Unknown fields are preserved.
- JSON codecs are exported: `encodeJournalRecord` / `decodeJournalRecord`, with bigint written as decimal strings.

### What a save guarantees (0.1)

A save is **at most once per plan**: the ledger admits one signed plan (one principal, ledger nonce and deadline) at
most once, and one journal never sends a plan again while it may have gone out. It is not "once per intent": a save
planned again is a new plan, with its own nonce. Two parts make the guarantee.

- **The durable journal** (`indexedDbJournal()`, `fileJournal(dir)`). The attempt is recorded `SUBMISSION_POSSIBLE`,
  durably, before the call that might broadcast (`packages/sdk/src/actions/send.ts`: the write-ahead `journal.put`
  before `eth_sendTransaction`, and before `eth_sendRawTransaction` for a local account). A journal failure before
  that point is NOT_SENT `JOURNAL_UNAVAILABLE`; after it, AMBIGUOUS. Under the submission lock the journal is read
  again, and a plan id with an attempt on record is not sent again: `writer.send` answers SUBMITTED with the recorded
  hash, or AMBIGUOUS `ALREADY_ATTEMPTED`. One exception (`fundsResendable`): an attempt refused for funds that never
  got a hash goes again as the same plan (same nonce and digest) while its deadline is at least
  `RESEND_MARGIN_SECONDS` (60) ahead of the latest block.
- **The ledger check** (`packages/sdk/src/actions/reconcile.ts`). The ledger admits at most one publication per
  (principal, nonce), and none in a block stamped after the plan's deadline (E_EXPIRED). `writer.reconcile` reads
  the ledger's `publicationAt` for (principal, nonce), with no wallet and no rebroadcast: COMMITTED when it names this
  plan's digest (`final` once that holds at the finalized block); NOT_COMMITTED_PROVEN only from a finalized block
  (past the deadline, or another plan's admission of the nonce); UNKNOWN otherwise. That rule is the final guard when two
  senders hold the same plan: processes racing for a stale `fileJournal` lock. A context without Web Locks
  (`WebJournal.crossContext` false, or any journal that says so) sends nothing: send, run, runSequence, resume and a
  batch answer `JOURNAL_NOT_EXCLUSIVE` (`retry: "never"`) before any plan is assigned, anything is written or the
  wallet is asked; reads still work.

**A damaged record (issue 77).** Reconcile and the nonce rule never take a record's principal, nonce or deadline on
its word (`packages/sdk/src/actions/lookup.ts`). The record must be in the scoped lock (the writer's or the save's:
chain, genesis, realm, ledger, account), its calldata must decode as `ledger.execute` and re-encode to the same bytes,
and the digest of what it decodes to, with the scoped account's principal, must be the requested plan id, the record's
`planId`, the plan's `id` and its `digest` (and, for a save's part, the part's plan id, actions, bodies and deadline).
Then the nonce and deadline come from the calldata:
- **Recovered** (a stored lookup field missing, of the wrong type, or well typed and wrong, such as another plan's
  nonce or an earlier deadline): reconcile reads `publicationAt` on a temporary candidate, the ordinary way, and
  settles COMMITTED or NOT_COMMITTED_PROVEN as for any record. The stored plan is never repaired, so it is never sent.
  The nonce rule holds the nonce the calldata names until settled or the current head passes its verified deadline
  (strictly later, never a zero deadline, recomputed at each send from the latest block, kept when no head is read);
  its outcome can still be unknown: the release settles nothing and changes no record. The record's hash and receipt
  are not trusted, and `passHold` never passes it.
- **Past recovery**: reconcile is UNKNOWN `RECORD_DAMAGED`, retry "never", with nothing read. The nonce rule holds
  every nonce of the account (`nonceHolder.damaged`), whatever its other fields say, until it is settled or the
  person discards it. A record whose stored actions or bodies are not well formed is no twin (`ALREADY_ATTEMPTED`):
  another record's damage never makes a send throw.
- **No other exit.** A receipt is a lead only: a successful transaction is no proof that this plan landed, so it settles
  nothing. A deadline is never applied from the journal alone, a zero deadline never expires (the ledger reads 0 as
  no deadline), and nothing expires on the latest head, this device's clock or a failed read.
- **`writer.discardDamagedAttempt(planId)`** is the person's exit for a record past recovery, standalone or a save's
  part, under the account's lock. It keeps the record (stage, plan, hash, history) and adds `discarded`: a local
  disposition, never a ledger verdict. The attempt is then not pending, holds no nonce and is never sent again; its save
  is abandon-only (reason `DISCARDED`: `resume` sends nothing, `abandon` waits only for parts genuinely in flight), and
  its other parts are untouched. It is idempotent across a restart, and REFUSED for a record reconcile can read. Say
  `reason.detail`: "This may already have been saved or could still go through. Discarding stops local tracking, not
  the transaction. Saving again could duplicate it or cost another fee." The same words are exported as
  `DISCARD_WORDS` (`@efs/sdk/actions`), so an app can show them before the Discard press. `DISCARDED` is not a
  transient UNKNOWN: never show "checking" for it.

This detects inconsistent fields, not a whole record rewritten consistently by a party who can write the journal.

**Discarded attempts (issue 90, `docs/design/discarded-attempt-advisory.md`).** A discard stops local tracking, not the
transaction: a discarded attempt may still land, and a later send at its ledger nonce then reverts and still pays its
fee. The SDK keeps no hard hold for it. It shows the risk, and checks it again on the press:

```ts
interface DiscardAdvisory {
  kind: "efs.discardAdvisory";
  lock: string;                          // lockKey: chain and genesis, realm, ledger, account
  risk: "NONE" | "UNKNOWN" | "UNREAD";   // UNREAD: the journal could not be read, nothing is known (never NONE)
  active: readonly Hex[];                // the planIds to show the line for: collision UNKNOWN, not hidden
  id: Hex;                               // a display memo for a UI (lock, risk, sorted UNKNOWN and active planIds); never compared
  attempts: readonly DiscardedAttempt[]; // every discarded attempt of the lock in this journal, oldest discard first
}
interface DiscardedAttempt {
  planId: Hex;
  discardedAt: number;
  stage: "SUBMISSION_POSSIBLE" | "SUBMITTED";
  untrustedTxHash?: Hex;                 // the damaged record's hash: shown, never used to decide
  sequenceId?: Hex;                      // its open save, when the journal knows it
  proves: { nonce: bigint; deadline: bigint } | null; // what its own calldata proves; null: nothing
  collision: { state: "UNKNOWN" } | { state: "CLEARED"; by: DiscardClearedBy; at: BlockRef };
  outcome: "UNKNOWN" | "COMMITTED" | "NOT_COMMITTED_PROVEN";
}
```

- **Where it is.** `writer.discardAdvisory()`; `advisory` on every EFS planner's PLANNED answer (`writer.planActions`,
  `writer.planSequence` and the folder, file, tag, property, setting, text and record planners), on `writer.review`,
  and on the progress of a save still open to Continue (`runSequence`, `resume`, `reconcileSequence`,
  `pendingSequences`, `openJournal`), read once per lock for a listing. Outside the plan: no id, digest or calldata
  depends on it. An `onProgress` snapshot carries none, and absent never means NONE.
- **The planners' writer.** A planner takes an `EfsWriter` or any object with `principal`, `guard?` and
  `discardAdvisory()` (`PlannerWriter`): a plain `{ principal }` no longer type-checks.
- **The press.** Hand the advisory the person saw back as `SendOpts.reviewedAdvisory` (`runSequence` and `resume` pass
  it to every send of the save, a batch included). Under the account's lock, after the twin rule and before the nonce
  rule, the send goes only when every attempt with collision UNKNOWN was at risk in the reviewed advisory, and every
  attempt whose warning shows now (`active`) was in its `active`: a warning hidden when reviewed and turned back on
  since, in any tab, is reviewed again. It compares the one read of the account's unsettled attempts the send already
  makes; a clean press reads no saves. Otherwise NOT_SENT `ADVISORY_CHANGED`, retry "after-review", with the current
  advisory on `reason.advisory`: no wallet request, no record written; a save stays NOT_STARTED or PARTIAL, its paid
  parts intact. Show the review again with it, and send it back on the person's press (a save: `resume`, never a new
  `runSequence`). A set that only shrank (a clear, or a warning hidden since) never answers this. A read that fails
  under the lock is NOT_SENT `JOURNAL_UNAVAILABLE`.
- **The owner.** A discard records the lock it ran under (`discarded.lock`); the journals list a record under
  `attemptLock(record)` (that lock, else the plan's), so a part whose plan lock fields are damaged stays in its save's
  advisory after the save is closed. Reading the advisory never writes. A discard written before the owner lock is found
  by its plan's lock when that lock is well formed. **A discard written before the owner lock whose plan scope is
  unusable is not reliably discoverable**: neither the advisory nor the press's recheck is sure to see it, and no
  scope is invented for it.
- **What clears it.** Only finalized ledger evidence, and only for an attempt whose own calldata proves its lookup
  (`proves` is set: the save's part is what was damaged). `writer.reconcile(planId)` reads it at the finalized block
  and records `discarded.cleared: { by, at }` once: `ADMITTED` (its admission is there: outcome COMMITTED),
  `NONCE_TAKEN` (another plan's is) or `DEADLINE_PASSED` (a finalized block past its nonzero deadline, with no
  admission); both NOT_COMMITTED_PROVEN. The answer keeps reason `DISCARDED`; until a clear it is UNKNOWN `DISCARDED`
  retry "after-reconcile". Nothing runs this on its own: call it for attempts whose `proves` is set. An attempt that
  proves nothing (`proves: null`) is never read and never cleared: no receipt, nonce, clock, later send or abandon
  does. The save stays abandon-only after a clear. A clear shrinks the set, and a shrink needs no new review.
- **Hide this warning.** `writer.hideDiscardWarning(planId, { hidden })` hides, or shows again, the warning of one
  discarded attempt that proves nothing (`proves: null`), under the account's lock; anything else is REFUSED with
  nothing written. It changes no evidence: `collision` and `outcome` stay UNKNOWN and `hidden` is set. The attempt
  leaves `active`, but a press still counts it, so a hide in another tab returns no review, and it never mutes a
  later discard. The history keeps a line for each hide and each restore. Say `HIDE_WARNING_WORDS` before the press:
  "The earlier transaction could still go through and cost you a fee. Hiding this warning does not cancel it. You
  can turn the warning back on in save history." Show the last sentence only where the app has that history.
- **A plan id another scope holds.** A plan id names no chain, and the store keys records by it alone. A send (and a
  batch, every member checked before any is written) whose id another journal scope's record holds answers NOT_SENT
  `PLAN_ID_TAKEN`, retry "after-replan": a local journal key is taken, not an on-chain refusal. Say `reason.detail`:
  "Another deployment has a saved transaction record with this plan ID. Nothing was sent for this step. Prepare a
  different plan and review it." No wallet is asked, and the other record is left as it was, never read for an answer
  or reconciled. A plan made again at the same head can have the same id: nothing retries on its own. The write-ahead
  is a `replaceIf` against the row read under the lock, so a record another scope writes in between is never
  overwritten (a batch's members already written then end NOT_SENT).
- **The words.** Above a paying press while `active` is not empty: "An earlier transaction from this account may still
  go through. If it does, this save could fail and still cost a fee." While `risk` is UNREAD: "If you discarded an
  earlier transaction, it could still go through. Trying again could cost another fee."

**One owner per save (issues 81 and 82, ADR 0006).** Every call that changes a split save (`runSequence`, `resume`,
`reconcileSequence` on the writer and on `openJournal`, `abandon`, a re-split, a batch, `discardDamagedAttempt`) holds
the save's own lock (`sequenceLockKey`) for the whole call, before the account's lock, and writes the record only over
the copy it read. A second call meanwhile answers at once: progress with `reason.code` `BUSY` (`retry: "transient"`)
and the save as last recorded, or a discard's `status: "BUSY"`; it asks no wallet and writes nothing. Check again
shortly. A part's plan is recorded with the owner's mark (`ownedPlanId`) before any wallet request, and a plan with no
attempt is cleared only when that mark names it. A link without the mark (an older SDK's save that lost its attempt)
is `UNRESOLVED` (`retry: "after-review"`): never sent again on its own, since it may already be on chain; the person
checks wallet activity, then abandons and saves again, which may cost a second fee. A save created by an older SDK
(no `ownership` marker in its record) is also `UNRESOLVED` while it has work no record proves safe (a part with no
plan, a plan with no attempt, a resend), whether NOT_STARTED or PARTIAL: its proven parts are reconciled, nothing is
sent, and the way on is the person's separate save, never resume. A COMPLETE older save reads as before. Resume never
matches a part by its bytes, and a new save of the same bytes always sends. Attempt records change only by legal transitions, under the
account's lock, from the record as it is then: a receipt onto the same hash only, never over a discard or a settled
outcome; a ledger verdict read before another write lands only if it still applies (a finalized one always); a
reorg moves a COMMITTED back only against the same `committedAt`. A reconcile that loses answers the record's own
outcome, never its stale read, and without its own `basis`: a save records the winner's `committedAt`.

**Writes that meet a wallet prompt (issue 86).** A send holds the account's lock for its whole wallet prompt. The
writes that record what a check read (a receipt report, a verdict) wait for that lock out of one budget per public
call: `RECORD_WRITE_WAIT_MS`, 300 ms in all, across every write of `writer.reconcile`, `run`'s reconcile, `resume`,
`abandon`, `runSequence` and both `reconcileSequence` paths (lock waiting only, never RPC time). On the first BUSY the
call stops its pass: it answers the last verified progress with `reason.code` `BUSY` (`retry: "transient"`), or
UNKNOWN BUSY for `writer.reconcile`, and makes no further wait, settle sleep, send, retry or abandonment. Nothing it
cannot prove is written; what it already sent stays journaled. An explicit `waitForLock` is used as given for each
write. The submission and save locks are unchanged: a send and a call on the same save still fail fast.

Not covered: `memoryJournal()` is not durable (a reload forgets its attempts; tests only), and a separate journal
(another origin, device or `fileJournal` directory) never sees this one's attempts (LIMITATIONS.md, "A second save's
ledger nonce").

**After a lost response.** `writer.send` answers AMBIGUOUS (`retry: "after-reconcile"`; RESPONSE_LOST,
WALLET_DISCONNECTED, INSUFFICIENT_FUNDS, JOURNAL_UNAVAILABLE after the write-ahead): the transaction may still land.
1. Show "Sent, checking" and keep the plan id. Send nothing for it.
2. `writer.reconcile(planId)` (`writer.run` does this once), or `reconcileSequence(id)` for a save, which
   `openJournal` offers without a wallet on every start.
3. COMMITTED: saved (`final: false` is "Saved · confirming"). NOT_COMMITTED_PROVEN: it never went through, so offer
   Send again, which plans anew; the old plan id stays refused. UNKNOWN: wait and reconcile again. It settles once a
   finalized block is past the deadline (the basis block's timestamp + `deadlineSeconds`, default 900).

**When the app must stop** sending for that save, and only reconcile:
- an attempt is AMBIGUOUS or SUBMITTED, or a save is IN_FLIGHT, and reconcile still answers UNKNOWN. `resume` then
  sends only a part refused for funds, as the same plan (`packages/sdk/src/actions/sequence.ts`), and `abandon` is
  refused (IN_FLIGHT). When that UNKNOWN is `RECORD_DAMAGED` (retry "never"), waiting won't help: offer Discard
  (`discardDamagedAttempt`), then abandon the save;
- NOT_SENT `NONCE_IN_FLIGHT` with `nonceHolder.unanswered`: an earlier request has no hash recorded and may be open or
  broadcast. The person checks wallet activity; `passHold` is their choice, never automatic;
- a throw whose `sequenceMayHaveSent` is not false: "We couldn't confirm this save yet", then
  `reconcileSequence(e.sequenceId)` later.

The SDK never sends again on its own: `run` and `runSequence` never retry, and `resume` sends only when called. The
words for each outcome are in [`examples/getting-started`](../../examples/getting-started/README.md), "What to say".

**A vote is not a save.** `sendVote` is one plain call outside the journal
(`packages/sdk/src/integrations/biomapper/send.ts`). Its COMMITTED is the submission: the wallet's hash has a mined
receipt with status 1, from the planned account to the counter, on one endpoint. That is RPC evidence, not finality,
and it does not advance the read floor. Reading the result back is a separate call: `pollResult(efs, poll, { voter })`
gives the counts, the winner and the voter's own vote at one basis. After AMBIGUOUS or SUBMITTED, read the voter's vote
that way before offering to vote again: a repeat of the same choice reverts and its fee is spent.

### The read-set guard (0.1)

A guarded publication (contracts 19891fe, design §5.1) carries `guard = abi.encode(ReadSet{principals, positions,
expectedHeads})`: each head it names with the snapshot `headSnapshotHash(state, revision, admission, stored target)`
the plan was decided on. The ledger compares every one before any action applies and refuses the whole publication
on a difference (E_READSET_STALE). The CAS on an action binds only a head's revision; a guard binds its state and
target too, so an endpoint's false head report reverts instead of turning a reviewed save into another one.

- **Migration:** `DeploymentInfo.nativeGuard` is removed. To show support at a particular block, call
  `const pin = await efs.at("latest")` and check `(pin.live.capabilities & 1) !== 0` only when
  `pin.status === "VERIFIED"`. Otherwise support is unknown. Leave guard selection to the planner.
- **When:** `WriterConfig.guard`, default **"auto"**: guard whenever the deployment's live execution set has the
  guard: capability b0 of the Realm's capabilities as the chain's describe() gives them at the plan's own pin
  (`PinResult.live.capabilities`), decided after that pin, never from the document. The document's
  `activation.capabilities` (`DeploymentInfo.capabilities`) and `activation.set.capabilities` are independent
  expectations. Either may be absent; any contradiction is a MISMATCH, so the planners answer UNKNOWN
  NOT_VERIFIED_DEPLOYMENT. **"always"** guards too, and on a Realm without it the planners answer UNKNOWN with reason
  NOT_VERIFIED_DEPLOYMENT (`retry: "never"`). **"never"** sends no guard, for an app that trusts its own node. The
  planners read `writer.guard`; a plain `{ principal }` writer is "auto".
- **What is guarded:** every head a part's BIND, UNBIND and RELEASE actions write (the folder, tag, statement and
  edit planners), and the heads that decided an edit's base: the HEAD of every Lens author up to and including the one
  whose version is the base (an author after it can't change the base while those before it don't move). Not the
  review-only Lens fields, not hide's ENTRY_ABSENT, not the `via` path. A guarded plan with a written head it did not
  read for the guard is INVARIANT, never sent bare.
- **Expected values** are computed from the head the planner read: a BOUND head's target; 0 for one never bound; the
  position's role for a removed TAG, SAME or BROADER head; for a removed FOLDER, HEAD or PROPERTY head its stored last
  bound target, from `LedgerViews.headSnapshots` `targets`, read in the same batch at the same basis. The same call's
  `snapshots` are a **consistency check**: each is compared with the computed hash and a difference fails over to the
  next endpoint before any review is shown. A snapshot is never an expected value. The snapshots are read in calls of
  at most `limits.maxReadSetPositions` (128) positions, and at most `limits.maxReadCount` (256) principal-positions.
  An endpoint that refuses such a call for its shape (`E_READSET_SHAPE`) is at fault and the plan moves to the next
  endpoint; when every endpoint refuses, the plan is `UNKNOWN` with `LIMITS_MISMATCH` (`retry: "never"`, the revert
  attached): the document's limits don't match the chain.
- **A restore** binds the target it hashed: the head's stored last bound target (no depth limit), its kind the head's
  own `targetKind`. Unguarded, the binding's history (`historyAt`, as `listRemoved` shows it) must name the same
  target too, else the plan fails over; a history past the walk's budget refuses HISTORY_UNKNOWN as before (raise `historyVersions` in `RestoreEntriesOpts`).
- **On the plan:** `Plan.guard` holds the bytes signed (in the calldata and, as keccak256, the digest); absent means
  "0x". `SequencePart.guard` holds the part's heads (`PartGuardHead`: `GuardHead` plus the index of its action), and
  each plan of the part signs them. A re-split piece carries exactly its own actions' heads, re-indexed; a resend of
  the same plan carries the same bytes. `partsHash` covers the guard (a part without one hashes as before), and
  `checkPlan` re-derives calldata with it, so an altered guard is RECORD_DAMAGED before any wallet request.
- **An app's own actions** (`writer.planActions`): unguarded unless the input passes `guard: PartGuardHead[]`. The SDK
  checks only that the heads form one grid (every principal at every position, each once, each on one of the
  publication's actions) within the Realm's read-set limits, on a Realm with the guard: INVALID, LIMIT_EXCEEDED or
  NOT_VERIFIED_DEPLOYMENT, each `retry: "never"`. **An app passing its own guard owns its expected values**
  (`headSnapshotHash(state, revision, admission, target)` computes one, from the values the app decided on).
- **Refusals:** E_READSET_STALE is STALE (`revert.error` names it), like E_CAS: plan again from fresh reads, every
  guarded head re-read. E_READSET_SHAPE and E_UNSUPPORTED_GUARD are the SDK's own error (or a document that lied past
  the execution-set check): `send` and `sendBatch` throw INVARIANT before any wallet request, nothing sent.
- **Gas:** see "Splitting a save into publications" below (the guard's terms, the grid, batch sizes).

### The gas limit a send sets (0.1)

`send` (and a local account's signature) sets the transaction's gas limit from `eth_estimateGas` on the exact call
and the deployment's fee profile (`gasLimitOf`). A size refusal is NOT_SENT `OVER_TX_GAS_CAP` (`retry:
"after-replan"`, `gas: { estimate, cap, suggestedParts }`): nothing is sent, so split the save and send each part.
- **prague and osaka** (EIP-7825 caps tx.gas itself at 2^24): 25% over the estimate, at most the cap. An estimate
  over the cap is refused.
- **amsterdam** (EIP-8037, the state-gas reservoir). `reservoirProfile(deployment)` decides it, by the vendored fee
  schedule alone: a schedule with `executionGas` has the reservoir; a chain with no vendored schedule does not.
  - **What the cap bounds:** only the execution part. The rest of tx.gas, above 2^24, is the reservoir that state
    gas is drawn from first, and tx.gas may go up to 2^32 − 1. So the limit is **never clamped at 2^24**: a deep
    first tag (about 3.3M execution + 14.4M state) clamped there would pay its state gas out of its execution budget.
  - **The limit:** at least the estimate × 1.25, and at least the planner's whole gas × 1.15. Once that is over
    2^24, at least 2^24 + 1.15 × state gas, so the reservoir alone holds the state gas and the execution budget stays
    whole.
  - **The ceiling:** at most 2^32 − 1 and the deployment's `chain.blockGasLimit`. A block includes a transaction only
    while tx.gas is within its state gas still available. Any limit at or above the whole gas runs (state gas spills
    from the reservoir into execution gas); only the margin is lost.
  - **Could it show?** `limitMayExceedCap(deployment, plan | part)` answers from the planner's figures alone, with
    no I/O, so a client calls `writer.review` (an eth_estimateGas) only for the parts it flags. False on prague and
    osaka (clamped), and when the block gas limit is at or under the cap. On amsterdam, taking the estimate as at
    most the planner's total × 1.15, true when ⌊⌈total × 1.15⌉ × 5 / 4⌋ is over the cap (a total of 11,671,107 or
    more at 2^24), and true when the plan or part carries no figures.
  - **Refused:** when the execution part is over the cap (the estimate less the planner's state gas, or the planner's
    own execution figure), or when the planner's whole gas can't fit the ceiling.
  - **Why both readings:** a Glamsterdam node's eth_estimateGas counts state gas (measured on Sepolia below), and the
    rules are safe under either.
  - **The planner's figures:** a plan carries them as `plan.plannedGas` `{ execution, total }` (from
    `PlanInput.gas` / `.total`, which every planner's parts set; `total − execution` is the state gas; not part of
    the plan's id). A plan without them (`planActions` on bare actions) gets the estimate × 1.25 under the same
    ceiling and is not refused for size: a node estimates only a limit that runs.
  - **Funds:** the account must hold limit × maxFeePerGas up front. A large-state save asks for a limit well over
    2^24 (about 33M for the deep first tag), though only the gas used is paid.
  - **Fees a local account signs with:** twice the latest base fee plus the node's tip (`eth_maxPriorityFeePerGas`, 1
    gwei when it doesn't answer or answers over the ceiling: see "The tip ceiling"). A chain whose base fee never
    moves states it in the deployment document as `chain.baseFee: { "fixed": "<wei>" }` (a decimal string; Humanode's
    is `"715000000000000"`, 715,000 gwei). The account then signs the latest block's base fee plus the tip, never
    doubled: the doubled half is never charged there and would only make a funded account fail the funds check. The
    document's figure only marks the fee as fixed and is never signed: a runtime upgrade can move a fixed fee either
    way (Humanode's has been 10,000, 4,300,000 and 715,000 gwei), and the block's is exact. When the block's differs
    from the document's, above or below, the send still goes and its SUBMITTED result carries `notice`
    FIXED_FEE_CHANGED (a save reports it once, as a "notice" progress event). A malformed `baseFee` is a document
    problem.
  - **Fees a wallet is asked for:** on a chain whose document states `chain.baseFee.fixed`, the eth_sendTransaction
    request carries `maxFeePerGas` (the latest block's base fee plus the tip) and `maxPriorityFeePerGas` (the tip), as
    hex quantities, read from the SDK's endpoint just before the request: the block's base fee and the node's
    `eth_maxPriorityFeePerGas` (0 when it says 0; 1 gwei only when it doesn't answer; capped at the tip ceiling), as a
    local account signs. A wallet left to price from `eth_feeHistory` underprices there: Humanode's predicts 625,000
    gwei against its fixed 715,000. The SDK never reads eth_feeHistory. A block's fee other than the document's goes on
    and carries the same FIXED_FEE_CHANGED notice; a latest block without a base fee is an endpoint fault (NOT_SENT,
    `retry: "transient"`, the wallet never asked, the journal untouched). Only hex quantities count, here and for a
    local account: a base fee that isn't one is none (the same fault, tried on the next endpoint first; on an EIP-1559
    chain too, where a block naming none counts as 0), and a tip that isn't one is no answer (1 gwei). On every other
    chain the request carries no fee fields and the wallet picks its own. EIP-5792 calls carry no fee fields, so a save
    on a fixed-fee chain never batches: even with an atomic wallet each part goes through eth_sendTransaction with these
    fees, one approval each, and the wallet is never asked for its capabilities (a review counts it so: there
    `prompts.atomicBatch` equals `prompts.sequential`).
  - **The tip ceiling** (PM, 2026-12-04). Wherever the SDK takes the node's tip (a local account on any chain, a wallet
    on a fixed-fee chain), it takes at most `TIP_CEILING`, 100 gwei, or `SendOpts.tipCeiling` (a positive bigint of wei,
    else MISUSE; also on runSequence and resume, checked before anything is sent). A tip over it is offered the ceiling
    instead (PM, R1(a), 2026-12-05), never 1 gwei: a chain with a minimum tip (one that refuses a tip under, say, 30
    gwei) still takes the ceiling, where 1 gwei would never go through. A tip at or under the ceiling is used as the
    node asked: the SDK never signs below what the node asks unless it asks over the ceiling. No answer stays 1 gwei, or
    the ceiling when that is lower. The swap is never silent: the SUBMITTED result carries a TIP_OVER_CEILING notice,
    and so does an AMBIGUOUS one (the transaction may still land with the swapped tip), `detail` "the node asked 250
    gwei; offered the 100 gwei ceiling" (gwei with thousands separators; from 10^12 gwei in round figures, "about
    5.79e+67 gwei") and `tip { suggested, ceiling, used }` in wei (`used` is the ceiling). A save reports it as a
    "notice" progress event, once per save and figures: a part that meets 5,000 gwei after one met 250 is reported
    again. The notices are journaled too (PM, 2026-12-04): with the attempt's write-ahead record, and on the save's part
    (`SequencePart.notices`, the SequenceRecord the app's journal holds), so a save with no onProgress, or resumed in
    another process, still has them, on its parts and in its result (`SequenceProgress.notices`, read from that record),
    and sending a SUBMITTED attempt again returns SUBMITTED with them. A record written before has none
    (journal-storage.md). The swap is reported at send time, not in the review (PM, 2026-12-04), for three reasons: a
    planner's review is built before any fee is read; the send reads the tip again right before it signs or asks, so a
    review could name a swap that doesn't happen and miss one that does; and where a wallet signs, its own confirmation
    shows the fee it is asked for, the real one. A fixed-fee chain is unchanged: Humanode's node answers 0, and 0 is
    used. When a send meets both notices, `notices` holds both (FIXED_FEE_CHANGED first) and `notice` is the first.
  - **maxFeePerGas fits one word.** Whatever the ceiling, a base fee and tip that would put maxFeePerGas over
    2^256 − 1 wei (twice a moving base fee, plus the tip) are refused before anything is signed or asked: an
    endpoint fault, tried on the next endpoint first, else NOT_SENT `RPC_ERROR` (`retry: "transient"`), the journal
    untouched. No real chain's fees come near: only an endpoint's answers can put it there.
  - **Sepolia runs Glamsterdam** (since 2026-11). The contracts dev measured it there on Geth 1.17.9 and reth 2.11.0,
    with read-only calls (contracts `tools/state-gas-probe.mjs`, results in `docs/GAS-SCHEDULES.md`):
    - over 2^24, a transaction starts with exactly the cap less intrinsic gas, and its state gas comes from the
      reservoir;
    - `eth_estimateGas` returns execution plus state gas, above 2^24 when it needs to be (22,204,258 for 200 fresh
      slots), the same on both clients;
    - a plain call's intrinsic gas is 15,000 there, so the headroom check's 21,000 is on the safe side.
  - **Never read the cap or the reservoir from plain `eth_call`:** Geth does not cap ordinary gas there (reth does).
    The SDK doesn't: the limit comes from `eth_estimateGas` and the gas model.
  - **A v2 deployment on Sepolia runs the amsterdam schedule, while the fixture runs prague.** The profile comes from
    the deployment document's `chain` block, so a Sepolia document must name `amsterdam` (`feeSchedule`, or
    `hardfork` alone). A name this SDK has no schedule for is refused by the planners (`UNSUPPORTED_PROFILE`), and a
    send keeps the 2^24 clamp, refusing an estimate over it.
  - **What hasn't run yet:** the SDK's own send path on Sepolia, because no v2 deployment exists there. The fixture's
    deployment named amsterdam tests it through the send path, and Foundry's amsterdam profile has no reservoir.
- **The fee-schedule check:** a client confirms that the chain prices storage the way the deployment document says,
  before its first plan or send. A document naming the wrong schedule is the silent-mismatch shape: prague on a chain
  that prices by EIP-8037 would plan every part with the wrong model and clamp every limit at 2^24.
  - **The probe:** one deployless `eth_call` with a gas limit of 2,000,000, under 2^24, so no client holds state
    gas in a reservoir. It measures a fresh, cold `SSTORE` with `GAS` before and after. A measured opcode price is the
    same whether or not a client applies the cap to `eth_call`.
  - **Classification:** within bands of each schedule's price (`FRESH_SLOT_GAS`, from the contracts'
    `test/vectors/gas-schedules.json`): prague about 22,100, amsterdam about 110,020 (12,100 + 97,920 state gas),
    shanghai (the shanghai edition) 22,100. Outside every band is no known schedule, never the nearest. A reading
    that fits several (prague and shanghai) passes for a document naming any of them; a mismatch's `schedules` then
    lists them all in the SDK's order and `chain` is the first (prague).
  - **A mismatch:** the planners (UNKNOWN), `planPublication` (REFUSED) and sends (NOT_SENT) refuse with
    `UNSUPPORTED_PROFILE` (`retry: "never"`), naming both (`document: prague, chain: amsterdam`), with
    `reason.feeSchedule: { document, chain, schedules, freshSlotGas }`. The measured schedule is never adopted.
    Show the whole `schedules` list ("this network uses prague or shanghai"), never `chain` alone: one price can fit
    several schedules. An empty list means none this SDK knows (`chain` null).
  - **When it runs:** on the write path only (planners, `planPublication`, `send`, batches), never on reads.
  - **Caching:** a measurement is kept per client for 10 minutes, so a chain that forks under a long-lived page is
    measured again. A failed probe is UNKNOWN for that call, measured again next time, and never kept.
  - **Cost:** one request per client per 10 minutes on the write path. Recorded save flows carry it once.
- **EIP-5792 batches:** `wallet_sendCalls` carries no gas limits; the wallet sets each call's. The SDK refuses only by
  the same rule, on the first part. On Glamsterdam, a wallet that estimates its own gas must do the same as above:
  never clamp at 2^24, and leave the state gas room above it. A wallet that clamps runs large-state parts out of gas.

### Splitting a save into publications (0.1, model-independent part)

`splitPublications(actions, { model, limits, txGasCap, headroom?, blockGasLimit?, firstWrite?, typeNames? })` in
`@efs/sdk/actions` packs an ordered list of `PlannedAction`s (`{ action, body, shape?, exists?, bindRow?, levels?,
group?, firstStatement?, guard? }`) into publications that each fit one transaction, by the contracts' planning rule
(gas/model.json `planning`). The contracts' `tools/gas-plan.mjs` is the reference, and the SDK reproduces its verdicts
on all thirty-five shared shapes of `test/vectors/floor-plan.json` (eight of them guarded), on both schedules
(`test/floor-plan.test.ts`; where a shape's vector is planned with a short list the SDK is held to the reference given
the same actions without the count, and plans the same batch).
- **Batch limits** come from the kernel's own checks (`LedgerCore._bounds`): actions ≤ `maxActionsPerPublication`;
  BIND, UNBIND and RELEASE ≤ `maxBindsPerPublication`; summed body bytes ≤ `maxBodyBytesPerPublication`; each
  body ≤ `maxBodyBytes`.
- **The read-set guard** (contracts 19891fe, the guard release). A `PlannedAction` may carry `guard`: the heads it
  writes or was decided from, each a `GuardHead { principal, position, expected, term }` whose `expected` snapshot the
  planner computed from the head it read. A split keeps each head with its action, so a publication guards exactly its
  own actions' heads. The guard is a grid: n principals × m positions, every principal at every position, so the
  splitter never puts units together whose heads would leave a principal and a position with no head between them,
  and holds each publication to the Realm's read-set limits (`maxReadSetPrincipals` 64, `maxReadSetPositions` 128,
  n·m ≤ `maxReadCount` 256; a unit over one alone is refused LIMIT_EXCEEDED, naming it). It cuts by whichever binds
  first, the grid or gas: under a 64-author Lens, edits stop at 4 a publication by `maxReadCount` while gas would take
  5. A head guarded twice in one save, or a unit whose heads form no grid, is a planner's error (INVARIANT). A guarded
  publication adds `guardFixed + (n − 1)·guardPrincipal + (m − 1)·guardPosition + Σ head terms +
  guardMemoryQuadratic·(n + m + 3nm)²` once to E and, with the kernel's terms, to K (gas/model.json
  `profiles.<schedule>.guard`, carried on each `GasConstants` as `guard`); the head terms are `written`,
  `writtenUnread` (an UNBIND or RELEASE of a MASKED or RELEASED head with a kept target), `twoWords` and `oneWord`
  (heads read, not written, with and without a target). The shown estimate adds the guard's real bytes (224 + 32·(n
  + m + nm)) as calldata on top, as it does for actions. The largest guarded batches (unguarded in brackets): folder
  masks 53 (54) and restores 47 (48) on both schedules; tag number changes 61 / 63 (62 / 64) and moves 20 / 24 (20 /
  25) on prague / amsterdam. The folder, tag and statement planners set `guard` on each bind-kind action when their
  writer guards (see "The read-set guard").
- **The rule:** a publication is planned when it is inside the limits and `max(E, V) ≤ ⌊txGasCap × (100 −
  headroomPercent) / 100⌋` (14,260,633 at 2^24 and 15%):
  - **E**, the model's execution estimate (release.json `gasModel`, generated as `GAS_SCHEDULES`): `fixed + Σ
    actions`, plus `firstWriteSurcharge` on the first part. A new PUBLISH is `publishNew[shape] + perWord ×
    ceil(bytes/32) + perByte × bytes`, with shapes keyed as the release keys them (`files-child/1 form 0`,
    `files-content/1 carrier 2`, …). A bind-kind action is priced at its `bindRow` (`bindHeadFresh`,
    `bindFolderRebind`, `unbindFolder`, `releaseFolder`, `bindTagFresh`, `unbindTagLone`, …, plus a first tag's
    per-level `levels`), or the dearest row of its kind when unknown, its tiers included. The 15% headroom covers
    the 21,000 intrinsic gas, the calldata and the model's largest under-prediction of the gas the cap counts
    (`maxUnderErrorPercent` on prague, `maxUnderExecutionErrorPercent` on amsterdam; an over-prediction only plans
    less than the cap allows). Known double count, on the safe side (see LIMITATIONS "Gas estimates"): the model's
    rows were measured as whole transactions, so they already hold the intrinsic gas and the measured shapes'
    calldata, and the shown estimate and cap planning add both again.
  - **The list tiers** (gas/model.json `laterLists`, contracts 6d11858; the list release adds the after-no and label
    restore tiers): a later statement (a mask, release, restore
    or re-bind) costs more when the author's list at its place (purpose, subject) is long, or when it is the first
    later statement at that place in the publication. The SDK never passes the author's entry count: a count read
    when the save is planned goes stale as soon as an earlier part of the same save, or another tab, lands at that
    place, and a stale low count under-prices by up to about 21%. So every later statement whose row has long tiers
    (TAG and FOLDER hides, removes, restores and yeses after a lone no; PROPERTY, SAME and BROADER masks, releases,
    restores and yeses after a lone no) is priced at
    the long tier: `<row>LongNewPlace` for the first later statement at its place in the part, `<row>LongSamePlace`
    after it. A re-bind (a tag's number change, a folder entry pointed elsewhere) never searches the list and has no
    long tier: `<row>NewPlace` when first at its place, else its row. HEAD statements have none. "First at its place"
    is worked out for each part the splitter weighs, so a re-cut or re-split part is priced on its own. This moves no
    largest batch: those batches are bound by V, not E (checked with the contracts' own planner on every later row,
    both schedules, count known or not). What it costs: on amsterdam a part's gas limit is at least 1.15 × the
    model's total, so it can be about 25% above what a save of tag masks uses. The person pays only the gas used,
    but the wallet must hold enough for the limit.
  - **Later rows by head, corrected by position** (gas/model.json `laterRows`, contracts 04526b1, the list release).
    The planner chooses each later statement's row from the head it already reads (`state`, and `targetKind`, which
    `headsAt` serves as stored): an UNBIND or RELEASE is `unbind<P>` / `release<P>`; a BIND on a BOUND head is a
    re-bind; a BIND on a MASKED or RELEASED head is `bind<P>AfterNo` when the head never bound (`targetKind` 0: a lone
    no, perhaps released or followed by another no; the row carries the kernel's fresh target slot) and `restore<P>`
    otherwise. The FOLDER, PROPERTY and HEAD restores are measured placing a NEW target (the kernel's rewrite of the
    stored target is in the row and in `floor.kernel`), so a restore of the same target is over-priced by about 2,900
    gas on prague and 10,100 on amsterdam, the safe side. A label set again after its removal is a restore, never the
    re-bind row (and the work model's later class, not the re-bind class).
    Each later row is measured at one position of its binding (`laterRows.rows[key]`: masks, releases, re-binds and
    yeses after a lone no as the 2nd statement, where the binding's history word opens; restores as the 3rd, where
    none does). A statement at another position is corrected by `historyWordOpen` (17,100 on prague; 97,920 of state
    gas and none of execution on amsterdam; no kernel share), both ways: added where the statement opens a word (head
    revision before it 1 or a positive multiple of 5: the 2nd, 6th, 11th, 16th … statement) and its row's did not,
    subtracted where its row's did and it opens none. The position is the statement's own `expectedRevision`, which
    the kernel checks exactly (`E_CAS`, nothing written), so a correction made from a stale revision is refused on
    chain and never admitted under-priced. A row with no `bindRow` takes the dearest of its kind, its tiers and
    position included.
    Every restore and yes-after-no row is measured with its target's backlink list at a word-opening count, which a
    planner cannot see; elsewhere it over-prices by one fresh slot (prague about 17,100; amsterdam 97,920 of state
    gas). So for these shapes the model's total can be up to about 1.18× of what amsterdam measures (its stated
    `maxOverErrorPercent` 18.42%, tag restores at revision 5); a gas limit taken from the total is that much above
    the gas used. The person pays only the gas used.
  - **V**, the visible gas the kernel's floor needs: `max(K + prefixNeed(P), E) + ⌈F·64/63⌉ + kernelTail`. K is the
    kernel's own share of E (`floor.kernel`, the same model fitted with the index's callbacks removed). P and F are
    the kernel's own quote (`kernelQuote`: prefix floor, final reserve, fresh slots, rewrites; work model formula
    3), priced with each Type's references and digest specs (`floor.types`) and, for each BIND, UNBIND or RELEASE,
    the work model's row of its class: a first statement (a bind is one unless its row is a later statement's;
    `firstStatement` overrides), a re-bind (a BIND on a BOUND head: `bindHeadRebind`, `bindFolderRebind`,
    `bindTagNumberChange`, `bindPropertyRebind`), or another later statement (a mask, release or restore; a RELEASE
    always). A later BIND with no row takes the larger of the re-bind and later rows, field by field. The surcharge's
    row of the same class is added when the action's purpose equals the work model's `surchargePurpose` (the kernel's
    own test, zero included; since the list release the surcharge is HEAD's: a first HEAD statement adds 10 fresh,
    10 rewrites and 4,500 compute, a later one 0, 10 and 10,000, for the everyone's-versions list), and every WITHDRAW
    after the first adds the later row.
  - `SplitPart.rule` keeps E, K, V and the quote; `SplitPart.gas` is the figure shown to people (the model plus
    intrinsic and calldata gas). `packBatches` sums each part's max(E, V) with its intrinsic and calldata gas, since
    each call in an atomic batch must still find its own floor.
  - `kernelQuote(actions, floor, { noPrincipal: true })` (`@efs/sdk/actions`) equals `LedgerIngress.indexFloor`,
    which has no principal and so prices every bind at the largest of the three rows, field by field: an upper bound,
    never planned from (tested against the chain).
  - **The deployment must price the floor the same way:** `gasPlanFor` refuses (`UNSUPPORTED_PROFILE`) when the
    deployment's `index.workModel` (32 words, `surchargePurpose` compared as a word) or floor limits differ from the
    gas model's in any field, or the formula is not 3.
  - Why it matters: on the release before this one (120,000 gas of final reserve per bind), 64-entry removes and
    moves were planned at about 9M gas and needed 18.9M to 22.2M, over the cap. This release reserves 7,400 per bind,
    and the rule fits each part to what the kernel actually checks. Formula 3 (contracts 6d11858) prices later
    statements at their real spend; the list release raises the later row (30, 50, 78,000), so prague's tag masks and
    releases plan 54 to a part (58 at 6d11858, 64 before) and restores 48 (51, 60); amsterdam 54 and 50. Re-binds stay
    (62 on prague, 64 and 61 on amsterdam); new files plan 9 a part on prague (10) for the HEAD surcharge; yeses after
    lone noes 45 and 48. These are corrections, not regressions.
- **Which model:** a schedule is priced per (build target, fee schedule) pair: `prague/prague`, `prague/amsterdam`
  and `shanghai/shanghai` (efs-gas-model/3, contracts e51cfe9; `GAS_SCHEDULES` is keyed by pair). `gasPlanFor`
  takes the pair an efs-deployment/2 document names (`chain.pair`, which must be `chain.target/chain.feeSchedule`),
  and for an efs-deployment/1 document the one pair priced on `chain.feeSchedule` (else on the schedule whose
  hardforks include `chain.hardfork`), with `chain.txGasCap` (always enforced; 2^24 when not stated). It refuses
  (`UNSUPPORTED_PROFILE`) rather than guess when the document has no `chain` block, names a pair this SDK was not
  generated with, or names `pair: null` (a target nobody measured on that schedule, with the deployer's `pairNote`).
  Where the cap counts execution gas only (amsterdam), `model` is the execution-gas fit and `model.total` the whole,
  which must also fit `blockGasLimit`. The plan carries its pair (`model.pair`).
- **Schedules this SDK carries:** every pair the vendored contracts release prices, from one source: the release
  builds each target (prague, and shanghai for Humanode Testnet 5) from the same commit, and codegen refuses a release
  whose targets' ABIs differ or that prices one schedule on two pairs. So a Testnet 5 document (`target: "shanghai"`,
  `feeSchedule: "shanghai"`, a fixed base fee, a 30M cap) plans like any other: the chain's differences are the
  document and the pair, never a branch in a planner.
- **Order and grouping:** order is kept, so a record is never published after something that references it.
  Consecutive actions sharing a `group` are never split, so a file's finish appears atomically.
- **Refusals** name the index: a body over the record limit is `LIMIT_EXCEEDED`, and a group too big for any
  transaction is `OVER_TX_GAS_CAP`. eth_estimateGas on the exact call stays the authority (see `send`).

`writer.planSequence(parts)` plans the parts as consecutive native nonces: part 0 takes the next nonce, and part i
takes that nonce + i. Each part is its own plan, journal record and ledger nonce (sent at most once: "What a save
guarantees" above), so the parts are sent in
order and a failure is reconciled part by part. `writer.runSequence(parts)` carries a split save, resumably:
- **Fewer approvals where they fit:** an atomic EIP-5792 wallet (`wallet_getCapabilities` reports atomic) gets
  consecutive remaining parts in one `wallet_sendCalls` request, but only while their summed gas fits ONE
  transaction (`packBatches`). An atomic batch may run as a single transaction (EIP-7702 and ERC-4337 accounts run
  it that way), so it is under the same per-transaction cap as one part. Never on a chain whose document states
  `chain.baseFee.fixed`: EIP-5792 calls carry no fee fields, so there each part goes alone with the block's fee
  (see "Fees a wallet is asked for").
  - Content parts each nearly fill a transaction, so they still go one at a time: a 5 MB file is about 324 parts
    and 324 approvals today, batch or not. Batches help when a save was split by the per-publication counts (64
    actions or binds, 16 KiB of body), not by gas.
  - Under the Glamsterdam schedule, where the cap counts only execution gas, a batch's whole gas must also fit
    the block budget; with no block gas limit in the deployment document, nothing is batched. With no gas model
    for the chain, nothing is batched either.
  - Only a batch's parts are pre-planned with consecutive native nonces.
  - **Every part's guard is read before the ask,** as only the first part can be estimated: at one block, the estimate's
    or a later one. Something a part rests on that has changed by then stops the save (`STALE`), and the wallet is asked
    nothing. So is it when no server has reached the latest block one of them named meanwhile (`BEHIND`) or another block
    took its place (`REORGED`), both transient; when a guard can't be read (`RECORD_DAMAGED`); and when a part rests on something an
    earlier part of the same request changes (`INVALID`), which only parts an app put together itself can do: send those
    one at a time. At that same block the account's next ledger nonce must be the first part's, whether or not a part has
    a guard, and the execution set the one the parts were planned for: else `STALE`. Plans whose nonces don't follow one
    another are refused before anything is read (`INVALID`). A change after that look can still cost a fee: that publication reverts.
  - **Without an estimate a batch is not sent,** as no part sent alone is, and it may go again as it is. One exception:
    where at least one server refused for its own gas cap, and so did every one that named a head, the batch goes on.
  - **A failed batch makes the rest of that save's batches smaller.** The limit is kept on the sequence record
    (`batchMax`), so a retry or a resume never sends the same batch again.
    - It is halved when the wallet refuses the batch as too large (5740), answers an error it gives no reason
      for, or reports the batch failed (status 400 or above).
    - It drops to part by part when the wallet can't batch (4200, 5700, 5710, 5760, -32602) or the person
      declines the account upgrade (5750).
    - A refusal before anything went out (5740, or a wallet that can't batch) goes on at once in the smaller
      batches. Anything that may have gone out waits for reconcile as always.
    - A batch whose first part alone is over the per-transaction cap goes part by part from there, where the part
      can be re-split (below).
- **A part too large for one transaction is re-split, never lost.** The planners can't see how long the lists a
  statement lands in are. So a part planned full (say 58 tag masks on lists past the floor's claimed length) can
  need more execution gas than planned. Its estimate is then over 2^24, and the send is NOT_SENT
  `OVER_TX_GAS_CAP` before anything is sent.
  - **When it is cut:** `runSequence` and `resume` cut that part themselves, and go on, only when all of these hold:
    - **It has units:** the part carries `units`, the runs of actions that must stay together. The folder and tag
      planners record them. A part has none when it is a file's content (planned to the cap already) or was written
      before units existed.
    - **It never reached a wallet:** no attempt of its plan got past PLANNED or NOT_SENT.
    - **Within the bound:** at most 6 levels of re-splitting (`MAX_SPLIT_DEPTH`).
  - **How it is cut:** only between units, never inside a folder entry's move or between a statement and its
    registration, into `reason.gas.suggestedParts` pieces (at least 2) of near-equal unit counts, in order.
    - Each piece carries its units' effects, renumbered (`args.part` / `args.parts`), and its share of the part's
      measured gas (by actions), so a piece can be packed with a neighbour in an atomic batch. The pieces of one part
      never fit one batch together: their sum is over the cap.
    - Each is planned just in time and prompts once. The refused part never reached the wallet.
    - The pieces' actions differ from each other and from the refused part, so the twin guard never holds one as
      another.
  - **What the person sees:** `SequenceProgress.total` grows mid-save ("approve part 4 of 6"). The record's history
    says why: "part 3 was too large for one transaction: split into 2".
  - **More approvals than the review said: asked first** (`SequenceOpts.resplit`, default `"ask"`). The approvals are
    counted as the review counts them (one per part, or the atomic batches the parts pack into with a wallet that
    runs calls atomically). When the cut needs more, the save stops before asking for any of them: PARTIAL (or
    NOT_STARTED), `reason: { code: "RESPLIT", retry: "after-review", prompts: { before, now } }`. Say "This save now
    needs N approvals (it was M). Continue?"; Continue is `resume(sequenceId)`, and Cancel leaves the save as it is
    (PARTIAL, "k of N saved", resumable later; `abandon` only to discard it). No stop when the count is unchanged
    (an atomic wallet packs a piece with the next part). `resplit: "continue"` goes on in the same call, for an app
    that told the person up front.
  - **When it can't be cut:** the save stops as before (NOT_STARTED or PARTIAL), with `reason.gas`
    `{ estimate, cap, suggestedParts }` so a page can say "this needs N publications". A part of one unit (a single
    statement or entry over the cap) stops with `retry: "never"`.
- **Part by part otherwise:** each part is planned just before it is sent and sent only after the previous one
  committed. The EFS native nonce is inside the intent, and the wallet assigns only the transaction nonce, so a
  native-nonce gap cannot happen.
- **The record:** the sequence record (`efs-sdk-sequence/1`, journal storage v2) holds every part, and `partsHash`, the
  hash of their content (actions, bodies, effects, units, gas figures, split depth, deadline window) as the SDK last set
  them: resume refuses parts that don't hash to it (RECORD_DAMAGED, nothing sent). A record written before the field
  resumes as before. Before any wallet request, `send` and an atomic batch re-derive each plan's calldata and digest
  from its own fields and this deployment (RECORD_DAMAGED if they differ, nothing sent), and a part resent after a funds
  refusal goes only as the plan it recorded. The result, `SequenceProgress`, gives `state`, `total`, `committed`,
  `current` (index, plan, attempt stage), `mode`, a `reason` and `notices` (what its sends met, from the same record:
  its parts' `notices` in part order, each code and figures once; absent when none; PM, R2, 2026-12-05).
- **The states:** COMPLETE is the only success. PARTIAL means some parts committed and the save stopped. For an
  upload, the file appears only when its last part, the finish, commits. IN_FLIGHT means a part was sent and is not
  decided yet.
- **`settleMs` (default 60 s)** bounds each wait for a sent part (its receipt, then its ledger decision). It
  never turns "no receipt yet" into a failure: a part still undecided when it runs out stays SUBMITTED in the
  journal, the save answers IN_FLIGHT (reason NOT_YET_DECIDABLE, "Saved · confirming"), and `reconcileSequence` or
  `resume` settles it from the ledger later, sending nothing again. With the default, one call carries a
  part-by-part save through every part, one prompt per part; `0` returns right after the first send.
- **`onProgress(p, e)`** (runSequence and resume) is for live UI only, e.g. "Approve part 2 of 5 in your wallet".
  `e` is `{ kind: "wallet-request"; parts }` just before each wallet prompt (after the write-ahead record, so
  `p.current.stage` is SUBMISSION_POSSIBLE; several parts in one EIP-5792 request; never for a local account or a
  part that is not sent), `{ kind: "wallet-answer"; parts; reason }` as soon as a send comes back AMBIGUOUS after
  the wallet or its node answered (INSUFFICIENT_FUNDS above all, so the page can show "Your wallet needs enough to
  cover the gas limit" at once while the save checks the ledger for its settle window; also WALLET_DISCONNECTED,
  WALLET_CHAIN_DISCONNECTED and RESPONSE_LOST, and only these: `WALLET_ANSWER_CODES`, an allow-list, so a new
  AMBIGUOUS code reports nothing until someone decides it should; `reason.code` is typed `WalletAnswerCode`),
  `{ kind: "notice"; parts; reason }` once per save and code (for TIP_OVER_CEILING, and figures) on the writer, on the
  first part whose send came back SUBMITTED, or AMBIGUOUS (it may still land), with that notice (FIXED_FEE_CHANGED:
  the chain's base fee is not the one its deployment document states, above or below; the save went on at the chain's.
  Say "This network's fee changed. Writes still work; the app's network settings need updating."; wei figures only in
  `reason.detail`. TIP_OVER_CEILING: the node's tip was over the ceiling and the save offered the ceiling; show
  `reason.detail`, figures in `reason.tip`), or `{ kind: "committed"; index }` as each part commits. Narrow on `kind`
  for each: a handler written as "wallet-request, else a part index" must handle the new kind. It is advisory: not
  awaited, anything it throws is ignored, and a missed or extra event changes nothing. The returned
  `SequenceProgress`, the journal and reconcile stay the truth about what was sent.
- **A wallet that moves:** before each send the wallet's chain and accounts are re-read. If they are not the
  plan's, nothing is sent and the journal is untouched: NOT_SENT with reason WALLET_MISMATCH (`retry: "transient"`,
  `reason.wallet` = expected vs actual). Remaining parts are never sent under another account. Switch the wallet
  back, then `resume(id)`.
- **A wallet reply without a usable hash:** a direct `eth_sendTransaction` reply is submission evidence only if
  it is a nonzero 32-byte hex string. Missing, malformed or zero replies leave the write-ahead attempt
  SUBMISSION_POSSIBLE with its fee notices. The send is AMBIGUOUS (`retry: "after-reconcile"`): no receipt wait,
  and the same plan is not sent again. An unusable hash in an older SUBMITTED record is not returned as evidence.
- **A throw is never "nothing was saved":** every fault thrown out of `runSequence` or `resume` is an `EfsFault`
  with plain properties `sequenceId?`, `mayHaveSent` and `sequenceMayHaveSent`. `mayHaveSent` means this call may have
  broadcast something: it wrote a part's write-ahead record before the throw (e.g. IndexedDB went away while the
  person was in the wallet app, or the caller aborted after the wallet sent). `sequenceMayHaveSent` means some part
  of this save may be on chain, from this call or an earlier one, and is true when the record could not be read.
  `sequenceId` is there once the record exists (always for resume). A missing record (cleared, or written to
  another journal) proves nothing either: `sequenceMayHaveSent` is false only when the record was read and shows no
  part ever past its write-ahead. When either flag is true, say "may have been
  saved — checking" and `reconcileSequence(sequenceId)` once the cause is fixed: the ledger decides, and nothing is
  sent twice. Journal failures up to and including the write-ahead write are not thrown: they return NOT_SENT
  JOURNAL_UNAVAILABLE. A non-EfsFault error is rethrown as INVARIANT with the original as `cause`.
- **One publication, one wallet request:** within one `runSequence` or `resume` a part is planned once, and resume never
  sends a part that is in flight. A second save of the same parts (a double submit, or the same parts saved again)
  is planned afresh, with a new plan id. Before the wallet, the journal checks it under the account's lock, for
  single parts and batches alike:
  - **While the first attempt is open** (SUBMISSION_POSSIBLE or SUBMITTED, or COMMITTED and not yet final):
    - the send is NOT_SENT and the save is NOT_STARTED, with reason ALREADY_ATTEMPTED (`retry: "after-reconcile"`);
    - the reason's `twin` names the earlier attempt, `{ planId, stage, sequenceId?, relation }`, with `sequenceId`
      when the journal holds its save;
    - settle that one with `reconcileSequence(sequenceId)` (or `reconcile(planId)`), keep it tracked, and abandon the
      second.
    A committed attempt is held until it is final because a PUBLISH repeats without a revert: the record only gains
    an occurrence. Except for content (below), a part of PUBLISHes alone would otherwise go out a second time.
  - **Content parts go past a committed twin.** A content part is one whose every action is a PUBLISH of the
    deployment's `files-bytes/1` or `files-span/1` (a file's chunks and spans; the planner builds them without
    reading the chain). Its twin holds it only while the twin may still go out (SUBMISSION_POSSIBLE or SUBMITTED: the
    two may share the ledger nonce). Once the twin is COMMITTED, final or not, the part is sent. What the repeat does
    on chain:
    - each record gains one more occurrence, an admission row and its postings (the record read's `occurrences`
      counts it);
    - its bytes, its id, and every file read (openFile, readBytes, the revision a path resolves to) are unchanged.
    This already happened before, once the twin was final: the rule only removes the wait (64 blocks on a quiet
    anvil, about 13 minutes on Sepolia) and adds no new kind of state. Measured on prague, one republished 8,192-byte
    chunk adds about 297k gas to a part (the model: publishExisting + perByte × 8,192 = 273,391). Every other part
    (a BIND, a mark, a tag, a text/1 record, a part that mixes content with anything else) keeps the hold.
  - **Once the first is final:** the journal lets go. Every planner part that binds, masks, releases or creates is
    refused by the ledger in simulation, so the save is STALE: E_CAS for BIND, UNBIND and RELEASE (each carries the
    revision it expects), and E_SUBJECT_EXISTS for a CREATE with the same salt. A part of PUBLISHes alone is not
    refused: saved again after its first attempt is final, it goes out, and its records gain an occurrence each
    (their bytes and ids don't change).
  - **NOT_SENT with ALREADY_ATTEMPTED means "this call sent nothing", never "nothing was saved".** The twin may
    land, or have landed already.
  - **When the hold ends:** a twin left at SUBMISSION_POSSIBLE (a tab that crashed, or a wallet popup whose answer
    was lost) holds the same publication until someone reconciles it. Reconcile then decides it from the ledger:
    COMMITTED (the ledger refuses the repeat, as above, or a content part goes), or NOT_COMMITTED_PROVEN once its
    deadline has passed, and then the repeat may go out.

  Only the same publication (the same actions and bodies) from the same account is held back by the twin rule. Any
  other save goes out as usual, unless it would reuse an unmined ledger nonce (next).

  **A second save while the first one's transaction is unmined** (PM rulings 2026-12-11). Each part is planned just
  before it is sent, with the principal's ledger nonce at the latest block. A save started while another save's
  transaction from the same account waits to be mined therefore takes that transaction's nonce. The ledger admits one
  plan per nonce, so at most one of the two could land, and the other would revert on chain with its fee spent. The
  journal checks it under the account's lock, after the twin check and before the fee, expiry and estimate checks, for
  single parts and batches alike (every part of a batch):
  - **Candidates:** attempts of this journal, another plan id of the same account, deployment and principal, with the
    same nonce, SUBMISSION_POSSIBLE or SUBMITTED. A COMMITTED attempt has spent its nonce, so a plan of it is the
    ledger's to refuse (STALE). No candidate, no read (the normal send).
  - **Decided by a read at the send:** one batched request for every candidate of the plan (of every part, for a
    batch): each hashed candidate's receipt (eth_getTransactionReceipt on its `txHash`) and the latest block
    (eth_getBlockByNumber, the chain's clock). Only a null receipt reply means no receipt yet (`why: "pending"`,
    "still on its way"). A non-null reply must name the requested transaction hash, compared without case. A read
    that lacks a usable matching reply, including a revert for another transaction, fails over to another endpoint
    if available; if none can answer, the nonce stays held (`why: "unchecked"`, "could not be checked"). A matching
    receipt of either status ends the hold. Success: the nonce moved (a plan made before that is STALE; one made after takes the
    next nonce). Reverted: the nonce is unspent and that transaction can't land short of a reorg, so the plan goes at
    that nonce at once, without waiting for the earlier one's deadline. Never decided from the stage alone.
  - **Past its deadline on the chain's clock:** a candidate whose deadline is behind the latest block's timestamp
    holds nothing, mined or not, hash or not: the ledger refuses it in any later block. No reconcile is needed. When
    the read fails, no deadline is applied (fail closed). The device's clock is never used.
  - **No transaction hash recorded:** the wallet may already have broadcast, even if it returned no usable hash.
    The nonce stays held by default (`why: "unchecked"`, `unanswered: true`, `retry: "after-review"`); there is no
    hash to check for a receipt. Ask the person to check wallet activity and reconcile the earlier save, and to
    reject any still-open request. If they still choose "Send anyway", pass `passHold: nonceHolder.planId`
    (SendOpts: `send`, `runSequence`, `resume` and the batch, which a save passes to every send). Only the named
    attempt with no recorded hash is passed. A holder with a hash (pending, or one whose receipt could not be read)
    never is. An unusable hash stored by an older SDK is unchecked and cannot be passed; no receipt is requested
    for it. The new attempt records a passed hold as `passedHold: { planId, at }`. If the earlier transaction already
    went out, or an open request is approved later, the two can compete for one nonce and one can revert at a fee.
    That is the risk of overriding the hold.
  - The send is NOT_SENT, nothing is journaled and no wallet is asked (a local account signs nothing). Reason
    NONCE_IN_FLIGHT, with `nonceHolder: { planId, stage, sequenceId?, nonce, why, unanswered? }` naming the attempt.
    `retry` is "transient" (Continue once it is mined, or once the read works), or "after-review" for a candidate
    with no hash (above). A save stops as it does at the lock: NOT_STARTED (or PARTIAL),
    resumable. It doesn't wait in `runSequence`: the holder's own save plans its next part as soon as it is mined, so
    the two would compete for the next nonce again.
  - Copy: "Waiting for your earlier save to confirm" (pending), "Couldn't check your earlier save" (unchecked); show
    the earlier save by `nonceHolder.sequenceId`.
  - **Limitation: only this journal's attempts.** An attempt journaled elsewhere is not seen: another origin or app,
    another device, another process with its own `fileJournal` directory, a `memoryJournal` per tab, or a transaction
    sent from the wallet outside the SDK. There both plans still reach the wallet, and one reverts on chain (fee spent),
    stays in flight until finality proves it EXPIRED, and resume completes it. Tabs and workers of one origin share
    the `indexedDbJournal`, so they are covered.

  **Two different saves can share a publication.** A part of PUBLISHes alone is the same publication whenever the
  same bytes are saved twice: one image into two folders, a big file uploaded again, two files with the same first
  16 KiB, or an edit that changed only the end of a file. The second save's identical part is held while the first
  save's part may still go out (and, for a part that is not content, until it is final).
  - `twin.relation` tells the cases apart, so a page never guesses from a file name:
    - `"same-save"`: the two saves are one publication: every part of each, its actions and bodies in order (wherever
      the parts are cut), is identical. The same thing saved again (a double click, another tab): "Already being
      saved."
    - `"shared-part"`: the held part is one the earlier save also publishes, and the saves differ elsewhere. Say that
      another save is publishing the same data and this one continues after it, never "this is already being saved".
    - A save is the journal's open save (sequence) that holds the attempt; a plan sent outside a save is its own
      one-part save.
  - `twin.sequenceId` names the earlier save, to show its progress.
  - The planner publishes each record once per save (a repeated chunk or subtree is published at its first
    occurrence), so a save is never held by its own parts.
  - Final means the admission's block is at or below the endpoint's `finalized` block. On anvil (the fixture and
    local chains) that tag is 2 × 32 slots behind the latest block, 64 blocks. Anvil mines one block per transaction,
    so on a quiet local chain a hold lasts until 64 more blocks are mined. On Sepolia and mainnet it is about two
    epochs, roughly 13 minutes.

  Plan-time reuse (not built: LIMITATIONS.md) will satisfy such a part without a send.
- **Each part keeps its `deadlineSeconds`:** it is applied each time the part is planned, including on resume.
- **Wallet errors:** NOT_SENT only for errors that mean the request was refused before signing; the attempt is
  stamped NOT_SENT, so nothing waits on it. They are 4001 USER_REJECTED and 4100 WALLET_UNAUTHORIZED
  (`retry: "transient"`), and 4200 WALLET_UNSUPPORTED and -32602 WALLET_INVALID_PARAMS (`retry: "never"`: the same
  wallet request will not work; for wallet_sendCalls, the save goes on part by part). EIP-5792's own refusals of
  wallet_sendCalls are NOT_SENT too: 5740 LIMIT_EXCEEDED (`retry: "after-replan"`: smaller batches), 5700, 5710
  and 5760 WALLET_UNSUPPORTED, and 5750 USER_REJECTED (`retry: "transient"`: part by part). A disconnect, 4900
  WALLET_DISCONNECTED or 4901 WALLET_CHAIN_DISCONNECTED, can be raised after the wallet relayed, so it is AMBIGUOUS
  with that named reason (`retry: "after-reconcile"`: "Your wallet lost its connection; checking whether the save
  went out"), as is any other wallet error or a lost response: the part stays in flight until reconcile decides.
  - **A node saw it, whatever the code:** an error that says "already known", "known transaction", "nonce too low"
    or "replacement transaction underpriced" (whole words, any case), in its message or anything nested in it (the
    same search as insufficient funds), is AMBIGUOUS RESPONSE_LOST (`retry: "after-reconcile"`; the detail names
    the node's words), even under one of the NOT_SENT codes above: a node can't see an unsigned request, so it was
    never refused before signing. MetaMask wraps the node's answer in -32603 "Internal JSON-RPC error" (in `data`,
    `data.cause` or `data.originalError`), Rabby passes it through as -32000, and viem carries it in `details` down
    its `cause` chain. A v1 SDK read MetaMask's "already known" as a revert, which risks sending one save twice.
    These words come before insufficient funds (below): an error that says both (a wallet reporting two endpoints'
    answers) is RESPONSE_LOST, never a funds refusal the same plan may be sent again for. A local account's
    broadcast the node refuses in these words is AMBIGUOUS too, as is every refusal of eth_sendRawTransaction other
    than insufficient funds. The match can't come from the request echoed into an error: every phrase has a space,
    and the request is hex and addresses (no free text).
- **Insufficient funds:** a wallet or node that refuses the transaction because the account can't cover its gas
  limit at the current fees (the words "insufficient funds" in the error or one nested in it, whatever its code, on
  eth_sendTransaction, wallet_sendCalls or a local account's eth_sendRawTransaction, unless it also says a node saw
  the transaction, above) is AMBIGUOUS
  `INSUFFICIENT_FUNDS` (`retry: "after-reconcile"`): the refusal comes after signing, and a wallet that queued the
  signed transaction could still send it. A single send carries `reason.funds.gasLimit`, the limit it asked for; a
  batch carries none (the wallet sets each call's gas) and keeps its batch size. The detail says "the wallet needs
  enough to cover the gas limit of N; a save is charged only the gas it uses", and the copy should say the same: the
  limit, never the cost. The part stays in flight, and the attempt's journal entry records the refusal
  (`history[].refusal: "INSUFFICIENT_FUNDS"`).
  - **Sending it again is the same plan.** Once the account is topped up, Send again (`resume(sequenceId)`, or
    `send(plan)` with the same plan) sends the same plan, with the same ledger nonce and digest. It goes through the
    account lock, the twin guard and the estimate like a first send; the only rule relaxed is "this plan id is never
    sent twice". It applies only when the attempt's latest entry is the funds refusal and no wallet ever returned a
    hash for it (`fundsResendable`). Every other attempt in flight (a lost response, a disconnect) still waits for
    reconcile. A local account's refusal counts only when it came from the first endpoint that took the signed
    transaction: after a transport failure the original may be out, so a later endpoint's funds answer is a lost
    response.
  - **If the wallet had queued the original** and it landed meanwhile, the resend's estimate fails (`AlreadyAdmitted`):
    STALE, nothing is sent, and reconcile finds the attempt COMMITTED. At most one of them is ever admitted.
  - **Near the deadline:** with under a minute (`RESEND_MARGIN_SECONDS`, 60) between the latest block and the plan's
    deadline, it is not sent again; it waits for reconcile, then EXPIRED, then Send again with a new plan.
  - A save sent as an atomic batch goes again part by part, each part as its own same plan.

  A wallet that
  disables its confirm button instead (MetaMask) leaves the person only Reject, which is a plain 4001
  USER_REJECTED. eth_estimateGas is never asked with fee fields, so it never answers for funds.
- **EXPIRED:** a part that was sent and never committed, then proven not committed (a finalized block past its
  deadline, or its nonce finalized for another plan) without a reorg, is NOT_STARTED or PARTIAL with reason EXPIRED
  (`retry: "transient"`), never a bare "not sent": "This save didn't go through — Send again" (resume, the
  person's click). It clears when the part is planned again.
- **`current.deadline`, `current.checkedAt`, `current.pastDeadline`:** for a planned part, its plan's deadline
  (unix seconds, bigint), the latest block the last reconcile read (`{ blockNumber, timestamp }`), and whether that
  block is past the deadline with the part not committed there. Judged at the latest block, not a finalized one: a
  reorg could in principle still bring back an inclusion from before the deadline, so it is a reason to release a
  hold, never "not saved". EXPIRED, which waits for a finalized block past the deadline, is the proof. All three
  come from the sequence record, with no journal or chain read of their own.
- **`current.txHash`, `current.receipt`:** the current attempt's transaction hash when one is known, and the last
  receipt read for it, a REPORT and never a stage: `{ status: "success" | "reverted"; at: BlockRef }` (the block the
  transaction is in) or `{ status: "none"; readAt: number }` (not mined when read; milliseconds since the epoch, this
  device's clock, since a missing receipt names no block). It is not final: a reorg can change it, and `stage` stays
  SUBMITTED until reconcile proves the outcome from the ledger. "reverted" lets a page say "the transaction failed on
  chain" while the part stays in flight until EXPIRED; nothing in the SDK acts on it except the nonce rule, which reads
  its own receipt at the send. Absent when no receipt was read: a failed read writes nothing and changes nothing else.
  Kept on the attempt record (`receipt`), so it survives a reload. Where it comes from: the receipt wait after a send
  (`waitForReceipt`, which now returns what it saw), the nonce rule's read, and one read per sequence reconcile
  (runSequence, resume, reconcileSequence, abandon) for each part on its way with a hash and no mined receipt kept
  (after a reload, or a wait that ran out). "success" usually shows only briefly: the same reconcile commits the part.
- **`effect`:** `SequenceProgress.effect` names what the save is for, `{ kind: "files.edit", file, revision }` when
  its parts carry one file edit (planEditFile's `files.edit` effect). It is stored when runSequence starts, so
  `pendingSequences` names the file after a reload ("readme.txt: Partially saved") and a client can hold new saves
  per file. Display and blocking data only: it never changes what resume sends. Saves started before it have none
  (hold account-wide for those).
- **The other calls:** `pendingSequences()` lists open saves (the "2 of 5 saved — Continue" state).
  `reconcileSequence(id)` settles from the ledger and never prompts, so it is safe on every app start.
  `resume(id)` continues, and is the only sequence call that may prompt. `abandon(id)` stops offering to continue:
  committed parts stay on chain, and abandoning is not undoing.

### Finality, reorgs and the wallet-free view (0.1)

- **Finality:** a COMMITTED reconcile carries `final`. While it is false, the admission is not yet at a finalized
  block, the attempt stays in `pending()`, and reconcile keeps re-checking it. Sequences carry the same `final`, and
  a COMPLETE sequence stays in `pendingSequences` until it is final. Client vocabulary: "Saved · confirming" for
  COMPLETE with `final: false`, then "Saved".
- **Reorgs:** if a re-check no longer finds the admission at the latest block, and the block the attempt was seen
  committed at (its `committedAt`) is no longer canonical there, reconcile answers UNKNOWN with reason REORGED. An
  endpoint behind that block is UNKNOWN `BEHIND`, the attempt untouched; a final admission is never moved back; and
  this plan's digest at the finalized block is COMMITTED (final) whatever an older pin said. An attempt without
  `committedAt` (recorded by an SDK before it) is never moved back by a read at the latest block: it stays COMMITTED
  until a finalized block shows it (final) or a finalized block past the deadline lacks it (NOT_COMMITTED_PROVEN). A
  read that proves nothing (UNKNOWN for any other reason) never moves an attempt or its save. On REORGED the attempt
  goes back to SUBMISSION_POSSIBLE, and a COMPLETE sequence becomes IN_FLIGHT. The part remembers the reorg, so
  every later progress for that save (`reconcileSequence`, `pendingSequences`, `resume`) carries the reason:
  - **REORGED** (`retry: "after-reconcile"`): the part is in flight again and may be re-included. Wait: "This save
    was undone by the network — checking". `resume` sends nothing while it is in flight.
  - **REORGED_DROPPED** (`retry: "transient"`): a finalized block past the plan's deadline proves it was not
    committed. Offer "This save was undone by the network — Send again"; `resume` re-plans and sends that part, and
    only when the person clicks.
  The reason clears when the part commits again (re-included) or is sent again.
- **Unreadable finalized block:** if the finalized-block read fails (an endpoint without the "finalized" tag, or a
  finalized block from before the deployment), COMMITTED at latest is still decided, with `final: false`, and
  NOT_COMMITTED_PROVEN still requires a successful finalized read.
- **`openJournal(efs, { journal })`:** sequences with no wallet. `pendingSequences({ account? })` covers one
  account, or every account on this deployment, and `reconcileSequence(id)` settles from the ledger alone. Both
  never prompt and create nothing. Each `SequenceProgress` names its `account`. Continue means: connect, create a
  writer for that account, and `resume(id)`. A writer for another account refuses with MISUSE.

### Editing a file (`planEditFile`, 0.1)

`planEditFile(efs, writer, { file, base, content, lens?, mediaType? }, opts?)` in `@efs/sdk/files` plans a new revision
of an existing file, opened by object link. It touches only the file and its HEAD: no name, folder or path, so it
does not wait on the tags-vs-directories ruling. Planning reads the chain at one basis and never calls the wallet
(only `writer.principal` is used). `file` is a `FileRef` and `base` a `RevisionRef`, the revision the person was
editing: `revisionOf(opened)` makes it from the `OpenedFile` they opened (`OpenedFile.revision` is only its id, and
passing that, or the open result, is MISUSE). `lens` is the Lens they opened the file under.

```ts
type EditPlanResult =
  | { status: "PLANNED"; parts: SequencePartInput[]; review: EditReview; basis }   // always parts: runSequence(parts)
  | { status: "BASE_CHANGED"; head: RevisionRef | null; basis }  // HEAD under the Lens is not `base` (null: no HEAD)
  | { status: "UNCHANGED"; head: RevisionRef; headAuthor; basis } // the base's own content again: nothing to save
  | { status: "TOO_LARGE"; reason }                              // more than maxParts publications, or a huge locator
  | { status: "LOCATION_UNVERIFIED"; check }                     // external content that didn't read as these bytes
  | { status: "UNKNOWN"; reason; basis? };                        // the chain could not be read: nothing decided
```
- **What is published:** a `files-child/1` revision whose parent is `base`, and `BIND(HEAD, file, 0 → revision)`.
  `content` is bytes or `{ kind: "external", length, sha256, locator }`. An external locator nobody could read is
  MISUSE before anything is read or sent (`details.why`: MALFORMED, UNSUPPORTED_LOCATOR); check one as it is typed
  with `checkLocator(locator)` (`@efs/sdk`). A location a reader's policy blocks (https off, no gateway named) is
  still writable: read policy is each reader's. Bytes that fit one record body
  (`maxBodyBytes − 96`) go inline in the revision; larger bytes are chunked canonically (`efs/chunking/1`) under a
  `files-content/1` descriptor (layout `chunk` for one chunk, `span` for a tree). External content is a
  `files-external/1` locator over the empty sentinel chunk.
- **Media type (contracts C4):** a descriptor declares it as the rest of its body (`files-content/1` after its ten
  words, `files-external/1` after the locator; at most 255 bytes, `""` = unknown). Omitted, the edit keeps the base
  revision's type, read at the same basis (a base that cannot be read is UNKNOWN, never "no type"). `mediaType`
  names one: the type and subtype are lowercased, parameters kept as given, and a string the chain's grammar refuses
  throws MISUSE (`details: { mediaType, code }`, the chain's refusal code) before anything is read, so it is never a
  revert. `""` declares none. Only a descriptor carries a type, so bytes small enough to sit inline are stored as one
  chunk (layout `chunk`: two more records and their gas, shown in the review) when the edit declares or keeps one;
  `mediaType: ""` keeps a small file inline. `review.mediaType` is what the new revision declares, and
  `OpenedFile.mediaType` reads it back.
- **Never a silent overwrite:** first the base check (the file's HEAD under the Lens must still be `base`), then a
  compare-and-swap. The bind carries the editor's own HEAD binding revision as `expectedRevision`, so if another
  save by the same account lands first, the ledger refuses this one: `runSequence` reports reason STALE,
  `retry: "after-replan"`, `revert.error === "E_CAS"`. In a split edit whose content parts already committed, this
  is PARTIAL, and Continue cannot succeed (the same bind would be refused again). The client abandons that sequence
  ("This file changed since you opened it") and plans again from the new base. When `base` is another author's revision
  (`review.guard: "lens"`), the read-set guard covers it on chain (`review.chainChecked`): the save guards your HEAD
  and the HEAD of every Lens author up to and including the base's, read in one `LedgerViews.heads` call and checked against
  the Lens reader's selection (each before the base's author UNSET or RELEASED, the base's author's head the
  selection, your head the one the CAS read; anything else fails over). If any of them moves first, the ledger refuses
  the edit: STALE, `revert.error === "E_READSET_STALE"`, handled as E_CAS is. A statement by an author after the base's
  doesn't stop it. `chainChecked` is false for an unguarded writer: then only the planning-time base check covers a
  "lens" base. A full 64-author Lens deciding at its last author, with you outside it, needs 65 heads, one more
  than a guard names: the save is guarded by you, the base's author and the Lens before it up to the limit (every
  head still checked at planning), it is never refused for it, and `chainChecked` is false.
- **Splitting:** chunks and spans go through `splitPublications` under the per-transaction gas cap. The finish
  (descriptor, revision and HEAD bind) stays in one publication, so the edit appears atomically when the last part
  commits. The model is `gasPlanFor(efs.deployment)` (`opts.gasModel` overrides; without either, planning is
  UNKNOWN). `opts.maxParts` (default 64) bounds the save. Over it, TOO_LARGE carries `reason.parts`: `{ maxParts,
  partsNeeded }` once the save was split (exact: planned with `maxParts: partsNeeded` it takes that many), or `{
  maxParts, partsNeededAtLeast }` when the bytes alone are over the limit and nothing was split (a floor: the bytes
  over the per-publication body limit; headers, spans and the finish can need more, so a limit raised to the floor
  can still be refused, then with the exact count). The same holds for planCreateFile and the other folder, tag and
  topic-statement planners (their counts are always exact). Never parse `detail` for these numbers.
- **`review`:** `file`, `base`, the new `revision` id, `author` (the writer's principal), `size`, `sha256`,
  `layout` (`inline` | `chunk` | `span` | `external`), `mediaType` (`""`: none), `parts`, `prompts { sequential, atomicBatch }` (approvals part by part, and with an
  atomic EIP-5792 wallet: the number of gas-packed batches, often equal to `sequential` for content, always on a
  fixed-fee chain),
  `gas { perPart, schedule }`, `records`, `expectedRevision`, `guard` and `visibleInLens`. `visibleInLens` is false
  when the edited Lens leaves the author out, or puts an earlier author of this HEAD first: the save still lands,
  but that view keeps showing the other revision. To show the author's own version first, open the file and plan
  the edit under the same `efs.lens.mineFirst(account, lens)`, where `lens` is the Lens the view uses.
  `mineFirst(account)` alone wraps the client's default Lens, and an edit planned under a Lens other than the one the
  file was opened in checks `base` against that Lens's HEAD, which can be another revision: BASE_CHANGED.
- **Effects:** every part carries one `files.edit` effect with the same facts as strings (`mediaType` only when one is
  declared), plus `part`, `parts` and
  `stage` (`content` stores bytes only; `finish` moves HEAD), so a resumed save can still describe itself.
- **UNCHANGED** (seeder finding F4): the new revision would carry exactly the base's content, the same descriptor
  record (so the same bytes, media type and location) or the same inline bytes, so nothing is planned and no no-op
  revision is stacked on the file's history. The base check comes first: a stale base is BASE_CHANGED even with
  identical bytes. `headAuthor` is whose version the base is; an identical save never makes you an author.
- **BASE_CHANGED** also carries `headAuthor` and `headAdmission` (the admission that last set that HEAD). Compare
  `headAdmission` with `basis.admissions` of the read the edit began from (`OpenResult.basis`): at or below it, the
  head was already there (for example your own version, now first because you connected); above it, someone saved
  after you opened the file. Every `Basis` from the pin now carries `admissions` (describe().admissions).

### Folders (0.1)

A folder is a `files-directory/1` record (`FolderRef { kind: "folder", directory, owner? }`): its body is
`(creatorPrincipal, salt)` and only its creator may publish it, so its id is its permanent link and names one folder
of one owner forever (never REUSE another principal's folder record: the chain refuses it). Its entries
are FOLDER bindings, one per author: `(FOLDER, directory, keccak(name)) → target`, where the target is a file
subject or another folder's directory record. The Lens decides which author's entry a name shows (the first author
in Lens order with a bound entry; an earlier author's mask hides the name). Entry planners take the parent
explicitly. A path link names its starting folder by id
(`~efs/o/<folder>/<name>/…`, opened with `openPath`), and the deployment's seeded Directory is reached that way like any other
folder. `openObject(efs, id, { lens? })` says what an
object link's id is, in one batched read: a folder record is `FOLDER { folder, owner }`, a created subject is
`FILE { file, creator, open }` (opened under the Lens), a record of any other Type (a revision, a text, a topic)
`RECORD { typeId }` (its body checked against the id under that Type), anything else `ABSENT_PROVEN`; only input that
is not a 32-byte id is INVALID (no read). A Lens over 64 principals is MISUSE, thrown before any read. The kind is fixed by the id, so the answer never changes. The kind read carries the file's HEAD read in the
same batch (discarded unless the id is a file), and `open` is read at that basis on that endpoint with every openFile
check, so a file link costs the round trips of openFile alone. The kind decides routing, so once an endpoint has read
it and its HEAD or revision read then failed the way a healthy endpoint can (unreachable, a JSON-RPC error, or a
different basis), a read that fails on every endpoint still answers `FILE` with `open` UNKNOWN ("couldn't load, retry"
on the file's own pane). An endpoint whose reply failed validation in that read is not consistent, and its kind is
dropped. The whole answer is UNKNOWN when no consistent endpoint read the kind, or when endpoints disagree on it.
`efs.lens.place({ reader, owner, base })` builds a place's
Lens: the reader, then the owner (`FolderRef.owner`; `owner: null` leaves it out), then `base`, each once.

**A folder's name for a breadcrumb:** `folderNames(efs, [{ folder, reader? }], { lens?, scan? })`, the folder twin of
tags' `fileNames`, for a folder reached by its link ("Root > … > Guides" instead of an id). A name is a FOLDER entry
pointing at the folder, read from its backlink list. The rule, in order (spec §3.7): the reader's own entry in their
home or a folder they created (default reader: the Lens's first principal); the folder's creator's entry; the first
Lens author, in Lens order, with an entry; else `null`. **Never a stranger outside the Lens**, so a spammed folder
can't be renamed in someone's breadcrumb, and never the public tier. Newest entry first within one author; an entry
counts only while its author still binds this folder there. Each row is `{ folder, name: { text, author, parent, why
} | null, creator, complete }`. The checks are the read audit's: the slice must be the length asked and strictly
increase; each position cell is bound back to (parent, name) by positionKey; the name is the hash-checked name
record; the creator, and the reader's folder ownership, come from hash-checked folder records. A reply that fails a
check is UNKNOWN, never a name. Bounds: any number of folders a call (the reads go in the endpoint's batches, its `maxBatch`, each with its own
timeout), the newest `scan` (default 16, up to 65,535: postingSliceOf's uint16 count) entries of each list, one basis.
`fileNames` is bounded the same way. **`complete` has two meanings:**
- the list is vouched for (coverage COMPLETE) and was read to its end: a `null` is proven absent;
- the reader's own name was found: nothing older can outrank the reader's newest entry.
A creator's or a Lens author's name found in a partial scan is **not** proven (an older reader's or creator's entry
beyond `scan` could outrank it), so it comes with `complete: false`: show it, but not as final. One call names one
level. A breadcrumb walks up through `name.parent`, and placements can form cycles (two authors linking each other's
folders, no lie needed), so the walk must keep a visited set of directory ids and a depth cap, and show a cycle as a
state, never a hang.

**Homes.** Wherever a folder parent is taken, a home is too: `{ kind: "home", address }` (`HomeRef`; the union is
`ParentRef`). A home is an address as a folder parent: its entries are FOLDER bindings at the left-padded address,
the word the gateway's `/0x<address>/…` serves (FilesFinalValidator admits an address-shaped parent), so anyone can
attach files and folders to anyone's address and the Lens decides whose show. A home always exists (any address but
zero; zero or a malformed address is MISUSE), so it is never ABSENT_PROVEN or INVALID: an untouched home is an empty
COMPLETE page. Its `owner` is the address's author identity at the read's block, the gateway's `Keys.principalFor`:
the key principal (the padded address) of a key account, an EIP-7702 account with exactly the `ef0100 ‖ address`
designator included, and the Realm's contract principal of a contract, so a Safe's home shows the Safe's own entries.
It is true only as of that basis and can change: a counterfactual Safe's address is a key home until code lands
there, and a key home again if the code is removed (the standard 7702 designator keeps the key owner). Never cache it
across bases. The SDK reads it with one deployless probe in the same batch. `openHome(efs, address, { reader?, base? })` → `PRESENT { home (with owner), lens }` | `UNKNOWN`: the Lens to
show a home under is the reader, then its owner, then `base`. `openPath` takes a `HomeLink` with names
(`/0x<address>/photos/cat.jpg`) the same way, under the caller's `lens` (the link's suggestion once the reader accepts
it, `acceptSuggestedLens`; then it reads no owner first) or that default. An address-shaped word (12 leading zero bytes) given as a folder's `directory` is MISUSE: it names a home. Every write planner
takes a home as a parent (create, move to or from it, `via` from it, remove, restore, hide, unhide), and
`listRemoved` lists a home's removed entries. In effects and reviews' `folder` words a home is its padded address.

**Shared root.** Use `{ kind: "root" }` (`RootRef` in `@efs/sdk/files`) for top-level names. It always exists:
the FOLDER subject is `ROOT_PLACE` (the Keccak-256 hash of `efs/place/root/1`), with no record, registration or owner.
Pass the reader's Lens, not a path or home ViewLens. `listFolder(efs, { kind: "root" }, { lens })` lists named
entries; `subFolders` at the same parent lists child marks separately. A file named `efs` and the place `/efs/`
can coexist. With `paths: true`, `openPlaceLink` looks up a top-level name at this parent; a trailing slash
opens only the place. No fallback to the seeded Directory: use an explicit `FolderRef` or its object link there.

**Shared paths.** Wherever a folder parent is taken, a shared path is too: `{ kind: "path", words }` (`PathRef`, the
same shape as a `PlaceRef` path; the union is `ParentRef`). It is a registered topic as a place for named entries
(contracts 382ca33, the shared-paths release): `/cars/tesla/readme.txt` is the FOLDER binding (the id of
`/cars/tesla`, keccak("readme.txt")) → the file. Nobody owns one: it has no `owner`, anyone may enter a name there,
and the Lens decides whose entries show (there is no owner-first default; pass `lens`). `words` are one or more words
(any depth: the chain has no cap, so no read refuses one) already folded and in the topic grammar, else MISUSE before
anything is read. A path exists once its word pages and path records are registered: a listing or lookup of one that
is not is ABSENT_PROVEN ("this shared path is not registered"), never an empty folder. The chain admits an entry at a
path only when the topic was registered STRICTLY BEFORE it (an earlier action of the same publication counts), on
every BIND and on a first hide, so every planner that places a name (create a file or folder, move or link into it,
the test-only lone hide) registers each missing word page, then each missing path record, root first, at the front of
that entry's own publication, once per batch, and counts them in `review.records`; the bind is priced as a folder
entry. A path's sub-paths are not rows of its listing. `topicChildren` lists them, but raw: every author's registered
sub-paths, not filtered by any Lens, so it serves the no-lens (everyone) view only and is never a lens-filtered folder
list (a sub-folder shows for a Lens once a Lens author marks it: contracts step 2). Its tags are another list
(`topicItems`). Not in this release: a folder that is itself a shared path, words below an address, a
roll-up of named entries, and gateway reads (web3:// answers 501 for a topic path). `resolvePath` may start from a
path (`from: { kind: "path", words }`), and a move of a folder into one takes `via: { from: <the path>, segments: []
}`.

**Kinds, one vocabulary in every view** (`VIEW_KINDS` and `ViewKind` from `@efs/sdk`). The same `kinds` array works
in `listFolder` (folders and homes), `topicItems` and `topicItemsMerged`, so one filter control serves them all. A
kind that can't occur in a view matches nothing there, and is counted with what the filter left out
(`skipped.filtered` in folders, `counts.filtered` in topic pages). A string outside the vocabulary is MISUSE: a typo
is never a filter that matches nothing, which a scan from the start would report as COMPLETE and empty.

| kind | folders and homes (`listFolder`) | topic pages (`topicItems`, `topicItemsMerged`) |
|---|---|---|
| `file` | a subject whose HEAD under the Lens is a Files revision | the exact tier: the creator's HEAD names a Files revision (`file` turns the tier on) |
| `folder` | a files-directory/1 record | a files-directory/1 record |
| `other` | a subject with no Files HEAD under the Lens | any other record (its `typeId`), or, with the exact tier, a subject that is not a file |
| `subject` | never | a created subject before the exact tier (can't be asked for with the tier on) |
| `revision` | never | a files-root/1 or files-child/1 record |
| `topic` | never | a topic-word/1 or topic/1 record |
| `address` | never | a padded address |
| `invalid` | a row that breaks a Files rule | never |

**Reads** (`@efs/sdk/files`, all at one block):
- `listFolder(efs, folder, { lens?, kinds?, limit?, cursor?, withSize? })` → `PRESENT { folder, rows, skipped,
  coverage, next? }` | `ABSENT_PROVEN` (no such folder: never "empty") | `UNKNOWN` | `INVALID`. One row per name.
  A row has `name`, `position`, `kind` (`folder` | `file` | `other` | `invalid`), `typeId` (files-directory/1, or the
  HEAD revision's Type), `target`, `author`, `admission`, `head?` and, with `withSize`, `size`. `kinds` is a kind
  filter run by the SDK, counted in `skipped.filtered`; names an earlier author hid are `skipped.hidden`. In this
  generation the chain admits only files and folders as entries, so the kind is the Type. `coverage` is COMPLETE only for a listing scanned from its
  start to its end on one page; a page from a cursor is at most PARTIAL (`RESUMED`); a fresh scan that ended but that
  the index cannot vouch for is PARTIAL `INDEX_PARTIAL`. A page with a `next` can have no visible rows (masks,
  shadowed entries or filters): keep reading. With no `next`, a fresh scan that found nothing but cannot vouch for
  it is UNKNOWN, never an empty folder. The directory scan reserves 1M gas through 32 listed authors, 2M above
  that, for the next candidate and return encoding. A zero scan outside a fresh empty listing, a repeated
  continuation, contradictory scan or coverage metadata, or a disagreement between the page and author lookup at
  the pinned block triggers failover (UNKNOWN, transient RPC_ERROR if all endpoints answer that way).
  A fresh listing whose readers saw the chain move
  (BASIS_STALE) is read again from the start, at most three times, and says so (`rereads`, with every attempt in
  `evidence.attempts`: on a real chain it should stay absent; anvil does it while mining bursts, see
  `tools/anvil-blockhash-repro`); a stale cursor is UNKNOWN with BASIS_STALE,
  `after-replan`: list again from the start. A row with no name record is returned as `invalid`, and the rest of the
  page stands. Cost: three
  round trips per page (the page, its authors, the rows' Types and owners); `withSize` adds one read per file row and
  one more round trip for files stored under a descriptor.
- `walkFolder(efs, folder, opts)` yields every page of a listing, each its own `listFolder` read at a block no older
  than the page before (`atLeast`), and stops after a page with no `next` or after yielding a page that isn't PRESENT.
  A page whose `next` is the cursor it was read from is yielded as UNKNOWN in its place (RPC_ERROR, transient), never
  read again without end. `listFolderAll(efs, folder, { ...opts, maxRows? })` gathers those pages: `PRESENT { folder,
  rows (in listing order), skipped (summed), coverage, next?, pages (PRESENT pages gathered), reason?, basis (the last
  page's) }`, or a first page's own non-PRESENT status. It reads up to `maxRows` rows (default 1,000, at most
  `MAX_FOLDER_ALL_ROWS`, 10,000; the last page asks for no more than are left, so never more) and 1,000 pages: bounds
  per call, not on the listing; pass `next` to continue. A `limit` outside 1 to 64 or a `maxRows` outside its range is
  MISUSE before anything is read. **A listing read over several pages is never COMPLETE**: pages after the first come
  from a cursor, and a resumed page never proves the whole listing, so a listing read to its end that way is PARTIAL
  `RESUMED` with no `next` (`UNKNOWN` if a page said so). COMPLETE (or `INDEX_PARTIAL`) means it fit on one page
  scanned from its start. Stopped early (maxRows, the page bound, a later page that failed, or one whose `next` repeats
  its cursor, with `reason`): PARTIAL `MORE_PAGES` with `next`, to pass back as `cursor`; a page's UNKNOWN read before
  that is not carried. A later page whose cursor went stale (`BASIS_STALE`, retry `after-replan`) is UNKNOWN with that
  reason and no `next`: list again from the start. So "every page was read" is "no `next` and no `reason`", never
  "COMPLETE".
- `lookupEntry(efs, { folder, name }, { lens? })` → `PRESENT { selected, candidates, conflict }` | `MASKED { by,
  candidates }` | `ABSENT_PROVEN` | `UNKNOWN` | `INVALID`. `candidates` is every author in the Lens with an entry at
  that name, in Lens order, each with `firstBound` (when it was first placed); `conflict` when there are several. An
  app that shows same-named entries as a list orders them itself. The `selected` row (a `SelectedEntry`, here and as
  resolvePath's `entry`) also names which binding it is: `revision`, the entry's binding revision (as its candidate
  carries it; a file's version is `head.revision`), and `lensIndex`, the selected author's place in the Lens the read
  used (0 = first, each principal once at its first place), both from the heads read, no extra request. "Following
  latest" looks the name up again; "citing this entry" keeps (author, revision, target): a later change by that author
  has a higher revision, a change by an earlier Lens author a lower `lensIndex`. A head whose state and revision
  disagree is the endpoint's fault (UNKNOWN after fail-over). The `selected` row carries no `typeId`: a lookup reads no record header. listFolder's rows carry it; for one entry, openFile
  (a file) or openObject reads it. Carrying it here is a follow-up (one more read per file).
- `resolvePath(efs, { from, segments }, { lens?, maxSegments? })` → `PRESENT { target, entry, chain }` |
  `ABSENT_PROVEN` / `MASKED { segment, chain }` | `NOT_A_FOLDER { segment }` | `INVALID { segment?, rule? }` |
  `UNKNOWN`. A `from` (or a lookupEntry folder) that is not a files-directory/1 record is INVALID, never
  ABSENT_PROVEN: a record of another Type is `UNSUPPORTED_PROFILE`, retry "never"; an id no record has at the block
  read is `NO_RECORD`, retry "transient", with the block in `detail` (the folder may be newer than that block, or
  the endpoint may lag: read again, with `atLeast` once a save names its block). Each segment follows the Lens's choice, with its author in `chain`. Every folder on the way
  carries its creator (`owner`, on each step's `folder` and on a folder `target`), read with the record that proves
  it is a folder, at no extra request. No depth limit: a path costs one
  round trip per segment, so object links are the fast (and rename-proof) way to open a file; a path is a lookup that
  a rename or move can break.
- `openPath(efs, link, { reader?, base?, maxSegments? })` → resolvePath's answers, `INVALID` when the link's id is
  not a folder (a file included), or openObject's `ABSENT_PROVEN` (`kind: "efs.object"`) when nothing has the id.
  The Lens is the link's own when it carries one, else the reader, then the folder's creator, then `base`, and every
  answer for the names returns it as `lens`, so the entry opens under the Lens it was chosen in. `evidence` covers
  both reads.
- Each reply is cross-checked: the folder must be a files-directory/1 record, the heads' selection must be the Lens
  law's, the page and Lens readers must agree on every row, and COMPLETE must hold locally.

- `listRemoved(efs, { folder, author }, { limit?, cursor? })` ("Show removed"): one author's removed entries in a
  folder, RELEASED or MASKED, each with `name`, `position`, `state`, its binding `revision`, `removedAt`, and what it
  pointed at before (`last`, below). Lens-independent: it reads only that author's own scope list (the
  index's kind-10 list of the positions they ever bound there, in first-bind order), a page of up to 64 entries at a
  time. The live index and its bitmap store must be the ones the deployment names, or the page is UNKNOWN. COMPLETE
  only for the whole list read from its start; an empty page that is not COMPLETE is UNKNOWN, never "nothing
  removed". Restore any row with `planRestoreEntries`.
  `last` is read from the binding's history, one version at a time back from the head, at most 32 versions:
  - `KNOWN` with `target`: the target of the last BIND, which Restore binds again;
  - `NEVER_BOUND`: a hide with no earlier bind by this author. Since the tag release UNBIND is admitted from every
    state, so an author can hide someone else's entry at a name they never placed anything at (a lone hide). There
    is nothing to restore; `planUnhideEntries` removes the hide. A released name never bound is not listed at all:
    it changes no read;
  - `UNKNOWN` with `reason` (`LIMIT_EXCEEDED`): a history deeper than the walk's budget (hides and releases can now
    alternate to any depth). Only that row says so; the page stands. The budget is the caller's: `historyVersions`
    (default `HISTORY_WALK_VERSIONS`, 32, up to `MAX_HISTORY_VERSIONS`, 32,767, the most `LedgerViews.historyAt`
    walks), and the row's `resume` passed back as `historyResume` continues the walk where it stopped. A resume
    point read under another head of that entry is ignored, since a newer BIND would otherwise be skipped.
  A history that breaks the ledger's rules is the endpoint's fault (`RPC_ERROR`), the read moves to the next endpoint,
  and if none answers, the page is UNKNOWN. The rules: a mask may follow a bind, a mask or a release, a release a bind
  or a mask; each version's admission is the one asked for; revisions count down by one; a first version is revision
  1 and, being a hide, names no target; a FOLDER bind's target is a file or a folder. A history that can't be read
  back is `NOT_YET_DECIDABLE`. A target is never guessed.

**Writes** (each `PLANNED { parts, review }` for `runSequence` | `REFUSED { refused }` | `TOO_LARGE` | `UNKNOWN`):

For `planCreateFile` and `planLinkEntries`, a destination `{ kind: "path", words }` also plans discovery.
For example, saving in `/efs/notes/` registers missing topics, then shows `efs` at the root and `notes` in
`efs` under the writer's own Lens. The first mark on each missing or released level has number 0, not a pin.
Existing positives (including reserved bits) and deliberate hides stay as they are. A positive pointing elsewhere
is repaired at its own revision with its number intact. This does not grant access or override an earlier Lens
author. A name at the root, a home or an owned Directory does not imply a path. A low-level FOLDER bind alone
still places a file without marking it.

Both reviews now include `marks` (changes in order, as in FolderMarkReview), `hiddenAbove` (your hides, **including
the immediate folder**) and `unguarded` (existing levels relied on without a read-set guard). The lists are empty
when inapplicable. The entry's `visibleInLens` is about direct lookup, not reachability from the root. Show
the extra `folders.register` and `folders.mark` effects, prompts and gas before approval. Shared prefixes are
written once. When guarded, skipped levels are checked with their dependent entry. Links sharing a skipped level
must fit in one publication, which cannot be re-split; on `TOO_LARGE`, plan smaller batches.

An automatic mark in the same publication as its placement uses the ordinary write guard. Across
publications, the placement checks the exact mark written by this save, including its admission ordinal.
Use `runSequence` / `resume`: a part carrying `afterMark` is a template, not a standalone plan. Its approval
is separate and needs the earlier publication's evidence; the original template stays in the journal.
A competing hide or release makes the placement stale, even if another device then marks the level again.
Without read guards a new mark and its dependent placement must fit together. Older split saves without
these checks may need reconciliation and a new plan. No change to direct, unlisted low-level writes.

Parts are not atomic together. Earlier registrations or marks can remain after a stop, and a hide after the
entry commits can prevent navigation. Reconcile and resume the journaled sequence before retrying;
if stale, check the current entry and marks, then replan only outstanding work. Don't create a new file to repair
navigation. A committed entry remains directly addressable, and removing it does not clean up its ancestors.

- `planCreateFile(efs, w, { folder, name, content, mediaType?, lens?, salt? })`: CREATE, the root revision (inline,
  or chunks under a descriptor; a declared type means a descriptor), the name record if new, BIND(HEAD), BIND(FOLDER).
- `planCreateFolder(efs, w, { folder, name, lens?, salt? })`: PUBLISH(files-directory/1 (writer, salt)), the name
  if new, BIND(FOLDER). No CREATE. The salt is random and never zero; a reused one is MISUSE. `review.created` is the
  new FolderRef with its owner.
- `planMoveEntries(efs, w, { moves: [{ from, to: { folder?, name?, via? } }], lens? })`: rename (a new name) and move
  (a new folder). Each move RELEASEs the old place (the Lens falls through to the next author there) and BINDs the new
  one, atomically in one publication; links to the file or folder keep working. Moving a folder needs
  `via: { from, segments }` (MISUSE without it): the destination's path from a folder you name, such as the start of
  your view. The planner resolves that path again itself at the planning block, under the same Lens, and it must end
  at the destination (REFUSED `PATH_CHANGED` otherwise). A move that puts the folder on that path, into itself or below
  itself, is MISUSE (`details.code: "INTO_ITSELF"`). There are no parent pointers, so this path is the only check. In a
  batch, each destination's ancestry is followed through the batch's other folder moves, so no batch can close a
  cycle.
- `planRemoveEntries(efs, w, { entries, hide?, lens? })`: RELEASE by default (you no longer put anything there: the
  next author's entry shows). `hide: true` UNBINDs (a mask: nothing shows there for a reader who ranks you above the
  entry's author). The chain lets anyone mask their own position; offering hide only to a place's owner is an app rule.
  Nothing is destroyed: the file stays reachable by its link.
- `planRestoreEntries(efs, w, { entries, lens? })`: BIND a released or hidden entry back to the target it had before,
  read from the binding's history by the same walk listRemoved uses, so a row's `target` is exactly what Restore
  binds. A `NEVER_BOUND` entry is refused `NEVER_BOUND` (Unhide it instead) and one whose history is too deep
  `HISTORY_UNKNOWN` (with `reason`); a history the endpoint can't read makes the plan UNKNOWN. It never binds a
  guessed target. Restoring a
  folder needs `via` (the path to its folder), with the same cycle checks as a move. Each review item carries
  `alsoPlaced`: how many live placements point at the target now, by anyone (the index's backlink count, from the
  generation the ledger names). Above 0, restoring puts it in one more place, for example after it was moved. Null
  when the index can't vouch.
- `planLinkEntries(efs, w, { entries, lens? })`: hardlinks (v1 parity gap #13). Each entry is `{ folder, name,
  target }` with `target` an existing `FileRef`: your own entry at that name points at the file, which stays where it
  is (the name record when missing, then the FOLDER bind; nothing is released). It is one file in every place: a
  version saved through any entry shows in all, and removing one entry removes only that one. Files only: a
  `FolderRef` target is MISUSE (a folder in two places could end up below itself; move it instead), and there is no
  `via`. Your own removed or hidden entry at the name is replaced, as `planCreateFile` does. Refused:
  `FOLDER_ABSENT`, `NAME_TAKEN_MINE`, `TARGET_ABSENT` (the subject was never created on this chain), and two for a
  subject the plan's Lens shows no version of (its HEAD under the Lens is not PRESENT), so a link would list under
  that Lens as kind `other`, which can't be opened: `NOT_A_FILE` when the index's head-authors list proves no author
  has a version standing (never given one, or every one removed), else `NOT_IN_LENS` ("your Lens shows no version of
  this, so a link to it wouldn't open for you"; another author may have one, and adding them to the Lens links it).
  The chain checks only that the subject exists; the file check is the SDK's, by the Lens, as a listing's kind
  `file` is (PM ruling, 2026-12-04). The head-authors read is made only for such a subject. Review
  kind `"efs.linkReview"`: per entry `target`, the Lens view, and `alsoPlaced` (the live placements that already point
  at the file, by anyone, from the index's backlink count; null when the index can't vouch). A batch publishes a new
  name record once, however many folders share it. Effect `files.link`.
- `planUnhideEntries(efs, w, { entries, lens? })`: RELEASE your own hidden (MASKED) entries, so the Lens falls through
  to the next author's entry at each name again. It answers a `NEVER_BOUND` row and works on any of your hides;
  `NOT_HIDDEN` for an entry that isn't hidden, `ENTRY_ABSENT` where you have no entry. Effect `files.unhide`.
  To test it on a chain, `planLoneHide(efs, w, { folder, name, lens? })` from `@efs/sdk/testing` plans a lone hide
  (the name record when missing, then an UNBIND at your revision there; review kind `"efs.loneHideReview"`, effect
  `files.hide`). It throws MISUSE unless the name is lone for you: never stated, or released after lone hides only.
  `planOtherEntry(efs, w, { folder, name, salt?, lens? })` (also `@efs/sdk/testing`) places a subject with no file
  version at a name in a folder or a home (a CREATE, the name record when missing, the FOLDER bind; review
  `"efs.otherEntryReview"`): a listing shows it as kind `other`, the junk row an owner blocks with `planHideEntries`.
- `planHideEntries(efs, w, { entries, lens? })`: hide other authors' entries (a folder owner hiding spam, say): an
  UNBIND, a mask, at your own position at each name, after the name record if it is missing. Nothing shows there for a
  reader whose Lens puts you before the entry's author; a reader who ranks that author first still sees it, and the
  hide is public. The chain lets anyone mask their own position, so the SDK does not gate it by ownership: whom to
  offer it is the app's rule, as for Remove and block. Review kind `"efs.hideReview"`: per entry `shownNow` (the author whose
  entry it covers) and `shownAfter` (null when it is hidden in this Lens; an author ranked before you when your hide
  doesn't change this view), plus `notice`, one plain sentence saying what a hide does. Refused: `NAME_TAKEN_MINE`
  (your own entry: Remove and block, `planRemoveEntries` with `hide: true`), `ALREADY_HIDDEN`, `ENTRY_ABSENT` (this
  Lens shows nothing there). Effect `files.hide`; `planUnhideEntries` undoes it, and `listRemoved` shows it as
  `NEVER_BOUND` (or `KNOWN` where you once had an entry of your own there).
- Every planner writes only the writer's own positions (a hide masks yours; it never touches the other author's
  entry), each with a compare-and-swap on its revision. Refusal codes:
  `NAME_TAKEN_MINE` (your own entry holds the name; `existing: { target, admission }` says what it points at and
  the admission that set it, so a second run can use or edit it without a lookup), `NOT_YOURS` (with `author` and
  `admission`), `FOLDER_ABSENT`, `ENTRY_ABSENT`, `NOT_REMOVED`, `NEVER_BOUND`, `HISTORY_UNKNOWN`, `NOT_HIDDEN`,
  `ALREADY_HIDDEN`, `PATH_CHANGED`, `TARGET_ABSENT`, `NOT_A_FILE`, `NOT_IN_LENS`. A batch refuses as a whole and lists
  every refusal by `index`
  (a move's source and destination refusals both). A `salt` the writer already used is MISUSE. Another author's
  entry at the name is not a refusal: the review says what this Lens will show (`visibleInLens`, `shownInstead`,
  `hiddenBy`, and `shownAfter` for the place an entry leaves). Invalid names (checkName) and media types throw MISUSE
  before any read.
- `SequenceRecord.effect` names the save: `files.edit` and `files.adopt` (`file`, `revision`: each holds new saves of
  that file), `files.create`, `files.createFolder`, `files.move` (its moves),
  `files.remove` (`hide` and its entries), `files.restore`, `files.link` (its entries and their targets),
  `files.unhide` (its entries) or `files.hide` (its entries,
  each with the `author` whose entry it covers when planHideEntries knew it; planLoneHide's have none), each listing
  the names it touches, so a listing knows which folders a save changes. Tag saves: `tags.tag` / `tags.deny`
  (`topic`, `number`, `targets`), `tags.untag` (`topic`, `targets`), `tags.label` (`subject`, `lang`, `remove`),
  `tags.same` / `tags.broader` (`subject`, `other`, `remove`); a save's registration-only parts fold into its kind,
  and a save that only registers is `tags.register` (`topics`). Location saves: `files.addLocation` (`descriptor`,
  `locator`, `sha256`, `size`) and `files.withdrawLocation` (`descriptor`, `admission`, `sha256`, `size`, and
  `locator` unless it may never be shown).

### A folder's README (`findReadme`, `planReadme`, 0.1)

A convention, not a ruling (v1 parity gap #14): the chain knows nothing of READMEs. A folder's README is an ordinary
file named `README_NAME` ("README.md") directly in the folder. Whose README shows is whose entry the Lens shows at
that name, and hiding it is hiding that entry, as for any file.

- `findReadme(rows)` is pure: from a listing's rows (`listFolder`, `listFolderAll`), the file row named exactly
  README.md, else the first file row, in listing order, whose name lowercases (ASCII letters only) to readme.md. Only
  rows that are files whose target is a file count; README, readme.txt and README.markdown don't, and names are
  compared as written. Null: none on these rows (with one page, there may be more).
- `planReadme(efs, w, { folder, content, lens? }, o?)` is `planCreateFile` named README.md, directly in the folder,
  with no media type. Your own README.md there refuses (`NAME_TAKEN_MINE`): edit it with `planEditFile` instead.

### One person, one vote with Biomapper (`@efs/sdk/integrations/biomapper`, 0.1)

James ruled on 2026-12-08 that Biomapper must work from the client with no EFS backend. The demo is a folder
background chosen by a poll. The design is contracts-v2 `docs/BIOMAPPER-VOTE.md`; the counter and its gates are
contracts-v2 `integrations/poll`. This is an integration, not the SDK: nothing else imports it, and the core names no
Biomapper (`test/integrations-boundary.test.ts`).

- **The check.** `currentGeneration(efs, o?)` reads BiomapperLog `generationsHead`, and
  `isUniqueHuman(efs, account, generation, o?)` reads `generationBiomapping` (the account in that generation): UNIQUE (with the
  block the account was biomapped in), NOT_UNIQUE (the log answered 0) or UNKNOWN. A failed read, a reply that does
  not decode, and no contract at the address are all UNKNOWN, never NOT_UNIQUE. Both reads are pinned to one basis
  by block hash. `o.basis` reuses another read's block, and `o.log` names the log (the default is the one
  `BIOMAPPER_CHAINS` lists for the chain read; none listed and none given is MISUSE, before anything is read). With
  `o.count`, a reader from `createCountReader` (PM 2026-12-09), both read the chain a poll is counted on instead of
  the client's own, at one block of that chain: a seed writing a poll on Testnet 5 that is counted on Humanode
  mainnet reads the generation there. A reader for the client's own chain is MISUSE, as on the poll calls, and so is
  a basis from another chain than the reader's. No node is refused: a generation is a fact the node answers, and only
  a gate's label refuses anvil or Hardhat (R1). Every result carries `chainId`, the chain read; `basis` names its
  block. A check always names its generation: "unique in the latest" alone would let one person count twice across
  a generation change.
- **The poll file** (`efs-poll/1`) is an ordinary EFS file of JSON with `format`, `question`, `choices` (2 to 256
  `{ label, target? }`) and `count`. `count` is `{ kind: "counter", chainId, counter, gate, scope }`, or
  `{ kind: "tags", chainId, gate, scope }` for the fallback. Unknown fields are refused. A choice's `target`, when it
  has one, is a revision id: revisions because a file's HEAD could move after people vote. A choice with no target
  (PM 2026-12-11) is a label and nothing else, so a Yes/No poll needs no files; `encodePoll` writes no `target` key
  for it, and every file valid before this keeps its exact bytes and so its pollId (`test/vectors/efs-poll-1.json`).
  A question or a label is refused only when empty (a string of spaces is text), whatever its length, or when it holds a
  lone surrogate: no UTF-8 can hold one, yet `JSON.stringify` writes it as an ASCII escape (`\ud800`) that `JSON.parse`
  turns back into the lone surrogate, so the writer and the reader both refuse it by its field, and U+FFFD is never
  written in its place. The file's size is the only limit (PM 2026-12-11): `MAX_POLL_BYTES`, 64 KiB, bounds the read of
  an untrusted file before it is parsed, and is raisable (the counter sees only the file's hash). Two choices may share
  a label, or a target: a vote counts a choice's number, and nothing maps a target or a label back to a choice.
  `encodePoll(poll)` writes the file and `parsePoll(bytes)` reads it, returning the poll or `{ ok: false, why, field }`, never a throw. `field` says where: a path such as
  `question`, `choices[3].label`, `choices[3].target`, `count.gate` or `format` (an unknown field by its own path),
  and `""` for the whole document. `checkPollFile(value)` runs the same check on a value, so a form can check before
  encoding: the poll with its ids lower-cased, or the same refusal. It also refuses (field `""`) a poll whose file
  would be larger than `MAX_POLL_BYTES`: the writer and the reader refuse at the same number, so the largest poll
  that encodes also parses and opens. `encodePoll` throws MISUSE on anything
  `checkPollFile` refuses, with `field` in its details.
- **The key.** `pollId = keccak256(abi.encode(POLL_DOMAIN, author, gate, scope, uint16 choices, subject))`. Here
  `author` is the principal that published the poll's revision (`revisionPublisher`, not the HEAD author, who may
  have adopted it), and `subject` is the keccak256 of the file's exact bytes. `pollIdOf` computes it and matches the
  contract's own vectors. The id is never written in the file: a reader recomputes it. The counter computes the same
  id from the same five fields on every vote, so every vote under an id passed that id's gate in that scope.
  Reusing or adopting a revision keeps its first publisher and tally. The id holds no record id: a distinct revision
  with identical bytes and the same first publisher also shares that tally. A different first publisher on a distinct
  revision gives a different id, not necessarily an empty tally: votes for that id may already exist. For a fresh /2
  round, generate a new `round` so the committed bytes change.
- **A poll that decides a setting** (`efs-poll/2`, PM rulings 2026-12-12; the encoding agreed with the contracts dev
  the same day, test/vectors/poll-effect.json). `efs-poll/1` stays as it is: a question with no effect but a winner's
  `target`. A /2 file is `{ format: "efs-poll/2", commit, question, choices, count, effect }`. Every choice is
  `{ label, value }` and `value` is required: `{ kind: "text", text }`, `{ kind: "revision" | "file" | "record", id }`
  or `{ kind: "address", address }`. `effect` is `{ realm, subject: { kind: "file" | "folder" | "topic" | "address" | "revision" | "record", id },
  key, valueKind: "record" | "subject" | "address", scope: "here" | "here-and-below", rule: { name: "most-votes",
  version: 1 }, round }`: the PROPERTY position the poll decides (an address subject's `id` is its home, the address
  left-padded), the ledger kind of all its values (a text, revision or record is a record, a file a subject), whether
  it decides only at its own subject or also where the setting is inherited below, the rule, and `round`, 32 random
  bytes made once when the poll is made (`newPollRound()`; a retry reuses it, so two polls with the same words are two
  polls). The question, the labels, the count and the size limit follow /1's rules, and a file has 2 to 256 choices.
  A text value follows the chain's text grammar (`checkText`), and a zero id or zero address is refused (the kernel
  binds only to something that exists). Every refusal names its field path, as in /1 (`choices[2].value.text`,
  `effect.scope`, `commit`).
  - **Files Type context.** For a /2 ballot with any text value, pass the Files deployment's Type pin as the
    second argument to `encodePoll`, `checkPollFile`, `parsePoll` and `pollWords`:
    `{ text: efs.deployment.typeIds["text/1"] }` (verify the declaration is present). A different pin changes the
    commitment. `POLL_TEXT_TYPE` is only the shared vector fixture. There is no default or count-chain fallback.
    The SDK obtains this pin from the Files profile for opening, adopting and applying. /1 and non-text /2 need none.
  - **The key is /1's**: `pollIdOf` over keccak256 of the file's exact bytes, `author` the revision's first publisher.
  - **The head.** A contract can't read JSON, so the bytes begin with a fixed 99-byte head: `POLL2_PREFIX`
    (`{"format":"efs-poll/2","commit":"`, 33 bytes), c's 64 lower-case hex digits (`POLL2_COMMIT_OFFSET`, bytes 33
    to 96), then `",` (`POLL2_HEAD_LENGTH` is 99). c commits every word a contract needs (`pollWords(poll)`, then
    `pollCommit(words)`): keccak256(abi.encode(keccak256("efs/poll/2"), realm, purpose, subject, key, uint8
    valueKind, uint8 scope, ruleId, round, valuesHash, uint256 countChainId, address counter, address gate,
    countScope)), 14 words, where `purpose` is the PROPERTY purpose word, `valueKind` the ledger kind (1 record, 2
    subject, 3 address), `scope` 0 here only and 1 here and below, `ruleId` keccak256("efs/rule/most-votes/1"),
    `valuesHash` keccak256 of the values' words packed (one per choice, in order: `valueWords(value, types)`, a text's
    word being its text/1 record id under the Files deployment's Type), and `counter` zero for a
    tags count. c itself takes 1 to 256 values; a file has at least 2 choices.
  - **One encoding.** `encodePoll` writes one canonical encoding (its key order, no whitespace, JSON.stringify's
    escaping, lower-case ids, integers as JSON numbers) and computes c from the poll's own fields. `parsePoll`
    recomputes c and refuses (`field: "commit"`) a file whose readable fields disagree with its head, and refuses
    (`field: ""`, "not the canonical encoding") any other spelling of the same fields, so a file whose fields and head
    disagree is not a poll: `openPoll` answers INVALID and nobody using the SDK is shown it to vote on.
    `checkPollFile` takes a value with or without `commit` (one it holds must be its own).
  - **The rule** (PM ruling 2026-12-12, final): most-votes/1 is the choice with the most votes; among equals the
    earliest listed, which includes nobody having voted. A counted vote stays counted if the voter later loses
    eligibility. Whether a contract applying a result writes at zero votes is that contract's policy.
  - **For a contract applying a result** (the rules beside the words): it reads a tally only when `countChainId` is
    its own chain and the counter is not zero, and otherwise refuses; an unreadable count is not an empty one, so it
    never falls to the first choice. The counter's address is the publisher's word: a consumer that cares pins the
    counter's code hash. Its path has no file HEAD: R is the value of the selecting author's position (in Lens
    order); the author is R's first publisher, from the ledger (R's record header's first admission, that PUBLISH
    admission's publication, the publication's evidence principal; a re-publication is a REUSE and moves nothing, so
    a caller can't supply an author and an adopter is never one); the bytes are checked against R; then the head,
    c, the poll id and the tally. Only form 0 (inline) and form 1 with carrier 0 (one files-bytes/1 chunk) are
    contract paths for the bytes; carriers 1 and 2, external descriptors and ciphers are not. `valueKind` is committed
    in c: a reading contract checks every value against the chain with no bind (a record has a Type in its record
    header, a subject has `subjectCreatedAt` ≠ 0, an address has its top 96 bits zero); the kernel decides the
    kind on its own at a bind, and the two agree whenever that check passed. A text value's text/1 record must be on
    the ledger when a result is applied (a contract can't publish it from its hash).
  - **`effectMatches(poll, { realm, subject, key, below? })`**, for a read applying a result: `true`, or a refusal
    naming the first field that differs (`effect.realm`, `effect.subject.id`, `effect.key`, or `effect.scope` for a
    "here" poll read `below` its subject); a /1 poll decides nothing (`format`).
  - `openPoll` and `pollResult` take a /2 poll as they take a /1 (`poll.poll.format` tells them apart). `openPoll`
    resolves no /2 value for display. Adoption and application check each choice separately. A /2 winner carries
    no `target`: use `effectiveProperty` for the adopted, typed `winner.value`.
- **`openPoll(efs, FileRef | RevisionRef, o?)`** opens the file, reads its bytes (verified), parses them, recomputes
  the key, and labels the gate from reads at the open's block. Every choice's target, where a choice has one, must be
  a revision at that block; a text-only choice reads nothing. It
  returns PRESENT `{ poll: { file, poll, author, subject, pollId, gate, counter? } }`, INVALID
  with `why`, OTHER_CHAIN (counted on another chain, and no reader for it), or the open's own ABSENT_PROVEN, MASKED,
  CONFLICT or UNKNOWN. A counter poll whose gate is a bare BiomapperLog is INVALID: the counter calls `eligible`,
  which a log does not have.
- **A poll counted on another chain** (PM 2026-12-08). The poll file, its author and its choices live on the EFS
  chain; its count lives on the chain the file names (`count.chainId`), for example a library on Testnet 5 whose
  votes are counted on Humanode mainnet. The client never reads another chain on its own. The app makes a reader for
  it, `createCountReader({ chainId, rpcs, fixedBaseFee?, timeoutMs?, fetch? })`, with that chain's own endpoints;
  each is checked for `chainId` before any read, as the client's are, and one serving another chain is skipped
  (CHAIN_MISMATCH). `openPoll(efs, file, { counts: [reader] })` uses the reader for the poll's chain: the choices are
  still checked on the EFS chain at the open's block, and the label (R1 to R4: that chain's node, codes and
  generations) is read at one block of the count chain, returned as `countBasis` beside `basis`. `counts` is a list,
  at most one reader a chain, because an app cannot know a poll's chain before reading its file; a poll counted on a
  chain with no reader there is OTHER_CHAIN, as before. `pollResult`, `planVote`, `planRetract` and `sendVote` take
  the reader as `count`; for a poll counted elsewhere they are MISUSE without it, and every call is MISUSE with a
  reader for another chain than the poll's or for the client's own. A vote's plan is for the count chain: it is
  estimated and priced there, with that chain's base fee and tip, and the fixed fee comes from the reader
  (`fixedBaseFee`, else `BIOMAPPER_CHAINS`), never from the EFS deployment's chain profile. A stated fixed fee is
  trusted only when the block shows it; otherwise the vote is priced as on a chain whose fee moves (twice the base
  fee). A reader takes URL endpoints only: a wallet could switch chains after its one chain check. A wallet on the EFS
  chain is then refused (NOT_SENT WALLET_MISMATCH), and the receipt is read through the reader. The opened poll,
  OTHER_CHAIN, the tally and the vote's review carry `countChain { chainId, name? }`, named from `BIOMAPPER_CHAINS`,
  so a page can say "Counted on Humanode" as a plain fact.
- **Count-chain freshness.** An external `CountReader` remembers the latest block it pinned, independently of the
  files chain and every other reader. A latest tally, vote plan or other read with `count` requires at least that
  height and any higher count-chain `atLeast`. A lagging head fails over before the read; if every endpoint is
  behind, the reader polls on the default read-floor schedule and ends UNKNOWN BEHIND. Same-height replacements
  are allowed; `atLeast.blockHash` reports a mismatch in `basis.reorgedSince`. An explicit historical `basis`
  pins that read separately and neither uses nor raises the latest floor. `openPoll` and a decision's files read
  use `atLeast` on the files chain only. An open can still be PRESENT when the count chain is behind: its gate
  label is UNKNOWN and there is no `countBasis`. These are freshness checks, not finality or proof that the RPC
  told the truth. A vote receipt does not move this floor: use the receipt's count-chain block as `atLeast` when
  the next count read or plan must be at or after it.
- **Gate labels** (PM 2026-12-08, binding rules R1 to R4; contracts-v2 `pins.rule`). The SDK decides `gate.label`
  in `openPoll`, from reads in one batch at the open's block, and exports no function that labels a gate from facts
  a page supplies. R1: VERIFIED_HUMANS only when all of these hold. The chain is pinned. A counter poll's counter
  has the pinned chain, address and code hash (`KNOWN_COUNTERS`), and so does the gate (`KNOWN_GATES`). The code at
  the gate's BiomapperLog is the pinned real proxy, so Humanode's mock at that address never earns it. The node does
  not answer `web3_clientVersion` as anvil or Hardhat. And the poll's scope is a real generation of that log: g is
  one when g is not 0 and is either `generationsHead` or has a successor (the `nextPtr` of `generationsListItem` at g). The
  label then carries `generation` and `currentGeneration`, because an ended generation still counts the people
  biomapped in it. R2: the test gate is TEST, behind GatedPoll's code. R3: anything else is CUSTOM, with `kind` when
  the code is one the SDK recognises (how to ask it, not a claim). PM ruling 2026-12-08: Humanode says Testnet 5's
  Biomapper is not a real check, so both Testnet 5 entries in `KNOWN_GATES` are TEST, named "Humanode Testnet 5
  Biomapper (a test network's: not a real uniqueness check)"; a poll there never shows VERIFIED_HUMANS. The label is
  decided on the chain that counts (James 2026-12-08): a poll counted on mainnet (5234) by the pinned counter and
  gate, with the pinned log, is VERIFIED_HUMANS in full, whatever chain holds its file. Mainnet's counter and
  BiomapperGate are listed once James deploys them, by address and code hash from the contracts poll artifact (a data
  change only): a code hash alone is no pin, as init code can pre-write storage under the same runtime code. Until
  then a mainnet poll's gate is CUSTOM. R4: a read the label needs that fails on every
  endpoint makes it UNKNOWN with the `reason`, never a weaker label, and the poll still opens. Show VERIFIED_HUMANS as
  "verified humans", TEST as "test", CUSTOM as "custom gate", and UNKNOWN as "couldn't check".
- **`pollResult(efs, poll, { voter?, basis?, count? })`** returns the counts, the total and the winner. The winner is the
  most votes; a tie goes to the earliest tied choice; with no votes it is the first choice, and `decidedBy` says
  which of those applied. **For /1 only**, a poll's effect is its winner's target: `winner` is `{ index, label,
  target?, decidedBy }`, and a consumer acts only when `target` is there. A winner with no target (a text-only
  choice) has no effect: the folder shows what it would with no poll, while the result still names the winning
  choice by `index` and `label`. There is no poll-level "decides" flag. Ties and no votes resolve as above first, and
  then the same rule applies to whichever choice that picks. With `voter` it also returns their vote and their
  eligibility (ELIGIBLE, NOT_ELIGIBLE or UNKNOWN), all at one block. A counter poll is one `tally` call, checked against
  the poll: the counter's id must be the one recomputed here, with a count per choice that adds up to the total, or the
  result is UNKNOWN. A tags poll answers UNKNOWN (UNSUPPORTED_PROFILE): counting tags is not built yet (LIMITATIONS).
- **`planVote(efs, { account, poll, choice })`** and **`planRetract(efs, { account, poll })`** plan one plain call to
  the counter, outside the EFS gas model and its journal. Pass the unmodified `OpenedPoll` from `openPoll`. Its
  parsed ballot is frozen; use a separate copy to edit a form. Both planners snapshot the choices, gate, tally and
  fee settings before reading the account's vote and estimating the call. They check the tally ID and, for /2,
  check the canonical ballot against the opened file hash and counter subject (mismatch: MISUSE). A /1 subject
  keeps the hash of the original bytes, even for indented JSON. These consistency checks do not authenticate
  caller-built poll objects or refresh the open's gate label.
  The counter's refusals are named: NOT_ELIGIBLE (the gate does not let the account in) and
  UNCHANGED (already this vote, or no vote to take back). They are named only when the code that could have said
  them is pinned: a vote calls the gate, and a gate's revert data passes straight through the counter, so any gate
  can answer with the counter's own errors and made-up arguments. A vote's refusal is trusted only when the counter
  is pinned code (`KNOWN_COUNTERS`) and the open labelled the gate TEST or VERIFIED_HUMANS (the decision that checked
  its chain, address, log and counter, never a code hash alone: a gate may call further, as BiomapperGate calls the
  log its code names); a retract never calls the gate, so only the counter must be. Otherwise the plan is REFUSED with `said`, the decoded
  error's name: show it as the gate's word ("the gate refused this vote"), never as a fact. PLANNED carries the review: `text` ("Vote "Dawn"", "Change
  your vote from "Dawn" to "Dusk""), `choice { index, label, target? }` for /1 (no target for a text-only choice),
  and `previous` (null if none). For /2, `choice` and `previous` include the exact typed `value` instead of a target.
  The review text names those values on a vote, change or retraction, even when labels coincide. The review also
  includes `gas { estimate, limit }` (the limit is the estimate plus a fifth),
  and `fee { maxFeePerGas, maxPriorityFeePerGas, baseFee, fixedFee, expected, max }` in wei of the chain's own coin
  (HMND on Humanode). On a fixed-fee chain the base fee is not doubled.
- **`sendVote(efs, wallet, plan, { waitMs?, pollMs?, count?, onSubmitted? })`** takes a copy of the call as supplied (pass the
  reviewed plan unchanged), checks the EIP-1193 wallet's chain and account
  (otherwise NOT_SENT WALLET_MISMATCH, nothing asked), sends `eth_sendTransaction`, and waits for the receipt on the
  endpoints of the plan's chain (the client's own, or the count reader's). It returns COMMITTED, REVERTED, SUBMITTED (no receipt within the wait), NOT_SENT or AMBIGUOUS (the
  wallet may have sent it). It never retries.
  - A missing, malformed or zero transaction hash is AMBIGUOUS (`retry: "after-reconcile"`) without a hash, and
    no receipt is read. The TEST allow call uses the same rule.
  - COMMITTED and REVERTED require a mined receipt matching the wallet's hash and the planned sender and
    destination. Both return the node's `blockHash` and `blockNumber` (height alone cannot identify a block);
    COMMITTED also gives `gasUsed`. This is RPC evidence for recovery, not proof of finality. It does not advance
    the reader's floor. A mismatched or malformed mined receipt is AMBIGUOUS with the original hash:
    reconcile before sending again. A missing or null block number keeps the wait running.
  - `onSubmitted: (txHash: Hex) => void` is captured at the start of this attempt. It receives the wallet's valid,
    lowercased transaction hash once, before any receipt read, even after an abort. No valid hash, no notice.
    This is **not confirmation**. The SDK ignores observer errors and does not wait for returned promises.
  - Votes are not journaled. To guard against duplicate prompts, a browser app must first claim the count chain,
    counter, poll ID and voter across tabs **before** calling `sendVote`. Record the hash against that same attempt
    in `onSubmitted`. Keep unresolved attempts for reconciliation or explicit recovery, even without a hash:
    a reload can interrupt the wallet prompt itself. The observer alone cannot prevent duplicate sends.
- **Writing a poll** (PM 2026-12-11). Three helpers for a page that writes a poll.
  - **`pollScopeFor(efs, gate, { scope?, basis?, count? })`** gives the scope a new poll behind `gate` takes. It
    reads the gate's code hash at one block and recognises it as the label does (`KNOWN_GATES`, by chain, address
    and code hash where an entry names them). A Biomapper gate (a BiomapperLog, Humanode's mock included, or a
    BiomapperGate on its listed chain) gives its log's current generation as the scope (`from:
    "current-generation"`, with `generation` and `log`); a given `scope` is not used there. The test gate gives the
    caller's `scope`, else `scopeOfGeneration(1n)` (`from: "test-default"`). Any other gate, no code included, gives
    the caller's `scope` as is (`gateKind: "custom"`); without one it is MISUSE, thrown after the read. A log with no
    generation yet is ABSENT_PROVEN, and a read that fails is UNKNOWN. `count` reads the gate on a count reader's
    chain. On chain: a contract can do all of this (EXTCODEHASH against the same hashes, then BiomapperLog
    `generationsHead`; BiomapperGate also answers `currentScope`). TypeScript only: the test gate's default scope, a
    convention.
  - **`checkPollContracts(efs, count, { basis?, count? })`** reads, at one block of the count chain, the code at a
    poll's gate and (for a counter poll) its counter, each HAS_CODE with its `codehash` or NO_CODE, and the label the
    poll would get (`GateLabel`, from the same reads `openPoll` makes). A form can say "no counter at that address
    on this chain" before anything is published. A read that fails is UNKNOWN with its reason, never NO_CODE. Bad
    input, and a count chain that is not the client's with no reader for it, are MISUSE before anything is read. On
    chain: a contract can read the codes (EXTCODEHASH) and match the lists. TypeScript only: the label, which needs
    the node's `web3_clientVersion` (R1).
  - **`localTestPoll()`** returns `{ gate, counter, gateCodehash, counterCodehash }`: the CREATE2 addresses of
    contracts-v2's TestGate and GatedPoll, where a local rehearsal chain puts them, and their code hashes (the ones
    `KNOWN_GATES` and `KNOWN_COUNTERS` list). It is pure, makes no reads, and is for local rehearsal chains only:
    the client keeps its own dev config and its "local RPC only" rule. The runtimes (`gateRuntime`,
    `counterRuntime`) are not on this entry: they would add about 2.2 kB gzipped to every app that imports it. On
    chain: the same four constants.
- **Rehearsals** (`@efs/sdk/integrations/biomapper/testing`, PM 2026-12-11). A separate entry, for local chains only:
  neither `@efs/sdk` nor `@efs/sdk/integrations/biomapper` imports it (a test walks both import graphs). The client
  keeps its own dev config and its "local RPC only" rule; this entry supplies facts and a plan.
  - **`localTestPollCode()`** returns `{ gateRuntime, counterRuntime }`, the TestGate's and GatedPoll's runtime code
    from the vendored artifact, to install at `localTestPoll()`'s addresses. Their keccak256 hashes are
    `localTestPoll()`'s code hashes.
  - **`planTestAllow(efs, { gate, scope, account, from? }, { basis?, count?, tipCeiling? })`** plans
    TestGate.allow(scope, account), sent by `from` (default: `account` itself). It is planned like a vote: at one
    block, then estimated, with the same review of gas and fee. It is REFUSED, unsent and unestimated, unless the
    code at `gate` at the plan's block is the TestGate's (`codehash` and `expected` say what was there and what was
    needed; `codehash` null is no code). It is UNCHANGED when the account is already allowed in that scope, and
    UNKNOWN when a read fails. The review's `text` and `warning` say this is a test gate where anyone can allow
    anyone. **`sendTestAllow(efs, wallet, plan, { waitMs?, pollMs?, count? })`** sends it as `sendVote` sends a vote:
    the wallet's chain and account are checked first (NOT_SENT WALLET_MISMATCH, nothing asked), then COMMITTED,
    REVERTED, SUBMITTED, NOT_SENT or AMBIGUOUS. `testGateAbi` is the two TestGate functions it calls. On chain: a
    contract can do all of it (EXTCODEHASH against the same hash, then `allowed` and `allow`). TypeScript only: the
    review's words and fee arithmetic.

### A setting decided by a poll (`effectiveProperty`, 0.1)

PM working ruling 2026-12-12, after Codex's voting reply (planning `Reviews/2026-12-12-voting-codex-reply.md`). Any
property K of a subject S may be handed to a poll: an author binds the companion key D(K) on S to the exact revision
record of an efs-poll/2 poll file. Nothing on chain changes: D(K) is an ordinary PROPERTY position.

- **The key.** `decidedByKey(key)` is the only place D(K) is spelled: the exact UTF-8 bytes `efs:decided_by:1:`
  followed by K's role id as 64 lower-case hex digits (no `0x`), hashed in the bytes lane. K is taken in any lane;
  its spelling never enters D. Vectors: `test/vectors/property-keys.json` (`decidedBy`). The four settings keys are
  MISUSE, everywhere in this feature: efs/lenslist, efs/community and efs/osmaintainer are config, read from a fixed
  authority list and never through a Lens (James 2026-12-08); efs/view chooses data (a View names sources), so a vote
  must never decide whose records are read (PM 2026-12-12). Every other key may be decided. `FRONTPAGE_KEY`
  ("frontpage"), `THUMBNAIL_KEY` ("thumbnail") and `THEME_KEY` ("theme", a theme file's revision) are named for
  convenience, not an allowlist.
- **The read.** `effectiveProperty(efs, subject, key, { lens?, polls?, order?, fold? })` is the only answer to "what
  is K at S for this reader". theme is read at S and each path above it, nearest first (`order: "author"` swaps the
  loops, as loadConfig); every other key at S alone. Authors in Lens order; the everyone token is skipped for K and D
  alike (a pointer from an unlisted author would be a stranger choosing what decides, and a plain property is never
  read from everyone either). The first author who says anything at K or D decides: a mask on K is `none`; a bound D
  is the poll's winner; a masked D is that author's plain K, or `none`; else their plain K. Only an author silent (or
  released) at both lets the next speak. K and D are read per author at one files-chain block, never as two Lens
  reads. If the word fold cannot load before a Unicode key or subject is resolved, the read returns `unknown` at
  stage `pointer` without resolved IDs, and the planners return UNKNOWN. Both report retriable FOLD_UNAVAILABLE.
- **Following a pointer.** D's value must be a revision record (`files-root/1` or `files-child/1`). The poll is opened
  on that exact revision (openPoll recomputes the tally key from its publisher), must be efs-poll/2, and its effect
  must state exactly this realm, subject (kind and id), K's role id and the rule most-votes/1; found above S, its
  scope must be "here-and-below". A mismatch gives `unknown`, stage `poll`, POLL_DOES_NOT_DECIDE_THIS. Invalid
  canonical bytes or a missing/wrong-kind choice give INVALID at that stage. Even losing choices must check out:
  an existing record with a Type and first admission, a Files revision for a revision choice, a created file,
  a committed text/1 record or a nonzero address. A failed read, a poll that can't be opened, a failed count and a
  tags-counted poll are `unknown` with their stage, never the plain value and never `unset`. The core never opens a
  poll itself: `polls` is a PollReader an integration makes (`createPollReader({ counts })` in
  `@efs/sdk/integrations/biomapper`); with none, a pointer is `unknown` (UNSUPPORTED_PROFILE).
- **Gate and block policy.** The SDK reader opens the exact revision and checks publisher and references at the
  K/D block. It reads the gate and tally at one count block: the same block when counting locally, otherwise
  the named chain's own block. The default requires VERIFIED_HUMANS. For rehearsals only, pass
  `createPollReader({ counts, allowTest: true })` to also allow TEST. Show the returned `gate.label`, never infer
  verification from a tally. CUSTOM, a failed gate check or a missing count basis means `unknown` at `count`.
  Custom readers are trusted application code: the SDK sanity-checks the position, gate label, counts and basis,
  but cannot independently authenticate their claims.
- **The answer** is a union on `status`: `value` (`value`, `target`, `author`, `place`), `poll` (`poll`, `winner`
  `{ index, label, value }`, `tally` `{ counts, total }`, `decidedBy` votes, tie or no-votes, `author`, `place`,
  `basis`, `countBasis`, `publisher`, `counter`, `pollId`, `gate`), `none` (`author`, `place`), `unset`, and `unknown` (`reason`, `stage` pointer, poll or
  count, and the pointer's `author`, `place` and `poll` when one was found). `place` is `{ id, up }`, `up` 0 for S.
  most-votes/1 (`mostVotes`): most votes, the earliest listed among equals, choice 0 when nobody voted.
- **The subject a poll names.** A file by its subject, a folder by its directory record, a topic by its id (a path
  given by its words is its path id), a home by its address left-padded to 32 bytes, a revision or a record by
  its record id. Use the exact subject kind: a revision and an arbitrary record are not interchangeable.
- **A name.** `nameToShow(efs, subject, { language, lens?, polls?, maxBytes? })`: show the winning text for
  `source: "poll"`, or the name for `source: "displayName"` with `name.status: "PRESENT"`. A failed pointer
  check or an unusable winner is `source: "unknown"`, never a fallback. An oversized winner gives
  `stage: "poll"`, reason `TOO_LARGE` (UTF-8 bytes); nested `effective` is evidence, not a name to show.
  Fallback uses the same subject, Lens and files block as the label check. An effective `none` hides that label
  for all authors, even when only D(label) was masked. A different typed form or the word can still name it:
  masking `und` also hides the subject's typed form, but not a distinct last word page's. Non-text literals still
  follow displayName's usual pass-over rule. Standalone displayName is unchanged.
- **The look** is the effective `theme`; a client falls back to the View's own theme field, then the app's. loadView is
  not a poll read and is unchanged.
- **Writes.** `planDecidedBy(efs, writer, { subject, key, poll }, { publishTexts? })` (biomapper integration) reads
  and checks the file, effect and choice references, then binds D(K) to its revision. The selection and author
  are captured before opening the file. The same folded words determine the check, registrations, typed labels
  and binding. It does not check the gate or tally; a successful write is not an effective decision.
  Each text choice's text/1 record is
  published in the same save when the ledger does not have it (a contract applying the result needs it), or with
  `publishTexts: false` refused as TEXT_NOT_PUBLISHED. Show `review.choiceTexts` when present: each
  `{ part, text, recordId }` is a permanent publication **by the adopter**, even if a later part fails. The part
  number starts at one. Each signing part lists its own `poll.publishText` effects, including the author.
  A matching pointer with missing texts plans only those publications (`review.repairOnly: true`), no rebind or
  labels. Each guarded part publishing choices checks D(K). Repair requires that guard (otherwise UNKNOWN).
  `planReleaseDecidedBy(efs, writer, { subject, key })` takes
  your pointer back. A literal set by `planProperty`, `planSetting` or `planLabel` takes back your bound D(K) in the
  same save, in the same publication (read at the plan's basis; the review's `releasesPointer` names it, and the
  effect carries `releases` and `releasedTarget`). The review's `releasesPointer.poll` is the claimed revision
  reference for a record pointer, not a validation of its contents. A literal equal to your current value is
  then not UNCHANGED, and the save is the release alone. Guarded saves check both positions even when only one
  changes, so a pointer added after review or a changed literal on a release-only plan gives STALE.

### Records of any Type (`@efs/sdk/records`, 0.1)

Layer 1, the DATA layer: a record is a Type and a body, its id `recordId(typeId, body)`. Nothing here knows Files,
folders or tags; another app's Types are first-class. A record has no author: two authors who publish the same bytes
of the same Type publish one record (the second PUBLISH adds an admission and stores nothing), so neither the read nor
the review names one. Who stated something about a record is a statement read (tags, folders), never a record read.

- **`readRecords(efs, ids, o?)`** reads records by id at one block: `{ kind: "efs.records", status: "PRESENT", records,
  basis, evidence }` with one row per id asked, in that order, or `status: "UNKNOWN"` with a reason. A row is
  `{ id, status: "PRESENT", typeId, body, refs, data, firstAdmission, length, occurrences, carrierKind }` or
  `{ id, status: "ABSENT_PROVEN" }`. `refs` are the body's first words, as many as the Type declares (the registry's
  `refTypes`, read at the same block), `data` the rest. Every body is checked against its id, so an endpoint can't
  change a record's Type or bytes (DIGEST_MISMATCH fails over); a header that contradicts its body, a status that is
  neither present nor absent (NOT_YET_DECIDABLE) or a present record of an unregistered Type fails over too. A Type's
  facts must derive its id (`typeId(shape, refTypes, ruleId)`, as TypeRegistry registers it), so an endpoint can't add,
  drop or retype a reference. Absent is
  proven absence, never a failed read. Reads go in the endpoint's batches: one `record` call per distinct id with the
  ledger's `registry`, then `typeInfo` and `refTypes` per distinct Type. No cache: the header (`occurrences`) moves.
  MISUSE (thrown): no ids, or an id that is not 32 bytes of hex.
- **`planPublishRecords(efs, writer, { records }, o?)`** plans publishing records of any Type. Each `RecordInput` is
  `{ typeId, refs?, data? }`; the body is the references, one word each, then `data`. At one block it reads the ledger's
  registry, every record and reference (exists? which Type?) with `records` (at most 64 ids a call) and each Type's
  `typeInfo` and `refTypes`, and refuses by record what the chain would refuse: TYPE_UNKNOWN, REF_COUNT (`refCount`),
  REF_ABSENT (`ref`; a record earlier in the same save counts), REF_TYPE (`ref`, `wantType`, `haveType`; SELF in
  `refTypes` is the record's own Type, 0 any Type), REF_REFUSED (a word below 2^16, or a reserved declared Type),
  BODY_TOO_LARGE (`limit`, the Realm's `maxBodyBytes`). Then, unless `simulate: false`, each part is simulated from the
  writer's account (planPublication, then eth_estimateGas): a body the Type's own rule refuses is REFUSED RULE_REFUSED
  with the decoded revert (E_REJECTED, or E_POLICY_REJECTED for the Realm's policy), the kernel's E_REF, E_BODY and
  E_UNKNOWN_TYPE map to their codes, and any other revert (gas, nonce) is UNKNOWN with the revert in its reason. A
  part that references a record an earlier part of the same save publishes can't be simulated first and is not
  (`review.gas.simulated` is null for it). PLANNED carries `parts` for `writer.runSequence` (one unit per record, effect
  code `records.publish`) and a `review` (`kind: "efs.publishRecordsReview"`): each record's index, Type, id, length,
  refs and `exists` (already published: priced as an existing record), the parts, prompts, and gas (`perPart` from the
  model, `modelled: false` when a Type is not in the gas model, so its records are priced at the dearest shape and its
  rule's gas is not counted, and `simulated` per part). REFUSED lists every refusal the block's reads find; a refusal the
  simulation finds is the first refused record of the first part that fails (later parts are not simulated).
  TOO_LARGE past `maxParts` (default 64, LIMIT_EXCEEDED), or when a simulated part needs a gas limit over the
  per-transaction cap (OVER_TX_GAS_CAP with `reason.gas`, and `part`, its 0-based index): refused before any part is
  sent, never a half-published save. UNKNOWN when the chain could not be read. MISUSE (thrown): no records, a Type or reference that is not 32 bytes of hex, `refs` that is not
  a list, `data` that is neither bytes nor hex, or the same record twice.

On chain: a contract can do both today. EfsNative publishes a record (`publishAction`); the ledger's `recordHeader`
and the reads facet's `record`, `bodySlice` and `bodyWords` read one back, and TypeRegistry's `refTypes` names its
references' Types. The SDK's pre-checks only repeat the kernel's own (`LedgerIngress`), so they decide no meaning.

## 8. Errors that do throw

```ts
export interface EfsFault extends Error {
  name: "EfsFault";
  code: "MISUSE" | "ABORTED" | "LIMIT" | "INVARIANT" | "JOURNAL_UNAVAILABLE" | "RECORD_DAMAGED" | "STREAM_FAILED"
    | "FOLD_UNAVAILABLE"          // the word fold's data could not be loaded (cause: the loader's error): see tags-0.1 §2
    | (string & Record<never, never>);
  details?: Readonly<Record<string, unknown>>;
  // Set on every fault out of runSequence / resume (see "A throw is never 'nothing was saved'"), else undefined:
  sequenceId?: Hex;
  mayHaveSent?: boolean;          // this call may have broadcast something
  sequenceMayHaveSent?: boolean;  // some part of the save may be on chain (true when its record is unreadable)
}
```
Nothing else throws. Transport and provider failures, missing data, wallet refusals and data-dependent limits (`LIMIT_EXCEEDED`, `TOO_LARGE`) all come back as result values. `LIMIT` is thrown only for a bad caller argument, e.g. `limit: 1000` on a page. `ABORTED` is the caller's own AbortSignal.

## 9. Recorded fixtures (`@efs/sdk/fixtures/*.json`)

Everything here is recorded from the real fixture chain by `pnpm record:fixtures`, in one run, so all the files agree
with each other.

**Result fixtures** carry `{ "schema": "efs-sdk-fixture/1", "contractsCommit", "case", "note", "result" }`. `result`
is the SDK's return value encoded with `toJson`, so decode it with `fromJson`. They are for chain-free unit tests of UI
logic. The current set:
- pin: `pin-verified`, `pin-mismatch`, `pin-unknown`
- open: `open-inline`, `open-span`, `open-external`, `open-absent` (ABSENT_PROVEN), `open-unknown`
- bytes: `bytes-inline-verified`, `bytes-span-range-verified`, `bytes-external-verified`, `bytes-external-mismatch`,
  `bytes-external-unavailable`, `bytes-external-unsupported`, `bytes-policy-blocked`
- writes: `send-ambiguous`, `journal-ambiguous-before`, `journal-ambiguous-after`, `reconcile-committed`

**Replays whose head follows its writes** (`@efs/sdk/testing`). `createRecorder(fetch, provider)` records both
halves and the harness's `mark(label)` in one sequence: each call, wallet call and mark gets a `seq`, in the order its
answer came back. `createReplay(t)` replays them with the chain's head moving only when the recorded event that moved
it is served:
- **What moves the head (a gate):** a wallet write (`eth_sendTransaction`, `wallet_sendCalls`), an
  `eth_sendRawTransaction`, or a `mark`.
- **Reads follow the epochs.** Every answer belongs to the epoch it was recorded in, which is the number of gates
  recorded before it. A read is served from the current epoch, in recorded order, and then repeats that epoch's last
  answer. So extra "latest" or `finalized` reads get the same head, and a pending receipt stays null until the mark
  that mined it. Answers left from an earlier epoch are skipped once the head moves. A key recorded only later is
  served its first answer, which counts as an early read. Both are forgiven and counted in `extraReads`, keyed by
  `method params-digest`: assert a budget or print them, since nothing fails on them by default.
- **Writes stay strict.** Each gate is served once, in recorded order. An unrecorded or repeated write, or a mark out
  of order, is a miss, and `finish()` turns every gate never served into a miss.
- **Old transcripts:** a transcript without `seq` is one epoch with no gates, and replays as `createRpcReplay` does.

Folder fixtures (root page, partial page, lens conflict, masked entry, lookup absent, history) wait for the folder
read API.

**RPC transcripts** (`@efs/sdk/fixtures/rpc/*.json`, `{ "schema": "efs-sdk-rpc-transcript/1", "case", "note",
"contractsCommit", "ids", "steps", "calls" }`) hold the JSON-RPC traffic of the real SDK, as ordered
`{ request, response }` bodies. `rpc/deployment.json` is the matching `efs-deployment/1` document. With them the real
SDK runs end to end with no chain, for example behind a Playwright `page.route` on a fake RPC origin. The cases are
`pin-verified`, `open-inline` (followed by `readBytes`), `open-absent`, `open-span` (followed by `readRange` across
a chunk edge and `readBytes`), and `open-external-https`. That last one opens a file whose only location is a
publisher's https URL, reads it with the default policy (POLICY_BLOCKED, nothing fetched), then reads it with
`allowOrigins`. Its https half is plain fetch, not RPC: route `ids.httpsUrl` to serve `ids.httpsText`.
`ids.file` names the subject each case opens. `@efs/sdk/testing` exports the matcher:
`createRpcReplay(t).answer(body)` and `replayFetch(t)` for `createEfs({ fetch })`. It matches each call on
`[method, params]` and ignores the JSON-RPC id. Calls inside a batch are matched one by one, and an unmatched call
gets a JSON-RPC error and is listed in `misses`.

**Edit-flow transcripts** carry a second half, `wallet`: every EIP-1193 request the writer made of the wallet, in
order, as `{ method, params, result | error }`. `replayProvider(t)` (`@efs/sdk/testing`) answers them by the same
matching rule as the RPC half, and throws recorded errors with their `code`. So a page wired to
`createEfs({ fetch: replayFetch(t) })` and a wallet backed by `replayProvider(t)` replays a whole edit with no chain and
no wallet, provided it follows `steps` exactly: the same calls in the same order, with the same options. Blocks mined
between steps are already in the recorded answers. Replays of writes also need the consumer's clock at the recording's time: a send is refused before the
wallet is asked once the device's clock is past its plan's deadline (the basis block's timestamp + 15 minutes,
CHAIN_STALLED), so on the real clock a transcript stops sending about 15 minutes after it was recorded. Shift the
consumer's `Date`, and only `Date`, to start at the first recorded head's timestamp (Playwright's `page.clock` also
fakes `performance`). The cases edit `ids.file` (readme.txt at the Realm root) as `ids.account` (the
fixture principal) from `ids.base` to the bytes of `ids.text`, giving `ids.revision`:
- `edit-one-approval`: open → planEditFile → runSequence → COMPLETE (`final: false`, "Saved · confirming") → the new
  HEAD reads back.
- `edit-reload-resume`: the wallet broadcasts but its response is lost, and the page reloads while the transaction is
  pending. `runSequence(parts, { settleMs: 0 })` → IN_FLIGHT. After the reload, `pendingSequences()` lists it, and
  `resume(id)` settles it from the ledger to COMPLETE with no second wallet request.
- `edit-confirming-final`: an edit saves with `final: false`, its block is finalized, and `reconcileSequence(id)` →
  `final: true`. `pendingSequences()` is then empty. Neither call uses the wallet.
`recordingProvider(inner)` is the recording side. The SDK's own `test/replay.test.ts` replays all three exactly as
above. (`settleMs: 0` there only forces IN_FLIGHT for the recording; apps use the default.) Replays answer repeated
identical calls in recorded order, so a transcript matches only the call order it was recorded with: these are the
SDK's contract tests. An app records its own flows with `recordingFetch` and `recordingProvider` against
`@efs/fixture`, and re-records whenever its call order changes.

**A live chain (`@efs/fixture`, Node only):** a second private tarball, packed from the same commit as `@efs/sdk`,
for live-chain tests such as the client's required e2e job and a dev chain. `startFixtureChain({ anvilPath?, port?,
ttlSeconds?, home?, chainId?, name? })` → `{ name, rpcUrl, chainId, deployment, deploymentPath, accounts: { fixture,
unlocked }, seed, contracts, stop() }`. `chainId` defaults to 31337 (what the recorded transcripts use); another id
builds the deployment for that chain (its realm, domain and activation carry it). `stopFixtureChain({ name, home })`
stops a chain left running under a sticky name (no-op when none), signalling only the anvil its lease names.
- **What it runs:** the contracts' own fixture tool, from the lock-verified snapshot it carries (`contracts/`, with
  `contracts/PROVENANCE.json`). That means anvil (osaka, with the EIP-7825 cap enforced), the genesis deployment, the
  Files Types and the seed. It needs `anvil` on PATH (or `anvilPath`) and `perl` (the ttl watchdog).
- **Wallet path:** anvil's ten default accounts are unlocked, so a test EIP-1193 provider forwards
  `eth_sendTransaction` for `accounts.fixture.address` (the seed's author, anvil #0) to anvil. That is the same call
  the writer's `eip1193` "direct" profile makes with a real wallet.
- **Proof:** `examples/smoke-fixture` installs both tarballs as a plain npm consumer, starts a chain, edits the
  seeded `readme.txt` and reads the edit back. CI runs it in the integration job.

## 10. Decisions from the client review (2026-11-24), as shipped

1. Every read takes the client and pins its own basis (`efs.at`, held to the read floor). The files convenience on
   the client was not built: the reads are the functions of `@efs/sdk/files`, which take `efs`.
2. Entries carry no `href`. The client's router calls `link()` (`@efs/sdk/links`).
3. Review effects are `{ code, args }` plus optional English `text`.
4. `streamFile()` (`@efs/sdk/web`) returns a pull-based `ReadableStream`; cancel or abort stops the fetches.

## 11. Earlier questions (answered)

<!-- history:start (the questions as they were asked; section 10 has what shipped) -->

1. `efs.files` re-pins a fresh `latest` basis on every call. Your list-then-open flows probably want `efs.at(...)` views. Is having both fine, or do you want only views?
2. Should a `DirectoryEntry` include an `href` (the wire link), or will you call `paths.link` yourself?
3. `review()` returns `EffectView` strings in English. Do you want message keys plus arguments instead, for your MF2 catalog? I'd lean towards keys plus arguments.
4. `stream()` returns a `ReadableStream`. Everything else is plain data. Is that acceptable for your worker plan? A stream is transferable but not clonable.

<!-- history:end -->

## Appendix: every export

<!-- export-index:start (generated by node tools/api-index.mjs write; do not edit) -->

Every name each entry point exports, with the first sentence of its JSDoc. Functions and constants always have one; a type without one is documented by the functions that take or return it, and field by field in its declaration (the published `.d.ts`). `pnpm check` fails when this list is out of date.

#### `@efs/sdk`

| Export | Kind | Summary |
| --- | --- | --- |
| `acceptSuggestedLens` | function | The reader accepts the sender's view: the suggestion's principals as a Lens, in the sender's order, then the everyone token when the suggestion ends with it, for a read's `{ lens }`. |
| `addressOf` | function | The account of a key principal: the address it pads, lowercase (as every id in a result), or null for a principal that is not a key principal. |
| `canonicalLocator` | function | The one spelling a writer publishes for a locator (efs/locators/1), or null when a writer may not publish it. |
| `checkGatewayUrl` | function | Check one gateway entry (for gateways.ipfs, arweave or swarm) as createEfs will, for a settings screen: the normalized URL, or why it is refused (never repeating the entry). |
| `checkLocator` | function | Whether a writer may publish a files-external/1 locator, by its shape alone: pure, for checking one as it is typed (as checkName is for names), and exactly what the planners refuse. |
| `checkName` | function | Check a name against files-name/3. |
| `checkStableWord` | function | Whether a word may be written now. |
| `checksumAddress` | function | EIP-55 checksum form of an address (for display). |
| `createEfs` | function | Create a client for one EFS deployment. |
| `DEFAULT_ALLOW_SCHEMES` | const | The schemes read by default: content-addressed carriers, data: and web3:// (a publisher's https is left out). |
| `displaySegment` | function | Human-friendly display segment for name text (an RFC 3987 IRI segment). |
| `EfsFault` | class | The only thing the SDK throws: caller misuse, the caller's own abort, a bad caller-supplied limit, an attempt journal that cannot be read or written, a byte stream that cannot continue (STREAM_FAILED: a stream has no other way to report), or an internal invariant failure. |
| `EVERYONE` | const | The everyone token (James 2026-12-03; PM 2026-12-11): one more Lens entry, after every author, meaning "then anyone". |
| `FOLD_RULE` | const | The fold's name, for an app that says which fold it applied ("Saved as notes"): see FoldRule. |
| `foldWord` | const | Fold one typed word (see the header): the ruled fold, efs/fold/1 ("École" → "école", "Straße" → "strasse"). |
| `formatRealm` | function | The full realm form for a deployment: `eip155:<chainId>/0x<ledger, lowercase>`. |
| `fromJson` | function | Parse JSON text produced by `toJson`. |
| `isPrivateHost` | function | Whether a hostname is one a record's location may not reach unless allowPrivateHosts: pass `new URL(x).hostname`, the canonical form the WHATWG parser (and so fetch) serializes, never raw text (`127.1`, `0x7f.0.0.1` and `[::ffff:7f00:1]` are loopback only once parsed). |
| `keyPrincipal` | function | Key principal: the account's address left-padded to 32 bytes (lowercase), the author id results carry for an EOA or an exact 23-byte EIP-7702 delegation designator. efs.lens.principalOf is the same; addressOf turns one back. |
| `link` | function | The link string for an object or revision. |
| `LINK_PREFIX` | const | The first segment of every system link (`~efs`); the name profile reserves it, so no path can look like a link. |
| `loadWordFold` | function | Load the ruled word fold's data (its own chunk, about 46 KB gzipped with its engine), once. |
| `MAX_LINK_LENS` | const | The most principals a link's Lens may name (the deployment may allow fewer; reads enforce its limit). |
| `MAX_NAME_BYTES` | const | The longest name files-name/3 admits, in UTF-8 bytes. |
| `memoryByteStore` | function | In-memory byte store, least recently used first out (default 32 MiB). |
| `NAME_PROFILE` | const | The name profile folder and file names are checked against: files-name/3 (UTF-8, byte-exact, case-sensitive). |
| `normalizeName` | function | The NFC form of a name, at the chain's pinned Unicode (18.0.0; never the engine's normalize(), so every engine gives the same name, and the same key). |
| `parseLink` | function | Parse a link string from a route: its shape (`~app`, ` |
| `parseSegment` | function | Decode one segment (wire, display or encodeURIComponent form) to exact bytes. |
| `positionKey` | function | A position's key: a purpose (`PURPOSES`), the subject it is about and the role within it. |
| `principalDisplay` | function | How to show a principal: an account (`address`, for a key principal), one of the given contracts (`contract`), or an opaque principal id. |
| `PROTOCOL_INPUTS` | const | The contracts commit (and, once release pinning starts, the release digest) this SDK build was generated from. |
| `PURPOSES` | const | Binding purpose ids (keccak256 of their preimages, checked at codegen): the first word of a positionKey. |
| `recordId` | function | A record's id: its Type and the keccak256 of its body. |
| `splitRealm` | function | Split the realm off the front of a route path (what follows `#/r/`). |
| `suggestLens` | function | A writer's Lens as the suggestion a link carries (`link({ …, suggested: suggestLens(lens) })`). |
| `toJson` | function | Serialize SDK data (results, plans, journal records) to JSON text. |
| `typeId` | function | A Type's id: its shape, the Types its fields refer to (in order) and its rule. |
| `validateDeploymentManifest` | function | Check an efs-deployment/2 (or /1) document field by field: `{ ok: true, deployment }` (the SDK's DeploymentInfo) or `{ ok: false, problems }`. createEfs runs it; call it yourself to report a bad document before creating a client. |
| `VIEW_KINDS` | const | Every kind a listing row can be (file, folder, other, subject, revision, topic, record, address, invalid): pass a subset as `kinds` to filter a listing; a kind outside this list is MISUSE. |
| `wireSegment` | function | Canonical wire segment for exact name bytes: pure ASCII, RFC 3986 percent-encoding with the unreserved characters literal, except a final "." (%2E). |
| `WORD_DETAILS` | const | Every WordDetail, for a client that wants to check its message map at runtime too. |
| `AbortSignalLike` | interface | Minimal structural AbortSignal: the DOM and Node signals both satisfy it. |
| `Address` | type |  |
| `AddressesResult` | type | addressesOf's answer: a row for each id, or UNKNOWN when nothing could be said of any. |
| `Attempt` | interface |  |
| `AuthorAddress` | type | One author's address, or why there is none to show. |
| `Basis` | interface |  |
| `BasisPolicy` | type |  |
| `ByteStore` | interface | Exact verified bytes, keyed by content id (record id or sha256). |
| `CallOpts` | interface |  |
| `Capabilities` | interface | What this client can use on its deployment, decided from the document at creation (no read). |
| `CaughtUp` | interface | What onCaughtUp tells a listener: the policy whose BEHIND episode closed, and the block that was served then (informational: re-read, never compare it). |
| `ChainFacts` | interface | Chain facts the deployment document records (efs-deployment.chain): a snapshot from when the instance was deployed. |
| `DeploymentInfo` | interface |  |
| `Efs` | interface |  |
| `EfsConfig` | interface |  |
| `Eip1193Like` | interface |  |
| `Everyone` | type | The type of the everyone token (EVERYONE). |
| `EveryonePageOpts` | interface | Paging for the everyone reads (PM 2026-12-11): every all-authors list is append-only and can't be read whole within a fixed bound, so a read takes the caller's `budget` (how much to read this call) and a `cursor` from the last page, and answers UNKNOWN with `next` (EveryoneUnfinished) when it stopped before the end. |
| `EveryoneUnfinished` | interface | A read that stopped before the end of an all-authors list: UNKNOWN for now, read on from `next`. |
| `Evidence` | interface |  |
| `FaultCode` | type |  |
| `FetchLike` | type | Structural fetch, so the portable core needs no DOM or Node types. |
| `FloorBlock` | interface | A block a floor holds: its number and hash. |
| `FoldRule` | type | The fold's name: the ruled fold (the vendored bundle carries its data), or the interim ASCII fold without it. |
| `FoldStep` | type | One fold step (foldWord, or a caller's own): a word, or the rule the segment breaks. |
| `GatewayConfig` | interface |  |
| `Hex` | type | A lowercase-or-mixed 0x-prefixed hex string. |
| `HomeLink` | interface | A home (an address, lowercase), then folder and file names below it, which keep their case. |
| `Lens` | interface |  |
| `LensEntry` | type | One Lens entry: an author (a principal id), or the everyone token, which is only ever last. |
| `LensInput` | type | What a read's `lens` option takes: a Lens, an array of addresses or principal ids (read as efs.lens.from reads one: each once, in order), optionally ending with EVERYONE, or "default" (the client's default Lens, as leaving it out is). |
| `LensTools` | interface |  |
| `LinkParam` | interface |  |
| `LinkParse` | type |  |
| `LinkRule` | type |  |
| `LinkShape` | interface | The parts of a link around its target, as parsed: each present only when the link has it. |
| `LinkTarget` | type | What `link` accepts: an object, path, revision, topic or home link, or a FileRef / RevisionRef from ` |
| `LiveDeployment` | interface | What the pin learned about the live deployment at its basis. |
| `LocatorCheck` | type | Whether a location could ever be read (checkLocator). |
| `LocatorRule` | type | Why checkLocator refused an ipfs://, ar:// or bzz:// locator, for an app to word (its `rule`). |
| `ManifestCheck` | type |  |
| `NameCheck` | type |  |
| `NameInput` | type |  |
| `NameRule` | type | Why a name is refused, the chain's checks in its own order (FilesName.valid; names.json `reason` in brackets): the length (`empty`, `too-long` [length]), `reserved-prefix` (starts with `~efs` [reserved-prefix]), `dot-segment` (the whole name is `.` or `..` [dot-segment]), then scanning from the first byte the first of `reserved-character` (one of `/ \ # ? % < > " \| : *` and `;`: links and EFS URL syntax keep them [ascii]), `excluded-character` (a C0 control, tab, LF and CR included, or DEL [ascii]; a C1 control, U+2028, U+2029 or a noncharacter [excluded]) or `malformed-utf8` [utf8]. |
| `ObjectLink` | interface | An object by subject id. |
| `ParseLinkOpts` | interface |  |
| `PathLink` | interface | A path from a folder named by its id (`~efs/o/<folder>/<name>/…`): that folder's object link, then at least one folder or file name, which keep their case (files-name/3). |
| `PinMismatch` | interface |  |
| `PinResult` | type |  |
| `PlaceLink` | interface | A shared-path link (`parseLink(…, { paths: true })`): one kind for root paths and address paths. |
| `PlaceLinkParse` | type | `parseLink(…, { paths: true })`'s answer: LinkParse with a PlaceLink where a topic or a home link would be. |
| `PlaceRef` | type | A shared path (PM 2026-12-08, James's model, version 1; behind `ParseLinkOpts.paths` until it is confirmed): a root path of folded words (`/humanode/projects/`), or an address path (`/0x…/notes/`: the address, then words, maybe none). |
| `PrincipalDisplay` | type | What a person should see for a principal (an author in a Lens, a row's `author`): - address: a key principal is its account's address, EIP-55 checksummed (the padded `0x0000…` id is never shown); - contract: a contract principal of this Realm, matched to an address you name (`contracts`, such as the Safe whose home you are showing) by recomputing it here: a contract principal is a hash, so it is never read back or guessed; - principal: anything else, as its id (lowercase): a contract principal you didn't name, another kind, the zero word. |
| `PrincipalId` | type | Compile-time brands only: plain strings at runtime, so results stay structured-clone-safe. |
| `ProtocolLimits` | interface |  |
| `ReadFloors` | interface | The floors of one instance, per policy (efs.readFloor()). |
| `RealmRef` | interface |  |
| `RealmRule` | type |  |
| `RealmSplit` | type |  |
| `Reason` | interface | Why something is unknown, unsupported or failed. |
| `ReasonCode` | type |  |
| `RecordId` | type |  |
| `RequestEvent` | interface |  |
| `RevertInfo` | interface | A contract revert, decoded only as far as the vendored contracts tables allow. |
| `RevisionLink` | interface | One exact revision. |
| `RpcEndpoint` | type |  |
| `SegmentParse` | type |  |
| `SequenceFault` | interface | Where a save stood when runSequence or resume threw, set as plain properties on the EfsFault. |
| `StableWordCheck` | type |  |
| `SubjectId` | type |  |
| `SuggestedLens` | interface | A Lens a link's sender suggested (the leading `@` segment; v1's `?lenses=` and `?lens=` read too; PM 2026-12-08): the sender's suggested view, never the reader's own Lens. |
| `TopicLink` | interface | A topic: a path of words. |
| `TypeId` | type |  |
| `UnstableCheck` | type | Why a word is not stable (checkStableWord). |
| `ViewKind` | type |  |
| `ViewLens` | interface | A Lens with a view's sources applied (applyViewSources; James 2026-12-08, PM D2): the explicit Lens, then the sources after every explicit author, each marked with who added it and where. |
| `ViewSource` | interface | One principal a view added to a Lens: who the view's author is (`addedBy`, in the explicit Lens) and where it is. |
| `WalletMismatch` | interface | The wallet moved off the plan's chain or account. |
| `WordDetail` | type | Why a topic segment is refused (LinkParse `detail` for `bad-word`): the chain's word rules (each with its `code`) and the link grammar's own fold-independent ones, or "fold-refused" when the caller's fold refused the segment. |

#### `@efs/sdk/links`

| Export | Kind | Summary |
| --- | --- | --- |
| `acceptSuggestedLens` | function | The reader accepts the sender's view: the suggestion's principals as a Lens, in the sender's order, then the everyone token when the suggestion ends with it, for a read's `{ lens }`. |
| `checkStableWord` | function | Whether a word may be written now. |
| `FOLD_RULE` | const | The fold's name, for an app that says which fold it applied ("Saved as notes"): see FoldRule. |
| `foldWord` | const | Fold one typed word (see the header): the ruled fold, efs/fold/1 ("École" → "école", "Straße" → "strasse"). |
| `formatRealm` | function | The full realm form for a deployment: `eip155:<chainId>/0x<ledger, lowercase>`. |
| `link` | function | The link string for an object or revision. |
| `LINK_PREFIX` | const | The first segment of every system link (`~efs`); the name profile reserves it, so no path can look like a link. |
| `loadWordFold` | function | Load the ruled word fold's data (its own chunk, about 46 KB gzipped with its engine), once. |
| `MAX_LINK_LENS` | const | The most principals a link's Lens may name (the deployment may allow fewer; reads enforce its limit). |
| `parseLink` | function | Parse a link string from a route: its shape (`~app`, ` |
| `splitRealm` | function | Split the realm off the front of a route path (what follows `#/r/`). |
| `suggestLens` | function | A writer's Lens as the suggestion a link carries (`link({ …, suggested: suggestLens(lens) })`). |
| `WORD_DETAILS` | const | Every WordDetail, for a client that wants to check its message map at runtime too. |
| `FoldRule` | type | The fold's name: the ruled fold (the vendored bundle carries its data), or the interim ASCII fold without it. |
| `FoldStep` | type | One fold step (foldWord, or a caller's own): a word, or the rule the segment breaks. |
| `HomeLink` | interface | A home (an address, lowercase), then folder and file names below it, which keep their case. |
| `LinkParam` | interface |  |
| `LinkParse` | type |  |
| `LinkRule` | type |  |
| `LinkShape` | interface | The parts of a link around its target, as parsed: each present only when the link has it. |
| `LinkTarget` | type | What `link` accepts: an object, path, revision, topic or home link, or a FileRef / RevisionRef from ` |
| `ObjectLink` | interface | An object by subject id. |
| `ParseLinkOpts` | interface |  |
| `PathLink` | interface | A path from a folder named by its id (`~efs/o/<folder>/<name>/…`): that folder's object link, then at least one folder or file name, which keep their case (files-name/3). |
| `PlaceLink` | interface | A shared-path link (`parseLink(…, { paths: true })`): one kind for root paths and address paths. |
| `PlaceLinkParse` | type | `parseLink(…, { paths: true })`'s answer: LinkParse with a PlaceLink where a topic or a home link would be. |
| `PlaceRef` | type | A shared path (PM 2026-12-08, James's model, version 1; behind `ParseLinkOpts.paths` until it is confirmed): a root path of folded words (`/humanode/projects/`), or an address path (`/0x…/notes/`: the address, then words, maybe none). |
| `RealmRef` | interface |  |
| `RealmRule` | type |  |
| `RealmSplit` | type |  |
| `RevisionLink` | interface | One exact revision. |
| `StableWordCheck` | type |  |
| `SuggestedLens` | interface | A Lens a link's sender suggested (the leading `@` segment; v1's `?lenses=` and `?lens=` read too; PM 2026-12-08): the sender's suggested view, never the reader's own Lens. |
| `TopicLink` | interface | A topic: a path of words. |
| `UnstableCheck` | type | Why a word is not stable (checkStableWord). |
| `WordDetail` | type | Why a topic segment is refused (LinkParse `detail` for `bad-word`): the chain's word rules (each with its `code`) and the link grammar's own fold-independent ones, or "fold-refused" when the caller's fold refused the segment. |

#### `@efs/sdk/files`

| Export | Kind | Summary |
| --- | --- | --- |
| `checkRetrieval` | function | Read `input.locator` as a reader would and check it serves `length` bytes with this `sha256`. |
| `DEFAULT_EVERYONE_BUDGET` | const | The default budget of an everyone read: the most READS one call makes when the caller leaves `budget` out (a link, which can't choose). |
| `fileChunks` | function | Verified chunks of an opened file, pulled on demand. |
| `fileVersions` | function | Everyone's versions of a file under a Lens: the Lens decision, the Lens tier, the creator's row and a page of the public tier, read at one block. "N versions" is `public.live`, never `count`. |
| `findReadme` | function | A folder's README among a listing's rows (a convention, not a ruling): the file row named exactly README.md, or else the first file row, in listing order, whose name lowercases (ASCII letters only) to readme.md. |
| `folderNames` | function | Names for folders by the spec §3.7 order, at one block: for each folder, the reader's own entry in their home or a folder they created, else its creator's entry, else the first Lens author's (in Lens order), else null; newest entry first within one author. |
| `HISTORY_WALK_VERSIONS` | const | The default budget: the versions one call reads back from a removed head before it answers UNKNOWN with a resume point. |
| `listFolder` | function | One page of a folder's entries under a Lens, read at one block. |
| `listFolderAll` | function | A folder's listing gathered over as many pages as it takes, up to `maxRows` rows (default 1,000; the last page is asked for no more rows than are left, so never more than maxRows) and 1,000 pages. |
| `listRemoved` | function | List `author`'s removed entries in `folder` (released, or hidden), each with its last target, a page of their scope list at a time, at one block. |
| `lookupEntry` | function | Look up one name in a folder under a Lens: the Lens's choice (`selected`), and every author in the Lens with an entry at that name, in Lens order with when each was first placed (`candidates`), so an app can show same-named entries as a list. |
| `MAX_FOLDER_ALL_ROWS` | const | The largest `maxRows` one listFolderAll call takes (more is MISUSE; the default is 1,000): a bound per call, not on the listing; pass `next` to continue. |
| `MAX_HISTORY_PAGE` | const | The largest `max` revisionHistory accepts (MISUSE above; default 32): a bound per call, not on the history; pass `next` to continue. |
| `MAX_HISTORY_VERSIONS` | const | The chain's own bound on one walk: LedgerViews.historyAt counts its hops in a uint16 and walks from the live head, and this walk asks two hops a version (the version, and the hops a mask takes to find its last BIND's kind), so a history read back as far as ⌊65,535 / 2⌋ versions in all. |
| `MAX_MEDIA_TYPE_BYTES` | const | The longest media type the chain accepts, in bytes (release constants.files.mediaType.maxLength). |
| `MAX_SIBLINGS` | const | The digest-list entries one read scans for other locations by default (`scan` raises it; no fixed most). |
| `MAX_VERSIONS_PAGE` | const | The most public-tier entries scanned in one call, and the default `limit` (the topic readers' row bound). |
| `normalizeMediaType` | function | Normalize a caller's media type to the one spelling a writer stores, or refuse it with the chain's code. |
| `openFile` | function | Resolve a file's HEAD revision under the Lens, then its content layout. |
| `openHome` | function | Open a home (`/0x<address>`, a HomeLink with no names): the address's author identity at one block (the gateway's Keys.principalFor: a key account's key principal, a contract's Realm contract principal), and the Lens to list it under, the reader first, then that owner, then `base`. |
| `openObject` | function | What an object link's id is, from one batched read: a files-directory/1 record is a FOLDER; a record of any other Type is a RECORD with its Type; else a created subject is a FILE (then opened under the Lens); else ABSENT_PROVEN. |
| `openPath` | function | Open a path link: names below a folder named by its id (`~efs/o/<folder>/<name>/…`, a PathLink) or below a home (`/0x<address>/<name>/…`, a HomeLink with names). |
| `openPlaceLink` | function | Open a shared-path link in the order above. |
| `otherLocations` | function | A file's other locations, as a read of its own: the digest list of its sha256 (every location anyone published for these bytes), in the order a whole-file read tries them when the revision's own location fails, with who published each. |
| `planAddLocation` | function | Plan publishing another location for bytes, for writer.runSequence: one files-external/1 record (and the empty chunk every external descriptor references), no bind, no name. |
| `planAdoptRevision` | function | Plan making `revision` your version of `file` (one BIND of your HEAD, nothing published), for writer.runSequence. |
| `planCreateFile` | function | Plan a new file `name` in `folder`: one review, one prompt in the common case (large content splits into parts, the finish kept in one publication so the file appears whole). |
| `planCreateFolder` | function | Plan a new, empty folder `name` in `folder`. |
| `planEditFile` | function | Plan an edit of `file` from `base` to `content`, for writer.runSequence. |
| `planHideEntries` | function | Plan hiding other authors' entries (an UNBIND, a mask, at your own position at each name): nothing shows there for a reader whose Lens puts you before the entry's author; readers who rank that author first still see it. |
| `planLinkEntries` | function | Plan hardlinks: for each entry, your own entry `name` in `folder` pointing at an existing file, which stays where it is (the name record when missing, then the FOLDER bind; nothing is released). |
| `planMoveEntries` | function | Plan moves and renames of your own entries: each one RELEASEs the old place (the Lens falls through to the next author there) and BINDs the new one, atomically in one publication. |
| `planReadme` | function | Plan a folder's README (a convention, not a ruling): planCreateFile named README.md, directly in `folder`, with no media type. |
| `planRemoveEntries` | function | Plan removing your own entries from their folders. |
| `planRestoreEntries` | function | Plan putting your removed entries back (released or hidden), each to the target it had before. |
| `planUnhideEntries` | function | Plan removing your hides (RELEASE of your own MASKED entries): the Lens falls through to the next author's entry at each name again. |
| `planWithdrawLocation` | function | Plan withdrawing a location you published, for writer.runSequence: one WITHDRAW of your first publication of its files-external/1 record (by its id, or by that admission). |
| `readBytes` | function | Read the whole file, verified, bounded by maxBytes. |
| `readJson` | function | readText, then the text as JSON (JSON.parse, after the same removal of one leading byte order mark): VERIFIED with `value`, NOT_JSON (stage "decode", with the text) when it does not parse, or NOT_TEXT when it is not UTF-8. |
| `README_NAME` | const | The name a folder's README has (a convention, not a ruling). |
| `readPath` | function | Read a file by path in one call: resolvePath from `o.from` (default: the seeded Directory), openFile on what the path names, then readBytes. |
| `readRange` | function | Read [offset, offset + length) of an opened file, verified. |
| `readText` | function | readPath, then the bytes as UTF-8 text: VERIFIED with `text`, or NOT_TEXT (stage "decode", with the bytes) when they are not valid UTF-8 (never decoded with replacement characters). |
| `resolvePath` | function | Resolve a path of names from a folder the caller names, under a Lens, at one block. |
| `revisionAuthorship` | function | Who stands behind each revision (PM 2026-12-08): "signed" (signed by the author, checked by the SDK from the evidence row), "this-chain" (sent by the author, this chain only) or "unknown" with `why`. |
| `revisionHistory` | function | A file's revision history from `from`: that revision, then the revision it was edited from (OpenedFile.parent), and so on to the file's first revision, newest first, every one read at one block (one pin, one endpoint), up to `max`. |
| `revisionOf` | function | The RevisionRef of an opened file's revision: what planEditFile takes as `base` and revisionHistory as `from`, and what openFile opens to read that exact revision again. |
| `SPAN_READS_PER_CHUNK` | const | The span walk's node budget, per 8,160-byte chunk asked for (plus two for the range's ends): a default, raised by `spanReadsPerChunk`. |
| `unverifiedChunks` | function | Stream a whole file, emitting external bytes before they can be verified. |
| `walkFolder` | function | Every page of a folder's listing under a Lens, in order: the first from `o.cursor` (or the start), then each page's `next`. |
| `AddLocationInput` | interface |  |
| `AddLocationOpts` | interface |  |
| `AddLocationPlanResult` | type |  |
| `AddLocationReview` | interface |  |
| `AdoptPlanResult` | type |  |
| `AdoptReview` | interface | What the review dialog shows. |
| `AdoptRevisionInput` | interface |  |
| `AdoptRevisionOpts` | interface |  |
| `Authorship` | type | Who stands behind a revision: signed by the author, sent by the author on this chain only, or unknown. |
| `AuthorshipResult` | type |  |
| `AuthorshipRow` | interface |  |
| `AuthorshipWhy` | type | Why a revision's authorship is unknown. |
| `ByteGrade` | type |  |
| `ByteRangeResult` | interface |  |
| `BytesOpts` | interface |  |
| `CreateFileInput` | interface |  |
| `CreateFilePlanResult` | type | planCreateFile's result: a folder plan, or (external content only) LOCATION_UNVERIFIED: the location did not read as these bytes now (see RetrievalCheck), so nothing was planned. |
| `CreateFileReview` | interface |  |
| `CreateFolderInput` | interface |  |
| `CreateFolderReview` | interface |  |
| `CursorBasis` | interface | The block every call of one everyone read is read at, as a cursor carries it. |
| `EditFileInput` | interface |  |
| `EditFileOpts` | interface |  |
| `EditLayout` | type |  |
| `EditPlanResult` | type |  |
| `EditReview` | interface | What the review dialog shows. |
| `EntryCandidate` | interface | One author's live entry at a name. |
| `EntryKind` | type | What a row is. |
| `EntryLookup` | type |  |
| `EntryRef` | interface | One name at one parent. |
| `EntryRefusal` | interface | Why one entry of a plan was refused. |
| `EntryTarget` | type | What a folder entry points at: a file (subject) or a folder (directory record). |
| `EveryoneCursor` | interface | Where an everyone read reads on (an UNFINISHED answer's `next`): data, valid only for the same read (the same place, name or file, Lens and folder mark; MISUSE otherwise) in the client that made it. |
| `EveryoneOpts` | type | The options an everyone read takes (EveryonePageOpts with this SDK's cursor). |
| `ExternalContent` | interface | Content stored elsewhere: the revision names a files-external/1 locator and its sha256. |
| `FileChunks` | interface | Verified chunks of a file. |
| `FileRef` | interface |  |
| `FileVersion` | type | One author's version. |
| `FileVersionsCursor` | interface | Where the public tier carries on: an absolute list position and what the earlier pages saw. |
| `FileVersionsOpts` | interface |  |
| `FileVersionsResult` | type |  |
| `FolderAll` | type | What listFolderAll read: PRESENT with every page's rows, or the first page's own status when it wasn't PRESENT. |
| `FolderCoverage` | type |  |
| `FolderCursor` | interface | Continues a listing. |
| `FolderName` | interface |  |
| `FolderNameInput` | interface |  |
| `FolderNameRow` | interface |  |
| `FolderNamesOpts` | interface |  |
| `FolderNamesResult` | type |  |
| `FolderPage` | type |  |
| `FolderPlanOpts` | interface |  |
| `FolderPlanResult` | type |  |
| `FolderRef` | interface | A folder: its files-directory/1 record id, which is also its permanent link (`~efs/o/<directory>`) and the subject of its entries' FOLDER bindings. |
| `FolderReviewBase` | interface | What every folder review carries (prompts, gas and records as in EditReview). |
| `FolderRow` | interface |  |
| `HideEntriesInput` | interface |  |
| `HideReview` | interface |  |
| `HideReviewItem` | interface |  |
| `HistoryCoverage` | type | How much of the chain a page holds. |
| `HistoryOpts` | interface | revisionHistory's options: `max`, and the call options every read takes. |
| `HistoryResume` | interface | Where a history walk stopped when its budget ran out: pass it back (`historyResume`) and the walk continues from there with a fresh budget, counting on from `walked`. |
| `HistoryWalkOpts` | interface | How far a history walk may go: `historyVersions` per call (default HISTORY_WALK_VERSIONS), from a resume point. |
| `HomeOpen` | type |  |
| `HomeRef` | interface | A home: an address as a folder parent (design §12.5). |
| `JsonRead` | type | What readJson read: VERIFIED with `value`, NOT_JSON or NOT_TEXT (stage "decode"), or readPath's answer. |
| `LastBound` | type | What an entry pointed at before it was removed, read from its history: - KNOWN: the target of its last BIND, which Restore binds again; - NEVER_BOUND: a hide with no earlier bind by this author (a lone hide of someone else's entry at that name): there is nothing to restore, and Unhide (planUnhideEntries) removes the hide; - UNKNOWN: the walk's budget ran out (`resume` says where it stopped; pass it back as `historyResume`, or raise `historyVersions`), or the reader can't walk it (`reason`); never a guess. |
| `LensVersion` | type | A Lens author's version, with their place in the Lens. |
| `LensView` | interface | What a reader with this Lens sees at a name. |
| `LinkEntriesInput` | interface |  |
| `LinkReview` | interface |  |
| `LinkReviewItem` | interface |  |
| `ListFolderAllOpts` | interface | listFolderAll's options: listFolder's, plus `maxRows`. |
| `ListFolderOpts` | interface |  |
| `ListRemovedOpts` | interface |  |
| `Location` | interface |  |
| `LocationAttempt` | interface |  |
| `MediaTypeCheck` | type |  |
| `MoveEntriesInput` | interface |  |
| `MoveInput` | interface |  |
| `MoveReview` | interface |  |
| `MoveReviewItem` | interface |  |
| `ObjectOpen` | type |  |
| `OpenedFile` | interface |  |
| `OpenPathOpts` | interface |  |
| `OpenPlaceOpts` | interface |  |
| `OpenResult` | type |  |
| `OtherLocation` | interface | One other location of a file's bytes, as otherLocations lists it. |
| `OtherLocations` | type | What otherLocations read: the file's other locations with the list's coverage, or why the list can't be read. |
| `OtherLocationsCoverage` | type | How much of the digest list otherLocations vouches for, in FolderCoverage's shape. |
| `OtherLocationsOpts` | interface |  |
| `ParentRef` | type | Where entries live: a folder (a files-directory/1 record), a home (an address), a shared path (a topic) or the shared root. |
| `PathInput` | type | A path: "/a/b.txt" or "a/b.txt" (names split on "/", taken as written), or the names themselves. |
| `PathOpen` | type |  |
| `PathRead` | type | What readPath read: VERIFIED bytes, or the first step that did not succeed (`stage`) with that step's result. |
| `PathRef` | interface | A shared path (contracts 382ca33, the shared-paths release): a registered topic as a place for named entries. |
| `PathResolution` | type |  |
| `PathStep` | interface |  |
| `PlaceCursor` | interface | Where step 2 reads on (an UNFINISHED openPlaceLink's `next`): the listed authors' listing of the sub-path so far, sealed (files/cursor-seal.ts) like every everyone cursor: changed, or another client's, is UNKNOWN CURSOR_REFUSED. |
| `PlaceOpen` | type |  |
| `PublicVersions` | type | The public tier: everyone else, newest first author first (by first HEAD statement, never by latest edit). |
| `ReadmeInput` | interface | planReadme's input: the folder, the README's bytes, and the Lens the person sees the folder through. |
| `ReadOpts` | interface |  |
| `ReadPathOpts` | interface | readPath's options: resolvePath's (the Lens, `maxSegments`), readBytes' byte options, and where the path starts. |
| `RemovedCursor` | interface | Continues a removed-entries listing: an index into the author's scope list, for the same folder and author. |
| `RemovedPage` | type |  |
| `RemovedRow` | type |  |
| `RemoveEntriesInput` | interface |  |
| `RemoveReview` | interface |  |
| `RemoveReviewItem` | interface |  |
| `ResolvePathOpts` | interface |  |
| `RestoreEntriesInput` | interface |  |
| `RestoreEntriesOpts` | interface | planRestoreEntries' options: a folder plan's, and how far an unguarded restore reads an entry's history back to find its target (HistoryWalkOpts; a guarded restore binds the stored target and walks nothing). |
| `RestoreReview` | interface |  |
| `RestoreReviewItem` | interface |  |
| `RetrievalCheck` | interface | Whether one location serves a file's bytes now (checkRetrieval). |
| `RetrievalInput` | interface |  |
| `RetrievalOpts` | interface |  |
| `RevisionHistory` | type | What revisionHistory read: PRESENT with the revisions, newest first, or why the start revision could not be read. |
| `RevisionRef` | interface |  |
| `RootRef` | interface | The shared root (`/`): the fixed, ownerless parent of top-level names and child marks, not a Directory record. |
| `SelectedEntry` | interface | The entry a Lens selects at a name (lookupEntry's `selected`, resolvePath's `entry.selected`): its row, plus which binding it is. |
| `StreamFailure` | interface |  |
| `StreamOpts` | interface |  |
| `TextRead` | type | What readText read: VERIFIED with `text`, NOT_TEXT (stage "decode") with the bytes, or readPath's answer. |
| `UnhideEntriesInput` | interface |  |
| `UnhideReview` | interface |  |
| `UnhideReviewItem` | interface |  |
| `UnverifiedChunks` | interface | Chunks emitted before they are verified. |
| `UnverifiedOpts` | interface |  |
| `UnverifiedResult` | interface |  |
| `VersionsDecision` | type | What the file shows under the Lens (LensReader.resolve, as openFile reads it): the first Lens author with a BOUND or MASKED head decides; UNSET and RELEASED heads fall through. |
| `WithdrawLocationInput` | type | Which location to withdraw: its files-external/1 record id (`descriptor`, the id planAddLocation's review names), or the admission that published it (`admission`, an ordinal). |
| `WithdrawLocationOpts` | interface |  |
| `WithdrawLocationPlanResult` | type |  |
| `WithdrawLocationRefusal` | type | Why planWithdrawLocation planned nothing, one code per result. - NOT_A_LOCATION: no record has this id, the record is not a files-external/1 record, or the admission does not exist or is not a PUBLISH or REUSE of one. - NOT_YOURS: the admission was published by someone else (`publisher`): only its publisher can withdraw it. - NOT_FIRST_PUBLISHER: the record's first admission (`admission`) is not yours, or the admission asked for is not the record's first (a REUSE, or a PUBLISH of it again: a later publication). |
| `WithdrawLocationReview` | interface |  |

#### `@efs/sdk/actions`

| Export | Kind | Summary |
| --- | --- | --- |
| `ACTION` | const | The action kinds a plan may use. |
| `actionGas` | function | The model's gas for one action (without the per-publication terms and the record lists, which publicationGas and modelGas add). |
| `actionsHash` | function | The hash of a publication's actions as the ledger checks them (keccak256 of their ABI encoding), part of its digest. |
| `atomicBatchSupport` | function | Whether the wallet can run calls atomically on this chain (EIP-5792 wallet_getCapabilities). |
| `attemptLock` | const | The lock an attempt is listed under (Journal.unresolved): its discard's owner lock (`discarded.lock`) when it is a well-formed lock key, else the lock its plan names (lockKey(record.plan)). |
| `createWriter` | function | A writer for one account: plan, review, send and reconcile publications, and run split saves (runSequence, resume), each plan journaled before it can broadcast and admitted by the ledger at most once. |
| `decodeJournalRecord` | function | Parse a stored record. |
| `decodeRevert` | function | Decode revert data as far as the vendored contracts tables allow: the selector always, the error's name only when the vendored errors table has it, its arguments only when they decode cleanly as that error. |
| `decodeSequenceRecord` | function | Parse a stored sequence. |
| `DISCARD_WORDS` | const | What the person is told when an attempt is discarded, and what to show before the Discard press: the `detail` of every DISCARDED answer (writer.discardDamagedAttempt, a discarded attempt's reconcile, and a save with a discarded part). |
| `encodeJournalRecord` | function | The storage form of a record (see docs/design/journal-storage.md): JSON, bigints as tagged decimal strings. |
| `encodeSequenceRecord` | function | The storage form of a sequence record (the same tagged JSON as encodeJournalRecord). |
| `gasLimitOf` | function | The gas limit to sign or ask the wallet for, or a refusal. |
| `gasPlanFor` | function | The gas model and cap to split with on this deployment's chain: its (target, schedule) pair (feeScheduleOf). |
| `headSnapshotHash` | function | ILedgerCommitments.headSnapshotHash (head-snapshot profile 2): keccak256(abi.encode(uint8 state, uint64 revision, uint64 admission, bytes32 target)), `target` the head's STORED target word. |
| `HIDE_WARNING_WORDS` | const | What to tell the person before the hide press (Codex's words, issue 90). |
| `isResolved` | const | True for a stage that ends an attempt (COMMITTED, NOT_COMMITTED_PROVEN, NOT_SENT); see isSettled for finality. |
| `isSettled` | const | Nothing left to check for this attempt: NOT_SENT, NOT_COMMITTED_PROVEN, or COMMITTED at a finalized block. |
| `kernelQuote` | function | The kernel's quote (LedgerIngress._foldAndQuote, formula 3), exactly as gas-plan.mjs `quote()` computes it: fresh slots for each new record (with its references and digest specs) and each publish's rewrites; for each BIND, UNBIND or RELEASE the work model's row of its class (classesOf), with the surcharge's row when its purpose is the work model's `surchargePurpose` (the kernel's own test: the words are equal, zero included); every WITHDRAW after the first adds the later row; and the prefix floor and final reserve they price. |
| `limitMayExceedCap` | function | Whether the gas limit a send signs for this publication could go over txGasCapOf(deployment), decided from the planner's figures alone (no I/O), so a client asks writer.review (an eth_estimateGas) only for the parts it flags. |
| `localLocks` | function | Locks for this JavaScript context only: callers queue in order, and `wait` is false (BUSY at once if held), true (queue until free) or a number of milliseconds (BUSY if not acquired in time). |
| `lockKey` | function | The lock key: one submission at a time per (chain, realm, deployment, account), in the journal scope. |
| `MAX_SPLIT_DEPTH` | const | How many times a planned part may be re-split, at most (each level at least doubles its pieces). |
| `memoryJournal` | function | In-memory journal with an in-process lock. |
| `openJournal` | function | Open a journal without a writer: what an app shows after a reload, before the person reconnects ("Partially saved (2 of 5) — Continue"). |
| `planPublication` | function | Plan one publication from its actions and bodies, without a wallet (what `writer.planActions` runs): limits checked, the nonce and acceptance profile read at a pinned basis, the calldata encoded. |
| `publicationGas` | function | The planning estimate shown to people: the model plus intrinsic gas and the calldata of the encoded call (every byte priced as non-zero), plus the first-write surcharge when `firstWrite`. |
| `reconcileAttempt` | function | Settle one journaled attempt from the ledger, by plan id, without a wallet (what `writer.reconcile` runs): COMMITTED, NOT_COMMITTED_PROVEN or UNKNOWN, with `final`. |
| `reservoirProfile` | function | True when the deployment's fee schedule splits execution gas from state gas (the vendored schedule has `executionGas`, as amsterdam does: EIP-8037's reservoir). |
| `splitPublications` | function | Greedy, order-keeping split: each publication takes as many whole units as fit. |
| `TIP_CEILING` | const | The highest tip the SDK takes from a node, unless SendOpts.tipCeiling says otherwise: 100 gwei, in wei. |
| `TX_GAS_CAP` | const | EIP-7825's per-transaction gas cap (2^24): the default when the deployment document states none. |
| `TX_GAS_HARD_MAX` | const | EIP-8037's ceiling on tx.gas (2^32 − 1): the reservoir profile's limit never goes above it. |
| `txGasCapOf` | const | The cap of this deployment's chain (efs-deployment.chain.txGasCap). |
| `WALLET_ANSWER_CODES` | const | The reasons a "wallet-answer" event carries: exactly these, the ones meaning the wallet or its node answered. |
| `ActionData` | interface | One ledger action (contracts src/interfaces/Actions.sol), as plain data. |
| `AdvisoryWriter` | interface | What a planner needs of a writer to attach the advisory to its PLANNED answer: an EfsWriter has it. |
| `AttemptRecord` | interface |  |
| `AttemptStage` | type |  |
| `Authorizer` | type |  |
| `BatchLimits` | interface |  |
| `BatchSendResult` | type |  |
| `BindRow` | type | The gas-model row a BIND, UNBIND or RELEASE is priced at. |
| `BlockRef` | interface | A block by height and hash: where something was seen, so a read at or after it (on the same chain) sees it too. |
| `DiscardAdvisory` | interface | What this journal knows of discarded attempts that may still land, for one lock (writer.discardAdvisory, and the `advisory` of every planner's PLANNED answer, a review and an open save's progress). |
| `DiscardClearedBy` | type | How a discarded attempt was proven unable to land: the ledger evidence, at a finalized block. |
| `DiscardedAttempt` | interface | One discarded attempt, as this journal records it. |
| `DiscardResult` | type | writer.discardDamagedAttempt's answer. |
| `EffectView` | interface | Stable codes for the client's message catalog. |
| `EfsWriter` | interface |  |
| `FloorModel` | interface | The kernel's floor, per schedule (gas/model.json profiles.<schedule>.floor). |
| `GasConstants` | interface | One fee schedule's fitted constants (release.json gasModel.schedules[name]; generated as GAS_SCHEDULES). |
| `GasLimit` | type |  |
| `GasLimitInput` | interface |  |
| `GasModel` | interface | The model the planner splits with: what the per-transaction cap counts, for one fee schedule. |
| `GasPlan` | type |  |
| `GuardHead` | interface | One guarded head: whose, where, and the snapshot hash the plan expects it to have before the publication. |
| `GuardMode` | type | Whether a writer guards its publications (WriterConfig.guard): "never" does not; "auto" (the default) does whenever the deployment's live execution set has the guard (capability b0, as the chain's describe() gives it at the plan's pin: PinResult `live.capabilities`; the document's `activation.capabilities` is only checked against it); "always" does, and a Realm without it refuses the plan (NOT_VERIFIED_DEPLOYMENT, permanent). |
| `GuardTerm` | type | How a guarded head is priced, by what the planner read of it before the publication and whether the publication writes it (gas/model.json profiles.<schedule>.guard.note): - `written`: one of the publication's actions writes it (except the next case); - `writtenUnread`: an UNBIND or RELEASE of a head that is MASKED or RELEASED with a kept target (targetKind ≠ 0); - `twoWords`: not written, targetKind ≠ 0 (BOUND, or MASKED or RELEASED with a kept target); - `oneWord`: not written, targetKind 0 (UNSET, or a lone no). |
| `GuardTerms` | interface | One schedule's guard terms (gas/model.json profiles.<schedule>.guard: constants, split.executionGas or kernel). |
| `HideResult` | type | writer.hideDiscardWarning's answer. |
| `Journal` | interface |  |
| `JournalView` | interface | Sequences without a wallet: settle and list them before anyone connects (resume still needs the writer). |
| `KernelQuote` | interface | The kernel's own quote of a publication's floor (LedgerIngress.indexFloor's four numbers). |
| `ListKind` | type | A list's kind (gas/model.json lists): a posting list, or an author's own list at a place (the bitmap store). |
| `ListTerm` | type | A list term (efs-gas-model/4 constants.lists): an append to an empty list (`…New`) or one that opens a storage word (`…Open`), in a posting list (a place's shared list, a roll-up, a record list) or an author's own list at a place. |
| `ListTerms` | type | Counts of list terms (gas-plan.mjs `lists`): each adds constants.lists[term] once per count. |
| `LocalAccountLike` | interface | A viem LocalAccount satisfies this structurally; the SDK holds no private-key code. |
| `PartGuardHead` | interface | A guarded head in a sequence part: a GuardHead and the index, in the part's actions, of the action it belongs to (the action that writes it, or the one it decided). |
| `PartUnit` | interface | A run of a part's actions that must stay in one publication (a folder entry's actions, a topic's registration, one tag statement), with the effect that describes it. |
| `Plan` | interface | Plain, journal-safe data. |
| `PlanInput` | interface |  |
| `PlannedAction` | interface |  |
| `PlannerWriter` | interface | The writer a planner takes: an EfsWriter, or any object with these members. |
| `PlanResult` | type |  |
| `PlanSequenceResult` | type |  |
| `ReconcileOpts` | interface |  |
| `ReconcileResult` | interface |  |
| `Review` | interface |  |
| `RunResult` | interface |  |
| `SendOpts` | interface |  |
| `SendResult` | type |  |
| `SequenceEffect` | type | What a save is for, so a UI can name it and hold new saves per file. |
| `SequenceEvent` | type |  |
| `SequenceOpts` | interface |  |
| `SequencePart` | interface |  |
| `SequencePartInput` | type | A part as a planner made it: PlanInput.gas and .total carry its batching estimate and its whole gas, and `units` where it may be re-split (SequencePart.units). |
| `SequenceProgress` | interface | What the client shows: N, how many committed, and where the save is now. |
| `SequenceRecord` | interface |  |
| `SequenceState` | type | A save split into several publications (writer.runSequence). |
| `SplitOptions` | interface |  |
| `SplitPart` | interface |  |
| `SplitResult` | type |  |
| `WalletAnswerCode` | type |  |
| `WalletAnswerReason` | type |  |
| `WithLock` | type |  |
| `WordRuleTerms` | interface | A topic word's byte terms (efs-gas-model/4 constants.wordRule; gas-plan.mjs wordRuleCost). |
| `WriterConfig` | interface |  |

#### `@efs/sdk/tags`

| Export | Kind | Summary |
| --- | --- | --- |
| `applyViewSources` | function | Apply a view's sources to the explicit Lens (James 2026-12-08, PM D2): an explicit call, never inside a read. |
| `authorCount` | function | A (place, thing) pair's two counts: the authors who ever stated anything there, and how many say yes now. |
| `AUTHORITY_ROLES` | const | Every AuthorityRole, in the order a config read checks them at one place (FOLDER_ORDER without the device). |
| `blockAction` | function | A block of a setting: "none here, and don't use my parent's", a PROPERTY UNBIND at (subject, key) with no target (a lone negative, or an unbind of your own value). loadConfig, loadView and lensAt read it as `blocked`. |
| `broaderAction` | const | "subject is narrower than broader": (BROADER, subject, broader) → broader. |
| `checkText` | function | The chain's text grammar (text/1, for labels and text tags; TopicProfile.textRefusal; the raw-text release, contracts 06c8d97 item 101): 1–255 bytes of strict UTF-8, every scalar an RFC 9839 Unicode Assignable less the four line breaks. |
| `checkWord` | function | The chain's word grammar (topic-word/1, TopicProfile.wordRefusal; the emoji release, contracts cc2411b): 1–255 bytes of strict UTF-8; of ASCII only a–z, 0–9, '-', '_' and '.'; no scalar of the refused table, except a joiner or a flag's tag character in context; its own NFC; not ending with '.'; not starting with '-'; not '0x' and 40 lowercase hex digits. |
| `childId` | function | The topic one word below `parent`: the topic/1 record (parent, word page). |
| `COMMUNITY_KEY` | const | The address that belongs to a place (a config key: lensAt splices it into the Lens after the reader). |
| `decidedByKey` | function | D(K), the companion key that points K at the poll deciding it (PM working ruling 2026-12-12; Codex's voting reply §1): the exact UTF-8 bytes `efs:decided_by:1:` followed by K's role id as 64 lower-case hex digits (no 0x), hashed in the exact-bytes lane (never folded: the named lane would hash the same ASCII, but a key's identity is its bytes). |
| `DEFAULT_TAG_BUDGET` | const | The default budget of a tag read under the token: the most reads (eth_calls) one call makes when `budget` is left out. |
| `denyAction` | function | "not this", n < 0 (−1 by default): a TAG UNBIND, which may be a first statement (a lone negative). |
| `displayName` | function | The name to show for a subject under a Lens, the twin of EfsProperties.displayName (contracts 06c8d97, docs/design/display-name.md): a label in the reader's languages, else the typed form ("und") of the subject, else for a path the typed form of its last word, else the word; a subject that is no topic and has neither label has no name (ABSENT_PROVEN, source "none"). |
| `displayNameText` | function | Optional display text for a resolved name. |
| `effectiveProperty` | function | What K is at a subject for this reader: the first Lens author who says anything at K or its pointer D(K) decides (a mask on K: none; a bound D: the poll's winner, checked on both sides and counted; a masked D: their plain K, or none; else their plain K). theme is read nearest place first up the path; every other key at the subject alone. |
| `fileNames` | function | Names for files shown in a topic, by the spec §3.7 order, at one block: for each file, its tagger's own entry in their home or a folder they created, else its creator's entry, else the first Lens author's, else null. |
| `fitText` | function | The longest prefix of `text` whose UTF-8 size is at most `maxBytes`, cut only between extended grapheme clusters (Intl.Segmenter, granularity "grapheme"), so an emoji sequence, a flag, a keycap or a letter with its combining marks is kept whole or dropped whole. |
| `folderRefusal` | function | A folder save's part the ledger refused because a mark named a child place with no record yet (the kernel's E_TARGET_MISSING, before any validator): `child` is the place, `leaf` the action's index in that publication. |
| `folderWord` | function | Suggest the word for a new folder from the name somebody typed: "Mom's recipes" → `moms_recipes`, "Q: A" → `q_a`, "a/b" → `a_b` (one name, never a path); or why there is none, so the person is asked for another. |
| `FRONTPAGE_KEY` | const | The front page of a place: a convenience key name for a property a poll may decide. |
| `homeId` | function | A home: the address as a left-padded word (no record, no hash). |
| `labelActions` | function | A label of `subject` in `lang`: the text record, then the PROPERTY bind to it. |
| `labelKey` | const | The label helper: a label's key in one language, the property key of "label:" ‖ labelLang(lang) (EfsTopics.labelKey's twin, so `pt-BR` and `pt-br` are one key). |
| `labelOf` | function | What a topic or home is called under a Lens, by the label law (EfsProperties.label, per language): its label in the reader's first language whose first speaker gave a text. |
| `langTag` | function | A BCP 47 language tag, lowercased (the tag is case-insensitive; EfsTopics' own example is `pt-br`). |
| `LENS_LIST_KEY` | const | A reader's lens list, saved to the chain to fill new devices (a config key, read by loadConfig). |
| `lensAt` | function | The effective Lens at a place (the PM's working default, 2026-12-08): the base, with the place's own entry spliced in right after the reader, the same splice an address page gets. |
| `lensTagsOf` | function | A page of the places `thing` is filed at, under a Lens (see the file's header). |
| `LIST_MAX_BUDGET` | const | LensReader.MAX_BUDGET: entries one call scans at most (a larger budget is clamped). |
| `loadConfig` | function | One setting, cascading (James 2026-12-08, "config is local first"): at the place, the user's device value, then the user's published value, then the OS maintainer's, then EFS defaults' (FOLDER_ORDER); then one place up, to the root ("nearest", the default; `order: "author"` swaps the loops). |
| `loadView` | function | A place's view (efs/view): data, so read through a Lens (normally `lensAt`'s), by the same walk as loadConfig (the place and each place above it, each Lens author in order, in the caller's `order`). |
| `markAction` | const | A mark: `child` shows in `parent`, with this strength (bit 0: made on purpose). |
| `markRow` | function | The row that prices a mark statement, from the head it writes (folder-marks.json `pricing`; efs-gas-model/4, a mark's own rows). |
| `MOST_VOTES_RULE` | const | The one rule this SDK applies: most votes, the earliest tied choice on a tie, choice 0 with no votes. |
| `mostVotes` | function | The rule most-votes/1: the choice with the most votes; a tie goes to the earliest of the tied choices (the curator's order); with no votes at all, choice 0. |
| `NAME_SOURCE` | const | displayName's `source`, as the chain numbers it (EfsProperties.NAME_NONE … NAME_WORD). |
| `namedKeyForm` | function | A named key's canonical form and role id by the authoring profile (header), or why it has none. |
| `nameLanguage` | function | The language a name somebody types is stored under, from their locale or locales: the first usable one without its region (`en-US` → `en`, `fr-CA` → `fr`), with its script when it names one (`zh-Hant-TW` → `zh-hant`); `en` when none is usable. |
| `nameLanguages` | function | The `langs` for a name read (topicName, topicNames, displayName), from the reader's locale or locales, such as a browser's `navigator.languages`: each with its shorter forms (`fr-CA` → `fr-ca`, `fr`; RFC 4647's lookup, so a single letter or digit never ends one), in order, each once, and English last when it isn't there already. |
| `nameToShow` | function | The name to show: the label:<language> a poll decides (effectiveProperty), else displayName's answer in that language, saying which. displayName itself is unchanged; a governed label is never its fallback's to claim. |
| `notThisAction` | const | "Not this": the author hides `child` in `parent` for their readers (UNBIND strength 0, number −1). |
| `numberOf` | function | BindingNumber.numberOf: BOUND (1) → strength, MASKED (2) → −1 − strength, any other state → no number. |
| `pathId` | function | A path's topic id, from its words alone: never an author, a Realm or a chain. |
| `pathIds` | function | Every prefix's topic id, from the root word down: ids[k] is the topic of the first k + 1 words. |
| `PINNED_BIT` | const | Bit 0 of a mark's number: made on purpose (New folder); clear, added by the walk on save. |
| `placeCount` | function | A place's two counts, for one of two lists, never both: exactly at the place, or with `below: true` strictly below it (statements at its proper descendants; the place itself is left out). |
| `placeId` | function | A place's id (and whether it is a topic). |
| `placeRefId` | function | A place's id: a root path's is its topic id (the word page, then topic/1 records), an address's is its home id. |
| `placesUp` | function | The places a config walk reads, deepest first: the place, then each path above it up to its first word. |
| `planBroader` | function | Plan "this topic is narrower than that one" (or, with `remove`, take yours back). |
| `planDeny` | const | Plan "not this" for each target at this topic (or home), with number n < 0 (default −1). |
| `planFolderMark` | const | Unmark (unpin), "not this" (hide) or unhide one folder in its parent. |
| `planLabel` | function | Plan a label of a topic or home in one language (or, with `remove`, take yours back). |
| `planNewFolder` | const | New folder (also "show this folder here"): register, mark with bit 0, walk the levels above. |
| `planProperty` | function | Plan a property: your value for `key` on `subject` (any node: a place by its words, registered as needed; a home; a file, revision, folder or topic that exists), or with `remove` take yours back (RELEASE). |
| `planReleaseDecidedBy` | function | Take back your pointer D(key) on `subject` (a RELEASE of the decidedByKey position): your plain value of `key`, or your silence, speaks for you again. |
| `planSame` | function | Plan "this topic is the same as that one" (or, with `remove`, take yours back). |
| `planSetting` | function | Plan a setting or a view at a place (PM 2026-12-09): publish your value for `key` at `place`, take your statement back (`release`), or block (`block`). |
| `planTag` | const | Plan "each target is in this topic (or home), with number n ≥ 0" (default 0). |
| `planTextTag` | function | Plan "this text is in this topic": register and mark the path as for planTag, then publish the text/1 record if missing in the same publication as its TAG. |
| `planUntag` | const | Plan taking your statements back (RELEASE): you say nothing about these targets there any more. |
| `positionsAt` | function | A page of the positions at (purpose, subject) under a Lens. |
| `propertiesAt` | function | A page of a subject's properties under a Lens: every key a Lens author states a value for, once, under the author who decides it (an earlier author's "no value here" hides it), with the value read back. |
| `propertyAction` | function | A property of `subject`: (PROPERTY, subject, key) → value. |
| `propertyAuthors` | function | Everyone who set one key on a subject (every author, not a Lens): UNSUPPORTED on every deployment of this release. |
| `propertyKey` | function | A property's key: keccak256(abi.encode(keccak256("efs/property-key/1"), keccak256(key))). |
| `propertyOf` | function | One property of a subject under a Lens: the first Lens author who has spoken at (subject, key) decides; a yes is the value, a "no value here" (MASKED) is ABSENT_PROVEN with `blockedBy`. |
| `registerPathActions` | function | Registering a path, in the order the chain needs (registerPath / registerChild): the word pages first, then the path records from two words on, parent first. |
| `releaseAction` | function | Back to "said nothing" for any statement of yours: a RELEASE at (purpose, subject, role). |
| `resolvePropertyKey` | function | Any key, in its lane, to its role id: MISUSE (with the refusal's code) when it has none. |
| `ROOT_PLACE` | const | The root's id: a constant, the same on every chain, never registered; the parent of every top-level place. |
| `ROOT_PLACE_WORD` | const | The root's name: `/`, the place above every one-word path. |
| `sameAction` | const | "subject is the same topic as other": (SAME, subject, other) → other. |
| `strengthOf` | function | The action a number takes: a BIND with strength n (n ≥ 0) or an UNBIND with strength −1 − n. |
| `SUBFOLDER` | const | The purpose of a folder mark: `BIND(CHILD_MARK, parent place, role = child place → child place)` (PURPOSES.childMark). |
| `SUBFOLDER_WORD` | const | The folder-mark purpose's word (Actions.sol CHILD_MARK; ruled 2026-12-10). |
| `subFolders` | function | A page of the sub-folders of `parent` under a Lens: marked rows first (part 1), then, below a place, the other registered children (part 2: hidden or unmarked). |
| `tagAction` | function | "thing is in topic, with number n ≥ 0": a TAG BIND whose target is the thing. |
| `tagAt` | function | Whether a tag applies at (place, thing) under a Lens: every Lens author's head at the TAG position, read in one call at one block, under the tag Lens law (tags-0.1 §5.1). |
| `TAGS_ARE_DATA_INSIDE` | const | Whether a tag at a place counts as data inside it (PM ruling 2026-12-10, reversible by James: it does). |
| `tagsOf` | function | Every place a thing is filed at (TAG), either sign, newest first, each with its exact yes-count; no Lens. |
| `TEXT_MAX_BYTES` | const | The most bytes a text holds: the text/1 Type's own limit on chain (TopicProfile.textRefusal refuses a longer one with code 20), so a longer text is refused before signing, never reverted. |
| `textAuthorsAt` | function | A text's authors who say yes at a place, newest first, a page at a time (the lookup reader's byName list at the text's TAG position). |
| `textBytes` | function | A text's size as the chain counts it: its UTF-8 bytes (a string is encoded; bytes are counted as given). |
| `textRecordAction` | function | The PUBLISH of a text/1 record (a label's display string). |
| `textRecordId` | function | A text/1 record (a label's display string). |
| `textsAt` | function | A page of texts tagged at a place, newest first, under a Lens. |
| `textsOf` | function | Read texts by their record ids, not filtered by any Lens: a caller can show an author's text that the reader's view would not have listed (a stranger's comment, one a Lens author said "not this" to), so a UI that reads ids from somewhere other than a Lens-filtered listing decides itself whether to show them. |
| `THEME_KEY` | const | A place's look: a theme file's revision (PM 2026-12-12). |
| `THUMBNAIL_KEY` | const | An item's thumbnail: a convenience key name for a property a poll may decide. |
| `topicBroader` | function | "Under…" and "Over…" for a topic, one hop each way, under a Lens: the topics it is narrower than, and the topics narrower than it. |
| `topicChildren` | function | A topic's child topics, newest first, each with its own word (read from its path record and word page and checked against the parent) and its counts. |
| `topicItems` | function | A page of things at a place. |
| `topicItemsMerged` | function | A topic's items with its Lens's synonyms, merged newest first: see the header. |
| `topicName` | function | Every segment's display name for a topic under a Lens: segment k is displayName of the place of the first k + 1 words (the root segment is its word's page; any other is a path, whose fallback is the typed form on its own last word's page, then the word). |
| `topicNames` | function | The names to show for many places under a Lens, in one read: each row is what topicName gives for that place's last segment (displayName's order: a label in the reader's languages, the typed form, the word), in the order asked for, at one block. |
| `topicPath` | function | A topic's words, root first, read from its path records, at any depth (the chain has no cap). |
| `topicSynonyms` | function | The topics a Lens says are the same as `topic`, at both levels (see the file's header), at one block: the places joined to it, and each of its words' word-level synonyms. |
| `topicTypesOf` | function | The deployment's Topics Type ids (topic-word/1, topic/1, text/1); MISUSE when it registers none. |
| `TYPED_EFFECT` | const | The effect code of a typed form a save keeps (args: `subject` the word's page, `word`, `record` the text). |
| `TYPED_LANG` | const | The language a typed form is stored under (BCP 47 "undetermined"). |
| `unmarkAction` | const | The author says nothing about `child` in `parent` any more (RELEASE). |
| `untagAction` | function | Back to "said nothing": a TAG RELEASE of your own statement. |
| `VIEW_KEY` | const | A place's view (efs-view/1): data, read through a Lens by loadView. |
| `wordPage` | function | Every place whose own word is `word`: its root topic /<word> first, then each registered path ending in it. |
| `wordPageId` | function | A word's page (and the root-level topic /<word>): the topic-word/1 record of its bytes. |
| `AuthorityRole` | type | The roles a config read checks on chain. |
| `BroaderInput` | interface |  |
| `BroaderResult` | type |  |
| `ConfigAuthorities` | interface | Whose settings a config read trusts, by role (James 2026-12-08): the user, the OS maintainer, EFS defaults, checked in that order whatever the object's key order. |
| `ConfigBlock` | type | A block: an author's "none here, and don't use my parent's", a mask at the setting's position (a lone negative, or an unbind of their own value), that ended the read. |
| `ConfigOpts` | interface |  |
| `ConfigResult` | type |  |
| `ConfigSource` | interface | Where a setting was found: the place and its id, the author who stated it, and what it points at. |
| `CountResult` | type |  |
| `DecidedByInput` | interface | What planReleaseDecidedBy takes back: your pointer D(key) on `subject`. |
| `DecidedByKey` | type | The key decidedByKey returns: the exact-bytes lane, its bytes and its role id. |
| `Decider` | type | Who decided a row: a Lens author (with their index and number), or the public tier (someone says yes). |
| `DecisionEffect` | interface | What a poll says it decides: in which files realm, on which subject, which key (its role id), by which rule. |
| `DecisionSubject` | type | The subject a poll says it decides. |
| `DecisionValue` | type | A poll choice's value: what the setting becomes when the choice wins (the shapes a property value takes). |
| `DisplayNameOpts` | interface |  |
| `DisplayNameResult` | type |  |
| `EffectiveOpts` | interface |  |
| `EffectivePlace` | interface | Where an answer was stated: the place's id, and how far up from the subject (0: the subject itself). |
| `EffectiveResult` | type |  |
| `FiledRow` | interface | One place a thing is filed at (tagsOf): the row of `everyone` with no Lens, rows nobody says yes to included. |
| `FileName` | interface |  |
| `FileNameInput` | interface |  |
| `FileNameRow` | interface |  |
| `FileNamesOpts` | interface |  |
| `FileNamesResult` | type |  |
| `FittedText` | interface | What fitText kept: the prefix, its UTF-8 size, and whether anything was removed. |
| `FolderAct` | type |  |
| `FolderInput` | interface |  |
| `FolderLabelReview` | interface | A new folder's name, as the review shows it. |
| `FolderMarkReview` | interface |  |
| `FolderPlanResult` | type |  |
| `FolderReview` | interface |  |
| `FolderWord` | type |  |
| `GrammarCheck` | type |  |
| `HiddenLabel` | interface | "This language is hidden": the first Lens author who has spoken at `lang` said "not this" (a MASKED head). |
| `Joined` | interface | One topic joined to the asked one: how many hops away, and which Lens author's statement joined it. |
| `Label` | interface | A label the Lens chose: its text, its language, who said it, and the text record. |
| `LabelInput` | interface |  |
| `LabelPlanOpts` | interface |  |
| `LabelResult` | type |  |
| `LensAtOpts` | interface |  |
| `LensAtResult` | type |  |
| `LensTagsOpts` | interface |  |
| `LookupCursor` | type | A lookup's continuation (a page's `next`): it reads on only the lookup that gave it. |
| `LookupPage` | type |  |
| `MergedCursor` | interface | Continues a merged listing: the frozen list set, each list's resume point, and the things already decided. |
| `MergedHow` | type | How a list joined the merge: the topic itself, a "same" the Lens states, or a word swap of the topic's path. |
| `MergedItemsOpts` | interface |  |
| `MergedList` | interface | A list of the merge: its place, how it joined, and how many hops from the topic. |
| `MergedPage` | type |  |
| `MergedRow` | interface |  |
| `MissingList` | interface | A list the chain refused: named, so the client can say "N synonyms couldn't be read". |
| `NamedKeyForm` | type |  |
| `NamedKeyRefusal` | type | Why a named key has no canonical form. |
| `NamedPlace` | type | A place `topicNames` names: a path by its words (typed; folded as every read), or as a shared path's ref. |
| `NameOpts` | interface |  |
| `NameSource` | type |  |
| `NameToShowOpts` | interface |  |
| `NameToShowResult` | type |  |
| `NameView` | interface | The view a name is judged in: whose names count (default: the client's Lens) and the reader's languages. |
| `NewFolderInput` | interface |  |
| `NewFolderPlanOpts` | interface |  |
| `NoFolderWord` | type | Why a typed name gives no word, so the person has to type one. |
| `PassedOver` | interface | An author displayName passed over in a key it read before its answer: "not this", or a value that is no text. |
| `PlaceCountRow` | interface | A place of a directory (children, word page): its counts are "about" figures, never row counts. |
| `PlacesOpts` | interface |  |
| `PollDecision` | interface | A poll's decision, as effectiveProperty reports it. |
| `PollReader` | interface | Opens and counts a poll for effectiveProperty and nameToShow. |
| `PollReading` | type | What a PollReader found for one poll revision: the poll's stated effect, its choices and their counts (read at one block of the chain it is counted on, `countBasis`), or why not and at which stage ("poll": the file is not a poll that decides anything, or could not be opened; "count": its tally could not be read). |
| `PositionRow` | interface |  |
| `PositionsAtOpts` | interface |  |
| `PositionsCoverage` | type |  |
| `PositionsCursor` | interface | Continues a listing. |
| `PositionsPage` | type |  |
| `PositionsPolicy` | type | Which author decides a position: "mask" (an earlier author's "not this" hides it) or "silence" (only a yes). |
| `PositionTargetKind` | type | What a row's target is (FILES.targetKind): a record id, a created subject, or a padded address. |
| `PositiveTagPlanOpts` | interface | Options specific to a positive TAG, including a text post. |
| `PropertiesAtOpts` | interface |  |
| `PropertiesPage` | type |  |
| `PropertyAuthorsResult` | type |  |
| `PropertyFound` | interface | A property the Lens decided: the key, who stated it, the stated word and the value it reads as. |
| `PropertyInput` | type | What planProperty states: a value for `key` on `subject`, or with `remove` takes yours back. |
| `PropertyKeyBytes` | interface | Exact key bytes: hashed as given. |
| `PropertyKeyInput` | type | A property key in one of the three lanes: a named key (a string), exact key bytes, or an exact role id. |
| `PropertyOpts` | interface |  |
| `PropertyPlanResult` | type |  |
| `PropertyResult` | type |  |
| `PropertyReview` | interface | What a property plan does, for the person to read before they sign. |
| `PropertyRoleId` | interface | An exact role id: the 32 bytes as given, never hashed again. |
| `PropertyRow` | interface | One key of the subject and its value, decided by the Lens author `author`. |
| `PropertySubject` | type | What a property is about: a topic by its words (registered as needed by a write) or a home, or any existing record or created subject: a file, a revision, a folder or a topic by id. |
| `PropertySubjectView` | type | What a property is about, as planned: a topic (its words) or a home, or a record or created subject (`thing`). |
| `PropertyValue` | type | A value to state: a short text (published as a text/1 record in the same save), or any record, file or address. |
| `PropertyValueRead` | type | A value as read: the target's kind decides it; a record is read back and checked against its id. |
| `ReadOrder` | type | Which comes first in a walk. |
| `Related` | interface | One topic a Lens says the asked one is under (broader), or that is under it (narrower). |
| `ResolvedPropertyKey` | type | A key resolved to its role id, with what the lane knows of it. |
| `SameInput` | interface |  |
| `ScanStatus` | type | Why a page stopped: the list ended (the only end), or a bound was reached (entries, gas, rows). |
| `SegmentName` | interface | One segment's name: displayName of the place of the first k + 1 words. |
| `SettingInput` | interface | What to publish at a place (planSetting): exactly one of `value`, `release` or `block`. |
| `SettingPlanResult` | type |  |
| `SettingReview` | interface | What a setting plan does, for the person to read before they sign. |
| `ShownInView` | type | Whether the view shows the label once it is saved. |
| `ShownName` | interface | The name to show, and which step gave it: EfsProperties.displayName's (text, source, language, author), with the record it was read from. |
| `Spliced` | type | What lensAt put after the reader: the place's community (with where it was set), or an address place's address. |
| `SubfolderGroup` | type |  |
| `SubfolderMine` | interface | The reader's own mark of a child, read raw (LedgerViews.headsAt, never through a Lens: folder-marks.md §7.1), so a client can offer Pin, Unpin, Hide or Show again beside what the Lens decides. |
| `SubfolderParent` | type | A parent: the root, or a place by its words or id. |
| `SubfolderRow` | interface |  |
| `SubfoldersCursor` | interface | Continues a listing. |
| `SubfoldersOpts` | interface |  |
| `SubfoldersPage` | type |  |
| `SubfoldersTally` | interface | An order-free tally of child ids: how many, and the sum of their hashes mod 2^256 (two decimal/hex strings). |
| `SynonymOpts` | interface |  |
| `SynonymsResult` | type |  |
| `TagAt` | type | What tagAt read: the Lens's answer at (place, thing), with every Lens author's stance, or why it can't be read. |
| `TagAtOpts` | interface | tagAt's options: the Lens (default: the client's default Lens, as the other tag reads) and the word fold. |
| `TagInput` | interface |  |
| `TagPlace` | type | Where a statement is made: a topic by its words (registered as needed), or a home (an address; no record). |
| `TagPlanOpts` | interface |  |
| `TagPlanResult` | type |  |
| `TagRefusal` | interface |  |
| `TagReview` | interface |  |
| `TagStatementReview` | interface |  |
| `TagTarget` | type | What a statement is about: any existing record or subject, or an address. |
| `TextAuthorsOpts` | interface |  |
| `TextGrammarRefusal` | interface | Why text/1 bytes are not a text: the chain's text grammar (TopicProfile.textRefusal, codes 20 to 23) refuses them. |
| `TextNotPublished` | type | planDecidedBy's refusal: text choices whose text/1 records the ledger does not have (and `publishTexts` was off). |
| `TextOf` | type | One id as textsOf read it, at the read's block. |
| `TextRefusal` | interface | A refusal, with the text's size and the limit. |
| `TextRefusalCode` | type | Why a text can't be posted. |
| `TextRow` | interface |  |
| `TextsOfResult` | type | What textsOf read: one answer per id at one block, or UNKNOWN when nothing was decided. |
| `TextsOpts` | interface |  |
| `TextsPage` | type |  |
| `TextTagInput` | interface |  |
| `TextTagPlanResult` | type |  |
| `TextTagReview` | interface |  |
| `ThingKind` | type | What a row's thing is, at the page's block. |
| `ThingTagRow` | interface | One place the thing is in, as the Lens decided it. |
| `ThingTagsPage` | type |  |
| `TooLongName` | interface | A name longer than the caller's `maxBytes` (the chain's E_EFS_TOO_LONG(record, length, maxBytes)). |
| `TopicCursor` | interface | Continues a listing: the chain's resume point, and the things already returned (for de-duplication). |
| `TopicId` | type | A topic's id: the record id of its word page (one word) or of its path record (two or more). |
| `TopicItemsOpts` | interface |  |
| `TopicNameResult` | type |  |
| `TopicNamesResult` | type | topicNames' answer: a row for each place, or UNKNOWN when no name could be read at all. |
| `TopicNamesRow` | type | One place's name, as topicName's last segment, or why there is none to show. |
| `TopicPage` | type |  |
| `TopicPathResult` | type |  |
| `TopicPlace` | type | A place: a topic by its words or its id, or a home (an address). |
| `TopicRow` | interface |  |
| `TopicStatementPlanResult` | type |  |
| `TopicStatementReview` | interface |  |
| `TopicTypes` | interface | The Topics Type ids of a deployment (provisional until the Unicode generator gate; see the release notes). |
| `TopicView` | type | The one view left (S2, PM 2026-12-11): "raw", every row, no Lens, no rule. |
| `TypedLabelReview` | interface | What a plan does about a typed form, for the person to read: the word, what was typed, the word's page and the text record. |
| `TypedWordRefusal` | interface | What a typed-word refusal carries in `details` (MISUSE): `index`, the word's place in the path; `rule`, the fold's refusal (`bidi-control`, `invisible`, `tag-character`, …), the chain's word rule (`code` 1–14, as checkWord), or `not-own-fold` (`code` "NOT_OWN_FOLD": a caller's own fold made a word the active fold changes); `char`, the character the rule is about when it is about one (its place among the code points of `typed` for a fold refusal, of `word` for a grammar refusal, and the code point). |
| `UnreadableText` | type | Why a listed text could not be shown. |
| `UnusableLabel` | interface | "No usable label here": the Lens's winner for `lang` (the first author whose label is a yes) states a value that is not an admitted text/1 record. |
| `ViewOpts` | interface | loadView's options: the Lens to read the view through (normally lensAt's). |
| `WordSynonyms` | interface |  |

#### `@efs/sdk/records`

| Export | Kind | Summary |
| --- | --- | --- |
| `planPublishRecords` | function | Plan publishing records of any Type: each record's Type registered, its references as many as the Type declares and each an existing record of the declared Type (or one earlier in this save), its body within the Realm's limit, and (by default) its body accepted by the Type's own rule, asked by simulating each part. |
| `readRecords` | function | Read records of any Type by id, at one block: each one PRESENT (its Type, body, typed references and the ledger's header) or ABSENT_PROVEN, in the order asked. |
| `RECORD_LIST_PAGE_MAX` | const | The most rows a page takes: the index's slice count is a uint16. |
| `recordsOfType` | function | Every record of a Type, once each, by every author: a page of the index's unique-by-type list, newest first by default, each record checked to be of the Type and first admitted at its entry. |
| `recordsReferencing` | function | Records of a Type whose typed reference in one slot is one record, by every author: "every record of Type R whose slot 0 is the Topic T". |
| `PublishRecordReview` | interface |  |
| `PublishRecordsInput` | interface |  |
| `PublishRecordsOpts` | interface |  |
| `PublishRecordsResult` | type |  |
| `PublishRecordsReview` | interface |  |
| `RecordInput` | interface | One record to publish: its Type, its typed references (the body's leading words) and the rest of its body. |
| `RecordListCoverage` | type | Whether the index vouched, at the listing's origin, that the list holds every record admitted by then. |
| `RecordListCursor` | interface | Continues a listing. |
| `RecordListOf` | type | Which list a page is from: a reference list (Type, slot, record) or a Type's unique-by-type list. |
| `RecordListOpts` | interface |  |
| `RecordListOrder` | type | Which way a listing goes: newest first (the default, as topicChildren and fileVersions) or oldest first. |
| `RecordListPage` | type |  |
| `RecordListRow` | interface | One record of the list. |
| `RecordRefusal` | interface |  |
| `RecordRefusalCode` | type |  |
| `RecordRow` | type | One record as readRecords read it: present, with its Type, bytes and references, or proven absent at the block. |
| `RecordsRead` | type |  |
| `ReferenceQuery` | interface | "Records of `type` whose typed reference in slot `slot` is `target`." |

#### `@efs/sdk/web`

| Export | Kind | Summary |
| --- | --- | --- |
| `streamFile` | function | Stream an opened file's verified bytes. |
| `streamUnverified` | function | The explicit opt-in for playing a single-digest (external) file while it downloads. |

#### `@efs/sdk/web/journal`

| Export | Kind | Summary |
| --- | --- | --- |
| `indexedDbJournal` | function | The journal for browser and worker clients. |
| `IndexedDbJournalOptions` | interface |  |
| `WebJournal` | interface |  |

#### `@efs/sdk/web/cache`

| Export | Kind | Summary |
| --- | --- | --- |
| `indexedDbByteStore` | function | A persistent cache of verified bytes in IndexedDB, for pages and workers (opt-in: `createEfs({ cache: { bytes } })`). |
| `IndexedDbByteStoreOptions` | interface |  |
| `WebByteStore` | interface |  |

#### `@efs/sdk/node`

| Export | Kind | Summary |
| --- | --- | --- |
| `fileJournal` | function | The journal for Node clients. |
| `serveMockBee` | function | Serve a fresh mock Bee (see mockBee) on 127.0.0.1 only, for tests: `port` 0, the default, picks a free one. |
| `FileJournalOptions` | interface |  |
| `ServedMockBee` | interface |  |

#### `@efs/sdk/swarm`

| Export | Kind | Summary |
| --- | --- | --- |
| `swarmStamp` | function | Ask the app's Bee about a postage batch: `GET <endpoint>/stamps/<batchId>`. |
| `uploadToSwarm` | function | Upload bytes to the app's own Bee as one file: `POST <endpoint>/bzz?name=<name>` with the bytes, their Content-Type and, only when given, `swarm-postage-batch-id`. |
| `SwarmEndpointOpts` | interface | Where and how to reach the app's Bee. |
| `SwarmFetch` | type | The fetch this module needs: FetchLike with a binary body. |
| `SwarmStampResult` | type | A postage batch as the app's Bee sees it: KNOWN or UNKNOWN. |
| `UploadToSwarmInput` | interface |  |
| `UploadToSwarmResult` | type | What an upload did: UPLOADED, REFUSED (a 4xx), UNAVAILABLE (no answer, a timeout, a 5xx or 429) or BAD_ANSWER. |

#### `@efs/sdk/integrations/biomapper`

| Export | Kind | Summary |
| --- | --- | --- |
| `BIOMAPPER_CHAINS` | const | Biomapper on each chain this SDK knows, by chain id (Humanode's published addresses). |
| `biomapperChain` | function | Biomapper's contracts on `chainId`, or undefined where this SDK lists none. |
| `biomapperLogAbi` | const | The two BiomapperLog reads (IBiomapperLogRead, |
| `checkPollContracts` | function | The codes at a poll's gate and counter on its count chain, and the label the poll would get, read at one block. |
| `checkPollFile` | function | Is `value` a poll file encodePoll would write, and if not, why and which field: for a form, before encoding. |
| `createCountReader` | function | A reader for the chain a poll is counted on (its own endpoints, never the client's). |
| `createPollReader` | function | The poll reader a poll-decided read needs (effectiveProperty's `polls`): it opens the pointer's exact revision with openPoll (the tally key recomputed from the revision's publisher) and reads its tally with pollResult, at one block of the chain the poll is counted on (through `counts` for another chain). |
| `currentGeneration` | function | The generation Biomapper counts in now: generationsHead() at one basis. |
| `effectMatches` | function | Does the poll decide this read's setting? |
| `eligibilityAbi` | const | The gate seam (IEligibility). |
| `encodePoll` | function | The bytes of a poll file to publish (compact JSON, fields in the format's order; a text-only choice has no `target` key). |
| `gatedPollAbi` | const | The GatedPoll functions this integration calls (contracts-v2 integrations/poll). |
| `generationOfScope` | function | A scope read back as a generation (a Biomapper gate's scope). |
| `isUniqueHuman` | function | Is `account` a unique human in `generation`, by Biomapper, at one basis? |
| `KNOWN_COUNTERS` | const | The counters this SDK vouches for (see KnownCounter): contracts-v2 GatedPoll at its CREATE2 address. |
| `KNOWN_GATES` | const | The gates this SDK vouches for (VERIFIED_HUMANS) or marks as tests (TEST); see gateLabel. |
| `localTestPoll` | function | Where a local rehearsal chain's TestGate and GatedPoll sit, and their code hashes. |
| `MAX_CHOICES` | const | The most choices the counter takes (uint16 choices, 1 to 256; a poll needs at least 2). |
| `MAX_POLL_BYTES` | const | The largest poll file, and the only limit on one (PM 2026-12-11). |
| `newPollRound` | function | A fresh round for a new /2 poll: 32 random bytes (Web Crypto). |
| `openPoll` | function | Open a poll file: a FileRef (its HEAD under the Lens) or a RevisionRef (that poll exactly). |
| `parsePoll` | function | A poll file's bytes, read: the poll and its subject, or why (and where) it is not a poll. |
| `planDecidedBy` | function | Plan your pointer D(key) on `subject` to the poll's exact revision (PM working ruling 2026-12-12): the poll file is read and checked first, as effectiveProperty checks it (efs-poll/2, this realm, this subject, this key, the rule most-votes/1), and the poll's text choices' text/1 records are published in the same save when missing. |
| `planRetract` | function | Plan taking back the account's vote in a counter poll. |
| `planVote` | function | Plan a vote for `choice` (an index into the poll's choices) in a counter poll. |
| `POLL_DOMAIN` | const | keccak256("efs.integrations.GatedPoll.poll/1"): the counter's own domain word. |
| `POLL_FORMAT` | const | The poll file's format word. |
| `POLL_FORMAT_2` | const | The /2 poll file's format word: a poll whose winner decides a setting (POLL_FORMAT, /1, has no effect). |
| `POLL_TEXT_TYPE` | const | Fixture declaration for the shared /2 vectors only. |
| `POLL2_COMMIT_OFFSET` | const | The byte offset of c's 64 hex digits in a /2 file: bytes 33 to 96 (the prefix is ASCII). |
| `POLL2_HEAD_LENGTH` | const | The length of a /2 file's fixed head: the prefix, c's 64 hex digits, then `",` (bytes 97 and 98), 99 bytes. |
| `POLL2_PREFIX` | const | Every /2 file's bytes begin with this ASCII (33 bytes), then the 64 lower-case hex digits of c, then `",`. |
| `pollCommit` | function | c, the commitment a /2 file carries in its head, hashed EIP-712 style (every word of the outer hash fixed, 14 words, 448 bytes): keccak256(abi.encode(keccak256("efs/poll/2"), realm, purpose, subject, key, uint8 valueKind, uint8 scope, ruleId, round, valuesHash, uint256 countChainId, address counter, address gate, countScope)), where valuesHash = keccak256(abi.encodePacked(bytes32[] values)), the words concatenated. |
| `pollIdOf` | function | The poll's id in the counter: keccak256(abi.encode(POLL_DOMAIN, author, gate, scope, uint16 choices, subject)). |
| `pollResult` | function | The poll's counts, its winner, and (with `voter`) their vote and eligibility, at one basis. |
| `pollScopeFor` | function | The scope a new poll behind `gate` takes, decided from the gate's code at one block. |
| `pollWords` | function | A /2 poll's words (see PollWords). |
| `scopeOfGeneration` | function | A Biomapper generation as a poll's scope: the 32-byte big-endian number. |
| `sendVote` | function | Send a planned vote through the app's wallet, then wait up to `waitMs` (default 120 s) for its receipt through the endpoints of the plan's chain: the client's own, or `count`'s for a poll counted on another chain (MISUSE without one). |
| `valueWords` | function | A value's target word, as the PROPERTY position holds it once the value is bound: a text's text/1 record id under `types.text`, a revision's, file's or record's id, an address left-padded to 32 bytes. |
| `BiomapperChain` | interface | Biomapper's contracts on one chain. |
| `BiomapperOpts` | interface |  |
| `ContractCode` | type | The code at one address, at the read's block. |
| `CountChain` | interface | The chain a poll is counted on, named where this SDK lists it (BIOMAPPER_CHAINS), so a page can say "Counted on Humanode" as a plain fact. |
| `CountReader` | interface | A reader for the chain a poll is counted on. |
| `CountReaderConfig` | interface |  |
| `DecidedByPlanInput` | interface |  |
| `DecidedByPlanOpts` | interface |  |
| `DecidedByPlanResult` | type |  |
| `Eligibility` | type | May this account vote in the poll, at the read's block, by its gate. |
| `GateKind` | type | How a gate asks its question. - `biomapper-log`: the gate is a BiomapperLog itself. |
| `GateLabel` | type | What a poll's gate is, as far as this SDK can vouch (see the rules above). |
| `GenerationResult` | type |  |
| `KnownCounter` | interface | A counter this SDK vouches for. |
| `KnownGate` | interface | One gate this SDK knows. |
| `LocalTestPoll` | interface | The test gate and counter a local rehearsal chain uses, and the code hashes they must have. |
| `OpenedPoll` | interface | A poll as one read saw it. |
| `OpenPollOpts` | interface |  |
| `ParsedPoll` | type |  |
| `PollChoice` | interface |  |
| `PollChoice2` | interface | A /2 choice: its label, and the value it stands for (required). |
| `PollContractsOpts` | interface |  |
| `PollContractsResult` | type |  |
| `PollCount` | type |  |
| `PollEffect` | type | What a /2 poll decides: the property `key` (its role id) on `subject` in `realm`. |
| `PollFile` | interface |  |
| `PollFile2` | interface | An efs-poll/2 file: a poll whose winner decides a setting. |
| `PollFileCheck` | type | A value checked as a poll file (checkPollFile): the poll, or why not and where. |
| `PollGateKind` | type | What a gate is, for its scope: a Biomapper gate, the test gate, or anything else. |
| `PollKeyFields` | interface | The fields of a poll's on-chain key. |
| `PollOpenResult` | type |  |
| `PollReaderConfig` | interface |  |
| `PollRefusal` | interface | Why a value is not a poll. |
| `PollResult` | type |  |
| `PollResultOpts` | interface |  |
| `PollScopeOpts` | interface |  |
| `PollScopeResult` | type |  |
| `PollValue` | type | What a /2 choice stands for: the value the setting takes when it wins. |
| `PollValueKind` | type | How the ledger stores a /2 poll's values (one kind for all of them): the target kind a bind records. |
| `PollWords` | interface | The words a /2 poll commits to (c), in pollCommit's order: what a contract applying the poll's result is given and checks against c. |
| `UniqueHumanResult` | type |  |
| `VoteOpts` | interface |  |
| `VotePlan` | interface | A signed-ready plain call. |
| `VotePlanResult` | type |  |
| `VoteReview` | interface |  |
| `VoteSendResult` | type |  |

#### `@efs/sdk/integrations/biomapper/testing`

| Export | Kind | Summary |
| --- | --- | --- |
| `localTestPollCode` | function | TestGate's and GatedPoll's runtime code, from the vendored poll artifact. |
| `planTestAllow` | function | Plan TestGate.allow(scope, account) at `gate`, sent by `from` (default: `account` itself). |
| `sendTestAllow` | function | Send a planned allow through the app's wallet, then wait up to `waitMs` (default 120 s) for its receipt on the plan's chain: the client's own, or `count`'s. |
| `testGateAbi` | const | The TestGate functions this entry calls (contracts-v2 integrations/poll). |
| `LocalTestPollCode` | interface | The runtime code a local rehearsal chain installs at localTestPoll()'s addresses. |
| `TestAllowOpts` | interface |  |
| `TestAllowPlan` | interface | A signed-ready call of TestGate.allow. |
| `TestAllowPlanResult` | type |  |
| `TestAllowReview` | interface |  |
| `TestAllowSendResult` | type |  |

#### `@efs/sdk/testing`

| Export | Kind | Summary |
| --- | --- | --- |
| `createRecorder` | function | Record the RPC half (a fetch) and, optionally, the wallet half of a flow, numbering every answer and every mark in one sequence. |
| `createReplay` | function | Replay transcripts with the head gated by their writes and marks (see the header). |
| `createRpcReplay` | function | Replay recorded RPC transcripts as a fetch and an EIP-1193 provider, for chain-free tests: each request gets its recorded answer in order, and unmatched calls are misses (createReplay adds epochs, for heads that move). |
| `mockBee` | function | A fresh in-memory Bee for tests, with switches for the failure cases (`mode`, `delayMs`). |
| `planFolderEntry` | function | Test tooling: the writer's own entry `name` in `folder`, pointing at an existing folder `target` (the name record when missing, then the FOLDER bind). |
| `planHeadNo` | function | Test-only (exported from ` |
| `planHeadRelease` | function | Test-only (exported from ` |
| `planLoneHide` | function | Test-only (exported from ` |
| `planOtherEntry` | function | Test-only (exported from ` |
| `recordingFetch` | function | Wrap a fetch so every JSON-RPC POST is recorded as an RpcCall (request and response bodies, verbatim). |
| `recordingProvider` | function | Wrap an EIP-1193 provider so every request is recorded as a WalletCall, in the order the requests were made, with the result or error filled in when it settles. |
| `replayFetch` | function | A fetch that answers JSON-RPC POSTs from transcripts (any URL) and 404s everything else. |
| `replayProvider` | function | A fake wallet answering from the transcripts' wallet halves: each request is matched on `[method, params]`, answers are served in recorded order and the last repeats (`strict`: never repeats), and a recorded error is thrown (with its `code`). |
| `FolderEntryInput` | interface |  |
| `FolderEntryReview` | interface |  |
| `HeadStatementInput` | interface |  |
| `HeadStatementReview` | interface |  |
| `LoneHideInput` | interface |  |
| `LoneHideReview` | interface |  |
| `MockBee` | interface |  |
| `MockBeeMode` | type | The mock Bee's behaviour, switched at any time. |
| `MockBeeRequest` | interface |  |
| `MockBeeResponse` | interface | A response, with CORS headers a page can read (any origin; `swarm-feed-index` exposed). |
| `MockBeeUpload` | interface |  |
| `OtherEntryInput` | interface |  |
| `OtherEntryReview` | interface |  |
| `RecordedMark` | interface | A harness's mark: where the chain's head moved without a page write (an actor's write, a mine). |
| `Replay` | interface |  |
| `RpcCall` | interface |  |
| `RpcReplay` | interface |  |
| `RpcTranscript` | interface |  |
| `WalletCall` | interface | One EIP-1193 request to the wallet and what the wallet answered (a result, or an error it threw). |

<!-- export-index:end -->

## Appendix: the original files-reader sketch (never built as written)

Moved here from §5 on 2026-12-04: it was the section's opening, and readers took it for the shipped API. Much of it
was never built: a `files` member on the client, `history` (it ships as `revisionHistory`, with another shape),
`placements`, `pathsOf`, `changedSince`, `listAll` (it ships as `listFolderAll`, with another shape) and
`ResultStore`, among others. Shapes that did ship differ too: `listFolder` returns `rows` with a `kind`, not
`entries` with a `status`, and pages continue from a `cursor`, not a `resume` token. Check every shape against the
export index above before building on it.

```ts
export interface FilesReader {
  resolve(path: string | readonly NameInput[], o?: ReadOpts): Promise<ResolveResult>;  // segments are already decoded
  list(dir: FolderRef, o?: ListOpts): Promise<DirectoryPage>;
  listAll(dir: FolderRef, o: ListAllOpts): Promise<DirectoryListing>;    // bounded by o.maxPages
  lookup(dir: FolderRef, name: NameInput, o?: ReadOpts): Promise<EntryResult>;
  open(target: FileRef | RevisionRef | DirectoryEntry, o?: ReadOpts): Promise<OpenResult>;
  read(opened: OpenedFile, range: { offset: bigint; length: bigint }, o?: CallOpts): Promise<ByteRangeResult>;
  /** Verified chunks only. Pull-based (respects backpressure); cancel() or the AbortSignal stops gateway fetches. */
  stream(opened: OpenedFile, o?: StreamOpts): ReadableStream<Uint8Array>;
  bytes(opened: OpenedFile, o?: BytesOpts): Promise<BytesResult>;          // one-shot, size-capped
  history(file: FileRef, o?: HistoryOpts): Promise<HistoryPage>;
  placements(object: FileRef | FolderRef, o?: ReadOpts): Promise<PlacementsResult>; // parents one level up
  pathsOf(object: FileRef | FolderRef, o?: ReadOpts & { limit?: number }): Promise<PathsResult>; // up to N root chains
  changedSince(dirs: readonly FolderRef[], basis: Basis, o?: ReadOpts): Promise<ChangeResult>; // one multicall
  locations(revision: RevisionRef, o?: ReadOpts): Promise<LocationsResult>; // every carrier for the sha256
}

**Streaming (shipped in 0.1).** The portable core compiles without DOM types, so streaming ships in two layers:
`fileChunks(efs, opened, o)` in `@efs/sdk/files` is an async iterator of verified chunks that works in every runtime,
and `streamFile(efs, opened, o)` in `@efs/sdk/web` wraps it as a pull-based `ReadableStream<Uint8Array>` (one window
per pull). `StreamOpts`: `offset`, `length`, `windowBytes` (rounded up to whole 8,160-byte chunks; default 16
chunks), `maxBytes` (the buffering cap for external files) and `signal`.
- Ledger layouts stream window by window, and each chunk record is verified before its bytes are emitted. A
  whole-file stream also checks the author's sha256 claim at the end, so it can never disagree with `readBytes`.
- External files have a single digest for the whole body, so they are fetched and verified first, then emitted.
  Bytes that fail are never emitted.
- A stream that cannot continue throws or errors with `EfsFault("STREAM_FAILED")`, with details
  `{ grade, reason, emitted }`. Resume with `offset + emitted`. Cancel (`return()`, `cancel()` or the signal) aborts
  the requests in flight.
- **Opt-in unverified playback**: `streamUnverified(efs, opened, o)` in `@efs/sdk/web` returns `{ stream, result }`,
  and `unverifiedChunks` in `@efs/sdk/files` is the iterator form. External bytes are emitted as they arrive, before
  they can be verified, and `result` (which never rejects) settles to VERIFIED or MISMATCH once the whole body has
  been read. A MISMATCH also errors the stream. Fail-over to the next location happens only before the first byte.
  Whole files only. An https or content-addressed answer is streamed as it arrives, whatever the file's size, with
  three exceptions, each read whole and verified before any byte is emitted, within `gateways.maxBytes`:
  - an id that can serve other bytes later (bzz://);
  - a web3:// location;
  - an answer whose declared length differs from the file's (a compressed answer, say).

  Over the cap, the first two are skipped (an over-cap web3 location is TOO_LARGE before any request, so it never
  redirects). An answer whose length differs is tried last, after every other location, and then streamed.
  `gateways.timeoutMs` bounds the time to the headers and the idle time between chunks. Ledger layouts are verified
  per chunk and settle VERIFIED. Verified seeking into IPFS content will come from per-block CID verification, never
  from unverified ranges.

/** A name as text (encoded to UTF-8 as given; the SDK never re-normalizes it) or as exact bytes. */
export type NameInput = string | Uint8Array;

export interface ListOpts extends ReadOpts {
  limit?: number;                         // ≤ 64 rows per page
  resume?: ResumeToken;
  // Filtering by kind (the MVP's "filter by schema") is built as `kinds`, one vocabulary for every view
  // (VIEW_KINDS / ViewKind: file, folder, other, subject, revision, topic, address, invalid): see "Kinds, one
  // vocabulary in every view" in section 7 and listFolder's `kinds` (ListFolderOpts).
  kinds?: readonly ViewKind[];
  include?: { header?: boolean };         // size, media type, admission (default true)
}

export interface ResolveResult {
  kind: "efs.resolve";
  status: "PRESENT" | "ABSENT_PROVEN" | "MASKED" | "CONFLICT" | "UNKNOWN" | "INVALID" | "NOT_A_FOLDER";
  /** One link per segment, root first. Drives the breadcrumb. Stops at the first non-PRESENT segment. */
  chain: readonly { name: string; entry: DirectoryEntry }[];
  target?: FolderRef | FileRef;
  failedAt?: number;                      // segment index
  reason?: Reason;
  basis: Basis; lens: Lens; evidence: Evidence;
}

/** Common to every entry. `name` is the decoded text; `nameBytes` are the exact on-chain bytes, which rename,
 *  lookup and remove reuse. Render `name` in a translate="no" element. */
interface EntryBase { name: string; nameBytes: Hex; position: Hex }

/** One winning author. */
interface Winner {
  author: PrincipalId; lensIndex: number;
  binding: { revision: bigint; admission: bigint; block?: bigint };
}

export type DirectoryEntry =
  | (EntryBase & Winner & { status: "PRESENT"; kind: "folder"; target: FolderRef;
                            children?: { count: bigint } | { count: "UNKNOWN" } })
  | (EntryBase & Winner & { status: "PRESENT"; kind: "file"; target: FileRef;
                            head?: FileHead })                        // absent when include.header is false
  /** The winner masked this position (a "whiteout"): it hides every lower author's entry. `target` is what the
   *  winner had bound, if known. */
  | (EntryBase & Winner & { status: "MASKED"; kind: "masked"; target?: FolderRef | FileRef })
  /** No single winner: several Lens principals at equal priority disagree (resolveNoTiebreak). */
  | (EntryBase & { status: "CONFLICT"; candidates: readonly Candidate[] })
  /** The position could not be resolved at this basis (e.g. a reader returned UNKNOWN). Never "absent". */
  | (EntryBase & { status: "UNKNOWN"; reason: Reason })
  /** An on-chain row that fails Files rules (returned, never dropped). */
  | (EntryBase & { status: "INVALID"; reason: Reason; raw?: Hex });

export interface FileHead {
  revision: RevisionRef; size: bigint; admission: bigint;
  /** Syntax-validated `type/subtype` (≤ 127 bytes) or null. Untrusted: never use it for rendering decisions.
   *  Until contracts ship properties (C4/C5), it is derived from the name's extension (`source: "extension"`). */
  mediaType: string | null; mediaTypeSource: "extension" | "property" | null;
}
export interface Candidate { author: PrincipalId; lensIndex: number; target?: FolderRef | FileRef; revision: bigint }

export interface DirectoryPage {
  kind: "efs.directoryPage";
  status: "PRESENT" | "UNKNOWN" | "BASIS_STALE" | "UNSUPPORTED" | "LIMIT_EXCEEDED" | "INVALID";
  dir: FolderRef;
  /** Order: within each Lens principal, the order positions were first bound (binding ordinal), principals in
   *  Lens order, deduplicated by position. Stable across pages of one scan. Across bases it is stable for
   *  unchanged positions; new ones append. Sorting by name, date or size is client-side over loaded entries. */
  entries: readonly DirectoryEntry[];
  /** COMPLETE only for a scan this SDK ran from the origin to the end at ONE basis. A page reached from a
   *  resume token is at most PARTIAL. An empty page with PARTIAL coverage means "nothing on this page", not "empty". */
  coverage: Coverage;
  resume?: ResumeToken;
  reason?: Reason;
  basis: Basis; lens: Lens; evidence: Evidence;
}
export type Coverage =
  | { state: "COMPLETE" }
  | { state: "PARTIAL"; why: "MORE_PAGES" | "RESUMED" | "LIMIT" | "GAS" | "FILTERED" }
  | { state: "UNKNOWN"; reason: Reason };

/** Resumes a query. Plain, serializable data. It carries NO evidence about the rows before it. */
export interface ResumeToken { v: 1; query: Hex; basis: Hex; position: Hex; scanned: number }

export interface EntryResult {
  kind: "efs.entry";
  status: "PRESENT" | "ABSENT_PROVEN" | "MASKED" | "CONFLICT" | "UNKNOWN" | "INVALID";
  entry?: DirectoryEntry;      // present for every status except ABSENT_PROVEN
  reason?: Reason; basis: Basis; lens: Lens; evidence: Evidence;
}

export interface OpenedFile {
  file: FileRef; revision: RevisionRef; author: PrincipalId;
  size: bigint; sha256: Hex;
  /** 0.1 (contracts C4): the media type the revision's descriptor declares, lowercase type/subtype as the chain
   *  admits it. A hint about the bytes, never their identity. Absent when none is declared, and always for inline
   *  revisions (no descriptor carries one): fall back to the name's extension. */
  mediaType?: string;
  layout: "inline" | "span" | "external";
  locations: readonly Location[];          // the carriers to try, in policy order
  span?: { root: RecordId; chunkSize: number };
}
export type OpenResult =
  | { kind: "efs.open"; status: "PRESENT"; file: OpenedFile; basis: Basis; lens: Lens; evidence: Evidence }
  | { kind: "efs.open"; status: "ABSENT_PROVEN" | "MASKED" | "CONFLICT" | "UNKNOWN" | "INVALID";
      reason?: Reason; basis: Basis; lens: Lens; evidence: Evidence };
// The HEAD law: the revision a file's HEAD names must carry that file in its own file word. A HEAD bound to another
// file's revision (the ledger admits one until the tag release refuses it) is INVALID, never that file's bytes; the
// same for a revision link whose `file` the revision does not name. planEditFile always reads its base at the basis
// and answers UNKNOWN (with the INVALID reason) for such a base, whether or not a media type is named.

export interface Location {
  scheme: "inline" | "ledger" | "ipfs" | "ar" | "bzz" | "https" | "web3" | (string & Record<never, never>);
  uri?: string; descriptor?: RecordId;
  other?: { publisher: PrincipalId };   // the bytes came from another location of them (the digest list)
}

export type ByteGrade =
  | "VERIFIED"            // checked against sha256 (whole file) or per span chunk
  | "UNVERIFIED_RANGE"    // bytes returned but cannot be verified yet (whole-file digest, partial read); never show as content
  | "MISMATCH"            // returned bytes failed the check; they are NOT handed back
  | "UNAVAILABLE"         // every location failed
  | "UNSUPPORTED_LOCATOR"
  | "POLICY_BLOCKED"
  | "UNKNOWN";

export interface ByteRangeResult {
  kind: "efs.bytes.range";
  grade: ByteGrade;
  offset: bigint; length: bigint;
  bytes?: Uint8Array;                     // present only for VERIFIED, or for UNVERIFIED_RANGE when opted in
  location?: Location;                    // where the bytes came from
  attempts: readonly LocationAttempt[];
  evidence: Evidence;
}
export interface BytesResult extends Omit<ByteRangeResult, "kind"> { kind: "efs.bytes" }

export interface HistoryPage {
  kind: "efs.history";
  status: "PRESENT" | "UNKNOWN" | "ABSENT_PROVEN";
  revisions: readonly { revision: RevisionRef; author: PrincipalId; admission: bigint; block?: bigint;
                        size: bigint; mediaType: string | null; parent?: RecordId }[];
  coverage: Coverage; resume?: ResumeToken; basis: Basis; lens: Lens; evidence: Evidence;
}

export interface ChangeResult {
  kind: "efs.changed";
  dirs: readonly { dir: FolderRef; status: "UNCHANGED" | "CHANGED" | "UNKNOWN"; reason?: Reason }[];
  since: Basis; now: Basis; evidence: Evidence;
}
```
