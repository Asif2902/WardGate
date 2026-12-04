import crypto from "node:crypto";
import { ethers } from "ethers";
import { ERC20_ABI, WARDGATE_VAULT_ABI, WARDGATE_VAULT_V2_ABI } from "../shared/abis.js";
import {
  explorerTxUrl,
  getEnvConfig,
  getProvider,
  verifyGenuineWardGateVault,
} from "./chain.js";
import { tryConsumeX402Proof } from "./db.js";

const vaultV2Iface = new ethers.Interface(WARDGATE_VAULT_V2_ABI);
const vaultV1Iface = new ethers.Interface(WARDGATE_VAULT_ABI);
const erc20Iface = new ethers.Interface([
  ...ERC20_ABI,
  "event Transfer(address indexed from, address indexed to, uint256 value)",
]);

function getChallengeSigningKey() {
  return (
    process.env.SERVER_PEPPER ||
    process.env.SESSION_COOKIE_SECRET ||
    "wardgate-x402-challenge-dev-key"
  );
}

export function signX402ChallengeToken(claims) {
  const body = Buffer.from(JSON.stringify(claims), "utf8").toString("base64url");
  const mac = crypto
    .createHmac("sha256", getChallengeSigningKey())
    .update(`wg-x402-v2.${body}`)
    .digest("base64url");
  return `${body}.${mac}`;
}

export function verifyX402ChallengeToken(token) {
  if (!token || typeof token !== "string" || !token.includes(".")) return null;
  const [body, mac] = token.split(".");
  if (!body || !mac) return null;
  const expectedMac = crypto
    .createHmac("sha256", getChallengeSigningKey())
    .update(`wg-x402-v2.${body}`)
    .digest("base64url");
  const a = Buffer.from(mac);
  const b = Buffer.from(expectedMac);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const claims = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    if (claims.exp && Math.floor(Date.now() / 1000) > Number(claims.exp)) return null;
    return claims;
  } catch {
    return null;
  }
}

const QUARANTINE_REASON_LABELS = {
  0: "LOW_TRUST_SCORE",
  1: "MANUAL_MODE",
  2: "ABOVE_AUTO_CEILING",
};

export const X402_CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Accept, PAYMENT-SIGNATURE, X-PAYMENT",
  "Access-Control-Expose-Headers":
    "PAYMENT-REQUIRED, PAYMENT-RESPONSE, X-PAYMENT-RESPONSE, X-Payment-Required, X-Payment-Chain-Id, X-Payment-Token, X-Payment-Amount, X-Payment-Recipient, X-Payment-Factory",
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
  bindRequestChallenge = false,
  challengeTtlSeconds = 86400,
}) {
  const cfg = getEnvConfig();
  const amountBig = BigInt(amountUnits);
  const amountFormatted = ethers.formatUnits(amountBig, 6);
  const checksumRecipient = ethers.getAddress(recipient);

  let taskId = null;
  let challengeToken = null;
  if (bindRequestChallenge) {
    taskId = ethers.id(`x402-req:${resource}:${Date.now()}:${crypto.randomUUID()}`);
    const nowSec = Math.floor(Date.now() / 1000);
    challengeToken = signX402ChallengeToken({
      v: 2,
      resource,
      chainId: cfg.chainId,
      asset: ethers.getAddress(cfg.tusd8Address),
      amount: amountBig.toString(),
      payTo: checksumRecipient,
      taskId,
      iat: nowSec,
      exp: nowSec + Number(challengeTtlSeconds),
    });
  }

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
    payTo: checksumRecipient,
    vaultFactoryAddress: cfg.vaultFactoryAddress || null,
    vaultAddress: cfg.vaultAddress || null,
    resource,
    description,
    merchantTrustTier,
    ...(taskId ? { taskId, challengeToken } : {}),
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
      "X-Payment-Factory": cfg.vaultFactoryAddress || "",
      "Access-Control-Expose-Headers":
        "PAYMENT-REQUIRED, PAYMENT-RESPONSE, X-Payment-Required, X-Payment-Chain-Id, X-Payment-Token, X-Payment-Amount, X-Payment-Recipient, X-Payment-Factory",
    },
  };
}

export function extractPaymentProof(req) {
  const headers = req.headers || {};
  const raw = headers["payment-signature"] || headers["x-payment"] || null;
  if (!raw) return null;
  return decodeX402Header(Array.isArray(raw) ? raw[0] : raw);
}

export function parseVaultEventsFromReceipt(receipt, filterVaultAddress = null) {
  const targetVault = filterVaultAddress ? filterVaultAddress.toLowerCase() : null;
  const executed = [];
  const quarantined = [];

  for (const log of receipt.logs || []) {
    if (!log.address) continue;
    if (targetVault && log.address.toLowerCase() !== targetVault) continue;

    let parsed = null;
    for (const iface of [vaultV2Iface, vaultV1Iface]) {
      try {
        parsed = iface.parseLog({ topics: log.topics, data: log.data });
        if (parsed) break;
      } catch {
        // Try next interface
      }
    }
    if (!parsed) continue;

    const logIndex = Number(log.index ?? log.logIndex ?? 0);
    if (parsed.name === "PaymentExecuted") {
      executed.push({
        vaultAddress: ethers.getAddress(log.address),
        logIndex,
        sessionKey: parsed.args.sessionKey,
        recipient: parsed.args.recipient,
        amount: parsed.args.amount.toString(),
        amountFormatted: ethers.formatUnits(parsed.args.amount, 6),
        taskId: parsed.args.taskId,
        intentHash: parsed.args.intentHash,
        recipientScore: Number(parsed.args.recipientScore),
      });
    } else if (parsed.name === "PaymentQuarantined") {
      const rawReason = parsed.args.reason !== undefined ? Number(parsed.args.reason) : 0;
      quarantined.push({
        vaultAddress: ethers.getAddress(log.address),
        logIndex,
        qId: parsed.args.qId.toString(),
        sessionKey: parsed.args.sessionKey,
        recipient: parsed.args.recipient,
        amount: parsed.args.amount.toString(),
        amountFormatted: ethers.formatUnits(parsed.args.amount, 6),
        taskId: parsed.args.taskId,
        intentHash: parsed.args.intentHash,
        recipientScore: Number(parsed.args.recipientScore),
        minRequiredScore: Number(parsed.args.minRequiredScore),
        reasonCode: rawReason,
        reason: QUARANTINE_REASON_LABELS[rawReason] || "LOW_TRUST_SCORE",
      });
    }
  }

  return { executed, quarantined };
}

/**
 * Verifies a live QDay Aevum payment receipt across ANY genuine factory-deployed WardGateVaultV2
 * (or legacy v1 vault) AND atomically records the proof in Turso to prevent receipt replay attacks.
 */
export async function verifyPaymentProofOnChain({
  proof,
  expectedRecipient,
  minAmountUnits,
  expectedTaskId = null,
  resource = "/api/x402/resource",
  requireChallengeBinding = false,
}) {
  const cfg = getEnvConfig();
  if (!proof || typeof proof.txHash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(proof.txHash)) {
    return {
      verified: false,
      code: "INVALID_PROOF",
      reason: "Missing or malformed txHash in PAYMENT-SIGNATURE / X-PAYMENT header.",
    };
  }

  let requiredTaskId = expectedTaskId;
  if (requireChallengeBinding) {
    const claims = verifyX402ChallengeToken(proof.challengeToken);
    if (
      !claims ||
      claims.resource !== resource ||
      Number(claims.chainId) !== Number(cfg.chainId) ||
      String(claims.asset || "").toLowerCase() !== cfg.tusd8Address.toLowerCase() ||
      String(claims.payTo || "").toLowerCase() !== expectedRecipient.toLowerCase() ||
      BigInt(claims.amount || "0") < BigInt(minAmountUnits) ||
      !/^0x[0-9a-fA-F]{64}$/.test(String(claims.taskId || ""))
    ) {
      return {
        verified: false,
        code: "INVALID_REQUEST_CHALLENGE",
        reason:
          "Missing, expired, or mismatched x402 challengeToken: seller requires cryptographic proof that this on-chain payment was created for this specific HTTP 402 request.",
      };
    }
    requiredTaskId = claims.taskId;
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

  // Parse actual ERC-20 `Transfer(from, to, value)` logs emitted on-chain by canonical tUSD8
  const tusd8AddrLower = cfg.tusd8Address.toLowerCase();
  const tokenTransfers = [];
  for (const log of receipt.logs || []) {
    if (!log.address || log.address.toLowerCase() !== tusd8AddrLower) continue;
    try {
      const parsed = erc20Iface.parseLog({ topics: log.topics, data: log.data });
      if (parsed?.name === "Transfer") {
        tokenTransfers.push({
          tokenAddress: ethers.getAddress(log.address),
          from: parsed.args.from,
          to: parsed.args.to,
          value: BigInt(parsed.args.value),
        });
      }
    } catch {
      // Ignore non-ERC20 logs
    }
  }

  const explicitVault = proof.vaultAddress && ethers.isAddress(proof.vaultAddress) ? proof.vaultAddress : null;
  const { executed, quarantined } = parseVaultEventsFromReceipt(receipt, explicitVault);

  const targetRecipient = expectedRecipient.toLowerCase();
  const minAmount = BigInt(minAmountUnits);

  for (const ev of executed) {
    const recipientOk = ev.recipient.toLowerCase() === targetRecipient;
    const amountOk = BigInt(ev.amount) >= minAmount;
    const taskOk = !requiredTaskId || ev.taskId.toLowerCase() === requiredTaskId.toLowerCase();
    if (!recipientOk || !amountOk || !taskOk) continue;

    // Verify real on-chain tUSD8 ERC-20 Transfer(from = vault, to = seller, value >= minAmount)
    const matchingTokenTransfer = tokenTransfers.find(
      (t) =>
        t.from.toLowerCase() === ev.vaultAddress.toLowerCase() &&
        t.to.toLowerCase() === targetRecipient &&
        t.value >= minAmount
    );
    if (!matchingTokenTransfer) {
      return {
        verified: false,
        code: "TOKEN_TRANSFER_MISMATCH",
        reason: `Receipt did not include a matching tUSD8 (${cfg.tusd8Address}) ERC-20 Transfer from vault ${ev.vaultAddress} to seller ${expectedRecipient}.`,
        txHash: proof.txHash,
        explorerUrl: explorerTxUrl(proof.txHash),
      };
    }

    // Authenticate that the emitting contract is a genuine WardGate vault
    const genuineVault = await verifyGenuineWardGateVault(ev.vaultAddress);
    if (!genuineVault) {
      return {
        verified: false,
        code: "UNTRUSTED_VAULT_EMITTER",
        reason: `Event emitter ${ev.vaultAddress} is not a registered WardGateVaultFactory clone.`,
        txHash: proof.txHash,
        explorerUrl: explorerTxUrl(proof.txHash),
      };
    }

    // Atomic anti-replay consumption check (single-use: a payment works once)
    const consumeRes = await tryConsumeX402Proof({
      txHash: proof.txHash,
      logIndex: ev.logIndex,
      resource,
      vaultAddress: ev.vaultAddress,
      recipient: ev.recipient,
      amountUnits: ev.amount,
      taskId: ev.taskId,
    });

    if (consumeRes.replay) {
      return {
        verified: false,
        code: "PROOF_ALREADY_CONSUMED",
        reason: `Payment transaction ${proof.txHash} was already redeemed. Each on-chain payment works strictly once.`,
        txHash: proof.txHash,
        explorerUrl: explorerTxUrl(proof.txHash),
      };
    }

    return {
      verified: true,
      txHash: proof.txHash,
      blockNumber: receipt.blockNumber,
      explorerUrl: explorerTxUrl(proof.txHash),
      vaultAddress: ev.vaultAddress,
      tokenAddress: matchingTokenTransfer.tokenAddress,
      transferredUnits: matchingTokenTransfer.value.toString(),
      event: ev,
    };
  }

  for (const qEv of quarantined) {
    if (qEv.recipient.toLowerCase() !== targetRecipient || BigInt(qEv.amount) < minAmount) continue;
    const genuineVault = await verifyGenuineWardGateVault(qEv.vaultAddress);
    if (!genuineVault) continue;

    const reasonMsg =
      qEv.reason === "MANUAL_MODE"
        ? `Vault is in Manual Approval mode. Payment (#${qEv.qId}) is held pending explicit Vault Owner approval on WardGate.`
        : qEv.reason === "ABOVE_AUTO_CEILING"
          ? `Payment (#${qEv.qId}) exceeded the session auto-approve ceiling and is held pending Vault Owner review.`
          : `Payment (#${qEv.qId}) was routed into Quarantine Escrow because merchant trust score (${qEv.recipientScore}/100) is below policy minimum (${qEv.minRequiredScore}/100).`;

    return {
      verified: false,
      quarantined: true,
      code: "PAYMENT_QUARANTINED",
      reason: reasonMsg,
      txHash: proof.txHash,
      blockNumber: receipt.blockNumber,
      explorerUrl: explorerTxUrl(proof.txHash),
      vaultAddress: qEv.vaultAddress,
      quarantine: qEv,
    };
  }

  return {
    verified: false,
    code: "NO_MATCHING_PAYMENT_EVENT",
    reason: `Transaction ${proof.txHash} did not emit a matching WardGate PaymentExecuted event for recipient ${expectedRecipient} with amount >= ${ethers.formatUnits(minAmount, 6)} tUSD8.`,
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
    vaultAddress: verification.vaultAddress,
    amount: verification.event.amount,
    amountFormatted: verification.event.amountFormatted,
    recipient: verification.event.recipient,
    taskId: verification.event.taskId,
    recipientScore: verification.event.recipientScore,
  });
}
