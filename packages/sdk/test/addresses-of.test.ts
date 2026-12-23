// SPDX-License-Identifier: MIT
// efs.lens.addressesOf: the addresses of many authors, from the ledger's own record of each one's first publication.
// Only an address the id is made of counts, from a server or from the device. The chain here is a set of first
// publications behind the SDK's own reads, down to the JSON-RPC requests.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { decodeFunctionData, encodeFunctionResult, getAddress } from "viem";
import { describe, expect, it } from "vitest";
import { type ByteStore, memoryByteStore } from "../src/cache/stores.ts";
import { createEfs } from "../src/client.ts";
import type { Address, Hex, PrincipalId } from "../src/core/hex.ts";
import { ledgerReadsAbi } from "../src/generated/abis.ts";
import { contractPrincipal, keyPrincipal } from "../src/protocol/keys.ts";

const doc = JSON.parse(
  readFileSync(join(import.meta.dirname, "../fixtures/rpc/deployment.json"), "utf8"),
) as Record<string, unknown>;
const plain = createEfs({ rpcs: ["http://none.test/"], deployment: doc });
const origin = plain.deployment.realmOrigin;
const ZERO = `0x${"0".repeat(64)}` as Hex;
const word = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hex;
const account = (n: number) => `0x${(0xc0de0000 + n).toString(16).padStart(40, "1")}` as Address;
const idOf = (a: Address) => contractPrincipal(origin, a);
const block = { number: "0x64", hash: word(0xb10c), timestamp: "0x65000000" };

type Row = { author: Address; digest?: Hex; evidence?: Record<string, unknown> };
/** What one server knows: each author's first publication, and what it says wrongly or not at all. */
type Server = {
  first?: Map<PrincipalId, Row>;
  down?: boolean;
  /** Ids whose calls fail alone. */
  fails?: ReadonlySet<PrincipalId>;
  /** The most calls in one request that it answers. */
  most?: number;
};
const publishing = (...accounts: Address[]): Map<PrincipalId, Row> =>
  new Map(accounts.map((a) => [idOf(a), { author: a }]));

function client(
  servers: Server[],
  o: { store?: ByteStore; doc?: unknown; maxBatch?: number } = {},
) {
  const log: { host: number; calls: string[] }[] = [];
  let pins = 0;
  const efs = createEfs({
    rpcs: servers.map((_, i) => ({
      url: `http://s${i}.test/`,
      ...(o.maxBatch ? { maxBatch: o.maxBatch } : {}),
    })),
    deployment: o.doc ?? doc,
    ...(o.store ? { cache: { bytes: o.store } } : {}),
    fetch: (async (url: string, init: { body: string }) => {
      const host = Number(/s(\d+)\./.exec(url)?.[1]);
      const server = servers[host] as Server;
      const body = JSON.parse(init.body);
      const list = (Array.isArray(body) ? body : [body]) as {
        id: number;
        method: string;
        params: unknown[];
      }[];
      const order = [...(server.first ?? new Map<PrincipalId, Row>())];
      const calls: string[] = [];
      const reply = (r: (typeof list)[number]): unknown => {
        if (r.method === "eth_chainId") return `0x${plain.deployment.chainId.toString(16)}`;
        if (r.method !== "eth_call") return block;
        const { functionName, args } = decodeFunctionData({
          abi: ledgerReadsAbi,
          data: (r.params[0] as { data: Hex }).data,
        }) as unknown as { functionName: string; args: [Address, Hex | bigint, bigint] };
        calls.push(functionName);
        if (functionName === "publicationAt") {
          const id = args[1] as PrincipalId;
          expect(args[2]).toBe(0n);
          if (server.fails?.has(id)) throw new Error("out of gas");
          const at = order.findIndex(([x]) => x === id);
          return encodeFunctionResult({
            abi: ledgerReadsAbi,
            functionName: "publicationAt",
            result:
              at < 0 ? [3, 0n, ZERO] : [2, BigInt(at + 1), order[at]?.[1].digest ?? word(at + 7)],
          } as never);
        }
        const at = Number(args[1]) - 1;
        const [id, row] = order[at] as [PrincipalId, Row];
        return encodeFunctionResult({
          abi: ledgerReadsAbi,
          functionName: "evidence",
          result: [
            2,
            {
              principalId: id,
              author: row.author,
              submitter: row.author,
              proofKind: 1,
              principalKind: 2,
              verifierProfile: 0,
              firstAdmission: 1n,
              leafCount: 1,
              nonce: 0n,
              deadline: 0n,
              basisBlock: 1n,
              executionSet: ZERO,
              intentDigest: word(at + 7),
              actionsHash: ZERO,
              acceptanceProfile: ZERO,
              indexObligations: ZERO,
              readSetHash: ZERO,
              witness0: ZERO,
              witness1: ZERO,
              v: 0,
              imported: false,
              guarded: false,
              retention: 0,
              revision: 0,
              executionBound: false,
              acceptanceBound: false,
              publicationId: ZERO,
              ...row.evidence,
            },
          ],
        } as never);
      };
      if (server.down) throw new Error("connection refused");
      if (server.most && list.filter((r) => r.method === "eth_call").length > server.most)
        throw new Error("too large");
      const out = list.map((r) => {
        try {
          return { jsonrpc: "2.0", id: r.id, result: reply(r) };
        } catch (e) {
          return { jsonrpc: "2.0", id: r.id, error: { code: -32000, message: String(e) } };
        }
      });
      if (calls.length) log.push({ host, calls });
      return new Response(JSON.stringify(Array.isArray(body) ? out : out[0]));
    }) as never,
  });
  const at = async () => {
    pins++;
    return {
      status: "VERIFIED",
      basis: {
        chainId: plain.deployment.chainId,
        blockNumber: 100n,
        blockHash: block.hash,
        timestamp: 1n,
        executionSet: ZERO,
        admissions: 0n,
        endpoint: "x",
      },
      live: {},
      evidence: { attempts: [], requests: 0 },
    };
  };
  // the lens tools hold the client they were made in: the pin is put on that one
  const own = { ...efs, at } as unknown as typeof efs;
  return {
    ask: (ids: readonly PrincipalId[], opts?: { signal?: AbortSignal }) =>
      addressesOf(own, ids, opts),
    log,
    pins: () => pins,
    calls: () => log.reduce((n, b) => n + b.calls.length, 0),
  };
}
const { addressesOf } = await import("../src/files/addresses.ts");
const present = (id: PrincipalId, a: Address, kind: "key" | "contract" = "contract") => ({
  status: "PRESENT",
  id,
  address: getAddress(a),
  account: kind,
});

describe("addressesOf", () => {
  it("a contract that has published: its address, by two calls, at one block", async () => {
    const [a, b] = [account(1), account(2)];
    const c = client([{ first: publishing(a, b) }]);
    const r = await c.ask([idOf(b), idOf(a)]);
    expect(r).toMatchObject({
      kind: "efs.addresses",
      status: "PRESENT",
      rows: [present(idOf(b), b), present(idOf(a), a)],
      basis: { blockHash: block.hash },
      evidence: { requests: 4 },
    });
    expect(c.log.map((x) => x.calls)).toEqual([
      ["publicationAt", "publicationAt"],
      ["evidence", "evidence"],
    ]);
    // displayOf takes them as they are
    expect(plain.lens.displayOf(idOf(a), { contracts: [a] })).toEqual({
      kind: "contract",
      address: getAddress(a),
    });
  });

  it("an account's is in its id: nothing is asked, not even the block; nor for an empty list or the zero word", async () => {
    const c = client([{ down: true }]);
    const [k, l] = [keyPrincipal(account(3)), keyPrincipal(account(4))];
    const r = await c.ask([k, l, k.toUpperCase().replace("0X", "0x") as PrincipalId]);
    expect(r).toEqual({
      kind: "efs.addresses",
      status: "PRESENT",
      rows: [
        present(k, account(3), "key"),
        present(l, account(4), "key"),
        present(k, account(3), "key"),
      ],
      evidence: { attempts: [], requests: 0 },
    });
    expect(await c.ask([])).toMatchObject({ status: "PRESENT", rows: [] });
    expect(await c.ask([ZERO as PrincipalId])).toMatchObject({
      rows: [{ status: "ABSENT_PROVEN", id: ZERO }],
    });
    expect(c.pins()).toBe(0);
  });

  it("never published, and couldn't be read, are two things, each in its own row", async () => {
    const [a, never, stuck] = [account(1), account(2), account(3)].map(idOf) as [
      PrincipalId,
      PrincipalId,
      PrincipalId,
    ];
    const c = client([{ first: publishing(account(1)), fails: new Set([stuck]) }]);
    const r = await c.ask([never, stuck, a, never]);
    expect(r).toMatchObject({
      status: "PRESENT",
      rows: [
        { status: "ABSENT_PROVEN", id: never },
        { status: "UNKNOWN", id: stuck, reason: { code: "RPC_ERROR" } },
        present(a, account(1)),
        { status: "ABSENT_PROVEN", id: never },
      ],
    });
    // each id once, however often it is asked for
    expect(c.log[0]?.calls).toHaveLength(3);
    // nothing at all: the whole answer says so
    expect(await client([{ down: true }]).ask([a, never])).toMatchObject({
      status: "UNKNOWN",
      reason: { code: "RPC_UNAVAILABLE" },
    });
    // an account beside them is still known
    expect(await client([{ down: true }]).ask([a, keyPrincipal(account(9))])).toMatchObject({
      status: "PRESENT",
      rows: [{ status: "UNKNOWN", id: a }, { status: "PRESENT" }],
    });
  });

  it("a server that names another address, another author or another publication is not believed: the next one is", async () => {
    const a = account(1);
    const good = publishing(a);
    const lie = (row: Partial<Row>): Server => ({
      first: new Map([[idOf(a), { author: a, ...row }]]),
    });
    for (const bad of [
      lie({ author: account(2) }),
      lie({ digest: word(99) }),
      lie({ evidence: { principalId: idOf(account(2)) } }),
      lie({ evidence: { nonce: 1n } }),
    ]) {
      const c = client([bad, { first: good }]);
      expect(await c.ask([idOf(a)])).toMatchObject({ rows: [present(idOf(a), a)] });
      expect(new Set(c.log.map((x) => x.host))).toEqual(new Set([0, 1]));
      expect(await client([bad]).ask([idOf(a)])).toMatchObject({
        status: "UNKNOWN",
        reason: { code: "RPC_ERROR", retry: "transient" },
      });
    }
  });

  it("an author whose publication names no address its id is made of has none, and no other server is asked", async () => {
    const a = account(1);
    for (const evidence of [
      { imported: true },
      { proofKind: 2 },
      { principalKind: 1 },
      { verifierProfile: 1 },
    ]) {
      const c = client([
        { first: new Map([[idOf(a), { author: a, evidence }]]) },
        { first: publishing(a) },
      ]);
      expect(await c.ask([idOf(a)])).toMatchObject({
        rows: [
          {
            status: "UNKNOWN",
            id: idOf(a),
            reason: { code: "UNSUPPORTED_PROFILE", retry: "never" },
          },
        ],
      });
      expect(new Set(c.log.map((x) => x.host))).toEqual(new Set([0]));
    }
  });

  it("a hundred, on a server that takes few at a time: two rounds in pieces, only what is missing from the next one", async () => {
    const all = Array.from({ length: 100 }, (_, i) => account(i));
    const ids = all.map(idOf);
    const few = client([{ first: publishing(...all), most: 7 }]);
    expect(await few.ask(ids)).toMatchObject({ rows: all.map((a) => present(idOf(a), a)) });
    const half = client([
      { first: publishing(...all), fails: new Set(ids.slice(50)) },
      { first: publishing(...all) },
    ]);
    expect(await half.ask(ids)).toMatchObject({ rows: all.map((a) => present(idOf(a), a)) });
    const second = half.log.filter((x) => x.host === 1).flatMap((x) => x.calls);
    expect(second.filter((x) => x === "publicationAt")).toHaveLength(50);
    expect(half.log.length).toBeLessThan(12);
  });

  it("fifty contracts: four requests the first time, none the second", async () => {
    const all = Array.from({ length: 50 }, (_, i) => account(i));
    const c = client([{ first: publishing(...all) }]);
    for (const requests of [4, 4]) {
      expect(await c.ask(all.map(idOf))).toMatchObject({
        rows: all.map((a) => present(idOf(a), a)),
      });
      expect(c.log).toHaveLength(requests);
    }
  });

  it("kept on the device: the second time nothing is asked, by another client of the same store too", async () => {
    const [a, b] = [account(1), account(2)];
    const store = memoryByteStore();
    const c = client([{ first: publishing(a, b) }], { store });
    await c.ask([idOf(a), idOf(b)]);
    const again = client([{ down: true }], { store });
    expect(await again.ask([idOf(b), idOf(a)])).toEqual({
      kind: "efs.addresses",
      status: "PRESENT",
      rows: [present(idOf(b), b), present(idOf(a), a)],
      evidence: { attempts: [], requests: 0 },
    });
    expect(again.pins()).toBe(0);
  });

  it("never published is not kept: once it has published, it is found", async () => {
    const a = account(1);
    const store = memoryByteStore();
    const server: Server = {};
    const c = client([server], { store });
    expect(await c.ask([idOf(a)])).toMatchObject({ rows: [{ status: "ABSENT_PROVEN" }] });
    server.first = publishing(a);
    expect(await c.ask([idOf(a)])).toMatchObject({ rows: [present(idOf(a), a)] });
  });

  it("a kept address is checked when it is read: a damaged one, or a store that fails, is read anew", async () => {
    const a = account(1);
    const entries = new Map<Hex, Uint8Array>();
    const store: ByteStore = {
      get: async (k) => entries.get(k),
      put: async (k, v) => void entries.set(k, v),
    };
    await client([{ first: publishing(a) }], { store }).ask([idOf(a)]);
    expect(entries.size).toBe(1);
    const [key] = entries.keys() as Iterable<Hex>;
    for (const bad of [new Uint8Array(20).fill(7), new Uint8Array(3), new Uint8Array(0)]) {
      entries.set(key as Hex, bad);
      const c = client([{ first: publishing(a) }], { store });
      expect(await c.ask([idOf(a)])).toMatchObject({ rows: [present(idOf(a), a)] });
      expect(c.calls()).toBe(2);
    }
    const broken: ByteStore = {
      get: async () => Promise.reject(new Error("no")),
      put: async () => Promise.reject(new Error("full")),
    };
    expect(
      await client([{ first: publishing(a) }], { store: broken }).ask([idOf(a)]),
    ).toMatchObject({
      rows: [present(idOf(a), a)],
    });
  });

  it("the answer never waits for the store: every address is handed over, and none is waited for", async () => {
    const all = Array.from({ length: 50 }, (_, i) => account(i));
    let puts = 0;
    const store: ByteStore = {
      get: async () => undefined,
      put: () => {
        puts++;
        return new Promise(() => {}); // a store that never finishes
      },
    };
    expect(
      await client([{ first: publishing(...all) }], { store }).ask(all.map(idOf)),
    ).toMatchObject({
      rows: all.map((a) => present(idOf(a), a)),
    });
    expect(puts).toBe(50);
  });

  it("two ledgers on one store keep apart", async () => {
    const a = account(1);
    const entries = new Map<Hex, Uint8Array>();
    const store: ByteStore = {
      get: async (k) => entries.get(k),
      put: async (k, v) => void entries.set(k, v),
    };
    await client([{ first: publishing(a) }], { store }).ask([idOf(a)]);
    const [first] = entries.keys();
    const chain = doc["chain"] as Record<string, unknown> | undefined;
    const other = createEfs({ rpcs: ["http://none.test/"], deployment: doc });
    const elsewhere = {
      ...other,
      deployment: { ...other.deployment, chainId: other.deployment.chainId + 1 },
      _internal: { ...other._internal, cache: { ...other._internal.cache, bytes: store } },
    } as typeof other;
    expect(chain).toBeDefined();
    const asked: Hex[] = [];
    const spy: ByteStore = {
      get: async (k) => {
        asked.push(k);
        return entries.get(k);
      },
      put: store.put,
    };
    (elsewhere._internal.cache as { bytes: ByteStore }).bytes = spy;
    const r = await addressesOf(
      {
        ...elsewhere,
        at: async () => ({
          status: "UNKNOWN",
          reason: { code: "BEHIND", retry: "transient" },
          evidence: { attempts: [], requests: 0 },
        }),
      } as never,
      [idOf(a)],
    );
    expect(r).toMatchObject({ status: "UNKNOWN", reason: { code: "BEHIND" } });
    expect(asked).toHaveLength(1);
    expect(asked[0]).not.toBe(first);
  });

  it("a word that is no id, or no list, is a mistake; an aborted read throws", async () => {
    const c = client([{}]);
    for (const bad of [["0x12"], [account(1)], [undefined], ["everyone"], "0x", undefined])
      await expect(c.ask(bad as never)).rejects.toMatchObject({ code: "MISUSE" });
    expect(c.pins()).toBe(0);
    expect(plain.lens.addressesOf([keyPrincipal(account(1))])).toBeInstanceOf(Promise);
    expect(await plain.lens.addressesOf([keyPrincipal(account(1))])).toMatchObject({
      rows: [present(keyPrincipal(account(1)), account(1), "key")],
    });
  });
});
