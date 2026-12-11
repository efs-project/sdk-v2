// SPDX-License-Identifier: MIT
// What each Lens-taking call does with the everyone token (PM rulings 2026-12-11), before any request where it says so:
//   - SKIPPED (ruling 1): where everyone doesn't apply (settings, names and labels, properties, hides, joins, anything
//     with an effect) the token is skipped: [A, everyone] reads as [A]. A Lens that is the token alone answers what
//     the read answers when no listed author said anything, with no request, and reason NO_LISTED_AUTHORS; a planner
//     refuses it (MISUSE: a write stands on its Lens's listed authors, and there are none).
//   - READ (S2): the tag and text reads (topicItems, textsAt, topicItemsMerged, tagAt, lensTagsOf) read everyone after
//     the listed authors; their `view` is gone but for Raw (the Lens decides), and a Mine or Everyone view is MISUSE.
//   - NOT YET: the reads a later slice makes honour the token (S3a files in a folder, S3b sub-folders, S4 a file at a
//     path). UNKNOWN, reason EVERYONE_NOT_YET ("never" in this SDK), naming the slice: never a Lens-only answer passed
//     off as everyone's.
//   - REFUSED: positionsAt (a generic read of LensReader.list). UNKNOWN, UNSUPPORTED_PROFILE "never".
//   - An empty list is no one, never everyone (ruling 2): it reads as on main.
// The reads here reach an unreachable RPC: a read that goes on answers UNKNOWN after counted requests.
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
import { lensAt, loadConfig, loadView, VIEW_KEY } from "../src/tags/config.ts";
import { fileNames } from "../src/tags/filenames.ts";
import { resolvePropertyKey } from "../src/tags/keyform.ts";
import { lensTagsOf } from "../src/tags/lenstags.ts";
import { topicItemsMerged } from "../src/tags/merged.ts";
import { labelOf, topicName } from "../src/tags/names.ts";
import { positionsAt } from "../src/tags/positions.ts";
import { propertiesAt, propertyOf, subjectIdOf } from "../src/tags/properties.ts";
import { topicItems } from "../src/tags/read.ts";
import { subFolders } from "../src/tags/subfolders.ts";
import { topicBroader, topicSynonyms } from "../src/tags/synonyms.ts";
import { textsAt } from "../src/tags/texts.ts";
import { pathIds, topicTypesOf, wordPageId } from "../src/tags/topics.ts";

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
  ["a Lens ending with everyone", { principals: [A, EVERYONE] }],
];

async function outcome(call: () => unknown): Promise<unknown> {
  try {
    return await call();
  } catch (e) {
    return e;
  }
}
/** What a call came to, comparable across Lenses: a thrown fault's code and message, or a status and reason code. */
async function summary(call: () => unknown): Promise<{ what: string; requests: number }> {
  requests = 0;
  const r = await outcome(call);
  const what =
    r instanceof Error
      ? `throw ${(r as EfsFault).code}: ${r.message}`
      : `${(r as { status?: string }).status} ${(r as { reason?: { code?: string } }).reason?.code}`;
  return { what, requests };
}

const PLACE = { kind: "path" as const, words: ["a"] };
const T = topicTypesOf(efs.deployment);
const NOTHING = { attempts: [], requests: 0 };
const why = expect.objectContaining({ code: "NO_LISTED_AUTHORS", retry: "never" });

/** The skipped reads: their call, and what each answers for a Lens that is the token alone (no request). */
const skipped: Record<string, [(lens: unknown) => unknown, unknown]> = {
  loadView: [
    (lens) => loadView(efs, PLACE, { lens } as never),
    { kind: "efs.config", status: "ABSENT_PROVEN", key: VIEW_KEY, reason: why, evidence: NOTHING },
  ],
  labelOf: [
    (lens) => labelOf(efs, ["a"], { lens, langs: ["en"] } as never),
    { kind: "efs.label", status: "ABSENT_PROVEN", unusable: [], reason: why, evidence: NOTHING },
  ],
  topicName: [
    (lens) => topicName(efs, ["a"], { lens, langs: ["en"] } as never),
    {
      kind: "efs.topicName",
      status: "PRESENT",
      segments: [
        {
          word: "a",
          id: pathIds(T, ["a"])[0]?.toLowerCase(),
          name: "a",
          source: "none",
          unusable: [],
        },
      ],
      reason: why,
      evidence: NOTHING,
    },
  ],
  propertyOf: [
    (lens) => propertyOf(efs, ["a"], "color", { lens } as never),
    {
      kind: "efs.property",
      status: "ABSENT_PROVEN",
      subject: subjectIdOf(efs, ["a"]),
      keyId: resolvePropertyKey("color").id,
      reason: why,
      evidence: NOTHING,
    },
  ],
  propertiesAt: [
    (lens) => propertiesAt(efs, ["a"], { lens } as never),
    {
      kind: "efs.propertiesPage",
      status: "PRESENT",
      subject: subjectIdOf(efs, ["a"]),
      rows: [],
      finished: true,
      coverage: { state: "COMPLETE" },
      reason: why,
      evidence: NOTHING,
    },
  ],
  "subFolders (the hidden group)": [
    (lens) => subFolders(efs, ["a", "b"], { lens, groups: ["hidden"] } as never),
    {
      kind: "efs.subfoldersPage",
      status: "PRESENT",
      parent: expect.any(String),
      rows: [],
      finished: true,
      part: 2,
      coverage: { state: "COMPLETE" },
      notListed: null,
      skipped: { notAChild: 0 },
      reason: why,
      evidence: NOTHING,
    },
  ],
  openPoll: [
    (lens) => openPoll(efs, file, { lens } as never),
    { kind: "biomapper.poll", status: "ABSENT_PROVEN", reason: why, evidence: NOTHING },
  ],
  topicSynonyms: [
    (lens) => topicSynonyms(efs, ["a"], { lens } as never),
    {
      kind: "efs.synonyms",
      status: "PRESENT",
      topic: { words: ["a"], id: pathIds(T, ["a"])[0]?.toLowerCase() },
      places: [],
      words: [{ word: "a", page: wordPageId(T, "a").toLowerCase(), synonyms: [] }],
      limited: false,
      complete: true,
      reason: why,
      evidence: NOTHING,
    },
  ],
  topicBroader: [
    (lens) => topicBroader(efs, ["a"], { lens } as never),
    {
      kind: "efs.broader",
      status: "PRESENT",
      topic: { words: ["a"], id: pathIds(T, ["a"])[0]?.toLowerCase() },
      broader: [],
      narrower: [],
      limited: false,
      complete: true,
      reason: why,
      evidence: NOTHING,
    },
  ],
};

describe("skipped (ruling 1): [A, everyone] reads as [A]; [everyone] is the no-author answer, no request", () => {
  for (const [name, [call, alone]] of Object.entries(skipped))
    it(name, async () => {
      const plain = await summary(() => call([A]));
      expect(plain.requests, `${name} [A] reads`).toBeGreaterThan(0);
      for (const lens of [[A, EVERYONE], { principals: [A, EVERYONE] }])
        expect(await summary(() => call(lens)), `${name} ${JSON.stringify(lens)}`).toEqual(plain);
      requests = 0;
      const r = (await call([EVERYONE])) as Record<string, unknown>;
      expect(r, name).toEqual(alone);
      expect(r["basis"], `${name}: no basis, nothing was read`).toBeUndefined();
      expect(requests, `${name} [everyone] sent requests`).toBe(0);
    });

  it("the reason says why, for a client to show", async () => {
    const r = (await labelOf(efs, ["a"], { lens: [EVERYONE], langs: ["en"] })) as {
      reason?: { detail?: string };
    };
    expect(r.reason?.detail).toMatch(/nothing is read from everyone here/);
    expect(r.reason?.detail).toMatch(/add someone to the view/);
  });

  it("fileNames and folderNames: the Lens is their third rule, so [everyone] still reads the tagger's, the reader's and the creator's", async () => {
    for (const call of [
      (lens: unknown) => fileNames(efs, [{ file: W, tagger: A }], { lens } as never),
      (lens: unknown) => folderNames(efs, [{ folder: W as never, reader: A }], { lens } as never),
    ]) {
      const plain = await summary(() => call([A]));
      expect(await summary(() => call([A, EVERYONE]))).toEqual(plain);
      expect(await summary(() => call([EVERYONE]))).toEqual(await summary(() => call([])));
      expect((await summary(() => call([EVERYONE]))).requests).toBeGreaterThan(0);
    }
  });

  it("openPoll of a revision reads it whatever the Lens: the Lens picks no version there", async () => {
    const rev = { kind: "revision" as const, recordId: W as never, file: W as never };
    for (const lens of [[EVERYONE], [A, EVERYONE]]) {
      const r = await summary(() => openPoll(efs, rev, { lens } as never));
      expect(r.requests).toBeGreaterThan(0);
      expect(r.what).not.toMatch(/EVERYONE_NOT_YET|NO_LISTED_AUTHORS/);
    }
    const o = await summary(() => openFile(efs, rev, { lens: [A, EVERYONE] }));
    expect(o.what).not.toMatch(/EVERYONE_NOT_YET/);
  });

  it("subFolders: the hidden group with marked or unmarked waits for S3b like the rest", async () => {
    const r = (await subFolders(efs, ["a", "b"], { lens: [A, EVERYONE] })) as {
      reason?: { code: string };
    };
    expect(r.reason?.code).toBe("EVERYONE_NOT_YET");
  });
});

const planners: Record<string, (lens: unknown) => unknown> = {
  planHideEntries: (lens) =>
    planHideEntries(efs, writer, { entries: [{ folder, name: "a" }], lens } as never),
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

describe("planners skip the token; the token alone is refused (a write stands on listed authors only)", () => {
  for (const [name, call] of Object.entries(planners))
    it(name, async () => {
      const plain = await summary(() => call([A]));
      expect(await summary(() => call([A, EVERYONE])), name).toEqual(plain);
      requests = 0;
      const e = await outcome(() => call([EVERYONE]));
      expect(e instanceof EfsFault && e.code === "MISUSE", `${name}: ${String(e)}`).toBe(true);
      expect((e as Error).message).toMatch(/lists no author/);
      expect((e as Error).message).toMatch(/nothing is read from everyone here/);
      expect(requests).toBe(0);
    });
});

describe("an empty list is no one, never everyone (ruling 2)", () => {
  const needSomeone: Record<string, (lens: unknown) => unknown> = {
    loadView: (lens) => loadView(efs, PLACE, { lens } as never),
    labelOf: (lens) => labelOf(efs, ["a"], { lens, langs: ["en"] } as never),
    propertyOf: (lens) => propertyOf(efs, ["a"], "color", { lens } as never),
    topicSynonyms: (lens) => topicSynonyms(efs, ["a"], { lens } as never),
    topicItems: (lens) => topicItems(efs, ["a"], { lens } as never),
    planHideEntries: planners["planHideEntries"] as (lens: unknown) => unknown,
  };
  for (const [name, call] of Object.entries(needSomeone))
    it(`${name}: [] is MISUSE that says how to read everyone`, async () => {
      requests = 0;
      const e = await outcome(() => call([]));
      expect(e instanceof EfsFault && e.code === "MISUSE", `${name}: ${String(e)}`).toBe(true);
      expect((e as Error).message).toMatch(/at least one principal/);
      expect((e as Error).message).toMatch(/pass \[EVERYONE\] to read everyone/);
      expect(requests).toBe(0);
    });
});

describe("still refused", () => {
  it("suggestLens: a link's suggested view may end with the token (S2), never have it elsewhere", () => {
    expect(suggestLens({ principals: [A, EVERYONE] })).toEqual({
      from: "link",
      lens: { sender: [A], everyone: true },
    });
    expect(suggestLens({ principals: [EVERYONE] })).toEqual({
      from: "link",
      lens: { sender: [], everyone: true },
    });
    expect(() => suggestLens({ principals: [EVERYONE, A] })).toThrow(/only ever the last/);
    expect(() => suggestLens({ principals: [A, EVERYONE, EVERYONE] })).toThrow(
      /only ever the last/,
    );
  });

  it("loadConfig never takes a Lens, and no authority is everyone", async () => {
    await expect(
      loadConfig(efs, PLACE, "k", {
        authorities: { user: A },
        lens: [EVERYONE],
      } as never),
    ).rejects.toThrow(/never a Lens/);
    await expect(
      loadConfig(efs, PLACE, "k", {
        authorities: { user: EVERYONE },
      } as never),
    ).rejects.toThrow(EfsFault);
  });

  it("lensAt: an empty base is no base authors, as on main (ruling 2)", async () => {
    const r = await lensAt(efs, PLACE, { authorities: { user: A }, base: [] });
    expect(r.status).toBe("UNKNOWN"); // read, not refused (the RPC is unreachable)
  });

  it("lensAt: a base may name everyone last (ours first, then everyone); its size counts authors only", async () => {
    const max = efs.deployment.limits.maxLensPrincipals;
    const authors = Array.from({ length: max - 2 }, (_, i) => pid(100 + i));
    const r = await lensAt(efs, PLACE, {
      authorities: { user: A },
      reader: pid(2),
      base: [...authors, EVERYONE],
    });
    expect(r.status).toBe("UNKNOWN"); // read, not refused (the RPC is unreachable)
    await expect(
      lensAt(efs, PLACE, {
        authorities: { user: A },
        reader: pid(2),
        base: [...authors, pid(99), EVERYONE],
      }),
    ).rejects.toThrow(/no room/);
  });
});

const notYet: Record<string, [string, (lens: unknown) => Promise<unknown>]> = {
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

const s2: Record<string, (lens: unknown, more?: object) => Promise<unknown>> = {
  topicItems: (lens, more) => topicItems(efs, ["a"], { lens, ...more } as never),
  textsAt: (lens, more) => textsAt(efs, ["a"], { lens, ...more } as never),
  topicItemsMerged: (lens, more) => topicItemsMerged(efs, ["a"], { lens, ...more } as never),
  tagAt: (lens, more) => tagAt(efs, ["a"], W, { lens, ...more } as never),
  lensTagsOf: (lens, more) => lensTagsOf(efs, W, { lens, ...more } as never),
};

describe("S2: the tag and text reads read through the token (no not-yet)", () => {
  for (const [name, call] of Object.entries(s2))
    it(name, async () => {
      for (const [label, lens] of TOKENS) {
        const r = await summary(() => call(lens));
        expect(r.what, `${name} ${label}`).not.toMatch(/EVERYONE_NOT_YET|MISUSE/);
        expect(r.requests, `${name} ${label} reads`).toBeGreaterThan(0);
      }
    });

  for (const name of ["topicItems", "textsAt", "topicItemsMerged", "lensTagsOf"])
    it(`${name}: the Mine and Everyone views are gone (MISUSE naming the token, no request)`, async () => {
      for (const view of ["mine", "everyone"]) {
        requests = 0;
        const e = await outcome(() =>
          (s2[name] as (l: unknown, m: object) => unknown)([A], { view }),
        );
        expect(e instanceof EfsFault && e.code === "MISUSE", `${name} ${view}: ${String(e)}`).toBe(
          true,
        );
        expect((e as Error).message).toMatch(/the Lens decides/);
        expect((e as Error).message).toMatch(/EVERYONE/);
        expect(requests).toBe(0);
      }
    });

  for (const name of ["topicItems", "textsAt", "topicItemsMerged", "lensTagsOf"])
    it(`${name}: a budget is a whole number of at least 1 under the token (MISUSE, no request), ignored without it`, async () => {
      const call = s2[name] as (l: unknown, m: object) => Promise<unknown>;
      for (const budget of [0, 1.5, -2, "3"]) {
        requests = 0;
        await expect(outcome(() => call([A, EVERYONE], { budget }))).resolves.toMatchObject({
          message: expect.stringMatching(/budget is a whole number of at least 1/),
        });
        expect(requests).toBe(0);
        // Without the token the budget is not this read's: never refused, never checked.
        const r = await summary(() => call([A], { budget }));
        expect(r.what, `${name} [A] budget ${String(budget)}`).not.toMatch(/MISUSE/);
      }
    });
});

describe("topicItems raw reads no Lens: the token changes nothing there (a)", () => {
  it("raw with the token reads as raw without it", async () => {
    const plain = await summary(() => topicItems(efs, ["a"], { view: "raw", lens: [A] }));
    expect(plain.requests).toBeGreaterThan(0);
    for (const lens of [[A, EVERYONE], [EVERYONE]])
      expect(await summary(() => topicItems(efs, ["a"], { view: "raw", lens }))).toEqual(plain);
  });
});

describe("positionsAt stays refused: a generic read of LensReader.list, which takes authors only", () => {
  it("UNKNOWN UNSUPPORTED_PROFILE before any request", async () => {
    for (const [label, lens] of TOKENS) {
      requests = 0;
      const r = (await positionsAt(efs, { purpose: W, subject: W }, { lens } as never)) as {
        status: string;
        reason?: { code: string; retry: string };
      };
      expect(r.status, label).toBe("UNKNOWN");
      expect(r.reason?.code).toBe("UNSUPPORTED_PROFILE");
      expect(r.reason?.retry).toBe("never");
      expect(requests).toBe(0);
    }
  });
});

describe("a Lens of 64 authors and the token is not refused for its size", () => {
  const authors = Array.from({ length: 64 }, (_, i) => pid(i + 1));
  it("topicItems reads, not MISUSE; 65 authors and the token is MISUSE", async () => {
    const r = await summary(() => topicItems(efs, ["a"], { lens: [...authors, EVERYONE] }));
    expect(r.what).not.toMatch(/MISUSE/);
    expect(r.requests).toBeGreaterThan(0);
    await expect(topicItems(efs, ["a"], { lens: [...authors, pid(65), EVERYONE] })).rejects.toThrow(
      /at most 64/,
    );
  });
});
