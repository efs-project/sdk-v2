// SPDX-License-Identifier: MIT
// Adopt a revision (PM 2026-12-06): make an existing revision of a file your version of it, publishing nothing: one
// BIND(HEAD, file, 0 → revision) with a compare-and-swap on your own HEAD binding. The revision may be anyone's (another
// author's, or an earlier one of your own: going back), current or not.
//
// The kernel admits the bind when the target record exists; the files validator's HEAD law admits it when that record
// is a files-root/1 or files-child/1 whose file word is this file. It never asks who published the revision, so no
// protocol change is needed. Planning checks both before anything is signed (NOT_A_REVISION), reading the revision as
// openFile does (its publisher too) at the same block as your HEAD, and never touches the wallet.
//
// After it lands, views through your HEAD read `author` = you (your HEAD decided) and `revisionPublisher` = whoever
// first published the revision.

import { decodeFunctionResult, encodeFunctionData } from "viem";
import type { DiscardAdvisory, PlannerWriter } from "../actions/advisory.js";
import type { GuardHead } from "../actions/guard.js";
import type { SequencePartInput } from "../actions/sequence.js";
import { batchGasOf, type GasModel, splitPublications } from "../actions/split.js";
import type { EffectView } from "../actions/types.js";
import { callsAt } from "../chain/basis.js";
import { type Basis, onEndpoint } from "../chain/pool.js";
import { checkLensSize, type Efs, type LensInput, lensArg, plannerAuthors } from "../client.js";
import { type CallOpts, EfsFault, type Reason, reason } from "../core/errors.js";
import {
  type Hex,
  isWord,
  lower,
  type PrincipalId,
  type RecordId,
  type SubjectId,
  ZERO_WORD,
} from "../core/hex.js";
import { ledgerViewsAbi } from "../generated/abis.js";
import { ACTION, PURPOSES } from "../generated/constants.js";
import { positionKey } from "../protocol/keys.js";
import { chainStatus, headConsistent, headState, neverBoundHead } from "../protocol/status.js";
import { type Ctx, type FileRef, type RevisionRef, resolveRevision } from "./bytes.js";
import {
  consistentSnapshot,
  decodeHeadSnapshots,
  guardHead,
  guardingOf,
  headSnapshotsCall,
  partGuardOf,
  writtenTerm,
} from "./guardheads.js";
import { blank, checkedGasSetup } from "./plan.js";
import { fileRefOf } from "./refs.js";

export interface AdoptRevisionInput {
  file: FileRef;
  /**
   * The revision to make your version: a record id, as a fileVersions row's `revision`, a revisionHistory entry's or
   * an OpenedFile's `revision` gives it. It must be a revision of `file` (else NOT_A_REVISION).
   */
  revision: RecordId;
  /**
   * The Lens the review's `visibleInLens` is worked out for: the one the view showing the file uses. Default: the
   * client's default Lens. It never changes what is planned.
   */
  lens?: LensInput;
}

export interface AdoptRevisionOpts extends CallOpts {
  /** As EditFileOpts.gasModel. */
  gasModel?: GasModel;
  /** As EditFileOpts.txGasCap. */
  txGasCap?: bigint;
  /** As EditFileOpts.headroom. */
  headroom?: number;
  /** The part's deadline, in seconds from the block it is planned at (default 15 minutes). */
  deadlineSeconds?: number;
}

/** What the review dialog shows. The part's `files.adopt` effect carries the same facts, for a resumed save. */
export interface AdoptReview {
  kind: "efs.adoptReview";
  file: SubjectId;
  /** The revision your HEAD will name. */
  revision: RecordId;
  /**
   * Who first published that revision (OpenedFile.revisionPublisher), read at the plan's block. Equal to `author` when
   * you go back to a revision of your own.
   */
  revisionPublisher: PrincipalId;
  /** The principal adopting it: the writer's. Views through this principal then read `author` = this principal. */
  author: PrincipalId;
  /** The HEAD bind's expectedRevision: your binding's revision now (0: your first HEAD on this file). */
  expectedRevision: bigint;
  /** The revision your HEAD shows now; null when it shows none (never bound, hidden, or taken back). */
  previous: RecordId | null;
  /** The model's estimate per part (one part; planning only: eth_estimateGas decides before the send). */
  gas: { perPart: readonly number[]; schedule: string };
  /**
   * True when the save carries the read-set guard on your HEAD (the writer guards, on a Realm with the guard): the chain
   * refuses it (E_READSET_STALE) if your HEAD's state, revision or target moved since planning. The CAS
   * (expectedRevision) covers its revision either way.
   */
  chainChecked: boolean;
  /**
   * Whether the Lens will show this revision once it lands: the Lens includes you, and no author before you in it has
   * bound or hidden this file's HEAD. False: the save still succeeds, but that view keeps showing the other one.
   * Advisory: read at planning and never guarded (only your own HEAD is), so a Lens author who states this HEAD
   * before the save lands can change it. What is written never depends on it.
   */
  visibleInLens: boolean;
}

export type AdoptPlanResult =
  | {
      kind: "efs.adoptPlan";
      status: "PLANNED";
      parts: SequencePartInput[];
      review: AdoptReview;
      basis: Basis;
      /**
       * This journal's discarded-attempt advisory for the writer's account, read last (writer.discardAdvisory): outside
       * the parts, which no advisory changes. Show its line above the save while `active` is not empty, and hand it to
       * runSequence as `reviewedAdvisory`.
       */
      advisory: DiscardAdvisory;
    }
  /** Your HEAD already names this revision: nothing to save. `head` is it. */
  | { kind: "efs.adoptPlan"; status: "UNCHANGED"; head: RevisionRef; basis: Basis }
  /**
   * Refused before signing: no record has this id at the plan's block, or it is not a revision of this file (another
   * file's, or not a file revision at all), or one this SDK cannot open (`reason` says which). The ledger would refuse
   * the first two too.
   */
  | { kind: "efs.adoptPlan"; status: "NOT_A_REVISION"; reason: Reason; basis: Basis }
  /** The chain could not be read (or answered something this SDK does not accept): nothing was decided. */
  | { kind: "efs.adoptPlan"; status: "UNKNOWN"; reason: Reason; basis?: Basis };

type RawHead = {
  state: number;
  revision: bigint;
  admission: bigint;
  targetKind: number;
  prevAdmission: bigint;
  bindingOrdinal: bigint;
  target: Hex;
};

/**
 * Plan making `revision` your version of `file` (one BIND of your HEAD, nothing published), for writer.runSequence.
 * Reads the chain at one basis; never asks the wallet anything (only `writer.principal` is used).
 */
export async function planAdoptRevision(
  efs: Efs,
  writer: PlannerWriter,
  input: AdoptRevisionInput,
  o: AdoptRevisionOpts = {},
): Promise<AdoptPlanResult> {
  const file = fileRefOf(input?.file, "file");
  if (!isWord(input.revision))
    throw new EfsFault(
      "MISUSE",
      "revision is a record id (32 bytes of hex), e.g. a fileVersions row's revision",
    );
  const revision = lower(input.revision) as RecordId;
  const me = lower(writer.principal) as PrincipalId;
  const lens = lensArg(efs, input.lens);
  // A write stands on the Lens's listed authors only: the token is skipped, the token alone is MISUSE (PM ruling 1).
  const lensList = plannerAuthors(lens, "planAdoptRevision");
  checkLensSize(efs, lensList.length);
  const d = efs.deployment;

  const g = await checkedGasSetup(efs, o);
  if (!g.ok) return { kind: "efs.adoptPlan", status: "UNKNOWN", reason: g.reason };
  const gas = g.gas;
  const pin = await efs.at("latest", o);
  if (pin.status !== "VERIFIED")
    return {
      kind: "efs.adoptPlan",
      status: "UNKNOWN",
      reason: pin.status === "UNKNOWN" ? pin.reason : reason("NOT_VERIFIED_DEPLOYMENT", "never"),
    };
  const basis = pin.basis;
  // Whether this writer guards: the Realm's capabilities as the chain gave them at this pin (never the document's).
  const guard = guardingOf(writer, pin.live);
  if (!guard.ok) return { kind: "efs.adoptPlan", status: "UNKNOWN", reason: guard.reason };
  const ctx: Ctx = { efs, requests: 0 };
  const position = lower(positionKey(PURPOSES.head, file, ZERO_WORD));
  // Your HEAD, and (for visibleInLens only) every Lens author before you: they decide the view before you do.
  const at = lensList.indexOf(me);
  const read: PrincipalId[] = at >= 0 ? lensList.slice(0, at + 1) : [me];

  type Seen =
    | { kind: "not"; reason: Reason }
    | { kind: "refused"; reason: Reason }
    | {
        kind: "ok";
        publisher: PrincipalId;
        mine: RawHead;
        visible: boolean;
        guardHeads: GuardHead[];
      };
  const r = await onEndpoint<Seen>(
    efs._internal.pool,
    async (s) => {
      // The revision, as openFile reads it: the HEAD law (a revision of this file) and who published it.
      const rev = await resolveRevision(ctx, s, basis, revision, file, me);
      if (!rev.ok) return rev;
      const rv = rev.value;
      if (rv.status === "ABSENT_PROVEN")
        return {
          ok: true,
          value: {
            kind: "not",
            reason: reason(
              "NOT_YET_DECIDABLE",
              "after-replan",
              "no record has this id at the plan's block",
            ),
          },
        };
      if (rv.status === "INVALID")
        return {
          ok: true,
          value: {
            kind: "not",
            reason:
              rv.reason ?? reason("UNSUPPORTED_PROFILE", "never", "not a revision of this file"),
          },
        };
      if (rv.status !== "PRESENT")
        return {
          ok: true,
          value: {
            kind: "refused",
            reason:
              rv.reason ??
              reason("NOT_YET_DECIDABLE", "transient", `the revision reads ${rv.status}`),
          },
        };
      ctx.requests += guard.on ? 2 : 1;
      const [hd, snap] = await callsAt(s, basis, [
        {
          to: d.readers.ledgerViews,
          data: encodeFunctionData({
            abi: ledgerViewsAbi,
            functionName: "headsAt",
            args: [d.ledger, read, position],
          }),
        },
        ...(guard.on ? [headSnapshotsCall(d, [me], [position])] : []),
      ]);
      const fault = (what: string) => ({
        ok: false as const,
        retryElsewhere: true,
        reason: reason("RPC_ERROR", "transient", what),
      });
      if (!hd?.ok)
        return {
          ok: false,
          retryElsewhere: true,
          reason: hd ? hd.reason : reason("RPC_UNAVAILABLE", "transient"),
        };
      let status: number;
      let all: readonly RawHead[];
      try {
        [status, , , all] = decodeFunctionResult({
          abi: ledgerViewsAbi,
          functionName: "headsAt",
          data: hd.result as Hex,
        }) as unknown as [number, RawHead, number, RawHead[]];
      } catch {
        return fault("headsAt did not decode");
      }
      const st = chainStatus(status);
      if (st !== "PRESENT" && st !== "MASKED" && st !== "ABSENT_PROVEN")
        return fault(`headsAt reads ${st}`);
      if (all.length !== read.length) return fault("headsAt (one head per principal asked)");
      if (all.some((h) => !headConsistent(h.state, h.revision)))
        return fault("headsAt (a state its revision contradicts)");
      if (all.some((h) => headState(h.state) === "UNRECOGNIZED"))
        return fault("headsAt (a head state this SDK does not know)");
      const mine = all[all.length - 1] as RawHead;
      const guardHeads: GuardHead[] = [];
      if (guard.on) {
        const sn = decodeHeadSnapshots(snap, 1);
        if (!sn.ok) return sn;
        const v = consistentSnapshot(
          mine,
          PURPOSES.head,
          ZERO_WORD,
          sn.value.snapshots[0] as Hex,
          sn.value.targets[0] as Hex,
        );
        if (!v.ok) return v;
        guardHeads.push(guardHead(me, position, v.value, writtenTerm(ACTION.BIND, mine)));
      }
      // The Lens shows your HEAD when you are in it and every author before you is unset or has taken theirs back.
      const visible =
        at >= 0 &&
        all.slice(0, at).every((h) => {
          const x = headState(h.state);
          return x === "UNSET" || x === "RELEASED";
        });
      return {
        ok: true,
        value: { kind: "ok", publisher: rv.file.revisionPublisher, mine, visible, guardHeads },
      };
    },
    o,
  );
  if (!r.ok) return { kind: "efs.adoptPlan", status: "UNKNOWN", reason: r.reason, basis };
  const seen = r.value;
  if (seen.kind === "not")
    return { kind: "efs.adoptPlan", status: "NOT_A_REVISION", reason: seen.reason, basis };
  if (seen.kind === "refused")
    return { kind: "efs.adoptPlan", status: "UNKNOWN", reason: seen.reason, basis };

  const before = headState(seen.mine.state);
  const shown = before === "BOUND" ? (lower(seen.mine.target) as RecordId) : null;
  if (shown === revision)
    return {
      kind: "efs.adoptPlan",
      status: "UNCHANGED",
      head: { kind: "revision", recordId: revision, file },
      basis,
    };
  const expectedRevision = BigInt(seen.mine.revision);
  const split = splitPublications(
    [
      {
        action: {
          ...blank,
          kind: ACTION.BIND,
          purpose: PURPOSES.head,
          subject: file,
          role: ZERO_WORD,
          target: revision,
          expectedRevision,
        },
        body: "0x",
        group: 1,
        // A first statement only when you never stated this file's HEAD (the kernel's floor charges it fresh slots).
        firstStatement: before === "UNSET",
        // your HEAD by its state, as an edit's (gas/model.json laterRows.rule)
        bindRow:
          before === "UNSET"
            ? "bindHeadFresh"
            : before === "BOUND"
              ? "bindHeadRebind"
              : neverBoundHead(seen.mine)
                ? "bindHeadAfterNo"
                : "restoreHead",
        ...(seen.guardHeads.length ? { guard: seen.guardHeads } : {}),
      },
    ],
    {
      model: gas.model,
      limits: d.limits,
      txGasCap: gas.txGasCap,
      headroom: gas.headroom,
      ...(gas.blockGasLimit !== undefined ? { blockGasLimit: gas.blockGasLimit } : {}),
      typeNames: gas.typeNames,
      // priced as the principal's first publication ever: planning does not read the nonce (as an edit)
      firstWrite: true,
    },
  );
  // One BIND always fits one transaction; a model that says otherwise is refused, never sent.
  if (!split.ok) return { kind: "efs.adoptPlan", status: "UNKNOWN", reason: split.reason, basis };
  if (split.parts.length !== 1)
    throw new EfsFault("INVARIANT", "an adopt is one BIND: it splits into exactly one part");
  const review: AdoptReview = {
    kind: "efs.adoptReview",
    file,
    revision,
    revisionPublisher: seen.publisher,
    author: me,
    expectedRevision,
    previous: shown,
    gas: { perPart: split.parts.map((p) => p.gas), schedule: gas.model.schedule },
    chainChecked: seen.guardHeads.length > 0,
    visibleInLens: seen.visible,
  };
  const parts = split.parts.map(
    (p): SequencePartInput => ({
      actions: p.actions.map((a) => a.action),
      bodies: p.actions.map((a) => a.body),
      effects: [adoptEffect(review)],
      ...(o.deadlineSeconds !== undefined ? { deadlineSeconds: o.deadlineSeconds } : {}),
      ...(partGuardOf(p.actions).length ? { guard: partGuardOf(p.actions) } : {}),
      ...batchGasOf(p),
    }),
  );
  return {
    kind: "efs.adoptPlan",
    status: "PLANNED",
    parts,
    review,
    basis,
    advisory: await writer.discardAdvisory(),
  };
}

/** `files.adopt`: your HEAD on the file moves to the revision (nothing is published). */
function adoptEffect(r: AdoptReview): EffectView {
  const own = r.revisionPublisher === r.author;
  return {
    code: "files.adopt",
    args: {
      file: r.file,
      revision: r.revision,
      revisionPublisher: r.revisionPublisher,
      author: r.author,
      ...(r.previous ? { previous: r.previous } : {}),
      part: "1",
      parts: "1",
      stage: "finish",
    },
    text: own
      ? `Go back to your earlier version of ${r.file}`
      : `Use ${r.revisionPublisher}'s version of ${r.file} as yours`,
  };
}
