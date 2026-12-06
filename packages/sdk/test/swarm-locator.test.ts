// SPDX-License-Identifier: MIT
// bzz:// as a first-class carrier: a 64-hex root read through the app's own Bee gateways, one canonical spelling for
// writers, and named refusals for what a record must never carry. An encrypted reference (128 hex) carries its
// decryption key, so it is refused and never echoed: not in a check, an attempt, an error or an opened file.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sha256 } from "viem";
import { describe, expect, it } from "vitest";
import type { FetchLike } from "../src/chain/rpc.ts";
import { createEfs } from "../src/client.ts";
import { decodeExternal } from "../src/content/codec.ts";
import {
  canonicalLocator,
  carriesEncryptedReference,
  DEFAULT_GATEWAYS,
  planLocator,
} from "../src/content/locator.ts";
import type { Hex, RecordId, SubjectId } from "../src/core/hex.ts";
import {
  externalLocation,
  follow,
  type LocationAttempt,
  type OpenedFile,
  type QueuedLocation,
  readBytes,
} from "../src/files/bytes.ts";
import { buildContent, checkContent } from "../src/files/plan.ts";
import { checkLocator } from "../src/index.ts";

const deployment = JSON.parse(
  readFileSync(join(import.meta.dirname, "../fixtures/rpc/deployment.json"), "utf8"),
) as unknown;
const REF = "b09360f92e680471745d7e399f514c590b07609d741203f78ac021f03b4cdc9a";
/** A 128-hex encrypted reference: the second half is the key, and must never appear anywhere. */
const KEY = "5ec2e7".padEnd(64, "f");
const ENCRYPTED = `bzz://${REF}${KEY}/`;

describe("checkLocator names why a bzz:// locator is refused", () => {
  it("accepts a 64-hex root, with or without the slash, any case", () => {
    for (const ok of [`bzz://${REF}`, `bzz://${REF}/`, `bzz://${REF.toUpperCase()}/a.txt`])
      expect(checkLocator(ok), ok).toEqual({ ok: true, scheme: "bzz" });
  });
  it("encrypted-reference: MALFORMED, never echoed", () => {
    const r = checkLocator(ENCRYPTED);
    expect(r).toMatchObject({ ok: false, why: "MALFORMED", rule: "encrypted-reference" });
    expect(JSON.stringify(r)).not.toContain(KEY);
  });
  it("encrypted-reference in any spelling or scheme: refused, never shown, never followed", () => {
    const ref128 = `${REF}${KEY}`;
    for (const bad of [
      `bzz://${ref128}#x`,
      `bzz://${ref128}?x`,
      `bzz://${ref128}:1633/`,
      `bzz://${ref128}.eth/`,
      `bzz://${ref128}a/`, // 129 hex
      `bzz://${REF}/${ref128}`,
      `https://gateway.example/bzz/${ref128}/`, // what a Bee gateway prints for an encrypted upload
      `https://gateway.example/bzz/${ref128}/kite.txt`,
      `https://gateway.example/prefix/bytes/${ref128}`,
      `http://localhost:1633/bzz/0x${ref128}/`,
      // The same rule as the v1 SDK (ADR-0021): any token of the percent-decoded locator with 128+ hex digits.
      `https://${ref128}.bzz.example/`, // a subdomain gateway
      `https://gateway.example/read?ref=${ref128}`, // a query value
      `https://gateway.example/bzz/${[...ref128].map((c) => `%${c.charCodeAt(0).toString(16)}`).join("")}/`, // escaped
      `https://gateway.example/bzz/${REF}-${KEY}/`, // two halves, one token
      `https://gateway.example/x/${ref128.toUpperCase()}`,
      `ipfs://bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy/${ref128}`,
      `https://cdn.example/files/${ref128}.bin`, // an unrelated SHA-512 name: refused too (a key can't be withdrawn)
    ]) {
      const r = checkLocator(bad);
      expect(r, bad).toMatchObject({ ok: false, why: "MALFORMED", rule: "encrypted-reference" });
      expect(JSON.stringify(r)).not.toContain(KEY);
      expect(canonicalLocator(bad), bad).toBeNull();
      expect(externalLocation(bad, `0x${"03".repeat(32)}` as RecordId), bad).not.toHaveProperty(
        "uri",
      );
    }
    // Tokens are counted apart (a 64-hex root and a 64-hex path segment are fine), and data: is exempt: its payload is
    // the file itself, not a locator.
    expect(checkLocator(`bzz://${REF}/${KEY}`)).toEqual({ ok: true, scheme: "bzz" });
    expect(checkLocator(`data:text/plain,${ref128}`)).toEqual({ ok: true, scheme: "data" });
    // Each run of escapes decoded as UTF-8: a fully escaped key is refused with or without a malformed escape beside it,
    // and an escaped non-ASCII name is no key, with or without one (a whole-URI decode with a raw fallback reads
    // escaped CJK beside a malformed escape as 128+ hex digits).
    const escaped = [...ref128].map((c) => `%${c.charCodeAt(0).toString(16)}`).join("");
    for (const key of [
      `https://gateway.example/bzz/${escaped}/`,
      `https://gateway.example/a%zz/bzz/${escaped}/`,
    ])
      expect(checkLocator(key), key).toMatchObject({ rule: "encrypted-reference" });
    const cjk = encodeURIComponent("中".repeat(60)); // 540 escaped bytes: their hex digits are bytes, not a key
    expect(checkLocator(`bzz://${REF}/${cjk}`)).toEqual({ ok: true, scheme: "bzz" });
    expect(carriesEncryptedReference(`https://files.example/${cjk}`)).toBe(false);
    expect(carriesEncryptedReference(`https://files.example/a%zz/${cjk}`)).toBe(false);
  });

  it("the shared key vectors (v1 sdk #12 and locators.json): every way a key hides, and what is not a key", () => {
    const key = (x: string) => expect(carriesEncryptedReference(x), JSON.stringify(x)).toBe(true);
    const notKey = (x: string) =>
      expect(carriesEncryptedReference(x), JSON.stringify(x)).toBe(false);
    // URL parsers delete tab, LF and CR, so they never split a key.
    for (const brk of ["\n", "\t", "\r\n", "\r"]) key(`https://gw.example/bzz/${REF}${brk}${KEY}/`);
    // The key's 64 bytes escaped as bytes (not text): each escape is still two hex digits.
    const raw = `${REF}${KEY}`
      .match(/../g)
      ?.map((b) => `%${b}`)
      .join("") as string;
    key(`https://gw.example/bzz/${raw}/`);
    // A non-ASCII character between the halves joins them (it is no separator).
    key(`https://gw.example/bzz/${REF}%C3%A9${KEY}/`);
    // Escaped, then escaped again.
    key(
      `https://gw.example/bzz/${[...`${REF}${KEY}`].map((c) => `%25${c.charCodeAt(0).toString(16)}`).join("")}/`,
    );
    // Full-width hex in a host label: host mapping turns it into hex.
    const wide = [...`${REF}${KEY}`]
      .map((c) =>
        String.fromCodePoint((/[0-9]/.test(c) ? 0xff10 - 0x30 : 0xff41 - 0x61) + c.charCodeAt(0)),
      )
      .join("");
    key(`https://${wide}.gw.example/`);
    // Not keys: escaped CJK beside a malformed escape; a no-break space (whitespace, as decodeURIComponent reads it).
    notKey(`https://gw.example/a%zz/${encodeURIComponent("中".repeat(60))}`);
    notKey(`https://gw.example/bzz/${REF}%C2%A0${KEY}/`);
    notKey(`https://gw.example/bzz/${REF}/${KEY}`);
    // A locator with an embedded tab or line break is never written: the stored string is not the URL readers fetch.
    for (const brk of ["\t", "\n", "\r"])
      expect(checkLocator(`https://files.example/a${brk}b.bin`), JSON.stringify(brk)).toMatchObject(
        {
          ok: false,
          why: "MALFORMED",
        },
      );
  });

  it("a redirect to an encrypted reference is never followed or repeated", () => {
    const queue: QueuedLocation[] = [];
    const attempts: LocationAttempt[] = [];
    const from = {
      address: `0x${"11".repeat(20)}`,
      chainId: 31337,
      resource: [],
      params: [],
    } as never;
    follow(queue, 0, `bzz://${REF}${KEY}/`, from, { scheme: "web3" }, 0, attempts, "web3://x");
    expect(queue).toEqual([]);
    expect(attempts).toEqual([
      {
        location: "web3://x",
        outcome: "FAILED",
        detail: "redirected to an encrypted Swarm reference, which is never read",
      },
    ]);
  });

  it("a locator longer than 2,048 bytes in its one spelling is not publishable", () => {
    const qm = "QmUNLLsPACCz1vLxQVkXqqLX5R1X345qqfHbsf67hvA3Nn";
    const pad = `ipfs://${qm}/${"z".repeat(2048 - 8 - qm.length)}`; // not hex: a 128-hex token is a key
    expect(pad.length).toBe(2048);
    expect(checkLocator(pad)).toMatchObject({ ok: false, rule: "not-publishable" }); // CIDv1 is 13 bytes longer
    expect(canonicalLocator(pad)).toBeNull();
    expect(checkLocator(`bzz://${REF}/${"(".repeat(700)}`)).toMatchObject({
      rule: "not-publishable",
    });
  });

  it("mutable-name: an IPNS key in CID form (codec libp2p-key) is a pointer, in any base", () => {
    // Computed independently: CIDv1, codec 0x72, identity multihash of an ed25519 key.
    for (const key of [
      "ipfs://k51qzi5uqu5dg6lcd99r9gmb963kgugjinxxggwy7o93oagk3f2eg3qcjh7127",
      "ipfs://bafzaajaiaejcaaabaibqibiga4eascqlbqgq4dyqcejbgfavcylrqgi2dmob2hq7",
      "ipfs://f0172002408011220000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f",
    ])
      expect(checkLocator(key), key).toMatchObject({
        ok: false,
        why: "UNSUPPORTED_LOCATOR",
        rule: "mutable-name",
      });
    // Content codecs are unchanged (raw, dag-pb).
    expect(
      checkLocator("ipfs://bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy"),
    ).toEqual({
      ok: true,
      scheme: "ipfs",
    });
  });

  it("mutable-name for every pointer an owner moves: an ipns:// name, a web3:// name", () => {
    expect(checkLocator("ipns://docs.ipfs.tech/concepts/")).toMatchObject({
      why: "UNSUPPORTED_LOCATOR",
      rule: "mutable-name",
    });
    expect(checkLocator("web3://efs.eth:1/docs/kite.txt")).toMatchObject({
      why: "UNSUPPORTED_LOCATOR",
      rule: "mutable-name",
    });
  });

  it("canonicalLocator is null for anything checkLocator refuses (never a repaired spelling)", () => {
    for (const refused of [
      "https://kite:secret@example.com/files/kite.txt",
      "https://example.com/files\\kite.txt",
      "data:text/plain",
      "web3://0x4e59b44847b379578588920ca78fbf26c0b4956c:1:2/docs/kite.txt",
      "magnet:?xt=urn:btih:abc",
    ])
      expect(canonicalLocator(refused), refused).toBeNull();
  });

  it("mutable-name: an ENS or other name is UNSUPPORTED_LOCATOR (it can be pointed elsewhere later)", () => {
    for (const name of ["bzz://efs.eth", "bzz://efs.eth/index.html", "bzz://swarm.example.org/"])
      expect(checkLocator(name), name).toMatchObject({
        ok: false,
        why: "UNSUPPORTED_LOCATOR",
        rule: "mutable-name",
      });
  });
  it("bad-id and bad-path: MALFORMED", () => {
    expect(checkLocator("bzz://abc")).toMatchObject({ why: "MALFORMED", rule: "bad-id" });
    expect(checkLocator(`bzz://${REF.slice(1)}`)).toMatchObject({ rule: "bad-id" });
    expect(checkLocator(`bzz://${REF}/../x`)).toMatchObject({ why: "MALFORMED", rule: "bad-path" });
    expect(checkLocator("ipfs://not-a-cid")).toMatchObject({ why: "MALFORMED", rule: "bad-id" });
  });
});

describe("reading bzz://", () => {
  it("is blocked by policy until the app names a Bee (gateways.swarm), then asks GET <bee>/bzz/<ref>/", () => {
    expect(DEFAULT_GATEWAYS.swarm).toEqual([]);
    expect(planLocator(`bzz://${REF}`, DEFAULT_GATEWAYS)).toMatchObject({
      why: "POLICY_BLOCKED",
      rule: "no-gateway",
    });
    expect(
      planLocator(`bzz://${REF}`, { ...DEFAULT_GATEWAYS, swarm: ["http://localhost:1633"] }),
    ).toMatchObject({ ok: true, urls: [`http://localhost:1633/bzz/${REF}/`] });
  });

  it("an encrypted reference on chain is never fetched or echoed by a read", async () => {
    const loc = externalLocation(ENCRYPTED, `0x${"03".repeat(32)}` as RecordId);
    expect(loc).toEqual({ scheme: "bzz", descriptor: `0x${"03".repeat(32)}` });
    const log: string[] = [];
    const fetch: FetchLike = async (url) => {
      log.push(url);
      throw new Error("never");
    };
    const text = new TextEncoder().encode("x");
    const file: OpenedFile = {
      file: `0x${"01".repeat(32)}` as SubjectId,
      revision: `0x${"02".repeat(32)}` as RecordId,
      author: null,
      revisionPublisher: `0x${"0".repeat(64)}` as never,
      size: 1n,
      sha256: sha256(text) as Hex,
      layout: "external",
      locations: [loc],
    };
    const efs = createEfs({
      rpcs: ["http://127.0.0.1:1"],
      deployment,
      fetch,
      gateways: { swarm: ["https://bee.example"] },
    });
    const r = await readBytes(efs, file);
    expect(r.grade).not.toBe("VERIFIED");
    expect(log.filter((u) => !u.startsWith("http://127.0.0.1:1"))).toEqual([]); // the app's own RPC only
    expect(JSON.stringify(r, (_, v) => (typeof v === "bigint" ? String(v) : v))).not.toContain(KEY);
    // Every other locator keeps its uri.
    expect(externalLocation(`bzz://${REF}/`, `0x${"03".repeat(32)}` as RecordId)).toMatchObject({
      uri: `bzz://${REF}/`,
    });
  });
});

describe("writers publish one spelling", () => {
  const types = {
    bytes: `0x${"b1".repeat(32)}` as Hex,
    span: `0x${"b2".repeat(32)}` as Hex,
    content: `0x${"b3".repeat(32)}` as Hex,
    external: `0x${"b4".repeat(32)}` as Hex,
  };
  const ext = (locator: string) => ({
    kind: "external" as const,
    length: 1n,
    sha256: `0x${"ab".repeat(32)}` as Hex,
    locator,
  });
  const published = (locator: string) => {
    const built = buildContent(types, ext(locator), "", 4096, 0);
    if (!built.ok || !built.descriptor) throw new Error("not built");
    return { locator: decodeExternal(built.descriptor.body)?.locator, id: built.descriptor.id };
  };
  it("bzz://<ref> and bzz://<REF>/ are one record: bzz://<ref>/", () => {
    const a = published(`bzz://${REF}`);
    const b = published(`BZZ://${REF.toUpperCase()}/`);
    expect(a.locator).toBe(`bzz://${REF}/`);
    expect(b).toEqual(a);
  });
  it("an ipfs:// CIDv0 is published as its base32 CIDv1", () => {
    expect(published("ipfs://QmUNLLsPACCz1vLxQVkXqqLX5R1X345qqfHbsf67hvA3Nn").locator).toBe(
      "ipfs://bafybeiczsscdsbs7ffqz55asqdf3smv6klcw3gofszvwlyarci47bgf354",
    );
    expect(published("https://Example.com/A/").locator).toBe("https://example.com/A/");
  });
  it("one https location, one spelling: the host as fetch uses it, the rest as given", () => {
    for (const spelling of [
      "https://example.com/A?x=Y",
      "https://@example.com/A?x=Y",
      "https://:@example.com/A?x=Y",
      "https://example.com:443/A?x=Y",
      "https://ex%41mple.com/A?x=Y",
      "HTTPS://@Example.COM:443/A?x=Y",
    ])
      expect(published(spelling).locator, spelling).toBe("https://example.com/A?x=Y");
    expect(published("http://example.com:80/a").locator).toBe("http://example.com/a");
    expect(published("https://example.com:8443/a").locator).toBe("https://example.com:8443/a");
  });

  it("https keeps all but its host's case; web3 writes a lowercase address and its chain id", () => {
    expect(published("HTTPS://Files.Example.COM/A/b?c=D").locator).toBe(
      "https://files.example.com/A/b?c=D",
    );
    const addr = "0x5FbDB2315678afecb367f032d93F642f64180aa3";
    expect(published(`WEB3://${addr}:31337/f.bin`).locator).toBe(
      `web3://${addr.toLowerCase()}:31337/f.bin`,
    );
  });
  it("refuses a locator readers could read but writers never publish: a fragment, a web3:// with no chain id", () => {
    for (const [locator, words] of [
      ["https://example.com/f.bin#part", "fragment"],
      ["web3://0x5FbDB2315678afecb367f032d93F642f64180aa3/f.bin", "chain id"],
    ] as const) {
      // Readable by a reader (a fragment is dropped, web3:// defaults to chain 1), never written: checkLocator says so.
      expect(checkLocator(locator), locator).toMatchObject({
        ok: false,
        why: "MALFORMED",
        rule: "not-publishable",
      });
      expect(() => checkContent(ext(locator)), locator).toThrow(words);
    }
  });
  it("an encrypted reference is refused before planning, never echoed", () => {
    let caught: unknown;
    try {
      checkContent(ext(ENCRYPTED));
    } catch (e) {
      caught = e;
    }
    expect(caught).toMatchObject({ code: "MISUSE", details: { rule: "encrypted-reference" } });
    expect(
      JSON.stringify({
        m: (caught as Error).message,
        d: (caught as { details?: unknown }).details,
      }),
    ).not.toContain(KEY);
  });
});
