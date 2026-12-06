// SPDX-License-Identifier: MIT
// The gateway lists are the app's own configuration: checked once, loudly, at createEfs (MISUSE), and a refused
// entry is never echoed (it may carry a token). An entry is an http(s) origin with an optional path prefix: no
// credentials, query or fragment. Plain http needs allowInsecureHttp unless the host is the app's own machine or
// network (a local node). The private-host and plain-http opt-ins govern locations strangers publish; a gateway the
// app names is trusted config and does not need them, so naming a local node never opens private hosts to strangers.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sha256 } from "viem";
import { describe, expect, it } from "vitest";
import { createEfs, type GatewayConfig } from "../src/client.ts";
import { EfsFault } from "../src/core/errors.ts";
import type { Hex, RecordId, SubjectId } from "../src/core/hex.ts";
import { readBytes } from "../src/files/bytes.ts";

const deployment = JSON.parse(
  readFileSync(join(import.meta.dirname, "../fixtures/rpc/deployment.json"), "utf8"),
) as unknown;
const make = (gateways: GatewayConfig) =>
  createEfs({ rpcs: ["http://127.0.0.1:1"], deployment, gateways });
const fault = (gateways: unknown): EfsFault => {
  try {
    make(gateways as GatewayConfig);
  } catch (e) {
    if (e instanceof EfsFault) return e;
    throw e;
  }
  throw new Error("createEfs accepted it");
};

describe("gateway lists at createEfs", () => {
  it("accepts origins and path prefixes, normalized (trailing slash dropped, host lowercased)", () => {
    const efs = make({
      ipfs: ["https://GW.example/", "https://gw.example/prefix/", "http://127.0.0.1:8080"],
      arweave: ["https://arweave.net"],
    });
    expect(efs.gateways.ipfs).toEqual([
      "https://gw.example",
      "https://gw.example/prefix",
      "http://127.0.0.1:8080",
    ]);
    expect(efs.gateways.arweave).toEqual(["https://arweave.net"]);
    expect(Object.isFrozen(efs.gateways.ipfs)).toBe(true);
  });

  it("a local node over plain http needs no opt-in; a public host over plain http does", () => {
    for (const local of ["http://localhost:8080", "http://192.168.1.5:5001", "http://[::1]:8080"])
      expect(() => make({ ipfs: [local] }), local).not.toThrow();
    expect(() => make({ ipfs: ["https://10.0.0.5"] })).not.toThrow();
    expect(fault({ ipfs: ["http://gw.example"] }).message).toContain("allowInsecureHttp");
    expect(() => make({ ipfs: ["http://gw.example"], allowInsecureHttp: true })).not.toThrow();
  });

  it("a local gateway never opens private hosts or plain http to a record's own locations", async () => {
    const seen: string[] = [];
    const fetch = (async (url: string) => {
      seen.push(url);
      throw new Error("offline");
    }) as never;
    const efs = createEfs({
      rpcs: ["http://127.0.0.1:1"],
      deployment,
      fetch,
      gateways: { swarm: ["http://127.0.0.1:1633"], allowSchemes: ["https", "http", "bzz"] },
    });
    const text = new TextEncoder().encode("x");
    const r = await readBytes(efs, {
      file: `0x${"01".repeat(32)}` as SubjectId,
      revision: `0x${"02".repeat(32)}` as RecordId,
      author: null,
      revisionPublisher: `0x${"0".repeat(64)}` as never,
      size: 1n,
      sha256: sha256(text) as Hex,
      layout: "external",
      locations: [
        { scheme: "https", uri: "https://10.0.0.7/probe" },
        { scheme: "http", uri: "http://intranet.example/probe" },
      ],
    });
    expect(r.grade).toBe("POLICY_BLOCKED");
    expect(r.reason?.detail).toContain(
      "https://10.0.0.7: a private or local host needs gateways.allowPrivateHosts",
    );
    expect(r.reason?.detail).toContain(
      "http://intranet.example: plain http needs gateways.allowInsecureHttp",
    );
    expect(
      seen.filter((u) => !u.startsWith("http://127.0.0.1:1/") && u !== "http://127.0.0.1:1"),
    ).toEqual([]);
  });

  it("isPrivateHost is exported for a link step: judged on the parsed hostname", async () => {
    const { isPrivateHost } = await import("../src/index.ts");
    for (const raw of [
      "https://127.1/x",
      "https://0x7f.0.0.1/",
      "https://[::ffff:7f00:1]/",
      "https://10.0.0.7/",
      "https://printer.local/",
    ])
      expect(isPrivateHost(new URL(raw).hostname), raw).toBe(true);
    expect(isPrivateHost(new URL("https://files.example.org/a").hostname)).toBe(false);
  });

  it("refuses a malformed entry, naming the list and index, never the entry", () => {
    const cases: [unknown, string][] = [
      [["https://user:SECRET@gw.example"], "credentials"],
      [["https://gw.example/?token=SECRET"], "query or fragment"],
      [["https://gw.example/#SECRET"], "query or fragment"],
      [["ftp://SECRET.example"], "http(s)"],
      [["SECRET"], "http(s)"],
      [["https://gw.example/SECRET path"], "whitespace"],
      [["https://gw.example\\SECRET"], "backslash"],
      [[42], "string"],
    ];
    for (const [list, words] of cases) {
      const f = fault({
        arweave: ["https://ok.example"],
        ipfs: ["https://ok.example", ...(list as unknown[])],
      });
      expect(f.code).toBe("MISUSE");
      expect(f.message, String(list)).toContain("gateways.ipfs[1]");
      expect(f.message, String(list)).toContain(words);
      expect(JSON.stringify({ m: f.message, d: f.details })).not.toContain("SECRET");
    }
    expect(fault({ ipfs: "https://gw.example" }).message).toContain(
      "gateways.ipfs must be an array",
    );
  });
});
