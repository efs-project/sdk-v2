// SPDX-License-Identifier: MIT
// Several publications under one wallet approval (EIP-5792 wallet_sendCalls), used for the parts of one split save.
// The same exactly-once rules as sendPlan: under the account's submission lock, every part's journal record is
// re-read (a part already attempted is never sent again) and written SUBMISSION_POSSIBLE before the one request
// that might broadcast. The ledger, not the wallet's status report, decides each part (reconcileAttempt).
import { decodeFunctionResult, encodeFunctionData } from "viem";
import { callsAt, type NamedHead } from "../chain/basis.js";
import { onEndpoint } from "../chain/pool.js";
import type { Eip1193Like } from "../chain/rpc.js";
import type { Efs } from "../client.js";
import { type CallOpts, EfsFault, type Reason, type RevertInfo, reason } from "../core/errors.js";
import { type Hex, lower, type PrincipalId } from "../core/hex.js";
import { setTimer } from "../core/platform.js";
import { decodeHeadSnapshots, headSnapshotsCall, snapshotChunk } from "../files/guardheads.js";
import { ledgerAbi } from "../generated/abis.js";
import { ACTION } from "../generated/constants.js";
import { positionKey } from "../protocol/keys.js";
import { advisoryChanged, advisoryFrom, checkReviewed, unreviewed } from "./advisory.js";
import { ownWrite } from "./attempt-write.js";
import { planGasLimit } from "./gaslimit.js";
import { EMPTY_GUARD, headsOfGuardBytes } from "./guard.js";
import {
  type AttemptRecord,
  type AttemptStage,
  isOtherScopes,
  type Journal,
  journalScope,
  lockKey,
  notExclusive,
  notExclusiveReason,
  planIdTaken,
  rawJournal,
} from "./journal.js";
import { checkPlan } from "./plan.js";
import { scheduleCheck } from "./schedule.js";
import {
  classifyWalletError,
  contentTypesOf,
  estimate,
  expiryRefusal,
  fundsRefusal,
  guardBuiltWrong,
  inFlightTwin,
  noEstimate,
  nonceHolds,
  nonceReason,
  notify,
  type SendOpts,
  twinReason,
  txGasCapOf,
  walletMismatch,
} from "./send.js";
import { batchesOn } from "./split.js";
import type { Plan } from "./types.js";

export type BatchSendResult =
  | { kind: "efs.sendBatch"; status: "SUBMITTED"; batchId: string; atomic: boolean }
  /** `walletCode`: the wallet's EIP-1193 / EIP-5792 error code, when the wallet itself answered with an error. */
  | { kind: "efs.sendBatch"; status: "NOT_SENT" | "AMBIGUOUS"; reason: Reason; walletCode?: number }
  | { kind: "efs.sendBatch"; status: "STALE"; reasons: readonly string[]; revert?: RevertInfo }
  | { kind: "efs.sendBatch"; status: "BUSY" };

const stamp = (r: AttemptRecord, stage: AttemptStage, detail?: string): AttemptRecord => ({
  ...r,
  stage,
  history: [...r.history, { stage, at: Date.now(), ...(detail ? { detail } : {}) }],
});
const bestEffort = async (w: Promise<void>): Promise<void> => {
  try {
    await w;
  } catch {
    // the SUBMISSION_POSSIBLE record already covers this: a re-send answers AMBIGUOUS, reconcile settles it
  }
};

/** Whether the wallet can run calls atomically on this chain (EIP-5792 wallet_getCapabilities). Never prompts. */
export async function atomicBatchSupport(
  provider: Eip1193Like,
  account: Hex,
  chainId: number,
): Promise<boolean> {
  const id = `0x${chainId.toString(16)}`;
  try {
    const caps = (await provider.request({
      method: "wallet_getCapabilities",
      params: [account, [id]],
    })) as Record<string, { atomic?: { status?: string } } | undefined>;
    const status = caps?.[id]?.atomic?.status;
    return status === "supported" || status === "ready";
  } catch {
    return false; // no EIP-5792: the caller sends part by part
  }
}

/**
 * @internal Whether a save may put its parts in one EIP-5792 request: the wallet runs calls atomically
 * (atomicBatchSupport) and the chain's base fee is not fixed. wallet_sendCalls carries no fee fields, so the wallet
 * prices each call itself, from eth_feeHistory, which underprices a fixed-fee chain (Humanode's predicts 625,000
 * gwei against a fixed 715,000). There every part goes through eth_sendTransaction with the latest block's base fee
 * plus the node's tip (send.ts), and the wallet is never asked for its capabilities.
 */
export async function mayBatch(efs: Efs, provider: Eip1193Like, account: Hex): Promise<boolean> {
  if (!batchesOn(efs.deployment)) return false;
  return atomicBatchSupport(provider, account, efs.deployment.chainId);
}

/**
 * The heads these plans rest on, each once, by whose they are: what each has to be. Or why they can't go in one request:
 *   - a guard that can't be read says nothing of what its plan rests on (none at all is nothing to look at);
 *   - a head an earlier plan writes and a later one guards is no longer what the later one expects once the first landed.
 *     A planner's own parts of that kind go one by one (packBatches: `afterMark`), so only an app's own can be such;
 *   - the ledger takes an account's publications by number, one after the other: a plan that isn't the next could only fail.
 */
function headsOf(plans: readonly Plan[]): Map<PrincipalId, Map<Hex, Hex[]>> | Reason {
  const written = new Set<string>();
  const want = new Map<PrincipalId, Map<Hex, Hex[]>>();
  for (const [i, p] of plans.entries()) {
    if (p.nonce !== (plans[0] as Plan).nonce + BigInt(i))
      return reason(
        "INVALID",
        "never",
        "these parts don't follow one another in the account's own order, so one could only fail: plan them together",
      );
    const guard = p.guard ?? EMPTY_GUARD;
    const heads = guard === EMPTY_GUARD ? [] : headsOfGuardBytes(guard);
    if (heads === null)
      return reason("RECORD_DAMAGED", "never", "a part's guard can't be read: nothing was sent");
    for (const h of heads) {
      const [who, at] = [lower(h.principal) as PrincipalId, lower(h.position)];
      if (written.has(`${who}:${at}`))
        return reason(
          "INVALID",
          "never",
          "a part rests on something an earlier part changes, so it could only fail: send them one at a time",
        );
      const of = want.get(who) ?? new Map<Hex, Hex[]>();
      const [expected, before = []] = [lower(h.expected), of.get(at)];
      want.set(who, of.set(at, before.includes(expected) ? before : [...before, expected]));
    }
    for (const a of p.actions)
      if (a.kind === ACTION.BIND || a.kind === ACTION.UNBIND || a.kind === ACTION.RELEASE)
        written.add(`${lower(p.principal)}:${lower(positionKey(a.purpose, a.subject, a.role))}`);
  }
  return want;
}

/**
 * Whether everything these plans rest on is as they have it, at one block now, none of `named` later than it. The wallet gets
 * all of the plans at once, and only the first can be estimated: a head that only a later one rests on is seen here or not at
 * all. `named`: every block a server named for that estimate. An endpoint still below one of them would answer for a state
 * already left behind, so another is asked; and where another block took the place of one, nothing is said (as far as one
 * address with several servers behind it can tell: what counts is that all of this is read at one block).
 *
 * What it covers, of all that can make a part fail:
 *   - the account's own entries, by its next number there: only its own publications change them. So it is read for parts
 *     without a guard as well;
 *   - another author's entries, by the guards;
 *   - the contracts, by the execution set the pin found.
 * Not covered: that something another account registered or created still exists (LIMITATIONS.md, "A batch's last look").
 */
async function guardsHold(
  efs: Efs,
  plans: readonly Plan[],
  want: Map<PrincipalId, Map<Hex, Hex[]>>,
  named: readonly NamedHead[],
  o: CallOpts,
): Promise<{ ok: true; value: boolean } | { ok: false; reason: Reason }> {
  const d = efs.deployment;
  const size = snapshotChunk(d, 1);
  const asks: { who: PrincipalId; heads: [Hex, Hex[]][] }[] = [];
  for (const [who, heads] of want) {
    const all = [...heads];
    for (let i = 0; i < all.length; i += size) asks.push({ who, heads: all.slice(i, i + size) });
  }
  const { principal, nonce } = plans[0] as Plan;
  const pin = await efs._internal.pinPast([...named], o); // a bound of the caller's holds as well
  if (pin.status !== "VERIFIED")
    return {
      ok: false,
      reason: pin.status === "UNKNOWN" ? pin.reason : reason("NOT_VERIFIED_DEPLOYMENT", "never"),
    };
  if (plans.some((p) => lower(p.executionSet) !== pin.basis.executionSet))
    return { ok: true, value: false };
  const r = await onEndpoint<boolean>(
    efs._internal.pool,
    async (s) => {
      const [next, ...outs] = await callsAt(s, pin.basis, [
        {
          to: d.ledger,
          data: encodeFunctionData({ abi: ledgerAbi, functionName: "nonceOf", args: [principal] }),
        },
        ...asks.map((x) =>
          headSnapshotsCall(
            d,
            [x.who],
            x.heads.map(([at]) => at),
          ),
        ),
      ]);
      if (!next?.ok)
        return {
          ok: false,
          retryElsewhere: true,
          reason: next?.reason ?? reason("RPC_UNAVAILABLE", "transient"),
        };
      let holds: boolean;
      try {
        const data = next.result as Hex;
        const [now] = decodeFunctionResult({ abi: ledgerAbi, functionName: "nonceOf", data });
        holds = now === nonce;
      } catch {
        return {
          ok: false,
          retryElsewhere: true,
          reason: reason("RPC_ERROR", "transient", "nonceOf did not decode"),
        };
      }
      for (const [i, x] of asks.entries()) {
        const now = decodeHeadSnapshots(outs[i], x.heads.length);
        if (!now.ok) return now;
        if (x.heads.some(([, e], k) => e.some((y) => y !== lower(now.value.snapshots[k] as Hex))))
          holds = false;
      }
      return { ok: true, value: holds };
    },
    o,
  );
  return r.ok ? { ok: true, value: r.value } : { ok: false, reason: r.reason };
}

export async function sendPlansAsBatch(
  efs: Efs,
  journal: Journal,
  provider: Eip1193Like,
  plans: readonly Plan[],
  o: SendOpts = {},
): Promise<BatchSendResult> {
  const first = plans[0];
  if (!first) throw new EfsFault("MISUSE", "sendPlansAsBatch needs at least one plan");
  // A store this journal's lock can't guard takes no paid step (nothing journaled, no wallet).
  if (notExclusive(journal))
    return { kind: "efs.sendBatch", status: "NOT_SENT", reason: notExclusiveReason() };
  if (plans.some((p) => lockKey(p) !== lockKey(first)))
    throw new EfsFault("MISUSE", "a batch holds plans of one account on one deployment");
  // A save never batches here (mayBatch); a caller that gets past it is refused before anything is read or sent.
  if (!batchesOn(efs.deployment))
    throw new EfsFault(
      "MISUSE",
      "a fixed-fee chain takes no EIP-5792 batch: its calls carry no fee fields, so each part is sent alone",
    );
  for (const p of plans) checkPlan(efs, p);
  const heads = headsOf(plans);
  if (!(heads instanceof Map)) return { kind: "efs.sendBatch", status: "NOT_SENT", reason: heads };
  checkReviewed(o.reviewedAdvisory, lockKey(first));
  let mayHaveBroadcast = false;
  try {
    const got = await journal.withLock(
      lockKey(first),
      o.waitForLock ?? false,
      async (): Promise<BatchSendResult> => {
        // Every member's stored row first (the store's own: rawJournal), before any is written: a plan id another
        // journal scope's record holds is never replaced (PLAN_ID_TAKEN), and no member is written then.
        const raw = rawJournal(journal);
        const rows: (AttemptRecord | undefined)[] = [];
        for (const p of plans) {
          const row = await raw.get(p.id);
          if (row && isOtherScopes(row, journalScope(p)))
            return { kind: "efs.sendBatch", status: "NOT_SENT", reason: planIdTaken() };
          rows.push(row);
        }
        for (const prior of rows) {
          if (prior && prior.stage !== "PLANNED" && prior.stage !== "NOT_SENT")
            return {
              kind: "efs.sendBatch",
              status: "AMBIGUOUS",
              reason: reason(
                "ALREADY_ATTEMPTED",
                "after-reconcile",
                `a part was already attempted (${prior.stage})`,
              ),
            };
        }
        // This account's unsettled attempts, read once under the lock for every part's twin, advisory and nonce rule.
        const lock = lockKey(first);
        const open = await journal.unresolved(lock);
        // A part whose publication is already in flight under another plan: nothing is sent.
        const content = contentTypesOf(efs.deployment);
        for (const p of plans) {
          const twin = await inFlightTwin(journal, lock, p, content, open);
          if (twin) return { kind: "efs.sendBatch", status: "NOT_SENT", reason: twinReason(twin) };
        }
        // A discarded attempt that may still land and that the person's review did not show: review again first.
        const fresh = unreviewed(open, o.reviewedAdvisory);
        if (fresh.length > 0)
          return {
            kind: "efs.sendBatch",
            status: "NOT_SENT",
            reason: advisoryChanged(
              advisoryFrom(lock, open, await journal.openSequences(lock)),
              fresh,
            ),
          };
        // A part whose ledger nonce an unmined attempt of another publication holds: only one could land. Every
        // part's candidates are read in one request.
        const nonces = await nonceHolds(efs, journal, lock, plans, o, open);
        for (const n of nonces)
          if (n.hold)
            return { kind: "efs.sendBatch", status: "NOT_SENT", reason: nonceReason(n.hold) };
        // The document's fee schedule must be the chain's: the planning and the gas limits are set by it.
        const fee = await scheduleCheck(efs, o);
        if (!fee.ok) return { kind: "efs.sendBatch", status: "NOT_SENT", reason: fee.reason };
        // Nothing certain to expire is signed: the earliest deadline decides (expiryRefusal).
        const earliest = plans.reduce((m, p) => (p.deadline < m ? p.deadline : m), first.deadline);
        const expired = await expiryRefusal(efs, earliest, o);
        if (expired) return { kind: "efs.sendBatch", status: "NOT_SENT", reason: expired };
        // Only the first part can be simulated now: later parts need the earlier nonces used first. The split
        // planned every part under the gas budget.
        const est = await estimate(efs, first, o);
        if ("revert" in est) guardBuiltWrong(first, est.revert);
        if ("revert" in est)
          return {
            kind: "efs.sendBatch",
            status: "STALE",
            reasons: [
              `simulation reverts with ${est.revert.error ?? `unknown error ${est.revert.selector}`}`,
            ],
            revert: est.revert,
          };
        // Without an estimate nothing is asked, unless every server that is there refused for its own gas cap: no other
        // answer will come, and the wallet sets the gas itself.
        if ("unknown" in est && !est.onlyCaps)
          return { kind: "efs.sendBatch", status: "NOT_SENT", reason: noEstimate(est) };
        // The wallet sets each call's gas limit (wallet_sendCalls carries none): only the refusal is the SDK's, by the
        // same per-profile rule as a single send (gasLimitOf: on amsterdam the cap bounds execution only).
        const cap = txGasCapOf(efs.deployment);
        const limit = "gas" in est ? planGasLimit(efs.deployment, first, est.gas) : undefined;
        if (limit && !limit.ok && "gas" in est)
          return {
            kind: "efs.sendBatch",
            status: "NOT_SENT",
            reason: {
              ...reason(
                "OVER_TX_GAS_CAP",
                "after-replan",
                `the first part needs ~${limit.execution} gas, over ${cap}`,
              ),
              gas: { estimate: est.gas, cap, suggestedParts: limit.suggestedParts },
            },
          };
        let chainId: number;
        let accounts: string[];
        try {
          chainId = Number.parseInt(String(await provider.request({ method: "eth_chainId" })), 16);
          accounts = ((await provider.request({ method: "eth_accounts" })) as string[]).map((a) =>
            a.toLowerCase(),
          );
        } catch (e) {
          return {
            kind: "efs.sendBatch",
            status: "NOT_SENT",
            reason: reason(
              "RPC_UNAVAILABLE",
              "transient",
              e instanceof Error ? e.message : "wallet unavailable",
            ),
          };
        }
        // Checked before any write-ahead record: a wallet that moved sends nothing and leaves the journal as it was.
        const moved = walletMismatch(first, chainId, accounts);
        if (moved) return { kind: "efs.sendBatch", status: "NOT_SENT", reason: moved };
        const atomic = await atomicBatchSupport(provider, first.account, first.chainId);
        // The estimate spoke for the first part alone. What the others rest on is read last, right before the ask.
        const held = await guardsHold(efs, plans, heads, est.heads, o);
        if (!held.ok) return { kind: "efs.sendBatch", status: "NOT_SENT", reason: held.reason };
        if (!held.value)
          return {
            kind: "efs.sendBatch",
            status: "STALE",
            reasons: ["something this save rests on has changed since it was planned"],
          };

        // Write-ahead, every part: from here on a crash or a lost response is AMBIGUOUS, never "safe to resend".
        const records = plans.map((p, k): AttemptRecord => {
          const passed = nonces[k]?.passed;
          return stamp(
            {
              schema: "efs-sdk-attempt/1",
              planId: p.id,
              plan: p,
              stage: "PLANNED",
              history: [],
              ...(passed ? { passedHold: { planId: passed, at: Date.now() } } : {}),
            },
            "SUBMISSION_POSSIBLE",
            "wallet_sendCalls",
          );
        });
        // Each only over the row read above (Journal.replaceIf). A refusal (another scope wrote a member's id since):
        // the members already written are set to NOT_SENT, and nothing is sent.
        for (const [k, r] of records.entries()) {
          const written = journal.replaceIf
            ? await journal.replaceIf(rows[k], r)
            : await (async () => {
                const now = await raw.get(r.planId);
                if (now && isOtherScopes(now, journalScope(r.plan))) return false;
                await journal.put(r);
                return true;
              })();
          if (written) continue;
          for (const w of records.slice(0, k))
            await ownWrite(
              journal,
              w,
              stamp(w, "NOT_SENT", "the batch was not sent: a later part's plan id was taken"),
            );
          const now = await raw.get(r.planId);
          return {
            kind: "efs.sendBatch",
            status: "NOT_SENT",
            reason:
              now && isOtherScopes(now, journalScope(r.plan))
                ? planIdTaken()
                : reason(
                    "BUSY",
                    "transient",
                    "a part's record changed while the batch was being sent: nothing was sent",
                  ),
          };
        }
        mayHaveBroadcast = true;
        notify(o.onWalletRequest);
        let batchId: string;
        try {
          const res = (await provider.request({
            method: "wallet_sendCalls",
            params: [
              {
                version: "2.0.0",
                chainId: `0x${first.chainId.toString(16)}`,
                from: first.account,
                atomicRequired: atomic,
                calls: plans.map((p) => ({ to: p.ledger, data: p.calldata, value: "0x0" })),
              },
            ],
          })) as { id?: string } | string;
          batchId = typeof res === "string" ? res : String(res?.id ?? "");
          if (!batchId) throw new Error("wallet_sendCalls returned no id");
        } catch (e) {
          const how = classifyWalletError(e, "wallet_sendCalls");
          const code = (e as { code?: unknown } | null)?.code;
          const walletCode = typeof code === "number" ? { walletCode: code } : {};
          if ("notSent" in how) {
            for (const r of records)
              await bestEffort(
                ownWrite(
                  journal,
                  r,
                  stamp(r, "NOT_SENT", `the wallet refused it before signing (${code})`),
                ),
              );
            return {
              kind: "efs.sendBatch",
              status: "NOT_SENT",
              reason: how.notSent,
              ...walletCode,
            };
          }
          // Refused for funds: recorded on every part, so each may go again as the same plan (part by part)
          if (how.ambiguous.code === "INSUFFICIENT_FUNDS")
            for (const r of records)
              await bestEffort(
                ownWrite(journal, r, fundsRefusal(r, how.ambiguous.detail ?? "insufficient funds")),
              );
          return {
            kind: "efs.sendBatch",
            status: "AMBIGUOUS",
            reason: how.ambiguous,
            ...walletCode,
          };
        }
        for (const r of records)
          await bestEffort(
            ownWrite(journal, r, {
              ...stamp(r, "SUBMITTED", "wallet_sendCalls"),
              extensions: { ...r.extensions, batchId },
            }),
          );
        return { kind: "efs.sendBatch", status: "SUBMITTED", batchId, atomic };
      },
    );
    return got === "BUSY" ? { kind: "efs.sendBatch", status: "BUSY" } : got;
  } catch (e) {
    if (!(e instanceof EfsFault) || e.code !== "JOURNAL_UNAVAILABLE") throw e;
    return {
      kind: "efs.sendBatch",
      status: mayHaveBroadcast ? "AMBIGUOUS" : "NOT_SENT",
      reason: reason(
        "JOURNAL_UNAVAILABLE",
        mayHaveBroadcast ? "after-reconcile" : "transient",
        e.message,
      ),
    };
  }
}

/**
 * Wait (bounded) for the wallet to report the batch final, and return its final EIP-5792 status code (200
 * confirmed; 400 not included, 500 reverted, 600 partly reverted), or undefined when it never said. Informational:
 * the ledger decides every part; the status only tells a later batch to be smaller.
 */
export async function waitForBatch(
  provider: Eip1193Like,
  batchId: string,
  o: { timeoutMs?: number; pollMs?: number } = {},
): Promise<number | undefined> {
  const until = Date.now() + (o.timeoutMs ?? 120_000);
  while (Date.now() < until) {
    try {
      const s = (await provider.request({
        method: "wallet_getCallsStatus",
        params: [batchId],
      })) as {
        status?: number | string;
      };
      const code = typeof s?.status === "number" ? s.status : Number.NaN;
      if (s?.status === "CONFIRMED") return 200;
      if (code >= 200) return code;
    } catch {
      return undefined; // no status method: reconcile will tell
    }
    await new Promise<void>((r) => {
      setTimer(r, o.pollMs ?? 1000);
    });
  }
  return undefined;
}
