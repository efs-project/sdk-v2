// SPDX-License-Identifier: MIT
// What each Lens-taking call does with the everyone token in S1 (PM working rulings 2026-12-11), before any request:
//   - NEVER through everyone (rule 4): settings and config, names and labels, properties, hides, anything with an
//     effect (planners, a poll, a link's suggested view). MISUSE.
//   - NOT YET: the reads a later slice makes honour the token (S2 tags and texts, S3a files in a folder, S3b sub-folders,
//     S4 a file at a path). UNKNOWN, reason EVERYONE_NOT_YET ("never" in this SDK), naming the slice: never a Lens-only
//     answer passed off as everyone's.
//   - NO LIST: the chain keeps no all-authors list the read could use (synonyms, LensReader.list). UNKNOWN,
//     UNSUPPORTED_PROFILE "never".
// The same calls with the token's authors alone still read as before (UNKNOWN here only because the RPC is unreachable).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { FetchLike } from "../src/chain/rpc.ts";
import { createEfs, EVERYONE } from "../src/client.ts";
import { EfsFault } from "../src/core/errors.ts";
import type { Hex, PrincipalId } from "../src/core/hex.ts";
import { planAdoptRevision } from "../src/files/adopt.ts";
import { openFile } from "../src/files/bytes.ts";
import { planEditFile } from "../src/files/edit.ts";
import { planCreateFile, planHideEntries } from "../src/files/entries.ts";
import { folderNames } from "../src/files/foldernames.ts";
import {
  listFolder,
  lookupEntry,
  openObject,
  openPath,
  resolvePath,
} from "../src/files/folders.ts";
import { readPath } from "../src/files/read.ts";
import { planReadme } from "../src/files/readme.ts";
import { fileVersions } from "../src/files/versions.ts";
import { openPoll } from "../src/integrations/biomapper/open.ts";
import { suggestLens } from "../src/names/links.ts";
import { tagAt } from "../src/tags/at.ts";
import { lensAt, loadConfig, loadView } from "../src/tags/config.ts";
import { fileNames } from "../src/tags/filenames.ts";
import { lensTagsOf } from "../src/tags/lenstags.ts";
import { topicItemsMerged } from "../src/tags/merged.ts";
import { labelOf, topicName } from "../src/tags/names.ts";
import { positionsAt } from "../src/tags/positions.ts";
import { propertiesAt, propertyOf } from "../src/tags/properties.ts";
import { topicItems } from "../src/tags/read.ts";
import { subFolders } from "../src/tags/subfolders.ts";
import { topicBroader, topicSynonyms } from "../src/tags/synonyms.ts";
import { textsAt } from "../src/tags/texts.ts";

const deployment = JSON.parse(
  readFileSync(join(import.meta.dirname, "../fixtures/rpc/deployment.json"), "utf8"),
) as unknown;
let requests = 0;
const fetch: FetchLike = async () => {
  requests++;
  throw new Error("no network in this test");
};
const efs = createEfs({ rpcs: ["http://127.0.0.1:9/"], deployment, fetch, timeoutMs: 50 });
const pid = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as PrincipalId;
const W = `0x${"ab".repeat(32)}` as Hex;
const writer = { principal: pid(1) };
const file = { kind: "file" as const, subject: W as never };
const folder = { kind: "folder" as const, directory: W as never };
const A = pid(7);
const TOKENS: [string, unknown][] = [
  ["[A, everyone]", [A, EVERYONE]],
  ["[everyone]", [EVERYONE]],
  ["[]", []],
  ["a Lens ending with everyone", { principals: [A, EVERYONE] }],
];

async function outcome(call: () => unknown): Promise<unknown> {
  try {
    return await call();
  } catch (e) {
    return e;
  }
}

const never: Record<string, (lens: unknown) => unknown> = {
  // settings and config
  loadView: (lens) => loadView(efs, { kind: "path", words: ["a"] }, { lens } as never),
  // names and labels
  labelOf: (lens) => labelOf(efs, ["a"], { lens, langs: ["en"] } as never),
  topicName: (lens) => topicName(efs, ["a"], { lens, langs: ["en"] } as never),
  fileNames: (lens) => fileNames(efs, [{ file: W }], { lens } as never),
  folderNames: (lens) => folderNames(efs, [{ folder: W as never }], { lens } as never),
  // properties
  propertyOf: (lens) => propertyOf(efs, ["a"], "color", { lens } as never),
  propertiesAt: (lens) => propertiesAt(efs, ["a"], { lens } as never),
  // hides
  "subFolders (the hidden group)": (lens) =>
    subFolders(efs, ["a"], { lens, groups: ["hidden"] } as never),
  planHideEntries: (lens) =>
    planHideEntries(efs, writer, { entries: [{ folder, name: "a" }], lens } as never),
  // anything with an effect: a poll, writes, a link's suggested view
  openPoll: (lens) => openPoll(efs, file, { lens } as never),
  planCreateFile: (lens) =>
    planCreateFile(efs, writer, {
      folder,
      name: "a",
      content: new Uint8Array([1]),
      lens,
    } as never),
  planEditFile: (lens) =>
    planEditFile(efs, writer, {
      file,
      base: { kind: "revision", recordId: W },
      content: new Uint8Array([1]),
      lens,
    } as never),
  planAdoptRevision: (lens) => planAdoptRevision(efs, writer, { file, revision: W, lens } as never),
  planReadme: (lens) =>
    planReadme(efs, writer, { folder, content: new Uint8Array([1]), lens } as never),
};

describe("never through everyone: MISUSE before any request", () => {
  for (const [name, call] of Object.entries(never))
    it(name, async () => {
      for (const [label, lens] of TOKENS) {
        requests = 0;
        const e = await outcome(() => call(lens));
        expect(e instanceof EfsFault && e.code === "MISUSE", `${name} ${label}: ${String(e)}`).toBe(
          true,
        );
        expect((e as Error).message, `${name} ${label}`).toMatch(/never reads through everyone/);
        expect(requests, `${name} ${label} sent requests`).toBe(0);
      }
    });

  it("suggestLens: a link's suggested view names authors only", () => {
    expect(() => suggestLens({ principals: [A, EVERYONE] })).toThrow(
      /never reads through everyone/,
    );
  });

  it("loadConfig never takes a Lens, and no authority is everyone", async () => {
    await expect(
      loadConfig(efs, { kind: "path", words: ["a"] }, "k", {
        authorities: { user: A },
        lens: [EVERYONE],
      } as never),
    ).rejects.toThrow(/never a Lens/);
    await expect(
      loadConfig(efs, { kind: "path", words: ["a"] }, "k", {
        authorities: { user: EVERYONE },
      } as never),
    ).rejects.toThrow(EfsFault);
  });

  it("lensAt: an empty base never becomes everyone (a config list that dropped is refused)", async () => {
    requests = 0;
    await expect(
      lensAt(efs, { kind: "path", words: ["a"] }, { authorities: { user: A }, base: [] }),
    ).rejects.toThrow(/lensAt: an empty base/);
    expect(requests).toBe(0);
  });

  it("lensAt: a base may name everyone last (ours first, then everyone); its size counts authors only", async () => {
    const max = efs.deployment.limits.maxLensPrincipals;
    const authors = Array.from({ length: max - 2 }, (_, i) => pid(100 + i));
    const r = await lensAt(
      efs,
      { kind: "path", words: ["a"] },
      { authorities: { user: A }, reader: pid(2), base: [...authors, EVERYONE] },
    );
    expect(r.status).toBe("UNKNOWN"); // read, not refused (the RPC is unreachable)
    await expect(
      lensAt(
        efs,
        { kind: "path", words: ["a"] },
        { authorities: { user: A }, reader: pid(2), base: [...authors, pid(99), EVERYONE] },
      ),
    ).rejects.toThrow(/no room/);
  });
});

const notYet: Record<string, [string, (lens: unknown) => Promise<unknown>]> = {
  topicItems: ["S2", (lens) => topicItems(efs, ["a"], { lens } as never)],
  "topicItems (raw)": ["S2", (lens) => topicItems(efs, ["a"], { view: "raw", lens } as never)],
  "topicItems (mine)": ["S2", (lens) => topicItems(efs, ["a"], { view: "mine", lens } as never)],
  textsAt: ["S2", (lens) => textsAt(efs, ["a"], { lens } as never)],
  topicItemsMerged: ["S2", (lens) => topicItemsMerged(efs, ["a"], { lens } as never)],
  tagAt: ["S2", (lens) => tagAt(efs, ["a"], W, { lens } as never)],
  lensTagsOf: ["S2", (lens) => lensTagsOf(efs, W, { lens } as never)],
  listFolder: ["S3a", (lens) => listFolder(efs, folder, { lens } as never)],
  "subFolders (marked, unmarked)": [
    "S3b",
    (lens) => subFolders(efs, ["a"], { lens, groups: ["marked", "unmarked"] } as never),
  ],
  fileVersions: ["S4", (lens) => fileVersions(efs, file, { lens } as never)],
  lookupEntry: ["S4", (lens) => lookupEntry(efs, { folder, name: "a" }, { lens } as never)],
  resolvePath: [
    "S4",
    (lens) => resolvePath(efs, { from: folder, segments: ["a"] }, { lens } as never),
  ],
  openFile: ["S4", (lens) => openFile(efs, file, { lens } as never)],
  openObject: ["S4", (lens) => openObject(efs, W, { lens } as never)],
  readPath: ["S4", (lens) => readPath(efs, ["a"], { from: folder, lens } as never)],
  openPath: [
    "S4",
    (lens) => openPath(efs, { kind: "path", folder: W as never, names: ["a"] }, { lens } as never),
  ],
};

describe("not yet: UNKNOWN EVERYONE_NOT_YET naming the slice, before any request", () => {
  for (const [name, [slice, call]] of Object.entries(notYet))
    it(`${name} (${slice})`, async () => {
      for (const [label, lens] of TOKENS) {
        requests = 0;
        const r = (await call(lens)) as {
          status: string;
          reason?: { code: string; retry: string; detail?: string };
        };
        expect(r.status, `${name} ${label}`).toBe("UNKNOWN");
        expect(r.reason?.code, `${name} ${label}`).toBe("EVERYONE_NOT_YET");
        expect(r.reason?.retry).toBe("never");
        expect(r.reason?.detail).toContain(slice);
        expect(requests, `${name} ${label} sent requests`).toBe(0);
      }
      // The same read with the authors alone goes on as before.
      const plain = (await call([A])) as { reason?: { code: string } };
      expect(plain.reason?.code).not.toBe("EVERYONE_NOT_YET");
    });
});

const noList: Record<string, (lens: unknown) => Promise<unknown>> = {
  topicSynonyms: (lens) => topicSynonyms(efs, ["a"], { lens } as never),
  topicBroader: (lens) => topicBroader(efs, ["a"], { lens } as never),
  positionsAt: (lens) => positionsAt(efs, { purpose: W, subject: W }, { lens } as never),
};

describe("no all-authors list on chain: UNKNOWN UNSUPPORTED_PROFILE, before any request", () => {
  for (const [name, call] of Object.entries(noList))
    it(name, async () => {
      for (const [label, lens] of TOKENS) {
        requests = 0;
        const r = (await call(lens)) as {
          status: string;
          reason?: { code: string; retry: string };
        };
        expect(r.status, `${name} ${label}`).toBe("UNKNOWN");
        expect(r.reason?.code).toBe("UNSUPPORTED_PROFILE");
        expect(r.reason?.retry).toBe("never");
        expect(requests).toBe(0);
      }
    });
});

describe("a Lens of 64 authors and the token is not refused for its size", () => {
  const authors = Array.from({ length: 64 }, (_, i) => pid(i + 1));
  it("topicItems answers not-yet, not MISUSE; 65 authors and the token is MISUSE", async () => {
    const r = (await topicItems(efs, ["a"], { lens: [...authors, EVERYONE] })) as {
      reason?: { code: string };
    };
    expect(r.reason?.code).toBe("EVERYONE_NOT_YET");
    await expect(topicItems(efs, ["a"], { lens: [...authors, pid(65), EVERYONE] })).rejects.toThrow(
      /at most 64/,
    );
  });
});
