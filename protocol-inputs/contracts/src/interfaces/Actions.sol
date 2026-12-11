// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

// @title Actions — the write-side types of the EFS consumer closure (design §5.1)
// @notice File-level declarations so every interface and library shares one definition. The
//         `Action` tuple is the nine-field shape the kernel admits; its per-kind zero-shape law is
//         enforced by the kernel (`E_SHAPE`), never by the encoder.

// Exact Type id (design §9.1). A distinct value type so a Type id is never passed as a key.
type TypeId is bytes32;
/// Per-principal scope key: keccak(DOM_SCOPE, principalId, purpose, subject) (design §5.11).
type ScopeKey is bytes32;
/// Posting-list key from `Keys.posting` (design §5.8); never a coverage scope.
type PostingKey is bytes32;
/// Index family id: keccak("efs/family/<name>/1") (design §10.2).
type FamilyId is bytes32;

/// One admission leaf. `bodyHashOrRecordId` is the body hash for PUBLISH and the record id for
/// REUSE/WITHDRAW-less kinds; `target` is the bound target for BIND, zero otherwise; `expectedRevision` is the
/// CAS value for bind kinds. `saltOrStrength` is the creator salt for CREATE (nonzero), the binding's unsigned
/// strength for BIND and UNBIND (0..`BindingNumber.MAX_STRENGTH`; a larger value is refused with
/// `E_SHAPE(leaf, 2)`, never truncated) and zero for every other kind, RELEASE included (design §6.4).
struct Action {
    uint8 kind;
    bytes32 typeId;
    bytes32 bodyHashOrRecordId;
    bytes32 purpose;
    bytes32 subject;
    bytes32 role;
    bytes32 target;
    uint64 expectedRevision;
    bytes32 saltOrStrength;
}

/// Native-lane context (design §5.1). `deadline` 0 = none (unix seconds). A zero expectation is
/// unbound; the SDK and `EfsNative` bind both expectations by default (design Q22).
struct Native {
    uint64 nonce;
    uint64 deadline;
    bytes32 expectedExecutionSet;
    bytes32 expectedAcceptanceProfile;
}

/// Signed-lane intent (design §5.1, §7). `author` is 0 or the recovered key for verifier profile 1
/// and the ERC-1271 wallet (required, bound to `principalId`) for profile 2. `authorityId` and
/// `authEpoch` are zero-enforced until capability b8.
struct Intent {
    bytes32 realmId;
    bytes32 realmOrigin;
    bytes32 executionSet;
    bytes32 principalId;
    address author;
    uint64 nonce;
    uint64 deadline;
    bytes32 acceptanceProfile;
    bytes32 indexObligations;
    bytes32 readSetHash;
    uint16 verifierProfile;
    bytes32 authorityId;
    uint64 authEpoch;
}

/// The guard a lane may carry (design §5.1): n principals × m positions, `expectedHeads` position-major
/// (n·m head snapshot hashes, `ILedgerCommitments.headSnapshotHash`). Decoded only by `LedgerIngress`;
/// n ≤ limits.maxReadSetPrincipals, m ≤ limits.maxReadSetPositions and n·m ≤ limits.maxReadCount.
struct ReadSet {
    bytes32[] principals;
    bytes32[] positions;
    bytes32[] expectedHeads;
}

/// A binding coordinate (design §5.7): the position preimage without the principal.
struct Coordinate {
    bytes32 purpose;
    bytes32 subject;
    bytes32 role;
}

/// Action kinds (design §4.3). 8 STAGE and 9 COMMIT are reserved behind capability b9; 10..15 reserved.
library ActionKind {
    uint8 internal constant PUBLISH = 1;
    uint8 internal constant REUSE = 2;
    uint8 internal constant BIND = 3;
    uint8 internal constant UNBIND = 4;
    uint8 internal constant CREATE = 5;
    uint8 internal constant WITHDRAW = 6;
    uint8 internal constant RELEASE = 7;
    uint8 internal constant STAGE_RESERVED = 8;
    uint8 internal constant COMMIT_RESERVED = 9;
}

/// The number every binding carries (design §6.4). A head stores an unsigned `strength`; its signed number is
/// derived, never stored: BOUND → `strength` (0..65,535), MASKED → `-1 - strength` (-1..-65,536), UNSET and
/// RELEASED → no number. A BIND states the number `strength`, an UNBIND `-1 - strength`, a RELEASE none, so an
/// action written before strengths existed keeps its meaning (a bind is 0, a mask is -1).
library BindingNumber {
    /// The largest strength a BIND or UNBIND may carry in `Action.saltOrStrength`.
    uint256 internal constant MAX_STRENGTH = 65_535;

    /// The signed number of a head in `state` (0 UNSET 1 BOUND 2 MASKED 3 RELEASED) with `strength`; `has` is
    /// false, and `number` 0, when the state carries none (UNSET, RELEASED or a reserved state).
    function numberOf(uint8 state, uint16 strength) internal pure returns (bool has, int32 number) {
        if (state == 1) return (true, int32(uint32(strength)));
        if (state == 2) return (true, -1 - int32(uint32(strength)));
    }
}

/// Realm capability bits (design §4.2). A clear bit means the corresponding input is refused with a
/// typed error even if the build could serve it.
library Capability {
    uint16 internal constant NATIVE_GUARD = 1 << 0;
    uint16 internal constant SIGNED_SECP256K1 = 1 << 1;
    uint16 internal constant ERC1271 = 1 << 2;
    uint16 internal constant P256_WEBAUTHN = 1 << 3;
    uint16 internal constant STATEFUL_RULES = 1 << 4;
    uint16 internal constant IMPORT = 1 << 5;
    uint16 internal constant CODE_BLOB_BODIES = 1 << 6;
    uint16 internal constant ROUTED_CONSENT = 1 << 7;
    uint16 internal constant KEL_AUTHORITY = 1 << 8;
    uint16 internal constant STAGED_PUBLICATION = 1 << 9;
}

/// The closure purposes: a file's HEAD, a directory's FOLDER entries (design §12.1), TAG, and the three statements
/// about things of design §12.5 (PROPERTY, SAME, BROADER). The kernel accepts any purpose; these are the named ones.
library Purpose {
    bytes32 internal constant HEAD = keccak256("efs/purpose/head/1");
    bytes32 internal constant FOLDER = keccak256("efs/purpose/folder/1");
    bytes32 internal constant TAG = keccak256("efs/purpose/tag/1");
    /// A single-valued fact about any subject (a topic, a home, a file, a folder): position (subject, key) → a value
    /// record, a file subject or an address; one value per author per key. The key is `EfsTopics.propertyKey` of an
    /// ASCII key string (`label:en`, `definition`, `moved-to`). No validator judges it (design §12.5).
    bytes32 internal constant PROPERTY = keccak256("efs/purpose/property/1");
    /// "Same as": position (topic, other topic) → the other topic (design §12.5 for how readers use it).
    bytes32 internal constant SAME = keccak256("efs/purpose/same/1");
    /// "Broader": position (topic, parent topic) → the parent topic (the optional booru-style parent).
    bytes32 internal constant BROADER = keccak256("efs/purpose/broader/1");
    /// A folder mark: position (parent place, role = child place) → the child place. "Show this sub-folder here",
    /// one per author per child (docs/design/folder-marks.md). The parent is the root or a registered topic, and
    /// the child is the parent's own child (`FilesFinalValidator` codes 17 to 19). Bit 0 of the number says the mark
    /// was made on purpose (a pin); every other bit is reserved, written zero and judged by no law.
    bytes32 internal constant CHILD_MARK = keccak256("efs/purpose/child-mark/1");
}

/// The places that are no record (docs/design/folder-marks.md §2).
library Place {
    /// The root, "/": the parent of every top-level place. A bare constant, the same on every chain and never
    /// registered: no record, no subject and no home has this id (its top 96 bits are not zero, so it is not
    /// address-shaped, and a record or subject id equal to it is a keccak-256 preimage). A place like any other
    /// for named entries (`FOLDER`), settings (`PROPERTY`) and folder marks (`CHILD_MARK`); never a topic, so it
    /// takes no tag and no `SAME` or `BROADER`.
    bytes32 internal constant ROOT = keccak256("efs/place/root/1");
}
