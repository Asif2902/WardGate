// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title IWardGateVaultFactory
/// @notice Interface for WardGate EIP-1167 multi-user smart vault factory verification and discovery.
interface IWardGateVaultFactory {
    function implementation() external view returns (address);
    function token() external view returns (address);
    function reputationRegistry() external view returns (address);
    function isWardGateVault(address candidate) external view returns (bool);
    function vaultOwnerOf(address vault) external view returns (address);
    function primaryVault(address owner) external view returns (address);
    function getVaultsByOwner(address owner) external view returns (address[] memory);
    function predictVaultAddress(address owner, uint96 index) external view returns (address);
    function totalVaults() external view returns (uint256);
}
