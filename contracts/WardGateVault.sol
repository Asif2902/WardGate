// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IERC8004Registry} from "./interfaces/IERC8004Registry.sol";

/// @title WardGateVault
/// @notice Deterministic, zero-trust on-chain payment firewall for autonomous AI agents settling in tUSD8 (6 decimals).
/// @dev Enforces scoped session keys, velocity cooldowns, per-tx & rolling 24h caps, cryptographic intent binding,
///      ERC-8004 reputation gating with Quarantine Escrow, and single-tx emergency revocation.
contract WardGateVault is Ownable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint64 public constant ROLLING_WINDOW = 24 hours;
    uint8 public constant MAX_REPUTATION_SCORE = 100;

    struct SessionPolicy {
        bool active;
        uint64 expiresAt;
        uint64 cooldownSeconds;
        uint64 lastTxTimestamp;
        uint8 minReputationScore; // 0-100 scale
        uint256 maxPerTx;         // 6 decimals (e.g., 5_000_000 = 5 tUSD8)
        uint256 dailyCap;         // 6 decimals
        uint256 spentToday;       // 6 decimals
        uint64 dayResetTimestamp;
    }

    struct PendingPayment {
        address sessionKey;
        address recipient;
        uint256 amount;
        bytes32 intentHash;
        bool resolved;
    }

    struct QuarantineMeta {
        bytes32 taskId;
        uint8 recipientScore;
        uint8 minRequiredScore;
        uint64 createdAt;
        uint64 resolvedAt;
        bool approved;
    }

    IERC20 public immutable token;
    IERC8004Registry public reputationRegistry;

    mapping(address => SessionPolicy) public sessions;
    address[] private _sessionKeys;
    mapping(address => bool) private _knownSessionKey;

    /// @notice Single-use cryptographic intent approvals: keccak256(abi.encode(taskId, recipient, amount))
    mapping(bytes32 => bool) public approvedIntents;

    /// @notice On-chain Quarantine Queue for payments targeting recipients below minReputationScore
    PendingPayment[] public quarantineQueue;
    mapping(uint256 => QuarantineMeta) public quarantineMeta;

    /// @notice Total tUSD8 reserved for unresolved quarantined payments
    uint256 public reservedForQuarantine;

    event Deposited(address indexed owner, uint256 amount, uint256 newBalance);
    event Withdrawn(address indexed owner, uint256 amount, uint256 newBalance);
    event SessionConfigured(
        address indexed sessionKey,
        uint64 expiresAt,
        uint64 cooldownSeconds,
        uint8 minReputationScore,
        uint256 maxPerTx,
        uint256 dailyCap
    );
    event SessionRevoked(address indexed sessionKey, uint64 revokedAt);
    event IntentApproved(bytes32 indexed intentHash);
    event IntentRevoked(bytes32 indexed intentHash);
    event PaymentExecuted(
        address indexed sessionKey,
        address indexed recipient,
        uint256 amount,
        bytes32 indexed taskId,
        bytes32 intentHash,
        uint8 recipientScore
    );
    event PaymentQuarantined(
        uint256 indexed qId,
        address indexed sessionKey,
        address indexed recipient,
        uint256 amount,
        bytes32 taskId,
        bytes32 intentHash,
        uint8 recipientScore,
        uint8 minRequiredScore
    );
    event QuarantineApproved(uint256 indexed qId, address indexed recipient, uint256 amount, bytes32 taskId);
    event QuarantineRejected(uint256 indexed qId, address indexed recipient, uint256 amount, bytes32 taskId);
    event ReputationRegistryUpdated(address indexed previousRegistry, address indexed newRegistry);

    error ZeroAddress();
    error ZeroAmount();
    error InvalidPolicy(string reason);
    error SessionInactiveOrExpired(address sessionKey, uint64 expiresAt, uint64 currentTimestamp);
    error CooldownActive(uint64 nextAllowedTimestamp, uint64 currentTimestamp);
    error ExceedsPerTxCap(uint256 requested, uint256 maxPerTx);
    error ExceedsDailyCap(uint256 requested, uint256 remainingToday, uint256 dailyCap);
    error IntentMismatch(bytes32 expectedHash);
    error InsufficientVaultBalance(uint256 available, uint256 required);
    error QuarantineItemNotFound(uint256 qId);
    error QuarantineAlreadyResolved(uint256 qId);

    constructor(address token_, address reputationRegistry_, address initialOwner_) Ownable(initialOwner_) {
        if (token_ == address(0) || reputationRegistry_ == address(0) || initialOwner_ == address(0)) {
            revert ZeroAddress();
        }
        token = IERC20(token_);
        reputationRegistry = IERC8004Registry(reputationRegistry_);
    }

    /// @notice Deposit tUSD8 liquidity into the vault. Requires prior ERC-20 allowance.
    function deposit(uint256 amount) external onlyOwner nonReentrant {
        if (amount == 0) revert ZeroAmount();
        token.safeTransferFrom(msg.sender, address(this), amount);
        emit Deposited(msg.sender, amount, token.balanceOf(address(this)));
    }

    /// @notice Withdraw unreserved tUSD8 liquidity back to the vault owner.
    function withdraw(uint256 amount) external onlyOwner nonReentrant {
        if (amount == 0) revert ZeroAmount();
        uint256 available = availableBalance();
        if (available < amount) {
            revert InsufficientVaultBalance(available, amount);
        }
        token.safeTransfer(msg.sender, amount);
        emit Withdrawn(msg.sender, amount, token.balanceOf(address(this)));
    }

    /// @notice Configure or update a scoped ephemeral session key policy.
    function configureSession(
        address sessionKey,
        uint64 expiresAt,
        uint64 cooldownSeconds,
        uint8 minReputationScore,
        uint256 maxPerTx,
        uint256 dailyCap
    ) external onlyOwner {
        if (sessionKey == address(0)) revert ZeroAddress();
        if (expiresAt <= block.timestamp) revert InvalidPolicy("Expiry must be in the future");
        if (minReputationScore > MAX_REPUTATION_SCORE) {
            revert InvalidPolicy("minReputationScore must be <= 100");
        }
        if (maxPerTx == 0) revert InvalidPolicy("maxPerTx must be > 0");
        if (dailyCap < maxPerTx) revert InvalidPolicy("dailyCap must be >= maxPerTx");

        SessionPolicy storage policy = sessions[sessionKey];

        // Preserve active 24-hour window accounting if updating an existing session; reset if new or rolled over.
        if (policy.dayResetTimestamp == 0 || block.timestamp >= policy.dayResetTimestamp) {
            policy.spentToday = 0;
            policy.dayResetTimestamp = uint64(block.timestamp) + ROLLING_WINDOW;
        }

        policy.active = true;
        policy.expiresAt = expiresAt;
        policy.cooldownSeconds = cooldownSeconds;
        policy.minReputationScore = minReputationScore;
        policy.maxPerTx = maxPerTx;
        policy.dailyCap = dailyCap;

        if (!_knownSessionKey[sessionKey]) {
            _knownSessionKey[sessionKey] = true;
            _sessionKeys.push(sessionKey);
        }

        emit SessionConfigured(sessionKey, expiresAt, cooldownSeconds, minReputationScore, maxPerTx, dailyCap);
    }

    /// @notice Pre-approve a single-use cryptographic task intent hash: keccak256(abi.encode(taskId, recipient, amount)).
    function approveIntent(bytes32 intentHash) external onlyOwner {
        if (intentHash == bytes32(0)) revert InvalidPolicy("Empty intentHash");
        approvedIntents[intentHash] = true;
        emit IntentApproved(intentHash);
    }

    /// @notice Cancel an unused pre-approved intent hash.
    function revokeIntent(bytes32 intentHash) external onlyOwner {
        if (intentHash == bytes32(0)) revert InvalidPolicy("Empty intentHash");
        delete approvedIntents[intentHash];
        emit IntentRevoked(intentHash);
    }

    /// @notice Execute an autonomous agent payment under strict 6-step deterministic firewall rules.
    function executeAgentPayment(address recipient, uint256 amount, bytes32 taskId) external nonReentrant {
        if (recipient == address(0)) revert ZeroAddress();
        if (amount == 0) revert ZeroAmount();

        SessionPolicy storage policy = sessions[msg.sender];

        // 1. Session active & not expired
        if (!policy.active || block.timestamp >= policy.expiresAt) {
            revert SessionInactiveOrExpired(msg.sender, policy.expiresAt, uint64(block.timestamp));
        }

        // 2. Cooldown velocity breaker
        if (policy.lastTxTimestamp != 0) {
            uint64 nextAllowed = policy.lastTxTimestamp + policy.cooldownSeconds;
            if (block.timestamp < nextAllowed) {
                revert CooldownActive(nextAllowed, uint64(block.timestamp));
            }
        }

        // 3. Per-transaction ceiling
        if (amount > policy.maxPerTx) {
            revert ExceedsPerTxCap(amount, policy.maxPerTx);
        }

        // 4. Rolling 24-hour daily cap (auto-resets after 24h)
        if (block.timestamp >= policy.dayResetTimestamp) {
            policy.spentToday = 0;
            policy.dayResetTimestamp = uint64(block.timestamp) + ROLLING_WINDOW;
        }
        uint256 remainingToday = policy.dailyCap > policy.spentToday
            ? policy.dailyCap - policy.spentToday
            : 0;
        if (amount > remainingToday) {
            revert ExceedsDailyCap(amount, remainingToday, policy.dailyCap);
        }

        // 5. Cryptographic intent hash binding & single-use consumption
        bytes32 intentHash = keccak256(abi.encode(taskId, recipient, amount));
        if (!approvedIntents[intentHash]) {
            revert IntentMismatch(intentHash);
        }
        delete approvedIntents[intentHash];

        // Ensure unreserved vault balance can fund this payment
        uint256 available = availableBalance();
        if (available < amount) {
            revert InsufficientVaultBalance(available, amount);
        }

        // 6. ERC-8004 Reputation Registry check
        uint8 score = reputationRegistry.getReputationScore(recipient);
        if (score < policy.minReputationScore) {
            uint256 qId = quarantineQueue.length;
            reservedForQuarantine += amount;

            quarantineQueue.push(
                PendingPayment({
                    sessionKey: msg.sender,
                    recipient: recipient,
                    amount: amount,
                    intentHash: intentHash,
                    resolved: false
                })
            );
            quarantineMeta[qId] = QuarantineMeta({
                taskId: taskId,
                recipientScore: score,
                minRequiredScore: policy.minReputationScore,
                createdAt: uint64(block.timestamp),
                resolvedAt: 0,
                approved: false
            });

            emit PaymentQuarantined(
                qId,
                msg.sender,
                recipient,
                amount,
                taskId,
                intentHash,
                score,
                policy.minReputationScore
            );
            return;
        }

        // Trusted counterparty: record spend/timestamp and settle tUSD8 autonomously
        policy.spentToday += amount;
        policy.lastTxTimestamp = uint64(block.timestamp);

        token.safeTransfer(recipient, amount);
        emit PaymentExecuted(msg.sender, recipient, amount, taskId, intentHash, score);
    }

    /// @notice Owner approves a quarantined payment, releasing escrowed tUSD8 to the recipient.
    function approveQuarantined(uint256 qId) external onlyOwner nonReentrant {
        if (qId >= quarantineQueue.length) revert QuarantineItemNotFound(qId);

        PendingPayment storage item = quarantineQueue[qId];
        if (item.resolved) revert QuarantineAlreadyResolved(qId);

        QuarantineMeta storage meta = quarantineMeta[qId];
        item.resolved = true;
        meta.resolvedAt = uint64(block.timestamp);
        meta.approved = true;
        reservedForQuarantine -= item.amount;

        token.safeTransfer(item.recipient, item.amount);

        uint8 currentScore = reputationRegistry.getReputationScore(item.recipient);
        emit QuarantineApproved(qId, item.recipient, item.amount, meta.taskId);
        emit PaymentExecuted(
            item.sessionKey,
            item.recipient,
            item.amount,
            meta.taskId,
            item.intentHash,
            currentScore
        );
    }

    /// @notice Owner rejects a quarantined payment, unlocking reserved tUSD8 back to available vault liquidity.
    function rejectQuarantined(uint256 qId) external onlyOwner nonReentrant {
        if (qId >= quarantineQueue.length) revert QuarantineItemNotFound(qId);

        PendingPayment storage item = quarantineQueue[qId];
        if (item.resolved) revert QuarantineAlreadyResolved(qId);

        QuarantineMeta storage meta = quarantineMeta[qId];
        item.resolved = true;
        meta.resolvedAt = uint64(block.timestamp);
        meta.approved = false;
        reservedForQuarantine -= item.amount;

        emit QuarantineRejected(qId, item.recipient, item.amount, meta.taskId);
    }

    /// @notice Emergency 1-tx kill-switch immediately disabling an agent session key.
    function emergencyRevoke(address sessionKey) external onlyOwner {
        if (sessionKey == address(0)) revert ZeroAddress();
        sessions[sessionKey].active = false;
        emit SessionRevoked(sessionKey, uint64(block.timestamp));
    }

    /// @notice Update the ERC-8004 reputation registry address (e.g., to point to an official QDay registry adapter).
    function setReputationRegistry(address newRegistry) external onlyOwner {
        if (newRegistry == address(0)) revert ZeroAddress();
        address previous = address(reputationRegistry);
        reputationRegistry = IERC8004Registry(newRegistry);
        emit ReputationRegistryUpdated(previous, newRegistry);
    }

    /// @notice Pure helper mirroring WardGateVault's exact intent hash calculation.
    function computeIntentHash(bytes32 taskId, address recipient, uint256 amount)
        external
        pure
        returns (bytes32)
    {
        return keccak256(abi.encode(taskId, recipient, amount));
    }

    /// @notice Total tUSD8 held by this vault (available + quarantined escrow).
    function vaultBalance() external view returns (uint256) {
        return token.balanceOf(address(this));
    }

    /// @notice Unreserved tUSD8 liquidity available for autonomous execution or owner withdrawal.
    function availableBalance() public view returns (uint256) {
        uint256 bal = token.balanceOf(address(this));
        return bal > reservedForQuarantine ? bal - reservedForQuarantine : 0;
    }

    function getQuarantineCount() external view returns (uint256) {
        return quarantineQueue.length;
    }

    /// @notice Returns IDs of all unresolved quarantined payments for live UI rendering.
    function getPendingQuarantineIds() external view returns (uint256[] memory ids) {
        uint256 total = quarantineQueue.length;
        uint256 pendingCount = 0;
        for (uint256 i = 0; i < total; i++) {
            if (!quarantineQueue[i].resolved) {
                pendingCount++;
            }
        }

        ids = new uint256[](pendingCount);
        uint256 idx = 0;
        for (uint256 i = 0; i < total; i++) {
            if (!quarantineQueue[i].resolved) {
                ids[idx++] = i;
            }
        }
    }

    function getQuarantineItem(uint256 qId)
        external
        view
        returns (PendingPayment memory payment, QuarantineMeta memory meta)
    {
        if (qId >= quarantineQueue.length) revert QuarantineItemNotFound(qId);
        return (quarantineQueue[qId], quarantineMeta[qId]);
    }

    function getSessionKeys() external view returns (address[] memory) {
        return _sessionKeys;
    }

    /// @notice Live computed session telemetry (accounts for 24h rolling window expiry and active cooldown).
    function getSessionStatus(address sessionKey)
        external
        view
        returns (
            bool activeNow,
            uint256 effectiveSpentToday,
            uint256 remainingToday,
            uint64 cooldownRemaining,
            uint64 nextResetTimestamp
        )
    {
        SessionPolicy memory policy = sessions[sessionKey];
        activeNow = policy.active && block.timestamp < policy.expiresAt;

        if (policy.dayResetTimestamp == 0 || block.timestamp >= policy.dayResetTimestamp) {
            effectiveSpentToday = 0;
            nextResetTimestamp = uint64(block.timestamp) + ROLLING_WINDOW;
        } else {
            effectiveSpentToday = policy.spentToday;
            nextResetTimestamp = policy.dayResetTimestamp;
        }

        remainingToday = policy.dailyCap > effectiveSpentToday
            ? policy.dailyCap - effectiveSpentToday
            : 0;

        if (policy.lastTxTimestamp != 0) {
            uint64 nextAllowed = policy.lastTxTimestamp + policy.cooldownSeconds;
            if (block.timestamp < nextAllowed) {
                cooldownRemaining = nextAllowed - uint64(block.timestamp);
            }
        }
    }
}
