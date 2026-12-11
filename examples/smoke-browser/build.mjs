// SPDX-License-Identifier: MIT
// S0 placeholder example: bundle the guest entry for the browser and inspect what got in.
import assert from "node:assert/strict";
import { build } from "esbuild";

const guest = await build({
  stdin: {
    contents:
      'import { checkName, createEfs } from "@efs/sdk"; import { openFile } from "@efs/sdk/files"; import { indexedDbJournal } from "@efs/sdk/web/journal"; console.log(checkName, createEfs, openFile, indexedDbJournal);',
    resolveDir: process.cwd(),
    loader: "js",
  },
  bundle: true,
  platform: "browser",
  format: "esm",
  metafile: true,
  write: false,
  logLevel: "silent",
});
const inputs = Object.keys(guest.metafile.inputs);
const nodeish = inputs.filter((p) => p.startsWith("node:") || p.includes("/dist/node/"));
assert.deepEqual(nodeish, [], `browser bundle pulled in Node code: ${nodeish.join(", ")}`);

// The Node-only subpath must not resolve under browser conditions.
let resolved = true;
try {
  await build({
    stdin: { contents: 'import "@efs/sdk/node";', resolveDir: process.cwd(), loader: "js" },
    bundle: true,
    platform: "browser",
    write: false,
    logLevel: "silent",
  });
} catch {
  resolved = false;
}
assert.equal(resolved, false, "@efs/sdk/node resolved under browser conditions");

// The startup grammar: @efs/sdk/links must bundle from SDK files alone (no viem, ox, abitype or @noble). Built with
// splitting, so a dynamic import is its own chunk: the list is the entry chunk's static graph. The ruled word fold's
// engine and data (names/word-fold.js, generated/fold-data.js, once the fold data is vendored) must never be in it.
const startup = await build({
  stdin: {
    contents:
      'import { formatRealm, link, parseLink, splitRealm } from "@efs/sdk/links"; console.log(formatRealm, link, parseLink, splitRealm);',
    resolveDir: process.cwd(),
    loader: "js",
  },
  bundle: true,
  splitting: true,
  outdir: "startup-out",
  platform: "browser",
  format: "esm",
  metafile: true,
  write: false,
  logLevel: "silent",
});
const outputs = startup.metafile.outputs;
const entry = Object.keys(outputs).find((o) => outputs[o].entryPoint === "<stdin>");
assert.ok(entry, "the startup build has no entry chunk");
const staticChunks = new Set();
const reach = (o) => {
  if (staticChunks.has(o)) return;
  staticChunks.add(o);
  for (const i of outputs[o].imports) if (i.kind === "import-statement") reach(i.path);
};
reach(entry);
const startupInputs = [...staticChunks]
  .flatMap((o) => Object.keys(outputs[o].inputs))
  .filter((p) => p !== "<stdin>")
  .map((p) => p.replace(/^.*\/@efs\/sdk\//, "@efs/sdk/"));
const lazyChunks = Object.keys(outputs).filter((o) => !staticChunks.has(o) && o.endsWith(".js"));
assert.deepEqual(
  startupInputs.sort(),
  [
    "@efs/sdk/dist/core/errors.js",
    "@efs/sdk/dist/core/platform.js",
    "@efs/sdk/dist/generated/constants.js", // the word limits and the refused-scalar table (data only)
    "@efs/sdk/dist/generated/inputs.js", // provenance; the fold data's loader once vendored (a dynamic import)
    "@efs/sdk/dist/generated/nfc.js", // the chain's pinned Unicode 18.0.0 NFC tables (data only; LIMITATIONS "Bundle size")
    "@efs/sdk/dist/generated/word-context.js", // the word rule's context tables, PICTOGRAPH and JOINING (data only)
    "@efs/sdk/dist/links/index.js",
    "@efs/sdk/dist/names/fold.js", // the word fold's switch and the interim fold (string code only)
    "@efs/sdk/dist/names/links.js",
    "@efs/sdk/dist/names/name.js", // checkName, for home path names
    "@efs/sdk/dist/names/nfc.js", // NFC at the chain's pin, never the engine's (checkWord code 14, checkName)
    "@efs/sdk/dist/names/segment.js", // the wire segment codec
    "@efs/sdk/dist/names/shape.js", // the link shape (~app, @lens, ;view, ?params; string code only)
    "@efs/sdk/dist/names/word-context.js", // the word rule's context rule (joiners, flags; checkWord code 15)
    "@efs/sdk/dist/names/word.js", // checkWord, the chain's word grammar
  ],
  `@efs/sdk/links pulled in more than the grammar: ${startupInputs.join(", ")}`,
);
const startupBytes = startup.outputFiles
  .filter((f) => [...staticChunks].some((o) => f.path.endsWith(o)))
  .reduce((n, f) => n + f.contents.length, 0);
console.log(
  `smoke-browser: @efs/sdk/links bundles alone (${startupBytes} bytes; ${lazyChunks.length} lazy chunk(s): ${lazyChunks.map((o) => `${o} ${outputs[o].bytes} bytes`).join(", ") || "none"})`,
);

const bytes = guest.outputFiles.reduce((n, f) => n + f.contents.length, 0);
console.log(`smoke-browser: ok (${inputs.length} input modules, ${bytes} bytes; trend only)`);
