// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {ScopeKey} from "./Actions.sol";
import {Effect, Readiness} from "./Index.sol";

/// @title IRealmIndex — the index generation's callback and build surface (design §5.11, §10)
/// @notice The idle-gated entry points run in the generation's own code. The delegate shape of `IndexBuild`
///         (a codehash-pinned DELEGATECALL target) is withdrawn (design §10.6, 2026-11-25): activation's plain-runtime
///         scan refuses any DELEGATECALL in an index. Generation 1's `buildUnits`
///         moves the frontier of a generation that carries every store it names (a re-pin) and walks history into the
///         fresh stores of one that does not; `backfill` refuses. A later generation builds its own later families
///         from history before attachment (docs INDEX-BUILD).
interface IRealmIndex {
    /// Prefix; CALL from ledger context; msg.sender == ledger.
    function onAdmission(uint64 publication, Effect[] calldata effects, bytes32[] calldata refs)
        external
        returns (bytes4);

    /// Final; STATICCALL; exact selector ack.
    function afterPublication(
        uint64 publication,
        Effect[] calldata effects,
        bytes32[] calldata refs
    ) external view returns (bytes4);

    function replayReadiness() external view returns (Readiness memory);

    /// Permissionless and idle-gated. Moves the build and returns its frontier, the last admission of the last
    /// publication folded whole: with no fresh store, straight to `counts()` once every carried family is the live
    /// index's; with a fresh store, by walking history in order into the fresh stores only, for at most `maxUnits`
    /// units: one per leaf and one per ancestor level of a tag's topic walk. A call may stop inside a publication
    /// (`progress()` is then `gapped`); the next one goes on from there, whoever sends it. `E_BUILD(6)` for a budget of
    /// 0 with a publication pending. This is build profile `efs/index-build/2` (`IndexProfiles.BUILD`); profile 1 was
    /// `build(bytes32,uint16)` and `replayNextPublication(uint16)`, whose budgets counted whole publications.
    function buildUnits(uint32 maxUnits) external returns (uint64 through);

    /// BITMAP families; pre-declaration scopes only; this generation must be ledger.index().
    function backfill(bytes32 familyId, ScopeKey scope, uint64 expectedThrough, uint16 maxEntries)
        external
        returns (uint64 through);
}
