// SPDX-License-Identifier: MIT
// The SDK's names against the chain's display-name vectors (contracts 06c8d97, docs/design/display-name.md:
// EfsProperties.displayName, the rows test/consumer/DisplayName.t.sol asserts). Each row runs the SDK's own reads over
// a fake chain (subject → label key → author → head; a taken-back head is no head) and maps the answer onto
// displayName's (text, source, language, author): topicName's last segment for a topic given as words, and displayName
// for every row (words, a topic, a home or any id). The `label` rows (d', e1') are labelOf's, the label law's twin.
// The fake answers spokenAt (every author who has spoken, displayName's read), valuesAt (the Lens winner, labelOf's)
// and readRecords (what an id is: a word page, a path, a text record, or no record).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { Basis, Session, Step } from "../src/chain/pool.ts";
import { createEfs, type Efs } from "../src/client.ts";
import { type Address, type Hex, hexToBytes, type PrincipalId } from "../src/core/hex.ts";
import { utf8Encode } from "../src/core/platform.ts";
import { displayName, labelOf, topicName } from "../src/tags/names.ts";
import type { Stated } from "../src/tags/properties.ts";
import { ROOT_PLACE } from "../src/tags/subfolders.ts";
import {
  homeId,
  labelKey,
  pathBody,
  pathIds,
  topicTypesOf,
  wordPageId,
} from "../src/tags/topics.ts";

/** The fake chain: subject → label key → author → head. */
type Head = { yes: Stated["value"] } | "no";
const chain = new Map<string, Map<string, Map<string, Head>>>();

vi.mock("../src/chain/pool.ts", async (orig) => ({
  ...(await orig<typeof import("../src/chain/pool.ts")>()),
  onEndpoint: async <T>(_pool: unknown, read: (s: Session) => Promise<Step<T>>) => {
    const r = await read({} as Session);
    return r.ok
      ? { ok: true, value: r.value, endpoint: "fake", attempts: [] }
      : { ok: false, reason: r.reason, attempts: [] };
  },
}));
vi.mock("../src/tags/properties.ts", async (orig) => ({
  ...(await orig<typeof import("../src/tags/properties.ts")>()),
  valuesAt: async (
    _ctx: unknown,
    _s: unknown,
    _b: unknown,
    principals: readonly PrincipalId[],
    cells: readonly { subject: Hex; key: Hex }[],
  ) => {
    const found: (Stated | null)[] = [];
    const blocked: (PrincipalId | null)[] = [];
    for (const { subject, key } of cells) {
      const heads = chain.get(subject.toLowerCase())?.get(key.toLowerCase());
      let f: Stated | null = null;
      let b: PrincipalId | null = null;
      for (const p of principals) {
        const h = heads?.get(p);
        if (h === undefined) continue;
        if (h === "no") b = p;
        else f = { author: p, target: REC, value: h.yes };
        break;
      }
      found.push(f);
      blocked.push(b);
    }
    return { ok: true, value: { found, blocked } };
  },
  spokenAt: async (
    _ctx: unknown,
    _s: unknown,
    _b: unknown,
    principals: readonly PrincipalId[],
    cells: readonly { subject: Hex; key: Hex }[],
  ) => ({
    ok: true,
    value: cells.map(({ subject, key }) => {
      const heads = chain.get(subject.toLowerCase())?.get(key.toLowerCase());
      return principals.flatMap((p) => {
        const h = heads?.get(p);
        if (h === undefined) return [];
        return h === "no"
          ? [{ author: p, said: "no" }]
          : [{ author: p, said: "yes", stated: { author: p, target: REC, value: h.yes } }];
      });
    }),
  }),
}));
/** The fake ledger's records: id → Type and body (word pages, paths, the text record); any other id has none. */
const registry = new Map<string, { typeId: Hex; body: Uint8Array }>();
vi.mock("../src/content/records.ts", async (orig) => ({
  ...(await orig<typeof import("../src/content/records.ts")>()),
  readRecords: async (_s: unknown, _d: unknown, _h: unknown, ids: readonly Hex[]) => ({
    ok: true,
    value: ids.map((id) => {
      const r = registry.get(id.toLowerCase());
      return r
        ? { id, status: "PRESENT", typeId: r.typeId, length: r.body.length, body: r.body }
        : { id, status: "ABSENT_PROVEN", typeId: `0x${"00".repeat(32)}`, length: 0 };
    }),
  }),
}));

const deployment = JSON.parse(
  readFileSync(join(import.meta.dirname, "../fixtures/rpc/deployment.json"), "utf8"),
) as unknown;
let efs: Efs;
const BASIS = {
  chainId: 1,
  blockNumber: 1n,
  blockHash: `0x${"00".repeat(32)}`,
  executionSet: "0x",
} as unknown as Basis;

const A = `0x${"a1".repeat(32)}` as PrincipalId;
const B = `0x${"b2".repeat(32)}` as PrincipalId;
const C = `0x${"c3".repeat(32)}` as PrincipalId;
const WHO: Record<string, PrincipalId> = { A, B, C };
const NAME_OF = new Map<string, string>([
  [A, "A"],
  [B, "B"],
  [C, "C"],
]);
const REC = `0x${"cc".repeat(32)}` as Hex;
const HOME = "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc" as Address;
const FILE = `0x${"f1".repeat(32)}` as Hex;
const HEX_WORD = `0x${"ab".repeat(32)}`; // 66 bytes: hexWord's shape, a word the chain admits

/** The subjects, by the doc's names. Paths are their words; the rest are ids. */
const PATHS: Record<string, string[]> = {
  apps: ["apps"],
  marketPage: ["market"],
  stallsPage: ["stalls"],
  hexPage: [HEX_WORD],
  market: ["apps", "market"],
  "/apps/market/stalls": ["apps", "market", "stalls"],
  "/apps/market/apps": ["apps", "market", "apps"],
  "/apps/market/stalls/market": ["apps", "market", "stalls", "market"],
  "/apps/market/<hexWord>": ["apps", "market", HEX_WORD],
};
const IDS: Record<string, Hex> = {
  file: FILE,
  root: ROOT_PLACE as Hex,
  created: `0x${"e5".repeat(32)}` as Hex,
  unknown: `0x${"9d".repeat(32)}` as Hex,
  textRecord: REC,
};
let idOf: (subject: string) => Hex;

/** A statement: [author, lang, value, on]; value: a text, "no" (not this), "back" (taken back), or a non-text. */
type V = string | { addr: true } | { record: "apps" | "marketPage" } | { created: true };
type S = [string, string, V, string?];
const ADDR = { addr: true } as const;

type Answer =
  | { text: string; source: 0 | 1 | 2 | 3; language: number; author: string }
  | { error: string };
type Row = {
  id: string;
  state: S[];
  subject: string;
  langs: string[];
  authors?: string[];
  maxBytes?: number;
  chain: Answer;
};
const ok = (text: string, source: 0 | 1 | 2 | 3, language = 0, author = "0"): Answer => ({
  text,
  source,
  language,
  author,
});
const word = (w: string) => ok(w, 3);
const none = ok("", 0);
const err = (e: string): Answer => ({ error: e });

const a2: S[] = [
  ["A", "en", "Market"],
  ["A", "fr", "Marché"],
];
const c2: S[] = [
  ["A", "fr", "Marché"],
  ["B", "en", "Bob's market"],
];
const d2: S[] = [
  ["A", "en", ADDR],
  ["B", "en", "no"],
  ["C", "en", "Carol's market"],
];
const f1: S[] = [
  ["A", "en", "no"],
  ["B", "en", ADDR],
  ["B", "und", "MARKET"],
];
const f3: S[] = [...f1, ["A", "und", "Market"]];
const h7: S[] = [["A", "und", "Market", "marketPage"]];
const h8: S[] = [...h7, ["A", "en", "Marketplace"]];
const h9: S[] = [...h8, ["A", "und", "no", "marketPage"], ["B", "und", "MARKET", "marketPage"]];
const h9b: S[] = [...h9, ["A", "und", ADDR, "marketPage"]];
const h10: S[] = [["A", "und", "Apps", "apps"]];
const h11: S[] = [
  ["A", "und", "Market", "marketPage"],
  ["B", "und", "The Market Hall"],
];
const j1: S[] = [
  ["A", "en", "Market"],
  ["B", "en", "Bob's market"],
  ["A", "en", "back"],
];
const k3: S[] = [["B", "en", "Bob's market"]];
const k4: S[] = [...k3, ["A", "en", "Market"]];
const k7: S[] = [["A", "und", "The Stalls", "stallsPage"]];
const m: S[] = [
  ["A", "en", "Market"],
  ["B", "pt-br", "Mercado"],
];
const u: S[] = [
  ["A", "en", "Market"],
  ["A", "und", "MARKET"],
];
const EN = ["en"];
const EN_FR = ["en", "fr"];

/** The doc's vector table, row for row (d' and e1' are `label` rows: labelOf's counterpart). */
const ROWS: Row[] = [
  {
    id: "a1",
    state: [["A", "en", "Market"]],
    subject: "market",
    langs: EN_FR,
    chain: ok("Market", 1, 0, "A"),
  },
  { id: "a2", state: a2, subject: "market", langs: EN_FR, chain: ok("Market", 1, 0, "A") },
  { id: "a3", state: a2, subject: "market", langs: ["fr", "en"], chain: ok("Marché", 1, 0, "A") },
  {
    id: "a4",
    state: [...a2, ["B", "en", "Bob's market"]],
    subject: "market",
    langs: EN_FR,
    chain: ok("Market", 1, 0, "A"),
  },
  {
    id: "a5",
    state: [...a2, ["B", "en", "Bob's market"]],
    subject: "market",
    langs: EN_FR,
    authors: ["B", "A"],
    chain: ok("Bob's market", 1, 0, "B"),
  },
  {
    id: "b",
    state: [["A", "fr", "Marché"]],
    subject: "market",
    langs: EN_FR,
    chain: ok("Marché", 1, 1, "A"),
  },
  {
    id: "c",
    state: [["B", "en", "Bob's market"]],
    subject: "market",
    langs: EN,
    chain: ok("Bob's market", 1, 0, "B"),
  },
  { id: "c2", state: c2, subject: "market", langs: EN_FR, chain: ok("Bob's market", 1, 0, "B") },
  { id: "c3", state: c2, subject: "market", langs: ["fr", "en"], chain: ok("Marché", 1, 0, "A") },
  {
    id: "d",
    state: [
      ["A", "en", "no"],
      ["B", "en", "Market"],
    ],
    subject: "market",
    langs: EN,
    chain: ok("Market", 1, 0, "B"),
  },
  {
    id: "d2",
    state: d2,
    subject: "market",
    langs: EN,
    authors: ["A", "B", "C"],
    chain: ok("Carol's market", 1, 0, "C"),
  },
  {
    id: "d3",
    state: d2,
    subject: "market",
    langs: EN,
    authors: ["C", "B"],
    chain: ok("Carol's market", 1, 0, "C"),
  },
  { id: "d4", state: d2, subject: "market", langs: EN, chain: word("market") },
  {
    id: "e1",
    state: [
      ["A", "en", ADDR],
      ["B", "en", "Market"],
    ],
    subject: "market",
    langs: EN,
    chain: ok("Market", 1, 0, "B"),
  },
  {
    id: "e2",
    state: [
      ["A", "en", { record: "apps" }],
      ["B", "en", "Market"],
    ],
    subject: "market",
    langs: EN,
    chain: ok("Market", 1, 0, "B"),
  },
  {
    id: "e3",
    state: [["A", "en", { record: "marketPage" }, "apps"]],
    subject: "apps",
    langs: EN,
    chain: word("apps"),
  },
  {
    id: "e4",
    state: [
      ["A", "en", { created: true }],
      ["B", "en", "Market"],
    ],
    subject: "market",
    langs: EN,
    chain: ok("Market", 1, 0, "B"),
  },
  { id: "f1", state: f1, subject: "market", langs: EN, chain: ok("MARKET", 2, 1, "B") },
  { id: "f2", state: f1, subject: "market", langs: EN_FR, chain: ok("MARKET", 2, 2, "B") },
  { id: "f3", state: f3, subject: "market", langs: EN_FR, chain: ok("Market", 2, 2, "A") },
  {
    id: "f4",
    state: [...f3, ["A", "und", "no"]],
    subject: "market",
    langs: EN,
    chain: ok("MARKET", 2, 1, "B"),
  },
  { id: "g1", state: [], subject: "apps", langs: EN, chain: word("apps") },
  { id: "g2", state: [], subject: "marketPage", langs: EN_FR, chain: word("market") },
  { id: "h1", state: [], subject: "market", langs: EN, chain: word("market") },
  { id: "h2", state: [], subject: "/apps/market/stalls", langs: EN, chain: word("stalls") },
  { id: "h3", state: [], subject: "/apps/market/apps", langs: EN, chain: word("apps") },
  {
    id: "h4",
    state: [["A", "en", "Market (the word)", "marketPage"]],
    subject: "market",
    langs: EN,
    chain: word("market"),
  },
  {
    id: "h5",
    state: [["A", "en", "Market (the word)", "marketPage"]],
    subject: "marketPage",
    langs: EN,
    chain: ok("Market (the word)", 1, 0, "A"),
  },
  { id: "h6", state: [], subject: "hexPage", langs: EN, chain: word(HEX_WORD) },
  { id: "h6/path", state: [], subject: "/apps/market/<hexWord>", langs: EN, chain: word(HEX_WORD) },
  { id: "h7", state: h7, subject: "market", langs: EN, chain: ok("Market", 2, 1, "A") },
  { id: "h7b", state: h7, subject: "market", langs: EN_FR, chain: ok("Market", 2, 2, "A") },
  { id: "h7c", state: h7, subject: "market", langs: [], chain: ok("Market", 2, 0, "A") },
  { id: "h7d", state: h7, subject: "market", langs: ["und"], chain: ok("Market", 2, 1, "A") },
  { id: "h7e", state: h7, subject: "marketPage", langs: EN, chain: ok("Market", 2, 1, "A") },
  {
    id: "h7f",
    state: h7,
    subject: "/apps/market/stalls/market",
    langs: EN,
    chain: ok("Market", 2, 1, "A"),
  },
  { id: "h7g", state: h7, subject: "/apps/market/stalls", langs: EN, chain: word("stalls") },
  { id: "h8", state: h8, subject: "market", langs: EN, chain: ok("Marketplace", 1, 0, "A") },
  { id: "h8b", state: h8, subject: "market", langs: ["fr"], chain: ok("Market", 2, 1, "A") },
  { id: "h9", state: h9, subject: "market", langs: ["fr"], chain: ok("MARKET", 2, 1, "B") },
  { id: "h9b", state: h9b, subject: "market", langs: ["fr"], chain: ok("MARKET", 2, 1, "B") },
  {
    id: "h9c",
    state: [...h9b, ["B", "und", "back", "marketPage"]],
    subject: "market",
    langs: ["fr"],
    chain: word("market"),
  },
  { id: "h10", state: h10, subject: "market", langs: EN, chain: word("market") },
  { id: "h10b", state: h10, subject: "apps", langs: EN, chain: ok("Apps", 2, 1, "A") },
  { id: "h10c", state: h10, subject: "/apps/market/apps", langs: EN, chain: ok("Apps", 2, 1, "A") },
  { id: "h11", state: h11, subject: "market", langs: EN, chain: ok("The Market Hall", 2, 1, "B") },
  { id: "h11b", state: h11, subject: "marketPage", langs: EN, chain: ok("Market", 2, 1, "A") },
  ...(["file", "home", "root", "created", "unknown", "textRecord"] as const).map((x) => ({
    id: `i/${x}`,
    state: [] as S[],
    subject: x,
    langs: EN,
    chain: none,
  })),
  {
    id: "i2",
    state: [["A", "en", "Q4 report", "file"]],
    subject: "file",
    langs: EN,
    chain: ok("Q4 report", 1, 0, "A"),
  },
  {
    id: "i3",
    state: [["B", "und", "Alice", "home"]],
    subject: "home",
    langs: EN,
    chain: ok("Alice", 2, 1, "B"),
  },
  {
    id: "i4",
    state: [["B", "fr", "Racine", "root"]],
    subject: "root",
    langs: EN_FR,
    chain: ok("Racine", 1, 1, "B"),
  },
  {
    id: "i5",
    state: [
      ["C", "en", "Spam"],
      ["C", "und", "SPAM"],
    ],
    subject: "market",
    langs: EN,
    chain: word("market"),
  },
  { id: "j1", state: j1, subject: "market", langs: EN, chain: ok("Bob's market", 1, 0, "B") },
  {
    id: "j2",
    state: [...j1, ["B", "en", "back"]],
    subject: "market",
    langs: EN,
    chain: word("market"),
  },
  {
    id: "j3",
    state: [...j1, ["B", "en", "back"], ["A", "en", "Market again"]],
    subject: "market",
    langs: EN,
    chain: ok("Market again", 1, 0, "A"),
  },
  {
    id: "k1",
    state: [],
    subject: "apps",
    langs: EN,
    maxBytes: 3,
    chain: err("E_EFS_TOO_LONG(apps, 4, 3)"),
  },
  {
    id: "k2",
    state: [],
    subject: "market",
    langs: EN,
    maxBytes: 5,
    chain: err("E_EFS_TOO_LONG(marketPage, 6, 5)"),
  },
  {
    id: "k3",
    state: k3,
    subject: "market",
    langs: EN,
    maxBytes: 11,
    chain: err("E_EFS_TOO_LONG(text record, 12, 11)"),
  },
  {
    id: "k4",
    state: k4,
    subject: "market",
    langs: EN,
    maxBytes: 6,
    chain: ok("Market", 1, 0, "A"),
  },
  {
    id: "k5",
    state: k4,
    subject: "market",
    langs: EN,
    authors: ["B", "A"],
    maxBytes: 6,
    chain: err("E_EFS_TOO_LONG(text record, 12, 6)"),
  },
  {
    id: "k6",
    state: [...k4, ["A", "und", "MARKET"], ["A", "en", "back"]],
    subject: "market",
    langs: EN,
    maxBytes: 6,
    chain: err("E_EFS_TOO_LONG(text record, 12, 6)"),
  },
  {
    id: "k7",
    state: k7,
    subject: "/apps/market/stalls",
    langs: EN,
    maxBytes: 6,
    chain: err("E_EFS_TOO_LONG(text record, 10, 6)"),
  },
  {
    id: "k8",
    state: k7,
    subject: "/apps/market/stalls",
    langs: EN,
    maxBytes: 10,
    chain: ok("The Stalls", 2, 1, "A"),
  },
  { id: "l1", state: [], subject: "market", langs: [], chain: word("market") },
  {
    id: "l1/en-only",
    state: [["A", "en", "Market"]],
    subject: "market",
    langs: [],
    chain: word("market"),
  },
  {
    id: "l2",
    state: [
      ["A", "en", "Market"],
      ["B", "und", "MARKET"],
    ],
    subject: "market",
    langs: [],
    chain: ok("MARKET", 2, 0, "B"),
  },
  { id: "m1", state: m, subject: "market", langs: ["EN"], chain: ok("Market", 1, 0, "A") },
  { id: "m1/en", state: m, subject: "market", langs: ["en"], chain: ok("Market", 1, 0, "A") },
  { id: "m2", state: m, subject: "market", langs: ["pt-br"], chain: ok("Mercado", 1, 0, "B") },
  {
    id: "m2/PT-BR,en",
    state: m,
    subject: "market",
    langs: ["PT-BR", "en"],
    chain: ok("Mercado", 1, 0, "B"),
  },
  { id: "u1", state: u, subject: "market", langs: ["und", "en"], chain: ok("MARKET", 1, 0, "A") },
  { id: "u2", state: u, subject: "market", langs: ["en", "und"], chain: ok("Market", 1, 0, "A") },
  { id: "u3", state: u, subject: "market", langs: ["fr", "UND"], chain: ok("MARKET", 1, 1, "A") },
  { id: "u4", state: u, subject: "market", langs: ["fr"], chain: ok("MARKET", 2, 1, "A") },
  { id: "u5", state: [], subject: "apps", langs: ["und"], chain: word("apps") },
  { id: "u5/UND,en", state: [], subject: "apps", langs: ["UND", "en"], chain: word("apps") },
  { id: "u6", state: [], subject: "market", langs: ["en", "und"], chain: word("market") },
  { id: "u7", state: [], subject: "home", langs: ["und"], chain: none },
  {
    id: "u8",
    state: [["A", "en", "Market"]],
    subject: "market",
    langs: ["und", "en"],
    chain: ok("Market", 1, 1, "A"),
  },
  {
    id: "r1",
    state: [["A", "en", "Market"]],
    subject: "market",
    langs: EN,
    authors: [],
    chain: err("E_EFS_READ(7, 9)"),
  },
  {
    id: "r1/no-langs",
    state: [["A", "en", "Market"]],
    subject: "market",
    langs: [],
    authors: [],
    chain: err("E_EFS_READ(7, 9)"),
  },
];

/** The `label` rows (d', e1'): labelOf is the SDK's label read. */
const LABEL_ROWS: Row[] = [
  {
    id: "d'",
    state: [
      ["A", "en", "no"],
      ["B", "en", "Market"],
    ],
    subject: "market",
    langs: EN,
    chain: err("E_EFS_PROPERTY_HIDDEN(position)"),
  },
  {
    id: "e1'",
    state: [
      ["A", "en", ADDR],
      ["B", "en", "Market"],
    ],
    subject: "market",
    langs: EN,
    chain: err("E_EFS_NOT_TEXT(position, A, address word, 3, 0)"),
  },
];

/**
 * The rows the SDK answers differently. Empty since typed names (2026-12-11): every row agrees. A row that starts to
 * differ fails here; one listed here runs as a known failure (it.fails), so a row that starts agreeing fails too until
 * it leaves the list.
 */
const DIFFERS = new Set<string>([]);

function load(state: S[]): void {
  chain.clear();
  for (const [who, lang, v, on = "market"] of state) {
    const subject = idOf(on).toLowerCase();
    const key = labelKey(lang).toLowerCase();
    const bySubject = chain.get(subject) ?? new Map<string, Map<string, Head>>();
    chain.set(subject, bySubject);
    const byKey = bySubject.get(key) ?? new Map<string, Head>();
    bySubject.set(key, byKey);
    const p = WHO[who] as PrincipalId;
    if (v === "back") byKey.delete(p);
    else if (v === "no") byKey.set(p, "no");
    else if (typeof v === "string") byKey.set(p, { yes: { kind: "text", text: v, record: REC } });
    else if ("addr" in v) byKey.set(p, { yes: { kind: "address", address: HOME } });
    else if ("record" in v)
      byKey.set(p, {
        yes: { kind: "record", record: idOf(v.record), typeId: topicTypesOf(efs.deployment).word },
      });
    else byKey.set(p, { yes: { kind: "file", subject: `0x${"e5".repeat(32)}` as Hex } });
  }
}

/** A TOO_LONG's record by the doc's names: a word page by its subject's name, any text record as "text record". */
const recordName = (record: Hex): string => {
  if (record.toLowerCase() === REC.toLowerCase()) return "text record";
  for (const name of Object.keys(PATHS))
    if (idOf(name).toLowerCase() === record.toLowerCase()) return name;
  return record;
};
const shown = (n: {
  text: string;
  code: 0 | 1 | 2 | 3;
  language: number;
  author: PrincipalId | null;
}) => ok(n.text, n.code, n.language, n.author === null ? "0" : (NAME_OF.get(n.author) ?? "?"));
const tooLong = (t: { record: Hex; length: number; maxBytes: number }) =>
  err(`E_EFS_TOO_LONG(${recordName(t.record)}, ${t.length}, ${t.maxBytes})`);

/** topicName's last segment, for a topic given as words (null for any other subject). */
async function topicAnswer(row: Row): Promise<Answer | null> {
  load(row.state);
  const lens = (row.authors ?? ["A", "B"]).map((a) => WHO[a] as PrincipalId);
  const words = PATHS[row.subject];
  if (!words) return null;
  try {
    const r = await topicName(efs, words, {
      lens,
      langs: row.langs,
      ...(row.maxBytes !== undefined ? { maxBytes: row.maxBytes } : {}),
    });
    if (r.status === "TOO_LONG") return tooLong(r.tooLong);
    if (r.status !== "PRESENT") return { error: `topicName ${r.status}` };
    const seg = r.segments[r.segments.length - 1];
    return seg ? shown(seg) : { error: "no segment" };
  } catch (e) {
    return { error: `throws ${(e as { code?: string }).code ?? (e as Error).message}` };
  }
}

/** displayName of the row's subject: words for a topic, a home, or the id. */
async function sdkAnswer(row: Row): Promise<Answer> {
  load(row.state);
  const lens = (row.authors ?? ["A", "B"]).map((a) => WHO[a] as PrincipalId);
  const words = PATHS[row.subject];
  const subject = words
    ? words
    : row.subject === "home"
      ? ({ kind: "home", address: HOME } as const)
      : ({ kind: "record", id: idOf(row.subject) } as const);
  try {
    const r = await displayName(efs, subject, {
      lens,
      langs: row.langs,
      ...(row.maxBytes !== undefined ? { maxBytes: row.maxBytes } : {}),
    });
    if (r.status === "TOO_LONG") return tooLong(r.tooLong);
    if (r.status === "UNKNOWN") return { error: `displayName ${r.status}` };
    return shown(r.name);
  } catch (e) {
    return { error: `throws ${(e as { code?: string }).code ?? (e as Error).message}` };
  }
}

async function labelAnswer(row: Row): Promise<Answer> {
  load(row.state);
  const lens = (row.authors ?? ["A", "B"]).map((a) => WHO[a] as PrincipalId);
  const r = await labelOf(efs, PATHS[row.subject] as string[], { lens, langs: row.langs });
  if (r.status === "PRESENT") return ok(r.label.text, 1, 0, NAME_OF.get(r.label.author) ?? "?");
  // ABSENT_PROVEN with the unusable winner named is the SDK's form of E_EFS_NOT_TEXT, with a hidden language named
  // E_EFS_PROPERTY_HIDDEN.
  const u = r.status === "ABSENT_PROVEN" ? r.unusable[0] : undefined;
  if (u) return err(`E_EFS_NOT_TEXT(position, ${NAME_OF.get(u.author)}, address word, 3, 0)`);
  if (r.status === "ABSENT_PROVEN" && r.hidden[0]) return err("E_EFS_PROPERTY_HIDDEN(position)");
  return { error: `labelOf ${r.status}` };
}

/** The two agree: the same name, or both refuse (an SDK MISUSE for a chain revert of the caller's input). */
function agrees(sdk: Answer, chainAnswer: Answer, row: Row): boolean {
  if ("error" in chainAnswer) {
    if (row.id.startsWith("r1")) return "error" in sdk && sdk.error === "throws MISUSE";
    return "error" in sdk && sdk.error === chainAnswer.error;
  }
  return JSON.stringify(sdk) === JSON.stringify(chainAnswer);
}

beforeAll(() => {
  const real = createEfs({
    rpcs: ["http://127.0.0.1:9/"],
    deployment,
    fetch: async () => {
      throw new Error("no request");
    },
  });
  // the client is frozen: a copy whose pin is VERIFIED at a fixed basis (the fake chain has one state)
  efs = {
    ...real,
    at: async () => ({
      kind: "efs.pin",
      status: "VERIFIED",
      basis: BASIS,
      live: {} as never,
      evidence: { attempts: [], requests: 0 },
    }),
  } as Efs;
  const t = topicTypesOf(efs.deployment);
  idOf = (subject) => {
    const words = PATHS[subject];
    if (words)
      return (
        words.length === 1 ? wordPageId(t, words[0] as string) : pathIds(t, words)[words.length - 1]
      ) as Hex;
    if (subject === "home") return homeId(HOME);
    const id = IDS[subject];
    if (!id) throw new Error(`no subject ${subject}`);
    return id;
  };
  // Every topic of the table is registered: each word's page and each path record; the text record is text/1.
  for (const words of Object.values(PATHS)) {
    const ids = pathIds(t, words);
    for (const [i, w] of words.entries()) {
      registry.set(wordPageId(t, w).toLowerCase(), { typeId: t.word, body: utf8Encode(w) });
      if (i > 0)
        registry.set((ids[i] as Hex).toLowerCase(), {
          typeId: t.path,
          body: hexToBytes(pathBody(t, ids[i - 1] as Hex, w)),
        });
    }
  }
  registry.set(REC.toLowerCase(), { typeId: t.text, body: utf8Encode("a text") });
});

describe("display-name vectors (contracts 06c8d97): topicName and labelOf against EfsProperties.displayName", () => {
  it("the table is the doc's: every row id once, and every known difference names a row", () => {
    const ids = [...ROWS, ...LABEL_ROWS].map((r) => r.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const d of DIFFERS) expect(ids).toContain(d);
  });
  for (const row of ROWS) {
    const test = DIFFERS.has(row.id) ? it.fails : it;
    test(`${row.id}: ${JSON.stringify(row.chain)}`, async () => {
      const sdk = await sdkAnswer(row);
      if (process.env["EFS_DISPLAY_NAME_REPORT"])
        console.log(`ROW\t${row.id}\t${JSON.stringify(sdk)}\t${JSON.stringify(row.chain)}`);
      expect(agrees(sdk, row.chain, row), JSON.stringify(sdk)).toBe(true);
    });
  }
  for (const row of ROWS.filter((r) => PATHS[r.subject])) {
    const test = DIFFERS.has(row.id) ? it.fails : it;
    test(`${row.id} (topicName, last segment): ${JSON.stringify(row.chain)}`, async () => {
      const sdk = (await topicAnswer(row)) as Answer;
      expect(agrees(sdk, row.chain, row), JSON.stringify(sdk)).toBe(true);
    });
  }
  for (const row of LABEL_ROWS) {
    const test = DIFFERS.has(row.id) ? it.fails : it;
    test(`${row.id} (label): ${JSON.stringify(row.chain)}`, async () => {
      const sdk = await labelAnswer(row);
      if (process.env["EFS_DISPLAY_NAME_REPORT"])
        console.log(`ROW\t${row.id}\t${JSON.stringify(sdk)}\t${JSON.stringify(row.chain)}`);
      expect(agrees(sdk, row.chain, row), JSON.stringify(sdk)).toBe(true);
    });
  }
});
