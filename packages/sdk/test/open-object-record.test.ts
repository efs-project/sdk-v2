// SPDX-License-Identifier: MIT
// openObject on the id of a record of another Type (a text, a revision): a valid id, answered RECORD with the record's
// Type, never INVALID. Without a chain: the shipped open-absent transcript, with its id swapped for a record's id
// and the record() reply made a present record of that Type (its body hashes to the id, as the read checks).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { encodeFunctionData, encodeFunctionResult } from "viem";
import { describe, expect, it } from "vitest";
import { createEfs } from "../src/client.ts";
import { type Hex, lower } from "../src/core/hex.ts";
import { openObject } from "../src/files/folders.ts";
import { ledgerReadsAbi } from "../src/generated/abis.ts";
import { recordId } from "../src/protocol/keys.ts";
import { type RpcTranscript, replayFetch } from "../src/testing/index.ts";

const DIR = join(import.meta.dirname, "../fixtures/rpc");
const deployment = JSON.parse(readFileSync(join(DIR, "deployment.json"), "utf8")) as {
  typeIds: Record<string, Hex>;
  ledger: Hex;
};
const absent = readFileSync(join(DIR, "open-absent.json"), "utf8");
const W0 = `0x${"0".repeat(64)}` as Hex;
const RECORD_SELECTOR = encodeFunctionData({
  abi: ledgerReadsAbi,
  functionName: "record",
  args: [deployment.ledger, W0],
}).slice(0, 10);

const recordReply = (typeId: Hex, body: Hex) =>
  encodeFunctionResult({
    abi: ledgerReadsAbi,
    functionName: "record",
    result: [
      2,
      {
        typeId,
        firstAdmission: 7n,
        length: (body.length - 2) / 2,
        occurrences: 1n,
        carrierKind: 0,
        word0: W0,
      },
      body,
      {
        executionSet: W0,
        revision: 0,
        indexGeneration: 0,
        registryMutations: 0n,
        admissionHighWater: 0n,
        phase: 0,
      },
    ] as never,
  });

/** open-absent, its id replaced by a present record's of `typeId` with `body` (record() answers that record). */
function presentRecord(typeId: Hex, body: Hex) {
  const id = lower(recordId(typeId, Uint8Array.from(Buffer.from(body.slice(2), "hex"))));
  const old = (JSON.parse(absent) as RpcTranscript).ids["file"] as Hex;
  const t = JSON.parse(absent.split(old.slice(2)).join(id.slice(2))) as RpcTranscript;
  type Item = { id: unknown; method: string; params?: [{ data?: string }] };
  let swapped = 0;
  for (const call of t.calls) {
    const reqs = (Array.isArray(call.request) ? call.request : [call.request]) as Item[];
    const resps = (Array.isArray(call.response) ? call.response : [call.response]) as {
      id: unknown;
      result?: unknown;
    }[];
    for (const req of reqs) {
      const data = req.params?.[0]?.data;
      if (
        req.method !== "eth_call" ||
        !data?.startsWith(RECORD_SELECTOR) ||
        !data.endsWith(id.slice(2))
      )
        continue;
      const res = resps.find((r) => JSON.stringify(r.id) === JSON.stringify(req.id));
      if (!res) continue;
      res.result = recordReply(typeId, body);
      swapped++;
    }
  }
  if (swapped === 0) throw new Error("the transcript has no record() call for the id");
  return {
    id,
    efs: createEfs({ rpcs: ["https://rpc.example.net/"], deployment, fetch: replayFetch(t) }),
  };
}

describe("openObject: a record of another Type", () => {
  it("a text/1 record's id is RECORD with the text Type, its basis and evidence", async () => {
    const text = lower(deployment.typeIds["text/1"] as Hex);
    const { id, efs } = presentRecord(text, "0x68656c6c6f");
    const o = await openObject(efs, id);
    expect(o).toMatchObject({ kind: "efs.object", status: "RECORD", typeId: text });
    if (o.status !== "RECORD") throw new Error(o.status);
    expect(o.basis.blockHash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(o.evidence.requests).toBeGreaterThan(0);
    expect("reason" in o).toBe(false);
  });

  it("a revision (files-root/1) record's id is RECORD with the revision Type", async () => {
    const root = lower(deployment.typeIds["files-root/1"] as Hex);
    const { id, efs } = presentRecord(root, `0x${"11".repeat(96)}`);
    expect(await openObject(efs, id)).toMatchObject({ status: "RECORD", typeId: root });
  });

  it("INVALID stays only for input that is not a 32-byte id, with no read", async () => {
    const { efs } = presentRecord(lower(deployment.typeIds["text/1"] as Hex), "0x6869");
    for (const bad of ["0x1234", "nonsense", `0x${"ab".repeat(33)}`])
      expect(await openObject(efs, bad as Hex)).toMatchObject({
        status: "INVALID",
        reason: { code: "UNSUPPORTED_PROFILE" },
        evidence: { requests: 0 },
      });
  });
});
