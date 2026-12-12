// SPDX-License-Identifier: MIT
// The property key (PM ruling 2026-12-10, handoff §8.1; Codex's reasoning in the governance reply §1): three lanes,
// three operations, all present from the first release. Vectors: test/vectors/property-keys.json.
//   - a NAMED key (a string): the authoring profile below, then hashed. The canonical result is in the plan's review,
//     so it is shown before signing. Converging spellings (`Color`, `color`) are one key on purpose; no other spelling
//     is ever probed.
//   - EXACT KEY BYTES ({ bytes }): hashed exactly as given: no fold, no repair, binary allowed, no cap beyond what a
//     transaction carries. The door for other bytes today, on purpose, and for a binding written under any spelling.
//   - an EXACT ROLE ID ({ roleId }): the 32 bytes as given, never hashed again.
// The exact lanes serve reads and the upkeep of a binding written under any spelling (mask, release, replace,
// compare-and-set reach the original position), so every planner and reader takes all three.
//
// The named-key profile: split on ASCII ':' BEFORE folding; refuse an empty segment; fold and validate each segment by
// the word rule (foldWord, checkWord: each segment is a word, 255 bytes at most; no limit on the number of segments);
// refuse a folded segment holding ':' (a full-width colon must not become structure); join with ':'. Until the pinned
// fold tables are vendored (the word fold's own switch: FOLD_RULE becomes "efs/fold/1", names/fold.ts), the named lane
// takes ASCII only, where folding A–Z is exact, and refuses any other byte (INTERNATIONAL_PROFILE_NOT_IN_RELEASE).
// Once they are, a key with a non-ASCII byte needs the fold's data loaded (loadWordFold; the SDK's readers and planners
// load it themselves): before that it is refused FOLD_NOT_LOADED, never folded by anything else.
// Nothing here asks the runtime's Unicode (no string normalization, no Unicode property escapes): identity is never the JS engine's to decide.
//
// Kept byte for byte: the four settings keys (efs/view, efs/lenslist, efs/community, efs/osmaintainer), verbatim in
// every lane and reserved, recognised by their role id (never by a spelling or a prefix); and label:<language>, whose
// helper is labelKey (topics.ts, EfsTopics.labelKey's twin). The chain never sees a spelling, only the role id
// EfsTopics.propertyKey(bytes) = keccak256(abi.encode(keccak256("efs/property-key/1"), keccak256(bytes))).
import { encodeAbiParameters, keccak256 } from "viem";
import { misuse } from "../core/errors.js";
import { bytesToHex, type Hex, isHex, isWord, lower } from "../core/hex.js";
import { utf8Encode } from "../core/platform.js";
import { FOLD_RULE, foldWord, loadWordFold, wordFoldLoaded } from "../names/fold.js";
import { checkWord } from "../names/word.js";

// ---- the settings keys (config.ts re-exports them)

/** A place's view (efs-view/1): data, read through a Lens by loadView. Keys confirmed by the contracts dev. */
export const VIEW_KEY = "efs/view";
/** A reader's lens list, saved to the chain to fill new devices (a config key, read by loadConfig). */
export const LENS_LIST_KEY = "efs/lenslist";
/** The address that belongs to a place (a config key: lensAt splices it into the Lens after the reader). */
export const COMMUNITY_KEY = "efs/community";
/**
 * The reader's OS maintainer (James 2026-12-08: a device setting, optionally published under the reader's own
 * address, never read from the maintainer). loadConfig reads it from the device and the user only: MISUSE with any
 * other authority, so the rule never depends on the client remembering it.
 */
export const MAINTAINER_KEY = "efs/osmaintainer";

const DOM_PROPERTY_KEY = keccak256(utf8Encode("efs/property-key/1"));
/** EfsTopics.propertyKey(bytes): the role id of exact key bytes. */
const roleOf = (bytes: Hex): Hex =>
  lower(
    keccak256(
      encodeAbiParameters(
        [{ type: "bytes32" }, { type: "bytes32" }],
        [DOM_PROPERTY_KEY, keccak256(bytes)],
      ),
    ),
  );
const SETTINGS = [VIEW_KEY, LENS_LIST_KEY, COMMUNITY_KEY, MAINTAINER_KEY] as const;
const SETTING_IDS: ReadonlySet<Hex> = new Set(
  SETTINGS.map((k) => roleOf(bytesToHex(utf8Encode(k)))),
);

/** The front page of a place: a convenience key name for a property a poll may decide. Not an allowlist. */
export const FRONTPAGE_KEY = "frontpage";
/** An item's thumbnail: a convenience key name for a property a poll may decide. Not an allowlist. */
export const THUMBNAIL_KEY = "thumbnail";
/**
 * A place's look: a theme file's revision (PM 2026-12-12). The one inheritable key of a poll-decided read
 * (effectiveProperty walks a path's places for it, nearest first). Not efs/view: a View chooses data sources, and a
 * vote on colours must never change whose records are read.
 */
export const THEME_KEY = "theme";

/** A settings key's role id: its exact bytes, hashed (planSetting and loadConfig take a settings key this way). */
export function settingKeyId(key: string): Hex {
  if (typeof key !== "string" || key === "") throw misuse("a settings key is a non-empty string");
  return roleOf(bytesToHex(utf8Encode(key)));
}
/** Whether a role id is one of the four settings keys' (reserved in every lane: planSetting writes them). */
export const isSettingKeyId = (id: Hex): boolean => SETTING_IDS.has(lower(id));

// ---- the three lanes

/** Exact key bytes: hashed as given. */
export interface PropertyKeyBytes {
  bytes: Hex | Uint8Array;
}
/** An exact role id: the 32 bytes as given, never hashed again. */
export interface PropertyRoleId {
  roleId: Hex;
}
/** A property key in one of the three lanes: a named key (a string), exact key bytes, or an exact role id. */
export type PropertyKeyInput = string | PropertyKeyBytes | PropertyRoleId;
/** A key resolved to its role id, with what the lane knows of it. `reserved`: one of the four settings keys. */
export type ResolvedPropertyKey =
  /** `name`: the canonical key (shown before signing); `bytes`: its UTF-8 bytes, which are hashed. */
  | { lane: "named"; name: string; bytes: Hex; id: Hex; reserved: boolean }
  | { lane: "bytes"; bytes: Hex; id: Hex; reserved: boolean }
  | { lane: "id"; id: Hex; reserved: boolean };

/** Why a named key has no canonical form. */
export type NamedKeyRefusal =
  | "NOT_A_STRING"
  | "EMPTY_SEGMENT"
  | "NOT_A_WORD"
  | "SEPARATOR_IN_SEGMENT"
  | "INTERNATIONAL_PROFILE_NOT_IN_RELEASE"
  | "FOLD_NOT_LOADED";
export type NamedKeyForm =
  | { ok: true; name: string; bytes: Hex; id: Hex; reserved: boolean }
  /** `segment`: counted from 0; `chainCode`: the word grammar's own refusal code (TopicProfile). */
  | { ok: false; code: NamedKeyRefusal; rule: string; segment?: number; chainCode?: number };

/** The ruled word fold is in (its pinned tables vendored): the switch the named lane's ASCII-only gate follows. */
const PINNED_FOLD = (FOLD_RULE as string) === "efs/fold/1";
const asciiOnly = (s: string): boolean => {
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) >= 0x80) return false;
  return true;
};

/** @internal Unlike a topic word, every non-ASCII named key needs the fold data, even "école". */
export function propertyKeyReady(
  key: PropertyKeyInput | readonly PropertyKeyInput[] | undefined,
): Promise<void> | undefined {
  if (!PINNED_FOLD || wordFoldLoaded()) return;
  const keys = Array.isArray(key) ? key : [key];
  if (keys.some((k) => typeof k === "string" && !asciiOnly(k))) return loadWordFold();
}

/** A named key's canonical form and role id by the authoring profile (header), or why it has none. Never throws. */
export function namedKeyForm(name: string): NamedKeyForm {
  if (typeof name !== "string")
    return { ok: false, code: "NOT_A_STRING", rule: "a named key is a string" };
  if ((SETTINGS as readonly string[]).includes(name)) {
    const bytes = bytesToHex(utf8Encode(name));
    return { ok: true, name, bytes, id: roleOf(bytes), reserved: true };
  }
  if (!PINNED_FOLD && !asciiOnly(name))
    return {
      ok: false,
      code: "INTERNATIONAL_PROFILE_NOT_IN_RELEASE",
      rule: "a named key outside ASCII needs the pinned fold tables, which are not in this release: pass its exact bytes ({ bytes }) on purpose",
    };
  if (PINNED_FOLD && !asciiOnly(name) && !wordFoldLoaded())
    return {
      ok: false,
      code: "FOLD_NOT_LOADED",
      rule: "a named key outside ASCII needs the word fold's data: await loadWordFold() first",
    };
  const words: string[] = [];
  for (const [segment, typed] of name.split(":").entries()) {
    if (typed === "")
      return { ok: false, code: "EMPTY_SEGMENT", rule: "an empty segment", segment };
    const f = foldWord(typed);
    if (!f.ok) return { ok: false, code: "NOT_A_WORD", rule: f.rule, segment };
    if (f.word.includes(":"))
      return {
        ok: false,
        code: "SEPARATOR_IN_SEGMENT",
        rule: "a segment whose fold holds ':' (a separator only the typed ASCII ':' makes)",
        segment,
      };
    const c = checkWord(f.word);
    if (!c.ok) return { ok: false, code: "NOT_A_WORD", rule: c.rule, chainCode: c.code, segment };
    words.push(f.word);
  }
  const canonical = words.join(":");
  const bytes = bytesToHex(utf8Encode(canonical));
  const id = roleOf(bytes);
  return { ok: true, name: canonical, bytes, id, reserved: SETTING_IDS.has(id) };
}

/** Any key, in its lane, to its role id: MISUSE (with the refusal's code) when it has none. */
export function resolvePropertyKey(
  key: PropertyKeyInput,
  what = "a property key",
): ResolvedPropertyKey {
  if (typeof key === "string") {
    const f = namedKeyForm(key);
    if (f.ok)
      return { lane: "named", name: f.name, bytes: f.bytes, id: f.id, reserved: f.reserved };
    const where = f.segment !== undefined ? ` (segment ${f.segment})` : "";
    const code = f.chainCode !== undefined ? ` (code ${f.chainCode})` : "";
    throw misuse(
      f.code === "INTERNATIONAL_PROFILE_NOT_IN_RELEASE"
        ? `${what}: the international named-key profile is not in this release; ${f.rule}`
        : `${what}: ${f.rule}${where}${code}`,
      {
        code: f.code,
        ...(f.segment !== undefined ? { segment: f.segment } : {}),
        ...(f.chainCode !== undefined ? { chainCode: f.chainCode } : {}),
      },
    );
  }
  if (key === null || typeof key !== "object")
    throw misuse(`${what} is a named key (a string), { bytes } or { roleId }`);
  const k = key as { bytes?: unknown; roleId?: unknown };
  if ((k.bytes !== undefined) === (k.roleId !== undefined))
    throw misuse(`${what} is one of a named key, { bytes } or { roleId }`);
  if (k.roleId !== undefined) {
    if (!isWord(k.roleId)) throw misuse(`${what}: a role id is 32 bytes (0x and 64 hex digits)`);
    const id = lower(k.roleId as Hex);
    return { lane: "id", id, reserved: SETTING_IDS.has(id) };
  }
  let bytes: Hex;
  if (k.bytes instanceof Uint8Array) bytes = bytesToHex(k.bytes);
  else if (isHex(k.bytes)) bytes = lower(k.bytes);
  else throw misuse(`${what}: exact key bytes are a Uint8Array or even-length hex (0x…)`);
  const id = roleOf(bytes);
  return { lane: "bytes", bytes, id, reserved: SETTING_IDS.has(id) };
}

/** How a resolved key reads in a review or an effect: the canonical name, else its bytes or its id. */
export const keyText = (k: ResolvedPropertyKey): string =>
  k.lane === "named" ? k.name : k.lane === "bytes" ? `key bytes ${k.bytes}` : `key ${k.id}`;

// ---- the decided-by key

/** The bytes D(K) is spelled from: this prefix, then K's role id as 64 lower-case hex digits (no 0x). */
const DECIDED_BY_PREFIX = "efs:decided_by:1:";
/** The key decidedByKey returns: the exact-bytes lane, its bytes and its role id. */
export type DecidedByKey = { lane: "bytes"; bytes: Hex; id: Hex; reserved: false };
/**
 * D(K), the companion key that points K at the poll deciding it (PM working ruling 2026-12-12; Codex's voting reply
 * §1): the exact UTF-8 bytes `efs:decided_by:1:` followed by K's role id as 64 lower-case hex digits (no 0x), hashed
 * in the exact-bytes lane (never folded: the named lane would hash the same ASCII, but a key's identity is its bytes).
 * K is taken in any lane and named by its role id, never by its spelling. The only place D(K) is spelled. Any key but
 * the four settings keys, which are MISUSE (refusePollDecided).
 */
export function decidedByKey(key: PropertyKeyInput): DecidedByKey {
  const k = resolvePropertyKey(key, "decidedByKey: the key");
  refusePollDecided(k, "decidedByKey");
  const bytes = bytesToHex(utf8Encode(`${DECIDED_BY_PREFIX}${k.id.slice(2)}`));
  return { lane: "bytes", bytes, id: roleOf(bytes), reserved: false };
}

/**
 * @internal MISUSE for the four settings keys: no pointer read through a Lens decides one. efs/lenslist, efs/community
 * and efs/osmaintainer are config, read from a fixed authority list and never through a Lens (James 2026-12-08);
 * efs/view chooses data (a View names sources), so a vote must never decide whose records are read (PM 2026-12-12).
 * Every other key may be poll-decided (James: no limit without a written reason).
 */
export function refusePollDecided(k: ResolvedPropertyKey, what: string): void {
  if (k.reserved)
    throw misuse(
      `${what}: ${keyText(k)} is a settings key: config is read from a fixed authority list and a View chooses data, so no pointer read through a Lens decides it`,
    );
}
