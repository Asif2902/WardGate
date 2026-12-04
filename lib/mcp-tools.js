import crypto from "node:crypto";
import { ethers } from "ethers";
import {
  evaluateVaultCounterpartyTrust,
  explorerAddressUrl,
  explorerTxUrl,
  getEnvConfig,
  getProvider,
  getVaultV2Contract,
  readVaultSnapshot,
} from "./chain.js";
import {
  getActivityByQuarantineId,
  listPaymentActivities,
  markQuarantineActivityResolved,
  recordPaymentActivity,
} from "./db.js";
import { executeVaultV2Payment } from "./relayer.js";
import { validateSafeX402Url } from "./ssrf.js";
import { decodeX402Header, encodeX402Header } from "./x402.js";

const UINT256_MAX = (1n << 256n) - 1n;

function fmtCap(val) {
  const big = BigInt(val);
  if (big === 0n || big === UINT256_MAX) return "unlimited";
  return `${ethers.formatUnits(big, 6)} tUSD8`;
}

export const MCP_TOOL_DEFINITIONS = [
  {
    name: "wardgate_get_vault_status",
    title: "Get Smart Vault Status & Spending Limits",
    description:
      "Inspect the authenticated user's non-custodial WardGate smart vault balances (tUSD8), active payment mode (AUTOMATIC vs MANUAL_APPROVAL), remaining daily/weekly/monthly spending limits, cooldown timer, and pending approval queue count.",
    annotations: {
      title: "Get Smart Vault Status",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "wardgate_check_counterparty_trust",
    title: "Evaluate Counterparty ERC-8004 Trust Score",
    description:
      "Evaluate an EVM recipient address against the user's WardGate vault allowlist/denylist and the on-chain Sybil-hardened ERC-8004 Reputation Registry to predict whether a payment will settle automatically, hold for manual approval/quarantine, or revert.",
    annotations: {
      title: "Check Counterparty Trust",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        recipient: {
          type: "string",
          description: "42-character 0x EVM address of the API provider or recipient.",
        },
        amountTusd8: {
          type: "string",
          description: "Optional payment amount in tUSD8 (e.g. '0.10') to check against per-tx and auto-approve ceilings.",
        },
      },
      required: ["recipient"],
      additionalProperties: false,
    },
  },
  {
    name: "wardgate_fetch_x402",
    title: "Fetch Paid API via HTTP 402 (x402 v2)",
    description:
      "Fetch an HTTP/HTTPS API endpoint with automatic HTTP 402 (x402 v2) payment handling via the user's WardGate vault. If the vault is in AUTOMATIC mode and rules/trust pass, pays in tUSD8 and returns the unlocked 200 OK response. If in MANUAL_APPROVAL mode or low trust, holds funds safely in Quarantine pending user approval on the WardGate website.",
    annotations: {
      title: "Fetch Paid x402 API",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        url: {
          type: "string",
          description: "Target HTTPS x402 API URL (or /api/x402/trusted testbed path).",
        },
        method: {
          type: "string",
          enum: ["GET", "POST"],
          description: "HTTP method (defaults to GET).",
        },
        maxAmountTusd8: {
          type: "string",
          description: "Maximum tUSD8 the agent is willing to pay for this call (e.g. '0.50').",
        },
        reason: {
          type: "string",
          description: "Clear human-readable explanation shown to the vault owner describing why this API call is needed.",
        },
      },
      required: ["url", "reason"],
      additionalProperties: false,
    },
  },
  {
    name: "wardgate_request_payment",
    title: "Request Policy-Bounded Vault Payment",
    description:
      "Submit a policy-governed tUSD8 payment from the user's WardGate smart vault to a recipient address. Enforces per-tx, daily, weekly, and monthly limits, Automatic vs Manual Approval mode, and ERC-8004 trust checks.",
    annotations: {
      title: "Request Vault Payment",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        recipient: {
          type: "string",
          description: "42-character 0x EVM recipient address.",
        },
        amountTusd8: {
          type: "string",
          description: "Exact tUSD8 amount to pay (up to 6 decimals, e.g. '0.25').",
        },
        reason: {
          type: "string",
          description: "Human-readable purpose of this payment for the owner's dashboard and approval queue.",
        },
        taskId: {
          type: "string",
          description: "Optional unique task identifier (idempotency key).",
        },
      },
      required: ["recipient", "amountTusd8", "reason"],
      additionalProperties: false,
    },
  },
  {
    name: "wardgate_check_payment_status",
    title: "Check Quarantined Payment Status & Unlock",
    description:
      "Check the live on-chain resolution status of a pending/quarantined WardGate payment by quarantineId. If approved by the user and originally tied to an x402 URL, automatically completes the x402 unlock retry and returns the paid API data.",
    annotations: {
      title: "Check Payment Status",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        quarantineId: {
          type: "string",
          description: "Numeric quarantine queue ID returned when a payment was held pending approval.",
        },
      },
      required: ["quarantineId"],
      additionalProperties: false,
    },
  },
  {
    name: "wardgate_list_payment_history",
    title: "List Smart Vault Payment History",
    description:
      "List recent isolated payment settlements, pending manual approvals, and blocked attempts for this user's WardGate vault.",
    annotations: {
      title: "List Payment History",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        limit: {
          type: "number",
          description: "Maximum entries to return (1-50, default 15).",
        },
      },
      additionalProperties: false,
    },
  },
];

function ensureScope(agent, requiredScope) {
  if (!agent.scopes?.includes(requiredScope)) {
    throw new Error(`MCP token lacks required scope '${requiredScope}'.`);
  }
}

// QDay Aevum RPC rejects eth_getLogs ranges wider than ~1,000 blocks, so keep every window small.
const LOG_WINDOW = 900;

async function findFirstBlockAtOrAfter(provider, targetTs, latest) {
  let lo = 0;
  let hi = latest;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const blk = await provider.getBlock(mid);
    if (!blk || Number(blk.timestamp) < targetTs) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Finds the `QuarantineApproved(qId)` settlement tx. Uses the on-chain `resolvedAt` timestamp to locate the
 * exact block (binary search), then queries a tiny log window; falls back to a bounded recent scan.
 */
async function findQuarantineApprovalTxOnChain(provider, vault, vaultAddress, qId, resolvedAt = 0) {
  const filter = vault.filters.QuarantineApproved(BigInt(qId));
  let latest;
  try {
    latest = await provider.getBlockNumber();
  } catch {
    return null;
  }

  const ts = Number(resolvedAt || 0);
  if (ts > 0) {
    try {
      const block = await findFirstBlockAtOrAfter(provider, ts, latest);
      const logs = await vault.queryFilter(filter, Math.max(0, block - 3), Math.min(latest, block + 3));
      if (logs && logs.length > 0) return logs[logs.length - 1].transactionHash;
    } catch {
      // Fall through to bounded scan
    }
  }

  for (let toBlock = latest, i = 0; toBlock >= 0 && i < 12; toBlock -= LOG_WINDOW, i++) {
    const fromBlock = Math.max(0, toBlock - LOG_WINDOW + 1);
    try {
      const logs = await vault.queryFilter(filter, fromBlock, toBlock);
      if (logs && logs.length > 0) return logs[logs.length - 1].transactionHash;
    } catch {
      // Skip window on transient RPC error
    }
    if (fromBlock === 0) break;
  }
  return null;
}

export async function executeMcpTool({ toolName, args = {}, agent, sessionWallet, baseUrl }) {
  const cfg = getEnvConfig();
  const provider = getProvider();
  const vault = getVaultV2Contract(agent.vaultAddress, provider);

  if (toolName === "wardgate_get_vault_status") {
    ensureScope(agent, "vault:read");
    const snap = await readVaultSnapshot(agent.vaultAddress, agent.sessionKeyAddress, provider);
    const s = snap.session;
    return {
      network: `${cfg.networkName} (${cfg.chainId})`,
      vaultAddress: ethers.getAddress(agent.vaultAddress),
      vaultGeneration: snap.vaultGeneration,
      postQuantumProtected: Boolean(snap.pqProtected),
      vaultExplorerUrl: explorerAddressUrl(agent.vaultAddress),
      ownerAddress: snap.vaultOwner,
      agentName: agent.agentName,
      sessionKeyAddress: ethers.getAddress(agent.sessionKeyAddress),
      paymentMode: Number(snap.paymentMode) === 1 ? "MANUAL_APPROVAL" : "AUTOMATIC",
      balances: {
        totalTusd8: ethers.formatUnits(snap.vaultTotal, 6),
        availableTusd8: ethers.formatUnits(snap.vaultAvailable, 6),
        reservedInQuarantineTusd8: ethers.formatUnits(snap.reservedQuarantine, 6),
      },
      pendingApprovalsCount: Number(snap.pendingQuarantineCount),
      sessionPolicy: {
        activeNow: s.activeNow,
        expiresAtIso: Number(s.expiresAt) > 0 ? new Date(Number(s.expiresAt) * 1000).toISOString() : null,
        maxPerTx: fmtCap(s.maxPerTx),
        autoApproveMaxTx: fmtCap(s.autoApproveMaxTx),
        daily: {
          cap: fmtCap(s.dailyCap),
          spent: `${ethers.formatUnits(s.effectiveSpentDay, 6)} tUSD8`,
          remaining: fmtCap(s.remainingDay),
        },
        weekly: {
          cap: fmtCap(s.weeklyCap),
          spent: `${ethers.formatUnits(s.effectiveSpentWeek, 6)} tUSD8`,
          remaining: fmtCap(s.remainingWeek),
        },
        monthly: {
          cap: fmtCap(s.monthlyCap),
          spent: `${ethers.formatUnits(s.effectiveSpentMonth, 6)} tUSD8`,
          remaining: fmtCap(s.remainingMonth),
        },
        cooldownSeconds: Number(s.cooldownSeconds),
        cooldownRemainingSeconds: Number(s.cooldownRemaining),
        minReputationScore: Number(s.minReputationScore),
        allowlistOnly: Boolean(s.allowlistOnly),
      },
    };
  }

  if (toolName === "wardgate_check_counterparty_trust") {
    ensureScope(agent, "vault:read");
    if (!ethers.isAddress(args.recipient)) {
      throw new Error("Invalid 0x recipient address.");
    }
    const recipient = ethers.getAddress(args.recipient);
    const [snap, isAllowlisted, isDenylisted, { trustEval }] = await Promise.all([
      readVaultSnapshot(agent.vaultAddress, agent.sessionKeyAddress, provider),
      vault.allowlistedRecipients(recipient),
      vault.denylistedRecipients(recipient),
      evaluateVaultCounterpartyTrust(agent.vaultAddress, recipient, provider),
    ]);

    const amountUnits = args.amountTusd8 ? ethers.parseUnits(String(args.amountTusd8), 6) : 0n;
    let predictedOutcome = "AUTO_SETTLE";
    let explanation = "Counterparty satisfies vault trust and automatic execution rules.";

    if (isDenylisted) {
      predictedOutcome = "HARD_REVERT_DENYLISTED";
      explanation = "Recipient is explicitly denylisted on this vault.";
    } else if (snap.session.allowlistOnly && !isAllowlisted) {
      predictedOutcome = "HARD_REVERT_NOT_ALLOWLISTED";
      explanation = "Session requires allowlisted recipients only.";
    } else if (amountUnits > 0n && amountUnits > snap.session.maxPerTx) {
      predictedOutcome = "HARD_REVERT_EXCEEDS_MAX_PER_TX";
      explanation = `Amount exceeds maxPerTx (${ethers.formatUnits(snap.session.maxPerTx, 6)} tUSD8).`;
    } else if (Number(snap.paymentMode) === 1) {
      predictedOutcome = "HOLD_MANUAL_APPROVAL";
      explanation = "Vault is in MANUAL_APPROVAL mode; every payment requires explicit owner approval on WardGate.";
    } else if (amountUnits > 0n && amountUnits > snap.session.autoApproveMaxTx) {
      predictedOutcome = "HOLD_QUARANTINE_ABOVE_AUTO_CEILING";
      explanation = `Amount exceeds autoApproveMaxTx (${ethers.formatUnits(snap.session.autoApproveMaxTx, 6)} tUSD8) and will hold for owner review.`;
    } else if (!isAllowlisted && Number(trustEval.effectiveScore) < Number(snap.session.minReputationScore)) {
      predictedOutcome = "HOLD_QUARANTINE_LOW_TRUST";
      explanation = `Effective ERC-8004 trust score (${trustEval.effectiveScore}/100) is below session minimum (${snap.session.minReputationScore}/100) and recipient is not allowlisted.`;
    }

    return {
      recipient,
      predictedOutcome,
      explanation,
      vaultRules: {
        paymentMode: Number(snap.paymentMode) === 1 ? "MANUAL_APPROVAL" : "AUTOMATIC",
        allowlisted: isAllowlisted,
        denylisted: isDenylisted,
        minRequiredScore: Number(snap.session.minReputationScore),
      },
      erc8004Trust: {
        registered: trustEval.registered,
        attested: trustEval.attested,
        tier: Number(trustEval.tier) === 2 ? "ATTESTED_VERIFIED" : Number(trustEval.tier) === 1 ? "UNATTESTED_COMMUNITY" : "UNREGISTERED",
        effectiveScore: Number(trustEval.effectiveScore),
        attestedScore: Number(trustEval.attestedScore),
        bayesianCommunityScore: Number(trustEval.bayesianCommunityScore),
        uniqueVerifiedPayers: Number(trustEval.uniqueVerifiedPayers),
        settledVolumeTusd8: ethers.formatUnits(trustEval.settledVolumeUnits, 6),
        quarantineRejections: Number(trustEval.quarantineRejections),
      },
    };
  }

  if (toolName === "wardgate_request_payment") {
    ensureScope(agent, "payment:request");
    if (!sessionWallet) {
      throw new Error("This MCP connection is in self-custody mode; sign EIP-712 locally and submit via /api/payments.");
    }
    if (!ethers.isAddress(args.recipient)) {
      throw new Error("Invalid 0x recipient address.");
    }
    const amountUnits = ethers.parseUnits(String(args.amountTusd8), 6);
    if (amountUnits <= 0n) throw new Error("amountTusd8 must be greater than 0.");

    const rawTask = args.taskId
      ? String(args.taskId).trim()
      : `mcp-pay-${agent.id}-${Date.now()}-${crypto.randomUUID()}`;
    const taskId = /^0x[0-9a-fA-F]{64}$/.test(rawTask) ? rawTask : ethers.id(rawTask);

    const snap = await readVaultSnapshot(agent.vaultAddress, agent.sessionKeyAddress, provider);
    const modeLabel = Number(snap.paymentMode) === 1 ? "MANUAL_APPROVAL" : "AUTOMATIC";

    const result = await executeVaultV2Payment({
      vaultAddress: agent.vaultAddress,
      sessionWallet,
      recipient: args.recipient,
      amountUnits,
      taskId,
      broadcastReverts: false,
    });

    await recordPaymentActivity({
      vaultAddress: agent.vaultAddress,
      ownerAddress: agent.ownerAddress,
      sessionKeyAddress: agent.sessionKeyAddress,
      agentId: agent.id,
      agentName: agent.agentName,
      qId: result.quarantine?.qId ?? null,
      taskId,
      txHash: result.txHash || null,
      recipient: args.recipient,
      amountUnits: amountUnits.toString(),
      status: result.outcome,
      modeAtCreation: modeLabel,
      quarantineReason: result.quarantine?.reason || result.error?.code || null,
      agentReason: args.reason,
    });

    if (result.outcome === "executed") {
      return {
        status: "settled",
        vaultAddress: agent.vaultAddress,
        recipient: ethers.getAddress(args.recipient),
        paidTusd8: ethers.formatUnits(amountUnits, 6),
        taskId,
        txHash: result.txHash,
        blockNumber: result.blockNumber,
        explorerUrl: result.explorerUrl,
      };
    }

    if (result.outcome === "quarantined") {
      return {
        status: "pending_owner_approval",
        quarantineId: result.quarantine.qId,
        holdReason: result.quarantine.reason,
        vaultAddress: agent.vaultAddress,
        recipient: ethers.getAddress(args.recipient),
        reservedTusd8: ethers.formatUnits(amountUnits, 6),
        taskId,
        txHash: result.txHash,
        explorerUrl: result.explorerUrl,
        approvalDashboardUrl: `${baseUrl}/?vault=${agent.vaultAddress}&view=quarantine`,
        nextStep: `Payment is safely held in WardGate pending owner approval (Queue #${result.quarantine.qId}). Ask the user to approve it on WardGate, then call wardgate_check_payment_status.`,
      };
    }

    return {
      isError: true,
      status: "blocked_by_firewall",
      error: result.error,
      vaultAddress: agent.vaultAddress,
    };
  }

  if (toolName === "wardgate_fetch_x402") {
    ensureScope(agent, "x402:fetch");
    ensureScope(agent, "payment:request");
    if (!sessionWallet) {
      throw new Error("Envelope signing key unavailable for self-custody connection.");
    }

    const safeUrl = await validateSafeX402Url(String(args.url), baseUrl);
    const method = args.method === "POST" ? "POST" : "GET";
    const hasExplicitAgentMax =
      args.maxAmountTusd8 !== undefined &&
      args.maxAmountTusd8 !== null &&
      String(args.maxAmountTusd8).trim() !== "";
    const maxUnits = hasExplicitAgentMax ? ethers.parseUnits(String(args.maxAmountTusd8), 6) : null;

    const initialRes = await fetch(safeUrl, {
      method,
      headers: { Accept: "application/json" },
      redirect: "error",
    });

    if (initialRes.status !== 402) {
      const bodyText = await initialRes.text();
      let parsedBody = bodyText;
      try {
        parsedBody = JSON.parse(bodyText);
      } catch {
        // Keep text body
      }
      return {
        status: initialRes.status,
        paid: false,
        url: safeUrl,
        data: parsedBody,
      };
    }

    const reqHeader = initialRes.headers.get("payment-required");
    const reqDecoded = decodeX402Header(reqHeader);
    if (!reqDecoded || !reqDecoded.payTo || !reqDecoded.amount) {
      throw new Error(`Endpoint returned HTTP 402 without a valid x402 PAYMENT-REQUIRED header.`);
    }

    if (Number(reqDecoded.chainId) !== Number(cfg.chainId)) {
      throw new Error(`x402 chain mismatch: expected ${cfg.chainId}, endpoint requested ${reqDecoded.chainId}.`);
    }
    if (String(reqDecoded.asset).toLowerCase() !== cfg.tusd8Address.toLowerCase()) {
      throw new Error(`Unsupported x402 payment token ${reqDecoded.asset}; only tUSD8 (${cfg.tusd8Address}) is permitted.`);
    }

    const requiredUnits = BigInt(reqDecoded.amount);
    if (maxUnits !== null && requiredUnits > maxUnits) {
      return {
        isError: true,
        status: "exceeds_agent_max_amount",
        message: `Endpoint requested ${ethers.formatUnits(requiredUnits, 6)} tUSD8, exceeding caller maxAmountTusd8 (${ethers.formatUnits(maxUnits, 6)} tUSD8).`,
        paymentRequirement: reqDecoded,
      };
    }

    const challengeTaskId =
      typeof reqDecoded.taskId === "string" && /^0x[0-9a-fA-F]{64}$/.test(reqDecoded.taskId)
        ? reqDecoded.taskId
        : null;
    const challengeToken =
      typeof reqDecoded.challengeToken === "string" && reqDecoded.challengeToken.length > 0
        ? reqDecoded.challengeToken
        : null;
    const taskId = challengeTaskId || ethers.id(`mcp-x402-${agent.id}-${Date.now()}-${crypto.randomUUID()}`);
    const snap = await readVaultSnapshot(agent.vaultAddress, agent.sessionKeyAddress, provider);
    const modeLabel = Number(snap.paymentMode) === 1 ? "MANUAL_APPROVAL" : "AUTOMATIC";

    const payRes = await executeVaultV2Payment({
      vaultAddress: agent.vaultAddress,
      sessionWallet,
      recipient: reqDecoded.payTo,
      amountUnits: requiredUnits,
      taskId,
      broadcastReverts: false,
    });

    await recordPaymentActivity({
      vaultAddress: agent.vaultAddress,
      ownerAddress: agent.ownerAddress,
      sessionKeyAddress: agent.sessionKeyAddress,
      agentId: agent.id,
      agentName: agent.agentName,
      qId: payRes.quarantine?.qId ?? null,
      taskId,
      txHash: payRes.txHash || null,
      recipient: reqDecoded.payTo,
      amountUnits: requiredUnits.toString(),
      status: payRes.outcome,
      modeAtCreation: modeLabel,
      quarantineReason: payRes.quarantine?.reason || payRes.error?.code || null,
      x402Url: safeUrl,
      x402ChallengeToken: challengeToken,
      agentReason: args.reason,
    });

    if (payRes.outcome === "executed") {
      const proofHeader = encodeX402Header({
        txHash: payRes.txHash,
        taskId,
        vaultAddress: agent.vaultAddress,
        ...(challengeToken ? { challengeToken } : {}),
      });
      const unlockedRes = await fetch(safeUrl, {
        method,
        headers: {
          Accept: "application/json",
          "PAYMENT-SIGNATURE": proofHeader,
          "X-PAYMENT": proofHeader,
        },
        redirect: "error",
      });
      const unlockedBody = await unlockedRes.json().catch(() => ({}));
      return {
        status: unlockedRes.status,
        outcome: "settled_and_unlocked",
        paid: true,
        paidTusd8: ethers.formatUnits(requiredUnits, 6),
        recipient: reqDecoded.payTo,
        txHash: payRes.txHash,
        explorerUrl: payRes.explorerUrl,
        unlockedData: unlockedBody,
      };
    }

    if (payRes.outcome === "quarantined") {
      return {
        status: 202,
        outcome: "pending_owner_approval",
        paid: false,
        quarantineId: payRes.quarantine.qId,
        holdReason: payRes.quarantine.reason,
        reservedTusd8: ethers.formatUnits(requiredUnits, 6),
        recipient: reqDecoded.payTo,
        txHash: payRes.txHash,
        explorerUrl: payRes.explorerUrl,
        approvalDashboardUrl: `${baseUrl}/?vault=${agent.vaultAddress}&view=quarantine`,
        nextStep: `Payment is held in WardGate Queue #${payRes.quarantine.qId} (${payRes.quarantine.reason}). Ask the user to approve it on the WardGate website, then call wardgate_check_payment_status with quarantineId='${payRes.quarantine.qId}' to retrieve the unlocked x402 API response.`,
      };
    }

    return {
      isError: true,
      outcome: "blocked_by_firewall",
      error: payRes.error,
    };
  }

  if (toolName === "wardgate_check_payment_status") {
    ensureScope(agent, "vault:read");
    const qId = BigInt(args.quarantineId);
    const [payment, meta] = await vault.getQuarantineItem(qId);
    const activity = await getActivityByQuarantineId(agent.vaultAddress, qId.toString());

    if (!payment.resolved) {
      return {
        quarantineId: qId.toString(),
        status: "pending_owner_approval",
        recipient: payment.recipient,
        amountTusd8: ethers.formatUnits(payment.amount, 6),
        approvalDashboardUrl: `${baseUrl}/?vault=${agent.vaultAddress}&view=quarantine`,
      };
    }

    if (!meta.approved) {
      return {
        quarantineId: qId.toString(),
        status: "rejected_by_owner",
        recipient: payment.recipient,
        amountTusd8: ethers.formatUnits(payment.amount, 6),
        resolvedAtIso: new Date(Number(meta.resolvedAt) * 1000).toISOString(),
      };
    }

    let unlockedData = null;
    let unlockError = null;
    let settleTxHash = activity?.resolve_tx_hash || null;
    if (!settleTxHash) {
      settleTxHash = await findQuarantineApprovalTxOnChain(provider, vault, agent.vaultAddress, qId, meta.resolvedAt);
      if (settleTxHash) {
        await markQuarantineActivityResolved({
          vaultAddress: agent.vaultAddress,
          qId: Number(qId),
          status: "approved",
          resolveTxHash: settleTxHash,
        }).catch(() => {});
      }
    }

    if (activity?.x402_url && settleTxHash) {
      try {
        const safeUrl = await validateSafeX402Url(activity.x402_url, baseUrl);
        const proofHeader = encodeX402Header({
          txHash: settleTxHash,
          taskId: meta.taskId,
          vaultAddress: agent.vaultAddress,
          ...(activity.x402_challenge_token ? { challengeToken: activity.x402_challenge_token } : {}),
        });
        const retryRes = await fetch(safeUrl, {
          method: "GET",
          headers: {
            Accept: "application/json",
            "PAYMENT-SIGNATURE": proofHeader,
            "X-PAYMENT": proofHeader,
          },
          redirect: "error",
        });
        const retryBody = await retryRes.json().catch(() => null);
        if (retryRes.status === 200) {
          unlockedData = retryBody;
        } else {
          unlockError = {
            httpStatus: retryRes.status,
            code: retryBody?.code || null,
            message: retryBody?.message || null,
          };
        }
      } catch (err) {
        unlockedData = null;
        unlockError = { code: "SELLER_FETCH_FAILED", message: String(err?.message || err) };
      }
    } else if (activity?.x402_url && !settleTxHash) {
      unlockError = {
        code: "SETTLEMENT_TX_NOT_FOUND",
        message: "Approval is final on-chain, but the settlement tx could not be located yet. Retry shortly.",
      };
    }

    return {
      quarantineId: qId.toString(),
      status: "approved_and_settled",
      recipient: payment.recipient,
      paidTusd8: ethers.formatUnits(payment.amount, 6),
      settlementTxHash: settleTxHash,
      explorerUrl: settleTxHash ? explorerTxUrl(settleTxHash) : null,
      unlockedX402Data: unlockedData,
      ...(unlockError ? { unlockError } : {}),
    };
  }

  if (toolName === "wardgate_list_payment_history") {
    ensureScope(agent, "vault:read");
    const items = await listPaymentActivities(agent.vaultAddress, Number(args.limit || 15));
    return {
      vaultAddress: agent.vaultAddress,
      count: items.length,
      items: items.map((i) => ({
        ...i,
        amountTusd8: ethers.formatUnits(BigInt(i.amountUnits || "0"), 6),
        explorerUrl: i.txHash ? explorerTxUrl(i.txHash) : null,
      })),
    };
  }

  throw new Error(`Unknown MCP tool: ${toolName}`);
}
