// SPDX-License-Identifier: MIT
// A file's comment thread on a real chain (fileThread): a comment on a file in its author's HOME (no shared path) is
// posted and read back; the file is then renamed, moved into a created folder, hardlinked into a second one, given a
// new revision and then another author's version, and after each step the file opened through its path (the SDK's own
// open result, never the create call's) names the same subject, so the same thread, where the comment still reads back.
// A second author's first comment registers no word. Gas: the first, a later author's first and the same author's
// second comment, against the same three at a shared place [talk, <a run word>] (planned on this deployment's schedule
// and on shanghai's, and the receipt's gasUsed). The integration files share one chain: every name carries the run's
// suffix. Accounts: anvil's public development mnemonic, indexes 776 and 777 (770–779 is this block; solidity-filebox
// uses 770 and 771).
import { readFileSync } from "node:fs";
import { decodeFunctionResult, encodeFunctionData } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { createWriter, memoryJournal } from "../../src/actions/index.ts";
import { createEfs, type Efs } from "../../src/client.ts";
import {
  type Address,
  type Hex,
  lower,
  type PrincipalId,
  type SubjectId,
  ZERO_WORD,
} from "../../src/core/hex.ts";
import { type FileRef, openFile } from "../../src/files/bytes.ts";
import { planEditFile } from "../../src/files/edit.ts";
import {
  planCreateFile,
  planCreateFolder,
  planLinkEntries,
  planMoveEntries,
} from "../../src/files/entries.ts";
import { type FolderRef, openPath, type ParentRef } from "../../src/files/folders.ts";
import { ledgerReadsAbi, topicLookupReaderAbi } from "../../src/generated/abis.ts";
import { PURPOSES } from "../../src/generated/constants.ts";
import type { HomeLink, PathLink } from "../../src/names/links.ts";
import { bindingKey, positionKey } from "../../src/protocol/keys.ts";
import {
  fileOfThread,
  fileThread,
  pathId,
  planTextTag,
  type TextsPage,
  textRecordId,
  textsAt,
  topicTypesOf,
} from "../../src/tags/index.ts";
import { lyingEfs } from "./lying.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8"));
const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
// The same chain planned on the shanghai schedule (its pair's own figures): plans only, never sent. A fresh slot costs
// the same on prague and shanghai, so the fee-schedule probe the fixture answers fits both.
const shanghai = createEfs({
  rpcs: [fixture.rpcUrl],
  deployment: {
    ...deployment,
    chain: {
      ...deployment.chain,
      target: "shanghai",
      pair: "shanghai/shanghai",
      feeSchedule: "shanghai",
      hardfork: "shanghai",
    },
  },
});
const MNEMONIC = "test test test test test test test test test test test junk";
const cat = mnemonicToAccount(MNEMONIC, { addressIndex: 776 });
const dan = mnemonicToAccount(MNEMONIC, { addressIndex: 777 });
const T = topicTypesOf(efs.deployment);
const journal = memoryJournal();
const writerFor = (account: typeof cat) =>
  createWriter(efs, { authorizer: { kind: "local", profile: "direct", account }, journal });
const bytes = (s: string) => new TextEncoder().encode(s);

const RUN = Math.random().toString(36).slice(2, 10);
const NAME = `poll-${RUN}.json`;
const RENAMED = `vote-${RUN}.json`;
const LINKED = `ballot-${RUN}.json`;
const SHARED = ["talk", `square${RUN}`];
const FIRST = `First comment (${RUN}): the second option reads clearer.`;

const rpc = async (method: string, params: unknown[]) => {
  const r = await fetch(fixture.rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return ((await r.json()) as { result: unknown }).result;
};
/** The admission of `who`'s current HEAD of `file` (its latest save), read from the ledger. */
const headAdmission = async (who: PrincipalId, file: SubjectId): Promise<bigint> => {
  const d = efs.deployment;
  const out = (await rpc("eth_call", [
    {
      to: d.readers.ledgerReads,
      data: encodeFunctionData({
        abi: ledgerReadsAbi,
        functionName: "head",
        args: [d.ledger, bindingKey(who, positionKey(PURPOSES.head, file, ZERO_WORD))],
      }),
    },
    "latest",
  ])) as Hex;
  const [, h] = decodeFunctionResult({
    abi: ledgerReadsAbi,
    functionName: "head",
    data: out,
  }) as unknown as [number, { admission: bigint }];
  return h.admission;
};
/** Gas the account's transactions used in the blocks after `from`. */
const gasSince = async (from: number, who: string) => {
  const to = Number(await rpc("eth_blockNumber", []));
  let gas = 0n;
  for (let n = from + 1; n <= to; n++) {
    const b = (await rpc("eth_getBlockByNumber", [`0x${n.toString(16)}`, true])) as {
      transactions: { from: string; hash: string }[];
    };
    for (const tx of b.transactions)
      if (tx.from.toLowerCase() === who.toLowerCase())
        gas += BigInt(
          ((await rpc("eth_getTransactionReceipt", [tx.hash])) as { gasUsed: string }).gasUsed,
        );
  }
  return Number(gas);
};

let wc: Awaited<ReturnType<typeof writerFor>>;
let wd: Awaited<ReturnType<typeof writerFor>>;
let C: PrincipalId;
let D: PrincipalId;
const homeC = (): ParentRef => ({ kind: "home", address: cat.address.toLowerCase() as Address });
let X: FolderRef & { name: string };
let Y: FolderRef & { name: string };
let created: FileRef;
const gasRows: Record<string, unknown> = {};

type Sendable = { status: string; parts?: Parameters<typeof wc.runSequence>[0] };
/** Plan, expect PLANNED, send, expect COMPLETE. */
const run = async <P extends Sendable>(writer: typeof wc, planned: Promise<P>) => {
  const p = await planned;
  if (p.status !== "PLANNED")
    throw new Error(
      `not planned: ${JSON.stringify(p, (_k, v) => (typeof v === "bigint" ? `${v}` : v))}`,
    );
  expect((await writer.runSequence(p.parts as never)).state).toBe("COMPLETE");
  return p as Extract<P, { status: "PLANNED" }>;
};
type TextPlan = Extract<Awaited<ReturnType<typeof planTextTag>>, { status: "PLANNED" }>;
/** A comment: planned on this chain's schedule and on shanghai's (same state), sent, and its receipt's gasUsed. */
const comment = async (
  row: string,
  writer: typeof wc,
  account: typeof cat,
  topic: readonly string[],
  text: string,
) => {
  const sh = await planTextTag(shanghai, writer, { topic, text });
  const start = Number(await rpc("eth_blockNumber", []));
  const plan = (await run(writer, planTextTag(efs, writer, { topic, text }))) as TextPlan;
  const gasUsed = await gasSince(start, account.address);
  gasRows[row] = {
    planned: plan.review.gas.perPart,
    schedule: plan.review.gas.schedule,
    shanghai: sh.status === "PLANNED" ? sh.review.gas.perPart : sh.status,
    gasUsed,
    records: plan.review.records,
    newTopics: plan.review.newTopics.map((x) => x.words),
  };
  return plan;
};
const present = (p: TextsPage) => {
  if (p.status !== "PRESENT") throw new Error(`${p.status}: ${p.reason.detail}`);
  return p;
};
/** The file a path opens to, from the SDK's own open result (the Lens: the folder's creator or the home's owner). */
const subjectAt = async (
  link: HomeLink | PathLink,
  lens?: { principals: PrincipalId[] },
): Promise<SubjectId> => {
  const o = await openPath(efs, link, lens ? { lens } : {});
  if (o.status !== "PRESENT" || o.target.kind !== "file")
    throw new Error(`not a file at ${JSON.stringify(link)}: ${o.status}`);
  return o.target.subject;
};
const atHome = (name: string): HomeLink => ({
  kind: "home",
  address: cat.address.toLowerCase() as Address,
  names: [name],
});
const inFolder = (f: FolderRef, name: string): PathLink => ({
  kind: "path",
  folder: f.directory,
  names: [name],
});
/** The thread of the file opened at `link` still shows FIRST, by cat. */
const commentShows = async (e: Efs, link: HomeLink | PathLink) => {
  const page = present(
    await textsAt(e, fileThread(await subjectAt(link)), { lens: { principals: [C] } }),
  );
  expect(page.rows).toContainEqual(
    expect.objectContaining({ id: textRecordId(T, FIRST), author: C, text: FIRST }),
  );
};

beforeAll(async () => {
  for (const a of [cat, dan]) await rpc("anvil_setBalance", [a.address, "0x56bc75e2d63100000"]); // 100 ETH
  wc = await writerFor(cat);
  wd = await writerFor(dan);
  C = wc.principal;
  D = wd.principal;
  const lens = { principals: [C] };
  const folder = async (name: string) => {
    const p = await run(wc, planCreateFolder(efs, wc, { folder: homeC(), name, lens }));
    return { kind: "folder" as const, directory: p.review.created.directory, name };
  };
  X = await folder(`polls-${RUN}`);
  Y = await folder(`ballots-${RUN}`);
  const f = await run(
    wc,
    planCreateFile(efs, wc, { folder: homeC(), name: NAME, content: bytes('{"q":1}'), lens }),
  );
  created = f.review.file;
  // The root word "talk" may be new on this chain: register it with a comment of its own first, so the measured rows
  // below are the ones the report names (a first comment on a new thread when "talk" exists).
  const warm = await planTextTag(efs, wc, { topic: ["talk", `warm${RUN}`], text: `warm ${RUN}` });
  if (warm.status === "PLANNED" && warm.review.newTopics.some((t) => t.words.length === 1))
    await comment(
      "first comment on the chain (talk new)",
      wc,
      cat,
      ["talk", `warm${RUN}`],
      `warm ${RUN}`,
    );
}, 180_000);

describe("a file's comment thread (fixture)", () => {
  it("a file in its author's home: a comment on its thread is posted and reads back", async () => {
    // The subject from the SDK's open of the home path, never the create call's (they agree).
    const subject = await subjectAt(atHome(NAME));
    expect(subject).toBe(created.subject);
    const plan = await comment(
      "file (a): first comment, new thread",
      wc,
      cat,
      fileThread(subject),
      FIRST,
    );
    // "talk" exists: the save registers the id word and the two-word path, publishes the text and tags it.
    expect(plan.review.newTopics.map((t) => t.words)).toEqual([[...fileThread(subject)]]);
    expect(plan.review).toMatchObject({ publishes: true, records: 3, parts: 1 });
    const page = present(await textsAt(efs, fileThread(subject), { lens: { principals: [C] } }));
    expect(page).toMatchObject({ coverage: "COMPLETE", other: 0 });
    expect(page.rows).toEqual([
      {
        id: textRecordId(T, FIRST),
        author: C,
        entry: expect.any(BigInt),
        text: FIRST,
        admission: expect.any(BigInt),
        firstAdmission: expect.any(BigInt),
      },
    ]);
  });

  it("rename, move, hardlink and a new revision keep the subject, so the thread and its comment", async () => {
    const thread = pathId(T, fileThread(created.subject));
    const same = async (link: HomeLink | PathLink) => {
      expect(pathId(T, fileThread(await subjectAt(link)))).toBe(thread);
      await commentShows(efs, link);
    };
    // Rename in place: a new name bound to the subject, the old one released.
    await run(
      wc,
      planMoveEntries(efs, wc, {
        moves: [{ from: { folder: homeC(), name: NAME }, to: { name: RENAMED } }],
      }),
    );
    expect((await openPath(efs, atHome(NAME))).status).toBe("ABSENT_PROVEN");
    await same(atHome(RENAMED));
    // Move into a created folder: the home entry released, the folder's bound, to the same subject.
    await run(
      wc,
      planMoveEntries(efs, wc, {
        moves: [{ from: { folder: homeC(), name: RENAMED }, to: { folder: X } }],
      }),
    );
    expect((await openPath(efs, atHome(RENAMED))).status).toBe("ABSENT_PROVEN");
    await same(inFolder(X, RENAMED));
    // A hardlink into a second created folder: one more name for the same subject; the first still opens it.
    await run(
      wc,
      planLinkEntries(efs, wc, {
        entries: [
          {
            folder: Y,
            name: LINKED,
            target: { kind: "file", subject: await subjectAt(inFolder(X, RENAMED)) },
          },
        ],
        lens: { principals: [C] },
      }),
    );
    await same(inFolder(Y, LINKED));
    await same({
      kind: "home",
      address: cat.address.toLowerCase() as Address,
      names: [Y.name, LINKED],
    });
    // A new revision: HEAD moves to a new record bound to the same subject.
    const lens = { principals: [C] };
    const file: FileRef = { kind: "file", subject: await subjectAt(inFolder(Y, LINKED)) };
    const before = await openFile(efs, file, { lens });
    if (before.status !== "PRESENT") throw new Error(before.status);
    const edit = await run(
      wc,
      planEditFile(efs, wc, {
        file,
        base: { kind: "revision", recordId: before.file.revision },
        content: bytes('{"q":2}'),
        lens,
      }),
    );
    const after = await openFile(efs, file, { lens });
    if (after.status !== "PRESENT") throw new Error(after.status);
    expect(after.file.revision).toBe(edit.review.revision);
    expect(after.file.revision).not.toBe(before.file.revision);
    await same(inFolder(X, RENAMED));
    await same(inFolder(Y, LINKED));
  });

  it("another author's version of the file (their own HEAD on the same subject) keeps the thread", async () => {
    const thread = pathId(T, fileThread(created.subject));
    // dan saves his own version of cat's file: planEditFile from cat's revision, under a Lens with dan first.
    const lens = { principals: [D, C] };
    const file: FileRef = { kind: "file", subject: await subjectAt(inFolder(Y, LINKED), lens) };
    const before = await openFile(efs, file, { lens });
    if (before.status !== "PRESENT") throw new Error(before.status);
    expect(before.file.author).toBe(C);
    const edit = await run(
      wd,
      planEditFile(efs, wd, {
        file,
        base: { kind: "revision", recordId: before.file.revision },
        content: bytes('{"q":3}'),
        lens,
      }),
    );
    expect(edit.review).toMatchObject({ author: D, guard: "lens", visibleInLens: true });
    const after = await openFile(efs, file, { lens });
    if (after.status !== "PRESENT") throw new Error(after.status);
    expect([after.file.author, after.file.revision]).toEqual([D, edit.review.revision]);
    // Reopened through each path under that Lens: the same subject, so the same thread, where cat's comment shows.
    for (const link of [inFolder(X, RENAMED), inFolder(Y, LINKED)]) {
      const subject = await subjectAt(link, lens);
      expect(pathId(T, fileThread(subject))).toBe(thread);
      expect(fileOfThread(fileThread(subject))).toBe(created.subject);
      const page = present(await textsAt(efs, fileThread(subject), { lens }));
      expect(page.rows).toContainEqual(
        expect.objectContaining({ id: textRecordId(T, FIRST), author: C, text: FIRST }),
      );
    }
  });

  it("a second author's first comment registers no word; gas against a shared place", async () => {
    const thread = fileThread(created.subject);
    const b = await comment(
      "file (b): later author's first comment",
      wd,
      dan,
      thread,
      `Dan (${RUN}): agreed.`,
    );
    expect(b.review).toMatchObject({ newTopics: [], records: 1, parts: 1 });
    expect(b.parts[0]?.units?.map((u) => u.effect.code)).toEqual(["tags.tag"]);
    await comment("file (c): same author's second comment", wc, cat, thread, `Cat again (${RUN}).`);
    const page = present(await textsAt(efs, thread, { lens: { principals: [C] } }));
    expect(new Set(page.rows.map((r) => r.author))).toEqual(new Set([C, D]));
    expect(page.rows).toHaveLength(3);

    // Today's equivalent at a shared place [talk, <a run word>], in the same order.
    const sa = await comment(
      "shared (a): first post, new thread",
      wc,
      cat,
      SHARED,
      `Shared one (${RUN}).`,
    );
    expect(sa.review.newTopics.map((t) => t.words)).toEqual([SHARED]);
    await comment("shared (b): later author's first post", wd, dan, SHARED, `Shared two (${RUN}).`);
    await comment(
      "shared (c): same author's second post",
      wc,
      cat,
      SHARED,
      `Shared three (${RUN}).`,
    );
    console.info("file-thread gas", JSON.stringify(gasRows, null, 1));

    // A lie withBlock catches: the endpoint gives cat's yes to FIRST another of cat's own admissions, the file's
    // latest save (a HEAD bind). The default read can't tell (the admission is the reader's answer); withBlock reads
    // that admission and finds a bind of another target, so the page fails over (one endpoint: UNKNOWN).
    const save = await headAdmission(C, created.subject);
    const firstAt = positionKey(PURPOSES.tag, pathId(T, thread), textRecordId(T, FIRST));
    const liar = lyingEfs(
      fixture.rpcUrl,
      deployment,
      topicLookupReaderAbi,
      "byName",
      (o) => {
        const [info, rows] = o as [unknown, { principalId: Hex; admission: bigint }[]];
        return [
          info,
          rows.map((r) => (lower(r.principalId) === C ? { ...r, admission: save } : r)),
        ];
      },
      (calldata) => calldata.includes(firstAt.slice(2)),
    );
    const lens = { principals: [C] };
    const shown = present(await textsAt(liar, thread, { lens }));
    expect(shown.rows.find((r) => r.author === C && r.text === FIRST)?.admission).toBe(save);
    expect(await textsAt(liar, thread, { lens, withBlock: true })).toMatchObject({
      status: "UNKNOWN",
    });
    const honest = present(await textsAt(efs, thread, { lens, withBlock: true }));
    expect(honest.rows.every((r) => typeof r.block === "bigint")).toBe(true);
    // Loose: the plan prices every calldata byte at 16, so it sits above the receipt, never far below it.
    for (const r of Object.values(gasRows) as { planned: number[]; gasUsed: number }[]) {
      const ratio = (r.planned[0] as number) / r.gasUsed;
      expect(ratio).toBeGreaterThan(0.95);
      expect(ratio).toBeLessThan(1.25);
    }
  }, 120_000);
});
