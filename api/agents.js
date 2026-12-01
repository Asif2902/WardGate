import { ethers } from "ethers";
import { getAuthenticatedSession } from "../lib/auth.js";
import {
  getEnvConfig,
  getFactoryContract,
  getProvider,
  getVaultV2Contract,
} from "../lib/chain.js";
import {
  generateMcpToken,
  wrapSessionPrivateKey,
} from "../lib/crypto-envelope.js";
import {
  createAgentConnection,
  listAgentConnections,
  listUserVaultsFromDb,
  revokeAgentConnectionInDb,
  upsertUserVault,
} from "../lib/db.js";

function resolveBaseUrl(req) {
  const host = req.headers["x-forwarded-host"] || req.headers.host || `127.0.0.1:${process.env.PORT || 3000}`;
  const isLocal = /^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(host);
  const proto = req.headers["x-forwarded-proto"] || (isLocal ? "http" : "https");
  return `${proto}://${host}`;
}

export default async function handler(req, res) {
  const session = getAuthenticatedSession(req);
  if (!session) {
    return res.status(401).json({
      ok: false,
      error: "Sign in with your connected wallet (EIP-4361 SIWE) to manage vaults and MCP agents.",
    });
  }

  const cfg = getEnvConfig();
  const provider = getProvider();
  const ownerAddress = session.address;

  if (req.method === "GET") {
    const vaultFilter = req.query?.vault && ethers.isAddress(req.query.vault) ? req.query.vault : null;
    const [agents, cachedVaults] = await Promise.all([
      listAgentConnections(ownerAddress, vaultFilter),
      listUserVaultsFromDb(ownerAddress),
    ]);

    return res.status(200).json({
      ok: true,
      ownerAddress,
      vaults: cachedVaults,
      agents,
    });
  }

  if (req.method === "POST") {
    const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : req.body || {};
    const action = String(body.action || "");

    if (action === "register_vault") {
      const vaultAddress = String(body.vaultAddress || "").trim();
      if (!ethers.isAddress(vaultAddress)) {
        return res.status(400).json({ ok: false, error: "Invalid vaultAddress." });
      }

      // Verify ownership directly on-chain before indexing in Turso
      const vault = getVaultV2Contract(vaultAddress, provider);
      const onChainOwner = await vault.owner();
      if (onChainOwner.toLowerCase() !== ownerAddress.toLowerCase()) {
        return res.status(403).json({
          ok: false,
          error: `Wallet ${ownerAddress} is not the on-chain owner of vault ${vaultAddress}.`,
        });
      }

      if (ethers.isAddress(cfg.vaultFactoryAddress)) {
        const factory = getFactoryContract(provider);
        const genuine = await factory.isWardGateVault(vaultAddress);
        if (!genuine) {
          return res.status(400).json({
            ok: false,
            error: "Vault was not deployed by the official WardGateVaultFactory.",
          });
        }
      }

      await upsertUserVault({
        vaultAddress: ethers.getAddress(vaultAddress),
        ownerAddress,
        vaultIndex: Number(body.vaultIndex || 0),
        label: body.label || "Primary Smart Vault",
        createdTxHash: body.txHash || null,
      });

      return res.status(200).json({ ok: true, vaultAddress: ethers.getAddress(vaultAddress) });
    }

    if (action === "create") {
      const vaultAddress = String(body.vaultAddress || "").trim();
      const sessionKeyAddress = String(body.sessionKeyAddress || "").trim();
      const agentName = String(body.agentName || "AI Agent").trim();
      const custodyMode = body.custodyMode === "self_custody" ? "self_custody" : "envelope";

      if (!ethers.isAddress(vaultAddress) || !ethers.isAddress(sessionKeyAddress)) {
        return res.status(400).json({
          ok: false,
          error: "Valid vaultAddress and sessionKeyAddress are required.",
        });
      }

      // Verify on-chain ownership AND active session key on the user's WardGateVaultV2
      // (retry up to 5 times to tolerate multi-block load-balancer lag right after tx confirmation)
      const vault = getVaultV2Contract(vaultAddress, provider);
      let [onChainOwner, sessionStatus] = await Promise.all([
        vault.owner(),
        vault.getSessionStatus(sessionKeyAddress),
      ]);
      for (let attempt = 0; attempt < 4 && !sessionStatus.activeNow; attempt++) {
        await new Promise((r) => setTimeout(r, 1500));
        [onChainOwner, sessionStatus] = await Promise.all([
          vault.owner(),
          vault.getSessionStatus(sessionKeyAddress),
        ]);
      }

      if (onChainOwner.toLowerCase() !== ownerAddress.toLowerCase()) {
        return res.status(403).json({
          ok: false,
          error: "Connected wallet does not own this WardGate vault.",
        });
      }
      if (!sessionStatus.activeNow) {
        return res.status(400).json({
          ok: false,
          error: `Session key ${sessionKeyAddress} is not active on vault ${vaultAddress}. Authorize it on-chain first.`,
        });
      }

      const { rawToken, tokenHash, tokenPrefix } = generateMcpToken();
      let envelope = null;

      if (custodyMode === "envelope") {
        const sessionPrivateKey = String(body.sessionPrivateKey || "").trim();
        if (!/^(0x)?[0-9a-fA-F]{64}$/.test(sessionPrivateKey)) {
          return res.status(400).json({
            ok: false,
            error: "sessionPrivateKey is required to create an envelope-wrapped remote MCP connection.",
          });
        }
        const derivedWallet = new ethers.Wallet(
          sessionPrivateKey.startsWith("0x") ? sessionPrivateKey : `0x${sessionPrivateKey}`
        );
        if (derivedWallet.address.toLowerCase() !== sessionKeyAddress.toLowerCase()) {
          return res.status(400).json({
            ok: false,
            error: "sessionPrivateKey does not match sessionKeyAddress.",
          });
        }
        envelope = wrapSessionPrivateKey(sessionPrivateKey, rawToken, vaultAddress);
      }

      const scopes = Array.isArray(body.scopes) && body.scopes.length > 0
        ? body.scopes
        : ["vault:read", "payment:request", "x402:fetch"];

      const created = await createAgentConnection({
        ownerAddress,
        vaultAddress: ethers.getAddress(vaultAddress),
        sessionKeyAddress: ethers.getAddress(sessionKeyAddress),
        agentName,
        custodyMode,
        tokenHash,
        tokenPrefix,
        envelope,
        scopes,
        expiresAt: Number(sessionStatus.expiresAt),
      });

      await upsertUserVault({
        vaultAddress: ethers.getAddress(vaultAddress),
        ownerAddress,
      });

      const baseUrl = resolveBaseUrl(req);
      const mcpUrl = `${baseUrl}/api/mcp`;

      return res.status(200).json({
        ok: true,
        agent: {
          id: created.id,
          agentName,
          vaultAddress: ethers.getAddress(vaultAddress),
          sessionKeyAddress: ethers.getAddress(sessionKeyAddress),
          custodyMode,
          tokenPrefix,
          expiresAt: Number(sessionStatus.expiresAt),
          scopes,
        },
        // Displayed ONCE to the user; plaintext token is never persisted in Turso
        mcpToken: rawToken,
        mcpEndpoint: mcpUrl,
        mcpConfigJson: {
          mcpServers: {
            wardgate: {
              url: mcpUrl,
              headers: {
                Authorization: `Bearer ${rawToken}`,
              },
            },
          },
        },
      });
    }

    if (action === "revoke") {
      const agentId = String(body.agentId || "").trim();
      if (!agentId) {
        return res.status(400).json({ ok: false, error: "agentId is required." });
      }
      const revoked = await revokeAgentConnectionInDb(agentId, ownerAddress);
      return res.status(200).json({ ok: true, revoked });
    }

    return res.status(400).json({ ok: false, error: `Unsupported action: ${action}` });
  }

  return res.status(405).json({ error: "Method not allowed." });
}
