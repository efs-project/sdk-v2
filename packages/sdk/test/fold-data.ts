// SPDX-License-Identifier: MIT
// Test-only: the ruled word fold's data as the next contracts release carries it, injected into the fold switch with no
// network and no contracts checkout. test/vectors/contracts-af45da8/ holds two release documents byte for byte
// (contracts-v2 af45da850d8f0342213084194df73d82d16dc7ee): test/vectors/fold.json (tools/unicode/out/fold.json, the
// fold data; identical to the names head b5dd35e's) and test/vectors/nfc.json (33,791 words with Unicode's own NFC
// answers). Each is checked against its sha-256 when read. Once a vendored bundle carries them
// (protocol-inputs/contracts/test/vectors/), these copies can go.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { WordFoldSource } from "../src/names/fold.ts";
import { createWordFold, type FoldData, loadFoldData } from "../src/names/word-fold.ts";

export const RELEASE_COMMIT = "af45da850d8f0342213084194df73d82d16dc7ee";
export const FOLD_DATA_SHA256 = "c2d63409d2d0e213559d12775922314286f9b93fb8a4e1ecdc9b419ae56132db";
export const NFC_VECTORS_SHA256 =
  "ae925f4cb662a7ca502565ab8fe2259f37ab3d81318b6f7e4dcb9b8e751da57c";

const DIR = join(import.meta.dirname, "vectors/contracts-af45da8");

function readPinned(file: string, sha256: string): string {
  const bytes = readFileSync(join(DIR, file));
  const got = createHash("sha256").update(bytes).digest("hex");
  if (got !== sha256) throw new Error(`${file}: sha-256 ${got}, not the release's ${sha256}`);
  return bytes.toString("utf8");
}

let text: string | undefined;
/** The fold data's JSON text, as the release carries it. */
export const foldDataText = (): string => {
  text ??= readPinned("fold.json", FOLD_DATA_SHA256);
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
  const v = JSON.parse(readPinned("nfc.json", NFC_VECTORS_SHA256)) as {
    unicode: string;
    nfc: string[];
    notNfc: string[];
  };
  if (v.unicode !== "18.0.0") throw new Error(`nfc.json is Unicode ${v.unicode}`);
  return { nfc: v.nfc, notNfc: v.notNfc };
}
