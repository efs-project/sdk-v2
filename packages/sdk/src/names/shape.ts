// SPDX-License-Identifier: MIT
// The link shape (James 2026-12-08, the working form, "fine for now, we can change before finalizing"; PM item 4):
//
//   [~<app>/][@<lens>/]<link>[;<view>][?<params>]
//
// around the link grammar of ./links.ts (an object, path, revision, topic, home or place link). Every part appears
// only when it is needed; the realm comes before all of it (splitRealm). This module is the shape's only home, with
// its own vectors (test/vectors/link-shape.json), so a change to the shape is one change here.
//
//   ~<app>     a leading segment naming the app that opens the link: `~` and an app id (lowercase letters, digits
//              and hyphens, starting with a letter or digit; no length cap). `~efs` is not an app: it starts a system
//              link (`~efs/o/…`, `~efs/v/…`) and keeps its meaning, so `~browser/~efs/o/<id>` is the browser opening
//              an object. `~root` and `~home` are never defined (`reserved-name`). A `~` segment that is not an id, or
//              a second one where the link starts, is `bad-app`; deeper in a link, a name that starts with `~` is a
//              name (files-name/3 allows it until the next contracts release).
//   @<lens>    a leading segment (after the app, if any): the sender's suggested view, one or more principals
//              separated by commas, each a 20-byte address (a key principal) or a 32-byte principal id. It is the
//              author list `?lenses=` carries, and it parses to `suggested` the same way. `?lenses=` and `?lens=` are
//              still read; `link` writes `@`. Two forms at once (`@` and a Lens parameter) is `two-lens-forms`.
//   ;<view>    a suffix on the place, after its last segment (and after its trailing "/", if any): the view that
//              shows it (`humanode/;media`). An id like an app's; it never carries config (no `=`, no `,`).
//   ?<params>  the minor settings, `key=value` or a bare `key`, joined by `&`, kept in order as given (duplicates
//              included); the SDK does not interpret them. Each key and value is percent-decoded once.
//
// `;`, `@` and `~` never start a word, and `;` is refused in every name (files-name/3) and word, so the shape is read
// without knowing the link's kind. A revision link takes an app only (an exact record has no Lens, view or settings).
//
// The Lens a link carries is the SENDER'S SUGGESTION, never the reader's Lens (PM, 2026-12-08, after the Codex
// designers' check; lens-spec §8.3, critic AV-1):
//   - The app previews it (a banner) and the reader decides; `acceptSuggestedLens` is the one explicit step that
//     turns it into a Lens. No SDK read takes a `suggested` value as a Lens.
//   - No SDK call writes a suggested Lens to storage, and nothing a parse returns invites saving it.
//   - It never feeds the settings read for system settings (lens list, OS maintainer).
//   - A parse is a pure function of the string: it is the same whether or not the caller keeps the suggestion, so
//     no read can differ by that choice before the reader decides.
//   - Its scope is the client's to keep (the linked place and below, this session): the parse gives the place
//     (`target`) beside the suggestion, which is all it needs to tell.
// A link carries no point in time: the shape has no time part, and the SDK reads no param as one. If a link ever
// names both a time and a place that conflict, that is an error, never a pick.
import { misuse } from "../core/errors.js";

/** The parts of a link around its target, as parsed: each present only when the link has it. */
export interface LinkShape {
  /** The app that opens the link (`~browser`). */
  app?: string;
  /** The view that shows the place (`;media`). */
  view?: string;
  /** The minor settings, in order (`?sort=new&compact` → [{ key: "sort", value: "new" }, { key: "compact" }]). */
  params?: readonly LinkParam[];
}
export interface LinkParam {
  key: string;
  /** Absent for a bare key (`?compact`). */
  value?: string;
}

/** An app or view id: lowercase letters, digits and hyphens, starting with a letter or digit. No length cap: a link
 * is as long as its carrier allows, and the SDK has no reason to refuse a longer id. */
const SHAPE_ID = /^[a-z0-9][a-z0-9-]*$/;
/** `~` segments that are never an app: `~efs` starts a system link; `~root` and `~home` are never defined. */
const NOT_APPS: ReadonlySet<string> = new Set(["efs", "root", "home"]);

/** Why a link's shape is refused (each also a LinkRule). */
export type ShapeRule =
  | "empty"
  | "empty-segment"
  | "bad-escape"
  | "reserved-name"
  | "bad-app"
  | "bad-view"
  | "two-lens-forms"
  | "unsupported-parameter";

/** @internal A link split from its shape: the shape's parts, and the link itself as wire segments. */
export interface ShapeSplit {
  ok: true;
  app?: string;
  /** The Lens text (decoded once) and the form that carried it. */
  lens?: { text: string; form: "@" | "query" };
  view?: string;
  params: LinkParam[];
  /** The link's own segments (wire form, not decoded), after the app and Lens segments. */
  wire: string[];
  /** The link ended with "/" (before its view). */
  slash: boolean;
  /** How many leading segments the shape took: a refusal's `segment` in `wire` is this many more in the link. */
  offset: number;
}

/** Decode %HH escapes once. Null when an escape is malformed or not UTF-8. */
export function decodeOnce(s: string): string | null {
  if (!s.includes("%")) return s;
  if (/%(?![0-9a-fA-F]{2})/.test(s)) return null;
  try {
    return decodeURIComponent(s);
  } catch {
    return null;
  }
}

/** A Lens parameter's key, in any case. */
const LENS_KEY = /^lens(?:es)?$/i;

/**
 * @internal Split a link (no leading "/", no fragment) into its shape and its own segments, or the rule it breaks.
 * Segments are split before decoding, so an escaped `%2F`, `%3B` or `%40` is never a delimiter of the shape.
 */
export function splitShape(
  raw: string,
): ShapeSplit | { ok: false; rule: ShapeRule; segment?: number } {
  const q = raw.indexOf("?");
  let path = q < 0 ? raw : raw.slice(0, q);
  const query = q < 0 ? undefined : raw.slice(q + 1);
  // ;view: one, at the very end of the path.
  let view: string | undefined;
  const v = path.indexOf(";");
  if (v >= 0) {
    view = path.slice(v + 1);
    path = path.slice(0, v);
    if (!SHAPE_ID.test(view)) return { ok: false, rule: "bad-view" };
  }
  if (path === "") return { ok: false, rule: "empty" };
  const wire = path.split("/");
  const slash = wire.length > 1 && wire[wire.length - 1] === "";
  if (slash) wire.pop(); // one trailing "/" is ignored (in the shared-path grammar it says "a sub-path")
  if (wire.some((x) => x === "")) return { ok: false, rule: "empty-segment" };
  // ~app, then @lens, each at most once and only in front.
  let offset = 0;
  let app: string | undefined;
  let lens: ShapeSplit["lens"];
  const text = (i: number) => decodeOnce(wire[i] as string);
  const first = text(0);
  if (first === null) return { ok: false, rule: "bad-escape", segment: 0 };
  if (first.startsWith("~") && first !== "~efs") {
    const id = first.slice(1);
    if (id === "" || NOT_APPS.has(id)) return { ok: false, rule: "reserved-name", segment: 0 };
    if (!SHAPE_ID.test(id)) return { ok: false, rule: "bad-app", segment: 0 };
    app = id;
    offset = 1;
  }
  const at = offset < wire.length ? text(offset) : "";
  if (at === null) return { ok: false, rule: "bad-escape", segment: offset };
  if (at.startsWith("@")) {
    lens = { text: at.slice(1), form: "@" };
    offset++;
  }
  if (offset >= wire.length) return { ok: false, rule: "empty" };
  const next = text(offset);
  if (next === null) return { ok: false, rule: "bad-escape", segment: offset };
  // A second app, or an app after the Lens: the app comes first, once.
  if (next.startsWith("~") && next !== "~efs" && next.length > 1)
    return { ok: false, rule: "bad-app", segment: offset };
  // ?params: `key=value` or `key`, by `&`, in order; one Lens parameter at most, and never beside `@`.
  const params: LinkParam[] = [];
  if (query !== undefined) {
    for (const piece of query.split("&")) {
      const eq = piece.indexOf("=");
      const key = decodeOnce(eq < 0 ? piece : piece.slice(0, eq));
      const value = eq < 0 ? undefined : decodeOnce(piece.slice(eq + 1));
      if (key === null || value === null) return { ok: false, rule: "bad-escape" };
      if (key === "") return { ok: false, rule: "unsupported-parameter" };
      // A Lens key in another case (`?Lenses=`) is refused, never kept as a param: kept, it would drop the sender's
      // suggestion without a word.
      if (LENS_KEY.test(key) && key !== "lens" && key !== "lenses")
        return { ok: false, rule: "unsupported-parameter" };
      if (key === "lens" || key === "lenses") {
        if (lens?.form === "@") return { ok: false, rule: "two-lens-forms" };
        if (lens || value === undefined) return { ok: false, rule: "unsupported-parameter" };
        lens = { text: value, form: "query" };
      } else params.push(value === undefined ? { key } : { key, value });
    }
  }
  return {
    ok: true,
    ...(app ? { app } : {}),
    ...(lens ? { lens } : {}),
    ...(view ? { view } : {}),
    params,
    wire: wire.slice(offset),
    slash,
    offset,
  };
}

/** One query component in the canonical form: RFC 3986 percent-encoding, uppercase %HH. */
const component = (s: string): string =>
  encodeURIComponent(s).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );

/**
 * @internal A link in the canonical shape: the app, the Lens segment (already in its wire form, "" for none), the
 * link itself, the view, the params. MISUSE for an app or view that is not an id, or a param with an empty key.
 */
export function joinShape(link: string, lensSegment: string, shape: LinkShape = {}): string {
  if (shape.app !== undefined && (!SHAPE_ID.test(shape.app) || NOT_APPS.has(shape.app)))
    throw misuse(
      "link: an app is an id of lowercase letters, digits and hyphens (not efs, root or home)",
    );
  if (shape.view !== undefined && !SHAPE_ID.test(shape.view))
    throw misuse("link: a view is an id of lowercase letters, digits and hyphens");
  const params = shape.params ?? [];
  for (const p of params)
    if (typeof p?.key !== "string" || p.key === "" || LENS_KEY.test(p.key))
      throw misuse("link: a param has a key, and the Lens is the suggested view, never a param");
  const head = [
    ...(shape.app !== undefined ? [`~${shape.app}`] : []),
    ...(lensSegment ? [`@${lensSegment}`] : []),
  ];
  const query = params
    .map((p) =>
      p.value === undefined ? component(p.key) : `${component(p.key)}=${component(p.value)}`,
    )
    .join("&");
  return (
    [...head, link].join("/") +
    (shape.view !== undefined ? `;${shape.view}` : "") +
    (query ? `?${query}` : "")
  );
}
