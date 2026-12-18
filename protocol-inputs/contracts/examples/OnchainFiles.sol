// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {Action, Coordinate, Native, Purpose} from "../src/interfaces/Actions.sol";
import {ILedger} from "../src/interfaces/ILedger.sol";
import {ILedgerHot} from "../src/interfaces/ILedgerHot.sol";
import {ILedgerReads} from "../src/interfaces/ILedgerReads.sol";
import {Cursor, IFilesPageReader, ILensReader} from "../src/interfaces/Readers.sol";
import {EfsFiles} from "../src/lib/EfsFiles.sol";
import {EfsFolders} from "../src/lib/EfsFolders.sol";
import {EfsNative} from "../src/lib/EfsNative.sol";
import {EfsRead} from "../src/lib/EfsRead.sol";
import {EfsTopics} from "../src/lib/EfsTopics.sol";

/// @title FilesKeeper — a contract that keeps files and folders in its own home only (never at a shared place)
/// @notice Every write is one publication authored by this contract (its contract principal on the Realm,
///         `principal()`), built with `EfsFiles` and `EfsTopics` and sent with `EfsNative`. Named entries (save,
///         make a folder, move, remove, hide) go only to its home (`home()`, its left-padded address) or to a folder
///         (a `files-directory/1` record): any other place reverts `NotHomeOrFolder` before anything is read or sent.
///         A named entry at a shared place is data there, and the folder-mark rules then ask for the walk on save
///         and, when the data goes, the cascade (docs/design/folder-marks.md section 7; `EfsFolders`); this example
///         does not do that work, so it does not write there. `test/consumer/OnchainFolders.t.sol` shows a contract
///         that does.
///         Shared places appear here in two ways only: `makePlace` (New folder, `EfsFolders.newFolder`: the
///         registrations, the walk's marks above and the pinned mark of the new place) and `tag`, whose yes is data
///         at the topic and so runs the walk (`EfsFolders.walk`) in the same publication. No access control: it is an
///         example of the calls, not an app.
/// @dev Before each write it reads its own statement at the position (`EfsRead.own`), because a write must expect
///      the revision the position has: 0 the first time, and whatever it is now after a rename, a removal or an
///      earlier save. It cannot write from its constructor (the ledger refuses a caller with no code yet,
///      `E_NATIVE_AMBIGUOUS`). A place is told apart by one hot read of the ledger: its record header's Type.
contract FilesKeeper {
    using EfsNative for ILedger;

    error NothingThere(bytes name);
    error NotMyFile(bytes name);
    /// `place` is neither this contract's home nor a `files-directory/1` record (a shared place, the root, or
    /// anything else): named entries are written only at the home and in folders.
    error NotHomeOrFolder(bytes32 place);
    /// A level above the place says "not this" in this contract's own name, so the walk leaves it hidden. This
    /// contract never says "not this" to a mark, so it is only reached after another contract with the same
    /// principal did.
    error PlaceHidden(bytes32 parent, bytes32 child);

    /// The deepest shared place this contract writes below (the caller's bound for the walk and New folder).
    uint256 internal constant MAX_LEVELS = 16;

    ILedger public immutable LEDGER;
    // The Type ids and the ledger are the same for the life of the Realm, so they are immutables: a write or a read
    // loads none of them from storage.
    bytes32 internal immutable ROOT_TYPE;
    bytes32 internal immutable CHILD_TYPE;
    bytes32 internal immutable DIRECTORY_TYPE;
    bytes32 internal immutable NAME_TYPE;
    bytes32 internal immutable WORD_TYPE;
    bytes32 internal immutable TOPIC_TYPE;
    uint256 internal made;

    constructor(ILedger ledger_, EfsFiles.Types memory files_, EfsTopics.Types memory topics_) {
        LEDGER = ledger_;
        ROOT_TYPE = files_.root;
        CHILD_TYPE = files_.child;
        DIRECTORY_TYPE = files_.directory;
        NAME_TYPE = files_.name;
        WORD_TYPE = topics_.word;
        TOPIC_TYPE = topics_.topic;
    }

    /// The author of everything this contract writes on this Realm.
    function principal() public view returns (bytes32) {
        return LEDGER.myPrincipal();
    }

    /// This contract's home: a place of its own that needs no registration.
    function home() public view returns (bytes32) {
        return bytes32(uint256(uint160(address(this))));
    }

    // ---- files and folders, at the home and in folders only -------------------------------------------------------

    /// Save `document` as the file called `name` at `place` (the home or a folder): a new file the first time, a new
    /// revision of this contract's file after that.
    function save(bytes32 place, bytes calldata name, bytes calldata document)
        external
        returns (bytes32 file)
    {
        _homeOrFolder(place);
        bytes32 me = principal();
        (uint8 state, uint64 revision, bytes32 target) = EfsRead.ownEntry(_realm(), me, place, name);
        Action[] memory a;
        bytes[] memory b;
        if (state == 1) {
            (uint8 headState, uint64 headRevision, bytes32 parent) =
                EfsRead.own(_realm(), me, Coordinate(Purpose.HEAD, target, 0));
            if (headState != 1) revert NotMyFile(name);
            (a, b,) = EfsFiles.edit(_files(), target, parent, document, headRevision);
            file = target;
        } else {
            (a, b, file,) =
                EfsFiles.createFile(_files(), me, place, bytes32(++made), name, document, true);
            // the name may have been removed or hidden here before: the entry expects that revision, not 0
            a[a.length - 1].expectedRevision = revision;
        }
        _send(a, b);
    }

    /// Make a folder called `name` inside `parent` (the home or a folder).
    function makeFolder(bytes32 parent, bytes calldata name) external returns (bytes32 directory) {
        _homeOrFolder(parent);
        bytes32 me = principal();
        (, uint64 revision,) = EfsRead.ownEntry(_realm(), me, parent, name);
        Action[] memory a;
        bytes[] memory b;
        (a, b, directory) = EfsFiles.createFolder(_files(), me, parent, bytes32(++made), name, true);
        a[a.length - 1].expectedRevision = revision;
        _send(a, b);
    }

    /// Rename (`from == to`) or move this contract's entry `oldName` at `from` to `newName` at `to`, in one
    /// publication. Both places are the home or a folder.
    function move(bytes32 from, bytes calldata oldName, bytes32 to, bytes calldata newName)
        external
    {
        _homeOrFolder(from);
        _homeOrFolder(to);
        bytes32 me = principal();
        (uint8 state, uint64 revision, bytes32 target) =
            EfsRead.ownEntry(_realm(), me, from, oldName);
        if (state != 1) revert NothingThere(oldName);
        (, uint64 revisionNew,) = EfsRead.ownEntry(_realm(), me, to, newName);
        (Action[] memory a, bytes[] memory b) =
            EfsFiles.move(_files(), target, from, oldName, revision, to, newName, revisionNew, true);
        _send(a, b);
    }

    /// Remove this contract's entry `name` at `place` (the home or a folder; another author's entry of that name
    /// shows through).
    function remove(bytes32 place, bytes calldata name) external {
        _homeOrFolder(place);
        (uint8 state, uint64 revision,) = EfsRead.ownEntry(_realm(), principal(), place, name);
        if (state != 1) revert NothingThere(name);
        (Action[] memory a, bytes[] memory b) = EfsFiles.remove(place, name, revision);
        _send(a, b);
    }

    /// Hide the name `name` at `place` (the home or a folder) from every reader who ranks this contract first.
    function hide(bytes32 place, bytes calldata name) external {
        _homeOrFolder(place);
        (, uint64 revision,) = EfsRead.ownEntry(_realm(), principal(), place, name);
        (Action[] memory a, bytes[] memory b) = EfsFiles.hide(place, name, revision);
        _send(a, b);
    }

    // ---- shared places and tags -----------------------------------------------------------------------------------

    /// New folder: the shared place `word` under the shared place `parent` (`Place.ROOT` for a top-level one), made
    /// on purpose, in one publication (`EfsFolders.newFolder`): the registrations the path is missing, a mark of
    /// every level above it that this contract does not show yet, and the new place's own mark, pinned. Sends
    /// nothing when all of that is there already.
    function makePlace(bytes32 parent, bytes calldata word) external returns (bytes32 child) {
        bytes[] memory words = new bytes[](1);
        words[0] = word;
        (Action[] memory a, bytes[] memory b, bytes32 place, EfsFolders.Hidden[] memory hidden) =
            EfsFolders.newFolder(_folders(), principal(), parent, words, MAX_LEVELS);
        _shown(hidden);
        // the place made and pinned before, with every level above it shown: nothing to say (the ledger refuses an
        // empty publication)
        if (a.length != 0) _send(a, b);
        return place;
    }

    /// Tag `thing` with `topic` (`yes`), or say "not this". A yes is data at `topic`: the walk's marks
    /// (`EfsFolders.walk`) go first in the same publication, so the topic and every level above it show in this
    /// contract's name. "Not this" is not data (it is not a yes), so it runs no walk. Neither runs the cascade:
    /// after a yes is turned into "not this", the walk's marks stay, and the topic shows in this contract's name
    /// with nothing of it there (`EfsFolders.cascade` takes them back; `test/consumer/OnchainFolders.t.sol`).
    function tag(bytes32 topic, bytes32 thing, bool yes) external {
        bytes32 me = principal();
        (, uint64 revision,) = EfsRead.own(_realm(), me, Coordinate(Purpose.TAG, topic, thing));
        Action[] memory one = new Action[](1);
        one[0] = yes
            ? EfsTopics.tag(topic, thing, revision, 0)
            : EfsTopics.deny(topic, thing, revision, 0);
        Action[] memory marks;
        if (yes) {
            EfsFolders.Hidden[] memory hidden;
            (marks, hidden) = EfsFolders.walk(_folders(), me, topic, MAX_LEVELS);
            _shown(hidden);
        }
        (Action[] memory a, bytes[] memory b) =
            EfsFiles.concat(marks, new bytes[](marks.length), one, new bytes[](1));
        _send(a, b);
    }

    function _send(Action[] memory a, bytes[] memory b) private {
        Native memory ctx = LEDGER.currentContext(a);
        EfsNative.execute(LEDGER, a, b, ctx);
    }

    /// The home, or a `files-directory/1` record (one hot read: its Type). Anything else reverts.
    function _homeOrFolder(bytes32 place) private view {
        if (place == home()) return;
        (bytes32 typeId,,,,) = ILedgerHot(address(LEDGER)).recordHeader(place);
        if (typeId == 0 || typeId != DIRECTORY_TYPE) revert NotHomeOrFolder(place);
    }

    function _shown(EfsFolders.Hidden[] memory hidden) private pure {
        if (hidden.length != 0) revert PlaceHidden(hidden[0].parent, hidden[0].child);
    }

    /// The four Files Types this contract writes (the others stay zero: it stores no large content).
    function _files() private view returns (EfsFiles.Types memory t) {
        t.root = ROOT_TYPE;
        t.child = CHILD_TYPE;
        t.directory = DIRECTORY_TYPE;
        t.name = NAME_TYPE;
    }

    /// The walk and New folder read the ledger only (raw heads and record headers): no reader is needed.
    function _folders() private view returns (EfsFolders.Places memory f) {
        f.ledger = address(LEDGER);
        f.wordType = WORD_TYPE;
        f.topicType = TOPIC_TYPE;
    }

    /// Reading its own statements needs the ledger only.
    function _realm() private view returns (EfsRead.Realm memory r) {
        r.ledger = address(LEDGER);
    }
}

/// @title ConfigUser — a contract that takes a value from a file other authors keep
/// @notice The list of authors is fixed at construction: it is who this contract trusts for the setting. `feeBps`
///         resolves the name under that list at the time of the call, reads the file's bytes and decodes one
///         number; `charge` uses it. A name nobody on the list has written, a hidden name, a folder, a file that is
///         too long or one whose bytes are not on the chain each revert with their own error (`EfsRead`): the
///         contract never runs on a value it could not read.
contract ConfigUser {
    error BadConfig(uint256 length);

    address internal immutable LEDGER;
    address internal immutable READS;
    address internal immutable PAGES;
    address internal immutable LENS;
    bytes32 internal immutable ROOT_TYPE;
    bytes32 internal immutable CHILD_TYPE;
    bytes32 internal immutable WORD_TYPE;
    bytes32 internal immutable TOPIC_TYPE;
    bytes32 public immutable PLACE;
    bytes32[] internal authors;
    bytes internal name;
    uint256 public collected;

    constructor(
        EfsRead.Realm memory realm_,
        EfsTopics.Types memory topics_,
        bytes32[] memory authors_,
        bytes32 place_,
        bytes memory name_
    ) {
        LEDGER = realm_.ledger;
        READS = address(realm_.reads);
        PAGES = address(realm_.pages);
        LENS = address(realm_.lens);
        ROOT_TYPE = realm_.rootType;
        CHILD_TYPE = realm_.childType;
        WORD_TYPE = topics_.word;
        TOPIC_TYPE = topics_.topic;
        authors = authors_;
        PLACE = place_;
        name = name_;
    }

    function _realm() private view returns (EfsRead.Realm memory) {
        return EfsRead.Realm(
            LEDGER,
            ILedgerReads(READS),
            IFilesPageReader(PAGES),
            ILensReader(LENS),
            ROOT_TYPE,
            CHILD_TYPE
        );
    }

    /// The fee, in hundredths of a percent, as the file says now.
    function feeBps() public view returns (uint256) {
        bytes memory document = EfsRead.read(_realm(), PLACE, name, authors, 32);
        if (document.length != 32) revert BadConfig(document.length);
        return abi.decode(document, (uint256));
    }

    /// Uses the value in a state change.
    function charge(uint256 amount) external returns (uint256 fee) {
        fee = amount * feeBps() / 10_000;
        collected += fee;
    }

    function has(bytes32 place, bytes calldata entryName) external view returns (bool) {
        return EfsRead.exists(_realm(), place, entryName, authors);
    }

    /// One page of the entries at `place`: at most `maxRows` rows from the reader, `skipped` of them dropped as
    /// breaking a Files law (`EfsRead.list`; none on a Realm whose entries were all admitted under the laws).
    function page(bytes32 place, bytes calldata continuation, uint32 maxRows)
        external
        view
        returns (IFilesPageReader.Row[] memory rows, bytes memory next, uint256 skipped)
    {
        return EfsRead.list(_realm(), place, authors, continuation, maxRows);
    }

    /// The sub-folders the authors show at `parent` (`Place.ROOT` or a shared place), first page: each a child of
    /// `parent` by id, whatever marks older than the laws say. Reverts `E_EFS_NOT_A_PLACE` for a home or a folder
    /// (no shared place is below either).
    function places(bytes32 parent, uint32 budget)
        external
        view
        returns (bytes32[] memory out, bool more)
    {
        Cursor memory start;
        EfsRead.SubFolder[] memory rows;
        (rows,, more,) = EfsRead.children(_realm(), _topics(), parent, authors, start, budget);
        out = new bytes32[](rows.length);
        for (uint256 i; i < rows.length; ++i) {
            out[i] = rows[i].place;
        }
    }

    function _topics() private view returns (EfsTopics.Types memory t) {
        t.word = WORD_TYPE;
        t.topic = TOPIC_TYPE;
    }

    function taggedByAny(bytes32 topic, bytes32 thing) external view returns (bool) {
        return EfsRead.taggedByAny(_realm(), topic, thing, authors);
    }

    function tagged(bytes32 topic, bytes32 thing) external view returns (bool) {
        return EfsRead.tagged(_realm(), topic, thing, authors);
    }
}
