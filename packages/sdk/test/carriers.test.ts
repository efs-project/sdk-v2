// SPDX-License-Identifier: MIT
// The carrier conformance suite: every content-addressed carrier (ipfs://, ar://, bzz://) runs the same checks. A new
// carrier is one adapter (src/content/carriers.ts), one GatewayConfig list and one row here.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sha256 } from "viem";
import { describe, expect, it } from "vitest";
import type { FetchLike } from "../src/chain/rpc.ts";
import { createEfs, type GatewayConfig } from "../src/client.ts";
import {
  ARWEAVE,
  CARRIERS,
  type Carrier,
  cidV0ToV1,
  IPFS,
  SWARM,
} from "../src/content/carriers.ts";
import { canonicalLocator, DEFAULT_GATEWAYS, planLocator } from "../src/content/locator.ts";
import type { Hex, RecordId, SubjectId } from "../src/core/hex.ts";
import { type OpenedFile, readBytes } from "../src/files/bytes.ts";

const deployment = JSON.parse(
  readFileSync(join(import.meta.dirname, "../fixtures/rpc/deployment.json"), "utf8"),
) as unknown;

interface Row {
  carrier: Carrier;
  /** GatewayConfig key. */
  list: "ipfs" | "arweave" | "swarm";
  /** A valid id in canonical form. */
  id: string;
  /** Locators that must plan, each with its canonical spelling. */
  canonical: [string, string][];
  /** Locators that must be refused, whatever the policy. */
  malformed: string[];
  /** The URL path a gateway is asked for, for `<scheme>://<id>/a%20b/c.txt`. */
  urlPath: string;
}

const CID1 = "bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy";
const CID0 = "QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG";
/** Canonical: the last character's two free bits are 0 ("s" is 44). */
const AR = "Z1a2b3c4d5e6f7g8h9i0j1k2l3m4n5o6p7q8r9s0t1s";
/** The trial's live public root (planning Reviews/2026-12-01-swarm-as-an-efs-carrier.md). */
const REF = "b09360f92e680471745d7e399f514c590b07609d741203f78ac021f03b4cdc9a";

const ROWS: Row[] = [
  {
    carrier: IPFS,
    list: "ipfs",
    id: CID1,
    canonical: [
      [`ipfs://${CID1}`, `ipfs://${CID1}`],
      [`ipfs://${CID1}/`, `ipfs://${CID1}`],
      [`IPFS://${CID1}/a/b.txt`, `ipfs://${CID1}/a/b.txt`],
      [`ipfs:${CID1}`, `ipfs://${CID1}`],
      [`ipfs://${CID0}`, `ipfs://${cidV0ToV1(CID0)}`],
      [`ipfs://${CID1}/a%20b/%41.txt`, `ipfs://${CID1}/a%20b/A.txt`],
      // efs/locators/1: every byte outside A-Z a-z 0-9 - . _ ~ is %XX in uppercase hex.
      [`ipfs://${CID1}/it's(1)!*~.txt`, `ipfs://${CID1}/it%27s%281%29%21%2A~.txt`],
      [`ipfs://${CID1}/%c3%a9`, `ipfs://${CID1}/%C3%A9`],
      // Any multibase this SDK reads becomes lowercase base32 (vectors computed independently).
      [`ipfs://${CID1.toUpperCase()}`, `ipfs://${CID1}`],
      ["ipfs://zb2rhk6GMPQF3hfzwXTaNYFLKomMeC6UXdUt6jZKPpeVirLtV", `ipfs://${CID1}`],
      ["ipfs://k2cwuedmosc65hhh0bee97q5jx3fe55tiyqzep8vgds83agps9dof3da", `ipfs://${CID1}`],
      [
        "ipfs://f01551220c7d01489080858c500065836c658f847a6ca67c4864619212be4f8200e4bbace",
        `ipfs://${CID1}`,
      ],
    ],
    malformed: [
      "ipfs://not-a-cid",
      `ipfs://${CID1}/../x`,
      `ipfs://${CID1}/%2e%2e/x`,
      `ipfs://${CID1}?x=1`,
      `ipfs://${CID1}#f`,
      `ipfs://${CID1.slice(0, -1)}`, // a truncated multihash
      `ipfs://B${CID1.slice(1)}`, // an uppercase base with lowercase digits
      "ipfs://bafy",
      "ipfs://zzzz",
      `ipfs://${CID1}/a%2Fb`,
    ],
    urlPath: `/ipfs/${CID1}/a%20b/c.txt`,
  },
  {
    carrier: ARWEAVE,
    list: "arweave",
    id: AR,
    canonical: [
      [`ar://${AR}`, `ar://${AR}`],
      [`ar://${AR}/`, `ar://${AR}`],
      [`AR://${AR}/x`, `ar://${AR}/x`],
      // 258 bits in 43 characters: the last one's two low bits are free, so t, u and v name the same 32 bytes as s
      // (S-1). The one spelling clears them, as the encoder does.
      [`ar://${AR.slice(0, 42)}t`, `ar://${AR}`],
      [`ar://${AR.slice(0, 42)}u/x`, `ar://${AR}/x`],
      [`ar://${AR.slice(0, 42)}v`, `ar://${AR}`],
      [`ar://${"Q".repeat(39)}Dt_X`, `ar://${"Q".repeat(39)}Dt_U`],
      [`ar://${"Q".repeat(42)}_`, `ar://${"Q".repeat(42)}8`],
    ],
    malformed: ["ar://short", `ar://${AR}/../x`, `ar://${AR}?x`],
    urlPath: `/${AR}/a%20b/c.txt`,
  },
  {
    carrier: SWARM,
    list: "swarm",
    id: REF,
    canonical: [
      [`bzz://${REF}`, `bzz://${REF}/`],
      [`bzz://${REF}/`, `bzz://${REF}/`],
      [`BZZ://${REF.toUpperCase()}`, `bzz://${REF}/`],
      [`bzz:${REF}`, `bzz://${REF}/`],
      [`bzz://${REF}/a/b.txt`, `bzz://${REF}/a/b.txt`],
      [`bzz://${REF}/a%20b/%41/`, `bzz://${REF}/a%20b/A/`],
    ],
    malformed: [
      `bzz://${REF}${REF}`,
      "bzz://abc",
      `bzz://${"g".repeat(64)}`,
      `bzz://${REF}/../x`,
      `bzz://${REF}?x`,
      `bzz://${REF}#f`,
    ],
    urlPath: `/bzz/${REF}/a%20b/c.txt`,
  },
];

const TEXT = new TextEncoder().encode("carried elsewhere\n");
const WRONG = new TextEncoder().encode("carried elsewherE\n");
const file = (uri: string): OpenedFile => ({
  file: `0x${"01".repeat(32)}` as SubjectId,
  revision: `0x${"02".repeat(32)}` as RecordId,
  author: null,
  revisionPublisher: `0x${"0".repeat(64)}` as never,
  size: BigInt(TEXT.length),
  sha256: sha256(TEXT) as Hex,
  layout: "external",
  locations: [{ scheme: uri.split(":")[0] as string, uri }],
});

type Route = { body?: Uint8Array; status?: number; location?: string; length?: string };
/** A fake network: per URL prefix, a response. Records every URL fetched and the init it was fetched with. */
function net(routes: Record<string, Route>) {
  const log: { url: string; redirect?: string; credentials?: string }[] = [];
  const fetch: FetchLike = async (url, init) => {
    log.push({
      url,
      ...(init.redirect ? { redirect: init.redirect } : {}),
      ...((init as { credentials?: string }).credentials
        ? { credentials: (init as { credentials?: string }).credentials }
        : {}),
    });
    const key = Object.keys(routes).find((k) => url.startsWith(k));
    const r: Route = key ? (routes[key] as Route) : { status: 404 };
    const status = r.status ?? (r.location ? 302 : 200);
    const body = r.body ?? new Uint8Array();
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: {
        get: (n: string) =>
          n === "location"
            ? (r.location ?? null)
            : n === "content-length"
              ? (r.length ?? String(body.length))
              : null,
      },
      text: async () => "",
      arrayBuffer: async () => body.slice().buffer,
    };
  };
  return { fetch, log };
}
const client = (fetch: FetchLike, gateways: GatewayConfig) =>
  createEfs({ rpcs: ["http://127.0.0.1:1"], deployment, fetch, gateways });

for (const row of ROWS) {
  const { carrier, list, id } = row;
  const scheme = carrier.scheme;
  const loc = `${scheme}://${id}`;
  const policy = (gws: string[]) => ({ ...DEFAULT_GATEWAYS, [list]: gws });

  describe(`carrier ${scheme}:// (conformance)`, () => {
    it("names its own gateway list and scheme", () => {
      expect(carrier.gateways).toBe(list);
      expect(CARRIERS[scheme]).toBe(carrier);
      expect(DEFAULT_GATEWAYS.allowSchemes).toContain(scheme);
    });

    it("plans its grammar vectors, and writes each in one canonical spelling", () => {
      for (const [input, canonical] of row.canonical) {
        expect(planLocator(input, policy(["https://gw.example"])).ok, input).toBe(true);
        expect(canonicalLocator(input), input).toBe(canonical);
        expect(canonicalLocator(canonical), `${input} (idempotent)`).toBe(canonical);
      }
    });

    it("refuses malformed ids and paths, whatever the policy", () => {
      for (const bad of row.malformed) {
        expect(planLocator(bad, policy(["https://gw.example"])), bad).toMatchObject({
          ok: false,
          why: "MALFORMED",
        });
        expect(canonicalLocator(bad), bad).toBeNull();
      }
    });

    it("builds one URL per gateway, in the app's order, with the path encoded", () => {
      const r = planLocator(
        `${loc}/a%20b/c.txt`,
        policy(["https://a.example/", "https://b.example"]),
      );
      expect(r).toMatchObject({
        ok: true,
        urls: [`https://a.example${row.urlPath}`, `https://b.example${row.urlPath}`],
      });
    });

    it("is blocked by policy until the app names a gateway (rule no-gateway), naming the option", async () => {
      expect(planLocator(loc, DEFAULT_GATEWAYS)).toMatchObject({
        ok: false,
        why: "POLICY_BLOCKED",
        rule: "no-gateway",
      });
      const n = net({});
      const r = await readBytes(client(n.fetch, {}), file(loc));
      expect(r.grade).toBe("POLICY_BLOCKED");
      expect(r.reason?.detail).toContain(`gateways.${list}`);
      expect(n.log.filter((x) => !x.url.startsWith("http://127.0.0.1:1"))).toEqual([]); // the app's own RPC only
    });

    it("is blocked by scheme when the app leaves it out of allowSchemes", () => {
      expect(
        planLocator(loc, { ...policy(["https://gw.example"]), allowSchemes: ["data"] }),
      ).toMatchObject({ ok: false, why: "POLICY_BLOCKED", rule: "scheme" });
    });

    it("fails over past a gateway serving the wrong bytes, and labels attempts by origin only", async () => {
      const n = net({
        "https://bad.example": { body: WRONG },
        "https://good.example": { body: TEXT },
      });
      const r = await readBytes(
        client(n.fetch, { [list]: ["https://bad.example", "https://good.example"] }),
        file(`${loc}/a.txt`),
      );
      expect(r.grade).toBe("VERIFIED");
      expect(r.attempts).toEqual([
        { location: "https://bad.example", outcome: "MISMATCH" },
        { location: "https://good.example", outcome: "VERIFIED" },
      ]);
      for (const a of r.attempts) expect(JSON.stringify(a)).not.toContain(id.slice(0, 12));
    });

    it("grades MISMATCH when every gateway serves the wrong bytes, UNAVAILABLE when none answers", async () => {
      const bad = net({
        "https://a.example": { body: WRONG },
        "https://b.example": { status: 500 },
      });
      const r = await readBytes(
        client(bad.fetch, { [list]: ["https://a.example", "https://b.example"] }),
        file(loc),
      );
      expect(r.grade).toBe("MISMATCH");
      expect(r.reason?.code).toBe("DIGEST_MISMATCH");
      const down = net({ "https://a.example": { status: 503 } });
      const u = await readBytes(client(down.fetch, { [list]: ["https://a.example"] }), file(loc));
      expect(u.grade).toBe("UNAVAILABLE");
      expect(u.reason?.code).toBe("GATEWAY_UNAVAILABLE");
    });

    it("bounds the body: a body longer than the file is refused, then the next gateway", async () => {
      const n = net({
        "https://big.example": { body: new Uint8Array([...TEXT, ...TEXT]) }, // the file, then more
        "https://ok.example": { body: TEXT },
      });
      const r = await readBytes(
        client(n.fetch, { [list]: ["https://big.example", "https://ok.example"] }),
        file(loc),
      );
      expect(r.grade).toBe("VERIFIED");
      expect(r.attempts[0]?.location).toBe("https://big.example");
      expect(r.attempts[0]?.outcome).not.toBe("VERIFIED");
      expect(r.attempts[1]).toEqual({ location: "https://ok.example", outcome: "VERIFIED" });
    });

    // Under Content-Encoding a declared length is the compressed size: never a reason to refuse the bytes.
    it("a declared length over maxBytes is no refusal: the bytes decide", async () => {
      const n = net({ "https://big.example": { body: TEXT, length: "999999999" } });
      const r = await readBytes(client(n.fetch, { [list]: ["https://big.example"] }), file(loc));
      expect(r.grade).toBe("VERIFIED");
    });

    it("follows its redirect rule", async () => {
      const n = net({
        "https://gw.example/hop": { body: TEXT },
        "https://gw.example": { location: "https://gw.example/hop" },
        "https://elsewhere.example": { body: TEXT },
        "https://next.example": { body: TEXT },
      });
      const r = await readBytes(
        client(n.fetch, { [list]: ["https://gw.example", "https://next.example"] }),
        file(loc),
      );
      expect(r.grade).toBe("VERIFIED");
      if (carrier.redirects === "within-gateway") {
        expect(r.attempts).toEqual([{ location: "https://gw.example", outcome: "VERIFIED" }]);
        expect(n.log.map((x) => x.url)).toContain("https://gw.example/hop");
      } else {
        expect(r.attempts[0]).toMatchObject({ location: "https://gw.example", outcome: "FAILED" });
        expect(n.log.map((x) => x.url)).not.toContain("https://gw.example/hop");
      }
    });

    it("sends no cookies to a gateway", async () => {
      const n = net({ "https://gw.example": { body: TEXT } });
      await readBytes(client(n.fetch, { [list]: ["https://gw.example"] }), file(loc));
      expect(n.log[0]?.credentials).toBe("omit");
    });
  });
}

describe("CIDv0 to CIDv1", () => {
  it("names the same dag-pb sha2-256 content in base32", () => {
    // The go-ipfs empty directory, in both versions.
    expect(cidV0ToV1("QmUNLLsPACCz1vLxQVkXqqLX5R1X345qqfHbsf67hvA3Nn")).toBe(
      "bafybeiczsscdsbs7ffqz55asqdf3smv6klcw3gofszvwlyarci47bgf354",
    );
    expect(cidV0ToV1("Qmshort")).toBeNull();
  });
});
