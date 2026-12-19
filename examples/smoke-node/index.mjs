// SPDX-License-Identifier: MIT
// Packed-consumer check: the tarball's entry points import and work under Node (ESM).
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkName, createEfs, PROTOCOL_INPUTS, wireSegment } from "@efs/sdk";
import {
  createWriter,
  DISCARD_WORDS,
  decodeJournalRecord,
  lockKey,
  memoryJournal,
} from "@efs/sdk/actions";
import { openFile } from "@efs/sdk/files";
import { fileJournal } from "@efs/sdk/node";
import { indexedDbJournal } from "@efs/sdk/web/journal";

assert.equal(checkName("readme.txt").status, "VALID");
assert.equal(wireSegment(new TextEncoder().encode("a b")), "a%20b");
assert.equal(typeof createEfs, "function");
assert.equal(typeof openFile, "function");
assert.equal(typeof createWriter, "function");
assert.equal(memoryJournal().durable, false);
assert.match(PROTOCOL_INPUTS.contractsCommit, /^[0-9a-f]{40}$/);
assert.equal(typeof indexedDbJournal, "function"); // importable under Node; needs IndexedDB only when used
const journal = fileJournal(mkdtempSync(join(tmpdir(), "efs-smoke-")));
assert.equal(journal.durable, true);
assert.equal(await journal.withLock("efs:smoke", false, async () => "locked"), "locked");

// DISCARD_WORDS is the detail a real DISCARDED answer carries: a writer offline over a memoryJournal holding an attempt
// damaged past recovery (the packed fixtures' recorded attempt, with no principal, nonce or calldata), discarded.
const fixture = (name) =>
  JSON.parse(readFileSync(new URL(import.meta.resolve(`@efs/sdk/fixtures/${name}`)), "utf8"));
const efs = createEfs({
  rpcs: ["http://127.0.0.1:9/"],
  deployment: fixture("rpc/deployment.json"),
});
const recorded = decodeJournalRecord(
  JSON.stringify(fixture("journal-ambiguous-before.json").result),
);
const plan = { ...recorded.plan, genesisBlockHash: efs.deployment.genesisBlockHash };
const { principal: _principal, nonce: _nonce, ...rest } = plan;
const damaged = memoryJournal();
await damaged.put({
  schema: "efs-sdk-attempt/1",
  planId: plan.id,
  plan: { ...rest, calldata: "0x" },
  stage: "SUBMITTED",
  txHash: `0x${"ab".repeat(32)}`,
  history: [{ stage: "SUBMITTED", at: 1 }],
});
const offline = {
  async request() {
    throw Object.assign(new Error("no wallet in this check"), { code: 4900 });
  },
};
const writer = await createWriter(efs, {
  authorizer: { kind: "eip1193", profile: "direct", provider: offline, account: plan.account },
  journal: damaged,
});
assert.equal(lockKey(plan), lockKey({ ...efs.deployment, account: plan.account }));
const discarded = await writer.discardDamagedAttempt(plan.id);
assert.equal(discarded.status, "DISCARDED");
assert.equal(discarded.reason.code, "DISCARDED");
assert.equal(typeof DISCARD_WORDS, "string");
assert.equal(discarded.reason.detail, DISCARD_WORDS);
console.log("smoke-node: ok");
