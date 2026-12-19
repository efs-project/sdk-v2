// SPDX-License-Identifier: MIT
pragma solidity >=0.8.27 <0.9.0;

import {BindingIds} from "@efs/solidity/lib/BindingIds.sol";

/// @notice A consumer of @efs/solidity that derives a CUSTOM Type's two binding ids through the package's
///         BindingIds library, never a copied encoding. tools/solidity-consumers.mjs compiles it against the packed
///         tarball; the SDK's integration test runs it against the contracts' binding vectors.
///         The two ids are never interchangeable: a creator signs over the authorization id (it names the chain
///         and the registry), and the registry stores and returns the binding id (it names no chain).
contract BindingIdsCheck {
    /// What a creator signs over (`ITypeRegistry.bindingDigest` takes it).
    function authorizationId(
        bytes32 wrapperCodehash,
        uint256 chainId,
        address registry,
        bytes32 typeId,
        address custom,
        bytes32 customHash,
        uint256 customAbi,
        address key
    ) external pure returns (bytes32) {
        return BindingIds.authorizationId(
            wrapperCodehash, chainId, registry, typeId, custom, customHash, customAbi, key
        );
    }

    /// What the registry stores and `ITypeRegistry.binding` returns.
    function bindingId(
        bytes32 wrapperCodehash,
        address registry,
        bytes32 typeId,
        address custom,
        bytes32 customHash,
        uint256 customAbi,
        address key
    ) external pure returns (bytes32) {
        return BindingIds.bindingId(
            wrapperCodehash, registry, typeId, custom, customHash, customAbi, key
        );
    }
}
