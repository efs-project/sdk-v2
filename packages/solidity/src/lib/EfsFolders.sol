// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {Action, ActionKind, Place, Purpose} from "../interfaces/Actions.sol";
import {ILedgerHot} from "../interfaces/ILedgerHot.sol";
import {Cursor, Entry, ILensReader, ITopicLookupReader, Page} from "../interfaces/Readers.sol";
import {BasisCommit, Coverage, Qualified, Status} from "../interfaces/Results.sol";
import {EfsFiles} from "./EfsFiles.sol";
import {EfsTopics} from "./EfsTopics.sol";
import {Keys} from "./Keys.sol";

/// `place` is neither the root nor a registered shared place (a `topic-word/1` or `topic/1` record).
error E_FOLDERS_NOT_A_PLACE(bytes32 place); // none
/// New folder was given no words.
error E_FOLDERS_NO_WORDS(); // none
/// The root has no parent and no mark of its own.
error E_FOLDERS_ROOT(); // none
/// Reaching the answer needs more levels than the caller allowed: nothing is returned in its place.
error E_FOLDERS_TOO_DEEP(bytes32 place, uint256 maxLevels); // none
/// The author's head at a mark position is in a state this library does not know (above 3): it writes nothing.
error E_FOLDERS_UNKNOWN_STATE(bytes32 position, uint8 state); // none
/// Unpin, unhide: the author's own head at the position is not what the act takes back (1 a yes, 2 "not this").
error E_FOLDERS_NOT_STATED(bytes32 position, uint8 state); // none
/// The folder's own mark was to be removed while the author still has data at the place (a file, a tag or a marked
/// sub-folder, counting the publication's own actions). Remove what is inside first, or hide the folder. A count
/// that could not be read is not this error: it is `E_FOLDERS_READ`.
error E_FOLDERS_HAS_DATA(bytes32 place); // none
/// `releaseMine` was asked to read no pages (`maxPages` 0): it could return only the cursor it was given and "there
/// is more", and a caller looping on that would never move.
error E_FOLDERS_NO_PAGES(); // none
/// A reader refused a call the library needs (`status` its own): never turned into an answer.
error E_FOLDERS_READ(Status status); // none

/// @title EfsFolders — the folder-mark rules as Solidity: the walk on save, New folder, Unpin, the cascade, Hide
///        (docs/design/folder-marks.md section 7), and the parent of a shared place
/// @notice A folder mark is `BIND(CHILD_MARK, parent, role = child → child)` (`EfsTopics.mark`): "show the shared
///         place `child` in its parent `parent`". Its number's bit 0 is the pin. These functions read the author's
///         own heads (raw, at the ledger: `ILedgerHot.head`, never through a lens) and return the actions to send
///         with `EfsNative.execute`: they never send. Everything they read is read at the call, so build and send in
///         the same transaction (section 7.5: never from counts read earlier).
///
///         A place is given by its id (`EfsTopics.pathId`, `Place.ROOT`), never by words: the words a client folds
///         are folded off the chain. A place's chain is found on the chain itself: the parent of a `topic/1` record
///         is its word 0, the parent of a `topic-word/1` record is the root (`parentOf`). So no function can be
///         handed a chain whose levels are not each other's children.
///
///         Every function that walks levels takes `maxLevels`, the caller's bound; nothing loops without a bound
///         the caller chose. A path's depth has no limit on the chain, so no default is assumed here. A function
///         that needs the whole chain to answer at all (`chainOf`, `isUnder`, the walk, New folder) reverts
///         `E_FOLDERS_TOO_DEEP` when it would need more. The cascade does not: it releases the deepest levels the
///         bound allows and says where a later step starts (`cascade`), because an empty folder that still shows
///         hides nothing.
///
///         "The author has data at X" (section 7.1) is three counts of the author's own lists at X, one each for
///         named entries (`FOLDER`), tags (`TAG`) and marks (`CHILD_MARK`), from
///         `ITopicLookupReader.entryCount(author, purpose, X, false)`, field `live` (BOUND heads only). Each is one
///         list head, so the check costs the same whatever the folder holds: no listing, no bound of its own. A
///         count that is not PRESENT and COMPLETE is unknown, and unknown counts as data. A tag counts (the ruling
///         is with James; the document says it does).
///
///         The counts are the chain's, read before the publication. What the publication itself adds and takes
///         away at X counts too (section 7.5 step 2), so every function that asks the question takes `others`: the
///         publication's other actions, in order, all by the author (a publication has one principal). The library
///         does that arithmetic itself (`hasData`): a caller passes the actions and cannot miscount them.
/// @dev Consumer closure: internal functions only, no storage, imports only `src/interfaces/` and `src/lib/`.
///
///      COMPILING A CALLER. Every function here compiles from a call site with and without via-IR, at the pragma
///      floor and at the release compiler: `test/callers/EfsFoldersCallers.sol` holds one contract for each, and CI
///      builds them on both code generators (issue 45; before it, seven of the fourteen ran out of stack without
///      via-IR). That is why some functions hand part of their work to a private helper or carry values in a small
///      memory struct: keep it so, and keep both builds, since a shape that fits one generator can fail the other.
///      Two things this does not promise. A caller that holds many values of its own can still run out of stack at
///      its own call without via-IR: that is the caller's function, and splitting it is the cure. And only this
///      library is held to it entry point by entry point; the other consumer libraries are held to it through the
///      examples that call them (`test/callers/Examples.sol`).
library EfsFolders {
    /// What the folder rules read: the ledger (raw heads, record headers), the Lens reader (an author's own lists,
    /// for Remove), the topic lookup reader (the live counts) and the Topics Type ids. (`EfsRead.Realm` is the
    /// other libraries' bundle, with other readers and the Files Type ids: the two are not interchangeable.)
    struct Places {
        address ledger;
        ILensReader lens;
        ITopicLookupReader lookup;
        bytes32 wordType;
        bytes32 topicType;
    }

    /// What the walk found at one level it left alone because the author says "not this" there.
    struct Hidden {
        bytes32 parent;
        bytes32 child;
    }

    uint8 internal constant UNSET = 0;
    uint8 internal constant BOUND = 1;
    uint8 internal constant MASKED = 2;
    uint8 internal constant RELEASED = 3;
    /// Bit 0 of a mark's number: made on purpose, shown even when empty (`EfsTopics.PINNED`, the one definition).
    uint16 internal constant PINNED = EfsTopics.PINNED;

    uint8 private constant TARGET_RECORD = 1;

    // =============================================================================================
    // Places
    // =============================================================================================

    /// The parent of the shared place `place`: the root for a top-level place (a `topic-word/1` record), word 0 of
    /// a `topic/1` record. Reverts `E_FOLDERS_ROOT` for the root and `E_FOLDERS_NOT_A_PLACE` for anything else.
    function parentOf(Places memory f, bytes32 place) internal view returns (bytes32) {
        if (place == Place.ROOT) revert E_FOLDERS_ROOT();
        (bytes32 typeId,,,, uint8 carrier) = ILedgerHot(f.ledger).recordHeader(place);
        if (typeId != 0 && typeId == f.wordType) return Place.ROOT;
        if (typeId != 0 && typeId == f.topicType) {
            // word 0 is read with `bodyWord`, which reads the inline carrier only. No path of this kernel sets
            // another carrier; one that did would not be a place this library can walk
            if (carrier != 0) revert E_FOLDERS_NOT_A_PLACE(place);
            return ILedgerHot(f.ledger).bodyWord(place, 0);
        }
        revert E_FOLDERS_NOT_A_PLACE(place);
    }

    /// Is `place` strictly below `ancestor` (`ancestor` the root, or a shared place on `place`'s way up)? False for
    /// `place == ancestor`. Reads at most `maxLevels` parents, else reverts `E_FOLDERS_TOO_DEEP`.
    function isUnder(Places memory f, bytes32 place, bytes32 ancestor, uint256 maxLevels)
        internal
        view
        returns (bool)
    {
        bytes32 at = place;
        for (uint256 i; at != Place.ROOT; ++i) {
            if (i == maxLevels) revert E_FOLDERS_TOO_DEEP(place, maxLevels);
            at = parentOf(f, at);
            if (at == ancestor) return true;
        }
        return false;
    }

    /// The levels of `place` from the top down: `ids[0]` is its top-level place, `ids[n - 1]` the place itself
    /// (empty for the root). `n` is the place's depth; more than `maxLevels` reverts `E_FOLDERS_TOO_DEEP`.
    function chainOf(Places memory f, bytes32 place, uint256 maxLevels)
        internal
        view
        returns (bytes32[] memory ids)
    {
        uint256 n;
        for (bytes32 at = place; at != Place.ROOT; at = parentOf(f, at)) {
            if (n == maxLevels) revert E_FOLDERS_TOO_DEEP(place, maxLevels);
            ++n;
        }
        ids = new bytes32[](n);
        bytes32 at = place;
        for (uint256 i = n; i != 0; --i) {
            ids[i - 1] = at;
            at = parentOf(f, at);
        }
    }

    /// The author's own head at the mark (parent, child), read raw at the ledger: state (0 never set, 1 yes, 2 "not
    /// this", 3 released), the revision the next write there expects, its number and, while yes, its target.
    function markHead(Places memory f, bytes32 author, bytes32 parent, bytes32 child)
        internal
        view
        returns (uint8 state, uint64 revision, uint16 strength, bytes32 target, uint8 targetKind)
    {
        (state, revision,, targetKind,,, target, strength) = ILedgerHot(f.ledger)
            .head(Keys.binding(author, Keys.position(Purpose.CHILD_MARK, parent, child)));
    }

    // =============================================================================================
    // Data inside (section 7.1)
    // =============================================================================================

    /// The author's live entries at `place`: named entries, tags and marks (`live` of each of the three lists).
    /// `known` is false when any count is not PRESENT and COMPLETE; `live` is then 0 and means nothing.
    function liveAt(Places memory f, bytes32 author, bytes32 place)
        internal
        view
        returns (bool known, uint256 live)
    {
        bytes32[3] memory purposes = [Purpose.FOLDER, Purpose.TAG, Purpose.CHILD_MARK];
        BasisCommit memory unpinned;
        for (uint256 i; i < 3; ++i) {
            (Qualified memory q, Coverage c,, uint64 n) =
                f.lookup.entryCount(author, purposes[i], place, false, unpinned);
            if (q.status != Status.PRESENT || c != Coverage.COMPLETE) return (false, 0);
            live += n;
        }
        return (true, live);
    }

    /// Does the author have data at `place` once a publication carrying `others` is admitted? The chain's count
    /// (`liveAt`) plus what the publication changes there: for every action of `others` whose subject is `place`
    /// and whose purpose is one of the three (FOLDER, TAG, the folder mark), in order,
    ///   - a BIND at a position whose head is not a yes before it: one more;
    ///   - an UNBIND or RELEASE at a position whose head is a yes before it: one fewer;
    ///   - anything else (a re-bind or change of number of a yes, a "not this" over a "not this"): no change.
    /// "Before it" is the result of an earlier action of `others` at the same position, else the author's head on
    /// the chain, read raw. Unknown (a count that is not PRESENT and COMPLETE) is yes. A head in a state above 3
    /// reverts `E_FOLDERS_UNKNOWN_STATE`. `others` empty: the chain's answer.
    function hasData(Places memory f, bytes32 author, bytes32 place, Action[] memory others)
        internal
        view
        returns (bool)
    {
        return _hasData(f, author, place, others, new Action[](0), 0);
    }

    // =============================================================================================
    // The walk on save (section 7.2)
    // =============================================================================================

    /// The marks a save of the author's data at `place` adds: for every level of `place`'s chain, the place itself
    /// included and the top-level place's mark at the root last read, from the top down:
    ///   - never set or released: a mark of number 0, expecting the head's revision;
    ///   - a yes whose target is the child (a record): nothing, whatever its number;
    ///   - a yes whose target is not the child (a mark from before law 19): bound again at the head's revision,
    ///     keeping its number, since every reader hides that row;
    ///   - the author's own "not this": nothing, and the level is in `hidden` (only the person may unhide);
    ///   - any other state: `E_FOLDERS_UNKNOWN_STATE`, nothing returned.
    /// Put the marks after the place's registration, in the save's own publication; when they do not fit one, send
    /// them first, top down, and the data last (section 7.2 step 6). `marks` is empty when every level shows. Run
    /// again with nothing changed, it returns nothing. Also the repair: a contract that finds its own data at a
    /// place whose chain has an unmarked level runs this for that place. `place` the root: nothing to mark.
    function walk(Places memory f, bytes32 author, bytes32 place, uint256 maxLevels)
        internal
        view
        returns (Action[] memory marks, Hidden[] memory hidden)
    {
        bytes32[] memory ids = chainOf(f, place, maxLevels);
        return _walk(f, author, ids, ids.length);
    }

    // =============================================================================================
    // New folder (section 7.3)
    // =============================================================================================

    /// New folder: the place `words` below `base` (the root or a registered place), made on purpose. Returns, in
    /// order, the registrations the path is missing (each level's word page when it has none, then its `topic/1`
    /// record when it has none: parents first), then the walk's marks of every level above the new folder (number
    /// 0, rules of `walk`, top down), then the folder's own mark with bit 0 set (a yes found there keeps its other
    /// bits; an equal pinned yes adds nothing; the author's own "not this" is replaced by the pin, the person's own
    /// act). `bodies` is aligned with `actions` (empty for marks). The words are the record bodies as given: no fold.
    /// `maxLevels` bounds the new folder's depth.
    function newFolder(
        Places memory f,
        bytes32 author,
        bytes32 base,
        bytes[] memory words,
        uint256 maxLevels
    )
        internal
        view
        returns (Action[] memory a, bytes[] memory b, bytes32 place, Hidden[] memory hidden)
    {
        if (words.length == 0) revert E_FOLDERS_NO_WORDS();
        // the ids of the whole path: the levels above the new folder, then one slot for each word. Few locals on
        // purpose: this function is inlined into its caller, and with one more the legacy code generator (no
        // via-IR) runs out of stack at the call below (issue 45).
        bytes32[] memory ids;
        {
            bytes32[] memory above = chainOf(f, base, maxLevels);
            if (above.length + words.length > maxLevels) {
                revert E_FOLDERS_TOO_DEEP(base, maxLevels);
            }
            ids = new bytes32[](above.length + words.length);
            for (uint256 i; i < above.length; ++i) {
                ids[i] = above[i];
            }
        }
        (a, b) = _register(f, base, words, ids, ids.length - words.length);
        place = ids[ids.length - 1];
        Action[] memory marks;
        (marks, hidden) = _walk(f, author, ids, ids.length - 1);
        Action[] memory own =
            _pin(f, author, ids.length == 1 ? Place.ROOT : ids[ids.length - 2], place);
        (a, b) = EfsFiles.concat(a, b, marks, new bytes[](marks.length));
        (a, b) = EfsFiles.concat(a, b, own, new bytes[](own.length));
    }

    // =============================================================================================
    // Unpin (section 7.4) and the cascade (section 7.5)
    // =============================================================================================

    /// Unpin the author's mark of `place` in its parent, in a publication that also carries `others` (empty when
    /// it carries nothing else). With `s` its number with bit 0 cleared: when the author has data at `place`
    /// (`hasData`: unknown counts as data) or `s` is not 0, a change of number to `s` (nothing when the number is
    /// `s` already) and the folder stays shown; otherwise a RELEASE, followed by one step of the cascade from the
    /// parent (`cascade`, with that release counted). `released` says which; `next` is the cascade's. Reverts
    /// `E_FOLDERS_NOT_STATED` when the author's head there is not a yes.
    /// `others` must not itself state this mark: two statements at one position in one publication expect one
    /// revision, and the kernel refuses the publication.
    function unpin(
        Places memory f,
        bytes32 author,
        bytes32 place,
        Action[] memory others,
        uint256 maxLevels
    ) internal view returns (Action[] memory a, bool released, bytes32 next) {
        bytes32 parent = parentOf(f, place);
        (uint8 state, uint64 revision, uint16 strength,,) = markHead(f, author, parent, place);
        _known(parent, place, state);
        if (state != BOUND) {
            revert E_FOLDERS_NOT_STATED(Keys.position(Purpose.CHILD_MARK, parent, place), state);
        }
        uint16 s = strength & ~PINNED;
        if (s != 0 || hasData(f, author, place, others)) {
            if (s == strength) return (new Action[](0), false, bytes32(0));
            a = new Action[](1);
            a[0] = EfsTopics.mark(parent, place, revision, s);
            return (a, false, bytes32(0));
        }
        (a, next) = _releaseAndCascade(f, author, parent, place, revision, others, maxLevels);
        released = true;
    }

    /// One step of the cascade (section 7.5), for the publication that carries `others` (the removal that starts
    /// it, and every other action of that publication; empty for a repair on its own): from X = `place` up, while
    /// X is not the root and the author has no data at X (`hasData`, with `others` and this step's own releases
    /// counted) and the author's mark of X in its parent is a yes of number exactly 0: RELEASE it, expecting that
    /// head's revision, and go up. It stops at data (unknown included), any other number, a "not this", a mark
    /// released or never set, and at a mark that `others` itself states (the publication speaks for that mark; its
    /// head on the chain is no longer the one a release would meet). A state above 3 reverts
    /// `E_FOLDERS_UNKNOWN_STATE`.
    ///
    /// `releases` come deepest first, at most `maxLevels` of them. `next` is 0 when the cascade ended by its own
    /// rule. When the bound stopped it, `next` is the place it had reached, NOT examined: a later step is this same
    /// function from `next` with no other actions, from a fresh read. That step is safe on its own at any place and
    /// at any time, since it releases only "the author has no data here and their mark here is a yes of number 0";
    /// so the repair of a half-finished cascade is not a second rule. Nothing returned here may be kept and sent
    /// after another read: what was not sent with the removal is computed again.
    ///
    /// `place` may be any place data was removed from. At a home, or a folder made by name (a `files-directory/1`
    /// record), there is no mark to tidy: no releases, `next` 0, so "remove, then cascade" is one sequence a writer
    /// can run everywhere. (`parentOf` still reverts there: it is asked for a parent that does not exist.)
    /// The same answer is given for ANY id that is not a shared place this library can walk: a file's record, a
    /// mistyped id, an id nothing was ever published at, a `topic/1` record on a carrier other than inline (none
    /// exists under this kernel). The cascade cannot tell a home from a mistake, so "nothing released" is never
    /// proof that `place` was a place: a caller that needs that asks `parentOf`.
    ///
    /// One exception to "at any time" is the writer's own to keep. A save that does not fit one publication sends
    /// its marks first and its data last (section 7.2 step 6). A step of the cascade run between the two finds the
    /// marks with no data yet and releases them, and the data then lands in a folder that does not show. A writer
    /// that splits a save does one of two things in the part that carries the data: reads the marks again (`walk`
    /// returns what is missing), or states them again expecting the revisions the first part left, so that a
    /// release in between makes the kernel refuse the part.
    function cascade(
        Places memory f,
        bytes32 author,
        bytes32 place,
        Action[] memory others,
        uint256 maxLevels
    ) internal view returns (Action[] memory releases, bytes32 next) {
        // a home or a folder made by name holds no mark of its own to tidy
        if (place != Place.ROOT && !_shared(f, place)) return (releases, bytes32(0));
        uint256 n;
        bytes32 x = place;
        while (x != Place.ROOT) {
            if (n == maxLevels) {
                next = x;
                break;
            }
            if (_hasData(f, author, x, others, releases, n)) break;
            bytes32 parent = parentOf(f, x);
            if (_states(others, Purpose.CHILD_MARK, parent, x)) break;
            (uint8 state, uint64 revision, uint16 strength,,) = markHead(f, author, parent, x);
            _known(parent, x, state);
            if (state != BOUND || strength != 0) break;
            releases = _append(releases, n++, EfsTopics.releaseMark(parent, x, revision));
            x = parent;
        }
        releases = _trim(releases, n);
    }

    // =============================================================================================
    // Hide, unhide, remove what is mine (section 7.6)
    // =============================================================================================

    /// Hide `place` in its parent for the author's readers: "not this" (UNBIND, number -1) at the author's head,
    /// whatever it was. Nothing inside is touched; `unhide` takes it back. Hiding a place already hidden is admitted
    /// (a "not this" over a "not this"): it changes nothing a reader sees and moves the head's revision.
    function hide(Places memory f, bytes32 author, bytes32 place)
        internal
        view
        returns (Action memory)
    {
        bytes32 parent = parentOf(f, place);
        (uint8 state, uint64 revision,,,) = markHead(f, author, parent, place);
        _known(parent, place, state);
        return EfsTopics.denyMark(parent, place, revision, 0);
    }

    /// Take back the author's own "not this" about `place` (a RELEASE). Reverts `E_FOLDERS_NOT_STATED` when the
    /// author's head there is not a "not this".
    function unhide(Places memory f, bytes32 author, bytes32 place)
        internal
        view
        returns (Action memory)
    {
        bytes32 parent = parentOf(f, place);
        (uint8 state, uint64 revision,,,) = markHead(f, author, parent, place);
        _known(parent, place, state);
        if (state != MASKED) {
            revert E_FOLDERS_NOT_STATED(Keys.position(Purpose.CHILD_MARK, parent, place), state);
        }
        return EfsTopics.releaseMark(parent, place, revision);
    }

    /// Remove what is mine, one list at one place: a RELEASE of every live entry of the author's own list at
    /// (`purpose`, `place`) that this call reads: named entries (`FOLDER`), tags (`TAG`) or the marks of `place`'s
    /// sub-folders (`CHILD_MARK`). It reads at most `maxPages` pages of `budget` entries from `cursor` (an all-zero
    /// cursor starts the list; `budget` 1 to 256 counts entries ever stated, the released ones included, since the
    /// list only grows, so a page may give no release while entries remain). `more` says the list goes on: pass
    /// `next` back as `cursor`. A long list is never a revert: it is more calls. `maxPages` 0 reverts
    /// `E_FOLDERS_NO_PAGES`.
    /// A continuation is good only while the author's list at the place is as it was: once a release of this list
    /// is admitted the reader refuses the old cursor (`E_FOLDERS_READ(BASIS_STALE)`). So read the list to its end
    /// first, call after call from `next`, sending nothing; then send. The releases stay good as others of them are
    /// admitted, since each expects its own head's revision. A writer that sends a part and starts again from an
    /// all-zero cursor reads the entries it released again from the start (they still count against `budget` and
    /// give no release), so that call's `budget` times `maxPages` must reach past them or it finds nothing.
    /// The whole of section 7.6 is the caller's loop over places and lists: deepest first, the folder's own mark
    /// last (`removeOwnMark`), and every publication sent before the next is read. See the library notice for why
    /// it cannot be one bounded call.
    function releaseMine(
        Places memory f,
        bytes32 author,
        bytes32 place,
        bytes32 purpose,
        Cursor memory cursor,
        uint32 budget,
        uint256 maxPages
    ) internal view returns (Action[] memory releases, Cursor memory next, bool more) {
        if (maxPages == 0) revert E_FOLDERS_NO_PAGES();
        OwnList memory own = OwnList(f.lens, new bytes32[](1), purpose, place, budget);
        own.lens[0] = author;
        uint256 n;
        next = cursor;
        more = true;
        for (uint256 p; p < maxPages && more; ++p) {
            Page memory page = _ownPage(own, next);
            (releases, n) = _releaseRows(page, own, releases, n);
            more = page.scanStatus != 1;
            next = page.next;
        }
        releases = _trim(releases, n);
    }

    /// What `releaseMine` asks the reader on every page: one author's own list at (`purpose`, `place`). A struct
    /// in memory and two helpers so that `releaseMine` keeps few values live on either code generator (issue 45).
    struct OwnList {
        ILensReader reader;
        bytes32[] lens;
        bytes32 purpose;
        bytes32 place;
        uint32 budget;
    }

    /// One page of the list from `from`, read whole or refused.
    function _ownPage(OwnList memory own, Cursor memory from)
        private
        view
        returns (Page memory page)
    {
        BasisCommit memory unpinned;
        // MASK_BEATS_FALLTHROUGH over one author: exactly that author's yes heads
        page = own.reader.list(own.lens, own.purpose, own.place, from, own.budget, 1, unpinned);
        if (page.q.status != Status.PRESENT) revert E_FOLDERS_READ(page.q.status);
        if (!page.scopesComplete) revert E_FOLDERS_READ(Status.UNKNOWN);
    }

    /// A RELEASE of every row of `page`, appended to `releases` from index `n`.
    function _releaseRows(Page memory page, OwnList memory own, Action[] memory releases, uint256 n)
        private
        pure
        returns (Action[] memory, uint256)
    {
        for (uint256 i; i < page.rows.length; ++i) {
            Entry memory e = page.rows[i];
            releases = _append(
                releases,
                n++,
                EfsFiles.release(own.purpose, own.place, e.role, e.selection.revision)
            );
        }
        return (releases, n);
    }

    /// The last step of removing a folder: RELEASE the author's own mark of `place`, whatever its number (the
    /// person's own act), then one step of the cascade from the parent (`cascade`; `next` is its). `others`: what
    /// else the publication carries (empty when nothing), the removals of what is inside among them. Reverts
    /// `E_FOLDERS_NOT_STATED` unless the author's head there is a yes, and `E_FOLDERS_HAS_DATA` while the author
    /// still has data at `place` with `others` counted (`hasData`): a folder that holds a file, a tag or a marked
    /// sub-folder of the author's keeps its mark, or it would stop showing with data inside. To put a full folder
    /// out of sight, `hide` it. When the counts cannot be read it reverts `E_FOLDERS_READ(UNKNOWN)` instead: the
    /// mark is kept all the same, and the caller is told the reader failed, not that the folder is full.
    /// `others` must not itself state this mark: two statements at one position in one publication expect one
    /// revision, and the kernel refuses the publication.
    function removeOwnMark(
        Places memory f,
        bytes32 author,
        bytes32 place,
        Action[] memory others,
        uint256 maxLevels
    ) internal view returns (Action[] memory a, bytes32 next) {
        bytes32 parent = parentOf(f, place);
        (uint8 state, uint64 revision,,,) = markHead(f, author, parent, place);
        _known(parent, place, state);
        if (state != BOUND) {
            revert E_FOLDERS_NOT_STATED(Keys.position(Purpose.CHILD_MARK, parent, place), state);
        }
        (bool known, bool data) = _count(f, author, place, others, new Action[](0), 0);
        if (!known) revert E_FOLDERS_READ(Status.UNKNOWN);
        if (data) revert E_FOLDERS_HAS_DATA(place);
        return _releaseAndCascade(f, author, parent, place, revision, others, maxLevels);
    }

    // =============================================================================================
    // Internals
    // =============================================================================================

    /// RELEASE the author's mark (parent, place) at `revision`, then one step of the cascade from `parent` with
    /// that release counted among the publication's actions.
    function _releaseAndCascade(
        Places memory f,
        bytes32 author,
        bytes32 parent,
        bytes32 place,
        uint64 revision,
        Action[] memory others,
        uint256 maxLevels
    ) private view returns (Action[] memory a, bytes32 next) {
        Action memory release = EfsTopics.releaseMark(parent, place, revision);
        Action[] memory all = new Action[](others.length + 1);
        for (uint256 i; i < others.length; ++i) {
            all[i] = others[i];
        }
        all[others.length] = release;
        Action[] memory up;
        (up, next) = cascade(f, author, parent, all, maxLevels);
        a = new Action[](up.length + 1);
        a[0] = release;
        for (uint256 i; i < up.length; ++i) {
            a[i + 1] = up[i];
        }
    }

    /// `hasData` over two lists of the publication's actions in order: `others`, then the first `n` of `mine` (the
    /// cascade's own releases so far).
    ///
    /// One pass. Each position the publication states at `place` is kept in a small table in memory (open
    /// addressing over the position's key, at least twice as many slots as actions that count) with whether its
    /// head is a yes after the actions so far: the chain's head is read once per position, and an earlier action at
    /// the same position is found in one step. A publication holds at most 64 actions (the kernel's ceiling), so
    /// the dearest cascade of eight levels is 56 names leaving one place with the 8 releases. Measured on prague
    /// (test/consumer/FolderCascade.t.sol, `test_the_count_stays_a_small_share_of_a_large_removal`): the whole
    /// `cascade` call is 2,186,010 gas, against 11,271,757 for the publication it plans. About 1,410,000 of it is
    /// the three counts read at each of the eight levels (176,534 a level: the readers' cost, whatever the
    /// publication carries) and about 590,000 the 56 heads, which the kernel then finds warm. When each counted
    /// action looked back through all the earlier ones the same call was 3,320,536 and grew with the square
    /// (30,161,453 for 256 actions; 5,836,596 now).
    function _hasData(
        Places memory f,
        bytes32 author,
        bytes32 place,
        Action[] memory others,
        Action[] memory mine,
        uint256 n
    ) private view returns (bool) {
        (bool known, bool data) = _count(f, author, place, others, mine, n);
        return !known || data;
    }

    /// The count behind `_hasData`. `known` is false when a count of the chain's could not be read (`data` then
    /// means nothing); otherwise `data` says whether the author has data at `place` after the actions.
    function _count(
        Places memory f,
        bytes32 author,
        bytes32 place,
        Action[] memory others,
        Action[] memory mine,
        uint256 n
    ) private view returns (bool known, bool data) {
        uint256 live;
        (known, live) = liveAt(f, author, place);
        if (!known) return (false, false);
        uint256 counted = _countedIn(others, mine, n, place);
        if (counted == 0) return (true, live > 0);
        // a power of two, at least twice the positions there can be: the probe below always ends at a free slot
        uint256 slots = 2;
        while (slots < 2 * counted) {
            slots <<= 1;
        }
        // 0 marks a free slot (no position's key is 0: it is a hash)
        Seen memory seen = Seen(new bytes32[](slots), new bool[](slots), int256(live));
        for (uint256 i; i < others.length + n; ++i) {
            Action memory x = i < others.length ? others[i] : mine[i - others.length];
            if (_counted(x, place)) _apply(f, author, place, x, seen);
        }
        return (true, seen.live > 0);
    }

    /// The table of `_count`: the positions met so far (`keys`, open addressing, 0 a free slot), whether each
    /// stands at a yes after the actions so far (`yeses`), and the author's live entries so far. A struct and two
    /// helpers so that `_count` keeps few values live (issue 45).
    struct Seen {
        bytes32[] keys;
        bool[] yeses;
        int256 live;
    }

    /// How many of `others` then the first `n` of `mine` are counted at `place`.
    function _countedIn(Action[] memory others, Action[] memory mine, uint256 n, bytes32 place)
        private
        pure
        returns (uint256 counted)
    {
        uint256 total = others.length + n;
        for (uint256 i; i < total; ++i) {
            if (_counted(i < others.length ? others[i] : mine[i - others.length], place)) {
                ++counted;
            }
        }
    }

    /// One counted action applied to the table.
    function _apply(
        Places memory f,
        bytes32 author,
        bytes32 place,
        Action memory x,
        Seen memory seen
    ) private view {
        bytes32 position = Keys.position(x.purpose, place, x.role);
        uint256 mask = seen.keys.length - 1;
        uint256 slot = uint256(position) & mask;
        while (seen.keys[slot] != 0 && seen.keys[slot] != position) {
            slot = (slot + 1) & mask;
        }
        // the head before this action: what the last earlier action at the same position left, else the chain's
        bool yes;
        if (seen.keys[slot] == position) {
            yes = seen.yeses[slot];
        } else {
            (uint8 state,,,,,,,) = ILedgerHot(f.ledger).head(Keys.binding(author, position));
            if (state > RELEASED) revert E_FOLDERS_UNKNOWN_STATE(position, state);
            yes = state == BOUND;
            seen.keys[slot] = position;
        }
        if (x.kind == ActionKind.BIND) {
            if (!yes) ++seen.live;
            seen.yeses[slot] = true;
        } else {
            if (yes) --seen.live;
            seen.yeses[slot] = false;
        }
    }

    /// Is `place` a shared place `parentOf` answers for: a `topic-word/1` record, or a `topic/1` record on the
    /// inline carrier? The two functions agree, so a place this admits never reverts in `parentOf`. One hot read.
    function _shared(Places memory f, bytes32 place) private view returns (bool) {
        (bytes32 typeId,,,, uint8 carrier) = ILedgerHot(f.ledger).recordHeader(place);
        return typeId != 0 && (typeId == f.wordType || (typeId == f.topicType && carrier == 0));
    }

    /// Is `x` a statement that can change the author's live entries at `place`: a BIND, UNBIND or RELEASE whose
    /// subject is `place`, of a named entry, a tag or a folder mark?
    function _counted(Action memory x, bytes32 place) private pure returns (bool) {
        return x.subject == place
            && (x.kind == ActionKind.BIND
                || x.kind == ActionKind.UNBIND
                || x.kind == ActionKind.RELEASE)
            && (x.purpose == Purpose.FOLDER
                || x.purpose == Purpose.TAG
                || x.purpose == Purpose.CHILD_MARK);
    }

    /// Does `others` carry a statement at the position (`purpose`, `subject`, `role`)?
    function _states(Action[] memory others, bytes32 purpose, bytes32 subject, bytes32 role)
        private
        pure
        returns (bool)
    {
        for (uint256 i; i < others.length; ++i) {
            Action memory x = others[i];
            if (
                x.purpose == purpose && x.subject == subject && x.role == role
                    && (x.kind == ActionKind.BIND
                        || x.kind == ActionKind.UNBIND
                        || x.kind == ActionKind.RELEASE)
            ) return true;
        }
        return false;
    }

    /// The walk over the first `upTo` levels of `ids` (level k: `ids[k]` in `ids[k - 1]`, the root for k = 0).
    function _walk(Places memory f, bytes32 author, bytes32[] memory ids, uint256 upTo)
        private
        view
        returns (Action[] memory marks, Hidden[] memory hidden)
    {
        marks = new Action[](upTo);
        hidden = new Hidden[](upTo);
        uint256 m;
        uint256 h;
        for (uint256 k; k < upTo; ++k) {
            bytes32 parent = k == 0 ? Place.ROOT : ids[k - 1];
            bytes32 child = ids[k];
            (uint8 step, Action memory mark) = _walkLevel(f, author, parent, child);
            if (step == STEP_MARK) marks[m++] = mark;
            else if (step == STEP_HIDDEN) hidden[h++] = Hidden(parent, child);
        }
        assembly ("memory-safe") {
            mstore(marks, m)
            mstore(hidden, h)
        }
    }

    uint8 private constant STEP_NOTHING = 0;
    uint8 private constant STEP_MARK = 1;
    uint8 private constant STEP_HIDDEN = 2;

    /// One level of the walk: what the author's mark of `child` in `parent` asks for. STEP_MARK with the mark to
    /// state (never set or released: number 0; a yes that points elsewhere: its own number again), STEP_NOTHING for
    /// a yes that already points at `child`, STEP_HIDDEN for the author's "not this". Its own function so that
    /// `_walk` keeps few values live (issue 45).
    function _walkLevel(Places memory f, bytes32 author, bytes32 parent, bytes32 child)
        private
        view
        returns (uint8 step, Action memory mark)
    {
        (uint8 state, uint64 revision, uint16 strength, bytes32 target, uint8 kind) =
            markHead(f, author, parent, child);
        _known(parent, child, state);
        if (state == UNSET || state == RELEASED) {
            return (STEP_MARK, EfsTopics.mark(parent, child, revision, 0));
        }
        if (state == BOUND) {
            if (target != child || kind != TARGET_RECORD) {
                return (STEP_MARK, EfsTopics.mark(parent, child, revision, strength));
            }
            return (STEP_NOTHING, mark);
        }
        return (STEP_HIDDEN, mark);
    }

    /// The folder's own mark with bit 0 set (section 7.3 step 2).
    function _pin(Places memory f, bytes32 author, bytes32 parent, bytes32 child)
        private
        view
        returns (Action[] memory own)
    {
        (uint8 state, uint64 revision, uint16 strength, bytes32 target, uint8 kind) =
            markHead(f, author, parent, child);
        _known(parent, child, state);
        uint16 pinned = state == BOUND ? strength | PINNED : PINNED;
        if (state == BOUND && pinned == strength && target == child && kind == TARGET_RECORD) {
            return new Action[](0);
        }
        own = new Action[](1);
        own[0] = EfsTopics.mark(parent, child, revision, pinned);
    }

    /// The registrations of `words` below `base`, filling `ids[from..]` with the new levels' ids. A word page or a
    /// path record that exists (or that an earlier action of this list publishes) is not published again.
    function _register(
        Places memory f,
        bytes32 base,
        bytes[] memory words,
        bytes32[] memory ids,
        uint256 from
    ) private view returns (Action[] memory a, bytes[] memory b) {
        a = new Action[](2 * words.length);
        b = new bytes[](2 * words.length);
        uint256 n;
        bytes32 parent = base;
        bool fresh; // the parent is published by this list: its children cannot exist yet
        for (uint256 i; i < words.length; ++i) {
            // `child` is the word's page, then (below the root) the path record under `parent`
            bytes32 child = EfsTopics.wordPageId(f.wordType, words[i]);
            bool newPage = _newPage(f, words, i, child);
            if (newPage) {
                b[n] = words[i];
                a[n++] = EfsFiles.publish(f.wordType, words[i]);
            }
            if (parent == Place.ROOT) {
                fresh = newPage;
            } else {
                bytes memory body = EfsTopics.pathBody(parent, child);
                child = EfsTopics.recordId(f.topicType, body);
                fresh = fresh || !_exists(f, child);
                if (fresh) {
                    b[n] = body;
                    a[n++] = EfsFiles.publish(f.topicType, body);
                }
            }
            ids[from + i] = child;
            parent = child;
        }
        assembly ("memory-safe") {
            mstore(a, n)
            mstore(b, n)
        }
    }

    /// Whether `words[i]`'s page is published by this list: it does not exist and no earlier word is the same page.
    /// Its own function so that `_register` keeps few values live (issue 45).
    function _newPage(Places memory f, bytes[] memory words, uint256 i, bytes32 page)
        private
        view
        returns (bool)
    {
        return !_exists(f, page) && !_earlier(words, i, page, f.wordType);
    }

    /// `xs` with `x` at index `n`, grown (doubled) when full: memory follows what is found, never a caller's bound.
    function _append(Action[] memory xs, uint256 n, Action memory x)
        private
        pure
        returns (Action[] memory out)
    {
        out = xs;
        if (n == xs.length) {
            out = new Action[](n == 0 ? 4 : 2 * n);
            for (uint256 i; i < n; ++i) {
                out[i] = xs[i];
            }
        }
        out[n] = x;
    }

    function _trim(Action[] memory xs, uint256 n) private pure returns (Action[] memory) {
        if (n == 0) return new Action[](0);
        assembly ("memory-safe") {
            mstore(xs, n)
        }
        return xs;
    }

    function _exists(Places memory f, bytes32 id) private view returns (bool) {
        (, uint64 first,,,) = ILedgerHot(f.ledger).recordHeader(id);
        return first != 0;
    }

    /// Does a word before `i` have the page `page` (so this list publishes it already)?
    function _earlier(bytes[] memory words, uint256 i, bytes32 page, bytes32 wordType)
        private
        pure
        returns (bool)
    {
        for (uint256 j; j < i; ++j) {
            if (EfsTopics.wordPageId(wordType, words[j]) == page) return true;
        }
        return false;
    }

    function _known(bytes32 parent, bytes32 child, uint8 state) private pure {
        if (state > RELEASED) {
            revert E_FOLDERS_UNKNOWN_STATE(Keys.position(Purpose.CHILD_MARK, parent, child), state);
        }
    }
}
