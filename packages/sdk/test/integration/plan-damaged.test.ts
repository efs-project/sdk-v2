// SPDX-License-Identifier: MIT
// A plan with ledger, realmId or principal missing or not a string is RECORD_DAMAGED before any wallet is asked, never
// a raw TypeError (issue 67): handed to send by an app, and read back from the journal by resume (a part resent after a
// funds refusal). The valid plan still goes. Reconcile reads a damaged principal or nonce from the plan's calldata when
// it proves them, and is UNKNOWN RECORD_DAMAGED only when it doesn't (issue 77; the rest is in damaged-attempt.test.ts).
// The offline cases (actions, bodies, effects too) are in test/plan-damaged.test.ts.
// Account 990 of anvil's public development mnemonic (used by no other test file), impersonated.
import { readFileSync } from "node:fs";
import { keccak256 } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { createWriter, memoryJournal } from "../../src/actions/index.ts";
import type { Plan } from "../../src/actions/types.ts";
import { createEfs } from "../../src/client.ts";
import { encode } from "../../src/content/codec.ts";
import { EfsFault } from "../../src/core/errors.ts";
import { type Hex, ZERO_WORD } from "../../src/core/hex.ts";
import { ACTION } from "../../src/generated/constants.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8"));
const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
const ME = mnemonicToAccount("test test test test test test test test test test test junk", {
  addressIndex: 990,
}).address.toLowerCase() as Hex;

async function rpc(method: string, params: unknown[] = []): Promise<unknown> {
  const res = await fetch(fixture.rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const j = (await res.json()) as { result?: unknown; error?: { code: number; message: string } };
  if (j.error) throw Object.assign(new Error(j.error.message), { code: j.error.code });
  return j.result;
}
const broke = () => rpc("anvil_setBalance", [ME, "0x1"]);
const topUp = () => rpc("anvil_setBalance", [ME, "0x56bc75e2d63100000"]);

/** The impersonated account as a wallet that counts every request it gets, and its sends. */
function wallet() {
  const w = {
    requests: [] as string[],
    sends: 0,
    provider: {
      async request({ method, params }: { method: string; params?: unknown[] }): Promise<unknown> {
        w.requests.push(method);
        if (method === "eth_accounts" || method === "eth_requestAccounts") return [ME];
        if (method === "eth_sendTransaction") w.sends++;
        if (method === "wallet_getCapabilities")
          throw Object.assign(new Error("no"), { code: -32601 });
        return rpc(method, params ?? []);
      },
    },
  };
  return w;
}
const writerFor = async (w: ReturnType<typeof wallet>, journal = memoryJournal()) => ({
  journal,
  writer: await createWriter(efs, {
    authorizer: { kind: "eip1193", profile: "direct", provider: w.provider, account: ME },
    journal,
  }),
});

let seed = 0;
/** One chunk record: a publication any account may make. */
function chunkPart() {
  const b = encode.chunk(new Uint8Array(48).fill(++seed).map((x, i) => x ^ (i === 0 ? 0x99 : 0)));
  return {
    actions: [
      {
        kind: ACTION.PUBLISH,
        typeId: (efs.deployment.typeIds as Record<string, Hex>)["files-bytes/1"] as Hex,
        bodyHashOrRecordId: keccak256(b),
        purpose: ZERO_WORD,
        subject: ZERO_WORD,
        role: ZERO_WORD,
        target: ZERO_WORD,
        expectedRevision: 0n,
        saltOrStrength: ZERO_WORD,
      },
    ],
    bodies: [`0x${Buffer.from(b).toString("hex")}` as Hex],
    effects: [{ code: "test.plan-damaged", args: { seed: String(seed) } }],
  };
}

const KINDS: Record<string, unknown> = {
  missing: undefined,
  number: 7,
  null: null,
  object: { toLowerCase: 1 },
};
/** Each field (default ledger, realmId and principal) missing, a number, null and an object, one at a time. */
function damaged(plan: Plan, fields = ["ledger", "realmId", "principal"]): [string, Plan][] {
  return fields.flatMap((field) =>
    Object.entries(KINDS).map(([kind, value]) => {
      const p = { ...plan } as Record<string, unknown>;
      if (value === undefined) delete p[field];
      else p[field] = value;
      return [`${field} ${kind}`, p as unknown as Plan] as [string, Plan];
    }),
  );
}
/** What each damaged plan raised: RECORD_DAMAGED, another fault's code and message, or a raw exception's text. */
const outcome = (e: unknown): string =>
  e instanceof EfsFault
    ? e.code === "RECORD_DAMAGED"
      ? e.code
      : `${e.code}: ${e.message.slice(0, 80)}`
    : `raw ${String(e).slice(0, 80)}`;
const allDamaged = (cases: [string, Plan][]) =>
  Object.fromEntries(cases.map(([what]) => [what, "RECORD_DAMAGED"]));

const minedAfter = async (txHash: Hex) => {
  for (let i = 0; i < 200 && !(await rpc("eth_getTransactionReceipt", [txHash])); i++)
    await new Promise((ok) => setTimeout(ok, 25));
};

beforeAll(async () => {
  await rpc("anvil_impersonateAccount", [ME]);
  await topUp();
});

describe("a supplied plan with a field missing or not a string (send)", () => {
  it("is RECORD_DAMAGED with no wallet request; the valid plan still goes", async () => {
    const w = wallet();
    const { writer } = await writerFor(w);
    const planned = await writer.planActions(chunkPart());
    if (planned.status !== "PLANNED") throw new Error(planned.status);
    w.requests.length = 0;
    const cases = damaged(planned.plan);
    const got: Record<string, string> = {};
    for (const [what, p] of cases) got[what] = outcome(await writer.send(p).catch((x) => x));
    expect(got).toEqual(allDamaged(cases));
    expect(w.requests).toEqual([]);
    expect(w.sends).toBe(0);
    expect(await writer.pending()).toEqual([]);
    // The plan as made goes.
    const sent = await writer.send(planned.plan);
    if (sent.status !== "SUBMITTED") throw new Error(sent.status);
    expect(w.sends).toBe(1);
    await minedAfter(sent.txHash);
  });
});

describe("a journaled plan with a field missing or not a string (resume)", () => {
  it("a part resent after a funds refusal is RECORD_DAMAGED with no wallet request; as recorded it completes", async () => {
    await broke();
    try {
      const w = wallet();
      const { writer, journal } = await writerFor(w);
      const stopped = await writer.runSequence([chunkPart()], { settleMs: 500, batch: "never" });
      expect(stopped).toMatchObject({ state: "IN_FLIGHT", reason: { code: "INSUFFICIENT_FUNDS" } });
      const planId = (await journal.getSequence(stopped.sequenceId))?.parts[0]?.planId as Hex;
      const attempt = await journal.get(planId);
      if (!attempt) throw new Error("no attempt");
      await topUp();
      const sends = w.sends;
      w.requests.length = 0;
      const cases = damaged(attempt.plan);
      const got: Record<string, string> = {};
      for (const [what, plan] of cases) {
        await journal.put({ ...attempt, plan });
        const e = await writer
          .resume(stopped.sequenceId, { settleMs: 500, batch: "never" })
          .catch((x: unknown) => x);
        got[what] = outcome(e);
        if (e instanceof EfsFault) expect(e.mayHaveSent, what).toBe(false);
      }
      expect(got).toEqual(allDamaged(cases));
      expect(w.requests).toEqual([]);
      expect(w.sends).toBe(sends);
      // Put back as recorded, it goes again and completes.
      await journal.put(attempt);
      expect(
        await writer.resume(stopped.sequenceId, { settleMs: 5_000, batch: "never" }),
      ).toMatchObject({ state: "COMPLETE" });
      expect(w.sends).toBe(sends + 1);
    } finally {
      await topUp();
    }
  });
});

describe("a journaled plan with a field reconcile reads missing or of the wrong type (reconcile)", () => {
  it("is read from its calldata when that proves it (issue 77), else UNKNOWN with RECORD_DAMAGED: never a raw exception, never a false verdict", async () => {
    const w = wallet();
    const { writer, journal } = await writerFor(w);
    const planned = await writer.planActions(chunkPart());
    if (planned.status !== "PLANNED") throw new Error(planned.status);
    const sent = await writer.send(planned.plan);
    if (sent.status !== "SUBMITTED") throw new Error(sent.status);
    await minedAfter(sent.txHash);
    const attempt = await journal.get(planned.plan.id);
    if (!attempt) throw new Error("no attempt");
    // reconcile encodes the principal and the nonce into its admission read.
    const cases = damaged(attempt.plan, ["principal", "nonce"]).filter(
      ([what]) => what !== "nonce number", // a number encodes as a uint like the bigint it stands for
    );
    const answer = async (plan: Plan) => {
      await journal.put({ ...attempt, plan });
      const r = await writer.reconcile(planned.plan.id).catch((x: unknown) => x);
      return r && typeof r === "object" && "outcome" in r
        ? `${(r as { outcome: string }).outcome} ${(r as { reason?: { code: string } }).reason?.code}`
        : outcome(r);
    };
    // The calldata proves the principal (with the writer's account), the nonce and the deadline: read from it, the
    // ordinary way, on a temporary candidate (issue 77).
    const got: Record<string, string> = {};
    for (const [what, plan] of cases) got[what] = await answer(plan);
    expect(got).toEqual(Object.fromEntries(cases.map(([what]) => [what, "COMMITTED undefined"])));
    // Its calldata damaged too: nothing proves the lookup, so nothing is read.
    const lost: Record<string, string> = {};
    for (const [what, plan] of cases)
      lost[what] = await answer({ ...plan, calldata: "0x" } as Plan);
    expect(lost).toEqual(
      Object.fromEntries(cases.map(([what]) => [what, "UNKNOWN RECORD_DAMAGED"])),
    );
    await journal.put(attempt);
    expect(await writer.reconcile(planned.plan.id)).toMatchObject({ outcome: "COMMITTED" });
  });
});
