import { ethers } from "../vendor/ethers.min.js";
import {
  WARDGATE_VAULT_ABI,
  WARDGATE_VAULT_V2_ABI,
} from "./abis.js";

const vaultV2Iface = new ethers.Interface(WARDGATE_VAULT_V2_ABI);
const vaultV1Iface = new ethers.Interface(WARDGATE_VAULT_ABI);

const REASON_NAMES = {
  0: "Low Trust Score",
  1: "Manual Approval Mode",
  2: "Above Auto-Approve Ceiling",
};

const EVENT_METADATA = {
  PaymentExecuted: { severity: "success", label: "PaymentExecuted" },
  PaymentQuarantined: { severity: "warning", label: "PaymentQuarantined" },
  QuarantineApproved: { severity: "success", label: "QuarantineApproved" },
  QuarantineRejected: { severity: "neutral", label: "QuarantineRejected" },
  PaymentModeUpdated: { severity: "info", label: "PaymentModeUpdated" },
  SessionRevoked: { severity: "danger", label: "SessionRevoked" },
  SessionConfigured: { severity: "info", label: "SessionConfigured" },
  RecipientAllowlistUpdated: { severity: "info", label: "AllowlistUpdated" },
  RecipientDenylistUpdated: { severity: "warning", label: "DenylistUpdated" },
  IntentApproved: { severity: "info", label: "IntentApproved" },
  IntentRevoked: { severity: "neutral", label: "IntentRevoked" },
  Deposited: { severity: "success", label: "Deposited" },
  Withdrawn: { severity: "neutral", label: "Withdrawn" },
};

function shortAddr(addr) {
  if (!addr || addr.length < 12) return String(addr || "");
  return `${addr.slice(0, 6)}...${addr.slice(-4)}`;
}

function fmtUsd(val) {
  return `${ethers.formatUnits(BigInt(val), 6)} tUSD8`;
}

function formatEventSummary(name, args) {
  switch (name) {
    case "PaymentExecuted":
      return `Settled ${fmtUsd(args.amount)} to ${shortAddr(args.recipient)} (score ${args.recipientScore}/100) via session ${shortAddr(args.sessionKey)}`;
    case "PaymentQuarantined": {
      const rCode = args.reason !== undefined ? Number(args.reason) : 0;
      const rLabel = REASON_NAMES[rCode] || "Quarantine";
      return `Held #${args.qId} (${rLabel}): ${fmtUsd(args.amount)} to ${shortAddr(args.recipient)} (score ${args.recipientScore}/100)`;
    }
    case "QuarantineApproved":
      return `Owner approved #${args.qId} -> settled ${fmtUsd(args.amount)} to ${shortAddr(args.recipient)}`;
    case "QuarantineRejected":
      return `Owner rejected #${args.qId} -> unlocked ${fmtUsd(args.amount)} & refunded window budget`;
    case "PaymentModeUpdated":
      return `Switched vault mode -> ${Number(args.newMode) === 1 ? "Manual Approval Mode" : "Automatic Mode"}`;
    case "SessionRevoked":
      return `Emergency Kill-Switch revoked session key ${shortAddr(args.sessionKey)}`;
    case "SessionConfigured":
      return `Configured session ${shortAddr(args.sessionKey)}: maxTx=${fmtUsd(args.maxPerTx)}, daily=${args.dailyCap > 0n ? fmtUsd(args.dailyCap) : "unlimited"}`;
    case "RecipientAllowlistUpdated":
      return `${args.allowed ? "Allowlisted" : "Removed from allowlist"}: ${shortAddr(args.recipient)}`;
    case "RecipientDenylistUpdated":
      return `${args.denied ? "Denylisted" : "Removed from denylist"}: ${shortAddr(args.recipient)}`;
    case "IntentApproved":
      return `Pre-approved single-use intent ${shortAddr(args.intentHash)}`;
    case "IntentRevoked":
      return `Revoked unused intent ${shortAddr(args.intentHash)}`;
    case "Deposited":
      return `Deposited ${fmtUsd(args.amount)} (vault total: ${fmtUsd(args.newBalance)})`;
    case "Withdrawn":
      return `Withdrew ${fmtUsd(args.amount)} (vault total: ${fmtUsd(args.newBalance)})`;
    default:
      return `${name}`;
  }
}

/**
 * Strictly isolated per-vault on-chain event + off-chain activity controller.
 * Never mixes events across different users' vaults.
 */
export function createAuditController({ config, rpcProvider, onUpdate }) {
  let activeVault = null;
  const entries = [];
  const seenKeys = new Set();
  let lastScannedBlock = 0;
  let pollTimer = null;

  function clearEntries() {
    entries.length = 0;
    seenKeys.clear();
    lastScannedBlock = 0;
  }

  function addEntry(entry) {
    if (seenKeys.has(entry.id)) return false;
    seenKeys.add(entry.id);
    entries.unshift(entry);
    entries.sort((a, b) => b.sortKey - a.sortKey);
    if (entries.length > 200) entries.length = 200;
    return true;
  }

  function decodeRawLog(log) {
    let parsed = null;
    for (const iface of [vaultV2Iface, vaultV1Iface]) {
      try {
        parsed = iface.parseLog({ topics: log.topics, data: log.data });
        if (parsed) break;
      } catch {
        // Continue
      }
    }
    if (!parsed || parsed.name === "OwnershipTransferred" || parsed.name === "Initialized") {
      return null;
    }

    const meta = EVENT_METADATA[parsed.name] || { severity: "info", label: parsed.name };
    const id = `${log.transactionHash}-${log.index ?? log.logIndex ?? 0}`;
    return {
      id,
      type: parsed.name,
      label: meta.label,
      severity: meta.severity,
      summary: formatEventSummary(parsed.name, parsed.args),
      txHash: log.transactionHash,
      explorerUrl: `${config.explorerUrl}/tx/${log.transactionHash}`,
      blockNumber: Number(log.blockNumber),
      sortKey: Number(log.blockNumber) * 10000 + Number(log.index ?? log.logIndex ?? 0),
    };
  }

  async function scanRange(vaultAddr, fromBlock, toBlock) {
    if (!vaultAddr || toBlock < fromBlock) return false;
    const CHUNK = 900;
    const windows = [];
    for (let start = fromBlock; start <= toBlock; start += CHUNK) {
      windows.push([start, Math.min(toBlock, start + CHUNK - 1)]);
    }

    let changed = false;
    const batchResults = await Promise.all(
      windows.map(([start, end]) =>
        rpcProvider
          .getLogs({
            address: vaultAddr,
            fromBlock: start,
            toBlock: end,
          })
          .catch(() => [])
      )
    );

    // Guard against race if user switched vaults mid-flight
    if (!activeVault || activeVault.toLowerCase() !== vaultAddr.toLowerCase()) {
      return false;
    }

    for (const logs of batchResults) {
      for (const log of logs) {
        const entry = decodeRawLog(log);
        if (entry && addEntry(entry)) changed = true;
      }
    }
    return changed;
  }

  async function refresh() {
    if (!activeVault) {
      onUpdate([]);
      return;
    }
    const targetVault = activeVault;
    try {
      const latest = await rpcProvider.getBlockNumber();
      if (lastScannedBlock === 0) {
        const lookback = Math.max(0, latest - 4500);
        await scanRange(targetVault, lookback, latest);
      } else if (latest > lastScannedBlock) {
        await scanRange(targetVault, lastScannedBlock + 1, latest);
      }
      if (activeVault === targetVault) {
        lastScannedBlock = latest;
        onUpdate(entries.slice());
      }
    } catch {
      // Retain existing entries on transient RPC error
    }
  }

  function setVaultAddress(newVaultAddress) {
    const normalized = newVaultAddress && ethers.isAddress(newVaultAddress)
      ? ethers.getAddress(newVaultAddress)
      : null;
    if (normalized === activeVault) return;
    activeVault = normalized;
    clearEntries();
    onUpdate([]);
    if (activeVault) {
      refresh();
    }
  }

  function recordRevertTelemetry({ code, title, detail, txHash = null, explorerUrl = null, blockNumber = null }) {
    if (!activeVault) return;
    const now = Date.now();
    const blk = blockNumber || lastScannedBlock || null;
    addEntry({
      id: txHash ? `revert-${txHash}` : `revert-${code}-${now}-${Math.random().toString(36).slice(2, 7)}`,
      type: "RevertTelemetry",
      label: `Blocked: ${code}`,
      severity: "danger",
      summary: `${title} — ${detail}`,
      txHash,
      explorerUrl: explorerUrl || (txHash ? `${config.explorerUrl}/tx/${txHash}` : null),
      blockNumber: blk,
      sortKey: (blk || 999999999) * 10000 + 9999,
    });
    onUpdate(entries.slice());
  }

  function start() {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = setInterval(refresh, 10000);
  }

  function stop() {
    if (pollTimer) clearInterval(pollTimer);
  }

  return {
    start,
    stop,
    refresh,
    setVaultAddress,
    recordRevertTelemetry,
    getEntries: () => entries.slice(),
  };
}
