import { ethers } from "ethers";
import { WARDGATE_VAULT_ABI } from "../shared/abis.js";
import { explorerTxUrl, getEnvConfig, getProvider } from "./chain.js";

const vaultInterface = new ethers.Interface(WARDGATE_VAULT_ABI);

export const X402_CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Accept, PAYMENT-SIGNATURE, X-PAYMENT",
  "Access-Control-Expose-Headers":
    "PAYMENT-REQUIRED, PAYMENT-RESPONSE, X-PAYMENT-RESPONSE, X-Payment-Required, X-Payment-Chain-Id, X-Payment-Token, X-Payment-Amount, X-Payment-Recipient, X-Payment-Vault",
};

export function applyX402Cors(res) {
  for (const [k, v] of Object.entries(X402_CORS_HEADERS)) {
    res.setHeader(k, v);
  }
}

export function encodeX402Header(payload) {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64");
}

export function decodeX402Header(rawHeader) {
  if (!rawHeader || typeof rawHeader !== "string") return null;
  const trimmed = rawHeader.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith("{")) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return null;
    }
  }

  try {
    const decoded = Buffer.from(trimmed, "base64").toString("utf8");
    return JSON.parse(decoded);
  } catch {
    return null;
  }
}

export function buildPaymentRequiredChallenge({
  resource,
  description,
  amountUnits,
  recipient,
  merchantTrustTier,
}) {
  const cfg = getEnvConfig();
  const amountBig = BigInt(amountUnits);
  const amountFormatted = ethers.formatUnits(amountBig, 6);

  const requirement = {
    x402Version: 2,
    scheme: "exact",
    network: `eip155:${cfg.chainId}`,
    chainId: cfg.chainId,
    asset: cfg.tusd8Address,
    assetSymbol: "tUSD8",
    assetDecimals: 6,
    amount: amountBig.toString(),
    amountFormatted,
    payTo: ethers.getAddress(recipient),
    vaultAddress: cfg.vaultAddress,
    resource,
    description,
    merchantTrustTier,
    explorerBaseUrl: cfg.explorerUrl,
  };

  const encoded = encodeX402Header(requirement);

  return {
    requirement,
    headers: {
      "PAYMENT-REQUIRED": encoded,
      "X-Payment-Required": "true",
      "X-Payment-Chain-Id": String(cfg.chainId),
      "X-Payment-Token": cfg.tusd8Address,
      "X-Payment-Amount": amountBig.toString(),
      "X-Payment-Recipient": ethers.getAddress(recipient),
      "X-Payment-Vault": cfg.vaultAddress,
      "Access-Control-Expose-Headers":
        "PAYMENT-REQUIRED, PAYMENT-RESPONSE, X-Payment-Required, X-Payment-Chain-Id, X-Payment-Token, X-Payment-Amount, X-Payment-Recipient, X-Payment-Vault",
    },
  };
}

export function extractPaymentProof(req) {
  const headers = req.headers || {};
  const raw = headers["payment-signature"] || headers["x-payment"] || null;
  if (!raw) return null;
  return decodeX402Header(Array.isArray(raw) ? raw[0] : raw);
}

export function parseVaultEventsFromReceipt(receipt, vaultAddress) {
  const targetVault = vaultAddress.toLowerCase();
  const executed = [];
  const quarantined = [];

  for (const log of receipt.logs || []) {
    if (!log.address || log.address.toLowerCase() !== targetVault) continue;
    try {
      const parsed = vaultInterface.parseLog({ topics: log.topics, data: log.data });
      if (!parsed) continue;

      if (parsed.name === "PaymentExecuted") {
        executed.push({
          sessionKey: parsed.args.sessionKey,
          recipient: parsed.args.recipient,
          amount: parsed.args.amount.toString(),
          amountFormatted: ethers.formatUnits(parsed.args.amount, 6),
          taskId: parsed.args.taskId,
          intentHash: parsed.args.intentHash,
          recipientScore: Number(parsed.args.recipientScore),
        });
      } else if (parsed.name === "PaymentQuarantined") {
        quarantined.push({
          qId: parsed.args.qId.toString(),
          sessionKey: parsed.args.sessionKey,
          recipient: parsed.args.recipient,
          amount: parsed.args.amount.toString(),
          amountFormatted: ethers.formatUnits(parsed.args.amount, 6),
          taskId: parsed.args.taskId,
          intentHash: parsed.args.intentHash,
          recipientScore: Number(parsed.args.recipientScore),
          minRequiredScore: Number(parsed.args.minRequiredScore),
        });
      }
    } catch {
      // Ignore non-matching log topics
    }
  }

  return { executed, quarantined };
}

export async function verifyPaymentProofOnChain({
  proof,
  expectedRecipient,
  minAmountUnits,
  expectedTaskId = null,
}) {
  const cfg = getEnvConfig();
  if (!proof || typeof proof.txHash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(proof.txHash)) {
    return {
      verified: false,
      code: "INVALID_PROOF",
      reason: "Missing or malformed txHash in PAYMENT-SIGNATURE / X-PAYMENT header.",
    };
  }

  const provider = getProvider();
  const receipt = await provider.getTransactionReceipt(proof.txHash);
  if (!receipt) {
    return {
      verified: false,
      code: "TX_NOT_FOUND",
      reason: `Transaction ${proof.txHash} was not found on QDay Aevum Testnet (Chain ID ${cfg.chainId}).`,
    };
  }

  if (receipt.status !== 1) {
    return {
      verified: false,
      code: "TX_REVERTED",
      reason: `Transaction ${proof.txHash} reverted on-chain (status=0).`,
      txHash: proof.txHash,
      explorerUrl: explorerTxUrl(proof.txHash),
    };
  }

  const { executed, quarantined } = parseVaultEventsFromReceipt(receipt, cfg.vaultAddress);

  const targetRecipient = expectedRecipient.toLowerCase();
  const minAmount = BigInt(minAmountUnits);

  const match = executed.find((ev) => {
    const recipientOk = ev.recipient.toLowerCase() === targetRecipient;
    const amountOk = BigInt(ev.amount) >= minAmount;
    const taskOk = !expectedTaskId || ev.taskId.toLowerCase() === expectedTaskId.toLowerCase();
    return recipientOk && amountOk && taskOk;
  });

  if (match) {
    return {
      verified: true,
      txHash: proof.txHash,
      blockNumber: receipt.blockNumber,
      explorerUrl: explorerTxUrl(proof.txHash),
      event: match,
    };
  }

  const quarantinedMatch = quarantined.find(
    (ev) => ev.recipient.toLowerCase() === targetRecipient && BigInt(ev.amount) >= minAmount
  );

  if (quarantinedMatch) {
    return {
      verified: false,
      quarantined: true,
      code: "PAYMENT_QUARANTINED",
      reason: `Payment was routed into WardGate Quarantine Queue (#${quarantinedMatch.qId}) because merchant ERC-8004 score (${quarantinedMatch.recipientScore}/100) is below policy minimum (${quarantinedMatch.minRequiredScore}/100). Owner approval is required before resource unlock.`,
      txHash: proof.txHash,
      blockNumber: receipt.blockNumber,
      explorerUrl: explorerTxUrl(proof.txHash),
      quarantine: quarantinedMatch,
    };
  }

  return {
    verified: false,
    code: "NO_MATCHING_PAYMENT_EVENT",
    reason: `Transaction ${proof.txHash} did not emit a matching WardGateVault PaymentExecuted event for recipient ${expectedRecipient} with amount >= ${ethers.formatUnits(minAmount, 6)} tUSD8.`,
    txHash: proof.txHash,
    explorerUrl: explorerTxUrl(proof.txHash),
  };
}

export function buildPaymentResponseHeader(verification) {
  return encodeX402Header({
    x402Version: 2,
    settled: true,
    network: `eip155:${getEnvConfig().chainId}`,
    txHash: verification.txHash,
    blockNumber: verification.blockNumber,
    explorerUrl: verification.explorerUrl,
    amount: verification.event.amount,
    amountFormatted: verification.event.amountFormatted,
    recipient: verification.event.recipient,
    taskId: verification.event.taskId,
    recipientScore: verification.event.recipientScore,
  });
}
