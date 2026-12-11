// SPDX-License-Identifier: MIT
// Shareable links to EFS objects, as one fragment-safe string an app puts in its route after the realm, as in
// `#/r/<realm>/<link>` (tag model spec §5):
//
//   ~efs/o/<id>                        an object link: a subject id (stable across renames). It opens the current
//                                      head under a Lens: the route's default, or the ordered principals given
//   ~efs/o/<folder>/<name>/…           a path link: folder and file names below a folder named by its id, which
//                                      keep their case (files-name/3). Any folder can start one, the shared root
//                                      included. The string can't say that the id is a folder: the reader checks
//   ~efs/v/<record>                    a revision link: one immutable revision record (exact bytes; no Lens)
//   0x<40 hex>[/<name>/…]              a home (an address; 0X and hex of either case read too, as the gateway does),
//                                      then folder and file names, which keep their case
//                                      (files-name/3): a lookup, which a rename or a move can break
//   <word>[/<word>/…]                  a topic, a path of words; one word alone is that word's page. Words are
//                                      folded before lookup: the fold is the caller's (`ParseLinkOpts.fold`), so
//                                      the grammar works before the fold rule is chosen
//
// Each sits inside the link shape `[~<app>/][@<lens>/]<link>[;<view>][?<params>]` (./shape.ts, its only home). The
// link's own first segment `~efs` starts a system link; the shared root has no named link such as `~root`, and
// `~home` is never defined: a home is its address. Under `~efs`, the kind `app` is
// reserved for an app's own routes (`~efs/app/<id>/…`, PM ruling C2, 2026-12-08): never a link, refused as
// `reserved-kind` whatever follows, so an app's router takes those routes first.
//
// The Lens is the leading `@<p>,<p>…` segment (shape.ts), order is precedence (the first principal with the thing
// supplies it). It may end with `everyone` (the everyone token, last, once: "then anyone"; S2, PM 2026-12-11), so a
// link keeps an Everyone view; `@everyone` alone is everyone's view. v1's `?lenses=` (ADR-0031) and the older `?lens=` read the same; `link` and `canonical` write `@`.
// A leading "/" and one
// trailing "/" are ignored; an empty segment is refused. Segments are split first and decoded once each
// (percent-decoding before folding), so an escaped `%2F` is never a separator. Topic and home segments are written
// in the canonical wire form (RFC 3986 percent-encoding, uppercase %HH).
//
// A Lens principal is written as its 20-byte address when it is a key principal (an account), else as its 32-byte
// principal id. Names (such as ENS) in a Lens are not supported in 0.1.
//
// Ids are 0x + 64 lowercase hex. `~efs` is a prefix the name profile reserves, so no name can look like an object
// link, and the word rules refuse `~` anywhere and the address shape, so no topic can look like one either. A first
// segment that starts `0x` and is not 0x/0X and 40 hex digits is a word (`0xsplits`), as on the chain.
import type { Everyone, Lens } from "../client.js";
import { EfsFault, misuse } from "../core/errors.js";
import type { Address, PrincipalId, RecordId, SubjectId } from "../core/hex.js";
import { utf8Encode } from "../core/platform.js";
import { TOPICS } from "../generated/constants.js";
import { foldWord } from "./fold.js";
import { checkName, decodeScalars, NAME_PROFILE, type NameRule } from "./name.js";
import { parseSegment, wireSegment } from "./segment.js";
import { decodeOnce, joinShape, type LinkShape, splitShape } from "./shape.js";
import { checkWord } from "./word.js";

/**
 * A Lens a link's sender suggested (the leading `@` segment; v1's `?lenses=` and `?lens=` read too; PM 2026-12-08): the sender's suggested view,
 * never the reader's own Lens. It is not a Lens, so no read takes it as `{ lens }`: a client shows it as the
 * sender's view, and only when the reader chooses "use the sender's view" passes `acceptSuggestedLens(suggested)` to
 * its reads. Never save it as the reader's lens. `sender` holds its principals in the sender's order (precedence),
 * each once. `everyone: true`: the sender's view ends with the everyone token (S2), so accepting it reads strangers'
 * data after the sender's authors; a client says so in its preview. `sender` may then be empty (`@everyone`).
 */
export interface SuggestedLens {
  readonly from: "link";
  readonly lens: { readonly sender: readonly PrincipalId[]; readonly everyone?: true };
}
/** An object by subject id. Files open from it today; folders will reuse the same form. */
export interface ObjectLink {
  kind: "object";
  subject: SubjectId;
  /** The sender's suggested view (`@`; `?lenses=` and `?lens=` read too): never the reader's own Lens (see SuggestedLens). */
  suggested?: SuggestedLens;
}
/** One exact revision. */
export interface RevisionLink {
  kind: "revision";
  recordId: RecordId;
}
/**
 * A topic: a path of words. `segments` are the decoded segments as typed. `words` are the folded words (the topic's
 * identity), present when the link was parsed with a fold or built from folded words.
 */
export interface TopicLink {
  kind: "topic";
  segments: readonly string[];
  words?: readonly string[];
  /** The sender's suggested view (`@`; `?lenses=` and `?lens=` read too): never the reader's own Lens (see SuggestedLens). */
  suggested?: SuggestedLens;
}
/** A home (an address, lowercase), then folder and file names below it, which keep their case. */
export interface HomeLink {
  kind: "home";
  address: Address;
  names: readonly string[];
  /**
   * The link ends with a slash after a name (`/0x…/photos/`): its last name is a folder, so a reader takes only a
   * folder there (openPath passes `folder: true` to resolvePath), never a file of the same name. Set only with names.
   */
  trailingSlash?: true;
  /** The sender's suggested view (`@`; `?lenses=` and `?lens=` read too): never the reader's own Lens (see SuggestedLens). */
  suggested?: SuggestedLens;
}
/**
 * A path from a folder named by its id (`~efs/o/<folder>/<name>/…`): that folder's object link, then at least one
 * folder or file name, which keep their case (files-name/3). Any folder can start one, the shared root included (it
 * has no named link of its own). It is its own kind, never an object link with names, so a router that only opens
 * objects can't open the folder in place of the entry the link names.
 *
 * The string can't say whether the id is a folder, so the reader decides: open it with `openPath` (`@efs/sdk/files`),
 * which reads the id's kind, then the names under `lens`, or else under the reader then the folder's creator. Any id
 * that is not a folder, a file included, makes the link INVALID: a file has no names below it.
 */
export interface PathLink {
  kind: "path";
  /** The id the link names, as a folder's record id. Unchecked until a reader opens it. */
  folder: RecordId;
  names: readonly string[];
  /** The link ends with a slash (`…/photos/`): its last name is a folder (HomeLink.trailingSlash). */
  trailingSlash?: true;
  /** The sender's suggested view (`@`; `?lenses=` and `?lens=` read too): never the reader's own Lens (see SuggestedLens). */
  suggested?: SuggestedLens;
}
/**
 * A shared path (PM 2026-12-08, James's model, version 1; behind `ParseLinkOpts.paths` until it is confirmed): a root
 * path of folded words (`/humanode/projects/`), or an address path (`/0x…/notes/`: the address, then words, maybe
 * none). Nobody owns a path; its id comes from its words.
 */
export type PlaceRef =
  | { kind: "path"; words: readonly string[] }
  | { kind: "address"; address: Address; words: readonly string[] };
/**
 * A shared-path link (`parseLink(…, { paths: true })`): one kind for root paths and address paths. A link that ends
 * with "/" names a sub-path (`place` only). Otherwise its last segment is read as a name at its parent (`name`, case
 * kept; a null parent is the root), and also as a sub-path when it can be one (`place`): a reader looks the name up
 * first and, when nothing is there, opens the sub-path. At least one of the two is present. `link` writes `name` when
 * it is given, else `place` with its trailing "/". How a file carries a name at a path is still open (James
 * 2026-12-08: a name tag on the file, a name on the attachment, or both); the link only carries the text, checked
 * against files-name/3. A folder can't be renamed, only aliased (ruled 2026-12-08).
 */
export interface PlaceLink {
  kind: "place";
  /** The link read as a path: every segment a folded word. */
  place?: PlaceRef;
  /** The link read as a file's name (files-name/3, case kept) at its parent path; `parent: null` is the root. */
  name?: { parent: PlaceRef | null; name: string };
  /** The sender's suggested view (`@`; `?lenses=` and `?lens=` read too): never the reader's own Lens (see SuggestedLens). */
  suggested?: SuggestedLens;
}
/**
 * One fold step (foldWord, or a caller's own): a word, or the rule the segment breaks. A refusal may name the
 * character that broke it: `index`, its place among the segment's code points, and `codePoint` (foldWord always does).
 */
export type FoldStep = (
  segment: string,
) => { ok: true; word: string } | { ok: false; rule: string; index?: number; codePoint?: number };
export interface ParseLinkOpts {
  /**
   * Fold each topic segment to its word. Default: foldWord (efs/fold/1), so a typed `Cars/Tesla`
   * opens `cars/tesla` and `canonical` is the folded link. `null`: no fold, `segments` only and no `words`.
   */
  fold?: FoldStep | null;
  /**
   * The shared-path grammar (PM 2026-12-08), off by default until James confirms the model: a link that does not
   * start with `~` is a PlaceLink (a root path, or an address path) in place of a topic or a home link. System links
   * (`~efs/…`) are unchanged. Needs a fold: `fold: null` is MISUSE.
   */
  paths?: boolean;
}

/**
 * What `link` accepts: an object, path, revision, topic or home link, or a FileRef / RevisionRef from
 * `@efs/sdk/files`.
 */
export type LinkTarget =
  | ObjectLink
  | PathLink
  | RevisionLink
  | TopicLink
  | HomeLink
  | PlaceLink
  | { kind: "file"; subject: SubjectId }
  | { kind: "revision"; recordId: RecordId; file?: SubjectId };

export type LinkParse =
  /**
   * `canonical` is the link in canonical form; routers can redirect to it when it differs from the input. A topic
   * parsed without a fold has no `words`, and its `canonical` keeps the typed form: redirect only once it is folded.
   */
  | ({
      status: "OK";
      target: ObjectLink | PathLink | RevisionLink | TopicLink | HomeLink;
      canonical: string;
    } & LinkShape)
  /**
   * A topic segment the word rules refuse, or the caller's fold refused. `segment` (0-based) is the segment; `word` is
   * its text as the link spelled it, percent-decoded and not folded, so a page can name it ("… doesn't accept:
   * Straße"). It may hold the very characters that broke the rule (a control or bidi character, a slash): show it
   * escaped or isolated, never as markup. `detail` is a closed union (WordDetail), so a client's message map can be
   * keyed on it and a rename is a type error. `code` is the chain's own refusal code (checkWord, TopicProfile: 1
   * length, 2 malformed UTF-8, 3 an ASCII byte outside a–z 0–9 - _ ., 4 ends with `.`, 6 address-shaped, 7 a refused
   * character, 9 starts with `-`, 14 not its own NFC, 15 a joiner or a flag's tag character out of context; 5 is unused
   * since the list release) whenever the word grammar refused it; absent,
   * with `detail` "fold-refused" and the fold's own `foldRule`, when the caller's fold refused it (foldWord never does).
   */
  | {
      status: "INVALID";
      rule: "bad-word";
      segment: number;
      word: string;
      detail: WordDetail;
      code?: number;
      foldRule?: string;
    }
  /** A home's or path link's folder or file name breaks files-name/3: `detail` is the name rule. */
  | {
      status: "INVALID";
      rule: "bad-name";
      segment: number;
      detail: NameRule | "UNSUPPORTED_BY_PROFILE";
      word?: undefined;
      code?: undefined;
    }
  /** `segment` (0-based) is the segment that breaks `rule`, where one does. */
  | {
      status: "INVALID";
      rule: PlainRule;
      segment?: number;
      detail?: undefined;
      word?: undefined;
      code?: undefined;
    };

/**
 * `parseLink(…, { paths: true })`'s answer: LinkParse with a PlaceLink where a topic or a home link would be. The
 * refusals are LinkParse's own.
 */
export type PlaceLinkParse =
  | ({
      status: "OK";
      target: ObjectLink | PathLink | RevisionLink | PlaceLink;
      canonical: string;
    } & LinkShape)
  | Exclude<LinkParse, { status: "OK" }>;

/**
 * Why a topic segment is refused (LinkParse `detail` for `bad-word`): the chain's word rules (each with its `code`)
 * and the link grammar's own fold-independent ones, or "fold-refused" when the caller's fold refused the segment.
 */
export type WordDetail =
  | "length"
  | "malformed-utf8"
  | "slash"
  | "control"
  | "forbidden-ascii"
  | "unfolded"
  | "trailing-dot"
  | "leading-dash"
  | "address-shaped"
  | "refused-character"
  | "not-nfc"
  | "out-of-context"
  | "fold-refused";
/** Every WordDetail once: a Record over the union, so a member missing here or extra is a type error. */
const WORD_DETAIL_SET: Readonly<Record<WordDetail, true>> = {
  length: true,
  "malformed-utf8": true,
  slash: true,
  control: true,
  "forbidden-ascii": true,
  unfolded: true,
  "trailing-dot": true,
  "leading-dash": true,
  "address-shaped": true,
  "refused-character": true,
  "not-nfc": true,
  "out-of-context": true,
  "fold-refused": true,
};
/** Every WordDetail, for a client that wants to check its message map at runtime too. */
export const WORD_DETAILS: readonly WordDetail[] = Object.keys(WORD_DETAIL_SET) as WordDetail[];

export type LinkRule =
  | "empty"
  | "fragment"
  | "bad-escape"
  | "reserved-name"
  | "unknown-link-kind"
  /** `~efs/app/…`: the kind is reserved for an app's own routes, never a link (`segment` 1). */
  | "reserved-kind"
  /** A `~` segment that is not an app id (`~Browser`), or an app that is not the link's first segment (shape.ts). */
  | "bad-app"
  /** A `;view` that is not an id, not at the end of the path, or on a revision link (shape.ts). */
  | "bad-view"
  /** A Lens given both as an `@` segment and as a parameter (shape.ts). */
  | "two-lens-forms"
  | "bad-id"
  | "unsupported-parameter"
  | "bad-lens"
  | "lens-name-unsupported"
  /** An empty segment (`a//b`); one trailing "/" is ignored. */
  | "empty-segment"
  /** A home's folder or file name breaks files-name/3 (`detail` is the name rule). */
  | "bad-name"
  /** A topic segment breaks a word rule, or the caller's fold refused it (`detail` says which). */
  | "bad-word";

/** The first segment of every system link (`~efs`); the name profile reserves it, so no path can look like a link. */
export const LINK_PREFIX = "~efs";
const ID = /^0x[0-9a-fA-F]{64}$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
/** A link's first segment that names a home: `0x` or `0X` and 40 hex digits of either case, as the gateway reads it. */
const HOME_SEGMENT = /^0[xX][0-9a-fA-F]{40}$/;
/** The most principals a link's Lens may name (the deployment may allow fewer; reads enforce its limit). */
export const MAX_LINK_LENS = 64;
const KEY_PREFIX = `0x${"0".repeat(24)}`;
/** Kinds under `~efs` that are never links: `app` is an app's own routes (`~efs/app/<id>/…`). */
const RESERVED_KINDS: ReadonlySet<string> = new Set(["app"]);

const lensEntry = (p: PrincipalId): string => {
  const x = p.toLowerCase();
  return x.startsWith(KEY_PREFIX) ? `0x${x.slice(KEY_PREFIX.length)}` : x;
};

/**
 * The link string for an object or revision. Throws MISUSE for an id that is not 32-byte hex, or a bad Lens.
 *
 * A writer suggests its view with `suggested: suggestLens(lens)`. A path link opens under the reader's Lens, then the
 * folder's creator (openPath), unless the reader accepts the suggestion (acceptSuggestedLens). So a writer sharing a
 * path into a folder it doesn't own suggests a Lens that names itself: a visitor whose own Lens leaves the writer out
 * finds no entry there (ABSENT_PROVEN: not there under that Lens) until they accept it. A link target with a `lens`
 * field is MISUSE: a link carries a suggestion, never a Lens.
 */
export function link(target: LinkTarget, shape: LinkShape = {}): string {
  if (target === null || typeof target !== "object")
    throw misuse(
      "link: the target is an object, path, revision, topic or home link, or a FileRef or RevisionRef",
    );
  if (
    LENS_KINDS.has(target.kind) &&
    (target as unknown as Record<string, unknown>)["lens"] !== undefined
  )
    throw misuse(
      "link: a link carries a suggested view, never a Lens: pass suggested: suggestLens(lens)",
    );
  if (target.kind === "topic") {
    if (!target.words || target.words.length === 0)
      throw misuse("link: a topic link is built from its folded words");
    const path = target.words
      .map((w, i) => {
        const r = wordRule(w, false);
        if (r) throw misuse(`link: topic word ${i} breaks a word rule (${r})`, { segment: i });
        return wireSegment(utf8Encode(w));
      })
      .join("/");
    return joinShape(path, lensSegment(target.suggested), shape);
  }
  if (target.kind === "place") {
    if (target.name) {
      const c = checkName(target.name.name);
      if (c.status !== "VALID")
        throw misuse(`link: the place link's name is not a ${NAME_PROFILE} name`);
      const parent = target.name.parent === null ? [] : placeWire(target.name.parent);
      return joinShape(
        [...parent, wireSegment(c.bytes)].join("/"),
        lensSegment(target.suggested),
        shape,
      );
    }
    if (target.place)
      return joinShape(
        `${placeWire(target.place).join("/")}/`,
        lensSegment(target.suggested),
        shape,
      );
    throw misuse("link: a place link has a place or a name");
  }
  if (target.kind === "home") {
    if (!ADDRESS.test(target.address)) throw misuse("link: a home is a 20-byte address");
    const names = wireNames(target.names, "home");
    const end = slashOf(target, names.length);
    return joinShape(
      [target.address.toLowerCase(), ...names].join("/") + end,
      lensSegment(target.suggested),
      shape,
    );
  }
  const id =
    target.kind === "revision"
      ? target.recordId
      : target.kind === "path"
        ? target.folder
        : target.subject;
  if (typeof id !== "string" || !ID.test(id))
    throw misuse("link: the id must be 0x followed by 64 hex digits", { kind: target.kind });
  if (target.kind === "revision") {
    // An exact record has no Lens, view or settings: only the app that opens it.
    if (shape.view !== undefined || (shape.params?.length ?? 0) > 0)
      throw misuse("link: a revision link takes an app only (no view, no params)");
    return joinShape(`${LINK_PREFIX}/v/${id.toLowerCase()}`, "", shape);
  }
  if (target.kind === "path") {
    if (target.names.length === 0)
      throw misuse("link: a path link has at least one name (with none, it is an object link)");
    const names = wireNames(target.names, "path");
    const end = slashOf(target, names.length);
    return joinShape(
      [`${LINK_PREFIX}/o/${id.toLowerCase()}`, ...names].join("/") + end,
      lensSegment(target.suggested),
      shape,
    );
  }
  const base = `${LINK_PREFIX}/o/${id.toLowerCase()}`;
  return joinShape(
    base,
    lensSegment(target.kind === "object" ? target.suggested : undefined),
    shape,
  );
}

/** A home or path link's trailing slash ("/" when its last name is a folder). MISUSE for a bad flag. */
function slashOf(target: HomeLink | PathLink, names: number): string {
  if (target.trailingSlash === undefined) return "";
  if (target.trailingSlash !== true) throw misuse("link: trailingSlash is true or left out");
  if (names === 0) throw misuse("link: a trailing slash follows a name");
  return "/";
}

/** A place's segments in the canonical wire form: its address, if any, then its folded words. MISUSE for a bad one. */
function placeWire(place: PlaceRef): string[] {
  if (place === null || typeof place !== "object" || !Array.isArray(place.words))
    throw misuse("link: a place is { kind: 'path', words } or { kind: 'address', address, words }");
  const words = place.words.map((w, i) => {
    const r = wordRule(w, false);
    if (r) throw misuse(`link: place word ${i} breaks a word rule (${r})`, { segment: i });
    return wireSegment(utf8Encode(w));
  });
  if (place.kind === "address") {
    if (!ADDRESS.test(place.address)) throw misuse("link: a place's address is a 20-byte address");
    return [place.address.toLowerCase(), ...words];
  }
  if (place.kind !== "path") throw misuse("link: a place is a path or an address path");
  if (words.length === 0) throw misuse("link: a path has at least one word");
  return words;
}

/** Folder and file names in the canonical wire form, or MISUSE for one that is not a files-name/3 name. */
function wireNames(names: readonly string[], what: "home" | "path"): string[] {
  return names.map((n, i) => {
    const c = checkName(n);
    if (c.status !== "VALID")
      throw misuse(`link: ${what} name ${i} is not a ${NAME_PROFILE} name`, { segment: i });
    return wireSegment(c.bytes);
  });
}

/** The link kinds that carry a suggested view. */
const LENS_KINDS: ReadonlySet<string> = new Set(["object", "path", "topic", "home", "place"]);

/**
 * A suggestion's principals, checked: 1 to 64 principal ids, each once (0 to 64 when the view ends with everyone).
 * MISUSE (naming `what`) otherwise.
 */
function checkSender(ps: unknown, what: string, everyone = false): readonly PrincipalId[] {
  if (
    !Array.isArray(ps) ||
    (ps.length === 0 && !everyone) ||
    ps.length > MAX_LINK_LENS ||
    ps.some((p) => typeof p !== "string" || !ID.test(p))
  )
    throw misuse(
      `${what}: a Lens holds 1 to ${MAX_LINK_LENS} principal ids (0x + 64 hex), then optionally everyone, last`,
    );
  if (new Set(ps.map((p: string) => p.toLowerCase())).size !== ps.length)
    throw misuse(`${what}: a Lens names each principal once`);
  return ps as readonly PrincipalId[];
}
// EVERYONE, spelled here: this module imports nothing at run time from the client (its import graph is checked).
const EVERYONE_TOKEN: Everyone = "everyone";

/** A SuggestedLens's principals and token, checked. MISUSE for anything that is not one. */
function senderOf(s: unknown, what: string): { sender: readonly PrincipalId[]; everyone: boolean } {
  const o = (s ?? {}) as { from?: unknown; lens?: { sender?: unknown; everyone?: unknown } };
  if (s === null || typeof s !== "object" || o.from !== "link" || typeof o.lens !== "object")
    throw misuse(`${what}: a suggested view is { from: "link", lens: { sender } } (suggestLens)`);
  const everyone = o.lens?.everyone;
  if (everyone !== undefined && everyone !== true)
    throw misuse(`${what}: a suggested view's everyone is true or absent`);
  return {
    sender: checkSender(o.lens?.sender, what, everyone === true),
    everyone: everyone === true,
  };
}

/**
 * A writer's Lens as the suggestion a link carries (`link({ …, suggested: suggestLens(lens) })`). MISUSE unless it
 * holds 1 to 64 principal ids, each once, optionally then the everyone token, last (S2, PM 2026-12-11: a link keeps an
 * Everyone view; `[EVERYONE]` alone is everyone's view). The token anywhere else, or twice, is MISUSE.
 */
export function suggestLens(lens: Lens): SuggestedLens {
  const ps = (lens as { principals?: unknown } | null)?.principals;
  if (!Array.isArray(ps))
    return { from: "link", lens: { sender: [...checkSender(ps, "suggestLens")] } };
  const at = ps.indexOf(EVERYONE_TOKEN);
  if (at >= 0 && at !== ps.length - 1)
    throw misuse("suggestLens: everyone is only ever the last entry, once");
  const everyone = at >= 0;
  const sender = [...checkSender(everyone ? ps.slice(0, -1) : ps, "suggestLens", everyone)];
  return { from: "link", lens: everyone ? { sender, everyone: true } : { sender } };
}

/**
 * The reader accepts the sender's view: the suggestion's principals as a Lens, in the sender's order, then the
 * everyone token when the suggestion ends with it, for a read's `{ lens }`. Call it only on the reader's choice ("use
 * the sender's view"): a link never moves a reader into strangers' data without it. Never save the result as the
 * reader's own lens. MISUSE for anything but a SuggestedLens. The Lens it returns is marked: applyViewSources refuses
 * it, as it is the sender's view and never the reader's explicit Lens (PM 2026-12-08).
 */
export function acceptSuggestedLens(suggested: SuggestedLens): Lens {
  const { sender, everyone } = senderOf(suggested, "acceptSuggestedLens");
  const lens = { principals: everyone ? [...sender, EVERYONE_TOKEN] : [...sender] };
  acceptedSuggestions.add(lens);
  return lens;
}

/** The Lenses acceptSuggestedLens returned (the SDK's own objects; a copy is not marked). */
const acceptedSuggestions = new WeakSet<object>();
/** @internal Is `x` a Lens acceptSuggestedLens returned (a suggestion the reader accepted, not their explicit Lens)? */
export const isAcceptedSuggestion = (x: unknown): boolean =>
  x !== null && typeof x === "object" && acceptedSuggestions.has(x);

/** The `@` segment's text for a suggested view (`0x…,0x…`, without the `@`), or "" for none. */
function lensSegment(suggested: SuggestedLens | undefined): string {
  if (suggested === undefined) return "";
  const { sender, everyone } = senderOf(suggested, "link");
  return [...sender.map(lensEntry), ...(everyone ? [EVERYONE_TOKEN] : [])].join(",");
}

/** A refusal that names no segment detail: every LinkRule but the bad-word and bad-name refusals. */
type PlainRule = Exclude<LinkRule, "bad-word" | "bad-name">;

/** Parse a Lens parameter's value into the sender's suggested view, or the rule it breaks. */
function parseLens(value: string): SuggestedLens | PlainRule {
  const all = value.split(",");
  // The everyone token: only last, once (S2). Anywhere else, or twice, the Lens is bad.
  const everyone = all[all.length - 1] === EVERYONE_TOKEN;
  const entries = everyone ? all.slice(0, -1) : all;
  if (entries.includes(EVERYONE_TOKEN)) return "bad-lens";
  if (entries.length > MAX_LINK_LENS || entries.some((e) => e === "")) return "bad-lens";
  const principals: PrincipalId[] = [];
  for (const e of entries) {
    if (ADDRESS.test(e)) principals.push(`${KEY_PREFIX}${e.slice(2).toLowerCase()}` as PrincipalId);
    else if (ID.test(e)) principals.push(e.toLowerCase() as PrincipalId);
    else if (!/^0x[0-9a-fA-F]*$/.test(e)) return "lens-name-unsupported";
    else return "bad-lens";
  }
  if (new Set(principals).size !== principals.length) return "bad-lens";
  return {
    from: "link",
    lens: everyone ? { sender: principals, everyone: true } : { sender: principals },
  };
}

/**
 * Parse a link string from a route: its shape (`~app`, `@lens`, `;view`, `?params`: shape.ts) around one link. A
 * leading "/" is ignored. Splitting happens before decoding (one decode per segment, as for paths), so an escaped
 * `%2F` is never a separator. A refusal's `segment` counts from the start of the link, the shape's segments included.
 */
export function parseLink(input: string, o: ParseLinkOpts & { paths: true }): PlaceLinkParse;
export function parseLink(input: string, o?: ParseLinkOpts & { paths?: false }): LinkParse;
export function parseLink(input: string, o?: ParseLinkOpts): LinkParse | PlaceLinkParse;
export function parseLink(input: string, o: ParseLinkOpts = {}): LinkParse | PlaceLinkParse {
  if (o.paths && o.fold === null)
    throw misuse(
      "parseLink: the shared-path grammar (paths) folds its words: pass a fold, not null",
    );
  const raw = input.startsWith("/") ? input.slice(1) : input;
  if (raw === "") return { status: "INVALID", rule: "empty" };
  if (raw.includes("#")) return { status: "INVALID", rule: "fragment" };
  const sh = splitShape(raw);
  if (!sh.ok)
    return sh.segment === undefined
      ? { status: "INVALID", rule: sh.rule }
      : { status: "INVALID", rule: sh.rule, segment: sh.segment };
  const lens = sh.lens === undefined ? undefined : parseLens(sh.lens.text);
  if (typeof lens === "string") return { status: "INVALID", rule: lens };
  const shape: LinkShape = {
    ...(sh.app !== undefined ? { app: sh.app } : {}),
    ...(sh.view !== undefined ? { view: sh.view } : {}),
    ...(sh.params.length ? { params: sh.params } : {}),
  };
  const r = parseInner(sh.wire, sh.slash, lens, shape, o);
  if (r.status !== "OK")
    return r.segment === undefined || sh.offset === 0
      ? r
      : ({ ...r, segment: r.segment + sh.offset } as typeof r);
  return { ...r, ...shape } as typeof r;
}

/** The link inside its shape: `wire` its own segments (the app and Lens segments taken off). */
function parseInner(
  wire: string[],
  slash: boolean,
  lens: SuggestedLens | undefined,
  shape: LinkShape,
  o: ParseLinkOpts,
): LinkParse | PlaceLinkParse {
  // Route on the decoded first segment, so `%7Eefs` is the system's too.
  const head = parseSegment(wire[0] as string);
  const headText = head.ok ? (decodeScalars(head.bytes)?.text ?? "") : "";
  if (!headText.startsWith("~"))
    return o.paths
      ? parseSharedPath(wire, slash, lens, shape, o)
      : parsePlace(wire, slash, lens, shape, o);
  // `~efs/<kind>/<id>`; after an object id, names may follow (a path link). The kind is read before anything after
  // it, so a reserved kind is refused whatever follows.
  const sys = wire.slice(0, 2).map(decodeOnce);
  if (sys.some((x) => x === null)) return { status: "INVALID", rule: "bad-escape" };
  const [first = "", kind] = sys as string[];
  if (first !== LINK_PREFIX) return { status: "INVALID", rule: "reserved-name" }; // every `~` segment is the system's
  if (kind !== undefined && RESERVED_KINDS.has(kind))
    return { status: "INVALID", rule: "reserved-kind", segment: 1 };
  if (kind !== "o" && kind !== "v") return { status: "INVALID", rule: "unknown-link-kind" };
  const id = wire[2] === undefined ? undefined : decodeOnce(wire[2]);
  if (id === null) return { status: "INVALID", rule: "bad-escape" };
  if (id === undefined || !ID.test(id)) return { status: "INVALID", rule: "bad-id" };
  const rest = wire.slice(3);
  if (kind === "v") {
    if (rest.length > 0) return { status: "INVALID", rule: "bad-id" }; // names follow only an object link
    // An exact record has no Lens, view or settings: only the app that opens it.
    if (lens || shape.params) return { status: "INVALID", rule: "unsupported-parameter" };
    if (shape.view !== undefined) return { status: "INVALID", rule: "bad-view" };
    const target: RevisionLink = { kind: "revision", recordId: id.toLowerCase() as RecordId };
    return { status: "OK", target, canonical: link(target, shape) };
  }
  if (rest.length === 0) {
    const target: ObjectLink = { kind: "object", subject: id.toLowerCase() as SubjectId };
    if (lens) target.suggested = lens;
    return { status: "OK", target, canonical: link(target, shape) };
  }
  const decoded = decodeSegments(rest, 3);
  if (!Array.isArray(decoded)) return decoded;
  const names = checkNames(decoded, 3);
  if (!Array.isArray(names)) return names;
  const target: PathLink = {
    kind: "path",
    folder: id.toLowerCase() as RecordId,
    names,
    ...(slash ? { trailingSlash: true as const } : {}),
    ...(lens ? { suggested: lens } : {}),
  };
  return { status: "OK", target, canonical: link(target, shape) };
}

/** Each wire segment decoded once to text (`at`: the first one's index in the link, for `segment`). */
function decodeSegments(wire: readonly string[], at: number): string[] | LinkParse {
  const out: string[] = [];
  for (const [j, w] of wire.entries()) {
    const p = parseSegment(w);
    if (!p.ok) return { status: "INVALID", rule: "bad-escape", segment: at + j };
    out.push(decodeScalars(p.bytes)?.text ?? "");
  }
  return out;
}

/** Folder and file names (files-name/3, case kept), or the first that breaks a name rule (`at` as above). */
function checkNames(decoded: readonly string[], at: number): string[] | LinkParse {
  const names: string[] = [];
  for (const [j, n] of decoded.entries()) {
    const c = checkName(n);
    if (c.status !== "VALID")
      return {
        status: "INVALID",
        rule: "bad-name",
        segment: at + j,
        detail: c.status === "INVALID" ? (c.rule as NameRule) : c.status,
      };
    names.push(c.text);
  }
  return names;
}

const ADDRESS_SHAPE = /^0x[0-9a-f]{40}$/i;

/** The link grammar's own fold-independent word rules (wordRule). */
type OwnRule = Exclude<
  WordDetail,
  "malformed-utf8" | "refused-character" | "not-nfc" | "out-of-context" | "fold-refused"
>;
/** The chain's code (checkWord) for each of the link grammar's own word rules, and a name for the codes it lacks. */
const RULE_CODE: Readonly<Record<OwnRule, number>> = {
  length: 1,
  slash: 3,
  control: 3,
  "forbidden-ascii": 3,
  unfolded: 3,
  "trailing-dot": 4,
  "leading-dash": 9,
  "address-shaped": 6,
};
// The chain's word codes (topic-word/1, contracts 04526b1 item 53; 14 since the raw-text release, contracts 06c8d97:
// a word that is not its own NFC; 15 since the emoji release, contracts cc2411b: a joiner or a flag's tag character
// out of context); 5 is unused since the list release. Only 2, 7, 14 and 15 can reach this table today (wordRule
// refuses the others first, typed or folded; 15 only through a caller's own fold, since the ruled fold removes a
// joiner out of context and refuses a stray tag character); every code is named anyway, and an unnamed one is an
// INVARIANT fault, never a raw code in `detail`.
/** @internal The detail for each of the chain's word codes (exported for the test that every code has one). */
export const CODE_NAME: Readonly<Record<number, WordDetail>> = {
  1: "length",
  2: "malformed-utf8",
  3: "forbidden-ascii",
  4: "trailing-dot",
  6: "address-shaped",
  7: "refused-character",
  9: "leading-dash",
  14: "not-nfc",
  15: "out-of-context",
};

/** Printable ASCII a word may hold, typed: a word's own (TOPICS.wordAscii), and A–Z and a space, which a fold changes. */
const TYPED_ASCII = new Set<string>([...TOPICS.wordAscii, ..."ABCDEFGHIJKLMNOPQRSTUVWXYZ "]);

/**
 * The fold-independent word rules (the chain's, on every word of a topic path), in the chain's order: 1–255 bytes;
 * then, scanning from the start, no `/`, no ASCII control and no other ASCII but a–z, 0–9, `-`, `_` and `.` (`~` and
 * every other punctuation character included: no fold changes them); then not ending with `.`, not starting with
 * `-`, not address-shaped. `typed` also allows what a fold changes (A–Z, a space). What a fold produced must also
 * pass the chain's whole grammar (checkWord), which these rules are a part of.
 */
function wordRule(w: string, typed: boolean): OwnRule | null {
  const n = utf8Encode(w).length;
  if (n === 0 || n > 255) return "length";
  for (const ch of w) {
    const c = ch.codePointAt(0) as number;
    if (c >= 0x80) continue;
    if (ch === "/") return "slash";
    if (c < 0x20 || c === 0x7f) return "control";
    if (!TYPED_ASCII.has(ch)) return "forbidden-ascii";
    if (!typed && (ch === " " || (c >= 0x41 && c <= 0x5a))) return "unfolded";
  }
  if (w.endsWith(".")) return "trailing-dot";
  if (w.startsWith("-")) return "leading-dash";
  if (ADDRESS_SHAPE.test(w)) return "address-shaped";
  return null;
}

/**
 * One topic segment checked: the typed rules, then (with a fold) the fold, the link grammar's rules on what it
 * produced and the chain's whole grammar. The folded word (the typed segment when there is no fold), or the refusal.
 */
function wordAt(i: number, seg: string, step: FoldStep | undefined): string | LinkParse {
  const bad = (detail: WordDetail, code?: number): LinkParse => ({
    status: "INVALID",
    rule: "bad-word",
    segment: i,
    detail,
    word: seg,
    ...(code !== undefined ? { code } : {}),
  });
  const typed = wordRule(seg, true);
  if (typed) return bad(typed, RULE_CODE[typed]);
  if (!step) return seg;
  const f = step(seg);
  if (!f.ok) return { ...(bad("fold-refused") as object), foldRule: f.rule } as LinkParse;
  // What the fold produced is a word: the link grammar's names first, then the chain's whole grammar, so a link
  // never names a word the chain can't hold (a bidi override, a joiner, a backslash, a no-break space…).
  const after = wordRule(f.word, false);
  if (after) return bad(after, RULE_CODE[after]);
  const chain = checkWord(f.word);
  if (!chain.ok) {
    const detail = CODE_NAME[chain.code];
    // checkWord returns only the chain's codes, each named here (test/link-vectors.test.ts): never a raw code
    if (!detail) throw new EfsFault("INVARIANT", `link: word code ${chain.code} has no detail`);
    return bad(detail, chain.code);
  }
  return f.word;
}

/**
 * The shared-path grammar (`paths: true`): an address path (first segment an address) or a root path. Every segment
 * but the last is a folded word. With a trailing "/" the last is a word too (a sub-path); without one it is read as a
 * name at its parent and, when it can be, as a word as well. A last segment that is neither is the name's refusal.
 */
function parseSharedPath(
  wire: string[],
  slash: boolean,
  lens: SuggestedLens | undefined,
  shape: LinkShape,
  o: ParseLinkOpts,
): PlaceLinkParse {
  const decoded = decodeSegments(wire, 0);
  if (!Array.isArray(decoded)) return decoded as PlaceLinkParse;
  const step = o.fold ?? foldWord;
  const first = decoded[0] as string;
  const address = HOME_SEGMENT.test(first) ? (first.toLowerCase() as Address) : undefined;
  const at = address ? 1 : 0;
  const placeOf = (words: string[]): PlaceRef =>
    address ? { kind: "address", address, words } : { kind: "path", words };
  const ok = (t: Omit<PlaceLink, "kind" | "suggested">): PlaceLinkParse => {
    const target: PlaceLink = { kind: "place", ...t, ...(lens ? { suggested: lens } : {}) };
    return { status: "OK", target, canonical: link(target, shape) };
  };
  const last = decoded.length - 1;
  // The address alone, or a sub-path: every segment after the address is a word.
  const wordsTo = (end: number): string[] | PlaceLinkParse => {
    const words: string[] = [];
    for (let i = at; i < end; i++) {
      const w = wordAt(i, decoded[i] as string, step);
      if (typeof w !== "string") return w as PlaceLinkParse;
      words.push(w);
    }
    return words;
  };
  if (slash || (address !== undefined && last === 0)) {
    const words = wordsTo(decoded.length);
    return Array.isArray(words) ? ok({ place: placeOf(words) }) : words;
  }
  const parentWords = wordsTo(last);
  if (!Array.isArray(parentWords)) return parentWords;
  const seg = decoded[last] as string;
  const c = checkName(seg);
  const w = wordAt(last, seg, step);
  if (c.status !== "VALID" && typeof w !== "string")
    return {
      status: "INVALID",
      rule: "bad-name",
      segment: last,
      detail: c.status === "INVALID" ? c.rule : c.status,
    };
  const parent = address || parentWords.length > 0 ? placeOf(parentWords) : null;
  return ok({
    ...(c.status === "VALID" ? { name: { parent, name: c.text } } : {}),
    ...(typeof w === "string" ? { place: placeOf([...parentWords, w]) } : {}),
  });
}

/** A home path (first segment an address) or a topic path (anything else not starting with `~`). */
function parsePlace(
  wire: string[],
  slash: boolean,
  lens: SuggestedLens | undefined,
  shape: LinkShape,
  o: ParseLinkOpts,
): LinkParse {
  const decoded = decodeSegments(wire, 0);
  if (!Array.isArray(decoded)) return decoded;
  const first = decoded[0] as string;
  if (HOME_SEGMENT.test(first)) {
    const names = checkNames(decoded.slice(1), 1);
    if (!Array.isArray(names)) return names;
    const target: HomeLink = {
      kind: "home",
      address: first.toLowerCase() as Address, // 0X… becomes 0x…
      names,
      // A slash after a name says the name is a folder; after the bare address it says nothing (a home is one).
      ...(slash && names.length > 0 ? { trailingSlash: true as const } : {}),
      ...(lens ? { suggested: lens } : {}),
    };
    return { status: "OK", target, canonical: link(target, shape) };
  }
  const step = o.fold === null ? undefined : (o.fold ?? foldWord);
  const words: string[] = [];
  for (const [i, seg] of decoded.entries()) {
    // Grammar only (fold: null): the typed text is not a word yet, and what the chain refuses in it depends on the
    // fold (one may remove a bidi control or a joiner), so only the fold-independent rules apply; every read and
    // planner folds and checks the word in full before it becomes an id.
    const w = wordAt(i, seg, step);
    if (typeof w !== "string") return w;
    if (step) words.push(w);
  }
  const target: TopicLink = {
    kind: "topic",
    segments: decoded,
    ...(step ? { words } : {}),
    ...(lens ? { suggested: lens } : {}),
  };
  const canonical = step
    ? link(target, shape)
    : joinShape(decoded.map((x) => wireSegment(utf8Encode(x))).join("/"), lensSegment(lens), shape);
  return { status: "OK", target, canonical };
}

// ---- the realm part of a route (naming review §6)
//
//   #/r/<alias>/<link>                      an app-configured alias (sepolia, local-1): the app resolves it
//   #/r/eip155:<chainId>/0x<ledger>/<link>  the full form, always accepted: chain id + the deployment's ledger proxy
//
// One ledger is one Realm (the realm id derives from genesis chain, ledger and salt), so no realm id is needed.

export interface RealmRef {
  chainId: number;
  ledger: Address;
}

export type RealmSplit =
  /** The full form. `rest` is what follows it (the link), `canonical` the realm part in canonical form. */
  | { status: "FULL"; realm: RealmRef; canonical: string; rest: string }
  /** An alias the app resolves from its own configuration. */
  | { status: "ALIAS"; alias: string; rest: string }
  | { status: "INVALID"; rule: RealmRule };

export type RealmRule =
  | "empty"
  | "bad-escape"
  | "unsupported-namespace"
  | "bad-chain-id"
  | "bad-ledger"
  | "bad-alias";

const CHAIN_ID = /^[1-9][0-9]{0,15}$/;
const ALIAS = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** The full realm form for a deployment: `eip155:<chainId>/0x<ledger, lowercase>`. */
export function formatRealm(realm: RealmRef): string {
  if (!Number.isSafeInteger(realm.chainId) || realm.chainId <= 0)
    throw misuse("formatRealm: chainId must be a positive integer");
  if (!ADDRESS.test(realm.ledger)) throw misuse("formatRealm: ledger must be a 20-byte address");
  return `eip155:${realm.chainId}/${realm.ledger.toLowerCase()}`;
}

/**
 * Split the realm off the front of a route path (what follows `#/r/`). The full form spans two segments; an alias
 * is one. Aliases are lowercase letters, digits and hyphens; a colon always means a chain namespace, and only
 * `eip155` is supported.
 */
export function splitRealm(path: string): RealmSplit {
  const raw = path.startsWith("/") ? path.slice(1) : path;
  const at = (i: number) => {
    let n = -1;
    for (let k = 0; k < i; k++) {
      n = raw.indexOf("/", n + 1);
      if (n < 0) return raw.length;
    }
    return n;
  };
  const firstEnd = at(1);
  const first = decodeOnce(raw.slice(0, firstEnd));
  if (first === null) return { status: "INVALID", rule: "bad-escape" };
  if (first === "") return { status: "INVALID", rule: "empty" };
  const after = (end: number) => (end < raw.length ? raw.slice(end + 1) : "");
  if (!first.includes(":")) {
    if (!ALIAS.test(first)) return { status: "INVALID", rule: "bad-alias" };
    return { status: "ALIAS", alias: first, rest: after(firstEnd) };
  }
  const [ns, id] = first.split(/:(.*)/s, 2) as [string, string];
  if (ns !== "eip155") return { status: "INVALID", rule: "unsupported-namespace" };
  if (!CHAIN_ID.test(id) || !Number.isSafeInteger(Number(id)))
    return { status: "INVALID", rule: "bad-chain-id" };
  const secondEnd = at(2);
  const ledger = decodeOnce(raw.slice(firstEnd + 1, secondEnd));
  if (ledger === null) return { status: "INVALID", rule: "bad-escape" };
  if (firstEnd >= raw.length || !ADDRESS.test(ledger))
    return { status: "INVALID", rule: "bad-ledger" };
  const realm: RealmRef = { chainId: Number(id), ledger: ledger.toLowerCase() as Address };
  return { status: "FULL", realm, canonical: formatRealm(realm), rest: after(secondEnd) };
}
