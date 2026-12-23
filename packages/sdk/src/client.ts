// SPDX-License-Identifier: MIT
// createEfs: an immutable client for one deployment. No network or storage I/O happens at creation; the first
// read pins the deployment (pin.ts) and later reads reuse that result.

import type { ScheduleCache } from "./actions/schedule.js";
import { type ByteStore, memoryByteStore } from "./cache/stores.js";
import type { NamedHead } from "./chain/basis.js";
import { type CaughtUp, ReadFloor, type ReadFloors } from "./chain/floor.js";
import { type Basis, type BasisPolicy, createPool, type Pool } from "./chain/pool.js";
import { type FetchLike, type RequestEvent, type RpcEndpoint, toPort } from "./chain/rpc.js";
import { CARRIERS } from "./content/carriers.js";
import { normalizeGateway } from "./content/locator.js";
import { chainScopedRecordCache, ownRecordCache, type RecordCache } from "./content/records.js";
import { type CallOpts, EfsFault, type Reason, reason, untilAborted } from "./core/errors.js";
import { type Address, type Hex, isAddress, isWord, lower, type PrincipalId } from "./core/hex.js";
import {
  type DeploymentInfo,
  type ProtocolLimits,
  parseDeploymentManifest,
} from "./deployment/manifest.js";
import { PinMemory, type PinResult, pinDeployment } from "./deployment/pin.js";
import { type AddressesResult, addressesOf } from "./files/addresses.js";
import type { PlaceRef } from "./names/links.js";
import { keyPrincipal, type PrincipalDisplay, principalDisplay } from "./protocol/keys.js";

export interface GatewayConfig {
  /**
   * Ordered IPFS gateway origins, tried in order (the first whose bytes match the descriptor's length and sha256
   * wins). None by default: the SDK names no third party, so ipfs:// reads are POLICY_BLOCKED (rule "no-gateway")
   * until the app names its gateways.
   *
   * Every gateway list is checked at createEfs (MISUSE, naming the list and index, never the entry): each entry is an
   * http(s) origin, optionally with a path prefix, and no credentials, query or fragment. Plain http needs
   * `allowInsecureHttp` unless the host is private or loopback (a node on the app's own machine or network). A named
   * gateway is the app's own choice, so it needs neither `allowInsecureHttp` for a local node nor `allowPrivateHosts`:
   * those govern the locations strangers publish.
   */
  ipfs?: readonly string[];
  /** Ordered Arweave gateway origins, as `ipfs` (none by default). */
  arweave?: readonly string[];
  /**
   * Ordered Swarm Bee origins, as `ipfs` (none by default): a bzz:// root is read as `GET <origin>/bzz/<ref>/<path>`,
   * with no redirects followed. A local Bee (`http://localhost:1633`) needs no other option.
   */
  swarm?: readonly string[];
  /**
   * Location schemes that may be fetched (default ipfs, ar, bzz, data, web3; a publisher's https is off, since its
   * server sees the reader). Others return POLICY_BLOCKED.
   */
  allowSchemes?: readonly string[];
  /** Allow plain http:// locations (default false). */
  allowInsecureHttp?: boolean;
  /** Allow locations naming private, loopback, link-local or metadata hosts (default false). */
  allowPrivateHosts?: boolean;
  /** Largest file or range fetched (default 50 MiB). */
  maxBytes?: bigint;
  /** Per-attempt timeout in milliseconds (default 10 000). */
  timeoutMs?: number;
}

export interface EfsConfig {
  /** Ordered. A logical read runs on one endpoint at one basis; on failure it restarts on the next one. */
  rpcs: readonly RpcEndpoint[];
  /** The efs-deployment/1 document (fetched by the app; the SDK does no I/O at creation). */
  deployment: unknown;
  gateways?: GatewayConfig;
  onRequest?: (event: RequestEvent) => void;
  fetch?: FetchLike;
  /** Per-RPC-attempt timeout in milliseconds (default 10 000). eth_estimateGas waits at least 30 s whatever this is. */
  timeoutMs?: number;
  /**
   * The byte cache (verified record bodies and external content). The default is in memory only, so nothing is
   * written to storage unless the app passes a persistent store (for example `indexedDbByteStore()` from
   * `@efs/sdk/web/cache`). Entries are re-verified on every read. Records in a store the app supplies are keyed by
   * the chain they were read on (the hash of the block at the deployment's genesis.blockNumber, read once per client),
   * so a reset dev chain never reads the old chain's records. Verified pins are kept privately in memory and are never
   * read from a store.
   */
  cache?: { bytes?: ByteStore };
  /**
   * The read floor (a read is never served from a block older than one this client has already read).
   * `behindWaitMs`: how long a read polls when every endpoint is behind, before it is UNKNOWN BEHIND. Default 4000.
   */
  reads?: { behindWaitMs?: number };
}

/** What this client can use on its deployment, decided from the document at creation (no read). */
export interface Capabilities {
  /** The tag reads and writes: true when the document names the three topic readers (pinned with the rest). */
  tags: boolean;
  /** Properties on files and folders: false until the SDK has a property planner and read (parity gap #11). */
  properties: boolean;
  /** Lists: false; the contracts have no list purpose yet (parity gap #21). */
  lists: boolean;
  /** Address homes (openHome, a home's listing and writes): part of every files deployment, so true. */
  homes: boolean;
  /** web3:// links through the deployment's own gateway: false until the SDK verifies and formats them (gap #16). */
  web3Gateway: boolean;
}

/**
 * The everyone token (James 2026-12-03; PM 2026-12-11): one more Lens entry, after every author, meaning "then anyone".
 * The first data found wins, so the Lens's authors still come first. At most once, and only last (resolveLens refuses
 * it anywhere else). An empty list never means everyone: only the token does. Where everyone doesn't apply (settings,
 * names and labels, properties, hides, joins, anything with an effect) the token is skipped and the read takes the
 * Lens's listed authors; a Lens that is the token alone answers there as if no listed author said anything, with no
 * request (reason NO_LISTED_AUTHORS), and a planner refuses it. A row or result by an author who is not one of the
 * Lens's listed authors carries `fromEveryone: true`, token or no token.
 *
 * On chain: TopicEveryoneReader.everyone takes an empty lens (its all-authors lists); LensReader, FilesPageReader and
 * TopicMineReader refuse one. The SDK splits the token off (splitLens) and sends only the authors to the Lens readers.
 */
export const EVERYONE = "everyone" as const;
/** The type of the everyone token (EVERYONE). */
export type Everyone = typeof EVERYONE;
/** One Lens entry: an author (a principal id), or the everyone token, which is only ever last. */
export type LensEntry = PrincipalId | Everyone;

export interface Lens {
  /** The authors in order, then optionally EVERYONE, last. The Lens size (maxLensPrincipals) counts authors only. */
  principals: readonly LensEntry[];
}

/** @internal A Lens split for the chain: its authors (lower-cased, each once, in order) and whether everyone is last. */
export interface LensSplit {
  authors: PrincipalId[];
  everyone: boolean;
}

/**
 * @internal The one place the everyone token leaves a Lens: the authors go to the Lens readers (which refuse a blank
 * list), the token to the all-authors readers (TopicEveryoneReader, an empty lens there). A Lens is checked by
 * resolveLens first, so the token can only be last.
 */
export function splitLens(lens: Lens): LensSplit {
  const seen = new Set<string>();
  const authors: PrincipalId[] = [];
  let everyone = false;
  for (const p of lens.principals) {
    if (p === EVERYONE) {
      everyone = true;
      continue;
    }
    const q = p.toLowerCase() as PrincipalId;
    if (seen.has(q)) continue;
    seen.add(q);
    authors.push(q);
  }
  return { authors, everyone };
}

/**
 * @internal A Lens as a read key or cursor hash takes it: the authors, then the token when it is there. Every key built
 * from a Lens uses this, so [A] and [A, everyone] never share a cache entry or a cursor.
 */
export const lensKey = (s: LensSplit): readonly string[] =>
  s.everyone ? [...s.authors, EVERYONE] : s.authors;

/**
 * @internal A Lens bound for a Lens reader's address slot (LensReader, headsAt): its authors. The token reaching here is
 * the SDK's own bug (each read answers it first, refusing it or splitting it off), so it is INVARIANT, never dropped.
 */
export function chainAuthors(lens: Lens, what: string): PrincipalId[] {
  const s = splitLens(lens);
  if (s.everyone)
    throw new EfsFault(
      "INVARIANT",
      `${what}: the everyone token reached a Lens reader's author list`,
    );
  return s.authors;
}

/**
 * @internal The refusal of a Lens with no one in it (an empty list, or a Lens object with no entries), where a read
 * needs someone. An empty list is no one, never everyone (PM ruling 2, 2026-12-11): the message says how to ask for
 * everyone instead.
 */
export const NO_AUTHORS =
  "a Lens names at least one principal (an empty list is no one, never everyone: pass [EVERYONE] to read everyone)";

/**
 * @internal The reason a read that skips the token gives for a Lens that is the token alone (PM ruling 1,
 * 2026-12-11): it answers as if no listed author said anything, with no request, and says why, so a client can tell a
 * person to add someone to their view.
 */
export const noListedAuthors = (what: string): Reason =>
  reason(
    "NO_LISTED_AUTHORS",
    "never",
    `${what}: the Lens lists no author, and nothing is read from everyone here: add someone to the view`,
  );

/**
 * @internal A planner's Lens authors (PM ruling 1): the token is skipped, as everywhere everyone doesn't apply. A Lens
 * that is the token alone is MISUSE: a write stands on what its Lens's listed authors said (the version it edits, the
 * entry it moves), and there are none; planning against the writer alone would plan against data the person's view
 * doesn't show first.
 */
export function plannerAuthors(lens: Lens, what: string): PrincipalId[] {
  const s = splitLens(lens);
  if (s.everyone && s.authors.length === 0)
    throw new EfsFault(
      "MISUSE",
      `${what}: the Lens lists no author, and nothing is read from everyone here (a write stands on its Lens's listed authors): add the writer or someone else to the view`,
    );
  return s.authors;
}

/**
 * Paging for the everyone reads (PM 2026-12-11): every all-authors list is append-only and can't be read whole within a
 * fixed bound, so a read takes the caller's `budget` (how much to read this call) and a `cursor` from the last page,
 * and answers UNKNOWN with `next` (EveryoneUnfinished) when it stopped before the end. No fixed cap: a budget is any
 * whole number of at least 1. Leave `budget` out for the read's own default, for a caller that can't choose (a link).
 * The reads adopt this shape in their own slices.
 */
export interface EveryonePageOpts<C = unknown> {
  budget?: number;
  cursor?: C;
}
/** A read that stopped before the end of an all-authors list: UNKNOWN for now, read on from `next`. */
export interface EveryoneUnfinished<C = unknown> extends Reason {
  code: "UNFINISHED";
  retry: "transient";
  next: C;
}

/** @internal A page budget, checked: the caller's whole number of at least 1, or the read's default when left out. */
export function pageBudget(budget: number | undefined, def: number, what: string): number {
  if (budget === undefined) return def;
  if (typeof budget !== "number" || !Number.isSafeInteger(budget) || budget < 1)
    throw new EfsFault("MISUSE", `${what}: budget is a whole number of at least 1`);
  return budget;
}

/** One principal a view added to a Lens: who the view's author is (`addedBy`, in the explicit Lens) and where it is. */
export interface ViewSource {
  principal: PrincipalId;
  addedBy: PrincipalId;
  place: PlaceRef;
}
/**
 * A Lens with a view's sources applied (applyViewSources; James 2026-12-08, PM D2): the explicit Lens, then the
 * sources after every explicit author, each marked with who added it and where. A read takes it as it takes any Lens,
 * but only at the view's place and below it: elsewhere it is MISUSE where the read can tell (a path, a home), and the
 * caller's duty where it can't (a created folder, an object or revision id). It is refused by loadView, loadConfig and
 * lensAt (a source's own view is never read, and sources never reach settings), and by applyViewSources itself (a
 * source never adds sources). Plain view uses `explicit`. No SDK call stores it.
 */
export interface ViewLens extends Lens {
  kind: "efs.viewLens";
  /** The Lens the sources were applied to, as it was (its token, if any, last): Plain view. */
  explicit: readonly LensEntry[];
  /** The sources added, in the view's order, each once and none already in the explicit Lens. */
  added: readonly ViewSource[];
  /** Sources the Lens had no room for (the deployment's maxLensPrincipals), in the view's order: none dropped unsaid. */
  notAdded?: readonly PrincipalId[];
  /**
   * The view was refused, and none of its sources was added (the Lens is the explicit Lens): reason VIEW_NAMES_EVERYONE
   * when a source is the everyone token (a view names authors; everyone is the reader's own choice, last). A stored
   * view is data a stranger may have written, so its refusal is an answer a client shows, never a thrown MISUSE.
   */
  refused?: Reason;
  /** The view's place: where the view was set, the top of the subtree the ViewLens reads. */
  place: PlaceRef;
}

/** @internal Whether a value is a ViewLens (its kind says so). */
export const isViewLens = (x: unknown): x is ViewLens =>
  x !== null && typeof x === "object" && (x as { kind?: unknown }).kind === "efs.viewLens";

/** @internal MISUSE when a ViewLens is passed where only an explicit Lens (or no Lens) belongs. */
export function refuseViewLens(x: unknown, what: string): void {
  if (isViewLens(x))
    throw new EfsFault(
      "MISUSE",
      `${what}: a ViewLens carries a view's sources, which never reach settings, views or another Lens (pass its explicit Lens)`,
    );
}

/**
 * @internal MISUSE when a ViewLens is read outside its view's place: `at` is where the read is, as a path's folded words
 * or a home's address. Undefined `at` (a created folder, an object or revision id) is not checked: the caller's duty.
 */
export function checkViewLensAt(
  lens: unknown,
  at: { words: readonly string[] } | { address: string } | undefined,
  what: string,
): void {
  if (!isViewLens(lens) || at === undefined) return;
  const place = lens.place;
  // An address place is the whole home only because an address place has no words (checkPlace refuses them today).
  // If that ever changes, this fails loudly instead of reading a whole home under a ViewLens made for a path in it.
  const words = (place as { words?: unknown }).words;
  if (place.kind === "address" && Array.isArray(words) && words.length > 0)
    throw new EfsFault(
      "MISUSE",
      `${what}: a ViewLens with an address place with words: the SDK reads an address place as the whole home, so it can't check this one`,
    );
  const inside =
    place.kind === "address"
      ? "address" in at && lower(at.address as Hex) === lower(place.address)
      : "words" in at &&
        at.words.length >= place.words.length &&
        place.words.every((w, i) => at.words[i] === w);
  if (!inside)
    throw new EfsFault(
      "MISUSE",
      `${what}: a ViewLens reads only at its view's place and below; this read is outside the view's place`,
    );
}

/**
 * @internal MISUSE when a Lens of `n` authors is past the deployment's Lens size (`limits.maxLensPrincipals`: the
 * document's, else LensReader's MAX_PRINCIPALS, 64), naming that size. The readers answer LIMIT_EXCEEDED past it, so the
 * read is refused before it is sent. `n` counts authors only: the everyone token is not one (splitLens).
 */
export function checkLensSize(efs: Efs, n: number, what?: string): void {
  const max = efs.deployment.limits.maxLensPrincipals;
  if (n > max)
    throw new EfsFault(
      "MISUSE",
      `${what ? `${what}: ` : ""}a Lens names at most ${max} principals (the deployment's Lens size)`,
    );
}

/**
 * What a read's `lens` option takes: a Lens, an array of addresses or principal ids (read as efs.lens.from reads one:
 * each once, in order), optionally ending with EVERYONE, or "default" (the client's default Lens, as leaving it out
 * is). An empty list is no one, never everyone. Anything else is MISUSE naming the argument, before any read.
 */
export type LensInput = Lens | readonly (PrincipalId | Address | Everyone)[] | "default";

export interface LensTools {
  readonly default: Lens;
  /** Addresses and principal ids, each once, in order, optionally ending with EVERYONE; [] is no one, never everyone. */
  from(input: readonly (PrincipalId | Address | Everyone)[]): Lens;
  /**
   * `me` first, then `base` without `me`. `base` defaults to the client's default Lens, not to the Lens a file was
   * opened in: to edit what a view shows with your own version first, pass the view's Lens as `base` and open and edit
   * under the result.
   */
  mineFirst(me: Address | PrincipalId, base?: LensInput): Lens;
  /**
   * The Lens for viewing a place (a folder or a home; later a topic): the reader first, then the place's owner
   * (FolderRef.owner, or HomeRef.owner: the address's author identity as of a read, from openHome or a listing), then
   * `base` (default: the client's default Lens), each principal once.
   * Pass `owner: null` to leave the owner out (the reader switched it off). A base ending with EVERYONE keeps it last.
   */
  place(o: {
    reader?: Address | PrincipalId;
    owner?: Address | PrincipalId | null;
    base?: LensInput;
  }): Lens;
  /**
   * An account's key principal (keyPrincipal): its address padded to 32 bytes, the id results carry as an `author`.
   * addressOf (`@efs/sdk`) turns a key principal back into its address. MISUSE for anything but a 20-byte address.
   */
  principalOf(account: Address): PrincipalId;
  /**
   * What a person should see for a principal: a key principal's checksummed address, a contract principal's address
   * when it is one of `contracts` (recomputed in this deployment's Realm), else the id. Pure; see principalDisplay.
   */
  displayOf(principal: PrincipalId, o?: { contracts?: readonly Address[] }): PrincipalDisplay;
  /**
   * The addresses of many authors, a row for each id in the order asked for. An account's is in its id: nothing is
   * asked for those. A contract that has published here is looked up in the ledger, two rounds for the whole list, and
   * its address counts only when its id is made of it in this Realm; then it is kept on the device (`cache.bytes`), and
   * the next time nothing is asked. "Never published" (ABSENT_PROVEN) and "couldn't be read" (UNKNOWN) are rows of their
   * own; the whole answer is UNKNOWN only when nothing can be said of any id. MISUSE for a word that is no principal id.
   */
  addressesOf(ids: readonly PrincipalId[], o?: Pick<CallOpts, "signal">): Promise<AddressesResult>;
}

export interface Efs {
  readonly deployment: DeploymentInfo;
  readonly limits: ProtocolLimits;
  readonly capabilities: Capabilities;
  readonly lens: LensTools;
  readonly gateways: GatewayConfig;
  /** Verify the deployment against the chain. Runs once; a VERIFIED result, its basis and live fields are frozen and reused. */
  pin(o?: CallOpts): Promise<PinResult>;
  /**
   * A fresh basis for one logical read (pins first if needed), never older than a block this client has already
   * read under the same or a stricter policy (`latest` ≥ `safe` ≥ `finalized`), nor than `o.atLeast`.
   */
  at(policy?: BasisPolicy, o?: CallOpts): Promise<PinResult>;
  /** The highest block this client has read, per policy: post it to a worker or another tab as `atLeast`. */
  readFloor(): ReadFloors;
  /**
   * Forget the read floor, and ignore the saves the journal has offered so far as floors on this instance: for a
   * dev chain that was reset or rewound (`anvil_reset`, `evm_revert`), where every endpoint is now below a block
   * this client read and reads stay BEHIND. It also starts the record cache over on this client: no record body
   * cached before it is read again here, and the chain's genesis-block hash is read again. Never needed on a live
   * chain; a new client starts with no floor.
   */
  resetReadFloor(): void;
  /**
   * Call `listener` once when this client is caught up with its read floor under `o.policy` (default "latest"):
   * when a read was UNKNOWN BEHIND, at the next read, reconcile or save step in this client that serves at or above
   * the floor; with no BEHIND open, on the next microtask. One-shot; returns an unsubscribe. Per policy (a `latest`
   * catch-up never closes a `finalized` episode). resetReadFloor calls every waiting listener. Nothing is read for it
   * and nothing polls: it fires only from reads that happen anyway. Not awaited; anything it throws is ignored.
   */
  onCaughtUp(listener: (e: CaughtUp) => void, o?: { policy?: BasisPolicy }): () => void;
  /** @internal for SDK modules (files, actions): the endpoint pool and fetch implementation. */
  readonly _internal: {
    pool: Pool;
    fetch: FetchLike | undefined;
    onRequest: ((e: RequestEvent) => void) | undefined;
    /** `records`: where verified record bodies are kept (content/records.ts). */
    cache: { bytes: ByteStore; records: RecordCache };
    /**
     * `at("latest")` for a batch's guards: no older than any of `heads` and on a chain that holds each, else UNKNOWN
     * (BEHIND, REORGED). A head a server names on the way is added, and binds the next server, whatever became of the
     * first one's answer.
     */
    pinPast: (heads: NamedHead[], o: CallOpts) => Promise<PinResult>;
    /** The last fee-schedule measurement (actions/schedule.ts): write path only. */
    schedule: ScheduleCache;
  };
}

const toPrincipal = (x: PrincipalId | Address): PrincipalId => {
  if (isAddress(x)) return keyPrincipal(x);
  if (isWord(x)) return lower(x);
  throw new EfsFault("MISUSE", `not an address or principal id: ${String(x).slice(0, 20)}`);
};

/** A Lens object's principal: a 32-byte id, never an address (efs.lens.from turns addresses into key principals). */
const isPrincipalWord = (x: unknown): x is PrincipalId => typeof x === "string" && isWord(x);

/**
 * @internal A LensInput as a Lens (LensInput), or MISUSE naming `arg`: undefined and "default" are `def`; an array is
 * read as efs.lens.from reads one (addresses or principal ids, each once, in order, optionally ending with EVERYONE;
 * an empty list is no one, never everyone); a Lens must hold principal ids, with EVERYONE only last. How many authors a read takes is
 * the read's own check (a Lens over 64 authors is MISUSE there), so it is not checked here.
 */
export function resolveLens(input: unknown, def: Lens, arg = "lens"): Lens {
  if (input === undefined || input === "default") return def;
  if (Array.isArray(input)) {
    const seen = new Set<string>();
    const out: LensEntry[] = [];
    input.forEach((x: unknown, i) => {
      if (x === EVERYONE) {
        if (i !== input.length - 1) throw tokenNotLast(`${arg}[${i}]`);
        out.push(EVERYONE);
        return;
      }
      let p: PrincipalId;
      try {
        p = toPrincipal(x as PrincipalId);
      } catch {
        throw new EfsFault("MISUSE", `${arg}[${i}] is not an address or principal id`);
      }
      if (seen.has(p)) return;
      seen.add(p);
      out.push(p);
    });
    return { principals: out };
  }
  const ps =
    input !== null && typeof input === "object"
      ? (input as { principals?: unknown }).principals
      : undefined;
  if (!Array.isArray(ps))
    throw new EfsFault(
      "MISUSE",
      `${arg} is not a Lens, an array of addresses or principal ids, or "default"`,
    );
  ps.forEach((p: unknown, i) => {
    if (p === EVERYONE) {
      if (i !== ps.length - 1) throw tokenNotLast(`${arg}.principals[${i}]`);
    } else if (!isPrincipalWord(p))
      throw new EfsFault("MISUSE", `${arg}.principals[${i}] is not a principal id`);
  });
  return input as Lens;
}

const tokenNotLast = (where: string) =>
  new EfsFault(
    "MISUSE",
    `${where}: everyone is only ever the last entry of a Lens, and only once (the authors first, then everyone)`,
  );

/** @internal resolveLens against this client's default Lens. */
export const lensArg = (efs: { lens: LensTools }, input: unknown, arg = "lens"): Lens =>
  resolveLens(input, efs.lens.default, arg);

function lensTools(
  defaultLens: readonly PrincipalId[],
  max: number,
  realmOrigin: Hex,
  efs: () => Efs,
): LensTools {
  /** Authors each once in order (a later token dropped from the middle), then EVERYONE when any part named it. */
  const make = (ps: readonly LensEntry[]): Lens => {
    const seen = new Set<string>();
    const out: LensEntry[] = [];
    let everyone = false;
    for (const p of ps) {
      if (p === EVERYONE) {
        everyone = true;
        continue;
      }
      // Case-insensitively: a Lens object may spell one principal in two cases, and it counts once.
      const q = p.toLowerCase();
      if (seen.has(q)) continue;
      seen.add(q);
      out.push(q as PrincipalId);
    }
    if (out.length > max)
      throw new EfsFault("LIMIT", `a Lens holds at most ${max} principals (got ${out.length})`);
    return { principals: everyone ? [...out, EVERYONE] : out };
  };
  const base = make(defaultLens);
  return {
    default: base,
    from: (input) => make(resolveLens(input, base, "lens").principals),
    mineFirst: (me, b) => make([toPrincipal(me), ...resolveLens(b, base, "base").principals]),
    place: ({ reader, owner, base: b }) =>
      make([
        ...(reader !== undefined ? [toPrincipal(reader)] : []),
        ...(owner !== undefined && owner !== null ? [toPrincipal(owner)] : []),
        ...resolveLens(b, base, "base").principals,
      ]),
    principalOf: keyPrincipal,
    displayOf: (principal, o = {}) => principalDisplay(principal, realmOrigin, o.contracts ?? []),
    addressesOf: (ids, o) => addressesOf(efs(), ids, o),
  };
}

/** The app's gateway configuration with every gateway list checked and normalized (frozen), or MISUSE. */
function checkGateways(config: GatewayConfig | undefined): GatewayConfig {
  if (config === undefined) return Object.freeze({});
  const out: Record<string, unknown> = { ...config };
  for (const list of new Set(Object.values(CARRIERS).map((c) => c.gateways))) {
    const entries: unknown = config[list];
    if (entries === undefined) continue;
    if (!Array.isArray(entries))
      throw new EfsFault("MISUSE", `gateways.${list} must be an array of gateway URLs`);
    out[list] = Object.freeze(
      entries.map((entry: unknown, i: number) => {
        const n = normalizeGateway(entry, config.allowInsecureHttp === true);
        if (typeof n !== "string")
          throw new EfsFault("MISUSE", `gateways.${list}[${i}] ${n.refused}`, {
            details: { list, index: i },
          });
        return n;
      }),
    );
  }
  return Object.freeze(out) as GatewayConfig;
}

/**
 * Create a client for one EFS deployment. It checks the deployment document (MISUSE when it is invalid) and does no
 * I/O: every read pins its own basis (`efs.at`), and nothing is fetched until a read or write asks.
 */
export function createEfs(config: EfsConfig): Efs {
  const checked = parseDeploymentManifest(config.deployment);
  if (!checked.ok)
    throw new EfsFault("MISUSE", `invalid deployment document: ${checked.problems.join("; ")}`, {
      details: { problems: checked.problems },
    });
  const deployment = checked.deployment;
  // This plain graph contains only SDK-owned copies. A cache hit must not let a mutated limit, address or
  // expectation stand in for the deployment that passed the pin. Never freeze the caller's document.
  function freezeOwned(value: unknown): void {
    if (value !== null && typeof value === "object") {
      for (const child of Object.values(value)) freezeOwned(child);
      Object.freeze(value);
    }
  }
  freezeOwned(deployment);
  if (!Array.isArray(config.rpcs) || config.rpcs.length === 0)
    throw new EfsFault("MISUSE", "at least one RPC endpoint is required");
  const portOpts = {
    ...(config.fetch ? { fetch: config.fetch } : {}),
    ...(config.onRequest ? { onRequest: config.onRequest } : {}),
  };
  let floor: ReadFloor;
  try {
    floor = new ReadFloor(config.reads?.behindWaitMs ?? 4000);
  } catch (e) {
    throw new EfsFault("MISUSE", e instanceof Error ? e.message : String(e));
  }
  const pool = createPool(
    deployment.chainId,
    config.rpcs.map((e) => toPort(e, portOpts)),
    config.timeoutMs ?? 10_000,
    floor,
  );
  // Records in a store the app supplies are keyed by the chain they were read on (the hash of the block at the
  // deployment's genesis.blockNumber); a document that names no genesis block keeps them in this client's memory only.
  const supplied = config.cache?.bytes;
  const genesisBlock = deployment.genesisBlock;
  const bytes = supplied ?? memoryByteStore();
  const cache = {
    bytes,
    records:
      supplied && genesisBlock !== undefined
        ? chainScopedRecordCache(supplied, genesisBlock)
        : ownRecordCache(supplied ? memoryByteStore() : bytes),
  };
  const pins = new PinMemory();
  let pinned: Promise<PinResult> | undefined;
  const pin = (o: CallOpts = {}): Promise<PinResult> => {
    if (!pinned) {
      // Shared by every caller, so it runs on no caller's signal (each waits on it with its own); a result that is
      // not VERIFIED, or a throw, is not cached, so a later call tries again.
      const p: Promise<PinResult> = pinDeployment(
        pool,
        checked,
        "latest",
        o.atLeast ? { atLeast: o.atLeast } : {},
        pins,
      ).then(
        (r) => {
          if (r.status === "VERIFIED") {
            // pin() shares one result across callers, unlike at()'s per-read copies.
            if (r.basis.reorgedSince) Object.freeze(r.basis.reorgedSince);
            Object.freeze(r.basis);
            Object.freeze(r.live);
            Object.freeze(r);
          } else if (pinned === p) pinned = undefined;
          return r;
        },
        (e: unknown) => {
          if (pinned === p) pinned = undefined;
          throw e;
        },
      );
      pinned = p;
    }
    return untilAborted(pinned, o.signal);
  };
  const efs: Efs = {
    deployment,
    limits: deployment.limits,
    capabilities: Object.freeze({
      tags:
        deployment.readers.topicMine !== null &&
        deployment.readers.topicEveryone !== null &&
        deployment.readers.topicLookup !== null,
      properties: false,
      lists: false,
      homes: true,
      web3Gateway: false,
    }),
    lens: lensTools(
      deployment.defaultLens,
      deployment.limits.maxLensPrincipals,
      deployment.realmOrigin,
      () => efs,
    ),
    gateways: checkGateways(config.gateways),
    pin,
    // Every logical read takes a pin at its own basis. A VERIFIED pin is remembered for that endpoint and block
    // hash only, so a new block (or another endpoint) is verified again in full.
    at: (policy = "latest", o) => pinDeployment(pool, checked, policy, o, pins),
    readFloor: () => floor.snapshot(),
    resetReadFloor: () => {
      floor.reset();
      cache.records.reset();
    },
    onCaughtUp: (listener, o) => floor.onCaughtUp(listener, o),
    _internal: {
      pool,
      fetch: config.fetch,
      onRequest: config.onRequest,
      cache,
      pinPast: (heads, o) => pinDeployment(pool, checked, "latest", o, pins, heads),
      schedule: {},
    },
  };
  return Object.freeze(efs);
}

export type { Basis, BasisPolicy };
