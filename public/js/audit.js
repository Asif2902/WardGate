import { ethers } from "../vendor/ethers.min.js";
import {
  WARDGATE_VAULT_ABI,
  WARDGATE_VAULT_V2_ABI,
} from "./abis.js";

const vaultV2Iface = new ethers.Interface(WARDGATE_VAULT_V2_ABI);
const vaultV1Iface = new ethers.Interface(WARDGATE_VAULT_ABI);

const REASON_NAMES = {
  0: "Low trust score",
  1: "Manual approval mode",
  2: "Above auto-approve ceiling",
  LOW_TRUST_SCORE: "Low trust score",
  MANUAL_MODE: "Manual approval mode",
  ABOVE_AUTO_CEILING: "Above auto-approve ceiling",
};

const EVENT_METADATA = {
  PaymentExecuted: { severity: "success", label: "Payment settled", icon: "checkCircle" },
  PaymentQuarantined: { severity: "warning", label: "Payment held for review", icon: "shieldAlert" },
  QuarantineApproved: { severity: "success", label: "Held payment approved", icon: "checkCircle" },
  QuarantineRejected: { severity: "neutral", label: "Held payment rejected", icon: "xCircle" },
  PaymentModeUpdated: { severity: "info", label: "Payment mode updated", icon: "sliders" },
  SessionRevoked: { severity: "danger", label: "Session revoked", icon: "shieldOff" },
  SessionConfigured: { severity: "info", label: "Session policy updated", icon: "sliders" },
  RecipientAllowlistUpdated: { severity: "info", label: "Allowlist updated", icon: "shieldCheck" },
  RecipientDenylistUpdated: { severity: "warning", label: "Denylist updated", icon: "ban" },
  IntentApproved: { severity: "info", label: "Intent approved", icon: "lock" },
  IntentRevoked: { severity: "neutral", label: "Intent revoked", icon: "xCircle" },
  Deposited: { severity: "success", label: "Vault deposit", icon: "checkCircle" },
  Withdrawn: { severity: "neutral", label: "Vault withdrawal", icon: "arrowUpRight" },
  ReputationRegistryUpdated: { severity: "info", label: "Registry updated", icon: "info" },
  PQAuthorizationConsumed: { severity: "success", label: "WOTS+ PQ signature verified", icon: "shieldCheck" },
  PQRootUpdated: { severity: "info", label: "Post-quantum root updated", icon: "lock" },
  PQVerifierUpdated: { severity: "info", label: "Post-quantum verifier updated", icon: "lock" },
  Upgraded: { severity: "warning", label: "Vault implementation upgraded", icon: "sliders" },
};

function shortAddr(addr) {
  if (!addr || addr.length < 12) return String(addr || "");
  return `${addr.slice(0, 6)}…${addr.slice(-4)}`;
}

function fmtUsd(val) {
  let big = 0n;
  if (typeof val === "bigint") {
    big = val;
  } else if (val !== null && val !== undefined && val !== "") {
    try {
      big = BigInt(val);
    } catch {
      big = 0n;
    }
  }
  const num = Number(ethers.formatUnits(big, 6));
  return `${num.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 6 })} tUSD8`;
}

function serializeArgs(args) {
  const out = {};
  if (!args) return out;
  const source = typeof args.toObject === "function" ? args.toObject() : args;
  for (const [key, val] of Object.entries(source)) {
    if (/^\d+$/.test(key)) continue;
    out[key] = typeof val === "bigint" ? val.toString() : val;
  }
  return out;
}

function formatEventSummary(name, args) {
  switch (name) {
    case "PaymentExecuted":
      return `Paid ${fmtUsd(args.amount)} to ${shortAddr(args.recipient)} (score ${args.recipientScore}/100) via ${shortAddr(args.sessionKey)}`;
    case "PaymentQuarantined": {
      const rCode = args.reason !== undefined ? Number(args.reason) : 0;
      const rLabel = REASON_NAMES[rCode] || "Held for review";
      return `Held #${args.qId} (${rLabel}): ${fmtUsd(args.amount)} to ${shortAddr(args.recipient)} (score ${args.recipientScore}/100)`;
    }
    case "QuarantineApproved":
      return `Approved #${args.qId} and released ${fmtUsd(args.amount)} to ${shortAddr(args.recipient)}`;
    case "QuarantineRejected":
      return `Rejected #${args.qId}, unlocked ${fmtUsd(args.amount)}, and refunded window budget`;
    case "PaymentModeUpdated":
      return `Switched vault mode to ${Number(args.newMode) === 1 ? "Manual approval mode" : "Automatic mode"}`;
    case "SessionRevoked":
      return `Disabled agent session ${shortAddr(args.sessionKey)} via emergency revoke`;
    case "SessionConfigured":
      return `Updated limits for ${shortAddr(args.sessionKey)}: ${fmtUsd(args.maxPerTx)}/tx, ${args.dailyCap > 0n ? `${fmtUsd(args.dailyCap)}/day` : "unlimited daily"}`;
    case "RecipientAllowlistUpdated":
      return `${args.allowed ? "Allowlisted" : "Removed from allowlist"}: ${shortAddr(args.recipient)}`;
    case "RecipientDenylistUpdated":
      return `${args.denied ? "Denylisted" : "Removed from denylist"}: ${shortAddr(args.recipient)}`;
    case "IntentApproved":
      return `Pre-approved single-use intent ${shortAddr(args.intentHash)}`;
    case "IntentRevoked":
      return `Revoked unused intent ${shortAddr(args.intentHash)}`;
    case "Deposited":
      return `Deposited ${fmtUsd(args.amount)} into vault (total ${fmtUsd(args.newBalance)})`;
    case "Withdrawn":
      return `Withdrew ${fmtUsd(args.amount)} to ${shortAddr(args.to || args.owner)} (total ${fmtUsd(args.newBalance)})`;
    case "PQAuthorizationConsumed":
      return `Verified on-chain WOTS+/Merkle leaf #${args.leafIndex} (nonce ${args.nonce}) under root ${shortAddr(args.pqRoot)}`;
    case "PQRootUpdated":
      return `Activated post-quantum Merkle root ${shortAddr(args.newRoot)}`;
    case "PQVerifierUpdated":
      return `Updated post-quantum verifier to ${shortAddr(args.newVerifier)}`;
    case "Upgraded":
      return `Upgraded vault ERC-1967 implementation to ${shortAddr(args.implementation)}`;
    default:
      return `${name}`;
  }
}

/**
 * Strictly isolated per-vault on-chain event + off-chain revert telemetry controller.
 * Never mixes events across different users' vaults.
 */
export function createAuditController({ config, rpcProvider, onUpdate }) {
  let activeVault = null;
  const entries = [];
  const seenKeys = new Set();
  let lookbackBlocks = 4500;
  let lastScannedBlock = 0;
  let earliestScannedBlock = Infinity;
  let pollTimer = null;
  let wsProvider = null;

  function storageKeyFor(vaultAddr) {
    return vaultAddr ? `wardgate_reverts_${vaultAddr.toLowerCase()}` : null;
  }

  function clearEntries() {
    entries.length = 0;
    seenKeys.clear();
    lastScannedBlock = 0;
    earliestScannedBlock = Infinity;
  }

  function loadPersistedReverts(vaultAddr) {
    const key = storageKeyFor(vaultAddr);
    if (!key) return;
    try {
      const raw = localStorage.getItem(key);
      if (!raw) return;
      const list = JSON.parse(raw);
      if (Array.isArray(list)) {
        for (const item of list) {
          if (item && item.id) addEntry(item);
        }
      }
    } catch {
      // Ignore storage errors
    }
  }

  function persistReverts() {
    const key = storageKeyFor(activeVault);
    if (!key) return;
    try {
      const reverts = entries.filter((e) => e.type === "RevertTelemetry").slice(0, 40);
      localStorage.setItem(key, JSON.stringify(reverts));
    } catch {
      // Ignore storage errors
    }
  }

  function addEntry(entry) {
    if (seenKeys.has(entry.id)) return false;
    // If an on-chain decoded log arrives for a txHash that previously had an off-chain archive placeholder, replace the placeholder.
    if (!entry.isOffchainArchive && entry.txHash) {
      const txLower = entry.txHash.toLowerCase();
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        if (entries[i].isOffchainArchive && entries[i].txHash?.toLowerCase() === txLower) {
          seenKeys.delete(entries[i].id);
          entries.splice(i, 1);
        }
      }
    }
    seenKeys.add(entry.id);
    entries.unshift(entry);
    entries.sort((a, b) => b.sortKey - a.sortKey);
    if (entries.length > 200) entries.length = 200;
    return true;
  }

  function decodeRawLog(log, blockTimestamp = null) {
    let parsed = null;
    for (const iface of [vaultV2Iface, vaultV1Iface]) {
      try {
        parsed = iface.parseLog({ topics: log.topics, data: log.data });
        if (parsed) break;
      } catch {
        // Continue
      }
    }
    if (
      !parsed ||
      parsed.name === "Transfer" ||
      parsed.name === "Approval" ||
      parsed.name === "OwnershipTransferred" ||
      parsed.name === "Initialized"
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

  async function scanRange(vaultAddr, fromBlock, toBlock) {
    if (!vaultAddr || toBlock < fromBlock) return false;
    const CHUNK = 900;
    const windows = [];
    for (let start = fromBlock; start <= toBlock; start += CHUNK) {
      windows.push([start, Math.min(toBlock, start + CHUNK - 1)]);
    }

    let changed = false;
    for (let i = 0; i < windows.length; i += 8) {
      const slice = windows.slice(i, i + 8);
      const batchResults = await Promise.all(
        slice.map(([start, end]) =>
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
    }

    if (fromBlock < earliestScannedBlock) earliestScannedBlock = fromBlock;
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
      const targetStart = Math.max(0, latest - lookbackBlocks);
      if (lastScannedBlock === 0) {
        await scanRange(targetVault, targetStart, latest);
      } else {
        if (latest > lastScannedBlock) {
          await scanRange(targetVault, lastScannedBlock + 1, latest);
        }
        if (targetStart < earliestScannedBlock) {
          await scanRange(targetVault, targetStart, earliestScannedBlock - 1);
        }
      }
      if (activeVault === targetVault) {
        lastScannedBlock = Math.max(lastScannedBlock, latest);
        onUpdate(entries.slice());
      }
    } catch {
      if (activeVault === targetVault) {
        onUpdate(entries.slice());
      }
    }
  }

  function destroyWs() {
    if (wsProvider) {
      try {
        wsProvider.destroy();
      } catch {
        // Ignore cleanup errors
      }
      wsProvider = null;
    }
  }

  function subscribeWsForVault(vaultAddr) {
    destroyWs();
    if (
      !vaultAddr ||
      !config.wsRpcUrl ||
      !/^wss?:\/\//i.test(config.wsRpcUrl) ||
      /^wss?:\/\/rpc-test\.qday\.info\/?$/i.test(config.wsRpcUrl)
    ) {
      return;
    }
    try {
      const targetVault = vaultAddr;
      wsProvider = new ethers.WebSocketProvider(config.wsRpcUrl, Number(config.chainId || 44005));
      if (wsProvider.websocket) {
        wsProvider.websocket.onerror = () => destroyWs();
        wsProvider.websocket.onclose = () => destroyWs();
      }
      wsProvider.on("error", () => destroyWs());
      wsProvider.on({ address: targetVault }, (log) => {
        if (!activeVault || activeVault.toLowerCase() !== targetVault.toLowerCase()) return;
        const entry = decodeRawLog(log);
        if (entry && addEntry(entry)) {
          onUpdate(entries.slice());
        }
      });
    } catch {
      wsProvider = null;
    }
  }

  function setVaultAddress(newVaultAddress) {
    const normalized =
      newVaultAddress && ethers.isAddress(newVaultAddress)
        ? ethers.getAddress(newVaultAddress)
        : null;
    if (normalized === activeVault) return;
    activeVault = normalized;
    clearEntries();
    destroyWs();
    if (activeVault) {
      loadPersistedReverts(activeVault);
      onUpdate(entries.slice());
      subscribeWsForVault(activeVault);
      refresh();
    } else {
      onUpdate([]);
    }
  }

  async function setLookbackBlocks(blocks) {
    lookbackBlocks = Math.max(1000, Number(blocks) || 4500);
    await refresh();
  }

  function recordRevertTelemetry({ code, title, detail, txHash = null, explorerUrl = null, blockNumber = null }) {
    if (!activeVault) return;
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

  function mergeOffchainActivities(items) {
    if (!activeVault || !Array.isArray(items) || items.length === 0) return;
    const onChainTxSet = new Set(
      entries
        .filter((e) => !e.isOffchainArchive && e.txHash)
        .map((e) => e.txHash.toLowerCase())
    );

    let changed = false;
    for (const item of items) {
      if (!item || !item.id) continue;
      if (item.vaultAddress && item.vaultAddress.toLowerCase() !== activeVault.toLowerCase()) continue;

      const primaryTx = item.txHash || null;
      const resolveTx = item.resolveTxHash || null;
      const status = String(item.status || "").toLowerCase();
      const amountLabel = item.amountUnits ? fmtUsd(item.amountUnits) : "—";
      const recShort = item.recipient ? shortAddr(item.recipient) : "—";
      const agentTag = item.agentName ? ` via ${item.agentName}` : "";

      if (primaryTx && !onChainTxSet.has(primaryTx.toLowerCase())) {
        let type = "PaymentExecuted";
        let label = "Payment settled";
        let icon = "checkCircle";
        let severity = "success";
        let summary = `Paid ${amountLabel} to ${recShort}${agentTag}`;

        if (status === "quarantined" || status === "approved" || status === "rejected") {
          type = "PaymentQuarantined";
          label = "Payment held for review";
          icon = "shieldAlert";
          severity = "warning";
          const reasonText = REASON_NAMES[item.quarantineReason] || item.quarantineReason || "Held for review";
          summary = `Held #${item.qId ?? "?"} (${reasonText}): ${amountLabel} to ${recShort}${agentTag}`;
        }

        const archiveId = `archive-${item.id}-primary`;
        const added = addEntry({
          id: archiveId,
          isOffchainArchive: true,
          type,
          rawName: `${type} (archived)`,
          label,
          icon,
          severity,
          summary,
          decodedArgs: {
            source: "Turso vault activity archive (older than RPC block scan window)",
            agentName: item.agentName || null,
            recipient: item.recipient || null,
            amountUnits: item.amountUnits || null,
            status: item.status || null,
            taskId: item.taskId || null,
            x402Url: item.x402Url || null,
            reason: item.agentReason || null,
          },
          txHash: primaryTx,
          explorerUrl: `${config.explorerUrl}/tx/${primaryTx}`,
          blockNumber: null,
          timestamp: item.createdAt ? new Date(Number(item.createdAt) * 1000).toISOString() : null,
          sortKey: Number(item.createdAt || 0),
        });
        if (added) changed = true;
      }

      if (resolveTx && !onChainTxSet.has(resolveTx.toLowerCase()) && (status === "approved" || status === "rejected")) {
        const isApproved = status === "approved";
        const type = isApproved ? "QuarantineApproved" : "QuarantineRejected";
        const archiveId = `archive-${item.id}-resolve`;
        const added = addEntry({
          id: archiveId,
          isOffchainArchive: true,
          type,
          rawName: `${type} (archived)`,
          label: isApproved ? "Held payment approved" : "Held payment rejected",
          icon: isApproved ? "checkCircle" : "xCircle",
          severity: isApproved ? "success" : "info",
          summary: isApproved
            ? `Approved #${item.qId ?? "?"} and released ${amountLabel} to ${recShort}`
            : `Rejected #${item.qId ?? "?"}, unlocked ${amountLabel}, and refunded window budget`,
          decodedArgs: {
            source: "Turso vault activity archive (older than RPC block scan window)",
            qId: item.qId ?? null,
            recipient: item.recipient || null,
            amountUnits: item.amountUnits || null,
            status: item.status,
          },
          txHash: resolveTx,
          explorerUrl: `${config.explorerUrl}/tx/${resolveTx}`,
          blockNumber: null,
          timestamp: item.resolvedAt ? new Date(Number(item.resolvedAt) * 1000).toISOString() : null,
          sortKey: Number(item.resolvedAt || item.createdAt || 0) + 1,
        });
        if (added) changed = true;
      }
    }

    if (changed) {
      onUpdate(entries.slice());
    }
  }

  function start() {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      refresh();
    }, 15000);
    if (activeVault && !wsProvider) {
      subscribeWsForVault(activeVault);
    }
  }

  function stop() {
    if (pollTimer) clearInterval(pollTimer);
    destroyWs();
  }

  return {
    start,
    stop,
    refresh,
    setVaultAddress,
    setLookbackBlocks,
    getLookbackBlocks: () => lookbackBlocks,
    recordRevertTelemetry,
    mergeOffchainActivities,
    getEntries: () => entries.slice(),
  };
}
