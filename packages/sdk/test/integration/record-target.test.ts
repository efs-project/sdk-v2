// SPDX-License-Identifier: MIT
// A plain `record` tag target on a real chain (PM review 2026-12-10, section 3): an app tags its own record at a place
// by the record's id, of any Type; planTag checks the record exists (TARGET_ABSENT for none, never a revert), the
// listing reads it back as kind "record" with its Type id, and tagAt reads the same stance from the same target. A
// record of a Type the reader knows still reads back as that kind (a topic is a "topic", whatever kind tagged it).
// Account 753 of anvil's public development mnemonic.
import { readFileSync } from "node:fs";
import { toHex } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { createWriter, memoryJournal } from "../../src/actions/index.ts";
import { createEfs } from "../../src/client.ts";
import { type Hex, lower, type PrincipalId } from "../../src/core/hex.ts";
import { recordId } from "../../src/protocol/keys.ts";
import {
  pathId,
  planTag,
  planUntag,
  tagAt,
  textRecordAction,
  topicItems,
  topicTypesOf,
} from "../../src/tags/index.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8"));
const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
const d = efs.deployment;
const T = topicTypesOf(d);
const MN = "test test test test test test test test test test test junk";
const app = mnemonicToAccount(MN, { addressIndex: 753 });
const stamp = Date.now().toString(36);
const place = [`rec-target-${stamp}`];
const textType = lower(d.typeIds["text/1"] as Hex);

async function rpc(method: string, params: unknown[]): Promise<unknown> {
  const r = await fetch(fixture.rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return ((await r.json()) as { result: unknown }).result;
}
let w: Awaited<ReturnType<typeof createWriter>>;
let A: PrincipalId;
let record: Hex;
const lens = () => ({ lens: { principals: [A] } });

beforeAll(async () => {
  await rpc("anvil_setBalance", [app.address, toHex(10n ** 20n)]);
  w = await createWriter(efs, {
    authorizer: { kind: "local", profile: "direct", account: app },
    journal: memoryJournal(),
  });
  A = w.principal;
  // The app's own record: a text/1 record (a Type that is not a Files Type), published through raw actions.
  const pub = textRecordAction(T, `an app's record ${stamp}`);
  const planned = await w.planActions({
    actions: [pub.action],
    bodies: [pub.body],
    effects: [{ code: "test.publish", args: {} }],
  });
  if (planned.status !== "PLANNED") throw new Error(planned.status);
  const ran = await w.run(planned.plan);
  expect(ran.reconcile?.outcome).toBe("COMMITTED");
  record = lower(recordId(textType, pub.body));
}, 180_000);

describe("planTag with a record target (fixture)", () => {
  it("tags any existing record by id; the listing reads it back as kind 'record' with its Type", async () => {
    const planned = await planTag(efs, w, {
      topic: place,
      targets: [{ kind: "record", id: record }],
    });
    if (planned.status !== "PLANNED") throw new Error(planned.status);
    expect(planned.review.statements).toMatchObject([{ thing: record, number: 0, first: true }]);
    expect((await w.runSequence(planned.parts)).state).toBe("COMPLETE");
    const page = await topicItems(efs, place, { view: "mine", ...lens() });
    if (page.status !== "PRESENT") throw new Error(page.status);
    expect(page.rows.map((r) => [r.thing, r.kind, r.typeId])).toEqual([
      [record, "record", textType],
    ]);
    // the kinds filter selects it by that kind, and "other" no longer catches it
    const only = await topicItems(efs, place, { view: "mine", ...lens(), kinds: ["record"] });
    expect(only.status === "PRESENT" && only.rows.map((r) => r.thing)).toEqual([record]);
    const others = await topicItems(efs, place, { view: "mine", ...lens(), kinds: ["other"] });
    expect(others.status === "PRESENT" && others.rows).toEqual([]);
  });

  it("tagAt reads the stance from the same target", async () => {
    const at = await tagAt(efs, place, { kind: "record", id: record }, lens());
    expect(at).toMatchObject({
      status: "PRESENT",
      thing: record,
      applies: true,
      decider: { author: A },
    });
  });

  it("a record id no record has is TARGET_ABSENT, never a revert", async () => {
    const missing = `0x${"5e".repeat(32)}` as Hex;
    const r = await planTag(efs, w, { topic: place, targets: [{ kind: "record", id: missing }] });
    expect(r).toMatchObject({
      status: "REFUSED",
      refused: [{ index: 0, code: "TARGET_ABSENT", target: { kind: "record", id: missing } }],
    });
  });

  it("the read-back kind is the chain's: a topic tagged as a record reads back as a topic", async () => {
    const topic = lower(pathId(T, place) as Hex);
    const elsewhere = [`rec-target-${stamp}-b`];
    const planned = await planTag(efs, w, {
      topic: elsewhere,
      targets: [{ kind: "record", id: topic }],
    });
    if (planned.status !== "PLANNED") throw new Error(planned.status);
    expect((await w.runSequence(planned.parts)).state).toBe("COMPLETE");
    const page = await topicItems(efs, elsewhere, { view: "mine", ...lens() });
    expect(page.status === "PRESENT" && page.rows.map((r) => [r.thing, r.kind])).toEqual([
      [topic, "topic"],
    ]);
  });

  it("untag takes it back by the same target", async () => {
    const planned = await planUntag(efs, w, {
      topic: place,
      targets: [{ kind: "record", id: record }],
    });
    if (planned.status !== "PLANNED") throw new Error(planned.status);
    expect((await w.runSequence(planned.parts)).state).toBe("COMPLETE");
    const at = await tagAt(efs, place, { kind: "record", id: record }, lens());
    expect(at).toMatchObject({ status: "PRESENT", applies: false, decider: null });
  });
});
