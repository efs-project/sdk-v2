// SPDX-License-Identifier: MIT
// S3b, sub-folders through everyone, before any chain answer: subFolders with `marked` or `unmarked` under a Lens
// ending with the token now reads the chain (no EVERYONE_NOT_YET), its budget is checked first, and its cursor is
// sealed (CURSOR_REFUSED before any request when changed or another client's) and keyed on lensKey, so [A] and
// [A, everyone] never share one. The hidden group alone still skips the token (PM ruling 1).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { FetchLike } from "../src/chain/rpc.ts";
import { createEfs, EVERYONE } from "../src/client.ts";
import { EfsFault } from "../src/core/errors.ts";
import type { Hex, PrincipalId } from "../src/core/hex.ts";
import { seal } from "../src/files/cursor-seal.ts";
import {
  type SubfolderGroup,
  type SubfoldersCursor,
  subFolders,
  subfoldersQuery,
} from "../src/tags/subfolders.ts";
import { pathId, topicTypesOf } from "../src/tags/topics.ts";

const deployment = JSON.parse(
  readFileSync(join(import.meta.dirname, "../fixtures/rpc/deployment.json"), "utf8"),
) as unknown;
let requests = 0;
const fetch: FetchLike = async () => {
  requests++;
  throw new Error("no network in this test");
};
const efs = createEfs({ rpcs: ["http://127.0.0.1:9/"], deployment, fetch, timeoutMs: 50 });
const other = createEfs({ rpcs: ["http://127.0.0.1:9/"], deployment, fetch, timeoutMs: 50 });
const pid = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as PrincipalId;
const A = pid(7);
const PARENT = pathId(topicTypesOf(efs.deployment), ["a"]);
const BASIS = {
  chainId: efs.deployment.chainId,
  blockNumber: "1",
  blockHash: `0x${"11".repeat(32)}` as Hex,
  executionSet: `0x${"22".repeat(32)}` as Hex,
  endpoint: "http://127.0.0.1:9/",
};
const GROUPS: SubfolderGroup[] = ["marked", "hidden", "unmarked"];

async function outcome(call: () => unknown): Promise<unknown> {
  try {
    return await call();
  } catch (e) {
    return e;
  }
}
const isMisuse = (e: unknown, re?: RegExp) =>
  e instanceof EfsFault && e.code === "MISUSE" && (!re || re.test(e.message));
/** A cursor of the everyone tier for `lens`, sealed by `by`; its block is never read. */
const cursorFor = (lens: string[], by = efs): SubfoldersCursor =>
  seal(by, {
    v: 1 as const,
    query: subfoldersQuery(efs, PARENT, lens, GROUPS),
    part: 1 as const,
    shown: { count: "0", digest: `0x${"00".repeat(32)}` as Hex },
    origin: "0",
    coverage: { state: "COMPLETE" as const },
    at: BASIS,
    everyone: { next: "0x" as Hex, done: false, queue: [], seen: [] },
  });

describe("S3b: subFolders serves the token", () => {
  for (const groups of [GROUPS, ["marked"], ["unmarked"], ["marked", "hidden"]] as const)
    it(`reads the chain under [A, everyone] and [everyone] (${groups.join(", ")}), never EVERYONE_NOT_YET`, async () => {
      for (const lens of [[A, EVERYONE], [EVERYONE]]) {
        requests = 0;
        const r = (await subFolders(efs, ["a"], { lens, groups })) as {
          status: string;
          reason?: { code: string };
        };
        expect(r.status).toBe("UNKNOWN"); // the network is down
        expect(r.reason?.code).not.toBe("EVERYONE_NOT_YET");
        expect(requests, `${lens.length}`).toBeGreaterThan(0);
      }
    });

  it("the hidden group alone still skips the token: [everyone] hides nothing, no request", async () => {
    requests = 0;
    const r = await subFolders(efs, ["a"], { lens: [EVERYONE], groups: ["hidden"] });
    expect(r).toMatchObject({ status: "PRESENT", rows: [], reason: { code: "NO_LISTED_AUTHORS" } });
    expect(requests).toBe(0);
  });

  it("at the root, unmarked alone is NOT_LISTED with the token too, with no request", async () => {
    requests = 0;
    const r = await subFolders(
      efs,
      { kind: "root" },
      { lens: [A, EVERYONE], groups: ["unmarked"] },
    );
    expect(r).toMatchObject({ status: "NOT_LISTED", why: "NO_CHILD_LIST_AT_ROOT" });
    expect(requests).toBe(0);
  });
});

describe("S3b: budget and cursor, checked before any request", () => {
  it("a budget is a whole number of at least 1 under the token; ignored without it", async () => {
    for (const budget of [0, -1, 1.5, Number.NaN]) {
      requests = 0;
      const e = await outcome(() => subFolders(efs, ["a"], { lens: [A, EVERYONE], budget }));
      expect(isMisuse(e, /budget/), `${budget}: ${String(e)}`).toBe(true);
      expect(requests).toBe(0);
    }
    for (const lens of [[A], [A, EVERYONE]]) {
      const groups: SubfolderGroup[] = lens.length === 1 ? GROUPS : ["hidden"];
      const r = await outcome(() => subFolders(efs, ["a"], { lens, groups, budget: 0 }));
      expect(r instanceof EfsFault, String(r)).toBe(false);
    }
  });

  it("[A] and [A, everyone] never share a cursor", async () => {
    expect(subfoldersQuery(efs, PARENT, [A], GROUPS)).not.toBe(
      subfoldersQuery(efs, PARENT, [A, EVERYONE], GROUPS),
    );
    const authorsOnly = cursorFor([A]);
    const e = await outcome(() =>
      subFolders(efs, ["a"], { lens: [A, EVERYONE], cursor: authorsOnly }),
    );
    expect(isMisuse(e, /another listing/), String(e)).toBe(true);
  });

  const refused = async (cursor: SubfoldersCursor) => {
    requests = 0;
    const r = (await subFolders(efs, ["a"], { lens: [A, EVERYONE], cursor })) as {
      status: string;
      reason?: { code: string; detail?: string };
    };
    expect(r.status).toBe("UNKNOWN");
    expect(r.reason?.code).toBe("CURSOR_REFUSED");
    expect(r.reason?.detail).toMatch(/read again from the start/);
    expect(requests).toBe(0);
  };

  it("a changed cursor, an unsealed one and another client's are refused; its own reads on", async () => {
    const own = cursorFor([A, EVERYONE]);
    const everyone = own.everyone as NonNullable<SubfoldersCursor["everyone"]>;
    await refused({ ...own, everyone: { ...everyone, seen: [PARENT] } }); // a position taken, forged
    await refused({ ...own, shown: { ...own.shown, count: "1" } }); // the tally changed
    await refused({ ...own, at: { ...BASIS, blockNumber: "2" } }); // the block changed
    const { seal: _s, ...bare } = own;
    await refused(bare as SubfoldersCursor); // never sealed
    await refused(cursorFor([A, EVERYONE], other)); // another client's
    // The cursor as sealed reads on (the network is down: UNKNOWN for that, not refused).
    requests = 0;
    const r = (await subFolders(efs, ["a"], { lens: [A, EVERYONE], cursor: own })) as {
      reason?: { code: string };
    };
    expect(r.reason?.code).not.toBe("CURSOR_REFUSED");
    expect(requests).toBeGreaterThan(0);
  });
});
