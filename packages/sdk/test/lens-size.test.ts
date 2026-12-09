// SPDX-License-Identifier: MIT
// The Lens size is the deployment's (PM 2026-12-08 limits pass): `limits.maxLensPrincipals` from the document when it
// names one, else LensReader's MAX_PRINCIPALS (64), a constant of the pinned reader code. Every read and planner refuses
// a larger Lens with MISUSE naming the deployment's number, never a hard-coded one.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createEfs } from "../src/client.ts";
import { EfsFault } from "../src/core/errors.ts";
import type { Hex, PrincipalId, SubjectId } from "../src/core/hex.ts";
import { folderNames } from "../src/files/foldernames.ts";
import { listFolder, openFile } from "../src/files/index.ts";
import { fileNames } from "../src/tags/filenames.ts";
import { tagAt, topicItems, topicSynonyms } from "../src/tags/index.ts";

const doc = JSON.parse(
  readFileSync(join(import.meta.dirname, "../fixtures/rpc/deployment.json"), "utf8"),
) as { limits: Record<string, unknown> };
const withLens = (n: unknown) => ({ ...doc, limits: { ...doc.limits, maxLensPrincipals: n } });
const p = (i: number) => `0x${"0".repeat(24)}${i.toString(16).padStart(40, "0")}` as PrincipalId;
const lensOf = (n: number) => ({ principals: Array.from({ length: n }, (_, i) => p(i + 1)) });
const SUBJECT = `0x${"aa".repeat(32)}` as SubjectId;

async function misuse(call: () => unknown): Promise<string> {
  try {
    await call();
  } catch (e) {
    if (e instanceof EfsFault && e.code === "MISUSE") return e.message;
    throw e;
  }
  throw new Error("no MISUSE");
}

describe("the Lens size comes from the deployment", () => {
  it("is the document's limits.maxLensPrincipals, or LensReader's 64 when it names none", () => {
    expect(
      createEfs({ rpcs: ["http://127.0.0.1:9/"], deployment: doc }).deployment.limits
        .maxLensPrincipals,
    ).toBe(64);
    const small = createEfs({ rpcs: ["http://127.0.0.1:9/"], deployment: withLens(3) });
    expect(small.deployment.limits.maxLensPrincipals).toBe(3);
  });

  it.each([0, -1, 1.5, "64"])("a document naming %s is refused", (n) => {
    expect(() => createEfs({ rpcs: ["http://127.0.0.1:9/"], deployment: withLens(n) })).toThrow(
      /maxLensPrincipals/,
    );
  });

  it("a Lens past the deployment's size is MISUSE naming that size, in every read", async () => {
    const efs = createEfs({ rpcs: ["http://127.0.0.1:9/"], deployment: withLens(3) });
    const lens = lensOf(4);
    const home = { kind: "home", address: `0x${"61".repeat(20)}` } as const;
    for (const call of [
      () => listFolder(efs, home, { lens }),
      () => openFile(efs, { kind: "file", subject: SUBJECT }, { lens }),
      () => topicItems(efs, ["a"], { lens }),
      () => topicSynonyms(efs, ["a"], { lens }),
      () => tagAt(efs, ["a"], SUBJECT, { lens }),
      () => fileNames(efs, [{ file: SUBJECT as Hex }], { lens }),
      () => folderNames(efs, [{ folder: SUBJECT as never }], { lens }),
    ])
      expect(await misuse(call)).toMatch(/at most 3 principals/);
    // Three is fine: the read goes on (UNKNOWN here, the RPC is unreachable).
    expect(await listFolder(efs, home, { lens: lensOf(3) })).toMatchObject({ status: "UNKNOWN" });
  });
});
