// SPDX-License-Identifier: MIT
// One transfer budget per operation (issue 99's design): a meter made once at the operation's entry and passed by
// reference to every body loop under it, so a retry, a redirect or a fallback never gets a fresh allowance. It counts
// decoded bytes observed (what `reader.read()` yields after Content-Encoding is decoded), never wire bytes, which the
// SDK cannot see. In this draft only acquireFile uses it; the buffered reads are unchanged.
import { EfsFault } from "../core/errors.js";

/** @internal */
export interface TransferMeter {
  /** The budget the operation was given. */
  readonly budget: bigint;
  /** Decoded bytes charged so far, failed and partial attempts included. */
  readonly spent: bigint;
  /** Whether what is left covers an attempt's whole known cost (a file's size). */
  canStart(cost: bigint): boolean;
  /**
   * Charge one observed chunk, the one that crosses the budget included. False when the meter is now past its
   * budget: the caller cancels the reader at once.
   */
  charge(n: bigint): boolean;
}

/**
 * @internal A meter for one operation, made per call (two calls that share one options object get two meters). The
 * budget is a non-negative bigint, else MISUSE: zero is allowed (only a zero-cost attempt can start).
 */
export function transferMeter(budget: bigint): TransferMeter {
  if (typeof budget !== "bigint" || budget < 0n)
    throw new EfsFault("MISUSE", "transferBudget is a non-negative bigint (decoded bytes)");
  let spent = 0n;
  const nonNegative = (n: bigint, what: string): void => {
    if (typeof n !== "bigint" || n < 0n)
      throw new EfsFault("INVARIANT", `${what} is a non-negative bigint`);
  };
  return {
    budget,
    get spent() {
      return spent;
    },
    canStart(cost) {
      nonNegative(cost, "an attempt's cost");
      return budget - spent >= cost;
    },
    charge(n) {
      nonNegative(n, "a charge");
      spent += n;
      return spent <= budget;
    },
  };
}
