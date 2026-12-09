// SPDX-License-Identifier: MIT
// The shapes the files reads and planners take (FileRef, RevisionRef, OpenedFile), checked at each public entry before
// anything is read. A wrong shape is MISUSE with a sentence saying what was expected and what was passed, never a
// TypeError from inside a read. The common slips get a hint: a bare id where a ref goes, an open result where its
// `file` goes, an opened file where its revision goes.
import { misuse } from "../core/errors.js";
import { isWord, lower, type RecordId, type SubjectId } from "../core/hex.js";
import type { FileRef, OpenedFile, RevisionRef } from "./bytes.js";

const fileOk = (x: unknown): x is FileRef =>
  (x as FileRef | null)?.kind === "file" && isWord((x as FileRef).subject);
const revisionOk = (x: unknown): x is RevisionRef => {
  const r = x as RevisionRef | null;
  return r?.kind === "revision" && isWord(r.recordId) && (r.file === undefined || isWord(r.file));
};
const openedOk = (x: unknown): x is OpenedFile => {
  const f = x as OpenedFile | null;
  return (
    f !== null &&
    typeof f === "object" &&
    isWord(f.file) &&
    isWord(f.revision) &&
    typeof f.size === "bigint" &&
    isWord(f.sha256) &&
    typeof f.layout === "string" &&
    Array.isArray(f.locations)
  );
};

type Seen = "id" | "OpenResult" | "OpenedFile" | "FileRef" | "RevisionRef" | "other";

/** What the caller passed: its kind (a well-formed one only), and a few words for the sentence. */
function seen(x: unknown): { kind: Seen; words: string } {
  if (x === undefined || x === null) return { kind: "other", words: String(x) };
  if (typeof x === "string")
    return isWord(x)
      ? { kind: "id", words: "a bare 32-byte id" }
      : { kind: "other", words: "a string" };
  if (typeof x !== "object") return { kind: "other", words: `a ${typeof x}` };
  const kind = (x as { kind?: unknown }).kind;
  if (kind === "efs.open") return { kind: "OpenResult", words: "an OpenResult" };
  if (kind === "file")
    return fileOk(x)
      ? { kind: "FileRef", words: "a FileRef" }
      : { kind: "other", words: "a FileRef whose subject is not 32 bytes of hex" };
  if (kind === "revision")
    return revisionOk(x)
      ? { kind: "RevisionRef", words: "a RevisionRef" }
      : { kind: "other", words: "a RevisionRef whose recordId or file is not 32 bytes of hex" };
  if (openedOk(x)) return { kind: "OpenedFile", words: "an OpenedFile" };
  return { kind: "other", words: "an object of another shape" };
}

const FILE_HINT: Partial<Record<Seen, string>> = {
  id: "; a bare subject id goes in as { kind: 'file', subject: id }",
  OpenedFile: "; an opened file's is { kind: 'file', subject: opened.file }",
  OpenResult: "; an open result's is { kind: 'file', subject: result.file.file }",
  RevisionRef: "; a revision's file is { kind: 'file', subject: ref.file }",
};
const REVISION_HINT: Partial<Record<Seen, string>> = {
  id: "; revisionOf(opened) makes one from an OpenedFile, or write { kind: 'revision', recordId: id, file }",
  OpenResult: "; revisionOf(result.file) makes one once result.status is 'PRESENT'",
  FileRef: "; a FileRef names the file, not a revision: open it, then revisionOf(result.file)",
};
const OPEN_FIRST = "; open it first (openFile), then pass result.file";
const OPENED_HINT: Partial<Record<Seen, string>> = {
  OpenResult: "; pass result.file once result.status is 'PRESENT'",
  FileRef: OPEN_FIRST,
  RevisionRef: OPEN_FIRST,
  id: OPEN_FIRST,
};

/** @internal A FileRef argument's subject (lowercase), or MISUSE naming the argument `name`. */
export function fileRefOf(x: unknown, name: string): SubjectId {
  if (fileOk(x)) return lower(x.subject) as SubjectId;
  const s = seen(x);
  throw misuse(
    `${name} is a FileRef { kind: 'file', subject } (got ${s.words})${FILE_HINT[s.kind] ?? ""}`,
  );
}

/** @internal A RevisionRef argument, lowercased, or MISUSE naming the argument `name`. */
export function revisionRefOf(x: unknown, name: string): { recordId: RecordId; file?: SubjectId } {
  if (revisionOk(x))
    return {
      recordId: lower(x.recordId) as RecordId,
      ...(x.file !== undefined ? { file: lower(x.file) as SubjectId } : {}),
    };
  const s = seen(x);
  throw misuse(
    `${name} is a RevisionRef { kind: 'revision', recordId, file } (got ${s.words})${
      REVISION_HINT[s.kind] ?? "; revisionOf(opened) makes one from an OpenedFile"
    }`,
  );
}

/** @internal openFile's target, lowercased: a FileRef or a RevisionRef, or MISUSE. */
export function openTargetOf(
  x: unknown,
):
  | { kind: "file"; subject: SubjectId }
  | { kind: "revision"; recordId: RecordId; file?: SubjectId } {
  const kind = (x as { kind?: unknown } | null)?.kind;
  if ((x as { suggested?: unknown } | null)?.suggested !== undefined)
    throw misuse(
      "target: carries a link's suggested view, which openFile would drop: pass { lens: acceptSuggestedLens(link.suggested) } if the reader accepts it, and a FileRef without it",
    );
  if (kind === "file") return { kind, subject: fileRefOf(x, "target") };
  if (kind === "revision") return { kind, ...revisionRefOf(x, "target") };
  const s = seen(x);
  const hint =
    s.kind === "id"
      ? "; a bare id goes in as { kind: 'file', subject: id } or { kind: 'revision', recordId: id }"
      : s.kind === "OpenedFile" || s.kind === "OpenResult"
        ? "; that file is open already (revisionOf(opened) opens the same revision again)"
        : "";
  throw misuse(
    `target is a FileRef { kind: 'file', subject } or a RevisionRef { kind: 'revision', recordId, file } (got ${s.words})${hint}`,
  );
}

/** @internal An OpenedFile argument, or MISUSE naming the argument `name`. */
export function openedOf(x: unknown, name: string): OpenedFile {
  if (openedOk(x)) return x;
  const s = seen(x);
  throw misuse(
    `${name} is an OpenedFile, the \`file\` of an open result whose status is 'PRESENT' (got ${s.words})${
      OPENED_HINT[s.kind] ?? ""
    }`,
  );
}

/**
 * The RevisionRef of an opened file's revision: what planEditFile takes as `base` and revisionHistory as `from`, and
 * what openFile opens to read that exact revision again. Pass the OpenedFile (an open result's `file`), not the
 * result itself: anything else is MISUSE.
 */
export function revisionOf(file: OpenedFile): RevisionRef {
  const f = openedOf(file, "file");
  return { kind: "revision", recordId: lower(f.revision), file: lower(f.file) };
}
