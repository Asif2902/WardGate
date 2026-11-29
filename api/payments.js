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

    const vault = getVaultV2Contract(vaultAddress, provider);
    const onChainOwner = await vault.owner();
    if (onChainOwner.toLowerCase() !== session.address.toLowerCase()) {
      return res.status(403).json({
        ok: false,
        error: "Access denied: you can only view activity for vaults owned by your wallet.",
      });
    }

    const items = await listPaymentActivities(vaultAddress, Number(req.query?.limit || 50));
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

    // 2. Owner records on-chain Quarantine Approve / Reject resolution from browser UI
    if (action === "record_resolution") {
      const session = getAuthenticatedSession(req);
      if (!session) {
        return res.status(401).json({ ok: false, error: "Wallet sign-in required." });
      }

      const { vaultAddress, qId, status, txHash } = body;
      if (!ethers.isAddress(vaultAddress) || qId === undefined) {
        return res.status(400).json({ ok: false, error: "vaultAddress and qId are required." });
      }

      const vault = getVaultV2Contract(vaultAddress, provider);
      const onChainOwner = await vault.owner();
      if (onChainOwner.toLowerCase() !== session.address.toLowerCase()) {
        return res.status(403).json({ ok: false, error: "Only the vault owner can update resolution metadata." });
      }

      const normalizedStatus = status === "approved" ? "approved" : "rejected";
      await markQuarantineActivityResolved({
        vaultAddress,
        qId,
        status: normalizedStatus,
        resolveTxHash: txHash || null,
      });

      return res.status(200).json({ ok: true });
    }

    return res.status(400).json({ ok: false, error: `Unsupported action: ${action}` });
  }

  return res.status(405).json({ error: "Method not allowed." });
}
