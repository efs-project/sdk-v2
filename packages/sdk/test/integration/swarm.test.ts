// SPDX-License-Identifier: MIT
// Swarm end to end on the fixture chain, with mock Bees over real HTTP (serveMockBee; no public upload, no Bee
// binary): upload, plan with the location read first, read back through gateways.swarm, and the digest list: when
// the revision's own location fails, an on-chain copy or another location of the same bytes is read instead, a
// stranger's https location never is.
import { readFileSync } from "node:fs";
import { sha256 } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { createWriter, memoryJournal } from "../../src/actions/index.ts";
import type { FetchLike } from "../../src/chain/rpc.ts";
import { createEfs, type GatewayConfig } from "../../src/client.ts";
import type { RecordId, SubjectId } from "../../src/core/hex.ts";
import { openFile, readBytes } from "../../src/files/bytes.ts";
import { planEditFile } from "../../src/files/edit.ts";
import { planCreateFile } from "../../src/files/entries.ts";
import type { FolderRef } from "../../src/files/folders.ts";
import { planAddLocation } from "../../src/files/location.ts";
import { revisionOf } from "../../src/files/refs.ts";
import { type ServedMockBee, serveMockBee } from "../../src/node/bee.ts";
import { uploadToSwarm } from "../../src/swarm/index.ts";
import { subFolders } from "../../src/tags/subfolders.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8")) as {
  root: { directoryRecordId: RecordId };
};
const root: FolderRef = { kind: "folder", directory: deployment.root.directoryRecordId };
const MNEMONIC = "test test test test test test test test test test test junk"; // anvil's public dev mnemonic
// Accounts #65 to #67, used by no other test file.
const alice = mnemonicToAccount(MNEMONIC, { addressIndex: 65 });
const bob = mnemonicToAccount(MNEMONIC, { addressIndex: 66 });
const carol = mnemonicToAccount(MNEMONIC, { addressIndex: 67 });
const text = (s: string) => new TextEncoder().encode(s);

let bee: ServedMockBee;
let bee2: ServedMockBee;
/** Every non-RPC URL a client fetched, and two publisher hosts that answer 404 (alice's) or the bytes (carol's). */
const seen: string[] = [];
let carolBytes = new Uint8Array();
const fetch: FetchLike = async (url, init) => {
  if (!url.startsWith(fixture.rpcUrl)) seen.push(url);
  const host = /^https:\/\/([^/]+)/.exec(url)?.[1];
  if (host === "alice.example" || host === "carol.example")
    return {
      ok: host === "carol.example",
      status: host === "carol.example" ? 200 : 404,
      headers: { get: (n: string) => (n === "content-length" ? String(carolBytes.length) : null) },
      text: async () => "",
      arrayBuffer: async () => carolBytes.slice().buffer,
    };
  return (globalThis.fetch as unknown as FetchLike)(url, init);
};
const client = (gateways: GatewayConfig = { swarm: [bee.url] }) =>
  createEfs({ rpcs: [fixture.rpcUrl], deployment, fetch, gateways });
const writerFor = (account: typeof alice, efs: ReturnType<typeof client>) =>
  createWriter(efs, {
    authorizer: { kind: "local", profile: "direct", account },
    journal: memoryJournal(),
  });
const rpc = async (method: string, params: unknown[]) =>
  (globalThis.fetch as unknown as FetchLike)(fixture.rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });

beforeAll(async () => {
  bee = await serveMockBee();
  bee2 = await serveMockBee();
  for (const a of [alice, bob, carol])
    await rpc("anvil_setBalance", [a.address, "0x56bc75e2d63100000"]);
});
afterAll(async () => {
  await bee?.close();
  await bee2?.close();
});

/** Upload to a Bee, then create `name` at the root naming that location (read back first: verify is on). */
async function createOnSwarm(account: typeof alice, name: string, bytes: Uint8Array) {
  const up = await uploadToSwarm({ endpoint: bee.url, bytes, name, contentType: "text/plain" });
  if (up.status !== "UPLOADED") throw new Error(up.status);
  const efs = client();
  const w = await writerFor(account, efs);
  const r = await planCreateFile(efs, w, {
    folder: root,
    name,
    content: { kind: "external", length: up.length, sha256: up.sha256, locator: up.locator },
    mediaType: "text/plain",
  });
  if (r.status !== "PLANNED") throw new Error(r.status);
  expect((await w.runSequence(r.parts)).state).toBe("COMPLETE");
  return { up, file: r.review.file.subject as SubjectId, principal: w.principal };
}

const opened = async (
  efs: ReturnType<typeof client>,
  subject: SubjectId,
  account: typeof alice,
) => {
  const o = await openFile(
    efs,
    { kind: "file", subject },
    { lens: efs.lens.mineFirst(account.address) },
  );
  if (o.status !== "PRESENT") throw new Error(o.status);
  return o.file;
};

describe("Swarm (fixture chain, mock Bees)", () => {
  it("discovers a span and a verified external save, without re-marking on an edit", async () => {
    const efs = client();
    const w = await writerFor(alice, efs);
    const lens = efs.lens.mineFirst(alice.address);
    const bytes = text("loopback only");
    const up = await uploadToSwarm({
      endpoint: bee.url,
      bytes,
      name: "remote.txt",
      contentType: "text/plain",
    });
    if (up.status !== "UPLOADED") throw new Error(up.status);
    const content = {
      kind: "external" as const,
      length: up.length,
      sha256: up.sha256,
      locator: up.locator,
    };
    const check = async (word: string) => {
      const r = await subFolders(efs, [], { lens, me: alice.address });
      if (r.status !== "PRESENT") throw new Error(r.status);
      expect(r.rows.find((row) => row.word === word)?.mine).toMatchObject({
        state: "walk",
        revision: 1n,
      });
    };
    for (const [word, data] of [
      ["span", new Uint8Array(10_000)],
      ["external", content],
    ] as const) {
      const name = `swarm-${word}`;
      const p = await planCreateFile(efs, w, {
        folder: { kind: "path", words: [name] },
        name,
        content: data,
        lens,
      });
      if (p.status !== "PLANNED") throw new Error(p.status);
      expect(p.review).toMatchObject({ layout: word, marks: [{ child: { words: [name] } }] });
      expect((await w.runSequence(p.parts)).state).toBe("COMPLETE");
      await check(name);
      const file = await opened(efs, p.review.file.subject, alice);
      expect((await readBytes(efs, file)).grade).toBe("VERIFIED");
      const edit = await planEditFile(efs, w, {
        file: p.review.file,
        base: revisionOf(file),
        content: text("just an edit"),
        lens,
      });
      if (edit.status !== "PLANNED") throw new Error(edit.status);
      expect((await w.runSequence(edit.parts)).state).toBe("COMPLETE");
      await check(name);
    }
  });

  it("an upload to the app's Bee, planned with its location read first, reads back through gateways.swarm", async () => {
    const bytes = text("a kite on Swarm\n");
    const { up, file } = await createOnSwarm(alice, "swarm-kite.txt", bytes);
    expect(bee.bee.log.filter((l) => l.path === `/bzz/${up.reference}/`).length).toBe(1); // the planner's check
    const efs = client();
    const f = await opened(efs, file, alice);
    expect(f).toMatchObject({ layout: "external", mediaType: "text/plain", sha256: sha256(bytes) });
    expect(f.locations[0]?.uri).toBe(up.locator);
    const r = await readBytes(efs, f);
    expect(r.grade).toBe("VERIFIED");
    expect(new TextDecoder().decode(r.bytes)).toBe("a kite on Swarm\n");
    expect(r.attempts).toEqual([{ location: bee.url, outcome: "VERIFIED" }]);
  });

  it("when the Bee serves other bytes, an on-chain copy found through the digest list is read instead", async () => {
    const bytes = text("copied on chain\n");
    const { file } = await createOnSwarm(alice, "swarm-copied.txt", bytes);
    // Bob stores the same bytes on chain (a media type makes even a small file a files-content/1 descriptor).
    const bobs = client();
    const wb = await writerFor(bob, bobs);
    const copy = await planCreateFile(bobs, wb, {
      folder: root,
      name: "swarm-copied-onchain.txt",
      content: bytes,
      mediaType: "text/plain",
    });
    if (copy.status !== "PLANNED") throw new Error(copy.status);
    expect(copy.review.layout).toBe("chunk");
    expect((await wb.runSequence(copy.parts)).state).toBe("COMPLETE");
    bee.bee.mode = "wrong-bytes";
    try {
      const efs = client(); // a fresh client: nothing cached
      const r = await readBytes(efs, await opened(efs, file, alice));
      expect(r.grade).toBe("VERIFIED");
      expect(new TextDecoder().decode(r.bytes)).toBe("copied on chain\n");
      expect(r.attempts).toEqual([
        { location: bee.url, outcome: "MISMATCH" },
        { location: "ledger", outcome: "VERIFIED" },
      ]);
      expect(r.location).toMatchObject({ scheme: "ledger" });
    } finally {
      bee.bee.mode = "ok";
    }
  });

  it("other locations: the author's first; a stranger's bzz is followed through the app's Bees, a stranger's https never", async () => {
    const bytes = text("found elsewhere\n");
    carolBytes = bytes;
    const { file } = await createOnSwarm(alice, "swarm-elsewhere.txt", bytes);
    const claim = {
      kind: "external" as const,
      length: BigInt(bytes.length),
      sha256: sha256(bytes),
    };
    // Alice (the author) adds an https location that will not answer; Carol (a stranger) adds an https one that
    // would, and a bzz:// one on another Bee.
    const add = async (account: typeof alice, locator: string, verify: boolean) => {
      const efs = client({ swarm: [bee.url, bee2.url] });
      const w = await writerFor(account, efs);
      const p = await planAddLocation(efs, w, {
        content: { ...claim, locator, verify },
      });
      if (p.status !== "PLANNED") throw new Error(p.status);
      expect(p.review).toMatchObject({ locator, author: w.principal, parts: 1, records: 2 });
      expect((await w.runSequence(p.parts)).state).toBe("COMPLETE");
      return p.review.descriptor;
    };
    await add(alice, "https://alice.example/found.txt", false);
    await add(carol, "https://carol.example/found.txt", false);
    const up2 = await uploadToSwarm({ endpoint: bee2.url, bytes, name: "found.txt" });
    if (up2.status !== "UPLOADED") throw new Error(up2.status);
    const carolsBzz = await add(carol, up2.locator, true); // read back through bee2 first

    bee.bee.mode = "unavailable";
    try {
      seen.length = 0;
      const efs = client({ swarm: [bee.url, bee2.url], allowSchemes: ["bzz", "https"] });
      const r = await readBytes(efs, await opened(efs, file, alice));
      expect(r.grade).toBe("VERIFIED");
      expect(r.location).toMatchObject({ scheme: "bzz", uri: up2.locator, descriptor: carolsBzz });
      expect(r.attempts).toEqual([
        { location: bee.url, outcome: "FAILED", detail: "HTTP 503" }, // the revision's own location
        { location: bee2.url, outcome: "FAILED", detail: "HTTP 404" },
        { location: "https://alice.example", outcome: "FAILED", detail: "HTTP 404" }, // the author's
        { location: bee.url, outcome: "FAILED", detail: "HTTP 503" }, // carol's bzz, through each Bee
        { location: bee2.url, outcome: "VERIFIED" },
      ]);
      expect(seen.some((u) => u.includes("carol.example"))).toBe(false);
    } finally {
      bee.bee.mode = "ok";
    }
  });
});
