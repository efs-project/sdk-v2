// SPDX-License-Identifier: MIT
// link() is pure ASCII for every valid files-name/3 name (RFC 3986 section 2: a URI is ASCII; the display form is the
// IRI, RFC 3987). Names: every valid name of the contracts' vectors and the SDK's conformance vectors, then random
// scalars across the admitted set from a seeded generator, weighted toward the cases the raw-text release opened (a
// final ".", white space at either end, direction controls, invisibles, private use, unassigned code points).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import vectors from "../../../conformance/vectors/names.json" with { type: "json" };
import type { Address, RecordId } from "../src/core/hex.ts";
import { hexToBytes } from "../src/core/hex.ts";
import { link, parseLink } from "../src/names/links.ts";
import { checkName } from "../src/names/name.ts";
import { displaySegment, parseSegment } from "../src/names/segment.ts";

const IN = join(import.meta.dirname, "../../../protocol-inputs/contracts/test/vectors");
const chain = JSON.parse(readFileSync(join(IN, "names.json"), "utf8")) as {
  names: { hex: string; valid: boolean }[];
};
const F = `0x${"cd".repeat(32)}` as RecordId;
const A = "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc" as Address;
const decode = (hex: string) =>
  new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
    hexToBytes(hex as `0x${string}`),
  );

/** mulberry32: a small seeded generator, so a failure names a reproducible case. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SPICE = [
  0x2e, 0x20, 0x3000, 0xa0, 0x202e, 0x2067, 0x2069, 0x200b, 0xfeff, 0xfe0f, 0xe0041, 0xfffd, 0xe000,
  0xf0000, 0x0378, 0x0301, 0x1f600, 0x7e, 0x25,
];
function randomNames(seed: number, count: number): string[] {
  const r = rng(seed);
  const out: string[] = [];
  while (out.length < count) {
    const n = 1 + Math.floor(r() * 8);
    const cps: number[] = [];
    for (let i = 0; i < n; i++) {
      const pick = r();
      let cp: number;
      if (pick < 0.3) cp = SPICE[Math.floor(r() * SPICE.length)] as number;
      else if (pick < 0.5) cp = 0x20 + Math.floor(r() * 0x60);
      else if (pick < 0.75) cp = 0x80 + Math.floor(r() * 0x2f80);
      else cp = Math.floor(r() * 0x110000);
      if (cp >= 0xd800 && cp <= 0xdfff) cp = 0x61;
      cps.push(cp);
    }
    const name = String.fromCodePoint(...cps);
    if (checkName(name).status === "VALID") out.push(name);
  }
  return out;
}

const fromVectors = [
  ...chain.names.filter((n) => n.valid).map((n) => decode(n.hex)),
  ...vectors.vectors.filter((v) => v.valid).map((v) => v.name),
];
const random = randomNames(0x5eed2026, 4000);
const ASCII = /^[\x21-\x7e]*$/;

describe('the client\'s cases (folder "links"): a final dot, U+202E and a final space', () => {
  it("each is written as an escape, never as itself", () => {
    const at = (name: string) => link({ kind: "home", address: A, names: ["links", name] });
    expect(at("trailing.")).toBe(`${A}/links/trailing%2E`);
    expect(at("a\u202eb")).toBe(`${A}/links/a%E2%80%AEb`);
    expect(at("trail ")).toBe(`${A}/links/trail%20`);
    const p = (n: string) => link({ kind: "path", folder: F, names: ["links", n] });
    expect(p("trailing.").endsWith("/links/trailing%2E")).toBe(true);
    expect(p("a\u202eb").endsWith("/links/a%E2%80%AEb")).toBe(true);
    expect(p("trail ").endsWith("/links/trail%20")).toBe(true);
  });
});

describe("link() is pure ASCII for every valid name", () => {
  it(`${fromVectors.length} vector names and ${random.length} random names`, () => {
    for (const name of [...fromVectors, ...random]) {
      for (const target of [
        { kind: "path", folder: F, names: [name] },
        { kind: "path", folder: F, names: ["docs", name] },
        { kind: "home", address: A, names: [name, name] },
      ] as const) {
        const s = link(target);
        expect(ASCII.test(s), `${JSON.stringify(name)} -> ${s}`).toBe(true);
        // a chat app or auto-linker that trims a final "." or white space changes nothing
        expect(/[.\s]$/.test(s), s).toBe(false);
        const back = parseLink(s);
        expect(back.status, s).toBe("OK");
        if (back.status === "OK" && "names" in back.target)
          expect(back.target.names, s).toEqual(target.names);
      }
      const d = parseSegment(displaySegment(name));
      expect(d.ok && new TextDecoder("utf-8", { ignoreBOM: true }).decode(d.bytes)).toBe(name);
    }
  });
});
