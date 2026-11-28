// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title IERC8004Registry
/// @notice Interface for ERC-8004 Trustless Agents Identity (ERC-721) and Reputation Registry.
interface IERC8004Registry {
    struct Feedback {
        address client;
        uint8 score;
        bool isRevoked;
        uint64 timestamp;
        string tag1;
        string tag2;
        string feedbackURI;
        bytes32 feedbackHash;
    }

    event Registered(uint256 indexed agentId, address indexed entity, string agentURI);
    event AgentURIUpdated(uint256 indexed agentId, string newAgentURI);
    event FeedbackGiven(
        uint256 indexed agentId,
        address indexed client,
        uint256 indexed feedbackIndex,
        uint8 score,
        string tag1,
        string tag2
    );
    event FeedbackRevoked(uint256 indexed agentId, address indexed client, uint256 indexed feedbackIndex);
    event ReputationUpdated(uint256 indexed agentId, address indexed entity, uint8 newScore, string reason);
    event AttestorUpdated(address indexed attestor, bool authorized);

    function register(string calldata agentURI) external returns (uint256 agentId);
    function registerFor(address entity, string calldata agentURI) external returns (uint256 agentId);
    function setAgentURI(uint256 agentId, string calldata newAgentURI) external;
    function getAgentURI(uint256 agentId) external view returns (string memory);
    function getAgentId(address entity) external view returns (uint256);
    function isRegistered(address entity) external view returns (bool);
    function getReputationScore(address entity) external view returns (uint8);
}
