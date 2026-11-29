// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IWardGateVaultFactory} from "./interfaces/IWardGateVaultFactory.sol";
import {WardGateVaultV2} from "./WardGateVaultV2.sol";

/// @title WardGateVaultFactory
/// @notice Deterministic EIP-1167 minimal-proxy smart vault factory for multi-user WardGate deployments.
/// @dev Every connected user wallet can deploy and own isolated WardGateVaultV2 instances (~62k gas per clone).
contract WardGateVaultFactory is Ownable, IWardGateVaultFactory {
    address public immutable override implementation;
    address public immutable override token;
    address public override reputationRegistry;

    mapping(address => bool) public override isWardGateVault;
    mapping(address => address) public override vaultOwnerOf;
    mapping(address => address) public override primaryVault;
    mapping(address => address[]) private _vaultsByOwner;
    address[] private _allVaults;

    event VaultCreated(
        address indexed owner,
        address indexed vault,
        uint96 index,
        WardGateVaultV2.PaymentMode initialMode
    );
    event PrimaryVaultChanged(address indexed owner, address indexed newPrimaryVault);
    event DefaultRegistryUpdated(address indexed previousRegistry, address indexed newRegistry);

    error ZeroAddress();
    error NotVaultOwner(address caller, address vault);

    constructor(
        address implementation_,
        address token_,
        address reputationRegistry_,
        address factoryOwner_
    ) Ownable(factoryOwner_) {
        if (
            implementation_ == address(0) ||
            token_ == address(0) ||
            reputationRegistry_ == address(0) ||
            factoryOwner_ == address(0)
        ) {
            revert ZeroAddress();
        }
        implementation = implementation_;
        token = token_;
        reputationRegistry = reputationRegistry_;
    }

    /// @notice Deploy an isolated WardGateVaultV2 clone owned by `msg.sender`.
    function createVault(WardGateVaultV2.PaymentMode initialMode) external returns (address vault) {
        WardGateVaultV2.SessionConfigInput memory emptySession;
        return _deployVaultFor(msg.sender, initialMode, emptySession);
    }

    /// @notice Deploy an isolated WardGateVaultV2 clone AND authorize its first scoped agent session in 1 transaction.
    function createVaultWithSession(
        WardGateVaultV2.PaymentMode initialMode,
        WardGateVaultV2.SessionConfigInput calldata initialSession
    ) external returns (address vault) {
        return _deployVaultFor(msg.sender, initialMode, initialSession);
    }

    /// @notice Switch which of `msg.sender`'s vaults is marked primary in the UI/API.
    function setPrimaryVault(address vault) external {
        if (!isWardGateVault[vault] || vaultOwnerOf[vault] != msg.sender) {
            revert NotVaultOwner(msg.sender, vault);
        }
        primaryVault[msg.sender] = vault;
        emit PrimaryVaultChanged(msg.sender, vault);
    }

    function setDefaultReputationRegistry(address newRegistry) external onlyOwner {
        if (newRegistry == address(0)) revert ZeroAddress();
        address prev = reputationRegistry;
        reputationRegistry = newRegistry;
        emit DefaultRegistryUpdated(prev, newRegistry);
    }

    function getVaultsByOwner(address owner) external view override returns (address[] memory) {
        return _vaultsByOwner[owner];
    }

    function predictVaultAddress(address owner, uint96 index) public view override returns (address) {
        bytes32 salt = _computeSalt(owner, index);
        return Clones.predictDeterministicAddress(implementation, salt, address(this));
    }

    function totalVaults() external view override returns (uint256) {
        return _allVaults.length;
    }

    function getVaultsPage(uint256 offset, uint256 limit) external view returns (address[] memory page) {
        uint256 total = _allVaults.length;
        if (offset >= total || limit == 0) {
            return new address[](0);
        }
        uint256 end = offset + limit;
        if (end > total) end = total;
        uint256 count = end - offset;
        page = new address[](count);
        for (uint256 i = 0; i < count; i++) {
            page[i] = _allVaults[offset + i];
        }
    }

    function _deployVaultFor(
        address vaultOwner,
        WardGateVaultV2.PaymentMode initialMode,
        WardGateVaultV2.SessionConfigInput memory initialSession
    ) internal returns (address vault) {
        uint96 index = uint96(_vaultsByOwner[vaultOwner].length);
        bytes32 salt = _computeSalt(vaultOwner, index);
        vault = Clones.cloneDeterministic(implementation, salt);

        isWardGateVault[vault] = true;
        vaultOwnerOf[vault] = vaultOwner;
        _vaultsByOwner[vaultOwner].push(vault);
        _allVaults.push(vault);

        if (primaryVault[vaultOwner] == address(0)) {
            primaryVault[vaultOwner] = vault;
        }

        this._initClone(vault, initialMode, vaultOwner, initialSession);

        emit VaultCreated(vaultOwner, vault, index, initialMode);
    }

    /// @dev External self-call helper to pass calldata struct cleanly to clone initializer.
    function _initClone(
        address vault,
        WardGateVaultV2.PaymentMode initialMode,
        address vaultOwner,
        WardGateVaultV2.SessionConfigInput calldata initialSession
    ) external {
        require(msg.sender == address(this), "Only self");
        WardGateVaultV2(vault).initialize(
            token,
            reputationRegistry,
            address(this),
            vaultOwner,
            initialMode,
            initialSession
        );
    }

    function _computeSalt(address owner, uint96 index) internal pure returns (bytes32) {
        return keccak256(abi.encodePacked(owner, index));
    }
}
