// SPDX-License-Identifier: MIT
// Opening a shared-path link (PlaceLink, parseLink with `paths: true`). Its text can't say whether the last segment is
// a name or a sub-path, so the reader decides, in an order that keeps a link opening what it named (PM ruling
// 2026-12-11, folder links (c)):
//   1. the Lens's listed authors' entry at the name;
//   2. else the sub-path, if it has anything under the listed authors (a row they show);
//   3. else, under a Lens ending with the everyone token, everyone's entry at the name (lookupEntry's pick);
//   4. else the sub-path as it is (it may be empty: the app lists it).
// A listed author's MASK at the name hides the name's ENTRY, not the place (PM ruling b, 2026-12-11): step 2 still
// runs, and opens the sub-path if it shows anything; if not, the answer is the mask. Never step 3 or 4 after a listed
// mask.
// So a stranger's file named like a folder never takes a link to a folder the listed authors use, and still opens by
// its own no-slash link where they have nothing. A link with a trailing slash names the sub-path only. The answer says
// which step answered (`by`).
//
// On chain: each step is a chain read (FilesPageReader through the Lens readers for 1 and 2; the everyone pick of
// files/everyone.ts for 3, TypeScript only); the ORDER is TypeScript only.

import { type Efs, type LensInput, lensArg, refuseViewLens, splitLens } from "../client.js";
import { type CallOpts, misuse, type Reason, reason } from "../core/errors.js";
import type { Hex } from "../core/hex.js";
import type { PlaceLink, PlaceRef } from "../names/links.js";
import type { Evidence } from "./bytes.js";
import { cursorRefused, seal, sealed, snapshotCursor } from "./cursor-seal.js";
import {
  DEFAULT_EVERYONE_BUDGET,
  type EveryoneCursor,
  everyoneBudget,
  everyoneQuery,
} from "./everyone.js";
import {
  type EntryLookup,
  type FolderCursor,
  listFolder,
  lookupEntry,
  type ParentRef,
} from "./folders.js";

export interface OpenPlaceOpts extends CallOpts {
  /** The Lens to read under (default: the client's default Lens). Steps 1 and 2 use its listed authors only. */
  lens?: LensInput;
  /**
   * The most reads one call makes: step 2's listing (a row a read) and step 3's pick (lookupEntry's budget). Default
   * DEFAULT_EVERYONE_BUDGET; a caller's budget is ignored under a Lens without the token (step 2 keeps the default).
   */
  budget?: number;
  /** An UNFINISHED answer's `next`: step 2's (a PlaceCursor) or step 3's (an EveryoneCursor, under the token). */
  cursor?: PlaceCursor | EveryoneCursor;
}

/**
 * Where step 2 reads on (an UNFINISHED openPlaceLink's `next`): the listed authors' listing of the sub-path so far,
 * sealed (files/cursor-seal.ts) like every everyone cursor: changed, or another client's, is UNKNOWN CURSOR_REFUSED.
 */
export interface PlaceCursor {
  kind: "efs.placeCursor";
  v: 1;
  query: Hex;
  list: FolderCursor;
  seal: Hex;
}

export type PlaceOpen =
  /** The name answered (steps 1 and 3): lookupEntry's answer, MASKED included (a listed author hid it). */
  | {
      kind: "efs.placeOpen";
      status: "ENTRY";
      by: "name";
      /** Step 3: the entry came through the everyone token. */
      fromEveryone?: true;
      entry: Extract<EntryLookup, { status: "PRESENT" | "MASKED" }>;
    }
  /** The sub-path answered (steps 2 and 4, or a link with a trailing slash): list it with listFolder. */
  | { kind: "efs.placeOpen"; status: "PLACE"; by: "sub-path"; place: ParentRef }
  /** A name-only link (its last segment is no word) that nobody's entry answers. */
  | { kind: "efs.placeOpen"; status: "ABSENT_PROVEN"; by: "name"; entry: EntryLookup }
  | {
      kind: "efs.placeOpen";
      status: "UNKNOWN" | "INVALID";
      reason: Reason;
      /** The read that did not answer (an UNFINISHED step 3 continues with `cursor`). */
      step?: EntryLookup | { kind: "efs.folderPage"; status: string; reason?: Reason };
      evidence?: Evidence;
    };

/** A PlaceRef as the parent it names: a shared path, a home (an address with no words), or the shared root. */
function parentOf(p: PlaceRef | null): ParentRef | Reason {
  if (p === null) return { kind: "root" };
  if (p.kind === "path") return { kind: "path", words: p.words };
  if (p.words.length === 0) return { kind: "home", address: p.address };
  // An address path with words has no id yet (tags/config.ts placeRefId): nothing to read.
  return reason(
    "UNSUPPORTED_PROFILE",
    "never",
    "an address path with words (/0x…/word/) has no place id in this SDK yet",
  );
}
const isReason = (x: ParentRef | Reason): x is Reason => "code" in x;

/**
 * Open a shared-path link in the order above. `budget` and `cursor`: an UNFINISHED step is UNKNOWN with the read in
 * `step`, its reason's `next` the cursor to pass back (step 2's PlaceCursor, or step 3's lookupEntry cursor). Steps 1
 * and 2 are read again on every call (each at the newest block), step 3 at the block its cursor began at.
 */
export async function openPlaceLink(
  efs: Efs,
  link: PlaceLink,
  o: OpenPlaceOpts = {},
): Promise<PlaceOpen> {
  if (link?.kind !== "place" || (link.place === undefined && link.name === undefined))
    throw misuse(
      "openPlaceLink: link is a PlaceLink with a place, a name or both (parseLink with paths: true)",
    );
  const { lens: lensInput, budget: asked, cursor: supplied, ...call } = o;
  const split = splitLens(lensArg(efs, lensInput));
  const budget = split.everyone ? everyoneBudget(asked, "openPlaceLink") : DEFAULT_EVERYONE_BUDGET;
  const listed = { principals: split.authors };
  const query = everyoneQuery(
    efs.deployment,
    "place-link",
    [link.place ?? null, link.name ?? null],
    split,
  );
  // Either continuation may wait for the listed name (and the pick for the sub-path) before it is consumed.
  const cursor = snapshotCursor(supplied);
  if (cursor === null) return { kind: "efs.placeOpen", status: "UNKNOWN", reason: cursorRefused() };
  const placeCursor = (cursor as PlaceCursor | undefined)?.kind === "efs.placeCursor";
  if (cursor !== undefined && !placeCursor && !split.everyone)
    throw misuse("openPlaceLink: a cursor continues an everyone read");
  if (placeCursor && (cursor as PlaceCursor).query !== query)
    throw misuse("openPlaceLink: this cursor continues another link or Lens");
  if (placeCursor && !sealed(efs, cursor))
    return { kind: "efs.placeOpen", status: "UNKNOWN", reason: cursorRefused() };
  const place = link.place ? parentOf(link.place) : undefined;
  const sub = (): PlaceOpen =>
    place === undefined || isReason(place)
      ? {
          kind: "efs.placeOpen",
          status: "UNKNOWN",
          reason: place ?? reason("UNSUPPORTED_PROFILE", "never", "the link names no sub-path"),
        }
      : { kind: "efs.placeOpen", status: "PLACE", by: "sub-path", place };
  if (!link.name) return sub();
  const parent = parentOf(link.name.parent);
  if (isReason(parent)) return { kind: "efs.placeOpen", status: "UNKNOWN", reason: parent };
  if (parent.kind === "root") refuseViewLens(lensInput, "openPlaceLink");
  const entry = { folder: parent, name: link.name.name };
  let last: EntryLookup | undefined;
  const answer = (e: EntryLookup, fromEveryone: boolean): PlaceOpen | null => {
    last = e;
    if (e.status === "PRESENT" || e.status === "MASKED")
      return {
        kind: "efs.placeOpen",
        status: "ENTRY",
        by: "name",
        ...(fromEveryone && e.status === "PRESENT" && e.fromEveryone
          ? { fromEveryone: true as const }
          : {}),
        entry: e,
      };
    if (e.status === "ABSENT_PROVEN") return null;
    return {
      kind: "efs.placeOpen",
      status: e.status,
      reason: e.reason,
      step: e,
      evidence: e.evidence,
    };
  };
  // 2. The sub-path, if the listed authors show anything there: at most `budget` rows read this call.
  const listedRows = async (): Promise<PlaceOpen | "none" | "some"> => {
    if (place === undefined || isReason(place)) return "none";
    let next: FolderCursor | undefined = placeCursor ? (cursor as PlaceCursor).list : undefined;
    let left = budget;
    for (;;) {
      if (left <= 0 && next)
        return {
          kind: "efs.placeOpen",
          status: "UNKNOWN",
          reason: {
            ...reason(
              "UNFINISHED",
              "transient",
              "the sub-path's listing was not read to a row or its end within the budget: read on from next",
            ),
            next: seal(efs, { kind: "efs.placeCursor" as const, v: 1 as const, query, list: next }),
          } as Reason,
        };
      const limit = Math.max(1, Math.min(64, left));
      const page = await listFolder(efs, place, {
        ...call,
        lens: listed,
        limit,
        ...(next ? { cursor: next } : {}),
      });
      left -= limit;
      if (page.status !== "PRESENT") {
        // A sub-path nobody registered has nothing under anyone: go on.
        if (page.status === "ABSENT_PROVEN") return "none";
        return {
          kind: "efs.placeOpen",
          status: page.status,
          reason: page.reason,
          step: page,
          evidence: page.evidence,
        };
      }
      if (page.rows.length > 0) return "some";
      if (!page.next) return "none";
      next = page.next;
    }
  };
  const PLACE = (): PlaceOpen => ({
    kind: "efs.placeOpen",
    status: "PLACE",
    by: "sub-path",
    place: place as ParentRef,
  });
  const everyoneCursor = placeCursor ? undefined : (cursor as EveryoneCursor | undefined);
  if (split.authors.length > 0) {
    // 1. The listed authors' entry at the name.
    const e = await lookupEntry(efs, entry, { ...call, lens: listed });
    const a = answer(e, false);
    if (a && e.status !== "MASKED") return a;
    const two = await listedRows();
    if (two === "some") return PLACE();
    if (two !== "none") return two;
    // A listed mask hides the entry: with nothing under the sub-path, the answer is the mask (never 3 or 4).
    if (a) return a;
  } else if (placeCursor) {
    // A step-2 cursor under a Lens with no listed authors can't be this read's.
    throw misuse("openPlaceLink: this cursor continues another link or Lens");
  }
  // 3. Everyone's entry at the name.
  if (split.everyone) {
    const e = await lookupEntry(efs, entry, {
      ...call,
      lens: lensArg(efs, lensInput),
      budget,
      ...(everyoneCursor !== undefined ? { cursor: everyoneCursor } : {}),
    });
    const a = answer(e, true);
    if (a) return a;
  }
  // 4. The sub-path as it is; a name-only link, nobody's entry.
  if (place !== undefined) return sub();
  return {
    kind: "efs.placeOpen",
    status: "ABSENT_PROVEN",
    by: "name",
    entry: last as EntryLookup,
  };
}
