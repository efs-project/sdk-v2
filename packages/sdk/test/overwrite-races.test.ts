// SPDX-License-Identifier: MIT
// Issue 81, overlap 3 (efs-project/sdk-v2#81): `abandon` beside a running `advance` is undone. A split save's record
// is read once and carried in memory through `advance`; `save()` (src/actions/sequence.ts) writes that copy back whole,
// with no lock held. So an `abandon` that lands while a `resume` is between its read and its next write is
// overwritten: the save is NOT_STARTED again, and pendingSequences offers it to continue.
//
// EXPECTED FAILURES on main fc9cb72: each test is `it.fails` until the fix lands (then flip it to `it`). The
// interleaving is exact: a journal wrapper (journal-gate.ts) holds resume's first write until the abandon has run.
// Offline: the save's part is never planned (the endpoint is unreachable), and the overwrite comes before that.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { privateKeyToAccount } from "viem/accounts";
import { afterAll, describe, expect, it } from "vitest";
import { createWriter, type Journal, lockKey, memoryJournal } from "../src/actions/index.ts";
import type { SequencePart, SequenceRecord } from "../src/actions/journal.ts";
import { partsHashOf } from "../src/actions/sequence.ts";
import { createEfs } from "../src/client.ts";
import type { Hex } from "../src/core/hex.ts";
import { fileJournal } from "../src/node/journal.ts";
import { gated } from "./journal-gate.ts";

const deployment = JSON.parse(
  readFileSync(join(import.meta.dirname, "../fixtures/rpc/deployment.json"), "utf8"),
) as unknown;
// Nothing listens there: a plan fails at once, after the overwrite under test.
const efs = createEfs({ rpcs: ["http://127.0.0.1:9/"], deployment });
// anvil #9: a public development key; nothing here reaches a chain.
const account = privateKeyToAccount(
  "0x2a871d0798f97d79848a013d4936a73bf4cc922c825d33c1cf7073dff6d409c6",
);
const me = account.address.toLowerCase() as Hex;

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
const journals: [string, () => Journal][] = [
  ["memoryJournal", () => memoryJournal()],
  [
    "the node journal",
    () => {
      const d = mkdtempSync(join(tmpdir(), "efs-issue81-"));
      dirs.push(d);
      return fileJournal(d);
    },
  ],
];

/** A save of one part, nothing planned yet (as runSequence leaves one whose first send was refused). */
function notStarted(tag: string): SequenceRecord {
  const d = efs.deployment;
  const parts: SequencePart[] = [
    { actions: [], bodies: [], effects: [{ code: "test.overwrite-races", args: { tag } }] },
  ];
  return {
    schema: "efs-sdk-sequence/1",
    sequenceId: `0x${Buffer.from(tag.padEnd(32, "-")).toString("hex").slice(0, 64)}` as Hex,
    lock: lockKey({ ...d, account: me }),
    chainId: d.chainId,
    realmId: d.realmId,
    ledger: d.ledger,
    account: me,
    parts,
    partsHash: partsHashOf(parts),
    state: "NOT_STARTED",
    history: [{ state: "NOT_STARTED", at: 1 }],
  };
}

describe("issue 81: abandon beside a running advance", () => {
  // EXPECTED FAILURE (issue 81, overlap 3): resume's save() writes its in-memory copy (NOT_STARTED) over the
  // ABANDONED record, so the save is offered again. Fails today on the last two assertions: the state is
  // NOT_STARTED, and pendingSequences lists the save.
  for (const [name, make] of journals)
    it.fails(`the save stays ABANDONED and is not offered again (${name})`, async () => {
      const inner = make();
      const g = gated(inner);
      const writer = await createWriter(efs, {
        authorizer: { kind: "local", profile: "direct", account },
        journal: g.journal,
      });
      const r = notStarted(`abandon-${name}`);
      await inner.putSequence(r);

      // resume reads the record, then its first save() (reconcileParts) waits to write that copy.
      const held = g.hold("putSequence", { match: (x) => x.sequenceId === r.sequenceId });
      const running = writer.resume(r.sequenceId, { settleMs: 0 }).then(
        (p) => p,
        (e: unknown) => e,
      );
      expect((await held.reached).state).toBe("NOT_STARTED");

      // Meanwhile the person abandons the save: it is ABANDONED, and no longer offered (the control).
      expect(await writer.abandon(r.sequenceId)).toMatchObject({ state: "ABANDONED" });
      expect((await inner.getSequence(r.sequenceId))?.state).toBe("ABANDONED");
      expect(await writer.pendingSequences()).toEqual([]);

      // The running resume's write lands last.
      held.release();
      await running;
      expect.soft((await inner.getSequence(r.sequenceId))?.state).toBe("ABANDONED");
      expect.soft((await writer.pendingSequences()).map((p) => p.sequenceId)).toEqual([]);
    });
});
