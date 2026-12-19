// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

/// @title BindingIds — the two ids of a CUSTOM (grade 2) Type's binding (design §9.3)
/// @notice A binding says which predicate instance serves a described Type in one registry. Two different ids
///         name it, and they must not be confused:
///
///         - `authorizationId`: what the creator SIGNS (the input of `TypeRegistry.bindingDigest`). It names the
///           chain id and the registry address, so the consent is for one registry on one chain. The registry
///           checks the signature once, at the Type's first registration, and only while `block.chainid` is the
///           Realm's accepted chain id.
///         - `bindingId`: what the registry STORES (`binding(typeId).bindingId`, `TypeInfo.bindingId`) and what
///           `DescribedTypeRule` recomputes at every acceptance. It has no chain id in it, so a Type registered
///           before the Realm accepts another chain id (design §8.9) keeps working after, with nothing from its
///           creator. It describes the binding. It is not consent, not a deployment identifier and not proof of
///           history: two registries at the same address on different chains store the same `bindingId` for the
///           same Type, predicate and key, and only the signature that named the chain made each row.
///
///         The registry and the wrapper both derive the stored id here, so the two cannot drift.
///         This file is in the consumer closure (`src/lib/`, the pragma floor): a consumer imports the same two
///         functions, so nobody copies either encoding by hand.
library BindingIds {
    /// The preimage domain of what a creator signs: the encoding of design §9.3, unchanged.
    bytes32 internal constant AUTHORIZATION_DOMAIN = keccak256("efs/described-binding/1");
    /// The preimage domain of the stored id: distinct, so neither id can stand in for the other.
    bytes32 internal constant BINDING_ID_DOMAIN = keccak256("efs/described-binding-id/1");

    /// What the creator signs for `chainId` and `registry` (through `TypeRegistry.bindingDigest`).
    function authorizationId(
        bytes32 wrapperCodehash,
        uint256 chainId,
        address registry,
        bytes32 typeId,
        address custom,
        bytes32 customHash,
        uint256 customAbi,
        address key
    ) internal pure returns (bytes32) {
        return keccak256(
            abi.encode(
                AUTHORIZATION_DOMAIN,
                wrapperCodehash,
                chainId,
                registry,
                typeId,
                custom,
                customHash,
                customAbi,
                key
            )
        );
    }

    /// What the registry stores and the wrapper recomputes: the same facts without the chain id.
    function bindingId(
        bytes32 wrapperCodehash,
        address registry,
        bytes32 typeId,
        address custom,
        bytes32 customHash,
        uint256 customAbi,
        address key
    ) internal pure returns (bytes32) {
        return keccak256(
            abi.encode(
                BINDING_ID_DOMAIN,
                wrapperCodehash,
                registry,
                typeId,
                custom,
                customHash,
                customAbi,
                key
            )
        );
    }
}
