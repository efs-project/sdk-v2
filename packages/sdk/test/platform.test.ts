// SPDX-License-Identifier: MIT
// utf8DecodeStrict: undefined only for bytes that are not UTF-8. A runtime with no TextDecoder is a platform fault,
// thrown, never read as "not text".
import { afterEach, describe, expect, it } from "vitest";
import { utf8DecodeStrict } from "../src/core/platform.ts";

const g = globalThis as { TextDecoder?: unknown };
const real = g.TextDecoder;
afterEach(() => {
  g.TextDecoder = real;
});

describe("utf8DecodeStrict", () => {
  it("UTF-8 decodes; one leading byte order mark is removed, a second stays", () => {
    expect(utf8DecodeStrict(new Uint8Array([0x68, 0x69]))).toBe("hi");
    const bom = [0xef, 0xbb, 0xbf];
    expect(utf8DecodeStrict(new Uint8Array([...bom, ...bom, 0x68]))).toBe("﻿h");
  });

  it("bytes that are not UTF-8 are undefined, never replacement characters", () => {
    expect(utf8DecodeStrict(new Uint8Array([0xff, 0xfe]))).toBeUndefined();
    expect(utf8DecodeStrict(new Uint8Array([0xc3]))).toBeUndefined();
  });

  it("a runtime with no TextDecoder throws: never 'not UTF-8'", () => {
    g.TextDecoder = undefined;
    expect(() => utf8DecodeStrict(new Uint8Array([0x68, 0x69]))).toThrow();
  });
});
