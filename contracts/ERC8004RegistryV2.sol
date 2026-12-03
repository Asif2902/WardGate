// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import {ERC721URIStorage} from "@openzeppelin/contracts/token/ERC721/extensions/ERC721URIStorage.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IERC8004RegistryV2} from "./interfaces/IERC8004RegistryV2.sol";
import {IWardGateVaultFactory} from "./interfaces/IWardGateVaultFactory.sol";
import {IWotsMerkleVerifier} from "./interfaces/IWotsMerkleVerifier.sol";
import {PQVerificationLib} from "./libraries/PQVerificationLib.sol";

interface IWardGateVaultPQConsumer {
    function consumePQFromRegistry(
        address actor,
        bytes32 action,
        bytes32 paramsHash,
        bytes calldata pqProof
    ) external;
}

/// @title ERC8004RegistryV2
/// @notice Sybil-resistant ERC-8004 Identity & Reputation Registry with on-chain WOTS+/Merkle post-quantum protection
///         for trust-score increases, attestor grants, factory linking, verifier/root replacement, and ownership changes.
/// @dev Tightening or revoking trust scores (`tightenAttestedScore`, `clearAttestation`, `revokeAttestor`,
///      `revokeVerifiedFeedback`, or lowering an active feedback score) requires only the normal ECDSA key.
contract ERC8004RegistryV2 is ERC721URIStorage, Ownable, IERC8004RegistryV2 {
    uint8 public constant MAX_SCORE = 100;
    uint8 public constant MAX_UNATTESTED_SCORE = 65;
    uint8 public constant BAYESIAN_PRIOR_SCORE = 35;
    uint256 public constant BAYESIAN_PRIOR_WEIGHT = 5;
    uint256 public constant MIN_SETTLEMENT_FOR_FEEDBACK = 50_000; // 0.05 tUSD8 (6 decimals)

    bytes32 public constant PQ_DOMAIN_TAG = keccak256("ERC8004RegistryV2.WOTS_MERKLE.v1");
    bytes32 public constant ACTION_SET_VAULT_FACTORY = keccak256("SET_VAULT_FACTORY");
    bytes32 public constant ACTION_GRANT_ATTESTOR = keccak256("GRANT_ATTESTOR");
    bytes32 public constant ACTION_SET_ATTESTED_SCORE = keccak256("SET_ATTESTED_SCORE");
    bytes32 public constant ACTION_SUBMIT_VERIFIED_FEEDBACK = keccak256("SUBMIT_VERIFIED_FEEDBACK");
    bytes32 public constant ACTION_SET_PQ_VERIFIER = keccak256("SET_PQ_VERIFIER");
    bytes32 public constant ACTION_SET_PQ_ROOT = keccak256("SET_PQ_ROOT");
    bytes32 public constant ACTION_TRANSFER_OWNERSHIP = keccak256("TRANSFER_OWNERSHIP");

    IWardGateVaultFactory public vaultFactory;
    IWotsMerkleVerifier public pqVerifier;

    mapping(address => bytes32) public pqRootOf;
    mapping(address => uint256) public pqNonceOf;
    mapping(bytes32 => mapping(uint256 => uint256)) private _usedPQLeaves;
    mapping(bytes32 => bool) public historicalPQRoots;

    uint256 private _nextAgentId = 1;
    mapping(address => uint256) private _entityToAgentId;
    mapping(uint256 => address) private _agentIdToEntity;

    mapping(address => bool) public authorizedAttestors;

    // Protocol / Auditor Attestation state (never overwritten by client feedback)
    mapping(uint256 => bool) private _hasAttestation;
    mapping(uint256 => uint8) private _attestedScore;

    // Factory-authenticated settlement & dispute telemetry
    mapping(uint256 => uint256) public uniqueVerifiedPayers;
    mapping(uint256 => uint256) public settledVolumeUnits;
    mapping(uint256 => uint256) public quarantineRejections;
    mapping(address => mapping(address => uint256)) public verifiedSettlementCountByPair; // payerOwner => recipient => count
    mapping(address => mapping(address => bool)) private _countedUniquePayerByPair;
    mapping(address => mapping(address => bool)) private _countedUniqueRejectorByPair;

    // 1-owner-1-vote payment-verified feedback state
    mapping(uint256 => uint256) private _verifiedScoreSum;
    mapping(uint256 => uint256) private _activeVoterCount;
    mapping(uint256 => address[]) private _agentVoters;
    mapping(uint256 => mapping(address => bool)) private _knownVoter;
    mapping(uint256 => mapping(address => VerifiedFeedback)) private _voterFeedback;

    event PQVerifierUpdated(address indexed previousVerifier, address indexed newVerifier);
    event PQRootUpdated(address indexed actor, bytes32 indexed previousRoot, bytes32 indexed newRoot);
    event PQAuthorizationConsumed(
        address indexed actor,
        bytes32 indexed pqRoot,
        bytes32 indexed action,
        uint32 leafIndex,
        uint256 nonce,
        bytes32 digest
    );

    error ZeroAddress();
    error InvalidPQRoot(bytes32 root);
    error PQRootAlreadyUsed(bytes32 root);
    error InvalidPQVerifier(address verifier);
    error PQSignatureRequired(string action);
    error PQLeafAlreadyUsed(bytes32 pqRoot, uint32 leafIndex);
    error InvalidPQSignature(bytes32 action, uint256 nonce, uint32 leafIndex);
    error OwnershipRenunciationDisabled();
    error AlreadyRegistered(address entity, uint256 existingAgentId);
    error EntityNotRegistered(address entity);
    error AgentNotFound(uint256 agentId);
    error ScoreOutOfRange(uint8 provided, uint8 maxAllowed);
    error UnauthorizedActor(address caller);
    error UnauthorizedVault(address caller);
    error SelfFeedbackNotAllowed(address caller, uint256 agentId);
    error NoVerifiedSettlement(address voter, address recipient);
    error FeedbackNotActive(uint256 agentId, address voter);

    constructor(
        address initialOwner,
        address pqVerifier_,
        bytes32 initialOwnerPQRoot
    ) ERC721("WardGate ERC-8004 Identity Registry V2", "WG8004V2") Ownable(initialOwner) {
        if (initialOwner == address(0)) revert ZeroAddress();
        if (pqVerifier_ == address(0) || pqVerifier_.code.length == 0) {
            revert InvalidPQVerifier(pqVerifier_);
        }
        if (initialOwnerPQRoot == bytes32(0)) {
            revert InvalidPQRoot(initialOwnerPQRoot);
        }
        pqVerifier = IWotsMerkleVerifier(pqVerifier_);
        pqRootOf[initialOwner] = initialOwnerPQRoot;
        historicalPQRoots[initialOwnerPQRoot] = true;
        emit PQRootUpdated(initialOwner, bytes32(0), initialOwnerPQRoot);
    }

    function computePQDigest(
        address actor,
        bytes32 action,
        bytes32 paramsHash,
        uint256 nonce
    ) public view returns (bytes32) {
        return keccak256(abi.encode(PQ_DOMAIN_TAG, block.chainid, address(this), actor, action, paramsHash, nonce));
    }

    function isPQLeafUsed(bytes32 root, uint32 leafIndex) external view returns (bool) {
        uint256 wordIdx = uint256(leafIndex) >> 8;
        uint256 bitMask = uint256(1) << (uint256(leafIndex) & 255);
        return (_usedPQLeaves[root][wordIdx] & bitMask) != 0;
    }

    /// @notice Link or replace the authorized WardGateVaultFactory (loosens settlement authority -> requires PQ).
    function setVaultFactory(
        address newFactory,
        bytes calldata pqProof
    ) external onlyOwner {
        if (newFactory == address(0)) revert ZeroAddress();
        _verifyAndConsumePQ(msg.sender, ACTION_SET_VAULT_FACTORY, keccak256(abi.encode(newFactory)), pqProof);
        address prev = address(vaultFactory);
        vaultFactory = IWardGateVaultFactory(newFactory);
        emit VaultFactoryUpdated(prev, newFactory);
    }

    /// @notice Authorize an auditor attestor along with their dedicated WOTS+/Merkle root (loosens limits -> requires PQ).
    function grantAttestorWithPQ(
        address attestor,
        bytes32 attestorPQRoot,
        bytes calldata pqProof
    ) external onlyOwner {
        if (attestor == address(0)) revert ZeroAddress();
        if (attestorPQRoot == bytes32(0)) revert InvalidPQRoot(attestorPQRoot);
        if (historicalPQRoots[attestorPQRoot] && pqRootOf[attestor] != attestorPQRoot) {
            revert PQRootAlreadyUsed(attestorPQRoot);
        }
        _verifyAndConsumePQ(
            msg.sender,
            ACTION_GRANT_ATTESTOR,
            keccak256(abi.encode(attestor, attestorPQRoot)),
            pqProof
        );
        authorizedAttestors[attestor] = true;
        bytes32 prevRoot = pqRootOf[attestor];
        pqRootOf[attestor] = attestorPQRoot;
        historicalPQRoots[attestorPQRoot] = true;
        emit PQRootUpdated(attestor, prevRoot, attestorPQRoot);
        emit AttestorUpdated(attestor, true);
    }

    /// @notice Revoke an attestor using only the normal owner ECDSA key (revoking needs no PQ signature).
    function setAttestor(address attestor, bool authorized) external onlyOwner {
        if (attestor == address(0)) revert ZeroAddress();
        if (authorized) {
            revert PQSignatureRequired("GRANT_ATTESTOR");
        }
        authorizedAttestors[attestor] = false;
        emit AttestorUpdated(attestor, false);
    }

    function register(string calldata agentURI) external override returns (uint256 agentId) {
        return _registerEntity(msg.sender, agentURI);
    }

    function registerFor(address entity, string calldata agentURI) external override returns (uint256 agentId) {
        if (msg.sender != owner() && !authorizedAttestors[msg.sender]) {
            revert UnauthorizedActor(msg.sender);
        }
        return _registerEntity(entity, agentURI);
    }

    function setAgentURI(uint256 agentId, string calldata newAgentURI) external override {
        address entity = _agentIdToEntity[agentId];
        if (entity == address(0)) revert AgentNotFound(agentId);
        if (msg.sender != entity && msg.sender != owner()) {
            revert UnauthorizedActor(msg.sender);
        }
        _setTokenURI(agentId, newAgentURI);
        emit AgentURIUpdated(agentId, newAgentURI);
    }

    /// @notice Assign, raise, or tighten an auditor/protocol attestation score (0-100).
    ///         Raising or newly granting an attestation requires a valid WOTS+/Merkle proof;
    ///         strictly lowering an existing attestation needs only the normal owner/attestor ECDSA key (`pqProof = ""`).
    function setAttestedScore(
        address entity,
        uint8 score,
        string calldata reason,
        bytes calldata pqProof
    ) external {
        if (msg.sender != owner() && !authorizedAttestors[msg.sender]) {
            revert UnauthorizedActor(msg.sender);
        }
        if (score > MAX_SCORE) revert ScoreOutOfRange(score, MAX_SCORE);
        uint256 agentId = _entityToAgentId[entity];
        if (agentId == 0) revert EntityNotRegistered(entity);

        bool isStrictTightening = _hasAttestation[agentId] && score <= _attestedScore[agentId];
        if (!isStrictTightening || pqProof.length > 0) {
            if (pqProof.length == 0) {
                revert PQSignatureRequired("SET_ATTESTED_SCORE");
            }
            _verifyAndConsumePQ(
                msg.sender,
                ACTION_SET_ATTESTED_SCORE,
                keccak256(abi.encode(entity, score, keccak256(bytes(reason)))),
                pqProof
            );
        }

        _hasAttestation[agentId] = true;
        _attestedScore[agentId] = score;
        emit AttestationUpdated(agentId, entity, score, true, reason);
    }

    /// @notice Remove protocol attestation from an entity, reverting it to the unattested cap (<= 65).
    ///         Revoking requires only the normal owner/attestor ECDSA key.
    function clearAttestation(address entity, string calldata reason) external {
        if (msg.sender != owner() && !authorizedAttestors[msg.sender]) {
            revert UnauthorizedActor(msg.sender);
        }
        uint256 agentId = _entityToAgentId[entity];
        if (agentId == 0) revert EntityNotRegistered(entity);

        _hasAttestation[agentId] = false;
        _attestedScore[agentId] = 0;
        emit AttestationUpdated(agentId, entity, 0, false, reason);
    }

    /// @notice Replace the WOTS+/Merkle verifier contract (verified by the CURRENT verifier & owner PQ root).
    function setPQVerifier(
        address newVerifier,
        bytes calldata pqProof
    ) external onlyOwner {
        if (newVerifier == address(0) || newVerifier.code.length == 0) {
            revert InvalidPQVerifier(newVerifier);
        }
        _verifyAndConsumePQ(msg.sender, ACTION_SET_PQ_VERIFIER, keccak256(abi.encode(newVerifier)), pqProof);
        address prev = address(pqVerifier);
        pqVerifier = IWotsMerkleVerifier(newVerifier);
        emit PQVerifierUpdated(prev, newVerifier);
    }

    /// @notice Replace caller's WOTS+/Merkle root (verified under caller's CURRENT root; rejects historical reuse).
    function setPQRoot(
        bytes32 newPQRoot,
        bytes calldata pqProof
    ) external {
        if (msg.sender != owner() && !authorizedAttestors[msg.sender]) {
            revert UnauthorizedActor(msg.sender);
        }
        if (newPQRoot == bytes32(0)) revert InvalidPQRoot(newPQRoot);
        if (historicalPQRoots[newPQRoot]) revert PQRootAlreadyUsed(newPQRoot);

        _verifyAndConsumePQ(msg.sender, ACTION_SET_PQ_ROOT, keccak256(abi.encode(newPQRoot)), pqProof);
        bytes32 prev = pqRootOf[msg.sender];
        pqRootOf[msg.sender] = newPQRoot;
        historicalPQRoots[newPQRoot] = true;
        emit PQRootUpdated(msg.sender, prev, newPQRoot);
    }

    /// @notice Transfer registry ownership with mandatory WOTS+/Merkle verification.
    function transferOwnershipWithPQ(
        address newOwner,
        bytes32 newOwnerPQRoot,
        bytes calldata pqProof
    ) external onlyOwner {
        if (newOwner == address(0)) revert ZeroAddress();
        if (newOwnerPQRoot == bytes32(0)) revert InvalidPQRoot(newOwnerPQRoot);
        if (historicalPQRoots[newOwnerPQRoot] && pqRootOf[newOwner] != newOwnerPQRoot) {
            revert PQRootAlreadyUsed(newOwnerPQRoot);
        }
        _verifyAndConsumePQ(
            msg.sender,
            ACTION_TRANSFER_OWNERSHIP,
            keccak256(abi.encode(newOwner, newOwnerPQRoot)),
            pqProof
        );
        bytes32 prevRoot = pqRootOf[newOwner];
        pqRootOf[newOwner] = newOwnerPQRoot;
        historicalPQRoots[newOwnerPQRoot] = true;
        emit PQRootUpdated(newOwner, prevRoot, newOwnerPQRoot);
        _transferOwnership(newOwner);
    }

    function transferOwnership(address) public view override onlyOwner {
        revert PQSignatureRequired("TRANSFER_OWNERSHIP");
    }

    function renounceOwnership() public view override onlyOwner {
        revert OwnershipRenunciationDisabled();
    }

    /// @notice Called automatically by genuine WardGateVaultV2 instances when a tUSD8 payment settles.
    function recordVerifiedSettlement(
        address vaultOwner,
        address recipient,
        uint256 amountUnits,
        bytes32 taskId
    ) external override {
        if (address(vaultFactory) == address(0) || !vaultFactory.isWardGateVault(msg.sender)) {
            revert UnauthorizedVault(msg.sender);
        }
        if (vaultOwner == address(0) || recipient == address(0) || vaultOwner == recipient) {
            return;
        }

        uint256 agentId = _entityToAgentId[recipient];
        if (amountUnits >= MIN_SETTLEMENT_FOR_FEEDBACK) {
            verifiedSettlementCountByPair[vaultOwner][recipient] += 1;
            if (!_countedUniquePayerByPair[vaultOwner][recipient]) {
                _countedUniquePayerByPair[vaultOwner][recipient] = true;
                if (agentId != 0) {
                    uniqueVerifiedPayers[agentId] += 1;
                }
            }
            if (agentId != 0) {
                settledVolumeUnits[agentId] += amountUnits;
            }
        }

        emit VerifiedSettlementRecorded(agentId, recipient, vaultOwner, msg.sender, amountUnits, taskId);
    }

    /// @notice Called automatically by genuine WardGateVaultV2 instances when an owner rejects a quarantined payment.
    function recordQuarantineRejection(
        address vaultOwner,
        address recipient,
        uint256 amountUnits,
        bytes32 taskId
    ) external override {
        if (address(vaultFactory) == address(0) || !vaultFactory.isWardGateVault(msg.sender)) {
            revert UnauthorizedVault(msg.sender);
        }
        if (vaultOwner == address(0) || recipient == address(0) || vaultOwner == recipient) {
            return;
        }

        uint256 agentId = _entityToAgentId[recipient];
        if (agentId != 0 && !_countedUniqueRejectorByPair[vaultOwner][recipient]) {
            _countedUniqueRejectorByPair[vaultOwner][recipient] = true;
            quarantineRejections[agentId] += 1;
        }

        emit QuarantineRejectionRecorded(agentId, recipient, vaultOwner, msg.sender, amountUnits, taskId);
    }

    /// @notice Submit or update a payment-verified review (1 active vote slot per unique vault owner; unattested capped <= 65).
    ///         Creating a new vote or raising a score (`!existing.active || score > existing.score`) requires a WOTS+/Merkle
    ///         signature; lowering or keeping an existing score (`existing.active && score <= existing.score`) needs only
    ///         the normal owner ECDSA key (`pqProof = ""`).
    function submitVerifiedFeedback(
        uint256 agentId,
        uint8 score,
        string calldata tag1,
        string calldata tag2,
        string calldata feedbackURI,
        bytes32 feedbackHash,
        bytes calldata pqProof
    ) external {
        address entity = _agentIdToEntity[agentId];
        if (entity == address(0)) revert AgentNotFound(agentId);
        if (score > MAX_SCORE) revert ScoreOutOfRange(score, MAX_SCORE);
        if (msg.sender == entity) revert SelfFeedbackNotAllowed(msg.sender, agentId);
        if (verifiedSettlementCountByPair[msg.sender][entity] == 0) {
            revert NoVerifiedSettlement(msg.sender, entity);
        }

        VerifiedFeedback storage existing = _voterFeedback[agentId][msg.sender];
        bool isStrictTightening = existing.active && score <= existing.score;
        if (!isStrictTightening || pqProof.length > 0) {
            if (pqProof.length == 0) {
                revert PQSignatureRequired("SUBMIT_VERIFIED_FEEDBACK");
            }
            bytes32 paramsHash = keccak256(
                abi.encode(
                    agentId,
                    score,
                    keccak256(bytes(tag1)),
                    keccak256(bytes(tag2)),
                    keccak256(bytes(feedbackURI)),
                    feedbackHash
                )
            );
            if (pqRootOf[msg.sender] != bytes32(0)) {
                _verifyAndConsumePQ(msg.sender, ACTION_SUBMIT_VERIFIED_FEEDBACK, paramsHash, pqProof);
            } else {
                address primary = address(vaultFactory) != address(0)
                    ? vaultFactory.primaryVault(msg.sender)
                    : address(0);
                if (primary == address(0)) {
                    revert InvalidPQRoot(bytes32(0));
                }
                IWardGateVaultPQConsumer(primary).consumePQFromRegistry(
                    msg.sender,
                    ACTION_SUBMIT_VERIFIED_FEEDBACK,
                    paramsHash,
                    pqProof
                );
            }
        }

        _applyVerifiedFeedback(msg.sender, agentId, score, tag1, tag2, feedbackURI, feedbackHash);
    }

    /// @notice Withdraw caller's active feedback vote (revoking needs only normal ECDSA key).
    function revokeVerifiedFeedback(uint256 agentId) external {
        _revokeFeedbackFor(msg.sender, agentId);
    }

    function getAgentURI(uint256 agentId) external view override returns (string memory) {
        if (_agentIdToEntity[agentId] == address(0)) revert AgentNotFound(agentId);
        return tokenURI(agentId);
    }

    function getAgentId(address entity) external view override returns (uint256) {
        return _entityToAgentId[entity];
    }

    function isRegistered(address entity) external view override returns (bool) {
        return _entityToAgentId[entity] != 0;
    }

    /// @notice Returns the effective Sybil-hardened 0-100 trust score queried by WardGateVaultV2.
    function getReputationScore(address entity) external view override returns (uint8) {
        uint256 agentId = _entityToAgentId[entity];
        if (agentId == 0) return 0;
        return _computeEffectiveScore(agentId);
    }

    /// @notice Full breakdown of attestation, Bayesian community score, verified payers, and dispute penalties.
    function evaluateTrust(address entity) external view override returns (TrustEvaluation memory eval) {
        uint256 agentId = _entityToAgentId[entity];
        if (agentId == 0) {
            return TrustEvaluation({
                registered: false,
                attested: false,
                tier: TrustTier.UNREGISTERED,
                effectiveScore: 0,
                attestedScore: 0,
                bayesianCommunityScore: 0,
                agentId: 0,
                activeVoterCount: 0,
                uniqueVerifiedPayers: 0,
                settledVolumeUnits: 0,
                quarantineRejections: 0,
                agentURI: ""
            });
        }

        bool attested = _hasAttestation[agentId];
        uint8 bayesian = _computeBayesianCommunityScore(agentId);
        uint8 effective = _computeEffectiveScore(agentId);

        return TrustEvaluation({
            registered: true,
            attested: attested,
            tier: attested ? TrustTier.ATTESTED_VERIFIED : TrustTier.UNATTESTED_COMMUNITY,
            effectiveScore: effective,
            attestedScore: _attestedScore[agentId],
            bayesianCommunityScore: bayesian,
            agentId: agentId,
            activeVoterCount: _activeVoterCount[agentId],
            uniqueVerifiedPayers: uniqueVerifiedPayers[agentId],
            settledVolumeUnits: settledVolumeUnits[agentId],
            quarantineRejections: quarantineRejections[agentId],
            agentURI: tokenURI(agentId)
        });
    }

    function getVoterFeedback(uint256 agentId, address voter) external view returns (VerifiedFeedback memory) {
        return _voterFeedback[agentId][voter];
    }

    function getAgentVoters(uint256 agentId) external view returns (address[] memory) {
        return _agentVoters[agentId];
    }

    function totalRegisteredAgents() external view returns (uint256) {
        return _nextAgentId - 1;
    }

    function _verifyAndConsumePQ(
        address actor,
        bytes32 action,
        bytes32 paramsHash,
        bytes calldata pqProof
    ) internal {
        bytes32 root = pqRootOf[actor];
        if (root == bytes32(0)) revert InvalidPQRoot(root);

        uint32 leafIndex = PQVerificationLib.extractLeafIndex(pqProof);
        uint256 wordIdx = uint256(leafIndex) >> 8;
        uint256 bitMask = uint256(1) << (uint256(leafIndex) & 255);
        if ((_usedPQLeaves[root][wordIdx] & bitMask) != 0) {
            revert PQLeafAlreadyUsed(root, leafIndex);
        }
        _usedPQLeaves[root][wordIdx] |= bitMask;

        uint256 usedNonce = pqNonceOf[actor]++;
        bytes32 digest = computePQDigest(actor, action, paramsHash, usedNonce);

        bool ok = PQVerificationLib.verifyCompactProof(address(pqVerifier), root, digest, pqProof);
        if (!ok) {
            revert InvalidPQSignature(action, usedNonce, leafIndex);
        }

        emit PQAuthorizationConsumed(actor, root, action, leafIndex, usedNonce, digest);
    }

    function _applyVerifiedFeedback(
        address voter,
        uint256 agentId,
        uint8 score,
        string calldata tag1,
        string calldata tag2,
        string calldata feedbackURI,
        bytes32 feedbackHash
    ) internal {
        address entity = _agentIdToEntity[agentId];
        if (entity == address(0)) revert AgentNotFound(agentId);
        if (score > MAX_SCORE) revert ScoreOutOfRange(score, MAX_SCORE);
        if (voter == entity) revert SelfFeedbackNotAllowed(voter, agentId);
        if (verifiedSettlementCountByPair[voter][entity] == 0) {
            revert NoVerifiedSettlement(voter, entity);
        }

        VerifiedFeedback storage existing = _voterFeedback[agentId][voter];
        if (existing.active) {
            _verifiedScoreSum[agentId] = _verifiedScoreSum[agentId] - existing.score + score;
        } else {
            _verifiedScoreSum[agentId] += score;
            _activeVoterCount[agentId] += 1;
            if (!_knownVoter[agentId][voter]) {
                _knownVoter[agentId][voter] = true;
                _agentVoters[agentId].push(voter);
            }
        }

        _voterFeedback[agentId][voter] = VerifiedFeedback({
            voter: voter,
            score: score,
            active: true,
            updatedAt: uint64(block.timestamp),
            tag1: tag1,
            tag2: tag2,
            feedbackURI: feedbackURI,
            feedbackHash: feedbackHash
        });

        uint8 effective = _computeEffectiveScore(agentId);
        emit VerifiedFeedbackSubmitted(agentId, voter, score, effective, tag1, tag2);
    }

    function _revokeFeedbackFor(address voter, uint256 agentId) internal {
        address entity = _agentIdToEntity[agentId];
        if (entity == address(0)) revert AgentNotFound(agentId);

        VerifiedFeedback storage existing = _voterFeedback[agentId][voter];
        if (!existing.active) revert FeedbackNotActive(agentId, voter);

        _verifiedScoreSum[agentId] -= existing.score;
        _activeVoterCount[agentId] -= 1;
        existing.active = false;
        existing.updatedAt = uint64(block.timestamp);

        uint8 effective = _computeEffectiveScore(agentId);
        emit VerifiedFeedbackRevoked(agentId, voter, effective);
    }

    function _registerEntity(address entity, string calldata agentURI) internal returns (uint256 agentId) {
        if (entity == address(0)) revert ZeroAddress();
        uint256 existingId = _entityToAgentId[entity];
        if (existingId != 0) revert AlreadyRegistered(entity, existingId);

        agentId = _nextAgentId++;
        _safeMint(entity, agentId);
        _setTokenURI(agentId, agentURI);

        emit Registered(agentId, entity, agentURI);
    }

    function _computeBayesianCommunityScore(uint256 agentId) internal view returns (uint8) {
        uint256 voters = _activeVoterCount[agentId];
        uint256 priorScore = _hasAttestation[agentId]
            ? uint256(_attestedScore[agentId])
            : uint256(BAYESIAN_PRIOR_SCORE);
        uint256 numerator = BAYESIAN_PRIOR_WEIGHT * priorScore + _verifiedScoreSum[agentId];
        uint256 denominator = BAYESIAN_PRIOR_WEIGHT + voters;
        return uint8((numerator + (denominator / 2)) / denominator);
    }

    function _computeEffectiveScore(uint256 agentId) internal view returns (uint8) {
        uint8 bayesian = _computeBayesianCommunityScore(agentId);
        uint256 rejections = quarantineRejections[agentId];
        uint256 penalty = rejections > 1 ? (rejections - 1) * 5 : 0;
        if (penalty > 30) penalty = 30;

        if (!_hasAttestation[agentId]) {
            uint256 unattested = uint256(bayesian) > penalty ? uint256(bayesian) - penalty : 0;
            if (unattested > MAX_UNATTESTED_SCORE) {
                unattested = MAX_UNATTESTED_SCORE;
            }
            return uint8(unattested);
        }

        uint256 baseScore = (uint256(_attestedScore[agentId]) * 70 + uint256(bayesian) * 30 + 50) / 100;

        uint256 finalScore = baseScore > penalty ? baseScore - penalty : 0;
        if (finalScore > MAX_SCORE) finalScore = MAX_SCORE;
        return uint8(finalScore);
    }

    /// @dev Synchronize identity mapping and clear attestation on secondary transfers to block reputation laundering.
    function _update(address to, uint256 tokenId, address auth) internal override returns (address) {
        address previousOwner = super._update(to, tokenId, auth);

        if (previousOwner != address(0)) {
            delete _entityToAgentId[previousOwner];
        }

        if (to != address(0)) {
            uint256 existingTargetId = _entityToAgentId[to];
            if (existingTargetId != 0 && existingTargetId != tokenId) {
                revert AlreadyRegistered(to, existingTargetId);
            }
            _entityToAgentId[to] = tokenId;
            _agentIdToEntity[tokenId] = to;

            if (previousOwner != address(0) && _hasAttestation[tokenId]) {
                _hasAttestation[tokenId] = false;
                _attestedScore[tokenId] = 0;
                emit AttestationClearedOnTransfer(tokenId, previousOwner, to);
            }
        } else {
            delete _agentIdToEntity[tokenId];
        }

        return previousOwner;
    }
}
