// SPDX-License-Identifier: MIT
// The everyone picker against its vector table (test/vectors/everyone-winner.json), the table the contracts dev builds
// a "winner at a position" reader to. Each case runs the reads' own driver (runPick) over an in-memory source that
// serves the case's lists as the chain does: newest first-stated first, `page` entries a read, `live` the BOUND count.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { keccak256, toHex } from "viem";
import { describe, expect, it } from "vitest";
import type { Hex, PrincipalId } from "../src/core/hex.ts";
import {
  type HeadState,
  type ListKey,
  newPickState,
  type PickBase,
  type Picked,
  type PickHead,
  type PickSource,
  pickAt,
  pickStateFromWire,
  pickStateToWire,
  rankOf,
  runPick,
  type VersionPick,
} from "../src/files/everyone.ts";
import { FILES } from "../src/generated/constants.ts";

type VHead = {
  author: string;
  state: HeadState;
  target: string;
  admission: number;
  revision?: number;
};
type VExpect = Record<string, unknown> | null;
type NameCase = {
  label: string;
  lens: string[];
  folderStep: boolean;
  budget?: number | null;
  page?: number;
  firstCall?: string;
  name: { heads: VHead[] };
  files: Record<string, { heads: VHead[] }>;
  expect: Record<string, unknown>;
};
type FileCase = {
  label: string;
  lens: string[];
  file: string;
  budget?: number | null;
  page?: number;
  firstCall?: string;
  heads: VHead[];
  expect: Record<string, unknown>;
};
const table = JSON.parse(
  readFileSync(join(import.meta.dirname, "vectors/everyone-winner.json"), "utf8"),
) as { cases: NameCase[]; fileCases: FileCase[] };

/** A label as the word it stands for: keccak256 of its UTF-8 (the table's note). */
const word = (label: string) => keccak256(toHex(label)).toLowerCase() as Hex;
const labels = new Map<string, string>();
const w = (label: string) => {
  const x = word(label);
  labels.set(x, label);
  return x;
};
const back = (x: Hex) => labels.get(x.toLowerCase()) ?? x;
const head = (h: VHead): PickHead => ({
  author: w(h.author) as PrincipalId,
  state: h.state,
  targetKind: h.target.startsWith("F") ? FILES.targetKind.SUBJECT : FILES.targetKind.RECORD,
  target: w(h.target),
  admission: BigInt(h.admission),
  revision: BigInt(h.revision ?? 1),
});
const UNSET = (author: string): PickHead => ({
  author: w(author) as PrincipalId,
  state: "UNSET",
  targetKind: 0,
  target: `0x${"0".repeat(64)}`,
  admission: 0n,
  revision: 0n,
});
const lensOf = (lens: string[]) => ({
  authors: lens.filter((x) => x !== "everyone"),
  everyone: lens.includes("everyone"),
});
/** Each listed author's own head among `heads` (headsAt), in Lens order. */
const listedHeads = (authors: string[], heads: VHead[]) =>
  authors.map((a) => {
    const h = heads.find((x) => x.author === a);
    return h ? head(h) : UNSET(a);
  });

/** The case's lists, served as the chain serves them. */
function source(
  authors: string[],
  name: VHead[],
  files: Record<string, VHead[]>,
  counter: { entries: number },
): PickSource {
  const listOf = (k: ListKey): VHead[] => {
    if (k.level === "name") return name;
    const label = back(k.file);
    return files[label] ?? [];
  };
  return {
    open: async (k) => {
      const l = listOf(k);
      return {
        ok: true,
        value: { live: l.filter((h) => h.state === "BOUND").length, start: String(l.length) },
      };
    },
    page: async (k, at, n) => {
      const l = listOf(k);
      const end = Number(at);
      const from = Math.max(0, end - n);
      counter.entries += end - from;
      return {
        ok: true,
        value: {
          rows: l.slice(from, end).reverse().map(head),
          read: end - from,
          next: from > 0 ? String(from) : null,
        },
      };
    },
    fileLens: async (file) => ({
      ok: true,
      value: listedHeads(authors, files[back(file)] ?? []),
    }),
  };
}

const versionOut = (v: VersionPick | null): VExpect =>
  v === null
    ? null
    : v.status === "PRESENT"
      ? {
          status: "PRESENT",
          revision: back(v.head.target),
          author: back(v.head.author),
          by: v.by,
          fromEveryone: v.fromEveryone,
        }
      : v.status === "MASKED"
        ? { status: "MASKED", hiddenBy: back(v.by) }
        : { status: v.status };
const out = (p: Picked): Record<string, unknown> => {
  if (p.status === "MASKED") return { status: "MASKED", hiddenBy: back(p.by) };
  if (p.status === "ABSENT_PROVEN") return { status: p.status };
  if (p.status === "VERSION") return versionOut(p.version) as Record<string, unknown>;
  const entry = {
    target: back(p.entry.head.target),
    author: back(p.entry.head.author),
    by: p.entry.by,
    fromEveryone: p.entry.fromEveryone,
  };
  if (p.status === "NOT_A_FOLDER") return { status: p.status, entry };
  return { status: p.status, entry, version: versionOut(p.version) };
};

/** Run to the answer, reading on from each unfinished call; the first call's status, and the answer. */
async function drive(base: PickBase, src: PickSource, budget: number, page?: number) {
  let state = newPickState();
  let first: string | undefined;
  for (let call = 0; call < 100; call++) {
    const r = await runPick(base, src, { budget, ...(page ? { page } : {}) }, state);
    if (!r.ok) throw new Error(r.reason.detail ?? r.reason.code);
    // In the table's words: a file-level answer is its version's status.
    const p = r.value.done ? r.value.picked : null;
    first ??= !p
      ? "UNFINISHED"
      : p.status === "VERSION"
        ? (p.version?.status ?? "ABSENT_PROVEN")
        : p.status;
    if (r.value.done) return { first, picked: r.value.picked };
    // The state goes through JSON as a cursor carries it: plain data.
    state = pickStateFromWire(JSON.parse(JSON.stringify(pickStateToWire(r.value.state))));
  }
  throw new Error("never finished");
}

describe("the everyone picker: name cases", () => {
  it.each(table.cases)("$label", async (c) => {
    const { authors, everyone } = lensOf(c.lens);
    const counter = { entries: 0 };
    const files = Object.fromEntries(Object.entries(c.files).map(([k, v]) => [k, v.heads]));
    const src = source(authors, c.name.heads, files, counter);
    const base: PickBase = {
      at: "name",
      folderStep: c.folderStep,
      everyone,
      nameLens: listedHeads(authors, c.name.heads),
    };
    const got = await drive(base, src, c.budget ?? Number.MAX_SAFE_INTEGER, c.page);
    if (c.firstCall) expect(got.first).toBe(c.firstCall);
    expect(out(got.picked)).toEqual(c.expect);
  });
});

describe("the everyone picker: a file's version", () => {
  it.each(table.fileCases)("$label", async (c) => {
    const { authors, everyone } = lensOf(c.lens);
    const src = source(authors, [], { [c.file]: c.heads }, { entries: 0 });
    const got = await drive(
      { at: "file", file: w(c.file), everyone },
      src,
      c.budget ?? Number.MAX_SAFE_INTEGER,
      c.page,
    );
    if (c.firstCall) expect(got.first).toBe(c.firstCall);
    expect(out(got.picked)).toEqual(c.expect);
  });
});

describe("the seams", () => {
  it("rankOf is the newest save: the highest admission among BOUND heads, never a masked or released one", () => {
    const hs = [
      head({ author: "B", state: "BOUND", target: "R1", admission: 5 }),
      head({ author: "C", state: "MASKED", target: "R2", admission: 9 }),
      head({ author: "D", state: "BOUND", target: "R3", admission: 7 }),
      head({ author: "E", state: "RELEASED", target: "R4", admission: 8 }),
    ];
    expect(back((rankOf(hs) as PickHead).author)).toBe("D");
    expect(rankOf(hs.filter((h) => h.state !== "BOUND"))).toBeNull();
  });

  it("pickAt never answers from a list it has not finished: it asks for the read", () => {
    const base: PickBase = { at: "name", folderStep: false, everyone: true, nameLens: [] };
    expect(pickAt(base, newPickState())).toEqual({ status: "NEED", list: { level: "name" } });
  });

  it("a tie between two admissions is the endpoint's fault, never a coin toss", async () => {
    const counter = { entries: 0 };
    const src = source(
      [],
      [
        { author: "B", state: "BOUND", target: "F1", admission: 2 },
        { author: "C", state: "BOUND", target: "F2", admission: 3 },
      ],
      {
        F1: [{ author: "B", state: "BOUND", target: "R1", admission: 9 }],
        F2: [{ author: "C", state: "BOUND", target: "R2", admission: 9 }],
      },
      counter,
    );
    const r = await runPick(
      { at: "name", folderStep: false, everyone: true, nameLens: [] },
      src,
      { budget: 100 },
      newPickState(),
    );
    expect(r).toMatchObject({ ok: false, retryElsewhere: true, reason: { code: "RPC_ERROR" } });
  });

  it("a list that ends with fewer BOUND authors than its live count is the endpoint's fault", async () => {
    const src: PickSource = {
      open: async () => ({ ok: true, value: { live: 2, start: "1" } }),
      page: async () => ({
        ok: true,
        value: {
          rows: [head({ author: "B", state: "BOUND", target: "F1", admission: 2 })],
          read: 1,
          next: null,
        },
      }),
      fileLens: async () => ({ ok: true, value: [] }),
    };
    const r = await runPick(
      { at: "name", folderStep: false, everyone: true, nameLens: [] },
      src,
      { budget: 100 },
      newPickState(),
    );
    expect(r).toMatchObject({ ok: false, retryElsewhere: true });
  });

  it("live 0: the level is empty, and no page is read", async () => {
    let pages = 0;
    const src: PickSource = {
      open: async () => ({ ok: true, value: { live: 0, start: "5" } }),
      page: async () => {
        pages++;
        return { ok: true, value: { rows: [], read: 1, next: null } };
      },
      fileLens: async () => ({ ok: true, value: [] }),
    };
    const r = await runPick(
      { at: "name", folderStep: false, everyone: true, nameLens: [] },
      src,
      { budget: 100 },
      newPickState(),
    );
    expect(r).toEqual({
      ok: true,
      value: { done: true, picked: { status: "ABSENT_PROVEN" }, read: 0 },
    });
    expect(pages).toBe(0);
  });
});
