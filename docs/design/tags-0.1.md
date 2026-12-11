# Tags, topics and homes: SDK design (0.1)

> **Built at the tag-release re-vendor** (contracts `2462e54`), as `@efs/sdk/tags`. It follows the owner's 2026-11-25
> rulings on tags (T-1 to T-5, and "the shared tag": paths tell tags apart, words connect them). Folders are separate:
> a folder is a Files Type with minted ids and named entries (`api-0.1.md`, "Folders").
>
> **Built:**
> - ids and the chain's word and text grammars (`checkWord`, `checkText`, `wordPageId`, `pathId`, `homeId`,
>   `propertyKey`). They match `test/vectors/topics.json` code for code: 197 words, 45 texts, the paths, and every
>   EfsTopics builder's actions and hashes;
> - the number law (`numbers.json`);
> - `planTag` / `planDeny` / `planUntag`: registration strictly before the tag (pages, then path records, root first;
>   earlier parts for a deep new path), the 16-bit number, lone negatives, number changes and restores, address
>   targets. Each statement is priced by its tag row and the per-level terms, by the planning rule;
> - `topicItems` (Mine, Everyone, Raw; exact or roll-up): who decided each row (`decider`: a Lens author or the
>   public tier); the scan status, where only EXHAUSTED ends a listing and every other page carries a cursor; two
>   limits per page (rows wanted, entries read); repeats removed by thing across calls and pages (`dedup`); per-call
>   bounds from the gas model's `reads` section;
> - row kinds: every `topicItems` row says what its thing is at the page's block (`kind`, and `typeId` for a record).
>   A record is a `folder`, a `revision`, a `topic` (a word page or a path record) or a `record` (a record of any
>   other Type, another app's: its Type in `typeId`; it was `other` before 2026-12-10); a padded address is an
>   `address` (free); a created subject is a `subject`; an id no record or subject has is `other`. That costs one batched round trip a
>   page (`records` and `subjectInfo`). A subject is a file or another app's subject, so it is never called `file`
>   without the exact tier (`kindsExact`): its creator's HEAD and the record that HEAD names, two more round trips,
>   give `file` for a Files revision and `other` for anything else. A `kinds` filter is applied by the SDK per call:
>   - a page reads further to fill `rows`;
>   - what it leaves out is counted (`counts.filtered`) and remembered for de-duplication;
>   - it never ends a page (only EXHAUSTED does) and is part of the cursor;
>   - `file` in it turns the exact tier on, and `subject` can't be asked for with that tier.
>
>   A kind the chain can't answer makes the page UNKNOWN, never a guessed kind;
> - `tagsOf`, `topicChildren` (each child's word read back and checked against its parent; an optional fold skips a
>   word that is not its own fold), `wordPage`, `topicPath`, and `placeCount` / `authorCount` ("about" figures;
>   a count is COMPLETE or UNKNOWN, never a partial figure: `coverage` is always "COMPLETE");
>   a word nobody has used (`wordPage`) or a topic nobody registered (`topicChildren`) is ABSENT_PROVEN, never a
>   refusal, and a registered topic with nothing below it is an empty, finished page;
> - the hidden-child rule (section 5.4): in a roll-up through a Lens, a child topic the first Lens author with a
>   stance hides where it hangs hides everything filed at or below it (`counts.hiddenByChild`);
> - every reader reply is checked before use, and a failed check is the endpoint's fault (RPC_ERROR), never a row:
>   - each row's position is its own (topic, thing), and an exact read's topic is the place;
>   - a roll-up row's topic lies below the place (walked up its path records, each id recomputed);
>   - a decider names that Lens index's author, with a number of 0 or more, and an Everyone row has a yes;
>   - each place of a word page or of a topic's children is (its parent, that word);
>   - a page that is not the end gives a resume point;
> - a read the node refuses as too large (out of gas) is tried again with half the bounds, up to four times, before
>   it is UNKNOWN; an endpoint's throttle (HTTP 429, or -32005) is never "too large": the read fails over to the next
>   endpoint, never asked smaller there;
> - batches: each planned part carries the planner's own estimate (rows, per-level terms, the floor), which
>   `packBatches` sums; a part with tag binds and no estimate is never batched;
> - topic statements: `planLabel` (a topic's or a home's name in one BCP 47 language, lowercased; the text/1 record
>   published when new), `planSame` and `planBroader` (both ends registered earlier in the same save, as the
>   validator's codes 10 and 11 need; a topic is never either of these to itself), each with `remove: true` for a
>   RELEASE of your own, refused UNCHANGED or NOT_STATED. Each is priced by its measured row (first measured at contracts 0fb4804; the vendored gas model is now 19891fe's (the guard release; its later rows are 04526b1's, re-measured), whose later rows take the long tier and are chosen by the head: a yes where you only ever said no is `bind<Purpose>AfterNo`, a label set again after its removal `restoreProperty`, each corrected for its position by the binding's history word: api-0.1 "The list tiers" and "Later rows by head"): a
>   first label `bindPropertyFresh` (a new text adds the text/1 row), a later one `bindPropertyRebind`, a first
>   `same` `bindSameFreshWord` (the dearer of the two first-same rows), a first `broader` `bindBroaderFresh`, a later
>   bind `restoreSame` / `restoreBroader`, and a removal `release*`, as the reference planner prices them; the label
>   language is lowercased (ASCII A–Z) exactly as EfsTopics.labelKey folds it;
> - names (section 5.5): `labelOf(subject, { lens, langs })`, and `topicName(topic, { lens, langs })` for every
>   segment: a path-level label from the Lens, else the word's label, else the word (`source`). In each language,
>   in the reader's order, the first Lens author with a label decides, and an earlier one's "no label" (MASKED) stops
>   that language. A label is used only when its target really is an admitted text/1 record (its id recomputed from
>   the body read back); a winning yes that is not one is "no usable label here" for that language (reported in the
>   `unusable` list, with its author), never a later author's label, and the next language is tried (section 5.12).
>   A failed read is UNKNOWN, never "no name";
> - properties (section 5.12): `planProperty` sets or takes back any key on any node (a place, a home, a file, a folder
>   or a record) to a text, a record, a file or an address; `propertyOf` reads one key and `propertiesAt` a subject's
>   keys under a Lens (the first author who has spoken decides); a label is the property `label:<lang>`, and
>   `planLabel` and `labelsAt` go through the same code. A key comes in three lanes, each its own input: a named key
>   (the authoring profile, then hashed), exact key bytes (hashed as given) or an exact role id (used as given), and
>   every planner and reader takes all three (`resolvePropertyKey`). Every author's statements of one key are not on
>   chain for PROPERTY (`propertyAuthors` is UNSUPPORTED);
> - a file's name in a topic (spec §3.7): `fileNames(files, { lens, scan })` reads each file's FOLDER backlink list
>   itself (no chain reader serves its entries): the newest `scan` (default 16, up to the index's uint16) entries, each one's author, position, the
>   author's current head there (an entry counts only while it still binds the file) and its name record. Order: the
>   tagger's own entry in their home or a folder they created, else the creator's, else the first Lens author's, else
>   null (the client shows media type and a short id); `complete` is false when a null is not proven;
> - synonyms gathered at both levels (spec §3.5): `topicSynonyms(topic, { lens })` gives the places joined to a topic
>   by "same as" (path ↔ path, word page ↔ path, word page ↔ word page) and each word's word-level synonyms (word page ↔
>   word page only), found from both sides (each Lens author's own statements, and the list of statements naming the
>   topic), each edge decided by the Lens law at its position (an earlier "not the same" decides it), by default 4 hops,
>   16 topics and 16 entries per list (each raisable), with `limited` and `complete` saying when it stopped short or can't prove an
>   absence; ids are never merged. Each joined place carries `said`, its deciding statement's own direction ("subject
>   is the same as other"), so its author can release exactly that statement;
> - `topicBroader(topic, { lens })`: one hop each way over "broader" statements, the topics it is under (`broader`)
>   and the topics under it (`narrower`), found from both sides and each decided by the Lens law at its position, with
>   `said`, `limited` and `complete` as above;
> - `lensTagsOf(thing, { view, lens, rows, entries, cursor })`: a thing's tags as a Lens sees them, applied by the SDK
>   over the chain's `about` list (which reads no Lens), per (place, thing): the first Lens author with a stance decides
>   (a yes: the Lens tier with their number; "not this": hidden, counted); with none, Everyone shows the public tier
>   when someone says yes, and Mine nothing. topicItems' page laws: two limits, only EXHAUSTED ends, repeats removed by
>   place across pages; each place checked to name the thing, each head reply checked against the Lens law, and a
>   deciding yes checked to name the thing. `tagsOf` stays the unfiltered list;
> - `tagAt(place, thing, { lens })`: one (place, thing) under a Lens ("is this nsfw under my Lens?"): every Lens
>   author's head at the TAG position in one call at one block, by the same law. The thing is 32 bytes of hex or a
>   target as `planTag` takes it (a FileRef, RevisionRef, FolderRef, topic, record or address), mapped to the same word
>   `planTag` files it under, so a file tagged by its FileRef is read by the same FileRef. `applies` with the deciding author's
>   `decider: { author, number }`, and every Lens author's `number` (null with no stance) in Lens order (each `author`
>   a PrincipalId: `addressOf(author)` gives a key principal's address, `efs.lens.principalOf(address)` makes one). `applies:
>   false, decider: null` means no Lens author has a stance, not that the crowd says no (`authorCount` has the crowd's
>   yeses). With no `lens`, the client's default Lens, as every tag read; an empty Lens is MISUSE, as there. So an
>   Everyone Lens, when ruled, lands where the other tag reads' does. A head reply that breaks the law, or a deciding
>   yes about another thing, is the endpoint's fault (UNKNOWN when no endpoint gives a sound one);
> - save effects for every tag planner: `tags.tag` / `tags.deny` (topic, number, targets), `tags.untag`,
>   `tags.label`, `tags.same`, `tags.broader`, with registration-only parts folded into their save's kind
>   (`tags.register` when a save is nothing else), on the record and through resume;
> - `topicItemsMerged(topic, { view, lens, synonyms })` (section 5.3): a topic's items with its Lens's synonyms, a
>   separate read so topicItems' paging is untouched. Mine or Everyone only (Raw has no Lens, so MISUSE), and a home
>   has none (MISUSE). Each row names the list it came from (`via`: self, same or swap, with its hops);
>
>
> **Not built yet:**
> - the fold rule itself (Q53, James's). Meanwhile the interim fold `foldWord` (PM default D15, section 2) is the
>   default fold step of the planners, the reads and `parseLink`;
> - the junk rule for children (two distinct authors), which needs a per-child author figure the readers don't
>   give.

## 1. The model

- A **word** is folded text (`tesla`). Words are shared and unowned.
- A **topic** is a path of words (`/cars/tesla`). `/cars/tesla` and `/people/tesla` are different topics.
  - Its id comes from records anyone can compute: a **word page** (the word as body; also the root-level topic
    `/tesla`) and, for two or more words, a **path record** `(parent topic, last word's page)` *(pending contracts)*.
  - Ids depend only on the words: never on an author, a Realm or a chain.
  - A topic is permanent. It is never renamed or moved; a "moved to" statement points readers at another one.
- A **tag** is one author's statement "thing X is in topic T, with number n".
  - `n ≥ 0` applies, `n < 0` denies, and no statement means the author said nothing.
  - What the size of `n` means is each app's choice.
- A **home** is the place derived from an address (the address as a left-padded word). Anyone can attach to it, and it
  needs no record.
- A **Lens** is an ordered list of authors. For each (topic, thing), the first author with a stance decides.

## 2. Folding and the link grammar

- **`fold(text)`** gives the word a typed string stands for, or the rule it breaks. The rule (`efs/fold/1`) pins one
  Unicode version and refuses characters not assigned in it, so a later Unicode can never change an existing id.
- **The ruled fold (James, 2026-11-26, Q53): NFKC_Casefold plus the white-space step**, `efs/fold/1`, pinned to
  Unicode 18.0.0. Built (`src/names/word-fold.ts`, `test/word-fold.test.ts`), **not active yet**: the interim fold
  below stays the default until the contracts' fold data file is vendored. For a typed word:
  1. the white-space step (Unicode `White_Space`): trimmed at both ends, and a run of white space with the underscores
     touching it becomes one underscore (`a_ b`, `a _b`, `a__ b`, `a b` and `a　b` all give `a_b`; `model__y`,
     `__init__` and `_tesla` keep theirs);
  2. a character of rule 3 (`never`: controls, private use, surrogates, bidi controls, invisibles, tag characters)
     that the fold would change refuses the word, never stripped: at 18.0.0 every bidi control, invisible and tag
     character (FoldStep refusal `bidi-control`, `invisible` or `tag-character`). The rest of rule 3, and every other
     character the chain refuses, the fold leaves in place for `checkWord`;
  3. toNFKC_Casefold: the per-code-point NFKC_CF mapping of the text as typed, then NFC (canonical decomposition,
     ordering by combining class, composition; Hangul algorithmic), as the UCD defines it ("apply NFC after mapping
     each character") and ICU computes it. Joiners and variation selectors are removed (`❤️` gives `❤`);
  4. the white-space step again (`東京　都` gives `東京_都`; `ﷺ` gives `صلى_الله_عليه_وسلم`).

  For an all-ASCII word it is exactly the interim fold (A–Z to a–z, the same white-space step), so no ASCII word
  changes when it switches on.
  - **Unassigned code points are admitted (James, 2026-12-10):** "Definitely admit as it would be really cruel to
    people or agents 50 years from now using new languages that can't be used in EFS." The fold maps an unassigned
    code point to itself (the unassigned default-ignorables, such as U+2065, are removed, as NFKC_CF says). The data's
    `unassigned` table is loaded and checked, and never used to refuse.
  - **Data, never the engine's tables.** No `normalize`, no `\p{…}`, no `toLowerCase`: every Unicode fact comes from
    one data file, `fold.json`, which the contracts' generator writes from the pinned UCD 18.0.0 files (with their
    sha-256) and which rides the vendored bundle under the drift check. Its shape (revision 2, contracts-v2
    `tools/unicode/README.md`): `{ unicode: "18.0.0", notes, sources, nfkcCasefold, decomposition, ccc, composition,
    whiteSpace, refusedWord, refusedText, leftToSdk, unassigned, never }`. An `nfkcCasefold` row is a list row,
    `[lo, hi, [scalars]]` (every code point maps to the list; empty: removed), or a run, `[lo, hi, [first], step]`
    (lo, lo+step, … map to first + (c − lo)). The loader refuses anything else as INVARIANT, for example another
    version, rows out of order or covering a code point twice, a Hangul row, a mapping that maps again or makes a
    character of `never`, a composite that doesn't decompose to its pair, or overlapping `never` groups.
  - **Two derivations, cross-checked.** The contracts' file (builder/unicode 6adebf5, copied to
    `packages/sdk/test/vectors/fold-data-contracts-6adebf5.json` until it is vendored) and a second derivation from
    ICU 79.1 (`docs/design/word-fold/`: `fold-data.cpp`, `fold-data.mjs`; `fold-data-icu-18.0.0.json`) agree on every
    table, compared by meaning (`compare.py`, and a test). Every fold test runs on both, against ICU's own string fold
    (2,000 random strings, `strings.py`), every code point, and both evaluations' vectors. The contracts'
    `fold-vectors.json` (all 20,171 NormalizationTest rows and 4,484 NFKC_CF samples) passes on both too.
  - **When the data file lands:** codegen writes it from the vendored bundle into `src/generated/` (in a compact
    encoding, about 28.5 KB gzipped, decoded on first use; the JSON as published is about 61 KB gzipped), and in
    `fold.ts` `foldWord` becomes the ruled fold, `FOLD_RULE` becomes `efs/fold/1`, and `checkStableWord` becomes
    "the word is its own fold" (a single check `not-folded`; the `nfc`, `lowercase`, `nfkc-casefold` and
    `unassigned-or-private` checks go, and so does every use of the engine's Unicode data).
- **The interim fold, until the ruled one is switched on** (`foldWord`, `FOLD_RULE = "efs-sdk/fold/interim-ascii-1"`; PM default D15,
  2026-11-26). It is the default fold step of every planner, every read that takes words, and `parseLink`. A caller
  passes its own `fold` to override it; `parseLink(…, { fold: null })` parses the grammar alone.
  - **A word made only of ASCII** goes through the fold evaluation's white-space step (`analyze.py`'s `pre`), then
    A–Z become a–z. White space (tab, LF, VT, FF, CR, space) is trimmed at both ends, and a run of white space together
    with the underscores touching it becomes one underscore: `Notes` → `notes`, `My Notes` → `my_notes`,
    `model _ y` → `model_y`. An underscore with no white space next to it stays: `model__y`, `__init__`, `_tesla`.
  - **Any other word is left exactly as typed** and judged by the grammar as before (`Straße` is refused for its `S`).
    Writes then apply the guard below.
  - **The write guard** (`checkStableWord`, tag PM 2026-11-26). A write that adds a statement (planTag, planDeny,
    planLabel, planSame, planBroader) refuses a word with any non-ASCII character unless both candidate rules leave
    it unchanged. MISUSE carries `details: { rule: "unstable-until-ruled", check }`, and the message says "can't be
    used until the tag text rule is chosen". The word must pass all of these:
    - `nfc`: it is NFC already;
    - `lowercase`: lowercasing leaves it unchanged (rule A's fixed point, the final sigma included);
    - `nfkc-casefold`: no character changes under NFKC_Casefold (rule B's fixed point: ß, ς, both Cherokee cases,
      full-width forms, ligatures, default-ignorables);
    - `unassigned-or-private`: no private-use or unassigned character;
    - `leading-mark`: it doesn't start with a combining mark.

    So `café`, `kırmızı`, `日本語` and `🚗` are written, and `École`, `Ｔesla`, `ﬁle`, `straße` and `οδος` are refused.
    Every non-ASCII vector of the fold evaluation is a test: the guard admits exactly when both rules give the input
    back. Taking a statement back (planUntag, `remove: true`) is never refused, and reads and links still pass such a
    word through, so anything written before can be found and cleaned up. It uses the engine's Unicode data (Node 24
    and current browsers: Unicode 16), so until a version is pinned two engines can disagree on very new characters.
  - **It never contradicts the ruling.** Both candidates give the same word for every ASCII input: every all-ASCII
    vector of the evaluation is a test (`test/fold.test.ts`). With the guard, every word written now is one both
    rules give back as it is. So the word's text the interim writes is the text under either rule, and the ruled rule
    extends it. Its topic id is not promised to stay: the word Type's id covers the
    chain's refused-character table, which is regenerated from the pinned Unicode version.
- **Vectors are shared with the contracts**, including words that must be refused. Two SDKs with two fold tables would
  give two ids for one typed word.
- **Whitespace** is part of the rule: trimmed at both ends, and a run of whitespace inside a word becomes one
  underscore. Zero-width and bidi control characters are refused, never stripped (the evaluation says which scripts
  would need one, if any).
- **Its own export.** `fold` and its tables ship as their own entry point, so an app that never touches tags does
  not pay for them under the size gate.
- **The chain's word rules** (`topic-word/1`, contracts 04526b1 item 53; the label is unchanged, its rule and Type id
  are new), checked again by the SDK before planning so a bad word is never a revert, and `checkWord` returns the
  chain's first refusal:
  - 1 to 255 bytes of well-formed UTF-8 (codes 1, 2);
  - of ASCII only `a–z`, `0–9`, `-`, `_` and `.` (code 3: capitals, space, controls and every other punctuation
    character, `~` anywhere included: so a word never needs escaping in a link and leaves every delimiter free;
    `c++`, `c#`, `don't`, `q&a` and `~tesla` are not words, `cpp`, `.net`, `sci-fi` and `model_3` are);
  - no refused character (code 7);
  - not ending with `.` (code 4: `.`, `..`, `inc.`; a chat app trims a full stop after a pasted link);
  - not starting with `-` (code 9: `-word` stays free to mean "not" in link syntax; a `-` elsewhere is fine);
  - not `0x` followed by 40 hex digits (code 6: so no word page can shadow a home). Code 5 (once a leading `~`) is
    unused and never reused.
- **Links.** `parseLink` returns which kind a link is, and never guesses:

| Form | Kind |
| --- | --- |
| `/<word>/<word>/…` | a topic: segments are percent-decoded, then folded, then hashed |
| `/<word>` | that word's page |
| `/0x<40 hex>/<name>/…` | a home, then folder and file names, which keep their case (files-name/3) |
| `/~efs/o/…`, `/~efs/v/…` | permanent object and revision links (as built) |
| `/~efs/o/<folder>/<name>/…` | a path from a folder named by its id, the shared root included (see api-0.1) |

  Trailing slashes are ignored and empty segments are refused. A folded word must pass the chain's word grammar
  (`checkWord`), so a link never names a word the chain can't hold (a bidi control, a joiner, a no-break space…):
  it is INVALID `bad-word` with `word`, `segment` and the chain's `code`. Every first segment starting with `~` is reserved for
  the system. The shared root has no named link of its own (no `~root`), and `~home` is never defined. No link addresses a named file through a topic until the owner settles whether a file's name is the last
  word of a path.

## 3. Ids (pure, no chain read)

```ts
fold(text: string): { ok: true; word: string } | { ok: false; rule: FoldRule };
topicId(words: readonly string[]): TopicId; // folds each word, then the word page and path record ids
homeId(address: Address): Hex;              // the address as a word, no hash
```

Resolving a topic path is folding and hashing, never a Lens walk. Folder and home paths keep the Lens walk
(`resolvePath`).

## 4. Writes

```ts
planTag(efs, w, { topic: TopicRef | readonly string[]; targets: readonly TagTarget[]; number?: number }, opts)
planUntag(efs, w, { topic; targets }, opts)  // back to "said nothing" (RELEASE)
planDeny(efs, w, { topic; targets; number?: number }, opts) // a negative number (default -1)
type TagTarget =
  | FileRef | RevisionRef | FolderRef | TopicRef
  | { kind: "record"; id: Hex } // any record, of any Type
  | { kind: "address"; address: Address };
```

- **The number on the wire** *(pending contracts)*. The number is 16 bits: -65,536 to 65,535. BIND carries `n` in
  the action's `salt` word (0..65,535). UNBIND carries `-1 - n` (for `n` from -1 to -65,536). RELEASE carries 0.
  - Today's actions keep their meaning: a bind is 0 and a mask is -1.
  - A number outside what the release defines is refused with MISUSE at plan time, never a revert. The range comes
    from the release constants, not from this SDK.
- **Changing a number** is one action, with the usual compare-and-swap on the author's own binding: a positive to
  another positive is a rebind, and a negative to another negative is another UNBIND. A first statement may be
  negative (a denial on its own).
- **Targets.** Any existing record or subject, of any Type, other apps' Types included. In particular: a file, or one
  revision of it (for claims about content that an edit could change), a folder, a topic, or an address. Another
  app's record is `{ kind: "record", id }`: any record by its id, checked to exist like a revision, folder or topic
  (one `records` read in the planner's batch; none is TARGET_ABSENT), filed under its id, and read back by its kind at
  the block read (`record` with its `typeId`, or `folder`, `revision` or `topic` when it is one of those). Before it,
  an app tagged its record through the `folder` kind, which checks only that the record exists. An address
  needs no record, including one that has never transacted. An address target is refused only for a file's current
  version (HEAD) and for a folder entry (FOLDER), where the Files readers can't serve it: the chain refuses it there
  with a named error, and the planners refuse it first (MISUSE). TAG allows it, and other apps' purposes are not
  judged by Files (the coming `property` purpose may hold an address value).
- **Registration is planned automatically.** The planner reads which word pages and path records already exist (one
  batched read). It publishes the missing ones parent first, in the same save as the first tag, with no extra prompt.
  A topic must be registered strictly before its tag: the index walks the path at the tag's own position in the
  order, so registrations always come ahead of the tag in a publication, or in earlier parts.
  - A deep new path may not fit one transaction. The planner then splits registration into earlier parts, and the tag
    goes in the last part.
  - Registration parts are idempotent and harmless if the save is abandoned: a registered topic is just a topic.
  - A path is never shortened or skipped to make it fit. If even the split cannot fit, the plan is TOO_LARGE.
- **The review** shows, in plain figures:
  - the topics the save creates (`newTopics`), and the records that registers;
  - each tag, with its topic, target, number, and the author's current stance;
  - the parts, with the gas per part and per tag. Each tag is priced by the contracts' gas model
    (`gas/model.json`), never a constant, by the model's own composition rule (`method.tagLevels`):
    - a first statement on an n-word topic costs `bindTagFresh` (nobody has stated anything on the pair) or
      `bindTagSecondAuthor` (the pair exists);
    - plus, at each of the n − 1 levels above the place, the author's own term (`tagLevel.mineNew` or
      `mineExisting`, by whether that author's list at that level is empty);
    - plus the shared term (`tagLevel.sharedNew` or `sharedExisting`) for a fresh pair of either sign, and, since
      contracts step 3c, for a later author's first yes on an existing pair. A later author's first "not this" files
      nothing below, so it pays only the author's own terms;
    - which lists are priced as new is the model's own field, `tagLists.priceAsNew` (today: exactly 1 entry, or a
      multiple of 5, zero included), read from the model and never typed in;
    - so a deep tag's cost grows with its depth, and the plan reads each term from the profile it plans for.
- **Batches.** Many targets under one topic, or one target under many topics, split by gas like every other plan. A
  batch plans every tag or none, and lists each refusal by index, as the folder planners do.
  - The splitter packs by the model's per-tag prices, never by a fixed count. For scale, the contracts dev measured
    the most first tags one publication holds (spec 7a, contracts step 3c):
    - at depth 64: 8 when the topic's lists already exist (the same after Glamsterdam), and 3 when each tag is on
      its own new path (5 after Glamsterdam);
    - at depth 8: 35 and 18 today, 41 and 27 after Glamsterdam.
  - These figures are a test cross-check only, never constants in code. The model prices each tag on its own, so a
    part it packs may hold fewer tags than these, never more.
- **A tag on an unregistered topic is refused by the chain with a named error**, never a silent miss. The planner
  registers the topic first, so a plan never meets that error.
- **Effects.** One `tags.tag` effect per (topic, target), with the number and its stage. `SequenceRecord.effect`
  names the topic and the targets, so a client can hold new saves per tag.

## 5. Reads

### 5.1 The Lens rule and the three views

- **One rule for every view** (spec 3.1, planning 0109b4a). For a thing X shown at a place, walk the Lens in order.
  The first author with a stance decides: a number ≥ 0 shows X with that number, and a number below 0 hides it. An
  UNKNOWN read never counts as "said nothing".
  - **An earlier Lens author always beats a later one, in a roll-up too.** Where `/cars` shows a thing filed under
    `/cars/tesla`, each Lens author in turn is asked two things: a "not this" for it at `/cars` (the place being
    viewed), then their stance where it was filed. The first answer found decides. So someone further down your Lens
    can't hide what you filed yourself, and your own "not this" at `/cars` keeps a thing off that page even though
    you filed it below.
  - A denial does not travel down to child topics, and a stranger's negative number never hides anything from anyone
    else.
- **Mine:** that walk over the Lens alone.
- **Everyone:** the same walk with "public" at the end. When nobody in the Lens has a stance, the row shows if anyone
  says yes. So everything Mine shows, Everyone shows too.
- **Raw:** no rule, nothing hidden.
- **The everyone token** (James 2026-12-03; S1 and PM rulings 1 and 2, 2026-12-11; api-0.1 "Everyone in a Lens"). A
  Lens may end with `EVERYONE`: "the Lens's authors, then anyone". An empty list is no one, never everyone: only the
  token is. From S2 the token decides what `view` decides today (Everyone is the Lens with the token; Mine is the Lens
  without it; Raw stays). Until S2, `topicItems` (Everyone and Mine), `textsAt`, `topicItemsMerged`, `tagAt` and
  `lensTagsOf` answer a Lens with the token UNKNOWN `EVERYONE_NOT_YET` before any request; Raw reads no Lens, so it
  reads with the token as without it; a Lens without the token reads exactly as before. `fromEveryone: true` marks a
  row by an author who is not one of the Lens's listed authors, token or no token: today the Everyone view's public
  tier (`decider` `public`) and `textsAt` rows by an author outside the Lens.
  - **The token is skipped** where everyone doesn't apply, so a person keeps one list: labels and names (5.5),
    properties (5.10), the `hidden` group of `subFolders` alone, every planner, and joins: `topicSynonyms` and
    `topicBroader` read the Lens's listed authors only, because joins never come from strangers, by rule (that the
    chain keeps no all-authors list of SAME or BROADER is not the reason). A Lens that is the token alone answers there
    as if no listed author said anything, with no request and reason `NO_LISTED_AUTHORS`; a planner refuses it.
    `positionsAt` (5.7) is a generic read of LensReader.list, which takes authors only: UNKNOWN `UNSUPPORTED_PROFILE`
    "never".
  - **On chain:** `TopicEveryoneReader.everyone` takes an empty lens; TopicMineReader and LensReader refuse one. The SDK
    sends the Lens's authors to the Lens readers and the token to the all-authors reader (`splitLens`). A cursor
    built from a Lens includes the token, so a Lens with and without it never share one.
  - **Paging:** the everyone lists can't be read whole within a fixed bound; the reads take `{ budget?, cursor? }` and
    answer UNKNOWN `UNFINISHED` with `next` when they stop before the end (S2 adopts it here).
  - **S2: a link keeps the Everyone view.** Proposal, not built: a link's suggested view may end with the token, and the
    reader accepts it as any suggested view (`acceptSuggestedLens`); `suggestLens` refuses the token until then.
- **Every public row says who decided it** (`decider`): the Lens author and their number, or nobody in the Lens,
  which is the public tier. The client labels public-tier rows one by one and holds back media from that tier.
- **A stranger's "not this" can neither hide a row nor add one** (tag spec 3.2; planning 1b9a059, c0cc5a5).
  - Raw shows every row.
  - Everyone shows a row when someone says yes, and leaves it out when nobody does. The decision is exact: the
    pair's head carries how many authors currently say yes (contracts step 3c), and a row is left out only when
    that count is zero. No author scan decides it, so a stopped scan can never drop a row, and negatives posted
    ahead of the first real tag can't hide it.
  - The row shows "N say yes" from that count. The "no" side is read from the pair's authors, bounded, and marked
    when not every author was read.
- **Public lists are newest first, meaning most recently first stated.** An entry is placed at an author's first
  statement on (topic, thing). Changing a number, or removing a tag and adding it back, never moves it up. The SDK
  offers no "recently active" order and never synthesizes one. The client labels the order "recently added".

### 5.2 Reads

```ts
topicItems(efs, topic, { view, lens?, rollup?, synonyms?, cursor?, limit? }) // a page of things in a topic
tagsOf(efs, thing, { view, lens? })        // the topics a thing is tagged with, and each author's stance
topicChildren(efs, topic, { lens?, showAll?, cursor?, limit? })
wordPage(efs, word, { lens? })             // every place the word is used, grouped by place
```

- **Rows carry what a client needs to order and to explain them:** the target, the number, who decided it
  (`decider`, section 5.1), when it was first stated (its sequence), and, for roll-up, the topic it was filed under.
  - A public row does not say who made the filing that put it at the top. Where that matters, as for a home used as
    an inbox, it comes from the first page of `byName` at that position (section 5.6).
- **Coverage** follows listFolder's rule: COMPLETE only for a list scanned from its start to its end. A page from a
  cursor is at most PARTIAL, and an empty PARTIAL page means "keep reading".
- **A short page is never the end** (spec 3.3). Rows nobody says yes to, repeats and hidden rows are skipped, so a
  page can return fewer rows than asked for, or none, while more remain.
  - Every paged result says whether its list is finished, and if not, gives the point to resume from. Finished is
    claimed only when the list's end was read, never because a page came back short or empty.
  - **The chain says why a page stopped** (its scan status). Only "exhausted", meaning the list ended, finishes a
    listing. Every other status (the entry limit was reached, or the gas reserve stopped it) carries the point to
    resume from. The SDK keeps that in its own result and never turns a stop into an end.
  - **Two limits** (spec 3.3, planning 0109b4a): a page read takes the rows wanted and the entries to read, and stops
    at whichever comes first. One number can't bound both: skipping a padded stretch is cheap, and a shown row under
    a big Lens is not. Anyone can pad a list with rows that get skipped, at about the price of a tag each, so a read
    that kept going until it filled a page could be made to run forever.
  - **The yes-count comes before the Lens** (planning 2be0828). A reader checks a row's yes-count first and asks the
    Lens only about rows someone says yes to, so a skipped row costs one read whatever the size of the Lens. The
    SDK's own merging (synonyms, removing duplicates across pages) follows the same order.
  - **The limits are sized from the gas model:** the per-row and per-skipped-entry read costs in `gas/model.json`'s
    `reads` section, from the release the SDK vendors. Together with the Lens size and the endpoint's per-call cap,
    they set both limits; no constant does.
- **Duplicates.** Roll-up lists a thing filed under `/cars/tesla` and under `/cars/ford` twice in `/cars`. A place's
  own list repeats a thing too (contracts step 3c), so exact-topic reads remove duplicates exactly as roll-ups do.
  The SDK removes duplicates by thing, in Mine as in Everyone, and every result says how far: `dedup: "COMPLETE" | "BOUNDED"` (with the
  bound), so a page never claims a uniqueness it cannot guarantee. The chain's readers dedupe within a page only;
  removing duplicates across pages is the SDK's job (spec 3.3).
  - **Decide a row before marking its thing as seen** (spec 3.3). Only a row that will be shown adds its thing to
    the seen set. A thing filed under two child topics, with no yes at the newer filing and a yes at the older one,
    still shows, through the older one. A reader that marked the thing as seen at the newer row would drop it
    silently. The same holds for every skip: a row left out for its yes-count, a Lens denial or a hidden child never
    marks its thing as seen.
  - **Why a place's list repeats (3c):** it takes an entry for a fresh (place, thing) pair of either sign, and one
    for any author's first yes, so nobody can get in first and keep a later tag out of "newest first". A pair with
    only negatives stays listed. A later author's first negative adds no entry; it is reached through the pair's
    authors list (position-authors), from the place and, for tags, from the thing.
  - **Stated limit:** an author whose first statement on a pair was negative and who later flips to yes gets no new
    entry. The pair is already listed, so nothing is missing; it just doesn't show as new. Reads don't compensate.
  - An in-memory iterator, for a client scrolling one view, keeps the seen set for the session, so it is always
    COMPLETE.
  - A serializable cursor, for resuming, carries the things already returned up to the stated bound; past it the
    result is BOUNDED.
  - The row shown is the newest filing that shows, and it names the topic it was filed under (spec 3.3). A dropped
    duplicate's place stays on the surviving row ("filed under tesla, ford"), the list "where is this filed" shows.
    Clients still dedupe what they render, since they merge synonym lists anyway.
- **Calls stay under the endpoint's gas limit.** A read under a big Lens is expensive (contracts step 4 measured
  `mine` at about 555k gas for a page of 10 at a Lens of 1, and 12.1M for a page of 50 at a Lens of 64). The SDK splits
  each read by Lens and by page so every eth_call stays under a conservative per-call cap. It starts small and backs
  off when an endpoint runs out of gas; a throttled endpoint (429, -32005) is left for the next one instead. A call that ran out of gas is UNKNOWN or PARTIAL, never an empty page, and a
  big Lens never turns into UNKNOWN just because one call was too large.
- **Skipped rows are counted, never dropped silently:** denied, duplicate, below the junk rule, and not their own
  fold (next point).
- **Every listed word is folded again** (a topic's children, a word's places): a row whose word is not its own fold
  is skipped into the `skipped` count. The chain can't check case outside ASCII, unassigned characters or
  compatibility forms, so this keeps a look-alike child that a careless or hostile client registered out of
  listings (tag spec, planning ba33d7f).
- **`tagsOf` has the three views too.** Mine reads the Lens authors' statements. Everyone and Raw read the contracts'
  all-authors list per target, which includes lone negatives for every kind of target, so it shows who says a tag
  applies and who says it doesn't. Hiding still uses only the Lens authors' denials, read directly.

### 5.3 Synonyms and moves

- Two levels: word level (`car` = `cars`) applies to every path using the word, and path level joins two specific
  places.
- Synonyms never merge ids. The reader gathers each list through the "what points at this" list, and merges them in
  time order (statement sequence), removing duplicates.
- By default 4 hops, cycle-safe, and 16 lists per view, each raisable (no upper bound). A view that hits one says so.
- Each synonym is one more list read, and the result reports which lists it merged.
- `topicSynonyms` and `topicBroader` check each statement's other end is a topic (a word page or a path record) with
  `LedgerViews.records`, in calls of at most `limits.maxReadIds` (64) ids at one block. An endpoint that answers
  such a call LIMIT_EXCEEDED is at fault and the read moves on; when every endpoint does, the view is `UNKNOWN` with
  `LIMITS_MISMATCH` (`retry: "never"`): the deployment document's limits don't match the chain.

`topicItemsMerged` builds it (rulings of 2026-11-26, planning spec 3.5):

- **The lists**, gathered on the first page and frozen in the cursor:
  - the topic itself;
  - the places the Lens says are the same (`topicSynonyms`, nearest first);
  - for a path of two or more words, its word swaps. Each word stays, or takes one of its word-level synonyms, and
    one swap is one hop, as one path-level synonym is (`/car/tesla_motors` is two hops from `/cars/tesla`). Only
    registered paths count.
  - They're ordered by hops, places before swaps at equal hops, swaps that change a later word first. They're cut at
    `maxLists` (16 with the topic) and `maxHops` (4), and a cut is `limited`.
- **Synonyms come only from the Lens**, in Mine and Everyone alike: every edge is decided by the Lens law at its
  position, so a stranger's "same" merges nothing into anyone's view.
- **The merge.** A row's `entry` is a binding ordinal from one global counter, unique across lists, and every list
  is stored in rising order. So the lists merge newest first on it:
  - Each list keeps a floor F: every row of it newer than F has been read. F is the page's `frontier` (the reader's
    newest entry not yet processed, since contracts `cbf5b78`), and 0 at EXHAUSTED. A list that returns no rows still
    moves its floor, so a padded synonym list never holds the merge back. F is set only from a page the reader
    served: a refused page carries `frontier` 0 too (since contracts `3ca53ba` every count on a refused page is 0,
    and a PARTIAL list is refused like UNKNOWN), so only EXHAUSTED ends a list.
  - Every served page's `frontier` is checked against the page laws, in `topicItems` too:
    - it is 0 exactly at EXHAUSTED;
    - every row of the page is above it;
    - every row is at or below the frontier of the call before it in the listing;
    - it falls from call to call.
    A break is the endpoint's fault (RPC_ERROR).
  - The newest buffered row is decided once no unfinished list's F is above it, and only the lists that block it are
    read again.
  - A list's entries must strictly fall, within a call and across calls; one that doesn't is RPC_ERROR.
  - A page makes at most 8 rounds and 32 list calls.
- **Dedupe.** One set of things spans every list and page. A thing is marked seen only when it shows, so the newest
  filing that shows wins and names its list; a later sighting is `dedup.dropped`.
- **The viewed topic** (spec 3.1's one walk, with the viewed topic as the viewed place):
  - A row from a synonym list is hidden when any of lens[0..decider] (the whole Lens for a public-tier row) has a
    MASKED head at (viewed topic, thing). So an earlier author's yes at `/autos` beats a later author's "not this" at
    `/cars`.
  - A "not this" at another synonym hides only that synonym's own row (its reader already applied it).
  - Rows from the topic's own list need nothing.
  - A COMPLETE zero from `authorCount` at (viewed topic, thing) skips the heads; any other answer asks them.
  - A hidden row is never marked seen, and is counted in `counts.hiddenAtViewed`.
- **A list that can't be read.** A synonym list the chain refuses is named in `missing`, a required field: empty
  when every list was read, and when it isn't, the client must say "N synonyms couldn't be read". The page stays
  PRESENT with coverage PARTIAL and `complete: false`, and the list isn't retried in that listing. A missing list is
  always UNKNOWN: a sound reader refuses a list only when its index can't vouch for it yet, and any other refusal
  (LIMIT_EXCEEDED, UNSUPPORTED) is the endpoint's fault, so the whole read fails over. The topic's own
  list refused, or a stale basis anywhere, is the page's own status.
- **The cursor** holds the list set and, per list, the continuation its oldest undecided call started from. On
  resume a list re-reads that call and leaves out rows at or above `shownTo`, which were decided already. That costs
  at most one repeated call per list per page, and no buffered rows ride in the cursor.

### 5.4 Children, word pages and counts

- **Children of a topic,** in three tiers:
  1. those a Lens author listed with a number ≥ 0, ranked by that number;
  2. then places a Lens author has filed something under, by Lens count;
  3. then the rest by global count.
  - Each row carries what places it in its tier: the Lens author's number, the Lens count, the global count, and how
    many distinct authors tagged it.
  - **Junk rule (an SDK default, so clients agree):** a child with no statement from the Lens needs tags from at least
    2 different authors to be listed. `showAll` turns the rule off. How many rows to show is each client's choice.
    - The chain keeps no per-child author count. "2 different authors" comes from the per-item "who said it" lists:
      the read samples a bounded number of a child's items. When it stops before it can decide, the child is reported
      as undecided and the listing is PARTIAL, never quietly dropped.
  - A big directory cannot be ranked in one read, so the read scans a bounded number of entries and reports PARTIAL,
    never a short list as COMPLETE.
  - **Hiding a child hides what is filed under it** (tag spec 3.6). If a Lens author marks `/cars/tesla` below 0 as
    a child of `/cars`, that reader's roll-up of `/cars` leaves out everything filed at or below `/cars/tesla`. The
    SDK applies this from each entry's path; the chain's reader does not.
- **Word pages** read the directory "topics that use a word".
  - A group is a place whose own word is the word. A place below another group is not a second group.
  - Group order: places the Lens has used first (by Lens count), then the rest by global count, largest first. Both
    counts are returned.
  - There is no separate per-word item list.
- **Counts** are one read each (contracts step 3c). A place's head gives two: filings, and distinct things ever filed
  there. A (place, thing) pair's head gives two: its authors, and how many of them currently say yes.
  - The place counts include things nobody says yes to any more, and removed and negative statements. So the
    distinct count is shown as "about N", never as the number of rows Everyone returns.
  - The SDK returns the count from the Lens beside the global one, because a global count alone can be inflated.

### 5.5 Names

- **A topic segment's display name:** a path-level label from the Lens, else the word-level label in the reader's
  language, else the word.
- **A file shown in a topic** (a tag has no name), in order:
  1. the name its tagger gave it in their own home or folders;
  2. the name its creator gave it;
  3. the first name from the Lens;
  4. else its media type and a short id.
  Files in a topic open by permanent link.

### 5.6 Homes

- Viewing a home uses `efs.lens.place({ reader, owner: address })`, then "public" once the all-authors lists exist.
- **Contract addresses.** A home's id is the padded address, but a contract's principal is not: it is the contract
  principal of the Realm (origin-qualified). `place` inserts the principal that the address actually publishes as,
  and both when an address could act as either. A Safe's home is in the design and in the tests.
- Every row says whose entry it is when it isn't the home owner's, because a reader's own `pet.jpg` at someone else's
  address would otherwise look like the owner's.
- **A home used as an inbox.** A public row doesn't say who made the filing that put it at the top, so who left a
  thing in someone's home comes from the first page of `byName` at that position: one author per row, with each
  author's first statement there.

### 5.7 Positions under a Lens (`positionsAt`)

```ts
positionsAt(efs, { purpose, subject }, { lens?, policy?, rows?, entries?, cursor? }) // a page of positions
```

- **Purpose-generic.** Every author keeps a list of the positions they ever stated at a (purpose, subject), and
  `LensReader.list` walks those lists in Lens order. Any purpose word works, one this SDK knows or not; the folder
  marks build on it.
- **The Lens rule** is the chain's: a position shows once, under the author who decides it. `policy: "mask"` (the
  default) lets the first author with a yes or a "not this" decide, so an earlier author's "not this" hides it;
  `"silence"` lets only a yes decide. Each row names its author, their Lens index and number, the target and its
  kind, the binding's revision and the admission of its latest statement.
- **Order:** the Lens's first author's list, then the next author's, each oldest first (by first statement).
- **The page laws** are the topic readers' (5.2): rows wanted and entries to read, whichever comes first; a short or
  empty page with `finished: false` means "read on with `next`"; only the chain's end finishes a listing.
  - The end is counted, not taken on the reply's word: the lists' total length is the same on every call and page of
    one listing, the entries read since the start travel in the cursor, and the listing ends exactly when they reach
    that total. (The chain steps past every list it has read to the end, so a scan that read the last entry ends.)
  - Coverage: COMPLETE only on the page that ends a listing, when the index vouches for every Lens author's list. A
    listing read in one call keeps the chain's own word (`completeFromOrigin`, the same coverage read by the chain
    in the same call; no second read, so no second answer can overrule it). A listing that ended over several calls
    or pages asks the index, at its last page's block, for each author's list coverage (one `coverage` read per
    author, batched, on that page only) and takes the chain's per-list rule: COMPLETE from admission 1 through the
    high water. That is honest because the lists did not change since the listing started (the chain refuses a
    continuation past any list's mark, and the total refuses a changed length): lists complete now and unchanged
    since the start were complete then. A coverage reply the list reads at the same block contradict (UNKNOWN, or no
    state) is the endpoint's fault. Otherwise PARTIAL, saying why: `MORE_PAGES`, `RESUMED` (ended over more than one
    call, and the index can't vouch) or `INDEX_PARTIAL` (one call read it all, the chain said the index can't vouch).
    A listing read on one page from its start that ended empty, and is not COMPLETE, is UNKNOWN, never "nothing
    here".
  - No cross-check of the total against the store's list heads (`scopeHead`): the same endpoint answers both, so a
    consistent liar passes either way; it would buy nothing.
  - `counts.skipped` says how many entries read gave no row: positions an earlier author decides or hides, or where
    the author's own statement is not a yes ("not this", or released).
- **The cursor** is plain data, bound to the chain id, deployment, (purpose, subject), Lens and policy (one ledger
  address serves every chain under CREATE3, so the chain id is part of it; the folder, removed, topic, merged and
  lookup cursors are bound to the chain id too). It carries the chain's own cursor, which the chain binds to the
  listing's origin, and the entries read and the lists' total. An author's list that changed after the origin (or a
  total that is not the lists') makes the next page UNKNOWN `BASIS_STALE` (after-replan): read again from the start. A
  cursor from another listing, or one that was edited where the SDK can check it (the scope, the Lens, the query, its
  encoding, a count read that does not fit the resume point or the rows selected), is MISUSE before any request.
- **Every reply is checked before it is used:** the scan's bounds and end, the cursor it hands back (this query,
  this Lens, the origin's basis, a resume point the scan could have reached), the coverage claims, one basis across
  a page's calls, and each row (its position its own, at most once, a yes decided by the Lens author it names, in
  Lens order, a known target, admitted no later than the origin). A reply that breaks one is the endpoint's fault:
  the read fails over, and with no endpoint left it is UNKNOWN.
- **What one endpoint's word still decides.** A reply consistent with itself and with the chain's law can still
  leave out a statement the chain holds: count its entry as skipped, or give a shorter total on a listing's first
  call. COMPLETE rests on one endpoint's word, as every single-endpoint read does. Each page checks that no position
  is listed twice on it; a caller joining pages must treat a position repeated on a later page as the endpoint's
  fault.
- **Calls stay under the call cap:** each entry reads every Lens author's head, so the per-call budget falls with
  the Lens size (limits register). A refused call is asked again with half the budget.

### 5.8 Sub-folders under a Lens (`subFolders`)

```ts
subFolders(efs, parent, { lens?, groups?, rows?, counts?, me?, cursor?, fold? }) // a page of a place's sub-folders
```

Folder marks (contracts `docs/design/folder-marks.md`, vectors `test/vectors/folder-marks.json`, vendored at
contracts cb35766): a sub-folder shows in its parent when a Lens author marks it there, a statement of its own purpose
`SUBFOLDER = keccak256(SUBFOLDER_WORD)`. The word is the working one (`efs/purpose/subfolder/1`) and is reopened: it is
named in one place, `SUBFOLDER_WORD`, and nothing else is derived from its spelling. Subject: the parent place. Role
and target: the child place. Number: bit 0 (`PINNED_BIT`) says made on purpose; clear, added by the walk on save;
other bits are reserved, and a reader shows any yes.

- **The parent** is the root (`{ kind: "root" }` or no words), a place by its words, or `{ kind: "topic", id }`. The
  root is `ROOT_PLACE = keccak256("efs/place/root/1")`, a constant on every chain, never registered: the parent of
  every top-level place (a one-word path, whose id is its word's page). A home has no sub-folders (MISUSE).
- **One reader, one paging law, a `group` per row.** Part 1, `marked`: the positions the Lens decides yes, read with
  `positionsAt` (policy "mask": an earlier author's "not this" hides). Part 2, below a place only: the place's
  registered children the Lens does not show, `hidden` (an earlier Lens author says "not this", named with their
  index and number) or `unmarked`. The children are read by id, never folded, so a caller's `fold` (which applies to
  the parent's words only) never drops one.
- **What can't be listed is never missed.** The root has no list of its children (every word ever used is a page), so
  part 2 is not read there. Every PRESENT page carries `notListed` (null when every group asked for is listed, else
  `{ groups, why: "NO_CHILD_LIST_AT_ROOT" }`), and a request at the root for no group it can list is the page state
  `NOT_LISTED`, answered without a read.
- **One snapshot, checked.** Part 2 classifies each child with `LensReader.resolveManyAt` *as of part 1's origin*
  (the `origin` positionsAt returns). The cursor carries an order-free tally of the children part 1 showed (a count
  and the sum of their hashes mod 2^256); part 2 tallies the children it finds marked yes for the child itself, and on
  its last page the two must be equal, else the listing is UNKNOWN (`NOT_YET_DECIDABLE`, after-replan: read it again
  from the start). So no child is lost between the parts or told twice, whatever one endpoint says. (On this release
  the mark's target is the child record itself, so the chain refuses a mark before its child's record:
  `E_TARGET_MISSING`. Only an endpoint can make the parts disagree.)
- **The child check, by id** (nothing on the current release judges a mark). A marked row is a sub-folder only when
  its target is a record and is its role, and the role is the parent's child: at the root a word page (the role is
  the word's page id), below a path record whose id, recomputed from (this parent, its page's word), is the role.
  Each record is read with its Type and body, and its id recomputed from them: a body that does not hash to its id,
  or a header that says a body is longer than it is, is the endpoint's fault, never "not a child". So is a marked
  record, or a path record's word page, that reads as absent: a yes naming a record is admitted only while it exists
  (E_TARGET_MISSING), a path record only with its page, and records are permanent. This matters most where no part 2
  follows (only "marked" asked, and always at the root). A record longer than 255 bytes is no word page or path
  record, so not a child: proving its length would read the whole body, and a lying endpoint gains nothing it can't
  get by leaving a row out. A row that is not a child is skipped without an error and counted in
  `skipped.notAChild`.
- **Counts** (`counts`, default true; marked rows): the deciding author's own live entries in the child, read in the
  row's batch: named entries, tags and sub-folder marks (`TopicLookupReader.entryCount`, `live`). A count that is not
  PRESENT and COMPLETE, or a deployment with no topic lookup reader, gives `inside: null` and `empty: null`: unknown,
  which a caller treats as "has data", never as empty. A tag counts (`TAGS_ARE_DATA_INSIDE`, PM ruling 2026-12-10,
  reversible by James; the one switch the walk and the cascade read). Cost: three counts a row, and two record reads
  (header and body) a level, one level at the root and two below.
- **The reader's own mark** (`me`, an address): every row returned, in every group, carries `mine`, the reader's
  raw head at (parent, SUBFOLDER, child), read with `LedgerViews.headsAt` at the page's block, never through a Lens
  (folder-marks.md §7.1): `none`, `pinned` or `walk` (a yes for the child, bit 0 set or clear), `notThis`,
  `released`, `other` (a yes whose target is not the child: no sub-folder mark) or `unknown` (a head state this SDK
  does not know: offer nothing), with its number (as rows give it) and revision. So a client offers Pin, Unpin, Hide
  and Show again beside what the Lens decides; the planners read the head again before they write. One head for the
  one principal, its state agreeing with its revision and with the reply's status, else the endpoint's fault. One
  more read a row. A hidden row's `author` and `lensIndex` say who hid it.
- **Coverage** is part 1's (positionsAt's) on every page: PARTIAL MORE_PAGES until part 1 ends, then its final
  coverage on the page that ends it and on every part-2 page. **The cursor** is bound to the chain id, deployment,
  parent, Lens and groups, and carries part 1's cursor and tally, or part 2's origin, coverage, both tallies and the
  children cursor; each inner cursor is checked by its own reader, and an origin above 2^64 − 1 or a malformed tally
  or coverage is MISUSE.
- **Faults in part 2.** An endpoint behind part 1's origin answers BASIS_STALE: the read fails over to another
  endpoint. A place that answers "no such place" on a continuation page, or after part 1 showed children of it,
  contradicts what was read and is the endpoint's fault, never the end.

### 5.9 Folder-mark writers (`planNewFolder`, `planFolderMark`)

```ts
planNewFolder(efs, writer, { path }, opts)                                  // New folder, or "show this folder here"
planFolderMark(efs, writer, { path, act: "unmark" | "notThis" | "unhide" }, opts)
```

The rules are contracts `docs/design/folder-marks.md` §7 (cb35766); the statements and pricing rows are checked
against `test/vectors/folder-marks.json` (`statements`, `pricing`) with the builders `markAction`, `notThisAction`,
`unmarkAction` and `markRow`.

- **The result's kind** is `"efs.folderMarkPlan"` in every status (PLANNED, REFUSED, TOO_LARGE, UNKNOWN): the files
  folder plans keep `"efs.folderPlan"`, so the two are told apart by kind (renamed 2026-12-10, before the client
  consumed it).
- **The save's effect** (SequenceEffect, what a client's save hold keys on) is `{ kind: "folders.mark", marks }`: each
  mark the save writes as (place, child), the walk's levels, the folder's own and the cascade's releases, once each;
  a registration-only save folds into `tags.register`. A cascade riding another save adds `marks` to that save's own
  effect; planRemoveMine's is `folders.removeMine` (§5.11).

- **Raw heads only.** Every head a writer writes is the author's own, read with `LedgerViews.headsAt` at the latest
  block, with its revision. A Lens reader gives no revision for a released head, and a BIND written from it fails the
  whole publication (E_CAS); re-marking a released level is tested. A head state above 3 stops the plan (UNKNOWN).
- **A yes is a mark only when it points at the child.** The reader (§5.8) shows a mark only when its target is a
  record equal to its role; a yes of the author's that points elsewhere (history from before the places release's
  laws) is not a mark, so the writers treat it as not marked and bind it again at the head's own revision: 0 in the
  walk, the pin with its other bits at the folder (PM ruling, 2026-12-10). Unpin of such a head is `NOT_STATED`.
- **Every head the plan decides on is guarded, written or not.** A level above read as already marked, a level the
  author hides, and the folder read as already pinned are relied on without a statement; each rides the read-set
  guard of the plan's last statement (a read term), so a change there between the read and the send (an endpoint
  that lied in both `headsAt` and `headSnapshots`, or the author's other client releasing a level) refuses that
  publication instead of pinning a folder whose parent does not show. Both cases are tested. With the guard off
  (`guard: "never"`, or a Realm without it) the review lists those levels in `unguarded`; guarded, it is empty.
- **planNewFolder** registers the path's missing word pages and path records first, then walks the levels above
  the folder top down (never set or released: a mark of number 0; a yes: nothing; the author's own "not this":
  nothing, listed in `review.hiddenAbove`), then marks the folder itself with bit 0 set, carrying a yes's other bits
  over (2 becomes 3). REFUSED `UNCHANGED` when there is nothing to write; it still carries `hiddenAbove`, so the
  caller can say why a folder that is already pinned does not show (§7.2 rule 4). The walk above the folder is the
  shared helper of §5.10, over the heads this planner reads at its block (with `walk: false`, none: the review says
  `walk: "OFF"`).
- **unmark** (Unpin, §7.4): s = the strength with bit 0 cleared. With data inside (the author's live named entries,
  tags and marks in the folder; a count that is not PRESENT and COMPLETE is unknown and read as data) or s ≠ 0, a
  change of number to s; else a RELEASE, and the cascade from the parent in the same publication (§5.11): the review's
  `cascade`. REFUSED `NOT_STATED` without a yes of yours, `UNCHANGED` when s is already the number and not 0, and
  `HAS_DATA` (with `place`) when it is 0 and you have data inside: the mark of 0 is all that shows your data there,
  and it can't go while the data is there (the contracts' folder library refuses a release of a folder's own mark with data there,
  E_FOLDERS_HAS_DATA, counting the publication's own actions). Hide is the way to stop showing a full folder. No SDK
  plan releases a folder's own mark with data at it: Unpin keeps a mark of 0 instead, remove-mine keeps a child's
  mark while anything of yours is inside it (`INSIDE_KEPT`, `PLAN_AGAIN`), and the cascade and the repair release
  only where data(X) = 0 counting the publication's own actions.
- **notThis** (Hide, §7.6): UNBIND strength 0 (number −1), registering the path if needed; it may be said of a folder
  never marked. **unhide**: a RELEASE of your own "not this" (REFUSED `NOT_STATED` without one).
- **Pricing**, from the head written (§8): a first statement of either sign `bindPropertyFresh` (first); a change of
  number `bindPropertyRebind` (over-prices by about 43k); "not this" on a later head `unbindProperty`; a release
  `releaseProperty`; a yes on a released or hidden head `restoreProperty`, or `bindPropertyAfterNo` when the author
  never said yes there. eth_estimateGas decides before each send.
- **The review** lists every mark statement in publication order with its number before and after and whether it
  is a first statement, the topics registered (public and permanent, owned by nobody), the levels hidden above, and
  the planned gas per part. Two typed outcomes say what the save does in the author's own view:
  - New folder, `outcome`: `NEW_FOLDER` (this save registers its path), `PINNED` (registered, not marked by the
    author), `WALK_MARK_PINNED` (a walk mark gains bit 0), `SHOWN_AGAIN` (the author's own "not this" becomes a
    pin) or `ALREADY_PINNED` (only the walk above writes);
  - Unpin, `unpin` with `dataInside`: `KEPT_DATA_INSIDE`, `KEPT_DATA_UNKNOWN` (a count could not be read, so data),
    `KEPT_OTHER_BITS` (it stays shown) or `RELEASED` (it stops showing unless another Lens author marks it).
  Parts carry `folders.register` and `folders.mark` effects; their journal kinds come with the effects slice.
- **A refused save.** The kernel refuses a yes whose child place has no record yet (`E_TARGET_MISSING`, with the
  action's `leaf` and the missing `target`), before any validator, today and after the places release's laws. The
  planners order registrations before marks, so this means a registration part did not land or the parts were
  reordered; `folderRefusal(x)` names it from a send result or a Reason (`{ code: "CHILD_NOT_REGISTERED", child,
  leaf }`, else null). A first "not this" has no target, so its "registered before" refusal is the places release's
  law 18, mapped when that is vendored.
- **Words** are checked as every tag planner checks them, before any read: `foldWord`, `checkWord` and
  `checkStableWord` are pure and synchronous for a dialog's as-you-type line, and the planner throws MISUSE with the
  same `{ index, code, rule }`. A word the chain admits but that is not stable until the fold is ruled
  (`checkStableWord`) is MISUSE `{ index, code: "UNSTABLE", rule: "unstable-until-ruled", check }`. A missing input
  is MISUSE too, never a TypeError.
- **On chain or TypeScript only.** Registration: a contract can do it (`EfsTopics.registerPath`, `registerChild`, same
  vectors). Marks: the raw statements through `EfsNative` today; `EfsTopics.mark`, `denyMark` and `releaseMark` come
  with the places release. The walk rule, Unpin's data rule and the reader's child check are TypeScript only today;
  their Solidity twins are asked of the contracts dev (a New folder that walks, a sub-folders read that filters).
  The outcomes, `unpin`, `mine`, the tally and `folderRefusal` are presentation.

### 5.10 The walk on save (`tags/walk.ts`, in every planner that places data)

```ts
planCreateFile(efs, writer, input, { walk?: boolean })   // and planCreateFolder, planMoveEntries (destinations),
planTag(efs, writer, input, { walk?: boolean })          // planRestoreEntries, planLinkEntries, planNewFolder (above it)
```

The rules are contracts `docs/design/folder-marks.md` §7.1, §7.2 and §7.7 (cb35766). When a save puts the author's
data at a shared path P, every level of P's chain must show for the author by their own folder mark: the levels
(parent(P), P), (parent(parent(P)), parent(P)) and so on, and last (`ROOT_PLACE`, the top-level place), which no
record leads to and the walk adds itself. The planners the client already calls carry the walk in the same save, so
a client never composes it:

- **Which saves walk.** A named entry at a shared path (`{ kind: "path", words }`): `planCreateFile` (and so
  `planReadme`), `planCreateFolder`, `planLinkEntries`, `planRestoreEntries` (data in its place again), the
  destinations of `planMoveEntries`, and the test tools `planOtherEntry` and `planFolderEntry`. A tag: `planTag` at a
  topic. **A tag counts as data inside** until James rules (`TAGS_ARE_DATA_INSIDE`, folder-marks.md §9): a tag at
  `/cats/` makes `/cats/` show for its author. Not walked: a folder or a home parent (they have no marks), a home tag,
  `planDeny` and every hide ("not this" is not data, §7.1), and the removals (`planRemoveEntries`, `planUntag`, the
  source of a move: the cascade's, folder-marks.md §7.5). `planEditFile`, `planAdoptRevision` and `planAddLocation`
  write a file's HEAD or a record, never an entry at a path, so they do not walk.
- **The reads.** The author's own heads at every level, the root's included, read raw at the plan's block with
  `LedgerViews.heads(ledger, keys)` and `key = Keys.binding(author, position)`, in calls of at most the deployment's
  `limits.maxReadIds` keys (read from the document, never assumed). Never through a Lens reader: it gives no revision
  for a released head. A head state above 3 stops the plan (`UNKNOWN`, `NOT_YET_DECIDABLE`), writing nothing.
  `planNewFolder` walks the heads it already reads for every level of the folder's chain (one `headsAt` batch at its
  block, with their snapshots), through the same pure step (`planWalk`). The walk is read before any refusal, so a
  REFUSED file, folder or tag save that walks still carries `hiddenAbove` (absent when the save does not walk; a pure
  input MISUSE is thrown before any read and carries none).
- **Each level.** Never set or released: a folder mark of number 0 (BIND, strength 0) expecting the head's revision.
  A yes for the child (target kind record, target the child): nothing, whatever its number. A yes for anything else
  is no folder mark of the child: re-bound with 0 at its own revision. That test is one rule for every folder-mark
  writer, the walk and the cascade (`isMarkOf`, `src/tags/markOf.ts`). The author's own "not this": nothing, listed in
  `review.hiddenAbove` (only the person may unhide). The walk never stops at the first level already shown.
- **Guards.** A guarded plan guards each head it writes (written term) and each level it relied on without writing
  (a yes, a "not this") as a decision head (read term), so the data lands only while those levels still show it.
  Where they ride:
  - A folder save (file, folder, move, link, restore): on each part that places data, on that part's first entry
    bind, the levels above that part's own entries. A later part of a multi-part move is guarded as the first is; a
    part its new guard no longer fits is cut again at planning, each piece with its own.
  - A tag: on its first statement only. A tag planned in several parts, and any part the save cuts again at send time
    (sequence `resplit`), keeps them on the piece with that statement; later pieces carry none and rely on the earlier
    piece having landed (the levels were shown when it did).
  - `planNewFolder`: with its own relied-on heads, on its last statement.
  - **Never a refusal for depth.** One publication's read set holds at most the deployment's `maxReadSetPositions`
    (and `maxReadCount` for one principal; 128 in the vendored release). A carrier takes as many decision heads as fit
    beside the heads its publication already guards, the levels nearest the data first; the rest are listed in
    `review.unguarded`, as an unguarded plan lists all of them. A save 130 levels deep plans and lands, with its top
    few levels unguarded.
- **Order (§7.7, §7.2 steps 5 and 6).** The path's registration first, then the folder marks top level down, then the
  data, in one publication when it fits one. When it does not, the walk goes first in parts of its own (the
  registration moves with it) and the data last, so a save that stops halfway leaves shown folders with nothing in
  them yet, never data in a folder that does not show. Parts carry `folders.mark` effects (parent, child, kind, stage
  `folders`) for every position the walk writes, and `folders.register` for a walk part that carries only the
  registration.
- **Labels.** `partStage(part)` (`@efs/sdk/actions`) reads a part's effects: `folders` (the walk's own parts, or a
  folder-mark write), `register`, `content` or `finish` (the part that places the data). Every folder and tag review
  carries `stages`, one per part, so a progress line says "showing the folders" before "saving the file". The label
  rides in the effects, so a part resumed from the journal or cut again at send time keeps it.
- **The review** (`WalkReview`, in each review above): `walk` is `WALKED` (it ran; `marks` may be empty when every
  level shows), `OFF` (the caller passed `walk: false`) or `NONE` (nothing at a shared path); `marks` lists each
  folder mark in publication order (`{ parent, child, before, after, first }`, the shape of §5.9); `hiddenAbove`;
  `unguarded`. Pricing is §5.9's (`markRow`): a first folder mark `bindPropertyFresh` (first), a re-mark of a
  released level `restoreProperty` (or `bindPropertyAfterNo` where the author only ever said "not this" and then
  released it), a re-bind of a yes of another target `bindPropertyRebind`.
- **The opt-out.** `walk: false` in the plan options (`FolderPlanOpts`, `TagPlanOpts`): no level is read or marked,
  for a caller that must not walk (a bulk seeder that marks its folders itself). The review says `walk: "OFF"`. No
  such switch existed before.
- **The helper**, for the repair (§7.2 "the walk also repairs") and any later planner: `walkLevels` (every level of each
  path's chain, each once, top level down), `readWalk` (the raw heads and, guarded, their checked snapshots),
  `planWalk` (pure, from the author, the levels, the heads and the snapshots: the folder marks as priced, guarded actions, their review
  rows, `hiddenAbove`, the decision heads, the unguarded levels), `walkAt` (both), `carryDecisions` and
  `splitWalkFirst`. Internal to the SDK (`src/tags/walk.ts`), not an entry-point export.
- **On chain or TypeScript.** The walk is TypeScript only: nothing on chain judges a folder mark or requires one
  (folder-marks.md §5), so a contract that places data at a path writes no folder marks today. Its on-chain twin would
  be a library that, given (author, path ids), reads the same heads with `LedgerViews.heads` and returns the same
  BINDs; the rule that decides meaning here is "a tag is data inside", one switch, with James.

### 5.11 The cascade, remove-mine and the repair's read

```ts
cascadeSteps(levels, { starts, delta?, stated? }, tagsAreData?, maxReleases?) // the pure step, for tests and twins
publicationDelta(actions, yesBefore) / statedMarks(actions)            // what a publication's own actions count
planRemoveMine(efs, writer, { path }, opts)                            // "Remove what is mine in it" (§7.6)
folderChain(efs, path, { me })                                         // the repair's read (§7.2)
planRepair(efs, writer, { path, after? }, opts)                         // the repair's write: one step, either direction
```

The rules are contracts `docs/design/folder-marks.md` §7.4 to §7.7 (cb35766).

**The invariant** (PM 2026-12-10), tested by name in `test/integration/cascade.test.ts`: *between any two sends of
any plan, no entry sits in a folder that does not show because of that plan.* Two rules keep it:

1. A mark is written no later than the first entry that needs it: the walk's marks go first (§7.7, `splitWalkFirst`),
   in the same part as that entry or an earlier one.
2. A release is planned only from a read that saw what it releases empty, counting only removals in its own
   publication: it rides in the group of the removal that empties the folder, in a plan of one publication sent from
   that read; never as a stored action in a later part. What one publication has no room for is not stored: the
   review says the cascade `continues`, and `planRepair` plans the next step from a fresh read once this one lands.
   The same holds for remove-mine's marks inside X: a child's mark goes only in the publication that removes
   everything of the author's inside that child, else it waits (`PLAN_AGAIN`).

   **The split-save window, closed by the sequence** (PM 2026-12-10; review of 3f17ecd). Rule 1 lets a save's walk
   take parts of its own before the data's part (§7.2 step 6), and a New folder's marks may take several parts too
   (registration, then the marks top down, the folder's own last). A later part relies on marks it does not write,
   and a mark written by an earlier part has no snapshot at plan time (its admission is known only once it lands), so
   no planner can name it in a guard. A repair (or any cascade) by the same author from another device, between the
   parts, sees empty walk-marked folders and releases them. So at each part's send (and on resume, and before a funds
   resend) the sequence reads, at the latest block, the folder marks its committed earlier parts wrote on the chain
   above a place the part writes at: its entries' folders, its tags' topics, its own marks' parents
   (`actions/prior.ts`). The climb goes by the save's paths (the walk's levels, carried on the save's first part as
   `SequencePart.levels`), so it passes a level that stood before the save to the marks earlier parts wrote above it
   (re-review of 29f5ed5, item C; tested). Every part after one that wrote marks is read, a part of marks alone too (the New folder's
   last part); a part that relies on none makes no extra request; otherwise one request, in `limits.maxReadIds`
   chunks. A mark that no longer shows its folder (not BOUND, or naming another child) refuses the part unsent:
   reason `PRIOR_PART_MOVED`, retry `after-replan`, with `prior` naming the part, the earlier part, the mark (`parent`
   shows `child`) and the head found; the save stops `PARTIAL` there (earlier parts stay saved) and is planned again,
   which walks again. A change of number or revision that still shows it (a pin from another device) is not a move.

   Otherwise the deepest mark EACH earlier part wrote on each chain joins the part's read-set guard with the snapshot
   just read (computed from the head read, never a copied hash; recorded per attempt as `SequencePart.priorGuard`, so
   a funds resend signs the same guard), and the kernel refuses a move between that read and admission
   (`E_READSET_STALE`: a node that lies the head is unmoved is refused the same way; tested). One head per earlier
   part that marked on a chain, never one per level (tested at 101 levels); where a level that stood before the save
   splits an earlier part's marks (a gap), `guarded` keeps the deepest on each side: more heads, safe, and they cost
   room. Why each part's: a tidy-up releases a folder's mark
   only where the author has no data, and a mark below counts as data at the level above (the cascade, Unpin,
   remove-mine and the repair alike; the contracts' folder library refuses it, `E_FOLDERS_HAS_DATA`), so it releases
   bottom-up from the deepest mark it saw. A repair planned after part k landed saw part k's deepest as the bottom of
   what it releases, so whatever it releases moves that head first, even when its count is stale because part k+1
   then landed below it. A guard on the last part's deepest alone misses that (tested: a release planned between two
   walk parts and landed after the second). The STATED stop and a pin above only release less. The kernel guard
   covers tidy-ups; the read covers every move up to the send, including an explicit Unpin or Hide of a middle level
   from another device, which only the read sees. In an atomic batch, only marks of parts committed before the request
   count: a part in the same request lands with it or not at all.

   Room and cost. In the read set the part's own writes come first, then the earlier parts' marks (they cover every
   level the save marked), then the part's decision heads (levels that stood before the save; those nearest the data
   kept). What is left out is fixed before anything is read (`priorRoom`).

   One rule for every head a part relies on and does not write: it is guarded, or read at the send with the part
   refused unsent if it moved. Heads left out of the guard, at the plan (the planner's `capDecisions` and the
   cascade's stops, when the chain's read set has no room: `PlannedAction.reads`, kept on the part as
   `SequencePart.reads`, in `partsHash`, on every piece of a re-split) or at the send (`priorRoom`'s dropped heads),
   ride on the plan as `Plan.reads`, each with the snapshot it was planned on. `sendPlan` (and `sendPlansAsBatch`,
   for every plan of the request, which is then not made: tested) reads them at the latest block before the estimate,
   whether or not the part relies on earlier marks: one that changed refuses the send unsent (`STALE` with `moved`,
   retry `after-replan`, the positions in the reasons and on the sequence's `Reason.moved`; a read that fails or
   answers short sends nothing, `NOT_SENT`, the wallet never asked; tested: a plan-time drop on a 135-level chain
   moved before a one-part save, before the same plan sent alone, and between the parts of a split save; the tag
   planner's drops on a 135-level topic; a cascade stop with no room beside a deep destination's levels; a two-path
   part whose pre-existing chain is pinned from another device between parts). A one-part save is a plan like any
   other: `writer.planActions` plus `send`, or a one-part `runSequence`, reads the same `Plan.reads` at its send. A
   plan's reads are outside its id: when an attempt is already recorded for the id, the send reads the stored plan's
   reads as well as the given one's (tested: the same plan handed in without them). A funds resend signs the stored
   plan, so it is refused `RECORD_DAMAGED`, nothing sent, unless that plan's reads still hold every head the part
   left out (its planner's reads, and its own heads at the positions its attempt dropped, each with the same
   snapshot; tested with them stripped); it then reads exactly them against their planned snapshots, whatever the
   resuming writer's guard or document (tested with the guard off and with room for every head), and refuses unsent
   (`STALE`, `moved`) when a head its stored guard holds, an earlier part's mark or its own, is no longer the head
   named there (a pin since: the kernel would refuse it after the send), whether or not the part relies on earlier
   marks (tested both ways). The window between the read and admission stays open for these heads, which is why they
   are named: a planner's drops on the review's `unguarded`, an attempt's in `UNGUARDED_HEADS`. The planners price
   stand-in heads for the marks earlier parts will write (`reservePriorHeads`, over the whole save, also after a
   planner prices its parts again: each split part's `gas` and `total`, so the review's per-part gas and fees and
   `packBatches` include them; the send prices what it adds against them, execution terms for `gas`, the whole gas's
   for `total`, both from `(model.total ?? model)`). A part cut again for the cap is priced bare: the heads its send
   added come out of the chain's estimate before the pieces share it, the stand-ins out of its figures, and each
   piece's own send adds what it adds. Whatever a part's guard does not carry, for room, for another principal's
   grid, or because a part of one unit is over the cap only with the added heads (then it is sent with the read as
   the only check there, never refused for good), is recorded on the part (`unguarded`, `guardDropped`) and told once
   the part is submitted (a send the wallet refuses announces nothing): the notice `UNGUARDED_HEADS` with `{ index,
   planId, positions }`, once per part and attempt. A writer whose guard is off on the chain is told once per save
   (`unguarded.off`, no positions): the earlier parts' marks are read before each send, and nothing is guarded. That
   read covers earlier parts' marks only: levels that stood before the save are then neither guarded nor read (its
   planner's own `Plan.reads` are still read).

   What the rule does not cover: a part cut again for the cap (a re-split) becomes pieces sent in order, each after
   the one before it committed. A later piece relies on the earlier pieces having landed: their marks then count as
   earlier parts' marks (read, and guarded at their deepest, as above), and each piece reads the whole part's reads;
   anything else an earlier piece wrote that a later one relies on is neither guarded nor read, and only the order of
   the sends stands for it.

   The contracts' design §7.5 offers the other closure: the data part states the marks again, expecting the revisions
   the earlier part left, so a release in between fails `E_CAS`. Both close the window. The SDK takes the guard: it
   writes nothing more (a re-statement is a write per level, and one per chain still writes), it works for marks the
   data part does not write, and a refusal is named before the wallet is asked rather than found as a revert.

- **The cascade** (§7.5) rides in the publication of every planner that makes one of the author's statements at a
  shared path stop standing: `planRemoveEntries` (a removal or a hide of your own entry), the source side of
  `planMoveEntries`, `planUntag` and `planDeny` over a yes (a tag is data inside: `TAGS_ARE_DATA_INSIDE`), and Unpin
  (`planFolderMark` "unmark" that releases, from the parent). Only at a shared path: a home or a created folder is
  no place in a chain of marks, so a removal or an untag there plans no cascade and no release (the contract's twin
  returns none; tested). From each such place X, up: stop at the root, or when
  the author has data at X counting this publication's own actions; release the author's mark (parent(X), X) when it is a yes of number
  exactly 0 whose target is X; stop at anything else (`PINNED`, `OTHER_NUMBER`, `HIDDEN`, `RELEASED`,
  `NEVER_MARKED`, `NOT_A_MARK` for a yes naming another target, `UNKNOWN_STATE`). A count that is not PRESENT and
  COMPLETE, or below what the plan itself removes, stops it (`COUNT_UNKNOWN`): never release on unknown.
- **The count** (the contracts' EfsFolders rule, one arithmetic for both twins; `publicationDelta`, the one helper
  every planner uses). data(X) = live(X) + delta(X) > 0. live(X) is the three `TopicLookupReader.entryCount(author,
  purpose, X, false).live` for named entries, tags and marks, each PRESENT and COMPLETE (else unknown: a stop).
  delta(X) runs over every action of the publication whose subject is X at one of those three purposes, in order: +1
  for a BIND where the author's head is not a yes before it, -1 for an UNBIND or RELEASE of a yes, 0 otherwise (a
  re-bind of a yes, a change of number). "Before it" is the chain's head as the planner read it, or what an earlier
  action of the same publication left there. The cascade's own releases count as they are added (releasing (X,
  child) is -1 at X). So whatever the publication adds is data: the entry a move binds at its destination, the
  walk's new marks above it, a tag. The only file moved from /a/b to /a/x: at /a, live 1, the release of (a, b) -1
  and the walk's new mark (a, x) +1: /a stays. A rename in place is -1 and +1 at the same folder. (This replaced the
  SDK's own `DATA_PLACED` stop, a special case of it; the stop is `DATA`.)
- **A mark the publication states** (the contracts' twin's stop, `statedMarks`): the cascade also stops at a level
  whose mark (CHILD_MARK, parent(X), X) the publication's own actions state (a BIND, UNBIND or RELEASE there): the
  head on the chain is not the one a release would meet (`STATED`). The SDK's planners do not produce this case today
  (a walk writes only levels that are not walk marks, and those already stop the cascade; no planner pins and
  cascades in one publication); `publicationOwn` passes it anyway, so the two twins decide the same.
- **Reads and order.** The counts and the raw heads are read on the plan's own endpoint at its basis, pinned at the
  latest block immediately before the plan is built. Several places are one tree, decided bottom-up, so a shared
  parent is decided once with every release below it counted. The releases (`releaseProperty`) follow the plan's last
  removal in one group, so they ride in that publication and a re-split never parts them. The group's room is
  measured with what it will really carry: the written heads' guards and the walk's decision heads on its entry
  bind are attached before the releases are fitted (the data's levels first; the cascade takes what is left).
- **Depth never refuses: steps from fresh reads** (PM 2026-12-10, re-plan ruling). A group never splits, and each
  release is one more bind, action and read-set position, so a deep enough path has more releases than one
  publication holds (64 binds, 64 actions). The deepest releases that fit the removal's group (its binds, actions,
  read set and gas, measured with the plan's own split options) ride in it; the rest are not planned. The review's
  `cascade.continues` names where the next step starts (the contracts' `next`: the first level reached past the
  bound, not examined; one per chain), and `cascade.remaining` says how much
  this read sees left: `releases` (exact) and `steps`, the publications that takes at this one's room (null when the
  plan carries no release). Each step is one more approval, so a client says so before the first. The client finishes
  it with `planRepair` at each `continues` path, passing the step before as `after`, each step one publication from
  its own fresh read, until nothing continues: data saved meanwhile stops it there (`DATA`), never hidden. A plan
  that needs more than one publication for its own work (a move whose walk takes parts of its own, many removals, a
  remove-mine with much inside) carries no release at all: every release `continues` (its review's cascade has
  `releases: []`), because a release in a later part would rely on a read taken before the earlier parts landed.
  The journal may keep the path of an unfinished cascade as a hint ("finish tidying"), never actions.
- **The guard.** Every released head carries its written guard. Every head the cascade stopped on carries a read
  guard on the group's last action: a pin added or changed between the plan and its publication refuses it. The
  counts are index reads, not heads: no guard covers them. These read guards join any the planner already carries
  (Unpin's own relied-on heads, §5.9), never replace them, and share the publication's read-set room with the heads
  the group writes, by the walk's rule (§5.10): never a refusal for depth; the deepest stops (nearest the data) are
  kept, and any that do not fit are named in `cascade.unguarded`. With the guard off, the review's `cascade.unguarded` lists
  the heads the cascade relied on; the folder review's own `unguarded` lists only the planner's, so no head is named
  twice. The cascade's `NOT_A_MARK` and the folder planners' "a yes is a mark only when it points at the child" are one
  rule, one internal helper.
- **The race** (§7.5). Another client of the same author saving into a folder between this plan's reads and its
  publication is not seen: the folder may stop showing for its author with data inside. With no stored release the
  window is one publication's, from its reads to its admission. Nothing on the chain can refuse it today, and the
  guard set cannot express a refusal: a guard names ledger heads only (principals × positions, each expected as
  keccak(state, revision, admission, target)). The other tab's save writes one head, at the position of a name this
  plan cannot know; the counts the cascade decides on are index reads (`TopicLookupReader.entryCount`), not
  positions; and the ledger has no per-author head that every save changes (no publication counter a guard could
  name). So no head the release could guard on changes when the same author saves into the folder, in one tab or
  two. A contract that builds and sends the cascade in one transaction (contracts `EfsFolders.cascade`, reading the
  counts at execution) has no window at all. `folderChain` finds the gap, and `planRepair` repairs it first (below).
- **The review**: `cascade` on `RemoveReview`, `MoveReview`, `TagReview` and the folder review: `releases` (deepest
  first, each `before: 0, after: null`: only those in the parts returned), `stops` (every level reached and not
  released, with why), `continues` and `remaining` (above), and `unguarded`.
- **planRemoveMine** (§7.6) finds the author's own yes entries, tags and marks inside X through their own lists (the
  author alone as the Lens: `positionsAt`, and `subFolders` for the marks, whose rows passed the child check), reads
  every head and count again at one basis, and releases deepest first: inside each place, every child's subtree and
  then its mark, then the place's entries and tags; X's own mark last whatever its number, then the cascade from
  parent(X) in the same group. A place keeps its mark when its counts are unknown, below what the plan releases there
  (a contradiction, as the cascade reads it), or above it (`kept`: `COUNT_UNKNOWN`, `NOT_ALL_FOUND`, `INSIDE_KEPT`), and so does every level up to X: the plan never leaves
  data inside a folder that no longer shows. Another author's statements are never touched, and the author's own "not
  this" statements inside are left (they are not data). Progress: post-order, so a run cut anywhere leaves every folder
  that holds data shown; planning again goes on from what is left. A child's mark inside X rides only in the
  publication that also removes everything of the author's inside that child (its whole subtree in one part):
  released in a later part, it would hide whatever the author saved into the child between the two (that save's walk
  sees the mark standing and writes none, so no guard notices). When the split puts them apart, the mark is left out,
  and so is every mark above it that relied on it, each `kept` `PLAN_AGAIN`. X's own mark and the cascade ride only
  when the whole plan is one publication (their room measured beside the removals inside): otherwise the inside goes
  and X's mark waits for the next plan, from a fresh read (`kept`: `PLAN_AGAIN`). More than `maxParts` publications: the
  first `maxParts` are planned, `more: true` (`TRUNCATED`). `ownMark` and `cascade` describe the parts returned: null
  when X's mark is not in them. REFUSED `NOT_STATED` with nothing of yours
  inside and no yes mark of X. Parts carry `folders.removeMine` effects.
- **folderChain** reads, raw at one basis, the author's mark at every level of a place's chain and their counts at the
  place: `levels` (each `mine` as `subFolders` names it), `unmarked` (never set, released, or a yes naming another
  target: the levels the walk marks, by the walk's own rule), `hidden`, `dataAt` (null when a count is unknown) and
  `repair` (data and an unmarked level).
- **planRepair** is the repair's write, one step at a time, either direction, from its own fresh read at one basis:
  every level's path record, the author's live data at the place (the three `entryCount` counts), and the author's
  mark and counts at every level of the chain (`readCascade`). In order:
  1. REFUSED `PATH_ABSENT` (with `absent`: a typo, or a path never registered; the walk registers none, and the
     kernel would refuse the mark `E_TARGET_MISSING`). UNKNOWN when a count it needs is not PRESENT and COMPLETE.
  2. `after` given (the previous step's review): when what it wrote is not on the chain at this read, REFUSED
     `PREVIOUS_NOT_ON_CHAIN` (`pending`: those levels): never the same step planned again.
  3. Data at the place: the walk (§5.10) for it, alone: it marks with 0 every level of the place's chain, the root's
     included, that is not a mark of its own place, top level down; a level the author hides is left; the levels it
     relies on ride as guarded heads on its last mark, within the read set's room. REFUSED `UNCHANGED` when every
     level already shows it (nothing to release either: every level above holds the place); with `after` (a step
     that continues a cascade, whose place is where data was saved meanwhile) REFUSED `NOTHING_TO_REPAIR` instead,
     `stops: [{ place, "DATA" }]`: the cascade it continues ends there, typed, and the client's loop stops.
  4. The dangerous direction first: data of the author's in a folder of the chain that does not show (a level at or
     above it not a mark of its own place, not one the author hides): the walk for the deepest such level
     (`review.place` is that level).
  5. Then the empty folders that still show: the cascade (§5.11) from the deepest level that is still a walk mark of
     0, never stepping past a head state this SDK does not know (UNKNOWN), one publication's worth deepest first
     (`cascade` in the review, `walk: "NONE"`, no `marks`; `continues` and `remaining` when more is left). A
     `COUNT_UNKNOWN` stop is UNKNOWN, never "nothing to repair". When it releases nothing, REFUSED
     `NOTHING_TO_REPAIR` with `stops` (why it stopped at once: `DATA`, a pin, a hide; empty when no level is a walk
     mark of the author's).

  The answers are a closed list: PLANNED (one direction, one step), REFUSED `PATH_ABSENT`, `PREVIOUS_NOT_ON_CHAIN`,
  `UNCHANGED`, `NOTHING_TO_REPAIR`, TOO_LARGE (not one release fits a publication: never for depth), UNKNOWN. Kind
  `"efs.folderRepairPlan"`, review `"efs.folderRepairReview"`; effects `folders.mark`. **The loop ends.** With no
  other writer, each PLANNED release step releases at least one of the author's walk marks on the chain and never
  writes one, and a mark step marks only levels above data, which the cascade never releases while the data stays
  (it stops at data); so a chain of n levels takes at most n release steps after at most one mark step. A step that
  never lands is refused (`PREVIOUS_NOT_ON_CHAIN`) when the client passes `after`, not planned again; the client stops
  there. Another writer's saves can only add stops (data), never a release.

### 5.12 Properties (`planProperty`, `propertyOf`, `propertiesAt`)

```ts
planProperty(efs, w, { subject, key, value } | { subject, key, remove: true }, opts) // set or take back one key
propertyOf(efs, subject, key, { lens?, fold? })                                      // one key, under a Lens
propertiesAt(efs, subject, { lens?, keys?, langs?, rows?, entries?, cursor? })        // a page of a subject's keys
propertyAuthors(efs, subject, key)                                                   // every author: UNSUPPORTED
type PropertySubject = readonly string[] | { kind: "home"; address } | TagTarget;     // any node
type PropertyValue = { kind: "text"; text } | TagTarget;                             // a value to state
```

James, 2026-12-10: properties are core in v2, guaranteed on-chain data a contract can rely on, and a node's display
name is a property. A property is one author's PROPERTY statement (subject, propertyKey(key)) → a value, one value
per author per key (EfsTopics.property). The chain does not judge it: any subject, any value that exists, or an
address. A label is the property `label:<lang>` to a text/1 record; a setting is a property at a place.

- **Layer.** Graph (`@efs/sdk/tags`): a property is a statement about a node, as tags, "same as" and labels are. It
  applies to a file's subject as it does to a place, and nothing in it is a file-system rule (names, entries,
  versions). A file's own metadata (its name, size, sha256 and media type) belongs to the file record, never to a
  property.
- **Subjects.** A place by its words (registered in the same save, as a label's is), a topic by id, a home (an
  address, given as a home or as an address target), a file (its subject), a folder (its directory record) or a
  revision (its record). A write about a file, a record or a topic by id proves it exists in its own read, or is
  REFUSED `SUBJECT_ABSENT`, so a statement about nothing is never sent.
- **Values.** A short text (text/1 grammar: 1 to 255 bytes, no control, bidi or invisible character), published as a
  text/1 record in the same save when new; or any existing file, revision, folder or topic (REFUSED `TARGET_ABSENT`
  otherwise); or an address. A read gives `text` (a text/1 record of an admitted text), `record` (any other record,
  with its Type), `file` or `address`, decided by the head's target kind; a record is read back and checked against
  its id (Type and body), as a label's is.
- **The key: three lanes** (PM ruling 2026-12-10), each a distinct input and a distinct `ResolvedPropertyKey`
  (`keyform.ts`), and every planner and reader takes all three (`planProperty` set and remove, `propertyOf`,
  `propertiesAt`'s `keys`, `propertyAuthors`), so a binding written under any spelling can be read, released,
  replaced and checked:
  - *a named key* (a string): the authoring profile, `namedKeyForm`, then hashed. Split on ASCII `:` before any
    fold; an empty segment is refused; each segment is folded like a word (`foldWord`) and judged by the chain's word
    grammar (`checkWord`, so each segment is 1 to 255 bytes); a folded segment holding `:` is refused (a full-width
    colon must never become structure); the segments are joined by `:`. `Opening Hours` is `opening_hours`,
    `Shop:Opening Hours` is `shop:opening_hours`, `label:EN` is `label:en`. The canonical form is in the plan's
    review, shown before signing; other spellings are never probed. Until the pinned fold tables are vendored (the
    same switch as the word fold: `FOLD_RULE` becomes `efs/fold/1`), the named lane takes ASCII only, and any other
    byte is refused with a typed reason (`INTERNATIONAL_PROFILE_NOT_IN_RELEASE`: the international profile is not in
    this release; pass the exact bytes on purpose). Nothing in the profile asks the runtime's Unicode (no string
    normalization, no Unicode property escapes), and no free text is stored. Refusals (`NOT_A_STRING`,
    `EMPTY_SEGMENT`, `NOT_A_WORD` with the chain's code and the segment, `SEPARATOR_IN_SEGMENT`,
    `INTERNATIONAL_PROFILE_NOT_IN_RELEASE`) are MISUSE in the planners and readers.
  - *exact key bytes* (`{ bytes }`, a Uint8Array or hex): hashed exactly as given, no fold and no repair. `Hue` and
    `hue` are two keys here; binary and empty keys are keys.
  - *an exact role id* (`{ roleId }`, 32 bytes): the role as given, never hashed again.

  No limit on the number of segments or on exact key bytes. The settings keys `efs/view`, `efs/lenslist`,
  `efs/community` and `efs/osmaintainer` are kept byte for byte (not renamed) and reserved in every lane, recognised
  by their role id, never by spelling or prefix: the named lane takes those four spellings verbatim (a `/` is no
  word character), and `planProperty` refuses their roles in any lane (use `planSetting`, which hashes the exact
  bytes with `settingKeyId`). The label helper is `labelKey(lang)`: the property key of `label:` and the tag with
  ASCII A–Z lowercased (`labelLang`), EfsTopics.labelKey's twin, so `label:EN` reads `label:en`. `planProperty`
  refuses a named key starting `label:` (use `planLabel`, which checks the value is a text); the exact lanes may
  write a label's role on purpose, and a label reader judges the value, never the spelling. Vectors:
  `test/vectors/property-keys.json` (each named and exact case with its canonical bytes and the id
  `EfsTopics.propertyKey` gives them).
- **The planner** is the label planner's core (`planLabel` is a thin caller): your head read at one block with the
  records and the subject, the guard, typed outcomes PLANNED, REFUSED (`UNCHANGED`, `NOT_STATED`,
  `TARGET_ABSENT`, `SUBJECT_ABSENT`), TOO_LARGE and UNKNOWN, and each statement priced by its measured Property row
  (`bindPropertyFresh`, `bindPropertyRebind`, `bindPropertyAfterNo`, `restoreProperty`, `releaseProperty`). The
  review names the subject, the key and its id, the value and the word it states, and your
  statement before. Effect: `tags.property` (subject, key id, key text, remove, target).
- **The Lens law** is the chain's (LensReader's mask-beats-fall-through), for properties, labels and settings
  alike: the first Lens author who has spoken at (subject, key) decides, and a contract reading through
  LensReader.resolve gets the same winner. A yes is the value, whatever its kind (`propertyOf` returns it as read);
  a "no value here" (MASKED) is ABSENT_PROVEN with `blockedBy`; a release says nothing and the next author is asked.
- **Labels: no fall-through past the winner, within a language.** When the winning yes for a language is not a
  text/1 record (an address, a file, another record), that language has no usable label: no later author's label for
  the same language is shown in its place, which is what a contract resolving that key would see. It ends that
  language only: the next language in the reader's order is tried (the order is the reader's own preference), as
  after a MASKED "no label". Every unusable winner met is reported, in order, as `unusable: [{ lang, author, reason:
  "NOT_TEXT", value }]`, on PRESENT (the languages before the label's) as on ABSENT_PROVEN (every language). In
  `topicName` a segment reports the place's own unusable labels, then its word's, in `unusable`: a place's unusable
  label does not hide the word's label (a statement at another subject), and with neither the plain word is shown
  (`source: "none"`). One bad label never makes the read UNKNOWN: an address or a file is never asked for as a
  record. (Before properties such a label made every label read of that subject UNKNOWN; for a while it was skipped
  for the next author, which a contract cannot do; then it ended every language.)
  A headsAt reply whose own status or selected index is not what the law gives for its heads is UNKNOWN
  (`selectionAgrees`, as the tag and folder readers check), never a value or a proven absence.
- **Listing a subject's keys** (`propertiesAt`) is `positionsAt` over (PROPERTY, subject): each Lens author's own
  list of the positions they stated at that subject, which the index keeps for every purpose. Its page laws,
  cursor and coverage are `positionsAt`'s; each row is a key, its deciding author and the value read back at the
  page's block. The chain stores a role id, never the key's bytes, so a row names its key (`key`, the canonical name,
  and `keyBytes`) only when the caller's `keys` (a named key, or exact bytes: `keyBytes` alone), its `langs` (labels)
  or the settings keys give its role; any other row is an unknown key id (`keyId`, `unknown: true`), never dropped and
  never guessed: another writer's spelling, or a key the caller did not name.
- **Every author ("who else set this key")** is not on chain for PROPERTY. The index keeps a position's author list
  (`position-authors`, read by TopicLookupReader.byName and authorCount) for TAG and FOLDER only, a place's position
  list (`place`) likewise, so neither "everyone who set key K on S" nor "every key anyone set on S" can be read, and
  byName at a PROPERTY position answers a list it never kept (never read it as "no authors"). `propertyAuthors`
  answers UNSUPPORTED with no request. What the contracts would need: RealmIndex's `_authorsList` (and the
  first-statement lists) to keep `position-authors` and `place` for PROPERTY too, as a later-declared family in a new
  index generation (coverage from its declaration). The index does keep, for every purpose, the backlink list by
  (purpose, target): everyone whose property points at a given value. James's ruling of 2026-12-10 leaves an
  all-authors list for any purpose "a priced question"; v1's property read was per attester too.

What a contract can do (James's north star: vital things work on chain):

| Function | On chain | Where |
| --- | --- | --- |
| `planProperty` (and `planLabel`) | contract-capable: a contract writes `EfsTopics.property(subject, EfsTopics.propertyKey(key), value, expected)`, after `EfsTopics.label` or a text/1 PUBLISH for a text | contracts-v2 `test/integration/TopicTags.t.sol` `test_property_and_label_read_back` (a test contract writes both, any subject, a record and an address value) |
| `propertyOf` | contract-capable: `LensReader.resolve(principals, Coordinate(PROPERTY, subject, propertyKey(key)), expected)`, and `LensReader.resolveRecord` (a 255-byte cap) for a text | the same test reads all three back |
| `propertiesAt` | contract-capable: `LensReader.list(principals, PROPERTY, subject, cursor, budget, 1, expected)` (at most 256 entries a call), then one record read per value | `test/readers/LensList.t.sol` (list, any purpose); the SDK's `test/integration/properties.test.ts` calls it on chain |
| `propertyAuthors` | not possible on this release (no all-authors list for PROPERTY) | above |
| the named lane (`namedKeyForm`: the split, the word fold and grammar, the ASCII-only refusal) | TypeScript only: it decides which bytes a name means. A contract writer uses the canonical bytes (or the role id) the profile gives, as constants; the chain judges no key | `test/vectors/property-keys.json` |
| the exact-bytes lane | contract-capable: `EfsTopics.propertyKey(bytes)` on the same bytes gives the same id | the vectors' `bytes` cases; `test/property-keys.test.ts` checks the vendored formula |
| the role-id lane, and "reserved" (a settings role) | contract-capable: the id is the role; a contract compares it with `EfsTopics.propertyKey` of the settings bytes | |
| `labelKey` (the label helper) | contract-capable: `EfsTopics.labelKey(lang)` (the same ASCII A–Z fold) | contracts `topics.json` `labelKeys` vectors |
| naming a listed role (`key`, `keyBytes`, `unknown`) | TypeScript only: the chain keeps the role id, never the bytes | |
| `labelOf`'s "no usable label" and the next language | the winner per language is on chain (`LensReader.resolve`); judging its value as a text/1 record is `LensReader.resolveRecord` plus a Type check, and trying the next language is the caller's loop | |

No Solidity read helper exists yet (a contract calls the readers directly), and no production contract reads a
property today; the Foundry test contract above is the chain test.

### 5.13 Texts at a topic (`planTextTag`, `textsAt`, `textAuthorsAt`)

```ts
planTextTag(efs, w, { topic: TopicPlace, text: string | Uint8Array }, opts) // a text/1 record tagged at a topic
textsAt(efs, topic: TopicPlace, { lens, view?: "everyone" | "mine", cursor?, limit?, dedupMemory? }) // a page
textAuthorsAt(efs, topic: TopicPlace, id, { cursor?: LookupCursor, limit? }) // a text's yes authors, a page at a time
textsOf(efs, ids: Hex[]) // texts by record id, at one block, in input order: no Lens filters them
TEXT_MAX_BYTES // 255: the text/1 Type's own limit on chain
textBytes(text) // UTF-8 bytes, as the chain counts them
fitText(text, maxBytes) // { text, bytes, cut }: the longest prefix that fits, cut between grapheme clusters
type TextRow = {
  id; author: PrincipalId | undefined; entry; text: string | undefined; unreadable?;
  authors?: "PARTIAL"; authorsNext?: LookupCursor; // where its authors read stopped: textAuthorsAt reads on
};
```

A short text tagged at a topic, general on purpose: a client may call it a comment on a poll, a note or a reply; the
SDK calls it a text tagged at a topic. Graph layer (`@efs/sdk/tags`).

- **The write** is planTag's save with one addition: after registering the topic's missing words and path records, it
  publishes the text/1 record when the chain lacks it (read in the plan's own `records` batch, never guessed), kept in
  one publication with the TAG that states it there. A first post at a new three-word thread is one publication; its
  effect is `tags.tag` naming the topic and the record. The topic is words (registered as needed), a home, or a
  topic by id (read back to its words by `topicPath`; REFUSED `TOPIC_ABSENT` when the chain has no such topic).
- **Refusals, before signing**, with the text's size (`bytes`) and `max`: the chain's text grammar
  (TopicProfile.textRefusal), code for code and nothing more: 20 is `TEXT_EMPTY` (no bytes) or `TEXT_TOO_LONG` (past
  255); 21 (not strict UTF-8), 22 (a C0 or C1 control, or DEL) and 23 (a bidi control, an invisible character or a
  noncharacter) are `TEXT_NOT_ALLOWED`, with `chainCode`. `test/texts.test.ts` checks every vendored text vector.
- **Duplicates never revert.** The same text by another author is the same record: the save only tags it
  (`publishes: false`). Your own text at the same topic again, when you already say yes there, is REFUSED
  `ALREADY_TAGGED` (a yes of any number counts; after "not this" a repost restores the yes).
- **The walk on save** (§5.10) is planTag's, so a text post at a topic walks it: it marks every level of the topic's
  chain the author does not show yet, in the same save (the walk's parts first when the save does not fit one
  publication), and its review carries planTag's walk fields (`walk`, `marks`, `hiddenAbove`, `unguarded`) and
  `stages`; an ALREADY_TAGGED refusal names `hiddenAbove`. `walk: false` turns it off, as for planTag (the review says
  `walk: "OFF"`). The recipe gate, when it comes, is planTag's too.
- **Fitting a text** (`fitText`): the longest prefix of a string whose UTF-8 size (as `textBytes` counts it) is at
  most `maxBytes`, cut only at an extended grapheme cluster boundary (`Intl.Segmenter`, granularity "grapheme"), so
  an emoji sequence, a flag, a keycap or a letter with its combining marks is kept whole or dropped whole. `cut` is
  true when anything was removed. It is for display and for fitting a field (a comment to `TEXT_MAX_BYTES`, say), and
  it decides no identity: where it cuts follows the runtime's Unicode version (`Intl.Segmenter`'s data), so two
  runtimes may cut one text differently. It does not check text/1's grammar: a cut text can still be refused by
  `planTextTag` (a tag character, say). `maxBytes` is a non-negative integer, else MISUSE; a runtime with no
  `Intl.Segmenter` is MISUSE ("needs Intl.Segmenter"), never a cut by code point. TypeScript only, and decides no
  meaning.
- **The read** is topicItems' listing (§5.2: view, Lens, cursor, page laws, coverage, de-duplication; default view
  Everyone: the Lens's yeses plus the public tier, so a stranger's text shows wherever no Lens author has a stance).
  Each listed thing is then read in one batched round trip: its record (`LedgerReads.record`) and its authors. A record
  names no author, so a row is one author's yes to one text (client lead, confirmed 2026-12-11):
  - *Everyone*: the position's author list (`TopicLookupReader.byName`, newest first), every author who says yes.
    That list also holds authors who said "not this" or took theirs back, so a text whose newest 64 authors include no
    yes is read on, a byName page at a time, to its first yes: at most `AUTHOR_PAGES_MORE` (3) more pages, each one
    more round trip for the page and needed only by such a text. Past them the text is still a row, its author
    undefined. A text whose author list was not read to its end marks its rows `authors: "PARTIAL"`: it may have more
    rows than shown. Such a row carries `authorsNext`, byName's continuation where the read stopped, as a lookup
    cursor: `textAuthorsAt(efs, topic, id, { cursor: row.authorsNext })` reads the text's yes authors on from there, a
    page of 64 at a time, to `finished`. So `AUTHOR_PAGES_MORE` bounds a page's cost, never what can be read. A text
    is never dropped. An author list that is not whole and gives no resume point is the endpoint's fault (fail over).
  - *Mine*: each Lens author's own head at the position (`LedgerViews.headsAt` over the whole Lens), so the yeses are
    exact and whole: an endpoint can't leave a Lens author out. Rows in Lens order.
  - Rows are newest first by the listing's entry (a text's newest filing); one text's rows share its `entry`. The row's
    deciding Lens author is always among them. No row carries a block number: no read on the page returns one.
- **Row checks.** The text is decoded from the body, and the id is checked as `textRecordId` of that body (whatever
  Type the endpoint names). A body that hashes to the id under neither text/1 nor the named Type is a row with
  `unreadable: { code: "DIGEST_MISMATCH" }`; a text/1 record with no body served is `BODY_UNREADABLE` (with the
  status); neither is dropped. A thing that isn't a text/1 record (a file, a folder, an address, another record) is
  skipped and counted in `other`. With a text's whole author list read, Everyone must list exactly the listing's
  yes count, and the deciding Lens author must say yes (Everyone: listed; Mine: its head BOUND): else the endpoint
  lies and the read fails over.
- **Coverage and repeats.** COMPLETE only when topicItems' listing is (whole from its origin in one call) and every
  text's authors were read to the end (`textsCoverage`, a pure function with its own unit table). A partial page is never a COMPLETE empty. `finished` and `dedup` are
  topicItems': past `dedupMemory` (default 256, raisable) a text listed again from an older filing shows again (all
  its rows), and `dedup.state` is BOUNDED.
- **Bounds and cost.** `limit` is the things listed a page: default 20 (two calls a thing, so the second read is one
  batch at the default batch size of 40), capped at the gas model's `reads.maxRows`, topicItems' per-call row bound,
  so one list call can fill the page. A page is three round trips: the block pin every read makes, the list call, and
  the batch (two when the page lists only addresses; one more list call each time a call meets only repeats or rows
  that don't show, as topicItems reads on to fill a page; up to three more in Everyone for a text with no yes among
  its newest 64 authors).
- **Gas** (fixture, 2026-12-11, with the walk on save: a first post also writes the three walk marks of the
  thread's chain; the planner's figure prices every calldata byte at 16, so compare execution only: plan less 21,000
  and 16 a byte, against gasUsed less 21,000 and the real calldata at 4/16). A first post at a thread of three new
  words: plan 3,575,770, gasUsed 3,630,066, execution 3,480,466 planned against 3,572,346 used (91,880 under, 2.57%).
  A later post (words exist, the marks standing: none written): plan 1,250,178, gasUsed 1,248,006, execution
  1,203,514 against 1,213,354 (9,840 under, 0.81%). Before the walk (main, the same day): first post 2,537,833
  planned, 2,577,826 used; later post 1,223,098 and 1,224,020. The extra undercount comes with registering new words and paths in the same
  publication (`publishNew` of topic/1 and topic-word/1 are flat); the send's own estimate covers it. Not changed
  here: a gas-model question for the contracts. Counted as `test/gas-headroom.test.ts` counts a part (intrinsic
  21,000 + 16 a calldata byte, plus E × (1 + the schedule's under-prediction), over the 2^24 cap), the first post
  with its walk is 0.2196 of the cap on prague/prague, against the worst part's 0.9154 and the 0.98 tripwire; its E is
  0.244 of the planning budget (⌊2^24 × 85%⌋ = 14,260,633). (Before the walk: 0.1559 prague/prague, 0.1563
  prague/amsterdam, 0.1557 shanghai/shanghai, E 0.173; the amsterdam and shanghai figures were not measured again
  with the walk.) The measured undercount (2.57% of execution) is inside prague's stated 3.14%.
- **Reading by id** (`textsOf(efs, ids)`): **a text read by id is not filtered by any Lens**, so a caller can show an
  author's text that the reader's view would not have listed (a stranger's comment, one a Lens author said "not this"
  to). A thread that keeps its comments' ids, a link to one comment or a notification naming a text reads it here, and
  the caller decides whether to show it. Per id, at one block, in input order (a repeated id is read once):
  `{ id, status: "TEXT", text, author, typeId, admission, block }`; `{ id, status: "NOT_TEXT", typeId, reason? }` for
  a record of another Type (no `reason`) or text/1 bytes the chain's grammar refuses (`reason`: the refusal's code,
  `chainCode` and rule, never a guess); `{ id, status: "ABSENT_PROVEN" }`; `{ id, status: "UNKNOWN", reason }` for a
  record whose body the ledger does not serve whole (not inline: UNSUPPORTED_PROFILE; past the read's body limit:
  LIMIT_EXCEEDED), whose Type can't be checked against the id. A record names no author, so `author` is the principal
  of the record's first publication (who first published the bytes); another author who posts the same text tags
  the same record and is not named here (`textAuthorsAt` lists a topic's yes authors). `admission` is the record's
  first admission and `block` the block that admitted it (LedgerReads.evidence `basisBlock`, which LedgerViews
  .publication returns as `admissionBlock`). Three batched rounds at the block, in the endpoint's batches, with no cap
  on the ids: LedgerReads.record per distinct id (the body checked against the id, as `readRecords` checks it; a
  text/1 body against the grammar), LedgerReads.admission per text's first admission (a PUBLISH naming the record),
  LedgerReads.evidence per distinct publication (a principal, leaves holding the admission, an admitting block at or below the block read).
  The author and block need those two reads anyway, so the admission is always checked against the ledger. A reply
  that breaks any check fails over (the whole read UNKNOWN when no endpoint passes), never a wrong text, author,
  admission or block. Ids that are not 32 bytes of hex, or none, are MISUSE before any request.

| Part | On chain? | Chain test |
| --- | --- | --- |
| the text record and its tag | contract-capable: EfsTopics' text record and tag builders, the same two actions in one call | contracts `topics.json` vectors (ids and actions) |
| the refusals | contract-capable: TopicProfile.textRefusal is the rule; the SDK only maps its codes | `test/texts.test.ts` on the vendored vectors |
| ALREADY_TAGGED, the record-exists skip | contract-capable: `LedgerViews.headsAt` and `records` | `test/integration/texts.test.ts` |
| the listing, the authors | contract-capable: TopicEveryoneReader or TopicMineReader, then TopicLookupReader.byName (Everyone) or LedgerViews.headsAt (Mine) per row | |
| reading on a text's authors (`textAuthorsAt`) | contract-capable: TopicLookupReader.byName with its own continuation; the SDK only keeps the yes rows | `test/integration/texts.test.ts` |
| one row per author, Mine's Lens filter, `other`, `unreadable` | TypeScript only: how rows are shaped and which records count as texts (a text/1 record whose id is its body's) | |
| reading texts by id (`textsOf`) | contract-capable: LedgerReads.record gives the body bytes, TopicProfile.textRefusal (the library's text check) the grammar, and LedgerReads.admission and evidence the first publisher and its block; nothing here is TypeScript-only meaning | `test/integration/record-reads.test.ts` |
| `fitText` | TypeScript only: a display and input helper (grapheme cuts follow the runtime's Unicode data); decides no identity and no meaning | `test/fit-text.test.ts` |

## 6. What this design guards against

| Pitfall | Guard |
| --- | --- |
| A tag lands but a list misses it (silent absence) | planners register first; reads never treat UNKNOWN as nothing; rebuild-equals-live vectors |
| A public page comes back short because skipped rows used up the read, and looks like the end | only "exhausted" finishes a listing, every other stop gives a resume point; two limits (rows wanted, entries to read); the yes-count is read before the Lens; a thing is marked seen only once its row is shown |
| A deep new path doesn't fit one transaction | registration split into earlier, harmless parts; never a skipped level |
| A word that shadows a home or a system link | refused by the SDK and by the chain |
| Two fold tables, two ids | one pinned fold rule and shared vectors |
| Junk children, inflated counts | the junk rule by default, and the Lens count beside the global one |
| A latest poster topping a public view | entries ordered by first statement, so no bump; the Lens tier is shown first |
| A tag outliving an edit | a tag can target a revision |
| Hiding by strangers | only Lens authors' denials hide things |

## 7. What waits on what

- **The contracts release:**
  - the topic record Types and their rule;
  - the number in BIND and UNBIND;
  - addresses as targets and homes as parents (C8);
  - the lists (per author and all authors, exact and roll-up) and the two directories;
  - the purposes for topic statements (label, definition, same as, moved to, parent);
  - the readers for the three views.
- **The owner (James):**
  - the fold rule (NFKC_Casefold or NFC plus lowercase);
  - the default view for topics, and what a newcomer's Lens contains.
- **The SDK's re-vendor checklist for that release** (each on a branch, then PM review). The re-vendor happens once,
  at the whole tag release (contracts step 5, after the step-4 readers and the floor follow-up), never at an earlier
  step such as 3c: one bundle, and one re-pin for the client. The PM says when the release surface is handed over.
  - tag planners and reads as this document describes; the number is 16-bit (−65,536..65,535, MISUSE outside);
    registration strictly before the tag; address targets refused only for HEAD and FOLDER, at plan time as on chain
    (allowed for TAG, other purposes not judged);
  - **backlinks are one list per (purpose, target)**, at `Keys.backlinkList(purpose, target)` (contracts step 3a,
    planning 0dc8708). No chain read spans every kind of link. So restore's `alsoPlaced` reads the FOLDER list,
    with a test that tags don't change it. Synonym gathering (section 5.3) reads the "same as" list, and any
    "everything pointing at this" read names the purposes it wants, one read each, and says which it read;
  - the pin probe checks the index and reads-contract codehashes that the deployment file now carries (step 3a),
    beside today's five;
  - interface ids now commit to their functions (a new hot id, `0xf37d24d0…`). The SDK pins none today. Any
    check the re-vendor adds takes them from the release, never typed by hand;
  - **removed entries (listRemoved, planRestoreEntries).** Today's walk (`lastBoundTarget`) relies on UNBIND needing
    a BOUND head and RELEASE a BOUND or MASKED one: a removed entry's last bound version is then at most two versions
    back, so its target is always known and any other history is an endpoint fault (page-level UNKNOWN). The tag
    release admits UNBIND from every state, for every purpose (contracts `docs/TAG-DESIGN.md`: "a first statement
    may be negative"), including a hide of another author's FOLDER entry, so that invariant ends there:
    - bring back a per-row state: KNOWN (the target), UNKNOWN (with its reason) and NEVER_BOUND (a mask with no
      earlier bind by this author: "you hid someone else's entry here; Unhide", never something to restore);
    - make the walk paged or bounded, with an honest UNKNOWN per row instead of page-wide, because release and mask
      can alternate and an honest history can run deeper than 8;
    - restore answers NEVER_BOUND rows with a named refusal, not ENTRY_ABSENT, and Unhide is a RELEASE of the mask;
    - tests on the new contracts: a lone hide, and an alternating history deeper than 8 (built in-test with the
      `EfsFiles` builders `hide`/`loneNegative` and their JS twins);
    - what the contracts dev confirmed for that release: a lone mask's head is MASKED, target kind 0 (NONE), revision
      1, no previous admission, and `historyAt` answers target kind 0 for a version with no earlier BIND. To fill in
      the kept target kind, `historyAt` itself walks back past masks and releases to the last BIND on the same
      `maxHops`, so on an alternating history it can answer UNKNOWN for a version the SDK reached within its own
      bound: that is a per-row UNKNOWN, not an endpoint fault. Each head (and history reply) gains the recorded
      strength as its last word, so the head ABI and its decoders change.
  - **the tag PM's read rules from the contracts 3b review** (spec planning 1b9a059):
    - Everyone leaves out a row exactly when the pair's yes-count (its head, 3c) is zero; no author scan decides it
      (section 5.1, spec planning c0cc5a5). Tests: an all-negative pair is left out; a pair with many negative
      authors ahead of one yes is shown, with "1 says yes";
    - the head counts read as one read each: filings and distinct things per place, authors and yes-count per
      pair. The distinct count is "about N", never the number of rows Everyone returns (section 5.4);
    - chain readers dedupe within a page only; the SDK dedupes across pages (section 5.2, spec 3.3);
    - exact-topic reads remove duplicates like roll-ups, since a place's list takes each author's first yes (3c);
      an author's negative-then-yes adds no entry, and reads don't compensate (section 5.2);
    - a Lens author's hidden child topic hides everything filed at or below it from that reader's roll-up of the
      parent (section 5.4);
    - tags priced by `gas/model.json`, including the per-level terms a later author's first yes carries after 3c;
  - **the PM's items from the contracts 3c review** (spec planning 2810ef6):
    - pricing by the model's composition rule (section 4): `bindTagSecondAuthor`, plus at each level above the
      place the author's own term and, for a yes, the shared term. Test: a later author's first yes on a deep
      existing pair is priced above the same author's first "not this" there, by the shared terms, and each part's
      real gas fits under the cap;
    - splitting by the model, never by fixed counts (section 4, spec 7a). Tests at depth 64 and depth 8, with the
      lists existing and with each tag on its own new path: every part fits under the cap, and no part holds more
      first tags than the dev measured (8 and 3 at depth 64, 35 and 18 at depth 8; on the Glamsterdam profile 8
      and 5, 41 and 27);
    - a short or empty page is never the end: every paged result says finished or gives a resume point, and a read
      bounds its work by entries read (section 5.2). Tests: a list padded with all-negative pairs ahead of one shown
      row returns short or empty pages that say "more to read", and the row arrives on a later page;
    - a row is decided before its thing is marked as seen, and duplicates are removed by thing across pages
      (section 5.2). Test: a thing filed under two child topics, with no yes at the newer filing and a yes at the
      older one, shows once in the parent's roll-up, through the older one;
  - **the PM's read rules for the step-4 readers** (spec planning 0109b4a, 2be0828; 3.1–3.3):
    - one rule for every view: Mine is the Lens walk alone, Everyone adds the public tier at the end, Raw has no rule.
      An earlier Lens author beats a later one, in a roll-up too, asked first for a "not this" at the viewed place,
      then for their stance where the thing was filed (section 5.1). Tests: a later Lens author's "not this" at
      `/cars` can't hide what an earlier one filed at `/cars/tesla`; an earlier author's own "not this" at `/cars`
      hides what they filed below; everything Mine shows, Everyone shows;
    - every public row carries `decider` (a Lens author, or the public tier), for the client to label the tier and
      hold back its media; the filer of a home's inbox row comes from `byName`'s first page (sections 5.2, 5.6);
    - the scan status: only "exhausted" ends a listing, and the entry-limit and gas stops carry a resume point. Two
      limits per page, rows wanted and entries to read. Test: a list padded with all-negative pairs pages through
      entry-limit stops, each with a resume point, until the real row;
    - the yes-count read before the Lens, so a skipped row costs one read at any Lens size; the SDK's merging in
      the same order. Test: paging through a padded stretch costs about the same gas at a Lens of 1 and of 64;
    - duplicates removed by thing in Mine as in Everyone; the row shown is the newest filing that shows, naming its
      topic, and the rest go to "where is this filed";
    - both limits sized from the `reads` terms of `gas/model.json`, never constants;
  - **the readers rebuild's read costs** (contracts b163514, with the tag PM; provisional until the model's `reads`
    section):
    - a padded entry costs a reader about 36k gas whatever the Lens size, so a large entry limit is safe: padding
      can't make a page expensive, only short;
    - until the release-step speed-up lands, one call under a 10M cap holds about page × Lens = 760 for the Lens view
      of one place and 312 for its roll-up, and 688 and 320 for Everyone. At a Lens of 64 that is 15 and 5 rows. These
      will rise, so pages are sized from `gas/model.json`'s `reads` bounds, never from these figures;
  - **the contracts gateway's 501** (until a gateway split serves them): it answers 501 "not served by this gateway
    yet" for an existing file's or revision's object id. A files-external/1 whose locator points at the EFS
    gateway's own by-id path then reads as unavailable, never as absent. The SDK already maps it so: any web3:// status
    other than 200 or 307 fails that location, and a read with no working location is UNAVAILABLE
    (GATEWAY_UNAVAILABLE, transient). `test/web3read.test.ts` pins the 501 case;
  - **plan every publication by the model's planning rule** (contracts floor follow-up 7d11236; `gas/model.json`
    `planning` and, per schedule, `floor`). This covers files as well as tags:
    - a publication is planned only when it is inside the Realm's limits (actions, bind-kind actions, PUBLISH body
      bytes) and `max(E, V) ≤ floor(txGasCap × (100 − headroomPercent) / 100)`. E is the model's execution
      estimate (prague: `constants`; amsterdam: `split.executionGas`). V is the visible gas the kernel's floor checks
      need, from the floor's own formula: its prefix floor and final reserve from `floor.workModel`, `floor.limits`
      and `floor.types`, the kernel's share from `floor.kernel`, and the 63/64 forwarding;
    - since the kernel-floor fix (see api-0.1, "The kernel's floor"), the planners already add an upper bound of
      V − E from the deployment's work model, with the kernel's share K bounded by E. The re-vendor replaces that
      bound with the model's exact rule (`floor.kernel` for K), which splits less;
    - why: the SDK used to plan by E alone, and its review's `gas.floor` is still always null. In the contracts'
      shared shapes V exceeds E in every case, by about 0.04M to 1.56M gas, so E alone can admit a publication the
      floor refuses. On prague, 11 create-file recipes in one publication have E 13.87M, inside the 14.26M budget,
      but V 15.42M. On the fixture it was worse, since its vendored release (cc59d0c) reserves 120,000 gas per
      bind (contracts main: 7,400): 64-entry removes, moves and renames were planned as parts that needed 18.9M
      to 22.2M, over the 2^24 cap, so they could never be sent. Fill `gas.floor` with V;
    - mirror `tools/gas-plan.mjs` (contracts), which reads only the model, and run its shared cases,
      `test/vectors/floor-plan.json` (per schedule: lone negatives, first tags at depth 8 and 64 on new and existing
      positions, a second author's first tags, masks, releases, restores, a registration chunk, create-file
      recipes). Each case gives the largest admitted `k` with E, K, V, the prefix floor, the final reserve and the
      slot counts, and the next `k` with why it is refused (gas or maxActions). The SDK must match every figure;
    - never plan from the kernel's public floor helper: it prices every bind as a first statement, so it is an
      upper bound only;
    - an atomic EIP-5792 batch (several publications, one transaction) packs by the sum of max(E, V) per part, a
      conservative bound, since each call must still find its floor;
    - `eth_estimateGas` on the exact call stays the authority before sending, and the gas limit comes from the
      estimate, never from V;
  - **the posting store's ABI id is now `efs/posting-store/2`** (contracts step 3b amended: `retain` and the
    UNCOUNTED append tag; `/1` before), so the vendored bundle and its generated ABIs bump at this re-vendor. The SDK
    checks no store ABI id today; any check the re-vendor adds takes the id from the release;
  - **word listings re-fold each word** (section 5.2): children and word pages run every listed word through the
    pluggable fold and skip, into `skipped`, any word that isn't its own fold. Built against the `FoldStep`
    plug-in, so it doesn't wait for the fold ruling; tested with both candidates (NFKC_Casefold, and NFC then
    lowercase), including look-alike children registered by raw actions;
  - **gate before any lasting deployment: one Unicode version, one generator.** The chain's refused-character table
    is part of the word Type's id and was built from Unicode 15.1; the SDK's fold evaluation used 18.0. Both must
    come from one pinned version through one generator. Coordinate the generator with the contracts dev once James
    rules on the fold, and add a CI check that the SDK's table and the chain's agree byte for byte.
- **Built first, once confirmed:** `fold` and the link grammar with vectors, then the planners, then the reads.
- **Statement planners:** label, "same as" and "broader" are built (`planLabel`, `planSame`, `planBroader`).
  "Definition" and "moved to" are property keys (`propertyKey("definition")`, `propertyKey("moved-to")`), set and read
  with the general property surface (section 5.12).
