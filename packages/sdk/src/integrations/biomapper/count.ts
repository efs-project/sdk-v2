// SPDX-License-Identifier: MIT
// A poll counted on another chain (PM 2026-12-08): the library stays on the EFS chain, and the counter, its gate and
// Biomapper are read and voted on the chain the poll file names (`count.chainId`), through a reader for that chain.
// The EFS client never reads another chain on its own: without a reader for the count chain a poll is OTHER_CHAIN.
//
// A reader has its own endpoints, each checked for its chain id before any read (as the client's are), and its own
// "latest" block, so a poll's label and tally are read at one block of the count chain. The poll file, its choices and
// its author are still read on the EFS chain, at the EFS basis: an open counted elsewhere carries both bases.
import { getBlock } from "../../chain/basis.js";
import { atLeastOf, waitOnBehind } from "../../chain/floor.js";
import {
  type Attempt,
  type Basis,
  createPool,
  onEndpoint,
  type Pool,
  type Session,
  type Step,
} from "../../chain/pool.js";
import { type FetchLike, type RpcEndpoint, toPort } from "../../chain/rpc.js";
import type { Efs } from "../../client.js";
import {
  type CallOpts,
  EfsFault,
  misuse,
  type Reason,
  reason,
  throwIfAborted,
} from "../../core/errors.js";
import type { Evidence } from "../../deployment/pin.js";
import { biomapperChain } from "./chains.js";

/** A reader for the chain a poll is counted on. Make one with createCountReader; pass it to the poll calls. */
export interface CountReader {
  readonly kind: "biomapper.countReader";
  /** The chain it reads; every endpoint is checked to serve it. */
  readonly chainId: number;
  /**
   * The chain's fixed base fee per gas, when it has one (Humanode's is fixed): a vote's fee is then never doubled for
   * headroom. From the config, else the chain's entry in BIOMAPPER_CHAINS, else none.
   */
  readonly fixedBaseFee?: bigint;
}

export interface CountReaderConfig {
  chainId: number;
  /** That chain's endpoints, tried in order; each is checked for `chainId` before it is read. */
  rpcs: readonly RpcEndpoint[];
  /** Per-read timeout (default 10 s, as the client's). */
  timeoutMs?: number;
  /** The chain's fixed base fee per gas, in wei (default: the chain's BIOMAPPER_CHAINS entry, if it names one). */
  fixedBaseFee?: bigint;
  fetch?: FetchLike;
}

const pools = new WeakMap<CountReader, Pool>();

/**
 * The chain a poll is counted on, named where this SDK lists it (BIOMAPPER_CHAINS), so a page can say "Counted on
 * Humanode" as a plain fact. `name` is absent for a chain the SDK does not list.
 */
export interface CountChain {
  chainId: number;
  name?: string;
}

/** @internal The count chain of a poll counted on `chainId`, with its name when listed. */
export function countChainOf(chainId: number): CountChain {
  const name = biomapperChain(chainId)?.name;
  return name === undefined ? { chainId } : { chainId, name };
}

/** A reader for the chain a poll is counted on (its own endpoints, never the client's). */
export function createCountReader(config: CountReaderConfig): CountReader {
  const chainId = config?.chainId;
  if (!Number.isSafeInteger(chainId) || chainId < 1)
    throw misuse("createCountReader: chainId is a positive whole number");
  if (!Array.isArray(config.rpcs) || config.rpcs.length === 0)
    throw misuse("createCountReader: at least one RPC endpoint for the count chain");
  if (
    config.fixedBaseFee !== undefined &&
    (typeof config.fixedBaseFee !== "bigint" || config.fixedBaseFee < 0n)
  )
    throw misuse("createCountReader: fixedBaseFee is a bigint in wei");
  // A wallet as a count endpoint could switch chains after its one chain check, and every later read would go to
  // the chain it switched to under the count chain's name: a reader takes URLs only.
  if (config.rpcs.some((e) => typeof e === "object" && e !== null && "provider" in e))
    throw misuse(
      "createCountReader: endpoints are URLs (a wallet can switch chains under a reader; send the vote through it instead)",
    );
  let ports: ReturnType<typeof toPort>[];
  try {
    ports = config.rpcs.map((e) => toPort(e, config.fetch ? { fetch: config.fetch } : {}));
  } catch (e) {
    throw e instanceof EfsFault ? e : misuse(`createCountReader: ${(e as Error)?.message ?? e}`);
  }
  const fixedBaseFee = config.fixedBaseFee ?? biomapperChain(chainId)?.fixedBaseFee;
  const reader: CountReader = Object.freeze({
    kind: "biomapper.countReader" as const,
    chainId,
    ...(fixedBaseFee !== undefined ? { fixedBaseFee } : {}),
  });
  pools.set(reader, createPool(chainId, ports, config.timeoutMs ?? 10_000));
  return reader;
}

/** @internal Where a poll's counter is read and voted on: the client's own chain, or a reader's. */
export interface CountSide {
  chainId: number;
  pool: Pool;
  /**
   * Whether the chain's base fee is fixed at a block whose base fee is `baseFee` (then it is never doubled for
   * headroom). The client's own chain: its deployment document's word, as for every other send. A reader's: only when
   * the block shows the fee the reader states (its config, else BIOMAPPER_CHAINS): a stated fee the block does not
   * show is not trusted, and the vote is priced as on any chain whose fee moves.
   */
  fixedFeeAt(baseFee: bigint): boolean;
  /** Another chain than the client's (then its basis is pinned to the count reader's own latest block). */
  other: boolean;
  latest(
    o: CallOpts,
  ): Promise<
    | { ok: true; basis: Basis; evidence: Evidence }
    | { ok: false; reason: Reason; evidence: Evidence }
  >;
}

/**
 * @internal The side a poll counted on `chainId` is read on. The client's own chain: its pool and its pinned basis
 * (a reader for it is MISUSE: the client reads its own chain). Another chain: the reader for it, or null with none.
 * A reader for any other chain is MISUSE, never ignored.
 */
export function countSide(
  efs: Efs,
  chainId: number,
  reader: CountReader | undefined,
  what: string,
): CountSide | null {
  if (reader !== undefined) {
    const pool = reader?.kind === "biomapper.countReader" ? pools.get(reader) : undefined;
    if (!pool) throw misuse(`${what}: count is a reader createCountReader made`);
    if (reader.chainId === efs.deployment.chainId)
      throw misuse(
        `${what}: the reader is for chain ${reader.chainId}, the client's own: the client reads its own chain, pass no reader`,
      );
    if (reader.chainId !== chainId)
      throw misuse(
        `${what}: the reader is for chain ${reader.chainId}, the poll is counted on chain ${chainId}`,
      );
  }
  if (chainId === efs.deployment.chainId) {
    const fixedFee = efs.deployment.chain?.fixedBaseFee !== undefined;
    return {
      chainId,
      pool: efs._internal.pool,
      fixedFeeAt: () => fixedFee,
      other: false,
      async latest(o) {
        const pin = await efs.at("latest", o);
        if (pin.status !== "VERIFIED")
          return {
            ok: false,
            reason:
              pin.status === "UNKNOWN" ? pin.reason : reason("NOT_VERIFIED_DEPLOYMENT", "never"),
            evidence: pin.evidence,
          };
        return { ok: true, basis: pin.basis, evidence: pin.evidence };
      },
    };
  }
  if (!reader) return null;
  const pool = pools.get(reader) as Pool;
  return {
    chainId,
    pool,
    fixedFeeAt: (baseFee) => reader.fixedBaseFee !== undefined && baseFee === reader.fixedBaseFee,
    other: true,
    latest: (o) => latestCountBasis(pool, o),
  };
}

/** A count reader pins a head, not an EFS deployment: only this reader's latest floor and the caller's bound apply. */
async function latestCountBasis(pool: Pool, o: CallOpts): ReturnType<CountSide["latest"]> {
  const { floor } = pool;
  const atLeast = atLeastOf(o);
  const need = () => {
    const own = floor.need("latest");
    return !atLeast || (own && own.blockNumber >= atLeast.blockNumber) ? own : atLeast;
  };
  let requests = 0;
  const step = async (s: Session): Promise<Step<Basis>> => {
    requests++;
    const block = await getBlock(s, "latest");
    if (!block.ok) return block;
    const b = block.value;
    const behind = (): Step<never> | null => {
      const bound = need();
      if (!bound || b.number >= bound.blockNumber) return null;
      return {
        ok: false,
        retryElsewhere: true,
        reason: {
          ...reason(
            "BEHIND",
            "transient",
            `count-chain endpoint offered block ${b.number} below ${bound.blockNumber}`,
          ),
          floor: { ...bound },
          served: [{ endpoint: s.port.label, blockNumber: b.number }],
        },
      };
    };
    const before = behind();
    if (before) return before;
    let reorgedSince: Basis["reorgedSince"];
    if (atLeast?.blockHash) {
      let hash = b.hash;
      if (b.number !== atLeast.blockNumber) {
        const key = `${pool.ports.indexOf(s.port)}:${b.hash}:${atLeast.blockNumber}`;
        const seen = floor.hashAt(key);
        if (seen) hash = seen;
        else {
          requests++;
          const h = await getBlock(s, atLeast.blockNumber);
          if (!h.ok) return h;
          if (h.value.number !== atLeast.blockNumber)
            return {
              ok: false,
              retryElsewhere: true,
              reason: reason(
                "RPC_ERROR",
                "transient",
                `count-chain endpoint returned block ${h.value.number} for height ${atLeast.blockNumber}`,
              ),
            };
          hash = h.value.hash;
          floor.rememberHash(key, hash);
          const after = behind(); // A concurrent pin can raise the floor during the historical hash lookup.
          if (after) return after;
        }
      }
      if (hash !== atLeast.blockHash)
        reorgedSince = { blockNumber: atLeast.blockNumber, blockHash: atLeast.blockHash };
    }
    throwIfAborted(s.signal);
    const basis: Basis = {
      chainId: pool.chainId,
      blockNumber: b.number,
      blockHash: b.hash,
      timestamp: b.timestamp,
      executionSet: "0x",
      endpoint: s.port.label,
      ...(reorgedSince ? { reorgedSince } : {}),
    };
    // Keep accepting and raising synchronous: another pin must not serve below an already accepted head.
    floor.raise("latest", basis);
    return { ok: true, value: basis };
  };

  const started = Date.now();
  const attempts: Attempt[] = [];
  for (let round = 0; ; round++) {
    const r = await onEndpoint(pool, step, o);
    attempts.push(...r.attempts);
    const evidence = { attempts, requests };
    if (r.ok) return { ok: true, basis: r.value, evidence };
    // Poll only when all endpoints said BEHIND; don't characterize an unavailable or malformed reply as lag.
    const other = r.attempts.findLast((a) => a.reason?.code !== "BEHIND");
    if (other) return { ok: false, reason: other.reason ?? r.reason, evidence };
    const wait = waitOnBehind(started, round, floor.behindWaitMs, o);
    if (!wait)
      return {
        ok: false,
        reason: {
          ...r.reason,
          detail: `every count-chain endpoint is behind block ${r.reason.floor?.blockNumber}; retry`,
          served: r.attempts.flatMap((a) => a.reason?.served ?? []),
        },
        evidence,
      };
    await wait;
  }
}

/** @internal A basis given for a read on `side` (another read's) is on that side's chain, else MISUSE. */
export function basisOn(side: CountSide, basis: Basis, what: string): Basis {
  if (basis.chainId !== side.chainId)
    throw misuse(
      `${what}: basis is on chain ${basis.chainId}, the poll is counted on chain ${side.chainId}`,
    );
  return basis;
}

/**
 * @internal The side an opened poll is tallied and voted on. A poll counted on another chain needs a reader for that
 * chain (`count`): without one it is MISUSE here, as openPoll would have said OTHER_CHAIN.
 */
export function sideOf(
  efs: Efs,
  chainId: number,
  count: CountReader | undefined,
  what: string,
): CountSide {
  const side = countSide(efs, chainId, count, what);
  if (!side)
    throw misuse(
      `${what}: the poll is counted on chain ${chainId}, not the client's ${efs.deployment.chainId}: pass count, a reader for chain ${chainId} (createCountReader)`,
    );
  return side;
}

/** @internal The basis for a read on `side`: the one given (on that chain, else MISUSE), or the side's latest. */
export function basisAt(
  side: CountSide,
  o: { basis?: Basis | undefined } & CallOpts,
  what: string,
): ReturnType<CountSide["latest"]> {
  if (o.basis)
    return Promise.resolve({
      ok: true as const,
      basis: basisOn(side, o.basis, what),
      evidence: { attempts: [], requests: 0 },
    });
  return side.latest(o);
}
