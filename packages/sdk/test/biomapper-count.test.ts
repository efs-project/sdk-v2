// SPDX-License-Identifier: MIT
// createCountReader (PM 2026-12-08): a reader for the chain a poll is counted on, with its own endpoints. Its fee facts
// come from its own config or that chain's BIOMAPPER_CHAINS entry, never from the EFS deployment's chain profile.
import { describe, expect, it } from "vitest";
import { EfsFault } from "../src/core/errors.ts";
import {
  BIOMAPPER_CHAINS,
  KNOWN_COUNTERS,
  KNOWN_GATES,
  type KnownGate,
} from "../src/integrations/biomapper/chains.ts";
import { createCountReader } from "../src/integrations/biomapper/count.ts";

const misuse = (f: () => unknown) => {
  try {
    f();
  } catch (e) {
    return e instanceof EfsFault && e.code === "MISUSE";
  }
  return false;
};

describe("createCountReader", () => {
  it("refuses a chain id that is not a positive whole number, no endpoints, and a fee that is not wei", () => {
    for (const chainId of [0, -1, 1.5, Number.NaN, "5234" as unknown as number])
      expect(misuse(() => createCountReader({ chainId, rpcs: ["http://127.0.0.1:9/"] }))).toBe(
        true,
      );
    expect(misuse(() => createCountReader({ chainId: 5234, rpcs: [] }))).toBe(true);
    expect(
      misuse(() =>
        createCountReader({
          chainId: 5234,
          rpcs: ["http://127.0.0.1:9/"],
          fixedBaseFee: 1 as never,
        }),
      ),
    ).toBe(true);
    expect(
      misuse(() =>
        createCountReader({ chainId: 5234, rpcs: ["http://127.0.0.1:9/"], fixedBaseFee: -1n }),
      ),
    ).toBe(true);
  });

  it("Humanode's fixed fee comes from the chain's own entry, both networks: 715,000 gwei", () => {
    const fee = 715_000n * 10n ** 9n;
    expect(BIOMAPPER_CHAINS[5234]?.fixedBaseFee).toBe(fee);
    expect(BIOMAPPER_CHAINS[14853]?.fixedBaseFee).toBe(fee);
    expect(createCountReader({ chainId: 5234, rpcs: ["http://127.0.0.1:9/"] }).fixedBaseFee).toBe(
      fee,
    );
    // a chain this SDK does not list has no fixed fee unless the app says so
    expect(
      createCountReader({ chainId: 777, rpcs: ["http://127.0.0.1:9/"] }).fixedBaseFee,
    ).toBeUndefined();
    expect(
      createCountReader({ chainId: 777, rpcs: ["http://127.0.0.1:9/"], fixedBaseFee: 7n })
        .fixedBaseFee,
    ).toBe(7n);
  });

  it("mainnet has Multicall3 listed, as the PM read it", () => {
    expect(BIOMAPPER_CHAINS[5234]?.multicall3).toBe("0xca11bde05977b3631167028862be2a173976ca11");
  });

  it("a reader takes URLs only: a wallet could switch chains under it", () => {
    const provider = { request: async () => "0x1452" };
    expect(misuse(() => createCountReader({ chainId: 5234, rpcs: [{ provider }] }))).toBe(true);
  });

  it("the pinned lists are frozen all the way down: no entry can be relabelled after load", () => {
    const t5 = KNOWN_GATES.find((g) => g.chainId === 14853) as KnownGate;
    expect(Object.isFrozen(t5)).toBe(true);
    expect(() => {
      (t5 as { label: string }).label = "VERIFIED_HUMANS";
    }).toThrow(TypeError);
    expect(t5.label).toBe("TEST");
    expect(Object.isFrozen(KNOWN_GATES.find((g) => g.log)?.log)).toBe(true);
    expect(Object.isFrozen(KNOWN_COUNTERS[0])).toBe(true);
    expect(Object.isFrozen(BIOMAPPER_CHAINS[5234])).toBe(true);
  });

  it("a reader is frozen: its chain can't be changed after it was made", () => {
    const r = createCountReader({ chainId: 5234, rpcs: ["http://127.0.0.1:9/"] });
    expect(Object.isFrozen(r)).toBe(true);
  });
});
