// SPDX-License-Identifier: MIT
// Folder marks against the contracts' own vectors (test/vectors/folder-marks.json, contracts cb35766): the purpose
// word, the root, the number's bit, every mark's ids and the child check, computed by the SDK's own helpers.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Hex, PrincipalId } from "../src/core/hex.ts";
import { bindingKey, positionKey, scopeKey } from "../src/protocol/keys.ts";
import {
  PINNED_BIT,
  ROOT_PLACE,
  ROOT_PLACE_WORD,
  SUBFOLDER,
  SUBFOLDER_WORD,
} from "../src/tags/subfolders.ts";
import { childId, pathId, type TopicTypes, wordPageId } from "../src/tags/topics.ts";

const v = JSON.parse(
  readFileSync(
    join(import.meta.dirname, "../../../protocol-inputs/contracts/test/vectors/folder-marks.json"),
    "utf8",
  ),
);
// The vectors' own Type ids: place ids are hashes of them, so the SDK's helpers must give the vectors' ids from them.
const t: TopicTypes = {
  word: v.typeIds["topic-word/1"],
  path: v.typeIds["topic/1"],
  text: "0x" as Hex,
};
const place = (path: string): Hex => {
  const words = path.split("/").filter((w) => w.length > 0);
  return words.length === 0 ? ROOT_PLACE : pathId(t, words);
};

describe("folder marks: the vectors", () => {
  it("are the schema this SDK reads", () => {
    expect(v.schema).toBe("efs/vectors/folder-marks/1");
  });

  it("the purpose word and the root, named once", () => {
    expect(v.purpose).toMatchObject({ name: SUBFOLDER_WORD, id: SUBFOLDER });
    expect(v.root).toMatchObject({ name: ROOT_PLACE_WORD, id: ROOT_PLACE });
    // Not an address's home: its top 96 bits are not zero.
    expect(ROOT_PLACE.slice(2, 26)).not.toBe("0".repeat(24));
    expect(v.number.pinnedBit).toBe(PINNED_BIT);
  });

  it("every mark: the parent and child places, the position, the author's head and list keys", () => {
    expect(v.marks.length).toBeGreaterThan(0);
    for (const m of v.marks) {
      expect(place(m.parentPath)).toBe(m.parent);
      expect(place(m.path)).toBe(m.child);
      expect(m.atRoot).toBe(m.parent === ROOT_PLACE);
      expect(positionKey(SUBFOLDER, m.parent, m.child)).toBe(m.position);
      expect(bindingKey(v.author as PrincipalId, m.position)).toBe(m.authorBinding);
      expect(scopeKey(v.author as PrincipalId, SUBFOLDER, m.parent)).toBe(m.authorScope);
      // The child is the parent's child by its word: the root's children are word pages.
      expect(m.atRoot ? wordPageId(t, m.word) : childId(t, m.parent, m.word)).toBe(m.child);
    }
  });

  it("the child check, by id", () => {
    for (const c of v.childCheck.cases) {
      expect(place(c.parentPath)).toBe(c.parent);
      const words = c.rolePath.split("/").filter((w: string) => w.length > 0);
      expect(pathId(t, words)).toBe(c.role);
      const last = words.at(-1) as string;
      const isChild =
        c.parent === ROOT_PLACE
          ? wordPageId(t, last) === c.role
          : childId(t, c.parent, last) === c.role;
      expect(isChild, c.label).toBe(c.isChild);
    }
  });

  it("the walk's statements: one BIND of strength 0 per level, subject the parent, role and target the child", () => {
    for (const s of v.walk.steps) {
      expect(s.action).toMatchObject({
        kind: 3,
        purpose: SUBFOLDER,
        subject: place(s.in),
        role: place(s.shows),
        target: place(s.shows),
        saltOrStrength: `0x${"0".repeat(64)}`,
      });
    }
    // The walk ends at the root: the last step marks the top-level place in `/`.
    expect(place(v.walk.steps.at(-1).in)).toBe(ROOT_PLACE);
  });
});
