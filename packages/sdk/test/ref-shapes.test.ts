// SPDX-License-Identifier: MIT
// A wrong-shaped ref is MISUSE with a sentence saying what was expected, before anything is read (dogfood G1): never a
// TypeError from deep inside a read. The RPC here is unreachable, so a call that read first would answer UNKNOWN
// instead of throwing: every refusal below happens before the first request.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createEfs } from "../src/client.ts";
import { EfsFault } from "../src/core/errors.ts";
import type { Hex, PrincipalId, RecordId, SubjectId } from "../src/core/hex.ts";
import type { OpenedFile, OpenResult } from "../src/files/index.ts";
import {
  fileVersions,
  otherLocations,
  planEditFile,
  revisionHistory,
  revisionOf,
} from "../src/files/index.ts";

const deployment = JSON.parse(
  readFileSync(join(import.meta.dirname, "../fixtures/rpc/deployment.json"), "utf8"),
) as unknown;
const efs = createEfs({ rpcs: ["http://127.0.0.1:9/"], deployment });
const writer = { principal: `0x${"0".repeat(24)}${"61".repeat(20)}` as PrincipalId };

const SUBJECT = `0x${"aa".repeat(32)}` as SubjectId;
const REVISION = `0x${"bb".repeat(32)}` as RecordId;
const opened: OpenedFile = {
  file: SUBJECT,
  revision: REVISION,
  author: null,
  size: 3n,
  sha256: `0x${"cc".repeat(32)}` as Hex,
  layout: "inline",
  inline: new Uint8Array([1, 2, 3]),
  locations: [],
};
const result = {
  kind: "efs.open",
  status: "PRESENT",
  file: opened,
  basis: {},
  evidence: { attempts: [], requests: 0 },
} as unknown as OpenResult;
const fileRef = { kind: "file" as const, subject: SUBJECT };
const content = new Uint8Array([4, 5, 6]);

/** The MISUSE a call threw (sync or async), or a failure naming what it did instead. */
async function misuseOf(call: () => unknown): Promise<EfsFault> {
  let out: unknown;
  try {
    out = await call();
  } catch (e) {
    if (e instanceof EfsFault && e.code === "MISUSE") return e;
    throw new Error(`threw ${(e as Error)?.name}: ${(e as Error)?.message}`);
  }
  throw new Error(
    `no MISUSE: answered ${JSON.stringify(out, (_k, v) => (typeof v === "bigint" ? `${v}` : v))}`,
  );
}

describe("the dogfood repros are MISUSE, before any read", () => {
  it("planEditFile: base given as the opened file's revision id (hex)", async () => {
    const e = await misuseOf(() =>
      planEditFile(efs, writer, { file: fileRef, base: opened.revision as never, content }),
    );
    expect(e.message).toMatch(/^base is a RevisionRef \{ kind: 'revision', recordId, file \}/);
    expect(e.message).toMatch(/got a bare 32-byte id/);
    expect(e.message).toMatch(/revisionOf\(opened\)/);
  });

  it("planEditFile: base given as the OpenResult", async () => {
    const e = await misuseOf(() =>
      planEditFile(efs, writer, { file: fileRef, base: result as never, content }),
    );
    expect(e.message).toMatch(/^base is a RevisionRef/);
    expect(e.message).toMatch(/got an OpenResult/);
    expect(e.message).toMatch(/revisionOf\(result\.file\)/);
  });

  it("planEditFile: file given as a bare subject id", async () => {
    const e = await misuseOf(() =>
      planEditFile(efs, writer, {
        file: SUBJECT as never,
        base: { kind: "revision", recordId: REVISION, file: SUBJECT },
        content,
      }),
    );
    expect(e.message).toMatch(/^file is a FileRef \{ kind: 'file', subject \}/);
    expect(e.message).toMatch(/\{ kind: 'file', subject: id \}/);
  });

  it("revisionHistory: from given as a revision id (hex)", async () => {
    const e = await misuseOf(() => revisionHistory(efs, opened.revision as never));
    expect(e.message).toMatch(/^from is a RevisionRef/);
    expect(e.message).toMatch(/revisionOf\(opened\)/);
  });

  it("otherLocations: the OpenResult, not its file", async () => {
    const e = await misuseOf(() => otherLocations(efs, result as never));
    expect(e.message).toMatch(/^file is an OpenedFile/);
    expect(e.message).toMatch(/got an OpenResult/);
    expect(e.message).toMatch(/result\.file/);
  });

  it("fileVersions: a bare subject id, not a FileRef", async () => {
    const e = await misuseOf(() => fileVersions(efs, SUBJECT as never));
    expect(e.message).toMatch(/^file is a FileRef/);
    expect(e.message).toMatch(/\{ kind: 'file', subject: id \}/);
  });

  it("the right shapes still go on to read (UNKNOWN here: the RPC is unreachable)", async () => {
    const base = { kind: "revision" as const, recordId: REVISION, file: SUBJECT };
    expect(await planEditFile(efs, writer, { file: fileRef, base, content })).toMatchObject({
      status: "UNKNOWN",
    });
    expect(await revisionHistory(efs, base)).toMatchObject({ status: "UNKNOWN" });
    expect(await otherLocations(efs, opened)).toMatchObject({ status: "UNKNOWN" });
    expect(await fileVersions(efs, fileRef)).toMatchObject({ status: "UNKNOWN" });
  });
});

describe("revisionOf", () => {
  it("makes the RevisionRef of an opened file's revision, lowercased", () => {
    const upper = { ...opened, file: SUBJECT.toUpperCase().replace("0X", "0x") as SubjectId };
    expect(revisionOf(upper)).toEqual({ kind: "revision", recordId: REVISION, file: SUBJECT });
  });

  it("is what planEditFile and revisionHistory take (they go on to read: UNKNOWN here)", async () => {
    const base = revisionOf(opened);
    expect(await planEditFile(efs, writer, { file: fileRef, base, content })).toMatchObject({
      status: "UNKNOWN",
    });
    expect(await revisionHistory(efs, base)).toMatchObject({ status: "UNKNOWN" });
  });

  it("refuses the OpenResult itself, saying to pass its file", async () => {
    const e = await misuseOf(() => revisionOf(result as never));
    expect(e.message).toMatch(/^file is an OpenedFile/);
    expect(e.message).toMatch(/got an OpenResult/);
    expect(e.message).toMatch(/pass result\.file/);
  });
});
