// SPDX-License-Identifier: MIT
// Object and revision links: canonical, fragment-safe, never mistaken for a path.
import { describe, expect, it } from "vitest";
import { type LensInput, resolveLens } from "../src/client.ts";
import { EfsFault } from "../src/core/errors.ts";
import type { PrincipalId, RecordId, SubjectId } from "../src/core/hex.ts";
import {
  acceptSuggestedLens,
  formatRealm,
  link,
  parseLink,
  splitRealm,
  suggestLens,
} from "../src/names/links.ts";
import { checkName } from "../src/names/name.ts";

const S = `0x${"ab".repeat(32)}` as SubjectId;
const R = `0x${"0c".repeat(32)}` as RecordId;
const A = "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc"; // an account
const KEY = `0x${"0".repeat(24)}${A.slice(2)}` as PrincipalId; // its key principal
const CONTRACT = `0x${"5e".repeat(32)}` as PrincipalId; // a contract principal (not address-shaped)

describe("links", () => {
  it("formats objects and revisions canonically, from link targets or file refs", () => {
    expect(link({ kind: "object", subject: S })).toBe(`~efs/o/${S}`);
    expect(link({ kind: "file", subject: S })).toBe(`~efs/o/${S}`);
    expect(link({ kind: "revision", recordId: R })).toBe(`~efs/v/${R}`);
    expect(link({ kind: "revision", recordId: R, file: S })).toBe(`~efs/v/${R}`);
    expect(
      link({ kind: "object", subject: S.toUpperCase().replace("0X", "0x") as SubjectId }),
    ).toBe(`~efs/o/${S}`);
    expect(() => link({ kind: "object", subject: "0x12" as SubjectId })).toThrow(/64 hex/);
  });

  it("round-trips, and reports a canonical form for routers to redirect to", () => {
    for (const target of [
      { kind: "object", subject: S },
      { kind: "revision", recordId: R },
    ] as const) {
      const p = parseLink(link(target));
      expect(p).toEqual({ status: "OK", target, canonical: link(target) });
      expect(parseLink(`/${link(target)}`)).toEqual(p);
    }
    const loud = parseLink(`~efs/o/0x${"AB".repeat(32)}`);
    expect(loud.status === "OK" && loud.canonical).toBe(`~efs/o/${S}`);
  });

  it("survives a URL fragment unchanged, and percent-encoded forms parse to the same target", () => {
    const l = link({ kind: "object", subject: S });
    const url = new URL(`https://app.example/#/files/${l}`);
    expect(url.hash).toBe(`#/files/${l}`);
    expect(parseLink(url.hash.slice("#/files/".length))).toMatchObject({ status: "OK" });
    expect(encodeURIComponent(l).replaceAll("%2F", "/")).toBe(l); // nothing to escape
    expect(parseLink(`%7Eefs/o/${S}`)).toEqual(parseLink(l));
    expect(parseLink(`~efs/%6F/${S}`)).toEqual(parseLink(l)); // one decode per segment
    // An escaped slash is part of a segment, never a separator.
    expect(parseLink(`%7Eefs%2Fo%2F${S}`)).toEqual({
      status: "INVALID",
      rule: "bad-app",
      segment: 0,
    });
  });

  it("carries an ordered Lens on object links: accounts as addresses, other principals as ids", () => {
    const target = {
      kind: "object" as const,
      subject: S,
      suggested: suggestLens({ principals: [KEY, CONTRACT] }),
    };
    const l = link(target);
    expect(l).toBe(`@${A},${CONTRACT}/~efs/o/${S}`);
    expect(parseLink(l)).toEqual({ status: "OK", target, canonical: l });
    const url = new URL(`https://app.example/#/r/sepolia/${l}`);
    expect(parseLink(url.hash.slice("#/r/sepolia/".length))).toEqual(parseLink(l));
    // encodeURIComponent'd commas decode once to the same Lens
    expect(parseLink(`~efs/o/${S}?lenses=${encodeURIComponent(`${A},${CONTRACT}`)}`)).toEqual(
      parseLink(l),
    );
    const onRevision = { kind: "revision", recordId: R, suggested: target.suggested } as never;
    expect(link(onRevision)).toBe(`~efs/v/${R}`);
    const sender = (ps: PrincipalId[]) => ({ from: "link" as const, lens: { sender: ps } });
    expect(() => link({ ...target, suggested: sender([KEY, KEY]) })).toThrow(/once/);
    expect(() => link({ ...target, suggested: sender([]) })).toThrow(/1 to 64/);
  });

  it("a link's Lens is the sender's suggested view: no read takes it until the reader accepts it", () => {
    const p = parseLink(`~efs/o/${S}?lenses=${CONTRACT},${A}`);
    if (p.status !== "OK" || p.target.kind !== "object" || !p.target.suggested)
      throw new Error(p.status);
    const t = p.target;
    const suggested = p.target.suggested;
    expect(suggested).toEqual({ from: "link", lens: { sender: [CONTRACT, KEY] } });
    expect("lens" in t).toBe(false);
    // Not a Lens, by type and at run time: a read refuses it as { lens }.
    // @ts-expect-error a suggested view is not a LensInput
    const asInput: LensInput = suggested;
    const def = { principals: [KEY] };
    expect(() => resolveLens(asInput, def)).toThrow(EfsFault);
    expect(() => resolveLens(suggested.lens, def)).toThrow(EfsFault);
    // The reader's choice, made visible: acceptSuggestedLens gives the Lens, in the sender's order.
    const accepted = acceptSuggestedLens(suggested);
    expect(accepted).toEqual({ principals: [CONTRACT, KEY] });
    expect(resolveLens(accepted, def)).toEqual(accepted);
    expect(() => acceptSuggestedLens({ principals: [KEY] } as never)).toThrow(/suggested view/);
    expect(() => acceptSuggestedLens({ from: "x", lens: { sender: [KEY] } } as never)).toThrow(
      /suggested view/,
    );
    expect(() => acceptSuggestedLens({ from: "link", lens: { sender: [KEY, KEY] } })).toThrow(
      /once/,
    );
    expect(() => suggestLens({ principals: [] })).toThrow(/1 to 64/);
    // A link target with a Lens of its own is MISUSE: it carries a suggestion, never a Lens.
    for (const x of [
      { kind: "object", subject: S },
      { kind: "home", address: A, names: [] },
      { kind: "topic", segments: ["cars"], words: ["cars"] },
    ])
      expect(() => link({ ...x, lens: accepted } as never)).toThrow(/never a Lens/);
  });

  it("reads v1's `?lenses=`, the older `?lens=` and the `@` segment alike, and writes `@` (ADR-0031: order is precedence)", () => {
    const suggested = suggestLens({ principals: [CONTRACT, KEY] }); // the order given is the order kept
    for (const [input, target] of [
      [`~efs/o/${S}`, { kind: "object", subject: S, suggested }],
      [`~efs/o/${S}/docs/a.txt`, { kind: "path", folder: S, names: ["docs", "a.txt"], suggested }],
      [`${A}/photos`, { kind: "home", address: A, names: ["photos"], suggested }],
    ] as const) {
      const lenses = parseLink(`${input}?lenses=${CONTRACT},${A}`);
      const legacy = parseLink(`${input}?lens=${CONTRACT},${A}`);
      expect(lenses).toMatchObject({
        status: "OK",
        target,
        canonical: `@${CONTRACT},${A}/${input}`,
      });
      expect(legacy).toEqual(lenses); // the older parameter reads the same, and its canonical is the `@` segment
      expect(parseLink(`@${CONTRACT},${A}/${input}`)).toEqual(lenses);
    }
    expect(parseLink(`cars?lenses=${A}`)).toMatchObject({
      status: "OK",
      target: { kind: "topic", suggested: { from: "link", lens: { sender: [KEY] } } },
      canonical: `@${A}/cars`,
    });
    expect(
      link({
        kind: "topic",
        segments: ["cars"],
        words: ["cars"],
        suggested: suggestLens({ principals: [KEY] }),
      }),
    ).toBe(`@${A}/cars`);
  });

  it("refuses `?lens=` and `?lenses=` together, and every Lens rule applies to `?lenses=`", () => {
    const rule = (s: string) => {
      const p = parseLink(s);
      return p.status === "INVALID" ? p.rule : p.status;
    };
    expect(rule(`~efs/o/${S}?lens=${A}&lenses=${A}`)).toBe("unsupported-parameter");
    expect(rule(`~efs/o/${S}?lenses=${A}&lens=${A}`)).toBe("unsupported-parameter");
    expect(rule(`~efs/o/${S}?lenses=${A}&lenses=${CONTRACT}`)).toBe("unsupported-parameter");
    expect(rule(`cars?lenses=${A}&x=1`)).toBe("OK"); // the Lens, and one other param (the link shape)
    expect(rule(`@${A}/cars?lenses=${A}`)).toBe("two-lens-forms");
    expect(rule(`~efs/v/${R}?lenses=${A}`)).toBe("unsupported-parameter"); // a revision needs no Lens
    expect(rule(`~efs/o/${S}?lenses=`)).toBe("bad-lens");
    expect(rule(`~efs/o/${S}?lenses=0x1`)).toBe("bad-lens");
    expect(rule(`~efs/o/${S}?lenses=${A},${KEY}`)).toBe("bad-lens"); // one principal, written twice
    expect(rule(`~efs/o/${S}?lenses=alice.eth,${A}`)).toBe("lens-name-unsupported"); // ENS later
    expect(rule(`~efs/o/${S}?Lenses=${A}`)).toBe("unsupported-parameter"); // parameter names are exact
    const many = Array.from(
      { length: 65 },
      (_, i) => `0x${(i + 1).toString(16).padStart(40, "0")}`,
    );
    expect(rule(`cars?lenses=${many.join(",")}`)).toBe("bad-lens");
    expect(rule(`cars?lenses=${many.slice(0, 64).join(",")}`)).toBe("OK");
  });

  it("reserves `~efs/app` for the app's own routes: never a link, whatever follows", () => {
    for (const input of [
      "~efs/app",
      "~efs/app/",
      "~efs/app/files",
      `~efs/app/files/~efs/o/${S}`,
      `~efs/app/files?lenses=${A}`,
      "~efs/app/%zz", // nothing after `app` is read
      "/~efs/app/settings",
      "%7Eefs/%61pp/files", // escaped, it is the same segment
    ])
      expect(parseLink(input), input).toEqual({
        status: "INVALID",
        rule: "reserved-kind",
        segment: 1,
      });
    // a near miss is not the reserved kind, and not a link either
    expect(parseLink("~efs/App/files")).toEqual({ status: "INVALID", rule: "unknown-link-kind" });
    expect(parseLink("~efs/apps/files")).toEqual({ status: "INVALID", rule: "unknown-link-kind" });
    // a folder or file named `app` below a home or a folder link is a name like any other
    expect(parseLink(`${A}/app`)).toMatchObject({
      status: "OK",
      target: { kind: "home", names: ["app"] },
    });
    expect(parseLink(`~efs/o/${S}/app`)).toMatchObject({
      status: "OK",
      target: { kind: "path", names: ["app"] },
    });
    expect(parseLink("app")).toMatchObject({ status: "OK", target: { kind: "topic" } }); // a bare word stays a topic
  });

  it("never mistakes a path for a link, nor a link for a path", () => {
    // A bare path is a topic (here unfolded); `o/<id>` is a topic too, never an object link.
    expect(parseLink("docs/readme.txt")).toMatchObject({
      status: "OK",
      target: { kind: "topic", segments: ["docs", "readme.txt"] },
    });
    expect(parseLink(`o/${S}`)).toMatchObject({
      status: "OK",
      target: { kind: "topic", segments: ["o", S] },
    }); // a topic whose words happen to look like hex, never an object link
    // Only `~efs` itself is the system: `~efsfoo` is an app id like any other (the link shape), opening the topic x.
    expect(parseLink("~efsfoo/x")).toMatchObject({
      status: "OK",
      app: "efsfoo",
      target: { kind: "topic", segments: ["x"] },
    });
    // The prefix is reserved by the name profile, so no real segment can start a path with it.
    expect(checkName("~efs").status).toBe("INVALID");
  });

  it("parses names after an object link as their own kind, so code that opens objects never opens the folder instead", () => {
    // A router written before path links switches on `kind`: a path link is never an "object" with an extra field
    // it could ignore, which would open the folder in place of the entry the link names.
    const p = parseLink(`~efs/o/${S}/Photos/cat.jpg`);
    expect(p).toEqual({
      status: "OK",
      target: { kind: "path", folder: S, names: ["Photos", "cat.jpg"] },
      canonical: `~efs/o/${S}/Photos/cat.jpg`,
    });
    expect(parseLink(`~efs/o/${S}`)).toMatchObject({ target: { kind: "object" } });
    // The shared root has no named link: it is reached by its folder id like any other folder.
    expect(parseLink("~root/photos")).toEqual({
      status: "INVALID",
      rule: "reserved-name",
      segment: 0,
    });
  });

  it("an id-shaped name is a name: only its position makes a segment an id, as on the gateway", () => {
    // EfsWeb3Gateway classifies the first segment only: `~efs` is the system, `0x` + 40 hex a home, anything else a
    // topic word. Ids appear only right after `~efs/o` or `~efs/v`, so a name spelled like an id stays a name.
    const D = `0x${"cd".repeat(32)}` as RecordId;
    expect(checkName(S).status).toBe("VALID");
    expect(parseLink(`~efs/o/${D}/${S}`)).toEqual({
      status: "OK",
      target: { kind: "path", folder: D, names: [S] },
      canonical: `~efs/o/${D}/${S}`,
    });
    expect(parseLink(`${A}/${S}`)).toMatchObject({
      status: "OK",
      target: { kind: "home", address: A, names: [S] },
    });
    expect(parseLink(`${A}/docs/${S}`)).toMatchObject({
      target: { kind: "home", address: A, names: ["docs", S] },
    });
    // First, with no `~efs/o` before it, it is a topic word, never an object.
    expect(parseLink(S)).toMatchObject({ status: "OK", target: { kind: "topic", segments: [S] } });
    expect(parseLink(`~efs/o/${S}`)).toMatchObject({
      status: "OK",
      target: { kind: "object", subject: S },
    });
  });

  it("refuses malformed links with a rule", () => {
    const rule = (s: string) => {
      const p = parseLink(s);
      return p.status === "INVALID" ? p.rule : p.status;
    };
    expect(rule("")).toBe("empty");
    expect(rule(`~efs/o/${S}#x`)).toBe("fragment");
    expect(rule("~efs/o/%zz")).toBe("bad-escape");
    expect(rule(`~efs/x/${S}`)).toBe("unknown-link-kind");
    expect(rule(`~efs/v/${R}/extra`)).toBe("bad-id"); // names follow only an object link
    expect(rule("~efs/o/0x1234")).toBe("bad-id");
    expect(rule("~efs/o")).toBe("bad-id");
    expect(rule(`~efs/v/${R}?lens=${A}`)).toBe("unsupported-parameter"); // a revision needs no Lens
    expect(rule(`~efs/o/${S}?view=1`)).toBe("OK"); // another param is kept (the link shape)
    expect(rule(`~efs/o/${S}?lens=${A}&x=1`)).toBe("OK");
    expect(rule(`~efs/o/${S}?lens=${A}&lens=${A}`)).toBe("unsupported-parameter");
    expect(rule(`~efs/o/${S}?lens=0x1`)).toBe("bad-lens");
    expect(rule(`~efs/o/${S}?lens=`)).toBe("bad-lens");
    expect(rule(`~efs/o/${S}?lens=${A},${A}`)).toBe("bad-lens");
    expect(rule(`~efs/o/${S}?lens=alice.eth,${A}`)).toBe("lens-name-unsupported");
  });
});

describe("the realm part of a route", () => {
  const LEDGER = "0x984bf266ea4f907afe58b5c25e31d3e0ba503373";
  const l = link({ kind: "object", subject: S });
  it("formats the full form, and splits it off a route, leaving the link", () => {
    expect(
      formatRealm({
        chainId: 11155111,
        ledger: LEDGER.toUpperCase().replace("0X", "0x") as `0x${string}`,
      }),
    ).toBe(`eip155:11155111/${LEDGER}`);
    const r = splitRealm(`eip155:11155111/${LEDGER}/${l}`);
    expect(r).toEqual({
      status: "FULL",
      realm: { chainId: 11155111, ledger: LEDGER },
      canonical: `eip155:11155111/${LEDGER}`,
      rest: l,
    });
    expect(r.status === "FULL" && parseLink(r.rest).status).toBe("OK");
    expect(splitRealm(`/eip155:1/${LEDGER}`)).toMatchObject({ status: "FULL", rest: "" });
    expect(splitRealm(`eip155%3A1/${LEDGER}/x`)).toMatchObject({ status: "FULL", rest: "x" });
  });
  it("passes aliases through for the app to resolve", () => {
    expect(splitRealm(`sepolia/${l}`)).toEqual({ status: "ALIAS", alias: "sepolia", rest: l });
    expect(splitRealm("local-1")).toEqual({ status: "ALIAS", alias: "local-1", rest: "" });
  });
  it("survives a URL fragment", () => {
    const url = new URL(
      `https://app.example/#/r/${formatRealm({ chainId: 1, ledger: LEDGER })}/${l}`,
    );
    const r = splitRealm(url.hash.slice("#/r/".length));
    expect(r.status === "FULL" && r.rest).toBe(l);
  });
  it("refuses malformed realms with a rule", () => {
    const rule = (s: string) => {
      const r = splitRealm(s);
      return r.status === "INVALID" ? r.rule : r.status;
    };
    expect(rule("")).toBe("empty");
    expect(rule("solana:abc/x")).toBe("unsupported-namespace");
    expect(rule(`eip155:01/${LEDGER}`)).toBe("bad-chain-id");
    expect(rule(`eip155:0x1/${LEDGER}`)).toBe("bad-chain-id");
    expect(rule(`eip155:99999999999999999/${LEDGER}`)).toBe("bad-chain-id");
    expect(rule("eip155:1")).toBe("bad-ledger");
    expect(rule("eip155:1/0x1234")).toBe("bad-ledger");
    expect(rule("Sepolia/x")).toBe("bad-alias");
    expect(rule("%zz/x")).toBe("bad-escape");
    expect(() => formatRealm({ chainId: 0, ledger: LEDGER })).toThrow(/positive/);
  });
});

describe("@efs/sdk/links has no runtime dependencies", () => {
  // The ruled word fold's engine and data (names/word-fold.ts, generated/fold-data.ts) are never in it: inputs.ts reaches
  // them only by a dynamic import (WORD_FOLD_DATA.load), which this walk doesn't follow.
  it("its runtime import graph is fifteen local files (string code, the generated constants, inputs, the pinned NFC tables and the word rule's context tables) and nothing else", async () => {
    const { readFileSync } = await import("node:fs");
    const { dirname, join, relative } = await import("node:path");
    const src = join(import.meta.dirname, "../src");
    const seen = new Set<string>();
    const bare: string[] = [];
    const walk = (file: string) => {
      if (seen.has(file)) return;
      seen.add(file);
      const text = readFileSync(file, "utf8");
      // Runtime imports and re-exports only: `import type` / `export type` are erased by the compiler.
      for (const m of text.matchAll(/^(?:import|export)\s+(?!type\b)[^;]*?from\s+"([^"]+)"/gms)) {
        const spec = m[1] as string;
        if (!spec.startsWith(".")) bare.push(`${relative(src, file)} → ${spec}`);
        else walk(join(dirname(file), spec.replace(/\.js$/, ".ts")));
      }
    };
    walk(join(src, "links/index.ts"));
    expect(bare).toEqual([]);
    expect([...seen].map((f) => relative(src, f)).sort()).toEqual([
      "core/errors.ts",
      "core/platform.ts",
      "generated/constants.ts",
      "generated/inputs.ts", // the build's provenance, and the fold data's loader once it is vendored (names/fold.ts)
      "generated/nfc.ts",
      "generated/word-context.ts", // the word rule's context tables (data only; checkWord judges a joiner by them)
      "links/index.ts",
      "names/fold.ts",
      "names/links.ts",
      "names/name.ts",
      "names/nfc.ts",
      "names/segment.ts",
      "names/shape.ts",
      "names/word-context.ts",
      "names/word.ts",
    ]);
  });
});

describe("a link keeps an Everyone view (S2, PM 2026-12-11): the token ends a suggested view", () => {
  const rule = (s: string) => {
    const p = parseLink(s);
    return p.status === "INVALID" ? p.rule : p.status;
  };
  const everyone = { from: "link", lens: { sender: [KEY], everyone: true } };

  it("writes the token last, reads it back in both forms, and accepting it ends the Lens with it", () => {
    const suggested = suggestLens({ principals: [KEY, "everyone"] });
    expect(suggested).toEqual(everyone);
    const s = link({ kind: "topic", segments: ["cars"], words: ["cars"], suggested });
    expect(s).toBe(`@${A},everyone/cars`);
    for (const input of [s, `cars?lenses=${A},everyone`, `cars?lens=${A},everyone`])
      expect(parseLink(input)).toMatchObject({
        status: "OK",
        target: { kind: "topic", suggested: everyone },
        canonical: s,
      });
    expect(acceptSuggestedLens(suggested as never).principals).toEqual([KEY, "everyone"]);
    // Everyone's view alone.
    const alone = suggestLens({ principals: ["everyone"] });
    expect(alone).toEqual({ from: "link", lens: { sender: [], everyone: true } });
    expect(link({ kind: "object", subject: S, suggested: alone })).toBe(`@everyone/~efs/o/${S}`);
    expect(parseLink(`@everyone/~efs/o/${S}`)).toMatchObject({
      status: "OK",
      target: { suggested: { from: "link", lens: { sender: [], everyone: true } } },
    });
    expect(acceptSuggestedLens(alone).principals).toEqual(["everyone"]);
  });

  it("the token anywhere but last, twice, or in another case is a bad Lens; a suggestion with no one is refused", () => {
    expect(rule(`@everyone,${A}/cars`)).toBe("bad-lens");
    expect(rule(`@${A},everyone,everyone/cars`)).toBe("bad-lens");
    expect(rule(`@everyone,everyone/cars`)).toBe("bad-lens");
    expect(rule(`@${A},Everyone/cars`)).toBe("lens-name-unsupported");
    expect(() => suggestLens({ principals: ["everyone", KEY] as never })).toThrow(/last/);
    expect(() =>
      acceptSuggestedLens({ from: "link", lens: { sender: [], everyone: "yes" } } as never),
    ).toThrow(/everyone is true or absent/);
    expect(() => acceptSuggestedLens({ from: "link", lens: { sender: [] } })).toThrow(/1 to 64/);
  });
});
