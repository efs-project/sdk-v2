// SPDX-License-Identifier: MIT
// One stance at (place, thing) under a Lens (v1 parity gap #3): "is this nsfw under my Lens?". Every Lens author's head
// at the TAG position, in one call at one block, under the tag Lens law (tags-0.1 §5.1). A Lens ending with EVERYONE
// (S2): where no listed author has a stance, the position's exact yes-count (TopicLookupReader.authorCount) answers,
// in the same batch at the same block: it applies when anyone says yes.
import { type Basis, onEndpoint } from "../chain/pool.js";
import {
  checkLensSize,
  checkViewLensAt,
  type Efs,
  type LensInput,
  lensArg,
  NO_AUTHORS,
  splitLens,
} from "../client.js";
import { type CallOpts, misuse, type Reason, reason } from "../core/errors.js";
import { type Hex, lower, type PrincipalId } from "../core/hex.js";
import { type Ctx, EMPTY_BASIS, type Evidence } from "../files/bytes.js";
import { selectionAgrees } from "../files/folders.js";
import { ledgerViewsAbi, topicLookupReaderAbi } from "../generated/abis.js";
import { PURPOSES } from "../generated/constants.js";
import { foldLoaded, foldReady } from "../names/fold.js";
import type { FoldStep } from "../names/links.js";
import { positionKey } from "../protocol/keys.js";
import { chainStatus, headState } from "../protocol/status.js";
import { callsIn } from "./filenames.js";
import { badReply, callOf, decoded, type TagTarget, thingOf } from "./plan.js";
import { endpointFault, placeId, refusal, type TopicPlace } from "./read.js";
import { numberOf } from "./topics.js";

/** tagAt's options: the Lens (default: the client's default Lens, as the other tag reads) and the word fold. */
export interface TagAtOpts extends CallOpts {
  lens?: LensInput;
  /** Folds each typed word of a place given as words (default foldWord, as the other tag reads). */
  fold?: FoldStep;
}

/** What tagAt read: the Lens's answer at (place, thing), with every Lens author's stance, or why it can't be read. */
export type TagAt =
  | {
      kind: "efs.tagAt";
      status: "PRESENT";
      /** The place's id, the thing's word (a target given as a ref becomes its id), and their TAG position. */
      place: Hex;
      thing: Hex;
      position: Hex;
      /**
       * True when the deciding Lens author says yes. False when they say "not this". With no listed author's stance
       * (`decider` null): for a Lens of authors, false (nobody in the Lens says, which is not the crowd saying no); for a
       * Lens ending with EVERYONE, true when anyone says yes there now (`everyone.yes` > 0, `fromEveryone`).
       */
      applies: boolean;
      /** The answer came from everyone: no listed author has a stance, the Lens ends with EVERYONE and someone says yes. */
      fromEveryone?: true;
      /**
       * A Lens ending with EVERYONE whose listed authors have no stance: the position's exact counts (authorCount), the
       * authors who ever stated anything there and how many say yes now. Absent when a listed author decides (everyone
       * is never consulted then) and for a Lens of authors.
       */
      everyone?: { statements: bigint; yes: bigint };
      /** The first Lens author with a stance, and their number (≥ 0 a yes; ≤ −1 "not this"). Null: no Lens stance. */
      decider: { author: PrincipalId; number: number } | null;
      /**
       * Every Lens author's stance, in Lens order: their number, or null with none (never stated, or taken back). Each
       * `author` (and the decider's) is a PrincipalId: addressOf(author) gives a key principal's address back,
       * efs.lens.principalOf(address) makes one, and efs.lens.displayOf(author) is what to show.
       */
      authors: readonly { author: PrincipalId; number: number | null }[];
      basis: Basis;
      evidence: Evidence;
    }
  | {
      kind: "efs.tagAt";
      /** The deployment isn't verified, or no endpoint gave a reply that keeps the Lens law. */
      status: "UNKNOWN";
      reason: Reason;
      basis?: Basis;
      evidence: Evidence;
    };

type RawHead = { state: number; strength: number; target: Hex };

/**
 * Whether a tag applies at (place, thing) under a Lens: every Lens author's head at the TAG position, read in one
 * call at one block, under the tag Lens law (tags-0.1 §5.1). The first Lens author with a stance decides: a yes
 * applies, with their number; a "not this" does not, with their negative number. A stance taken back (RELEASED) and
 * none at all (UNSET) fall through to the next author.
 *
 * `applies: false, decider: null` means no Lens author has a stance, not that the crowd says no: the crowd is not
 * folded in (authorCount has its counts) until the vote counter exists.
 *
 * The Lens: with no `lens`, the client's default Lens, as every other tag read; an empty Lens is MISUSE, as there. A
 * Lens ending with EVERYONE (S2): the listed authors first, as above; when none has a stance, everyone answers from the
 * position's exact yes-count (`everyone`), read in the same batch at the same block, and `applies` is true when anyone
 * says yes (`fromEveryone`). A listed author's "not this" decides, so everyone is never consulted past it. `[EVERYONE]`
 * alone reads the count only (`authors` empty). A count the index can't vouch for is UNKNOWN, never "nobody".
 *
 * Every reply is checked: one head per Lens author, a selection that keeps the Lens law, a head state the ledger
 * writes, and a yes that names this thing as its target. One that does not is the endpoint's fault: the read moves
 * to the next endpoint, and is UNKNOWN when none gives one.
 *
 * The thing: 32 bytes of hex (an id, or a padded address), or a target as planTag takes it, which becomes the same
 * word planTag files it under: a FileRef its subject, a RevisionRef its record id, a FolderRef its directory, a topic
 * or a record its id, an address its padded address. So `tagAt(efs, topic, { kind: "file", subject })` reads what planTag with
 * that target wrote.
 *
 * MISUSE (thrown, never a status): a thing that is neither, an empty Lens, or a Lens of more than 64 authors, as in
 * the other tag reads.
 */
export async function tagAt(
  efs: Efs,
  place: TopicPlace,
  thing: Hex | TagTarget,
  o: TagAtOpts = {},
): Promise<TagAt> {
  let asked: Hex;
  if (thing !== null && typeof thing === "object") asked = thingOf(thing, "the thing").thing;
  else if (typeof thing === "string" && /^0x[0-9a-fA-F]{64}$/.test(thing)) asked = lower(thing);
  else
    throw misuse(
      "a thing is 32 bytes of hex (an id, or a padded address), or a target as planTag takes it: a FileRef, RevisionRef, FolderRef, { kind: 'topic', id }, { kind: 'record', id } or { kind: 'address', address }",
    );
  {
    const ready = foldReady(o.fold, place);
    const why = ready ? await foldLoaded(ready) : null;
    if (why)
      return {
        kind: "efs.tagAt",
        status: "UNKNOWN",
        reason: why,
        evidence: { attempts: [], requests: 0 },
      };
  }
  const { id, at } = placeId(efs, place, o.fold);
  checkViewLensAt(o.lens, at, "tagAt");
  const split = splitLens(lensArg(efs, o.lens));
  checkLensSize(efs, split.authors.length);
  const lensList = split.authors;
  if (lensList.length === 0 && !split.everyone) throw misuse(NO_AUTHORS);
  const position = lower(positionKey(PURPOSES.tag, id, asked));
  const pin = await efs.at("latest", o);
  if (pin.status !== "VERIFIED")
    return {
      kind: "efs.tagAt",
      status: "UNKNOWN",
      reason: pin.status === "UNKNOWN" ? pin.reason : reason("NOT_VERIFIED_DEPLOYMENT", "never"),
      evidence: pin.evidence,
    };
  const basis = pin.basis;
  const ctx: Ctx = { efs, requests: 0 };
  const d = efs.deployment;
  type Read = {
    stances: { number: number | null }[];
    counts: { statements: bigint; yes: bigint } | null;
    refused: { status: "UNKNOWN" | "INVALID"; reason: Reason } | null;
  };
  const lookup = d.readers.topicLookup;
  if (split.everyone && !lookup)
    throw misuse("this deployment names no topic lookup reader (it predates the tag release)");
  const r = await onEndpoint<Read>(
    efs._internal.pool,
    async (s) => {
      // The listed authors' heads, and, for a Lens ending with EVERYONE, the position's counts: one batch, one block.
      const calls = [
        ...(lensList.length > 0
          ? [
              callOf(d.readers.ledgerViews, ledgerViewsAbi, "headsAt", [
                d.ledger,
                lensList,
                position,
              ]),
            ]
          : []),
        ...(split.everyone
          ? [callOf(lookup as Hex, topicLookupReaderAbi, "authorCount", [position, EMPTY_BASIS])]
          : []),
      ];
      ctx.requests += calls.length;
      const outs = await callsIn(s, basis.blockHash, calls);
      const stances: { number: number | null }[] = [];
      if (lensList.length > 0) {
        const h = decoded<[number, unknown, number, readonly RawHead[]]>(
          ledgerViewsAbi,
          "headsAt",
          outs[0],
        );
        if (!h.ok) return h;
        const [status, , selectedIndex, heads] = h.value;
        if (heads.length !== lensList.length) return badReply("headsAt (one head per Lens author)");
        const states = heads.map((x) => headState(Number(x.state)));
        if (!selectionAgrees(chainStatus(Number(status)), Number(selectedIndex), states))
          return badReply("headsAt (its selection)");
        for (const [i, head] of heads.entries()) {
          const st = states[i];
          if (st === "BOUND") {
            // A yes about this thing names it as its target (TAG: target = role = the thing).
            if (lower(head.target) !== asked)
              return badReply("headsAt (a yes about another thing)");
            stances.push({ number: numberOf(1, Number(head.strength)) });
          } else if (st === "MASKED") stances.push({ number: numberOf(2, Number(head.strength)) });
          else if (st === "UNSET" || st === "RELEASED") stances.push({ number: null });
          else return badReply("headsAt (an unknown head state)");
        }
      }
      let counts: Read["counts"] = null;
      let refused: Read["refused"] = null;
      if (split.everyone) {
        const c = decoded<[{ status: number }, number, bigint, bigint]>(
          topicLookupReaderAbi,
          "authorCount",
          outs[lensList.length > 0 ? 1 : 0],
        );
        if (!c.ok) return c;
        const [q, coverage, statements, yes] = c.value;
        const fault = endpointFault(Number(q.status));
        if (fault) return { ok: false, retryElsewhere: true, reason: fault };
        refused = refusal(Number(q.status));
        if (!refused) {
          // PRESENT only with coverage COMPLETE (the list-coverage rule); else the endpoint's fault.
          if (Number(coverage) !== 3)
            return badReply("authorCount (a count served PRESENT not COMPLETE)");
          if (BigInt(yes) > BigInt(statements))
            return badReply("authorCount (more yeses than authors)");
          // A listed author who says yes is counted: a yes-count below the listed yeses is a lie.
          const listedYes = stances.filter((x) => x.number !== null && x.number >= 0).length;
          if (BigInt(yes) < BigInt(listedYes))
            return badReply("authorCount (fewer yeses than the Lens's)");
          counts = { statements: BigInt(statements), yes: BigInt(yes) };
        }
      }
      return { ok: true, value: { stances, counts, refused } };
    },
    o,
  );
  const evidence: Evidence = {
    attempts: [...pin.evidence.attempts, ...r.attempts],
    requests: pin.evidence.requests + ctx.requests,
  };
  if (!r.ok) return { kind: "efs.tagAt", status: "UNKNOWN", reason: r.reason, basis, evidence };
  const authors = r.value.stances.map((x, i) => ({
    author: lensList[i] as PrincipalId,
    number: x.number,
  }));
  const first = authors.find((a) => a.number !== null);
  const decided = {
    kind: "efs.tagAt" as const,
    status: "PRESENT" as const,
    place: id,
    thing: asked,
    position,
    authors,
    basis,
    evidence,
  };
  if (first)
    return {
      ...decided,
      applies: (first.number as number) >= 0,
      decider: { author: first.author, number: first.number as number },
    };
  if (!split.everyone) return { ...decided, applies: false, decider: null };
  // No listed author's stance, and the Lens ends with EVERYONE: the count decides, or the read can't.
  const c = r.value.counts;
  if (!c) {
    const why = r.value.refused?.reason ?? reason("NOT_YET_DECIDABLE", "transient");
    return { kind: "efs.tagAt", status: "UNKNOWN", reason: why, basis, evidence };
  }
  return {
    ...decided,
    applies: c.yes > 0n,
    decider: null,
    ...(c.yes > 0n ? { fromEveryone: true as const } : {}),
    everyone: c,
  };
}
