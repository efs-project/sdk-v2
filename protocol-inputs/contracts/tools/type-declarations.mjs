// SPDX-License-Identifier: MIT
// The public file of the standard Type declarations (`efs-type-declarations/1`, docs/design/shared-type-declarations.md):
// the thirteen descriptors, references, rule code hashes and declaration signatures of one release, so that another
// operator's deployment gets the same thirteen Type ids. One file serves every target.
//
// Everything here is a pure function of its arguments: no network, no key, no owner and no factory. The file is never
// trusted for an id: each Type is derived again from this checkout's own source and compiled rules (`expected`, from
// tools/deploy-plan.mjs deriveTypes) and compared. A refusal is a FixtureError whose code names the check:
//
//   DECLARATION_FILE        the file cannot be read
//   DECLARATION_SHAPE       not exactly the schema: a missing or unknown field, a wrong length or hex pattern, a Type
//                           missing or out of order, or bytes that are not the canonical form
//   DECLARATION_RULE        a rule's code hash or creation code hash is not this build's
//   DECLARATION_DESCRIPTOR  the descriptor or its references are not what this source gives for the file's key
//   DECLARATION_TYPE_ID     the id recomputed from those parts is not the file's
//   DECLARATION_SIGNATURE   the registry would refuse the signature (TypeRegistry._recoverMismatch)
//   DECLARATION_INPUT       a resumed, verified or reused deployment was given another file than the one it was made with
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { concat, encodeAbiParameters, getAddress, getContractAddress, keccak256, recoverAddress, size, toHex } from "viem";
import { EXIT, FixtureError } from "./fixture-registry.mjs";

export const DECLARATIONS_SCHEMA = "efs-type-declarations/1";
/** The file of a release, relative to the repository. */
export const DECLARATIONS_FILE = "release/type-declarations.json";
/** The name of the copy a deployment keeps beside its manifest. */
export const RETAINED_FILE = "type-declarations.json";
/**
 * The SHA-256 of this release's file, written here by hand and never read from the file or from release.json. A
 * replacement set signed by another key is self-consistent, so this is the only thing that says "the release's set".
 * tools/release.mjs refuses to write a release whose file has another digest: a change of the standard Types is then
 * a change of this line, seen in review.
 */
export const RELEASE_DECLARATIONS_SHA256 = "0x6fdc7fdccdc792edbc5fc35dbf36bd6d3587b49f2b738543c1890dff247724fd";

const FIELDS = ["schema", "declarationKey", "types"];
const TYPE_FIELDS = ["type", "typeId", "refTypes", "ruleCodehash", "ruleInitcodeHash", "descriptor", "declarationSig"];
const HASH = /^0x[0-9a-f]{64}$/;
const BYTES = /^0x(?:[0-9a-f]{2})+$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const HALF_ORDER = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;

const refuse = (code, message, details) => { throw new FixtureError(code, message, EXIT.USAGE, details); };
export const isDeclarationRefusal = (e) => e instanceof FixtureError && e.code.startsWith("DECLARATION_");
export const declarationsDigest = (text) => `0x${createHash("sha256").update(text).digest("hex")}`;
/** Whether a file is this release's set, by the pinned digest alone. */
export const setOf = (sha256, pinned = RELEASE_DECLARATIONS_SHA256) => (sha256 === pinned ? "release" : "other");

// ---- the declaration signature (TypeRegistry.declarationDigest and _recoverMismatch) ------------------------------

const enc = (types, values) => encodeAbiParameters(types.map((type) => ({ type })), values);
const h = (s) => keccak256(toHex(s));
/** The EIP-712 declaration digest (TypeRegistry.declarationDigest; chain-free). */
export function declarationDigest(typeId) {
  const domain = keccak256(enc(["bytes32", "bytes32", "bytes32"], [h("EIP712Domain(string name,string version)"), h("EFS Type Declaration"), h("1")]));
  return keccak256(concat(["0x1901", domain, keccak256(enc(["bytes32", "bytes32"], [h("TypeDeclaration(bytes32 typeId)"), typeId]))]));
}
/** What the registry finds wrong with `sig` as `key`'s declaration of `typeId`, or null. The four cases and their
 *  numbers are TypeRegistry._recoverMismatch's (E_DECLARATION). */
export async function signatureFault(typeId, key, sig) {
  if (!/^0x[0-9a-fA-F]*$/.test(sig) || size(sig) !== 65) return { code: 1, why: `it is ${(sig.length - 2) / 2} bytes, and the registry takes 65` };
  const s = BigInt(`0x${sig.slice(66, 130)}`);
  const v = Number(`0x${sig.slice(130)}`);
  if (v !== 27 && v !== 28) return { code: 2, why: `its last byte v is ${v}, and the registry takes 27 or 28` };
  if (s > HALF_ORDER) return { code: 2, why: "its s is in the upper half of the curve order, and the registry takes only the lower one" };
  let signer;
  try { signer = await recoverAddress({ hash: declarationDigest(typeId), signature: sig }); } catch { return { code: 3, why: "no signer can be recovered from it" }; }
  return getAddress(signer) === getAddress(key) ? null : { code: 4, why: `it is ${signer}'s signature, not ${key}'s`, signer };
}

// ---- the file ------------------------------------------------------------------------------------------------------

/** The canonical bytes: the fields in this order, two spaces, a final newline. `profile` is the Types of a plan, a
 *  release manifest or another file, in the release's order. */
export function declarationsText({ declarationKey, profile }) {
  const types = profile.map((p) => Object.fromEntries(TYPE_FIELDS.map((k) => [k, p[k]])));
  return `${JSON.stringify({ schema: DECLARATIONS_SCHEMA, declarationKey, types }, null, 2)}\n`;
}

/** The parsed file, or DECLARATION_SHAPE. tools/deploy-plan.mjs validate() does not enforce lengths, patterns or
 *  unknown fields, so they are checked here one by one. Returns {text, sha256, declarationKey, types}. */
export function parseDeclarations(text, { name = DECLARATIONS_FILE, typeNames } = {}) {
  const bad = (what) => refuse("DECLARATION_SHAPE", `${name}: ${what}. Use the file exactly as it was published.`);
  let doc;
  try { doc = JSON.parse(text); } catch (e) { bad(`not JSON (${e.message})`); }
  const exactly = (v, fields, at) => {
    if (v === null || typeof v !== "object" || Array.isArray(v)) bad(`${at} is not an object`);
    for (const k of Object.keys(v)) if (!fields.includes(k)) bad(`${at} has an unknown field ${JSON.stringify(k)}`);
    for (const k of fields) if (!Object.hasOwn(v, k)) bad(`${at} has no ${k}`);
  };
  const matches = (v, pattern, at, what) => { if (typeof v !== "string" || !pattern.test(v)) bad(`${at} is not ${what} (got ${JSON.stringify(v)?.slice(0, 80)})`); };
  if (doc !== null && typeof doc === "object" && !Array.isArray(doc) && Object.hasOwn(doc, "schema") && doc.schema !== DECLARATIONS_SCHEMA) bad(`its schema is ${JSON.stringify(doc.schema)}, not ${DECLARATIONS_SCHEMA}`);
  exactly(doc, FIELDS, "the document");
  matches(doc.declarationKey, ADDRESS, "declarationKey", "an address");
  if (getAddress(doc.declarationKey.toLowerCase()) !== doc.declarationKey) bad(`declarationKey ${doc.declarationKey} does not have its checksum capitals (${getAddress(doc.declarationKey.toLowerCase())})`);
  if (!Array.isArray(doc.types)) bad("types is not a list");
  if (doc.types.length !== typeNames.length) bad(`types holds ${doc.types.length} Types, and a set is all ${typeNames.length} or nothing`);
  doc.types.forEach((t, i) => {
    exactly(t, TYPE_FIELDS, `types[${i}]`);
    if (t.type !== typeNames[i]) bad(`types[${i}] is ${JSON.stringify(t.type)}, and the release's order has ${typeNames[i]} there`);
    for (const k of ["typeId", "ruleCodehash", "ruleInitcodeHash"]) matches(t[k], HASH, `${t.type} ${k}`, "0x and 64 lowercase hex digits");
    if (!Array.isArray(t.refTypes)) bad(`${t.type} refTypes is not a list`);
    t.refTypes.forEach((r, j) => matches(r, HASH, `${t.type} refTypes[${j}]`, "0x and 64 lowercase hex digits"));
    for (const k of ["descriptor", "declarationSig"]) matches(t[k], BYTES, `${t.type} ${k}`, "0x and whole bytes of lowercase hex");
  });
  // one set has one file and one digest. This also refuses what JSON.parse hides: a field written twice
  if (declarationsText({ declarationKey: doc.declarationKey, profile: doc.types }) !== text) bad("its bytes are not the canonical form (the field order, two spaces of indentation, no repeated field, one final newline)");
  return { text, sha256: declarationsDigest(text), declarationKey: doc.declarationKey, types: doc.types };
}

/** Where two byte strings first differ, for a refusal a person can act on. */
function firstDifference(got, want) {
  let i = 2;
  while (i < got.length && i < want.length && got[i] === want[i]) i++;
  const at = (i - 2) >> 1;
  const byte = (x) => (x.length > 2 + at * 2 ? `0x${x.slice(2 + at * 2, 4 + at * 2)}` : "nothing");
  return `byte ${at} is ${byte(got)}, and this source gives ${byte(want)} (${size(got)} bytes, hash ${keccak256(got)}; this source: ${size(want)} bytes, hash ${keccak256(want)})`;
}

/**
 * The whole check of a parsed file against this build, before anything else is touched. `expected` is
 * tools/deploy-plan.mjs deriveTypes(file.declarationKey): the Types this source and these compiled rules give for that
 * key, `order` the order in which they depend on each other, so that the first refusal names the cause and not a
 * Type that only refers to it.
 */
export async function checkDeclarations(file, { expected, order = expected.map((_, i) => i), name = DECLARATIONS_FILE, build = "this build" }) {
  const end = "Nothing was installed, and the plan was not built: a set is used whole or not at all.";
  for (const t of order) {
    const got = file.types[t];
    const want = expected[t];
    for (const [k, what] of [["ruleCodehash", "the rule's code hash"], ["ruleInitcodeHash", "the rule's creation code hash"]]) {
      if (got[k] !== want[k]) refuse("DECLARATION_RULE", `${name}: ${got.type}: ${what} is ${got[k]}, and ${want.rule} of ${build} has ${want[k]}. The file belongs to another release's rules. ${end}`, { type: got.type, field: k, got: got[k], want: want[k] });
    }
    if (got.descriptor !== want.descriptor) refuse("DECLARATION_DESCRIPTOR", `${name}: ${got.type}: the descriptor is not the one this source gives for the key ${file.declarationKey}: ${firstDifference(got.descriptor, want.descriptor)}. ${end}`, { type: got.type, field: "descriptor", got: got.descriptor, want: want.descriptor });
    if (JSON.stringify(got.refTypes) !== JSON.stringify(want.refTypes)) refuse("DECLARATION_DESCRIPTOR", `${name}: ${got.type}: the references are ${JSON.stringify(got.refTypes)}, and this source gives ${JSON.stringify(want.refTypes)}. ${end}`, { type: got.type, field: "refTypes", got: got.refTypes, want: want.refTypes });
    if (got.typeId !== want.typeId) refuse("DECLARATION_TYPE_ID", `${name}: ${got.type}: the file says the Type id is ${got.typeId}, and its own descriptor, references and rule give ${want.typeId}. ${end}`, { type: got.type, field: "typeId", got: got.typeId, want: want.typeId });
  }
  for (const t of order) {
    const got = file.types[t];
    const fault = await signatureFault(expected[t].typeId, file.declarationKey, got.declarationSig);
    if (fault) refuse("DECLARATION_SIGNATURE", `${name}: ${got.type}: the registry would refuse the signature ${got.declarationSig} with E_DECLARATION(${fault.code}): ${fault.why}. ${end}`, { type: got.type, registryCode: fault.code });
  }
  return file;
}

export function readDeclarationsText(path) {
  try { return readFileSync(resolve(path), "utf8"); } catch (e) { return refuse("DECLARATION_FILE", `--type-declarations ${path} cannot be read (${e.code ?? e.message})`); }
}

/** The planned evidence a plan and a manifest keep: which input file, and whether it is this release's. */
export const plannedEvidence = (file) => ({ sha256: file.sha256, set: setOf(file.sha256) });

/** One line for an operator: whose set this is. */
export const setLine = (file) => `the thirteen Type declarations are reused from a file signed by ${file.declarationKey} (sha256 ${file.sha256}): ${setOf(file.sha256) === "release" ? `this release's standard set (${DECLARATIONS_FILE})` : "NOT this release's pinned file. Compare Type ids, not file hashes: two valid signatures of the same Types give two files with the same ids"}`;

/** One line for an operator whose plan signs its own Types: how many ids are the release's. `text` is the release's
 *  file, or null where this checkout has none; it counts only under the pinned digest. */
export function ownTypesLine(typeIds, text) {
  if (text === null || setOf(declarationsDigest(text)) !== "release") return `this plan signs its own Types; ${DECLARATIONS_FILE} ${text === null ? "is not in this checkout" : "is not this release's file (its digest is not the pinned one)"}, so their ids were not compared with the release's`;
  const standard = new Map(JSON.parse(text).types.map((t) => [t.type, t.typeId]));
  const same = Object.entries(typeIds).filter(([type, id]) => standard.get(type) === id).length;
  return `this plan signs its own Types: ${same} of ${standard.size} Type ids match the release's${same === standard.size ? "" : `, so the same text or topic has another id here than on a deployment with the standard set (--type-declarations ${DECLARATIONS_FILE} reuses it)`}`;
}

// ---- the copy a deployment keeps -----------------------------------------------------------------------------------

/**
 * The input of a deployment that was made before: `kept` is the digest its journal, lease or manifest recorded (null
 * when it used none), `path` the copy kept beside it, `given` the text of a file named now (null when none was). Returns
 * the text to use, or null; DECLARATION_INPUT when they do not agree. Nothing is ever rebuilt from defaults.
 */
export function retainedInput({ kept, path, given = null, what }) {
  const named = given === null ? null : declarationsDigest(given);
  if (kept === null) {
    if (named !== null) refuse("DECLARATION_INPUT", `${what} was made without a declarations file, and --type-declarations now names one (sha256 ${named}). Its Types would be others. Leave the option out.`);
    return null;
  }
  if (named !== null) {
    if (named !== kept) refuse("DECLARATION_INPUT", `${what} was made with the declarations file of sha256 ${kept}, and --type-declarations now names another (sha256 ${named}). Leave the option out to use the kept copy, ${path}.`, { kept, given: named });
    return given;
  }
  let text;
  try { text = readFileSync(path, "utf8"); } catch (e) { return refuse("DECLARATION_INPUT", `${what} was made with the declarations file of sha256 ${kept}, and its copy ${path} cannot be read (${e.code ?? e.message}). Pass that file with --type-declarations.`, { kept }); }
  const found = declarationsDigest(text);
  if (found !== kept) refuse("DECLARATION_INPUT", `${what} was made with the declarations file of sha256 ${kept}, and the copy ${path} has sha256 ${found}: it was changed. Pass the original with --type-declarations.`, { kept, found });
  return text;
}

// ---- what a chain holds --------------------------------------------------------------------------------------------

/** DescriptorStore: the blob's runtime is one STOP byte, the descriptor, then the signature; CREATE2 at salt 0. */
export const blobRuntimeOf = (descriptor, sig) => concat(["0x00", descriptor, sig]);
export const blobAddressOf = (store, runtime) => getContractAddress({ opcode: "CREATE2", from: store, salt: `0x${"00".repeat(32)}`, bytecode: concat(["0x600B5981380380925939F3", runtime]) });

/**
 * One installed Type, judged by itself and not by the plan's blob: the first registration fixes the blob, anyone may
 * register, and another valid signature by the same key gives another blob for the same id. `planned` is the plan's
 * profile row, `seen` what one block of the chain says of its id: {mandatory, mandatoryCodehash, ruleId, shape,
 * descriptorBlob, blobCode, refTypes, key, installed, signatureHash}. `typeIdOf(descriptor, refs, rule)` and
 * `shapeOf(descriptor)` are the id rule (tools/deploy-plan.mjs keys). Returns {faults, row}: `faults` is empty when the
 * Type is the intended one, `row` is the evidence as observed.
 */
export async function judgeInstalled({ planned: p, seen, key, store, typeIdOf, shapeOf }) {
  const faults = [];
  const want = (what, got, expected) => { if (String(got).toLowerCase() !== String(expected).toLowerCase()) faults.push(`${what}: chain ${got} != expected ${expected}`); };
  const code = seen.blobCode ?? "0x";
  // the blob, read back: everything after it is about what is really there
  const held = size(p.descriptor);
  const descriptor = size(code) > 66 ? `0x${code.slice(4, -130)}` : "0x";
  const signature = size(code) > 66 ? `0x${code.slice(-130)}` : "0x";
  if (size(code) !== held + 66 || !code.startsWith("0x00")) faults.push(`blob code: ${size(code)} bytes at ${seen.descriptorBlob}, expected one zero byte, the ${held} descriptor bytes and a 65-byte signature`);
  want("descriptor", descriptor, p.descriptor);
  want("blob address", seen.descriptorBlob, blobAddressOf(store, code));
  want("references", JSON.stringify(seen.refTypes), JSON.stringify(p.refTypes));
  want("shape", seen.shape, shapeOf(descriptor));
  want("Type id from the installed parts", typeIdOf(descriptor, seen.refTypes, seen.ruleId), p.typeId);
  want("rule id", seen.ruleId, p.ruleCodehash);
  want("bound rule", seen.mandatory, p.instance);
  want("bound rule's code hash", seen.mandatoryCodehash, p.ruleCodehash);
  want("declaration installed", seen.installed, true);
  want("declaring key", seen.key, key);
  want("signature hash", seen.signatureHash, keccak256(signature));
  const fault = await signatureFault(p.typeId, key, signature);
  if (fault) faults.push(`signature: ${fault.why}`);
  return {
    faults,
    row: {
      type: p.type, typeId: p.typeId, declarationKey: seen.key, rule: seen.mandatory, ruleCodehash: seen.mandatoryCodehash,
      blob: seen.descriptorBlob, blobCodehash: keccak256(code), signature, signatureHash: seen.signatureHash, asPlanned: String(seen.descriptorBlob).toLowerCase() === p.blob.toLowerCase(),
    },
  };
}

/** What a deployment's own registration calls do not say. A call that finds the Type already there succeeds and changes
 *  nothing. The transaction that installed it is the one with the registry's TypeRegistered event for that id and blob,
 *  and nothing here looks for it. */
export const CALL_NOTE = "who installed each Type was NOT checked: typeDeclarations.installed[].callTxHash is this deployment's own registerDescribed call, as its journal has it, and that call also succeeds when the Type was already there";

/** What to say about Types registered with a blob other than the planned one: a fact to report, not a mismatch. */
export function installedNotes(rows) {
  const others = rows.filter((r) => !r.asPlanned);
  return others.length ? [`${others.length} of ${rows.length} Types hold another blob than the planned one, with another valid signature by the same declaring key (${others.map((r) => r.type).join(", ")}): the ids and rules are the intended ones, and the installed blob and signature are recorded as observed`] : [];
}
