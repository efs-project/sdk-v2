// SPDX-License-Identifier: MIT
// Expectations for the existing LedgerReads.describe() call. Never read the caller's document again after creation.
import type { ContractFunctionReturnType } from "viem";
import { isAddress, isWord } from "../core/hex.js";
import type { ledgerReadsAbi } from "../generated/abis.js";
import { STATUS_VOCABULARY_ID } from "../generated/constants.js";
import { realmOrigin } from "../protocol/keys.js";
import type { DeploymentInfo, Expectation } from "./manifest.js";

export type Description = ContractFunctionReturnType<typeof ledgerReadsAbi, "view", "describe">;
type Scalar = Exclude<keyof Description, "limits">;
type Limit = keyof Description["limits"];
type Field = Scalar | `limits.${Limit}`;

// The other spellings of a live expectation must agree too. genesisActivation is a *different* revision.
// null means an observation without a static expectation: in particular the controller's owner and frozen
// snapshot aren't evidence about the activation's controllerOwner or the ledger's current frozen state.
const sources = {
  realmId: [],
  realmOrigin: [],
  realmSalt: ["realmSalt"],
  genesisChainId: [], // bound through realmOrigin below, not necessarily the currently accepted chain
  acceptedChainId: ["activation.acceptedChainId", "activation.set.acceptedChainId"],
  chainNamespace: [],
  chainReference: [],
  executionSet: ["activation.set.expectedExecutionSet"],
  revision: ["activation.set.revision"],
  revisionBlock: ["activation.blockNumber"],
  revisionAdmissionHigh: null,
  layoutId: ["activation.set.layoutId"],
  hotAbiId: ["hotAbiId"],
  executionProfileId: ["executionProfileId", "activation.set.executionProfileId"],
  capabilities: ["activation.set.capabilities"],
  ledgerImpl: ["proxies.ledger.expectedImplementation", "contracts.LedgerCore.address"],
  ledgerImplCodehash: [],
  ingress: [],
  ingressCodehash: ["contracts.LedgerIngress.runtimeCodehash"],
  applyDelegate: ["contracts.LedgerApply.address"],
  applyCodehash: ["contracts.LedgerApply.runtimeCodehash"],
  registry: ["registry", "proxies.registry.address", "contracts.TypeRegistryProxy.address"],
  registryImpl: [
    "proxies.registry.implementation",
    "proxies.registry.expectedImplementation",
    "contracts.TypeRegistry.address",
  ],
  registryImplCodehash: ["contracts.TypeRegistry.runtimeCodehash"],
  registryMutations: null,
  catalogCount: null,
  index: ["contracts.RealmIndex.address"],
  indexCodehash: ["contracts.RealmIndex.runtimeCodehash"],
  indexGeneration: ["index.generation"],
  indexManifestHash: ["index.manifestHash"],
  indexObligations: ["index.indexObligations"],
  controller: ["controller.address", "contracts.RealmController.address"],
  controllerCodehash: ["contracts.RealmController.runtimeCodehash"],
  controllerOwner: ["privilegedRoles.controllerOwner"],
  steward: ["privilegedRoles.steward"],
  frozen: null,
  phase: null,
  readerDirectory: ["readers.readerDirectory", "contracts.ReaderDirectory.address"],
  thisFacet: ["contracts.LedgerReads.address"],
  thisFacetCodehash: [],
  facetVersion: [],
  admissions: null,
  records: null,
  bindings: null,
  publications: null,
  domainSeparator: ["domainSeparator"],
  limitsProfileId: ["limitsProfileId"],
  statusVocabularyId: [],
  verifierProfilesRoot: [],
  dependencyRoot: ["activation.dependencyRoot", "activation.set.dependencyRoot"],
  noticePrincipal: [
    "noticePrincipal",
    "activation.set.noticePrincipal",
    "privilegedRoles.noticePrincipal",
  ],
} satisfies Record<Scalar, readonly string[] | null>;

const components = [
  "ledgerImpl",
  "ledgerImplCodehash",
  "registryImpl",
  "registryImplCodehash",
  "index",
  "indexCodehash",
  "indexManifestHash",
  "ingress",
  "ingressCodehash",
  "applyDelegate",
  "applyCodehash",
  "controller",
  "controllerCodehash",
  "controllerOwner",
  "steward",
  "verifierProfilesRoot",
] as const satisfies readonly Scalar[];

export function descriptionExpectations(
  doc: Record<string, unknown>,
  d: DeploymentInfo,
  problems: string[],
  read: (parent: Record<string, unknown>, key: string) => unknown,
): Expectation[] {
  const out: (Expectation & { field: Field })[] = [];
  const add = (field: Field, path: string) => {
    let v: unknown = doc;
    for (const key of path.split(".")) {
      if (v === undefined) return;
      if (v === null || typeof v !== "object" || Array.isArray(v)) {
        problems.push(`${path} has a malformed parent`);
        return;
      }
      v = read(v as Record<string, unknown>, key);
    }
    if (v === undefined || (path === "activation.blockNumber" && v === null)) return;
    if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0)
      out.push({ field, path, value: String(v) });
    else if (isWord(v) || isAddress(v)) out.push({ field, path, value: v.toLowerCase() });
    else if (
      (field === "acceptedChainId" || field === "revisionBlock") &&
      typeof v === "string" &&
      /^[0-9]{1,20}$/.test(v)
    )
      out.push({ field, path, value: String(BigInt(v)) });
    else problems.push(`${path} is not a valid deployment expectation`);
  };
  for (const field of Object.keys(sources) as Scalar[])
    for (const path of sources[field] ?? []) add(field, path);
  for (const field of components) add(field, `activation.set.components.${field}`);
  // Use the actual limits retained by the planner. A second read of a caller's object may disagree.
  const bounds = {
    maxActions: d.limits.maxActionsPerPublication,
    maxBody: d.limits.maxBodyBytes,
    maxRefs: undefined,
    maxReadSetPrincipals: d.limits.maxReadSetPrincipals,
    maxReadSetPositions: d.limits.maxReadSetPositions,
    maxWitness: undefined,
    maxTransitionBlocks: undefined,
    inlineWordMax: undefined,
    witnessRetention: undefined,
    maxBindsPerPublication: d.limits.maxBindsPerPublication,
    maxBodyBytesPerPublication: d.limits.maxBodyBytesPerPublication,
    maxFreshSlotsPerPublication: undefined,
    maxReadIds: d.limits.maxReadIds,
    maxReadCount: d.limits.maxReadCount,
    floorFreshGas: d.kernelFloor?.floorFreshGas,
    floorRewriteGas: d.kernelFloor?.floorRewriteGas,
    kernelTail: d.kernelFloor?.kernelTail,
  } satisfies Record<Limit, number | undefined>;
  for (const name of Object.keys(bounds) as Limit[]) {
    const field = `limits.${name}` as const;
    const bound = bounds[name];
    if (bound === undefined) add(field, field);
    else out.push({ field, path: field, value: String(bound) });
    add(field, `activation.set.limits.${name}`);
  }
  return out;
}

export function compareDescription(
  d: DeploymentInfo,
  expected: readonly Expectation[],
  live: Description,
  eq: (what: string, expected: string, actual: string) => void,
): void {
  // Check the very values the planner will use, not a second read of the document.
  eq("realmId", d.realmId, live.realmId);
  eq("realmOrigin", d.realmOrigin, live.realmOrigin);
  eq("acceptedChainId", String(d.chainId), String(live.acceptedChainId));
  eq("layoutId", d.layoutId, live.layoutId);
  eq("activation.executionSet", d.executionSet, live.executionSet);
  eq("activation.revision", String(d.revision), String(live.revision));
  if (d.capabilities !== null)
    eq("capabilities", String(d.capabilities), String(live.capabilities));
  eq("implementation (describe)", d.ledgerImplementation, live.ledgerImpl);
  eq(
    "code: describe().ledgerImplCodehash",
    d.codehashes.ledgerImplementation,
    live.ledgerImplCodehash,
  );
  eq("ingress", d.ingress, live.ingress);
  if (d.index.address) eq("index.address", d.index.address, live.index);
  if (d.codehashes.index) eq("index.runtimeCodehash", d.codehashes.index, live.indexCodehash);
  eq("thisFacet", d.readers.ledgerReads, live.thisFacet);
  eq("thisFacetCodehash", d.codehashes.ledgerReads, live.thisFacetCodehash);
  for (const { field, path, value } of expected) {
    const actual = field.startsWith("limits.")
      ? live.limits[field.slice(7) as Limit]
      : live[field as Scalar];
    eq(path, value, String(actual));
  }
  eq(
    "realmOrigin (genesis)",
    d.realmOrigin,
    realmOrigin(live.genesisChainId, d.ledger, live.realmSalt),
  );
  eq("chainNamespace", "0x6569703135350000", live.chainNamespace); // bytes8("eip155")
  eq(
    "chainReference",
    `0x${live.acceptedChainId.toString(16).padStart(64, "0")}`,
    live.chainReference,
  );
  eq("facetVersion", "1", String(live.facetVersion));
  eq("status vocabulary", STATUS_VOCABULARY_ID, live.statusVocabularyId);
}
