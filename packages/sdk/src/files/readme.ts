// SPDX-License-Identifier: MIT
// A folder's README (v1 parity gap #14): a convention, not a ruling. The chain knows nothing of READMEs; a README is
// an ordinary file named README.md directly in the folder, found in a listing like any other row. Whose README shows
// is whose entry the Lens shows at that name, and hiding it is hiding that entry, as for any file.

import type { GuardMode } from "../actions/guard.js";
import type { Efs, LensInput } from "../client.js";
import type { PrincipalId } from "../core/hex.js";
import {
  type CreateFileInput,
  type CreateFilePlanResult,
  type FolderPlanOpts,
  planCreateFile,
} from "./entries.js";
import type { FolderRow, ParentRef } from "./folders.js";

/** The name a folder's README has (a convention, not a ruling). */
export const README_NAME = "README.md";

const asciiLower = (s: string) =>
  s.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));

/**
 * A folder's README among a listing's rows (a convention, not a ruling): the file row named exactly README.md, or
 * else the first file row, in listing order, whose name lowercases (ASCII letters only) to readme.md. Only rows that
 * are files whose target is a file count. README, readme.txt and README.markdown don't count, and names are compared
 * as written (no Unicode folding). Null: none on these rows; with one page of a listing, keep reading for more.
 *
 * Pure: it reads nothing. Pass a listing's rows (listFolder, listFolderAll), under the Lens the person sees the
 * folder through: whose README shows is whose entry that Lens shows at the name. On part of a listing, a case variant
 * (readme.md) found here can lose to an exact README.md on a page not read yet; to ask for README.md alone in one
 * read, use lookupEntry with that name.
 */
export function findReadme(rows: readonly FolderRow[]): FolderRow | null {
  let folded: FolderRow | null = null;
  for (const row of rows) {
    if (row.kind !== "file" || row.target?.kind !== "file") continue;
    if (row.name === README_NAME) return row;
    if (folded === null && asciiLower(row.name) === "readme.md") folded = row;
  }
  return folded;
}

/** planReadme's input: the folder, the README's bytes, and the Lens the person sees the folder through. */
export interface ReadmeInput {
  /** The folder, or a home, the README goes directly in. */
  folder: ParentRef;
  content: CreateFileInput["content"];
  /** As in planCreateFile: the Lens for the review's LensView (default: the client's default Lens). */
  lens?: LensInput;
}

/**
 * Plan a folder's README (a convention, not a ruling): planCreateFile named README.md, directly in `folder`, with no
 * media type. Your own README.md there already refuses (NAME_TAKEN_MINE): open it and save a new version
 * (planEditFile) instead. Another author's README.md does not refuse: yours is a separate entry, and the review says
 * which one the Lens shows.
 */
export function planReadme(
  efs: Efs,
  writer: { readonly principal: PrincipalId; readonly guard?: GuardMode },
  input: ReadmeInput,
  o: FolderPlanOpts = {},
): Promise<CreateFilePlanResult> {
  return planCreateFile(
    efs,
    writer,
    {
      folder: input.folder,
      name: README_NAME,
      content: input.content,
      ...(input.lens !== undefined ? { lens: input.lens } : {}),
    },
    o,
  );
}
