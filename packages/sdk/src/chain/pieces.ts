// SPDX-License-Identifier: MIT
// Many calls at one block, each with an outcome of its own. One reply too big or too slow for an endpoint fails its whole
// request: if the endpoint still answers, the request is made again in smaller pieces, down to single calls; if it
// doesn't, nothing more is sent to it.
import { type CallRequest, callsAt, callsPerBatch } from "./basis.js";
import type { Basis, Session } from "./pool.js";
import type { RpcOutcome } from "./rpc.js";

/** The one outcome that every call of a request shares when the request itself failed, not a call in it. */
const wholeFailure = (outs: readonly RpcOutcome[]) => {
  const [x] = outs;
  return x?.ok === false && x.kind === "transport" && outs.every((y) => y === x) ? x : undefined;
};

/** How many pieces a failed request is made again in. */
const PIECES = 6;

/**
 * @internal Makes calls at one block on one endpoint, an outcome for each in order. `ctx.requests` counts them. After
 * the endpoint stops answering it sends nothing more.
 */
export function inPieces(
  s: Session,
  basis: Basis,
  ctx: { requests: number },
): (calls: readonly CallRequest[]) => Promise<RpcOutcome[]> {
  let gone: RpcOutcome | undefined;
  const send = async (calls: readonly CallRequest[]): Promise<RpcOutcome[]> => {
    if (gone) return calls.map(() => gone as RpcOutcome);
    ctx.requests += calls.length;
    const outs = await callsAt(s, basis, calls);
    const failed = wholeFailure(outs);
    if (!failed) return outs;
    // Not answered: too much for one request, or an endpoint that is down? Anything else said to the whole request (a
    // rate limit, a block it doesn't hold) goes for smaller ones too.
    if (failed.reason.code !== "RPC_UNAVAILABLE" || !(await s.request("eth_chainId", [])).ok)
      gone = failed;
    return gone || calls.length === 1 ? outs : cut(calls, Math.ceil(calls.length / PIECES));
  };
  const cut = async (calls: readonly CallRequest[], size: number): Promise<RpcOutcome[]> => {
    const out: RpcOutcome[] = [];
    for (let i = 0; i < calls.length; i += size)
      out.push(...(await send(calls.slice(i, i + size))));
    return out;
  };
  return (calls) => cut(calls, callsPerBatch(s));
}
