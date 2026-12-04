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
//   - at most MAX_SIBLINGS list entries are read, from the list's start;
//   - every location still goes through the client's gateway policy.
// Only whole-file reads use these (readBytes, readRange of an external file, fileChunks); unverifiedChunks never does.
// A list that cannot be read, or that the index does not vouch for, is "no more to try", never "no other location".
import { decodeFunctionResult, encodeAbiParameters, encodeFunctionData, keccak256 } from "viem";
import { type CallRequest, callsAt } from "../chain/basis.js";
import { onEndpoint, type Session, type Step } from "../chain/pool.js";
import type { RpcOutcome } from "../chain/rpc.js";
import type { Efs } from "../client.js";
import { carrierFor } from "../content/carriers.js";
import { CARRIER, decodeContent, decodeExternal } from "../content/codec.js";
import { checkLocator } from "../content/locator.js";
import { readRecords } from "../content/records.js";
import { type CallOpts, type Reason, reason } from "../core/errors.js";
import { type Hex, lower, type PrincipalId, type RecordId, ZERO_WORD } from "../core/hex.js";
import { indexAbi, ledgerAbi, ledgerReadsAbi, ledgerViewsAbi } from "../generated/abis.js";
import { chainStatus, strictlyIncreasing } from "../protocol/status.js";
import type { Location, OpenedFile } from "./bytes.js";

/** The most digest-list entries one read scans for other locations. */
export const MAX_SIBLINGS = 32;
const COMPLETE = 3; // Coverage.COMPLETE

/** An other location of a file's bytes. */
export interface Sibling {
  /** Where, with `other.publisher` (who published this location's record). */
  loc: Location;
  /** An on-chain copy (files-content/1): its layout and root, read and checked like the file's own chunks. */
  ledger?: { layout: "chunk" | "span"; root: RecordId };
  /** Published by an author outside the Lens (and not the file's author): no redirect off its gateway is followed. */
  stranger?: true;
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
 * (ipfs://, ar://, bzz://). A location appears once, at its best place, and never one in `ownUris`.
 */
export function orderSiblings(
  candidates: readonly SiblingCandidate[],
  who: { author: PrincipalId | null; lens: readonly PrincipalId[]; ownUris: ReadonlySet<string> },
): Sibling[] {
  const ranked: { c: SiblingCandidate; tier: number; at: number; stranger: boolean }[] = [];
  for (const c of candidates) {
    const lensAt = who.lens.indexOf(c.publisher);
    const trusted = c.publisher === who.author || lensAt >= 0;
    let tier = 0;
    let at = c.at;
    if (!c.ledger) {
      if (!c.loc.uri || who.ownUris.has(c.loc.uri)) continue;
      if (!trusted && !carrierFor(c.loc.scheme)) continue;
      tier = c.publisher === who.author ? 1 : lensAt >= 0 ? 2 : 3;
      if (tier === 2) at = lensAt * 1_000_000 + c.at;
    }
    if (c.withdrawn) tier = 4;
    ranked.push({ c, tier, at, stranger: !trusted });
  }
  ranked.sort((a, b) => a.tier - b.tier || a.at - b.at);
  const seen = new Set<string>();
  const out: Sibling[] = [];
  for (const r of ranked) {
    const key = r.c.ledger ? `ledger:${r.c.loc.descriptor ?? ""}` : (r.c.loc.uri as string);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      loc: { ...r.c.loc, other: { publisher: r.c.publisher } },
      ...(r.c.ledger ? { ledger: r.c.ledger } : {}),
      ...(r.stranger && !r.c.ledger ? { stranger: true as const } : {}),
    });
  }
  return out;
}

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

const callOf = (
  to: Hex,
  abi: readonly unknown[],
  functionName: string,
  args: readonly unknown[],
): CallRequest => ({
  to: to as `0x${string}`,
  data: encodeFunctionData({ abi: abi as never, functionName, args } as never),
});
const badReply = (what: string): Step<never> => ({
  ok: false,
  retryElsewhere: true,
  reason: reason("RPC_ERROR", "transient", `${what} did not decode`),
});
function decoded<T>(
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

/**
 * Other locations of `file`'s bytes from the digest list, in the order a whole-file read tries them (see the module
 * comment). The file's own descriptors are left out, and so is a location already among them (compared as written,
 * never decoded). Reads the list at one verified basis on one endpoint, failing over like every read.
 */
export async function digestSiblings(
  efs: Efs,
  file: OpenedFile,
  o: CallOpts = {},
): Promise<SiblingsResult> {
  const d = efs.deployment;
  const family = d.index.digestFamily;
  const indexAddr = d.index.address;
  if (!family || !indexAddr)
    return {
      ok: false,
      reason: reason("UNSUPPORTED_PROFILE", "never", "the deployment keeps no digest list"),
    };
  const pin = await efs.at("latest", o);
  if (pin.status !== "VERIFIED")
    return {
      ok: false,
      reason: pin.status === "UNKNOWN" ? pin.reason : reason("NOT_VERIFIED_DEPLOYMENT", "never"),
    };
  const at = pin.basis.blockHash;
  const value = digestValue(file.sha256);
  const own = new Set(file.locations.flatMap((l) => (l.descriptor ? [lower(l.descriptor)] : [])));
  const ownUris = new Set(file.locations.flatMap((l) => (l.uri ? [l.uri] : [])));
  const author = file.author ? lower(file.author) : null;
  const lens = efs.lens.default.principals.map((p) => lower(p));
  const contentType = d.typeIds["files-content/1"];
  const externalType = d.typeIds["files-external/1"];

  const r = await onEndpoint<{ siblings: Sibling[]; note?: string }>(
    efs._internal.pool,
    async (s: Session) => {
      // 1. The live index, and the list's head.
      const [ixOut, headOut] = await callsAt(s, at, [
        callOf(d.ledger, ledgerAbi, "index", []),
        callOf(indexAddr, indexAbi, "postingHeadOf", [family, ZERO_WORD, 0, value]),
      ]);
      const ix = decoded<Hex>(ledgerAbi, "index", ixOut);
      if (!ix.ok) return ix;
      if (lower(ix.value) !== indexAddr)
        return {
          ok: false,
          retryElsewhere: false,
          reason: reason(
            "UNSUPPORTED_PROFILE",
            "never",
            "the live index is not the one the deployment names",
          ),
        };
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
      const half = MAX_SIBLINGS / 2;
      const ranges: [number, number][] =
        count <= MAX_SIBLINGS
          ? [[0, count]]
          : [
              [0, half],
              [count - half, half],
            ];
      if (count > MAX_SIBLINGS)
        notes.push(
          `${count} locations are listed; the oldest ${half} and newest ${half} were read`,
        );
      const note = notes.length ? { note: notes.join("; ") } : {};
      const n = Math.min(count, MAX_SIBLINGS);
      if (n === 0) return { ok: true, value: { siblings: [], ...note } };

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
        if (own.has(id) || rec?.status !== "PRESENT" || !rec.body) continue;
        const base = {
          at: k,
          publisher: publishers[k] as PrincipalId,
          withdrawn: BigInt(headers.value[1][k]?.occurrences ?? 0n) === 0n,
        };
        if (contentType && lower(rec.typeId) === lower(contentType)) {
          const c = decodeContent(rec.body);
          if (
            c?.cipher !== 0n ||
            c.length !== file.size ||
            lower(c.sha256) !== lower(file.sha256) ||
            (c.carrier !== CARRIER.span && c.carrier !== CARRIER.inlineChunk)
          )
            continue; // another file with this digest, or a remote-only descriptor: nowhere to read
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
          if (!e || e.length !== file.size || lower(e.sha256) !== lower(file.sha256)) continue;
          candidates.push({ ...base, loc: externalLocation(e.locator, id as RecordId) });
        }
        // Any other Type is never filed in this list: ignored, never trusted.
      }
      return {
        ok: true,
        value: { siblings: orderSiblings(candidates, { author, lens, ownUris }), ...note },
      };
    },
    o,
  );
  return r.ok ? { ok: true, ...r.value } : { ok: false, reason: r.reason };
}
