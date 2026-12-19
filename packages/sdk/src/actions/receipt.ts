// SPDX-License-Identifier: MIT
// Waiting for a receipt: bounded, and only to avoid racing reconcile. The ledger decides the outcome; a receipt is a
// report (ReceiptSeen), kept on the attempt for a page to show, and read to decide only by the nonce rule (send.ts).
import { onEndpoint, type PoolResult, type Step } from "../chain/pool.js";
import type { RpcOutcome } from "../chain/rpc.js";
import type { Efs } from "../client.js";
import { type CallOpts, reason } from "../core/errors.js";
import { type Hex, isTransactionHash, isWord, lower, quantityOf } from "../core/hex.js";
import { setTimer } from "../core/platform.js";
import { changeAttempt, type LockHold, receiptChange } from "./attempt-write.js";
import type { Journal, ReceiptSeen } from "./journal.js";

/**
 * @internal An eth_getTransactionReceipt result as a ReceiptSeen: null is "none" (read now), a receipt with a status of
 * 0x1 or 0x0, a block number and a block hash is "success" or "reverted" at that block only if it names the requested
 * transaction. Anything else is undefined (not a receipt this SDK can read for this transaction).
 */
export function receiptOf(
  result: unknown,
  txHash: Hex,
  now: number = Date.now(),
): ReceiptSeen | undefined {
  if (result === null) return { status: "none", readAt: now };
  const r = result as
    | {
        transactionHash?: unknown;
        status?: unknown;
        blockNumber?: unknown;
        blockHash?: unknown;
      }
    | undefined;
  if (typeof r !== "object" || !r) return undefined;
  if (!isTransactionHash(r.transactionHash) || lower(r.transactionHash) !== lower(txHash))
    return undefined;
  const blockNumber = quantityOf(r.blockNumber);
  if (blockNumber === undefined || !isWord(r.blockHash)) return undefined;
  const blockHash = r.blockHash.toLowerCase() as Hex;
  if (r.status === "0x1") return { status: "success", at: { blockNumber, blockHash } };
  if (r.status === "0x0") return { status: "reverted", at: { blockNumber, blockHash } };
  return undefined;
}

/**
 * Wait (bounded) until a transaction has a receipt, and return the last receipt seen: "success" or "reverted" once it
 * is mined, "none" when the wait ran out without one, undefined when no read was answered (or the answer was not a
 * receipt). Reconcile decides the outcome; this only avoids racing it.
 */
export async function waitForReceipt(
  efs: Efs,
  txHash: Hex,
  o: CallOpts = {},
  timeoutMs = 60_000,
): Promise<ReceiptSeen | undefined> {
  if (!isTransactionHash(txHash)) return undefined;
  const started = Date.now();
  const port = efs._internal.pool.ports[0];
  if (!port) return undefined;
  let seen: ReceiptSeen | undefined;
  while (Date.now() - started < timeoutMs) {
    const [out] = await port.send([{ method: "eth_getTransactionReceipt", params: [txHash] }], {
      timeoutMs: 5000,
      ...(o.signal ? { signal: o.signal } : {}),
    });
    if (out?.ok) {
      const r = receiptOf(out.result, txHash);
      if (r?.status !== "none") return r;
      seen = r;
    }
    await new Promise<void>((r) => {
      setTimer(r, 250);
    });
  }
  return seen;
}

const badRead = (detail: string) => ({
  ok: false as const,
  retryElsewhere: true,
  reason: reason("RPC_ERROR", "transient", detail),
});

const invalidRequest = () => ({
  ok: false as const,
  reason: reason("RPC_ERROR", "transient", "eth_getTransactionReceipt: unusable transaction hash"),
  attempts: [],
});

/** Reject the whole read if any position isn't the requested transaction's receipt or an explicit null. */
function receiptsOf(outs: readonly RpcOutcome[], hashes: readonly Hex[]): Step<ReceiptSeen[]> {
  if (outs.length !== hashes.length) return badRead("eth_getTransactionReceipt: answers missing");
  const now = Date.now();
  const seen: ReceiptSeen[] = [];
  for (const [index, hash] of hashes.entries()) {
    const out = outs[index];
    if (!out) return badRead("eth_getTransactionReceipt: answer missing");
    if (!out.ok) return { ok: false, retryElsewhere: true, reason: out.reason };
    const r = receiptOf(out.result, hash, now);
    if (!r) return badRead("eth_getTransactionReceipt answered no matching receipt");
    seen.push(r);
  }
  return { ok: true, value: seen };
}

/**
 * @internal The receipts of `hashes`, in order, from one endpoint in one batched request (failing over as any read).
 * An endpoint whose answer is not a receipt (receiptOf) moves the read on.
 */
export function readReceipts(
  efs: Efs,
  hashes: readonly Hex[],
  o: CallOpts = {},
): Promise<PoolResult<ReceiptSeen[]>> {
  if (!hashes.every(isTransactionHash)) return Promise.resolve(invalidRequest());
  return onEndpoint(
    efs._internal.pool,
    async (s) => {
      const outs = await s.send(
        hashes.map((h) => ({ method: "eth_getTransactionReceipt", params: [h] })),
      );
      return receiptsOf(outs, hashes);
    },
    o,
  );
}

/**
 * @internal Keep `seen` on the attempt `planId` as its last receipt, when it is still the attempt that hash was read
 * for (the same txHash), still on its way (SUBMISSION_POSSIBLE or SUBMITTED) and not discarded (receiptChange), read
 * again under the account's lock: `hold` says whether the caller holds it (the nonce rule, inside a send) or this takes
 * it. Nothing else on the record changes. A report only: BUSY or a record that moved on writes nothing.
 */
export async function noteReceipt(
  journal: Journal,
  planId: Hex,
  txHash: Hex,
  seen: ReceiptSeen | undefined,
  hold: LockHold,
): Promise<"BUSY" | undefined> {
  if (!seen || !isTransactionHash(txHash)) return undefined;
  // BUSY: the account's lock was held past the wait (nothing written). The caller stops its pass there (issue 86).
  const got = await changeAttempt(journal, planId, undefined, hold, receiptChange(txHash, seen));
  return got.status === "BUSY" ? "BUSY" : undefined;
}

/**
 * @internal The nonce rule's one read: the receipts of `hashes`, in order, and the latest block's timestamp (the
 * chain's clock), from one endpoint in one batched request (failing over as any read). With no hashes, the block
 * alone.
 */
export function readReceiptsAt(
  efs: Efs,
  hashes: readonly Hex[],
  o: CallOpts = {},
): Promise<PoolResult<{ receipts: ReceiptSeen[]; headTimestamp: bigint }>> {
  if (!hashes.every(isTransactionHash)) return Promise.resolve(invalidRequest());
  return onEndpoint(
    efs._internal.pool,
    async (s) => {
      const outs = await s.send([
        ...hashes.map((h) => ({ method: "eth_getTransactionReceipt", params: [h] })),
        { method: "eth_getBlockByNumber", params: ["latest", false] },
      ]);
      if (outs.length !== hashes.length + 1) return badRead("the receipts read: answers missing");
      const receipts = receiptsOf(outs.slice(0, hashes.length), hashes);
      if (!receipts.ok) return receipts;
      const head = outs[hashes.length];
      if (!head) return badRead("eth_getBlockByNumber: no answer");
      if (!head.ok) return { ok: false, retryElsewhere: true, reason: head.reason };
      const headTimestamp = quantityOf((head.result as { timestamp?: unknown } | null)?.timestamp);
      if (headTimestamp === undefined) return badRead("eth_getBlockByNumber answered no timestamp");
      return { ok: true, value: { receipts: receipts.value, headTimestamp } };
    },
    o,
  );
}
