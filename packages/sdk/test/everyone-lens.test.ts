// SPDX-License-Identifier: MIT
// The everyone token in a Lens (James 2026-12-03; PM working rulings 2026-12-11, S1): `everyone` is one more Lens
// entry, at most once and only last. An empty list never means everyone (PM ruling 2, 2026-12-11): only the token
// does. A Lens's size counts its authors only (LensReader takes 64). splitLens is the one place the token is split from the authors, and every read key or
// cursor hash built from a Lens carries the token, so [A] and [A, everyone] never share one.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  chainAuthors,
  createEfs,
  EVERYONE,
  type Lens,
  lensKey,
  pageBudget,
  resolveLens,
  splitLens,
} from "../src/client.ts";
import { EfsFault } from "../src/core/errors.ts";
import type { Address, PrincipalId } from "../src/core/hex.ts";
import { subfoldersQuery } from "../src/tags/subfolders.ts";

const deployment = JSON.parse(
  readFileSync(join(import.meta.dirname, "../fixtures/rpc/deployment.json"), "utf8"),
) as unknown;
const efs = createEfs({ rpcs: ["http://127.0.0.1:9/"], deployment });
const pid = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as PrincipalId;
const addr = (n: number) => `0x${String(n).repeat(40)}` as Address;
const def: Lens = { principals: [pid(9)] };

const misuseOf = (f: () => unknown): string => {
  try {
    f();
  } catch (e) {
    if (e instanceof EfsFault && e.code === "MISUSE") return e.message;
    throw e;
  }
  throw new Error("no MISUSE");
};

describe("the token", () => {
  it('is the string "everyone"', () => {
    expect(EVERYONE).toBe("everyone");
  });
});

describe("resolveLens and the token", () => {
  it("an empty list is no one, never everyone (ruling 2): [] stays []", () => {
    expect(resolveLens([], def)).toEqual({ principals: [] });
  });

  it("an array may end with the token: the authors first, then everyone", () => {
    expect(resolveLens([addr(1), pid(2), EVERYONE], def).principals).toEqual([
      efs.lens.principalOf(addr(1)),
      pid(2),
      EVERYONE,
    ]);
    expect(resolveLens([EVERYONE], def)).toEqual({ principals: [EVERYONE] });
  });

  it("the token anywhere but last, or twice, is MISUSE naming its index", () => {
    expect(misuseOf(() => resolveLens([EVERYONE, pid(1)], def))).toMatch(
      /^lens\[0\]: everyone is only ever the last entry/,
    );
    expect(misuseOf(() => resolveLens([pid(1), EVERYONE, EVERYONE], def))).toMatch(
      /^lens\[1\]: everyone/,
    );
    expect(misuseOf(() => resolveLens({ principals: [EVERYONE, pid(1)] }, def))).toMatch(
      /^lens\.principals\[0\]: everyone is only ever the last entry/,
    );
    // Twice in a Lens object: the first is not last.
    expect(misuseOf(() => resolveLens({ principals: [pid(1), EVERYONE, EVERYONE] }, def))).toMatch(
      /^lens\.principals\[1\]: everyone is only ever the last entry/,
    );
    expect(misuseOf(() => resolveLens({ principals: [EVERYONE, EVERYONE] }, def))).toMatch(
      /^lens\.principals\[0\]: everyone/,
    );
    expect(misuseOf(() => resolveLens(["Everyone"], def))).toMatch(
      /^lens\[0\] is not an address or principal id/,
    );
  });

  it("a Lens object ending with the token is returned as it is", () => {
    const l: Lens = { principals: [pid(1), EVERYONE] };
    expect(resolveLens(l, def)).toBe(l);
  });

  it("a Lens object with no entries is not everyone either", () => {
    expect(resolveLens({ principals: [] }, def)).toEqual({ principals: [] });
  });
});

describe("efs.lens and the token", () => {
  it("from([]) is no one, never everyone; from keeps the token last", () => {
    expect(efs.lens.from([])).toEqual({ principals: [] });
    expect(efs.lens.from([pid(1), EVERYONE]).principals).toEqual([pid(1), EVERYONE]);
    expect(() => efs.lens.from([EVERYONE, pid(1)])).toThrow(/everyone is only ever the last/);
  });

  it("mineFirst and place keep a base's token last, after me, the reader and the owner", () => {
    expect(efs.lens.mineFirst(pid(1), [pid(2), EVERYONE]).principals).toEqual([
      pid(1),
      pid(2),
      EVERYONE,
    ]);
    // An empty base is no base authors, as on main (ruling 2): never everyone.
    expect(efs.lens.mineFirst(pid(1), []).principals).toEqual([pid(1)]);
    expect(efs.lens.place({ reader: pid(1), owner: pid(3), base: [] }).principals).toEqual([
      pid(1),
      pid(3),
    ]);
    expect(
      efs.lens.place({ reader: pid(1), owner: pid(3), base: [pid(2), EVERYONE] }).principals,
    ).toEqual([pid(1), pid(3), pid(2), EVERYONE]);
  });

  it("the size counts authors only: 64 authors and the token fit, 65 authors don't", () => {
    const authors = Array.from({ length: 64 }, (_, i) => pid(i + 1));
    expect(efs.lens.from([...authors, EVERYONE]).principals).toHaveLength(65);
    expect(() => efs.lens.from([...authors, pid(65), EVERYONE])).toThrow(/at most 64/);
  });

  it("a Lens object's principals count once whatever their case (d)", () => {
    const upper = (p: PrincipalId) => p.toUpperCase().replace("0X", "0x") as PrincipalId;
    const authors = Array.from({ length: 64 }, (_, i) => pid(i + 1));
    const l = efs.lens.from({ principals: [...authors, ...authors.map(upper)] } as never);
    expect(l.principals).toEqual(authors);
    expect(
      efs.lens.mineFirst(upper(pid(1)), { principals: [pid(1), EVERYONE] }).principals,
    ).toEqual([pid(1), EVERYONE]);
  });
});

describe("splitLens: the one place the token leaves the list", () => {
  it("authors (lower-cased, each once, in order) and whether everyone is last", () => {
    const upper = pid(10).toUpperCase().replace("0X", "0x") as PrincipalId;
    expect(splitLens({ principals: [upper, pid(2), pid(10), EVERYONE] })).toEqual({
      authors: [pid(10), pid(2)],
      everyone: true,
    });
    expect(splitLens({ principals: [pid(1)] })).toEqual({ authors: [pid(1)], everyone: false });
    expect(splitLens({ principals: [EVERYONE] })).toEqual({ authors: [], everyone: true });
  });
});

describe("chainAuthors: a token that reaches a Lens reader's address slot is the SDK's own bug", () => {
  it("INVARIANT with the token, the authors without it", () => {
    expect(chainAuthors({ principals: [pid(1), pid(2)] }, "headsAt")).toEqual([pid(1), pid(2)]);
    for (const l of [{ principals: [pid(1), EVERYONE] }, { principals: [EVERYONE] }] as Lens[]) {
      let e: unknown;
      try {
        chainAuthors(l, "headsAt");
      } catch (x) {
        e = x;
      }
      expect(e instanceof EfsFault && e.code === "INVARIANT").toBe(true);
      expect((e as Error).message).toMatch(/^headsAt: the everyone token reached/);
    }
  });
});

describe("read keys carry the token", () => {
  it("[A] and [A, everyone] never share a key", () => {
    const a = lensKey(splitLens({ principals: [pid(1)] }));
    const b = lensKey(splitLens({ principals: [pid(1), EVERYONE] }));
    expect(a).not.toEqual(b);
    expect(b).toEqual([pid(1), EVERYONE]);
    expect(lensKey(splitLens({ principals: [EVERYONE] }))).toEqual([EVERYONE]);
    expect(lensKey(splitLens({ principals: [] }))).toEqual([]);
  });
});

describe("paging: a caller-chosen budget, a default for a caller that can't choose", () => {
  it("a missing budget is the read's default; a budget is a whole number of at least 1, no fixed most", () => {
    expect(pageBudget(undefined, 40, "listX")).toBe(40);
    expect(pageBudget(5, 40, "listX")).toBe(5);
    expect(pageBudget(1_000_000, 40, "listX")).toBe(1_000_000);
    for (const bad of [0, -1, 1.5, "3", Number.NaN])
      expect(misuseOf(() => pageBudget(bad as never, 40, "listX"))).toMatch(
        /^listX: budget is a whole number of at least 1/,
      );
  });
});

describe("cursor queries built from a Lens carry the token", () => {
  it("subFolders: [A] and [A, everyone] are two listings", () => {
    const id = `0x${"ab".repeat(32)}` as const;
    const a = subfoldersQuery(efs, id, lensKey(splitLens({ principals: [pid(1)] })), ["marked"]);
    const b = subfoldersQuery(efs, id, lensKey(splitLens({ principals: [pid(1), EVERYONE] })), [
      "marked",
    ]);
    expect(a).not.toBe(b);
  });
});
