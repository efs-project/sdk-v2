// SPDX-License-Identifier: MIT
// The addresses of many authors in one read. A key's author id is its address, so nothing is asked for one. A
// contract's id is a hash, but the ledger keeps the address with every publication and counts each author's from 0, so
// whoever has published here can be looked up: publicationAt(id, 0), then that publication's evidence. The address
// counts only when this Realm's id is made of it again, here; so does one kept from before, which is why it can be
// kept on the device, under the network, the ledger and the Realm, and read without a request. That an author has
// never published is true of one block, and is not kept.
import {
  type AbiParameter,
  decodeFunctionResult,
  encodeAbiParameters,
  encodeFunctionData,
  keccak256,
  stringToHex,
} from "viem";
import { cacheGet, cachePut } from "../cache/stores.js";
import type { CallRequest } from "../chain/basis.js";
import { inPieces } from "../chain/pieces.js";
import { type Basis, onEndpoint, type Step } from "../chain/pool.js";
import type { RpcOutcome } from "../chain/rpc.js";
import type { Efs } from "../client.js";
import { type CallOpts, misuse, type Reason, reason } from "../core/errors.js";
import {
  type Address,
  bytesToHex,
  type Hex,
  hexToBytes,
  isWord,
  lower,
  type PrincipalId,
  ZERO_WORD,
} from "../core/hex.js";
import { ledgerReadsAbi } from "../generated/abis.js";
import { addressOf, principalDisplay } from "../protocol/keys.js";
import { chainStatus } from "../protocol/status.js";
import type { Evidence } from "./bytes.js";
import type { EvidenceRow } from "./publisher.js";

/** One author's address, or why there is none to show. */
export type AuthorAddress =
  /** `address` is checksummed. `account`: "key", an account's own id; "contract", looked up and recomputed. */
  | { status: "PRESENT"; id: PrincipalId; address: Address; account: "key" | "contract" }
  /** This author has never published here (at the answer's block), so the ledger has no address for it. */
  | { status: "ABSENT_PROVEN"; id: PrincipalId }
  /** It couldn't be read. The other rows are what they are. */
  | { status: "UNKNOWN"; id: PrincipalId; reason: Reason };
/** addressesOf's answer: a row for each id, or UNKNOWN when nothing could be said of any. */
export type AddressesResult =
  | {
      kind: "efs.addresses";
      status: "PRESENT";
      /** One for each id asked for, in that order. */
      rows: readonly AuthorAddress[];
      /** The one block of every read; absent when nothing had to be read. */
      basis?: Basis;
      evidence: Evidence;
    }
  | {
      kind: "efs.addresses";
      status: "UNKNOWN";
      reason: Reason;
      basis?: Basis;
      evidence: Evidence;
    };

/** The contract at `address`, when `id` is its author id in this Realm; else null. */
const contractAt = (efs: Efs, id: PrincipalId, address: Address): Address | null => {
  const shown = principalDisplay(id, efs.deployment.realmOrigin, [address]);
  return shown.kind === "contract" ? shown.address : null;
};

const TAG = keccak256(stringToHex("efs-sdk/author-address/1"));
const KEY: AbiParameter[] = ["bytes32", "uint256", "address", "bytes32", "bytes32"].map((type) => ({
  type,
}));
const keyOf = ({ deployment: d }: Efs, id: PrincipalId): Hex =>
  keccak256(encodeAbiParameters(KEY, [TAG, BigInt(d.chainId), d.ledger, d.realmOrigin, id]));

/**
 * @internal Keep a contract author's address on the device, when it is that author's. Nobody waits for it: a slow store
 * slows no read, and one that can't is no failure.
 */
export function keepAddress(efs: Efs, id: PrincipalId, address: Address): void {
  if (addressOf(id) === null && contractAt(efs, id, address))
    void cachePut(() => efs._internal.cache.bytes.put(keyOf(efs, id), hexToBytes(address)));
}
async function keptAddress(efs: Efs, id: PrincipalId): Promise<Address | null> {
  const raw = await cacheGet(() => efs._internal.cache.bytes.get(keyOf(efs, id)));
  return raw?.length === 20 ? contractAt(efs, id, bytesToHex(raw) as Address) : null;
}

const call = (
  efs: Efs,
  functionName: "publicationAt" | "evidence",
  args: unknown[],
): CallRequest => ({
  to: efs.deployment.readers.ledgerReads,
  data: encodeFunctionData({
    abi: ledgerReadsAbi,
    functionName,
    args: [efs.deployment.ledger, ...args],
  } as never),
});
const wrong = (what: string): Step<never> => ({
  ok: false,
  retryElsewhere: true,
  reason: reason("RPC_ERROR", "transient", what),
});
function decoded<T>(
  functionName: "publicationAt" | "evidence",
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
        abi: ledgerReadsAbi,
        functionName,
        data: out.result as Hex,
      }) as unknown as T,
    };
  } catch {
    return wrong(`${functionName} did not decode`);
  }
}
const MAX_U64 = (1n << 64n) - 1n;

type First = { publication: bigint; intent: Hex };
/** An author's first publication, or null for none. */
function firstOf(out: RpcOutcome | undefined): Step<First | null> {
  const r = decoded<[number, bigint, Hex]>("publicationAt", out);
  if (!r.ok) return r;
  const [st, publication, intent] = r.value;
  const status = chainStatus(st);
  if (status === "ABSENT_PROVEN" && publication === 0n && lower(intent) === ZERO_WORD)
    return { ok: true, value: null };
  if (status !== "PRESENT" || publication <= 0n || publication > MAX_U64)
    return wrong("publicationAt: neither a publication nor none");
  return { ok: true, value: { publication, intent: lower(intent) } };
}
/** The address in a first publication's evidence: this author's, by a contract's own call. */
function authorIn(
  efs: Efs,
  id: PrincipalId,
  first: First,
  out: RpcOutcome | undefined,
): Step<Address | null> {
  const r = decoded<[number, EvidenceRow]>("evidence", out);
  if (!r.ok) return r;
  const [st, e] = r.value;
  if (
    chainStatus(st) !== "PRESENT" ||
    lower(e.principalId) !== id ||
    e.nonce !== 0n ||
    lower(e.intentDigest) !== first.intent
  )
    return wrong("evidence: not this author's first publication");
  // Only a contract that called the ledger itself is written down with an address its id is made of.
  if (e.proofKind !== 1 || e.principalKind !== 2 || e.verifierProfile !== 0 || e.imported)
    return { ok: true, value: null };
  const address = contractAt(efs, id, e.author as Address);
  return address
    ? { ok: true, value: address }
    : wrong("evidence: the author's id is not made of this address");
}

/** @internal efs.lens.addressesOf (client.ts). */
export async function addressesOf(
  efs: Efs,
  ids: readonly PrincipalId[],
  o: Pick<CallOpts, "signal"> = {},
): Promise<AddressesResult> {
  if (!Array.isArray(ids)) throw misuse("addressesOf takes a list of principal ids");
  const asked = ids.map((id: unknown, i) => {
    if (typeof id !== "string" || !isWord(id))
      throw misuse(`addressesOf: ids[${i}] is not a principal id (0x and 64 hex digits)`, {
        index: i,
      });
    return lower(id) as PrincipalId;
  });
  const rows = new Map<PrincipalId, AuthorAddress>();
  for (const id of asked) {
    const shown = principalDisplay(id, efs.deployment.realmOrigin);
    if (shown.kind === "address")
      rows.set(id, { status: "PRESENT", id, address: shown.address, account: "key" });
    // The zero word is no author: nothing is ever admitted under it.
    else if (id === ZERO_WORD) rows.set(id, { status: "ABSENT_PROVEN", id });
  }
  const contracts = [...new Set(asked)].filter((id) => !rows.has(id));
  const found = (id: PrincipalId, address: Address) =>
    rows.set(id, { status: "PRESENT", id, address, account: "contract" });
  const kept = await Promise.all(contracts.map((id) => keptAddress(efs, id)));
  for (const [i, id] of contracts.entries()) if (kept[i]) found(id, kept[i]);
  const open = () => contracts.filter((id) => !rows.has(id));
  const answer = (more: { basis?: Basis; evidence: Evidence }, why?: Reason): AddressesResult => {
    if (why && rows.size === 0)
      return { kind: "efs.addresses", status: "UNKNOWN", reason: why, ...more };
    return {
      kind: "efs.addresses",
      status: "PRESENT",
      rows: asked.map(
        (id) =>
          rows.get(id) ?? {
            status: "UNKNOWN",
            id,
            reason: unread.get(id) ?? why ?? reason("RPC_UNAVAILABLE", "transient"),
          },
      ),
      ...more,
    };
  };
  const unread = new Map<PrincipalId, Reason>();
  if (open().length === 0) return answer({ evidence: { attempts: [], requests: 0 } });

  const pin = await efs.at("latest", o);
  if (pin.status !== "VERIFIED")
    return answer(
      { evidence: pin.evidence },
      pin.status === "UNKNOWN" ? pin.reason : reason("NOT_VERIFIED_DEPLOYMENT", "never"),
    );
  const { basis } = pin;
  const ctx = { requests: 0 };
  const r = await onEndpoint(
    efs._internal.pool,
    async (s) => {
      const send = inPieces(s, basis, ctx);
      const ask = open();
      const outs = await send(ask.map((id) => call(efs, "publicationAt", [id, 0n])));
      const published: { id: PrincipalId; first: First }[] = [];
      for (const [i, id] of ask.entries()) {
        const first = firstOf(outs[i]);
        if (!first.ok) unread.set(id, first.reason);
        else if (first.value) published.push({ id, first: first.value });
        else rows.set(id, { status: "ABSENT_PROVEN", id });
      }
      const evs = await send(published.map((p) => call(efs, "evidence", [p.first.publication])));
      for (const [i, { id, first }] of published.entries()) {
        const a = authorIn(efs, id, first, evs[i]);
        if (!a.ok) unread.set(id, a.reason);
        else if (a.value) {
          found(id, a.value);
          keepAddress(efs, id, a.value);
        } else
          rows.set(id, {
            status: "UNKNOWN",
            id,
            reason: reason(
              "UNSUPPORTED_PROFILE",
              "never",
              "this author published in a way that names no address its id is made of",
            ),
          });
      }
      const left = open()[0];
      return left === undefined
        ? { ok: true, value: null }
        : { ok: false, retryElsewhere: true, reason: unread.get(left) as Reason };
    },
    o,
  );
  return answer(
    {
      basis,
      evidence: {
        attempts: [...pin.evidence.attempts, ...r.attempts],
        requests: pin.evidence.requests + ctx.requests,
      },
    },
    r.ok ? undefined : r.reason,
  );
}
