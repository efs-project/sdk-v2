// SPDX-License-Identifier: MIT
// Opening a shared-path link (PlaceLink, parseLink with `paths: true`). Its text can't say whether the last segment is
// a name or a sub-path, so the reader decides, in an order that keeps a link opening what it named (PM ruling
// 2026-12-11, folder links (c)):
//   1. the Lens's listed authors' entry at the name;
//   2. else the sub-path, if it has anything under the listed authors (a row they show);
//   3. else, under a Lens ending with the everyone token, everyone's entry at the name (lookupEntry's pick);
//   4. else the sub-path as it is (it may be empty: the app lists it).
// So a stranger's file named like a folder never takes a link to a folder the listed authors use, and still opens by
// its own no-slash link where they have nothing. A link with a trailing slash names the sub-path only. The answer says
// which step answered (`by`).
//
// On chain: each step is a chain read (FilesPageReader through the Lens readers for 1 and 2; the everyone pick of
// files/everyone.ts for 3, TypeScript only); the ORDER is TypeScript only.

import { type Efs, type LensInput, lensArg, splitLens } from "../client.js";
import { type CallOpts, misuse, type Reason, reason } from "../core/errors.js";
import type { PrincipalId, RecordId } from "../core/hex.js";
import type { PlaceLink, PlaceRef } from "../names/links.js";
import type { Evidence } from "./bytes.js";
import type { EveryoneOpts } from "./everyone.js";
import {
  type EntryLookup,
  type FolderCursor,
  listFolder,
  lookupEntry,
  type ParentRef,
} from "./folders.js";

export interface OpenPlaceOpts extends CallOpts, EveryoneOpts {
  /** The Lens to read under (default: the client's default Lens). Steps 1 and 2 use its listed authors only. */
  lens?: LensInput;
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

/** A PlaceRef as the parent it names: a shared path, a home (an address with no words), or the Realm's root. */
function parentOf(efs: Efs, p: PlaceRef | null): ParentRef | Reason {
  if (p === null) {
    const root = efs.deployment.root;
    return {
      kind: "folder",
      directory: root.directoryRecordId as RecordId,
      owner: root.principalId as PrincipalId,
    };
  }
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
 * Open a shared-path link in the order above. `budget` and `cursor` are step 3's (lookupEntry's): an UNFINISHED step 3
 * is UNKNOWN with the lookup in `step`, its reason's `next` the cursor to pass back. Steps 1 and 2 are read again on
 * every call (each at the newest block), step 3 at the block its cursor began at.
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
  const { lens: lensInput, budget, cursor, ...call } = o;
  const split = splitLens(lensArg(efs, lensInput));
  const listed = { principals: split.authors };
  const place = link.place ? parentOf(efs, link.place) : undefined;
  const sub = (): PlaceOpen =>
    place === undefined || isReason(place)
      ? {
          kind: "efs.placeOpen",
          status: "UNKNOWN",
          reason: place ?? reason("UNSUPPORTED_PROFILE", "never", "the link names no sub-path"),
        }
      : { kind: "efs.placeOpen", status: "PLACE", by: "sub-path", place };
  if (!link.name) return sub();
  const parent = parentOf(efs, link.name.parent);
  if (isReason(parent)) return { kind: "efs.placeOpen", status: "UNKNOWN", reason: parent };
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
  // 1. The listed authors' entry at the name.
  if (split.authors.length > 0) {
    const e = await lookupEntry(efs, entry, { ...call, lens: listed });
    const a = answer(e, false);
    if (a) return a;
    // 2. The sub-path, if the listed authors show anything there.
    if (place !== undefined && !isReason(place)) {
      let next: FolderCursor | undefined;
      for (;;) {
        const page = await listFolder(efs, place, {
          ...call,
          lens: listed,
          limit: 64,
          ...(next ? { cursor: next } : {}),
        });
        if (page.status !== "PRESENT") {
          // A sub-path nobody registered has nothing under anyone: go on.
          if (page.status === "ABSENT_PROVEN") break;
          return {
            kind: "efs.placeOpen",
            status: page.status,
            reason: page.reason,
            step: page,
            evidence: page.evidence,
          };
        }
        if (page.rows.length > 0)
          return { kind: "efs.placeOpen", status: "PLACE", by: "sub-path", place };
        if (!page.next) break;
        next = page.next;
      }
    }
  }
  // 3. Everyone's entry at the name.
  if (split.everyone) {
    const e = await lookupEntry(efs, entry, {
      ...call,
      lens: lensArg(efs, lensInput),
      ...(budget !== undefined ? { budget } : {}),
      ...(cursor !== undefined ? { cursor } : {}),
    });
    const a = answer(e, true);
    if (a) return a;
  } else if (cursor !== undefined)
    throw misuse("openPlaceLink: a cursor continues an everyone read");
  // 4. The sub-path as it is; a name-only link, nobody's entry.
  if (place !== undefined) return sub();
  return {
    kind: "efs.placeOpen",
    status: "ABSENT_PROVEN",
    by: "name",
    entry: last as EntryLookup,
  };
}
