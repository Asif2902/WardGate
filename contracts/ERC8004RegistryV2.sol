// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import {ERC721URIStorage} from "@openzeppelin/contracts/token/ERC721/extensions/ERC721URIStorage.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IERC8004RegistryV2} from "./interfaces/IERC8004RegistryV2.sol";
import {IWardGateVaultFactory} from "./interfaces/IWardGateVaultFactory.sol";

/// @title ERC8004RegistryV2
/// @notice Sybil-resistant ERC-8004 Identity & Reputation Registry for WardGate v2.
/// @dev Remediates v1 vulnerabilities by:
///      1. Strictly separating protocol/auditor `attestedScore` from community feedback (feedback can NEVER overwrite attestations).
///      2. Requiring verified on-chain `tUSD8` settlement through a factory-authenticated `WardGateVaultV2` before a user can submit feedback.
///      3. Enforcing 1-vault-owner-1-active-vote per counterparty (replacing rather than stacking repeat reviews).
///      4. Applying Bayesian prior shrinkage and capping unattested entities at `MAX_UNATTESTED_SCORE = 65` (below the 70 default floor).
///      5. Automatically clearing attestation when an ERC-8004 Identity NFT transfers to a new owner (preventing identity laundering).
contract ERC8004RegistryV2 is ERC721URIStorage, Ownable, IERC8004RegistryV2 {
    uint8 public constant MAX_SCORE = 100;
    uint8 public constant MAX_UNATTESTED_SCORE = 65;
    uint8 public constant BAYESIAN_PRIOR_SCORE = 35;
    uint256 public constant BAYESIAN_PRIOR_WEIGHT = 5;
    uint256 public constant MIN_SETTLEMENT_FOR_FEEDBACK = 50_000; // 0.05 tUSD8 (6 decimals)

    IWardGateVaultFactory public vaultFactory;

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

    error ZeroAddress();
    error AlreadyRegistered(address entity, uint256 existingAgentId);
    error EntityNotRegistered(address entity);
    error AgentNotFound(uint256 agentId);
    error ScoreOutOfRange(uint8 provided, uint8 maxAllowed);
    error UnauthorizedActor(address caller);
    error UnauthorizedVault(address caller);
    error SelfFeedbackNotAllowed(address caller, uint256 agentId);
    error NoVerifiedSettlement(address voter, address recipient);
    error FeedbackNotActive(uint256 agentId, address voter);

    constructor(address initialOwner)
        ERC721("WardGate ERC-8004 Identity Registry V2", "WG8004V2")
        Ownable(initialOwner)
    {
        if (initialOwner == address(0)) revert ZeroAddress();
    }

    function setVaultFactory(address newFactory) external onlyOwner {
        if (newFactory == address(0)) revert ZeroAddress();
        address prev = address(vaultFactory);
        vaultFactory = IWardGateVaultFactory(newFactory);
        emit VaultFactoryUpdated(prev, newFactory);
    }

    function setAttestor(address attestor, bool authorized) external onlyOwner {
        if (attestor == address(0)) revert ZeroAddress();
        authorizedAttestors[attestor] = authorized;
        emit AttestorUpdated(attestor, authorized);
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

    /// @notice Assign or update an auditor/protocol attestation score (0-100).
    function setAttestedScore(address entity, uint8 score, string calldata reason) external {
        if (msg.sender != owner() && !authorizedAttestors[msg.sender]) {
            revert UnauthorizedActor(msg.sender);
        }
        if (score > MAX_SCORE) revert ScoreOutOfRange(score, MAX_SCORE);
        uint256 agentId = _entityToAgentId[entity];
        if (agentId == 0) revert EntityNotRegistered(entity);

        _hasAttestation[agentId] = true;
        _attestedScore[agentId] = score;
        emit AttestationUpdated(agentId, entity, score, true, reason);
    }

    /// @notice Remove protocol attestation from an entity, reverting it to the unattested cap (<= 65).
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

    /// @notice Called automatically by genuine WardGateVaultV2 clones when a tUSD8 payment settles.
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

    /// @notice Called automatically by genuine WardGateVaultV2 clones when an owner rejects a quarantined payment.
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

    /// @notice Submit or update a payment-verified review (1 active vote slot per unique vault owner).
    function submitVerifiedFeedback(
        uint256 agentId,
        uint8 score,
        string calldata tag1,
        string calldata tag2,
        string calldata feedbackURI,
        bytes32 feedbackHash
    ) external {
        address entity = _agentIdToEntity[agentId];
        if (entity == address(0)) revert AgentNotFound(agentId);
        if (score > MAX_SCORE) revert ScoreOutOfRange(score, MAX_SCORE);
        if (msg.sender == entity) revert SelfFeedbackNotAllowed(msg.sender, agentId);
        if (verifiedSettlementCountByPair[msg.sender][entity] == 0) {
            revert NoVerifiedSettlement(msg.sender, entity);
        }

        VerifiedFeedback storage existing = _voterFeedback[agentId][msg.sender];
        if (existing.active) {
            _verifiedScoreSum[agentId] = _verifiedScoreSum[agentId] - existing.score + score;
        } else {
            _verifiedScoreSum[agentId] += score;
            _activeVoterCount[agentId] += 1;
            if (!_knownVoter[agentId][msg.sender]) {
                _knownVoter[agentId][msg.sender] = true;
                _agentVoters[agentId].push(msg.sender);
            }
        }

        _voterFeedback[agentId][msg.sender] = VerifiedFeedback({
            voter: msg.sender,
            score: score,
            active: true,
            updatedAt: uint64(block.timestamp),
            tag1: tag1,
            tag2: tag2,
            feedbackURI: feedbackURI,
            feedbackHash: feedbackHash
        });

        uint8 effective = _computeEffectiveScore(agentId);
        emit VerifiedFeedbackSubmitted(agentId, msg.sender, score, effective, tag1, tag2);
    }

    /// @notice Withdraw caller's active feedback vote.
    function revokeVerifiedFeedback(uint256 agentId) external {
        address entity = _agentIdToEntity[agentId];
        if (entity == address(0)) revert AgentNotFound(agentId);

        VerifiedFeedback storage existing = _voterFeedback[agentId][msg.sender];
        if (!existing.active) revert FeedbackNotActive(agentId, msg.sender);

        _verifiedScoreSum[agentId] -= existing.score;
        _activeVoterCount[agentId] -= 1;
        existing.active = false;
        existing.updatedAt = uint64(block.timestamp);

        uint8 effective = _computeEffectiveScore(agentId);
        emit VerifiedFeedbackRevoked(agentId, msg.sender, effective);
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

        // For attested entities, the Bayesian community score is anchored at `attestedScore` (weight 5),
        // ensuring continuity at 0 -> 1 votes and strict monotonicity (positive reviews >= attestedScore
        // never decrease the effective score, while sustained negative community consensus can lower it).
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

            // Reset attestation on transfer between two non-zero wallets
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
