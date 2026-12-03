// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title IWotsMerkleVerifier
/// @notice Stateless on-chain verifier interface for Winternitz One-Time Signatures (WOTS+, w=16, 67 chains)
///         authenticated inside a domain-separated binary Merkle tree.
interface IWotsMerkleVerifier {
    struct PQProof {
        uint32 leafIndex;
        bytes32 pubSeed;
        bytes32[67] wotsSig;
        bytes32[] siblings;
    }

    /// @notice Verify a compact packed WOTS+/Merkle proof:
    ///         `uint32BE(leafIndex)[4B] || pubSeed[32B] || wotsSig[67*32B = 2144B] || siblings[H*32B]`.
    function verifyCompact(
        bytes32 expectedRoot,
        bytes32 messageDigest,
        bytes calldata packedProof
    ) external pure returns (bool valid);

    /// @notice Verify an unpacked WOTS+ (w=16) signature and Merkle inclusion path against `expectedRoot`.
    function verify(
        bytes32 expectedRoot,
        bytes32 messageDigest,
        uint32 leafIndex,
        bytes32 pubSeed,
        bytes32[67] calldata wotsSig,
        bytes32[] calldata siblings
    ) external pure returns (bool valid);

    /// @notice Reconstruct the committed post-quantum root from a compact packed proof; returns `bytes32(0)` if malformed.
    function recoverRootCompact(
        bytes32 messageDigest,
        bytes calldata packedProof
    ) external pure returns (bytes32 computedRoot);
}
