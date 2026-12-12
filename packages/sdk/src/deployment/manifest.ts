// SPDX-License-Identifier: MIT
// The deployment document (efs-deployment/2, or /1) an app is configured with. Validated structurally before use; the
// pin then checks it against the chain. Type ids, addresses and limits are always read from here, never hardcoded.
import {
  type Address,
  type Hex,
  isAddress,
  isWord,
  lower,
  type PrincipalId,
  type RecordId,
  ZERO_WORD,
} from "../core/hex.js";
import { FAMILIES } from "../generated/domains.js";
import { descriptionExpectations } from "./description.js";

export interface ProtocolLimits {
  maxInlineBytes: number;
  maxActionsPerPublication: number;
  maxBodyBytes: number;
  maxBodyBytesPerPublication: number;
  maxBindsPerPublication: number;
  spanChunkBytes: number;
  maxLensPrincipals: number;
  /** The read-set guard's limits (Limits): principals and positions per guard, and n·m ≤ maxReadCount. */
  maxReadSetPrincipals: number;
  maxReadSetPositions: number;
  maxReadCount: number;
  /**
   * The most ids, entries or keys one reader call takes (Limits.maxReadIds, 64 on the fixture). A call over it is
   * refused whole (LIMIT_EXCEEDED on every row), so readers chunk at it. At least 64: a document below is refused.
   */
  maxReadIds: number;
}

/**
 * Chain facts the deployment document records (efs-deployment.chain): a snapshot from when the instance was
 * deployed. `feeSchedule` names the gas model the SDK plans with; the per-transaction cap is always enforced.
 */
export interface ChainFacts {
  /**
   * The build target of the deployed bytes (efs-deployment/2 chain.target, contracts compat/targets.json: "prague" or
   * "shanghai"). Null for an efs-deployment/1 document, which predates targets.
   */
  target: string | null;
  hardfork: string;
  feeSchedule: string | null;
  /**
   * The gas model's (target, schedule) pair, "<target>/<schedule>" (efs-deployment/2 chain.pair): the figures the SDK
   * plans with. Null when the deployer recorded the pair as unmeasured (planning is then refused), and for an
   * efs-deployment/1 document, whose schedule maps to the one pair that prices it.
   */
  pair: string | null;
  txGasCap: bigint;
  blockGasLimit: bigint | null;
  /**
   * The chain's base fee in wei when it never moves (efs-deployment chain.baseFee.fixed; Humanode charges 715,000 gwei a
   * gas whatever the load). Absent on an EIP-1559 chain. A send then uses the latest block's base fee plus the tip,
   * never twice the base fee: a local account signs it, and a wallet's request names it (see feesOf in actions/send).
   * This figure only marks the fee as fixed; a block's that differs is used, with the FIXED_FEE_CHANGED notice.
   */
  fixedBaseFee?: bigint;
}

/**
 * The kernel's index floor as the deployment records it (index.workModel and the floor limits): before a
 * publication's callbacks the kernel reserves a prefix floor and a final reserve priced from these, and refuses
 * (E_INDEX_GAS) a call that leaves less. Planning uses the gas model's floor, which must equal this field by field
 * (`floorMismatch` refuses to plan otherwise).
 */
export interface KernelFloor {
  /**
   * Every field of index.workModel, by name (formula 3 has 32, `formulaVersion` among them): numbers, and the one
   * bytes32 word `surchargePurpose` (lowercase hex).
   */
  workModel: Readonly<Record<string, number | Hex>>;
  floorFreshGas: number;
  floorRewriteGas: number;
  kernelTail: number;
}

export interface DeploymentInfo {
  chainId: number;
  /** Null for a document without a `chain` block: gas planning then needs an explicit model. */
  chain: ChainFacts | null;
  /**
   * The block the ledger was deployed in (genesis.blockNumber), when the document names it: an endpoint whose head is
   * below it is behind the deploy, never a sign the deployment is absent.
   */
  genesisBlock?: bigint;
  /**
   * The hash of that block (genesis.blockHash, lowercase), when the document names it. A dev chain seeded again keeps
   * its chain id, realm and ledger address but never this hash, so it scopes the journal (lockKey): a save journaled
   * on the earlier chain is never listed, resumed or signed on the new one. Fixed for the life of a deployment.
   */
  genesisBlockHash?: Hex;
  realmId: Hex;
  realmOrigin: Hex;
  layoutId: Hex;
  releaseDigest: Hex | null;
  ledger: Address;
  ledgerImplementation: Address;
  /** LedgerIngress: acceptanceProfileOf, indexFloor and nativeIntentDigest live here. */
  ingress: Address;
  readers: {
    ledgerReads: Address;
    ledgerViews: Address;
    lens: Address;
    filesPage: Address;
    keysView: Address | null;
    /** The topic readers (the tag release); null in a document that names none. */
    topicMine: Address | null;
    topicEveryone: Address | null;
    topicLookup: Address | null;
  };
  /** Expected runtime code hashes, by unit, as recorded when the deployment was made. */
  codehashes: {
    ledgerImplementation: Hex;
    ledgerReads: Hex;
    ledgerViews: Hex;
    lens: Hex;
    filesPage: Hex;
    /**
     * The contracts named only by newer documents (null when absent): the index generation and its reads contract,
     * which answer every list read, and the topic readers. The pin checks each one the document names.
     */
    index: Hex | null;
    indexReads: Hex | null;
    topicMine: Hex | null;
    topicEveryone: Hex | null;
    topicLookup: Hex | null;
  };
  /** The Realm's shared root folder: its files-directory/1 record and the principal that created it. */
  root: { directoryRecordId: RecordId; principalId: PrincipalId };
  /**
   * Supported index families named by the deployment. Missing, ambiguous or unfamiliar mappings are null.
   * `backlinkFamily`: bindings by target (kind 5, universe TARGET).
   */
  index: {
    address: Address | null;
    /** The generation's reads contract (IndexReads), whose code answers every list read at the index's address. */
    reads: Address | null;
    backlinkFamily: Hex | null;
    /** The kind-10 scope lists (universe SCOPE): a principal's positions under one subject, in first-bind order. */
    scopeFamily: Hex | null;
    /**
     * The kind-22 head-authors lists (universe SCOPE; contracts 04526b1): each author's first HEAD statement on a file,
     * of either sign, in order. Null when the deployment keeps none (fileVersions' public tier is then UNKNOWN).
     */
    headAuthorsFamily: Hex | null;
    /**
     * The kind-15 digest lists (universe 5): every files-content/1 and files-external/1 record by its sha256, filed at
     * its first admission (contracts LARGE-FILES.md). Null when the deployment keeps none (no other locations are read).
     */
    digestFamily: Hex | null;
    /**
     * The kind-11 reference lists (universe TYPE): every record of a Type, at its first admission, under each of its
     * typed references (Type, slot, referenced record), whoever published it. Null when the deployment keeps none
     * (recordsReferencing is then UNKNOWN).
     */
    referenceFamily: Hex | null;
    /**
     * The kind-13 unique-by-type lists (universe TYPE): every record of a Type, once, at its first admission. Null when
     * the deployment keeps none (recordsOfType is then UNKNOWN).
     */
    uniqueByTypeFamily: Hex | null;
    /** The generation's bitmap store, which holds the scope lists. */
    bitmapStore: Address | null;
  };
  defaultLens: readonly PrincipalId[];
  typeIds: Readonly<Record<string, Hex>>;
  limits: ProtocolLimits;
  /** The kernel's index floor; null for a document that records no work model (plans then omit the floor). */
  kernelFloor: KernelFloor | null;
  /**
   * The execution set the document was written at (its activation). The pin reports the live one; a write is planned
   * only while the chain's is this one, and this is the expectation it signs (planPublication).
   */
  executionSet: Hex;
  revision: number;
  /**
   * The capabilities the document expects of the Realm (`activation.capabilities`; b0 is the native read-set guard),
   * or null for a document from before they were recorded. An expectation only, never the source (PM 2026-12-12): the
   * pin compares it with the chain's describe().capabilities (a difference is a MISMATCH, NOT_VERIFIED_DEPLOYMENT),
   * and whether a writer guards is decided from the chain's value at the plan's pin (PinResult `live.capabilities`).
   */
  capabilities: number | null;
}

export type ManifestCheck =
  | { ok: true; deployment: DeploymentInfo }
  | { ok: false; problems: readonly string[] };

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | undefined =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : undefined;

/** EIP-7825's per-transaction gas cap, for a `chain` block that does not state one. */
const TX_GAS_CAP_DEFAULT = 16_777_216n;
/** The least limits.maxReadIds SDK 0.1 accepts: some reads go in fixed chunks of 64 ids. */
const MIN_READ_IDS = 64;
/**
 * @internal LensReader.MAX_PRINCIPALS (and the topic and files-page readers'), a constant of the pinned reader code: the
 * Lens size when the document names none, and what tells a reader's real LIMIT_EXCEEDED from a fault.
 */
export const LENS_READER_MAX_PRINCIPALS = 64;
/** The chunk payload size of canonical chunking (efs/chunking/1): 8,192-byte bodies minus the 32-byte sha256. */
const SPAN_CHUNK_BYTES = 8160;
/** Bytes a files-root/1 inline body spends before the file bytes (abi.encode(file, form)). */
const ROOT_HEADER_BYTES = 64;

/** Validate an efs-deployment/2 (or /1) document. Pure; no network. */
/**
 * The kernel floor from index.workModel and the floor limits; null when the document has no work model. A work model
 * that is present but malformed is a problem, never a silent null.
 */
function kernelFloorOf(
  index: Record<string, unknown>,
  limits: Record<string, unknown>,
  problems: string[],
): KernelFloor | null {
  const wm = index["workModel"];
  if (wm === undefined) return null;
  const nat = (path: string, v: unknown): number => {
    if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) return v;
    problems.push(`${path} must be a non-negative integer`);
    return 0;
  };
  const w = obj(wm);
  if (!w || Object.keys(w).length === 0) {
    problems.push("index.workModel must be an object of numbers");
    return null;
  }
  const word = (path: string, v: unknown): Hex => {
    if (typeof v === "string" && /^0x[0-9a-fA-F]{64}$/.test(v)) return v.toLowerCase() as Hex;
    problems.push(`${path} must be a bytes32 word`);
    return ZERO_WORD;
  };
  return {
    workModel: Object.fromEntries(
      Object.entries(w).map(([k, v]) => [
        k,
        k === "surchargePurpose" ? word(`index.workModel.${k}`, v) : nat(`index.workModel.${k}`, v),
      ]),
    ),
    floorFreshGas: nat("limits.floorFreshGas", limits["floorFreshGas"]),
    floorRewriteGas: nat("limits.floorRewriteGas", limits["floorRewriteGas"]),
    kernelTail: nat("limits.kernelTail", limits["kernelTail"]),
  };
}

/** COMPLETE for another family proves nothing about the requested list. Take one snapshot, and
 * require one unambiguous row for both the requested kind and the supported release's ID. */
function indexFamilies(input: unknown, bitmap: Address | null) {
  const rows = Array.from(Array.isArray(input) ? input : [], (value: unknown) => {
    const row = obj(value);
    const id = row?.["familyId"];
    return {
      kind: row?.["kind"],
      universe: row?.["universe"],
      id: isWord(id) ? lower(id) : null,
      store: row?.["store"],
    };
  });
  const family = (kind: number, universe: number, id: Hex): Hex | null => {
    const matches = rows.filter((row) => row.kind === kind || row.id === id);
    const [row] = matches;
    if (
      !row ||
      matches.length !== 1 ||
      row.kind !== kind ||
      row.universe !== universe ||
      row.id !== id
    )
      return null;
    if (kind === 10 && (!isAddress(row.store) || lower(row.store) !== bitmap)) return null;
    return row.id;
  };
  return {
    backlinkFamily: family(5, 4, FAMILIES.backlink),
    scopeFamily: family(10, 3, FAMILIES.scope),
    headAuthorsFamily: family(22, 3, FAMILIES["head-authors"]),
    digestFamily: family(15, 5, FAMILIES.digest),
    referenceFamily: family(11, 1, FAMILIES["reference-position"]),
    uniqueByTypeFamily: family(13, 1, FAMILIES["unique-by-type"]),
  };
}

/**
 * Check an efs-deployment/2 (or /1) document field by field: `{ ok: true, deployment }` (the SDK's DeploymentInfo) or
 * `{ ok: false, problems }`. createEfs runs it; call it yourself to report a bad document before creating a client.
 */
export function validateDeploymentManifest(input: unknown): ManifestCheck {
  const parsed = parseDeploymentManifest(input);
  return parsed.ok ? { ok: true, deployment: parsed.deployment } : parsed;
}

// Keep the ABI-derived field types in description.ts: consumers of the manifest do not need viem's DOM types.
export type Expectation = { field: string; path: string; value: string };

/** Extra expectations stay private to this client; never retain a reference to the caller's document. */
export type ParsedDeployment = { deployment: DeploymentInfo; expectations: readonly Expectation[] };

export function parseDeploymentManifest(
  input: unknown,
): ({ ok: true } & ParsedDeployment) | { ok: false; problems: readonly string[] } {
  const problems: string[] = [];
  const d = obj(input);
  if (!d) return { ok: false, problems: ["the deployment document is not an object"] };
  // efs-deployment/2 (contracts e51cfe9, the build-targets release) adds chain.target and chain.pair; /1 is still read.
  const v2 = d["schema"] === "efs-deployment/2";
  if (!v2 && d["schema"] !== "efs-deployment/1")
    problems.push(`unsupported schema ${String(d["schema"])}`);
  const word = (path: string, v: unknown): Hex => {
    if (!isWord(v)) problems.push(`${path} must be a 32-byte hex word`);
    return (isWord(v) ? lower(v) : "0x") as Hex;
  };
  const addr = (path: string, v: unknown): Address => {
    if (!isAddress(v)) problems.push(`${path} must be an address`);
    return (isAddress(v) ? lower(v) : "0x") as Address;
  };
  const num = (path: string, v: unknown): number => {
    if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0)
      problems.push(`${path} must be a non-negative integer`);
    return typeof v === "number" ? v : 0;
  };
  // A bound readers chunk by: 0 would chunk forever.
  const atLeastOne = (path: string, v: unknown): number => {
    if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 1) {
      problems.push(`${path} must be a positive integer`);
      return 1;
    }
    return v;
  };
  // SDK 0.1 reads some id lists in fixed chunks of 64 (records, heads, the Lens reader): a reader that takes fewer
  // would refuse them on every endpoint as a transient fault, so a document below 64 is refused here (PM, 2026-12-05;
  // lifting it means sizing those chunks by the document).
  const readIds = (v: unknown): number => {
    const n = atLeastOne("limits.maxReadIds", v);
    if (typeof v === "number" && Number.isSafeInteger(v) && v >= 1 && v < MIN_READ_IDS)
      problems.push(`limits.maxReadIds is ${v}; this SDK needs at least ${MIN_READ_IDS}`);
    return n;
  };
  // The planner's fields and describe()'s other expectations share parents. Read each parent
  // once, even through a getter. Discard this map (and all document references) after parsing.
  const seen = new WeakMap<Obj, Map<string, unknown>>();
  const read = (parent: Obj, key: string): unknown => {
    let fields = seen.get(parent);
    if (!fields) {
      fields = new Map();
      seen.set(parent, fields);
    }
    if (!fields.has(key)) fields.set(key, parent[key]);
    return fields.get(key);
  };
  const readers = obj(read(d, "readers")) ?? {};
  // A field only newer documents carry: absent is null; present but malformed is a problem, never a silent null.
  const optAddr = (v: unknown): Address | null => {
    const a = obj(v)?.["address"] ?? v;
    if (a === undefined || a === null) return null;
    if (!isAddress(a)) {
      problems.push(`an optional address is malformed: ${String(a).slice(0, 44)}`);
      return null;
    }
    return lower(a as Address) as Address;
  };
  const optWord = (path: string, v: unknown): Hex | null =>
    v === undefined ? null : word(path, v);
  const lens = obj(readers["lensReader"]) ?? {};
  const files = obj(readers["filesPageReader"]) ?? {};
  const contracts = obj(read(d, "contracts")) ?? {};
  const unit = (name: string): Obj => obj(read(contracts, name)) ?? {};
  const proxies = obj(read(d, "proxies")) ?? {};
  const proxy = obj(read(proxies, "ledger")) ?? {};
  const root = obj(d["root"]) ?? {};
  const indexDoc = obj(read(d, "index")) ?? {};
  const indexStores = obj(indexDoc["stores"]) ?? {};
  const limits = obj(read(d, "limits")) ?? {};
  const activation = obj(read(d, "activation")) ?? {};
  const capabilities = activation["capabilities"];
  const typeIds = obj(d["typeIds"]) ?? {};
  const typeIdOut: Record<string, Hex> = {};
  for (const [k, v] of Object.entries(typeIds)) typeIdOut[k] = word(`typeIds.${k}`, v);
  const principals = d["defaultLensPrincipals"];
  const defaultLens: unknown[] = Array.isArray(principals) ? principals : [];
  const maxBody = num("limits.maxBody", limits["maxBody"]);
  let chain: ChainFacts | null = null;
  if (d["chain"] !== undefined) {
    const c = obj(d["chain"]);
    const gasNum = (path: string, v: unknown, required: boolean): bigint | null => {
      if (v === undefined && !required) return null;
      if (typeof v !== "number" || !Number.isSafeInteger(v) || v <= 0) {
        problems.push(`${path} must be a positive integer`);
        return null;
      }
      return BigInt(v);
    };
    // chain.baseFee: absent on an EIP-1559 chain; otherwise { fixed: wei }, as a decimal string (no sign, no leading
    // zero, no exponent or hex) or a safe integer. Present but malformed is a problem, never a silent moving fee.
    const fixedBaseFee = (v: unknown): bigint | null => {
      if (v === undefined) return null;
      const b = obj(v);
      if (!b || !("fixed" in b)) {
        problems.push("chain.baseFee must be { fixed: <wei> } when present");
        return null;
      }
      const f = b["fixed"];
      if (typeof f === "string" && /^[1-9][0-9]*$/.test(f)) return BigInt(f);
      if (typeof f === "number" && Number.isSafeInteger(f) && f > 0) return BigInt(f);
      problems.push(
        "chain.baseFee.fixed must be a positive whole number of wei (a decimal string)",
      );
      return null;
    };
    const hardfork = c?.["hardfork"];
    if (!c || typeof hardfork !== "string" || !hardfork)
      problems.push("chain.hardfork must be a non-empty string");
    else {
      const fee = c["feeSchedule"];
      if (fee !== undefined && (typeof fee !== "string" || !fee))
        problems.push("chain.feeSchedule must be a non-empty string");
      const fixed = fixedBaseFee(c["baseFee"]);
      const target = c["target"];
      const pair = c["pair"];
      if (v2 && (typeof target !== "string" || !target))
        problems.push("chain.target must be a non-empty string (efs-deployment/2)");
      if (v2 && pair !== null && typeof pair !== "string")
        problems.push('chain.pair must be "<target>/<schedule>" or null (efs-deployment/2)');
      else if (
        v2 &&
        typeof pair === "string" &&
        (typeof fee !== "string" || pair !== `${String(target)}/${fee}`)
      )
        problems.push(`chain.pair ${pair} is not chain.target/chain.feeSchedule`);
      chain = {
        target: v2 && typeof target === "string" ? target : null,
        hardfork,
        feeSchedule: typeof fee === "string" && fee ? fee : null,
        pair: v2 && typeof pair === "string" ? pair : null,
        txGasCap: gasNum("chain.txGasCap", c["txGasCap"], false) ?? TX_GAS_CAP_DEFAULT,
        blockGasLimit: gasNum("chain.blockGasLimit", c["blockGasLimit"], false),
        ...(fixed !== null ? { fixedBaseFee: fixed } : {}),
      };
    }
  }
  const genesis = obj(d["genesis"]);
  const g = genesis?.["blockNumber"];
  let genesisBlock: bigint | undefined;
  if (typeof g === "number" && Number.isSafeInteger(g) && g >= 0) genesisBlock = BigInt(g);
  else if (typeof g === "string" && /^(0x[0-9a-fA-F]+|[0-9]+)$/.test(g)) genesisBlock = BigInt(g);
  else if (g !== undefined && g !== null)
    problems.push("genesis.blockNumber must be a non-negative integer");
  const gh = genesis?.["blockHash"];
  if (gh !== undefined && gh !== null && !isWord(gh))
    problems.push("genesis.blockHash must be a 32-byte hex block hash");
  const genesisBlockHash = isWord(gh) ? lower(gh as Hex) : undefined;
  const releaseDigest = d["releaseDigest"];
  const keysView = readers["keysView"];
  const bitmap = indexStores["bitmap"];
  const bitmapStore = isAddress(bitmap) ? lower(bitmap) : null;
  const deployment: DeploymentInfo = {
    chainId: num("chainId", d["chainId"]),
    chain,
    ...(genesisBlock !== undefined ? { genesisBlock } : {}),
    ...(genesisBlockHash !== undefined ? { genesisBlockHash } : {}),
    realmId: word("realmId", d["realmId"]),
    realmOrigin: word("realmOrigin", d["realmOrigin"]),
    layoutId: word("layoutId", d["layoutId"]),
    releaseDigest: isWord(releaseDigest) ? lower(releaseDigest) : null,
    ledger: addr("ledger", d["ledger"]),
    ledgerImplementation: addr("proxies.ledger.implementation", proxy["implementation"]),
    ingress: addr("contracts.LedgerIngress.address", unit("LedgerIngress")["address"]),
    readers: {
      ledgerReads: addr("readers.ledgerReads", readers["ledgerReads"]),
      ledgerViews: addr("readers.ledgerViews", readers["ledgerViews"]),
      lens: addr("readers.lensReader.address", lens["address"]),
      filesPage: addr("readers.filesPageReader.address", files["address"]),
      keysView: isAddress(keysView) ? lower(keysView) : null,
      topicMine: optAddr(readers["topicMineReader"]),
      topicEveryone: optAddr(readers["topicEveryoneReader"]),
      topicLookup: optAddr(readers["topicLookupReader"]),
    },
    codehashes: {
      ledgerImplementation: word(
        "contracts.LedgerCore.runtimeCodehash",
        unit("LedgerCore")["runtimeCodehash"],
      ),
      ledgerReads: word(
        "contracts.LedgerReads.runtimeCodehash",
        unit("LedgerReads")["runtimeCodehash"],
      ),
      ledgerViews: word(
        "contracts.LedgerViews.runtimeCodehash",
        unit("LedgerViews")["runtimeCodehash"],
      ),
      lens: word("readers.lensReader.runtimeCodehash", lens["runtimeCodehash"]),
      filesPage: word("readers.filesPageReader.runtimeCodehash", files["runtimeCodehash"]),
      index: optWord("index.runtimeCodehash", indexDoc["runtimeCodehash"]),
      indexReads: optWord(
        "index.reads.runtimeCodehash",
        obj(indexDoc["reads"])?.["runtimeCodehash"],
      ),
      topicMine: optWord(
        "readers.topicMineReader",
        obj(readers["topicMineReader"])?.["runtimeCodehash"],
      ),
      topicEveryone: optWord(
        "readers.topicEveryoneReader",
        obj(readers["topicEveryoneReader"])?.["runtimeCodehash"],
      ),
      topicLookup: optWord(
        "readers.topicLookupReader",
        obj(readers["topicLookupReader"])?.["runtimeCodehash"],
      ),
    },
    root: {
      directoryRecordId: word("root.directoryRecordId", root["directoryRecordId"]) as RecordId,
      principalId: word("root.principalId", root["principalId"]) as PrincipalId,
    },
    index: {
      address: optAddr(indexDoc["address"]),
      reads: optAddr(obj(indexDoc["reads"])?.["address"]),
      ...indexFamilies(indexDoc["families"], bitmapStore),
      bitmapStore,
    },
    defaultLens: Array.from(
      defaultLens,
      (p, i) => word(`defaultLensPrincipals[${i}]`, p) as PrincipalId,
    ),
    typeIds: typeIdOut,
    limits: {
      maxInlineBytes: Math.max(0, maxBody - ROOT_HEADER_BYTES),
      maxActionsPerPublication: num("limits.maxActions", limits["maxActions"]),
      maxBodyBytes: maxBody,
      maxBodyBytesPerPublication: num(
        "limits.maxBodyBytesPerPublication",
        limits["maxBodyBytesPerPublication"],
      ),
      maxBindsPerPublication: num(
        "limits.maxBindsPerPublication",
        limits["maxBindsPerPublication"],
      ),
      spanChunkBytes: SPAN_CHUNK_BYTES,
      // The document's, when it names one; else LensReader's MAX_PRINCIPALS (64), a constant of the reader code the
      // document pins by codehash (the topic and files-page readers share it). PM 2026-12-08: read, not typed by hand.
      maxLensPrincipals:
        limits["maxLensPrincipals"] === undefined
          ? LENS_READER_MAX_PRINCIPALS
          : atLeastOne("limits.maxLensPrincipals", limits["maxLensPrincipals"]),
      maxReadSetPrincipals: num("limits.maxReadSetPrincipals", limits["maxReadSetPrincipals"]),
      maxReadSetPositions: num("limits.maxReadSetPositions", limits["maxReadSetPositions"]),
      maxReadCount: num("limits.maxReadCount", limits["maxReadCount"]),
      maxReadIds: readIds(limits["maxReadIds"]),
    },
    kernelFloor: kernelFloorOf(indexDoc, limits, problems),
    executionSet: word("activation.executionSet", activation["executionSet"]),
    revision: num("activation.revision", activation["revision"]),
    // An expectation the pin checks; a document from before capabilities were recorded has none (null)
    capabilities: capabilities === undefined ? null : num("activation.capabilities", capabilities),
  };
  // Every contract the SDK reads through is pinned by its code hash: an address the document names without one is
  // refused, never read through unchecked.
  const pinnedPairs: [string, Address | null, Hex | null][] = [
    ["index", deployment.index.address, deployment.codehashes.index],
    ["index.reads", deployment.index.reads, deployment.codehashes.indexReads],
    ["readers.topicMineReader", deployment.readers.topicMine, deployment.codehashes.topicMine],
    [
      "readers.topicEveryoneReader",
      deployment.readers.topicEveryone,
      deployment.codehashes.topicEveryone,
    ],
    [
      "readers.topicLookupReader",
      deployment.readers.topicLookup,
      deployment.codehashes.topicLookup,
    ],
  ];
  for (const [what, address, codehash] of pinnedPairs)
    if (address && !codehash) problems.push(`${what} names an address without its runtimeCodehash`);
  if (
    deployment.ledgerImplementation !== "0x" &&
    proxy["address"] !== undefined &&
    lower(String(proxy["address"]) as Hex) !== deployment.ledger
  ) {
    problems.push("proxies.ledger.address differs from ledger");
  }
  const expectations = descriptionExpectations(d, deployment, problems, read);
  return problems.length ? { ok: false, problems } : { ok: true, deployment, expectations };
}
