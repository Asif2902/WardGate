import { ethers } from "ethers";
import { getAuthenticatedSession } from "../../lib/auth.js";
import {
  getEnvConfig,
  getProvider,
  getRegistryContract,
  getVaultV2Contract,
  readVaultSnapshot,
  verifyGenuineWardGateVault,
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
    // 1. Authenticate caller (MCP Bearer token OR SIWE Owner Session) for ALL execution & verification modes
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
      if (vaultAddress && vaultAddress.toLowerCase() !== agentRecord.vaultAddress.toLowerCase()) {
        return res.status(403).json({
          ok: false,
          error: {
            code: "VAULT_TOKEN_MISMATCH",
            title: "Vault Scope Mismatch",
            detail: "This MCP bearer token is scoped to a different smart vault.",
          },
        });
      }
      vaultAddress = ethers.getAddress(agentRecord.vaultAddress);
      ownerAddress = ethers.getAddress(agentRecord.ownerAddress);
      if (agentRecord.envelope) {
        const key = unwrapSessionPrivateKey(agentRecord.envelope, rawMcpToken, vaultAddress);
        sessionWallet = new ethers.Wallet(key);
      }
    } else if (session && vaultAddress) {
      const genuine = await verifyGenuineWardGateVault(vaultAddress);
      if (!genuine) {
        return res.status(400).json({
          ok: false,
          error: {
            code: "UNRECOGNIZED_VAULT",
            title: "Unrecognized Vault Address",
            detail: "The specified vault address was not deployed by the WardGate v2 factory.",
          },
        });
      }
      const provider = getProvider();
      const vault = getVaultV2Contract(vaultAddress, provider);
      const onChainOwner = await vault.owner();
      if (onChainOwner.toLowerCase() !== session.address.toLowerCase()) {
        return res.status(403).json({
          ok: false,
          error: {
            code: "NOT_VAULT_OWNER",
            title: "Vault Ownership Mismatch",
            detail: "You can only execute or verify actions against vaults owned by your connected wallet.",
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
          detail: "Sign in with your wallet (SIWE) or provide an active MCP agent token to run Sandbox actions.",
        },
      });
    }

    // 2. Verify post-approval x402 unlock (authenticated to vault owner or vault-scoped MCP agent only)
    if (mode === "verify_unlock") {
      const targetEndpoint = body.endpoint === "untrusted" ? "/api/x402/untrusted" : "/api/x402/trusted";
      const txHash = String(body.txHash || "").trim();
      if (!/^0x[0-9a-fA-F]{64}$/.test(txHash)) {
        return res.status(400).json({
          ok: false,
          mode,
          error: {
            code: "INVALID_TX_HASH",
            title: "Invalid Transaction Hash",
            detail: "A valid 32-byte settlement transaction hash is required to verify x402 unlock.",
          },
        });
      }
      const taskId = body.taskId ? normalizeTaskId(body.taskId) : null;
      const retryResp = await callX402Http(`${baseUrl}${targetEndpoint}`, {
        txHash,
        taskId,
        vaultAddress,
      });
      return res.status(200).json({
        ok: retryResp.status === 200,
        mode,
        endpoint: targetEndpoint,
        vaultAddress,
        httpStatus: retryResp.status,
        paymentResponse: retryResp.paymentResponseDecoded,
        response: retryResp.body,
      });
    }

    const provider = getProvider();
    const vault = getVaultV2Contract(vaultAddress, provider);
    const registry = getRegistryContract(provider);
    const taskId = normalizeTaskId(body.taskId || `sandbox-${mode}-${Date.now()}`);
    const snap = await readVaultSnapshot(
      vaultAddress,
      sessionWallet ? sessionWallet.address : ethers.ZeroAddress,
      provider
    );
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

      if (paymentResult.outcome === "quarantined" || paymentResult.outcome === "executed") {
        await recordPaymentActivity({
          vaultAddress,
          ownerAddress,
          sessionKeyAddress: sessionWallet?.address || body.signedRequest?.sessionKey || null,
          agentId: agentRecord?.id || null,
          agentName: agentRecord?.agentName || "Sandbox Injection Probe",
          qId: paymentResult.quarantine?.qId ?? null,
          taskId,
          txHash: paymentResult.txHash || null,
          recipient: targetRecipient,
          amountUnits: targetAmount.toString(),
          status: paymentResult.outcome,
          modeAtCreation: modeLabel,
          quarantineReason: paymentResult.quarantine?.reason || null,
          agentReason: `Sandbox prompt_injection (${attackType}) testbed probe`,
        });
      }

      return res.status(200).json({
        ok: paymentResult.outcome === "reverted" || paymentResult.outcome === "quarantined",
        mode,
        attackType,
        outcome: paymentResult.outcome,
        blocked: paymentResult.outcome === "reverted" || paymentResult.outcome === "quarantined",
        vaultAddress,
        taskId,
        quarantine: paymentResult.quarantine || null,
        error: paymentResult.error || null,
        txHash: paymentResult.txHash || null,
        explorerUrl: paymentResult.explorerUrl || null,
        blockNumber: paymentResult.blockNumber || null,
        trace,
      });
    }

    // Flow C1: Rapid-Fire Cooldown Circuit Breaker Test
    if (mode === "velocity_test") {
      const recipient = ethers.getAddress(body.recipient || cfg.trustedMerchantAddress);
      const amountUnits = BigInt(body.amountUnits || cfg.pricing.trustedUnits);
      const cooldownSeconds = Number(snap.session?.cooldownSeconds || 0);
      const cooldownRemaining = Number(snap.session?.cooldownRemaining || 0);

      if (cooldownSeconds <= 0) {
        return res.status(200).json({
          ok: false,
          mode,
          outcome: "reverted",
          vaultAddress,
          taskId,
          error: {
            code: "COOLDOWN_DISABLED",
            title: "Cooldown Is Disabled (0s)",
            detail:
              "This session has a 0-second cooldown. Configure a cooldown ≥ 5s in Vault & Policy → Spending rules to test rapid-fire loop protection.",
          },
          trace,
        });
      }

      let primerResult = null;
      if (cooldownRemaining <= 0) {
        // Cooldown window is currently idle: send a real on-chain primer payment to start the contract cooldown clock,
        // then immediately dispatch a back-to-back burst payment inside that window to verify CooldownActive at zero gas.
        const primerTaskId = normalizeTaskId(`sandbox-velocity-primer-${Date.now()}`);
        primerResult = await executeVaultV2Payment({
          vaultAddress,
          sessionWallet,
          signedRequest: body.signedRequest || null,
          signature: body.signature || null,
          recipient,
          amountUnits,
          taskId: primerTaskId,
          broadcastReverts: false,
        });
        trace.push({
          step: "velocity_primer_payment",
          note: "Cooldown was idle; sent real primer payment to start on-chain cooldown clock.",
          ...primerResult,
        });

        if (primerResult.outcome === "executed" || primerResult.outcome === "quarantined") {
          await recordPaymentActivity({
            vaultAddress,
            ownerAddress,
            sessionKeyAddress: sessionWallet?.address || body.signedRequest?.sessionKey || null,
            agentId: agentRecord?.id || null,
            agentName: agentRecord?.agentName || "Sandbox Cooldown Probe",
            qId: primerResult.quarantine?.qId ?? null,
            taskId: primerTaskId,
            txHash: primerResult.txHash || null,
            recipient,
            amountUnits: amountUnits.toString(),
            status: primerResult.outcome,
            modeAtCreation: modeLabel,
            quarantineReason: primerResult.quarantine?.reason || null,
            agentReason: "Sandbox rapid-fire cooldown primer payment",
          });
        } else {
          return res.status(200).json({
            ok: false,
            mode,
            outcome: primerResult.outcome,
            vaultAddress,
            taskId: primerTaskId,
            error: primerResult.error || null,
            trace,
          });
        }
      }

      const burstTaskId = normalizeTaskId(`sandbox-velocity-burst-${Date.now()}`);
      const burstResult = await executeVaultV2Payment({
        vaultAddress,
        sessionWallet,
        signedRequest: null,
        signature: null,
        recipient,
        amountUnits,
        taskId: burstTaskId,
        broadcastReverts: false,
      });

      trace.push({
        step: "velocity_rapid_fire_probe",
        cooldownSeconds,
        ...burstResult,
      });

      if (burstResult.outcome === "executed" || burstResult.outcome === "quarantined") {
        await recordPaymentActivity({
          vaultAddress,
          ownerAddress,
          sessionKeyAddress: sessionWallet?.address || null,
          agentId: agentRecord?.id || null,
          agentName: agentRecord?.agentName || "Sandbox Cooldown Probe",
          qId: burstResult.quarantine?.qId ?? null,
          taskId: burstTaskId,
          txHash: burstResult.txHash || null,
          recipient,
          amountUnits: amountUnits.toString(),
          status: burstResult.outcome,
          modeAtCreation: modeLabel,
          quarantineReason: burstResult.quarantine?.reason || null,
          agentReason: "Sandbox rapid-fire cooldown burst payment",
        });
      }

      return res.status(200).json({
        ok: burstResult.outcome === "reverted" && burstResult.error?.code === "CooldownActive",
        mode,
        outcome: burstResult.outcome,
        vaultAddress,
        taskId: burstTaskId,
        primerTxHash: primerResult?.txHash || null,
        primerOutcome: primerResult?.outcome || null,
        primerQuarantine: primerResult?.quarantine || null,
        txHash: burstResult.txHash || primerResult?.txHash || null,
        explorerUrl: burstResult.explorerUrl || primerResult?.explorerUrl || null,
        blockNumber: burstResult.blockNumber || primerResult?.blockNumber || null,
        execution: burstResult.execution || null,
        quarantine: burstResult.quarantine || null,
        error: burstResult.error || null,
        trace,
      });
    }

    // Flow C2: Direct Payment Execution
    if (mode === "direct_payment") {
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
        ok: paymentResult.outcome !== "reverted",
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
