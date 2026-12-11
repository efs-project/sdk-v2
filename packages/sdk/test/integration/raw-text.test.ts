// SPDX-License-Identifier: MIT
// The raw-text release (contracts 06c8d97 items 101 to 103) on the fixture: what the chain admits since 2026-12-10, the
// SDK writes, links and reads back, and what it refuses the SDK refuses before signing. Names that end in "." or white
// space, start with white space, hold a direction control, an invisible character, U+FFFD, private use or a decomposed
// letter are created in a folder, linked (the link is pure ASCII) and opened through the parsed link; a text holding a
// tab, an unclosed RLI and an RLO is tagged and read back exactly; an "und" label is written and read. A name or text
// with U+2028 is refused before signing. Account 960 of anvil's public development mnemonic (used by no other test
// file), funded here; every word is unique to the run (CI runs every integration file on one chain).
import { readFileSync } from "node:fs";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { createWriter, memoryJournal } from "../../src/actions/index.ts";
import { createEfs } from "../../src/client.ts";
import type { Address, PrincipalId, SubjectId } from "../../src/core/hex.ts";
import { planCreateFile, planCreateFolder } from "../../src/files/entries.ts";
import { openPath, type ParentRef } from "../../src/files/folders.ts";
import { link, parseLink } from "../../src/names/links.ts";
import { labelOf, planLabel, planTextTag, textsAt } from "../../src/tags/index.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8")) as unknown;
const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
const me = mnemonicToAccount("test test test test test test test test test test test junk", {
  addressIndex: 960,
});
const address = me.address.toLowerCase() as Address;
const home: ParentRef = { kind: "home", address };
const RUN = Math.random().toString(36).slice(2, 10);
const TOPIC = [`rawtext${RUN}`];

/** Names the chain admits since the release, each a file in one folder. */
const NAMES = [
  "notes.",
  "...",
  " leading",
  "trailing ",
  "photo\u202egpj.exe",
  "zero\u200bwidth",
  "\ufffd",
  "\ue000private",
  "cafe\u0301", // not NFC: stored as given
];
/** A text with a tab, an unclosed RLI and an RLO: admitted, stored exactly. */
const TEXT = `raw ${RUN}\t\u2067unclosed \u202eoverride`;

let w: Awaited<ReturnType<typeof createWriter>>;
let principal: PrincipalId;
let folder: `0x${string}`;
const files = new Map<string, SubjectId>();
const run = async <P extends { status: string }>(planned: Promise<P>) => {
  const p = (await planned) as P & { parts?: Parameters<typeof w.runSequence>[0] };
  if (p.status !== "PLANNED" || !p.parts) throw new Error(JSON.stringify(p.status));
  expect((await w.runSequence(p.parts)).state).toBe("COMPLETE");
  return p as P & { review: never };
};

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
  w = await createWriter(efs, {
    authorizer: { kind: "local", profile: "direct", account: me },
    journal: memoryJournal(),
  });
  principal = w.principal;
  const made = await run(planCreateFolder(efs, w, { folder: home, name: `raw ${RUN} ` }));
  folder = (made.review as { created: { directory: `0x${string}` } }).created.directory;
  for (const name of NAMES) {
    const f = await run(
      planCreateFile(efs, w, {
        folder: { kind: "folder", directory: folder },
        name,
        content: new TextEncoder().encode(name),
      }),
    );
    files.set(name, (f.review as { file: { subject: SubjectId } }).file.subject);
  }
}, 240_000);

describe("names the chain admits since the raw-text release", () => {
  it("each is written, linked in pure ASCII and opened through the parsed link", async () => {
    for (const name of NAMES) {
      const s = link({ kind: "path", folder, names: [name] });
      expect(/^[\x21-\x7e]+$/.test(s), s).toBe(true);
      expect(/[.\s]$/.test(s), s).toBe(false);
      const p = parseLink(s);
      if (p.status !== "OK" || p.target.kind !== "path") throw new Error(JSON.stringify(p));
      expect(p.target.names).toEqual([name]);
      expect(await openPath(efs, p.target, { reader: me.address })).toMatchObject({
        status: "PRESENT",
        target: { kind: "file", subject: files.get(name) },
      });
    }
  });
  it("a home path to a folder whose name ends in a space opens through its link", async () => {
    const s = link({ kind: "home", address, names: [`raw ${RUN} `, "notes."] });
    expect(s.endsWith("%20/notes%2E"), s).toBe(true);
    const p = parseLink(s);
    if (p.status !== "OK" || p.target.kind !== "home") throw new Error(JSON.stringify(p));
    expect(await openPath(efs, p.target, { reader: me.address })).toMatchObject({
      status: "PRESENT",
      target: { kind: "file", subject: files.get("notes.") },
    });
  });
  it("a name with U+2028, or a dot segment, is refused before signing", async () => {
    for (const name of ["a\u2028b", ".."])
      await expect(
        planCreateFile(efs, w, {
          folder: { kind: "folder", directory: folder },
          name,
          content: new Uint8Array([1]),
        }),
      ).rejects.toMatchObject({ code: "MISUSE" });
  });
});

describe("texts and labels the chain admits since the raw-text release", () => {
  it("a text with a tab, an unclosed RLI and an RLO is tagged and read back exactly", async () => {
    await run(planTextTag(efs, w, { topic: TOPIC, text: TEXT }));
    const page = await textsAt(efs, TOPIC, { lens: { principals: [principal] } });
    if (page.status !== "PRESENT") throw new Error(page.status);
    expect(page.rows.map((r) => r.text)).toContain(TEXT);
  });
  it("a text with U+2028 is REFUSED before signing, with the chain's code 23", async () => {
    expect(await planTextTag(efs, w, { topic: TOPIC, text: "a\u2028b" })).toMatchObject({
      status: "REFUSED",
      code: "TEXT_NOT_ALLOWED",
      chainCode: 23,
    });
  });
  it('an "und" label (the typed form) is written and read when the reader lists "und"', async () => {
    await run(planLabel(efs, w, { topic: TOPIC, lang: "und", text: `Raw\u2067 ${RUN}` }) as never);
    expect(
      await labelOf(efs, TOPIC, { lens: { principals: [principal] }, langs: ["en", "und"] }),
    ).toMatchObject({
      status: "PRESENT",
      label: { text: `Raw\u2067 ${RUN}`, lang: "und", author: principal },
    });
  });
});
