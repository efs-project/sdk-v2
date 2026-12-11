// SPDX-License-Identifier: MIT
// The planning rule of gas/model.json (design §10.4, tools/RELEASE.md "The planning rule"): a reference
// implementation for the SDK's write planner that reads ONLY gas/model.json, and the shapes whose largest admitted
// publication test/integration/FloorPlan.t.sol executes (test/vectors/floor-plan.json, written by tools/release.mjs).
//
// A publication is planned when it is inside the Realm limits and
//
//   max(E, V) ≤ floor(txGasCap × (100 − headroomPercent) / 100)
//
// txGasCap is the per-transaction gas limit of the chain's (target, schedule) pair (planning.txGasCapBySchedule,
// keyed "<target>/<schedule>" like every per-pair figure): EIP-7825's 2^24 on the prague and amsterdam schedules; on
// shanghai, which has no such rule, a parameter the caller passes (the chain's own limit, chains/<name>.json).
// E = the model's execution estimate (constants, or split.executionGas where the schedule splits state gas off:
// amsterdam; `estimate` below):
//
//   E = fixed + Σ cost(action) + firstUse + laterProbe × Σ probes        (+ firstWriteSurcharge, + the guard's terms)
//
// firstUse (constants.first; firstUse below) is what the FIRST action of each kind costs beyond every later one of its
// kind, counted once per distinct constant the publication is priced by, with what the kinds share counted once;
// probes (laterProbes below) are the list-search probes of a short-tier later statement beyond the row's one.
// V is the visible execution
// gas the kernel's floor checks need (floor.formula): V = max(K + prefixNeed(P), E) + ceil(F·64/63) + T, where K is the
// kernel's own execution gas (floor.kernel, the same model fitted with the index's callbacks removed), P and F the
// kernel's own quote (prefix floor and final reserve) from floor.workModel, floor.limits and floor.types, T the kernel
// tail, prefixNeed(P) = ceil((ceil(P·64/63) + dispatchOverhead)·64/63): the kernel forwards 63/64 of what it has above
// F + T to the ingress, which spends at most dispatchOverhead before forwarding 63/64 of what it has to the index.
//
// Planner actions (one per signed action, in order):
//   { kind: "publish", shape, bytes, fresh, lists, wide }
//                                             shape = a publishNew key ("files-root/1 form 0"); fresh = the record is
//                                             new; lists = the list terms of its record lists (withRecordLists below
//                                             adds them to a whole publication; left out, none is added); wide = for a
//                                             topic-word/1 word with a
//                                             byte outside ASCII, { asciiBytes, scalars, plain } (wordOf below)
//   { kind: "reuse", type }                   REUSE of an existing record of `type`
//   { kind: "create" } | { kind: "withdraw" }
//   { kind: "bind", cost, first, levels, lists, purpose, firstAtPlace, entries }
//                                             any BIND, UNBIND or RELEASE: cost = a constants key ("bindTagFresh",
//                                             "unbindTagLone", "releaseTag", "bindPropertyFresh", "bindSameFreshWord",
//                                             "restoreBroader", "bindMarkFreshTopic", ...), purpose = the action's purpose word (bytes32
//                                             hex; the work model's surcharge applies when it equals surchargePurpose;
//                                             omitted, it is read from the cost key: purposeOf), rebind = a BIND on
//                                             the author's BOUND head (omitted, read from the cost key: isRebind),
//                                             first = the author's head at the
//                                             position is UNSET (a first statement of either sign; false for every
//                                             later statement, a RELEASE always), levels = the
//                                             tagLevel counts of a first TAG statement ({ mineNew, mineExisting,
//                                             sharedNew, sharedExisting }; rollUpsOf below), lists = the list terms
//                                             of a first TAG, FOLDER or folder-mark statement ({ ownNew, ownOpen,
//                                             postingNew, postingOpen }, counts of constants.lists; firstListsOf and
//                                             rollUpsOf below; left out, none is added).
//                                             A later statement (first false) is priced by the list tiers
//                                             (laterLists, laterKey below): firstAtPlace = no earlier later
//                                             statement of this publication is at the same place (purpose, subject)
//                                             (omitted: true, the dearer reading); entries = the author's entry
//                                             count at that place, the length of its own scope list there, from a
//                                             read the planner trusts (omitted: unknown, priced at the claim's tier);
//                                             revisionBefore = the author's head's revision before the statement
//                                             (omitted: the row's measured position is assumed, laterRows). The row
//                                             itself is the planner's choice from the head it reads (laterRows.rule):
//                                             a BIND on a MASKED or RELEASED head is bind<P>AfterNo when the head's
//                                             targetKind is 0 (it never bound), else restore<P>
//
// A guarded publication (ILedger.execute's `guard`, design §5.1) passes `check(actions, { guard })` with
//   guard = { principals: n, positions: m, written, writtenUnread, twoWords, oneWord }
// the read set's shape and its n·m heads by what the planner read of each before this publication
// (profiles.<schedule>.guard.note): written = a head one of the publication's actions writes, except writtenUnread = a
// head it UNBINDs or RELEASEs while MASKED or RELEASED with targetKind ≠ 0; twoWords = a head not written with
// targetKind ≠ 0; oneWord = a head not written with targetKind 0. The counts must sum to n·m (asserted); a read set over
// the Realm's read-set limits is refused (maxReadSetPrincipals, maxReadSetPositions, maxReadCount), as the kernel refuses
// it (E_READSET_SHAPE). The guard's terms (guardCost) are added once to E and once to K; they carry the
// guard's calldata (guard.bytes), as the action constants carry the actions' (gas/model.json note).
import assert from "node:assert/strict";

// The name of the gas model's schema, written here and nowhere else in the tools: tools/gas-model.mjs writes it as the
// document's `schema` and validates against schemas/<GAS_MODEL_SCHEMA_FILE>, tools/release.mjs and the tests compare
// with it. Changing the version is this line, a rename of that schema file with its `$id`, title and `schema` const,
// and the `gasModel.schema` const of schemas/efs-contracts-release-2.schema.json (tools/test/gas-plan.test.mjs names
// each of them when one is left behind).
export const GAS_MODEL_SCHEMA = "efs-gas-model/4";
export const GAS_MODEL_SCHEMA_FILE = `${GAS_MODEL_SCHEMA.replace("/", "-")}.schema.json`;

const ceilDiv = (a, b) => Math.floor((a + b - 1) / b);
const words = (n) => Math.ceil(n / 32);
const typeOf = (shape) => shape.split(" ")[0];
/** The purpose words, keccak("efs/purpose/<name>/1") (tools/deploy-plan.mjs PURPOSE; tools/test/gas-plan.test.mjs checks
 *  the two agree), written out so the planner imports nothing. */
export const PURPOSE = {
  HEAD: "0x2aff50c30ebccff5d8992943840917312d756200f3a504ececd8a3265ed547ee",
  FOLDER: "0x8316732a0c2362b6d10c2442783a1b6b974d8647b23379f9dee65b576fa4afcf",
  TAG: "0x0c188a98152f479eeaea5b4d414383b83c66920c872f6eac8d681113dd6f65db",
  PROPERTY: "0x2f6e2c067a273babd6f052511fa0fbbefd946138147520281191a783c01d2243",
  SAME: "0x8e965fe46a3481cd6db64a45fda63e6e7b7a8dbf42024371aab1f405f1fa861e",
  BROADER: "0xf064225e057dbfc2c1a00dc847d06a7486d76609e9e32838546890d91eeb3b97",
  // a folder mark: keccak("efs/purpose/child-mark/1") (Purpose.CHILD_MARK; the constants keys say "Mark")
  CHILD_MARK: "0x0c9529e9ba2f514b9c55e4fcd3b569a378863b403b03b5359c2f8bee7a4301f2",
};
/** Whether a planner bind action is a re-bind (a BIND on a BOUND head: a new target or a new number on the same
 *  target): its `rebind`, else read from its constants key. */
export const isRebind = (a) => a.rebind ?? /Rebind|NumberChange/.test(a.cost);
/** A planner bind action's purpose word: its `purpose`, else the purpose its constants key names. */
export function purposeOf(a) {
  if (a.purpose) return a.purpose;
  const k = a.cost;
  // "Mark" is read first: a mark row's name may also say where it is measured (bindMarkFreshTopic)
  const name = /Mark/.test(k) ? "CHILD_MARK" : /Head/.test(k) ? "HEAD" : /Folder/.test(k) ? "FOLDER" : /Tag/.test(k) ? "TAG" : /Property/.test(k) ? "PROPERTY"
    : /Same/.test(k) ? "SAME" : /Broader/.test(k) ? "BROADER" : null;
  assert.ok(name, `no purpose for constants key ${k}`);
  return PURPOSE[name];
}

/** The constants key that prices a LATER statement (`a.first` false) under `laterLists` (design §10.4; tools/RELEASE.md
 *  "The list tiers"). `has(key)` says whether the constants carry `key`. A row with list-tier rows (`<cost>LongNewPlace`)
 *  in the short tier (a known `entries` ≤ shortTierMaxEntries) is its own row, or `<cost>NewPlace` for the first later
 *  statement at its place when the model carries one; in the long tier (more entries, or `entries` unknown) it is
 *  `<cost>LongNewPlace` for the first later statement at its place and `<cost>LongSamePlace` for the rest. A row without
 *  list-tier rows (a re-bind: it never searches the list) has no tier: `<cost>NewPlace` when first at its place and the
 *  model carries one, else its own row. A model without `laterLists` prices every later statement by its row. */
export function laterKey(has, a, laterLists) {
  const k = a.cost;
  if (a.first || !laterLists) return k;
  const firstAtPlace = a.firstAtPlace ?? true;
  if (has(`${k}LongNewPlace`)) {
    const short = Number.isInteger(a.entries) && a.entries <= laterLists.shortTierMaxEntries;
    if (!short) return firstAtPlace ? `${k}LongNewPlace` : `${k}LongSamePlace`;
  }
  return firstAtPlace && has(`${k}NewPlace`) ? `${k}NewPlace` : k;
}

/** The first-use class of a constants key (a new PUBLISH shape is written "publishNew <shape>"): "publish" for a new
 *  PUBLISH shape, a repeat PUBLISH (publishExisting) and a REUSE; null for CREATE (it has no first use: `fixed` is its
 *  own); "indexed" for WITHDRAW; "bind" for every BIND, UNBIND and RELEASE row. */
export const firstClass = (key) => (key === "create" ? null : key === "withdraw" ? "indexed"
  : key === "publishExisting" || key === "reuse" || key.startsWith("publishNew ") ? "publish" : "bind");

/** The first-use cost of one publication (`first` = a constants object's `first`; gas/model.json method.firstUse):
 *  `keys` are the constants its actions are priced by, a new PUBLISH as "publishNew <shape>", a later statement by
 *  its laterKey; repeats are ignored. Each distinct key adds first[key] once; first.anyIndexed is added once when any
 *  key but "create" is present, first.anyPublish once when any PUBLISH or REUSE is, first.anyBind once when any BIND,
 *  UNBIND or RELEASE is. A term may be negative. */
export function firstUse(first, keys) {
  let g = 0;
  const any = { indexed: false, publish: false, bind: false };
  for (const k of new Set(keys)) {
    const cls = firstClass(k);
    if (!cls) continue;
    any.indexed = true;
    if (cls !== "indexed") any[cls] = true;
    const v = k.startsWith("publishNew ") ? first.publishNew[k.slice("publishNew ".length)] : first[k];
    assert.ok(Number.isFinite(v), `no first-use term for ${k}`);
    g += v;
  }
  return g + (any.indexed ? first.anyIndexed : 0) + (any.publish ? first.anyPublish : 0) + (any.bind ? first.anyBind : 0);
}

/** The list-search probes `constants.laterProbe` is charged for on one LATER statement (gas/model.json
 *  laterLists.probeRule): floor(log2(entries)) when it is priced in the short tier (its `entries` known, from 1 to
 *  shortTierMaxEntries) by a row that searches the author's list (one with list-tier rows: `<cost>LongNewPlace`), else
 *  0. The index bisects the list (RealmIndex._entryIndex), at most floor(log2(entries)) + 1 probes; every short-tier row
 *  is measured with one. A long-tier row is measured at the claim's eleven and takes no term; a re-bind never
 *  searches. */
export function laterProbes(has, a, laterLists) {
  if (a.first || !laterLists || !has(`${a.cost}LongNewPlace`)) return 0;
  if (!Number.isInteger(a.entries) || a.entries < 1 || a.entries > laterLists.shortTierMaxEntries) return 0;
  return 31 - Math.clz32(a.entries);
}

/** Whether a binding's history append opens a word at a statement whose head revision before it is `r`
 *  (`PostingStore._append` opens one when the list's count before the append, the revision before, is 1 or a positive
 *  multiple of 5). */
export const opensHistoryWord = (r) => r === 1 || (r > 0 && r % 5 === 0);

/** How many `historyWordOpen` to add to a later statement priced by `key` at head revision `revisionBefore` before it
 *  (`laterRows.rule`, symmetric): +1 when that position opens a word and the row's measured position did not, −1 when
 *  the row's did and that position does not, else 0. 0 when the action carries no `revisionBefore` (the row is used as
 *  it is) or the model has no `laterRows`. The kernel refuses a BIND, UNBIND or RELEASE whose expected revision is not
 *  the head's (E_CAS, nothing written), so a statement planned from a stale revision is refused, never admitted at a
 *  price it did not plan. */
export function historyWordAdds(laterRows, key, revisionBefore) {
  if (!laterRows || !Number.isInteger(revisionBefore)) return 0;
  const row = laterRows.rows[key];
  assert.ok(row, `laterRows has no ${key}`);
  const opens = opensHistoryWord(revisionBefore);
  return opens === row.opensHistoryWord ? 0 : opens ? 1 : -1;
}

/** The guard's memory term's variable (gas/model.json profiles.<schedule>.guard.note). */
const guardX = (n, m) => n + m + 3 * n * m;
/** The guard's bytes (`guard.bytes`): abi.encode(ReadSet) of n principals and m positions. */
export const guardBytes = (x) => 224 + 32 * (x.principals + x.positions + x.principals * x.positions);

/** The cost of the read-set guard `x` under one schedule's guard terms `g` (profiles.<schedule>.guard: `constants` on
 *  prague, `split.executionGas` on amsterdam for E; `kernel` for K). Asserts the head counts sum to n·m. */
export function guardCost(g, x) {
  const heads = ["written", "writtenUnread", "twoWords", "oneWord"];
  for (const k of ["principals", "positions", ...heads]) assert.ok(x[k] === undefined ? heads.includes(k) : Number.isInteger(x[k]) && x[k] >= 0, `guard.${k} must be a count`);
  assert.ok(x.principals >= 1 && x.positions >= 1, "a guard names at least one principal and one position");
  const sum = heads.reduce((t, k) => t + (x[k] ?? 0), 0);
  assert.equal(sum, x.principals * x.positions, "guard: written + writtenUnread + twoWords + oneWord must equal principals × positions");
  return g.guardFixed + (x.principals - 1) * g.guardPrincipal + (x.positions - 1) * g.guardPosition
    + (x.written ?? 0) * g.guardHeadWritten + (x.writtenUnread ?? 0) * g.guardHeadWrittenUnread
    + (x.twoWords ?? 0) * g.guardHeadTwoWords + (x.oneWord ?? 0) * g.guardHeadOneWord
    + g.guardMemoryQuadratic * guardX(x.principals, x.positions) ** 2;
}

// ---- lists (model.lists; constants.lists) ----------------------------------------------------------------------------
// Every row of the model that appends to a list is measured with that list in use and the append inside a word. An
// append to an empty list, and one that opens a word, cost more; the model prices them with four constants
// (constants.lists) chosen by the list's count before the append (model.lists.posting, model.lists.own).

/** The state of a list's next append: "new" (the list is empty), "open" (the append opens a word) or "inside".
 *  `kind` = "posting" (a list of the posting store: a place's shared list, a roll-up, a record list) or "own" (an
 *  author's own list at a place, in the bitmap store). */
export function listState(model, kind, entries) {
  const r = model.lists?.[kind];
  assert.ok(r, `the model has no lists.${kind}`);
  assert.ok(Number.isInteger(entries) && entries >= 0, `a list count is a non-negative integer, not ${entries}`);
  if (r.new.entries.includes(entries)) return "new";
  const o = r.open;
  if ((o.entries ?? []).includes(entries)) return "open";
  if (o.entriesMultipleOf && entries % o.entriesMultipleOf === 0) return "open";
  if (o.entriesModulo && o.remainders.includes(entries % o.entriesModulo)) return "open";
  return "inside";
}
/** The list terms of `n` appends, one after another, to one list holding `start` entries before the first:
 *  { <kind>New: a, <kind>Open: b } (zero counts left out). A count the planner has not read (`start` undefined) is
 *  priced at the dearest start there is (model.lists.unread): from an empty list, or from one entry (the first append
 *  opens a word), whichever costs more by the constants `c`; every other start opens no more words than the second.
 *  Without `c` the choice is the one that holds while an opening costs at least what an empty list does (the measured
 *  relation): from one entry when the count `n` itself opens a word, else from empty. */
export function appendsOf(model, c, kind, start, n = 1) {
  const from = (s0) => {
    const t = {};
    for (let j = 0; j < n; j++) {
      const st = listState(model, kind, s0 + j);
      if (st !== "inside") t[`${kind}${st === "new" ? "New" : "Open"}`] = (t[`${kind}${st === "new" ? "New" : "Open"}`] ?? 0) + 1;
    }
    return t;
  };
  if (n === 0) return {};
  if (start !== undefined && start !== null) return from(start);
  if (!c) return listState(model, kind, n) === "open" ? from(1) : from(0);
  const price = (t) => Object.entries(t).reduce((g, [k, x]) => g + c.lists[k] * x, 0);
  return price(from(0)) > price(from(1)) ? from(0) : from(1);
}
/** Sums list-term objects. */
export function addLists(...terms) {
  const out = {};
  for (const t of terms) for (const [k, n] of Object.entries(t ?? {})) if (n) out[k] = (out[k] ?? 0) + n;
  return out;
}
/** The `lists` of one first TAG, FOLDER or folder-mark statement (either sign): `own` = the entries of the author's
 *  own list at the place before it (TopicLookupReader.entryCount(author, purpose, place, below = false).count),
 *  `shared` = the place's shared count before it (placeCount(purpose, place, below = false).filings), or null when the
 *  statement files nothing there (a first "not this" at a position another author has stated). Both counts include
 *  the publication's own earlier first statements at that place; undefined = not read. */
export function firstListsOf(model, c, own, shared) {
  return addLists(appendsOf(model, c, "own", own), shared === null ? {} : appendsOf(model, c, "posting", shared));
}
/** The roll-up terms of one first TAG statement on a topic with `mine.length` proper ancestors: `mine[a]` = the
 *  entries of the author's roll-up list at ancestor a before it (entryCount(author, TAG, ancestor, below = true)),
 *  `shared[a]` = the shared roll-up's (placeCount(TAG, ancestor, below = true).filings), `shared` null when the
 *  statement files nothing there (a first "not this" at a position another author has stated). Returns { levels,
 *  lists }: a level is priced as new when its list is empty and as existing otherwise (model.lists.rollUps), and a
 *  roll-up whose append opens a word adds lists.postingOpen. */
export function rollUpsOf(model, mine, shared) {
  const levels = {};
  let opens = 0;
  const one = (count, which) => {
    const st = listState(model, "posting", count);
    const k = `${which}${st === "new" ? "New" : "Existing"}`;
    levels[k] = (levels[k] ?? 0) + 1;
    if (st === "open") opens++;
  };
  mine.forEach((count) => one(count, "mine"));
  (shared ?? []).forEach((count) => one(count, "shared"));
  return { levels, lists: opens ? { postingOpen: opens } : {} };
}
/** Planner actions with the list terms of their records added (model.lists.records): every PUBLISH and REUSE appends
 *  to the author's record list and to its Type's, and a new record also to its Type's list of distinct records.
 *  `counts` = what the planner has read of those lists before the publication: { byAuthor, byType: { <type>: n },
 *  distinct: { <type>: n } } (IIndexReads.postingHeadOf; a count left out is unread and priced by appendsOf's rule).
 *  The terms of a list go on the first action that appends to it. A topic/1 record is filed in two more lists (its
 *  parent's children, its word's paths): the caller adds appendsOf(model, c, "posting", count) for each. */
export function withRecordLists(model, c, actions, counts = {}) {
  const lists = new Map(); // list name -> { first: index of the first action that appends, n, start }
  const note = (name, i, start) => { const l = lists.get(name) ?? { first: i, n: 0, start }; l.n++; lists.set(name, l); };
  actions.forEach((a, i) => {
    if (a.kind !== "publish" && a.kind !== "reuse") return;
    const type = a.kind === "publish" ? typeOf(a.shape) : a.type;
    note("byAuthor", i, counts.byAuthor);
    note(`byType ${type}`, i, counts.byType?.[type]);
    if (a.kind === "publish" && a.fresh) note(`distinct ${type}`, i, counts.distinct?.[type]);
  });
  const out = actions.map((a) => ({ ...a }));
  for (const l of lists.values()) out[l.first].lists = addLists(out[l.first].lists, appendsOf(model, c, "posting", l.start, l.n));
  return out;
}

// ---- a topic word's bytes (constants.wordRule; model.wordRule) -----------------------------------------------------------
export const WORD_SHAPE = "topic-word/1";
/** A word is plain when this matches none of it (model.wordRule.plain). It matches every scalar that can make the word
 *  rule take a segment apart, which at Unicode 18.0 is every scalar with a combining class or NFC_Quick_Check = Maybe
 *  (tools/test/gas-word-rule.test.mjs checks that against tools/unicode/18.0.0): the combining marks (General_Category
 *  M), the conjoining jamo vowels and trailing consonants, and the two scalars that join the one before and are
 *  letters, not marks (U+16D67 and U+16D68, Kirat Rai vowel signs). It also matches a scalar the runtime's own Unicode
 *  does not assign (Cn): a runtime older than the chain's tables must not class a mark it does not know as plain.
 *  And it matches the two joiners, U+200C and U+200D: the rule judges each by its neighbours (a table read, and for
 *  U+200C a walk over the marks beside it; docs/design/emoji-ids.md section 7), which costs more than a letter does. A
 *  flag's tag characters cost less than a letter and stay plain. */
export const NOT_PLAIN = /[\p{M}\p{Cn}\u1160-\u11FF\uD7B0-\uD7FF\u{16D67}\u{16D68}\u200C\u200D]/u;
/** What a topic-word/1 word's bytes cost in the word rule, beyond publishNew["topic-word/1"] and the body terms:
 *  wordRule.perByte × bytes for every word; for a word with a byte outside ASCII (`wide` given) also wordRule.wideFixed
 *  and, when the planner has classified the word as plain (`wide.plain`: NOT_PLAIN matches none of it,
 *  model.wordRule.plain), wideScalar × its scalars outside ASCII + wideAscii × its ASCII bytes; for every other
 *  wide word, and for a planner that does not classify, wideByteBound × all of its bytes (an upper bound). */
export function wordRuleCost(c, bytes, wide) {
  assert.ok(c.wordRule, "the model has no constants.wordRule");
  const w = c.wordRule;
  let g = w.perByte * bytes;
  if (wide) g += w.wideFixed + (wide.plain ? w.wideScalar * wide.scalars + w.wideAscii * wide.asciiBytes : w.wideByteBound * bytes);
  return g;
}
/** The planner fields of a word from its text: { bytes, wide }, `wide` undefined for an ASCII word, else
 *  { asciiBytes, scalars, plain }: its ASCII bytes, its scalars outside ASCII, and whether NOT_PLAIN matches none of
 *  it (no combining mark, no conjoining jamo, neither of U+16D67 and U+16D68, no joiner, nothing unassigned). `classify` false
 *  leaves `plain` false: the word is priced by its bytes alone. */
export function wordOf(text, { classify = true } = {}) {
  const utf8 = new TextEncoder().encode(text);
  let asciiBytes = 0, scalars = 0;
  for (const b of utf8) { if (b < 0x80) asciiBytes++; else if (b >= 0xc0) scalars++; }
  if (scalars === 0) return { bytes: utf8.length };
  return { bytes: utf8.length, wide: { asciiBytes, scalars, plain: classify && !NOT_PLAIN.test(text) } };
}

/** The per-transaction gas cap a (target, schedule) pair is planned at (`planning.txGasCapBySchedule["<target>/
 *  <schedule>"]`): the protocol's where the schedule has one (EIP-7825 on prague and amsterdam; `txGasCap` may then
 *  only repeat it), else the caller's `txGasCap`, the chain's own per-transaction gas limit (shanghai: there is no
 *  default, a planner must be told). */
export function txGasCapOf(model, pair, txGasCap) {
  const by = model.planning.txGasCapBySchedule?.[pair];
  assert.ok(by, `gas/model.json planning.txGasCapBySchedule has no ${pair} (keys are "<target>/<schedule>")`);
  if (by.cap !== null && by.cap !== undefined) {
    assert.ok(txGasCap === undefined || txGasCap === by.cap, `${pair}: the per-transaction cap is ${by.cap} (${by.rule}), not a parameter`);
    return by.cap;
  }
  assert.ok(Number.isSafeInteger(txGasCap) && txGasCap > 0, `${pair}: this schedule has no protocol cap; pass txGasCap, the chain's per-transaction gas limit (planning.txGasCapBySchedule["${pair}"])`);
  return txGasCap;
}

/** The planner of one (target, schedule) pair ("prague/prague" | "prague/amsterdam" | "shanghai/shanghai"), from the
 *  model alone. `txGasCap` is the chain's per-transaction gas limit, required on a schedule without a protocol cap
 *  (shanghai) and refused when it differs from the protocol's on the others. */
export function planner(model, schedule, { txGasCap } = {}) {
  const p = model.profiles[schedule];
  assert.ok(p, `gas/model.json has no ${schedule} profile (profiles are keyed "<target>/<schedule>")`);
  // the gas the cap counts: all gas, except where the profile splits execution from state gas (EIP-8037)
  const exec = p.split ? p.split.executionGas : p.constants;
  const { floor } = p;
  const { workModel: wm, limits, kernel } = floor;
  const plan = model.planning;
  const listCost = (c, lists) => Object.entries(lists ?? {}).reduce((g, [k, n]) => {
    assert.ok(Number.isFinite(c.lists?.[k]), `no constant lists.${k}`);
    return g + c.lists[k] * n;
  }, 0);
  const cost = (c, a) => {
    switch (a.kind) {
      case "publish":
        if (!a.fresh) return c.publishExisting + listCost(c, a.lists);
        return c.publishNew[a.shape] + c.perWord * words(a.bytes) + c.perByte * a.bytes
          + (a.shape === WORD_SHAPE ? wordRuleCost(c, a.bytes, a.wide) : 0) + listCost(c, a.lists);
      case "reuse": return c.reuse + listCost(c, a.lists);
      case "create": return c.create;
      case "withdraw": return c.withdraw;
      case "bind": {
        const key = laterKey((k) => k in c, a, model.laterLists);
        assert.ok(key in c, `no constant ${key}`);
        let g = c[key];
        if (!a.first) g += historyWordAdds(model.laterRows, key, a.revisionBefore) * (c.historyWordOpen ?? 0);
        for (const [k, n] of Object.entries(a.levels ?? {})) g += c.tagLevel[k] * n;
        return g + listCost(c, a.lists);
      }
      default: throw new Error(`unknown planner action ${a.kind}`);
    }
  };
  /** The constants key a planner action is priced by, as firstUse reads it. */
  const keyOf = (c, a) => (a.kind === "publish" ? (a.fresh ? `publishNew ${a.shape}` : "publishExisting")
    : a.kind === "bind" ? laterKey((k) => k in c, a, model.laterLists) : a.kind);
  const estimate = (c, actions, firstWrite) => c.fixed + (firstWrite ? c.firstWriteSurcharge : 0) + actions.reduce((s, a) => s + cost(c, a), 0)
    + firstUse(c.first, actions.map((a) => keyOf(c, a)))
    + c.laterProbe * actions.reduce((s, a) => s + (a.kind === "bind" ? laterProbes((k) => k in c, a, model.laterLists) : 0), 0);

  assert.equal(wm.formulaVersion, 3, "gas/model.json: the planner implements work-model formula 3");
  /** Adds one row of the work model (formula 3): First, Rebind or Later, and the surcharge's row of the same class. */
  const row = (acc, cls, surcharged) => {
    const k = cls === "Rebind" ? "Rebind" : `Bind${cls}`; // freshPerRebind, freshPerBindFirst, freshPerBindLater
    acc.fresh10 += wm[`freshPer${k}`];
    acc.rw10 += wm[`rwPer${k}`];
    acc.compute += wm[`computePer${k}`];
    if (surcharged) {
      acc.fresh10 += wm[`surchargeFresh${cls}`];
      acc.rw10 += wm[`surchargeRw${cls}`];
      acc.compute += wm[`surchargeCompute${cls}`];
    }
  };
  /** The kernel's own quote (LedgerIngress._foldAndQuote, design §10.4, work-model formula 3), exactly. The surcharge
   *  applies when the action's purpose word equals `surchargePurpose`, with no special case for zero, as
   *  `LedgerIngress._foldOne` compares them; a statement's purpose is never zero (the kernel refuses it, `E_SHAPE`), so a
   *  zero `surchargePurpose` surcharges nothing that can be admitted. */
  function quote(actions) {
    const acc = { fresh10: wm.freshPerPublication, rw10: wm.rwPerPublication, compute: wm.computeBase + wm.computePerAction * actions.length };
    let binds = 0;
    let publishes = 0;
    let withdraws = 0;
    for (const a of actions) {
      if (a.kind === "publish" || a.kind === "reuse") {
        const t = floor.types[a.kind === "publish" ? typeOf(a.shape) : a.type];
        assert.ok(t, `floor.types has no ${a.shape ?? a.type}`);
        // a REUSE always names an existing record
        if (a.kind === "publish" && a.fresh) acc.fresh10 += wm.freshPerPublishFresh + wm.freshPerDigestSpec * t.specs;
        else acc.fresh10 += wm.freshPerPublishExisting;
        acc.rw10 += wm.rwPerPublish;
        acc.fresh10 += wm.freshPerRef * t.refs;
        ++publishes;
      } else if (a.kind === "bind") {
        ++binds;
        // first: the author's head at the position is UNSET (never for a RELEASE); every other one is a later statement
        const surcharged = purposeOf(a).toLowerCase() === wm.surchargePurpose.toLowerCase();
        row(acc, a.first ? "First" : isRebind(a) ? "Rebind" : "Later", surcharged);
      } else if (a.kind === "withdraw") {
        // the first WITHDRAW of a publication is covered by the per-publication terms; every later one is a later row
        if (withdraws++ !== 0) row(acc, "Later", false);
      }
    }
    const freshSlots = ceilDiv(acc.fresh10, 10);
    const rewrites = ceilDiv(acc.rw10, 10);
    const prefixFloor = acc.compute + freshSlots * limits.floorFreshGas + rewrites * limits.floorRewriteGas;
    const finalReserve = wm.finalComputeBase + wm.finalComputePerBind * binds + wm.finalComputePerPublish * publishes;
    return { prefixFloor, finalReserve, freshSlots, rewrites, binds, publishes };
  }

  const { numerator: num, denominator: den } = floor.callGasRetained;
  /** Visible gas needed at a callback so that `remaining` prefix floor passes both 63/64 steps. */
  const prefixNeed = (remaining) => ceilDiv((ceilDiv(remaining * den, num) + floor.dispatchOverhead) * den, num);
  /** V from measured or modelled E and K and the kernel's quote. */
  const visible = (E, K, q) => Math.max(K + prefixNeed(q.prefixFloor), E) + ceilDiv(q.finalReserve * den, num) + limits.kernelTail;
  const cap = txGasCapOf(model, schedule, txGasCap);
  const budget = Math.floor((cap * (100 - plan.headroomPercent)) / 100);

  /** The rule's verdict on one publication (`firstWrite`: the principal has never written; `guard`: its read set). */
  function check(actions, { firstWrite = false, guard = null } = {}) {
    const q = quote(actions);
    const L = plan.limits;
    let E;
    let K;
    // T: the model's whole gas (execution + state) where the profile splits state gas off (amsterdam): what a sender
    // carries on top of max(E, V) is T − E, the state gas (the SDK's plannedGas.total less .execution). E elsewhere.
    let T;
    let guardRefused = null;
    if (guard) {
      assert.ok(p.guard, `gas/model.json has no ${schedule} guard terms`);
      const ge = guardCost(p.guard.split ? p.guard.split.executionGas : p.guard.constants, guard);
      const gk = guardCost(p.guard.kernel, guard);
      E = Math.round(estimate(exec, actions, firstWrite) + ge);
      K = Math.round(estimate(kernel, actions, firstWrite) + gk);
      T = p.split ? Math.round(estimate(p.constants, actions, firstWrite) + guardCost(p.guard.constants, guard)) : E;
      for (const k of ["maxReadSetPrincipals", "maxReadSetPositions", "maxReadCount"]) assert.ok(Number.isInteger(L[k]), `planning.limits.${k} is missing`);
      guardRefused = guard.principals > L.maxReadSetPrincipals ? "maxReadSetPrincipals"
        : guard.positions > L.maxReadSetPositions ? "maxReadSetPositions"
        : guard.principals * guard.positions > L.maxReadCount ? "maxReadCount" : null;
    } else {
      E = Math.round(estimate(exec, actions, firstWrite));
      K = Math.round(estimate(kernel, actions, firstWrite));
      T = p.split ? Math.round(estimate(p.constants, actions, firstWrite)) : E;
    }
    const V = visible(E, K, q);
    const bodyBytes = actions.reduce((s, a) => s + (a.kind === "publish" ? a.bytes : 0), 0);
    const refused = actions.length < 1 ? "empty"
      : actions.length > L.maxActions ? "maxActions"
      : q.binds > L.maxBindsPerPublication ? "maxBindsPerPublication"
      : bodyBytes > L.maxBodyBytesPerPublication ? "maxBodyBytesPerPublication"
      : guardRefused ?? (Math.max(E, V) > budget ? "gas" : null);
    // planned: the gas a sender gives the publication's call under the plan, max(E, V), plus the state gas T − E where
    // the profile splits it off (never below max(E, V))
    const planned = Math.max(E, V) + Math.max(0, T - E);
    return { fits: refused === null, refused, E, K, V, T, planned, budget, bodyBytes, ...q };
  }

  /** The largest k (0 when none) for which `shape(k)` is planned, checking every k from 1 (shapes need not be monotone);
   *  `guardOf(k)` is the read set of a guarded shape. */
  function largest(shape, max = plan.limits.maxActions, guardOf = null) {
    let best = 0;
    for (let k = 1; k <= max; k++) {
      const acts = shape(k);
      if (acts.length > plan.limits.maxActions) break;
      if (check(acts, guardOf ? { guard: guardOf(k) } : {}).fits) best = k;
    }
    return best;
  }

  return { quote, check, largest, visible, prefixNeed, budget, txGasCap: cap };
}

// ---- the shapes of test/integration/FloorPlan.t.sol ------------------------------------------------------------------
// Each maps k (the shape's unit count) to planner actions; the Solidity builders of the same name write the same
// actions in the same state. `units` is how many actions one unit is.

const range = (k) => [...Array(k).keys()];
/** k first TAG statements on the deepest topic of one `depth`-word path, every position fresh (another author has never
 *  stated there), the author's and the shared roll-ups at each proper ancestor holding `mine0` + j and j entries before
 *  tag j (case i: everything new, mine0 = 0). */
const firstTagsNew = (model, depth) => (k) => range(k).map((j) => {
  const up = rollUpsOf(model, Array(depth - 1).fill(j), Array(depth - 1).fill(j));
  return { kind: "bind", cost: "bindTagFresh", first: true, levels: up.levels, lists: addLists(firstListsOf(model, null, j, j), up.lists) };
});
/** The first tags another author states before the second-author shapes: one at each of their positions. */
export const OTHER_FIRST_TAGS = 64;
/** k first TAG statements (first yeses) at existing positions: another author first tagged OTHER_FIRST_TAGS things on
 *  the topic, this author then mine0 other things, and tag j is about the other author's thing j. Before tag j the
 *  author's roll-up at each proper ancestor holds mine0 + j entries and the shared one OTHER_FIRST_TAGS + mine0 + j (a
 *  first yes files there at an existing position too). Case iii: mine0 = 0; case iv: mine0 = 6. */
const firstTagsSecond = (model, depth, mine0) => (k) => range(k).map((j) => {
  const up = rollUpsOf(model, Array(depth - 1).fill(mine0 + j), Array(depth - 1).fill(OTHER_FIRST_TAGS + mine0 + j));
  return { kind: "bind", cost: "bindTagSecondAuthor", first: true, levels: up.levels, lists: addLists(firstListsOf(model, null, mine0 + j, OTHER_FIRST_TAGS + mine0 + j), up.lists) };
});
/** k first statements `a` at ONE place nobody has stated anything at, each at a fresh position: before statement j the
 *  author's own list and the shared list there hold j entries. */
const firstsAtFreshPlace = (model, a) => (k) => range(k).map((j) => ({ ...a, lists: firstListsOf(model, null, j, j) }));
const repeat = (a) => (k) => range(k).map(() => ({ ...a }));
/** What another author marks at FloorPlan.t.sol's topic before a second author's first statements there. */
export const OTHER_FIRST_MARKS = 64;
/** k first folder-mark statements `cost` at ONE parent, each about another child: before statement j the author's own
 *  list there holds j entries and the shared list `others + j` (`others` null: the statement files nothing). */
const markFirsts = (model, cost, others) => (k) => range(k).map((j) => ({ kind: "bind", cost, first: true, lists: firstListsOf(model, null, j, others === null ? null : others + j) }));
/** k later statements `cost` at ONE place (FloorPlan.t.sol's topic or root folder) whose author's list holds
 *  min(k + 1, 64) entries before them (the builder states one more thing than it later changes, at most 64): the first
 *  is the first later statement at that place, the rest are not. */
const atOnePlace = (cost) => (k) => range(k).map((j) => ({ kind: "bind", cost, first: false, firstAtPlace: j === 0, entries: Math.min(k + 1, 64) }));

/** FloorPlan.t.sol's create-file recipe: CREATE, PUBLISH files-root/1 form 0 (64-byte header + 18-byte document),
 *  PUBLISH a 10-byte files-name/3, BIND HEAD (first), BIND FOLDER (first entry of that name in the root). */
export const CREATE_FILE_ROOT_BYTES = 82;
export const CREATE_FILE_NAME_BYTES = 10;
/** FloorPlan.t.sol's registration chunk: one PUBLISH of a fresh 12-byte topic-word/1 page per unit. */
export const WORD_PAGE_BYTES = 12;

/** FloorPlan.t.sol's name records: a 10-byte files-name/3 (`np-xyz.md0`-style, distinct per unit). */
export const NAME_BYTES = 10;

/** FloorPlan.t.sol's removed-names shapes: how many entries the author's list holds at each place (the names it removed
 *  and the files it moves: one more than the 64-action limit allows units, so the shape's k + 1 is built). */
export const REMOVED_NAMES = { create: 13, createNoName: 17, move: 22, moveNoName: 33 };

/** FloorPlan.t.sol's moves: the root folder holds min(k + 1, 32) of the author's files before them (the builder creates
 *  one more than it moves, at most 32), and every destination name record exists. */
const movesToFresh = (model) => (k) => range(k).flatMap((j) => [
  { kind: "bind", cost: "releaseFolder", first: false, firstAtPlace: j === 0, entries: Math.min(k + 1, 32) },
  // the destination folder is new: its lists hold this publication's earlier moves
  { kind: "bind", cost: "bindFolderFreshFile", first: true, lists: firstListsOf(model, null, j, j) },
]);
/** FloorPlan.t.sol's edit document: files-child/1 form 0, a 96-byte header and an 18-byte document. */
export const EDIT_CHILD_BYTES = 96 + 18;
const edits = (k) => range(k).flatMap(() => [
  { kind: "publish", shape: "files-child/1 form 0", bytes: EDIT_CHILD_BYTES, fresh: true },
  { kind: "bind", cost: "bindHeadRebind", first: false },
]);
/** The lens of the guarded edits: the author and 63 other authors. */
export const LENS_PRINCIPALS = 64;

/** The shapes, each with the list terms of its records added as a planner that has read no record count prices them
 *  (withRecordLists, every count unread). */
export function shapes(model) {
  return Object.fromEntries(Object.entries(bareShapes(model)).map(([name, sh]) => [name, { ...sh, of: (k) => withRecordLists(model, null, sh.of(k)) }]));
}
function bareShapes(model) {
  return {
    loneNegatives: { what: "lone negatives (first masks) on a one-word topic", units: 1, of: firstsAtFreshPlace(model, { kind: "bind", cost: "unbindTagLone", first: true }) },
    firstTagsDepth8New: { what: "first tags on one new 8-word path, every position and roll-up new (case i)", units: 1, depth: 8, of: firstTagsNew(model, 8) },
    firstTagsDepth64New: { what: "first tags on one new 64-word path, every position and roll-up new (case i)", units: 1, depth: 64, of: firstTagsNew(model, 64) },
    firstTagsDepth8Existing: { what: "first tags at existing positions of an 8-word topic, the author's roll-ups existing (case iv)", units: 1, depth: 8, of: firstTagsSecond(model, 8, 6) },
    firstTagsDepth64Existing: { what: "first tags at existing positions of a 64-word topic, the author's roll-ups existing (case iv)", units: 1, depth: 64, of: firstTagsSecond(model, 64, 6) },
    secondAuthorDepth8: { what: "a second author's first tags at existing positions of an 8-word topic, its roll-ups new (case iii)", units: 1, depth: 8, of: firstTagsSecond(model, 8, 0) },
    tagMasks: { what: "masks of asserted tags on a one-word topic (UNBIND from BOUND)", units: 1, of: atOnePlace("unbindTag") },
    tagReleases: { what: "releases of asserted tags on a one-word topic", units: 1, of: atOnePlace("releaseTag") },
    tagRestores: { what: "restores of masked tags on a one-word topic (BIND from MASKED)", units: 1, of: atOnePlace("restoreTag") },
    tagNumberChanges: { what: "number changes on asserted tags on a one-word topic (a REBIND to the same target with a new number)", units: 1, of: atOnePlace("bindTagNumberChange") },
    masksOfMasks: { what: "masks of masks on a one-word topic (UNBIND from MASKED with a new number; priced as masks of asserted tags, an upper bound)", units: 1, of: atOnePlace("unbindTag") },
    folderRebinds: { what: "re-binds of root-folder entries to another file", units: 1, of: atOnePlace("bindFolderRebind") },
    repeatPublishes: { what: "repeat PUBLISHes of existing 10-byte files-name/3 records", units: 1, of: repeat({ kind: "publish", shape: "files-name/3", bytes: NAME_BYTES, fresh: false }) },
    nameRecords: { what: "fresh 10-byte files-name/3 records (publish-heavy)", units: 1, of: repeat({ kind: "publish", shape: "files-name/3", bytes: NAME_BYTES, fresh: true }) },
    publishesAndTags: {
      what: "a fresh 10-byte name record and a first tag on a one-word topic per unit (2 actions each)", units: 2,
      of: (k) => range(k).flatMap((j) => [
        { kind: "publish", shape: "files-name/3", bytes: NAME_BYTES, fresh: true },
        { kind: "bind", cost: "bindTagFresh", first: true, levels: {}, lists: firstListsOf(model, null, j, j) },
      ]),
    },
    registrationChunk: { what: "a registration chunk: fresh 12-byte topic-word/1 pages", units: 1, of: repeat({ kind: "publish", shape: WORD_SHAPE, bytes: WORD_PAGE_BYTES, fresh: true }) },
    tagYesesAfterLoneNoes: { what: "yeses after lone noes on a one-word topic (a BIND on a head that never bound: bindTagAfterNo)", units: 1, of: atOnePlace("bindTagAfterNo") },
    createFilesAtRemovedNames: {
      what: "create-file recipes at names the author removed from the root folder (5 actions each: the name PUBLISH a repeat, the folder bind a restore to the new file)", units: 5,
      of: (k) => range(k).flatMap((j) => [
        { kind: "create" },
        { kind: "publish", shape: "files-root/1 form 0", bytes: CREATE_FILE_ROOT_BYTES, fresh: true },
        { kind: "publish", shape: "files-name/3", bytes: CREATE_FILE_NAME_BYTES, fresh: false },
        { kind: "bind", cost: "bindHeadFresh", first: true },
        { kind: "bind", cost: "restoreFolder", first: false, firstAtPlace: j === 0, entries: REMOVED_NAMES.create },
      ]),
    },
    createFilesAtRemovedNamesNoName: {
      what: "create-file recipes at names the author removed from the root folder, with no name PUBLISH (4 actions each)", units: 4,
      of: (k) => range(k).flatMap((j) => [
        { kind: "create" },
        { kind: "publish", shape: "files-root/1 form 0", bytes: CREATE_FILE_ROOT_BYTES, fresh: true },
        { kind: "bind", cost: "bindHeadFresh", first: true },
        { kind: "bind", cost: "restoreFolder", first: false, firstAtPlace: j === 0, entries: REMOVED_NAMES.createNoName },
      ]),
    },
    movesIntoRemovedNames: {
      what: "moves of root-folder files into names the author removed from another folder (3 actions each: the name PUBLISH a repeat, RELEASE, restore)", units: 3,
      of: (k) => range(k).flatMap((j) => [
        { kind: "publish", shape: "files-name/3", bytes: NAME_BYTES, fresh: false },
        { kind: "bind", cost: "releaseFolder", first: false, firstAtPlace: j === 0, entries: REMOVED_NAMES.move },
        { kind: "bind", cost: "restoreFolder", first: false, firstAtPlace: j === 0, entries: REMOVED_NAMES.move },
      ]),
    },
    movesIntoRemovedNamesNoName: {
      what: "moves of root-folder files into names the author removed from another folder, with no name PUBLISH (2 actions each)", units: 2,
      of: (k) => range(k).flatMap((j) => [
        { kind: "bind", cost: "releaseFolder", first: false, firstAtPlace: j === 0, entries: REMOVED_NAMES.moveNoName },
        { kind: "bind", cost: "restoreFolder", first: false, firstAtPlace: j === 0, entries: REMOVED_NAMES.moveNoName },
      ]),
    },
    // ---- guarded publications (design §5.1): each shape beside its unguarded twin; the guard names every head the
    // batch writes with one principal (the author), except the lens edits
    movesToFresh: { what: "moves of root-folder files to fresh names in another folder, the names published before (2 actions each: RELEASE at the root, BIND FOLDER fresh)", units: 2, of: movesToFresh(model) },
    movesToFreshGuarded: { what: "the same moves guarded over both heads of every move (1 principal × 2k positions, all written)", units: 2, of: movesToFresh(model), guard: (k) => ({ principals: 1, positions: 2 * k, written: 2 * k, writtenUnread: 0, twoWords: 0, oneWord: 0 }) },
    folderMasks: { what: "masks of root-folder entries (UNBIND of BOUND heads)", units: 1, of: atOnePlace("unbindFolder") },
    folderMasksGuarded: { what: "the same masks guarded over their heads (1 × k, all written)", units: 1, of: atOnePlace("unbindFolder"), guard: (k) => ({ principals: 1, positions: k, written: k, writtenUnread: 0, twoWords: 0, oneWord: 0 }) },
    folderRestores: { what: "restores of masked root-folder entries to their kept files (BIND of MASKED heads with a kept target; priced by restoreFolder)", units: 1, of: atOnePlace("restoreFolder") },
    folderRestoresGuarded: { what: "the same restores guarded over their heads (1 × k, all written)", units: 1, of: atOnePlace("restoreFolder"), guard: (k) => ({ principals: 1, positions: k, written: k, writtenUnread: 0, twoWords: 0, oneWord: 0 }) },
    tagNumberChangesGuarded: { what: "number changes on asserted tags on a one-word topic, guarded over their heads (1 × k, all written)", units: 1, of: atOnePlace("bindTagNumberChange"), guard: (k) => ({ principals: 1, positions: k, written: k, writtenUnread: 0, twoWords: 0, oneWord: 0 }) },
    edits: { what: "edits of the author's files (PUBLISH files-child/1 form 0 with an 18-byte document, BIND HEAD re-bind; 2 actions each)", units: 2, of: edits },
    editsLensGuarded: { what: "the same edits guarded by a 64-principal lens at each file's HEAD position (64 × k: the author's k heads written, 63 other authors' BOUND HEADs per file, two words each)", units: 2, of: edits, guard: (k) => ({ principals: LENS_PRINCIPALS, positions: k, written: k, writtenUnread: 0, twoWords: (LENS_PRINCIPALS - 1) * k, oneWord: 0 }) },
    editsLensOneGuarded: { what: "one edit guarded by a 64-principal lens at the file's HEAD position (64 × 1: the author's head written, 63 other authors' BOUND HEADs, two words each); fixed at one edit", units: 2, fixedK: 1, of: edits, guard: () => ({ principals: LENS_PRINCIPALS, positions: 1, written: 1, writtenUnread: 0, twoWords: LENS_PRINCIPALS - 1, oneWord: 0 }) },
    creates: { what: "CREATEs (a publication that touches no head)", units: 1, of: repeat({ kind: "create" }) },
    createsGuarded1x128: { what: "the same CREATEs guarded over 1 × 128 BOUND TAG heads none of them writes (two words each)", units: 1, of: repeat({ kind: "create" }), guard: () => ({ principals: 1, positions: 128, written: 0, writtenUnread: 0, twoWords: 128, oneWord: 0 }) },
    createsGuarded2x128: { what: "the same CREATEs guarded over 2 × 128 BOUND TAG heads none of them writes (two words each)", units: 1, of: repeat({ kind: "create" }), guard: () => ({ principals: 2, positions: 128, written: 0, writtenUnread: 0, twoWords: 256, oneWord: 0 }) },
    // ---- folder marks (BIND(CHILD_MARK, parent, role = child → child); docs/design/folder-marks.md): first statements
    // under the root and under FloorPlan.t.sol's one-word topic, the walk of one path, and the later statements at
    // that topic. A mark is priced by the floor's three class rows like every other purpose (no surcharge)
    // folder marks. The j-th first statement of a publication at one parent finds the lists there j entries longer
    // (firstListsOf); OTHER_FIRST_MARKS is what the other author filed there first.
    markFirstsRoot: { what: "first marks of top-level places (children of the root), nobody having marked anything at the root", units: 1, of: markFirsts(model, "bindMarkFreshRoot", 0) },
    markFirstsTopic: { what: "first marks of children of a one-word topic nobody has marked anything at", units: 1, of: markFirsts(model, "bindMarkFreshTopic", 0) },
    markFirstOne: { what: "one first mark of a child of a one-word topic nobody has marked anything at; fixed at one mark", units: 1, fixedK: 1, of: markFirsts(model, "bindMarkFreshTopic", 0) },
    markWalk: {
      what: "the walk of one new path (folder-marks.md 7.2): the first mark of each of its k levels, the top level's under the root, top level first; nobody has marked anything at any of its parents", units: 1,
      of: (k) => range(k).map((j) => ({ kind: "bind", cost: j === 0 ? "bindMarkFreshRoot" : "bindMarkFreshTopic", first: true, lists: firstListsOf(model, null, 0, 0) })),
    },
    markFirstsSecondAuthor: { what: `a second author's first marks of children of a one-word topic, another author having marked ${OTHER_FIRST_MARKS} of its children first`, units: 1, of: markFirsts(model, "bindMarkSecondAuthorTopic", OTHER_FIRST_MARKS) },
    markLoneNoes: { what: "first \"not this\" statements about children of a one-word topic nobody has stated anything at", units: 1, of: markFirsts(model, "unbindMarkLoneTopic", 0) },
    markHides: { what: `hides (first \"not this\" statements) of children of a one-word topic, another author having marked ${OTHER_FIRST_MARKS} of its children first; a hide files nothing`, units: 1, of: markFirsts(model, "unbindMarkLoneSecondAuthorTopic", null) },
    markMasks: { what: "\"not this\" on the author's marks of children of a one-word topic (UNBIND from BOUND)", units: 1, of: atOnePlace("unbindMark") },
    markReleases: { what: "releases of the author's marks of children of a one-word topic", units: 1, of: atOnePlace("releaseMark") },
    markRestores: { what: "restores of masked marks of children of a one-word topic (BIND from MASKED)", units: 1, of: atOnePlace("restoreMark") },
    markNumberChanges: { what: "pins of the author's marks of children of a one-word topic (a REBIND to the same child with a new number)", units: 1, of: atOnePlace("bindMarkNumberChange") },
    markYesesAfterLoneNoes: { what: "marks after lone \"not this\" statements about children of a one-word topic (a BIND on a head that never bound: bindMarkAfterNo)", units: 1, of: atOnePlace("bindMarkAfterNo") },
    createFiles: {
      what: "create-file recipes into the root folder (5 actions each)", units: 5,
      of: (k) => range(k).flatMap((j) => [
        { kind: "create" },
        { kind: "publish", shape: "files-root/1 form 0", bytes: CREATE_FILE_ROOT_BYTES, fresh: true },
        { kind: "publish", shape: "files-name/3", bytes: CREATE_FILE_NAME_BYTES, fresh: true },
        { kind: "bind", cost: "bindHeadFresh", first: true },
        // the root folder holds none of the author's files before the first
        { kind: "bind", cost: "bindFolderFreshFile", first: true, lists: firstListsOf(model, null, j, j) },
      ]),
    },
  };
}

/** One statement on the deepest topic of a `depth`-word path, by what exists (a planner picks per ancestor; these are
 *  the uniform cases). The depth enters the model only here: a first TAG statement files at every proper ancestor
 *  (`tagLevel`). No other action has a depth term: a later TAG statement, a named entry, a HEAD or PROPERTY bind, a
 *  label and every PUBLISH cost the same at any depth. */
export const DEPTH_CASES = {
  firstTagNothingExists: { what: "a first tag at a position no author has stated, every roll-up list at every ancestor empty", cost: "bindTagFresh", levels: ["mineNew", "sharedNew"] },
  firstTagListsExist: { what: "a first tag at a position no author has stated, the author's and the shared roll-up lists at every ancestor in use (no fresh word)", cost: "bindTagFresh", levels: ["mineExisting", "sharedExisting"] },
  firstYesPositionExists: { what: "a first yes at a position another author has stated, the author's roll-up lists empty, the shared ones in use", cost: "bindTagSecondAuthor", levels: ["mineNew", "sharedExisting"] },
  firstYesEverythingExists: { what: "a first yes at a position another author has stated, every roll-up list in use", cost: "bindTagSecondAuthor", levels: ["mineExisting", "sharedExisting"] },
};
/** The search stops here; a case that still fits is reported with `reachedSearchLimit`. */
export const DEPTH_SEARCH_LIMIT = 4096;

/** The caps a pair without a protocol cap is planned at (`planning.txGasCapBySchedule["<pair>"].plannedAt`): the first
 *  is the one the vectors' `schedules["<pair>"]` and `deepestPaths["<pair>"]` use and test/integration/FloorPlan.t.sol
 *  proves. null for a pair whose cap is the protocol's. */
export const plannedCaps = (model, pair) => model.planning.txGasCapBySchedule?.[pair]?.plannedAt ?? null;
/** The cap the vectors plan a pair at: the protocol's, else the first planned cap. */
const vectorCap = (model, pair) => plannedCaps(model, pair)?.[0];

/** Per pair and case, the deepest path one publication of ONE such statement is planned for by the rule (the
 *  principal has written before), with the rule's figures there and at one word more. The tagLevel terms are measured
 *  on 2-word and 6-word topics and validated to 64 words; past that the figure is the model's straight line. */
export function deepestPaths(model) {
  const out = {};
  for (const schedule of Object.keys(model.profiles)) {
    const pl = planner(model, schedule, { txGasCap: vectorCap(model, schedule) });
    const rows = {};
    for (const [name, c] of Object.entries(DEPTH_CASES)) {
      const at = (depth) => pl.check([{ kind: "bind", cost: c.cost, first: true, levels: depth > 1 ? Object.fromEntries(c.levels.map((k) => [k, depth - 1])) : {} }]);
      assert.ok(at(1).fits, `${schedule} ${name}: the rule plans no such statement at a one-word path`);
      let depth = 1;
      while (depth < DEPTH_SEARCH_LIMIT && at(depth + 1).fits) depth++;
      const pick = (v) => ({ E: v.E, K: v.K, V: v.V });
      const next = at(depth + 1);
      rows[name] = {
        what: c.what, cost: c.cost, levels: c.levels, depth, budget: at(depth).budget, ...pick(at(depth)),
        ...(next.fits ? { reachedSearchLimit: true } : { next: { depth: depth + 1, refused: next.refused, ...pick(next) } }),
      };
    }
    out[schedule] = rows;
  }
  return out;
}

/** The rows of one pair at one cap: per shape, the largest planned count and the rule's figures for it and for one
 *  unit more (which the rule must refuse, or which exceeds the action limit). */
function planRows(model, pair, txGasCap) {
  const pl = planner(model, pair, { txGasCap });
  const rows = {};
  for (const [name, s] of Object.entries(shapes(model))) {
    const max = Math.floor(model.planning.limits.maxActions / s.units);
    const opt = (j) => (s.guard ? { guard: s.guard(j) } : {});
    // a shape with `fixedK` is checked at that size only (it must be planned); it has no "one unit more"
    const k = s.fixedK ?? pl.largest(s.of, max, s.guard);
    assert.ok(k > 0, `${pair} ${name}: the rule plans no publication of this shape`);
    const at = pl.check(s.of(k), opt(k));
    if (s.fixedK) assert.ok(at.fits, `${pair} ${name}: the fixed size ${k} is not planned (${at.refused})`);
    const next = !s.fixedK && (k + 1) * s.units <= model.planning.limits.maxActions ? pl.check(s.of(k + 1), opt(k + 1)) : null;
    if (next) assert.equal(next.fits, false, `${pair} ${name}: k + 1 planned, so k is not the largest`);
    const pick = (c) => ({ E: c.E, K: c.K, V: c.V, ...(c.T !== c.E ? { T: c.T } : {}), planned: c.planned, prefixFloor: c.prefixFloor, finalReserve: c.finalReserve, freshSlots: c.freshSlots, rewrites: c.rewrites });
    const guardOf = (j) => (s.guard ? { guard: s.guard(j), guardBytes: guardBytes(s.guard(j)) } : {});
    rows[name] = {
      what: s.what, units: s.units, ...(s.depth ? { depth: s.depth } : {}), k, actions: k * s.units, budget: at.budget, ...pick(at), ...guardOf(k),
      next: next ? { k: k + 1, refused: next.refused, ...pick(next), ...guardOf(k + 1) } : { k: k + 1, refused: s.fixedK ? "fixedK" : "maxActions" },
    };
  }
  return rows;
}

/** test/vectors/floor-plan.json (efs/vectors/floor-plan/2): per (target, schedule) pair, keyed "<target>/<schedule>",
 *  and shape, the largest planned count and the rule's figures for it and for one unit more (which the rule must
 *  refuse, or which exceeds the action limit). `txGasCap` names the cap each pair's rows are planned at; a pair whose
 *  cap is a parameter (shanghai/shanghai) is planned at the first of its `plannedAt` caps there, and at every one of
 *  them under `caps`. `deepestPaths` is per pair too, at the same cap. */
export function planVectors(model) {
  const out = {
    schema: "efs/vectors/floor-plan/2",
    note: "Written by tools/release.mjs from gas/model.json with tools/gas-plan.mjs (the planning rule); read by test/integration/FloorPlan.t.sol, which builds each shape at `k`, checks the kernel's quote equals `prefixFloor`/`finalReserve`, proves the publication admitted under the per-transaction cap, and sends it with the gas the planning rule gives a sender: max(E, V) scaled by 100 / (100 − `headroomPercent`) must admit it (the model's error is inside the headroom; on a pair that splits state gas off, plus the state gas the publication measures). `planned` is max(E, V), plus the model's state gas T − E on such a pair (T, the model's whole gas, is given only there); sent with exactly `planned` a shape is admitted or the test logs the least gas that admits it. Every map is keyed by (target, schedule) pair, \"<target>/<schedule>\" (tools/targets.mjs): schedules, txGasCap, caps and deepestPaths.",
    headroomPercent: model.planning.headroomPercent,
    txGasCap: {},
    schedules: {},
  };
  const caps = {};
  for (const pair of Object.keys(model.profiles)) {
    const at = plannedCaps(model, pair);
    const cap = at ? at[0] : txGasCapOf(model, pair);
    out.txGasCap[pair] = cap;
    out.schedules[pair] = planRows(model, pair, at ? cap : undefined);
    if (at) caps[pair] = Object.fromEntries(at.map((c) => [String(c), c === cap ? out.schedules[pair] : planRows(model, pair, c)]));
  }
  if (Object.keys(caps).length) out.caps = caps;
  out.deepestPaths = deepestPaths(model);
  return out;
}
