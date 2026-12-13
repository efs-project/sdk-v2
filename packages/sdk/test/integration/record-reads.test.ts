// SPDX-License-Identifier: MIT
// Reading records by id on a real chain. openObject: a comment's text/1 record and a file's revision are RECORD with
// their Types (never INVALID), while a file stays FILE and an unused id ABSENT_PROVEN. textsOf: two comments by
// different authors, a non-text record (a revision) and an id nothing has, in one call, answered in input order, each
// text with its first publisher, its first admission (the ledger's own header) and the block that admitted it. The
// thread's words and the texts carry a suffix unique to the run (the integration files share one chain). Accounts:
// anvil's public development mnemonic, indexes 910 and 911 (used by no other test file), funded here.
import { readFileSync } from "node:fs";
import { keccak256, toHex } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { createWriter, memoryJournal } from "../../src/actions/index.ts";
import { createEfs } from "../../src/client.ts";
import { type Hex, lower, type PrincipalId, type SubjectId } from "../../src/core/hex.ts";
import { openFile } from "../../src/files/bytes.ts";
import { openObject } from "../../src/files/folders.ts";
import { blank } from "../../src/files/plan.ts";
import { ledgerReadsAbi } from "../../src/generated/abis.ts";
import { ACTION } from "../../src/generated/constants.ts";
import { readRecords } from "../../src/records/read.ts";
import { planTextTag, textRecordId, textsOf, topicTypesOf } from "../../src/tags/index.ts";
import { lyingFetch } from "./lying.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8")) as {
  seed: { files: { name: string; subjectId: SubjectId }[] };
};
const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
const MNEMONIC = "test test test test test test test test test test test junk";
const ann = mnemonicToAccount(MNEMONIC, { addressIndex: 910 });
const ben = mnemonicToAccount(MNEMONIC, { addressIndex: 911 });
const T = topicTypesOf(efs.deployment);
const journal = memoryJournal();
const writerFor = (account: typeof ann) =>
  createWriter(efs, { authorizer: { kind: "local", profile: "direct", account }, journal });

const RUN = Math.random().toString(36).slice(2, 10);
const THREAD = [`reads${RUN}`, `byid${RUN}`];
const ANN_TEXT = `Ann's comment (${RUN}): read me by my id.`;
const BEN_TEXT = `Ben's comment (${RUN}), another author.`;
const readme = deployment.seed.files.find((f) => f.name === "readme.txt")?.subjectId as SubjectId;

const rpc = async (method: string, params: unknown[]) => {
  const r = await fetch(fixture.rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return ((await r.json()) as { result: unknown }).result;
};
const blockNumber = async () => BigInt((await rpc("eth_blockNumber", [])) as string);

let A: PrincipalId;
let B: PrincipalId;
let annId: Hex;
let benId: Hex;
let revision: Hex;
const blocks = new Map<string, { from: bigint; to: bigint }>();

beforeAll(async () => {
  for (const a of [ann, ben]) await rpc("anvil_setBalance", [a.address, "0x56bc75e2d63100000"]);
  const wa = await writerFor(ann);
  const wb = await writerFor(ben);
  A = wa.principal;
  B = wb.principal;
  const post = async (w: typeof wa, text: string) => {
    const p = await planTextTag(efs, w, { topic: THREAD, text });
    if (p.status !== "PLANNED") throw new Error(`not planned: ${p.status}`);
    const from = await blockNumber();
    expect((await w.runSequence(p.parts)).state).toBe("COMPLETE");
    blocks.set(p.review.record, { from: from + 1n, to: await blockNumber() });
    return p.review.record;
  };
  annId = await post(wa, ANN_TEXT);
  benId = await post(wb, BEN_TEXT);
  const opened = await openFile(efs, { kind: "file", subject: readme });
  if (opened.status !== "PRESENT") throw new Error(`readme.txt: ${opened.status}`);
  revision = opened.file.revision;
});

describe("records read by id (fixture)", () => {
  it("openObject: a comment's id is RECORD with the text Type, a revision's RECORD with the revision Type", async () => {
    expect(annId).toBe(textRecordId(T, ANN_TEXT));
    expect(await openObject(efs, annId)).toMatchObject({
      kind: "efs.object",
      status: "RECORD",
      typeId: T.text,
    });
    const header = await readRecords(efs, [revision]);
    if (header.status !== "PRESENT" || header.records[0]?.status !== "PRESENT")
      throw new Error("the revision record");
    const revType = lower(header.records[0].typeId);
    expect([
      lower(efs.deployment.typeIds["files-root/1"] as Hex),
      lower(efs.deployment.typeIds["files-child/1"] as Hex),
    ]).toContain(revType);
    expect(await openObject(efs, revision)).toMatchObject({ status: "RECORD", typeId: revType });
  });

  it("openObject: a file is still FILE and an unused id still ABSENT_PROVEN", async () => {
    expect(await openObject(efs, readme)).toMatchObject({
      status: "FILE",
      file: { kind: "file", subject: lower(readme) },
      open: { status: "PRESENT" },
    });
    const unused = lower(textRecordId(T, `nobody posted this (${RUN})`));
    expect(await openObject(efs, unused)).toMatchObject({ status: "ABSENT_PROVEN" });
  });

  it("textsOf: two authors' comments, a revision and an unused id, in one call, in input order", async () => {
    const unused = lower(textRecordId(T, `nobody posted this either (${RUN})`));
    const before = await blockNumber();
    const r = await textsOf(efs, [benId, revision, unused, annId]);
    if (r.status !== "PRESENT") throw new Error(`${r.status}: ${r.reason.detail}`);
    expect(r.basis.blockNumber).toBeGreaterThanOrEqual(before);
    const heads = await readRecords(efs, [annId, benId]);
    if (heads.status !== "PRESENT") throw new Error(heads.status);
    const first = (i: number) => (heads.records[i] as { firstAdmission: bigint }).firstAdmission;
    const revType = lower(efs.deployment.typeIds["files-root/1"] as Hex);
    expect(r.texts).toEqual([
      {
        id: lower(benId),
        status: "TEXT",
        text: BEN_TEXT,
        author: B,
        typeId: T.text,
        admission: first(1),
        block: expect.any(BigInt),
      },
      { id: lower(revision), status: "NOT_TEXT", typeId: expect.any(String) },
      { id: unused, status: "ABSENT_PROVEN" },
      {
        id: lower(annId),
        status: "TEXT",
        text: ANN_TEXT,
        author: A,
        typeId: T.text,
        admission: first(0),
        block: expect.any(BigInt),
      },
    ]);
    expect([revType, lower(efs.deployment.typeIds["files-child/1"] as Hex)]).toContain(
      (r.texts[1] as { typeId: Hex }).typeId,
    );
    // each text's block is one its own save mined, and the later post's admission is the later one
    for (const t of r.texts)
      if (t.status === "TEXT") {
        const span = blocks.get(t.id) as { from: bigint; to: bigint };
        expect(t.block).toBeGreaterThanOrEqual(span.from);
        expect(t.block).toBeLessThanOrEqual(span.to);
      }
    const admissionOf = (t: unknown) => (t as { admission: bigint }).admission;
    expect(admissionOf(r.texts[0])).toBeGreaterThan(admissionOf(r.texts[3]));
    // Four rounds after the pin: records, first headers + admissions, evidence, publicationAt.
    console.info("textsOf(4 ids)", JSON.stringify({ requests: r.evidence.requests }));
  });

  it("rejects a header naming a genuine later PUBLISH of the same text and retries the whole read", async () => {
    // Use a raw PUBLISH: planTextTag would just tag the existing record.
    const wb = await writerFor(ben);
    const body = toHex(ANN_TEXT);
    const plan = await wb.planActions({
      actions: [
        { ...blank, kind: ACTION.PUBLISH, typeId: T.text, bodyHashOrRecordId: keccak256(body) },
      ],
      bodies: [body],
      effects: [{ code: "test.republish", args: {} }],
    });
    if (plan.status !== "PLANNED") throw new Error(plan.reason.detail);
    expect((await wb.run(plan.plan)).reconcile).toMatchObject({ outcome: "COMMITTED" });
    // This fixture runs serially. The single action above is the latest admission.
    const pin = await efs.at("latest");
    if (pin.status !== "VERIFIED") throw new Error(pin.status);
    const firstAdmission = pin.live.admissions;
    const ids = [annId, benId];
    const honest = await textsOf(createEfs({ deployment, rpcs: [fixture.rpcUrl] }), ids);
    expect(honest).toMatchObject({ status: "PRESENT", texts: [{ author: A }, { author: B }] });
    const lie = lyingFetch(
      ledgerReadsAbi,
      "record",
      (out) => [out[0], { ...(out[1] as object), firstAdmission }, ...out.slice(2)],
      (data) => data.endsWith(annId.slice(2)),
    );
    const liar = createEfs({ deployment, rpcs: [fixture.rpcUrl], fetch: lie });
    expect(await textsOf(liar, ids)).toMatchObject({
      status: "UNKNOWN",
      reason: { code: "RPC_ERROR" },
    });
    const good = "http://honest.invalid/";
    const fallback = createEfs({
      deployment,
      rpcs: [fixture.rpcUrl, good],
      fetch: (url, init) =>
        url === good
          ? (fetch(fixture.rpcUrl, init as RequestInit) as never)
          : lie(fixture.rpcUrl, init),
    });
    const retried = await textsOf(fallback, ids);
    expect(retried).toMatchObject({ status: "PRESENT", texts: [{ author: A }, { author: B }] });
    expect(retried.evidence.attempts.map((a) => a.outcome)).toContain("FAILED");
    // The failed attempt read two bodies, one header batch and both admissions.
    expect(retried.evidence.requests).toBe(honest.evidence.requests + 5);
  });
});
