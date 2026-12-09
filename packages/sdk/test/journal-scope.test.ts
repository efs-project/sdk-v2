// SPDX-License-Identifier: MIT
// A journal is scoped to one chain, not only to one chain id and address. A dev chain seeded again keeps its chain id,
// realm and ledger address; the block the ledger was deployed in (the deployment document's genesis.blockHash) is the
// one value that differs. It is part of the lock key, so a save journaled on the earlier chain is never listed,
// resumed or reconciled on the new one ("Saved · confirming" for good), and a plan made there is never signed here.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import { createWriter, lockKey, memoryJournal, openJournal } from "../src/actions/index.ts";
import type { SequenceRecord } from "../src/actions/journal.ts";
import { checkPlan } from "../src/actions/plan.ts";
import { createEfs } from "../src/client.ts";
import { EfsFault } from "../src/core/errors.ts";
import type { Hex } from "../src/core/hex.ts";
import { SAMPLE } from "./journal-contract.ts";

const doc = JSON.parse(
  readFileSync(join(import.meta.dirname, "../fixtures/rpc/deployment.json"), "utf8"),
) as { genesis: Record<string, unknown> };
const withGenesis = (blockHash: unknown) => {
  const d = structuredClone(doc);
  if (blockHash === undefined) delete d.genesis["blockHash"];
  else d.genesis["blockHash"] = blockHash;
  return d;
};
const RESET = `0x${"5e".repeat(32)}` as Hex;
const rpcs = ["http://127.0.0.1:9/"];
const efsA = createEfs({ rpcs, deployment: doc });
const efsB = createEfs({ rpcs, deployment: withGenesis(RESET) });
// anvil #9: a public development key; nothing here reaches a chain.
const account = privateKeyToAccount(
  "0x2a871d0798f97d79848a013d4936a73bf4cc922c825d33c1cf7073dff6d409c6",
);
const who = account.address.toLowerCase() as Hex;

const scope = (efs: typeof efsA) => {
  const d = efs.deployment;
  return {
    chainId: d.chainId,
    realmId: d.realmId,
    ledger: d.ledger,
    ...(d.genesisBlockHash ? { genesisBlockHash: d.genesisBlockHash } : {}),
  };
};
const record = (lock: string, n: number): SequenceRecord => {
  const d = efsA.deployment;
  return {
    schema: "efs-sdk-sequence/1",
    sequenceId: `0x${n.toString(16).padStart(64, "0")}` as Hex,
    lock,
    chainId: d.chainId,
    realmId: d.realmId,
    ledger: d.ledger,
    account: who,
    parts: [{ actions: [], bodies: [], effects: [] }],
    state: "PARTIAL",
    history: [],
  };
};
const fault = async (p: Promise<unknown>): Promise<EfsFault> => {
  try {
    await p;
  } catch (e) {
    if (e instanceof EfsFault) return e;
    throw e;
  }
  throw new Error("did not throw");
};

describe("the deployment's genesis block hash", () => {
  it("is read from the document, lowercased, and absent when the document names none", () => {
    const named = (doc.genesis["blockHash"] as string).toLowerCase();
    expect(efsA.deployment.genesisBlockHash).toBe(named);
    expect(
      createEfs({ rpcs, deployment: withGenesis(RESET.toUpperCase().replace("0X", "0x")) })
        .deployment.genesisBlockHash,
    ).toBe(RESET);
    expect(createEfs({ rpcs, deployment: withGenesis(undefined) }).deployment).not.toHaveProperty(
      "genesisBlockHash",
    );
    expect(createEfs({ rpcs, deployment: withGenesis(null) }).deployment).not.toHaveProperty(
      "genesisBlockHash",
    );
  });

  it("refuses a document whose genesis.blockHash is not a block hash", () => {
    for (const bad of ["0x1234", 7, "zz".repeat(32)])
      expect(() => createEfs({ rpcs, deployment: withGenesis(bad) })).toThrow(/genesis\.blockHash/);
  });
});

describe("the lock key", () => {
  it("differs between two chains that share a chain id, realm and ledger", () => {
    const a = lockKey({ ...scope(efsA), account: who });
    const b = lockKey({ ...scope(efsB), account: who });
    expect(a).not.toBe(b);
    // and from the key an SDK before this wrote (no genesis), so no earlier record shares either
    const { genesisBlockHash: _g, ...noGenesis } = scope(efsA);
    void _g;
    const before = lockKey({ ...noGenesis, account: who });
    expect(before).not.toBe(a);
    expect(a.startsWith(before.slice(0, before.lastIndexOf(":")))).toBe(false);
  });
});

describe("a save journaled on a chain since seeded again", () => {
  const journal = memoryJournal();
  const onA = record(lockKey({ ...scope(efsA), account: who }), 1);
  const beforeThis = record(
    `efs:${efsA.deployment.chainId}:${efsA.deployment.realmId}:${efsA.deployment.ledger}:${who}`.toLowerCase(),
    2,
  );
  const ready = Promise.all([journal.putSequence(onA), journal.putSequence(beforeThis)]);

  it("is listed on its own chain only", async () => {
    await ready;
    expect(
      (await openJournal(efsA, { journal }).pendingSequences()).map((p) => p.sequenceId),
    ).toEqual([onA.sequenceId]);
    expect(await openJournal(efsB, { journal }).pendingSequences()).toEqual([]);
    expect(await openJournal(efsB, { journal }).pendingSequences({ account: who })).toEqual([]);
  });

  it("is never reconciled or resumed on the new chain", async () => {
    await ready;
    expect(
      (await fault(openJournal(efsB, { journal }).reconcileSequence(onA.sequenceId))).code,
    ).toBe("MISUSE");
    const writer = await createWriter(efsB, {
      authorizer: { kind: "local", profile: "direct", account },
      journal,
    });
    expect(await writer.pendingSequences()).toEqual([]);
    expect((await fault(writer.resume(onA.sequenceId))).code).toBe("MISUSE");
    expect((await fault(writer.reconcileSequence(onA.sequenceId))).code).toBe("MISUSE");
  });

  it("written under the key before this (no genesis) stays inert: listed nowhere", async () => {
    await ready;
    expect(
      (await openJournal(efsA, { journal }).pendingSequences()).map((p) => p.sequenceId),
    ).not.toContain(beforeThis.sequenceId);
    const writer = await createWriter(efsA, {
      authorizer: { kind: "local", profile: "direct", account },
      journal,
    });
    expect((await writer.pendingSequences()).map((p) => p.sequenceId)).toEqual([onA.sequenceId]);
  });
});

describe("a plan made on another chain", () => {
  it("is refused before any wallet is asked (RECORD_DAMAGED)", () => {
    const plan = { ...SAMPLE.plan, genesisBlockHash: efsA.deployment.genesisBlockHash as Hex };
    expect(() => checkPlan(efsA, plan)).not.toThrow();
    const e = (() => {
      try {
        checkPlan(efsB, plan);
      } catch (x) {
        return x as EfsFault;
      }
      throw new Error("did not throw");
    })();
    expect(e.code).toBe("RECORD_DAMAGED");
    expect(e.details).toMatchObject({ wrong: ["genesis block"] });
  });

  it("names no genesis when its deployment's document names none, and is refused where one is named", () => {
    const bare = createEfs({ rpcs, deployment: withGenesis(undefined) });
    const { genesisBlockHash: _g, ...plan } = {
      ...SAMPLE.plan,
      genesisBlockHash: RESET,
    };
    void _g;
    expect(() => checkPlan(bare, plan)).not.toThrow();
    expect(() => checkPlan(efsA, plan)).toThrow(/genesis block/);
  });
});
