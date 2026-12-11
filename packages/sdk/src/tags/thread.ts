// SPDX-License-Identifier: MIT
// A file's comment thread: the shared place [talk, <the file's subject id in lowercase hex>], pure and with no reads.
// The subject is the id a file is created with (subjectId(creator, salt)) and keeps through a rename, a move, a second
// link and a new revision: those rebind names and HEAD, never the subject. So comments filed there follow the file
// wherever it lives; fileOfThread is the way back, from the place to the file. See docs/design/tags-0.1.md §5.12.
import { misuse } from "../core/errors.js";
import type { Hex, SubjectId } from "../core/hex.js";
import type { TopicPlace } from "./read.js";

/** The root word of every file thread: `talk`. Registered once on a chain, by its first commenter ever. */
export const FILE_THREAD_WORD = "talk";

/**
 * A file's comment thread: the topic `[talk, "0x" + the 64 lowercase hex digits of the file's subject id]`, a place
 * planTextTag posts to and textsAt reads, like any other. The same for a file in a home, a created folder or a shared
 * place, and the same after a rename, a move, a hardlink or a new revision (all keep the subject). The id is
 * lowercased: the chain refuses uppercase ASCII in a word, so this is its only spelling. Pure: MISUSE for anything
 * that isn't 32 bytes of hex (pass a FileRef's `subject`). Contract twin: EfsTopics.pathId(t, [bytes("talk"), the
 * subject's lowercase hex as 66 ASCII bytes]).
 */
export function fileThread(file: SubjectId): readonly [typeof FILE_THREAD_WORD, Hex] {
  if (typeof file !== "string" || !/^0[xX][0-9a-fA-F]{64}$/.test(file))
    throw misuse(
      "fileThread: a file's subject id is 32 bytes of hex (for a FileRef, pass its `subject`)",
    );
  return Object.freeze([FILE_THREAD_WORD, `0x${file.slice(2).toLowerCase()}` as Hex] as const);
}

/**
 * The way back from a thread to its file: the subject id for exactly `[talk, "0x" + 64 lowercase hex digits]` (what
 * fileThread gives), else undefined: another root word, uppercase hex, another length (a 40-digit id included), more
 * or fewer words, a topic by id or a home. Pure: no fold and no read, so `fileOfThread(fileThread(x))` is x in
 * lowercase. It says the place is shaped like a file's thread, not that any file has that subject.
 */
export function fileOfThread(place: TopicPlace): SubjectId | undefined {
  if (!Array.isArray(place) || place.length !== 2) return undefined;
  const [root, id] = place as readonly unknown[];
  if (root !== FILE_THREAD_WORD || typeof id !== "string" || !/^0x[0-9a-f]{64}$/.test(id))
    return undefined;
  return id as SubjectId;
}
