// SPDX-License-Identifier: MIT
// A wallet that takes several parts at once (wallet_sendCalls) gets them only when every part's guard still holds: the
// first part alone can be estimated, so what the others rest on is read before the ask, at the block of the estimate or a
// later one. The wallet here mines a batch's calls one after the other: it shows what is asked for, and nothing of a
// wallet that lands all or none. Accounts 988 and 989 of anvil's public development mnemonic (used by no other test
// file), impersonated.
import { readFileSync } from "node:fs";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { headSnapshotHash } from "../../src/actions/guard.ts";
import { createWriter, memoryJournal } from "../../src/actions/index.ts";
import type { SequencePartInput } from "../../src/actions/sequence.ts";
import { createEfs } from "../../src/client.ts";
import { type Address, type PrincipalId, ZERO_WORD } from "../../src/core/hex.ts";
import { keyPrincipal } from "../../src/protocol/keys.ts";
import { planTag } from "../../src/tags/index.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8")) as Record<string, unknown>;
const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
const [ME, OTHER] = [989, 988].map((addressIndex) =>
  mnemonicToAccount("test test test test test test test test test test test junk", {
    addressIndex,
  }).address.toLowerCase(),
) as [Address, Address];
const RUN = Date.now().toString(36);
const rpc = async (method: string, params: unknown[] = []): Promise<unknown> => {
  const r = await fetch(fixture.rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const j = (await r.json()) as { result?: unknown; error?: { code: number; message: string } };
  if (j.error) throw Object.assign(new Error(j.error.message), { code: j.error.code });
  return j.result;
};
const sent = async () => Number(await rpc("eth_getTransactionCount", [ME, "latest"]));

/** The account as a wallet, one that takes a whole batch at once (EIP-5792) or doesn't. */
function wallet(atomic: boolean, who = ME) {
  const w = { sends: 0, batches: [] as number[], asked: undefined as (() => void) | undefined };
  const mined = async (tx: object) => {
    const hash = await rpc("eth_sendTransaction", [tx]);
    while (!(await rpc("eth_getTransactionReceipt", [hash])))
      await new Promise((r) => setTimeout(r, 20));
    return hash;
  };
  return Object.assign(w, {
    async request({ method, params }: { method: string; params?: unknown }): Promise<unknown> {
      if (method === "eth_accounts" || method === "eth_requestAccounts") return [who];
      if (method === "eth_sendTransaction") {
        w.sends++;
        return mined((params as [object])[0]);
      }
      if (method === "wallet_getCapabilities") {
        if (!atomic) throw Object.assign(new Error("method not found"), { code: -32601 });
        return {
          [(params as [string, string[]])[1][0] as string]: { atomic: { status: "supported" } },
        };
      }
      if (method === "wallet_sendCalls") {
        const [req] = params as [{ from: string; calls: { to: string; data: string }[] }];
        w.batches.push(req.calls.length);
        w.asked?.();
        for (const c of req.calls) await mined({ from: req.from, to: c.to, data: c.data });
        return { id: `batch-${w.batches.length}` };
      }
      if (method === "wallet_getCallsStatus") return { status: 200 };
      return rpc(method, (params as unknown[]) ?? []);
    },
  });
}
const writerOn = (provider: ReturnType<typeof wallet>, on = efs) =>
  createWriter(on, {
    authorizer: { kind: "eip1193", profile: "direct", provider },
    journal: memoryJournal(),
  });

type Writer = Awaited<ReturnType<typeof writerOn>>;
let w: Writer;
let other: Writer;
const thing = (x: string) => ({
  kind: "address" as const,
  address: `0x${x.repeat(20)}` as Address,
});
type Tags = { topic: string[]; targets: ReturnType<typeof thing>[]; number?: number };
const plan = async (t: Tags, by = w, txGasCap?: bigint): Promise<SequencePartInput[]> => {
  const p = await planTag(efs, by, t, txGasCap === undefined ? {} : { txGasCap });
  if (p.status !== "PLANNED") throw new Error(JSON.stringify(p));
  return p.parts as SequencePartInput[];
};
const save = async (parts: SequencePartInput[], by = w) =>
  expect((await by.runSequence(parts)).state).toBe("COMPLETE");
/** A registered topic nothing is filed at. */
const topicOf = async (name: string) => {
  const topic = [`batch-${name}-${RUN}`, "a", "b"];
  await save(await plan({ topic, targets: [thing("70")] }));
  return topic;
};
/** What a wallet that takes batches is asked for, and what is paid. */
const ask = async (parts: SequencePartInput[], on = efs, asked?: () => void) => {
  const provider = Object.assign(wallet(true), { asked });
  const writer = await writerOn(provider, on);
  const nonce = await sent();
  const r = await writer.runSequence(parts, { settleMs: 5_000 });
  const { batches, sends } = provider;
  return { r, batches, sends, paid: (await sent()) - nonce };
};
const landed = { r: { state: "COMPLETE" }, batches: [2], sends: 0, paid: 2 };
const stopped = (code: string) => ({
  r: { state: "NOT_STARTED", committed: 0, reason: { code } },
  batches: [],
  sends: 0,
  paid: 0,
});

beforeAll(async () => {
  for (const who of [ME, OTHER]) {
    await rpc("anvil_setBalance", [who, "0x3635c9adc5dea00000"]);
    await rpc("anvil_impersonateAccount", [who]);
  }
  w = await writerOn(wallet(false));
  other = await writerOn(wallet(false, OTHER));
}, 60_000);

describe("a tag save in two parts, in one wallet request", () => {
  /** Two new things, each tagged in a part of its own. */
  const two = async (topic: string[]) => {
    const parts = await plan({ topic, targets: [thing("71"), thing("72")] }, w, 1_600_000n);
    expect(parts).toHaveLength(2);
    return parts;
  };
  it("with nothing changed: two calls, and both land", async () => {
    expect(await ask(await two(await topicOf("same")))).toMatchObject(landed);
  }, 120_000);

  it("the second part's own thing was tagged elsewhere before Send: the wallet is asked nothing", async () => {
    const topic = await topicOf("later");
    const parts = await two(topic);
    await save(await plan({ topic, targets: [thing("72")] }));
    expect(await ask(parts)).toMatchObject(stopped("STALE"));
  }, 120_000);
});

describe("the block the guards are read at", () => {
  type Rpc = { id: number; method: string; params: unknown[] };
  type Reply = { id: number; result?: unknown };
  /**
   * A client of the chain through servers of its own. `during`: what is mined as the first estimate is asked for, so
   * that the estimate is the first to see it. From then on the servers in `behind` stand one block before it, until the
   * wallet is asked; and `otherBlock`: the estimate's own server named another block at that height.
   */
  const through = (o: {
    servers?: number;
    behind?: number[];
    otherBlock?: boolean;
    during: () => Promise<unknown>;
  }) => {
    let seen: bigint | undefined;
    let caughtUp = false;
    const urls = Array.from({ length: o.servers ?? 1 }, (_, i) => `http://server-${i}.test/`);
    const forward = async (body: unknown) => {
      const r = await fetch(fixture.rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return (await r.json()) as Reply | Reply[];
    };
    const served = async (url: string, init: { body: string }) => {
      const body = JSON.parse(init.body) as Rpc | Rpc[];
      const all = Array.isArray(body) ? body : [body];
      const heads = all.filter(
        (x) => x.method === "eth_getBlockByNumber" && x.params[0] === "latest",
      );
      if (seen !== undefined && !caughtUp && o.behind?.includes(urls.indexOf(url)))
        for (const x of heads) x.params[0] = `0x${(seen - 1n).toString(16)}`;
      const first = seen === undefined && all.some((x) => x.method === "eth_estimateGas");
      if (first) await o.during();
      const out = await forward(body);
      if (first) {
        const id = heads[0]?.id;
        const head = (out as Reply[]).find((x) => x.id === id)?.result as {
          number: string;
          hash: string;
        };
        seen = BigInt(head.number);
        if (o.otherBlock) head.hash = `0x${"0f".repeat(32)}`;
      }
      return new Response(JSON.stringify(out), {
        headers: { "content-type": "application/json" },
      });
    };
    const on = createEfs({
      rpcs: urls,
      deployment,
      fetch: served as never,
      reads: { behindWaitMs: 0 },
    });
    return [
      on,
      () => {
        caughtUp = true;
      },
    ] as const;
  };
  /** Two parts, the second of which also rests on another account's tag of the same thing: none yet. */
  const onAnother = async (name: string) => {
    const topic = await topicOf(name);
    const [first] = await plan({ topic, targets: [thing("71")] });
    const [second] = await plan({ topic, targets: [thing("72")] });
    const head = second?.guard?.find((h) => h.action === second.actions.length - 1);
    if (!first || !second || !head) throw new Error("two parts, each with a guard");
    const theirs = {
      ...head,
      principal: keyPrincipal(OTHER) as PrincipalId,
      term: "twoWords" as const,
      expected: headSnapshotHash(0, 0n, 0n, ZERO_WORD),
    };
    const change = await plan({ topic, targets: [thing("72")] }, other);
    return {
      parts: [first, { ...second, guard: [head, theirs] }],
      changed: () => save(change, other),
    };
  };
  const unchanged = () => rpc("evm_mine");

  it("changed in the estimate's block, and a server one block behind answers next: nothing is sent, and it may go again", async () => {
    const { parts, changed } = await onAnother("lag");
    const x = await ask(parts, ...through({ behind: [0], during: changed }));
    expect(x).toMatchObject(stopped("BEHIND"));
    expect(x.r.reason?.retry).toBe("transient");
  }, 120_000);

  it("changed there, and the server keeps up: stopped by the change", async () => {
    const { parts, changed } = await onAnother("current");
    expect(await ask(parts, ...through({ during: changed }))).toMatchObject(stopped("STALE"));
  }, 120_000);

  it("changed there, and another server keeps up: it is asked, and the change stops the save", async () => {
    const { parts, changed } = await onAnother("second");
    expect(
      await ask(parts, ...through({ servers: 2, behind: [0], during: changed })),
    ).toMatchObject(stopped("STALE"));
  }, 120_000);

  it("nothing changed: the wallet is asked once, on one server and where only the second one keeps up", async () => {
    for (const servers of [{}, { servers: 2, behind: [0] }]) {
      const { parts } = await onAnother(`fine-${servers.servers ?? 1}`);
      expect(await ask(parts, ...through({ ...servers, during: unchanged }))).toMatchObject(landed);
    }
  }, 120_000);

  it("another block at the estimate's height: nothing is sent, and it may go again", async () => {
    const { parts } = await onAnother("fork");
    const x = await ask(parts, ...through({ otherBlock: true, during: unchanged }));
    expect(x).toMatchObject(stopped("REORGED"));
    expect(x.r.reason?.retry).toBe("transient");
  }, 120_000);
});

describe("parts an app put together", () => {
  it("the second rests on a head the first one writes: it could only fail, and the wallet is asked nothing", async () => {
    const topic = await topicOf("overlap");
    const tag = { topic, targets: [thing("71")] };
    const [first] = await plan({ ...tag, number: 1 });
    const [second] = await plan({ ...tag, number: 2 });
    const x = await ask([first, second] as SequencePartInput[]);
    expect(x).toMatchObject(stopped("INVALID"));
    expect(x.r.reason?.retry).toBe("never");
  }, 120_000);
});
