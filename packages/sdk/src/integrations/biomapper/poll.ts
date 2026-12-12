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
//
// efs-poll/2 (PM rulings 2026-12-12, "a setting decided by a poll"): every choice carries a `value`, and the file names
// its `effect`: the PROPERTY position it decides (realm, subject, key), the kind of its values, its scope, its rule and
// its round. The key is /1's, from keccak256 of the file's exact bytes. A contract can't read JSON, so the file's bytes
// begin with a fixed prefix holding c, the commitment of every word a contract needs (pollWords, pollCommit): a
// contract checks the bytes' hash against the poll id, reads c at POLL2_COMMIT_OFFSET, and checks the words it is given
// against c. The parser recomputes c from the readable fields and refuses a file where they disagree, or whose bytes
// are not exactly the encoder's (one canonical encoding), so a file's readable fields and its c are one fact.
// Proposed 2026-12-12 (PM correction), pending the contracts dev; vectors in test/vectors/poll-effect.json.
import { concat, encodeAbiParameters, keccak256, pad, sha256, toBytes } from "viem";
import { EfsFault, misuse } from "../../core/errors.js";
import {
  type Address,
  bytesToHex,
  type Hex,
  isAddress,
  isWord,
  lower,
  type RecordId,
} from "../../core/hex.js";
import { utf8DecodeStrict, utf8Encode } from "../../core/platform.js";
import type { DeploymentInfo } from "../../deployment/manifest.js";
import { FILES, PURPOSES } from "../../generated/constants.js";
import type { DecisionEffect, DecisionValue } from "../../tags/decided.js";
import { checkText, type TopicTypes, textRecordId } from "../../tags/topics.js";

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

/** The /2 poll file's format word: a poll whose winner decides a setting (POLL_FORMAT, /1, has no effect). */
export const POLL_FORMAT_2: "efs-poll/2" = "efs-poll/2";

/**
 * What a /2 choice stands for: the value the setting takes when it wins. Each is one word at the PROPERTY position
 * (valueWords): a text is its text/1 record (content-addressed, the same whoever publishes it), which must be on the
 * ledger when a result is applied (a contract can't publish a record from its hash); a revision, a record or a file
 * is its id (a file by its subject); an address is itself, left-padded.
 */
export type PollValue = DecisionValue;

/** How the ledger stores a /2 poll's values (one kind for all of them): the target kind a bind records. */
export type PollValueKind = DecisionEffect["valueKind"];
/**
 * What a /2 poll decides: the property `key` (its role id) on `subject` in `realm`. `subject.id` is the subject word as
 * the chain holds it (an address subject is its home: the address left-padded to 32 bytes); its `kind` is for people
 * and is not committed. `valueKind`: every value's ledger kind (a text, a revision or a record is a record, a file a
 * subject). `scope`: "here" decides only at `subject` itself; "here-and-below" also where the setting is inherited
 * below it. `round`: 32 random bytes made once when the poll is made (newPollRound), never again, so two polls with
 * the same words are two polls.
 */
export type PollEffect = DecisionEffect;
/** A /2 choice: its label, and the value it stands for (required). */
export interface PollChoice2 {
  label: string;
  value: PollValue;
}
/** An efs-poll/2 file: a poll whose winner decides a setting. */
export interface PollFile2 {
  format: typeof POLL_FORMAT_2;
  question: string;
  choices: readonly PollChoice2[];
  count: PollCount;
  effect: PollEffect;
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
export type PollFileCheck = { ok: true; poll: PollFile | PollFile2 } | PollRefusal;

export type ParsedPoll =
  | {
      ok: true;
      /** An efs-poll/1 or efs-poll/2 poll: tell them apart by `poll.format`. */
      poll: PollFile | PollFile2;
      /** keccak256 of the exact bytes parsed: the key's subject (/1 and /2 alike). */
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
function checkPoll(v: unknown, types?: PollTypes, fromFile = false): PollFileCheck {
  if (isObject(v) && v["format"] === POLL_FORMAT_2) return checkPoll2(v, fromFile, types);
  return checkPoll1(v);
}

const no = (field: string, why: string): PollRefusal => ({ ok: false, why, field });

/** A poll's `count`, or why not and where (the same for /1 and /2). */
function checkCount(c: unknown): PollCount | PollRefusal {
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
  if (kind === "counter") {
    if (!isAddress(c["counter"])) return no("count.counter", "count.counter must be an address");
    return { kind, chainId, counter: lower(c["counter"]), gate, scope };
  }
  return { kind, chainId, gate, scope };
}
const isRefusal = (x: object): x is PollRefusal => (x as { ok?: unknown }).ok === false;

/** A choice's label, or why not (field `${at}.label`). */
function checkLabel(c: Record<string, unknown>, i: number, at: string): string | PollRefusal {
  const label = c["label"];
  if (typeof label !== "string" || label === "")
    return no(`${at}.label`, `choice ${i}: label must be text, not empty`);
  if (loneSurrogate(label))
    return no(`${at}.label`, `choice ${i}: label holds a lone surrogate (not UTF-8 text)`);
  return label;
}

/** The efs-poll/1 check. */
function checkPoll1(v: unknown): PollFileCheck {
  if (!isObject(v)) return no("", "not a JSON object");
  const extra = unknownKey(v, ["format", "question", "choices", "count"]);
  if (extra !== undefined) return no(extra, `unknown field ${JSON.stringify(extra)}`);
  if (v["format"] !== POLL_FORMAT)
    return no("format", `format is not ${POLL_FORMAT} or ${POLL_FORMAT_2}`);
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
    const label = checkLabel(c, i, at);
    if (typeof label !== "string") return label;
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
  const count = checkCount(v["count"]);
  if (isRefusal(count)) return count;
  return { ok: true, poll: { format: POLL_FORMAT, question: q, choices, count } };
}

/** A home word: an address left-padded to 32 bytes, never zero. */
const homeWord = (w: Hex): boolean => /^0x0{24}[0-9a-f]{40}$/.test(w) && !/^0x0{64}$/.test(w);
const ZERO_ADDRESS = /^0x0{40}$/;

/**
 * A /2 choice's value, or why not and where (`at` is "choices[i].value"). Refused here is anything the chain could
 * not hold at the position, so valueWords never throws on a checked value: a text the chain's text grammar refuses
 * (checkText), a zero id or a zero address (nothing has either: the kernel binds only to a target that exists).
 */
function checkValue(v: unknown, i: number, at: string): PollValue | PollRefusal {
  if (!isObject(v))
    return no(
      at,
      `choice ${i}: value must be an object (a text, revision, file, record or address)`,
    );
  const kind = v["kind"];
  if (
    kind !== "text" &&
    kind !== "revision" &&
    kind !== "file" &&
    kind !== "record" &&
    kind !== "address"
  )
    return no(
      `${at}.kind`,
      `choice ${i}: value.kind must be text, revision, file, record or address`,
    );
  const field = kind === "text" ? "text" : kind === "address" ? "address" : "id";
  const extra = unknownKey(v, ["kind", field]);
  if (extra !== undefined)
    return no(
      `${at}.${extra}`,
      `choice ${i}: unknown field ${JSON.stringify(extra)} for a ${kind} value`,
    );
  const x = v[field];
  if (kind === "text") {
    if (typeof x !== "string") return no(`${at}.text`, `choice ${i}: value.text must be text`);
    if (loneSurrogate(x))
      return no(`${at}.text`, `choice ${i}: value.text holds a lone surrogate (not UTF-8 text)`);
    const c = checkText(x);
    if (!c.ok)
      return no(
        `${at}.text`,
        `choice ${i}: not a text the chain admits (code ${c.code}: ${c.rule})`,
      );
    return { kind, text: x };
  }
  if (kind === "address") {
    if (!isAddress(x) || ZERO_ADDRESS.test(x))
      return no(`${at}.address`, `choice ${i}: value.address must be a nonzero 20-byte address`);
    return { kind, address: lower(x) };
  }
  if (!isWord(x) || /^0x0{64}$/.test(x))
    return no(`${at}.id`, `choice ${i}: value.id must be a nonzero 32-byte ${kind} id`);
  return { kind, id: lower(x) };
}

/** A /2 poll's effect, or why not and where. */
function checkEffect(e: unknown): PollEffect | PollRefusal {
  if (!isObject(e))
    return no(
      "effect",
      "effect must be an object { realm, subject, key, valueKind, scope, rule, round }",
    );
  const extra = unknownKey(e, ["realm", "subject", "key", "valueKind", "scope", "rule", "round"]);
  if (extra !== undefined)
    return no(`effect.${extra}`, `effect: unknown field ${JSON.stringify(extra)}`);
  if (!isWord(e["realm"])) return no("effect.realm", "effect.realm must be a 32-byte realm id");
  const s = e["subject"];
  if (!isObject(s)) return no("effect.subject", "effect.subject must be an object { kind, id }");
  const sx = unknownKey(s, ["kind", "id"]);
  if (sx !== undefined)
    return no(`effect.subject.${sx}`, `effect.subject: unknown field ${JSON.stringify(sx)}`);
  const kind = s["kind"];
  if (
    kind !== "file" &&
    kind !== "folder" &&
    kind !== "topic" &&
    kind !== "address" &&
    kind !== "revision" &&
    kind !== "record"
  )
    return no(
      "effect.subject.kind",
      "effect.subject.kind must be file, folder, topic, address, revision or record",
    );
  if (!isWord(s["id"])) return no("effect.subject.id", "effect.subject.id must be a 32-byte word");
  const id = lower(s["id"]);
  if (kind === "address" && !homeWord(id))
    return no(
      "effect.subject.id",
      "an address subject's id is its home: a nonzero address left-padded to 32 bytes",
    );
  if (!isWord(e["key"]))
    return no("effect.key", "effect.key must be a 32-byte property key (role id)");
  const valueKind = e["valueKind"];
  if (valueKind !== "record" && valueKind !== "subject" && valueKind !== "address")
    return no("effect.valueKind", "effect.valueKind must be record, subject or address");
  const scope = e["scope"];
  if (scope !== "here" && scope !== "here-and-below")
    return no("effect.scope", "effect.scope must be here or here-and-below");
  const r = e["rule"];
  if (!isObject(r)) return no("effect.rule", "effect.rule must be an object { name, version }");
  const rx = unknownKey(r, ["name", "version"]);
  if (rx !== undefined)
    return no(`effect.rule.${rx}`, `effect.rule: unknown field ${JSON.stringify(rx)}`);
  if (r["name"] !== "most-votes")
    return no("effect.rule.name", "effect.rule.name must be most-votes");
  if (r["version"] !== 1) return no("effect.rule.version", "effect.rule.version must be 1");
  if (!isWord(e["round"]))
    return no("effect.round", "effect.round must be 32 bytes (newPollRound)");
  return {
    realm: lower(e["realm"]),
    subject: { kind, id },
    key: lower(e["key"]),
    valueKind,
    scope,
    rule: { name: "most-votes", version: 1 },
    round: lower(e["round"]),
  };
}

/** The ledger kind a value is stored as: a text, revision or record is a record; a file a subject. */
const kindOfValue = (v: PollValue): PollValueKind =>
  v.kind === "file" ? "subject" : v.kind === "address" ? "address" : "record";

/**
 * The efs-poll/2 check: /1's rules for the question, labels and count, a value on every choice of the effect's
 * `valueKind`, the effect, and the commit. A file (`fromFile`) must hold its commit; a value may leave it out (the
 * encoder writes it), and one it holds must be the fields' own.
 */
function checkPoll2(
  v: Record<string, unknown>,
  fromFile: boolean,
  types?: PollTypes,
): PollFileCheck {
  const extra = unknownKey(v, ["format", "commit", "question", "choices", "count", "effect"]);
  if (extra !== undefined) return no(extra, `unknown field ${JSON.stringify(extra)}`);
  const q = v["question"];
  if (typeof q !== "string" || q === "") return no("question", "question must be text, not empty");
  if (loneSurrogate(q)) return no("question", "question holds a lone surrogate (not UTF-8 text)");
  const cs = v["choices"];
  if (!Array.isArray(cs) || cs.length < 2 || cs.length > MAX_CHOICES)
    return no("choices", `choices must be a list of 2 to ${MAX_CHOICES}`);
  const choices: PollChoice2[] = [];
  for (const [i, c] of cs.entries()) {
    const at = `choices[${i}]`;
    if (!isObject(c)) return no(at, `choice ${i} must be an object`);
    const other = unknownKey(c, ["label", "value"]);
    if (other !== undefined)
      return no(`${at}.${other}`, `choice ${i}: unknown field ${JSON.stringify(other)}`);
    const label = checkLabel(c, i, at);
    if (typeof label !== "string") return label;
    const value = checkValue(c["value"], i, `${at}.value`);
    if (isRefusal(value)) return value;
    choices.push({ label, value });
  }
  const count = checkCount(v["count"]);
  if (isRefusal(count)) return count;
  const effect = checkEffect(v["effect"]);
  if (isRefusal(effect)) return effect;
  for (const [i, c] of choices.entries())
    if (kindOfValue(c.value) !== effect.valueKind)
      return no(
        `choices[${i}].value.kind`,
        `choice ${i}: a ${c.value.kind} value is stored as a ${kindOfValue(c.value)}, not the poll's ${effect.valueKind}`,
      );
  const poll: PollFile2 = { format: POLL_FORMAT_2, question: q, choices, count, effect };
  if (
    choices.some((c) => c.value.kind === "text") &&
    (!isWord(types?.text) || /^0x0{64}$/.test(types.text))
  )
    return no("types.text", "a text choice needs the Files deployment's nonzero text/1 Type id");
  const commit = v["commit"];
  if (commit === undefined && !fromFile) return { ok: true, poll };
  if (typeof commit !== "string" || !/^[0-9a-f]{64}$/.test(commit))
    return no("commit", "commit must be the 64 lower-case hex digits of the poll's commitment");
  if (`0x${commit}` !== commitOf(poll, types))
    return no(
      "commit",
      "commit is not the commitment of the file's own fields (pollCommit(pollWords(poll)))",
    );
  return { ok: true, poll };
}

/**
 * A checked poll's bytes: compact JSON, fields in the format's order, no `target` key on a /1 text-only choice; a /2
 * value's `kind` first, then its `text`, `id` or `address`.
 */
function bytesOf(p: PollFile | PollFile2, types?: PollTypes): Uint8Array {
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
  if (p.format === POLL_FORMAT_2) {
    // The one canonical encoding: this key order, no whitespace, JSON.stringify's escaping, ids lower-case, integers
    // as JSON numbers. The commit comes first, so its digits sit at POLL2_COMMIT_OFFSET.
    const e = p.effect;
    return utf8Encode(
      JSON.stringify({
        format: p.format,
        commit: commitOf(p, types).slice(2),
        question: p.question,
        choices: p.choices.map((c) => ({ label: c.label, value: valueJson(c.value) })),
        count,
        effect: {
          realm: e.realm,
          subject: { kind: e.subject.kind, id: e.subject.id },
          key: e.key,
          valueKind: e.valueKind,
          scope: e.scope,
          rule: { name: e.rule.name, version: e.rule.version },
          round: e.round,
        },
      }),
    );
  }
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

/** A checked value's JSON, its fields in the format's order. */
const valueJson = (v: PollValue): Record<string, unknown> =>
  v.kind === "text"
    ? { kind: v.kind, text: v.text }
    : v.kind === "address"
      ? { kind: v.kind, address: v.address }
      : { kind: v.kind, id: v.id };

/** The check and the bytes encodePoll would write: refused as too large where parsePoll would refuse them. */
function checked(
  v: unknown,
  types?: PollTypes,
): { ok: true; poll: PollFile | PollFile2; bytes: Uint8Array } | PollRefusal {
  const r = checkPoll(v, types);
  if (!r.ok) return r;
  const bytes = bytesOf(r.poll, types);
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
export function checkPollFile(value: unknown, types?: PollTypes): PollFileCheck {
  const r = checked(value, types);
  return r.ok ? { ok: true, poll: r.poll } : r;
}

/** @internal Detach all ballot fields for voting, including each typed value. Only /2 is
 * canonical: verify those exact bytes against both the opened file and the counter subject.
 * A /1 subject is always the hash of the original bytes, never of a new JSON spelling. */
export function voteBallot(
  value: PollFile | PollFile2,
  subject: Hex,
  fileHash: Hex,
  types?: PollTypes,
): PollFile | PollFile2 {
  const checked = checkPoll(value, types);
  if (!checked.ok) throw misuse(`invalid opened poll: ${checked.why}`);
  if (checked.poll.format === POLL_FORMAT_2) {
    const bytes = bytesOf(checked.poll, types);
    if (bytes.length > MAX_POLL_BYTES || keccak256(bytes) !== subject || sha256(bytes) !== fileHash)
      throw misuse("the poll does not match the opened revision; open it again");
  }
  return checked.poll;
}

/** A poll file's bytes, read: the poll and its subject, or why (and where) it is not a poll. Never throws. */
export function parsePoll(bytes: Uint8Array, types?: PollTypes): ParsedPoll {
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
  const r = checkPoll(v, types, true);
  if (!r.ok) return r;
  // A /2 file is byte-exact: the encoder's own bytes, or refused before any tally is read (a contract finds c at a
  // fixed offset, so no other spelling of the same fields may be a poll).
  if (r.poll.format === POLL_FORMAT_2 && !sameBytes(bytesOf(r.poll, types), bytes))
    return whole(
      `not the canonical ${POLL_FORMAT_2} encoding (encodePoll's exact bytes: its key order, no whitespace, lower-case ids)`,
    );
  return { ok: true, poll: r.poll, subject: keccak256(bytes) };
}

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean =>
  a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * The bytes of a poll file to publish (compact JSON, fields in the format's order; a text-only choice has no `target`
 * key). MISUSE if it isn't a poll, with the failing `field` in its details (see PollRefusal).
 */
export function encodePoll(poll: PollFile | PollFile2, types?: PollTypes): Uint8Array {
  const r = checked(poll, types);
  if (!r.ok) {
    const f =
      (poll as { format?: unknown } | null)?.format === POLL_FORMAT_2 ? POLL_FORMAT_2 : POLL_FORMAT;
    throw misuse(`not an ${f} poll: ${r.why}`, { field: r.field });
  }
  return r.bytes;
}

// ---- efs-poll/2: the commitment (every constant here, in one place)

/**
 * Every /2 file's bytes begin with this ASCII (33 bytes), then the 64 lower-case hex digits of c, then `",`. Made by
 * the encoder's own JSON.stringify, so it can't drift from the files it writes.
 */
export const POLL2_PREFIX: string = JSON.stringify({ format: POLL_FORMAT_2, commit: "" }).slice(
  0,
  -2,
);
/** The byte offset of c's 64 hex digits in a /2 file: bytes 33 to 96 (the prefix is ASCII). */
export const POLL2_COMMIT_OFFSET: number = POLL2_PREFIX.length;
/**
 * The length of a /2 file's fixed head: the prefix, c's 64 hex digits, then `",` (bytes 97 and 98), 99 bytes. A
 * contract builds these bytes from the words it is given (pollWords) and compares them with the file's first 99.
 */
export const POLL2_HEAD_LENGTH: number = POLL2_COMMIT_OFFSET + 64 + 2;
/** keccak256("efs/poll/2"): c's domain word. */
const POLL2_DOMAIN: Hex = keccak256(toBytes("efs/poll/2"));
/**
 * The rule { name: "most-votes", version: 1 }, keccak256("efs/rule/most-votes/1") (PM ruling 2026-12-12, final): the
 * choice with the most votes; among equals the earliest listed, which includes nobody having voted (the first
 * choice). A counted vote stays counted if the voter later loses eligibility. Whether a contract applying a result
 * writes at zero votes is that contract's policy, not part of the rule.
 */
const RULE_MOST_VOTES_1: Hex = keccak256(toBytes("efs/rule/most-votes/1"));
/**
 * Fixture declaration for the shared /2 vectors only. Never a fallback for an application's Files deployment.
 */
export const POLL_TEXT_TYPE: Hex =
  "0x87c98c0267eb6f0831e70015c7989f8ced400caa4eb7bc510fff231907a6fc78";
/** Required for a /2 text choice: the Files deployment's text/1 declaration, never the count chain's. */
type PollTypes = Pick<TopicTypes, "text">;
/** @internal A deployment missing text/1 can still read /1 and /2 ballots with no text choice. */
export function pollTypesOf(d: Pick<DeploymentInfo, "typeIds">): PollTypes | undefined {
  const text = d.typeIds["text/1"];
  return text ? { text } : undefined;
}
/** The ledger's target kinds (FILES.targetKind: 1 RECORD, 2 SUBJECT, 3 ADDRESS), as c commits them. */
const VALUE_KIND: Readonly<Record<PollValueKind, number>> = {
  record: FILES.targetKind.RECORD,
  subject: FILES.targetKind.SUBJECT,
  address: FILES.targetKind.ADDRESS,
};
/** The scope as c commits it: 0 here only, 1 here and below. */
const SCOPE: Readonly<Record<PollEffect["scope"], number>> = { here: 0, "here-and-below": 1 };
const ZERO_ADDRESS_WORD: Address = `0x${"0".repeat(40)}`;

/**
 * The words a /2 poll commits to (c), in pollCommit's order: what a contract applying the poll's result is given and
 * checks against c. `values` holds one target word per choice, in order: values.length = the number of choices, 1 to
 * MAX_CHOICES for pollCommit (a file has at least 2 choices, as /1).
 *
 * Rules beside the words (agreed with the contracts dev 2026-12-12):
 * - A contract reads a tally only when countChainId is its own chain and the counter is not zero, and otherwise
 *   refuses: an unreadable count is not an empty one, so it never falls to the first choice. (The SDK's read answers
 *   UNKNOWN there.)
 * - The counter's address is the publisher's word, from their file: a consumer that cares pins the counter's code
 *   hash.
 * - The poll id's `author` is the FIRST publisher of the poll's revision record (the ledger's revisionPublisher, as
 *   /1), never a HEAD author: the same bytes first published by X and later adopted by Y are one poll, X's.
 * - The contract path, with no file HEAD anywhere: R = the value of the selecting author's position (in Lens order);
 *   the author = R's first publisher, from the ledger; the bytes checked against R; then the head (POLL2_HEAD_LENGTH
 *   bytes, rebuilt from the words); then c; then the poll id; then the tally.
 * - valueKind is committed in c. A contract reading the poll checks every value against the chain with no bind (a
 *   record has a Type in recordHeader, a subject has subjectCreatedAt ≠ 0, an address has its top 96 bits zero); the
 *   kernel decides the kind on its own at a bind, and the two agree whenever that check passed.
 */
export interface PollWords {
  realm: Hex;
  /** The PROPERTY purpose word (PURPOSES.property), as Keys.position takes it. */
  purpose: Hex;
  subject: Hex;
  key: Hex;
  /** The ledger kind of every value: 1 record, 2 subject, 3 address. */
  valueKind: number;
  /** 0 here only, 1 here and below. */
  scope: number;
  ruleId: Hex;
  round: Hex;
  values: readonly Hex[];
  countChainId: bigint;
  /** The counter (zero for a tags count). */
  counter: Address;
  gate: Address;
  countScope: Hex;
}

/** The words of a checked /2 poll. */
function wordsOf(p: PollFile2, types?: PollTypes): PollWords {
  const e = p.effect;
  return {
    realm: e.realm,
    purpose: PURPOSES.property,
    subject: e.subject.id,
    key: e.key,
    valueKind: VALUE_KIND[e.valueKind],
    scope: SCOPE[e.scope],
    ruleId: RULE_MOST_VOTES_1,
    round: e.round,
    values: p.choices.map((c) => valueWords(c.value, types)),
    countChainId: BigInt(p.count.chainId),
    counter: p.count.kind === "counter" ? p.count.counter : ZERO_ADDRESS_WORD,
    gate: p.count.gate,
    countScope: p.count.scope,
  };
}
/** c of a checked /2 poll. */
const commitOf = (p: PollFile2, types?: PollTypes): Hex => pollCommit(wordsOf(p, types));

/** A /2 poll's words (see PollWords). MISUSE, with the failing field, for anything but a /2 poll. */
export function pollWords(poll: PollFile2, types?: PollTypes): PollWords {
  const r = checkPoll(poll, types);
  if (!r.ok) throw misuse(`pollWords: not an ${POLL_FORMAT_2} poll: ${r.why}`, { field: r.field });
  if (r.poll.format !== POLL_FORMAT_2)
    throw misuse(`pollWords: not an ${POLL_FORMAT_2} poll`, { field: "format" });
  return wordsOf(r.poll, types);
}

const W = { type: "bytes32" } as const;
/**
 * c, the commitment a /2 file carries in its head, hashed EIP-712 style (every word of the outer hash fixed, 14 words,
 * 448 bytes): keccak256(abi.encode(keccak256("efs/poll/2"), realm, purpose, subject, key, uint8 valueKind,
 * uint8 scope, ruleId, round, valuesHash, uint256 countChainId, address counter, address gate, countScope)), where
 * valuesHash = keccak256(abi.encodePacked(bytes32[] values)), the words concatenated. MISUSE for words of the wrong
 * size, or 0 or more than MAX_CHOICES values.
 */
export function pollCommit(w: PollWords): Hex {
  const words = [w?.realm, w?.purpose, w?.subject, w?.key, w?.ruleId, w?.round, w?.countScope];
  if (!words.every(isWord) || !Array.isArray(w.values) || !w.values.every(isWord))
    throw misuse(
      "pollCommit: realm, purpose, subject, key, ruleId, round, countScope and values are 32-byte words",
    );
  if (w.values.length < 1 || w.values.length > MAX_CHOICES)
    throw misuse(`pollCommit: 1 to ${MAX_CHOICES} values`);
  if (!isAddress(w.counter) || !isAddress(w.gate))
    throw misuse("pollCommit: counter and gate are addresses");
  const byte = (n: unknown) => Number.isInteger(n) && (n as number) >= 0 && (n as number) < 256;
  if (!byte(w.valueKind) || !byte(w.scope))
    throw misuse("pollCommit: valueKind and scope are uint8");
  if (typeof w.countChainId !== "bigint" || w.countChainId < 0n || w.countChainId >= 1n << 256n)
    throw misuse("pollCommit: countChainId is a uint256 bigint");
  const valuesHash = keccak256(concat(w.values));
  return keccak256(
    encodeAbiParameters(
      [
        W,
        W,
        W,
        W,
        W,
        { type: "uint8" },
        { type: "uint8" },
        W,
        W,
        W,
        { type: "uint256" },
        { type: "address" },
        { type: "address" },
        W,
      ],
      [
        POLL2_DOMAIN,
        w.realm,
        w.purpose,
        w.subject,
        w.key,
        w.valueKind,
        w.scope,
        w.ruleId,
        w.round,
        valuesHash,
        w.countChainId,
        w.counter,
        w.gate,
        w.countScope,
      ],
    ),
  );
}

/**
 * A value's target word, as the PROPERTY position holds it once the value is bound: a text's text/1 record id under
 * `types.text`, a revision's, file's or record's id, an address left-padded to 32 bytes. (The kernel decides the
 * target's kind at the bind: a record, else a created subject, else an address-shaped word.) A text's record must be
 * on the ledger when a result is applied: a contract can't publish it from its hash. MISUSE for a value the chain
 * can't hold (a text it refuses, a zero id or address).
 */
export function valueWords(v: PollValue, types?: PollTypes): Hex {
  const c = checkValue(v, 0, "value");
  if (isRefusal(c)) throw misuse(`valueWords: ${c.why}`, { field: c.field });
  if (c.kind === "text") {
    if (!types || !isWord(types.text) || /^0x0{64}$/.test(types.text))
      throw misuse("valueWords: types.text is the text/1 Type id");
    return textRecordId(types, c.text);
  }
  if (c.kind === "address") return lower(pad(c.address, { size: 32 }));
  return c.id;
}

/**
 * A fresh round for a new /2 poll: 32 random bytes (Web Crypto). Make it once when the poll is made and keep it: a
 * retry reuses it, never makes another.
 */
export function newPollRound(): Hex {
  const c = (globalThis as { crypto?: { getRandomValues(a: Uint8Array): Uint8Array } }).crypto;
  if (!c) throw new EfsFault("INVARIANT", "no Web Crypto: pass a round of your own");
  const b = new Uint8Array(32);
  c.getRandomValues(b);
  return bytesToHex(b);
}

/**
 * Does the poll decide this read's setting? For a read applying a poll's result: a pointer naming a poll whose effect
 * is another position is refused. `want` is the position the read found the pointer at (realm, subject, key), and
 * `below` is true when the read is for a place below that subject (the setting inherited from it): a "here" poll
 * decides only at its own subject. `true`, or a refusal naming the first field that differs ("effect.realm",
 * "effect.subject.id", "effect.key", "effect.scope"), or "format" for a /1 poll (it decides nothing). Words compare
 * case-insensitively. MISUSE when a word of `want` is not 32 bytes.
 */
export function effectMatches(
  poll: PollFile | PollFile2,
  want: { realm: Hex; subject: Hex; key: Hex; below?: boolean },
): true | PollRefusal {
  if (!isWord(want?.realm) || !isWord(want.subject) || !isWord(want.key))
    throw misuse("effectMatches: realm, subject and key are 32-byte words");
  if (want.below !== undefined && typeof want.below !== "boolean")
    throw misuse("effectMatches: below is a boolean");
  if (poll?.format !== POLL_FORMAT_2)
    return no("format", `not an ${POLL_FORMAT_2} poll: it decides no setting`);
  const e = poll.effect;
  if (lower(e.realm) !== lower(want.realm))
    return no("effect.realm", "the poll decides a setting in another realm");
  if (lower(e.subject.id) !== lower(want.subject))
    return no("effect.subject.id", "the poll decides a setting on another subject");
  if (lower(e.key) !== lower(want.key)) return no("effect.key", "the poll decides another key");
  if (want.below === true && e.scope === "here")
    return no("effect.scope", "the poll decides only at its own subject, not below it");
  return true;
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
