// SPDX-License-Identifier: MIT
// Pin a read to one block (by hash) and make calls at that block (EIP-1898), so every call in a logical read sees
// the same state. After the read, the block can be re-checked: if its hash is no longer canonical, the read is
// reported as REORGED instead of being presented as fresh.
//
// The pin guard (PM 2026-12-11, seen live on Humanode Testnet 5): a node can answer a call at a block hash it does not
// hold from OTHER state, with no error. Frontier (Substrate's EVM) runs eth_call at a hash it cannot map to a canonical
// block (unknown, not yet mapped by its mapping-sync worker, or off the canonical chain) on its best block, or on the
// pending block for a call with no `to`, and ignores requireCanonical; eth_getCode and eth_getStorageAt answer 0x / 0
// there, as they do at pruned state. So every batch pinned at a block hash carries one more entry, FIRST:
// `eth_getBlockByHash(pin, false)`, in the same HTTP batch (one batch reaches one backend behind a balancer; a probe in
// its own request proves nothing about the batch). Unless that entry names the pin (its hash, and its number when the
// caller knows it), the whole batch is refused (PIN_NOT_HELD, a transport outcome: the read moves to the next endpoint)
// and nothing in it is answered from. The entry is NOT a read of EFS: it never counts against a read's `budget` or its
// evidence's `requests` (readsIn). Where the transport cannot batch (an EIP-1193 provider; an endpoint with maxBatch 1)
// the entry goes as its own request beside or before the calls: it still catches an endpoint that does not hold the pin
// at all, not a balancer or a mapping landing mid-read (LIMITATIONS.md, "The pin guard").
import { type AbortSignalLike, type Reason, reason, throwIfAborted } from "../core/errors.js";
import { type Address, type Hex, isWord, lower, quantityOf } from "../core/hex.js";
import { setTimer } from "../core/platform.js";
import type { BasisPolicy, Session, Step } from "./pool.js";
import { DEFAULT_MAX_BATCH, type RpcOutcome, type RpcRequest } from "./rpc.js";

export interface Block {
  number: bigint;
  hash: Hex;
  timestamp: bigint;
}

const asStep = <T>(out: RpcOutcome, map: (result: unknown) => T | null, what: string): Step<T> => {
  if (!out.ok) return { ok: false, retryElsewhere: true, reason: out.reason };
  const v = map(out.result);
  return v === null
    ? { ok: false, retryElsewhere: true, reason: reason("RPC_ERROR", "transient", `bad ${what}`) }
    : { ok: true, value: v };
};
/** A block's number and hash from a reply, or null when either is not well formed (never a throw). */
const blockId = (r: unknown): { number: bigint; hash: Hex } | null => {
  const b = r as { number?: unknown; hash?: unknown } | null;
  if (!b || typeof b !== "object") return null;
  const number = quantityOf(b.number);
  return number === undefined || !isWord(b.hash) ? null : { number, hash: lower(b.hash) };
};
/** A block from a reply, or null when its number, hash or timestamp (absent: 0) is not well formed (never a throw). */
const block = (r: unknown): Block | null => {
  const id = blockId(r);
  const t = (r as { timestamp?: unknown } | null)?.timestamp;
  const timestamp = t === undefined ? 0n : quantityOf(t);
  return id && timestamp !== undefined ? { ...id, timestamp } : null;
};

/** A block a server named as its head. */
export interface NamedHead {
  blockNumber: bigint;
  blockHash: Hex;
}
/**
 * Keep `head` among the heads one operation was named (each once). A head counts from then on whatever became of the
 * rest of its server's answer: what is read next comes from that height or a later one, on a chain that holds it.
 */
export function keepHead(heads: NamedHead[], head: NamedHead): void {
  if (!heads.some((h) => h.blockNumber === head.blockNumber && h.blockHash === head.blockHash))
    heads.push(head);
}
/** The highest of them, or `other` where that is higher or there are none. */
export const highestOf = <T extends { blockNumber: bigint }>(
  heads: readonly NamedHead[],
  other: T | undefined,
): T | NamedHead | undefined =>
  heads.reduce<T | NamedHead | undefined>(
    (m, h) => (m === undefined || h.blockNumber > m.blockNumber ? h : m),
    other,
  );
/** Another block is where a head was that this operation has seen: nothing is said of either. */
export const replaced = (): Reason =>
  reason(
    "REORGED",
    "transient",
    "another block took the place of one the save was checked at: nothing was sent",
  );

/** The block a reply to eth_getBlockByNumber(`height`) names, or undefined when it names none of that height. */
export const blockAt = (out: RpcOutcome | undefined, height: bigint): NamedHead | undefined => {
  const b = out?.ok ? blockId(out.result) : null;
  return b?.number === height ? { blockNumber: b.number, blockHash: b.hash } : undefined;
};

export async function getBlock(s: Session, at: BasisPolicy | bigint): Promise<Step<Block>> {
  const tag = typeof at === "bigint" ? `0x${at.toString(16)}` : at;
  return asStep(await s.request("eth_getBlockByNumber", [tag, false]), block, "block");
}

export interface CallRequest {
  /** Absent for a deployless call: `data` is initcode, and the call returns what it would deploy. */
  to?: Address;
  data: Hex;
  from?: Address;
}

/** A block a batch is pinned at: its hash, and its number when the caller knows it (a Basis does). */
export type PinRef = Hex | { readonly blockHash: Hex; readonly blockNumber: bigint };

/**
 * The pin step's waits: a batch refused because the endpoint does not hold the pin, when the pin is that endpoint's own
 * newest head (its eth_getBlockByNumber("latest") names it), is sent again at the SAME pin after each wait, so 3 sends
 * over 1.5 s (plus round trips) before the read moves to the next endpoint or ends PIN_NOT_HELD. Reason: Frontier's
 * mapping-sync worker maps a block on its import notification (fc-mapping-sync kv/worker.rs poll_next), so a healthy
 * node is behind its own mapping for one worker pass, well under a second; its other trigger is a timer of one slot
 * (6 s on Humanode, humanode-peer service/mod.rs), which no read should sit through when another endpoint may answer.
 * Raisable if a chain's nodes are measured slower; never unbounded.
 */
export const PIN_WAITS_MS: readonly number[] = [500, 1000];

/** @internal A request the pin guard added (sendAt): not a read of EFS. */
const GUARD: unique symbol = Symbol("efs.pinGuard");
type Guarded = RpcRequest & { [GUARD]?: true };

/** @internal The reads among `requests`: every entry but the pin guard's (which never counts as a read or a request). */
export const readsIn = (requests: readonly RpcRequest[]): number =>
  requests.reduce((n, r) => ((r as Guarded)[GUARD] ? n : n + 1), 0);

const notHeld = (hash: Hex, why: string): Reason =>
  reason(
    "PIN_NOT_HELD",
    "transient",
    `this endpoint does not hold block ${hash} (${why}): it may be unmapped, pruned or off the canonical chain`,
  );
const refusal = (r: Reason): RpcOutcome => ({ ok: false, kind: "transport", reason: r });

/** What the guard's own entry says: null when it names the pin, else why the batch is refused (`absent`: it said null). */
function verdict(
  out: RpcOutcome | undefined,
  pin: { blockHash: Hex; blockNumber?: bigint },
): null | { absent: boolean; reason: Reason } {
  if (!out)
    return {
      absent: false,
      reason: reason("RPC_UNAVAILABLE", "transient", "no answer to the pin guard"),
    };
  if (!out.ok) return { absent: false, reason: out.reason };
  if (out.result === null || out.result === undefined)
    return { absent: true, reason: notHeld(pin.blockHash, "eth_getBlockByHash answered null") };
  // Only the block's identity: a field the guard does not judge (its timestamp) is its reader's to check.
  const b = blockId(out.result);
  if (!b)
    return {
      absent: false,
      reason: notHeld(pin.blockHash, "eth_getBlockByHash answered no block"),
    };
  if (b.hash !== pin.blockHash)
    return {
      absent: false,
      reason: notHeld(pin.blockHash, `eth_getBlockByHash answered block ${b.hash}`),
    };
  if (pin.blockNumber !== undefined && b.number !== pin.blockNumber)
    return {
      absent: false,
      reason: notHeld(
        pin.blockHash,
        `eth_getBlockByHash put it at ${b.number}, not ${pin.blockNumber}`,
      ),
    };
  return null;
}

/** Wait `ms`, or throw ABORTED as soon as the read's signal fires. */
function pause(ms: number, signal: AbortSignalLike | undefined): Promise<void> {
  throwIfAborted(signal);
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      try {
        throwIfAborted(signal);
      } catch (e) {
        reject(e);
      }
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    setTimer(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
  });
}

/** One guarded batch, sent again at the same pin (PIN_WAITS_MS) while the pin is the endpoint's own unmapped head. */
async function guarded(
  s: Session,
  pin: { blockHash: Hex; blockNumber?: bigint },
  piece: readonly RpcRequest[],
): Promise<{ outs: RpcOutcome[]; block: unknown } | { refused: RpcOutcome }> {
  // Sent under every observer (observed, below): each is told what this returns, once, never a discarded try's answers
  // or the wait's head read.
  const { raw, tell } = unobserved(s);
  const entry: Guarded = {
    method: "eth_getBlockByHash",
    params: [pin.blockHash, false],
    [GUARD]: true,
  };
  const refuse = (r: Reason) => {
    const refused = refusal(r);
    tell(
      piece,
      piece.map(() => refused),
    );
    return { refused };
  };
  for (let sent = 0; ; sent++) {
    const [g, ...outs] = await raw.send([entry, ...piece]);
    const v = verdict(g, pin);
    if (v === null) {
      tell(piece, outs);
      return { outs, block: g?.ok ? g.result : undefined };
    }
    const wait = PIN_WAITS_MS[sent];
    if (!v.absent || wait === undefined)
      return refuse(
        v.absent && sent > 0
          ? notHeld(
              pin.blockHash,
              `it is this endpoint's newest head, still not held after ${sent + 1} tries`,
            )
          : v.reason,
      );
    // Absent. Wait only when the pin is this endpoint's own newest head (a node a moment behind its own mapping, which
    // eth_getBlockByNumber reads past); any other absent pin is not this endpoint's, and the next endpoint is asked.
    const head = await getBlock(raw, "latest");
    if (!head.ok || head.value.hash !== pin.blockHash) return refuse(v.reason);
    await pause(wait, s.signal);
  }
}

/** What an observer is told: the requests a read sent and the outcomes it was given for them. */
export type Seen = (requests: readonly RpcRequest[], outs: readonly RpcOutcome[]) => void;
const OBSERVED: unique symbol = Symbol("efs.observed");
type Link = { inner: Session; seen: Seen };

/**
 * @internal A session that tells `seen` what each read on it sent and was answered: a plain send or request as it
 * returns, and a guarded batch (sendAt) only as sendAt returns it, once. A try the guard discarded, its resends and
 * the head it read to decide a wait are never told, so a count of reads or a "did a call fail" flag is about the
 * answers the read used (PM review of #63, C4 and C6). Observers nest; a copy of the session made by spreading it is
 * a plain session again (the link is not enumerable), whose sends each observer sees as they are made.
 */
export function observed(s: Session, seen: Seen): Session {
  const o: Session = {
    port: s.port,
    chainId: s.chainId,
    ...(s.signal ? { signal: s.signal } : {}),
    send: async (requests, t) => {
      const outs = await s.send(requests, t);
      seen(requests, outs);
      return outs;
    },
    request: async (method, params, t) => {
      const out = await s.request(method, params, t);
      seen([{ method, params }], [out]);
      return out;
    },
  };
  Object.defineProperty(o, OBSERVED, { value: { inner: s, seen } satisfies Link });
  return o;
}

/** The session under every observer of `s`, and a call that tells each of them (innermost first). */
function unobserved(s: Session): { raw: Session; tell: Seen } {
  const seen: Seen[] = [];
  let raw = s;
  for (
    let l = (raw as { [OBSERVED]?: Link })[OBSERVED];
    l;
    l = (raw as { [OBSERVED]?: Link })[OBSERVED]
  ) {
    seen.unshift(l.seen);
    raw = l.inner;
  }
  return {
    raw,
    tell: (requests, outs) => {
      for (const f of seen) f(requests, outs);
    },
  };
}

/**
 * The estimate gate (PM 2026-12-11, and the review of #63): why the answers in a batch sent with the endpoint's head
 * FIRST (eth_getBlockByNumber("latest"), the head eth_estimateGas judges at) must not be used for a plan at `basis`.
 * A backend behind the plan simulates it on older state and can pass a plan the chain's head refuses; the send then
 * burns gas (an early revert, up to about 250 eHMND on Humanode). `floor` is the read floor of the pool the plan was
 * read through (for a vote, the count chain's pool). Null when the head is at or above the basis and the floor and,
 * at the basis height, is the basis itself. Else, with `behind` when waiting may help:
 *   BEHIND (behind: true): a head below the basis or the floor, with the floor and the head served (as a read's BEHIND);
 *   BASIS_STALE: another block at the basis height (another fork); waiting is no help, the next endpoint may be;
 *   the head read's own failure, or RPC_ERROR for an answer that is no block.
 * BEHIND and BASIS_STALE are in NOT_REACHED (chain/pool.ts): a gated endpoint never counts as one that answered, so
 * it hides no other endpoint's gas cap (send.ts estimate's roll-up).
 */
export function headRefusal(
  head: RpcOutcome | undefined,
  basis: { blockNumber: bigint; blockHash: Hex },
  floor: { blockNumber: bigint } | undefined,
  endpoint: string,
): { reason: Reason; behind: boolean } | null {
  if (!head?.ok)
    return {
      reason:
        head?.reason ?? reason("RPC_UNAVAILABLE", "transient", "no head read with the estimate"),
      behind: false,
    };
  const h = blockId(head.result);
  if (!h)
    return {
      reason: reason("RPC_ERROR", "transient", "the head read with the estimate is no block"),
      behind: false,
    };
  const need =
    floor && floor.blockNumber > basis.blockNumber ? floor.blockNumber : basis.blockNumber;
  if (h.number < need)
    return {
      reason: {
        ...reason(
          "BEHIND",
          "transient",
          `this endpoint's head is behind the plan: block ${h.number}, below ${need === basis.blockNumber ? "the plan's basis" : "the read floor"} ${need}; its estimate would judge older state`,
        ),
        floor: { blockNumber: need },
        served: [{ endpoint, blockNumber: h.number }],
      },
      behind: true,
    };
  if (h.number === basis.blockNumber && h.hash !== lower(basis.blockHash))
    return {
      reason: reason(
        "BASIS_STALE",
        "transient",
        `this endpoint's head at the plan's basis height ${h.number} is ${h.hash}, not the basis ${lower(basis.blockHash)}: another fork`,
      ),
      behind: false,
    };
  return null;
}

/**
 * Send `requests` (an estimate and what prices it) with the endpoint's head first, in ONE batch, and judge that head
 * (headRefusal). A head behind is sent again after each PIN_WAITS_MS wait, the pin step's bound and for its reason:
 * one endpoint that balances over backends (Testnet 5's shape) can serve the basis from one and the estimate from
 * another a block behind, which is current a moment later; a valid save then ends sent, not NOT_SENT. Never unbounded.
 * Returns the head's block (`at`: its number and hash) and the answers to `requests`, or the refusal (the read moves to
 * the next endpoint; `named`: it did name a head, one that was no use).
 */
export async function sendAtHead(
  s: Session,
  basis: { blockNumber: bigint; blockHash: Hex },
  floor: () => { blockNumber: bigint } | undefined,
  requests: readonly RpcRequest[],
  o?: { timeoutMs: number },
): Promise<
  | { head: unknown; at: { blockNumber: bigint; blockHash: Hex }; outs: RpcOutcome[] }
  | { refused: Reason; named: boolean }
> {
  const { raw, tell } = unobserved(s);
  const all = [{ method: "eth_getBlockByNumber", params: ["latest", false] }, ...requests];
  let named = false;
  for (let sent = 0; ; sent++) {
    const answers = await raw.send(all, o);
    named ||= answers[0]?.ok === true && blockId(answers[0].result) !== null;
    const no = headRefusal(answers[0], basis, floor(), s.port.label);
    const wait = PIN_WAITS_MS[sent];
    if (no === null || !no.behind || wait === undefined) {
      tell(all, answers);
      if (no) return { refused: no.reason, named };
      const [head, ...outs] = answers;
      const result = head?.ok ? head.result : undefined;
      const b = blockId(result) as { number: bigint; hash: Hex }; // judged above: it is a block
      return { head: result, at: { blockNumber: b.number, blockHash: b.hash }, outs };
    }
    await pause(wait, s.signal);
  }
}

/**
 * Send `requests`, each of which names block `pin` itself, with the pin guard (above): in batches of the endpoint's
 * maxBatch less the guard's entry, each carrying its own guard first. If any batch is refused, every outcome is that
 * refusal and no later batch is sent: the answers are all at the pin, or none is used.
 */
export async function sendAt(
  s: Session,
  pin: PinRef,
  requests: readonly RpcRequest[],
): Promise<RpcOutcome[]> {
  return (await sendAndBlockAt(s, pin, requests)).outs;
}

/**
 * sendAt, and the pin's block as the guard's own entry answered it (the first batch's eth_getBlockByHash, which named
 * the pin), for a caller that needs a field of the block (planPublication signs its timestamp): undefined when the
 * batch was refused or `requests` is empty.
 */
export async function sendAndBlockAt(
  s: Session,
  pin: PinRef,
  requests: readonly RpcRequest[],
): Promise<{ outs: RpcOutcome[]; block: unknown }> {
  if (requests.length === 0) return { outs: [], block: undefined };
  const p =
    typeof pin === "string"
      ? { blockHash: lower(pin) }
      : { blockHash: lower(pin.blockHash), blockNumber: pin.blockNumber };
  const size = Math.max(1, (s.port.maxBatch ?? requests.length + 1) - 1);
  const out: RpcOutcome[] = [];
  let first: unknown;
  for (let i = 0; i < requests.length; i += size) {
    const r = await guarded(s, p, requests.slice(i, i + size));
    if ("refused" in r) return { outs: requests.map(() => r.refused), block: undefined };
    if (i === 0) first = r.block;
    out.push(...r.outs);
  }
  return { outs: out, block: first };
}

/**
 * @internal The most calls a read helper (callsIn) puts in one callsAt so it is one guarded batch: the endpoint's
 * maxBatch less the guard's entry; with no batch (EIP-1193), 40 at a time, the HTTP default (a bound on concurrency).
 */
export const callsPerBatch = (s: Session): number =>
  s.port.maxBatch === undefined ? DEFAULT_MAX_BATCH : Math.max(1, s.port.maxBatch - 1);

/** The eth_call requests for `calls` at block `pin`. */
const callRequests = (pin: PinRef, calls: readonly CallRequest[]): RpcRequest[] => {
  const blockHash = typeof pin === "string" ? pin : pin.blockHash;
  return calls.map((c) => ({
    method: "eth_call",
    params: [
      { ...(c.to ? { to: c.to } : {}), data: c.data, ...(c.from ? { from: c.from } : {}) },
      { blockHash, requireCanonical: true },
    ],
  }));
};

/** eth_call several requests at one block, guarded (sendAt), as one batch where the transport allows it. */
export async function callsAt(
  s: Session,
  pin: PinRef,
  calls: readonly CallRequest[],
): Promise<RpcOutcome[]> {
  return sendAt(s, pin, callRequests(pin, calls));
}

/** callsAt, and the pin's block as the guard's entry answered it (sendAndBlockAt). */
export function callsAndBlockAt(
  s: Session,
  pin: PinRef,
  calls: readonly CallRequest[],
): Promise<{ outs: RpcOutcome[]; block: unknown }> {
  return sendAndBlockAt(s, pin, callRequests(pin, calls));
}

/** Is `hash` still the canonical block at `number`? */
export async function stillCanonical(
  s: Session,
  number: bigint,
  hash: Hex,
): Promise<Step<boolean>> {
  const b = await getBlock(s, number);
  return b.ok ? { ok: true, value: b.value.hash === hash.toLowerCase() } : b;
}
