// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {WardGateVaultV2} from "../WardGateVaultV2.sol";
import {PQVerificationLib} from "./PQVerificationLib.sol";

/// @title WardGateVaultLib
/// @notice External DELEGATECALL library holding session-window accounting, strict tightening checks,
///         PQ bitmap/digest verification, quarantine queue indexing, and telemetry builders so
///         `WardGateVaultV2` and UUPS upgrades stay comfortably below EIP-170 (24,576 bytes).
library WardGateVaultLib {
    uint64 private constant DAY_WINDOW = 1 days;
    uint64 private constant WEEK_WINDOW = 7 days;
    uint64 private constant MONTH_WINDOW = 30 days;
    uint8 private constant MAX_REPUTATION_SCORE = 100;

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
    event PQAuthorizationConsumed(
        bytes32 indexed pqRoot,
        bytes32 indexed action,
        uint32 indexed leafIndex,
        uint256 nonce,
        bytes32 digest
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
        WardGateVaultV2.QuarantineReason reason
    );

    error ZeroAddress();
    error InvalidPolicy(string reason);
    error InvalidPQRoot(bytes32 root);
    error PQLeafAlreadyUsed(bytes32 pqRoot, uint32 leafIndex);
    error InvalidPQSignature(bytes32 action, uint256 nonce, uint32 leafIndex);
    error ExceedsDailyCap(uint256 requested, uint256 remainingDay, uint256 dailyCap);
    error ExceedsWeeklyCap(uint256 requested, uint256 remainingWeek, uint256 weeklyCap);
    error ExceedsMonthlyCap(uint256 requested, uint256 remainingMonth, uint256 monthlyCap);

    function verifyAndConsumePQ(
        mapping(bytes32 => mapping(uint256 => uint256)) storage usedPQLeaves,
        address verifier,
        bytes32 currentRoot,
        uint256 usedNonce,
        bytes32 domainTag,
        address vaultAddr,
        bytes32 action,
        bytes32 paramsHash,
        bytes calldata pqProof
    ) external {
        if (currentRoot == bytes32(0)) revert InvalidPQRoot(currentRoot);

        uint32 leafIndex = PQVerificationLib.extractLeafIndex(pqProof);
        uint256 wordIdx = uint256(leafIndex) >> 8;
        uint256 bitMask = uint256(1) << (uint256(leafIndex) & 255);
        if ((usedPQLeaves[currentRoot][wordIdx] & bitMask) != 0) {
            revert PQLeafAlreadyUsed(currentRoot, leafIndex);
        }
        usedPQLeaves[currentRoot][wordIdx] |= bitMask;

        bytes32 digest = keccak256(
            abi.encode(domainTag, block.chainid, vaultAddr, action, paramsHash, usedNonce)
        );

        bool ok = PQVerificationLib.verifyCompactProof(verifier, currentRoot, digest, pqProof);
        if (!ok) {
            revert InvalidPQSignature(action, usedNonce, leafIndex);
        }

        emit PQAuthorizationConsumed(currentRoot, action, leafIndex, usedNonce, digest);
    }

    function revokeAllSessions(
        mapping(address => WardGateVaultV2.SessionPolicy) storage sessions,
        address[] storage sessionKeys
    ) external {
        uint256 len = sessionKeys.length;
        uint64 nowTs = uint64(block.timestamp);
        for (uint256 i = 0; i < len; i++) {
            address key = sessionKeys[i];
            if (sessions[key].active) {
                sessions[key].active = false;
                emit SessionRevoked(key, nowTs);
            }
        }
    }

    function isStrictTightening(
        mapping(address => WardGateVaultV2.SessionPolicy) storage sessions,
        WardGateVaultV2.SessionConfigInput calldata cfg
    ) external view returns (bool) {
        WardGateVaultV2.SessionPolicy storage p = sessions[cfg.sessionKey];
        if (!p.active || block.timestamp >= p.expiresAt) return false;
        if (cfg.expiresAt > p.expiresAt) return false;
        if (cfg.cooldownSeconds < p.cooldownSeconds) return false;
        if (cfg.minReputationScore < p.minReputationScore) return false;
        if (cfg.maxPerTx > p.maxPerTx) return false;
        uint256 effAuto = cfg.autoApproveMaxTx == 0 ? cfg.maxPerTx : cfg.autoApproveMaxTx;
        if (effAuto > p.autoApproveMaxTx) return false;
        if (_effectiveCap(cfg.dailyCap) > _effectiveCap(p.dailyCap)) return false;
        if (_effectiveCap(cfg.weeklyCap) > _effectiveCap(p.weeklyCap)) return false;
        if (_effectiveCap(cfg.monthlyCap) > _effectiveCap(p.monthlyCap)) return false;
        if (p.allowlistOnly && !cfg.allowlistOnly) return false;
        if (p.requirePreApprovedIntent && !cfg.requirePreApprovedIntent) return false;
        return true;
    }

    function applySessionConfig(
        mapping(address => WardGateVaultV2.SessionPolicy) storage sessions,
        mapping(address => bool) storage knownSessionKey,
        address[] storage sessionKeys,
        WardGateVaultV2.SessionConfigInput calldata cfg
    ) external {
        if (cfg.sessionKey == address(0)) revert ZeroAddress();
        if (cfg.expiresAt <= block.timestamp) revert InvalidPolicy("Expiry");
        if (cfg.minReputationScore > MAX_REPUTATION_SCORE) revert InvalidPolicy("Score");
        if (cfg.maxPerTx == 0) revert InvalidPolicy("MaxTx");

        uint256 effectiveAutoMax = cfg.autoApproveMaxTx == 0 ? cfg.maxPerTx : cfg.autoApproveMaxTx;
        if (effectiveAutoMax > cfg.maxPerTx) revert InvalidPolicy("AutoMax");
        if (cfg.dailyCap > 0 && cfg.dailyCap < cfg.maxPerTx) revert InvalidPolicy("DailyCap");
        uint256 minForWeek = cfg.dailyCap > 0 ? cfg.dailyCap : cfg.maxPerTx;
        if (cfg.weeklyCap > 0 && cfg.weeklyCap < minForWeek) revert InvalidPolicy("WeeklyCap");
        uint256 minForMonth = cfg.weeklyCap > 0 ? cfg.weeklyCap : minForWeek;
        if (cfg.monthlyCap > 0 && cfg.monthlyCap < minForMonth) revert InvalidPolicy("MonthlyCap");

        WardGateVaultV2.SessionPolicy storage policy = sessions[cfg.sessionKey];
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

        if (!knownSessionKey[cfg.sessionKey]) {
            knownSessionKey[cfg.sessionKey] = true;
            sessionKeys.push(cfg.sessionKey);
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

    function rollAndCheckWindows(
        WardGateVaultV2.SessionPolicy storage policy,
        uint256 amount,
        uint64 nowTs
    ) external {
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

    function buildSessionStatus(
        mapping(address => WardGateVaultV2.SessionPolicy) storage sessions,
        address sessionKey
    ) external view returns (WardGateVaultV2.SessionStatusView memory viewData) {
        WardGateVaultV2.SessionPolicy memory p = sessions[sessionKey];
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

    function enqueueQuarantine(
        mapping(address => WardGateVaultV2.SessionPolicy) storage sessions,
        WardGateVaultV2.PendingPayment[] storage quarantineQueue,
        mapping(uint256 => WardGateVaultV2.QuarantineMeta) storage quarantineMeta,
        uint256[] storage pendingQuarantineIds,
        mapping(uint256 => uint256) storage pendingIndexPlusOne,
        address sessionKey,
        address recipient,
        uint256 amount,
        bytes32 taskId,
        bytes32 intentHash,
        uint8 score,
        WardGateVaultV2.QuarantineReason reason
    ) external {
        WardGateVaultV2.SessionPolicy storage policy = sessions[sessionKey];
        uint8 minReq = policy.minReputationScore;
        uint256 qId = quarantineQueue.length;

        quarantineQueue.push(
            WardGateVaultV2.PendingPayment({
                sessionKey: sessionKey,
                recipient: recipient,
                amount: amount,
                intentHash: intentHash,
                resolved: false
            })
        );

        quarantineMeta[qId] = WardGateVaultV2.QuarantineMeta({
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

        pendingQuarantineIds.push(qId);
        pendingIndexPlusOne[qId] = pendingQuarantineIds.length;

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

    function removePendingId(
        uint256[] storage pendingQuarantineIds,
        mapping(uint256 => uint256) storage pendingIndexPlusOne,
        uint256 qId
    ) public {
        uint256 idxPlusOne = pendingIndexPlusOne[qId];
        if (idxPlusOne == 0) return;
        uint256 idx = idxPlusOne - 1;
        uint256 lastIdx = pendingQuarantineIds.length - 1;
        if (idx != lastIdx) {
            uint256 movedQId = pendingQuarantineIds[lastIdx];
            pendingQuarantineIds[idx] = movedQId;
            pendingIndexPlusOne[movedQId] = idx + 1;
        }
        pendingQuarantineIds.pop();
        delete pendingIndexPlusOne[qId];
    }

    function refundRejectedQuarantine(
        mapping(address => WardGateVaultV2.SessionPolicy) storage sessions,
        uint256[] storage pendingQuarantineIds,
        mapping(uint256 => uint256) storage pendingIndexPlusOne,
        uint256 qId,
        address sessionKey,
        uint256 amount,
        WardGateVaultV2.QuarantineMeta storage meta
    ) external {
        meta.resolvedAt = uint64(block.timestamp);
        meta.approved = false;
        removePendingId(pendingQuarantineIds, pendingIndexPlusOne, qId);

        WardGateVaultV2.SessionPolicy storage policy = sessions[sessionKey];
        if (policy.dayResetAt == meta.dayWindowAtCreation && policy.spentDay >= amount) {
            policy.spentDay -= amount;
        }
        if (policy.weekResetAt == meta.weekWindowAtCreation && policy.spentWeek >= amount) {
            policy.spentWeek -= amount;
        }
        if (policy.monthResetAt == meta.monthWindowAtCreation && policy.spentMonth >= amount) {
            policy.spentMonth -= amount;
        }
    }

    function paginateIds(
        uint256[] storage pendingIds,
        uint256 offset,
        uint256 limit
    ) external view returns (uint256[] memory ids) {
        uint256 total = pendingIds.length;
        if (offset >= total || limit == 0) {
            return new uint256[](0);
        }
        uint256 end = offset + limit;
        if (end > total) end = total;
        uint256 count = end - offset;
        ids = new uint256[](count);
        for (uint256 i = 0; i < count; i++) {
            ids[i] = pendingIds[offset + i];
        }
    }

    function _effectiveCap(uint256 cap) private pure returns (uint256) {
        return cap == 0 ? type(uint256).max : cap;
    }
}
