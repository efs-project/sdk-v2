// SPDX-License-Identifier: MIT
// A planner's writer for tests that pass a plain `{ principal, guard? }`: planners call discardAdvisory for their
// PLANNED answer (docs/design/discarded-attempt-advisory.md), and an EfsWriter has it. This one reads no journal and
// answers NONE for a fixed test lock.
import { advisoryFrom, type DiscardAdvisory } from "../src/actions/advisory.ts";

/** The NONE advisory every planner() writer answers. */
export const NO_DISCARDS: DiscardAdvisory = advisoryFrom("efs:test", [], []);

/** `w`, with a discardAdvisory that answers NONE. */
export const planner = <T extends object>(
  w: T,
): T & { discardAdvisory(): Promise<DiscardAdvisory> } => ({
  ...w,
  discardAdvisory: async () => NO_DISCARDS,
});
