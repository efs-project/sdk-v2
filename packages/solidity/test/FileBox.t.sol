// SPDX-License-Identifier: MIT
pragma solidity >=0.8.27 <0.9.0;

import {Test} from "forge-std/Test.sol";
import {ILedger} from "@efs/solidity/interfaces/ILedger.sol";
import {EfsFiles} from "@efs/solidity/lib/EfsFiles.sol";
import {Keys} from "@efs/solidity/lib/Keys.sol";
import {FileBox} from "../examples/FileBox.sol";

/// @notice Only the four hot getters `FileBox.load` reads, with values the test sets.
contract HotStub {
    struct H {
        uint8 state;
        uint64 revision;
        uint8 kind;
        bytes32 target;
    }

    bytes32 public realmOrigin = keccak256("stub-origin");
    mapping(bytes32 => H) internal heads;
    mapping(bytes32 => bytes32) internal types;
    mapping(bytes32 => bytes) internal bodies;

    function setHead(bytes32 key, uint8 state, uint8 kind, bytes32 target) external {
        heads[key] = H(state, 1, kind, target);
    }

    function setRecord(bytes32 id, bytes32 typeId, bytes calldata body) external {
        types[id] = typeId;
        bodies[id] = body;
    }

    function head(bytes32 key)
        external
        view
        returns (uint8, uint64, uint64, uint8, uint64, uint64, bytes32, uint16)
    {
        H memory h = heads[key];
        return (h.state, h.revision, 1, h.kind, 0, 1, h.target, 0);
    }

    function recordHeader(bytes32 id)
        external
        view
        returns (bytes32, uint64, uint32, uint64, uint8)
    {
        return (types[id], 1, uint32(bodies[id].length), 1, 1);
    }

    function bodyWord(bytes32 id, uint256 index) external view returns (bytes32 w) {
        bytes memory body = bodies[id];
        for (uint256 j; j < 32 && index * 32 + j < body.length; ++j) {
            w |= bytes32(body[index * 32 + j]) >> (j * 8);
        }
    }
}

/// @notice `FileBox.load`'s decoding against stubbed ledger reads: the revision header is skipped exactly for both
///         revision Types, at any length; a name that holds no file is not found; a folder, a large file and a
///         HEAD that names another file's record are refused. The write path and the round trip against the real
///         kernel are proven on a fixture chain by `packages/sdk/test/integration/solidity-filebox.test.ts`.
contract FileBoxTest is Test {
    bytes32 constant ROOT = keccak256("root-type");
    bytes32 constant CHILD = keccak256("child-type");
    bytes32 constant NAME = keccak256("name-type");
    bytes32 constant FILE = keccak256("file");
    bytes32 constant REV = keccak256("revision");

    HotStub stub;
    FileBox box;
    bytes32 me;

    function setUp() public {
        stub = new HotStub();
        box = new FileBox(ILedger(address(stub)), ROOT, CHILD, NAME);
        me = Keys.contractPrincipal(stub.realmOrigin(), address(box));
    }

    function _file(bytes memory name, bytes32 typeId, bytes memory body) internal {
        stub.setHead(Keys.binding(me, EfsFiles.folderPosition(box.home(), name)), 1, 2, FILE);
        stub.setHead(Keys.binding(me, EfsFiles.headPosition(FILE)), 1, 1, REV);
        stub.setRecord(REV, typeId, body);
    }

    function test_authorIsTheContractPrincipal() public view {
        assertEq(box.author(), me);
        assertEq(box.home(), bytes32(uint256(uint160(address(box)))));
    }

    function test_rootRevisionAtEveryLengthAroundAWord() public {
        for (uint256 n; n <= 65; ++n) {
            bytes memory doc = new bytes(n);
            for (uint256 i; i < n; ++i) {
                doc[i] = bytes1(uint8(i + 1));
            }
            _file("a.txt", ROOT, bytes.concat(abi.encode(FILE, uint256(0)), doc));
            (bool found, bytes memory got) = box.load("a.txt");
            assertTrue(found);
            assertEq(got, doc);
        }
    }

    function test_childRevisionSkipsThreeWords() public {
        bytes memory doc = "second revision";
        _file("a.txt", CHILD, bytes.concat(abi.encode(keccak256("parent"), FILE, uint256(0)), doc));
        (bool found, bytes memory got) = box.load("a.txt");
        assertTrue(found);
        assertEq(got, doc);
    }

    function test_aNameWithNoFileIsNotFound() public view {
        (bool found, bytes memory got) = box.load("missing.txt");
        assertFalse(found);
        assertEq(got.length, 0);
    }

    function test_aFolderIsNotAFile() public {
        // a FOLDER entry that targets a directory record (kind 1)
        stub.setHead(
            Keys.binding(me, EfsFiles.folderPosition(box.home(), "docs")), 1, 1, keccak256("dir")
        );
        (bool found,) = box.load("docs");
        assertFalse(found);
    }

    function test_aLargeFileIsRefused() public {
        _file("big.bin", ROOT, abi.encode(FILE, uint256(1), keccak256("descriptor")));
        vm.expectRevert(abi.encodeWithSelector(FileBox.NotInline.selector, REV));
        box.load("big.bin");
    }

    function test_aHeadOnAnotherFilesRecordIsRefused() public {
        _file("a.txt", ROOT, bytes.concat(abi.encode(keccak256("other"), uint256(0)), "x"));
        vm.expectRevert(abi.encodeWithSelector(FileBox.NotARevision.selector, REV));
        box.load("a.txt");
    }

    function test_aHeadOnAnotherTypeIsRefused() public {
        _file("a.txt", NAME, bytes.concat(abi.encode(FILE, uint256(0)), "x"));
        vm.expectRevert(abi.encodeWithSelector(FileBox.NotARevision.selector, REV));
        box.load("a.txt");
    }

    function test_aRevisionShorterThanItsHeaderIsRefused() public {
        _file("a.txt", CHILD, abi.encode(keccak256("parent"), FILE));
        vm.expectRevert(abi.encodeWithSelector(FileBox.NotARevision.selector, REV));
        box.load("a.txt");
    }

    function test_onlyTheOwnerSaves() public {
        vm.prank(address(0xB0B));
        vm.expectRevert(FileBox.NotOwner.selector);
        box.save("a.txt", "x");
    }
}
