// SPDX-License-Identifier: MIT
// Correlate RPC transaction data before the CLI uses it as evidence for a receipt.
const ZERO = `0x${"0".repeat(64)}`;
export const isWord = (x) => typeof x === "string" && /^0x[0-9a-fA-F]{64}$/.test(x);
export const isTxHash = (x) => isWord(x) && x !== ZERO;
export const sameWord = (a, b) => isWord(a) && isWord(b) && a.toLowerCase() === b.toLowerCase();

/** Requires a transaction hash and mined block hash; `blockHash` is from the correlated receipt. */
export function transactionIdentityProblems(tx, txHash, blockHash) {
  const problems = [];
  for (const [key, valid, expected] of [
    ["hash", isTxHash, txHash],
    ["blockHash", isWord, blockHash],
  ]) {
    const value = tx[key];
    if (value === undefined) problems.push(`tx.${key} absent`);
    else if (value === null) problems.push(`tx.${key} null`);
    else if (!valid(value)) problems.push(`tx.${key} mistyped (${JSON.stringify(value)})`);
    else if (!sameWord(value, expected)) problems.push(`tx.${key} ${value} is not ${expected}`);
  }
  return problems;
}
