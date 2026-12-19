// SPDX-License-Identifier: MIT
// LensInput (api-0.1: a Lens, an array of addresses or principal ids, or "default"), PM ruling 2026-12-05: every
// LensInput taker accepts an array as efs.lens.from reads one, and any other shape is MISUSE naming the argument,
// before any request goes out. Before this, an array or a wrong shape reached `.principals` and failed with a
// TypeError, or read with no principals.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { FetchLike } from "../src/chain/rpc.ts";
import { createEfs, type Lens, resolveLens } from "../src/client.ts";
import { EfsFault } from "../src/core/errors.ts";
import type { Address, Hex, PrincipalId } from "../src/core/hex.ts";
import { openFile } from "../src/files/bytes.ts";
import { planEditFile } from "../src/files/edit.ts";
import {
  planCreateFile,
  planCreateFolder,
  planFolderEntry,
  planHideEntries,
  planLinkEntries,
  planLoneHide,
  planMoveEntries,
  planOtherEntry,
  planRemoveEntries,
  planRestoreEntries,
  planUnhideEntries,
} from "../src/files/entries.ts";
import { folderNames } from "../src/files/foldernames.ts";
import {
  listFolder,
  lookupEntry,
  openHome,
  openObject,
  openPath,
  resolvePath,
} from "../src/files/folders.ts";
import { readPath } from "../src/files/read.ts";
import { planReadme } from "../src/files/readme.ts";
import { fileVersions } from "../src/files/versions.ts";
import { tagAt } from "../src/tags/at.ts";
import { fileNames } from "../src/tags/filenames.ts";
import { lensTagsOf } from "../src/tags/lenstags.ts";
import { topicItemsMerged } from "../src/tags/merged.ts";
import { labelOf, topicName } from "../src/tags/names.ts";
import { topicItems } from "../src/tags/read.ts";
import { topicBroader, topicSynonyms } from "../src/tags/synonyms.ts";
import { planner } from "./planner-writer.ts";

const deployment = JSON.parse(
  readFileSync(join(import.meta.dirname, "../fixtures/rpc/deployment.json"), "utf8"),
) as unknown;
let requests = 0;
const fetch: FetchLike = async () => {
  requests++;
  throw new Error("no network in this test");
};
const efs = createEfs({ rpcs: ["http://127.0.0.1:9/"], deployment, fetch });
const pid = (n: number) => `0x${"0".repeat(24)}${String(n).repeat(40)}` as PrincipalId;
const addr = (n: number) => `0x${String(n).repeat(40)}` as Address;
const W = `0x${"ab".repeat(32)}` as Hex;
const writer = planner({ principal: pid(1) });
const file = { kind: "file" as const, subject: W as never };
const folder = { kind: "folder" as const, directory: W as never };

const misuse = (e: unknown) => e instanceof EfsFault && e.code === "MISUSE";

describe("resolveLens", () => {
  const def: Lens = { principals: [pid(9)] };

  it('undefined and "default" are the default Lens', () => {
    expect(resolveLens(undefined, def)).toBe(def);
    expect(resolveLens("default", def)).toBe(def);
  });

  it("an array is read as efs.lens.from reads it: addresses as key principals, ids lower-cased, each once", () => {
    const mixed = [addr(1), pid(2).toUpperCase().replace("0X", "0x"), pid(2), addr(1)];
    expect(resolveLens(mixed, def)).toEqual(efs.lens.from(mixed as never));
    expect(resolveLens(mixed, def).principals).toEqual([efs.lens.principalOf(addr(1)), pid(2)]);
    // An empty list is no one, never everyone (PM ruling 2, 2026-12-11): only the token is.
    expect(resolveLens([], def)).toEqual({ principals: [] });
  });

  it("a Lens of principal ids is returned as it is", () => {
    const l: Lens = { principals: [pid(3)] };
    expect(resolveLens(l, def)).toBe(l);
  });

  it("any other shape is MISUSE naming the argument and, for an entry, its index", () => {
    const cases: [unknown, RegExp][] = [
      [42, /^lens is not a Lens, an array of addresses or principal ids, or "default"/],
      ["mine", /^lens is not a Lens/],
      [null, /^lens is not a Lens/],
      [{}, /^lens is not a Lens/],
      [{ principals: "x" }, /^lens is not a Lens/],
      [[addr(1), "0xbad"], /^lens\[1\] is not an address or principal id/],
      [[42], /^lens\[0\] is not an address or principal id/],
      [{ principals: [pid(1), addr(2)] }, /^lens\.principals\[1\] is not a principal id/],
    ];
    for (const [input, message] of cases) {
      let caught: unknown;
      try {
        resolveLens(input, def);
      } catch (e) {
        caught = e;
      }
      expect(misuse(caught), String(input)).toBe(true);
      expect((caught as Error).message).toMatch(message);
    }
    expect(() => resolveLens(42, def, "base")).toThrow(/^base is not a Lens/);
  });
});

describe("efs.lens.mineFirst and place take a LensInput base", () => {
  it("an array base reads as efs.lens.from; a wrong base is MISUSE naming base", () => {
    expect(efs.lens.mineFirst(pid(1), [addr(2)]).principals).toEqual([
      pid(1),
      efs.lens.principalOf(addr(2)),
    ]);
    expect(efs.lens.place({ reader: pid(1), base: [pid(3)] }).principals).toEqual([pid(1), pid(3)]);
    expect(() => efs.lens.mineFirst(pid(1), 42 as never)).toThrow(/^base is not a Lens/);
    expect(() => efs.lens.place({ reader: pid(1), base: ["0xbad"] as never })).toThrow(
      /^base\[0\] is not/,
    );
  });
});

describe("every LensInput taker: a wrong shape is MISUSE before any request", () => {
  const takers: Record<string, (lens: unknown) => unknown> = {
    openFile: (lens) => openFile(efs, file, { lens } as never),
    openObject: (lens) => openObject(efs, W, { lens } as never),
    listFolder: (lens) => listFolder(efs, folder, { lens } as never),
    readPath: (lens) => readPath(efs, ["a"], { from: folder, lens } as never),
    fileVersions: (lens) => fileVersions(efs, file, { lens } as never),
    folderNames: (lens) => folderNames(efs, [{ folder: W as never }], { lens } as never),
    fileNames: (lens) => fileNames(efs, [{ file: W }], { lens } as never),
    tagAt: (lens) => tagAt(efs, ["a"], W, { lens } as never),
    topicItems: (lens) => topicItems(efs, ["a"], { lens } as never),
    topicItemsMerged: (lens) => topicItemsMerged(efs, ["a"], { lens } as never),
    topicSynonyms: (lens) => topicSynonyms(efs, ["a"], { lens } as never),
    topicBroader: (lens) => topicBroader(efs, ["a"], { lens } as never),
    lensTagsOf: (lens) => lensTagsOf(efs, W, { lens } as never),
    labelOf: (lens) => labelOf(efs, ["a"], { lens } as never),
    topicName: (lens) => topicName(efs, ["a"], { lens } as never),
    planEditFile: (lens) =>
      planEditFile(efs, writer, {
        file,
        base: { kind: "revision", recordId: W },
        content: new Uint8Array([1]),
        lens,
      } as never),
    planCreateFile: (lens) =>
      planCreateFile(efs, writer, {
        folder,
        name: "a",
        content: new Uint8Array([1]),
        lens,
      } as never),
    planCreateFolder: (lens) => planCreateFolder(efs, writer, { folder, name: "a", lens } as never),
    planMoveEntries: (lens) =>
      planMoveEntries(efs, writer, {
        moves: [{ from: { folder, name: "a" }, to: { name: "b" } }],
        lens,
      } as never),
    planRemoveEntries: (lens) =>
      planRemoveEntries(efs, writer, { entries: [{ folder, name: "a" }], lens } as never),
    planRestoreEntries: (lens) =>
      planRestoreEntries(efs, writer, { entries: [{ folder, name: "a" }], lens } as never),
    topicItemsRaw: (lens) => topicItems(efs, ["a"], { view: "raw", lens } as never),
    lookupEntry: (lens) => lookupEntry(efs, { folder, name: "a" }, { lens } as never),
    resolvePath: (lens) => resolvePath(efs, { from: folder, segments: ["a"] }, { lens } as never),
    planHideEntries: (lens) =>
      planHideEntries(efs, writer, { entries: [{ folder, name: "a" }], lens } as never),
    planUnhideEntries: (lens) =>
      planUnhideEntries(efs, writer, { entries: [{ folder, name: "a" }], lens } as never),
    planOtherEntry: (lens) => planOtherEntry(efs, writer, { folder, name: "a", lens } as never),
    planFolderEntry: (lens) =>
      planFolderEntry(efs, writer, { folder, name: "a", target: folder, lens } as never),
    planLoneHide: (lens) => planLoneHide(efs, writer, { folder, name: "a", lens } as never),
    planLinkEntries: (lens) =>
      planLinkEntries(efs, writer, {
        entries: [{ folder, name: "a", target: file }],
        lens,
      } as never),
    planReadme: (lens) =>
      planReadme(efs, writer, { folder, content: new Uint8Array([1]), lens } as never),
  };

  for (const [name, call] of Object.entries(takers)) {
    it(name, async () => {
      for (const [lens, message] of [
        [42, /lens is not a Lens/],
        [["0xbad"], /lens\[0\] is not an address or principal id/],
        [{ principals: [addr(1)] }, /lens\.principals\[0\] is not a principal id/],
      ] as const) {
        requests = 0;
        let caught: unknown;
        try {
          await call(lens);
        } catch (e) {
          caught = e;
        }
        expect(misuse(caught), `${name}(${JSON.stringify(lens)}): ${String(caught)}`).toBe(true);
        expect((caught as Error).message).toMatch(message);
        expect(requests, `${name} sent requests before refusing`).toBe(0);
      }
    });
  }
});

describe("a base LensInput (openHome, openPath): a wrong shape is MISUSE naming base, before any request", () => {
  const takers: Record<string, (base: unknown) => unknown> = {
    openHome: (base) => openHome(efs, addr(1), { base } as never),
    openPath: (base) =>
      openPath(efs, { kind: "path", folder: W as never, names: ["a"] }, { base } as never),
    openPathHome: (base) =>
      openPath(efs, { kind: "home", address: addr(1), names: ["a"] }, { base } as never),
  };
  for (const [name, call] of Object.entries(takers)) {
    it(name, async () => {
      for (const [base, message] of [
        [42, /^base is not a Lens/],
        [["0xbad"], /^base\[0\] is not an address or principal id/],
      ] as const) {
        requests = 0;
        let caught: unknown;
        try {
          await call(base);
        } catch (e) {
          caught = e;
        }
        expect(misuse(caught), `${name}(${JSON.stringify(base)}): ${String(caught)}`).toBe(true);
        expect((caught as Error).message).toMatch(message);
        expect(requests, `${name} sent requests before refusing`).toBe(0);
      }
    });
  }
});

describe("an array over 64 principals is refused as a Lens of 65 is, never cut to 64", () => {
  const many = Array.from({ length: 65 }, (_, i) => `0x${(i + 1).toString(16).padStart(64, "0")}`);
  for (const [name, call] of [
    ["openFile", () => openFile(efs, file, { lens: many } as never)],
    ["listFolder", () => listFolder(efs, folder, { lens: many } as never)],
    ["topicItems", () => topicItems(efs, ["a"], { lens: many } as never)],
    ["tagAt", () => tagAt(efs, ["a"], W, { lens: many } as never)],
  ] as const) {
    it(name, async () => {
      requests = 0;
      let caught: unknown;
      try {
        await call();
      } catch (e) {
        caught = e;
      }
      expect(misuse(caught), `${name}: ${String(caught)}`).toBe(true);
      expect((caught as Error).message).toMatch(/64/);
      expect(requests).toBe(0);
    });
  }
});
