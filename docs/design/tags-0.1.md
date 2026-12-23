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
> - `topicItems` (a Lens, a Lens ending with `EVERYONE`, Raw; exact or roll-up): who decided each row (`decider`: a Lens author or the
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
> - names (section 5.5): `displayName(subject, { lens, langs, maxBytes })`, the twin of `EfsProperties.displayName`
>   (a label in the reader's languages, else the typed form, the `und` label, else the word; `source` label, typed or
>   word with the chain's code 1, 2 or 3, the author and the language index); `topicName(topic, { lens, langs })`, the
>   same for every segment; and `labelOf(subject, { lens, langs })`, the twin of `label` (the first Lens author who
>   has spoken decides; a winning "not this" hides the language, `hidden`). A label is used only when its target
>   really is an admitted text/1 record (its id recomputed from the body read back). A failed read is UNKNOWN, never
>   "no name";
> - properties (section 5.10): `planProperty` sets or takes back any key on any node (a place, a home, a file, a folder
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
> - `lensTagsOf(thing, { lens, rows, entries, budget, cursor })`: a thing's tags as a Lens sees them, applied by the SDK
>   over the chain's `about` list (which reads no Lens), per (place, thing): the first Lens author with a stance decides
>   (a yes: the Lens tier with their number; "not this": hidden, counted); with none, a Lens ending with `EVERYONE`
>   shows it in the everyone tier when someone says yes, and a Lens without the token nothing. topicItems' page laws: two limits, only EXHAUSTED ends, repeats removed by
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
> - `topicItemsMerged(topic, { lens, synonyms })` (section 5.3): a topic's items with its Lens's synonyms, a
>   separate read so topicItems' paging is untouched. No Raw (it has no Lens, so MISUSE), and a home
>   has none (MISUSE). Each row names the list it came from (`via`: self, same or swap, with its hops);
>
>
> **Not built yet:**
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
  Unicode version and admits unassigned scalars subject to the same mapping and word grammar (see below).
- **The ruled fold (James, 2026-11-26, Q53): NFKC_Casefold plus the white-space step**, `efs/fold/1`, pinned to
  Unicode 18.0.0 (`src/names/word-fold.ts`, `test/word-fold.test.ts`). **In force** since the re-vendor of contracts
  06c8d97, whose bundle carries the fold data (the switch: below); it is the default fold step of every planner,
  every read that takes words, and `parseLink`. For a typed word:
  1. find whole flags **as typed**: U+1F3F4, 3 to 7 tag digits or small tag letters, U+E007F. An
     intervening character breaks the flag, even if the fold removes that character;
  2. apply the pinned `fold.json` `neverAction` outside flags. At contracts `8d759d1`, remove bidi
     controls, ignored invisibles and stray tag characters. Leave unchanged controls, private use
     and surrogates to the grammar after whitespace processing. A word that ends up empty fails
     `checkWord` (code 1). Older data without `neverAction` refused ignored characters;
  3. apply the white-space step (Unicode `White_Space`): trim both ends, then collapse a run of spaces
     and underscores containing at least one space to one underscore. A zero-width space followed
     by a space and `a` gives `a`; `a`, space, zero-width space, space, `b` gives `a_b`. `a__b` stays `a__b`;
  4. toNFKC_Casefold with the emoji release's exceptions: the per-code-point NFKC_CF mapping of the text as typed,
     except that an emoji of `emojiKept` (31 at 18.0.0: `™` stays `™`, never `tm`), a joiner and a kept flag's tag
     characters map to themselves; then NFC (canonical decomposition, ordering by combining class, composition; Hangul
     algorithmic), as the UCD defines it ("apply NFC after mapping each character") and ICU computes it. The NFC is
     the SDK's one NFC engine, `src/names/nfc.ts` (the same that judges the word grammar's code 14), never the
     engine's `String.prototype.normalize`. Variation selectors are removed (`❤️` gives `❤`);
  5. the joiners: each U+200D and U+200C is judged where it then stands by the chain's own context rule
     (`src/names/word-context.ts`, which `checkWord` uses too): kept between two pictographs (`👩‍💻`, a family), after a
     virama (`क्‍ष`), and U+200C between joining letters (`می‌خواهم`); removed elsewhere (`te‍sla` gives `tesla`), all
     the failing ones of a pass together, then NFC and the judging again until none fails;
  6. the white-space step again (`東京　都` gives `東京_都`; `ﷺ` gives `صلى_الله_عليه_وسلم`).

  On a word `checkWord` admits, the fold is the identity (`test/word-identity.test.ts`: every admitted word of the
  vendored `topics.json`, `emoji.json` and `nfc.json`, and 5,000 seeded random admitted words). The fold is TS-only:
  the chain never folds, it only refuses a word that is not its own fold's image under its rules. It is held to the
  contracts' reference fold (`tools/unicode/word-fold.mjs`) on every row of the vendored `test/vectors/emoji.json`
  (`emoji-vectors.test.ts`: 5,814 folds, 134 named examples, 236 display examples, the keycaps,
  and 146 refusals without the SDK whitespace step). With whitespace enabled, two of those refusals
  produce words: the SDK converts an interior U+2028 to an underscore and trims a final U+0085.

  For an all-ASCII word it is exactly the interim fold (A–Z to a–z, the same white-space step), so no ASCII word
  changed when it switched on.
  - **Unassigned code points are admitted (James, 2026-12-10):** "Definitely admit as it would be really cruel to
    people or agents 50 years from now using new languages that can't be used in EFS." The fold maps an unassigned
    code point to itself (the unassigned default-ignorables, such as U+2065, are removed, as NFKC_CF says). The data's
    `unassigned` table is loaded and checked, and never used to refuse.
  - **Data, never the engine's tables.** No `normalize`, no `\p{…}`, no `toLowerCase`: every Unicode fact comes from
    one data file, `fold.json`, which the contracts' generator writes from the pinned UCD 18.0.0 files (with their
    sha-256) and which rides the vendored bundle under the drift check. Its NFC tables (`decomposition`, `ccc`,
    `composition`) are packed into `src/generated/nfc.ts` for `names/nfc.ts` (codegen checks them: sorted, fully
    expanded, no Hangul rows, each composite its pair, nothing unassigned); the fold's own loader reads the rest. Its shape (revision 2, contracts-v2
    `tools/unicode/README.md`): `{ unicode: "18.0.0", notes, sources, nfkcCasefold, decomposition, ccc, composition,
    whiteSpace, refusedWord, refusedText, leftToSdk, unassigned, never }`. An `nfkcCasefold` row is a list row,
    `[lo, hi, [scalars]]` (every code point maps to the list; empty: removed), or a run, `[lo, hi, [first], step]`
    (lo, lo+step, … map to first + (c − lo)). The loader refuses anything else as INVARIANT, for example another
    version, rows out of order or covering a code point twice, a mapping that maps again or makes a character of
    `never`, or overlapping `never` groups.
  - **Two derivations, cross-checked.** The contracts' file (builder/unicode 6adebf5, copied to
    `packages/sdk/test/vectors/fold-data-contracts-6adebf5.json` until it is vendored) and a second derivation from
    ICU 79.1 (`docs/design/word-fold/`: `fold-data.cpp`, `fold-data.mjs`; `fold-data-icu-18.0.0.json`) agree on every
    table, compared by meaning (`compare.py`, and a test). Every fold test runs on both, against ICU's own string fold
    (2,000 random strings, `strings.py`), every code point, and both evaluations' vectors. The contracts'
    `fold-vectors.json` (all 20,171 NormalizationTest rows and 4,484 NFKC_CF samples) passes on both too.
  - **The switch (on: contracts 06c8d97 vendors the data).** The contracts publish the data as a release document
    under the digest: `test/vectors/fold.json` (`tools/unicode/out/fold.json` byte for byte; at 06c8d97 sha-256
    `d2f5cf…`). `tools/inputs.mjs` vendors `test/vectors` whole; a bundle without it (cb35766 and older) would leave
    every export below the interim fold (`FOLD_DATA_PATH` in `tools/codegen.mjs`, one constant). With it:
    - codegen writes `src/generated/fold-data.ts` (the JSON text, minified, less the NFC tables) and adds `WORD_FOLD_DATA` to
      `src/generated/inputs.ts`: its path, sha-256 and a loader that imports the engine (`word-fold.ts`) and the data
      by dynamic import;
    - `fold.ts` switches: `FOLD_RULE` is `efs/fold/1`, `foldWord` is the ruled fold, and `checkStableWord` is "the word
      is its own fold" (one check, `not-folded`); the `nfc`, `lowercase`, `nfkc-casefold`, `unassigned-or-private`
      and `leading-mark` checks, the only use of the engine's Unicode, are unreachable (kept only as the switch's off
      position);
    - the engine and the data are their own lazy chunk, never in the main entry's static graph: at 06c8d97, 5.8 KB
      for the engine (2.5 KB gzipped) and 116 KB, 41 KB gzipped, for the data (before the one NFC engine, with its
      own NFC and the NFC tables in the chunk: 8.1 KB and 174 KB, 3.3 KB and 59 KB gzipped); at cc2411b, 8.1 KB and
      3.4 KB gzipped for the engine, 119 KB and 42 KB gzipped for the data. The NFC tables are in
      the startup graph instead, as a shared chunk (`generated/nfc.js`, 12 KB gzipped), because the word grammar's
      code 14 needs them. The `@efs/sdk/links` startup bundle also statically includes `generated/inputs.js`
      (fold.ts reads `WORD_FOLD_DATA` from it: its provenance constant and the loader's few lines), never the engine
      or the data (`examples/smoke-browser` lists the startup graph and the lazy chunks). An all-ASCII word never
      needs them (the ruled fold is the interim fold there), so an app that never folds anything else never loads
      them;
    - `foldWord` stays synchronous. Cold (before the data is loaded), a word the chain's grammar admits as it is
      (`checkWord` ok: `école`, a joined emoji, a flag, a Persian word with U+200C, any word read from the chain or a
      link the SDK wrote) folds to itself, the warm answer (the fold is the identity on admitted words; PM
      2026-12-11, `fold-cold.test.ts` holds it cold on every admitted vector word and 5,000 random ones). Any other
      word with a non-ASCII character (`École`, `Straße`, a heart with U+FE0F, a joiner out of context) before the
      data is loaded is MISUSE `FOLD_NOT_LOADED` (never the interim fold), and so are `checkStableWord`, `parseLink`
      and the other sync callers on it. Every async read and planner that folds with the default fold loads
      it first, only when a word needs it (a non-ASCII word `checkWord` refuses as it is): the words typed, the words a caller's own fold makes for a write that adds
      a statement (their stability check is the default fold's), and words read from the chain (`topicChildren`'s
      `fold` filter); a synchronous caller (`foldWord`, `checkStableWord`, `parseLink`, `placeId`,
      `namedKeyForm`, `resolvePropertyKey`) awaits `loadWordFold()` first. `namedKeyForm` refuses `FOLD_NOT_LOADED`
      rather than throwing, and the named key lane's international profile opens (`INTERNATIONAL_PROFILE_NOT_IN_RELEASE`
      is no longer given);
    - a load that fails (a chunk that didn't arrive) is `EfsFault("FOLD_UNAVAILABLE")` from `loadWordFold`, with the
      loader's error as `cause` and `details.retry: "transient"`, and the next call loads again. A read or planner
      whose result can say "nothing decided" returns UNKNOWN with reason `FOLD_UNAVAILABLE` (transient); one whose
      result names the id of a place given as words (`topicItems`, `topicItemsMerged`, `subFolders`, `propertyOf`,
      `propertiesAt`, `propertyAuthors`) can't, and throws the fault;
    - what the ruled fold changes for words typed today: capitals and compatibility forms fold (`École` → `école`,
      `Straße` → `strasse`, `ﬁle` → `file`, `Ⅻ` → `xii`), a no-break or ideographic space is white space. Since the
      emoji release (contracts cc2411b), joined emoji, flags and joiners in Persian and Indic words are kept, a
      variation selector is removed, a joiner out of context is removed, and a bidi control, invisible or stray tag
      character is removed at contracts 8d759d1 (`emoji-vectors.test.ts`).

    It landed together with the chain's side, in the re-vendor of 06c8d97: the new Type ids and the chain's NFC check
    (code 14). The tests run the SDK with the fold on and off on the vendored `fold.json` and `nfc.json` (read from
    `protocol-inputs/contracts`, sha-pinned by `lock.json`, injected: `fold-switch.test.ts`, `fold-flipped.test.ts`;
    the copies from af45da8 under `packages/sdk/test/vectors/contracts-af45da8/` are gone), including NFC on all
    33,813 words of `nfc.json` (cc2411b). Its data tables equal the 6adebf5 copy's, but for `notes`, `sources`,
    `refusedText` (the raw-text release refuses less text), `refusedWord` (the emoji release admits the 31 kept
    emoji) and the emoji release's three keys (`extendedPictographic`, `joiningType`, `emojiKept`). The first two are
    the word rule's context tables: codegen packs them into `src/generated/word-context.ts`, in the startup graph
    beside the word table (4,024 bytes, 1,391 gzipped), checks them against the chain's own context table (its code
    hash, `TOPIC_CONTEXT_TABLE`), and leaves them out of the fold's lazy chunk.
- **The interim fold: the switch's off position, no longer in force** (`FOLD_RULE = "efs-sdk/fold/interim-ascii-1"`;
  PM default D15, 2026-11-26). It was the default fold step until the re-vendor of 06c8d97, and is what a bundle
  without the fold data would still get. As it was: A caller
  passes its own `fold` to override it; `parseLink(…, { fold: null })` parses the grammar alone.
  - **A word made only of ASCII** goes through the fold evaluation's white-space step (`analyze.py`'s `pre`), then
    A–Z become a–z. White space (tab, LF, VT, FF, CR, space) is trimmed at both ends, and a run of white space together
    with the underscores touching it becomes one underscore: `Notes` → `notes`, `My Notes` → `my_notes`,
    `model _ y` → `model_y`. An underscore with no white space next to it stays: `model__y`, `__init__`, `_tesla`.
  - **Any other word is left exactly as typed** and judged by the grammar as before (`Straße` is refused for its `S`).
    Writes then apply the guard below.
  - **The write guard** (`checkStableWord`, tag PM 2026-11-26). A write that adds a statement (planTag, planDeny,
    planLabel, planSame, planBroader) refuses a word with any non-ASCII character unless both candidate rules leave
    it unchanged. MISUSE carries `details: { rule: "unstable-until-ruled", check }` (since 2026-12-11 the rule is
    `not-own-fold`, code `NOT_OWN_FOLD`: section 4, "Typed words"), and the message says "can't be used until the
    tag text rule is chosen". The word must pass all of these:
    - `nfc`: it is NFC already;
    - `lowercase`: lowercasing leaves it unchanged (rule A's fixed point, the final sigma included);
    - `nfkc-casefold`: no character changes under NFKC_Casefold (rule B's fixed point: ß, ς, both Cherokee cases,
      full-width forms, ligatures, default-ignorables);
    - `unassigned-or-private`: no private-use or unassigned character;
    - `leading-mark`: it doesn't start with a combining mark.

    So `café`, `kırmızı`, `日本語` and `🚗` are written, and `École`, `Ｔesla`, `ﬁle`, `straße` and `οδος` are refused.
    Every non-ASCII vector of the fold evaluation is a test: the guard admits exactly when both rules give the input
    back. Taking a statement back (planUntag, `remove: true`) is never refused, and reads and links still pass such a
    word through, so anything written before can be found and cleaned up. Its NFC check is the SDK's own at the pin
    (Unicode 18.0.0, `src/names/nfc.ts`); its other checks use the engine's Unicode data (Node 24: Unicode 17.0), so
    two engines can disagree on very new characters until the ruled fold replaces it.
  - **It never contradicts the ruling.** Both candidates give the same word for every ASCII input: every all-ASCII
    vector of the evaluation is a test (`test/fold.test.ts`). With the guard, every word written now is one both
    rules give back as it is. So the word's text the interim writes is the text under either rule, and the ruled rule
    extends it. Its topic id is not promised to stay: the word Type's id covers the
    chain's refused-character table, which is regenerated from the pinned Unicode version.
- **Vectors are shared with the contracts**, including words that must be refused. Two SDKs with two fold tables would
  give two ids for one typed word.
- **Whitespace** is part of the rule: trimmed at both ends, and a run of whitespace inside a word becomes one
  underscore. Apply the pinned removals before this step; keep joiners in context.
- **Its own export.** `fold` and its tables ship as their own entry point, so an app that never touches tags does
  not pay for them under the size gate.
- **The chain's word rules** (`topic-word/1`, contracts 04526b1 item 53; the label is unchanged, its rule and Type id
  are new), checked again by the SDK before planning so a bad word is never a revert, and `checkWord` returns the
  chain's first refusal:
  - 1 to 255 bytes of well-formed UTF-8 (codes 1, 2);
  - of ASCII only `a–z`, `0–9`, `-`, `_` and `.` (code 3: capitals, space, controls and every other punctuation
    character, `~` anywhere included: so a word never needs escaping in a link and leaves every delimiter free;
    `c++`, `c#`, `don't`, `q&a` and `~tesla` are not words, `cpp`, `.net`, `sci-fi` and `model_3` are);
  - a joiner or a flag's tag character only in context (code 15, the emoji release, contracts cc2411b; contracts
    `docs/design/emoji-ids.md` §2): U+200D between two pictographs (a skin tone or a whole flag may stand before it),
    U+200C or U+200D directly after a virama, U+200C between joining letters (`(L|D) T* ZWNJ T* (R|D)`), and the tag
    characters U+E0030..E0039, U+E0061..E007A and U+E007F only as a flag (U+1F3F4, 3 to 7 of them, U+E007F). One scan
    front to back: the first scalar that fails decides between 3, 15 and 7. Judged by the chain's own tables
    (`src/generated/word-context.ts`), in the startup graph, so `checkWord` never needs the fold's data;
  - no refused character (code 7): from U+0080, a scalar of topics.json `refused.word` (Unicode 18.0.0, contracts
    cc2411b; generated as `WORD_REFUSED`, cross-checked with fold.json `refusedWord`) other than a joiner or a flag's
    tag character in context: every scalar NFKC_Casefold changes but the 31 kept emoji, every control, format,
    invisible, private-use, surrogate and noncharacter code point (U+FE0F and U+FE0E among them), and every assigned
    code point that is not a letter, mark, number or emoji (93 listed ones apart). An unassigned code point is admitted
    (ruled 2026-12-10). So the words `École` and `straße` are refused (the fold changes `É` and `ß`); `école` is a
    word. Typed, they fold first (`École` → `école`, `Straße` → `strasse`), so a person never meets this refusal;
  - its own NFC (code 14, contracts 06c8d97) at the chain's pinned Unicode, 18.0.0: judged by the SDK's own textbook
    NFC (UAX #15, `src/names/nfc.ts`, a port of contracts `tools/unicode/nfc-reference.mjs`) over the vendored
    fold.json `decomposition`, `ccc` and `composition` tables, never the engine's `String.prototype.normalize`
    (Node 24's Unicode 17 admitted 15 words of `test/vectors/nfc.json` with a mark new in 18.0). Every word of
    nfc.json is a test. A code point the pin doesn't assign is a starter with no mapping, whatever the engine's
    Unicode;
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
| `/~efs/o/<folder>/<name>/…` | a path from a Directory by its id, including the seeded Directory, not the shared root (see api-0.1) |

  Trailing slashes are ignored and empty segments are refused. A folded word must pass the chain's word grammar
  (`checkWord`), so a link never names a word the chain can't hold (a bidi control, a joiner out of context, a
  no-break space…):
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
planTag(efs, w, { topic: TagPlace; targets: readonly TagTarget[]; number?: number }, opts)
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
  batched read). It publishes the missing ones parent first, in the same save as the first tag.
  A topic must be registered strictly before its tag: the index walks the path at the tag's own position in the
  order, so registrations always come ahead of the tag in a publication, or in earlier parts.
  - A deep new path may not fit one transaction. The planner then splits registration into earlier parts, and the tag
    goes after the registration and any marks.
  - Registration parts are idempotent and harmless if the save is abandoned: a registered topic is just a topic.
  - A path is never shortened or skipped to make it fit. If even the split cannot fit, the plan is TOO_LARGE.
- **Showing the path.** A positive TAG (including zero and a text post) at a topic walks every level from
  root through the topic itself. After registration and before the TAG, the author binds each missing or
  released CHILD_MARK at its own revision with strength 0. A wrong target is repaired without changing
  strength. Valid marks, including pins, and the author's hides stay as they are. Neither a parent TAG nor
  a FOLDER entry is added. Homes, denials, releases, refusals and reads make no automatic marks.
  - `TagReview` and `TextTagReview` list writes (`marks`, each with a separate `folders.mark` effect), levels
    left hidden (`hiddenAbove`, including the topic itself), and skipped levels relied on without guards
    (`unguarded`). The walk can increase gas and prompts. Advanced callers may explicitly omit it with
    `{ unlisted: true }` on `planTag` or `planTextTag` only. This does not hide or remove existing marks.
  - Every guarded TAG publication checks the levels it uses, including the actual admitted heads of marks in
    earlier parts. A changed level can stop a partial save: reconcile and replan. There is no rollback or
    automatic cleanup. A guard too large to fit, or a guardless split between a new mark and its TAG, is
    `TOO_LARGE`. Existing journals still describe the actions originally reviewed.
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
- **Typed words** (PM rulings A, B and C, 2026-12-11; contracts `docs/design/display-name.md`, "The typed form").
  - Every planner that takes words (planTag, planDeny, planUntag, planTextTag, planLabel, planProperty, planSame,
    planBroader, planSetting, planNewFolder, planFolderMark) folds what was typed with the active fold
    (`foldTyped`) and says so: the review's place keeps the words stored and, when any word differs, what was typed,
    one per word (`place.typed` on TagReview, TopicStatementReview's `subject` and `other`, PropertyReview's
    `subject`, SettingReview's `place`, FolderReview's `folder`). Absent when every word was typed as stored.
    planSetting folded nothing before (it refused a word that was not its own fold); it folds now.
  - Text is refused only when it cannot be a word: a supplied fold refuses it or what it folds to breaks the chain's word grammar. MISUSE, before any request, with
    `TypedWordRefusal` details: `index` (the word's place in the path), `rule`, `code` (the grammar's 1–15), `typed`,
    `word` (what the fold made), and `char: { in: "typed" | "word", index, codePoint }` (the character the rule is
    about, among the code points of the typed text for a fold refusal and of the folded word for a grammar one;
    absent for a rule about the whole word: length, NFC). Reads take the same path (`placeId`, `wordPage`, the
    synonym reads, `PlaceRef` places), so a read given such text answers that reason, never an empty page for an id
    no write can make. A caller's own fold that makes a word the active fold changes is refused on writes as
    `not-own-fold` (code `NOT_OWN_FOLD`, with `check` and `folded`; formerly `unstable-until-ruled` / `UNSTABLE`).
    With the ruled fold no input reaches it: the chain refuses every character the fold changes (code 7).
  - **The typed form is kept.** A form differing from the word's display can get the writer's `und` label on the WORD's own
    page, in the same save, through the label path: a text/1 record (published when the chain lacks it and the save
    publishes it nowhere else) and the PROPERTY bind at (word page, `labelKey("und")`), priced by its row from the
    head (`bindPropertyFresh`, `bindPropertyRebind`, `bindPropertyAfterNo`, `restoreProperty`), guarded when the
    writer's plans are. Never on the paths that use the word: displayName reads a path's last word's page. The folder
    planners keep none: a new folder's name is a label on that folder alone (§5.9).
    - **Trimmed by the fold's table.** The form kept is what was typed with the White_Space at its ends removed by
      the fold's own table (fold.json `whiteSpace`, the fixed table `names/segment.ts` holds: `trimFoldWhiteSpace`),
      never the engine's `\p{White_Space}`: the trimmed text decides the text record's id on chain, and no engine's
      Unicode decides stored bytes in this SDK. White space at a typed word's ends is padding between path parts; the
      fold drops it, and a label kept for it would cost a save to show the same thing ("  Todo " keeps "Todo"). A
      caller who wants the exact text sets it with planLabel, `lang: "und"`.
    - **Compare NFC with the word's display.** A decomposed "café" needs no label. For the comparison,
      `showWord` (internal, available without the lazy fold) restores U+FE0F after a text-presentation
      emoji unless followed by a skin tone, and between a digit and U+20E3. This never changes the
      word, its id, or the exact bytes returned by `displayName`. To display a resolved name, pass its
      `{ source, text }` to `displayNameText` from `@efs/sdk/tags`: it applies this rule only to a
      `word`, leaving labels, typed forms and poll text unchanged. A fully qualified heart needs no label;
      a bare heart or one with U+FE0E does. Keep a differing form exactly as typed (trimmed), never normalized.
    - **Missing selectors.** By default, skip the label when the only differences are selectors that
      display restores on a scalar adjacent to U+200D or in a digit keycap. `keepTyped: true` keeps these
      differences too. An extra selector, U+FE0E or a removed hidden character is still a difference.
      Review both the typed and stored forms, isolating text and exposing hidden characters for review.
    - A differing form is written only when it is a text/1 the chain admits (else skipped), and
      only when the writer's own `und` label there (read at the plan's block) is not that text already: no needless
      rewrite, and a different form is rewritten. A path that holds one word twice: its LAST occurrence decides, so
      "Art/Music/art" keeps a typed form for `music` only. A statement the save makes at the same position
      (planLabel with `lang: "und"` on a word page) is the caller's own text: no typed form over it. Only writes that
      add a statement keep it (not planUntag, a removal, unhide or unmark).
    - Each is listed in the review's `typedLabels` (`word`, `typed`, `page`, `record`, `write`: false when yours is
      that text already; `replaces`: on a rewrite, the text record your `und` label there is bound to now, from the
      head the plan read), and the review's `records` counts its new text records (TagReview and the statement
      reviews: a review never under-counts what a save writes). Each part shows it as a `tags.typed`
      effect (`subject` the page, `word`, `record`), which rides with the save's statements and never sets the
      save's kind (`sequenceEffect` leaves it out, as it does a registration).
    - **Opting out.** `keepTyped: false` (TagPlanOpts, every planner that keeps a typed form): no typed
      form, no read for it, and `typedLabels` is empty; the review still says what was typed (`place.typed`). The
      cost it saves: on prague a first tag bind is 393,105 gas by the vendored model (`bindTagFresh`), and a first
      typed form adds about 607,000 (the contracts dev's row a2, below).
  - What it costs, by the contracts dev's measured rows (contracts docs/design/display-name.md "What a write costs",
    rows a2 and a3, vendored with the contracts pin after cc2411b; prague, each from one state with one difference). A first typed form on a new page, by an author who has labelled
    another word before (row a2, the dearest: plan for it) adds 607,461 gas in execution, 612,793 as a transaction;
    by an author's first-ever label 585,059 (590,391); with the word registered in the same save 590,936 (596,340).
    A rewrite (a new text and a re-bind) adds 458,814. Beside it, the chain's read of it (display-name.md, one cold
    call): "the typed form of a path's last word, one language", 362,663. (The SDK's integration test logs a
    difference of two saves at two different words; it is no measure of the typed form alone.)
  - A save refused UNCHANGED (the statement is already so) keeps no typed form: re-saying it in another typing writes
    nothing. To change only the typed form, set the word's `und` label (planLabel, `lang: "und"`).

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
- **A Lens of authors** (what was Mine): that walk over the Lens alone.
- **A Lens ending with `EVERYONE`** (what was Everyone; S2, PM 2026-12-11): the same walk with "public" at the end, read
  in two tiers: the listed authors' rows first, then the rows no listed author has a stance on and someone says yes
  to. So everything the Lens alone shows comes first, and everything else Everyone showed follows.
- **Raw:** no rule, nothing hidden. The only `view` left: `view: "raw"`.
- **The everyone token** (James 2026-12-03; S1, S2 and the PM's rulings, 2026-12-11; api-0.1 "Everyone in a Lens"). A
  Lens may end with `EVERYONE`: "the Lens's authors, then anyone". An empty list is no one, never everyone: only the
  token is. From S2 the token decides what `view` decided: `topicItems`, `textsAt`, `topicItemsMerged`, `lensTagsOf`
  and `tagAt` take no Mine or Everyone view (MISUSE naming the token); Raw stays and reads no Lens, so the token
  changes nothing there. `fromEveryone: true` marks a row by an author who is not one of the Lens's listed authors.
  - **Two tiers, listed authors first.** The Lens tier is the Mine readers' (TopicMineReader; for `lensTagsOf` the
    `about` list with the Lens's heads), unchanged. The everyone tier reads the everyone reader with the listed authors
    as its lens (an empty lens for `[EVERYONE]` alone) and keeps the rows no listed author decides (`decider`
    `public`); a listed author's "not this" hides a row there too, because the reader walks the listed authors first
    at every row (policy 1). Rows a listed author decides are left out of the everyone tier (`counts.givenByLens`):
    the Lens tier gave them. One de-duplication set spans both tiers. A page never spans tiers: the Lens tier's last
    page carries `next` (`tier: "everyone"`) and `finished: false`; the everyone tier reads its lists from their start.
  - **The merged view** takes its synonyms from the listed authors only, in both tiers; `[EVERYONE]` alone merges
    nothing (its one list is the topic). **tagAt**: the listed authors' stances first; with none, the position's exact
    counts (`authorCount`, same batch and block) answer, and it applies when someone says yes (`everyone`,
    `fromEveryone`). **textsAt**: the everyone tier's rows are every yes by an author outside the listed authors, to
    any text no listed author's "not this" hides (a stranger's yes to a text the Lens tier showed is a row of its own).
  - **The token is skipped** where everyone doesn't apply, so a person keeps one list: labels and names (5.5),
    properties (5.10), the `hidden` group of `subFolders` alone, every planner, and joins: `topicSynonyms` and
    `topicBroader` read the Lens's listed authors only, because joins never come from strangers, by rule (that the
    chain keeps no all-authors list of SAME or BROADER is not the reason). A Lens that is the token alone answers there
    as if no listed author said anything, with no request and reason `NO_LISTED_AUTHORS`; a planner refuses it.
    `positionsAt` (5.7) is a generic read of LensReader.list, which takes authors only: UNKNOWN `UNSUPPORTED_PROFILE`
    "never".
  - **On chain:** `TopicEveryoneReader.everyone` takes an empty lens; TopicMineReader and LensReader refuse one. A
    contract can make each tier's read itself (mine, then everyone keeping the `NO_DECIDER` rows, and authorCount for
    tagAt); the tier split, the cross-page de-duplication and the synonym merge are TypeScript. A cursor built from a
    Lens includes the token, so a Lens with and without it never share one.
  - **Paging under the token:** `budget` (the most reads one call makes, each eth_call counted, checked before
    each step; at least one step a call; ignored without the token). An everyone-tier page that found no row is
    UNKNOWN `UNFINISHED` with `next`: the everyone lists are
    append-only and anyone can pad them, so such a page is ordinary; read on. `entries` stays (list entries a page
    reads, every tier). api-0.1 "Everyone in a Lens", S2, has the whole rule.
  - **One block per walk:** `topicItems` (including Raw), `textsAt`, `topicItemsMerged`, and `lensTagsOf` read every
    page at the first page's block, with or without EVERYONE. The cursor binds the listing query and that origin
    block (`basis`, including chain, block number and hash) under the client's seal. A changed cursor, one made
    by another client, or one missing its origin is `CURSOR_REFUSED` before any request. Resuming costs a
    canonicality check and a historical state probe, then reads at the old block. If that block is no longer
    canonical or served, the read is `BASIS_STALE`: restart from the first page and discard the old walk's rows.
    An `atLeast` beyond the origin, or a hashed bound that doesn't name the origin itself, also requires a
    restart (`CURSOR_REFUSED`): an origin check doesn't verify a different height's hash.
  - **A link keeps the Everyone view.** A link's suggested view may end with the token (`@0x…,everyone`;
    `SuggestedLens.lens.everyone`), and the reader accepts it as any suggested view (`acceptSuggestedLens`): never
    read through without the reader's accept.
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
topicItems(efs, topic, { view?: "raw", lens?, below?, rows?, entries?, budget?, cursor? }) // a page of things in a topic
tagsOf(efs, thing, { view, lens? })        // the topics a thing is tagged with, and each author's stance
topicChildren(efs, topic, { lens?, showAll?, cursor?, limit? })
wordPage(efs, word, { lens? })             // every place the word is used, grouped by place
```

- **Rows carry what a client needs to order and to explain them:** the target, the number, who decided it
  (`decider`, section 5.1), when it was first stated (its sequence), and, for roll-up, the topic it was filed under.
  - A public row does not say who made the filing that put it at the top. Where that matters, as for a home used as
    an inbox, it comes from the first page of `byName` at that position (section 5.6).
- **Coverage** (topicItems, textsAt, topicItemsMerged): COMPLETE only on the page that ends the listing, and only
  when every reader call of it, from its origin to the EXHAUSTED end, on every page and in both tiers of a Lens
  ending with EVERYONE, was one the index vouched for; every other page is PARTIAL, and an empty PARTIAL page means
  "keep reading". The chain vouches call by call (its page laws): a served page's lists are all COMPLETE in the
  index (the list-coverage rule; otherwise the page is refused), and its `listingCoverage` says COMPLETE exactly
  when the call started at the origin and ended the list (`completeFromOrigin`), PARTIAL on every other served
  call. A call that says exactly that is vouched (`listingVouched`); anything else leaves the listing PARTIAL, and a
  claim of a whole listing the call can't be is the endpoint's fault (fail over). Calls chained from the origin to
  the end, all vouched and all at the first page's block, are the whole listing at that block. Page-local vouching
  alone cannot certify pages combined across blocks: an existing binding's stance can change, not just the list's
  length. The verdict so far travels from page to page, the Lens tier's into everyone's, as `vouched` inside the
  sealed cursor only: a cursor changed to claim it is `CURSOR_REFUSED`, never COMPLETE. The merged view also needs no list ever
  missing. **On chain:** each call's vouching is the chain's; the verdict across pages is TypeScript (a contract
  paging the same readers ANDs the same fields).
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

- **The lists**, gathered at the same block as the first page's rows (including SAME and word-swap registration
  reads) and frozen in the cursor:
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

- **`displayName(efs, subject, { lens, langs, maxBytes, fold })`** is the twin of `EfsProperties.displayName`
  (contracts 06c8d97, `docs/design/display-name.md`; its 81-row vector table is `test/display-name.test.ts`): (1) a
  label of the subject in each of `langs`, in order (`source: "label"`, code 1, `language` = the index, `lang`); (2)
  the subject's `und` label (`typed`, code 2, `language` = `langs.length`), not read again when `und` is listed;
  (3) for a path, the `und` label of its LAST word's page (`typed`); (4) the word: the subject's word, or a path's last
  word (`word`, code 3, 0, 0); (5) else ABSENT_PROVEN (`none`, 0: a file, a home, an id with no record). Within one
  key every Lens author is tried in order; "not this", a value that is no text, or a statement taken back is passed
  over (`passedOver`, with `why`: NOT_THIS or NOT_TEXT) and never stops the read. A name longer than `maxBytes` is
  TOO_LONG (the chain's E_EFS_TOO_LONG), never passed over. Names are never read from everyone: the Lens's authors
  only (the everyone token alone: no label is read, `NO_LISTED_AUTHORS`). Words given as typed are folded, and a
  word nobody registered has no name (ABSENT_PROVEN).
- **`topicName(efs, topic, { lens, langs, maxBytes })`** names every segment as displayName names the path of the
  segment's prefix: a label of that prefix, else the typed form of its last word, else the word (`segments[i]`:
  `word`, `id`, `name`, `source`, `code`, `language`, `lang`, `author`, `passedOver`). `langs` may be empty. A
  segment too long is TOO_LONG with `segment`. Unlike displayName it does not check that the words are registered.
- **`topicNames(efs, places, { lens, langs, maxBytes })`** names many places in one read, for a list: each row is
  what `topicName` gives for that place's last segment. A place is its words, or a path `{ kind: "path", words }`.
  - **The rows** stand in the order asked for, one for each place: PRESENT with the name (nobody named it: the word,
    `source: "word"`), TOO_LONG, or UNKNOWN with a `reason` when what this name rests on couldn't be read. A row
    never takes another with it: what one endpoint can't give is asked of the next, and a request that isn't answered
    is made again in smaller pieces, as long as the endpoint still answers at all. The whole answer is UNKNOWN only
    when no name could be read.
  - **The cost:** everything is at one block, each label place and each text is read once however many rows share it,
    and there is no most: the calls go in as many requests as the endpoint takes. 100 folders under one parent, three
    authors, two languages, each with a label: 500 calls in 14 requests; `topicName` one by one makes 800 calls in 200.
  - **`nameLanguages(locale)`** gives the `langs` from a locale, or from several (`navigator.languages`): each with its
    shorter forms, then English. `fr-CA` is `["fr-ca", "fr", "en"]`. It never throws and never contains `und`.
  - **`nameLanguage(locale)`** gives the one language a typed name is stored under: the first usable locale without its
    region, with its script when it names one (`en-US` is `en`, `zh-Hant-TW` is `zh-hant`), else `en`. It is always one
    of `nameLanguages`' for the same locale.
  - A mistake in one place (no words, a word the chain refuses) is MISUSE for the call, with the place's index.
- **`labelOf(efs, subject, { lens, langs })`** is the twin of `label`: in each language the first Lens author who has
  spoken decides; their "not this" hides that language (`hidden: [{ lang, author }]`, the chain's
  E_EFS_PROPERTY_HIDDEN) and a winning value that is not a text is unusable (`unusable`), the next language tried.
  Use displayName to show a name; labelOf when an author must be able to hide a later author's label.
- **A file shown in a topic** (a tag has no name), in order:
  1. the name its tagger gave it in their own home or folders;
  2. the name its creator gave it;
  3. the first name from the Lens;
  4. else its media type and a short id.
  Files in a topic open by permanent link.

  `fileNames` returns the chosen placement's parent in `name.folder`; `folderNames` returns it in
  `name.parent`. Both are ready for `lookupEntry` with the name and an appropriate Lens. Ownership
  comes from a Directory's checked body or the home's principal at the read block. Neither the
  fixed root nor a shared path has an owner. For selected paths the reader walks checked topic
  records back to the first word, once per distinct record per endpoint attempt. A missing
  ancestor or inconsistent head fails over, then returns UNKNOWN.

  `listRemoved` distinguishes an unregistered shared path (ABSENT_PROVEN) from a registered
  path with no removed entries. A lone hide has no target to restore (NEVER_BOUND); releasing
  that hide removes the row. Releasing a placement leaves its last bound target in history.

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
subFolders(efs, parent, { lens?, groups?, rows?, counts?, me?, cursor?, fold?, budget? }) // a page of a place's sub-folders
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
- **Through the token** (S3b; api-0.1 "Sub-folders through everyone"). A Lens ending with `EVERYONE`, `marked` or
  `unmarked` asked: part 1 is the listed authors' marked rows (this section, unchanged), then the everyone tier, the
  children someone marks where no listed author decides: `TopicEveryoneReader.everyone` at (SUBFOLDER, parent), the
  root included, rows of `decider` 255 only (the reader leaves out what a listed author hid). Each such child is the
  S4 picker's newest yes over its position's authors (`TopicLookupReader.authorCount` / `byName`); the picked target
  must be its child record (FilesFinalValidator law 19, else the endpoint's fault), the author's raw head gives
  `number` and `pinned`, and the row goes through the child check, counts and `mine` above. Rows `fromEveryone`,
  `lensIndex` = the number of listed authors. A stranger's "not this" hides nothing; a listed author's hides from
  both tiers. Part 2 sorts a child no listed author decides by `authorCount` at its position: someone's yes, shown by
  the everyone tier (in the tally, not a row); else `unmarked`. Every page reads at the first call's block (the
  sealed cursor's `at`, `withPin` for the inner reads); `budget` bounds the everyone tier's reads a call; UNFINISHED,
  CURSOR_REFUSED and BASIS_STALE as for `listFolder` (S3a). The tiers' order and the pick are TypeScript only; every
  list and head they read is a contract read.

### 5.9 Folder-mark writers (`planNewFolder`, `planFolderMark`)

```ts
planNewFolder(efs, writer, { path, name?, locale? }, opts)                  // New folder, or "show this folder here"
planFolderMark(efs, writer, { path, act: "unmark" | "notThis" | "unhide" }, opts)
```

The rules are contracts `docs/design/folder-marks.md` §7 (cb35766); the statements and pricing rows are checked
against `test/vectors/folder-marks.json` (`statements`, `pricing`) with the builders `markAction`, `notThisAction`,
`unmarkAction` and `markRow`.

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
- **`folderWord(typed)`** suggests a folder's word from the name somebody typed: "My Awesome Folder!!!" is
  `my_awesome_folder`, "Mom's recipes" is `moms_recipes`, "a/b" is `a_b` (one name, never a path). It is a suggestion
  before the person confirms; a word they type instead is used as it is, and no plan, read or link calls it.
  - A name that is a word already stays (`cpp`, `.git`, `__init__`). Else it is folded, `'` and `’` drop, and every other
    run of signs, underscores and white space is one `_`, and none at either end.
  - A sign goes together with the marks on it ("#️⃣ tags" is `tags`), so no mark is left on the character before it.
  - A sign is a punctuation character or symbol the chain's word grammar refuses, so no engine's Unicode decides what
    stays. What the grammar admits is part of the word: emoji, flags, and the points some scripts write inside words
    (`col·lecció`). Those points, `-` and `.` stay between two letters ("T-Shirts", "v1.5") and are a sign beside a
    gap or an end ("A - B" is `a_b`, "Dr. Who" is `dr_who`).
  - No word: `NOTHING_LEFT` ("!!!"), `TOO_LONG` (the name or the word is over 255 bytes), `LOOKS_LIKE_ADDRESS`
    or `NOT_A_WORD`. Ask for another.
- **planNewFolder** registers the path's missing word pages and path records first, then walks the levels above
  the folder top down (never set or released: a mark of number 0; a yes: nothing; the author's own "not this":
  nothing, listed in `review.hiddenAbove`), then marks the folder itself with bit 0 set, carrying a yes's other bits
  over (2 becomes 3). REFUSED `UNCHANGED` when there is nothing to write; it still carries `hiddenAbove`, so the
  caller can say why a folder that is already pinned does not show (§7.2 rule 4).
  - **The folder's name.** `name` is what the person typed, `path` ends in the word it got (`folderWord`); without
    `name`, the last word as typed. When it differs from the word it becomes the writer's label on exactly this folder,
    in `nameLanguage(locale)`, in the same save (`review.label`, effect `folders.name`). Never a label on the word's
    page: every folder of that word would have it. A folder that is there already gets its new name all the same, alone
    if nothing else is to write. A `name` that is no text (over 255 bytes, a control) is MISUSE.
  - **To change only the name:** `planLabel(efs, writer, { topic: path, lang: nameLanguage(locale), text })`.
  - **Whether you will see it** is said before the save, by either planner, with `opts.view: { lens, langs }`:
    `inView` is `{ shows: true }`, or `{ shows: false, name }` with the name that view goes on showing (another author's
    in the same language, or a label in a language the reader prefers), or `{ shows: null, reason }` when the names
    could not be read. It never stops the plan.
- **unmark** (Unpin, §7.4): s = the strength with bit 0 cleared. With data inside (the author's live named entries,
  tags and marks in the folder; a count that is not PRESENT and COMPLETE is unknown and read as data) or s ≠ 0, a
  change of number to s; else a RELEASE. The cascade that follows a RELEASE is a later slice: the review says
  `cascade: "not run"`. REFUSED `NOT_STATED` without a yes of yours, `UNCHANGED` when s is already the number.
  Adding data need not change the mark. Only the Unpin RELEASE carries `unpinAt`: the deployment scope, author and
  ledger nonce at the block of the counts. A different deployment or author, or any intervening publication by the author
  (even elsewhere) requires a fresh review: planning refuses `STALE`, retry `after-replan`, even with the head guard
  off. Once planned, the ledger checks the nonce. An Unhide RELEASE does not depend on the counts.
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
- **Words** are folded and checked as every tag planner does, before any read (section 4, "Typed words"):
  `foldWord`, `checkWord` and `checkStableWord` are pure and synchronous for a dialog's as-you-type line, and the
  planner throws MISUSE with `TypedWordRefusal` details (`index`, `rule`, `code`, `char`). A word the chain admits
  but that is not its own fold (`checkStableWord`, check `not-folded`: only a caller's own fold can make one) is
  MISUSE `{ index, code: "NOT_OWN_FOLD", rule: "not-own-fold", check, folded }` (formerly `UNSTABLE` /
  `unstable-until-ruled`). The review says what was typed
  (`folder.typed`). A missing input is MISUSE too, never a TypeError.
- **On chain or TypeScript only.** Registration: a contract can do it (`EfsTopics.registerPath`, `registerChild`, same
  vectors). Marks: the raw statements through `EfsNative` today; `EfsTopics.mark`, `denyMark` and `releaseMark` come
  with the places release. The walk rule, Unpin's data rule and the reader's child check are TypeScript only today;
  their Solidity twins are asked of the contracts dev (a New folder that walks, a sub-folders read that filters).
  The outcomes, `unpin`, `mine`, the tally and `folderRefusal` are presentation.

### 5.10 Properties (`planProperty`, `propertyOf`, `propertiesAt`)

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
- **Values.** A short text (text/1 grammar: 1 to 255 bytes, no control but tab, no line separator, no noncharacter),
  published as a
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
  `topicName` and `displayName` the rule is displayName's instead: an author whose value is no text, or who said
  "not this", is passed over (`passedOver`) and the next author is asked, as the chain's displayName does (section
  5.5). One bad label never makes the read UNKNOWN: an address or a file is never asked for as a record. (Before properties such a label made every label read of that subject UNKNOWN; for a while it was skipped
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
| `labelOf`'s "no usable label" and the next language | contract-capable: `EfsProperties.label(t, subject, languages, authors, maxBytes)` (the Lens law, "not this" hides: E_EFS_PROPERTY_HIDDEN; non-text: E_EFS_NOT_TEXT) | contracts `test/consumer/DisplayName.t.sol` |
| `topicNames`' every row | contract-capable: `displayName` for each place, as for `topicName`'s last segment; reading many at once, and a row that is unknown by itself, are TypeScript only | `test/topic-names.test.ts` holds every row to `topicName` |
| `displayName`, `topicName`'s every segment | contract-capable: `EfsProperties.displayName(t, subject, languages, authors, maxBytes)` gives the text, source, language and author; topicName is one call per prefix | the 81 rows of display-name.md, asserted by `test/display-name.test.ts` (the SDK) and `DisplayName.t.sol` (the chain) |
| the typed form's write | contract-capable: a text/1 PUBLISH and `EfsTopics.property(wordPage, labelKey("und"), text, expected)`, the label path | `test/integration/typed-names.test.ts` writes it through the SDK |
| folding what was typed, and when to keep the typed form (different, a text, trimmed, not yours already) | TypeScript only, and it decides meaning: which word a typing names is the fold's (the chain admits only folded words and never folds), and whether a typed form is kept is the planner's. A contract writer passes the folded word and, if it wants, the typed text | `foldTyped`, `typedLabelsOf`; `test/typed-words.test.ts` |

The Solidity read helpers ship in `@efs/solidity` from issue 68: `EfsProperties` (`value`, `addressOf`, `label`,
`text`, `displayName`, `anyOf`, `list`, `own`, and `setAddress`, `deny`, `release` for writes) over `EfsRead`. The
contracts' `examples/OnchainProperties.sol`, built from the packed tarball without via-IR, is the chain test from the
SDK's side: `test/integration/solidity-properties.test.ts` has its `PropertyKeeper` save and edit a 32-byte value and
a label as its contract principal, its `PayoutBoard` read both on chain, and `propertyOf` and `labelOf` read the same
values under that principal (and nothing under the contract's bare address).

### 5.11 Texts at a topic (`planTextTag`, `textsAt`, `textAuthorsAt`)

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
  Recovered words are not typed input: by ID the save never writes typed labels, even with `keepTyped: true`.
  `review.typedLabels` shows the typed forms kept for a typed path. `publishes` concerns the post's own
  bytes only, and `records` counts a new text used for both a typed label and the post once.
- **Refusals, before signing**, with the text's size (`bytes`) and `max`: the chain's text grammar
  (TopicProfile.textRefusal), code for code and nothing more: 20 is `TEXT_EMPTY` (no bytes) or `TEXT_TOO_LONG` (past
  255); 21 (not strict UTF-8), 22 (a control other than tab: C0 with LF and CR, DEL, C1) and 23 (U+2028, U+2029 or a
  noncharacter) are `TEXT_NOT_ALLOWED`, with `chainCode`. `test/texts.test.ts` checks every vendored text vector.
  Since the raw-text release (contracts 06c8d97, ruled 2026-12-10) a text is RFC 9839 Unicode Assignables less the four
  line breaks: tab, direction controls, invisible and format characters, tag characters, U+FFF9..U+FFFD, private use
  and unassigned code points are admitted and stored exactly as written. The SDK refuses nothing the chain admits.
- **Showing a stored text** (the reader's duty; the chain does not make a text safe to show). For every text/1 a
  client shows (a label, a text tag, a name from `topicName`): escape it for the place it is shown in (HTML, an
  attribute, a URL, a terminal); draw it in its own isolating element (`<bdi>`, or `dir="auto"` with
  `unicode-bidi: isolate`), so its direction controls cannot reorder what is around it; AND show it from a display-only
  copy whose direction controls are balanced: an unclosed isolate (LRI, RLI, FSI) gets a PDI, an unclosed embedding or
  override (LRE, RLE, LRO, RLO) a PDF, a stray closer is dropped. Isolation alone is not enough: a lone PDI before an
  RLO escapes `<bdi>` in every engine. The stored text is never changed, and the balanced copy is never written back or
  hashed. A text cut by `fitText` can end inside an isolate (an unclosed RLI) even when the whole text was balanced, so
  balance after cutting. The SDK ships no balancing helper today.
- **Duplicates never revert.** The same text by another author is the same record: the save need not republish it
  (`publishes: false`). Your own text at the same topic again, when you already say yes there, is REFUSED
  `ALREADY_TAGGED` (a yes of any number counts; after "not this" a repost restores the yes).
- **Fitting a text** (`fitText`): the longest prefix of a string whose UTF-8 size (as `textBytes` counts it) is at
  most `maxBytes`, cut only at an extended grapheme cluster boundary (`Intl.Segmenter`, granularity "grapheme"), so
  an emoji sequence, a flag, a keycap or a letter with its combining marks is kept whole or dropped whole. `cut` is
  true when anything was removed. It is for display and for fitting a field (a comment to `TEXT_MAX_BYTES`, say), and
  it decides no identity: where it cuts follows the runtime's Unicode version (`Intl.Segmenter`'s data), so two
  runtimes may cut one text differently. It does not check text/1's grammar: a cut text can still be refused by
  `planTextTag` (a line separator, say). It does not balance direction controls: the prefix can keep an opener (an RLI,
  an RLO) and drop its closer, so show it as "Showing a stored text" says. `maxBytes` is a non-negative integer, else MISUSE; a runtime with no
  `Intl.Segmenter` is MISUSE ("needs Intl.Segmenter"), never a cut by code point. TypeScript only, and decides no
  meaning.
- **Folder marks.** The same walk and opt-out as `planTag` (§4). A topic given by id is read back at the
  save's own verified block. The text and TAG stay together; any typed labels follow them.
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
- **Coverage and repeats.** COMPLETE only on the page that ends the listing, when topicItems' listing is (every
  call from its origin vouched for, §5.2, on every page and both tiers) and every text's authors on every page were
  read to the end (a page with a PARTIAL author list clears the cursor's `vouched`; `textsCoverage`, a pure function
  with its own unit table, for this page's). A partial page is never a COMPLETE empty. `finished` and `dedup` are
  topicItems': past `dedupMemory` (default 256, raisable) a text listed again from an older filing shows again (all
  its rows), and `dedup.state` is BOUNDED.
- **Bounds and cost.** `limit` is the things listed a page: default 20 (two calls a thing, so the second read is one
  batch at the default batch size of 40), capped at the gas model's `reads.maxRows`, topicItems' per-call row bound,
  so one list call can fill the page. A page is three round trips: the block pin every read makes, the list call, and
  the batch (two when the page lists only addresses; one more list call each time a call meets only repeats or rows
  that don't show, as topicItems reads on to fill a page; up to three more in Everyone for a text with no yes among
  its newest 64 authors).
- **Gas** (fixture, 2026-12-11; the planner's figure prices every calldata byte at 16, so compare execution only:
  plan less 21,000 and 16 a byte, against gasUsed less 21,000 and the real calldata at 4/16). A first post at a
  thread of three new words: plan 2,537,833, gasUsed 2,577,826, execution 2,462,497 planned against 2,532,034 used
  (69,537 under, 2.75%). A later post (words exist): plan 1,223,098, gasUsed 1,224,020, execution 1,179,506 against
  1,192,428 (12,922 under, 1.08%). The extra undercount comes with registering new words and paths in the same
  publication (`publishNew` of topic/1 and topic-word/1 are flat); the send's own estimate covers it. Not changed
  here: a gas-model question for the contracts. Counted as `test/gas-headroom.test.ts` counts a part (intrinsic
  21,000 + 16 a calldata byte, plus E × (1 + the schedule's under-prediction), over the 2^24 cap), the first post is
  0.1559 of the cap on prague/prague (0.1563 prague/amsterdam, 0.1557 shanghai/shanghai), against the worst part's
  0.9154 and the 0.98 tripwire; its E is 0.173 of the planning budget (⌊2^24 × 85%⌋ = 14,260,633). The measured
  undercount (2.75% of execution) is inside prague's stated 3.14%.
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
  .publication returns as `admissionBlock`). Up to four rounds at the block, in bounded batches with no cap on
  input ids: LedgerReads.record per distinct id (body checked against the id, text/1 against its grammar);
  LedgerViews.records alongside LedgerReads.admission for the texts (independent first headers and matching PUBLISH
  rows); LedgerReads.evidence per distinct publication (exact leaf, full range within the ledger, principal and
  nonzero admitting block no later than the block read); then LedgerReads.publicationAt per distinct publication
  (publisher and nonce name that publication and its intent). Inconsistent replies fail over (the whole read UNKNOWN
  when no endpoint passes). These checks cannot detect a provider fabricating a consistent history. Ids that are
  not 32 bytes of hex, or none, are MISUSE before any request.

| Part | On chain? | Chain test |
| --- | --- | --- |
| the text record and its tag | contract-capable: EfsTopics' text record and tag builders, the same two actions in one call | contracts `topics.json` vectors (ids and actions) |
| the refusals | contract-capable: TopicProfile.textRefusal is the rule; the SDK only maps its codes | `test/texts.test.ts` on the vendored vectors |
| ALREADY_TAGGED, the record-exists skip | contract-capable: `LedgerViews.headsAt` and `records` | `test/integration/texts.test.ts` |
| the listing, the authors | contract-capable: TopicEveryoneReader or TopicMineReader, then TopicLookupReader.byName (Everyone) or LedgerViews.headsAt (Mine) per row | |
| reading on a text's authors (`textAuthorsAt`) | contract-capable: TopicLookupReader.byName with its own continuation; the SDK only keeps the yes rows | `test/integration/texts.test.ts` |
| one row per author, Mine's Lens filter, `other`, `unreadable` | TypeScript only: how rows are shaped and which records count as texts (a text/1 record whose id is its body's) | |
| reading texts by id (`textsOf`) | contract-capable: LedgerReads.record gives the body bytes, TopicProfile.textRefusal the grammar, and LedgerViews.records plus LedgerReads.admission, evidence and publicationAt cross-check the first publisher and its block | `test/integration/record-reads.test.ts` |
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
  with the general property surface (section 5.10).
