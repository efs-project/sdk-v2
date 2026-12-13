// SPDX-License-Identifier: MIT
// textsOf (texts by record id), without a chain: the pin is the shipped open-absent transcript's, and the ledger's
// record, header, admission, evidence and reverse lookups come from a table. Each status (TEXT, NOT_TEXT for another Type
// and for text-Type bytes the grammar refuses, ABSENT_PROVEN, UNKNOWN for a body the ledger doesn't serve), answered
// in input order; caller errors are MISUSE before any request; inconsistent replies fail over (here: one
// endpoint, so the whole read is UNKNOWN).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { decodeFunctionData, encodeFunctionData, encodeFunctionResult, toHex } from "viem";
import { describe, expect, it } from "vitest";
import type { FetchLike } from "../src/chain/rpc.ts";
import { createEfs } from "../src/client.ts";
import { EfsFault } from "../src/core/errors.ts";
import { type Hex, lower } from "../src/core/hex.ts";
import { utf8Encode } from "../src/core/platform.ts";
import { ledgerReadsAbi, ledgerViewsAbi } from "../src/generated/abis.ts";
import { ACTION } from "../src/generated/constants.ts";
import { recordId } from "../src/protocol/keys.ts";
import { textsOf } from "../src/tags/index.ts";
import { createRpcReplay, type RpcTranscript } from "../src/testing/index.ts";

const DIR = join(import.meta.dirname, "../fixtures/rpc");
const deployment = JSON.parse(readFileSync(join(DIR, "deployment.json"), "utf8")) as {
  typeIds: Record<string, Hex>;
  readers: { ledgerReads: Hex; ledgerViews: Hex };
  activation: { executionSet: Hex };
};
const transcript = JSON.parse(readFileSync(join(DIR, "open-absent.json"), "utf8")) as RpcTranscript;
const W0 = `0x${"0".repeat(64)}` as Hex;
const ADDR0 = "0x0000000000000000000000000000000000000000";
const TEXT = lower(deployment.typeIds["text/1"] as Hex);
const ROOT = lower(deployment.typeIds["files-root/1"] as Hex);
const pid = (n: number) => `0x${"0".repeat(24)}${String(n).repeat(40)}` as Hex;
// The pin in open-absent.json.
const BASIS = {
  executionSet: deployment.activation.executionSet,
  revision: 2,
  indexGeneration: 1,
  registryMutations: 2n,
  admissionHighWater: 36n,
  phase: 0,
};

type Rec = { status: number; typeId: Hex; firstAdmission: bigint; body: Hex; carrierKind?: number };
type Adm = { status: number; kind: number; publication: bigint; a: Hex; leaf: number };
type Ev = {
  status: number;
  principalId: Hex;
  author: Hex;
  nonce: bigint;
  firstAdmission: bigint;
  leafCount: number;
  basisBlock: bigint;
};
interface Ledger {
  records: Map<string, Rec>;
  admissions: Map<bigint, Adm>;
  evidence: Map<bigint, Ev>;
  publications: Map<Hex, bigint>;
}

const header = (r?: Rec) => ({
  typeId: r?.typeId ?? W0,
  firstAdmission: r?.firstAdmission ?? 0n,
  length: r ? (r.body.length - 2) / 2 : 0,
  occurrences: r ? 1n : 0n,
  carrierKind: r?.carrierKind ?? 0,
  word0: W0,
});

const reply = (l: Ledger, data: Hex): Hex => {
  const call = decodeFunctionData({ abi: [...ledgerReadsAbi, ...ledgerViewsAbi], data });
  if (call.functionName === "records") {
    const rows = call.args[1].map((id) => l.records.get(lower(id)));
    return encodeFunctionResult({
      abi: ledgerViewsAbi,
      functionName: "records",
      result: [rows.map((r) => r?.status ?? 3), rows.map(header), BASIS],
    });
  }
  if (call.functionName === "publicationAt") {
    const [, principal, nonce] = call.args;
    const publication = nonce === 0n ? l.publications.get(lower(principal)) : undefined;
    return encodeFunctionResult({
      abi: ledgerReadsAbi,
      functionName: "publicationAt",
      result: [publication ? 2 : 3, publication ?? 0n, W0],
    });
  }
  if (call.functionName === "record") {
    const id = lower((call.args as [Hex, Hex])[1]);
    const r = l.records.get(id);
    return encodeFunctionResult({
      abi: ledgerReadsAbi,
      functionName: "record",
      result: [r?.status ?? 3, header(r), r && r.status === 2 ? r.body : "0x", BASIS] as never,
    });
  }
  if (call.functionName === "admission") {
    const a = l.admissions.get((call.args as [Hex, bigint])[1]);
    return encodeFunctionResult({
      abi: ledgerReadsAbi,
      functionName: "admission",
      result: [
        a?.status ?? 3,
        {
          kind: a?.kind ?? 0,
          leaf: a?.leaf ?? 0,
          publication: a?.publication ?? 0n,
          bindingOrdinal: 0n,
          expectedRevision: 0n,
          prevAdmission: 0n,
          withdrawn: false,
          policyRow: 0,
          roleRow: 0,
          targetKind: 0,
          a: a?.a ?? W0,
          strength: 0,
        },
      ] as never,
    });
  }
  if (call.functionName === "evidence") {
    const e = l.evidence.get((call.args as [Hex, bigint])[1]);
    return encodeFunctionResult({
      abi: ledgerReadsAbi,
      functionName: "evidence",
      result: [
        e?.status ?? 3,
        {
          principalId: e?.principalId ?? W0,
          author: e?.author ?? ADDR0,
          submitter: e?.author ?? ADDR0,
          proofKind: 1,
          principalKind: 1,
          verifierProfile: 0,
          leafCount: e?.leafCount ?? 0,
          firstAdmission: e?.firstAdmission ?? 0n,
          nonce: e?.nonce ?? 0n,
          deadline: 0n,
          basisBlock: e?.basisBlock ?? 0n,
          revision: 0,
          executionSet: W0,
          intentDigest: W0,
          actionsHash: W0,
          acceptanceProfile: W0,
          indexObligations: W0,
          readSetHash: W0,
          witness0: W0,
          witness1: W0,
          v: 0,
          imported: false,
          guarded: false,
          executionBound: false,
          acceptanceBound: false,
          retention: 0,
          publicationId: W0,
        },
      ] as never,
    });
  }
  throw new Error(`unexpected ledger read ${call.functionName}`);
};

const SELECTORS: Hex[] = [
  encodeFunctionData({ abi: ledgerReadsAbi, functionName: "record", args: [ADDR0, W0] }),
  encodeFunctionData({ abi: ledgerReadsAbi, functionName: "admission", args: [ADDR0, 0n] }),
  encodeFunctionData({ abi: ledgerReadsAbi, functionName: "evidence", args: [ADDR0, 0n] }),
  encodeFunctionData({ abi: ledgerReadsAbi, functionName: "publicationAt", args: [ADDR0, W0, 0n] }),
].map((d) => d.slice(0, 10) as Hex);

/** A client whose pin replays the transcript and whose LedgerReads calls the table answers; it counts calls. */
function chain(l: Ledger, oversized?: "admission" | "evidence", fallback = false) {
  const replay = createRpcReplay(transcript);
  const n = { ledgerCalls: 0, posts: 0 };
  const reads = lower(deployment.readers.ledgerReads);
  const views = lower(deployment.readers.ledgerViews);
  const first = "https://rpc.example.net/";
  const fetch: FetchLike = async (url, init) => {
    n.posts++;
    const body = JSON.parse(init.body ?? "null");
    const items = (Array.isArray(body) ? body : [body]) as {
      id: unknown;
      method: string;
      params?: [{ to?: string; data?: Hex }];
    }[];
    const out = items.map((req) => {
      const p = req.params?.[0];
      const sel = p?.data?.slice(0, 10);
      const ours =
        req.method === "eth_call" &&
        (lower((p?.to ?? "0x") as Hex) === views ||
          (lower((p?.to ?? "0x") as Hex) === reads && SELECTORS.includes((sel ?? "") as Hex)));
      if (!ours) return (replay.answer([req]) as unknown[])[0];
      n.ledgerCalls++;
      const data = p?.data as Hex;
      let result = reply(l, data);
      if (
        oversized &&
        url === first &&
        lower(p?.to as Hex) === reads &&
        decodeFunctionData({ abi: ledgerReadsAbi, data }).functionName === oversized
      ) {
        // ABI output words (status at index 0): admission.publication = 3; evidence.nonce = 9.
        // Corrupt the raw reply: a typed encoder rightly refuses a value above uint64.
        const start = 2 + 64 * (oversized === "admission" ? 3 : 9);
        result =
          `${result.slice(0, start)}${(1n << 64n).toString(16).padStart(64, "0")}${result.slice(start + 64)}` as Hex;
      }
      return { jsonrpc: "2.0", id: req.id, result };
    });
    const text = JSON.stringify(Array.isArray(body) ? out : out[0]);
    return {
      ok: true,
      status: 200,
      headers: {
        get: (k: string) => (k.toLowerCase() === "content-type" ? "application/json" : null),
      },
      text: async () => text,
      arrayBuffer: async () => utf8Encode(text).slice().buffer,
    };
  };
  const rpcs = fallback ? [first, "https://honest.example.net/"] : [first];
  return { efs: createEfs({ rpcs, deployment, fetch }), n, replay };
}
const bytesHex = (s: string) => toHex(utf8Encode(s));
const idOf = (typeId: Hex, body: Hex) =>
  lower(recordId(typeId, Uint8Array.from(Buffer.from(body.slice(2), "hex"))));

/** A ledger with a text posted by `who` (publication `pub`, first admission `adm`), and whatever else is added. */
function ledger(): Ledger & {
  text(s: string, who: Hex, adm: bigint, pub: bigint, block?: bigint): Hex;
  other(typeId: Hex, body: Hex): Hex;
} {
  const l: Ledger = {
    records: new Map(),
    admissions: new Map(),
    evidence: new Map(),
    publications: new Map(),
  };
  return {
    ...l,
    text(s, who, adm, pub, block = 1n) {
      const body = bytesHex(s);
      const id = idOf(TEXT, body);
      l.records.set(id, { status: 2, typeId: TEXT, firstAdmission: adm, body });
      const firstAdmission = l.evidence.get(pub)?.firstAdmission ?? adm;
      const leaf = Number(adm - firstAdmission);
      l.admissions.set(adm, { status: 2, kind: ACTION.PUBLISH, publication: pub, a: id, leaf });
      l.publications.set(who, pub);
      l.evidence.set(pub, {
        status: 2,
        principalId: who,
        author: `0x${who.slice(-40)}`,
        nonce: 0n,
        firstAdmission,
        leafCount: leaf + 1,
        basisBlock: block,
      });
      return id;
    },
    other(typeId, body) {
      const id = idOf(typeId, body);
      l.records.set(id, { status: 2, typeId, firstAdmission: 9n, body });
      return id;
    },
  };
}

const misuse = async (p: () => Promise<unknown>) => {
  let caught: unknown;
  try {
    await p();
  } catch (e) {
    caught = e;
  }
  return caught instanceof EfsFault && caught.code === "MISUSE";
};

describe("textsOf", () => {
  for (const source of ["admission", "evidence"] as const) {
    for (const fallback of [false, true]) {
      it(`oversized uint64 in ${source}: ${fallback ? "retries an honest endpoint" : "UNKNOWN without throwing"}`, async () => {
        const l = ledger();
        const id = l.text("read me", pid(1), 10n, 4n);
        const { efs, n } = chain(l, source, fallback);
        const result = await textsOf(efs, [id]);
        if (fallback) {
          expect(result).toMatchObject({
            status: "PRESENT",
            texts: [{ id, author: pid(1), admission: 10n }],
          });
        } else {
          expect(result).toMatchObject({ status: "UNKNOWN", reason: { code: "RPC_ERROR" } });
        }
        expect(result.evidence.attempts.map((a) => a.outcome)).toContain("FAILED");
        // No evidence or reverse call with the invalid argument. Honest attempt uses five calls.
        expect(n.ledgerCalls).toBe((source === "admission" ? 3 : 4) + (fallback ? 5 : 0));
        expect(result.evidence.requests).toBe(2 + n.ledgerCalls);
      });
    }
  }

  it("answers each id in input order: TEXT (text, author, Type, admission, block), NOT_TEXT, ABSENT_PROVEN", async () => {
    const l = ledger();
    const ann = l.text("ann's comment", pid(1), 10n, 4n, 1n);
    const ben = l.text("ben's comment", pid(2), 12n, 5n, 1n);
    const rev = l.other(ROOT, `0x${"11".repeat(96)}`);
    const nobody = `0x${"ee".repeat(32)}` as Hex;
    const { efs, n } = chain(l);
    const r = await textsOf(efs, [
      ben,
      rev,
      nobody.toUpperCase().replace("0X", "0x") as Hex,
      ann,
      ben,
    ]);
    if (r.status !== "PRESENT") throw new Error(`${r.status}: ${r.reason.detail}`);
    expect(r.kind).toBe("efs.textsOf");
    expect(r.texts).toEqual([
      {
        id: ben,
        status: "TEXT",
        text: "ben's comment",
        author: pid(2),
        typeId: TEXT,
        admission: 12n,
        block: 1n,
      },
      { id: rev, status: "NOT_TEXT", typeId: ROOT },
      { id: nobody, status: "ABSENT_PROVEN" },
      {
        id: ann,
        status: "TEXT",
        text: "ann's comment",
        author: pid(1),
        typeId: TEXT,
        admission: 10n,
        block: 1n,
      },
      {
        id: ben,
        status: "TEXT",
        text: "ben's comment",
        author: pid(2),
        typeId: TEXT,
        admission: 12n,
        block: 1n,
      },
    ]);
    // Four records, one independent header batch, two admissions, two evidence and two reverse lookups.
    expect(n.ledgerCalls).toBe(4 + 1 + 2 + 2 + 2);
    expect(r.basis.blockHash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(r.evidence.requests).toBe(2 + n.ledgerCalls); // two pin requests
  });

  it("checks both leaves of one publication but reads its evidence and reverse mapping only once", async () => {
    const l = ledger();
    const a = l.text("first", pid(1), 10n, 4n);
    const b = l.text("second", pid(1), 11n, 4n);
    const { efs, n } = chain(l);
    const r = await textsOf(efs, [b, a, b]);
    expect(r).toMatchObject({
      status: "PRESENT",
      texts: [
        { id: b, author: pid(1), admission: 11n },
        { id: a, author: pid(1), admission: 10n },
        { id: b, author: pid(1), admission: 11n },
      ],
    });
    expect(n.ledgerCalls).toBe(2 + 1 + 2 + 1 + 1);
    expect(r.evidence.requests).toBe(2 + n.ledgerCalls);
  });

  it("rejects a contradictory leaf even for the second checked text of the same publication", async () => {
    const l = ledger();
    const a = l.text("first", pid(1), 10n, 4n);
    const b = l.text("second", pid(1), 11n, 4n);
    (l.admissions.get(10n) as Adm).leaf = 1;
    expect(await textsOf(chain(l).efs, [b, a])).toMatchObject({
      status: "UNKNOWN",
      reason: { code: "RPC_ERROR" },
    });
  });

  it("text-Type bytes that text/1's grammar refuses are NOT_TEXT, with the chain's code and rule", async () => {
    const l = ledger();
    const body = bytesHex("a\u0001b");
    const id = idOf(TEXT, body);
    l.records.set(id, { status: 2, typeId: TEXT, firstAdmission: 3n, body });
    const r = await textsOf(chain(l).efs, [id]);
    if (r.status !== "PRESENT") throw new Error(r.status);
    expect(r.texts).toEqual([
      {
        id,
        status: "NOT_TEXT",
        typeId: TEXT,
        reason: { code: "TEXT_NOT_ALLOWED", chainCode: 22, rule: expect.any(String), bytes: 3 },
      },
    ]);
  });

  it("a record whose body the ledger doesn't serve (not inline, or too large) is UNKNOWN for that id, never a guess", async () => {
    const l = ledger();
    const text = l.text("fine", pid(1), 10n, 4n);
    const big = `0x${"77".repeat(32)}` as Hex;
    l.records.set(big, { status: 12, typeId: ROOT, firstAdmission: 9n, body: "0x" });
    const remote = `0x${"78".repeat(32)}` as Hex;
    l.records.set(remote, { status: 10, typeId: TEXT, firstAdmission: 9n, body: "0x" });
    const r = await textsOf(chain(l).efs, [big, text, remote]);
    if (r.status !== "PRESENT") throw new Error(r.status);
    expect(r.texts[0]).toMatchObject({
      id: big,
      status: "UNKNOWN",
      reason: { code: "LIMIT_EXCEEDED" },
    });
    expect(r.texts[1]).toMatchObject({ id: text, status: "TEXT", text: "fine" });
    expect(r.texts[2]).toMatchObject({
      id: remote,
      status: "UNKNOWN",
      reason: { code: "UNSUPPORTED_PROFILE" },
    });
  });

  it("MISUSE before any request: no ids, not an array, an id that is not 32 bytes of hex", async () => {
    const { efs, n } = chain(ledger());
    expect(await misuse(() => textsOf(efs, []))).toBe(true);
    expect(await misuse(() => textsOf(efs, "0x12" as never))).toBe(true);
    expect(await misuse(() => textsOf(efs, [`0x${"ab".repeat(32)}`, "0x1234"] as Hex[]))).toBe(
      true,
    );
    expect(await misuse(() => textsOf(efs, [`0x${"ab".repeat(33)}`] as Hex[]))).toBe(true);
    expect(n.posts).toBe(0);
  });

  describe("a lie fails over (one endpoint: the read is UNKNOWN, no row)", () => {
    const lied = async (mutate: (l: ReturnType<typeof ledger>, id: Hex) => void, why: RegExp) => {
      const l = ledger();
      const id = l.text("a true text", pid(1), 10n, 4n, 1n);
      // the same ledger, told the truth, reads the text
      expect(await textsOf(chain(l).efs, [id])).toMatchObject({ status: "PRESENT" });
      mutate(l, id);
      const r = await textsOf(chain(l).efs, [id]);
      if (r.status !== "UNKNOWN") throw new Error(`${r.status}: the lie was believed`);
      expect(r.reason.detail).toMatch(why);
    };

    it("a body that does not hash to the id", async () => {
      await lied((l, id) => {
        (l.records.get(id) as Rec).body = bytesHex("a forged text");
      }, /does not hash/);
    });
    it("a first admission that is not a PUBLISH of this record", async () => {
      await lied((l) => {
        (l.admissions.get(10n) as Adm).kind = ACTION.BIND;
      }, /not the PUBLISH/);
      await lied((l) => {
        (l.admissions.get(10n) as Adm).a = `0x${"cd".repeat(32)}`;
      }, /not the PUBLISH/);
      await lied((l) => {
        l.admissions.delete(10n);
      }, /no publication/);
    });
    it("a publication whose leaves do not hold the admission, or with no author", async () => {
      await lied((l) => {
        (l.evidence.get(4n) as Ev).firstAdmission = 11n;
      }, /outside its publication/);
      await lied((l) => {
        (l.evidence.get(4n) as Ev).principalId = W0;
      }, /no principal/);
    });
    it("a publication admitted at no block, or after the block read", async () => {
      await lied((l) => {
        (l.evidence.get(4n) as Ev).basisBlock = 0n;
      }, /no block, or admitted after/);
      await lied((l) => {
        (l.evidence.get(4n) as Ev).basisBlock = 2n ** 40n;
      }, /no block, or admitted after/);
    });
    it("a principal that disagrees with the native author", async () => {
      await lied((l) => {
        (l.evidence.get(4n) as Ev).principalId = pid(2);
      }, /inconsistent publisher principal/);
    });
    it("a nonce that does not name the publication", async () => {
      await lied((l) => {
        (l.evidence.get(4n) as Ev).nonce = 1n;
      }, /publicationAt/);
    });
    it("a publication range that extends beyond the pin", async () => {
      await lied((l) => {
        (l.evidence.get(4n) as Ev).leafCount = 28;
      }, /leaf|range/);
    });
    it("a present record with no first admission", async () => {
      await lied((l, id) => {
        (l.records.get(id) as Rec).firstAdmission = 0n;
      }, /no first admission/);
    });
  });
});
