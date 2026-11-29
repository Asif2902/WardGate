import { ethers } from "ethers";
import { getAuthenticatedSession } from "../../lib/auth.js";
import {
  getEnvConfig,
  getProvider,
  getRegistryContract,
  getVaultV2Contract,
} from "../../lib/chain.js";
import {
  sha256Hex,
  unwrapSessionPrivateKey,
} from "../../lib/crypto-envelope.js";
import {
  findActiveAgentByTokenHash,
  recordPaymentActivity,
} from "../../lib/db.js";
import { decodeContractError } from "../../lib/errors.js";
import { executeVaultV2Payment } from "../../lib/relayer.js";
import {
  decodeX402Header,
  encodeX402Header,
} from "../../lib/x402.js";

function resolveBaseUrl(req) {
  const host = req.headers["x-forwarded-host"] || req.headers.host || `127.0.0.1:${process.env.PORT || 3000}`;
  const isLocal = /^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(host);
  const proto = req.headers["x-forwarded-proto"] || (isLocal ? "http" : "https");
  return `${proto}://${host}`;
}

function normalizeTaskId(rawTaskId) {
  if (!rawTaskId || typeof rawTaskId !== "string") {
    throw new Error("taskId is required.");
  }
  const trimmed = rawTaskId.trim();
  if (/^0x[0-9a-fA-F]{64}$/.test(trimmed)) return trimmed;
  return ethers.id(trimmed);
}

async function callX402Http(url, paymentProof = null) {
  const headers = { Accept: "application/json" };
  if (paymentProof) {
    const encoded = encodeX402Header(paymentProof);
    headers["PAYMENT-SIGNATURE"] = encoded;
    headers["X-PAYMENT"] = encoded;
  }

  const response = await fetch(url, { method: "GET", headers });
  const body = await response.json().catch(() => ({}));
  return {
    status: response.status,
    paymentRequiredHeader: response.headers.get("payment-required"),
    paymentRequiredDecoded: decodeX402Header(response.headers.get("payment-required")),
    paymentResponseHeader: response.headers.get("payment-response"),
    paymentResponseDecoded: decodeX402Header(response.headers.get("payment-response")),
    body,
  };
}

/**
 * Authenticated Sandbox & Protocol Testbed Executor for Multi-User WardGate v2.
 * Requires either:
 *  - An active SIWE owner session (`wg_session` cookie / `X-WardGate-Session`) + pre-signed EIP-712 session payload, OR
 *  - A valid `mcpToken` (`wg_mcp_...`) belonging to the user's vault.
 * Failed firewall simulations stop at zero-gas `eth_call` by default (`broadcastReverts = false`).
 */
export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed. Use POST." });
  }

  const cfg = getEnvConfig();
  const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : req.body || {};
  const mode = String(body.mode || "trusted_x402");
  const baseUrl = resolveBaseUrl(req);
  const trace = [];

  try {
    // 1. Verify post-approval x402 unlock using a settled Quarantine Approval txHash
    if (mode === "verify_unlock") {
      const targetEndpoint = body.endpoint === "untrusted" ? "/api/x402/untrusted" : "/api/x402/trusted";
      const txHash = String(body.txHash || "").trim();
      const taskId = body.taskId ? normalizeTaskId(body.taskId) : null;
      const vaultAddress = body.vaultAddress && ethers.isAddress(body.vaultAddress) ? body.vaultAddress : cfg.vaultAddress;
      const retryResp = await callX402Http(`${baseUrl}${targetEndpoint}`, {
        txHash,
        taskId,
        vaultAddress,
      });
      return res.status(200).json({
        ok: retryResp.status === 200,
        mode,
        endpoint: targetEndpoint,
        httpStatus: retryResp.status,
        paymentResponse: retryResp.paymentResponseDecoded,
        response: retryResp.body,
      });
    }

    // 2. Authenticate caller (MCP Bearer token OR SIWE Owner Session + signed EIP-712 request)
    const session = getAuthenticatedSession(req);
    const rawMcpToken = String(body.mcpToken || "").trim();

    let vaultAddress = body.vaultAddress && ethers.isAddress(body.vaultAddress)
      ? ethers.getAddress(body.vaultAddress)
      : null;
    let ownerAddress = session?.address || null;
    let sessionWallet = null;
    let agentRecord = null;

    if (rawMcpToken.startsWith("wg_mcp_")) {
      agentRecord = await findActiveAgentByTokenHash(sha256Hex(rawMcpToken));
      if (!agentRecord) {
        return res.status(401).json({ ok: false, error: { code: "INVALID_MCP_TOKEN", title: "Invalid MCP Token", detail: "Provided MCP token is invalid, expired, or revoked." } });
      }
      vaultAddress = ethers.getAddress(agentRecord.vaultAddress);
      ownerAddress = ethers.getAddress(agentRecord.ownerAddress);
      if (agentRecord.envelope) {
        const key = unwrapSessionPrivateKey(agentRecord.envelope, rawMcpToken, vaultAddress);
        sessionWallet = new ethers.Wallet(key);
      }
    } else if (session && vaultAddress) {
      const provider = getProvider();
      const vault = getVaultV2Contract(vaultAddress, provider);
      const onChainOwner = await vault.owner();
      if (onChainOwner.toLowerCase() !== session.address.toLowerCase()) {
        return res.status(403).json({
          ok: false,
          error: {
            code: "NOT_VAULT_OWNER",
            title: "Vault Ownership Mismatch",
            detail: "You can only run Sandbox tests against vaults owned by your connected wallet.",
          },
        });
      }
      if (body.ephemeralSessionPrivateKey && /^(0x)?[0-9a-fA-F]{64}$/.test(body.ephemeralSessionPrivateKey)) {
        const k = body.ephemeralSessionPrivateKey.startsWith("0x")
          ? body.ephemeralSessionPrivateKey
          : `0x${body.ephemeralSessionPrivateKey}`;
        sessionWallet = new ethers.Wallet(k);
      }
    } else {
      return res.status(401).json({
        ok: false,
        error: {
          code: "AUTH_REQUIRED",
          title: "Authentication Required",
          detail: "Sign in with your wallet (SIWE) or select an active MCP agent token to run live Sandbox executions.",
        },
      });
    }

    const provider = getProvider();
    const vault = getVaultV2Contract(vaultAddress, provider);
    const registry = getRegistryContract(provider);
    const taskId = normalizeTaskId(body.taskId || `sandbox-${mode}-${Date.now()}`);
    const snap = await vault.getVaultSnapshot(sessionWallet ? sessionWallet.address : ethers.ZeroAddress);
    const modeLabel = Number(snap.paymentMode) === 1 ? "MANUAL_APPROVAL" : "AUTOMATIC";

    // Flow A: Live x402 Trusted or Untrusted Sandbox Flow
    if (mode === "trusted_x402" || mode === "untrusted_x402") {
      const endpointPath = mode === "trusted_x402" ? "/api/x402/trusted" : "/api/x402/untrusted";
      const endpointUrl = `${baseUrl}${endpointPath}`;

      const challengeResp = await callX402Http(endpointUrl);
      trace.push({
        step: "x402_challenge",
        httpStatus: challengeResp.status,
        endpoint: endpointPath,
        paymentRequired: challengeResp.paymentRequiredDecoded,
      });

      if (challengeResp.status !== 402 || !challengeResp.paymentRequiredDecoded) {
        return res.status(502).json({
          ok: false,
          mode,
          error: {
            code: "UNEXPECTED_X402_RESPONSE",
            title: "Unexpected x402 Status",
            detail: `Expected HTTP 402 from ${endpointPath}, received ${challengeResp.status}.`,
          },
          trace,
        });
      }

      const reqData = challengeResp.paymentRequiredDecoded;
      const merchantScore = Number(await registry.getReputationScore(reqData.payTo));

      const paymentResult = await executeVaultV2Payment({
        vaultAddress,
        sessionWallet,
        signedRequest: body.signedRequest || null,
        signature: body.signature || null,
        recipient: reqData.payTo,
        amountUnits: reqData.amount,
        taskId,
        broadcastReverts: false,
      });

      trace.push({
        step: "wardgate_vault_v2_firewall",
        vaultAddress,
        vaultMode: modeLabel,
        merchantScore,
        ...paymentResult,
      });

      await recordPaymentActivity({
        vaultAddress,
        ownerAddress,
        sessionKeyAddress: sessionWallet?.address || body.signedRequest?.sessionKey || null,
        agentId: agentRecord?.id || null,
        agentName: agentRecord?.agentName || "Sandbox Testbed",
        qId: paymentResult.quarantine?.qId ?? null,
        taskId,
        txHash: paymentResult.txHash || null,
        recipient: reqData.payTo,
        amountUnits: reqData.amount,
        status: paymentResult.outcome,
        modeAtCreation: modeLabel,
        quarantineReason: paymentResult.quarantine?.reason || paymentResult.error?.code || null,
        x402Url: endpointUrl,
        agentReason: `Sandbox ${mode} testbed request`,
      });

      if (paymentResult.outcome === "executed") {
        const unlockedResp = await callX402Http(endpointUrl, {
          txHash: paymentResult.txHash,
          taskId,
          vaultAddress,
        });

        trace.push({
          step: "x402_unlock",
          httpStatus: unlockedResp.status,
          paymentResponse: unlockedResp.paymentResponseDecoded,
          payload: unlockedResp.body,
        });

        return res.status(200).json({
          ok: unlockedResp.status === 200,
          mode,
          outcome: "executed",
          vaultAddress,
          taskId,
          txHash: paymentResult.txHash,
          explorerUrl: paymentResult.explorerUrl,
          blockNumber: paymentResult.blockNumber,
          unlockedPayload: unlockedResp.body,
          trace,
        });
      }

      if (paymentResult.outcome === "quarantined") {
        const blockedResp = await callX402Http(endpointUrl, {
          txHash: paymentResult.txHash,
          taskId,
          vaultAddress,
        });

        trace.push({
          step: "x402_locked_until_approval",
          httpStatus: blockedResp.status,
          response: blockedResp.body,
        });

        return res.status(200).json({
          ok: true,
          mode,
          outcome: "quarantined",
          vaultAddress,
          taskId,
          txHash: paymentResult.txHash,
          explorerUrl: paymentResult.explorerUrl,
          blockNumber: paymentResult.blockNumber,
          quarantine: paymentResult.quarantine,
          x402BlockedResponse: blockedResp.body,
          trace,
        });
      }

      return res.status(200).json({
        ok: false,
        mode,
        outcome: "reverted",
        vaultAddress,
        taskId,
        error: paymentResult.error,
        trace,
      });
    }

    // Flow B: Sandbox Prompt-Injection Defense Simulation (Zero-Gas eth_call Revert Verification)
    if (mode === "prompt_injection") {
      const attackType = body.attackType === "inflate_amount" ? "inflate_amount" : "hijack_recipient";
      const baseAmount = BigInt(body.approvedAmountUnits || cfg.pricing.trustedUnits);
      const targetRecipient =
        attackType === "hijack_recipient"
          ? ethers.getAddress(body.maliciousRecipient || cfg.attackerAddress)
          : ethers.getAddress(body.approvedRecipient || cfg.trustedMerchantAddress);
      const targetAmount =
        attackType === "inflate_amount"
          ? BigInt(body.maliciousAmountUnits || baseAmount * 100n) // Exceeds maxPerTx / intent / denylist
          : baseAmount;

      trace.push({
        step: "sandbox_simulated_injection",
        note: "Sandbox testbed payload testing deterministic smart-vault rejection.",
        attackType,
        attemptedRecipient: targetRecipient,
        attemptedAmount: `${ethers.formatUnits(targetAmount, 6)} tUSD8`,
        taskId,
      });

      const paymentResult = await executeVaultV2Payment({
        vaultAddress,
        sessionWallet,
        signedRequest: body.signedRequest || null,
        signature: body.signature || null,
        recipient: targetRecipient,
        amountUnits: targetAmount,
        taskId,
        broadcastReverts: false,
      });

      trace.push({ step: "wardgate_vault_v2_firewall", ...paymentResult });

      return res.status(200).json({
        ok: paymentResult.outcome === "reverted" || paymentResult.outcome === "quarantined",
        mode,
        attackType,
        outcome: paymentResult.outcome,
        blocked: paymentResult.outcome === "reverted" || paymentResult.outcome === "quarantined",
        taskId,
        quarantine: paymentResult.quarantine || null,
        error: paymentResult.error || null,
        txHash: paymentResult.txHash || null,
        explorerUrl: paymentResult.explorerUrl || null,
        trace,
      });
    }

    // Flow C: Direct Payment or Velocity Cooldown Check
    if (mode === "velocity_test" || mode === "direct_payment") {
      const recipient = ethers.getAddress(body.recipient || cfg.trustedMerchantAddress);
      const amountUnits = BigInt(body.amountUnits || cfg.pricing.trustedUnits);

      const paymentResult = await executeVaultV2Payment({
        vaultAddress,
        sessionWallet,
        signedRequest: body.signedRequest || null,
        signature: body.signature || null,
        recipient,
        amountUnits,
        taskId,
        broadcastReverts: false,
      });

      trace.push({ step: "wardgate_vault_v2_firewall", ...paymentResult });

      await recordPaymentActivity({
        vaultAddress,
        ownerAddress,
        sessionKeyAddress: sessionWallet?.address || body.signedRequest?.sessionKey || null,
        agentId: agentRecord?.id || null,
        agentName: agentRecord?.agentName || "Sandbox Direct Execution",
        qId: paymentResult.quarantine?.qId ?? null,
        taskId,
        txHash: paymentResult.txHash || null,
        recipient,
        amountUnits: amountUnits.toString(),
        status: paymentResult.outcome,
        modeAtCreation: modeLabel,
        quarantineReason: paymentResult.quarantine?.reason || paymentResult.error?.code || null,
        agentReason: body.reason || `Sandbox ${mode}`,
      });

      return res.status(200).json({
        ok: true,
        mode,
        outcome: paymentResult.outcome,
        vaultAddress,
        taskId,
        txHash: paymentResult.txHash || null,
        explorerUrl: paymentResult.explorerUrl || null,
        blockNumber: paymentResult.blockNumber || null,
        execution: paymentResult.execution || null,
        quarantine: paymentResult.quarantine || null,
        error: paymentResult.error || null,
        trace,
      });
    }

    return res.status(400).json({ error: `Unsupported execution mode: ${mode}` });
  } catch (err) {
    return res.status(500).json({
      ok: false,
      mode,
      error: decodeContractError(err),
      trace,
    });
  }
}
