import { ethers } from "ethers";
import {
  getEnvConfig,
  getProvider,
  getRegistryContract,
  getRegistryV2Contract,
  getTusd8Contract,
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
  if (!ethers.isAddress(cfg.trustedMerchantAddress) || !hasVaultInfra) {
    return res.status(503).json({
      error: "Trusted x402 testbed endpoint is not configured. Deploy WardGate contracts first.",
    });
  }

  const priceUnits = cfg.pricing.trustedUnits;
  const challenge = buildPaymentRequiredChallenge({
    resource: "/api/x402/trusted",
    description: "Verified QDay Aevum Real-Time Network & Liquidity Intelligence Feed (ERC-8004 Attested Testbed Oracle)",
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
      message: `Pay ${challenge.requirement.amountFormatted} tUSD8 via your WardGate smart vault to unlock this verified x402 feed.`,
      paymentRequirements: challenge.requirement,
    });
  }

  const verification = await verifyPaymentProofOnChain({
    proof,
    expectedRecipient: cfg.trustedMerchantAddress,
    minAmountUnits: priceUnits,
    expectedTaskId: proof.taskId || null,
    resource: "/api/x402/trusted",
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

  const provider = getProvider();
  const tusd8 = getTusd8Contract(provider);

  let merchantInfo = { agentId: "0", score: 0, uri: "", attested: false };
  if (ethers.isAddress(cfg.registryV2Address)) {
    const regV2 = getRegistryV2Contract(provider);
    const ev = await regV2.evaluateTrust(cfg.trustedMerchantAddress);
    merchantInfo = {
      agentId: ev.agentId.toString(),
      score: Number(ev.effectiveScore),
      uri: ev.agentURI,
      attested: Boolean(ev.attested),
    };
  } else {
    const regV1 = getRegistryContract(provider);
    const d = await regV1.getReputationDetails(cfg.trustedMerchantAddress);
    merchantInfo = {
      agentId: d.agentId.toString(),
      score: Number(d.score),
      uri: d.agentURI,
      attested: true,
    };
  }

  const [block, feeData, totalSupply] = await Promise.all([
    provider.getBlock("latest"),
    provider.getFeeData(),
    tusd8.totalSupply(),
  ]);

  const paymentResponseHeader = buildPaymentResponseHeader(verification);
  res.setHeader("PAYMENT-RESPONSE", paymentResponseHeader);
  res.setHeader("X-PAYMENT-RESPONSE", paymentResponseHeader);

  return res.status(200).json({
    status: 200,
    unlocked: true,
    endpointCategory: "sandbox_testbed_oracle",
    provider: {
      name: "QDay Live Intelligence Oracle (Attested x402 Testbed)",
      merchantAddress: cfg.trustedMerchantAddress,
      erc8004AgentId: merchantInfo.agentId,
      erc8004Score: merchantInfo.score,
      erc8004Attested: merchantInfo.attested,
      erc8004Uri: merchantInfo.uri,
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
      network: "QDay Aevum Testnet (44005)",
      latestBlockNumber: block.number,
      latestBlockHash: block.hash,
      latestBlockTime: new Date(block.timestamp * 1000).toISOString(),
      gasPriceGwei: feeData.gasPrice ? ethers.formatUnits(feeData.gasPrice, "gwei") : "n/a",
      tusd8TotalSupply: `${ethers.formatUnits(totalSupply, 6)} tUSD8`,
    },
  });
}
