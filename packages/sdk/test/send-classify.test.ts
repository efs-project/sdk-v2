// SPDX-License-Identifier: MIT
// "A node saw it" is AMBIGUOUS whatever the code (classifyWalletError, src/actions/send.ts; PM, 2026-12-04). NOT_SENT
// means the request was refused before signing, so the same save may be sent again. A node's "already known", "known
// transaction", "nonce too low" or "replacement transaction underpriced" means a node has seen this transaction, or
// one at its nonce, and a node can't see an unsigned request: the attempt may have gone out, and reconcile decides.
// A v1 SDK called MetaMask's -32603 "Internal JSON-RPC error" around "already known" a revert (nothing sent), which
// risks a second send of one save. The words are found in the error or anything nested in it (the insufficient-funds
// search: message, details, shortMessage, data, originalError, cause, error), whatever the top-level code; a NOT_SENT
// code with any other nested words stays NOT_SENT. They come before insufficient funds: an error that says both is
// RESPONSE_LOST, never a funds refusal the same plan may be sent again for.
import {
  BundleTooLargeError,
  InternalRpcError,
  InvalidParamsRpcError,
  RpcRequestError,
  UnauthorizedProviderError,
  UserRejectedRequestError,
} from "viem";
import { getTransactionError } from "viem/utils";
import { describe, expect, it } from "vitest";
import { classifyWalletError } from "../src/actions/send.ts";

const PHRASES = [
  "already known",
  "known transaction",
  "nonce too low",
  "replacement transaction underpriced",
] as const;

/** The reason every one of them gets: RESPONSE_LOST, after-reconcile, naming the node's words. */
const sawIt = (phrase: string) => ({
  ambiguous: {
    code: "RESPONSE_LOST",
    retry: "after-reconcile",
    detail: `a node answered "${phrase}": the transaction may already be out; checking whether the save went out`,
  },
});

const classify = (e: unknown) => classifyWalletError(e, "eth_sendTransaction", 400_000n);

/** A node's JSON-RPC error, as viem's HTTP transport raises it. */
const nodeError = (code: number, message: string) =>
  new RpcRequestError({ body: {}, url: "http://x", error: { code, message } });

describe("a node's words that it saw the transaction: AMBIGUOUS, never NOT_SENT", () => {
  it("MetaMask: -32603 Internal JSON-RPC error with the node's error in data, data.cause or data.originalError", () => {
    for (const p of PHRASES) {
      const shapes = [
        { code: -32603, message: "Internal JSON-RPC error.", data: { code: -32000, message: p } },
        { code: -32603, message: "Internal JSON-RPC error.", data: { cause: { message: p } } },
        {
          code: -32603,
          message: "Internal JSON-RPC error.",
          data: { originalError: { code: -32000, message: p } },
        },
      ];
      for (const e of shapes) expect(classify(e), JSON.stringify(e)).toEqual(sawIt(p));
    }
  });

  it("Rabby passing the node's error through: { code: -32000, message }, or a plain Error with no code", () => {
    for (const p of PHRASES) {
      expect(classify({ code: -32000, message: p }), p).toEqual(sawIt(p));
      expect(classify(new Error(p)), p).toEqual(sawIt(p));
    }
  });

  it("viem's own wrapping: InternalRpcError over the node's error, and sendTransaction's TransactionExecutionError", () => {
    for (const p of PHRASES) {
      const internal = new InternalRpcError(nodeError(-32000, p));
      expect(internal.code).toBe(-32000); // viem takes the node's code
      expect(classify(internal), p).toEqual(sawIt(p));
      // What viem's sendTransaction throws: "already known" and "nonce too low" become a NonceTooLowError whose own
      // message never says them; the node's words ride in `details` down the cause chain.
      const executed = getTransactionError(internal, { account: null });
      expect(executed.name).toBe("TransactionExecutionError");
      expect(executed.details).toBe(p);
      expect(classify(executed), p).toEqual(sawIt(p));
    }
    const nonce = getTransactionError(new InternalRpcError(nodeError(-32000, "nonce too low")), {
      account: null,
    });
    expect(nonce.cause.name).toBe("NonceTooLowError");
    expect(nonce.cause.shortMessage).not.toMatch(/nonce too low/i);
  });

  it("matched whatever the case, inside a longer message", () => {
    expect(classify({ code: -32000, message: "Known transaction: 0xabc" })).toEqual(
      sawIt("known transaction"),
    );
    expect(classify(new Error("ALREADY KNOWN"))).toEqual(sawIt("already known"));
    expect(classify({ code: -32000, message: "nonce too low: next nonce 5, tx nonce 4" })).toEqual(
      sawIt("nonce too low"),
    );
  });

  it("nested under a NOT_SENT code, the node's words win: AMBIGUOUS", () => {
    const notSentCodes = [4001, 4100, 4200, -32602, 5700, 5710, 5740, 5750, 5760];
    for (const code of notSentCodes)
      for (const p of PHRASES) {
        const shapes = [
          { code, message: "refused", data: { message: p } },
          { code, message: "refused", data: { originalError: { code: -32000, message: p } } },
          Object.assign(new Error("refused"), { code, cause: { details: p } }),
          { code, message: `the node said: ${p}` },
        ];
        for (const e of shapes) expect(classify(e), `${code} ${p}`).toEqual(sawIt(p));
      }
    // viem's own classes for three of them, carrying the node's words.
    for (const p of PHRASES) {
      const invalid = new InvalidParamsRpcError(nodeError(-32602, p));
      expect(invalid.code).toBe(-32602);
      expect(classify(invalid), p).toEqual(sawIt(p));
      const unauthorized = new UnauthorizedProviderError(new Error(p));
      expect(unauthorized.code).toBe(4100);
      expect(classify(unauthorized), p).toEqual(sawIt(p));
      const tooLarge = new BundleTooLargeError(new Error(p));
      expect(tooLarge.code).toBe(5740);
      expect(classifyWalletError(tooLarge, "wallet_sendCalls"), p).toEqual(sawIt(p));
    }
  });

  it("a NOT_SENT code with other nested words stays NOT_SENT", () => {
    const other = "invalid argument 0: json: cannot unmarshal hex string without 0x prefix";
    const cases = [
      [4001, "USER_REJECTED"],
      [4100, "WALLET_UNAUTHORIZED"],
      [4200, "WALLET_UNSUPPORTED"],
      [-32602, "WALLET_INVALID_PARAMS"],
      [5700, "WALLET_UNSUPPORTED"],
      [5710, "WALLET_UNSUPPORTED"],
      [5740, "LIMIT_EXCEEDED"],
      [5750, "USER_REJECTED"],
      [5760, "WALLET_UNSUPPORTED"],
    ] as const;
    for (const [code, named] of cases) {
      const shapes = [
        { code, message: "refused", data: { message: other } },
        { code, message: "refused", data: { originalError: { code: -32000, message: other } } },
        Object.assign(new Error("refused"), { code, cause: { details: other } }),
        // whole words only: "unknown transaction" is not "known transaction"
        { code, message: "unknown transaction type; nonce must be set" },
      ];
      for (const e of shapes)
        expect(classify(e), String(code)).toMatchObject({ notSent: { code: named } });
    }
    expect(classify(new InvalidParamsRpcError(nodeError(-32602, other)))).toMatchObject({
      notSent: { code: "WALLET_INVALID_PARAMS" },
    });
    expect(
      classifyWalletError(new BundleTooLargeError(new Error("too many calls")), "wallet_sendCalls"),
    ).toMatchObject({ notSent: { code: "LIMIT_EXCEEDED" } });
  });

  it("the node's words outrank insufficient funds: never a funds refusal the same plan may be sent again for", () => {
    // A wallet that tried two endpoints can report both answers. One node holding the transaction means it may be
    // out: RESPONSE_LOST, so the attempt is not fundsResendable and nothing goes out twice (the ledger nonce would
    // still admit at most one, but a second broadcast would only revert and cost its gas).
    for (const p of PHRASES) {
      const both = [
        {
          code: -32603,
          message: "Internal JSON-RPC error.",
          data: { message: `insufficient funds for gas * price + value; ${p}` },
        },
        {
          code: -32000,
          message: "insufficient funds for gas * price + value",
          data: { message: p },
        },
        Object.assign(new Error("insufficient funds"), { cause: { details: p } }),
      ];
      for (const e of both) expect(classify(e), p).toEqual(sawIt(p));
    }
    // Insufficient funds alone keeps its own handling.
    expect(
      classify({
        code: -32603,
        message: "Internal JSON-RPC error.",
        data: { message: "insufficient funds for gas * price + value" },
      }),
    ).toMatchObject({ ambiguous: { code: "INSUFFICIENT_FUNDS" } });
  });

  it("the request viem echoes into an error (URL, body, hex calldata) never reads as the node's words", () => {
    // Every phrase has a space; hex calldata and a URL can't carry one, and our requests carry no free text.
    const rejected = new UserRejectedRequestError(
      new RpcRequestError({
        body: {
          method: "eth_sendTransaction",
          params: [{ from: "0x1", to: "0x2", data: "0xa1ead7c0ffee", gas: "0x5208" }],
        },
        url: "https://rpc.example/already-known/nonce-too-low?key=known_transaction",
        error: { code: 4001, message: "User rejected the request." },
      }),
    );
    expect(rejected.code).toBe(4001);
    expect(rejected.message).toContain("already-known");
    expect(classify(rejected)).toMatchObject({ notSent: { code: "USER_REJECTED" } });
  });
});
