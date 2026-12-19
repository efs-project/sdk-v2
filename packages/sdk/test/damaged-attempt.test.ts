// SPDX-License-Identifier: MIT
// The nonce rule validates or recovers a journaled attempt before it compares nonces (issue 77). A record is trusted
// only through its identity chain: its lock is the scoped lock, its calldata re-encodes exactly, and the digest of what
// it decodes to (principal from the scoped account) is its plan id. Then:
//   - intact (stored principal, nonce and deadline are those): as before, it holds only its own nonce;
//   - recovered (a stored field damaged or well-typed but wrong): it holds the nonce its calldata names, by the
//     deadline its calldata names, and its unbound fields (transaction hash, receipt) are not trusted;
//   - unrecoverable: it holds every nonce of the account, past any head and any passHold, until it is discarded.
// Offline: the plans are self-consistent for fixtures/rpc/deployment.json; nothing reads a chain.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { encodeFunctionData, keccak256 } from "viem";
import { describe, expect, it } from "vitest";
import { EMPTY_GUARD } from "../src/actions/guard.ts";
import { type AttemptRecord, lockKey, memoryJournal } from "../src/actions/journal.ts";
import { actionsHash, checkPlan } from "../src/actions/plan.ts";
import { fundsResendable, nonceHoldOf, nonceInFlight, nonceReason } from "../src/actions/send.ts";
import type { Plan } from "../src/actions/types.ts";
import { createEfs } from "../src/client.ts";
import type { Hex } from "../src/core/hex.ts";
import { ledgerAbi } from "../src/generated/abis.ts";
import { nativeIntentDigest } from "../src/protocol/keys.ts";
import { SAMPLE } from "./journal-contract.ts";

const doc = JSON.parse(
  readFileSync(join(import.meta.dirname, "../fixtures/rpc/deployment.json"), "utf8"),
);
const efs = createEfs({ rpcs: ["http://127.0.0.1:9/"], deployment: doc });
const base: Plan = { ...SAMPLE.plan, genesisBlockHash: efs.deployment.genesisBlockHash as Hex };

/** A real plan of `base`'s publication at this nonce and deadline: calldata, digest and id derived. */
function real(nonce: bigint, deadline: bigint): Plan {
  const ctx = {
    nonce,
    deadline,
    expectedExecutionSet: base.executionSet,
    expectedAcceptanceProfile: base.acceptanceProfile,
  };
  const guard = base.guard ?? EMPTY_GUARD;
  const digest = nativeIntentDigest({
    realmId: base.realmId,
    principal: base.principal,
    nonce,
    deadline,
    expectedExecutionSet: base.executionSet,
    expectedAcceptanceProfile: base.acceptanceProfile,
    guardHash: keccak256(guard),
    actionsHash: actionsHash(base.actions),
  });
  return {
    ...base,
    nonce,
    deadline,
    id: digest,
    digest,
    calldata: encodeFunctionData({
      abi: ledgerAbi,
      functionName: "execute",
      args: [base.actions as never, base.bodies, ctx, guard],
    }),
  };
}
const attempt = (plan: Plan, extra: Partial<AttemptRecord> = {}): AttemptRecord => ({
  schema: "efs-sdk-attempt/1",
  planId: plan.id,
  plan,
  stage: "SUBMITTED",
  history: [],
  ...extra,
});
const damage = (plan: Plan, fields: Record<string, unknown>): Plan => {
  const p = { ...plan } as Record<string, unknown>;
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined) delete p[k];
    else p[k] = v;
  }
  return p as unknown as Plan;
};
const lock = lockKey(base);
async function held(holder: AttemptRecord, plan: Plan) {
  const j = memoryJournal();
  await j.put(holder);
  return nonceInFlight(j, lock, plan);
}

describe("the test plans are real (the control)", () => {
  it("checkPlan passes them", () => {
    for (const p of [real(7n, 1000n), real(8n, 2000n), real(7n, 0n)])
      expect(() => checkPlan(efs, p)).not.toThrow();
  });
});

describe("nonceInFlight validates or recovers before it compares (issue 77)", () => {
  const holder = real(7n, 1000n);
  const sameNonce = real(7n, 2000n);
  const nextNonce = real(8n, 2000n);

  it("an intact record holds only its own nonce, and is not marked damaged (as before)", async () => {
    const got = await held(attempt(holder), sameNonce);
    expect(got.map((c) => c.record.planId)).toEqual([holder.id]);
    expect(got[0]).not.toHaveProperty("damaged");
    expect(await held(attempt(holder), nextNonce)).toEqual([]);
  });

  it("principal missing: recovered from the scoped account, it holds its nonce", async () => {
    const got = await held(attempt(damage(holder, { principal: undefined })), sameNonce);
    expect(got).toMatchObject([
      { record: { planId: holder.id }, damaged: { recovered: true, nonce: 7n, deadline: 1000n } },
    ]);
    expect(await held(attempt(damage(holder, { principal: undefined })), nextNonce)).toEqual([]);
  });

  it("a well-typed wrong nonce: it holds the nonce its calldata names, not the stored one", async () => {
    const wrong = attempt(damage(holder, { nonce: 8n }));
    expect((await held(wrong, sameNonce)).map((c) => c.damaged)).toEqual([
      { recovered: true, nonce: 7n, deadline: 1000n },
    ]);
    expect(await held(wrong, nextNonce)).toEqual([]);
  });

  it("an earlier stored deadline: the hold keeps the calldata's deadline", async () => {
    const early = attempt(damage(holder, { deadline: 1n }));
    expect((await held(early, sameNonce))[0]?.damaged).toEqual({
      recovered: true,
      nonce: 7n,
      deadline: 1000n,
    });
  });

  it("unrecoverable (no calldata, no nonce): it holds every nonce of the account", async () => {
    const lost = attempt(damage(holder, { calldata: "0x", nonce: undefined }));
    for (const p of [sameNonce, nextNonce, real(1234n, 9n)])
      expect(await held(lost, p)).toMatchObject([
        { record: { planId: holder.id }, damaged: { recovered: false, nonce: p.nonce } },
      ]);
  });

  it("another plan's calldata: the digest names another plan, so unrecoverable, it holds every nonce", async () => {
    const swapped = attempt(damage(holder, { calldata: nextNonce.calldata }));
    expect(await held(swapped, real(99n, 5n))).toMatchObject([
      { damaged: { recovered: false, nonce: 99n } },
    ]);
  });

  it("a record of another lock (another account) is never this lock's", async () => {
    const j = memoryJournal();
    const other = `0x${"dd".repeat(20)}` as Hex;
    await j.put(attempt(damage(holder, { account: other, calldata: "0x" })));
    expect(await nonceInFlight(j, lock, sameNonce)).toEqual([]);
  });

  it("an unrecoverable record explicitly discarded holds nothing", async () => {
    const gone = attempt(damage(holder, { calldata: "0x", nonce: undefined }), {
      discarded: { at: 1 },
    });
    expect(await held(gone, sameNonce)).toEqual([]);
  });
});

describe("nonceHoldOf: a damaged holder (issue 77)", () => {
  const holder = real(7n, 1000n);
  const recovered = {
    record: attempt(damage(holder, { nonce: undefined })),
    damaged: { recovered: true as const, nonce: 7n, deadline: 1000n },
  };
  const lost = {
    record: attempt(damage(holder, { nonce: undefined, calldata: "0x" })),
    damaged: { recovered: false as const, nonce: 7n },
  };
  const seen = { damaged: true as const };

  it("recovered: held unchecked, released only past the deadline its calldata names; passHold never passes it", () => {
    expect(nonceHoldOf([{ candidate: recovered, seen }]).hold).toMatchObject({
      why: "unchecked",
      damaged: { recovered: true },
    });
    expect(
      nonceHoldOf([{ candidate: recovered, seen }], { headTimestamp: 999n }).hold,
    ).toBeDefined();
    expect(nonceHoldOf([{ candidate: recovered, seen }], { headTimestamp: 1001n })).toEqual({});
    expect(
      nonceHoldOf([{ candidate: recovered, seen }], { passHold: holder.id }).hold,
    ).toBeDefined();
  });

  it("recovered with a zero deadline: never released by the head", () => {
    const zero = { ...recovered, damaged: { recovered: true as const, nonce: 7n, deadline: 0n } };
    expect(
      nonceHoldOf([{ candidate: zero, seen }], { headTimestamp: 10n ** 12n }).hold,
    ).toBeDefined();
  });

  it("recovered: the head must be strictly later than its deadline; equal, earlier or unread keeps the hold (call 3)", () => {
    for (const at of [{}, { headTimestamp: 999n }, { headTimestamp: 1000n }])
      expect(nonceHoldOf([{ candidate: recovered, seen }], at).hold).toMatchObject({
        why: "unchecked",
        damaged: { recovered: true, nonce: 7n, deadline: 1000n },
      });
    expect(nonceHoldOf([{ candidate: recovered, seen }], { headTimestamp: 1001n })).toEqual({});
  });

  it("intact: the same rule, by the deadline its record proves (equal keeps the hold, zero never expires)", () => {
    const intact = { record: attempt(holder) };
    const none = { status: "none" as const, readAt: 1 };
    for (const at of [{}, { headTimestamp: 1000n }])
      expect(nonceHoldOf([{ candidate: intact, seen: none }], at).hold?.why).toBe("pending");
    expect(nonceHoldOf([{ candidate: intact, seen: none }], { headTimestamp: 1001n })).toEqual({});
    const zero = { record: attempt(real(7n, 0n)) };
    expect(
      nonceHoldOf([{ candidate: zero, seen: none }], { headTimestamp: 10n ** 12n }).hold?.why,
    ).toBe("pending");
  });

  it("unrecoverable: held past any head and any passHold", () => {
    expect(
      nonceHoldOf([{ candidate: lost, seen }], { headTimestamp: 10n ** 12n, passHold: holder.id })
        .hold,
    ).toMatchObject({ why: "unchecked", damaged: { recovered: false } });
  });

  it("the reason names the holder, the nonce it holds, and that it is damaged", () => {
    const r = nonceReason({ ...recovered, why: "unchecked" });
    expect(r).toMatchObject({
      code: "NONCE_IN_FLIGHT",
      retry: "after-reconcile",
      nonceHolder: { planId: holder.id, nonce: 7n, why: "unchecked", damaged: true },
    });
    expect(r.detail).toMatch(/damaged/);
    const u = nonceReason({ ...lost, why: "unchecked" });
    expect(u).toMatchObject({
      retry: "after-review",
      nonceHolder: { planId: holder.id, damaged: true },
    });
    expect(u.detail).toMatch(/every nonce/);
    expect(u.detail).toMatch(/discardDamagedAttempt/);
  });
});

describe("a discarded attempt is never sent again (issue 77)", () => {
  it("a funds refusal that would go again as the same plan does not, once discarded", () => {
    const refused = attempt(real(7n, 1000n), {
      stage: "SUBMISSION_POSSIBLE",
      history: [{ stage: "SUBMISSION_POSSIBLE", at: 1, refusal: "INSUFFICIENT_FUNDS" }],
    });
    expect(fundsResendable(refused)).toBe(true);
    expect(fundsResendable({ ...refused, discarded: { at: 2 } })).toBe(false);
  });
});
