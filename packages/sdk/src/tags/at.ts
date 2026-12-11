// SPDX-License-Identifier: MIT
// One stance at (place, thing) under a Lens (v1 parity gap #3): "is this nsfw under my Lens?". Every Lens author's head
// at the TAG position, in one call at one block, under the tag Lens law (tags-0.1 §5.1).
import { type Basis, onEndpoint } from "../chain/pool.js";
import {
  checkLensSize,
  checkViewLensAt,
  type Efs,
  everyoneNotYet,
  type LensInput,
  lensArg,
  NO_AUTHORS,
  splitLens,
} from "../client.js";
import { type CallOpts, misuse, type Reason, reason } from "../core/errors.js";
import { type Hex, lower, type PrincipalId } from "../core/hex.js";
import type { Ctx, Evidence } from "../files/bytes.js";
import { selectionAgrees } from "../files/folders.js";
import { ledgerViewsAbi } from "../generated/abis.js";
import { PURPOSES } from "../generated/constants.js";
import { foldLoaded, foldReady } from "../names/fold.js";
import type { FoldStep } from "../names/links.js";
import { positionKey } from "../protocol/keys.js";
import { chainStatus, headState } from "../protocol/status.js";
import { callsIn } from "./filenames.js";
import { badReply, callOf, decoded, type TagTarget, thingOf } from "./plan.js";
import { placeId, type TopicPlace } from "./read.js";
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
       * True when the deciding Lens author says yes. False when they say "not this", AND when no Lens author has a
       * stance (`decider` null): nobody in the Lens says, which is not the crowd saying no (authorCount counts the
       * crowd's yeses).
       */
      applies: boolean;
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
 * The Lens: with no `lens`, the client's default Lens, as every other tag read; an empty Lens is MISUSE, as there.
 * tagAt has no default of its own, so an Everyone Lens, when ruled, lands where the other tag reads' does.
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
  if (split.everyone)
    return {
      kind: "efs.tagAt",
      status: "UNKNOWN",
      reason: everyoneNotYet("tagAt", "S2: tags and texts"),
      evidence: { attempts: [], requests: 0 },
    };
  const lensList = split.authors;
  if (lensList.length === 0) throw misuse(NO_AUTHORS);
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
  const r = await onEndpoint<{ number: number | null }[]>(
    efs._internal.pool,
    async (s) => {
      ctx.requests += 1;
      const [out] = await callsIn(s, basis.blockHash, [
        callOf(d.readers.ledgerViews, ledgerViewsAbi, "headsAt", [d.ledger, lensList, position]),
      ]);
      const h = decoded<[number, unknown, number, readonly RawHead[]]>(
        ledgerViewsAbi,
        "headsAt",
        out,
      );
      if (!h.ok) return h;
      const [status, , selectedIndex, heads] = h.value;
      if (heads.length !== lensList.length) return badReply("headsAt (one head per Lens author)");
      const states = heads.map((x) => headState(Number(x.state)));
      if (!selectionAgrees(chainStatus(Number(status)), Number(selectedIndex), states))
        return badReply("headsAt (its selection)");
      const stances: { number: number | null }[] = [];
      for (const [i, head] of heads.entries()) {
        const st = states[i];
        if (st === "BOUND") {
          // A yes about this thing names it as its target (TAG: target = role = the thing).
          if (lower(head.target) !== asked) return badReply("headsAt (a yes about another thing)");
          stances.push({ number: numberOf(1, Number(head.strength)) });
        } else if (st === "MASKED") stances.push({ number: numberOf(2, Number(head.strength)) });
        else if (st === "UNSET" || st === "RELEASED") stances.push({ number: null });
        else return badReply("headsAt (an unknown head state)");
      }
      return { ok: true, value: stances };
    },
    o,
  );
  const evidence: Evidence = {
    attempts: [...pin.evidence.attempts, ...r.attempts],
    requests: pin.evidence.requests + ctx.requests,
  };
  if (!r.ok) return { kind: "efs.tagAt", status: "UNKNOWN", reason: r.reason, basis, evidence };
  const authors = r.value.map((x, i) => ({ author: lensList[i] as PrincipalId, number: x.number }));
  const first = authors.find((a) => a.number !== null);
  return {
    kind: "efs.tagAt",
    status: "PRESENT",
    place: id,
    thing: asked,
    position,
    applies: first !== undefined && (first.number as number) >= 0,
    decider: first ? { author: first.author, number: first.number as number } : null,
    authors,
    basis,
    evidence,
  };
}
