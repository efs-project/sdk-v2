// SPDX-License-Identifier: MIT
pragma solidity >=0.8.27 <0.9.0;

import {Action} from "@efs/solidity/interfaces/Actions.sol";
import {ILedger} from "@efs/solidity/interfaces/ILedger.sol";
import {ILedgerHot} from "@efs/solidity/interfaces/ILedgerHot.sol";
import {EfsFiles} from "@efs/solidity/lib/EfsFiles.sol";
import {EfsNative} from "@efs/solidity/lib/EfsNative.sol";
import {Keys} from "@efs/solidity/lib/Keys.sol";

/// @title FileBox — a contract that saves a file to EFS and loads it back, on chain
/// @notice The files live in this contract's own home (its address as a place) and their author is this contract:
///         the ledger records `Keys.principalFor(address(this), realmOrigin)`, never the account that called `save`.
///         Any EFS reader sees them at the path `/<this address>/<name>` under a Lens that holds that principal
///         (the TypeScript SDK: `readPath(efs, [name], { from: { kind: "home", address }, lens })`).
///
///         `save` writes one publication: a new file (CREATE, the first revision, the name record when it is new,
///         the HEAD bind and the FOLDER bind) the first time a name is used, and an edit (the next revision and the
///         HEAD bind, under the head's current revision) after that.
///         `load` reads the same file back through the ledger's own getters (`ILedgerHot.head`, `recordHeader`,
///         `bodyWord`): this contract's FOLDER head at (home, name) → the file, the file's HEAD → the revision
///         record → its body after the revision header. That is an exact read of one author's own state, not a
///         Lens walk; reading what other authors filed is the readers' job (`IFilesPageReader.lookupName`).
///         Inline files only: a revision that names a descriptor (a large file, `files-content/1`) is refused.
/// @dev An example, compiled by the package's Foundry build and run against a real fixture chain by the SDK's
///      integration test (`packages/sdk/test/integration/solidity-filebox.test.ts`). The Type ids come from the
///      deployment document (`typeIds`); they are the same on every Realm for one declaration key.
contract FileBox {
    /// Head states and target kinds of `ILedgerHot.head`.
    uint8 internal constant BOUND = 1;
    uint8 internal constant TARGET_RECORD = 1;
    uint8 internal constant TARGET_SUBJECT = 2;

    ILedger public immutable ledger;
    /// `files-root/1`, `files-child/1` and `files-name/3`: the three Types an inline save uses.
    bytes32 public immutable rootType;
    bytes32 public immutable childType;
    bytes32 public immutable nameType;
    /// The only account that may save (the ledger still records this contract as the author).
    address public immutable owner;
    /// Files this box has created; the next one's CREATE salt is `created + 1`.
    uint256 public created;

    event Saved(bytes name, bytes32 indexed file, bytes32 indexed revision, uint64 publication);

    error NotOwner();
    /// `name` is held here by something other than one of this box's files (a folder, or a removed entry).
    error NotAFile(bytes name);
    /// The revision names a descriptor (a large file); reading one on chain waits for the read half.
    error NotInline(bytes32 revision);
    /// The HEAD points at a record that is not a revision of the file (a breach of the reader-side HEAD law).
    error NotARevision(bytes32 revision);

    constructor(ILedger ledger_, bytes32 rootType_, bytes32 childType_, bytes32 nameType_) {
        ledger = ledger_;
        rootType = rootType_;
        childType = childType_;
        nameType = nameType_;
        owner = msg.sender;
    }

    /// This contract's home: its address as a left-padded word (a place anyone can file into).
    function home() public view returns (bytes32) {
        return bytes32(uint256(uint160(address(this))));
    }

    /// The principal every save is authored by.
    function author() public view returns (bytes32) {
        return EfsNative.myPrincipal(ledger);
    }

    /// Save `data` as the file `name` in this contract's home: create it the first time, edit it afterwards.
    function save(bytes calldata name, bytes calldata data)
        external
        returns (bytes32 file, bytes32 revision)
    {
        if (msg.sender != owner) revert NotOwner();
        Action[] memory a;
        bytes[] memory b;
        (a, b, file, revision) = _plan(name, data);
        emit Saved(name, file, revision, _send(a, b));
    }

    /// The publication `save` sends: a new file when this box holds nothing at `name`, else an edit of its file.
    function _plan(bytes calldata name, bytes calldata data)
        private
        returns (Action[] memory a, bytes[] memory b, bytes32 file, bytes32 revision)
    {
        bytes32 me = author();
        (uint8 state,, uint8 kind, bytes32 target) =
            _head(me, EfsFiles.folderPosition(home(), name));
        if (state == 0) return _create(me, name, data);
        if (state != BOUND || kind != TARGET_SUBJECT) revert NotAFile(name);
        (a, b, revision) = _edit(me, target, name, data);
        file = target;
    }

    /// One publication as this contract: the next nonce, bound to the live execution set and acceptance profile.
    function _send(Action[] memory a, bytes[] memory b) private returns (uint64 publication) {
        ILedger l = ledger;
        (publication,) =
            EfsNative.batch(l, EfsNative.nextNonce(l), EfsNative.currentBind(l, a), a, b);
    }

    /// A new file: CREATE, the first revision, the name record unless any author already published it, HEAD and
    /// FOLDER binds.
    function _create(bytes32 me, bytes calldata name, bytes calldata data)
        private
        returns (Action[] memory, bytes[] memory, bytes32, bytes32)
    {
        (, uint64 nameAdmitted,,,) =
            ILedgerHot(address(ledger)).recordHeader(EfsFiles.nameRecord(nameType, keccak256(name)));
        return EfsFiles.createFile(
            _types(), me, home(), bytes32(++created), name, data, nameAdmitted == 0
        );
    }

    /// The next revision of `file`, bound under its HEAD's current revision.
    function _edit(bytes32 me, bytes32 file, bytes calldata name, bytes calldata data)
        private
        view
        returns (Action[] memory a, bytes[] memory b, bytes32 revision)
    {
        (uint8 state, uint64 headRevision,, bytes32 current) =
            _head(me, EfsFiles.headPosition(file));
        if (state != BOUND) revert NotAFile(name);
        return EfsFiles.edit(_types(), file, current, data, headRevision);
    }

    function _types() private view returns (EfsFiles.Types memory t) {
        t.root = rootType;
        t.child = childType;
        t.name = nameType;
    }

    /// The bytes of this box's file `name` at its current revision; `found` is false when the name holds no file.
    function load(bytes calldata name) external view returns (bool found, bytes memory data) {
        bytes32 me = author();
        (uint8 state,, uint8 kind, bytes32 file) = _head(me, EfsFiles.folderPosition(home(), name));
        if (state != BOUND || kind != TARGET_SUBJECT) return (false, "");
        bytes32 revision;
        (state,, kind, revision) = _head(me, EfsFiles.headPosition(file));
        if (state != BOUND || kind != TARGET_RECORD) return (false, "");
        return (true, _document(file, revision));
    }

    /// A revision's document: `files-root/1` is `file ‖ form ‖ document`, `files-child/1` is
    /// `parent ‖ file ‖ form ‖ document`, each header word 32 bytes; form 0 is inline.
    function _document(bytes32 file, bytes32 revision) private view returns (bytes memory doc) {
        ILedgerHot h = ILedgerHot(address(ledger));
        (bytes32 typeId,, uint32 length,,) = h.recordHeader(revision);
        uint256 skip;
        if (typeId == rootType) skip = 2;
        else if (typeId == childType) skip = 3;
        else revert NotARevision(revision);
        if (length < skip * 32 || h.bodyWord(revision, skip - 2) != file) {
            revert NotARevision(revision);
        }
        if (h.bodyWord(revision, skip - 1) != bytes32(EfsFiles.FORM_INLINE)) {
            revert NotInline(revision);
        }
        uint256 n = length - skip * 32;
        doc = new bytes(n);
        // Whole words; the ledger zero-pads the last one, and the copy never writes past doc's own words.
        for (uint256 i; i * 32 < n; ++i) {
            bytes32 w = h.bodyWord(revision, skip + i);
            assembly ("memory-safe") {
                mstore(add(add(doc, 32), mul(i, 32)), w)
            }
        }
    }

    /// This principal's head at `position`: (state, revision, target kind, target).
    function _head(bytes32 principal, bytes32 position)
        private
        view
        returns (uint8 state, uint64 revision, uint8 kind, bytes32 target)
    {
        (state, revision,, kind,,, target,) =
            ILedgerHot(address(ledger)).head(Keys.binding(principal, position));
    }
}
