// SPDX-License-Identifier: MIT
// topicItemsMerged, two read bugs from the 2026-12-04 hunt (each test failed before its fix):
//   - a merged page that read every list whole in one call, but left rows over for its cursor, said coverage
//     COMPLETE: the whole listing was not on the page;
//   - the synonym set was read without the caller's atLeast, so on a lagging endpoint a save another tab handed over
//     showed through the topic's own list only, while the page claimed a basis at or after the save.
// Account 82 of anvil's public development mnemonic (used by no other test file).
import { readFileSync } from "node:fs";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { createWriter, memoryJournal } from "../../src/actions/index.ts";
import type { FetchLike } from "../../src/chain/rpc.ts";
import { createEfs } from "../../src/client.ts";
import type { Address, Hex, PrincipalId } from "../../src/core/hex.ts";
import {
  homeId,
  type MergedCursor,
  type MergedPage,
  planSame,
  planTag,
  topicItemsMerged,
} from "../../src/tags/index.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8"));
const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
const MNEMONIC = "test test test test test test test test test test test junk";
const kit = mnemonicToAccount(MNEMONIC, { addressIndex: 82 });

async function rpc(url: string, method: string, params: unknown[] = []): Promise<unknown> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const j = (await res.json()) as { result?: unknown; error?: { message: string } };
  if (j.error) throw new Error(j.error.message);
  return j.result;
}
const headOf = async () => BigInt((await rpc(fixture.rpcUrl, "eth_blockNumber")) as Hex);

const writer = () =>
  createWriter(efs, {
    authorizer: { kind: "local", profile: "direct", account: kit },
    journal: memoryJournal(),
  });
type W = Awaited<ReturnType<typeof writer>>;
let w: W;
let me: PrincipalId;
const mine = () => ({ principals: [me] });

const run = async (planned: Promise<unknown>) => {
  const p = (await planned) as { status: string; parts?: unknown[] };
  if (p.status !== "PLANNED") throw new Error(`not planned: ${p.status}`);
  expect((await w.runSequence(p.parts as never)).state).toBe("COMPLETE");
};
const addr = (n: number) => `0x${"b8".repeat(18)}${n.toString(16).padStart(4, "0")}` as Address;
const thing = (n: number) => homeId(addr(n));
const tag = (topic: string[], n: number) =>
  run(planTag(efs, w, { topic, targets: [{ kind: "address", address: addr(n) }] }));
const same = (topic: string[], other: string[]) => run(planSame(efs, w, { topic, other }));
const present = (p: MergedPage) => {
  if (p.status !== "PRESENT") throw new Error(`${p.status}: ${p.reason.detail}`);
  return p;
};

beforeAll(async () => {
  await rpc(fixture.rpcUrl, "anvil_setBalance", [kit.address, "0x56bc75e2d63100000"]);
  w = await writer();
  me = w.principal;
});

describe("merged coverage", () => {
  it("a page that leaves rows for its cursor is PARTIAL, though every list was read whole", async () => {
    await same(["mr-cov-1"], ["mr-cov-2"]);
    for (let n = 1; n <= 4; n++) await tag([n % 2 ? "mr-cov-1" : "mr-cov-2"], n);
    const p1 = present(
      await topicItemsMerged(efs, ["mr-cov-1"], { view: "mine", lens: mine(), rows: 2 }),
    );
    expect(p1.rows.map((r) => r.thing)).toEqual([thing(4), thing(3)]);
    expect(p1.finished).toBe(false);
    expect(p1.coverage).toBe("PARTIAL");
    const p2 = present(
      await topicItemsMerged(efs, ["mr-cov-1"], {
        view: "mine",
        lens: mine(),
        rows: 2,
        cursor: p1.next as MergedCursor,
      }),
    );
    expect(p2.rows.map((r) => r.thing)).toEqual([thing(2), thing(1)]);
    expect(p2.finished).toBe(true);
    // Read whole on one page: COMPLETE.
    const all = present(await topicItemsMerged(efs, ["mr-cov-1"], { view: "mine", lens: mine() }));
    expect(all.rows).toHaveLength(4);
    expect(all.coverage).toBe("COMPLETE");
  });
});

/** Two endpoints over the fixture: "lag" answers `latest` with the block `lag.by` below the head. */
function endpoints() {
  const lag = { by: 0 };
  const fetchImpl: FetchLike = async (url, init) => {
    const lagging = String(url).includes("lag.test");
    type Req = { id: unknown; method: string; params?: unknown[] };
    const body = JSON.parse(init.body as string) as Req | Req[];
    const one = async (req: Req) => {
      if (
        lagging &&
        lag.by > 0 &&
        req.method === "eth_getBlockByNumber" &&
        req.params?.[0] === "latest"
      ) {
        const n = (await headOf()) - BigInt(lag.by);
        const block = await rpc(fixture.rpcUrl, "eth_getBlockByNumber", [
          `0x${n.toString(16)}`,
          false,
        ]);
        return { jsonrpc: "2.0", id: req.id, result: block };
      }
      const res = await fetch(fixture.rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(req),
      });
      return res.json();
    };
    const out = Array.isArray(body) ? await Promise.all(body.map(one)) : await one(body);
    const text = JSON.stringify(out);
    return {
      ok: true,
      status: 200,
      headers: { get: () => "application/json" },
      text: async () => text,
      arrayBuffer: async () => new TextEncoder().encode(text).buffer as ArrayBuffer,
    };
  };
  return {
    lag,
    fetch: fetchImpl,
    rpcs: [
      { url: "http://lag.test/", label: "lag" },
      { url: "http://fresh.test/", label: "fresh" },
    ],
  };
}

describe("merged reads honour atLeast", () => {
  it("the synonym set is read at or after atLeast, like the page it is merged into", async () => {
    await tag(["mr-at-1"], 11);
    await tag(["mr-at-2"], 12);
    await same(["mr-at-1"], ["mr-at-2"]); // the save another tab hands over as atLeast
    const saved = await headOf();
    const e = endpoints();
    const other = createEfs({
      rpcs: e.rpcs,
      deployment,
      fetch: e.fetch,
      reads: { behindWaitMs: 300 },
    });
    e.lag.by = 1; // the first endpoint is one block behind the save
    const page = present(
      await topicItemsMerged(other, ["mr-at-1"], {
        view: "mine",
        lens: mine(),
        atLeast: { blockNumber: saved },
      }),
    );
    expect(page.basis.blockNumber >= saved).toBe(true);
    expect(page.lists.map((l) => l.how)).toEqual(["self", "same"]);
    expect(page.rows.map((r) => r.thing)).toEqual([thing(12), thing(11)]);
  });
});
