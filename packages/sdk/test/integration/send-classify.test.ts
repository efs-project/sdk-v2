// SPDX-License-Identifier: MIT
// A local account's broadcast that a node answers "already known" or "nonce too low" (src/actions/send.ts, the
// local-account path): the node has seen the signed transaction, so the send is AMBIGUOUS (reconcile decides), never
// NOT_SENT, and the attempt is not one the same plan may be sent again for (fundsResendable is for funds refusals
// only). The transaction really reaches the fixture node; only the node's answer is rewritten
// (test/integration/tamper.ts rewrittenReplies). An answer that also says "insufficient funds" is the same. Accounts
// 110, 111 and 113 of anvil's public development mnemonic.
import { readFileSync } from "node:fs";
import { keccak256, toHex } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { describe, expect, inject, it } from "vitest";
import { createWriter, memoryJournal } from "../../src/actions/index.ts";
import { fundsResendable } from "../../src/actions/send.ts";
import { createEfs, type Efs } from "../../src/client.ts";
import { encode } from "../../src/content/codec.ts";
import { type Hex, ZERO_WORD } from "../../src/core/hex.ts";
import { ACTION } from "../../src/generated/constants.ts";
import { rewrittenReplies } from "./tamper.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8"));
const MNEMONIC = "test test test test test test test test test test test junk";

async function rpc(method: string, params: unknown[] = []): Promise<unknown> {
  const res = await fetch(fixture.rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const j = (await res.json()) as { result?: unknown; error?: { message: string } };
  if (j.error) throw new Error(j.error.message);
  return j.result;
}

let seed = 0;
function chunkPart(e: Efs) {
  const b = encode.chunk(new Uint8Array(48).fill(++seed).map((x, i) => x ^ i));
  return {
    actions: [
      {
        kind: ACTION.PUBLISH,
        typeId: (e.deployment.typeIds as Record<string, Hex>)["files-bytes/1"] as Hex,
        bodyHashOrRecordId: keccak256(b),
        purpose: ZERO_WORD,
        subject: ZERO_WORD,
        role: ZERO_WORD,
        target: ZERO_WORD,
        expectedRevision: 0n,
        saltOrStrength: ZERO_WORD,
      },
    ],
    bodies: [`0x${Buffer.from(b).toString("hex")}` as Hex],
    effects: [{ code: "test.send-classify", args: {} }],
  };
}

/** A client whose node broadcasts each signed transaction and then answers it with `message` (-32000). */
function answering(message: string) {
  const raw: string[] = [];
  const efs = createEfs({
    rpcs: [fixture.rpcUrl],
    deployment,
    fetch: rewrittenReplies((method, params) => {
      if (method !== "eth_sendRawTransaction") return undefined;
      raw.push(String(params[0]));
      return { error: { code: -32000, message } };
    }),
  });
  return { efs, raw };
}

describe("a node that saw the local account's transaction", () => {
  for (const [index, message] of [
    [110, "already known"],
    [111, "nonce too low"],
    // Both answers in one (a node, or a wallet's endpoints, reporting two): the node's words come first, so the
    // attempt is never a funds refusal the same plan may be sent again for.
    [113, "insufficient funds for gas * price + value; already known"],
  ] as const)
    it(`"${message}": AMBIGUOUS after-reconcile, the attempt in flight and not sent again`, async () => {
      const me = mnemonicToAccount(MNEMONIC, { addressIndex: index });
      await rpc("anvil_setBalance", [me.address, toHex(10n ** 24n)]);
      const { efs, raw } = answering(message);
      const journal = memoryJournal();
      const writer = await createWriter(efs, {
        authorizer: { kind: "local", profile: "direct", account: me },
        journal,
      });
      const planned = await writer.planActions(chunkPart(efs));
      if (planned.status !== "PLANNED") throw new Error(planned.status);

      const sent = await writer.send(planned.plan);
      expect(sent).toMatchObject({
        status: "AMBIGUOUS",
        reason: { code: "RESPONSE_LOST", retry: "after-reconcile" },
      });
      expect(sent.status === "AMBIGUOUS" && sent.reason.detail).toContain(message);
      expect(raw).toHaveLength(1);

      const attempt = await journal.get(planned.plan.id);
      expect(attempt?.stage).toBe("SUBMISSION_POSSIBLE");
      expect(attempt && fundsResendable(attempt)).toBe(false);
      // The node did see it: the signed transaction is the one it holds.
      expect(attempt?.txHash).toBe(keccak256(raw[0] as Hex));
      expect(await rpc("eth_getTransactionByHash", [attempt?.txHash])).not.toBeNull();

      // Never sent twice: the same plan again is ALREADY_ATTEMPTED, and nothing reaches the node.
      const again = await writer.send(planned.plan);
      expect(again).toMatchObject({ status: "AMBIGUOUS", reason: { code: "ALREADY_ATTEMPTED" } });
      expect(raw).toHaveLength(1);
    });
});
