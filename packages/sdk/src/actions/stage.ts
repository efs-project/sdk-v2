// SPDX-License-Identifier: MIT
// What one part of a save does, for its progress line: "showing the folders" before "saving the file"
// (contracts docs/design/folder-marks.md §7.2 step 6). Read from the part's own effects, which the journal keeps and a
// re-split carries over, so it holds for a part planned here, resumed from the journal, or cut again at send time.
import type { EffectView } from "./types.js";

/**
 * folders: only the walk's folder marks (and the path's registration they need), or a folder-mark write
 * (planNewFolder, planFolderMark). register: only a shared path's registration (a tag or setting save's first part).
 * content: a file's content records, before its finish. finish: the part that places the data (an entry, a tag, a
 * setting), with whatever else it carries.
 */
export type PartStage = "folders" | "register" | "content" | "finish";

/** The stage of a part from its effects; null when no effect says (a part an app planned by hand). */
export function partStage(part: { readonly effects: readonly EffectView[] }): PartStage | null {
  const es = part.effects;
  const has = (st: string) => es.some((e) => e.args["stage"] === st);
  if (has("finish")) return "finish";
  if (has("content")) return "content";
  if (es.length > 0 && es.every((e) => e.code.startsWith("folders."))) return "folders";
  if (has("register")) return "register";
  return null;
}
