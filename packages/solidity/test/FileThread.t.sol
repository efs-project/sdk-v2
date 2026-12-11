// SPDX-License-Identifier: MIT
pragma solidity >=0.8.27 <0.9.0;

import {Test} from "forge-std/Test.sol";
import {EfsTopics} from "@efs/solidity/lib/EfsTopics.sol";
import {KeyVectors as V} from "./generated/KeyVectors.sol";

/// @notice A file's comment thread on chain: `EfsTopics.pathId(t, [bytes("talk"), the subject's lowercase hex])`
///         equals the SDK's `pathId(t, fileThread(subject))` for the same vector (packages/sdk/test/file-thread.test.ts
///         holds the same constants). EfsTopics has no lowercase-hex helper, so `hexWord` here is the one a contract
///         needs.
contract FileThreadTest is Test {
    /// The Topics Type ids of the contracts' topics.json vectors.
    bytes32 internal constant WORD =
        0xe742938125784d985d5eab20872be5045976e9fc0807804f173ece59a3fb3859;
    bytes32 internal constant TOPIC =
        0x275a99cc5a7334c2ffd88257784015ec18f18ec8ffcd6b3e12233e5e3f67bfde;
    bytes32 internal constant TEXT =
        0x0b71fa4391f889f8a5c5b80499ad7b3921ec96111ed99aa0d60410a3bdb26a06;
    /// The SDK's thread id for V.OUT_subjectId under those Types.
    bytes32 internal constant THREAD =
        0x00e43a11723baca6ac8097935e93dfdcbef6559d00a8d55207fe1c3a97ed3fd9;

    /// "0x" and the 64 lowercase hex digits of `id`: 66 ASCII bytes, the only spelling the word grammar admits.
    function hexWord(bytes32 id) internal pure returns (bytes memory w) {
        bytes16 digits = "0123456789abcdef";
        w = new bytes(66);
        w[0] = "0";
        w[1] = "x";
        for (uint256 i = 0; i < 32; ++i) {
            uint8 b = uint8(id[i]);
            w[2 + 2 * i] = digits[b >> 4];
            w[3 + 2 * i] = digits[b & 0x0f];
        }
    }

    function test_threadIdMatchesTheSdk() public pure {
        assertEq(
            V.OUT_subjectId, 0xadb6eaa0e491939e365e25da8ecb4b5306dc9e8d6e12e7332241de1f1c035df1
        );
        bytes[] memory words = new bytes[](2);
        words[0] = bytes("talk");
        words[1] = hexWord(V.OUT_subjectId);
        assertEq(
            words[1], bytes("0xadb6eaa0e491939e365e25da8ecb4b5306dc9e8d6e12e7332241de1f1c035df1")
        );
        EfsTopics.Types memory t = EfsTopics.Types({word: WORD, topic: TOPIC, text: TEXT});
        assertEq(EfsTopics.pathId(t, words), THREAD);
    }
}
