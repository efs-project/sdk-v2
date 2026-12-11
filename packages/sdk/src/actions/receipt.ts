// SPDX-License-Identifier: MIT
// Waiting for a receipt: bounded, and only to avoid racing reconcile. The ledger decides the outcome; a receipt is a
// report (ReceiptSeen), kept on the attempt for a page to show, and read to decide only by the nonce rule (send.ts).
import { onEndpoint, type PoolResult } from "../chain/pool.js";
import type { Efs } from "../client.js";
import { type CallOpts, reason } from "../core/errors.js";
import { type Hex, isWord, quantityOf } from "../core/hex.js";
import { setTimer } from "../core/platform.js";
import type { Journal, ReceiptSeen } from "./journal.js";

/**
 * @internal An eth_getTransactionReceipt result as a ReceiptSeen: null is "none" (read now), a receipt with a status of
 * 0x1 or 0x0, a block number and a block hash is "success" or "reverted" at that block. Anything else is undefined
 * (not a receipt this SDK can read).
 */
export function receiptOf(result: unknown, now: number = Date.now()): ReceiptSeen | undefined {
  if (result === null) return { status: "none", readAt: now };
  const r = result as { status?: unknown; blockNumber?: unknown; blockHash?: unknown } | undefined;
  if (typeof r !== "object" || !r) return undefined;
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
  const started = Date.now();
  const port = efs._internal.pool.ports[0];
  if (!port) return undefined;
  let seen: ReceiptSeen | undefined;
  while (Date.now() - started < timeoutMs) {
    const [out] = await port.send([{ method: "eth_getTransactionReceipt", params: [txHash] }], {
      timeoutMs: 5000,
      ...(o.signal ? { signal: o.signal } : {}),
    });
    if (out?.ok && out.result) return receiptOf(out.result);
    if (out?.ok) seen = receiptOf(null);
    await new Promise<void>((r) => {
      setTimer(r, 250);
    });
  }
  return seen;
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
  return onEndpoint(
    efs._internal.pool,
    async (s) => {
      const outs = await s.send(
        hashes.map((h) => ({ method: "eth_getTransactionReceipt", params: [h] })),
      );
      const now = Date.now();
      const seen: ReceiptSeen[] = [];
      for (const out of outs) {
        if (!out?.ok) return { ok: false, retryElsewhere: true, reason: out.reason };
        const r = receiptOf(out.result, now);
        if (!r)
          return {
            ok: false,
            retryElsewhere: true,
            reason: reason(
              "RPC_ERROR",
              "transient",
              "eth_getTransactionReceipt answered no receipt",
            ),
          };
        seen.push(r);
      }
      if (seen.length !== hashes.length)
        return {
          ok: false,
          retryElsewhere: true,
          reason: reason("RPC_ERROR", "transient", "eth_getTransactionReceipt: answers missing"),
        };
      return { ok: true, value: seen };
    },
    o,
  );
}

/**
 * @internal Keep `seen` on the attempt `planId` as its last receipt, when it is still the attempt that hash was read
 * for (the same txHash) and still on its way (SUBMISSION_POSSIBLE or SUBMITTED). Nothing else on the record changes.
 */
export async function noteReceipt(
  journal: Pick<Journal, "get" | "put">,
  planId: Hex,
  txHash: Hex,
  seen: ReceiptSeen | undefined,
): Promise<void> {
  if (!seen) return;
  const r = await journal.get(planId);
  if (!r || r.txHash?.toLowerCase() !== txHash.toLowerCase()) return;
  if (r.stage !== "SUBMISSION_POSSIBLE" && r.stage !== "SUBMITTED") return;
  await journal.put({ ...r, receipt: { ...seen, txHash: r.txHash } });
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
  return onEndpoint(
    efs._internal.pool,
    async (s) => {
      const outs = await s.send([
        ...hashes.map((h) => ({ method: "eth_getTransactionReceipt", params: [h] })),
        { method: "eth_getBlockByNumber", params: ["latest", false] },
      ]);
      const now = Date.now();
      const bad = (detail: string) => ({
        ok: false as const,
        retryElsewhere: true,
        reason: reason("RPC_ERROR", "transient", detail),
      });
      if (outs.length !== hashes.length + 1) return bad("the receipts read: answers missing");
      const receipts: ReceiptSeen[] = [];
      for (const out of outs.slice(0, hashes.length)) {
        if (!out?.ok) return { ok: false, retryElsewhere: true, reason: out.reason };
        const r = receiptOf(out.result, now);
        if (!r) return bad("eth_getTransactionReceipt answered no receipt");
        receipts.push(r);
      }
      const head = outs[hashes.length];
      if (!head) return bad("eth_getBlockByNumber: no answer");
      if (!head.ok) return { ok: false, retryElsewhere: true, reason: head.reason };
      const headTimestamp = quantityOf((head.result as { timestamp?: unknown } | null)?.timestamp);
      if (headTimestamp === undefined) return bad("eth_getBlockByNumber answered no timestamp");
      return { ok: true, value: { receipts, headTimestamp } };
    },
    o,
  );
}
