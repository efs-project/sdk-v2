// SPDX-License-Identifier: MIT
// The word a new folder gets for the name somebody typed: "My Awesome Folder!!!" is the folder `my_awesome_folder`,
// and the typed name becomes its label (planNewFolder's `name`). Pure, and a suggestion only: the person may type
// another word, and it is that word, never this function, that every plan, read and link goes by.
//
// The word fold (efs/fold/1) decides what a word IS and refuses nothing it can keep; it leaves signs to the chain's
// grammar, which refuses most of them. This is the step before a person's confirmation that takes the signs out:
//   1. a word the chain admits as typed stays as it is (`cpp`, `.git`, `__init__`);
//   2. fold; drop ' and ’; every run of signs, underscores and white space is one `_`, and none at either end; a sign
//      goes together with the marks on it (the keycap of #️⃣), so no mark is left standing on the character before it;
//   3. fold and check the result as any typed word.
// A sign is a punctuation character or a symbol that the chain's word grammar refuses. The ones it admits are part of
// words: emoji and flags, and the points some scripts write inside a word (col·lecció, the Tibetan tsheg, the geresh).
// Those points, like `-` and `.`, stay between two letters ("t-shirts", "v1.5") and are a sign beside a gap or an end
// ("A - B", "Dr. Who").
import { misuse } from "../core/errors.js";
import { utf8Encode } from "../core/platform.js";
import { TOPICS } from "../generated/constants.js";
import { checkStableWord, foldWord } from "./fold.js";
import { trimFoldWhiteSpace } from "./segment.js";
import { checkWord } from "./word.js";
import { isPictograph } from "./word-context.js";

/**
 * Why a typed name gives no word, so the person has to type one.
 * NOTHING_LEFT: only signs or white space ("!!!"). TOO_LONG: the name, or the word made of it, is over 255 bytes.
 * LOOKS_LIKE_ADDRESS: the word would read as an address (`0x` and 40 hex digits). NOT_A_WORD: a character no word can
 * hold.
 */
export type NoFolderWord = "NOTHING_LEFT" | "TOO_LONG" | "LOOKS_LIKE_ADDRESS" | "NOT_A_WORD";
export type FolderWord = { ok: true; word: string } | { ok: false; why: NoFolderWord };

const SIGN = /[\p{P}\p{S}]/u;
const MARK = /^\p{M}$/u;
type Part = "letter" | "point" | "sign";
/** What a character of a folded name is here: see the header. */
function partOf(ch: string): Part {
  if (ch === "_" || !checkWord(`a${ch}a`).ok) return SIGN.test(ch) ? "sign" : "letter";
  return /\p{P}/u.test(ch) && !isPictograph(ch.codePointAt(0) as number) ? "point" : "letter";
}

/** One sign that folding would take apart into a space or a sign and a mark (´ ¨ ⫝̸): typed as a sign, it is one. */
const splits = (ch: string): boolean =>
  partOf(ch) === "sign" && /\p{M}$/u.test(ch.normalize("NFKC"));

const no = (why: NoFolderWord): FolderWord => ({ ok: false, why });
const bytes = (s: string): number => utf8Encode(s).length;

/**
 * Suggest the word for a new folder from the name somebody typed: "Mom's recipes" → `moms_recipes`, "Q: A" → `q_a`,
 * "a/b" → `a_b` (one name, never a path); or why there is none, so the person is asked for another. Show the word and
 * let it be changed: a word the person typed is used as it is.
 *
 * Synchronous: a name with a character outside ASCII needs the fold's data, as foldWord does (`await loadWordFold()`
 * first; before that it is MISUSE `FOLD_NOT_LOADED`).
 */
export function folderWord(typed: string): FolderWord {
  if (typeof typed !== "string") throw misuse("a folder's name is a string");
  const name = trimFoldWhiteSpace(typed);
  if (name === "") return no("NOTHING_LEFT");
  if (bytes(name) > TOPICS.textMax) return no("TOO_LONG");
  if (checkWord(name).ok) return { ok: true, word: name };
  const first = foldWord([...name].map((ch) => (splits(ch) ? " " : ch)).join(""));
  if (!first.ok) return no("NOT_A_WORD");
  const chars = [...first.word];
  let out = "";
  let points = ""; // points after a letter, whose right side is not read yet
  let gap = false; // a gap stands after the last letter
  let taken = false; // the last sign was taken out, and the marks on it go too
  for (const [i, ch] of chars.entries()) {
    if (taken && MARK.test(ch)) continue;
    const quote = ch === "'" || ch === "\u2019";
    let part = partOf(ch);
    // `-` or `.` with a mark is a sign; a point of a script stays with its mark
    if (part === "point" && MARK.test(chars[i + 1] ?? ""))
      part = ch === "-" || ch === "." ? "sign" : "letter";
    taken = quote || part === "sign";
    if (quote) continue;
    if (part === "sign") gap = true;
    else if (part === "point") points += ch;
    else {
      // a gap on either side makes the points part of it; before the first letter there is nothing to part
      if (out !== "") out += gap ? "_" : points;
      out += ch;
      points = "";
      gap = false;
    }
  }
  const again = foldWord(out);
  if (!again.ok) return no("NOT_A_WORD");
  const word = again.word;
  if (word === "") return no("NOTHING_LEFT");
  if (bytes(word) > TOPICS.wordMax) return no("TOO_LONG");
  const c = checkWord(word);
  if (!c.ok) return no(c.code === 6 ? "LOOKS_LIKE_ADDRESS" : "NOT_A_WORD");
  return checkStableWord(word).ok ? { ok: true, word } : no("NOT_A_WORD");
}
