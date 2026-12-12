// SPDX-License-Identifier: MIT
// The entry a Lens selects names which binding it is (PM review 2026-12-10, finding 2): its binding revision and the
// selected author's place in the Lens, both from the headsAt reply the lookup already reads. A head whose state and
// revision disagree is the endpoint's fault, never a revision served as the chain's.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { encodeFunctionResult } from "viem";
import { describe, expect, it } from "vitest";
import type { Session } from "../src/chain/pool.ts";
import { createEfs } from "../src/client.ts";
import type { Hex, PrincipalId } from "../src/core/hex.ts";
import { lookupAt } from "../src/files/folders.ts";
import { ledgerViewsAbi } from "../src/generated/abis.ts";
import { held } from "./held.ts";

const deployment = JSON.parse(
  readFileSync(join(import.meta.dirname, "../fixtures/rpc/deployment.json"), "utf8"),
);
const efs = createEfs({ rpcs: ["http://127.0.0.1:9/"], deployment });
const P = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as PrincipalId;
const BASIS = {
  blockHash: `0x${"ab".repeat(32)}`,
  blockNumber: 1n,
} as never;
const FOLDER = { kind: "folder", directory: `0x${"cd".repeat(32)}` } as const;
const FILE = `0x${"ef".repeat(32)}` as Hex;
const ZERO = `0x${"00".repeat(32)}` as Hex;

type Head = { state: number; revision: bigint; admission: bigint; target: Hex };
const head = (h: Head) => ({
  state: h.state,
  revision: h.revision,
  admission: h.admission,
  targetKind: h.state === 1 ? 2 : 0,
  prevAdmission: 0n,
  bindingOrdinal: h.state === 0 ? 0n : 9n,
  notAfter: 0,
  target: h.target,
  strength: 0,
});
const UNSET = { state: 0, revision: 0n, admission: 0n, target: ZERO };

/** A session whose one headsAt reply is (status, selectedIndex, heads). */
function session(status: number, selectedIndex: number, heads: Head[]): Session {
  const result = encodeFunctionResult({
    abi: ledgerViewsAbi,
    functionName: "headsAt",
    result: [
      status,
      head(heads[selectedIndex] ?? UNSET),
      selectedIndex,
      heads.map(head),
      {
        executionSet: ZERO,
        revision: 0,
        indexGeneration: 0,
        registryMutations: 0n,
        admissionHighWater: 0n,
        phase: 0,
      },
    ] as never,
  });
  return {
    port: { label: "unit", send: async () => [] },
    chainId: 31337,
    send: async (rs: readonly { method: string; params: unknown[] }[]) =>
      rs.map((r) => ({
        ok: true as const,
        // the pin guard's entry: the basis block, held
        result: r.method === "eth_getBlockByHash" ? held(r.params, 1n) : result,
      })),
    request: async () => ({ ok: true as const, result: "0x" }),
  } as unknown as Session;
}
const name = new TextEncoder().encode("a.txt");
const look = (s: Session, lens: PrincipalId[]) =>
  lookupAt({ efs, requests: 0 }, s, BASIS, lens, FOLDER, name, false);

describe("lookupAt: the selected entry's revision and Lens index", () => {
  it("carries the selected head's binding revision and its author's place in the Lens", async () => {
    const lens = [P(1), P(2), P(3)];
    // P(1) never stated; P(2) released (falls through); P(3)'s entry is selected, at its third statement
    const heads = [
      UNSET,
      { state: 3, revision: 2n, admission: 40n, target: ZERO },
      { state: 1, revision: 3n, admission: 41n, target: FILE },
    ];
    const r = await look(session(2, 2, heads), lens);
    expect(r).toMatchObject({
      ok: true,
      value: {
        status: "PRESENT",
        selected: { author: P(3), admission: 41n, revision: 3n, lensIndex: 2 },
        candidates: [{ author: P(3), revision: 3n }],
      },
    });
  });

  it("the first Lens author's entry is index 0, and its revision is its own, not a later candidate's", async () => {
    const heads = [
      { state: 1, revision: 1n, admission: 7n, target: FILE },
      { state: 1, revision: 5n, admission: 8n, target: FILE },
    ];
    const r = await look(session(2, 0, heads), [P(1), P(2)]);
    if (!r.ok || r.value.status !== "PRESENT") throw new Error("not PRESENT");
    expect(r.value.selected).toMatchObject({ author: P(1), revision: 1n, lensIndex: 0 });
    expect(r.value.candidates.map((c) => c.revision)).toEqual([1n, 5n]);
  });

  it("a stated head at revision 0 (or an UNSET one above it) is the endpoint's fault, never a served revision", async () => {
    const bound0 = [{ state: 1, revision: 0n, admission: 7n, target: FILE }];
    expect(await look(session(2, 0, bound0), [P(1)])).toMatchObject({
      ok: false,
      retryElsewhere: true,
      reason: { code: "RPC_ERROR" },
    });
    // the contradiction is refused on any head, not only the selected one
    const unsetAbove = [
      { state: 1, revision: 1n, admission: 7n, target: FILE },
      { state: 0, revision: 4n, admission: 0n, target: ZERO },
    ];
    expect(await look(session(2, 0, unsetAbove), [P(1), P(2)])).toMatchObject({
      ok: false,
      reason: { code: "RPC_ERROR" },
    });
  });
});
