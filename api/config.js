import { ethers } from "ethers";
import { getAuthenticatedSession } from "../lib/auth.js";
import {
  getEnvConfig,
  getFactoryContract,
  getProvider,
} from "../lib/chain.js";
import { WARDGATE_FACTORY_ABI } from "../shared/abis.js";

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
    const blockNumber = await provider.getBlockNumber();
    let totalDeployedVaults = null;

    if (ethers.isAddress(cfg.vaultFactoryAddress)) {
      const factory = getFactoryContract(provider);
      totalDeployedVaults = Number(await factory.totalVaults());

      if (queryOwner) {
        const [newVaultsRaw, newPrimary, predictedFirst] = await Promise.all([
          factory.getVaultsByOwner(queryOwner),
          factory.primaryVault(queryOwner),
          factory.predictVaultAddress(queryOwner, 0),
        ]);
        const merged = Array.from(newVaultsRaw || []).map((v) => ethers.getAddress(v));
        let legacyPrimary = null;

        if (
          ethers.isAddress(cfg.legacyVaultFactoryAddress) &&
          cfg.legacyVaultFactoryAddress.toLowerCase() !== cfg.vaultFactoryAddress.toLowerCase()
        ) {
          try {
            const legacyFactory = new ethers.Contract(cfg.legacyVaultFactoryAddress, WARDGATE_FACTORY_ABI, provider);
            const [legVaultsRaw, legPrimary] = await Promise.all([
              legacyFactory.getVaultsByOwner(queryOwner),
              legacyFactory.primaryVault(queryOwner),
            ]);
            totalDeployedVaults += Number(await legacyFactory.totalVaults().catch(() => 0n));
            for (const lv of Array.from(legVaultsRaw || [])) {
              const cs = ethers.getAddress(lv);
              if (!merged.includes(cs)) merged.push(cs);
            }
            if (legPrimary && legPrimary !== ethers.ZeroAddress) {
              legacyPrimary = ethers.getAddress(legPrimary);
            }
          } catch {
            // Ignore when legacy factory is absent on local Hardhat chain
          }
        }

        const primary =
          newPrimary && newPrimary !== ethers.ZeroAddress
            ? ethers.getAddress(newPrimary)
            : legacyPrimary || merged[0] || null;
        userVaultDiscovery = {
          owner: queryOwner,
          hasVault: merged.length > 0,
          primaryVault: primary,
          vaults: merged,
          predictedFirstVault: predictedFirst,
        };
      }
    }

    networkSnapshot = {
      blockNumber: Number(blockNumber),
      totalDeployedVaults,
    };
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
