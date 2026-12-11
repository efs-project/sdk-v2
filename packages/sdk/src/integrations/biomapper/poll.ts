// SPDX-License-Identifier: MIT
// The poll file and its on-chain key (agreed by the SDK and contracts devs, 2026-12-08; PM: "a reader recomputes the
// on-chain tally key from the file's own fields plus its author, so nobody can hijack a tally").
//
// A poll is an ordinary EFS file holding JSON (efs-poll/1). Its choices are labels, in the order of their index; a
// choice may also name a revision, its `target` (immutable: a file's HEAD could move after people vote, so "Dawn"
// could quietly become another image). A poll's effect is its winner's target; a winner with no target has none. Its
// `count` says where the votes are counted: a GatedPoll counter (`counter`), or tags its readers count (`tags`). Either
// way the gate decides who may vote (`eligible(account, scope)`, or a BiomapperLog itself), in one scope (for
// Biomapper, a generation).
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
/**
 * The largest poll file, and the only limit on one (PM 2026-12-11). Why: a poll file is untrusted (anyone can publish
 * one), and this bounds the read of its bytes before they are parsed. The writer refuses at the same number
 * (encodePoll, checkPollFile), so the largest poll that encodes also parses. Raisable: nothing on chain depends on it
 * (the counter sees only the file's hash), so a later SDK may read larger files.
 */
export const MAX_POLL_BYTES: number = 64 * 1024;

export interface PollChoice {
  /**
   * The choice's text. Refused only when empty or holding a lone surrogate; two choices may have the same label (a
   * vote counts a number).
   */
  label: string;
  /**
   * The revision this choice stands for (a record id): the poll's effect when this choice wins. Absent: the choice
   * is its label and nothing else, and a poll it wins has no effect (pollResult's `winner.target` is absent too).
   */
  target?: RecordId;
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

/**
 * Why a value is not a poll. `field` is where: a path such as "question", "choices[3].label", "choices[3].target",
 * "count.gate" or "format" (an unknown field is named by its own path, "count.note"), and "" for the whole document
 * (not JSON, not UTF-8, not an object, too large).
 */
export interface PollRefusal {
  ok: false;
  why: string;
  field: string;
}

/** A value checked as a poll file (checkPollFile): the poll, or why not and where. */
export type PollFileCheck = { ok: true; poll: PollFile } | PollRefusal;

export type ParsedPoll =
  | {
      ok: true;
      poll: PollFile;
      /** keccak256 of the exact bytes parsed: the key's subject. */
      subject: Hex;
    }
  | PollRefusal;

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

/** The first key of `o` that is not one of `keys`, if any. */
const unknownKey = (o: object, keys: readonly string[]): string | undefined =>
  Object.keys(o).find((k) => !keys.includes(k));
/**
 * A UTF-16 surrogate with no partner: no UTF-8 can hold it (TextEncoder would write U+FFFD in its place), yet
 * JSON.stringify writes it as an ASCII escape ("\ud800") that JSON.parse turns back into the lone surrogate. So it is
 * refused on both sides, by the field that holds it. With the `u` flag a paired surrogate is one code point, so only a
 * lone one is \p{Cs}.
 */
const loneSurrogate = (s: string): boolean => /\p{Cs}/u.test(s);
const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * A poll's fields checked, or why not and where. Unknown fields are refused: a later format is a new `format`. A text
 * is refused only when empty (spaces are text) or holding a lone surrogate: the file's size (MAX_POLL_BYTES) is the
 * only limit.
 */
function checkPoll(v: unknown): PollFileCheck {
  const no = (field: string, why: string): PollRefusal => ({ ok: false, why, field });
  if (!isObject(v)) return no("", "not a JSON object");
  const extra = unknownKey(v, ["format", "question", "choices", "count"]);
  if (extra !== undefined) return no(extra, `unknown field ${JSON.stringify(extra)}`);
  if (v["format"] !== POLL_FORMAT) return no("format", `format is not ${POLL_FORMAT}`);
  const q = v["question"];
  if (typeof q !== "string" || q === "") return no("question", "question must be text, not empty");
  if (loneSurrogate(q)) return no("question", "question holds a lone surrogate (not UTF-8 text)");
  const cs = v["choices"];
  if (!Array.isArray(cs) || cs.length < 2 || cs.length > MAX_CHOICES)
    return no("choices", `choices must be a list of 2 to ${MAX_CHOICES}`);
  const choices: PollChoice[] = [];
  for (const [i, c] of cs.entries()) {
    const at = `choices[${i}]`;
    if (!isObject(c)) return no(at, `choice ${i} must be an object`);
    const other = unknownKey(c, ["label", "target"]);
    if (other !== undefined)
      return no(`${at}.${other}`, `choice ${i}: unknown field ${JSON.stringify(other)}`);
    const label = c["label"];
    if (typeof label !== "string" || label === "")
      return no(`${at}.label`, `choice ${i}: label must be text, not empty`);
    if (loneSurrogate(label))
      return no(`${at}.label`, `choice ${i}: label holds a lone surrogate (not UTF-8 text)`);
    const target = c["target"];
    // No target (or undefined, which JSON never writes): a text-only choice.
    if (target === undefined) {
      choices.push({ label });
      continue;
    }
    if (!isWord(target))
      return no(`${at}.target`, `choice ${i}: target must be a revision id (32 bytes)`);
    choices.push({ label, target: lower(target) as RecordId });
  }
  const c = v["count"];
  if (!isObject(c)) return no("count", "count must be an object");
  const kind = c["kind"];
  const chainId = c["chainId"];
  if (kind !== "counter" && kind !== "tags")
    return no("count.kind", "count.kind must be counter or tags");
  const countExtra = unknownKey(
    c,
    kind === "counter"
      ? ["kind", "chainId", "counter", "gate", "scope"]
      : ["kind", "chainId", "gate", "scope"],
  );
  if (countExtra !== undefined)
    return no(`count.${countExtra}`, `count: unknown field ${countExtra} for kind ${kind}`);
  if (typeof chainId !== "number" || !Number.isSafeInteger(chainId) || chainId <= 0)
    return no("count.chainId", "count.chainId must be a positive integer");
  if (!isAddress(c["gate"])) return no("count.gate", "count.gate must be an address");
  if (!isWord(c["scope"])) return no("count.scope", "count.scope must be a 32-byte word");
  const gate = lower(c["gate"]);
  const scope = lower(c["scope"]);
  let count: PollCount;
  if (kind === "counter") {
    if (!isAddress(c["counter"])) return no("count.counter", "count.counter must be an address");
    count = { kind, chainId, counter: lower(c["counter"]), gate, scope };
  } else count = { kind, chainId, gate, scope };
  return { ok: true, poll: { format: POLL_FORMAT, question: q, choices, count } };
}

/** A checked poll's bytes: compact JSON, fields in the format's order, no `target` key on a text-only choice. */
function bytesOf(p: PollFile): Uint8Array {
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
      choices: p.choices.map((c) =>
        c.target === undefined ? { label: c.label } : { label: c.label, target: c.target },
      ),
      count,
    }),
  );
}

/** The check and the bytes encodePoll would write: refused as too large where parsePoll would refuse them. */
function checked(v: unknown): { ok: true; poll: PollFile; bytes: Uint8Array } | PollRefusal {
  const r = checkPoll(v);
  if (!r.ok) return r;
  const bytes = bytesOf(r.poll);
  if (bytes.length > MAX_POLL_BYTES)
    return {
      ok: false,
      why: `encodes to ${bytes.length} bytes, larger than ${MAX_POLL_BYTES}`,
      field: "",
    };
  return { ok: true, poll: r.poll, bytes };
}

/**
 * Is `value` a poll file encodePoll would write, and if not, why and which field: for a form, before encoding. The
 * poll comes back with its ids lower-cased, as encodePoll writes them. Never throws.
 */
export function checkPollFile(value: unknown): PollFileCheck {
  const r = checked(value);
  return r.ok ? { ok: true, poll: r.poll } : r;
}

/** A poll file's bytes, read: the poll and its subject, or why (and where) it is not a poll. Never throws. */
export function parsePoll(bytes: Uint8Array): ParsedPoll {
  const whole = (why: string): PollRefusal => ({ ok: false, why, field: "" });
  if (bytes.length > MAX_POLL_BYTES) return whole(`larger than ${MAX_POLL_BYTES} bytes`);
  let v: unknown;
  try {
    const text = utf8DecodeStrict(bytes);
    if (text === undefined) return whole("not UTF-8 JSON");
    v = JSON.parse(text);
  } catch {
    return whole("not UTF-8 JSON");
  }
  const r = checkPoll(v);
  return r.ok ? { ok: true, poll: r.poll, subject: keccak256(bytes) } : r;
}

/**
 * The bytes of a poll file to publish (compact JSON, fields in the format's order; a text-only choice has no `target`
 * key). MISUSE if it isn't a poll, with the failing `field` in its details (see PollRefusal).
 */
export function encodePoll(poll: PollFile): Uint8Array {
  const r = checked(poll);
  if (!r.ok) throw misuse(`not an ${POLL_FORMAT} poll: ${r.why}`, { field: r.field });
  return r.bytes;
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
