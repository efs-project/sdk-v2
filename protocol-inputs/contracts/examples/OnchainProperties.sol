// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {Action, Native, Purpose} from "../src/interfaces/Actions.sol";
import {ILedger} from "../src/interfaces/ILedger.sol";
import {ILedgerReads} from "../src/interfaces/ILedgerReads.sol";
import {
    Cursor,
    Entry,
    IFilesPageReader,
    ILensReader,
    Selection
} from "../src/interfaces/Readers.sol";
import {EfsFiles} from "../src/lib/EfsFiles.sol";
import {EfsNative} from "../src/lib/EfsNative.sol";
import {EfsProperties} from "../src/lib/EfsProperties.sol";
import {EfsRead} from "../src/lib/EfsRead.sol";
import {EfsTopics} from "../src/lib/EfsTopics.sol";

/// @title PropertyKeeper — a contract that sets properties in EFS as itself
/// @notice Every write is one publication authored by this contract (its contract principal on the Realm,
///         `principal()`). It sets a display name (a label: a `text/1` record and the `label:<language>` property
///         that names it), an address-valued property and any other value on any subject (a shared place, a home, a
///         file), and can change each, say "not this" about it, or take it back. It also saves files, so it has a
///         file of its own to describe. No access control: it is an example of the calls, not an app.
/// @dev Before each write it reads its own statement at the position (`EfsProperties.own`) for the revision the
///      write must expect. It cannot write from its constructor (the ledger refuses a caller with no code yet).
contract PropertyKeeper {
    using EfsNative for ILedger;

    /// `save` writes a named entry only at this contract's home: a named entry at a shared place is data there,
    /// which the folder-mark rules answer with the walk and the cascade (`EfsFolders`), and this example does not.
    error NotMyHome(bytes32 place);

    ILedger public immutable LEDGER;
    bytes32 internal immutable ROOT_TYPE;
    bytes32 internal immutable CHILD_TYPE;
    bytes32 internal immutable DIRECTORY_TYPE;
    bytes32 internal immutable NAME_TYPE;
    bytes32 internal immutable WORD_TYPE;
    bytes32 internal immutable TOPIC_TYPE;
    bytes32 internal immutable TEXT_TYPE;
    uint256 internal made;

    constructor(ILedger ledger_, EfsFiles.Types memory files_, EfsTopics.Types memory topics_) {
        LEDGER = ledger_;
        ROOT_TYPE = files_.root;
        CHILD_TYPE = files_.child;
        DIRECTORY_TYPE = files_.directory;
        NAME_TYPE = files_.name;
        WORD_TYPE = topics_.word;
        TOPIC_TYPE = topics_.topic;
        TEXT_TYPE = topics_.text;
    }

    /// The author of everything this contract writes on this Realm.
    function principal() public view returns (bytes32) {
        return LEDGER.myPrincipal();
    }

    /// This contract's home: a place of its own that needs no registration.
    function home() public view returns (bytes32) {
        return bytes32(uint256(uint160(address(this))));
    }

    /// Save `document` as a new file called `name` at `place` (a file to describe). `place` must be this
    /// contract's home (`NotMyHome` otherwise).
    function save(bytes32 place, bytes calldata name, bytes calldata document)
        external
        returns (bytes32 file)
    {
        if (place != home()) revert NotMyHome(place);
        bytes32 me = principal();
        (, uint64 revision,) = EfsRead.ownEntry(_realm(), me, place, name);
        Action[] memory a;
        bytes[] memory b;
        (a, b, file,) =
            EfsFiles.createFile(_files(), me, place, bytes32(++made), name, document, true);
        a[a.length - 1].expectedRevision = revision;
        _send(a, b);
    }

    /// Set (or change) the display name of `subject` in `language`: publish the text, then name it.
    function setLabel(bytes32 subject, bytes calldata language, bytes calldata text)
        external
        returns (bytes32 textRecord)
    {
        (, uint64 revision,) =
            EfsProperties.own(_realm(), principal(), subject, EfsTopics.labelKey(language));
        Action[] memory a;
        bytes[] memory b;
        (a, b, textRecord) = EfsTopics.label(_topics(), subject, language, text, revision);
        _send(a, b);
    }

    /// Set (or change) the address-valued property `key` of `subject`.
    function setAddress(bytes32 subject, bytes calldata key, address value) external {
        bytes32 k = EfsTopics.propertyKey(key);
        (, uint64 revision,) = EfsProperties.own(_realm(), principal(), subject, k);
        _one(EfsProperties.setAddress(subject, k, value, revision));
    }

    /// Set (or change) the property `key` of `subject` to any value: a record, a created subject or an address word.
    function set(bytes32 subject, bytes calldata key, bytes32 value) external {
        bytes32 k = EfsTopics.propertyKey(key);
        (, uint64 revision,) = EfsProperties.own(_realm(), principal(), subject, k);
        _one(EfsTopics.property(subject, k, value, revision));
    }

    /// "Not this" about the key hash `key` at `subject`: hides it from every reader who ranks this contract first.
    function deny(bytes32 subject, bytes32 key) external {
        (, uint64 revision,) = EfsProperties.own(_realm(), principal(), subject, key);
        _one(EfsProperties.deny(subject, key, revision));
    }

    /// Take this contract's value (or "not this") for the key hash `key` at `subject` back.
    function release(bytes32 subject, bytes32 key) external {
        (, uint64 revision,) = EfsProperties.own(_realm(), principal(), subject, key);
        _one(EfsProperties.release(subject, key, revision));
    }

    function _one(Action memory x) private {
        Action[] memory a = new Action[](1);
        a[0] = x;
        _send(a, new bytes[](1));
    }

    function _send(Action[] memory a, bytes[] memory b) private {
        Native memory ctx = LEDGER.currentContext(a);
        EfsNative.execute(LEDGER, a, b, ctx);
    }

    function _files() private view returns (EfsFiles.Types memory t) {
        t.root = ROOT_TYPE;
        t.child = CHILD_TYPE;
        t.directory = DIRECTORY_TYPE;
        t.name = NAME_TYPE;
    }

    function _topics() private view returns (EfsTopics.Types memory t) {
        t.word = WORD_TYPE;
        t.topic = TOPIC_TYPE;
        t.text = TEXT_TYPE;
    }

    /// Reading its own statements needs the ledger only.
    function _realm() private view returns (EfsRead.Realm memory r) {
        r.ledger = address(LEDGER);
    }
}

/// @title PayoutBoard — a contract that acts on properties other authors set
/// @notice The list of authors is fixed at construction: it is who this contract trusts. For any subject it reads
///         the `payee` property (an address) and the English display name, as the list decides them now, and acts:
///         `pay` forwards the ether sent to the payee the property names, `remember` stores the display name's hash
///         and `sameName` compares it with the name now. A key nobody on the list has set, a key the first speaker
///         says "not this" about, a value of another kind and a name longer than `MAX_NAME` each revert with their
///         own error (`EfsProperties`): the contract never acts on a value it could not read.
contract PayoutBoard {
    error PayFailed(address payee);

    /// The longest display name this contract reads (a `text/1` holds at most 255 bytes).
    uint32 public constant MAX_NAME = 64;

    address internal immutable LEDGER;
    address internal immutable READS;
    address internal immutable LENS;
    bytes32 internal immutable TEXT_TYPE;
    /// `EfsTopics.propertyKey("payee")`.
    bytes32 public immutable PAYEE_KEY;
    bytes32[] internal authors;
    mapping(bytes32 subject => bytes32) public nameHash;
    mapping(address payee => uint256) public paid;

    event Paid(bytes32 indexed subject, address indexed payee, uint256 amount);
    event Named(bytes32 indexed subject, bytes name);

    constructor(EfsRead.Realm memory realm_, bytes32 textType_, bytes32[] memory authors_) {
        LEDGER = realm_.ledger;
        READS = address(realm_.reads);
        LENS = address(realm_.lens);
        TEXT_TYPE = textType_;
        PAYEE_KEY = EfsTopics.propertyKey("payee");
        authors = authors_;
    }

    /// Properties need the ledger, its read facet and the Lens reader; the Files page reader and the Files Types are
    /// not used.
    function _realm() private view returns (EfsRead.Realm memory) {
        return EfsRead.Realm(
            LEDGER, ILedgerReads(READS), IFilesPageReader(address(0)), ILensReader(LENS), 0, 0
        );
    }

    /// The payee of `subject`, as the list decides it now.
    function payee(bytes32 subject) public view returns (address) {
        return EfsProperties.addressOf(_realm(), subject, PAYEE_KEY, authors);
    }

    /// The English display name of `subject`.
    function nameOf(bytes32 subject) public view returns (bytes memory) {
        return EfsProperties.label(_realm(), TEXT_TYPE, subject, "en", authors, MAX_NAME);
    }

    /// Forwards the ether sent to the payee `subject`'s property names now.
    function pay(bytes32 subject) external payable returns (address to) {
        to = payee(subject);
        paid[to] += msg.value;
        emit Paid(subject, to, msg.value);
        (bool ok,) = to.call{value: msg.value}("");
        if (!ok) revert PayFailed(to);
    }

    /// Stores the hash of `subject`'s display name now.
    function remember(bytes32 subject) external returns (bytes memory name) {
        name = nameOf(subject);
        nameHash[subject] = keccak256(name);
        emit Named(subject, name);
    }

    /// Whether `subject`'s display name now is the one `remember` stored.
    function sameName(bytes32 subject) external view returns (bool) {
        return nameHash[subject] != 0 && keccak256(nameOf(subject)) == nameHash[subject];
    }

    /// Every listed author's payee of `subject` ("not this" counts for nothing here).
    function payees(bytes32 subject) external view returns (Selection[] memory) {
        return EfsProperties.anyOf(_realm(), subject, PAYEE_KEY, authors);
    }

    /// The first page of `subject`'s properties under the list (key hashes and values).
    function properties(bytes32 subject, uint32 budget)
        external
        view
        returns (Entry[] memory rows, bool more)
    {
        Cursor memory start;
        (rows,, more) = EfsProperties.list(_realm(), subject, authors, start, budget);
    }
}
