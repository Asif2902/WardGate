// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Permit.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Initializable} from "@openzeppelin/contracts/proxy/utils/Initializable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {IERC1271} from "@openzeppelin/contracts/interfaces/IERC1271.sol";
import {IERC8004RegistryV2} from "./interfaces/IERC8004RegistryV2.sol";

/// @title WardGateVaultV2
/// @notice Isolated, non-custodial smart vault clone for multi-user AI agent payments in 6-decimal tUSD8.
/// @dev Deployed per user via EIP-1167 minimal proxy clones (`WardGateVaultFactory`).
///      Supports Automatic vs. Manual Approval modes, per-tx + rolling Daily/Weekly/Monthly spending limits,
///      auto-approve ceilings, recipient allowlist/denylist, Sybil-hardened ERC-8004 trust routing,
///      budget-reserved Quarantine Escrow, EIP-2612 permit deposits, and gasless EIP-712 session signatures.
contract WardGateVaultV2 is Initializable, Ownable, ReentrancyGuard, EIP712, IERC1271 {
    using SafeERC20 for IERC20;

    uint64 public constant DAY_WINDOW = 1 days;
    uint64 public constant WEEK_WINDOW = 7 days;
    uint64 public constant MONTH_WINDOW = 30 days;
    uint8 public constant MAX_REPUTATION_SCORE = 100;
    bytes4 private constant ERC1271_MAGIC_VALUE = 0x1626ba7e;

    bytes32 public constant AGENT_PAYMENT_TYPEHASH =
        keccak256(
            "AgentPaymentRequest(address sessionKey,address recipient,uint256 amount,bytes32 taskId,uint64 deadline)"
        );

    enum PaymentMode {
        AUTOMATIC,
        MANUAL_APPROVAL
    }

    enum QuarantineReason {
        LOW_TRUST_SCORE,
        MANUAL_MODE,
        ABOVE_AUTO_CEILING
    }

    struct SessionConfigInput {
        address sessionKey;
        uint64 expiresAt;
        uint64 cooldownSeconds;
        uint8 minReputationScore;
        uint256 maxPerTx;
        uint256 autoApproveMaxTx; // 0 defaults to maxPerTx
        uint256 dailyCap;         // 0 = unlimited
        uint256 weeklyCap;        // 0 = unlimited
        uint256 monthlyCap;       // 0 = unlimited
        bool allowlistOnly;
        bool requirePreApprovedIntent;
    }

    struct SessionPolicy {
        bool active;
        bool allowlistOnly;
        bool requirePreApprovedIntent;
        uint8 minReputationScore;
        uint64 expiresAt;
        uint64 cooldownSeconds;
        uint64 lastTxTimestamp;
        uint64 dayResetAt;
        uint64 weekResetAt;
        uint64 monthResetAt;
        uint256 maxPerTx;
        uint256 autoApproveMaxTx;
        uint256 dailyCap;
        uint256 weeklyCap;
        uint256 monthlyCap;
        uint256 spentDay;
        uint256 spentWeek;
        uint256 spentMonth;
    }

    struct AgentPaymentRequest {
        address sessionKey;
        address recipient;
        uint256 amount;
        bytes32 taskId;
        uint64 deadline;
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
        QuarantineReason reason;
        uint64 createdAt;
        uint64 resolvedAt;
        uint64 dayWindowAtCreation;
        uint64 weekWindowAtCreation;
        uint64 monthWindowAtCreation;
        bool approved;
    }

    struct SessionStatusView {
        bool activeNow;
        bool allowlistOnly;
        bool requirePreApprovedIntent;
        uint8 minReputationScore;
        uint64 expiresAt;
        uint64 cooldownSeconds;
        uint64 cooldownRemaining;
        uint64 dayResetAt;
        uint64 weekResetAt;
        uint64 monthResetAt;
        uint256 maxPerTx;
        uint256 autoApproveMaxTx;
        uint256 dailyCap;
        uint256 effectiveSpentDay;
        uint256 remainingDay;
        uint256 weeklyCap;
        uint256 effectiveSpentWeek;
        uint256 remainingWeek;
        uint256 monthlyCap;
        uint256 effectiveSpentMonth;
        uint256 remainingMonth;
    }

    struct VaultSnapshot {
        address vaultOwner;
        PaymentMode paymentMode;
        uint256 vaultTotal;
        uint256 vaultAvailable;
        uint256 reservedQuarantine;
        uint256 pendingQuarantineCount;
        uint256 totalQuarantineCount;
        uint256 sessionKeyCount;
        SessionStatusView session;
    }

    IERC20 public token;
    IERC8004RegistryV2 public reputationRegistry;
    address public factory;
    PaymentMode public paymentMode;

    mapping(address => SessionPolicy) public sessions;
    address[] private _sessionKeys;
    mapping(address => bool) private _knownSessionKey;

    mapping(address => bool) public allowlistedRecipients;
    mapping(address => bool) public denylistedRecipients;

    mapping(bytes32 => bool) public usedTaskIds;
    mapping(bytes32 => bool) public approvedIntents;

    PendingPayment[] public quarantineQueue;
    mapping(uint256 => QuarantineMeta) public quarantineMeta;
    uint256[] private _pendingQuarantineIds;
    mapping(uint256 => uint256) private _pendingIndexPlusOne;

    uint256 public reservedForQuarantine;

    event Deposited(address indexed owner, uint256 amount, uint256 newBalance);
    event Withdrawn(address indexed owner, uint256 amount, uint256 newBalance);
    event PaymentModeUpdated(PaymentMode previousMode, PaymentMode newMode);
    event SessionConfigured(
        address indexed sessionKey,
        uint64 expiresAt,
        uint64 cooldownSeconds,
        uint8 minReputationScore,
        uint256 maxPerTx,
        uint256 autoApproveMaxTx,
        uint256 dailyCap,
        uint256 weeklyCap,
        uint256 monthlyCap,
        bool allowlistOnly,
        bool requirePreApprovedIntent
    );
    event SessionRevoked(address indexed sessionKey, uint64 revokedAt);
    event RecipientAllowlistUpdated(address indexed recipient, bool allowed);
    event RecipientDenylistUpdated(address indexed recipient, bool denied);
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
        uint8 minRequiredScore,
        QuarantineReason reason
    );
    event QuarantineApproved(uint256 indexed qId, address indexed recipient, uint256 amount, bytes32 taskId);
    event QuarantineRejected(uint256 indexed qId, address indexed recipient, uint256 amount, bytes32 taskId);
    event ReputationRegistryUpdated(address indexed previousRegistry, address indexed newRegistry);

    error ZeroAddress();
    error ZeroAmount();
    error InvalidPolicy(string reason);
    error SessionInactiveOrExpired(address sessionKey, uint64 expiresAt, uint64 currentTimestamp);
    error SignatureExpired(uint64 deadline, uint64 currentTimestamp);
    error InvalidSessionSignature(address expectedSessionKey, address recoveredSigner);
    error RecipientDenylisted(address recipient);
    error RecipientNotAllowlisted(address recipient);
    error TaskAlreadyProcessed(bytes32 taskId);
    error CooldownActive(uint64 nextAllowedTimestamp, uint64 currentTimestamp);
    error ExceedsPerTxCap(uint256 requested, uint256 maxPerTx);
    error ExceedsDailyCap(uint256 requested, uint256 remainingDay, uint256 dailyCap);
    error ExceedsWeeklyCap(uint256 requested, uint256 remainingWeek, uint256 weeklyCap);
    error ExceedsMonthlyCap(uint256 requested, uint256 remainingMonth, uint256 monthlyCap);
    error IntentMismatch(bytes32 expectedHash);
    error InsufficientVaultBalance(uint256 available, uint256 required);
    error QuarantineItemNotFound(uint256 qId);
    error QuarantineAlreadyResolved(uint256 qId);

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() Ownable(address(0xdEaD)) EIP712("WardGateVaultV2", "2") {
        _disableInitializers();
    }

    /// @notice Initialize a freshly cloned user smart vault (optionally configuring an initial agent session in 1 tx).
    function initialize(
        address token_,
        address reputationRegistry_,
        address factory_,
        address initialOwner_,
        PaymentMode initialMode_,
        SessionConfigInput calldata initialSession_
    ) external initializer {
        if (token_ == address(0) || reputationRegistry_ == address(0) || initialOwner_ == address(0)) {
            revert ZeroAddress();
        }
        token = IERC20(token_);
        reputationRegistry = IERC8004RegistryV2(reputationRegistry_);
        factory = factory_;
        paymentMode = initialMode_;
        _transferOwnership(initialOwner_);

        if (initialSession_.sessionKey != address(0)) {
            _applySessionConfig(initialSession_);
        }
    }

    /// @notice Deposit tUSD8 liquidity into this user's vault (requires prior ERC-20 allowance).
    function deposit(uint256 amount) external onlyOwner nonReentrant {
        if (amount == 0) revert ZeroAmount();
        token.safeTransferFrom(msg.sender, address(this), amount);
        emit Deposited(msg.sender, amount, token.balanceOf(address(this)));
    }

    /// @notice 1-step deposit using tUSD8 native EIP-2612 permit signature.
    function depositWithPermit(
        uint256 amount,
        uint256 deadline,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external onlyOwner nonReentrant {
        if (amount == 0) revert ZeroAmount();
        try IERC20Permit(address(token)).permit(msg.sender, address(this), amount, deadline, v, r, s) {} catch {}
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

    /// @notice Switch vault between AUTOMATIC mode and strict MANUAL_APPROVAL mode.
    function setPaymentMode(PaymentMode newMode) external onlyOwner {
        PaymentMode prev = paymentMode;
        paymentMode = newMode;
        emit PaymentModeUpdated(prev, newMode);
    }

    /// @notice Configure or update a scoped AI agent session key and its spending limits.
    function configureSession(SessionConfigInput calldata cfg) external onlyOwner {
        _applySessionConfig(cfg);
    }

    /// @notice Add or remove a counterparty on this vault's trusted allowlist.
    function setRecipientAllowlist(address recipient, bool allowed) external onlyOwner {
        if (recipient == address(0)) revert ZeroAddress();
        if (allowed && denylistedRecipients[recipient]) {
            denylistedRecipients[recipient] = false;
            emit RecipientDenylistUpdated(recipient, false);
        }
        allowlistedRecipients[recipient] = allowed;
        emit RecipientAllowlistUpdated(recipient, allowed);
    }

    /// @notice Add or remove a counterparty on this vault's hard denylist.
    function setRecipientDenylist(address recipient, bool denied) external onlyOwner {
        if (recipient == address(0)) revert ZeroAddress();
        if (denied && allowlistedRecipients[recipient]) {
            allowlistedRecipients[recipient] = false;
            emit RecipientAllowlistUpdated(recipient, false);
        }
        denylistedRecipients[recipient] = denied;
        emit RecipientDenylistUpdated(recipient, denied);
    }

    /// @notice Pre-approve a single-use cryptographic task intent hash: keccak256(abi.encode(taskId, recipient, amount)).
    function approveIntent(bytes32 intentHash) external onlyOwner {
        if (intentHash == bytes32(0)) revert InvalidPolicy("Empty intentHash");
        approvedIntents[intentHash] = true;
        emit IntentApproved(intentHash);
    }

    function revokeIntent(bytes32 intentHash) external onlyOwner {
        if (intentHash == bytes32(0)) revert InvalidPolicy("Empty intentHash");
        delete approvedIntents[intentHash];
        emit IntentRevoked(intentHash);
    }

    /// @notice Direct agent payment entrypoint when `msg.sender` is the scoped session key.
    function executeAgentPayment(address recipient, uint256 amount, bytes32 taskId) external nonReentrant {
        _processAgentPayment(msg.sender, recipient, amount, taskId);
    }

    /// @notice Gasless relayed agent payment entrypoint verified via EIP-712 signature from the scoped session key.
    function executeRelayedAgentPayment(
        AgentPaymentRequest calldata req,
        bytes calldata signature
    ) external nonReentrant {
        if (req.sessionKey == address(0)) revert ZeroAddress();
        if (block.timestamp > req.deadline) {
            revert SignatureExpired(req.deadline, uint64(block.timestamp));
        }

        bytes32 structHash = keccak256(
            abi.encode(
                AGENT_PAYMENT_TYPEHASH,
                req.sessionKey,
                req.recipient,
                req.amount,
                req.taskId,
                req.deadline
            )
        );
        bytes32 digest = _hashTypedDataV4(structHash);
        address recovered = ECDSA.recover(digest, signature);
        if (recovered != req.sessionKey) {
            revert InvalidSessionSignature(req.sessionKey, recovered);
        }

        _processAgentPayment(req.sessionKey, req.recipient, req.amount, req.taskId);
    }

    /// @notice Owner approves a pending payment (from Manual Mode, Low Trust, or Above Auto-Ceiling), settling tUSD8.
    function approveQuarantined(uint256 qId) external onlyOwner nonReentrant {
        if (qId >= quarantineQueue.length) revert QuarantineItemNotFound(qId);

        PendingPayment storage item = quarantineQueue[qId];
        if (item.resolved) revert QuarantineAlreadyResolved(qId);

        QuarantineMeta storage meta = quarantineMeta[qId];
        item.resolved = true;
        meta.resolvedAt = uint64(block.timestamp);
        meta.approved = true;
        reservedForQuarantine -= item.amount;
        _removePendingId(qId);

        token.safeTransfer(item.recipient, item.amount);

        uint8 currentScore = reputationRegistry.getReputationScore(item.recipient);
        try reputationRegistry.recordVerifiedSettlement(owner(), item.recipient, item.amount, meta.taskId) {} catch {}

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

    /// @notice Owner rejects a pending payment, unlocking reserved tUSD8 and refunding active window budgets.
    function rejectQuarantined(uint256 qId) external onlyOwner nonReentrant {
        if (qId >= quarantineQueue.length) revert QuarantineItemNotFound(qId);

        PendingPayment storage item = quarantineQueue[qId];
        if (item.resolved) revert QuarantineAlreadyResolved(qId);

        QuarantineMeta storage meta = quarantineMeta[qId];
        item.resolved = true;
        meta.resolvedAt = uint64(block.timestamp);
        meta.approved = false;
        reservedForQuarantine -= item.amount;
        _removePendingId(qId);

        // Refund reserved window spend if still within the same window in which the item was queued
        SessionPolicy storage policy = sessions[item.sessionKey];
        if (policy.dayResetAt == meta.dayWindowAtCreation && policy.spentDay >= item.amount) {
            policy.spentDay -= item.amount;
        }
        if (policy.weekResetAt == meta.weekWindowAtCreation && policy.spentWeek >= item.amount) {
            policy.spentWeek -= item.amount;
        }
        if (policy.monthResetAt == meta.monthWindowAtCreation && policy.spentMonth >= item.amount) {
            policy.spentMonth -= item.amount;
        }

        if (meta.reason == QuarantineReason.LOW_TRUST_SCORE) {
            try
                reputationRegistry.recordQuarantineRejection(owner(), item.recipient, item.amount, meta.taskId)
            {} catch {}
        }

        emit QuarantineRejected(qId, item.recipient, item.amount, meta.taskId);
    }

    /// @notice Emergency 1-tx kill-switch disabling a single session key.
    function emergencyRevoke(address sessionKey) external onlyOwner {
        if (sessionKey == address(0)) revert ZeroAddress();
        sessions[sessionKey].active = false;
        emit SessionRevoked(sessionKey, uint64(block.timestamp));
    }

    /// @notice Emergency 1-tx global kill-switch disabling ALL session keys on this vault.
    function emergencyRevokeAll() external onlyOwner {
        uint256 len = _sessionKeys.length;
        uint64 nowTs = uint64(block.timestamp);
        for (uint256 i = 0; i < len; i++) {
            address key = _sessionKeys[i];
            if (sessions[key].active) {
                sessions[key].active = false;
                emit SessionRevoked(key, nowTs);
            }
        }
    }

    function setReputationRegistry(address newRegistry) external onlyOwner {
        if (newRegistry == address(0)) revert ZeroAddress();
        address prev = address(reputationRegistry);
        reputationRegistry = IERC8004RegistryV2(newRegistry);
        emit ReputationRegistryUpdated(prev, newRegistry);
    }

    /// @notice ERC-1271 smart wallet signature verification (accepts owner signatures).
    function isValidSignature(bytes32 hash, bytes memory signature) external view override returns (bytes4) {
        (address recovered, ECDSA.RecoverError err, ) = ECDSA.tryRecover(hash, signature);
        if (err == ECDSA.RecoverError.NoError && recovered == owner()) {
            return ERC1271_MAGIC_VALUE;
        }
        return 0xffffffff;
    }

    function computeIntentHash(
        bytes32 taskId,
        address recipient,
        uint256 amount
    ) external pure returns (bytes32) {
        return keccak256(abi.encode(taskId, recipient, amount));
    }

    function domainSeparator() external view returns (bytes32) {
        return _domainSeparatorV4();
    }

    function vaultBalance() public view returns (uint256) {
        return token.balanceOf(address(this));
    }

    function availableBalance() public view returns (uint256) {
        uint256 bal = token.balanceOf(address(this));
        return bal > reservedForQuarantine ? bal - reservedForQuarantine : 0;
    }

    function getQuarantineCount() external view returns (uint256) {
        return quarantineQueue.length;
    }

    function getPendingQuarantineCount() external view returns (uint256) {
        return _pendingQuarantineIds.length;
    }

    function getPendingQuarantineIds() external view returns (uint256[] memory) {
        return _pendingQuarantineIds;
    }

    function getPendingQuarantinePage(
        uint256 offset,
        uint256 limit
    ) external view returns (uint256[] memory ids) {
        uint256 total = _pendingQuarantineIds.length;
        if (offset >= total || limit == 0) {
            return new uint256[](0);
        }
        uint256 end = offset + limit;
        if (end > total) end = total;
        uint256 count = end - offset;
        ids = new uint256[](count);
        for (uint256 i = 0; i < count; i++) {
            ids[i] = _pendingQuarantineIds[offset + i];
        }
    }

    function getQuarantineItem(
        uint256 qId
    ) external view returns (PendingPayment memory payment, QuarantineMeta memory meta) {
        if (qId >= quarantineQueue.length) revert QuarantineItemNotFound(qId);
        return (quarantineQueue[qId], quarantineMeta[qId]);
    }

    function getSessionKeys() external view returns (address[] memory) {
        return _sessionKeys;
    }

    function getSessionStatus(address sessionKey) public view returns (SessionStatusView memory viewData) {
        SessionPolicy memory p = sessions[sessionKey];
        uint64 nowTs = uint64(block.timestamp);
        viewData.activeNow = p.active && nowTs < p.expiresAt;
        viewData.allowlistOnly = p.allowlistOnly;
        viewData.requirePreApprovedIntent = p.requirePreApprovedIntent;
        viewData.minReputationScore = p.minReputationScore;
        viewData.expiresAt = p.expiresAt;
        viewData.cooldownSeconds = p.cooldownSeconds;
        viewData.maxPerTx = p.maxPerTx;
        viewData.autoApproveMaxTx = p.autoApproveMaxTx;
        viewData.dailyCap = p.dailyCap;
        viewData.weeklyCap = p.weeklyCap;
        viewData.monthlyCap = p.monthlyCap;

        if (p.dayResetAt == 0 || nowTs >= p.dayResetAt) {
            viewData.effectiveSpentDay = 0;
            viewData.dayResetAt = nowTs + DAY_WINDOW;
        } else {
            viewData.effectiveSpentDay = p.spentDay;
            viewData.dayResetAt = p.dayResetAt;
        }
        viewData.remainingDay = p.dailyCap == 0
            ? type(uint256).max
            : (p.dailyCap > viewData.effectiveSpentDay ? p.dailyCap - viewData.effectiveSpentDay : 0);

        if (p.weekResetAt == 0 || nowTs >= p.weekResetAt) {
            viewData.effectiveSpentWeek = 0;
            viewData.weekResetAt = nowTs + WEEK_WINDOW;
        } else {
            viewData.effectiveSpentWeek = p.spentWeek;
            viewData.weekResetAt = p.weekResetAt;
        }
        viewData.remainingWeek = p.weeklyCap == 0
            ? type(uint256).max
            : (p.weeklyCap > viewData.effectiveSpentWeek ? p.weeklyCap - viewData.effectiveSpentWeek : 0);

        if (p.monthResetAt == 0 || nowTs >= p.monthResetAt) {
            viewData.effectiveSpentMonth = 0;
            viewData.monthResetAt = nowTs + MONTH_WINDOW;
        } else {
            viewData.effectiveSpentMonth = p.spentMonth;
            viewData.monthResetAt = p.monthResetAt;
        }
        viewData.remainingMonth = p.monthlyCap == 0
            ? type(uint256).max
            : (p.monthlyCap > viewData.effectiveSpentMonth ? p.monthlyCap - viewData.effectiveSpentMonth : 0);

        if (p.lastTxTimestamp != 0) {
            uint64 nextAllowed = p.lastTxTimestamp + p.cooldownSeconds;
            if (nowTs < nextAllowed) {
                viewData.cooldownRemaining = nextAllowed - nowTs;
            }
        }
    }

    /// @notice Single-call telemetry snapshot batching vault balances, mode, quarantine count, and session status.
    function getVaultSnapshot(address sessionKey) external view returns (VaultSnapshot memory snap) {
        snap.vaultOwner = owner();
        snap.paymentMode = paymentMode;
        snap.vaultTotal = vaultBalance();
        snap.vaultAvailable = availableBalance();
        snap.reservedQuarantine = reservedForQuarantine;
        snap.pendingQuarantineCount = _pendingQuarantineIds.length;
        snap.totalQuarantineCount = quarantineQueue.length;
        snap.sessionKeyCount = _sessionKeys.length;
        if (sessionKey != address(0)) {
            snap.session = getSessionStatus(sessionKey);
        }
    }

    function _applySessionConfig(SessionConfigInput calldata cfg) internal {
        if (cfg.sessionKey == address(0)) revert ZeroAddress();
        if (cfg.expiresAt <= block.timestamp) revert InvalidPolicy("Expiry must be in the future");
        if (cfg.minReputationScore > MAX_REPUTATION_SCORE) {
            revert InvalidPolicy("minReputationScore must be <= 100");
        }
        if (cfg.maxPerTx == 0) revert InvalidPolicy("maxPerTx must be > 0");

        uint256 effectiveAutoMax = cfg.autoApproveMaxTx == 0 ? cfg.maxPerTx : cfg.autoApproveMaxTx;
        if (effectiveAutoMax > cfg.maxPerTx) {
            revert InvalidPolicy("autoApproveMaxTx must be <= maxPerTx");
        }
        if (cfg.dailyCap > 0 && cfg.dailyCap < cfg.maxPerTx) {
            revert InvalidPolicy("dailyCap must be >= maxPerTx");
        }
        uint256 minForWeek = cfg.dailyCap > 0 ? cfg.dailyCap : cfg.maxPerTx;
        if (cfg.weeklyCap > 0 && cfg.weeklyCap < minForWeek) {
            revert InvalidPolicy("weeklyCap must be >= dailyCap/maxPerTx");
        }
        uint256 minForMonth = cfg.weeklyCap > 0 ? cfg.weeklyCap : minForWeek;
        if (cfg.monthlyCap > 0 && cfg.monthlyCap < minForMonth) {
            revert InvalidPolicy("monthlyCap must be >= weeklyCap/dailyCap/maxPerTx");
        }

        SessionPolicy storage policy = sessions[cfg.sessionKey];
        uint64 nowTs = uint64(block.timestamp);

        if (policy.dayResetAt == 0 || nowTs >= policy.dayResetAt) {
            policy.spentDay = 0;
            policy.dayResetAt = nowTs + DAY_WINDOW;
        }
        if (policy.weekResetAt == 0 || nowTs >= policy.weekResetAt) {
            policy.spentWeek = 0;
            policy.weekResetAt = nowTs + WEEK_WINDOW;
        }
        if (policy.monthResetAt == 0 || nowTs >= policy.monthResetAt) {
            policy.spentMonth = 0;
            policy.monthResetAt = nowTs + MONTH_WINDOW;
        }

        policy.active = true;
        policy.allowlistOnly = cfg.allowlistOnly;
        policy.requirePreApprovedIntent = cfg.requirePreApprovedIntent;
        policy.minReputationScore = cfg.minReputationScore;
        policy.expiresAt = cfg.expiresAt;
        policy.cooldownSeconds = cfg.cooldownSeconds;
        policy.maxPerTx = cfg.maxPerTx;
        policy.autoApproveMaxTx = effectiveAutoMax;
        policy.dailyCap = cfg.dailyCap;
        policy.weeklyCap = cfg.weeklyCap;
        policy.monthlyCap = cfg.monthlyCap;

        if (!_knownSessionKey[cfg.sessionKey]) {
            _knownSessionKey[cfg.sessionKey] = true;
            _sessionKeys.push(cfg.sessionKey);
        }

        emit SessionConfigured(
            cfg.sessionKey,
            cfg.expiresAt,
            cfg.cooldownSeconds,
            cfg.minReputationScore,
            cfg.maxPerTx,
            effectiveAutoMax,
            cfg.dailyCap,
            cfg.weeklyCap,
            cfg.monthlyCap,
            cfg.allowlistOnly,
            cfg.requirePreApprovedIntent
        );
    }

    function _processAgentPayment(
        address sessionKey,
        address recipient,
        uint256 amount,
        bytes32 taskId
    ) internal {
        if (recipient == address(0)) revert ZeroAddress();
        if (amount == 0) revert ZeroAmount();
        if (taskId == bytes32(0)) revert InvalidPolicy("Empty taskId");

        SessionPolicy storage policy = sessions[sessionKey];
        uint64 nowTs = uint64(block.timestamp);

        // 1. Active & non-expired session
        if (!policy.active || nowTs >= policy.expiresAt) {
            revert SessionInactiveOrExpired(sessionKey, policy.expiresAt, nowTs);
        }

        // 2. Counterparty denylist & allowlist-only check
        if (denylistedRecipients[recipient]) {
            revert RecipientDenylisted(recipient);
        }
        bool isAllowlisted = allowlistedRecipients[recipient];
        if (policy.allowlistOnly && !isAllowlisted) {
            revert RecipientNotAllowlisted(recipient);
        }

        // 3. Task replay & optional pre-approved intent check
        if (usedTaskIds[taskId]) {
            revert TaskAlreadyProcessed(taskId);
        }
        bytes32 intentHash = keccak256(abi.encode(taskId, recipient, amount));
        if (policy.requirePreApprovedIntent) {
            if (!approvedIntents[intentHash]) {
                revert IntentMismatch(intentHash);
            }
            delete approvedIntents[intentHash];
        } else if (approvedIntents[intentHash]) {
            delete approvedIntents[intentHash];
        }
        usedTaskIds[taskId] = true;

        // 4. Velocity cooldown check
        if (policy.lastTxTimestamp != 0 && policy.cooldownSeconds > 0) {
            uint64 nextAllowed = policy.lastTxTimestamp + policy.cooldownSeconds;
            if (nowTs < nextAllowed) {
                revert CooldownActive(nextAllowed, nowTs);
            }
        }

        // 5. Per-transaction ceiling
        if (amount > policy.maxPerTx) {
            revert ExceedsPerTxCap(amount, policy.maxPerTx);
        }

        // 6. Rolling Daily (24h), Weekly (7d), and Monthly (30d) caps
        _rollAndCheckWindows(policy, amount, nowTs);

        // 7. Unreserved vault balance check
        uint256 available = availableBalance();
        if (available < amount) {
            revert InsufficientVaultBalance(available, amount);
        }

        // Reserve budget & update cooldown timestamp immediately (prevents Quarantine Liquidity Exhaustion)
        policy.spentDay += amount;
        policy.spentWeek += amount;
        policy.spentMonth += amount;
        policy.lastTxTimestamp = nowTs;

        uint8 score = reputationRegistry.getReputationScore(recipient);

        // 8. Payment Mode & Trust Decision
        if (paymentMode == PaymentMode.MANUAL_APPROVAL) {
            _enqueueQuarantine(sessionKey, recipient, amount, taskId, intentHash, score, QuarantineReason.MANUAL_MODE);
            return;
        }

        if (amount > policy.autoApproveMaxTx) {
            _enqueueQuarantine(
                sessionKey,
                recipient,
                amount,
                taskId,
                intentHash,
                score,
                QuarantineReason.ABOVE_AUTO_CEILING
            );
            return;
        }

        if (!isAllowlisted && score < policy.minReputationScore) {
            _enqueueQuarantine(
                sessionKey,
                recipient,
                amount,
                taskId,
                intentHash,
                score,
                QuarantineReason.LOW_TRUST_SCORE
            );
            return;
        }

        // 9. Autonomous immediate settlement
        token.safeTransfer(recipient, amount);
        try reputationRegistry.recordVerifiedSettlement(owner(), recipient, amount, taskId) {} catch {}

        emit PaymentExecuted(sessionKey, recipient, amount, taskId, intentHash, score);
    }

    function _rollAndCheckWindows(SessionPolicy storage policy, uint256 amount, uint64 nowTs) internal {
        if (nowTs >= policy.dayResetAt) {
            policy.spentDay = 0;
            policy.dayResetAt = nowTs + DAY_WINDOW;
        }
        if (policy.dailyCap > 0) {
            uint256 remDay = policy.dailyCap > policy.spentDay ? policy.dailyCap - policy.spentDay : 0;
            if (amount > remDay) {
                revert ExceedsDailyCap(amount, remDay, policy.dailyCap);
            }
        }

        if (nowTs >= policy.weekResetAt) {
            policy.spentWeek = 0;
            policy.weekResetAt = nowTs + WEEK_WINDOW;
        }
        if (policy.weeklyCap > 0) {
            uint256 remWeek = policy.weeklyCap > policy.spentWeek ? policy.weeklyCap - policy.spentWeek : 0;
            if (amount > remWeek) {
                revert ExceedsWeeklyCap(amount, remWeek, policy.weeklyCap);
            }
        }

        if (nowTs >= policy.monthResetAt) {
            policy.spentMonth = 0;
            policy.monthResetAt = nowTs + MONTH_WINDOW;
        }
        if (policy.monthlyCap > 0) {
            uint256 remMonth = policy.monthlyCap > policy.spentMonth ? policy.monthlyCap - policy.spentMonth : 0;
            if (amount > remMonth) {
                revert ExceedsMonthlyCap(amount, remMonth, policy.monthlyCap);
            }
        }
    }

    function _enqueueQuarantine(
        address sessionKey,
        address recipient,
        uint256 amount,
        bytes32 taskId,
        bytes32 intentHash,
        uint8 score,
        QuarantineReason reason
    ) internal {
        SessionPolicy storage policy = sessions[sessionKey];
        uint8 minReq = policy.minReputationScore;
        uint256 qId = quarantineQueue.length;
        reservedForQuarantine += amount;

        quarantineQueue.push(
            PendingPayment({
                sessionKey: sessionKey,
                recipient: recipient,
                amount: amount,
                intentHash: intentHash,
                resolved: false
            })
        );

        quarantineMeta[qId] = QuarantineMeta({
            taskId: taskId,
            recipientScore: score,
            minRequiredScore: minReq,
            reason: reason,
            createdAt: uint64(block.timestamp),
            resolvedAt: 0,
            dayWindowAtCreation: policy.dayResetAt,
            weekWindowAtCreation: policy.weekResetAt,
            monthWindowAtCreation: policy.monthResetAt,
            approved: false
        });

        _pendingQuarantineIds.push(qId);
        _pendingIndexPlusOne[qId] = _pendingQuarantineIds.length;

        emit PaymentQuarantined(
            qId,
            sessionKey,
            recipient,
            amount,
            taskId,
            intentHash,
            score,
            minReq,
            reason
        );
    }

    function _removePendingId(uint256 qId) internal {
        uint256 idxPlusOne = _pendingIndexPlusOne[qId];
        if (idxPlusOne == 0) return;
        uint256 idx = idxPlusOne - 1;
        uint256 lastIdx = _pendingQuarantineIds.length - 1;
        if (idx != lastIdx) {
            uint256 movedQId = _pendingQuarantineIds[lastIdx];
            _pendingQuarantineIds[idx] = movedQId;
            _pendingIndexPlusOne[movedQId] = idx + 1;
        }
        _pendingQuarantineIds.pop();
        delete _pendingIndexPlusOne[qId];
    }
}
