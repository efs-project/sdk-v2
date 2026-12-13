// SPDX-License-Identifier: MIT
// Reading by path in one call (v1 parity gap #1): resolve the names (resolvePath), open the file (openFile), read its
// bytes (readBytes). Never thrown: the answer names the first step that did not succeed (`stage`) and carries that
// step's own result. readText and readJson decode the verified bytes.
import type { Efs } from "../client.js";
import { misuse, type Reason } from "../core/errors.js";
import type { PrincipalId, RecordId } from "../core/hex.js";
import { utf8DecodeStrict } from "../core/platform.js";
import {
  type ByteGrade,
  type ByteRangeResult,
  type BytesOpts,
  type OpenedFile,
  type OpenResult,
  openFile,
  readBytes,
} from "./bytes.js";
import {
  type ParentRef,
  type PathResolution,
  type ResolvePathOpts,
  resolvePath,
} from "./folders.js";

/** A path: "/a/b.txt" or "a/b.txt" (names split on "/", taken as written), or the names themselves. */
export type PathInput = string | readonly string[];

/** readPath's options: resolvePath's (the Lens, `maxSegments`), readBytes' byte options, and where the path starts. */
export interface ReadPathOpts
  extends ResolvePathOpts,
    Pick<BytesOpts, "maxBytes" | "allowOrigins" | "otherLocations" | "otherLocationsScan"> {
  /** The starting parent (default: the deployment's seeded Directory). Use { kind: "root" } for the shared root. */
  from?: ParentRef;
}

type PathFound = Extract<PathResolution, { status: "PRESENT" }>;

/** What readPath read: VERIFIED bytes, or the first step that did not succeed (`stage`) with that step's result. */
export type PathRead =
  | {
      kind: "efs.read";
      status: "VERIFIED";
      stage: "bytes";
      /** The version came through the everyone token, by an author the Lens does not list (`file.author`). */
      fromEveryone?: true;
      bytes: Uint8Array;
      file: OpenedFile;
      path: PathFound;
      read: ByteRangeResult;
    }
  | {
      kind: "efs.read";
      /** resolvePath's own status, or NOT_A_FILE when the path ends at a folder. */
      status: Exclude<PathResolution["status"], "PRESENT"> | "NOT_A_FILE";
      stage: "path";
      path: PathResolution;
      reason?: Reason;
    }
  | {
      kind: "efs.read";
      /** openFile's own status: the entry names a file whose HEAD does not open under the Lens. */
      status: Exclude<OpenResult["status"], "PRESENT">;
      stage: "open";
      path: PathFound;
      open: OpenResult;
      reason?: Reason;
    }
  | {
      kind: "efs.read";
      /** readBytes' grade: the file opened, its bytes did not verify. */
      status: Exclude<ByteGrade, "VERIFIED">;
      stage: "bytes";
      /** As on VERIFIED. */
      fromEveryone?: true;
      path: PathFound;
      file: OpenedFile;
      read: ByteRangeResult;
      reason?: Reason;
    };

type Verified = Extract<PathRead, { status: "VERIFIED" }>;
type NotRead = Exclude<PathRead, { status: "VERIFIED" }>;
/** Verified bytes that are not UTF-8: never decoded with replacement characters. */
type NotText = Omit<Verified, "status" | "stage"> & { status: "NOT_TEXT"; stage: "decode" };

/** What readText read: VERIFIED with `text`, NOT_TEXT (stage "decode") with the bytes, or readPath's answer. */
export type TextRead = NotRead | NotText | (Verified & { text: string });

/** What readJson read: VERIFIED with `value`, NOT_JSON or NOT_TEXT (stage "decode"), or readPath's answer. */
export type JsonRead =
  | NotRead
  | NotText
  | (Omit<Verified, "status" | "stage"> & { status: "NOT_JSON"; stage: "decode"; text: string })
  | (Verified & { text: string; value: unknown });

function namesOf(path: PathInput): string[] {
  if (
    typeof path !== "string" &&
    !(Array.isArray(path) && path.every((n) => typeof n === "string"))
  )
    throw misuse(
      'a path is a string ("docs/readme.txt") or a list of names (["docs", "readme.txt"])',
    );
  const names =
    typeof path === "string" ? (path.startsWith("/") ? path.slice(1) : path).split("/") : [...path];
  if (names.length === 0 || names.some((n) => n === ""))
    throw misuse('a path names at least one file or folder, and no name is empty ("a//b", "a/")');
  return names;
}

/**
 * Read a file by path in one call: resolvePath from `o.from` (default: the seeded Directory), openFile on what the
 * path names, then readBytes. Never thrown: the answer is VERIFIED with the bytes, or the first step that did not
 * succeed as `stage` ("path", "open" or "bytes") with that step's own status and result. A path that ends at a folder
 * is NOT_A_FILE (stage "path"). A path that is not a string or a list of strings, an empty name ("a//b", a trailing
 * "/") or no names is MISUSE.
 *
 * The Lens: with no `o.lens`, the path is resolved and the file opened under the client's default Lens, exactly as
 * resolvePath and openFile do on their own. readPath adds no default of its own, so when the default changes (an
 * Everyone Lens, for example), it changes there, in one place. The file is opened at a block no older than the one the
 * path was resolved at. When the file's own location fails, the other locations readBytes tries (otherLocations) are
 * ordered by the client's default Lens, as readBytes always orders them, not by `o.lens`.
 *
 * Names are split on "/" and taken as written: no percent-decoding, so a name is exactly the files-name/3 name.
 *
 * A Lens ending with the everyone token: the path as resolvePath walks it (folder steps among folders only), and the
 * version the walk's last step chose (`fromEveryone`, and `open.fromEveryone` at the open stage: the newest save from
 * anyone where the Lens's authors have none), opened at that block. `budget` and `cursor` are the walk's (an UNFINISHED path is stage "path").
 */
export async function readPath(efs: Efs, path: PathInput, o: ReadPathOpts = {}): Promise<PathRead> {
  const segments = namesOf(path);
  const { from, maxBytes, allowOrigins, otherLocations, otherLocationsScan, ...resolveOpts } = o;
  const root = efs.deployment.root;
  const start: ParentRef = from ?? {
    kind: "folder",
    directory: root.directoryRecordId as RecordId,
    owner: root.principalId as PrincipalId,
  };
  const found = await resolvePath(efs, { from: start, segments }, resolveOpts);
  if (found.status !== "PRESENT")
    return {
      kind: "efs.read",
      status: found.status,
      stage: "path",
      path: found,
      ...("reason" in found && found.reason ? { reason: found.reason } : {}),
    };
  if (found.target.kind !== "file")
    return { kind: "efs.read", status: "NOT_A_FILE", stage: "path", path: found };
  // A version the everyone token chose is opened as chosen, at the block the path was read at (the pick is not run
  // twice); any other through openFile, under the same Lens.
  const head = found.entry.selected.head;
  const chosen = head?.fromEveryone ? head : undefined;
  const opened = await openFile(
    efs,
    chosen
      ? { kind: "revision", recordId: chosen.record, file: found.target.subject }
      : found.target,
    {
      ...(o.lens !== undefined ? { lens: o.lens } : {}),
      ...(o.budget !== undefined && !chosen ? { budget: o.budget } : {}),
      ...(o.signal ? { signal: o.signal } : {}),
      atLeast: { blockNumber: found.basis.blockNumber },
    },
  );
  const open =
    chosen && opened.status === "PRESENT"
      ? {
          ...opened,
          fromEveryone: true as const,
          file: { ...opened.file, author: chosen.author ?? null },
        }
      : opened;
  if (open.status !== "PRESENT")
    return {
      kind: "efs.read",
      status: open.status,
      stage: "open",
      path: found,
      open,
      ...(open.reason ? { reason: open.reason } : {}),
    };
  const read = await readBytes(efs, open.file, {
    ...(maxBytes !== undefined ? { maxBytes } : {}),
    ...(allowOrigins ? { allowOrigins } : {}),
    ...(otherLocations !== undefined ? { otherLocations } : {}),
    ...(otherLocationsScan !== undefined ? { otherLocationsScan } : {}),
    ...(o.signal ? { signal: o.signal } : {}),
  });
  if (read.grade !== "VERIFIED" || !read.bytes)
    return {
      kind: "efs.read",
      status: read.grade === "VERIFIED" ? "UNKNOWN" : read.grade,
      stage: "bytes",
      ...(chosen ? { fromEveryone: true as const } : {}),
      path: found,
      file: open.file,
      read,
      ...(read.reason ? { reason: read.reason } : {}),
    };
  return {
    kind: "efs.read",
    status: "VERIFIED",
    stage: "bytes",
    ...(chosen ? { fromEveryone: true as const } : {}),
    bytes: read.bytes,
    file: open.file,
    path: found,
    read,
  };
}

/**
 * readPath, then the bytes as UTF-8 text: VERIFIED with `text`, or NOT_TEXT (stage "decode", with the bytes) when
 * they are not valid UTF-8 (never decoded with replacement characters). One leading byte order mark (EF BB BF) is
 * removed; a second one stays in the text. readPath's other answers are returned as they are.
 */
export async function readText(efs: Efs, path: PathInput, o: ReadPathOpts = {}): Promise<TextRead> {
  const r = await readPath(efs, path, o);
  if (r.status !== "VERIFIED") return r;
  const text = utf8DecodeStrict(r.bytes);
  if (text === undefined) return { ...r, status: "NOT_TEXT", stage: "decode" };
  return { ...r, text };
}

/**
 * readText, then the text as JSON (JSON.parse, after the same removal of one leading byte order mark): VERIFIED with
 * `value`, NOT_JSON (stage "decode", with the text) when it does not parse, or NOT_TEXT when it is not UTF-8.
 */
export async function readJson(efs: Efs, path: PathInput, o: ReadPathOpts = {}): Promise<JsonRead> {
  const r = await readText(efs, path, o);
  if (r.status !== "VERIFIED") return r;
  try {
    return { ...r, value: JSON.parse(r.text) as unknown };
  } catch {
    const { text, ...rest } = r;
    return { ...rest, status: "NOT_JSON", stage: "decode", text };
  }
}
