// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IWotsMerkleVerifier} from "../interfaces/IWotsMerkleVerifier.sol";

/// @title PQVerificationLib
/// @notice Compact Frontier/Shanghai-compatible helper for extracting `leafIndex` and invoking
///         `IWotsMerkleVerifier.verifyCompact` with a single `calldatacopy` (zero Cancun opcodes).
library PQVerificationLib {
    bytes4 private constant VERIFY_COMPACT_SELECTOR = IWotsMerkleVerifier.verifyCompact.selector;
    uint256 private constant MIN_PACKED_LEN = 2212; // 4 (leafIndex) + 32 (pubSeed) + 2144 (wotsSig) + 32 (min 1 sibling)
    uint256 private constant MAX_PACKED_LEN = 2692; // 2180 + 16 * 32

    error MalformedPQProof(uint256 length);

    function extractLeafIndex(bytes calldata packedProof) internal pure returns (uint32 leafIndex) {
        uint256 len = packedProof.length;
        if (len < MIN_PACKED_LEN || len > MAX_PACKED_LEN || ((len - 2180) & 31) != 0) {
            revert MalformedPQProof(len);
        }
        assembly ("memory-safe") {
            leafIndex := shr(224, calldataload(packedProof.offset))
        }
    }

    function verifyCompactProof(
        address verifier,
        bytes32 expectedRoot,
        bytes32 messageDigest,
        bytes calldata packedProof
    ) internal pure returns (bool ok) {
        return IWotsMerkleVerifier(verifier).verifyCompact(expectedRoot, messageDigest, packedProof);
    }
}
