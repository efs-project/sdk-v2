// SPDX-License-Identifier: MIT
// Offline fixtures for the discarded-attempt advisory's tests (issue 90): plans of fixtures/rpc/deployment.json that
// checkPlan accepts, damaged records, two handles on one store (memory, and the node journal over one directory), a
// counting wallet, and saves. Nothing here reaches a chain: the endpoint is unreachable.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeFunctionData, keccak256 } from "viem";
import { afterAll, expect } from "vitest";
import type { DiscardAdvisory } from "../src/actions/advisory.ts";
import { EMPTY_GUARD } from "../src/actions/guard.ts";
import { createWriter, type Journal, lockKey, memoryJournal } from "../src/actions/index.ts";
import type { AttemptRecord, SequencePart, SequenceRecord } from "../src/actions/journal.ts";
import { actionsHash } from "../src/actions/plan.ts";
import { partsHashOf } from "../src/actions/sequence.ts";
import type { Plan } from "../src/actions/types.ts";
import { createEfs } from "../src/client.ts";
import { EfsFault } from "../src/core/errors.ts";
import type { Address, Hex } from "../src/core/hex.ts";
import { ledgerAbi } from "../src/generated/abis.ts";
import { fileJournal } from "../src/node/journal.ts";
import { nativeIntentDigest } from "../src/protocol/keys.ts";
import { SAMPLE } from "./journal-contract.ts";

export const doc = JSON.parse(
  readFileSync(join(import.meta.dirname, "../fixtures/rpc/deployment.json"), "utf8"),
) as unknown;
// Nothing listens there: any chain read fails at once.
export const efs = createEfs({ rpcs: ["http://127.0.0.1:9/"], deployment: doc });
export const base: Plan = {
  ...SAMPLE.plan,
  genesisBlockHash: efs.deployment.genesisBlockHash as Hex,
};
export const me = base.account;
export const LOCK = lockKey(base);

/** A real plan of `base`'s publication at this nonce and deadline: calldata, digest and id derived. */
export function real(nonce: bigint, deadline = 0n): Plan {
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
      args: [
        base.actions as never,
        base.bodies,
        {
          nonce,
          deadline,
          expectedExecutionSet: base.executionSet,
          expectedAcceptanceProfile: base.acceptanceProfile,
        },
        guard,
      ],
    }),
  };
}

/** An attempt of the account at `nonce`, its record damaged past recovery (its calldata gone): SUBMITTED, with a hash. */
export function damaged(nonce: bigint): AttemptRecord {
  const p = real(nonce);
  return {
    schema: "efs-sdk-attempt/1",
    planId: p.id,
    plan: { ...p, calldata: "0x" } as Plan,
    stage: "SUBMITTED",
    txHash: `0x${nonce.toString(16).padStart(64, "a")}` as Hex,
    history: [{ stage: "SUBMITTED", at: 1 }],
  };
}

export const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** Two handles on one store (two tabs), a reopen (a reload), and the store itself for seeding. */
export interface Store {
  a: Journal;
  b: Journal;
  reopen(): Journal;
  inner: Journal;
  /** The node journal's directory (its files are the stored form). */
  dir?: string;
}
export const stores: [string, () => Store][] = [
  [
    "memoryJournal",
    () => {
      const inner = memoryJournal();
      return { a: inner, b: inner, reopen: () => inner, inner };
    },
  ],
  [
    "the node journal",
    () => {
      const d = mkdtempSync(join(tmpdir(), "efs-advisory-"));
      dirs.push(d);
      return {
        a: fileJournal(d),
        b: fileJournal(d),
        reopen: () => fileJournal(d),
        inner: fileJournal(d),
        dir: d,
      };
    },
  ],
];

/** A wallet that counts its requests by method and has nothing to sign with. */
export function wallet(o: { atomic?: boolean } = {}) {
  const w = {
    methods: [] as string[],
    /** eth_sendTransaction and wallet_sendCalls: what a fee could follow. */
    sends: () =>
      w.methods.filter((m) => m === "eth_sendTransaction" || m === "wallet_sendCalls").length,
    provider: {
      async request({ method }: { method: string }): Promise<unknown> {
        w.methods.push(method);
        if (method === "eth_accounts" || method === "eth_requestAccounts") return [me];
        if (method === "wallet_getCapabilities" && o.atomic)
          return { "0x7a69": { atomic: { status: "supported" } } };
        throw Object.assign(new Error("unavailable in this test"), { code: 4900 });
      },
    },
  };
  return w;
}
export type Wallet = ReturnType<typeof wallet>;
export const writerOver = (journal: Journal, w: Wallet = wallet(), account: Address = me) =>
  createWriter(efs, {
    authorizer: { kind: "eip1193", profile: "direct", provider: w.provider, account },
    journal,
  });

/** Write `rec` to the store and discard it through `writer` (the person's discard). */
export async function discard(
  store: Journal,
  writer: { discardDamagedAttempt(id: Hex): Promise<{ status: string }> },
  rec: AttemptRecord,
): Promise<void> {
  await store.put(rec);
  expect(await writer.discardDamagedAttempt(rec.planId)).toMatchObject({ status: "DISCARDED" });
}

let n = 0;
/** A save of one part at `planId` (as this SDK creates it), IN_FLIGHT. */
export function saveOf(planId: Hex): SequenceRecord {
  const d = efs.deployment;
  const parts: SequencePart[] = [
    {
      actions: [],
      bodies: [],
      effects: [{ code: "test.discard-advisory", args: { n: String(n) } }],
      planId,
    },
  ];
  return {
    schema: "efs-sdk-sequence/1",
    sequenceId: `0x${(++n).toString(16).padStart(64, "5")}` as Hex,
    lock: lockKey({ ...d, account: me }),
    chainId: d.chainId,
    realmId: d.realmId,
    ledger: d.ledger,
    account: me,
    parts,
    partsHash: partsHashOf(parts),
    state: "IN_FLIGHT",
    ownership: 1,
    history: [{ state: "IN_FLIGHT", at: 1 }],
  };
}
/** A save of one part not yet planned (NOT_STARTED). */
export function freshSave(): SequenceRecord {
  const r = saveOf(`0x${"00".repeat(32)}` as Hex);
  const parts: SequencePart[] = [{ actions: [], bodies: [], effects: r.parts[0]?.effects ?? [] }];
  return {
    ...r,
    parts,
    partsHash: partsHashOf(parts),
    state: "NOT_STARTED",
    history: [{ state: "NOT_STARTED", at: 1 }],
  };
}

/** The planIds whose collision is UNKNOWN, as a send compares them. */
export const unknownOf = (a: DiscardAdvisory) =>
  a.attempts.filter((x) => x.collision.state === "UNKNOWN").map((x) => x.planId);

/** A journal whose `unresolved` throws (a store that went away): everything else is `inner`'s. */
export function failingReads(inner: Journal): Journal {
  return Object.assign(Object.create(inner) as Journal, {
    unresolved: async () => {
      throw new EfsFault("JOURNAL_UNAVAILABLE", "the store went away (test)");
    },
  });
}

export const make0 = (stores[0] as [string, () => Store])[1];
