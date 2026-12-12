// SPDX-License-Identifier: MIT
// Change one word at a time in the recorded chain's real response, independently of the SDK's ABI decoder.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { memoryByteStore } from "../src/cache/stores.ts";
import { createEfs } from "../src/client.ts";
import { type RpcTranscript, replayFetch } from "../src/testing/index.ts";

const doc = JSON.parse(
  readFileSync(join(import.meta.dirname, "../fixtures/rpc/deployment.json"), "utf8"),
);
const transcript = JSON.parse(
  readFileSync(join(import.meta.dirname, "../fixtures/rpc/pin-verified.json"), "utf8"),
) as RpcTranscript;
const rpcs = ["https://rpc.example.net/"];
const client = (deployment = doc) =>
  createEfs({ deployment, rpcs, fetch: replayFetch(transcript) });

// contracts src/interfaces/Views.sol:Description, in order. The limits tuple occupies 17 words.
const fields = [
  "realmId",
  "realmOrigin",
  "realmSalt",
  "genesisChainId",
  "acceptedChainId",
  "chainNamespace",
  "chainReference",
  "executionSet",
  "revision",
  "revisionBlock",
  "revisionAdmissionHigh",
  "layoutId",
  "hotAbiId",
  "executionProfileId",
  "capabilities",
  "ledgerImpl",
  "ledgerImplCodehash",
  "ingress",
  "ingressCodehash",
  "applyDelegate",
  "applyCodehash",
  "registry",
  "registryImpl",
  "registryImplCodehash",
  "registryMutations",
  "catalogCount",
  "index",
  "indexCodehash",
  "indexGeneration",
  "indexManifestHash",
  "indexObligations",
  "controller",
  "controllerCodehash",
  "controllerOwner",
  "steward",
  "frozen",
  "phase",
  "readerDirectory",
  "thisFacet",
  "thisFacetCodehash",
  "facetVersion",
  "admissions",
  "records",
  "bindings",
  "publications",
  "domainSeparator",
  "limitsProfileId",
  "statusVocabularyId",
  "verifierProfilesRoot",
  "dependencyRoot",
  "maxActions",
  "maxBody",
  "maxRefs",
  "maxReadSetPrincipals",
  "maxReadSetPositions",
  "maxWitness",
  "maxTransitionBlocks",
  "inlineWordMax",
  "witnessRetention",
  "maxBindsPerPublication",
  "maxBodyBytesPerPublication",
  "maxFreshSlotsPerPublication",
  "maxReadIds",
  "maxReadCount",
  "floorFreshGas",
  "floorRewriteGas",
  "kernelTail",
  "noticePrincipal",
];
const observations = [
  "revisionAdmissionHigh",
  "registryMutations",
  "catalogCount",
  "frozen",
  "phase",
  "admissions",
  "records",
  "bindings",
  "publications",
];

function changed(field: string, replace?: (word: string) => string) {
  const t = structuredClone(transcript);
  const response = t.calls
    .flatMap((c) => [c.response].flat() as { result: unknown }[])
    .find(({ result }) => typeof result === "string" && result.length === 2 + 64 * fields.length);
  if (!response || typeof response.result !== "string") throw new Error("missing describe reply");
  const start = 2 + fields.indexOf(field) * 64;
  const end = start + (field === "chainNamespace" ? 16 : 64);
  const bytes = response.result;
  response.result = replace
    ? bytes.slice(0, start) + replace(bytes.slice(start, start + 64)) + bytes.slice(start + 64)
    : bytes.slice(0, end - 1) + (bytes[end - 1] === "0" ? "1" : "0") + bytes.slice(end);
  return replayFetch(t);
}

describe("describe() at the pin", () => {
  const legacy = structuredClone(doc);
  delete legacy.activation.capabilities;
  delete legacy.activation.set.capabilities;

  it.each([
    ["genesisChainId", () => "10000000000000000".padStart(64, "0")], // 2^64
    ["capabilities", () => "10000".padStart(64, "0")], // 2^16, not a valid guard decision
    ["ledgerImpl", (word: string) => `1${word.slice(1)}`], // nonzero address padding
  ] as const)(
    "a noncanonical %s alone is a transient RPC fault, even for a legacy document",
    async (field, replace) => {
      const efs = createEfs({ rpcs, deployment: legacy, fetch: changed(field, replace) });
      await expect(efs.at()).resolves.toMatchObject({
        status: "UNKNOWN",
        reason: { code: "RPC_ERROR", retry: "transient" },
      });
    },
  );

  it("an out-of-range genesis chain id does not prevent trying the next endpoint", async () => {
    const bad = changed("genesisChainId", () => "10000000000000000".padStart(64, "0"));
    const good = replayFetch(transcript);
    const efs = createEfs({
      deployment: legacy,
      rpcs: ["https://bad.test", "https://good.test"],
      fetch: (url, init) => (url.includes("bad.test") ? bad : good)(url, init),
    });
    await expect(efs.at()).resolves.toMatchObject({
      status: "VERIFIED",
      basis: { endpoint: "https://good.test" },
      live: { capabilities: 1 },
    });
  });

  it.each(fields)("classifies %s against the live activation, never the seed", async (field) => {
    const pin = await createEfs({ rpcs, deployment: doc, fetch: changed(field) }).at();
    expect(pin.status).toBe(observations.includes(field) ? "VERIFIED" : "MISMATCH");
  });

  it.each([
    "activation.set.revision",
    "activation.blockNumber",
    "activation.set.expectedExecutionSet",
    "activation.set.capabilities",
    "activation.set.components.controllerOwner",
    "activation.set.components.indexManifestHash",
    "activation.set.limits.kernelTail",
    "limits.maxReadSetPrincipals",
    "contracts.LedgerIngress.runtimeCodehash",
    "index.generation",
    "index.manifestHash",
    "realmOrigin",
    "privilegedRoles.steward",
    "proxies.registry.implementation",
  ])("does not let another correct copy hide a false %s", async (path) => {
    const d = structuredClone(doc);
    const parts = path.split(".");
    const key = parts.pop() as string;
    const o = parts.reduce((a, k) => a[k], d);
    const old = o[key];
    o[key] = typeof old === "number" ? old + 1 : `0x${"ab".repeat((old.length - 2) / 2)}`;
    const pin = await client(d).at();
    expect(pin.status).toBe("MISMATCH");
  });

  it("preserves the nested capability expectation even when the outer copy is missing", async () => {
    const d = structuredClone(doc);
    delete d.activation.capabilities;
    d.activation.set.capabilities = 0;
    expect((await client(d).at()).status).toBe("MISMATCH");
  });

  it.each([
    ["activation", "capabilities", 0],
    ["", "activation", { ...doc.activation, set: { ...doc.activation.set, capabilities: 0 } }],
    ["activation", "set", { ...doc.activation.set, capabilities: 0 }],
    ["activation.set", "limits", { ...doc.activation.set.limits, kernelTail: 0 }],
    ["activation.set", "components", { ...doc.activation.set.components, ingress: doc.ledger }],
    [
      "contracts",
      "LedgerIngress",
      { ...doc.contracts.LedgerIngress, runtimeCodehash: doc.realmId },
    ],
  ] as const)(
    "a changing %s.%s cannot hide a conflicting expectation",
    async (parent, key, wrong) => {
      const d = structuredClone(doc);
      const object = parent ? parent.split(".").reduce((value, name) => value[name], d) : d;
      const right = object[key];
      let first = true;
      Object.defineProperty(object, key, {
        get() {
          if (!first) return right;
          first = false;
          return wrong;
        },
      });
      expect((await client(d).at()).status).toBe("MISMATCH");
    },
  );

  it("can initialize a persistent cache from a deployment supplied only once", async () => {
    let first = true;
    const efs = createEfs({
      rpcs,
      fetch: replayFetch(transcript),
      cache: { bytes: memoryByteStore() },
      get deployment() {
        if (!first) throw new Error("no second deployment");
        first = false;
        return doc;
      },
    });
    expect((await efs.at()).status).toBe("VERIFIED");
  });

  it("checks the exact limit retained by the planner even if the caller returns another value on a second read", async () => {
    const d = structuredClone(doc);
    let first = true;
    Object.defineProperty(d.limits, "maxReadSetPrincipals", {
      get: () => {
        if (!first) return 64;
        first = false;
        return 1;
      },
    });
    const efs = client(d);
    expect(efs.limits.maxReadSetPrincipals).toBe(1);
    expect((await efs.at()).status).toBe("MISMATCH");
  });

  it.each([null, true, "1", -1])(
    "rejects malformed nested capabilities %s, not treating them as absent",
    (value) => {
      const d = structuredClone(doc);
      d.activation.set.capabilities = value;
      expect(() => client(d)).toThrow(/activation.set.capabilities/);
    },
  );

  it("a different genesis activation or a new controller owner is not a different current activation", async () => {
    const d = structuredClone(doc);
    d.genesisActivation.revision = 0;
    d.controller.owner = d.ledger;
    d.controller.frozen = true;
    expect((await client(d).at()).status).toBe("VERIFIED");
  });

  it("an endpoint with a different index generation fails over before a pin is accepted", async () => {
    const bad = changed("indexGeneration");
    const good = replayFetch(transcript);
    const c = createEfs({
      deployment: doc,
      rpcs: ["https://bad.test", "https://good.test"],
      fetch: (url, init) => (url.includes("bad.test") ? bad : good)(url, init),
    });
    expect(await c.at()).toMatchObject({
      status: "VERIFIED",
      basis: { endpoint: "https://good.test" },
    });
  });

  it("only freezes SDK-owned copies, even for a custom array or accessor", () => {
    const d = structuredClone(doc);
    const callerOwned = ["caller"];
    d.defaultLensPrincipals.map = () => callerOwned;
    let reads = 0;
    Object.defineProperty(d.chain, "hardfork", {
      get: () => (++reads === 1 ? "prague" : callerOwned),
    });
    const efs = client(d);
    expect(Object.isFrozen(callerOwned)).toBe(false);
    expect(efs.deployment.chain?.hardfork).toBe("prague");
    expect(efs.deployment.defaultLens).toEqual(doc.defaultLensPrincipals);
  });

  it("refuses a malformed index address instead of treating the supplied expectation as absent", () => {
    const d = structuredClone(doc);
    d.index.address = "0x1234";
    expect(() => client(d)).toThrow(/address/);
  });

  it("does not re-read the caller's document, or let exposed deployment fields alter cached decisions", async () => {
    const d = structuredClone(doc);
    const efs = client(d);
    d.activation.set.components.ingress = d.ledger;
    d.limits.maxReadCount = 1;
    expect((await efs.at()).status).toBe("VERIFIED");
    Reflect.set(efs.deployment, "revision", 0);
    Reflect.set(efs.limits, "maxReadCount", 1);
    Reflect.set(efs.deployment.readers, "ledgerReads", d.ledger);
    Reflect.set(efs.deployment.index, "scopeFamily", null);
    Reflect.set(efs.deployment.kernelFloor?.workModel ?? {}, "formulaVersion", 0);
    expect(efs.deployment.revision).toBe(2);
    expect(efs.limits.maxReadCount).toBe(256);
    expect(efs.deployment.readers.ledgerReads).toBe(doc.readers.ledgerReads.toLowerCase());
    expect(efs.deployment.index.scopeFamily).not.toBeNull();
    expect(efs.deployment.kernelFloor?.workModel["formulaVersion"]).toBe(
      doc.index.workModel.formulaVersion,
    );
    expect((await efs.at()).status).toBe("VERIFIED");
  });
});
