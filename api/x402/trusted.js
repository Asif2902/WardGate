import { ethers } from "ethers";
import {
  getEnvConfig,
  getProvider,
  getRegistryContract,
  getTusd8Contract,
  getVaultContract,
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
  if (!ethers.isAddress(cfg.trustedMerchantAddress) || !ethers.isAddress(cfg.vaultAddress)) {
    return res.status(503).json({
      error: "Trusted x402 endpoint is not configured. Deploy and bootstrap WardGate first.",
    });
  }

  const priceUnits = cfg.pricing.trustedUnits;
  const challenge = buildPaymentRequiredChallenge({
    resource: "/api/x402/trusted",
    description: "Verified QDay Aevum Real-Time Network & Liquidity Intelligence Feed (ERC-8004 Trusted Provider)",
    amountUnits: priceUnits,
    recipient: cfg.trustedMerchantAddress,
    merchantTrustTier: "trusted",
  });

  const proof = extractPaymentProof(req);
  if (!proof) {
    for (const [k, v] of Object.entries(challenge.headers)) {
      res.setHeader(k, v);
    }
    return res.status(402).json({
      status: 402,
      error: "Payment Required",
      message: `Pay ${challenge.requirement.amountFormatted} tUSD8 via WardGateVault to unlock this verified x402 feed.`,
      paymentRequirements: challenge.requirement,
    });
  }

  const verification = await verifyPaymentProofOnChain({
    proof,
    expectedRecipient: cfg.trustedMerchantAddress,
    minAmountUnits: priceUnits,
    expectedTaskId: proof.taskId || null,
  });

  if (!verification.verified) {
    for (const [k, v] of Object.entries(challenge.headers)) {
      res.setHeader(k, v);
    }
    return res.status(402).json({
      status: 402,
      error: verification.quarantined ? "Payment Quarantined" : "Invalid Payment Proof",
      code: verification.code,
      message: verification.reason,
      quarantine: verification.quarantine || null,
      txHash: verification.txHash || null,
      explorerUrl: verification.explorerUrl || null,
      paymentRequirements: challenge.requirement,
    });
  }

  // Payment verified live on QDay Aevum -> assemble real live paid telemetry payload
  const provider = getProvider();
  const vault = getVaultContract(provider);
  const registry = getRegistryContract(provider);
  const tusd8 = getTusd8Contract(provider);

  const [block, feeData, totalSupply, vaultBal, merchantDetails, totalAgents] = await Promise.all([
    provider.getBlock("latest"),
    provider.getFeeData(),
    tusd8.totalSupply(),
    vault.vaultBalance(),
    registry.getReputationDetails(cfg.trustedMerchantAddress),
    registry.totalRegisteredAgents(),
  ]);

  const paymentResponseHeader = buildPaymentResponseHeader(verification);
  res.setHeader("PAYMENT-RESPONSE", paymentResponseHeader);
  res.setHeader("X-PAYMENT-RESPONSE", paymentResponseHeader);

  return res.status(200).json({
    status: 200,
    unlocked: true,
    provider: {
      name: "QDay Live Intelligence Oracle (Trusted x402)",
      merchantAddress: cfg.trustedMerchantAddress,
      erc8004AgentId: merchantDetails.agentId.toString(),
      erc8004Score: Number(merchantDetails.score),
      erc8004Uri: merchantDetails.agentURI,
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
      network: "QDay Aevum Testnet (44005)",
      latestBlockNumber: block.number,
      latestBlockHash: block.hash,
      latestBlockTime: new Date(block.timestamp * 1000).toISOString(),
      gasPriceGwei: feeData.gasPrice ? ethers.formatUnits(feeData.gasPrice, "gwei") : "n/a",
      tusd8TotalSupply: `${ethers.formatUnits(totalSupply, 6)} tUSD8`,
      wardGateVaultTvl: `${ethers.formatUnits(vaultBal, 6)} tUSD8`,
      erc8004TotalRegisteredAgents: Number(totalAgents),
    },
  });
}
