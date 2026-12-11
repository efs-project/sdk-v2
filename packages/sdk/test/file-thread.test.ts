// SPDX-License-Identifier: MIT
// A file's comment thread (fileThread): its exact shape, the lowercase spelling, the refusals, that the id word is a
// word the chain admits, and the on-chain twin: the thread's topic id computed the way EfsTopics.pathId computes it
// (packages/solidity/test/FileThread.t.sol runs the same vector through the library itself).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { encodeAbiParameters, toHex } from "viem";
import { describe, expect, it } from "vitest";
import type { Hex } from "../src/core/hex.ts";
import { recordId } from "../src/protocol/keys.ts";
import {
  checkWord,
  FILE_THREAD_WORD,
  fileOfThread,
  fileThread,
  pathId,
  placeId,
  type TopicTypes,
} from "../src/tags/index.ts";

const IN = join(import.meta.dirname, "../../../protocol-inputs/contracts/test/vectors");
const ids = JSON.parse(readFileSync(join(IN, "ids.json"), "utf8"));
const topics = JSON.parse(readFileSync(join(IN, "topics.json"), "utf8"));
const T: TopicTypes = {
  word: topics.typeIds["topic-word/1"],
  path: topics.typeIds["topic/1"],
  text: topics.typeIds["text/1"],
};
/** The contracts' subject vector (Keys.subject of the vector principal and salt): hex letters in it, so case shows. */
const SUBJECT = ids.outputs.subjectId as Hex;
/** The thread's topic id for SUBJECT under the vector Types: the same constant as FileThread.t.sol's THREAD. */
const THREAD_ID = "0x00e43a11723baca6ac8097935e93dfdcbef6559d00a8d55207fe1c3a97ed3fd9";

describe("fileThread", () => {
  it("is [talk, the subject id in lowercase hex]: an exact vector", () => {
    expect(SUBJECT).toBe("0xadb6eaa0e491939e365e25da8ecb4b5306dc9e8d6e12e7332241de1f1c035df1");
    expect(FILE_THREAD_WORD).toBe("talk");
    expect(fileThread(SUBJECT as never)).toEqual([
      "talk",
      "0xadb6eaa0e491939e365e25da8ecb4b5306dc9e8d6e12e7332241de1f1c035df1",
    ]);
  });

  it("lowercases the id: one spelling, whatever the case given", () => {
    const upper = `0x${SUBJECT.slice(2).toUpperCase()}` as Hex;
    const mixed = `0X${SUBJECT.slice(2, 34).toUpperCase()}${SUBJECT.slice(34)}` as Hex;
    expect(fileThread(upper as never)).toEqual(fileThread(SUBJECT as never));
    expect(fileThread(mixed as never)).toEqual(fileThread(SUBJECT as never));
  });

  it("refuses anything that isn't a 32-byte hex id (MISUSE)", () => {
    for (const bad of [
      "",
      "0x",
      SUBJECT.slice(0, 64), // 31.5 bytes
      `${SUBJECT}00`, // 33 bytes
      SUBJECT.slice(2), // no 0x
      `0x${"g".repeat(64)}`,
      ` ${SUBJECT}`,
      "0x1111111111111111111111111111111111111111", // an address is not a file
      undefined,
      42,
      { kind: "file", subject: SUBJECT }, // a FileRef: pass its subject
    ])
      expect(() => fileThread(bad as never), String(bad)).toThrow(
        expect.objectContaining({ code: "MISUSE" }),
      );
  });

  it("the id word is a word the chain admits (66 ASCII bytes; only 0x + 40 hex is an address)", () => {
    const [, word] = fileThread(SUBJECT as never);
    const c = checkWord(word);
    expect(c.ok && c.bytes.length).toBe(66);
    expect(checkWord(FILE_THREAD_WORD).ok).toBe(true);
    // The uppercase spelling is refused by the chain (code 3), so lowercase is the only one.
    const u = checkWord(`0x${SUBJECT.slice(2).toUpperCase()}`);
    expect(u.ok ? 0 : u.code).toBe(3);
  });

  it("twin: the thread's topic id is EfsTopics.pathId(t, [bytes('talk'), bytes(lowercase hex)])", () => {
    // EfsTopics.pathId, step by step: wordPageId = recordId(t.word, word); childId = recordId(t.topic,
    // abi.encode(parent, wordPageId(t.word, word))). Built here from recordId alone, not from the SDK's pathId.
    const page = (w: string) => recordId(T.word, toHex(new TextEncoder().encode(w)));
    const root = page("talk");
    const twin = recordId(
      T.path,
      encodeAbiParameters(
        [{ type: "bytes32" }, { type: "bytes32" }],
        [root, page(SUBJECT.toLowerCase())],
      ),
    );
    expect(twin).toBe(THREAD_ID);
    expect(pathId(T, fileThread(SUBJECT as never))).toBe(THREAD_ID);
    // And the constant is the one the Solidity test checks against the library itself.
    const sol = readFileSync(
      join(import.meta.dirname, "../../solidity/test/FileThread.t.sol"),
      "utf8",
    );
    expect(sol).toContain(THREAD_ID);
    expect(sol).toContain(T.word);
    expect(sol).toContain(T.path);
    expect(sol).toContain(SUBJECT);
  });

  it("fileOfThread is the way back: fileOfThread(fileThread(x)) === x, in lowercase", () => {
    expect(fileOfThread(fileThread(SUBJECT as never))).toBe(SUBJECT);
    const upper = `0x${SUBJECT.slice(2).toUpperCase()}` as Hex;
    expect(fileOfThread(fileThread(upper as never))).toBe(SUBJECT);
    for (let i = 0; i < 20; i++) {
      const x = `0x${Array.from({ length: 64 }, () => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("")}`;
      expect(fileOfThread(fileThread(x as never))).toBe(x);
    }
  });

  it("fileOfThread is undefined for every other place", () => {
    const hex = SUBJECT.slice(2);
    for (const place of [
      ["talk", `0x${hex.toUpperCase()}`], // uppercase: not a word, never a thread
      ["talk", `0x${hex.slice(0, 4).toUpperCase()}${hex.slice(4)}`],
      ["talk", `0x${hex.slice(0, 40)}`], // a 40-digit id (an address-shaped word)
      ["talk", `0x${hex.slice(0, 63)}`],
      ["talk", `0x${hex}0`],
      ["talk", hex], // no 0x
      ["talk", `0X${hex}`],
      ["Talk", SUBJECT], // another root word (no fold: exactly "talk")
      ["chat", SUBJECT],
      [SUBJECT],
      ["talk"],
      ["talk", SUBJECT, "replies"], // extra words
      ["x", "talk", SUBJECT],
      [],
      { kind: "topic", id: SUBJECT },
      { kind: "home", address: "0x1111111111111111111111111111111111111111" },
    ])
      expect(fileOfThread(place as never), JSON.stringify(place)).toBeUndefined();
  });

  it("is a place the readers and planners take as words (placeId folds nothing away)", () => {
    const efs = {
      deployment: { typeIds: { "topic-word/1": T.word, "topic/1": T.path, "text/1": T.text } },
    };
    expect(placeId(efs as never, fileThread(SUBJECT as never)).id).toBe(THREAD_ID);
  });
});
