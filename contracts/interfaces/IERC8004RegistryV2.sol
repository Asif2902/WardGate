// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title IERC8004RegistryV2
/// @notice Sybil-hardened ERC-8004 Identity & Reputation Registry interface for multi-user WardGate vaults.
interface IERC8004RegistryV2 {
    enum TrustTier {
        UNREGISTERED,
        UNATTESTED_COMMUNITY,
        ATTESTED_VERIFIED
    }

    struct TrustEvaluation {
        bool registered;
        bool attested;
        TrustTier tier;
        uint8 effectiveScore;
        uint8 attestedScore;
        uint8 bayesianCommunityScore;
        uint256 agentId;
        uint256 activeVoterCount;
        uint256 uniqueVerifiedPayers;
        uint256 settledVolumeUnits;
        uint256 quarantineRejections;
        string agentURI;
    }

    struct VerifiedFeedback {
        address voter;
        uint8 score;
        bool active;
        uint64 updatedAt;
        string tag1;
        string tag2;
        string feedbackURI;
        bytes32 feedbackHash;
    }

    event Registered(uint256 indexed agentId, address indexed entity, string agentURI);
    event AgentURIUpdated(uint256 indexed agentId, string newAgentURI);
    event AttestorUpdated(address indexed attestor, bool authorized);
    event VaultFactoryUpdated(address indexed previousFactory, address indexed newFactory);
    event AttestationUpdated(
        uint256 indexed agentId,
        address indexed entity,
        uint8 attestedScore,
        bool attested,
        string reason
    );
    event AttestationClearedOnTransfer(uint256 indexed agentId, address indexed from, address indexed to);
    event VerifiedSettlementRecorded(
        uint256 indexed agentId,
        address indexed recipient,
        address indexed vaultOwner,
        address vault,
        uint256 amountUnits,
        bytes32 taskId
    );
    event QuarantineRejectionRecorded(
        uint256 indexed agentId,
        address indexed recipient,
        address indexed vaultOwner,
        address vault,
        uint256 amountUnits,
        bytes32 taskId
    );
    event VerifiedFeedbackSubmitted(
        uint256 indexed agentId,
        address indexed voter,
        uint8 score,
        uint8 newEffectiveScore,
        string tag1,
        string tag2
    );
    event VerifiedFeedbackRevoked(uint256 indexed agentId, address indexed voter, uint8 newEffectiveScore);

    function register(string calldata agentURI) external returns (uint256 agentId);
    function registerFor(address entity, string calldata agentURI) external returns (uint256 agentId);
    function setAgentURI(uint256 agentId, string calldata newAgentURI) external;
    function getAgentURI(uint256 agentId) external view returns (string memory);
    function getAgentId(address entity) external view returns (uint256);
    function isRegistered(address entity) external view returns (bool);
    function getReputationScore(address entity) external view returns (uint8);
    function evaluateTrust(address entity) external view returns (TrustEvaluation memory);
    function recordVerifiedSettlement(
        address vaultOwner,
        address recipient,
        uint256 amountUnits,
        bytes32 taskId
    ) external;
    function recordQuarantineRejection(
        address vaultOwner,
        address recipient,
        uint256 amountUnits,
        bytes32 taskId
    ) external;
}
