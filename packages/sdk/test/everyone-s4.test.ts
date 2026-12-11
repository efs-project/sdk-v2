// SPDX-License-Identifier: MIT
// S4, a file at a path through everyone, before any chain answer: each read now serves the token (it goes to the
// network instead of answering EVERYONE_NOT_YET), and its budget and cursor are checked first. The cursor's query is
// keyed on lensKey (the token included), so [A] and [A, everyone] never share a cursor (PM standing requirement): a
// cursor made under the authors alone is MISUSE under [A, everyone], which an authors-only key would let through.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { FetchLike } from "../src/chain/rpc.ts";
import { createEfs, EVERYONE, splitLens } from "../src/client.ts";
import { EfsFault } from "../src/core/errors.ts";
import type { Hex, PrincipalId } from "../src/core/hex.ts";
import { openFile } from "../src/files/bytes.ts";
import { seal } from "../src/files/cursor-seal.ts";
import {
  type EveryoneCursor,
  everyoneQuery,
  newPickState,
  pickStateToWire,
} from "../src/files/everyone.ts";
import {
  listFolder,
  listingQuery,
  lookupEntry,
  openObject,
  openPath,
  resolvePath,
} from "../src/files/folders.ts";
import { readPath } from "../src/files/read.ts";
import { fileVersions } from "../src/files/versions.ts";

const deployment = JSON.parse(
  readFileSync(join(import.meta.dirname, "../fixtures/rpc/deployment.json"), "utf8"),
) as unknown;
let requests = 0;
const fetch: FetchLike = async () => {
  requests++;
  throw new Error("no network in this test");
};
const efs = createEfs({ rpcs: ["http://127.0.0.1:9/"], deployment, fetch, timeoutMs: 50 });
const pid = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as PrincipalId;
const W = `0x${"ab".repeat(32)}` as Hex;
const file = { kind: "file" as const, subject: W as never };
const folder = { kind: "folder" as const, directory: W as never };
const A = pid(7);
const B = pid(8);
const d = efs.deployment;
const split = (principals: string[]) => splitLens({ principals: principals as PrincipalId[] });

const BASIS = {
  chainId: d.chainId,
  blockNumber: "1",
  blockHash: `0x${"11".repeat(32)}` as Hex,
  executionSet: `0x${"22".repeat(32)}` as Hex,
  endpoint: "http://127.0.0.1:9/",
};
/** A pick's progress with one row read: what a forged cursor changes. */
const oneRow = () => {
  const st = newPickState();
  st.name = {
    live: 1,
    at: null,
    done: true,
    rows: [{ author: B, state: "BOUND", targetKind: 2, target: W, admission: 5n, revision: 1n }],
  };
  return pickStateToWire(st);
};
/** A cursor for `query`, sealed by `by` (this test's client by default); its block is never read. */
const cursorFor = (query: Hex, by = efs): EveryoneCursor =>
  seal(by, {
    kind: "efs.everyoneCursor" as const,
    v: 1 as const,
    query,
    basis: BASIS,
    walk: { segment: 0, folder, chain: [] },
    state: oneRow(),
  });

type Read = (o: Record<string, unknown>) => Promise<unknown>;
/** Each S4 read, and the query its cursor continues (parts as the read builds them). */
const reads: Record<string, [Read, string, readonly unknown[]]> = {
  lookupEntry: [(o) => lookupEntry(efs, { folder, name: "a" }, o as never), "entry", [W, "a"]],
  resolvePath: [
    (o) => resolvePath(efs, { from: folder, segments: ["a"] }, o as never),
    "path",
    [W, ["a"], false],
  ],
  "resolvePath (a folder link)": [
    (o) => resolvePath(efs, { from: folder, segments: ["a"] }, { ...o, folder: true } as never),
    "path",
    [W, ["a"], true],
  ],
  openFile: [(o) => openFile(efs, file, o as never), "file", [W]],
  openObject: [(o) => openObject(efs, W, o as never), "file", [W]],
  readPath: [
    (o) => readPath(efs, ["a"], { from: folder, ...o } as never),
    "path",
    [W, ["a"], false],
  ],
  fileVersions: [
    (o) =>
      fileVersions(efs, file, {
        ...(o["lens"] ? { lens: o["lens"] } : {}),
        ...(o["budget"] !== undefined || o["cursor"] !== undefined
          ? { everyone: { budget: o["budget"], cursor: o["cursor"] } }
          : {}),
      } as never),
    "file",
    [W],
  ],
};

async function outcome(call: () => unknown): Promise<unknown> {
  try {
    return await call();
  } catch (e) {
    return e;
  }
}
const isMisuse = (e: unknown, re?: RegExp) =>
  e instanceof EfsFault && e.code === "MISUSE" && (!re || re.test(e.message));

describe("S4 reads serve the token", () => {
  for (const [name, [call]] of Object.entries(reads))
    it(`${name}: reads the chain under [A, everyone] and [everyone], never EVERYONE_NOT_YET`, async () => {
      for (const lens of [[A, EVERYONE], [EVERYONE]]) {
        requests = 0;
        const r = (await call({ lens })) as { status: string; reason?: { code: string } };
        expect(r.status, `${name} ${lens.length}`).toBe("UNKNOWN");
        expect(r.reason?.code).not.toBe("EVERYONE_NOT_YET");
        expect(requests, `${name} sent no request`).toBeGreaterThan(0);
      }
    });

  it("openPath serves the token too (the link's own Lens)", async () => {
    requests = 0;
    const r = (await openPath(
      efs,
      { kind: "path", folder: W as never, names: ["a"] },
      { lens: [A, EVERYONE] },
    )) as { status: string; reason?: { code: string } };
    expect(r.reason?.code).not.toBe("EVERYONE_NOT_YET");
    expect(requests).toBeGreaterThan(0);
  });
});

describe("budget and cursor, checked before any request", () => {
  for (const [name, [call]] of Object.entries(reads)) {
    it(`${name}: a budget that is not a whole number of at least 1 is MISUSE`, async () => {
      for (const budget of [0, -1, 1.5, Number.NaN]) {
        requests = 0;
        const e = await outcome(() => call({ lens: [A, EVERYONE], budget }));
        expect(isMisuse(e, /budget/), `${name} ${budget}: ${String(e)}`).toBe(true);
        expect(requests).toBe(0);
      }
    });
    it(`${name}: a cursor that is not an everyone cursor is MISUSE`, async () => {
      const e = await outcome(() =>
        call({ lens: [A, EVERYONE], cursor: { kind: "efs.lookupCursor" } }),
      );
      expect(isMisuse(e), String(e)).toBe(true);
    });
  }
  it("a cursor under a Lens without the token is MISUSE", async () => {
    for (const [name, [call, what, parts]] of Object.entries(reads)) {
      const c = cursorFor(everyoneQuery(d, what, parts, split([A, EVERYONE])));
      const e = await outcome(() => call({ lens: [A], cursor: c }));
      expect(isMisuse(e), `${name}: ${String(e)}`).toBe(true);
    }
  });
});

describe("[A] and [A, everyone] never share a read key or a cursor", () => {
  it("the cursor query differs with the token, and with each author", () => {
    for (const what of ["entry", "path", "file"]) {
      const q = (p: string[]) => everyoneQuery(d, what, [W], split(p));
      expect(q([A])).not.toBe(q([A, EVERYONE]));
      expect(q([A, EVERYONE])).not.toBe(q([B, EVERYONE]));
      expect(q([A, EVERYONE])).not.toBe(q([EVERYONE]));
      expect(q([A, B, EVERYONE])).not.toBe(q([B, A, EVERYONE]));
      expect(q([A, EVERYONE])).toBe(q([A, EVERYONE]));
    }
  });

  for (const [name, [call, what, parts]] of Object.entries(reads))
    it(`${name}: a cursor keyed on the authors alone is MISUSE under [A, everyone]; its own is taken`, async () => {
      // An authors-only key would make these the same cursor and let the first through.
      const authorsOnly = cursorFor(everyoneQuery(d, what, parts, split([A])));
      const e = await outcome(() => call({ lens: [A, EVERYONE], cursor: authorsOnly }));
      expect(isMisuse(e, /another read/), `${name}: ${String(e)}`).toBe(true);
      const own = cursorFor(everyoneQuery(d, what, parts, split([A, EVERYONE])));
      const r = (await outcome(() => call({ lens: [A, EVERYONE], cursor: own }))) as {
        status?: string;
      };
      expect(r instanceof EfsFault, `${name}: ${String(r)}`).toBe(false);
      expect(r.status).toBe("UNKNOWN"); // read on (the network is down), not refused
      expect((r as { reason?: { code: string } }).reason?.code).not.toBe("CURSOR_REFUSED");
    });
});

describe("S3a: listFolder serves the token", () => {
  it("reads the chain under [A, everyone] and [everyone], never EVERYONE_NOT_YET", async () => {
    for (const lens of [[A, EVERYONE], [EVERYONE]]) {
      requests = 0;
      const r = (await listFolder(efs, folder, { lens })) as {
        status: string;
        reason?: { code: string };
      };
      expect(r.status).toBe("UNKNOWN");
      expect(r.reason?.code).not.toBe("EVERYONE_NOT_YET");
      expect(requests).toBeGreaterThan(0);
    }
  });

  it("a budget is the everyone tier's: a whole number of at least 1; ignored without the token (ruling c)", async () => {
    for (const budget of [0, 1.5]) {
      const e = await outcome(() => listFolder(efs, folder, { lens: [A, EVERYONE], budget }));
      expect(isMisuse(e, /budget/), String(e)).toBe(true);
    }
    for (const budget of [5, 0]) {
      const r = await outcome(() => listFolder(efs, folder, { lens: [A], budget }));
      expect(r instanceof EfsFault, String(r)).toBe(false);
    }
  });

  it("[A] and [A, everyone] never share a listing cursor", async () => {
    // A cursor from a listing under [A] alone, taken to [A, everyone]: another listing.
    const page = { v: 1 as const, continuation: "0x" as Hex, at: BASIS, vouched: true };
    const authorsOnly = seal(efs, { ...page, query: listingQuery(efs, folder, [A], []) });
    const withToken = seal(efs, { ...page, query: listingQuery(efs, folder, [A, EVERYONE], []) });
    expect(authorsOnly.query).not.toBe(withToken.query);
    const e = await outcome(() =>
      listFolder(efs, folder, { lens: [A, EVERYONE], cursor: authorsOnly }),
    );
    expect(isMisuse(e, /another listing/), String(e)).toBe(true);
    const ok = await outcome(() =>
      listFolder(efs, folder, { lens: [A, EVERYONE], cursor: withToken }),
    );
    expect(ok instanceof EfsFault, String(ok)).toBe(false);
    expect((ok as { reason?: { code: string } }).reason?.code).not.toBe("CURSOR_REFUSED");
  });
});

describe("a budget is ignored under a Lens without the token (ruling c)", () => {
  for (const [name, [call]] of Object.entries(reads))
    it(`${name}: [A] with any budget reads as [A]`, async () => {
      for (const budget of [0, 1.5, 5]) {
        const r = await outcome(() => call({ lens: [A], budget }));
        expect(r instanceof EfsFault, `${name} ${budget}: ${String(r)}`).toBe(false);
      }
    });
});

/** A read's answer: refused for its cursor, before any request. */
async function refusedBefore(call: () => unknown): Promise<void> {
  requests = 0;
  const r = (await outcome(call)) as {
    status?: string;
    reason?: { code: string; detail?: string };
  };
  expect(r instanceof EfsFault, String(r)).toBe(false);
  expect(r.status).toBe("UNKNOWN");
  expect(r.reason?.code).toBe("CURSOR_REFUSED");
  expect(r.reason?.detail).toMatch(/read again from the start/);
  expect(requests).toBe(0);
}

describe("a cursor is sealed: changed in any byte, or another client's, is refused (must-fix 4)", () => {
  const other = createEfs({ rpcs: ["http://127.0.0.1:9/"], deployment, fetch, timeoutMs: 50 });
  for (const [name, [call, what, parts]] of Object.entries(reads)) {
    const own = () => cursorFor(everyoneQuery(d, what, parts, split([A, EVERYONE])));
    it(`${name}: a forged row (one admission changed) is refused`, async () => {
      const c = own();
      const forged = JSON.parse(JSON.stringify(c)) as EveryoneCursor;
      const rows = (forged.state.name as { rows: { admission: string }[] }).rows;
      (rows[0] as { admission: string }).admission = "999";
      await refusedBefore(() => call({ lens: [A, EVERYONE], cursor: forged }));
    });
    it(`${name}: a cursor another client sealed is refused`, async () => {
      const c = cursorFor(everyoneQuery(d, what, parts, split([A, EVERYONE])), other);
      await refusedBefore(() => call({ lens: [A, EVERYONE], cursor: c }));
    });
    it(`${name}: a cursor with its block changed is refused`, async () => {
      const c = { ...own(), basis: { ...BASIS, executionSet: `0x${"33".repeat(32)}` as Hex } };
      await refusedBefore(() => call({ lens: [A, EVERYONE], cursor: c }));
    });
  }

  it("resolvePath: a swapped walk.folder is refused", async () => {
    const c = cursorFor(everyoneQuery(d, "path", [W, ["a"], false], split([A, EVERYONE])));
    const swapped = {
      ...c,
      walk: {
        segment: 0,
        folder: { kind: "folder", directory: `0x${"cd".repeat(32)}` },
        chain: [],
      },
    };
    await refusedBefore(() =>
      resolvePath(
        efs,
        { from: folder, segments: ["a"] },
        { lens: [A, EVERYONE], cursor: swapped as never },
      ),
    );
  });

  it("listFolder: a dropped `seen`, a changed continuation and another client's cursor are refused", async () => {
    const query = listingQuery(efs, folder, [A, EVERYONE], []);
    const c = seal(efs, {
      v: 1 as const,
      query,
      continuation: "0x" as Hex,
      at: BASIS,
      vouched: true,
      everyone: { next: "0x" as Hex, done: false, queue: [], seen: [W] },
    });
    const dropped = { ...c, everyone: { ...c.everyone, seen: [] } };
    const moved = { ...c, continuation: "0x01" as Hex };
    const theirs = seal(other, { ...c });
    for (const cursor of [dropped, moved, theirs])
      await refusedBefore(() => listFolder(efs, folder, { lens: [A, EVERYONE], cursor }));
    // The cursor as sealed reads on (the network is down: UNKNOWN for that, not refused).
    const r = (await listFolder(efs, folder, { lens: [A, EVERYONE], cursor: c })) as {
      reason?: { code: string };
    };
    expect(r.reason?.code).not.toBe("CURSOR_REFUSED");
  });
});
