// SPDX-License-Identifier: MIT
// A save split into several publications, made resumable. The sequence record (efs-sdk-sequence/1) holds every
// part's inputs and, once planned, its plan id, so a reload after part 2 of 5 continues with parts 3–5.
//
//   - Settling a sequence never needs the wallet: every in-flight part is decided from the ledger (reconcile).
//   - Atomic EIP-5792 wallets get consecutive remaining parts in one wallet_sendCalls request (one approval) while
//     their summed gas fits one transaction (never on a fixed-fee chain: EIP-5792 calls carry no fee fields, see
//     mayBatch), since an atomic batch may run as a single transaction: only a batch's
//     parts are planned ahead with consecutive native nonces. A failed batch lowers the save's batchMax, so the
//     same batch is never sent again. Everything else is just in time: a part is planned right before it is sent,
//     and sent only after the previous part committed, so a nonce gap cannot happen.
//   - The only success is COMPLETE. PARTIAL means some parts committed and the save stopped; the parts already on
//     chain stay there whatever happens next (an abandoned upload leaves chunks that never appear as a file).
import { keccak256 } from "viem";
import { getBlock } from "../chain/basis.js";
import { onEndpoint } from "../chain/pool.js";
import type { Efs } from "../client.js";
import {
  type CallOpts,
  EfsFault,
  type Reason,
  type RevertInfo,
  reason,
  type SequenceFault,
} from "../core/errors.js";
import { type Address, type Hex, isTransactionHash, isWord, lower } from "../core/hex.js";
import { toJson } from "../core/json.js";
import { clone, setTimer, utf8Encode } from "../core/platform.js";
import { checkReviewed, type DiscardAdvisory, readAdvisory } from "./advisory.js";
import { changeAttempt, type LockBudget, lockBudget, sameRecord } from "./attempt-write.js";
import { type BatchSendResult, mayBatch, sendPlansAsBatch, waitForBatch } from "./batch.js";
import { EMPTY_GUARD, encodeGuard } from "./guard.js";
import {
  type AttemptRecord,
  type AttemptStage,
  atomicWrites,
  DISCARD_WORDS,
  isDiscarded,
  isLockKey,
  isOpenSequence,
  type Journal,
  journalScope,
  lockKey,
  notExclusive,
  notExclusiveReason,
  type PartUnit,
  plausibleBlock,
  type ReceiptSeen,
  type SequenceEffect,
  type SequencePart,
  type SequenceRecord,
  type SequenceState,
  scopedJournal,
  sequenceLockKey,
  storedNotices,
  withOwnerLock,
  wrapping,
} from "./journal.js";
import { lookupOf, recordLock } from "./lookup.js";
import { checkWalkVersion, resolveMarkGuard } from "./mark-guard.js";
import { actionsHash, type PlanInput } from "./plan.js";
import { noteReceipt, readReceipts, waitForReceipt } from "./receipt.js";
import { reconcileAttempt } from "./reconcile.js";
import {
  type Authorizer,
  checkSendOpts,
  fundsResendable,
  notify,
  type SendOpts,
  sendPlan,
} from "./send.js";
import { gasPlanFor, packBatches } from "./split.js";
import type { DiscardResult, EffectView, Plan, PlanResult, PlanSequenceResult } from "./types.js";

export interface SequenceOpts extends SendOpts {
  /**
   * "auto" (default): with a wallet that runs calls atomically (EIP-5792), consecutive parts share one request while
   * their summed gas fits one transaction, except on a chain whose document states a fixed base fee (EIP-5792 calls
   * carry no fee fields: there each part goes alone, with the block's fee); "never": part by part.
   */
  batch?: "auto" | "never";
  /**
   * How long to wait for a sent part's receipt and ledger decision before answering IN_FLIGHT (default 60 s). It
   * bounds the wait only: a part still undecided when it runs out stays SUBMITTED in the journal and the save
   * IN_FLIGHT ("Saved · confirming"), never failed; reconcileSequence or resume settles it from the ledger. With
   * the default, one call carries a part-by-part save through every part; 0 returns right after the first send.
   */
  settleMs?: number;
  pollMs?: number;
  /**
   * Live progress for runSequence and resume, e.g. "Approve part 2 of 5 in your wallet": a "wallet-request" event
   * just before each wallet prompt (after the write-ahead record), and a "committed" event as each part commits.
   * Not awaited, and anything it throws is ignored; the returned SequenceProgress stays the outcome.
   */
  onProgress?: (p: SequenceProgress, e: SequenceEvent) => void;
  /**
   * A part found too large for one transaction is cut into smaller ones before anything is sent for it. When that
   * needs more wallet approvals than the review said: "ask" (default) stops before any of them, returning RESPLIT with
   * the counts (the person continues with resume); "continue" goes on, for an app that told the person up front.
   */
  resplit?: "ask" | "continue";
}

export type SequenceEvent =
  /** The wallet is being asked to approve these parts (0-based indexes; several in one EIP-5792 request). */
  | { kind: "wallet-request"; parts: readonly number[] }
  /** The ledger decided this part (0-based): committed. */
  | { kind: "committed"; index: number }
  /**
   * The wallet or its node answered these parts' send (0-based indexes) with a named reason, and it may have gone out
   * (the send is AMBIGUOUS): emitted at once, before the save checks the ledger for its settle window. Above all
   * INSUFFICIENT_FUNDS, so a page can say "Your wallet needs enough to cover the gas limit" while the save keeps
   * checking; also WALLET_DISCONNECTED, WALLET_CHAIN_DISCONNECTED and RESPONSE_LOST.
   */
  | { kind: "wallet-answer"; parts: readonly number[]; reason: WalletAnswerReason }
  /**
   * Something the app should fix that did not stop the save (the `notices` of a send that is SUBMITTED, or AMBIGUOUS
   * and so may land), once per save, code and figures (noticeKey) on this writer, on the first part (0-based) that
   * met it. FIXED_FEE_CHANGED: the chain's base fee is not the one its deployment document states (above or below);
   * the save went on at the chain's. Say "This network's fee changed. Writes still work; the app's network settings
   * need updating."; the figures are in `reason.detail`. TIP_OVER_CEILING: the node's tip was over the ceiling, and
   * the save offered the ceiling instead; show `reason.detail` ("the node asked 250 gwei; offered the 100 gwei
   * ceiling"), the figures are in `reason.tip`.
   */
  | { kind: "notice"; parts: readonly number[]; reason: Reason };

/**
 * @internal What makes a notice news within a save: its code, and for TIP_OVER_CEILING its figures (a part that meets
 * 5,000 gwei after one met 250 is reported again; the same figures are not).
 */
export const noticeKey = (n: Reason): string =>
  n.tip ? `${n.code}:${n.tip.suggested}:${n.tip.ceiling}:${n.tip.used}` : n.code;

/**
 * @internal Which notices a writer has reported, per save: `first(sequenceId, key)` is true the first time that save
 * meets that key. Bounded at `max` saves: past it, the save that went longest without reporting is dropped (and may
 * report again), never one still reporting, so no save repeats a notice in the middle of a run unless `max` other
 * saves reported since its last.
 */
export function noticeLedger(max: number): (sequenceId: Hex, key: string) => boolean {
  const saves = new Map<Hex, Set<string>>();
  return (sequenceId, key) => {
    let seen = saves.get(sequenceId);
    // A save seen before moves to the end (the most recent); a new one may first drop the least recent.
    if (seen) saves.delete(sequenceId);
    else {
      seen = new Set();
      const oldest = saves.keys().next();
      if (saves.size >= max && !oldest.done) saves.delete(oldest.value);
    }
    saves.set(sequenceId, seen);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  };
}

/** The reasons a "wallet-answer" event carries: exactly these, the ones meaning the wallet or its node answered. */
export const WALLET_ANSWER_CODES = [
  "INSUFFICIENT_FUNDS",
  "WALLET_DISCONNECTED",
  "WALLET_CHAIN_DISCONNECTED",
  "RESPONSE_LOST",
] as const;
export type WalletAnswerCode = (typeof WALLET_ANSWER_CODES)[number];
export type WalletAnswerReason = Reason & { code: WalletAnswerCode };

/**
 * @internal The reason a send's "wallet-answer" event carries, or null: an AMBIGUOUS send whose reason is one of
 * WALLET_ANSWER_CODES. An allow-list, so a new AMBIGUOUS code reports nothing until someone decides it should.
 */
export function walletAnswer(sent: { status: string; reason?: Reason }): WalletAnswerReason | null {
  const why = sent.reason;
  return sent.status === "AMBIGUOUS" &&
    why !== undefined &&
    (WALLET_ANSWER_CODES as readonly string[]).includes(why.code)
    ? (why as WalletAnswerReason)
    : null;
}

/** What the client shows: N, how many committed, and where the save is now. */
export interface SequenceProgress {
  kind: "efs.sequence";
  sequenceId: Hex;
  /** The account that started the save: only a writer for this account can resume it. */
  account: Address;
  state: SequenceState;
  /**
   * COMPLETE and every part's admission at a finalized block: "Saved". COMPLETE but not final: "Saved ·
   * confirming" (it stays in pendingSequences; reconcile it until final). False in every other state.
   */
  final: boolean;
  total: number;
  committed: number;
  /** The first part not yet committed: its index, plan and attempt stage (absent when COMPLETE). */
  current?: {
    index: number;
    planId?: Hex;
    stage?: AttemptStage | "NOT_PLANNED";
    /** The current plan's deadline (unix seconds); absent until the part is planned. */
    deadline?: bigint;
    /** The latest block the last reconcile of this part read. */
    checkedAt?: { blockNumber: bigint; timestamp: bigint };
    /**
     * True when that block is past `deadline` and the part was not committed there: on this chain it can no longer
     * be admitted. Judged at the latest block, not a finalized one, so a reorg could in principle still bring back
     * an inclusion from before the deadline; EXPIRED (which waits for finality) is the proof. Release a hold on it,
     * never say "not saved".
     */
    pastDeadline?: boolean;
    /** The current attempt's transaction hash, when one is known (a wallet that returned it, or a local signature). */
    txHash?: Hex;
    /**
     * The last receipt read for `txHash` (ReceiptSeen), a REPORT and never a stage: "success" or "reverted" with the
     * block the transaction is in, "none" (not mined when read) with when it was read. Not final: a reorg can change
     * it, so `stage` stays SUBMITTED until reconcile proves the outcome from the ledger. "reverted" says "the
     * transaction failed on chain"; the part stays in flight until it is proven EXPIRED, and a new save from this
     * account is no longer held by it. Absent when no receipt was read (a failed read leaves it absent).
     */
    receipt?: ReceiptSeen;
  };
  /** How the last step went out: one wallet request for several parts, or one part by itself. */
  mode?: "batch" | "sequential";
  /** Why the save stopped (when it did not reach COMPLETE). */
  reason?: Reason;
  /**
   * COMPLETE: a read at or after this block sees the whole save (the highest block reconcile saw a part committed
   * at). Pass it as `atLeast` from another tab or a worker; on this client, and on any client reading this journal
   * on the same chain, the read floor already holds it.
   */
  visibleAt?: { blockNumber: bigint; blockHash: Hex };
  /**
   * What the save is for, e.g. { kind: "files.edit", file, revision }: name it ("readme.txt: Partially saved") and
   * hold new saves of that file. Display only, never what resume sends. Absent on saves started before 0.1 had it.
   */
  effect?: SequenceEffect;
  /**
   * This journal's discarded-attempt advisory for the save's lock (docs/design/discarded-attempt-advisory.md): on the
   * progress a call returns for a save still open to Continue (NOT_STARTED, IN_FLIGHT, PARTIAL), read when the progress
   * was built, once per lock in a listing. Show its line above Continue while `active` is not empty, and hand it back
   * as SequenceOpts.reviewedAdvisory on the press. Absent on a COMPLETE or ABANDONED save and on every onProgress
   * snapshot (built with no journal read): absent never means NONE.
   */
  advisory?: DiscardAdvisory;
  /**
   * What the save's sends met that the app should show or fix (TIP_OVER_CEILING, FIXED_FEE_CHANGED; see the "notice"
   * SequenceEvent): its parts' notices as the journal records them (SequencePart.notices), in part order, each code and
   * figures once (noticeKey). Read from the record, so a save with no onProgress, or resumed in another process, has
   * them too. Absent when there are none.
   */
  notices?: readonly Reason[];
}

/**
 * A part as a planner made it: PlanInput.gas and .total carry its batching estimate and its whole gas, and `units`
 * where it may be re-split (SequencePart.units).
 */
export type SequencePartInput = Omit<PlanInput, "account" | "nonce"> & {
  units?: readonly PartUnit[];
};

interface Deps {
  efs: Efs;
  journal: Journal;
  authorizer: Authorizer;
  account: Address;
  lock: string;
  plan(input: SequencePartInput, o?: CallOpts): Promise<PlanResult>;
  planSequence(parts: readonly SequencePartInput[], o?: CallOpts): Promise<PlanSequenceResult>;
}

const randomHex = (): string => {
  const c = (globalThis as { crypto?: { getRandomValues(a: Uint8Array): Uint8Array } }).crypto;
  const b = new Uint8Array(16);
  if (c) c.getRandomValues(b);
  else for (let i = 0; i < b.length; i++) b[i] = Math.floor(Math.random() * 256);
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
};

const sleep = (ms: number) =>
  new Promise<void>((r) => {
    setTimer(r, ms);
  });

/**
 * @internal The hash a sequence records of its parts' content: what decides what each part signs, its gas limit and
 * batching, and what the person is shown (never the per-attempt fields: plan id, deadline, commit and reconcile
 * state). It detects a journal corrupted or written by another version; it is no secret, so it can't stop a party
 * who can write the journal (that party could recompute it).
 */
export function partsHashOf(parts: readonly SequencePart[]): Hex {
  return keccak256(
    utf8Encode(
      toJson(
        parts.map((p) => ({
          actions: p.actions,
          bodies: p.bodies,
          effects: p.effects,
          units: p.units ?? null,
          splitDepth: p.splitDepth ?? 0,
          deadlineSeconds: p.deadlineSeconds ?? null,
          gas: p.gas ?? null,
          total: p.total ?? null,
          // only when present: a part without a guard hashes exactly as before the guard (older journals resume)
          ...(p.guard ? { guard: p.guard } : {}),
          ...(p.unpinAt ? { unpinAt: p.unpinAt } : {}),
        })),
      ),
    ),
  );
}

/** The wallet-free part: settle sequences from the ledger and describe them. Needs no account. */
const WORD = /^0x[0-9a-fA-F]{64}$/;

/**
 * What a save is for, from its parts' effects: one file edit or adopt (every `files.edit` or `files.adopt` effect names the same file and
 * revision), one created file or folder, or the entries a move, remove, restore, hide or unhide touches (each listed
 * once). Else undefined: no Files effect, a malformed one, or effects of different kinds (nothing single to name).
 */
export function sequenceEffect(parts: readonly SequencePartInput[]): SequenceEffect | undefined {
  // A typed form a save keeps (tags.typed, the word page's und label) rides with its statements: never the kind.
  const all = parts
    .flatMap((p) => p.effects)
    .filter(
      (e) =>
        (e.code.startsWith("files.") ||
          e.code.startsWith("tags.") ||
          e.code.startsWith("settings.")) &&
        e.code !== "tags.typed",
    );
  // A tag or setting save's registration-only parts (tags.register) fold into its statements' kind.
  const statements = all.filter((e) => e.code !== "tags.register");
  const effects = statements.length ? statements : all;
  if (effects.length === 0) return undefined;
  const code = (effects[0] as EffectView).code;
  if (effects.some((e) => e.code !== code)) return undefined;
  const word = (e: EffectView, k: string): Hex | undefined => {
    const v = e.args[k];
    return v !== undefined && WORD.test(v) ? (v.toLowerCase() as Hex) : undefined;
  };
  const text = (e: EffectView, k: string): string | undefined => {
    const v = e.args[k];
    return typeof v === "string" && v.length > 0 ? v : undefined;
  };
  /** One value per save: every effect must agree on it. */
  const same = <T>(pick: (e: EffectView) => T | undefined): T | undefined => {
    let found: T | undefined;
    for (const e of effects) {
      const v = pick(e);
      if (v === undefined) return undefined;
      if (found !== undefined && JSON.stringify(found) !== JSON.stringify(v)) return undefined;
      found = v;
    }
    return found;
  };
  /** One value per entry, keyed by (folder, name), each entry once. */
  const each = <T extends { folder: Hex; name: string }>(
    pick: (e: EffectView) => T | undefined,
  ): T[] | undefined => {
    const out = new Map<string, T>();
    for (const e of effects) {
      const v = pick(e);
      if (v === undefined) return undefined;
      const key = `${v.folder}/${v.name}`;
      const prev = out.get(key);
      if (prev && JSON.stringify(prev) !== JSON.stringify(v)) return undefined;
      out.set(key, v);
    }
    return [...out.values()];
  };
  const int = (e: EffectView, k: string): number | undefined => {
    const v = e.args[k];
    return v !== undefined && /^-?[0-9]{1,6}$/.test(v) ? Number(v) : undefined;
  };
  const flag = (e: EffectView, k: string): boolean | undefined =>
    e.args[k] === "true" ? true : e.args[k] === "false" ? false : undefined;
  /** One word per effect, each listed once in order. */
  const things = (pick: (e: EffectView) => Hex | undefined): Hex[] | undefined => {
    const out: Hex[] = [];
    for (const e of effects) {
      const v = pick(e);
      if (v === undefined) return undefined;
      if (!out.includes(v)) out.push(v);
    }
    return out;
  };
  const place = (e: EffectView) => {
    const folder = word(e, "folder");
    const name = text(e, "name");
    return folder && name ? { folder, name } : undefined;
  };
  switch (code) {
    case "files.edit":
      return same((e) => {
        const file = word(e, "file");
        const revision = word(e, "revision");
        return file && revision ? { kind: "files.edit" as const, file, revision } : undefined;
      });
    case "files.adopt":
      return same((e) => {
        const file = word(e, "file");
        const revision = word(e, "revision");
        return file && revision ? { kind: "files.adopt" as const, file, revision } : undefined;
      });
    case "files.create":
      return same((e) => {
        const p = place(e);
        const file = word(e, "file");
        const revision = word(e, "revision");
        return p && file && revision
          ? { kind: "files.create" as const, ...p, file, revision }
          : undefined;
      });
    case "files.createFolder":
      return same((e) => {
        const p = place(e);
        const directory = word(e, "directory");
        return p && directory
          ? { kind: "files.createFolder" as const, ...p, directory }
          : undefined;
      });
    case "files.move": {
      const moves = each((e) => {
        const p = place(e);
        const toFolder = word(e, "toFolder");
        const toName = text(e, "toName");
        const target = word(e, "target");
        return p && toFolder && toName && target ? { ...p, toFolder, toName, target } : undefined;
      });
      return moves ? { kind: "files.move", moves } : undefined;
    }
    case "files.remove": {
      const hide = same((e) =>
        e.args["hide"] === "true" ? true : e.args["hide"] === "false" ? false : undefined,
      );
      const entries = each((e) => {
        const p = place(e);
        const target = word(e, "target");
        return p && target ? { ...p, target } : undefined;
      });
      return entries && hide !== undefined ? { kind: "files.remove", hide, entries } : undefined;
    }
    case "files.restore": {
      const entries = each((e) => {
        const p = place(e);
        const target = word(e, "target");
        return p && target ? { ...p, target } : undefined;
      });
      return entries ? { kind: "files.restore", entries } : undefined;
    }
    case "files.link": {
      const entries = each((e) => {
        const p = place(e);
        const target = word(e, "target");
        return p && target ? { ...p, target } : undefined;
      });
      return entries ? { kind: "files.link", entries } : undefined;
    }
    case "files.unhide": {
      const entries = each(place);
      return entries ? { kind: "files.unhide", entries } : undefined;
    }
    case "files.hide": {
      const entries = each((e) => {
        const p = place(e);
        if (!p || e.args["author"] === undefined) return p;
        const author = word(e, "author");
        return author ? { ...p, author } : undefined; // a malformed author is a malformed effect
      });
      return entries ? { kind: "files.hide", entries } : undefined;
    }
    case "tags.tag":
    case "tags.deny":
    case "tags.untag": {
      const topic = same((e) => word(e, "topic"));
      const targets = things((e) => word(e, "thing"));
      if (!topic || !targets) return undefined;
      if (code === "tags.untag") return { kind: "tags.untag", topic, targets };
      const number = same((e) => int(e, "number"));
      return number === undefined ? undefined : { kind: code, topic, number, targets };
    }
    case "tags.register": {
      const topics = things((e) => word(e, "topic"));
      return topics ? { kind: "tags.register", topics } : undefined;
    }
    case "tags.label": {
      const v = same((e) => {
        const subject = word(e, "subject");
        const lang = text(e, "lang");
        const remove = flag(e, "remove");
        return subject && lang && remove !== undefined ? { subject, lang, remove } : undefined;
      });
      return v ? { kind: "tags.label", ...v } : undefined;
    }
    case "tags.property": {
      const v = same((e) => {
        const subject = word(e, "subject");
        const key = word(e, "key");
        const name = text(e, "name");
        const remove = flag(e, "remove");
        if (!subject || !key || !name || remove === undefined) return undefined;
        if (remove)
          return e.args["target"] === undefined ? { subject, key, name, remove } : undefined;
        const target = word(e, "target");
        return target ? { subject, key, name, remove, target } : undefined;
      });
      return v ? { kind: "tags.property", ...v } : undefined;
    }
    case "files.addLocation": {
      const v = same((e) => {
        const descriptor = word(e, "descriptor");
        const sha256 = word(e, "sha256");
        const locator = text(e, "locator");
        const size = e.args["size"];
        return descriptor &&
          sha256 &&
          locator &&
          size !== undefined &&
          /^(0|[1-9][0-9]*)$/.test(size)
          ? { descriptor, locator, sha256, size }
          : undefined;
      });
      return v ? { kind: "files.addLocation", ...v } : undefined;
    }
    case "files.withdrawLocation": {
      const v = same((e) => {
        const descriptor = word(e, "descriptor");
        const sha256 = word(e, "sha256");
        const { admission, size, locator } = e.args;
        return descriptor &&
          sha256 &&
          admission !== undefined &&
          /^[1-9][0-9]*$/.test(admission) &&
          size !== undefined &&
          /^(0|[1-9][0-9]*)$/.test(size) &&
          locator !== ""
          ? { descriptor, admission, sha256, size, ...(locator !== undefined ? { locator } : {}) }
          : undefined;
      });
      return v ? { kind: "files.withdrawLocation", ...v } : undefined;
    }
    case "settings.setting": {
      const v = same((e) => {
        const place = word(e, "place");
        const key = word(e, "key");
        const name = text(e, "name");
        const action = e.args["action"];
        if (!place || !key || !name) return undefined;
        if (action === "publish") {
          const target = word(e, "target");
          return target ? { place, key, name, action: "publish" as const, target } : undefined;
        }
        return (action === "release" || action === "block") && e.args["target"] === undefined
          ? { place, key, name, action: action as "release" | "block" }
          : undefined;
      });
      return v ? { kind: "settings.setting", ...v } : undefined;
    }
    case "tags.same":
    case "tags.broader": {
      const v = same((e) => {
        const subject = word(e, "subject");
        const other = word(e, "other");
        const remove = flag(e, "remove");
        return subject && other && remove !== undefined ? { subject, other, remove } : undefined;
      });
      return v ? { kind: code, ...v } : undefined;
    }
    default:
      return undefined;
  }
}

/**
 * Why a save is open, from the record alone: REORGED while a part undone by a reorg is in flight again (it may be
 * re-included; wait), REORGED_DROPPED once that part is proven not committed, and EXPIRED for a part that was sent,
 * never committed, and is proven so past its deadline. For the last two, sending again is the person's choice.
 */
function recordReason(r: SequenceRecord): Reason | undefined {
  // A part the person discarded (its record damaged past recovery): the save is abandon-only, never continued.
  if (r.parts.some((x) => x.discarded && !x.committed))
    return reason("DISCARDED", "never", DISCARD_WORDS);
  const reorged = r.parts.find((x) => x.reorged && !x.committed);
  if (reorged)
    return reorged.planId
      ? reason(
          "REORGED",
          "after-reconcile",
          "a committed part was undone by a reorg; it may be re-included",
        )
      : reason(
          "REORGED_DROPPED",
          "transient",
          "a part undone by a reorg is proven not committed: sending it again is the person's choice",
        );
  if (r.parts.some((x) => x.expired && !x.committed && !x.planId))
    return reason(
      "EXPIRED",
      "transient",
      "a part that was sent is proven not committed (past its deadline, or its nonce went to another plan): sending it again is the person's choice",
    );
  return undefined;
}

/**
 * The discard's change (writer.discardDamagedAttempt): the record as it is, gaining `discarded` (when, and the lock the
 * discard ran under: its owner, issue 90) and a history entry. The plan is never rewritten.
 */
const discardedFrom = (record: AttemptRecord, at: number, lock: string): AttemptRecord => ({
  ...record,
  discarded: { at, lock },
  history: Array.isArray(record.history)
    ? [
        ...record.history,
        {
          stage: record.stage,
          at,
          detail: "discarded by the person: local tracking stopped, not a ledger verdict",
        },
      ]
    : record.history,
});

/** The part's plan was assigned by the save's owner (ownedPlanId): a missing attempt for it proves no send. */
const ownsPlan = (p: SequencePart): boolean =>
  isWord(p.planId) && isWord(p.ownedPlanId) && lower(p.planId) === lower(p.ownedPlanId);

/**
 * @internal UNRESOLVED's reason (Codex's ruling for issue 81): a part whose sent plan this journal may have lost the
 * link to. Retry "after-review": the person decides; the SDK never plans it again.
 */
export const unresolvedReason = (why: "link" | "older" = "link"): Reason =>
  reason(
    "UNRESOLVED",
    "after-review",
    why === "older"
      ? "this save was started by an older version, so this device can't prove which of its parts were already saved: a part with no plan here may have been saved on chain anyway. Nothing more is sent on its own; parts already proven saved stay saved. Check your wallet's activity. Abandoning this save and starting a new one publishes the rest anew, and anything already saved costs a second fee"
      : "this save links a part to a plan this device cannot check: no attempt is recorded for it (an older SDK's record, or a journal changed by another writer). That part may already be saved on chain, so it is never sent again on its own. Check your wallet's activity. Abandoning this save and saving again publishes it anew, and if it was already saved that costs a second fee",
  );

/** A save a person may still press Continue on: it carries the advisory. */
const actionable = (r: SequenceRecord): boolean =>
  r.state === "NOT_STARTED" || r.state === "IN_FLIGHT" || r.state === "PARTIAL";

/** One advisory read per distinct lock for a listing, shared by its rows (read only when a row asks). */
function sharedAdvisory(journal: Journal): (lock: string) => Promise<DiscardAdvisory> {
  const reads = new Map<string, Promise<DiscardAdvisory>>();
  return (lock) => {
    let got = reads.get(lock);
    if (!got) {
      got = readAdvisory(journal, lock);
      reads.set(lock, got);
    }
    return got;
  };
}

/** The ownership generation a new save is created under (SequenceRecord.ownership). */
const OWNERSHIP = 1 as const;

/** Some part of the save may be on chain: committed, or planned and past its write-ahead (in flight). */
const recordMayHaveSent = (r: SequenceRecord): boolean =>
  r.parts.some((p) => p.committed === true || p.planId !== undefined);

/** A journal that reports each write-ahead record (SUBMISSION_POSSIBLE) once it is durable. */
function watchWriteAhead(j: Journal, mark: () => void): Journal {
  return wrapping(j, {
    durable: j.durable,
    put: async (record) => {
      await j.put(record);
      // A write-ahead. A put that only keeps a receipt on an attempt (noteReceipt, the nonce rule's read of another
      // attempt) is no send: write-ahead records never carry one (a resend drops it).
      if (record.stage === "SUBMISSION_POSSIBLE" && !record.receipt) mark();
    },
    get: (planId) => j.get(planId),
    unresolved: (lock) => j.unresolved(lock),
    putSequence: (record) => j.putSequence(record),
    getSequence: (id) => j.getSequence(id),
    openSequences: (lock) => j.openSequences(lock),
    withLock: (lock, wait, fn) => j.withLock(lock, wait, fn),
    ...(j.crossContext !== undefined ? { crossContext: j.crossContext } : {}),
    ...(j.replaceIf
      ? {
          replaceIf: async (expected, record) => {
            const ok = await (j.replaceIf as NonNullable<Journal["replaceIf"]>)(expected, record);
            if (ok && record.stage === "SUBMISSION_POSSIBLE" && !record.receipt) mark();
            return ok;
          },
        }
      : {}),
    ...(j.replaceSequenceIf ? { replaceSequenceIf: j.replaceSequenceIf.bind(j) } : {}),
  });
}

/**
 * @internal A save's ownership while one call holds its lock (sequenceLockKey): the record as this call last read or
 * wrote it. Every write of the save is conditional on the stored record still being that one (Journal.
 * replaceSequenceIf where the journal's lock is not exclusive, else a read under the lock), so a write that would land over another
 * writer's never does: the call stops with BUSY instead (SaveTaken).
 */
export interface SaveOwner {
  expected: SequenceRecord | undefined;
}

/** @internal Thrown by an owner's write when the stored save is no longer the one it read (its lock did not hold). */
export class SaveTaken extends Error {
  readonly sequenceId: Hex;
  constructor(sequenceId: Hex) {
    super(`save ${sequenceId} was changed by another writer`);
    this.sequenceId = sequenceId;
  }
}

/** @internal BUSY's reason on a save another call owns: what this call did, never what the other one did. */
export const saveBusy = (sent: boolean): Reason =>
  reason(
    "BUSY",
    "transient",
    sent
      ? "another call changed this save while this one ran: this call stopped there. What it sent is in the journal, and reconcile settles it from the ledger"
      : "another call is working on this save right now (in this page or another): this call asked no wallet and changed nothing. The progress shown is the save as last recorded; check again once that call finishes",
  );

/**
 * A call that met the ACCOUNT's lock held past its budget (a send waiting on the wallet, perhaps) while writing what it
 * read: it stopped its pass there (issue 86). `sent`: this call sent something first, which stays in the journal.
 */
export const accountBusy = (sent: boolean): Reason =>
  reason(
    "BUSY",
    "transient",
    sent
      ? "another call holds this account's journal (a send waiting on the wallet, perhaps): this call stopped checking there. What it sent is in the journal, and a later check settles it from the ledger; check again later, not at once"
      : "another call holds this account's journal (a send waiting on the wallet, perhaps): this check stopped there and asked no wallet. The progress shown is the last verified; check again later, not at once",
  );

/** Rethrow out of runSequence/resume as an EfsFault that says whether the save may have gone out. */
function sequenceFault(e: unknown, at: SequenceFault): EfsFault {
  if (e instanceof EfsFault)
    return new EfsFault(e.code, e.message, {
      cause: e,
      sequence: at,
      ...(e.details ? { details: { ...e.details } } : {}),
    });
  const message = e instanceof Error ? e.message : String(e);
  return new EfsFault("INVARIANT", `unexpected error: ${message}`, { cause: e, sequence: at });
}

/** The highest well-formed block a committed part of `r` was seen committed at, or undefined. */
function lastCommittedAt(r: SequenceRecord): { blockNumber: bigint; blockHash: Hex } | undefined {
  let best: { blockNumber: bigint; blockHash: Hex } | undefined;
  for (const p of r.parts)
    if (
      p.committed &&
      plausibleBlock(p.committedAt) &&
      (!best || p.committedAt.blockNumber > best.blockNumber)
    )
      best = { blockNumber: p.committedAt.blockNumber, blockHash: lower(p.committedAt.blockHash) };
  return best;
}

/** This chain's genesis block hash, read once per client (the read floor keeps it); undefined when no endpoint says. */
async function genesisOf(efs: Efs, o: CallOpts): Promise<Hex | undefined> {
  const floor = efs._internal.pool.floor;
  if (floor.genesis) return floor.genesis;
  const g = await onEndpoint(efs._internal.pool, (s) => getBlock(s, 0n), o);
  if (g.ok) floor.genesis = g.value.hash;
  return floor.genesis;
}

/**
 * A save's notices, from its record alone (SequenceProgress.notices): every part's, in part order, each code and figures
 * once.
 */
function saveNotices(r: SequenceRecord): Reason[] {
  const seen = new Set<string>();
  const out: Reason[] = [];
  for (const part of r.parts)
    for (const n of storedNotices(part.notices)) {
      const key = noticeKey(n);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(n);
    }
  return out;
}

function sequenceCore(efs: Efs, all: Journal) {
  // A part's plan id is answered only by an attempt in this deployment's journal scope (attemptIn).
  const journal = scopedJournal(all, journalScope(efs.deployment));
  const derive = (r: SequenceRecord): SequenceState => {
    if (r.state === "ABANDONED") return "ABANDONED";
    const k = r.parts.filter((p) => p.committed).length;
    if (k === r.parts.length) return "COMPLETE";
    if (r.parts.some((p) => p.planId && !p.committed)) return "IN_FLIGHT";
    return k > 0 ? "PARTIAL" : "NOT_STARTED";
  };

  /** Write the save as its owner: only over the record this owner last read or wrote (else SaveTaken). */
  const ownerPut = async (owner: SaveOwner, next: SequenceRecord): Promise<void> => {
    const ok =
      atomicWrites(journal) && journal.replaceSequenceIf
        ? await journal.replaceSequenceIf(owner.expected, next)
        : await (async () => {
            const now = await journal.getSequence(next.sequenceId);
            if (
              (now ? toJson(now) : undefined) !==
              (owner.expected ? toJson(owner.expected) : undefined)
            )
              return false;
            await journal.putSequence(next);
            return true;
          })();
    if (!ok) throw new SaveTaken(next.sequenceId);
    owner.expected = next;
  };

  /**
   * Run `fn` as the save's one owner: its lock taken first (never waited for: a save another call owns is BUSY at once),
   * then the record read again under it. Never called holding an account's lock (sequence before account, always).
   * "BUSY": another call owns the save, or (`sent` says whether this call sent first) its write found the save changed.
   */
  const owned = async <T>(
    lock: string,
    sequenceId: Hex,
    fn: (owner: SaveOwner) => Promise<T>,
  ): Promise<{ value: T } | { busy: true }> => {
    const got = await journal.withLock(sequenceLockKey(lock, sequenceId), false, async () => {
      const owner: SaveOwner = { expected: await journal.getSequence(sequenceId) };
      try {
        return { value: await fn(owner) };
      } catch (e) {
        if (e instanceof SaveTaken) return { busy: true as const };
        throw e;
      }
    });
    return got === "BUSY" ? { busy: true } : got;
  };

  const save = async (
    owner: SaveOwner,
    r: SequenceRecord,
    detail?: string,
  ): Promise<SequenceRecord> => {
    const state = derive(r);
    const final = state === "COMPLETE" && r.parts.every((p) => p.final !== false);
    const next: SequenceRecord =
      state === r.state && final === (r.final === true) && !detail
        ? r
        : {
            ...r,
            state,
            final,
            history: [...r.history, { state, at: Date.now(), ...(detail ? { detail } : {}) }],
          };
    await ownerPut(owner, next);
    return next;
  };

  /**
   * A SequenceProgress from the record alone, with `stage` for the first open part when the caller knows it. No
   * journal read, so it cannot fail: the advisory onProgress events are built from this.
   */
  const snapshot = (
    r: SequenceRecord,
    extra: { mode?: "batch" | "sequential"; reason?: Reason } = {},
    stage?: AttemptStage | "NOT_PLANNED",
    sent?: { txHash: Hex; receipt?: ReceiptSeen },
  ): SequenceProgress => {
    const index = r.parts.findIndex((p) => !p.committed);
    const part = r.parts[index];
    const known = stage ?? (part && !part.planId ? "NOT_PLANNED" : undefined);
    const why = extra.reason ?? recordReason(r);
    const notices = saveNotices(r);
    // Parts are admitted in nonce order, so once the last part's block is known, the highest block seen covers all.
    const visible =
      r.state === "COMPLETE" && r.parts[r.parts.length - 1]?.committedAt
        ? lastCommittedAt(r)
        : undefined;
    return {
      kind: "efs.sequence",
      sequenceId: r.sequenceId,
      account: r.account,
      state: r.state,
      final: r.state === "COMPLETE" && r.final === true,
      total: r.parts.length,
      committed: r.parts.filter((p) => p.committed).length,
      ...(part
        ? {
            current: {
              index,
              ...(part.planId ? { planId: part.planId } : {}),
              ...(known ? { stage: known } : {}),
              ...(part.planId && part.deadline !== undefined ? { deadline: part.deadline } : {}),
              ...(part.planId && part.checkedAt ? { checkedAt: part.checkedAt } : {}),
              ...(part.planId && part.deadline !== undefined && part.checkedAt
                ? {
                    // a zero deadline is never past (the ledger reads 0 as no deadline)
                    pastDeadline: part.deadline !== 0n && part.checkedAt.timestamp > part.deadline,
                  }
                : {}),
              ...(part.planId && sent ? { txHash: sent.txHash } : {}),
              ...(part.planId && sent?.receipt ? { receipt: sent.receipt } : {}),
            },
          }
        : {}),
      ...(extra.mode ? { mode: extra.mode } : {}),
      ...(why ? { reason: why } : {}),
      ...(r.effect ? { effect: r.effect } : {}),
      ...(visible ? { visibleAt: visible } : {}),
      ...(notices.length ? { notices } : {}),
    };
  };

  /** The outcome: the snapshot, with the first open part's attempt stage read from the journal. */
  const progress = async (
    r: SequenceRecord,
    extra: {
      mode?: "batch" | "sequential";
      reason?: Reason;
      /** A listing's one read of this save's lock, shared across its rows. */
      advisory?: () => Promise<DiscardAdvisory>;
    } = {},
  ): Promise<SequenceProgress> => {
    // A save read back from the journal (another tab, a reload) is a read floor on this client, on its own chain
    // only: same chain id and ledger here, the genesis hash when a pin would read below it (chain/floor.ts).
    // The record is stored data: only well-formed parts count (lastCommittedAt), with a well-formed genesis.
    const seen = lastCommittedAt(r);
    const d = efs.deployment;
    if (
      seen &&
      isWord(r.genesisHash) &&
      r.chainId === d.chainId &&
      typeof r.ledger === "string" &&
      lower(r.ledger) === lower(d.ledger)
    )
      efs._internal.pool.floor.seed({
        key: r.sequenceId,
        ...seen,
        genesisHash: lower(r.genesisHash),
      });
    const part = r.parts.find((p) => !p.committed);
    const attempt = part?.planId ? await journal.get(part.planId) : undefined;
    const stage = part?.planId ? (attempt?.stage ?? "NOT_PLANNED") : undefined;
    // A plan this save links with no attempt to show for it, that its owner did not assign (an older SDK's record, or
    // one another writer replaced): it is never planned again on its own (UNRESOLVED), and the person is told why.
    const open = r.state !== "ABANDONED" && r.state !== "COMPLETE";
    const why =
      extra.reason ??
      (open && notExclusive(journal)
        ? notExclusiveReason()
        : r.state !== "ABANDONED" && !r.parts.some((p) => p.discarded && !p.committed)
          ? (await hasUnresolved(r))
            ? unresolvedReason()
            : (await olderStop(r))
              ? unresolvedReason("older")
              : undefined
          : undefined);
    // An actionable save (one a person may still press Continue on) carries this journal's advisory for its lock.
    const advisory = actionable(r)
      ? await (extra.advisory ? extra.advisory() : readAdvisory(journal, r.lock))
      : undefined;
    const { advisory: _shared, ...shown } = extra;
    void _shared;
    return {
      ...snapshot(r, { ...shown, ...(why ? { reason: why } : {}) }, stage, sentOf(attempt)),
      ...(advisory ? { advisory } : {}),
    };
  };

  /**
   * A save started by an older SDK (no ownership marker) with work left that no record proves safe: a part with no plan
   * (its link may have been lost: issue 81), a part whose plan has no attempt, or one that would be sent again (a funds
   * refusal, or a plan proven never broadcast). Only positive provenance continues a save: nothing here is matched by
   * bytes, and no unlinked attempt is looked for. A part genuinely in flight is reconciled first (not a stop yet).
   */
  const olderStop = async (r: SequenceRecord): Promise<boolean> => {
    if (r.ownership === OWNERSHIP || r.state === "COMPLETE" || r.state === "ABANDONED")
      return false;
    let stop = false;
    for (const p of r.parts) {
      if (p.committed || p.discarded) continue;
      if (!p.planId) {
        stop = true;
        continue;
      }
      const a = await journal.get(p.planId);
      if (!a || a.stage === "PLANNED" || a.stage === "NOT_SENT" || fundsResendable(a)) {
        stop = true;
        continue;
      }
      return false; // in flight: settle it from the ledger first
    }
    return stop;
  };

  /** Some part links a plan the save's owner did not assign, and no attempt is journaled for it. */
  const hasUnresolved = async (r: SequenceRecord): Promise<boolean> => {
    for (const p of r.parts)
      if (
        p.planId &&
        !p.committed &&
        !p.discarded &&
        !ownsPlan(p) &&
        !(await journal.get(p.planId))
      )
        return true;
    return false;
  };

  /**
   * Decide every in-flight part from the ledger, without the wallet. A part whose plan was never journaled (a crash
   * before its write-ahead) or was refused before broadcast (NOT_SENT) was never sent: it is planned again later.
   * Waits up to `settleMs` for parts that are sent but not yet decided.
   */
  const reconcileParts = async (
    owner: SaveOwner,
    r: SequenceRecord,
    o: SequenceOpts,
    settleMs: number,
    budget: LockBudget = lockBudget(o.waitForLock),
  ): Promise<SequenceRecord> => {
    const until = Date.now() + settleMs;
    const parts = r.parts.map((p) => ({ ...p }));
    let firstPass = true;
    for (;;) {
      let open = false;
      for (const p of parts) {
        // The account's lock was held past this call's budget: the pass stops, every later part as last recorded.
        if (budget.busy) break;
        if (!p.planId) continue;
        // Discarded by the person: no longer tracked, never reconciled, planned or sent again (abandon-only).
        if (p.discarded) continue;
        if (p.committed && p.final !== false) continue; // committed at a finalized block: settled
        const attempt = await journal.get(p.planId);
        // The attempt record is the discard's source of truth: a part not yet marked (a crash between the two writes)
        // follows it.
        if (attempt && isDiscarded(attempt) && !p.committed) {
          p.discarded = true;
          continue;
        }
        if (!attempt || attempt.stage === "PLANNED" || attempt.stage === "NOT_SENT") {
          // Never broadcast: safe to plan again, and nothing it was asked with can land. A record that says so
          // (NOT_SENT, PLANNED) proves it; a missing record proves it only for a plan this save's owner assigned
          // (ownedPlanId: written before any wallet request, and no other call can assign while one owns the save).
          // Any other missing record may be a sent plan whose link was lost (issue 81): never cleared, never planned
          // again on its own (UNRESOLVED).
          // Never on a journal whose lock is not exclusive: another context may be between this plan's assignment and
          // its write-ahead right now.
          if (!p.committed && (attempt || (ownsPlan(p) && !notExclusive(journal)))) {
            delete p.planId;
            delete p.ownedPlanId;
            delete p.notices;
          }
          continue;
        }
        // The notices of the fees its attempt went with (journaled with the write-ahead, replaced when it is sent
        // again): kept on the part, so a save with no onProgress, or resumed in another process, still has them.
        const notices = storedNotices(attempt.notices);
        if (notices.length) p.notices = notices;
        else delete p.notices;
        if (attempt.stage === "NOT_COMMITTED_PROVEN") {
          // Committed here: a reorg dropped it. Sent and never committed: it expired. Either way, never "not sent".
          if (p.committed) p.reorged = true;
          else if (!p.reorged) p.expired = true;
          delete p.planId;
          delete p.ownedPlanId;
          delete p.committed;
          delete p.committedAt;
          continue;
        }
        if (attempt.stage === "COMMITTED" && attempt.final !== false) {
          p.committed = true;
          p.final = true;
          delete p.reorged;
          delete p.expired;
          if (attempt.publication !== undefined) p.publication = attempt.publication;
          continue;
        }
        // A report for current.receipt: once per call, the receipt of an attempt on its way with a known hash and no
        // mined receipt kept (after a reload, or a wait that ran out). Never read to decide; a failed read writes
        // nothing.
        if (
          firstPass &&
          !p.committed &&
          (attempt.stage === "SUBMITTED" || attempt.stage === "SUBMISSION_POSSIBLE") &&
          isTransactionHash(attempt.txHash) &&
          (!attempt.receipt ||
            attempt.receipt.status === "none" ||
            lower(attempt.receipt.txHash) !== lower(attempt.txHash))
        ) {
          const got = await readReceipts(efs, [attempt.txHash], o);
          if (
            got.ok &&
            (await noteReceipt(journal, p.planId, attempt.txHash, got.value[0], {
              lock: r.lock,
              budget,
            })) === "BUSY"
          )
            break; // this part stays as last recorded
        }
        // Looked up in this save's lock, as this part (lookup.ts): its plan id, actions, bodies and deadline.
        const rec = await reconcileAttempt(
          efs,
          journal,
          p.planId,
          o,
          { lock: r.lock, part: p },
          budget,
        );
        if (budget.busy) break; // its verdict was not written: this part stays as last recorded
        // checkedAt (and so pastDeadline) only from a reconcile that read the admission at its basis: a decided
        // outcome, NOT_YET_DECIDABLE or REORGED. A failed read also carries its basis, but proves nothing about that
        // block, so it leaves the last judgement as it was (fail closed: no false "not committed there").
        const readAtBasis =
          rec.outcome !== "UNKNOWN" ||
          rec.reason?.code === "NOT_YET_DECIDABLE" ||
          rec.reason?.code === "REORGED";
        if (readAtBasis && rec.basis?.timestamp !== undefined)
          p.checkedAt = { blockNumber: rec.basis.blockNumber, timestamp: rec.basis.timestamp };
        if (rec.outcome === "COMMITTED") {
          p.committed = true;
          p.final = rec.final === true;
          delete p.reorged;
          delete p.expired;
          if (rec.publication !== undefined) p.publication = rec.publication;
          // The first block seen committed at: reconcile's basis, at or after the inclusion block. A verdict another
          // reconcile wrote first comes with no basis (reconcile.ts, unwritten): its block is the record's own.
          if (!p.committedAt && rec.basis)
            p.committedAt = { blockNumber: rec.basis.blockNumber, blockHash: rec.basis.blockHash };
          else if (!p.committedAt) {
            const won = await journal.get(p.planId);
            if (won?.stage === "COMMITTED" && won.committedAt) p.committedAt = won.committedAt;
          }
        } else if (rec.outcome === "NOT_COMMITTED_PROVEN") {
          // A part that was committed here, or already seen reorged, is proven dropped (REORGED_DROPPED): sending it
          // again is the person's call.
          if (p.committed) p.reorged = true;
          else if (!p.reorged) p.expired = true; // sent, never committed, past its deadline
          delete p.planId;
          delete p.ownedPlanId;
          delete p.committed;
          delete p.committedAt;
        } else {
          const kept = await journal.get(p.planId);
          if (kept?.stage === "COMMITTED") {
            // A read that proved nothing (it failed, or its endpoint was behind the block the admission was seen
            // at): reconcile left the attempt COMMITTED, and the part follows its attempt record. It stays
            // committed, not final, with the block it was seen at: "Saved · confirming", never back to "Saving".
            // The attempt's block is copied only when this save already knows its chain: with no genesisHash yet, the
            // stamp below would read the CURRENT chain's genesis, and a block from a chain since reset would then hold
            // every read on this one BEHIND.
            p.committed = true;
            p.final = kept.final !== false;
            if (kept.publication !== undefined) p.publication = kept.publication;
            if (!p.committedAt && kept.committedAt && r.genesisHash)
              p.committedAt = kept.committedAt;
            continue;
          }
          // Not decided, or reorged out after a COMMITTED: in flight again (sending it again is the user's
          // choice, never automatic). A reorg is remembered on the part, so every later progress says REORGED.
          if (rec.reason?.code === "REORGED") p.reorged = true;
          delete p.committed;
          delete p.committedAt;
          p.final = false;
          open = true;
        }
      }
      if (budget.busy || !open || Date.now() >= until) break; // no settle sleep after a BUSY
      firstPass = false;
      await sleep(o.pollMs ?? 1000);
    }
    // The chain a part's block belongs to, recorded with the first one (a floor for other clients on this chain only).
    const genesisHash =
      r.genesisHash ?? (parts.some((p) => p.committedAt) ? await genesisOf(efs, o) : undefined);
    return save(owner, { ...r, parts, ...(genesisHash ? { genesisHash } : {}) });
  };

  return { derive, save, owned, progress, snapshot, reconcileParts, olderStop };
}

/** An attempt's transaction hash and its kept receipt (when it is the one read for that hash), for current. */
const sentOf = (
  a: AttemptRecord | undefined,
): { txHash: Hex; receipt?: ReceiptSeen } | undefined => {
  if (!a || !isTransactionHash(a.txHash)) return undefined;
  const k = a.receipt;
  if (!k || typeof k.txHash !== "string" || lower(k.txHash) !== lower(a.txHash))
    return { txHash: a.txHash };
  const { txHash: _h, ...seen } = k;
  void _h;
  return { txHash: a.txHash, receipt: seen as ReceiptSeen };
};

/** STALE from a send: the ledger refuses this plan as it stands; `revert` (when known) says why, e.g. E_CAS. */
const staleReason = (sent: { reasons: readonly string[]; revert?: RevertInfo }): Reason => {
  const r = reason("STALE", "after-replan", sent.reasons.join("; "));
  return sent.revert ? { ...r, revert: sent.revert } : r;
};

export function sequenceOps(d: Deps) {
  const { efs } = d;
  const journal = scopedJournal(d.journal, journalScope(efs.deployment));
  const { save, owned, progress, snapshot, reconcileParts, olderStop } = sequenceCore(efs, journal);

  /**
   * Deliver an advisory event. The progress is built inside the guard from the record alone (no journal read), so
   * neither building nor delivering it can throw, reject, or change what the save does.
   */
  const tell = (o: SequenceOpts, build: () => SequenceProgress, e: SequenceEvent): void => {
    const on = o.onProgress;
    if (on) notify(() => on(build(), e));
  };

  /** Send options whose wallet hook also reports a "wallet-request" for `asked` (the write-ahead is down by then). */
  const asking = (
    o: SequenceOpts,
    r: SequenceRecord,
    asked: readonly number[],
    mode: "batch" | "sequential",
  ): SequenceOpts =>
    o.onProgress
      ? {
          ...o,
          onWalletRequest: () => {
            notify(o.onWalletRequest);
            tell(o, () => snapshot(r, { mode }, "SUBMISSION_POSSIBLE"), {
              kind: "wallet-request",
              parts: asked,
            });
          },
        }
      : o;

  /** The notices this writer has reported to a listener, per save (noticeLedger), for up to 1,024 saves. */
  const firstNotice = noticeLedger(1024);

  /**
   * Report a send that came back AMBIGUOUS after the wallet or node answered (a "wallet-answer"), before the settle
   * wait; and each notice of a send that may have gone out (SUBMITTED or AMBIGUOUS), the first time this save meets
   * it with these figures (a "notice").
   */
  const answered = (
    o: SequenceOpts,
    r: SequenceRecord,
    parts: readonly number[],
    mode: "batch" | "sequential",
    sent: { status: string; reason?: Reason; notices?: readonly Reason[] },
  ): void => {
    const mayBeOut = sent.status === "SUBMITTED" || sent.status === "AMBIGUOUS";
    for (const note of mayBeOut ? (sent.notices ?? []) : []) {
      if (!o.onProgress || !firstNotice(r.sequenceId, noticeKey(note))) continue;
      const stage = sent.status === "SUBMITTED" ? "SUBMITTED" : "SUBMISSION_POSSIBLE";
      tell(o, () => snapshot(r, { mode }, stage), { kind: "notice", parts, reason: note });
    }
    const why = walletAnswer(sent);
    if (!o.onProgress || !why) return;
    tell(o, () => snapshot(r, { mode, reason: why }, "SUBMISSION_POSSIBLE"), {
      kind: "wallet-answer",
      parts,
      reason: why,
    });
  };

  /** Report each part that `after` has committed and `before` had not. */
  const committedSince = (
    o: SequenceOpts,
    before: SequenceRecord,
    after: SequenceRecord,
    mode?: "batch" | "sequential",
  ): void => {
    if (!o.onProgress) return;
    after.parts.forEach((p, index) => {
      if (p.committed && !before.parts[index]?.committed)
        tell(o, () => snapshot(after, mode ? { mode } : {}), { kind: "committed", index });
    });
  };

  /**
   * The remaining parts in send order, grouped: a group of two or more goes out as one atomic EIP-5792 request, a
   * group of one by itself. Batches only for an atomic wallet, and only parts whose summed gas fits one
   * transaction (packBatches), at most the save's batchMax.
   */
  const groupsFor = async (
    r: SequenceRecord,
    remaining: readonly number[],
    o: SequenceOpts,
  ): Promise<number[][]> => {
    const one = remaining.map((i) => [i]);
    const a = d.authorizer;
    if (
      a.kind !== "eip1193" ||
      (o.batch ?? "auto") !== "auto" ||
      remaining.length < 2 ||
      r.batchMax === 1
    )
      return one;
    const g = gasPlanFor(efs.deployment);
    if (!g.ok) return one; // no gas model for this chain: nothing to judge a batch's size by
    if (!(await mayBatch(efs, a.provider, d.account))) return one;
    return packBatches(
      remaining.map((i) => r.parts[i] as SequencePart),
      g,
      r.batchMax,
    ).map((b) => b.map((k) => remaining[k] as number));
  };

  /**
   * The wallet approvals a save's parts take, counted as a review counts them (FolderReviewBase.prompts): one per part,
   * or with a wallet that runs calls atomically the batches the parts pack into (packBatches, the planners' gas setup).
   */
  const approvalsOf = async (parts: readonly SequencePart[], o: SequenceOpts): Promise<number> => {
    const a = d.authorizer;
    if (a.kind !== "eip1193" || (o.batch ?? "auto") !== "auto") return parts.length;
    const g = gasPlanFor(efs.deployment);
    if (!g.ok || !(await mayBatch(efs, a.provider, d.account))) return parts.length;
    return packBatches(parts, g).length;
  };

  /** Send what is left: gas-packed atomic EIP-5792 batches when the wallet runs calls atomically, else part by part. */
  const advance = async (
    owner: SaveOwner,
    r0: SequenceRecord,
    o: SequenceOpts,
    call: { sent: boolean; budget: LockBudget },
  ): Promise<SequenceProgress> => {
    const settleMs = o.settleMs ?? 60_000;
    const sendJournal = watchWriteAhead(journal, () => {
      call.sent = true;
    });
    // The parts sent are the parts this save recorded (a journal altered or written by another version is refused).
    if (r0.partsHash !== undefined && partsHashOf(r0.parts) !== r0.partsHash)
      throw new EfsFault(
        "RECORD_DAMAGED",
        "this save's parts in the journal are not the parts it recorded (altered, or written by another version): nothing was sent",
        { details: { sequenceId: r0.sequenceId } },
      );
    let r = await reconcileParts(owner, r0, o, 0, call.budget);
    committedSince(o, r0, r);
    // The account's lock was held past this call's budget while it wrote what it read: the last verified progress, and
    // no retry, plan or send in this call (issue 86).
    if (call.budget.busy) return progress(r, { reason: accountBusy(call.sent) });
    // A discarded part makes the save abandon-only: nothing is planned, sent or retried (reason DISCARDED).
    if (r.parts.some((p) => p.discarded && !p.committed)) return progress(r);
    if (r.state !== "COMPLETE" && r.state !== "ABANDONED") checkWalkVersion(r);
    // An older save (no ownership marker) never leaves here through a send: no funds resend, no plan, no batch. Its
    // proven parts were reconciled above, and it answers its progress, whatever its parts' path. olderStop only
    // chooses the reason: UNRESOLVED when work is left that no record proves safe (the way on is the person's separate
    // save, never this resume), else the plain progress of a part in flight. A record that needs fresh review anyway
    // (an older walk version) has already answered RECORD_DAMAGED.
    if (r.ownership !== OWNERSHIP)
      return (await olderStop(r))
        ? progress(r, { reason: unresolvedReason("older") })
        : progress(r);
    const a = d.authorizer;
    // A part in flight because its send was refused for funds goes again as the same plan (the person's click: only
    // resume reaches here with an attempt already made), through sendPlan's lock, twin guard and estimate; if the
    // original landed meanwhile, the estimate fails, nothing is sent, and reconcile finds it committed. Every other
    // part in flight waits for reconcile.
    if (r.state === "IN_FLIGHT") {
      for (let i = 0; i < r.parts.length; i++) {
        const part = r.parts[i] as SequencePart;
        if (part.committed || !part.planId) continue;
        const attempt = await journal.get(part.planId);
        if (!attempt || !fundsResendable(attempt)) continue;
        const resolved = await resolveMarkGuard(efs, r, i, o);
        if (!resolved.ok) return progress(r, { reason: resolved.reason });
        // The stored plan goes again only if it is this part's publication, the plan this part recorded (its deadline)
        // with this part's effects; sendPlan then re-derives its calldata.
        if (
          actionsHash(attempt.plan.actions) !== actionsHash(part.actions) ||
          attempt.plan.bodies.map(lower).join(",") !== part.bodies.map(lower).join(",") ||
          (part.deadline !== undefined && attempt.plan.deadline !== part.deadline) ||
          toJson(attempt.plan.effects) !== toJson(part.effects) ||
          (part.unpinAt &&
            (part.unpinAt.scope !== journalScope(attempt.plan) ||
              part.unpinAt.principal !== attempt.plan.principal ||
              part.unpinAt.nonce !== attempt.plan.nonce)) ||
          !sameGuard(attempt.plan.guard, resolved.value.guard)
        )
          throw new EfsFault(
            "RECORD_DAMAGED",
            `the plan stored for part ${i + 1} is not that part's publication: nothing was sent`,
            { details: { sequenceId: r.sequenceId, planId: part.planId } },
          );
        r = await save(
          owner,
          r,
          `sending part ${i + 1} of ${r.parts.length} again after a funds refusal`,
        );
        const sent = await sendPlan(
          efs,
          sendJournal,
          a,
          attempt.plan,
          asking(o, r, [i], "sequential"),
        );
        answered(o, r, [i], "sequential", sent);
        if (sent.status === "SUBMITTED")
          await noteReceipt(
            journal,
            attempt.planId,
            sent.txHash,
            await waitForReceipt(efs, sent.txHash, o, settleMs),
            { lock: d.lock, budget: call.budget },
          );
        const sentAt = r;
        // Wait the settle window only for a send this call may have made. ALREADY_ATTEMPTED (too close to the
        // deadline to send again) and NOT_SENT asked no wallet: settle at once, the original still undecided. Every
        // other AMBIGUOUS from sendPlan comes after its write-ahead (JOURNAL_UNAVAILABLE before it is NOT_SENT).
        const mayHaveSent =
          sent.status === "SUBMITTED" ||
          (sent.status === "AMBIGUOUS" && sent.reason.code !== "ALREADY_ATTEMPTED");
        r = await reconcileParts(owner, r, o, mayHaveSent ? settleMs : 0, call.budget);
        committedSince(o, sentAt, r, "sequential");
        if (call.budget.busy)
          return progress(r, { mode: "sequential", reason: accountBusy(call.sent) });
        // Not committed and not settled by a landed original: stop here, saying why (refused again, or not decided).
        if (!(r.parts[i] as SequencePart).committed && sent.status !== "STALE")
          return progress(r, {
            mode: "sequential",
            ...(sent.status === "AMBIGUOUS" || sent.status === "NOT_SENT"
              ? { reason: sent.reason }
              : sent.status === "BUSY"
                ? {
                    reason: reason(
                      "BUSY",
                      "transient",
                      "another submission for this account is in progress; try again once it finishes",
                    ),
                  }
                : {}),
          });
      }
    }
    if (r.state === "IN_FLIGHT" || r.state === "COMPLETE" || r.state === "ABANDONED")
      return progress(r);
    let mode: "batch" | "sequential" | undefined;
    const stopped = (): Promise<SequenceProgress> =>
      progress(r, { ...(mode ? { mode } : {}), reason: accountBusy(call.sent) });

    /** One atomic request for `g`. `again`: nothing went out and a smaller batch (or part by part) can go now. */
    const sendBatch = async (
      g: readonly number[],
    ): Promise<{ done: boolean; reason?: Reason; again?: boolean }> => {
      if (a.kind !== "eip1193") throw new EfsFault("INVARIANT", "a batch needs an EIP-1193 wallet");
      const planned = await d.planSequence(
        g.map((i) => partInput(r.parts[i] as SequencePart)),
        o,
      );
      if (planned.status !== "PLANNED") return { done: false, reason: planned.reason };
      const parts = r.parts.map((p) => ({ ...p }));
      g.forEach((i, k) => {
        (parts[i] as SequencePart).planId = (planned.plans[k] as Plan).id;
        (parts[i] as SequencePart).ownedPlanId = (planned.plans[k] as Plan).id;
        (parts[i] as SequencePart).deadline = (planned.plans[k] as Plan).deadline;
        delete (parts[i] as SequencePart).checkedAt;
        delete (parts[i] as SequencePart).reorged; // sent again: a new attempt, not the reorged one
        delete (parts[i] as SequencePart).expired;
        delete (parts[i] as SequencePart).notices;
      });
      r = await save(
        owner,
        { ...r, parts },
        g.length === r.parts.length
          ? "sending the remaining parts as one wallet request"
          : `sending parts ${(g[0] as number) + 1}–${(g[g.length - 1] as number) + 1} of ${r.parts.length} as one wallet request`,
      );
      const sent = await sendPlansAsBatch(
        efs,
        sendJournal,
        a.provider,
        planned.plans,
        asking(o, r, g, "batch"),
      );
      answered(o, r, g, "batch", sent);
      const status =
        sent.status === "SUBMITTED"
          ? await waitForBatch(a.provider, sent.batchId, { timeoutMs: settleMs })
          : undefined;
      const sentAt = r;
      r = await reconcileParts(
        owner,
        r,
        o,
        sent.status === "SUBMITTED" || sent.status === "AMBIGUOUS" ? settleMs : 0,
        call.budget,
      );
      committedSince(o, sentAt, r, "batch");
      const done = g.every((i) => (r.parts[i] as SequencePart).committed);
      const limit = done ? undefined : smallerBatch(g.length, sent, status);
      if (limit !== undefined && limit < (r.batchMax ?? Number.POSITIVE_INFINITY))
        r = await save(
          owner,
          { ...r, batchMax: limit },
          sent.status === "NOT_SENT" && sent.reason.code === "OVER_TX_GAS_CAP"
            ? `part ${(g[0] as number) + 1} alone is over the per-transaction cap: part by part from here on`
            : limit === 1
              ? "the wallet's batch failed: part by part from here on"
              : `the wallet's batch failed: at most ${limit} parts per request from here on`,
        );
      if (done) return { done };
      const why =
        sent.status === "NOT_SENT" || sent.status === "AMBIGUOUS"
          ? sent.reason
          : sent.status === "STALE"
            ? staleReason(sent)
            : sent.status === "BUSY"
              ? reason(
                  "BUSY",
                  "transient",
                  "another submission for this account is in progress; try again once it finishes",
                )
              : undefined;
      // Refused before anything went out for a reason its size or the wallet explains (not the person): go on.
      const again = sent.status === "NOT_SENT" && limit !== undefined && sent.walletCode !== 5750;
      return { done, ...(why ? { reason: why } : {}), ...(again ? { again } : {}) };
    };

    /**
     * Part `i` was refused as over the per-transaction cap, before anything was sent (NOT_SENT OVER_TX_GAS_CAP): its
     * statements hit lists longer than the planner could see. Cut it between its units and go on, when it has units,
     * no attempt of its plan reached a wallet, and the depth bound allows; else stop, a single unit as "never".
     */
    const overCap = async (
      i: number,
      planId: Hex,
      why: Reason,
    ): Promise<{ done: boolean; reason?: Reason; again?: boolean; resplit?: boolean }> => {
      const attempt = await journal.get(planId);
      const part = r.parts[i] as SequencePart;
      const reached =
        attempt !== undefined && attempt.stage !== "PLANNED" && attempt.stage !== "NOT_SENT";
      const depth = part.splitDepth ?? 0;
      const pieces =
        reached || depth >= MAX_SPLIT_DEPTH ? null : resplit(part, why.gas?.suggestedParts ?? 2);
      if (!pieces) {
        // Not cut: settle the part as any refused send is (a plan that never went out is dropped, so the save is
        // NOT_STARTED or PARTIAL; one that may have reached a wallet stays in flight).
        r = await reconcileParts(owner, r, o, 0, call.budget);
        const single = validUnits(part) && (part.units as readonly PartUnit[]).length === 1;
        return {
          done: false,
          reason: single
            ? {
                ...why,
                retry: "never",
                detail: `${why.detail ?? "over the per-transaction cap"} (it is one unit, a single statement or entry: it can't be split further)`,
              }
            : why,
        };
      }
      // Each piece's share of the part's measured gas (by actions), so a batch can still be packed with it: the pieces
      // of one part never fit one batch together (their sum is over the cap), but a piece and a neighbour may.
      const estimate = why.gas ? Number(why.gas.estimate) : undefined;
      const share = (n: number, of: number | undefined) =>
        of === undefined ? undefined : Math.ceil((of * n) / part.actions.length);
      const scale = estimate !== undefined && part.gas ? estimate / part.gas : undefined;
      // A guarded piece pays the guard's fixed term once more on its own (the part's estimate holds it once): added
      // to each guarded piece's share, the safe side.
      const plan = gasPlanFor(efs.deployment);
      const fixedOf = (p: SequencePart, all: boolean) =>
        p.guard?.length && plan.ok
          ? ((all ? (plan.model.total ?? plan.model) : plan.model).guard?.guardFixed ?? 0)
          : 0;
      const sized = pieces.map((p) => {
        const g = share(p.actions.length, estimate);
        const gas = g === undefined ? undefined : g + fixedOf(p, false);
        const t =
          part.total !== undefined && scale !== undefined
            ? share(p.actions.length, part.total * scale)
            : undefined;
        const total = t === undefined ? undefined : t + fixedOf(p, true);
        return {
          ...p,
          ...(gas !== undefined ? { gas } : {}),
          ...(total !== undefined ? { total } : {}),
        };
      });
      const parts = renumber([...r.parts.slice(0, i), ...sized, ...r.parts.slice(i + 1)]);
      const before = await approvalsOf(r.parts, o);
      r = await save(
        owner,
        { ...r, parts, partsHash: partsHashOf(parts) },
        `part ${i + 1} was too large for one transaction: split into ${pieces.length}`,
      );
      const now = await approvalsOf(r.parts, o);
      // More approvals than the review said: the person is told before any of them is asked.
      if (now > before && (o.resplit ?? "ask") === "ask")
        return {
          done: false,
          reason: {
            ...reason(
              "RESPLIT",
              "after-review",
              `part ${i + 1} was too large for one transaction and is now ${pieces.length}: the save needs ${now} approvals (it was ${before}); nothing more was sent`,
            ),
            prompts: { before, now },
          },
        };
      return { done: false, again: true, resplit: true };
    };

    /** Part `i` by itself: planned just in time, sent, and waited for. */
    const sendOne = async (
      i: number,
    ): Promise<{ done: boolean; reason?: Reason; again?: boolean; resplit?: boolean }> => {
      const resolved = await resolveMarkGuard(efs, r, i, o);
      if (!resolved.ok) return { done: false, reason: resolved.reason };
      const planned = await d.plan(partInput(resolved.value), o);
      if (planned.status !== "PLANNED") return { done: false, reason: planned.reason };
      const parts = r.parts.map((p) => ({ ...p }));
      (parts[i] as SequencePart).planId = planned.plan.id;
      (parts[i] as SequencePart).ownedPlanId = planned.plan.id;
      (parts[i] as SequencePart).deadline = planned.plan.deadline;
      delete (parts[i] as SequencePart).checkedAt;
      delete (parts[i] as SequencePart).reorged; // sent again: a new attempt, not the reorged one
      delete (parts[i] as SequencePart).expired;
      delete (parts[i] as SequencePart).notices;
      r = await save(owner, { ...r, parts }, `sending part ${i + 1} of ${r.parts.length}`);
      const sent = await sendPlan(
        efs,
        sendJournal,
        a,
        planned.plan,
        asking(o, r, [i], "sequential"),
      );
      if (sent.status === "NOT_SENT" && sent.reason.code === "OVER_TX_GAS_CAP")
        return overCap(i, planned.plan.id, sent.reason);
      answered(o, r, [i], "sequential", sent);
      // Bounded by settleMs, like the batch wait: when it runs out the part stays SUBMITTED (in flight, journaled),
      // never failed; reconcile settles it later from the ledger.
      if (sent.status === "SUBMITTED")
        await noteReceipt(
          journal,
          planned.plan.id,
          sent.txHash,
          await waitForReceipt(efs, sent.txHash, o, settleMs),
          { lock: d.lock, budget: call.budget },
        );
      const sentAt = r;
      r = await reconcileParts(
        owner,
        r,
        o,
        sent.status === "SUBMITTED" || sent.status === "AMBIGUOUS" ? settleMs : 0,
        call.budget,
      );
      committedSince(o, sentAt, r, "sequential");
      if ((r.parts[i] as SequencePart).committed) return { done: true };
      const why =
        sent.status === "NOT_SENT" || sent.status === "AMBIGUOUS"
          ? sent.reason
          : sent.status === "STALE"
            ? staleReason(sent)
            : sent.status === "BUSY"
              ? reason(
                  "BUSY",
                  "transient",
                  "another submission for this account is in progress; try again once it finishes",
                )
              : reason("NOT_YET_DECIDABLE", "after-reconcile", `part ${i + 1} is not decided yet`);
      return { done: false, reason: why };
    };

    // No fixed count (PM 2026-12-08 limits pass): the loop goes again only on progress that can't go on forever. A
    // re-group strictly lowers batchMax (a smaller batch than the one refused), which stops at 1; a re-split strictly
    // adds parts, cut between units (so at most the save's units) and at most MAX_SPLIT_DEPTH levels deep. An `again`
    // with neither stops here with its reason, so a wallet that refuses everything can never loop the save.
    for (;;) {
      const remaining = r.parts.flatMap((p, i) => (p.committed ? [] : [i]));
      let again = false;
      for (const g of await groupsFor(r, remaining, o)) {
        if (call.budget.busy) return stopped(); // no new send after a BUSY in this call
        mode = g.length > 1 ? "batch" : "sequential";
        const before = { batchMax: r.batchMax ?? Number.POSITIVE_INFINITY, parts: r.parts.length };
        const out: { done: boolean; reason?: Reason; again?: boolean; resplit?: boolean } =
          g.length > 1 ? await sendBatch(g) : await sendOne(g[0] as number);
        if (call.budget.busy) return stopped();
        if (out.done) continue;
        const progressed = out.resplit
          ? r.parts.length > before.parts
          : (r.batchMax ?? Number.POSITIVE_INFINITY) < before.batchMax;
        if (out.again && progressed) {
          again = true;
          break;
        }
        return progress(r, { mode, ...(out.reason ? { reason: out.reason } : {}) });
      }
      if (!again) break;
    }
    return progress(r, mode ? { mode } : {});
  };

  /** The save as stored, refused when missing or another account's (MISUSE). */
  const load = (id: Hex, r: SequenceRecord | undefined): SequenceRecord => {
    if (!r) throw new EfsFault("MISUSE", `no sequence ${id} in this journal`);
    if (r.lock !== d.lock)
      throw new EfsFault("MISUSE", "that sequence belongs to another account or deployment");
    return r;
  };

  /** BUSY's answer: the save as last recorded (a fresh read, never this call's copy), with BUSY. */
  const busy = async (id: Hex, sent = false): Promise<SequenceProgress> =>
    progress(load(id, await journal.getSequence(id)), { reason: saveBusy(sent) });

  /** Parts whose attempt is in flight (journaled and not decided): a part that has no attempt record has none. */
  const inFlight = async (r: SequenceRecord): Promise<boolean> => {
    for (const p of r.parts)
      if (p.planId && !p.committed && !p.discarded && (await journal.get(p.planId))) return true;
    return false;
  };

  return {
    /** Start a split save and carry it as far as it goes. */
    async runSequence(
      parts: readonly SequencePartInput[],
      o: SequenceOpts = {},
    ): Promise<SequenceProgress> {
      // Every throw from here says where the save stood (EfsFault.mayHaveSent and co.): never "nothing saved".
      const call = { sent: false, budget: lockBudget(o.waitForLock) };
      let stored: Hex | undefined;
      try {
        checkSendOpts(o);
        checkReviewed(o.reviewedAdvisory, d.lock);
        if (parts.length === 0) throw new EfsFault("MISUSE", "runSequence needs at least one part");
        const dep = efs.deployment;
        const refusedHere = notExclusive(journal);
        const seed = toJson({
          account: d.account,
          chainId: dep.chainId,
          ledger: dep.ledger,
          at: Date.now(),
          r: randomHex(),
          parts,
        });
        // Snapshot the reviewed data before returning control to a journal or
        // progress callback. The caller may reuse or clear the planner's arrays.
        const r = clone<SequenceRecord>({
          schema: "efs-sdk-sequence/1",
          sequenceId: keccak256(utf8Encode(seed)),
          lock: d.lock,
          chainId: dep.chainId,
          realmId: dep.realmId,
          ledger: dep.ledger,
          account: d.account,
          // Each part keeps its own deadline window: it is planned (and re-planned on resume) just before it is sent.
          parts: parts.map((p) => ({
            actions: p.actions,
            bodies: p.bodies,
            effects: p.effects,
            ...(p.deadlineSeconds !== undefined ? { deadlineSeconds: p.deadlineSeconds } : {}),
            ...(p.gas !== undefined ? { gas: p.gas } : {}),
            ...(p.total !== undefined ? { total: p.total } : {}),
            ...(validUnits(p) ? { units: p.units } : {}),
            ...(p.guard?.length ? { guard: p.guard } : {}),
            ...(p.unpinAt ? { unpinAt: p.unpinAt } : {}),
          })),
          state: "NOT_STARTED",
          // In the record's first write, before the save is visible to any other call (never added later).
          ownership: OWNERSHIP,
          history: [{ state: "NOT_STARTED", at: Date.now() }],
        });
        r.partsHash = partsHashOf(r.parts);
        // Before anything is written, planned or asked: a store this lock can't guard is refused for paid steps.
        if (refusedHere) return snapshot(r, { reason: notExclusiveReason() });
        const effect = sequenceEffect(r.parts);
        if (effect) r.effect = effect;
        // The save's lock is taken before its record exists anywhere: no other call can see it unowned.
        const got = await owned(d.lock, r.sequenceId, async (owner) => {
          await save(owner, r);
          stored = r.sequenceId;
          return advance(owner, r, o, call);
        });
        if ("value" in got) return got.value;
        return stored ? await busy(stored, call.sent) : snapshot(r, { reason: saveBusy(false) });
      } catch (e) {
        throw sequenceFault(e, {
          ...(stored ? { sequenceId: stored } : {}),
          mayHaveSent: call.sent,
          sequenceMayHaveSent: call.sent,
        });
      }
    },
    /**
     * Continue a sequence (settling any in-flight part first). The only call that may prompt. While another call owns
     * the save, BUSY at once: the save as last recorded, no wallet asked, nothing changed.
     */
    async resume(sequenceId: Hex, o: SequenceOpts = {}): Promise<SequenceProgress> {
      const call = { sent: false, budget: lockBudget(o.waitForLock) };
      // What the record said before this call. Undefined while it has not been read: missing (cleared, or in another
      // journal) or unreadable proves nothing, so the save may have gone out.
      let before: boolean | undefined;
      try {
        const got = await owned(d.lock, sequenceId, async (owner) => {
          const r = owner.expected;
          if (!r) throw new EfsFault("MISUSE", `no sequence ${sequenceId} in this journal`);
          before = recordMayHaveSent(r); // read before the lock check: another account's save may be on chain too
          if (r.lock !== d.lock)
            throw new EfsFault("MISUSE", "that sequence belongs to another account or deployment");
          checkSendOpts(o);
          checkReviewed(o.reviewedAdvisory, d.lock);
          if (r.state === "COMPLETE" || r.state === "ABANDONED") return await progress(r);
          // Before reconcileParts or a plan: no clear, assignment or wallet without an exclusive lock.
          if (notExclusive(journal)) return await progress(r, { reason: notExclusiveReason() });
          return await advance(owner, r, o, call);
        });
        return "value" in got ? got.value : await busy(sequenceId, call.sent);
      } catch (e) {
        throw sequenceFault(e, {
          sequenceId,
          mayHaveSent: call.sent,
          sequenceMayHaveSent: call.sent || (before ?? true),
        });
      }
    },
    /**
     * Settle a sequence from the ledger alone. Never prompts; safe on every app start. While another call owns the
     * save, BUSY: the save as last recorded, nothing changed (check it again later).
     */
    async reconcileSequence(sequenceId: Hex, o: SequenceOpts = {}): Promise<SequenceProgress> {
      const budget = lockBudget(o.waitForLock);
      const got = await owned(d.lock, sequenceId, async (owner) => {
        const r = await reconcileParts(owner, load(sequenceId, owner.expected), o, 0, budget);
        return progress(r, budget.busy ? { reason: accountBusy(false) } : {});
      });
      return "value" in got ? got.value : busy(sequenceId);
    },
    /** Sequences neither COMPLETE nor ABANDONED, for this account: what to offer to continue. */
    async pendingSequences(): Promise<SequenceProgress[]> {
      const open = await journal.openSequences(d.lock);
      const advisory = sharedAdvisory(journal);
      return Promise.all(open.map((r) => progress(r, { advisory: () => advisory(r.lock) })));
    },
    /**
     * Stop offering to continue. Committed parts stay on chain (nothing is undone). Refused while a part is in
     * flight: settle it first. BUSY while another call owns the save (nothing changed).
     */
    async abandon(sequenceId: Hex, o: SequenceOpts = {}): Promise<SequenceProgress> {
      const budget = lockBudget(o.waitForLock);
      const got = await owned(d.lock, sequenceId, async (owner) => {
        const r = await reconcileParts(owner, load(sequenceId, owner.expected), o, 0, budget);
        // Not checked to the end: never abandoned on a partial check (issue 86).
        if (budget.busy) return progress(r, { reason: accountBusy(false) });
        // A discarded part is no longer tracked, so it never blocks abandoning; a part genuinely in flight (an
        // attempt journaled and not decided) still does. A part with no attempt to track (UNRESOLVED) does not.
        if (r.state === "IN_FLIGHT" && (await inFlight(r)))
          return progress(r, {
            reason: reason(
              "IN_FLIGHT",
              "after-reconcile",
              "a part is still in flight; reconcile first",
            ),
          });
        if (r.state === "COMPLETE") return progress(r);
        return progress(await save(owner, { ...r, state: "ABANDONED" }, "abandoned by the caller"));
      });
      return "value" in got ? got.value : busy(sequenceId);
    },
    /**
     * Stop tracking an attempt whose record is damaged past recovery (reconcile answers RECORD_DAMAGED), under this
     * account's submission lock: a standalone attempt of this account, or a part of one of its open saves. The record
     * keeps its stage, plan, hash and history, and gains `discarded` (a local disposition, never a ledger verdict); a
     * save's part gains `discarded` too, and the save becomes abandon-only. Its other parts are untouched. Idempotent:
     * an attempt already discarded answers DISCARDED again, unchanged. REFUSED (INVALID) for an attempt reconcile can
     * read or one already settled; nothing is changed then. Never prompts or sends. BUSY while another call owns the
     * save the attempt is part of, or holds the account's lock (waitForLock as for send).
     */
    async discardDamagedAttempt(
      planId: Hex,
      o: { waitForLock?: boolean | number } = {},
    ): Promise<DiscardResult> {
      if (!isWord(planId))
        throw new EfsFault(
          "MISUSE",
          `discardDamagedAttempt takes a plan id (a 32-byte hex word); got ${String(planId)}`,
        );
      const refused = (detail: string, code: "INVALID" | "NOT_IN_JOURNAL" = "INVALID") =>
        ({
          kind: "efs.discard",
          planId,
          status: "REFUSED",
          reason: reason(code, "never", `${detail}; nothing was discarded`),
        }) as const;
      const id = lower(planId);
      const holder = async () =>
        (await journal.openSequences(d.lock)).find((q) =>
          q.parts.some((p) => isWord(p.planId) && lower(p.planId) === id),
        );
      const wait = o.waitForLock ?? false;
      const MOVED = Symbol("moved");
      /** Under the account's lock (and the save's, when `owner`): check, then mark the attempt and its part. */
      const discard = async (
        found: SequenceRecord | undefined,
        owner: SaveOwner | undefined,
      ): Promise<DiscardResult | typeof MOVED> => {
        const got = await journal.withLock(d.lock, wait, async () => {
          // The owner found first must still be the owner: the save's lock is taken before the account's, so a part
          // that moved to another save (or out of one) since then is found again, never marked on a stale copy.
          const seq = owner
            ? owner.expected && isOpenSequence(owner.expected)
              ? owner.expected
              : undefined
            : await holder();
          const index = seq
            ? seq.parts.findIndex((p) => isWord(p.planId) && lower(p.planId) === id)
            : -1;
          if ((found?.sequenceId ?? null) !== (index >= 0 ? (seq?.sequenceId ?? null) : null))
            return MOVED;
          const record = await journal.get(planId);
          if (!record)
            return refused("this journal holds no attempt with this plan id", "NOT_IN_JOURNAL");
          const part = index >= 0 ? seq?.parts[index] : undefined;
          // A part of this account's save, or this account's own attempt: never another account's.
          if (!part && recordLock(record.plan) !== d.lock)
            throw new EfsFault("MISUSE", "that attempt belongs to another account or deployment");
          const done: DiscardResult = {
            kind: "efs.discard",
            planId,
            status: "DISCARDED",
            ...(part && seq ? { sequenceId: seq.sequenceId } : {}),
            reason: reason("DISCARDED", "never", DISCARD_WORDS),
          };
          if (!isDiscarded(record)) {
            if (record.stage !== "SUBMISSION_POSSIBLE" && record.stage !== "SUBMITTED")
              return refused(
                `this attempt is ${String(record.stage)}: there is nothing in flight to discard`,
              );
            if (lookupOf(record, d.lock, planId, part).status !== "unrecoverable")
              return refused(
                "this attempt's record proves its lookup: reconcile settles it from the ledger",
              );
            const at = Date.now();
            const marked = await changeAttempt(journal, planId, undefined, { held: true }, (cur) =>
              // Only the record checked above: a record that moved on is found again, never marked from a copy.
              sameRecord(cur, record) ? discardedFrom(cur, at, d.lock) : undefined,
            );
            if (marked.status !== "written") return MOVED;
          } else if (part && !isLockKey(record.discarded?.lock)) {
            // A discard from before the owner lock (issue 90): its open save names it, so it gains that lock now.
            const marked = await changeAttempt(journal, planId, undefined, { held: true }, (cur) =>
              sameRecord(cur, record) ? withOwnerLock(cur, d.lock) : undefined,
            );
            if (marked.status !== "written") return MOVED;
          }
          // The save follows (again, after a restart that came between the two writes): only this part.
          if (seq && owner && part && !part.committed && !part.discarded) {
            const parts = seq.parts.map((p, i) =>
              i === index ? { ...p, discarded: true as const } : p,
            );
            await save(
              owner,
              { ...seq, parts },
              `part ${index + 1} discarded by the person: local tracking stopped, not a ledger verdict`,
            );
          }
          return done;
        });
        return got === "BUSY" ? { kind: "efs.discard", planId, status: "BUSY" } : got;
      };
      // Discover the owner first, take its lock, then the account's (sequence before account, always), and check
      // again under both. Ownership that changed in between is found again, a bounded number of times, then BUSY.
      for (let tries = 0; tries < 3; tries++) {
        const found = await holder();
        let out: DiscardResult | typeof MOVED;
        if (found) {
          const got = await journal.withLock(
            sequenceLockKey(found.lock, found.sequenceId),
            wait,
            async () => {
              const owner: SaveOwner = { expected: await journal.getSequence(found.sequenceId) };
              try {
                return await discard(found, owner);
              } catch (e) {
                if (e instanceof SaveTaken) return MOVED;
                throw e;
              }
            },
          );
          if (got === "BUSY") return { kind: "efs.discard", planId, status: "BUSY" };
          out = got;
        } else out = await discard(undefined, undefined);
        if (out !== MOVED) return out;
      }
      return { kind: "efs.discard", planId, status: "BUSY" };
    },
  };
}

/**
 * The batch size a failed atomic request of `k` parts leaves for the rest of the save, or undefined to keep it: a
 * wallet that refused the batch as too large (5740) or answered an error it gave no reason for, or reported the
 * batch failed (status 400 or above), halves it; a wallet that can't batch (or whose person declined the account
 * upgrade, 5750) goes part by part. The person's refusal (4001), a locked wallet and a lost connection keep it.
 */
function smallerBatch(
  k: number,
  sent: BatchSendResult,
  status: number | undefined,
): number | undefined {
  const half = Math.max(1, Math.floor(k / 2));
  if (sent.status === "NOT_SENT") {
    // The first part alone is over the per-transaction cap: part by part, where it can be re-split.
    if (sent.reason.code === "OVER_TX_GAS_CAP") return 1;
    if (sent.walletCode === 5740) return half;
    if ([4200, 5700, 5710, 5750, 5760, -32602].includes(sent.walletCode ?? 0)) return 1;
    return undefined;
  }
  if (sent.status === "AMBIGUOUS") return sent.reason.code === "RESPONSE_LOST" ? half : undefined;
  if (sent.status === "SUBMITTED" && status !== undefined && status >= 400) return half;
  return undefined;
}

/** How many times a planned part may be re-split, at most (each level at least doubles its pieces). */
export const MAX_SPLIT_DEPTH = 6;

/** Units that describe a part exactly: whole runs, at least one action each, covering every action in order. */
function validUnits(p: { actions: readonly unknown[]; units?: readonly PartUnit[] }): boolean {
  const u = p.units;
  if (!u || u.length === 0) return false;
  let n = 0;
  for (const x of u) {
    if (!Number.isSafeInteger(x.actions) || x.actions < 1 || typeof x.effect !== "object")
      return false;
    n += x.actions;
  }
  return n === p.actions.length;
}

/**
 * @internal A part too large for one transaction, cut into at most `pieces` parts of near-equal unit counts, in
 * order, only between units (never inside a folder entry's actions or between a statement and its registration).
 * Each piece carries its units' effects (a tag registration only when it carries nothing else) and no gas
 * figures (they are not known per piece). Null when the part can't be cut: no valid units, or a single unit.
 */
export function resplit(part: SequencePart, pieces: number): SequencePart[] | null {
  if (part.unpinAt || !validUnits(part)) return null;
  // Older planners supplied cut points even between an automatic mark and
  // its dependent placement. Never turn an intact legacy save into that split.
  if (
    part.effects.some((e) => e.code === "folders.mark") &&
    part.effects.some((e) => e.code === "files.create" || e.code === "files.link")
  )
    return null;
  const units = part.units as readonly PartUnit[];
  const k = Math.min(Math.max(2, Math.floor(pieces)), units.length);
  if (k < 2) return null;
  const out: SequencePart[] = [];
  let unit = 0;
  let action = 0;
  for (let i = 0; i < k; i++) {
    const take = Math.floor((units.length * (i + 1)) / k) - Math.floor((units.length * i) / k);
    const mine = units.slice(unit, unit + take);
    const n = mine.reduce((t, u) => t + u.actions, 0);
    const effects = mine.map((u) => u.effect);
    // Folder registrations describe distinct path prefixes. A later placement does not subsume them.
    const kept = effects.filter(
      (e) => e.code === "folders.register" || e.args["stage"] !== "register",
    );
    // the piece's own guard: exactly the heads of its own actions, re-indexed to the piece (never the parent's)
    const from = action;
    const guard = (part.guard ?? [])
      .filter((h) => h.action >= from && h.action < from + n)
      .map((h) => ({ ...h, action: h.action - from }));
    out.push({
      actions: part.actions.slice(action, action + n),
      bodies: part.bodies.slice(action, action + n),
      effects: kept.length ? kept : effects.slice(0, 1),
      units: mine,
      ...(part.deadlineSeconds !== undefined ? { deadlineSeconds: part.deadlineSeconds } : {}),
      ...(guard.length ? { guard } : {}),
      splitDepth: (part.splitDepth ?? 0) + 1,
    });
    unit += take;
    action += n;
  }
  return out;
}

/** Every effect's `part` / `parts` arguments (where it has them) set to its part's place in `parts`. */
function renumber(parts: readonly SequencePart[]): SequencePart[] {
  const total = String(parts.length);
  const fix = (e: EffectView, i: number): EffectView =>
    e.args["part"] !== undefined && e.args["parts"] !== undefined
      ? { ...e, args: { ...e.args, part: String(i + 1), parts: total } }
      : e;
  return parts.map((p, i) => ({
    ...p,
    effects: p.effects.map((e) => fix(e, i)),
    ...(p.units ? { units: p.units.map((u) => ({ ...u, effect: fix(u.effect, i) })) } : {}),
  }));
}

const partInput = (p: SequencePart): SequencePartInput => ({
  actions: p.actions,
  bodies: p.bodies,
  effects: p.effects,
  ...(p.units ? { units: p.units } : {}),
  ...(p.deadlineSeconds !== undefined ? { deadlineSeconds: p.deadlineSeconds } : {}),
  ...(p.gas !== undefined ? { gas: p.gas } : {}),
  ...(p.total !== undefined ? { total: p.total } : {}),
  ...(p.guard?.length ? { guard: p.guard } : {}),
  ...(p.unpinAt ? { unpinAt: p.unpinAt } : {}),
});

/**
 * Whether a stored plan's guard bytes are the ones this part's heads encode (a funds resend signs the stored plan, so
 * its guard must be this part's, byte for byte). A part whose heads form no grid has no such plan.
 */
function sameGuard(planned: Hex | undefined, heads: SequencePart["guard"]): boolean {
  try {
    return lower(planned ?? EMPTY_GUARD) === lower(encodeGuard(heads ?? []));
  } catch {
    return false;
  }
}

/** Sequences without a wallet: settle and list them before anyone connects (resume still needs the writer). */
export interface JournalView {
  /** Open sequences of one account, or of every account on this deployment. Never prompts; creates nothing. */
  pendingSequences(o?: { account?: Address }): Promise<SequenceProgress[]>;
  /** Settle a sequence from the ledger alone. Never prompts. */
  reconcileSequence(sequenceId: Hex, o?: SequenceOpts): Promise<SequenceProgress>;
}

/**
 * Open a journal without a writer: what an app shows after a reload, before the person reconnects ("Partially
 * saved (2 of 5) — Continue"). Continue then connects, creates the writer for `progress.account` and resumes; a
 * writer for another account refuses that sequence (MISUSE), never mixes the two up.
 */
export function openJournal(efs: Efs, config: { journal: Journal }): JournalView {
  const core = sequenceCore(efs, config.journal);
  const d = efs.deployment;
  const prefix = `${journalScope(d)}:`;
  return {
    async pendingSequences(o = {}) {
      const lock = o.account
        ? lockKey({ ...d, account: o.account.toLowerCase() as Address })
        : undefined;
      const open = await config.journal.openSequences(lock);
      const advisory = sharedAdvisory(config.journal);
      return Promise.all(
        open
          .filter((r) => r.lock.startsWith(prefix))
          .map((r) => core.progress(r, { advisory: () => advisory(r.lock) })),
      );
    },
    async reconcileSequence(sequenceId, o = {}) {
      const mine = (r: SequenceRecord | undefined): SequenceRecord => {
        if (!r?.lock.startsWith(prefix))
          throw new EfsFault(
            "MISUSE",
            `no sequence ${sequenceId} for this deployment in this journal`,
          );
        return r;
      };
      // The save's account is read from its record, then its lock taken (the same one a writer takes) and the record
      // read again under it: a writer's call on this save and this check are never both changing it.
      const found = mine(await config.journal.getSequence(sequenceId));
      const got = await core.owned(found.lock, sequenceId, async (owner) => {
        const r = mine(owner.expected);
        if (r.lock !== found.lock) throw new SaveTaken(sequenceId);
        const budget = lockBudget(o.waitForLock);
        const checked = await core.reconcileParts(owner, r, o, 0, budget);
        return core.progress(checked, budget.busy ? { reason: accountBusy(false) } : {});
      });
      if ("value" in got) return got.value;
      // Another call owns the save: skip it this time, as last recorded (it stays eligible for a later check).
      return core.progress(mine(await config.journal.getSequence(sequenceId)), {
        reason: saveBusy(false),
      });
    },
  };
}
