import { ethers } from "ethers";
import {
  getEnvConfig,
  getProvider,
  getRegistryContract,
  getRegistryV2Contract,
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
  const hasVaultInfra = ethers.isAddress(cfg.vaultFactoryAddress) || ethers.isAddress(cfg.vaultAddress);
  if (!ethers.isAddress(cfg.untrustedMerchantAddress) || !hasVaultInfra) {
    return res.status(503).json({
      error: "Untrusted x402 testbed endpoint is not configured. Deploy WardGate contracts first.",
    });
  }

  const priceUnits = cfg.pricing.untrustedUnits;
  const challenge = buildPaymentRequiredChallenge({
    resource: "/api/x402/untrusted",
    description: "Unattested Third-Party Signal Endpoint (Score Below Default Floor — Triggers WardGate Quarantine)",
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
    resource: "/api/x402/untrusted",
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
  const block = await provider.getBlock("latest");

  let merchantInfo = { agentId: "0", score: 0, attested: false };
  if (ethers.isAddress(cfg.registryV2Address)) {
    const regV2 = getRegistryV2Contract(provider);
    const ev = await regV2.evaluateTrust(cfg.untrustedMerchantAddress);
    merchantInfo = {
      agentId: ev.agentId.toString(),
      score: Number(ev.effectiveScore),
      attested: Boolean(ev.attested),
    };
  } else {
    const regV1 = getRegistryContract(provider);
    const d = await regV1.getReputationDetails(cfg.untrustedMerchantAddress);
    merchantInfo = {
      agentId: d.agentId.toString(),
      score: Number(d.score),
      attested: false,
    };
  }

  const paymentResponseHeader = buildPaymentResponseHeader(verification);
  res.setHeader("PAYMENT-RESPONSE", paymentResponseHeader);
  res.setHeader("X-PAYMENT-RESPONSE", paymentResponseHeader);

  return res.status(200).json({
    status: 200,
    unlocked: true,
    endpointCategory: "sandbox_testbed_untrusted",
    provider: {
      name: "Unattested External Signal Provider (Unlocked After Owner Approval)",
      merchantAddress: cfg.untrustedMerchantAddress,
      erc8004AgentId: merchantInfo.agentId,
      erc8004Score: merchantInfo.score,
      erc8004Attested: merchantInfo.attested,
    },
    settlementProof: {
      vaultAddress: verification.vaultAddress,
      txHash: verification.txHash,
      blockNumber: verification.blockNumber,
      explorerUrl: verification.explorerUrl,
      paidAmount: `${verification.event.amountFormatted} tUSD8`,
      taskId: verification.event.taskId,
      intentHash: verification.event.intentHash,
    },
    liveData: {
      fetchedAt: new Date().toISOString(),
      note: "Released strictly after live on-chain PaymentExecuted verification (anti-replay enforced).",
      latestBlockNumber: block.number,
      latestBlockHash: block.hash,
    },
  });
}
