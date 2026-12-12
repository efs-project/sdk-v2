// SPDX-License-Identifier: MIT
// For endpoint doubles: the answer an endpoint that holds the block gives to the pin guard's eth_getBlockByHash
// (chain/basis.ts sendAt), the block asked for at `number`. Test-only.

/** eth_getBlockByHash(hash, false) answered as a node that holds block `hash` at `number`. */
export const held = (params: readonly unknown[], number: bigint | number) => ({
  number: `0x${BigInt(number).toString(16)}`,
  hash: String(params[0]).toLowerCase(),
  timestamp: "0x1",
});
