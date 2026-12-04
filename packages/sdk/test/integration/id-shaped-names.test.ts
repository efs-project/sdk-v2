// SPDX-License-Identifier: MIT
// A name spelled like an id is a name (PM, 2026-12-04, from the contracts' gateway rule): only the first segment is
// classified, and ids appear only right after `~efs/o` or `~efs/v`. On the fixture: file B, then folder `f` holding
// file A whose name is B's subject id. The path link and the home path open A by that name; the object link opens B.
// Account 601 of anvil's public development mnemonic (used by no other test file), funded here.
import { readFileSync } from "node:fs";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { createWriter, memoryJournal } from "../../src/actions/index.ts";
import { createEfs } from "../../src/client.ts";
import type { Address, SubjectId } from "../../src/core/hex.ts";
import { planCreateFile, planCreateFolder } from "../../src/files/entries.ts";
import { openObject, openPath, type ParentRef } from "../../src/files/folders.ts";
import { link, parseLink } from "../../src/names/links.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8"));
const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
const me = mnemonicToAccount("test test test test test test test test test test test junk", {
  addressIndex: 601,
});
const address = me.address.toLowerCase() as Address;
const home: ParentRef = { kind: "home", address };
const text = (s: string) => new TextEncoder().encode(s);

let a: SubjectId;
let b: SubjectId;
let folder: `0x${string}`;
beforeAll(async () => {
  await fetch(fixture.rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "anvil_setBalance",
      params: [me.address, "0x56bc75e2d63100000"],
    }),
  });
  const w = await createWriter(efs, {
    authorizer: { kind: "local", profile: "direct", account: me },
    journal: memoryJournal(),
  });
  const run = async <P extends { status: string }>(planned: Promise<P>) => {
    const p = (await planned) as P & { parts?: Parameters<typeof w.runSequence>[0] };
    if (p.status !== "PLANNED" || !p.parts) throw new Error(p.status);
    expect((await w.runSequence(p.parts)).state).toBe("COMPLETE");
    return p as P & { review: never };
  };
  const fileB = await run(
    planCreateFile(efs, w, { folder: home, name: "b.txt", content: text("B") }),
  );
  b = (fileB.review as { file: { subject: SubjectId } }).file.subject;
  const made = await run(planCreateFolder(efs, w, { folder: home, name: "f" }));
  folder = (made.review as { created: { directory: `0x${string}` } }).created.directory;
  const fileA = await run(
    planCreateFile(efs, w, {
      folder: { kind: "folder", directory: folder },
      name: b,
      content: text("A"),
    }),
  );
  a = (fileA.review as { file: { subject: SubjectId } }).file.subject;
}, 60_000);

const lens = () => efs.lens.from([me.address]);

describe("a name spelled like an id", () => {
  it("after a folder's id, it is the name of A; alone after `~efs/o`, it is B", async () => {
    expect(a).not.toBe(b);
    const path = parseLink(`~efs/o/${folder}/${b}`);
    if (path.status !== "OK" || path.target.kind !== "path") throw new Error(JSON.stringify(path));
    expect(path.target.names).toEqual([b]);
    const opened = await openPath(efs, path.target, { reader: me.address });
    expect(opened).toMatchObject({ status: "PRESENT", target: { kind: "file", subject: a } });

    const object = parseLink(link({ kind: "object", subject: b }));
    if (object.status !== "OK" || object.target.kind !== "object") throw new Error("object");
    expect(await openObject(efs, object.target.subject, { lens: lens() })).toMatchObject({
      status: "FILE",
      file: { kind: "file", subject: b },
    });
  });

  it("below a home, it is a name too", async () => {
    const p = parseLink(`${address}/f/${b}`);
    if (p.status !== "OK" || p.target.kind !== "home") throw new Error(JSON.stringify(p));
    expect(p.target.names).toEqual(["f", b]);
    expect(await openPath(efs, p.target, { reader: me.address })).toMatchObject({
      status: "PRESENT",
      target: { kind: "file", subject: a },
    });
  });
});
