// SPDX-License-Identifier: MIT
// Paired runs of acquireFile and readBytes over the same file, fetch and policy: the two location loops must try the
// same locations in the same order, follow the same hops and record the same outcomes (issue 97 draft, Codex's
// pull 101 review). Node, where getChecked walks redirects itself; in a browser the browser follows them.
import { describe, expect, it } from "vitest";
import deployment from "../fixtures/rpc/deployment.json" with { type: "json" };
import { createEfs } from "../src/client.ts";
import { acquireFile } from "../src/files/acquire.ts";
import { readBytes } from "../src/files/bytes.ts";
import { digestBytes, externalFile, routedFetch, testSink } from "./acquire-fixture.ts";

const G1 = "https://g1.example/file.bin";
const G2 = "https://g2.example/file.bin";
const G3 = "https://g3.example/file.bin";
const CID = "ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";
const bytes = new Uint8Array([1, 2, 3]);
const sha = digestBytes(bytes);
const body = (b: Uint8Array) => () => new Response(b.slice());
const hop = (to: string) => () => new Response(null, { status: 302, headers: { location: to } });

/** What a loop did with the file's own locations: order, origin, outcome (skips and the digest list aside). */
const walk = (attempts: readonly { location: string; outcome: string }[]) =>
  attempts
    .filter((a) => a.outcome !== "SKIPPED" && a.location !== "digest-list")
    .map((a) => `${a.location} ${a.outcome}`);

async function pair(
  routes: Record<string, () => Response>,
  uris: string[],
  gateways: { allowSchemes: string[]; ipfs?: string[] } = { allowSchemes: ["https", "ipfs"] },
) {
  const make = (fetch: never) =>
    createEfs({
      rpcs: ["https://rpc.example.net/"],
      deployment,
      fetch,
      gateways: { ...gateways, timeoutMs: 5_000 } as never,
    });
  const a = routedFetch(routes);
  const r = await readBytes(make(a.fetch), externalFile(3, sha, uris), { otherLocations: false });
  const b = routedFetch(routes);
  const q = await acquireFile(make(b.fetch), externalFile(3, sha, uris), {
    budget: { maxFileBytes: 10n, transferBudget: 100n, deadlineMs: 5_000 },
    staging: testSink(),
  });
  if (q.grade === "VERIFIED") await q.file.release();
  return {
    read: { grade: r.grade, walk: walk(r.attempts), calls: a.calls, blocked: r.blockedOrigins },
    acquire: {
      grade: q.grade,
      walk: walk(q.attempts),
      calls: b.calls,
      blocked: q.grade === "VERIFIED" ? undefined : q.blockedOrigins,
    },
  };
}

describe("acquireFile and readBytes walk a file's own locations alike (paired)", () => {
  it("ordering: a failed first location, then the second", async () => {
    const p = await pair({ [G2]: body(bytes) }, [G1, G2]);
    expect(p.acquire).toEqual(p.read);
    expect(p.read.walk).toEqual(["https://g1.example FAILED", "https://g2.example VERIFIED"]);
  });

  it("a wrong first body, then the right one", async () => {
    const p = await pair({ [G1]: body(new Uint8Array([9, 9, 9])), [G2]: body(bytes) }, [G1, G2]);
    expect(p.acquire).toEqual(p.read);
    expect(p.read.walk).toEqual(["https://g1.example MISMATCH", "https://g2.example VERIFIED"]);
  });

  it("a redirect to another allowed origin: followed by both", async () => {
    const p = await pair({ [G1]: hop(G3), [G3]: body(bytes) }, [G1]);
    expect(p.acquire).toEqual(p.read);
    expect(p.read.calls).toEqual([G1, G3]);
    expect(p.read.grade).toBe("VERIFIED");
  });

  it("a redirect to a scheme the policy does not allow: refused by both, never requested", async () => {
    const p = await pair({ [G1]: hop("http://plain.example/file.bin") }, [G1]);
    expect(p.acquire).toEqual(p.read);
    expect(p.read.calls).toEqual([G1]);
    expect(p.read.walk).toEqual(["https://g1.example FAILED"]);
  });

  it("a blocked origin: the same attempts and the same blocked origins", async () => {
    const p = await pair({}, ["https://files.example.org/a.bin", CID], {
      allowSchemes: ["ipfs"],
      ipfs: ["https://gw1.example"],
    });
    expect(p.acquire).toEqual(p.read);
    expect(p.read.blocked).toEqual(["https://files.example.org"]);
  });
});
