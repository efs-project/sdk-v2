// SPDX-License-Identifier: MIT
/**
 * One rule, used by every folder-mark writer and the cascade: a yes is the author's folder mark of a child only when
 * it points at the child's own record (folder-marks.md §5.2; PM ruling, 2026-12-10). The reader (§5.8) hides any
 * other yes, so the writers treat one as not marked and the cascade stops at it (NOT_A_MARK).
 *
 * @internal
 */
import { type Hex, lower } from "../core/hex.js";
import { FILES } from "../generated/constants.js";
import { headState } from "../protocol/status.js";

/** Whether a raw head (state, target kind, target) is a yes pointing at `child`'s record. */
export function isMarkOf(
  head: { state: number; targetKind: number; target: Hex },
  child: Hex,
): boolean {
  return (
    headState(head.state) === "BOUND" &&
    Number(head.targetKind) === FILES.targetKind.RECORD &&
    lower(head.target) === lower(child)
  );
}
