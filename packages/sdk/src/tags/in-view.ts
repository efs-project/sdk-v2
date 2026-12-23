// SPDX-License-Identifier: MIT
// What a view shows once a label is saved: said before the save, because a name somebody writes is theirs alone, and
// another author of the view may name the place first. The order is displayName's (names.ts nameOf): the languages in
// the reader's order, within one language the Lens authors in theirs.
import type { Basis } from "../chain/pool.js";
import type { Efs, LensInput } from "../client.js";
import type { CallOpts, Reason } from "../core/errors.js";
import type { Hex, PrincipalId } from "../core/hex.js";
import { displayNameAt, langListOf, lensOf, type ShownName } from "./names.js";

/** The view a name is judged in: whose names count (default: the client's Lens) and the reader's languages. */
export interface NameView {
  lens?: LensInput;
  /** The reader's languages, most preferred first (nameLanguages). */
  langs: readonly string[];
}
/**
 * Whether the view shows the label once it is saved. `false`: it goes on showing `name` instead, or, without a `name`,
 * its Lens doesn't list the writer or it doesn't read the label's language. `null`: the names could not be read.
 */
export type ShownInView =
  | { shows: true }
  | { shows: false; name?: ShownName }
  | { shows: null; reason: Reason };

/** @internal */
export interface CheckedView {
  authors: readonly PrincipalId[];
  langs: readonly string[];
}
/** @internal The view, checked before anything is read. */
export const checkedView = (efs: Efs, v: NameView | undefined): CheckedView | undefined =>
  v && { authors: lensOf(efs, v.lens), langs: langListOf(v.langs) };

/** @internal ShownInView for the label of `subject` in `lang` by `me`, from the names at `basis` (the plan's). */
export async function shownInView(
  efs: Efs,
  basis: Basis,
  label: { subject: Hex; home: boolean; lang: string; me: PrincipalId },
  view: CheckedView,
  o: CallOpts,
): Promise<ShownInView> {
  const mine = view.authors.indexOf(label.me);
  const at = view.langs.indexOf(label.lang);
  const r = await displayNameAt(
    efs,
    label.subject,
    label.home,
    view.authors,
    view.langs,
    Number.POSITIVE_INFINITY,
    o,
    { basis, evidence: { attempts: [], requests: 0 } },
  );
  if (r.status === "UNKNOWN" || r.status === "TOO_LONG") return { shows: null, reason: r.reason };
  const now = r.status === "PRESENT" ? r.name : undefined;
  if (mine < 0 || at < 0)
    return { shows: false, ...(now && now.author !== null ? { name: now } : {}) };
  // only a label (never a typed form or the word) can stand before one: in an earlier language, or by an earlier author
  const before =
    now?.source === "label" &&
    (now.language < at ||
      (now.language === at && view.authors.indexOf(now.author as PrincipalId) < mine));
  return before && now ? { shows: false, name: now } : { shows: true };
}
