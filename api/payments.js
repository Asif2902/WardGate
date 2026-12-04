import { ethers } from "ethers";
import { getAuthenticatedSession } from "../lib/auth.js";
import {
  getProvider,
  getVaultV2Contract,
  verifyGenuineWardGateVault,
} from "../lib/chain.js";
import {
  listPaymentActivities,
  markQuarantineActivityResolved,
  recordPaymentActivity,
} from "../lib/db.js";
import { executeVaultV2Payment } from "../lib/relayer.js";

export default async function handler(req, res) {
  const provider = getProvider();

  if (req.method === "GET") {
    const session = getAuthenticatedSession(req);
    if (!session) {
      return res.status(401).json({ ok: false, error: "Wallet sign-in required to view isolated vault activity." });
    }

    const vaultAddress = String(req.query?.vault || "").trim();
    if (!ethers.isAddress(vaultAddress)) {
      return res.status(400).json({ ok: false, error: "Valid vault query parameter required." });
    }

    const genuine = await verifyGenuineWardGateVault(vaultAddress);
    if (!genuine) {
      return res.status(400).json({ ok: false, error: "Unrecognized WardGate vault address." });
    }

    const vault = getVaultV2Contract(vaultAddress, provider);
    const onChainOwner = await vault.owner();
    if (onChainOwner.toLowerCase() !== session.address.toLowerCase()) {
      return res.status(403).json({
        ok: false,
        error: "Access denied: you can only view activity for vaults owned by your wallet.",
      });
    }

    const rawLimit = Number(req.query?.limit || 50);
    const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(1, Math.trunc(rawLimit)), 200) : 50;
    const items = await listPaymentActivities(vaultAddress, limit);
    return res.status(200).json({
      ok: true,
      vaultAddress: ethers.getAddress(vaultAddress),
      items,
    });
  }

  if (req.method === "POST") {
    const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : req.body || {};
    const action = String(body.action || "");

    // 1. Self-custody local agent relaying a pre-signed EIP-712 AgentPaymentRequest
    if (action === "relay_eip712") {
      const { vaultAddress, signedRequest, signature, reason, x402Url } = body;
      if (!ethers.isAddress(vaultAddress) || !signedRequest || !signature) {
        return res.status(400).json({
          ok: false,
          error: "vaultAddress, signedRequest, and signature are required.",
        });
      }

      const genuine = await verifyGenuineWardGateVault(vaultAddress);
      if (!genuine) {
        return res.status(400).json({ ok: false, error: "Unrecognized WardGate vault address." });
      }

      const vault = getVaultV2Contract(vaultAddress, provider);
      const [vaultOwner, mode] = await Promise.all([vault.owner(), vault.paymentMode()]);

      const result = await executeVaultV2Payment({
        vaultAddress,
        signedRequest,
        signature,
        recipient: signedRequest.recipient,
        amountUnits: signedRequest.amount,
        taskId: signedRequest.taskId,
        broadcastReverts: false,
      });

      await recordPaymentActivity({
        vaultAddress: ethers.getAddress(vaultAddress),
        ownerAddress: vaultOwner,
        sessionKeyAddress: signedRequest.sessionKey,
        agentName: "Self-Custody EIP-712 Agent",
        qId: result.quarantine?.qId ?? null,
        taskId: signedRequest.taskId,
        txHash: result.txHash || null,
        recipient: signedRequest.recipient,
        amountUnits: String(signedRequest.amount),
        status: result.outcome,
        modeAtCreation: Number(mode) === 1 ? "MANUAL_APPROVAL" : "AUTOMATIC",
        quarantineReason: result.quarantine?.reason || result.error?.code || null,
        x402Url: x402Url || null,
        agentReason: reason || null,
      });

      return res.status(200).json({ ok: result.outcome !== "reverted", ...result });
    }

    // 2. Owner records on-chain Quarantine Approve / Reject resolution from browser UI (verified on-chain)
    if (action === "record_resolution") {
      const session = getAuthenticatedSession(req);
      const { vaultAddress, qId, status, txHash } = body;
      const hasTxProof = txHash !== undefined && txHash !== null && String(txHash).trim() !== "";
      if (!session && !hasTxProof) {
        return res.status(401).json({ ok: false, error: "Wallet sign-in or confirmed resolution txHash required." });
      }
      const numericQId = Number(qId);
      if (
        !ethers.isAddress(vaultAddress) ||
        qId === undefined ||
        qId === null ||
        !Number.isInteger(numericQId) ||
        numericQId < 0
      ) {
        return res.status(400).json({ ok: false, error: "Valid vaultAddress and non-negative integer qId are required." });
      }

      const genuine = await verifyGenuineWardGateVault(vaultAddress);
      if (!genuine) {
        return res.status(400).json({ ok: false, error: "Unrecognized WardGate vault address." });
      }

      const checksumVault = ethers.getAddress(vaultAddress);
      const vault = getVaultV2Contract(checksumVault, provider);
      const onChainOwner = await vault.owner();
      if (session && onChainOwner.toLowerCase() !== session.address.toLowerCase()) {
        return res.status(403).json({ ok: false, error: "Only the vault owner can update resolution metadata." });
      }

      let payment;
      let meta;
      try {
        [payment, meta] = await vault.getQuarantineItem(BigInt(numericQId));
      } catch {
        return res.status(404).json({ ok: false, error: `Quarantine item #${numericQId} was not found on-chain.` });
      }

      if (!payment.resolved) {
        return res.status(409).json({
          ok: false,
          error: `Quarantine item #${numericQId} is not yet resolved on-chain.`,
        });
      }

      const onChainStatus = meta.approved ? "approved" : "rejected";
      if (status !== undefined && status !== null && String(status) !== onChainStatus) {
        return res.status(409).json({
          ok: false,
          error: `Submitted status '${status}' conflicts with on-chain resolution '${onChainStatus}'.`,
        });
      }

      let verifiedTxHash = null;
      if (txHash !== undefined && txHash !== null && String(txHash).trim() !== "") {
        const cleanTxHash = String(txHash).trim();
        if (!/^0x[0-9a-fA-F]{64}$/.test(cleanTxHash)) {
          return res.status(400).json({ ok: false, error: "Invalid transaction hash format." });
        }

        const receipt = await provider.getTransactionReceipt(cleanTxHash);
        if (!receipt || Number(receipt.status) !== 1) {
          return res.status(400).json({
            ok: false,
            error: "Resolution transaction receipt was not found or reverted on-chain.",
          });
        }

        const expectedEvent = meta.approved ? "QuarantineApproved" : "QuarantineRejected";
        let matchedEvent = false;
        for (const log of receipt.logs || []) {
          if (String(log.address || "").toLowerCase() !== checksumVault.toLowerCase()) continue;
          try {
            const parsed = vault.interface.parseLog({ topics: log.topics, data: log.data });
            if (parsed && parsed.name === expectedEvent && BigInt(parsed.args.qId) === BigInt(numericQId)) {
              matchedEvent = true;
              break;
            }
          } catch {
            // Skip unrelated logs
          }
        }

        if (!matchedEvent) {
          return res.status(400).json({
            ok: false,
            error: `Transaction ${cleanTxHash} did not emit ${expectedEvent} for qId #${numericQId} on vault ${checksumVault}.`,
          });
        }
        verifiedTxHash = cleanTxHash;
      }

      await markQuarantineActivityResolved({
        vaultAddress: checksumVault,
        qId: numericQId,
        status: onChainStatus,
        resolveTxHash: verifiedTxHash,
      });

      return res.status(200).json({
        ok: true,
        qId: numericQId,
        status: onChainStatus,
        resolveTxHash: verifiedTxHash,
      });
    }

    return res.status(400).json({ ok: false, error: `Unsupported action: ${action}` });
  }

  return res.status(405).json({ error: "Method not allowed." });
}
