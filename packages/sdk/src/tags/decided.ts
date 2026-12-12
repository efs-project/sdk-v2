// SPDX-License-Identifier: MIT
// A setting decided by a poll (PM working ruling 2026-12-12; Codex's voting reply, planning
// Reviews/2026-12-12-voting-codex-reply.md). Any property K on a subject S may be handed to a poll: an author binds the
// companion key D(K) (decidedByKey, keyform.ts) on S to the poll file's exact revision record. effectiveProperty is
// the only answer to "what is K at S for this reader":
//   - places: S alone, or for theme (THEME_KEY, the one inheritable key) S and each path above it, nearest first; a
//     poll found above S decides only when its scope is "here-and-below";
//   - authors in Lens order; the everyone token is skipped, for K and for D alike (a pointer hands the value to a
//     poll, and from an unlisted author that is a stranger choosing what decides; a plain property or view is never
//     read from everyone either, PM ruling 1, 2026-12-11);
//   - the first author who says anything at either key decides. Within that author: a mask on K is "none"; a bound D
//     is the poll's winner; a masked D is their plain K if bound, else "none" (Codex point 4); else their plain K.
//     Only an author silent (or released) at both lets the next speak. K and D are read together, per author, at one
//     files-chain block: never two Lens reads.
//   - a bound D must name a revision record whose file is an efs-poll/2 poll stating exactly this realm, subject
//     (kind and id), K's role id and the rule most-votes/1 (the both-sides check: the pointer's author and the poll's
//     own effect must agree). Anything else is a named refusal (POLL_DOES_NOT_DECIDE_THIS), never absence. A failed
//     read, an unverifiable poll or a failed count is "unknown" with its stage: never the plain value, never unset.
// The poll is opened and counted by a PollReader, which the core never builds: an integration makes one (its
// createPollReader). The core knows only the reader's answer, checks it here and applies the rule.
// The four settings keys are MISUSE (refusePollDecided): efs/lenslist, efs/community and efs/osmaintainer are config,
// read from a fixed authority list and never through a Lens (James 2026-12-08); efs/view chooses data, so a vote
// must never decide whose records are read (PM 2026-12-12). Every other key may be poll-decided. loadView is not a
// poll read: a client reads the look as the effective theme, else the View's own theme field, else the app's.
import { type Basis, onEndpoint, type Session, type Step } from "../chain/pool.js";
import {
  checkLensSize,
  type Efs,
  type LensInput,
  lensArg,
  NO_AUTHORS,
  noListedAuthors,
  splitLens,
} from "../client.js";
import { type CallOpts, misuse, type Reason, reason } from "../core/errors.js";
import { type Address, type Hex, lower, type PrincipalId } from "../core/hex.js";
import { utf8Encode } from "../core/platform.js";
import type { Evidence } from "../deployment/pin.js";
import { type Ctx, type RevisionRef, typeName } from "../files/bytes.js";
import { FILES } from "../generated/constants.js";
import { foldLoaded, foldReady } from "../names/fold.js";
import type { FoldStep } from "../names/links.js";
import type { ReadOrder } from "./config.js";
import {
  decidedByKey,
  type PropertyKeyInput,
  propertyKeyReady,
  type ResolvedPropertyKey,
  refusePollDecided,
  resolvePropertyKey,
  THEME_KEY,
} from "./keyform.js";
import { type DisplayNameResult, displayNameAt, maxBytesOf } from "./names.js";
import { thingOf } from "./plan.js";
import {
  type AuthorHead,
  headsOf,
  type PropertySubject,
  type PropertyValueRead,
  readValues,
} from "./properties.js";
import { homeId, labelKey, labelLang, pathIds, textRecordId, topicTypesOf } from "./topics.js";
import { foldTyped } from "./typed.js";

// ---- what a poll states, as the core checks it

/** A poll choice's value: what the setting becomes when the choice wins (the shapes a property value takes). */
export type DecisionValue =
  | { kind: "text"; text: string }
  | { kind: "revision"; id: Hex }
  | { kind: "file"; id: Hex }
  | { kind: "record"; id: Hex }
  | { kind: "address"; address: Address };
/** The subject a poll says it decides. The id is always a 32-byte word, including an address's home. */
export type DecisionSubject = DecisionEffect["subject"];
/** What a poll says it decides: in which files realm, on which subject, which key (its role id), by which rule. */
export interface DecisionEffect {
  realm: Hex;
  subject: { kind: "file" | "folder" | "topic" | "address" | "revision" | "record"; id: Hex };
  key: Hex;
  valueKind: "record" | "subject" | "address";
  scope: "here" | "here-and-below";
  rule: { name: "most-votes"; version: 1 };
  round: Hex;
}
/** The one rule this SDK applies: most votes, the earliest tied choice on a tie, choice 0 with no votes. */
export const MOST_VOTES_RULE: { readonly name: "most-votes"; readonly version: 1 } = Object.freeze({
  name: "most-votes",
  version: 1,
});

/**
 * The rule most-votes/1: the choice with the most votes; a tie goes to the earliest of the tied choices (the
 * curator's order); with no votes at all, choice 0. `decidedBy` says which.
 */
export function mostVotes(counts: readonly bigint[]): {
  index: number;
  decidedBy: "votes" | "tie" | "no-votes";
} {
  let best = 0;
  for (let i = 1; i < counts.length; i++)
    if ((counts[i] as bigint) > (counts[best] as bigint)) best = i;
  const top = counts[best] ?? 0n;
  if (top === 0n) return { index: 0, decidedBy: "no-votes" };
  return { index: best, decidedBy: counts.filter((c) => c === top).length > 1 ? "tie" : "votes" };
}

/**
 * What a PollReader found for one poll revision: the poll's stated effect, its choices and their counts (read at one
 * block of the chain it is counted on, `countBasis`), or why not and at which stage ("poll": the file is not a poll
 * that decides anything, or could not be opened; "count": its tally could not be read).
 */
export type PollReading =
  | (DecisionIdentity & {
      ok: true;
      /** The poll file's format word (only an efs-poll/2 poll has an effect). */
      format: "efs-poll/2";
      effect: DecisionEffect;
      choices: readonly { label: string; value: DecisionValue }[];
      counts: readonly bigint[];
      total: bigint;
      countBasis: Basis;
      evidence: Evidence;
    })
  | { ok: false; stage: "poll" | "count"; reason: Reason; evidence: Evidence };

/** The counter key and its original publisher are independent of the author who adopted this revision. */
interface DecisionIdentity {
  publisher: PrincipalId;
  pollId: Hex;
  counter: Address;
  gate: { address: Address; name: string; kind: string; codehash?: Hex | null } & (
    | { label: "TEST" }
    | { label: "VERIFIED_HUMANS"; generation: bigint; currentGeneration: boolean }
  );
}

/** @internal The property position and files-chain basis at which the pointer was selected. */
export interface PollSelection {
  subject: DecisionSubject;
  key: Hex;
  up: number;
  basis?: Basis;
}
/**
 * Opens and counts a poll for effectiveProperty and nameToShow. The core never builds one: an integration does (its
 * createPollReader). A read with none answers "unknown" wherever a pointer decides. A custom reader is trusted
 * application code: it must authenticate the file, publisher, references, gate and tally at the specified bases.
 */
export interface PollReader {
  readonly kind: "efs.pollReader";
  /** Open that poll revision exactly, and read its tally. Never throws for what it read. */
  read(efs: Efs, poll: RevisionRef, o: CallOpts, selection?: PollSelection): Promise<PollReading>;
}

// ---- the decision, with no chain

/** @internal One author's head at one key, as the decision sees it. */
export type HeadSays = "BOUND" | "MASKED" | "NONE";
/** @internal Which cell decides, and how: K's value, "none", D's pointer, or nobody said anything. */
export type CellDecision =
  | { say: "value" | "none" | "pointer"; place: number; author: number }
  | { say: "unset" };

/**
 * @internal The decision over the grid k[place][author] (K's heads) and d[place][author] (D(K)'s), in the read's
 * order ("nearest": places outer; "author": authors outer). The first cell where K or D says anything decides: a mask
 * on K is none; else a bound D is the pointer; else a masked D is the plain K if bound, else none; else a bound K is
 * the value. A cell silent at both lets the next speak.
 */
export function decideGrid(
  k: readonly (readonly HeadSays[])[],
  d: readonly (readonly HeadSays[])[],
  order: ReadOrder,
): CellDecision {
  const cell = (p: number, a: number): CellDecision | null => {
    const ks = k[p]?.[a] ?? "NONE";
    const ds = d[p]?.[a] ?? "NONE";
    if (ks === "MASKED") return { say: "none", place: p, author: a };
    if (ds === "BOUND") return { say: "pointer", place: p, author: a };
    if (ds === "MASKED") return { say: ks === "BOUND" ? "value" : "none", place: p, author: a };
    if (ks === "BOUND") return { say: "value", place: p, author: a };
    return null;
  };
  const places = k.length;
  const authors = k[0]?.length ?? 0;
  if (order === "nearest") {
    for (let p = 0; p < places; p++)
      for (let a = 0; a < authors; a++) {
        const c = cell(p, a);
        if (c) return c;
      }
  } else {
    for (let a = 0; a < authors; a++)
      for (let p = 0; p < places; p++) {
        const c = cell(p, a);
        if (c) return c;
      }
  }
  return { say: "unset" };
}

/**
 * @internal The both-sides check: why a poll reading does not decide (realm, subject, key) by the rule this SDK
 * applies, or null when it does. Repeat the target check for externally supplied readers.
 */
export function readingRefusal(
  r: Extract<PollReading, { ok: true }>,
  want: PollSelection & { realm: Hex },
): string | null {
  if (r.format !== "efs-poll/2") return `${r.format} is a question with no effect`;
  const e = r.effect;
  if (lower(e.realm) !== lower(want.realm)) return "the poll decides in another files realm";
  if (e.subject.kind !== want.subject.kind || lower(e.subject.id) !== lower(want.subject.id))
    return `the poll decides another subject (${e.subject.kind} ${e.subject.id})`;
  if (lower(e.key) !== lower(want.key)) return `the poll decides another key (${e.key})`;
  if (e.scope !== "here" && e.scope !== "here-and-below")
    return `the poll's scope ${String(e.scope)} is not one this SDK reads`;
  if (want.up > 0 && e.scope !== "here-and-below")
    return "the poll decides here only, and this place is below it";
  if (e.rule.name !== MOST_VOTES_RULE.name || e.rule.version !== MOST_VOTES_RULE.version)
    return `the poll's rule ${e.rule.name}/${e.rule.version} is not one this SDK applies`;
  if (r.choices.length < 2 || r.choices.length > 256)
    return "a decision poll needs 2 to 256 choices";
  if (r.counts.length !== r.choices.length)
    return "the poll's tally does not have one count per choice";
  let total = 0n;
  for (const count of r.counts) {
    if (typeof count !== "bigint" || count < 0n) return "the poll has an invalid count";
    total += count;
  }
  if (total !== r.total) return "the poll's counts do not add up to its total";
  if (r.gate?.label !== "VERIFIED_HUMANS" && r.gate?.label !== "TEST")
    return "the reader supplied no accepted gate";
  if (
    !r.countBasis ||
    (want.basis &&
      r.countBasis.chainId === want.basis.chainId &&
      (r.countBasis.blockNumber !== want.basis.blockNumber ||
        lower(r.countBasis.blockHash) !== lower(want.basis.blockHash)))
  )
    return "the reader did not count at the selected block";
  return null;
}

// ---- the read

/** Where an answer was stated: the place's id, and how far up from the subject (0: the subject itself). */
export interface EffectivePlace {
  id: Hex;
  up: number;
}
/** @internal A place to read, with the subject a poll there must state. */
export type DecisionPlace = { id: Hex; up: number; expect: DecisionSubject };

/** A poll's decision, as effectiveProperty reports it. */
export interface PollDecision extends DecisionIdentity {
  /** The poll file's exact revision, as the pointer names it. */
  poll: RevisionRef;
  winner: { index: number; label: string; value: DecisionValue };
  tally: { counts: readonly bigint[]; total: bigint };
  /** votes: most votes; tie: the earliest of the tied choices; no-votes: nobody voted, choice 0. */
  decidedBy: "votes" | "tie" | "no-votes";
  /** The count chain's block the tally was read at. */
  countBasis: Basis;
}

interface EffectiveBase {
  kind: "efs.effectiveProperty";
  /** The subject's id (a path's id for words, a home's for an address). */
  subject: Hex;
  /** K's role id, and the key as asked, resolved in its lane. */
  keyId: Hex;
  key: ResolvedPropertyKey;
  evidence: Evidence;
}
export type EffectiveResult =
  /** The deciding author's plain value of K. */
  | (EffectiveBase & {
      status: "value";
      value: PropertyValueRead;
      target: Hex;
      author: PrincipalId;
      place: EffectivePlace;
      basis: Basis;
    })
  /** The deciding author points K at a poll: its winner, by most-votes/1, read at `countBasis`. */
  | (EffectiveBase & {
      status: "poll";
      author: PrincipalId;
      place: EffectivePlace;
      basis: Basis;
    } & PollDecision)
  /** The deciding author says "none here": a mask on K, or a masked D with no plain K of theirs. */
  | (EffectiveBase & { status: "none"; author: PrincipalId; place: EffectivePlace; basis: Basis })
  /**
   * No listed author says anything at K or D (proven at `basis`). A Lens that is the everyone token alone reads
   * nothing: `reason` NO_LISTED_AUTHORS, no basis.
   */
  | (EffectiveBase & { status: "unset"; reason?: Reason; basis?: Basis })
  /**
   * Not known: the pointer read failed ("pointer"), the poll could not be opened or does not decide this
   * ("poll", POLL_DOES_NOT_DECIDE_THIS when it is refused by name), or its tally could not be read ("count").
   * `author`, `place` and `poll` name the pointer when one was found. A fold failure precedes key and subject IDs.
   */
  | (Pick<EffectiveBase, "kind" | "evidence"> &
      Partial<Pick<EffectiveBase, "subject" | "keyId" | "key">> & {
        status: "unknown";
        reason: Reason;
        stage: "pointer" | "poll" | "count";
        author?: PrincipalId;
        place?: EffectivePlace;
        poll?: RevisionRef;
        basis?: Basis;
      });

/** @internal What one read of the grid found, before the poll is opened. */
export type GridFound =
  | { say: "unset" }
  | { say: "none"; place: number; author: PrincipalId }
  | { say: "value"; place: number; author: PrincipalId; value: PropertyValueRead; target: Hex }
  | { say: "pointer"; place: number; author: PrincipalId; revision: Hex }
  | { say: "not-a-poll"; place: number; author: PrincipalId; why: string };

const says = (h: AuthorHead): HeadSays => h.state;

/**
 * @internal The grid read on one endpoint at the basis: K's and D(K)'s heads at every place for every author, in one
 * batch, the decision, then the deciding value read back (K's value, or D's record checked to be a revision).
 */
export async function gridAt(
  ctx: Ctx,
  s: Session,
  basis: Basis,
  principals: readonly PrincipalId[],
  places: readonly { id: Hex }[],
  key: Hex,
  decided: Hex,
  order: ReadOrder,
): Promise<Step<GridFound>> {
  const cells = places.flatMap((p) => [
    { subject: p.id, key },
    { subject: p.id, key: decided },
  ]);
  const h = await headsOf(ctx, s, basis, principals, cells);
  if (!h.ok) return h;
  const kh = places.map((_, p) => h.value[2 * p] as AuthorHead[]);
  const dh = places.map((_, p) => h.value[2 * p + 1] as AuthorHead[]);
  const c = decideGrid(
    kh.map((r) => r.map(says)),
    dh.map((r) => r.map(says)),
    order,
  );
  if (c.say === "unset") return { ok: true, value: { say: "unset" } };
  const author = principals[c.author] as PrincipalId;
  if (c.say === "none") return { ok: true, value: { say: "none", place: c.place, author } };
  const head = (c.say === "value" ? kh : dh)[c.place]?.[c.author] as AuthorHead & {
    state: "BOUND";
  };
  if (c.say === "pointer" && head.kind !== FILES.targetKind.RECORD)
    return {
      ok: true,
      value: {
        say: "not-a-poll",
        place: c.place,
        author,
        why: "the pointer names a file or an address, not a poll's revision",
      },
    };
  const v = await readValues(ctx, s, basis, [{ author, target: head.target, kind: head.kind }]);
  if (!v.ok) return v;
  const value = (v.value[0] as { value: PropertyValueRead }).value;
  if (c.say === "value")
    return {
      ok: true,
      value: { say: "value", place: c.place, author, value, target: lower(head.target) },
    };
  const type = value.kind === "record" ? typeName(ctx.efs, value.typeId) : "text/1";
  if (type !== "files-root/1" && type !== "files-child/1")
    return {
      ok: true,
      value: {
        say: "not-a-poll",
        place: c.place,
        author,
        why: `the pointer names a ${type ?? "record of an unknown Type"}, not a poll's revision`,
      },
    };
  return {
    ok: true,
    value: { say: "pointer", place: c.place, author, revision: lower(head.target) },
  };
}

/** @internal A found pointer's poll, opened, checked on both sides and counted: a decision, or why not. */
export async function pollDecision(
  efs: Efs,
  revision: Hex,
  want: PollSelection,
  polls: PollReader | undefined,
  o: CallOpts,
): Promise<
  | { ok: true; decision: PollDecision; evidence: Evidence }
  | { ok: false; stage: "poll" | "count"; reason: Reason; evidence: Evidence }
> {
  const poll: RevisionRef = { kind: "revision", recordId: revision as RevisionRef["recordId"] };
  const none: Evidence = { attempts: [], requests: 0 };
  if (!polls)
    return {
      ok: false,
      stage: "poll",
      reason: reason("UNSUPPORTED_PROFILE", "never", "no poll reader was given (createPollReader)"),
      evidence: none,
    };
  const r = await polls.read(efs, poll, o, want);
  if (!r.ok) return r;
  const why = readingRefusal(r, {
    realm: efs.deployment.realmId,
    ...want,
  });
  if (why)
    return {
      ok: false,
      stage: "poll",
      reason: reason("POLL_DOES_NOT_DECIDE_THIS", "never", why),
      evidence: r.evidence,
    };
  const w = mostVotes(r.counts);
  const choice = r.choices[w.index] as { label: string; value: DecisionValue };
  return {
    ok: true,
    decision: {
      poll,
      publisher: r.publisher,
      counter: r.counter,
      pollId: r.pollId,
      gate: r.gate,
      winner: { index: w.index, label: choice.label, value: choice.value },
      tally: { counts: r.counts, total: r.total },
      decidedBy: w.decidedBy,
      countBasis: r.countBasis,
    },
    evidence: r.evidence,
  };
}

const sum = (...es: Evidence[]): Evidence => ({
  attempts: es.flatMap((e) => e.attempts),
  requests: es.reduce((n, e) => n + e.requests, 0),
});

/** @internal One poll-aware read at the latest verified block: the grid, then the poll if a pointer decides. */
export type DecidedRead =
  | { status: "unset"; basis: Basis; evidence: Evidence }
  | { status: "none"; place: number; author: PrincipalId; basis: Basis; evidence: Evidence }
  | {
      status: "value";
      place: number;
      author: PrincipalId;
      value: PropertyValueRead;
      target: Hex;
      basis: Basis;
      evidence: Evidence;
    }
  | {
      status: "poll";
      place: number;
      author: PrincipalId;
      decision: PollDecision;
      basis: Basis;
      evidence: Evidence;
    }
  | {
      status: "unknown";
      stage: "pointer" | "poll" | "count";
      reason: Reason;
      place?: number;
      author?: PrincipalId;
      poll?: RevisionRef;
      basis?: Basis;
      evidence: Evidence;
    };

/** @internal The poll-aware read: authors already listed (never everyone). */
export async function decidedRead(
  efs: Efs,
  principals: readonly PrincipalId[],
  places: readonly DecisionPlace[],
  key: Hex,
  o: CallOpts & { order: ReadOrder; polls?: PollReader | undefined },
): Promise<DecidedRead> {
  const decided = decidedByKey({ roleId: key }).id; // MISUSE for a settings key (refusePollDecided)
  const pin = await efs.at("latest", o);
  if (pin.status !== "VERIFIED")
    return {
      status: "unknown",
      stage: "pointer",
      reason: pin.status === "UNKNOWN" ? pin.reason : reason("NOT_VERIFIED_DEPLOYMENT", "never"),
      evidence: pin.evidence,
    };
  const basis = pin.basis;
  const ctx: Ctx = { efs, requests: 0 };
  const r = await onEndpoint(
    efs._internal.pool,
    (s) => gridAt(ctx, s, basis, principals, places, key, decided, o.order),
    o,
  );
  const evidence: Evidence = {
    attempts: [...pin.evidence.attempts, ...r.attempts],
    requests: ctx.requests,
  };
  if (!r.ok) return { status: "unknown", stage: "pointer", reason: r.reason, basis, evidence };
  const f = r.value;
  if (f.say === "unset") return { status: "unset", basis, evidence };
  if (f.say === "none")
    return { status: "none", place: f.place, author: f.author, basis, evidence };
  if (f.say === "value")
    return {
      status: "value",
      place: f.place,
      author: f.author,
      value: f.value,
      target: f.target,
      basis,
      evidence,
    };
  if (f.say === "not-a-poll")
    return {
      status: "unknown",
      stage: "poll",
      reason: reason("POLL_DOES_NOT_DECIDE_THIS", "never", f.why),
      place: f.place,
      author: f.author,
      basis,
      evidence,
    };
  const at = places[f.place] as DecisionPlace;
  const poll: RevisionRef = { kind: "revision", recordId: f.revision as RevisionRef["recordId"] };
  const p = await pollDecision(
    efs,
    f.revision,
    { subject: at.expect, key, up: at.up, basis },
    o.polls,
    o,
  );
  if (!p.ok)
    return {
      status: "unknown",
      stage: p.stage,
      reason: p.reason,
      place: f.place,
      author: f.author,
      poll,
      basis,
      evidence: sum(evidence, p.evidence),
    };
  return {
    status: "poll",
    place: f.place,
    author: f.author,
    decision: p.decision,
    basis,
    evidence: sum(evidence, p.evidence),
  };
}

/** @internal The word a decided value states, as a PROPERTY target would (a text: its text/1 record id). */
export function decisionWord(efs: Efs, v: DecisionValue): Hex {
  switch (v.kind) {
    case "text":
      return lower(textRecordId(topicTypesOf(efs.deployment), v.text));
    case "address":
      return `0x${"0".repeat(24)}${lower(v.address).slice(2)}` as Hex;
    default:
      return lower(v.id);
  }
}

/** @internal A Lens's listed authors for a poll-aware read: the everyone token skipped; null for the token alone. */
export function listedAuthors(
  efs: Efs,
  lens: LensInput | undefined,
  what: string,
): PrincipalId[] | null {
  // Skip everyone for both keys: an unlisted author must not choose the poll; K follows propertyOf.
  const s = splitLens(lensArg(efs, lens));
  if (s.authors.length === 0) {
    if (s.everyone) return null;
    throw misuse(`${what}: ${NO_AUTHORS}`);
  }
  checkLensSize(efs, s.authors.length, what);
  return s.authors;
}

/** @internal The read's order: "nearest" (the default, James 2026-12-08) or "author". */
export function orderOf(v: unknown, what: string): ReadOrder {
  if (v === undefined) return "nearest";
  if (v !== "nearest" && v !== "author")
    throw misuse(`${what}: order is "nearest" (the default) or "author"`);
  return v;
}

/** The role id of THEME_KEY, the one inheritable key. */
const THEME_ID: Hex = resolvePropertyKey(THEME_KEY).id;
/**
 * @internal The places a subject's key is read at, nearest first, each with the subject a poll there must state.
 * theme walks a path's places up to its first word; every other key, and any subject not given by its words, is
 * read at the subject alone.
 */
export function decisionPlaces(
  efs: Efs,
  subject: PropertySubject,
  key: Hex,
  fold?: FoldStep,
): DecisionPlace[] {
  const t = topicTypesOf(efs.deployment);
  if (Array.isArray(subject)) {
    if (subject.length === 0) throw misuse("a topic is at least one word");
    const words = (subject as readonly unknown[]).map((w, i) => foldTyped(w, i, fold).word);
    const ids = pathIds(t, words).map((id) => lower(id));
    const own = ids.at(-1) as Hex;
    const walk = lower(key) === THEME_ID ? [...ids].reverse() : [own];
    return walk.map((id, up) => ({ id, up, expect: { kind: "topic", id } }));
  }
  const k = (subject as { kind?: unknown } | null)?.kind;
  if (k === "home" || k === "address") {
    const address = lower((subject as { address: Address }).address) as Address;
    if (!/^0x[0-9a-f]{40}$/.test(address)) throw misuse("an address is 20 bytes");
    const id = homeId(address);
    return [{ id, up: 0, expect: { kind: "address", id } }];
  }
  const id = lower(thingOf(subject as Parameters<typeof thingOf>[0], "the subject").thing);
  if (k !== "file" && k !== "folder" && k !== "topic" && k !== "revision" && k !== "record")
    throw misuse("invalid property subject");
  return [{ id, up: 0, expect: { kind: k, id } }];
}

/** @internal Retain the typed words or the exact reference across async decision checks. */
export function decisionSubject(subject: PropertySubject): PropertySubject {
  return Array.isArray(subject) ? [...subject] : ({ ...subject } as PropertySubject);
}

/** @internal A named key always uses the ruled fold. A subject can supply its own. Both share one data load. */
export function decisionFold(
  key: PropertyKeyInput,
  subject: PropertySubject,
  fold?: FoldStep,
): Promise<Reason | null> | null {
  const ready = propertyKeyReady(key) ?? foldReady(fold, subject);
  return ready ? foldLoaded(ready) : null;
}

export interface EffectiveOpts extends CallOpts {
  /** Whose statements count, in order (default: the client's default Lens). The everyone token is skipped. */
  lens?: LensInput;
  /** Opens and counts a poll a pointer names (an integration's createPollReader). Without one, a pointer is unknown. */
  polls?: PollReader;
  /** For theme: the nearer place first ("nearest", the default) or the earlier author first ("author"). */
  order?: ReadOrder;
  /** Folds a subject's typed words (default foldWord). */
  fold?: FoldStep;
}

/**
 * What K is at a subject for this reader: the first Lens author who says anything at K or its pointer D(K) decides
 * (a mask on K: none; a bound D: the poll's winner, checked on both sides and counted; a masked D: their plain K, or
 * none; else their plain K). theme is read nearest place first up the path; every other key at the subject alone.
 * K and D are read together at one block. The everyone token is skipped. Config keys are MISUSE. A pointer that can't
 * be followed is "unknown" with its stage, never the plain value.
 */
export async function effectiveProperty(
  efs: Efs,
  subject: PropertySubject,
  key: PropertyKeyInput,
  o: EffectiveOpts = {},
): Promise<EffectiveResult> {
  const none: Evidence = { attempts: [], requests: 0 };
  const ready = decisionFold(key, subject, o.fold);
  const unready = ready && (await ready);
  if (unready)
    return {
      kind: "efs.effectiveProperty",
      status: "unknown",
      stage: "pointer",
      reason: unready,
      evidence: none,
    };
  const k = resolvePropertyKey(key, "effectiveProperty: the key");
  refusePollDecided(k, "effectiveProperty");
  if (o.polls !== undefined && (o.polls as { kind?: unknown })?.kind !== "efs.pollReader")
    throw misuse("effectiveProperty: polls is a poll reader (an integration's createPollReader)");
  const order = orderOf(o.order, "effectiveProperty");
  const places = decisionPlaces(efs, subject, k.id, o.fold);
  const base = {
    kind: "efs.effectiveProperty" as const,
    subject: (places[0] as DecisionPlace).id,
    keyId: k.id,
    key: k,
  };
  const principals = listedAuthors(efs, o.lens, "effectiveProperty");
  if (principals === null)
    return {
      ...base,
      status: "unset",
      reason: noListedAuthors("effectiveProperty"),
      evidence: none,
    };
  const r = await decidedRead(efs, principals, places, k.id, { ...o, order });
  const where = (i: number): EffectivePlace => {
    const p = places[i] as DecisionPlace;
    return { id: p.id, up: p.up };
  };
  switch (r.status) {
    case "unset":
      return { ...base, status: "unset", basis: r.basis, evidence: r.evidence };
    case "none":
      return {
        ...base,
        status: "none",
        author: r.author,
        place: where(r.place),
        basis: r.basis,
        evidence: r.evidence,
      };
    case "value":
      return {
        ...base,
        status: "value",
        value: r.value,
        target: r.target,
        author: r.author,
        place: where(r.place),
        basis: r.basis,
        evidence: r.evidence,
      };
    case "poll":
      return {
        ...base,
        status: "poll",
        ...r.decision,
        author: r.author,
        place: where(r.place),
        basis: r.basis,
        evidence: r.evidence,
      };
    default:
      return {
        ...base,
        status: "unknown",
        reason: r.reason,
        stage: r.stage,
        ...(r.author ? { author: r.author } : {}),
        ...(r.place !== undefined ? { place: where(r.place) } : {}),
        ...(r.poll ? { poll: r.poll } : {}),
        ...(r.basis ? { basis: r.basis } : {}),
        evidence: r.evidence,
      };
  }
}

// ---- the name to show

export interface NameToShowOpts extends CallOpts {
  /** The reader's language (BCP 47): the governed key is label:<language>, and displayName is asked in it alone. */
  language: string;
  lens?: LensInput;
  polls?: PollReader;
  /** The maximum UTF-8 bytes for a poll winner or a displayName fallback. */
  maxBytes?: number;
  fold?: FoldStep;
}
export type NameToShowResult =
  /** A poll decides label:<language>: its winning text. */
  | {
      kind: "efs.nameToShow";
      source: "poll";
      text: string;
      effective: Extract<EffectiveResult, { status: "poll" }>;
    }
  /** displayName's answer at the checked block, excluding the masked label cell, if any. */
  | { kind: "efs.nameToShow"; source: "displayName"; name: DisplayNameResult }
  /**
   * The pointer check failed, or its winner is not a text within the limit. `effective` is evidence,
   * not a name to display. Never show a fallback in its place.
   */
  | {
      kind: "efs.nameToShow";
      source: "unknown";
      reason: Reason;
      stage: "pointer" | "poll" | "count";
      effective: EffectiveResult;
    };

/**
 * The name to show: the label:<language> a poll decides (effectiveProperty), else displayName's answer in that
 * language, saying which. displayName itself is unchanged; a governed label is never its fallback's to claim.
 */
export async function nameToShow(
  efs: Efs,
  subject: PropertySubject,
  o: NameToShowOpts,
): Promise<NameToShowResult> {
  const language = (o as { language?: unknown } | undefined)?.language;
  if (typeof language !== "string" || !/^[A-Za-z]{2,8}(-[A-Za-z0-9]{1,8})*$/.test(language))
    throw misuse("nameToShow: language is a BCP 47 tag");
  const { language: _l, maxBytes: limit, ...rest } = o;
  const maxBytes = maxBytesOf(limit);
  const lens = { principals: [...lensArg(efs, rest.lens).principals] };
  const selected = decisionSubject(subject);
  const home = "kind" in selected && (selected.kind === "home" || selected.kind === "address");
  const effective = await effectiveProperty(
    efs,
    selected,
    { roleId: labelKey(language) },
    { ...rest, lens },
  );
  if (effective.status === "poll") {
    const v = effective.winner.value;
    if (v.kind === "text" && utf8Encode(v.text).length > maxBytes)
      return {
        kind: "efs.nameToShow",
        source: "unknown",
        stage: "poll",
        reason: reason("TOO_LARGE", "never", `the winning label exceeds maxBytes (${maxBytes})`),
        effective,
      };
    if (v.kind === "text")
      return { kind: "efs.nameToShow", source: "poll", text: v.text, effective };
    return {
      kind: "efs.nameToShow",
      source: "unknown",
      stage: "poll",
      reason: reason(
        "POLL_DOES_NOT_DECIDE_THIS",
        "never",
        `a label is a text; the poll's winning choice is a ${v.kind}`,
      ),
      effective,
    };
  }
  if (effective.status === "unknown")
    return {
      kind: "efs.nameToShow",
      source: "unknown",
      stage: effective.stage,
      reason: effective.reason,
      effective,
    };
  const name = await displayNameAt(
    efs,
    effective.subject,
    home,
    splitLens(lens).authors,
    [labelLang(language)],
    maxBytes,
    rest,
    effective.basis
      ? {
          basis: effective.basis,
          evidence: effective.evidence,
          ...(effective.status === "none" ? { maskedKey: effective.keyId } : {}),
        }
      : undefined,
  );
  return { kind: "efs.nameToShow", source: "displayName", name };
}
