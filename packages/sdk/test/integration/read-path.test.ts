// SPDX-License-Identifier: MIT
// Reading by path in one call (v1 parity gap #1): readPath resolves the names, opens the file and reads its bytes,
// returning (never throwing) the first step that did not succeed as `stage` with that step's own result. readText
// decodes with a fatal UTF-8 decoder after removing one leading byte order mark; readJson parses after the same.
// Account 86 of anvil's public development mnemonic.
import { readFileSync } from "node:fs";
import { sha256, toHex } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { ACTION, createWriter, memoryJournal } from "../../src/actions/index.ts";
import { createEfs } from "../../src/client.ts";
import { type Address, type Hex, type SubjectId, ZERO_WORD } from "../../src/core/hex.ts";
import { openFile, readBytes } from "../../src/files/bytes.ts";
import { planCreateFile, planCreateFolder } from "../../src/files/entries.ts";
import type { ParentRef } from "../../src/files/folders.ts";
import { readJson, readPath, readText } from "../../src/files/read.ts";
import { PURPOSES } from "../../src/generated/constants.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8")) as {
  seed: { files: { name: string; subjectId: Hex }[] };
};
const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
const me = mnemonicToAccount("test test test test test test test test test test test junk", {
  addressIndex: 86,
});
const home: ParentRef = { kind: "home", address: me.address.toLowerCase() as Address };
const lens = efs.lens.mineFirst(me.address);
const mine = { from: home, lens };
const BOM = [0xef, 0xbb, 0xbf];
const utf8 = (s: string) => [...new TextEncoder().encode(s)];

async function rpc(method: string, params: unknown[] = []): Promise<unknown> {
  const res = await fetch(fixture.rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return ((await res.json()) as { result?: unknown }).result;
}

let w: Awaited<ReturnType<typeof createWriter>>;
const subjects = new Map<string, SubjectId>();
async function put(name: string, content: Parameters<typeof planCreateFile>[2]["content"]) {
  const made = await planCreateFile(efs, w, { folder: home, name, content });
  if (made.status !== "PLANNED") throw new Error(`${name}: ${made.status}`);
  expect((await w.runSequence(made.parts)).state).toBe("COMPLETE");
  subjects.set(name, made.review.file.subject);
}

beforeAll(async () => {
  await rpc("anvil_setBalance", [me.address, toHex(10n ** 20n)]);
  w = await createWriter(efs, {
    authorizer: { kind: "local", profile: "direct", account: me },
    journal: memoryJournal(),
  });
  await put("bom.txt", new Uint8Array([...BOM, ...BOM, ...utf8("hi")]));
  await put("bin.dat", new Uint8Array([0xff, 0xfe, 0x41]));
  await put("data.json", new Uint8Array([...BOM, ...utf8('{"a":[1,2]}')]));
  await put("bad.json", new Uint8Array(utf8("{a:")));
  const abc = new TextEncoder().encode("abc");
  await put("far.txt", {
    kind: "external",
    length: 3n,
    sha256: sha256(abc),
    locator: "ipfs://bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy",
    verify: false,
  });
  await put("hidden.txt", new Uint8Array(utf8("gone")));
  // A folder of mine (the seed has none since seed /6: its files sit at the root): a path that is not a file.
  const dir = await planCreateFolder(efs, w, { folder: home, name: "read-path-dir" });
  if (dir.status !== "PLANNED") throw new Error(`read-path-dir: ${dir.status}`);
  expect((await w.runSequence(dir.parts)).state).toBe("COMPLETE");
  // Hide my own version of hidden.txt (UNBIND HEAD): its folder entry stays, its HEAD is MASKED.
  const p = await w.planActions({
    actions: [
      {
        kind: ACTION.UNBIND,
        typeId: ZERO_WORD,
        bodyHashOrRecordId: ZERO_WORD,
        purpose: PURPOSES.head,
        subject: subjects.get("hidden.txt") as Hex,
        role: ZERO_WORD,
        target: ZERO_WORD,
        expectedRevision: 1n,
        saltOrStrength: ZERO_WORD,
      },
    ],
    bodies: ["0x"],
    effects: [{ code: "test.hide", args: {} }],
  });
  if (p.status !== "PLANNED") throw new Error(p.status);
  expect((await w.run(p.plan)).reconcile?.outcome).toBe("COMMITTED");
}, 180_000);

describe("readPath, readText and readJson", () => {
  it("from the Realm root under the default Lens by default: the same bytes openFile and readBytes give", async () => {
    const seed = deployment.seed.files.find((f) => f.name === "readme.txt") as { subjectId: Hex };
    const o = await openFile(efs, { kind: "file", subject: seed.subjectId as SubjectId });
    if (o.status !== "PRESENT") throw new Error(o.status);
    const want = await readBytes(efs, o.file);
    if (want.grade !== "VERIFIED" || !want.bytes) throw new Error(want.grade);
    for (const path of ["/readme.txt", "readme.txt", ["readme.txt"]]) {
      const r = await readPath(efs, path);
      expect(r).toMatchObject({ kind: "efs.read", status: "VERIFIED", stage: "bytes" });
      if (r.status === "VERIFIED") {
        expect(r.bytes).toEqual(want.bytes);
        expect(r.file.revision).toBe(o.file.revision);
      }
    }
    const t = await readText(efs, "/readme.txt");
    if (t.status !== "VERIFIED") throw new Error(t.status);
    expect(t.text).toBe(new TextDecoder().decode(want.bytes));
  });

  it("stage path: the path's own status, with resolvePath's answer", async () => {
    expect(await readPath(efs, "/nope.txt")).toMatchObject({
      stage: "path",
      status: "ABSENT_PROVEN",
      path: { status: "ABSENT_PROVEN", segment: 0 },
    });
    expect(await readPath(efs, "read-path-dir", mine)).toMatchObject({
      stage: "path",
      status: "NOT_A_FILE",
    });
    expect(await readPath(efs, "/readme.txt/x")).toMatchObject({
      stage: "path",
      status: "NOT_A_FOLDER",
    });
  });

  it("stage open: the file is there but its HEAD does not open under the Lens", async () => {
    const r = await readPath(efs, "hidden.txt", mine);
    expect(r).toMatchObject({ stage: "open", status: "MASKED", open: { status: "MASKED" } });
  });

  it("stage bytes: the file opens but its bytes are not VERIFIED", async () => {
    const r = await readPath(efs, "far.txt", mine);
    expect(r.stage).toBe("bytes");
    expect(r.status).not.toBe("VERIFIED");
    expect(r).toHaveProperty("read.grade", r.status);
    expect(r).toHaveProperty("file.size", 3n);
  });

  it("readText removes exactly one leading byte order mark; readPath leaves the bytes as stored", async () => {
    const raw = await readPath(efs, "bom.txt", mine);
    if (raw.status !== "VERIFIED") throw new Error(raw.status);
    expect([...raw.bytes]).toEqual([...BOM, ...BOM, ...utf8("hi")]);
    const t = await readText(efs, "bom.txt", mine);
    if (t.status !== "VERIFIED") throw new Error(t.status);
    expect(t.text).toBe("\uFEFFhi");
  });

  it("maxBytes reaches readBytes: a file over it is TOO_LARGE at stage bytes, never read", async () => {
    const r = await readPath(efs, "bom.txt", { ...mine, maxBytes: 4n });
    expect(r).toMatchObject({
      stage: "bytes",
      status: "UNAVAILABLE",
      read: { reason: { code: "TOO_LARGE" } },
    });
    expect((await readPath(efs, "bom.txt", { ...mine, maxBytes: 8n })).status).toBe("VERIFIED");
  });

  it("readText: bytes that are not UTF-8 are NOT_TEXT (stage decode), never replacement characters", async () => {
    const t = await readText(efs, "bin.dat", mine);
    expect(t).toMatchObject({ stage: "decode", status: "NOT_TEXT" });
    expect(t).not.toHaveProperty("text");
    expect((await readPath(efs, "bin.dat", mine)).status).toBe("VERIFIED");
  });

  it("readJson parses after removing one byte order mark; text that is not JSON is NOT_JSON with the text", async () => {
    const j = await readJson(efs, "data.json", mine);
    if (j.status !== "VERIFIED") throw new Error(j.status);
    expect(j.value).toEqual({ a: [1, 2] });
    const bad = await readJson(efs, "bad.json", mine);
    expect(bad).toMatchObject({ stage: "decode", status: "NOT_JSON", text: "{a:" });
    expect(await readJson(efs, "bin.dat", mine)).toMatchObject({
      stage: "decode",
      status: "NOT_TEXT",
    });
  });

  it("a path with an empty name, or none, is MISUSE", async () => {
    for (const path of ["", "/", "a//b", "docs/", [], ["docs", ""]])
      await expect(readPath(efs, path)).rejects.toMatchObject({ code: "MISUSE" });
  });
});
