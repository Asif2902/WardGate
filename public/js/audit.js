import { ethers } from "../vendor/ethers.min.js";
import { ERC8004_REGISTRY_ABI, WARDGATE_VAULT_ABI } from "./abis.js";

const vaultIface = new ethers.Interface(WARDGATE_VAULT_ABI);
const registryIface = new ethers.Interface(ERC8004_REGISTRY_ABI);

const EVENT_METADATA = {
  PaymentExecuted: { severity: "success", label: "Payment settled", icon: "checkCircle" },
  PaymentQuarantined: { severity: "warning", label: "Payment held for review", icon: "shieldAlert" },
  QuarantineApproved: { severity: "success", label: "Held payment approved", icon: "checkCircle" },
  QuarantineRejected: { severity: "neutral", label: "Held payment rejected", icon: "xCircle" },
  SessionRevoked: { severity: "danger", label: "Session revoked", icon: "shieldOff" },
  SessionConfigured: { severity: "info", label: "Session policy updated", icon: "sliders" },
  IntentApproved: { severity: "info", label: "Intent approved", icon: "lock" },
  IntentRevoked: { severity: "neutral", label: "Intent revoked", icon: "xCircle" },
  Deposited: { severity: "success", label: "Vault deposit", icon: "checkCircle" },
  Withdrawn: { severity: "neutral", label: "Vault withdrawal", icon: "arrowUpRight" },
  ReputationRegistryUpdated: { severity: "info", label: "Registry updated", icon: "info" },
  Registered: { severity: "info", label: "Identity registered", icon: "shieldCheck" },
  ReputationUpdated: { severity: "info", label: "Trust score updated", icon: "shieldCheck" },
  FeedbackGiven: { severity: "success", label: "Feedback submitted", icon: "checkCircle" },
  FeedbackRevoked: { severity: "neutral", label: "Feedback revoked", icon: "xCircle" },
  AgentURIUpdated: { severity: "info", label: "Metadata URI updated", icon: "info" },
};

function shortAddr(addr) {
  if (!addr || addr.length < 12) return String(addr || "");
  return `${addr.slice(0, 6)}…${addr.slice(-4)}`;
}

function fmtUsd(val) {
  const num = Number(ethers.formatUnits(BigInt(val), 6));
  return `${num.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 6 })} tUSD8`;
}

function serializeArgs(args) {
  const out = {};
  if (!args) return out;
  for (const [key, val] of Object.entries(args)) {
    if (/^\d+$/.test(key)) continue;
    out[key] = typeof val === "bigint" ? val.toString() : val;
  }
  return out;
}

function formatEventSummary(name, args) {
  switch (name) {
    case "PaymentExecuted":
      return `Paid ${fmtUsd(args.amount)} to ${shortAddr(args.recipient)} (score ${args.recipientScore}/100)`;
    case "PaymentQuarantined":
      return `Held #${args.qId}: ${fmtUsd(args.amount)} to ${shortAddr(args.recipient)} (score ${args.recipientScore}, min ${args.minRequiredScore})`;
    case "QuarantineApproved":
      return `Approved #${args.qId} and released ${fmtUsd(args.amount)} to ${shortAddr(args.recipient)}`;
    case "QuarantineRejected":
      return `Rejected #${args.qId} and returned ${fmtUsd(args.amount)} to available balance`;
    case "SessionRevoked":
      return `Disabled agent session ${shortAddr(args.sessionKey)} via emergency revoke`;
    case "SessionConfigured":
      return `Updated limits for ${shortAddr(args.sessionKey)}: ${fmtUsd(args.maxPerTx)}/tx, ${fmtUsd(args.dailyCap)}/day, ${args.cooldownSeconds}s cooldown`;
    case "IntentApproved":
      return `Pre-approved single-use intent ${shortAddr(args.intentHash)}`;
    case "IntentRevoked":
      return `Revoked intent ${shortAddr(args.intentHash)}`;
    case "Deposited":
      return `Deposited ${fmtUsd(args.amount)} into vault (total ${fmtUsd(args.newBalance)})`;
    case "Withdrawn":
      return `Withdrew ${fmtUsd(args.amount)} to owner (total ${fmtUsd(args.newBalance)})`;
    case "Registered":
      return `Registered ERC-8004 identity #${args.agentId} for ${shortAddr(args.entity)}`;
    case "ReputationUpdated":
      return `Updated trust score for ${shortAddr(args.entity)} to ${args.newScore}/100`;
    case "FeedbackGiven":
      return `Client ${shortAddr(args.client)} submitted score ${args.score}/100 for identity #${args.agentId}`;
    case "FeedbackRevoked":
      return `Client ${shortAddr(args.client)} revoked feedback #${args.feedbackIndex}`;
    case "AgentURIUpdated":
      return `Updated metadata URI for identity #${args.agentId}`;
    default:
      return `${name}`;
  }
}

export function createAuditController({ config, rpcProvider, onUpdate }) {
  const entries = [];
  const seenKeys = new Set();
  const storageKey = `wardgate_reverts_${(config.vaultAddress || "").toLowerCase()}`;
  let lookbackBlocks = 4500;
  let lastScannedBlock = 0;
  let earliestScannedBlock = Infinity;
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
    if (entries.length > 200) entries.length = 200;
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

    const meta = EVENT_METADATA[parsed.name] || { severity: "info", label: parsed.name, icon: "info" };
    const id = `${log.transactionHash}-${log.index ?? log.logIndex ?? 0}`;
    return {
      id,
      type: parsed.name,
      rawName: parsed.name,
      label: meta.label,
      icon: meta.icon,
      severity: meta.severity,
      summary: formatEventSummary(parsed.name, parsed.args),
      decodedArgs: serializeArgs(parsed.args),
      contractAddress: log.address,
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
    const CHUNK = 900;
    const windows = [];
    for (let start = fromBlock; start <= toBlock; start += CHUNK) {
      windows.push([start, Math.min(toBlock, start + CHUNK - 1)]);
    }

    // Batch in groups of 8 to respect RPC limits cleanly
    let changed = false;
    for (let i = 0; i < windows.length; i += 8) {
      const slice = windows.slice(i, i + 8);
      const batchResults = await Promise.all(
        slice.map(([start, end]) =>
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
    }
    if (fromBlock < earliestScannedBlock) earliestScannedBlock = fromBlock;
    return changed;
  }

  async function refresh() {
    try {
      const latest = await rpcProvider.getBlockNumber();
      const targetStart = Math.max(0, latest - lookbackBlocks);
      if (lastScannedBlock === 0) {
        await scanRange(targetStart, latest);
      } else {
        if (latest > lastScannedBlock) {
          await scanRange(lastScannedBlock + 1, latest);
        }
        if (targetStart < earliestScannedBlock) {
          await scanRange(targetStart, earliestScannedBlock - 1);
        }
      }
      lastScannedBlock = Math.max(lastScannedBlock, latest);
      onUpdate(entries.slice());
    } catch {
      onUpdate(entries.slice());
    }
  }

  async function setLookbackBlocks(blocks) {
    lookbackBlocks = Math.max(1000, Number(blocks) || 4500);
    await refresh();
  }

  function recordRevertTelemetry({ code, title, detail, txHash = null, explorerUrl = null, blockNumber = null }) {
    const now = Date.now();
    const blk = blockNumber || lastScannedBlock || null;
    addEntry({
      id: txHash ? `revert-${txHash}` : `revert-${code}-${now}-${Math.random().toString(36).slice(2, 7)}`,
      type: "RevertTelemetry",
      rawName: code || "Revert",
      label: "Payment blocked",
      icon: "ban",
      severity: "danger",
      summary: `${title}: ${detail}`,
      decodedArgs: { code, title, detail },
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
    pollTimer = setInterval(refresh, 10000);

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

  return {
    start,
    stop,
    refresh,
    setLookbackBlocks,
    getLookbackBlocks: () => lookbackBlocks,
    recordRevertTelemetry,
    getEntries: () => entries.slice(),
  };
}
