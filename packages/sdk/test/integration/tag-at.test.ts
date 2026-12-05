// SPDX-License-Identifier: MIT
// One stance at (place, thing) under a Lens (v1 parity gap #3): tagAt reads every Lens author's head at the TAG
// position in one call and applies the tag Lens law (tags-0.1 §5.1): the first Lens author with a stance decides, a
// yes (applies, with their number) or a "not this" (does not apply, with their negative number); RELEASED and UNSET
// fall through. No Lens stance is `applies: false, decider: null`: nobody in the Lens says, which is not the crowd
// saying no. Accounts 87 and 88 of anvil's public development mnemonic; 610 (used by no other test file) for the thing
// given as a target.
import { readFileSync } from "node:fs";
import { decodeFunctionData, decodeFunctionResult, encodeFunctionResult, toHex } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, expectTypeOf, inject, it } from "vitest";
import { createWriter, memoryJournal } from "../../src/actions/index.ts";
import { createEfs } from "../../src/client.ts";
import type { Address, Hex, PrincipalId } from "../../src/core/hex.ts";
import { planCreateFile } from "../../src/files/entries.ts";
import type { FileRef, RevisionRef } from "../../src/files/index.ts";
import { ledgerViewsAbi } from "../../src/generated/abis.ts";
import { authorCount, homeId, planDeny, planTag, planUntag, tagAt } from "../../src/tags/index.ts";
import { sel, tamperedCalls } from "./tamper.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8"));
const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
const MN = "test test test test test test test test test test test junk";
const alice = mnemonicToAccount(MN, { addressIndex: 87 });
const bob = mnemonicToAccount(MN, { addressIndex: 88 });
const topic = ["tagat-check"];
/** Things: addresses no other test tags. */
const addr = (n: number) => `0x${"e2".repeat(18)}${n.toString(16).padStart(4, "0")}` as Address;
const thing = (n: number) => homeId(addr(n));

async function rpc(method: string, params: unknown[] = []): Promise<unknown> {
  const res = await fetch(fixture.rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return ((await res.json()) as { result?: unknown }).result;
}
type W = Awaited<ReturnType<typeof createWriter>>;
const writer = async (a: typeof alice) => {
  await rpc("anvil_setBalance", [a.address, toHex(10n ** 20n)]);
  return createWriter(efs, {
    authorizer: { kind: "local", profile: "direct", account: a },
    journal: memoryJournal(),
  });
};
const run = async (w: W, planned: Promise<unknown>) => {
  const p = (await planned) as { status: string; parts?: unknown[] };
  if (p.status !== "PLANNED") throw new Error(`not planned: ${p.status}`);
  expect((await w.runSequence(p.parts as never)).state).toBe("COMPLETE");
};
const on = (n: number, number?: number) => ({
  topic,
  targets: [{ kind: "address" as const, address: addr(n) }],
  ...(number !== undefined ? { number } : {}),
});

let A: PrincipalId;
let B: PrincipalId;
const lens = (...ps: PrincipalId[]) => ({ lens: { principals: ps } });

beforeAll(async () => {
  const wa = await writer(alice);
  const wb = await writer(bob);
  A = wa.principal;
  B = wb.principal;
  await run(wa, planTag(efs, wa, on(1, 5))); // Alice: thing 1 is in, number 5
  await run(wb, planDeny(efs, wb, on(1))); // Bob: thing 1 is not (-1)
  await run(wb, planTag(efs, wb, on(2))); // Bob: thing 2 is in (0)
  await run(wa, planTag(efs, wa, on(3, 7))); // Alice: thing 3 is in, then she takes it back
  await run(wa, planUntag(efs, wa, on(3)));
  await run(wb, planDeny(efs, wb, on(3, -4))); // Bob: thing 3 is not (-4)
}, 180_000);

describe("tagAt", () => {
  it("the first Lens author with a stance decides: a yes applies with their number", async () => {
    const r = await tagAt(efs, topic, thing(1), lens(A, B));
    expect(r).toMatchObject({
      kind: "efs.tagAt",
      status: "PRESENT",
      applies: true,
      decider: { author: A, number: 5 },
      authors: [
        { author: A, number: 5 },
        { author: B, number: -1 },
      ],
    });
  });

  it("a 'not this' first in the Lens decides: it does not apply, with their negative number", async () => {
    const r = await tagAt(efs, topic, thing(1), lens(B, A));
    expect(r).toMatchObject({
      status: "PRESENT",
      applies: false,
      decider: { author: B, number: -1 },
    });
  });

  it("a stance taken back (RELEASED) falls through to the next Lens author", async () => {
    const r = await tagAt(efs, topic, thing(3), lens(A, B));
    expect(r).toMatchObject({
      status: "PRESENT",
      applies: false,
      decider: { author: B, number: -4 },
      authors: [
        { author: A, number: null },
        { author: B, number: -4 },
      ],
    });
  });

  it("no Lens stance: applies false, decider null, even when someone outside the Lens says yes", async () => {
    const r = await tagAt(efs, topic, thing(2), lens(A));
    expect(r).toMatchObject({
      status: "PRESENT",
      applies: false,
      decider: null,
      authors: [{ author: A, number: null }],
    });
    // Bob says yes, outside this Lens: the counts show it; tagAt's "no" here is only "nobody in the Lens says".
    const c = await authorCount(efs, topic, thing(2));
    expect(c).toMatchObject({ status: "PRESENT", yes: 1n });
  });

  it("a yes numbered 0 decides like any yes: applies, with number 0", async () => {
    const r = await tagAt(efs, topic, thing(2), lens(A, B));
    expect(r).toMatchObject({
      status: "PRESENT",
      applies: true,
      decider: { author: B, number: 0 },
      authors: [
        { author: A, number: null },
        { author: B, number: 0 },
      ],
    });
  });

  describe("a reply that breaks the Lens law is the endpoint's fault: UNKNOWN, never a decision", () => {
    const HEADS = sel(ledgerViewsAbi, "headsAt");
    type Head = { state: number; target: Hex };
    /** A client whose headsAt replies pass through `edit` ([status, basis, selectedIndex, heads]). */
    const lying = (edit: (out: unknown[]) => void) =>
      createEfs({
        rpcs: [fixture.rpcUrl],
        deployment,
        fetch: tamperedCalls((data, result) => {
          if (!data.startsWith(HEADS)) return null;
          decodeFunctionData({ abi: ledgerViewsAbi, data });
          const out = [
            ...(decodeFunctionResult({
              abi: ledgerViewsAbi,
              functionName: "headsAt",
              data: result,
            }) as unknown as readonly unknown[]),
          ];
          edit(out);
          return encodeFunctionResult({
            abi: ledgerViewsAbi,
            functionName: "headsAt",
            result: out as never,
          });
        }),
      });
    const refused = async (edit: (out: unknown[]) => void) => {
      const r = await tagAt(lying(edit), topic, thing(1), lens(A, B));
      expect(r).toMatchObject({ status: "UNKNOWN", reason: { code: "RPC_ERROR" } });
    };

    it("a yes that names another thing", async () => {
      await refused((out) => {
        out[3] = (out[3] as readonly Head[]).map((h) => ({ ...h, target: thing(9) }));
      });
    });

    it("one head fewer than the Lens has authors", async () => {
      await refused((out) => {
        out[3] = (out[3] as readonly Head[]).slice(0, 1);
      });
    });

    it("a selection that is not the first author with a stance", async () => {
      await refused((out) => {
        out[2] = 1; // Alice (index 0) has the first stance
      });
    });

    it("a head state the ledger never writes", async () => {
      await refused((out) => {
        out[3] = (out[3] as readonly Head[]).map((h, i) => (i === 1 ? { ...h, state: 9 } : h));
      });
    });
  });

  it("an empty Lens, a Lens over 64 authors, or a thing that is not 32 bytes, is MISUSE, as in the other tag reads", async () => {
    await expect(tagAt(efs, topic, thing(1), { lens: { principals: [] } })).rejects.toMatchObject({
      code: "MISUSE",
    });
    const many = Array.from(
      { length: 65 },
      (_, i) => `0x${(i + 1).toString(16).padStart(64, "0")}` as PrincipalId,
    );
    await expect(tagAt(efs, topic, thing(1), { lens: { principals: many } })).rejects.toMatchObject(
      { code: "MISUSE" },
    );
    await expect(tagAt(efs, topic, "0x1234" as Hex)).rejects.toMatchObject({ code: "MISUSE" });
  });

  describe("the thing as a target, as planTag takes it (dogfood G3)", () => {
    const refTopic = ["tagat-refs"];
    const carol = mnemonicToAccount(MN, { addressIndex: 610 });
    let C: PrincipalId;
    let file: FileRef;
    let revision: RevisionRef;
    /** A result without its basis and evidence: what the two forms must agree on. */
    const answer = (r: Awaited<ReturnType<typeof tagAt>>) => {
      const { basis: _b, evidence: _e, ...rest } = r as typeof r & { basis?: unknown };
      return rest;
    };

    beforeAll(async () => {
      const wc = await writer(carol);
      C = wc.principal;
      const made = (await planCreateFile(efs, wc, {
        folder: { kind: "home", address: carol.address.toLowerCase() as Address },
        name: "tag-at-target.txt",
        content: new TextEncoder().encode("tagged by its FileRef\n"),
      })) as { status: string; parts?: unknown[]; review?: { file: FileRef; revision: Hex } };
      await run(wc, Promise.resolve(made));
      file = made.review?.file as FileRef;
      revision = { kind: "revision", recordId: made.review?.revision as Hex, file: file.subject };
      await run(wc, planTag(efs, wc, { topic: refTopic, targets: [file], number: 3 }));
      await run(wc, planDeny(efs, wc, { topic: refTopic, targets: [revision], number: -2 }));
    }, 120_000);

    it("a FileRef and its subject id give the same answer", async () => {
      const byRef = await tagAt(efs, refTopic, file, lens(C));
      expect(byRef).toMatchObject({
        status: "PRESENT",
        thing: file.subject,
        applies: true,
        decider: { author: C, number: 3 },
      });
      expect(answer(byRef)).toEqual(answer(await tagAt(efs, refTopic, file.subject, lens(C))));
    });

    it("a RevisionRef and its record id give the same answer", async () => {
      const byRef = await tagAt(efs, refTopic, revision, lens(C));
      expect(byRef).toMatchObject({
        status: "PRESENT",
        applies: false,
        decider: { author: C, number: -2 },
      });
      expect(answer(byRef)).toEqual(answer(await tagAt(efs, refTopic, revision.recordId, lens(C))));
    });

    it("an address target and its padded address give the same answer", async () => {
      const byRef = await tagAt(efs, topic, { kind: "address", address: addr(1) }, lens(A, B));
      expect(byRef).toMatchObject({
        status: "PRESENT",
        applies: true,
        decider: { author: A, number: 5 },
      });
      expect(answer(byRef)).toEqual(answer(await tagAt(efs, topic, thing(1), lens(A, B))));
    });
  });

  it("not PRESENT is only ever UNKNOWN", async () => {
    const r = await tagAt(efs, topic, thing(1), lens(A, B));
    if (r.status !== "PRESENT") expectTypeOf(r.status).toEqualTypeOf<"UNKNOWN">();
  });
});
