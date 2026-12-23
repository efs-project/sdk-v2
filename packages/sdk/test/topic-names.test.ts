// SPDX-License-Identifier: MIT
// topicNames: the shown names of many places in one read. Each row is what topicName gives for that place's last
// segment, at one block; a row that can't be read is that row's alone; a server that is down isn't asked row by row.
// The chain here is made of heads and records behind the SDK's own reads, down to the JSON-RPC requests.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { decodeFunctionData, encodeFunctionResult, stringToHex } from "viem";
import { describe, expect, it } from "vitest";
import { createEfs, EVERYONE } from "../src/client.ts";
import type { Hex, PrincipalId } from "../src/core/hex.ts";
import { ledgerReadsAbi, ledgerViewsAbi } from "../src/generated/abis.ts";
import { FILES, PURPOSES } from "../src/generated/constants.ts";
import { positionKey, recordId } from "../src/protocol/keys.ts";
import { nameLanguages, topicName, topicNames } from "../src/tags/index.ts";
import { homeId, labelKey, pathIds, topicTypesOf, wordPageId } from "../src/tags/topics.ts";

const doc = JSON.parse(
  readFileSync(join(import.meta.dirname, "../fixtures/rpc/deployment.json"), "utf8"),
) as unknown;
const ZERO = `0x${"0".repeat(64)}` as Hex;
const block = (n: number) => ({
  number: `0x${n.toString(16)}`,
  hash: `0x${n.toString(16).padStart(64, "b")}` as Hex,
  timestamp: "0x65000000",
});
const blockNumber = (hash: Hex): number => Number.parseInt(hash.replace(/^0xb*/, ""), 16);
const [A, B, C] = ["a1", "b2", "c3"].map((x) => `0x${"0".repeat(24)}${x.repeat(20)}`) as [
  PrincipalId,
  PrincipalId,
  PrincipalId,
];

type Call = { fn: "headsAt" | "record"; id: Hex; at: Hex };
type Batch = { host: string; calls: Call[]; methods: string[] };
/** How one request is answered: nothing for as it is, "down" for no answer at all, or the ids whose calls fail alone. */
type Fault = (b: Batch) => undefined | "down" | { fail: ReadonlySet<Hex> };

/** A chain of labels: who says what at which subject and language, and every record there is. */
function world() {
  const heads = new Map<Hex, Map<PrincipalId, { state: 1 | 2; target: Hex; kind: number }>>();
  const records = new Map<Hex, { typeId: Hex; body: Hex }>();
  const t = topicTypesOf(createEfs({ rpcs: ["http://none.test/"], deployment: doc }).deployment);
  const put = (typeId: Hex, body: Hex): Hex => {
    const id = recordId(typeId, body) as Hex;
    records.set(id, { typeId, body });
    return id;
  };
  const at = (subject: Hex, lang: string) =>
    positionKey(PURPOSES.property, subject, labelKey(lang)).toLowerCase() as Hex;
  const say = (
    who: PrincipalId,
    subject: Hex,
    lang: string,
    what: { text: string } | "no" | { target: Hex; kind: number },
  ): Hex => {
    const p = at(subject, lang);
    const target =
      what === "no" ? ZERO : "text" in what ? put(t.text, stringToHex(what.text)) : what.target;
    const kind = what === "no" ? 0 : "text" in what ? FILES.targetKind.RECORD : what.kind;
    const cell = heads.get(p) ?? new Map();
    cell.set(who, { state: what === "no" ? 2 : 1, target, kind });
    heads.set(p, cell);
    return target;
  };
  const log: Batch[] = [];
  let head = 100;
  const client = (
    hosts: string[],
    fault: Fault = () => undefined,
    o: { maxBatch?: number } = {},
  ) => {
    const efs = createEfs({
      rpcs: hosts.map((h) => ({
        url: `http://${h}.test/`,
        ...(o.maxBatch ? { maxBatch: o.maxBatch } : {}),
      })),
      deployment: doc,
      fetch: (async (url: string, init: { body: string }) => {
        const body = JSON.parse(init.body);
        const list = (Array.isArray(body) ? body : [body]) as {
          id: number;
          method: string;
          params: unknown[];
        }[];
        const calls = new Map<number, Call>();
        for (const r of list)
          if (r.method === "eth_call") {
            const [{ data }, { blockHash }] = r.params as [{ data: Hex }, { blockHash: Hex }];
            for (const abi of [ledgerViewsAbi, ledgerReadsAbi])
              try {
                const d = decodeFunctionData({ abi, data }) as unknown as {
                  functionName: string;
                  args: Hex[];
                };
                if (d.functionName === "headsAt")
                  calls.set(r.id, { fn: "headsAt", id: d.args[2] as Hex, at: blockHash });
                if (d.functionName === "record")
                  calls.set(r.id, { fn: "record", id: d.args[1] as Hex, at: blockHash });
              } catch {}
          }
        const b: Batch = {
          host: new URL(url).hostname.split(".")[0] as string,
          calls: [...calls.values()],
          methods: list.map((r) => r.method),
        };
        log.push(b);
        const how = fault(b);
        if (how === "down") throw new Error("connection refused");
        return new Response(
          JSON.stringify(
            list.map((r) => {
              const c = calls.get(r.id);
              if (c && how?.fail.has(c.id))
                return { jsonrpc: "2.0", id: r.id, error: { code: -32000, message: "out of gas" } };
              return {
                jsonrpc: "2.0",
                id: r.id,
                result:
                  r.method === "eth_chainId"
                    ? `0x${(efs.deployment.chainId).toString(16)}`
                    : c
                      ? answer(c, r.params)
                      : block(
                          r.method === "eth_getBlockByHash"
                            ? blockNumber(r.params[0] as Hex)
                            : head,
                        ),
              };
            }),
          ),
        );
      }) as never,
    });
    const pin = async () => {
      const x = block(head);
      return {
        status: "VERIFIED",
        basis: {
          chainId: efs.deployment.chainId,
          blockNumber: BigInt(x.number),
          blockHash: x.hash,
          timestamp: 1n,
          executionSet: ZERO,
          admissions: 0n,
          endpoint: "x",
        },
        live: {},
        evidence: { attempts: [], requests: 0 },
      };
    };
    return Object.create(efs, { at: { value: pin } }) as typeof efs;
  };
  const answer = (c: Call, params: unknown[]): Hex => {
    const zeroBasis = {
      executionSet: ZERO,
      revision: 0,
      indexGeneration: 0,
      registryMutations: 0n,
      admissionHighWater: 0n,
      phase: 0,
    };
    if (c.fn === "record") {
      const r = records.get(c.id);
      return encodeFunctionResult({
        abi: ledgerReadsAbi,
        functionName: "record",
        result: [
          r ? 2 : 3,
          {
            typeId: r?.typeId ?? ZERO,
            firstAdmission: r ? 1n : 0n,
            length: r ? r.body.length / 2 - 1 : 0,
            occurrences: r ? 1n : 0n,
            carrierKind: 0,
            word0: ZERO,
          },
          r?.body ?? "0x",
          zeroBasis,
        ] as never,
      });
    }
    const who = (
      decodeFunctionData({
        abi: ledgerViewsAbi,
        data: (params[0] as { data: Hex }).data,
      }) as unknown as { args: [Hex, PrincipalId[]] }
    ).args[1];
    const all = who.map((p) => {
      const h = heads.get(c.id)?.get(p.toLowerCase() as PrincipalId);
      return {
        state: h?.state ?? 0,
        revision: h ? 1n : 0n,
        admission: h ? 1n : 0n,
        targetKind: h?.kind ?? 0,
        prevAdmission: 0n,
        bindingOrdinal: 0n,
        notAfter: 0,
        target: h?.target ?? ZERO,
        strength: 0,
      };
    });
    const first = all.findIndex((h) => h.state !== 0);
    const status = first < 0 ? 3 : (all[first] as { state: number }).state === 1 ? 2 : 4;
    return encodeFunctionResult({
      abi: ledgerViewsAbi,
      functionName: "headsAt",
      result: [
        status,
        first < 0 ? { ...all[0], state: 0 } : all[first],
        first < 0 ? NONE_SELECTED : first,
        all,
        zeroBasis,
      ] as never,
    });
  };
  const place = (...words: string[]) => pathIds(t, words).at(-1) as Hex;
  return {
    t,
    say,
    at,
    put,
    place,
    page: (w: string) => wordPageId(t, w) as Hex,
    log,
    client,
    next: () => {
      head++;
    },
  };
}
const NONE_SELECTED = 255;
const lens = { principals: [A, B, C] };
const o = { lens, langs: nameLanguages("de") };
const reads = (log: Batch[]) => log.flatMap((b) => b.calls);
const wire = (log: Batch[]) => log.filter((b) => b.calls.length > 0).length;

/** topicName's last segment as a row of topicNames. */
async function one(
  efs: ReturnType<ReturnType<typeof world>["client"]>,
  words: string[],
  opts: object,
) {
  const r = await topicName(efs, words, opts as never);
  if (r.status === "PRESENT") return { status: "PRESENT", ...r.segments.at(-1) };
  if (r.status !== "TOO_LONG") throw new Error(`topicName: ${r.status}`);
  return r.segment === words.length - 1
    ? { status: "TOO_LONG", tooLong: r.tooLong, reason: r.reason }
    : "an earlier segment";
}

describe("every row is topicName's last segment", () => {
  it("over random labels, refusals, values that are no text, authors, languages and lengths", async () => {
    let seed = 20_261_222;
    const draw = (n: number) => {
      seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0;
      return (seed >>> 8) % n;
    };
    const pick = <T>(l: readonly T[]) => l[draw(l.length)] as T;
    const words = ["docs", "a", "b", "projects", "x"];
    const seen = new Set<string>();
    for (let round = 0; round < 40; round++) {
      const w = world();
      const places = Array.from({ length: 1 + draw(12) }, () =>
        Array.from({ length: 1 + draw(3) }, () => pick(words)),
      );
      for (let k = draw(30); k > 0; k--) {
        const p = pick(places);
        const subject = draw(3) ? w.place(...p) : w.page(p.at(-1) as string);
        w.say(
          pick([A, B, C]),
          subject,
          pick(["de", "en", "und", "fr", "en-us"]),
          pick([
            { text: `name ${draw(1000)}` },
            { text: "a much longer name than the others" },
            "no" as const,
            { target: homeId(`0x${"0c".repeat(20)}`), kind: FILES.targetKind.ADDRESS },
            { target: w.page("docs"), kind: FILES.targetKind.RECORD },
          ]),
        );
      }
      for (const x of words) w.put(w.t.word, stringToHex(x));
      const efs = w.client(["n0"]);
      const opts = {
        lens: { principals: pick([[A], [B, A], [C, B, A]]) },
        langs: pick([
          [],
          ["en"],
          ["de", "en"],
          ["und", "en"],
          ["en", "en"],
          nameLanguages("en-US"),
          nameLanguages(["de-AT", "fr"]),
        ]),
        ...(draw(3) ? {} : { maxBytes: pick([1, 4, 12]) }),
      };
      const got = await topicNames(efs, places, opts);
      if (got.status !== "PRESENT") throw new Error(JSON.stringify(got.reason));
      expect(got.names).toHaveLength(places.length);
      for (const [i, p] of places.entries()) {
        const want = await one(efs, p, opts);
        if (want === "an earlier segment") continue;
        expect([round, p, got.names[i]]).toMatchObject([round, p, want]);
        const row = got.names[i] as { status: string; source?: string };
        seen.add(`${row.status} ${row.source ?? ""}`);
      }
    }
    expect([...seen].sort()).toEqual([
      "PRESENT label",
      "PRESENT typed",
      "PRESENT word",
      "TOO_LONG ",
    ]);
  });
  it("takes a path as well as words, folded, and the same place twice", async () => {
    const w = world();
    w.say(A, w.place("docs", "a"), "en", { text: "Papers" });
    const r = await topicNames(
      w.client(["n0"]),
      [["Docs", "A"], { kind: "path", words: ["docs", "a"] }, ["b"]],
      o,
    );
    expect(r).toMatchObject({
      status: "PRESENT",
      names: [
        { name: "Papers", word: "a", id: w.place("docs", "a") },
        { name: "Papers" },
        { name: "b", source: "word", author: null },
      ],
    });
  });
  it("one block for all of it, however far the chain moves on", async () => {
    const w = world();
    const places = Array.from({ length: 60 }, (_, i) => [`w${i}`]);
    for (const [i, p] of places.entries()) w.say(A, w.place(...p), "en", { text: `Name ${i}` });
    const r = await topicNames(
      w.client(["n0"], () => void w.next()),
      places,
      o,
    );
    expect(r).toMatchObject({ status: "PRESENT" });
    expect(new Set(reads(w.log).map((c) => c.at))).toEqual(
      new Set([(r as { basis: { blockHash: Hex } }).basis.blockHash]),
    );
  });
});

describe("what is asked", () => {
  it("nothing for an empty list, nor for a view of everyone alone", async () => {
    const w = world();
    const efs = w.client(["n0"]);
    expect(await topicNames(efs, [], o)).toMatchObject({ status: "PRESENT", names: [] });
    expect(
      await topicNames(efs, [["a"]], { ...o, lens: { principals: [EVERYONE] } }),
    ).toMatchObject({
      status: "PRESENT",
      names: [{ status: "PRESENT", name: "a", source: "word" }],
      reason: { code: "NO_LISTED_AUTHORS" },
    });
    expect(w.log).toEqual([]);
  });
  it("each cell and each record once, whoever shares it", async () => {
    const w = world();
    w.say(A, w.page("docs"), "und", { text: "DOCS" });
    const places = [["a", "docs"], ["b", "docs"], ["docs"], ["a", "docs"]];
    expect(await topicNames(w.client(["n0"]), places, o)).toMatchObject({
      names: Array(4).fill({ name: "DOCS", source: "typed" }),
    });
    const ids = reads(w.log).map((c) => c.id);
    expect(ids).toHaveLength(3 * 3 + 1); // three places in three languages, "und" among them; their page is one of them; one text
    expect(new Set(ids).size).toBe(ids.length);
  });
  it("no most: 300 places go in requests the endpoint takes", async () => {
    const w = world();
    const r = await topicNames(
      w.client(["n0"], undefined, { maxBatch: 20 }),
      Array.from({ length: 300 }, (_, i) => [`w${i}`]),
      o,
    );
    expect((r as unknown as { names: unknown[] }).names).toHaveLength(300);
    expect(Math.max(...w.log.map((b) => b.methods.length))).toBe(20);
  });
});

describe("a row that can't be read is that row's alone", () => {
  const many = (n: number) => Array.from({ length: n }, (_, i) => [`w${i}`]);
  const setup = (n: number) => {
    const w = world();
    const texts = many(n).map((p, i) => w.say(A, w.place(...p), "en", { text: `Name ${i}` }));
    return { w, texts, places: many(n) };
  };
  const statuses = (r: unknown) =>
    (r as unknown as { names: { status: string }[] }).names.map((x) => x.status);
  const but = (n: number, bad: number[]) =>
    Array.from({ length: n }, (_, i) => (bad.includes(i) ? "UNKNOWN" : "PRESENT"));

  it("a head, or a text, whose own call fails", async () => {
    const { w, texts, places } = setup(50);
    const fail = new Set([w.at(w.place("w7"), "de"), texts[33] as Hex]);
    const r = await topicNames(
      w.client(["n0"], () => ({ fail })),
      places,
      o,
    );
    expect(statuses(r)).toEqual(but(50, [7, 33]));
    expect((r as unknown as { names: unknown[] }).names[7]).toMatchObject({
      word: "w7",
      id: w.place("w7"),
      reason: { code: expect.any(String) },
    });
  });
  it.each([12, 50])("a text whose reply breaks its whole request, among %i", async (n) => {
    const { w, texts, places } = setup(n);
    const giant = texts[5] as Hex;
    const r = await topicNames(
      w.client(["n0"], (b) => (b.calls.some((c) => c.id === giant) ? "down" : undefined)),
      places,
      o,
    );
    expect(statuses(r)).toEqual(but(n, [5]));
  });
  it("two such in one request", async () => {
    const { w, texts, places } = setup(30);
    const giants = [texts[2], texts[21]];
    const r = await topicNames(
      w.client(["n0"], (b) => (b.calls.some((c) => giants.includes(c.id)) ? "down" : undefined)),
      places,
      o,
    );
    expect(statuses(r)).toEqual(but(30, [2, 21]));
  });
  it("what a name doesn't rest on doesn't take it away: a later author's text, a language after the answer", async () => {
    const w = world();
    w.say(A, w.place("x"), "de", { text: "Erster" });
    const later = w.say(B, w.place("x"), "de", { text: "Zweiter" });
    const r = await topicNames(
      w.client(["n0"], () => ({ fail: new Set([later, w.at(w.place("x"), "en")]) })),
      [["x"], ["y"]],
      o,
    );
    expect(r).toMatchObject({
      names: [
        { status: "PRESENT", name: "Erster" },
        { status: "PRESENT", name: "y" },
      ],
    });
  });
  it("an earlier author's text that can't be read is unknown, never the next author's", async () => {
    const w = world();
    const first = w.say(A, w.place("x"), "de", { text: "Erster" });
    w.say(B, w.place("x"), "de", { text: "Zweiter" });
    const r = await topicNames(
      w.client(["n0"], () => ({ fail: new Set([first]) })),
      [["x"], ["y"]],
      o,
    );
    expect(r).toMatchObject({
      names: [
        { status: "UNKNOWN", word: "x" },
        { status: "PRESENT", name: "y" },
      ],
    });
  });
  it("another endpoint is asked for what is missing, and only for that", async () => {
    const { w, texts, places } = setup(50);
    const r = await topicNames(
      w.client(["n0", "n1"], (b) =>
        b.host === "n0" ? { fail: new Set([texts[33] as Hex]) } : undefined,
      ),
      places,
      o,
    );
    expect(statuses(r)).toEqual(but(50, []));
    expect(reads(w.log.filter((b) => b.host === "n1")).map((c) => c.id)).toEqual([texts[33]]);
  });
});

describe("a server that is down", () => {
  const places = Array.from({ length: 100 }, (_, i) => [`w${i}`]);
  it("is asked once, not row by row, and the whole read is unknown", async () => {
    const w = world();
    const r = await topicNames(
      w.client(["n0"], (b) =>
        b.calls.length
          ? "down"
          : b.methods.includes("eth_chainId") && w.log.length > 1
            ? "down"
            : undefined,
      ),
      places,
      o,
    );
    expect(r).toMatchObject({ status: "UNKNOWN", reason: { code: "RPC_UNAVAILABLE" } });
    expect(r).not.toHaveProperty("names");
    expect(wire(w.log)).toBe(1);
  });
  it("in the middle: what was read stays, and it isn't asked for the rest", async () => {
    const w = world();
    const efs = w.client(["n0"], () => (wire(w.log) > 2 ? "down" : undefined));
    const r = await topicNames(efs, places, { ...o, langs: [] });
    const names = (r as unknown as { names: { status: string }[] }).names;
    expect(names.filter((x) => x.status === "PRESENT").length).toBeGreaterThan(50);
    expect(names.filter((x) => x.status === "UNKNOWN").length).toBeGreaterThan(5);
    expect(wire(w.log)).toBe(3);
  });
});

describe("mistakes are said before anything is asked", () => {
  it.each([
    ["no list", "docs", "MISUSE"],
    ["no words", [["a"], []], "MISUSE"],
    ["a word the chain refuses", [["a"], ["a\\b"]], "MISUSE"],
    ["an id", [{ kind: "topic", id: ZERO }], "MISUSE"],
    [
      "a path below an address",
      [["a"], { kind: "path", words: ["a"], at: `0x${"0b".repeat(20)}` }],
      "UNSUPPORTED_PROFILE",
    ],
  ])("%s", async (_, places, code) => {
    const w = world();
    await expect(topicNames(w.client(["n0"]), places as never, o)).rejects.toMatchObject({ code });
    expect(w.log).toEqual([]);
  });
});
