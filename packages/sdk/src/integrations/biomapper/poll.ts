// SPDX-License-Identifier: MIT
// The poll file and its on-chain key (agreed by the SDK and contracts devs, 2026-12-08; PM: "a reader recomputes the
// on-chain tally key from the file's own fields plus its author, so nobody can hijack a tally").
//
// A poll is an ordinary EFS file holding JSON (efs-poll/1). Its choices are revisions (immutable: a file's HEAD could
// move after people vote, so "Dawn" could quietly become another image), in the order of their index. Its `count`
// says where the votes are counted: a GatedPoll counter (`counter`), or tags its readers count (`tags`). Either way the
// gate decides who may vote (`eligible(account, scope)`, or a BiomapperLog itself), in one scope (for Biomapper, a
// generation).
//
// The key is never written in the file. pollId = keccak256(abi.encode(POLL_DOMAIN, author, gate, scope, choices,
// subject)): author is the 32-byte principal that PUBLISHED the poll's revision (never the file's contents, never the
// HEAD author, who may have adopted it), subject the keccak256 of the file's exact bytes. The counter computes the same
// id from the same five fields on every vote, so every vote under an id passed that id's gate at that scope. Any edit
// to the file is a new poll with an empty tally.
import { encodeAbiParameters, keccak256, toBytes } from "viem";
import { misuse } from "../../core/errors.js";
import { type Address, type Hex, isAddress, isWord, lower, type RecordId } from "../../core/hex.js";
import { utf8DecodeStrict, utf8Encode } from "../../core/platform.js";

/** The poll file's format word. */
export const POLL_FORMAT: "efs-poll/1" = "efs-poll/1";
/** keccak256("efs.integrations.GatedPoll.poll/1"): the counter's own domain word. */
export const POLL_DOMAIN: Hex = keccak256(toBytes("efs.integrations.GatedPoll.poll/1"));
/** The most choices the counter takes (uint16 choices, 1 to 256; a poll needs at least 2). */
export const MAX_CHOICES = 256;
/** The largest poll file read: a poll is a question and a list of ids. */
export const MAX_POLL_BYTES: number = 64 * 1024;
/** The longest question a poll file takes, in UTF-8 bytes. */
export const MAX_QUESTION = 1024;
/** The longest choice label a poll file takes, in UTF-8 bytes. */
export const MAX_LABEL = 256;

export interface PollChoice {
  label: string;
  /** The revision this choice stands for (a record id). */
  target: RecordId;
}
export type PollCount =
  | { kind: "counter"; chainId: number; counter: Address; gate: Address; scope: Hex }
  | { kind: "tags"; chainId: number; gate: Address; scope: Hex };
export interface PollFile {
  format: typeof POLL_FORMAT;
  question: string;
  choices: readonly PollChoice[];
  count: PollCount;
}

export type ParsedPoll =
  | {
      ok: true;
      poll: PollFile;
      /** keccak256 of the exact bytes parsed: the key's subject. */
      subject: Hex;
    }
  | { ok: false; why: string };

/** A Biomapper generation as a poll's scope: the 32-byte big-endian number. */
export function scopeOfGeneration(generation: bigint): Hex {
  if (typeof generation !== "bigint" || generation <= 0n || generation >= 1n << 256n)
    throw misuse("generation must be a positive bigint");
  return `0x${generation.toString(16).padStart(64, "0")}`;
}
/** A scope read back as a generation (a Biomapper gate's scope). */
export function generationOfScope(scope: Hex): bigint {
  if (!isWord(scope)) throw misuse("scope must be a 32-byte word");
  return BigInt(scope);
}

const utf8Length = (s: string): number => utf8Encode(s).length;
const own = (o: object, keys: readonly string[]) => Object.keys(o).every((k) => keys.includes(k));
const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** A poll's fields checked, or why not. Unknown fields are refused: a later format is a new `format`. */
function checkPoll(v: unknown): { ok: true; poll: PollFile } | { ok: false; why: string } {
  const no = (why: string) => ({ ok: false as const, why });
  if (!isObject(v)) return no("not a JSON object");
  if (!own(v, ["format", "question", "choices", "count"])) return no("unknown field");
  if (v["format"] !== POLL_FORMAT) return no(`format is not ${POLL_FORMAT}`);
  const q = v["question"];
  if (typeof q !== "string" || q.trim() === "" || utf8Length(q) > MAX_QUESTION)
    return no(`question must be 1 to ${MAX_QUESTION} bytes of text`);
  const cs = v["choices"];
  if (!Array.isArray(cs) || cs.length < 2 || cs.length > MAX_CHOICES)
    return no(`choices must be 2 to ${MAX_CHOICES}`);
  const choices: PollChoice[] = [];
  const seen = new Set<string>();
  for (const [i, c] of cs.entries()) {
    if (!isObject(c) || !own(c, ["label", "target"]))
      return no(`choice ${i}: label and target only`);
    const label = c["label"];
    if (typeof label !== "string" || label.trim() === "" || utf8Length(label) > MAX_LABEL)
      return no(`choice ${i}: label must be 1 to ${MAX_LABEL} bytes of text`);
    const target = c["target"];
    if (!isWord(target)) return no(`choice ${i}: target must be a revision id (32 bytes)`);
    const t = lower(target);
    if (seen.has(t)) return no(`choice ${i}: target repeats an earlier choice`);
    seen.add(t);
    choices.push({ label, target: t as RecordId });
  }
  const c = v["count"];
  if (!isObject(c)) return no("count must be an object");
  const kind = c["kind"];
  const chainId = c["chainId"];
  if (kind !== "counter" && kind !== "tags") return no("count.kind must be counter or tags");
  if (
    !own(
      c,
      kind === "counter"
        ? ["kind", "chainId", "counter", "gate", "scope"]
        : ["kind", "chainId", "gate", "scope"],
    )
  )
    return no(`count: unknown field for kind ${kind}`);
  if (typeof chainId !== "number" || !Number.isSafeInteger(chainId) || chainId <= 0)
    return no("count.chainId must be a positive integer");
  if (!isAddress(c["gate"])) return no("count.gate must be an address");
  if (!isWord(c["scope"])) return no("count.scope must be a 32-byte word");
  const gate = lower(c["gate"]);
  const scope = lower(c["scope"]);
  let count: PollCount;
  if (kind === "counter") {
    if (!isAddress(c["counter"])) return no("count.counter must be an address");
    count = { kind, chainId, counter: lower(c["counter"]), gate, scope };
  } else count = { kind, chainId, gate, scope };
  return { ok: true, poll: { format: POLL_FORMAT, question: q, choices, count } };
}

/** A poll file's bytes, read: the poll and its subject, or why it is not a poll. Never throws. */
export function parsePoll(bytes: Uint8Array): ParsedPoll {
  if (bytes.length > MAX_POLL_BYTES)
    return { ok: false, why: `larger than ${MAX_POLL_BYTES} bytes` };
  let v: unknown;
  try {
    const text = utf8DecodeStrict(bytes);
    if (text === undefined) return { ok: false, why: "not UTF-8 JSON" };
    v = JSON.parse(text);
  } catch {
    return { ok: false, why: "not UTF-8 JSON" };
  }
  const r = checkPoll(v);
  return r.ok ? { ok: true, poll: r.poll, subject: keccak256(bytes) } : r;
}

/** The bytes of a poll file to publish (compact JSON, fields in the format's order). Misuse if it isn't a poll. */
export function encodePoll(poll: PollFile): Uint8Array {
  const r = checkPoll(poll);
  if (!r.ok) throw misuse(`not an ${POLL_FORMAT} poll: ${r.why}`);
  const p = r.poll;
  const count =
    p.count.kind === "counter"
      ? {
          kind: p.count.kind,
          chainId: p.count.chainId,
          counter: p.count.counter,
          gate: p.count.gate,
          scope: p.count.scope,
        }
      : { kind: p.count.kind, chainId: p.count.chainId, gate: p.count.gate, scope: p.count.scope };
  return utf8Encode(
    JSON.stringify({
      format: p.format,
      question: p.question,
      choices: p.choices.map((c) => ({ label: c.label, target: c.target })),
      count,
    }),
  );
}

/** The fields of a poll's on-chain key. */
export interface PollKeyFields {
  /** The principal that published the poll's revision. */
  author: Hex;
  gate: Address;
  scope: Hex;
  choices: number;
  /** keccak256 of the poll file's exact bytes. */
  subject: Hex;
}

/** The poll's id in the counter: keccak256(abi.encode(POLL_DOMAIN, author, gate, scope, uint16 choices, subject)). */
export function pollIdOf(k: PollKeyFields): Hex {
  if (!isWord(k.author) || !isWord(k.scope) || !isWord(k.subject) || !isAddress(k.gate))
    throw misuse("pollIdOf: author, scope and subject are 32-byte words, gate an address");
  if (!Number.isInteger(k.choices) || k.choices < 1 || k.choices > MAX_CHOICES)
    throw misuse(`pollIdOf: choices is 1 to ${MAX_CHOICES}`);
  return keccak256(
    encodeAbiParameters(
      [
        { type: "bytes32" },
        { type: "bytes32" },
        { type: "address" },
        { type: "bytes32" },
        { type: "uint16" },
        { type: "bytes32" },
      ],
      [POLL_DOMAIN, k.author, k.gate, k.scope, k.choices, k.subject],
    ),
  );
}
