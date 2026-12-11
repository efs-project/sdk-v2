// SPDX-License-Identifier: MIT
// DEV ONLY: assemble the SECOND derivation of the fold data (fold-data.cpp's ICU 79.1 output) into the shape agreed
// with the contracts dev, so the SDK's fold engine (packages/sdk/src/names/word-fold.ts) can be tested on full data
// before the contracts' generator file rides the vendored bundle. The contracts' file replaces this one; the
// two can then be compared in a test, word for word. Node built-ins only.
//
//   node docs/design/word-fold/fold-data.mjs <fold-data.tsv> <libicudata path> \
//     > packages/sdk/test/vectors/fold-data-icu-18.0.0.json
//   pnpm exec biome format --write packages/sdk/test/vectors/fold-data-icu-18.0.0.json   (the repo's JSON format)
//
// refusedWord is docs/design/word-characters/generator/chain-table.txt (rules 1-6, the working default); leftToSdk is
// docs/design/word-characters/left-to-sdk.json; refusedText is a PLACEHOLDER: today's text/1 classes (1, 2, 3 and 5)
// of TopicProfile.REFUSED (Unicode 15.1) from the vendored topics vectors. The fold engine reads none of the three.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const [tsvPath, icuData] = process.argv.slice(2);
if (!tsvPath || !icuData) throw new Error("usage: fold-data.mjs <fold-data.tsv> <libicudata path>");
const ROOT = join(import.meta.dirname, "../../..");
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const rel = (p) => readFileSync(join(ROOT, p));
const h = (x) => Number.parseInt(x, 16);

const un = [],
  cc0 = [],
  co = [];
const cf = new Map(),
  dc = [],
  cc = new Map(),
  cp = [],
  ws = [];
let unicode = null;
for (const line of readFileSync(tsvPath, "utf8").trimEnd().split("\n")) {
  const [tag, ...f] = line.split("\t");
  if (tag === "U") unicode = f[0];
  else if (tag === "CF") {
    const [c, ...m] = f[0].split(" ");
    cf.set(h(c), m.map(h));
  } else if (tag === "DC") {
    const [c, ...m] = f[0].split(" ");
    dc.push([h(c), m.map(h)]);
  } else if (tag === "CC") cc.set(h(f[0]), Number(f[1]));
  else if (tag === "CP") cp.push([h(f[0]), h(f[1]), h(f[2])]);
  else if (tag === "WS") ws.push(h(f[0]));
  else if (tag === "UN") un.push(h(f[0]));
  else if (tag === "GC") (f[1] === "Cc" ? cc0 : co).push(h(f[0]));
}
if (unicode !== "18.0.0") throw new Error(`ICU reports Unicode ${unicode}, not 18.0.0`);

/** Merge sorted code points that share one value (compared as JSON) into [lo, hi, value] rows. */
function runs(entries) {
  const out = [];
  for (const [c, v] of entries) {
    const last = out[out.length - 1];
    if (last && last[1] === c - 1 && JSON.stringify(last[2]) === JSON.stringify(v)) last[1] = c;
    else out.push([c, c, v]);
  }
  return out;
}
const ranges = (cps) => runs(cps.map((c) => [c, 0])).map(([lo, hi]) => [lo, hi]);
const tableRanges = (text) =>
  text
    .trim()
    .split("\n")
    .map((l) => l.split(" ").map(h));

const topics = JSON.parse(rel("protocol-inputs/contracts/test/vectors/topics.json"));
const textRows = topics.refused.entries.filter((e) => [1, 2, 3, 5].includes(e.class));
const refusedText = [];
for (const { lo, hi } of textRows) {
  const last = refusedText[refusedText.length - 1];
  if (last && last[1] === lo - 1) last[1] = hi;
  else refusedText.push([lo, hi]);
}
const left = JSON.parse(rel("docs/design/word-characters/left-to-sdk.json")).codePoints.map((x) =>
  h(x.cp.slice(2)),
);

const data = {
  unicode,
  sources: [
    {
      file: `SECOND DERIVATION (dev only): ICU 79.1 ${icuData.split("/").pop()}`,
      sha256: sha(readFileSync(icuData)),
    },
    {
      file: "docs/design/word-characters/generator/chain-table.txt",
      sha256: sha(rel("docs/design/word-characters/generator/chain-table.txt")),
    },
    {
      file: "docs/design/word-characters/left-to-sdk.json",
      sha256: sha(rel("docs/design/word-characters/left-to-sdk.json")),
    },
    {
      file: "PLACEHOLDER refusedText: protocol-inputs/contracts/test/vectors/topics.json, text/1 classes 1, 2, 3, 5 (Unicode 15.1)",
      sha256: sha(rel("protocol-inputs/contracts/test/vectors/topics.json")),
    },
  ],
  nfkcCasefold: runs([...cf.entries()].sort((a, b) => a[0] - b[0])),
  decomposition: dc.sort((a, b) => a[0] - b[0]),
  ccc: runs([...cc.entries()].sort((a, b) => a[0] - b[0])),
  composition: cp.sort((a, b) => a[0] - b[0] || a[1] - b[1]),
  whiteSpace: ranges(ws.sort((a, b) => a - b)),
  refusedWord: tableRanges(
    rel("docs/design/word-characters/generator/chain-table.txt").toString("utf8"),
  ),
  refusedText,
  leftToSdk: left.sort((a, b) => a - b),
  unassigned: ranges(un.sort((a, b) => a - b)),
  // Rule 3's groups (word-characters/generator/README.md). Controls and private use from ICU's categories; the
  // surrogates are fixed by Unicode; the bidi, invisible and tag lists are EFS's own.
  never: {
    controls: ranges(cc0.sort((a, b) => a - b)),
    privateUse: ranges(co.sort((a, b) => a - b)),
    surrogates: [[0xd800, 0xdfff]],
    bidiControls: [
      [0x061c, 0x061c],
      [0x200e, 0x200f],
      [0x202a, 0x202e],
      [0x2066, 0x2069],
    ],
    invisibles: [
      [0x00ad, 0x00ad],
      [0x180e, 0x180e],
      [0x200b, 0x200b],
      [0x2060, 0x2064],
      [0xfeff, 0xfeff],
    ],
    tagCharacters: [
      [0xe0001, 0xe0001],
      [0xe0020, 0xe007f],
    ],
  },
};
// Format it with the repo's formatter afterwards (biome), as the header says.
process.stdout.write(`${JSON.stringify(data)}\n`);
