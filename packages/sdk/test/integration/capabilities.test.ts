// SPDX-License-Identifier: MIT
// The Realm's capabilities come from the chain at the pin (PM 2026-12-12): what the send path relies on is read from
// the chain, and a deployment document is an expectation to check, never the source. b0 (NATIVE_GUARD) decides
// whether an "auto" writer guards its saves (the read-set guard). On the fixture chain (whose Realm has b0):
//   - a document that understates b0 is refused at the pin (MISMATCH "capabilities"), and no save is planned from it,
//     so none goes out unguarded without a word;
//   - a document from before capabilities were recorded (no field) has no expectation: the chain's b0 is used, and an
//     "auto" writer guards;
//   - a document that overstates b0 is refused at the pin, against a chain whose describe() says no b0 (the node's
//     answer rewritten at the transport); with no field there, the chain's word decides: "auto" plans unguarded and
//     "always" is refused.
// Plans only, never sent. Account 932 of anvil's public development mnemonic (used by no other test file).
import { readFileSync } from "node:fs";
import { decodeFunctionResult, encodeFunctionResult } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { describe, expect, inject, it } from "vitest";
import { createWriter, memoryJournal } from "../../src/actions/index.ts";
import { createEfs } from "../../src/client.ts";
import type { Address, Hex } from "../../src/core/hex.ts";
import { planCreateFolder } from "../../src/files/entries.ts";
import { ledgerReadsAbi } from "../../src/generated/abis.ts";
import { keyPrincipal } from "../../src/protocol/keys.ts";
import { planner } from "../planner-writer.ts";
import { sel, tampered } from "./tamper.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const raw = JSON.parse(readFileSync(fixture.deployment, "utf8")) as {
  activation: { capabilities?: number; set: { capabilities?: number } };
  limits: { maxReadSetPrincipals: number };
};
const MNEMONIC = "test test test test test test test test test test test junk";
const account = mnemonicToAccount(MNEMONIC, { addressIndex: 932 });
const A = account.address.toLowerCase() as Address;
const RUN = `cap${Date.now().toString(36)}`;
const home = { kind: "home" as const, address: A };
const writer = (guard: "auto" | "always") => planner({ principal: keyPrincipal(A), guard });

/** The fixture's document with `activation.capabilities` set to `c`, or removed (undefined). */
const docWith = (c: number | undefined) => {
  const d = structuredClone(raw);
  if (c === undefined) {
    delete d.activation.capabilities;
    delete d.activation.set.capabilities;
  } else d.activation.capabilities = c;
  return d;
};
/** A chain whose describe() says `capabilities` (the node's reply, rewritten at the transport). */
const describing = (capabilities: number) =>
  tampered({
    [sel(ledgerReadsAbi, "describe")]: (result: Hex) => {
      const out = decodeFunctionResult({
        abi: ledgerReadsAbi,
        functionName: "describe",
        data: result,
      }) as unknown as Record<string, unknown>;
      return encodeFunctionResult({
        abi: ledgerReadsAbi,
        functionName: "describe",
        result: { ...out, capabilities } as never,
      });
    },
  });
const show = (x: unknown) => JSON.stringify(x, (_k, v) => (typeof v === "bigint" ? `${v}` : v));

describe("capabilities: the chain's at the pin; the document's only an expectation", () => {
  it("the fixture's Realm has b0, and its own document says so", async () => {
    const pin = await createEfs({ rpcs: [fixture.rpcUrl], deployment: raw }).at("latest");
    if (pin.status !== "VERIFIED") throw new Error(show(pin));
    expect(pin.live.capabilities & 1).toBe(1);
    expect(raw.activation.capabilities).toBe(pin.live.capabilities);
  });

  it.each(["pin", "cold", "hit"])(
    "mutating a public %s result cannot disable auto guarding or change the verified basis",
    async (source) => {
      const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment: docWith(undefined) });
      if (source === "hit") await efs.at("latest");
      const pin = source === "pin" ? await efs.pin() : await efs.at("latest");
      if (pin.status !== "VERIFIED") throw new Error(show(pin));
      const basis = { ...pin.basis };
      const capabilities = pin.live.capabilities;
      expect(capabilities & 1).toBe(1);
      // Reflect.set also permits the SDK to protect shared results by freezing them.
      Reflect.set(pin.live, "capabilities", capabilities & ~1);
      Reflect.set(pin.basis, "admissions", -1n);
      const plan = await planCreateFolder(efs, writer("auto"), {
        folder: home,
        name: `${RUN}-${source}`,
      });
      if (plan.status !== "PLANNED") throw new Error(show(plan));
      expect(plan.parts[0]?.guard?.length ?? 0).toBeGreaterThan(0);
      expect(plan.basis).toEqual(basis);
      const again = source === "pin" ? await efs.pin() : await efs.at("latest");
      expect(again).toMatchObject({ status: "VERIFIED", basis, live: { capabilities } });
    },
  );

  it("an understated read-set principal limit refuses planning before shrinking a guard", async () => {
    const deployment = structuredClone(raw);
    deployment.limits.maxReadSetPrincipals = 1;
    const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
    expect(
      await planCreateFolder(efs, writer("auto"), { folder: home, name: `${RUN}-limit` }),
    ).toMatchObject({
      status: "UNKNOWN",
      reason: { code: "NOT_VERIFIED_DEPLOYMENT" },
    });
  });

  it("a document that understates b0: MISMATCH at the pin, and an auto writer's save is never planned", async () => {
    const chain = raw.activation.capabilities as number;
    const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment: docWith(chain & ~1) });
    const pin = await efs.at("latest");
    expect(pin.status, show(pin)).toBe("MISMATCH");
    expect(pin.status === "MISMATCH" && pin.mismatches).toContainEqual({
      what: "capabilities",
      expected: String(chain & ~1),
      actual: String(chain),
    });
    const r = await planCreateFolder(efs, writer("auto"), { folder: home, name: `${RUN}-under` });
    expect(r, show(r)).toMatchObject({
      status: "UNKNOWN",
      reason: { code: "NOT_VERIFIED_DEPLOYMENT" },
    });
  });

  it("a document with no capabilities field: the chain's b0 is used, and an auto writer guards", async () => {
    const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment: docWith(undefined) });
    expect((await efs.at("latest")).status).toBe("VERIFIED");
    const r = await planCreateFolder(efs, writer("auto"), { folder: home, name: `${RUN}-none` });
    if (r.status !== "PLANNED") throw new Error(show(r));
    expect(r.parts[0]?.guard?.length, show(r.parts[0]?.guard)).toBeGreaterThan(0);
  });

  it("clearing the caller's guard while planActions waits cannot authorize encoded guard bytes without b0", async () => {
    const fixtureEfs = createEfs({ rpcs: [fixture.rpcUrl], deployment: raw });
    const folder = await planCreateFolder(fixtureEfs, writer("auto"), {
      folder: home,
      name: `${RUN}-pending`,
    });
    if (folder.status !== "PLANNED") throw new Error(show(folder));
    const part = folder.parts[0];
    if (!part?.guard?.length) throw new Error("expected a guarded folder plan");
    const efs = createEfs({
      rpcs: [fixture.rpcUrl],
      deployment: docWith(undefined),
      fetch: describing((raw.activation.capabilities as number) & ~1),
    });
    const w = await createWriter(efs, {
      authorizer: { kind: "local", profile: "direct", account },
      journal: memoryJournal(),
    });
    const guard = [...part.guard];
    const pending = w.planActions({
      actions: part.actions,
      bodies: part.bodies,
      effects: [],
      guard,
    });
    guard.length = 0;
    await expect(pending).resolves.toMatchObject({
      status: "REFUSED",
      reason: { code: "NOT_VERIFIED_DEPLOYMENT", detail: expect.stringMatching(/capability b0/) },
    });
  });

  it("a document that overstates b0 (the chain has none): MISMATCH at the pin; with no field, the chain decides", async () => {
    const chain = raw.activation.capabilities as number;
    const noGuard = describing(chain & ~1);
    const over = createEfs({ rpcs: [fixture.rpcUrl], deployment: raw, fetch: noGuard });
    const pin = await over.at("latest");
    expect(pin.status, show(pin)).toBe("MISMATCH");
    expect(pin.status === "MISMATCH" && pin.mismatches).toContainEqual({
      what: "capabilities",
      expected: String(chain),
      actual: String(chain & ~1),
    });
    expect(
      (await planCreateFolder(over, writer("auto"), { folder: home, name: `${RUN}-over` })).status,
    ).toBe("UNKNOWN");
    // No expectation: the chain's word (no b0). "auto" plans unguarded; "always" is refused for it.
    const none = createEfs({
      rpcs: [fixture.rpcUrl],
      deployment: docWith(undefined),
      fetch: noGuard,
    });
    const auto = await planCreateFolder(none, writer("auto"), {
      folder: home,
      name: `${RUN}-auto`,
    });
    if (auto.status !== "PLANNED") throw new Error(show(auto));
    expect(auto.parts[0]?.guard ?? []).toEqual([]);
    const always = await planCreateFolder(none, writer("always"), {
      folder: home,
      name: `${RUN}-always`,
    });
    expect(always, show(always)).toMatchObject({
      status: "UNKNOWN",
      reason: { code: "NOT_VERIFIED_DEPLOYMENT", detail: expect.stringMatching(/capability b0/) },
    });
  });
});
