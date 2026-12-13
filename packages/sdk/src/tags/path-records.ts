// SPDX-License-Identifier: MIT
// Checked reverse lookup for topicPath and FOLDER backlinks. A cache belongs to one onEndpoint attempt only.
import { type CallRequest, callsAt, callsPerBatch, type PinRef } from "../chain/basis.js";
import type { Basis, Session, Step } from "../chain/pool.js";
import type { RpcOutcome } from "../chain/rpc.js";
import { decodeRecord, type LedgerRecord, recordCall } from "../content/records.js";
import { bytesToHex, type Hex, lower } from "../core/hex.js";
import type { Ctx } from "../files/bytes.js";
import { decodeScalars } from "../names/name.js";
import { badReply } from "./plan.js";
import { checkWord, type TopicId, type TopicTypes } from "./topics.js";

/**
 * @internal callsAt in pieces of the endpoint's own batch size (its `maxBatch` less the pin guard's entry, PM
 * 2026-12-08 and 2026-12-11), each piece one request with its own timeout, so a read of any size is never one deadline
 * for many batches. A provider with no batch (EIP-1193) goes DEFAULT_MAX_BATCH (40) at a time: a bound on concurrent
 * requests, the HTTP default (chain/basis.ts callsPerBatch).
 */
export async function callsIn(
  s: Session,
  blockHash: PinRef,
  calls: readonly CallRequest[],
): Promise<RpcOutcome[]> {
  const size = callsPerBatch(s); // one guarded batch each (chain/basis.ts)
  const out: RpcOutcome[] = [];
  for (let i = 0; i < calls.length; i += size)
    out.push(...(await callsAt(s, blockHash, calls.slice(i, i + size))));
  return out;
}

export const decodeWord = (b: Uint8Array): string | null => {
  const c = checkWord(b);
  return c.ok ? (decodeScalars(b)?.text ?? null) : null;
};

export function placeRecords(s: Session, basis: Basis, ctx: Ctx) {
  const cache = new Map<Hex, LedgerRecord>();
  return async (ids: Hex[]): Promise<Step<LedgerRecord[]>> => {
    const missing = [...new Set(ids)].filter((id) => !cache.has(id));
    ctx.requests += missing.length;
    const outs = await callsIn(
      s,
      basis,
      missing.map((id) => recordCall(ctx.efs.deployment, id)),
    );
    for (const [i, id] of missing.entries()) {
      const r = decodeRecord(id, outs[i]);
      if (!r.ok) return r;
      if (r.value.body && r.value.length !== r.value.body.length) return badReply("record length");
      cache.set(id, r.value);
    }
    return { ok: true, value: ids.map((id) => cache.get(id) as LedgerRecord) };
  };
}

// The caller decides what absence or another Type at the starting id means. Neither is possible below it.
// decodeRecord verifies each id from the Type and exact bytes before either edge is followed.
export async function topicPathAt(
  load: ReturnType<typeof placeRecords>,
  t: TopicTypes,
  first: LedgerRecord,
): Promise<Step<{ words: string[]; ids: TopicId[] }>> {
  const words: string[] = [];
  const ids: TopicId[] = [];
  const seen = new Set<Hex>();
  let node = first;
  for (;;) {
    if (!node.body || seen.has(node.id)) return badReply("a missing or repeated topic");
    seen.add(node.id);
    ids.push(node.id as TopicId);
    const root = node.typeId === t.word;
    let page = node;
    if (!root) {
      if (node.typeId !== t.path || node.body.length !== 64) return badReply("a topic path");
      const parent = lower(bytesToHex(node.body.subarray(0, 32)));
      const word = lower(bytesToHex(node.body.subarray(32)));
      const pair = await load([parent, word]);
      if (!pair.ok) return pair;
      node = pair.value[0] as LedgerRecord;
      page = pair.value[1] as LedgerRecord;
    }
    const text = page.typeId === t.word && page.body ? decodeWord(page.body) : null;
    if (text === null) return badReply("a topic word page");
    words.push(text);
    if (root) return { ok: true, value: { words: words.reverse(), ids: ids.reverse() } };
  }
}
