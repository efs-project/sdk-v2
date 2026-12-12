// SPDX-License-Identifier: MIT
// web3:// reads (ERC-6860 / ERC-5219 / ERC-7617) against the fixture's real EfsWeb3Gateway: through the client's
// own RPC, chunk by chunk, verified against the file's sha256 like any external location.
import { readFileSync } from "node:fs";
import { describe, expect, inject, it } from "vitest";
import type { FetchLike } from "../../src/chain/rpc.ts";
import { createEfs } from "../../src/client.ts";
import type { Hex, RecordId, SubjectId } from "../../src/core/hex.ts";
import { type OpenedFile, openFile, readBytes } from "../../src/files/bytes.ts";
import { fileChunks } from "../../src/files/stream.ts";
import { unverifiedChunks } from "../../src/files/unverified.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8")) as {
  chainId: number;
  readers: { web3Gateway: { address: string; seedUrl: string } };
  seed: { files: { name: string; subjectId: string; length: number; sha256: string }[] };
};
const seed = (name: string) =>
  deployment.seed.files.find((f) => f.name === name) as {
    subjectId: string;
    length: number;
    sha256: string;
  };
// web3://<gateway>:<chain>/~efs/o/<root>/: the seed's files sit at the Realm root (efs-fixture-seed/6, contracts
// e51cfe9), and seedUrl names readme.txt there
const SEED_URL = deployment.readers.web3Gateway.seedUrl.replace(/readme\.txt$/, "");

let calls: string[] = [];
// No byte cache: several tests claim the same digest on purpose, and each must reach the gateway.
const noBytes = { get: async () => undefined, put: async () => {} };
const efs = createEfs({
  rpcs: [fixture.rpcUrl],
  deployment,
  cache: { bytes: noBytes },
  onRequest: (e) => {
    calls.push(...e.methods);
  },
});

/** An external file whose only location is `uri`, claiming the seed file's size and digest. */
const at = (uri: string, name: string, over: Partial<OpenedFile> = {}): OpenedFile => ({
  file: seed(name).subjectId as SubjectId,
  revision: `0x${"11".repeat(32)}` as RecordId,
  author: null,
  revisionPublisher: `0x${"0".repeat(64)}` as never,
  size: BigInt(seed(name).length),
  sha256: seed(name).sha256 as Hex,
  layout: "external",
  locations: [{ scheme: "web3", uri }],
  ...over,
});

describe("web3:// reads (fixture gateway)", () => {
  it("reads a one-chunk file through the gateway, verified", async () => {
    const r = await readBytes(efs, at(`${SEED_URL}readme.txt`, "readme.txt"));
    expect(r.grade).toBe("VERIFIED");
    expect(new TextDecoder().decode(r.bytes)).toBe("Meeting at 10:00.\n");
    expect(r.attempts).toEqual([
      {
        location: `web3://${deployment.readers.web3Gateway.address.toLowerCase()}:${deployment.chainId}`,
        outcome: "VERIFIED",
      },
    ]);
  });

  it("follows web3-next-chunk across a 3-chunk file, byte-identical to the ledger read, on one endpoint", async () => {
    const ledger = await openFile(efs, {
      kind: "file",
      subject: seed("big.bin").subjectId as SubjectId,
    });
    if (ledger.status !== "PRESENT") throw new Error(ledger.status);
    const want = (await readBytes(efs, ledger.file)).bytes;
    calls = [];
    const r = await readBytes(efs, at(`${SEED_URL}big.bin`, "big.bin"));
    expect(r.grade).toBe("VERIFIED");
    expect(r.bytes).toEqual(want);
    // block + [resolveMode, first chunk] + two more chunks, each batch with the pin guard's eth_getBlockByHash first
    // (never a read); the chain check was done earlier on this client
    expect(calls).toEqual([
      "eth_getBlockByNumber",
      "eth_getBlockByHash",
      "eth_call",
      "eth_call",
      "eth_getBlockByHash",
      "eth_call",
      "eth_getBlockByHash",
      "eth_call",
    ]);
  });

  it("a gateway serving bytes that fail the claim is MISMATCH, never content", async () => {
    const r = await readBytes(
      efs,
      at(`${SEED_URL}readme.txt`, "readme.txt", { sha256: `0x${"00".repeat(32)}` as Hex }),
    );
    expect(r.grade).toBe("MISMATCH");
    expect(r.bytes).toBeUndefined();
    // Content-Length (the whole file) disagreeing with the claimed size stops before reading on.
    const short = await readBytes(efs, at(`${SEED_URL}big.bin`, "big.bin", { size: 19_999n }));
    expect(short.attempts[0]).toMatchObject({
      outcome: "MISMATCH",
      detail: "declares 20000 bytes",
    });
  });

  it("statuses are failures of the location: a missing file is UNAVAILABLE naming the status", async () => {
    const r = await readBytes(efs, at(`${SEED_URL}nope.txt`, "readme.txt"));
    expect(r.grade).toBe("UNAVAILABLE");
    expect(r.attempts[0]).toMatchObject({ outcome: "FAILED", detail: "web3 status 404" });
  });

  it("the seed's remote.txt: its own locator names a revision the gateway serves; a zero-address locator has no contract", async () => {
    // efs-fixture-seed/6 (contracts e51cfe9): remote.txt's locator is web3://<gateway>:<chainId>/~efs/v/<revision>
    // (before /6 it named the zero address)
    const direct = await openFile(efs, {
      kind: "file",
      subject: seed("remote.txt").subjectId as SubjectId,
    });
    if (direct.status !== "PRESENT") throw new Error(direct.status);
    const own = await readBytes(efs, direct.file);
    expect(own.grade).toBe("VERIFIED");
    expect(own.attempts.map((a) => a.outcome)).toEqual(["VERIFIED"]);
    // through the gateway's path for the file, a 307 to its locator is followed through the policy
    const viaGateway = await readBytes(efs, {
      ...direct.file,
      locations: [{ scheme: "web3", uri: `${SEED_URL}remote.txt` }],
    });
    expect(viaGateway.attempts.map((a) => a.outcome)).toEqual(["REDIRECTED", "VERIFIED"]);
    expect(viaGateway.attempts[0]?.detail).toBe(direct.file.locations[0]?.uri);
    expect(viaGateway.grade).toBe("VERIFIED");
    const nowhere = await readBytes(
      efs,
      {
        ...direct.file,
        locations: [
          { scheme: "web3", uri: `web3://0x${"0".repeat(40)}:${deployment.chainId}/remote.txt` },
        ],
      },
      { otherLocations: false },
    );
    expect(nowhere.grade).toBe("UNAVAILABLE");
    expect(nowhere.attempts[0]?.detail).toMatch(/no contract at 0x0{40}/);
  });

  it("web3:// on another chain is unsupported (this client has no RPC there); web3 can be turned off", async () => {
    const other = SEED_URL.replace(`:${deployment.chainId}/`, ":1/");
    expect((await readBytes(efs, at(`${other}readme.txt`, "readme.txt"))).grade).toBe(
      "UNSUPPORTED_LOCATOR",
    );
    const off = createEfs({
      rpcs: [fixture.rpcUrl],
      deployment,
      gateways: { allowSchemes: ["ipfs", "ar", "data"] },
    });
    expect((await readBytes(off, at(`${SEED_URL}readme.txt`, "readme.txt"))).grade).toBe(
      "POLICY_BLOCKED",
    );
  });

  it("streams read web3:// locations too, verified before the first byte", async () => {
    const f = at(`${SEED_URL}big.bin`, "big.bin");
    let n = 0;
    for await (const p of fileChunks(efs, f, { windowBytes: 8160 })) n += p.length;
    expect(n).toBe(20_000);
    const u = unverifiedChunks(efs, f);
    let m = 0;
    for await (const p of u) m += p.length;
    expect(m).toBe(20_000);
    expect((await u.result).grade).toBe("VERIFIED");
  });
});

// A web3 location over the client's cap is TOO_LARGE before any request, so it never redirects: a redirect target is
// only ever queued for a file within the cap, and a gateway is only deferred (tried last) over it. The seed's
// remote.txt answers 307 to a web3 address with no contract; the https gateways are fakes on this client's fetch.
describe("web3 redirects and a deferred gateway (one queue)", () => {
  const TEXT = new TextEncoder().encode("Meeting at 10:00.\n"); // readme.txt's bytes, so its claim verifies
  /** Fake https gateways (per URL, the Content-Length they declare); everything else goes to the fixture's RPC. */
  const withGateways = (declared: Record<string, number>, maxBytes?: bigint) => {
    const fetched: string[] = [];
    const fetchImpl: FetchLike = async (url, init) => {
      if (!url.startsWith("https://")) {
        const res = await fetch(url, init as RequestInit);
        const text = await res.text();
        return {
          ok: res.ok,
          status: res.status,
          headers: res.headers,
          text: async () => text,
          arrayBuffer: async () => new ArrayBuffer(0),
        };
      }
      fetched.push(url);
      const length = declared[url];
      if (length === undefined)
        return {
          ok: false,
          status: 404,
          headers: { get: () => null },
          text: async () => "",
          arrayBuffer: async () => new ArrayBuffer(0),
        };
      const parts = [TEXT.slice(0, 8), TEXT.slice(8)];
      let i = 0;
      return {
        ok: true,
        status: 200,
        headers: { get: (n: string) => (n === "content-length" ? String(length) : null) },
        text: async () => "",
        arrayBuffer: async () => new ArrayBuffer(0),
        body: {
          getReader: () => ({
            read: async () =>
              i < parts.length ? { done: false, value: parts[i++] } : { done: true },
            cancel: async () => {},
          }),
        },
      };
    };
    const client = createEfs({
      rpcs: [fixture.rpcUrl],
      deployment,
      fetch: fetchImpl,
      cache: { bytes: noBytes },
      gateways: {
        allowSchemes: ["web3", "https"],
        ...(maxBytes !== undefined ? { maxBytes } : {}),
      },
    });
    return { client, fetched };
  };
  const A = "https://a.example/f";
  const B = "https://b.example/f";
  const file = (...https: string[]): OpenedFile => ({
    ...at(`${SEED_URL}remote.txt`, "readme.txt"),
    locations: [
      { scheme: "web3", uri: `${SEED_URL}remote.txt` },
      ...https.map((uri) => ({ scheme: "https", uri })),
    ],
  });
  const run = async (efs: ReturnType<typeof withGateways>["client"], f: OpenedFile) => {
    const u = unverifiedChunks(efs, f);
    const got: Uint8Array[] = [];
    for await (const p of u) got.push(p);
    return { bytes: new TextDecoder().decode(Buffer.concat(got)), result: await u.result };
  };

  it("within the cap: the redirect is followed in place, and an unlike length is read whole, not deferred", async () => {
    const g = withGateways({ [A]: 7, [B]: TEXT.length });
    const { bytes, result } = await run(g.client, file(A, B));
    expect(bytes).toBe("Meeting at 10:00.\n");
    expect(result.grade).toBe("VERIFIED");
    // the 307's target serves remote.txt's own bytes, not this file's (seed /6; before it, a zero address: FAILED)
    expect(result.attempts.map((a) => a.outcome)).toEqual(["REDIRECTED", "MISMATCH", "VERIFIED"]);
    expect(g.fetched).toEqual([A]);
  });

  it("over the cap: the web3 location is TOO_LARGE and never followed; the unlike gateway is tried last", async () => {
    const g = withGateways({ [A]: 7, [B]: TEXT.length }, 8n);
    const { bytes, result } = await run(g.client, file(A, B));
    expect(bytes).toBe("Meeting at 10:00.\n");
    expect(result.attempts.map((a) => a.outcome)).toEqual(["TOO_LARGE", "FAILED", "VERIFIED"]);
    expect(g.fetched).toEqual([A, B]);
    // With no other gateway, the deferred one is streamed last and verifies.
    const only = withGateways({ [A]: 7 }, 8n);
    const last = await run(only.client, file(A));
    expect(last.bytes).toBe("Meeting at 10:00.\n");
    expect(last.result.attempts.map((a) => a.outcome)).toEqual(["TOO_LARGE", "FAILED", "VERIFIED"]);
    expect(only.fetched).toEqual([A, A]);
  });
});
