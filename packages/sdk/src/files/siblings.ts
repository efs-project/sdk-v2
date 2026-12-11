// SPDX-License-Identifier: MIT
// Other locations of the same bytes (contracts docs/LARGE-FILES.md, "One file, several carriers"). Every
// files-content/1 and files-external/1 record is filed, at its first admission, in the digest list of its sha256
// (family 15, Keys.digestList(1, sha256)), whoever published it. A revision names ONE descriptor; when that one's
// location fails, a whole-file read may try the others, because the bytes are checked against the file's length and
// sha256 before anything is returned, so who wrote a location never decides what is served.
//
// Who wrote it still decides whom the reader contacts. Following a location tells its host who is reading, so:
//   - on-chain copies (files-content/1, read through the client's own RPC) come first: no third party sees the read;
//   - then locations published by the file's author, then by the client's default Lens, then by anyone else, each
//     oldest first, and a location whose every publication was withdrawn (occurrences 0) last;
//   - from an author outside the Lens only a carrier locator (ipfs://, ar://, bzz://) is followed, resolved through the
//     app's own gateways: never an https:, http:, data: or web3:// one;
//   - `scan` list entries are read (default MAX_SIBLINGS, raisable): all of them, or the oldest ceil(scan / 2) and the
//     newest floor(scan / 2), so strangers appending to a public sha256's list can't push the author's later location
//     out of a read that only looked at one end;
//   - every location still goes through the client's gateway policy.
// Only whole-file reads use these (readBytes, readRange of an external file, fileChunks); unverifiedChunks never does.
// A list that cannot be read, or that the index does not vouch for, is "no more to try", never "no other location".
// An entry an endpoint drops or swaps (an admitted record it calls absent, a record of another digest) is that
// endpoint's fault: the read moves to the next endpoint, never returns a shorter list.
import { decodeFunctionResult, encodeAbiParameters, encodeFunctionData, keccak256 } from "viem";
import { type CallRequest, callsAt, readsIn } from "../chain/basis.js";
import { type Basis, onEndpoint, type Session, type Step } from "../chain/pool.js";
import type { RpcOutcome } from "../chain/rpc.js";
import { type Efs, type Lens, lensArg, splitLens } from "../client.js";
import { carrierFor } from "../content/carriers.js";
import { CARRIER, decodeContent, decodeExternal } from "../content/codec.js";
import { canonicalOf, checkLocator } from "../content/locator.js";
import { readRecords } from "../content/records.js";
import { type CallOpts, misuse, type Reason, reason } from "../core/errors.js";
import { type Hex, lower, type PrincipalId, type RecordId, ZERO_WORD } from "../core/hex.js";
import { indexAbi, ledgerAbi, ledgerReadsAbi, ledgerViewsAbi } from "../generated/abis.js";
import { chainStatus, strictlyIncreasing } from "../protocol/status.js";
import type { Evidence, Location, OpenedFile, ReadOpts } from "./bytes.js";
import { openedOf } from "./refs.js";

/**
 * The digest-list entries one read scans for other locations by default (`scan` raises it; no fixed most). Each entry
 * is a record read, so the default keeps a whole-file read's fallback, and a list strangers can append to, cheap.
 */
export const MAX_SIBLINGS = 32;
/** The index's own bound: `postingSliceOf` takes its count as a uint16, so a longer range is read in slices. */
const SLICE_MAX = 65_535;

/** @internal A scan, checked: a whole number of at least 1 (default MAX_SIBLINGS). */
export function siblingScanOf(scan: number | undefined): number {
  if (scan === undefined) return MAX_SIBLINGS;
  if (!Number.isSafeInteger(scan) || scan < 1)
    throw misuse("scan (other locations) is a whole number of at least 1");
  return scan;
}

/**
 * @internal The digest-list ranges a read of `scan` entries reads, as [from, count]: the whole list when `scan` covers
 * it, else the oldest ceil(scan / 2) and the newest floor(scan / 2); each cut into slices of at most 65,535 entries.
 */
export function siblingRanges(listed: number, scan: number): [number, number][] {
  const want: [number, number][] =
    listed <= scan
      ? [[0, listed]]
      : [
          [0, Math.ceil(scan / 2)],
          [listed - Math.floor(scan / 2), Math.floor(scan / 2)],
        ];
  const out: [number, number][] = [];
  for (const [from, n] of want)
    for (let at = 0; at < n; at += SLICE_MAX) out.push([from + at, Math.min(SLICE_MAX, n - at)]);
  return out;
}
const COMPLETE = 3; // Coverage.COMPLETE

/** An other location of a file's bytes. */
export interface Sibling {
  /** Where, with `other.publisher` (who published this location's record). */
  loc: Location;
  /** An on-chain copy (files-content/1): its layout and root, read and checked like the file's own chunks. */
  ledger?: { layout: "chunk" | "span"; root: RecordId };
  /** Published by an author outside the Lens (and not the file's author): no redirect off its gateway is followed. */
  stranger?: true;
  /**
   * Published by an author who is not one of the Lens's listed authors (the file's author and an on-chain copy's
   * publisher included), token or no token.
   */
  fromEveryone?: true;
  /** Every publication of its record was withdrawn (occurrences 0): it is tried last. */
  withdrawn?: true;
}

/** @internal One digest-list record that could serve the file's bytes, before ordering. */
export interface SiblingCandidate {
  /** Its position in the entries read (oldest first). */
  at: number;
  /** Who published the record (its first admission's principal). */
  publisher: PrincipalId;
  /** Every publication of it was withdrawn (occurrences 0). */
  withdrawn: boolean;
  /** An external location (a uri, unless it may never be shown), or an on-chain copy (`ledger`). */
  loc: Location;
  ledger?: { layout: "chunk" | "span"; root: RecordId };
}

/**
 * @internal The order a whole-file read tries other locations in (see the module comment), as a pure function:
 * on-chain copies, then the file's author, then the Lens (in Lens order), then anyone else, each oldest first, and
 * anything withdrawn last. A stranger's location is kept only when it is resolved through the app's own gateways
 * (ipfs://, ar://, bzz://). A location appears once, at its best place, and never one in `ownUris`: both by its one
 * spelling (canonicalLocator), so two records that spell one location differently (the chain takes each) are one.
 */
export function orderSiblings(
  candidates: readonly SiblingCandidate[],
  who: { author: PrincipalId | null; lens: readonly PrincipalId[]; ownUris: ReadonlySet<string> },
): Sibling[] {
  const ranked: {
    c: SiblingCandidate;
    tier: number;
    at: number;
    stranger: boolean;
    listed: boolean;
  }[] = [];
  const own = new Set([...who.ownUris].map(spelling));
  for (const c of candidates) {
    const lensAt = who.lens.indexOf(c.publisher);
    const trusted = c.publisher === who.author || lensAt >= 0;
    let tier = 0;
    let at = c.at;
    if (!c.ledger) {
      if (!c.loc.uri || own.has(spelling(c.loc.uri))) continue;
      if (!trusted && !carrierFor(c.loc.scheme)) continue;
      tier = c.publisher === who.author ? 1 : lensAt >= 0 ? 2 : 3;
      if (tier === 2) at = lensAt * 1_000_000 + c.at;
    }
    if (c.withdrawn) tier = 4;
    ranked.push({ c, tier, at, stranger: !trusted, listed: lensAt >= 0 });
  }
  ranked.sort((a, b) => a.tier - b.tier || a.at - b.at);
  const seen = new Set<string>();
  const out: Sibling[] = [];
  for (const r of ranked) {
    const key = r.c.ledger ? `ledger:${r.c.loc.descriptor ?? ""}` : spelling(r.c.loc.uri as string);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      loc: { ...r.c.loc, other: { publisher: r.c.publisher } },
      ...(r.c.ledger ? { ledger: r.c.ledger } : {}),
      ...(r.stranger && !r.c.ledger ? { stranger: true as const } : {}),
      ...(r.listed ? {} : { fromEveryone: true as const }),
      ...(r.c.withdrawn ? { withdrawn: true as const } : {}),
    });
  }
  return out;
}

/** A location's one spelling, or the locator as given when a writer could not publish it. */
const spelling = (uri: string): string => {
  const c = canonicalOf(uri);
  return c.ok ? c.locator : uri;
};

export type SiblingsResult =
  | {
      ok: true;
      siblings: Sibling[];
      /** Why the list may hold more than was read (coverage, the bound): never read as "no other location". */
      note?: string;
    }
  | { ok: false; reason: Reason };

/**
 * @internal A files-external/1 locator as a Location. An encrypted Swarm reference carries its decryption key, so it
 * is never repeated (no `uri`) and never fetched; every other locator keeps its uri, checked when it is read.
 */
export function externalLocation(locator: string, descriptor: RecordId): Location {
  const scheme = locator.slice(0, Math.max(0, locator.indexOf(":"))).toLowerCase();
  const check = checkLocator(locator);
  return !check.ok && check.rule === "encrypted-reference"
    ? { scheme, descriptor }
    : { scheme, uri: locator, descriptor };
}

/** The digest list's value for a sha256: keccak256(abi.encode(bytes32(1), sha256)) (algorithm 1 = sha256). */
export const digestValue = (sha: Hex): Hex =>
  keccak256(
    encodeAbiParameters(
      [{ type: "uint256" }, { type: "bytes32" }],
      [1n, lower(sha) as `0x${string}`],
    ),
  );

/** @internal One eth_call request, to batch with others at one basis. */
export const callOf = (
  to: Hex,
  abi: readonly unknown[],
  functionName: string,
  args: readonly unknown[],
): CallRequest => ({
  to: to as `0x${string}`,
  data: encodeFunctionData({ abi: abi as never, functionName, args } as never),
});
/** @internal A reply that does not decode: the endpoint's fault, so the read moves on. */
export const badReply = (what: string): Step<never> => ({
  ok: false,
  retryElsewhere: true,
  reason: reason("RPC_ERROR", "transient", `${what} did not decode`),
});
/** @internal A reply that decodes but contradicts the chain's rules: the endpoint's fault, so the read moves on. */
export const wrongReply = (what: string): Step<never> => ({
  ok: false,
  retryElsewhere: true,
  reason: reason("RPC_ERROR", "transient", what),
});
/** @internal One call's reply decoded, or the step that moves the read to the next endpoint. */
export function decoded<T>(
  abi: readonly unknown[],
  functionName: string,
  out: RpcOutcome | undefined,
): Step<T> {
  if (!out?.ok)
    return {
      ok: false,
      retryElsewhere: true,
      reason: out ? out.reason : reason("RPC_UNAVAILABLE", "transient"),
    };
  try {
    return {
      ok: true,
      value: decodeFunctionResult({
        abi: abi as never,
        functionName,
        data: out.result as Hex,
      } as never) as T,
    };
  } catch {
    return badReply(functionName);
  }
}

/** The digest list as one read saw it: the ordered siblings, and what the index said about the list. */
type DigestList =
  | {
      ok: true;
      siblings: Sibling[];
      note?: string;
      /** The index's Coverage of the list (3 COMPLETE), and how many entries it lists. */
      coverage: number;
      count: number;
      basis: Basis;
      evidence: Evidence;
    }
  | {
      ok: false;
      /** The deployment has no digest list to read (no list, or not the index it names): never a read's fault. */
      invalid: boolean;
      reason: Reason;
      basis?: Basis;
      evidence: Evidence;
    };

/**
 * Other locations of `file`'s bytes from the digest list, in the order a whole-file read tries them (see the module
 * comment). The file's own descriptors are left out, and so is a location already among them (compared as written,
 * never decoded). Reads the list at one verified basis on one endpoint, failing over like every read.
 */
export async function digestSiblings(
  efs: Efs,
  file: OpenedFile,
  o: CallOpts = {},
  scan: number = MAX_SIBLINGS,
): Promise<SiblingsResult> {
  const r = await readDigestList(efs, file, o, efs.lens.default, scan);
  if (!r.ok) return { ok: false, reason: r.reason };
  return { ok: true, siblings: r.siblings, ...(r.note ? { note: r.note } : {}) };
}

async function readDigestList(
  efs: Efs,
  file: OpenedFile,
  o: CallOpts,
  lensOf: Lens,
  scan: number,
): Promise<DigestList> {
  const d = efs.deployment;
  const family = d.index.digestFamily;
  const indexAddr = d.index.address;
  if (!family || !indexAddr)
    return {
      ok: false,
      invalid: true,
      reason: reason("UNSUPPORTED_PROFILE", "never", "the deployment keeps no digest list"),
      evidence: { attempts: [], requests: 0 },
    };
  const pin = await efs.at("latest", o);
  if (pin.status !== "VERIFIED")
    return {
      ok: false,
      invalid: false,
      reason: pin.status === "UNKNOWN" ? pin.reason : reason("NOT_VERIFIED_DEPLOYMENT", "never"),
      evidence: pin.evidence,
    };
  const at = pin.basis.blockHash;
  const value = digestValue(file.sha256);
  const own = new Set(file.locations.flatMap((l) => (l.descriptor ? [lower(l.descriptor)] : [])));
  const ownUris = new Set(file.locations.flatMap((l) => (l.uri ? [l.uri] : [])));
  const author = file.author ? lower(file.author) : null;
  // The Lens orders the authors it names; everyone else is listed after them whether or not it names EVERYONE (the
  // digest list is everyone's), so the token changes nothing here.
  const lens = splitLens(lensOf).authors;
  const contentType = d.typeIds["files-content/1"];
  const externalType = d.typeIds["files-external/1"];

  let requests = 0;
  // The reason an endpoint gave when its live index was not the deployment's: INVALID only when it is the last word.
  let wrongIndex: Reason | undefined;
  const r = await onEndpoint<{
    siblings: Sibling[];
    note?: string;
    coverage: number;
    count: number;
  }>(
    efs._internal.pool,
    async (raw: Session) => {
      // Every eth_call this read sends, counted for its evidence (cached record bodies send none).
      const s: Session = {
        ...raw,
        // The pin guard's entry is not a read (chain/basis.ts readsIn): never counted.
        send: (rq) => {
          requests += readsIn(rq);
          return raw.send(rq);
        },
        request: (method, params) => {
          requests += 1;
          return raw.request(method, params);
        },
      };
      // 1. The live index, and the list's head.
      const [ixOut, headOut] = await callsAt(s, at, [
        callOf(d.ledger, ledgerAbi, "index", []),
        callOf(indexAddr, indexAbi, "postingHeadOf", [family, ZERO_WORD, 0, value]),
      ]);
      const ix = decoded<Hex>(ledgerAbi, "index", ixOut);
      if (!ix.ok) return ix;
      if (lower(ix.value) !== indexAddr) {
        // One endpoint's word: the next may say otherwise (a node behind, a node lying).
        wrongIndex = reason(
          "UNSUPPORTED_PROFILE",
          "never",
          "the live index is not the one the deployment names",
        );
        return { ok: false, retryElsewhere: true, reason: wrongIndex };
      }
      const head = decoded<[number, bigint, bigint, bigint, boolean]>(
        indexAbi,
        "postingHeadOf",
        headOut,
      );
      if (!head.ok) return head;
      const [coverage, countRaw] = head.value;
      const count = Number(countRaw);
      const notes: string[] = [];
      if (Number(coverage) !== COMPLETE)
        notes.push(`the index does not vouch for this digest list (coverage ${coverage})`);
      // The oldest and the newest half: anyone can append entries for a public sha256, so a bound read from one end
      // alone could be filled by strangers ahead of the author's own later location.
      const ranges = siblingRanges(count, scan);
      if (count > scan)
        notes.push(
          `${count} locations are listed; the oldest ${Math.ceil(scan / 2)} and newest ${Math.floor(scan / 2)} were read (raise scan for more)`,
        );
      const note = notes.length ? { note: notes.join("; ") } : {};
      const n = Math.min(count, scan);
      const listed = { coverage: Number(coverage), count };
      if (n === 0) return { ok: true, value: { siblings: [], ...listed, ...note } };

      // 2. Those entries (admission ordinals, oldest first).
      const slicesOut = await callsAt(
        s,
        at,
        ranges.map(([from, k]) =>
          callOf(indexAddr, indexAbi, "postingSliceOf", [family, ZERO_WORD, 0, value, from, k]),
        ),
      );
      const admissions: bigint[] = [];
      for (const [i, out] of slicesOut.entries()) {
        const slice = decoded<[number, readonly bigint[], boolean]>(
          indexAbi,
          "postingSliceOf",
          out,
        );
        if (!slice.ok) return slice;
        if (slice.value[1].length !== (ranges[i] as [number, number])[1])
          return badReply("postingSliceOf (length)");
        admissions.push(...slice.value[1].map((x) => BigInt(x)));
      }
      if (!strictlyIncreasing(admissions)) return badReply("postingSliceOf (entries out of order)");

      // 3. Each entry's record id and publication.
      const rowsOut = await callsAt(
        s,
        at,
        admissions.map((a) =>
          callOf(d.readers.ledgerReads, ledgerReadsAbi, "admission", [d.ledger, a]),
        ),
      );
      const ids: Hex[] = [];
      const publications: bigint[] = [];
      for (const out of rowsOut) {
        const row = decoded<[number, { kind: number; publication: bigint; a: Hex }]>(
          ledgerReadsAbi,
          "admission",
          out,
        );
        if (!row.ok) return row;
        const [st, rr] = row.value;
        if (chainStatus(st) !== "PRESENT" || (Number(rr.kind) !== 1 && Number(rr.kind) !== 2))
          return badReply("admission (a digest-list entry that is not a record's admission)");
        ids.push(lower(rr.a));
        publications.push(BigInt(rr.publication));
      }

      // 4. Who published each, each record's occurrences, and each body (checked against its id).
      const [headersOut, ...evOut] = await callsAt(s, at, [
        callOf(d.readers.ledgerViews, ledgerViewsAbi, "records", [d.ledger, ids]),
        ...publications.map((p) =>
          callOf(d.readers.ledgerReads, ledgerReadsAbi, "evidence", [d.ledger, p]),
        ),
      ]);
      const headers = decoded<[readonly number[], readonly { occurrences: bigint }[]]>(
        ledgerViewsAbi,
        "records",
        headersOut,
      );
      if (!headers.ok) return headers;
      if (headers.value[0].length !== n || headers.value[1].length !== n)
        return badReply("records (one header per id)");
      // Every entry is an admitted record, so every header is PRESENT.
      if (headers.value[0].some((st) => chainStatus(st) !== "PRESENT"))
        return wrongReply("records: an admitted record's header is not PRESENT");
      const publishers: Hex[] = [];
      for (const out of evOut) {
        const ev = decoded<[number, { principalId: Hex }]>(ledgerReadsAbi, "evidence", out);
        if (!ev.ok) return ev;
        if (chainStatus(ev.value[0]) !== "PRESENT")
          return badReply("evidence (a publication that is not present)");
        publishers.push(lower(ev.value[1].principalId));
      }
      const bodies = await readRecords(s, d, at, ids, efs._internal.cache.records);
      if (!bodies.ok) return bodies;

      const candidates: SiblingCandidate[] = [];
      for (let k = 0; k < n; k++) {
        const id = ids[k] as Hex;
        const rec = bodies.value[k];
        if (own.has(id)) continue;
        // An admitted record is always there to read: an endpoint that says otherwise is wrong, never a shorter list.
        if (rec?.status !== "PRESENT" || !rec.body)
          return wrongReply("record: an admitted record the endpoint calls absent");
        const base = {
          at: k,
          publisher: publishers[k] as PrincipalId,
          withdrawn: BigInt(headers.value[1][k]?.occurrences ?? 0n) === 0n,
        };
        if (contentType && lower(rec.typeId) === lower(contentType)) {
          const c = decodeContent(rec.body);
          // The index files a record under its own body's sha256 word: another digest here is the endpoint's.
          if (c && lower(c.sha256) !== lower(file.sha256))
            return wrongReply("digest list: an entry whose record has another sha256");
          if (
            c?.cipher !== 0n ||
            c.length !== file.size ||
            (c.carrier !== CARRIER.span && c.carrier !== CARRIER.inlineChunk)
          )
            continue; // encrypted, another length, or a remote-only descriptor: nowhere to read
          candidates.push({
            ...base,
            loc: { scheme: "ledger", descriptor: id as RecordId },
            ledger: {
              layout: c.carrier === CARRIER.span ? "span" : "chunk",
              root: lower(c.bytesRef) as RecordId,
            },
          });
          continue;
        }
        if (externalType && lower(rec.typeId) === lower(externalType)) {
          const e = decodeExternal(rec.body);
          if (e && lower(e.sha256) !== lower(file.sha256))
            return wrongReply("digest list: an entry whose record has another sha256");
          if (!e || e.length !== file.size) continue; // a body 0.1 can't read, or another length: nowhere to read
          candidates.push({ ...base, loc: externalLocation(e.locator, id as RecordId) });
        }
        // Any other Type is never filed in this list: ignored, never trusted.
      }
      return {
        ok: true,
        value: {
          siblings: orderSiblings(candidates, { author, lens, ownUris }),
          ...listed,
          ...note,
        },
      };
    },
    o,
  );
  const evidence: Evidence = {
    attempts: [...pin.evidence.attempts, ...r.attempts],
    requests: pin.evidence.requests + requests,
  };
  return r.ok
    ? { ok: true, ...r.value, basis: pin.basis, evidence }
    : {
        ok: false,
        invalid: wrongIndex !== undefined && r.reason === wrongIndex,
        reason: r.reason,
        basis: pin.basis,
        evidence,
      };
}

/**
 * How much of the digest list otherLocations vouches for, in FolderCoverage's shape. Not COMPLETE never means "no
 * other location": the locations listed are real, and there may be more.
 */
export type OtherLocationsCoverage =
  | { state: "COMPLETE" }
  /**
   * INDEX_PARTIAL: the index cannot vouch that its list holds every location (the locations listed are real). The
   * index's own word comes first: a list it does not vouch for is UNKNOWN or INDEX_PARTIAL, however long.
   */
  | { state: "PARTIAL"; why: "INDEX_PARTIAL" }
  /**
   * LIMIT: the list holds `listed` entries, more than the read's `scan`, and it read the `oldest` and the `newest`
   * (the two ends, so strangers appending can't push out the author's later location). There is no `next`: raise
   * `scan` (otherLocations) or `otherLocationsScan` (whole-file reads) to read more.
   */
  | { state: "PARTIAL"; why: "LIMIT"; listed: number; oldest: number; newest: number }
  /** The index does not vouch for the list yet: the locations listed are real, but "that's all" is not known. */
  | { state: "UNKNOWN"; reason: Reason };

/**
 * @internal The coverage of one digest-list read: the index's own word first (Coverage: 1 UNKNOWN, 3 COMPLETE, any
 * other PARTIAL, as a folder listing reads it), then the bound on what one read scans.
 */
export function siblingCoverage(
  coverage: number,
  listed: number,
  scan: number = MAX_SIBLINGS,
): OtherLocationsCoverage {
  if (coverage === 1)
    return {
      state: "UNKNOWN",
      reason: reason(
        "NOT_YET_DECIDABLE",
        "transient",
        "the index does not vouch for this digest list yet",
      ),
    };
  if (coverage !== COMPLETE) return { state: "PARTIAL", why: "INDEX_PARTIAL" };
  if (listed > scan)
    return {
      state: "PARTIAL",
      why: "LIMIT",
      listed,
      oldest: Math.ceil(scan / 2),
      newest: Math.floor(scan / 2),
    };
  return { state: "COMPLETE" };
}

/** One other location of a file's bytes, as otherLocations lists it. */
export interface OtherLocation {
  /**
   * Where, as a read reports it: its scheme, its descriptor, and its uri (absent when it may never be shown: an
   * encrypted Swarm reference carries its key). `other.publisher` repeats `publisher`.
   */
  location: Location;
  /** Who published this location's record (its first admission's principal). */
  publisher: PrincipalId;
  /** An on-chain copy (files-content/1), read through the client's own RPC: its layout and root. */
  onLedger?: { layout: "chunk" | "span"; root: RecordId };
  /**
   * Published by an author outside the Lens (and not the file's author): only a carrier locator (ipfs://, ar://,
   * bzz://) is listed, and a read follows no redirect off its gateway.
   */
  stranger?: true;
  /**
   * Published by an author who is not one of the Lens's listed authors (the file's author and an on-chain copy's
   * publisher included), token or no token: the digest list is everyone's, listed after the Lens's authors.
   */
  fromEveryone?: true;
  /**
   * Every publication of this location's record was withdrawn. It is still listed, last, only because a whole-file
   * read may still try it (the bytes are checked before anything is returned).
   */
  withdrawn?: true;
}

/** What otherLocations read: the file's other locations with the list's coverage, or why the list can't be read. */
export type OtherLocations =
  | {
      kind: "efs.otherLocations";
      status: "PRESENT";
      /** In the order a whole-file read tries them. Empty is "none listed", and COMPLETE only says it of the list. */
      locations: readonly OtherLocation[];
      coverage: OtherLocationsCoverage;
      basis: Basis;
      evidence: Evidence;
    }
  | {
      kind: "efs.otherLocations";
      /**
       * INVALID: the deployment keeps no digest list (or its live index is not the one it names). UNKNOWN: the
       * deployment isn't verified, or no endpoint gave a reply that reads.
       */
      status: "UNKNOWN" | "INVALID";
      reason: Reason;
      basis?: Basis;
      evidence: Evidence;
    };

export interface OtherLocationsOpts extends ReadOpts {
  /**
   * How many digest-list entries to read (default MAX_SIBLINGS, 32; a whole number of at least 1, no fixed most): the
   * whole list when it holds no more, else the oldest ceil(scan / 2) and the newest floor(scan / 2). Each entry is a
   * record read.
   */
  scan?: number;
}

/**
 * A file's other locations, as a read of its own: the digest list of its sha256 (every location anyone published for
 * these bytes), in the order a whole-file read tries them when the revision's own location fails, with who published
 * each. The file's own locations are left out. A location is only where the bytes may be: a read still checks them
 * against the file's length and sha256 before returning anything.
 *
 * The order (see the module comment): on-chain copies, the file's author, the Lens in Lens order, then anyone else,
 * each oldest first, anything withdrawn last. From an author outside the Lens only a carrier locator is listed
 * (`stranger`). The Lens: with no `o.lens`, the client's default Lens, which is the one readBytes orders by, so the
 * list is exactly what readBytes would try.
 *
 * Not listed: the file's own locations, a location an outside author published that is not a carrier locator, and a
 * record no read could use (encrypted, remote-only, another length, or a body 0.1 can't read). A location whose
 * every publication was withdrawn is listed last, marked `withdrawn`, only because a whole-file read may still try it.
 *
 * Not COMPLETE never means "no other location": the index may not vouch for the list (UNKNOWN, INDEX_PARTIAL), or it
 * may hold more than one read scans (LIMIT: the oldest and the newest MAX_SIBLINGS / 2 entries are read). One call
 * reads the list at one block; pass `atLeast` to read your own planAddLocation back. An endpoint that drops or swaps
 * an entry is skipped for the next, and with none left the read is UNKNOWN: never a shorter list.
 *
 * MISUSE: `file` not an OpenedFile (pass an open result's `file`, not the result).
 */
export async function otherLocations(
  efs: Efs,
  file: OpenedFile,
  o: OtherLocationsOpts = {},
): Promise<OtherLocations> {
  const opened = openedOf(file, "file");
  const { lens, scan, ...call } = o;
  const r = await readDigestList(efs, opened, call, lensArg(efs, lens), siblingScanOf(scan));
  if (!r.ok)
    return {
      kind: "efs.otherLocations",
      status: r.invalid ? "INVALID" : "UNKNOWN",
      reason: r.reason,
      ...(r.basis ? { basis: r.basis } : {}),
      evidence: r.evidence,
    };
  return {
    kind: "efs.otherLocations",
    status: "PRESENT",
    locations: r.siblings.map((x) => ({
      location: x.loc,
      publisher: x.loc.other?.publisher as PrincipalId,
      ...(x.ledger ? { onLedger: x.ledger } : {}),
      ...(x.stranger ? { stranger: true as const } : {}),
      ...(x.fromEveryone ? { fromEveryone: true as const } : {}),
      ...(x.withdrawn ? { withdrawn: true as const } : {}),
    })),
    coverage: siblingCoverage(r.coverage, r.count, siblingScanOf(o.scan)),
    basis: r.basis,
    evidence: r.evidence,
  };
}
