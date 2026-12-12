// SPDX-License-Identifier: MIT
// The estimate gate's head in unit doubles: estimate() sends eth_getBlockByNumber("latest") and eth_estimateGas in one
// batch, and uses the estimate only when that head is at or above the plan's basis (actions/send.ts
// estimate, and chain/basis.ts headRefusal). A double answers the head as `HEAD`, the block a plan built with `BASIS` was planned at.
import type { Hex } from "../src/core/hex.ts";

export const HEAD_HASH = `0x${"4e".repeat(32)}` as Hex;
/** A plan's basis: block 16, HEAD_HASH. */
export const BASIS = { chainId: 1, blockNumber: 16n, blockHash: HEAD_HASH };
/** The head a double answers eth_getBlockByNumber with: the basis block. */
export const HEAD = { number: "0x10", hash: HEAD_HASH };

type Req = { id: number; method: string; params?: unknown[] };
/**
 * The reply text for a request body (one request or a batch), in the body's shape: eth_getBlockByNumber answered with
 * `head` (default HEAD), every other request by `answer` (a { result } or { error } to spread into the reply).
 */
export function replies(
  body: string,
  answer: (req: Req) => object,
  head: object | null = HEAD,
): string {
  const parsed = JSON.parse(body) as Req | Req[];
  const reqs = Array.isArray(parsed) ? parsed : [parsed];
  const out = reqs.map((r) => ({
    jsonrpc: "2.0",
    id: r.id,
    ...(r.method === "eth_getBlockByNumber" ? { result: head } : answer(r)),
  }));
  return JSON.stringify(Array.isArray(parsed) ? out : out[0]);
}

/** The methods of a request body, in order. */
export const methodsOf = (body: string): string[] => {
  const parsed = JSON.parse(body) as Req | Req[];
  return (Array.isArray(parsed) ? parsed : [parsed]).map((r) => r.method);
};
