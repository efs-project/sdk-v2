// SPDX-License-Identifier: MIT
// A folder's README (v1 parity gap #14), a convention, not a ruling: findReadme picks, from a listing's rows, the file
// named exactly README.md, or else the first whose name ASCII-lowercases to readme.md, in listing order. README,
// readme.txt and README.markdown don't count; neither does a folder, or a row that is not a file.
import { describe, expect, it } from "vitest";
import type { Hex, PrincipalId, RecordId, SubjectId } from "../src/core/hex.ts";
import type { EntryKind, FolderRow } from "../src/files/folders.ts";
import { findReadme, README_NAME } from "../src/files/readme.ts";

const word = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hex;
let next = 1;
function row(
  name: string,
  kind: EntryKind = "file",
  target: "file" | "folder" | null = "file",
): FolderRow {
  const n = next++;
  return {
    name,
    position: word(n),
    kind,
    target:
      target === "file"
        ? { kind: "file", subject: word(n) as SubjectId }
        : target === "folder"
          ? { kind: "folder", directory: word(n) as RecordId, owner: word(n) as PrincipalId }
          : null,
    author: word(99) as PrincipalId,
    admission: BigInt(n),
  };
}

describe("findReadme", () => {
  it("README_NAME is README.md", () => {
    expect(README_NAME).toBe("README.md");
  });

  it("the file named exactly README.md wins, wherever it is in the listing", () => {
    const exact = row("README.md");
    expect(findReadme([row("a.txt"), row("readme.md"), row("Readme.md"), exact])).toBe(exact);
  });

  it("with no exact README.md: the first whose name ASCII-lowercases to readme.md, in listing order", () => {
    const first = row("Readme.md");
    expect(findReadme([row("a.txt"), first, row("readme.md"), row("README.MD")])).toBe(first);
  });

  it("README, readme.txt, README.markdown and near names don't count", () => {
    const rows = [
      "README",
      "readme.txt",
      "README.markdown",
      "README.md ",
      " README.md",
      "README.md.txt",
      "READ ME.md",
    ];
    expect(findReadme(rows.map((n) => row(n)))).toBeNull();
    expect(findReadme([])).toBeNull();
  });

  it("a folder, an app's object, or an invalid row named README.md doesn't count", () => {
    expect(
      findReadme([
        row("README.md", "folder", "folder"),
        row("README.md", "other", "file"),
        row("README.md", "invalid", null),
        row("README.md", "file", "folder"),
      ]),
    ).toBeNull();
    const file = row("readme.md");
    expect(findReadme([row("README.md", "folder", "folder"), file])).toBe(file);
  });

  it("names are compared as written: no Unicode folding (fullwidth letters don't count)", () => {
    expect(
      findReadme([row("\uFF32\uFF25\uFF21\uFF24\uFF2D\uFF25.md"), row("README\uFF0Emd")]),
    ).toBeNull();
  });
});
