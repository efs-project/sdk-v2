// SPDX-License-Identifier: MIT
// A block that any server named while a send was estimated counts for the rest of that send, whatever became of the server's
// gas answer: no later answer, and no guard read before a batch, comes from an earlier block or from another one at that
// height. And a batch goes on without an estimate only where a server refused for its own gas cap and so did every one
// that named a block. Offline: servers over one made-up chain, and a wallet that declines whatever it is asked.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { decodeFunctionData, encodeFunctionData, encodeFunctionResult, keccak256 } from "viem";
import { describe, expect, it } from "vitest";
import { sendPlansAsBatch } from "../src/actions/batch.ts";
import { EMPTY_GUARD, headSnapshotHash, type PartGuardHead } from "../src/actions/guard.ts";
import { type AttemptRecord, createWriter, memoryJournal } from "../src/actions/index.ts";
import { actionsHash } from "../src/actions/plan.ts";
import { sendPlan } from "../src/actions/send.ts";
import type { SequencePartInput } from "../src/actions/sequence.ts";
import type { Plan } from "../src/actions/types.ts";
import { createEfs } from "../src/client.ts";
import { type Address, type Hex, type PrincipalId, ZERO_WORD } from "../src/core/hex.ts";
import { ingressAbi, ledgerAbi, ledgerReadsAbi, ledgerViewsAbi } from "../src/generated/abis.ts";
import { keyPrincipal, nativeIntentDigest, positionKey } from "../src/protocol/keys.ts";
import { tagAction } from "../src/tags/topics.ts";

type Req = { id: number; method: string; params: readonly unknown[] };
type Reply = { result: unknown } | { error: { code: number; message: string } } | null;
const fixture = (name: string) =>
  JSON.parse(readFileSync(join(import.meta.dirname, "../fixtures/rpc", name), "utf8"));
const doc = fixture("deployment.json");
const FEE_PROBE = fixture("edit-one-approval.json").calls[8].response.result;
/** What a node says of the deployment itself: the recorded answers, true at every block here. */
const verified = fixture("pin-verified.json").calls.find((c: { request: unknown }) =>
  Array.isArray(c.request),
) as { request: Req[]; response: { result: unknown }[] };
const keyOf = (r: Req) =>
  JSON.stringify([
    r.method,
    r.method === "eth_call" ? r.params[0] : r.params.slice(0, 2),
  ]).toLowerCase();
const recorded = new Map(verified.request.map((r, i) => [keyOf(r), verified.response[i]?.result]));

const ACCOUNT = `0x${"cc".repeat(20)}` as Address;
const word = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hex;
const quantity = (n: number) => `0x${n.toString(16)}` as Hex;
const T0 = Math.floor(Date.now() / 1000) - 60;
/** The block every save here is planned at. */
const H = 1001;
const none = headSnapshotHash(0, 0n, 0n, ZERO_WORD);
const CAP = { error: { code: -32003, message: "out of gas: gas required exceeds: 20000000" } };
const LIMIT = { error: { code: -32005, message: "rate limited" } };
const GAS = { result: "0x493e0" };

/** One server: the head it is at, the block from which its chain is another one, what it says to an estimate. */
class Server {
  head = H;
  fork = Number.POSITIVE_INFINITY;
  up = true;
  /** null: the reply leaves that one out. */
  gas: Reply = GAS;
  /** Runs once, as the first estimate arrives. */
  onEstimate: (() => void) | undefined;
  /** Runs once, as the first read of the newest block after that one arrives. */
  onGuards: (() => void) | undefined;
  /** The connection closes as it is asked for gas; or every such request is over its rate limit. */
  cut = false;
  busy = false;
  /** It answers once more, and is gone. */
  leaving = false;
  estimated = false;
  /** What it is asked of this height alone, it answers from the branch it left. */
  oldAt: number | undefined;
  /** The account's next ledger nonce as this server has it. */
  nonce = 3n;
}

/** Servers, and four parts of a save: the third rests on a head that is another one from block `changedAt` on. */
function world(
  servers: Server[],
  changedAt = Number.POSITIVE_INFINITY,
  maxBatch?: number,
  guarded = true,
) {
  const hash = (s: Server, n: number) =>
    `0x${n >= s.fork ? "f1" : "e0"}${n.toString(16).padStart(62, "0")}` as Hex;
  const parts = [1, 2, 3, 4].map((n): SequencePartInput => {
    const action = tagAction(word(800), word(700 + n), 0n, n);
    const position = positionKey(action.purpose, action.subject, action.role);
    const guard: PartGuardHead = {
      position,
      principal: keyPrincipal(ACCOUNT) as PrincipalId,
      action: 0,
      term: "written",
      expected: none,
    };
    return {
      actions: [action],
      bodies: ["0x"],
      effects: [],
      gas: 300_000,
      ...(guarded ? { guard: [guard] } : {}),
    };
  });
  const third = parts[2]?.guard?.[0]?.position;
  let requests = 0;
  /** The blocks guards were read at. */
  const looked = new Set<number>();
  const answer = (s: Server, r: Req): Reply => {
    if (r.method === "eth_chainId") return { result: "0x7a69" };
    if (r.method === "eth_maxPriorityFeePerGas") return { result: "0x3b9aca00" };
    if (r.method === "eth_estimateGas") return s.gas;
    const block = (n: number) =>
      n > s.head
        ? null
        : {
            number: quantity(n),
            hash: n === doc.genesis.blockNumber ? doc.genesis.blockHash : hash(s, n),
            parentHash: hash(s, n - 1),
            timestamp: quantity(T0 + n - H),
            baseFeePerGas: "0x3b9aca00",
          };
    const numbered = (h: unknown) => {
      const n = Number(BigInt(`0x${String(h).slice(4)}`));
      return n <= s.head && hash(s, n) === h ? n : undefined;
    };
    if (r.method === "eth_getBlockByNumber") {
      const n = r.params[0] === "latest" ? s.head : Number(r.params[0]);
      const b = block(n);
      return { result: b && n === s.oldAt ? { ...b, hash: hash(new Server(), n) } : b };
    }
    if (r.method === "eth_getBlockByHash") {
      const n = numbered(r.params[0]);
      return { result: n === undefined ? null : block(n) };
    }
    const known = recorded.get(keyOf(r));
    if (known !== undefined) return { result: known };
    if (r.method !== "eth_call") return { result: null };
    const call = r.params[0] as { to?: string; data: Hex };
    const to = call.to?.toLowerCase();
    if (!to) return { result: FEE_PROBE };
    const out = (abi: unknown, functionName: string, result: unknown) => ({
      result: encodeFunctionResult({ abi, functionName, result } as never),
    });
    if (to === doc.readers.ledgerViews.toLowerCase()) {
      const { args } = decodeFunctionData({ abi: ledgerViewsAbi, data: call.data });
      const n = numbered((r.params[1] as { blockHash: Hex }).blockHash) as number;
      looked.add(n);
      const heads = (args as unknown as [Hex, Hex[], Hex[]])[2].map((p) =>
        p === third && n >= changedAt ? ([1, 1n, 9n, word(5)] as const) : null,
      );
      return out(ledgerViewsAbi, "headSnapshots", [
        heads.map((h) => (h ? headSnapshotHash(...h) : none)),
        heads.map((h) => (h ? h[3] : ZERO_WORD)),
      ]);
    }
    if (to === doc.readers.ledgerReads.toLowerCase())
      return out(ledgerReadsAbi, "publicationAt", [3, 0n, ZERO_WORD]);
    if (to === doc.ledger.toLowerCase()) {
      const f = decodeFunctionData({ abi: ledgerAbi, data: call.data }).functionName;
      if (f === "nonceOf") return out(ledgerAbi, f, [s.nonce, 0n]);
      return { result: doc.activation.executionSet };
    }
    return out(ingressAbi, "acceptanceProfileOf", `0x${"a9".repeat(32)}`);
  };
  const efs = createEfs({
    rpcs: servers.map((_, i) => ({
      url: `https://server-${i}.example/`,
      ...(maxBatch ? { maxBatch } : {}),
    })),
    deployment: doc,
    reads: { behindWaitMs: 0 },
    fetch: (async (url: string, init: { body: string }) => {
      const s = servers[Number(/\d+/.exec(url)?.[0])] as Server;
      requests++;
      const body = JSON.parse(init.body) as Req | Req[];
      const reqs = Array.isArray(body) ? body : [body];
      const run = (hook: "onEstimate" | "onGuards") => {
        const f = s[hook];
        s[hook] = undefined;
        f?.();
      };
      if (reqs.some((r) => r.method === "eth_estimateGas")) {
        s.estimated = true;
        run("onEstimate");
        if (s.cut) throw new TypeError("connection closed");
        if (s.busy) return { ok: false, status: 429, headers: { get: () => null } };
      } else if (servers.some((x) => x.estimated) && reqs.some((r) => r.params[0] === "latest"))
        run("onGuards");
      if (!s.up) throw new TypeError("connection refused");
      if (s.leaving) s.up = false;
      const out = reqs.flatMap((r) => {
        const a = answer(s, r);
        return a ? [{ jsonrpc: "2.0", id: r.id, ...a }] : [];
      });
      const text = JSON.stringify(Array.isArray(body) ? out : (out[0] ?? []));
      return { ok: true, status: 200, headers: { get: () => null }, text: async () => text };
    }) as never,
  });
  const asked: number[] = [];
  /** The ledger nonces of the calls asked for. */
  const nonces: bigint[] = [];
  const provider = {
    async request({ method, params }: { method: string; params?: unknown }): Promise<unknown> {
      if (method === "eth_accounts" || method === "eth_requestAccounts") return [ACCOUNT];
      if (method === "eth_chainId") return "0x7a69";
      if (method === "wallet_getCapabilities")
        return { "0x7a69": { atomic: { status: "supported" } } };
      if (method === "wallet_sendCalls") {
        const [{ calls }] = params as [{ calls: { data: Hex }[] }];
        asked.push(calls.length);
        for (const c of calls) {
          const { args } = decodeFunctionData({ abi: ledgerAbi, data: c.data });
          nonces.push((args as unknown as [unknown, unknown, { nonce: bigint }])[2].nonce);
        }
      }
      if (method === "eth_sendTransaction") asked.push(1);
      throw Object.assign(new Error("declined"), { code: 4001 });
    },
  };
  const journal = memoryJournal();
  const writer = createWriter(efs, {
    authorizer: { kind: "eip1193", profile: "direct", provider, account: ACCOUNT },
    journal,
  });
  return {
    looked,
    asked,
    nonces,
    requests: () => requests,
    /** The four parts as one request, planned at H, or what `as` makes of those plans. */
    async batch(
      as = (plans: readonly Plan[]) => plans,
    ): Promise<{ status: string; reason?: { code: string; detail?: string } }> {
      const p = await (await writer).planSequence(parts);
      if (p.status !== "PLANNED") throw new Error(JSON.stringify(p.reason));
      const plans = as(p.plans);
      requests = 0;
      const r = await sendPlansAsBatch(efs, journal, provider, plans);
      const rows: (AttemptRecord | undefined)[] = [];
      for (const x of plans) rows.push(await journal.get(x.id));
      if (asked.length === 0) expect(rows).toEqual([undefined, undefined, undefined, undefined]);
      return r;
    },
    /** The first part alone. */
    async single() {
      const p = await (await writer).planSequence(parts.slice(0, 1));
      const plan = p.status === "PLANNED" ? p.plans[0] : undefined;
      if (!plan) throw new Error("no plan");
      const authorizer = {
        kind: "eip1193",
        profile: "direct",
        provider,
        account: ACCOUNT,
      } as const;
      const r = await sendPlan(efs, journal, authorizer, plan);
      if (asked.length === 0) expect(await journal.get(plan.id)).toBeUndefined();
      return r as { status: string; reason?: { code: string; detail?: string } };
    },
    writer,
    parts,
  };
}
const server = (o: Partial<Server> = {}) => Object.assign(new Server(), o);
const notSent = (code: string) => ({ status: "NOT_SENT", reason: { code, retry: "transient" } });
const CHANGED = H + 1;
const declined = { status: "NOT_SENT", reason: { code: "USER_REJECTED" } };

describe.concurrent("a server names a newer block and gives no gas answer", () => {
  /** The first server is rate limited at 1002; `then`: what becomes of it. */
  const limited = (o: { up: boolean; second: Partial<Server>; changed: boolean }) => {
    const a = server({ gas: LIMIT });
    const b = Object.assign(o.second instanceof Server ? o.second : server(), o.second);
    a.onEstimate = () => {
      a.head = H + 1;
      a.leaving = !o.up;
    };
    return world([a, b], o.changed ? CHANGED : undefined);
  };

  for (const up of [false, true])
    it(`the next server is still a block earlier: its estimate isn't used, and nobody is asked (${up ? "the first one stays" : "the first one is gone"})`, async () => {
      const w = limited({ up, second: {}, changed: true });
      expect(await w.batch()).toMatchObject(notSent("RPC_ERROR"));
      expect(w.asked).toEqual([]);
    });

  it("the next server is there too: the change is seen; and with nothing changed the wallet is asked once", async () => {
    const changed = limited({ up: false, second: { head: H + 1 }, changed: true });
    expect(await changed.batch()).toMatchObject({ status: "STALE" });
    expect(changed.asked).toEqual([]);
    const same = limited({ up: false, second: { head: H + 1 }, changed: false });
    expect(await same.batch()).toMatchObject(declined);
    expect(same.asked).toEqual([4]);
    expect([...same.looked]).toEqual([H + 1]);
  });

  it("the next server gets there while it is asked: its estimate is used, and the wallet is asked once", async () => {
    const second = server();
    second.onEstimate = () => {
      setTimeout(() => {
        second.head = H + 1;
      }, 100);
    };
    const w = limited({ up: false, second, changed: false });
    expect(await w.batch()).toMatchObject(declined);
    expect(w.asked).toEqual([4]);
    expect([...w.looked]).toEqual([H + 1]);
  });

  it("the next server has another block there, or under a later one: stopped", async () => {
    for (const head of [H + 1, H + 2]) {
      const w = limited({ up: false, second: { head, fork: H + 1 }, changed: false });
      expect(await w.batch()).toMatchObject(notSent("REORGED"));
      expect(w.asked).toEqual([]);
    }
  });

  it("the plan's own block, named by the first server, is another one on the next: stopped", async () => {
    const a = server({ gas: LIMIT });
    const w = world([a, server({ fork: H })]);
    expect(await w.batch()).toMatchObject(notSent("REORGED"));
    expect(w.asked).toEqual([]);
  });

  it("a send of its own: not from an earlier block, and not from another one", async () => {
    const lag = limited({ up: false, second: {}, changed: false });
    expect(await lag.single()).toMatchObject(notSent("RPC_ERROR"));
    expect(lag.asked).toEqual([]);
    const fork = limited({ up: false, second: { head: H + 1, fork: H + 1 }, changed: false });
    expect(await fork.single()).toMatchObject(notSent("REORGED"));
    expect(fork.asked).toEqual([]);
    const fine = limited({ up: false, second: { head: H + 1 }, changed: false });
    expect(await fine.single()).toMatchObject(declined);
    expect(fine.asked).toEqual([1]);
  });
});

describe.concurrent("a batch without an estimate", () => {
  it("every server is rate limited: nobody is asked, nothing is kept, and the whole batch goes once one answers", async () => {
    const s = [server({ gas: LIMIT }), server({ gas: LIMIT })];
    const w = world(s);
    expect(await w.batch()).toMatchObject(notSent("RPC_ERROR"));
    const writer = await w.writer;
    const first = await writer.runSequence(w.parts, { settleMs: 0 });
    expect(first).toMatchObject({
      state: "NOT_STARTED",
      reason: {
        code: "RPC_ERROR",
        retry: "transient",
        detail: expect.stringMatching(/^no gas estimate: .*rate limited/),
      },
    });
    expect(w.asked).toEqual([]);
    for (const x of s) x.gas = GAS;
    await writer.resume(first.sequenceId, { settleMs: 0 });
    expect(w.asked).toEqual([4]); // no smaller than before
  });

  it("every server refuses for its own cap: the batch goes on, a send of its own doesn't", async () => {
    const w = world([server({ gas: CAP }), server({ gas: CAP })]);
    expect(await w.batch()).toMatchObject(declined);
    expect(w.asked).toEqual([4]);
    const one = world([server({ gas: CAP }), server({ gas: CAP })]);
    expect(await one.single()).toMatchObject({
      status: "NOT_SENT",
      reason: { code: "RPC_ERROR", rpcGasCap: 20_000_000n },
    });
    expect(one.asked).toEqual([]);
  });

  it("one is capped and the other gone for good: it goes on, with the guards read where the capped one was", async () => {
    for (const goneFirst of [true, false])
      for (const changed of [false, true]) {
        const capped = server({ gas: CAP });
        capped.onEstimate = () => {
          capped.head = H + 1;
        };
        const gone = server();
        gone.onEstimate = () => {
          gone.up = false;
        };
        const w = world(goneFirst ? [gone, capped] : [capped, gone], changed ? CHANGED : undefined);
        expect(await w.batch()).toMatchObject(changed ? { status: "STALE" } : declined);
        expect(w.asked).toEqual(changed ? [] : [4]);
        expect([...w.looked]).toEqual([H + 1]);
      }
  });

  it("one is capped and another one answers otherwise (rate limited, no number, a refusal of its own): it stops", async () => {
    const others: Reply[] = [
      LIMIT,
      { result: "0x" },
      { error: { code: -32000, message: "header not found" } },
    ];
    for (const gas of others)
      for (const order of [0, 1]) {
        const s = [server({ gas: CAP }), server({ gas })];
        const w = world(order ? s.reverse() : s);
        expect(await w.batch()).toMatchObject(notSent("RPC_ERROR"));
        expect(w.asked).toEqual([]);
      }
  });

  it("one is capped and another one is behind the plan (and may be gone the next moment), or on another block: it stops", async () => {
    for (const [second, gone] of [
      [{ head: H - 1 }, false],
      [{ head: H - 1 }, true],
      [{ fork: H }, false],
    ] as const) {
      const capped = server({ gas: CAP });
      const other = server();
      capped.onEstimate = () => {
        Object.assign(other, second);
      };
      other.onEstimate = () => {
        other.leaving = gone;
      };
      const w = world([capped, other]);
      expect((await w.batch()).status).toBe("NOT_SENT");
      expect(w.asked).toEqual([]);
    }
  });

  it("one is capped and another one names a block and is gone before its gas answer: it stops, and goes on when that one says nothing at all", async () => {
    for (const lostFirst of [true, false])
      for (const perPost of [undefined, 1]) {
        // The reply lacks the gas, or the connection closes between two requests.
        const lost = server({ gas: null, ...(perPost ? { cut: true } : {}) });
        const capped = server({ gas: CAP });
        const w = world(lostFirst ? [lost, capped] : [capped, lost], undefined, perPost);
        expect(await w.batch()).toMatchObject(notSent("RPC_ERROR"));
        expect(w.asked).toEqual([]);
        lost.up = false;
        w.looked.clear();
        expect(await w.batch()).toMatchObject(declined);
        expect(w.asked).toEqual([4]);
        expect([...w.looked]).toEqual([H]);
      }
  });

  it("a server that refuses the whole request named no block: it doesn't count", async () => {
    const busy = server({ busy: true });
    const w = world([server({ gas: CAP }), busy]);
    expect(await w.batch()).toMatchObject(declined);
    expect(w.asked).toEqual([4]);
  });
});

describe.concurrent("a server names a newer block as the guards are read, and is gone", () => {
  /** Both estimate at 1001; the first is at 1002 when the guards are read, and says no more than that. */
  const lost = (second: Partial<Server>, changed: boolean) => {
    const a = server();
    const b = server();
    a.onGuards = () => {
      a.head = H + 1;
      a.leaving = true;
      Object.assign(b, second);
    };
    return world([a, b], changed ? CHANGED : undefined);
  };
  it("the next one is a block earlier: nobody is asked", async () => {
    const w = lost({}, true);
    expect(await w.batch()).toMatchObject(notSent("BEHIND"));
    expect(w.asked).toEqual([]);
  });
  it("the next one is there: the change is seen, or the wallet is asked once", async () => {
    const changed = lost({ head: H + 1 }, true);
    expect(await changed.batch()).toMatchObject({ status: "STALE" });
    const same = lost({ head: H + 1 }, false);
    expect(await same.batch()).toMatchObject(declined);
    expect([changed.asked, same.asked]).toEqual([[], [4]]);
  });
  it("the next one has another block there, or under a later one: stopped", async () => {
    for (const head of [H + 1, H + 2]) {
      const w = lost({ head, fork: H + 1 }, false);
      expect(await w.batch()).toMatchObject(notSent("REORGED"));
      expect(w.asked).toEqual([]);
    }
  });
  it("one is a block earlier and one has another block there: stopped by that one", async () => {
    const [a, late, other] = [server(), server(), server()];
    a.onGuards = () => {
      a.head = H + 1;
      a.leaving = true;
      Object.assign(other, { head: H + 1, fork: H + 1 });
    };
    const w = world([a, late, other]);
    expect(await w.batch()).toMatchObject(notSent("REORGED"));
    expect(w.asked).toEqual([]);
  });
});

/** `plan` signed with other terms: whole as a plan. */
const signed = (plan: Plan, over: Partial<Pick<Plan, "nonce" | "executionSet">>): Plan => {
  const p = { ...plan, ...over };
  const guard = p.guard ?? EMPTY_GUARD;
  const ctx = {
    nonce: p.nonce,
    deadline: p.deadline,
    expectedExecutionSet: p.executionSet,
    expectedAcceptanceProfile: p.acceptanceProfile,
  };
  const calldata = encodeFunctionData({
    abi: ledgerAbi,
    functionName: "execute",
    args: [p.actions as never, p.bodies, ctx, guard],
  });
  const digest = nativeIntentDigest({
    realmId: p.realmId,
    principal: p.principal,
    ...ctx,
    guardHash: keccak256(guard),
    actionsHash: actionsHash(p.actions),
  });
  return { ...p, calldata, digest, id: digest };
};

describe.concurrent("the account's own next number, where the guards are read", () => {
  /**
   * One address with another server behind it for each request: the estimate at 1002, and the guards at `head` of another
   * branch, where the account's next number is `nonce`. What is asked of height 1002 alone reaches the first one.
   */
  const branch = (head: number, nonce: bigint) => {
    const s = server();
    s.onEstimate = () => {
      s.head = H + 1;
    };
    s.onGuards = () => {
      Object.assign(s, { head, fork: H + 1, nonce, oldAt: H + 1 });
    };
    return world([s]);
  };

  it("used by another device on another branch, which every guard agrees with: stopped", async () => {
    for (const head of [H + 2, H + 3]) {
      const w = branch(head, 4n);
      expect(await w.batch()).toMatchObject({ status: "STALE" });
      expect(w.asked).toEqual([]);
    }
  });

  it("on another branch, and still free: the wallet is asked once", async () => {
    const w = branch(H + 2, 3n);
    expect(await w.batch()).toMatchObject(declined);
    expect(w.asked).toEqual([4]);
  });

  it("an earlier publication of the account is undone there: stopped", async () => {
    const w = branch(H + 2, 2n);
    expect(await w.batch()).toMatchObject({ status: "STALE" });
    expect(w.asked).toEqual([]);
  });

  it("no part has a guard: read all the same", async () => {
    for (const nonce of [3n, 4n]) {
      const s = server();
      s.onGuards = () => {
        s.nonce = nonce;
      };
      const w = world([s], undefined, undefined, false);
      expect(await w.batch()).toMatchObject(nonce === 3n ? declined : { status: "STALE" });
      expect(w.asked).toEqual(nonce === 3n ? [4] : []);
    }
  });

  it("after such a stop the save goes with new plans", async () => {
    const s = server();
    s.onGuards = () => {
      s.nonce = 4n;
    };
    const w = world([s]);
    const writer = await w.writer;
    const first = await writer.runSequence(w.parts, { settleMs: 0 });
    expect(first).toMatchObject({ state: "NOT_STARTED", reason: { code: "STALE" } });
    expect(w.asked).toEqual([]);
    await writer.resume(first.sequenceId, { settleMs: 0 });
    expect(w.asked).toEqual([4]);
    expect(w.nonces).toEqual([4n, 5n, 6n, 7n]);
  });

  it("numbers that don't follow one another: refused before anybody is asked", async () => {
    for (const nonces of [
      [3n, 4n, 6n, 7n],
      [3n, 4n, 4n, 5n],
      [4n, 3n, 5n, 6n],
    ]) {
      const w = world([server()]);
      const r = await w.batch((plans) =>
        plans.map((p, i) => signed(p, { nonce: nonces[i] as bigint })),
      );
      expect(r).toMatchObject({ status: "NOT_SENT", reason: { code: "INVALID", retry: "never" } });
      expect([w.requests(), w.asked]).toEqual([0, []]);
    }
  });

  it("a part planned for other contracts than those that are there: stopped", async () => {
    const w = world([server()]);
    const r = await w.batch((plans) =>
      plans.map((p, i) => (i === 3 ? signed(p, { executionSet: word(0xe5) }) : p)),
    );
    expect(r).toMatchObject({ status: "STALE" });
    expect(w.asked).toEqual([]);
  });
});
