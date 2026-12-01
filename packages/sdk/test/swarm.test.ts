// SPDX-License-Identifier: MIT
// Swarm, writer side and the stream rule, against the mock Bee: upload and stamp (@efs/sdk/swarm), reading a location
// back before a record names it (checkRetrieval, ExternalContent.verify), and bzz:// never streamed unverified (D4).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sha256 } from "viem";
import { describe, expect, it } from "vitest";
import type { FetchLike } from "../src/chain/rpc.ts";
import { createEfs } from "../src/client.ts";
import type { Hex, PrincipalId, RecordId, SubjectId } from "../src/core/hex.ts";
import type { OpenedFile } from "../src/files/bytes.ts";
import { planEditFile } from "../src/files/edit.ts";
import { planCreateFile } from "../src/files/entries.ts";
import { checkRetrieval, planAddLocation } from "../src/files/location.ts";
import { unverifiedChunks } from "../src/files/unverified.ts";
import { swarmStamp, uploadToSwarm } from "../src/swarm/index.ts";
import { mockBee } from "../src/testing/bee.ts";

const deployment = JSON.parse(
  readFileSync(join(import.meta.dirname, "../fixtures/rpc/deployment.json"), "utf8"),
) as { root: { directoryRecordId: RecordId } };
const KITE = new TextEncoder().encode("a kite on Swarm\n");
const BATCH = "ab".repeat(32);

/** A client whose only network is the mock Bee (RPC calls answer 404: nothing on chain is read). */
const clientOf = (bee: ReturnType<typeof mockBee>, gateways = { swarm: [bee.origin] }) =>
  createEfs({
    rpcs: ["http://127.0.0.1:1"],
    deployment,
    fetch: bee.fetch as unknown as FetchLike,
    gateways,
  });

async function uploaded(bee: ReturnType<typeof mockBee>, bytes = KITE) {
  const up = await uploadToSwarm({
    endpoint: bee.origin,
    bytes,
    name: "kite.txt",
    contentType: "text/plain",
    postageBatchId: BATCH,
    fetch: bee.fetch,
  });
  if (!up.ok) throw new Error(up.reason.code);
  return up;
}

describe("uploadToSwarm", () => {
  it("POSTs <endpoint>/bzz?name= with the type and batch, and returns the record's claim", async () => {
    const bee = mockBee();
    const up = await uploaded(bee);
    expect(up.locator).toBe(`bzz://${up.reference}/`);
    expect(up.reference).toMatch(/^[0-9a-f]{64}$/);
    expect(up.length).toBe(BigInt(KITE.length));
    expect(up.sha256).toBe(sha256(KITE));
    expect(bee.uploads[0]).toMatchObject({
      name: "kite.txt",
      contentType: "text/plain",
      batchId: BATCH,
    });
    expect(bee.log[0]).toEqual({ method: "POST", path: "/bzz?name=kite.txt" });
  });

  it("sends no batch header unless given, never swarm-encrypt, no cookies, no redirects", async () => {
    const seen: { headers: Record<string, string>; redirect?: string; credentials?: string }[] = [];
    const bee = mockBee();
    const fetch: typeof bee.fetch = async (url, init) => {
      seen.push(init as never);
      return bee.fetch(url, init);
    };
    await uploadToSwarm({ endpoint: bee.origin, bytes: KITE, fetch });
    expect(Object.keys(seen[0]?.headers ?? {}).sort()).toEqual(["content-type"]);
    expect(seen[0]).toMatchObject({ redirect: "error", credentials: "omit" });
  });

  it("refuses an encrypted reference without repeating it, and reports a refusing or absent Bee", async () => {
    const key = "5ec2e7".padEnd(64, "f");
    const enc = await uploadToSwarm({
      endpoint: "http://localhost:1633",
      bytes: KITE,
      fetch: async () => ({
        ok: true,
        status: 201,
        headers: { get: () => null },
        text: async () => JSON.stringify({ reference: `${"ab".repeat(32)}${key}` }),
      }),
    });
    expect(enc).toMatchObject({ ok: false, reason: { code: "UNSUPPORTED_PROFILE" } });
    expect(JSON.stringify(enc)).not.toContain(key);
    const bee = mockBee();
    bee.mode = "unavailable";
    const down = await uploadToSwarm({ endpoint: bee.origin, bytes: KITE, fetch: bee.fetch });
    expect(down).toMatchObject({
      ok: false,
      reason: { code: "GATEWAY_UNAVAILABLE", retry: "transient" },
    });
  });

  it("refuses a name with a control character or '/', and an empty one", async () => {
    const bee = mockBee();
    for (const name of ["", "a\nb", "a/b", "tab\there", "del\u007f"])
      await expect(
        uploadToSwarm({ endpoint: bee.origin, bytes: KITE, name, fetch: bee.fetch }),
        JSON.stringify(name),
      ).rejects.toMatchObject({ code: "MISUSE" });
    expect(bee.uploads).toEqual([]);
  });

  it("checks the endpoint like a gateway: loopback http is fine, a public http host needs the option", async () => {
    const bee = mockBee({ origin: "http://bee.example" });
    await expect(
      uploadToSwarm({ endpoint: "http://bee.example", bytes: KITE, fetch: bee.fetch }),
    ).rejects.toThrow(/allowInsecureHttp/);
    expect(
      (
        await uploadToSwarm({
          endpoint: "http://bee.example",
          bytes: KITE,
          fetch: bee.fetch,
          allowInsecureHttp: true,
        })
      ).ok,
    ).toBe(true);
    await expect(
      uploadToSwarm({ endpoint: "https://u:SECRET@bee.example", bytes: KITE, fetch: bee.fetch }),
    ).rejects.toThrow(/credentials/);
  });
});

describe("swarmStamp", () => {
  it("reads usable and batchTTL from the app's Bee; an unknown batch is UNKNOWN", async () => {
    const bee = mockBee();
    bee.stamps.set(BATCH, { usable: true, batchTTL: 86_400.7 });
    expect(await swarmStamp({ endpoint: bee.origin, batchId: BATCH, fetch: bee.fetch })).toEqual({
      kind: "efs.swarmStamp",
      status: "KNOWN",
      usable: true,
      ttlSeconds: 86_400,
    });
    const other = await swarmStamp({
      endpoint: bee.origin,
      batchId: "cd".repeat(32),
      fetch: bee.fetch,
    });
    expect(other).toMatchObject({ status: "UNKNOWN", reason: { code: "GATEWAY_UNAVAILABLE" } });
  });
});

describe("checkRetrieval", () => {
  it("VERIFIED when the app's Bee serves the bytes; bypasses the cache", async () => {
    const bee = mockBee();
    const up = await uploaded(bee);
    const efs = clientOf(bee);
    const c = await checkRetrieval(efs, up);
    expect(c).toMatchObject({ status: "VERIFIED", locator: up.locator });
    expect(c.attempts).toEqual([{ location: bee.origin, outcome: "VERIFIED" }]);
    const again = await checkRetrieval(efs, up);
    expect(again.attempts).toEqual([{ location: bee.origin, outcome: "VERIFIED" }]); // read again, not cached
    // The canonical spelling is what is read and reported.
    expect(
      (await checkRetrieval(efs, { ...up, locator: `BZZ://${up.reference.toUpperCase()}` }))
        .locator,
    ).toBe(up.locator);
  });

  it("names each way it can fail: MISMATCH, UNAVAILABLE, MUTABLE (a feed), POLICY_BLOCKED", async () => {
    const bee = mockBee();
    const up = await uploaded(bee);
    const efs = clientOf(bee);
    bee.mode = "wrong-bytes";
    expect(await checkRetrieval(efs, up)).toMatchObject({
      status: "MISMATCH",
      reason: { code: "DIGEST_MISMATCH" },
    });
    bee.mode = "unavailable";
    expect(await checkRetrieval(efs, up)).toMatchObject({
      status: "UNAVAILABLE",
      reason: { code: "GATEWAY_UNAVAILABLE" },
    });
    bee.mode = "redirect"; // a 3xx is a failed attempt, never followed
    const r = await checkRetrieval(efs, up);
    expect(r).toMatchObject({ status: "UNAVAILABLE" });
    expect(bee.log.at(-1)?.path).toBe(`/bzz/${up.reference}/`);
    bee.mode = "feed";
    expect(await checkRetrieval(efs, up)).toMatchObject({ status: "MUTABLE" });
    bee.mode = "ok";
    const none = await checkRetrieval(clientOf(bee, { swarm: [] }), up);
    expect(none).toMatchObject({ status: "POLICY_BLOCKED" });
    expect(none.reason?.detail).toContain("gateways.swarm");
  });

  it("hashes a streamed body without holding it, and stops at once when it runs longer", async () => {
    const big = new Uint8Array(3 * 1024 * 1024).map((_, i) => i & 0xff);
    const stream = (extra: number) => {
      let sent = 0;
      return {
        getReader: () => ({
          read: async () => {
            if (sent >= big.length + extra) return { done: true };
            const n = Math.min(64 * 1024, big.length + extra - sent);
            const part = new Uint8Array(n).map((_, i) => (sent + i) & 0xff);
            sent += n;
            return { done: false, value: part };
          },
          cancel: async () => {},
        }),
      };
    };
    let extra = 0;
    const fetch: FetchLike = async () => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      text: async () => "",
      arrayBuffer: async () => {
        throw new Error("buffered");
      },
      body: stream(extra),
    });
    const efs = createEfs({
      rpcs: ["http://127.0.0.1:1"],
      deployment,
      fetch,
      gateways: { swarm: ["https://bee.example"], maxBytes: 1024n }, // the cap is for buffered reads only
    });
    const claim = {
      locator: `bzz://${"ab".repeat(32)}/`,
      length: BigInt(big.length),
      sha256: sha256(big),
    };
    expect((await checkRetrieval(efs, claim)).status).toBe("VERIFIED");
    extra = 1;
    expect(await checkRetrieval(efs, claim)).toMatchObject({
      status: "MISMATCH",
      attempts: [{ outcome: "MISMATCH", detail: "longer than the file" }],
    });
  });

  it("refuses what planning refuses (MISUSE), never repeating an encrypted reference", async () => {
    const key = "5ec2e7".padEnd(64, "f");
    const efs = clientOf(mockBee());
    await expect(
      checkRetrieval(efs, {
        locator: `bzz://${"ab".repeat(32)}${key}/`,
        length: 1n,
        sha256: sha256(KITE),
      }),
    ).rejects.toMatchObject({ code: "MISUSE" });
  });
});

describe("planning reads an external location first (verify, default true)", () => {
  const writer = { principal: `0x${"0".repeat(24)}${"11".repeat(20)}` as PrincipalId };
  const folder = { kind: "folder" as const, directory: deployment.root.directoryRecordId };

  it("LOCATION_UNVERIFIED with the check, before the chain is read; verify: false goes on to the chain", async () => {
    const bee = mockBee();
    const up = await uploaded(bee);
    const efs = clientOf(bee);
    bee.mode = "wrong-bytes";
    const content = {
      kind: "external" as const,
      length: up.length,
      sha256: up.sha256,
      locator: up.locator,
    };
    const created = await planCreateFile(efs, writer, { folder, name: "kite.txt", content });
    expect(created).toMatchObject({ status: "LOCATION_UNVERIFIED", check: { status: "MISMATCH" } });
    const reads = () =>
      bee.log.filter((l) => l.method === "GET" && l.path.startsWith("/bzz/")).length;
    expect(reads()).toBe(1); // the check, and nothing else
    const edited = await planEditFile(efs, writer, {
      file: { kind: "file", subject: `0x${"cd".repeat(32)}` as SubjectId },
      base: { kind: "revision", recordId: `0x${"ef".repeat(32)}` as RecordId },
      content,
    });
    expect(edited).toMatchObject({ status: "LOCATION_UNVERIFIED", check: { status: "MISMATCH" } });
    const added = await planAddLocation(efs, writer, { content });
    expect(added).toMatchObject({ status: "LOCATION_UNVERIFIED", check: { status: "MISMATCH" } });
    // Opted out: no read of the location, and planning goes on to the chain (which this test does not have).
    const gets = reads();
    const skipped = await planCreateFile(efs, writer, {
      folder,
      name: "kite.txt",
      content: { ...content, verify: false },
    });
    expect(skipped.status).toBe("UNKNOWN");
    expect(reads()).toBe(gets);
  });
});

describe("bzz:// is never streamed unverified (D4)", () => {
  const fileAt = (locator: string, bytes = KITE): OpenedFile => ({
    file: `0x${"01".repeat(32)}` as SubjectId,
    revision: `0x${"02".repeat(32)}` as RecordId,
    author: null,
    size: BigInt(bytes.length),
    sha256: sha256(bytes) as Hex,
    layout: "external",
    locations: [{ scheme: "bzz", uri: locator }],
  });

  it("emits only bytes already verified; wrong bytes emit nothing", async () => {
    const bee = mockBee();
    const up = await uploaded(bee);
    const efs = clientOf(bee);
    const chunks: Uint8Array[] = [];
    const ok = unverifiedChunks(efs, fileAt(up.locator));
    for await (const c of ok) chunks.push(c);
    expect((await ok.result).grade).toBe("VERIFIED");
    expect(new TextDecoder().decode(chunks[0])).toBe("a kite on Swarm\n");

    bee.mode = "wrong-bytes";
    const bad = unverifiedChunks(clientOf(bee), fileAt(up.locator));
    const got: Uint8Array[] = [];
    await expect(
      (async () => {
        for await (const c of bad) got.push(c);
      })(),
    ).rejects.toThrow(/STREAM_FAILED|stream stopped/);
    expect(got).toEqual([]);
    expect((await bad.result).grade).toBe("MISMATCH");
    expect((await bad.result).emitted).toBe(0n);
  });
});
