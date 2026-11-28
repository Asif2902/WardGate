// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import {ERC721URIStorage} from "@openzeppelin/contracts/token/ERC721/extensions/ERC721URIStorage.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IERC8004Registry} from "./interfaces/IERC8004Registry.sol";

/// @title ERC8004Registry
/// @notice On-chain ERC-8004 Identity (ERC-721) and Reputation Registry storing normalized 0-100 trust scores.
/// @dev Queried deterministically by WardGateVault before settling autonomous tUSD8 payments.
contract ERC8004Registry is ERC721URIStorage, Ownable, IERC8004Registry {
    uint8 public constant MAX_SCORE = 100;

    uint256 private _nextAgentId = 1;
    mapping(address => uint256) private _entityToAgentId;
    mapping(uint256 => address) private _agentIdToEntity;
    mapping(uint256 => uint8) private _scores;

    mapping(uint256 => Feedback[]) private _feedbacks;
    mapping(uint256 => uint256) private _feedbackScoreSum;
    mapping(uint256 => uint256) private _activeFeedbackCount;

    mapping(address => bool) public authorizedAttestors;

    error ZeroAddress();
    error AlreadyRegistered(address entity, uint256 existingAgentId);
    error EntityNotRegistered(address entity);
    error AgentNotFound(uint256 agentId);
    error ScoreOutOfRange(uint8 provided, uint8 maxAllowed);
    error UnauthorizedActor(address caller);
    error SelfFeedbackNotAllowed(address caller, uint256 agentId);
    error FeedbackNotFound(uint256 agentId, uint256 feedbackIndex);
    error FeedbackAlreadyRevoked(uint256 agentId, uint256 feedbackIndex);

    constructor(address initialOwner)
        ERC721("WardGate ERC-8004 Identity Registry", "WG8004")
        Ownable(initialOwner)
    {
        if (initialOwner == address(0)) revert ZeroAddress();
    }

    /// @notice Self-register caller as an ERC-8004 agent/merchant identity NFT.
    function register(string calldata agentURI) external override returns (uint256 agentId) {
        return _registerEntity(msg.sender, agentURI);
    }

    /// @notice Owner registers a merchant/agent address as an ERC-8004 identity NFT.
    function registerFor(address entity, string calldata agentURI)
        external
        override
        onlyOwner
        returns (uint256 agentId)
    {
        return _registerEntity(entity, agentURI);
    }

    /// @notice Update metadata URI for an existing registered agent identity.
    function setAgentURI(uint256 agentId, string calldata newAgentURI) external override {
        address entity = _agentIdToEntity[agentId];
        if (entity == address(0)) revert AgentNotFound(agentId);
        if (msg.sender != entity && msg.sender != owner()) {
            revert UnauthorizedActor(msg.sender);
        }

        _setTokenURI(agentId, newAgentURI);
        emit AgentURIUpdated(agentId, newAgentURI);
    }

    /// @notice Grant or revoke reputation attestor permissions.
    function setAttestor(address attestor, bool authorized) external onlyOwner {
        if (attestor == address(0)) revert ZeroAddress();
        authorizedAttestors[attestor] = authorized;
        emit AttestorUpdated(attestor, authorized);
    }

    /// @notice Set normalized 0-100 trust score directly by owner or authorized attestor.
    function setScore(address entity, uint8 score, string calldata reason) external {
        if (msg.sender != owner() && !authorizedAttestors[msg.sender]) {
            revert UnauthorizedActor(msg.sender);
        }
        if (score > MAX_SCORE) revert ScoreOutOfRange(score, MAX_SCORE);

        uint256 agentId = _entityToAgentId[entity];
        if (agentId == 0) revert EntityNotRegistered(entity);

        _scores[agentId] = score;
        emit ReputationUpdated(agentId, entity, score, reason);
    }

    /// @notice Submit on-chain ERC-8004 feedback (0-100) for a registered agent/merchant.
    function giveFeedback(
        uint256 agentId,
        uint8 score,
        string calldata tag1,
        string calldata tag2,
        string calldata feedbackURI,
        bytes32 feedbackHash
    ) external returns (uint256 feedbackIndex) {
        address entity = _agentIdToEntity[agentId];
        if (entity == address(0)) revert AgentNotFound(agentId);
        if (score > MAX_SCORE) revert ScoreOutOfRange(score, MAX_SCORE);
        if (msg.sender == entity) revert SelfFeedbackNotAllowed(msg.sender, agentId);

        feedbackIndex = _feedbacks[agentId].length;
        _feedbacks[agentId].push(
            Feedback({
                client: msg.sender,
                score: score,
                isRevoked: false,
                timestamp: uint64(block.timestamp),
                tag1: tag1,
                tag2: tag2,
                feedbackURI: feedbackURI,
                feedbackHash: feedbackHash
            })
        );

        _feedbackScoreSum[agentId] += score;
        _activeFeedbackCount[agentId] += 1;

        uint8 newScore = _computeAverageScore(agentId);
        _scores[agentId] = newScore;

        emit FeedbackGiven(agentId, msg.sender, feedbackIndex, score, tag1, tag2);
        emit ReputationUpdated(agentId, entity, newScore, "feedback_submitted");
    }

    /// @notice Revoke a previously submitted feedback entry and recalculate the normalized score.
    function revokeFeedback(uint256 agentId, uint256 feedbackIndex) external {
        address entity = _agentIdToEntity[agentId];
        if (entity == address(0)) revert AgentNotFound(agentId);
        if (feedbackIndex >= _feedbacks[agentId].length) {
            revert FeedbackNotFound(agentId, feedbackIndex);
        }

        Feedback storage fb = _feedbacks[agentId][feedbackIndex];
        if (msg.sender != fb.client && msg.sender != owner()) {
            revert UnauthorizedActor(msg.sender);
        }
        if (fb.isRevoked) revert FeedbackAlreadyRevoked(agentId, feedbackIndex);

        fb.isRevoked = true;
        _feedbackScoreSum[agentId] -= fb.score;
        _activeFeedbackCount[agentId] -= 1;

        uint8 newScore = _computeAverageScore(agentId);
        _scores[agentId] = newScore;

        emit FeedbackRevoked(agentId, fb.client, feedbackIndex);
        emit ReputationUpdated(agentId, entity, newScore, "feedback_revoked");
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

    /// @notice Returns 0-100 trust score for an entity (0 if unregistered).
    function getReputationScore(address entity) external view override returns (uint8) {
        uint256 agentId = _entityToAgentId[entity];
        if (agentId == 0) return 0;
        return _scores[agentId];
    }

    /// @notice Returns full ERC-8004 identity and reputation metadata for UI/API inspection.
    function getReputationDetails(address entity)
        external
        view
        returns (
            bool registered,
            uint256 agentId,
            uint8 score,
            uint256 activeFeedbackCount,
            uint256 totalFeedbackCount,
            string memory agentURI
        )
    {
        agentId = _entityToAgentId[entity];
        if (agentId == 0) {
            return (false, 0, 0, 0, 0, "");
        }
        return (
            true,
            agentId,
            _scores[agentId],
            _activeFeedbackCount[agentId],
            _feedbacks[agentId].length,
            tokenURI(agentId)
        );
    }

    function getFeedback(uint256 agentId, uint256 feedbackIndex) external view returns (Feedback memory) {
        if (_agentIdToEntity[agentId] == address(0)) revert AgentNotFound(agentId);
        if (feedbackIndex >= _feedbacks[agentId].length) {
            revert FeedbackNotFound(agentId, feedbackIndex);
        }
        return _feedbacks[agentId][feedbackIndex];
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

    function _computeAverageScore(uint256 agentId) internal view returns (uint8) {
        uint256 count = _activeFeedbackCount[agentId];
        if (count == 0) return 0;
        return uint8((_feedbackScoreSum[agentId] + (count / 2)) / count);
    }

    /// @dev Keep _entityToAgentId and _agentIdToEntity strictly synchronized on mint, transfer, and burn.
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
        } else {
            delete _agentIdToEntity[tokenId];
        }

        return previousOwner;
    }
}
