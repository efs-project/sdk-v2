// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {Coordinate, Place, Purpose} from "../interfaces/Actions.sol";
import {ILedgerHot} from "../interfaces/ILedgerHot.sol";
import {ILedgerReads} from "../interfaces/ILedgerReads.sol";
import {
    Cursor,
    Entry,
    IFilesPageReader,
    ILensReader,
    Page,
    Selection
} from "../interfaces/Readers.sol";
import {BasisCommit, Qualified, Status} from "../interfaces/Results.sol";
import {RecordHeader} from "../interfaces/Views.sol";
import {EfsFiles} from "./EfsFiles.sol";
import {EfsTopics} from "./EfsTopics.sol";
import {Keys} from "./Keys.sol";

/// A reader did not answer the question: it refused the call or could not vouch for its answer. `what`: 1 a name
/// lookup, 2 a revision's header, 3 a revision's bytes, 4 a folder page, 5 a tag, 6 a list of marks, 7 a statement
/// under any other word. `status` is the
/// reader's own (UNKNOWN, INVALID for an empty list of authors or an entry that breaks a file law, LIMIT_EXCEEDED
/// past 64 authors, UNSUPPORTED), or LIMIT_EXCEEDED from `listWithin` for a page that could not examine one entry
/// with the gas it had. Never an answer: nothing is returned in its place.
error E_EFS_READ(uint8 what, Status status); // none
/// No author of the list has an entry of that name at the place.
error E_EFS_NO_ENTRY(bytes32 position); // none
/// The first author of the list who has spoken about the name says "not this".
error E_EFS_HIDDEN(bytes32 position); // none
/// The name is a folder (or anything that is not a file).
error E_EFS_NOT_A_FILE(bytes32 position, bytes32 target); // none
/// The name is a file, and no author of the list selects a revision of it.
error E_EFS_NO_REVISION(bytes32 file); // none
/// The revision's bytes are not in the record itself: `form` 1 names a content descriptor (chunks, or a location
/// outside the chain), read another way.
error E_EFS_NOT_INLINE(bytes32 revision, uint256 form); // none
/// The file is longer than the caller allowed.
error E_EFS_TOO_LONG(bytes32 revision, uint256 length, uint256 max); // none
/// The index does not vouch for the whole list (a generation still being built): a page of it is not the folder.
error E_EFS_NOT_WHOLE(bytes32 place); // none
/// A path has more names than the caller allowed.
error E_EFS_TOO_DEEP(uint256 names, uint256 max); // none
/// A name on the way down a path is a file (or anything that is not a folder): `position` is its entry.
error E_EFS_NOT_A_FOLDER(bytes32 position, bytes32 target); // none
/// The file's bytes are not on the chain: its revision names a `files-external/1` location (only the length, the
/// sha256 and the location are on chain; `content` and `location` read them) or a `files-content/1` descriptor of
/// the remote carrier (1).
error E_EFS_OFF_CHAIN(bytes32 revision, bytes32 descriptor); // none
/// The file's bytes are encrypted (`cipher` is the descriptor's cipher word): a range of them is not the document.
error E_EFS_ENCRYPTED(bytes32 revision, uint256 cipher); // none
/// The range asked for runs past the file's end (`size` bytes).
error E_EFS_RANGE(bytes32 revision, uint256 offset, uint256 length, uint256 size); // none
/// Reading the range needs more record reads in the file's span tree than the caller allowed.
error E_EFS_TOO_MANY_NODES(bytes32 revision, uint256 maxNodes); // none
/// The parent given to `children` or `isChildOf` is not a place that holds folder marks: neither the root, nor a
/// `topic-word/1` record, nor a `topic/1` record (a home or a `files-directory/1` record is a place for named
/// entries, not for marks).
error E_EFS_NOT_A_PLACE(bytes32 place); // none
/// The Topics Type ids the caller passed are zero: no record could be told to be a place.
error E_EFS_NO_TYPES(); // none
/// The revision's bytes are not kept outside the chain: it names no `files-external/1` record (its bytes are in the
/// record itself, or in a `files-content/1` descriptor).
error E_EFS_NOT_EXTERNAL(bytes32 revision); // none

/// @title EfsRead — reads for a contract: the bytes, or a revert that says why (the read half of the Solidity SDK)
/// @notice `EfsFiles`, `EfsTopics` and `EfsNative` build and send what a contract writes; this reads it back. Every
///         function takes the Realm's readers (`Realm`) and an explicit, ordered list of authors, and reads the
///         chain as it is now (an unpinned read: the readers' `expected` basis is all zero). A function returns its
///         answer or reverts with one of the errors above; a status the caller would have to interpret is never
///         returned, and "could not tell" is never turned into "no".
///
///         The list of authors is the caller's trust decision. Authors are principals, in rank order: the first one
///         who has spoken about a name decides it (an entry, or "not this", which hides the name whatever a later
///         author says); an author who has said nothing, or who took the statement back, is passed over. A key
///         account's principal is its left-padded address on every Realm. A contract's principal is qualified by
///         the Realm (`EfsNative.principalOf`): compute it on the Realm being read, once the contract has code.
///         Computed before the contract is deployed, or inside its constructor, the same address gives a key
///         principal, which is another author: a list built that way reads nothing the contract later writes, and
///         says so only as "no entry". A list copied from another Realm has the same fault.
///
///         A place is what `EfsFiles` calls one: a folder (`files-directory/1` record id), a home (a left-padded
///         address) or a shared path (a registered topic's id, `EfsTopics.pathId`; the root is `Place.ROOT`).
/// @dev Consumer closure: internal functions only, no storage, imports only `src/interfaces/`, `Keys` and the
///      Type-id structs of `EfsTopics` and `EfsFiles`. Each function is a few external calls to an immutable reader
///      or the ledger's hot getters; every loop is bounded by a number the caller passes (or the page it read).
library EfsRead {
    /// Where to read: one Realm's ledger, and readers bound to it (their addresses come from the deployment
    /// manifest, or the Realm's advisory `readerDirectory()`; check `IReader(reader).ledger()` when taking them
    /// from anywhere a stranger can write).
    struct Realm {
        address ledger;
        ILedgerReads reads;
        IFilesPageReader pages;
        ILensReader lens;
        bytes32 rootType; // files-root/1
        bytes32 childType; // files-child/1
    }

    /// One sub-folder of `children`: the child place, the author whose mark shows it, that mark's number and its
    /// bit 0 (pinned: made on purpose, shown even when empty; clear: added by a save's walk).
    struct SubFolder {
        bytes32 place;
        bytes32 author;
        uint16 strength;
        bool pinned;
    }

    uint8 internal constant WHAT_NAME = 1;
    uint8 internal constant WHAT_HEADER = 2;
    uint8 internal constant WHAT_BYTES = 3;
    uint8 internal constant WHAT_FOLDER = 4;
    uint8 internal constant WHAT_TAG = 5;
    uint8 internal constant WHAT_MARKS = 6;
    uint8 internal constant WHAT_STATEMENT = 7;

    uint8 private constant TARGET_RECORD = 1;
    uint8 private constant TARGET_SUBJECT = 2;
    /// Bit 0 of a folder mark's number (`EfsTopics.PINNED`, the one definition).
    uint16 private constant PINNED = EfsTopics.PINNED;
    uint8 private constant ROW_ENTRY = 1;
    uint8 private constant ROW_INVALID = 4;
    /// KIND_DIRECTORY | KIND_FILE of `IFilesPageReader.Query.kinds`: no WHITEOUT rows.
    uint8 private constant FOLDERS_AND_FILES = 3;
    uint8 private constant SCAN_EXHAUSTED = 1;
    /// F_NAME | F_HEADER | F_KIND of `IFilesPageReader.Query`.
    uint32 private constant ALL_FIELDS = 7;
    /// MASK_BEATS_FALLTHROUGH of `ILensReader.list`: an author's "not this" hides the entry of every later author.
    uint8 private constant MASK_HIDES = 1;
    /// The version word (word 1) of the two descriptor layouts this library reads.
    uint256 private constant CONTENT_VERSION = 1;
    uint256 private constant EXTERNAL_VERSION = 2;

    // ---- a name at a place ----------------------------------------------------------------------------------------

    /// Is there an entry called `name` at `place`, as the authors decide it? False when none of them has one and
    /// when the first who has spoken hides it.
    function exists(Realm memory r, bytes32 place, bytes memory name, bytes32[] memory authors)
        internal
        view
        returns (bool)
    {
        (Status st,) = _lookup(r, place, name, authors);
        return st == Status.PRESENT;
    }

    /// What `name` at `place` points at: `target` is a file (a subject id, `isFile`) or a folder (a
    /// `files-directory/1` record id). Reverts `E_EFS_NO_ENTRY` or `E_EFS_HIDDEN` when there is none to return.
    /// A record target is called a folder without reading its Type: the Files laws admit no other record as a
    /// named entry's target (`FilesFinalValidator` code 5), and the reader refuses a target kind that is neither
    /// (INVALID, `E_EFS_READ(WHAT_NAME, INVALID)` here). So on a Realm whose entries were all admitted under those
    /// laws a record target is a `files-directory/1` record; the library does not check it again.
    function entry(Realm memory r, bytes32 place, bytes memory name, bytes32[] memory authors)
        internal
        view
        returns (bytes32 target, bool isFile)
    {
        IFilesPageReader.Row memory row = _present(r, place, name, authors);
        return (row.target, row.targetKind == TARGET_SUBJECT);
    }

    /// The file called `name` at `place` and the revision the authors select for it (the first of them with a HEAD
    /// on the file decides, as for the name).
    function file(Realm memory r, bytes32 place, bytes memory name, bytes32[] memory authors)
        internal
        view
        returns (bytes32 fileId, bytes32 revision)
    {
        IFilesPageReader.Row memory row = _present(r, place, name, authors);
        if (row.targetKind != TARGET_SUBJECT) revert E_EFS_NOT_A_FILE(row.position, row.target);
        if (row.headRecord == 0) revert E_EFS_NO_REVISION(row.target);
        return (row.target, row.headRecord);
    }

    /// The bytes of the file called `name` at `place`, at most `maxBytes` of them (the caller's bound on its own
    /// gas and memory: a longer file reverts `E_EFS_TOO_LONG` before any of it is read).
    function read(
        Realm memory r,
        bytes32 place,
        bytes memory name,
        bytes32[] memory authors,
        uint32 maxBytes
    ) internal view returns (bytes memory document) {
        (, bytes32 revision) = file(r, place, name, authors);
        return readRevision(r, revision, maxBytes);
    }

    /// The bytes of one revision record (`files-root/1` or `files-child/1`) whose bytes are in the record. No author
    /// is asked: a revision is the same bytes whoever points at it.
    function readRevision(Realm memory r, bytes32 revision, uint32 maxBytes)
        internal
        view
        returns (bytes memory document)
    {
        (Status st, RecordHeader memory h) = r.reads.recordHeader(r.ledger, revision);
        if (st != Status.PRESENT) revert E_EFS_READ(WHAT_HEADER, st);
        // files-root/1: file ‖ form ‖ bytes. files-child/1: parent ‖ file ‖ form ‖ bytes.
        uint32 start;
        if (h.typeId == r.rootType) start = 32;
        else if (h.typeId == r.childType) start = 64;
        else revert E_EFS_READ(WHAT_HEADER, Status.INVALID);
        if (h.length < start + 32) revert E_EFS_READ(WHAT_HEADER, Status.INVALID);
        uint32 length = h.length - start - 32;
        // a descriptor is one word, so a longer body is inline bytes: refuse them unread when they are too many
        if (length > 32 && length > maxBytes) revert E_EFS_TOO_LONG(revision, length, maxBytes);
        (st, document) = r.reads.bodySlice(r.ledger, revision, start, length + 32);
        if (st != Status.PRESENT || document.length != uint256(length) + 32) {
            revert E_EFS_READ(WHAT_BYTES, st);
        }
        uint256 form;
        assembly ("memory-safe") {
            form := mload(add(document, 32))
        }
        if (form != 0) revert E_EFS_NOT_INLINE(revision, form);
        if (length > maxBytes) revert E_EFS_TOO_LONG(revision, length, maxBytes);
        // drop the form word in place: the bytes start one word later, and that word now holds their length
        assembly ("memory-safe") {
            document := add(document, 32)
            mstore(document, length)
        }
    }

    // ---- a path of names -------------------------------------------------------------------------------------------

    /// The entry at the path `names` below `place` ("resolve a/b/c.txt" from `place`): every name but the last must
    /// be a folder entry, each looked up in the folder the name before it names, under the same list of authors; the
    /// last is returned as `entry` returns it. At most `maxNames` names (the caller's bound), else
    /// `E_EFS_TOO_DEEP`. A name on the way that is a file reverts `E_EFS_NOT_A_FOLDER`; one that is missing or
    /// hidden reverts as `entry` does. Shared places are not names: start below one by its id (`EfsTopics.pathId`).
    /// A record target on the way is followed as a folder without reading its Type (see `entry`). Each name is
    /// decided on its own by the list: a name that is a folder for the first author who has spoken about it and a
    /// file for a later one is a folder here.
    function resolvePath(
        Realm memory r,
        bytes32 place,
        bytes[] memory names,
        bytes32[] memory authors,
        uint256 maxNames
    ) internal view returns (bytes32 target, bool isFile) {
        bytes32 folder = _down(r, place, names, authors, maxNames);
        return entry(r, folder, names[names.length - 1], authors);
    }

    /// The bytes of the file at the path `names` below `place` (`resolvePath`, then `read` with `maxBytes`).
    function readPath(
        Realm memory r,
        bytes32 place,
        bytes[] memory names,
        bytes32[] memory authors,
        uint256 maxNames,
        uint32 maxBytes
    ) internal view returns (bytes memory document) {
        bytes32 folder = _down(r, place, names, authors, maxNames);
        return read(r, folder, names[names.length - 1], authors, maxBytes);
    }

    // ---- bytes kept in chunks, and bytes kept elsewhere -------------------------------------------------------------

    /// Where a revision's bytes are. `kind`: 0 in the revision record itself, 1 in on-chain chunks (a
    /// `files-content/1` descriptor of carrier 0 or 2), 2 nowhere on chain (a `files-content/1` descriptor of the
    /// remote carrier), 3 at a location outside the chain (a `files-external/1` record: its URI is `location`).
    /// `length` is the file's length in bytes; `sha256` and `cipher` are the descriptor's words (zero for kind 0;
    /// the sha256 of a chunked file is the author's claim, checked only by reading the whole file).
    struct Content {
        uint8 kind;
        bytes32 descriptor;
        uint256 length;
        bytes32 sha256;
        uint256 cipher;
    }

    uint8 internal constant CONTENT_INLINE = 0;
    uint8 internal constant CONTENT_CHUNKS = 1;
    uint8 internal constant CONTENT_REMOTE = 2;
    uint8 internal constant CONTENT_EXTERNAL = 3;

    /// Where the bytes of the revision record `revision` are, and their length and digest (`Content`). `t` is the
    /// Files Type ids (`content`, `external_` used here). Reverts `E_EFS_READ(WHAT_HEADER, INVALID)` for a record
    /// that is not a revision or a descriptor that breaks its layout.
    function content(Realm memory r, EfsFiles.Types memory t, bytes32 revision)
        internal
        view
        returns (Content memory c)
    {
        (, uint256 size, bytes32 d) = _revision(r, revision);
        if (d == 0) {
            c.length = size;
            return c;
        }
        (c,) = _descriptor(r, t, d);
    }

    /// The location (a URI, byte for byte) of a revision whose bytes are kept outside the chain (`files-external/1`),
    /// at most `maxBytes` of it (`E_EFS_TOO_LONG` otherwise). Reverts `E_EFS_NOT_EXTERNAL(revision)` for a revision
    /// whose bytes are on chain (in the record or in chunks) or kept remotely under a `files-content/1` descriptor.
    function location(Realm memory r, EfsFiles.Types memory t, bytes32 revision, uint32 maxBytes)
        internal
        view
        returns (bytes memory locator)
    {
        (,, bytes32 d) = _revision(r, revision);
        if (d == 0) revert E_EFS_NOT_EXTERNAL(revision);
        (bytes32 typeId,, uint32 len,, uint8 carrier) = ILedgerHot(r.ledger).recordHeader(d);
        if (typeId != t.external_ || typeId == 0) revert E_EFS_NOT_EXTERNAL(revision);
        if (carrier != 0) revert E_EFS_READ(WHAT_HEADER, Status.UNSUPPORTED);
        // word 1 is the version (read at the ledger: the carrier is inline), word 6 the locator's length
        if (uint256(ILedgerHot(r.ledger).bodyWord(d, 1)) != EXTERNAL_VERSION) {
            revert E_EFS_READ(WHAT_HEADER, Status.UNSUPPORTED);
        }
        uint256 n = uint256(_words(r, d, 6, 1)[0]);
        if (n == 0 || len <= 224 || n > len - 224) revert E_EFS_READ(WHAT_HEADER, Status.INVALID);
        if (n > maxBytes) revert E_EFS_TOO_LONG(revision, n, maxBytes);
        return _slice(r, d, 224, n);
    }

    /// `length` bytes of the revision record `revision` from byte `offset`, wherever on chain they are: in the
    /// record itself, or in the chunks of a `files-content/1` descriptor (one chunk, or a span tree descended by its
    /// lengths, as the web3 gateway does: docs/LARGE-FILES.md). `maxNodes` is the caller's bound on the record reads
    /// in the tree (record headers; a span's words are read with its header and not counted): each chunk the range
    /// touches costs, from the root down, one read for the root, one for every left child (to learn its length),
    /// and one more for every right child the path takes. So a chunk at depth `d` costs from `d + 1` (all left)
    /// to `2d + 1` (all right) reads; a canonical tree of `n` chunks has `d = ceil(log2(n))` (18 for 1 GiB).
    /// More reverts `E_EFS_TOO_MANY_NODES`. Every node's Type and length is checked against what its parent says
    /// it covers; a tree that breaks that reverts `E_EFS_READ(WHAT_BYTES, INVALID)` (the Types' rules make it
    /// impossible on chain). The chunks were verified at admission and a span's id commits to every chunk below
    /// it, so the bytes are the file's; the whole-file sha256 is not checked (a range cannot check it).
    /// Refusals: `E_EFS_RANGE` past the end, `E_EFS_OFF_CHAIN` for bytes kept outside the chain,
    /// `E_EFS_ENCRYPTED` for encrypted bytes.
    function readRange(
        Realm memory r,
        EfsFiles.Types memory t,
        bytes32 revision,
        uint256 offset,
        uint256 length,
        uint256 maxNodes
    ) internal view returns (bytes memory out) {
        (uint256 start, uint256 size, bytes32 d) = _revision(r, revision);
        if (d == 0) {
            _inRange(revision, offset, length, size);
            return _slice(r, revision, start + 32 + offset, length);
        }
        (Content memory c, bytes32[] memory head) = _descriptor(r, t, d);
        if (c.kind != CONTENT_CHUNKS) revert E_EFS_OFF_CHAIN(revision, d);
        if (c.cipher != 0) revert E_EFS_ENCRYPTED(revision, c.cipher);
        _inRange(revision, offset, length, c.length);
        out = new bytes(length);
        // head: [bytesRef (the tree's root), version, carrier, …]
        bool span = uint256(head[2]) == EfsFiles.CARRIER_SPAN;
        Walk memory w = Walk(r, t, revision, maxNodes, 0);
        for (uint256 at = offset; at < offset + length;) {
            (bytes32 chunk, uint256 base, uint256 chunkSize) =
                _locate(w, head[0], span, c.length, at);
            uint256 end = base + chunkSize;
            if (end > offset + length) end = offset + length;
            _copy(out, at - offset, _slice(r, chunk, 32 + at - base, end - at));
            at = end;
        }
    }

    // ---- a folder's entries ---------------------------------------------------------------------------------------

    /// One page of the entries at `place`, as the authors decide each name: files and folders with their names,
    /// every row an ENTRY (`rowKind` 1). A name the first author who has spoken about hides has no row (`lookupName`
    /// says E_EFS_HIDDEN for it); `exists` and `entry` give the same answer for every name listed here.
    /// A row the reader marks INVALID (`rowKind` 4: an entry that breaks a Files law the reader checks, such as a
    /// missing name record or a HEAD that is not a revision of the file) is skipped and counted in `skipped`, as
    /// `children` does; `entry` reverts `E_EFS_READ(WHAT_NAME, INVALID)` on the same name. An ALIAS row (`rowKind`
    /// 2, which generation 1 never produces) is skipped and counted the same way. On a Realm whose entries were all
    /// admitted under the Files laws nothing is skipped.
    /// `maxRows` bounds the rows the reader returns on this page, the skipped ones included (0: no row bound, the
    /// page then ends only at the end of the listing or when gas runs short), so a page may hold fewer rows than
    /// `maxRows` while the listing goes on. `next` is empty when the listing is done; otherwise pass it back as
    /// `continuation` for the following page (an empty `continuation` starts the listing). Reverts
    /// `E_EFS_NOT_WHOLE` when the index does not vouch for every author's list, so a finished listing is the folder,
    /// and `E_EFS_READ(WHAT_FOLDER, status)` when the reader refuses the page (BASIS_STALE for a continuation
    /// after a listed author's list changed).
    ///
    /// GAS: this call keeps nothing back. The reader examines one entry of one author's list at a time and stops
    /// only at `maxRows` rows or at the end, so the page costs as much as the entries it must pass to find its rows,
    /// and an entry that gives no row still costs its reads: an entry of a later author whose name an earlier author
    /// hides is read, together with what every earlier author says about that name, and gives nothing. Anyone in
    /// `authors` can make such entries (an early author by hiding names a later one uses, a late author by adding
    /// entries under names already hidden), so `maxRows = 1` does not bound the gas. When the gas this call is given
    /// runs out, it reverts with no continuation: with no reason, or with the reader's `E_FILES_READ` for the read
    /// that ran out. That is fine for an off-chain read with a node's gas limit and for a folder whose
    /// authors the caller trusts. A contract that lists a folder an author it does not control can write to, inside
    /// a transaction, should call `listWithin`, which stops in time and hands back where to go on.
    function list(
        Realm memory r,
        bytes32 place,
        bytes32[] memory authors,
        bytes memory continuation,
        uint32 maxRows
    )
        internal
        view
        returns (IFilesPageReader.Row[] memory rows, bytes memory next, uint256 skipped)
    {
        BasisCommit memory unpinned;
        IFilesPageReader.DirectoryPage memory page = r.pages
            .listDirectory(
                place,
                authors,
                IFilesPageReader.Query(ALL_FIELDS, 0, FOLDERS_AND_FILES),
                unpinned,
                continuation,
                maxRows,
                0
            );
        if (page.q.status != Status.PRESENT) revert E_EFS_READ(WHAT_FOLDER, page.q.status);
        if (!page.scopesComplete) revert E_EFS_NOT_WHOLE(place);
        if (page.scanStatus != SCAN_EXHAUSTED && page.next.length == 0) {
            revert E_EFS_READ(WHAT_FOLDER, Status.UNKNOWN);
        }
        rows = page.rows;
        uint256 n;
        for (uint256 i; i < rows.length; ++i) {
            if (rows[i].rowKind != ROW_ENTRY) continue;
            rows[n++] = rows[i];
        }
        skipped = rows.length - n;
        assembly ("memory-safe") {
            mstore(rows, n)
        }
        return (rows, page.next, skipped);
    }

    /// `list` for a caller with a gas budget: the same page, the same rows and the same checks, and the reader stops
    /// before the next thing it would read (a live entry, or a word of 256 places of an author's list) once
    /// `gasleft()` in the reader is below `gasReserve`.
    ///
    /// What comes back is one page and never the rest of the walk; there is no loop here. Read it this way:
    ///   - `done` true: the reader passed the last entry of the last author's list. `next` is empty. Only now do the
    ///     pages together say what the folder holds. The folder is empty only when every page had no row AND
    ///     `skipped` was 0 on every page: a row this function skips (one the reader marks as breaking a file law)
    ///     is counted in `skipped` and is not in `rows`, and it can be the only row a folder has. So add `skipped`
    ///     up across the pages before saying "empty".
    ///   - `done` false: there is more. `next` is not empty; pass it back as `continuation`, in this transaction or
    ///     a later one. `rows` MAY BE EMPTY on such a page: the reader moved past places that give no row (entries
    ///     behind another author's hidden name, places of a list that hold no entry any more, rows this function
    ///     skips) and ran short of gas before it found one. An empty page that is not `done` says nothing about the
    ///     folder.
    /// A page that is not `done`, has no row and passed no place at all reverts
    /// `E_EFS_READ(WHAT_FOLDER, LIMIT_EXCEEDED)`: the gas left for the reader was already below `gasReserve` at the
    /// first thing it would read, so calling again with the same gas would return the same continuation for ever.
    /// Every refusal of `list` is a refusal here, with the same error (the index not vouching for every author's
    /// list; a stale continuation), so an incomplete or refused read is never an empty page.
    ///
    /// `gasReserve` is a STOP THRESHOLD, counted inside the reader (which gets 63/64 of this call's gas): the reader
    /// tests it before each read and then does that read whatever it costs. It is not a promise of gas left when
    /// the call returns. It must cover, with room to spare:
    ///   1. one more read after the test passed. Either one word of a list (one storage read in the index's bitmap
    ///      store, about 5,700 gas cold, 7,900 for the first), or one entry: a handful of storage reads in the
    ///      index and the ledger (the head, the name record, and what each earlier author says about the name), all
    ///      cold the first time in a transaction, so it grows with the number of authors listed before the one who
    ///      holds the entry;
    ///   2. what the scan does between two tests besides the read: closing an author's list and opening the next;
    ///   3. returning the page: the reader ABI-encodes every row found so far and its continuation, and this function
    ///      decodes them and copies the kept rows (memory for a row is about ten words plus its name, three times);
    ///   4. whatever the caller does after this call returns, plus the 1/64 the EVM keeps back at each call.
    ///
    /// RELEASED STRETCHES (issues 32 and 53). A list only grows: an author who states entries and releases them
    /// leaves places that hold nothing, and the reader passes them a word of 256 at a time. The reader tests the
    /// reserve before every word, so a stretch of any length costs a page at most one word past the threshold, and
    /// a page that stops inside a stretch is an empty page that moved on (`rows` empty, not `done`). That holds for
    /// the reader this release deploys. A files page reader deployed before it tests the reserve only at a live
    /// entry and walks a whole stretch first: against such a reader, add the stretch (22 gas a released entry).
    ///
    /// `test/consumer/ListWithin.t.sol` measures an entry (item 1) on one folder, every account cold, on the Prague gas
    /// schedule, one run: an entry behind a hidden name cost about 83,000 gas with one author listed before its
    /// own and about 757,000 with 63, which is about 11,000 for each author in between. Take it as the size of the
    /// thing and measure your own list; a chain that prices cold reads higher costs more. Too small a reserve is
    /// not unsafe for the reader's answer: the call runs out of gas and reverts, as `list` does. `maxRows` is as in
    /// `list` and bounds item 3.
    function listWithin(
        Realm memory r,
        bytes32 place,
        bytes32[] memory authors,
        bytes memory continuation,
        uint32 maxRows,
        uint256 gasReserve
    )
        internal
        view
        returns (IFilesPageReader.Row[] memory rows, bytes memory next, uint256 skipped, bool done)
    {
        BasisCommit memory unpinned;
        IFilesPageReader.DirectoryPage memory page = r.pages
            .listDirectory(
                place,
                authors,
                IFilesPageReader.Query(ALL_FIELDS, 0, FOLDERS_AND_FILES),
                unpinned,
                continuation,
                maxRows,
                gasReserve
            );
        if (page.q.status != Status.PRESENT) revert E_EFS_READ(WHAT_FOLDER, page.q.status);
        if (!page.scopesComplete) revert E_EFS_NOT_WHOLE(place);
        done = page.scanStatus == SCAN_EXHAUSTED;
        // a reader that says it stopped early and gives no place to go on, or says it finished and gives one
        if (done != (page.next.length == 0)) revert E_EFS_READ(WHAT_FOLDER, Status.UNKNOWN);
        rows = page.rows;
        // not done, no row and no place passed: the same call would stop at the same place again
        if (!done && rows.length == 0 && page.scanned == 0) {
            revert E_EFS_READ(WHAT_FOLDER, Status.LIMIT_EXCEEDED);
        }
        uint256 n;
        for (uint256 i; i < rows.length; ++i) {
            if (rows[i].rowKind != ROW_ENTRY) continue;
            rows[n++] = rows[i];
        }
        skipped = rows.length - n;
        assembly ("memory-safe") {
            mstore(rows, n)
        }
        return (rows, page.next, skipped, done);
    }

    /// One page of the sub-folders the authors show at `parent` (`Place.ROOT` or a shared place): the folder list.
    /// A row is a sub-folder only when every check of docs/design/folder-marks.md section 5 holds:
    ///   1. the authors decide yes: the first author with a yes or a "not this" at the position says yes (the
    ///      Lens reader's listing under MASK_BEATS_FALLTHROUGH gives only such rows, and only BOUND heads);
    ///   2. the target is a record (kind 1) and equals the role;
    ///   3. the role is the parent's own child: at the root a `topic-word/1` record, elsewhere a `topic/1` record
    ///      whose word 0 is `parent` (its word 1 is a `topic-word/1` page by that Type's own rule, so it is not read);
    ///   4. the parent is a place: checked once, before any mark is read (`E_EFS_NOT_A_PLACE` for a home, a
    ///      `files-directory/1` record or anything else that is not the root, a `topic-word/1` or a `topic/1`
    ///      record).
    /// A row that fails 2 or 3 is skipped without an error and counted in `skipped`. On a Realm whose marks were
    /// all made under the laws (`FilesFinalValidator` codes 17 to 19) nothing is ever skipped; a Realm upgraded
    /// from an earlier release can hold older marks that fail. `t` is the Topics Type ids (`word`, `topic`; `text`
    /// unused): zero ids revert `E_EFS_NO_TYPES`.
    /// `budget` (1 to 256; the reader clamps a larger one) bounds the entries this page reads from the authors'
    /// own mark lists at `parent`, summed over the authors: every entry read counts, whether it becomes a row, is
    /// decided by a higher author, or is skipped here. So a page may hold fewer rows than `budget`, or none, while
    /// marks remain: `more` says the listing goes on; pass `next` back as `cursor` (an all-zero `cursor` starts it).
    /// Reverts `E_EFS_READ(WHAT_MARKS, status)` when the reader refuses (BASIS_STALE for a continuation after a
    /// listed author's marks at `parent` changed: start again) and `E_EFS_NOT_WHOLE` when the index does not vouch
    /// for every author's list. The order is each author's first statement, author by author.
    function children(
        Realm memory r,
        EfsTopics.Types memory t,
        bytes32 parent,
        bytes32[] memory authors,
        Cursor memory cursor,
        uint32 budget
    )
        internal
        view
        returns (SubFolder[] memory out, Cursor memory next, bool more, uint256 skipped)
    {
        _place(r, t, parent);
        Page memory page = _marks(r, parent, authors, cursor, budget);
        out = new SubFolder[](page.rows.length);
        uint256 n;
        for (uint256 i; i < page.rows.length; ++i) {
            Entry memory e = page.rows[i];
            if (
                e.selection.targetKind != TARGET_RECORD || e.selection.target != e.role
                    || !_childOf(r, t, parent, e.role)
            ) continue;
            out[n++] = SubFolder(
                e.role,
                e.selection.principalId,
                e.selection.strength,
                e.selection.strength & PINNED != 0
            );
        }
        skipped = page.rows.length - n;
        assembly ("memory-safe") {
            mstore(out, n)
        }
        return (out, page.next, page.scanStatus != SCAN_EXHAUSTED, skipped);
    }

    /// UNCHECKED: NOT the folder list. One page of the roles of the marks the authors decide yes at `parent`, as
    /// stated: none of checks 2 to 4 of `children` is made (`parent` is not checked to be a place, a row's target is
    /// not checked to be its role, nor the role to be `parent`'s child). `children` is the folder list. Kept for a
    /// caller that inspects marks as stated: on a Realm upgraded from an earlier release a row here may name a place
    /// that is no child of `parent`, or a mark whose target is not its role (`isChildMark` tells the rows apart, with
    /// the target the caller reads itself). `budget` counts entries read as in `children`; same paging and reverts,
    /// but never `E_EFS_NOT_A_PLACE` or `E_EFS_NO_TYPES`.
    function rawMarks(
        Realm memory r,
        bytes32 parent,
        bytes32[] memory authors,
        Cursor memory cursor,
        uint32 budget
    ) internal view returns (bytes32[] memory rows, Cursor memory next, bool more) {
        Page memory page = _marks(r, parent, authors, cursor, budget);
        rows = new bytes32[](page.rows.length);
        for (uint256 i; i < rows.length; ++i) {
            rows[i] = page.rows[i].role;
        }
        return (rows, page.next, page.scanStatus != SCAN_EXHAUSTED);
    }

    /// Checks 2 to 4 of `children` for one mark: its target is the record `role`, `role` is `parent`'s own child,
    /// and `parent` is a place. Reverts `E_EFS_NOT_A_PLACE` and `E_EFS_NO_TYPES` as `isChildOf`.
    function isChildMark(
        Realm memory r,
        EfsTopics.Types memory t,
        bytes32 parent,
        bytes32 role,
        bytes32 target,
        uint8 targetKind
    ) internal view returns (bool) {
        _place(r, t, parent);
        if (targetKind != TARGET_RECORD || target != role) return false;
        return _childOf(r, t, parent, role);
    }

    /// Is `child` the shared place one word below `parent` (by id): at the root a `topic-word/1` record, elsewhere a
    /// `topic/1` record whose word 0 is `parent`. Reverts `E_EFS_NOT_A_PLACE` when `parent` is not the root, a
    /// `topic-word/1` or a `topic/1` record, and `E_EFS_NO_TYPES` when `t.word` or `t.topic` is zero: neither is a
    /// "no" (a home or a folder has no shared place below it, and nothing could be checked without the ids).
    function isChildOf(Realm memory r, EfsTopics.Types memory t, bytes32 parent, bytes32 child)
        internal
        view
        returns (bool)
    {
        _place(r, t, parent);
        return _childOf(r, t, parent, child);
    }

    // ---- tags -----------------------------------------------------------------------------------------------------

    /// Does any author of the list tag `thing` with `topic` now? Every listed author's own statement is read; an
    /// author's "not this" counts for nothing here (it neither tags nor stops another author's tag).
    function taggedByAny(Realm memory r, bytes32 topic, bytes32 thing, bytes32[] memory authors)
        internal
        view
        returns (bool)
    {
        BasisCommit memory unpinned;
        (Qualified memory q, Selection[] memory live) =
            r.lens.resolveNoTiebreak(authors, Coordinate(Purpose.TAG, topic, thing), unpinned);
        if (q.status == Status.PRESENT || q.status == Status.CONFLICT) return live.length != 0;
        if (q.status == Status.ABSENT_PROVEN || q.status == Status.MASKED) return false;
        revert E_EFS_READ(WHAT_TAG, q.status);
    }

    /// Is `thing` tagged `topic` as the list decides it: the first author who has spoken tags it. That author's "not
    /// this" makes it false whatever a later author says.
    function tagged(Realm memory r, bytes32 topic, bytes32 thing, bytes32[] memory authors)
        internal
        view
        returns (bool)
    {
        BasisCommit memory unpinned;
        (Qualified memory q,) =
            r.lens.resolve(authors, Coordinate(Purpose.TAG, topic, thing), unpinned);
        if (q.status == Status.PRESENT) return true;
        if (q.status == Status.ABSENT_PROVEN || q.status == Status.MASKED) return false;
        revert E_EFS_READ(WHAT_TAG, q.status);
    }

    // ---- a statement under any purpose word ------------------------------------------------------------------------

    /// The statement at (purpose, subject, role) as the list decides it: the first author who has spoken. `found` is
    /// false when nobody of the list has, or when that author said "not this"; otherwise `author` is who spoke and
    /// `target` what they point at (`targetKind` 1 a record, 2 a created subject, 3 an address). Any purpose word,
    /// an app's own included: nothing has judged the statement, so the caller checks what the target is.
    function first(
        Realm memory r,
        bytes32 purpose,
        bytes32 subject,
        bytes32 role,
        bytes32[] memory authors
    ) internal view returns (bool found, bytes32 author, bytes32 target, uint8 targetKind) {
        BasisCommit memory unpinned;
        (Qualified memory q, Selection memory sel) =
            r.lens.resolve(authors, Coordinate(purpose, subject, role), unpinned);
        if (q.status == Status.PRESENT) return (true, sel.principalId, sel.target, sel.targetKind);
        if (q.status == Status.ABSENT_PROVEN || q.status == Status.MASKED) return (false, 0, 0, 0);
        revert E_EFS_READ(WHAT_STATEMENT, q.status);
    }

    // ---- an author's own statement (what a write needs to know first) ---------------------------------------------

    /// `author`'s own statement at `at` (purpose, subject, role): `state` 0 never made, 1 stands, 2 "not this", 3
    /// taken back; `revision` is the number the next write there must expect (`expected` of the `EfsFiles` and
    /// `EfsTopics` builders); `target` is what it points at while it stands. One call to the ledger, no reader.
    function own(Realm memory r, bytes32 author, Coordinate memory at)
        internal
        view
        returns (uint8 state, uint64 revision, bytes32 target)
    {
        (state, revision,,,,, target,) = ILedgerHot(r.ledger)
            .head(Keys.binding(author, Keys.position(at.purpose, at.subject, at.role)));
    }

    /// `own` for the entry called `name` at `place`.
    function ownEntry(Realm memory r, bytes32 author, bytes32 place, bytes memory name)
        internal
        view
        returns (uint8 state, uint64 revision, bytes32 target)
    {
        return own(r, author, Coordinate(Purpose.FOLDER, place, keccak256(name)));
    }

    // ---- private --------------------------------------------------------------------------------------------------

    /// One tree read's context: where, which Types, the bound and the reads so far.
    struct Walk {
        Realm r;
        EfsFiles.Types t;
        bytes32 revision;
        uint256 maxNodes;
        uint256 used;
    }

    /// The folder the last name of `names` sits in: every earlier name followed as a folder entry.
    function _down(
        Realm memory r,
        bytes32 place,
        bytes[] memory names,
        bytes32[] memory authors,
        uint256 maxNames
    ) private view returns (bytes32 folder) {
        uint256 n = names.length;
        if (n == 0 || n > maxNames) revert E_EFS_TOO_DEEP(n, maxNames);
        folder = place;
        for (uint256 i; i + 1 < n; ++i) {
            IFilesPageReader.Row memory row = _present(r, folder, names[i], authors);
            if (row.targetKind != TARGET_RECORD) {
                revert E_EFS_NOT_A_FOLDER(row.position, row.target);
            }
            folder = row.target;
        }
    }

    /// A revision record's layout: where its bytes start (after the file word, or the parent and file words) and
    /// how many there are inline, or the descriptor its one word names (form 1). Two hot reads, three for form 1.
    function _revision(Realm memory r, bytes32 revision)
        private
        view
        returns (uint256 start, uint256 size, bytes32 descriptor)
    {
        (bytes32 typeId,, uint32 len,, uint8 carrier) = ILedgerHot(r.ledger).recordHeader(revision);
        if (typeId == 0) revert E_EFS_READ(WHAT_HEADER, Status.ABSENT_PROVEN);
        // the body words below are read with `bodyWord`, which reads the inline carrier only
        if (carrier != 0) revert E_EFS_READ(WHAT_HEADER, Status.UNSUPPORTED);
        if (typeId == r.rootType) start = 32;
        else if (typeId == r.childType) start = 64;
        else revert E_EFS_READ(WHAT_HEADER, Status.INVALID);
        if (len < start + 32) revert E_EFS_READ(WHAT_HEADER, Status.INVALID);
        uint256 form = uint256(ILedgerHot(r.ledger).bodyWord(revision, start / 32));
        if (form == EfsFiles.FORM_INLINE) return (start, len - start - 32, 0);
        if (form != EfsFiles.FORM_CONTENT || len != start + 64) {
            revert E_EFS_NOT_INLINE(revision, form);
        }
        return (start, 0, ILedgerHot(r.ledger).bodyWord(revision, start / 32 + 1));
    }

    /// A descriptor record `d`'s `Content` and its first seven words (one read): `files-external/1` (kind 3) or
    /// `files-content/1` (kind 1 or 2 by its carrier). Anything else reverts `E_EFS_READ(WHAT_HEADER, INVALID)`. A
    /// version word this library does not read (other than 1 for `files-content/1`, 2 for `files-external/1`)
    /// reverts `E_EFS_READ(WHAT_HEADER, UNSUPPORTED)`: its other words may mean something else.
    function _descriptor(Realm memory r, EfsFiles.Types memory t, bytes32 d)
        private
        view
        returns (Content memory c, bytes32[] memory w)
    {
        (bytes32 typeId,, uint32 len,,) = ILedgerHot(r.ledger).recordHeader(d);
        c.descriptor = d;
        // the words are read through `r.reads`, which refuses a record whose carrier is not inline (UNSUPPORTED)
        bool ext = typeId == t.external_ && typeId != 0;
        if (!ext && (typeId != t.content || typeId == 0)) {
            revert E_EFS_READ(WHAT_HEADER, Status.INVALID);
        }
        if (ext ? len <= 224 : len < 320) revert E_EFS_READ(WHAT_HEADER, Status.INVALID);
        // [bytesRef, version, carrier, hashAlg, length, sha256, cipher | locatorLength]
        w = _words(r, d, 0, 7);
        if (uint256(w[1]) != (ext ? EXTERNAL_VERSION : CONTENT_VERSION)) {
            revert E_EFS_READ(WHAT_HEADER, Status.UNSUPPORTED);
        }
        c.length = uint256(w[4]);
        c.sha256 = w[5];
        if (ext) {
            c.kind = CONTENT_EXTERNAL;
            return (c, w);
        }
        uint256 carrier = uint256(w[2]);
        if (carrier > EfsFiles.CARRIER_SPAN) revert E_EFS_READ(WHAT_HEADER, Status.INVALID);
        c.kind = carrier == EfsFiles.CARRIER_REMOTE ? CONTENT_REMOTE : CONTENT_CHUNKS;
        c.cipher = uint256(w[6]);
    }

    function _inRange(bytes32 revision, uint256 offset, uint256 length, uint256 size) private pure {
        if (offset > size || length > size - offset) {
            revert E_EFS_RANGE(revision, offset, length, size);
        }
    }

    /// The chunk holding byte `offset` of the tree `node` (`size` bytes; a span root when `span`), its first byte's
    /// offset in the file and its length: down the span tree by the left child's length.
    function _locate(Walk memory w, bytes32 node, bool span, uint256 size, uint256 offset)
        private
        view
        returns (bytes32, uint256 base, uint256)
    {
        // the node's header; a left child's header, read to learn its length, is carried down when it is next
        (bytes32 typeId, uint32 len) = _node(w, node);
        for (bool top = true;; top = false) {
            if (typeId == w.t.bytes_ && !(top && span)) {
                if (len < 32 || len - 32 != size) revert E_EFS_READ(WHAT_BYTES, Status.INVALID);
                return (node, base, size);
            }
            if (typeId != w.t.span || len != 96 || (top && !span)) {
                revert E_EFS_READ(WHAT_BYTES, Status.INVALID);
            }
            bytes32[] memory lr = _words(w.r, node, 0, 3); // [left, right, length]
            if (uint256(lr[2]) != size) revert E_EFS_READ(WHAT_BYTES, Status.INVALID);
            (bytes32 lt, uint32 ll) = _node(w, lr[0]);
            uint256 left = _length(w, lr[0], lt, ll);
            if (left == 0 || left >= size) revert E_EFS_READ(WHAT_BYTES, Status.INVALID);
            if (offset < left) {
                (node, size, typeId, len) = (lr[0], left, lt, ll);
            } else {
                (node, offset, base, size) = (lr[1], offset - left, base + left, size - left);
                (typeId, len) = _node(w, node);
            }
        }
    }

    /// The payload length a tree child covers, from its header (and a span's length word); 0 when it is neither a
    /// chunk nor a span.
    function _length(Walk memory w, bytes32 child, bytes32 typeId, uint32 len)
        private
        view
        returns (uint256)
    {
        if (typeId == w.t.bytes_) return len < 32 ? 0 : len - 32;
        if (typeId == w.t.span && len == 96) return uint256(_words(w.r, child, 2, 1)[0]);
        return 0;
    }

    /// One counted record read of the tree.
    function _node(Walk memory w, bytes32 id) private view returns (bytes32 typeId, uint32 len) {
        if (++w.used > w.maxNodes) revert E_EFS_TOO_MANY_NODES(w.revision, w.maxNodes);
        (typeId,, len,,) = ILedgerHot(w.r.ledger).recordHeader(id);
        if (typeId == 0) revert E_EFS_READ(WHAT_BYTES, Status.INVALID);
    }

    function _words(Realm memory r, bytes32 id, uint256 from, uint256 count)
        private
        view
        returns (bytes32[] memory w)
    {
        Status st;
        (st, w) = r.reads.bodyWords(r.ledger, id, uint32(from), uint16(count));
        if (st != Status.PRESENT || w.length != count) revert E_EFS_READ(WHAT_BYTES, st);
    }

    function _slice(Realm memory r, bytes32 id, uint256 offset, uint256 length)
        private
        view
        returns (bytes memory out)
    {
        if (length == 0) return out;
        Status st;
        (st, out) = r.reads.bodySlice(r.ledger, id, uint32(offset), uint32(length));
        if (st != Status.PRESENT || out.length != length) revert E_EFS_READ(WHAT_BYTES, st);
    }

    /// Copies `src` into `dst` at byte `at` (which `src` fits in); the bytes of `dst` around it are kept.
    function _copy(bytes memory dst, uint256 at, bytes memory src) private pure {
        uint256 n = src.length;
        uint256 i;
        for (; i + 32 <= n; i += 32) {
            assembly ("memory-safe") {
                mstore(add(add(add(dst, 32), at), i), mload(add(add(src, 32), i)))
            }
        }
        if (i < n) {
            assembly ("memory-safe") {
                let p := add(add(add(dst, 32), at), i)
                let keep := sub(shl(mul(sub(32, sub(n, i)), 8), 1), 1)
                mstore(p, or(and(mload(add(add(src, 32), i)), not(keep)), and(mload(p), keep)))
            }
        }
    }

    /// Reverts unless `parent` is a place that holds folder marks: the root, a `topic-word/1` or a `topic/1` record
    /// (one hot read below the root), and unless the Topics Type ids are set.
    function _place(Realm memory r, EfsTopics.Types memory t, bytes32 parent) private view {
        if (t.word == 0 || t.topic == 0) revert E_EFS_NO_TYPES();
        if (parent == Place.ROOT) return;
        (bytes32 typeId,,,,) = ILedgerHot(r.ledger).recordHeader(parent);
        if (typeId != t.word && typeId != t.topic) revert E_EFS_NOT_A_PLACE(parent);
    }

    /// Check 3 of `children`, for a parent `_place` accepted.
    function _childOf(Realm memory r, EfsTopics.Types memory t, bytes32 parent, bytes32 child)
        private
        view
        returns (bool)
    {
        (bytes32 typeId,,,, uint8 carrier) = ILedgerHot(r.ledger).recordHeader(child);
        if (parent == Place.ROOT) return typeId == t.word;
        if (typeId != t.topic) return false;
        // word 0 is read with `bodyWord`, which reads the inline carrier only
        if (carrier != 0) revert E_EFS_READ(WHAT_HEADER, Status.UNSUPPORTED);
        return ILedgerHot(r.ledger).bodyWord(child, 0) == parent;
    }

    function _marks(
        Realm memory r,
        bytes32 parent,
        bytes32[] memory authors,
        Cursor memory cursor,
        uint32 budget
    ) private view returns (Page memory page) {
        BasisCommit memory unpinned;
        page =
            r.lens.list(authors, Purpose.CHILD_MARK, parent, cursor, budget, MASK_HIDES, unpinned);
        if (page.q.status != Status.PRESENT) revert E_EFS_READ(WHAT_MARKS, page.q.status);
        if (!page.scopesComplete) revert E_EFS_NOT_WHOLE(parent);
    }

    function _lookup(Realm memory r, bytes32 place, bytes memory name, bytes32[] memory authors)
        private
        view
        returns (Status st, IFilesPageReader.Row memory row)
    {
        BasisCommit memory unpinned;
        Qualified memory q;
        (q, row) = r.pages.lookupName(place, keccak256(name), authors, unpinned);
        st = q.status;
        if (st != Status.PRESENT && st != Status.ABSENT_PROVEN && st != Status.MASKED) {
            revert E_EFS_READ(WHAT_NAME, st);
        }
        if (row.rowKind == ROW_INVALID) revert E_EFS_READ(WHAT_NAME, Status.INVALID);
    }

    function _present(Realm memory r, bytes32 place, bytes memory name, bytes32[] memory authors)
        private
        view
        returns (IFilesPageReader.Row memory row)
    {
        Status st;
        (st, row) = _lookup(r, place, name, authors);
        if (st == Status.ABSENT_PROVEN) revert E_EFS_NO_ENTRY(row.position);
        if (st == Status.MASKED) revert E_EFS_HIDDEN(row.position);
    }
}
