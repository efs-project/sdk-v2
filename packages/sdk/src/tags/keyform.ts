// SPDX-License-Identifier: MIT
// The property key's written form (PM 2026-12-10): the one function every property planner and reader takes a key
// through, so which grammar keys follow is this file's mode and nothing else. Vectors: test/vectors/property-keys.json.
//   - "free-text" (shipped): the key as given, 1–255 bytes of the text grammar (text/1), in Unicode NFC; no case fold
//     (`Color` and `color` are two keys). A key that starts with `label:` has A–Z after the prefix lowercased, as
//     EfsTopics.labelKey folds a language, so `label:EN` is the key planLabel writes (`label:en`).
//   - "folded-segments" (built for the ruling, not shipped): the key split on ':', each segment folded like a word
//     (foldWord, names/fold.ts) and judged by the word grammar (checkWord), joined by ':'; then the text grammar and
//     NFC on the whole. `label:en` already has this shape; `Opening Hours` is `opening_hours`.
// In both modes the four settings keys (efs/view, efs/lenslist, efs/community, efs/osmaintainer) are taken verbatim:
// they are fixed names the readers of settings already hash, and a '/' is no word character, so the folded mode would
// otherwise refuse them (renaming them is the ruling's call, not this file's). The chain never sees the text, only
// propertyKey(form): a contract hashes the bytes it is given, so a contract writer must apply the same form.
import { misuse } from "../core/errors.js";
import type { Hex } from "../core/hex.js";
import { foldWord } from "../names/fold.js";
import { checkWord } from "../names/word.js";
import { PROPERTY_KEY_MODE, type PropertyKeyMode } from "./keymode.js";
import { checkText, propertyKey } from "./topics.js";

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

export { PROPERTY_KEY_MODE, type PropertyKeyMode } from "./keymode.js";

/** Why a key has no written form: not a string, a refused text or word (with the chain's own code), not NFC. */
export type PropertyKeyRefusal = "NOT_A_STRING" | "NOT_TEXT" | "NOT_A_WORD" | "NOT_NFC";
export type PropertyKeyForm =
  /** `key`: the text written; `id`: propertyKey(key); `reserved`: one of the settings keys, taken verbatim. */
  | { ok: true; key: string; id: Hex; reserved: boolean }
  /** `chainCode`: the text or word grammar's code; `segment`: the refused word, counted from 0 (folded mode). */
  | { ok: false; code: PropertyKeyRefusal; rule: string; chainCode?: number; segment?: number };

const LABEL = "label:";
const lowerAZ = (s: string): string => s.replace(/[A-Z]/g, (c) => c.toLowerCase());

/** A key's written form and id in `mode` (default: the shipped mode), or why it has none. */
export function propertyKeyForm(
  key: string,
  mode: PropertyKeyMode = PROPERTY_KEY_MODE,
): PropertyKeyForm {
  if (typeof key !== "string")
    return { ok: false, code: "NOT_A_STRING", rule: "a key is a string" };
  if (key === VIEW_KEY || key === LENS_LIST_KEY || key === COMMUNITY_KEY || key === MAINTAINER_KEY)
    return { ok: true, key, id: propertyKey(key), reserved: true };
  let form: string;
  if (mode === "folded-segments") {
    const words: string[] = [];
    for (const [segment, typed] of key.split(":").entries()) {
      const f = foldWord(typed);
      if (!f.ok) return { ok: false, code: "NOT_A_WORD", rule: f.rule, segment };
      const c = checkWord(f.word);
      if (!c.ok) return { ok: false, code: "NOT_A_WORD", rule: c.rule, chainCode: c.code, segment };
      words.push(f.word);
    }
    form = words.join(":");
  } else form = key.startsWith(LABEL) ? LABEL + lowerAZ(key.slice(LABEL.length)) : key;
  const t = checkText(form);
  if (!t.ok) return { ok: false, code: "NOT_TEXT", rule: t.rule, chainCode: t.code };
  if (form.normalize("NFC") !== form)
    return { ok: false, code: "NOT_NFC", rule: "not in Unicode NFC" };
  return { ok: true, key: form, id: propertyKey(form), reserved: false };
}

/**
 * @internal A key's written form, or MISUSE saying why it has none (`what` names the key in the message): what every
 * planner and reader calls, so the mode is propertyKeyForm's alone.
 */
export function writtenKey(
  key: string,
  what = "a property key",
): { key: string; id: Hex; reserved: boolean } {
  const f = propertyKeyForm(key);
  if (f.ok) return { key: f.key, id: f.id, reserved: f.reserved };
  const code = { code: f.code, ...(f.chainCode !== undefined ? { chainCode: f.chainCode } : {}) };
  switch (f.code) {
    case "NOT_A_STRING":
      throw misuse(`${what} is a string`, code);
    case "NOT_NFC":
      throw misuse(`${what} is not in Unicode NFC: pass key.normalize("NFC")`, code);
    case "NOT_A_WORD":
      throw misuse(
        `${what}: segment ${f.segment} is not a word the chain admits (code ${f.chainCode}: ${f.rule})`,
        { ...code, segment: f.segment },
      );
    default:
      throw misuse(`${what} is not a text the chain admits (code ${f.chainCode}: ${f.rule})`, code);
  }
}
