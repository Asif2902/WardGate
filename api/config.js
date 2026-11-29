import { ethers } from "ethers";
import { getAuthenticatedSession } from "../lib/auth.js";
import {
  getEnvConfig,
  getFactoryContract,
  getProvider,
} from "../lib/chain.js";

export default async function handler(req, res) {
  if (req.method !== "GET") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  const cfg = getEnvConfig();
  const session = getAuthenticatedSession(req);
  const queryOwner = req.query?.owner && ethers.isAddress(req.query.owner)
    ? ethers.getAddress(req.query.owner)
    : session?.address || null;

  let networkSnapshot = null;
  let userVaultDiscovery = null;

  try {
    const provider = getProvider();
    const calls = [provider.getBlockNumber()];

    if (ethers.isAddress(cfg.vaultFactoryAddress)) {
      const factory = getFactoryContract(provider);
      calls.push(factory.totalVaults());
      if (queryOwner) {
        calls.push(factory.getVaultsByOwner(queryOwner));
        calls.push(factory.primaryVault(queryOwner));
        calls.push(factory.predictVaultAddress(queryOwner, 0));
      }
    }

    const results = await Promise.all(calls);
    networkSnapshot = {
      blockNumber: Number(results[0]),
      totalDeployedVaults: results[1] !== undefined ? Number(results[1]) : null,
    };

    if (queryOwner && results.length >= 5) {
      const vaults = Array.from(results[2] || []);
      const primary = results[3] && results[3] !== ethers.ZeroAddress ? results[3] : vaults[0] || null;
      userVaultDiscovery = {
        owner: queryOwner,
        hasVault: vaults.length > 0,
        primaryVault: primary,
        vaults,
        predictedFirstVault: results[4],
      };
    }
  } catch (err) {
    networkSnapshot = { error: err.message };
  }

  return res.status(200).json({
    ok: true,
    config: cfg,
    auth: {
      authenticated: Boolean(session),
      address: session?.address || null,
    },
    networkSnapshot,
    userVaultDiscovery,
  });
}
