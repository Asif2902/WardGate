import { ethers } from "../vendor/ethers.min.js";
import { ERC8004_REGISTRY_ABI, WARDGATE_VAULT_ABI } from "./abis.js";

const vaultIface = new ethers.Interface(WARDGATE_VAULT_ABI);
const registryIface = new ethers.Interface(ERC8004_REGISTRY_ABI);

const EVENT_METADATA = {
  PaymentExecuted: { severity: "success", label: "PaymentExecuted" },
  PaymentQuarantined: { severity: "warning", label: "PaymentQuarantined" },
  QuarantineApproved: { severity: "success", label: "QuarantineApproved" },
  QuarantineRejected: { severity: "neutral", label: "QuarantineRejected" },
  SessionRevoked: { severity: "danger", label: "SessionRevoked" },
  SessionConfigured: { severity: "info", label: "SessionConfigured" },
  IntentApproved: { severity: "info", label: "IntentApproved" },
  IntentRevoked: { severity: "neutral", label: "IntentRevoked" },
  Deposited: { severity: "success", label: "Deposited" },
  Withdrawn: { severity: "neutral", label: "Withdrawn" },
  ReputationRegistryUpdated: { severity: "info", label: "RegistryUpdated" },
  Registered: { severity: "info", label: "ERC8004Registered" },
  ReputationUpdated: { severity: "info", label: "ERC8004ScoreUpdated" },
  FeedbackGiven: { severity: "success", label: "ERC8004Feedback" },
  FeedbackRevoked: { severity: "neutral", label: "ERC8004FeedbackRevoked" },
  AgentURIUpdated: { severity: "info", label: "ERC8004URIUpdated" },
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
      return `Settled ${fmtUsd(args.amount)} to ${shortAddr(args.recipient)} (ERC-8004 score ${args.recipientScore}/100) via session ${shortAddr(args.sessionKey)}`;
    case "PaymentQuarantined":
      return `Quarantined #${args.qId}: ${fmtUsd(args.amount)} to ${shortAddr(args.recipient)} blocked (score ${args.recipientScore} < min ${args.minRequiredScore})`;
    case "QuarantineApproved":
      return `Owner approved Quarantine #${args.qId} -> released ${fmtUsd(args.amount)} to ${shortAddr(args.recipient)}`;
    case "QuarantineRejected":
      return `Owner rejected Quarantine #${args.qId} -> unlocked ${fmtUsd(args.amount)} back to vault`;
    case "SessionRevoked":
      return `EMERGENCY KILL-SWITCH revoked session key ${shortAddr(args.sessionKey)}`;
    case "SessionConfigured":
      return `Policy updated for ${shortAddr(args.sessionKey)}: maxTx=${fmtUsd(args.maxPerTx)}, dailyCap=${fmtUsd(args.dailyCap)}, cooldown=${args.cooldownSeconds}s, minScore=${args.minReputationScore}`;
    case "IntentApproved":
      return `Owner pre-approved single-use intent hash ${shortAddr(args.intentHash)}`;
    case "IntentRevoked":
      return `Owner revoked intent hash ${shortAddr(args.intentHash)}`;
    case "Deposited":
      return `Deposited ${fmtUsd(args.amount)} (vault total: ${fmtUsd(args.newBalance)})`;
    case "Withdrawn":
      return `Withdrew ${fmtUsd(args.amount)} (vault total: ${fmtUsd(args.newBalance)})`;
    case "Registered":
      return `Registered ERC-8004 Identity #${args.agentId} for ${shortAddr(args.entity)}`;
    case "ReputationUpdated":
      return `Updated ERC-8004 score for ${shortAddr(args.entity)} (#${args.agentId}) -> ${args.newScore}/100 (${args.reason})`;
    case "FeedbackGiven":
      return `Client ${shortAddr(args.client)} submitted ERC-8004 feedback (${args.score}/100) on Identity #${args.agentId}`;
    case "FeedbackRevoked":
      return `Client ${shortAddr(args.client)} revoked feedback #${args.feedbackIndex} on Identity #${args.agentId}`;
    case "AgentURIUpdated":
      return `Updated ERC-8004 metadata URI for Identity #${args.agentId}`;
    default:
      return `${name}`;
  }
}

export function createAuditController({ config, rpcProvider, onUpdate }) {
  const entries = [];
  const seenKeys = new Set();
  const storageKey = `wardgate_reverts_${(config.vaultAddress || "").toLowerCase()}`;
  let lastScannedBlock = 0;
  let pollTimer = null;
  let wsProvider = null;

  function loadPersistedReverts() {
    try {
      const raw = localStorage.getItem(storageKey);
      if (!raw) return;
      const list = JSON.parse(raw);
      if (Array.isArray(list)) {
        for (const item of list) {
          if (item && item.txHash) addEntry(item);
        }
      }
    } catch {
      // Ignore storage errors
    }
  }

  function persistReverts() {
    try {
      const reverts = entries.filter((e) => e.type === "RevertTelemetry" && e.txHash).slice(0, 40);
      localStorage.setItem(storageKey, JSON.stringify(reverts));
    } catch {
      // Ignore storage errors
    }
  }

  function addEntry(entry) {
    if (seenKeys.has(entry.id)) return false;
    seenKeys.add(entry.id);
    entries.unshift(entry);
    entries.sort((a, b) => b.sortKey - a.sortKey);
    if (entries.length > 150) entries.length = 150;
    return true;
  }

  function decodeRawLog(log, blockTimestamp = null) {
    let parsed = null;
    for (const iface of [vaultIface, registryIface]) {
      try {
        parsed = iface.parseLog({ topics: log.topics, data: log.data });
        if (parsed) break;
      } catch {
        // Try next interface
      }
    }
    if (
      !parsed ||
      parsed.name === "Transfer" ||
      parsed.name === "Approval" ||
      parsed.name === "OwnershipTransferred" ||
      parsed.name === "MetadataUpdate" ||
      parsed.name === "BatchMetadataUpdate"
    ) {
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
      timestamp: blockTimestamp ? new Date(blockTimestamp * 1000).toISOString() : null,
      sortKey: Number(log.blockNumber) * 10000 + Number(log.index ?? log.logIndex ?? 0),
    };
  }

  async function scanRange(fromBlock, toBlock) {
    const targets = [config.vaultAddress, config.registryAddress].filter(Boolean);
    if (targets.length === 0 || toBlock < fromBlock) return false;
    // QDay Aevum RPC enforces max range: 1000 blocks on eth_getLogs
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
            address: targets,
            fromBlock: start,
            toBlock: end,
          })
          .catch(() => [])
      )
    );

    for (const logs of batchResults) {
      for (const log of logs) {
        const entry = decodeRawLog(log);
        if (entry && addEntry(entry)) changed = true;
      }
    }
    return changed;
  }

  async function refresh() {
    try {
      const latest = await rpcProvider.getBlockNumber();
      if (lastScannedBlock === 0) {
        const lookback = Math.max(0, latest - 4500);
        await scanRange(lookback, latest);
      } else if (latest > lastScannedBlock) {
        await scanRange(lastScannedBlock + 1, latest);
      }
      lastScannedBlock = latest;
      onUpdate(entries.slice());
    } catch {
      // Retain existing entries on transient RPC error
    }
  }

  function recordRevertTelemetry({ code, title, detail, txHash = null, explorerUrl = null, blockNumber = null }) {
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
      timestamp: new Date(now).toISOString(),
      sortKey: (blk || 999999999) * 10000 + 9999,
    });
    persistReverts();
    onUpdate(entries.slice());
  }

  function start() {
    loadPersistedReverts();
    refresh();
    pollTimer = setInterval(refresh, 8000);

    const targets = [config.vaultAddress, config.registryAddress].filter(Boolean);
    if (config.wsRpcUrl && targets.length > 0) {
      try {
        wsProvider = new ethers.WebSocketProvider(config.wsRpcUrl, Number(config.chainId || 44005));
        if (wsProvider.websocket) {
          wsProvider.websocket.onerror = () => {};
        }
        wsProvider.on("error", () => {});
        wsProvider.on({ address: targets }, (log) => {
          const entry = decodeRawLog(log);
          if (entry && addEntry(entry)) {
            onUpdate(entries.slice());
          }
        });
      } catch {
        wsProvider = null;
      }
    }
  }

  function stop() {
    if (pollTimer) clearInterval(pollTimer);
    if (wsProvider) {
      try {
        wsProvider.destroy();
      } catch {
        // Ignore cleanup errors
      }
    }
  }

  return { start, stop, refresh, recordRevertTelemetry, getEntries: () => entries.slice() };
}
