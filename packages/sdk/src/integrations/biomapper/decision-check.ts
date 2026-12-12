// SPDX-License-Identifier: MIT
// A poll proposal can exist before its text records. Adoption may publish those; applying it may not.
import { type Basis, onEndpoint, type Step } from "../../chain/pool.js";
import type { Efs } from "../../client.js";
import { type CallOpts, type Reason, reason } from "../../core/errors.js";
import { type Hex, ZERO_WORD } from "../../core/hex.js";
import type { Evidence } from "../../deployment/pin.js";
import { typeName } from "../../files/bytes.js";
import { ledgerAbi, ledgerReadsAbi } from "../../generated/abis.js";
import { chainStatus } from "../../protocol/status.js";
import type { PollSelection } from "../../tags/decided.js";
import { callsIn } from "../../tags/filenames.js";
import { badReply, callOf, decoded } from "../../tags/plan.js";
import { effectMatches, type PollFile2, pollTypesOf, valueWords } from "./poll.js";

type Checked = { evidence: Evidence; problem?: Reason };

/** @internal Check the selected position and every candidate, including losers, before counting or adoption. */
export async function checkDecision(
  efs: Efs,
  file: PollFile2,
  basis: Basis,
  selection: PollSelection | undefined,
  mode: "adopt" | "apply",
  o: CallOpts,
): Promise<Checked> {
  const d = efs.deployment;
  const none: Evidence = { attempts: [], requests: 0 };
  if (selection) {
    const match = effectMatches(file, {
      realm: d.realmId,
      subject: selection.subject.id,
      key: selection.key,
      below: selection.up > 0,
    });
    if (match !== true || file.effect.subject.kind !== selection.subject.kind)
      return {
        evidence: none,
        problem: reason(
          "POLL_DOES_NOT_DECIDE_THIS",
          "never",
          match === true ? "the poll decides another subject kind" : match.why,
        ),
      };
  }
  const types = pollTypesOf(d);

  const targets = file.choices.flatMap(({ value }, i) => {
    // parsePoll already proves each address is a nonzero 20-byte address. Texts missing at adoption
    // are handled by pointerPlan in its own batch (publish, or refuse TEXT_NOT_PUBLISHED).
    if (value.kind === "address" || (mode === "adopt" && value.kind === "text")) return [];
    const id = valueWords(value, types);
    const call =
      value.kind === "file"
        ? callOf(d.ledger, ledgerAbi, "subjectCreatedAt", [id])
        : callOf(d.readers.ledgerReads, ledgerReadsAbi, "recordHeader", [d.ledger, id]);
    return [{ i, kind: value.kind, call }];
  });
  if (!targets.length) return { evidence: none };
  let requests = 0;
  const r = await onEndpoint(
    efs._internal.pool,
    async (s): Promise<Step<string | null>> => {
      requests += targets.length;
      const replies = await callsIn(
        s,
        basis,
        targets.map((t) => t.call),
      );
      for (const [n, { i, kind }] of targets.entries()) {
        const invalid = {
          ok: true as const,
          value: `choice ${i} does not name an existing ${kind}`,
        };
        if (kind === "file") {
          const created = decoded<bigint>(ledgerAbi, "subjectCreatedAt", replies[n]);
          if (!created.ok) return created;
          if (created.value === 0n) return invalid;
          continue;
        }
        const h = decoded<[number, { typeId: Hex; firstAdmission: bigint }]>(
          ledgerReadsAbi,
          "recordHeader",
          replies[n],
        );
        if (!h.ok) return h;
        const [status, header] = h.value;
        if (chainStatus(status) === "ABSENT_PROVEN") return invalid;
        if (
          chainStatus(status) !== "PRESENT" ||
          header.firstAdmission === 0n ||
          header.typeId === ZERO_WORD
        )
          return badReply("recordHeader (poll choice)");
        const type = typeName(efs, header.typeId);
        if (kind === "revision" && type !== "files-root/1" && type !== "files-child/1")
          return invalid;
        if (kind === "text" && type !== "text/1") return invalid;
      }
      return { ok: true, value: null };
    },
    o,
  );
  const evidence = { attempts: r.attempts, requests };
  if (!r.ok) return { evidence, problem: r.reason };
  return r.value === null
    ? { evidence }
    : { evidence, problem: reason("INVALID", "never", r.value) };
}
