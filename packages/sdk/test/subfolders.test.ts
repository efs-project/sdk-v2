// SPDX-License-Identifier: MIT
// Folder marks against the contracts' own vectors (test/vectors/folder-marks.json, contracts cb35766): the purpose
// word, the root, the number's bit, every mark's ids and the child check, computed by the SDK's own helpers.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ACTION } from "../src/actions/types.ts";
import type { Hex, PrincipalId } from "../src/core/hex.ts";
import { bindingKey, positionKey, scopeKey } from "../src/protocol/keys.ts";
import { markAction, markRow, notThisAction, unmarkAction } from "../src/tags/marks.ts";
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

describe("folder marks: the writers' statements and rows, against the vectors", () => {
  type Raw = Record<
    "kind" | "purpose" | "subject" | "role" | "target" | "expectedRevision" | "saltOrStrength",
    unknown
  >;
  const norm = (a: Raw) => ({
    kind: Number(a.kind),
    purpose: String(a.purpose).toLowerCase(),
    subject: String(a.subject).toLowerCase(),
    role: String(a.role).toLowerCase(),
    target: String(a.target).toLowerCase(),
    expectedRevision: BigInt(a.expectedRevision as string),
    saltOrStrength: String(a.saltOrStrength).toLowerCase(),
  });

  it("each statement is the SDK's own builder's", () => {
    expect(v.statements).toHaveLength(5);
    for (const s of v.statements) {
      const a = s.action;
      const rev = BigInt(a.expectedRevision);
      const strength = Number(BigInt(a.saltOrStrength));
      const mine =
        a.kind === ACTION.BIND
          ? markAction(a.subject, a.role, rev, strength)
          : a.kind === ACTION.UNBIND
            ? notThisAction(a.subject, a.role, rev)
            : unmarkAction(a.subject, a.role, rev);
      expect(norm(mine as never), s.label).toEqual(norm(a));
    }
  });

  it("each statement is priced by the vectors' row, from the head it writes", () => {
    const heads: Record<string, { state: number; targetKind: number }[]> = {
      "never set": [{ state: 0, targetKind: 0 }],
      yes: [{ state: 1, targetKind: 1 }],
      "released or not-this, was yes once": [
        { state: 3, targetKind: 1 },
        { state: 2, targetKind: 1 },
      ],
      "not-this, never yes": [{ state: 2, targetKind: 0 }],
    };
    // Each row's statement, by its kind: the vectors name them in words.
    const kinds: Record<string, number> = {
      "a first yes (the walk, New folder)": ACTION.BIND,
      "a change of number (pin, unpin)": ACTION.BIND,
      "not this on a yes": ACTION.UNBIND,
      "release of a yes (the cascade)": ACTION.RELEASE,
      "yes again after a release, or after a not-this that followed a yes": ACTION.BIND,
      "a first not-this": ACTION.UNBIND,
      "yes after a first not-this": ACTION.BIND,
      "release of a first not-this": ACTION.RELEASE,
    };
    const kindOf = (statement: string) => {
      const k = kinds[statement];
      if (k === undefined) throw new Error(`a pricing row this test does not know: ${statement}`);
      return k;
    };
    expect(v.pricing.rows).toHaveLength(8);
    for (const r of v.pricing.rows) {
      const hs = heads[r.headBefore];
      expect(hs, r.headBefore).toBeDefined();
      for (const h of hs ?? []) {
        expect(markRow(kindOf(r.statement), h), r.statement).toEqual({
          row: r.row,
          first: r.first,
        });
        // a first statement's row by where it is: under the root, and after another author (efs-gas-model/4)
        const at = r as { atRoot?: string; secondAuthor?: string; secondAuthorAtRoot?: string };
        if (r.first) {
          expect(markRow(kindOf(r.statement), h, { atRoot: true }).row).toBe(at.atRoot);
          expect(markRow(kindOf(r.statement), h, { secondAuthor: true }).row).toBe(at.secondAuthor);
          expect(markRow(kindOf(r.statement), h, { atRoot: true, secondAuthor: true }).row).toBe(
            at.secondAuthorAtRoot,
          );
        } else expect(at.atRoot).toBeUndefined();
      }
    }
  });

  it("a strength outside 0..65,535 is MISUSE", () => {
    expect(() => markAction(ROOT_PLACE, ROOT_PLACE, 0n, 65536)).toThrow(/0..65,535/);
    expect(() => markAction(ROOT_PLACE, ROOT_PLACE, 0n, -1)).toThrow(/0..65,535/);
  });
});
