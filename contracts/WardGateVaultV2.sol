// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Permit.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Initializable} from "@openzeppelin/contracts/proxy/utils/Initializable.sol";
import {IERC1967} from "@openzeppelin/contracts/interfaces/IERC1967.sol";
import {IERC1822Proxiable} from "@openzeppelin/contracts/interfaces/draft-IERC1822.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {IERC1271} from "@openzeppelin/contracts/interfaces/IERC1271.sol";
import {IERC8004RegistryV2} from "./interfaces/IERC8004RegistryV2.sol";
import {IWardGateVaultFactory} from "./interfaces/IWardGateVaultFactory.sol";
import {IWotsMerkleVerifier} from "./interfaces/IWotsMerkleVerifier.sol";
import {PQVerificationLib} from "./libraries/PQVerificationLib.sol";
import {WardGateVaultLib} from "./libraries/WardGatePolicyHelper.sol";

/// @title WardGateVaultV2
/// @notice Isolated, non-custodial ERC-1967 smart vault for AI agent payments in 6-decimal tUSD8,
///         hardened with on-chain Winternitz One-Time Signature (WOTS+) + Merkle post-quantum verification.
contract WardGateVaultV2 is
    Initializable,
    Ownable,
    ReentrancyGuard,
    IERC1967,
    IERC1271,
    IERC1822Proxiable
{
    using SafeERC20 for IERC20;

    uint64 public constant DAY_WINDOW = 1 days;
    uint64 public constant WEEK_WINDOW = 7 days;
    uint64 public constant MONTH_WINDOW = 30 days;
    uint8 public constant MAX_REPUTATION_SCORE = 100;

    bytes32 private constant EIP712_DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 private constant EIP712_NAME_HASH = keccak256("WardGateVaultV2");
    bytes32 private constant EIP712_VERSION_HASH = keccak256("2");
    bytes32 private constant ERC1967_IMPLEMENTATION_SLOT =
        0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc;

    bytes32 public constant AGENT_PAYMENT_TYPEHASH =
        keccak256(
            "AgentPaymentRequest(address sessionKey,address recipient,uint256 amount,bytes32 taskId,uint64 deadline)"
        );

    bytes32 public constant PQ_DOMAIN_TAG = keccak256("WardGateVaultV2.WOTS_MERKLE.v1");
    bytes32 internal constant ACTION_WITHDRAW = keccak256("WITHDRAW");
    bytes32 internal constant ACTION_CONFIGURE_SESSION = keccak256("CONFIGURE_SESSION");
    bytes32 internal constant ACTION_SET_PAYMENT_MODE = keccak256("SET_PAYMENT_MODE");
    bytes32 internal constant ACTION_SET_RECIPIENT_ALLOWLIST = keccak256("SET_RECIPIENT_ALLOWLIST");
    bytes32 internal constant ACTION_SET_RECIPIENT_DENYLIST = keccak256("SET_RECIPIENT_DENYLIST");
    bytes32 internal constant ACTION_APPROVE_INTENT = keccak256("APPROVE_INTENT");
    bytes32 internal constant ACTION_APPROVE_QUARANTINED = keccak256("APPROVE_QUARANTINED");
    bytes32 internal constant ACTION_SET_REPUTATION_REGISTRY = keccak256("SET_REPUTATION_REGISTRY");
    bytes32 internal constant ACTION_SET_PQ_VERIFIER = keccak256("SET_PQ_VERIFIER");
    bytes32 internal constant ACTION_SET_PQ_ROOT = keccak256("SET_PQ_ROOT");
    bytes32 internal constant ACTION_UPGRADE = keccak256("UPGRADE_VAULT");
    bytes32 internal constant ACTION_TRANSFER_OWNERSHIP = keccak256("TRANSFER_OWNERSHIP");

    address private immutable __self = address(this);

    enum PaymentMode {
        AUTOMATIC,
        MANUAL_APPROVAL
    }

    enum QuarantineReason {
        LOW_TRUST_SCORE,
        MANUAL_MODE,
        ABOVE_AUTO_CEILING
    }

    struct InitParams {
        address token;
        address reputationRegistry;
        address pqVerifier;
        address factory;
        address initialOwner;
        PaymentMode initialMode;
        bytes32 initialPQRoot;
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
        address pqVerifier;
        bytes32 pqRoot;
        uint256 pqNonce;
    }

    IERC20 public token;
    IERC8004RegistryV2 public reputationRegistry;
    address public factory;
    PaymentMode public paymentMode;

    IWotsMerkleVerifier public pqVerifier;
    bytes32 public pqRoot;
    uint256 public pqNonce;
    mapping(bytes32 => mapping(uint256 => uint256)) private _usedPQLeaves;
    mapping(bytes32 => bool) public historicalPQRoots;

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
    event Withdrawn(address indexed to, uint256 amount, uint256 newBalance);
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
    event PQVerifierUpdated(address indexed previousVerifier, address indexed newVerifier);
    event PQRootUpdated(bytes32 indexed previousRoot, bytes32 indexed newRoot);
    event PQAuthorizationConsumed(
        bytes32 indexed pqRoot,
        bytes32 indexed action,
        uint32 indexed leafIndex,
        uint256 nonce,
        bytes32 digest
    );

    error ZeroAddress();
    error ZeroAmount();
    error InvalidPolicy(string reason);
    error InvalidPQRoot(bytes32 root);
    error PQRootAlreadyUsed(bytes32 root);
    error InvalidPQVerifier(address verifier);
    error PQSignatureRequired(string action);
    error PQLeafAlreadyUsed(bytes32 pqRoot, uint32 leafIndex);
    error InvalidPQSignature(bytes32 action, uint256 nonce, uint32 leafIndex);
    error UnauthorizedRegistryCaller(address callerRegistry, address actor);
    error OwnershipRenunciationDisabled();
    error ERC1967InvalidImplementation(address implementation);
    error ERC1967NonPayable();
    error UUPSUnauthorizedCallContext();
    error UUPSUnsupportedProxiableUUID(bytes32 slot);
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
    constructor() Ownable(address(0xdEaD)) {
        _disableInitializers();
    }

    /// @notice Initialize a freshly deployed ERC-1967 user smart vault (and optionally authorize its initial session with PQ).
    function initialize(
        InitParams calldata params,
        SessionConfigInput calldata initialSession_,
        bytes calldata pqProof_
    ) external initializer {
        if (params.token == address(0) || params.reputationRegistry == address(0) || params.initialOwner == address(0)) {
            revert ZeroAddress();
        }
        if (params.pqVerifier == address(0) || params.pqVerifier.code.length == 0) {
            revert InvalidPQVerifier(params.pqVerifier);
        }
        if (params.initialPQRoot == bytes32(0)) {
            revert InvalidPQRoot(params.initialPQRoot);
        }

        token = IERC20(params.token);
        reputationRegistry = IERC8004RegistryV2(params.reputationRegistry);
        pqVerifier = IWotsMerkleVerifier(params.pqVerifier);
        pqRoot = params.initialPQRoot;
        historicalPQRoots[params.initialPQRoot] = true;
        factory = params.factory;
        paymentMode = params.initialMode;
        _transferOwnership(params.initialOwner);

        emit PQRootUpdated(bytes32(0), params.initialPQRoot);

        if (initialSession_.sessionKey != address(0)) {
            if (pqProof_.length == 0) revert PQSignatureRequired("CONFIGURE_SESSION");
            _verifyAndConsumePQ(ACTION_CONFIGURE_SESSION, hashSessionConfig(initialSession_), pqProof_);
            _applySessionConfig(initialSession_);
        }
    }

    /// @notice Deposit tUSD8 liquidity into this user's vault (adds funds into vault -> normal owner key).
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

    /// @notice Withdraw unreserved tUSD8 to `to` (`address(0)` defaults to `msg.sender`) — ALWAYS requires WOTS+/Merkle signature.
    function withdraw(
        address to,
        uint256 amount,
        bytes calldata pqProof
    ) external onlyOwner nonReentrant {
        address target = to == address(0) ? msg.sender : to;
        if (amount == 0) revert ZeroAmount();
        if (pqProof.length == 0) revert PQSignatureRequired("WITHDRAW");
        _verifyAndConsumePQ(ACTION_WITHDRAW, keccak256(abi.encode(target, amount)), pqProof);

        uint256 available = availableBalance();
        if (available < amount) {
            revert InsufficientVaultBalance(available, amount);
        }
        token.safeTransfer(target, amount);
        emit Withdrawn(target, amount, token.balanceOf(address(this)));
    }

    /// @notice Switch vault payment mode. Tightening to `MANUAL_APPROVAL` needs only the normal owner key (`pqProof = ""`);
    ///         switching to `AUTOMATIC` loosens limits and requires a valid WOTS+/Merkle proof.
    function setPaymentMode(PaymentMode newMode, bytes calldata pqProof) external onlyOwner {
        if (newMode != PaymentMode.MANUAL_APPROVAL || pqProof.length > 0) {
            if (pqProof.length == 0) revert PQSignatureRequired("SET_PAYMENT_MODE");
            _verifyAndConsumePQ(ACTION_SET_PAYMENT_MODE, keccak256(abi.encode(uint8(newMode))), pqProof);
        }
        PaymentMode prev = paymentMode;
        paymentMode = newMode;
        emit PaymentModeUpdated(prev, newMode);
    }

    /// @notice Configure or update a session key. Strictly tightening an already-active session needs only the normal
    ///         owner key (`pqProof = ""`); creating a new session or loosening any limit requires a WOTS+/Merkle proof.
    function configureSession(SessionConfigInput calldata cfg, bytes calldata pqProof) external onlyOwner {
        if (!isStrictSessionTightening(cfg) || pqProof.length > 0) {
            if (pqProof.length == 0) revert PQSignatureRequired("CONFIGURE_SESSION");
            _verifyAndConsumePQ(ACTION_CONFIGURE_SESSION, hashSessionConfig(cfg), pqProof);
        }
        _applySessionConfig(cfg);
    }

    /// @notice Update counterparty allowlist. Removing (`allowed == false`) needs only the normal owner key (`pqProof = ""`);
    ///         adding (`allowed == true`) loosens limits and requires a WOTS+/Merkle proof.
    function setRecipientAllowlist(
        address recipient,
        bool allowed,
        bytes calldata pqProof
    ) external onlyOwner {
        if (recipient == address(0)) revert ZeroAddress();
        if (allowed || pqProof.length > 0) {
            if (pqProof.length == 0) revert PQSignatureRequired("SET_RECIPIENT_ALLOWLIST");
            _verifyAndConsumePQ(ACTION_SET_RECIPIENT_ALLOWLIST, keccak256(abi.encode(recipient, allowed)), pqProof);
        }
        if (allowed && denylistedRecipients[recipient]) {
            denylistedRecipients[recipient] = false;
            emit RecipientDenylistUpdated(recipient, false);
        }
        allowlistedRecipients[recipient] = allowed;
        emit RecipientAllowlistUpdated(recipient, allowed);
    }

    /// @notice Update counterparty denylist. Adding (`denied == true`) needs only the normal owner key (`pqProof = ""`);
    ///         removing (`denied == false`) loosens limits and requires a WOTS+/Merkle proof.
    function setRecipientDenylist(
        address recipient,
        bool denied,
        bytes calldata pqProof
    ) external onlyOwner {
        if (recipient == address(0)) revert ZeroAddress();
        if (!denied || pqProof.length > 0) {
            if (pqProof.length == 0) revert PQSignatureRequired("SET_RECIPIENT_DENYLIST");
            _verifyAndConsumePQ(ACTION_SET_RECIPIENT_DENYLIST, keccak256(abi.encode(recipient, denied)), pqProof);
        }
        if (denied && allowlistedRecipients[recipient]) {
            allowlistedRecipients[recipient] = false;
            emit RecipientAllowlistUpdated(recipient, false);
        }
        denylistedRecipients[recipient] = denied;
        emit RecipientDenylistUpdated(recipient, denied);
    }

    /// @notice Pre-approve a single-use cryptographic task intent hash — requires WOTS+/Merkle signature.
    function approveIntent(bytes32 intentHash, bytes calldata pqProof) external onlyOwner {
        if (intentHash == bytes32(0)) revert InvalidPolicy("Empty intent");
        if (pqProof.length == 0) revert PQSignatureRequired("APPROVE_INTENT");
        _verifyAndConsumePQ(ACTION_APPROVE_INTENT, keccak256(abi.encode(intentHash)), pqProof);
        approvedIntents[intentHash] = true;
        emit IntentApproved(intentHash);
    }

    /// @notice Revoke a pre-approved intent hash — requires only the normal owner ECDSA key.
    function revokeIntent(bytes32 intentHash) external onlyOwner {
        if (intentHash == bytes32(0)) revert InvalidPolicy("Empty intent");
        delete approvedIntents[intentHash];
        emit IntentRevoked(intentHash);
    }

    /// @notice Direct agent payment entrypoint when `msg.sender` is a PQ-authorized scoped session key.
    function executeAgentPayment(address recipient, uint256 amount, bytes32 taskId) external nonReentrant {
        _processAgentPayment(msg.sender, recipient, amount, taskId);
    }

    /// @notice Gasless relayed agent payment entrypoint verified via EIP-712 signature from a PQ-authorized session key.
    function executeRelayedAgentPayment(
        AgentPaymentRequest calldata req,
        bytes calldata signature
    ) external nonReentrant {
        if (req.sessionKey == address(0)) revert ZeroAddress();
        if (block.timestamp > req.deadline) {
            revert SignatureExpired(req.deadline, uint64(block.timestamp));
        }

        bytes32 digest = _hashTypedDataV4(
            keccak256(
                abi.encode(
                    AGENT_PAYMENT_TYPEHASH,
                    req.sessionKey,
                    req.recipient,
                    req.amount,
                    req.taskId,
                    req.deadline
                )
            )
        );
        address recovered = ECDSA.recover(digest, signature);
        if (recovered != req.sessionKey) {
            revert InvalidSessionSignature(req.sessionKey, recovered);
        }

        _processAgentPayment(req.sessionKey, req.recipient, req.amount, req.taskId);
    }

    /// @notice Release a held/quarantined payment, settling tUSD8 — requires WOTS+/Merkle signature
    ///         binding `(qId, recipient, amount, taskId)`.
    function approveQuarantined(uint256 qId, bytes calldata pqProof) external onlyOwner nonReentrant {
        if (qId >= quarantineQueue.length) revert QuarantineItemNotFound(qId);

        PendingPayment storage item = quarantineQueue[qId];
        if (item.resolved) revert QuarantineAlreadyResolved(qId);
        if (pqProof.length == 0) revert PQSignatureRequired("APPROVE_QUARANTINED");

        QuarantineMeta storage meta = quarantineMeta[qId];
        _verifyAndConsumePQ(
            ACTION_APPROVE_QUARANTINED,
            keccak256(abi.encode(qId, item.recipient, item.amount, meta.taskId)),
            pqProof
        );

        item.resolved = true;
        meta.resolvedAt = uint64(block.timestamp);
        meta.approved = true;
        reservedForQuarantine -= item.amount;
        WardGateVaultLib.removePendingId(_pendingQuarantineIds, _pendingIndexPlusOne, qId);

        token.safeTransfer(item.recipient, item.amount);

        uint8 currentScore = reputationRegistry.getReputationScore(item.recipient);
        try reputationRegistry.recordVerifiedSettlement(owner(), item.recipient, item.amount, meta.taskId) {} catch {}

        emit QuarantineApproved(qId, item.recipient, item.amount, meta.taskId);
        emit PaymentExecuted(item.sessionKey, item.recipient, item.amount, meta.taskId, item.intentHash, currentScore);
    }

    /// @notice Reject a held payment, keeping tUSD8 inside the vault — requires only the normal owner ECDSA key.
    function rejectQuarantined(uint256 qId) external onlyOwner nonReentrant {
        if (qId >= quarantineQueue.length) revert QuarantineItemNotFound(qId);

        PendingPayment storage item = quarantineQueue[qId];
        if (item.resolved) revert QuarantineAlreadyResolved(qId);

        QuarantineMeta storage meta = quarantineMeta[qId];
        item.resolved = true;
        reservedForQuarantine -= item.amount;
        WardGateVaultLib.refundRejectedQuarantine(
            sessions,
            _pendingQuarantineIds,
            _pendingIndexPlusOne,
            qId,
            item.sessionKey,
            item.amount,
            meta
        );

        if (meta.reason == QuarantineReason.LOW_TRUST_SCORE) {
            try
                reputationRegistry.recordQuarantineRejection(owner(), item.recipient, item.amount, meta.taskId)
            {} catch {}
        }

        emit QuarantineRejected(qId, item.recipient, item.amount, meta.taskId);
    }

    /// @notice Emergency 1-tx kill-switch disabling a single session key — requires only the normal owner key.
    function emergencyRevoke(address sessionKey) external onlyOwner {
        if (sessionKey == address(0)) revert ZeroAddress();
        sessions[sessionKey].active = false;
        emit SessionRevoked(sessionKey, uint64(block.timestamp));
    }

    /// @notice Emergency 1-tx global kill-switch disabling ALL session keys — requires only the normal owner key.
    function emergencyRevokeAll() external onlyOwner {
        WardGateVaultLib.revokeAllSessions(sessions, _sessionKeys);
    }

    /// @notice Verify and consume a one-time WOTS+/Merkle leaf on behalf of `owner()` when invoked by `reputationRegistry`
    ///         (authorizes trust-score-increasing `submitVerifiedFeedback` inside this vault's isolated leaf bitmap).
    function consumePQFromRegistry(
        address actor,
        bytes32 action,
        bytes32 paramsHash,
        bytes calldata pqProof
    ) external {
        if (msg.sender != address(reputationRegistry) || actor != owner()) {
            revert UnauthorizedRegistryCaller(msg.sender, actor);
        }
        if (pqProof.length == 0) revert PQSignatureRequired("SUBMIT_VERIFIED_FEEDBACK");
        _verifyAndConsumePQ(action, paramsHash, pqProof);
    }

    /// @notice Replace the ERC-8004 trust-score registry queried by this vault — requires WOTS+/Merkle signature.
    function setReputationRegistry(address newRegistry, bytes calldata pqProof) external onlyOwner {
        if (newRegistry == address(0)) revert ZeroAddress();
        if (pqProof.length == 0) revert PQSignatureRequired("SET_REPUTATION_REGISTRY");
        _verifyAndConsumePQ(ACTION_SET_REPUTATION_REGISTRY, keccak256(abi.encode(newRegistry)), pqProof);
        address prev = address(reputationRegistry);
        reputationRegistry = IERC8004RegistryV2(newRegistry);
        emit ReputationRegistryUpdated(prev, newRegistry);
    }

    /// @notice Replace the on-chain WOTS+/Merkle verifier contract (verified by the CURRENT verifier & PQ root).
    function setPQVerifier(address newVerifier, bytes calldata pqProof) external onlyOwner {
        if (newVerifier == address(0) || newVerifier.code.length == 0) {
            revert InvalidPQVerifier(newVerifier);
        }
        if (pqProof.length == 0) revert PQSignatureRequired("SET_PQ_VERIFIER");
        _verifyAndConsumePQ(ACTION_SET_PQ_VERIFIER, keccak256(abi.encode(newVerifier)), pqProof);
        address prev = address(pqVerifier);
        pqVerifier = IWotsMerkleVerifier(newVerifier);
        emit PQVerifierUpdated(prev, newVerifier);
    }

    /// @notice Rotate to a fresh WOTS+/Merkle root (verified under the CURRENT PQ root; historical roots rejected).
    function setPQRoot(bytes32 newPQRoot, bytes calldata pqProof) external onlyOwner {
        if (newPQRoot == bytes32(0)) revert InvalidPQRoot(newPQRoot);
        if (historicalPQRoots[newPQRoot]) revert PQRootAlreadyUsed(newPQRoot);
        if (pqProof.length == 0) revert PQSignatureRequired("SET_PQ_ROOT");
        _verifyAndConsumePQ(ACTION_SET_PQ_ROOT, keccak256(abi.encode(newPQRoot)), pqProof);
        bytes32 prev = pqRoot;
        pqRoot = newPQRoot;
        historicalPQRoots[newPQRoot] = true;
        emit PQRootUpdated(prev, newPQRoot);
    }

    /// @notice Upgrade this vault's ERC-1967 implementation (UUPS) — requires WOTS+/Merkle signature
    ///         binding `(newImplementation, keccak256(data))`.
    function upgradeToAndCall(
        address newImplementation,
        bytes calldata data,
        bytes calldata pqProof
    ) external payable onlyOwner nonReentrant {
        if (address(this) == __self) {
            revert UUPSUnauthorizedCallContext();
        }
        if (newImplementation == address(0) || newImplementation.code.length == 0) {
            revert ERC1967InvalidImplementation(newImplementation);
        }
        if (pqProof.length == 0) revert PQSignatureRequired("UPGRADE_VAULT");
        _verifyAndConsumePQ(
            ACTION_UPGRADE,
            keccak256(abi.encode(newImplementation, keccak256(data))),
            pqProof
        );

        try IERC1822Proxiable(newImplementation).proxiableUUID() returns (bytes32 slot) {
            if (slot != ERC1967_IMPLEMENTATION_SLOT) {
                revert UUPSUnsupportedProxiableUUID(slot);
            }
        } catch {
            revert ERC1967InvalidImplementation(newImplementation);
        }

        bytes32 implSlot = ERC1967_IMPLEMENTATION_SLOT;
        assembly ("memory-safe") {
            sstore(implSlot, newImplementation)
        }
        emit Upgraded(newImplementation);

        if (data.length > 0) {
            (bool ok, bytes memory ret) = newImplementation.delegatecall(data);
            if (!ok) {
                assembly ("memory-safe") {
                    revert(add(ret, 0x20), mload(ret))
                }
            }
        } else if (msg.value > 0) {
            revert ERC1967NonPayable();
        }
    }

    /// @inheritdoc IERC1822Proxiable
    function proxiableUUID() external view override returns (bytes32) {
        if (address(this) != __self) {
            revert UUPSUnauthorizedCallContext();
        }
        return ERC1967_IMPLEMENTATION_SLOT;
    }

    /// @notice Transfer vault ownership with mandatory WOTS+/Merkle verification (syncs factory owner index).
    function transferOwnershipWithPQ(address newOwner, bytes calldata pqProof) external onlyOwner {
        if (newOwner == address(0)) revert ZeroAddress();
        if (pqProof.length == 0) revert PQSignatureRequired("TRANSFER_OWNERSHIP");
        _verifyAndConsumePQ(ACTION_TRANSFER_OWNERSHIP, keccak256(abi.encode(newOwner)), pqProof);
        address previousOwner = owner();
        _transferOwnership(newOwner);
        if (factory != address(0)) {
            try IWardGateVaultFactory(factory).syncVaultOwner(address(this), previousOwner, newOwner) {} catch {}
        }
    }

    function transferOwnership(address) public view override onlyOwner {
        revert PQSignatureRequired("TRANSFER_OWNERSHIP");
    }

    function renounceOwnership() public view override onlyOwner {
        revert OwnershipRenunciationDisabled();
    }

    /// @notice Quantum-safe ERC-1271 check: rejects ECDSA-only signatures on behalf of the vault.
    function isValidSignature(bytes32, bytes memory) external pure override returns (bytes4) {
        return 0xffffffff;
    }

    function computePQDigest(
        bytes32 action,
        bytes32 paramsHash,
        uint256 nonce
    ) public view returns (bytes32) {
        return keccak256(abi.encode(PQ_DOMAIN_TAG, block.chainid, address(this), action, paramsHash, nonce));
    }

    function hashSessionConfig(SessionConfigInput calldata cfg) public pure returns (bytes32) {
        return keccak256(abi.encode(cfg));
    }

    function isStrictSessionTightening(SessionConfigInput calldata cfg) public view returns (bool) {
        return WardGateVaultLib.isStrictTightening(sessions, cfg);
    }

    function isPQLeafUsed(bytes32 root, uint32 leafIndex) public view returns (bool) {
        uint256 wordIdx = uint256(leafIndex) >> 8;
        uint256 bitMask = uint256(1) << (uint256(leafIndex) & 255);
        return (_usedPQLeaves[root][wordIdx] & bitMask) != 0;
    }

    function getPQStatus() external view returns (address verifier, bytes32 root, uint256 nonce) {
        return (address(pqVerifier), pqRoot, pqNonce);
    }

    function getImplementation() external view returns (address impl) {
        bytes32 implSlot = ERC1967_IMPLEMENTATION_SLOT;
        assembly ("memory-safe") {
            impl := sload(implSlot)
        }
    }

    function computeIntentHash(
        bytes32 taskId,
        address recipient,
        uint256 amount
    ) external pure returns (bytes32) {
        return keccak256(abi.encode(taskId, recipient, amount));
    }

    function domainSeparator() public view returns (bytes32) {
        return
            keccak256(
                abi.encode(
                    EIP712_DOMAIN_TYPEHASH,
                    EIP712_NAME_HASH,
                    EIP712_VERSION_HASH,
                    block.chainid,
                    address(this)
                )
            );
    }

    function _hashTypedDataV4(bytes32 structHash) internal view returns (bytes32) {
        return keccak256(abi.encodePacked("\x19\x01", domainSeparator(), structHash));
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
        return WardGateVaultLib.paginateIds(_pendingQuarantineIds, offset, limit);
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
        return WardGateVaultLib.buildSessionStatus(sessions, sessionKey);
    }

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
        snap.pqVerifier = address(pqVerifier);
        snap.pqRoot = pqRoot;
        snap.pqNonce = pqNonce;
    }

    function _effectiveCap(uint256 cap) internal pure returns (uint256) {
        return cap == 0 ? type(uint256).max : cap;
    }

    function _verifyAndConsumePQ(
        bytes32 action,
        bytes32 paramsHash,
        bytes calldata pqProof
    ) internal {
        uint256 usedNonce = pqNonce++;
        WardGateVaultLib.verifyAndConsumePQ(
            _usedPQLeaves,
            address(pqVerifier),
            pqRoot,
            usedNonce,
            PQ_DOMAIN_TAG,
            address(this),
            action,
            paramsHash,
            pqProof
        );
    }

    function _applySessionConfig(SessionConfigInput calldata cfg) internal {
        WardGateVaultLib.applySessionConfig(sessions, _knownSessionKey, _sessionKeys, cfg);
    }

    function _processAgentPayment(
        address sessionKey,
        address recipient,
        uint256 amount,
        bytes32 taskId
    ) internal {
        if (recipient == address(0)) revert ZeroAddress();
        if (amount == 0) revert ZeroAmount();
        if (taskId == bytes32(0)) revert InvalidPolicy("TaskId");

        SessionPolicy storage policy = sessions[sessionKey];
        uint64 nowTs = uint64(block.timestamp);

        if (!policy.active || nowTs >= policy.expiresAt) {
            revert SessionInactiveOrExpired(sessionKey, policy.expiresAt, nowTs);
        }

        if (denylistedRecipients[recipient]) {
            revert RecipientDenylisted(recipient);
        }
        bool isAllowlisted = allowlistedRecipients[recipient];
        if (policy.allowlistOnly && !isAllowlisted) {
            revert RecipientNotAllowlisted(recipient);
        }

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

        if (policy.lastTxTimestamp != 0 && policy.cooldownSeconds > 0) {
            uint64 nextAllowed = policy.lastTxTimestamp + policy.cooldownSeconds;
            if (nowTs < nextAllowed) {
                revert CooldownActive(nextAllowed, nowTs);
            }
        }

        if (amount > policy.maxPerTx) {
            revert ExceedsPerTxCap(amount, policy.maxPerTx);
        }

        WardGateVaultLib.rollAndCheckWindows(policy, amount, nowTs);

        uint256 available = availableBalance();
        if (available < amount) {
            revert InsufficientVaultBalance(available, amount);
        }

        policy.spentDay += amount;
        policy.spentWeek += amount;
        policy.spentMonth += amount;
        policy.lastTxTimestamp = nowTs;

        uint8 score = reputationRegistry.getReputationScore(recipient);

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

        token.safeTransfer(recipient, amount);
        try reputationRegistry.recordVerifiedSettlement(owner(), recipient, amount, taskId) {} catch {}

        emit PaymentExecuted(sessionKey, recipient, amount, taskId, intentHash, score);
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
        reservedForQuarantine += amount;
        WardGateVaultLib.enqueueQuarantine(
            sessions,
            quarantineQueue,
            quarantineMeta,
            _pendingQuarantineIds,
            _pendingIndexPlusOne,
            sessionKey,
            recipient,
            amount,
            taskId,
            intentHash,
            score,
            reason
        );
    }
}
