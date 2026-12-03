// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Create2} from "@openzeppelin/contracts/utils/Create2.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {ERC1967Utils} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Utils.sol";
import {IERC1822Proxiable} from "@openzeppelin/contracts/interfaces/draft-IERC1822.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IWardGateVaultFactory} from "./interfaces/IWardGateVaultFactory.sol";
import {IWotsMerkleVerifier} from "./interfaces/IWotsMerkleVerifier.sol";
import {PQVerificationLib} from "./libraries/PQVerificationLib.sol";
import {WardGateVaultV2} from "./WardGateVaultV2.sol";

/// @title WardGateVaultProxy
/// @notice Deterministic ERC-1967 upgradeable smart vault proxy initialized atomically in the same transaction
///         by `WardGateVaultFactory` so `predictVaultAddress(owner, index)` depends only on `(owner, index)`.
contract WardGateVaultProxy is ERC1967Proxy {
    constructor(address implementation_) ERC1967Proxy(implementation_, "") {}
}

/// @title WardGateVaultFactory
/// @notice Deterministic CREATE2 ERC-1967 smart vault factory for multi-user WardGate deployments with
///         mandatory WOTS+/Merkle post-quantum protection on both user vaults and factory upgrades.
contract WardGateVaultFactory is Ownable, IWardGateVaultFactory {
    bytes32 public constant PQ_DOMAIN_TAG = keccak256("WardGateVaultFactory.WOTS_MERKLE.v1");
    bytes32 public constant ACTION_SET_IMPLEMENTATION = keccak256("SET_IMPLEMENTATION");
    bytes32 public constant ACTION_SET_DEFAULT_REGISTRY = keccak256("SET_DEFAULT_REGISTRY");
    bytes32 public constant ACTION_SET_DEFAULT_VERIFIER = keccak256("SET_DEFAULT_VERIFIER");
    bytes32 public constant ACTION_SET_PQ_ROOT = keccak256("SET_PQ_ROOT");
    bytes32 public constant ACTION_TRANSFER_OWNERSHIP = keccak256("TRANSFER_OWNERSHIP");

    address public override implementation;
    address public immutable override token;
    address public override reputationRegistry;
    address public override defaultPQVerifier;

    bytes32 public pqRoot;
    uint256 public pqNonce;
    mapping(bytes32 => mapping(uint256 => uint256)) private _usedPQLeaves;
    mapping(bytes32 => bool) public historicalPQRoots;

    mapping(address => bool) public override isWardGateVault;
    mapping(address => address) public override vaultOwnerOf;
    mapping(address => address) public override primaryVault;
    mapping(address => address[]) private _vaultsByOwner;
    address[] private _allVaults;

    event VaultCreated(
        address indexed owner,
        address indexed vault,
        uint96 index,
        WardGateVaultV2.PaymentMode initialMode,
        bytes32 initialPQRoot
    );
    event PrimaryVaultChanged(address indexed owner, address indexed newPrimaryVault);
    event VaultOwnerSynced(address indexed vault, address indexed previousOwner, address indexed newOwner);
    event DefaultImplementationUpdated(address indexed previousImplementation, address indexed newImplementation);
    event DefaultRegistryUpdated(address indexed previousRegistry, address indexed newRegistry);
    event DefaultPQVerifierUpdated(address indexed previousVerifier, address indexed newVerifier);
    event PQRootUpdated(bytes32 indexed previousRoot, bytes32 indexed newRoot);
    event PQAuthorizationConsumed(
        bytes32 indexed pqRoot,
        bytes32 indexed action,
        uint32 indexed leafIndex,
        uint256 nonce,
        bytes32 digest
    );

    error ZeroAddress();
    error NotVaultOwner(address caller, address vault);
    error UnauthorizedVaultCaller(address caller);
    error InvalidPQRoot(bytes32 root);
    error PQRootAlreadyUsed(bytes32 root);
    error InvalidPQVerifier(address verifier);
    error InvalidImplementation(address implementation);
    error PQSignatureRequired(string action);
    error PQLeafAlreadyUsed(bytes32 pqRoot, uint32 leafIndex);
    error InvalidPQSignature(bytes32 action, uint256 nonce, uint32 leafIndex);
    error OwnershipRenunciationDisabled();

    constructor(
        address implementation_,
        address token_,
        address reputationRegistry_,
        address defaultPQVerifier_,
        address factoryOwner_,
        bytes32 factoryOwnerPQRoot_
    ) Ownable(factoryOwner_) {
        if (
            implementation_ == address(0) ||
            token_ == address(0) ||
            reputationRegistry_ == address(0) ||
            factoryOwner_ == address(0)
        ) {
            revert ZeroAddress();
        }
        if (defaultPQVerifier_ == address(0) || defaultPQVerifier_.code.length == 0) {
            revert InvalidPQVerifier(defaultPQVerifier_);
        }
        if (factoryOwnerPQRoot_ == bytes32(0)) {
            revert InvalidPQRoot(factoryOwnerPQRoot_);
        }
        _validateVaultImplementation(implementation_);

        implementation = implementation_;
        token = token_;
        reputationRegistry = reputationRegistry_;
        defaultPQVerifier = defaultPQVerifier_;
        pqRoot = factoryOwnerPQRoot_;
        historicalPQRoots[factoryOwnerPQRoot_] = true;

        emit PQRootUpdated(bytes32(0), factoryOwnerPQRoot_);
    }

    function computePQDigest(
        bytes32 action,
        bytes32 paramsHash,
        uint256 nonce
    ) public view returns (bytes32) {
        return keccak256(abi.encode(PQ_DOMAIN_TAG, block.chainid, address(this), action, paramsHash, nonce));
    }

    function isPQLeafUsed(bytes32 root, uint32 leafIndex) external view returns (bool) {
        uint256 wordIdx = uint256(leafIndex) >> 8;
        uint256 bitMask = uint256(1) << (uint256(leafIndex) & 255);
        return (_usedPQLeaves[root][wordIdx] & bitMask) != 0;
    }

    /// @notice Deploy an isolated ERC-1967 WardGateVaultV2 proxy owned by `msg.sender` with its initial WOTS+/Merkle root.
    function createVault(
        WardGateVaultV2.PaymentMode initialMode,
        bytes32 initialPQRoot
    ) external returns (address vault) {
        vault = _deployProxyFor(msg.sender, initialMode, initialPQRoot);
        WardGateVaultV2.SessionConfigInput memory emptySession;
        WardGateVaultV2(vault).initialize(
            WardGateVaultV2.InitParams({
                token: token,
                reputationRegistry: reputationRegistry,
                pqVerifier: defaultPQVerifier,
                factory: address(this),
                initialOwner: msg.sender,
                initialMode: initialMode,
                initialPQRoot: initialPQRoot
            }),
            emptySession,
            ""
        );
    }

    /// @notice Deploy an isolated WardGateVaultV2 proxy AND authorize its first scoped agent session in 1 transaction,
    ///         verified on-chain against `initialPQRoot` at `predictVaultAddress(msg.sender, index)`.
    function createVaultWithSession(
        WardGateVaultV2.PaymentMode initialMode,
        bytes32 initialPQRoot,
        WardGateVaultV2.SessionConfigInput calldata initialSession,
        bytes calldata pqProof
    ) external returns (address vault) {
        vault = _deployProxyFor(msg.sender, initialMode, initialPQRoot);
        WardGateVaultV2(vault).initialize(
            WardGateVaultV2.InitParams({
                token: token,
                reputationRegistry: reputationRegistry,
                pqVerifier: defaultPQVerifier,
                factory: address(this),
                initialOwner: msg.sender,
                initialMode: initialMode,
                initialPQRoot: initialPQRoot
            }),
            initialSession,
            pqProof
        );
    }

    /// @notice Switch which of `msg.sender`'s vaults is marked primary in the UI/API.
    function setPrimaryVault(address vault) external {
        if (!isWardGateVault[vault] || WardGateVaultV2(vault).owner() != msg.sender) {
            revert NotVaultOwner(msg.sender, vault);
        }
        primaryVault[msg.sender] = vault;
        emit PrimaryVaultChanged(msg.sender, vault);
    }

    /// @inheritdoc IWardGateVaultFactory
    function syncVaultOwner(address vault, address previousOwner, address newOwner) external override {
        if (!isWardGateVault[msg.sender] || msg.sender != vault) {
            revert UnauthorizedVaultCaller(msg.sender);
        }
        vaultOwnerOf[vault] = newOwner;
        _vaultsByOwner[newOwner].push(vault);
        if (primaryVault[previousOwner] == vault) {
            primaryVault[previousOwner] = address(0);
        }
        if (primaryVault[newOwner] == address(0)) {
            primaryVault[newOwner] = vault;
        }
        emit VaultOwnerSynced(vault, previousOwner, newOwner);
    }

    /// @notice Upgrade the default vault implementation used for future `createVault` calls — requires WOTS+/Merkle proof.
    function setVaultImplementation(
        address newImplementation,
        bytes calldata pqProof
    ) external onlyOwner {
        _validateVaultImplementation(newImplementation);
        _verifyAndConsumePQ(ACTION_SET_IMPLEMENTATION, keccak256(abi.encode(newImplementation)), pqProof);
        address prev = implementation;
        implementation = newImplementation;
        emit DefaultImplementationUpdated(prev, newImplementation);
    }

    /// @notice Replace default ERC-8004 reputation registry for newly deployed vaults — requires WOTS+/Merkle proof.
    function setDefaultReputationRegistry(
        address newRegistry,
        bytes calldata pqProof
    ) external onlyOwner {
        if (newRegistry == address(0)) revert ZeroAddress();
        _verifyAndConsumePQ(ACTION_SET_DEFAULT_REGISTRY, keccak256(abi.encode(newRegistry)), pqProof);
        address prev = reputationRegistry;
        reputationRegistry = newRegistry;
        emit DefaultRegistryUpdated(prev, newRegistry);
    }

    /// @notice Replace default WOTS+/Merkle verifier (verified under the CURRENT `defaultPQVerifier` & `pqRoot`).
    function setDefaultPQVerifier(
        address newVerifier,
        bytes calldata pqProof
    ) external onlyOwner {
        if (newVerifier == address(0) || newVerifier.code.length == 0) {
            revert InvalidPQVerifier(newVerifier);
        }
        _verifyAndConsumePQ(ACTION_SET_DEFAULT_VERIFIER, keccak256(abi.encode(newVerifier)), pqProof);
        address prev = defaultPQVerifier;
        defaultPQVerifier = newVerifier;
        emit DefaultPQVerifierUpdated(prev, newVerifier);
    }

    /// @notice Rotate the factory owner's WOTS+/Merkle root — requires WOTS+/Merkle proof under CURRENT `pqRoot`.
    function setPQRoot(
        bytes32 newPQRoot,
        bytes calldata pqProof
    ) external onlyOwner {
        if (newPQRoot == bytes32(0)) revert InvalidPQRoot(newPQRoot);
        if (historicalPQRoots[newPQRoot]) revert PQRootAlreadyUsed(newPQRoot);
        _verifyAndConsumePQ(ACTION_SET_PQ_ROOT, keccak256(abi.encode(newPQRoot)), pqProof);
        bytes32 prev = pqRoot;
        pqRoot = newPQRoot;
        historicalPQRoots[newPQRoot] = true;
        emit PQRootUpdated(prev, newPQRoot);
    }

    /// @notice Transfer factory ownership — requires WOTS+/Merkle proof.
    function transferOwnershipWithPQ(
        address newOwner,
        bytes calldata pqProof
    ) external onlyOwner {
        if (newOwner == address(0)) revert ZeroAddress();
        _verifyAndConsumePQ(ACTION_TRANSFER_OWNERSHIP, keccak256(abi.encode(newOwner)), pqProof);
        _transferOwnership(newOwner);
    }

    function transferOwnership(address) public view override onlyOwner {
        revert PQSignatureRequired("TRANSFER_OWNERSHIP");
    }

    function renounceOwnership() public view override onlyOwner {
        revert OwnershipRenunciationDisabled();
    }

    function getVaultsByOwner(address owner) external view override returns (address[] memory) {
        return _vaultsByOwner[owner];
    }

    function predictVaultAddress(address owner, uint96 index) public view override returns (address) {
        bytes32 salt = _computeSalt(owner, index);
        bytes32 initCodeHash = keccak256(
            abi.encodePacked(type(WardGateVaultProxy).creationCode, abi.encode(implementation))
        );
        return Create2.computeAddress(salt, initCodeHash, address(this));
    }

    function nextVaultIndex(address owner) external view returns (uint96) {
        return uint96(_vaultsByOwner[owner].length);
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

    function _deployProxyFor(
        address vaultOwner,
        WardGateVaultV2.PaymentMode initialMode,
        bytes32 initialPQRoot
    ) internal returns (address vault) {
        if (initialPQRoot == bytes32(0)) revert InvalidPQRoot(initialPQRoot);
        uint96 index = uint96(_vaultsByOwner[vaultOwner].length);
        bytes32 salt = _computeSalt(vaultOwner, index);
        vault = address(new WardGateVaultProxy{salt: salt}(implementation));

        isWardGateVault[vault] = true;
        vaultOwnerOf[vault] = vaultOwner;
        _vaultsByOwner[vaultOwner].push(vault);
        _allVaults.push(vault);

        if (primaryVault[vaultOwner] == address(0)) {
            primaryVault[vaultOwner] = vault;
        }

        emit VaultCreated(vaultOwner, vault, index, initialMode, initialPQRoot);
    }

    function _validateVaultImplementation(address candidate) internal view {
        if (candidate == address(0) || candidate.code.length == 0) {
            revert InvalidImplementation(candidate);
        }
        try IERC1822Proxiable(candidate).proxiableUUID() returns (bytes32 slot) {
            if (slot != ERC1967Utils.IMPLEMENTATION_SLOT) {
                revert InvalidImplementation(candidate);
            }
        } catch {
            revert InvalidImplementation(candidate);
        }
    }

    function _verifyAndConsumePQ(
        bytes32 action,
        bytes32 paramsHash,
        bytes calldata pqProof
    ) internal {
        bytes32 currentRoot = pqRoot;
        if (currentRoot == bytes32(0)) revert InvalidPQRoot(currentRoot);

        uint32 leafIndex = PQVerificationLib.extractLeafIndex(pqProof);
        uint256 wordIdx = uint256(leafIndex) >> 8;
        uint256 bitMask = uint256(1) << (uint256(leafIndex) & 255);
        if ((_usedPQLeaves[currentRoot][wordIdx] & bitMask) != 0) {
            revert PQLeafAlreadyUsed(currentRoot, leafIndex);
        }
        _usedPQLeaves[currentRoot][wordIdx] |= bitMask;

        uint256 usedNonce = pqNonce++;
        bytes32 digest = computePQDigest(action, paramsHash, usedNonce);

        bool ok = PQVerificationLib.verifyCompactProof(defaultPQVerifier, currentRoot, digest, pqProof);
        if (!ok) {
            revert InvalidPQSignature(action, usedNonce, leafIndex);
        }

        emit PQAuthorizationConsumed(currentRoot, action, leafIndex, usedNonce, digest);
    }

    function _computeSalt(address owner, uint96 index) internal pure returns (bytes32) {
        return keccak256(abi.encodePacked(owner, index));
    }
}
