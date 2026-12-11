// SPDX-License-Identifier: MIT
// Test-only: the ruled word fold's data as the vendored release carries it (protocol-inputs/contracts, contracts
// cc2411b): test/vectors/fold.json (the fold data, tools/unicode/out/fold.json) and test/vectors/nfc.json (33,813
// words with Unicode's own NFC answers), each checked against the sha-256 lock.json pins when read. Injected into the
// fold switch with no network and no contracts checkout. (Until 06c8d97 was vendored these were copies from af45da8.)
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { WordFoldSource } from "../src/names/fold.ts";
import { createWordFold, type FoldData, loadFoldData } from "../src/names/word-fold.ts";

const ROOT = join(import.meta.dirname, "../../..");
const lock = JSON.parse(readFileSync(join(ROOT, "protocol-inputs/lock.json"), "utf8")) as {
  contracts: { commit: string; files: Record<string, string> };
};
const DIR = join(ROOT, "protocol-inputs/contracts");
const pin = (path: string): string => {
  const sha = lock.contracts.files[path];
  if (sha === undefined) throw new Error(`lock.json pins no ${path}`);
  return sha;
};

export const RELEASE_COMMIT = lock.contracts.commit;
export const FOLD_DATA_SHA256 = pin("test/vectors/fold.json");
export const NFC_VECTORS_SHA256 = pin("test/vectors/nfc.json");

function readPinned(path: string, sha256: string): string {
  const bytes = readFileSync(join(DIR, path));
  const got = createHash("sha256").update(bytes).digest("hex");
  if (got !== sha256) throw new Error(`${path}: sha-256 ${got}, not the lock's ${sha256}`);
  return bytes.toString("utf8");
}

let text: string | undefined;
/** The fold data's JSON text, as the release carries it. */
export const foldDataText = (): string => {
  text ??= readPinned("test/vectors/fold.json", FOLD_DATA_SHA256);
  return text;
};
/** The fold data, parsed (a fresh copy each call: loadFoldData must not see a shared object). */
export const foldData = (): FoldData => JSON.parse(foldDataText()) as FoldData;

/** A source for createFoldSwitch, the way generated WORD_FOLD_DATA.load builds the fold. `calls` counts the loads. */
export function ruledSource(): WordFoldSource & { calls: number } {
  const source = Object.assign(
    async () => {
      source.calls++;
      return createWordFold(loadFoldData(foldData()));
    },
    { calls: 0 },
  );
  return source;
}

/** The NFC vectors: words (UTF-8 hex) that are their own NFC, and words that are not. */
export function nfcVectors(): { nfc: string[]; notNfc: string[] } {
  const v = JSON.parse(readPinned("test/vectors/nfc.json", NFC_VECTORS_SHA256)) as {
    unicode: string;
    nfc: string[];
    notNfc: string[];
  };
  if (v.unicode !== "18.0.0") throw new Error(`nfc.json is Unicode ${v.unicode}`);
  return { nfc: v.nfc, notNfc: v.notNfc };
}
