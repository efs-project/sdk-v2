// SPDX-License-Identifier: MIT
// Swarm, writer side and the stream rule, against the mock Bee: upload and stamp (@efs/sdk/swarm), reading a location
// back before a record names it (checkRetrieval, ExternalContent.verify), and bzz:// never streamed unverified (D4).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { decodeFunctionData, encodeFunctionResult, parseAbi, sha256, toHex } from "viem";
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
import { held } from "./held.ts";
import { planner } from "./planner-writer.ts";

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
  if (up.status !== "UPLOADED") throw new Error(up.status);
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
    expect(enc).toMatchObject({ kind: "efs.swarmUpload", status: "BAD_ANSWER" });
    expect(JSON.stringify(enc)).not.toContain(key);
    const bee = mockBee();
    bee.mode = "unavailable";
    const down = await uploadToSwarm({ endpoint: bee.origin, bytes: KITE, fetch: bee.fetch });
    expect(down).toMatchObject({
      status: "UNAVAILABLE",
      httpStatus: 503,
      reason: { code: "GATEWAY_UNAVAILABLE", retry: "transient" },
    });
    bee.mode = "refuse-upload";
    expect(
      await uploadToSwarm({ endpoint: bee.origin, bytes: KITE, fetch: bee.fetch }),
    ).toMatchObject({
      status: "REFUSED",
      httpStatus: 402,
      reason: { retry: "never" },
    });
  });

  it("refuses a name with a control character or '/', and an empty one", async () => {
    const bee = mockBee();
    for (const name of ["", "a\nb", "a/b", "tab\there", "del\u007f", "lone\ud800"])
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
      ).status,
    ).toBe("UPLOADED");
    await expect(
      uploadToSwarm({ endpoint: "https://u:SECRET@bee.example", bytes: KITE, fetch: bee.fetch }),
    ).rejects.toThrow(/credentials/);
  });
});

describe("the mock Bee", () => {
  it("answers CORS preflights, exposes Swarm-Feed-Index, and hands every other URL to its fallback", async () => {
    const seen: string[] = [];
    const bee = mockBee({
      fallback: async (url) => {
        seen.push(url);
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          text: async () => "rpc",
          arrayBuffer: async () => new ArrayBuffer(0),
        };
      },
    });
    const pre = await bee.handle({ method: "OPTIONS", url: "/bzz" });
    expect(pre.status).toBe(204);
    expect(pre.headers["access-control-allow-origin"]).toBe("*");
    expect(pre.headers["access-control-allow-headers"]).toContain("swarm-postage-batch-id");
    const up = await uploaded(bee);
    bee.mode = "feed";
    const read = await bee.handle({ method: "GET", url: `/bzz/${up.reference}/` });
    expect(read.headers["access-control-expose-headers"]).toContain("swarm-feed-index");
    expect(read.headers["swarm-feed-index"]).toBeDefined();
    expect(await (await bee.fetch("http://127.0.0.1:8545", { method: "POST" })).text()).toBe("rpc");
    expect(seen).toEqual(["http://127.0.0.1:8545"]);
  });

  it("serveMockBee answers as its own origin, over HTTP", async () => {
    const { serveMockBee } = await import("../src/node/bee.ts");
    const served = await serveMockBee();
    try {
      expect(served.bee.origin).toBe(served.url);
      const up = await uploadToSwarm({ endpoint: served.url, bytes: KITE, name: "kite.txt" });
      expect(up.status).toBe("UPLOADED");
      const res = await fetch(`${served.url}/bzz/${up.status === "UPLOADED" ? up.reference : ""}/`);
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(KITE);
      expect(res.headers.get("access-control-allow-origin")).toBe("*");
    } finally {
      await served.close();
    }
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
    // A batch the Bee doesn't know: trying again won't help.
    const other = await swarmStamp({
      endpoint: bee.origin,
      batchId: "cd".repeat(32),
      fetch: bee.fetch,
    });
    expect(other).toMatchObject({
      status: "UNKNOWN",
      reason: { code: "GATEWAY_UNAVAILABLE", retry: "never" },
    });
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

describe("checkRetrieval, the review's cases", () => {
  it("a data: location is checked in hand", async () => {
    const efs = clientOf(mockBee());
    const claim = { length: BigInt(KITE.length), sha256: sha256(KITE) };
    expect(
      (await checkRetrieval(efs, { ...claim, locator: "data:text/plain,a%20kite%20on%20Swarm%0A" }))
        .status,
    ).toBe("VERIFIED");
    expect(
      (await checkRetrieval(efs, { ...claim, locator: "data:,another%20kite%0A" })).status,
    ).toBe("MISMATCH");
  });

  it("a web3:// location is read through the client's own RPC, on its own chain only", async () => {
    const abi = parseAbi([
      "function resolveMode() view returns (bytes32)",
      "function request(string[] resource, (string key, string value)[] params) view returns (uint16 statusCode, bytes body, (string key, string value)[] headers)",
    ]);
    const chainId = (deployment as unknown as { chainId: number }).chainId;
    let body: Uint8Array = KITE;
    const rpc = (async (_url: string, init: { body?: string }) => {
      const parsed = JSON.parse(init.body ?? "null");
      const reqs = Array.isArray(parsed) ? parsed : [parsed];
      const out = reqs.map((r: { id: number; method: string; params: unknown[] }) => {
        let result: unknown = null;
        if (r.method === "eth_chainId") result = `0x${chainId.toString(16)}`;
        if (r.method === "eth_getBlockByHash") result = held(r.params, 0x10); // the pin guard
        if (r.method === "eth_getBlockByNumber")
          result = {
            number: "0x10",
            hash: `0x${"bb".repeat(32)}`,
            timestamp: "0x1",
            parentHash: `0x${"aa".repeat(32)}`,
          };
        if (r.method === "eth_call") {
          const f = decodeFunctionData({ abi, data: (r.params[0] as { data: Hex }).data });
          result =
            f.functionName === "resolveMode"
              ? encodeFunctionResult({
                  abi,
                  functionName: "resolveMode",
                  result: `0x35323139${"0".repeat(56)}`,
                })
              : encodeFunctionResult({
                  abi,
                  functionName: "request",
                  result: [200, toHex(body), []],
                });
        }
        return { jsonrpc: "2.0", id: r.id, result };
      });
      const text = JSON.stringify(Array.isArray(parsed) ? out : out[0]);
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () => text,
        arrayBuffer: async () => new ArrayBuffer(0),
      };
    }) as unknown as FetchLike;
    const efs = createEfs({ rpcs: ["https://rpc.example/"], deployment, fetch: rpc });
    const claim = { length: BigInt(KITE.length), sha256: sha256(KITE) };
    const here = `web3://0x${"ab".repeat(20)}:${chainId}/kite.txt`;
    expect((await checkRetrieval(efs, { ...claim, locator: here })).status).toBe("VERIFIED");
    body = new TextEncoder().encode("a kite on SwarM\n");
    expect((await checkRetrieval(efs, { ...claim, locator: here })).status).toBe("MISMATCH");
    const elsewhere = `web3://0x${"ab".repeat(20)}:1/kite.txt`;
    expect((await checkRetrieval(efs, { ...claim, locator: elsewhere })).status).toBe(
      "UNSUPPORTED_LOCATOR",
    );
  });

  it("a compressed answer's Content-Length is not the file's: never a MISMATCH by itself", async () => {
    const fetch = (async () => ({
      ok: true,
      status: 200,
      headers: { get: (n: string) => (n === "content-length" ? "7" : null) }, // gzip's size, not the body's
      text: async () => "",
      arrayBuffer: async () => KITE.slice().buffer,
    })) as unknown as FetchLike;
    const efs = createEfs({
      rpcs: ["http://127.0.0.1:1"],
      deployment,
      fetch,
      gateways: { swarm: ["https://bee.example"] },
    });
    const claim = {
      locator: `bzz://${"ab".repeat(32)}/`,
      length: BigInt(KITE.length),
      sha256: sha256(KITE),
    };
    expect((await checkRetrieval(efs, claim)).status).toBe("VERIFIED");
  });

  it("a feed seen at any gateway settles it: MUTABLE, whatever another gateway serves", async () => {
    const feed = mockBee({ origin: "http://127.0.0.1:1633" });
    const plain = mockBee({ origin: "http://127.0.0.1:1634" });
    const up = await uploaded(feed);
    await uploaded(plain);
    feed.mode = "feed";
    const efs = createEfs({
      rpcs: ["http://127.0.0.1:1"],
      deployment,
      fetch: feed.fetch as unknown as FetchLike,
      gateways: { swarm: [feed.origin, plain.origin] },
    });
    const c = await checkRetrieval(efs, up);
    expect(c.status).toBe("MUTABLE");
    expect(c.attempts).toHaveLength(1);
  });

  it("planning an https location under the default policy names the option, and allowOrigins on the planner lifts it", async () => {
    const writer = planner({ principal: `0x${"0".repeat(24)}${"11".repeat(20)}` as PrincipalId });
    const folder = { kind: "folder" as const, directory: deployment.root.directoryRecordId };
    const fetch = (async (url: string) =>
      url.startsWith("https://files.example/")
        ? {
            ok: true,
            status: 200,
            headers: { get: () => null },
            text: async () => "",
            arrayBuffer: async () => KITE.slice().buffer,
          }
        : {
            ok: false,
            status: 404,
            headers: { get: () => null },
            text: async () => "",
            arrayBuffer: async () => new ArrayBuffer(0),
          }) as unknown as FetchLike;
    const efs = createEfs({ rpcs: ["http://127.0.0.1:1"], deployment, fetch });
    const content = {
      kind: "external" as const,
      length: BigInt(KITE.length),
      sha256: sha256(KITE),
      locator: "https://files.example/kite.txt",
    };
    const blocked = await planCreateFile(efs, writer, { folder, name: "kite.txt", content });
    expect(blocked).toMatchObject({
      status: "LOCATION_UNVERIFIED",
      check: { status: "POLICY_BLOCKED" },
    });
    if (blocked.status === "LOCATION_UNVERIFIED")
      expect(blocked.check.reason?.detail).toContain('allowOrigins: ["https://files.example"]');
    // With the origin allowed for this plan, the check passes and planning goes on (to a chain this test lacks).
    const allowed = await planCreateFile(
      efs,
      writer,
      { folder, name: "kite.txt", content },
      {
        allowOrigins: ["https://files.example"],
      },
    );
    expect(allowed.status).toBe("UNKNOWN");
  });
});

describe("planning reads an external location first (verify, default true)", () => {
  const writer = planner({ principal: `0x${"0".repeat(24)}${"11".repeat(20)}` as PrincipalId });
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
    revisionPublisher: `0x${"0".repeat(64)}` as never,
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
