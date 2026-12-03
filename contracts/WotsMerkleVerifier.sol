// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IWotsMerkleVerifier} from "./interfaces/IWotsMerkleVerifier.sol";

/// @title WotsMerkleVerifier
/// @notice Pure on-chain verifier for Winternitz One-Time Signatures (WOTS+, w = 16, 67 chains) inside a
///         domain-separated binary Merkle tree using Keccak-256 (Shanghai EVM compatible — zero Cancun opcodes).
/// @dev Packed proof byte layout (`2,180 + 32 * H` bytes, `1 <= H <= 16`):
///      - `[0..3]`      : `uint32BE(leafIndex)` (4 bytes)
///      - `[4..35]`     : `bytes32 pubSeed` (32 bytes)
///      - `[36..2179]`  : `bytes32[67] wotsSig` (2,144 bytes: 64 message chains + 3 base-16 checksum chains)
///      - `[2180..end]` : `bytes32[H] siblings` (`32 * H` bytes, leaf-to-root order)
contract WotsMerkleVerifier is IWotsMerkleVerifier {
    uint256 public constant WOTS_CHAINS = 67;
    uint256 public constant MAX_TREE_HEIGHT = 16;
    uint256 public constant PACKED_HEADER_AND_SIG_BYTES = 2180; // 4 + 32 + 67 * 32

    /// @inheritdoc IWotsMerkleVerifier
    function verifyCompact(
        bytes32 expectedRoot,
        bytes32 messageDigest,
        bytes calldata packedProof
    ) external pure override returns (bool valid) {
        if (expectedRoot == bytes32(0)) {
            return false;
        }
        bytes32 computed = _recoverFromCompact(messageDigest, packedProof);
        return computed != bytes32(0) && computed == expectedRoot;
    }

    /// @inheritdoc IWotsMerkleVerifier
    function recoverRootCompact(
        bytes32 messageDigest,
        bytes calldata packedProof
    ) external pure override returns (bytes32 computedRoot) {
        return _recoverFromCompact(messageDigest, packedProof);
    }

    /// @inheritdoc IWotsMerkleVerifier
    function verify(
        bytes32 expectedRoot,
        bytes32 messageDigest,
        uint32 leafIndex,
        bytes32 pubSeed,
        bytes32[67] calldata wotsSig,
        bytes32[] calldata siblings
    ) external pure override returns (bool valid) {
        if (expectedRoot == bytes32(0)) {
            return false;
        }
        uint256 height = siblings.length;
        if (height == 0 || height > MAX_TREE_HEIGHT || uint256(leafIndex) >= (uint256(1) << height)) {
            return false;
        }
        uint256 wotsOffset;
        uint256 sibOffset;
        assembly ("memory-safe") {
            wotsOffset := wotsSig
            sibOffset := siblings.offset
        }
        bytes32 computed = _recoverCore(messageDigest, leafIndex, pubSeed, wotsOffset, sibOffset, height);
        return computed != bytes32(0) && computed == expectedRoot;
    }

    function _recoverFromCompact(
        bytes32 messageDigest,
        bytes calldata packedProof
    ) internal pure returns (bytes32) {
        uint256 len = packedProof.length;
        if (len < PACKED_HEADER_AND_SIG_BYTES + 32) {
            return bytes32(0);
        }
        uint256 sibBytes = len - PACKED_HEADER_AND_SIG_BYTES;
        if ((sibBytes & 31) != 0) {
            return bytes32(0);
        }
        uint256 height = sibBytes >> 5;
        if (height == 0 || height > MAX_TREE_HEIGHT) {
            return bytes32(0);
        }

        uint32 leafIndex;
        bytes32 pubSeed;
        uint256 baseOffset;
        assembly ("memory-safe") {
            baseOffset := packedProof.offset
            leafIndex := shr(224, calldataload(baseOffset))
            pubSeed := calldataload(add(baseOffset, 4))
        }
        if (uint256(leafIndex) >= (uint256(1) << height)) {
            return bytes32(0);
        }

        return _recoverCore(messageDigest, leafIndex, pubSeed, baseOffset + 36, baseOffset + 2180, height);
    }

    function _recoverCore(
        bytes32 messageDigest,
        uint32 leafIndex,
        bytes32 pubSeed,
        uint256 wotsCalldataOffset,
        uint256 sibCalldataOffset,
        uint256 height
    ) internal pure returns (bytes32 computedRoot) {
        assembly ("memory-safe") {
            let freePtr := mload(0x40)
            let stepBuf := freePtr
            let leafBuf := add(freePtr, 0x60)
            mstore(0x40, add(leafBuf, 0x8a0))

            // Initialize 71-byte chain step buffer header (`0x10 || pubSeed || uint32BE(leafIndex)`)
            mstore8(stepBuf, 0x10)
            mstore(add(stepBuf, 1), pubSeed)
            mstore(add(stepBuf, 33), shl(224, and(leafIndex, 0xffffffff)))

            // Initialize 2,181-byte leaf buffer header (`0x00 || pubSeed || uint32BE(leafIndex)`)
            mstore8(leafBuf, 0x00)
            mstore(add(leafBuf, 1), pubSeed)
            mstore(add(leafBuf, 33), shl(224, and(leafIndex, 0xffffffff)))

            let pkOutPtr := add(leafBuf, 37)
            let msgVal := messageDigest
            let checksum := 0

            // Chains 0..63: 64 message nibbles
            for { let i := 0 } lt(i, 64) { i := add(i, 1) } {
                let shiftBits := sub(252, shl(2, i))
                let digit := and(shr(shiftBits, msgVal), 0x0f)
                checksum := add(checksum, sub(15, digit))

                let cur := calldataload(add(wotsCalldataOffset, shl(5, i)))
                mstore8(add(stepBuf, 37), i)

                for { let s := digit } lt(s, 15) { s := add(s, 1) } {
                    mstore8(add(stepBuf, 38), s)
                    mstore(add(stepBuf, 39), cur)
                    cur := keccak256(stepBuf, 71)
                }

                mstore(add(pkOutPtr, shl(5, i)), cur)
            }

            // Chains 64..66: 3 base-16 checksum nibbles
            for { let k := 0 } lt(k, 3) { k := add(k, 1) } {
                let chainIdx := add(64, k)
                let cShift := shl(2, sub(2, k))
                let digit := and(shr(cShift, checksum), 0x0f)

                let cur := calldataload(add(wotsCalldataOffset, shl(5, chainIdx)))
                mstore8(add(stepBuf, 37), chainIdx)

                for { let s := digit } lt(s, 15) { s := add(s, 1) } {
                    mstore8(add(stepBuf, 38), s)
                    mstore(add(stepBuf, 39), cur)
                    cur := keccak256(stepBuf, 71)
                }

                mstore(add(pkOutPtr, shl(5, chainIdx)), cur)
            }

            // Leaf hash (`0x00 || pubSeed || uint32BE(leafIndex) || pk_0 .. pk_66`)
            let node := keccak256(leafBuf, 2181)

            // Binary Merkle climb (`0x01 || left || right`)
            mstore8(stepBuf, 0x01)
            let idx := and(leafIndex, 0xffffffff)

            for { let lvl := 0 } lt(lvl, height) { lvl := add(lvl, 1) } {
                let sib := calldataload(add(sibCalldataOffset, shl(5, lvl)))
                switch and(idx, 1)
                case 0 {
                    mstore(add(stepBuf, 1), node)
                    mstore(add(stepBuf, 33), sib)
                }
                default {
                    mstore(add(stepBuf, 1), sib)
                    mstore(add(stepBuf, 33), node)
                }
                node := keccak256(stepBuf, 65)
                idx := shr(1, idx)
            }

            // Committed root (`0x02 || uint8(height) || pubSeed || treeRoot`)
            mstore8(stepBuf, 0x02)
            mstore8(add(stepBuf, 1), height)
            mstore(add(stepBuf, 2), pubSeed)
            mstore(add(stepBuf, 34), node)
            computedRoot := keccak256(stepBuf, 66)
        }
    }
}
