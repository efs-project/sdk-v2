// SPDX-License-Identifier: MIT
// The Biomapper check end to end (PM 2026-12-08) on the fixture chain, with Humanode's own mock (MIT) placed at the
// real Testnet 5 addresses, as contracts-v2's stand-in does (integrations/biomapper/standin at 03291c1; its JSON is
// vendored beside this file, byte for byte). Transactions go out through an impersonated throwaway address that exists
// only on this local chain: no key. Only this file touches those two addresses, and its tests run in order.
import { readFileSync } from "node:fs";
import { keccak256 } from "viem";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { createEfs } from "../../src/client.ts";
import type { Address, Hex } from "../../src/core/hex.ts";
import {
  currentGeneration,
  gateLabel,
  isUniqueHuman,
} from "../../src/integrations/biomapper/index.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8"));
const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
const standin = JSON.parse(
  readFileSync(new URL("./biomapper/biomapper-standin.json", import.meta.url), "utf8"),
) as {
  chain: { biomapper: Address; biomapperLog: Address };
  control: { selectors: { biomap: Hex; initGeneration: Hex } };
  runtime: { biomapper: Hex; biomapperLog: Hex };
};
const BIOMAPPER = standin.chain.biomapper.toLowerCase() as Address;
const LOG = standin.chain.biomapperLog.toLowerCase() as Address;
const SENDER = "0x00000000000000000000000000000000b10a1fee"; // impersonated, local only
const ALICE = "0x000000000000000000000000000000000000a11c" as Address;
const BOB = "0x0000000000000000000000000000000000000b0b" as Address;

async function rpc(method: string, params: unknown[] = []): Promise<unknown> {
  const res = await fetch(fixture.rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const j = (await res.json()) as { result?: unknown; error?: { message: string } };
  if (j.error) throw new Error(`${method}: ${j.error.message}`);
  return j.result;
}
const word = (hex: string) => hex.replace(/^0x/, "").toLowerCase().padStart(64, "0");
async function send(data: string): Promise<bigint> {
  const hash = await rpc("eth_sendTransaction", [
    { from: SENDER, to: BIOMAPPER, data, gas: "0x7a120" },
  ]);
  for (let i = 0; i < 100; i++) {
    const r = (await rpc("eth_getTransactionReceipt", [hash])) as {
      status: string;
      blockNumber: string;
    } | null;
    if (r) {
      if (r.status !== "0x1") throw new Error(`reverted: ${data.slice(0, 10)}`);
      return BigInt(r.blockNumber);
    }
    await new Promise((res) => setTimeout(res, 50));
  }
  throw new Error("no receipt");
}
const newGeneration = () => send(standin.control.selectors.initGeneration);
const biomap = (a: Address) => send(standin.control.selectors.biomap + word(a) + word(a));

beforeAll(async () => {
  await rpc("anvil_setCode", [BIOMAPPER, standin.runtime.biomapper]);
  await rpc("anvil_setCode", [LOG, standin.runtime.biomapperLog]);
  await rpc("anvil_impersonateAccount", [SENDER]);
  await rpc("anvil_setBalance", [SENDER, "0x56bc75e2d63100000"]);
});

describe("the Biomapper check on a chain (Humanode's mock at Testnet 5's addresses)", () => {
  it("biomapped in this generation: UNIQUE with its block; before that, and for anyone else, NOT_UNIQUE", async () => {
    await newGeneration();
    const g = await currentGeneration(efs, { log: LOG });
    if (g.status !== "PRESENT") throw new Error(g.status);
    const gen = g.generation;
    expect((await isUniqueHuman(efs, ALICE, gen, { log: LOG })).status).toBe("NOT_UNIQUE");
    const before = await efs.at("latest");
    if (before.status !== "VERIFIED") throw new Error(before.status);
    const at = await biomap(ALICE);
    expect(await isUniqueHuman(efs, ALICE, gen, { log: LOG })).toMatchObject({
      status: "UNIQUE",
      account: ALICE,
      generation: gen,
      biomappedAt: at,
      log: LOG,
    });
    expect((await isUniqueHuman(efs, BOB, gen, { log: LOG })).status).toBe("NOT_UNIQUE");
    // at a stated basis: the answer as of that block, before the biomapping
    expect((await isUniqueHuman(efs, ALICE, gen, { log: LOG, basis: before.basis })).status).toBe(
      "NOT_UNIQUE",
    );
  });

  it("a new generation voids every mapping in it, and the old one still answers as it was", async () => {
    const old = await currentGeneration(efs, { log: LOG });
    if (old.status !== "PRESENT") throw new Error(old.status);
    await newGeneration();
    const now = await currentGeneration(efs, { log: LOG });
    if (now.status !== "PRESENT") throw new Error(now.status);
    expect(now.generation).toBeGreaterThan(old.generation);
    expect((await isUniqueHuman(efs, ALICE, now.generation, { log: LOG })).status).toBe(
      "NOT_UNIQUE",
    );
    expect((await isUniqueHuman(efs, ALICE, old.generation, { log: LOG })).status).toBe("UNIQUE");
  });

  it("an address with no contract is UNKNOWN, never NOT_UNIQUE", async () => {
    const r = await isUniqueHuman(efs, ALICE, 1n, {
      log: "0x000000000000000000000000000000000000dead",
    });
    expect(r.status).toBe("UNKNOWN");
  });

  it("the mock at the real address is labelled TEST by its code hash, never verified humans", async () => {
    const code = (await rpc("eth_getCode", [LOG, "latest"])) as Hex;
    expect(gateLabel(14853, LOG, keccak256(code)).label).toBe("TEST");
  });
});
