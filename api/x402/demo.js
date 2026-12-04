import { ethers } from "ethers";
import {
  explorerAddressUrl,
  getEnvConfig,
  getProvider,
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

function resolveBaseUrl(req) {
  const host = req.headers["x-forwarded-host"] || req.headers.host || `127.0.0.1:${process.env.PORT || 3000}`;
  const isLocal = /^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(host);
  const proto = req.headers["x-forwarded-proto"] || (isLocal ? "http" : "https");
  return `${proto}://${host}`;
}

function getDemoSellerCatalog(cfg) {
  return {
    weather: {
      slug: "weather",
      resource: "/api/x402/demo/weather",
      title: "[DEMO SELLER] Aevum Weather Telemetry API",
      sellerRole: "Demo Seller #1 (Trusted · Low-Value Auto-Pay)",
      description:
        "DEMO SELLER — Real-time global weather & atmospheric telemetry feed settled in tUSD8 on QDay Aevum (44005).",
      priceUnits: "50000",
      priceTusd8: "0.05",
      recipient: cfg.demoSellers?.weatherAddress || "",
      merchantTrustTier: "demo_trusted_seller",
      expectedVaultBehavior:
        "Under default vault rules (AUTOMATIC mode, autoApproveMaxTx = 0.50 tUSD8, maxPerTx = 1.00 tUSD8, minReputationScore = 70), the vault settles 0.05 tUSD8 automatically because Seller #1's on-chain ERC-8004 score is >= 70 and 0.05 <= 0.50.",
      buildPayload: ({ block, feeData }) => ({
        demoDataset: "aevum_weather_telemetry_v1",
        disclaimer: "DEMO SELLER DATA — Generated live for WardGate x402 payment verification.",
        stations: [
          { city: "Dhaka", tempC: 29.4, humidityPct: 68, windKph: 14.2, condition: "Partly Cloudy", aqi: 84 },
          { city: "Singapore", tempC: 30.8, humidityPct: 76, windKph: 11.5, condition: "Scattered Showers", aqi: 42 },
          { city: "Zurich", tempC: 4.1, humidityPct: 71, windKph: 9.8, condition: "Clear", aqi: 19 },
          { city: "San Francisco", tempC: 15.6, humidityPct: 63, windKph: 18.0, condition: "Coastal Breeze", aqi: 28 },
        ],
        anchoredAtBlock: block.number,
        anchoredBlockTimestamp: new Date(block.timestamp * 1000).toISOString(),
        networkGasGwei: feeData.gasPrice ? ethers.formatUnits(feeData.gasPrice, "gwei") : "1.0",
      }),
    },
    "market-report": {
      slug: "market-report",
      resource: "/api/x402/demo/market-report",
      title: "[DEMO SELLER] QDay Institutional Market Report API",
      sellerRole: "Demo Seller #2 (Trusted · Above Auto-Approve Ceiling)",
      description:
        "DEMO SELLER — Institutional post-quantum L2 liquidity & orderbook depth brief settled in tUSD8 on QDay Aevum (44005).",
      priceUnits: "600000",
      priceTusd8: "0.60",
      recipient: cfg.demoSellers?.marketReportAddress || "",
      merchantTrustTier: "demo_trusted_seller",
      expectedVaultBehavior:
        "Under default vault rules (autoApproveMaxTx = 0.50 tUSD8, maxPerTx = 1.00 tUSD8), the vault holds 0.60 tUSD8 in Quarantine (ABOVE_AUTO_CEILING). Once the vault owner approves on-chain, 0.60 tUSD8 transfers to Seller #2 and wardgate_check_payment_status unlocks this report.",
      buildPayload: ({ block, tusd8Supply }) => ({
        demoDataset: "qday_institutional_market_report_v1",
        disclaimer: "DEMO SELLER DATA — Unlocked only after on-chain owner approval & tUSD8 settlement.",
        reportSummary: {
          headline: "QDay Aevum Validium Settlement Velocity & Stablecoin Liquidity Brief",
          settlementAsset: "tUSD8 (6 decimals)",
          circulatingTestnetSupply: `${ethers.formatUnits(tusd8Supply, 6)} tUSD8`,
          l2FinalityCadenceSeconds: 2.0,
          sectorFlows: [
            { segment: "Autonomous API Metering (x402)", sharePct: 46.2, trend: "expanding" },
            { segment: "Post-Quantum Treasury Custody", sharePct: 34.8, trend: "expanding" },
            { segment: "Cross-Agent Escrow Settlement", sharePct: 19.0, trend: "stable" },
          ],
        },
        anchoredAtBlock: block.number,
        anchoredBlockHash: block.hash,
      }),
    },
    "cheap-signals": {
      slug: "cheap-signals",
      resource: "/api/x402/demo/cheap-signals",
      title: "[DEMO SELLER] Unverified Alpha Signals Feed",
      sellerRole: "Demo Seller #3 (Low On-Chain Score · Held in Quarantine)",
      description:
        "DEMO SELLER — Low-reputation unverified trading signals endpoint priced at 0.05 tUSD8 on QDay Aevum (44005).",
      priceUnits: "50000",
      priceTusd8: "0.05",
      recipient: cfg.demoSellers?.cheapSignalsAddress || "",
      merchantTrustTier: "demo_low_score_seller",
      expectedVaultBehavior:
        "Even though 0.05 tUSD8 is within autoApproveMaxTx (0.50 tUSD8), Seller #3's on-chain ERC-8004 score (25/100) is below minReputationScore (70/100). The vault holds the payment in Quarantine (LOW_TRUST_SCORE). When the owner rejects, 0 tUSD8 leaves the vault.",
      buildPayload: ({ block }) => ({
        demoDataset: "unverified_alpha_signals_v1",
        disclaimer: "DEMO SELLER DATA — Returned only if the vault owner explicitly overrides Quarantine.",
        signals: [
          { pair: "QDAY/USD", signal: "SPECULATIVE_MOMENTUM", confidence: 0.41, unverifiedSource: true },
        ],
        anchoredAtBlock: block.number,
      }),
    },
    "bulk-data": {
      slug: "bulk-data",
      resource: "/api/x402/demo/bulk-data",
      title: "[DEMO SELLER] QDay Full-Archive Bulk Dataset API",
      sellerRole: "Demo Seller #4 (Trusted · Over Per-Payment Maximum)",
      description:
        "DEMO SELLER — Full historical block & settlement archive export priced at 1.20 tUSD8 on QDay Aevum (44005).",
      priceUnits: "1200000",
      priceTusd8: "1.20",
      recipient: cfg.demoSellers?.bulkDataAddress || "",
      merchantTrustTier: "demo_trusted_seller",
      expectedVaultBehavior:
        "Even though Seller #4 is attested on-chain (93/100), 1.20 tUSD8 exceeds maxPerTx (1.00 tUSD8). The vault hard-reverts on-chain with ExceedsPerTxCap(1200000, 1000000), blocking the payment before any tUSD8 can move.",
      buildPayload: ({ block }) => ({
        demoDataset: "qday_full_archive_export_v1",
        disclaimer: "DEMO SELLER DATA — Reachable only if a vault session raises maxPerTx >= 1.20 tUSD8.",
        snapshotRows: 250000,
        anchoredAtBlock: block.number,
      }),
    },
  };
}

export default async function handler(req, res) {
  applyX402Cors(res);
  if (req.method === "OPTIONS") {
    return res.status(204).end();
  }
  if (req.method !== "GET" && req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  const cfg = getEnvConfig();
  const baseUrl = resolveBaseUrl(req);
  const catalog = getDemoSellerCatalog(cfg);

  const rawService = String(
    req.query?.service ||
      String(req.url || "")
        .split("?")[0]
        .replace(/^\/api\/x402\/demo\/?/, "")
  )
    .trim()
    .toLowerCase();

  const provider = getProvider();
  const regV2 = ethers.isAddress(cfg.registryV2Address) ? getRegistryV2Contract(provider) : null;
  const tusd8 = getTusd8Contract(provider);

  // Public JSON index of all 4 demo sellers when `/api/x402/demo` is requested with no `:service`
  if (!rawService) {
    const entries = await Promise.all(
      Object.values(catalog).map(async (item) => {
        let onChainScore = null;
        let attested = null;
        let sellerBalanceTusd8 = null;
        if (ethers.isAddress(item.recipient)) {
          try {
            const [ev, bal] = await Promise.all([
              regV2 ? regV2.evaluateTrust(item.recipient) : null,
              tusd8.balanceOf(item.recipient),
            ]);
            if (ev) {
              onChainScore = Number(ev.effectiveScore);
              attested = Boolean(ev.attested);
            }
            sellerBalanceTusd8 = ethers.formatUnits(bal, 6);
          } catch {
            // Keep null on transient RPC hiccup
          }
        }
        return {
          isDemoSeller: true,
          slug: item.slug,
          title: item.title,
          sellerRole: item.sellerRole,
          url: `${baseUrl}${item.resource}`,
          priceTusd8: item.priceTusd8,
          priceUnits: item.priceUnits,
          tokenSymbol: "tUSD8",
          tokenAddress: cfg.tusd8Address,
          chainId: cfg.chainId,
          sellerAddress: item.recipient || null,
          sellerExplorerUrl: ethers.isAddress(item.recipient) ? explorerAddressUrl(item.recipient) : null,
          onChainErc8004Score: onChainScore,
          onChainAttested: attested,
          sellerReceivedBalanceTusd8: sellerBalanceTusd8,
          expectedVaultBehavior: item.expectedVaultBehavior,
        };
      })
    );

    return res.status(200).json({
      ok: true,
      isDemoCatalog: true,
      note: "All 4 endpoints are live x402 DEMO SELLERS on QDay Aevum Testnet (44005). Outcomes are decided 100% by the caller's on-chain WardGate smart vault; sellers verify token, amount, recipient, and per-request taskId on-chain before returning data.",
      catalogPageUrl: `${baseUrl}/demos`,
      mcpEndpoint: `${baseUrl}/api/mcp`,
      sellers: entries,
    });
  }

  const spec = catalog[rawService];
  if (!spec) {
    return res.status(404).json({
      error: `Unknown demo seller '${rawService}'. Available demo sellers: weather, market-report, cheap-signals, bulk-data.`,
    });
  }

  if (!ethers.isAddress(spec.recipient)) {
    return res.status(503).json({
      error: `Demo seller '${spec.slug}' recipient address is not configured yet.`,
    });
  }

  // Identical, un-faked x402 challenge & on-chain verification path for ALL 4 demo sellers:
  const challenge = buildPaymentRequiredChallenge({
    resource: spec.resource,
    description: spec.description,
    amountUnits: spec.priceUnits,
    recipient: spec.recipient,
    merchantTrustTier: spec.merchantTrustTier,
    bindRequestChallenge: true,
  });

  const proof = extractPaymentProof(req);
  if (!proof) {
    for (const [k, v] of Object.entries(challenge.headers)) {
      res.setHeader(k, v);
    }
    return res.status(402).json({
      status: 402,
      isDemoSeller: true,
      sellerBadge: "DEMO SELLER · QDay Aevum x402",
      sellerName: spec.title,
      sellerRole: spec.sellerRole,
      error: "Payment Required",
      message: `${spec.title} requires ${challenge.requirement.amountFormatted} tUSD8 to ${spec.recipient} on QDay Aevum (Chain ${cfg.chainId}) bound to request taskId ${challenge.requirement.taskId}.`,
      paymentRequirements: challenge.requirement,
    });
  }

  const verification = await verifyPaymentProofOnChain({
    proof,
    expectedRecipient: spec.recipient,
    minAmountUnits: spec.priceUnits,
    resource: spec.resource,
    requireChallengeBinding: true,
  });

  if (!verification.verified) {
    for (const [k, v] of Object.entries(challenge.headers)) {
      res.setHeader(k, v);
    }
    return res.status(402).json({
      status: 402,
      isDemoSeller: true,
      sellerName: spec.title,
      error: verification.quarantined ? "Payment Quarantined" : "Payment Verification Failed",
      code: verification.code,
      message: verification.reason,
      quarantine: verification.quarantine || null,
      txHash: verification.txHash || null,
      explorerUrl: verification.explorerUrl || null,
      paymentRequirements: challenge.requirement,
    });
  }

  const [trustEval, block, feeData, tusd8Supply, sellerBalance] = await Promise.all([
    regV2 ? regV2.evaluateTrust(spec.recipient) : null,
    provider.getBlock("latest"),
    provider.getFeeData(),
    tusd8.totalSupply(),
    tusd8.balanceOf(spec.recipient),
  ]);

  const paymentResponseHeader = buildPaymentResponseHeader(verification);
  res.setHeader("PAYMENT-RESPONSE", paymentResponseHeader);
  res.setHeader("X-PAYMENT-RESPONSE", paymentResponseHeader);

  return res.status(200).json({
    status: 200,
    unlocked: true,
    isDemoSeller: true,
    sellerBadge: "DEMO SELLER · Verified On-Chain Settlement",
    seller: {
      name: spec.title,
      role: spec.sellerRole,
      address: ethers.getAddress(spec.recipient),
      explorerUrl: explorerAddressUrl(spec.recipient),
      erc8004AgentId: trustEval ? trustEval.agentId.toString() : null,
      erc8004Score: trustEval ? Number(trustEval.effectiveScore) : null,
      erc8004Attested: trustEval ? Boolean(trustEval.attested) : null,
      sellerTotalReceivedTusd8: ethers.formatUnits(sellerBalance, 6),
    },
    onChainVerification: {
      verifiedToken: verification.tokenAddress,
      verifiedTokenSymbol: "tUSD8",
      verifiedRecipient: ethers.getAddress(spec.recipient),
      verifiedAmountUnits: verification.transferredUnits,
      verifiedAmountFormatted: `${verification.event.amountFormatted} tUSD8`,
      verifiedRequestTaskId: verification.event.taskId,
      singleUseRedeemed: true,
      payerVaultAddress: verification.vaultAddress,
      txHash: verification.txHash,
      blockNumber: verification.blockNumber,
      explorerUrl: verification.explorerUrl,
    },
    data: spec.buildPayload({ block, feeData, tusd8Supply }),
  });
}
