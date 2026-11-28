import { ethers } from "ethers";
import {
  getEnvConfig,
  getProvider,
  getRegistryContract,
} from "../../lib/chain.js";
import {
  applyX402Cors,
  buildPaymentRequiredChallenge,
  buildPaymentResponseHeader,
  extractPaymentProof,
  verifyPaymentProofOnChain,
} from "../../lib/x402.js";

export default async function handler(req, res) {
  applyX402Cors(res);
  if (req.method === "OPTIONS") {
    return res.status(204).end();
  }
  if (req.method !== "GET" && req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  const cfg = getEnvConfig();
  if (!ethers.isAddress(cfg.untrustedMerchantAddress) || !ethers.isAddress(cfg.vaultAddress)) {
    return res.status(503).json({
      error: "Untrusted x402 endpoint is not configured. Deploy and bootstrap WardGate first.",
    });
  }

  const priceUnits = cfg.pricing.untrustedUnits;
  const challenge = buildPaymentRequiredChallenge({
    resource: "/api/x402/untrusted",
    description: "Unverified Third-Party Signal Endpoint (Low ERC-8004 Reputation — Triggers WardGate Quarantine)",
    amountUnits: priceUnits,
    recipient: cfg.untrustedMerchantAddress,
    merchantTrustTier: "untrusted",
  });

  const proof = extractPaymentProof(req);
  if (!proof) {
    for (const [k, v] of Object.entries(challenge.headers)) {
      res.setHeader(k, v);
    }
    return res.status(402).json({
      status: 402,
      error: "Payment Required",
      message: `Pay ${challenge.requirement.amountFormatted} tUSD8 to ${cfg.untrustedMerchantAddress} to unlock this endpoint.`,
      paymentRequirements: challenge.requirement,
    });
  }

  const verification = await verifyPaymentProofOnChain({
    proof,
    expectedRecipient: cfg.untrustedMerchantAddress,
    minAmountUnits: priceUnits,
    expectedTaskId: proof.taskId || null,
  });

  if (!verification.verified) {
    for (const [k, v] of Object.entries(challenge.headers)) {
      res.setHeader(k, v);
    }
    return res.status(402).json({
      status: 402,
      error: verification.quarantined ? "Payment Quarantined by WardGate" : "Invalid Payment Proof",
      code: verification.code,
      message: verification.reason,
      quarantine: verification.quarantine || null,
      txHash: verification.txHash || null,
      explorerUrl: verification.explorerUrl || null,
      paymentRequirements: challenge.requirement,
    });
  }

  const provider = getProvider();
  const registry = getRegistryContract(provider);
  const [block, merchantDetails] = await Promise.all([
    provider.getBlock("latest"),
    registry.getReputationDetails(cfg.untrustedMerchantAddress),
  ]);

  const paymentResponseHeader = buildPaymentResponseHeader(verification);
  res.setHeader("PAYMENT-RESPONSE", paymentResponseHeader);
  res.setHeader("X-PAYMENT-RESPONSE", paymentResponseHeader);

  return res.status(200).json({
    status: 200,
    unlocked: true,
    provider: {
      name: "Unverified External Signal Provider (Unlocked After Owner Quarantine Approval)",
      merchantAddress: cfg.untrustedMerchantAddress,
      erc8004AgentId: merchantDetails.agentId.toString(),
      erc8004Score: Number(merchantDetails.score),
    },
    settlementProof: {
      txHash: verification.txHash,
      blockNumber: verification.blockNumber,
      explorerUrl: verification.explorerUrl,
      paidAmount: `${verification.event.amountFormatted} tUSD8`,
      taskId: verification.event.taskId,
      intentHash: verification.event.intentHash,
    },
    liveData: {
      fetchedAt: new Date().toISOString(),
      note: "Released strictly after live on-chain PaymentExecuted verification (including Quarantine Approval settlement).",
      latestBlockNumber: block.number,
      latestBlockHash: block.hash,
    },
  });
}
